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
const { project, run, get, work, review } = runnerKit(() => s);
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
}

test('a merge of the very files that passed runs nothing, also after a restart of the runner, and says which run it rests on', async () => {
  const { repo, task, commit, runs } = await accepted('SAME', { setup_command: 'true' });
  // Every run() is a runner that starts anew.
  const log = await run('SAME', s, { machineId: HERE });
  const done = await get(task);
  assert.equal(done.status, 'done');
  assert.deepEqual(runs(), ['verify']);
  const [verify, merge] = jobsOf(task);
  const rests = { job_id: verify.id, commit };
  assert.deepEqual(done.merge.proven_by, rests);
  assert.deepEqual(done.merge.checks, [{ name: 'test', passed: true }]);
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

test('an identity that is not known, then or now, or a run without a record: everything runs', async () => {
  await ranAgain(await accepted('THEN', { opts: { machineId: null } }), 'THEN');
  await ranAgain(await accepted('NOW'), 'NOW', { machineId: null });
  for (const [key, field] of [['NOID', 'identity'], ['NOSETUP', 'setup_command']]) {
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
  const client = runnerClient({ url: s.base, projects: ['CLAIM'], name: 'runner', workDir, machineId: HERE, apiKey: '', runnerKey: '' });
  const job = await client.claim(0);
  const [verify] = jobsOf(it.task);
  assert.deepEqual(job.proven, { job_id: verify.id, commit: it.commit });
  const say = (extra) => client.finish(job.id, { status: 'passed', checks: [], merged_sha: it.commit, base_sha: it.commit, lease: job.lease, identity: client.identity, setup_command: job.setup_command, ...extra });
  await assert.rejects(say({ proven_by: verify.id + 1000 }), /can't rest on job/);
  await assert.rejects(say({ proven_by: verify.id, identity: undefined }), /can't rest on job/);
  await assert.rejects(say({ proven_by: verify.id, setup_command: 'other' }), /can't rest on job/);
  await assert.rejects(say({}), /without a passing result for "test"/);
  assert.equal((await say({ proven_by: verify.id })).status, 'passed');
});
