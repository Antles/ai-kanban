// What keeps a loop honest with nobody watching: it never waits on something nobody will do, never repeats
// a failing task forever, and stops at its budgets.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.js';

let s;
before(async () => {
  s = await startServer();
});
after(() => s.close());

async function loop(key, { participants = ['ann', 'bob'], settings = {}, ...config } = {}) {
  await s.director('POST', '/api/projects', { key, name: key, hands_off: true, ...settings });
  const res = await s.call('POST', `/api/projects/${key}/loop/start`, { goal: 'Build it', participants, config });
  assert.equal(res.status, 200, JSON.stringify(res.body));
}
const task = async (project, title, extra = {}) => (await s.call('POST', '/api/tasks', { project, title, status: 'todo', ...extra }, 'ann')).body.key;
const next = async (key, agent) => (await s.call('POST', `/api/projects/${key}/loop/next`, { agent }, agent)).body;
const status = async (key) => (await s.call('GET', `/api/projects/${key}/loop`)).body;
const get = async (key) => (await s.call('GET', `/api/tasks/${key}`)).body;
const submit = (key, agent) => s.call('POST', `/api/tasks/${key}/submit`, { summary: 'did it' }, agent);
const verdict = (key, agent, v, extra = {}) => s.call('POST', `/api/tasks/${key}/review`, { verdict: v, feedback: 'because', ...extra }, agent);
const db = () => s.app.kanban.db;
// Moves the loop's past back, as if the time had gone by.
const age = (key, minutes) => {
  const at = new Date(Date.now() - minutes * 60_000).toISOString();
  const { id } = db().prepare('SELECT id FROM projects WHERE key = ?').get(key);
  db().prepare('UPDATE activity SET created_at = ? WHERE project_id = ?').run(at, id);
  db().prepare('UPDATE project_loops SET resumed_at = ? WHERE project_id = ?').run(at, id);
  db().prepare('UPDATE tasks SET updated_at = ? WHERE project_id = ?').run(at, id);
};

// One full failure: whoever gets the task submits it, and the other sends it back.
async function fail(project, key) {
  for (const a of ['ann', 'bob']) {
    const turn = await next(project, a);
    if (turn.action !== 'implement') continue;
    assert.equal(turn.task.key, key);
    await submit(key, a);
    const other = a === 'ann' ? 'bob' : 'ann';
    assert.equal((await next(project, other)).action, 'review');
    await verdict(key, other, 'changes');
    return a;
  }
  return null;
}

test('To Do blocked by the backlog gets a planning turn that says why, not an endless wait', async () => {
  await loop('BLK');
  const blocker = (await s.call('POST', '/api/tasks', { project: 'BLK', title: 'First' }, 'ann')).body.key;
  const blocked = await task('BLK', 'Second', { depends_on: [blocker] });
  const turn = await next('BLK', 'ann');
  assert.equal(turn.action, 'plan');
  assert.equal(turn.why, 'unblock');
  assert.deepEqual(turn.stuck, [{ key: blocked, why: `is blocked by ${blocker} (Backlog)` }]);
  assert.match(turn.instructions, /none can start/);
  await s.call('POST', `/api/tasks/${blocker}/move`, { status: 'todo' }, 'ann');
  assert.equal((await next('BLK', 'bob')).task.key, blocker);
});

test('setup steps nobody has done are planned for, not waited on', async () => {
  await loop('SETUP');
  const key = await task('SETUP', 'Needs a tool', { prerequisites: ['Install the thing'] });
  const turn = await next('SETUP', 'ann');
  assert.equal(turn.why, 'unblock');
  assert.match(turn.stuck[0].why, /needs setup first: "Install the thing"/);
  assert.equal(turn.stuck[0].key, key);
});

test('planning that changes nothing pauses the loop with the reasons', async () => {
  await loop('IDLE');
  const blocker = (await s.call('POST', '/api/tasks', { project: 'IDLE', title: 'First' }, 'ann')).body.key;
  await task('IDLE', 'Second', { depends_on: [blocker] });
  for (let i = 0; i < 3; i++) assert.equal((await next('IDLE', 'ann')).action, 'plan');
  const turn = await next('IDLE', 'ann');
  assert.equal(turn.action, 'stop');
  assert.equal(turn.loop_status, 'paused');
  assert.match(turn.reason, /Planned 3 times in a row without changing the board.*IDLE-2 is blocked by IDLE-1/);
});

