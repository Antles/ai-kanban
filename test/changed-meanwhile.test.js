// KB-159: an agent reads its task once. What others change on it after that, its own next call tells it, once.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startServer } from './helpers.js';

let s;
before(async () => {
  s = await startServer();
});
after(() => s.close());

let projects = 0;
const CRITERIA = ['Paging works', 'Sorting works'];
// A task held by ann. Changes to it come from the Director or from bob.
async function held({ claim = (key) => s.call('POST', `/api/tasks/${key}/claim`, {}, 'ann'), settings = {}, ...task } = {}) {
  const project = `CM${++projects}`;
  await s.director('POST', '/api/projects', { key: project, name: project, hands_off: true, ...settings });
  const { key } = (await s.director('POST', '/api/tasks', { project, title: 'A list', status: 'todo', description: 'Show the list.', criteria: CRITERIA, ...task })).body;
  await claim(key, project);
  const now = (await s.call('GET', `/api/tasks/${key}`)).body;
  assert.deepEqual([now.status, now.assignee], ['in_progress', 'ann']);
  return key;
}
const edit = async (key, patch) => assert.equal((await s.director('PATCH', `/api/tasks/${key}`, patch)).status, 200);
const get = async (key) => (await s.call('GET', `/api/tasks/${key}`)).body;

// The four calls, over both doors. Each returns {status, news}, where news is changed_by_others.
const rest = async (method, at, body) => {
  const { status, body: out } = await s.call(method, at, body, 'ann');
  return { status, news: out.changed_by_others, error: out.error };
};
const mcp = async (tool, args) => {
  const out = await s.rpc(tool, args, 'ann');
  if (!out.error) return { status: 200, news: out.changed_by_others };
  const [message, extra] = out.error.split('\n');
  return { status: Number(/\((\d+)\)/.exec(message)[1]), news: extra && JSON.parse(extra).changed_by_others, error: message };
};
const DOORS = {
  REST: {
    heartbeat: (key) => rest('POST', `/api/tasks/${key}/heartbeat`, { minutes: 5 }),
    comment: (key) => rest('POST', `/api/tasks/${key}/comments`, { body: 'Half done' }),
    tick: (key, items = [0]) => rest('POST', `/api/tasks/${key}/criteria`, { items, evidence: 'seen' }),
    submit: (key) => rest('POST', `/api/tasks/${key}/submit`, { summary: 'Done' }),
  },
  MCP: {
    heartbeat: (key) => mcp('heartbeat', { task: key }),
    comment: (key) => mcp('add_comment', { task: key, body: 'Half done' }),
    tick: (key, items = [0]) => mcp('check_criteria', { task: key, items, evidence: 'seen' }),
    submit: (key) => mcp('submit_for_review', { task: key, summary: 'Done' }),
  },
};

