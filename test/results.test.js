// Whether a bet helped, and what follows from it. docs/design/lead.md, section 7.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadAgents } from '../scripts/agents.js';
import { parseBridgeArgs } from '../scripts/loop-bridge.js';
import { withFolder } from '../scripts/lead-folder.js';
import { createWorker } from '../scripts/loop-worker.js';
import { buildTextPrompt } from '../scripts/text-protocol.js';
import { leadHtml } from '../public/lead.js';
import { answerRead } from '../src/repo-reads.js';
import { startServer, tempRepo } from './helpers.js';
import { runnerKit } from './runner-helpers.js';

let s;
let n = 0;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'results-test-'));
before(async () => {
  s = await startServer();
});
after(() => {
  s.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const DAY = 24 * 60 * 60_000;
const ago = (days) => new Date(Date.now() - days * DAY).toISOString();
const ALL = ['plan', 'implement', 'review'];
const TWO = [{ agent: 'ann', roles: ['plan', 'implement'] }, { agent: 'bob', roles: ['review'] }];
const BOTH = [{ agent: 'ann', roles: ALL }, { agent: 'bob', roles: ALL }];
const THREE = [...BOTH, { agent: 'cat', roles: ALL }];
const BRIEF = { users: 'Solo builders with several agents', value: 'They come back to work they can trust' };
const post = (at, body, agent) => s.call('POST', at, body, agent);
const next = async (key, agent, extra = {}) => (await post(`/api/projects/${key}/loop/next`, { agent, ...extra }, agent)).body;
const send = (turn, agent, body, extra = {}) => post(`/api/lead/turns/${turn.lead_turn.id}/answer`, { answer: body, ...extra }, agent);
const answer = async (turn, agent, body, extra) => {
  const res = await send(turn, agent, body, extra);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
};
const get = async (at) => (await s.call('GET', at)).body;
const leadOf = (key) => get(`/api/projects/${key}/lead`);
const betOf = (key, ref = 'B-001') => get(`/api/projects/${key}/bets/${ref}`);
const sql = (q, ...args) => s.app.kanban.q(q).run(...args);
const idOf = (key) => s.app.kanban.projectRow(key).id;

async function finding(key, kind = 'use') {
  const where = kind === 'research' ? { url: 'https://example.com/a' } : { command: 'npm test' };
  const { ref } = (await s.director('POST', `/api/projects/${key}/findings`, { kind, title: `Seen ${n++}`, claim: 'The report leaves out what was not tested', quote: `Words ${n}`, ...where })).body.finding;
  await s.director('PATCH', `/api/projects/${key}/findings/${ref}`, { state: 'holds', reason: 'Looked' });
  return ref;
}
const words = (refs, extra) => ({
  title: 'The report says what was not tested',
  kind: 'change',
  helps: 'Builders who come back see what to look at first',
  evidence: refs.map((ref) => ({ finding: ref, here: 'Not there' })),
  expected: 'Every report names it',
  measure: 'Count the reports that name it',
  measured_in: 'product',
  check_after_days: 0,
  gives_up_when: 'Builders never say it',
  turns: 6,
  ...extra,
});
const GOOD = { carried: { answer: 'yes', why: 'F-001 says so' }, smaller: { answer: 'no', why: 'One line' }, exists: { answer: 'no', why: 'Not there' }, only_copies: { answer: 'no', why: 'Users say it' } };
const START = { is: '2 of 10', how: 'npm run report', printed: '2 of 10 name it' };

// A lead whose first bet is accepted: {key, epic}. by: who proposes, and who challenges.
async function accepted({ participants = TWO, settings = {}, brief = {}, bet = {}, kind = 'use', by = ['ann', 'bob'], commit } = {}) {
  const key = `RE${String.fromCharCode(65 + (n % 26))}${n++}`;
  assert.equal((await s.director('POST', '/api/projects', { key, name: key, hands_off: true, checks: [{ name: 'test', command: 'true', required: true }], ...settings })).status, 201);
  await s.director('PATCH', `/api/projects/${key}/brief`, { ...BRIEF, ...brief });
  const ref = await finding(key, kind);
  assert.equal((await s.director('POST', `/api/projects/${key}/loop/start`, { mode: 'lead', participants, config: { look_turns: 0 } })).status, 200);
  return { key, ...(await chosen(key, [ref], bet, { by, commit })) };
}
async function chosen(key, refs, bet, { by = ['ann', 'bob'], commit } = {}) {
  const choose = await next(key, by[0]);
  assert.equal(choose.action, 'choose', JSON.stringify(choose).slice(0, 400));
  const { bets } = await answer(choose, by[0], { ranking: 'Trust first', how_much: 'One', bets: [words(refs, bet)], not_picked: ['Speed: nobody asked'], no_research: 'None is there' });
  const turn = await next(key, by[1]);
  assert.equal(turn.action, 'challenge', JSON.stringify(turn).slice(0, 400));
  await answer(turn, by[1], { verdict: 'accept', reason: 'It carries', questions: GOOD, starting_point: START }, commit && { commits: { code: commit } });
  return { ref: bets[0], epic: (await betOf(key, bets[0])).epic };
}
// The tries that failed so far were some time ago.
const later = (key) => sql("UPDATE lead_turns SET ended_at = ? WHERE project_id = ? AND status = 'failed'", ago(1), idOf(key));
// A finished task of a bet, submitted by `agent`, at a moment some days ago.
async function built(key, epic, agent = 'ann', { days = 0, handoff } = {}) {
  const task = (await post('/api/tasks', { project: key, title: `Part ${n++}`, epic, status: 'todo' }, agent)).body;
  assert.ok(task.key, JSON.stringify(task));
  await s.director('POST', `/api/tasks/${task.key}/move`, { status: 'done' });
  sql('UPDATE tasks SET handoff = ?, completed_at = ? WHERE project_id = ? AND number = ?', JSON.stringify({ submitted_by: agent, ...handoff }), ago(days), idOf(key), task.number);
  return task.key;
}
const RESULT = {
  before: START,
  after: { is: '9 of 10', how: 'npm run report', printed: '9 of 10 name it' },
  result: 'helped',
  why: 'Nearly every report names it now',
  what_else: 'I looked at the start and at the other pages: nothing',
  side_effects: [],
};
const NOT_ENOUGH = { ...RESULT, after: { is: '5 of 10', how: 'npm run report' }, result: 'not_enough', follow_up: 'Ask for it in the form' };
const NO_HELP = { ...RESULT, after: { is: '2 of 10', how: 'npm run report' }, result: 'no_help', why: 'Nobody fills it in' };

// ------------------------------------------------------------------- the check

test('another agent repeats the check that the bet was accepted with, and the result shows both numbers and what else changed', async () => {
  const { key, epic } = await accepted();
  const task = await built(key, epic);
  assert.equal((await next(key, 'ann')).action, 'wait', 'the agent that built it does not check it');
  assert.match((await leadOf(key)).now, /B-001: Users have it since .* It waits for bob to check/, 'the lead says what it waits for');
  assert.match((await betOf(key)).now, /Users have it since .* It waits for bob to check whether it helped\./);
  const turn = await next(key, 'bob');
  assert.equal(turn.action, 'check_result');
  assert.deepEqual([turn.bet.ref, turn.bet.starting_point.is, turn.bet.measure, turn.built], ['B-001', '2 of 10', 'Count the reports that name it', [task]]);
  assert.equal(turn.lead_turn.limits, 'run');
  assert.equal(turn.bet.challenge, undefined, 'what others thought of it stays out');
  assert.match((await betOf(key)).now, /bob is checking whether it helped/);

  const refused = async (change, why) => {
    const res = await send(turn, 'bob', { ...RESULT, ...change });
    assert.equal(res.status, 400, JSON.stringify(res.body));
    assert.match(res.body.error, why);
  };
  await refused({ what_else: '' }, /what_else: what else changed for users.*A result without it is not saved/);
  await refused({ result: 'great' }, /result must be one of helped, not_enough, no_help, cant_tell/);
  await refused({ after: { is: '2 of 10', how: 'x' } }, /before and after are the same/);
  await refused({ after: {} }, /after\.is/);
  await refused({ side_effects: [{ title: 'Slower', claim: 'It takes 9 s', quote: '9 s' }] }, /side_effects\[0\]: command or file says where you saw it/);
  await refused({ side_effects: [{ title: 'Slower', claim: 'It takes 9 s', command: 'npm start' }] }, /side_effects\[0\]\.quote/);
  assert.equal((await betOf(key)).state, 'built', 'nothing was saved');

  const out = await answer(turn, 'bob', { ...RESULT, side_effects: [{ title: 'The start is slower', claim: 'It takes 9 seconds instead of 2', affects: 'Everybody', command: 'npm start', quote: 'ready in 9012 ms' }] });
  assert.deepEqual([out.state, out.side_effects], ['helped', ['F-002']]);
  const bet = await betOf(key);
  const [result] = bet.results;
  assert.deepEqual([bet.state, result.before.is, result.after.is, result.by, result.built_part, result.way], ['helped', '2 of 10', '9 of 10', 'bob', undefined, 'measure']);
  const side = await get(`/api/projects/${key}/findings/F-002`);
  assert.deepEqual([side.state, side.kind, side.by], ['new', 'use', 'bob']);
  assert.match(side.claim, /Seen when B-001 was checked/);
  assert.match((await get(`/api/tasks/${epic}`)).comments.at(-1).body, /B-001:.*It helped\. Before: 2 of 10\. After: 9 of 10\./);
  assert.ok((await get(`/api/activity?project=${key}`)).some((a) => a.action === 'bet_helped'));
  assert.equal((await send(turn, 'bob', RESULT)).status, 409, 'one result');

  const html = leadHtml(await leadOf(key), { editing: null, draft: '', bets: { open: new Set(['B-001']), stopping: null, reason: '' }, participants: [], ago: String, fullDate: String, taskLink: (k) => k });
  for (const part of ['It helped', '2 of 10', '9 of 10', 'Results so far: 1 helped, 0 not enough', 'Side effects, as findings', 'Too few to conclude anything (1 of 5)']) assert.ok(html.includes(part), part);
});

test('a bet is checked only once users have it, and the days it names have passed', async () => {
  const { key, epic } = await accepted({ brief: { in_hands_when: 'delivered' }, bet: { check_after_days: 3 } });
  await built(key, epic);
  assert.notEqual((await next(key, 'bob')).action, 'check_result');
  assert.match((await betOf(key)).now, /Built, but users don't have it yet\. It waits for somebody to say that they do/);
  assert.match((await leadOf(key)).now, /B-001: Built, but users don't have it yet/);
  const html = leadHtml(await leadOf(key), { editing: null, draft: '', bets: { open: new Set(['B-001']), stopping: null, reason: '' }, participants: [], ago: String, fullDate: String, taskLink: (k) => k });
  assert.match(html, /Built, waiting for a result[\s\S]*Users have it now/);
  const said = await post(`/api/projects/${key}/bets/all/delivered`, {}, 'deploy');
  assert.deepEqual([said.status, said.body.delivered], [200, ['B-001']]);
  assert.match((await post(`/api/projects/${key}/bets/B-001/delivered`, {}, 'deploy')).body.error, /Users have B-001 already/);
  assert.deepEqual((await post(`/api/projects/${key}/bets/all/delivered`, {}, 'deploy')).body.delivered, [], 'nothing is left');
  assert.notEqual((await next(key, 'bob')).action, 'check_result', 'three days have to pass');
  assert.match((await betOf(key)).now, new RegExp(`Whether it helped is checked from ${ago(-3).slice(0, 10)} on`));
  sql('UPDATE bets SET in_hands = ? WHERE project_id = ?', JSON.stringify({ how: 'delivered', by: 'deploy', at: ago(3.1) }), idOf(key));
  assert.equal((await next(key, 'bob')).action, 'check_result');
});

test('users of a project that tags its versions have a bet once a tag contains all of it', async () => {
  const repo = tempRepo();
  const base = repo.commit({ 'a.js': '1' });
  const { key, epic } = await accepted({ brief: { in_hands_when: 'tagged' }, settings: { repo_path: repo.dir } });
  const one = repo.commit({ 'a.js': '2' });
  repo.git('tag', 'v1.1');
  const two = repo.commit({ 'a.js': '3' });
  await built(key, epic, 'ann', { handoff: { merged: { sha: one, base_sha: base } } });
  await built(key, epic, 'ann', { handoff: { merged: { sha: two, base_sha: one } } });
  const again = () => s.app.kanban.results.tagsLookedAt.clear();
  assert.notEqual((await next(key, 'bob')).action, 'check_result', 'v1.1 has only the first part');
  again();
  await next(key, 'bob');
  assert.match((await betOf(key)).now, /It waits for a tag that contains it/);
  const three = repo.commit({ 'b.js': '1' });
  repo.git('tag', '-a', 'v1.2', '-m', 'Second');
  repo.commit({ 'c.js': '1' });
  assert.notEqual((await next(key, 'bob')).action, 'check_result', 'it looks only now and then');
  again();
  const turn = await next(key, 'bob');
  assert.equal(turn.action, 'check_result');
  assert.deepEqual((await betOf(key)).in_hands.tag, 'v1.2');
  assert.deepEqual(turn.lead_turn.versions, [{ folder: 'before', commit: base }, { folder: 'after', commit: three, has: [one, two] }], 'users have the tag, not the branch');
  assert.ok(turn.instructions.includes(`after/ from ${three}, which must contain ${one}, ${two} (git merge-base --is-ancestor)`), 'an open session has to look itself');
  assert.deepEqual((await answerRead(repo.dir, { op: 'tagsWith', args: [one] })).map((t) => t.name), ['v1.1', 'v1.2'], 'a runner answers it too');
  await assert.rejects(answerRead(repo.dir, { op: 'tagsWith', args: ['--format=x'] }), /doesn't answer/);
  fs.rmSync(repo.dir, { recursive: true, force: true });
});

test('a tag has a bet whose rounds went to the main branch as clean commits once it contains those, and the check accepts it', async () => {
  const repo = tempRepo();
  const { kanban } = s.app;
  const base = repo.commit({ 'a.js': '1' });
  const { key, epic } = await accepted({ brief: { in_hands_when: 'tagged' }, settings: { repo_path: repo.dir } });
  const main = repo.git('rev-parse', '--abbrev-ref', 'HEAD');
  const tagged = (name, at) => (repo.git('tag', name, at), kanban.results.tagsLookedAt.clear());
  // As the runner does it: one commit on the main branch with the files of the lead's branch, which then takes that commit in.
  const goes = (number, head, mergedAs = (sha) => sha) => {
    const as = repo.git('commit-tree', `${head}^{tree}`, '-p', main, '-m', `Lead round ${number}`);
    repo.git('checkout', '-q', main);
    repo.git('merge', '-q', '--ff-only', as);
    sql("INSERT INTO rounds (project_id, number, state, head_sha, pushed_sha, merged_sha, upto, created_at, updated_at) VALUES (?, ?, 'merged', ?, ?, ?, '', '', '')", idOf(key), number, head, as, mergedAs(as));
    repo.git('checkout', '-q', 'lead');
    repo.git('merge', '-q', '-s', 'ours', '--no-edit', as);
    return as;
  };
  repo.git('checkout', '-q', '-b', 'lead');
  const one = repo.commit({ 'b.js': 'something private' });
  const two = repo.commit({ 'b.js': '2' });
  const first = goes(1, two);
  const three = repo.commit({ 'c.js': '3' });
  // A person merged this round and went on before the runner looked.
  const second = goes(2, three, () => repo.commit({ 'd.js': 'by hand' }));
  for (const [sha, before] of [[one, base], [two, one], [three, two]]) await built(key, epic, 'ann', { handoff: { merged: { sha, base_sha: before } } });

  tagged('v1.0', base);
  assert.notEqual((await next(key, 'bob')).action, 'check_result', 'a tag from before the rounds');
  tagged('v1.1', first);
  assert.notEqual((await next(key, 'bob')).action, 'check_result', 'v1.1 has only the first round');
  assert.match((await betOf(key)).now, /It waits for a tag that contains it/);
  tagged('v1.2', second);
  tagged('v1.3', main);
  for (const sha of [one, two, three]) assert.ok(!repo.git('rev-list', main).includes(sha), 'the main branch has none of their commits');
  const turn = await next(key, 'bob');
  assert.equal(turn.action, 'check_result');
  const hands = (await betOf(key)).in_hands;
  assert.deepEqual([hands.how, hands.tag, hands.commit, hands.as], ['tagged', 'v1.2', second, { [one]: first, [two]: first, [three]: second }]);
  const { versions } = turn.lead_turn;
  assert.deepEqual(versions, [{ folder: 'before', commit: base }, { folder: 'after', commit: second, has: [first, second] }]);
  assert.ok(turn.instructions.includes(`which must contain ${first}, ${second} (git merge-base --is-ancestor)`));
  const files = (its) => withFolder({ lead_turn: { ...turn.lead_turn, versions: its } }, { repo: repo.dir, base: main, spec: { limits: {} } }, (dir) => ['before', 'after'].map((v) => fs.readdirSync(path.join(dir, v)).filter((f) => f !== '.git').sort()));
  assert.deepEqual(await files(versions), [['a.js'], ['a.js', 'b.js', 'c.js']]);
  await assert.rejects(files([versions[0], { ...versions[1], has: [one] }]), /which was built for this, isn't in it/, 'asked for the commit of the task, it would have refused this version');

  const runner = new Proxy({}, { get: (_, op) => (...args) => answerRead(repo.dir, { op, args }) });
  assert.equal((await kanban.results.tagWith(runner, [one, two, three], kanban.rounds.stands(idOf(key)))).name, 'v1.2', 'a runner can answer all of it');
  assert.equal(await kanban.results.tagWith(runner, [one, two, three]), null, 'only the rounds say so');
  fs.rmSync(repo.dir, { recursive: true, force: true });
});

test('a bet that never reaches users, or that nobody manages to check, ends without a result', async () => {
  const never = await accepted({ brief: { in_hands_when: 'delivered' } });
  await built(never.key, never.epic);
  await next(never.key, 'ann');
  sql('UPDATE bets SET built_at = ? WHERE project_id = ?', ago(91), idOf(never.key));
  await next(never.key, 'ann');
  const gone = await betOf(never.key);
  assert.deepEqual([gone.state, gone.results[0].way], ['cant_tell', 'none']);
  assert.match(gone.now, /never reached users: 90 days/);

  const { key, epic } = await accepted();
  await built(key, epic);
  for (let i = 0; i < 3; i++) {
    const turn = await next(key, 'bob');
    assert.equal(turn.action, 'check_result');
    await post(`/api/lead/turns/${turn.lead_turn.id}/answer`, { failed: 'The version is not here' }, 'bob');
    if (i === 2) break;
    // What was missing may be there in a while, so the next try waits: ten minutes, then an hour.
    assert.equal((await next(key, 'bob')).action, 'wait');
    assert.match((await betOf(key)).now, /It could not be checked: The version is not here\. The next try is at about \d{4}-/);
    const minutes = [10, 60][i];
    const was = (ms) => sql("UPDATE lead_turns SET ended_at = ? WHERE id = ?", new Date(Date.now() - ms).toISOString(), turn.lead_turn.id);
    was((minutes - 1) * 60_000);
    assert.equal((await next(key, 'bob')).action, 'wait');
    was((minutes + 1) * 60_000);
  }
  await next(key, 'bob');
  assert.match((await betOf(key)).now, /Nobody managed to check it\. The last try: The version is not here/);
});

// ------------------------------------------------------------------- who checks

test('the check goes to an agent that built no part of the bet, and is not taken by one that did', async () => {
  const { key, epic } = await accepted({ participants: THREE });
  await built(key, epic, 'ann');
  await built(key, epic, 'bob');
  assert.equal((await next(key, 'cat')).action, 'check_result');
  const { key: other, epic: its } = await accepted({ participants: THREE });
  await next(other, 'cat');
  await built(other, its, 'ann');
  await built(other, its, 'bob');
  for (const agent of ['ann', 'bob']) assert.notEqual((await next(other, agent)).action, 'check_result', agent);
  assert.match((await betOf(other)).now, /waits for cat to check/);
});

test('when everybody built part of it, or the free one has not been here for a day, the one that built least checks, and it is marked and counted apart', async () => {
  const { key, epic } = await accepted({ participants: THREE });
  await next(key, 'cat');
  await built(key, epic, 'ann');
  await built(key, epic, 'ann');
  await built(key, epic, 'bob');
  assert.notEqual((await next(key, 'bob')).action, 'check_result', 'cat is free');
  const seen = JSON.parse(s.app.kanban.loopRow(idOf(key)).seen);
  sql('UPDATE project_loops SET seen = ? WHERE project_id = ?', JSON.stringify({ ...seen, cat: ago(1.1) }), idOf(key));
  assert.notEqual((await next(key, 'ann')).action, 'check_result', 'ann built more than bob');
  const turn = await next(key, 'bob');
  assert.equal(turn.action, 'check_result');
  await answer(turn, 'bob', RESULT);
  const { results, now } = await betOf(key);
  assert.equal(results[0].built_part, 1);
  assert.match(now, /bob checked it, who built part of it/);
  const [track] = (await leadOf(key)).bets.results_by_evidence;
  assert.deepEqual([track.results, track.helped, track.checked_by_builder.results, track.checked_by_builder.helped], [0, 0, 1, 1]);
});

test('a bet is offered last to an agent that built nothing of it, but nobody sits idle for that', async () => {
  const { key, epic } = await accepted({ participants: BOTH });
  const task = async (extra) => (await post('/api/tasks', { project: key, title: `Part ${n++}`, status: 'todo', ...extra }, 'ann')).body.key;
  await built(key, epic, 'ann');
  const part = await task({ epic, priority: 'urgent' });
  const other = await task({ priority: 'low' });
  assert.equal((await next(key, 'bob')).task.key, other, 'something else first');
  await post(`/api/tasks/${other}/release`, { checkpoint: 'x' }, 'bob');
  assert.equal((await next(key, 'ann')).task.key, part, 'ann has built some of it already');
  await post(`/api/tasks/${part}/release`, { checkpoint: 'x' }, 'ann');
  await s.director('POST', `/api/tasks/${other}/move`, { status: 'done' });
  assert.equal((await next(key, 'bob')).task.key, part, 'with nothing else, bob builds it');
});

// ------------------------------------------------------------------- what follows

test('not enough gets one follow-up of at most three tasks, and the second result is final', async () => {
  const { key, epic } = await accepted();
  const before = await built(key, epic);
  const first = await next(key, 'bob');
  assert.match((await send(first, 'bob', { ...NOT_ENOUGH, follow_up: '' })).body.error, /follow_up: what one small follow-up should change/);
  assert.equal((await answer(first, 'bob', NOT_ENOUGH)).state, 'accepted');
  const open = await betOf(key);
  assert.deepEqual([open.stage, open.tasks.total, (await get(`/api/tasks/${epic}`)).status], ['follow_up', 0, 'in_progress']);
  const plan = await next(key, 'ann');
  assert.deepEqual([plan.action, plan.why, plan.most_tasks], ['plan', 'bet', 3]);
  assert.match(plan.instructions, /helps, but not enough.*one follow-up in at most 3 tasks/);
  assert.match(buildTextPrompt(plan, { project: key, agent: 'ann' }), /At most 3, about what follow_up in its last result says[\s\S]*/);
  for (let i = 0; i < 3; i++) await built(key, epic);
  assert.match((await post('/api/tasks', { project: key, title: 'A fourth', epic, status: 'todo' }, 'ann')).body.error, /3 tasks that a follow-up may take/);
  // What was built before the result isn't a way in either, not even through the backlog.
  for (const status of ['backlog', 'todo']) {
    const back = await s.call('PATCH', `/api/tasks/${before}`, { status }, 'ann');
    assert.deepEqual([back.status, /3 tasks that a follow-up may take/.test(back.body.error), (await get(`/api/tasks/${before}`)).status], [409, true, 'done'], status);
  }
  await next(key, 'ann');
  const second = await next(key, 'bob');
  assert.deepEqual([second.action, second.bet.results.length], ['check_result', 1]);
  assert.equal((await answer(second, 'bob', NOT_ENOUGH)).state, 'not_enough', 'there is no second follow-up');
  const done = await betOf(key);
  assert.deepEqual([done.results.map((r) => r.stage), done.undo, (await get(`/api/tasks/${epic}`)).status], [[null, 'follow_up'], undefined, 'done']);
});

test('a follow-up that nobody builds leaves the bet as it was found', async () => {
  const { key, epic } = await accepted();
  await built(key, epic);
  await answer(await next(key, 'bob'), 'bob', NOT_ENOUGH);
  for (let i = 0; i < 3; i++) await next(key, 'ann');
  const bet = await betOf(key);
  assert.equal(bet.state, 'not_enough');
  assert.match(bet.now, /Its follow-up was never built: 2 planning turns made no task/);
  assert.equal((await get(`/api/tasks/${epic}`)).title.startsWith('Stopped'), false);
});

test('what did not help is taken back by a normal task, not by a change to the base branch', async () => {
  const repo = tempRepo();
  const base = repo.commit({ 'a.js': '1' });
  const { key, epic } = await accepted({ settings: { repo_path: repo.dir } });
  const sha = repo.commit({ 'a.js': '2' });
  const part = await built(key, epic, 'ann', { handoff: { merged: { sha, base_sha: base } } });
  const out = await answer(await next(key, 'bob'), 'bob', NO_HELP);
  assert.equal(out.state, 'no_help');
  const { undo } = await betOf(key);
  const task = await get(`/api/tasks/${undo.key}`);
  assert.deepEqual([task.status, task.type, task.epic, task.criteria.length], ['todo', 'chore', null, 2]);
  assert.match(task.description, new RegExp(`Nobody fills it in[\\s\\S]*${part} \\(${sha.slice(0, 10)}\\)`));
  assert.equal(repo.git('rev-parse', 'main'), sha, 'the board changed nothing');
  const turn = await next(key, 'ann');
  assert.deepEqual([turn.action, turn.task.key], ['implement', undo.key]);
  assert.ok((await post(`/api/tasks/${undo.key}/move`, { status: 'done' }, 'ann')).status >= 400, 'it takes a review like any other');
  fs.rmSync(repo.dir, { recursive: true, force: true });
});

// The day is over, and its update goes out.
const midnight = () => s.app.kanban.updates.tick(Date.now() + 24 * 3_600_000);

test('a big bet goes on to its rest once its smallest version helped, and only the rest is taken back if that did not', async () => {
  const { key, epic } = await accepted({ bet: { big: true, smallest: 'One line' } });
  const small = await built(key, epic);
  assert.equal((await answer(await next(key, 'bob'), 'bob', RESULT)).state, 'accepted');
  // Nobody has been told of it yet. Until then the lead does other things.
  const other = await next(key, 'ann');
  assert.ok(other.action !== 'plan' && !other.bet, JSON.stringify(other).slice(0, 200));
  assert.match((await betOf(key)).now, /The rest is planned once a daily update has named it, after midnight, so that you can object first/);
  const early = await post('/api/tasks', { project: key, title: 'Early', epic, status: 'todo' }, 'ann');
  assert.equal(early.status, 409);
  assert.match(early.body.error, /once a daily update has named it/);
  midnight();
  const plan = await next(key, 'ann');
  assert.deepEqual([plan.why, plan.bet.stage, plan.most_tasks], ['bet', 'rest', undefined]);
  assert.match(plan.instructions, /smallest version is built and has helped.*Plan the rest now/);
  const rest = [];
  for (let i = 0; i < 4; i++) rest.push(await built(key, epic));
  await next(key, 'ann');
  const turn = await next(key, 'bob');
  assert.deepEqual(turn.built, rest, 'the check is about the rest');
  await answer(turn, 'bob', { ...NO_HELP, before: undefined, after: { is: '9 of 10', how: 'npm run report' } });
  const bet = await betOf(key);
  assert.equal(bet.state, 'no_help');
  assert.match(bet.now, /Its smallest version helped and stays/);
  const undo = await get(`/api/tasks/${bet.undo.key}`);
  assert.ok(rest.every((k) => undo.description.includes(k)) && !undo.description.includes(`- ${small}`));
  assert.match(undo.title, /Take back the rest of B-001/);
});

// A big bet whose smallest version went from 2 to 9 of 10, and whose rest is being built: {key, epic}. commits: what the worker had then. delivered: how
// many days ago users got it.
async function resting({ commits, delivered, ...options } = {}) {
  const { key, epic } = await accepted({ ...options, bet: { big: true, smallest: 'One line', ...options.bet } });
  await built(key, epic);
  if (delivered) await hand(key, delivered);
  await answer(await next(key, 'bob'), 'bob', RESULT, commits && { commits });
  midnight();
  assert.equal((await next(key, 'ann')).bet?.stage, 'rest');
  return { key, epic };
}
async function hand(key, days) {
  await next(key, 'ann');
  sql('UPDATE bets SET in_hands = ? WHERE project_id = ?', JSON.stringify({ how: 'delivered', by: 'x', at: ago(days) }), idOf(key));
}
const sha = (letter) => letter.repeat(40);
const merged = (from, to) => ({ merged: { sha: sha(to), base_sha: sha(from) } });
const checkOf = async (key) => (await next(key, 'ann'), next(key, 'bob'));
const beforeOf = (turn) => turn.lead_turn.versions.find((v) => v.folder === 'before')?.commit;

test('the rest of a big bet is compared with its smallest version, and never gets the credit for that', async () => {
  const cases = [
    ['no merge queue: the version that was checked then', { commits: { before: sha('a'), after: sha('b') } }, [{ commit: sha('c') }], sha('b')],
    ['the first task changed no code', { commits: { after: sha('b') } }, [{}, merged('c', 'd')], sha('c')],
    ['the first that did does not say what was there before, and the next one has it in it', { commits: { after: sha('b') } }, [{ commit: sha('c') }, merged('c', 'd')], sha('b')],
    ['nobody knows a version', { commit: sha('a') }, [{}], undefined],
  ];
  for (const [what, options, parts, wanted] of cases) {
    const { key, epic } = await resting(options);
    for (const handoff of parts) await built(key, epic, 'ann', { handoff });
    const turn = await checkOf(key);
    assert.equal(beforeOf(turn), wanted, what);
    assert.deepEqual(turn.bet.starting_point, { is: '9 of 10', how: 'npm run report', from: 'when its smallest version was checked' }, what);
    const said = { ...RESULT, before: wanted && RESULT.after };
    assert.match((await send(turn, 'bob', said)).body.error, /before and after are the same \("9 of 10"\)/, what);
    if (!wanted) assert.match((await send(turn, 'bob', RESULT)).body.error, /before: nobody can measure that again.*"9 of 10"/, 'not what it was before the smallest version');
    const { state } = await answer(turn, 'bob', { ...said, result: 'not_enough', after: { is: '9.5 of 10', how: 'x' }, follow_up: 'More' });
    // Its follow-up is judged with it, so from the same start.
    assert.equal(state, 'accepted', what);
    await built(key, epic, 'ann', { handoff: { commit: sha('e') } });
    const last = await checkOf(key);
    assert.equal(last.bet.starting_point.is, '9 of 10', what);
    assert.equal((await answer(last, 'bob', { ...RESULT, before: wanted && RESULT.after, after: { is: '10 of 10', how: 'x' } })).state, 'helped', 'there is no second rest');
    assert.equal((await betOf(key)).results.at(-1).before.is, '9 of 10', what);
  }
});

test('in the history, the time before the rest of a big bet is the time with its smallest version', async () => {
  const { key, epic } = await resting({ brief: { in_hands_when: 'delivered' }, bet: { measured_in: 'history', check_after_days: 1 }, delivered: 5 });
  await built(key, epic);
  await hand(key, 2);
  const { periods } = await next(key, 'bob');
  assert.equal(Math.round((Date.now() - Date.parse(periods.before.from)) / DAY), 5, 'and not thirty days');
});

test('what was built before a result stays that, also when the clock was put back a little in between', async () => {
  const { key, epic } = await accepted({ bet: { big: true, smallest: 'One line' } });
  const small = await built(key, epic, 'ann', { days: -2 / 86_400 });
  assert.equal((await answer(await next(key, 'bob'), 'bob', RESULT)).state, 'accepted');
  midnight();
  const plan = await next(key, 'ann');
  assert.deepEqual([plan.why, plan.bet?.stage], ['bet', 'rest']);
  const rest = await built(key, epic, 'ann', { days: -4 / 86_400 });
  await next(key, 'ann');
  assert.deepEqual((await next(key, 'bob')).built, [rest], `without ${small}`);
});

test('the rest of a big bet is never planned when nobody can tell, or when it did not help', async () => {
  for (const [said, state] of [[{ ...RESULT, result: 'cant_tell', why: 'The script is gone', after: {} }, 'cant_tell'], [NO_HELP, 'no_help']]) {
    const { key, epic } = await accepted({ bet: { big: true, smallest: 'One line' } });
    await built(key, epic);
    assert.equal((await answer(await next(key, 'bob'), 'bob', said)).state, state);
    assert.match((await post('/api/tasks', { project: key, title: 'More', epic, status: 'todo' }, 'ann')).body.error, new RegExp(`is over \\(${state}\\)`));
  }
});

test('a number from before that nobody can measure again stands as the board has it', async () => {
  const { key, epic } = await accepted();
  await built(key, epic);
  const turn = await next(key, 'bob');
  assert.deepEqual([beforeOf(turn), Object.keys(turn.answer_format)[0]], [undefined, 'after'], 'it is not asked for');
  assert.match(turn.guidance, /leave "before" out/);
  const res = await send(turn, 'bob', { ...RESULT, before: { is: '0 of 10', how: 'from memory' }, after: { is: '2 of 10', how: 'npm run report' } });
  assert.match(res.body.error, /before: nobody can measure that again, so what was found then stands: "2 of 10"/);
  assert.match((await send(turn, 'bob', { ...RESULT, before: undefined, after: { is: '2 of 10', how: 'npm run report' } })).body.error, /before and after are the same/);
  await answer(turn, 'bob', { ...RESULT, before: { is: '2 of 10', how: 'as it says' } });
  assert.deepEqual((await betOf(key)).results[0].before, { is: '2 of 10', how: 'npm run report', at_the_start: true });
  const html = leadHtml(await leadOf(key), { editing: null, draft: '', bets: { open: new Set(['B-001']), stopping: null, reason: '' }, participants: [], ago: String, fullDate: String, taskLink: (k) => k });
  assert.match(html, /<dt>Before, not measured again<\/dt><dd>2 of 10/);
  assert.match(html, /Only the version with it was measured\. What it was before had been written down\./);
});

test('whoever handed in a round of a task has built part of it, also when somebody else took it over', async () => {
  const { key, epic } = await accepted({ participants: THREE });
  const task = await built(key, epic, 'cat');
  sql("INSERT INTO activity (project_id, task_id, task_key, actor, action, detail, created_at) VALUES (?, (SELECT id FROM tasks WHERE project_id = ? AND number = ?), ?, 'bob', 'submitted', '{}', ?)", idOf(key), idOf(key), Number(task.split('-')[1]), task, ago(1));
  assert.equal((await next(key, 'bob')).lead_turn, undefined);
  assert.equal((await next(key, 'cat')).lead_turn, undefined);
  // Only ann is free of it. After a day without her, one of the others does it, and says so.
  sql('UPDATE project_loops SET seen = ? WHERE project_id = ?', JSON.stringify({ ann: ago(2), bob: ago(0), cat: ago(0) }), idOf(key));
  await answer(await next(key, 'bob'), 'bob', { ...RESULT, before: undefined });
  const [result] = (await betOf(key)).results;
  assert.deepEqual([result.by, result.built_part], ['bob', 1]);
});

test('the version before a pull request is the base branch when it was pushed, and the first to land comes first', async () => {
  const pull = (from, to, days, handoff) => ({ ...handoff, pull_request: { number: 1, base_sha: from && sha(from), at: ago(days + 1) }, merged: { via: 'pull_request', sha: sha(to), at: ago(days) } });
  // The board heard of both at once. The one with the higher number was merged first.
  const both = await accepted({ commit: sha('a') });
  sql('UPDATE bets SET accepted_at = ? WHERE project_id = ?', ago(9), idOf(both.key));
  const other = await built(both.key, null, 'ann', { days: 2.5 });
  const late = await built(both.key, both.epic, 'ann', { handoff: pull('d', 'e', 1) });
  const early = await built(both.key, both.epic, 'ann', { handoff: pull('b', 'c', 2) });
  const turn = await checkOf(both.key);
  assert.deepEqual([beforeOf(turn), turn.built], [sha('b'), [early, late]]);
  assert.deepEqual(turn.also_changed?.map((t) => t.split(':')[0]), [other], 'it landed after the push, so only one of the two versions has it');
  // Pushed by an older version of the board, which did not write it down. What is under the merged commit can have half of the work.
  const old = await accepted({ commit: sha('a') });
  await built(old.key, old.epic, 'ann', { handoff: pull(null, 'c', 1) });
  assert.equal(beforeOf(await checkOf(old.key)), sha('a'));
  // On the base branch already when the runner came: nobody knows since when.
  const there = await accepted({ commit: sha('a') });
  await built(there.key, there.epic, 'ann', { handoff: merged('c', 'c') });
  assert.equal(beforeOf(await checkOf(there.key)), sha('a'));
});

test('a pull request that was rebased is compared with the version before all of it', async () => {
  const repo = tempRepo();
  const old = repo.commit({ 'app.js': 'old' });
  const base = repo.commit({ 'other.js': '1' });
  const { key, epic } = await accepted({ settings: { repo_path: repo.dir }, commit: old });
  repo.commit({ 'app.js': 'new' });
  const last = repo.commit({ 'README.md': 'It is new' });
  await built(key, epic, 'ann', { handoff: { pull_request: { number: 1, base_sha: base, at: ago(0) }, merged: { via: 'pull_request', sha: last, at: ago(0) } } });
  const bob = fake('bob', "const at = (v) => ({ is: fs.readFileSync(v + '/app.js', 'utf8'), how: 'cat' }); say({ before: at('before'), after: at('after'), result: 'helped', why: 'x', what_else: 'Nothing', side_effects: [] });");
  const log = await work(key, bob, repo);
  const { state, results } = await betOf(key);
  assert.deepEqual([state, results[0]?.before.is, results[0]?.before.commit, results[0]?.after.is], ['helped', 'old', base, 'new'], log);
  repo.remove();
});

// ------------------------------------------------------------------- a trial

const TRIAL = { measured_in: 'trial', measure: 'Find out what the last task left untested' };
const tried = (better, much = 'clearly', extra = {}) => ({
  versions: [{ version: 1, went: 'Found it on the first page' }, { version: 2, went: 'Searched for five minutes' }],
  better,
  how_much: much,
  why: 'In version 1 it is on the first page, in version 2 it is nowhere. Version 1 also says why',
  what_else: 'I tried the start and a wrong name: version 2 starts faster',
  side_effects: [],
  ...extra,
});

test('a trial does not say which version is newer or what changed, and only the board turns the answer into a result', async () => {
  for (const [better, much, state] of [['newer', 'clearly', 'helped'], ['newer', 'slightly', 'accepted'], ['older', 'clearly', 'no_help'], ['same', '', 'no_help'], ['cant_tell', '', 'cant_tell']]) {
    const { key, epic } = await accepted({ bet: TRIAL, commit: 'a'.repeat(40) });
    await built(key, epic, 'ann', { handoff: { merged: { sha: 'c'.repeat(40), base_sha: 'b'.repeat(40) } } });
    const turn = await next(key, 'bob', { isolated: true });
    assert.equal(turn.action, 'trial');
    const prompt = buildTextPrompt(turn, { project: key, agent: 'bob', dir: '/tmp/x' });
    for (const secret of ['B-001', 'b'.repeat(8), 'c'.repeat(8), 'says what was not tested', '9 of 10', '2 of 10', epic]) assert.ok(!prompt.includes(secret), secret);
    assert.match(prompt, /What the user wants to do\nFind out what the last task left untested/);
    assert.match(prompt, /version-1\/: one of the two versions; version-2\/: one of the two versions/);
    assert.deepEqual([...turn.lead_turn.versions.map((v) => v.commit)].map(String).sort(), ['b'.repeat(40), 'null']);
    const newer = turn.lead_turn.versions.findIndex((v) => v.commit === null) + 1;
    const said = { newer: String(newer), older: `version ${3 - newer}` }[better] ?? better;
    assert.match((await send(turn, 'bob', tried('the first'))).body.error, /better must be 1, 2, same or cant_tell/);
    assert.match((await send(turn, 'bob', { ...tried(said, much), what_else: null })).body.error, /what_else/);
    const old = 3 - newer;
    const effect = (version, for_users, title) => ({ version, for_users, title, claim: `Version ${version} takes 9 s, the version ${3 - version} takes 2 s`, affects: `Users of version ${version}`, command: 'npm start', quote: 'version 1: 9 s' });
    assert.match((await send(turn, 'bob', tried(said, much, { side_effects: [{ ...effect(1), for_users: 'nice' }] }))).body.error, /side_effects\[0\]\.for_users: better or worse/);
    const out = await answer(turn, 'bob', tried(said, much, { side_effects: [effect(newer, 'worse', `Version ${newer}'s start is slower`), effect(old, 'better', `Dates are only in version-${old}/list.js`), effect(old, 'worse', `version ${old} forgets the name`)] }));
    assert.equal(out.state, state);
    const [result] = (await betOf(key)).results;
    assert.deepEqual([result.way, result.blind, result.worse], ['trial', true, better === 'older' ? true : undefined]);
    assert.equal(result.after.is, tried(said).versions[newer - 1].went);
    assert.equal(result.why, newer === 1 ? 'In the new version it is on the first page, in the old version it is nowhere. The new version also says why' : 'In the old version it is on the first page, in the new version it is nowhere. The old version also says why');
    assert.deepEqual([result.side_effects, result.gone], [['F-002', 'F-003'], ['The old version forgets the name']], 'what was only wrong before is no finding');
    const [slow, lost] = [await get(`/api/projects/${key}/findings/F-002`), await get(`/api/projects/${key}/findings/F-003`)];
    assert.equal(slow.title, "The new version's start is slower");
    assert.equal(slow.claim, 'The new version takes 9 s, the old version takes 2 s\n\nSeen when B-001 was checked.');
    assert.deepEqual([slow.affects, slow.sightings[0].quote], ['Users of the new version', 'version 1: 9 s'], 'a quote stays as it was');
    assert.equal(lost.title, "Dates are only in the old version's list.js");
    assert.match(lost.claim, /in the old version\. The new one is worse there\.$/);
  }
});

test('a blind trial stays with the worker that has it, and never goes to an open session of the same name', async () => {
  const { key, epic } = await accepted({ bet: TRIAL, commit: 'a'.repeat(40) });
  await built(key, epic, 'ann', { handoff: { merged: { sha: 'c'.repeat(40), base_sha: 'b'.repeat(40) } } });
  const turn = await next(key, 'bob', { isolated: true });
  assert.equal(turn.action, 'trial');
  assert.equal((await next(key, 'bob')).lead_turn, undefined);
  assert.equal((await next(key, 'bob', { isolated: true })).lead_turn.id, turn.lead_turn.id);
});

test('a trial counts as a trial, and one that cannot be blind says so', async () => {
  const { key, epic } = await accepted({ bet: TRIAL });
  await built(key, epic);
  const turn = await next(key, 'bob', { isolated: true });
  assert.equal(turn.action, 'check_result', 'without the version before there is nothing to compare it with blindly');
  assert.match(turn.guidance, /The version without it is not there, so compare with "starting_point".*a task of a user/);
  await answer(turn, 'bob', { ...RESULT, before: undefined });
  const bet = await betOf(key);
  assert.deepEqual([bet.results[0].way, bet.results[0].blind, bet.results[0].before.at_the_start], ['trial', undefined, true]);
  const lead = await leadOf(key);
  assert.equal(lead.bets.results_by_evidence[0].trials, 1);
  const html = leadHtml(lead, { editing: null, draft: '', bets: { open: new Set(['B-001']), stopping: null, reason: '' }, participants: [], ago: String, fullDate: String, taskLink: (k) => k });
  assert.match(html, /A trial by an agent, not real use/);
});

// ------------------------------------------------------------------- what the agent gets in its folder

const FENCE = '```';
// A CLI that does what `body` says and answers with say({…}).
function fake(name, body) {
  const file = path.join(tmp, `${name}-${n++}.mjs`);
  const config = path.join(tmp, `agents-${n++}.json`);
  fs.writeFileSync(file, `import fs from 'node:fs';\nimport { execFileSync } from 'node:child_process';\nconst prompt = process.argv[2];\nconst say = (x) => console.log('${FENCE}json\\n' + JSON.stringify(x) + '\\n${FENCE}');\n${body}\n`);
  fs.writeFileSync(config, JSON.stringify({ [name]: { bin: process.execPath, headless: [file, '{prompt}'], limits: { read: [file, '{prompt}'], run: [file, '{prompt}'] } } }));
  return loadAgents({ file: config })[name];
}
async function work(key, spec, repo) {
  const log = [];
  await createWorker({ ...parseBridgeArgs([key, '--poll', '1', '--turn-timeout', '0.5'], {}), url: s.base, apiKey: '', waitSeconds: 0, once: true, repo: repo.dir }, spec, { log: (m) => log.push(m), sleep: async () => {} }).work();
  return log.join('\n');
}

test('the checker has both versions in its folder, each set up, and the board learns which commits they were', async () => {
  const repo = tempRepo();
  const base = repo.commit({ 'report.js': 'console.log("2 of 10")' });
  const { key, epic } = await accepted({ settings: { repo_path: repo.dir, setup_command: 'echo ready > installed' }, commit: base });
  const sha = repo.commit({ 'report.js': 'console.log("9 of 10")' });
  await built(key, epic, 'ann', { handoff: { merged: { sha, base_sha: base } } });
  const other = (await post('/api/tasks', { project: key, title: 'Something else' }, 'ann')).body.key;
  await s.director('POST', `/api/tasks/${other}/move`, { status: 'done' });
  const last = repo.commit({ 'other.js': '1' });
  const bob = fake(
    'bob',
    `const run = (dir) => ({ is: execFileSync('node', [dir + '/report.js'], { encoding: 'utf8' }).trim() + (fs.existsSync(dir + '/installed') ? ', set up' : ''), how: 'node report.js' });
    say({ before: run('before'), after: run('after'), result: 'helped', why: prompt.includes('Finished in between, and not part of it') && prompt.includes('Something else') ? 'It is told what else changed' : 'no', what_else: fs.readdirSync('.').sort().join(' '), side_effects: [] });`,
  );
  const log = await work(key, bob, repo);
  const bet = await betOf(key);
  assert.equal(bet.state, 'helped', `${log}\n${bet.now}`);
  const [result] = bet.results;
  assert.deepEqual([result.before.is, result.after.is, result.what_else, result.why], ['2 of 10, set up', '9 of 10, set up', 'after before', 'It is told what else changed']);
  assert.deepEqual([result.before.commit, result.after.commit], [base, last]);
  fs.rmSync(repo.dir, { recursive: true, force: true });
});

test('the two versions of a trial have no git history that would tell which is newer', async () => {
  const repo = tempRepo();
  const base = repo.commit({ 'app.js': 'old' });
  const { key, epic } = await accepted({ settings: { repo_path: repo.dir }, bet: TRIAL, commit: base });
  // Without a merge queue there is only the commit that the starting point was measured on.
  repo.commit({ 'app.js': 'new' });
  await built(key, epic);
  const bob = fake(
    'bob',
    `const at = (v) => fs.readFileSync('version-' + v + '/app.js', 'utf8');
    const better = at(1) === 'new' ? 1 : 2;
    say({ versions: [1, 2].map((version) => ({ version, went: at(version) + ' ' + fs.readdirSync('version-' + version).join(' ') })), better, how_much: 'clearly', why: 'It shows more', what_else: 'Nothing', side_effects: [] });`,
  );
  const log = await work(key, bob, repo);
  const bet = await betOf(key);
  assert.equal(bet.state, 'helped', `${log}\n${bet.now}`);
  assert.deepEqual([bet.results[0].before.is, bet.results[0].after.is], ['old app.js', 'new app.js']);
  assert.equal(bet.results[0].before.commit, base);
  fs.rmSync(repo.dir, { recursive: true, force: true });
});

test('a version that is not in this checkout fails the turn and says so', async () => {
  const repo = tempRepo();
  repo.commit({ 'app.js': 'x' });
  const { key, epic } = await accepted({ settings: { repo_path: repo.dir } });
  await built(key, epic, 'ann', { handoff: { merged: { sha: 'd'.repeat(40), base_sha: 'e'.repeat(40) } } });
  await work(key, fake('bob', 'say({});'), repo);
  const { turns } = await leadOf(key);
  assert.deepEqual([turns[0].kind, turns[0].status], ['check_result', 'failed']);
  assert.match(turns[0].note, /eeee.* isn't in .*Another machine merged it: fetch it there/);
  fs.rmSync(repo.dir, { recursive: true, force: true });
});

test('a checkout that lacks what was built is never judged as the new version', async () => {
  for (const bet of [{}, TRIAL]) {
    const repo = tempRepo();
    const base = repo.commit({ 'app.js': 'old' });
    const { key, epic } = await accepted({ settings: { repo_path: repo.dir }, bet, commit: base });
    // Another machine merged it, and this one hasn't fetched that.
    await built(key, epic, 'ann', { handoff: { merged: { sha: sha('d'), base_sha: base } } });
    const asked = path.join(tmp, `asked-${n++}`);
    const bob = fake('bob', `fs.writeFileSync(${JSON.stringify(asked)}, ''); say({});`);
    for (let i = 0; i < 3; i++) {
      await work(key, bob, repo);
      assert.match((await leadOf(key)).turns[0].note, new RegExp(`main in .* is at ${base.slice(0, 10)}, and dddddddddd, which was built for this, isn't in it.*fetch it there`));
      later(key);
    }
    assert.equal(fs.existsSync(asked), false, 'no agent was asked');
    await next(key, 'ann');
    const { state, undo, now } = await betOf(key);
    assert.deepEqual([state, undo], ['cant_tell', undefined]);
    assert.match(now, /Nobody managed to check it\. The last try: main in .* fetch it there/);
    repo.remove();
  }
});

test('work that was squashed is in the new version, work on a branch that nobody merged is not', async () => {
  const bob = () => fake('bob', "say({ before: { is: fs.readFileSync('before/app.js', 'utf8'), how: 'cat' }, after: { is: fs.readFileSync('after/app.js', 'utf8'), how: 'cat' }, result: 'helped', why: 'x', what_else: 'Nothing', side_effects: [] });");
  for (const squashed of [true, false]) {
    const repo = tempRepo();
    const base = repo.commit({ 'app.js': 'old' });
    const { key, epic } = await accepted({ settings: { repo_path: repo.dir }, commit: base });
    repo.git('checkout', '-q', '-b', 'work');
    repo.commit({ 'app.js': 'half' });
    const work_ = repo.commit({ 'app.js': 'new' });
    repo.git('checkout', '-q', 'main');
    if (squashed) repo.commit({ 'app.js': 'new' });
    const last = repo.commit({ 'other.js': '1' });
    await built(key, epic, 'ann', { handoff: { commit: work_ } });
    const log = await work(key, bob(), repo);
    const { state, results } = await betOf(key);
    if (squashed) assert.deepEqual([state, results[0].before.is, results[0].after.is, results[0].after.commit], ['helped', 'old', 'new', last], log);
    else assert.match((await leadOf(key)).turns[0].note, /isn't in it\..*If nobody did, merge it first/);
    repo.remove();
  }
});

test('a version is never compared with itself', async () => {
  const repo = tempRepo();
  const base = repo.commit({ 'app.js': 'x' });
  const { key, epic } = await accepted({ settings: { repo_path: repo.dir }, commit: base });
  await built(key, epic); // It names no commit, so the board can't know that nothing was merged.
  await work(key, fake('bob', 'say({});'), repo);
  assert.match((await leadOf(key)).turns[0].note, /are the same commit, .* so there is nothing to compare/);
  repo.remove();
});

test('which of the two is newer changes from trial to trial, and a trial does not hear why the last one failed', async () => {
  const { key, epic } = await accepted({ bet: TRIAL, commit: sha('a') });
  await built(key, epic, 'ann', { handoff: merged('b', 'c') });
  const { results } = s.app.kanban;
  const turn = await next(key, 'bob', { isolated: true });
  const bet = s.app.kanban.q('SELECT * FROM bets WHERE project_id = ?').get(idOf(key));
  assert.deepEqual([...new Set(Array.from({ length: 40 }, () => results.turnFor(bet, { limits: 'run' }).about.newer))].sort(), [1, 2]);
  await post(`/api/lead/turns/${turn.lead_turn.id}/answer`, { failed: 'version-1 is the old one' }, 'bob');
  later(key);
  const again = await next(key, 'bob', { isolated: true });
  assert.deepEqual([again.action, again.last_attempt], ['trial', undefined]);
});

// ------------------------------------------------------------------- work that lands more than once

const kit = runnerKit(() => s);
// A bet in a project with a merge queue, and what lands for it through the real runner: lands(files, again) → {key, sha}.
async function queued(bet = {}, runner = {}) {
  const repo = tempRepo({ named: true });
  const base = repo.commit({ 'app.js': 'old\n' });
  const it = await accepted({ settings: { repo_path: repo.dir, merge_queue: true, verification: true }, bet, commit: base });
  const reopen = async (task) => {
    const res = await s.director('POST', `/api/tasks/${task}/move`, { status: 'todo' });
    assert.equal(res.status, 200, res.body.error);
  };
  const lands = async (files, again = null) => {
    const key = again ?? (await post('/api/tasks', { project: it.key, title: `Part ${n++}`, epic: it.epic, status: 'todo' }, 'ann')).body.key;
    if (again) await reopen(again);
    assert.equal((await post(`/api/tasks/${key}/claim`, {}, 'ann')).status, 200);
    const commit = kit.commitOn(repo, `kanban/${key.toLowerCase()}`, files);
    assert.equal((await post(`/api/tasks/${key}/submit`, { summary: 'Done', commit }, 'ann')).status, 200);
    await kit.run(it.key, s, runner);
    assert.equal((await kit.review(key, 'accept')).status, 200);
    await kit.run(it.key, s, runner);
    const task = await get(`/api/tasks/${key}`);
    assert.equal(task.status, 'done', JSON.stringify(task.merge));
    return { key, sha: task.merge.sha };
  };
  const versions = async () => {
    const turn = await next(it.key, 'bob');
    assert.equal(turn.action, 'check_result', JSON.stringify(turn).slice(0, 300));
    return { turn, ...Object.fromEntries(turn.lead_turn.versions.map((v) => [v.folder, v])) };
  };
  return { ...it, repo, base, reopen, lands, versions };
}

test('the version before is the one before the first part landed, also when a part lands twice or is given up on after that', async () => {
  const change = { 'app.js': 'new\n' };
  const cases = {
    'once': async ({ lands }) => [await lands(change), await lands({ 'b.txt': 'b\n' })],
    'twice, then another': async ({ lands }) => {
      const one = await lands(change);
      return [one, await lands({ 'docs.md': 'x\n' }, one.key), await lands({ 'b.txt': 'b\n' })];
    },
    'another between the two': async ({ lands }) => {
      const one = await lands(change);
      return [one, await lands({ 'b.txt': 'b\n' }), await lands({ 'docs.md': 'x\n' }, one.key)];
    },
    'given up on after it had landed': async ({ lands, reopen }) => {
      const one = await lands(change);
      await reopen(one.key);
      sql("UPDATE tasks SET status = 'backlog', shelved = 1 WHERE id = ?", s.app.kanban.taskRow(one.key).id);
      return [one, await lands({ 'b.txt': 'b\n' })];
    },
    'deleted after it had landed': async ({ key, lands }) => {
      const one = await lands(change);
      assert.equal((await s.director('DELETE', `/api/tasks/${one.key}`)).status, 200);
      const bet = s.app.kanban.q('SELECT * FROM bets WHERE project_id = ?').get(idOf(key));
      assert.deepEqual(s.app.kanban.results.builders(bet), ['ann'], 'whoever built it does not check it either');
      return [one, await lands({ 'b.txt': 'b\n' })];
    },
  };
  for (const [name, build] of Object.entries(cases)) {
    const it = await queued();
    const landed = await build(it);
    const { turn, before, after } = await it.versions();
    assert.equal(before.commit, it.base, name);
    assert.ok(after.has.includes(landed.at(-1).sha), name);
    assert.equal((await post(`/api/lead/turns/${turn.lead_turn.id}/answer`, { answer: NO_HELP }, 'bob')).status, 200);
    const { undo } = await betOf(it.key);
    const { description } = await get(`/api/tasks/${undo.key}`);
    for (const { key, sha: commit } of landed) assert.match(description, new RegExp(`- ${key} \\(.*${commit.slice(0, 10)}`), `${name}: whoever takes it back finds every part`);
    it.repo.remove();
  }
});

test('a part that lands on the result of its submission is recorded with the same landing and the same version before', async () => {
  const it = await queued({}, { machineId: 'this-machine' });
  const one = await it.lands({ 'app.js': 'new\n' });
  const two = await it.lands({ 'b.txt': 'b\n' });
  const landed = [];
  for (const [part, from] of [[one, it.base], [two, one.sha]]) {
    const { merge } = await get(`/api/tasks/${part.key}`);
    assert.ok(merge.proven_by, `${part.key} ran no check at the merge`);
    const { merged } = JSON.parse(s.app.kanban.q('SELECT handoff FROM landings WHERE task_id = ?').get(s.app.kanban.taskRow(part.key).id).handoff);
    assert.deepEqual([merged.sha, merged.base_sha, merged.proven_by], [part.sha, from, merge.proven_by]);
    landed.push(merged.sha);
  }
  assert.equal(it.repo.git('rev-parse', 'main'), two.sha);
  const { before, after } = await it.versions();
  assert.equal(before.commit, it.base);
  assert.deepEqual(landed.filter((sha) => after.has.includes(sha)), landed);
  it.repo.remove();
});

test('parts that land together in a merge batch keep their own landings and the version before them', async () => {
  // Case A: three parts of the bet land together in one batch.
  const it = await queued();
  assert.equal((await s.director('PATCH', `/api/projects/${it.key}`, { merge_batch_size: 4 })).status, 200);
  const submitAndAccept = async (epic, files) => {
    const key = (await post('/api/tasks', { project: it.key, title: `Part ${n++}`, ...(epic && { epic }), status: 'todo' }, 'ann')).body.key;
    assert.equal((await post(`/api/tasks/${key}/claim`, {}, 'ann')).status, 200);
    const commit = kit.commitOn(it.repo, `kanban/${key.toLowerCase()}`, files);
    assert.equal((await post(`/api/tasks/${key}/submit`, { summary: 'Done', commit }, 'ann')).status, 200);
    await kit.run(it.key, s);
    assert.equal((await kit.review(key, 'accept')).status, 200);
    return key;
  };
  const keys = [
    await submitAndAccept(it.epic, { 'app.js': 'new\n' }),
    await submitAndAccept(it.epic, { 'b.txt': 'b\n' }),
    await submitAndAccept(it.epic, { 'c.txt': 'c\n' }),
  ];
  await kit.run(it.key, s);
  const chain = it.repo.git('rev-list', '--reverse', '--first-parent', `${it.base}..main`).split('\n').filter(Boolean);
  assert.equal(chain.length, 3, 'three parts landed as three separate commits');
  let prev = it.base;
  for (let i = 0; i < 3; i++) {
    const task = await get(`/api/tasks/${keys[i]}`);
    assert.equal(task.status, 'done');
    const { merged } = JSON.parse(s.app.kanban.q('SELECT handoff FROM landings WHERE task_id = ?').get(s.app.kanban.taskRow(keys[i]).id).handoff);
    assert.deepEqual([merged.sha, merged.base_sha], [chain[i], prev]);
    prev = chain[i];
  }
  const { turn, before, after } = await it.versions();
  assert.equal(before.commit, it.base);
  assert.deepEqual(chain.filter((sha) => after.has.includes(sha)), chain);
  assert.equal((await post(`/api/lead/turns/${turn.lead_turn.id}/answer`, { answer: NO_HELP }, 'bob')).status, 200);
  const { undo } = await betOf(it.key);
  const { description } = await get(`/api/tasks/${undo.key}`);
  for (let i = 0; i < 3; i++) assert.match(description, new RegExp(`- ${keys[i]} \\(.*${chain[i].slice(0, 10)}`));
  it.repo.remove();

  // Case B: an unrelated task lands first in the same batch as two bet parts.
  const mix = await queued();
  assert.equal((await s.director('PATCH', `/api/projects/${mix.key}`, { merge_batch_size: 4 })).status, 200);
  const queueMix = async (epic, files) => {
    const key = (await post('/api/tasks', { project: mix.key, title: `Mix ${n++}`, ...(epic && { epic }), status: 'todo' }, 'ann')).body.key;
    assert.equal((await post(`/api/tasks/${key}/claim`, {}, 'ann')).status, 200);
    const commit = kit.commitOn(mix.repo, `kanban/${key.toLowerCase()}`, files);
    assert.equal((await post(`/api/tasks/${key}/submit`, { summary: 'Done', commit }, 'ann')).status, 200);
    await kit.run(mix.key, s);
    assert.equal((await kit.review(key, 'accept')).status, 200);
    return key;
  };
  const unrelated = await queueMix(null, { 'other.txt': 'other\n' });
  const part1 = await queueMix(mix.epic, { 'p1.txt': '1\n' });
  const part2 = await queueMix(mix.epic, { 'p2.txt': '2\n' });
  await kit.run(mix.key, s);
  const mixChain = mix.repo.git('rev-list', '--reverse', '--first-parent', `${mix.base}..main`).split('\n').filter(Boolean);
  assert.equal(mixChain.length, 3);
  assert.equal((await get(`/api/tasks/${unrelated}`)).merge.sha, mixChain[0]);
  assert.equal((await get(`/api/tasks/${part1}`)).merge.base_sha, mixChain[0]);
  assert.equal((await get(`/api/tasks/${part2}`)).merge.base_sha, mixChain[1]);
  const mixVersions = await mix.versions();
  assert.equal(mixVersions.before.commit, mixChain[0], 'version before the bet includes the unrelated task that landed ahead of it in the batch');
  assert.deepEqual([mixChain[1], mixChain[2]].filter((sha) => mixVersions.after.has.includes(sha)), [mixChain[1], mixChain[2]]);
  mix.repo.remove();
});

test('what takes a bet back names only its own work, also when a part was accepted once more without anything new', async () => {
  const it = await queued();
  const one = await it.lands({ 'app.js': 'new\n' });
  const same = async (task, commit) => {
    await post(`/api/tasks/${task}/claim`, {}, 'ann');
    assert.equal((await post(`/api/tasks/${task}/submit`, { summary: 'Nothing to change', commit }, 'ann')).status, 200);
    await kit.run(it.key);
    assert.equal((await kit.review(task, 'accept')).status, 200);
    await kit.run(it.key);
  };
  // Opened again at once: what is on main is its own merge, which is named already.
  await it.reopen(one.key);
  await same(one.key, one.sha);
  const other = (await post('/api/tasks', { project: it.key, title: 'Not of this bet', status: 'todo' }, 'ann')).body.key;
  const theirs = await it.lands({ 'other.js': '1\n' }, other);
  await it.reopen(one.key);
  await post(`/api/tasks/${one.key}/claim`, {}, 'ann');
  const { commit_sha: commit } = JSON.parse(s.app.kanban.q("SELECT handoff FROM landings WHERE task_id = ?").get(s.app.kanban.taskRow(one.key).id).handoff);
  assert.equal((await post(`/api/tasks/${one.key}/submit`, { summary: 'As it was', commit }, 'ann')).status, 200);
  await kit.run(it.key);
  assert.equal((await kit.review(one.key, 'accept')).status, 200);
  await kit.run(it.key);
  assert.equal((await get(`/api/tasks/${one.key}`)).merge.sha, theirs.sha, 'the tip of the branch, which is not its own');
  // And one that a person had merged by hand, before other work landed on top of it.
  const { key: byHand } = (await post('/api/tasks', { project: it.key, title: 'By hand', epic: it.epic, status: 'todo' }, 'ann')).body;
  await post(`/api/tasks/${byHand}/claim`, {}, 'ann');
  const mine = kit.commitOn(it.repo, `kanban/${byHand.toLowerCase()}`, { 'docs.md': 'x\n' });
  it.repo.git('merge', '-q', '--no-ff', '-m', 'By hand', mine);
  const top = it.repo.commit({ 'top.js': '1\n' });
  assert.equal((await post(`/api/tasks/${byHand}/submit`, { summary: 'Done', commit: mine }, 'ann')).status, 200);
  await kit.run(it.key);
  assert.equal((await kit.review(byHand, 'accept')).status, 200);
  await kit.run(it.key);
  assert.equal((await get(`/api/tasks/${byHand}`)).merge.sha, top);
  // The branch of a task goes once it has landed. Opened again without anything to change, its commit is whatever is on main, also for a new part.
  await it.reopen(one.key);
  const { key: idle } = (await post('/api/tasks', { project: it.key, title: 'Nothing to do', epic: it.epic, status: 'todo' }, 'ann')).body;
  for (const task of [one.key, idle]) await same(task, top);
  const { turn, before, after } = await it.versions();
  assert.deepEqual([before.commit, after.has], [it.base, [top, mine, top]]);
  assert.equal((await post(`/api/lead/turns/${turn.lead_turn.id}/answer`, { answer: NO_HELP }, 'bob')).status, 200);
  const { description } = await get(`/api/tasks/${(await betOf(it.key)).undo.key}`);
  const look = 'was on the base branch already when it was accepted: look whose work it is';
  assert.equal(
    description.match(/(?<=in:\*\*\n)(- .*\n)+/)[0],
    `- ${one.key} (${one.sha.slice(0, 10)}; ${top.slice(0, 10)} ${look})\n- ${byHand} (${mine.slice(0, 10)} ${look})\n- ${idle} (${top.slice(0, 10)} ${look})\n`,
  );
  it.repo.remove();
});

test('a version from before that has some of the bet in it is never used, whatever the board was told', async () => {
  const see = "say({ before: { is: fs.readFileSync('before/app.js', 'utf8').trim(), how: 'cat' }, after: { is: fs.readFileSync('after/app.js', 'utf8').trim(), how: 'cat' }, result: 'helped', why: 'x', what_else: 'Nothing', side_effects: [] });";
  for (const [how, bet, squash] of [['as itself', {}, false], ['squashed', {}, true], ['in a trial', TRIAL, false], ['over MCP', {}, false]]) {
    const it = await queued(bet);
    // Its first round reached the base branch, and nobody told the board. Then the task was deleted.
    const { key: lost } = (await post('/api/tasks', { project: it.key, title: 'Lost', epic: it.epic, status: 'todo' }, 'ann')).body;
    const commit = kit.commitOn(it.repo, 'work', { 'app.js': 'new\n' });
    sql("INSERT INTO runner_jobs (project_id, task_id, kind, status, commit_sha, created_at) VALUES (?, ?, 'pull_request', 'cancelled', ?, ?)", idOf(it.key), s.app.kanban.taskRow(lost).id, commit, new Date().toISOString());
    assert.equal((await s.director('DELETE', `/api/tasks/${lost}`)).status, 200);
    it.repo.git('merge', '-q', ...(squash ? ['--squash'] : ['--no-ff', '-m', 'Merged']), 'work');
    if (squash) it.repo.git('commit', '-q', '-m', 'Squashed');
    const wrong = it.repo.git('rev-parse', 'main');
    await it.lands({ 'b.txt': 'b\n' });

    const bob = fake('bob', how === 'in a trial' ? "const [a, b] = [1, 2].map((v) => fs.readFileSync(`version-${v}/app.js`, 'utf8').trim()); say({ versions: [{ version: 1, went: a }, { version: 2, went: b }], better: a === 'new' ? 1 : 2, how_much: 'clearly', why: `${a} and ${b}`, what_else: 'Nothing', side_effects: [] });" : see);
    if (how === 'over MCP') {
      // An open session makes the folders itself, and reads in the turn what to look for and what to say.
      const { lead_turn: turn, instructions } = await s.rpc('loop_next_turn', { project: it.key, wait_seconds: 0 }, 'bob');
      assert.match(instructions, new RegExp(`before/ from ${wrong}, which must contain none of [^:]*${commit}[^:]*, or it isn't the version before: then call lead_answer with failed: "not_before: <that commit>"`));
      assert.equal((await s.rpc('lead_answer', { turn: turn.id, failed: `I looked. "not_before: ${commit}"` }, 'bob')).status, 'released');
    } else await work(it.key, bob, it.repo);
    const [first] = (await leadOf(it.key)).turns;
    const why = how === 'over MCP' ? `${commit}, which was built for this, is in the version before` : `${wrong.slice(0, 10)} was to be the version before, and ${commit.slice(0, 10)}, which was built for this, is in it`;
    assert.deepEqual([first.status, first.note], ['released', why], how);
    // The one that was measured then comes without a list, or a turn could be given back for ever.
    const { versions } = s.app.kanban.results.turnFor(s.app.kanban.q('SELECT * FROM bets WHERE project_id = ?').get(idOf(it.key)), true).about;
    assert.deepEqual(versions.filter((v) => !v.has), [{ folder: versions.find((v) => !v.has).folder, commit: it.base }]);
    // At once, not after a pause: it was no try.
    await work(it.key, bob, it.repo);
    const { state, results } = await betOf(it.key);
    assert.deepEqual([state, results[0].before.commit], ['helped', it.base], how);
    if (how !== 'in a trial') assert.deepEqual([results[0].before.is, results[0].after.is], ['old', 'new'], how);
    it.repo.remove();
  }
});

test('a bet whose only finished work was given up on later is judged all the same, since users have it', async () => {
  const it = await queued();
  const { key, sha } = await it.lands({ 'app.js': 'new\n' });
  await it.reopen(key);
  sql("UPDATE tasks SET status = 'backlog', shelved = 1 WHERE id = ?", s.app.kanban.taskRow(key).id);
  const { before, after } = await it.versions();
  assert.deepEqual([before.commit, after.has], [it.base, [sha]]);
  assert.match((await betOf(it.key)).note ?? JSON.stringify(await betOf(it.key)), /Built without 1 task given up on/);
  it.repo.remove();
});

test('a part that was finished without any code doesn\'t stand for the first change', async () => {
  const it = await queued();
  const { key } = (await post('/api/tasks', { project: it.key, title: 'Ask around', epic: it.epic, status: 'todo' }, 'ann')).body;
  assert.equal((await s.director('POST', `/api/tasks/${key}/move`, { status: 'done' })).status, 200);
  await it.lands({ 'app.js': 'new\n' });
  await it.lands({ 'docs.md': 'x\n' }, key);
  assert.equal((await it.versions()).before.commit, it.base);
  it.repo.remove();
});

test('a part of the smallest version that lands again with the rest belongs to both', async () => {
  const it = await queued({ big: true, smallest: 'One line' });
  const one = await it.lands({ 'app.js': 'new\n' });
  const { turn } = await it.versions();
  await answer(turn, 'bob', RESULT);
  assert.equal((await betOf(it.key)).stage, 'rest');
  midnight();
  await next(it.key, 'ann');
  await it.lands({ 'docs.md': 'x\n' }, one.key);
  const { before } = await it.versions();
  assert.equal(before.commit, one.sha, 'the smallest version, with its first landing in it');
  it.repo.remove();
});

test('work that is open again counts only if the runner saw it land', async () => {
  const { key, epic } = await accepted();
  const one = await built(key, epic, 'ann', { handoff: { commit: sha('a') } });
  sql("UPDATE landings SET handoff = json_object('commit', ?) WHERE number = ?", sha('a'), Number(one.split('-')[1]));
  await s.director('POST', `/api/tasks/${one}/move`, { status: 'todo' });
  await s.director('POST', `/api/tasks/${one}/move`, { status: 'backlog' });
  const bet = s.app.kanban.q('SELECT * FROM bets WHERE project_id = ?').get(idOf(key));
  assert.deepEqual(s.app.kanban.results.landed(bet), []);
  // Only what lands for a bet is written down.
  const rows = () => s.app.kanban.q('SELECT COUNT(*) AS n FROM landings').get().n;
  const before = rows();
  const other = (await post('/api/tasks', { project: key, title: 'Other', type: 'epic' }, 'ann')).body;
  const task = (await post('/api/tasks', { project: key, title: 'Apart', epic: other.key, status: 'todo' }, 'ann')).body;
  assert.equal((await s.director('POST', `/api/tasks/${task.key}/move`, { status: 'done' })).status, 200);
  assert.equal(rows(), before);
});

// ------------------------------------------------------------------- measured in the history

test('a bet measured in the history compares the time before with the time after, by the same rule', async () => {
  const { key, epic } = await accepted({ brief: { in_hands_when: 'delivered' }, bet: { measured_in: 'history', check_after_days: 5, measure: 'Tasks sent back twice' } });
  const id = idOf(key);
  // Counted by a rule of the board, as if the choice had named it.
  sql("UPDATE findings SET rule = 'sent_back:own', kind = 'history' WHERE project_id = ?", id);
  sql("UPDATE bets SET terms = json_set(terms, '$.counted_by', 'F-001'), accepted_at = ? WHERE project_id = ?", ago(11), id);
  await built(key, epic, 'ann', { days: 10 });
  await next(key, 'ann');
  sql('UPDATE bets SET built_at = ?, in_hands = ? WHERE project_id = ?', ago(10), JSON.stringify({ how: 'delivered', by: 'x', at: ago(6) }), id);
  const event = (action, task, days, detail = {}) => sql("INSERT INTO activity (project_id, task_id, task_key, actor, action, detail, created_at) VALUES (?, NULL, ?, 'bob', ?, ?, ?)", id, task, action, JSON.stringify(detail), ago(days));
  const back = (task, ...days) => days.forEach((d) => event('reviewed', task, d, { verdict: 'changes_requested', feedback: 'x' }));
  for (const [i, days] of [20, 19, 18, 5].entries()) event('submitted', `${key}-9${i}`, days);
  back(`${key}-90`, 20, 19);
  back(`${key}-91`, 18, 17);
  back(`${key}-92`, 9, 8); // Between the two periods: it was built, but users didn't have it.
  back(`${key}-93`, 5, 4);
  back(`${key}-94`, 12, 3); // Once in each: twice in neither.
  const turn = await next(key, 'bob');
  assert.equal(turn.action, 'check_result');
  assert.deepEqual([turn.lead_turn.limits, turn.lead_turn.folder], ['read', ['code', 'history']]);
  assert.deepEqual([turn.counted.before.count, turn.counted.before.submitted, turn.counted.after.count, turn.counted.after.submitted], [2, 3, 1, 1]);
  assert.deepEqual([turn.counted.before.days, turn.counted.after.days], [30, 6]);
  assert.match(buildTextPrompt(turn, { project: key, agent: 'bob', dir: '/tmp/x' }), /before: 2 in 30 days, in which 3 pieces of work were submitted\n- after: 1 in 6 days/);
  assert.ok(!('before' in turn.answer_format || 'after' in turn.answer_format), 'the board writes both down itself');
  await answer(turn, 'bob', { ...RESULT, before: { is: '9', how: 'from memory' }, after: undefined, result: 'cant_tell', why: 'Too little happened since' });
  const [result] = (await betOf(key)).results;
  assert.deepEqual([result.before.is, result.after.is], ['2 in 30 days, with 3 pieces of work submitted', '1 in 6 days, with 1 piece of work submitted']);
  assert.deepEqual([result.way, result.counted.before.count, result.counted.after.count], ['history', 2, 1]);
});

test('a bet measured in the history gives it at least a day', async () => {
  const { key } = await accepted();
  await s.director('POST', `/api/projects/${key}/bets/B-001/stop`, {});
  await finding(key);
  const turn = await next(key, 'ann');
  const res = await send(turn, 'ann', { ranking: 'x', how_much: 'One', bets: [words(['F-002'], { measured_in: 'history' })], not_picked: ['y'], no_research: 'z' });
  assert.match(res.body.error, /check_after_days: how many days .*something has to happen first.*from 1 to 90/);
});

// ------------------------------------------------------------------- what the lead learns

test('choosing turns get earlier results and counts by kind of evidence, and no conclusion below five', async () => {
  const { key, epic } = await accepted();
  await built(key, epic);
  await answer(await next(key, 'bob'), 'bob', RESULT);
  let turn;
  for (let i = 2; i <= 5; i++) {
    const ref = await finding(key);
    turn = await next(key, 'ann');
    assert.equal(turn.action, 'choose');
    assert.deepEqual(turn.results_by_evidence.map((k) => [k.from, k.results, k.says]), [['use', i - 1, `Too few to conclude anything (${i - 1} of 5)`]]);
    const { bets } = await answer(turn, 'ann', { ranking: 'x', how_much: 'One', bets: [words([ref])], not_picked: ['y'], no_research: 'z' });
    await answer(await next(key, 'bob'), 'bob', { verdict: 'accept', reason: 'x', questions: GOOD, starting_point: START });
    await built(key, (await betOf(key, bets[0])).epic);
    await answer(await next(key, 'bob'), 'bob', i === 5 ? { ...RESULT, result: 'cant_tell' } : RESULT);
  }
  await finding(key);
  turn = await next(key, 'ann');
  assert.deepEqual(turn.results_by_evidence.map((k) => [k.results, k.helped, k.cant_tell, k.says]), [[5, 4, 1, '4 of 5 helped']]);
  assert.deepEqual([turn.earlier_bets.at(-1).result, turn.earlier_bets.at(-1).before, turn.earlier_bets.at(-1).after], ['helped', '2 of 10', '9 of 10']);
  assert.match(buildTextPrompt(turn, { project: key, agent: 'ann', dir: '/tmp/x' }), /use: 4 helped, 0 not enough, 0 didn't help, 1 can't tell\. 4 of 5 helped/);
});

test('an experiment says which of its outcomes came true, and the lead chooses again from that', async () => {
  const outcomes = [{ if: 'Builders use it', then: 'We put it on every page' }, { if: 'They ignore it', then: 'We drop the idea' }];
  const { key, epic } = await accepted({ bet: { kind: 'experiment', outcomes } });
  await built(key, epic);
  await next(key, 'ann');
  const turn = await next(key, 'bob');
  assert.match((await send(turn, 'bob', RESULT)).body.error, /outcome: the number of the outcome that came true, 1 to 2: 1\. Builders use it 2\. They ignore it/);
  await answer(turn, 'bob', { ...RESULT, outcome: 1 });
  assert.equal((await betOf(key)).results[0].outcome.then, 'We put it on every page');
  const choose = await next(key, 'ann');
  assert.equal(choose.action, 'choose', 'there is no new finding, and still something new');
  assert.deepEqual([choose.earlier_bets[0].outcome, choose.earlier_bets[0].then], ['Builders use it', 'We put it on every page']);
  await answer(choose, 'ann', { nothing: 'Later' });
  assert.equal((await next(key, 'ann')).action, 'wait', 'once');
});

test('a check says which finished task brought a fault in, and the fix carries that', async () => {
  const { key } = await accepted();
  await s.director('POST', `/api/projects/${key}/bets/B-001/stop`, {});
  const done = (await post('/api/tasks', { project: key, title: 'The report' }, 'ann')).body.key;
  await s.director('POST', `/api/tasks/${done}/move`, { status: 'done' });
  for (const name of ['One', 'Two', 'Three']) await post(`/api/projects/${key}/findings`, { kind: 'use', title: `${name} is broken`, claim: 'It prints nothing', command: 'npm start', quote: `${name}: nothing` }, 'ann');
  const turn = await next(key, 'bob');
  assert.equal(turn.action, 'check_findings');
  assert.match(turn.guidance, /say in caused_by which task brought it in: .*git blame/);
  const check = (caused_by) => ({ checks: turn.findings.map((f, i) => ({ finding: f.ref, verdict: 'holds', found: 'I saw it', caused_by: [caused_by, 'unknown', 'Older'][i] })) });
  assert.match((await send(turn, 'bob', check('B-1'))).body.error, /F-002\.caused_by: there is no task B-1/);
  await answer(turn, 'bob', check(done));
  const choose = await next(key, 'ann');
  assert.deepEqual(choose.findings.map((f) => [f.ref, f.caused_by]).filter(([, c]) => c).sort(), [['F-002', done], ['F-003', 'unknown'], ['F-004', 'older']]);
  const fix = (finding) => ({ finding, title: 'It prints again', criteria: ['It prints'] });
  const { fixes } = await answer(choose, 'ann', { nothing: 'Only fixes', how_much: 'Both', fixes: [fix('F-002'), fix('F-003'), fix('F-004')] });
  assert.equal((await get(`/api/tasks/${fixes[0]}`)).caused_by, done);
  assert.match((await get(`/api/tasks/${fixes[1]}`)).description, /Which finished task brought this bug in is not known/);
  assert.deepEqual([(await get(`/api/tasks/${fixes[1]}`)).caused_by, (await get(`/api/tasks/${fixes[2]}`)).caused_by], ['unknown', 'older']);
});

test('a result that is due is checked during a rest, and a person can stop a bet that waits for one', async () => {
  const { key, epic } = await accepted({ brief: { in_hands_when: 'delivered' } });
  await built(key, epic);
  await next(key, 'ann');
  await next(key, 'ann');
  assert.equal((await leadOf(key)).rest?.why, 'nothing', 'with nothing else to do it rests');
  await post(`/api/projects/${key}/bets/B-001/delivered`, {}, 'deploy');
  const turn = await next(key, 'bob');
  assert.equal(turn.action, 'check_result');
  await s.director('POST', `/api/projects/${key}/bets/B-001/stop`, { reason: 'Enough' });
  assert.equal((await send(turn, 'bob', RESULT)).status, 409);
  assert.equal((await betOf(key)).state, 'stopped');
});

test('rework doesn\'t take the last agent that could check a bet without having built a part of it, while its author is only busy', async () => {
  const WORKER = { isolated: ['web', 'read', 'run'] };
  // ann and cat build a part each, and ann's is sent back. ann works on something else by then.
  const start = async (participants) => {
    const { key, epic } = await accepted({ participants, by: ['ann', 'cat'] });
    const task = async (title, more) => (await s.director('POST', '/api/tasks', { project: key, title, status: 'todo', ...more })).body.key;
    const [mine, theirs, other] = [await task('Part 1', { epic }), await task('Part 2', { epic }), await task('Something else')];
    for (const [k, agent] of [[mine, 'ann'], [theirs, 'cat']]) {
      assert.equal((await post(`/api/tasks/${k}/claim`, {}, agent)).status, 200);
      assert.equal((await post(`/api/tasks/${k}/submit`, { summary: 'Built', no_code: true }, agent)).status, 200);
    }
    assert.equal((await post(`/api/tasks/${mine}/review`, { verdict: 'changes', feedback: 'Not yet' }, 'bob')).status, 200);
    assert.equal((await post(`/api/tasks/${other}/claim`, {}, 'ann')).status, 200);
    // cat's part waits for a person, so that nobody has a review to do.
    sql('UPDATE tasks SET needs_review = 1 WHERE project_id = ? AND number = ?', idOf(key), Number(theirs.split('-')[1]));
    for (const { agent } of participants) s.app.kanban.looks.heard(idOf(key), agent, WORKER.isolated);
    return { key, mine };
  };
  const reworkOf = async (key, agent) => {
    const turn = await next(key, agent, WORKER);
    return turn.rework_from ? [turn.task.key, turn.rework_from.why] : [turn.action, turn.reason];
  };

  const { key, mine } = await start(THREE);
  const [action, reason] = await reworkOf(key, 'bob');
  assert.equal(action, 'wait', reason);
  assert.match(reason, new RegExp(`${mine} is kept for ann, who is only busy: bob is the last agent here that could check what came of B-001 without having built a part of it\\.`));
  assert.equal((await get(`/api/tasks/${mine}`)).assignee, 'ann');
  // cat has built a part already, so nothing is lost with it.
  assert.deepEqual(await reworkOf(key, 'cat'), [mine, 'busy with other work']);

  // An author that can't work at all would hold up the bet.
  const out = await start(THREE);
  await post(`/api/projects/${out.key}/loop/resting`, { agent: 'ann', until: new Date(Date.now() + DAY / 4).toISOString() }, 'ann');
  assert.deepEqual(await reworkOf(out.key, 'bob'), [out.mine, 'out of usage']);

  // With a fourth agent that has built nothing of it, one can go and one is left. One that hasn't been here lately doesn't count.
  const four = await start([...THREE, { agent: 'dan', roles: ALL }]);
  assert.match((await reworkOf(four.key, 'bob'))[1], /bob is the last agent here/);
  sql("UPDATE project_loops SET seen = json_set(seen, '$.dan', ?) WHERE project_id = ?", new Date().toISOString(), idOf(four.key));
  assert.deepEqual(await reworkOf(four.key, 'bob'), [four.mine, 'busy with other work']);
});
