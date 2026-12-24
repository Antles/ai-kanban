// The merge queue: accepted work landing on the base branch of a real git repo.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer } from './helpers.js';
import { runnerKit, workDir } from './runner-helpers.js';
import { loadAgents } from '../scripts/agents.js';
import { parseBridgeArgs, runAgents } from '../scripts/loop-bridge.js';
import { runRunner } from '../scripts/runner.js';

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
  // Nobody is to blame for that, so it isn't sent back however long it takes, and the board says what to do.
  for (let i = 0; i < 7; i++) {
    const log = await run('DIRTY');
    assert.match(log.join('\n'), /waits: .*a\.txt that isn't committed\. Commit it/);
    assert.doesNotMatch(log.join('\n'), /test: passed/, 'the checks do not run for nothing');
    const again = Date.parse((await get(key)).merge.retry_at) - Date.now();
    assert.ok(again > 50_000 && again <= 60_000, 'a minute later, each time');
    s.app.kanban.q("UPDATE runner_jobs SET not_before = NULL WHERE status = 'queued'").run();
  }
  const job = () => s.app.kanban.q("SELECT * FROM runner_jobs WHERE kind = 'merge' AND task_id = (SELECT MAX(task_id) FROM runner_jobs) ORDER BY id DESC LIMIT 1").get();
  assert.equal(job().attempts, 0, 'waiting for a person uses up no tries');
  s.app.kanban.q('UPDATE runner_jobs SET attempts = 5 WHERE id = ?').run(job().id);
  await run('DIRTY');
  s.app.kanban.q("UPDATE runner_jobs SET not_before = NULL WHERE status = 'queued'").run();
  assert.equal(fs.readFileSync(path.join(repo.dir, 'a.txt'), 'utf8'), 'mine, not committed\n');
  const held = await get(key);
  assert.equal(held.status, 'review');
  assert.match(held.merge.problem, /work in a\.txt that isn't committed$/);
  assert.match(held.merge.fix, /^Commit it/);
  assert.equal(held.activity.filter((a) => a.action === 'merge_held').length, 1, 'said once');

  repo.git('checkout', '-q', '--', 'a.txt');
  await run('DIRTY');
  assert.equal((await get(key)).status, 'done');
  assert.equal(fs.readFileSync(path.join(repo.dir, 'a.txt'), 'utf8'), 'theirs\n');
});

