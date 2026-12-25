import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { buildTurnPrompt } from '../scripts/loop-bridge.js';
import { startServer, tempRepo } from './helpers.js';

let s;
let repo;

before(async () => {
  s = await startServer();
  repo = tempRepo();
  repo.commit({ 'README.md': 'hi\n' }, 'init');
});

after(async () => {
  await s.close();
  repo.remove();
});

const next = async (key, agent, extra = {}) => (await s.call('POST', `/api/projects/${key}/loop/next`, { agent, ...extra }, agent)).body;
const fresh = (key, agent) => next(key, agent, { isolated: ['web', 'read', 'run'] });
const markWorkers = (key, agents, limits = ['web', 'read', 'run']) => {
  const pid = s.app.kanban.projectRow(key).id;
  for (const agent of agents) s.app.kanban.looks.heard(pid, agent, limits);
};
const mkProject = async (key, participants, opts = {}) => {
  const p = await s.director('POST', '/api/projects', { key, name: key, ...opts });
  assert.equal(p.status, 201, JSON.stringify(p.body));
  const l = await s.director('POST', `/api/projects/${key}/loop/start`, { goal: 'Ship it.', participants });
  assert.equal(l.status, 200, JSON.stringify(l.body));
};
const mkTask = async (key, title, extra = {}) => {
  const res = await s.call('POST', '/api/tasks', { project: key, title, status: 'todo', criteria: ['works'], ...extra }, 'human', { role: 'director' });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.key;
};
const submitRework = async (taskKey, author, reviewer, { branch = 'kanban/fix-1', summary = 'initial attempt', feedback = 'Handle the empty list.' } = {}) => {
  const c = await s.call('POST', `/api/tasks/${taskKey}/claim`, {}, author);
  assert.equal(c.status, 200, JSON.stringify(c.body));
  const sub = await s.call('POST', `/api/tasks/${taskKey}/submit`, { summary, branch }, author);
  assert.equal(sub.status, 200, JSON.stringify(sub.body));
  const rev = await s.call('POST', `/api/tasks/${taskKey}/review`, { verdict: 'changes', feedback }, reviewer);
  assert.equal(rev.status, 200, JSON.stringify(rev.body));
};
const backdateRework = (taskKey, minutesAgo) => {
  const ts = new Date(Date.now() - minutesAgo * 60_000).toISOString();
  const row = s.app.kanban.taskRow(taskKey);
  s.app.kanban.q("UPDATE activity SET created_at = ? WHERE task_id = ? AND action = 'reviewed'").run(ts, row.id);
  s.app.kanban.q('UPDATE tasks SET updated_at = ? WHERE id = ?').run(ts, row.id);
};

