// A machine that sleeps, and agents that can't work for reasons of their own (KB-112). Nothing here makes a machine sleep: the clock is
// moved on, which is all that a program sees of it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { askSignIn, cutOffBy, howItPays, loadAgents, troubleIn } from '../scripts/agents.js';
import { afterAwake } from '../scripts/awake.js';
import { execChild, parseBridgeArgs, runAgents } from '../scripts/loop-bridge.js';
import { createWorker, killRunning, newShared, runCli } from '../scripts/loop-worker.js';
import { runCommand } from '../scripts/runner.js';
import { TurnNote } from '../scripts/turn-note.js';
import { Awake, savedNaps, saveNap } from '../src/awake.js';
import { createApp } from '../src/server.js';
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
  kanban.db.exec(`UPDATE heard SET at = at - ${ms}; UPDATE naps SET began_at = began_at - ${ms}, ended_at = ended_at - ${ms}`);
  for (const sleep of kanban.awake.naps) for (const end of ['from', 'to']) sleep[end] -= ms;
  for (const row of kanban.q('SELECT id, naps FROM lead_clock').all()) kanban.q('UPDATE lead_clock SET naps = ? WHERE id = ?').run(JSON.stringify(JSON.parse(row.naps).map((n) => n.map((at) => at - ms))), row.id);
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

test('a minute belongs to the day on which it was worked, also when the machine slept past midnight', async () => {
  const key = await lead();
  const { kanban } = s.app;
  const { id } = kanban.projectRow(key);
  const at = (day, time) => Date.parse(`2026-12-${day}T${time}:00Z`);
  const [midnight, next24h] = [at(24, '00:00'), at(25, '00:00')].map((t) => new Date(t).toISOString());
  // [started, naps, ended, minutes the day before, minutes on the day]
  const cases = [
    ['no sleep', at(23, '23:10'), [], at(24, '00:40'), 50, 40],
    ['asleep past midnight', at(23, '23:00'), [[at(23, '23:50'), at(24, '07:00')]], at(24, '07:40'), 50, 40],
    ['asleep soon', at(23, '22:55'), [[at(23, '23:00'), at(24, '07:00')]], at(24, '08:20'), 5, 80],
    ['asleep twice', at(23, '23:00'), [[at(23, '23:10'), at(23, '23:40')], [at(24, '00:10'), at(24, '06:00')]], at(24, '06:30'), 30, 40],
    ['one sleep noted twice, and one from before it began', at(23, '23:00'), [[at(23, '22:00'), at(23, '23:10')], [at(23, '23:30'), at(24, '02:00')], [at(23, '23:20'), at(24, '01:00')]], at(24, '02:15'), 10, 15],
    ['one sleep within another', at(23, '23:00'), [[at(23, '23:20'), at(24, '02:00')], [at(23, '23:30'), at(24, '01:00')]], at(24, '02:15'), 20, 15],
    ['four hours at most, from its start', at(23, '21:00'), [[at(23, '22:00'), at(23, '23:30')]], at(24, '12:00'), 90, 150],
  ];
  for (const [name, from, naps, to, before, on] of cases) {
    kanban.q('DELETE FROM lead_clock WHERE project_id = ?').run(id);
    kanban.q("INSERT INTO lead_clock (project_id, agent, action, started_at, ended_at, naps) VALUES (?, 'ann', 'look', ?, ?, ?)").run(id, new Date(from).toISOString(), new Date(to).toISOString(), JSON.stringify(naps));
    const day = (a, b) => Math.round(kanban.rests.minutesOfTurns(id, a, b));
    assert.deepEqual([day(new Date(at(23, '00:00')).toISOString(), midnight), day(midnight, next24h)], [before, on], name);
  }
  // How long an agent may still be at its turn: four hours awake, however long it slept.
  kanban.q('UPDATE lead_clock SET started_at = ?, ended_at = NULL, naps = ? WHERE project_id = ?').run(new Date(at(23, '23:00')).toISOString(), JSON.stringify([[at(23, '23:30'), at(24, '07:00')]]), id);
  assert.equal(kanban.rests.couldGoOnSince(kanban.projectRow(key), kanban.loopRow(id), [{ agent: 'ann' }]), at(24, '10:30'));
  kanban.q('DELETE FROM lead_clock WHERE project_id = ?').run(id);
});

