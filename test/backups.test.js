import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { Backups, inspectBoard, listBackups, pruneBackups, restoreBackup, writeBackup } from '../src/backups.js';
import { readConfig } from '../src/config.js';
import { MIGRATIONS } from '../src/db.js';
import { startServer } from './helpers.js';

const ADMIN = fileURLToPath(new URL('../src/admin.js', import.meta.url));
const HOUR = 3_600_000;

function folder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-backup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, dbPath: path.join(dir, 'kanban.db'), backups: path.join(dir, 'backups') };
}

// A board on disk, with a project B1 and backups that run only when asked.
async function board(t, opts = {}) {
  const at = folder(t);
  const s = await startServer({ dbPath: at.dbPath, backups: { dir: at.backups, everyHours: 24, keep: 3 }, ...opts });
  let open = true;
  const close = async () => {
    if (open) await s.close();
    open = false;
  };
  t.after(close);
  await s.director('POST', '/api/projects', { key: 'B1', name: 'Before' });
  return { ...s, ...at, close };
}

const addTask = async (s, title) => {
  const res = await s.call('POST', '/api/tasks', { project: 'B1', title, status: 'todo' });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body;
};
const titles = async (s) => (await s.call('GET', '/api/tasks?project=B1&limit=1000')).body.map((t) => t.title).sort();

// Runs the operator's command as its own process, as a person would.
function admin(at, args, stdin) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', ADMIN, ...args], {
      env: { ...process.env, DB_PATH: at.dbPath, BACKUP_DIR: at.backups, BACKUP_KEEP: '3' },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('close', (code) => resolve({ code, out, err }));
    child.stdin.end(stdin);
  });
}

// Every row of every table, so two boards can be compared whole.
function dump(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all().map((t) => t.name);
    return Object.fromEntries(
      tables.map((t) => [t, db.prepare(`SELECT * FROM "${t}"`).all().map((row) => JSON.stringify(row, (_, v) => (v instanceof Uint8Array ? Buffer.from(v).toString('base64') : v))).sort()]),
    );
  } finally {
    db.close();
  }
}

test('a busy board is backed up whole, and restored elsewhere it is the same board', async (t) => {
  const s = await board(t);
  const image = Buffer.alloc(300_000, 7);
  const first = await addTask(s, 'has a file');
  const upload = await fetch(`${s.base}/api/tasks/${first.key}/attachments?filename=a.png`, { method: 'POST', headers: { 'content-type': 'image/png', 'x-agent': 'x' }, body: image });
  assert.equal(upload.status, 201);

  // Agents keep writing for as long as the backups take.
  let busy = true;
  let written = 0;
  const writers = [1, 2, 3].map(async (n) => {
    while (busy) {
      const task = await addTask(s, `w${n}-${written++}`);
      await s.call('POST', `/api/tasks/${task.key}/comments`, { body: 'busy' }, `w${n}`);
    }
  });
  while (written < 20) await new Promise((r) => setTimeout(r, 5));
  // A backup takes so little that on a busy computer it can be over before this process gets a turn. One that holds the board up lets nothing
  // through, however often it is made.
  let [made, before, during] = [null, 0, 0];
  for (let tries = 0; tries < 10 && during === before; tries++) {
    before = written;
    made = await s.app.backups.run('manual');
    during = written;
  }
  busy = false;
  await Promise.all(writers);
  assert.ok(during > before, 'the board kept answering while it was backed up');

  const copy = dump(made.file);
  assert.ok(copy.tasks.length >= before - 3 && copy.tasks.length <= written + 1, `${copy.tasks.length} tasks, ${before}–${written} written`);
  // A task and its log entry are written together, so a copy with one but not the other was torn.
  const logged = copy.activity.map((r) => JSON.parse(r)).filter((a) => a.action === 'created').length;
  assert.equal(logged, copy.tasks.length);
  assert.equal(JSON.parse(copy.attachments[0]).data, image.toString('base64'));

  const elsewhere = folder(t);
  const out = await admin(elsewhere, ['restore', made.file]);
  assert.equal(out.code, 0, out.err);
  assert.match(out.out, /Restored .*1 projects, \d+ tasks, 1 attachments/);
  assert.deepEqual(dump(elsewhere.dbPath), copy);
  assert.equal(fs.statSync(made.file).mode & 0o077, 0, 'only its owner can read a backup');
});

test('restoring under a running board: its pages reload, it needs no restart, and it can be undone', async (t) => {
  const s = await board(t);
  await addTask(s, 'kept');
  const good = await s.app.backups.run('manual');
  await addTask(s, 'a mistake');

  const stream = await fetch(`${s.base}/api/events?project=B1`);
  const reader = stream.body.getReader();
  const seen = (async () => {
    let text = '';
    while (!text.includes('board.replaced')) text += Buffer.from((await reader.read()).value ?? []).toString();
    return true;
  })();

  const out = await admin(s, ['restore', 'latest']);
  assert.equal(out.code, 0, out.err);
  assert.deepEqual(await titles(s), ['kept']);
  assert.ok(await seen);
  await reader.cancel();
  assert.equal((await addTask(s, 'life goes on')).key, 'B1-2', 'numbers carry on from the restored board');

  // "latest" is still the backup from before, not the safety copy the restore just made.
  assert.match((await admin(s, ['restore', 'latest'])).out, new RegExp(good.name));
  const undo = listBackups(s.backups).filter((b) => b.reason === 'before-restore').at(-1);
  assert.equal((await admin(s, ['restore', undo.name])).code, 0);
  assert.deepEqual(await titles(s), ['a mistake', 'kept']);
});

