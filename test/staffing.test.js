// The lead decides its own team (KB-157): when it is asked, what it is told, what it may change, and that a change which didn't help is taken
// back. docs/design/lead.md, section 8.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { loadAgents } from '../scripts/agents.js';
import { hostFacts, specFor } from '../scripts/lead-team.js';
import { buildTextPrompt } from '../scripts/text-protocol.js';
import { TEAM_ACTIVITY, teamHtml } from '../public/lead-team.js';
import { MEASURES } from '../src/staffing.js';
import { seatWords } from '../src/team-words.js';
import { lacking, startServer, tempRepo } from './helpers.js';

const BRIEF = { users: 'Solo builders with several agents', value: 'They come back to work they can trust', different: 'A second agent checks everything' };
const CLIS = [
  { cli: 'claude', provider: 'anthropic', state: 'ready', models: ['opus', 'sonnet'], pays: 'plan' },
  { cli: 'codex', provider: 'openai', state: 'ready', models: ['big'], pays: 'plan' },
  { cli: 'paid', state: 'ready', pays: 'use' },
  { cli: 'gemini', state: 'signed_out', pays: 'unknown' },
];
const TEAM = [
  { agent: 'ann', cli: 'claude', model: 'opus' },
  { agent: 'bob', cli: 'codex' },
];
const repos = [];
let s;
let n = 0;
before(async () => {
  s = await startServer();
});
after(() => {
  s.close();
  for (const r of repos) r.remove();
});

const ok = async (promise) => {
  const res = await promise;
  assert.ok(res.status < 300, JSON.stringify(res.body));
  return res.body;
};
const sql = (query, ...args) => s.app.kanban.q(query).run(...args);
const idOf = (key) => s.app.kanban.projectRow(key).id;
const teamOf = (key) => s.app.kanban.staffing.of(idOf(key));
const loopOf = (key) => ok(s.call('GET', `/api/projects/${key}/loop`));
const names = async (key) => (await loopOf(key)).participants.map((p) => p.agent);
const next = (key, agent) => ok(s.call('POST', `/api/projects/${key}/loop/next`, { agent, isolated: ['read', 'run'] }, agent));
const answer = (turn, agent, body) => s.call('POST', `/api/lead/turns/${turn.lead_turn.id}/answer`, { answer: body }, agent);
const sync = (key, host = { cpus: 8, load_per_cpu: 1, clis: CLIS }) =>
  ok(s.call('POST', `/api/projects/${key}/loop/team`, { program: 'here', running: TEAM.map((p) => p.agent), host }, 'loop-bridge'));
// As if ten minutes and more had passed since each of these was seen, or a change was made.
const later = (key, minutes) => {
  const team = teamOf(key);
  const back = (at) => new Date(Date.parse(at) - minutes * 60_000).toISOString();
  for (const k of Object.keys(team.signals ?? {})) team.signals[k] = back(team.signals[k]);
  for (const c of team.changes ?? []) c.at = back(c.at);
  s.app.kanban.leadTeam.save(idOf(key), team);
};

async function project(participants = TEAM, { host, tasks = 3 } = {}) {
  const key = `ST${n++}`;
  const repo = tempRepo();
  repos.push(repo);
  repo.commit({ 'a.txt': 'a' }, 'Start');
  await ok(s.director('POST', '/api/projects', { key, name: key, hands_off: true, merge_queue: true, repo_path: repo.dir, checks: [{ name: 't', command: 'true', required: true }] }));
  await ok(s.director('PATCH', `/api/projects/${key}/brief`, BRIEF));
  await ok(s.call('POST', `/api/projects/${key}/loop/start`, { mode: 'lead', participants }, 'ann'));
  for (let i = 0; i < tasks; i++) await ok(s.director('POST', '/api/tasks', { project: key, title: `Task ${i}`, status: 'todo' }));
  await sync(key, host);
  return key;
}

// The turn that decides, once what shows that the team doesn't fit has lasted.
async function staffTurn(key, agent = 'ann') {
  s.app.kanban.staffing.watch(s.app.kanban.projectRow(key), new Date().toISOString());
  later(key, 11);
  const turn = await next(key, agent);
  assert.equal(turn.action, 'staff', JSON.stringify(turn).slice(0, 600));
  return turn;
}

const more = (extra = []) => ({
  why: 'Three tasks are ready and two agents build',
  agents: [{ agent: 'ann', cli: 'claude', model: 'opus' }, { agent: 'bob', cli: 'codex' }, ...extra],
  expects: { measure: 'done_per_hour', check_after_minutes: 60 },
});
const cy = { agent: 'cy', cli: 'claude', model: 'sonnet', roles: ['implement'] };

test('nothing is asked before something has lasted, and what was answered is not asked again', async () => {
  const key = await project();
  const first = await next(key, 'ann');
  assert.notEqual(first.action, 'staff', 'three ready tasks a moment ago say nothing yet');
  const key2 = await project();
  const turn = await staffTurn(key2);
  assert.ok(turn.why_now.some((w) => /3 tasks are ready, and 2 agents can build/.test(w)), turn.why_now.join());
  assert.equal((await answer(turn, 'ann', { keep: 'The tasks share their files' })).status, 200);
  later(key2, 60);
  assert.notEqual((await next(key2, 'ann')).action, 'staff');
  const lead = await ok(s.call('GET', `/api/projects/${key2}/lead`));
  assert.equal(lead.team.kept.why, 'The tasks share their files');
});

test('the lead adds an agent with its model and roles, and the Lead view shows why', async () => {
  const key = await project();
  const turn = await staffTurn(key);
  const res = await answer(turn, 'ann', more([cy]));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const cyNow = (await loopOf(key)).participants.find((p) => p.agent === 'cy');
  assert.deepEqual([cyNow.cli, cyNow.model, cyNow.roles, cyNow.provider], ['claude', 'sonnet', ['implement'], 'anthropic']);
  const { team } = await ok(s.call('GET', `/api/projects/${key}/lead`));
  assert.equal(team.changes[0].why, 'Three tasks are ready and two agents build');
  assert.equal(team.changes[0].result, 'being_tried');
  const html = teamHtml({ ...team, agents: [] }, { ago: () => 'now', fullDate: String });
  assert.match(html, /What the lead changed/);
  assert.match(html, /Three tasks are ready and two agents build/);
});

test('the turn gets what was measured here, and says what is not known', async () => {
  const key = await project();
  // A turn of bob that a missing permission ended, and one that failed by itself.
  const task = (await ok(s.call('POST', `/api/projects/${key}/loop/next`, { agent: 'bob' }, 'bob'))).task.key;
  await ok(s.call('POST', `/api/tasks/${task}/release`, { checkpoint: 'bob stopped without submitting: it stopped because release_task was refused' }, 'bob'));
  const turn = await staffTurn(key);
  assert.deepEqual(turn.record.held_back_by_permissions, [{ agent: 'bob', refused: 'release_task', turns_lost_last_day: 1 }]);
  assert.deepEqual(turn.record.failed_turns_last_day, [], 'a refused tool says nothing about the model');
  assert.ok(turn.record.by_model.some((m) => m.model === 'codex' && m.turns >= 1), JSON.stringify(turn.record.by_model));
  assert.deepEqual(turn.clis.map((c) => [c.cli, c.state, c.pays]), CLIS.map((c) => [c.cli, c.state, c.pays]));
  assert.equal(turn.computer.load_per_cpu, 1);
  assert.equal(turn.usage.budget, 'none is set');
  assert.match(turn.usage.left_of_a_subscription, /not known/);
  assert.equal(turn.time.waiting_now.tasks.ready, 3);
  assert.ok(turn.time.agents_last_day.some((a) => a.agent === 'bob' && a.turns >= 1));
  assert.equal(turn.measures.done_per_hour.last_hour, 0);
});

