// The host runner verifying submissions: a real board, a real git repo, and scripts/runner.js.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { startServer, tempRepo } from './helpers.js';
import { runnerKit, workDir } from './runner-helpers.js';
import { childEnv, parseRunnerArgs, readEnvFile, runCommand, runRunner, runnerClient, testChanges } from '../scripts/runner.js';
import { signedHeaders, verifySignature } from '../src/runner-auth.js';

let s;
const { project, run, get, comments, work, review } = runnerKit(() => s);
before(async () => {
  s = await startServer();
});
after(async () => {
  await s.close();
  fs.rmSync(workDir, { recursive: true, force: true });
});

test('work is reviewed and accepted only once the runner has seen its commit pass', async () => {
  const repo = await project('PASS');
  const { key, commit, task } = await work(repo, 'PASS', { 'b.txt': 'b\n' });
  assert.equal(task.verification.state, 'queued');
  assert.equal((await s.call('POST', `/api/tasks/${key}/claim-review`, {}, 'bob')).status, 409);
  assert.equal((await review(key, 'accept')).status, 409);

  await run('PASS');
  const verified = await get(key);
  assert.equal(verified.verification.state, 'passed');
  assert.equal(verified.verification.commit, commit);
  assert.equal(verified.verification.signed, false);
  assert.equal(verified.handoff.checks[0].verified, true);
  assert.equal((await review(key, 'accept')).body.status, 'done');
  assert.equal(repo.git('worktree', 'list').split('\n').length, 1, 'the checkout is gone');
});

test('a false "passed" is caught, comes back with the output, and is on record', async () => {
  const repo = await project('LIE');
  const { key } = await work(repo, 'LIE', { 'ok.txt': 'broken by me\n' });
  await run('LIE');
  const back = await get(key);
  assert.equal(back.status, 'todo');
  assert.equal(back.assignee, 'ann');
  const said = await comments(key);
  assert.match(said, /Sent back by the runner/);
  assert.match(said, /broken by me/);
  assert.match(said, /reported "test" as passed/);
  const { body: activity } = await s.call('GET', '/api/activity?project=LIE');
  const failed = (activity.activity ?? activity).find((a) => a.action === 'verify_failed');
  assert.deepEqual(failed.detail.claimed_passed, ['test']);
});

test('uncommitted files do not count: the checkout has only the commit', async () => {
  const repo = await project('CLEAN', { checks: [{ name: 'test', command: 'test -f new.txt', required: true }] });
  fs.writeFileSync(path.join(repo.dir, 'new.txt'), 'only on my disk');
  const { key } = await work(repo, 'CLEAN', { 'b.txt': 'b\n' });
  await run('CLEAN');
  assert.equal((await get(key)).status, 'todo');
});

test('a submission needs a commit, or no_code, which the reviewer is told about', async () => {
  await project('NOCODE');
  const { key } = (await s.call('POST', '/api/tasks', { project: 'NOCODE', title: 'Spike', status: 'todo' })).body;
  await s.call('POST', `/api/tasks/${key}/claim`, {}, 'ann');
  assert.equal((await s.call('POST', `/api/tasks/${key}/submit`, { summary: 'x' }, 'ann')).status, 409);
  assert.equal((await s.call('POST', `/api/tasks/${key}/submit`, { summary: 'x', no_code: true, commit: 'main' }, 'ann')).status, 400);
  const res = await s.call('POST', `/api/tasks/${key}/submit`, { summary: 'x', no_code: true }, 'ann');
  assert.equal(res.body.verification.state, 'not_needed');
  assert.equal((await s.call('POST', `/api/tasks/${key}/review`, { verdict: 'accept' }, 'bob')).status, 400, 'accepting needs a reason');
  assert.equal((await review(key, 'accept')).body.status, 'done');
});

