import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.js';

// Claude Code saves a tool's answer to a file above 50,000 characters, unless tools/list declares a limit for that
// tool (_meta["anthropic/maxResultSizeChars"]). The four that hand out briefings do (KB-148).
const BRIEFING_TOOLS = ['claim_next_task', 'claim_review', 'claim_task', 'loop_next_turn'];
const LIMIT = 100_000;

let s;
before(async () => {
  s = await startServer();
});
after(() => s.close());

const declared = (tools) => Object.fromEntries(tools.filter((t) => '_meta' in t).map((t) => [t.name, t._meta]));
const expected = Object.fromEntries(BRIEFING_TOOLS.map((name) => [name, { 'anthropic/maxResultSizeChars': LIMIT }]));
const byName = (tools) => Object.fromEntries(tools.map((t) => [t.name, t]));

test('only the tools that hand out briefings declare a result limit, on an open board', async () => {
  assert.deepEqual(declared((await s.mcp('tools/list')).tools), expected);
});

test('the same on a team board', async (t) => {
  const team = await startServer();
  t.after(() => team.close());
  const open = (await team.mcp('tools/list')).tools;
  const made = await fetch(`${team.base}/api/team-mode`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-role': 'director' },
    body: JSON.stringify({ username: 'ann', password: 'correct horse battery' }),
  });
  assert.equal(made.status, 201);
  const headers = { 'content-type': 'application/json', cookie: made.headers.get('set-cookie').split(';')[0] };
  const made2 = await fetch(`${team.base}/api/teams/1/tokens`, { method: 'POST', headers, body: JSON.stringify({ name: 'bot' }) });
  const token = await made2.json();
  assert.equal(made2.status, 201, JSON.stringify(token));
  const res = await fetch(`${team.base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token.token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  const { result } = await res.json();
  const { tools } = result;
  assert.ok(tools.length < open.length, 'the list is the team one');
  assert.deepEqual(declared(tools), expected);
});

// Some clients refuse a schema without it, and with it every tool of the server.
test('every array that a tool takes says what is in it', async () => {
  const without = [];
  let arrays = 0;
  const look = (schema, at) => {
    if (!schema || typeof schema !== 'object') return;
    if ([schema.type].flat().includes('array') && ++arrays && !schema.items) without.push(at);
    for (const [name, inside] of Object.entries(schema)) look(inside, `${at}.${name}`);
  };
  for (const tool of (await s.mcp('tools/list')).tools) look(tool.inputSchema, tool.name);
  assert.ok(arrays > 40, `${arrays} arrays`);
  assert.deepEqual(without, []);
});

test("create_epic's shortened fields are still said in full by create_task", async () => {
  const tools = byName((await s.mcp('tools/list')).tools);
  const prop = (tool, name) => tools[tool].inputSchema.properties[name];
  assert.deepEqual(prop('create_epic', 'labels'), { type: 'array', items: { type: 'string' }, description: 'See create_task.' });
  assert.match(prop('create_task', 'labels').description, /^Free-form labels.*unlock label \(e\.g\. golden-change\) is Director-only; ask_director for it \(not needed if hands_off\)\.$/);
});

// About 80,000 characters of ordinary prose, the last comment with a word found nowhere else.
const LAST = 'The last word on this is pangolin.';
async function longTask(key) {
  await s.director('POST', '/api/projects', { key, hands_off: true });
  const task = await s.rpc('create_task', { project: key, title: 'A long story', status: 'todo' });
  const sentence = 'We looked at the queue again and the retry still waits longer than it should after a restart. ';
  for (let i = 0; i < 16; i++) await s.rpc('add_comment', { task: task.key, body: `Note ${i}. ${sentence.repeat(53)}` });
  await s.rpc('add_comment', { task: task.key, body: LAST });
  return task.key;
}

// The text of a tool's answer as a client gets it.
async function answer(name, args, agent) {
  const res = await fetch(`${s.base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agent': agent },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const { result } = await res.json();
  assert.ok(!result.isError, result.content[0].text);
  return result.content[0].text;
}

function holdsItAll(text, name) {
  assert.ok(text.includes(LAST), `${name} lacks the last comment`);
  assert.ok(text.length > 50_000 && text.length <= LIMIT, `${name} answered with ${text.length} characters`);
}

test('a long briefing is whole in every answer that hands it out, and within the limit', async () => {
  const claimed = await longTask('ONE');
  holdsItAll(await answer('claim_task', { task: claimed }, 'ann'), 'claim_task');

  await longTask('TWO');
  holdsItAll(await answer('claim_next_task', { project: 'TWO' }, 'ann'), 'claim_next_task');

  const submitted = await longTask('THREE');
  await s.rpc('claim_task', { task: submitted }, 'ann');
  await s.rpc('submit_for_review', { task: submitted, summary: 'Done' }, 'ann');
  holdsItAll(await answer('claim_review', { task: submitted }, 'bob'), 'claim_review');

  const looped = await longTask('FOUR');
  await s.rpc('loop_start', { project: 'FOUR', goal: 'Finish it', participants: ['ann', 'bob'] }, 'ann');
  const implement = await answer('loop_next_turn', { project: 'FOUR' }, 'ann');
  assert.equal(JSON.parse(implement).action, 'implement');
  holdsItAll(implement, 'loop_next_turn (implement)');
  await s.rpc('submit_for_review', { task: looped, summary: 'Done' }, 'ann');
  const review = await answer('loop_next_turn', { project: 'FOUR' }, 'bob');
  assert.equal(JSON.parse(review).action, 'review');
  holdsItAll(review, 'loop_next_turn (review)');
});