test('a task that keeps failing is replanned, then given to an agent that has not failed it, then shelved', async () => {
  await loop('FAILS', { max_review_rounds: 2 });
  const key = await task('FAILS', 'Impossible');
  const other = await task('FAILS', 'Fine', { priority: 'low' });
  const first = await fail('FAILS', key);
  await fail('FAILS', key);
  assert.equal((await get(key)).escalation.state, 'open');
  assert.equal((await get(key)).assignee, null);

  const plan = await next('FAILS', 'ann');
  assert.equal(plan.why, 'replan');
  assert.equal(plan.failing_tasks[0].key, key);
  assert.equal(plan.failing_tasks[0].feedback.length, 2);
  assert.match(plan.instructions, /Repeating it unchanged will fail again/);
  // While it's being rethought nobody gets it; they get other work.
  const meanwhile = await next('FAILS', 'bob');
  assert.equal(meanwhile.task.key, other);
  await submit(other, 'bob');
  assert.equal((await next('FAILS', 'ann')).task.key, other);
  await verdict(other, 'ann', 'accept');
  // Whoever failed it steps back for the one who didn't.
  const again = await next('FAILS', first);
  assert.notEqual(again.action, 'implement');

  for (let i = 0; i < 40 && !(await get(key)).shelved; i++) await fail('FAILS', key);
  const shelved = await get(key);
  assert.equal(shelved.shelved, true);
  assert.equal(shelved.status, 'backlog');
  assert.match(shelved.comments.at(-1).body, /Shelved/);

  // The loop can finish without it, and says so.
  const turn = await next('FAILS', 'ann');
  assert.equal(turn.action, 'plan');
  assert.equal(turn.backlog_tasks.length, 0);
  assert.equal(turn.shelved_tasks[0].key, key);
  assert.equal((await s.call('POST', '/api/projects/FAILS/loop/complete', { mode: 'propose', summary: 'All but one' }, 'ann')).status, 200);
  const audit = await next('FAILS', 'bob');
  assert.equal(audit.action, 'verify_completion');
  assert.equal(audit.shelved_tasks[0].key, key);
});

test('moving a shelved task back to To Do gives it another go', async () => {
  await loop('SHELF');
  const key = await task('SHELF', 'Again');
  db().prepare("UPDATE tasks SET shelved = 1, status = 'backlog', escalation = '{\"state\":\"cleared\",\"plans\":3,\"failed_by\":[\"ann\"],\"rounds_at\":4}' WHERE title = 'Again'").run();
  assert.equal((await get(key)).shelved, true);
  await s.director('POST', `/api/tasks/${key}/move`, { status: 'todo' });
  const back = await get(key);
  assert.equal(back.shelved, undefined);
  assert.equal(back.escalation, undefined);
});

test('the round limit still only unassigns when no loop is running', async () => {
  await s.director('POST', '/api/projects', { key: 'NOLOOP', name: 'x', hands_off: true, max_review_rounds: 1 });
  const key = await task('NOLOOP', 'T');
  await s.call('POST', `/api/tasks/${key}/claim`, {}, 'ann');
  await submit(key, 'ann');
  const res = await verdict(key, 'bob', 'changes');
  assert.equal(res.body.review_limit_reached, true);
  assert.equal(res.body.assignee, null);
  assert.equal(res.body.escalation, undefined);
});

test('the loop stops at its token, cost and time budgets', async () => {
  for (const [key, config, usage, want] of [
    ['TOK', { max_tokens: 1000 }, { input_tokens: 900, output_tokens: 200 }, /Used 1100 of 1000 tokens/],
    ['USD', { max_cost_usd: 1.5 }, { cost_usd: 2 }, /Spent \$2 of \$1\.5/],
  ]) {
    await loop(key, config);
    await task(key, 'T');
    assert.equal((await next(key, 'ann')).action, 'implement');
    await s.call('POST', `/api/projects/${key}/usage`, usage, 'ann');
    const turn = await next(key, 'bob');
    assert.equal(turn.loop_status, 'paused');
    assert.match(turn.reason, want);
    assert.match((await status(key)).stop_reason, want);
  }
  await loop('MIN', { max_minutes: 60 });
  await task('MIN', 'T');
  age('MIN', 61);
  assert.match((await next('MIN', 'ann')).reason, /Used its 60 minutes/);
});

test('time spent paused does not count towards max_minutes', async () => {
  await loop('CLOCK', { max_minutes: 60 });
  age('CLOCK', 40);
  await s.call('PATCH', '/api/projects/CLOCK/loop', { status: 'paused' });
  const paused = (await status('CLOCK')).active_ms;
  assert.ok(paused >= 40 * 60_000 && paused < 41 * 60_000, String(paused));
  await s.call('PATCH', '/api/projects/CLOCK/loop', { status: 'running' });
  await task('CLOCK', 'T');
  assert.equal((await next('CLOCK', 'ann')).action, 'implement');
  assert.ok((await status('CLOCK')).active_ms < 41 * 60_000);
});

