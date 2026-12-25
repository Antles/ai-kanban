// The lesson that the board writes by itself when the runner keeps failing the same check: "Run `npm test` ... before you submit". Where a
// runner checks the work, agents are told to run only the tests for their change, so there it is neither written nor shown. Elsewhere only
// failures that come from the work count towards it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildTextPrompt } from '../scripts/text-protocol.js';
import { runnerClient } from '../scripts/runner.js';
import { startServer } from './helpers.js';
import { runnerKit, workDir } from './runner-helpers.js';

let s;
const { project, run, get, work, review } = runnerKit(() => s);
before(async () => {
  s = await startServer();
});
after(async () => {
  await s.close();
  fs.rmSync(workDir, { recursive: true, force: true });
});

const check = (name, command) => ({ name, command, required: true });
const ruleFor = (name, command) => `Run \`${command}\` (${name}) on a clean checkout of your commit before you submit; the runner keeps rejecting work that fails it.`;
const lessons = async (key) => (await s.call('GET', `/api/projects/${key}/lessons`)).body.map((l) => ({ text: l.text, status: l.status, sightings: l.sightings, shown: l.shown }));
const seen = async (key) => (await lessons(key)).map((l) => [l.text, l.sightings]);
const newTask = async (key) => (await s.rpc('create_task', { project: key, title: 'More work', status: 'todo' })).key;
const told = async (key) => ((await s.rpc('claim_task', { task: await newTask(key) }, 'zoe')).lessons ?? []).map((l) => l.text);
// Merges only: what agents hand in isn't checked first, so nothing tells them that a runner does it.
const MERGES = { verification: false, merge_queue: true };
// Hands work in, accepts it, and has the runner try to merge it.
async function land(repo, key, files) {
  const made = await work(repo, key, files);
  assert.equal((await review(made.key, 'accept')).status, 200);
  await run(key);
  return get(made.key);
}
// A runner that says that "test" failed, and more about it.
async function failing(key, settings = {}) {
  const repo = await project(key, { checks: [check('test', 'npm test')], ...settings });
  const client = runnerClient({ url: s.base, projects: [key], name: `r-${key}` });
  let n = 0;
  return async (more = {}, result = {}) => {
    const { key: task } = await work(repo, key, { [`${++n}.txt`]: 'x\n' });
    if (settings.merge_queue) assert.equal((await review(task, 'accept')).status, 200);
    const job = await client.claim(0);
    await client.finish(job.id, { status: 'failed', lease: job.lease, checks: [{ name: 'test', passed: false, exit_code: 1, duration_ms: 5, output_tail: 'no', ...more }], ...result });
    assert.equal((await get(task)).status, 'todo', 'the work itself goes back in any case');
    return job;
  };
}

test('where the runner checks the work, a check that keeps failing writes no lesson', async () => {
  const fail = await failing('CHECKED');
  for (let i = 0; i < 4; i++) assert.equal((await fail()).kind, 'verify');
  assert.deepEqual(await lessons('CHECKED'), []);
  assert.deepEqual(await told('CHECKED'), []);
});

test('where the runner only merges, the third task on which a check fails still makes the lesson', async () => {
  const fail = await failing('MERGES', MERGES);
  const rule = ruleFor('test', 'npm test');
  for (let i = 1; i <= 3; i++) {
    assert.deepEqual(await told('MERGES'), []);
    assert.equal((await fail()).kind, 'merge');
    assert.deepEqual(await seen('MERGES'), [[rule, i]]);
  }
  assert.equal((await lessons('MERGES'))[0].status, 'active');
  assert.deepEqual(await told('MERGES'), [rule]);
});

test('a check that passed when it was run again is no sighting', async () => {
  const fail = await failing('AGAIN', MERGES);
  const rerun = (passed) => ({ rerun: { passed, exit_code: passed ? 0 : 1, duration_ms: 5 } });
  const count = async () => (await seen('AGAIN')).map(([, n]) => n);
  await fail(rerun(true));
  assert.deepEqual(await count(), []);
  await fail(rerun(false));
  assert.deepEqual(await count(), [1]);
  await fail(rerun(true));
  assert.deepEqual(await count(), [1]);
});