test('attachments both boards have are kept, changed and missing ones come from the backup', async (t) => {
  const s = await board(t);
  const task = await addTask(s, 'files');
  const upload = (name, byte) =>
    fetch(`${s.base}/api/tasks/${task.key}/attachments?filename=${name}`, { method: 'POST', headers: { 'content-type': 'image/png', 'x-agent': 'x' }, body: Buffer.alloc(9000, byte) }).then((r) => r.json());
  await upload('same.png', 1);
  const changed = await upload('changed.png', 2);
  const deleted = await upload('deleted.png', 3);
  const { file } = await s.app.backups.run('manual');
  // The last file's number is used again by another one of the same size.
  await s.director('DELETE', `/api/attachments/${deleted.id}`);
  assert.equal((await upload('newer.png', 4)).id, deleted.id);
  await upload('extra.png', 5);
  const other = new DatabaseSync(s.dbPath);
  other.prepare('UPDATE attachments SET data = ? WHERE id = ?').run(Buffer.alloc(9000, 9), changed.id);
  other.close();
  restoreBackup({ dbPath: s.dbPath, dir: s.backups, which: file });
  assert.deepEqual(dump(s.dbPath), dump(file));
});

test('while something else holds the database, the board says it is busy instead of failing', async (t) => {
  const s = await board(t);
  s.app.kanban.db.exec('PRAGMA busy_timeout = 50');
  const other = new DatabaseSync(s.dbPath);
  other.exec('BEGIN IMMEDIATE');
  const res = await s.call('POST', '/api/tasks', { project: 'B1', title: 'x' });
  assert.equal(res.status, 503);
  assert.match(res.body.error, /busy.*try again/);
  other.exec('ROLLBACK');
  other.close();
  await addTask(s, 'x');
});

