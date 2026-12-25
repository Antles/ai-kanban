import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Awake, savedNaps, saveNap } from '../src/awake.js';
import { createApp } from '../src/server.js';
import { startServer } from './helpers.js';

const PAIR = [
  { agent: 'ann', roles: ['plan', 'implement', 'review'] },
  { agent: 'bob', roles: ['plan', 'implement', 'review'] },
];

let s;
before(async () => {
  s = await startServer();
});
after(() => s.close());

async function setupProject(key, ttl = 30) {
  await s.director('POST', '/api/projects', { key, name: key, hands_off: true });
  await s.director('POST', `/api/projects/${key}/loop/start`, { participants: PAIR, config: { claim_ttl_minutes: ttl } });
}

async function makeTask(key, title = 'Long check', criteria = ['tests pass']) {
  return (await s.director('POST', '/api/tasks', { project: key, title, status: 'todo', criteria })).body.key;
}

// Moves the task's timestamps (activity, updated_at, started_at, review_claimed_at, heard.at) back by minutes relative to their current values.
function backdate(taskKey, minutes) {
  const { kanban } = s.app;
  const row = kanban.taskRow(taskKey);
  const deltaMs = minutes * 60_000;
  const shift = (iso) => (iso ? new Date(Date.parse(iso) - deltaMs).toISOString() : null);
  kanban.q('UPDATE tasks SET updated_at = ?, started_at = ?, review_claimed_at = ? WHERE id = ?').run(
    shift(row.updated_at),
    shift(row.started_at),
    shift(row.review_claimed_at),
    row.id,
  );
  for (const act of kanban.q('SELECT id, created_at FROM activity WHERE task_id = ?').all(row.id)) {
    kanban.q('UPDATE activity SET created_at = ? WHERE id = ?').run(shift(act.created_at), act.id);
  }
  const heard = kanban.beats.hold(row.id);
  if (heard) kanban.q('UPDATE heard SET at = ? WHERE task_id = ?').run(heard.at - deltaMs, row.id);
}

test('an agent keeps its claim for a 60-minute check with one MCP heartbeat call', async () => {
  await setupProject('HB1', 30);
  const key = await makeTask('HB1');
  await s.rpc('claim_task', { task: key }, 'ann');

  const beat = await s.rpc('heartbeat', { task: key, minutes: 60 }, 'ann');
  assert.equal(beat.key, key);
  assert.equal(beat.claimed_by, 'ann');
  assert.equal(beat.minutes, 60);
  assert.ok(Date.parse(beat.held_until) > Date.now() + 55 * 60_000);

  // Past the loop's 30-minute default TTL, still held.
  backdate(key, 35);
  s.app.kanban.reclaimExpiredClaims(s.app.kanban.projectRow('HB1').id);
  assert.equal((await s.call('GET', `/api/tasks/${key}`)).body.assignee, 'ann');

  // At 59 minutes awake, still held.
  backdate(key, 24);
  s.app.kanban.reclaimExpiredClaims(s.app.kanban.projectRow('HB1').id);
  assert.equal((await s.call('GET', `/api/tasks/${key}`)).body.assignee, 'ann');

  // After 60 minutes awake with no further word, the claim runs out.
  backdate(key, 2);
  s.app.kanban.reclaimExpiredClaims(s.app.kanban.projectRow('HB1').id);
  const after = (await s.call('GET', `/api/tasks/${key}`)).body;
  assert.equal(after.assignee, null);
  assert.equal(after.status, 'todo');
  assert.ok(after.activity.some((a) => a.action === 'claim_expired'));
});

test('a plain heartbeat does not shorten an active longer hold', async () => {
  await setupProject('HB2', 30);
  const key = await makeTask('HB2');
  await s.rpc('claim_task', { task: key }, 'ann');

  await s.rpc('heartbeat', { task: key, minutes: 60 }, 'ann');
  const plain = await s.rpc('heartbeat', { task: key }, 'ann');
  assert.ok(plain.minutes >= 59, `expected ~60 minutes left, got ${plain.minutes}`);

  backdate(key, 45);
  s.app.kanban.reclaimExpiredClaims(s.app.kanban.projectRow('HB2').id);
  assert.equal((await s.call('GET', `/api/tasks/${key}`)).body.assignee, 'ann');
});