test('a change that did not bring what it said is taken back, and one that did stays', async () => {
  for (const helps of [false, true]) {
    const key = await project();
    assert.equal((await answer(await staffTurn(key), 'ann', more([cy]))).status, 200);
    if (helps) sql("UPDATE tasks SET status = 'done', completed_at = ? WHERE project_id = ? AND title = 'Task 0'", new Date().toISOString(), idOf(key));
    later(key, 61);
    s.app.kanban.tx(() => s.app.kanban.staffing.settle(s.app.kanban.projectRow(key), new Date().toISOString()));
    assert.deepEqual(await names(key), helps ? ['ann', 'bob', 'cy'] : ['ann', 'bob']);
    assert.equal(teamOf(key).changes[0].result, helps ? 'helped' : 'taken_back');
  }
});

test('what somebody else changed meanwhile is not taken back over their head', async () => {
  const key = await project();
  assert.equal((await answer(await staffTurn(key), 'ann', more([cy]))).status, 200);
  await ok(s.director('PATCH', `/api/projects/${key}/loop`, { participants: ['ann', 'bob'] }));
  later(key, 61);
  s.app.kanban.tx(() => s.app.kanban.staffing.settle(s.app.kanban.projectRow(key), new Date().toISOString()));
  assert.equal(teamOf(key).changes[0].result, 'overtaken');
  assert.deepEqual(await names(key), ['ann', 'bob']);
});

const four = [...TEAM, { agent: 'cy', cli: 'claude', model: 'sonnet', roles: ['implement'] }, { agent: 'dee', cli: 'codex', roles: ['implement'] }];
const fewer = (measure) => ({ why: 'Too many at once', agents: [{ agent: 'ann', cli: 'claude', model: 'opus' }, { agent: 'bob', cli: 'codex' }], expects: { measure, check_after_minutes: 30 } });

test('with an overloaded computer it is asked, and goes down', async () => {
  const key = await project(four, { host: { cpus: 8, load_per_cpu: 9, clis: CLIS }, tasks: 4 });
  const turn = await staffTurn(key);
  assert.ok(turn.why_now.some((w) => /overloaded: a load of 9 per CPU/.test(w)), turn.why_now.join());
  assert.equal((await answer(turn, 'ann', fewer('load_per_cpu'))).status, 200);
  assert.deepEqual(await names(key), ['ann', 'bob']);
});

test('with little usage left it is asked, and goes down', async () => {
  const key = await project(four, { tasks: 4 });
  await ok(s.director('PATCH', `/api/projects/${key}/loop`, { budget_tokens: 1000 }));
  await ok(s.call('POST', `/api/projects/${key}/usage`, { agent: 'cy', input_tokens: 800, output_tokens: 50 }, 'cy'));
  sql("UPDATE tasks SET status = 'done', completed_at = ? WHERE project_id = ? AND title = 'Task 0'", new Date().toISOString(), idOf(key));
  const turn = await staffTurn(key);
  assert.ok(turn.why_now.includes('85% of the budget of this day is used'), turn.why_now.join());
  assert.deepEqual(turn.usage.used.tokens, 850);
  const res = await answer(turn, 'ann', fewer('tokens_per_done_task'));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(await names(key), ['ann', 'bob']);
});

const refused = async (turn, key, body, why) => {
  const res = await answer(turn, 'ann', body);
  assert.equal(res.status, 400, JSON.stringify(res.body));
  assert.match(res.body.error, why);
  assert.deepEqual(await names(key), ['ann', 'bob'], 'nothing was changed');
};

test('it cannot spend money without a person’s yes', async () => {
  const key = await project();
  const turn = await staffTurn(key);
  await refused(turn, key, more([{ agent: 'cy', cli: 'paid', roles: ['implement'] }]), /costs money for each use, and no person has set a limit/);
  await refused(turn, key, { ...more([cy]), budget_cost_usd: 50, agents: [{ agent: 'cy', cli: 'gemini' }] }, /gemini is signed out/);
  assert.equal((await loopOf(key)).config.budget_cost_usd, 0);
  await ok(s.director('PATCH', `/api/projects/${key}/loop`, { budget_cost_usd: 5 }));
  assert.equal((await answer(turn, 'ann', more([{ agent: 'cy', cli: 'paid', roles: ['implement'] }]))).status, 200, 'with their limit it may');
});

test('it cannot let an agent accept its own work', async () => {
  const key = await project();
  const turn = await staffTurn(key);
  await refused(turn, key, { ...more(), agents: [{ agent: 'ann', cli: 'claude', model: 'opus' }] }, /Nobody accepts their own work/);
  await refused(turn, key, { ...more(), agents: [{ agent: 'ann', cli: 'claude', model: 'opus' }, { agent: 'bob', cli: 'codex', roles: ['implement'] }] }, /nobody could review the work of ann/);
  await refused(turn, key, more([{ agent: 'ann', cli: 'codex' }]), /ann is there twice/);
  // And after a change the author still can't accept what they built.
  assert.equal((await answer(turn, 'ann', more([cy]))).status, 200);
  const task = (await ok(s.call('POST', `/api/projects/${key}/loop/next`, { agent: 'cy' }, 'cy'))).task.key;
  await ok(s.call('POST', `/api/tasks/${task}/submit`, { summary: 'Built it', no_code: true }, 'cy'));
  assert.equal((await s.call('POST', `/api/tasks/${task}/review`, { verdict: 'accepted', feedback: 'Fine' }, 'cy')).status, 403);
});

