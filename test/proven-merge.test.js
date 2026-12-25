// A merge whose files are exactly the ones that passed when the work was submitted runs no check again and rests on that run. Only when the
// same checks passed there, after the same setup command, with the same runner on the same machine: else everything runs.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { identityOf, runnerClient } from '../scripts/runner.js';
import { startServer } from './helpers.js';
import { runnerKit, workDir } from './runner-helpers.js';

let s;
const { project, run, get, work, review, commitOn } = runnerKit(() => s);
before(async () => {
  s = await startServer();
});
after(async () => {
  await s.close();
  fs.rmSync(workDir, { recursive: true, force: true });
});

const HERE = 'this-machine';
const jobsOf = (key) => s.app.kanban.q('SELECT * FROM runner_jobs WHERE task_id = ? ORDER BY id').all(s.app.kanban.taskRow(key).id);

// Accepted work, ready to be merged, whose submission was checked by a runner with `opts`. runs(): the checkouts the check ran in.
async function accepted(key, { opts = { machineId: HERE }, beforeReview = async () => {}, ...settings } = {}) {
  const notes = path.join(fs.mkdtempSync(path.join(workDir, 'notes-')), 'ran');
  const check = { name: 'test', command: `basename "$PWD" >> '${notes}'`, required: true };
  const repo = await project(key, { merge_queue: true, checks: [check], ...settings });
  const { key: task, commit } = await work(repo, key, { 'b.txt': 'b\n' });
  await run(key, s, opts);
  await beforeReview(check);
  assert.equal((await review(task, 'accept')).status, 200);
  const runs = () => fs.readFileSync(notes, 'utf8').split('\n').filter(Boolean).map((folder) => folder.split('-')[0]);
  return { repo, task, commit, check, runs };
}
const change = async (key, patch) => assert.equal((await s.director('PATCH', `/api/projects/${key}`, patch)).status, 200);
// Lands the work and says how often the check ran, and that the record names no run that it didn't rest on.
async function ranAgain({ task, runs }, key, opts = { machineId: HERE }) {
  await run(key, s, opts);
  const done = await get(task);
  assert.equal(done.status, 'done', JSON.stringify(done.merge));
  assert.deepEqual(runs(), ['verify', 'merge']);
  assert.equal(done.merge.proven_by, undefined);
  assert.deepEqual(Object.keys(done.merge.checks[0]).sort(), ['duration_ms', 'name', 'passed']);
}

test('a merge of the very files that passed runs nothing, also after a restart of the runner, and says which run it rests on', async () => {
  const { repo, task, commit, runs } = await accepted('SAME', { setup_command: 'true' });
  // Every run() is a runner that starts anew.
  const log = await run('SAME', s, { machineId: HERE });
  const done = await get(task);
  assert.equal(done.status, 'done');
  assert.deepEqual(runs(), ['verify']);
  const [verify, merge] = jobsOf(task);
  assert.equal(JSON.parse(verify.result).most_at_once, 1, 'nothing ran beside it');
  const rests = { job_id: verify.id, commit };
  assert.deepEqual(done.merge.proven_by, rests);
  assert.deepEqual(done.merge.checks, [{ name: 'test', passed: true, duration_ms: 0 }]);
  assert.deepEqual(done.activity.find((a) => a.action === 'merged').detail.proven_by, rests);
  assert.deepEqual(JSON.parse(merge.result).proven_by, rests);
  assert.match(log.join('\n'), new RegExp(`the same files passed the checks already \\(job ${verify.id}, ${commit.slice(0, 10)}\\): not run again`));
  assert.equal(repo.git('rev-parse', 'main'), done.merge.sha, 'it landed');
  assert.equal(repo.git('rev-parse', 'main^{tree}'), repo.git('rev-parse', `${commit}^{tree}`));
});

test('files that differ from the ones that passed are checked', async () => {
  const it = await accepted('MOVED');
  it.repo.commit({ 'other.txt': 'landed in between\n' }, 'other');
  await ranAgain(it, 'MOVED');
});

test('another setup command since the run that passed: everything runs', async () => {
  const it = await accepted('SETUP', { setup_command: 'true' });
  await change('SETUP', { setup_command: 'echo other' });
  await ranAgain(it, 'SETUP');
});

test('other checks since the run that passed: everything runs', async () => {
  // What a merge runs is settled when the work is accepted.
  const it = await accepted('CHECKS', { beforeReview: (check) => change('CHECKS', { checks: [{ ...check, command: `${check.command}; true` }] }) });
  await ranAgain(it, 'CHECKS');
});

test('another machine, under the same name and work folder: everything runs', async () => {
  const it = await accepted('MACHINE');
  await ranAgain(it, 'MACHINE', { machineId: 'another-machine' });
});

