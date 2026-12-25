// The lead decides its own team (KB-157): when it is asked, what it is told, what it may change, and that a change which didn't help is taken
// back. docs/design/lead.md, section 8.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { loadAgents } from '../scripts/agents.js';
import { hostFacts, specFor } from '../scripts/lead-team.js';
import { TEAM_ACTIVITY, teamHtml } from '../public/lead-team.js';
import { seatWords } from '../src/team-words.js';
import { startServer, tempRepo } from './helpers.js';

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
  const key = `ST${String.fromCharCode(65 + n++)}`;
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
  s.app.kanban.q('UPDATE projects SET settings = json_set(settings, ?, ?) WHERE id = ?').run('$.base_branch', 'lead', idOf(key));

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