test('fresh-process loop: idle agent gets rework at once when author is busy with another task, and turn names previous author, branch, review, and handoff', async () => {
  repo.git('branch', 'kanban/rw1-1');
  await mkProject('RW1', ['builder', 'builder2', 'checker'], { repo_path: repo.dir });
  markWorkers('RW1', ['builder', 'builder2', 'checker']);

  const reworkKey = await mkTask('RW1', 'Fix parser');
  const otherKey = await mkTask('RW1', 'Add logging');
  await submitRework(reworkKey, 'builder2', 'checker', {
    branch: 'kanban/rw1-1',
    summary: 'Added parser changes but skipped empty input.',
    feedback: 'Handle empty input before tokenizing.',
  });

  // builder2 is busy working on another task.
  await s.call('POST', `/api/tasks/${otherKey}/claim`, {}, 'builder2');

  const turn = await fresh('RW1', 'builder');
  assert.equal(turn.action, 'implement');
  assert.equal(turn.is_rework, true);
  assert.equal(turn.task.key, reworkKey);

  // Turn names who built it before, the branch, the review, and the handoff.
  assert.equal(turn.rework_from.author, 'builder2');
  assert.deepEqual(turn.rework_from.builders, ['builder2']);
  assert.equal(turn.rework_from.branch, 'kanban/rw1-1');
  assert.equal(turn.rework_from.review.round, 1);
  assert.equal(turn.rework_from.review.by, 'checker');
  assert.match(turn.rework_from.review.feedback, /empty input/);
  assert.equal(turn.rework_from.handoff.submitted_by, 'builder2');
  assert.match(turn.rework_from.handoff.summary, /Added parser changes/);

  assert.match(turn.instructions, /builder2 built this before \(busy with other work, so you are taking over the rework\)\./);
  assert.match(turn.instructions, /Branch: kanban\/rw1-1/);
  assert.match(turn.instructions, /Review round 1 by checker/);
  assert.match(turn.instructions, /Previous handoff by builder2/);

  const prompt = buildTurnPrompt('RW1', 'builder', turn, 'http://localhost:8080');
  assert.match(prompt, /Previous author: builder2 \(branch: kanban\/rw1-1\)/);
  assert.match(prompt, /Review \(round 1 by checker\):\nHandle empty input before tokenizing\./);
  assert.match(prompt, /Previous handoff \(builder2\):\nAdded parser changes/);

  // Activity recorded who it was taken over from.
  const ev = s.app.kanban.q("SELECT detail FROM activity WHERE task_id = ? AND action = 'rework_unpinned'").get(s.app.kanban.taskRow(reworkKey).id);
  assert.ok(ev);
  assert.deepEqual(JSON.parse(ev.detail).previous_assignee, 'builder2');
  assert.deepEqual(JSON.parse(ev.detail).taken_over_by, 'builder');
  assert.equal(JSON.parse(ev.detail).reason, 'busy with other work');

  // Active independent reviewer polls the loop (marked seen).
  assert.equal((await fresh('RW1', 'checker')).action, 'wait');

  // After builder submits round 2, builder2 (who built round 1) leaves the review to active checker.
  await s.call('POST', `/api/tasks/${reworkKey}/submit`, { summary: 'Handled empty input.' }, 'builder');
  await s.call('POST', `/api/tasks/${otherKey}/submit`, { summary: 'Done logging.' }, 'builder2');
  const b2Turn = await fresh('RW1', 'builder2');
  assert.notEqual(b2Turn.task?.key, reworkKey, 'previous builder leaves review to independent checker');
  const checkerTurn = await fresh('RW1', 'checker');
  assert.equal(checkerTurn.action, 'review');
  assert.equal(checkerTurn.task.key, reworkKey);
});

test('fresh-process loop: idle agent gets rework when author is busy with a running lead turn', async () => {
  await mkProject('RWLEAD', [
    { agent: 'builder', roles: ['implement', 'review'] },
    { agent: 'builder2', roles: ['implement', 'review'] },
    { agent: 'checker', roles: ['plan', 'implement', 'review'] },
  ]);
  await s.director('PATCH', '/api/projects/RWLEAD/loop', { mode: 'lead' });
  const pid = s.app.kanban.projectRow('RWLEAD').id;
  markWorkers('RWLEAD', ['builder', 'builder2', 'checker']);

  const reworkKey = await mkTask('RWLEAD', 'Fix lead bug');
  await submitRework(reworkKey, 'builder2', 'checker', { branch: null, summary: 'First try.', feedback: 'Check null.' });

  // Simulate builder2 busy with a running result check (lead_turns row).
  const ts = new Date().toISOString();
  s.app.kanban
    .q("INSERT INTO lead_turns (project_id, kind, agent, status, about, question, started_at, seen_at) VALUES (?, 'check_result', 'builder2', 'running', '{}', 'Check it', ?, ?)")
    .run(pid, ts, ts);

  const turn = await fresh('RWLEAD', 'builder');
  assert.equal(turn.action, 'implement');
  assert.equal(turn.is_rework, true);
  assert.equal(turn.task.key, reworkKey);
  assert.equal(turn.rework_from.author, 'builder2');
  assert.equal(turn.rework_from.branch, undefined);
});

