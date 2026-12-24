// Findings that fixed rules count in the board's own records (src/history.js).
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { HISTORY_RULES } from '../src/history.js';
import { startServer } from './helpers.js';

let s;
let n = 0;
before(async () => (s = await startServer()));
after(() => s.close());

const HOUR = 3_600_000;
// Whole days ago means at noon there, so that a few hours before it are the same day.
const noon = Math.floor(Date.now() / (24 * HOUR)) * 24 * HOUR + 12 * HOUR;
const ago = (days, hours = 0) => new Date((days >= 1 ? noon : Date.now()) - days * 24 * HOUR - hours * HOUR).toISOString();
const project = async (settings = {}) => {
  const key = `HI${String.fromCharCode(65 + Math.floor(n / 26))}${String.fromCharCode(65 + (n++ % 26))}`;
  const res = await s.director('POST', '/api/projects', { key, name: key, hands_off: true, ...settings });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return key;
};
const id = (key) => s.app.kanban.projectRow(key).id;
const task = async (key, title = 'T') => (await s.call('POST', '/api/tasks', { project: key, title }, 'ann')).body.key;
// An event as the board would have written it then.
function log(key, action, at, { task = null, actor = 'ann', ...detail } = {}) {
  const row = task && s.app.kanban.taskRow(task);
  s.app.kanban.q('INSERT INTO activity (project_id, task_id, task_key, actor, action, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id(key), row?.id ?? null, task, actor, action, JSON.stringify(detail), at);
}
const read = async (key) => (await s.call('POST', `/api/projects/${key}/findings/history`)).body;
const found = async (key, state = 'open') => (await s.call('GET', `/api/projects/${key}/findings?state=${state}`)).body.findings;
const only = async (key) => {
  const { added } = await read(key);
  assert.equal(added.length, 1, JSON.stringify(await found(key)));
  return (await s.call('GET', `/api/projects/${key}/findings/${added[0]}`)).body;
};

// Every rule: how one more case of it gets into a project's records on some day.
const CASES = {
  sent_back: async (key, day) => {
    const t = await task(key);
    log(key, 'submitted', ago(day, 3), { task: t });
    for (const round of [1, 2]) log(key, 'reviewed', ago(day, 3 - round), { task: t, actor: 'bob', verdict: 'changes_requested', round, feedback: 'The test is missing' });
    return t;
  },
  replanned: async (key, day) => {
    const t = await task(key);
    log(key, 'escalated', ago(day), { task: t, actor: 'system', reason: 'handed back 4 times without being submitted' });
    return t;
  },
  bugs: async (key, day) => {
    const cause = await task(key, 'Cause');
    s.app.kanban.q("UPDATE tasks SET status = 'done', completed_at = ? WHERE id = ?").run(ago(day, 1), s.app.kanban.taskRow(cause).id);
    const { body } = await s.call('POST', '/api/tasks', { project: key, title: 'It crashes', type: 'bug', caused_by: cause }, 'ann');
    s.app.kanban.q('UPDATE tasks SET created_at = ? WHERE id = ?').run(ago(day), s.app.kanban.taskRow(body.key).id);
    return body.key;
  },
  stuck: async (key, day) => log(key, 'loop_paused', ago(day), { actor: 'system', reason: 'Stuck for 30 minutes. Waiting for a review.' }),
  check: async (key, day) => {
    const t = await task(key);
    log(key, 'verify_failed', ago(day), { task: t, actor: 'runner', failed: ['npm test'], claimed_passed: ['npm test'] });
    return t;
  },
  lesson: async (key, day) => {
    const t = await task(key);
    const row = s.app.kanban.taskRow(t).id;
    const rule = 'Test the empty list too';
    const lessons = s.app.kanban.lessons;
    if (!s.app.kanban.q('SELECT 1 FROM lessons WHERE project_id = ?').get(id(key))) for (let i = 0; i < 2; i++) lessons.saw(id(key), rule, { taskId: s.app.kanban.taskRow(await task(key)).id, by: 'bob' });
    const lesson = s.app.kanban.q('SELECT id FROM lessons WHERE project_id = ?').get(id(key)).id;
    lessons.mark(lesson, row, 'shown');
    s.app.kanban.q('UPDATE lessons SET shown = shown + 1 WHERE id = ?').run(lesson);
    lessons.saw(id(key), rule, { taskId: row, by: 'bob' });
    log(key, 'reviewed', ago(day), { task: t, actor: 'bob', verdict: 'changes_requested', round: 1, feedback: rule });
    return t;
  },
  review_wait: async (key, day) => {
    const t = await task(key);
    log(key, 'submitted', ago(day, 5), { task: t });
    log(key, 'reviewed', ago(day), { task: t, actor: 'bob', verdict: 'accepted', round: 1 });
    return t;
  },
  runner_wait: async (key, day) => {
    const t = await task(key);
    s.app.kanban.q("INSERT INTO runner_jobs (project_id, task_id, kind, status, created_at, finished_at) VALUES (?, ?, 'verify', 'done', ?, ?)").run(id(key), s.app.kanban.taskRow(t).id, ago(day, 4), ago(day));
    return t;
  },
  answer_wait: async (key, day) => {
    const t = await task(key);
    s.app.kanban.q("INSERT INTO questions (task_id, question, asked_by, asked_at, answer, answered_at) VALUES (?, 'Which colour?', 'ann', ?, 'Blue', ?)").run(s.app.kanban.taskRow(t).id, ago(day, 20), ago(day));
    return t;
  },
  claim_expired: async (key, day) => {
    const t = await task(key);
    log(key, 'claim_expired', ago(day, 2), { task: t, actor: 'system', previous_assignee: 'ann', ttl_minutes: 30 });
    log(key, 'claimed', ago(day, 1), { task: t, actor: 'ann' });
    return t;
  },
  swapped: async (key, day) => log(key, 'loop_agent_swapped', ago(day), { actor: 'loop-supervisor', from: 'bob', to: 'cy', reason: `no terminal activity for ${15 + day} minutes: SECRET OUTPUT` }),
};
const SAYS = {
  sent_back: [/^3 of 3 submitted tasks came back twice or more, 6 times/, /^Sent back by bob in round [12]: The test is missing$/],
  replanned: [/^3 tasks went back to planning/, /^Given a new plan: handed back 4 times/],
  bugs: [/^3 bugs came from work that had been accepted, while 3 tasks were finished/, /^Caused by HI\w+-\d+, which was accepted: It crashes$/],
  stuck: [/^2 runs paused/, /^Paused: Stuck for 30 minutes/],
  check: [/^It failed 3 times on 3 tasks/, /^"npm test" failed, and the agent had said that it passed/],
  lesson: [/^Lesson L-1 was shown for 3 tasks and came up again on 3 of them: Test the empty list too/, /^Lesson L-1 was in the briefing/],
  review_wait: [/^5 of 5 submissions waited more than an hour for a review, half of them more than 5 hours/, /the review came 5 hours later/],
  runner_wait: [/^5 of 5 checks and merges/, /done with it 4 hours after/],
  answer_wait: [/^3 of 3 blocking questions waited more than eight hours\. 0 of them/, /^ann asked: Which colour\?\. The answer came 20 hours later/],
  claim_expired: [/^5 claims on 5 tasks ran out\. 5 of them went back/, /^ann's claim ran out after 30 minutes without a word\. It took the task again 60 minutes later/],
  swapped: [/^It happened 5 times\. bob lost its place 5 times/, /^cy took bob's place: no terminal activity for \d+ minutes\.$/],
};

for (const [rule, { least }] of Object.entries(HISTORY_RULES)) {
  test(`${rule}: ${least} on two days make a finding, one less or one day doesn't, and reading again adds nothing`, async () => {
    const add = CASES[rule];
    const few = await project();
    for (let i = 0; i < least - 1; i++) await add(few, 1 + (i % 2));
    assert.deepEqual((await read(few)).added, [], 'below the minimum');
    const oneDay = await project();
    for (let i = 0; i < least * 2; i++) await add(oneDay, 3);
    assert.deepEqual((await read(oneDay)).added, [], 'one bad day');

    const key = await project();
    const tasks = [];
    for (let i = 0; i < least; i++) tasks.push(await add(key, 1 + i));
    const f = await only(key);
    assert.deepEqual([f.kind, f.state, f.by, f.checked.by, f.checked.verdict], ['history', 'holds', 'system', 'system', 'holds']);
    assert.match(f.claim, SAYS[rule][0]);
    assert.match(f.affects, new RegExp(`build ${key}`));
    assert.ok(f.sightings.every((x) => SAYS[rule][1].test(x.quote) && x.event), JSON.stringify(f.sightings));
    assert.doesNotMatch(JSON.stringify(f), /SECRET OUTPUT/);
    if (tasks[0]) assert.deepEqual([...new Set(f.sightings.map((x) => x.task))].sort(), [...tasks].sort(), 'it points to the tasks');
    else assert.ok(f.sightings.every((x) => x.run === key));

    const again = await read(key);
    assert.deepEqual([again.added, again.seen, again.back], [[], [], []]);
    assert.deepEqual((await s.call('GET', `/api/projects/${key}/findings/${f.ref}`)).body, f, 'word for word the same');

    await add(key, 1);
    assert.deepEqual((await read(key)).seen, [f.ref]);
    const more = (await s.call('GET', `/api/projects/${key}/findings/${f.ref}`)).body;
    assert.ok(more.seen > f.seen);
    assert.notEqual(more.claim, f.claim, 'the count is the new one');
  });
}

test('what is older than 30 days is left alone, and waiting that is rare is no finding', async () => {
  const old = await project();
  for (let i = 0; i < 8; i++) await CASES.claim_expired(old, 40 + i);
  assert.deepEqual((await read(old)).added, []);
  const quick = await project();
  for (let i = 0; i < 5; i++) await CASES.review_wait(quick, 1 + i);
  for (let i = 0; i < 60; i++) {
    const t = await task(quick);
    log(quick, 'submitted', ago(2, 1), { task: t });
    log(quick, 'reviewed', ago(2, 0.9), { task: t, actor: 'bob', verdict: 'accepted', round: 1 });
  }
  assert.deepEqual((await read(quick)).added, [], '5 of 65');
});

test('a question that blocks nobody is no waiting', async () => {
  const key = await project();
  for (let i = 0; i < 5; i++) await CASES.answer_wait(key, 1 + i);
  s.app.kanban.q('UPDATE questions SET blocking = 0 WHERE task_id IN (SELECT id FROM tasks WHERE project_id = ?)').run(id(key));
  assert.deepEqual((await read(key)).added, []);
});

test('put away, it comes back when the minimum has happened again since', async () => {
  const key = await project();
  for (let i = 0; i < 5; i++) await CASES.claim_expired(key, 1 + i);
  const { ref } = await only(key);
  await s.call('PATCH', `/api/projects/${key}/findings/${ref}`, { state: 'dismissed', reason: 'We raised the limit' }, 'ann');
  s.app.kanban.q("UPDATE findings SET dismissed = json_set(dismissed, '$.at', ?) WHERE project_id = ?").run(ago(0, 12), id(key));
  for (let i = 0; i < 4; i++) await CASES.claim_expired(key, 0.1);
  assert.deepEqual((await read(key)).back, []);
  assert.equal((await found(key, 'dismissed')).length, 1);
  await CASES.claim_expired(key, 0.1);
  assert.deepEqual((await read(key)).back, [ref]);
  const [f] = await found(key);
  assert.deepEqual([f.state, f.dismissed.reason, Boolean(f.dismissed.back_at)], ['holds', 'We raised the limit', true]);
});

test('joined with another finding, new events go to the one that stands', async () => {
  const key = await project();
  for (let i = 0; i < 5; i++) await CASES.claim_expired(key, 1 + i);
  const { ref } = await only(key);
  const mine = (await s.call('POST', `/api/projects/${key}/findings`, { title: 'I lose my tasks', claim: 'My claims run out', command: 'x', quote: 'y' }, 'ann')).body.finding.ref;
  await s.call('PATCH', `/api/projects/${key}/findings/${ref}`, { same_as: mine }, 'ann');
  assert.deepEqual((await read(key)).added, []);
  await CASES.claim_expired(key, 1);
  assert.deepEqual((await read(key)).seen, [mine]);
  assert.equal((await found(key))[0].seen, 7);
});

test("another project's history needs that project to be named, by the Director, and is told apart", async () => {
  const user = await project();
  const other = await project();
  for (let i = 0; i < 5; i++) await CASES.claim_expired(user, 1 + i);
  for (let i = 0; i < 5; i++) await CASES.swapped(other, 1 + i);
  const key = await project();
  assert.deepEqual((await read(key)).added, [], 'off by default');
  assert.equal((await s.call('PATCH', `/api/projects/${key}`, { user_projects: [user] }, 'ann')).status, 403);
  assert.equal((await s.director('PATCH', `/api/projects/${key}`, { user_projects: [key] })).status, 400);
  assert.equal((await s.director('PATCH', `/api/projects/${key}`, { user_projects: ['NOPE'] })).status, 404);
  assert.deepEqual((await s.director('PATCH', `/api/projects/${key}`, { user_projects: [user.toLowerCase()] })).body.user_projects, [user]);
  for (let i = 0; i < 5; i++) await CASES.claim_expired(key, 1 + i);
  await read(key);
  const list = await found(key);
  assert.equal(list.length, 2);
  const theirs = list.find((f) => f.affects.includes(user));
  assert.match(theirs.affects, new RegExp(`^Agents in ${user}, who use what this project makes`));
  assert.match(theirs.claim, new RegExp(`^${user}: 5 claims`));
  assert.ok(theirs.sightings.every((x) => x.task.startsWith(user)));
  assert.doesNotMatch(JSON.stringify(list), new RegExp(other));

  // Named no longer, or deleted: nothing more is read from it.
  await CASES.claim_expired(user, 1);
  await s.director('PATCH', `/api/projects/${key}`, { user_projects: [] });
  assert.deepEqual((await read(key)).seen, []);
});

test('a lead reads the history by itself, now and then', async () => {
  const key = await project();
  for (let i = 0; i < 5; i++) await CASES.claim_expired(key, 1 + i);
  assert.equal((await found(key)).length, 0);
  await s.director('POST', `/api/projects/${key}/loop/start`, { mode: 'lead', participants: ['ann', 'bob'] });
  const next = () => s.call('POST', `/api/projects/${key}/loop/next`, {}, 'ann');
  await next();
  const [f] = await found(key);
  assert.equal(f.seen, 5);
  await CASES.claim_expired(key, 1);
  await next();
  assert.equal((await found(key))[0].seen, 5, 'not at every turn');
  s.app.kanban.history.lookedAt.set(id(key), Date.now() - 7 * HOUR);
  await next();
  assert.equal((await found(key))[0].seen, 6);
});
