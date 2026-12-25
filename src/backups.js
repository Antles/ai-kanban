// Backups of the whole board (one SQLite file, attachments included), and restoring one.
//
// A backup is a consistent copy made while the board keeps working (VACUUM INTO). It is opened and checked
// before it gets its final name, so a file called kanban-*.db is always a good one.
//
// A restore puts the backup's contents into the current database in one transaction. That works the same
// whether the board is running or not, and a crash halfway leaves the old board as it was.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { MIGRATIONS, openDb } from './db.js';

// Why a backup was made. Ones you make yourself are never removed; the others are, past the limit.
export const BACKUP_REASONS = ['auto', 'manual', 'before-restore', 'before-upgrade', 'before-team-mode'];
const NAME = /^kanban-(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z-(auto|manual|before-[a-z-]+)\.db$/;
const PARTIAL = '.partial';
const PARTIAL_STALE_MS = 6 * 3_600_000;
const RETRY_MS = 15 * 60_000;
const TICK_MS = 60_000;
// Room to leave on the disk, so a backup is never what stops the board from saving.
const SPARE_BYTES = 50 * 1024 * 1024;

const size = (file) => fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
const onDisk = (dbPath) => size(dbPath) + size(`${dbPath}-wal`);
const mb = (bytes) => `${Math.max(1, Math.round(bytes / 1024 / 1024)).toLocaleString('en-US')} MB`;
const removeDb = (file) => ['', '-wal', '-shm', '-journal'].forEach((end) => fs.rmSync(file + end, { force: true }));
const stamp = (at) => at.toISOString().replace(/[:.]/g, '-');

function assertRoom(dir, need) {
  const { bavail, bsize } = fs.statfsSync(dir);
  if (bavail * bsize < need + SPARE_BYTES) {
    throw new Error(`Not enough disk space in ${dir}: it needs ${mb(need + SPARE_BYTES)} and ${mb(bavail * bsize)} is free.`);
  }
}

function prepareDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // What a crash left behind.
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    if (name.includes(PARTIAL) && Date.now() - (fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0) > PARTIAL_STALE_MS) fs.rmSync(file, { force: true });
  }
}

const count = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get().n;

// Opens a board file, checks every page of it and says what's in it. Throws when it isn't a sound board.
export function inspectBoard(file) {
  if (!fs.existsSync(file)) throw new Error(`No such file: ${file}`);
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const problems = db.prepare('PRAGMA integrity_check(5)').all().map((r) => r.integrity_check);
    if (problems.join() !== 'ok') throw new Error(problems.join('; '));
    const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map((t) => t.name));
    if (!tables.has('projects') || !tables.has('tasks')) throw new Error("it isn't an AI Kanban board");
    return {
      version: db.prepare('PRAGMA user_version').get().user_version,
      projects: count(db, 'projects'),
      tasks: count(db, 'tasks'),
      attachments: tables.has('attachments') ? count(db, 'attachments') : 0,
    };
  } catch (err) {
    throw new Error(`${file} can't be used: ${err.message}`);
  } finally {
    db?.close();
  }
}

// Newest first. Only files the board named itself: anything else in the folder is left alone.
export function listBackups(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .map((name) => ({ name, m: NAME.exec(name) }))
    .filter(({ m }) => m)
    .map(({ name, m }) => ({ name, file: path.join(dir, name), at: `${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`, reason: m[6], bytes: size(path.join(dir, name)) }))
    .sort((a, b) => b.at.localeCompare(a.at));
}

// Removes the oldest past the limit. Each kind is counted separately, so a day of restores can't push out the
// daily backups or the copy from before an upgrade.
export function pruneBackups(dir, keep) {
  const all = listBackups(dir);
  const old = BACKUP_REASONS.filter((reason) => reason !== 'manual').flatMap((reason) => all.filter((b) => b.reason === reason).slice(keep));
  for (const backup of old) fs.rmSync(backup.file, { force: true });
  return old.map((b) => b.name);
}