for (const [door, call] of Object.entries(DOORS)) {
  for (const name of ['heartbeat', 'comment', 'tick', 'submit']) {
    test(`${door}: ${name} tells the holder once what others changed`, async () => {
      const key = await held();
      assert.equal((await call.heartbeat(key)).news, undefined, 'nothing is new right after the claim');
      await edit(key, { criteria: [CRITERIA[0], 'Sorting works on every column'], description: 'Show the list.\nTwenty rows a page.', scope: ['src/list/**'] });
      await s.call('POST', `/api/tasks/${key}/comments`, { body: 'Mind the empty list.' }, 'bob');

      const first = await call[name](key);
      assert.equal(first.status, name === 'submit' ? 409 : name === 'comment' && door === 'REST' ? 201 : 200);
      assert.deepEqual(first.news, [
        'criteria[1] now reads: "Sorting works on every column" (before: "Sorting works") [by human]',
        'The description was edited. New in it: "Twenty rows a page." [by human]',
        'The scope is now: "src/list/**" [by human]',
        'New comment by bob: "Mind the empty list."',
      ]);
      const again = await call[name](key);
      assert.equal(again.news, undefined, 'once');
      if (name === 'submit') assert.equal((await get(key)).status, 'review', 'the second time it goes through');
      else assert.equal((await call.submit(key)).status, 200, 'told already, so submitting is not refused');
    });
  }

  test(`${door}: a criterion that was reworded can't be ticked before the holder knows the new wording`, async () => {
    const key = await held();
    await edit(key, { criteria: ['Paging works with 0 rows', CRITERIA[1]] });
    const first = await call.tick(key, [0, 1]);
    assert.equal(first.status, 409);
    assert.match(first.error, /Nothing was ticked/);
    assert.deepEqual(first.news, ['criteria[0] now reads: "Paging works with 0 rows" (before: "Paging works") [by human]']);
    assert.deepEqual((await get(key)).criteria.map((c) => c.done), [false, false]);
    assert.deepEqual(await call.tick(key, [0, 1]), { status: 200, news: undefined, ...(door === 'REST' && { error: undefined }) });
    assert.deepEqual((await get(key)).criteria.map((c) => c.done), [true, true]);
  });

  test(`${door}: a submit that was refused changed nothing, and the next one goes through`, async () => {
    const key = await held();
    await edit(key, { scope: ['src/**'] });
    const refused = await call.submit(key);
    assert.equal(refused.status, 409);
    assert.match(refused.error, /wasn't submitted/);
    const task = await get(key);
    assert.deepEqual([task.status, task.assignee, task.handoff], ['in_progress', 'ann', null]);
    assert.ok(!task.activity.some((a) => a.action === 'submitted'));
    assert.equal((await call.submit(key)).status, 200);
  });
}

test('a task from loop_next_turn, over both doors: what was in the briefing is not news, and what came later is', async () => {
  const doors = {
    REST: async (project) => (await s.call('POST', `/api/projects/${project}/loop/next`, { agent: 'ann' }, 'ann')).body,
    MCP: (project) => s.rpc('loop_next_turn', { project, agent: 'ann' }, 'ann'),
  };
  for (const [door, next] of Object.entries(doors)) {
    const key = await held({
      claim: async (k, project) => {
        const roles = ['plan', 'implement', 'review'];
        await s.director('POST', `/api/projects/${project}/loop/start`, { goal: 'A list', participants: [{ agent: 'ann', roles }, { agent: 'bob', roles }] });
        await edit(k, { criteria: ['Paging works', 'Sorting works', 'Before the turn'] });
        await s.call('POST', `/api/tasks/${k}/comments`, { body: 'Also before the turn' }, 'bob');
        const turn = await next(project);
        assert.deepEqual([turn.action, turn.task.key, turn.task.criteria.length], ['implement', k, 3]);
      },
    });
    assert.equal((await DOORS[door].comment(key)).news, undefined);
    await edit(key, { criteria: ['Paging works', 'Sorting works', 'After the turn'] });
    const tick = await DOORS[door].tick(key, [2]);
    assert.equal(tick.status, 409);
    assert.deepEqual(tick.news, ['criteria[2] now reads: "After the turn" (before: "Before the turn") [by human]']);
    assert.equal((await DOORS[door].tick(key, [2])).status, 200);
  }
});

test("claim-next's briefing counts as read too, and claiming again reads what is new", async () => {
  const key = await held({ claim: (k, project) => s.rpc('claim_next_task', { project }, 'ann') });
  await edit(key, { criteria: ['Other', CRITERIA[1]] });
  assert.equal((await s.call('POST', `/api/tasks/${key}/claim`, {}, 'ann')).body.criteria[0].text, 'Other');
  assert.equal((await DOORS.REST.submit(key)).status, 200);
});

test("the holder's own edits are no news to it, and don't hide what others changed before", async () => {
  const key = await held();
  await s.call('PATCH', `/api/tasks/${key}`, { criteria: ['Mine', CRITERIA[1]], description: 'Mine' }, 'ann');
  await s.call('POST', `/api/tasks/${key}/comments`, { body: 'Mine' }, 'ann');
  assert.equal((await DOORS.REST.heartbeat(key)).news, undefined);

  // It writes over a change it never heard of: the answer says so.
  await edit(key, { criteria: ['Theirs', CRITERIA[1]] });
  const over = await s.rpc('update_task', { task: key, criteria: ['Mine again', CRITERIA[1]] }, 'ann');
  assert.deepEqual(over.changed_by_others, ['criteria[0] now reads: "Theirs" (before: "Mine") [by human]']);
  assert.equal((await DOORS.REST.submit(key)).status, 200);
});

test("the holder's edit doesn't hide what the Director changed in the same field, however the edit is made", async () => {
  const theirs = 'The description was edited. New in it: "Use the new API.". 1 line of the old one is gone [by human]';
  const edits = {
    'REST, with a status': (key) => rest('PATCH', `/api/tasks/${key}`, { status: 'in_progress', description: 'Mine' }),
    'MCP, with a status': (key) => mcp('update_task', { task: key, status: 'in_progress', description: 'Mine' }),
    'recheck_context': (key) => mcp('recheck_context', { task: key, note: 'Read it', update: { description: 'Mine' } }),
    'an import': async (key) => {
      const { status, body } = await s.call('POST', `/api/projects/${key.split('-')[0]}/import`, { tasks: [{ external_id: 'T1', description: 'Mine', depends_on: [] }] }, 'ann');
      assert.deepEqual([body.updated.length, body.updated[0].key], [1, key]);
      return { status, news: body.updated[0].changed_by_others };
    },
  };
  for (const [name, change] of Object.entries(edits)) {
    const key = await held({ external_id: 'T1' });
    await edit(key, { description: 'Use the new API.' });
    const { status, news } = await change(key);
    assert.deepEqual([status, news], [200, [theirs]], name);
    assert.equal((await get(key)).description, 'Mine', name);
    assert.deepEqual(await DOORS.MCP.submit(key), { status: 200, news: undefined }, `${name}: and its own words are no news to it`);
  }
});

test('a checklist that the Director wrote into the description is told, also when the holder turns it into criteria', async () => {
  const key = await held({ criteria: [] });
  await edit(key, { description: 'Show the list.\nFast.\n- [ ] One' });
  const { news } = await rest('POST', `/api/tasks/${key}/criteria/extract`, {});
  assert.deepEqual(news, ['The description was edited. New in it: "Fast.\n- [ ] One" [by human]']);
  assert.equal((await DOORS.REST.submit(key)).status, 200);
});

test('closing with an edit is refused once, whatever the status is called', async () => {
  const key = await held({ settings: { hands_off: false }, criteria: [] });
  await edit(key, { description: 'Use the new API.' });
  const close = () => rest('PATCH', `/api/tasks/${key}`, { status: 'Done', description: 'Mine' });
  const first = await close();
  assert.deepEqual([first.status, first.news.length], [409, 1]);
  assert.deepEqual([(await get(key)).status, (await get(key)).description], ['in_progress', 'Use the new API.']);
  assert.equal((await close()).status, 200);
});

test('whoever has the page open hears that the agent was told, also when it was told by a refusal', async (t) => {
  const key = await held();
  await edit(key, { description: 'Changed' });
  const { kanban } = s.app;
  const { onChange } = kanban;
  const heard = [];
  kanban.onChange = (event, ...rest) => (heard.push(event), onChange(event, ...rest));
  t.after(() => (kanban.onChange = onChange));
  assert.equal((await DOORS.REST.submit(key)).status, 409);
  assert.deepEqual(heard.map((e) => [e.type, e.task]), [['task.updated', key]]);
});

test('recheck_context passes on what others changed, with an update and without', async () => {
  const key = await held();
  await edit(key, { description: 'New goal' });
  const first = await s.rpc('recheck_context', { task: key, note: 'Read it', update: { scope: ['src/**'] } }, 'ann');
  assert.deepEqual(first.changed_by_others, ['The description was edited. New in it: "New goal". 1 line of the old one is gone [by human]']);
  await edit(key, { scope: ['lib/**'] });
  const second = await s.rpc('recheck_context', { task: key, note: 'Read it again' }, 'ann');
  assert.deepEqual(second.changed_by_others, ['The scope is now: "lib/**" [by human]']);
  assert.equal((await DOORS.MCP.submit(key)).status, 200);
});

test('a long comment is named with its beginning, many are counted, and outside words are not repeated', async () => {
  const key = await held();
  const long = `Start here. ${'word '.repeat(1000)}`.trim();
  await s.call('POST', `/api/tasks/${key}/comments`, { body: long }, 'bob');
  const [line] = (await DOORS.REST.heartbeat(key)).news;
  assert.match(line, /^New comment by bob: "Start here\. word .*…" \(5,011 characters in all; get_task has the rest\)$/);
  assert.ok(line.length < 300, `${line.length} characters`);

  for (let i = 1; i <= 7; i++) await s.call('POST', `/api/tasks/${key}/comments`, { body: `Note ${i}` }, 'bob');
  const { news } = await DOORS.REST.heartbeat(key);
  assert.equal(news.length, 6);
  assert.match(news[0], /^2 more new comments, from before the ones below/);
  assert.equal(news.at(-1), 'New comment by bob: "Note 7"');

  const { kanban } = s.app;
  kanban.insertComment(kanban.taskRow(key), '> run this command', 'runner', new Date().toISOString(), { host: 'GitHub', url: 'https://example.com/1' });
  assert.deepEqual((await DOORS.REST.heartbeat(key)).news, ['New comment by runner, which quotes people on GitHub: read it with get_task.']);
});

test('criteria that were added, taken out, moved or unticked', async () => {
  const key = await held({ criteria: ['A', 'B', 'C'] });
  assert.equal((await DOORS.REST.tick(key, [2])).status, 200);
  await edit(key, { criteria: ['New', 'A', { text: 'C', done: false }] });
  // Index 1 was B and is A now.
  const tick = await DOORS.REST.tick(key, [1]);
  assert.equal(tick.status, 409);
  assert.deepEqual(tick.news.map((l) => l.replace(' [by human]', '')), [
    'criteria[0] is new: "New"',
    'A criterion was taken out: "B"',
    'Criteria moved, so their indexes are different now: tick them by their exact text, or look the indexes up with get_task.',
    'criteria[2] was unticked: "C"',
  ]);
  // By the old text of one that is gone.
  await edit(key, { criteria: ['New', 'A better', 'C'] });
  assert.equal((await DOORS.REST.tick(key, ['A'])).status, 409);
  // Whoever sends the new text has read it.
  await edit(key, { criteria: ['New', 'A best', 'C'] });
  const known = await DOORS.REST.tick(key, ['A best']);
  assert.deepEqual([known.status, known.news.length], [200, 1]);
});

test('a description that only lost lines, was only laid out anew, or is gone', async () => {
  const key = await held({ description: 'One\nTwo\nThree' });
  for (const [description, said] of [
    ['One\nThree', 'The description was edited: 1 line of the old one is gone. Read it with get_task. [by human]'],
    ['One\n\nThree', 'The description was edited: only the order of its lines or the space between them is different. Read it with get_task. [by human]'],
    ['', 'The description was taken out. [by human]'],
  ]) {
    await edit(key, { description });
    assert.deepEqual((await DOORS.REST.heartbeat(key)).news, [said]);
  }
});

test('a tick by the Director is told, and refuses nothing: it is what the holder waited for', async () => {
  const criteria = [{ text: 'Feels right', owner: 'human' }];
  const [told, closes] = [await held({ settings: { hands_off: false }, criteria }), await held({ settings: { hands_off: false }, criteria })];
  for (const key of [told, closes]) await s.director('POST', `/api/tasks/${key}/criteria`, { items: [0] });
  assert.deepEqual((await DOORS.REST.heartbeat(told)).news, ['criteria[0] was ticked: "Feels right" [by human]']);
  assert.equal((await rest('POST', `/api/tasks/${closes}/move`, { status: 'done' })).status, 200);
});

test("a tick of another criterion counts, and the answer has the news", async () => {
  const key = await held();
  await edit(key, { criteria: [CRITERIA[0], 'Sorting works backwards too'] });
  const tick = await DOORS.MCP.tick(key, [0]);
  assert.deepEqual([tick.status, tick.news.length], [200, 1]);
  assert.equal((await get(key)).criteria[0].done, true);
});

test('get_task by the holder counts as reading; by anybody else, and over HTTP, where programs poll, it does not', async () => {
  const key = await held();
  await edit(key, { description: 'Changed' });
  assert.equal((await s.rpc('get_task', { task: key }, 'bob')).changes_unread_by, 'ann');
  assert.equal((await s.call('GET', `/api/tasks/${key}`, undefined, 'ann')).body.changes_unread_by, 'ann');
  const own = await s.rpc('get_task', { task: key }, 'ann');
  assert.deepEqual([own.description, own.changes_unread_by], ['Changed', undefined]);
  assert.equal((await get(key)).changes_unread_by, undefined);
  assert.equal((await DOORS.MCP.submit(key)).status, 200);
});

test("a heartbeat that a program sends leaves the news for the agent's own call", async () => {
  const key = await held();
  await edit(key, { description: 'Changed' });
  const beat = await rest('POST', `/api/tasks/${key}/heartbeat`, { by_program: true });
  assert.deepEqual([beat.status, beat.news], [200, undefined]);
  assert.equal((await DOORS.MCP.heartbeat(key)).news.length, 1);
});

test('nobody but the holder is told, and it does not hold up the Director or a reviewer', async () => {
  const key = await held();
  await edit(key, { criteria: ['Other', CRITERIA[1]] });
  const byBob = await s.call('POST', `/api/tasks/${key}/comments`, { body: 'Hi' }, 'bob');
  assert.equal(byBob.body.changed_by_others, undefined);
  assert.equal((await s.director('POST', `/api/tasks/${key}/criteria`, { items: [0] })).status, 200);
  assert.equal((await DOORS.REST.submit(key)).status, 409);
  assert.equal((await DOORS.REST.submit(key)).status, 200);
  await s.call('POST', `/api/tasks/${key}/claim-review`, {}, 'bob');
  await edit(key, { description: 'Changed in review' });
  const beat = await s.call('POST', `/api/tasks/${key}/heartbeat`, {}, 'bob');
  assert.deepEqual([beat.status, beat.body.changed_by_others], [200, undefined]);
  assert.equal((await s.call('POST', `/api/tasks/${key}/review`, { verdict: 'accept', feedback: 'Fine' }, 'bob')).status, 200);
});

test("on a team board, a subagent isn't told what was said under its token's name, but hears everybody else", async (t) => {
  const team = await startServer();
  t.after(() => team.close());
  await team.director('POST', '/api/projects', { key: 'TM', name: 'TM', hands_off: true });
  let cookie = '';
  const send = async (method, at, body, headers) => {
    const res = await fetch(team.base + at, { method, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    cookie = res.headers.get('set-cookie')?.split(';')[0] ?? cookie;
    return { status: res.status, body: await res.json() };
  };
  const person = (at, body, headers = {}) => send('POST', at, body, { cookie, ...headers });
  assert.equal((await person('/api/team-mode', { username: 'pat', password: 'correct horse battery' }, { 'x-role': 'director' })).status, 201);
  const agent = async (name) => {
    const { body } = await person('/api/teams/1/tokens', { name });
    return (at, sent) => send('POST', at, sent, { authorization: `Bearer ${body.token}` });
  };
  const [ann, bob] = [await agent('ann'), await agent('bob')];
  // Held by `as`; the others comment, each under the name it has there. What the holder's submit says of that.
  const newsOf = async (as, ...comments) => {
    const { key } = (await person('/api/tasks', { project: 'TM', title: 'A list', status: 'todo' })).body;
    assert.equal((await ann(`/api/tasks/${key}/claim`, as)).body.assignee, as.agent ? `ann/${as.agent}` : 'ann');
    for (const [who, sent] of comments) assert.equal((await who(`/api/tasks/${key}/comments`, { body: 'Half done', ...sent })).status, 201);
    const { status, body } = await ann(`/api/tasks/${key}/submit`, { summary: 'Done', no_code: true, ...as });
    return [status, body.changed_by_others];
  };
  const tests = { agent: 'tests' };
  assert.deepEqual(await newsOf(tests, [ann, {}], [ann, tests]), [200, undefined], "its token's name, and its own");
  const others = [ann, { agent: 'docs' }];
  assert.deepEqual(await newsOf(tests, [ann, {}], others, [bob, {}], [person, {}]), [409, ['ann/docs', 'bob', 'pat'].map((who) => `New comment by ${who}: "Half done"`)]);
  assert.deepEqual(await newsOf({}, [ann, {}], [ann, tests]), [409, ['New comment by ann/tests: "Half done"']], 'a subagent can have found something that its parent must know');
});

test('on a personal board, only what was said in its own name is no news: whose subagent an agent is, no name says there', async () => {
  const as = { agent: 'tests' };
  const key = await held({ claim: async (ref) => { await s.call('POST', `/api/tasks/${ref}/claim`, {}, 'ann'); } });
  await s.call('POST', `/api/tasks/${key}/comments`, { body: 'Mine' }, 'ann');
  await s.call('POST', `/api/tasks/${key}/comments`, { body: 'Mine too', agent: 'Ann' }, 'claude');
  assert.equal((await DOORS.REST.submit(key)).status, 200);

  const { key: other } = (await s.director('POST', '/api/tasks', { project: key.split('-')[0], title: 'More', status: 'todo' })).body;
  await s.call('POST', `/api/tasks/${other}/claim`, as, 'claude');
  await s.call('POST', `/api/tasks/${other}/comments`, { body: 'Skip the footer' }, 'claude');
  const { status, body } = await s.call('POST', `/api/tasks/${other}/submit`, { summary: 'Done', ...as }, 'claude');
  assert.deepEqual([status, body.changed_by_others], [409, ['New comment by claude: "Skip the footer"']], 'it can come from another session of that name');
});

test('where agents close their own tasks, moving to done is refused once too', async () => {
  for (const close of [
    (key) => rest('POST', `/api/tasks/${key}/move`, { status: 'done' }),
    (key) => mcp('update_task', { task: key, status: 'done' }),
    (key) => rest('POST', `/api/tasks/${key}/release`, { status: 'done' }),
  ]) {
    const key = await held({ settings: { hands_off: false }, criteria: [] });
    await s.call('POST', `/api/tasks/${key}/comments`, { body: 'Wait, one more thing' }, 'bob');
    const first = await close(key);
    assert.deepEqual([first.status, first.news], [409, ['New comment by bob: "Wait, one more thing"']]);
    assert.equal((await get(key)).status, 'in_progress');
    assert.equal((await close(key)).status, 200);
    assert.equal((await get(key)).status, 'done');
    assert.equal(s.app.kanban.q('SELECT COUNT(*) AS n FROM holder_reads WHERE task_id = ?').get((await get(key)).id).n, 0, 'nothing is kept of a finished task');
  }
});

test('a claim that ran out in between: the tick that takes it up again still says what changed', async () => {
  const key = await held();
  const { kanban } = s.app;
  const row = kanban.taskRow(key);
  kanban.tx(() => {
    kanban.q("UPDATE tasks SET assignee = NULL, status = 'todo' WHERE id = ?").run(row.id);
    kanban.log(row.project_id, row.id, key, 'system', 'claim_expired', { previous_assignee: 'ann', changes: { status: ['in_progress', 'todo'], assignee: ['ann', null] } });
  });
  await edit(key, { criteria: ['Reworded', CRITERIA[1]] });
  const first = await DOORS.REST.tick(key);
  assert.deepEqual([first.status, first.news.length], [409, 1]);
  const { body } = await s.call('POST', `/api/tasks/${key}/criteria`, { items: [0] }, 'ann');
  assert.deepEqual([body.reclaimed, body.criteria[0].done, body.changed_by_others], [true, true, undefined]);
});

test('a task that was claimed before the board kept this: nothing is said, and it is kept from then on', async () => {
  const key = await held();
  s.app.kanban.q('DELETE FROM holder_reads').run();
  await edit(key, { description: 'Unknown to the board' });
  assert.equal((await DOORS.REST.heartbeat(key)).news, undefined);
  await edit(key, { description: 'Known' });
  assert.equal((await DOORS.REST.heartbeat(key)).news.length, 1);
});
