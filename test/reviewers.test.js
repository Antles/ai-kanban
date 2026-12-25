// Who may review whose work: the project setting reviewer_rule. docs/design/teams.md, section 3.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cheapPasswords, startServer, tempRepo } from './helpers.js';

const PASSWORD = 'correct horse battery';
cheapPasswords();

// A team board with the admin ann, the member bob, a hands-off project APP and their agents' tokens.
async function team(t, { rule, people = ['bob'] } = {}) {
  const s = await startServer();
  t.after(() => s.close());
  await s.director('POST', '/api/projects', { key: 'APP', hands_off: true });
  const sender = (headers) => {
    const who = {
      cookie: '',
      async call(method, route, body) {
        const res = await fetch(s.base + route, {
          method,
          headers: { 'content-type': 'application/json', ...headers, ...(who.cookie && { cookie: who.cookie }) },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        if (!headers?.authorization) who.cookie = res.headers.get('set-cookie')?.split(';')[0] ?? who.cookie;
        return { status: res.status, body: await res.json().catch(() => null) };
      },
      async tool(name, args = {}) {
        const { body } = await who.call('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
        const text = body.result.content[0].text;
        return body.result.isError ? { error: text } : JSON.parse(text);
      },
    };
    return who;
  };
  const ann = sender({ 'x-role': 'director' });
  assert.equal((await ann.call('POST', '/api/team-mode', { username: 'ann', password: PASSWORD })).status, 201);
  const out = { s, ann };
  for (const username of people) {
    const { secret } = (await ann.call('POST', '/api/teams/1/invites', { role: 'member' })).body;
    out[username] = sender();
    assert.equal((await out[username].call('POST', '/api/links/accept', { secret, username, password: PASSWORD })).status, 201);
  }
  if (rule) assert.equal((await ann.call('PATCH', '/api/projects/APP', { reviewer_rule: rule })).status, 200);
  out.token = async (who, name, vendor) => {
    const { status, body } = await who.call('POST', '/api/teams/1/tokens', { name, vendor });
    assert.equal(status, 201, JSON.stringify(body));
    return Object.assign(sender({ authorization: `Bearer ${body.token}`, 'x-agent': 'someone-else', 'x-role': 'director' }), { id: body.id });
  };
  out.submitted = async (agent, fields = {}) => {
    const { key } = (await ann.call('POST', '/api/tasks', { project: 'APP', title: 'T', status: 'todo', ...fields })).body;
    assert.equal((await agent.call('POST', `/api/tasks/${key}/claim`, {})).status, 200);
    const { status, body } = await agent.call('POST', `/api/tasks/${key}/submit`, { summary: 'Done' });
    assert.equal(status, 200, JSON.stringify(body));
    return { key, warnings: body.warnings ?? [] };
  };
  return out;
}
const accept = (who, key, more = {}) => who.call('POST', `/api/tasks/${key}/review`, { verdict: 'accept', ...more });
const get = async (who, key) => (await who.call('GET', `/api/tasks/${key}`)).body;

test("an agent can't accept work submitted under its own token, whatever name it sends and whatever way it takes", async (t) => {
  const { ann, bob, token, submitted } = await team(t);
  const mine = await token(ann, 'ann-claude', 'anthropic');
  const other = await token(bob, 'bob-codex', 'openai');
  const { key } = await submitted(mine);
  for (const agent of [undefined, 'bob-codex', 'ann-claude', 'ann-claude/reviewer', 'reviewer', 'ann', 'human', 'director']) {
    for (const [method, route, body] of [
      ['POST', `/api/tasks/${key}/review`, { verdict: 'accept' }],
      ['POST', `/api/tasks/${key}/claim-review`, {}],
      ['POST', `/api/tasks/${key}/move`, { status: 'done' }],
      ['PATCH', `/api/tasks/${key}`, { status: 'done' }],
      ['POST', `/api/tasks/${key}/release`, { status: 'done' }],
    ]) {
      const { status } = await mine.call(method, route, { ...body, agent });
      assert.ok([403, 409].includes(status), `${method} ${route} as ${agent}: ${status}`);
    }
    for (const [name, args] of [
      ['review_task', { task: key, verdict: 'accept' }],
      ['claim_review', { task: key }],
      ['move_task', { task: key, status: 'done' }],
      ['release_task', { task: key, status: 'done' }],
    ]) assert.ok((await mine.tool(name, { ...args, agent })).error, `${name} as ${agent}`);
    assert.equal((await mine.call('POST', '/api/projects/APP/claim-review', { agent })).body, null, `next review as ${agent}`);
  }
  assert.equal((await get(ann, key)).status, 'review');
  assert.equal((await accept(other, key)).status, 200);
  assert.equal((await get(ann, key)).status, 'done');
});

test("outside hands-off, work in review on a team board isn't its own agent's to close either", async (t) => {
  const { ann, bob, token, submitted } = await team(t);
  await ann.call('PATCH', '/api/projects/APP', { hands_off: false });
  const mine = await token(ann, 'ann-claude');
  const { key } = await submitted(mine);
  for (const [method, route] of [['POST', `/api/tasks/${key}/move`], ['PATCH', `/api/tasks/${key}`], ['POST', `/api/tasks/${key}/release`]]) {
    assert.equal((await mine.call(method, route, { status: 'done' })).status, 403, route);
  }
  assert.equal((await accept(bob, key)).status, 200);
});

test("with the vendor rule, a Claude agent can't accept a Claude agent's work, and what an agent says about itself doesn't count", async (t) => {
  const { ann, bob, token, submitted } = await team(t, { rule: 'different_vendor' });
  const author = await token(ann, 'ann-claude', 'anthropic');
  const twin = await token(bob, 'bob-claude', 'anthropic');
  const byName = await token(bob, 'claude-two'); // No vendor on the token, but its name says it
  const unknown = await token(bob, 'helper');
  const codex = await token(bob, 'bob-codex', 'openai');
  const { key } = await submitted(author);

  // It reports another vendor, and takes a loop seat that says so.
  await twin.call('POST', '/api/projects/APP/usage', { provider: 'openai', output_tokens: 1 });
  await twin.call('POST', '/api/projects/APP/loop/start', { goal: 'g', participants: [{ agent: 'ann-claude', provider: 'anthropic' }, { agent: 'bob-claude', provider: 'openai' }, 'bob-codex'] });
  const no = await accept(twin, key);
  assert.equal(no.status, 403);
  assert.match(no.body.error, /ann-claude and bob-claude are both anthropic/);
  assert.equal((await accept(byName, key)).status, 403);
  assert.match((await accept(unknown, key)).body.error, /doesn't know the vendor of helper\. Its owner can set it on the token/);
  assert.equal((await twin.call('PATCH', `/api/tokens/${twin.id}`, { vendor: 'openai' })).status, 403, 'its vendor is a person\'s to set');
  assert.equal((await twin.call('POST', '/api/projects/APP/claim-review', {})).body, null);
  assert.notEqual((await twin.call('POST', '/api/projects/APP/loop/next', {})).body.action, 'review');

  const turn = (await codex.call('POST', '/api/projects/APP/loop/next', {})).body;
  assert.equal(turn.action, 'review');
  assert.equal(turn.task.reviewer_rule, 'different_vendor');
  assert.equal((await accept(codex, key)).status, 200);

  // A person has no vendor: they can accept anything, and any agent can review what they did.
  const second = await submitted(author);
  assert.equal((await accept(ann, second.key)).status, 200);
});

test('the vendor rule holds for the loop\'s completion too', async (t) => {
  const { ann, bob, token } = await team(t, { rule: 'different_vendor' });
  const planner = await token(ann, 'ann-claude', 'anthropic');
  const twin = await token(bob, 'bob-claude', 'anthropic');
  const codex = await token(bob, 'bob-codex', 'openai');
  await ann.call('POST', '/api/projects/APP/loop/start', { goal: 'g', participants: ['ann-claude', 'bob-claude', 'bob-codex'] });
  assert.equal((await planner.call('POST', '/api/projects/APP/loop/complete', { summary: 'All built' })).status, 200);
  assert.equal((await twin.call('POST', '/api/projects/APP/loop/verify', { verdict: 'accept' })).status, 403);
  assert.equal((await twin.call('POST', '/api/projects/APP/loop/next', {})).body.action, 'wait');
  assert.equal((await codex.call('POST', '/api/projects/APP/loop/next', {})).body.action, 'verify_completion');
});

test("with the owner rule, neither someone's other agent nor they themselves can accept it, by any way", async (t) => {
  const { ann, bob, token, submitted } = await team(t, { rule: 'different_owner' });
  const author = await token(ann, 'ann-claude', 'anthropic');
  const twin = await token(ann, 'ann-codex', 'openai');
  const other = await token(bob, 'bob-claude', 'anthropic');
  const { key } = await submitted(author);
  assert.match((await accept(twin, key)).body.error, /ann-claude and ann-codex are ann's/);

  // Ann is the admin, and still not a second pair of eyes.
  assert.match((await accept(ann, key)).body.error, /the work of your own agent \(ann-claude\)/);
  for (const [method, route] of [['POST', `/api/tasks/${key}/move`], ['PATCH', `/api/tasks/${key}`], ['POST', `/api/tasks/${key}/release`]]) {
    assert.equal((await ann.call(method, route, { status: 'done' })).status, 403, route);
  }
  // Nor by taking it out of review, or away from the agent, first.
  await ann.call('POST', `/api/tasks/${key}/move`, { status: 'todo' });
  await ann.call('PATCH', `/api/tasks/${key}`, { assignee: null });
  assert.equal((await ann.call('POST', `/api/tasks/${key}/move`, { status: 'done' })).status, 403);
  const { key: unsubmitted } = (await ann.call('POST', '/api/tasks', { project: 'APP', title: 'T', status: 'todo' })).body;
  await author.call('POST', `/api/tasks/${unsubmitted}/claim`, {});
  await ann.call('PATCH', `/api/tasks/${unsubmitted}`, { assignee: null });
  assert.equal((await ann.call('POST', `/api/tasks/${unsubmitted}/move`, { status: 'done' })).status, 403);

  // What nobody worked on is anyone's to close, and sending your own agent's work back isn't accepting it.
  const { key: idle } = (await ann.call('POST', '/api/tasks', { project: 'APP', title: 'T', status: 'todo' })).body;
  assert.equal((await ann.call('POST', `/api/tasks/${idle}/move`, { status: 'done' })).status, 200);
  const second = await submitted(author);
  assert.equal((await ann.call('POST', `/api/tasks/${second.key}/review`, { verdict: 'changes', feedback: 'No' })).status, 200);

  const third = await submitted(author);
  assert.equal((await accept(other, third.key)).status, 200);
  const fourth = await submitted(author);
  assert.equal((await accept(bob, fourth.key)).status, 200);
});

test('when no agent can review it, the board says so everywhere the work shows', async (t) => {
  const { ann, bob, token, submitted } = await team(t, { rule: 'different_vendor' });
  const author = await token(ann, 'ann-claude', 'anthropic');
  await token(bob, 'bob-claude', 'anthropic');
  const { key, warnings } = await submitted(author);
  const says = /can only be reviewed by an agent from another vendor than ann-claude \(anthropic\), and the team has none\. A person can review it/;
  assert.ok(warnings.some((w) => says.test(w)), 'the agent that submits it');
  assert.match((await get(ann, key)).no_reviewer, says, 'the task');
  const board = (await ann.call('GET', '/api/projects/APP/board')).body;
  assert.match(board.columns.flatMap((c) => c.tasks).find((x) => x.key === key).no_reviewer, says, 'its card');
  assert.match((await ann.call('GET', '/api/projects/APP/review')).body[0].no_reviewer, says, 'the review queue');
  const [item] = (await ann.call('GET', '/api/projects/APP/inbox')).body.items;
  assert.equal(item.task, key);
  assert.match(item.no_reviewer, says, 'the inbox');

  await ann.call('POST', '/api/projects/APP/loop/start', { goal: 'g', participants: ['ann-claude', 'bob-claude'] });
  assert.match((await author.call('POST', '/api/projects/APP/loop/next', {})).body.reason, new RegExp(`${key} can only be reviewed by an agent from another vendor than ann-claude \\(anthropic\\), and the loop has none`));

  // Other work going on doesn't hide it.
  await ann.call('PATCH', '/api/projects/APP/loop', { status: 'stopped' });
  const { key: busy } = (await ann.call('POST', '/api/tasks', { project: 'APP', title: 'T', status: 'todo' })).body;
  await author.call('POST', `/api/tasks/${busy}/claim`, {});
  await ann.call('POST', '/api/projects/APP/loop/start', { goal: 'g', participants: ['ann-claude', { agent: 'bob-claude', roles: ['review'] }] });
  assert.match((await author.call('POST', '/api/projects/APP/loop/next', { agent: 'ann-claude' })).body.reason ?? '', new RegExp(`${key} can only be reviewed`));

  // It stops saying so once someone can.
  await ann.call('PATCH', '/api/projects/APP/loop', { status: 'stopped' });
  const codex = await token(bob, 'bob-codex', 'openai');
  assert.equal((await get(ann, key)).no_reviewer, undefined);
  assert.equal((await ann.call('GET', '/api/projects/APP/inbox')).body.items.length, 0);
  await bob.call('DELETE', `/api/tokens/${codex.id}`);
  assert.match((await get(ann, key)).no_reviewer, says, 'a revoked token reviews nothing');
});

test('it says who can, or that nobody at all can', async (t) => {
  const { ann, token, submitted } = await team(t, { rule: 'different_owner', people: ['bob'] });
  const author = await token(ann, 'ann-claude', 'anthropic');
  const { key } = await submitted(author);
  assert.match((await get(ann, key)).no_reviewer, /by an agent of someone other than ann, and the team has none\. bob can review it/);
  const bob = (await ann.call('GET', '/api/teams/1/members')).body.find((m) => m.username === 'bob');
  assert.equal((await ann.call('PATCH', `/api/teams/1/members/${bob.id}`, { role: 'viewer' })).status, 200);
  assert.match((await get(ann, key)).no_reviewer, /Only someone other than ann can accept it, and the team has nobody else who may/);
  await ann.call('PATCH', '/api/projects/APP', { hands_off: false });
  assert.match((await get(ann, key)).no_reviewer, /^Only someone other than ann can accept it/, 'where people review');
});

test("the review record keeps the reviewer's agent, vendor and owner as they were", async (t) => {
  const { ann, bob, token, submitted } = await team(t, { rule: 'different_vendor' });
  const author = await token(ann, 'ann-claude', 'anthropic');
  const codex = await token(bob, 'bob-codex', 'openai');
  const { key } = await submitted(author);
  await codex.call('POST', `/api/tasks/${key}/review`, { verdict: 'changes', feedback: 'More', agent: 'strict' });
  await author.call('POST', `/api/tasks/${key}/claim`, {});
  await author.call('POST', `/api/tasks/${key}/submit`, { summary: 'Again' });
  await accept(bob, key);
  await bob.call('PATCH', `/api/tokens/${codex.id}`, { vendor: 'mistral' });

  const pick = ({ event, round, by, agent, vendor, owner, person, rule }) => ({ event, round, by, ...(agent && { agent, vendor, owner }), ...(person && { person }), ...(rule && { rule }) });
  const { reviews } = await get(ann, key);
  assert.deepEqual(reviews.map(pick), [
    { event: 'submitted', round: 1, by: 'ann-claude', agent: 'ann-claude', vendor: 'anthropic', owner: 'ann' },
    { event: 'changes_requested', round: 1, by: 'bob-codex/strict', agent: 'bob-codex', vendor: 'openai', owner: 'bob', rule: 'different_vendor' },
    { event: 'submitted', round: 2, by: 'ann-claude', agent: 'ann-claude', vendor: 'anthropic', owner: 'ann' },
    { event: 'accepted', round: 2, by: 'bob', person: true, rule: 'different_vendor' },
  ]);
});

test('on a personal board: the vendor goes by the name, any agent may still turn up, and there are no owners', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  await s.director('POST', '/api/projects', { key: 'APP', hands_off: true });
  assert.equal((await s.director('GET', '/api/projects/APP')).body.reviewer_rule, 'different_agent');
  assert.equal((await s.director('PATCH', '/api/projects/APP', { reviewer_rule: 'same_agent' })).status, 400);
  const refused = await s.director('PATCH', '/api/projects/APP', { reviewer_rule: 'different_owner' });
  assert.equal(refused.status, 400);
  assert.match(refused.body.error, /needs a team board/);
  assert.equal((await s.call('PATCH', '/api/projects/APP', { reviewer_rule: 'different_vendor' }, 'claude')).status, 403, 'agents can\'t set it');

  const submitted = async (agent) => {
    const { key } = (await s.director('POST', '/api/tasks', { project: 'APP', title: 'T', status: 'todo' })).body;
    await s.call('POST', `/api/tasks/${key}/claim`, {}, agent);
    await s.call('POST', `/api/tasks/${key}/submit`, { summary: 'Done' }, agent);
    return key;
  };
  const first = await submitted('claude');
  assert.equal((await s.call('GET', `/api/tasks/${first}`)).body.no_reviewer, undefined, 'as before, without the setting');
  await s.director('PATCH', '/api/projects/APP', { reviewer_rule: 'different_vendor' });
  assert.match((await s.call('GET', `/api/tasks/${first}`)).body.no_reviewer, /another vendor than claude \(anthropic\), and this project has none\. The Director can review it/);
  assert.equal((await s.call('POST', `/api/tasks/${first}/review`, { verdict: 'accept' }, 'claude-reviewer')).status, 403);
  assert.match((await s.call('POST', `/api/tasks/${first}/review`, { verdict: 'accept' }, 'helper')).body.error, /"provider" in the loop's participants/);
  assert.equal((await s.call('POST', `/api/tasks/${first}/review`, { verdict: 'accept' }, 'gemini')).status, 200);
  const { reviews } = (await s.call('GET', `/api/tasks/${first}`)).body;
  assert.deepEqual([reviews[1].agent, reviews[1].vendor, reviews[1].owner], ['gemini', 'google', null]);
});

test("a stricter rule also stops agents closing their own tasks where people review", async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  await s.director('POST', '/api/projects', { key: 'APP', hands_off: false });
  const claimed = async () => {
    const { key } = (await s.director('POST', '/api/tasks', { project: 'APP', title: 'T', status: 'todo' })).body;
    await s.call('POST', `/api/tasks/${key}/claim`, {}, 'claude');
    return key;
  };
  assert.equal((await s.call('POST', `/api/tasks/${await claimed()}/move`, { status: 'done' }, 'claude')).status, 200);
  await s.director('PATCH', '/api/projects/APP', { reviewer_rule: 'different_vendor' });
  const key = await claimed();
  for (const route of ['move', 'release']) {
    const { status, body } = await s.call('POST', `/api/tasks/${key}/${route}`, { status: 'done' }, 'claude');
    assert.equal(status, 403, route);
    assert.match(body.error, /submit_for_review/);
  }
});

test("releasing a task to done doesn't get past the runner", async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const repo = tempRepo();
  repo.commit({ 'a.txt': '1' });
  await s.director('POST', '/api/projects', { key: 'APP', hands_off: false, repo_path: repo.dir, verification: true, checks: [{ name: 'unit', command: 'false', required: true }] });
  const { key } = (await s.director('POST', '/api/tasks', { project: 'APP', title: 'T', status: 'todo' })).body;
  await s.call('POST', `/api/tasks/${key}/claim`, {}, 'claude');
  const { status, body } = await s.call('POST', `/api/tasks/${key}/release`, { status: 'done' }, 'claude');
  assert.equal(status, 409);
  assert.match(body.error, /the runner checks it/);
});
