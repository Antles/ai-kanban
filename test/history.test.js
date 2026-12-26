// Findings that fixed rules count in the board's own records (src/history.js).
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { HISTORY_RULES, waited } from '../src/history.js';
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
    const lesson = s.app.kanban.q('SELECT * FROM lessons WHERE project_id = ?').get(id(key));
    lessons.mark(lesson, row, 'shown');
    s.app.kanban.q('UPDATE lessons SET shown = shown + 1 WHERE id = ?').run(lesson.id);
    lessons.saw(id(key), rule, { taskId: row, by: 'bob' });
    s.app.kanban.q("UPDATE lesson_tasks SET at = ? WHERE lesson_id = ? AND task_id = ? AND kind = 'recurred'").run(ago(day), lesson.id, row);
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
  replanned: [/^3 tasks needed a new plan or were given up on, because agents could not finish them\. 0 of them were given up on\./, /^It needed a new plan: handed back 4 times/],
  bugs: [/^3 bugs came from work that had been finished, while 3 tasks were finished/, /^Caused by HI\w+-\d+, which was finished: It crashes$/],
  stuck: [/^A run paused 2 times because/, /^Paused: Stuck for 30 minutes/],
  check: [/^It failed 3 times on 3 tasks/, /^"npm test" failed, and the agent had said that it passed/],
  lesson: [/^Lesson L-1 came up again on 3 tasks that had it in the briefing: Test the empty list too\n/, /^Lesson L-1 was in the briefing, and bob raised it again\.$/],
  review_wait: [/^5 of 5 submissions waited more than an hour for a review, about 5 hours in the middle case\. 0 of them had no review yet\./, /the review came 5 hours later/],
  runner_wait: [/^5 of 5 jobs for the runner took more than an hour from when it was asked\. 0 of them weren't done yet\./, /done with it 4 hours after/],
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

// The same questions to every rule (the answers are in section 5 of docs/design/lead.md).
test('every rule: what happened long ago stays there, whatever happens to its tasks today', async () => {
  for (const [rule, { least }] of Object.entries(HISTORY_RULES)) {
    const key = await project();
    const tasks = [];
    for (let i = 0; i < least * 2; i++) tasks.push((await CASES[rule](key, 45 + i)) ?? (await task(key)));
    // One of everything that is no trouble by itself, on each of its tasks.
    for (const [i, t] of tasks.entries()) {
      const day = 1 + (i % 3);
      log(key, 'commented', ago(day, 2), { task: t });
      log(key, 'claimed', ago(day, 2), { task: t });
      log(key, 'submitted', ago(day, 1.5), { task: t });
      log(key, 'reviewed', ago(day, 1), { task: t, actor: 'bob', verdict: 'changes_requested', round: 1, feedback: 'Something else' });
      s.app.kanban.q('UPDATE tasks SET updated_at = ? WHERE id = ?').run(ago(day), s.app.kanban.taskRow(t).id);
    }
    s.app.kanban.q('UPDATE lessons SET updated_at = ? WHERE project_id = ?').run(ago(1), id(key));
    assert.deepEqual((await read(key)).added, [], `${rule}: ${JSON.stringify((await found(key)).map((f) => f.claim))}`);
    for (let i = 0; i < least; i++) await CASES[rule](key, 1 + i);
    const f = await only(key);
    assert.equal(new Set(f.sightings.map((x) => x.task ?? x.at)).size, least, `${rule} counts only what is new`);
  }
});

test('every rule: cases of two projects are added up only where they are the same trouble', async () => {
  for (const [rule, { least }] of Object.entries(HISTORY_RULES)) {
    const [a, b, quiet, key] = [await project(), await project(), await project(), await project()];
    await s.director('PATCH', `/api/projects/${key}`, { user_projects: [a, b, quiet] });
    for (let i = 0; i < least - 1; i++) await CASES[rule](a, 1 + i);
    await CASES[rule](b, 5);
    const { added } = await read(key);
    // A check or a lesson is one project's own, also when another has one of the same name or number.
    const own = ['check', 'lesson'].includes(rule);
    assert.equal(added.length, own ? 0 : 1, rule);
    if (own) await CASES[rule](a, 4);
    const f = own ? await only(key) : (await found(key))[0];
    assert.equal(f.affects, `Agents in ${own ? a : `${a}, ${b}`}, who use what this project makes`, 'only those that have the trouble');
    assert.deepEqual(f.claim.match(/^HI\w+(?=: )/gm), own ? [a] : [a, b], rule);
    assert.equal(f.title.endsWith(` (in ${a})`), own, f.title);
    if (!own) continue;
    // Compared over time, it is that project's work that counts.
    log(a, 'submitted', ago(2), { task: await task(a) });
    for (let i = 0; i < 3; i++) log(b, 'submitted', ago(2), { task: await task(b) });
    const { rule: name } = s.app.kanban.findings.row(id(key), f.ref);
    const { after: now } = s.app.kanban.history.compare(s.app.kanban.projectRow(key), name, { after: { from: ago(20), to: ago(0) } });
    assert.deepEqual([now.count, now.submitted], [3, 1], name);
    assert.equal(s.app.kanban.history.tally(s.app.kanban.projectRow(key), name).count, 3);
  }
});

test('every rule about tasks: one task again and again is one case', async () => {
  const again = {
    sent_back: (key, t, day) => log(key, 'reviewed', ago(day), { task: t, actor: 'bob', verdict: 'changes_requested', round: day, feedback: 'The test is missing' }),
    replanned: (key, t, day) => log(key, 'escalated', ago(day), { task: t, actor: 'system', reason: 'handed back 4 times' }),
    check: (key, t, day) => log(key, 'verify_failed', ago(day), { task: t, actor: 'runner', failed: ['npm test'] }),
    lesson: (key, t) => s.app.kanban.lessons.saw(id(key), 'Test the empty list too', { taskId: s.app.kanban.taskRow(t).id, by: 'bob' }),
  };
  for (const [rule, more] of Object.entries(again)) {
    const key = await project();
    const t = await CASES[rule](key, 8);
    for (let day = 1; day <= 7; day++) more(key, t, day);
    assert.deepEqual((await read(key)).added, [], rule);
  }
  // What pauses twice may be one run.
  const key = await project();
  s.app.kanban.q("INSERT INTO loop_runs (project_id, status, started_at) VALUES (?, 'running', ?)").run(id(key), ago(9));
  for (const day of [2, 1]) await CASES.stuck(key, day);
  assert.match((await only(key)).claim, /^A run paused 2 times/);
});

test('a lesson that came up again is told with when that was and who said so', async () => {
  const key = await project({ checks: [{ name: 'unit', command: 'npm test' }] });
  const { lessons } = s.app.kanban;
  const rowOf = async () => s.app.kanban.taskRow(await task(key));
  // The board's own way: the runner fails the check on three tasks, which makes the lesson. Then it is in the briefing of three more.
  for (let i = 0; i < 3; i++) lessons.sawCheckFail(await rowOf(), 'unit');
  const told = [];
  for (let i = 0; i < 3; i++) {
    const row = await rowOf();
    assert.equal(lessons.forTask(row, { claim: true }).length, 1);
    lessons.sawCheckFail(row, 'unit');
    lessons.sawCheckFail(row, 'unit');
    told.push(row.id);
  }
  assert.deepEqual((await read(key)).added, [], 'all of it today');
  const rows = () => s.app.kanban.q("SELECT task_id, at, by FROM lesson_tasks WHERE kind = 'recurred' AND task_id IN (SELECT id FROM tasks WHERE project_id = ?) ORDER BY task_id").all(id(key));
  assert.deepEqual(rows().map((r) => [r.task_id, r.by]), told.map((t) => [t, 'runner']));
  assert.ok(rows().every((r) => Date.now() - Date.parse(r.at) < 60_000));
  s.app.kanban.q("UPDATE lesson_tasks SET at = ? WHERE kind = 'recurred' AND task_id = ?").run(ago(3), told[0]);
  const f = await only(key);
  assert.ok(f.sightings.every((x) => x.quote === 'Lesson L-1 was in the briefing, and the runner found the same again.'), JSON.stringify(f.sightings));

  // From before this was written down, nobody can say when it was.
  const old = await project();
  for (let i = 0; i < 4; i++) await CASES.lesson(old, 1 + i);
  s.app.kanban.q("DELETE FROM lesson_tasks WHERE kind = 'recurred' AND task_id IN (SELECT id FROM tasks WHERE project_id = ?)").run(id(old));
  assert.deepEqual((await read(old)).added, []);

  // Raised on a task before it was in its briefing, that is no failure of the lesson.
  const early = await project();
  for (let i = 0; i < 4; i++) {
    const t = await task(early);
    lessons.saw(id(early), 'Name the file', { taskId: s.app.kanban.taskRow(t).id, by: 'bob' });
    lessons.forTask(s.app.kanban.taskRow(t), { claim: true });
    lessons.saw(id(early), 'Name the file', { taskId: s.app.kanban.taskRow(t).id, by: 'bob' });
  }
  assert.equal(s.app.kanban.q("SELECT COUNT(*) AS n FROM lesson_tasks WHERE kind = 'recurred' AND task_id IN (SELECT id FROM tasks WHERE project_id = ?)").get(id(early)).n, 0);

  // With other words it is another lesson. Retired, it says so.
  const changed = await project();
  for (let i = 0; i < 3; i++) await CASES.lesson(changed, 1 + i);
  const same = await s.director('PATCH', `/api/projects/${changed}/lessons/L-1`, { status: 'retired', text: 'Test the empty list too' });
  assert.equal(same.status, 200, JSON.stringify(same.body));
  assert.match((await only(changed)).claim, /^Lesson L-1 came up again on 3 tasks .*\nIt has been retired since, so no briefing has it any more\./);
  const other = await project();
  for (let i = 0; i < 3; i++) await CASES.lesson(other, 1 + i);
  await s.director('PATCH', `/api/projects/${other}/lessons/L-1`, { text: 'Test a list with nothing in it, and one with a single item' });
  assert.deepEqual((await read(other)).added, []);
});

// A lesson that three tasks are told about when they are claimed, over HTTP. raise: a reviewer sends one of them back with it.
async function told(words) {
  const key = await project({ reviewer_rule: 'different_agent' });
  const at = `/api/projects/${key}/lessons`;
  assert.equal((await s.director('POST', at, { text: words })).status, 201);
  const lesson = async () => (await s.call('GET', at)).body.find((l) => l.id === 'L-1');
  const tell = async () => {
    const t = await task(key);
    const { body } = await s.call('POST', `/api/tasks/${t}/claim`, {}, 'ann');
    assert.deepEqual(body.lessons.map((l) => l.text), [(await lesson()).text]);
    return t;
  };
  const raise = async (t, day, { claimed = true } = {}) => {
    if (!claimed) await s.call('POST', `/api/tasks/${t}/claim`, {}, 'ann');
    assert.equal((await s.call('POST', `/api/tasks/${t}/submit`, { summary: 'Done' }, 'ann')).status, 200);
    const res = await s.call('POST', `/api/tasks/${t}/review`, { verdict: 'changes_requested', feedback: 'Again', lesson: (await lesson()).text }, 'bob');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    s.app.kanban.q("UPDATE lesson_tasks SET at = ? WHERE task_id = ? AND kind = 'recurred' AND at > ?").run(ago(day), s.app.kanban.taskRow(t).id, ago(0, 1));
    // Only the lesson matters here.
    s.app.kanban.q("DELETE FROM activity WHERE task_key = ? AND action = 'reviewed'").run(t);
  };
  const reword = async (text) => assert.equal((await s.call('PATCH', `${at}/L-1`, { text }, 'ann')).status, 200);
  return { key, lesson, tell, raise, reword };
}
const OLD = 'Test the empty list too';
const NEW = 'Cover inputs without any entries, and those holding exactly one';

test('other words don\'t change what a lesson did before, for a bet that is measured by it', async () => {
  const { key, tell, raise, reword } = await told(OLD);
  for (const day of [20, 19, 18, 17]) await raise(await tell(), day);
  const { rule } = s.app.kanban.findings.row(id(key), (await only(key)).ref);
  const { history } = s.app.kanban;
  const p = s.app.kanban.projectRow(key);
  const count = () => {
    const { before: was, after: is } = history.compare(p, rule, { before: { from: ago(25), to: ago(10) }, after: { from: ago(10), to: ago(0) } });
    return [was.count, is.count, history.tally(p, rule).count];
  };
  assert.deepEqual(count(), [4, 0, 4]);
  await reword(NEW);
  assert.deepEqual(count(), [4, 0, 4]);
  await raise(await tell(), 1);
  assert.deepEqual(count(), [4, 1, 5], 'the same trouble, whatever words were tried against it');
  await reword('Think of lists that have no items at all');
  assert.deepEqual(count(), [4, 1, 5]);
  // A task on which both failed is one task.
  const both = await tell();
  await raise(both, 3);
  await reword(OLD);
  await raise(both, 2, { claimed: false });
  assert.deepEqual(count().slice(0, 2), [4, 2]);
  const { events } = history.measure(p, rule, ago(0));
  assert.deepEqual([events.length, new Set(events.map((e) => e.id)).size], [7, 7], 'and still two events');
});

test('a task counts against the words that it was told, and not against those that came later', async () => {
  const { key, lesson, tell, raise, reword } = await told(OLD);
  const tasks = [await tell(), await tell(), await tell()];
  await reword(NEW);
  assert.deepEqual([(await lesson()).shown, (await lesson()).recurred], [0, 0]);
  for (const [i, t] of tasks.entries()) await raise(t, 1 + i);
  assert.deepEqual((await read(key)).added, [], 'none of the three was told the new words');
  assert.deepEqual([(await lesson()).shown, (await lesson()).recurred, (await lesson()).status], [0, 0, 'active']);
  // Taken up again they are told, and then it counts, once for each.
  const three = [await tell(), await tell(), await tell()];
  for (const [i, t] of three.entries()) await raise(t, 1 + i);
  assert.match((await only(key)).claim, new RegExp(`came up again on 3 tasks that had it in the briefing: ${NEW}`));
});

test('old and new words of a lesson are two findings, each with what is about it, and are retired apart', async () => {
  const { key, lesson, tell, raise, reword } = await told(OLD);
  for (const day of [6, 5, 4]) await raise(await tell(), day);
  const one = await only(key);
  await reword(NEW);
  assert.deepEqual(await read(key).then((r) => [r.added, r.seen, r.back]), [[], [], []]);
  for (const day of [3, 2]) await raise(await tell(), day);
  assert.deepEqual((await read(key)).added, [], 'two are too few, and the three before them are about other words');
  await raise(await tell(), 1);
  const two = await only(key);
  assert.notEqual(two.ref, one.ref);
  const kept = (await s.call('GET', `/api/projects/${key}/findings/${one.ref}`)).body;
  assert.deepEqual([kept.title, kept.claim, kept.sightings.length], [one.title, one.claim, 3]);
  assert.ok(kept.claim.includes(OLD) && !kept.claim.includes(NEW));
  assert.deepEqual([two.sightings.length, two.claim.includes(NEW), two.claim.includes(OLD)], [3, true, false]);
  // Six of six would retire it. The new words have failed on three of three so far.
  assert.deepEqual([(await lesson()).status, (await lesson()).shown, (await lesson()).recurred], ['active', 3, 3]);
  for (const day of [3, 2, 1]) await raise(await tell(), day);
  assert.match((await lesson()).retired_reason, /^Came up again on 6 of the 6 tasks/);

  // One that isn't in briefings any more, because somebody made it a candidate again, has nothing to answer for.
  const again = await told(OLD);
  for (const day of [3, 2, 1]) await again.raise(await again.tell(), day);
  await s.call('PATCH', `/api/projects/${again.key}/lessons/L-1`, { status: 'candidate' }, 'ann');
  assert.deepEqual((await read(again.key)).added, []);
});

test('waiting ends when nobody waits any more, and begins when it is for that', async () => {
  // Five questions nobody answered, whose tasks were done two hours later. And three that held a task up for a day until it was done without.
  const key = await project();
  const ask = async (day, hours, answered = null) => {
    const row = s.app.kanban.taskRow(await task(key));
    s.app.kanban.q("INSERT INTO questions (task_id, question, asked_by, asked_at, answer, answered_at) VALUES (?, 'Which?', 'ann', ?, ?, ?)").run(row.id, ago(day, hours), answered && 'Blue', answered);
    s.app.kanban.q("UPDATE tasks SET status = 'done', completed_at = ? WHERE id = ?").run(ago(day), row.id);
  };
  for (let day = 1; day <= 5; day++) await ask(day, 2, day === 5 ? ago(1) : null);
  // Answered after an hour, a day before the task was done.
  for (let day = 6; day <= 8; day++) await ask(day, 24, ago(day, 23));
  assert.deepEqual((await read(key)).added, []);
  for (let day = 1; day <= 3; day++) await ask(day, 24, null);
  const f = await only(key);
  assert.match(f.claim, /^3 of 11 blocking questions waited more than eight hours\. 0 of them had no answer yet\./);
  assert.ok(f.sightings.every((x) => /The task was done 24 hours later without an answer\.$/.test(x.quote)), JSON.stringify(f.sightings));

  // Put away an hour after it was asked, or a day.
  const away = await project();
  const shelve = async (day, hours) => {
    const t = await task(away);
    s.app.kanban.q("INSERT INTO questions (task_id, question, asked_by, asked_at) VALUES (?, 'Which?', 'ann', ?)").run(s.app.kanban.taskRow(t).id, ago(day, hours));
    s.app.kanban.q("UPDATE tasks SET status = 'backlog', shelved = 1 WHERE id = ?").run(s.app.kanban.taskRow(t).id);
    log(away, 'updated', ago(day), { task: t, changes: { status: ['in_progress', 'backlog'] } });
    return t;
  };
  // Somebody took them up again later, and finished them.
  for (let day = 2; day <= 4; day++) s.app.kanban.q("UPDATE tasks SET status = 'done', completed_at = ? WHERE id = ?").run(ago(0), s.app.kanban.taskRow(await shelve(day, 1)).id);
  assert.deepEqual((await read(away)).added, []);
  for (let day = 1; day <= 3; day++) await shelve(day, 24);
  assert.ok((await only(away)).sightings.every((x) => /The task was put away 24 hours later without an answer\.$/.test(x.quote)));

  // Jobs that waited a day for the base branch to be repaired, and then ten minutes for the runner.
  const jobs = await project();
  const wait = async (day, minutes, { status = 'done', shelved = 0 } = {}) => {
    const repair = s.app.kanban.taskRow(await task(jobs, 'Repair'));
    s.app.kanban.q('UPDATE tasks SET status = ?, shelved = ?, completed_at = ? WHERE id = ?').run(status, shelved, status === 'done' ? ago(day, minutes / 60) : null, repair.id);
    s.app.kanban.q("INSERT INTO runner_jobs (project_id, kind, status, created_at, finished_at, waits_for_id) VALUES (?, 'verify', ?, ?, ?, ?)").run(id(jobs), status === 'done' ? 'passed' : 'queued', ago(day, 24), status === 'done' ? ago(day) : null, repair.id);
  };
  for (let day = 1; day <= 6; day++) await wait(day, 10);
  for (let day = 1; day <= 6; day++) await wait(day, 0, { status: day % 2 ? 'todo' : 'backlog', shelved: day % 2 ? 0 : 1 });
  assert.deepEqual((await read(jobs)).added, []);
  for (let day = 1; day <= 5; day++) await wait(day, 180);
  const g = await only(jobs);
  assert.match(g.claim, /^5 of 11 jobs for the runner took more than an hour from when it was asked, or from when the base branch was repaired\. 0 of them/);
  assert.ok(g.sightings.every((x) => /^The runner was done with it 3 hours after the base branch was repaired/.test(x.quote)), JSON.stringify(g.sightings));
});

test('a bug counts when it is one, and its cause was finished before it', async () => {
  const key = await project();
  const made = [];
  for (let day = 1; day <= 4; day++) made.push(await CASES.bugs(key, day));
  const causeOf = (ref) => s.app.kanban.q('SELECT caused_by_id AS id FROM tasks WHERE id = ?').get(s.app.kanban.taskRow(ref).id).id;
  // Two of the four: one is a feature, and the cause of one was never finished, or only after it.
  s.app.kanban.q("UPDATE tasks SET type = 'feature' WHERE id = ?").run(s.app.kanban.taskRow(made[0]).id);
  s.app.kanban.q("UPDATE tasks SET status = 'in_progress', completed_at = NULL WHERE id = ?").run(causeOf(made[1]));
  assert.deepEqual((await read(key)).added, []);
  s.app.kanban.q("UPDATE tasks SET status = 'done', completed_at = ? WHERE id = ?").run(ago(0), causeOf(made[1]));
  assert.deepEqual((await read(key)).added, []);
  // It had been finished, and was opened again because of the bug.
  s.app.kanban.q("UPDATE tasks SET status = 'in_progress', completed_at = NULL WHERE id = ?").run(causeOf(made[1]));
  const cause = s.app.kanban.q("SELECT p.key || '-' || t.number AS ref FROM tasks t JOIN projects p ON p.id = t.project_id WHERE t.id = ?").get(causeOf(made[1])).ref;
  log(key, 'reviewed', ago(9), { task: cause, actor: 'bob', verdict: 'accepted', changes: { status: ['review', 'done'] } });
  assert.match((await only(key)).claim, /^3 bugs came from/);
});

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

test('a question waits for as long as its task does: not while that is put away, and again once it is taken up', async () => {
  // Without hands-off, so that a question can hold a task up. The board's own way: ann takes a task, asks, and what follows is done on the board. Then all of it is moved to where the test wants it:
  // when it was asked, and hours after that for each change of the status.
  const asks = async (key, asked, ...steps) => {
    const t = await task(key);
    const did = async (method, path, body, as = 'ann') => {
      const res = as ? await s.call(method, path, body, as) : await s.director(method, path, body);
      assert.ok(res.status < 300, JSON.stringify(res.body));
      return res.body;
    };
    if (steps[0]?.before) for (const status of ['todo', 'backlog']) await did('PATCH', `/api/tasks/${t}`, { status }, null);
    else {
      await did('PATCH', `/api/tasks/${t}`, { status: 'todo', labels: ['ui'] }, null);
      await did('POST', `/api/tasks/${t}/claim`, {});
    }
    const row = s.app.kanban.taskRow(t).id;
    const last = () => s.app.kanban.q('SELECT MAX(id) AS n FROM activity WHERE task_id = ?').get(row).n;
    const until = last();
    const { id: question } = await did('POST', `/api/tasks/${t}/questions`, { question: 'Which?' });
    s.app.kanban.q('UPDATE activity SET created_at = ? WHERE task_id = ? AND id <= ?').run(ago(asked, 1), row, until);
    s.app.kanban.q('UPDATE questions SET asked_at = ? WHERE id = ?').run(ago(asked), question);
    for (const { after, status, back, answer } of steps.filter((x) => x.after)) {
      const from = last();
      if (answer) await did('POST', `/api/questions/${question}/answer`, { answer }, null);
      else if (back) {
        await did('PATCH', `/api/tasks/${t}`, { labels: [] }, null);
        await did('POST', `/api/tasks/${t}/release`, {});
      } else await did('PATCH', `/api/tasks/${t}`, { status }, null);
      s.app.kanban.q('UPDATE activity SET created_at = ? WHERE task_id = ? AND id > ?').run(ago(asked, -after), row, from);
      if (answer) s.app.kanban.q('UPDATE questions SET answered_at = ? WHERE id = ?').run(ago(asked, -after), question);
      if (status === 'done') s.app.kanban.q('UPDATE tasks SET completed_at = ? WHERE id = ?').run(ago(asked, -after), row);
    }
    return did('GET', `/api/tasks/${t}`);
  };
  const [away, back] = [(after) => ({ after, status: 'backlog' }), (after) => ({ after, status: 'todo' })];

  // Put away after an hour and taken up an hour later: it still waits, as the board says.
  const key = await project({ hands_off: false });
  for (const day of [3, 4, 5]) {
    assert.equal((await asks(key, day)).waiting_on_director, true);
    const again = await asks(key, day, away(1), back(2));
    assert.deepEqual([again.waiting_on_director, again.status], [true, 'todo']);
  }
  assert.match((await only(key)).claim, /^6 of 6 blocking questions waited more than eight hours\. 6 of them had no answer yet\./);

  // Handed back by its agent, and in the backlog only because something is missing.
  const lacking = await project({ hands_off: false, required_fields: ['labels'] });
  for (const day of [1, 2, 3]) {
    const t = await asks(lacking, day, { after: 1, back: true });
    assert.deepEqual([t.waiting_on_director, t.status], [true, 'backlog']);
  }
  assert.match((await only(lacking)).claim, /^3 of 3 blocking .* 3 of them had no answer yet\./);

  // In the backlog before it was asked: whoever asked waits.
  const early = await project({ hands_off: false });
  for (const day of [1, 2, 3]) await asks(early, day, { before: true });
  assert.match((await only(early)).claim, /^3 of 3 blocking .* 3 of them had no answer yet\./);

  // Days in the backlog are no waiting, whether it is answered in the end, done, or put away again.
  const short = await project({ hands_off: false });
  await asks(short, 6, away(1), back(100), { after: 102, answer: 'Blue' });
  await asks(short, 5, away(1), back(100), { after: 103, status: 'done' });
  await asks(short, 7, away(1), back(100), away(104));
  await asks(short, 4, away(1), { after: 70, answer: 'Blue' });
  assert.deepEqual((await read(short)).added, []);

  // But the hours before and after add up.
  await asks(short, 6, away(5), back(100), { after: 105, answer: 'Blue' });
  await asks(short, 5, away(5), back(100), { after: 106, status: 'done' });
  await asks(short, 7, away(5), back(100), away(107), { after: 120, answer: 'Blue' });
  await asks(short, 1, away(5), back(6));
  const f = await only(short);
  assert.match(f.claim, /^4 of 8 blocking .* 1 of them had no answer yet\./);
  assert.deepEqual(f.sightings.map((x) => x.quote.replace(/^ann asked: Which\?\. /, '')).sort(), [
    'The answer came after the task had waited 10 hours for it in all.',
    'The task was done after it had waited 11 hours in all, without an answer.',
    'The task was put away after it had waited 12 hours in all, without an answer.',
    'There was no answer yet when this was counted.',
  ]);
});

test('letting go of a task that was put away doesn\'t take it up again, and a release to the backlog on purpose puts it away', async () => {
  const key = await project({ hands_off: false });
  const ok = async (res) => assert.ok((await res).status < 300, JSON.stringify((await res).body));
  // Three of each, on three days, so that one kind alone would make a finding.
  for (const [i, how, day] of ['ann lets go', 'the Director lets go', 'ann chooses the backlog', 'the Director chooses it'].flatMap((x, i) => [3, 4, 5].map((d) => [i, x, d]))) {
    const t = await task(key);
    await ok(s.director('PATCH', `/api/tasks/${t}`, { status: 'todo' }));
    await ok(s.call('POST', `/api/tasks/${t}/claim`, {}, 'ann'));
    await ok(s.call('POST', `/api/tasks/${t}/questions`, { question: 'Which?' }, 'ann'));
    const from = s.app.kanban.q('SELECT MAX(id) AS n FROM activity').get().n;
    if (i < 2) await ok(s.director('PATCH', `/api/tasks/${t}`, { status: 'backlog' }));
    await ok(how.startsWith('ann') ? s.call('POST', `/api/tasks/${t}/release`, i < 2 ? {} : { status: 'backlog' }, 'ann') : s.director('POST', `/api/tasks/${t}/release`, i < 2 ? {} : { status: 'backlog' }));
    const row = s.app.kanban.taskRow(t);
    assert.deepEqual([row.status, row.assignee], ['backlog', null], how);
    s.app.kanban.q('UPDATE questions SET asked_at = ? WHERE task_id = ?').run(ago(day), row.id);
    s.app.kanban.q('UPDATE activity SET created_at = ? WHERE task_id = ? AND id > ?').run(ago(day, -1), row.id, from);
  }
  assert.deepEqual((await read(key)).added, [], 'each of them waited one hour');
});

test('how long a question waited is the same in the log as on the board, whatever happens to its task', async () => {
  // Random things are done to tasks through the API. After each, the board is asked what state the task is in, and the waiting is added up
  // from that. The rule sees only the log.
  let seed = 20261224;
  const random = (max) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) % max;
  };
  const { kanban } = s.app;
  const both = [await project({ hands_off: false, required_fields: ['labels'] }), await project({ hands_off: false })];
  const by = { ann: (...x) => s.call(...x, 'ann'), bob: (...x) => s.call(...x, 'bob'), director: s.director };
  const call = (who, method, path, body) => (t) => by[who](method, `/api/tasks/${t}${path}`, body);
  const labels = (list) => call('director', 'PATCH', '', { labels: list });
  const as = (who, method, path, body) => ({ name: `${who} ${path || 'edit'} ${JSON.stringify(body)}`, chosen: Boolean(body.status), run: [call(who, method, path, body)] });
  // run: one call after the other. chosen: whoever does it says which status the task gets.
  const DEEDS = [
    ...['backlog', 'todo', 'in_progress', 'done'].flatMap((status) => [as('director', 'PATCH', '', { status }), as('director', 'POST', '/move', { status })]),
    ...['backlog', 'todo'].map((status) => as('ann', 'PATCH', '', { status })),
    ...['ann', 'director'].flatMap((who) => [{}, {}, { status: 'backlog' }, { status: 'todo' }].map((body) => as(who, 'POST', '/release', body))),
    as('bob', 'POST', '/release', { force: true }),
    ...Array(9).fill({ name: 'ann takes it up', chosen: true, run: [labels(['ui']), call('ann', 'POST', '/claim', {})] }),
    as('director', 'PATCH', '', { priority: 'high' }),
    { name: 'handed in', chosen: true, run: [call('ann', 'POST', '/submit', { summary: 'Done', no_code: true })] },
    ...['accept', 'accept', 'request_changes', 'request_changes'].map((verdict) => ({ name: `handed in, and then ${verdict}`, chosen: true, run: [call('ann', 'POST', '/submit', { summary: 'Done', no_code: true }), call('director', 'POST', '/review', { verdict, feedback: 'No' })] })),
    ...['ann', 'ann', 'director'].map((who) => ({ name: `a field is emptied, and ${who} lets go`, chosen: false, run: [labels([]), call(who, 'POST', '/release', {})] })),
    { name: 'the loop gives up on it', chosen: true, run: [(t) => kanban.tx(() => [1, 2, 3].forEach(() => kanban.escalate(kanban.taskRow(t), 'sent back 3 times', 'ann')))] },
    ...[[], [], [], ['ui']].map((list) => ({ name: 'its agent is swapped out', chosen: false, run: [labels(list), (t) => kanban.tx(() => kanban.releaseAgentClaims(kanban.projectRow(kanban.taskRow(t).project_key), 'ann', 'Swapped'))] })),
  ];
  const seen = new Set();
  const all = new Map(both.map((key) => [key, []]));
  for (let i = 0; i < 200; i++) {
    const key = both[i % 2];
    const t = await task(key, `T${i}`);
    const { id: row } = kanban.taskRow(t);
    const last = () => kanban.q('SELECT MAX(id) AS n FROM activity WHERE task_id = ?').get(row).n;
    const state = () => kanban.taskRow(t).status;
    let at = Date.now() - 25 * 24 * HOUR;
    const stamp = (from) => {
      const time = new Date(at).toISOString();
      kanban.q('UPDATE activity SET created_at = ? WHERE task_id = ? AND id > ?').run(time, row, from);
      kanban.q('UPDATE tasks SET completed_at = ? WHERE id = ? AND completed_at > ?').run(time, row, time);
      return time;
    };
    const did = [];
    let question = null;
    let [ms, over, again, waits, answered] = [0, null, false, false, false];
    const [asks, answers, steps] = [random(4), 4 + random(14), 6 + random(8)];
    await s.director('PATCH', `/api/tasks/${t}`, { labels: ['ui'], status: 'todo' });
    stamp(0);
    for (let step = 0; step < steps; step++) {
      const passed = (1 + random(30)) * HOUR;
      at += passed;
      if (waits && !answered) ms += passed;
      const from = last();
      // Refused while the task is done.
      const asked = !question && step >= asks && (await s.call('POST', `/api/tasks/${t}/questions`, { question: 'Which?' }, 'ann')).body.id;
      if (asked) {
        question = asked;
        kanban.q('UPDATE questions SET asked_at = ? WHERE id = ?').run(stamp(from), question);
        waits = true; // Also in the backlog: whoever asks then wants to know.
        did.push('ASKED');
        continue;
      }
      if (question && !answered && step >= answers) {
        await s.director('POST', `/api/questions/${question}/answer`, { answer: 'Blue' });
        kanban.q('UPDATE questions SET answered_at = ? WHERE id = ?').run(stamp(from), question);
        answered = true;
        did.push('ANSWERED');
        continue;
      }
      const deed = DEEDS[random(DEEDS.length)];
      did.push(`${passed / HOUR} h, ${deed.name}`);
      for (const act of deed.run) {
        const before = state();
        await act(t);
        const now = state();
        did.push(`  ${before} → ${now}`);
        seen.add(`${deed.name}: ${before} → ${now}`);
        if (!question || answered || now === before) continue;
        const ends = now === 'done' ? 'done' : now === 'backlog' && deed.chosen ? 'put away' : null;
        if (ends && waits) [waits, over] = [false, ends];
        else if (now !== 'backlog' && !ends && !waits) [waits, over, again] = [true, null, true];
      }
      stamp(from);
    }
    if (!question) continue;
    at += HOUR;
    if (waits && !answered) ms += HOUR;
    const asked = kanban.q("SELECT q.*, CASE WHEN t.status = 'done' THEN t.completed_at END AS done_at FROM questions q JOIN tasks t ON t.id = q.task_id WHERE q.id = ?").get(question);
    assert.deepEqual(waited(asked, (sql) => kanban.q(sql), new Date(at).toISOString()), { ms, over, again }, `${t}\n${did.join('\n')}`);
    all.get(key).push({ ms: ms + (waits && !answered ? Date.now() - at : 0), open: !answered && !over });
  }
  // What it is about did happen.
  for (const one of [/ann \/release {}: backlog → backlog$/, /director \/release {}: backlog → backlog$/, /ann lets go: in_progress → backlog$/, /ann \/release {"status":"backlog"}: in_progress → backlog$/, /director \/release {"status":"backlog"}: in_progress → backlog$/,
    /gives up on it: \w+ → backlog$/, /swapped out: in_progress → backlog$/, /done → todo$/, /then accept: review → done$/, /then request_changes: review → todo$/]) assert.ok([...seen].some((x) => one.test(x)), `${one} never happened: do it more often, or run more histories`);
  // And the finding counts the same.
  for (const [key, list] of all) {
    const long = list.filter((x) => x.ms > 8 * HOUR);
    await read(key);
    const { claim } = (await found(key)).find((f) => /^Questions wait long/.test(f.title));
    assert.match(claim, new RegExp(`^${long.length} of ${list.length} blocking questions waited more than eight hours\\. ${long.filter((x) => x.open).length} of them had no answer yet\\.`));
  }
});