test('author gets rework first when both are free', async () => {
  await mkProject('RWFREE', ['builder', 'builder2', 'checker']);
  markWorkers('RWFREE', ['builder', 'builder2', 'checker']);

  const reworkKey = await mkTask('RWFREE', 'Author free');
  await submitRework(reworkKey, 'builder2', 'checker');

  // Both builder and builder2 are free: builder waits, builder2 gets its own rework first.
  const waiting = await fresh('RWFREE', 'builder');
  assert.equal(waiting.action, 'wait');
  assert.match(waiting.reason, new RegExp(`${reworkKey} is kept for builder2 while it is free`));

  const authorTurn = await fresh('RWFREE', 'builder2');
  assert.equal(authorTurn.action, 'implement');
  assert.equal(authorTurn.is_rework, true);
  assert.equal(authorTurn.task.key, reworkKey);
  assert.equal(authorTurn.rework_from, undefined);
});

test('idle agent never gets rework if nobody would be left who may review it', async () => {
  // Case 1: 2-agent loop (both implement+review). Taking over would leave only the round-1 builder.
  await mkProject('RW2', ['ann', 'bob']);
  markWorkers('RW2', ['ann', 'bob']);

  const k1 = await mkTask('RW2', 'Two agents');
  const k2 = await mkTask('RW2', 'Busy task');
  await submitRework(k1, 'ann', 'bob');
  await s.call('POST', `/api/tasks/${k2}/claim`, {}, 'ann');

  const bobWait = await fresh('RW2', 'bob');
  assert.equal(bobWait.action, 'wait');
  assert.match(bobWait.reason, new RegExp(`${k1} is kept for ann because nobody else would be left to review it`));
  assert.equal((await s.call('GET', `/api/tasks/${k1}`)).body.assignee, 'ann', 'pin stays');

  // Case 2: 2-agent loop where only bob has review role: bob can't take ann's rework.
  await mkProject('RWROLE', [
    { agent: 'ann', roles: ['implement'] },
    { agent: 'bob', roles: ['implement', 'review'] },
  ]);
  markWorkers('RWROLE', ['ann', 'bob']);

  const kr1 = await mkTask('RWROLE', 'Role check');
  const kr2 = await mkTask('RWROLE', 'Ann busy');
  await submitRework(kr1, 'ann', 'bob');
  await s.call('POST', `/api/tasks/${kr2}/claim`, {}, 'ann');

  const roleWait = await fresh('RWROLE', 'bob');
  assert.equal(roleWait.action, 'wait');
  assert.match(roleWait.reason, /nobody else would be left to review it/);
  assert.equal((await s.call('GET', `/api/tasks/${kr1}`)).body.assignee, 'ann', 'pin stays');

  // Case 3: different_vendor rule — no independent reviewer from another vendor would remain.
  await mkProject(
    'RWVEND',
    [
      { agent: 'claude1', roles: ['implement', 'review'], provider: 'anthropic' },
      { agent: 'claude2', roles: ['implement', 'review'], provider: 'anthropic' },
      { agent: 'codex', roles: ['implement', 'review'], provider: 'openai' },
    ],
    { reviewer_rule: 'different_vendor' },
  );
  markWorkers('RWVEND', ['claude1', 'claude2', 'codex']);

  const kv1 = await mkTask('RWVEND', 'Vendor check');
  const kv2 = await mkTask('RWVEND', 'Codex busy');
  // codex built round 1, claude1 sent it back and codex is busy; if claude2 takes round 2, nobody from openai is left to review.
  await submitRework(kv1, 'codex', 'claude1');
  await s.call('POST', `/api/tasks/${kv2}/claim`, {}, 'codex');

  const vendWait = await fresh('RWVEND', 'claude2');
  assert.equal(vendWait.action, 'wait');
  assert.match(vendWait.reason, /nobody else would be left to review it/);
  assert.equal((await s.call('GET', `/api/tasks/${kv1}`)).body.assignee, 'codex', 'pin stays');
});