test('it cannot change what a CLI may do', async () => {
  const key = await project();
  const turn = await staffTurn(key);
  for (const extra of [{ permissions: ['all'] }, { args: ['--dangerously-skip-permissions'] }, { limits: {} }, { env: { X: '1' } }]) {
    await refused(turn, key, more([{ ...cy, ...extra }]), /What a CLI may do is set on the computer/);
  }
  await refused(turn, key, more([{ ...cy, model: '--yolo' }]), /isn't the name of a model|has no model/);
  // The program that starts agents refuses it too, whatever a board says.
  const agents = loadAgents({ env: {} });
  const got = await specFor({ agent: 'cy', cli: 'claude', permissions: ['all'] }, { find: () => agents, exec: async () => ({ stdout: '', stderr: '' }) });
  assert.equal(got.why, 'refused');
});

test('the program reports which CLIs there are, their models and how they are paid for, and the load', async () => {
  const agents = loadAgents({ env: {} });
  const exec = async (bin, args) => ({ stdout: bin === 'claude' && args[0] === 'auth' ? '{"loggedIn": true, "authMethod": "claude.ai"}' : '', stderr: '' });
  const facts = hostFacts({ agents: () => ({ claude: agents.claude }), exec, cpus: 4, load: () => 2 });
  assert.equal(facts().load_per_cpu, 0.5);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(facts().clis.map((c) => [c.cli, c.state, c.pays, c.models[0]]), [['claude', 'ready', 'plan', 'opus']]);
});

test('a turn that fails to decide is not handed out again and again, and the agent gets other work meanwhile', async () => {
  const key = await project(TEAM, { tasks: 5 });
  let turn = await staffTurn(key);
  for (let i = 0; i < 2; i++) {
    assert.equal(turn.action, 'staff');
    await ok(s.call('POST', `/api/lead/turns/${turn.lead_turn.id}/answer`, { failed: 'could not decide' }, 'ann'));
    turn = await next(key, 'ann');
  }
  assert.notEqual(turn.action, 'staff', 'after two failures it waits');
  sql("UPDATE lead_turns SET ended_at = ? WHERE project_id = ? AND kind = 'staff'", new Date(Date.now() - 61 * 60_000).toISOString(), idOf(key));
  s.app.kanban.tx(() => assert.ok(s.app.kanban.staffing.step(s.app.kanban.projectRow(key), new Date().toISOString()), 'and is tried again later'));
});

test('an agent that keeps failing is named by its own submissions, also with others in between', async () => {
  const key = await project(TEAM, { tasks: 6 });
  const project_ = idOf(key);
  const tasks = s.app.kanban.q('SELECT id FROM tasks WHERE project_id = ? ORDER BY id').all(project_).map((t) => t.id);
  const log = (task, actor, action, detail = {}) => sql('INSERT INTO activity (project_id, task_id, actor, action, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)', project_, task, actor, action, JSON.stringify(detail), new Date().toISOString());
  const failing = () => [...s.app.kanban.staffing.signalsNow(s.app.kanban.projectRow(key)).keys()].filter((k) => k.startsWith('fails:'));
  for (let i = 0; i < 3; i++) {
    const [a, b] = [tasks[2 * i], tasks[2 * i + 1]];
    log(a, 'ann', 'submitted');
    log(b, 'bob', 'submitted');
    log(a, 'bob', 'reviewed', { verdict: 'changes_requested' });
    log(b, 'ann', 'reviewed', { verdict: 'accepted' });
  }
  assert.deepEqual(failing(), ['fails:ann']);
  // Returns for a conflict with work that landed meanwhile are nobody's failure.
  for (let i = 0; i < 3; i++) {
    log(tasks[1], 'bob', 'submitted');
    log(tasks[1], 'runner', 'merge_failed', { conflicts: ['a.txt'] });
  }
  assert.deepEqual(failing(), ['fails:ann']);
});

test('time that the machine slept counts against no change', async () => {
  const key = await project(TEAM, { tasks: 4 });
  const [hour, night] = [60 * 60_000, 8 * 60 * 60_000];
  const done = (title, at) => sql("UPDATE tasks SET status = 'done', completed_at = ? WHERE project_id = ? AND title = ?", new Date(at).toISOString(), idOf(key), title);
  done('Task 0', Date.now() - 60_000);
  assert.equal((await answer(await staffTurn(key), 'ann', more([cy]))).status, 200);
  // The change was made 61 awake minutes ago, with a night's sleep in between. Before it one task an hour was finished, after it three.
  const now = Date.now();
  const made = now - night - 61 * 60_000;
  const nap = { from: made + hour / 2, to: made + hour / 2 + night };
  const team = teamOf(key);
  team.changes[0].at = new Date(made).toISOString();
  s.app.kanban.leadTeam.save(idOf(key), team);
  s.app.kanban.awake.naps.push(nap);
  try {
    done('Task 0', now - 3 * 60_000);
    done('Task 1', now - 2 * 60_000);
    done('Task 2', now - 60_000);
    s.app.kanban.tx(() => s.app.kanban.staffing.settle(s.app.kanban.projectRow(key), new Date().toISOString()));
    assert.equal(teamOf(key).changes[0].result, 'helped');
    assert.ok(teamOf(key).changes[0].measured > 2.5, String(teamOf(key).changes[0].measured));
    // And the time before a change reaches back over a sleep, by as long as it lasted.
    assert.equal(s.app.kanban.awake.before(hour, nap.to + 60_000), nap.from - hour + 60_000);
  } finally {
    s.app.kanban.awake.naps.splice(s.app.kanban.awake.naps.indexOf(nap), 1);
  }
});

test('whoever reviews is judged by the team that is proposed, not the one that is there', async () => {
  const team = [{ agent: 'ann', cli: 'claude', model: 'opus', roles: ['plan', 'review'] }, { agent: 'bob', cli: 'codex', roles: ['plan', 'implement', 'review'] }, { agent: 'cy', cli: 'claude', roles: ['implement'] }];
  const key = await project(team);
  await ok(s.director('PATCH', `/api/projects/${key}`, { reviewer_rule: 'different_vendor' }));
  const unsafe = (seats) => s.app.kanban.staffing.unsafe(s.app.kanban.projectRow(key), [], seats);
  const seats = (await loopOf(key)).participants;
  const [ann, bob, cyNow] = seats;
  // A new builder whose name says nothing about its vendor, on a CLI that does.
  assert.deepEqual(unsafe([ann, bob, cyNow, { agent: 'zed', cli: 'claude', provider: 'anthropic', roles: ['implement'] }]), []);
  // With codex as the only reviewer, a builder that moves to codex could never be reviewed.
  const only = [{ ...ann, roles: ['plan'] }, { ...bob, roles: ['review'] }];
  assert.match(unsafe([...only, { agent: 'cy', cli: 'codex', provider: 'openai', roles: ['implement'] }]).join(), /nobody could review the work of cy/);
  assert.deepEqual(unsafe([...only, cyNow]), []);
});

test('a change of the team leaves finished rounds an agent that may review them', async () => {
  const final = { agent: 'final-review', cli: 'claude', roles: ['final'] };
  const key = await project([...TEAM, final]);
  const rolesOf = async (name) => (await loopOf(key)).participants.find((p) => p.agent === name)?.roles;
  const unsafe = (seats) => s.app.kanban.staffing.unsafe(s.app.kanban.projectRow(key), [], seats);
  const { participants } = await loopOf(key);
  const others = participants.filter((p) => p.agent !== 'final-review');
  assert.deepEqual(unsafe(others), [], 'no rounds go anywhere from this project');
  s.app.kanban.q('UPDATE projects SET settings = json_set(settings, ?, ?, ?, ?) WHERE id = ?').run('$.base_branch', 'lead', '$.main_branch', 'main', idOf(key));

  const turn = await staffTurn(key);
  const without = await answer(turn, 'ann', more([cy]));
  assert.equal(without.status, 400, JSON.stringify(without.body));
  assert.match(without.body.error, /nobody could review a finished round/);
  assert.deepEqual(await names(key), ['ann', 'bob', 'final-review']);
  assert.deepEqual(unsafe([...others, { agent: 'eve', cli: 'codex', roles: ['review'] }]), [], 'one that only reviews can do it too');

  // Named without its roles, it doesn't become a builder.
  const res = await answer(turn, 'ann', more([cy, { agent: 'final-review', cli: 'claude' }]));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(await rolesOf('final-review'), ['final']);
  assert.deepEqual(await rolesOf('cy'), ['implement']);

  // A team that has nobody for it already isn't kept from changing.
  await ok(s.director('PATCH', `/api/projects/${key}/loop`, { participants: ['ann', 'bob'] }));
  assert.deepEqual(unsafe(others), []);
});

test('an agent that only reviews finished rounds counts as nobody who stands idle', async () => {
  const key = await project();
  const to = new Date();
  const from = new Date(to - 60 * 60_000).toISOString();
  const turn = (agent, minutes) => sql('INSERT INTO lead_clock (project_id, agent, action, started_at, ended_at) VALUES (?, ?, ?, ?, ?)', idOf(key), agent, 'implement', new Date(to - minutes * 60_000).toISOString(), to.toISOString());
  turn('ann', 30);
  turn('bob', 30);
  turn('final-review', 60);
  const seats = [...TEAM.map((p) => ({ ...p, roles: ['plan', 'implement', 'review'] })), { agent: 'final-review', cli: 'claude', roles: ['final'] }];
  assert.equal(s.app.kanban.staffing.measure(idOf(key), 'idle_share', from, to.toISOString(), seats), 0.5);
});

test('the words for a seat and for what the lead decided', () => {
  assert.equal(seatWords({ agent: 'ann', cli: 'claude', roles: ['plan', 'implement', 'review'] }), 'ann=claude');
  assert.equal(seatWords({ agent: 'ann', cli: 'claude', roles: ['plan', 'review', 'final'] }), 'ann=claude(final+plan+review)');
  assert.equal(TEAM_ACTIVITY.team_decided({ team: ['ann=claude', '<b>'], why: 'More is ready' }), 'changed the team to ann=claude, &lt;b&gt;: More is ready');
  assert.equal(TEAM_ACTIVITY.team_kept({ why: 'It fits' }), 'left the team as it is: It fits');
  assert.match(TEAM_ACTIVITY.team_change_checked({ result: 'taken_back' }), /didn’t help, taken back$/);
});

// ------------------------------------------------------------- the lead never brings itself to a standstill (KB-213)

const goesOut = (key, agent, hours = 7 * 24) => ok(s.call('POST', `/api/projects/${key}/loop/resting`, { agent, until: new Date(Date.now() + hours * 60 * 60_000).toISOString(), reason: 'usage limit' }, agent));
const finish = (key, title, minutesAgo) => sql("UPDATE tasks SET status = 'done', completed_at = ? WHERE project_id = ? AND title = ?", new Date(Date.now() - minutesAgo * 60_000).toISOString(), idOf(key), title);
const settle = (key) => s.app.kanban.tx(() => s.app.kanban.staffing.settle(s.app.kanban.projectRow(key), new Date().toISOString()));
const ALL = ['plan', 'implement', 'review'];
// ann and bob, with these roles, and cy, who only builds or does what `extra` says.
const only = (ann, bob, extra, measure = 'done_per_hour') => ({
  why: 'Each should do what it is best at',
  agents: [{ agent: 'ann', cli: 'claude', model: 'opus', roles: ann }, { agent: 'bob', cli: 'codex', roles: bob }, { agent: 'cy', cli: 'claude', model: 'sonnet', roles: extra }],
  expects: { measure, check_after_minutes: 1440 },
});

test('a change that leaves nobody who can work with a role is taken back within minutes, whoever asks', async () => {
  // The only one that builds, reviews or plans goes out of usage for a week. Who asks for a turn then has nothing to decide on the team.
  for (const [role, team, asks] of [
    ['build', only(['plan', 'review'], ['plan', 'review'], ['implement']), 'bob'],
    ['review', only(['plan', 'implement'], ['plan', 'implement'], ['review']), 'bob'],
    ['plan', only(['implement', 'review'], ['implement', 'review'], ['plan']), 'bob'],
  ]) {
    const key = await project();
    const changed = await answer(await staffTurn(key), 'ann', team);
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    await goesOut(key, 'cy');
    await next(key, asks);
    assert.deepEqual(await names(key), ['ann', 'bob', 'cy'], `${role}: a moment says nothing yet`);
    later(key, 11);
    await next(key, asks);
    const [change] = teamOf(key).changes;
    assert.deepEqual([await names(key), change.result], [['ann', 'bob'], 'taken_back'], role);
    assert.match(change.because, new RegExp(`of those who can work now, nobody (would|could) ${role}`));
    assert.deepEqual((await loopOf(key)).participants[1].roles, ALL, 'bob may do everything again');
    assert.match(teamHtml({ ...(await ok(s.call('GET', `/api/projects/${key}/lead`))).team, agents: [] }, { ago: () => 'now', fullDate: String }), /taken back: of those who can work now, nobody/);
  }
});

test('when everybody in a new team is out, the board takes it back without anybody asking', async () => {
  const key = await project();
  const all = { ...more(), agents: [{ agent: 'cy', cli: 'claude', model: 'opus' }, { agent: 'dee', cli: 'claude', model: 'sonnet' }], expects: { measure: 'done_per_hour', check_after_minutes: 1440 } };
  assert.equal((await answer(await staffTurn(key), 'ann', all)).status, 200);
  await goesOut(key, 'cy');
  await goesOut(key, 'dee');
  await sync(key);
  assert.deepEqual(await names(key), ['cy', 'dee']);
  later(key, 11);
  await sync(key);
  assert.deepEqual([await names(key), teamOf(key).changes[0].result], [['ann', 'bob'], 'taken_back']);
  // The first that asks ends the rest that began when nobody could work.
  assert.notEqual((await next(key, 'bob')).action, 'wait');
  assert.equal((await ok(s.call('GET', `/api/projects/${key}/lead`))).rest ?? null, null);
});

test('when the team before a change could not do it either, the lead is asked while the change is tried', async () => {
  const roles = [{ agent: 'ann', cli: 'claude', model: 'opus', roles: ['plan', 'review'] }, { agent: 'bob', cli: 'codex', roles: ['plan', 'review'] }, { agent: 'cy', cli: 'claude', model: 'sonnet', roles: ['implement'] }];
  const key = await project(roles, { tasks: 4 });
  const turn = await staffTurn(key);
  const model = { ...more(), agents: roles.map((r) => (r.agent === 'bob' ? { ...r, model: 'big' } : r)), expects: { measure: 'done_per_hour', check_after_minutes: 1440 } };
  assert.equal((await answer(turn, 'ann', model)).status, 200);
  await goesOut(key, 'cy');
  await next(key, 'ann');
  later(key, 11);
  const again = await next(key, 'ann');
  assert.equal(again.action, 'staff', JSON.stringify(again).slice(0, 400));
  assert.ok(again.why_now.some((w) => /of those who can work now, nobody would build/.test(w)), again.why_now.join());
  // An answer that leaves it like that is none, except when it says why.
  const same = await answer(again, 'ann', { ...model, agents: roles });
  assert.equal(same.status, 400);
  assert.match(same.body.error, /nobody would build, and that is why you are asked/);
  const helps = await answer(again, 'ann', { ...model, agents: roles.map((r) => (r.agent === 'bob' ? { ...r, roles: ALL } : r)) });
  assert.equal(helps.status, 200, JSON.stringify(helps.body));
  assert.deepEqual((await loopOf(key)).participants.find((p) => p.agent === 'bob').roles, ALL);
});

test('when nobody who plans can work, another agent decides who does, but not one that only reviews rounds', async () => {
  const roles = [{ agent: 'ann', cli: 'claude', model: 'opus', roles: ['plan', 'review'] }, { agent: 'bob', cli: 'codex', roles: ['implement', 'review'] }, { agent: 'fin', cli: 'claude', model: 'sonnet', roles: ['final'] }];
  const key = await project(roles, { tasks: 1 });
  await goesOut(key, 'ann');
  s.app.kanban.staffing.watch(s.app.kanban.projectRow(key), new Date().toISOString());
  assert.notEqual((await next(key, 'bob')).action, 'staff', 'not after a moment');
  later(key, 11);
  assert.notEqual((await next(key, 'fin')).action, 'staff');
  const turn = await next(key, 'bob');
  assert.equal(turn.action, 'staff', JSON.stringify(turn).slice(0, 400));
  const res = await answer(turn, 'bob', { why: 'ann is out for a week', agents: [...roles.map((r) => (r.agent === 'bob' ? { ...r, roles: ALL } : r)), { agent: 'dee', cli: 'codex', model: 'big', roles: ['review'] }], expects: { measure: 'done_per_hour', check_after_minutes: 60 } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual((await loopOf(key)).participants.find((p) => p.agent === 'bob').roles, ALL);
});

test('a change that is due is looked at also when no agent that plans can work', async () => {
  const key = await project();
  assert.equal((await answer(await staffTurn(key), 'ann', { ...only(['plan', 'review', 'implement'], ['implement', 'review'], ['implement']), expects: { measure: 'done_per_hour', check_after_minutes: 60 } })).status, 200);
  later(key, 61);
  // Only for a moment, so nothing is taken back for that.
  await goesOut(key, 'ann');
  await next(key, 'bob');
  assert.equal(teamOf(key).changes[0].result, 'taken_back');
  assert.equal(teamOf(key).changes[0].because, undefined);
});

test('a change after which nothing is finished any more is taken back, whatever was measured', async () => {
  for (const measure of Object.keys(MEASURES)) {
    const key = await project(TEAM, { tasks: 5 });
    const id = idOf(key);
    // Before the change: one task was finished at the first try, and everything there is to measure was measured.
    const { id: task } = s.app.kanban.q("SELECT id FROM tasks WHERE project_id = ? AND title = 'Task 0'").get(id);
    const at = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
    for (const [action, actor, minutes, detail] of [['submitted', 'ann', 40, {}], ['verified', 'runner', 35, {}], ['reviewed', 'bob', 30, { verdict: 'accepted' }]]) {
      sql('INSERT INTO activity (project_id, task_id, actor, action, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)', id, task, actor, action, JSON.stringify(detail), at(minutes));
    }
    sql('INSERT INTO lead_clock (project_id, agent, action, started_at, ended_at) VALUES (?, ?, ?, ?, ?)', id, 'ann', 'implement', at(50), at(20));
    sql('INSERT INTO usage_reports (project_id, agent, input_tokens, output_tokens, created_at) VALUES (?, ?, ?, ?, ?)', id, 'ann', 900, 100, at(20));
    finish(key, 'Task 0', 30);
    const res = await answer(await staffTurn(key), 'ann', { ...more([cy]), expects: { measure, check_after_minutes: 60 } });
    assert.equal(res.status, 200, `${measure}: ${JSON.stringify(res.body)}`);
    // All of that is as long ago as the change now.
    later(key, 61);
    for (const [table, column] of [['activity', 'created_at'], ['lead_clock', 'started_at'], ['lead_clock', 'ended_at'], ['usage_reports', 'created_at'], ['tasks', 'completed_at']]) {
      for (const row of s.app.kanban.q(`SELECT rowid AS id, ${column} AS at FROM ${table} WHERE project_id = ? AND ${column} IS NOT NULL`).all(id)) sql(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`, new Date(Date.parse(row.at) - 61 * 60_000).toISOString(), row.id);
    }
    settle(key);
    assert.deepEqual([measure, teamOf(key).changes[0].result, await names(key)], [measure, 'taken_back', ['ann', 'bob']]);
  }
});

test('nothing finished for some minutes, or while nobody could work, is held against no change', async () => {
  const key = await project(TEAM, { tasks: 5 });
  finish(key, 'Task 0', 10);
  assert.equal((await answer(await staffTurn(key), 'ann', { ...more([cy]), expects: { measure: 'load_per_cpu', check_after_minutes: 20 } })).status, 200);
  await sync(key, { cpus: 8, load_per_cpu: 0.1, clis: CLIS });
  const result = () => teamOf(key).changes[0].result;
  const team = teamOf(key);
  team.load = [[new Date().toISOString(), 0.1]];
  s.app.kanban.leadTeam.save(idOf(key), team);
  finish(key, 'Task 0', 40);
  later(key, 30);
  settle(key);
  assert.equal(result(), null, 'the load is lower, but nothing was finished: too early to say');
  // An hour more, in which everybody was out of usage. The load of now is from after that.
  later(key, 60);
  finish(key, 'Task 0', 100);
  const back = new Date(Date.now() - 60_000).toISOString();
  sql("INSERT INTO lead_rests (project_id, why, note, cycle, in_a_row, started_at, until, ended_at) VALUES (?, 'usage', '', 0, 1, ?, ?, ?)", idOf(key), new Date(Date.now() - 70 * 60_000).toISOString(), back, back);
  settle(key);
  assert.equal(result(), null);
  finish(key, 'Task 1', 1);
  settle(key);
  assert.equal(result(), 'helped');
});

test('a team that was taken back is not tried again for the same reasons within a day', async () => {
  const key = await project(TEAM, { tasks: 4 });
  assert.equal((await answer(await staffTurn(key), 'ann', more([cy]))).status, 200);
  later(key, 61);
  settle(key);
  assert.equal(teamOf(key).changes[0].result, 'taken_back');
  const turn = await staffTurn(key);
  const again = more([{ ...cy, agent: 'dan' }]);
  await refused(turn, key, again, /this team was tried for the same reasons and taken back at .*, as done_per_hour went from 0 to 0\. Choose another one/);
  // Another team may be tried, and after a day this one too.
  const team = teamOf(key);
  team.changes[0].ended_at = new Date(Date.now() - 25 * 60 * 60_000).toISOString();
  s.app.kanban.leadTeam.save(idOf(key), team);
  assert.equal((await answer(turn, 'ann', again)).status, 200);
});

test('what an agent did on another CLI or model is not held against the one it has now', async () => {
  const key = await project(TEAM, { tasks: 4 });
  const id = idOf(key);
  const failing = () => [...s.app.kanban.staffing.signalsNow(s.app.kanban.projectRow(key)).keys()].filter((k) => k.startsWith('fails:'));
  const tasks = s.app.kanban.q('SELECT id FROM tasks WHERE project_id = ? ORDER BY id').all(id).map((t) => t.id);
  const at = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  const fails = (from, cli, model) => {
    for (let i = 0; i < 3; i++) {
      sql('INSERT INTO lead_clock (project_id, agent, action, started_at, ended_at, cli, model) VALUES (?, ?, ?, ?, ?, ?, ?)', id, 'bob', 'implement', at(from - 3 * i), at(from - 3 * i - 2), cli, model);
      sql('INSERT INTO activity (project_id, task_id, actor, action, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)', id, tasks[i], 'bob', 'released', JSON.stringify({ checkpoint: 'bob stopped without submitting: it gave up' }), at(from - 3 * i - 1));
    }
  };
  fails(60, 'claude', 'sonnet');
  assert.deepEqual(failing(), [], 'that was sonnet, and it is codex now');
  fails(30, 'codex', null);
  assert.deepEqual(failing(), ['fails:bob']);
  await ok(s.director('PATCH', `/api/projects/${key}/loop`, { participants: [TEAM[0], { ...TEAM[1], model: 'big' }] }));
  assert.deepEqual(failing(), [], 'nor against another model of the same CLI');
});

test('work that no agent can move is held against no change', async () => {
  const waits = async (sets) => {
    const key = await project(TEAM, { tasks: 4 });
    finish(key, 'Task 0', 10);
    assert.equal((await answer(await staffTurn(key), 'ann', { ...more([cy]), expects: { measure: 'load_per_cpu', check_after_minutes: 60 } })).status, 200);
    later(key, 90);
    finish(key, 'Task 0', 95);
    sql(`UPDATE tasks SET ${sets} WHERE project_id = ? AND title <> 'Task 0'`, idOf(key));
    const team = teamOf(key);
    team.load = [[new Date().toISOString(), 0.1]];
    s.app.kanban.leadTeam.save(idOf(key), team);
    settle(key);
    return teamOf(key).changes.at(-1).result;
  };
  assert.equal(await waits("status = 'review', needs_review = 1"), 'helped', 'all of the rest waits for a person');
  assert.equal(await waits("status = 'todo'"), 'taken_back', 'an agent could take these');
});

test('a rest counts once, however many reasons it has, and not while the machine slept', async () => {
  const key = await project();
  const { staffing, awake } = s.app.kanban;
  const now = Date.now();
  const at = (hours) => new Date(now - hours * 60 * 60_000).toISOString();
  const rest = (why, from, to) => sql('INSERT INTO lead_rests (project_id, why, note, cycle, in_a_row, started_at, until, ended_at) VALUES (?, ?, ?, 0, 1, ?, ?, ?)', idOf(key), why, '', at(from), at(to), at(to));
  const rested = () => Math.round(((awake.between(now - 10 * 3_600_000, now) - staffing.worked(idOf(key), at(10), at(0))) / 3_600_000) * 100) / 100;
  rest('usage', 12, 8);
  assert.equal(rested(), 2, 'only what is after the change');
  rest('budget', 9, 6);
  assert.equal(rested(), 4, 'from 10 to 6 hours ago');
  rest('nothing', 6, 1);
  assert.equal(rested(), 4, 'a rest for want of ideas is one of the team');
  const nap = { from: now - 7 * 3_600_000, to: now - 5 * 3_600_000 };
  awake.naps.push(nap);
  try {
    assert.equal(rested(), 3, 'an hour of it was asleep, and is taken off already');
  } finally {
    awake.naps.splice(awake.naps.indexOf(nap), 1);
  }
});

test('an open session that is not heard of counts as one that cannot work, and a taken-back team may be tried for a new reason', async () => {
  // Only the session reviews, and nobody has it open.
  const key = await project([{ agent: 'ann', cli: 'claude', model: 'opus' }, { agent: 'bob', cli: 'codex', roles: ['implement'] }, { agent: 'eve', roles: ['review'] }]);
  assert.deepEqual(Object.keys(s.app.kanban.staffing.stuck(s.app.kanban.projectRow(key))), ['review']);
  const key2 = await project(TEAM, { tasks: 4 });
  assert.equal((await answer(await staffTurn(key2), 'ann', more([cy]))).status, 200);
  later(key2, 61);
  settle(key2);
  const team = teamOf(key2);
  team.changes[0].signals = ['agents_wait'];
  s.app.kanban.leadTeam.save(idOf(key2), team);
  assert.equal((await answer(await staffTurn(key2), 'ann', more([cy]))).status, 200);
});

// ------------------------------------------------------------- what the review of those repairs found (KB-237)

test('a lead that stands still does not wait for a look that is days away, but for an agent at a long task', async () => {
  const waits = { ...more([cy]), expects: { measure: 'done_per_hour', check_after_minutes: 7 * 1440 } };
  const before = async () => {
    const key = await project(TEAM, { tasks: 5 });
    finish(key, 'Task 0', 5);
    assert.equal((await answer(await staffTurn(key), 'ann', waits)).status, 200);
    return key;
  };
  // As if that change was made so long ago, right after a task was finished.
  const pass = (key, minutes) => {
    const [change] = teamOf(key).changes;
    later(key, minutes - (Date.now() - Date.parse(change.at)) / 60_000);
    finish(key, 'Task 0', minutes + 5);
    settle(key);
    return teamOf(key).changes[0].result;
  };
  const still = await before();
  assert.equal(pass(still, 50), null);
  assert.equal(pass(still, 61), 'taken_back');
  assert.match(teamOf(still).changes[0].because, /nothing was finished any more/);
  assert.deepEqual(await names(still), ['ann', 'bob']);

  const goesOn = await before();
  finish(goesOn, 'Task 1', 20);
  assert.equal(pass(goesOn, 61), null, 'something is finished');

  const long = await before();
  sql('INSERT INTO lead_clock (project_id, agent, action, started_at) VALUES (?, ?, ?, ?)', idOf(long), 'bob', 'implement', new Date(Date.now() - 45 * 60_000).toISOString());
  assert.equal(pass(long, 61), null, 'bob is still at a long task');
  assert.equal(pass(long, 239), null);
  assert.equal(pass(long, 241), 'taken_back', 'that explains hours, not days');

  // Handed in, it still has to be reviewed and checked. That gets an hour, too.
  const handedIn = async (endedAgo, took) => {
    const key = await before();
    const at = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
    sql('INSERT INTO lead_clock (project_id, agent, action, started_at, ended_at) VALUES (?, ?, ?, ?, ?)', idOf(key), 'bob', 'implement', at(endedAgo + took), at(endedAgo));
    return pass(key, 90);
  };
  assert.equal(await handedIn(1, 75), null, 'bob has just handed in a long task');
  assert.equal(await handedIn(55, 32), null);
  assert.equal(await handedIn(1, 20), 'taken_back', 'that was no long one');
  assert.equal(await handedIn(65, 31), 'taken_back', 'that one is over for long');
});

test('time in which somebody had paused the lead is held against no change', async () => {
  const key = await project(TEAM, { tasks: 5 });
  finish(key, 'Task 0', 5);
  assert.equal((await answer(await staffTurn(key), 'ann', { ...more([cy]), expects: { measure: 'done_per_hour', check_after_minutes: 1440 } })).status, 200);
  const at = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  const pause = (from, to) => {
    for (const [status, minutes] of [['paused', from], ['running', to]]) sql("INSERT INTO activity (project_id, actor, action, detail, created_at) VALUES (?, 'human', 'loop_updated', ?, ?)", idOf(key), JSON.stringify({ status }), at(minutes));
  };
  later(key, 130);
  finish(key, 'Task 0', 135);
  pause(125, 2);
  settle(key);
  assert.equal(teamOf(key).changes[0].result, null, 'it ran for 7 minutes of these 130');
  // A rest that goes on meanwhile counts once.
  sql("INSERT INTO lead_rests (project_id, why, note, cycle, in_a_row, started_at, until, ended_at) VALUES (?, 'usage', '', 0, 1, ?, ?, ?)", idOf(key), at(120), at(10), at(10));
  later(key, 50);
  finish(key, 'Task 0', 195);
  settle(key);
  assert.equal(teamOf(key).changes[0].result, null, 'and for 57 of these 180');
  later(key, 5);
  settle(key);
  assert.equal(teamOf(key).changes[0].result, 'taken_back', 'over an hour of work, and nothing finished');
});

test('time in which no program ran the lead, as after its window was closed, is held against no change', async () => {
  const key = await project(TEAM, { tasks: 5 });
  finish(key, 'Task 0', 5);
  assert.equal((await answer(await staffTurn(key), 'ann', { ...more([cy]), expects: { measure: 'done_per_hour', check_after_minutes: 1440 } })).status, 200);
  // Its last word was two hours ago, 5 minutes after the change. Then the window was closed.
  later(key, 125);
  finish(key, 'Task 0', 130);
  const team = teamOf(key);
  const quiet = new Date(Date.now() - 120 * 60_000).toISOString();
  team.heard = team.program.at = quiet;
  s.app.kanban.leadTeam.save(idOf(key), team);
  await sync(key);
  settle(key);
  assert.equal(teamOf(key).changes[0].result, null);
  assert.deepEqual(teamOf(key).unled.map(([from]) => from), [quiet]);
  await sync(key);
  assert.equal(teamOf(key).unled.length, 1, 'only a gap is kept');
  later(key, 60);
  finish(key, 'Task 0', 200);
  settle(key);
  assert.equal(teamOf(key).changes[0].result, 'taken_back', 'the rest of the time counts');
});

test('a team that has somebody for work that nobody can do now may be tried again, also when it was taken back before', async () => {
  const key = await project(TEAM, { tasks: 6 });
  for (const [i, minutes] of [50, 30, 15].entries()) finish(key, `Task ${i}`, minutes);
  await goesOut(key, 'bob', 5);
  const standIn = { why: 'Nobody can review while bob is out', agents: [{ agent: 'ann', cli: 'claude', model: 'opus' }, { agent: 'cy', cli: 'claude', model: 'sonnet' }], expects: { measure: 'done_per_hour', check_after_minutes: 60 } };
  assert.equal((await answer(await staffTurn(key), 'ann', standIn)).status, 200);
  // The CLI had named no time, so the lead took it for back. It isn't.
  const known = teamOf(key);
  known.changes[0].out[0].until = new Date(Date.now() - 1000).toISOString();
  s.app.kanban.leadTeam.save(idOf(key), known);
  sql('UPDATE project_loops SET out_of_usage = ? WHERE project_id = ?', '{}', idOf(key));
  later(key, 61);
  for (const [i, minutes] of [111, 91, 76].entries()) finish(key, `Task ${i}`, minutes);
  settle(key);
  assert.deepEqual([teamOf(key).changes[0].result, await names(key)], ['taken_back', ['ann', 'bob']]);
  await goesOut(key, 'bob', 1);
  for (const [i, minutes] of [40, 20, 10].entries()) finish(key, `Task ${i}`, minutes);
  const res = await answer(await staffTurn(key), 'ann', standIn);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(await names(key), ['ann', 'cy']);
});

test('an agent that stands in for one who is still out stays, though less gets finished than with both', async () => {
  const slower = { measure: 'done_per_hour', check_after_minutes: 60 };
  for (const [how, agents] of [
    ['another joins', [{ agent: 'ann', cli: 'claude', model: 'opus' }, { agent: 'bob', cli: 'codex' }, { agent: 'cy', cli: 'claude', model: 'sonnet' }]],
    ['another takes the place', [{ agent: 'ann', cli: 'claude', model: 'opus' }, { agent: 'cy', cli: 'claude', model: 'sonnet' }]],
    ['it gets another CLI', [{ agent: 'ann', cli: 'claude', model: 'opus' }, { agent: 'bob', cli: 'claude', model: 'sonnet' }]],
  ]) {
    for (const back of [false, true]) {
      const key = await project(TEAM, { tasks: 6 });
      for (const [i, minutes] of [50, 30, 15].entries()) finish(key, `Task ${i}`, minutes);
      await goesOut(key, 'bob', 5);
      const res = await answer(await staffTurn(key), 'ann', { why: 'Nobody can review while bob is out', agents, expects: slower });
      assert.equal(res.status, 200, `${how}: ${JSON.stringify(res.body)}`);
      const team = await names(key);
      later(key, 61);
      for (const [i, minutes] of [111, 91, 76].entries()) finish(key, `Task ${i}`, minutes);
      finish(key, 'Task 3', 10);
      if (back) {
        // By now bob could work again.
        const now = new Date(Date.now() - 1000).toISOString();
        const known = teamOf(key);
        known.changes[0].out[0].until = now;
        s.app.kanban.leadTeam.save(idOf(key), known);
        sql('UPDATE project_loops SET out_of_usage = ? WHERE project_id = ?', '{}', idOf(key));
      }
      settle(key);
      const [change] = teamOf(key).changes;
      assert.deepEqual([how, back, change.result, await names(key)], [how, back, back ? 'taken_back' : 'stands_in', back ? ['ann', 'bob'] : team]);
      if (!back) {
        assert.match(change.because, /of those who can work now, nobody could review the work of ann/);
        assert.match(teamHtml({ ...(await ok(s.call('GET', `/api/projects/${key}/lead`))).team, agents: [] }, { ago: () => 'now', fullDate: String }), /kept: the team before it can’t do the work now: of those/);
      }
    }
  }
});

test('nobody is put back on a CLI that is still out of usage, also when the new one goes out too', async () => {
  const key = await project();
  await goesOut(key, 'bob', 5);
  const moved = { why: 'bob is out on codex', agents: [{ agent: 'ann', cli: 'claude', model: 'opus' }, { agent: 'bob', cli: 'claude', model: 'sonnet' }], expects: { measure: 'done_per_hour', check_after_minutes: 1440 } };
  assert.equal((await answer(await staffTurn(key), 'ann', moved)).status, 200);
  await goesOut(key, 'bob', 5);
  await sync(key);
  later(key, 11);
  await sync(key);
  const cli = async () => (await loopOf(key)).participants[1].cli;
  assert.deepEqual([teamOf(key).changes[0].result, await cli()], [null, 'claude'], 'codex would help no more');
  const known = teamOf(key);
  known.changes[0].out[0].until = new Date(Date.now() - 1000).toISOString();
  s.app.kanban.leadTeam.save(idOf(key), known);
  await sync(key);
  assert.deepEqual([teamOf(key).changes[0].result, await cli()], ['taken_back', 'codex'], 'codex is back');
});

test('what a person changes in the team while the lead decides on it stays', async () => {
  const dan = { agent: 'dan', cli: 'codex', roles: ['implement'] };
  const key = await project([...TEAM, dan], { tasks: 6 });
  const turn = await staffTurn(key);
  const { participants } = await loopOf(key);
  // The person takes dan out, gives bob less to do, and brings in eve.
  await ok(s.director('PATCH', `/api/projects/${key}/loop`, { participants: [...participants.filter((p) => p.agent !== 'dan').map((p) => (p.agent === 'bob' ? { ...p, roles: ['implement', 'review'] } : p)), { agent: 'eve', cli: 'claude', model: 'sonnet', roles: ['review'] }] }));
  const blind = await answer(turn, 'ann', { ...more([cy, dan]), agents: [{ agent: 'ann', cli: 'claude', model: 'opus' }, { agent: 'bob', cli: 'codex', roles: ALL }, dan, cy] });
  assert.equal(blind.status, 400, JSON.stringify(blind.body));
  assert.match(blind.body.error, /somebody changed the team while you were deciding: .*bob=codex\(implement\+review\) is in it now.*dan=codex\(implement\) was taken out.*eve=claude.* is in it now/);
  assert.deepEqual(await names(key), ['ann', 'bob', 'eve']);
  // With that in it, the answer counts.
  const told = await answer(turn, 'ann', { ...more(), agents: [{ agent: 'ann', cli: 'claude', model: 'opus' }, { agent: 'bob', cli: 'codex', roles: ['implement', 'review'] }, { agent: 'eve', cli: 'claude', model: 'sonnet', roles: ['review'] }, cy] });
  assert.equal(told.status, 200, JSON.stringify(told.body));
  assert.deepEqual(await names(key), ['ann', 'bob', 'eve', 'cy']);
});

// ------------------------------------------------------------- time in which the lead couldn't work is in no measure (KB-249)

const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const paused = (key, from, to) => {
  for (const [status, minutes] of [['paused', from], ['running', to]]) sql("INSERT INTO activity (project_id, actor, action, detail, created_at) VALUES (?, 'human', 'loop_updated', ?, ?)", idOf(key), JSON.stringify({ status }), ago(minutes));
};
// Its program was heard last so long ago, and reports again now.
const closed = async (key, minutes, { old = false } = {}) => {
  const team = teamOf(key);
  team.heard = team.program.at = ago(minutes);
  if (old) delete team.heard;
  s.app.kanban.leadTeam.save(idOf(key), team);
  await sync(key);
};
const asleep = async (from, to, run) => {
  const { naps } = s.app.kanban.awake;
  const nap = { from: Date.now() - from * 60_000, to: Date.now() - to * 60_000 };
  naps.push(nap);
  try {
    return await run();
  } finally {
    naps.splice(naps.indexOf(nap), 1);
  }
};

test('a change is not looked at before the lead has worked for as long as it was given', async () => {
  for (const [how, stop] of [
    ['somebody had paused it', (key) => paused(key, 60, 0.01)],
    ['its window was closed', (key) => closed(key, 60)],
    ['its window was closed, and the board did not keep that yet', (key) => closed(key, 60, { old: true })],
  ]) {
    const key = await project(TEAM, { tasks: 5 });
    finish(key, 'Task 0', 5);
    assert.equal((await answer(await staffTurn(key), 'ann', more([cy]))).status, 200);
    assert.equal(teamOf(key).changes[0].expects.before, 1);
    // It ran for 5 minutes, and then for an hour it didn't.
    const team = teamOf(key);
    team.changes[0].at = ago(65);
    s.app.kanban.leadTeam.save(idOf(key), team);
    finish(key, 'Task 0', 70);
    await stop(key);
    settle(key);
    assert.deepEqual([how, teamOf(key).changes[0].result, await names(key)], [how, null, ['ann', 'bob', 'cy']]);
    // The time in which it does work counts: it is judged by that alone.
    const worked = s.app.kanban.staffing.worked(idOf(key), teamOf(key).changes[0].at, new Date().toISOString()) / 60_000;
    assert.ok(worked > 4.9 && worked < 5.5, `${how}: ${worked}`);
    later(key, 56);
    settle(key);
    assert.deepEqual([how, teamOf(key).changes[0].result], [how, 'taken_back']);
  }
});

test('rates before and after a change are of the time in which the lead could work', async () => {
  const key = await project(TEAM, { tasks: 6 });
  // Before the change: one task in the last hour of work, which a pause of three hours cuts in two.
  finish(key, 'Task 0', 200);
  paused(key, 190, 10);
  assert.equal((await answer(await staffTurn(key), 'ann', more([cy]))).status, 200);
  assert.equal(teamOf(key).changes[0].expects.before, 1);
  // After it: two in 61 minutes of work, with two hours without its window in between.
  sql("DELETE FROM activity WHERE project_id = ? AND action = 'loop_updated'", idOf(key));
  const team = teamOf(key);
  team.changes[0].at = ago(181);
  team.unled = [[ago(150), ago(30)]];
  s.app.kanban.leadTeam.save(idOf(key), team);
  finish(key, 'Task 0', 185);
  finish(key, 'Task 1', 160);
  finish(key, 'Task 2', 5);
  settle(key);
  const [change] = teamOf(key).changes;
  assert.equal(change.result, 'helped');
  assert.ok(change.measured > 1.9 && change.measured < 2, String(change.measured));
});

test('waits, idle time, load and minutes of turns leave out the time in which the lead could not work', async () => {
  const key = await project(TEAM, { tasks: 2 });
  const id = idOf(key);
  const seats = (await loopOf(key)).participants;
  const measure = (name) => s.app.kanban.staffing.measure(id, name, ago(180), new Date().toISOString(), seats);
  const [first, second] = s.app.kanban.q('SELECT id FROM tasks WHERE project_id = ? ORDER BY id').all(id).map((t) => t.id);
  const log = (task, action, minutes) => sql('INSERT INTO activity (project_id, task_id, actor, action, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)', id, task, 'ann', action, '{}', ago(minutes));
  // One was handed in 10 minutes before the two hours of rest, and came through 10 minutes after them. The other waits since 5 minutes before.
  log(first, 'submitted', 160);
  log(second, 'submitted', 155);
  log(first, 'verified', 20);
  log(first, 'reviewed', 20);
  sql("UPDATE tasks SET status = 'review' WHERE id = ?", second);
  finish(key, 'Task 0', 20);
  // ann's program was killed in the middle of a turn, so nothing ended that until she was back. bob worked all the time that there was.
  const turn = (agent, from, to) => sql('INSERT INTO lead_clock (project_id, agent, action, started_at, ended_at) VALUES (?, ?, ?, ?, ?)', id, agent, 'implement', ago(from), ago(to));
  turn('ann', 180, 30);
  turn('bob', 180, 150);
  turn('bob', 30, 0);
  const team = teamOf(key);
  team.load = [[ago(170), 4], [ago(100), 0.1], [ago(50), 0.1], [ago(10), 6]];
  s.app.kanban.leadTeam.save(id, team);
  const all = () => ['review_wait_minutes', 'check_wait_minutes', 'idle_share', 'load_per_cpu', 'agent_minutes_per_done_task'].map((name) => Math.round(measure(name) * 100) / 100);
  // The first waited 140 minutes and the second 155; of 360 minutes for two agents, 210 had a turn.
  assert.deepEqual(all(), [147.5, 147.5, 0.42, 2.55, 210], 'without any rest');
  const without = [27.5, 27.5, 0.25, 5, 90];
  const rest = (why) => sql('INSERT INTO lead_rests (project_id, why, note, cycle, in_a_row, started_at, until, ended_at) VALUES (?, ?, ?, 0, 1, ?, ?, ?)', id, why, '', ago(150), ago(30), ago(30));
  for (const why of ['usage', 'budget']) {
    rest(why);
    assert.deepEqual(all(), without.with(1, 147.5), `${why}: the runner goes on with its checks then`);
    sql('DELETE FROM lead_rests WHERE project_id = ?', id);
  }
  s.app.kanban.leadTeam.save(id, { ...teamOf(key), unled: [[ago(150), ago(30)]] });
  assert.deepEqual(all(), without, 'its window was closed');
  s.app.kanban.leadTeam.save(id, { ...teamOf(key), unled: [] });
  paused(key, 150, 30);
  assert.deepEqual(all(), without, 'paused');
});

test('a turn or a finished task from before a pause counts as if there had been none', async () => {
  const key = await project(TEAM, { tasks: 5 });
  // Nothing was finished in the three hours before the change, as somebody had paused the lead.
  finish(key, 'Task 0', 185);
  paused(key, 180, 0.5);
  assert.equal((await answer(await staffTurn(key), 'ann', { ...more([cy]), expects: { measure: 'done_per_hour', check_after_minutes: 7 * 1440 } })).status, 200);
  const standstill = () => s.app.kanban.staffing.standstill(idOf(key), teamOf(key).changes[0].at, new Date().toISOString());
  assert.equal(standstill()?.long, false, 'something was finished in the last hour of work before it');
  // bob began a task five minutes before the window was closed for an hour. That is no long one.
  sql("DELETE FROM activity WHERE project_id = ? AND action = 'loop_updated'", idOf(key));
  const team = teamOf(key);
  team.changes[0].at = ago(135);
  s.app.kanban.leadTeam.save(idOf(key), team);
  finish(key, 'Task 0', 140);
  sql('INSERT INTO lead_clock (project_id, agent, action, started_at) VALUES (?, ?, ?, ?)', idOf(key), 'bob', 'implement', ago(65));
  assert.equal(standstill().long, false, 'an hour at one task');
  await closed(key, 60);
  assert.equal(standstill().long, true);
});

test('a long time without the program still counts after many short ones', async () => {
  const key = await project();
  const { leadTeam, staffing } = s.app.kanban;
  const rested = () => Math.round(1440 - staffing.worked(idOf(key), ago(1440), new Date().toISOString()) / 60_000);
  const start = Date.now() - 1440 * 60_000;
  const at = (minute) => new Date(start + minute * 60_000).toISOString();
  // 295 minutes, and then 300 times one minute in every three.
  const gaps = (changes) => {
    const team = { ...teamOf(key), unled: undefined, changes };
    team.unled = leadTeam.withGap(team, at(5), at(300));
    for (let i = 0; i < 300; i++) team.unled = leadTeam.withGap(team, at(310 + 3 * i), at(311 + 3 * i));
    leadTeam.save(idOf(key), team);
    return team.unled;
  };
  const free = gaps([]);
  assert.deepEqual([free.length, free[0], free.at(-1)], [200, [at(5), at(300)], [at(1207), at(1208)]]);
  assert.equal(rested(), 295 + 199);
  assert.equal(gaps([{ at: at(0), result: null }]).length, 301, 'all of them are in the time of the change that is being tried');
  assert.equal(rested(), 595);
  const later_ = gaps([{ at: at(1000), result: null }]);
  assert.deepEqual([later_.length, later_[0]], [200, [at(5), at(300)]]);
  assert.equal(later_.filter(([, to]) => to >= at(1000)).length, 70, 'only from before it');
  // A program that reports once in two minutes has one long gap.
  let slow = [];
  for (let i = 0; i < 50; i++) slow = leadTeam.withGap({ unled: slow }, at(2 * i), at(2 * i + 2));
  assert.deepEqual(slow, [[at(0), at(100)]]);
});

test('time in which the machine slept is no gap of the program, but what it was awake for is', async () => {
  const key = await project();
  await asleep(480, 0.2, () => closed(key, 480.1));
  assert.equal(teamOf(key).unled, undefined, 'it was awake for some seconds');
  await asleep(420, 60, async () => {
    await closed(key, 480);
    assert.equal(teamOf(key).unled.length, 1);
    assert.equal(Math.round(s.app.kanban.staffing.worked(idOf(key), ago(500), new Date().toISOString()) / 60_000), 20, 'each minute is taken off once');
  });
});

// The first one on a real board was answered with "the data was not included in the request" (KB-272).
test('the agent that decides sees everything that was measured, also what is new in there', async () => {
  const key = await project();
  const turn = await staffTurn(key);
  const at = { project: key, agent: 'ann', dir: '/tmp/x' };
  const prompt = buildTextPrompt(turn, at);
  assert.deepEqual(lacking(prompt, turn, ['why_now', 'team_now', 'measures', 'time', 'record', 'computer', 'usage', 'clis', 'changes']), []);
  assert.match(prompt, /## clis\n[\s\S]*"codex"[\s\S]*# How to work\n/);

  const later = buildTextPrompt({ ...turn, not_there_yet: { seats: 7 }, words: 'Two\nlines', nothing: [], unknown: undefined, commits: { before: 'abc1234' } }, at);
  assert.match(later, /## not_there_yet\n\{\n "seats": 7\n\}/);
  assert.match(later, /## words\nTwo\nlines\n/);
  assert.match(later, /## nothing\n\[\]\n/);
  assert.doesNotMatch(later, /## unknown|abc1234/);
  assert.equal(prompt.includes(turn.repo_path), false, 'it works in a folder of its own');
});
