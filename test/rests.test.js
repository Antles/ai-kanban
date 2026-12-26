// A lead that runs for weeks: cycle after cycle, resting when there is nothing to do or nothing left to spend. docs/design/lead.md,
// sections 2, 3 and 8.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { capsFor, howItPays, loadAgents, resetAt } from '../scripts/agents.js';
import { assertCapped, parseBridgeArgs, runAgents } from '../scripts/loop-bridge.js';
import { parseLeadArgs, Stop } from '../scripts/lead.js';
import { createWorker } from '../scripts/loop-worker.js';
import { periodOf } from '../src/calendar.js';
import { leadHtml } from '../public/lead.js';
import { startServer, tempRepo } from './helpers.js';

const HOUR = 3_600_000;
const TWO = [{ agent: 'ann', roles: ['plan', 'implement'] }, { agent: 'bob', roles: ['review'] }];
const BRIEF = { users: 'Solo builders with several agents', value: 'They come back to work they can trust', different: 'A second agent checks everything' };
const GOOD = { carried: { answer: 'yes', why: 'It says so' }, smaller: { answer: 'no', why: 'One line' }, exists: { answer: 'no', why: 'Not there' }, only_copies: { answer: 'no', why: 'Users say it' } };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rests-test-'));
let s;
let n = 0;
before(async () => {
  s = await startServer();
});
after(() => {
  s.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const idOf = (key, on = s) => on.app.kanban.projectRow(key).id;
const ask = async (key, agent, on = s) => {
  const res = await on.call('POST', `/api/projects/${key}/loop/next`, { agent, isolated: true }, agent);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
};
const ok = async (promise) => {
  const res = await promise;
  assert.ok(res.status < 300, JSON.stringify(res.body));
  return res.body;
};
const leadOf = async (key, on = s) => (await on.call('GET', `/api/projects/${key}/lead`)).body;
const patchLoop = (key, body) => s.director('PATCH', `/api/projects/${key}/loop`, body);
const restsOf = (key, on = s) => on.app.kanban.q('SELECT why, in_a_row, cycle, started_at, until, ended_at, end_note FROM lead_rests WHERE project_id = ? ORDER BY id').all(idOf(key, on));
const hours = (r) => Math.round((Date.parse(r.until) - Date.parse(r.started_at)) / HOUR);
// The end of a rest comes without anybody waiting for it here.
const timePasses = (key, why = 'nothing') => s.app.kanban.q('UPDATE lead_rests SET until = ? WHERE project_id = ? AND why = ? AND ended_at IS NULL').run(new Date(Date.now() - 1000).toISOString(), idOf(key), why);

async function lead({ config = {}, brief = BRIEF, on = s, participants = TWO, key = `RE${String.fromCharCode(65 + (n % 26))}${n++}` } = {}) {
  await ok(on.director('POST', '/api/projects', { key, name: key, hands_off: true }));
  if (brief) await ok(on.director('PATCH', `/api/projects/${key}/brief`, brief));
  await ok(on.director('POST', `/api/projects/${key}/loop/start`, { mode: 'lead', participants, config }));
  return key;
}
// Everything on the record happened this much earlier, as if that time had gone by since.
function timeGoesBy(key, hrs) {
  const { q } = s.app.kanban;
  const ms = hrs * HOUR;
  const back = (at) => new Date(Date.parse(at) - ms).toISOString();
  for (const [table, ...columns] of [['activity', 'created_at'], ['project_loops', 'started_at', 'resumed_at'], ['lead_rests', 'started_at', 'until', 'ended_at'], ['lead_clock', 'started_at', 'ended_at']]) {
    for (const row of s.app.kanban.q(`SELECT rowid AS at, ${columns.join(', ')} FROM ${table} WHERE project_id = ?`).all(idOf(key))) {
      for (const c of columns) if (row[c]) s.app.kanban.q(`UPDATE ${table} SET ${c} = ? WHERE rowid = ?`).run(back(row[c]), row.at);
    }
  }
  const out = JSON.parse(s.app.kanban.loopRow(idOf(key)).out_of_usage);
  for (const o of Object.values(out)) for (const at of ['until', 'since']) if (o[at]) o[at] = back(o[at]);
  s.app.kanban.q('UPDATE project_loops SET out_of_usage = ? WHERE project_id = ?').run(JSON.stringify(out), idOf(key));
}
const report = (key, extra = {}) => ok(s.director('POST', `/api/projects/${key}/findings`, { title: `It stops halfway ${n++}`, claim: 'The export stops halfway with large files', affects: 'Everyone with large files', kind: 'report', command: 'npm run export', quote: 'stopped at 50%', ...extra }));

// ------------------------------------------------------------------- pretend agents

// What a pretend agent answers to each kind of turn. choose: what is picked this time.
const looked = (turn) => ({
  looked_into: 'Threads', not_found: 'Numbers',
  findings: [{ title: `Seen in cycle ${turn.lead_turn.cycle} ${n++}`, claim: `Something new, number ${n}`, affects: 'Builders', quote: `Words ${n}`, ...(turn.lead_turn.limits === 'web' ? { url: `https://example.com/${n}` } : { command: `npm run thing-${n}` }) }],
});
const aBet = (turn) => ({
  title: `Better number ${n++}`, kind: 'change', helps: 'Builders see what to look at first',
  evidence: [{ finding: turn.findings[0].ref, here: 'Nothing like it' }],
  expected: 'Every report names it', measure: 'Count the last ten reports', measured_in: 'product', check_after_days: 0, gives_up_when: 'Nobody reads it', turns: 4,
});
const ANSWERS = {
  check_result: () => ({ after: { is: '9 of 10', how: 'npm run report' }, result: 'helped', why: 'It is there now', what_else: 'The other pages look the same', side_effects: [] }),
  draft_brief: (turn) => ({ parts: Object.fromEntries(Object.keys(turn.answer_format.parts).map((p) => [p, { text: p === 'in_hands_when' ? 'merged' : `About ${p}`, source: 'README.md' }])) }),
  check_brief: (turn) => ({ parts: Object.fromEntries(Object.keys(turn.answer_format.parts).map((p) => [p, { verdict: 'holds' }])), alternatives: [{ name: 'Other', url: 'https://example.com', note: 'Does it too' }] }),
  look: looked,
  check_findings: (turn) => ({ checks: turn.findings.map((f) => ({ finding: f.ref, verdict: 'holds', found: 'I opened it and it says so' })) }),
  choose: (turn) => ({ ranking: 'Trust first', how_much: 'One at a time', bets: [aBet(turn)], not_picked: ['Speed: nobody asked'], ...(turn.findings[0].kind !== 'research' && { no_research: 'Nobody looked on the web' }) }),
  challenge: () => ({ verdict: 'accept', reason: 'It holds', questions: GOOD, starting_point: { is: '2 of 10', how: 'npm run report', printed: '2 of 10' } }),
};
async function act(key, name, turn, on, answers = ANSWERS) {
  if (turn.lead_turn) return ok(on.call('POST', `/api/lead/turns/${turn.lead_turn.id}/answer`, { answer: answers[turn.action](turn) }, name));
  if (turn.action === 'plan') {
    assert.equal(turn.why, 'bet', 'a lead plans the tasks of a bet, and nothing for a goal');
    return ok(on.call('POST', '/api/tasks', { project: key, title: `Part ${n++}`, epic: turn.bet.epic.key ?? turn.bet.epic, status: 'todo' }, name));
  }
  if (turn.action === 'implement') return ok(on.call('POST', `/api/tasks/${turn.task.key}/submit`, { summary: 'Built it' }, name));
  if (turn.action === 'review') return ok(on.call('POST', `/api/tasks/${turn.task.key}/review`, { verdict: 'accept', feedback: 'It works' }, name));
  throw new Error(`Nobody knows how to ${turn.action}`);
}
// Both agents take turns until neither has one. Returns what was done, as "cycle agent action".
async function play(key, { on = s, answers = ANSWERS, most = 80 } = {}) {
  const did = [];
  for (let idle = 0, i = 0; idle < 2; i++) {
    assert.ok(i < most, `it goes on and on: ${did.slice(-8).join(', ')}`);
    const name = i % 2 ? 'bob' : 'ann';
    const turn = await ask(key, name, on);
    if (turn.action === 'wait') {
      idle += 1;
      continue;
    }
    idle = 0;
    did.push(`${turn.lead_turn?.cycle ?? '-'} ${name} ${turn.action}`);
    await act(key, name, turn, on, answers);
  }
  return did;
}

// ------------------------------------------------------------------- cycles

test('three cycles in a row, with the board restarted in every step: no goal, no end, and nothing twice', async () => {
  const dbPath = path.join(tmp, 'cycles.db');
  const boards = { now: await startServer({ dbPath }) };
  const restart = async () => {
    await boards.now.close();
    boards.now = await startServer({ dbPath });
  };
  try {
    const key = await lead({ brief: null, on: boards.now });
    const did = [];
    const kinds = new Set();
    let idle = 0;
    const nothing = { ...ANSWERS, choose: (turn) => (turn.lead_turn.cycle <= 3 ? ANSWERS.choose(turn) : { ranking: 'None of it helps', bets: [], not_picked: ['Speed: nobody asked'], nothing: 'Everything seen helps too few people' }) };
    for (let i = 0; idle < 2; i++) {
      assert.ok(i < 140, did.slice(-8).join(', '));
      const name = i % 2 ? 'bob' : 'ann';
      const turn = await ask(key, name, boards.now);
      await restart();
      if (turn.action === 'wait') {
        idle += 1;
        continue;
      }
      idle = 0;
      did.push(`${turn.lead_turn?.cycle ?? '-'} ${turn.action}`);
      kinds.add(turn.action);
      if (turn.lead_turn) {
        // The agent lost it with the board, asks again and gets the same turn.
        const again = await ask(key, name, boards.now);
        assert.equal(again.lead_turn?.id, turn.lead_turn.id, `${turn.action} goes on after a restart`);
        assert.equal(again.iteration, turn.iteration);
      }
      await act(key, name, turn, boards.now, nothing);
      await restart();
    }
    assert.deepEqual([...kinds].sort(), ['challenge', 'check_brief', 'check_findings', 'check_result', 'choose', 'draft_brief', 'implement', 'look', 'plan', 'review']);
    for (const cycle of [1, 2, 3]) {
      const mine = did.filter((d) => d.startsWith(`${cycle} `)).map((d) => d.slice(2));
      assert.equal(mine.filter((d) => d === 'look').length, 3, `cycle ${cycle} looks three times: ${did.join(', ')}`);
      assert.equal(mine.filter((d) => d === 'choose').length, 1);
      assert.equal(mine.filter((d) => d === 'challenge').length, 1);
      assert.equal(mine.filter((d) => d === 'check_result').length, 1);
    }
    const lead4 = await leadOf(key, boards.now);
    assert.equal(lead4.bets.counts.helped, 3);
    assert.equal(lead4.status, 'running');
    assert.match(lead4.now, /Resting until .*Nothing was worth building: Everything seen helps too few people/);
    const loop = await ok(boards.now.call('GET', `/api/projects/${key}/loop`));
    assert.equal(loop.goal, '');
    assert.equal(loop.completion_proposal, null);
    assert.equal(boards.now.app.kanban.q("SELECT COUNT(*) AS n FROM activity WHERE action LIKE 'loop_completion%'").get().n, 0);
    assert.deepEqual(restsOf(key, boards.now).map((r) => [r.why, r.cycle, r.in_a_row, hours(r), r.ended_at]), [['nothing', 4, 1, 6, null]]);
  } finally {
    await boards.now.close();
  }
});

test('work that exists is finished before the lead looks for more', async () => {
  const key = await lead({ config: { look_turns: 1 } });
  const make = (extra) => ok(s.director('POST', '/api/tasks', { project: key, title: `Do ${n++}`, status: 'todo', ...extra }));
  await make();
  await make();
  await report(key);
  const did = [];
  // ann asks first each time. bob reviews what is there before checking the finding.
  for (let i = 0; i < 9; i++) {
    for (const name of ['ann', 'bob']) {
      const turn = await ask(key, name);
      if (turn.action === 'wait') continue;
      did.push(turn.action);
      await act(key, name, turn, s);
    }
    if (did.includes('choose')) break;
  }
  // The report and what the look found are of two kinds, so each gets a check of its own.
  assert.deepEqual(did.slice(0, did.indexOf('choose') + 1), ['implement', 'review', 'implement', 'review', 'look', 'check_findings', 'check_findings', 'choose']);
});

test('a review goes before a challenge, a challenge before building, and building before the plan of a new bet', async () => {
  const key = await lead({ config: { look_turns: 0 }, participants: [{ agent: 'ann', roles: ['plan'] }, { agent: 'bob', roles: ['implement', 'review'] }, { agent: 'cy', roles: ['implement'] }] });
  const { ref } = (await report(key)).finding;
  await ok(s.director('PATCH', `/api/projects/${key}/findings/${ref}`, { state: 'holds', reason: 'Seen' }));
  await act(key, 'ann', await ask(key, 'ann'), s);
  const make = () => ok(s.director('POST', '/api/tasks', { project: key, title: `Do ${n++}`, status: 'todo' }));
  await make();
  await act(key, 'cy', await ask(key, 'cy'), s);
  await make();
  const order = [];
  for (let i = 0; i < 3; i++) {
    const turn = await ask(key, 'bob');
    order.push(turn.action);
    await act(key, 'bob', turn, s);
  }
  assert.deepEqual(order, ['review', 'challenge', 'implement']);
  assert.equal((await ask(key, 'ann')).action, 'plan', 'the bet is accepted, so its tasks are planned while bob\'s work waits for a review');
});

test('while a review is open, the agent that has nothing to build looks for what comes next, and the lead doesn\'t rest', async () => {
  const key = await lead({ config: { look_turns: 1 } });
  await ok(s.director('POST', '/api/tasks', { project: key, title: 'Do', status: 'todo' }));
  await act(key, 'ann', await ask(key, 'ann'), s);
  const open = await ask(key, 'bob');
  assert.equal(open.action, 'review');
  const look = await ask(key, 'ann');
  assert.equal(look.action, 'look');
  assert.match((await leadOf(key)).now, /Building: 0 to do, 0 in progress, 1 in review\. ann is looking for evidence\./);
  await ok(s.call('POST', `/api/lead/turns/${look.lead_turn.id}/answer`, { answer: { looked_into: 'The forum', findings: [], not_found: 'Anything new' } }, 'ann'));
  const { action, reason } = await ask(key, 'ann');
  assert.deepEqual([action, /review 1 task/.test(reason)], ['wait', true], reason);
  assert.deepEqual(restsOf(key), [], 'with work under way it waits, and that is no rest');
  await act(key, 'bob', open, s);
  await ask(key, 'ann');
  assert.deepEqual(restsOf(key).map((r) => r.why), ['nothing'], 'once the board is empty it is');
});

test('a choice is fruitless only once its fixes are given up on, not while they are still being checked', async () => {
  const key = await lead({ config: { look_turns: 0 } });
  const { ref } = (await report(key)).finding;
  const bug = await ok(s.director('POST', '/api/tasks', { project: key, title: 'It stops', type: 'bug' }));
  await ok(s.director('PATCH', `/api/projects/${key}/findings/${ref}`, { state: 'holds', reason: 'Seen' }));
  const turn = await ask(key, 'ann');
  assert.equal(turn.action, 'choose');
  await ok(s.call('POST', `/api/lead/turns/${turn.lead_turn.id}/answer`, { answer: { nothing: 'Only a fix', how_much: 'One', fixes: [{ task: bug.key, caused_by: 'unknown' }] } }, 'ann'));
  // As if a bet of that choice had been dropped, so that only the fix is left of it.
  s.app.kanban.q("UPDATE lead_turns SET answer = json_remove(answer, '$.nothing') WHERE id = ?").run(turn.lead_turn.id);
  await act(key, 'ann', await ask(key, 'ann'), s);
  assert.equal((await ok(s.call('GET', `/api/tasks/${bug.key}`))).status, 'review');
  await ask(key, 'ann');
  assert.deepEqual(restsOf(key), []);
  s.app.kanban.q("UPDATE tasks SET status = 'backlog', shelved = 1, assignee = NULL WHERE id = ?").run(s.app.kanban.taskRow(bug.key).id);
  await ask(key, 'ann');
  assert.deepEqual(restsOf(key).map((r) => r.why), ['nothing']);
});

// ------------------------------------------------------------------- stuck

// A task in To Do that only a planner can free: what blocks it is in the backlog.
async function blocked(key) {
  const first = await ok(s.director('POST', '/api/tasks', { project: key, title: 'First', status: 'backlog' }));
  await ok(s.director('POST', '/api/tasks', { project: key, title: 'Then', status: 'todo', depends_on: [first.key] }));
}
// Something to choose from.
async function known(key) {
  const { finding } = await report(key);
  await ok(s.director('PATCH', `/api/projects/${key}/findings/${finding.ref}`, { state: 'holds', reason: 'Looked' }));
}
const goesOut = (key, agent, hrs) => ok(s.call('POST', `/api/projects/${key}/loop/resting`, { agent, until: new Date(Date.now() + hrs * HOUR).toISOString(), reason: 'usage limit reached' }, agent));

test('the lead isn\'t stuck while the agent that could clear the way is out of usage or at work', async () => {
  const key = await lead({ config: { look_turns: 0, stuck_minutes: 30 } });
  await blocked(key);
  await goesOut(key, 'ann', 3);
  for (const hrs of [0, 1, 1.9]) {
    timeGoesBy(key, hrs);
    const { action, reason } = await ask(key, 'bob');
    assert.equal(action, 'wait', reason);
    assert.match(reason, /Nothing can move: .* is blocked by .*ann is out of usage until/);
  }
  timeGoesBy(key, 0.4);
  assert.equal((await ask(key, 'bob')).action, 'wait', 'it is back since a few minutes, and has yet to ask');
  const turn = await ask(key, 'ann');
  assert.deepEqual([turn.action, turn.why], ['plan', 'unblock']);

  // It gives up that turn, and works on something else for longer than anything may be stuck.
  await ok(s.call('POST', `/api/projects/${key}/loop/release`, {}, 'ann'));
  s.app.kanban.rests.startClock(s.app.kanban.projectRow(key), 'ann', 'look', new Date().toISOString());
  timeGoesBy(key, 1);
  assert.equal((await ask(key, 'bob')).action, 'wait', 'ann is at work');
  await ok(s.call('POST', `/api/projects/${key}/loop/release`, {}, 'ann'));
  timeGoesBy(key, 0.4);
  assert.equal((await ask(key, 'bob')).action, 'wait');
  // But one that never comes back is something for a person.
  timeGoesBy(key, 0.2);
  assert.match((await ask(key, 'bob')).reason, /^Stuck for 30 minutes\. Nothing can move/);
});

test('the hours of a rest don\'t count as being stuck, whoever asks first after it', async () => {
  const key = await lead({ config: { look_turns: 0, stuck_minutes: 30, budget_tokens: 100 } });
  await blocked(key);
  await ok(s.call('POST', `/api/projects/${key}/usage`, { input_tokens: 200 }, 'ann'));
  assert.equal((await ask(key, 'bob')).rest.why, 'budget');
  timeGoesBy(key, 9);
  s.app.kanban.q('UPDATE usage_reports SET created_at = ? WHERE project_id = ?').run(new Date(Date.parse(periodOf('day').from) - 1000).toISOString(), idOf(key));
  const { action, reason } = await ask(key, 'bob');
  assert.equal(action, 'wait', reason);
  assert.match(reason, /Nothing can move/);
  assert.equal((await ask(key, 'ann')).why, 'unblock');
});

test('what no agent could clear stops the lead, also when one of them is out of usage', async () => {
  const key = await lead({ config: { look_turns: 0, stuck_minutes: 30 }, participants: [{ agent: 'ann', roles: ['plan'] }, { agent: 'bob', roles: ['review'] }] });
  await ok(s.director('POST', '/api/tasks', { project: key, title: 'Do', status: 'todo' }));
  await goesOut(key, 'ann', 3);
  assert.equal((await ask(key, 'bob')).action, 'wait');
  timeGoesBy(key, 0.6);
  assert.match((await ask(key, 'bob')).reason, /^Stuck for 30 minutes\. .* has nobody to implement it/);

  // Nor does it help that one is out who couldn't have cleared it, while the one who could never comes.
  const other = await lead({ config: { look_turns: 0, stuck_minutes: 30 }, participants: [...TWO, { agent: 'cy', roles: ['implement'] }] });
  await blocked(other);
  await goesOut(other, 'cy', 3);
  timeGoesBy(other, 0.6);
  assert.match((await ask(other, 'bob')).reason, /^Stuck for 30 minutes\. .* is blocked by/);
});

test('while an agent is busy with one of its turns the lead isn\'t stuck, although every task waits for the Director', async () => {
  const key = await lead({ config: { look_turns: 0, stuck_minutes: 30 } });
  const { key: waits } = await ok(s.director('POST', '/api/tasks', { project: key, title: 'A new name', status: 'todo', needs_review: true }));
  assert.equal((await ask(key, 'ann')).task.key, waits);
  await ok(s.call('POST', `/api/tasks/${waits}/submit`, { summary: 'Done' }, 'ann'));
  await known(key);
  const choose = await ask(key, 'ann');
  assert.equal(choose.action, 'choose');
  // timeGoesBy leaves the turn as it is: as if its agent had been heard from just now.
  timeGoesBy(key, 1);
  const during = await ask(key, 'bob');
  assert.equal(during.action, 'wait', during.reason);
  assert.equal(during.reason, `Nothing can move: ${waits} is waiting for the Director to review it. ann is choosing what to build next.`);

  // What it chose is challenged and planned, however long that takes.
  await act(key, 'ann', choose, s);
  timeGoesBy(key, 1);
  assert.equal((await ask(key, 'ann')).action, 'wait', 'the choice came in just now');
  const challenge = await ask(key, 'bob');
  assert.equal(challenge.action, 'challenge');
  timeGoesBy(key, 1);
  assert.match((await ask(key, 'ann')).reason, /^Nothing can move: .* bob is challenging a bet\.$/);
  await act(key, 'bob', challenge, s);
  assert.deepEqual([(await ask(key, 'ann')).action, (await leadOf(key)).status], ['plan', 'running']);
});

test('a turn that came to nothing doesn\'t pause the lead at once, but only after stuck_minutes', async () => {
  const key = await lead({ config: { look_turns: 0, stuck_minutes: 30 } });
  const { key: waits } = await ok(s.director('POST', '/api/tasks', { project: key, title: 'A new name', status: 'todo', needs_review: true }));
  await ask(key, 'ann');
  await ok(s.call('POST', `/api/tasks/${waits}/submit`, { summary: 'Done' }, 'ann'));
  await known(key);
  const choose = await ask(key, 'ann');
  timeGoesBy(key, 1);
  await ok(s.call('POST', `/api/lead/turns/${choose.lead_turn.id}/answer`, { failed: 'It gave no JSON block' }, 'ann'));
  assert.equal((await ask(key, 'bob')).action, 'wait', 'ann can try again');
  s.app.kanban.q('UPDATE lead_turns SET ended_at = ? WHERE id = ?').run(new Date(Date.now() - 0.6 * HOUR).toISOString(), choose.lead_turn.id);
  assert.match((await ask(key, 'bob')).reason, /^Stuck for 30 minutes\. Nothing can move: .* is waiting for the Director to review it\.$/);
});

test('plans that change nothing don\'t pause the lead either while another agent is busy with one of its turns', async () => {
  const key = await lead({ config: { look_turns: 0 } });
  await known(key);
  await act(key, 'ann', await ask(key, 'ann'), s);
  const challenge = await ask(key, 'bob');
  assert.equal(challenge.action, 'challenge');
  await blocked(key);
  for (let i = 0; i < 3; i++) assert.equal((await ask(key, 'ann')).why, 'unblock');
  const { action, reason } = await ask(key, 'ann');
  assert.equal(action, 'wait', reason);
  assert.match(reason, /^Planned 3 times in a row without changing the board\. Stuck: .* is blocked by .* bob is challenging a bet\.$/);
  await ok(s.call('POST', `/api/lead/turns/${challenge.lead_turn.id}/answer`, { failed: 'It gave no JSON block' }, 'bob'));
  assert.match((await ask(key, 'ann')).reason, /^Planned 3 times in a row without changing the board, so more turns would only cost money\. Stuck: /);
});

// ------------------------------------------------------------------- resting

test('with nothing worth doing it rests longer each time, and adds no tasks', async () => {
  const key = await lead({ config: { look_turns: 1 } });
  const answers = { ...ANSWERS, look: () => ({ looked_into: 'Threads', findings: [], not_found: 'Anything new' }) };
  const slept = [];
  for (let i = 0; i < 5; i++) {
    assert.deepEqual(await play(key, { answers }), [`${i + 1} ann look`]);
    const turn = await ask(key, 'ann');
    assert.equal(turn.action, 'wait');
    assert.equal(turn.rest.why, 'nothing');
    assert.match(turn.reason, /Resting until \d{4}-\d\d-\d\d \d\d:\d\d UTC\. It looked 1 time and found nothing new that holds up/);
    assert.ok(turn.retry_after_seconds > 60, 'an open session needn\'t ask again soon');
    slept.push(hours(restsOf(key).at(-1)));
    timePasses(key);
  }
  assert.deepEqual(slept, [6, 12, 24, 48, 48]);
  assert.equal((await s.call('GET', `/api/tasks?project=${key}`)).body.length, 0);
  assert.equal(s.app.kanban.q("SELECT COUNT(*) AS n FROM activity WHERE project_id = ? AND action = 'loop_resting'").get(idOf(key)).n, 5, 'each rest is on the record once');
});

test('a report from a user is checked and chosen from at once; what came to nothing lets the rest go on', async () => {
  const key = await lead({ config: { look_turns: 0 } });
  await play(key);
  const [first] = restsOf(key);
  assert.equal(first.why, 'nothing');

  await report(key);
  const wrong = { ...ANSWERS, check_findings: (turn) => ({ checks: turn.findings.map((f) => ({ finding: f.ref, verdict: 'wrong', found: 'It goes through' })) }) };
  assert.deepEqual(await play(key, { answers: wrong }), ['2 bob check_findings']);
  assert.deepEqual(restsOf(key), [first], 'still the same rest');

  await report(key);
  const none = { ...ANSWERS, choose: () => ({ ranking: 'None', bets: [], not_picked: ['It'], nothing: 'One person, once' }) };
  assert.deepEqual(await play(key, { answers: none }), ['2 bob check_findings', '2 ann choose']);
  assert.deepEqual(restsOf(key), [first], 'and again');

  await report(key);
  const did = await play(key);
  assert.deepEqual(did.slice(0, 4), ['3 bob check_findings', '3 ann choose', '3 bob challenge', '- ann plan']);
  const [ended, after] = restsOf(key);
  assert.equal(ended.end_note, 'chose');
  assert.equal(after.in_a_row, 1, 'work was finished, so the next rest is short again');
});

test('a rest is not being stuck: the lead still runs after hours in which nothing happened', async () => {
  const key = await lead({ config: { look_turns: 0, stuck_minutes: 30 } });
  await play(key);
  const ago = new Date(Date.now() - 5 * HOUR).toISOString();
  s.app.kanban.q('UPDATE activity SET created_at = ? WHERE project_id = ?').run(ago, idOf(key));
  s.app.kanban.q('UPDATE project_loops SET resumed_at = ?, started_at = ? WHERE project_id = ?').run(ago, ago, idOf(key));
  for (const name of ['ann', 'bob']) assert.equal((await ask(key, name)).action, 'wait');
  assert.equal((await leadOf(key)).status, 'running');
  timePasses(key);
  assert.match((await leadOf(key)).now, /Its rest is over\. The next round starts when an agent asks/);
});

test('put work in To Do and it is done, during a rest too', async () => {
  const key = await lead({ config: { look_turns: 0 } });
  await play(key);
  await ok(s.director('POST', '/api/tasks', { project: key, title: 'Do this', status: 'todo' }));
  assert.match((await leadOf(key)).now, /^Building: 1 to do/);
  assert.deepEqual(await play(key), ['- ann implement', '- bob review']);
  assert.match((await leadOf(key)).now, /^Resting until/);
});

test('a changed brief, a resumed loop or somebody who asks for it ends the rest, and a new round starts', async () => {
  const key = await lead({ config: { look_turns: 1 } });
  const answers = { ...ANSWERS, look: () => ({ looked_into: 'Threads', findings: [], not_found: 'Anything new' }) };
  const later = () => new Promise((r) => setTimeout(r, 5));
  const wakes = {
    brief: () => ok(s.director('PATCH', `/api/projects/${key}/brief`, { users: `Teams of ${n++}` })),
    resumed: async () => {
      await ok(patchLoop(key, { status: 'paused' }));
      await later();
      await ok(patchLoop(key, { status: 'running' }));
    },
    asked: () => ok(patchLoop(key, { wake: true })),
  };
  for (const [name, wake] of Object.entries(wakes)) {
    await play(key, { answers });
    assert.equal((await ask(key, 'ann')).action, 'wait', name);
    await later();
    await wake();
    const turn = await ask(key, 'ann');
    assert.equal(turn.action, 'look', name);
    await act(key, 'ann', turn, s, answers);
  }
  assert.deepEqual(restsOf(key).map((r) => r.end_note), ['brief', 'asked', 'asked']);
});

test('when nothing of a choice got through, it rests before the next round instead of trying again at full price', async () => {
  const key = await lead({ config: { look_turns: 1 } });
  const drop = { ...ANSWERS, challenge: () => ({ ...ANSWERS.challenge(), verdict: 'drop', reason: 'It is there already' }) };
  assert.deepEqual(await play(key, { answers: drop }), ['1 ann look', '1 bob check_findings', '1 ann choose', '1 bob challenge']);
  assert.match((await ask(key, 'ann')).reason, /Nothing of the last choice came through: B-001 was dropped/);
  timePasses(key);
  assert.deepEqual((await play(key, { answers: drop })).slice(0, 1), ['2 ann look']);
  assert.deepEqual(restsOf(key).map((r) => r.in_a_row), [1, 2]);
});

test('looks that all fail are tried again after an hour', async () => {
  const key = await lead({ config: { look_turns: 1 } });
  await ask(key, 'bob');
  for (let i = 0; i < 6; i++) {
    const turn = await ask(key, 'ann');
    if (turn.action === 'wait') break;
    await ok(s.call('POST', `/api/lead/turns/${turn.lead_turn.id}/answer`, { failed: 'its CLI failed' }, 'ann'));
  }
  const [rest] = restsOf(key);
  assert.equal(hours(rest), 1);
  assert.match((await leadOf(key)).now, /Looking for evidence came to nothing: its CLI failed/);
});

test('nobody who can look is no reason to rest: the board says what is missing', async () => {
  const key = await lead({ config: { look_turns: 3 }, participants: [{ agent: 'ann', roles: ['plan'] }, { agent: 'bob', roles: ['review'] }] });
  const limited = (agent, isolated) => s.call('POST', `/api/projects/${key}/loop/next`, { agent, isolated }, agent);
  await limited('bob', ['read', 'run']);
  const turn = (await limited('ann', ['read'])).body;
  assert.equal(turn.action, 'wait');
  assert.equal(restsOf(key).length, 0);
  assert.match(turn.reason, /Nobody here can look for evidence/);
});

// ------------------------------------------------------------------- budgets

test('a used-up budget lets the running turn end, holds the next one until the period is over, and a higher one wakes it', async () => {
  const key = await lead({ config: { look_turns: 3, budget_tokens: 1000, budget_period: 'week' } });
  await ask(key, 'bob');
  const turn = await ask(key, 'ann');
  assert.equal(turn.action, 'look');
  await ok(s.call('POST', `/api/projects/${key}/usage`, { input_tokens: 900, output_tokens: 200, action: 'look' }, 'ann'));
  await act(key, 'ann', turn, s);
  for (const name of ['ann', 'bob']) {
    const held = await ask(key, name);
    assert.equal(held.action, 'wait');
    assert.equal(held.rest.why, 'budget');
    assert.equal(held.rest.until, periodOf('week').until);
    assert.match(held.reason, /The budget of this week is used up: 1100 of 1000 tokens/);
  }
  assert.equal(restsOf(key).length, 1);
  const { rest, spent, now } = await leadOf(key);
  assert.equal(rest.why, 'budget');
  assert.equal(spent.tokens, 1100);
  assert.match(now, /budget of this week/);

  await ok(patchLoop(key, { config: { budget_tokens: 5000 } }));
  assert.equal((await ask(key, 'bob')).action, 'check_findings');
  assert.ok(restsOf(key)[0].ended_at);
});

test('the next period starts without anybody doing anything', async () => {
  const key = await lead({ config: { look_turns: 1, budget_cost_usd: 1 } });
  await ask(key, 'bob');
  await ok(s.call('POST', `/api/projects/${key}/usage`, { cost_usd: 1.5 }, 'ann'));
  assert.match((await ask(key, 'ann')).reason, /The budget of this day is used up: \$1\.50 of \$1/);
  s.app.kanban.q('UPDATE usage_reports SET created_at = ? WHERE project_id = ?').run(new Date(Date.parse(periodOf('day').from) - 1000).toISOString(), idOf(key));
  assert.equal((await ask(key, 'ann')).action, 'look');
});

test('what was read from a cache is told beside the tokens, and no budget counts it', async () => {
  const key = await lead({ config: { look_turns: 1, budget_tokens: 1000 } });
  const { rests } = s.app.kanban;
  const config = () => s.app.kanban.loopConfig(s.app.kanban.loopRow(idOf(key)));
  const spent = () => rests.spent(idOf(key), config());
  const forBudget = () => s.app.kanban.tx(() => rests.forBudget(s.app.kanban.projectRow(key), config(), new Date().toISOString()));
  const usage = (body) => ok(s.call('POST', `/api/projects/${key}/usage`, body, 'ann'));

  assert.deepEqual(spent(), { period: 'day', ...periodOf('day'), minutes: 0, tokens: 0, cached_tokens: 0, cost_usd: 0 });
  // Yesterday's cached reads aren't today's.
  await usage({ input_tokens: 5, cached_tokens: 700 });
  s.app.kanban.q('UPDATE usage_reports SET created_at = ? WHERE project_id = ?').run(new Date(Date.parse(periodOf('day').from) - 1000).toISOString(), idOf(key));
  await usage({ input_tokens: 300, output_tokens: 100, cost_usd: 0.5 });
  assert.equal(spent().cached_tokens, 0);

  await usage({ input_tokens: 400, output_tokens: 199, cached_tokens: 40_000 });
  await usage({ cached_tokens: 2_345 });
  assert.deepEqual(spent(), { period: 'day', ...periodOf('day'), minutes: 0, tokens: 999, cached_tokens: 42_345, cost_usd: 0.5 });
  assert.equal(forBudget(), null);
  assert.deepEqual(restsOf(key), []);
  assert.equal((await ask(key, 'ann')).action, 'look');

  // One more token that isn't from a cache, and the budget is used up: by the tokens alone.
  await usage({ output_tokens: 1 });
  assert.ok(forBudget());
  assert.deepEqual(restsOf(key).map((r) => r.why), ['budget']);
  assert.match((await ask(key, 'bob')).reason, /The budget of this day is used up: 1000 of 1000 tokens \(budget_tokens\)/);
});

test('minutes count from handing out a turn until the same agent asks again, whoever it is and whatever it reports', async () => {
  const key = await lead({ config: { look_turns: 2, budget_minutes: 60 } });
  await ask(key, 'bob');
  const clock = (sql, ...args) => s.app.kanban.q(sql).run(...args, idOf(key));
  const today = Math.max(Date.parse(periodOf('day').from), Date.now() - 50 * 60_000);
  const turn = await ask(key, 'ann');
  clock('UPDATE lead_clock SET started_at = ? WHERE project_id = ?', new Date(today).toISOString());
  await act(key, 'ann', turn, s);
  const long = Math.round((Date.now() - today) / 60_000);
  assert.ok(Math.abs((await leadOf(key)).spent.minutes - long) <= 1, 'it still runs');
  assert.equal((await ask(key, 'ann')).action, 'look', 'less than an hour');
  // An agent that never came back counts for four hours at most, and what ran before midnight belongs to yesterday.
  clock("UPDATE lead_clock SET started_at = ?, ended_at = NULL WHERE project_id = ?", new Date(Date.now() - 9 * HOUR).toISOString());
  const { minutes } = (await leadOf(key)).spent;
  assert.ok(minutes <= 480, `${minutes}`);
  const [from, until] = ['2026-12-24T00:00:00', '2026-12-25T00:00:00'].map((t) => new Date(t).toISOString());
  assert.deepEqual(periodOf('day', new Date('2026-12-24T13:00:00')), { from, until });
  assert.deepEqual(periodOf('week', new Date('2026-12-27T23:59:00')), { from: new Date('2026-12-21T00:00:00').toISOString(), until: new Date('2026-12-28T00:00:00').toISOString() });
});

test('a turn\'s minutes end when its agent asks, is told to stop, leaves or is replaced, and not with the loop', async () => {
  const minutes = (key) => Math.round(s.app.kanban.rests.minutesOfTurns(idOf(key), new Date(0).toISOString()));
  const cases = {
    'asks again': async (key) => assert.equal((await ask(key, 'ann')).action, 'wait'),
    'asks after a pause': async (key) => {
      await ok(patchLoop(key, { status: 'paused' }));
      timeGoesBy(key, 0.1);
      assert.equal(minutes(key), 12, 'a pause lets the running turn go on, so it still counts');
      assert.equal((await ask(key, 'ann')).action, 'stop');
    },
    'asks after a stop': async (key) => {
      await ok(patchLoop(key, { status: 'stopped' }));
      assert.equal((await ask(key, 'ann')).action, 'stop');
    },
    leaves: async (key) => assert.deepEqual(await ok(s.call('POST', `/api/projects/${key}/loop/release`, {}, 'ann')), { released: false }),
    'is replaced': (key) => ok(s.director('POST', `/api/projects/${key}/loop/swap`, { from: 'ann', to: 'cy' })),
  };
  for (const [how, end] of Object.entries(cases)) {
    const key = await lead({ config: { look_turns: 0 } });
    await ok(s.director('POST', '/api/tasks', { project: key, title: 'Do', status: 'todo' }));
    const turn = await ask(key, 'ann');
    assert.equal(turn.action, 'implement');
    timeGoesBy(key, 0.1);
    await act(key, 'ann', turn, s);
    await end(key);
    const used = minutes(key);
    assert.ok(used >= 6 && used <= 12, `${how}: ${used}`);
    timeGoesBy(key, 3);
    assert.equal(minutes(key), used, how);
  }
});

test('a worker that ends after a turn tells the board, so that the turn doesn\'t go on counting', async () => {
  const key = await lead({ config: { look_turns: 0 } });
  await ok(s.director('POST', '/api/tasks', { project: key, title: 'Do', status: 'todo' }));
  const state = {};
  const seen = [];
  const w = createWorker({ ...parseBridgeArgs([key], {}), url: s.base, apiKey: '', waitSeconds: 0, repo: tmp }, files('leaves', { ann: { bin: 'ann', protocol: 'mcp', headless: ['{prompt}'] } }).ann, {
    log: () => {},
    buildMcpPrompt: () => 'Do it',
    run: async () => {
      seen.push(s.app.kanban.q('SELECT ended_at FROM lead_clock WHERE project_id = ?').all(idOf(key)).map((r) => r.ended_at));
      state.stopping = true; // Ctrl-C, which lets the turn end
      return { code: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal((await w.work(state)).ended, 'asked');
  assert.deepEqual(seen, [[null]]);
  assert.ok(s.app.kanban.q('SELECT ended_at FROM lead_clock WHERE project_id = ?').get(idOf(key)).ended_at);
});

test('closing the window of the bridge ends the turn at once, and hands its work back, also when nothing reads its output any more', async () => {
  const key = await lead({ config: { look_turns: 0 } });
  const repo = tempRepo();
  repo.commit({ 'a.txt': 'a' }, 'Start');
  await ok(s.director('PATCH', `/api/projects/${key}`, { repo_path: repo.dir, checks: [{ name: 'test', command: 'true', required: true }] }));
  const { key: task } = await ok(s.director('POST', '/api/tasks', { project: key, title: 'Do', status: 'todo' }));
  const file = path.join(tmp, 'window.json');
  fs.writeFileSync(file, JSON.stringify({ ann: { bin: process.execPath, protocol: 'mcp', pays: 'plan', headless: ['-e', 'setTimeout(() => {}, 60_000)', '{prompt}'] }, bob: { bin: process.execPath, protocol: 'mcp', pays: 'plan', roles: ['review'], headless: ['-e', '0', '{prompt}'] } }));
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', new URL('../scripts/loop-bridge.js', import.meta.url).pathname, key, '--url', s.base, '--agents', 'ann,bob', '--agents-file', file, '--enable', '--no-runner', '--wait', '1', '--poll', '1'], { env: { ...process.env, HOME: tmp }, cwd: tmp });
  let said = '';
  for (const out of [child.stdout, child.stderr]) out.on('data', (d) => (said += d));
  const gone = new Promise((r) => child.on('exit', r));
  const statusOf = async () => (await s.call('GET', `/api/tasks/${task}`)).body.status;
  try {
    for (let i = 0; (await statusOf()) !== 'in_progress' || !/implement/.test(said); i++) {
      assert.ok(i < 200, said);
      await new Promise((r) => setTimeout(r, 50));
    }
    // With the window, whatever read what it prints is gone too.
    for (const out of [child.stdout, child.stderr]) out.destroy();
    child.kill('SIGHUP');
    assert.equal(await gone, 0, 'not an error of its own');
    assert.equal(await statusOf(), 'todo', said);
    assert.ok(s.app.kanban.q('SELECT ended_at FROM lead_clock WHERE project_id = ?').get(idOf(key)).ended_at, said);
  } finally {
    child.kill('SIGKILL');
  }
});

test('one Ctrl-C through npm lets the bridge finish its turn, and the runner give back what it does', async () => {
  const key = await lead({ config: { look_turns: 0 } });
  const repo = tempRepo();
  repo.commit({ 'a.txt': 'a' }, 'Start');
  await ok(s.director('PATCH', `/api/projects/${key}`, { repo_path: repo.dir, verification: true, merge_queue: true, checks: [{ name: 'test', command: 'true', required: true }] }));
  await ok(s.director('POST', '/api/tasks', { project: key, title: 'Do', status: 'todo' }));
  const marks = path.join(tmp, 'marks');
  const file = path.join(tmp, 'ctrl-c.json');
  const turn = `const fs = require('node:fs'); fs.appendFileSync(${JSON.stringify(marks)}, 'begun '); setTimeout(() => fs.appendFileSync(${JSON.stringify(marks)}, 'finished '), 1500)`;
  fs.writeFileSync(file, JSON.stringify(Object.fromEntries(['ann', 'bob'].map((name) => [name, { bin: process.execPath, protocol: 'mcp', pays: 'plan', headless: ['-e', turn, '{prompt}'] }]))));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(npm_|KANBAN_|API_KEY)/i.test(k)));
  const cases = [
    [['loop', '--', key, '--url', s.base, '--agents', 'ann,bob', '--agents-file', file, '--poll', '1', '--wait', '1'], () => fs.existsSync(marks), /Stopping loop bridge after active turns finish/g],
    [['runner', '--', key, '--url', s.base, '--work-dir', path.join(tmp, 'ctrl-c')], (said) => /serving/.test(said), /Stopping…/g],
  ];
  for (const [args, ready, says] of cases) {
    // In a group of its own, as in a terminal. The signal goes to npm and to what it runs, and npm passes it on as well.
    const child = spawn('npm', ['run', '--silent', ...args], { cwd: path.resolve(import.meta.dirname, '..'), env, detached: true });
    let said = '';
    for (const out of [child.stdout, child.stderr]) out.on('data', (d) => (said += d));
    const gone = new Promise((r) => child.on('close', r));
    try {
      for (let i = 0; !ready(said); i++) {
        assert.ok(i < 200, said);
        await new Promise((r) => setTimeout(r, 50));
      }
      process.kill(-child.pid, 'SIGINT');
      // Where a shell stays in between (Ubuntu's does), npm says that Ctrl-C ended it, once all is done.
      assert.ok((await gone) === 0 || child.signalCode === 'SIGINT', said);
      assert.equal(said.match(says)?.length, 1, said);
    } finally {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {}
    }
  }
  const words = fs.readFileSync(marks, 'utf8').trim().split(' ');
  assert.equal(words.filter((w) => w === 'finished').length, words.filter((w) => w === 'begun').length);
});

test('without a budget nothing is counted against it, and a loop with a goal has neither rests nor a clock', async () => {
  const key = `GO${n++}`;
  await ok(s.director('POST', '/api/projects', { key, name: key, hands_off: true }));
  await ok(s.director('POST', `/api/projects/${key}/loop/start`, { goal: 'Done', participants: TWO, config: { budget_tokens: 1 } }));
  await ok(s.director('POST', '/api/tasks', { project: key, title: 'Do', status: 'todo' }));
  await ok(s.call('POST', `/api/projects/${key}/usage`, { input_tokens: 900 }, 'ann'));
  assert.equal((await ask(key, 'ann')).action, 'implement');
  for (const table of ['lead_rests', 'lead_clock', 'lead_turns']) assert.equal(s.app.kanban.q(`SELECT COUNT(*) AS n FROM ${table} WHERE project_id = ?`).get(idOf(key)).n, 0, table);
  assert.equal((await patchLoop(key, { budget_period: 'month' })).status, 400);

  // Somebody watches that one, so it pauses as it always did.
  await ok(s.call('POST', `/api/tasks/${(await s.call('GET', `/api/tasks?project=${key}`)).body[0].key}/submit`, { summary: 'Done' }, 'ann'));
  await act(key, 'bob', await ask(key, 'bob'), s);
  await blocked(key);
  await goesOut(key, 'ann', 3);
  timeGoesBy(key, 0.6);
  assert.match((await ask(key, 'bob')).reason, /^Stuck for 30 minutes/);
});

// ------------------------------------------------------------------- usage limits

test('a look for evidence names every agent that it waits for, and none that is away while another could take it', async () => {
  const key = await lead({ participants: [{ agent: 'ann', roles: ['plan'] }, { agent: 'cat', roles: ['plan'] }, { agent: 'bob', roles: ['review'] }], config: { look_turns: 1 } });
  await ask(key, 'bob');
  assert.match((await leadOf(key)).now, /The next look for evidence waits for ann or cat\./);
  await goesOut(key, 'ann', 3);
  assert.match((await leadOf(key)).now, /The next look for evidence waits for cat\./);
  await goesOut(key, 'cat', 3);
  assert.match((await ask(key, 'bob')).reason, /The next look for evidence waits for ann or cat\./);
});

test('when every agent is out of usage the lead rests until the first is back, and goes on by itself', async () => {
  const key = await lead({ config: { look_turns: 1 } });
  await ask(key, 'bob');
  const turn = await ask(key, 'ann');
  const out = (agent, inHours) => s.call('POST', `/api/projects/${key}/loop/resting`, { agent, until: new Date(Date.now() + inHours * HOUR).toISOString(), reason: 'usage limit reached' }, agent);
  await ok(s.call('POST', `/api/lead/turns/${turn.lead_turn.id}/answer`, { failed: 'it ran out of usage', out_of_usage: true }, 'ann'));
  await ok(out('ann', 3));
  assert.match((await ask(key, 'bob')).reason, /The next look for evidence waits for ann\. ann is out of usage until about \d{4}/, 'only ann may take the next step');
  assert.equal(restsOf(key).length, 0);
  await ok(out('bob', 100));
  await ok(out('bob', 100));
  const [rest] = restsOf(key);
  assert.equal(rest.why, 'usage');
  assert.equal(hours(rest), 3);
  const seen = await leadOf(key);
  assert.match(seen.now, /^Resting until .*Every agent is out of usage: ann until about .*, bob until about/);
  assert.deepEqual(seen.out_of_usage.map((o) => o.agent), ['ann', 'bob']);

  const again = await ask(key, 'ann');
  assert.equal(again.action, 'look');
  assert.ok(restsOf(key)[0].ended_at);
  assert.deepEqual((await leadOf(key)).out_of_usage.map((o) => o.agent), ['bob']);

  assert.equal((await out('zed', 1)).status, 409);
  assert.equal((await out('ann', 24 * 30)).status, 400);
  assert.equal((await s.call('POST', `/api/projects/${key}/loop/resting`, { until: 'soon' }, 'ann')).status, 400);
});

test('the time in a CLI\'s own message is read, and nothing is made up when there is none', () => {
  const at = new Date(2026, 11, 24, 2, 3, 15).getTime();
  const read = (said) => {
    const ms = resetAt(`Working…\n${said}\n`, undefined, at);
    return ms && new Date(ms).toString().slice(4, 21);
  };
  assert.equal(read('Individual quota reached. Resets in 107h12m3s.'), 'Dec 28 2026 13:15');
  assert.equal(read("You've hit your usage limit. Visit https://example.com or try again at 3:28 AM."), 'Dec 24 2026 03:28');
  assert.equal(read("You've hit your usage limit. Try again at Dec 28th, 2026 3:28 AM."), 'Dec 28 2026 03:28');
  assert.equal(read("You've hit your usage limit. Try again in 5 days 3 hours 20 minutes."), 'Dec 29 2026 05:23');
  assert.equal(read("You've hit your session limit · resets 1am (America/Los_Angeles)"), 'Dec 25 2026 01:00');
  assert.equal(read("You've hit your weekly limit · resets Jan 2, 9:30am"), 'Jan 02 2027 09:30');
  assert.equal(read(`Claude AI usage limit reached|${Math.floor(at / 1000) + 3600}`), 'Dec 24 2026 03:03');
  for (const none of ['usage limit reached. Try again later.', 'usage limit reached: try again in 900 days', 'usage limit reached. Try again in a while, 3 files changed', 'All good, resets in 2h']) assert.equal(read(none), null, none);
});

test('a worker whose CLI is out of usage says so, and rests as long as the CLI said', async () => {
  const key = await lead({ config: { look_turns: 0 } });
  await ok(s.director('POST', '/api/tasks', { project: key, title: 'Do', status: 'todo' }));
  const zed = path.join(tmp, 'zed.json');
  fs.writeFileSync(zed, JSON.stringify({ zed: { agent: 'ann', bin: process.execPath, protocol: 'mcp', headless: ['-e', "console.error(\"You've hit your usage limit. Try again in 2h30m\"); process.exit(1)", '{prompt}'] } }));
  const log = [];
  const state = {};
  const slept = [];
  const w = createWorker({ ...parseBridgeArgs([key, '--poll', '1'], {}), url: s.base, apiKey: '', waitSeconds: 0, repo: tmp }, loadAgents({ file: zed }).zed, {
    log: (m) => log.push(m),
    buildMcpPrompt: () => 'Do it',
    sleep: async (ms) => {
      slept.push(ms);
      state.stopping = true;
    },
  });
  await w.work(state);
  assert.match(log.join('\n'), /out of usage .*trying again in 151 min/);
  const [out] = (await leadOf(key)).out_of_usage;
  assert.equal(out.agent, 'ann');
  assert.ok(Math.abs(Date.parse(out.until) - Date.now() - 2.5 * HOUR) < 60_000);
});

// ------------------------------------------------------------------- the bridge

const files = (name, spec) => {
  const file = path.join(tmp, `${name}.json`);
  fs.writeFileSync(file, JSON.stringify(spec));
  return loadAgents({ file });
};

test('how a CLI pays is asked of the CLI itself, and is unknown when it doesn\'t say', async () => {
  const agents = loadAgents({ env: {} });
  const says = (stdout) => async () => ({ stdout, stderr: '' });
  const claude = (method) => howItPays(agents.claude, says(`{\n  "loggedIn": true,\n  "authMethod": "${method}"\n}`));
  assert.deepEqual(await Promise.all(['claude.ai', 'oauth_token', 'api_key', 'third_party', 'something new'].map(claude)), ['plan', 'plan', 'use', 'use', 'unknown']);
  assert.equal(await howItPays(agents.codex, says('Logged in using ChatGPT')), 'plan');
  assert.equal(await howItPays(agents.codex, says('API key configured - sk-…')), 'use');
  assert.equal(await howItPays(agents.codex, async () => { throw new Error('Not logged in'); }), 'unknown');
  assert.equal(await howItPays(agents.gemini, says('')), 'plan');
  assert.equal(await howItPays(agents.opencode, says('')), 'unknown');
  assert.deepEqual(capsFor(agents.codex), ['minutes', 'tokens'], 'it reports no dollars');
  assert.throws(() => files('pays', { zed: { bin: 'zed', headless: ['{prompt}'], pays: 'never' } }), /agents\.zed\.pays must be "plan"/);
  assert.equal(files('pays2', { opencode: { pays: 'plan' } }).opencode.pays, 'plan');
});

test('an agent that pays for each use gets no lead without a cap that can be reached, and hears how to set one', async () => {
  const agents = loadAgents({ env: {} });
  const key = async () => ({ stdout: '"authMethod": "api_key"  API key configured', stderr: '' });
  const refused = async (specs, config, ...words) => {
    const err = await assertCapped(specs, config, key).then(() => null, (e) => e);
    assert.ok(err, JSON.stringify(config));
    for (const w of words) assert.match(err.message, w);
  };
  await refused([agents.claude], {}, /claude pays for each use/, /--budget-cost 5 --per day/);
  await refused([agents.codex], { budget_cost_usd: 5 }, /codex pays for each use/, /--budget-tokens/, /doesn't report dollars/);
  await refused([agents.opencode], {}, /nobody can tell how opencode pays/, /"pays": "plan"/);
  await refused([agents.claude, agents.codex], { budget_cost_usd: 5 }, /codex/);
  for (const config of [{ budget_minutes: 60 }, { budget_tokens: 1e6 }, { max_tokens: 1e6 }]) await assertCapped([agents.claude, agents.codex], config, key);
  let patience = null;
  const words = await assertCapped([agents.codex], {}, async (bin, args, { timeout }) => ((patience = timeout), { stdout: 'API key configured - sk-secret-part', stderr: '' })).catch((e) => e.message);
  assert.equal(patience, 30_000, 'a CLI that hangs doesn\'t hold up the lead');
  assert.doesNotMatch(words, /sk-secret/, 'what the CLI said stays out of it');
});

test('npm run loop -- APP --lead starts a lead, joins one that runs without waking it, and refuses one without a cap', async () => {
  assert.deepEqual(parseBridgeArgs(['app', '--lead', '--budget-cost', '5', '--per', 'week', '--looks', '2'], {}).budgets, { budget_cost_usd: 5, budget_period: 'week', look_turns: 2 });
  const key = `BR${n++}`;
  await ok(s.director('POST', '/api/projects', { key, name: key, hands_off: true }));
  await ok(s.director('PATCH', `/api/projects/${key}/brief`, BRIEF));
  const cli = { bin: process.execPath, protocol: 'text', headless: ['-e', '0', '{prompt}'] };
  const run = async (pays, ...more) => {
    const log = [];
    const agents = files(`bridge-${n++}`, { zed: { ...cli, roles: ['plan'], pays }, yan: { ...cli, roles: ['review'], pays: 'plan' } });
    await runAgents({ ...parseBridgeArgs([key, '--agents', 'zed,yan', '--no-runner', '--once', '--lead', ...more], {}), url: s.base, waitSeconds: 0 }, { agents, log: (tag, m) => log.push(`${tag}: ${m}`) });
    return log.join('\n');
  };
  await assert.rejects(run('use'), /zed pays for each use/);
  assert.equal((await s.call('GET', `/api/projects/${key}/loop`)).body.status, 'idle', 'nothing was started');

  assert.match(await run('use', '--budget-minutes', '90'), /the lead of BR\d+ started/);
  const { config, participants, started_at: since } = (await s.call('GET', `/api/projects/${key}/loop`)).body;
  assert.equal(config.mode, 'lead');
  assert.equal(config.budget_minutes, 90);
  assert.equal(config.time_zone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  assert.deepEqual(participants.map((p) => p.agent), ['zed', 'yan']);

  // It has a cap now, so it needs none on the command line.
  s.app.kanban.rests.rest(s.app.kanban.projectRow(key), { note: 'Nothing', cycle: 1 }, new Date().toISOString());
  assert.match(await run('use'), /is running, and goes on/);
  const after = (await s.call('GET', `/api/projects/${key}/loop`)).body;
  assert.equal(after.started_at, since);
  assert.equal(after.config.budget_minutes, 90);
  assert.equal(restsOf(key)[0].ended_at, null, 'still resting');
});

test('a limit that can\'t be read is refused, not dropped', () => {
  for (const [option, ...value] of [['--budget-cost', '$5'], ['--budget-minutes', '4h'], ['--budget-tokens', '-1'], ['--budget-minutes', ''], ['--budget-cost'], ['--max-cost', 'Infinity'], ['--budget-cost', '--per', 'day']]) {
    assert.throws(() => parseBridgeArgs(['app', '--lead', option, ...value], {}), { message: `${option} needs a plain number, such as 5${value[0] ? `, not "${value[0]}"` : ''}.` });
  }
  assert.deepEqual(parseBridgeArgs(['app', '--budget-minutes', '0', '--budget-cost', '2.5'], {}).budgets, { budget_minutes: 0, budget_cost_usd: 2.5 });
  assert.throws(() => parseLeadArgs(['.', '--budget-cost', '5usd'], {}), (err) => err instanceof Stop && /--budget-cost needs a plain number/.test(err.message));
  for (const option of ['--turn-timeout', '--retry-minutes', '--wait', '--poll']) assert.throws(() => parseBridgeArgs(['app', option, '2h'], {}), /needs a plain number/);
  const { turnTimeoutMinutes, retryMinutes, waitSeconds, pollSeconds } = parseBridgeArgs(['app', '--turn-timeout', '0', '--retry-minutes', '0.5', '--wait', '600', '--poll', '3'], {});
  assert.deepEqual([turnTimeoutMinutes, retryMinutes, waitSeconds, pollSeconds], [90, 1, 60, 3]);
});

test('an option that the bridge doesn\'t know is refused, and so is one without its value', () => {
  const refused = (argv, message, env = {}) => assert.throws(() => parseBridgeArgs(argv, env), (err) => (assert.match(err.message, message), true), argv.join(' '));
  refused(['app', '--lead', '--budget-cost=5', '--per=day'], /^Unknown option: --budget-cost=5\. Write its value after a space: --budget-cost 5 \(npm run loop -- --help\)$/);
  refused(['app', '--max-cost=20'], /Unknown option: --max-cost=20/);
  refused(['app', '--budget-costs', '5'], /^Unknown option: --budget-costs \(npm run loop -- --help\)$/);
  refused(['app', '-x'], /Unknown option: -x/);
  refused(['app', '5'], /One project at a time: APP or 5\?/);
  refused(['app', '--agents', '--lead'], /--agents needs a value/);
  refused(['app', '--lead', '--per'], /--per needs a value/);
  assert.throws(() => parseLeadArgs(['.', '--budget-cost=5'], {}), /Unknown option: --budget-cost=5\. Write its value after a space: --budget-cost 5 \(npm run lead -- --help\)/);
  // An empty one says something: no key, though the environment has one.
  assert.equal(parseBridgeArgs(['app', '--api-key', ''], { KANBAN_API_KEY: 'k' }).apiKey, '');
  assert.equal(parseBridgeArgs(['-h'], {}).help, true);
});

test('without "--", npm keeps the options for itself, and then nothing starts', async () => {
  const dir = path.join(tmp, 'npm');
  fs.mkdirSync(dir);
  const scripts = path.resolve(import.meta.dirname, '../scripts');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0', scripts: { lead: `node ${JSON.stringify(path.join(scripts, 'lead.js'))}`, loop: `node ${JSON.stringify(path.join(scripts, 'loop-bridge.js'))}` } }));
  // Whoever is signed in to a registry of their own may have this. The login is made up.
  fs.writeFileSync(path.join(dir, 'npmrc'), 'email=ann@example.com\n//registry.example.com/:_auth=bWFkZTp1cA==\n');
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(npm_|KANBAN_|API_KEY)/i.test(k))), NPM_CONFIG_USERCONFIG: path.join(dir, 'npmrc'), KANBAN_URL: 'http://127.0.0.1:9' };
  // A folder that isn't there: also without the check, nothing would start. In a group of its own, so that all of it can be ended.
  const npm = (...args) => new Promise((resolve) => {
    const child = spawn('npm', ['run', ...args], { cwd: dir, env, detached: true });
    let said = '';
    for (const out of [child.stdout, child.stderr]) out.on('data', (d) => (said += d));
    const timer = setTimeout(() => process.kill(-child.pid, 'SIGKILL'), 20_000);
    child.on('close', (code) => (clearTimeout(timer), resolve(`${code === null ? 'hung' : code ? 'failed' : 'worked'}: ${said}`)));
  });
  const kept = await Promise.all([
    npm('lead', '--stop', '/nowhere/app'),
    npm('lead', '/nowhere/app', '--budget-cost=5', '--per=day'),
    npm('lead', '--budget-cost=5', '--', '/nowhere/app', '--looks', '2'),
    npm('lead', '/nowhere/app', '--max-cost=5'),
    npm('lead', '--email'),
    npm('lead', '--email=off'),
    npm('loop', 'app', '--lead', '--budget-cost', '5'),
    npm('loop', 'app', '--no-runner'),
  ]);
  for (const [i, names] of ['--stop', '--budget-cost, --per', '--budget-cost', '--max-cost', '--email', '--email', '--lead, --budget-cost', '--no-runner'].entries()) {
    const command = i < 6 ? 'lead' : 'loop';
    assert.ok(kept[i].startsWith('failed') && kept[i].includes(`Nothing was done, because npm kept ${names} for itself. Put "--" before the options: npm run ${command} -- `), kept[i]);
    assert.match(kept[i], new RegExp(`Then write "node scripts/${command === 'lead' ? 'lead' : 'loop-bridge'}\\.js" instead of "npm run ${command} --"`));
  }
  // Written as it should be, the address in the .npmrc is in nobody's way.
  const right = await Promise.all([npm('lead', '--', '/nowhere/app', '--budget-cost', '5'), npm('lead', '--', '--stop', '/nowhere/app'), npm('lead', '--', '--help'), npm('loop', '--', '--help')]);
  for (const [i, words] of [/There is no \/nowhere\/app/, /\/nowhere\/app/, /npm run lead -- <folder/, /npm run loop -- <PROJECT>/].entries()) {
    assert.match(right[i], words);
    assert.doesNotMatch(right[i], /npm kept|^hung/);
  }

  // Every option that the two commands name in their help. npm has a "key" of its own.
  const options = new Set(right.slice(2).join('\n').match(/(?<![\w-])--[a-z][a-z-]+/g));
  assert.ok(options.size > 45, [...options].join());
  for (const option of options) {
    if (option === '--key' || option === '--help') continue;
    const taken = { [`npm_config_${option.replace(/^--(no-)?/, '').replaceAll('-', '_')}`]: 'true' };
    assert.throws(() => parseBridgeArgs(['app'], taken), new RegExp(`npm kept ${option} for itself`));
    assert.throws(() => parseLeadArgs(['app'], taken), (err) => err instanceof Stop && err.message.includes(`npm kept ${option} for itself`));
  }
});

test('when somebody takes the limit away while the lead runs, an agent that pays for each use takes no more turns until there is one', async () => {
  const key = `BR${n++}`;
  await ok(s.director('POST', '/api/projects', { key, name: key, hands_off: true }));
  await ok(s.director('PATCH', `/api/projects/${key}/brief`, BRIEF));
  const cli = { bin: process.execPath, protocol: 'text', headless: ['-e', '0', '{prompt}'] };
  const agents = files(`capless-${n++}`, { zed: { ...cli, roles: ['plan'], pays: 'use' }, yan: { ...cli, roles: ['review'], pays: 'plan' } });
  const log = [];
  const state = {};
  let at = Date.now();
  const deps = { now: () => at, sleep: async (ms) => ((at += Math.max(ms, 240_000)), new Promise((r) => setTimeout(r, 2))) };
  const all = runAgents({ ...parseBridgeArgs([key, '--agents', 'zed,yan', '--no-runner', '--lead', '--budget-minutes', '90'], {}), url: s.base, waitSeconds: 0, notesDir: tmp }, { agents, state, deps, log: (tag, m) => log.push(`${tag}: ${m}`) });
  const until = async (what) => {
    for (let i = 0; !(await what()); i++) {
      assert.ok(i < 500, log.join('\n'));
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  const out = async () => (await leadOf(key)).out_of_usage.map((o) => `${o.agent}: ${o.why}`).join();
  const asked = () => JSON.parse(s.app.kanban.loopRow(idOf(key))?.seen ?? '{}');
  try {
    await until(() => asked().zed && asked().yan);
    assert.equal(await out(), '');
    await ok(patchLoop(key, { budget_minutes: 0 }));
    await until(async () => (await out()) === 'zed: uncapped');
    // The bridge tells the board first, and writes its line once the board has answered.
    await until(() => log.some((l) => l.startsWith('zed: it may cost money')));
    assert.match(log.join('\n'), /zed: it may cost money with each use, and the lead has no limit from a person .*To put that right: start the lead again with a limit.* or as soon as that is over/);
    const last = asked().zed;
    await until(() => at > Date.now() + 9 * HOUR);
    assert.equal(asked().zed, last, 'also after its longest rest');
    await ok(patchLoop(key, { budget_minutes: 60 }));
    await until(() => asked().zed > last);
    // A lead that is paused without a limit lets its agents go, like any other.
    await ok(patchLoop(key, { budget_minutes: 0 }));
    await until(async () => (await out()) === 'zed: uncapped');
    await ok(patchLoop(key, { status: 'paused' }));
    assert.deepEqual((await all).map((e) => e.ended), ['paused', 'paused']);
  } finally {
    state.stopping = true;
    await all;
  }
});

test('an agent that is signed in with a key while the lead runs takes no turns without a limit', async () => {
  const key = `BR${n++}`;
  const repo = tempRepo();
  repo.commit({ 'a.txt': 'a' }, 'Start');
  await ok(s.director('POST', '/api/projects', { key, name: key, hands_off: true, merge_queue: true, repo_path: repo.dir, checks: [{ name: 't', command: 'true', required: true }] }));
  await ok(s.director('PATCH', `/api/projects/${key}/brief`, BRIEF));
  for (let i = 0; i < 9; i++) await ok(s.director('POST', '/api/tasks', { project: key, title: `Do ${i}`, status: 'todo' }));
  // The reviewer works elsewhere, so nobody else moves the clock of this one.
  await ok(s.director('POST', `/api/projects/${key}/loop/start`, { mode: 'lead', participants: [{ agent: 'codex', roles: ['plan', 'implement'] }, { agent: 'bob', roles: ['review'] }] }));
  const PLAN = 'Logged in using ChatGPT';
  const KEY = 'Logged in using an API key - sk-…';
  const NOT = 'Not logged in';
  const MIN = 60_000;
  const state = {};
  const log = []; // [what the bridge said, when]
  const turns = []; // [how codex was signed in, when]
  let at = Date.now();
  let step = MIN;
  let takes = MIN; // a turn
  let login = PLAN;
  let changed = 0;
  const change = (to) => ((login = to), (changed = at));
  // Signed out during its first turn, and signed in again with a key before it is asked the second time.
  let asked = 0;
  const status = () => {
    if (login === NOT && turns.length === 1 && ++asked === 2) change(KEY);
    return login === NOT ? Promise.reject(Object.assign(new Error('status 1'), { stderr: login })) : Promise.resolve({ stdout: login, stderr: '' });
  };
  const deps = {
    now: () => at,
    sleep: async (ms) => ((at += Math.max(ms, step)), new Promise((r) => setTimeout(r, 1))),
    run: async () => {
      const out = { stdout: '', stderr: '', timedOut: false, slept: 0, code: 0 };
      turns.push([login, at]);
      at += takes;
      if (turns.length === 2) change(KEY); // While it works, without being signed out.
      if (turns.length > 1) return out;
      login = NOT;
      return { ...out, stderr: NOT, code: 1 };
    },
  };
  const exec = (bin, args) => (args.join(' ') === 'login status' ? status() : Promise.resolve({ stdout: 'kanban: configured', stderr: '' }));
  const all = runAgents({ ...parseBridgeArgs([key, '--agents', 'codex', '--no-runner'], {}), url: s.base, waitSeconds: 0, notesDir: tmp }, { agents: loadAgents({ env: {} }), exec, state, deps, log: (tag, m) => log.push([`${tag}: ${m}`, at]) });
  const until = async (what) => {
    for (let i = 0; !(await what()); i++) {
      assert.ok(i < 1000, log.slice(-20).map(([m]) => m).join('\n'));
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  const says = (what) => until(async () => ((await leadOf(key)).out_of_usage ?? []).some((o) => `${o.agent}: ${o.why}` === what));
  // The bridge tells the board first, and writes its line once the board has answered, so both are waited for.
  const toldSince = () => log.find(([m, when]) => /^codex: it may cost money/.test(m) && when >= changed);
  const told = () => (toldSince()[1] - changed) / MIN;
  const withKey = () => turns.filter(([how]) => how === KEY).map(([, when]) => (when - changed) / MIN);
  const longest = async () => {
    step = 4 * MIN;
    const from = at;
    await until(() => at > from + 9 * HOUR);
  };
  try {
    await says('codex: uncapped');
    await until(toldSince);
    assert.ok(told() <= 6, `it no longer says that it is signed out, ${told()} min after that was over`);
    await longest();
    assert.deepEqual(withKey(), [], 'also after its longest rest');

    // Signed in another way without being signed out: noticed within ten minutes, or after the turn that runs then.
    [step, takes] = [MIN, 4 * MIN];
    login = PLAN;
    await until(() => turns.length > 1 && login === KEY);
    await says('codex: uncapped');
    await until(toldSince);
    assert.ok(told() <= 15, `${told()} min`);
    await longest();
    assert.ok(withKey().every((when) => when <= 10), withKey().join());

    // One that can't say how it pays because it is signed out says that, and not that it needs a limit.
    login = NOT;
    await says('codex: signed_out');
    login = KEY;
    const none = withKey().length;
    await ok(patchLoop(key, { budget_minutes: 600 }));
    await until(() => withKey().length > none);
  } finally {
    state.stopping = true;
    await all;
  }
});

// ------------------------------------------------------------------- what people see

test('the Lead view says that it rests, until when and why, and lets a person wake it', () => {
  const base = { project: 'APP', mode: 'lead', status: 'running', now: 'Resting until 2026-12-24 17:00 UTC.', brief: { ready: true, parts: [] }, turns: [], out_of_usage: [], spent: { period: 'day', minutes: 61.2, tokens: 1_200_000, cost_usd: 3.456 } };
  const view = { participants: '', ago: () => 'now', fullDate: (d) => `on ${d}`, taskLink: (k) => k };
  const html = (extra) => leadHtml({ ...base, ...extra }, view);
  const resting = html({ rest: { why: 'nothing', note: 'Nothing was worth building: <b>x</b>', since: '', until: '2026-12-24T17:00:00.000Z' } });
  assert.match(resting, /Resting until <time datetime="2026-12-24T17:00:00\.000Z">on 2026-12-24T17:00:00\.000Z<\/time>/);
  assert.match(resting, /&lt;b&gt;x/);
  assert.match(resting, /data-lead-action="wake"/);
  assert.match(resting, /Used today: 61 minutes of turns, 1\.2M tokens, \$3\.46/);
  const spent = html({ rest: { why: 'budget', note: 'Used up', until: '2026-12-25T00:00:00.000Z' } });
  assert.doesNotMatch(spent, /data-lead-action="wake"/);
  assert.match(spent, /raise the budget in the Loop view/);
  const out = html({ now: 'Building: 1 to do.', out_of_usage: [{ agent: 'codex', until: '2026-12-24T11:28:00.000Z' }] });
  assert.match(out, /codex is out of usage until about/);
});