test('one task doesn\'t make a lesson active, whatever words the lesson has by then', async () => {
  const key = await project();
  const { lessons } = s.app.kanban;
  const row = s.app.kanban.taskRow(await task(key));
  const lesson = async () => (await s.call('GET', `/api/projects/${key}/lessons`)).body.map((l) => [l.status, l.sightings]);
  const seen = (words, r = row) => s.app.kanban.tx(() => lessons.saw(id(key), words, { taskId: r.id, by: 'bob' }));
  const [old, words] = ['Test the empty list too', 'Test the empty list too, and the full list'];
  seen(old);
  seen(old);
  assert.deepEqual(await lesson(), [['candidate', 1]]);
  assert.equal((await s.call('PATCH', `/api/projects/${key}/lessons/L-1`, { text: words }, 'ann')).status, 200);
  seen(words);
  seen(words);
  assert.deepEqual(await lesson(), [['candidate', 1]]);
  seen(words, s.app.kanban.taskRow(await task(key)));
  assert.deepEqual(await lesson(), [['active', 2]]);
  // One that was only told the words before is another.
  const third = s.app.kanban.taskRow(await task(key));
  s.app.kanban.tx(() => lessons.forTask(third, { claim: true }));
  assert.equal((await s.call('PATCH', `/api/projects/${key}/lessons/L-1`, { text: `${words} of it` }, 'ann')).status, 200);
  seen(words, third);
  assert.deepEqual(await lesson(), [['active', 3]]);
  // Somebody made it a candidate again: that same task is no reason to undo it.
  for (const change of [{ status: 'candidate' }, { text: old }]) assert.equal((await s.call('PATCH', `/api/projects/${key}/lessons/L-1`, change, 'ann')).status, 200);
  seen(old);
  assert.deepEqual(await lesson(), [['candidate', 3]]);
});

