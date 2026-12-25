import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildKickoffPrompt } from '../scripts/launch-gemini-loop.js';
import { renderClaudeLoopCommand } from '../scripts/install-claude-loop.js';
import { startServer } from './helpers.js';

// A board with a running loop of ann and bob. Nothing here sleeps: a held call's waits are recorded, and the clock is moved past them.
async function board(t, config = {}) {
  const s = await startServer();
  t.after(() => s.close());
  await s.director('POST', '/api/projects', { key: 'LONG', name: 'Long waits' });
  const started = await s.director('POST', '/api/projects/LONG/loop/start', { goal: 'Ship', participants: ['ann', 'bob'], config: { allow_task_generation: false, ...config } });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const task = async () => (await s.call('POST', '/api/tasks', { project: 'LONG', title: 'work', status: 'todo', criteria: ['works'] })).body.key;
  const get = async (key) => (await s.call('GET', `/api/tasks/${key}`)).body;
  return { s, task, get };
}

function skipWaits(t, s, during = () => {}) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  // The board's clock for quiet time holds the real Date.now from when it was made.
  t.mock.method(s.app.kanban.awake, 'clock', () => Date.now());
  const waits = [];
  t.mock.method(s.app.kanban, 'waitForChange', async (project, ms) => {
    waits.push(ms);
    t.mock.timers.tick(ms);
    during(waits);
    return null;
  });
  return waits;
}

const sum = (list) => list.reduce((a, b) => a + b, 0);

// A call that is really waiting, once the board says so.
async function held(s, start) {
  const wait = s.app.kanban.waitForChange;
  let waiting;
  const began = new Promise((resolve) => (waiting = resolve));
  s.app.kanban.waitForChange = (...args) => {
    const result = wait(...args);
    waiting();
    return result;
  };
  const answer = start();
  await began;
  s.app.kanban.waitForChange = wait;
  return { answer };
}

test('a claim that expires while a call is held is picked up by that call within 25 s', async (t) => {
  const { s, task, get } = await board(t, { claim_ttl_minutes: 1 });
  const key = await task();
  await s.call('POST', `/api/tasks/${key}/claim`, {}, 'ann');
  const waits = skipWaits(t, s);
  const began = Date.now();
  const turn = await s.rpc('loop_next_turn', { project: 'LONG', wait_seconds: 240 }, 'bob');
  assert.equal(turn.action, 'implement', JSON.stringify(turn));
  assert.equal(turn.task.key, key);
  assert.equal((await get(key)).assignee, 'bob');
  assert.ok(Date.now() - began <= 85_000, `picked up after ${Date.now() - began} ms`);
  assert.ok(waits.every((ms) => ms <= 25_000), `${waits}`);
});

test('wait_seconds up to 240 is held in full over HTTP and MCP, and more is capped at 240', async (t) => {
  const { s } = await board(t);
  // No planner, so that waiting stays waiting.
  await s.director('PATCH', '/api/projects/LONG/loop', { participants: [{ agent: 'ann', roles: ['implement'] }, { agent: 'bob', roles: ['implement'] }] });
  const waits = skipWaits(t, s);
  const asks = {
    HTTP: async (wait_seconds) => (await s.call('POST', '/api/projects/LONG/loop/next', { wait_seconds }, 'ann')).body,
    MCP: (wait_seconds) => s.rpc('loop_next_turn', { project: 'LONG', wait_seconds }, 'ann'),
  };
  for (const [name, ask] of Object.entries(asks)) {
    for (const [asked, seconds] of [[55, 55], [240, 240], [241, 240], [3600, 240]]) {
      waits.length = 0;
      const turn = await ask(asked);
      assert.equal(turn.action, 'wait', `${name} ${asked}: ${JSON.stringify(turn)}`);
      assert.equal(sum(waits), seconds * 1000, `${name} ${asked}`);
      assert.ok(waits.every((ms) => ms <= 25_000), `${name} ${asked}: ${waits}`);
    }
  }
});

