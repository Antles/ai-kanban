// What each daily update says about the lead itself (KB-244): how much of the finished work repaired its own recent changes, how fast tasks get
// finished, and the scores of the exam that compares its versions. And that the records say where a bug came from.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { leadHtml } from '../public/lead.js';
import { mailOf, pageHtml } from '../src/update-page.js';
import { MAX_WORDS, wordsToRead } from '../src/updates.js';
import { startServer } from './helpers.js';

let s;
let n = 0;
before(async () => {
  s = await startServer();
});
after(() => s.close());

const DAY = 24 * 3_600_000;
const sql = (q, ...args) => s.app.kanban.q(q).run(...args);
const idOf = (key) => s.app.kanban.projectRow(key).id;
const ok = async (promise) => {
  const res = await promise;
  assert.ok(res.status < 300, `${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
};
const refused = async (promise, status, why) => {
  const res = await promise;
  assert.equal(res.status, status, JSON.stringify(res.body));
  assert.match(res.body.error, why);
};
async function lead({ started = '2026-01-01T00:00:00.000Z' } = {}) {
  const key = `PC${++n}`;
  await ok(s.director('POST', '/api/projects', { key, name: 'Water log', hands_off: true, checks: [{ name: 'test', command: 'true', required: true }] }));
  await ok(s.director('PATCH', `/api/projects/${key}/brief`, { users: 'People who drink too little', value: 'Logging takes a second' }));
  await ok(s.director('POST', `/api/projects/${key}/loop/start`, { mode: 'lead', participants: [{ agent: 'ann', roles: ['plan', 'implement'] }, { agent: 'bob', roles: ['review'] }], config: { look_turns: 0, time_zone: 'UTC' } }));
  sql("DELETE FROM activity WHERE project_id = ? AND action = 'loop_started'", idOf(key));
  loop(key, 'loop_started', {}, started);
  return key;
}
const loop = (key, action, detail, at) => sql("INSERT INTO activity (project_id, actor, action, detail, created_at) VALUES (?, 'x', ?, ?, ?)", idOf(key), action, JSON.stringify(detail), at);
const on = (day, time = '12:00') => `2026-01-${String(day).padStart(2, '0')}T${time}:00.000Z`;
// A task that was finished then.
async function finished(key, at, extra = {}) {
  const t = await ok(s.director('POST', '/api/tasks', { project: key, title: `Work ${++n}`, status: 'todo', ...extra }));
  await ok(s.director('POST', `/api/tasks/${t.key}/move`, { status: 'done' }));
  sql('UPDATE tasks SET completed_at = ? WHERE project_id = ? AND number = ?', at, idOf(key), t.number);
  sql("UPDATE activity SET created_at = ? WHERE task_id = ?", at, t.id);
  return t.key;
}
const ranOn = (key, ...days) => days.forEach((d) => sql('INSERT OR IGNORE INTO lead_days (project_id, day) VALUES (?, ?)', idOf(key), on(d).slice(0, 10)));
// Days that are over are kept as they were when somebody first asked, so each look here makes them anew.
const update = async (key, day, query = '') => sql('UPDATE lead_days SET data = NULL WHERE project_id = ?', idOf(key)) && ok(s.call('GET', `/api/projects/${key}/updates/${typeof day === 'number' ? on(day).slice(0, 10) : day}${query}`));
const numbers = (u) => (u.sections.find((x) => x.id === 'numbers')?.items ?? []).map((i) => i.text);

test('an agent that makes a bug in a project with a lead is asked for its cause, and is never refused', async () => {
  const key = await lead();
  const cause = await finished(key, on(5));
  const bug = (extra = {}, call = s.call) => ok(call('POST', '/api/tasks', { project: key, title: 'It broke', type: 'bug', ...extra }, 'ann'));
  const asks = (t) => (t.warnings ?? []).filter((w) => /^caused_by is missing: .*git blame.*"older".*"unknown"/.test(w)).length;
  const bare = await bug();
  assert.equal(asks(bare), 1);
  assert.equal(asks(await ok(s.call('POST', '/api/tasks', { project: key, title: 'Work' }, 'ann'))), 0, 'only for a bug');
  assert.equal(asks(await ok(s.director('POST', '/api/tasks', { project: key, title: 'It broke', type: 'bug' }))), 0, 'a person is not asked');
  await ok(s.director('POST', '/api/projects', { key: `${key}N`, name: 'x' }));
  assert.equal(asks(await ok(s.call('POST', '/api/tasks', { project: `${key}N`, title: 'It broke', type: 'bug' }, 'ann'))), 0, 'without a lead as before');
  for (const [given, kept] of [[cause, cause], ['older', 'older'], ['Unknown', 'unknown']]) {
    const t = await bug({ caused_by: given });
    assert.deepEqual([t.caused_by, asks(t), (await ok(s.call('GET', `/api/tasks/${t.key}`))).caused_by], [kept, 0, kept]);
  }
  assert.equal(asks(await s.rpc('create_task', { project: key, title: 'It broke', type: 'bug' }, 'ann')), 1, 'over MCP too');

  // It can be said later, and changed: one of them at a time.
  const set = async (value) => (await ok(s.call('PATCH', `/api/tasks/${bare.key}`, { caused_by: value }, 'ann'))).caused_by;
  assert.deepEqual([await set('older'), await set(cause), await set('unknown'), await set(null)], ['older', cause, 'unknown', undefined]);
  await refused(s.call('PATCH', `/api/tasks/${bare.key}`, { caused_by: 'nobody' }, 'ann'), 404, /nobody/i);

  // Whoever fixed one that the board made knows it by then.
  await ok(s.call('PATCH', `/api/tasks/${bare.key}`, { status: 'todo' }, 'ann'));
  await ok(s.call('POST', `/api/tasks/${bare.key}/claim`, {}, 'ann'));
  assert.equal(asks(await ok(s.call('POST', `/api/tasks/${bare.key}/submit`, { summary: 'Fixed', checks: [{ name: 'test', passed: true }] }, 'ann'))), 1);
});

test('a bug that is older than all finished work counts as recorded on the scoreboard', async () => {
  const key = await lead();
  const work = (await ok(s.call('POST', '/api/tasks', { project: key, title: 'Work', status: 'todo' }, 'ann'))).key;
  await ok(s.call('POST', `/api/tasks/${work}/claim`, {}, 'ann'));
  await ok(s.call('POST', `/api/tasks/${work}/submit`, { summary: 'did it', checks: [{ name: 'test', passed: true }] }, 'ann'));
  await ok(s.call('POST', `/api/tasks/${work}/review`, { verdict: 'accept', feedback: 'fine' }, 'bob'));
  const escaped = async () => (await ok(s.call('GET', `/api/projects/${key}/scoreboard`))).agents.find((a) => a.agent === 'ann').escaped_bugs;
  const { key: bug } = await ok(s.call('POST', '/api/tasks', { project: key, title: 'It broke', type: 'bug', caused_by: 'unknown' }, 'ann'));
  assert.equal(await escaped(), null, 'nobody knows');
  await ok(s.call('PATCH', `/api/tasks/${bug}`, { caused_by: 'older' }, 'ann'));
  assert.equal(await escaped(), 0);
});

test('the share counts finished tasks whose cause was finished in the seven days before', async () => {
  const key = await lead();
  const old = await finished(key, on(2, '11:00'));
  const recent = await finished(key, on(5));
  const repair = (cause, at = on(9)) => finished(key, at, { type: 'bug', ...(cause && { caused_by: cause }) });
  const first = await repair(recent);
  await repair(old); // seven days and an hour
  await repair('older');
  await repair('unknown');
  await repair(null);
  await finished(key, on(9));
  ranOn(key, 9);
  const { pace } = await update(key, 9);
  assert.deepEqual([pace.finished, pace.repairs, pace.repaired, pace.share, pace.unknown], [6, 1, [first], 0.167, 2]);
  const u = await update(key, 9);
  assert.equal(numbers(u)[0], "1 of 6 (17%) finished tasks repaired the lead's own changes of the 7 days before. 2 bugs don't say where they came from. Tasks finished per hour: 0.25.");
  assert.deepEqual(u.sections.at(-1).items[0].refs, [{ label: first, task: first }]);

  // Opened again since, and finished once more after the repair: it was finished before it all the same.
  sql("INSERT INTO activity (project_id, task_id, task_key, actor, action, detail, created_at) SELECT project_id, id, ?, 'x', 'moved', '{\"changes\":{\"status\":[\"review\",\"done\"]}}', ? FROM tasks WHERE project_id = ? AND number = ?", recent, on(5), idOf(key), Number(recent.split('-')[1]));
  sql('UPDATE tasks SET completed_at = ? WHERE project_id = ? AND number = ?', on(12), idOf(key), Number(recent.split('-')[1]));
  assert.equal((await update(key, 9)).pace.repairs, 1);
});

test('time in which the lead was paused, was not started yet or the computer slept does not count for tasks per hour', async (t) => {
  const key = await lead({ started: on(9, '06:00') });
  ranOn(key, 9);
  for (const at of ['07:00', '08:00', '09:00', '20:00']) await finished(key, on(9, at));
  const pace = async () => (({ hours, per_hour }) => [hours, per_hour])((await update(key, 9)).pace);
  assert.deepEqual(await pace(), [18, 0.22], 'from the start on');
  // By a person until 14:00, and by itself from 16:00 on.
  loop(key, 'loop_updated', { status: 'paused' }, on(9, '10:00'));
  loop(key, 'loop_updated', { status: 'running' }, on(9, '14:00'));
  loop(key, 'loop_paused', { reason: 'Stuck' }, on(9, '16:00'));
  assert.deepEqual(await pace(), [6, 0.5], 'and what somebody finished during the pause is no part of the rate');
  // Asleep from half past six to half past eight, and in a part of the pause, which is not taken off twice.
  const { awake } = s.app.kanban;
  const was = awake.naps;
  t.after(() => (awake.naps = was));
  awake.naps = [...was, { from: Date.parse(on(9, '06:30')), to: Date.parse(on(9, '08:30')) }, { from: Date.parse(on(9, '11:00')), to: Date.parse(on(9, '13:00')) }];
  assert.deepEqual(await pace(), [4, 0.75]);
  // Hardly any time is no measure of anything.
  awake.naps = [...was, { from: Date.parse(on(9, '06:30')), to: Date.parse(on(9, '15:45')) }];
  assert.deepEqual(await pace(), [0.8, null]);
  assert.doesNotMatch(numbers(await update(key, 9))[0], /per hour/);
  assert.equal((await update(key, 9)).pace.finished, 4);
});

test('the line stands beside that of the day before: as data, in the Lead view, as a page and in the email', async () => {
  const key = await lead();
  const cause = await finished(key, on(7));
  for (let i = 0; i < 3; i++) await finished(key, on(8), i ? {} : { type: 'bug', caused_by: cause });
  for (let i = 0; i < 6; i++) await finished(key, on(9), i < 4 ? { type: 'bug', caused_by: cause } : {});
  ranOn(key, 8, 9);
  const u = await update(key, 9);
  assert.deepEqual(u.pace.before, { says: 'The day before', from: '2026-01-08', to: '2026-01-08', finished: 3, repairs: 1, share: 0.333, unknown: 0, hours: 24, per_hour: 0.13 });
  const said = "4 of 6 (67%) finished tasks repaired the lead's own changes of the 7 days before. Tasks finished per hour: 0.25. The day before: 1 of 3 (33%), 0.13 per hour.";
  assert.deepEqual(numbers(u), [said]);
  assert.equal(u.exam, undefined);
  const inHtml = said.replaceAll("'", '&#39;');
  const page = await ok(s.call('GET', `/api/projects/${key}/updates/2026-01-09/page.html`));
  assert.ok(page.includes(inHtml), 'the page');
  assert.ok(pageHtml(u).includes(inHtml));
  const mail = mailOf(u);
  assert.ok(mail.text.includes(said) && mail.html.includes(inHtml), 'the email');
  const view = { participants: '', ago: () => 'now', fullDate: (d) => d, taskLink: (k) => k, updates: { shown: u, days: [] } };
  assert.ok(leadHtml(await ok(s.call('GET', `/api/projects/${key}/lead`)), view).replaceAll('&#39;', "'").includes(said), 'the Lead view');

  // The first day has nothing beside it. After a break it is the last day on which the lead ran, and a stretch has as many days before it.
  assert.equal((await update(key, 8)).pace.before, undefined);
  ranOn(key, 12);
  await finished(key, on(12));
  assert.match(numbers(await update(key, 12))[0], /^None of 1 finished task repaired .* On 2026-01-09: 4 of 6 \(67%\), 0\.25 per hour\.$/);
  const stretch = await update(key, 12, '?from=2026-01-10');
  assert.deepEqual([stretch.pace.finished, stretch.pace.before.says, stretch.pace.before.finished], [1, 'The 3 days before', 10]);
  // A day on which it ran and finished nothing.
  ranOn(key, 13);
  assert.match(numbers(await update(key, 13))[0], /^No task was finished in 24 hours\. The day before: 0 of 1, 0\.04 per hour\.$/);
});

test('on a day with much to say the line is shorter, and it is there', async () => {
  const key = await lead();
  const cause = await finished(key, on(8));
  const long = 'which is a long story that goes on and on for as long as anybody lets it, with every detail that nobody asked for'.repeat(2);
  for (let i = 0; i < 20; i++) {
    const t = await finished(key, on(9), { title: `Change ${i} ${long}`.slice(0, 190), type: 'bug', ...(i && { caused_by: cause }) });
    sql('UPDATE tasks SET handoff = ? WHERE project_id = ? AND number = ?', JSON.stringify({ untested: `Not ${i}: ${long}` }), idOf(key), Number(t.split('-')[1]));
  }
  ranOn(key, 8, 9);
  const u = await update(key, 9);
  assert.ok(wordsToRead(u) <= MAX_WORDS, `${wordsToRead(u)}`);
  assert.match(numbers(u)[0], /19 of 20 \(95%\).*0\.83.*The day before: 0 of 1/);
});

// ------------------------------------------------------------------ the exam

const CASES = 'c0ffee'.repeat(4);
const version = (commit, found, extra = {}) => ({ commit, runs: 3, found: { mean: found, spread: 0.58 }, missed: { mean: 10 - found, spread: 0.58 }, false_alarms: { mean: 1.67, spread: 0.5 }, minutes: 70, tokens: 600_000, ...extra });
const send = (key, versions, extra = {}, agent = 'claude') => s.call('POST', `/api/projects/${key}/exams`, { cases: CASES, scoring: '1', versions, ...extra }, agent);
const [OLD, NEW, NEXT] = ['a', 'b', 'c'].map((c) => c.repeat(40));

test('a score that was sent in stands in the update of that day, with the last version, the spread and the cost', async () => {
  const key = await lead();
  await ok(s.call('POST', `/api/projects/${key}/loop/next`, { agent: 'bob', isolated: true }, 'bob'));
  const none = await update(key, 'latest');
  assert.equal(none.exam, undefined);
  assert.doesNotMatch(JSON.stringify(none), /exam/i, 'without one nothing is said about it');

  const res = await send(key, [version(OLD, 5), version(NEW, 6.33, { cost_usd: 1.5 })]);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const u = await update(key, 'latest');
  const said = 'Exam of version bbbbbbbbbb, 3 runs: 6.3 (spread 0.6) of 10 faults found, 1.7 (spread 0.5) false alarms. The last version, aaaaaaaaaa: 5 (spread 0.6) of 10 faults found, 1.7 (spread 0.5) false alarms. The exam cost 2 h 20 min of agents\' work, 1.2 million tokens, $1.50 as the agents report it.';
  assert.equal(numbers(u).at(-1), said);
  assert.deepEqual([u.exam.commit, u.exam.found, u.exam.against.commit, u.exam.against.found, u.exam.cost], [NEW, { mean: 6.33, spread: 0.58 }, OLD, { mean: 5, spread: 0.58 }, { versions: 2, minutes: 140, tokens: 1_200_000, cost_usd: 1.5 }]);
  assert.ok(mailOf(u).text.includes(said));
  assert.ok((await ok(s.call('GET', `/api/activity?project=${key}`))).some((a) => a.action === 'exam_scored' && a.actor === 'claude'));

  // Sent twice, it is there once and costs once. With a saved score of the old version, only the new one is new.
  assert.deepEqual([(await send(key, [version(OLD, 5), version(NEW, 6.33, { cost_usd: 1.5 })])).status, (await update(key, 'latest')).exam.cost.minutes], [200, 140]);
  const more = await ok(send(key, [version(OLD, 5), version(NEXT, 7)]));
  assert.deepEqual([more.added, more.results[0].against.commit], [1, OLD], 'beside the version that it was sent with');
  assert.equal((await ok(s.call('GET', `/api/projects/${key}/exams`))).results.length, 3);

  // An agent whose CLI counts no tokens: the cost says that they are missing, and sent twice it is still there once.
  const uncounted = version('d'.repeat(40), 7, { tokens: null });
  assert.deepEqual([(await ok(send(key, [uncounted]))).added, (await ok(send(key, [uncounted]))).added], [1, 0]);
  const partly = await update(key, 'latest');
  assert.deepEqual(partly.exam.cost, { versions: 4, minutes: 280, tokens: 1_800_000, cost_usd: 1.5, uncounted: 1 });
  assert.match(numbers(partly).at(-1), /1\.8 million tokens, \$1\.50 as the agents report it\. Not in it: the tokens of 1 version, which nobody counted\.$/);

  // That was today: the update of another day has none of it.
  ranOn(key, 9);
  assert.equal((await update(key, 9)).exam, undefined);
});

test('scores on other cases, or counted in another way, are not put beside each other', async () => {
  const key = await lead();
  const against = async (versions, extra) => (await ok(send(key, versions, extra))).results.at(-1).against?.commit ?? null;
  assert.equal(await against([version(OLD, 5)]), null);
  assert.match(numbers(await update(key, 'latest')).at(-1), /No earlier version was scored on the same cases\./);
  assert.equal(await against([version(NEW, 6)], { cases: 'beef'.repeat(4) }), null);
  assert.equal(await against([version(NEW, 6)], { scoring: '2' }), null);
  assert.equal(await against([version(NEW, 6)]), OLD);
});

test('an exam while the lead is paused has an update to stand in, and only whole numbers of a lead are taken', async () => {
  const key = await lead();
  await ok(s.director('PATCH', `/api/projects/${key}/loop`, { status: 'paused' }));
  await refused(s.call('GET', `/api/projects/${key}/updates/latest`), 404, /has no update yet/);
  for (const [versions, extra, why] of [
    [[], {}, /at least one version/],
    [[version(OLD, 5, { runs: 1 })], {}, /versions\[0\]\.runs/],
    [[version(OLD, 5, { found: { mean: 5 } })], {}, /versions\[0\]\.found\.spread is required/],
    [[version(OLD, 5, { tokens: undefined })], {}, /versions\[0\]\.tokens is required/],
    [[version('the newest', 5)], {}, /versions\[0\]\.commit must be the commit/],
    [[version(OLD, 5), version(OLD, 6)], {}, /there twice/],
    [[version(OLD, 5)], { cases: 'the case about the parser' }, /cases must be the hash/],
  ]) await refused(send(key, versions, extra), 400, why);
  await ok(send(key, [version(OLD, 5)]));
  assert.match(numbers(await update(key, 'latest')).at(-1), /^Exam of version aaaaaaaaaa/);
  await ok(s.director('POST', '/api/projects', { key: `${key}N`, name: 'x' }));
  await refused(send(`${key}N`, [version(OLD, 5)]), 409, /has no lead/);
});
