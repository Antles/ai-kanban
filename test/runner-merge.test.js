// The merge queue: accepted work landing on the base branch of a real git repo.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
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
// Whether a.txt and A.txt are the same file here.
const oneCase = (repo) => fs.existsSync(path.join(repo.dir, '.GIT'));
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

test('whoever moves a changed file away, as the board says, is not held up by it again, but a meant deletion that is staged holds', async () => {
  const repo = await project('AWAY', { merge_queue: true });
  repo.commit({ 'dir/a.js': '1\n', 'gone/b.js': '1\n' }, 'folders');
  const at = (f) => path.join(repo.dir, f);
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-away-'));
  const away = (f) => fs.renameSync(at(f), path.join(elsewhere, f.replaceAll('/', '-')));
  const retry = () => s.app.kanban.q("UPDATE runner_jobs SET not_before = NULL WHERE status = 'queued'").run();
  // held: what a person does that still holds it, with the file that is then named.
  const cases = [
    { file: 'a.txt', files: { 'a.txt': 'theirs\n' } },
    { file: 'dir/a.js', files: { 'dir/a.js': 'theirs\n' } },
    // The merge takes away what they moved away.
    { file: 'gone/b.js', files: { 'gone/b.js': null } },
    { file: 'a.txt', files: { 'a.txt': 'staged deletion\n' }, held: () => repo.git('rm', '-q', '--cached', 'a.txt'), end: () => repo.git('reset', '-q', '--', 'a.txt') },
    { file: 'a.txt', files: { 'a.txt': 'staged change\n' }, held: () => repo.git('add', 'a.txt'), end: () => repo.git('reset', '-q', '--', 'a.txt') },
    // A file or a link of theirs where the folder of the missing file was.
    { file: 'dir/a.js', files: { 'dir/a.js': 'under a file\n' }, held: () => fs.writeFileSync(at('dir'), 'mine\n'), end: () => fs.rmSync(at('dir')), moveFolder: true },
    { file: 'dir/a.js', files: { 'dir/a.js': 'under a link\n' }, held: () => fs.symlinkSync(elsewhere, at('dir')), end: () => fs.rmSync(at('dir')), moveFolder: true },
  ];
  for (const { file, files, held, end, moveFolder } of cases) {
    const { key } = await work(repo, 'AWAY', files);
    await run('AWAY');
    await review(key, 'accept');
    fs.writeFileSync(at(file), 'mine, not committed\n');
    await run('AWAY');
    const says = `there is work in ${file} that isn't committed`;
    assert.ok((await get(key)).merge.problem.endsWith(says), JSON.stringify((await get(key)).merge));
    assert.match((await get(key)).merge.fix, /^Commit it, or move it away\./);
    if (moveFolder) away(path.dirname(file));
    else away(file);
    if (held) {
      held();
      retry();
      await run('AWAY');
      const { status, merge } = await get(key);
      assert.equal(status, 'review', `${file}: ${JSON.stringify(merge)}`);
      assert.ok(merge.problem.includes(file), merge.problem);
      end();
    }
    retry();
    const log = (await run('AWAY')).join('\n');
    const { status, merge } = await get(key);
    assert.equal(status, 'done', `${file}: ${JSON.stringify(merge)}\n${log}`);
    for (const [f, content] of Object.entries(files)) assert.equal(fs.existsSync(at(f)) && fs.readFileSync(at(f), 'utf8'), content ?? false);
    assert.equal(repo.git('status', '--porcelain'), '');
    fs.rmSync(elsewhere, { recursive: true, force: true });
    fs.mkdirSync(elsewhere);
  }
  fs.rmSync(elsewhere, { recursive: true, force: true });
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
  const stop = new AbortController();
  const loop = runAgents(
    { ...parseBridgeArgs(['AGAIN', '--agents', 'zed'], {}), url: s.base, waitSeconds: 0, repo: repo.dir, runnerLookMs: 30, runner: { workDir, checkTimeoutMinutes: 1, waitSeconds: 0 } },
    { agents, signal: stop.signal, log: (tag, m) => log.push(`${tag}: ${m}`), deps: { sleep: () => new Promise((r) => setTimeout(r, 20)) } },
  );
  await new Promise((r) => setTimeout(r, 300));
  assert.doesNotMatch(log.join('\n'), /bridge runs one/, 'the one that just stopped still seems to be there');
  s.app.kanban.q("UPDATE runners SET last_seen_at = '2020-01-01T00:00:00.000Z'").run();
  for (let i = 0; i < 400 && (await get(key)).status !== 'done'; i++) await new Promise((r) => setTimeout(r, 25));
  const { status } = await get(key);
  await s.call('POST', '/api/projects/AGAIN/loop/stop', {});
  if (status !== 'done') stop.abort(); // Without a runner the agents would wait for one, and this for them.
  await loop;
  assert.equal(status, 'done', log.join('\n'));
  assert.equal(log.filter((l) => /bridge runs one/.test(l)).length, 1);
});