test('the time in which the board was off counts for no turn and no run, and is taken off once', async () => {
  const dbPath = path.join(tmp, 'off.db');
  let board = await startServer({ dbPath });
  const again = async () => {
    // As with a crash: nothing says when it ended.
    board.app.kanban.end = () => board.app.kanban.awake.stop();
    await board.close();
    board = await startServer({ dbPath });
    return board.app.kanban;
  };
  try {
    await board.director('POST', '/api/projects', { key: 'OFF', name: 'Off', hands_off: true });
    await board.director('PATCH', '/api/projects/OFF/brief', { users: '', value: '' });
    assert.equal((await board.director('POST', '/api/projects/OFF/loop/start', { mode: 'lead', participants: PAIR, config: { max_minutes: 60, budget_minutes: 60 } })).status, 200);
    const ask = async (agent) => (await board.call('POST', '/api/projects/OFF/loop/next', { wait_seconds: 0 }, agent)).body;
    assert.ok((await ask('ann')).lead_turn);
    // Ten minutes at work, then eight hours off.
    const ago = (ms) => new Date(Date.now() - ms).toISOString();
    const [began, seen] = [ago(8 * HOUR + 600_000), ago(8 * HOUR)];
    const db = board.app.kanban.db;
    for (const [table, column, value] of [['project_loops', 'resumed_at', began], ['lead_clock', 'started_at', began], ['lead_turns', 'started_at', began], ['lead_turns', 'seen_at', seen], ['activity', 'created_at', seen]]) {
      db.prepare(`UPDATE ${table} SET ${column} = ?`).run(value);
    }
    const count = (kanban) => {
      const loop = kanban.loopRow(kanban.projectRow('OFF').id);
      return [kanban.runs.activeMs(loop) / 60_000, kanban.rests.minutesOfTurns(loop.project_id, ago(24 * HOUR))].map(Math.round);
    };
    assert.deepEqual(count(await again()), [10, 10]);
    assert.notEqual((await ask('bob')).status, 'paused');
    // It runs for ten more minutes and writes nothing down, and is off for two.
    const { kanban } = board.app;
    const row = kanban.q('SELECT id, naps FROM lead_clock').get();
    const later = 12 * 60_000;
    kanban.q('UPDATE lead_clock SET started_at = ?, naps = ? WHERE id = ?').run(ago(8 * HOUR + 600_000 + later), JSON.stringify(JSON.parse(row.naps).map((n) => n.map((at) => at - later))), row.id);
    kanban.q('UPDATE project_loops SET resumed_at = ?').run(ago(8 * HOUR + 600_000 + later));
    for (const sql of ['UPDATE activity SET created_at = ?', 'UPDATE lead_turns SET seen_at = ?']) kanban.q(sql).run(ago(8 * HOUR + later));
    const { value } = kanban.q("SELECT value FROM board_settings WHERE key = 'awake_at'").get();
    assert.ok(Date.now() - Date.parse(value) < 60_000, 'it knows until when it took time off');
    kanban.q("UPDATE board_settings SET value = ? WHERE key = 'awake_at'").run(ago(later));
    assert.deepEqual(count(await again()), [10, 10], 'the time since then, and not the night once more');
  } finally {
    await board.close();
  }
});

test('a board that is stopped says when, however quiet it was before', async () => {
  const dbPath = path.join(tmp, 'quiet.db');
  let board = await startServer({ dbPath });
  await board.director('POST', '/api/projects', { key: 'QUI', name: 'Quiet' });
  board.app.kanban.db.prepare('UPDATE activity SET created_at = ?').run(new Date(Date.now() - 2 * HOUR).toISOString());
  await board.close();
  board = await startServer({ dbPath });
  assert.deepEqual(board.app.kanban.awake.naps, []);
  await board.close();
});

test('a board that is started again knows who was still at work, and who was not', async () => {
  const dbPath = path.join(tmp, 'restart.db');
  let board = await startServer({ dbPath });
  const again = async ({ crash = false } = {}) => {
    if (crash) {
      board.app.kanban.end = () => board.app.kanban.awake.stop();
      board.app.kanban.q("DELETE FROM board_settings WHERE key = 'awake_at'").run();
    }
    await board.close();
    board = await startServer({ dbPath });
  };
  const at = (ms) => new Date(Date.now() - ms).toISOString();
  const MINUTE = 60_000;
  // So long ago the agent wrote something, so long ago it was heard, and so long ago the machine woke from a night's sleep.
  const past = ({ wrote, heard, woke }) => {
    const { db } = board.app.kanban;
    db.prepare('UPDATE activity SET created_at = ?').run(at(wrote));
    db.prepare('UPDATE tasks SET updated_at = ?, review_claimed_at = CASE WHEN review_claimed_at IS NOT NULL THEN ? END').run(at(wrote), at(wrote));
    db.prepare('UPDATE lead_turns SET seen_at = ?, started_at = ?').run(at(heard ?? wrote), at(wrote));
    db.exec('DELETE FROM heard; DELETE FROM naps');
    if (heard !== undefined) db.prepare('INSERT INTO heard (task_id, at) SELECT id, ? FROM tasks').run(Date.now() - heard);
    if (woke !== undefined) db.prepare('INSERT INTO naps (began_at, ended_at) VALUES (?, ?)').run(Date.now() - woke - 8 * HOUR, Date.now() - woke);
    board.app.kanban.awake.naps = woke === undefined ? [] : [{ from: Date.now() - woke - 8 * HOUR, to: Date.now() - woke }];
  };
  const cases = [
    ['quiet for 40 minutes, and heard a moment ago', { wrote: 40 * MINUTE, heard: MINUTE / 2 }, true],
    ['the same, and the board crashed', { wrote: 40 * MINUTE, heard: MINUTE / 2 }, true, { crash: true }],
    ['not a word since a night asleep, two minutes ago', { wrote: 8 * HOUR + 5 * MINUTE, woke: 2 * MINUTE }, true],
    ['not a word for 40 minutes', { wrote: 40 * MINUTE }, false],
    ['heard 40 minutes ago', { wrote: 2 * HOUR, heard: 40 * MINUTE }, false],
    ['not a word since a night asleep, 40 minutes ago', { wrote: 9 * HOUR, woke: 40 * MINUTE }, false],
  ];
  try {
    for (const [i, [name, times, keeps, how]] of cases.entries()) {
      const key = `RE${i}`;
      const call = async (method, url, body, agent) => (await board.call(method, url, body, agent)).body;
      await board.director('POST', '/api/projects', { key, name: key, hands_off: true });
      const res = await board.director('POST', `/api/projects/${key}/loop/start`, { participants: PAIR, config: { claim_ttl_minutes: 30 } });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const work = (await call('POST', '/api/tasks', { project: key, title: 'Work', status: 'todo' }, 'ann')).key;
      const read = (await call('POST', '/api/tasks', { project: key, title: 'Read', status: 'todo' }, 'ann')).key;
      await call('POST', `/api/tasks/${read}/claim`, {}, 'bob');
      await call('POST', `/api/tasks/${read}/submit`, { summary: 'Done' }, 'bob');
      await call('POST', `/api/tasks/${read}/claim-review`, {}, 'ann');
      await call('POST', `/api/tasks/${work}/claim`, {}, 'ann');
      for (const ref of [work, read]) assert.equal((await call('POST', `/api/tasks/${ref}/heartbeat`, {}, 'ann')).claimed_by, 'ann');
      past(times);
      await again(how);
      board.app.kanban.reclaimExpiredClaims(board.app.kanban.projectRow(key).id);
      const held = [(await call('GET', `/api/tasks/${work}`)).assignee, (await call('GET', `/api/tasks/${read}`)).review_assignee];
      assert.deepEqual(held, keeps ? ['ann', 'ann'] : [null, null], name);
      if (how?.crash) assert.deepEqual(board.app.kanban.awake.naps, [], 'and it was not off for those 40 minutes');
    }
  } finally {
    await board.close();
  }
});