// Makes one backup and checks it. Blocks until it's done: the server runs it in a worker.
export function writeBackup({ dbPath, dir, reason = 'manual', keep = null }) {
  if (!BACKUP_REASONS.includes(reason)) throw new Error(`Unknown backup reason: ${reason}`);
  if (!fs.existsSync(dbPath)) throw new Error(`There is no board at ${dbPath}`);
  prepareDir(dir);
  assertRoom(dir, onDisk(dbPath));
  const at = new Date();
  const file = path.join(dir, `kanban-${stamp(at)}-${reason}.db`);
  const partial = file + PARTIAL;
  try {
    const db = new DatabaseSync(dbPath);
    let version;
    try {
      db.exec('PRAGMA busy_timeout = 10000');
      version = db.prepare('PRAGMA user_version').get().user_version;
      db.prepare('VACUUM INTO ?').run(partial);
    } finally {
      db.close();
    }
    fs.chmodSync(partial, 0o600);
    const found = inspectBoard(partial);
    if (found.version !== version) throw new Error(`The copy says version ${found.version}, the board ${version}`);
    const fd = fs.openSync(partial, 'r+');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fs.renameSync(partial, file);
    const removed = keep ? pruneBackups(dir, keep) : [];
    return { name: path.basename(file), file, at: at.toISOString(), reason, bytes: size(file), ...found, removed };
  } catch (err) {
    removeDb(partial);
    throw err;
  }
}

// The same for a board that nobody has open, in a fraction of the time: the file as it is. What was still in its log is put into it first. The
// copy isn't looked through page by page.
export function copyClosed({ dbPath, dir, reason, keep = null }) {
  prepareDir(dir);
  if (inUse(dbPath)) throw new Error('The board is running. Stop it first');
  assertRoom(dir, onDisk(dbPath));
  const file = path.join(dir, `kanban-${stamp(new Date())}-${reason}.db`);
  const partial = file + PARTIAL;
  try {
    fs.copyFileSync(dbPath, partial, fs.constants.COPYFILE_FICLONE);
    fs.chmodSync(partial, 0o600);
    const fd = fs.openSync(partial, 'r+');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    if (size(partial) !== size(dbPath)) throw new Error(`Only ${mb(size(partial))} of ${mb(size(dbPath))} were copied`);
    fs.renameSync(partial, file);
    if (keep) pruneBackups(dir, keep);
    return { name: path.basename(file), file, bytes: size(file) };
  } catch (err) {
    removeDb(partial);
    throw err;
  }
}

// ----------------------------------------------------------------- restore

const tablesOf = (db, schema) =>
  db
    .prepare(`SELECT name FROM ${schema}.sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name`)
    .all()
    .map((t) => t.name);

// Attachments are nearly all of a board's size and never change once saved. Finding the ones both boards
// have takes a while, so it happens before the transaction, which then only moves the others: agents can't
// save while it runs.
const KEPT = 'attachments';

// Replaces every row of the board with the backup's, in one transaction.
// A restore must not undo a revoked token, nor bring back the old secret of a replaced one. People do get back the access
// they had, and so do agents the board no longer knows: whoever restores decides that, so they are named. Only for a backup
// of this same board. In a tx.
function accessBefore(db) {
  const boardId = (from) => db.prepare(`SELECT value FROM ${from}.board_settings WHERE key = 'board_id'`).get()?.value;
  if (boardId('main') !== boardId('backup')) return { keepEnded() {}, returning: [] };
  const kept = db.prepare('SELECT m.id, m.token_hash, m.hint, m.revoked_at FROM main.tokens m JOIN backup.tokens b ON b.id = m.id AND b.team_id = m.team_id AND b.name = m.name').all();
  const people = db.prepare(
    `SELECT u.username AS name, t.name AS team FROM backup.memberships b JOIN backup.users u ON u.id = b.user_id JOIN backup.teams t ON t.id = b.team_id
     WHERE NOT EXISTS (SELECT 1 FROM main.memberships m JOIN main.users w ON w.id = m.user_id WHERE m.team_id = b.team_id AND w.username = u.username) ORDER BY 1`,
  );
  const agents = db.prepare(
    `SELECT b.name, t.name AS team FROM backup.tokens b JOIN backup.teams t ON t.id = b.team_id
     WHERE b.revoked_at IS NULL AND NOT EXISTS (SELECT 1 FROM main.tokens m WHERE m.id = b.id AND m.team_id = b.team_id AND m.name = b.name) ORDER BY 1`,
  );
  const returning = [people, agents].flatMap((q) => q.all().map(({ name, team }) => ({ name, team })));
  return {
    keepEnded() {
      // First out of each other's way: a hash is unique.
      for (const { id } of kept) db.prepare('UPDATE main.tokens SET token_hash = ? WHERE id = ?').run(`restoring ${id}`, id);
      for (const t of kept) {
        db.prepare('UPDATE main.tokens SET token_hash = ?, hint = ?, revoked_at = COALESCE(?, revoked_at) WHERE id = ?').run(t.token_hash, t.hint, t.revoked_at, t.id);
      }
    },
    returning,
  };
}

