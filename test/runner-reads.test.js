// A project whose code is on someone's own machine: the board reads it through the runner there (src/runner-reads.js).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer, tempRepo } from './helpers.js';
import { CHECK, workDir } from './runner-helpers.js';
import { loadAgents } from '../scripts/agents.js';
import { parseBridgeArgs, runAgents } from '../scripts/loop-bridge.js';
import { loadRepos, parseRepo } from '../scripts/repos.js';
import { enabledMessage, parseRunnerArgs, runRunner, runnerClient } from '../scripts/runner.js';
import { answerRead, cleanAnswer } from '../src/repo-reads.js';

let s;
const SECRET = 'only-in-the-repo-4711';
const cleanups = [];
before(async () => {
  s = await startServer();
});
after(async () => {
  for (const fn of cleanups.reverse()) await fn();
  await s.close();
  fs.rmSync(workDir, { recursive: true, force: true });
});

const until = async (what, check, ms = 10_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const out = await check();
    if (out) return out;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Waited in vain for ${what}`);
};

function newRepo(files = { 'ok.txt': 'ok\n' }) {
  const repo = tempRepo({ named: true });
  repo.dir = fs.realpathSync(repo.dir);
  repo.commit(files, 'start');
  cleanups.push(repo.remove);
  return repo;
}

async function project(key, settings = {}) {
  const res = await s.director('POST', '/api/projects', { key, name: key, repo_source: 'runner', hands_off: true, ...settings });
  assert.equal(res.status, 201, JSON.stringify(res.body));
}

// Starts a runner that has these repos, and waits until the board knows. Returns how to stop it, and what it logged.
async function connect(repos, opts = {}, wait = Object.keys(repos)) {
  const stop = new AbortController();
  const log = [];
  const running = runRunner({ url: s.base, projects: [], repos, name: 'laptop', workDir, checkTimeoutMinutes: 1, signal: stop.signal, ...opts }, { log: (line) => log.push(line) });
  const off = async () => {
    stop.abort();
    await running;
  };
  cleanups.push(off);
  await until('the runner', () => wait.every((key) => s.app.kanban.reads.connected(key)));
  return { log, stop: off };
}

const task = async (project, extra = {}, agent = 'ann') => {
  const { body, status } = await s.call('POST', '/api/tasks', { project, title: 'Work', status: 'todo', ...extra }, agent);
  assert.equal(status, 201, JSON.stringify(body));
  return body;
};
const claim = (key, agent = 'ann') => s.call('POST', `/api/tasks/${key}/claim`, {}, agent);
const submit = (key, body, agent = 'ann') => s.call('POST', `/api/tasks/${key}/submit`, { summary: 'did it', ...body }, agent);
const get = async (key) => (await s.call('GET', `/api/tasks/${key}`)).body;

test('through a runner the board says the same as from its own disk', async () => {
  const repo = newRepo({ 'docs/rules.md': `# Rules\n\nR-1: be kind (${SECRET})\n`, 'docs/auth.md': 'v1\n', 'src/a.js': 'a\n', 'infra/prod.tf': 'x\n' });
  const settings = { protected_paths: [{ glob: 'infra/**', unlock_label: 'infra-ok' }], reference_patterns: [{ regex: 'R-\\d+', source: 'docs/rules.md' }], hands_off: false };
  await project('NEAR', { ...settings, repo_source: 'disk', repo_path: repo.dir });
  await project('FAR', settings);
  await connect({ FAR: repo.dir });
  assert.equal((await s.call('GET', '/api/projects/FAR')).body.repo_path, null, 'the board does not know the folder');

  // Whatever names the project, the folder or a moment is told apart; everything else has to be the same.
  const same = (value) =>
    JSON.parse(
      JSON.stringify(value, (k, v) => (['id', 'created_at', 'updated_at', 'submitted_at', 'started_at', 'last_activity_at', 'since', 'at', 'activity', 'reviews', 'repo_path', 'repo_source'].includes(k) ? undefined : k === 'path' && v === repo.dir ? null : v))
        .replaceAll('NEAR', 'KEY')
        .replaceAll('FAR', 'KEY'),
    );
  const both = async (what, ask) => {
    const [near, far] = [await ask('NEAR'), await ask('FAR')];
    assert.deepEqual(same(far), same(near), what);
    return far;
  };
  const input = { title: 'Follow R-1 and R-9', context: ['docs/auth.md', 'docs/gone.md'], scope: ['src/**'], criteria: ['Done'] };
  const made = await both('planning warnings', async (p) => (await s.call('POST', '/api/tasks', { project: p, status: 'todo', ...input }, 'ann')).body);
  assert.match(made.warnings.join(' '), /R-9 isn't in docs\/rules\.md.*docs\/gone\.md doesn't exist on main/);
  repo.commit({ 'docs/auth.md': 'v2\n' }, 'auth moved on');

  const briefing = await both('the briefing', async (p) => (await claim(`${p}-1`)).body);
  assert.deepEqual(briefing.stale_context.map((c) => [c.path, c.commits_since[0].subject]), [['docs/auth.md', 'auth moved on']]);
  assert.deepEqual(briefing.missing_context, ['docs/gone.md']);
  assert.match(briefing.references[0].excerpt, /be kind/);
  assert.deepEqual(briefing.repo, { path: null, base_branch: 'main', head: repo.git('rev-parse', 'HEAD').slice(0, 10) });
  assert.equal(briefing.repo_unavailable, undefined);

  repo.git('checkout', '-q', '-b', 'work');
  const commit = repo.commit({ 'src/a.js': 'b\n', 'infra/prod.tf': 'y\n' }, 'work');
  repo.git('checkout', '-q', 'main');
  const absent = await both('a commit that is not there', async (p) => submit(`${p}-1`, { commit: 'abcdef1' }));
  assert.equal(absent.status, 409);
  await both('a branch that is not there', async (p) => submit(`${p}-1`, { branch: 'nope' }).then(({ status }) => ({ status })));
  fs.writeFileSync(path.join(repo.dir, 'shot.png'), 'not really a picture');
  const sent = await both('the handoff', async (p) => (await submit(`${p}-1`, { commit, branch: 'work' })).body);
  assert.deepEqual(sent.handoff.files, ['infra/prod.tf', 'src/a.js']);
  assert.deepEqual(sent.handoff.violations.map((v) => v.kind), ['protected_path', 'out_of_scope']);

  const diff = await both('the diff', async (p) => (await s.call('GET', `/api/tasks/${p}-1/diff`)).body);
  assert.match(diff.patch, /\+b/);
  assert.equal((await both('a file', (p) => s.call('GET', `/api/projects/${p}/repo/file?path=docs/auth.md`))).body, 'v2');
  assert.equal((await both('the repo', (p) => s.call('GET', `/api/projects/${p}/repo`).then(({ body: { toplevel, ...rest } }) => rest))).ok, true);
  await both('re-checking', async (p) => (await s.call('POST', `/api/tasks/${p}-1/context/recheck`, { note: 'Read it' }, 'ann').then((r) => (assert.equal(r.status, 200), r.body))));
  assert.equal((await get('FAR-1')).stale_context, undefined);

  // What is kept of all that: names of files, commits and what agents wrote. Never what is in a file.
  const { db } = s.app.kanban;
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE '%VIRTUAL%'").all();
  for (const { name } of tables) assert.equal(JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all()).includes(SECRET), false, name);
});