test('a board remembers the last thousand sleeps, in their order', async () => {
  const { kanban } = s.app;
  const q = (sql) => kanban.q(sql);
  q('DELETE FROM naps').run();
  for (let i = 0; i < 1003; i++) saveNap(q, { from: i * 10, to: i * 10 + 5 });
  const naps = savedNaps(q);
  assert.deepEqual([naps.length, naps[0], naps.at(-1)], [1000, { from: 30, to: 35 }, { from: 10_020, to: 10_025 }]);
  assert.equal(q('SELECT COUNT(*) AS n FROM naps').get().n, 1000);
  q('DELETE FROM naps').run();
});

test('a machine that wakes only to be told to stop doesn\'t count its night', async () => {
  const dbPath = path.join(tmp, 'woken.db');
  let board = await startServer({ dbPath });
  await board.director('POST', '/api/projects', { key: 'WOK', name: 'Woken', hands_off: true });
  await board.director('POST', '/api/projects/WOK/loop/start', { participants: PAIR });
  const night = 8 * HOUR;
  const { kanban } = board.app;
  kanban.q('UPDATE project_loops SET resumed_at = ?').run(new Date(Date.now() - night - 60_000).toISOString());
  kanban.awake.last -= night;
  await board.close();
  board = await startServer({ dbPath });
  const loop = board.app.kanban.loopRow(board.app.kanban.projectRow('WOK').id);
  assert.equal(Math.round(board.app.kanban.runs.activeMs(loop) / 60_000), 1);
  assert.equal(board.app.kanban.awake.naps.length, 1);
  // The first thing after the next night is a request that the board refuses.
  const again = board.app.kanban;
  again.q('UPDATE project_loops SET active_ms = 0, resumed_at = ?').run(new Date(Date.now() - night - 60_000).toISOString());
  again.awake.last -= night;
  assert.throws(() => again.tx(() => {
    again.awake.look();
    throw new Error('refused');
  }), /refused/);
  assert.equal(Math.round(again.runs.activeMs(again.loopRow(again.projectRow('WOK').id)) / 60_000), 1);
  assert.equal(again.q('SELECT COUNT(*) AS n FROM naps').get().n, 2);
  // Something that can't be written doesn't keep it from closing.
  board.app.kanban.end = () => {
    throw new Error('disk full');
  };
  await board.close();
  assert.throws(() => board.app.kanban.projectRow('WOK'), 'its database is closed');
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
  // As the installed ones say it (Codex 0.177.3, Claude Code 2.1.358).
  for (const text of [
    'Your access token could not be refreshed. Please log out and sign in again.',
    'Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.',
    'Your access token could not be refreshed because you have since logged out or signed in to another account. Please sign in again.',
    'Your authentication session could not be refreshed automatically. Please log out and sign in again.',
    'ChatGPT account ID not available, please re-run `codex login`',
    'stored credentials could not be read. Fix auth storage access or run codex login again.',
    'OAuth refresh token is no longer valid; run /login to re-authenticate',
    'Your sign-in was not accepted. Run `claude auth login` (or /login in a local session), then try again.',
    'Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again',
    'Session expired. Please run /login to sign in again.',
    'Sign in again to continue',
    'Your sign-in was refused',
    'Your sign-in was refused, so this session did not start. Sign in again, or ask an admin of your organization.',
  ]) {
    assert.equal(cutOffBy(text), 'signed_out', text);
  }
  // Another sign-in, or something else in the way.
  for (const text of [
    'MCP server github: OAuth token has expired. Run `codex mcp login github`',
    'MCP OAuth refresh token was rejected; reauthorization required',
    'OAuth access token could not be refreshed: the disk that holds the config directory is full; delete files you no longer need',
    'Visitors have to sign in again after a week',
    'please check the login page',
  ]) {
    assert.equal(cutOffBy(text), null, text);
  }
  for (const text of ['API Error: Connection error.', 'getaddrinfo ENOTFOUND api.example.com', 'TypeError: fetch failed', 'error sending request for url (https://example.com)', 'Unable to connect to the service', 'Network is unreachable']) {
    assert.equal(cutOffBy(text), 'offline', text);
  }
  for (const text of ['2 tests failed', 'AssertionError: expected 401 to equal 200', 'I added a login form and a sign-in page', 'The session expires after a week', 'SyntaxError: Unexpected token']) {
    assert.equal(cutOffBy(text), null, text);
  }
});

