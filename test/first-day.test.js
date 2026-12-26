// The faults that somebody meets on their first day: what the board says when something isn't set up, and what it does then.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { startServer, tempRepo } from './helpers.js';
import { GitReader } from '../src/git.js';
import { answerRead } from '../src/repo-reads.js';
import { loadAgents } from '../scripts/agents.js';
import { parseBridgeArgs, runAgents } from '../scripts/loop-bridge.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-first-day-'));
const repo = tempRepo();
const head = repo.commit({ 'README.md': 'x' }, 'base');
let s;
before(async () => {
  s = await startServer();
});
after(() => {
  repo.remove();
  fs.rmSync(dir, { recursive: true, force: true });
  return s.close();
});

const project = (key, extra = {}) => s.director('POST', '/api/projects', { key, name: key, ...extra });
const loopOf = async (key) => (await s.call('GET', `/api/projects/${key}/loop`)).body;
const age = (key, minutes) => {
  const at = new Date(Date.now() - minutes * 60_000).toISOString();
  const db = s.app.kanban.db;
  const { id } = db.prepare('SELECT id FROM projects WHERE key = ?').get(key);
  db.prepare('UPDATE activity SET created_at = ? WHERE project_id = ?').run(at, id);
  db.prepare('UPDATE project_loops SET started_at = ?, resumed_at = ? WHERE project_id = ?').run(at, at, id);
};

test('--enable refuses a project without a required check, and changes nothing', async () => {
  await project('BARE', { repo_path: repo.dir });
  const file = path.join(dir, 'agents.json');
  fs.writeFileSync(file, JSON.stringify({ agents: { zed: { bin: process.execPath, headless: ['-e', '0', '{prompt}'], provider: 'zed' } } }));
  const run = (args) => runAgents({ ...parseBridgeArgs([...args, '--agents', 'zed', '--enable', '--dry-run'], {}), url: s.base }, { agents: loadAgents({ file }), log: () => {} });
  await assert.rejects(run(['BARE']), /BARE has no required check.*nothing run on it.*Project settings/);
  const after = (await s.call('GET', '/api/projects/BARE')).body;
  assert.deepEqual([after.hands_off, after.merge_queue, after.verification], [false, false, false]);

  await s.director('PATCH', '/api/projects/BARE', { checks: [{ name: 'test', command: 'true', required: true }] });
  await run(['BARE']).catch((err) => assert.doesNotMatch(err.message, /required check/));
  assert.equal((await s.call('GET', '/api/projects/BARE')).body.verification, true);
});

test('a loop that no agent ever joins pauses after stuck_minutes; one that was joined, and a lead, go on', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const board = await startServer();
  t.after(() => board.close());
  const at = (key) => {
    const when = new Date(Date.now() - 31 * 60_000).toISOString();
    const db = board.app.kanban.db;
    const { id } = db.prepare('SELECT id FROM projects WHERE key = ?').get(key);
    db.prepare('UPDATE activity SET created_at = ? WHERE project_id = ?').run(when, id);
    db.prepare('UPDATE project_loops SET started_at = ?, resumed_at = ? WHERE project_id = ?').run(when, when, id);
  };
  const start = async (key, extra = {}) => {
    await board.director('POST', '/api/projects', { key, name: key, hands_off: true });
    const res = await board.director('POST', `/api/projects/${key}/loop/start`, { goal: 'g', participants: ['ann', 'bob'], ...extra });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  };
  const state = async (key) => (await board.call('GET', `/api/projects/${key}/loop`)).body;
  await start('NOBODY');
  await start('NEW');
  await start('JOINED');
  await start('LEAD', { mode: 'lead' });
  await board.call('POST', '/api/projects/JOINED/loop/next', { agent: 'ann' }, 'ann');
  for (const key of ['NOBODY', 'JOINED', 'LEAD']) at(key);
  t.mock.timers.tick(60_000);
  const nobody = await state('NOBODY');
  assert.equal(nobody.status, 'paused');
  assert.match(nobody.stop_reason, /^Stuck for 30 minutes\. No agent has joined: none has asked for a turn since the loop was started\. .*npm run loop -- NOBODY/);
  for (const key of ['NEW', 'JOINED', 'LEAD']) assert.equal((await state(key)).status, 'running', key);
});