test('a question that blocks nobody is no waiting', async () => {
  const key = await project();
  for (let i = 0; i < 5; i++) await CASES.answer_wait(key, 1 + i);
  s.app.kanban.q('UPDATE questions SET blocking = 0 WHERE task_id IN (SELECT id FROM tasks WHERE project_id = ?)').run(id(key));
  assert.deepEqual((await read(key)).added, []);
});

test('put away, it comes back only when the whole rule finds it in what has happened since', async () => {
  const dismiss = async (key, ref, days) => {
    await s.call('PATCH', `/api/projects/${key}/findings/${ref}`, { state: 'dismissed', reason: 'We raised the limit' }, 'ann');
    s.app.kanban.q("UPDATE findings SET dismissed = json_set(dismissed, '$.at', ?) WHERE project_id = ?").run(ago(days), id(key));
  };
  const key = await project();
  for (let i = 0; i < 5; i++) await CASES.claim_expired(key, 5 + i);
  const { ref } = await only(key);
  await dismiss(key, ref, 4);
  for (let i = 0; i < 6; i++) await CASES.claim_expired(key, 2);
  assert.deepEqual((await read(key)).back, [], 'one bad day');
  assert.equal((await found(key, 'dismissed')).length, 1);
  await CASES.claim_expired(key, 1);
  assert.deepEqual((await read(key)).back, [ref]);
  const [f] = await found(key);
  assert.deepEqual([f.state, f.dismissed.reason, Boolean(f.dismissed.back_at)], ['holds', 'We raised the limit', true]);

  // A rule about tasks counts tasks, and each of them has to meet it since then.
  const tasks = await project();
  for (let i = 0; i < 3; i++) await CASES.sent_back(tasks, 8 + i);
  const back = (t, day, hours) => log(tasks, 'reviewed', ago(day, hours), { task: t, actor: 'bob', verdict: 'changes_requested', round: 1, feedback: 'The test is missing' });
  const old = [];
  for (let i = 0; i < 3; i++) {
    old.push(await task(tasks));
    back(old[i], 8, 1);
  }
  const { ref: sent } = await only(tasks);
  await dismiss(tasks, sent, 6);
  const one = await task(tasks);
  for (const day of [5, 4, 3]) back(one, day, 0);
  assert.deepEqual((await read(tasks)).back, [], 'three returns of one task');
  for (const [i, t] of old.entries()) back(t, 5 - i, 0);
  assert.deepEqual((await read(tasks)).back, [], 'the first return of three others was before it');
  back(old[0], 2, 0);
  assert.deepEqual((await read(tasks)).back, [], 'two tasks');
  back(old[1], 2, 0);
  assert.deepEqual((await read(tasks)).back, [sent]);
});