test('a check that failed only beside other checks is no sighting, and one that failed alone after that is', async () => {
  const fail = await failing('BESIDE', { ...MERGES, checks: [check('test', 'npm test'), check('lint', 'npm run lint')] });
  const before = { beside_others: { passed: false, exit_code: 1, duration_ms: 5 } };
  const lint = (passed, more) => ({ name: 'lint', passed, exit_code: passed ? 0 : 1, duration_ms: 5, output_tail: '', ...more });
  const failed = (more) => ({ name: 'test', passed: false, exit_code: 1, duration_ms: 5, output_tail: 'no', ...more });
  // The work goes back for "test". "lint" only had bad company.
  for (let i = 1; i <= 3; i++) {
    await fail({}, { checks: [failed(), lint(true, before)] });
    assert.deepEqual(await seen('BESIDE'), [[ruleFor('test', 'npm test'), i]]);
  }
  await fail({}, { checks: [failed({ fails_on_base: true }), lint(false, before)] });
  assert.deepEqual(await seen('BESIDE'), [[ruleFor('test', 'npm test'), 3], [ruleFor('lint', 'npm run lint'), 1]]);
  // Both at once: it failed beside others, then alone, and the base branch fails it too.
  await fail({}, { checks: [failed({ fails_on_base: true }), lint(false, { ...before, fails_on_base: true })] });
  assert.deepEqual((await seen('BESIDE')).map(([, n]) => n), [3, 1]);
});

test('a check that fails on the base branch too is no sighting, and one that only the work fails is', async () => {
  const own = 'test ! -e bad.txt';
  const checks = [check('old', 'grep -qx ok ok.txt'), check('own', own)];
  // Broken from the start, so no merge has ever passed there.
  const never = await project('NEVER', { ...MERGES, checks });
  never.commit({ 'ok.txt': 'no\n' }, 'break it');
  assert.equal((await land(never, 'NEVER', { 'a.txt': '1\n' })).status, 'todo', 'nothing waits for a base branch that was never good');
  assert.deepEqual(await seen('NEVER'), []);

  // Broken later on. Work that fails something else too goes back for that.
  const later = await project('LATER', { ...MERGES, checks });
  assert.equal((await land(later, 'LATER', { 'good.txt': 'g\n' })).status, 'done');
  later.commit({ 'ok.txt': 'no\n' }, 'break it');
  assert.equal((await land(later, 'LATER', { 'bad.txt': '1\n' })).status, 'todo');
  assert.deepEqual(await seen('LATER'), [[ruleFor('own', own), 1]]);

  // An older runner only says so when every failed check does.
  const fail = await failing('OLDER', MERGES);
  await fail({}, { base_broken: ['test'] });
  assert.deepEqual(await seen('OLDER'), []);
});

test('a lesson from before reaches no briefing while a runner checks the work, and comes back without one', async () => {
  const old = ruleFor('test', 'npm test');
  const other = 'Run the migration on a copy of a real board before you submit it';
  const start = async (key, settings) => {
    await project(key, { checks: [check('test', 'npm test')], ...settings });
    for (const text of [old, other]) assert.equal((await s.call('POST', `/api/projects/${key}/lessons`, { text }, 'bob')).status, 201);
  };
  await start('OLD');
  assert.deepEqual(await told('OLD'), [old, other], 'no runner yet');

  const connect = (key) => runnerClient({ url: s.base, projects: [key], name: `r-${key}` }).claim(0);
  await connect('OLD');
  assert.deepEqual(await told('OLD'), [other]);
  await newTask('OLD');
  assert.deepEqual((await s.rpc('claim_next_task', { project: 'OLD' }, 'yan')).task.lessons.map((l) => l.text), [other]);
  const next = await newTask('OLD');
  await s.rpc('loop_start', { project: 'OLD', goal: 'Build it', participants: ['ann', 'bob'] }, 'ann');
  const turn = await s.rpc('loop_next_turn', { project: 'OLD', agent: 'ann' });
  assert.deepEqual([turn.task.key, turn.task.lessons.map((l) => l.text)], [next, [other]]);
  const prompt = buildTextPrompt(turn, { project: 'OLD', agent: 'ann' });
  assert.ok(prompt.includes(other) && !prompt.includes('on a clean checkout of your commit'), prompt);
  // A reviewer is told that the checks have passed already.
  await s.rpc('submit_for_review', { task: next, summary: 'done', no_code: true }, 'ann');
  assert.deepEqual((await s.rpc('claim_review', { task: next }, 'bob')).lessons.map((l) => l.text), [other]);
  // Who didn't get it wasn't told, so it isn't counted as a lesson that doesn't help.
  assert.deepEqual((await lessons('OLD')).map((l) => [l.status, l.shown]), [['active', 1], ['active', 4]]);

  s.app.kanban.q("UPDATE runners SET last_seen_at = '2020-01-01T00:00:00.000Z' WHERE name = 'r-OLD'").run();
  assert.deepEqual(await told('OLD'), [old, other]);

  // The runner is there, but nothing that agents hand in goes to it.
  await start('UNCHECKED', { verification: false });
  await connect('UNCHECKED');
  assert.deepEqual(await told('UNCHECKED'), [old, other]);
});

