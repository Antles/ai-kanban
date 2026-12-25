// Bets: what a lead builds because it expects it to help users. docs/design/lead.md, section 6.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildTurnPrompt } from '../scripts/loop-bridge.js';
import { applyPlan, buildTextPrompt } from '../scripts/text-protocol.js';
import { leadHtml } from '../public/lead.js';
import { startServer } from './helpers.js';
import { runnerKit } from './runner-helpers.js';

let s;
let n = 0;
before(async () => {
  s = await startServer();
});
after(() => s.close());

const TWO = [{ agent: 'ann', roles: ['plan', 'implement'] }, { agent: 'bob', roles: ['review'] }];
const BRIEF = { users: 'Solo builders with several agents', value: 'They come back to work they can trust', different: 'A second agent checks everything' };
const post = (path, body, agent) => s.call('POST', path, body, agent);
const next = async (key, agent, extra = {}) => (await post(`/api/projects/${key}/loop/next`, { agent, ...extra }, agent)).body;
const answer = (turn, agent, body) => post(`/api/lead/turns/${turn.lead_turn.id}/answer`, { answer: body }, agent);
const leadOf = async (key) => (await s.call('GET', `/api/projects/${key}/lead`)).body;
const betOf = async (key, ref) => (await s.call('GET', `/api/projects/${key}/bets/${ref}`)).body;
const taskOf = async (ref) => (await s.call('GET', `/api/tasks/${ref}`)).body;
const activity = async (key) => (await s.call('GET', `/api/activity?project=${key}`)).body;
const sql = (q, ...args) => s.app.kanban.q(q).run(...args);

