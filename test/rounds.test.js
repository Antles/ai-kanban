// A lead's finished rounds going from its branch to the main branch (KB-149), on real git repos and against a git host of the test's own.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fakeGitHub, hosted } from './fake-git-host.js';
import { lacking, startServer, tempRepo } from './helpers.js';
import { followMain } from '../scripts/deliver.js';
import { newRounds, ownBranch, whereRoundsGo } from '../scripts/lead.js';
import { withFolder } from '../scripts/lead-folder.js';
import { finalReviewers } from '../scripts/loop-bridge.js';
import { runJob, runnerClient } from '../scripts/runner.js';
import { createPlaces, createScaler } from '../scripts/runner-scale.js';
import { buildTextPrompt } from '../scripts/text-protocol.js';
import { HOME, KEY, roundKit, SETTINGS, TEAM } from './round-kit.js';
import { borrows, workDir } from './runner-helpers.js';
import { roundsOf, withoutPrivate } from '../src/rounds.js';
import { leadHtml } from '../public/lead.js';

let s;
let n = 0;
const { project, run, get, comments, commitOn, review, keepsGoing, next, answer, lead, round, start, local, build, prepare, withHost, fixesOf, publicRound, neighbour, everything, passed, fixText, byHand } = roundKit(() => s);
before(async () => {
  s = await startServer();
});
after(async () => {
  await s.close();
  fs.rmSync(workDir, { recursive: true, force: true });
});

const onMain = (repo, file) => repo.git('ls-tree', '--name-only', 'main', file) === file;

test('a finished round is checked, reviewed by an agent that built none of it, and only then merged', async () => {
  const { key, repo } = await local();
  const task = await build(key, repo, { 'one.txt': '1\n' });
  assert.equal(onMain(repo, 'one.txt'), false, 'finished work waits on the lead branch');

  const ready = await prepare(key);
  assert.deepEqual([ready.number, ready.state, ready.tasks], [1, 'review', [task]]);
  assert.equal(onMain(repo, 'one.txt'), false, 'nothing is merged without the review');
  assert.notEqual((await next(key, 'ann')).action, 'review_round', 'not by whoever built it');

  const turn = await next(key, 'bob');
  assert.equal(turn.action, 'review_round');
  assert.equal(turn.lead_turn.limits, 'run');
  assert.deepEqual(turn.lead_turn.versions, [{ folder: 'before', commit: repo.git('rev-parse', 'main') }, { folder: 'after', commit: repo.git('rev-parse', 'lead') }]);
  assert.match(turn.guidance, /do the parts work together\? Does it fit the brief.*upgraded to it/);
  assert.equal(turn.tasks[0].task, task);
  const prompt = buildTextPrompt(turn, { project: key, agent: 'bob', dir: '/tmp/x' });
  assert.deepEqual(lacking(prompt, turn, ['round', 'tasks', 'checks']), [], 'its text agent knows what is in the round (KB-272)');
  await answer(turn, 'bob', { verdict: 'pass', reason: 'Tried it, and an old board opens.' });
  assert.equal(onMain(repo, 'one.txt'), false, 'not before the runner has merged it');

  await run(key);
  assert.equal(onMain(repo, 'one.txt'), true);
  assert.equal(repo.git('rev-parse', 'lead'), repo.git('rev-parse', 'main'), 'new work starts from what is on main');
  assert.equal(repo.git('status', '--porcelain'), '');
  assert.equal((await round(key)).state, 'merged');
  assert.match(leadHtml(await lead(key), { participants: '', ago: () => '', fullDate: () => '', taskLink: () => '', findings: null }), /Round 1<\/strong>: merged/);
  // Nothing new, so no further round.
  await next(key, 'ann');
  await run(key);
  assert.equal((await round(key)).number, 1);
});

test('what does not pass goes back to To Do with the reasons, and the same round goes on once it is done', async () => {
  const { key, repo } = await local();
  const task = await build(key, repo, { 'one.txt': '1\n' });
  await prepare(key);
  const turn = await next(key, 'bob');
  const wrong = await s.call('POST', `/api/lead/turns/${turn.lead_turn.id}/answer`, { answer: { verdict: 'changes', reason: 'No.' } }, 'bob');
  assert.equal(wrong.status, 400, 'changes have to say what is concerned');
  await answer(turn, 'bob', { verdict: 'changes', reason: 'Breaks an old board.', tasks: [{ task, reason: 'It drops the old column.' }] });

  const back = await get(task);
  assert.deepEqual([back.status, back.assignee], ['todo', 'ann']);
  assert.match(await comments(task), /Sent back by the review of round 1[\s\S]*It drops the old column\./);
  assert.equal((await round(key)).state, 'changes');
  await run(key);
  assert.equal(onMain(repo, 'one.txt'), false);

  await build(key, repo, { 'one.txt': 'fixed\n' }, { task });
  const again = await prepare(key);
  assert.deepEqual([again.number, again.state], [1, 'review']);
  await answer(await next(key, 'bob'), 'bob', { verdict: 'pass', reason: 'Fixed.' });
  await run(key);
  assert.equal(repo.git('show', 'main:one.txt'), 'fixed');
});

test('whoever takes over a task that a round sent back is told what the review of the round said', async () => {
  const { key, repo } = await local({}, [...TEAM, { agent: 'cat', roles: ['implement'] }]);
  const task = await build(key, repo, { 'one.txt': '1\n' });
  await prepare(key);
  await answer(await next(key, 'bob'), 'bob', { verdict: 'changes', reason: 'Breaks an old board.', tasks: [{ task, reason: 'It drops the old column.' }] });
  // Ann, who built it, is at something else, and remembers nothing between turns.
  const other = (await s.call('POST', '/api/tasks', { project: key, title: 'More', status: 'todo', criteria: [] }, 'ann')).body.key;
  assert.equal((await s.call('POST', `/api/tasks/${other}/claim`, {}, 'ann')).status, 200);
  s.app.kanban.looks.heard(s.app.kanban.projectRow(key).id, 'ann', ['web', 'read', 'run']);
  const turn = await next(key, 'cat');
  assert.deepEqual([turn.action, turn.task?.key, turn.rework_from?.author], ['implement', task, 'ann']);
  assert.deepEqual([turn.rework_from.review?.heading, turn.rework_from.review?.by, turn.rework_from.review?.feedback], ['Sent back by the review of round 1', 'bob', 'It drops the old column.']);
});

test('what others put on main is merged and checked first, and a round that fails the checks becomes a task', async () => {
  const { key, repo } = await local();
  await build(key, repo, { 'one.txt': '1\n' });
  repo.commit({ 'ok.txt': 'broken\n' }, 'by a person');
  const failed = await prepare(key);
  assert.equal(failed.state, 'changes');
  assert.equal(onMain(repo, 'one.txt'), false);
  const fix = (await s.call('GET', `/api/tasks?project=${key}&status=todo`)).body;
  const [made] = [fix.tasks ?? fix].flat();
  assert.match(made.title, /Fix what keeps round 1 from main: test fails/);
  assert.equal((await get(made.key)).caused_by, 'older', 'the main branch fails by itself, so nothing in the round brought it in');
});

