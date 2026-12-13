import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.js';

// A hands-off project runs without the Director: finished work is signed off by an agent that didn't submit it
// (one implements, another accepts it or sends it back), questions don't park tasks, and agents tick prerequisites.
// Only a task the Director marked needs_review still waits for them.
let s;
before(async () => {
  s = await startServer();
  await s.director('POST', '/api/projects', { key: 'PR', hands_off: true });
});
after(() => s.close());

const agent = (method, path, body, name = 'claude') => s.call(method, path, body, name);
const task = async (fields = {}) => (await s.director('POST', '/api/tasks', { project: 'PR', title: 't', status: 'todo', ...fields })).body.key;
const get = async (key) => (await s.call('GET', `/api/tasks/${key}`)).body;
const review = (key, body, name = 'gemini') => agent('POST', `/api/tasks/${key}/review`, body, name);
// claude implements and submits.
const submitted = async (fields = {}, handoff = {}) => {
  const key = await task(fields);
  await agent('POST', `/api/tasks/${key}/claim`, {});
  const ticks = (await get(key)).criteria.map((c, i) => (c.owner === 'human' ? null : i)).filter((i) => i !== null);
  if (ticks.length && !handoff.untick) await agent('POST', `/api/tasks/${key}/criteria`, { items: ticks, evidence: 'npm test' });
  const { untick, ...rest } = handoff;
  assert.equal((await agent('POST', `/api/tasks/${key}/submit`, { summary: 'done', ...rest })).status, 200);
  return key;
};

test('hands_off is a Director setting, off by default; HANDS_OFF makes it the default for projects that have not chosen', async () => {
  await s.director('POST', '/api/projects', { key: 'PRD' });
  assert.equal((await s.call('GET', '/api/projects/PRD')).body.hands_off, false);
  assert.equal((await agent('PATCH', '/api/projects/PRD', { hands_off: true })).status, 403);
  const bad = await s.director('PATCH', '/api/projects/PRD', { hands_off: 'sometimes' });
  assert.deepEqual([bad.status, bad.body.error], [400, 'hands_off must be true or false']);
  assert.equal((await s.director('PATCH', '/api/projects/PRD', { hands_off: true })).body.hands_off, true);
  assert.equal((await s.director('PATCH', '/api/projects/PRD', { hands_off: null })).body.hands_off, false);

  process.env.HANDS_OFF = '1';
  try {
    assert.equal((await s.call('GET', '/api/projects/PRD')).body.hands_off, true, 'an unset project follows the server default');
    await s.director('PATCH', '/api/projects/PRD', { hands_off: false });
    assert.equal((await s.call('GET', '/api/projects/PRD')).body.hands_off, false, 'a project that chose keeps its choice');
  } finally {
    delete process.env.HANDS_OFF;
  }
});

test('one agent implements, another accepts: the task lands in done with the review on record', async () => {
  const key = await submitted({ criteria: ['works'] });
  const res = await review(key, { verdict: 'accept', feedback: 'Ran the tests, read the diff.' });
  assert.equal(res.status, 200);
  assert.deepEqual([res.body.status, res.body.assignee], ['done', 'claude']);
  const t = await get(key);
  assert.ok(t.completed_at);
  assert.deepEqual(t.reviews.map((r) => [r.event, r.by]), [['submitted', 'claude'], ['accepted', 'gemini']]);
  assert.match(t.comments.at(-1).body, /\*\*Accepted\*\* \(review round 1\)\n\nRan the tests, read the diff\./);
  assert.equal(t.comments.at(-1).author, 'gemini');
});

test('a peer sends work back: it returns to its agent as rework, and round two can be accepted', async () => {
  const key = await submitted();
  assert.equal((await review(key, { verdict: 'changes' })).status, 400, 'feedback is required');
  const back = await review(key, { verdict: 'changes', feedback: 'Handle the empty list.' });
  assert.deepEqual([back.body.status, back.body.assignee, back.body.rework], ['todo', 'claude', true]);
  const next = await agent('POST', '/api/projects/PR/claim-next', {});
  assert.equal(next.body.task.key, key, 'rework comes first for the agent that submitted it');
  await agent('POST', `/api/tasks/${key}/submit`, { summary: 'fixed' });
  assert.equal((await s.rpc('review_task', { task: key, verdict: 'accept', agent: 'gemini' })).status, 'done', 'MCP review_task');
});