test('an agent in one long call stays seen, and keeps its claim and its review', async (t) => {
  const { s, task, get } = await board(t, { claim_ttl_minutes: 5 });
  await s.director('PATCH', '/api/projects/LONG', { hands_off: true });
  const reviewing = await task();
  await s.call('POST', `/api/tasks/${reviewing}/claim`, {}, 'bob');
  await s.call('POST', `/api/tasks/${reviewing}/submit`, { summary: 'Done' }, 'bob');
  await s.call('POST', `/api/tasks/${reviewing}/claim-review`, {}, 'ann');
  const working = await task();
  await s.call('POST', `/api/tasks/${working}/claim`, {}, 'ann');
  // ann waits as bob, who has nothing to do, so that the call isn't answered with ann's own review.
  const seen = [];
  const waits = skipWaits(t, s, () => seen.push(Date.parse(s.app.kanban.getLoop('LONG').seen.bob)));
  await s.director('PATCH', '/api/projects/LONG/loop', { participants: [{ agent: 'ann', roles: ['implement', 'review'] }, { agent: 'bob', roles: ['implement'] }] });
  const turn = await s.rpc('loop_next_turn', { project: 'LONG', wait_seconds: 240 }, 'bob');
  assert.equal(turn.action, 'wait', JSON.stringify(turn));
  assert.equal(sum(waits), 240_000);
  // Each wait is followed by a new look, so bob was never longer than one of them without being seen.
  for (let i = 1; i < seen.length; i++) assert.equal(seen[i] - seen[i - 1], waits[i - 1], `${seen}`);
  assert.equal((await get(working)).assignee, 'ann');
  assert.equal((await get(reviewing)).review_assignee, 'ann');
});

test('submitted work wakes a held call at once', { timeout: 10_000 }, async (t) => {
  const { s, task } = await board(t);
  await s.director('PATCH', '/api/projects/LONG', { hands_off: true });
  const key = await task();
  await s.call('POST', `/api/tasks/${key}/claim`, {}, 'ann');
  const { answer } = await held(s, () => s.rpc('loop_next_turn', { project: 'LONG', wait_seconds: 240 }, 'bob'));
  const sent = Date.now();
  await s.call('POST', `/api/tasks/${key}/submit`, { summary: 'Done' }, 'ann');
  const turn = await answer;
  assert.equal(turn.action, 'review', JSON.stringify(turn));
  assert.equal(turn.task.key, key);
  assert.ok(Date.now() - sent < 5_000);
});

test('a held call that is cancelled claims nothing', { timeout: 10_000 }, async (t) => {
  const { s, task, get } = await board(t);
  // ann plans nothing and bob's call only waits, until there is work.
  await s.director('PATCH', '/api/projects/LONG/loop', { participants: [{ agent: 'ann', roles: ['implement'] }, { agent: 'bob', roles: ['implement'] }] });
  const gone = new AbortController();
  const { answer } = await held(s, () => s.app.kanban.nextLoopTurn('LONG', 'bob', { wait_seconds: 240 }, gone.signal));
  gone.abort();
  const key = await task();
  assert.equal((await answer).reason, 'The request was cancelled.');
  assert.equal((await get(key)).assignee, null);
});

test('every text for an agent in an open session says to wait 55 s', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const file = (name) => fs.readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
  const app = file('public/app.js');
  const from = app.indexOf('function openSessionPrompt(');
  assert.notEqual(from, -1, 'public/app.js has openSessionPrompt');
  const texts = {
    'MCP instructions': [(await s.mcp('initialize', { protocolVersion: '2025-06-18' })).instructions, 1],
    'loop_next_turn description': [(await s.mcp('tools/list')).tools.find((tool) => tool.name === 'loop_next_turn').description, 1],
    'agent guide': [(await s.call('GET', '/api/guide')).body, 1],
    'prompt in the Loop view': [app.slice(from, app.indexOf('\n}', from)), 2],
    'prompt for the second window': [buildKickoffPrompt('APP', 'codex'), 2],
    'installed /kanban-loop': [renderClaudeLoopCommand({}), 2],
    "this repo's /kanban-loop": [file('.claude/commands/kanban-loop.md'), 2],
  };
  for (const [name, [text, times]] of Object.entries(texts)) {
    const said = [...text.matchAll(/wait_seconds\W*(\d+)/g)].map((m) => Number(m[1]));
    assert.deepEqual(said, Array(times).fill(55), name);
  }
});