test('what an agent writes about the product is not what its CLI says about itself', () => {
  for (const text of ["1 test still fails: expected the banner 'Please log in to continue' on /account", 'The app shows "TypeError: fetch failed" instead of a message', 'It says `Not logged in` now']) {
    assert.equal(cutOffBy(text), null, text);
  }
  assert.equal(cutOffBy("It couldn't connect to the service, and can't go on"), 'offline', 'an apostrophe is no quote');
  const agents = loadAgents({ env: {} });
  const lines = (...all) => all.map((l) => JSON.stringify(l)).join('\n');
  const trouble = (cli, out) => troubleIn(agents[cli], out);
  const page = 'Visitors who have no account must log in: please log in, says the page.';
  assert.equal(trouble('codex', lines({ type: 'item.completed', item: { type: 'agent_message', text: page } }, { type: 'turn.failed', error: { message: 'stream disconnected before completion' } })), 'stream disconnected before completion');
  assert.equal(cutOffBy('stream disconnected before completion'), 'offline');
  assert.equal(trouble('claude', lines({ type: 'result', is_error: true, result: 'Not logged in · Please run /login' })), 'Not logged in · Please run /login');
  assert.equal(trouble('opencode', lines({ type: 'text', part: { text: page } }, { type: 'error', error: { data: { message: 'Connection error' } } })), 'Connection error');
  assert.equal(trouble('gemini', lines({ response: page, status: 'ERROR', error: 'network is unreachable' })), 'network is unreachable');
  // One that only prints text says at the end what went wrong.
  assert.equal(trouble('aider', [page, ...Array.from({ length: 9 }, (_, i) => `line ${i}`), 'Connection error'].join('\n')).includes('please log in'), false);
});

test('a CLI that is signed out is noticed, also when it prints a warning about something else', async () => {
  const bin = path.join(tmp, 'warns');
  fs.writeFileSync(bin, '#!/bin/sh\necho "a new version is there" >&2\necho "{\\"loggedIn\\": false}"\nexit 1\n', { mode: 0o755 });
  assert.equal(await askSignIn({ ...loadAgents({ env: {} }).claude, bin }, execChild), 'signed_out');
  // How it pays is in what it says too, also when it fails.
  fs.writeFileSync(bin, '#!/bin/sh\necho "{\\"authMethod\\": \\"api_key\\"}" >&2\nexit 1\n', { mode: 0o755 });
  assert.equal(await howItPays({ ...loadAgents({ env: {} }).claude, bin }, execChild), 'use');
});

// A worker whose CLI does what `turns` say, one after the other: {code, stderr, slept} or a function.
async function worker(key, turns, { signIn = async () => 'ready', online = () => true, jumps = [], opts = {}, spec: more = {}, hours = 6 } = {}) {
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
      shift += ms + (jumps.shift() ?? 0);
      if (shift > hours * HOUR) state.stopping = true; // Nothing comes any more.
    }, buildMcpPrompt: () => 'x',
  });
  const out = await w.work(state);
  return { out, log: log.join('\n'), waited: shift, taken };
}
const released = (key) => s.app.kanban.q("SELECT detail FROM activity WHERE action = 'released' AND task_id = ?").all(s.app.kanban.taskRow(key).id).map((a) => JSON.parse(a.detail).interrupted);

