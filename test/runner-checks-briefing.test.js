import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, tempRepo } from './helpers.js';
import { runnerClient } from '../scripts/runner.js';
import { buildTurnPrompt } from '../scripts/loop-bridge.js';
import { buildTextPrompt } from '../scripts/text-protocol.js';

let s;
before(async () => {
  s = await startServer();
});
after(() => s.close());

const CHECKS = [
  { name: 'unit tests', command: 'npm test', required: true },
  { name: 'replays', command: './replay.sh', required_when_paths: ['sim/**'] },
  { name: 'lint', command: 'npm run lint' },
];

async function makeProject(key, { verification = true } = {}) {
  const repo = tempRepo({ 'README.md': 'hi\n' });
  const res = await s.director('POST', '/api/projects', {
    key,
    repo_path: repo.dir,
    base_branch: 'main',
    hands_off: true,
    checks: CHECKS,
    verification,
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return repo;
}

test('with verification on and a runner online, building briefings and prompts name the checks it runs', async () => {
  await makeProject('RON');
  const runner = runnerClient({ url: s.base, projects: ['RON'], name: 'r1' });
  assert.equal(await runner.claim(0), null);

  // claim_task
  const t1 = await s.rpc('create_task', { project: 'RON', title: 'first', status: 'todo' });
  const b1 = await s.rpc('claim_task', { task: t1.key }, 'ann');
  assert.match(b1.runner_checks, /The runner runs unit tests \(`npm test`\), replays \(`\.\/replay\.sh`, when changing sim\/\*\*\) on what you submit/);
  assert.match(b1.runner_checks, /Run only the tests that cover your change/);
  assert.doesNotMatch(b1.runner_checks, /npm run lint/, 'optional checks are not run by the runner');

  // claim_next_task
  await s.rpc('create_task', { project: 'RON', title: 'second', status: 'todo' });
  const b2 = await s.rpc('claim_next_task', { project: 'RON' }, 'bob');
  assert.equal(b2.task.runner_checks, b1.runner_checks);

  // Review briefing omits runner_checks (it says what the runner already passed instead).
  await s.rpc('submit_for_review', { task: t1.key, summary: 'done', no_code: true }, 'ann');
  const rb = await s.rpc('claim_review', { task: t1.key }, 'bob');
  assert.equal(rb.runner_checks, undefined);

  // loop_next_turn (implement) + buildTurnPrompt (npm run loop / npm run lead) + buildTextPrompt
  await s.rpc('create_task', { project: 'RON', title: 'third', status: 'todo' });
  await s.rpc('loop_start', { project: 'RON', goal: 'Build it', participants: ['ann', 'bob'] }, 'ann');
  const turn = await s.rpc('loop_next_turn', { project: 'RON', agent: 'ann' });
  assert.equal(turn.action, 'implement');
  assert.equal(turn.task.runner_checks, b1.runner_checks);
  assert.match(turn.instructions, /run only the tests that cover your change/);
  assert.doesNotMatch(turn.instructions, /run the briefing checks/);
  assert.match(turn.instructions, /The runner runs unit tests \(`npm test`\), replays \(`\.\/replay\.sh`, when changing sim\/\*\*\) on what you submit/);

  const mcpPrompt = buildTurnPrompt('RON', 'ann', turn, s.base);
  assert.match(mcpPrompt, /run only the tests that cover your change/);
  assert.match(mcpPrompt, /unit tests \(`npm test`\)/);

  const textPrompt = buildTextPrompt(turn, { project: 'RON', agent: 'ann' });
  assert.match(textPrompt, /# Checks the runner runs/);
  assert.match(textPrompt, /run only the tests that cover your change/);
  assert.doesNotMatch(textPrompt, /Make the change, run the checks, and fix what fails/);

  // HTTP POST /api/tasks/:key/claim returns the briefing with runner_checks for an in_progress task too.
  const t4 = await s.rpc('create_task', { project: 'RON', title: 'fourth', status: 'todo' });
  const httpClaim = await s.call('POST', `/api/tasks/${t4.key}/claim`, {}, 'carol');
  assert.equal(httpClaim.status, 200);
  assert.equal(httpClaim.body.runner_checks, b1.runner_checks);

  // HTTP POST /api/projects/:key/claim-next returns {task: briefing}.
  await s.rpc('create_task', { project: 'RON', title: 'fifth', status: 'todo' });
  const httpNext = await s.call('POST', '/api/projects/RON/claim-next', {}, 'dave');
  assert.equal(httpNext.status, 200);
  assert.equal(httpNext.body.task.runner_checks, b1.runner_checks);
});

test('without a runner online, nothing changes across claim_task, claim_next_task, loop_next_turn, and prompts', async () => {
  await makeProject('ROFF');

  const t1 = await s.rpc('create_task', { project: 'ROFF', title: 'first', status: 'todo' });
  const b1 = await s.rpc('claim_task', { task: t1.key }, 'ann');
  assert.equal(b1.runner_checks, undefined);

  await s.rpc('create_task', { project: 'ROFF', title: 'second', status: 'todo' });
  const b2 = await s.rpc('claim_next_task', { project: 'ROFF' }, 'bob');
  assert.equal(b2.task.runner_checks, undefined);

  await s.rpc('create_task', { project: 'ROFF', title: 'third', status: 'todo' });
  await s.rpc('loop_start', { project: 'ROFF', goal: 'Build it', participants: ['carol', 'dave'] }, 'carol');
  const turn = await s.rpc('loop_next_turn', { project: 'ROFF', agent: 'carol' });
  assert.equal(turn.action, 'implement');
  assert.equal(turn.task.runner_checks, undefined);
  assert.match(turn.instructions, /run the briefing checks/);
  assert.doesNotMatch(turn.instructions, /run only the tests that cover your change/);

  const mcpPrompt = buildTurnPrompt('ROFF', 'carol', turn, s.base);
  assert.match(mcpPrompt, /run the briefing checks/);

  const textPrompt = buildTextPrompt(turn, { project: 'ROFF', agent: 'carol' });
  assert.doesNotMatch(textPrompt, /Checks the runner runs/);
  assert.match(textPrompt, /Make the change, run the checks, and fix what fails/);

  // A runner that connects and then goes stale stops triggering runner_checks.
  const runner = runnerClient({ url: s.base, projects: ['ROFF'], name: 'r2' });
  await runner.claim(0);
  const t4 = await s.rpc('create_task', { project: 'ROFF', title: 'fourth', status: 'todo' });
  const onlineBrief = await s.rpc('claim_task', { task: t4.key }, 'eve');
  assert.ok(onlineBrief.runner_checks);

  s.app.kanban.db.prepare("UPDATE runners SET last_seen_at = '2020-01-01T00:00:00.000Z' WHERE name = 'r2'").run();
  const staleBrief = await s.rpc('claim_task', { task: t4.key }, 'eve');
  assert.equal(staleBrief.runner_checks, undefined);
});

test('with verification off, nothing changes even when a runner is online', async () => {
  await makeProject('NOFV', { verification: false });
  const runner = runnerClient({ url: s.base, projects: ['NOFV'], name: 'r3' });
  assert.equal(await runner.claim(0), null);

  const t1 = await s.rpc('create_task', { project: 'NOFV', title: 'first', status: 'todo' });
  const b1 = await s.rpc('claim_task', { task: t1.key }, 'ann');
  assert.equal(b1.runner_checks, undefined);

  await s.rpc('create_task', { project: 'NOFV', title: 'second', status: 'todo' });
  const b2 = await s.rpc('claim_next_task', { project: 'NOFV' }, 'bob');
  assert.equal(b2.task.runner_checks, undefined);

  await s.rpc('create_task', { project: 'NOFV', title: 'third', status: 'todo' });
  await s.rpc('loop_start', { project: 'NOFV', goal: 'Build it', participants: ['carol', 'dave'] }, 'carol');
  const turn = await s.rpc('loop_next_turn', { project: 'NOFV', agent: 'carol' });
  assert.equal(turn.action, 'implement');
  assert.equal(turn.task.runner_checks, undefined);
  assert.match(turn.instructions, /run the briefing checks/);
  assert.doesNotMatch(turn.instructions, /runner/);
});
