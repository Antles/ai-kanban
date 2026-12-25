// The short form of a board that is too long to be read (src/big-board.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { shortBoard } from '../src/big-board.js';
import { startServer } from './helpers.js';

const LIMIT = 50_000;
const director = { role: 'director' };
const FIELDS = ['priority', 'estimate', 'epic', 'criteria', 'labels'];

// As list_tasks makes a task short (src/mcp.js).
const summary = (t) => ({
  key: t.key,
  title: t.title,
  status: t.status,
  type: t.type,
  priority: t.priority,
  ...(t.labels.length && { labels: t.labels }),
  ...(t.epic && { epic: t.epic }),
  ...(t.sprint && { sprint: t.sprint }),
  ...(t.estimate !== null && { estimate: t.estimate }),
  ...(t.assignee && { assignee: t.assignee }),
  ...(t.blocked && { blocked: true }),
  ...(t.waiting_on_director && { waiting_on_director: true }),
  ...(t.missing_fields && { missing_fields: t.missing_fields }),
});

async function boardServer(t, settings = {}) {
  const server = await startServer();
  t.after(() => server.close());
  const { kanban } = server.app;
  await kanban.createProject({ key: 'BIG', ...settings }, 'human', director);
  return { ...server, kanban };
}

// Creates the tasks, then puts each where it belongs without going through claims and reviews. counts: how many for each status.
async function fill(kanban, counts, task = () => ({})) {
  const statuses = Object.entries(counts).flatMap(([status, n]) => Array(n).fill(status));
  const made = [];
  for (let at = 0; at < statuses.length; at += 200) {
    const batch = statuses.slice(at, at + 200).map((_, i) => ({ project: 'BIG', title: `Task ${at + i}`, ...task(at + i) }));
    made.push(...(await kanban.createTasks(batch, 'tester')));
  }
  const handoff = JSON.stringify({ summary: 'h'.repeat(1500), submitted_at: '2026-01-01T00:00:00.000Z' });
  const set = kanban.db.prepare('UPDATE tasks SET status = ?, handoff = ?, completed_at = ? WHERE id = ?');
  made.forEach((m, i) => {
    const status = statuses[i];
    // Not in the order of the keys, so that the latest done aren't the last on the board.
    const completed = status === 'done' ? new Date(Date.UTC(2026, 0, 1, 0, (i * 137) % 1009)).toISOString() : null;
    set.run(status, status === 'done' || status === 'review' ? handoff : null, completed, m.id);
  });
  return made;
}

// Every list that says it left something out, with what it shows.
function cuts(value, path = '', found = []) {
  if (Array.isArray(value)) {
    const last = value.at(-1);
    if (last && last.left_out !== undefined && !last.tasks) found.push({ path, shown: value.length - 1, ...last });
    value.forEach((v, i) => cuts(v, `${path}[${i}]`, found));
  } else if (value && typeof value === 'object') {
    if (value.tasks && value.status && value.left_out !== undefined) found.push({ path, shown: value.tasks.length, left_out: value.left_out, read: value.read });
    for (const [k, v] of Object.entries(value)) cuts(v, path ? `${path}.${k}` : k, found);
  }
  return found;
}

const at = (value, path) => path.split(/[.[\]]+/).filter(Boolean).reduce((v, k) => v[k], value);
const keys = (column) => column.tasks.map((t) => t.key);
const column = (board, status) => board.columns.find((c) => c.status === status);
const underLimit = (short) => assert.ok(JSON.stringify(short).length < LIMIT, `${JSON.stringify(short).length} characters`);

// What holds whatever is on the board.
function keepsWhatMatters(board, short) {
  underLimit(short);
  assert.equal(short.next_up, board.next_up);
  if (board.next_up) assert.ok(keys(column(short, 'todo')).includes(board.next_up));
  for (const field of ['required_fields', 'allowed_estimates']) assert.deepEqual(short.project[field], board.project[field]);
  for (const c of board.columns) assert.equal(column(short, c.status).count, c.tasks.length, c.status);
  for (const status of ['in_progress', 'review']) assert.deepEqual(keys(column(short, status)), keys(column(board, status)), status);
}

const long = (n, text = 'word ') => text.repeat(Math.ceil(n / text.length)).slice(0, n);
const EACH_FIELD = { priority: 'high', estimate: 3, labels: ['one', 'two'], criteria: [long(400), long(400)], description: long(1500) };