test('nobody reviews their own work: not the submitter, in any round, under any spelling', async () => {
  const key = await submitted();
  for (const name of ['claude', 'Claude']) {
    for (const verdict of ['accept', 'changes']) {
      const res = await review(key, { verdict, feedback: 'lgtm' }, name);
      assert.deepEqual([res.status, res.body.error], [403, `${key} is your own work: its review is another agent's.`]);
    }
  }
  assert.match((await s.rpc('review_task', { task: key, verdict: 'accept', agent: 'claude' })).error, /is your own work/);
  // An agent on a shared connection says who it is with `agent`; the header alone doesn't make it someone else.
  assert.equal((await review(key, { verdict: 'accept', agent: 'claude' }, 'gemini')).status, 403);
  assert.equal((await review(key, { verdict: 'accept' }, 'anonymous')).status, 400, 'a reviewer has a name');

  // Round 2 is submitted by gemini (the Director reassigned it): gemini can't review its own round 2,
  // but claude can (preventing 2-agent deadlocks when a second agent takes over rework).
  await review(key, { verdict: 'changes', feedback: 'again' });
  await s.director('PATCH', `/api/tasks/${key}`, { assignee: 'gemini' });
  await agent('POST', `/api/tasks/${key}/claim`, {}, 'gemini');
  await agent('POST', `/api/tasks/${key}/submit`, { summary: 'round 2' }, 'gemini');
  assert.equal((await review(key, { verdict: 'accept' }, 'gemini')).status, 403);
  assert.equal((await review(key, { verdict: 'accept' }, 'claude')).body.status, 'done', 'the other agent can review round 2');
});

test('the holder no longer closes its own task: done is a 403 that says to submit, by move, update and release', async () => {
  const key = await task({ criteria: ['works'] });
  await agent('POST', `/api/tasks/${key}/claim`, {});
  await agent('POST', `/api/tasks/${key}/criteria`, { items: [0], evidence: 'npm test' });
  const msg = `${key} needs a review by another agent. Submit it with submit_for_review; another agent accepts it (review_task).`;
  for (const res of [
    await agent('POST', `/api/tasks/${key}/move`, { status: 'done' }),
    await agent('PATCH', `/api/tasks/${key}`, { status: 'done' }),
    await agent('POST', `/api/tasks/${key}/release`, { status: 'done' }),
  ]) {
    assert.deepEqual([res.status, res.body.error], [403, msg]);
  }
  assert.match((await s.rpc('move_task', { task: key, status: 'done', agent: 'claude' })).error, /needs a review by another agent/);

  await agent('POST', `/api/tasks/${key}/submit`, { summary: 'done' });
  const own = await agent('POST', `/api/tasks/${key}/move`, { status: 'done' });
  assert.deepEqual([own.status, own.body.error], [403, `${key} is waiting for its review: another agent accepts it (review_task), not the agent that submitted it.`]);
  const other = await agent('POST', `/api/tasks/${key}/move`, { status: 'done' }, 'gemini');
  assert.deepEqual([other.status, other.body.error], [409, `Give your verdict on ${key} with review_task (accept or changes): it records the review.`]);
  assert.equal((await get(key)).status, 'review');
  // A flagged handoff gets the same answer: nobody is told to fetch the human.
  const flagged = await submitted({}, { checks: [{ name: 'lint', passed: false }] });
  assert.match((await agent('POST', `/api/tasks/${flagged}/move`, { status: 'done' })).body.error, /is waiting for its review: another agent accepts it/);
  assert.equal((await s.director('POST', `/api/tasks/${key}/move`, { status: 'done' })).body.status, 'done', 'the Director still moves anything');
});

