// Opening a board another version last used: it is backed up and upgraded in one go, or left exactly as it was.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { listBackups, restoreBackup } from '../src/backups.js';
import { MIGRATIONS, openDb, versionOf } from '../src/db.js';
import { BoardError, openBoard } from '../src/upgrade.js';
import { VERSION } from '../src/version.js';
import { startServer } from './helpers.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BOARDS = path.join(REPO, 'test', 'boards');
const saved = fs.readdirSync(BOARDS).filter((f) => f.endsWith('.db.gz')).sort();
const NEWEST = '2026-12-21-da26abd.db.gz';

function unpack(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-safe-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'kanban.db');
  if (name) fs.writeFileSync(dbPath, gunzipSync(fs.readFileSync(path.join(BOARDS, name))));
  return { dir, dbPath, backups: path.join(dir, 'backups') };
}
const sha = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const copies = (dir) => listBackups(dir).filter((b) => b.reason === 'before-upgrade');

// Every row of the tables and columns a board had, so it can be compared after they've grown.
function shapeOf(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name);
  const shape = tables.map((name) => [name, db.prepare(`PRAGMA table_info("${name}")`).all().map((c) => c.name)]);
  db.close();
  return shape;
}
function rows(file, shape) {
  const db = new DatabaseSync(file, { readOnly: true });
  const out = shape.map(([name, columns]) => {
    const list = columns.map((c) => `"${c}"`).join(', ');
    return [name, db.prepare(`SELECT ${list} FROM "${name}" ORDER BY ${list}`).all()];
  });
  db.close();
  return out;
}
const refused = (fn) => {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof BoardError, err.stack);
    return err.message;
  }
  return assert.fail('The board was opened');
};

for (const name of saved) {
  test(`a board saved by ${name.replace('.db.gz', '')} is backed up, upgraded whole and usable`, async (t) => {
    const { dbPath, backups } = unpack(t, name);
    const version = versionOf(dbPath);
    const shape = shapeOf(dbPath);
    const before = rows(dbPath, shape);
    assert.ok(before.find(([table]) => table === 'tasks')[1].length === 12);
    const log = [];
    const s = await startServer({ dbPath, backups: { dir: backups, everyHours: 0, keep: 7 }, log: (line) => log.push(line) });
    t.after(() => s.close());
    assert.equal(versionOf(dbPath), MIGRATIONS.length);
    // A loop that runs has the time taken off in which the board wasn't there: days, for a saved one. The rest is as it was.
    const apart = (all) => all.map(([table, list]) => [table, table === 'project_loops' ? list.map((r) => ({ ...r, active_ms: r.status === 'running' ? null : r.active_ms })) : list]);
    assert.deepEqual(apart(rows(dbPath, shape)), apart(before));
    for (const loop of before.find(([table]) => table === 'project_loops')?.[1].filter((l) => l.status === 'running') ?? []) {
      const more = s.app.kanban.runs.activeMs(s.app.kanban.loopRow(loop.project_id)) - (loop.active_ms ?? 0);
      assert.ok(more >= 0 && more < 3_600_000, `${more} ms`);
    }
    const [copy] = copies(backups);
    if (version < MIGRATIONS.length) {
      assert.equal(versionOf(copy.file), version);
      assert.deepEqual(rows(copy.file, shape), before);
      assert.ok(log.some((line) => line.includes(copy.file)), 'the log says where the copy is');
    } else assert.equal(copy, undefined);

    // It goes on where it was: a review waits, the next task can be taken, the picture opens.
    const [waiting] = (await s.call('GET', '/api/tasks?project=APP&status=review')).body;
    assert.equal((await s.director('POST', `/api/tasks/${waiting.key}/review`, { verdict: 'accept' })).body.status, 'done');
    assert.equal((await s.call('POST', '/api/projects/APP/claim-next', {}, 'bob')).status, 200);
    const [picture] = (await s.call('GET', `/api/tasks/${waiting.key}/attachments`)).body;
    assert.equal(await (await fetch(s.base + picture.url)).text(), 'a small picture');
  });
}