test('a task over its own budget is replanned instead of handed out again', async () => {
  await loop('TBUD', { task_max_tokens: 500 });
  const key = await task('TBUD', 'Hungry');
  const turn = await next('TBUD', 'ann');
  assert.equal(turn.task.key, key);
  await s.call('POST', '/api/projects/TBUD/usage', { task: key, input_tokens: 600 }, 'ann');
  await s.call('POST', `/api/tasks/${key}/release`, {}, 'ann');
  assert.notEqual((await next('TBUD', 'bob')).action, 'implement');
  const plan = await next('TBUD', 'ann');
  assert.equal(plan.why, 'replan');
  assert.match(plan.failing_tasks[0].reason, /over its budget of 500 tokens \(600 used\)/);
});

test('a task handed back three times unsubmitted is replanned; running out of usage does not count', async () => {
  await loop('BACK');
  const key = await task('BACK', 'Slippery');
  for (const body of [{ out_of_usage: true }, {}, {}, {}]) {
    assert.equal((await next('BACK', 'ann')).task.key, key);
    await s.call('POST', `/api/tasks/${key}/release`, body, 'ann');
  }
  assert.notEqual((await next('BACK', 'bob')).action, 'implement');
  const plan = await next('BACK', 'ann');
  assert.equal(plan.why, 'replan');
  assert.match(plan.failing_tasks[0].reason, /handed back 3 times/);
});

test('a heartbeat keeps the claim of an agent that works in silence', async () => {
  await loop('BEAT');
  const key = await task('BEAT', 'Long');
  await next('BEAT', 'ann');
  age('BEAT', 45);
  assert.equal((await s.call('POST', `/api/tasks/${key}/heartbeat`, {}, 'bob')).status, 409);
  assert.equal((await s.call('POST', `/api/tasks/${key}/heartbeat`, {}, 'ann')).status, 200);
  await next('BEAT', 'bob');
  assert.equal((await get(key)).assignee, 'ann');
  s.app.kanban.beats.clear();
  await next('BEAT', 'bob');
  assert.equal((await get(key)).assignee, 'bob', 'without one, the claim runs out');
});

