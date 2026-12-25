// A check that fails on a lead's round or on the base branch runs a second time on the same files before it becomes a task (KB-198).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runnerClient } from '../scripts/runner.js';
import { startServer } from './helpers.js';
import { runnerKit, workDir } from './runner-helpers.js';

let s;
const { project, run, work, review, comments, get } = runnerKit(() => s);
before(async () => {
  s = await startServer();
});
after(async () => {
  await s.close();
  fs.rmSync(workDir, { recursive: true, force: true });
});

const lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);
const activity = async (key, action) => (await s.call('GET', `/api/activity?project=${key}`)).body.filter((a) => a.action === action).map((a) => a.detail);
const tasksOf = async (key) => (await s.call('GET', `/api/tasks?project=${key}`)).body.map((t) => t.title);

// A check that counts its runs in checkouts of one kind (folders <kind>-*), and fails on those in `fails`, counted from 1.
function on(kind, fails) {
  const file = path.join(fs.mkdtempSync(path.join(workDir, `${kind}-runs-`)), 'ran');
  const command = `case "$(basename "$PWD")" in ${kind}-*) echo "$(git rev-parse HEAD)" >> '${file}'; n=$(($(wc -l < '${file}'))); case $n in ${fails.join('|')}) echo "RUN-$n-FAILED"; exit 1;; esac;; esac`;
  return { check: { name: 'test', command, required: true }, ran: () => lines(file) };
}

async function checkBase(key, check) {
  const repo = await project(key, { checks: [check] });
  const row = s.app.kanban.projectRow(key);
  s.app.kanban.jobs.insert(row.id, null, 'base', { checks: [check] });
  await run(key);
  return repo;
}

test('a check that fails on the base branch and passes when run again there makes no task, and the board says so', async () => {
  const flaky = on('base', [1]);
  const repo = await checkBase('BASE1', flaky.check);
  const head = repo.git('rev-parse', 'main');
  assert.deepEqual(flaky.ran(), [head, head]);
  assert.deepEqual(await tasksOf('BASE1'), []);
  assert.deepEqual((await activity('BASE1', 'base_verified')).map((e) => [e.failed_first, e.checks]), [[['test'], [{ name: 'test', passed: true }]]]);
});

test('a check that fails on the base branch both times makes the task as before', async () => {
  const broken = on('base', [1, 2]);
  await checkBase('BASE2', broken.check);
  assert.equal(broken.ran().length, 2);
  assert.deepEqual(await tasksOf('BASE2'), ['Fix the base branch: test fails']);
});

test('what fails on merged work and only once on the base branch is the work’s own, and the task says both', async () => {
  // Fails on both runs of the second merge, and on the first run on the base branch.
  const base = on('base', [1]);
  const command = `case "$(basename "$PWD")" in merge-*) test ! -f b.txt || exit 1;; esac; ${base.check.command}`;
  const repo = await project('BASE3', { merge_queue: true, checks: [{ name: 'test', command, required: true }] });
  // A base branch is only compared with once something has passed and landed.
  const { key: good } = await work(repo, 'BASE3', { 'a1.txt': '1\n' });
  await run('BASE3');
  await review(good, 'accept');
  await run('BASE3');
  const { key } = await work(repo, 'BASE3', { 'b.txt': 'b\n' });
  await run('BASE3');
  await review(key, 'accept');
  await run('BASE3');
  assert.equal((await get(key)).status, 'todo');
  assert.equal(base.ran().length, 2);
  assert.deepEqual((await tasksOf('BASE3')).filter((t) => /base branch/.test(t)), []);
  assert.match(await comments(key), /It failed on the base branch once too, and passed there when it was run again/);
});

test('the board takes a second run that passed for the base branch, and not a second failure', async () => {
  await project('BASE4', { checks: [{ name: 'test', command: 'true', required: true }] });
  s.app.kanban.jobs.insert(s.app.kanban.projectRow('BASE4').id, null, 'base', { checks: [{ name: 'test', command: 'true' }] });
  const client = runnerClient({ url: s.base, projects: ['BASE4'], name: 'teller' });
  const job = await client.claim(0);
  const failed = (passed) => [{ name: 'test', passed: false, duration_ms: 5, output_tail: 'x', rerun: { passed, duration_ms: 7 } }];
  await assert.rejects(client.finish(job.id, { status: 'passed', lease: job.lease, checks: failed(false) }), /can't pass without a passing result for "test"/);
  assert.equal((await client.finish(job.id, { status: 'passed', lease: job.lease, checks: failed(true) })).status, 'passed');
});