// A board of its own with loops that were resumed 31 minutes ago and that no agent has asked for a turn since. tick() lets it look.
async function resumedBoard(t) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const board = await startServer();
  t.after(() => board.close());
  const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  const db = () => board.app.kanban.db;
  const idOf = (key) => db().prepare('SELECT id FROM projects WHERE key = ?').get(key).id;
  const ok = async (request) => {
    const res = await request;
    assert.ok(res.status < 300, JSON.stringify(res.body));
    return res.body;
  };
  const post = (url, body, agent) => ok(board.call('POST', url, body, agent));
  return {
    db,
    idOf,
    ago,
    post,
    director: (key, patch) => ok(board.director('PATCH', `/api/projects/${key}/loop`, patch)),
    start: async (key) => {
      await ok(board.director('POST', '/api/projects', { key, name: key, hands_off: true }));
      await ok(board.director('POST', `/api/projects/${key}/loop/start`, { goal: 'g', participants: ['ann', 'bob'] }));
    },
    // A task that ann submitted, in Review.
    submitted: async (key) => {
      const task = (await post('/api/tasks', { project: key, title: 'T', status: 'todo' })).key;
      await post(`/api/tasks/${task}/claim`, {}, 'ann');
      await post(`/api/tasks/${task}/submit`, { summary: 'did it' }, 'ann');
      return task;
    },
    resume: async (key) => {
      await ok(board.director('PATCH', `/api/projects/${key}/loop`, { status: 'paused' }));
      await ok(board.director('PATCH', `/api/projects/${key}/loop`, { status: 'running' }));
      db().prepare('UPDATE activity SET created_at = ? WHERE project_id = ?').run(ago(31), idOf(key));
      db().prepare("UPDATE project_loops SET started_at = ?, resumed_at = ?, seen = '{}' WHERE project_id = ?").run(ago(31), ago(31), idOf(key));
    },
    tick: () => t.mock.timers.tick(60_000),
    loop: async (key) => (await board.call('GET', `/api/projects/${key}/loop`)).body,
  };
}

test('a resumed loop isn’t paused while a reviewer holds its claim; a claim that ran out holds nothing', async (t) => {
  const b = await resumedBoard(t);
  const claimed = async (key) => {
    await b.start(key);
    const task = await b.submitted(key);
    await b.post(`/api/tasks/${task}/claim-review`, {}, 'bob');
    await b.resume(key);
    b.db().prepare("UPDATE tasks SET review_claimed_at = ? WHERE project_id = ? AND status = 'review'").run(b.ago(31), b.idOf(key));
    return task;
  };
  // Claimed 31 minutes ago, past claim_ttl_minutes, but held by a heartbeat of 60.
  const long = await claimed('LONG');
  await b.post(`/api/tasks/${long}/heartbeat`, { minutes: 60 }, 'bob');
  // A beat a minute ago, as a bridge sends them.
  const beating = await claimed('BEAT');
  await b.post(`/api/tasks/${beating}/heartbeat`, {}, 'bob');
  await claimed('GONE');
  b.tick();
  for (const key of ['LONG', 'BEAT']) assert.equal((await b.loop(key)).status, 'running', key);
  assert.equal((await b.loop('GONE')).status, 'paused');
});

test('a resumed loop isn’t paused while the completion is audited, until the audit is given back or takes too long', async (t) => {
  const b = await resumedBoard(t);
  const audited = async (key) => {
    await b.start(key);
    await b.post(`/api/projects/${key}/loop/complete`, { summary: 'all done' }, 'ann');
    assert.equal((await b.post(`/api/projects/${key}/loop/next`, { agent: 'bob' }, 'bob')).action, 'verify_completion');
  };
  await audited('AUDIT');
  await audited('BACK');
  await audited('SLOW');
  await b.post('/api/projects/BACK/loop/release', {}, 'bob');
  for (const key of ['AUDIT', 'BACK', 'SLOW']) await b.resume(key);
  b.db().prepare("UPDATE project_loops SET completion_proposal = json_set(completion_proposal, '$.audit.at', ?) WHERE project_id = ?").run(b.ago(91), b.idOf('SLOW'));
  b.tick();
  assert.equal((await b.loop('AUDIT')).status, 'running');
  for (const key of ['BACK', 'SLOW']) assert.equal((await b.loop(key)).status, 'paused', key);
  await b.post('/api/projects/AUDIT/loop/verify', { verdict: 'accept', feedback: 'yes' }, 'bob');
  assert.equal((await b.loop('AUDIT')).status, 'completed');
});

test('a loop whose agents are all out of usage waits for them, and goes on when one is back', async (t) => {
  const b = await resumedBoard(t);
  // back: minutes from now until the agents said that they would be back.
  const out = async (key, back) => {
    await b.start(key);
    await b.submitted(key);
    for (const agent of ['ann', 'bob']) await b.post(`/api/projects/${key}/loop/resting`, { agent, until: new Date(Date.now() + 60_000).toISOString() }, agent);
    await b.resume(key);
    const until = new Date(Date.now() + back * 60_000).toISOString();
    for (const agent of ['ann', 'bob']) b.db().prepare(`UPDATE project_loops SET out_of_usage = json_set(out_of_usage, '$.${agent}.until', ?) WHERE project_id = ?`).run(until, b.idOf(key));
  };
  await out('OUT', 120);
  await out('DUE', -5); // Due back, and not asked yet.
  await out('LOST', -31); // Never came back.
  b.tick();
  for (const key of ['OUT', 'DUE']) assert.equal((await b.loop(key)).status, 'running', key);
  assert.equal((await b.loop('LOST')).status, 'paused');
  const turn = await b.post('/api/projects/OUT/loop/next', { agent: 'bob' }, 'bob');
  assert.equal(turn.action, 'review', JSON.stringify(turn));
});