test('every version released so far has a saved board in test/boards', () => {
  const released = [...fs.readFileSync(path.join(REPO, 'CHANGELOG.md'), 'utf8').matchAll(/^## (\S+)$/gm)].map((m) => m[1]).filter((v) => v !== VERSION);
  for (const version of released) assert.ok(saved.includes(`v${version}.db.gz`), `Make one from the ${version} tag: node scripts/saved-board.js <checkout> test/boards/v${version}.db.gz`);
});

test('a failed upgrade leaves the board as it was, even when an earlier step worked, and says how to go on', (t) => {
  const { dbPath, backups } = unpack(t, NEWEST);
  const version = versionOf(dbPath);
  const shape = shapeOf(dbPath);
  const before = rows(dbPath, shape);
  const broken = [...MIGRATIONS, 'DELETE FROM comments', 'ALTER TABLE nowhere ADD COLUMN x'];
  const open = (migrations) => openBoard(dbPath, { dir: backups, migrations });

  const message = refused(() => open(broken));
  assert.match(message, /failed: no such table: nowhere/);
  assert.match(message, /Nothing was changed.*start the version of AI Kanban you had before/s);
  const [copy] = copies(backups);
  assert.ok(message.includes(copy.file));
  assert.equal(versionOf(dbPath), version, 'the version before can still open it');
  assert.deepEqual(shapeOf(dbPath), shape);
  assert.deepEqual(rows(dbPath, shape), before);

  // A server that keeps restarting doesn't pile up copies of the same board.
  refused(() => open(broken));
  refused(() => open(broken));
  assert.equal(copies(backups).length, 1);
  // But once someone has worked on with the old version, that copy is out of date.
  const old = new DatabaseSync(dbPath);
  old.exec("INSERT INTO comments (task_id, author, body, created_at) VALUES (1, 'ann', 'meanwhile', '2026-12-24')");
  old.close();
  refused(() => open(broken));
  assert.equal(copies(backups).length, 2);

  open(MIGRATIONS).close();
  assert.equal(versionOf(dbPath), MIGRATIONS.length);
  assert.ok(!fs.existsSync(path.join(backups, 'failed-upgrade.json')));
});

test('a board a newer version used is refused without changing a byte, by the server too', (t) => {
  const { dbPath, backups } = unpack(t);
  openDb(dbPath).close();
  openBoard(dbPath, { dir: backups, migrations: [...MIGRATIONS, 'CREATE TABLE later (x)'] }).close();
  const [copy] = copies(backups);
  const before = sha(dbPath);

  const message = refused(() => openBoard(dbPath, { dir: backups }));
  assert.ok(message.includes(`its database version is ${MIGRATIONS.length + 1}, and this one knows up to ${MIGRATIONS.length}`), message);
  assert.ok(message.includes(`AI Kanban ${VERSION}`) && message.includes(`restore ${copy.name}`), message);
  assert.throws(() => openDb(dbPath), /newer version/);

  const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/index.js'], { cwd: REPO, encoding: 'utf8', timeout: 20_000, env: { ...process.env, DB_PATH: dbPath, BACKUP_DIR: backups, PORT: '0' } });
  assert.equal(run.status, 1);
  assert.equal(run.stderr.trim(), message, 'just the message, no stack trace');
  assert.equal(sha(dbPath), before);

  // The way back that the message gives works.
  restoreBackup({ dbPath, dir: backups, which: copy.name });
  assert.equal(versionOf(dbPath), MIGRATIONS.length);
  openBoard(dbPath, { dir: backups }).close();
});

test('no backup, no upgrade: with nowhere to put the copy the board stays as it was', (t) => {
  const { dir, dbPath } = unpack(t, NEWEST);
  const before = sha(dbPath);
  fs.writeFileSync(path.join(dir, 'a-file'), '');
  const message = refused(() => openBoard(dbPath, { dir: path.join(dir, 'a-file') }));
  assert.match(message, /couldn't be backed up first.*Nothing was changed.*BACKUP_DIR/s);
  assert.equal(sha(dbPath), before);
});

test('a new board needs no copy, and a damaged one is named as such', (t) => {
  const { dir, dbPath, backups } = unpack(t);
  openBoard(dbPath, { dir: backups }).close();
  openBoard(dbPath, { dir: backups }).close();
  assert.ok(!fs.existsSync(backups));
  const damaged = path.join(dir, 'damaged.db');
  fs.writeFileSync(damaged, 'x'.repeat(8192));
  assert.match(refused(() => openBoard(damaged, { dir: backups })), /can't be read.*restore latest/s);
});