// A project whose runner checks the work, with the lesson that the board wrote about `npm test` before that.
async function held(key, settings = {}) {
  await project(key, { checks: [check('test', 'npm test'), check('lint', 'npm run lint')], ...settings });
  const { kanban } = s.app;
  for (let i = 0; i < 3; i++) {
    const row = kanban.taskRow(await newTask(key));
    kanban.tx(() => kanban.lessons.sawCheckFail(row, 'test'));
  }
  await runnerClient({ url: s.base, projects: [key], name: `r-${key}` }).claim(0);
  const list = async () => (await s.call('GET', `/api/projects/${key}/lessons`)).body;
  assert.deepEqual((await list()).map((l) => [l.text, l.status, l.created_by]), [[ruleFor('test', 'npm test'), 'active', 'runner']]);
  return { list, at: `/api/projects/${key}/lessons` };
}

test('the list says when a lesson is in no briefing because a runner checks the work, and a person who sets it to active puts it there', async () => {
  const { list, at } = await held('SWITCH');
  assert.deepEqual(await told('SWITCH'), []);
  assert.match((await list())[0].not_shown, /^No briefing has it: a runner checks the work .* a person sets it to active\.$/);
  // An agent's word isn't a person's, and the answer says that it changed nothing.
  const agent = await s.call('PATCH', `${at}/L-1`, { status: 'active' }, 'bob');
  assert.deepEqual([agent.status, agent.body.status], [200, 'active']);
  assert.match(agent.body.not_shown, /a runner checks/);
  assert.deepEqual(await told('SWITCH'), []);

  // It is active already.
  const person = await s.director('PATCH', `${at}/L-1`, { status: 'active' });
  assert.deepEqual([person.status, person.body.status, person.body.not_shown], [200, 'active', undefined]);
  assert.deepEqual(await told('SWITCH'), [ruleFor('test', 'npm test')]);
  assert.deepEqual((await list()).map((l) => [l.not_shown, l.shown]), [[undefined, 1]]);

  // Switched off, it is gone as any other.
  await s.director('PATCH', `${at}/L-1`, { status: 'retired' });
  assert.deepEqual([await told('SWITCH'), (await list())[0].not_shown], [[], undefined]);
});

test('without a runner that checks the work, the list says nothing about a lesson that is shown', async () => {
  const { list } = await held('NORUN', { verification: false });
  assert.equal((await list())[0].not_shown, undefined);
  assert.deepEqual(await told('NORUN'), [ruleFor('test', 'npm test')]);
});

test('a lesson that a person wrote is shown where a runner checks the work, also in the words of the board', async () => {
  // The same rule as the board's, in nearly the same words: it is the one that is there.
  const same = await held('SAME');
  const made = await s.director('POST', same.at, { text: 'Run `npm test` (test) before you submit; the runner keeps rejecting work that fails it.' });
  assert.deepEqual([made.status, made.body.id, made.body.status, made.body.not_shown], [201, 'L-1', 'active', undefined]);
  assert.deepEqual(await told('SAME'), [ruleFor('test', 'npm test')]);

  // About another check, it isn't, however alike the two read. An agent's stays out, and says so.
  const other = await held('OTHER');
  const lint = ruleFor('lint', 'npm run lint');
  const byAgent = await s.call('POST', other.at, { text: lint }, 'bob');
  assert.deepEqual([byAgent.body.id, byAgent.body.text], ['L-2', lint]);
  assert.match(byAgent.body.not_shown, /a runner checks/);
  assert.deepEqual(await told('OTHER'), []);
  assert.equal((await s.director('POST', other.at, { text: lint })).body.not_shown, undefined);
  assert.deepEqual(await told('OTHER'), [lint]);

  // Other words for the board's, that still are the board's to look at.
  const words = await held('WORDS');
  const reworded = ruleFor('test', 'npm test -- --bail');
  assert.equal((await s.director('PATCH', `${words.at}/L-1`, { text: reworded })).body.not_shown, undefined);
  assert.deepEqual(await told('WORDS'), [reworded]);

  // Written with a review.
  await held('REVIEW');
  for (const n of [1, 2]) {
    const key = await newTask('REVIEW');
    assert.deepEqual(await told('REVIEW'), [], `review ${n}`);
    await s.rpc('claim_task', { task: key }, 'ann');
    await s.rpc('submit_for_review', { task: key, summary: 'done', no_code: true }, 'ann');
    assert.equal((await s.director('POST', `/api/tasks/${key}/review`, { verdict: 'changes_requested', feedback: 'No', lesson: lint })).status, 200);
  }
  assert.deepEqual(await told('REVIEW'), [lint]);
});
