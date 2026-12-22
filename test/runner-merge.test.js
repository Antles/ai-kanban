// The merge queue: accepted work landing on the base branch of a real git repo.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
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

test('accepted work is done when it is on the base branch, on top of what landed before it', async () => {
  const repo = await project('LAND', { merge_queue: true });
  const one = await work(repo, 'LAND', { 'one.txt': '1\n' }, { title: 'One' });
  const two = await work(repo, 'LAND', { 'two.txt': '2\n' }, { title: 'Two' });
  await run('LAND');
  const accepted = (await review(one.key, 'accept')).body;
  assert.equal(accepted.status, 'review');
  assert.equal(accepted.merge.state, 'queued');
  assert.equal((await review(one.key, 'changes')).status, 409, 'an accepted task is not reviewed again');
  await review(two.key, 'accept');
  await run('LAND');

  const done = await get(one.key);
  assert.equal(done.status, 'done');
  assert.equal(done.merge.state, 'merged');
  assert.equal((await get(two.key)).status, 'done');
  assert.equal(fs.readFileSync(path.join(repo.dir, 'one.txt'), 'utf8'), '1\n', 'the checked-out base branch follows');
  assert.equal(fs.readFileSync(path.join(repo.dir, 'two.txt'), 'utf8'), '2\n');
  assert.equal(repo.git('status', '--porcelain'), '');
  assert.equal(repo.git('branch', '--list', 'kanban/*'), '', 'landed branches are gone');
  assert.match(repo.git('log', '-1', '--format=%s'), /^Merge LAND-2: Two$/);
});

test('a conflict sends the work back with the files, and leaves the base branch alone', async () => {
  const repo = await project('CONF', { merge_queue: true });
  const one = await work(repo, 'CONF', { 'a.txt': 'one\n' });
  const two = await work(repo, 'CONF', { 'a.txt': 'two\n' });
  await run('CONF');
  await review(one.key, 'accept');
  await review(two.key, 'accept');
  await run('CONF');
  assert.equal((await get(one.key)).status, 'done');
  const back = await get(two.key);
  assert.equal(back.status, 'todo');
  assert.equal(back.assignee, 'ann');
  assert.match(await comments(two.key), /conflicts in `a\.txt`/);
  assert.equal(fs.readFileSync(path.join(repo.dir, 'a.txt'), 'utf8'), 'one\n');

  // The agent merges the base in, and the second try lands.
  await s.call('POST', `/api/tasks/${two.key}/claim`, {}, 'ann');
  const dir = path.join(workDir, 'fix');
  repo.git('worktree', 'add', '-q', dir, `kanban/${two.key.toLowerCase()}`);
  try {
    repo.git('-C', dir, 'merge', 'main');
  } catch {}
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one and two\n');
  repo.git('-C', dir, 'commit', '-qam', 'merge main');
  const commit = repo.git('-C', dir, 'rev-parse', 'HEAD');
  await s.call('POST', `/api/tasks/${two.key}/submit`, { summary: 'merged', commit }, 'ann');
  await run('CONF');
  await review(two.key, 'accept');
  await run('CONF');
  assert.equal((await get(two.key)).status, 'done');
  assert.equal(fs.readFileSync(path.join(repo.dir, 'a.txt'), 'utf8'), 'one and two\n');
  assert.equal(fs.existsSync(dir), false, "the task's worktree is cleaned up");
});

test('two changes that only break together never reach the base branch', async () => {
  const check = { name: 'test', command: 'test ! -f x.txt || test ! -f y.txt || { echo x and y clash; exit 1; }', required: true };
  const repo = await project('CLASH', { merge_queue: true, checks: [check] });
  const one = await work(repo, 'CLASH', { 'x.txt': 'x\n' });
  const two = await work(repo, 'CLASH', { 'y.txt': 'y\n' });
  await run('CLASH');
  await review(one.key, 'accept');
  await review(two.key, 'accept');
  await run('CLASH');
  assert.equal((await get(one.key)).status, 'done');
  assert.equal((await get(two.key)).status, 'todo');
  assert.match(await comments(two.key), /failed on the merge with the base branch/);
  assert.equal(fs.existsSync(path.join(repo.dir, 'y.txt')), false);
});

test("someone's uncommitted work on the base branch is never overwritten", async () => {
  const repo = await project('DIRTY', { merge_queue: true });
  const { key } = await work(repo, 'DIRTY', { 'a.txt': 'theirs\n' });
  await run('DIRTY');
  await review(key, 'accept');
  fs.writeFileSync(path.join(repo.dir, 'a.txt'), 'mine, not committed\n');
  const log = await run('DIRTY');
  assert.match(log.join('\n'), /retry/);
  assert.equal(fs.readFileSync(path.join(repo.dir, 'a.txt'), 'utf8'), 'mine, not committed\n');
  assert.equal((await get(key)).status, 'review');
});

test('a base branch that broke gets one fix task, and other work waits for it instead of being blamed', async () => {
  const repo = await project('BROKE', { merge_queue: true });
  const first = await work(repo, 'BROKE', { 'one.txt': '1\n' });
  await run('BROKE');
  await review(first.key, 'accept');
  await run('BROKE');
  repo.commit({ 'ok.txt': 'someone broke main\n' }, 'break it');

  const a = await work(repo, 'BROKE', { 'c.txt': 'c\n' });
  const b = await work(repo, 'BROKE', { 'd.txt': 'd\n' });
  await run('BROKE');
  const waiting = await get(a.key);
  assert.equal(waiting.status, 'review');
  const tasks = (await s.call('GET', '/api/tasks?project=BROKE&status=todo')).body;
  assert.equal(tasks.length, 1, 'one fix task for both');
  assert.match(tasks[0].title, /^Fix the base branch/);
  assert.equal(waiting.verification.waits_for, tasks[0].key);
  assert.equal((await get(b.key)).verification.waits_for, tasks[0].key);

  const fix = tasks[0].key;
  await s.call('POST', `/api/tasks/${fix}/claim`, {}, 'bob');
  const commit = commitOn(repo, `kanban/${fix.toLowerCase()}`, { 'ok.txt': 'ok\n' });
  await s.call('POST', `/api/tasks/${fix}/submit`, { summary: 'fixed', commit }, 'bob');
  await run('BROKE');
  await review(fix, 'accept', 'ann');
  await run('BROKE');
  assert.equal((await get(fix)).status, 'done');
  // The waiting commits were cut from the broken base: they're checked again, and go back for their own copy of it.
  assert.equal((await get(a.key)).verification?.waits_for, undefined);
});