test('heartbeat validates minutes and rejects non-holders', async () => {
  await setupProject('HB3', 30);
  const key = await makeTask('HB3');
  await s.call('POST', `/api/tasks/${key}/claim`, {}, 'ann');

  for (const bad of [0, -10, 241, 'nope']) {
    const res = await s.call('POST', `/api/tasks/${key}/heartbeat`, { minutes: bad }, 'ann');
    assert.equal(res.status, 400, `expected 400 for minutes=${bad}`);
  }

  const other = await s.call('POST', `/api/tasks/${key}/heartbeat`, { minutes: 60 }, 'bob');
  assert.equal(other.status, 409);
  assert.match(other.body.error, /ann claimed it at \d{4}-\d{2}-\d{2}T/);
  assert.ok(other.body.claimed_at);
});

test('an agent that goes silent without a heartbeat still loses its claim, and holds do not leak to the next claimant', async () => {
  await setupProject('HB4', 30);
  const key = await makeTask('HB4');

  // Hold set by ann is cleared when ann releases, so bob loses it after the normal 30m TTL.
  await s.call('POST', `/api/tasks/${key}/claim`, {}, 'ann');
  await s.rpc('heartbeat', { task: key, minutes: 60 }, 'ann');
  await s.call('POST', `/api/tasks/${key}/release`, {}, 'ann');

  await s.call('POST', `/api/tasks/${key}/claim`, {}, 'bob');
  backdate(key, 31);
  s.app.kanban.reclaimExpiredClaims(s.app.kanban.projectRow('HB4').id);
  assert.equal((await s.call('GET', `/api/tasks/${key}`)).body.assignee, null);
});

test('ticking criteria after a claim expires reclaims the task and says so', async () => {
  await setupProject('HB5', 30);
  const key = await makeTask('HB5', 'Tick after expire', ['first', 'second']);
  await s.rpc('claim_task', { task: key }, 'ann');

  backdate(key, 31);
  s.app.kanban.reclaimExpiredClaims(s.app.kanban.projectRow('HB5').id);
  assert.equal((await s.call('GET', `/api/tasks/${key}`)).body.assignee, null);

  const ticked = await s.rpc('check_criteria', { task: key, items: [0], evidence: 'passed' }, 'ann');
  assert.equal(ticked.error, undefined);
  assert.equal(ticked.reclaimed, true);
  assert.match(ticked.note, /expired.*claimed again/i);
  assert.equal(ticked.status, 'in_progress');
  const full = (await s.call('GET', `/api/tasks/${key}`)).body;
  assert.equal(full.assignee, 'ann');
  assert.equal(full.status, 'in_progress');
  assert.equal(full.criteria[0].done, true);
  assert.equal(full.checkpoint, null, 'system expiry checkpoint is cleared');
});

test('submitting after a claim expires reclaims the task and says so', async () => {
  await setupProject('HB6', 30);
  const key = await makeTask('HB6', 'Submit after expire', ['done']);
  await s.rpc('claim_task', { task: key }, 'ann');

  backdate(key, 31);
  s.app.kanban.reclaimExpiredClaims(s.app.kanban.projectRow('HB6').id);
  assert.equal((await s.call('GET', `/api/tasks/${key}`)).body.assignee, null);

  const sub = await s.rpc('submit_for_review', { task: key, summary: 'All done' }, 'ann');
  assert.equal(sub.error, undefined);
  assert.equal(sub.reclaimed, true);
  assert.match(sub.note, /expired.*claimed again/i);
  assert.equal(sub.status, 'review');
  const full = (await s.call('GET', `/api/tasks/${key}`)).body;
  assert.equal(full.assignee, 'ann');
});