// Returns the people and agents it gives access back to: [{name, team}].
function copyInto(dbPath, source) {
  const db = openDb(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 30000; PRAGMA foreign_keys = OFF;');
    db.prepare('ATTACH ? AS backup').run(source);
    const tables = tablesOf(db, 'main');
    if (tables.join() !== tablesOf(db, 'backup').join()) throw new Error("The backup's tables don't match this version's");
    const columnsOf = (table) => db.prepare(`PRAGMA main.table_info("${table}")`).all().map((c) => `"${c.name}"`);
    db.exec(`CREATE TEMP TABLE same AS SELECT m.id FROM main.${KEPT} m JOIN backup.${KEPT} b ON b.id = m.id
             WHERE ${columnsOf(KEPT).map((c) => `m.${c} IS b.${c}`).join(' AND ')}`);
    db.exec('BEGIN IMMEDIATE');
    try {
      const access = accessBefore(db);
      // Still the same files? One could have been deleted, and its number used again, since they were compared.
      const { gone } = db
        .prepare(`SELECT COUNT(*) AS gone FROM temp.same s JOIN backup.${KEPT} b ON b.id = s.id LEFT JOIN main.${KEPT} m ON m.id = s.id AND m.created_at = b.created_at AND m.size = b.size WHERE m.id IS NULL`)
        .get();
      if (gone) throw new Error('Files were deleted from the board while it was being compared with the backup. Nothing was changed; try again');
      for (const table of tables) {
        const columns = columnsOf(table).join(', ');
        const others = table === KEPT ? 'WHERE id NOT IN (SELECT id FROM temp.same)' : '';
        db.exec(`DELETE FROM main."${table}" ${others}; INSERT INTO main."${table}" (${columns}) SELECT ${columns} FROM backup."${table}" ${others};`);
        const [now, want] = ['main', 'backup'].map((s) => db.prepare(`SELECT COUNT(*) AS n FROM ${s}."${table}"`).get().n);
        if (now !== want) throw new Error(`Only ${now} of ${want} rows of ${table} were restored`);
      }
      access.keepEnded();
      db.exec('COMMIT; DETACH backup');
      return access.returning;
    } catch (err) {
      if (db.isTransaction !== false) db.exec('ROLLBACK');
      throw err;
    }
  } finally {
    db.close();
  }
}

// Puts the file itself in place, for when there's no usable board to copy into: none yet, a damaged one, or
// one a newer version has changed. What was there is kept beside it.
function swapIn(dbPath, source) {
  let moved = null;
  if (fs.existsSync(dbPath)) {
    moved = `${dbPath}.replaced-${stamp(new Date())}`;
    for (const end of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + end)) fs.renameSync(dbPath + end, moved + end);
  }
  fs.renameSync(source, dbPath);
  return moved;
}

// Whether another process has the board open: leaving WAL mode needs it to itself.
function inUse(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 0');
    return db.prepare('PRAGMA journal_mode = DELETE').get().journal_mode !== 'delete';
  } catch (err) {
    if (/locked|busy/i.test(err.message)) return true;
    throw err;
  } finally {
    db.close();
  }
}

// `which` is a file, the name of a backup in the folder, or "latest".
export function findBackup(which, dir) {
  if (which !== 'latest') {
    const named = path.join(dir, path.basename(which));
    if (!fs.existsSync(which) && fs.existsSync(named)) return named;
    return which;
  }
  // Not the safety copies: "latest" twice in a row should give the same board, not undo itself.
  const [newest] = listBackups(dir).filter((b) => ['auto', 'manual'].includes(b.reason));
  if (!newest) throw new Error(`There are no backups in ${dir} yet`);
  return newest.file;
}

// Restores a backup and returns what it did. The current board is backed up first; if that isn't possible
// because it's damaged, its files are kept beside the restored one.
export function restoreBackup({ dbPath, dir, which = 'latest', keep = null }) {
  const from = findBackup(which, dir);
  const found = inspectBoard(from);
  if (found.version > MIGRATIONS.length) {
    throw new Error(`${from} was made by a newer version of AI Kanban (database version ${found.version}, this one knows ${MIGRATIONS.length}). Upgrade first.`);
  }
  prepareDir(dir);
  const home = path.dirname(path.resolve(dbPath));
  fs.mkdirSync(home, { recursive: true });
  // Beside the board: a working copy, and the transaction's log until it's merged. With the backups: the current board.
  const shared = fs.statSync(home).dev === fs.statSync(dir).dev;
  assertRoom(home, 2 * size(from) + (shared ? onDisk(dbPath) : 0));

  // The backup itself is never changed: a copy is brought up to this version, and that goes in.
  const ready = path.join(home, `restore-${stamp(new Date())}.db${PARTIAL}`);
  try {
    fs.copyFileSync(from, ready, fs.constants.COPYFILE_FICLONE);
    fs.chmodSync(ready, 0o600);
    const db = openDb(ready);
    // It must not bring back access that ended since: everyone signs in again, and old links stay dead.
    db.exec("DELETE FROM sessions; UPDATE one_time_links SET cancelled_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE used_at IS NULL AND cancelled_at IS NULL");
    db.close();

    let current = null;
    let damaged = null;
    if (fs.existsSync(dbPath)) {
      try {
        current = inspectBoard(dbPath);
      } catch (err) {
        damaged = err.message;
      }
    }
    const newer = Boolean(current && current.version > MIGRATIONS.length);
    if (newer && inUse(dbPath)) throw new Error('A newer version of the board is running. Stop it first, then restore.');
    const saved = current ? writeBackup({ dbPath, dir, reason: 'before-restore' }) : null;
    let moved = null;
    let returning = [];
    if (current && !newer) returning = copyInto(dbPath, ready);
    else moved = swapIn(dbPath, ready);
    if (keep) pruneBackups(dir, keep);
    return { from, ...found, saved: saved?.file ?? null, moved, damaged, newer, returning, restart: Boolean(damaged) };
  } finally {
    removeDb(ready);
  }
}