test('an agent that hangs up while waiting is not given work it will never see', async (t) => {
  await loop('GONE');
  await s.call('POST', '/api/projects/GONE/loop/next', { agent: 'bob' }, 'bob'); // bob is planning, so ann waits
  for (const [url, body] of [
    ['/api/projects/GONE/loop/next', { agent: 'ann', wait_seconds: 20 }],
    ['/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'loop_next_turn', arguments: { project: 'GONE', agent: 'ann', wait_seconds: 20 } } }],
  ]) {
    // The signal of the request that the board holds: it says when the board has seen the hang-up. The loop goes on only once there is work
    // for whoever waited, so that it would hand it out if it didn't look whether they are still there.
    const { waitForChange, nextLoopTurn } = s.app.kanban;
    let held;
    let answer;
    let goOn;
    const work = new Promise((r) => (goOn = r));
    s.app.kanban.waitForChange = async (project, ms, signal) => {
      const event = await waitForChange(project, ms, (held = signal));
      await work;
      return event;
    };
    s.app.kanban.nextLoopTurn = (...args) => (answer = nextLoopTurn.apply(s.app.kanban, args));
    t.after(() => {
      goOn();
      Object.assign(s.app.kanban, { waitForChange, nextLoopTurn });
    });
    const until = async (what) => {
      for (let i = 0; !what(); i++) {
        assert.ok(i < 500, 'the board never got there');
        await new Promise((r) => setTimeout(r, 10));
      }
    };
    const hangUp = new AbortController();
    const poll = fetch(s.base + url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-agent': 'ann' }, body: JSON.stringify(body), signal: hangUp.signal });
    await until(() => held);
    hangUp.abort();
    await assert.rejects(poll);
    await until(() => held.aborted);
    const key = await task('GONE', 'Work');
    goOn();
    assert.equal((await answer).action, 'wait');
    const { status, assignee } = await get(key);
    assert.deepEqual([status, assignee], ['todo', null], 'nobody got it');
    Object.assign(s.app.kanban, { waitForChange, nextLoopTurn });
    await s.director('DELETE', `/api/tasks/${key}`);
  }
});

test('a loop nobody can move pauses after stuck_minutes and says what it needs', async () => {
  await loop('STUCK', { participants: [{ agent: 'ann', roles: ['implement'] }, { agent: 'bob', roles: ['implement'] }] });
  const key = await task('STUCK', 'T');
  assert.equal((await next('STUCK', 'ann')).task.key, key);
  await submit(key, 'ann');
  const wait = await next('STUCK', 'bob');
  assert.equal(wait.action, 'wait');
  assert.match(wait.reason, /can only be reviewed by an agent other than ann/);
  age('STUCK', 31);
  const turn = await next('STUCK', 'bob');
  assert.equal(turn.loop_status, 'paused');
  assert.match(turn.reason, /^Stuck for 30 minutes\. .*other than ann/);
});

test('a loop whose partner is only away waits for it, however long', async () => {
  await loop('AWAY');
  const key = await task('AWAY', 'T');
  await next('AWAY', 'ann');
  await submit(key, 'ann');
  age('AWAY', 600);
  assert.equal((await next('AWAY', 'ann')).action, 'wait');
  assert.equal((await status('AWAY')).status, 'running');
});

test('a replaced planner that never came back does not keep its failing tasks', async () => {
  await loop('LOST', { max_review_rounds: 1 });
  const key = await task('LOST', 'T');
  await fail('LOST', key);
  assert.equal((await next('LOST', 'ann')).why, 'replan');
  assert.equal((await get(key)).escalation.state, 'planning');
  await s.call('PATCH', '/api/projects/LOST/loop', { clear_plan_lock: true });
  assert.equal((await next('LOST', 'bob')).why, 'replan');
});

test('bad budgets are refused', async () => {
  await s.director('POST', '/api/projects', { key: 'BADCFG', name: 'x', hands_off: true });
  for (const config of [{ max_tokens: -1 }, { max_cost_usd: 'lots' }, { stuck_minutes: -5 }]) {
    const res = await s.call('POST', '/api/projects/BADCFG/loop/start', { goal: 'g', participants: ['a', 'b'], config });
    assert.equal(res.status, 400, JSON.stringify(config));
  }
});

test('work goes to the agent with the better record on that kind of task, within a priority', async () => {
  await loop('ROUTE', { max_review_rounds: 50 });
  const history = async (agent, reviewer, type, verdicts) => {
    for (const v of verdicts) {
      const key = await task('ROUTE', `${agent} ${type}`, { type });
      await s.call('POST', `/api/tasks/${key}/claim`, {}, agent);
      await submit(key, agent);
      await verdict(key, reviewer, v);
      if (v === 'changes') await s.director('DELETE', `/api/tasks/${key}`);
    }
  };
  await history('ann', 'bob', 'bug', Array(6).fill('accept'));
  await history('bob', 'ann', 'chore', Array(6).fill('accept'));
  // A deleted task leaves no record, so the poor records are made of accepted-late work.
  const poor = async (agent, reviewer, type) => {
    const key = await task('ROUTE', `${agent} ${type}`, { type });
    await s.call('POST', `/api/tasks/${key}/claim`, {}, agent);
    for (let i = 0; i < 6; i++) {
      await submit(key, agent);
      await verdict(key, reviewer, i < 5 ? 'changes' : 'accept');
      if (i < 5) await s.call('POST', `/api/tasks/${key}/claim`, {}, agent);
    }
  };
  await poor('ann', 'bob', 'chore');
  await poor('bob', 'ann', 'bug');

  const chore = await task('ROUTE', 'New chore', { type: 'chore' });
  const bug = await task('ROUTE', 'New bug', { type: 'bug' });
  assert.equal((await next('ROUTE', 'ann')).task.key, bug, 'ann is better at bugs, though the chore is first');
  assert.equal((await next('ROUTE', 'bob')).task.key, chore);
  const urgent = await task('ROUTE', 'Urgent chore', { type: 'chore', priority: 'urgent' });
  await task('ROUTE', 'Another bug', { type: 'bug' });
  await s.call('POST', `/api/tasks/${bug}/release`, { status: 'backlog' }, 'ann');
  assert.equal((await next('ROUTE', 'ann')).task.key, urgent, 'priority still comes first');
});

test('with three agents, a reviewer from another provider goes first', async () => {
  await loop('CROSS', { participants: [{ agent: 'c1', provider: 'anthropic' }, { agent: 'c2', provider: 'anthropic' }, { agent: 'x1', provider: 'openai' }] });
  const key = await task('CROSS', 'T');
  await next('CROSS', 'c1');
  await next('CROSS', 'x1');
  await submit(key, 'c1');
  assert.equal((await next('CROSS', 'c2')).action, 'wait', "it's left to the other provider");
  assert.equal((await next('CROSS', 'x1')).task.key, key);
  await s.call('POST', `/api/tasks/${key}/release`, {}, 'x1');
  const task2 = db().prepare("SELECT id, handoff FROM tasks WHERE title = 'T' ORDER BY id DESC").get();
  const old = { ...JSON.parse(task2.handoff), submitted_at: new Date(Date.now() - 11 * 60_000).toISOString() };
  db().prepare('UPDATE tasks SET handoff = ? WHERE id = ?').run(JSON.stringify(old), task2.id);
  assert.equal((await next('CROSS', 'c2')).task.key, key, 'but not forever');
});