test('400 tasks and 10 epics fit, with what is next and under way', async (t) => {
  const { kanban } = await boardServer(t);
  const epics = [];
  for (let i = 0; i < 10; i++) epics.push(await kanban.createEpic('BIG', { title: `Epic ${i}`, description: long(1500) }, 'tester'));
  await fill(kanban, { done: 300, backlog: 25, todo: 25, in_progress: 25, review: 25 }, (i) => ({ ...EACH_FIELD, epic: epics[i % 10].key }));
  await kanban.updateProject('BIG', { required_fields: FIELDS, allowed_estimates: [1, 2, 3, 5] }, 'human', director);
  const board = kanban.getBoard('BIG');
  assert.ok(JSON.stringify(board).length > 500_000);
  assert.ok(board.next_up);

  const short = shortBoard(board, { summary });
  keepsWhatMatters(board, short);
  assert.deepEqual(short.project.required_fields, FIELDS);
  assert.equal(column(short, 'done').count, 300);
  assert.equal(short.epics.length, 10);
  assert.deepEqual([short.epics[0].tasks, short.epics[0].done], [board.epics[0].progress.total, board.epics[0].progress.done]);
  assert.match(short.project.shortened, new RegExp(`${JSON.stringify(board).length} characters.*full: true`));
});

test('the outer keys, the latest done and an untouched input', async (t) => {
  const { kanban } = await boardServer(t);
  await fill(kanban, { done: 40, todo: 2 });
  const check = (withReasons) => {
    const board = kanban.getBoard('BIG');
    assert.equal('next_up_reasons' in board, withReasons);
    const before = JSON.stringify(board);
    const short = shortBoard(board, { summary });
    assert.deepEqual(Object.keys(short), Object.keys(board));
    assert.equal(JSON.stringify(board), before);
    const latest = [...column(board, 'done').tasks].sort((a, b) => b.completed_at.localeCompare(a.completed_at)).slice(0, 5);
    assert.deepEqual(keys(column(short, 'done')), latest.map((x) => x.key));
    assert.equal(column(short, 'done').left_out, 35);
  };
  check(false);
  kanban.db.exec("UPDATE tasks SET assignee = 'someone' WHERE status = 'todo'");
  check(true);
});

test('1,000 open tasks with long titles and 30 labels each', async (t) => {
  const { kanban } = await boardServer(t);
  const labels = Array.from({ length: 30 }, (_, i) => `label-${i}-${long(40, 'x')}`);
  await fill(kanban, { backlog: 400, todo: 400, in_progress: 100, review: 100 }, (i) => ({ title: `${i} ${long(495)}`, labels }));
  const board = kanban.getBoard('BIG');
  keepsWhatMatters(board, shortBoard(board, { summary }));
});

test('300 epics, 200 milestones and 100 sprints with long texts', async (t) => {
  const { kanban } = await boardServer(t);
  await fill(kanban, { todo: 3, in_progress: 3, review: 3 });
  for (let i = 0; i < 300; i++) await kanban.createEpic('BIG', { title: `${i} ${long(490)}`, description: long(3000) }, 'tester');
  for (let i = 0; i < 200; i++) await kanban.createMilestone('BIG', { name: `${i} ${long(100)}`, description: long(3000) }, 'tester');
  for (let i = 0; i < 100; i++) await kanban.createSprint('BIG', { name: `${i} ${long(100)}`, goal: long(3000) }, 'tester');
  // Half of each is finished: those go first.
  kanban.db.exec("UPDATE tasks SET status = 'done' WHERE type = 'epic' AND id % 2 = 0");
  kanban.db.exec("UPDATE milestones SET status = 'closed' WHERE id % 2 = 0");
  kanban.db.exec("UPDATE sprints SET status = 'completed' WHERE id % 2 = 0");
  const board = kanban.getBoard('BIG');
  const short = shortBoard(board, { summary });
  keepsWhatMatters(board, short);
  for (const list of ['epics', 'milestones', 'sprints']) assert.equal(short[list].length - 1 + short[list].at(-1).left_out, board[list].length, list);
});

