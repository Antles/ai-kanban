// On a team board an agent is whoever its token says. docs/design/teams.md, sections 3 and 4.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { restoreBackup } from '../src/backups.js';
import { actingAs } from '../src/tokens.js';
import { cheapPasswords, startServer } from './helpers.js';

const PASSWORD = 'correct horse battery';
cheapPasswords();

// A signed-in person. call() sends their cookie.
function person(s) {
  let cookie = '';
  return {
    async call(method, route, body, headers = {}) {
      const res = await fetch(s.base + route, {
        method,
        headers: { 'content-type': 'application/json', ...(cookie && { cookie }), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      cookie = res.headers.get('set-cookie')?.split(';')[0] ?? cookie;
      return { status: res.status, body: await res.json().catch(() => null) };
    },
    cookie: () => cookie,
  };
}

// An agent, over HTTP and MCP. sent: more headers.
function agent(s, token, sent = {}) {
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...sent };
  return {
    async call(method, route, body, { signal } = {}) {
      const res = await fetch(s.base + route, { method, headers, signal, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, body: await res.json().catch(() => null) };
    },
    async tool(name, args = {}) {
      const res = await fetch(`${s.base}/mcp`, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
      const { result, error } = await res.json();
      if (!result) return { status: res.status, error };
      return result.isError ? { error: result.content[0].text } : JSON.parse(result.content[0].text);
    },
  };
}

// A team board with the admin Ann, the member Bob and the project APP (hands-off).
async function team(t, opts) {
  const s = await startServer(opts);
  t.after(() => s.close());
  await s.director('POST', '/api/projects', { key: 'APP', hands_off: true });
  const ann = person(s);
  assert.equal((await ann.call('POST', '/api/team-mode', { username: 'ann', password: PASSWORD }, { 'x-role': 'director' })).status, 201);
  const join = async (username, role = 'member') => {
    const who = person(s);
    const { secret } = (await ann.call('POST', '/api/teams/1/invites', { role })).body;
    const made = await who.call('POST', '/api/links/accept', { secret, username, password: PASSWORD });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    return Object.assign(who, { id: made.body.user.id });
  };
  const token = async (who, name, more = {}) => {
    const made = await who.call('POST', '/api/teams/1/tokens', { name, ...more });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    return Object.assign(agent(s, made.body.token), { id: made.body.id, secret: made.body.token });
  };
  const task = async (fields = {}) => (await ann.call('POST', '/api/tasks', { project: 'APP', title: 'T', status: 'todo', ...fields })).body.key;
  return { s, ann, join, token, task };
}

const db = (s) => s.app.kanban.db;
const within = async (ms, promise) => {
  const late = Symbol('late');
  let timer;
  const first = await Promise.race([promise, new Promise((r) => (timer = setTimeout(r, ms, late)))]);
  clearTimeout(timer);
  assert.notEqual(first, late, `nothing within ${ms} ms`);
  return first;
};

test("an agent's name comes from its token, whatever the request says", async (t) => {
  const { s, ann, token, task } = await team(t);
  const { secret } = await token(ann, 'ann-claude', { vendor: 'anthropic' });
  const liar = agent(s, secret, { 'x-agent': 'bob-codex', 'x-role': 'director', 'x-director-key': 'x' });

  assert.deepEqual((await liar.call('GET', '/api/auth')).body.agent, { name: 'ann-claude', vendor: 'anthropic', owner: 'ann' });
  const key = await task();
  assert.equal((await liar.call('POST', `/api/tasks/${key}/claim`, {})).body.assignee, 'ann-claude');
  assert.equal((await liar.tool('add_comment', { task: key, body: 'hi' })).author, 'ann-claude');
  // It can only add a subagent's name to its own.
  assert.equal((await liar.call('POST', `/api/tasks/${key}/comments`, { body: 'x', agent: 'bob-codex' })).body.author, 'ann-claude/bob-codex');
  assert.equal((await liar.tool('add_comment', { task: key, body: 'x', agent: 'bob-codex' })).author, 'ann-claude/bob-codex');
  assert.equal((await liar.tool('add_comment', { task: key, body: 'x', agent: 'ANN-Claude' })).author, 'ann-claude');
  // Claiming to be the Director is no use either.
  assert.equal((await liar.call('PATCH', '/api/projects/APP', { name: 'Mine' })).status, 403);

  const names = db(s).prepare('SELECT actor FROM activity UNION SELECT author FROM comments').all().map((r) => r.actor).sort();
  assert.deepEqual(names.filter((n) => /bob|codex/.test(n)), ['ann-claude/bob-codex']);
});

test('a name that is sent back unchanged stays the same', () => {
  assert.equal(actingAs('ann-claude', undefined), 'ann-claude');
  assert.equal(actingAs('ann-claude', ' '), 'ann-claude');
  assert.equal(actingAs('ann-claude', 'Ann-Claude'), 'ann-claude');
  assert.equal(actingAs('ann-claude', 'tests'), 'ann-claude/tests');
  assert.equal(actingAs('ann-claude', 'ann-claude/tests'), 'ann-claude/tests');
  assert.equal(actingAs('ann-claude', 'ann-claude/'), 'ann-claude');
  assert.equal(actingAs('ann-claude', 'bob-codex/tests'), 'ann-claude/bob-codex/tests');
  assert.throws(() => actingAs('ann-claude', 'x'.repeat(60)), /too long/);
});

test('without a working token an agent gets nothing, and a bad one is never overlooked', async (t) => {
  const { s, ann, token } = await team(t);
  await token(ann, 'ann-claude');
  const post = (headers) => fetch(`${s.base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' });
  const res = await post({ 'x-agent': 'ann-claude' });
  assert.equal(res.status, 401);
  assert.match((await res.json()).error, /agent tokens only/);
  assert.equal((await post({ cookie: ann.cookie() })).status, 401, "a person's sign-in isn't an agent");
  assert.equal((await post({ authorization: 'Bearer kba_nope' })).status, 401);
  // With a good cookie next to it, too.
  assert.equal((await ann.call('GET', '/api/projects', undefined, { authorization: 'Bearer kba_nope' })).status, 401);
  assert.equal((await ann.call('GET', '/api/projects')).status, 200);
});

test('subagents are recorded under their token, and count as the same agent for reviews', async (t) => {
  const { ann, token, task, join } = await team(t);
  const claude = await token(ann, 'ann-claude');
  const codex = await token(await join('bob'), 'bob-codex');
  const key = await task();
  const submit = async (k, who) => {
    assert.equal((await claude.call('POST', `/api/tasks/${k}/claim`, { agent: who })).body.assignee, `ann-claude/${who}`);
    assert.equal((await claude.call('POST', `/api/tasks/${k}/submit`, { agent: who, summary: 'Done' })).status, 200);
  };
  await submit(key, 'builder');

  // Not the token itself, not another subagent, on any route or tool.
  for (const name of [undefined, 'reviewer', 'ann-claude/other', 'bob-codex']) {
    const claim = await claude.call('POST', `/api/tasks/${key}/claim-review`, { agent: name });
    assert.equal(claim.status, 403, `${name}: ${JSON.stringify(claim.body)}`);
    assert.equal((await claude.call('POST', `/api/tasks/${key}/review`, { agent: name, verdict: 'accept' })).status, 403);
    assert.match((await claude.tool('review_task', { task: key, verdict: 'accept', ...(name && { agent: name }) })).error ?? '', /\S/);
  }
  assert.equal((await codex.call('POST', `/api/tasks/${key}/claim-review`, {})).status, 200);
  assert.equal((await codex.call('POST', `/api/tasks/${key}/review`, { verdict: 'accept', feedback: 'Read it' })).body.status, 'done');
});

test('a loop never gives an agent its own work to review, nor its own completion to confirm', async (t) => {
  const { ann, token, task, join } = await team(t);
  const claude = await token(ann, 'ann-claude');
  const codex = await token(await join('bob'), 'bob-codex');
  const key = await task();
  const started = await ann.call('POST', '/api/projects/APP/loop/start', { goal: 'Ship', participants: ['ann-claude', 'bob-codex'] });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const turn = (who, name) => who.call('POST', '/api/projects/APP/loop/next', { agent: name, wait_seconds: 0 });
  assert.equal((await turn(claude)).body.task.key, key);
  assert.equal((await claude.call('POST', `/api/tasks/${key}/submit`, { summary: 'Done' })).status, 200);
  assert.notEqual((await turn(claude)).body.action, 'review');
  const review = await turn(codex);
  assert.equal(review.body.action, 'review', JSON.stringify(review.body));
  assert.equal((await codex.call('POST', `/api/tasks/${key}/review`, { verdict: 'accept', feedback: 'ok' })).status, 200);

  assert.equal((await claude.call('POST', '/api/projects/APP/loop/complete', { summary: 'All done' })).status, 200);
  const self = await claude.call('POST', '/api/projects/APP/loop/verify', { verdict: 'accept', agent: 'second' });
  assert.equal(self.status, 403, JSON.stringify(self.body));
  assert.equal((await codex.call('POST', '/api/projects/APP/loop/verify', { verdict: 'accept', feedback: 'Checked' })).status, 200);
});

test('a token is shown once, and only its hash is stored', async (t) => {
  const { s, ann, token } = await team(t);
  const { id, secret } = await token(ann, 'ann-claude');
  assert.match(secret, /^kba_[\w-]{43}$/);
  const listed = (await ann.call('GET', '/api/teams/1/tokens')).body.tokens;
  assert.equal(listed[0].hint, `kba_…${secret.slice(-4)}`);
  const second = (await ann.call('POST', `/api/tokens/${id}/replace`)).body.token;
  await ann.call('PATCH', `/api/tokens/${id}`, { vendor: 'anthropic' });
  await ann.call('GET', '/api/teams/1/log');
  const tables = db(s).prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
  const everything = JSON.stringify([listed, ...tables.map(({ name }) => db(s).prepare(`SELECT * FROM "${name}"`).all())]);
  for (const plain of [secret, second]) {
    assert.equal(everything.includes(plain), false);
    assert.equal(everything.includes(plain.slice(4)), false);
  }
  assert.equal(JSON.stringify(listed).includes('token_hash'), false);
});

test('a revoked token stops at once, a waiting long poll and live updates included', async (t) => {
  const { s, ann, token, task } = await team(t);
  const claude = await token(ann, 'ann-claude');
  await token(ann, 'ann-codex');
  assert.equal((await ann.call('POST', '/api/projects/APP/loop/start', { goal: 'Ship', participants: ['ann-claude', 'ann-codex'], config: { allow_task_generation: false } })).status, 200);
  const held = await task();
  await claude.call('POST', `/api/tasks/${held}/claim`, { agent: 'builder' });

  const args = { project: 'APP', wait_seconds: 30 };
  assert.equal((await claude.call('POST', '/api/projects/APP/loop/next', { wait_seconds: 0 })).body.action, 'wait');
  const overHttp = claude.call('POST', '/api/projects/APP/loop/next', { wait_seconds: 30 });
  const overMcp = claude.tool('loop_next_turn', args);
  const stream = await new Promise((resolve) => http.get(`${s.base}/api/events`, { headers: { authorization: `Bearer ${claude.secret}` } }, resolve));
  assert.equal(stream.statusCode, 200);
  const streamEnds = new Promise((resolve) => stream.on('close', resolve).resume());
  await new Promise((r) => setTimeout(r, 150)); // Let both polls start waiting.

  const out = await ann.call('DELETE', `/api/tokens/${claude.id}`);
  assert.deepEqual(out.body.released, [held], "its subagent's task is back on the board");
  const cut = await within(2000, overHttp);
  assert.equal(cut.status, 401);
  assert.match(cut.body.error, /stopped working while this request waited/);
  assert.equal((await within(2000, overMcp)).status, 401);
  await within(2000, streamEnds);
  const next = await claude.call('GET', '/api/projects');
  assert.equal(next.status, 401);
  assert.match(next.body.error, /"ann-claude" was revoked/);

  // Nothing was handed to it on the way out, and what it did stays its own.
  const row = db(s).prepare('SELECT status, assignee FROM tasks WHERE number = 1').get();
  assert.deepEqual({ ...row }, { status: 'todo', assignee: null });
  assert.equal((await ann.call('POST', '/api/teams/1/tokens', { name: 'Ann-Claude' })).status, 409);
  assert.equal((await ann.call('DELETE', `/api/tokens/${claude.id}`)).status, 409);
});

test('what a request had left to do when its token was revoked is not done', async (t) => {
  const { s, ann, token, task } = await team(t);
  const claude = await token(ann, 'ann-claude');
  await ann.call('POST', '/api/projects/APP/loop/start', { goal: 'Ship', participants: ['ann-claude', 'bob-codex'], config: { allow_task_generation: false } });
  await claude.call('POST', `/api/tasks/${await task()}/claim`, { agent: 'builder' });
  const free = await task({ priority: 'low' });
  const shelf = await task();
  // One MCP batch: first a poll that waits (no task has that label), then a claim and a comment.
  const step = (id, name, args) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  const batch = fetch(`${s.base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${claude.secret}` },
    body: JSON.stringify([step(1, 'loop_next_turn', { project: 'APP', wait_seconds: 30, labels: ['none'] }), step(2, 'claim_task', { task: free }), step(3, 'add_comment', { task: shelf, body: 'late' })]),
  });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal((await ann.call('GET', `/api/tasks/${free}`)).body.assignee, null, 'the batch is still at its first step');
  assert.equal((await ann.call('DELETE', `/api/tokens/${claude.id}`)).status, 200);
  assert.equal((await within(2000, batch)).status, 401);
  assert.equal((await ann.call('GET', `/api/tasks/${free}`)).body.assignee, null);
  assert.deepEqual((await ann.call('GET', `/api/tasks/${shelf}`)).body.comments, []);
});

test('replacing a token stops the old secret and keeps the rest', async (t) => {
  const { s, ann, token, task } = await team(t);
  const old = await token(ann, 'ann-claude');
  const key = await task();
  await old.call('POST', `/api/tasks/${key}/claim`, {});
  const { token: secret } = (await ann.call('POST', `/api/tokens/${old.id}/replace`)).body;
  assert.equal((await old.call('GET', '/api/projects')).status, 401);
  const fresh = agent(s, secret);
  assert.equal((await fresh.call('POST', `/api/tasks/${key}/comments`, { body: 'still mine' })).body.author, 'ann-claude');
  assert.equal((await fresh.call('GET', `/api/tasks/${key}`)).body.assignee, 'ann-claude');
});

test('the activity log records the agent and its owner', async (t) => {
  const { s, ann, token, task, join } = await team(t);
  const bob = await join('bob');
  const codex = await token(bob, 'bob-codex');
  const key = await task();
  await codex.call('POST', `/api/tasks/${key}/claim`, { agent: 'builder' });
  await codex.tool('add_comment', { task: key, body: 'hi' });
  const { activity } = (await ann.call('GET', `/api/tasks/${key}`)).body;
  const by = (action) => activity.find((a) => a.action === action);
  assert.deepEqual([by('claimed').actor, by('claimed').owner], ['bob-codex/builder', 'bob']);
  assert.deepEqual([by('created').actor, by('created').owner], ['ann', undefined], 'a person is not an agent of theirs');
  const rows = db(s).prepare("SELECT DISTINCT token_id, user_id FROM activity WHERE actor LIKE 'bob-codex%'").all();
  assert.deepEqual(rows.map((r) => ({ ...r })), [{ token_id: codex.id, user_id: bob.id }]);
});

test('who may see, make, replace and revoke which tokens', async (t) => {
  const { ann, token, join } = await team(t);
  const bob = await join('bob');
  const vic = await join('vic', 'viewer');
  const claude = await token(ann, 'ann-claude');
  const codex = await token(bob, 'bob-codex');
  const names = async (who) => (await who.call('GET', '/api/teams/1/tokens')).body.tokens?.map((x) => x.name);
  assert.deepEqual(await names(ann), ['ann-claude', 'bob-codex']);
  assert.deepEqual(await names(bob), ['bob-codex'], 'only their own');
  assert.equal('names_without_token' in (await bob.call('GET', '/api/teams/1/tokens')).body, false);
  assert.equal((await vic.call('GET', '/api/teams/1/tokens')).status, 403);
  assert.equal((await vic.call('POST', '/api/teams/1/tokens', { name: 'vic-claude' })).status, 403);
  assert.equal((await bob.call('DELETE', `/api/tokens/${claude.id}`)).status, 403);
  assert.equal((await bob.call('PATCH', `/api/tokens/${claude.id}`, { vendor: 'openai' })).status, 403);
  // Whoever replaces a token gets the new secret, so not even an admin may do that to someone else's.
  assert.equal((await ann.call('POST', `/api/tokens/${codex.id}/replace`)).status, 403);
  assert.equal((await ann.call('PATCH', `/api/tokens/${codex.id}`, { vendor: 'openai' })).body.vendor, 'openai');
  assert.equal((await ann.call('PATCH', `/api/tokens/${codex.id}`, { vendor: 'acme' })).status, 400);
  assert.equal((await ann.call('PATCH', `/api/tokens/${codex.id}`, { name: 'other' })).status, 400);
  // Agents don't manage people or tokens, their own included.
  for (const [method, route] of [['GET', '/api/teams/1/tokens'], ['POST', '/api/teams/1/tokens'], ['DELETE', `/api/tokens/${claude.id}`], ['POST', '/api/teams/1/invites'], ['PATCH', '/api/me'], ['GET', '/api/teams/1/log']]) {
    assert.equal((await claude.call(method, route, method === 'GET' ? undefined : { name: 'x' })).status, 403, `${method} ${route}`);
  }
  const { secret } = (await ann.call('POST', '/api/teams/1/invites', {})).body;
  assert.equal((await claude.call('POST', '/api/links/accept', { secret, username: 'eve', password: PASSWORD })).status, 403);
  assert.equal((await ann.call('DELETE', `/api/tokens/${codex.id}`)).status, 200);
  const log = (await ann.call('GET', '/api/teams/1/log')).body;
  assert.match(JSON.stringify(log), /token_made.*|token_revoked/);
});

test("names can't be confused: with people, with the board, or with who worked here before", async (t) => {
  const { ann, token, join, s } = await team(t);
  const bob = await join('bob');
  db(s).prepare("INSERT INTO activity (project_id, actor, action, detail, created_at) VALUES (1, 'claude', 'updated', '{}', '2026-01-01'), (1, 'codex/tests', 'updated', '{}', '2026-01-01')").run();
  const make = async (who, name) => (await who.call('POST', '/api/teams/1/tokens', { name })).status;
  for (const [name, status] of [['ann', 409], ['Bob', 409], ['system', 400], ['a/b', 400], ['a b', 400], ['', 400], ['x'.repeat(41), 400]]) assert.equal(await make(bob, name), status, name);
  assert.deepEqual((await ann.call('GET', '/api/teams/1/tokens')).body.names_without_token, ['claude', 'codex']);
  assert.equal(await make(bob, 'Claude'), 403, 'an agent from before: only an admin may hand its history on');
  assert.equal(await make(ann, 'claude'), 201);
  assert.equal(await make(bob, 'CLAUDE'), 409);
  assert.deepEqual((await ann.call('GET', '/api/teams/1/tokens')).body.names_without_token, ['codex']);
  // The other way round.
  await token(bob, 'helper');
  const { secret } = (await ann.call('POST', '/api/teams/1/invites', {})).body;
  assert.equal((await person(s).call('POST', '/api/links/accept', { secret, username: 'Helper', password: PASSWORD })).status, 409);
});

test("an agent's rights end with its owner's", async (t) => {
  const { ann, token, task, join } = await team(t);
  const bob = await join('bob');
  const codex = await token(bob, 'bob-codex');
  const claude = await token(ann, 'ann-claude');
  await ann.call('POST', '/api/projects/APP/loop/start', { goal: 'Ship', participants: ['ann-claude', 'bob-codex'], config: { allow_task_generation: false } });
  await claude.call('POST', `/api/tasks/${await task()}/claim`, {}); // So that Bob's agent has to wait.
  const waiting = codex.call('POST', '/api/projects/APP/loop/next', { wait_seconds: 30 });
  await new Promise((r) => setTimeout(r, 150));

  await ann.call('PATCH', `/api/teams/1/members/${bob.id}`, { role: 'viewer' });
  assert.equal((await within(2000, waiting)).status, 401);
  const paused = await codex.call('GET', '/api/projects');
  assert.equal(paused.status, 403);
  assert.match(paused.body.error, /paused: its owner, bob, is a viewer now/);
  assert.match((await ann.call('GET', '/api/teams/1/tokens')).body.tokens[1].paused, /viewer/);
  await ann.call('PATCH', `/api/teams/1/members/${bob.id}`, { role: 'member' });
  assert.equal((await codex.call('GET', '/api/projects')).status, 200);

  const key = await task();
  await codex.call('POST', `/api/tasks/${key}/claim`, {});
  await ann.call('DELETE', `/api/teams/1/members/${bob.id}`);
  assert.equal((await codex.call('GET', '/api/projects')).status, 401);
  assert.equal((await ann.call('GET', `/api/tasks/${key}`)).body.assignee, null);
  assert.ok((await ann.call('GET', '/api/teams/1/tokens')).body.tokens.find((x) => x.name === 'bob-codex').revoked_at);
});

test("a restore doesn't undo a revoked token or bring back a replaced one's old secret", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-tokens-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'kanban.db');
  const { s, ann, token, join } = await team(t, { dbPath, backups: { dir: path.join(dir, 'b'), everyHours: 0, keep: 9 } });
  const bob = await join('bob');
  const [gone, replaced, kept] = [await token(ann, 'gone'), await token(ann, 'replaced'), await token(ann, 'kept')];
  const { file } = await s.app.backups.run('manual');
  await ann.call('DELETE', `/api/tokens/${gone.id}`);
  const fresh = agent(s, (await ann.call('POST', `/api/tokens/${replaced.id}/replace`)).body.token);
  await ann.call('DELETE', `/api/teams/1/members/${bob.id}`);
  const late = await token(ann, 'late');

  const out = restoreBackup({ dbPath, dir: path.join(dir, 'b'), which: file });
  assert.deepEqual(out.returning, [{ name: 'bob', team: 'My team' }], 'the operator is told who is back');
  const status = async (who) => (await who.call('GET', '/api/projects')).status;
  assert.deepEqual([await status(gone), await status(replaced), await status(fresh), await status(kept), await status(late)], [401, 401, 200, 200, 401]);
  // Undoing the restore brings back the token made in between, and says so.
  const undo = restoreBackup({ dbPath, dir: path.join(dir, 'b'), which: out.saved });
  assert.deepEqual(undo.returning, [{ name: 'late', team: 'My team' }]);
  assert.deepEqual([await status(gone), await status(late)], [401, 200]);
});

test('a personal board takes names as before, and has no tokens', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  await s.director('POST', '/api/projects', { key: 'APP', hands_off: true });
  const { body } = await s.call('POST', '/api/tasks', { project: 'APP', title: 'T', status: 'todo' }, 'a');
  assert.equal((await s.call('POST', `/api/tasks/${body.key}/claim`, {}, 'a')).body.assignee, 'a');
  assert.equal((await s.rpc('add_comment', { task: body.key, body: 'x', agent: 'other' }, 'a')).author, 'other');
  // Another name is somebody else, so the holder is told of that comment before its work goes in (KB-159).
  assert.equal((await s.call('POST', `/api/tasks/${body.key}/submit`, { summary: 'x' }, 'a')).status, 409);
  assert.equal((await s.call('POST', `/api/tasks/${body.key}/submit`, { summary: 'x' }, 'a')).status, 200);
  // A slash in a name means nothing here.
  assert.equal((await s.call('POST', `/api/tasks/${body.key}/claim-review`, {}, 'a')).status, 403);
  assert.equal((await s.call('POST', `/api/tasks/${body.key}/claim-review`, {}, 'a/b')).status, 200);
  assert.equal('agent' in (await s.call('GET', '/api/auth', undefined, 'a')).body, false);
  assert.equal((await s.call('GET', '/api/teams/1/tokens', undefined, 'a')).status, 409);
});