test('open-session loop keeps rework for its busy author for 10 minutes, explains how long and why, then allows takeover', async () => {
  await mkProject('RWOPEN', ['builder', 'builder2', 'checker']);
  // Calling without `isolated` marks participants as open sessions.
  markWorkers('RWOPEN', ['builder', 'builder2', 'checker'], null);

  const reworkKey = await mkTask('RWOPEN', 'Open session rework');
  const otherKey = await mkTask('RWOPEN', 'Busy task');
  await submitRework(reworkKey, 'builder2', 'checker');
  await s.call('POST', `/api/tasks/${otherKey}/claim`, {}, 'builder2');

  // Immediately after send-back: kept for builder2 for up to 10 minutes because it runs in an open session.
  const held = await next('RWOPEN', 'builder');
  assert.equal(held.action, 'wait');
  assert.match(held.reason, new RegExp(`${reworkKey} is kept for builder2 for \\d+ more minutes? \\(up to 10 minutes\\) because it runs in an open session and still has the context`));
  assert.equal((await s.call('GET', `/api/tasks/${reworkKey}`)).body.assignee, 'builder2');

  // After 11 minutes (awake time): builder may take it over.
  backdateRework(reworkKey, 11);
  const taken = await next('RWOPEN', 'builder');
  assert.equal(taken.action, 'implement');
  assert.equal(taken.is_rework, true);
  assert.equal(taken.task.key, reworkKey);
  assert.equal(taken.rework_from.author, 'builder2');
});