test('deliberately released or never-claimed tasks are not auto-reclaimed on submit', async () => {
  await setupProject('HB7', 30);
  const never = await makeTask('HB7', 'Never claimed');
  const released = await makeTask('HB7', 'Released');
  await s.call('POST', `/api/tasks/${released}/claim`, {}, 'ann');
  await s.call('POST', `/api/tasks/${released}/release`, {}, 'ann');

  for (const key of [never, released]) {
    const res = await s.call('POST', `/api/tasks/${key}/submit`, { summary: 'oops' }, 'ann');
    assert.equal(res.status, 409);
    assert.match(res.body.error, /isn't claimed/);
  }
});

test('if someone else took the task after expiry, tick, submit, heartbeat and claim say who and when', async () => {
  await setupProject('HB8', 30);
  const key = await makeTask('HB8', 'Stolen after expire', ['works']);
  await s.rpc('claim_task', { task: key }, 'ann');

  backdate(key, 31);
  s.app.kanban.reclaimExpiredClaims(s.app.kanban.projectRow('HB8').id);
  await s.rpc('claim_task', { task: key }, 'bob');

  const tick = await s.call('POST', `/api/tasks/${key}/criteria`, { items: [0] }, 'ann');
  assert.equal(tick.status, 403);
  assert.match(tick.body.error, /bob/);
  assert.match(tick.body.error, /expired at \d{4}-\d{2}-\d{2}T/);
  assert.match(tick.body.error, /bob took it at \d{4}-\d{2}-\d{2}T/);
  assert.equal(tick.body.assignee, 'bob');
  assert.ok(tick.body.claimed_at);
  assert.ok(tick.body.expired_at);

  const sub = await s.call('POST', `/api/tasks/${key}/submit`, { summary: 'late' }, 'ann');
  assert.equal(sub.status, 403);
  assert.match(sub.body.error, /bob took it at \d{4}-\d{2}-\d{2}T/);

  const beat = await s.call('POST', `/api/tasks/${key}/heartbeat`, { minutes: 60 }, 'ann');
  assert.equal(beat.status, 409);
  assert.match(beat.body.error, /expired at \d{4}-\d{2}-\d{2}T.*bob took it at \d{4}-\d{2}-\d{2}T/);

  const claim = await s.call('POST', `/api/tasks/${key}/claim`, {}, 'ann');
  assert.equal(claim.status, 409);
  assert.match(claim.body.error, /bob took it at \d{4}-\d{2}-\d{2}T/);
});

test('heartbeat hold survives a restart and does not count sleep', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-hb-'));
  const dbPath = path.join(dir, 'board.db');
  let nowMs = Date.now();
  const clock = () => nowMs;
  const open = () => {
    const a = createApp({ dbPath });
    const q = (sql) => a.kanban.q(sql);
    a.kanban.awake.stop();
    a.kanban.awake = new Awake({ naps: savedNaps(q), onNap: (nap) => saveNap(q, nap), clock });
    return a;
  };
  const advanceAwake = (minutes) => {
    // Step in 30s increments (below awake.js's 60s nap threshold) so time counts as awake.
    for (let i = 0; i < minutes * 2; i++) {
      nowMs += 30_000;
      app.kanban.awake.look();
    }
  };
  let app = open();
  try {
    const project = await app.kanban.createProject({ key: 'HBS', name: 'HBS', hands_off: true }, 'human');
    app.kanban.startLoop('HBS', { participants: PAIR, config: { claim_ttl_minutes: 30 } }, 'human');
    const task = await app.kanban.createTask({ project: 'HBS', title: 'Sleepy check', status: 'todo' }, 'ann');
    await app.kanban.claimTask(task.key, 'ann');

    // Hold for 60 awake minutes.
    app.kanban.heartbeat(task.key, 'ann', { minutes: 60 });

    // Awake 10m, then machine sleeps 40m (noticed by awake.look before restart).
    advanceAwake(10);
    nowMs += 40 * 60_000;
    app.kanban.awake.look();
    await app.close();

    // Restart board immediately after waking.
    app = open();
    app.kanban.reclaimExpiredClaims(project.id);
    assert.equal(app.kanban.taskRow(task.key).assignee, 'ann', 'only 10 awake minutes passed');

    // Awake 49 more minutes (59 awake total) -> still held.
    advanceAwake(49);
    app.kanban.reclaimExpiredClaims(project.id);
    assert.equal(app.kanban.taskRow(task.key).assignee, 'ann', '59 awake minutes < 60');

    // 1 more minute (60 awake total) -> expired.
    advanceAwake(1);
    app.kanban.reclaimExpiredClaims(project.id);
    assert.equal(app.kanban.taskRow(task.key).assignee, null, '60 awake minutes elapsed');
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the guide and MCP instructions explain heartbeat in the loop section', async () => {
  const guide = (await s.call('GET', '/api/guide')).body;
  const loopSection = guide.split('## ')[1] ?? guide;
  const loopPart = loopSection.split('Autonomous Project Loops')[1] ?? '';
  assert.match(loopPart, /heartbeat.*minutes.*60/s);
  assert.match(loopPart, /check_criteria.*submit_for_review/s);
  assert.match(loopPart, /reclaimed: true/);

  const { instructions } = await s.mcp('initialize', { protocolVersion: '2025-06-18' });
  assert.ok(instructions.length <= 2000, `${instructions.length} characters`);
  const instrLoopLine = instructions.split('\n').find((line) => line.startsWith('Project loops:'));
  assert.ok(instrLoopLine, 'has Project loops line');
  assert.match(instrLoopLine, /heartbeat \(minutes: 60\)/);
});