test('a runner that stays says once that a merge waits, however often it tries', async () => {
  const repo = await project('ONCE', { merge_queue: true });
  const { key } = await work(repo, 'ONCE', { 'a.txt': 'theirs\n' });
  await run('ONCE');
  await review(key, 'accept');
  fs.writeFileSync(path.join(repo.dir, 'a.txt'), 'mine\n');
  const stop = new AbortController();
  const log = [];
  const running = runRunner({ url: s.base, projects: ['ONCE'], name: 'runner', workDir, checkTimeoutMinutes: 1, waitSeconds: 0, signal: stop.signal }, { log: (l) => log.push(l) });
  const merge = () => s.app.kanban.q("SELECT * FROM runner_jobs WHERE kind = 'merge' ORDER BY id DESC LIMIT 1").get();
  for (let tries = 0; tries < 3; ) {
    if (merge().status === 'queued' && merge().not_before) {
      tries += 1;
      s.app.kanban.q("UPDATE runner_jobs SET not_before = NULL WHERE id = ?").run(merge().id);
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  repo.git('checkout', '-q', '--', 'a.txt');
  while ((await get(key)).status !== 'done') await new Promise((r) => setTimeout(r, 20));
  stop.abort();
  await running;
  assert.equal(log.filter((l) => /waits: /.test(l)).length, 1, log.join('\n'));
  assert.equal(log.filter((l) => /merging/.test(l)).length, 1, log.join('\n'));
  assert.match(log.join('\n'), /passed/);
});

test('agents that start right after a runner stopped still get one, so accepted work lands', async () => {
  const repo = await project('AGAIN', { merge_queue: true });
  const { key } = await work(repo, 'AGAIN', { 'a.txt': 'new\n' });
  await run('AGAIN');
  await review(key, 'accept');
  await s.call('POST', '/api/projects/AGAIN/loop/start', { goal: 'g', participants: ['zed', 'yan'] });
  const log = [];
  const file = path.join(workDir, 'agents.json');
  fs.writeFileSync(file, JSON.stringify({ agents: { zed: { bin: process.execPath, headless: ['-v', '{prompt}'], provider: 'zed' } } }));
  const agents = loadAgents({ file });
  const loop = runAgents(
    { ...parseBridgeArgs(['AGAIN', '--agents', 'zed'], {}), url: s.base, waitSeconds: 0, repo: repo.dir, runnerLookMs: 30, runner: { workDir, checkTimeoutMinutes: 1, waitSeconds: 0 } },
    { agents, log: (tag, m) => log.push(`${tag}: ${m}`), sleep: () => new Promise((r) => setTimeout(r, 20)) },
  );
  await new Promise((r) => setTimeout(r, 300));
  assert.doesNotMatch(log.join('\n'), /bridge runs one/, 'the one that just stopped still seems to be there');
  s.app.kanban.q("UPDATE runners SET last_seen_at = '2020-01-01T00:00:00.000Z'").run();
  for (let i = 0; i < 400 && (await get(key)).status !== 'done'; i++) await new Promise((r) => setTimeout(r, 25));
  const { status } = await get(key);
  await s.call('POST', '/api/projects/AGAIN/loop/stop', {});
  await loop;
  assert.equal(status, 'done', log.join('\n'));
  assert.equal(log.filter((l) => /bridge runs one/.test(l)).length, 1);
});

test('a file that git does not know about, ignored or not, is not written over either', async () => {
  const repo = await project('SECRET', { merge_queue: true });
  repo.commit({ '.gitignore': 'local.env\n' }, 'ignore');
  const dir = path.join(repo.dir, '..', `${path.basename(repo.dir)}-forced`);
  const { key } = await work(repo, 'SECRET', { 'b.txt': 'b\n' });
  repo.git('worktree', 'add', '-q', dir, `kanban/${key.toLowerCase()}`);
  fs.writeFileSync(path.join(dir, 'local.env'), 'theirs\n');
  repo.git('-C', dir, 'add', '-f', 'local.env');
  repo.git('-C', dir, 'commit', '-q', '-m', 'adds an ignored file');
  const commit = repo.git('-C', dir, 'rev-parse', 'HEAD');
  repo.git('worktree', 'remove', '--force', dir);
  assert.equal((await s.call('POST', `/api/tasks/${key}/submit`, { summary: 'again', commit }, 'ann')).status, 200);
  await run('SECRET');
  await review(key, 'accept');
  fs.writeFileSync(path.join(repo.dir, 'local.env'), 'my key\n');
  await run('SECRET');
  assert.equal(fs.readFileSync(path.join(repo.dir, 'local.env'), 'utf8'), 'my key\n');
  assert.match((await get(key)).merge.problem, /work in local\.env/);
});

test('nothing that git does not know is lost where a folder and a file change places', async () => {
  const repo = await project('PLACES', { merge_queue: true });
  repo.commit({ 'old/a.js': '1\n' }, 'a folder');
  const cases = [
    ['notes', { 'notes/n.md': 'theirs\n' }, 'notes'],
    ['old/x.log', { 'old/a.js': null, old: 'now a file\n' }, 'old/x\\.log'],
  ];
  for (const [mine, files, named] of cases) {
    const { key } = await work(repo, 'PLACES', files);
    await run('PLACES');
    await review(key, 'accept');
    fs.appendFileSync(path.join(repo.dir, '.git', 'info', 'exclude'), `/${mine}\n`);
    fs.writeFileSync(path.join(repo.dir, mine), 'mine\n');
    await run('PLACES');
    const held = await get(key);
    assert.match(held.merge.problem, new RegExp(`there is work in ${named} that isn't committed`));
    assert.equal(fs.readFileSync(path.join(repo.dir, mine), 'utf8'), 'mine\n');
    fs.rmSync(path.join(repo.dir, mine));
    s.app.kanban.q("UPDATE runner_jobs SET not_before = NULL WHERE status = 'queued'").run();
    await run('PLACES');
    assert.equal((await get(key)).status, 'done', `without ${mine} it lands`);
  }
});

test('a file of which only the case of the name changes is not in its own way', async () => {
  const repo = await project('CASE', { merge_queue: true });
  repo.commit({ 'Readme.md': 'x\n' }, 'readme');
  const { key } = await work(repo, 'CASE', { 'b.txt': 'b\n' });
  const dir = path.join(repo.dir, '..', `${path.basename(repo.dir)}-case`);
  repo.git('worktree', 'add', '-q', dir, `kanban/${key.toLowerCase()}`);
  repo.git('-C', dir, 'mv', 'Readme.md', 'README.md');
  repo.git('-C', dir, 'commit', '-q', '-m', 'louder');
  const commit = repo.git('-C', dir, 'rev-parse', 'HEAD');
  repo.git('worktree', 'remove', '--force', dir);
  assert.equal((await s.call('POST', `/api/tasks/${key}/submit`, { summary: 'again', commit }, 'ann')).status, 200);
  await run('CASE');
  await review(key, 'accept');
  await run('CASE');
  assert.equal((await get(key)).status, 'done', JSON.stringify((await get(key)).merge));
  assert.ok(fs.readdirSync(repo.dir).includes('README.md'));
});

test('what a person has staged stays staged, whatever their git is set to do before a merge', async () => {
  const repo = await project('STAGED', { merge_queue: true });
  repo.git('config', 'merge.autoStash', 'true');
  const { key } = await work(repo, 'STAGED', { 'b.txt': 'b\n' });
  await run('STAGED');
  await review(key, 'accept');
  fs.writeFileSync(path.join(repo.dir, 'a.txt'), 'staged\n');
  repo.git('add', 'a.txt');
  fs.writeFileSync(path.join(repo.dir, 'a.txt'), 'newer\n');
  await run('STAGED');
  assert.equal((await get(key)).status, 'done');
  assert.deepEqual([repo.git('status', '--porcelain'), repo.git('show', ':a.txt'), fs.readFileSync(path.join(repo.dir, 'a.txt'), 'utf8')], ['MM a.txt', 'staged', 'newer\n']);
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
