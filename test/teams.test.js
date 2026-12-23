// Teams, people and roles as they are stored (docs/design/teams.md, section 2). Signing in and enforcing roles have
// their own tests.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { restoreBackup, writeBackup } from '../src/backups.js';
import { MIGRATIONS, openDb } from '../src/db.js';
import { startServer } from './helpers.js';

const BEFORE_TEAMS = MIGRATIONS.findIndex((sql) => sql.includes('CREATE TABLE teams'));
const tmp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-teams-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const server = async (t, opts) => {
  const s = await startServer(opts);
  t.after(() => s.close());
  return s;
};
const tablesOf = (db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);

// Puts three rows in every table there is, with something in every column but the optional JSON ones, so a table added later can't be forgotten.
function fillEveryTable(db) {
  db.exec('PRAGMA foreign_keys = OFF');
  for (const table of tablesOf(db)) {
    const columns = db.prepare(`PRAGMA table_info("${table}")`).all();
    const refs = new Set(db.prepare(`PRAGMA foreign_key_list("${table}")`).all().map((f) => f.from));
    for (let n = 1; n <= 3; n++) {
      const values = columns.map((c) => {
        if (c.name === 'id' || refs.has(c.name)) return n;
        if (/^(settings|config|seen|match|detail|context_baseline)$/.test(c.name)) return '{}';
        if (/^\s*'\[\]'/.test(c.dflt_value ?? '')) return '[]';
        if (table === 'projects' && c.name === 'key') return `OLD${n}`;
        if (table === 'tasks' && c.name === 'status') return ['todo', 'review', 'done'][n - 1];
        if (/^(handoff|checkpoint|escalation|completion_proposal|plan_state|result)$/.test(c.name)) return null; // JSON, or nothing
        if (c.type === 'BLOB') return Buffer.from([n, 0, 255]);
        if (c.type === 'INTEGER') return n;
        if (c.type === 'REAL') return n + 0.5;
        return /_at$/.test(c.name) ? `2026-12-0${n}T10:00:00.000Z` : `${table} ${c.name} ${n}`;
      });
      db.prepare(`INSERT INTO "${table}" (${columns.map((c) => `"${c.name}"`).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...values);
    }
  }
  db.exec('PRAGMA foreign_keys = ON');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
}

test('a board from before teams keeps every row of every table, in one team that owns every project', async (t) => {
  const file = path.join(tmp(t), 'kanban.db');
  const old = new DatabaseSync(file);
  for (const sql of MIGRATIONS.slice(0, BEFORE_TEAMS)) old.exec(sql);
  old.exec(`PRAGMA user_version = ${BEFORE_TEAMS}`);
  fillEveryTable(old);
  const tables = tablesOf(old).map((name) => ({ name, columns: old.prepare(`PRAGMA table_info("${name}")`).all().map((c) => `"${c.name}"`).join(', ') }));
  const dump = (db) => tables.map(({ name, columns }) => [name, db.prepare(`SELECT ${columns} FROM "${name}" ORDER BY 1, 2`).all()]);
  const before = dump(old);
  assert.ok(tables.length === 17 && before.every(([, rows]) => rows.length === 3));
  old.close();

  const db = openDb(file);
  assert.deepEqual(dump(db), before);
  assert.deepEqual(db.prepare('SELECT DISTINCT team_id FROM projects').all().map((r) => r.team_id), [1]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM teams').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users').get().n, 0);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  db.close();

  const s = await server(t, { dbPath: file });
  assert.equal(s.app.kanban.teams.mode(), 'personal');
  assert.deepEqual((await s.call('GET', '/api/projects')).body.map((p) => p.key), ['OLD1', 'OLD2', 'OLD3']);
  assert.equal((await s.call('GET', '/api/tasks/OLD1-1')).body.title, 'tasks title 1');
});

test('the database refuses a project without a team, and a team with projects can’t be deleted', async (t) => {
  const s = await server(t);
  const { db } = s.app.kanban;
  await s.director('POST', '/api/projects', { key: 'APP' });
  const insert = db.prepare("INSERT INTO projects (key, name, team_id, created_at, updated_at) VALUES (?, 'x', ?, 'x', 'x')");
  assert.throws(() => insert.run('NONE', null), /a project needs a team/);
  assert.throws(() => insert.run('GHOST', 99), /FOREIGN KEY/);
  assert.throws(() => db.exec("UPDATE projects SET team_id = NULL WHERE key = 'APP'"), /a project needs a team/);
  assert.throws(() => db.exec('DELETE FROM teams'), /FOREIGN KEY/);
  assert.throws(() => s.app.kanban.teams.remove(1), /still has 1 project/);
});

test('a one-person board shows nothing about teams, and nobody can pick one through the API', async (t) => {
  const s = await server(t);
  const made = await s.director('POST', '/api/projects', { key: 'APP', team: 99, team_id: 99 });
  assert.equal(made.status, 201);
  for (const body of [made.body, (await s.call('GET', '/api/projects')).body[0], (await s.call('GET', '/api/projects/APP')).body]) {
    assert.deepEqual(Object.keys(body).filter((k) => /team/.test(k)), []);
  }
  assert.equal(s.app.kanban.teams.get(1).project_count, 1);
});

test('two teams share a board: each owns its projects, and with two a new project must say whose it is', async (t) => {
  const s = await server(t);
  const { kanban } = s.app;
  const { teams } = kanban;
  await kanban.createProject({ key: 'ONE' }, 'ann');
  const second = teams.create({ name: 'Second' });
  await kanban.createProject({ key: 'TWO' }, 'bob', { team: second.id });
  await assert.rejects(kanban.createProject({ key: 'LOST' }, 'ann'), /several teams/);
  await assert.rejects(kanban.createProject({ key: 'LOST' }, 'ann', { team: 99 }), /Team not found/);
  // Keys mean one thing on the whole board.
  await assert.rejects(kanban.createProject({ key: 'ONE' }, 'bob', { team: second.id }), /already exists/);
  assert.deepEqual(teams.list().map((x) => [x.name, x.project_count]), [['My team', 1], ['Second', 1]]);

  assert.throws(() => teams.create({ name: 'second' }), /already a team/);
  assert.throws(() => teams.rename(second.id, { name: 'MY TEAM' }), /already a team/);
  assert.equal(teams.rename(second.id, { name: 'SECOND' }).name, 'SECOND');
  kanban.deleteProject('TWO', 'bob', { role: 'director' });
  assert.deepEqual(teams.remove(second.id), { deleted: 'SECOND' });
  kanban.deleteProject('ONE', 'ann', { role: 'director' });
  assert.throws(() => teams.remove(1), /at least one team/);
});

test('people join teams with one role in each, and a team always keeps an admin', async (t) => {
  const s = await server(t);
  const { teams } = s.app.kanban;
  const second = teams.create({ name: 'Second' });
  const ann = teams.createUser({ username: 'ann', display_name: 'Ann A.' });
  const bob = teams.createUser({ username: 'bob' });
  assert.equal(bob.display_name, 'bob');
  assert.ok(!('password_hash' in ann));

  teams.setRole(1, ann.id, 'admin');
  teams.setRole(second.id, ann.id, 'viewer');
  teams.setRole(1, bob.id, 'member');
  assert.deepEqual([teams.roleOf(1, ann.id), teams.roleOf(second.id, ann.id), teams.roleOf(second.id, bob.id)], ['admin', 'viewer', null]);
  assert.deepEqual(teams.members(1).map((m) => [m.username, m.role]), [['ann', 'admin'], ['bob', 'member']]);
  assert.throws(() => teams.setRole(1, bob.id, 'owner'), /Invalid role/);
  assert.throws(() => teams.setRole(1, 99, 'member'), /Person not found/);

  assert.throws(() => teams.setRole(1, ann.id, 'member'), /last admin/);
  assert.throws(() => teams.removeMember(1, ann.id), /last admin/);
  teams.setRole(1, bob.id, 'admin');
  // Someone whose account is switched off can't run a team.
  s.app.kanban.db.prepare("UPDATE users SET disabled_at = 'x' WHERE id = ?").run(bob.id);
  assert.throws(() => teams.removeMember(1, ann.id), /last admin/);
  s.app.kanban.db.prepare('UPDATE users SET disabled_at = NULL WHERE id = ?').run(bob.id);
  assert.deepEqual(teams.removeMember(1, ann.id), { removed: 'ann', team: 'My team' });
  assert.equal(teams.roleOf(second.id, ann.id), 'viewer');
  assert.throws(() => teams.removeMember(1, ann.id), /isn't in/);
});

test('usernames are unique ignoring case and can’t be mistaken for the board or a subagent', async (t) => {
  const { teams } = (await server(t)).app.kanban;
  teams.createUser({ username: 'Zoë.k-1' });
  assert.throws(() => teams.createUser({ username: 'ANN/helper' }), /only letters/);
  for (const username of ['two words', '-dash', '', undefined]) assert.throws(() => teams.createUser({ username }), /username/i);
  for (const username of ['human', 'Director', 'SYSTEM', 'runner', 'anonymous']) assert.throws(() => teams.createUser({ username }), /uses itself/);
  teams.createUser({ username: 'ann' });
  assert.throws(() => teams.createUser({ username: 'ANN' }), /is taken/);
});

test('a backup brings back teams, people and roles, over a board that has others', async (t) => {
  const dir = tmp(t);
  const file = path.join(dir, 'kanban.db');
  const s = await startServer({ dbPath: file });
  const { teams } = s.app.kanban;
  const id = s.app.kanban.db.prepare("SELECT value FROM board_settings WHERE key = 'board_id'").get().value;
  assert.match(id, /^[0-9a-f]{16}$/);
  const second = teams.create({ name: 'Second' });
  teams.setRole(second.id, teams.createUser({ username: 'ann' }).id, 'admin');
  await s.app.kanban.createProject({ key: 'TWO' }, 'ann', { team: second.id });
  await s.close();
  const made = writeBackup({ dbPath: file, dir: path.join(dir, 'backups'), reason: 'manual', keep: 7 });

  const other = path.join(dir, 'other.db');
  const o = await startServer({ dbPath: other });
  await o.director('POST', '/api/projects', { key: 'GONE' });
  await o.close();
  restoreBackup({ dbPath: other, dir: path.join(dir, 'other-backups'), which: path.join(dir, 'backups', made.name) });
  const r = await server(t, { dbPath: other });
  assert.deepEqual(r.app.kanban.teams.list().map((x) => [x.name, x.project_count, x.member_count]), [['My team', 0, 0], ['Second', 1, 1]]);
  assert.equal(r.app.kanban.db.prepare("SELECT value FROM board_settings WHERE key = 'board_id'").get().value, id);
});
