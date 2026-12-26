// What a merge does when something comes in between that says nothing about the work: the runner is stopped or killed, another one is
// merging, or a person is in the middle of something in the same repo. The work is never sent back for that, and nothing is left behind.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isStill } from '../scripts/processes.js';
import { forgetWorktree, sweepCheckouts, withCheckout } from '../scripts/runner.js';
import { startServer, tempRepo } from './helpers.js';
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

const again = () => s.app.kanban.q("UPDATE runner_jobs SET not_before = NULL WHERE status = 'queued'").run();
const mergeJob = (key) => s.app.kanban.q("SELECT * FROM runner_jobs WHERE kind = 'merge' AND task_id = ? ORDER BY id DESC LIMIT 1").get(s.app.kanban.taskRow(key).id);
// Accepted work that changes `files`, in a project of its own, ready to be merged.
async function accepted(key, files, settings = {}) {
  const repo = await project(key, { merge_queue: true, ...settings });
  const { key: task } = await work(repo, key, files);
  await run(key);
  await review(task, 'accept');
  return { repo, task };
}
const until = async (check) => {
  for (let i = 0; i < 200; i++) {
    const found = await check();
    if (found) return found;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('it never came');
};
// The number of a process that has ended.
const gonePid = () => spawnSync('true').pid;

test('while another runner merges, a merge waits without using up a try, and one that was killed holds nobody up', async () => {
  const { repo, task } = await accepted('LOCK', { 'a.txt': 'new\n' });
  const lock = path.join(repo.dir, '.git', 'ai-kanban-merge.lock');
  const other = spawn('sleep', ['60'], { stdio: 'ignore' });
  const held = (by) => fs.writeFileSync(lock, JSON.stringify(by));
  try {
    held({ pid: other.pid, started: Date.now(), host: os.hostname() });
    for (let i = 0; i < 7; i++) {
      assert.match((await run('LOCK')).join('\n'), /retry .*Another runner is merging into this repo/);
      again();
    }
    assert.deepEqual([(await get(task)).status, mergeJob(task).attempts], ['review', 0]);
    // Also when it had failed for reasons of its own before.
    s.app.kanban.q('UPDATE runner_jobs SET attempts = 4 WHERE id = ?').run(mergeJob(task).id);
    await run('LOCK');
    again();
    assert.deepEqual([(await get(task)).status, mergeJob(task).attempts], ['review', 4]);
    // On another machine, or in a container, its number says nothing here. So only time tells.
    held({ pid: gonePid(), started: Date.now(), host: 'elsewhere' });
    assert.match((await run('LOCK')).join('\n'), /Another runner is merging/);
    again();
  } finally {
    other.kill();
  }
  held({ pid: gonePid(), started: Date.now(), host: os.hostname() });
  await run('LOCK');
  assert.equal((await get(task)).status, 'done', 'at once, and not after ten minutes');
  assert.equal(fs.existsSync(lock), false);
});

test('a lock that nothing has touched for ten minutes is taken, wherever it came from', async () => {
  const { repo, task } = await accepted('LOCKB', { 'a.txt': 'new\n' });
  const lock = path.join(repo.dir, '.git', 'ai-kanban-merge.lock');
  fs.writeFileSync(lock, JSON.stringify({ pid: 1, started: 1, host: 'elsewhere' }));
  const old = new Date(Date.now() - 11 * 60_000);
  fs.utimesSync(lock, old, old);
  await run('LOCKB');
  assert.equal((await get(task)).status, 'done');
});

test('a runner that is stopped ends its check, clears up, and hands the merge back without using up a try', async () => {
  const flag = path.join(workDir, 'slow.pid');
  const check = { name: 'test', command: `[ ! -f slow.txt ] || [ ! -f ${flag}.on ] || { echo $$ > ${flag}; sleep 60; }`, required: true };
  const { repo, task } = await accepted('HALT', { 'slow.txt': 'x\n' }, { checks: [check] });
  fs.writeFileSync(`${flag}.on`, '');
  const stop = new AbortController();
  const running = run('HALT', s, { signal: stop.signal, once: false, waitSeconds: 0 });
  const pid = Number(await until(() => fs.existsSync(flag) && fs.readFileSync(flag, 'utf8').trim()));
  const [folder] = fs.readdirSync(workDir).filter((f) => /^merge-\d+-\w+$/.test(f));
  assert.ok(folder, 'where it merges');
  assert.equal(JSON.parse(fs.readFileSync(path.join(workDir, `${folder}.json`), 'utf8')).pid, pid, 'what runs there is written down');
  const began = Date.now();
  stop.abort();
  await running;
  assert.ok(Date.now() - began < 5000);
  assert.equal(await isStill({ pid }), false, 'the check has ended');
  assert.deepEqual(fs.readdirSync(workDir).filter((f) => f.startsWith('merge-')), []);
  assert.equal(repo.git('worktree', 'list').split('\n').length, 1);
  assert.equal(fs.existsSync(path.join(repo.dir, '.git', 'ai-kanban-merge.lock')), false);
  assert.deepEqual([(await get(task)).status, mergeJob(task).status, mergeJob(task).attempts], ['review', 'queued', 0]);
  fs.rmSync(`${flag}.on`);
  again();
  await run('HALT');
  assert.equal((await get(task)).status, 'done');
});

test('what a runner that was killed left behind is cleared up, and nothing of anybody else\'s', async () => {
  const repo = tempRepo({ named: true });
  repo.commit({ 'a.txt': 'a\n' }, 'Start');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-swept-'));
  // The person's own worktree, on a drive that isn't connected now.
  const drive = path.join(dir, 'drive', 'mine');
  repo.git('worktree', 'add', '-q', '-b', 'mine', drive);
  fs.renameSync(path.join(dir, 'drive'), path.join(dir, 'unplugged'));

  const left = path.join(dir, 'work', `merge-${gonePid()}-abcdef`);
  repo.git('worktree', 'add', '-q', '--detach', left);
  const check = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' });
  fs.writeFileSync(`${left}.json`, JSON.stringify({ pid: check.pid, started: Date.now() }));
  // One whose number belongs to another program by now.
  const other = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' });
  const older = path.join(dir, 'work', `verify-${gonePid()}-ghijkl`);
  fs.mkdirSync(older);
  fs.writeFileSync(`${older}.json`, JSON.stringify({ pid: other.pid, started: Date.now() - 3_600_000 }));
  // And one that another runner uses.
  const live = path.join(dir, 'work', `merge-${process.ppid}-mnopqr`);
  repo.git('worktree', 'add', '-q', '--detach', live);

  await withCheckout(repo.dir, 'main', path.join(dir, 'work'), 'merge', async (mine) => {
    await sweepCheckouts(path.join(dir, 'work'));
    assert.ok(fs.existsSync(path.join(mine, 'a.txt')), 'its own, which is in use');
  });
  assert.deepEqual(fs.readdirSync(path.join(dir, 'work')), [path.basename(live)]);
  await until(() => check.signalCode === 'SIGKILL');
  assert.equal(other.signalCode, null);
  other.kill();
  const listed = repo.git('worktree', 'list', '--porcelain');
  assert.match(listed, /drive\/mine/, 'git still knows the one on the drive');
  assert.doesNotMatch(listed, /abcdef/);
  fs.renameSync(path.join(dir, 'unplugged'), path.join(dir, 'drive'));
  assert.equal(repo.git('-C', drive, 'status', '--porcelain'), '');

  // A folder that was deleted by hand can be made again.
  fs.rmSync(live, { recursive: true });
  await forgetWorktree(repo.dir, live);
  repo.git('worktree', 'add', '-q', '--detach', live);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('two that make and remove their checkouts at the same moment are not in each other\'s way', async (t) => {
  const repo = tempRepo({ named: true });
  repo.commit({ 'a.txt': 'a\n' }, 'Start');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-beside-'));
  const all = path.join(repo.dir, '.git', 'worktrees');

  // Git is in the middle of making another one: this is how it looks for a moment, and no `git worktree` works meanwhile.
  const half = path.join(all, 'half');
  fs.mkdirSync(half, { recursive: true });
  fs.writeFileSync(path.join(half, 'gitdir'), `${path.join(dir, 'half', '.git')}\n`);
  fs.writeFileSync(path.join(half, 'commondir'), '');
  assert.throws(() => repo.git('worktree', 'add', '-q', '--detach', path.join(dir, 'mine')), /commondir/);
  setTimeout(() => fs.rmSync(half, { recursive: true }), 200);
  assert.equal(await withCheckout(repo.dir, 'main', path.join(dir, 'work'), 'verify', (mine) => fs.readFileSync(path.join(mine, 'a.txt'), 'utf8')), 'a\n');

  // The other one was the last, and git removes the folder that they were all in just before this one looks into it.
  const list = fs.readdirSync;
  let gone = 0;
  t.mock.method(fs, 'readdirSync', (what, ...more) => {
    if (path.basename(String(what)) === 'worktrees') fs.rmSync(what, { recursive: true, force: true }), gone++;
    return list(what, ...more);
  });
  const passed = await withCheckout(repo.dir, 'main', path.join(dir, 'work'), 'verify', () => {
    fs.mkdirSync(path.join(all, 'other'));
    return 'passed';
  });
  assert.deepEqual([passed, gone, list(path.join(dir, 'work'))], ['passed', 1, []]);
  fs.rmSync(dir, { recursive: true, force: true });
  repo.remove();
});

// What a person has begun in the repo, and how they end it. The merge of the lead's work waits meanwhile, and changes nothing.
const UNDER_WAY = {
  'a merge': {
    begin: (git) => git('merge', 'side'),
    says: /Somebody is in the middle of a merge of main in .*Finish it, or end it with git merge --abort/,
    end: (git, solve) => (solve(), git('commit', '-q', '--no-edit')),
  },
  'a rebase': {
    begin: (git) => git('rebase', 'side'),
    says: /Somebody is in the middle of a rebase of main in .*Finish it, or end it with git rebase --abort/,
    end: (git, solve) => (solve(), git('rebase', '--continue')),
  },
  'a cherry-pick': {
    begin: (git) => git('cherry-pick', 'side'),
    says: /Somebody is in the middle of a cherry-pick of main in /,
    end: (git, solve) => (solve(), git('cherry-pick', '--continue')),
  },
  'a lock that git left': {
    begin: (git, dir) => fs.writeFileSync(path.join(dir, '.git', 'index.lock'), ''),
    says: /Can't update main in [\s\S]*index\.lock/,
    end: (git, solve, dir) => fs.rmSync(path.join(dir, '.git', 'index.lock')),
  },
};
for (const [n, [what, { begin, says, end }]] of Object.entries(UNDER_WAY).entries()) {
  test(`accepted work waits while a person is in the middle of something in the repo: ${what}`, async () => {
    const key = `BUSY${'ABCD'[n]}`;
    const { repo, task } = await accepted(key, { 'lead.txt': 'from the lead\n' });
    const git = (...args) => spawnSync('git', ['-C', repo.dir, ...args], { encoding: 'utf8', env: { ...process.env, GIT_EDITOR: 'true' } });
    repo.git('checkout', '-q', '-b', 'side');
    repo.commit({ 'a.txt': 'side\n' }, 'Side');
    repo.git('checkout', '-q', 'main');
    repo.commit({ 'a.txt': 'mine\n' }, 'Mine');
    begin(git, repo.dir);
    const at = repo.git('rev-parse', 'main');
    const state = git('status').stdout;
    for (let i = 0; i < 6; i++) {
      const log = (await run(key)).join('\n');
      assert.match(log, says);
      assert.doesNotMatch(log, /test: passed/, 'the checks do not run for nothing');
      again();
    }
    assert.deepEqual([(await get(task)).status, mergeJob(task).attempts], ['review', 0]);
    assert.deepEqual([repo.git('rev-parse', 'main'), git('status').stdout], [at, state], 'nothing of theirs was touched');

    end(git, () => (fs.writeFileSync(path.join(repo.dir, 'a.txt'), 'both\n'), repo.git('add', 'a.txt')), repo.dir);
    assert.equal(repo.git('rev-parse', '--abbrev-ref', 'HEAD'), 'main', 'they could finish it');
    await run(key);
    assert.equal((await get(task)).status, 'done');
    assert.equal(fs.readFileSync(path.join(repo.dir, 'lead.txt'), 'utf8'), 'from the lead\n');
    assert.match(repo.git('log', '--format=%s'), /Mine/);
  });
}

test('a merge that git refuses at the very end isn\'t tried each minute, since its checks would run each time', async () => {
  const { task } = await accepted('LAST', { 'a.txt': 'new\n' });
  const job = mergeJob(task);
  const wait = async (more) => {
    s.app.kanban.q("UPDATE runner_jobs SET status = 'running', runner = 'runner' WHERE id = ?").run(job.id);
    const res = await s.call('POST', `/api/runner/jobs/${job.id}/finish`, { status: 'retry', held: true, checks: [], message: 'no', ...more }, 'runner', { role: 'runner' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return Math.round((Date.parse(mergeJob(task).not_before) - Date.now()) / 60_000);
  };
  assert.deepEqual([await wait({}), await wait({ wait_seconds: 900 }), await wait({ wait_seconds: 5 })], [1, 15, 1]);
});

test('settings that a person hid from git are work of theirs too', async () => {
  for (const [key, flag] of [['HIDA', 'skip-worktree'], ['HIDB', 'assume-unchanged']]) {
    const { repo, task } = await accepted(key, { 'a.txt': 'from the lead\n' });
    const file = path.join(repo.dir, 'a.txt');
    repo.git('update-index', `--${flag}`, 'a.txt');
    fs.writeFileSync(file, 'only here\n');
    assert.match((await run(key)).join('\n'), /there is work in a\.txt that isn't committed/, flag);
    assert.equal(fs.readFileSync(file, 'utf8'), 'only here\n');
    assert.deepEqual([(await get(task)).status, mergeJob(task).attempts], ['review', 0]);
    fs.writeFileSync(file, 'a\n');
    repo.git('update-index', `--no-${flag}`, 'a.txt');
    again();
    await run(key);
    assert.equal((await get(task)).status, 'done', flag);
  }
});

test('something that a person begins while the checks run is seen before the work lands', async () => {
  const flag = path.join(workDir, 'begin');
  const check = { name: 'test', command: `[ ! -f ${flag} ] || sh ${flag}`, required: true };
  const { repo, task } = await accepted('MEAN', { 'lead.txt': 'x\n' }, { checks: [check] });
  fs.writeFileSync(flag, `echo mine > '${path.join(repo.dir, 'lead.txt')}'\n`);
  assert.match((await run('MEAN')).join('\n'), /test: passed[\s\S]*there is work in lead\.txt that isn't committed/);
  assert.equal(fs.readFileSync(path.join(repo.dir, 'lead.txt'), 'utf8'), 'mine\n');
  assert.deepEqual([(await get(task)).status, mergeJob(task).attempts], ['review', 0]);
});

test('a base branch that moves on while the checks run is no fault of the work', async () => {
  const flag = path.join(workDir, 'moves');
  const check = { name: 'test', command: `[ ! -f ${flag} ] || sh ${flag}`, required: true };
  const { repo, task } = await accepted('MOVE', { 'lead.txt': 'x\n' }, { checks: [check] });
  fs.writeFileSync(flag, `rm ${flag}\ncd '${repo.dir}' && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m 'Mine'\n`);
  // Left by one that was killed. A runner that starts clears it up.
  const old = path.join(workDir, `verify-${gonePid()}-abcdef`);
  fs.mkdirSync(old);
  assert.match((await run('MOVE')).join('\n'), /main moved while the merge was being tested/);
  assert.deepEqual([(await get(task)).status, mergeJob(task).attempts], ['review', 0]);
  again();
  await run('MOVE');
  assert.equal((await get(task)).status, 'done');
  assert.match(repo.git('log', '--format=%s'), /^Mine$/m);
  assert.equal(fs.existsSync(old), false);
});

test('a runner that is stopped starts no further check', async () => {
  const dir = fs.mkdtempSync(path.join(workDir, 'further-'));
  const [on, first, second] = ['on', 'first', 'second'].map((f) => path.join(dir, f));
  const checks = [
    { name: 'test', command: `[ ! -f '${on}' ] || { touch '${first}'; sleep 60; }`, required: true },
    { name: 'lint', command: `[ ! -f '${on}' ] || touch '${second}'`, required: true },
  ];
  const { task } = await accepted('FURTHER', { 'slow.txt': 'x\n' }, { checks });
  fs.writeFileSync(on, '');
  const stop = new AbortController();
  const running = run('FURTHER', s, { signal: stop.signal, once: false, waitSeconds: 0 });
  await until(() => fs.existsSync(first));
  stop.abort();
  await running;
  assert.equal(fs.existsSync(second), false);
  assert.deepEqual([(await get(task)).status, mergeJob(task).status, mergeJob(task).attempts], ['review', 'queued', 0]);
});

test('a runner that is stopped while a claim is being answered leaves no job marked as running', async () => {
  const { task } = await accepted('GONE', { 'a.txt': 'new\n' });
  const { jobs } = s.app.kanban;
  const input = { projects: ['GONE'], kinds: ['merge'] };
  // Either the request is seen to close, or the runner's word that it is leaving comes first.
  for (const stopped of ['closed', 'said']) {
    const gone = new AbortController();
    const claim = jobs.claimWithQueue('runner', input, { signal: gone.signal });
    assert.equal(mergeJob(task).status, 'running', 'taken, and the answer is being put together');
    if (stopped === 'closed') gone.abort();
    else jobs.gone('runner');
    assert.equal((await claim).job, null, stopped);
    assert.deepEqual([mergeJob(task).status, mergeJob(task).attempts], ['queued', 0], stopped);
  }
  await run('GONE');
  assert.equal((await get(task)).status, 'done');
});