test('another runner under the same name, on the same machine: everything runs', async () => {
  const it = await accepted('RUNNER');
  await ranAgain(it, 'RUNNER', { machineId: HERE, workDir: fs.mkdtempSync(path.join(workDir, 'other-')) });
});

test('the same ids under another name: everything runs', async () => {
  const it = await accepted('NAME');
  await ranAgain(it, 'NAME', { machineId: HERE, name: 'another' });
});

test('another time limit runs everything again', async () => {
  const it = await accepted('TIMEOUT', { opts: { machineId: HERE, checkTimeoutMinutes: 1 } });
  await ranAgain(it, 'TIMEOUT', { machineId: HERE, checkTimeoutMinutes: 2 });
});

test('a time limit above 24 hours is accepted and still lets a matching merge skip', async () => {
  const it = await accepted('LONGTO', { opts: { machineId: HERE, checkTimeoutMinutes: 1500 } });
  const [verify] = jobsOf(it.task);
  assert.equal(JSON.parse(verify.result).timeout_ms, 1500 * 60_000);
  await run('LONGTO', s, { machineId: HERE, checkTimeoutMinutes: 1500 });
  const done = await get(it.task);
  assert.equal(done.status, 'done', JSON.stringify(done.merge));
  assert.deepEqual(it.runs(), ['verify']);
  assert.deepEqual(done.merge.proven_by, { job_id: verify.id, commit: it.commit });
});

test('a check that failed before on the same commit runs again at the merge, including after a KB-144 rerun pass', async () => {
  const dir = fs.mkdtempSync(path.join(workDir, 'flaky-'));
  const notes = path.join(dir, 'ran');
  const count = path.join(dir, 'count');
  fs.writeFileSync(count, '0');
  // Fails on its 1st, 4th and 5th run: run 2 is the KB-144 rerun (passes), run 3 is the resubmit (passes), runs 4 and 5 must happen at the merge.
  const check = { name: 'test', command: `basename "$PWD" >> '${notes}'; n=$(($(cat '${count}') + 1)); echo "$n" > '${count}'; test "$n" -ne 1 -a "$n" -ne 4 -a "$n" -ne 5`, required: true };
  const repo = await project('FLAKY', { merge_queue: true, checks: [check] });
  const { key: task, commit } = await work(repo, 'FLAKY', { 'b.txt': 'b\n' });
  await run('FLAKY', s, { machineId: HERE });
  const [first] = jobsOf(task);
  assert.equal(first.status, 'failed');
  assert.equal(JSON.parse(first.result).checks[0].rerun.passed, true);
  assert.equal((await get(task)).status, 'todo');
  assert.equal((await s.call('POST', `/api/tasks/${task}/claim`, {}, 'ann')).status, 200);
  assert.equal((await s.call('POST', `/api/tasks/${task}/submit`, { summary: 'again', commit, checks: [{ name: 'test', passed: true }] }, 'ann')).status, 200);
  await run('FLAKY', s, { machineId: HERE });
  assert.equal((await review(task, 'accept')).status, 200);
  await run('FLAKY', s, { machineId: HERE });
  const done = await get(task);
  assert.equal(done.status, 'todo', 'the merge ran the flaky check and sent it back');
  assert.equal(done.merge, undefined);
  assert.equal(fs.readFileSync(count, 'utf8').trim(), '5');
  assert.deepEqual(fs.readFileSync(notes, 'utf8').split('\n').filter(Boolean).map((folder) => folder.split('-')[0]), ['verify', 'verify', 'verify', 'merge', 'merge']);
});

test('a check that failed before on the same commit runs again at the merge, also when the list of checks has changed since', async () => {
  const dir = fs.mkdtempSync(path.join(workDir, 'list-'));
  const notes = path.join(dir, 'ran');
  // Fails the first two times (the run and its second try) and passes from then on.
  const check = { name: 'test', command: `basename "$PWD" >> '${notes}'; test "$(wc -l < '${notes}')" -gt 2`, required: true };
  const repo = await project('LIST', { merge_queue: true, checks: [check] });
  const { key: task, commit } = await work(repo, 'LIST', { 'b.txt': 'b\n' });
  await run('LIST', s, { machineId: HERE });
  assert.equal((await get(task)).status, 'todo');
  await change('LIST', { checks: [check, { name: 'lint', command: 'true', required: true }] });
  assert.equal((await s.call('POST', `/api/tasks/${task}/claim`, {}, 'ann')).status, 200);
  assert.equal((await s.call('POST', `/api/tasks/${task}/submit`, { summary: 'again', commit }, 'ann')).status, 200);
  await run('LIST', s, { machineId: HERE });
  const [first, second] = jobsOf(task);
  assert.deepEqual([first.status, second.status, first.checks === second.checks], ['failed', 'passed', false]);
  assert.equal((await review(task, 'accept')).status, 200);
  await run('LIST', s, { machineId: HERE });
  const done = await get(task);
  assert.deepEqual([done.status, done.merge.proven_by], ['done', undefined]);
  assert.deepEqual(fs.readFileSync(notes, 'utf8').split('\n').filter(Boolean).map((folder) => folder.split('-')[0]), ['verify', 'verify', 'verify', 'merge']);
});

