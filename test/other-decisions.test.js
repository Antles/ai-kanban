import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.js';

let s;
before(async () => {
  s = await startServer();
});
after(() => s.close());

const decide = (key, title, tags) => s.director('POST', `/api/projects/${key}/decisions`, { title, decision: 'ok', tags });
const task = async (key, fields = {}) => (await s.call('POST', '/api/tasks', { project: key, title: 't', status: 'todo', ...fields })).body.key;
const project = (key, fields = {}) => s.director('POST', '/api/projects', { key, name: key, ...fields });
const ids = (field) => field.list.map((d) => d.id);
const id = (n) => `D-${String(n).padStart(3, '0')}`;
const down = (from, to) => Array.from({ length: from - to + 1 }, (_, i) => id(from - i));

test('a task without labels or epic gets the titles: untagged first, then newest first', async () => {
  await project('AA');
  await decide('AA', 'oldest, untagged');
  for (let i = 2; i <= 12; i++) await decide('AA', `ruling ${i}`, ['other']);
  const b = (await s.call('POST', `/api/tasks/${await task('AA')}/claim`, {}, 'a1')).body;
  assert.equal(b.decisions, undefined);
  assert.deepEqual(ids(b.other_decisions), [id(1), ...down(12, 2)]);
  assert.deepEqual(b.other_decisions.list[0], { id: 'D-001', title: 'oldest, untagged' });
  assert.match(b.other_decisions.note, /get_decision, or GET \/api\/projects\/AA\/decisions\/D-001/);
  assert.equal('not_listed' in b.other_decisions, false);
});

test('matching ones are carried in full, and those beyond the 10 are named', async () => {
  await project('BB');
  for (let i = 1; i <= 12; i++) await decide('BB', `ui ${i}`, ['ui']);
  const b = (await s.call('POST', `/api/tasks/${await task('BB', { labels: ['ui'] })}/claim`, {}, 'b1')).body;
  assert.deepEqual(b.decisions.map((d) => d.id), down(12, 3));
  assert.deepEqual(ids(b.other_decisions), [id(2), id(1)]);
});

test('no field when there is no decision, or the briefing carries all', async () => {
  await project('CC');
  const none = (await s.call('POST', `/api/tasks/${await task('CC')}/claim`, {}, 'c1')).body;
  assert.equal('other_decisions' in none, false);
  await decide('CC', 'x', ['ui']);
  const all = (await s.call('POST', `/api/tasks/${await task('CC', { labels: ['ui'] })}/claim`, {}, 'c2')).body;
  assert.equal(all.decisions.length, 1);
  assert.equal('other_decisions' in all, false);
});

test('the field stays within 1,500 characters and counts what it leaves out', async () => {
  for (const [key, title] of [['DD', 'x'.repeat(300)], ['EE', '"\\'.repeat(150)], ['FF', '🎯'.repeat(150)], ['GG', `a${'🎯'.repeat(149)}`]]) {
    await project(key);
    for (let i = 0; i < 60; i++) await decide(key, title);
    const { other_decisions: field } = (await s.call('POST', `/api/tasks/${await task(key)}/claim`, {}, `${key}-agent`)).body;
    assert.ok(JSON.stringify(field).length <= 1500, `${key}: ${JSON.stringify(field).length}`);
    assert.ok(field.list.length > 0);
    assert.equal(field.list.length + field.not_listed, 60);
    for (const d of field.list) assert.ok(d.title.length <= 120 && d.title.isWellFormed(), d.title);
  }
});

test('building and review briefings carry it, on every way to one, over HTTP and MCP', async () => {
  await project('HH', { hands_off: true });
  await decide('HH', 'untagged');
  const has = (b, how) => assert.deepEqual(ids(b.other_decisions), ['D-001'], how);
  const submit = (key, agent) => s.call('POST', `/api/tasks/${key}/submit`, { summary: 'done' }, agent);

  const a = await task('HH');
  has((await s.rpc('claim_task', { task: a, agent: 'h1' })), 'claim_task');
  await submit(a, 'h1');
  has((await s.rpc('claim_review', { task: a, agent: 'h2' })), 'claim_review');

  const b = await task('HH');
  has((await s.rpc('claim_next_task', { project: 'HH', agent: 'h3' })).task, 'claim_next_task over MCP');
  await submit(b, 'h3');
  has((await s.call('POST', `/api/tasks/${b}/claim-review`, {}, 'h4')).body, 'claim-review over HTTP');

  await task('HH');
  has((await s.call('POST', '/api/projects/HH/claim-next', {}, 'h5')).body.task, 'claim-next over HTTP');

  await project('II', { hands_off: true });
  await decide('II', 'untagged');
  const c = await task('II');
  await s.call('POST', '/api/projects/II/loop/start', { agents: ['i1', 'i2'] }, 'i1');
  const build = (await s.call('POST', '/api/projects/II/loop/next', {}, 'i1')).body;
  assert.equal(build.action, 'implement', JSON.stringify(build));
  has(build.task, 'implement turn');
  assert.doesNotMatch(build.instructions, /get_decision/);
  await submit(c, 'i1');
  const review = await s.rpc('loop_next_turn', { project: 'II', agent: 'i2' });
  assert.equal(review.action, 'review', JSON.stringify(review));
  has(review.task, 'review turn');
  assert.doesNotMatch(review.instructions, /get_decision/);
});
