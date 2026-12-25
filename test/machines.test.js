// Machines on a team board: a runner is its token, and works for that token's team only. docs/design/teams.md, sections 4 and 8.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { MIGRATIONS, openDb } from '../src/db.js';
import { agentEnv } from '../scripts/agents.js';
import { parseRunnerArgs, runRunner } from '../scripts/runner.js';
import { cheapPasswords, startServer } from './helpers.js';
import { CHECK, runnerKit, workDir } from './runner-helpers.js';

const PASSWORD = 'correct horse battery';
cheapPasswords();
const tempDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-machines-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'runner.js');

// A team board whose admin is ann, with the project APP on a real repo. as(headers) asks as someone.
async function team(t, settings = {}) {
  const s = await startServer();
  t.after(() => s.close());
  const kit = runnerKit(() => s);
  const repo = await kit.project('APP', settings);
  const as = (headers) => async (method, url, body) => {
    const res = await fetch(s.base + url, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, cookie: res.headers.get('set-cookie')?.split(';')[0], body: await res.json().catch(() => null) };
  };
  const { cookie } = await as({ 'x-role': 'director' })('POST', '/api/team-mode', { username: 'ann', password: PASSWORD });
  const ann = as({ cookie });
  const token = async (name, more = {}, who = ann, id = 1) => {
    const made = await who('POST', `/api/teams/${id}/tokens`, { name, ...more });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    return Object.assign(as({ authorization: `Bearer ${made.body.token}` }), { id: made.body.id, secret: made.body.token });
  };
  // Does what is queued, as `npm run runner` on that machine would.
  const work = async (machine, more = {}) => {
    const log = [];
    await runRunner({ url: s.base, projects: [], token: machine.secret, name: 'ignored', workDir, checkTimeoutMinutes: 1, once: true, ...more }, { log: (line) => log.push(line) });
    return log;
  };
  // A submission of bot's, on a branch of its own.
  const submit = async (bot, files = { 'a.txt': 'b\n' }) => {
    const { key } = (await ann('POST', '/api/tasks', { project: 'APP', title: 'T', status: 'todo' })).body;
    await bot('POST', `/api/tasks/${key}/claim`, {});
    const commit = kit.commitOn(repo, `kanban/${key.toLowerCase()}`, files);
    const res = await bot('POST', `/api/tasks/${key}/submit`, { summary: 'Done', commit });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return key;
  };
  return { s, ann, as, token, work, submit, repo };
}

test('a machine with a token proves and merges its team’s work', async (t) => {
  const { ann, token, work, submit, repo } = await team(t, { merge_queue: true });
  const [bot, peer] = [await token('ann-claude'), await token('ann-codex')];
  const mac = await token('ann-mac', { kind: 'runner' });
  assert.match(mac.secret, /^kbr_/);
  const key = await submit(bot);
  assert.equal((await ann('GET', '/api/projects/APP/runner')).body.online, false);
  await work(mac);
  const task = (await ann('GET', `/api/tasks/${key}`)).body;
  assert.deepEqual([task.verification.state, task.verification.signed], ['passed', true]);
  assert.equal((await peer('POST', `/api/tasks/${key}/review`, { verdict: 'accept', feedback: 'Looked at it' })).status, 200);
  await work(mac);
  assert.equal((await ann('GET', `/api/tasks/${key}`)).body.status, 'done');
  assert.equal(repo.git('show', 'main:a.txt'), 'b');
  const { online, runner } = (await ann('GET', '/api/projects/APP/runner')).body;
  assert.deepEqual([online, runner.name, runner.signed], [true, 'ann-mac', true], 'the name is the token’s, whatever --name said');
});