test('waiting is a finding from a tenth of all on, not below', async () => {
  const quick = {
    review_wait: async (key) => {
      const t = await task(key);
      log(key, 'submitted', ago(2, 1), { task: t });
      log(key, 'reviewed', ago(2, 0.9), { task: t, actor: 'bob', verdict: 'accepted', round: 1 });
    },
    runner_wait: (key) => s.app.kanban.q("INSERT INTO runner_jobs (project_id, kind, status, created_at, finished_at) VALUES (?, 'base', 'done', ?, ?)").run(id(key), ago(2, 1), ago(2, 0.9)),
    answer_wait: async (key) => s.app.kanban.q("INSERT INTO questions (task_id, question, asked_by, asked_at, answer, answered_at) VALUES (?, 'Which?', 'ann', ?, 'Blue', ?)").run(s.app.kanban.taskRow(await task(key)).id, ago(2, 1), ago(2, 0.9)),
  };
  for (const [rule, add] of Object.entries(quick)) {
    const { least } = HISTORY_RULES[rule];
    const key = await project();
    for (let i = 0; i < least; i++) await CASES[rule](key, 1 + i);
    for (let i = 0; i < 9 * least + 1; i++) await add(key);
    assert.deepEqual((await read(key)).added, [], `${rule}: ${least} of ${10 * least + 1}`);
    const at = await project();
    for (let i = 0; i < least; i++) await CASES[rule](at, 1 + i);
    for (let i = 0; i < 9 * least; i++) await add(at);
    assert.match((await only(at)).claim, new RegExp(`^${least} of ${10 * least} `), rule);
  }
});

