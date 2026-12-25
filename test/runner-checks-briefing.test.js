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

async function makeProject(key, { verification = true, checks = CHECKS } = {}) {
  const repo = tempRepo({ 'README.md': 'hi\n' });
  const res = await s.director('POST', '/api/projects', {
    key,
    repo_path: repo.dir,
    base_branch: 'main',
    hands_off: true,
    checks,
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
  const runnerClause = b1.runner_checks.match(/The runner runs .*? on what you submit/)[0];
  assert.doesNotMatch(runnerClause, /lint|npm run lint/, 'optional checks are not said to be run by the runner');
  assert.match(b1.runner_checks, /Run only the tests that cover your change and lint \(`npm run lint`\) \(the runner doesn't run it\)/);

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
  assert.match(turn.instructions, /run only the tests that cover your change and lint \(`npm run lint`\) \(the runner doesn't run it\)/);
  assert.doesNotMatch(turn.instructions, /run the briefing checks/);
  assert.match(turn.instructions, /The runner runs unit tests \(`npm test`\), replays \(`\.\/replay\.sh`, when changing sim\/\*\*\) on what you submit/);
  assert.doesNotMatch(turn.instructions.match(/The runner runs .*? on what you submit/)[0], /lint|npm run lint/);

  const mcpPrompt = buildTurnPrompt('RON', 'ann', turn, s.base);
  assert.match(mcpPrompt, /run only the tests that cover your change and lint \(`npm run lint`\) \(the runner doesn't run it\)/);
  assert.match(mcpPrompt, /unit tests \(`npm test`\)/);

  const textPrompt = buildTextPrompt(turn, { project: 'RON', agent: 'ann' });
  assert.match(textPrompt, /## Checks the runner runs\nThe runner runs these in a clean checkout after you finish[\s\S]*- unit tests: `npm test`\n- replays: `\.\/replay\.sh` \(when changing sim\/\*\*\)/);
  assert.doesNotMatch(textPrompt.split('## Checks to run yourself')[0], /npm run lint/, 'optional check is not listed under runner checks');
  assert.doesNotMatch(textPrompt, /## Checks that must pass/);
  assert.match(textPrompt, /## Checks to run yourself\nThe runner doesn't run this:\n- lint: `npm run lint`/);
  assert.match(textPrompt, /Make the change, run only the tests that cover your change and the checks to run yourself, and fix what fails\./);
  assert.doesNotMatch(textPrompt, /Make the change, run the checks, and fix what fails/);
  assert.doesNotMatch(textPrompt, /submit with that commit|\bsubmit\b/i, 'text-protocol agents do not submit to the board');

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

  // submit_for_review's checks field no longer tells builders to run every briefing check themselves.
  const submitTool = (await s.mcp('tools/list')).tools.find((t) => t.name === 'submit_for_review');
  assert.equal(submitTool.inputSchema.properties.checks.description, 'Results of the checks you ran.');

  // Without optional checks, the optional-checks sentence and section are omitted.
  await makeProject('RON2', { checks: CHECKS.filter((c) => c.name !== 'lint') });
  const r2 = runnerClient({ url: s.base, projects: ['RON2'], name: 'r-no-opt' });
  assert.equal(await r2.claim(0), null);
  await s.rpc('create_task', { project: 'RON2', title: 'only required', status: 'todo' });
  await s.rpc('loop_start', { project: 'RON2', goal: 'Build it', participants: ['ann', 'bob'] }, 'ann');
  const reqTurn = await s.rpc('loop_next_turn', { project: 'RON2', agent: 'ann' });
  assert.match(reqTurn.task.runner_checks, /Run only the tests that cover your change, commit, and submit with that commit\.$/);
  assert.doesNotMatch(reqTurn.task.runner_checks, /doesn't run/);
  assert.match(reqTurn.instructions, /run only the tests that cover your change, commit your changes/);
  assert.doesNotMatch(reqTurn.instructions, /doesn't run/);
  const reqText = buildTextPrompt(reqTurn, { project: 'RON2', agent: 'ann' });
  assert.doesNotMatch(reqText, /Checks to run yourself|doesn't run/);
  assert.match(reqText, /Make the change, run only the tests that cover your change, and fix what fails\./);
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

test('required checks that the runner lately passed quickly are named as worth running before handing in', async () => {
  const checks = [
    { name: 'unit tests', command: 'npm test', required: true },
    { name: 'types', command: 'npm run types', required: true },
    { name: 'replays', command: './replay.sh', required_when_paths: ['sim/**'] },
    { name: 'lint', command: 'npm run lint' },
  ];
  const repo = await makeProject('QUICK', { checks });
  repo.commit({ 'README.md': 'hi\n' });
  const runner = runnerClient({ url: s.base, projects: ['QUICK'], name: 'r-quick' });
  assert.equal(await runner.claim(0), null);
  let n = 0;
  const brief = async () => s.rpc('claim_task', { task: (await s.rpc('create_task', { project: 'QUICK', title: `task ${++n}`, status: 'todo' })).key }, `agent${n}`);
  // Hands in work and says how each check of it went: {name: ms}, or {name: -ms} for one that failed.
  const ran = async (times, { file = 'sim/a.txt' } = {}) => {
    const task = await brief();
    repo.git('checkout', '-q', '-B', `w${n}`, 'main');
    const commit = repo.commit({ [file]: `${n}\n` });
    repo.git('checkout', '-q', 'main');
    assert.equal((await s.call('POST', `/api/tasks/${task.key}/submit`, { summary: 'did it', commit }, `agent${n}`)).status, 200);
    const job = await runner.claim(0);
    const results = Object.entries(times).map(([name, ms]) => ({ name, passed: ms > 0, exit_code: ms > 0 ? 0 : 1, duration_ms: Math.abs(ms), output_tail: '' }));
    const passed = results.every((r) => r.passed);
    await runner.finish(job.id, { status: passed ? 'passed' : 'failed', lease: job.lease, checks: results });
    // Out of the way of the loop below.
    if (passed) assert.equal((await s.director('POST', `/api/tasks/${task.key}/review`, { verdict: 'accept' })).status, 200);
  };
  const quick = async () => (await brief()).quick_checks;

  const before = await brief();
  assert.equal(before.quick_checks, undefined, 'nothing is known yet');
  assert.doesNotMatch(before.runner_checks, /quick/);

  // How soon it fails says nothing about how long it takes.
  await ran({ 'unit tests': -300, types: -300, replays: -300 });
  assert.equal(await quick(), undefined);

  await ran({ 'unit tests': 95_000, types: 2_100, replays: 10_000 });
  const b = await brief();
  assert.deepEqual(b.quick_checks, [{ name: 'types', seconds: 2 }, { name: 'replays', seconds: 10 }]);
  assert.match(b.runner_checks, /commit, and submit with that commit\. Before you hand it in, also run the required checks that are quick in the runner: types \(`npm run types`, 2 s\), replays \(`\.\/replay\.sh`, 10 s, when changing sim\/\*\*\)\.$/);

  // In the turn, and in the prompt of an agent that only reads text.
  await s.rpc('create_task', { project: 'QUICK', title: 'in the loop', status: 'todo' });
  await s.rpc('loop_start', { project: 'QUICK', goal: 'Build it', participants: ['ann', 'bob'] }, 'ann');
  const turn = await s.rpc('loop_next_turn', { project: 'QUICK', agent: 'ann' });
  assert.match(turn.instructions, /if a check fails\. Before you hand it in, also run the required checks that are quick in the runner: types \(`npm run types`, 2 s\), replays .*\. Then call loop_next_turn again\.$/);
  const text = buildTextPrompt(turn, { project: 'QUICK', agent: 'ann' });
  assert.match(text, /## Checks to run yourself\nThe runner doesn't run this:\n- lint: `npm run lint`\nThe runner runs these too, but quickly, so find out before it does:\n- types: `npm run types`, 2 s\n- replays: `\.\/replay\.sh` \(when changing sim\/\*\*\), 10 s\n/);
  assert.match(text, /run only the tests that cover your change and the checks to run yourself, and fix/);
  const only = buildTextPrompt({ ...turn, task: { ...turn.task, checks: turn.task.checks.filter((c) => c.name === 'types') } }, { project: 'QUICK', agent: 'ann' });
  assert.match(only, /## Checks to run yourself\nThe runner runs this too, but quickly, so find out before it does:\n- types: `npm run types`, 2 s\n/);
  assert.match(only, /run only the tests that cover your change and the checks to run yourself, and fix/);
  // A reviewer is told that they have passed.
  await s.rpc('submit_for_review', { task: turn.task.key, summary: 'done', no_code: true }, 'ann');
  assert.equal((await s.rpc('claim_review', { task: turn.task.key }, 'bob')).quick_checks, undefined);

  // One slow run is chance, more aren't.
  await ran({ 'unit tests': 95_000, types: 2_300, replays: 9_000 });
  await ran({ 'unit tests': 95_000, types: 40_000, replays: 10_400 });
  assert.deepEqual((await quick()).map((q) => q.name), ['types', 'replays']);
  await ran({ 'unit tests': 95_000, types: 40_000, replays: 10_400 });
  await ran({ 'unit tests': 95_000, types: 40_000, replays: 10_400 });
  assert.equal(await quick(), undefined);

  // With another command it is another check, of which nothing is known.
  await s.director('PATCH', '/api/projects/QUICK', { checks: checks.map((c) => (c.name === 'types' ? { ...c, command: 'npm run types:fast' } : c)) });
  await ran({ 'unit tests': 95_000, types: 700 }, { file: 'b.txt' });
  assert.deepEqual(await quick(), [{ name: 'types', seconds: 1 }]);
  await s.director('PATCH', '/api/projects/QUICK', { checks });
  assert.equal(await quick(), undefined);
});