test('a sign-in that is lost while the CLI still takes itself for signed in costs one turn, and is in the update', async () => {
  const key = await lead();
  const one = await task(key);
  const said = 'Your access token could not be refreshed. Please log out and sign in again.';
  const stdout = [{ type: 'thread.started' }, { type: 'error', message: said }, { type: 'turn.failed', error: { message: said } }].map((l) => JSON.stringify(l)).join('\n');
  const { codex } = loadAgents({ env: {} });
  const { log, taken } = await worker(key, [{ stdout }], { spec: { ...codex, agent: 'ann' } });
  assert.equal(taken, 1);
  assert.match(log, /To put that right: run codex login\. Trying again in 30 min\./);
  assert.deepEqual(released(one), ['signed_out'], 'nothing against the task');
  const { sections } = (await s.call('GET', `/api/projects/${key}/updates/latest`)).body;
  assert.match(sections.find((x) => x.id === 'needs').items[0].text, /^ann can't work now, because it is signed out\. To put that right: run codex login\.$/);
});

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

test('an agent whose session fails after it wrote about a login has a task that failed, and goes on', async () => {
  const key = await lead();
  const one = await task(key);
  const said = ['The page told me: please log in', ...Array.from({ length: 9 }, (_, i) => `Step ${i}`)].join('\n');
  const { log, waited } = await worker(key, [{ stdout: JSON.stringify({ type: 'result', is_error: false, result: said, usage: {} }) }, { code: 0 }]);
  assert.match(log, /its CLI failed \(status 1\)/);
  assert.ok(waited < 2 * 60_000, `${waited}`);
  assert.deepEqual(released(one), [undefined, undefined]);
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

test('a session that sleep cut off starts again with the same work, once the machine stays awake', async () => {
  const key = await lead();
  const one = await task(key);
  const { log, waited } = await worker(key, [{ slept: 8 * HOUR }, { code: 0 }]);
  assert.match(log, /nothing came of it: the machine slept/);
  assert.equal(log.match(new RegExp(`implement ${one}`, 'g')).length, 2);
  // A sleeping Mac wakes for less than a minute now and then.
  assert.ok(waited >= 2 * 60_000 && waited < 3 * 60_000, `${waited}`);
  assert.equal(released(one)[0], 'asleep');

  // It wakes three times for less than two minutes, half an hour apart, and then for good.
  const nap = [...Array(5).fill(0), HOUR / 2];
  const other = await lead();
  await task(other);
  const later = await worker(other, [{ slept: 8 * HOUR }, { code: 0 }], { jumps: [...nap, ...nap, ...nap] });
  assert.ok(later.waited >= 1.5 * HOUR + 5 * 60_000 - 1000, `${later.waited / 60_000} min`);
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
  note.add({ dir: repo.dir });
  note.runs(cli.pid);
  let during = null;
  const turn = () => ((during = JSON.parse(fs.readFileSync(note.file, 'utf8'))), { code: 0 });
  const { log } = await worker(key, [turn]);
  assert.deepEqual([during.worker.pid, during.action, Boolean(during.task.key), Boolean(during.dir)], [process.pid, 'implement', true, true], 'the next turn is written down as well');
  assert.match(log, new RegExp(`gave back ${one}`));
  assert.equal(await ended, 'SIGKILL');
  assert.equal(repo.git('show', 'work:half.txt'), 'half');
  assert.equal(released(one)[0], 'stopped');
  assert.match((await get(one)).checkpoint.body, /stopped without submitting/);
  assert.equal(fs.readdirSync(path.join(tmp, 'turns')).length, 0, 'and nothing is left of the note');

  // One that belongs to another terminal is left alone, and one from before the machine started isn't.
  const other = spawn('sleep', ['60'], { stdio: 'ignore' });
  const held = { worker: { pid: other.pid, started: Date.now() }, action: 'implement', task: { key: two } };
  fs.writeFileSync(note.file, JSON.stringify(held));
  assert.equal(await new TurnNote(where).left(), null);
  // The number belongs to another program by now, and so may the one of the CLI, which isn't ended then.
  const before = Date.now() - 60 * 60_000;
  fs.writeFileSync(note.file, JSON.stringify({ ...held, worker: { pid: other.pid, started: before }, cli: { pid: other.pid, started: before } }));
  assert.equal((await new TurnNote(where).left()).task.key, two);
  assert.equal(other.exitCode ?? other.signalCode, null);
  other.kill();
  fs.rmSync(note.file);
});

// A lead with one accepted bet that has no tasks yet, so that ann's next turn plans it.
async function betToPlan() {
  const key = await lead();
  const { kanban } = s.app;
  const project = kanban.projectRow(key);
  const answer = async (agent, body) => {
    const turn = await next(key, agent);
    const res = await s.call('POST', `/api/lead/turns/${turn.lead_turn?.id}/answer`, { answer: body }, agent);
    assert.equal(res.status, 200, JSON.stringify([turn.action, res.body]));
  };
  const { finding } = (await s.director('POST', `/api/projects/${key}/findings`, { kind: 'research', title: 'Seen', claim: 'Reports leave out what was not tested', quote: 'They leave it out', url: 'https://example.com/a' })).body;
  await s.director('PATCH', `/api/projects/${key}/findings/${finding.ref}`, { state: 'holds', reason: 'Looked' });
  await answer('ann', { ranking: 'Trust first', how_much: 'One', not_picked: ['Speed: nobody asked'], bets: [{ title: 'Say what was not tested', kind: 'change', helps: 'Builders see what to look at', evidence: [{ finding: finding.ref, here: 'No such line' }], expected: 'Every report has it', measure: 'Count the reports that have it', measured_in: 'product', check_after_days: 0, gives_up_when: 'Nobody says it', turns: 6 }] });
  await answer('bob', { verdict: 'accept', reason: 'I ran it', questions: { carried: { answer: 'yes', why: 'F-001' }, smaller: { answer: 'no', why: 'One line' }, exists: { answer: 'no', why: 'Not there' }, only_copies: { answer: 'no', why: 'Users say it' } }, starting_point: { is: '2 of 10', how: 'npm run report', printed: '2 of 10' } });
  return { key, bet: () => kanban.q('SELECT * FROM bets WHERE project_id = ?').get(project.id), loop: () => kanban.loopRow(project.id) };
}

test('a planning turn that breaks off for a reason of the machine counts neither against its bet nor against the lead', async () => {
  for (const cut of [{ stderr: 'API Error: Connection error.' }, { stderr: 'socket hang up', slept: HOUR }, { code: null, stopped: true }, { stderr: 'You have hit your usage limit.' }]) {
    const { key, bet, loop } = await betToPlan();
    const { taken } = await worker(key, Array(6).fill(cut));
    assert.ok(taken >= 4, `${taken}: more than the two for a bet and the three in a row`);
    assert.deepEqual([bet().state, bet().planned, loop().status, loop().active_plan_agent], ['accepted', 0, 'running', null], JSON.stringify(cut));
  }
  // One that ends without a plan does count.
  const { key, bet } = await betToPlan();
  await worker(key, [{ code: 0 }, { code: 0 }, { code: 0 }], { hours: 0.1 });
  assert.equal(bet().state, 'stopped');
  assert.match(bet().ended, /2 planning turns made no task for it/);
});

test('a planning turn is given back by whoever has it, and what it was to think over waits for the next planner', async () => {
  const { key, bet, loop } = await betToPlan();
  const one = await task(key, 'Stuck');
  s.app.kanban.q("UPDATE tasks SET status = 'backlog', escalation = ? WHERE id = ?").run(JSON.stringify({ state: 'planning', count: 1 }), s.app.kanban.taskRow(one).id);
  const state = () => JSON.parse(s.app.kanban.taskRow(one).escalation).state;
  const release = async (agent, body) => (await s.call('POST', `/api/projects/${key}/loop/release`, body, agent)).body.released;
  s.app.kanban.q("UPDATE project_loops SET active_plan_agent = 'ann', active_plan_at = updated_at, plan_state = ? WHERE project_id = ?").run(JSON.stringify({ at: 1, why: `bet ${bet().id}`, repeats: 2 }), s.app.kanban.projectRow(key).id);
  s.app.kanban.bets.planned(bet());
  assert.equal(await release('bob', { interrupted: 'offline' }), false);
  assert.equal(loop().active_plan_agent, 'ann');
  assert.equal(await release('ann', { interrupted: 'offline' }), true);
  assert.deepEqual([loop().active_plan_agent, JSON.parse(loop().plan_state).repeats, bet().planned, state()], [null, 1, 0, 'open']);
  assert.equal(await release('ann', { interrupted: 'offline' }), false, 'once');
  assert.equal(bet().planned, 0);
  assert.equal((await s.call('POST', `/api/projects/${key}/loop/release`, { interrupted: 'bored' }, 'ann')).status, 400);
});

test('every kind of turn is written down, so that after a crash its CLI is ended and the turn is given back', async () => {
  const { key, bet, loop } = await betToPlan();
  const where = { url: s.base, project: key, agent: 'ann', dir: path.join(tmp, 'turns') };
  const crash = async (turn) => {
    const cli = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' });
    const ended = new Promise((r) => cli.on('exit', (code, signal) => r(signal)));
    const note = new TurnNote(where);
    note.begin(turn);
    note.runs(cli.pid);
    const { log } = await worker(key, [{ stderr: 'API Error: Connection error.' }]);
    assert.equal(await ended, 'SIGKILL');
    return log;
  };
  const plan = await next(key, 'ann');
  assert.equal(plan.action, 'plan');
  assert.match(await crash(plan), /gave back the turn \(plan\)/);
  assert.deepEqual([bet().planned, loop().active_plan_agent], [0, null]);

  const other = await lead({ look_turns: 1 });
  const look = await next(other, 'ann');
  assert.ok(look.lead_turn, JSON.stringify(look));
  const note = new TurnNote({ ...where, project: other });
  note.begin(look);
  const { log } = await worker(other, [], { hours: 0.1 });
  assert.match(log, new RegExp(`gave back the turn \\(${look.action.replaceAll('_', ' ')}\\)`));
  const row = s.app.kanban.q('SELECT status, note FROM lead_turns WHERE id = ?').get(look.lead_turn.id);
  assert.notEqual(row.status, 'running');
});

test('when the board can\'t be told that the lead was stopped, the next start tells it', async () => {
  const key = await lead();
  const one = await task(key);
  const stop = new AbortController();
  const state = { stopping: false };
  const dir = path.join(tmp, 'untold');
  const spec = { ...loadAgents({ env: {} }).claude, agent: 'ann' };
  let away = false;
  const api = async (method, at, body) => {
    if (away) throw new Error('fetch failed');
    const res = await s.call(method, at, body, 'ann');
    if (res.status >= 400) throw Object.assign(new Error(res.body.error), { status: res.status });
    return res.body;
  };
  const w = createWorker({ ...parseBridgeArgs([key, '--poll', '1'], {}), url: s.base, waitSeconds: 0, repo: tmp, keep: true, notesDir: dir }, spec, {
    api, signal: stop.signal, log: () => {}, signIn: async () => 'ready', online: () => true, buildMcpPrompt: () => 'x',
    run: async () => {
      away = true;
      state.stopping = true;
      stop.abort();
      return { stdout: '', stderr: '', code: null, stopped: true, slept: 0 };
    },
  });
  const began = Date.now();
  await w.work(state);
  assert.ok(Date.now() - began < 3000, 'it doesn\'t wait for the board');
  assert.equal((await get(one)).status, 'in_progress');
  assert.equal(fs.readdirSync(dir).length, 1, 'it is still written down');
  await worker(key, [{ code: 0 }], { opts: { notesDir: dir } });
  assert.equal(released(one)[0], 'stopped');
});

test('after the machine slept, the claims of all its agents are renewed before any of them asks for work', async () => {
  // A board on another machine, which stayed awake: it only sees that nobody was heard from.
  const key = await lead();
  const [one] = [await task(key), await task(key, 'Two')];
  const shared = newShared();
  const calls = [];
  let shift = 0;
  const make = (agent, run) => {
    const api = async (method, at, body) => {
      calls.push(`${agent} ${method} ${at.replace(/^.*\/(tasks|projects)\//, '')}`);
      const res = await s.call(method, at, body, agent);
      if (res.status >= 400) throw Object.assign(new Error(res.body.error), { status: res.status });
      return res.body;
    };
    return createWorker({ ...parseBridgeArgs([key, '--poll', '1'], {}), url: s.base, waitSeconds: 0, repo: tmp, once: true }, { ...loadAgents({ env: {} }).claude, agent }, { api, shared, now: () => Date.now() + shift, log: () => {}, run, buildMcpPrompt: () => 'x' });
  };
  const ann = make('ann', async () => {
    // Asleep for eight hours, with ann in the middle of it. Bob wakes first.
    later(8 * HOUR);
    shift += 8 * HOUR;
    await make('bob', async () => nothing).work({});
    return nothing;
  });
  await ann.work({});
  const from = calls.indexOf(`bob POST ${key}/loop/next`);
  assert.equal(calls[from - 1], `ann POST ${one}/heartbeat`);
  const taken = s.app.kanban.q("SELECT actor, task_key FROM activity WHERE action = 'claimed' AND project_id = ? ORDER BY id").all(s.app.kanban.projectRow(key).id).map((a) => `${a.actor} ${a.task_key}`);
  assert.deepEqual(taken, [`ann ${one}`, `bob ${key}-2`]);
});

const nothing = { stdout: '', stderr: '', code: 0, slept: 0 };
// Agents of one program, on a project where each task has a folder of its own. Each takes one turn, and `run` stands in for its CLI.
async function together(opts = {}) {
  const key = await lead();
  const repo = tempRepo();
  repo.git('config', 'user.name', 't');
  repo.git('config', 'user.email', 't@t');
  repo.commit({ 'a.txt': 'a' }, 'Start');
  await s.director('PATCH', `/api/projects/${key}`, { repo_path: repo.dir, merge_queue: true });
  const shared = newShared();
  return (agent, run) => createWorker({ ...parseBridgeArgs([key, '--poll', '1'], {}), url: s.base, waitSeconds: 0, repo: repo.dir, once: true, ...opts }, { ...loadAgents({ env: {} }).claude, agent }, { shared, log: () => {}, run, buildMcpPrompt: () => 'x' });
}

test('an agent whose task went to somebody else is ended before the other one works in the same folder', async () => {
  const make = await together();
  const order = [];
  const ann = make('ann', async (command, { signal, cwd }) => {
    order.push(['ann begins']);
    const one = path.basename(cwd);
    // The board gave it away meanwhile.
    s.app.kanban.q("UPDATE tasks SET status = 'todo', assignee = NULL WHERE id = ?").run(s.app.kanban.taskRow(one).id);
    const bob = make('bob', async () => (order.push(['bob begins', signal.aborted]), nothing)).work({});
    await new Promise((r) => signal.addEventListener('abort', r));
    await new Promise((r) => setTimeout(r, 100));
    order.push(['ann ends']);
    bobs = bob;
    return { ...nothing, code: null };
  });
  let bobs;
  await ann.work({});
  await bobs;
  assert.deepEqual(order, [['ann begins'], ['ann ends'], ['bob begins', true]]);
});

test('an agent that hears that its task is somebody else\'s is ended, and one whose word came at a bad moment is not', async () => {
  const make = await together({ beatMs: 30 });
  // The CLI stands in until it is ended, or `atMost` ms. A heartbeat on a busy machine can be late, so only the case that stays is timed short.
  const during = async (change, atMost) => {
    let ended;
    await make('ann', async (command, { signal, cwd }) => {
      s.app.kanban.q(change).run(s.app.kanban.taskRow(path.basename(cwd)).id);
      for (const until = Date.now() + atMost; !signal.aborted && Date.now() < until; ) await new Promise((r) => setTimeout(r, 20));
      ended = signal.aborted;
      return { ...nothing, code: ended ? null : 0 };
    }).work({});
    return ended;
  };
  assert.equal(await during("UPDATE tasks SET status = 'review', assignee = 'ann' WHERE id = ?", 400), false, 'handed in: it may finish what it says');
  s.app.kanban.q("UPDATE tasks SET status = 'todo', assignee = NULL WHERE status = 'review'").run();
  assert.equal(await during("UPDATE tasks SET assignee = 'bob' WHERE id = ?", 20_000), true);
});

test('an agent that is done with a task may finish its last words while another one reviews it', async () => {
  const make = await together();
  let reviewed = false;
  let ended = null;
  await make('ann', async (command, { signal, cwd }) => {
    s.app.kanban.q("UPDATE tasks SET status = 'review', assignee = 'ann' WHERE id = ?").run(s.app.kanban.taskRow(path.basename(cwd)).id);
    await make('bob', async () => ((reviewed = true), nothing)).work({});
    ended = signal.aborted;
    return nothing;
  }).work({});
  assert.deepEqual([reviewed, ended], [true, false]);
});

test('an agent whose worker fails for an unforeseen reason tries again, and the others are not started twice', async () => {
  const key = await lead();
  const lines = [];
  const state = { stopping: false };
  const stop = new AbortController();
  let asked = 0;
  let turns = 0;
  const agents = loadAgents({ env: {} });
  const one = await task(key);
  const running = runAgents({ ...parseBridgeArgs([key, '--agents', 'ann=claude,bob=claude', '--lead', '--wait', '1', '--poll', '1'], {}), url: s.base, repos: { [key]: tmp }, runnerLookMs: 50 }, {
    state, signal: stop.signal, agents, retryMs: 50, exec: async () => ({ stdout: '{"loggedIn": true, "authMethod": "claude.ai"}', stderr: '' }), log: (tag, msg) => lines.push(`${tag}: ${msg}`),
    deps: {
      run: async (command, { cwd }) => ((turns += 1), nothing),
      signIn: async (spec) => {
        if (spec.agent === 'ann' && asked++ < 2) throw new Error('nobody foresaw this');
        return 'ready';
      },
    },
  });
  for (let i = 0; i < 100 && (asked < 3 || !lines.some((l) => l === `ann: implement ${one}`)); i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(lines.filter((l) => l === 'ann: stopped: nobody foresaw this').length, 2, lines.join('\n'));
  const both = await Promise.race([running.then(() => 'ended'), new Promise((r) => setTimeout(r, 500, 'goes on'))]);
  assert.equal(both, 'goes on');
  state.stopping = true;
  stop.abort();
  const ended = await running;
  assert.deepEqual(ended.map((e) => e.agent), ['ann', 'bob']);
});

test('an agent that works quietly keeps its task when the board is restarted, and hands it in once', async () => {
  const dbPath = path.join(tmp, 'under.db');
  let port = 0;
  const open = async () => {
    const app = createApp({ dbPath });
    await new Promise((r) => app.server.listen(port, '127.0.0.1', r));
    port = app.server.address().port;
    return app;
  };
  let app = await open();
  const url = `http://127.0.0.1:${port}`;
  const call = async (method, where, body, agent = 'human') => {
    const res = await fetch(url + where, { method, headers: { 'content-type': 'application/json', 'x-agent': agent, ...(agent === 'human' && { 'x-role': 'director' }) }, body: body && JSON.stringify(body) });
    const out = await res.json();
    assert.ok(res.ok, `${where}: ${JSON.stringify(out).slice(0, 300)}`);
    return out;
  };
  await call('POST', '/api/projects', { key: 'UND', name: 'Under', hands_off: true });
  await call('POST', '/api/projects/UND/loop/start', { participants: PAIR, config: { claim_ttl_minutes: 30 } });
  const { key } = await call('POST', '/api/tasks', { project: 'UND', title: 'Long', status: 'todo' });
  const state = { stopping: false };
  const stop = new AbortController();
  const lines = [];
  let release;
  const quiet = new Promise((resolve) => (release = resolve));
  const running = runAgents({ ...parseBridgeArgs(['UND', '--agents', 'ann=claude,bob=claude', '--no-runner', '--wait', '1', '--poll', '1'], {}), url, repos: { UND: tmp }, beatMs: 50 }, {
    state, signal: stop.signal, agents: loadAgents({ env: {} }), exec: async () => ({ stdout: '{"loggedIn": true, "authMethod": "claude.ai"}', stderr: '' }), log: (tag, msg) => lines.push(`${tag}: ${msg}`),
    deps: { signIn: async () => 'ready', run: async () => {
      if (app.kanban.taskRow(key).status !== 'in_progress') return nothing;
      await quiet;
      await call('POST', `/api/tasks/${key}/submit`, { summary: 'Done' }, app.kanban.taskRow(key).assignee);
      return nothing;
    } },
  });
  const until = async (is) => {
    for (let i = 0; i < 200 && !is(); i++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(is(), lines.join('\n'));
  };
  await until(() => app.kanban.q('SELECT COUNT(*) AS n FROM heard').get().n);
  const holder = app.kanban.taskRow(key).assignee;
  // Its last written word was 40 minutes ago.
  const ago = new Date(Date.now() - 40 * 60_000).toISOString();
  app.kanban.q('UPDATE activity SET created_at = ?').run(ago);
  app.kanban.q('UPDATE tasks SET updated_at = ?').run(ago);
  await app.close();
  app = await open();
  // Its next word is due in a minute.
  app.kanban.heartbeat = () => ({});
  const { nextLoopTurn } = app.kanban;
  let asked = 0;
  app.kanban.nextLoopTurn = (...args) => {
    asked += 1;
    return nextLoopTurn.apply(app.kanban, args);
  };
  await until(() => asked > 1);
  assert.equal(app.kanban.taskRow(key).assignee, holder, 'the other one asked for work in the meantime');
  release();
  await until(() => app.kanban.taskRow(key).status === 'review');
  state.stopping = true;
  stop.abort();
  await running;
  const did = (await call('GET', `/api/tasks/${key}`)).activity.map((a) => a.action);
  assert.deepEqual(['claim_expired', 'submitted'].map((x) => did.filter((a) => a === x).length), [0, 1], did.join());
  await app.close();
});

test('stopping the lead doesn\'t count against the task it was working on', async () => {
  const key = await lead();
  const one = await task(key);
  await worker(key, [() => runCli({ bin: 'sh', args: ['-c', 'sleep 30'] }, { cwd: tmp, timeoutMs: 60_000, started: () => setTimeout(killRunning, 50) })]);
  assert.deepEqual(released(one), ['stopped']);
  assert.equal(s.app.kanban.handedBack(s.app.kanban.taskRow(one), '2000-01-01'), 0);
});

test('a turn that fails because the lead is being stopped doesn\'t count either', async () => {
  const key = await lead();
  const one = await task(key);
  const stop = new AbortController();
  const w = createWorker({ ...parseBridgeArgs([key, '--poll', '1'], {}), url: s.base, waitSeconds: 0, repo: tmp, keep: true }, { ...loadAgents({ env: {} }).claude, agent: 'ann' }, {
    signal: stop.signal, log: () => {}, signIn: async () => 'ready', online: () => true, buildMcpPrompt: () => 'x',
    run: async () => {
      stop.abort();
      throw new Error('This operation was aborted');
    },
  });
  await w.work({});
  assert.deepEqual(released(one), ['stopped']);
});

test('a program that has the number of a CLI from before a restart is left alone', async () => {
  const other = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  const where = { dir: path.join(tmp, 'numbers'), url: s.base, project: 'NUM', agent: 'ann' };
  try {
    for (const cli of [{ pid: other.pid, started: Date.now() - HOUR }, { pid: other.pid }]) {
      const note = new TurnNote(where);
      note.begin({ action: 'plan' });
      note.add({ worker: { pid: 2 ** 22 + 1, started: 1 }, cli });
      assert.equal((await new TurnNote(where).left()).action, 'plan');
      await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual([other.exitCode, other.signalCode], [null, null]);
    }
  } finally {
    other.kill();
  }
});

test('an agent of a lead never leaves for good: when its turns come to nothing, or its CLI is gone, it tries again later', async () => {
  const key = await lead();
  for (let i = 0; i < 3; i++) await task(key, `T${i}`);
  const { out, log } = await worker(key, Array.from({ length: 7 }, () => ({ stderr: 'boom' })));
  assert.equal(out.ended, 'asked');
  assert.match(log, /5 turns in a row came to nothing; the last: its CLI failed \(status 1\): boom\. Trying again in 30 min\./);
  // Nobody foresaw what it said, so whoever reads the update gets to see it.
  const { sections } = (await s.call('GET', `/api/projects/${key}/updates/latest`)).body;
  assert.match(sections.find((x) => x.id === 'needs').items[0].text, /^ann can't work now, and only tries again now and then: 5 turns in a row came to nothing; the last: its CLI failed \(status 1\): boom\.$/);
  const view = (await s.call('GET', `/api/projects/${key}/lead`)).body;
  const html = (await import('../public/lead.js')).leadHtml(view, { participants: '', ago: () => '', fullDate: (d) => d, taskLink: (k) => k });
  assert.match(html, /<strong>ann can’t work now\.<\/strong> 5 turns in a row came to nothing; the last: its CLI failed \(status 1\): boom\. It tries again at about/);
  // What a CLI says about itself goes before what its agent wrote or what else was printed.
  const own = await lead();
  for (let i = 0; i < 3; i++) await task(own, `T${i}`);
  const said = JSON.stringify({ type: 'result', is_error: true, result: 'Something odd\nhappened' });
  assert.match((await worker(own, [{ stdout: said, stderr: 'a warning' }])).log, /its CLI failed \(status 1\): happened/);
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
