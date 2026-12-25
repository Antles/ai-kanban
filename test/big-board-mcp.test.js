// get_board over MCP answers with the short board when the whole one is too long to be read; full: true and HTTP give all of it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.js';

const LIMIT = 50_000;

async function boardServer(t, tasks) {
  const server = await startServer();
  t.after(() => server.close());
  const { kanban } = server.app;
  await kanban.createProject({ key: 'BIG' }, 'human', { role: 'director' });
  await kanban.createTasks(
    Array.from({ length: tasks }, (_, i) => ({ project: 'BIG', title: `Task ${i}`, labels: ['ui'], description: 'd'.repeat(500) })),
    'tester',
  );
  // The text get_board answers with, as sent.
  const get = async (args = {}) => (await server.mcp('tools/call', { name: 'get_board', arguments: { project: 'BIG', ...args } })).content[0].text;
  const whole = () => JSON.stringify(kanban.getBoard('BIG'));
  const http = async () => JSON.stringify((await server.call('GET', '/api/projects/BIG/board')).body);
  return { ...server, kanban, get, whole, http };
}

test('a small board is answered whole, up to exactly 50,000 characters', async (t) => {
  const { kanban, get, whole, http } = await boardServer(t, 5);
  assert.equal(await get(), whole());
  assert.equal(await get({ full: true }), whole());
  assert.equal(await http(), whole());

  const [first] = kanban.listTasks({ project: 'BIG' });
  const describe = (length) => kanban.db.prepare('UPDATE tasks SET description = ? WHERE id = ?').run('x'.repeat(length), first.id);
  describe(0);
  const room = LIMIT - whole().length;
  describe(room);
  assert.equal(whole().length, LIMIT);
  assert.equal(await get(), whole());

  describe(room + 1);
  assert.equal(whole().length, LIMIT + 1);
  const short = await get();
  assert.ok(short.length < LIMIT);
  assert.match(JSON.parse(short).project.shortened, new RegExp(`whole one is ${LIMIT + 1} characters.*full: true`));
  assert.equal(await get({ full: false }), short);
});

test('a big board comes short over MCP, whole with full: true and over HTTP', async (t) => {
  const { kanban, rpc, get, whole, http } = await boardServer(t, 150);
  await kanban.createEpic('BIG', { title: 'An epic' }, 'tester');
  assert.ok(whole().length > LIMIT);

  const text = await get();
  assert.ok(text.length < LIMIT, `${text.length} characters`);
  const short = JSON.parse(text);
  assert.deepEqual(Object.keys(short), Object.keys(kanban.getBoard('BIG')));
  const listed = await rpc('list_tasks', { project: 'BIG', status: 'backlog' });
  const { tasks } = short.columns.find((c) => c.status === 'backlog');
  assert.deepEqual(tasks[0], listed.find((x) => x.key === tasks[0].key));
  assert.equal(tasks.length, 150);

  assert.equal(await get({ full: true }), whole());
  assert.equal(await http(), whole());
});