test('a submission waits for its own review, from when a reviewer could begin until it ends', async () => {
  // Sent back by the runner after six minutes, handed in again five hours after the first time, accepted six minutes later.
  const key = await project();
  for (let day = 1; day <= 5; day++) {
    const t = await task(key);
    log(key, 'submitted', ago(day, 5.1), { task: t });
    log(key, 'verify_failed', ago(day, 5), { task: t, actor: 'runner', failed: [], changes: { status: ['review', 'todo'] } });
    log(key, 'submitted', ago(day, 0.1), { task: t });
    log(key, 'reviewed', ago(day), { task: t, actor: 'bob', verdict: 'accepted', round: 2 });
  }
  assert.deepEqual((await read(key)).added, []);

  // What ends it without a review isn't counted, whichever way it left. A person who moves it to done has accepted it.
  const mixed = await project();
  const ends = [
    ['submitted', {}],
    ['released', { changes: { status: ['review', 'todo'] } }],
    ['updated', { changes: { status: ['review', 'in_progress'] } }],
    ['shelved', { reason: 'No', changes: { status: ['review', 'backlog'] } }],
    ['pull_request_closed', { changes: { status: ['review', 'todo'] } }],
  ];
  for (const [i, [action, detail]] of ends.entries()) {
    const t = await task(mixed);
    log(mixed, 'submitted', ago(1 + i, 6), { task: t });
    log(mixed, action, ago(1 + i, 1), { task: t, ...detail });
  }
  assert.deepEqual((await read(mixed)).added, []);
  for (let day = 1; day <= 5; day++) {
    const t = await task(mixed);
    log(mixed, 'submitted', ago(day, 5), { task: t });
    // Neither of these ends it: it stays in review.
    log(mixed, 'review_released', ago(day, 4), { task: t, actor: 'bob', review_assignee: ['bob', null] });
    log(mixed, 'released', ago(day, 3), { task: t, changes: { status: ['review', 'review'] } });
    if (day === 5) log(mixed, 'updated', ago(day), { task: t, actor: 'human', changes: { status: ['review', 'done'] } });
    else log(mixed, 'reviewed', ago(day), { task: t, actor: 'bob', verdict: 'accepted', round: 1 });
  }
  const f = await only(mixed);
  assert.match(f.claim, /^5 of 5 submissions waited more than an hour for a review, about 5 hours in the middle case\. 0 of them had no review yet\. 6 more submissions ended without a review and aren't counted\./);
  assert.equal(f.sightings.filter((x) => /it was done 5 hours later/.test(x.quote)).length, 1);

  // The runner's checks come first, and are counted apart.
  const proven = await project();
  for (let day = 1; day <= 5; day++) {
    const t = await task(proven);
    log(proven, 'submitted', ago(day, 5), { task: t });
    log(proven, 'verified', ago(day, 0.5), { task: t, actor: 'runner' });
    log(proven, 'reviewed', ago(day), { task: t, actor: 'bob', verdict: 'accepted', round: 1 });
  }
  assert.deepEqual((await read(proven)).added, []);
});

test('work that still waits for a review is told as that', async () => {
  const key = await project();
  const all = [];
  for (let day = 1; day <= 5; day++) {
    const t = await task(key);
    all.push(t);
    log(key, 'submitted', ago(day), { task: t });
    s.app.kanban.q("UPDATE tasks SET status = 'review' WHERE id = ?").run(s.app.kanban.taskRow(t).id);
  }
  // This one is on its way to the base branch, and this one was taken back when nobody wrote it down.
  log(key, 'reviewed', ago(5, -0.5), { task: all[4], actor: 'bob', verdict: 'accepted', round: 1 });
  assert.deepEqual((await read(key)).added, []);
  const sixth = await task(key);
  log(key, 'submitted', ago(3), { task: sixth });
  assert.deepEqual((await read(key)).added, []);
  s.app.kanban.q("UPDATE tasks SET status = 'review' WHERE id = ?").run(s.app.kanban.taskRow(sixth).id);
  const f = await only(key);
  assert.match(f.claim, /^5 of 6 submissions waited more than an hour .* 5 of them had no review yet\./);
  assert.ok(f.sightings.every((x) => /^ann submitted it, and there was no review yet \d+ (hours|days) later\.$/.test(x.quote)), JSON.stringify(f.sightings));
});

test('what a rule claims is what its rows say, also when some of it is not over yet', async () => {
  // Jobs: two were done after two hours, three still wait, and one was quick.
  const jobs = await project();
  const add = s.app.kanban.q("INSERT INTO runner_jobs (project_id, kind, status, created_at, finished_at) VALUES (?, 'base', ?, ?, ?)");
  for (const day of [1, 2]) add.run(id(jobs), 'done', ago(day, 2), ago(day));
  for (const day of [3, 4, 5]) add.run(id(jobs), 'queued', ago(day), null);
  add.run(id(jobs), 'done', ago(1, 0.1), ago(1));
  const waits = await only(jobs);
  assert.match(waits.claim, /^5 of 6 jobs for the runner took more than an hour from when it was asked\. 3 of them weren't done yet\.\n/);
  assert.deepEqual([/was done with it/, /wasn't done/].map((r) => waits.sightings.filter((x) => r.test(x.quote)).length), [2, 3]);

  // Reviews after 2, 3, 5, 8 and 20 hours: the middle one is 5.
  const reviews = await project();
  for (const [i, hours] of [8, 2, 20, 5, 3].entries()) {
    const t = await task(reviews);
    log(reviews, 'submitted', ago(1 + i, hours), { task: t });
    log(reviews, 'reviewed', ago(1 + i), { task: t, actor: 'bob', verdict: 'accepted', round: 1 });
  }
  assert.match((await only(reviews)).claim, /^5 of 5 submissions waited more than an hour for a review, about 5 hours in the middle case\. 0 of them/);

  // A lesson that came up on two more tasks long ago, and an epic that was closed: neither belongs to these 30 days.
  const lessons = await project();
  const old = [];
  for (let day = 1; day <= 5; day++) old.push(await CASES.lesson(lessons, day));
  for (const t of old.slice(3)) s.app.kanban.q("UPDATE lesson_tasks SET at = ? WHERE task_id = ? AND kind = 'recurred'").run(ago(50), s.app.kanban.taskRow(t).id);
  assert.match((await only(lessons)).claim, /^Lesson L-1 came up again on 3 tasks that had it/);
  const bugs = await project();
  for (let day = 1; day <= 3; day++) await CASES.bugs(bugs, day);
  const epic = (await s.call('POST', `/api/projects/${bugs}/epics`, { title: 'All of it' }, 'ann')).body.key;
  s.app.kanban.q("UPDATE tasks SET status = 'done', completed_at = ? WHERE id = ?").run(ago(1), s.app.kanban.taskRow(epic).id);
  assert.match((await only(bugs)).claim, /while 3 tasks were finished/);
});

test('checks of the base branch belong to a run, and reading them again adds nothing', async () => {
  const key = await project();
  const { lastInsertRowid } = s.app.kanban.q("INSERT INTO loop_runs (project_id, status, started_at, ended_at) VALUES (?, 'completed', ?, ?)").run(id(key), ago(3, 5), ago(2, -1));
  const add = s.app.kanban.q("INSERT INTO runner_jobs (project_id, kind, status, created_at, finished_at) VALUES (?, 'base', ?, ?, ?)");
  for (let day = 1; day <= 5; day++) add.run(id(key), 'done', ago(day, 2), ago(day));
  // Taken back, and so neither counted nor part of how many there were.
  add.run(id(key), 'cancelled', ago(1, 5), ago(1));
  const f = await only(key);
  assert.match(f.claim, /^5 of 5 jobs for the runner/);
  assert.deepEqual(f.sightings.map((x) => x.run).sort(), [key, key, key, `${key} run ${lastInsertRowid}`, `${key} run ${lastInsertRowid}`]);
  assert.ok(f.sightings.every((x) => /^The runner was done with it 2 hours after it was asked \(base, job \d+\)\.$/.test(x.quote)), JSON.stringify(f.sightings));
  assert.deepEqual(await read(key).then(({ added, seen, back }) => ({ added, seen, back })), { added: [], seen: [], back: [] });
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

test('accepted work that only had to be merged again was not sent back', async () => {
  const key = await project();
  for (const day of [3, 2, 1]) {
    const t = await task(key);
    log(key, 'submitted', ago(day, 3), { task: t });
    for (const hours of [2, 1]) log(key, 'merge_failed', ago(day, hours), { task: t, actor: 'runner', commit: 'abc', failed: [], conflicts: ['a.txt'] });
  }
  assert.deepEqual((await read(key)).added, []);
});

test('a check that fails on merges and passes when run again there is still a check that keeps failing', async () => {
  const key = await project();
  for (const day of [3, 2, 1]) {
    const t = await task(key);
    log(key, 'merged', ago(day), { task: t, actor: 'runner', sha: 'abc', ...(day > 1 && { failed_first: ['npm test'] }) });
  }
  assert.deepEqual((await read(key)).added, [], 'two of the three merges');
  log(key, 'merged', ago(1), { task: await task(key), actor: 'runner', sha: 'abc', failed_first: ['npm test'] });
  const finding = await only(key);
  assert.match(finding.title, /^The check "npm test" keeps failing/);
  assert.match(JSON.stringify(finding), /\\"npm test\\" failed when the work was merged, and then passed when it was run again\./);
});