test('a runner that dies loses its job, and a late result is refused', async () => {
  const repo = await project('DEAD');
  const { key } = await work(repo, 'DEAD', { 'b.txt': 'b\n' });
  const client = runnerClient({ url: s.base, projects: ['DEAD'], name: 'gone' });
  const job = await client.claim(0);
  assert.equal(job.task.key, key);
  s.app.kanban.db.prepare("UPDATE runner_jobs SET heartbeat_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(job.id);
  assert.equal(await client.claim(0), null, 'it goes back in the queue, after a pause');
  await assert.rejects(client.finish(job.id, { status: 'passed', checks: [{ name: 'test', passed: true }] }), /stop working on it/);
  s.app.kanban.db.prepare('UPDATE runner_jobs SET not_before = NULL WHERE id = ?').run(job.id);
  await run('DEAD');
  assert.equal((await get(key)).verification.state, 'passed');
});

test('a board that says to come back later gets the result after all', async () => {
  const repo = await project('AWAY');
  const { key } = await work(repo, 'AWAY', { 'b.txt': 'b\n' });
  const opts = { url: s.base, projects: ['AWAY'], name: 'r', workDir, checkTimeoutMinutes: 1, repos: {}, once: true };
  const client = runnerClient(opts);
  let sent = 0;
  await runRunner(opts, { log: () => {}, client: { ...client, finish: (...a) => (sent++ ? client.finish(...a) : Promise.reject(Object.assign(new Error('HTTP 503'), { status: 503 }))) } });
  assert.deepEqual([sent, (await get(key)).verification.state], [2, 'passed']);
});

test('a runner that starts while the board isn’t ready waits for it, but not for one that refuses it', async () => {
  let status = 503;
  const repo = tempRepo();
  repo.commit({ 'a.txt': 'a\n' });
  const board = http.createServer((req, res) => res.writeHead(status, { 'content-type': 'application/json' }).end('{"error":"This board has no sign-in yet"}'));
  await new Promise((r) => board.listen(0, '127.0.0.1', r));
  const start = () => {
    const child = spawn(process.execPath, ['scripts/runner.js', 'APP', '--url', `http://127.0.0.1:${board.address().port}`, '--repo', `APP=${repo.dir}`], { stdio: ['ignore', 'pipe', 'pipe'] });
    let said = '';
    for (const out of [child.stdout, child.stderr]) out.on('data', (d) => (said += d));
    const ended = new Promise((r) => child.on('exit', () => r('ended')));
    return { child, ended, said: () => said };
  };
  try {
    const patient = start();
    for (let i = 0; i < 100 && !/trying again/.test(patient.said()); i++) await new Promise((r) => setTimeout(r, 100));
    assert.match(patient.said(), /Can't reach the board at .*no sign-in yet.*trying again/);
    assert.equal(patient.child.exitCode, null);
    patient.child.kill('SIGKILL');
    status = 401;
    assert.equal(await start().ended, 'ended');
  } finally {
    board.close();
    board.closeAllConnections();
    repo.remove();
  }
});

test('a runner started for a loop ends with it, even one that is over before it gets to look', async () => {
  const repo = await project('ENDS');
  await s.call('POST', '/api/projects/ENDS/loop/start', { goal: 'g', participants: ['ann', 'bob'] });
  const stop = new AbortController();
  const until = (extra) => run('ENDS', s, { once: false, waitSeconds: 0, untilLoopEnds: true, signal: stop.signal, ...extra });
  const { key } = await work(repo, 'ENDS', { 'b.txt': 'b\n' });
  await s.call('PATCH', '/api/projects/ENDS/loop', { status: 'stopped' });
  await until();
  assert.equal((await get(key)).verification.state, 'passed');
  // Not started yet isn't over.
  const early = until({ projects: ['ENDS'] });
  const first = await Promise.race([early.then(() => 'ended'), new Promise((r) => setTimeout(r, 200, 'waiting'))]);
  stop.abort();
  await early;
  assert.equal(first, 'waiting');
});

test('a pass needs a passing result for every check it was given', async () => {
  const repo = await project('PART');
  await work(repo, 'PART', { 'b.txt': 'b\n' });
  const client = runnerClient({ url: s.base, projects: ['PART'], name: 'sloppy' });
  const job = await client.claim(0);
  await assert.rejects(client.finish(job.id, { status: 'passed', checks: [] }), /"test"/);
  await assert.rejects(client.finish(job.id, { status: 'passed', checks: [{ name: 'test', passed: false }] }), /"test"/);
});

test('with a runner key, only signed requests take jobs and report results', async () => {
  const locked = await startServer({ runnerKey: 'secret' });
  try {
    const repo = await project('SIGN', {}, locked);
    const { key } = await work(repo, 'SIGN', { 'b.txt': 'b\n' }, { server: locked });
    assert.equal((await locked.call('POST', '/api/runner/claim', {}, 'ann', { role: 'runner' })).status, 403);
    assert.equal((await locked.call('POST', '/api/runner/claim', {}, 'ann', { role: 'director' })).status, 403);
    await assert.rejects(run('SIGN', locked, { runnerKey: 'wrong' }), /Only the runner/);
    await run('SIGN', locked, { runnerKey: 'secret' });
    const { verification } = await get(key, locked);
    assert.equal(verification.state, 'passed');
    assert.equal(verification.signed, true);
  } finally {
    await locked.close();
  }
});

test('without a runner key, agents still cannot post results as themselves', async () => {
  assert.equal((await s.call('POST', '/api/runner/claim', {}, 'ann')).status, 403);
});

test('a signature covers the method, path, body and time', () => {
  const at = Date.now();
  const req = { method: 'POST', path: '/api/runner/claim', body: '{}' };
  const h = signedHeaders('k', req, at);
  const got = { ...req, timestamp: h['X-Runner-Timestamp'], signature: h['X-Runner-Signature'] };
  assert.equal(verifySignature('k', got, at), true);
  assert.equal(verifySignature('k', { ...got, body: '{"a":1}' }, at), false);
  assert.equal(verifySignature('k', { ...got, path: '/api/runner/jobs/1/finish' }, at), false);
  assert.equal(verifySignature('k2', got, at), false);
  assert.equal(verifySignature('k', got, at + 10 * 60_000), false);
  assert.equal(verifySignature('k', { ...got, signature: 'zz' }, at), false);
});

test('verification and the merge queue need a repo', async () => {
  assert.equal((await s.director('POST', '/api/projects', { key: 'NOREPO', name: 'x', verification: true })).status, 400);
  assert.equal((await s.director('POST', '/api/projects', { key: 'NOREPO', name: 'x', merge_queue: true })).status, 400);
});

test("verification can't be on with nothing to run, and says so when no check covers a change", async () => {
  const repo = await project('EMPTY', { checks: [{ name: 'ui', command: 'true', required_when_paths: ['ui/**'] }] });
  const refused = await s.director('PATCH', '/api/projects/EMPTY', { checks: [{ name: 'x', command: 'true' }] });
  assert.equal(refused.status, 400);
  assert.match(refused.body.error, /at least one check that is required/);
  await s.call('POST', '/api/projects/EMPTY/loop/start', { goal: 'g', participants: ['ann', 'bob'] });
  const { key } = await work(repo, 'EMPTY', { 'b.txt': 'b\n' });
  await run('EMPTY');
  const turn = (await s.call('POST', '/api/projects/EMPTY/loop/next', { agent: 'bob' }, 'bob')).body;
  assert.equal(turn.task.key, key);
  assert.match(turn.instructions, /the runner ran nothing/);
});

test('the setup command runs first, and its failure is reported as one', async () => {
  const repo = await project('SETUP', { setup_command: 'echo made > made.txt', checks: [{ name: 'test', command: 'cat made.txt', required: true }] });
  const { key } = await work(repo, 'SETUP', { 'b.txt': 'b\n' });
  await run('SETUP');
  assert.equal((await get(key)).verification.state, 'passed');
  await s.director('PATCH', '/api/projects/SETUP', { setup_command: 'echo no network; exit 3' });
  const { key: next } = await work(repo, 'SETUP', { 'c.txt': 'c\n' });
  await run('SETUP');
  assert.match(await comments(next), /setup command failed[\s\S]*no network/);
});

test('a check that hangs is stopped with everything it started', async () => {
  const mark = path.join(workDir, 'late');
  const began = Date.now();
  const out = await runCommand(`(sleep 1; touch '${mark}') & sleep 30`, workDir, { timeoutMs: 200 });
  assert.equal(out.passed, false);
  assert.equal(out.timed_out, true);
  await new Promise((r) => setTimeout(r, 1200));
  // At about 200 ms its shell went on when the "sleep" was killed, and at 1000 or later it wasn't ended at all (KB-91).
  const wrote = fs.existsSync(mark) && Math.round(fs.statSync(mark).mtimeMs - began);
  assert.equal(wrote, false, `it still wrote its file, ${wrote} ms after the start. The output: ${out.output_tail}`);
});

test("the checks don't see the board's keys", () => {
  const env = childEnv({ PATH: '/bin', KANBAN_API_KEY: 'a', KANBAN_RUNNER_KEY: 'b', DIRECTOR_KEY: 'c', RUNNER_KEY: 'd', API_KEY: 'e', HOME: '/h' });
  assert.deepEqual(env, { PATH: '/bin', HOME: '/h', CI: '1' });
});

test('tests that were removed or thinned out are listed for the reviewer', async () => {
  const repo = tempRepo();
  const from = repo.commit({ 'test/a.test.js': '1\n2\n3\n', 'src/a.js': '1\n2\n', 'test/b.test.js': 'x\n', 'src/latest.js': '1\n' });
  const to = repo.commit({ 'test/a.test.js': '1\n', 'src/a.js': '1\n', 'test/b.test.js': null, 'src/latest.js': '' });
  assert.deepEqual(await testChanges(repo.dir, from, to), [
    { file: 'test/a.test.js', added: 0, removed: 2 },
    { file: 'test/b.test.js', added: 0, removed: 1, deleted: true },
  ]);
  repo.remove();
});

test('settings come from flags, then the environment, then .env', () => {
  const file = path.join(workDir, 'env');
  fs.writeFileSync(file, '# KANBAN_API_KEY=no\nKANBAN_PORT=9000\nKANBAN_RUNNER_KEY="from file"\n');
  const env = readEnvFile(file);
  assert.deepEqual(env, { KANBAN_PORT: '9000', KANBAN_RUNNER_KEY: 'from file' });
  assert.equal(parseRunnerArgs([], {}, env).url, 'http://localhost:9000');
  assert.equal(parseRunnerArgs([], { KANBAN_RUNNER_KEY: 'env' }, env).runnerKey, 'env');
  assert.deepEqual(parseRunnerArgs(['app', '--runner-key', 'flag', '--once'], {}, env).projects, ['APP']);
  assert.throws(() => parseRunnerArgs(['--bogus'], {}, env), /Unknown option/);
});