test('a project with long texts and long lists', async (t) => {
  const { kanban } = await boardServer(t, {
    description: long(20_000),
    agent_brief: long(20_000),
    brief_sections: Array.from({ length: 30 }, (_, i) => ({ title: `${i} ${long(115)}`, match: { labels: ['a'] }, body: long(20_000) })),
    checks: Array.from({ length: 30 }, (_, i) => ({
      name: `${i} ${long(95)}`,
      command: long(2000),
      required: true,
      required_when_paths: Array.from({ length: 50 }, (_, j) => `${j}/${long(295, 'p')}`),
    })),
    glossary: Array.from({ length: 300 }, (_, i) => ({ term: `${i} ${long(95)}`, avoid: [long(100, 'a'), long(100, 'b')] })),
    base_branch: 'lead',
    required_fields: FIELDS,
    allowed_estimates: Array.from({ length: 20 }, (_, i) => i + 1),
  });
  await fill(kanban, { todo: 3, in_progress: 3, review: 3 }, () => ({ ...EACH_FIELD, labels: ['a'] }));
  const board = kanban.getBoard('BIG');
  const short = shortBoard(board, { summary });
  keepsWhatMatters(board, short);
  assert.equal(short.project.base_branch, 'lead');
  assert.deepEqual(Object.keys(short.project).sort(), [...Object.keys(board.project), 'shortened'].sort());
});

test('quotes, line breaks and emoji: under the limit, and no half of an emoji', async (t) => {
  const nasty = '"\\\n\t😀👩‍👩‍👧\u0001';
  // A shift of one character at a time, so that cuts land inside an emoji as well as beside one.
  const shifted = (i, n) => `${'a'.repeat(i % 7)}${nasty.repeat(n)}`;
  const { kanban } = await boardServer(t, { description: '😀'.repeat(9000), agent_brief: `a${'😀'.repeat(9000)}` });
  await fill(kanban, { backlog: 100, todo: 100, in_progress: 100, review: 100 }, (i) => ({ title: `${i}${shifted(i, 25)}`, labels: [`l${shifted(i, 2)}`] }));
  for (let i = 0; i < 40; i++) await kanban.createMilestone('BIG', { name: `m${i}`, description: shifted(i, 300) }, 'tester');
  const board = kanban.getBoard('BIG');
  for (const limit of [LIMIT, 100_000, 200_000]) {
    const short = shortBoard(board, { summary, limit });
    assert.ok(JSON.stringify(short).length < limit, `limit ${limit}`);
    assert.ok(short.project.description.endsWith('characters left out]'));
    const half = [];
    JSON.stringify(short, (k, v) => {
      if (typeof v === 'string' && !v.isWellFormed()) half.push(v);
      return v;
    });
    assert.deepEqual(half, []);
  }
});

test('every cut list adds up, and says which tool reads it', async (t) => {
  const { kanban, mcp } = await boardServer(t, { glossary: Array.from({ length: 300 }, (_, i) => ({ term: `term ${i}`, avoid: ['x'] })) });
  const labels = Array.from({ length: 30 }, (_, i) => `label-${i}`);
  await fill(kanban, { done: 250, backlog: 600, todo: 300, in_progress: 10, review: 10 }, () => ({ labels }));
  for (let i = 0; i < 150; i++) await kanban.createEpic('BIG', { title: `Epic ${i} ${long(200)}` }, 'tester');
  for (let i = 0; i < 80; i++) await kanban.createMilestone('BIG', { name: `Milestone ${i}`, description: long(500) }, 'tester');
  for (let i = 0; i < 80; i++) await kanban.createSprint('BIG', { name: `Sprint ${i}`, goal: long(500) }, 'tester');
  const board = kanban.getBoard('BIG');
  const short = shortBoard(board, { summary });
  underLimit(short);

  const tools = new Map((await mcp('tools/list')).tools.map((x) => [x.name, x.inputSchema]));
  const found = cuts(short);
  assert.ok(found.length > 5);
  for (const { path, shown, left_out: leftOut, read } of found) {
    const whole = at(board, path);
    assert.equal(shown + leftOut, whole.tasks ? whole.tasks.length : whole.length, path);
    const schema = tools.get(read.tool);
    assert.ok(schema, `${path}: ${read.tool}`);
    for (const name of Object.keys(read.arguments)) {
      assert.ok(schema.properties[name], `${path}: ${read.tool} has no ${name}`);
    }
    for (const name of schema.required ?? []) assert.ok(read.arguments[name], `${path}: ${read.tool} needs ${name}`);
  }
  // list_tasks gives 200 unless told more, and counts the epics in that status too: here all 150 are in To Do.
  assert.equal(column(short, 'done').read.arguments.limit, 250);
  assert.equal(column(short, 'todo').read.arguments.limit, 450);
  assert.equal(column(short, 'backlog').read.arguments.limit, 600);
});