test('a loop that is started afresh forgets who was out; one that is restarted while it runs still waits for them', async (t) => {
  const b = await resumedBoard(t);
  const restarted = async (key, { stop }) => {
    await b.start(key);
    await b.post(`/api/projects/${key}/loop/resting`, { agent: 'ann', until: new Date(Date.now() + 5 * 86_400_000).toISOString() }, 'ann');
    if (stop) await b.director(key, { status: 'stopped' });
    await b.post(`/api/projects/${key}/loop/start`, { reset_iterations: true }, 'ann');
    b.db().prepare('UPDATE activity SET created_at = ? WHERE project_id = ?').run(b.ago(31), b.idOf(key));
    b.db().prepare("UPDATE project_loops SET started_at = ?, resumed_at = ?, seen = '{}' WHERE project_id = ?").run(b.ago(31), b.ago(31), b.idOf(key));
  };
  await restarted('FRESH', { stop: true });
  await restarted('RUNS', { stop: false });
  b.tick();
  assert.equal((await b.loop('FRESH')).status, 'paused');
  assert.equal((await b.loop('RUNS')).status, 'running');
});

test('in a container without a mounted folder of repos, a repo_path says how to mount one', async (t) => {
  t.after(() => {
    delete process.env.KANBAN_DOCKER;
    delete process.env.KANBAN_REPOS;
  });
  process.env.KANBAN_DOCKER = '1';
  process.env.KANBAN_REPOS = '';
  const res = await project('DOCK', { repo_path: '/Users/someone/code/app' });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /isn't visible to the board server.*container.*KANBAN_REPOS=.*\.env.*docker compose up -d/);
  assert.match(fs.readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8'), /KANBAN_DOCKER=1/);
});

test('npm start with the port taken says how to choose another, without a stack trace', async () => {
  const taken = net.createServer();
  await new Promise((resolve) => taken.listen(0, '127.0.0.1', resolve));
  const { port } = taken.address();
  const env = { ...process.env, PORT: String(port), HOST: '127.0.0.1', DB_PATH: path.join(dir, 'port.db'), BACKUP_HOURS: '0', TLS_CERT: '', TLS_KEY: '' };
  const out = await new Promise((resolve) =>
    execFile(process.execPath, [new URL('../src/index.js', import.meta.url).pathname], { env, cwd: dir, timeout: 10_000 }, (err, stdout, stderr) => resolve({ code: err?.code, stderr })),
  );
  taken.close();
  assert.equal(out.code, 1);
  assert.match(out.stderr, new RegExp(`Port ${port} is taken.*PORT=\\d+ npm start`));
  assert.doesNotMatch(out.stderr, /\n\s+at /);
});

test('when git itself fails, a submit is not told that its commit doesn’t exist', async (t) => {
  await project('GIT', { repo_path: repo.dir });
  const { key } = (await s.call('POST', '/api/tasks', { project: 'GIT', title: 'T', status: 'todo' })).body;
  await s.call('POST', `/api/tasks/${key}/claim`, {}, 'ann');
  // Fails as git does on a repo it can't read, only when asked for a commit.
  const broken = path.join(dir, 'broken-git');
  fs.writeFileSync(broken, '#!/bin/sh\ncase "$*" in *--verify*) echo "fatal: detected dubious ownership" >&2; exit 128;; esac\nexec git "$@"\n', { mode: 0o755 });
  // A Mac looks at a new program before it runs it the first time, which on a busy one can outlast the time git gets. So that happens here.
  execFileSync(broken, ['--version']);
  GitReader.binary = broken;
  t.after(() => (GitReader.binary = 'git'));
  for (const work of [{ commit: head }, { branch: 'main' }]) {
    const res = await s.call('POST', `/api/tasks/${key}/submit`, { summary: 'did it', ...work }, 'ann');
    assert.equal(res.status, 409);
    assert.match(res.body.error, /couldn't ask git about .*dubious ownership/);
    assert.doesNotMatch(res.body.error, /doesn't exist|fix the SHA/);
  }
  // A runner that reads the repo for the board says that it couldn't, not that there is no such commit.
  await assert.rejects(answerRead(repo.dir, { op: 'resolve', args: [head] }), /dubious ownership/);
  GitReader.binary = 'git';
  assert.equal(await answerRead(repo.dir, { op: 'resolve', args: ['0'.repeat(40)] }), null);
  const res = await s.call('POST', `/api/tasks/${key}/submit`, { summary: 'did it', commit: '0'.repeat(40) }, 'ann');
  assert.match(res.body.error, /doesn't exist in the project repo/);
});