test('a backup can come from stdin, as with docker compose exec', async (t) => {
  const s = await board(t);
  await addTask(s, 'kept');
  const { file } = await s.app.backups.run('manual');
  const elsewhere = folder(t);
  assert.equal((await admin(elsewhere, ['restore', '-'], fs.readFileSync(file))).code, 0);
  assert.deepEqual(dump(elsewhere.dbPath), dump(file));
  assert.deepEqual(fs.readdirSync(elsewhere.backups), [], 'nothing left behind');
  const bad = await admin(elsewhere, ['restore', '-'], 'not a board');
  assert.equal(bad.code, 1);
  assert.match(bad.err, /can't be used/);
  assert.deepEqual(dump(elsewhere.dbPath), dump(file), 'a bad file changes nothing');
});

test('an older backup is brought up to date, and a newer one is refused before anything changes', async (t) => {
  const s = await board(t);
  await addTask(s, 'current');
  const old = path.join(s.dir, 'old.db');
  const db = new DatabaseSync(old);
  for (const sql of MIGRATIONS.slice(0, 5)) db.exec(sql);
  db.exec("PRAGMA user_version = 5; INSERT INTO projects (id, key, name, created_at, updated_at) VALUES (1, 'OLD', 'Old', '2026', '2026');");
  db.close();
  const untouched = fs.readFileSync(old);
  restoreBackup({ dbPath: s.dbPath, dir: s.backups, which: old });
  assert.deepEqual((await s.call('GET', '/api/projects')).body.map((p) => p.key), ['OLD']);
  assert.deepEqual(fs.readFileSync(old), untouched, 'the backup itself is never changed');

  const newer = path.join(s.dir, 'newer.db');
  fs.copyFileSync(writeBackup({ dbPath: s.dbPath, dir: s.backups }).file, newer);
  const n = new DatabaseSync(newer);
  n.exec(`PRAGMA user_version = ${MIGRATIONS.length + 1}`);
  n.close();
  const was = dump(s.dbPath);
  assert.throws(() => restoreBackup({ dbPath: s.dbPath, dir: s.backups, which: newer }), /newer version of AI Kanban/);
  assert.deepEqual(dump(s.dbPath), was);
});

test('a damaged board, or one a newer version changed, is moved aside and kept', async (t) => {
  const s = await board(t);
  await addTask(s, 'kept');
  const { file } = await s.app.backups.run('manual');
  // Changed by a newer version, and still open: it could be written to, so it is left alone.
  const newer = new DatabaseSync(s.dbPath);
  newer.exec(`PRAGMA user_version = ${MIGRATIONS.length + 1}`);
  newer.close();
  assert.throws(() => restoreBackup({ dbPath: s.dbPath, dir: s.backups, which: file }), /is running\. Stop it first/);
  await s.close();
  const out = restoreBackup({ dbPath: s.dbPath, dir: s.backups, which: file });
  assert.equal(inspectBoard(out.moved).version, MIGRATIONS.length + 1);
  assert.deepEqual(dump(s.dbPath), dump(file));

  fs.writeFileSync(s.dbPath, 'gone wrong');
  const fixed = restoreBackup({ dbPath: s.dbPath, dir: s.backups, which: file });
  assert.equal(fixed.saved, null);
  assert.equal(fs.readFileSync(fixed.moved, 'utf8'), 'gone wrong');
  assert.deepEqual(dump(s.dbPath), dump(file));
});

test('backups run on a schedule, only when something changed, and the oldest go past the limit', async (t) => {
  const s = await board(t);
  const b = s.app.backups;
  assert.equal(b.due(), true, 'the first one is due at once');
  await b.run('auto');
  assert.equal(b.due(), false);
  assert.equal(b.due(Date.now() + 25 * HOUR), false, 'nothing changed since');
  await new Promise((r) => setTimeout(r, 20));
  await addTask(s, 'a change');
  assert.equal(b.due(Date.now() + 23 * HOUR), false);
  assert.equal(b.due(Date.now() + 25 * HOUR), true);
  assert.equal(new Backups({ dbPath: s.dbPath, dir: s.backups, everyHours: 0 }).due(Date.now() + 99 * HOUR), false, '0 turns it off');

  const mine = await b.run('manual');
  fs.writeFileSync(path.join(s.backups, 'my-notes.txt'), 'not a backup');
  for (let i = 0; i < 4; i++) await b.run('auto');
  const kinds = listBackups(s.backups).map((x) => x.reason);
  assert.deepEqual([kinds.filter((k) => k === 'auto').length, kinds.filter((k) => k === 'manual').length], [3, 1]);
  assert.ok(fs.existsSync(mine.file), "one you made yourself isn't removed");
  assert.deepEqual(pruneBackups(s.backups, 1).length, 2);
  assert.ok(fs.existsSync(path.join(s.backups, 'my-notes.txt')));

  // start() makes the first one by itself.
  const fresh = folder(t);
  const auto = await startServer({ dbPath: fresh.dbPath, backups: { dir: fresh.backups, everyHours: 1, keep: 2 } });
  auto.app.backups.start();
  while (!listBackups(fresh.backups).length) await new Promise((r) => setTimeout(r, 10));
  await auto.close();
  assert.deepEqual(readConfig({ DB_PATH: '/data/kanban.db', BACKUP_HOURS: '', BACKUP_KEEP: 'x' }).backups, { dir: '/data/backups', everyHours: 24, keep: 7 });
  assert.deepEqual(readConfig({ BACKUP_HOURS: '0', BACKUP_KEEP: '0', BACKUP_DIR: '/b' }).backups, { dir: '/b', everyHours: 0, keep: 1 });
});

test('a failed backup shows on the board until one works, and never looks like a good file', async (t) => {
  const s = await board(t);
  fs.writeFileSync(s.backups, 'a file where the folder should be');
  const failed = await s.director('POST', '/api/board/backup');
  assert.equal(failed.status, 500);
  assert.match(failed.body.error, /The backup failed: /);
  const { failure, last, enabled } = (await s.director('GET', '/api/board')).body.backups;
  assert.deepEqual([Boolean(failure.at && failure.error), last, enabled], [true, null, true]);
  assert.equal(s.app.backups.due(), false, "it isn't retried in a tight loop");
  assert.equal(s.app.backups.due(Date.now() + HOUR), true);

  fs.rmSync(s.backups);
  const made = await s.director('POST', '/api/board/backup');
  assert.equal(made.status, 201);
  const now = (await s.director('GET', '/api/board')).body.backups;
  assert.deepEqual([now.failure, now.last.name, now.count], [null, made.body.name, 1]);

  // Damage inside the file is found by reading all of it, not by opening it.
  const file = path.join(s.backups, made.body.name);
  const bytes = fs.readFileSync(file);
  bytes.fill(0xff, 4096 * 3, 4096 * 5);
  const torn = path.join(s.dir, 'torn.db');
  fs.writeFileSync(torn, bytes);
  assert.throws(() => inspectBoard(torn), /can't be used/);
  assert.throws(() => inspectBoard(path.join(s.dir, 'none.db')), /No such file/);
});

test('backups are the Director’s: agents can neither see nor make them, and a board in memory has none', async (t) => {
  const s = await board(t, { directorKey: 'k' });
  assert.equal((await s.call('GET', '/api/board')).status, 403);
  assert.equal((await s.call('POST', '/api/board/backup', {}, 'x', { role: 'director' })).status, 403);
  assert.equal((await s.call('GET', '/api/board', undefined, 'human', { directorKey: 'k' })).status, 200);
  const memory = await startServer();
  t.after(() => memory.close());
  assert.deepEqual((await memory.director('GET', '/api/board')).body, { backups: null });
  assert.equal((await memory.director('POST', '/api/board/backup')).status, 409);
});
