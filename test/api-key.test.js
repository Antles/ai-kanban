// A personal board's API key stays out of web addresses: the page trades it for a cookie.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { startServer } from './helpers.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEY = 'pick-a-secret';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

const start = async (t, opts) => {
  const s = await startServer({ apiKey: KEY, ...opts });
  t.after(() => s.close());
  return s;
};
const send = (s, method, route, { body, headers = {} } = {}) =>
  fetch(s.base + route, { method, headers: { 'content-type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
const trade = async (s, key = KEY) => {
  const res = await send(s, 'POST', '/api/session', { body: { api_key: key } });
  return { status: res.status, set: res.headers.get('set-cookie'), cookie: res.headers.get('set-cookie')?.split(';')[0], body: await res.json() };
};
// Live updates, as a browser asks for them: with a cookie and nothing else.
const stream = (s, headers) => new Promise((resolve) => http.get(`${s.base}/api/events`, { headers }, resolve));

test('the key buys a cookie, which is enough for live updates, images and everything else', async (t) => {
  const s = await start(t);
  const { status, set, cookie, body } = await trade(s);
  assert.equal(status, 201);
  assert.deepEqual(body, { api_key: 'accepted' });
  assert.match(set, /^kanban_session_\w+=[\w-]{43}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+$/);

  const headers = { cookie };
  assert.equal((await send(s, 'POST', '/api/projects', { body: { key: 'APP' }, headers })).status, 201);
  await send(s, 'POST', '/api/tasks', { body: { project: 'APP', title: 'T' }, headers });
  const up = await fetch(`${s.base}/api/tasks/APP-1/attachments?filename=a.png`, { method: 'POST', headers: { ...headers, 'content-type': 'image/png' }, body: PNG });
  const { url } = await up.json();
  assert.equal(url.includes('?'), false);
  assert.equal((await fetch(s.base + url, { headers })).headers.get('content-type'), 'image/png');
  assert.equal((await fetch(s.base + url)).status, 401);

  const live = await stream(s, headers);
  assert.equal(live.statusCode, 200);
  const change = new Promise((resolve) => live.on('data', (d) => String(d).includes('event: change') && resolve(String(d))));
  await send(s, 'POST', '/api/tasks', { body: { project: 'APP', title: 'Second' }, headers });
  assert.match(await change, /APP-2/);
  assert.equal((await stream(s, {})).statusCode, 401);

  // Forgetting the key ends it at once.
  const ended = new Promise((resolve) => live.on('close', resolve));
  assert.equal((await send(s, 'DELETE', '/api/session', { headers })).status, 200);
  await ended;
  assert.equal((await send(s, 'GET', '/api/projects', { headers })).status, 401);
});

test('a wrong key buys nothing, and a board without a key has nothing to trade', async (t) => {
  const s = await start(t);
  for (const key of ['nope', '', null, 7]) assert.equal((await trade(s, key)).status, 401, String(key));
  assert.equal((await send(s, 'GET', '/api/projects', { headers: { cookie: 'kanban_session_x=y' } })).status, 401);
  const open = await start(t, { apiKey: '' });
  assert.equal((await trade(open)).status, 409);
});

test('changing the key ends what the old one bought, and neither is stored', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-key-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'kanban.db');
  const run = async (apiKey, fn) => {
    const s = await startServer({ dbPath, apiKey });
    try {
      return await fn(s);
    } finally {
      await s.close();
    }
  };
  const status = (cookie) => async (s) => (await send(s, 'GET', '/api/projects', { headers: { cookie } })).status;
  const cookie = await run(KEY, async (s) => (await trade(s)).cookie);
  assert.equal(await run(KEY, status(cookie)), 200, 'a restart changes nothing');
  assert.equal(await run('another-secret', status(cookie)), 401);
  const stored = fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), 'latin1')).join('');
  assert.equal(stored.includes(KEY), false);
  assert.equal(stored.includes(cookie.split('=')[1]), false);
});

test('?api_key= still works on a personal board, with one warning that does not repeat the key', async (t) => {
  const lines = [];
  const s = await start(t, { log: (line) => lines.push(line) });
  for (const route of ['/api/projects', '/api/tasks']) assert.equal((await send(s, 'GET', `${route}?api_key=${KEY}`)).status, 200);
  assert.equal((await send(s, 'GET', '/api/projects?api_key=nope')).status, 401);
  const warnings = lines.filter((l) => /api_key/.test(l));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /\/api\/projects had the API key in its address.*Authorization: Bearer/);
  assert.equal(lines.join('\n').includes(KEY), false);
});

test('a team board refuses keys and tokens in addresses, even from someone who is signed in', async (t) => {
  const s = await start(t);
  const before = (await trade(s)).cookie;
  const made = await send(s, 'POST', '/api/team-mode', { body: { username: 'ann', password: 'correct horse battery' }, headers: { cookie: before, 'x-role': 'director' } });
  assert.equal(made.status, 201);
  const cookie = made.headers.get('set-cookie').split(';')[0];
  const { token } = await (await send(s, 'POST', '/api/teams/1/tokens', { body: { name: 'ann-claude' }, headers: { cookie } })).json();
  assert.equal((await send(s, 'GET', '/api/projects', { headers: { cookie } })).status, 200);
  for (const [key, headers] of [[KEY, {}], [token, {}], [KEY, { cookie }], [token, { authorization: `Bearer ${token}` }]]) {
    const res = await send(s, 'GET', `/api/projects?api_key=${key}`, { headers });
    assert.equal(res.status, 401);
    assert.match((await res.json()).error, /doesn't take keys in web addresses/);
  }
  assert.equal((await stream(s, { cookie: before })).statusCode, 401, 'what the key bought ended with personal mode');
  assert.equal((await trade(s)).status, 409);
});

test('no page puts a key in an address or keeps it, and the API docs suggest neither', async (t) => {
  const files = fs.readdirSync(path.join(REPO, 'public')).filter((f) => /\.(js|html)$/.test(f));
  assert.ok(files.includes('key.js'));
  for (const file of files) {
    const text = fs.readFileSync(path.join(REPO, 'public', file), 'utf8');
    assert.doesNotMatch(text, /\b(api_?key|token)=/i, file);
    assert.doesNotMatch(text, /set(Item)?\(\s*'kanban\.apiKey'/, file);
  }
  const s = await start(t);
  for (const route of ['/api/openapi.json', '/api/guide']) assert.doesNotMatch(await (await fetch(s.base + route)).text(), /\?api_key/);
});