test('files agents attach by path come from the runner, and only what may be attached', async () => {
  const repo = newRepo();
  await project('SHOT');
  await connect({ SHOT: repo.dir });
  const outside = path.join(os.tmpdir(), `kanban-outside-${process.pid}.txt`);
  fs.writeFileSync(outside, 'mine');
  cleanups.push(() => fs.rmSync(outside));
  const big = Buffer.alloc(5 * 1024 * 1024, 7);
  fs.mkdirSync(path.join(repo.dir, 'out'));
  fs.writeFileSync(path.join(repo.dir, 'out/shot.png'), big);
  fs.writeFileSync(path.join(repo.dir, 'out/key.pem'), 'key');
  fs.symlinkSync(outside, path.join(repo.dir, 'out/link.txt'));
  const { key } = await task('SHOT');
  await claim(key);
  for (const [entry, why] of [
    ['repo:../x.png', /no "\.\."/],
    ['repo:/etc/hosts.txt', /no leading/],
    ['repo:out/link.txt', /outside the repo/],
    ['repo:out/gone.png', /no such file/],
    ['repo:out/key.pem', /only images, video/],
    ['repo:.git/logs/x.txt', /git's own files/],
  ]) {
    const res = await submit(key, { no_code: true, media: [entry] });
    assert.equal(res.status, 400, `${entry}: ${JSON.stringify(res.body)}`);
    assert.doesNotMatch(res.body.error, new RegExp(repo.dir), 'the folder stays on its machine');
    if (!/^repo:[./]*(x|etc)/.test(entry)) assert.match(res.body.error, why, entry);
  }
  const res = await submit(key, { media: ['repo:out/shot.png', 'https://example.com/a'] });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const [url] = res.body.handoff.media;
  assert.deepEqual(Buffer.from(await (await fetch(`${s.base}${url}`)).arrayBuffer()), big);
});

test('a runner answers only for the repos on its list, and only the questions in the table', async () => {
  const mine = newRepo({ 'a.txt': 'mine\n' });
  const other = newRepo({ 'b.txt': SECRET });
  await project('MINE');
  await project('OTHER');
  const { log } = await connect({ MINE: mine.dir, ELSEWHERE: other.dir }, {}, ['MINE']);
  // Asked behind its back about one that isn't on the list, as a board gone bad would.
  const { reads } = s.app.kanban;
  const poll = [...reads.polls].find((p) => p.projects.has('MINE'));
  poll.projects.add('OTHER');
  await assert.rejects(reads.ask('OTHER', 'showFile', ['main', 'b.txt']), /doesn't have OTHER/);
  await until('the word about the unknown project', () => log.some((l) => l === 'The board has no project ELSEWHERE'));

  for (const [op, args] of [
    ['exec', ['log']],
    ['constructor', []],
    ['showFile', ['main', '../secret']],
    ['showFile', ['main', '/etc/passwd']],
    ['showFile', ['--output=x', 'a.txt']],
    ['showFile', ['main:a.txt', 'a.txt']],
    ['lastCommit', [':(top)a.txt', 'main']],
    ['changedFiles', ['main..HEAD', 'main']],
    ['commitsAfter', ['now --all', 'a.txt']],
    ['diffPatch', ['main', 'main', 1e12]],
    ['media', ['../a.png']],
    ['resolve', ['main', 'extra']],
  ]) {
    await assert.rejects(answerRead(mine.dir, { op, args }), /doesn't answer/, `${op} ${args}`);
  }
  assert.equal(await answerRead(mine.dir, { op: 'showFile', args: ['main', 'a.txt'] }), 'mine');
});

test('the board takes only real answers, and only from the runner it asked', async () => {
  await project('ODD');
  const { reads } = s.app.kanban;
  const as = (name, url, body, role = 'runner') => s.call('POST', url, body, name, { role });
  const ask = async (op, args) => {
    const waiting = as('odd', '/api/runner/reads/claim', { projects: 'ODD', wait_seconds: 5 });
    await until('its poll', () => reads.connected('ODD'));
    const asked = reads.ask('ODD', op, args);
    asked.catch(() => {});
    return { asked, id: (await waiting).body.reads[0].id };
  };
  assert.equal((await as('odd', '/api/runner/reads/claim', { projects: 'ODD' }, 'director')).status, 403);
  assert.equal((await as('odd', '/api/runner/reads/claim', {})).status, 400);

  const first = await ask('resolve', ['main']);
  assert.equal((await as('someone', `/api/runner/reads/${first.id}/answer`, { result: 'a'.repeat(40) })).status, 404);
  assert.equal((await as('ann', `/api/runner/reads/${first.id}/answer`, { result: null }, 'agent')).status, 403);
  assert.equal((await as('odd', `/api/runner/reads/${first.id}/answer`, { result: '<b>main</b>' })).status, 400);
  await assert.rejects(first.asked, /made no sense/);
  assert.equal((await as('odd', `/api/runner/reads/${first.id}/answer`, { result: null })).status, 404, 'answered once');

  const second = await ask('head', ['main']);
  const commit = { sha: 'a'.repeat(40), subject: 's', date: '2026-01-01' };
  assert.deepEqual((await as('odd', `/api/runner/reads/${second.id}/answer`, { result: { ...commit, extra: 1 } })).body, { ok: true });
  assert.deepEqual(await second.asked, commit);
  assert.equal(cleanAnswer('changedFiles', [1]), undefined);
  assert.equal(cleanAnswer('exists', 'yes'), undefined);

  // One that takes a question and is never heard from again.
  reads.answerMs.other = 200;
  try {
    const third = await ask('head', ['main']);
    await assert.rejects(third.asked, (err) => err.status === 503 && /didn't answer in time/.test(err.message));
  } finally {
    reads.answerMs.other = 8000;
  }
});

test('with no runner, claiming and submitting work and say what was skipped; it is made up for later', async () => {
  const repo = newRepo({ 'ok.txt': 'ok\n', 'docs/a.md': 'a\n', 'infra/x': '1\n' });
  await project('AWAY', { hands_off: false, protected_paths: [{ glob: 'infra/**' }], checks: [{ name: 'plan', command: 'true', required_when_paths: ['infra/**'] }] });
  const made = await task('AWAY', { context: ['docs/a.md'], scope: ['docs/**'] });
  assert.match(made.warnings.join(), /No runner that has AWAY's code is connected, so the board didn't check whether its context files exist and have changed\./);
  const claimed = await claim(made.key);
  assert.equal(claimed.status, 200);
  assert.match(claimed.body.repo_unavailable, /No runner.*context files.*where main is now/);

  const commit = repo.commit({ 'infra/x': '2\n' }, 'work');
  const sent = await submit(made.key, { commit, media: ['repo:shot.png'] });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.status, 'review');
  assert.match(sent.body.warnings.join('\n'), new RegExp(`didn't check that commit ${commit} exists, which files it changed, or whether those are protected or outside the task's scope`));
  assert.match(sent.body.warnings.join('\n'), /repo:shot\.png wasn't attached: No runner.*Upload it with POST/);
  assert.equal(sent.body.handoff.violations, undefined);
  for (const url of [`/api/tasks/${made.key}/diff`, '/api/projects/AWAY/repo/file?path=ok.txt']) assert.equal((await s.call('GET', url)).status, 503, url);
  assert.deepEqual((await s.call('GET', '/api/projects/AWAY/repo')).body, { repo_path: null, repo_source: 'runner', ok: false, error: "No runner that has AWAY's code is connected" });
  const lost = await task('AWAY');
  assert.match((await s.rpc('claim_task', { task: lost.key, agent: 'ann' })).repo_unavailable, /where main is now/, 'over MCP too');
  assert.equal((await submit(lost.key, { commit: 'abcdef1' })).status, 200);

  await connect({ AWAY: repo.dir });
  const checked = await until('the skipped checks', async () => {
    const t = await get(made.key);
    return !t.handoff.repo_unchecked && t;
  });
  assert.deepEqual(checked.handoff.files, ['infra/x']);
  assert.deepEqual(checked.handoff.violations.map((v) => v.kind), ['protected_path', 'out_of_scope']);
  assert.doesNotMatch(checked.handoff.warnings.join('\n'), /didn't check that commit/);
  assert.match(checked.handoff.warnings.join('\n'), /wasn't attached/);
  assert.match(checked.handoff.warnings.join('\n'), /Check "plan" \(required because you changed infra\/x\) was not reported/);
  assert.equal(checked.repo_unavailable, undefined);
  const back = await until('the work without a commit', async () => {
    const t = await get(lost.key);
    return t.status === 'todo' && t;
  });
  assert.equal(back.assignee, 'ann');
  assert.match(back.comments.at(-1).body, /Commit abcdef1 doesn't exist in the project repo/);
});

test('work that has to be proven waits for the runner, then is checked and merged in the folder it has', async () => {
  const repo = newRepo();
  await project('PROVE', { checks: [CHECK], verification: true, merge_queue: true });
  const { key } = await task('PROVE');
  const { workspace } = (await claim(key)).body;
  assert.equal(workspace.path, `.kanban/worktrees/${key}`);
  // The command finds the clone from anywhere in it, twice over.
  fs.mkdirSync(path.join(repo.dir, 'deep/er'), { recursive: true });
  for (const cwd of ['deep/er', '.', workspace.path]) execFileSync('/bin/sh', ['-c', workspace.create], { cwd: path.join(repo.dir, cwd), stdio: 'pipe' });
  const dir = path.join(repo.dir, workspace.path);
  fs.writeFileSync(path.join(dir, 'b.txt'), 'b\n');
  repo.git('-C', dir, 'add', '-A');
  repo.git('-C', dir, 'commit', '-q', '-m', 'work');
  const commit = repo.git('-C', dir, 'rev-parse', 'HEAD');

  assert.equal((await submit(key, {})).status, 409, 'it still has to name a commit');
  const sent = await submit(key, { commit: commit.slice(0, 9), branch: workspace.branch });
  assert.deepEqual(sent.body.verification, { state: 'queued', commit: commit.slice(0, 9), waits_for_runner: true });
  assert.equal((await s.call('POST', `/api/tasks/${key}/claim-review`, {}, 'bob')).status, 409);
  assert.equal((await s.call('POST', `/api/tasks/${key}/review`, { verdict: 'accept', feedback: 'ok' }, 'bob')).status, 409);
  assert.equal((await s.call('GET', '/api/projects/PROVE/runner')).body.online, false);

  // One that serves every project but has no folder for this one isn't given the work.
  const runner = { url: s.base, projects: [], name: 'other', workDir, checkTimeoutMinutes: 1, once: true };
  await runRunner(runner, { log: () => {} });
  assert.equal((await get(key)).handoff.repo_unchecked !== undefined, true);

  const log = [];
  await runRunner({ ...runner, name: 'laptop', repos: { PROVE: repo.dir } }, { log: (l) => log.push(l) });
  const proven = await get(key);
  assert.equal(proven.verification.state, 'passed', log.join('\n'));
  assert.equal(proven.verification.commit, commit);
  assert.deepEqual(proven.handoff.files, ['b.txt']);
  assert.equal((await s.call('POST', `/api/tasks/${key}/review`, { verdict: 'accept', feedback: 'ok' }, 'bob')).status, 200);
  await runRunner(runner, { log: () => {} });
  assert.equal((await get(key)).status, 'review', 'the merge waits for the runner that has the code too');
  await runRunner({ ...runner, name: 'laptop', repos: { PROVE: repo.dir } }, { log: (l) => log.push(l) });
  assert.equal((await get(key)).status, 'done', log.join('\n'));
  assert.equal(fs.readFileSync(path.join(repo.dir, 'b.txt'), 'utf8'), 'b\n');
});

test('work that only has to be merged is not accepted before a runner has seen it', async () => {
  const repo = newRepo();
  await project('LAND', { merge_queue: true });
  const { key } = await task('LAND');
  await claim(key);
  repo.git('checkout', '-q', '-b', 'work');
  const commit = repo.commit({ 'b.txt': 'b\n' }, 'work');
  repo.git('checkout', '-q', 'main');
  await submit(key, { commit });
  assert.equal((await s.call('POST', `/api/tasks/${key}/claim-review`, {}, 'bob')).status, 409);
  const early = await s.call('POST', `/api/tasks/${key}/review`, { verdict: 'accept', feedback: 'ok' }, 'bob');
  assert.equal(early.status, 409);
  assert.match(early.body.error, /no runner has looked at its commit/);
  await connect({ LAND: repo.dir });
  await until('the commit', async () => (await get(key)).handoff.commit_sha === commit);
  assert.equal((await s.call('POST', `/api/tasks/${key}/review`, { verdict: 'accept', feedback: 'ok' }, 'bob')).status, 200);
  await until('the merge', async () => (await get(key)).status === 'done');
});

test('moving the code to the board makes up for the skipped checks too', async () => {
  const repo = newRepo();
  await project('MOVED', { checks: [CHECK], verification: true });
  const { key } = await task('MOVED');
  await claim(key);
  const commit = repo.git('rev-parse', 'HEAD');
  assert.equal((await submit(key, { commit })).body.verification.waits_for_runner, true);
  assert.equal((await s.director('PATCH', '/api/projects/MOVED', { repo_source: 'disk', repo_path: repo.dir })).status, 200);
  const queued = await until('the commit', async () => {
    const { verification } = await get(key);
    return !verification.waits_for_runner && verification;
  });
  assert.equal(queued.state, 'queued');
  assert.equal(queued.commit, commit);
});

test('--enable with --repo says that the code is with the runner', async () => {
  const repo = newRepo();
  await s.director('POST', '/api/projects', { key: 'FRESH' });
  await s.director('POST', '/api/projects', { key: 'LOCAL', repo_path: repo.dir });
  const client = runnerClient({ url: s.base, projects: [], name: 'laptop', repos: { FRESH: repo.dir, LOCAL: repo.dir } });
  const fresh = await client.enable('FRESH');
  assert.deepEqual([fresh.repo_source, fresh.merge_queue], ['runner', true]);
  assert.match(enabledMessage(fresh), /its code is read through the runner that has it/);
  assert.equal((await client.enable('LOCAL')).repo_source, 'disk', 'the board has that one itself');
});

test('a job that goes wrong does not tell the board where the code is', async () => {
  const repo = newRepo();
  await project('HUSH', { merge_queue: true, base_branch: 'nope' });
  s.app.kanban.jobs.insert(s.app.kanban.projectRow('HUSH').id, null, 'base');
  await runRunner({ url: s.base, projects: [], repos: { HUSH: repo.dir }, name: 'laptop', workDir, once: true }, { log: () => {} });
  const { body } = await s.call('GET', '/api/projects/HUSH/runner');
  assert.equal(JSON.stringify(body).includes(repo.dir), false, JSON.stringify(body));
});

test('with a runner key, only signed requests are asked or heard', async () => {
  const locked = await startServer({ runnerKey: 'k'.repeat(32) });
  try {
    const repo = newRepo();
    await locked.director('POST', '/api/projects', { key: 'LOCK', repo_source: 'runner' });
    assert.equal((await locked.call('POST', '/api/runner/reads/claim', { projects: 'LOCK' }, 'ann', { role: 'runner' })).status, 403);
    assert.equal(locked.app.kanban.reads.connected('LOCK'), false);
    const stop = new AbortController();
    const running = runRunner({ url: locked.base, projects: [], repos: { LOCK: repo.dir }, name: 'laptop', runnerKey: 'k'.repeat(32), workDir, signal: stop.signal }, { log: () => {} });
    await until('the runner', () => locked.app.kanban.reads.connected('LOCK'));
    assert.equal((await locked.call('GET', '/api/projects/LOCK/repo')).body.ok, true);
    stop.abort();
    await running;
    await until('it to be gone', () => !locked.app.kanban.reads.connected('LOCK'));
  } finally {
    await locked.close();
  }
});

test('the list of repos comes from a file and the command line, and says what is wrong with an entry', async () => {
  const repo = newRepo({ 'sub/a.txt': 'a\n' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-list-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'repos.json');
  fs.writeFileSync(file, JSON.stringify({ _about: 'x', app: repo.dir, sub: path.join(repo.dir, 'sub'), gone: './gone', plain: '.' }));
  const said = [];
  assert.deepEqual(await loadRepos({ file, log: (l) => said.push(l) }), { APP: repo.dir });
  assert.equal(said.length, 3);
  assert.match(said.join('\n'), /SUB: .* is inside the repo .*List its top folder[^]*GONE: there is no [^]*PLAIN: /);
  assert.deepEqual(await loadRepos({ file, flags: { GONE: repo.dir }, log: () => {} }), { APP: repo.dir, GONE: repo.dir });
  await assert.rejects(loadRepos({ file, flags: { NEW: '/nowhere/at/all' }, log: () => {} }), /NEW: there is no/);
  await assert.rejects(loadRepos({ file: path.join(dir, 'other.json') }), /Can't read/);
  assert.deepEqual(parseRepo('app=~/x=y'), ['APP', '~/x=y']);
  assert.throws(() => parseRepo('app'), /--repo takes a project/);
  const opts = parseRunnerArgs(['--repo', 'app=/a', '--repo', 'web=/b', '--repos-file', '/r.json'], {}, {});
  assert.deepEqual([opts.repos, opts.reposFile], [{ APP: '/a', WEB: '/b' }, '/r.json']);
  assert.deepEqual(parseRunnerArgs([], {}, {}).repos, {});
});

test('a runner that stops says so: questions go to another one, or are answered with "nobody" at once', async () => {
  const repo = newRepo();
  await project('LEFT');
  const { reads } = s.app.kanban;
  const as = (name, body) => s.call('POST', '/api/runner/reads/claim', { projects: 'LEFT', ...body }, name, { role: 'runner' });
  const taken = as('one', { wait_seconds: 5 });
  await until('its poll', () => reads.connected('LEFT'));
  const asked = reads.ask('LEFT', 'baseRef', [null]);
  assert.equal((await taken).body.reads.length, 1);
  const second = await connect({ LEFT: repo.dir }, { name: 'two' });
  await until('the other runner', () => reads.machines('LEFT').some((m) => m.name === 'two'));
  await as('one', { leaving: true });
  assert.equal(await asked, 'main', 'the other runner answered');
  await second.stop();
  assert.equal(reads.connected('LEFT'), false);
  const started = Date.now();
  await assert.rejects(reads.ask('LEFT', 'head', ['main']), /No runner that has LEFT's code is connected/);
  assert.ok(Date.now() - started < 1000);
});

test('a loop works in the folder on its own list, and brings the runner that reads it', async () => {
  const repo = newRepo();
  await project('LOOPS', { merge_queue: true });
  await s.call('POST', '/api/projects/LOOPS/loop/start', { goal: 'g', participants: ['zed', 'yan'] });
  const { key } = await task('LOOPS');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-agents-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'zed.mjs'), "import fs from 'node:fs';\nfs.writeFileSync('b.txt', 'b\\n');\nconsole.log('SUMMARY: wrote b');\n");
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify({ agents: { zed: { bin: process.execPath, headless: [path.join(dir, 'zed.mjs'), '{prompt}'], provider: 'zed' } } }));
  const agents = loadAgents({ file: path.join(dir, 'agents.json') });
  const log = [];
  const bridge = (repos) =>
    runAgents({ ...parseBridgeArgs(['LOOPS', '--agents', 'zed', '--once'], {}), url: s.base, waitSeconds: 0, repos, runner: { workDir } }, { agents, log: (tag, m) => log.push(`${tag}: ${m}`) });
  await assert.rejects(bridge({ OTHER: repo.dir }), /LOOPS's code isn't on the board: say where it is on this machine, in repos\.json/);
  await bridge({ LOOPS: repo.dir });
  assert.match(log.join('\n'), /runner: none is running, so the bridge runs one/);
  const sent = await get(key);
  assert.equal(sent.status, 'review', log.join('\n'));
  assert.equal(repo.git('show', `kanban/${key.toLowerCase()}:b.txt`), 'b');
  assert.equal(repo.git('status', '--porcelain'), '', 'the main checkout is untouched');
});
