// A machine that sleeps, and agents that can't work for reasons of their own (KB-112). Nothing here makes a machine sleep: the clock is
// moved on, which is all that a program sees of it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { askSignIn, cutOffBy, loadAgents } from '../scripts/agents.js';
import { afterAwake } from '../scripts/awake.js';
import { parseBridgeArgs } from '../scripts/loop-bridge.js';
import { createWorker, killRunning, runCli } from '../scripts/loop-worker.js';
import { runCommand } from '../scripts/runner.js';
import { TurnNote } from '../scripts/turn-note.js';
import { Awake } from '../src/awake.js';
import { startServer, tempRepo } from './helpers.js';

const HOUR = 3_600_000;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'awake-'));
let s;
before(async () => {
  s = await startServer();
});
after(async () => {
  await s.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

// ------------------------------------------------------------------ what the board counts

test('time asleep is told from time awake, whoever notices first, and so is the time before a restart', () => {
  let at = 1_000_000_000_000;
  const naps = [];
  const awake = new Awake({ clock: () => at, onNap: (n) => naps.push(n) });
  const start = at;
  at += 50_000; // Busy for a while, which is no sleep.
  assert.equal(awake.since(start), 50_000);
  at += 8 * HOUR;
  assert.equal(awake.since(start), 50_000, 'also right after waking');
  assert.equal(awake.since(new Date(start + 50_000 + HOUR).toISOString()), 0, 'from the middle of the night');
  at += 30_000;
  assert.equal(awake.since(start), 80_000);
  assert.equal(naps.length, 1);
  assert.ok(Number.isNaN(awake.since('no time')));
  at -= HOUR; // Somebody set the clock back.
  assert.ok(awake.since(at - 5000) <= 5000);
  awake.stop();

  const again = new Awake({ clock: () => at, from: at - 9 * HOUR });
  assert.equal(again.since(at - 10 * HOUR), HOUR, 'the hours in which the board was off count for nobody');
  again.stop();
});

let n = 0;
const next = async (key, agent) => (await s.call('POST', `/api/projects/${key}/loop/next`, { agent, isolated: true }, agent)).body;
const PAIR = [{ agent: 'ann', roles: ['plan', 'implement', 'review'] }, { agent: 'bob', roles: ['plan', 'implement', 'review'] }];
async function lead(config = {}) {
  const key = `AW${++n}`;
  await s.director('POST', '/api/projects', { key, name: key, hands_off: true });
  await s.director('PATCH', `/api/projects/${key}/brief`, { users: 'Solo builders', value: 'Work they can trust' });
  const res = await s.director('POST', `/api/projects/${key}/loop/start`, { mode: 'lead', participants: PAIR, config: { look_turns: 0, claim_ttl_minutes: 30, ...config } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return key;
}
const task = async (project, title = 'T') => (await s.call('POST', '/api/tasks', { project, title, status: 'todo' }, 'ann')).body.key;
const get = async (key) => (await s.call('GET', `/api/tasks/${key}`)).body;
// Everything that is written down happened this much earlier. With a nap, the machine slept through that time.
function later(ms, { nap = false } = {}) {
  const { kanban } = s.app;
  const back = (table, ...columns) => kanban.db.exec(`UPDATE ${table} SET ${columns.map((c) => `${c} = strftime('%Y-%m-%dT%H:%M:%fZ', ${c}, '-${ms / 1000} seconds')`).join(', ')}`);
  back('tasks', 'updated_at', 'review_claimed_at');
  back('activity', 'created_at');
  back('comments', 'created_at');
  back('project_loops', 'active_plan_at', 'resumed_at', 'started_at');
  back('lead_turns', 'seen_at', 'started_at');
  back('runner_jobs', 'heartbeat_at');
  back('lead_clock', 'started_at');
  for (const [id, at] of kanban.beats) kanban.beats.set(id, at - ms);
  for (const sleep of kanban.awake.naps) for (const end of ['from', 'to']) sleep[end] -= ms;
  if (nap) {
    kanban.awake.last -= ms;
    kanban.awake.look();
  }
}

test('an agent keeps its claim, and the runner its job, through a night asleep, and loses them when it is really gone', async () => {
  const key = await lead();
  const one = await task(key);
  assert.equal((await next(key, 'ann')).task.key, one);
  const { kanban } = s.app;
  const ts = new Date().toISOString();
  const job = () => kanban.q('SELECT status FROM runner_jobs WHERE project_id = ?').get(kanban.projectRow(key).id).status;
  kanban.q("INSERT INTO runner_jobs (project_id, task_id, kind, status, runner, heartbeat_at, commit_sha, created_at) VALUES (?, ?, 'verify', 'running', 'runner', ?, 'abc', ?)").run(kanban.projectRow(key).id, kanban.taskRow(one).id, ts, ts);
  later(8 * HOUR, { nap: true });
  kanban.jobs.reapExpired();
  assert.equal(job(), 'running');
  assert.equal((await next(key, 'bob')).action, 'wait', 'it is still ann\'s');
  assert.equal((await get(one)).assignee, 'ann');
  const { status } = await s.call('POST', `/api/tasks/${one}/heartbeat`, {}, 'ann');
  assert.equal(status, 200, 'and ann goes on with it');

  later(HOUR);
  kanban.jobs.reapExpired();
  assert.notEqual(job(), 'running');
  assert.equal((await next(key, 'bob')).task.key, one, 'awake, and not a word for an hour');
  const { action } = (await get(one)).activity.find((a) => a.action === 'claim_expired');
  assert.equal(action, 'claim_expired');
});

test('a turn of the lead, a run that seems stuck and a budget in minutes don\'t count a night asleep', async () => {
  const key = await lead({ stuck_minutes: 30, budget_minutes: 60 });
  await s.director('PATCH', `/api/projects/${key}/brief`, { users: '', value: '' });
  const turn = await next(key, 'ann');
  assert.ok(turn.lead_turn, JSON.stringify(turn).slice(0, 300));
  const { id } = s.app.kanban.projectRow(key);
  later(8 * HOUR, { nap: true });
  assert.equal((await next(key, 'bob')).action, 'wait');
  const row = () => s.app.kanban.q('SELECT status, note FROM lead_turns WHERE project_id = ? ORDER BY id LIMIT 1').get(id);
  assert.equal(row().status, 'running');
  const spent = (await s.call('GET', `/api/projects/${key}/lead`)).body.spent;
  assert.ok(spent.minutes < 2, `${spent.minutes} minutes`);
  const loop = s.app.kanban.loopRow(id);
  assert.ok(s.app.kanban.runs.activeMs(loop) < 60_000, 'nor as time that the run took');

  later(31 * 60_000);
  await next(key, 'bob');
  assert.equal(row().status, 'failed');
  assert.match(row().note, /Nothing was heard from ann for 30 minutes/);
});

// ------------------------------------------------------------------ time limits

test('a time limit counts the time awake, and says how long the machine slept', async () => {
  let shift = 0;
  const clock = () => Date.now() + shift;
  let over = false;
  const limit = afterAwake(400, () => (over = true), { clock });
  await new Promise((r) => setTimeout(r, 100));
  shift = 8 * HOUR;
  assert.ok(limit.slept() >= 8 * HOUR - 1000, 'known before its own timer was due');
  assert.equal(over, false);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(over, true, 'and it still ends');

  const cancelled = afterAwake(50, () => assert.fail('cleared'), {});
  cancelled.clear();
  assert.equal(cancelled.slept(), 0);
  const slow = await runCli({ bin: 'sh', args: ['-c', 'sleep 20'] }, { cwd: tmp, timeoutMs: 200 });
  assert.equal(slow.timedOut, true);
  assert.equal((await runCommand('sleep 20', tmp, { timeoutMs: 200 })).timed_out, true);
});

// ------------------------------------------------------------------ agents that can't work

test('what a CLI says about its login or the connection is told from trouble with the work', () => {
  for (const text of ['Not logged in · Please run /login', 'API Error: 401 {"type":"error","error":{"type":"authentication_error"}}', 'OAuth token has expired. Please obtain a new token', 'Error: Please sign in to continue', 'unexpected status 401 Unauthorized', 'Your session has expired', 'Your refresh token was revoked']) {
    assert.equal(cutOffBy(text), 'signed_out', text);
  }
  for (const text of ['API Error: Connection error.', 'getaddrinfo ENOTFOUND api.example.com', 'TypeError: fetch failed', 'error sending request for url (https://example.com)', 'Unable to connect to the service', 'Network is unreachable']) {
    assert.equal(cutOffBy(text), 'offline', text);
  }
  for (const text of ['2 tests failed', 'AssertionError: expected 401 to equal 200', 'I added a login form and a sign-in page', 'The session expires after a week', 'SyntaxError: Unexpected token']) {
    assert.equal(cutOffBy(text), null, text);
  }
});

// A worker whose CLI does what `turns` say, one after the other: {code, stderr, slept} or a function.
async function worker(key, turns, { signIn = async () => 'ready', online = () => true, opts = {}, spec: more = {} } = {}) {
  const agents = loadAgents({ env: {} });
  const spec = { ...agents.claude, agent: 'ann', signed_out: { ...agents.claude.signed_out, fix: 'run claude and sign in' }, ...more };
  const log = [];
  let shift = 0;
  const state = { stopping: false };
  let taken = 0;
  const run = async () => {
    const turn = turns[taken++];
    if (taken >= turns.length) state.stopping = true;
    return { stdout: '', stderr: '', timedOut: false, slept: 0, code: 1, ...(typeof turn === 'function' ? await turn() : turn) };
  };
  const w = createWorker({ ...parseBridgeArgs([key, '--poll', '1'], {}), url: s.base, waitSeconds: 0, repo: tmp, keep: true, notesDir: path.join(tmp, 'turns'), ...opts }, spec, {
    run, signIn, online, log: (m) => log.push(m), now: () => Date.now() + shift, sleep: async (ms) => {
      shift += ms;
      if (shift > 6 * HOUR) state.stopping = true; // Nothing comes any more.
    }, buildMcpPrompt: () => 'x',
  });
  const out = await w.work(state);
  return { out, log: log.join('\n'), waited: shift, taken };
}
const released = (key) => s.app.kanban.q("SELECT detail FROM activity WHERE action = 'released' AND task_id = ?").all(s.app.kanban.taskRow(key).id).map((a) => JSON.parse(a.detail).interrupted);

test('an agent whose sign-in ran out is left out, says what to do, and is back soon after somebody signed in', async () => {
  const key = await lead();
  const one = await task(key);
  let asked = 0;
  let seen = null;
  const signIn = async () => {
    asked += 1;
    if (asked === 1) return 'ready'; // At the start all is well.
    if (asked === 4) seen = (await s.call('GET', `/api/projects/${key}/lead`)).body;
    return asked < 14 ? 'signed_out' : 'ready';
  };
  const { log, waited, taken } = await worker(key, [{ stderr: 'Not logged in · Please run /login' }, { code: 0 }], { signIn });
  assert.equal(taken, 2);
  assert.match(log, /its CLI is signed out\. To put that right: run claude and sign in\. Trying again in 30 min, or as soon as that is over/);
  assert.ok(waited > 40 * 60_000 && waited < 80 * 60_000, `it was asked every five minutes, took no turn for nothing, and went on after ${waited / 60_000}`);
  assert.equal(released(one).length, 2);
  const [out] = seen.out_of_usage;
  assert.deepEqual([out.agent, out.why, out.fix], ['ann', 'signed_out', 'run claude and sign in']);
  assert.match((await import('../public/lead.js')).leadHtml(seen, { participants: '', ago: () => '', fullDate: (d) => d, taskLink: (k) => k }), /ann is signed out\.<\/strong> To put that right: run claude and sign in\. The others go on meanwhile/);
  assert.equal(released(one)[0], 'signed_out');
  assert.equal(s.app.kanban.handedBack(s.app.kanban.taskRow(one), '2000-01-01'), 1, 'only the second turn, which came to nothing, counts against the task');
  const said = s.app.kanban.q("SELECT detail FROM activity WHERE action = 'loop_out_of_usage' AND project_id = ?").all(s.app.kanban.projectRow(key).id);
  assert.equal(said.length, 1, 'said once, though it was still signed out half an hour later');
});

test('without a connection it waits for one, however often that happens, and a task isn\'t blamed', async () => {
  const key = await lead();
  const one = await task(key);
  let up = true;
  let looks = 0;
  const off = () => ((up = false), { stderr: '' });
  const { log, waited } = await worker(key, [off, { stderr: 'API Error: Connection error.' }, { stderr: 'fetch failed' }, { stderr: 'fetch failed' }, { stderr: 'fetch failed' }, { stderr: 'fetch failed' }, { stderr: 'fetch failed' }], { online: () => up || (++looks > 4 && (up = true)) });
  assert.match(log, /it had no connection\. Trying again in 1 min, or as soon as that is over/);
  assert.ok(waited > 40 * 60_000 && waited < 60 * 60_000, `waits longer each time, up to a quarter of an hour (${waited / 60_000} min)`);
  assert.deepEqual([...new Set(released(one))], ['offline']);
  assert.equal((await get(one)).status, 'todo');
});

test('a session that sleep cut off starts again at once, with the same work', async () => {
  const key = await lead();
  const one = await task(key);
  const { log, waited } = await worker(key, [{ slept: 8 * HOUR }, { code: 0 }]);
  assert.match(log, /nothing came of it: the machine slept/);
  assert.equal(log.match(new RegExp(`implement ${one}`, 'g')).length, 2);
  assert.ok(waited < 60_000);
  assert.equal(released(one)[0], 'asleep');
});

test('what an agent was doing when its worker was killed goes back at once, with what it had not committed', async () => {
  const key = await lead();
  const [one, two] = [await task(key), await task(key, 'Two')];
  const repo = tempRepo();
  repo.commit({ 'a.txt': 'a' }, 'Start');
  repo.git('checkout', '-q', '-b', 'work');
  await next(key, 'ann');
  fs.writeFileSync(path.join(repo.dir, 'half.txt'), 'half');
  const where = { url: s.base, project: key, agent: 'ann', dir: path.join(tmp, 'turns') };
  const note = new TurnNote(where);
  note.begin({ action: 'implement', task: { key: one, workspace: { branch: 'work' } } });
  // Its CLI is still there, as after a crash of the lead alone.
  const cli = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' });
  const ended = new Promise((r) => cli.on('exit', (code, signal) => r(signal)));
  note.add({ dir: repo.dir, cli: cli.pid });
  let during = null;
  const turn = () => ((during = JSON.parse(fs.readFileSync(note.file, 'utf8'))), { code: 0 });
  const { log } = await worker(key, [turn], { spec: { bin: '/bin/sleep' } });
  assert.deepEqual([during.pid, during.action, Boolean(during.task.key), Boolean(during.dir)], [process.pid, 'implement', true, true], 'the next turn is written down as well');
  assert.match(log, new RegExp(`gave back ${one}`));
  assert.equal(await ended, 'SIGKILL');
  assert.equal(repo.git('show', 'work:half.txt'), 'half');
  assert.equal(released(one)[0], 'stopped');
  assert.match((await get(one)).checkpoint.body, /stopped without submitting/);
  assert.equal(fs.readdirSync(path.join(tmp, 'turns')).length, 0, 'and nothing is left of the note');

  // One that belongs to another terminal is left alone, and one from before the machine started isn't.
  const held = { ...note.note, pid: process.ppid, at: new Date().toISOString(), action: 'implement', task: { key: two } };
  fs.writeFileSync(note.file, JSON.stringify(held));
  assert.equal(await new TurnNote(where).left('sleep'), null);
  fs.writeFileSync(note.file, JSON.stringify({ ...held, at: new Date(Date.now() - os.uptime() * 1000 - 60_000).toISOString() }));
  assert.equal((await new TurnNote(where).left('sleep')).task.key, two);
  fs.rmSync(note.file);
});

test('stopping the lead doesn\'t count against the task it was working on', async () => {
  const key = await lead();
  const one = await task(key);
  await worker(key, [() => runCli({ bin: 'sh', args: ['-c', 'sleep 30'] }, { cwd: tmp, timeoutMs: 60_000, started: () => setTimeout(killRunning, 50) })]);
  assert.deepEqual(released(one), ['stopped']);
  assert.equal(s.app.kanban.handedBack(s.app.kanban.taskRow(one), '2000-01-01'), 0);
});

test('an agent of a lead never leaves for good: when its turns come to nothing, or its CLI is gone, it tries again later', async () => {
  const key = await lead();
  for (let i = 0; i < 3; i++) await task(key, `T${i}`);
  const { out, log } = await worker(key, Array.from({ length: 7 }, () => ({ stderr: 'boom' })));
  assert.equal(out.ended, 'asked');
  assert.match(log, /5 turns in a row came to nothing; the last: its CLI failed \(status 1\)\. Trying again in 30 min\./);
  const gone = await worker(await (async () => { const k = await lead(); await task(k); return k; })(), [{ error: { code: 'ENOENT' } }, { code: 0 }]);
  assert.match(gone.log, /isn't installed or isn't on the PATH\. To put that right: install Claude Code, or put claude on the PATH\. Trying again in 10 min/);
  assert.equal(gone.taken, 2);

  // A loop with a goal has somebody who looks at it, and ends as before.
  const goal = await lead();
  for (let i = 0; i < 3; i++) await task(goal, `T${i}`);
  assert.equal((await worker(goal, Array.from({ length: 9 }, () => ({ stderr: 'boom' })), { opts: { keep: false } })).out.ended, 'broken');
});

test('whether a CLI is there and signed in is asked without costing any usage', async () => {
  const { claude } = loadAgents({ env: {} });
  const says = (stdout) => async (bin, args) => (assert.deepEqual([bin, ...args], ['claude', 'auth', 'status']), { stdout, stderr: '' });
  assert.equal(await askSignIn(claude, says('{"loggedIn": true}')), 'ready');
  assert.equal(await askSignIn(claude, says('{"loggedIn": false}')), 'signed_out');
  assert.equal(await askSignIn(claude, async () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); }), 'missing');
});
