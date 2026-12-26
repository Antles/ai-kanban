// A CLI that the bridge starts with board tools gets a prompt, not the turn itself. The prompt names the call that returns the briefing (KB-197).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { buildTurnPrompt } from '../scripts/loop-bridge.js';
import { startServer } from './helpers.js';

const RULE = 'Never use tabs.';
let s;
before(async () => {
  s = await startServer();
});
after(() => s.close());

const next = (key, agent) => s.rpc('loop_next_turn', { project: key, agent });

// Does what the prompt says, over MCP and over HTTP, as the agent that it was made for.
async function follow(turn, project, agent) {
  const prompt = buildTurnPrompt(project, agent, turn, s.base);
  const [, tool, task] = prompt.match(/call (\w+) \(task: "([^"]+)"\)/) ?? assert.fail(`no call in:\n${prompt}`);
  const [, method, route] = prompt.match(/\b(POST|GET) (\/api\/\S+) over HTTP/) ?? assert.fail(`no route in:\n${prompt}`);
  assert.ok(prompt.indexOf(tool) < prompt.indexOf('Instructions:'), 'before the instructions, which say to read the briefing');
  const overHttp = await s.call(method, route, {}, agent);
  assert.equal(overHttp.status, 200, JSON.stringify(overHttp.body));
  return { tool, briefings: [await s.rpc(tool, { task, agent }), overHttp.body] };
}

function hasTheRules(briefing, key) {
  assert.equal(briefing.key, key, JSON.stringify(briefing));
  assert.match(briefing.agent_brief, new RegExp(RULE));
  assert.deepEqual(briefing.decisions.map((d) => d.title), ['Dates are in UTC']);
  assert.deepEqual(briefing.other_decisions.list.map((d) => d.title), ['Another matter']);
}

test('the call that a building or review prompt names returns the rules and decisions to the agent that holds the task', async () => {
  await s.director('POST', '/api/projects', { key: 'BB', name: 'BB', hands_off: true, agent_brief: RULE });
  await s.director('POST', '/api/projects/BB/decisions', { title: 'Dates are in UTC', decision: 'Always.', tags: ['dates'] });
  await s.director('POST', '/api/projects/BB/decisions', { title: 'Another matter', decision: 'Yes.', tags: ['else'] });
  const { key } = await s.rpc('create_task', { project: 'BB', title: 'Show the date', status: 'todo', labels: ['dates'] });
  await s.rpc('loop_start', { project: 'BB', goal: 'Dates', participants: ['ann', 'bob'], agent: 'ann' });

  const building = async (rework) => {
    const turn = await next('BB', 'ann');
    assert.equal(turn.action, 'implement', JSON.stringify(turn));
    assert.equal(turn.is_rework, rework);
    const { tool, briefings } = await follow(turn, 'BB', 'ann');
    assert.equal(tool, 'claim_task');
    for (const b of briefings) {
      hasTheRules(b, key);
      assert.equal(b.status, 'in_progress');
      assert.equal(b.assignee, 'ann');
    }
    await s.rpc('submit_for_review', { task: key, summary: 'done', agent: 'ann' });
  };
  await building(false);

  // Why the prompt has to say it: the call that an agent would guess has neither.
  const guessed = await s.rpc('get_task', { task: key, agent: 'ann' });
  assert.equal(guessed.agent_brief, undefined);
  assert.equal(guessed.decisions, undefined);

  const review = await next('BB', 'bob');
  assert.equal(review.action, 'review', JSON.stringify(review));
  const { tool, briefings } = await follow(review, 'BB', 'bob');
  assert.equal(tool, 'claim_review');
  for (const b of briefings) {
    hasTheRules(b, key);
    assert.equal(b.status, 'review');
    assert.equal(b.review_assignee, 'bob');
    assert.equal(b.review_round, 1);
  }

  assert.equal((await s.rpc('review_task', { task: key, verdict: 'changes', feedback: 'Wrong day', agent: 'bob' })).error, undefined);
  await building(true);
});

test("reading the briefing again doesn't start the time of the work again, and a new claim does", async () => {
  await s.director('POST', '/api/projects', { key: 'TT', name: 'TT', hands_off: true });
  const { key } = await s.rpc('create_task', { project: 'TT', title: 'Slow', status: 'todo' });
  // As if everything so far had happened that much earlier.
  const earlier = (minutes) => {
    for (const { id, created_at: at } of s.app.kanban.q("SELECT id, created_at FROM activity WHERE task_id = (SELECT t.id FROM tasks t JOIN projects p ON p.id = t.project_id WHERE p.key = 'TT')").all()) {
      s.app.kanban.q('UPDATE activity SET created_at = ? WHERE id = ?').run(new Date(Date.parse(at) - minutes * 60_000).toISOString(), id);
    }
  };
  const minutes = async (agent) => Math.round((await s.call('GET', '/api/projects/TT/scoreboard')).body.agents.find((a) => a.agent === agent).median_minutes);

  await s.rpc('claim_task', { task: key, agent: 'ann' });
  earlier(20);
  await s.rpc('release_task', { task: key, agent: 'ann' });
  await s.rpc('claim_task', { task: key, agent: 'bob' });
  earlier(30);
  await s.rpc('claim_task', { task: key, agent: 'bob' });
  await s.rpc('submit_for_review', { task: key, summary: 'done', agent: 'bob' });
  assert.equal(await minutes('bob'), 30);
});
