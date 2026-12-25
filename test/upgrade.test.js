import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS, openDb } from '../src/db.js';
import { startServer } from './helpers.js';

// A board from before runners, runs and lessons existed, with a loop running and a task in review.
const BEFORE_RUNNERS = MIGRATIONS.findIndex((sql) => sql.includes('CREATE TABLE runner_jobs'));

test('a board from the previous version opens with its loop still running and its work still reviewable', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-upgrade-'));
  const file = path.join(dir, 'kanban.db');
  const old = new DatabaseSync(file);
  for (const sql of MIGRATIONS.slice(0, BEFORE_RUNNERS)) old.exec(sql);
  const ts = '2026-12-01T10:00:00.000Z';
  old.exec(`PRAGMA user_version = ${BEFORE_RUNNERS}`);
  old.prepare("INSERT INTO projects (id, key, name, settings, next_number, created_at, updated_at) VALUES (1, 'OLD', 'Old', ?, 3, ?, ?)").run(JSON.stringify({ hands_off: true, checks: [{ name: 'unit', command: 'npm test', required: true }] }), ts, ts);
  const task = old.prepare('INSERT INTO tasks (project_id, number, title, status, position, assignee, handoff, created_by, created_at, updated_at) VALUES (1, ?, ?, ?, 1, ?, ?, ?, ?, ?)');
  task.run(1, 'In review', 'review', 'ann', JSON.stringify({ summary: 'did it', files: [], media: [], checks: [{ name: 'unit', passed: true }], submitted_by: 'ann', submitted_at: ts }), 'ann', ts, ts);
  task.run(2, 'Next', 'todo', null, null, 'ann', ts, ts);
  old.prepare("INSERT INTO project_loops (project_id, status, goal, participants, config, iteration, started_at, updated_at) VALUES (1, 'running', 'g', ?, ?, 4, ?, ?)").run(
    JSON.stringify(['ann', 'bob'].map((agent) => ({ agent, roles: ['plan', 'implement', 'review'] }))),
    JSON.stringify({ max_iterations: 50, max_review_rounds: 3 }),
    ts,
    ts,
  );
  old.close();

  openDb(file).close();
  const s = await startServer({ dbPath: file });
  try {
    const loop = (await s.call('GET', '/api/projects/OLD/loop')).body;
    assert.deepEqual([loop.status, loop.iteration, loop.config.max_iterations, loop.config.stuck_minutes], ['running', 4, 50, 30]);
    const project = (await s.call('GET', '/api/projects/OLD')).body;
    assert.deepEqual([project.verification, project.merge_queue], [false, false], 'nothing new switches itself on');
    const turn = (await s.call('POST', '/api/projects/OLD/loop/next', { agent: 'bob' }, 'bob')).body;
    assert.deepEqual([turn.action, turn.task.key], ['review', 'OLD-1']);
    assert.equal((await s.call('POST', '/api/tasks/OLD-1/review', { verdict: 'accept', feedback: 'ok' }, 'bob')).body.status, 'done');
    assert.equal((await s.call('GET', '/api/projects/OLD/scoreboard')).status, 200);
  } finally {
    await s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('what tasks were told about a lesson before the upgrade stays, and proves nothing about the words it has now', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-upgrade-'));
  const file = path.join(dir, 'kanban.db');
  const old = new DatabaseSync(file);
  const at = MIGRATIONS.findIndex((sql) => sql.includes('ALTER TABLE lesson_tasks ADD COLUMN at'));
  for (const sql of MIGRATIONS.slice(0, at)) old.exec(sql);
  const ts = new Date(Date.now() - 86_400_000).toISOString();
  old.exec(`PRAGMA user_version = ${at}`);
  old.prepare("INSERT INTO projects (id, key, name, settings, next_number, created_at, updated_at, team_id) VALUES (1, 'OLD', 'Old', ?, 3, ?, ?, (SELECT MIN(id) FROM teams))").run(JSON.stringify({ hands_off: true }), ts, ts);
  old.prepare("INSERT INTO tasks (id, project_id, number, title, status, position, assignee, handoff, created_by, created_at, updated_at) VALUES (1, 1, 1, 'In review', 'review', 1, 'ann', ?, 'ann', ?, ?)").run(JSON.stringify({ summary: 'did it', files: [], media: [], checks: [], submitted_by: 'ann', submitted_at: ts }), ts, ts);
  // Nobody wrote down when it was shown, so its words may have been others then.
  old.prepare("INSERT INTO lessons (id, project_id, number, text, status, sightings, shown, recurred, created_by, created_at, updated_at) VALUES (1, 1, 1, 'Test the empty list too', 'active', 3, 4, 1, 'bob', ?, ?)").run(ts, ts);
  old.exec("INSERT INTO lesson_tasks (lesson_id, task_id, kind) VALUES (1, 1, 'shown')");
  old.close();
  const s = await startServer({ dbPath: file });
  try {
    const counts = async () => {
      const [l] = (await s.call('GET', '/api/projects/OLD/lessons')).body;
      return [l.sightings, l.shown, l.recurred];
    };
    const back = async () => assert.equal((await s.call('POST', '/api/tasks/OLD-1/review', { verdict: 'changes_requested', feedback: 'Again', lesson: 'Test the empty list too' }, 'bob')).status, 200);
    assert.deepEqual(await counts(), [3, 4, 1]);
    await back();
    assert.deepEqual(await counts(), [4, 4, 1]);
    assert.deepEqual(s.app.kanban.q('SELECT kind, edition FROM lesson_tasks ORDER BY edition').all().map((r) => [r.kind, r.edition]), [['shown', 0], ['seen', 1]]);
  } finally {
    await s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a lesson that a person wrote before the upgrade still counts as theirs, and one of the board or an agent doesn\'t', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-upgrade-'));
  const file = path.join(dir, 'kanban.db');
  const old = openDb(file, { migrations: MIGRATIONS.slice(0, MIGRATIONS.findIndex((sql) => sql.includes('ALTER TABLE lessons ADD COLUMN by_person'))) });
  const ts = '2026-12-20T10:00:00.000Z';
  old.prepare("INSERT INTO projects (id, key, name, next_number, created_at, updated_at, team_id) VALUES (1, 'OLD', 'Old', 1, ?, ?, (SELECT MIN(id) FROM teams))").run(ts, ts);
  old.prepare("INSERT INTO users (id, username, display_name, created_at, updated_at) VALUES (1, 'Mia', 'Mia', ?, ?)").run(ts, ts);
  const lesson = old.prepare("INSERT INTO lessons (project_id, number, text, status, created_by, created_at, updated_at) VALUES (1, ?, ?, 'active', ?, ?, ?)");
  ['runner', 'human', 'bob', 'mia'].forEach((by, i) => lesson.run(i + 1, `Rule ${i}`, by, ts, ts));
  old.close();
  const db = openDb(file);
  try {
    assert.deepEqual(db.prepare('SELECT by_person FROM lessons ORDER BY number').all().map((l) => l.by_person), [null, 'human', null, 'mia']);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