test('a loop stopped with Ctrl-C and started again at once brings a new runner, and a killed one counts for 90 seconds', async () => {
  await project('BACK', { merge_queue: true });
  await s.call('POST', '/api/projects/BACK/loop/start', { goal: 'g', participants: ['zed', 'yan'] });
  // An agent that is in the middle of its turn when the loop is stopped.
  const file = path.join(workDir, 'busy.json');
  fs.writeFileSync(file, JSON.stringify({ agents: { zed: { bin: process.execPath, headless: ['-e', 'setTimeout(() => {}, 15_000)', '{prompt}'], provider: 'zed' } } }));
  const online = async () => (await s.call('GET', '/api/projects/BACK/runner')).body.online;
  const children = [];
  // As "npm run loop", with a home of its own so that its checkouts stay in the test's folder.
  const loop = () => {
    const bridge = new URL('../scripts/loop-bridge.js', import.meta.url).pathname;
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', bridge, 'BACK', '--url', s.base, '--agents', 'zed', '--agents-file', file, '--wait', '1', '--poll', '1'], { env: { ...process.env, HOME: workDir }, cwd: workDir });
    const run = { child, said: '', gone: new Promise((r) => child.on('exit', r)) };
    for (const out of [child.stdout, child.stderr]) out.on('data', (d) => (run.said += d));
    children.push(child);
    return run;
  };
  const until = async (run, check) => {
    for (let i = 0; !(await check()); i++) {
      assert.ok(i < 400, run.said);
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  const brought = (run) => until(run, async () => /bridge runs one/.test(run.said) && /\[zed\] plan/.test(run.said) && (await online()));
  try {
    const first = loop();
    await brought(first);
    first.child.kill('SIGINT');
    // The second one, for "now". One that comes right after the first is taken for the same.
    await new Promise((r) => setTimeout(r, 600));
    first.child.kill('SIGINT');
    await first.gone;
    assert.equal(await online(), false, first.said);

    const second = loop();
    // Far sooner than the 30 s after which it would look again.
    await brought(second);
    second.child.kill('SIGKILL');
    await second.gone;
    const heard = (ago) => s.app.kanban.q("UPDATE runners SET last_seen_at = ? WHERE name = 'runner-back'").run(new Date(Date.now() - ago).toISOString());
    assert.equal(await online(), true, 'it said nothing');
    heard(85_000);
    assert.equal(await online(), true);
    heard(91_000);
    assert.equal(await online(), false);
  } finally {
    for (const child of children) child.kill('SIGKILL');
  }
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
  // Ignored, only staged, and staged but gone from the disk. In both directions.
  const cases = [
    ['notes', { 'notes/n.md': 'theirs\n' }, 'ignored'],
    ['old/x.log', { 'old/a.js': null, old: 'now a file\n' }, 'ignored'],
    ['plan', { 'plan/deep/n.md': 'theirs\n' }, 'staged'],
    ['plan', { 'plan/deep/n.md': 'theirs\n' }, 'only in the index'],
    ['old/new.js', { 'old/a.js': null, old: 'now a file\n' }, 'staged'],
    ['old/new.js', { 'old/a.js': null, old: 'now a file\n' }, 'only in the index'],
    ['old/theirs/x.js', { 'old/a.js': null, old: 'now a file\n' }, 'in a repo of its own'],
    // Where the disk takes both for one name. git has looked, as it does when a repo is made.
    ...(oneCase(repo) ? [['Drafts/x.md', { drafts: 'a file\n' }, 'staged'], ['Drafts/x.md', { drafts: 'a file\n' }, 'ignored'], ['Plan', { 'plan/n.md': 'theirs\n' }, 'staged']] : []),
  ];
  for (const [mine, files, how] of cases) {
    const start = repo.git('rev-parse', 'HEAD');
    const { key } = await work(repo, 'PLACES', files);
    await run('PLACES');
    await review(key, 'accept');
    const place = path.join(repo.dir, mine);
    fs.mkdirSync(path.dirname(place), { recursive: true });
    fs.writeFileSync(place, 'mine\n');
    if (how === 'ignored') fs.appendFileSync(path.join(repo.dir, '.git', 'info', 'exclude'), `/${mine}\n`);
    else if (how === 'in a repo of its own') repo.git('init', '-q', path.dirname(place));
    else repo.git('add', mine);
    if (how === 'only in the index') fs.rmSync(place);
    await run('PLACES');
    const held = await get(key);
    assert.ok(held.merge.problem?.toLowerCase().includes(`there is work in ${(how === 'in a repo of its own' ? path.dirname(mine) : mine).toLowerCase()} that isn't committed`), `${mine}, ${how}: ${JSON.stringify(held.merge)}`);
    if (how !== 'only in the index') assert.equal(fs.readFileSync(place, 'utf8'), 'mine\n');
    if (['staged', 'only in the index'].includes(how)) {
      assert.equal(repo.git('show', `:${mine}`), 'mine', 'and it is still staged');
      repo.git('rm', '-q', '--cached', mine);
    }
    fs.rmSync(place, { force: true });
    if (how === 'in a repo of its own') fs.rmSync(path.dirname(place), { recursive: true });
    s.app.kanban.q("UPDATE runner_jobs SET not_before = NULL WHERE status = 'queued'").run();
    await run('PLACES');
    assert.equal((await get(key)).status, 'done', `without ${mine} it lands`);
    assert.equal(repo.git('status', '--porcelain'), '');
    repo.git('reset', '-q', '--hard', start);
  }
});

test('a file that becomes a link lands, and so does a link that becomes a file', async () => {
  const repo = await project('LINKS', { merge_queue: true });
  for (const [files, link] of [[{ 'a.txt': { link: 'ok.txt' } }, true], [{ 'a.txt': 'a file again\n' }, false]]) {
    const { key } = await work(repo, 'LINKS', files);
    await run('LINKS');
    await review(key, 'accept');
    await run('LINKS');
    assert.equal((await get(key)).status, 'done', JSON.stringify((await get(key)).merge));
    assert.equal(fs.lstatSync(path.join(repo.dir, 'a.txt')).isSymbolicLink(), link);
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

test('a folder that goes away for a file is not in its way, whatever way its name is spelled on the disk', async () => {
  const repo = await project('SPELL', { merge_queue: true });
  for (const [folder, file] of [['Entwu\u0308rfe', 'Entw\u00fcrfe'], ...(oneCase(repo) ? [['Notes', 'notes']] : [])]) {
    fs.mkdirSync(path.join(repo.dir, folder));
    fs.writeFileSync(path.join(repo.dir, folder, 'u\u0308 x.md'), 'x\n');
    repo.git('add', '-A');
    repo.git('commit', '-qm', folder);
    const [known] = repo.git('-c', 'core.quotePath=false', 'ls-files', '*x.md').split('\n');
    const name = oneCase(repo) ? file : path.dirname(known);
    const { key } = await work(repo, 'SPELL', { [known]: null, [name]: 'a file\n' });
    await run('SPELL');
    await review(key, 'accept');
    await run('SPELL');
    const { status, merge } = await get(key);
    assert.equal(status, 'done', `${folder}: ${JSON.stringify(merge)}`);
    assert.equal(fs.readFileSync(path.join(repo.dir, name), 'utf8'), 'a file\n');
  }
});

test('what a person has staged stays staged, whatever their git is set to do before a merge', async () => {
  const repo = await project('STAGED', { merge_queue: true });
  fs.writeFileSync(path.join(repo.dir, 'a.txt'), 'staged\n');
  repo.git('add', 'a.txt');
  fs.writeFileSync(path.join(repo.dir, 'a.txt'), 'newer\n');
  for (const [i, [name, value]] of [['merge.autoStash', 'true'], ['branch.main.mergeOptions', '--autostash'], ['branch.main.mergeOptions', '--squash']].entries()) {
    repo.git('config', name, value);
    const { key } = await work(repo, 'STAGED', { [`${i}.txt`]: 'b\n' });
    await run('STAGED');
    await review(key, 'accept');
    await run('STAGED');
    const { status, merge } = await get(key);
    assert.deepEqual([status, repo.git('rev-parse', 'main')], ['done', merge.sha], `${name} ${value}`);
    assert.deepEqual([repo.git('status', '--porcelain'), repo.git('show', ':a.txt'), fs.readFileSync(path.join(repo.dir, 'a.txt'), 'utf8')], ['MM a.txt', 'staged', 'newer\n'], `${name} ${value}`);
    repo.git('config', '--unset', name);
  }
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