// A check that fails on the runs of a round in `fails`, counted from 1. The merge of a task and a round both run in merge-* folders, so it only counts where
// the main branch's mark is there, which a person commits before the round.
function onRounds(fails) {
  const file = path.join(fs.mkdtempSync(path.join(workDir, 'round-runs-')), 'ran');
  const command = `case "$(basename "$PWD")" in merge-*) test -f mark || exit 0; echo x >> '${file}'; n=$(($(wc -l < '${file}'))); case $n in ${fails.join('|')}) echo "ROUND-$n-FAILED"; exit 1;; esac;; esac`;
  return { checks: [{ name: 'test', command, required: true }], ran: () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').length : 0) };
}

test('a check that fails on a round and passes when run again makes no fix task, and the final review is told', async () => {
  const flaky = onRounds([1, 3]);
  const { key, repo } = await local({ checks: flaky.checks });
  await build(key, repo, { 'one.txt': '1\n' });
  repo.commit({ mark: 'x\n' }, 'by a person');
  assert.equal((await prepare(key)).state, 'review');
  assert.equal(flaky.ran(), 2);
  assert.deepEqual((await round(key)).failed_first, ['test']);
  assert.deepEqual((await s.call('GET', `/api/tasks?project=${key}&status=todo`)).body, []);
  const turn = await next(key, 'bob');
  assert.match(JSON.stringify(turn), /"failed_first":true,"first_output":"ROUND-1-FAILED/);
  assert.deepEqual(lacking(buildTextPrompt(turn, { project: key, agent: 'bob', dir: '/tmp/x' }), turn, ['checks']), []);
  await answer(turn, 'bob', { verdict: 'pass', reason: 'Chance.' });
  // And once more when it is merged.
  await run(key);
  assert.equal((await round(key)).state, 'merged');
  assert.equal(flaky.ran(), 4);
  const events = (await s.call('GET', `/api/activity?project=${key}`)).body;
  for (const action of ['round_ready', 'round_merged']) assert.deepEqual(events.find((e) => e.action === action).detail.failed_first, ['test'], action);
});

test('a check that fails on a round both times makes the fix task as before', async () => {
  const broken = onRounds([1, 2]);
  const { key, repo } = await local({ checks: broken.checks });
  const task = await build(key, repo, { 'one.txt': '1\n' });
  repo.commit({ mark: 'x\n' }, 'by a person');
  assert.equal((await prepare(key)).state, 'changes');
  assert.equal(broken.ran(), 2);
  const [made] = (await s.call('GET', `/api/tasks?project=${key}&status=todo`)).body;
  assert.match(made.title, /Fix what keeps round 1 from main: test fails/);
  // The main branch passes by itself, and nothing else is in the round.
  const fix = await get(made.key);
  assert.deepEqual([fix.caused_by, fix.criteria.map((c) => c.text)], [task, ['test passes']]);
});

test('where a round has more than one that could have broken a check, whoever fixes it is asked which', async () => {
  for (const others of ['a second task', 'a commit by hand']) {
    const { key, repo } = await local({ checks: onRounds([1, 2]).checks });
    const tasks = [await build(key, repo, { 'one.txt': '1\n' })];
    if (others === 'a second task') tasks.push(await build(key, repo, { 'two.txt': '2\n' }));
    else {
      repo.git('checkout', '-q', 'lead');
      repo.commit({ 'hand.txt': 'x\n' }, 'By hand');
      repo.git('checkout', '-q', 'main');
    }
    repo.commit({ mark: 'x\n' }, 'by a person');
    assert.equal((await prepare(key)).state, 'changes', others);
    const [made] = (await s.call('GET', `/api/tasks?project=${key}&status=todo`)).body;
    const fix = await get(made.key);
    assert.equal(fix.caused_by, undefined, others);
    assert.deepEqual(fix.criteria.map((c) => c.text), ['test passes', 'caused_by names the finished task that brought this in, or says older']);
    assert.ok(fix.description.includes(`The runner can't tell which task brought this in. The round has ${tasks.join(', ')}. Once you know, say it in \`caused_by\``), fix.description);
  }
  // A runner from before this says nothing of what is in the round, and one failure of the main branch leaves it open too.
  const { rounds } = s.app.kanban;
  assert.equal(rounds.causeOf({ round: { tasks: [] } }, [{ name: 'test' }]), null);
  assert.equal(rounds.causeOf({ round: { tasks: ['A-1'] } }, [{ name: 'test', base_failed_first: true }]), null);
  assert.equal(rounds.causeOf({ round: { tasks: ['A-1'] } }, [{ name: 'test' }, { name: 'ui', fails_on_base: true }]), null);
});

test('new work that a final review asks for names the finished task that brought it in, or says that it is older', async () => {
  const { key, repo } = await local();
  const task = await build(key, repo, { 'one.txt': '1\n' });
  await prepare(key);
  const turn = await next(key, 'bob');
  assert.match(turn.guidance, /Say in caused_by which finished task brought it in, also one of an earlier round: .*git blame in after\/.*older: no finished task did/);
  const fix = (title, caused_by) => ({ title, description: 'It stops.', criteria: ['It goes on'], ...(caused_by && { caused_by }) });
  const send = (...fixes) => s.call('POST', `/api/lead/turns/${turn.lead_turn.id}/answer`, { answer: { verdict: 'changes', reason: 'They clash.', fixes } }, 'bob');
  const open = (await s.call('POST', '/api/tasks', { project: key, title: 'Not begun' }, 'ann')).body.key;
  for (const [given, why] of [[null, /fixes\[0\]\.caused_by: the finished task that brought it in, older if none did, or unknown/], ['XX-9', /fixes\[0\]\.caused_by: there is no task XX-9/], [open, /isn't finished, so it can't have brought a bug in/]]) {
    const res = await send(fix('One', given));
    assert.equal(res.status, 400);
    assert.match(res.body.error, why);
  }
  assert.equal((await send(fix('One', task.toLowerCase()), fix('Two', 'Older'), fix('Three', 'unknown'))).status, 200);
  const made = (await s.call('GET', `/api/tasks?project=${key}&status=todo`)).body;
  assert.deepEqual(made.map((t) => [t.title, t.caused_by]).sort(), [['One', task], ['Three', 'unknown'], ['Two', 'older']]);
});

test('nothing is merged while the lead is paused, and a conflict with main becomes a task', async () => {
  const { key, repo } = await local();
  await build(key, repo, { 'a.txt': 'from the lead\n' });
  await prepare(key);
  await answer(await next(key, 'bob'), 'bob', { verdict: 'pass', reason: 'Good.' });
  assert.equal((await s.director('PATCH', `/api/projects/${key}/loop`, { status: 'paused' })).status, 200);
  await run(key);
  assert.equal(onMain(repo, 'a.txt') && repo.git('show', 'main:a.txt'), 'a');
  repo.commit({ 'a.txt': 'from a person\n' }, 'by a person');
  assert.equal((await s.director('PATCH', `/api/projects/${key}/loop`, { status: 'running' })).status, 200);
  await run(key);
  assert.equal((await round(key)).state, 'changes');
  assert.equal(repo.git('show', 'main:a.txt'), 'from a person');
  const { tasks } = (await s.call('GET', `/api/tasks?project=${key}&status=todo`)).body;
  assert.match(tasks?.[0]?.title ?? (await s.call('GET', `/api/tasks?project=${key}&status=todo`)).body[0].title, /conflicts with the main branch in a\.txt/);
  assert.equal((await s.call('GET', `/api/tasks?project=${key}&status=todo`)).body[0].caused_by, 'older', 'what came from others on the main branch');
});

test('when every agent built a part, the round waits for one that built none', async () => {
  const team = [{ agent: 'ann', roles: ['plan', 'implement', 'review'] }, { agent: 'bob', roles: ['review', 'implement'] }];
  const { key, repo } = await local({}, team);
  await build(key, repo, { 'one.txt': '1\n' });
  await build(key, repo, { 'two.txt': '2\n' }, { agent: 'bob' });
  await prepare(key);
  for (const agent of ['ann', 'bob']) assert.notEqual((await next(key, agent)).action, 'review_round');
  const waiting = await lead(key);
  assert.equal(waiting.rounds.latest.state, 'review');
  assert.match(waiting.rounds.latest.problem, /built a part of it/);
  assert.match(waiting.rounds.latest.fix, /role "final"/);

  const joined = await s.director('PATCH', `/api/projects/${key}/loop`, { participants: [...team, { agent: 'final-review', roles: ['final'] }] });
  assert.equal(joined.status, 200, JSON.stringify(joined.body));
  const turn = await next(key, 'final-review');
  assert.equal(turn.action, 'review_round');
  await answer(turn, 'final-review', { verdict: 'pass', reason: 'Tried it.' });
  await run(key);
  assert.equal(onMain(repo, 'two.txt'), true);
  // It has no other role: with work to build and to review, it gets none of it.
  await s.call('POST', '/api/tasks', { project: key, title: 'More', status: 'todo', criteria: [] }, 'ann');
  assert.equal((await next(key, 'final-review')).action, 'wait');
});

test('a lead brings one agent for the final review per CLI, which only reviews', () => {
  const claude = { agent: 'claude', bin: 'claude', limits: {}, model: 'big' };
  const added = finalReviewers([claude, { ...claude, agent: 'claude-2', model: 'small' }, { agent: 'codex', bin: 'codex', limits: {} }, { agent: 'aider', bin: 'aider' }]);
  assert.deepEqual(added.map((a) => [a.agent, a.bin, a.model, a.roles]), [['final-review', 'claude', 'big', ['final']], ['final-review-2', 'codex', undefined, ['final']]]);
  assert.deepEqual(finalReviewers([claude, ...added]), []);
});

test('a round passes only with its checks, unless it was on the main branch already, and a paused lead’s job is taken back', async () => {
  const { key, repo } = await local();
  await build(key, repo, { 'one.txt': '1\n' });
  await prepare(key);
  await answer(await next(key, 'bob'), 'bob', { verdict: 'pass', reason: 'Good.' });
  const claimed = await s.call('POST', '/api/runner/claim', { repos: [key], projects: [key], kinds: 'round' }, 'r', { role: 'runner' });
  const { job } = claimed.body;
  assert.equal(job?.round?.action, 'merge', JSON.stringify(claimed.body));
  const result = { status: 'passed', lease: job.lease, checks: [], round: { main: 'main', merged_sha: repo.git('rev-parse', 'lead') } };
  const refused = await s.call('POST', `/api/runner/jobs/${job.id}/finish`, result, 'r', { role: 'runner' });
  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  assert.match(refused.body.error, /without a passing result for "test"/);

  assert.equal((await s.director('PATCH', `/api/projects/${key}/loop`, { status: 'paused' })).status, 200);
  const beat = await s.call('POST', `/api/runner/jobs/${job.id}/heartbeat`, { lease: job.lease }, 'r', { role: 'runner' });
  assert.equal(beat.status, 409, JSON.stringify(beat.body));
  assert.equal((await s.director('PATCH', `/api/projects/${key}/loop`, { status: 'running' })).status, 200);
  await run(key);
  assert.equal((await round(key)).state, 'merged');
});

// As a runner that does several jobs at once asks (scripts/runner-scale.js).
const claimAs = async (key, name) => (await s.call('POST', '/api/runner/claim', { repos: [key], projects: [key], kinds: 'verify,merge,round' }, name, { role: 'runner' })).body;
const beatAs = (job, name) => s.call('POST', `/api/runner/jobs/${job.id}/heartbeat`, { lease: job.lease }, name, { role: 'runner' });

test('a round and a merge are never handed out at the same time, and neither counts as waiting for room meanwhile', async () => {
  const { key, repo } = await local();
  await build(key, repo, { 'one.txt': '1\n' });
  await next(key, 'ann');
  const { job: round1 } = await claimAs(key, 'r1');
  assert.equal(round1.kind, 'round');

  const task = (await s.call('POST', '/api/tasks', { project: key, title: 'Two', status: 'todo', criteria: [] }, 'ann')).body.key;
  await s.call('POST', `/api/tasks/${task}/claim`, {}, 'ann');
  const commit = commitOn(repo, `kanban/${task.toLowerCase()}`, { 'two.txt': '2\n' }, 'lead');
  await s.call('POST', `/api/tasks/${task}/submit`, { summary: 'did it', commit, checks: [{ name: 'test', passed: true }] }, 'ann');
  assert.equal((await review(task, 'accept')).status, 200);
  assert.deepEqual(await claimAs(key, 'r2'), { job: null, waiting: 0 }, 'the merge waits for the round');
  assert.equal((await beatAs(round1, 'r1')).body.waiting, 0);

  // The lead is paused, which gives the round back. Merges go on, and a round that waits for its lead is no reason to run more at once.
  await s.director('PATCH', `/api/projects/${key}/loop`, { status: 'paused' });
  assert.equal((await beatAs(round1, 'r1')).status, 409);
  const { job: merge, waiting } = await claimAs(key, 'r2');
  assert.deepEqual([merge.kind, merge.task.key, waiting], ['merge', task, 0]);
  await s.director('PATCH', `/api/projects/${key}/loop`, { status: 'running' });
  assert.deepEqual(await claimAs(key, 'r1'), { job: null, waiting: 0 }, 'the round waits for the merge');
  assert.equal((await beatAs(merge, 'r2')).body.waiting, 0);
});

test('a round that finds no room beside the running checks is tried again, and nobody is told that it waits for them', async () => {
  const { key, repo } = await local();
  await build(key, repo, { 'one.txt': '1\n' });
  await next(key, 'ann');
  const { job } = await claimAs(key, 'r1');
  const busy = { status: 'retry', busy: true, lease: job.lease, checks: [], message: 'No room for another check beside those that run (1 at a time, starting at 1).' };
  assert.equal((await s.call('POST', `/api/runner/jobs/${job.id}/finish`, busy, 'r1', { role: 'runner' })).body.status, 'queued');
  const now = await round(key);
  assert.deepEqual([now.state, now.problem], ['preparing', undefined]);
  const { body: log } = await s.call('GET', `/api/activity?project=${key}&limit=100`);
  assert.deepEqual([log.some((a) => a.action === 'merged'), log.some((a) => a.action === 'round_waits')], [true, false]);
});

// Submitted work that waits for the runner to check it, with these checks from now on.
async function submitted(key, repo, files, checks) {
  assert.equal((await s.director('PATCH', `/api/projects/${key}`, { verification: true, ...(checks && { checks }) })).status, 200);
  const task = (await s.call('POST', '/api/tasks', { project: key, title: 'Beside', status: 'todo', criteria: [] }, 'ann')).body.key;
  await s.call('POST', `/api/tasks/${task}/claim`, {}, 'ann');
  const commit = commitOn(repo, `kanban/${task.toLowerCase()}`, files, 'lead');
  const res = await s.call('POST', `/api/tasks/${task}/submit`, { summary: 'did it', commit, checks: [{ name: 'test', passed: true }] }, 'ann');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return task;
}

// A computer with room for more at once.
const roomy = () => createScaler({ cpus: 10, max: 3, loadavg: () => 5 });

for (const phase of ['before its review', 'when it is merged']) {
  test(`a round that would pass only because of what another job has started does not pass ${phase}`, async () => {
    const { key, repo } = await local();
    const { check, ran } = borrows();
    const early = phase === 'before its review';
    await build(key, repo, early ? { 'broken.txt': 'x\n' } : { 'one.txt': '1\n' });
    if (!early) await prepare(key);
    const task = await submitted(key, repo, { 'good.txt': '1\n', 'broken.txt': null }, [check]);
    if (early) await next(key, 'ann');
    else {
      await answer(await next(key, 'bob'), 'bob', { verdict: 'pass', reason: 'Good.' });
      repo.commit({ 'broken.txt': 'x\n' }, 'by a person');
    }
    const main = repo.git('rev-parse', 'main');
    assert.equal((await round(key)).state, early ? 'preparing' : 'merging');
    const log = (await run(key, s, { scaler: roomy() })).join('\n');
    // Both runs of the round before anything starts beside it: the second one is alone too. So is the try of the main branch by itself, and where that
    // fails too, it is run again.
    assert.deepEqual(ran(), ['merge failed', 'merge failed', ...(early ? ['base passed'] : ['base failed', 'base failed']), 'verify passed'], log);
    assert.equal((await round(key)).state, 'changes', log);
    assert.equal(repo.git('rev-parse', 'main'), main, 'nothing landed');
    assert.equal((await get(task)).verification.state, 'passed');
    const [fix, ...more] = await fixesOf(key);
    assert.equal(more.length, 0);
    assert.match((await get(fix.key)).description, /`smoke` failed on the round/);
  });
}

test('a round waits until nothing runs beside it and nothing starts beside it, and one that is held keeps nobody waiting', async () => {
  const key = `RK${n++}`;
  const r = await keepsGoing(key, roomy(), { settings: SETTINGS, waitSeconds: 1 });
  await start(key, r.repo);
  r.letGo('merge m');
  await build(key, r.repo, { 'id.txt': 'm\n' });
  r.repo.git('checkout', '-q', 'lead');
  r.repo.commit({ 'id.txt': 'round\n' }, 'the round');
  r.repo.git('checkout', '-q', 'main');
  assert.equal((await s.director('PATCH', `/api/projects/${key}`, { verification: true })).status, 200);
  const job = () => s.app.kanban.q("SELECT status, not_before FROM runner_jobs WHERE kind = 'round' AND project_id = ? ORDER BY id DESC LIMIT 1").get(s.app.kanban.projectRow(key).id);
  const rest = () => new Promise((done) => setTimeout(done, 500));
  const times = (what) => r.said().filter((l) => l === what).length;
  r.forget();
  r.start();
  try {
    const a = await r.submit('a');
    await r.started('a');
    await next(key, 'ann');
    await r.until('the claim of the round', () => job().status === 'running');
    await rest();
    assert.deepEqual(r.said(), ['start a'], r.log.join('\n'));
    r.letGo('a');
    await r.started('merge round');
    const b = await r.submit('b');
    await rest();
    assert.deepEqual(r.said(), ['start a', 'end a', 'start merge round'], r.log.join('\n'));
    r.letGo('merge round', 'b');
    await r.until('the review of the round', async () => (await round(key)).state === 'review');
    await r.until('the check of b', () => r.said().includes('end b'));
    for (const { key: task } of [a, b]) await r.until('its verdict', async () => (await review(task, 'changes')).status === 200);

    // A person's file is where the merge puts one, so it isn't merged. It is tried again while others are checked, and doesn't wait for them.
    const mine = path.join(r.repo.dir, 'id.txt');
    fs.writeFileSync(mine, 'mine\n');
    await answer(await next(key, 'bob'), 'bob', { verdict: 'pass', reason: 'Good.' });
    const isHeld = async () => /work in `?id\.txt`? that isn't committed/.test((await round(key)).problem) && job().status === 'queued' && job().not_before !== null;
    await r.until('the round being held', isHeld);
    await r.submit('c');
    await r.started('c');
    r.offerNow();
    assert.equal(await isHeld(), false);
    await r.until('another try', isHeld);
    assert.equal(r.said().includes('end c'), false, 'c still runs');

    // Once nothing is in the way it does wait: its checks come next.
    fs.rmSync(mine);
    r.offerNow();
    await r.until('the claim of the round', () => job().status === 'running');
    await rest();
    assert.deepEqual([times('start merge round'), onMain(r.repo, 'id.txt')], [1, false], r.log.join('\n'));
    r.letGo('c');
    await r.until('the merge', async () => (await round(key)).state === 'merged');
    assert.deepEqual(r.said().slice(-3), ['end c', 'start merge round', 'end merge round']);
    assert.equal(r.repo.git('show', 'main:id.txt'), 'round');
  } finally {
    await r.end();
  }
});

test('work of a person that is in the way on the main branch holds the round before the checks run, not after', async () => {
  const ran = path.join(fs.mkdtempSync(path.join(workDir, 'ran-')), 'times');
  const times = () => fs.readFileSync(ran, 'utf8').length;
  const { key, repo } = await local({ checks: [{ name: 'test', command: `printf x >> '${ran}'`, required: true }] });
  await build(key, repo, { 'a.txt': 'from the lead\n' });
  await prepare(key);
  await answer(await next(key, 'bob'), 'bob', { verdict: 'pass', reason: 'Good.' });
  const before = times();
  fs.writeFileSync(path.join(repo.dir, 'a.txt'), 'not committed\n');
  await run(key);
  const held = await round(key);
  assert.deepEqual([held.state, times()], ['merging', before]);
  assert.match(held.problem, /work in `?a\.txt`? that isn't committed/);
  assert.equal(fs.readFileSync(path.join(repo.dir, 'a.txt'), 'utf8'), 'not committed\n');

  repo.git('checkout', '--', 'a.txt');
  s.app.kanban.q("UPDATE runner_jobs SET not_before = NULL WHERE kind = 'round'").run();
  await run(key);
  assert.deepEqual([(await round(key)).state, times()], ['merged', before + 1]);
});

test('a round is accepted work: it gets the next place before what was submitted earlier', async () => {
  const { key, repo } = await local();
  await build(key, repo, { 'one.txt': '1\n' });
  await submitted(key, repo, { 'two.txt': '2\n' });
  await next(key, 'ann');
  const { job, waiting } = await claimAs(key, 'r1');
  assert.deepEqual([job.kind, waiting], ['round', 1]);

  const scaler = createScaler({ fixed: 1 });
  const places = createPlaces(scaler);
  const { token } = await places.take({ kind: 'verify', project: key });
  const waits = places.take(job);
  assert.equal(places.open, false, 'it waits for the next place instead of being handed back');
  scaler.onFinish(token, { status: 'passed', checks: [] });
  assert.ok((await waits).token);
});

test('a change of another setting leaves the round that is under way as it is', async () => {
  const { key, repo } = await local();
  const task = await build(key, repo, { 'one.txt': '1\n' });
  await prepare(key);
  await answer(await next(key, 'bob'), 'bob', { verdict: 'changes', reason: 'No.', tasks: [{ task, reason: 'Wrong.' }] });
  assert.equal((await s.director('PATCH', `/api/projects/${key}`, { description: 'Another text', claim_ttl_minutes: 90 })).status, 200);
  await next(key, 'ann');
  const { number, state, review: last } = await round(key);
  assert.deepEqual([number, state, last?.reason], [1, 'changes', 'No.'], 'it still waits for the task that it sent back');
});

test('only the Director switches it off, and then finished work stays on the lead branch', async () => {
  const { key, repo } = await local();
  assert.equal((await s.call('GET', `/api/projects/${key}`)).body.merge_rounds, true, 'on by default');
  assert.equal((await s.call('PATCH', `/api/projects/${key}`, { merge_rounds: false }, 'ann')).status, 403);
  await build(key, repo, { 'one.txt': '1\n' });
  await next(key, 'ann');
  assert.equal((await round(key)).state, 'preparing');
  assert.equal((await s.director('PATCH', `/api/projects/${key}`, { merge_rounds: false })).status, 200);
  await run(key);
  await next(key, 'ann');
  assert.equal((await round(key)).state, 'dropped');
  assert.equal((await lead(key)).rounds.on, false);
  assert.equal(onMain(repo, 'one.txt'), false);
  // Without a branch of its own there is nothing to bring anywhere.
  assert.equal(roundsOf({ merge_rounds: true, merge_queue: true, base_branch: 'main', main_branch: 'main' }), null);
  assert.equal(roundsOf({ merge_rounds: true, merge_queue: false, base_branch: 'lead', main_branch: 'main' }), null);
});

for (const [was, base] of [['on develop', 'develop'], ['on main, on a board that was updated', 'main']]) {
  test(`no round starts for a lead ${was} until npm run lead has set the main branch`, async () => {
    const { key, repo } = await local({ base_branch: base, main_branch: null });
    if (base === 'main') repo.git('branch', '-D', 'lead');
    else repo.git('branch', base, 'main');
    const project = async () => (await s.call('GET', `/api/projects/${key}`)).body;
    assert.deepEqual([(await project()).merge_rounds, (await project()).main_branch], [true, null], 'on by default, as after an update');
    const task = await build(key, repo, { 'one.txt': '1\n' }, { from: base });
    const main = repo.git('rev-parse', 'main');
    assert.equal(await prepare(key), undefined, 'there is no round');
    assert.equal(s.app.kanban.q("SELECT COUNT(*) AS n FROM runner_jobs WHERE kind = 'round' AND project_id = ?").get(s.app.kanban.projectRow(key).id).n, 0);
    assert.equal(repo.git('rev-parse', 'main'), main);
    // The Lead view says why.
    const page = leadHtml(await lead(key), { participants: '', ago: () => '', fullDate: () => '', taskLink: () => '', findings: null });
    assert.match(page, /They stay on this project’s own machine until it is said where they go: stop the lead \(<code>npm run lead -- --stop<\/code>\) and start it again in a terminal/);
    assert.doesNotMatch(page, /Switched off/);

    // What the next start does, once it has said where they go.
    const direct = async (...args) => (await s.director(...args)).body;
    const ready = await ownBranch(direct, { dir: repo.dir, base }, await project());
    assert.equal(ready.main_branch, 'main');
    if (base === 'main') {
      assert.equal(ready.base_branch, 'lead');
      // It is there already: that work was merged into main itself.
      await prepare(key);
      assert.equal((await round(key)).state, 'nothing');
      return;
    }
    assert.equal(ready.base_branch, base);
    const now = await prepare(key);
    assert.deepEqual([now.state, now.tasks], ['review', [task]]);
  });
}

test('a round that is under way ends when the project has no main branch any more, and a runner does not guess one', async () => {
  const { key, repo } = await local();
  await build(key, repo, { 'one.txt': '1\n' });
  assert.equal((await prepare(key)).state, 'review');
  assert.equal((await s.director('PATCH', `/api/projects/${key}`, { main_branch: null })).status, 200);
  assert.equal((await round(key)).state, 'dropped');
  // A board from before asks a newer runner to find it out.
  const job = { id: 1, kind: 'round', project: key, repo_path: repo.dir, base_branch: 'lead', checks: [], round: { number: 1, action: 'check', lead: 'lead', main: null, tasks: [] } };
  const out = await runJob(job, { workDir });
  assert.deepEqual([out.status, out.held], ['retry', true]);
  assert.match(out.message, /Nobody has said which branch finished rounds go to from lead/);
});

// The repo on another machine, as it is now, with the same git host.
function clone(t, repo, host) {
  const dir = fs.mkdtempSync(path.join(workDir, 'second-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  repo.git('clone', '-q', repo.dir, dir);
  const git = (...args) => repo.git('-C', dir, ...args);
  git('branch', 'lead', 'origin/lead');
  git('config', 'user.name', 'second');
  git('config', 'user.email', 'second@t');
  if (host) git('remote', 'set-url', 'origin', host.origin);
  else git('remote', 'remove', 'origin');
  return { dir, git };
}
// Two machines with a clone each. The first one has merged a task, and the second one doesn't have that. more: of each one's runner.
async function twoMachines(t, ...more) {
  const { key, repo, host, opts } = await withHost(t);
  const second = clone(t, repo, host);
  const [one, two] = [repo.dir, second.dir].map((dir, i) => ({ ...opts, repos: { [key]: dir }, ...more[i] }));
  const task = await build(key, repo, { 'one.txt': '1\n' }, { opts: one });
  assert.equal((await s.director('PATCH', `/api/projects/${key}`, { repo_source: 'runner' })).status, 200);
  return { key, repo, host, task, one, two };
}
const roundsNow = () => s.app.kanban.q("UPDATE runner_jobs SET not_before = NULL, passed_on = NULL WHERE kind = 'round' AND status = 'queued'").run();

for (const same of [false, true]) {
  test(`a runner whose clone lacks the newest work leaves the round to the one that has it, ${same ? 'also when both have the same name' : 'by its name'}`, async (t) => {
    const { key, host, task, one, two } = await twoMachines(t, ...(same ? [{ machineId: 'one' }, { machineId: 'two' }] : [{ name: 'first' }, { name: 'second' }]));
    // The first one is switched off.
    await runnerClient({ ...one, url: s.base, projects: [key] }).leave();
    const held = await prepare(key, two);
    assert.deepEqual([held.state, host.pushes().length, host.pulls.length], ['preparing', 0, 0], 'it is not over');
    assert.match(held.problem, new RegExp(`lead on this machine doesn't have the finished work of ${task}, which another machine merged`));
    assert.match(held.fix, /Run the lead or the runner on the machine that merged it/);

    roundsNow();
    await run(key, s, one);
    const ready = await round(key);
    assert.deepEqual([ready.number, ready.state, ready.tasks, ready.problem], [1, 'review', [task], undefined]);
    // What was reviewed is only there, too.
    await answer(await next(key, 'bob'), 'bob', { verdict: 'pass', reason: 'Good.' });
    await runnerClient({ ...one, url: s.base, projects: [key] }).leave();
    await run(key, s, two);
    const waits = await round(key);
    assert.equal(waits.state, 'merging');
    assert.match(waits.problem, /This machine doesn't have [0-9a-f]{10}, which was reviewed/);
    roundsNow();
    await run(key, s, one);
    assert.equal((await round(key)).state, 'merged');
    assert.equal(host.git('show', 'main:one.txt'), '1');
  });
}

test('while both machines are there, the round goes on to the other one at once', async (t) => {
  const { key, one, two } = await twoMachines(t, { name: 'first' }, { name: 'second' });
  await next(key, 'ann');
  // The first one is connected, and busy.
  const first = runnerClient({ ...one, url: s.base, projects: [key] });
  await first.claim(0, undefined).then((job) => first.finish(job.id, { status: 'retry', busy: true, lease: job.lease, checks: [], message: 'Busy.' }));
  roundsNow();
  const log = (await run(key, s, two)).join('\n');
  assert.match(log, /not_here \(left for first\)/);
  assert.equal((await round(key)).problem, undefined, 'nobody has to do anything');
  await run(key, s, one);
  assert.equal((await round(key)).state, 'review');
});

test('work that somebody took off the lead branch on the machine that merged it does not hold the round', async () => {
  const { key, repo } = await local();
  const before = repo.git('rev-parse', 'lead');
  await build(key, repo, { 'one.txt': '1\n' });
  repo.git('update-ref', 'refs/heads/lead', before);
  const two = await build(key, repo, { 'two.txt': '2\n' });
  const ready = await prepare(key);
  assert.deepEqual([ready.state, ready.tasks], ['review', [two]]);
});

test('a GitLab project gets a merge request for the round, merged there', async (t) => {
  const key = `RL${n++}`;
  const kit = await hosted(t, s, key, { ...SETTINGS, merge_queue: false, pull_requests: 'gitlab' });
  assert.equal((await s.director('PATCH', `/api/projects/${key}`, { pull_requests: null, merge_queue: true })).status, 200);
  await start(key, kit.repo);
  const opts = { hosts: kit.host.hosts };
  await build(key, kit.repo, { 'one.txt': '1\n' }, { opts });
  await prepare(key, opts);
  assert.equal(kit.host.pulls.length, 1);
  await answer(await next(key, 'bob'), 'bob', { verdict: 'pass', reason: 'Good.' });
  await run(key, s, opts);
  assert.equal((await round(key)).state, 'merged');
  assert.equal(kit.host.git('show', 'main:one.txt'), '1');
});

test('the start says in one line where rounds go, and the lead takes a branch that holds nobody else’s work', async (t) => {
  const host = await fakeGitHub();
  t.after(() => host.close());
  const repo = tempRepo();
  repo.git('config', 'user.name', 't');
  repo.git('config', 'user.email', 't@t');
  repo.commit({ 'a.txt': 'a\n' }, 'start');
  repo.git('remote', 'add', 'origin', host.origin);
  const settings = { merge_queue: true, merge_rounds: true, base_branch: 'lead', main_branch: 'main' };
  assert.match(await whereRoundsGo({ dir: repo.dir }, settings, host.hosts), /^Finished rounds go to 127\.0\.0\.1:\d+\/acme\/app, branch main \(not public\), as a pull request, after a final review by another agent\. To turn that off: npm run lead -- \S+ --rounds off$/);
  host.roles = {};
  assert.match(await whereRoundsGo({ dir: repo.dir }, settings, host.hosts), /\(public: anybody can read it\)/);
  assert.match(await whereRoundsGo({ dir: repo.dir }, settings, { github: { url: host.url, token: '' } }), /can't be seen without a login/);
  assert.match(await whereRoundsGo({ dir: repo.dir }, { ...settings, merge_rounds: false }, host.hosts), /^Finished rounds stay on lead: nothing reaches main until you merge it\..*--rounds on$/);

  // A branch called lead with somebody's work on it stays theirs.
  repo.git('checkout', '-q', '-b', 'lead');
  repo.commit({ 'mine.txt': 'mine\n' }, 'theirs');
  repo.git('checkout', '-q', 'main');
  const api = async (method, at, patch) => ({ ...settings, ...patch });
  const made = await ownBranch(api, { dir: repo.dir, base: 'main' }, { key: 'X', merge_queue: true, base_branch: 'main' });
  assert.deepEqual([made.base_branch, made.main_branch], ['kanban-lead', 'main']);
  assert.equal(repo.git('rev-parse', 'kanban-lead'), repo.git('rev-parse', 'main'));

  // A new clone, or another machine: the board knows the branches, and the lead's isn't here.
  repo.git('branch', '-D', 'lead');
  const known = { key: 'X', merge_queue: true, base_branch: 'lead', main_branch: 'main' };
  assert.equal(await ownBranch(() => assert.fail('nothing to change'), { dir: repo.dir, base: 'lead' }, known), known);
  assert.equal(repo.git('rev-parse', 'lead'), repo.git('rev-parse', 'main'));
});

test('a branch for the lead that is made again begins with what the host has, so nothing goes along unnamed', async (t) => {
  const host = await fakeGitHub();
  t.after(() => host.close());
  const repo = tempRepo({ named: true });
  t.after(() => repo.remove());
  repo.commit({ 'a.txt': 'a\n' }, 'start');
  repo.git('push', '-q', '-f', host.dir, 'main');
  repo.git('remote', 'add', 'origin', host.origin);
  const pushed = repo.git('rev-parse', 'main');
  repo.commit({ 'notes.txt': 'mine\n' }, 'WIP: my own notes');
  // Rounds go there since long, and somebody has deleted the lead's branch, as they do with one that is merged.
  const known = { key: 'X', merge_queue: true, merge_rounds: true, base_branch: 'lead', main_branch: 'main' };
  const again = (project = known) => ownBranch(async (method, at, patch) => ({ ...project, ...patch }), { dir: repo.dir, base: 'main' }, project, { hosts: host.hosts });
  await again();
  assert.equal(repo.git('rev-parse', 'lead'), pushed);
  repo.git('branch', '-D', 'lead');
  // Under another name than the board knows, too.
  await again({ ...known, base_branch: 'kanban-lead' });
  assert.equal(repo.git('rev-parse', 'lead'), pushed);
  repo.git('branch', '-D', 'lead');
  // Somebody merged there meanwhile, and nobody has fetched it.
  const other = tempRepo({ named: true });
  t.after(() => other.remove());
  other.git('fetch', '-q', host.dir, 'main');
  other.git('checkout', '-q', '-B', 'main', 'FETCH_HEAD');
  other.commit({ 'theirs.txt': 't\n' }, 'Theirs');
  other.git('push', '-q', host.dir, 'main');
  await again();
  assert.equal(repo.git('rev-parse', 'lead'), other.git('rev-parse', 'main'));
  repo.git('branch', '-D', 'lead');
  // Without an answer: as it was fetched last, or not at all.
  host.down = true;
  await assert.rejects(again(), /The lead's branch isn't here any more\. .*can't be read there now/);
  assert.equal(repo.git('branch', '--list', 'lead'), '');
  repo.git('update-ref', 'refs/remotes/origin/main', pushed);
  await again();
  assert.equal(repo.git('rev-parse', 'lead'), pushed);
});

test('whoever updates the board hears what the person never pushed, and that it stays here until they start the lead', async (t) => {
  const host = await fakeGitHub();
  t.after(() => host.close());
  const repo = tempRepo({ named: true });
  t.after(() => repo.remove());
  repo.commit({ 'a.txt': 'a\n' }, 'start');
  repo.git('remote', 'add', 'origin', host.origin);
  repo.git('push', '-q', '-f', host.dir, 'main');
  const before = { key: 'X', merge_queue: true, merge_rounds: true, base_branch: 'main', main_branch: null };
  const at = { dir: repo.dir, base: 'main' };
  assert.match(await newRounds(at, before, host.hosts), /^Finished rounds go to 127\.0\.0\.1:\d+\/acme\/app, branch main \(not public\), as a pull request, after a final review by another agent\. To turn that off: /);
  repo.commit({ 'b.txt': 'b\n' }, 'Merge KB-7');
  repo.commit({ 'c.txt': 'c\n' }, 'My own idea');
  assert.match(await newRounds(at, before, host.hosts), /^Finished rounds can go to .*The first one would take along 2 commits that 127\.0\.0\.1:\d+ doesn't have yet \(the newest: "My own idea"\), so none goes there before you have pushed those, or start the lead yourself in a terminal: npm run lead -- --stop /);
  // On another branch of the host already, also if nobody fetched it since, so no news to it.
  repo.git('push', '-q', host.dir, 'main:idea');
  assert.match(await newRounds(at, before, host.hosts), /^Finished rounds go to /);
  // Deleted there again: what was fetched before doesn't count.
  repo.git('update-ref', 'refs/remotes/origin/idea', 'main');
  repo.git('push', '-q', host.dir, ':idea');
  assert.match(await newRounds(at, before, host.hosts), /take along 2 commits/);
  repo.git('update-ref', '-d', 'refs/remotes/origin/idea');
  // Nothing leaves the machine without a host, so nothing holds it.
  repo.git('remote', 'remove', 'origin');
  assert.match(await newRounds(at, before, host.hosts), /^Finished rounds go to the branch main here/);
  assert.equal(await newRounds(at, { ...before, merge_rounds: false }, host.hosts), null);
});

test('what goes along is counted by what the address has that rounds are pushed to, and named by what no task brought', async (t) => {
  const host = await fakeGitHub();
  t.after(() => host.close());
  const repo = tempRepo({ named: true });
  t.after(() => repo.remove());
  repo.commit({ 'a.txt': 'a\n' }, 'start');
  repo.git('push', '-q', '-f', host.dir, 'main');
  const before = { key: 'X', merge_queue: true, merge_rounds: true, base_branch: 'main', main_branch: null };
  const at = { dir: repo.dir, base: 'main' };

  // All of it is at the private address that it is fetched from. Rounds go to the other one.
  repo.commit({ 'b.txt': 'b\n' }, 'Private work');
  repo.git('remote', 'add', 'origin', repo.dir);
  repo.git('fetch', '-q', 'origin');
  repo.git('remote', 'set-url', '--push', 'origin', host.origin);
  assert.match(await newRounds(at, before, host.hosts), /take along 1 commit that 127\.0\.0\.1:\d+ doesn't have yet \("Private work"\)/);
  host.down = true;
  assert.match(await newRounds(at, before, host.hosts), /take along 2 commits/, 'without an answer from there, nothing is known to be there');
  host.down = false;
  repo.git('remote', 'set-url', '--delete', '--push', 'origin', '.*');
  repo.git('remote', 'set-url', 'origin', host.origin);
  repo.git('push', '-q', '-f', host.dir, 'main');
  // Taken out there since, by rewriting history, and nobody has fetched that.
  repo.git('update-ref', 'refs/remotes/origin/main', 'main');
  const other = tempRepo({ named: true });
  t.after(() => other.remove());
  other.git('fetch', '-q', host.dir, 'main');
  other.git('checkout', '-q', '-B', 'main', 'FETCH_HEAD~1');
  other.commit({ 'c.txt': 'c\n' }, 'Without it');
  other.git('push', '-q', '-f', host.dir, 'main');
  assert.match(await newRounds(at, before, host.hosts), /take along 1 commit that \S+ doesn't have yet \("Private work"\)/);
  repo.git('push', '-q', '-f', host.dir, 'main');

  // A lead from before there were rounds merged its work into the main branch.
  const task = (n) => {
    repo.git('checkout', '-q', '-b', `t${n}`);
    repo.commit({ [`t${n}.txt`]: 'x\n' }, `Work on ${n}`);
    repo.git('checkout', '-q', 'main');
    repo.git('merge', '-q', '--no-ff', '-m', `Merge X-${n}: Task ${n}`, `t${n}`);
  };
  task(1);
  assert.match(await newRounds(at, before, host.hosts), /take along 2 commits that \S+ doesn't have yet \(all came with finished tasks, the newest: "Merge X-1: Task 1"\)/);
  repo.commit({ 'notes.txt': 'n\n' }, 'WIP: my own notes');
  task(2);
  assert.match(await newRounds(at, before, host.hosts), /take along 5 commits that \S+ doesn't have yet \(1 of them from no finished task: "WIP: my own notes"\)/);
  repo.commit({ 'notes.txt': 'more\n' }, 'More notes');
  task(3);
  assert.match(await newRounds(at, before, host.hosts), /take along 8 commits that \S+ doesn't have yet \(2 of them from no finished task, the newest: "More notes"\)/);
});

test('only a person can say where rounds go, and which names are only words, also for a new project', async () => {
  for (const more of [{ main_branch: 'main' }, { ordinary_words: ['calendar'] }]) {
    const body = { key: `NEW${Object.keys(more)[0][0].toUpperCase()}`, name: 'New', hands_off: true, base_branch: 'lead', ...more };
    const refused = await s.call('POST', '/api/projects', body, 'ann');
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.match(refused.body.error, new RegExp(`Only the Director can say .*${Object.keys(more)[0]}`));
    const made = await s.director('POST', '/api/projects', body);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.deepEqual(made.body[Object.keys(more)[0]], Object.values(more)[0]);
  }
  assert.equal((await s.call('POST', '/api/projects', { key: 'NEWX', name: 'New', main_branch: null, ordinary_words: [] }, 'ann')).status, 201, 'left empty, it says nothing');
});

test('with a git host, the round is one pull request that is updated until it passes, and then merged there', async (t) => {
  const { key, repo, host, opts } = await withHost(t);
  const task = await build(key, repo, { 'one.txt': '1\n' }, { title: 'One thing', summary: 'Made the one thing', opts });
  assert.equal(host.pulls.length, 0, 'no pull request for a task');
  const ready = await prepare(key, opts);
  assert.equal(ready.state, 'review');
  assert.equal(host.pulls.length, 1);
  const [pull] = host.pulls;
  assert.deepEqual([pull.head.ref, pull.base.ref, pull.title], [`kanban/${key.toLowerCase()}-lead`, 'main', 'Lead round 1']);
  assert.match(pull.body, /Made the one thing/);
  assert.equal(ready.pull_request.number, pull.number);

  await answer(await next(key, 'bob'), 'bob', { verdict: 'changes', reason: 'The parts do not fit.', tasks: [{ task, reason: 'Wrong name.' }] });
  await run(key, s, opts);
  assert.match(pull.body, /changes needed[\s\S]*The parts do not fit\.[\s\S]*Wrong name\./);

  await build(key, repo, { 'one.txt': 'right\n' }, { task, opts });
  await prepare(key, opts);
  assert.equal(host.pulls.length, 1, 'the same pull request');
  assert.equal(host.head(pull), repo.git('rev-parse', 'lead'));
  await answer(await next(key, 'bob'), 'bob', { verdict: 'pass', reason: 'Good.' });
  await run(key, s, opts);
  assert.equal(pull.state, 'closed');
  assert.ok(pull.merged_at);
  assert.equal(host.git('show', 'main:one.txt'), 'right');
  assert.equal((await round(key)).state, 'merged');
  assert.ok(host.pushes().every(({ ref }) => ref === `refs/heads/${pull.head.ref}`), 'nothing else is pushed');
});

test('a lead that is paused while the checks run pushes nothing, opens nothing and merges nothing', async (t) => {
  const { key, repo, host, opts } = await withHost(t);
  await build(key, repo, { 'one.txt': '1\n' }, { opts });
  // While this file is there, the check itself pauses the lead: between the checks and the push is where it matters.
  const flag = path.join(workDir, `pause-${key}`);
  const pause = `fetch("${s.base}/api/projects/${key}/loop",{method:"PATCH",headers:{"content-type":"application/json","x-agent":"human","x-role":"director"},body:JSON.stringify({status:"paused"})}).then((r)=>process.exit(r.ok?0:1))`;
  const checks = [{ name: 'test', command: `test ! -e '${flag}' || '${process.execPath}' -e '${pause}'`, required: true }];
  assert.equal((await s.director('PATCH', `/api/projects/${key}`, { checks })).status, 200);
  const pausedRun = async () => {
    fs.writeFileSync(flag, '');
    const log = await run(key, s, opts);
    fs.rmSync(flag);
    assert.match(log.join('\n'), /dropped: the board no longer needs it/);
    assert.equal((await s.call('GET', `/api/projects/${key}/loop`)).body.status, 'paused');
    assert.equal((await s.director('PATCH', `/api/projects/${key}/loop`, { status: 'running' })).status, 200);
  };
  const before = host.git('rev-parse', 'main');
  await next(key, 'ann');
  await pausedRun();
  assert.deepEqual([host.pushes().length, host.pulls.length, (await round(key)).state], [0, 0, 'preparing']);

  await run(key, s, opts);
  assert.deepEqual([host.pulls.length, (await round(key)).state], [1, 'review']);
  await answer(await next(key, 'bob'), 'bob', { verdict: 'pass', reason: 'Good.' });
  await pausedRun();
  assert.deepEqual([host.git('rev-parse', 'main'), host.pulls[0].state, (await round(key)).state], [before, 'open', 'merging']);

  await run(key, s, opts);
  assert.equal((await round(key)).state, 'merged');
  assert.equal(host.git('show', 'main:one.txt'), '1');
});

test('when somebody changes the main branch on the git host while the checks run, the round is checked again with that first', async (t) => {
  const { key, repo, host, opts } = await withHost(t);
  await build(key, repo, { 'one.txt': '1\n' }, { opts });
  await prepare(key, opts);
  // The check itself does it, once: what it ran on isn't what the git host would merge into then.
  const flag = path.join(workDir, `moves-${key}`);
  fs.writeFileSync(flag, '');
  const theirs = `git -C '${host.dir}' -c user.name=p -c user.email=p@p commit-tree 'main^{tree}' -p main -m theirs`;
  const checks = [{ name: 'test', command: `test ! -e '${flag}' || { rm '${flag}'; git -C '${host.dir}' update-ref refs/heads/main "$(${theirs})"; }`, required: true }];
  assert.equal((await s.director('PATCH', `/api/projects/${key}`, { checks })).status, 200);
  await answer(await next(key, 'bob'), 'bob', { verdict: 'pass', reason: 'Good.' });
  const log = (await run(key, s, opts)).join('\n');
  assert.equal(host.git('log', '-1', '--format=%s', 'main'), 'theirs', log);
  const now = await round(key);
  assert.deepEqual([host.pulls[0].state, now.state, now.problem], ['open', 'merging', undefined], log);
  assert.match(log, /main moved while the round was being checked/);

  s.app.kanban.q("UPDATE runner_jobs SET not_before = NULL WHERE kind = 'round'").run();
  await run(key, s, opts);
  assert.equal((await round(key)).state, 'merged');
  assert.equal(host.git('show', 'main:one.txt'), '1');
});

const until = async (what, is) => {
  for (const end = Date.now() + 10_000; !(await is()); await new Promise((r) => setTimeout(r, 25))) assert.ok(Date.now() < end, what);
};
// The runner's side of the deliveries, which goes on until the test is over. Returns what it started.
async function delivers(t, key) {
  const stop = new AbortController();
  const starts = [];
  const opts = { url: s.base, name: 'runner', projects: [key], repos: {}, signal: stop.signal };
  const following = followMain(opts, runnerClient(opts), () => {}, { every: 50, start: async (what) => starts.push(what) });
  t.after(() => (stop.abort(), following));
  await until('where it begins', () => s.app.kanban.deliveries.last(s.app.kanban.projectRow(key).id)?.sha);
  return starts;
}

test('a round that is merged is what the project brings to its users, where it does that by itself', async (t) => {
  const { key, repo } = await local({ deliver_command: 'true' });
  const starts = await delivers(t, key);
  await build(key, repo, { 'one.txt': '1\n' });
  await prepare(key);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(starts.length, 0, "it is only on the lead's branch");
  await answer(await next(key, 'bob'), 'bob', { verdict: 'pass', reason: 'Good.' });
  await run(key);
  await until('the delivery', () => starts.length);
  assert.deepEqual(starts.map((x) => x.commit), [repo.git('rev-parse', 'main')]);
});

test('without a login, or with a protected main branch, the round waits and says what to do, and the lead goes on', async (t) => {
  const { key, repo, host, opts } = await withHost(t);
  await build(key, repo, { 'one.txt': '1\n' }, { opts });
  const waiting = await prepare(key, { hosts: { github: { url: host.url, token: '' } } });
  assert.equal(waiting.state, 'preparing');
  assert.match(waiting.problem, /isn't signed in to GitHub/);
  assert.match(waiting.fix, /gh auth login/);
  assert.match((await lead(key)).rounds.latest.problem, /signed in/);
  // Building goes on meanwhile.
  await s.call('POST', '/api/tasks', { project: key, title: 'More', status: 'todo', criteria: [] }, 'ann');
  assert.equal((await next(key, 'ann')).action, 'implement');

  s.app.kanban.q("UPDATE runner_jobs SET not_before = NULL WHERE kind = 'round'").run();
  await run(key, s, opts);
  assert.equal((await round(key)).state, 'review');
  host.guarded = true;
  await answer(await next(key, 'bob'), 'bob', { verdict: 'pass', reason: 'Good.' });
  await run(key, s, opts);
  const held = await round(key);
  assert.equal(held.state, 'merging');
  assert.match(held.problem, /didn't merge pull request \d+[\s\S]*Protected branch/);
  assert.match(held.fix, /If main is protected there, merge it yourself/);
  assert.equal(host.git('ls-tree', '--name-only', 'main', 'one.txt'), '');
  // Each try runs all checks before it asks the git host, so it isn't tried every minute.
  const { not_before: again } = s.app.kanban.q("SELECT not_before FROM runner_jobs WHERE kind = 'round' AND status = 'queued' ORDER BY id DESC LIMIT 1").get();
  assert.ok(Date.parse(again) - Date.now() > 10 * 60_000, again);
  // Somebody merges it by hand.
  host.merge(held.pull_request.number, 'ann');
  s.app.kanban.q("UPDATE runner_jobs SET not_before = NULL WHERE kind = 'round'").run();
  await run(key, s, opts);
  assert.equal((await round(key)).state, 'merged');
});

// A check that leaves a mark each time it runs.
function counted() {
  const ran = path.join(fs.mkdtempSync(path.join(workDir, 'ran-')), 'times');
  return { checks: [{ name: 'test', command: `printf x >> '${ran}'`, required: true }], times: () => (fs.existsSync(ran) ? fs.readFileSync(ran, 'utf8').length : 0) };
}
// The runner tries the round again, however long it would have waited: how often its checks ran in each try.
async function tryAgain(key, opts, times, tries = 3) {
  const out = [];
  for (let i = 0; i < tries; i++) {
    s.app.kanban.q("UPDATE runner_jobs SET not_before = NULL WHERE kind = 'round'").run();
    const before = times();
    await run(key, s, opts);
    out.push(times() - before);
  }
  return out;
}
// Minutes until the round is tried again.
const waits = (key) => {
  const { not_before: at } = s.app.kanban.q("SELECT not_before FROM runner_jobs WHERE kind = 'round' AND status = 'queued' AND project_id = ? ORDER BY id DESC LIMIT 1").get(s.app.kanban.projectRow(key).id);
  return (Date.parse(at) - Date.now()) / 60_000;
};

test('a round that cannot be pushed waits without running the checks, however often it is tried', async (t) => {
  const { checks, times } = counted();
  const { key, repo, host, opts } = await withHost(t, { checks });
  const task = await build(key, repo, { 'one.txt': '1\n' }, { opts });
  host.canPush = false;
  await next(key, 'ann');
  assert.deepEqual(await tryAgain(key, opts, times), [0, 0, 0]);
  const readOnly = await round(key);
  assert.deepEqual([readOnly.state, host.pushes().length], ['preparing', 0]);
  assert.match(readOnly.problem, /may read acme\/app, but not push to it/);
  assert.match(readOnly.fix, /Give it write access on GitHub/);
  assert.ok(waits(key) < 2, 'that costs nothing, so it goes on soon after somebody has put it right');
  host.canPush = true;
  assert.deepEqual(await tryAgain(key, opts, times, 1), [1]);
  assert.equal((await round(key)).state, 'review');

  // A person closes the pull request while its work is done again.
  await answer(await next(key, 'bob'), 'bob', { verdict: 'changes', reason: 'No.', tasks: [{ task, reason: 'Wrong.' }] });
  await run(key, s, opts);
  await build(key, repo, { 'one.txt': 'right\n' }, { task, opts });
  host.shut(host.pulls[0].number, 'dana');
  await next(key, 'ann');
  const pushes = host.pushes().length;
  assert.deepEqual(await tryAgain(key, opts, times), [0, 0, 0]);
  const closed = await round(key);
  assert.deepEqual([closed.state, host.pushes().length, host.pulls.length], ['preparing', pushes, 1]);
  assert.match(closed.problem, /Somebody closed pull request \d+ without merging it/);
  assert.match(closed.fix, /Open it again there/);
  assert.ok(waits(key) < 2);
  Object.assign(host.pulls[0], { state: 'open', closed_at: null });
  assert.deepEqual(await tryAgain(key, opts, times, 1), [1]);
  assert.equal((await round(key)).state, 'review');

  // The login loses its access before the merge.
  await answer(await next(key, 'bob'), 'bob', { verdict: 'pass', reason: 'Good.' });
  host.canPush = false;
  assert.deepEqual(await tryAgain(key, opts, times), [0, 0, 0]);
  assert.match((await round(key)).problem, /not push to it/);
  host.canPush = true;
  assert.deepEqual(await tryAgain(key, opts, times, 1), [1]);
  assert.equal((await round(key)).state, 'merged');
});

test('what only the git host can refuse, after the checks have run, is not asked of it again every minute', async (t) => {
  const { checks, times } = counted();
  const { key, repo, host, opts } = await withHost(t, { checks });
  await build(key, repo, { 'one.txt': '1\n' }, { opts });
  await next(key, 'ann');
  host.refuse('This branch may only be made by an owner');
  assert.deepEqual(await tryAgain(key, opts, times, 1), [1]);
  const refused = await round(key);
  assert.deepEqual([refused.state, host.pulls.length], ['preparing', 0]);
  assert.match(refused.problem, /git push was refused by GitHub[\s\S]*only be made by an owner/);
  assert.ok(waits(key) > 10, `${waits(key)}`);

  // It takes the push, and then won't open the pull request: a token without the right to.
  host.refuse(null);
  host.noPulls = true;
  await tryAgain(key, opts, times, 1);
  assert.equal(host.pushes().length, 1);
  assert.match((await round(key)).problem, /may not do that on acme\/app/);
  assert.ok(waits(key) > 10, `${waits(key)}`);
  host.noPulls = false;
  await tryAgain(key, opts, times, 1);
  assert.deepEqual([(await round(key)).state, host.pulls.length], ['review', 1]);
});

// Does something once the checks of a merge have run: the runner looks at the pull request twice before them, and then once more.
function beforeMerge(host, change) {
  let looks = 0;
  const look = () => (++looks === 3 ? change() : (host.asked = look));
  host.asked = look;
}

for (const kind of ['github', 'gitlab']) {
  test(`a round whose request on ${kind} was pointed at another branch waits, and brings nothing there`, async (t) => {
    const lab = kind === 'gitlab';
    const { checks, times } = counted();
    const { key, repo, host, opts } = await withHost(t, { checks, ...(lab && { merge_queue: false, pull_requests: 'gitlab' }) }, lab && { pull_requests: null, merge_queue: true });
    await build(key, repo, { 'one.txt': '1\n' }, { opts });
    assert.equal((await prepare(key, opts)).state, 'review');
    host.git('branch', 'release', 'main');
    const goesTo = (branch) => (lab ? (host.pulls[0].target_branch = branch) : (host.pulls[0].base.ref = branch));
    goesTo('release');
    await answer(await next(key, 'bob'), 'bob', { verdict: 'pass', reason: 'Good.' });
    assert.deepEqual(await tryAgain(key, opts, times, 2), [0, 0], 'known before the checks');
    const held = await round(key);
    assert.equal(held.state, 'merging');
    assert.match(held.problem, lab ? /^Merge request 11 goes to release, and finished rounds go to main$/ : /^Pull request 11 goes to release, and finished rounds go to main$/);
    assert.match(held.fix, /^Point it at main again there \(http\S+\), and the round goes on by itself\./);
    const has = (branch) => host.git('ls-tree', '--name-only', branch, 'one.txt') === 'one.txt';
    assert.deepEqual([has('release'), has('main'), host.pulls.length], [false, false, 1]);

    // Changed while the checks run, right before the merge: nor then.
    goesTo('main');
    beforeMerge(host, () => goesTo('release'));
    assert.deepEqual(await tryAgain(key, opts, times, 1), [1]);
    assert.match((await round(key)).problem, /goes to release/);
    assert.deepEqual([has('release'), has('main')], [false, false]);

    goesTo('main');
    assert.deepEqual(await tryAgain(key, opts, times, 1), [1]);
    assert.equal((await round(key)).state, 'merged');
    assert.equal(has('main'), true);
  });

  test(`after a push by somebody else to the branch of the round on ${kind}, it says so and how to go on, and not to merge that`, async (t) => {
    const lab = kind === 'gitlab';
    const { checks, times } = counted();
    const { key, repo, host, elsewhere, opts } = await withHost(t, { checks, ...(lab && { merge_queue: false, pull_requests: 'gitlab' }) }, lab && { pull_requests: null, merge_queue: true });
    await build(key, repo, { 'one.txt': '1\n' }, { opts });
    await prepare(key, opts);
    const turn = await next(key, 'bob');
    const branch = `kanban/${key.toLowerCase()}-lead`;
    elsewhere(branch, { 'theirs.txt': 'x\n' });
    await answer(turn, 'bob', { verdict: 'pass', reason: 'Good.' });
    assert.deepEqual(await tryAgain(key, opts, times, 2), [0, 0], 'known before the checks');
    const says = (held) => {
      assert.equal(held.state, 'merging');
      assert.match(held.problem, new RegExp(`^Somebody pushed to ${branch} on Git(Hub|Lab), and nobody has reviewed that, so the round doesn't go on$`));
      assert.doesNotMatch(held.problem + held.fix, /merge it|merge (this|that)|by hand|yourself/i);
      assert.match(held.fix, /^See what was pushed \(http\S+\), and keep what you want of it on a branch of its own, or as a task\. Then put the branch back/);
    };
    const held = await round(key);
    says(held);
    assert.equal(host.git('ls-tree', '--name-only', 'main', 'theirs.txt'), '');

    // Done as it says, the round goes on. Then somebody pushes in the moment before the merge, so that only the git host notices.
    // "origin" by its folder: the server is in this process, which waits for git here.
    const [, back] = held.fix.match(/`git (push --force origin [^`]+)`/);
    const putBack = () => repo.git(...back.split(' ').map((arg) => (arg === 'origin' ? host.dir : arg)));
    putBack();
    beforeMerge(host, () => elsewhere(branch, { 'more.txt': 'x\n' }));
    assert.deepEqual(await tryAgain(key, opts, times, 1), [1]);
    says(await round(key));
    putBack();
    await tryAgain(key, opts, times, 1);
    assert.equal((await round(key)).state, 'merged');
    assert.deepEqual(['one.txt', 'theirs.txt', 'more.txt'].map((f) => host.git('ls-tree', '--name-only', 'main', f)), ['one.txt', '', '']);
  });
}

test('a pull request of somebody else from the same branch is left alone, and the round gets its own', async (t) => {
  const { key, repo, host, opts } = await withHost(t);
  await build(key, repo, { 'one.txt': '1\n' }, { opts });
  await prepare(key, opts);
  await answer(await next(key, 'bob'), 'bob', { verdict: 'pass', reason: 'Good.' });
  await run(key, s, opts);
  assert.equal((await round(key)).state, 'merged');
  host.git('branch', 'release', 'main');
  host.pulls.push({ number: 12, state: 'open', merged_at: null, title: 'Release', body: 'Mine', head: { ref: host.pulls[0].head.ref }, base: { ref: 'release' }, wrote: [], checks: {} });
  await build(key, repo, { 'two.txt': '2\n' }, { opts });
  const ready = await prepare(key, opts);
  assert.deepEqual([ready.state, ready.pull_request.number, host.pulls[1].body, host.pulls[2].base.ref], ['review', 13, 'Mine', 'main']);
});

test('the first pull request on a board in use brings only what the main branch lacks', async (t) => {
  const { key, repo, host, opts } = await withHost(t);
  const old = [];
  for (const name of ['first', 'second']) old.push(await build(key, repo, { [`${name}.txt`]: 'x\n' }, { title: `The ${name} thing`, summary: `Made the ${name} thing`, opts }));
  // A person has brought that to the main branch, before the lead did so by itself.
  host.git('fetch', '-q', repo.dir, 'lead:main');
  const task = await build(key, repo, { 'third.txt': 'x\n' }, { title: 'The third thing', summary: 'Made the third thing', opts });
  const ready = await prepare(key, opts);
  assert.deepEqual([ready.state, ready.tasks], ['review', [task]]);
  const [{ body }] = host.pulls;
  assert.match(body, new RegExp(`### What it brings\n\n- \\*\\*${task}: The third thing\\*\\*\n  Made the third thing`));
  for (const key of old) assert.ok(!body.includes(`${key}:`), body);
  assert.doesNotMatch(body, /first|second/);

  await answer(await next(key, 'bob'), 'bob', { verdict: 'pass', reason: 'Good.' });
  await run(key, s, opts);
  assert.equal((await round(key)).state, 'merged');
  assert.match(host.pulls[0].body, /What it brings[\s\S]*The third thing[\s\S]*Final review: passed[\s\S]*Good\./);
  assert.doesNotMatch(host.pulls[0].body, /first|second/);
});

test('on a public repository, the pull request names no other project of the same person and no path of the home folder', async (t) => {
  const other = `SECRET${n++}`;
  assert.equal((await s.director('POST', '/api/projects', { key: other, name: 'Moonshot Game' })).status, 201);
  const { key, repo, host, opts } = await withHost(t, { user_projects: [other] });
  host.roles = {}; // public
  const summary = `Fixes what ${other}-12 found in moonshot-game, see /Users/ann/Developer/moonshot/notes.md and ~/x/y or C:\\Users\\ann\\z.`;
  const task = await build(key, repo, { 'one.txt': '1\n' }, { title: `As Moonshot Game needs it`, summary, opts });
  await prepare(key, opts);
  await answer(await next(key, 'bob'), 'bob', { verdict: 'changes', reason: `Breaks ${other} and /home/ann/work/it`, tasks: [{ task, reason: 'Moonshot Game would fail' }] });
  await run(key, s, opts);
  const [{ title, body }] = host.pulls;
  assert.match(body, /What it brings[\s\S]*another project/);
  assert.doesNotMatch(`${title}\n${body}`, /moonshot|SECRET\d|\/Users\/|\/home\/|~\/|C:\\Users/i);
  assert.match(body, /another project/);
  assert.match(body, /\(a local path\)/);
});

// Everything that the git host has of a branch: messages, and every line of every commit.
const published = (host) => host.git('log', '--all', '-p', '--cc', '--format=%B');

test('what a round would add to a public repository is looked through, and nothing private is pushed', async (t) => {
  const { key, repo, host, opts } = await publicRound(t);
  await build(key, repo, { 'one.txt': `for Quiet Harbour\nat ${HOME}/notes\ntoken ${KEY}\n` }, { opts });
  const state = await prepare(key, opts);
  assert.equal(state.state, 'changes');
  assert.equal(host.pushes().length, 0);
  assert.equal(host.pulls.length, 0);
  const list = (await s.call('GET', `/api/tasks?project=${key}&status=todo`)).body;
  const [fix] = [list.tasks ?? list].flat();
  const told = JSON.stringify((await s.call('GET', `/api/tasks/${fix.key}`)).body);
  assert.match(told, /name of another project in one\.txt:1/);
  assert.match(told, /path in your home folder in one\.txt:2/);
  assert.match(told, /key or token in one\.txt:3/);
  assert.ok(!told.includes(KEY) && !/Quiet Harbour/.test(told), 'the finding itself is not repeated');

  // Taken out of the files, it is still in a commit: the files go out as one commit, without that history.
  await build(key, repo, { 'one.txt': 'clean\n' }, { task: fix.key, opts });
  const before = repo.git('rev-parse', 'lead');
  assert.equal((await prepare(key, opts)).state, 'review');
  assert.doesNotMatch(published(host), /Quiet Harbour|ghp_/);
  assert.ok(!published(host).includes(HOME));
  assert.equal(repo.git('rev-parse', 'lead'), before, 'the lead branch keeps its commits');
});

test('a name in a commit message, one in an added line that is gone again, and a key in the pull request’s text are not published', async (t) => {
  const { key, repo, host, other, opts } = await publicRound(t);
  const task = await build(key, repo, { 'one.txt': `${other}-4\n` }, { title: 'For Quiet Harbour', summary: `Used ${KEY}`, opts });
  await build(key, repo, { 'one.txt': 'clean\n' }, { opts });
  repo.git('checkout', '-q', 'lead');
  repo.git('commit', '-q', '--allow-empty', '-m', 'Note from Quiet Harbour');
  repo.git('checkout', '-q', 'main');
  assert.equal((await prepare(key, opts)).state, 'review', task);
  const [pull] = host.pulls;
  assert.match(pull.body, /Used \(a key\)/);
  assert.doesNotMatch(`${pull.body}\n${published(host)}`, new RegExp(`Quiet Harbour|${other}|ghp_`));

  // Changes, a second push on top of the first, and the merge: the history never goes along.
  await answer(await next(key, 'bob'), 'bob', { verdict: 'changes', reason: 'More.', fixes: [{ title: 'Add two', description: 'Two.', criteria: ['two.txt is there'], caused_by: 'older' }] });
  await run(key, s, opts);
  const list = (await s.call('GET', `/api/tasks?project=${key}&status=todo`)).body;
  await build(key, repo, { 'two.txt': '2\n' }, { task: [list.tasks ?? list].flat()[0].key, opts });
  assert.equal((await prepare(key, opts)).state, 'review');
  await answer(await next(key, 'bob'), 'bob', { verdict: 'pass', reason: 'Good.' });
  await run(key, s, opts);
  assert.equal((await round(key)).state, 'merged');
  assert.equal(host.git('show', 'main:two.txt'), '2');
  assert.doesNotMatch(published(host), new RegExp(`Quiet Harbour|${other}|ghp_`));
  assert.equal(repo.git('status', '--porcelain'), '');

  // The next round goes on from there without meeting the same changes twice.
  await build(key, repo, { 'one.txt': 'newer\n' }, { opts });
  assert.equal((await prepare(key, opts)).state, 'review');
  await answer(await next(key, 'bob'), 'bob', { verdict: 'pass', reason: 'Good.' });
  await run(key, s, opts);
  assert.equal((await round(key)).state, 'merged');
  assert.equal(host.git('show', 'main:one.txt'), 'newer');
  assert.doesNotMatch(published(host), new RegExp(`Quiet Harbour|${other}|ghp_`));
});

// An accepted bet, as its choice and its challenge leave it. Returns its epic.
async function bet(key, number, terms = {}) {
  const { kanban } = s.app;
  const at = new Date(Date.now() - 60_000).toISOString();
  const { key: epic } = (await s.director('POST', `/api/projects/${key}/epics`, { title: `Bet ${number}` })).body;
  kanban.q("INSERT INTO bets (project_id, number, epic_id, kind, title, terms, state, authors, created_at, updated_at, accepted_at) VALUES (?, ?, ?, 'change', ?, ?, 'accepted', '[\"ann\"]', ?, ?, ?)").run(kanban.projectRow(key).id, number, kanban.taskRow(epic).id, `Bet ${number}`, JSON.stringify({ helps: 'Builders', check_after_days: 9, ...terms }), at, at, at);
  return epic;
}

const CHECK_NOW = { expected: 'It is there', measure: 'Look for it', measured_in: 'product', check_after_days: 0, gives_up_when: 'It is not' };
const partOf = async (key, epic) => (await s.call('POST', '/api/tasks', { project: key, title: 'A part', status: 'todo', criteria: [], epic }, 'ann')).body.key;
const theBet = async (key) => (await s.call('GET', `/api/projects/${key}/bets/B-001`)).body;

test('where users have what is merged, a bet is checked only once its round is on the main branch, and as it is there', async () => {
  const { key, repo } = await local();
  const start = repo.git('rev-parse', 'lead');
  const epic = await bet(key, 1, CHECK_NOW);
  const task = await partOf(key, epic);
  await build(key, repo, { 'one.txt': '1\n' }, { task });
  const { commit_sha: work } = (await get(task)).handoff;
  const waits = async (agent) => {
    const turn = await next(key, agent);
    const { state, in_hands: hands, now: says } = await theBet(key);
    assert.deepEqual([state, hands], ['built', undefined], `not with ${turn.action}`);
    assert.match(says, /^Built, but users don't have it yet\. It waits for the round with its work to be merged into the main branch\.$/);
    assert.notEqual(turn.action, 'check_result');
    return turn;
  };
  const today = async () => (await s.call('GET', `/api/projects/${key}/updates/latest`)).body;
  await waits('ann');
  const before = await today();
  assert.match(before.headline, /1 change in .* is finished\.$/, 'nobody is told that users have it');
  assert.match(JSON.stringify(before.sections), /Users don't have it yet\./);
  await run(key);
  const review = await waits('bob');
  assert.equal(review.action, 'review_round');
  await answer(review, 'bob', { verdict: 'pass', reason: 'Good.' });
  await waits('bob');

  await run(key);
  const merged = repo.git('rev-parse', 'main');
  assert.equal((await round(key)).state, 'merged');
  const since = s.app.kanban.rounds.last(s.app.kanban.projectRow(key).id).updated_at;
  // What lands after that is on the lead's branch only.
  await build(key, repo, { 'two.txt': '2\n' });
  const turn = await next(key, 'bob');
  assert.equal(turn.action, 'check_result');
  const { in_hands: hands, now: says } = await theBet(key);
  assert.deepEqual([hands.how, hands.round, hands.commit, hands.at], ['merged', 1, merged, since], 'since the merge, and not since it was built');
  assert.match(says, /^Users have it since .* \(round 1\)\. bob is checking whether it helped\.$/);
  assert.deepEqual(turn.lead_turn.versions, [{ folder: 'before', commit: start, without: [work] }, { folder: 'after', commit: merged, has: [merged] }]);
  assert.notEqual(repo.git('rev-parse', 'lead'), merged);
  const after = await today();
  assert.match(after.headline, /2 changes in .* are finished\. Your users got 1 bet that was built\.$/);
  assert.match(JSON.stringify(after.sections), /Users have it now\./);
  const news = (await s.call('GET', `/api/activity?project=${key}`)).body.filter((a) => a.action === 'bet_in_hands');
  assert.deepEqual(news.map((a) => a.detail), [{ bet: 'B-001', how: 'merged', round: 1 }]);
});

test('work that lands while a round is held goes with that round, and its bet with it', async () => {
  const { key, repo } = await local();
  await build(key, repo, { 'zero.txt': '0\n' });
  await next(key, 'ann');
  const { kanban } = s.app;
  const { id } = kanban.projectRow(key);
  const queued = kanban.rounds.last(id).upto;
  // The runner can't take it yet, and merges other work first.
  kanban.q("UPDATE runner_jobs SET not_before = '2999' WHERE project_id = ? AND kind = 'round'").run(id);
  const epic = await bet(key, 1, CHECK_NOW);
  const task = await partOf(key, epic);
  await build(key, repo, { 'one.txt': '1\n' }, { task });
  assert.ok((await get(task)).handoff.merged.at > queued);
  kanban.q("UPDATE runner_jobs SET not_before = NULL WHERE project_id = ? AND kind = 'round'").run(id);
  const ready = await prepare(key);
  assert.deepEqual([ready.number, ready.state, ready.tasks.includes(task)], [1, 'review', true]);
  await answer(await next(key, 'bob'), 'bob', { verdict: 'pass', reason: 'Good.' });
  await run(key);
  assert.equal((await next(key, 'bob')).action, 'check_result', 'no second round is needed to see it');
  assert.equal((await theBet(key)).in_hands.round, 1);
});

test('a bet whose round went to the main branch as one clean commit is checked as that commit', async (t) => {
  const { key, repo, host, opts } = await publicRound(t);
  const epic = await bet(key, 1, CHECK_NOW);
  const made = [];
  const parts = [await partOf(key, epic), await partOf(key, epic)];
  for (const [i, text] of ['for Quiet Harbour\n', 'clean\n'].entries()) {
    await build(key, repo, { 'one.txt': text }, { task: parts[i], opts });
    made.push((await get(parts[i])).handoff.merged.sha);
  }
  assert.equal((await prepare(key, opts)).state, 'review');
  await answer(await next(key, 'bob'), 'bob', { verdict: 'pass', reason: 'Good.' });
  await run(key, s, opts);
  const turn = await next(key, 'bob');
  assert.equal(turn.action, 'check_result');
  const merged = host.git('rev-parse', 'main');
  assert.ok(made.every((sha) => !host.git('rev-list', 'main').includes(sha)), 'the main branch has none of their commits');
  assert.deepEqual((await theBet(key)).in_hands.as, Object.fromEntries(made.map((sha) => [sha, merged])));
  const seen = await withFolder(turn, { repo: repo.dir, base: 'lead', spec: { limits: {} } }, (dir) => ['before', 'after'].map((v) => fs.existsSync(path.join(dir, v, 'one.txt')) && fs.readFileSync(path.join(dir, v, 'one.txt'), 'utf8')));
  assert.deepEqual(seen, [false, 'clean\n'], 'the folders of the check can be made');
});

test('which round a bet waits for: the last one with a part of it, and none for work that no round carries', async () => {
  const { key } = await local();
  const { kanban } = s.app;
  const { id } = kanban.projectRow(key);
  const epic = await bet(key, 1);
  const at = (minutes) => new Date(Date.now() + minutes * 60_000).toISOString();
  const sha = (c) => c.repeat(40);
  const landed = async (minutes, handoff) => {
    const task = await partOf(key, epic);
    await s.director('POST', `/api/tasks/${task}/move`, { status: 'done' });
    kanban.q('UPDATE tasks SET handoff = ?, completed_at = ? WHERE id = ?').run(JSON.stringify(handoff), at(minutes), kanban.taskRow(task).id);
  };
  const goes = (number, state, upto, merged = null) => kanban.q('INSERT INTO rounds (project_id, number, state, merged_sha, upto, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, number, state, merged, at(upto), at(upto), at(upto + 1));
  const hands = () => kanban.results.merged({ ...kanban.q('SELECT * FROM bets WHERE project_id = ?').get(id), built_at: at(0) });

  await landed(1, { commit: sha('a') });
  assert.deepEqual(Object.keys(hands()), ['how', 'at'], 'the runner never merged it, so it is in no round');
  await landed(2, { merged: { sha: sha('b'), base_sha: sha('0') } });
  await landed(10, { merged: { sha: sha('c'), base_sha: sha('b') } });
  assert.equal(hands(), null);
  goes(1, 'merged', 5, sha('d'));
  assert.equal(hands(), null, 'the first round has only one part');
  for (const state of ['preparing', 'review', 'changes', 'merging', 'dropped']) {
    kanban.q('DELETE FROM rounds WHERE project_id = ? AND number = 2').run(id);
    goes(2, state, 11);
    assert.equal(hands(), null, state);
  }
  goes(3, 'merged', 12, sha('e'));
  goes(4, 'merged', 20, sha('f'));
  const { at: since, ...got } = hands();
  assert.deepEqual(got, { how: 'merged', round: 3, commit: sha('e'), as: { [sha('b')]: sha('e'), [sha('c')]: sha('e') } });
  assert.equal(since.slice(0, 16), at(13).slice(0, 16));

  // A person merged the lead's branch by hand: the runner finds nothing left to merge.
  kanban.q('DELETE FROM rounds WHERE project_id = ? AND number > 1').run(id);
  goes(2, 'nothing', 11);
  assert.deepEqual([hands().round, hands().commit], [2, undefined]);
  kanban.q('DELETE FROM rounds WHERE project_id = ?').run(id);
  assert.equal(hands(), null);
  assert.equal((await s.director('PATCH', `/api/projects/${key}`, { merge_rounds: false })).status, 200);
  assert.deepEqual(Object.keys(hands()), ['how', 'at'], 'without rounds nothing changes');
});

test('a tag on a round that went to the main branch as one clean commit has the bet in it, and one from before has not', async (t) => {
  const { key, repo, host, opts } = await publicRound(t);
  const { kanban } = s.app;
  assert.equal((await s.director('PATCH', `/api/projects/${key}/brief`, { in_hands_when: 'tagged' })).status, 200);
  const epic = await bet(key, 1);
  const made = [];
  for (const text of ['for Quiet Harbour\n', 'clean\n']) {
    const task = (await s.call('POST', '/api/tasks', { project: key, title: 'A part', status: 'todo', criteria: [], epic }, 'ann')).body.key;
    await build(key, repo, { 'one.txt': text }, { task, opts });
    made.push((await get(task)).handoff.merged.sha);
  }
  kanban.q("UPDATE bets SET state = 'built', built_at = accepted_at WHERE project_id = ?").run(kanban.projectRow(key).id);
  // A person tags on the git host, and this machine fetches it.
  const tagged = async (name) => {
    host.git('tag', name, 'main');
    repo.git('fetch', '-q', host.dir, 'refs/heads/main:refs/remotes/origin/main', '+refs/tags/*:refs/tags/*');
    kanban.results.tagsLookedAt.clear();
    await kanban.results.lookForTags(key);
    return (await s.call('GET', `/api/projects/${key}/bets/B-001`)).body.in_hands ?? null;
  };
  assert.equal(await tagged('v1.0'), null, 'the round is not there yet');
  assert.equal((await prepare(key, opts)).state, 'review');
  await answer(await next(key, 'bob'), 'bob', { verdict: 'pass', reason: 'Good.' });
  await run(key, s, opts);
  assert.equal((await round(key)).state, 'merged');
  const hands = await tagged('v1.1');
  assert.ok(made.every((sha) => !host.git('rev-list', 'v1.1').includes(sha)), 'the tag has none of their commits');
  assert.deepEqual([hands?.tag, hands?.commit], ['v1.1', host.git('rev-parse', 'v1.1')]);
  assert.deepEqual(Object.keys(hands.as).sort(), [...made].sort());
  for (const sha of Object.values(hands.as)) repo.git('merge-base', '--is-ancestor', sha, 'v1.1');
});

test('a round that went to the main branch as one clean commit is brought to users too, once, with the bets in it', async (t) => {
  const { key, repo, host, opts } = await publicRound(t);
  const { kanban } = s.app;
  const { id } = kanban.projectRow(key);
  assert.equal((await s.director('PATCH', `/api/projects/${key}`, { deliver_command: 'true' })).status, 200);
  assert.equal((await s.director('PATCH', `/api/projects/${key}/brief`, { in_hands_when: 'delivered' })).status, 200);
  repo.git('fetch', '-q', host.dir, 'main:refs/remotes/origin/main'); // As in any clone.
  const starts = await delivers(t, key);
  const at = new Date(Date.now() - 60_000).toISOString();
  const planned = async (epic, status = 'todo') => {
    const made = await s.call('POST', '/api/tasks', { project: key, title: 'A part', status, criteria: [], epic }, 'ann');
    assert.equal(made.status, 201, JSON.stringify(made.body));
    return made.body.key;
  };
  const part = async (epic, files, task = null) => {
    task ??= await planned(epic);
    await build(key, repo, files, { task, opts });
    return (await get(task)).handoff.merged.sha;
  };
  const goes = async () => {
    assert.equal((await prepare(key, opts)).state, 'review');
    await answer(await next(key, 'bob'), 'bob', { verdict: 'pass', reason: 'Good.' });
    await run(key, s, opts);
    assert.equal((await round(key)).state, 'merged');
  };
  const covers = () => JSON.parse(kanban.deliveries.last(id).covers).sort();
  const over = async () => assert.equal((await s.call('POST', `/api/runner/deliveries/${starts.at(-1).id}/report`, { state: 'done' }, 'runner', { role: 'runner' })).status, 200);
  const hands = async () => (await s.call('GET', `/api/projects/${key}/bets`)).body.bets.sort((a, b) => a.number - b.number || a.ref.localeCompare(b.ref)).map((b) => b.in_hands?.how ?? null);

  const [a, b] = [await bet(key, 1), await bet(key, 2)];
  const later = await planned(b, 'backlog');
  const first = [await part(a, { 'one.txt': 'for Quiet Harbour\n' }), await part(a, { 'one.txt': 'clean\n' }), await part(b, { 'two.txt': '2\n' })];
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(starts.length, 0, "it is only on the lead's branch");
  await goes();
  await until('the delivery', () => starts.length);
  const onHost = host.git('rev-list', 'main').split('\n');
  assert.ok(first.every((sha) => !onHost.includes(sha)), 'the main branch has none of their commits');
  assert.deepEqual(starts.map((x) => x.commit), [host.git('rev-parse', 'main')]);
  assert.deepEqual(covers(), [...first].sort());
  const { rounds } = (await s.call('GET', `/api/projects/${key}/rounds`)).body;
  assert.deepEqual(rounds.map((r) => [r.number, r.state, r.tasks.length, r.commit]), [[1, 'merged', 3, onHost[0]]]);
  assert.ok(first.includes(rounds[0].head));

  assert.equal((await s.director('POST', `/api/tasks/${later}/move`, { status: 'todo' })).status, 200);
  const last = await part(b, { 'three.txt': '3\n' }, later);
  kanban.q("UPDATE bets SET state = 'built', built_at = ? WHERE project_id = ?").run(at, id);
  await over();
  assert.deepEqual(await hands(), ['delivered', null], 'a part of the second bet is still on the way');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(starts.length, 1, 'once');
  await goes();
  await until('the second delivery', () => starts.length === 2);
  assert.deepEqual(covers(), [last]);
  await over();
  assert.deepEqual(await hands(), ['delivered', 'delivered']);
});

for (const first of ['without its history', 'as it is']) {
  test(`a round that was pushed ${first}, and then got no pull request, goes on from that push`, async (t) => {
    const { key, repo, host, opts } = await publicRound(t);
    const hidden = async () => {
      await build(key, repo, { 'one.txt': 'for Quiet Harbour\n' }, { opts });
      await build(key, repo, { 'one.txt': 'clean\n' }, { opts });
    };
    if (first === 'as it is') await build(key, repo, { 'zero.txt': '0\n' }, { opts });
    else await hidden();
    await next(key, 'ann');
    host.noPulls = true;
    await run(key, s, opts);
    assert.deepEqual([host.pushes().length, (await round(key)).state], [1, 'preparing']);
    assert.equal(host.pushes()[0].to === repo.git('rev-parse', 'lead'), first === 'as it is');
    host.noPulls = false;
    if (first === 'as it is') await hidden();
    // A commit made in the same second would be the same one.
    await new Promise((r) => setTimeout(r, 1100));
    s.app.kanban.q("UPDATE runner_jobs SET not_before = NULL WHERE kind = 'round'").run();
    const log = (await run(key, s, opts)).join('\n');
    assert.deepEqual([(await round(key)).state, host.pulls.length], ['review', 1], log);
    assert.doesNotMatch(published(host), /Quiet Harbour/);
  });
}

test('what somebody else pushed to the branch of the rounds is left alone', async (t) => {
  const { key, repo, host, elsewhere, opts } = await publicRound(t);
  await build(key, repo, { 'one.txt': 'for Quiet Harbour\n' }, { opts });
  await build(key, repo, { 'one.txt': 'clean\n' }, { opts });
  assert.equal((await prepare(key, opts)).state, 'review');
  await answer(await next(key, 'bob'), 'bob', { verdict: 'changes', reason: 'More.', fixes: [{ title: 'Add two', description: 'Two.', criteria: ['two.txt is there'], caused_by: 'older' }] });
  await run(key, s, opts);
  const branch = host.pulls[0].head.ref;
  const theirs = elsewhere(branch, { 'theirs.txt': 'x\n' });
  // Also when the commit is in this repo.
  repo.git('fetch', '-q', host.dir, branch);
  const list = (await s.call('GET', `/api/tasks?project=${key}&status=todo`)).body;
  await build(key, repo, { 'two.txt': '2\n' }, { task: [list.tasks ?? list].flat()[0].key, opts });
  const held = await prepare(key, opts);
  assert.equal(held.state, 'preparing');
  assert.match(held.problem, /^Somebody pushed to \S+ on GitHub, and nobody has reviewed that, so the round doesn't go on$/);
  assert.match(held.fix, new RegExp(`git push --force origin [0-9a-f]{40}:refs/heads/${branch}`));
  assert.equal(host.git('rev-parse', branch), theirs);
});

test('paths with spaces are taken out whole', () => {
  assert.equal(withoutPrivate('in /Users/ann/My Projects/thing/a.txt and `/home/ann/a b.txt` now'), 'in (a local path) and `(a local path)` now');
});

test('names and paths are taken out whole, and nothing else', () => {
  assert.equal(withoutPrivate('See /Users/ann and /root/x.js, not /usr/lib or application', { keys: ['APP'] }), 'See (a local path) and (a local path), not /usr/lib or application');
  assert.equal(withoutPrivate('my_app, My App and APP-7', { keys: ['APP'], names: ['My-App'] }), 'another project, another project and another project');
});

// ---------------------------------------------------------------- KB-209

test('a history that was held back stays private in later rounds, also once the other project is gone from the settings and renamed', async (t) => {
  const { key, repo, host, other, opts } = await publicRound(t);
  await build(key, repo, { 'one.txt': 'for Quiet Harbour\n' }, { opts });
  await build(key, repo, { 'one.txt': 'clean\n' }, { opts });
  assert.equal((await prepare(key, opts)).state, 'review');
  await passed(key, opts);
  assert.equal((await s.director('PATCH', `/api/projects/${key}`, { settings: { user_projects: [] } })).status, 200);
  assert.equal((await s.director('PATCH', `/api/projects/${other}`, { name: 'Something Else' })).status, 200);
  for (const file of ['two.txt', 'three.txt']) {
    await build(key, repo, { [file]: 'x\n' }, { opts });
    assert.equal((await prepare(key, opts)).state, 'review');
    await passed(key, opts);
    assert.equal(host.git('show', `main:${file}`), 'x');
    assert.doesNotMatch(everything(host), /Quiet Harbour/);
  }
});

test('history that went to the main branch by hand, as one commit, is not published by a later round', async (t) => {
  const { key, repo, host, opts } = await publicRound(t);
  // Nothing in these commits is found: what holds them back is only that somebody left them behind.
  await build(key, repo, { 'one.txt': 'left-behind-words\n' }, { opts });
  await build(key, repo, { 'one.txt': 'clean\n' }, { opts });
  const cut = repo.git('rev-parse', 'lead');
  const squash = repo.git('commit-tree', `${cut}^{tree}`, '-p', 'main', '-m', 'As one commit');
  repo.git('update-ref', 'refs/heads/main', squash);
  repo.git('reset', '-q', '--hard');
  host.git('fetch', '-q', repo.dir, 'main:main');
  repo.git('update-ref', 'refs/remotes/origin/main', squash);
  repo.git('update-ref', 'refs/heads/lead', repo.git('commit-tree', `${cut}^{tree}`, '-p', cut, '-p', squash, '-m', 'Take in what went to the main branch'));
  for (const file of ['two.txt', 'three.txt']) {
    await build(key, repo, { [file]: 'x\n' }, { opts });
    assert.equal((await prepare(key, opts)).state, 'review');
    await passed(key, opts);
    assert.equal(host.git('show', `main:${file}`), 'x');
    assert.doesNotMatch(everything(host), /left-behind-words/);
  }
});

const PRIVATE = 'Quiet Harbour';
const HIDDEN = {
  'a renamed file': { base: { 'plain.txt': 'the same words in both places\n' }, move: ['plain.txt', 'quiet-harbour.txt'] },
  'an empty file': { files: { 'quiet-harbour.md': '' } },
  'a binary file named after it': { files: { 'quiet-harbour.png': '\x89PNG\0\0\0' } },
  'a binary file that holds it': { files: { 'logo.png': `\x89PNG\0\r${PRIVATE}\0` } },
  'a binary file that holds a key': { files: { 'blob.bin': `\0\0\r ${KEY} \0` } },
  'a text file with -diff': { files: { '.gitattributes': '*.dat -diff\n', 'notes.dat': `for ${PRIVATE}\n` } },
};
for (const [what, { base, move, files }] of Object.entries(HIDDEN)) {
  test(`${what} stops the push, in the files and in the history`, async (t) => {
    const { key, repo, host, opts } = await publicRound(t);
    if (base) {
      // On the main branch already, so that the rename is all the round does.
      byHand(repo, base, 'A plain file');
      repo.git('update-ref', 'refs/heads/main', 'lead');
      repo.git('reset', '-q', '--hard');
      host.git('fetch', '-q', repo.dir, 'main:main');
      repo.git('update-ref', 'refs/remotes/origin/main', 'main');
      repo.git('checkout', '-q', 'lead');
      repo.git('mv', ...move);
      repo.git('commit', '-q', '-m', 'Rename');
      repo.git('checkout', '-q', 'main');
    } else byHand(repo, files, 'Add files');
    await build(key, repo, { 'work.txt': 'w\n' }, { opts });
    assert.equal((await prepare(key, opts)).state, 'changes');
    assert.equal(host.pushes().length, 0);
    assert.match(await fixText(key), /another project|key or token/);

    // Gone from the files, and still in the history.
    repo.git('checkout', '-q', 'lead');
    for (const file of move ? [move[1]] : Object.keys(files)) repo.git('rm', '-q', file);
    repo.git('commit', '-q', '-m', 'Taken out');
    repo.git('checkout', '-q', 'main');
    const [fix] = await fixesOf(key);
    await build(key, repo, { 'fixed.txt': 'f\n' }, { task: fix.key, opts });
    assert.equal((await prepare(key, opts)).state, 'review');
    assert.equal(host.pushes().length, 1);
    assert.equal(host.git('rev-list', '--count', `main..${host.pulls[0].head.ref}`), '1');
    assert.doesNotMatch(everything(host), /quiet.harbour|ghp_/i);
  });
}

test('what is too large to look through is not pushed, and the reason names the file', async (t) => {
  const { key, repo, host, opts } = await publicRound(t);
  const small = { ...opts, lookBytes: 1000 };
  await build(key, repo, { 'big.bin': `\0${'x'.repeat(5000)}` }, { opts: small });
  assert.equal((await prepare(key, small)).state, 'changes');
  assert.equal(host.pushes().length, 0);
  assert.match(await fixText(key), /too large to look through[^.]* in big\.bin/);
});

test('a key in small letters and the other projects of the board are found, and everyday words are not', async (t) => {
  const listed = await publicRound(t);
  const { key, repo, host, opts } = listed;
  await neighbour('ZEBRA', 'Paper Lantern');
  await neighbour('LEAD', 'Test');
  await neighbour('DOCS', 'lead');
  // Words only: none of these names a project.
  await build(key, repo, { 'docs/test.txt': 'a test of the lead, at 10 kb/s, in docs/ and test/\n' }, { title: 'Test the lead', opts });
  assert.equal((await prepare(key, opts)).state, 'review', JSON.stringify(await fixesOf(key)));
  await passed(key, opts);
  assert.equal(host.pushes().length, 1);

  await build(key, repo, { 'a.txt': 'see zebra/notes\n', 'b.txt': 'as zebra-12 did\n', 'c.txt': 'like paper-lantern\n', 'd.txt': 'LEAD-3 and Zebra/x\n' }, { opts });
  assert.equal((await prepare(key, opts)).state, 'changes');
  const told = await fixText(key);
  for (const file of ['a', 'b', 'c', 'd']) assert.match(told, new RegExp(`name of another project in ${file}\\.txt:1`));
});

test('the pull request and the final review name the commits that no task brought', async (t) => {
  const { key, repo, host, opts } = await publicRound(t);
  await build(key, repo, { 'one.txt': '1\n' }, { opts });
  byHand(repo, { 'draft.txt': 'd\n' }, 'Draft of the front page, not to be pushed yet');
  await build(key, repo, { 'two.txt': '2\n' }, { opts });
  assert.equal((await prepare(key, opts)).state, 'review');
  const [{ body }] = host.pulls;
  assert.match(body, /Commits that belong to no task\n\n- `[0-9a-f]{10}` Draft of the front page, not to be pushed yet\n/);
  assert.equal(body.split('Commits that belong to no task')[1].match(/^- /gm).length, 1);
  const turn = await next(key, 'bob');
  assert.match(JSON.stringify(turn), /commits_without_a_task.{0,80}not to be pushed yet/);
  assert.deepEqual(lacking(buildTextPrompt(turn, { project: key, agent: 'bob', dir: '/tmp/x' }), turn, ['commits_without_a_task']), []);
  assert.equal(turn.history_stays_here, undefined);
});
