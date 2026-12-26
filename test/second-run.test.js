// A check that fails on a submitted commit runs a second time on the same commit. That changes nothing for the work, which goes back either
// way: its agent is told how the second run went, and the board records it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runJob, runnerClient } from '../scripts/runner.js';
import { startServer } from './helpers.js';
import { runnerKit, workDir } from './runner-helpers.js';

let s;
const { project, run, get, comments, work, commitOn, review } = runnerKit(() => s);
before(async () => {
  s = await startServer();
});
after(async () => {
  await s.close();
  fs.rmSync(workDir, { recursive: true, force: true });
});

// A folder outside every checkout, in which the commands leave notes.
const notes = () => {
  const dir = fs.mkdtempSync(path.join(workDir, 'notes-'));
  const read = (name) => (fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), 'utf8').split('\n').filter(Boolean) : []);
  // Writes down the checkout it runs in: "verify", "merge" or "base", and its number.
  return { dir, read, ran: (name) => `basename "$PWD" >> '${dir}/${name}'`, kinds: (name) => read(name).map((folder) => folder.split('-')[0]) };
};
const check = (name, command) => ({ name, command, required: true });
const eventsOf = async (key, action) => {
  const { body } = await s.call('GET', `/api/activity?project=${key.split('-')[0]}`);
  return (body.activity ?? body).filter((a) => a.task === key && a.action === action).map((a) => a.detail);
};
const jobsOf = (key) => s.app.kanban.q('SELECT * FROM runner_jobs WHERE task_id = ? ORDER BY id').all(s.app.kanban.taskRow(key).id);
const until = async (found) => {
  for (let i = 0; i < 400; i++) {
    if (found()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('it never came');
};

test('a check that fails and then passes on the same commit still sends the work back, and the agent reads both', async () => {
  const { dir, ran, kinds } = notes();
  const repo = await project('ONCE', { checks: [check('test', `${ran('test')}; test -f '${dir}/ran' || { touch '${dir}/ran'; echo first time; exit 7; }`)] });
  const { key, commit } = await work(repo, 'ONCE', { 'b.txt': 'b\n' });
  await run('ONCE');
  const back = await get(key);
  assert.deepEqual([back.status, back.assignee, back.verification.state], ['todo', 'ann', 'failed']);
  assert.equal(back.handoff.proof, undefined);
  assert.equal(back.handoff.checks.some((c) => c.verified), false);
  const said = await comments(key);
  assert.ok(said.includes(`\`test\` failed on \`${commit.slice(0, 10)}\`, then passed when it was run again on the same commit. That can be chance, but the product can still be at fault, for example when two things race:\n\n\`\`\`\nfirst time`), said);
  assert.match(said, /reported "test" as passed/);

  const [event] = await eventsOf(key, 'verify_failed');
  assert.deepEqual([event.failed, event.claimed_passed], [['test'], ['test']]);
  const [{ duration_ms: first, rerun, ...rest }] = event.failed_checks;
  assert.deepEqual([rest, event.failed_checks.length], [{ name: 'test' }, 1]);
  assert.ok(Number.isInteger(first) && Number.isInteger(rerun.duration_ms));
  assert.deepEqual({ ...rerun, duration_ms: 0 }, { passed: true, exit_code: 0, duration_ms: 0 });
  // The first run's own, which is what the job has.
  assert.equal(first, JSON.parse(jobsOf(key)[0].result).checks[0].duration_ms);
  assert.deepEqual(kinds('test'), ['verify', 'verify']);
  assert.equal(repo.git('worktree', 'list').split('\n').length, 1, 'both checkouts are gone');
});

test('a check that fails twice says so, and one that passed is not run again', async () => {
  const { ran, kinds } = notes();
  const repo = await project('TWICE', { checks: [check('lint', ran('lint')), check('test', `${ran('test')}; exit 4`)] });
  const { key, commit } = await work(repo, 'TWICE', { 'b.txt': 'b\n' });
  await run('TWICE');
  assert.equal((await get(key)).status, 'todo');
  assert.ok((await comments(key)).includes(`\`test\` failed on \`${commit.slice(0, 10)}\` both times it was run:`));
  const [event] = await eventsOf(key, 'verify_failed');
  assert.deepEqual(event.failed_checks.map(({ name, rerun }) => [name, rerun.passed, rerun.exit_code]), [['test', false, 4]]);
  assert.deepEqual([kinds('test').length, kinds('lint').length], [2, 1]);
});

test('the second run is in a new checkout of the same commit, after the setup command', async () => {
  const { dir, ran, read } = notes();
  const command = `${ran('test')}; git rev-parse HEAD >> '${dir}/heads'; test -f made.txt || exit 9; test ! -e left.txt || exit 8; touch left.txt; exit 1`;
  const repo = await project('FRESH', { setup_command: `${ran('setup')}; echo made > made.txt`, checks: [check('test', command)] });
  const { key, commit } = await work(repo, 'FRESH', { 'b.txt': 'b\n' });
  await run('FRESH');
  const [{ failed_checks: [{ rerun }] }] = await eventsOf(key, 'verify_failed');
  assert.equal(rerun.exit_code, 1, '9: without the setup, 8: with what the first run left');
  assert.deepEqual(read('heads'), [commit, commit]);
  assert.equal(new Set(read('test')).size, 2, 'two folders');
  assert.deepEqual(read('setup'), read('test'));
});

test('a check that timed out is not run again, and the others that failed are', async () => {
  const { dir, ran, kinds } = notes();
  const repo = await project('SLOW', { checks: [check('slow', `${ran('slow')}; exec sleep 60`), check('test', `${ran('test')}; test -f '${dir}/ran' || { touch '${dir}/ran'; exit 1; }`)] });
  const { key, commit } = await work(repo, 'SLOW', { 'b.txt': 'b\n' });
  await run('SLOW', s, { checkTimeoutMinutes: 3 / 60 });
  const [event] = await eventsOf(key, 'verify_failed');
  assert.deepEqual(event.failed_checks.map(({ name, timed_out, rerun }) => [name, timed_out, rerun?.passed]), [['slow', true, undefined], ['test', undefined, true]]);
  assert.deepEqual([kinds('slow').length, kinds('test').length], [1, 2]);
  assert.ok((await comments(key)).includes(`\`slow\` failed on \`${commit.slice(0, 10)}\` (timed out):`));
});

test('a setup command that fails is not run again', async () => {
  const { ran, kinds } = notes();
  const repo = await project('NOSET', { setup_command: `${ran('setup')}; exit 3`, checks: [check('test', ran('test'))] });
  const { key } = await work(repo, 'NOSET', { 'b.txt': 'b\n' });
  await run('NOSET');
  assert.deepEqual([kinds('setup').length, kinds('test').length], [1, 0]);
  const [event] = await eventsOf(key, 'verify_failed');
  assert.deepEqual([event.failed, event.failed_checks[0].rerun], [['test'], undefined]);
  assert.match(await comments(key), /setup command failed/);
});

test('when the second run cannot be made, the work goes back with the first result, and the job is not tried again', async () => {
  const setup = notes();
  const objects = notes();
  // The second time, the setup fails. Or the commit itself is gone, so git can't check it out.
  const lose = 'sha=$(git rev-parse HEAD); rm -f "$(git rev-parse --path-format=absolute --git-common-dir)/objects/$(echo $sha | cut -c1-2)/$(echo $sha | cut -c3-)"';
  const ways = [
    ['NOSETUP', setup, { setup_command: `test ! -f '${setup.dir}/ran' || exit 3; touch '${setup.dir}/ran'`, checks: [check('test', `${setup.ran('test')}; echo first result; exit 5`)] }],
    ['NOTREE', objects, { checks: [check('test', `${objects.ran('test')}; ${lose}; echo first result; exit 5`)] }],
  ];
  for (const [name, { kinds }, settings] of ways) {
    const repo = await project(name, settings);
    const { key, commit } = await work(repo, name, { 'b.txt': 'b\n' });
    const log = await run(name);
    assert.ok(log.some((l) => /couldn't be run again/.test(l)), `${name}: ${log.join('\n')}`);
    assert.equal((await get(key)).status, 'todo', name);
    assert.ok((await comments(key)).includes(`\`test\` failed on \`${commit.slice(0, 10)}\`:\n\n\`\`\`\nfirst result`), name);
    const [event] = await eventsOf(key, 'verify_failed');
    assert.deepEqual(event.failed_checks.map((c) => Object.keys(c)), [['name', 'duration_ms']], name);
    assert.deepEqual(jobsOf(key).map((j) => [j.kind, j.status, j.attempts]), [['verify', 'failed', 1]], name);
    assert.equal(kinds('test').length, 1, name);
  }
});

test('nothing is started any more once the runner was told to stop, before the second run or in the middle of it', async () => {
  const first = notes();
  const second = notes();
  const ways = [
    // Stopped while the check runs for the first time.
    ['HALTA', first, [check('test', `${first.ran('test')}; touch '${first.dir}/now'; sleep 5`)], { test: 1 }],
    // Stopped while the first of two runs again: the other one isn't started.
    ['HALTB', second, [check('test', `${second.ran('test')}; test -f '${second.dir}/ran' || exit 1; touch '${second.dir}/now'; sleep 5`), check('late', `${second.ran('late')}; touch '${second.dir}/ran'; exit 1`)], { test: 2, late: 1 }],
  ];
  for (const [name, { dir, kinds }, checks, times] of ways) {
    const repo = await project(name, { checks });
    const { key } = await work(repo, name, { 'b.txt': 'b\n' });
    const stop = new AbortController();
    const running = run(name, s, { signal: stop.signal, once: false, waitSeconds: 0 });
    await until(() => fs.existsSync(path.join(dir, 'now')));
    stop.abort();
    await running;
    for (const [which, n] of Object.entries(times)) assert.equal(kinds(which).length, n, `${name}: ${which}`);
    assert.deepEqual([(await get(key)).status, jobsOf(key).map((j) => [j.status, j.attempts])], ['review', [['queued', 0]]], name);
  }
});

test('the base branch is only compared when a check failed both times, and then the work waits for the fix as before', async () => {
  const { dir, ran, kinds } = notes();
  const flaky = `{ test ! -f flaky.txt || test -f '${dir}/ran' || { touch '${dir}/ran'; exit 1; }; }`;
  const repo = await project('BASE', { merge_queue: true, checks: [check('test', `${ran('test')}; ${flaky} && grep -qx ok ok.txt`)] });
  const good = await work(repo, 'BASE', { 'one.txt': '1\n' });
  await run('BASE');
  await review(good.key, 'accept');
  await run('BASE');
  assert.deepEqual(kinds('test'), ['verify', 'merge']);

  const chance = await work(repo, 'BASE', { 'flaky.txt': 'x\n' });
  await run('BASE');
  assert.deepEqual(kinds('test').slice(2), ['verify', 'verify'], 'the base branch was not looked at');
  assert.equal((await get(chance.key)).status, 'todo');

  repo.commit({ 'ok.txt': 'someone broke main\n' }, 'break it');
  const { key } = await work(repo, 'BASE', { 'c.txt': 'c\n' });
  await run('BASE');
  assert.deepEqual(kinds('test').slice(4), ['verify', 'verify', 'base', 'base']);
  const waiting = await get(key);
  assert.equal(waiting.status, 'review');
  const [event] = await eventsOf(key, 'waiting_on_base');
  assert.deepEqual([event.fix, event.checks], [waiting.verification.waits_for, ['test']]);
  assert.deepEqual(event.failed_checks.map(({ name, duration_ms, rerun }) => [name, Number.isInteger(duration_ms), rerun.passed, rerun.exit_code]), [['test', true, false, 1]]);
});

test('a merge runs a failing check twice, and so does a check of the base branch', async () => {
  const { ran, kinds } = notes();
  const repo = await project('MONCE', { merge_queue: true, checks: [check('test', `${ran('test')}; test ! -f one.txt || test ! -f two.txt`)] });
  const one = await work(repo, 'MONCE', { 'one.txt': '1\n' });
  const two = await work(repo, 'MONCE', { 'two.txt': '2\n' });
  await run('MONCE');
  for (const { key } of [one, two]) await review(key, 'accept');
  await run('MONCE');
  assert.deepEqual([(await get(one.key)).status, (await get(two.key)).status], ['done', 'todo']);
  assert.deepEqual(kinds('test'), ['verify', 'verify', 'merge', 'merge', 'merge', 'base']);
  assert.match(await comments(two.key), /`test` failed on the merge with the base branch both times it was run:/);
  const [event] = await eventsOf(two.key, 'merge_failed');
  assert.deepEqual([event.failed, event.failed_checks.map((c) => c.rerun.passed)], [['test'], [false]]);

  commitOn(repo, 'both', { 'one.txt': '1\n', 'two.txt': '2\n' });
  const out = await runJob({ kind: 'base', project: 'MONCE', repo_path: repo.dir, base_branch: 'both', checks: [{ name: 'test', command: `${ran('alone')}; exit 1` }] }, { workDir, checkTimeoutMinutes: 1 });
  assert.deepEqual([out.status, out.checks[0].rerun.passed, kinds('alone')], ['failed', false, ['base', 'base']]);
});

test('a result without a second run, as an older runner sends it, is taken as before', async () => {
  const repo = await project('OLDER');
  const client = runnerClient({ url: s.base, projects: ['OLDER'], name: 'older' });
  const { key, commit } = await work(repo, 'OLDER', { 'b.txt': 'b\n' });
  const job = await client.claim(0);
  const failed = { name: 'test', passed: false, exit_code: 1, duration_ms: 12, output_tail: 'no' };
  const send = (more) => client.finish(job.id, { status: 'failed', lease: job.lease, checks: [{ ...failed, ...more }] });
  await assert.rejects(send({ rerun: { passed: 'yes' } }), /checks\[0\]\.rerun\.passed must be true or false/);
  await send();
  assert.ok((await comments(key)).includes(`\`test\` failed on \`${commit.slice(0, 10)}\`:\n\n\`\`\`\nno\n\`\`\``));
  const [{ failed: names, failed_checks: checks }] = await eventsOf(key, 'verify_failed');
  assert.deepEqual([names, checks], [['test'], [{ name: 'test', duration_ms: 12 }]]);
});

test('the activity feed says which checks passed when they ran again', () => {
  const app = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const from = app.indexOf('function describeActivity(');
  const names = { BRIEF_NAMES: {}, esc: (v) => String(v).replaceAll('<', '&lt;'), taskLink: (key) => key, machineOf: (d) => d.machine, copyCode: (v, shown) => shown };
  const describe = new Function(...Object.keys(names), `${app.slice(from, app.indexOf('\n}\n', from) + 2)}; return describeActivity;`)(...Object.values(names));
  const say = (detail) => describe({ action: 'verify_failed', task: 'APP-1', detail });
  const rerun = (passed) => ({ rerun: { passed, duration_ms: 1 } });
  assert.equal(say({ failed: ['a<b', 'c', 'd'], failed_checks: [{ name: 'a<b', ...rerun(true) }, { name: 'c', ...rerun(false) }, { name: 'd' }] }), 'sent back APP-1: a&lt;b, c, d failed (a&lt;b passed when run again)');
  assert.equal(say({ failed: ['c'], failed_checks: [{ name: 'c', ...rerun(false) }] }), 'sent back APP-1: c failed');
  assert.equal(say({ failed: ['c'] }), 'sent back APP-1: c failed', 'from before there was a second run');
  const passed = (...checks) => describe({ action: 'verified', task: 'APP-1', detail: { commit: '0123456789', checks } });
  assert.equal(passed({ name: 'a<b', passed: true, failed_beside_others: true }, { name: 'c', passed: true }), 'ran the checks on 01234567 for APP-1: all passed (a&lt;b only when run alone)');
  assert.equal(passed({ name: 'c', passed: true }), 'ran the checks on 01234567 for APP-1: all passed');
  const merge = (action, detail) => describe({ action, task: 'APP-1', detail });
  assert.equal(merge('merge_failed', { failed: ['a<b', 'c'], failed_checks: [{ name: 'a<b', ...rerun(true) }, { name: 'c', ...rerun(false) }] }), 'could not merge APP-1: a&lt;b, c failed (a&lt;b passed when run again)');
  assert.equal(merge('merged', { sha: '0123456789', failed_first: ['a<b', 'c'] }), 'merged APP-1 as 01234567 <span class="warn">(a&lt;b, c failed first, and passed when run again)</span>');
  assert.equal(merge('merged', { sha: '0123456789' }), 'merged APP-1 as 01234567');
});

test('the API says what a runner may send', async () => {
  const { paths } = (await s.call('GET', '/api/openapi.json')).body;
  assert.match(paths['/api/runner/jobs/{id}/finish'].post.summary, /rerun: \{passed, exit_code\?, timed_out\?, duration_ms\}.* beside_others, of the same form/);
});