test('it reads the code of the projects it lists, and shows up with them', async (t) => {
  const { s, ann, token, repo } = await team(t);
  await ann('PATCH', '/api/projects/APP', { repo_source: 'runner', repo_path: null, verification: false });
  const mac = await token('ann-mac', { kind: 'runner' });
  const listed = async () => (await ann('GET', '/api/teams/1/tokens')).body.tokens.find((x) => x.name === 'ann-mac');
  assert.deepEqual([(await listed()).connected, (await listed()).projects], [false, []]);
  const stop = new AbortController();
  const running = runRunner({ url: s.base, projects: [], repos: { APP: repo.dir }, token: mac.secret, name: 'x', workDir, waitSeconds: 5, signal: stop.signal }, { log: () => {} });
  for (let i = 0; i < 100 && !(await listed()).connected; i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual((await listed()).projects, ['APP']);
  assert.equal((await ann('GET', '/api/projects/APP/repo')).body.base_head.sha, repo.git('rev-parse', 'main'));
  stop.abort();
  await running;
});

test('a machine is never handed another team’s jobs, whatever it is called or asks for', async (t) => {
  const { s, as, token, submit } = await team(t);
  const key = await submit(await token('ann-claude'));
  const mac = await token('mac', { kind: 'runner' });
  // The other team's machine has the same name.
  const { kanban } = s.app;
  const theirs = kanban.teams.create({ name: 'Theirs' }).id;
  const oz = kanban.teams.createUser({ username: 'oz' });
  kanban.teams.setRole(theirs, oz.id, 'admin');
  const other = as({ authorization: `Bearer ${kanban.tokens.create(theirs, { name: 'mac', kind: 'runner' }, oz.id).token}` });
  assert.equal((await other('POST', '/api/runner/claim', {})).body.job, null);
  assert.equal((await other('POST', '/api/runner/claim', { projects: ['APP'] })).status, 404);
  assert.equal((await other('POST', '/api/runner/claim', { repos: ['APP'] })).body.job, null);
  assert.deepEqual((await other('POST', '/api/runner/reads/claim', { projects: ['APP'] })).body, { reads: [], unknown: ['APP'] });
  const { job } = (await mac('POST', '/api/runner/claim', {})).body;
  assert.equal(job.task.key, key);
  assert.equal((await other('POST', `/api/runner/jobs/${job.id}/heartbeat`)).status, 404);
  assert.equal((await other('POST', `/api/runner/jobs/${job.id}/finish`, { status: 'passed', checks: [{ name: CHECK.name, passed: true }] })).status, 404);
  assert.equal((await mac('POST', `/api/runner/jobs/${job.id}/heartbeat`)).status, 200);
  // Seeing to jobs whose runner died covers every team, also when it's another team's runner that asks.
  kanban.db.prepare("UPDATE runner_jobs SET heartbeat_at = '2026-01-01', attempts = 5").run();
  assert.equal((await other('POST', '/api/runner/claim', {})).status, 200);
  assert.equal(kanban.db.prepare('SELECT status FROM runner_jobs').get().status, 'failed');
});

test('only a machine’s token can report results, and it can’t do anything else', async (t) => {
  const { ann, as, token, submit } = await team(t);
  const bot = await token('ann-claude');
  const key = await submit(bot);
  // What was enough on a personal board.
  assert.equal((await as({ 'x-role': 'runner', 'x-agent': 'runner' })('POST', '/api/runner/claim', {})).status, 401);
  assert.equal((await bot('POST', '/api/runner/claim', {})).status, 403);
  assert.match((await ann('POST', '/api/runner/claim', {})).body.error, /Team settings, under Machines/);
  const mac = await token('ann-mac', { kind: 'runner' });
  assert.equal((await mac('POST', `/api/tasks/${key}/review`, { verdict: 'accept' })).status, 403);
  assert.equal((await mac('GET', '/api/tasks')).status, 403);
  assert.deepEqual((await mac('GET', '/api/auth')).body.runner, { name: 'ann-mac', owner: 'ann' });
  // It isn't an agent, so it has no vendor and nobody waits for its review.
  assert.equal((await ann('POST', '/api/teams/1/tokens', { name: 'x', kind: 'runner', vendor: 'openai' })).status, 400);
  assert.equal((await ann('PATCH', `/api/tokens/${mac.id}`, { vendor: 'openai' })).status, 400);
  assert.equal((await ann('POST', '/api/teams/1/tokens', { name: 'x', kind: 'person' })).status, 400);
  assert.equal((await ann('POST', '/api/teams/1/tokens', { name: 'ANN-mac' })).status, 409, 'an agent can’t have its name');
});

test('a revoked or replaced machine token stops at once, also while the runner waits', async (t) => {
  const { ann, token, as } = await team(t);
  const mac = await token('ann-mac', { kind: 'runner' });
  const spare = await token('ann-server', { kind: 'runner' });
  const waiting = mac('POST', '/api/runner/claim', { wait_seconds: 30 });
  await new Promise((r) => setTimeout(r, 100));
  const secret = (await ann('POST', `/api/tokens/${mac.id}/replace`)).body.token;
  assert.match(secret, /^kbr_/);
  assert.equal((await waiting).status, 401);
  assert.equal((await mac('POST', '/api/runner/claim', {})).status, 401);
  const again = as({ authorization: `Bearer ${secret}` });
  assert.equal((await again('POST', '/api/runner/claim', {})).status, 200);
  assert.equal((await ann('DELETE', `/api/tokens/${mac.id}`)).status, 200);
  assert.equal((await again('POST', '/api/runner/claim', {})).status, 401);
  assert.equal((await spare('POST', '/api/runner/claim', {})).status, 200);
  assert.equal((await ann('GET', '/api/projects/APP/runner')).body.runner.name, 'ann-server');
});

test('a team’s open pages hear at once when its people or tokens change, and nobody else does', async (t) => {
  const { s, ann, as, token } = await team(t);
  const signIn = async (headers) => (await as(headers)('POST', '/api/session', { username: 'ann', password: PASSWORD })).cookie;
  const heard = [];
  const req = http.get(`${s.base}/api/events`, { headers: { cookie: await signIn({}) } }, (res) => res.on('data', (d) => heard.push(...[...String(d).matchAll(/^data: (.*)$/gm)].map((m) => JSON.parse(m[1])))));
  t.after(() => req.destroy());
  await new Promise((r) => req.on('response', r));
  const count = async (what) => {
    heard.length = 0;
    await what();
    await new Promise((r) => setTimeout(r, 30));
    return heard.filter((e) => e.type === 'team.changed').length;
  };
  let mac;
  let invite;
  assert.equal(await count(async () => (mac = await token('ann-mac', { kind: 'runner' }))), 1);
  assert.ok((await count(() => mac('POST', '/api/runner/claim', {}))) >= 1, 'it connected');
  assert.equal(await count(() => mac('POST', '/api/runner/claim', {})), 0, 'it still is');
  assert.equal(await count(async () => (invite = (await ann('POST', '/api/teams/1/invites', {})).body)), 1);
  assert.equal(await count(() => ann('DELETE', `/api/teams/1/invites/${invite.id}`)), 1);
  assert.equal(await count(() => ann('PATCH', '/api/teams/1', { name: 'Crew' })), 1);
  assert.equal(await count(() => ann('DELETE', `/api/tokens/${mac.id}`)), 1);
  const theirs = s.app.kanban.teams.create({ name: 'Theirs' }).id;
  assert.equal(await count(() => s.app.kanban.teams.rename(theirs, { name: 'Others' })), 0);
  assert.equal(JSON.stringify(heard).includes('kbr_'), false);
});

test('the runner takes its token from its own variable, and keeps it from what it starts', async (t) => {
  const { s } = await team(t);
  assert.equal(parseRunnerArgs([], { KANBAN_RUNNER_TOKEN: 'kbr_a' }, {}).token, 'kbr_a');
  assert.equal(parseRunnerArgs(['--token', 'kbr_b'], { KANBAN_RUNNER_TOKEN: 'kbr_a' }, {}).token, 'kbr_b');
  assert.deepEqual(agentEnv({ A: '1' }, { KANBAN_RUNNER_TOKEN: 'x', KANBAN_RUNNER_KEY: 'x', KANBAN_TOKEN_ANN: 'x', KANBAN_URL: 'u' }), { KANBAN_URL: 'u', A: '1' });
  // Without one, it says what to do instead of trying for ever.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('KANBAN_') && name !== 'NODE_TEST_CONTEXT'));
  const run = (args) => new Promise((resolve) => execFile(process.execPath, [SCRIPT, '--url', s.base, '--once', ...args], { env: { ...env, KANBAN_RUNNER_TOKEN: '' } }, (err, stdout, stderr) => resolve({ code: err?.code ?? 0, stderr })));
  const repos = path.join(tempDir(t), 'repos.json');
  fs.writeFileSync(repos, '{}');
  const out = await run(['--repos-file', repos]);
  assert.equal(out.code, 1);
  assert.match(out.stderr, /team board: this machine needs a token of its own/);
});

test('runners from before the upgrade are kept', (t) => {
  const file = path.join(tempDir(t), 'kanban.db');
  const before = openDb(file, { migrations: MIGRATIONS.slice(0, MIGRATIONS.findIndex((m) => String(m).includes('runners_new'))) });
  before.prepare("INSERT INTO runners (name, projects, signed, last_seen_at) VALUES ('runner', '[\"APP\"]', 1, '2026-01-01')").run();
  before.close();
  const db = openDb(file);
  assert.deepEqual({ ...db.prepare('SELECT * FROM runners').get() }, { name: 'runner', token_id: null, projects: '["APP"]', signed: 1, last_seen_at: '2026-01-01', lists: 0 });
  assert.throws(() => db.prepare("INSERT INTO runners (name, last_seen_at) VALUES ('runner', 'x')").run(), /UNIQUE/);
  db.close();
});