test('leaveReworkReview gives way when the independent reviewer is resting, absent, or after 10 minutes', async () => {
  const reportRest = async (key, agent, why = 'usage') => {
    const until = new Date(Date.now() + 2 * 3600_000).toISOString();
    const res = await s.call('POST', `/api/projects/${key}/loop/resting`, { agent, until, why }, agent);
    assert.equal(res.status, 200, JSON.stringify(res.body));
  };

  // Case 1: carl is resting (out of usage) -> ann does not stall forever and gets the review turn.
  const trio = ['ann', 'bob', { agent: 'carl', roles: ['review'] }];
  await mkProject('RWREST', trio);
  markWorkers('RWREST', ['ann', 'bob', 'carl']);
  const k1 = await mkTask('RWREST', 'Independent reviewer resting');
  const k2 = await mkTask('RWREST', 'Ann busy');
  await submitRework(k1, 'ann', 'carl');
  assert.equal((await fresh('RWREST', 'carl')).action, 'wait');
  await s.call('POST', `/api/tasks/${k2}/claim`, {}, 'ann');
  const taken = await fresh('RWREST', 'bob');
  assert.equal(taken.task.key, k1);
  await s.call('POST', `/api/tasks/${k1}/submit`, { summary: 'Fixed.' }, 'bob');
  await s.call('POST', `/api/tasks/${k2}/submit`, { summary: 'Done.' }, 'ann');
  await reportRest('RWREST', 'carl', 'usage');

  const annReview = await fresh('RWREST', 'ann');
  assert.equal(annReview.action, 'review');
  assert.equal(annReview.task.key, k1);

  // Case 2: carl has not been seen in the loop within 10 minutes -> ann gets the review immediately.
  await mkProject('RWSTALE', trio);
  markWorkers('RWSTALE', ['ann', 'bob', 'carl']);
  const s1 = await mkTask('RWSTALE', 'Independent reviewer gone');
  const s2 = await mkTask('RWSTALE', 'Ann busy');
  await submitRework(s1, 'ann', 'carl');
  await s.call('POST', `/api/tasks/${s2}/claim`, {}, 'ann');
  const taken2 = await fresh('RWSTALE', 'bob');
  assert.equal(taken2.task.key, s1);
  await s.call('POST', `/api/tasks/${s1}/submit`, { summary: 'Fixed.' }, 'bob');
  await s.call('POST', `/api/tasks/${s2}/submit`, { summary: 'Done.' }, 'ann');
  // carl never called loop/next, so seen.carl is absent.
  const annReview2 = await fresh('RWSTALE', 'ann');
  assert.equal(annReview2.action, 'review');
  assert.equal(annReview2.task.key, s1);

  // Case 3: carl was seen recently, but submission is older than 10 minutes -> gives way.
  await mkProject('RWEXP', trio);
  markWorkers('RWEXP', ['ann', 'bob', 'carl']);
  const e1 = await mkTask('RWEXP', 'Submission aged out');
  const e2 = await mkTask('RWEXP', 'Ann busy');
  await submitRework(e1, 'ann', 'carl');
  assert.equal((await fresh('RWEXP', 'carl')).action, 'wait');
  await s.call('POST', `/api/tasks/${e2}/claim`, {}, 'ann');
  const taken3 = await fresh('RWEXP', 'bob');
  assert.equal(taken3.task.key, e1);
  await s.call('POST', `/api/tasks/${e1}/submit`, { summary: 'Fixed.' }, 'bob');
  await s.call('POST', `/api/tasks/${e2}/submit`, { summary: 'Done.' }, 'ann');
  const row = s.app.kanban.taskRow(e1);
  const old = new Date(Date.now() - 11 * 60_000).toISOString();
  const handoff = { ...JSON.parse(row.handoff), submitted_at: old };
  s.app.kanban.q('UPDATE tasks SET handoff = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(handoff), old, row.id);

  const annReview3 = await fresh('RWEXP', 'ann');
  assert.equal(annReview3.action, 'review');
  assert.equal(annReview3.task.key, e1);
});

test('loop without participants refuses takeover when only earlier builder would remain, allows it with a third agent', async () => {
  await mkProject('RWNOP', []);
  markWorkers('RWNOP', ['ann', 'bob']);

  const k1 = await mkTask('RWNOP', 'No participants rework');
  const k2 = await mkTask('RWNOP', 'Ann busy');
  await submitRework(k1, 'ann', 'bob');
  await s.call('POST', `/api/tasks/${k2}/claim`, {}, 'ann');

  // Only ann and bob exist ('human' who created the tasks is excluded): bob cannot take ann's rework.
  const bobWait = await fresh('RWNOP', 'bob');
  assert.equal(bobWait.action, 'wait');
  assert.match(bobWait.reason, new RegExp(`${k1} is kept for ann because nobody else would be left to review it`));
  assert.equal((await s.call('GET', `/api/tasks/${k1}`)).body.assignee, 'ann', 'pin stays');

  // Once a third agent carl has been seen in the loop (e.g. polled while ann was free), bob may take over ann's rework.
  const loop = s.app.kanban.loopRow(s.app.kanban.projectRow('RWNOP').id);
  s.app.kanban.q('UPDATE project_loops SET seen = ? WHERE project_id = ?').run(JSON.stringify({ ...JSON.parse(loop.seen), carl: new Date().toISOString() }), loop.project_id);
  const bobTake = await fresh('RWNOP', 'bob');
  assert.equal(bobTake.action, 'implement');
  assert.equal(bobTake.is_rework, true);
  assert.equal(bobTake.task.key, k1);
  assert.equal(bobTake.rework_from.author, 'ann');
});

test('takeover reason names non-usage interruption accurately without repeating the author', async () => {
  await mkProject('RWSIGN', ['builder', 'builder2', 'checker']);
  markWorkers('RWSIGN', ['builder', 'builder2', 'checker']);

  const k1 = await mkTask('RWSIGN', 'Author signed out');
  await submitRework(k1, 'builder2', 'checker');
  const until = new Date(Date.now() + 2 * 3600_000).toISOString();
  const res = await s.call('POST', '/api/projects/RWSIGN/loop/resting', { agent: 'builder2', until, why: 'signed_out' }, 'builder2');
  assert.equal(res.status, 200, JSON.stringify(res.body));

  const turn = await fresh('RWSIGN', 'builder');
  assert.equal(turn.action, 'implement');
  assert.equal(turn.task.key, k1);
  assert.match(turn.instructions, /builder2 built this before \(signed out, so you are taking over the rework\)\./);
  assert.doesNotMatch(turn.instructions, /resting \(out of usage\)/);
});