test('a reviewer can accept anything, but past open issues only with feedback saying why', async () => {
  const failing = await submitted({}, { checks: [{ name: 'lint', passed: false }] });
  const flagged = await review(failing, { verdict: 'accept' });
  assert.equal(flagged.status, 400);
  assert.equal(
    flagged.body.error,
    `${failing} has open issues: Check "lint" failed. To accept it anyway, say why in feedback; if it needs work, send it back (verdict "changes").`,
  );
  assert.deepEqual(flagged.body.open_issues, ['Check "lint" failed.']);
  assert.equal((await get(failing)).status, 'review');
  const overridden = await review(failing, { verdict: 'accept', feedback: 'lint fails on a file this task never touched; filed PR-99.' });
  assert.equal(overridden.body.status, 'done', 'nothing waits for the Director');
  assert.match((await get(failing)).comments.at(-1).body, /\*\*Accepted\*\*.*\n\nlint fails on a file this task never touched/);

  const human = await submitted({ criteria: ['[director] Feels right on the phone', 'tests pass'] });
  const forDirector = await review(human, { verdict: 'accept' });
  assert.equal(forDirector.status, 400);
  assert.deepEqual(forDirector.body.open_issues, ['Director criteria nobody has checked: Feels right on the phone.']);
  assert.equal((await review(human, { verdict: 'accept', feedback: 'Checked at 390px wide in the simulator.' })).body.status, 'done');

  const unticked = await submitted({ criteria: ['works', 'documented'] }, { untick: true });
  const open = await review(unticked, { verdict: 'accept' });
  assert.equal(open.status, 400);
  assert.deepEqual(open.body.open_issues, ['Criteria left unticked: works; documented.']);
  assert.match((await s.rpc('review_task', { task: unticked, verdict: 'accept', agent: 'gemini' })).error, /has open issues: Criteria left unticked/);
  // Work that needs fixing goes back instead.
  assert.equal((await review(unticked, { verdict: 'changes', feedback: 'Tick them with evidence.' })).body.status, 'todo');
});

test('a task the Director marked "I review it" takes no agent verdict', async () => {
  const key = await submitted({ needs_review: true });
  for (const verdict of ['accept', 'changes']) {
    const res = await review(key, { verdict, feedback: 'x' });
    assert.deepEqual([res.status, res.body.error], [403, `The Director asked to review ${key} themselves. Leave it for them.`]);
  }
  assert.equal((await s.director('POST', `/api/tasks/${key}/review`, { verdict: 'accept' })).body.status, 'done');
});

test('the review queue says whose verdict each task needs, and the inbox keeps only what the Director asked to review', async () => {
  await s.director('POST', '/api/projects', { key: 'PRQ', hands_off: true });
  const make = async (fields, handoff = {}) => {
    const key = (await s.director('POST', '/api/tasks', { project: 'PRQ', title: 't', status: 'todo', ...fields })).body.key;
    await agent('POST', `/api/tasks/${key}/claim`, {});
    await agent('POST', `/api/tasks/${key}/submit`, { summary: 'done', ...handoff });
    return key;
  };
  const open = await make({});
  const mine = await make({ needs_review: true });
  const failed = await make({}, { checks: [{ name: 'lint', passed: false }] });
  const human = await make({ criteria: ['[director] ok'] });

  const queue = Object.fromEntries((await s.call('GET', '/api/projects/PRQ/review')).body.map((t) => [t.key, t.reviewer]));
  assert.deepEqual(queue, { [open]: 'agent', [mine]: 'director', [failed]: 'agent', [human]: 'agent' });
  assert.equal((await s.rpc('get_review_queue', { project: 'PRQ' })).find((t) => t.key === open).reviewer, 'agent');

  const inbox = (await s.call('GET', '/api/projects/PRQ/inbox')).body.items.filter((i) => i.kind === 'review').map((i) => i.task);
  assert.deepEqual(inbox, [mine], 'a review another agent can give is not waiting on the human');

  // Without peer review every review is the Director's and all of them are in the inbox.
  await s.director('PATCH', '/api/projects/PRQ', { hands_off: false });
  assert.ok((await s.call('GET', '/api/projects/PRQ/review')).body.every((t) => t.reviewer === 'director'));
  assert.equal((await s.call('GET', '/api/projects/PRQ/inbox')).body.items.filter((i) => i.kind === 'review').length, 4);
  assert.equal((await review(open, { verdict: 'accept' })).status, 403, 'and agents are refused again');
});

test('only work in review takes a verdict', async () => {
  const key = await task();
  await agent('POST', `/api/tasks/${key}/claim`, {});
  const res = await review(key, { verdict: 'accept' });
  assert.deepEqual([res.status, res.body.error], [409, `${key} is not in review (it's in_progress)`]);
});