// The same files under another commit, as `git commit --allow-empty` makes it.
const emptyCommitOn = (repo, key, commit) => {
  const next = repo.git('commit-tree', `${commit}^{tree}`, '-p', commit, '-m', 'nothing');
  repo.git('update-ref', `refs/heads/kanban/${key.toLowerCase()}`, next);
  return next;
};

// Fails on the runs in `fails`, counted from 1. With one failure the second try passes, with two it doesn't.
for (const [key, fails, rerun] of [['EMPTY', [1], true], ['TWICE', [1, 2], false]]) {
  test(`a check that failed ${fails.length === 1 ? 'and then passed' : 'twice'} on a commit runs again at the merge of an empty commit on top of it`, async () => {
    const dir = fs.mkdtempSync(path.join(workDir, 'empty-'));
    const count = path.join(dir, 'count');
    const check = { name: 'test', command: `echo x >> '${count}'; n=$(($(wc -l < '${count}'))); ${fails.map((n) => `test "$n" -ne ${n}`).join(' && ')}`, required: true };
    const repo = await project(key, { merge_queue: true, checks: [check] });
    const { key: task, commit } = await work(repo, key, { 'b.txt': 'b\n' });
    await run(key, s, { machineId: HERE });
    assert.equal((await get(task)).status, 'todo');
    assert.equal(JSON.parse(jobsOf(task)[0].result).checks[0].rerun.passed, rerun);
    const next = emptyCommitOn(repo, task, commit);
    assert.equal((await s.call('POST', `/api/tasks/${task}/claim`, {}, 'ann')).status, 200);
    assert.equal((await s.call('POST', `/api/tasks/${task}/submit`, { summary: 'again', commit: next }, 'ann')).status, 200);
    await run(key, s, { machineId: HERE });
    assert.equal((await review(task, 'accept')).status, 200);
    const before = fs.readFileSync(count, 'utf8').length;
    await run(key, s, { machineId: HERE });
    const done = await get(task);
    assert.deepEqual([done.status, done.merge.proven_by], ['done', undefined]);
    assert.equal(fs.readFileSync(count, 'utf8').length, before + 2, 'the merge ran it');
  });
}

test('a check that failed on other files of the task keeps no merge from resting on a pass', async () => {
  const flag = path.join(fs.mkdtempSync(path.join(workDir, 'fixed-')), 'ran');
  const check = { name: 'test', command: `echo x >> '${flag}'; grep -qx ok ok.txt`, required: true };
  const repo = await project('FIXED', { merge_queue: true, checks: [check] });
  const { key: task } = await work(repo, 'FIXED', { 'ok.txt': 'broken\n' });
  await run('FIXED', s, { machineId: HERE });
  assert.equal((await s.call('POST', `/api/tasks/${task}/claim`, {}, 'ann')).status, 200);
  const commit = commitOn(repo, `kanban/${task.toLowerCase()}`, { 'ok.txt': 'ok\n' });
  assert.equal((await s.call('POST', `/api/tasks/${task}/submit`, { summary: 'fixed', commit }, 'ann')).status, 200);
  await run('FIXED', s, { machineId: HERE });
  assert.equal((await review(task, 'accept')).status, 200);
  await run('FIXED', s, { machineId: HERE });
  assert.equal((await get(task)).merge.proven_by?.commit, commit);
});

test('a check that failed beside others and passed alone runs again at the merge', async () => {
  const it = await accepted('BESIDE');
  s.app.kanban.q("UPDATE runner_jobs SET result = json_set(result, '$.checks[0].beside_others', json('{\"passed\":false,\"duration_ms\":1}')) WHERE task_id = ?").run(s.app.kanban.taskRow(it.task).id);
  await ranAgain(it, 'BESIDE');
});