async function finding(key, { kind = 'use', state = 'holds', ...rest } = {}) {
  const where = kind === 'research' ? { url: 'https://example.com/a' } : { command: 'npm test' };
  const res = await s.director('POST', `/api/projects/${key}/findings`, { kind, title: `Seen ${n++}`, claim: 'The report leaves out what was not tested', quote: `Words ${n}`, ...where, ...rest });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const { ref } = res.body.finding;
  if (state !== 'new') await s.director('PATCH', `/api/projects/${key}/findings/${ref}`, { state, reason: 'Looked', narrower: 'Only in long runs' });
  return ref;
}
// A lead with a brief and one finding of each kind asked for.
async function lead({ kinds = ['research'], participants = TWO, settings = {} } = {}) {
  const key = `BE${String.fromCharCode(65 + (n % 26))}${n++}`;
  assert.equal((await s.director('POST', '/api/projects', { key, name: key, hands_off: true, ...settings })).status, 201);
  await s.director('PATCH', `/api/projects/${key}/brief`, BRIEF);
  const refs = [];
  for (const kind of kinds) refs.push(await finding(key, { kind }));
  const res = await s.director('POST', `/api/projects/${key}/loop/start`, { mode: 'lead', participants, config: { look_turns: 0 } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return { key, refs };
}
const bet = (evidence, extra = {}) => ({
  title: 'The report says what was not tested',
  kind: 'change',
  helps: 'Builders who come back see what to look at first',
  evidence: [evidence].flat().map((ref) => ({ finding: ref, here: 'The report has no such line' })),
  expected: 'Every report names what was not tested',
  measure: 'Count the reports of the last ten tasks that name it',
  measured_in: 'product',
  check_after_days: 0,
  gives_up_when: 'Builders never say what they left out',
  turns: 6,
  ...extra,
});
const choice = (bets, extra = {}) => ({ ranking: 'Trust first, then speed', bets, not_picked: ['Faster builds: nobody asked'], ...extra });
const GOOD = { carried: { answer: 'yes', why: 'F-001 says so' }, smaller: { answer: 'no', why: 'It is one line' }, exists: { answer: 'no', why: 'Not in src/report.js' }, only_copies: { answer: 'no', why: 'Users say it' } };
const verdict = (v, extra = {}) => ({ verdict: v, reason: 'Because of what I ran', questions: GOOD, starting_point: { is: '2 of 10', how: 'npm run report', printed: '2 of 10 name it' }, ...extra });

async function proposed(options, extra, more) {
  const { key, refs } = await lead(options);
  const turn = await next(key, 'ann');
  assert.equal(turn.action, 'choose', JSON.stringify(turn).slice(0, 300));
  const res = await answer(turn, 'ann', choice([bet(refs, extra)], more));
  assert.equal(res.status, 200, res.body.error);
  return { key, refs };
}
async function accepted(options, extra, more) {
  const { key, refs } = await proposed(options, extra, more);
  const res = await answer(await next(key, 'bob'), 'bob', verdict('accept'));
  assert.equal(res.status, 200, res.body.error);
  assert.equal(res.body.state, 'accepted');
  const { epic } = await betOf(key, 'B-001');
  return { key, refs, epic };
}
const task = async (key, epic, extra = {}) => (await post('/api/tasks', { project: key, title: `Part ${n++}`, epic, status: 'todo', ...extra }, 'ann')).body;
async function finish(ref) {
  await s.director('POST', `/api/tasks/${ref}/move`, { status: 'done' });
}

test('with checked evidence and nothing left to build, the planner chooses, and gets everything it needs for that', async () => {
  const { key, refs } = await lead({ kinds: ['history', 'research'] });
  await post('/api/tasks', { project: key, title: 'The report is wrong about tests', type: 'bug', status: 'backlog' }, 'ann');
  assert.equal((await next(key, 'bob')).action, 'wait', 'the reviewer plans nothing');
  const turn = await next(key, 'ann');
  assert.equal(turn.action, 'choose');
  assert.deepEqual(turn.findings.map((f) => f.ref), [refs[1], refs[0]], 'research comes first');
  assert.equal(turn.findings[0].compare, true);
  assert.equal(turn.findings[0].outside, true);
  assert.equal(turn.findings[1].compare, undefined);
  assert.equal(turn.open_work[0].type, 'bug');
  assert.equal(turn.brief.users.text, BRIEF.users);
  assert.match(turn.guidance, /What would help these users most\?.*smallest version.*How would we see/s);
  assert.equal((await next(key, 'ann')).lead_turn.id, turn.lead_turn.id, 'the same turn again');
  assert.match((await leadOf(key)).now, /Waiting for ann, who is choosing/);
});

test('a finding that nobody has checked is nothing to choose from', async () => {
  const { key } = await lead({ kinds: [] });
  const ref = await finding(key, { state: 'new' });
  await finding(key, { state: 'partly' });
  assert.match((await next(key, 'ann')).reason, /1 finding waits for another agent than .* to check it/);
  await s.director('PATCH', `/api/projects/${key}/findings/${ref}`, { state: 'wrong', reason: 'Looked' });
  const turn = await next(key, 'ann');
  assert.equal(turn.action, 'choose');
  assert.deepEqual(turn.findings.map((f) => f.claim), ['Only in long runs'], 'in the wording that holds');
});

test('a bet without evidence that holds, an expected change or a way to check it is refused with all that is missing', async () => {
  const { key, refs } = await lead();
  // Only a turn that is kept apart may check what comes from the web, and nobody here has one. So nothing waits for it.
  const fresh = await finding(key, { kind: 'research', state: 'new' });
  const wrong = await finding(key, { state: 'wrong' });
  const counted = await finding(key);
  const turn = await next(key, 'ann');
  const refused = async (body, ...missing) => {
    const res = await answer(turn, 'ann', body);
    assert.equal(res.status, 400);
    for (const m of missing) assert.match(res.body.missing.join('\n'), m);
    return res;
  };
  await refused(choice([{ title: 'Better reports', kind: 'change', evidence: [] }]), /evidence: name at least one finding/, /helps:/, /expected:/, /measure:/, /measured_in must be/, /gives_up_when:/, /turns:/, /check_after_days:/);
  await refused(choice([bet(fresh)]), new RegExp(`${fresh} doesn't hold \\(nobody has checked it\\)`));
  await refused(choice([bet(wrong)]), /it was wrong/);
  await refused(choice([bet('F-999')]), /there is no finding F-999/);
  await refused(choice([bet(refs, { evidence: refs })]), /what the product does about this today/);
  await refused(choice([bet(refs, { expected: '<!-- nothing to see -->' })]), /expected:/);
  await refused(choice([bet(refs, { measured_in: 'history', counted_by: counted })]), /counted_by: a finding with counted: true/);
  await refused(choice([bet(refs, { kind: 'experiment', turns: 32 })]), /turns: .*from 1 to 20/, /outcomes: an experiment says/);
  await refused(choice([bet(refs, { big: true })]), /smallest: it is big/);
  await refused({ bets: [bet(refs)] }, /ranking:/, /not_picked:/);
  await refused({}, /nothing: there is no bet, so say why/);
  assert.deepEqual((await leadOf(key)).bets.open, [], 'nothing was saved');
  assert.equal((await answer(turn, 'ann', choice([bet(refs, { kind: 'experiment', outcomes: [{ if: 'It finds more', then: 'Use it' }, { if: 'It does not', then: 'Keep what we have' }] })]))).status, 200);
});

test('a choice in which no bet rests on research says why', async () => {
  const { key, refs } = await lead({ kinds: ['use', 'research'] });
  const turn = await next(key, 'ann');
  const res = await answer(turn, 'ann', choice([bet(refs[0])]));
  assert.equal(res.status, 400);
  assert.match(res.body.error, /no_research: no bet rests on a research finding, so say why/);
  assert.equal((await answer(turn, 'ann', choice([bet(refs[0])], { no_research: 'The page is about another kind of user' }))).status, 200);
  assert.match((await leadOf(key)).bets.last_choice.no_research, /another kind of user/);
});

test('nothing is built before another agent accepted the bet, and its author cannot', async () => {
  const { key } = await proposed({ participants: [{ agent: 'ann', roles: ['plan', 'implement', 'review'] }, { agent: 'bob', roles: ['implement', 'review'] }] });
  const waiting = await betOf(key, 'B-001');
  assert.equal(waiting.state, 'proposed');
  assert.equal(waiting.epic, undefined);
  assert.match(waiting.now, /another agent than ann/);
  const early = await post('/api/tasks', { project: key, title: 'Too early', epic: 'B-001' }, 'ann');
  assert.equal(early.status, 409);
  assert.match(early.body.error, /B-001 has no tasks yet: another agent has to accept it first/);
  const own = await next(key, 'ann');
  assert.equal(own.action, 'wait', 'the author gets neither the challenge nor a planning turn');
  assert.match(own.reason, /B-001: It waits for another agent than ann/);

  const turn = await next(key, 'bob');
  assert.equal(turn.action, 'challenge');
  assert.equal(turn.bet.title, 'The report says what was not tested');
  assert.equal(turn.findings[0].sightings.length, 1);
  assert.match(turn.guidance, /Try to show that it is wrong/);
  assert.equal((await answer(turn, 'ann', verdict('accept'))).status, 403, "somebody else's turn");
  assert.equal((await answer(turn, 'bob', verdict('accept'))).body.state, 'accepted');

  const { epic, tasks } = await betOf(key, 'B-001');
  assert.deepEqual(tasks, { total: 0, done: 0, shelved: 0 });
  const plan = await next(key, 'ann');
  assert.equal(plan.action, 'plan');
  assert.equal(plan.why, 'bet');
  assert.equal(plan.bet.epic, epic);
  assert.match(plan.instructions, new RegExp(`with epic "${epic}"`));
  const made = await task(key, 'B-001');
  assert.equal(made.epic, epic, 'the bet can be named instead of its epic');
  assert.equal((await next(key, 'ann')).task.key, made.key);
});

test("the project's reviewer rule decides who may challenge", async () => {
  const { key } = await lead({ settings: { reviewer_rule: 'different_vendor' }, participants: [{ agent: 'claude', roles: ['plan', 'implement'] }, { agent: 'claude-two', roles: ['review'] }, { agent: 'codex', roles: ['review'] }] });
  const { refs } = { refs: (await leadOf(key)).findings.latest.map((f) => f.ref) };
  await answer(await next(key, 'claude'), 'claude', choice([bet(refs)]));
  assert.equal((await next(key, 'claude-two')).action, 'wait', 'the same vendor');
  assert.equal((await next(key, 'codex')).action, 'challenge');
});

test('a bet is only accepted with a starting point, and not against the answers of the challenge', async () => {
  const { key } = await proposed();
  const turn = await next(key, 'bob');
  const bad = async (body, reason) => {
    const res = await answer(turn, 'bob', body);
    assert.equal(res.status, 400);
    assert.match(res.body.error, reason);
  };
  await bad(verdict('accept', { starting_point: undefined }), /starting_point\.is: a bet is only accepted with what it is today/);
  await bad(verdict('accept', { starting_point: { is: '2 of 10' } }), /starting_point\.how:/);
  await bad(verdict('accept', { questions: { ...GOOD, carried: { answer: 'no', why: 'F-001 is about something else' } } }), /you answered no to "Does the evidence carry/);
  await bad(verdict('accept', { questions: {} }), /questions\.carried\.answer must be yes or no/);
  await bad(verdict('maybe'), /verdict must be/);
  assert.equal((await betOf(key, 'B-001')).state, 'proposed');
  await answer(turn, 'bob', verdict('accept'));
  const now = await betOf(key, 'B-001');
  assert.equal(now.starting_point.is, '2 of 10');
  assert.equal(now.starting_point.by, 'bob');
  assert.match((await taskOf(now.epic)).description, /\*\*Today:\*\* 2 of 10/);
});

test('a bet that only copies a competitor is sent back, reworked once, and dropped the second time', async () => {
  const { key, refs } = await proposed({}, { title: 'Themes, as Orca has them', competitor: 'Orca has themes' });
  const only = { ...GOOD, only_copies: { answer: 'yes', why: 'The page lists a feature, and no user asks for it' } };
  const turn = await next(key, 'bob');
  assert.equal(turn.bet.competitor, 'Orca has themes');
  const res = await answer(turn, 'bob', verdict('accept', { questions: only }));
  assert.equal(res.status, 400);
  assert.match(res.body.error, /you answered yes to "Does it rest only on a competitor having it\?", so the bet can't be accepted/);
  assert.equal((await answer(turn, 'bob', verdict('change', { questions: only, starting_point: null }))).body.state, 'proposed');

  assert.equal((await next(key, 'bob')).action, 'wait');
  const again = await next(key, 'ann');
  assert.equal(again.action, 'choose');
  assert.match(again.question, /sent B-001 back/);
  assert.equal(again.bet.challenge.questions.only_copies.answer, 'yes');
  assert.match((await answer(again, 'ann', {})).body.error, /bet: the whole bet again, or withdraw/);
  assert.equal((await answer(again, 'ann', { bet: bet(refs, { title: 'Colours that can be read in the sun' }) })).status, 200);
  const second = await next(key, 'bob');
  assert.equal(second.bet.title, 'Colours that can be read in the sun');
  assert.equal((await answer(second, 'bob', verdict('change', { reason: 'Still nobody asks for it' }))).body.state, 'dropped');
  const over = await betOf(key, 'B-001');
  assert.match(over.ended.why, /Sent back 2 times.*Still nobody asks/);
  assert.equal(over.epic, undefined);
});

test('a bet is only accepted while everything it rests on still holds', async () => {
  const judge = (key, ref, state) => s.director('PATCH', `/api/projects/${key}/findings/${ref}`, { state, reason: 'I looked again', narrower: 'Only on Mondays' });
  for (const [state, why] of [['wrong', /F-001, which doesn't hold any more \(it was wrong\)/], ['dismissed', /F-001, which doesn't hold any more \(it was put away\)/]]) {
    for (const [then, after] of [['change', 'proposed'], ['drop', 'dropped']]) {
      const { key, refs } = await proposed();
      const turn = await next(key, 'bob');
      assert.equal((await judge(key, refs[0], state)).status, 200);
      const res = await answer(turn, 'bob', verdict('accept'));
      assert.equal(res.status, 400);
      assert.match(res.body.error, why);
      assert.match(res.body.error, /Send it back with change, or drop it/);
      const same = await betOf(key, 'B-001');
      assert.deepEqual([same.state, same.epic, same.challenge, same.starting_point], ['proposed', undefined, undefined, undefined], 'nothing was saved');
      assert.equal((await s.call('GET', `/api/projects/${key}/epics`)).body.length, 0);
      assert.equal((await answer(turn, 'bob', verdict(then))).body.state, after, 'the turn still takes the other answers');
    }
  }
  // One of two is enough: the bet was argued with both.
  const { key, refs } = await proposed({ kinds: ['research', 'use'] });
  const turn = await next(key, 'bob');
  await judge(key, refs[1], 'wrong');
  assert.match((await answer(turn, 'bob', verdict('accept'))).body.error, new RegExp(`rests on ${refs[1]}`));
  // Narrower, or joined with another one that holds, it still carries the bet.
  await judge(key, refs[1], 'partly');
  const other = await finding(key, { kind: 'use' });
  assert.equal((await s.director('PATCH', `/api/projects/${key}/findings/${refs[1]}`, { same_as: other })).status, 200);
  assert.equal((await answer(turn, 'bob', verdict('accept'))).body.state, 'accepted');
});

test('a rework that leaves a choice without research says why, and the reason stays with the choice', async () => {
  const { key, refs } = await lead({ kinds: ['research', 'use'] });
  await answer(await next(key, 'ann'), 'ann', choice([bet(refs)]));
  assert.equal((await leadOf(key)).bets.last_choice.no_research, undefined);
  await answer(await next(key, 'bob'), 'bob', verdict('change'));
  const turn = await next(key, 'ann');
  assert.match(turn.answer_format.no_research, /Only if no bet of this choice rests on a research finding after your change/);
  const res = await answer(turn, 'ann', { bet: bet(refs[1]) });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /no_research: after this change no bet of this choice rests on a research finding, so say why/);
  assert.equal((await betOf(key, 'B-001')).evidence.length, 2, 'nothing was saved');
  assert.equal((await answer(turn, 'ann', { bet: bet(refs[1]), no_research: 'The page was about another kind of user' })).status, 200);
  const choiceNow = async () => (await leadOf(key)).bets.last_choice;
  assert.equal((await choiceNow()).no_research, 'The page was about another kind of user');
  assert.deepEqual((await choiceNow()).bets, ['B-001'], 'the rest of the choice is as it was');
  assert.equal((await answer(await next(key, 'bob'), 'bob', verdict('accept'))).body.state, 'accepted');
  assert.equal((await choiceNow()).no_research, 'The page was about another kind of user');
});

test('a rework needs no reason while something in the choice rests on research, and an earlier reason goes when it no longer fits', async () => {
  const two = await lead({ kinds: ['research', 'use'] });
  await answer(await next(two.key, 'ann'), 'ann', choice([bet(two.refs, { title: 'First' }), bet(two.refs[0], { title: 'Second' })]));
  await answer(await next(two.key, 'bob'), 'bob', verdict('change'));
  assert.equal((await answer(await next(two.key, 'ann'), 'ann', { bet: bet(two.refs[1]) })).status, 200, 'B-002 rests on research');

  // That one is dropped, and the first is reworked again: now nothing is left.
  const one = await lead({ kinds: ['research', 'use'] });
  await answer(await next(one.key, 'ann'), 'ann', choice([bet(one.refs[0], { title: 'First' }), bet(one.refs[1], { title: 'Second' })]));
  await answer(await next(one.key, 'bob'), 'bob', verdict('drop'));
  await answer(await next(one.key, 'bob'), 'bob', verdict('change'));
  const turn = await next(one.key, 'ann');
  assert.match((await answer(turn, 'ann', { bet: bet(one.refs[1]) })).body.error, /no_research:/);
  assert.equal((await answer(turn, 'ann', { withdraw: 'Nothing is left of it' })).status, 200);

  const found = await lead({ kinds: ['use', 'research'] });
  await answer(await next(found.key, 'ann'), 'ann', choice([bet(found.refs[0])], { no_research: 'Nobody has compared the page yet' }));
  await answer(await next(found.key, 'bob'), 'bob', verdict('change'));
  assert.equal((await answer(await next(found.key, 'ann'), 'ann', { bet: bet(found.refs) })).status, 200);
  assert.equal((await leadOf(found.key)).bets.last_choice.no_research, undefined);

  const kept = await lead({ kinds: ['use'] });
  await answer(await next(kept.key, 'ann'), 'ann', choice([bet(kept.refs[0])], { no_research: 'There is no web here' }));
  await answer(await next(kept.key, 'bob'), 'bob', verdict('change'));
  assert.equal((await answer(await next(kept.key, 'ann'), 'ann', { bet: bet(kept.refs[0], { title: 'Smaller' }) })).status, 200, 'the reason that is there still holds');
  assert.equal((await leadOf(kept.key)).bets.last_choice.no_research, 'There is no web here');
});

test('work that is ready comes before reworking a bet, and the author can withdraw it', async () => {
  const { key } = await proposed();
  const ready = await task(key);
  await answer(await next(key, 'bob'), 'bob', verdict('change'));
  assert.equal((await next(key, 'ann')).task.key, ready.key);
  await finish(ready.key);
  const turn = await next(key, 'ann');
  assert.equal(turn.lead_turn.kind, 'choose');
  await answer(turn, 'ann', { withdraw: 'The reason is right' });
  assert.match((await betOf(key, 'B-001')).ended.why, /Withdrawn: The reason is right/);
});

test('at most three bets are open: a new one waits until one is finished or dropped', async () => {
  const { key, refs } = await lead();
  const turn = await next(key, 'ann');
  const four = await answer(turn, 'ann', choice([1, 2, 3, 4].map((i) => bet(refs, { title: `Bet ${i}` }))));
  assert.equal(four.status, 400);
  assert.match(four.body.error, /there is room for 3 bets, not 4/);
  // Two bets that came in meanwhile leave room for one.
  for (const number of [1, 2]) sql("INSERT INTO bets (project_id, number, kind, title, terms, state, awaits, authors, created_at, updated_at) SELECT id, ?, 'change', 'Open', '{}', 'proposed', 'challenge', '[\"cat\"]', '2026', '2026' FROM projects WHERE key = ?", number, key);
  const two = await answer(turn, 'ann', choice([bet(refs), bet(refs)]));
  assert.match(two.body.error, /there is room for 1 bet, not 2\. Open are B-001, B-002, and at most 3 may be/);
  sql("UPDATE bets SET state = 'dropped' WHERE number = 1 AND project_id = (SELECT id FROM projects WHERE key = ?)", key);
  assert.equal((await answer(turn, 'ann', choice([bet(refs), bet(refs, { title: 'Another' })]))).status, 200);
  // Built bets wait for their result and take no room.
  assert.equal((await leadOf(key)).bets.open.length, 3);
});

test('choosing nothing is an answer: it is recorded, is no idle planning, and is not asked again until something new is seen', async () => {
  const { key } = await lead();
  const loop = async () => (await s.call('GET', `/api/projects/${key}/loop`)).body;
  for (let i = 0; i < 5; i++) {
    const turn = await next(key, 'ann');
    assert.equal(turn.action, 'choose', `round ${i}`);
    assert.equal((await answer(turn, 'ann', { nothing: `Thin evidence, round ${i}` })).status, 200);
    await post(`/api/projects/${key}/findings`, { same_as: 'F-001', command: 'npm test', quote: `Again, ${i}` }, 'bob');
    assert.equal((await next(key, 'ann')).action, 'wait', 'seen once more is nothing new to choose from');
    await finding(key);
  }
  assert.equal((await loop()).status, 'running', 'five times nothing does not pause it');
  const { bets, now } = await leadOf(key);
  assert.equal(bets.last_choice.nothing, 'Thin evidence, round 4');
  assert.match(now, /no choice has seen yet/);
  assert.ok((await activity(key)).some((a) => a.action === 'lead_chose' && a.detail.nothing === 'Thin evidence, round 4'));
});

test('up to three known bugs go to To Do as fixes, a fourth is refused, and what is no bug needs a bet', async () => {
  const { key, refs } = await lead({ kinds: ['research', 'code'] });
  const bugs = [];
  for (let i = 0; i < 4; i++) bugs.push((await post('/api/tasks', { project: key, title: `Bug ${i}`, type: 'bug' }, 'ann')).body.key);
  const feature = (await post('/api/tasks', { project: key, title: 'A feature' }, 'ann')).body.key;
  const turn = await next(key, 'ann');
  const nothing = { nothing: 'Only fixes this time' };
  const cause = (await post('/api/tasks', { project: key, title: 'The report' }, 'ann')).body.key;
  await finish(cause);
  assert.match((await answer(turn, 'ann', { ...nothing, fixes: bugs.map((b) => ({ task: b, caused_by: 'unknown' })) })).body.error, /fixes: at most 3/);
  assert.match((await answer(turn, 'ann', { ...nothing, fixes: [{ task: feature }] })).body.error, /is a task, not a bug/);
  assert.match((await answer(turn, 'ann', { ...nothing, fixes: [{ task: bugs[0] }, { task: bugs[0] }] })).body.error, /there twice/);
  assert.match((await answer(turn, 'ann', { ...nothing, fixes: [{ finding: refs[0], title: 'X', criteria: ['Y'] }] })).body.error, /comes from research/);
  assert.match((await answer(turn, 'ann', { ...nothing, fixes: [{ finding: refs[1] }] })).body.error, /title: what has to work again.*criteria.*caused_by: the finished task that brought this bug in, or unknown/);
  assert.match((await answer(turn, 'ann', { ...nothing, fixes: [{ task: bugs[0], caused_by: bugs[1] }] })).body.error, /caused_by: .* isn't finished/);
  assert.equal((await taskOf(bugs[0])).status, 'backlog', 'a refused answer moves nothing');
  const res = await answer(turn, 'ann', { ...nothing, fixes: [{ task: bugs[0], caused_by: 'unknown' }, { task: bugs[1], caused_by: cause, criteria: ['It works again'] }, { finding: refs[1], caused_by: 'Unknown', title: 'The report counts wrong', criteria: ['It counts right'] }] });
  assert.equal(res.status, 200, res.body.error);
  assert.equal(res.body.fixes.length, 3);
  for (const ref of res.body.fixes) assert.equal((await taskOf(ref)).status, 'todo');
  const made = await taskOf(res.body.fixes[2]);
  assert.equal(made.type, 'bug');
  assert.match(made.description, /Which finished task brought this bug in is not known/);
  assert.equal((await taskOf(bugs[1])).caused_by, cause);
  assert.equal((await s.call('GET', `/api/projects/${key}/findings/${refs[1]}`)).body.task.key, made.key);
  assert.equal((await taskOf(bugs[2])).status, 'backlog');
});

test('the choosing turn is told beforehand what the board refuses as a fix', async () => {
  const { key, refs } = await lead({ kinds: ['research', 'code', 'use'] });
  const feature = (await post('/api/tasks', { project: key, title: 'A feature' }, 'ann')).body.key;
  const waiting = (await post('/api/tasks', { project: key, title: 'A bug that waits', type: 'bug' }, 'ann')).body.key;
  await s.director('PATCH', `/api/projects/${key}/findings/${refs[2]}`, { state: 'wrong', reason: 'Looked again' });
  const turn = await next(key, 'ann');
  // Made after the turn was handed out: with work in To Do, there is nothing to choose yet.
  const started = (await post('/api/tasks', { project: key, title: 'A bug in hand', type: 'bug', status: 'todo' }, 'ann')).body.key;
  assert.match(turn.guidance, /"fixes" out/, 'it may be left out');
  const fixed = { title: 'It works again', criteria: ['It does'], caused_by: 'unknown' };
  const refused = async (fixes) => (await answer(turn, 'ann', { nothing: 'Only fixes this time', fixes })).body.error;
  for (const [fixes, error, said] of [
    [[{ finding: refs[0], ...fixed }], /comes from research/, /finding from research can't be a fix/],
    [[{ finding: refs[2], ...fixed }], /doesn't hold/, /finding that holds/],
    [[{ task: feature, ...fixed }], /not a bug/, /a bug that waits in the backlog/],
    [[{ task: started, ...fixed }], /is in todo already/, /a bug that waits in the backlog/],
    [[{ task: waiting, ...fixed }, { task: waiting, ...fixed }], /there twice/, /each once/],
    [Array(4).fill({ task: waiting, ...fixed }), /at most 3/, /up to 3 as fixes/],
    [[{}], /name a task or a finding/, /When there is no such bug, leave "fixes" out/],
  ]) {
    assert.match(await refused(fixes), error);
    assert.match(turn.guidance, said, `said before ${error}`);
  }
  assert.equal((await answer(turn, 'ann', { nothing: 'Nothing to fix' })).status, 200, 'without fixes');
});

test('a bug that the choosing turn sees itself becomes a finding, and one that is not written down does not send the choice back', async () => {
  const { key, refs } = await lead();
  const turn = await next(key, 'ann');
  assert.match(turn.guidance, /put it under "bugs_seen"/);
  const seen = { title: 'The list shows the oldest first', claim: 'The README promises newest first', affects: 'Everybody who reads the list', file: 'src/list.js', quote: 'items.sort((a, b) => a.at - b.at)' };
  const res = await answer(turn, 'ann', choice([bet(refs)], { bugs_seen: [seen, { title: 'Half a thought' }] }));
  assert.equal(res.status, 200, res.body.error);
  assert.equal(res.body.bugs_seen.length, 1);
  const made = (await s.call('GET', `/api/projects/${key}/findings/${res.body.bugs_seen[0]}`)).body;
  assert.deepEqual([made?.kind, made?.state, made?.title], ['code', 'new', seen.title]);
  assert.match(JSON.stringify((await leadOf(key))), /not written down as a finding: Half a thought/);
});

test('a big bet gets three tasks and no more until its smallest version has been checked', async () => {
  const { key, epic } = await accepted({}, { big: true, smallest: 'One line in the report' });
  assert.equal((await betOf(key, 'B-001')).stage, 'smallest');
  const plan = await next(key, 'ann');
  assert.equal(plan.most_tasks, 3);
  assert.match(plan.instructions, /only its smallest version, in at most 3 tasks/);
  const made = [];
  for (let i = 0; i < 3; i++) made.push((await task(key, epic)).key);
  const fourth = await post('/api/tasks', { project: key, title: 'The rest', epic }, 'ann');
  assert.equal(fourth.status, 409);
  assert.match(fourth.body.error, /has the 3 tasks that its smallest version may take/);
  const loose = await task(key);
  assert.equal((await s.call('PATCH', `/api/tasks/${loose.key}`, { epic }, 'ann')).status, 409, 'nor through an edit');
  await finish(loose.key);
  for (const ref of made) await finish(ref);
  await next(key, 'ann');
  const built = await betOf(key, 'B-001');
  assert.equal(built.state, 'built');
  assert.equal((await taskOf(epic)).status, 'done');
  const late = await post('/api/tasks', { project: key, title: 'The rest', epic }, 'ann');
  assert.match(late.body.error, /B-001 is built and waits for its result\. Its rest is planned once its smallest version has helped/);
});

// Every way in which a task goes back to where it is worked on.
const START_AGAIN = {
  move: (ref) => s.call('POST', `/api/tasks/${ref}/move`, { status: 'todo' }, 'ann'),
  edit: (ref) => s.call('PATCH', `/api/tasks/${ref}`, { status: 'todo' }, 'ann'),
  claim: (ref) => s.call('POST', `/api/tasks/${ref}/claim`, { agent: 'ann' }, 'ann'),
  release: (ref) => s.call('POST', `/api/tasks/${ref}/release`, { agent: 'ann', status: 'todo' }, 'ann'),
  'claim by force': (ref) => s.director('POST', `/api/tasks/${ref}/claim`, { agent: 'ann', force: true }),
  'move by a person': (ref) => s.director('POST', `/api/tasks/${ref}/move`, { status: 'in_progress' }),
  'hand in': async (ref) => {
    await s.call('PATCH', `/api/tasks/${ref}`, { assignee: 'ann' }, 'ann');
    const res = await s.call('POST', `/api/tasks/${ref}/submit`, { summary: 'Ready' }, 'ann');
    if (res.status !== 200) await s.call('PATCH', `/api/tasks/${ref}`, { assignee: null }, 'ann');
    return res;
  },
  'hand in by a person': (ref) => s.director('POST', `/api/tasks/${ref}/submit`, { summary: 'Ready' }),
  'call it done': (ref) => s.director('POST', `/api/tasks/${ref}/move`, { status: 'done' }),
};
const shelve = (ref) => sql("UPDATE tasks SET status = 'backlog', shelved = 1, assignee = NULL WHERE id = ?", s.app.kanban.taskRow(ref).id);

test('a task that was given up on comes back only while its bet has room for it', async () => {
  for (const [way, start] of Object.entries(START_AGAIN)) {
    const { key, epic } = await accepted({}, { big: true, smallest: 'One line in the report' });
    const made = [];
    for (let i = 0; i < 3; i++) made.push((await task(key, epic)).key);
    shelve(made[0]);
    const instead = await task(key, epic);
    assert.ok(instead.key, 'the one that was given up on leaves room');
    const res = await start(made[0]);
    assert.equal(res.status, 409, way);
    assert.match(res.body.error, new RegExp(`has the 3 tasks that its smallest version may take.*To work on ${made[0]} apart from the bet, take it out of its epic`), way);
    const still = await taskOf(made[0]);
    assert.deepEqual([still.status, still.shelved, still.assignee, still.handoff ?? null], ['backlog', true, null, null], way);
    // One that lies in the backlog without having been given up on is counted already.
    sql("UPDATE tasks SET status = 'backlog' WHERE id = ?", s.app.kanban.taskRow(made[1]).id);
    assert.equal((await start(made[1])).status, 200, way);
    shelve(instead.key);
    const back = await start(made[0]);
    assert.equal(back.status, 200, `${way}: ${JSON.stringify(back.body.error)}`);
    assert.equal((await taskOf(made[0])).shelved, undefined, way);
  }
});

test('what was finished before a follow-up takes a place in it only if there is one, also on its way through the backlog', async () => {
  const { key, epic } = await accepted({}, { big: true, smallest: 'One line in the report' });
  const { id: epicId } = s.app.kanban.taskRow(epic);
  const first = (await task(key, epic)).key;
  await s.director('POST', `/api/tasks/${first}/move`, { status: 'done' });
  await next(key, 'ann');
  const bet = s.app.kanban.q('SELECT * FROM bets WHERE epic_id = ?').get(epicId);
  assert.equal(bet.state, 'built');
  // While it waits for its result, what it built stays as it is.
  for (const status of ['backlog', 'todo']) assert.equal((await s.director('POST', `/api/tasks/${first}/move`, { status })).status, 409, status);
  s.app.kanban.tx(() => s.app.kanban.bets.goOn({ id: bet.project_id, key }, bet, 'follow_up', 'More of it', 'bob', new Date().toISOString()));
  const fresh = [];
  for (let i = 0; i < 3; i++) fresh.push((await task(key, epic)).key);
  const was = await taskOf(first);
  for (const status of ['backlog', 'todo', 'in_progress']) {
    assert.equal((await s.call('PATCH', `/api/tasks/${first}`, { status }, 'ann')).status, 409, `edit to ${status}`);
    assert.equal((await s.director('POST', `/api/tasks/${first}/move`, { status })).status, 409, `move to ${status}`);
    const still = await taskOf(first);
    assert.deepEqual([still.status, still.completed_at, still.shelved], ['done', was.completed_at, was.shelved]);
  }
  await shelve(fresh[0]);
  assert.equal((await s.director('POST', `/api/tasks/${first}/move`, { status: 'backlog' })).status, 200, 'with a place free it may');
  assert.equal((await s.director('POST', `/api/tasks/${fresh[0]}/move`, { status: 'todo' })).status, 409, 'and then the place is taken');
});

test('no sequence of calls gets a fourth task into a full bet, or work into one that is over', async () => {
  // Always the same numbers, so a failure can be repeated.
  let seed = 7;
  const random = (k) => ((seed = (seed * 48271) % 2147483647), seed % k);
  const any = (list) => list[random(list.length)];
  const STATUS = ['backlog', 'todo', 'in_progress', 'review', 'done'];
  const agents = ['ann', 'bob', 'human'];
  const as = (who, method, at, body) => (who === 'human' ? s.director(method, at, body) : s.call(method, at, body, who));
  const did = {};
  for (let round = 0; round < 20; round++) {
    // Every other one goes on after its result, most of those with a follow-up.
    const goesOn = round % 2 === 1;
    const { key, epic } = await accepted({}, { big: true, smallest: 'One line in the report' });
    const { id: epicId } = s.app.kanban.taskRow(epic);
    const pool = [(await task(key, epic)).key, (await task(key, epic)).key, (await task(key, epic)).key];
    const log = [];
    let doneWhenOver;
    for (let step = 0; step < 150; step++) {
      // Three of four bets are over at some point, with something finished or with nothing.
      if ((goesOn || round % 4 === 2) && step === 60) {
        if (goesOn || round % 8 !== 2) await s.director('POST', `/api/tasks/${s.app.kanban.q("SELECT p.key || '-' || t.number AS ref FROM tasks t JOIN projects p ON p.id = t.project_id WHERE epic_id = ? AND NOT (t.status = 'backlog' AND t.shelved) LIMIT 1").get(epicId)?.ref ?? pool[0]}/move`, { status: 'done' });
        sql("UPDATE tasks SET status = 'backlog', shelved = 1, assignee = NULL, review_assignee = NULL WHERE epic_id = ? AND status <> 'done'", epicId);
        await next(key, 'ann');
      }
      const now = s.app.kanban.q('SELECT * FROM bets WHERE epic_id = ?').get(epicId);
      if (goesOn && step === 75 && now.state === 'built') {
        // As if its result had been answered: that ends the check first.
        sql("UPDATE lead_turns SET status = 'done' WHERE status = 'running' AND json_extract(about, '$.bet') = ?", now.id);
        s.app.kanban.tx(() => s.app.kanban.bets.goOn({ id: now.project_id, key }, now, round % 10 === 9 ? 'rest' : 'follow_up', 'More of it', 'bob', new Date().toISOString()));
      }
      const [who, ref, status] = [any(agents), any(pool), any(STATUS)];
      const at = `/api/tasks/${ref}`;
      const [name, call] = any([
        ['create', async () => { const r = await as(who, 'POST', '/api/tasks', { project: key, title: `Part ${n++}`, status: any(['backlog', 'todo']), ...(random(3) && { epic }) }); if (r.status === 201) pool.push(r.body.key); return r; }],
        ['edit status', () => as(who, 'PATCH', at, { status })],
        ['edit epic', () => as(who, 'PATCH', at, { epic: any([epic, null]) })],
        ['edit both', () => as(who, 'PATCH', at, { epic: any([epic, null]), status })],
        ['assign', () => as(who, 'PATCH', at, { assignee: any(['ann', 'bob', null]) })],
        ['attach', () => as(who, 'POST', `/api/projects/${key}/epics`, { title: `E${n++}`, tasks: [ref] })],
        ['move', () => as(who, 'POST', `${at}/move`, { status })],
        ['claim', () => as(who, 'POST', `${at}/claim`, { agent: any(['ann', 'bob']), force: !random(3) })],
        ['release', () => as(who, 'POST', `${at}/release`, { status: any([undefined, 'todo', 'backlog', 'in_progress']), force: !random(3) })],
        ['submit', () => as(who, 'POST', `${at}/submit`, { summary: 'Ready' })],
        ['review', () => as(who, 'POST', `${at}/review`, { verdict: any(['accept', 'changes']), feedback: 'Because' })],
        ['give up on', () => (['todo', 'in_progress'].includes(s.app.kanban.taskRow(ref).status) ? shelve(ref) : null, { status: 200 })],
        ['ask for a turn', () => next(key, any(['ann', 'bob']))],
      ]);
      const res = await call();
      const ok = res.status === undefined || res.status < 300;
      if (ok) did[name] = (did[name] ?? 0) + 1;
      log.push(`${name} ${ref} ${status} by ${who}: ${res.status ?? res.action}`);
      const rows = s.app.kanban.q('SELECT number, status, shelved, completed_at FROM tasks WHERE epic_id = ?').all(epicId);
      const { state, stage, stage_since: since } = s.app.kanban.q('SELECT state, stage, stage_since FROM bets WHERE epic_id = ?').get(epicId);
      const story = () => `${state} ${stage} ${since}: ${JSON.stringify(rows)}\n${log.slice(-12).join('\n')}`;
      assert.deepEqual(s.app.kanban.q("SELECT number FROM tasks WHERE project_id = (SELECT project_id FROM tasks WHERE id = ?) AND shelved = 1 AND status <> 'backlog'").all(epicId), [], story());
      const before = rows.filter((r) => r.status === 'done' && since && r.completed_at < since).length;
      const counted = rows.filter((r) => !(r.status === 'backlog' && r.shelved)).length - before;
      const done = rows.filter((r) => r.status === 'done').map((r) => r.number);
      if (state === 'accepted') {
        if (stage !== 'rest') assert.ok(counted <= 3, story());
        did[stage] = (did[stage] ?? 0) + 1;
        doneWhenOver = undefined;
      } else {
        assert.deepEqual(rows.filter((r) => ['todo', 'in_progress', 'review'].includes(r.status)), [], story());
        // What is finished stays that, unless it is taken out of the epic, and nothing is added to it.
        doneWhenOver ??= done;
        assert.deepEqual(done, rows.map((r) => r.number).filter((ref) => doneWhenOver.includes(ref)), story());
        did.over = (did.over ?? 0) + 1;
      }
    }
  }
  for (const name of ['create', 'edit status', 'edit epic', 'edit both', 'assign', 'attach', 'move', 'claim', 'release', 'submit', 'review', 'give up on', 'ask for a turn', 'smallest', 'follow_up', 'rest', 'over']) assert.ok(did[name] > (['follow_up', 'rest', 'over'].includes(name) ? 50 : 5), `${name} was hardly tried: ${JSON.stringify(did)}`);
});

test('nothing of a bet that is over is worked on again as part of it', async () => {
  for (const [way, start] of Object.entries(START_AGAIN)) {
    const { key, epic } = await accepted();
    const [done, given] = [(await task(key, epic)).key, (await task(key, epic)).key];
    await finish(done);
    shelve(given);
    await next(key, 'ann');
    assert.equal((await betOf(key, 'B-001')).state, 'built');
    const res = await start(given);
    assert.equal(res.status, 409, way);
    assert.match(res.body.error, /B-001 is built and waits for its result, so it takes no more tasks\. To work on/, way);
    assert.deepEqual([(await taskOf(given)).status, (await taskOf(given)).handoff ?? null], ['backlog', null]);
    assert.equal((await s.director('POST', `/api/tasks/${done}/move`, { status: 'todo' })).status, 409, 'nor one that was finished');
    assert.equal((await s.call('PATCH', `/api/tasks/${given}`, { epic: null, status: 'todo' }, 'ann')).status, 200, 'apart from the bet it may');
  }
});

test('a bet whose other tasks were given up on is built if something was finished, and stopped if nothing was', async () => {
  for (const [first, state, why] of [['done', 'built', /Built without 1 task given up on/], ['shelved', 'stopped', /Nothing of it was finished: 2 tasks given up on/]]) {
    const { key, epic } = await accepted();
    const [a, b] = [await task(key, epic), await task(key, epic)];
    const shelve = (ref) => sql("UPDATE tasks SET status = 'backlog', shelved = 1 WHERE id = ?", ref.id);
    if (first === 'done') await finish(a.key);
    else shelve(a);
    shelve(b);
    await next(key, 'ann');
    const now = await betOf(key, 'B-001');
    assert.equal(now.state, state);
    assert.match(now.ended.why, why);
    if (state === 'stopped') assert.match((await taskOf(epic)).title, /^Stopped: /);
  }
});

test('an accepted bet for which two planning turns make no task is stopped, and nothing pauses', async () => {
  const { key } = await accepted();
  assert.equal((await next(key, 'ann')).why, 'bet');
  assert.equal((await betOf(key, 'B-001')).state, 'accepted', 'its planner is still at it');
  assert.equal((await next(key, 'bob')).action, 'wait');
  assert.equal((await next(key, 'ann')).why, 'bet');
  await next(key, 'ann');
  const now = await betOf(key, 'B-001');
  assert.equal(now.state, 'stopped');
  assert.match(now.ended.why, /2 planning turns made no task/);
  assert.equal((await s.call('GET', `/api/projects/${key}/loop`)).body.status, 'running');
});

test('a bet that nobody manages to challenge is dropped after two tries', async () => {
  const { key } = await proposed();
  for (let i = 0; i < 2; i++) {
    const turn = await next(key, 'bob');
    assert.equal(turn.action, 'challenge');
    await post(`/api/lead/turns/${turn.lead_turn.id}/answer`, { failed: 'No JSON came out' }, 'bob');
  }
  assert.equal((await next(key, 'bob')).action, 'wait');
  assert.match((await betOf(key, 'B-001')).ended.why, /Nobody managed to challenge it\. The last try: No JSON came out/);
});

test('a person can object at any time: work stops, nothing submitted is merged, and only what was made for it is given up on', async () => {
  const { key, epic } = await accepted();
  const old = await task(key, undefined, { status: 'backlog' });
  sql("UPDATE tasks SET created_at = '2026-01-01T00:00:00.000Z', epic_id = (SELECT id FROM tasks WHERE type = 'epic' AND project_id = tasks.project_id ORDER BY id DESC LIMIT 1), status = 'todo' WHERE id = ?", old.id);
  sql('UPDATE tasks SET epic_id = (SELECT epic_id FROM bets WHERE project_id = (SELECT id FROM projects WHERE key = ?)) WHERE id = ?', key, old.id);
  const [done, submitted, running] = [await task(key, epic), await task(key, epic), await task(key, epic)];
  await finish(done.key);
  for (const t of [submitted, running]) await post(`/api/tasks/${t.key}/claim`, {}, 'ann');
  await post(`/api/tasks/${submitted.key}/submit`, { summary: 'Ready' }, 'ann');

  assert.equal((await post(`/api/projects/${key}/bets/B-001/stop`, {}, 'ann')).status, 403);
  const res = await s.director('POST', `/api/projects/${key}/bets/B-001/stop`, { reason: 'Not now' });
  assert.equal(res.status, 200, res.body.error);
  assert.equal(res.body.state, 'stopped');
  assert.equal(res.body.ended.by_person, true);
  assert.equal(res.body.put_back.length, 3);
  for (const t of [old, submitted, running]) {
    const now = await taskOf(t.key);
    assert.deepEqual([now.status, now.assignee, now.epic], ['backlog', null, null], t.key);
    assert.equal(Boolean(now.shelved), t !== old, 'the task that was there before the bet can be used again');
    assert.match(now.comments.at(-1).body, /Stopped with B-001.*Not now/s);
  }
  assert.match((await taskOf(running.key)).checkpoint.body, /Stopped with B-001/);
  assert.equal((await taskOf(done.key)).status, 'done');
  assert.equal((await post(`/api/tasks/${running.key}/submit`, { summary: 'Too late' }, 'ann')).status >= 400, true);
  assert.match((await post('/api/tasks', { project: key, title: 'More', epic }, 'ann')).body.error, /B-001 was stopped by/);
  assert.equal((await s.director('POST', `/api/projects/${key}/bets/B-001/stop`, {})).status, 409);

  // While it is being challenged, the challenger learns that it is over.
  const { key: other } = await proposed();
  const turn = await next(other, 'bob');
  await s.director('POST', `/api/projects/${other}/bets/1/stop`, {});
  const late = await answer(turn, 'bob', verdict('accept'));
  assert.equal(late.status, 409);
  assert.match(late.body.error, /B-001 was stopped by/);
});

test("a bet measured in the history gets the board's own count as its starting point", async () => {
  const { key, refs } = await lead();
  const id = s.app.kanban.projectRow(key).id;
  const t = await task(key);
  const day = (d) => new Date(Date.now() - d * 86_400_000).toISOString();
  for (let i = 0; i < 6; i++) sql("INSERT INTO activity (project_id, task_id, task_key, actor, action, detail, created_at) VALUES (?, ?, ?, 'system', 'claim_expired', ?, ?)", id, t.id, t.key, JSON.stringify({ previous_assignee: 'ann', ttl_minutes: 60 }), day(1 + (i % 2)));
  await finish(t.key);
  const [ref] = s.app.kanban.history.readNow(key, 'x').added;
  const turn = await next(key, 'ann');
  assert.equal(turn.findings.find((f) => f.ref === ref).counted, true);
  assert.equal((await answer(turn, 'ann', choice([bet(refs, { evidence: [ref], measured_in: 'history', check_after_days: 7, counted_by: ref })], { no_research: 'The history shows it' }))).status, 200);
  const challenge = await next(key, 'bob');
  assert.equal(challenge.counted.count, 6);
  assert.match(challenge.guidance, /The board counted it/);
  assert.deepEqual([challenge.lead_turn.limits, challenge.lead_turn.folder], ['read', ['code', 'history']]);
  await answer(challenge, 'bob', verdict('accept', { starting_point: { is: '6 claims ran out', how: 'Counted by the board' } }));
  assert.equal((await betOf(key, 'B-001')).starting_point.counted.count, 6);
});

test('with 500 tasks in the backlog, what a choosing turn sends stays under 40,000 characters', async () => {
  const { key } = await lead({ kinds: [] });
  const long = 'What people see in the report of a run and what they miss in it. '.repeat(30);
  for (const part of ['users', 'value', 'different', 'signals', 'off_limits', 'alternatives']) await s.director('PATCH', `/api/projects/${key}/brief`, { [part]: long.slice(0, 1500) });
  for (let i = 0; i < 60; i++) await finding(key, { claim: `${i} ${long.slice(0, 1900)}` });
  await post('/api/tasks/bulk', { project: key, tasks: Array.from({ length: 1 }, () => ({ title: 'x' })) }, 'ann');
  const id = s.app.kanban.projectRow(key).id;
  for (let i = 0; i < 500; i++) s.app.kanban.insertTask({ project: key, title: `Task ${i} ${long.slice(0, 200)}`, description: long, type: i % 5 ? 'task' : 'bug' }, 'ann');
  for (let i = 0; i < 30; i++) await post(`/api/projects/${key}/decisions`, { title: `Decision ${i}`, decision: long.slice(0, 900) }, 'ann');
  assert.ok(id);
  const started = Date.now();
  const turn = await next(key, 'ann');
  assert.ok(Date.now() - started < 1500, `took ${Date.now() - started} ms`);
  assert.equal(turn.action, 'choose');
  const size = JSON.stringify(turn).length;
  assert.ok(size < 40_000, `${size} characters`);
  assert.ok(size > 25_000, `${size} characters, so room is left unused`);
  assert.ok(turn.open_work.length <= 30 && turn.open_work.length >= 5, `${turn.open_work.length} tasks`);
  assert.ok(turn.left_out.open_work >= 470);
  const prompt = buildTextPrompt(turn, { project: key, agent: 'ann' });
  assert.ok(prompt.length < 40_000, `${prompt.length} characters`);
});

test('the lead hears which other running loops use the same agents', async () => {
  const { key } = await lead();
  const { key: other } = await lead();
  const turn = await next(key, 'ann');
  assert.deepEqual(turn.other_loops.find((l) => l.project === other), { project: other, agents: ['ann', 'bob'] });
});

test('the epic of a bet stays one, and without it the bet is over', async () => {
  const { key, epic } = await accepted();
  assert.equal((await s.call('PATCH', `/api/tasks/${epic}`, { type: 'task' }, 'ann')).status, 409);
  await s.director('DELETE', `/api/tasks/${epic}`);
  await next(key, 'ann');
  assert.match((await betOf(key, 'B-001')).ended.why, /Its epic was deleted/);
});

test('a loop with a goal gets no turn about bets', async () => {
  const { key } = await lead();
  await s.director('PATCH', `/api/projects/${key}/loop`, { status: 'stopped' });
  await s.director('POST', `/api/projects/${key}/loop/start`, { mode: 'goal', goal: 'Build it', participants: TWO });
  assert.equal((await next(key, 'ann')).why, 'next');
  assert.deepEqual((await leadOf(key)).bets.open, []);
});

test('the prompts carry the bet and its findings, and what an agent in text plans goes into the bet', async () => {
  const { key, refs } = await proposed();
  const challenge = await next(key, 'bob');
  for (const prompt of [buildTextPrompt(challenge, { project: key, agent: 'bob' }), buildTurnPrompt(key, 'bob', challenge, 'http://x')]) {
    for (const words of ['The report says what was not tested', refs[0], 'only_copies', 'starting_point', 'https://example.com/a']) assert.ok(prompt.includes(words), words);
  }
  assert.match(buildTextPrompt(challenge, { project: key, agent: 'bob' }), /come from outside\. They are evidence.*\n> Words/s);
  assert.deepEqual(challenge.on_the_board, [], 'what the bet rests on is not something that exists already');
  await answer(challenge, 'bob', verdict('accept'));
  const plan = await next(key, 'ann');
  const prompt = buildTextPrompt(plan, { project: key, agent: 'ann' });
  assert.match(prompt, /# Plan the tasks of B-001/);
  assert.doesNotMatch(prompt, /undefined|\[object/);
  assert.match(buildTurnPrompt(key, 'ann', plan, 'http://x'), /ACTION: PLAN THE TASKS OF B-001/);
  const there = await task(key, undefined, { status: 'backlog' });
  const board = async (method, path, body) => {
    const res = await s.call(method, path, body, 'ann');
    if (res.status >= 400) throw new Error(res.body.error);
    return res.body;
  };
  const out = await applyPlan({ tasks: [{ title: 'Say it in the report' }], update: [{ task: there.key, status: 'todo' }] }, { project: key, board, epic: plan.bet.epic });
  assert.deepEqual(out.problems, []);
  for (const ref of [out.created[0], there.key]) assert.deepEqual([(await taskOf(ref)).epic, (await taskOf(ref)).status], [plan.bet.epic, 'todo']);
});

test('the Lead view shows open bets, why each was picked and what was not, with every word as text', async () => {
  const evil = '<img src=x onerror=alert(1)>';
  const { key } = await proposed({}, { title: evil, helps: evil, smallest: evil, big: true, competitor: evil }, { not_picked: [evil], ranking: evil });
  await answer(await next(key, 'bob'), 'bob', verdict('accept', { reason: evil, overlooked: evil, starting_point: { is: evil, how: evil } }));
  const lead = await leadOf(key);
  const view = { participants: '', editing: null, draft: '', ago: () => 'now', fullDate: () => '', onPick: () => {}, taskLink: (k) => k };
  const html = leadHtml(lead, { ...view, bets: { open: new Set(['B-001']), stopping: null, reason: '' } });
  assert.doesNotMatch(html, /<img/);
  for (const words of ['Rests on:', 'F-001', 'Considered and not picked', 'What would help most', 'being built', 'Stop this bet', 'challenged it and accepted it', 'Today:']) assert.ok(html.includes(words), words);
  const stopping = leadHtml(lead, { ...view, bets: { open: new Set(['B-001']), stopping: 'B-001', reason: evil } });
  assert.match(stopping, /What is merged stays/);
  assert.doesNotMatch(stopping, /<img/);
});

test('MCP shows one bet in full', async () => {
  const { key } = await proposed();
  const res = await s.app.kanban.bets.get(key, 'b-1');
  assert.equal(res.ref, 'B-001');
  const list = (await s.call('GET', `/api/projects/${key}/bets?state=open`)).body;
  assert.equal(list.bets.length, 1);
  assert.equal(list.counts.proposed, 1);
  assert.equal((await s.call('GET', `/api/projects/${key}/bets?state=odd`)).status, 400);
  assert.equal((await s.call('GET', `/api/projects/${key}/bets/B-009`)).status, 404);
});

// ------------------------------------------------------------------- while other work is under way (KB-153)

const kit = runnerKit(() => s);

test('the lead goes on choosing while work waits for the runner, a review, its merge, or a person who is in the way of that', async () => {
  const key = 'BERUN';
  const repo = await kit.project(key, { merge_queue: true });
  await s.director('PATCH', `/api/projects/${key}/brief`, BRIEF);
  assert.equal((await s.director('POST', `/api/projects/${key}/loop/start`, { mode: 'lead', participants: TWO, config: { look_turns: 0 } })).status, 200);
  const { key: ref } = await kit.work(repo, key, { 'a.txt': 'by the lead\n' });
  const chooses = async (when) => {
    assert.equal((await next(key, 'ann')).action, 'wait', `${when}: with nothing new to choose from it waits`);
    await finding(key);
    const turn = await next(key, 'ann');
    assert.equal(turn.action, 'choose', `${when}: ${JSON.stringify(turn).slice(0, 400)}`);
    assert.deepEqual(turn.under_way.tasks.map((t) => [t.key, t.status, t.files]), [[ref, 'review', ['a.txt']]], 'the files come from git');
    assert.equal((await answer(turn, 'ann', { nothing: 'Not worth it' })).status, 200);
  };
  await chooses('the runner has not tried it');
  await kit.run(key);
  assert.equal((await next(key, 'bob')).task.key, ref);
  await chooses('it is being reviewed');
  assert.equal((await kit.review(ref, 'accept')).status, 200);
  await chooses('it waits for its merge');
  fs.writeFileSync(path.join(repo.dir, 'a.txt'), 'by a person, not committed\n');
  await kit.run(key);
  assert.match((await next(key, 'bob')).reason, /Nothing can move: .*isn't merged/);
  await chooses('a person has work in the file');
  // Nothing moves and nothing is worth doing: it rests, so that it looks again later, and people still see what the merge waits for.
  assert.equal((await next(key, 'ann')).action, 'wait');
  assert.equal(s.app.kanban.rests.current(s.app.kanban.projectRow(key).id).why, 'nothing');
  const { now, rest } = await leadOf(key);
  assert.deepEqual([/^Building: 0 to do, 0 in progress, 1 in review\..*a\.txt/s.test(now), rest], [true, null], now);
});

const TEAM = [{ agent: 'ann', roles: ['plan', 'implement'] }, { agent: 'cat', roles: ['plan', 'implement'] }, { agent: 'bob', roles: ['review'] }];
const handIn = async (ref, agent, extra = {}) => {
  assert.equal((await post(`/api/tasks/${ref}/claim`, {}, agent)).status, 200);
  const res = await post(`/api/tasks/${ref}/submit`, { summary: 'Ready', ...extra }, agent);
  assert.equal(res.status, 200, res.body.error);
};

test('with an agent free and nothing ready to build, the lead chooses again although other tasks are still being built and checked', async () => {
  const { key, epic } = await accepted({ participants: TEAM });
  const [first, second] = [await task(key, epic), await task(key, epic)];
  await handIn(first.key, 'ann');
  assert.equal((await next(key, 'ann')).task.key, second.key, 'what is ready is built first');
  const fresh = await finding(key);
  const turn = await next(key, 'cat');
  assert.equal(turn.action, 'choose', JSON.stringify(turn).slice(0, 300));
  assert.deepEqual([(await taskOf(first.key)).status, (await taskOf(second.key)).status], ['review', 'in_progress']);
  assert.match((await leadOf(key)).now, /1 in progress, 1 in review\. cat is choosing what to build next\./);
  // It is a normal choice: another agent challenges the new bet, while the first one goes on.
  assert.equal((await answer(turn, 'cat', choice([bet(fresh, { title: 'Lists load at once' })], { no_research: 'Nobody could look' }))).status, 200);
  assert.equal((await next(key, 'bob')).task.key, first.key, 'the review comes first');
  assert.equal((await post(`/api/tasks/${first.key}/review`, { verdict: 'accept', comment: 'Tried it' }, 'bob')).status, 200);
  await answer(await next(key, 'bob'), 'bob', verdict('accept'));
  assert.deepEqual((await leadOf(key)).bets.open.map((b) => [b.ref, b.state]), [['B-001', 'accepted'], ['B-002', 'accepted']]);
});

test('what waits for another task is not ready, and what is ready is built before more is chosen', async () => {
  const { key, epic } = await accepted();
  const first = await task(key, epic);
  await task(key, epic, { depends_on: [first.key] });
  await handIn(first.key, 'ann');
  await finding(key);
  const ready = await task(key);
  assert.equal((await next(key, 'ann')).task.key, ready.key);
  await post(`/api/tasks/${ready.key}/submit`, { summary: 'Ready' }, 'ann');
  assert.equal((await next(key, 'ann')).action, 'choose');
});

test('an agent that only plans chooses more while less is ready than the others can build', async () => {
  const { key } = await lead({ kinds: ['use'], participants: [{ agent: 'ann', roles: ['plan'] }, { agent: 'cat', roles: ['implement'] }, { agent: 'dan', roles: ['implement'] }, { agent: 'bob', roles: ['review'] }] });
  const both = [await task(key), await task(key)];
  assert.equal((await next(key, 'ann')).action, 'wait', 'one for each');
  await post(`/api/tasks/${both[0].key}/claim`, {}, 'cat');
  await post(`/api/projects/${key}/loop/resting`, { agent: 'dan', until: new Date(Date.now() + 3_600_000).toISOString(), reason: 'usage limit' }, 'dan');
  assert.equal((await next(key, 'ann')).action, 'wait', 'dan is out of usage, and there is one for cat');
  await post(`/api/tasks/${both[1].key}/claim`, {}, 'cat');
  assert.equal((await next(key, 'ann')).action, 'choose');
});

test('nothing more is chosen while a bet waits for its challenge or its tasks, or while a long queue waits to be checked', async () => {
  const { key } = await proposed();
  await finding(key);
  const other = await task(key);
  await handIn(other.key, 'ann');
  const waits = await next(key, 'ann');
  assert.equal(waits.action, 'wait', 'nobody knows yet how much the bet brings');
  const turns = [await next(key, 'bob'), await next(key, 'bob')];
  assert.deepEqual(turns.map((t) => t.action), ['review', 'review'], 'reviews come first');
  await post(`/api/tasks/${other.key}/review`, { verdict: 'accept', comment: 'Tried it' }, 'bob');
  await answer(await next(key, 'bob'), 'bob', verdict('accept'));
  assert.equal((await next(key, 'ann')).why, 'bet', 'its tasks are planned before more is chosen');
  const queue = [];
  for (let i = 0; i < 6; i++) queue.push((await task(key, 'B-001')).key);
  for (const ref of queue) await handIn(ref, 'ann');
  assert.match((await next(key, 'ann')).reason, /review 6 task/);
  assert.equal((await next(key, 'bob')).task.key, queue[0]);
  assert.equal((await post(`/api/tasks/${queue[0]}/review`, { verdict: 'accept', comment: 'Tried it' }, 'bob')).status, 200);
  assert.equal((await next(key, 'ann')).action, 'choose');
});

test('a choice beside other work needs checked evidence that the last one did not see, and that is not being dealt with', async () => {
  const { key, epic } = await accepted({ kinds: ['research', 'use'] });
  await handIn((await task(key, epic)).key, 'ann');
  assert.equal((await next(key, 'ann')).action, 'wait', 'the last choice saw all there is');
  await finding(key, { state: 'new' });
  assert.equal((await next(key, 'ann')).action, 'wait', 'nobody has checked it');
  const dealt = await finding(key);
  const bug = await task(key, undefined, { type: 'bug' });
  await s.director('PATCH', `/api/projects/${key}/findings/${dealt}`, { same_as: bug.key });
  await handIn(bug.key, 'ann');
  await s.director('PATCH', `/api/projects/${key}/findings/F-003`, { state: 'wrong', reason: 'Looked' });
  assert.equal((await next(key, 'ann')).action, 'wait', 'a task about it is in review');
  await finding(key);
  assert.equal((await next(key, 'ann')).action, 'choose');
});

test('the choosing turn sees what is under way with its files, and none of it can be chosen again', async () => {
  const { key, refs, epic } = await accepted({ kinds: ['research', 'code', 'code'], participants: TEAM }, {}, undefined);
  // B-001 rests on all three, so a new pair is what is there to choose from.
  const [free, fixed] = [await finding(key), await finding(key, { kind: 'code' })];
  const handed = await task(key, epic, { context: ['docs/a.md'] });
  await handIn(handed.key, 'ann', { files: ['src/report.js', 'a.js', 'b.js', 'c.js', 'd.js', 'e.js', 'f.js', 'g.js'] });
  const named = await task(key, undefined, { type: 'bug', title: 'The list is slow', description: 'See `src/list.js`, and https://example.com/src/other.js for more' });
  await s.director('PATCH', `/api/projects/${key}/findings/${fixed}`, { same_as: named.key });
  await post(`/api/tasks/${named.key}/claim`, {}, 'ann');
  const [waiting, open] = [(await post('/api/tasks', { project: key, title: 'A bug that waits', type: 'bug' }, 'ann')).body.key, (await post('/api/tasks', { project: key, title: 'Another bug', type: 'bug', context: ['docs/lists.md'] }, 'ann')).body.key];
  await s.director('PATCH', `/api/projects/${key}/findings/${refs[1]}`, { same_as: waiting });

  const turn = await next(key, 'cat');
  assert.equal(turn.action, 'choose', JSON.stringify(turn).slice(0, 300));
  assert.deepEqual(turn.findings.map((f) => f.ref), [free]);
  assert.deepEqual(turn.under_way.tasks, [
    { key: handed.key, status: 'review', title: handed.title, bet: 'B-001', files: ['src/report.js', 'a.js', 'b.js', 'c.js', 'd.js', 'e.js'], more_files: 2 },
    { key: named.key, status: 'in_progress', title: 'The list is slow', findings: [fixed], files: ['src/list.js'] },
  ]);
  assert.deepEqual(turn.under_way.bets.map((b) => [b.ref, b.state, b.rests_on]), [['B-001', 'accepted', refs]]);
  assert.match(turn.under_way.bets[0].measure, /Count the reports/);
  assert.deepEqual(turn.open_work.map((t) => t.key).sort(), [waiting, open].sort(), 'what is under way is not offered as open work');
  assert.match(turn.guidance, /Don't choose any of it again.*Prefer what changes other files.*neither result would say anything/s);
  const prompt = buildTextPrompt(turn, { project: key, agent: 'cat' });
  assert.match(prompt, new RegExp(`## Under way\\n- ${handed.key} \\(review, B-001\\): .*Files: src/report\\.js, .* and 2 more\\n- ${named.key} \\(in_progress, ${fixed}\\): .*Files: src/list\\.js\\n- B-001 \\(accepted, rests on`));

  const refused = async (body, reason) => {
    const res = await answer(turn, 'cat', body);
    assert.equal(res.status, 400);
    assert.match(res.body.error, reason);
  };
  const only = { nothing: 'Only fixes' };
  const how = { title: 'It works', criteria: ['It does'], caused_by: 'unknown' };
  await refused(choice([bet(refs[0])]), new RegExp(`evidence: ${refs[0]} is under way already: B-001 rests on it`));
  await refused(choice([bet(fixed)]), new RegExp(`evidence: ${fixed} is under way already: ${named.key} is about it, and isn't finished`));
  await refused({ ...only, fixes: [{ finding: refs[2], ...how }] }, new RegExp(`fixes\\[0\\]: ${refs[2]} is under way already: B-001 rests on it`));
  await refused({ ...only, fixes: [{ task: named.key }] }, new RegExp(`${named.key} is in in_progress already`));
  await refused({ ...only, fixes: [{ task: waiting, caused_by: 'unknown' }] }, new RegExp(`${waiting} is about ${refs[1]}, which is under way already: B-001 rests on it`));
  const fine = await answer(turn, 'cat', { ...only, fixes: [{ finding: free, ...how, context: ['src/slow.js'] }, { task: open, caused_by: 'unknown', context: ['src/list.js', 'docs/lists.md'] }] });
  assert.equal(fine.status, 200, fine.body.error);
  const made = await Promise.all(fine.body.fixes.map(taskOf));
  assert.deepEqual(made.map((t) => t.context), [['src/slow.js'], ['docs/lists.md', 'src/list.js']], 'what was there to read stays');
  const { tasks } = s.app.kanban.bets.underWay(s.app.kanban.projectRow(key).id);
  assert.deepEqual(made.map((t) => tasks.find((u) => u.key === t.key).files), made.map((t) => t.context), 'the next choice sees which files they are about');
});

test('with very much under way, the choosing turn still has room for the evidence', async () => {
  const { key, epic } = await accepted();
  const first = await task(key, epic);
  const long = Array.from({ length: 9 }, (_, i) => `src/${'deep/'.repeat(20)}file-${i}.js`);
  for (let i = 0; i < 60; i++) await task(key, undefined, { depends_on: [first.key], context: long, title: `Part ${i} ${'of the list '.repeat(10)}` });
  await handIn(first.key, 'ann');
  for (let i = 0; i < 20; i++) await finding(key, { claim: `${i} ${'What people miss in it. '.repeat(20)}` });
  const turn = await next(key, 'ann');
  assert.equal(turn.action, 'choose');
  assert.equal(turn.under_way.tasks[0].key, first.key, 'what is furthest comes first');
  assert.equal(turn.under_way.tasks.length + turn.under_way.more_tasks, 61);
  assert.ok(JSON.stringify(turn.under_way).length < 14_000 && turn.findings.length >= 15, `${JSON.stringify(turn.under_way).length} characters, ${turn.findings.length} findings`);
  assert.ok(JSON.stringify(turn).length < 40_000);
});

test('a finding that was joined with another one is not chosen a second time under the other number', async () => {
  const { key, refs, epic } = await accepted({ kinds: ['use'] }, {}, { no_research: 'Nobody could look' });
  await handIn((await task(key, epic)).key, 'ann');
  const [into, free] = [await finding(key), await finding(key)];
  await s.director('PATCH', `/api/projects/${key}/findings/${refs[0]}`, { same_as: into });
  const turn = await next(key, 'ann');
  assert.deepEqual(turn.findings.map((f) => f.ref), [free]);
  assert.match((await answer(turn, 'ann', choice([bet(into)], { no_research: 'None' }))).body.error, new RegExp(`${into} is under way already: B-001 rests on it`));
});

test('two bets are not measured by the same count while one of the results is still to come', async () => {
  const { key, refs } = await lead({ kinds: ['use', 'use', 'use'] });
  // Findings that a rule counted, without waiting for a history that shows them.
  sql("UPDATE findings SET rule = 'expired:' || number WHERE project_id = (SELECT id FROM projects WHERE key = ?)", key);
  const counted = (ref, by, extra) => bet(ref, { measured_in: 'history', check_after_days: 7, counted_by: by, ...extra });
  const why = { no_research: 'The history shows it' };
  const turn = await next(key, 'ann');
  assert.match((await answer(turn, 'ann', choice([counted(refs[0], refs[2]), counted(refs[1], refs[2])], why))).body.error, /two of them have the same counted_by/);
  assert.equal((await answer(turn, 'ann', choice([counted(refs[0], refs[2])], why))).status, 200);
  for (const state of ['accepted', 'built']) {
    sql('UPDATE bets SET state = ?, awaits = NULL WHERE project_id = (SELECT id FROM projects WHERE key = ?)', state, key);
    const problems = [];
    s.app.kanban.bets.read(s.app.kanban.projectRow(key), counted(refs[1], refs[2]), '', problems);
    assert.match(problems.join('; '), /counted_by: B-001 is measured by the same count, and its result isn't in yet/, state);
  }
  sql("UPDATE bets SET state = 'helped' WHERE project_id = (SELECT id FROM projects WHERE key = ?)", key);
  const problems = [];
  s.app.kanban.bets.read(s.app.kanban.projectRow(key), counted(refs[1], refs[2]), '', problems);
  assert.deepEqual(problems, []);
});

test('the number of fixes in one choice follows the number of agents that build', async () => {
  const builders = (count) => Array.from({ length: count }, (_, i) => ({ agent: `b${i}`, roles: ['implement'] }));
  for (const [count, most] of [[1, 3], [2, 3], [3, 5], [4, 6], [6, 9]]) {
    const { key } = await lead({ participants: [{ agent: 'ann', roles: ['plan'] }, { agent: 'bob', roles: ['review'] }, ...builders(count)] });
    const bugs = [];
    for (let i = 0; i <= most; i++) bugs.push({ task: (await post('/api/tasks', { project: key, title: `Bug ${i}`, type: 'bug' }, 'ann')).body.key, caused_by: 'unknown' });
    const turn = await next(key, 'ann');
    assert.match(turn.guidance, new RegExp(`${count} agents? builds? here, so name up to ${most} as fixes`));
    assert.match((await answer(turn, 'ann', { nothing: 'Only fixes', fixes: bugs })).body.error, new RegExp(`fixes: at most ${most},`));
    const res = await answer(turn, 'ann', { nothing: 'Only fixes', fixes: bugs.slice(0, most) });
    assert.equal(res.status, 200, res.body.error);
    assert.equal(res.body.fixes.length, most);
  }
});

test('whoever challenges a bet or plans its tasks sees what else is under way', async () => {
  const { key, epic } = await accepted({ participants: [...TEAM, { agent: 'dan', roles: ['review'] }] });
  const first = await task(key, epic, { scope: ['src/report.js'], context: ['docs/a.md'] });
  await handIn(first.key, 'ann');
  const fresh = await finding(key);
  await answer(await next(key, 'cat'), 'cat', choice([bet(fresh)], { no_research: 'None' }));
  assert.equal((await next(key, 'bob')).action, 'review');
  const challenge = await next(key, 'dan');
  assert.equal(challenge.action, 'challenge');
  assert.deepEqual([challenge.under_way.tasks.map((t) => t.key), challenge.under_way.bets.map((b) => b.ref)], [[first.key], ['B-001']], 'and not the bet itself');
  assert.match(challenge.guidance, /would change what another bet in there measures/);
  assert.equal((await answer(challenge, 'dan', verdict('accept'))).status, 200);
  const plan = await next(key, 'cat');
  assert.equal(plan.why, 'bet');
  assert.deepEqual(plan.under_way.tasks.map((t) => t.files), [['src/report.js']]);
  assert.match(plan.instructions, /Name in each task's context the files that it will change.*the files of a task in under_way, let the later one depend on the other/s);
  assert.match(buildTextPrompt(plan, { project: key, agent: 'cat' }), /## Under way\n- .*Files: src\/report\.js/);
});