test('a question never parks a task: it is recorded, and the asker is told to decide and carry on', async () => {
  const key = await task();
  await agent('POST', `/api/tasks/${key}/claim`, {});
  const asked = await agent('POST', `/api/tasks/${key}/questions`, { question: 'Sessions for 7 or 30 days?', options: ['7', '30'], recommendation: '7' });
  assert.equal(asked.status, 201);
  assert.equal(asked.body.blocking, false);
  assert.equal(asked.body.parked, undefined);
  assert.equal(
    asked.body.note,
    `PR is hands-off: the Director may never answer, so ${key} is not parked. Decide it yourself (your recommendation, if you gave one), carry on, and add_comment what you chose and why.`,
  );
  const t = await get(key);
  assert.equal(t.waiting_on_director, false);
  assert.equal((await agent('POST', `/api/tasks/${key}/submit`, { summary: 'went with 7 days' })).status, 200);
  assert.match((await s.rpc('ask_director', { task: key, question: 'And cookies?', agent: 'claude' })).note, /is hands-off/);
  const questions = (await s.call('GET', '/api/projects/PR/inbox')).body.items.filter((i) => i.kind === 'question');
  assert.deepEqual(questions, [], 'and it is not waiting in the inbox');
});

test('a question that was already parking a task when the project went hands-off can be answered by an agent', async () => {
  await s.director('POST', '/api/projects', { key: 'PRO' });
  const key = (await s.director('POST', '/api/tasks', { project: 'PRO', title: 't', status: 'todo' })).body.key;
  const q = (await agent('POST', `/api/tasks/${key}/questions`, { question: 'A or B?', options: ['A', 'B'] })).body;
  assert.equal(q.blocking, true);
  assert.equal((await agent('POST', `/api/questions/${q.id}/answer`, { option: 0 }, 'gemini')).status, 403, "the Director's, until the project is hands-off");
  await s.director('PATCH', '/api/projects/PRO', { hands_off: true });
  assert.equal((await agent('POST', `/api/tasks/${key}/claim`, {})).status, 409, 'still parked');
  assert.equal((await s.call('GET', '/api/projects/PRO/inbox')).body.items.filter((i) => i.kind === 'question').length, 1, 'and still in the inbox');
  const answered = await agent('POST', `/api/questions/${q.id}/answer`, { option: 0, answer: 'Simpler.', record_decision: true }, 'gemini');
  assert.deepEqual([answered.status, answered.body.answered_by], [200, 'gemini']);
  assert.equal(answered.body.decision, 'D-001', 'hands-off agents may record Decisions so future briefings inherit them');
  const t = await get(key);
  assert.equal(t.waiting_on_director, false);
  assert.match(t.comments.at(-1).body, /^\*\*gemini decided\*\* \(question \d+\)/);
  assert.equal((await agent('POST', `/api/tasks/${key}/claim`, {})).status, 200);
  assert.equal((await s.call('GET', '/api/projects/PRO/inbox')).body.count, 0);
});

test('agents do and tick prerequisites themselves, by endpoint or by update', async () => {
  const key = await task({ prerequisites: ['Install the SDK', 'Create the repo'] });
  const blocked = await agent('POST', `/api/tasks/${key}/claim`, {});
  assert.equal(blocked.status, 409);
  assert.match(blocked.body.error, /waiting on the Director's prerequisites: "Install the SDK", "Create the repo" PR is hands-off: do them yourself, then tick them/);
  assert.equal((await agent('POST', `/api/tasks/${key}/prerequisites`, { items: [0] })).status, 200);
  const edited = await s.rpc('update_task', { task: key, prerequisites: ['[x] Install the SDK', '[x] Create the repo'], agent: 'claude' });
  assert.equal(edited.error, undefined);
  assert.deepEqual((await get(key)).pending_prerequisites, []);
  assert.equal((await agent('POST', `/api/tasks/${key}/claim`, {})).status, 200);

  // Elsewhere both stay the Director's.
  await s.director('POST', '/api/projects', { key: 'PRS' });
  const strict = (await s.director('POST', '/api/tasks', { project: 'PRS', title: 't', status: 'todo', prerequisites: ['Install the SDK'] })).body.key;
  assert.equal((await agent('POST', `/api/tasks/${strict}/prerequisites`, { items: [0] })).status, 403);
  assert.equal((await agent('PATCH', `/api/tasks/${strict}`, { prerequisites: ['[x] Install the SDK'] })).status, 403);
  const parked = await agent('POST', `/api/tasks/${strict}/questions`, { question: 'A or B?' });
  assert.equal(parked.body.blocking, true, 'and questions still park');
});