test('a merge that failed on another machine makes the original machine run the checks again', async () => {
  const dir = fs.mkdtempSync(path.join(workDir, 'two-'));
  const notes = path.join(dir, 'ran');
  const flag = path.join(dir, 'fail');
  const check = { name: 'test', command: `basename "$PWD" >> '${notes}'; test ! -f '${flag}'`, required: true };
  const repo = await project('TWORUN', { merge_queue: true, checks: [check] });
  const dirA = fs.mkdtempSync(path.join(workDir, 'runnerA-'));
  const dirB = fs.mkdtempSync(path.join(workDir, 'runnerB-'));
  const { key: task, commit } = await work(repo, 'TWORUN', { 'b.txt': 'b\n' });
  await run('TWORUN', s, { machineId: 'machine-a', workDir: dirA });
  assert.equal((await review(task, 'accept')).status, 200);
  fs.writeFileSync(flag, 'bad\n');
  await run('TWORUN', s, { machineId: 'machine-b', workDir: dirB });
  assert.equal((await get(task)).status, 'todo');
  fs.rmSync(flag);
  assert.equal((await s.call('POST', `/api/tasks/${task}/claim`, {}, 'ann')).status, 200);
  assert.equal((await s.call('POST', `/api/tasks/${task}/submit`, { summary: 'again', commit, checks: [{ name: 'test', passed: true }] }, 'ann')).status, 200);
  assert.equal(jobsOf(task).filter((j) => j.kind === 'verify').length, 1, 'resubmission reused the earlier verify pass');
  assert.equal((await review(task, 'accept')).status, 200);
  await run('TWORUN', s, { machineId: 'machine-a', workDir: dirA });
  const done = await get(task);
  assert.equal(done.status, 'done');
  assert.equal(done.merge.proven_by, undefined);
  assert.deepEqual(fs.readFileSync(notes, 'utf8').split('\n').filter(Boolean).map((folder) => folder.split('-')[0]), ['verify', 'merge', 'merge', 'merge'], 'twice on the other machine, once here');
});

test('an identity that is not known, then or now, or a run without a record: everything runs', async () => {
  await ranAgain(await accepted('THEN', { opts: { machineId: null } }), 'THEN');
  await ranAgain(await accepted('NOW'), 'NOW', { machineId: null });
  // The last one is what a runner from before several checks at once sends.
  for (const [key, field] of [['NOID', 'identity'], ['NOSETUP', 'setup_command'], ['NOTIMEOUT', 'timeout_ms'], ['NOCOUNT', 'most_at_once'], ['NOTREE', 'tree']]) {
    const it = await accepted(key);
    s.app.kanban.q(`UPDATE runner_jobs SET result = json_remove(result, '$.${field}') WHERE task_id = ?`).run(s.app.kanban.taskRow(it.task).id);
    await ranAgain(it, key);
  }
});

test('the ids stay when the runner starts again, and neither is the name of the machine', () => {
  const dir = fs.mkdtempSync(path.join(workDir, 'id-'));
  const first = identityOf({ workDir: dir, machineId: HERE });
  assert.deepEqual(identityOf({ workDir: dir, machineId: HERE }), first);
  assert.notEqual(identityOf({ workDir: dir, machineId: 'another' }).machine, first.machine);
  assert.notEqual(identityOf({ workDir: path.join(dir, 'more'), machineId: HERE }).runner, first.runner);
  assert.doesNotMatch(first.machine, new RegExp(HERE));
  assert.equal(identityOf({ workDir: dir, machineId: null }), null);
});

test('the board takes no merge that names a run it has no record of', async () => {
  const it = await accepted('CLAIM');
  const client = runnerClient({ url: s.base, projects: ['CLAIM'], name: 'runner', workDir, checkTimeoutMinutes: 1, machineId: HERE, apiKey: '', runnerKey: '' });
  const job = await client.claim(0);
  const [verify] = jobsOf(it.task);
  assert.deepEqual(job.proven, { job_id: verify.id, commit: it.commit });
  const say = (extra) => client.finish(job.id, { status: 'passed', checks: [], merged_sha: it.commit, base_sha: it.commit, lease: job.lease, identity: client.identity, timeout_ms: client.timeoutMs, setup_command: job.setup_command, ...extra });
  await assert.rejects(say({ proven_by: verify.id + 1000 }), /can't rest on job/);
  await assert.rejects(say({ proven_by: verify.id, identity: undefined }), /can't rest on job/);
  await assert.rejects(say({ proven_by: verify.id, timeout_ms: undefined }), /can't rest on job/);
  await assert.rejects(say({ proven_by: verify.id, timeout_ms: 120_000 }), /can't rest on job/);
  await assert.rejects(say({ proven_by: verify.id, setup_command: 'other' }), /can't rest on job/);
  await assert.rejects(say({}), /without a passing result for "test"/);
  assert.equal((await say({ proven_by: verify.id })).status, 'passed');
});