// ---------------------------------------------------------------- schedule

// Makes backups while the board runs, in a worker so nobody waits for one.
export class Backups {
  constructor({ dbPath, dir, everyHours = 24, keep = 7, onChange = () => {}, log = () => {} }) {
    Object.assign(this, { dbPath, dir: path.resolve(dir), everyHours, keep, onChange, log });
    this.failure = null;
    this.retryAt = 0;
    this.running = null;
  }

  start() {
    if (this.everyHours <= 0 || this.timer) return;
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref();
    this.tick();
  }

  // Due when the newest backup is older than the interval and the board has changed since.
  due(at = Date.now()) {
    if (this.everyHours <= 0 || at < this.retryAt) return false;
    const [newest] = this.listed();
    if (!newest) return true;
    const last = Date.parse(newest.at);
    return at - last >= this.everyHours * 3_600_000 && this.changedAt() > last;
  }

  changedAt() {
    return Math.max(...['', '-wal'].map((end) => fs.statSync(this.dbPath + end, { throwIfNoEntry: false })?.mtimeMs ?? 0));
  }

  listed() {
    try {
      return listBackups(this.dir);
    } catch {
      return []; // An unreadable folder: the next backup fails and says why.
    }
  }

  tick() {
    if (!this.running && this.due()) this.run('auto').catch(() => {});
  }

  // One at a time: asking while one runs waits for it, then makes another.
  async run(reason = 'manual') {
    while (this.running) await this.running.catch(() => {});
    this.running = this.work(reason);
    try {
      const made = await this.running;
      const recovered = this.failure !== null;
      this.failure = null;
      this.retryAt = 0;
      this.log(`Backup made: ${made.file} (${mb(made.bytes)})`);
      if (recovered || reason !== 'auto') this.onChange();
      return made;
    } catch (err) {
      this.failure = { at: new Date().toISOString(), error: err.message };
      this.retryAt = Date.now() + Math.min(RETRY_MS, this.everyHours * 3_600_000 || RETRY_MS);
      this.log(`Backup failed: ${err.message}`);
      this.onChange();
      throw err;
    } finally {
      this.running = null;
    }
  }

  work(reason) {
    return new Promise((resolve, reject) => {
      const worker = new Worker(new URL('./backup-worker.js', import.meta.url), {
        workerData: { dbPath: this.dbPath, dir: this.dir, reason, keep: this.keep },
      });
      worker.once('message', ({ made, error }) => (error ? reject(new Error(error)) : resolve(made)));
      worker.once('error', reject);
      worker.once('exit', () => reject(new Error('The backup stopped before it finished')));
    });
  }

  status() {
    const all = this.listed();
    const [last] = all;
    const next = last ? Date.parse(last.at) + this.everyHours * 3_600_000 : Date.now();
    return {
      enabled: this.everyHours > 0,
      every_hours: this.everyHours,
      keep: this.keep,
      dir: this.dir,
      running: this.running !== null,
      last: last ? { name: last.name, at: last.at, reason: last.reason, bytes: last.bytes } : null,
      count: all.length,
      bytes: all.reduce((sum, b) => sum + b.bytes, 0),
      next_at: this.everyHours > 0 ? new Date(Math.max(next, this.retryAt)).toISOString() : null,
      failure: this.failure,
    };
  }

  // Lets a backup under way finish: it only reads, and it is seconds from done.
  async stop() {
    clearInterval(this.timer);
    this.timer = null;
    await this.running?.catch(() => {});
  }
}
