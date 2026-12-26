// The team of a lead that runs: agents join, change and leave as the board says, without a restart (KB-156). docs/design/lead.md, section 8.
import { test, suite, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadAgents } from '../scripts/agents.js';
import { changedOnBoard, inWords, seatsOf, specFor, teamAtStart } from '../scripts/lead-team.js';
import { keptTo, parseBridgeArgs, runAgents } from '../scripts/loop-bridge.js';
import { MIGRATIONS, openDb } from '../src/db.js';
import { personLimits } from '../src/rests.js';
import { listWith, seatFrom, teamHtml } from '../public/lead-team.js';
import { startServer, tempRepo } from './helpers.js';

const BRIEF = { users: 'Solo builders with several agents', value: 'They come back to work they can trust', different: 'A second agent checks everything' };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-team-test-'));
const repos = [];
let s;
let n = 0;
before(async () => {
  s = await startServer();
});
after(() => {
  s.close();
  for (const r of repos) r.remove();
  fs.rmSync(tmp, { recursive: true, force: true });
});

// CLIs that nothing here has: what they do is up to each test.
const cli = (more = {}) => ({ protocol: 'mcp', headless: ['{prompt}', '{model_args}'], model_args: ['--model', '{model}'], models: ['big', 'small'], pays: 'plan', signed_out: { ask: ['status'], says: 'not logged in', fix: 'run it and sign in' }, ...more });
const file = path.join(tmp, 'agents.json');
fs.writeFileSync(file, JSON.stringify({ one: cli({ bin: 'one', provider: 'acme' }), two: cli({ bin: 'two' }), paid: cli({ bin: 'paid', pays: 'use' }), fixed: cli({ bin: 'fixed', headless: ['{prompt}'], models: undefined, model_args: [] }), held: cli({ bin: 'held', limits: { read: ['{prompt}'], run: ['{prompt}'] } }) }));
const agents = loadAgents({ file, env: {} });

const ok = async (promise) => {
  const res = await promise;
  assert.ok(res.status < 300, JSON.stringify(res.body));
  return res.body;
};
const loopOf = (key) => ok(s.call('GET', `/api/projects/${key}/loop`));
const leadOf = (key) => ok(s.call('GET', `/api/projects/${key}/lead`));
const taskOf = (key) => ok(s.call('GET', `/api/tasks/${key}`));
const want = (key, participants) => s.director('PATCH', `/api/projects/${key}/loop`, { participants });
const stateOf = async (key, agent) => (await leadOf(key)).team.agents.find((a) => a.agent === agent);
const addTask = async (key, title) => (await ok(s.director('POST', '/api/tasks', { project: key, title, status: 'todo' }))).key;
const sync = (key, body) => s.call('POST', `/api/projects/${key}/loop/team`, body, 'loop-bridge');
const next = (key, agent) => ok(s.call('POST', `/api/projects/${key}/loop/next`, { agent, isolated: true }, agent));
async function until(what, why = () => '') {
  for (const end = Date.now() + 60_000; ; ) {
    const got = await what();
    if (got) return got;
    assert.ok(Date.now() < end, `never: ${what}\n${why()}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function project() {
  const key = `TM${String.fromCharCode(65 + n++)}`;
  const repo = tempRepo();
  repos.push(repo);
  repo.commit({ 'a.txt': 'a' }, 'Start');
  await ok(s.director('POST', '/api/projects', { key, name: key, hands_off: true, merge_queue: true, repo_path: repo.dir, checks: [{ name: 't', command: 'true', required: true }] }));
  await ok(s.director('PATCH', `/api/projects/${key}/brief`, BRIEF));
  return key;
}

// Runs a lead with pretend CLIs. turns: what was started, {agent, task, args, signal, end()}, and each goes on until the test ends it.
function run(key, list, { signedOut = new Set(), args = [], opts = {}, board = s } = {}) {
  const state = {};
  const log = [];
  const turns = [];
  let at = Date.now();
  const exec = async (bin) => (signedOut.has(bin) ? Promise.reject(Object.assign(new Error('status 1'), { stderr: 'not logged in' })) : { stdout: 'fine', stderr: '' });
  const deps = {
    now: () => at,
    sleep: async (ms) => ((at += Math.max(ms, 60_000)), new Promise((r) => setTimeout(r, 3))),
    run: ({ bin, args: given }, { signal }) =>
      new Promise((resolve) => {
        const agent = /as agent "([^"]+)"/.exec(given[0])[1];
        turns.push({ bin, agent, task: /ACTION: \w+ ([A-Z]+-\d+)/.exec(given[0])?.[1], args: given.slice(1), signal, end: () => resolve({ stdout: '', stderr: '', timedOut: false, slept: 0, code: 0 }) });
      }),
  };
  const all = runAgents({ ...parseBridgeArgs([key, '--agents', list, '--no-runner', '--lead', ...args], {}), url: board.base, waitSeconds: 0, notesDir: tmp, team: { every: 30, again: 100 }, ...opts }, { agents, exec, state, deps, log: (tag, m) => log.push(`${tag}: ${m}`) });
  let ended = false;
  all.then(() => (ended = true), () => (ended = true));
  const stop = async () => {
    state.stopping = true;
    for (const t of turns) t.end();
    return all;
  };
  const said = () => log.join('\n');
  const joined = () => until(async () => (await ok(board.call('GET', `/api/projects/${key}/loop`))).team?.followed, said);
  return { all, log, turns, stop, ended: () => ended, said, joined };
}
const submit = (t) => ok(s.call('POST', `/api/tasks/${t.task}/submit`, { summary: 'Built it', no_code: true }, t.agent));

test('what counts as keeping to a person’s limit: no higher, on the same days, and for the same run', () => {
  const spec = { output: 'claude-json' };
  const given = { budget_cost_usd: 5, budget_period: 'day', time_zone: 'UTC', run: 'a' };
  const kept = (config, run = 'a', theirs = given) => keptTo(spec, theirs, { budget_period: 'day', time_zone: 'UTC', ...config }, run);
  assert.equal(kept({ budget_cost_usd: 5 }), true);
  assert.equal(kept({ budget_cost_usd: 5, budget_period: 'week' }), true, 'per week is less than per day');
  assert.equal(kept({ budget_cost_usd: 5 }, 'b'), true, 'a day is a day, whatever run it is');
  assert.equal(kept({ budget_cost_usd: 5 }, 'a', { ...given, budget_period: 'week' }), false, 'per day is more than per week');
  assert.equal(kept({ budget_cost_usd: 6 }), false);
  assert.equal(kept({ budget_cost_usd: 0 }), false);
  assert.equal(kept({ budget_minutes: 1 }), false, 'another kind of limit, which nobody gave');
  assert.equal(kept({ budget_cost_usd: 5 }, 'a', null), false);
  const run = { max_minutes: 60, budget_period: 'day', time_zone: 'UTC', run: 'a' };
  assert.equal(kept({ max_minutes: 60 }, 'a', run), true);
  assert.equal(kept({ max_minutes: 60 }, 'b', run), false, 'a new run would have it all again');
});

// ------------------------------------------------------------------ the lead that runs

// Mostly waiting, so they run side by side. Each has a project of its own.
suite('a lead that runs', { concurrency: 4 }, () => {
  test('a change of the team on the board starts and ends agents of a lead that runs, and cuts off no turn', async () => {
    const key = await project();
    const first = await addTask(key, 'The first');
    const lead = run(key, 'ann=one,bob=one:big');
    try {
      const turn = await until(() => lead.turns[0], lead.said);
      assert.equal(turn.task, first);
      assert.deepEqual((await loopOf(key)).participants.map((p) => [p.agent, p.cli, p.model, p.provider]), [['ann', 'one', undefined, 'acme'], ['bob', 'one', 'big', 'acme']]);
      // What this computer has goes to the board too, for the lead to decide on its team with (KB-157).
      const known = await until(() => s.app.kanban.staffing.of(s.app.kanban.projectRow(key).id).inventory, lead.said);
      assert.deepEqual(known.filter((c) => ['one', 'paid'].includes(c.cli)).map((c) => [c.cli, c.state, c.pays, c.models]), [['one', 'ready', 'plan', ['big', 'small']], ['paid', 'ready', 'use', ['big', 'small']]]);
      const stays = turn.agent === 'ann' ? 'bob' : 'ann';

      // Whoever is at work is taken out, and two new ones join: one CLI and model are two agents all the same.
      await ok(want(key, [stays, { agent: 'cy', cli: 'one', model: 'small' }, { agent: 'dee', cli: 'one', model: 'small' }]));
      await until(async () => (await stateOf(key, 'cy')).state === 'ready' && (await stateOf(key, 'dee')).state === 'ready', lead.said);
      assert.equal((await stateOf(key, turn.agent)).state, 'leaving');
      assert.equal(turn.signal.aborted, false, 'its turn goes on');
      assert.equal((await taskOf(first)).assignee, turn.agent);

      await submit(turn);
      turn.end();
      await until(async () => !(await stateOf(key, turn.agent)), lead.said);
      const seen = (await loopOf(key)).seen[turn.agent];
      const task = await taskOf(first);
      assert.deepEqual([task.status, task.handoff.submitted_by], ['review', turn.agent], 'what it finished counts');

      // The new ones work, with the model that the board asked for, and nobody reviews their own work.
      const second = await addTask(key, 'The second');
      const work = await until(() => lead.turns.find((t) => t.task === second), lead.said);
      const review = await until(() => lead.turns.find((t) => t.task === first && t !== turn), lead.said);
      assert.notEqual(review.agent, turn.agent);
      for (const t of [work, review].filter((x) => ['cy', 'dee'].includes(x.agent))) assert.deepEqual(t.args, ['--model', 'small']);
      assert.ok([work, review].some((t) => ['cy', 'dee'].includes(t.agent)));
      await submit(work);
      work.end();
      const other = await until(() => lead.turns.find((t) => t.task === second && t !== work), lead.said);
      assert.notEqual(other.agent, work.agent, 'also not when both are the same CLI and model');

      assert.equal((await loopOf(key)).seen[turn.agent], seen, 'it asked for nothing more');
      assert.equal(lead.ended(), false, 'all of that without a restart');
      const activity = (await ok(s.call('GET', `/api/activity?project=${key}`))).filter((a) => a.action === 'loop_team');
      assert.deepEqual([activity[0].actor, activity[0].detail.removed, activity[0].detail.added.map((p) => p.agent)], ['human', [turn.agent], ['cy', 'dee']]);
    } finally {
      await lead.stop();
    }
    assert.deepEqual((await loopOf(key)).team.followed, false, 'the program says that it ended');
  });

  test('an agent that is taken out hands back what it did not finish, with a checkpoint', async () => {
    const key = await project();
    const lead = run(key, 'ann=one,bob=one');
    try {
      const task = await addTask(key, 'Too big');
      const turn = await until(() => lead.turns[0], lead.said);
      const stays = turn.agent === 'ann' ? 'bob' : 'ann';
      await ok(want(key, [stays, { agent: 'cy', cli: 'one' }]));
      await until(() => /was taken out of the team, and leaves after its turn/.test(lead.said()), lead.said);
      turn.end(); // Without having submitted.
      const again = await until(() => lead.turns.find((t) => t.task === task && t !== turn), lead.said);
      assert.notEqual(again.agent, turn.agent);
      const now = await taskOf(task);
      assert.equal(now.assignee, again.agent);
      assert.match(now.checkpoint.body, new RegExp(`${turn.agent} stopped without submitting: its session ended`));
    } finally {
      await lead.stop();
    }
  });

  test('an agent whose model is changed on the board has the new one after its turn, and one that is wanted again stays', async () => {
    const key = await project();
    const lead = run(key, 'ann=one:big,bob=one');
    try {
      await lead.joined();
      await ok(want(key, [{ agent: 'ann' }, { agent: 'bob', roles: ['review'] }]));
      const task = await addTask(key, 'One');
      const turn = await until(() => lead.turns[0], lead.said);
      assert.deepEqual([turn.agent, turn.args], ['ann', ['--model', 'big']], 'who only names an agent leaves its CLI and model as they are');

      await ok(want(key, [{ agent: 'ann', cli: 'one', model: 'small' }, { agent: 'bob', roles: ['review'] }]));
      await until(() => /ann: is to be one \(small\) from now on, and changes after its turn/.test(lead.said()), lead.said);
      await ok(want(key, [{ agent: 'ann', cli: 'one', model: 'big' }, { agent: 'bob', roles: ['review'] }]));
      await new Promise((r) => setTimeout(r, 100));
      await ok(want(key, [{ agent: 'ann', cli: 'one', model: 'small' }, { agent: 'bob', roles: ['review'] }]));
      assert.equal((await stateOf(key, 'ann')).state, 'working');
      await submit(turn);
      const next = await addTask(key, 'Two');
      turn.end();
      const after = await until(() => lead.turns.find((t) => t.task === next && t.agent === 'ann' && t.args[1] === 'small'), lead.said);
      assert.equal(after.signal.aborted, false);
      assert.equal(turn.signal.aborted, false);
      assert.equal((await taskOf(task)).handoff.submitted_by, 'ann');
    } finally {
      await lead.stop();
    }
  });

  test('what can’t be started isn’t, and the board says why: a CLI or model that nobody knows here, one that is signed out, one without a limit', async () => {
    const key = await project();
    const signedOut = new Set(['two']);
    const lead = run(key, 'ann=one,bob=one', { signedOut });
    const why = async (agent) => {
      const { state, why: w, reason, fix } = await stateOf(key, agent);
      return state === 'cant' && `${w}: ${reason}. ${fix}`;
    };
    const core = [{ agent: 'ann', roles: ['plan'] }, { agent: 'bob', roles: ['review'] }];
    try {
      await lead.joined();
      await ok(want(key, [...core, { agent: 'odd', cli: 'rm', roles: ['implement'] }, { agent: 'huge', cli: 'one', model: 'huge', roles: ['implement'] }, { agent: 'plain', cli: 'fixed', model: 'big', roles: ['implement'] }, { agent: 'out', cli: 'two', model: 'big', roles: ['implement'] }, { agent: 'out2', cli: 'two', roles: ['implement'] }, { agent: 'cash', cli: 'paid', roles: ['implement'] }]));
      assert.match(await until(() => why('odd'), lead.said), /^refused: no agent CLI "rm" is known here\. Known: claude, .*one, two, paid, fixed, held\. choose one of those, or add it to agents\.json/);
      assert.match(await until(() => why('huge'), lead.said), /^refused: one has no model "huge"\. It has: big, small\. choose one of those/);
      assert.match(await until(() => why('plain'), lead.said), /^refused: fixed is started without a model here/);
      assert.match(await until(() => why('out'), lead.said), /^signed_out: its CLI is signed out\. run it and sign in/);
      assert.match(await until(() => why('out2'), lead.said), /^signed_out: its CLI is signed out\. run it and sign in/);
      assert.match(await until(() => why('cash'), lead.said), /^uncapped: .*may cost money.*start the lead again with a limit/);
      const { sections } = await ok(s.call('GET', `/api/projects/${key}/updates/latest`));
      const needs = sections.find((x) => x.id === 'needs').items.map((i) => i.text);
      assert.ok(needs.some((w) => /^huge isn't started: one has no model "huge"\. It has: big, small\. To put that right: choose one of those\.$/.test(w)), needs.join('\n'));
      assert.match((await leadOf(key)).out_of_usage.map((o) => o.agent).sort().join(), /^cash,huge,odd,out,out2,plain$/);

      // Work for whoever builds. None of them may, so it waits.
      const task = await addTask(key, 'Who does this?');
      await new Promise((r) => setTimeout(r, 200));
      assert.deepEqual([lead.turns, (await taskOf(task)).status], [[], 'todo']);

      // What was in the way is gone: signed in, a limit from a person, another model.
      signedOut.clear();
      await ok(s.director('PATCH', `/api/projects/${key}/loop`, { budget_minutes: 600 }));
      await ok(want(key, [...core, { agent: 'huge', cli: 'one', model: 'big', roles: ['implement'] }, { agent: 'out', cli: 'two', model: 'big', roles: ['implement'] }, { agent: 'out2', cli: 'two', roles: ['implement'] }, { agent: 'cash', cli: 'paid', roles: ['implement'] }]));
      for (let i = 0; i < 5; i++) await addTask(key, `More ${i}`);
      await until(() => ['huge', 'out', 'out2', 'cash'].every((a) => lead.turns.some((t) => t.agent === a)), lead.said);
      assert.deepEqual((await leadOf(key)).out_of_usage, []);
    } finally {
      await lead.stop();
    }
  });

  test('a limit that only an agent set lets nothing that pays per use work, and a person’s limit holds when an agent raises it', async () => {
    const key = await project();
    const lead = run(key, 'ann=one,bob=one');
    const team = [{ agent: 'ann', roles: ['plan'] }, { agent: 'bob', roles: ['review'] }, { agent: 'cash', cli: 'paid', roles: ['implement'] }];
    const uncappedNow = () => until(async () => (await stateOf(key, 'cash')).why === 'uncapped', lead.said);
    const agentSets = (patch) => ok(s.call('PATCH', `/api/projects/${key}/loop`, patch, 'ann'));
    // Work waits, and none of it is started.
    const waits = async () => {
      const had = lead.turns.length;
      const task = await addTask(key, `Waits ${had}`);
      await new Promise((r) => setTimeout(r, 200));
      assert.deepEqual([lead.turns.length, (await taskOf(task)).status], [had, 'todo'], lead.said());
    };
    try {
      await lead.joined();
      // Over HTTP, with the team in the same request, and over MCP.
      await agentSets({ participants: team, budget_cost_usd: 100000, budget_minutes: 600 });
      await uncappedNow();
      assert.equal((await s.rpc('loop_update', { project: key, config: { budget_minutes: 9000, max_minutes: 9000 } }, 'ann')).error, undefined);
      assert.equal((await loopOf(key)).person_limits, undefined);
      await waits();

      await ok(s.director('PATCH', `/api/projects/${key}/loop`, { budget_minutes: 600 }));
      const turn = await until(() => lead.turns[0], lead.said);
      assert.equal(turn.agent, 'cash', 'what waited is built once a person gave a limit');
      await submit(turn);
      turn.end();

      // Raised, taken away, or counted anew more often than the person meant.
      for (const patch of [{ budget_minutes: 9000 }, { budget_minutes: 0 }, { budget_minutes: 600, time_zone: 'Pacific/Auckland' }]) {
        await agentSets(patch);
        await uncappedNow();
        await waits();
      }
      assert.equal((await loopOf(key)).person_limits.budget_minutes, 600, 'an agent changes nothing of what the person said');

      // Less than the person allowed is fine.
      await agentSets({ budget_minutes: 300, time_zone: '' });
      await until(() => lead.turns.length > 1, lead.said);
    } finally {
      await lead.stop();
    }
  });

  test('the limit of the flags counts for a program that pays per use, also when an agent raises it on the board', async () => {
    const key = await project();
    const lead = run(key, 'ann=one,cash=paid', { args: ['--budget-minutes', '240'] });
    try {
      await lead.joined();
      assert.equal((await loopOf(key)).person_limits.budget_minutes, 240, 'the board keeps them for the next start');
      await ok(want(key, [{ agent: 'ann', roles: ['plan'] }, { agent: 'cash', cli: 'paid' }]));
      await addTask(key, 'One');
      const turn = await until(() => lead.turns.find((t) => t.agent === 'cash'), lead.said);
      await ok(s.call('PATCH', `/api/projects/${key}/loop`, { budget_minutes: 9000 }, 'ann'));
      turn.end();
      await until(async () => (await stateOf(key, 'cash')).why === 'uncapped', lead.said);
      const had = lead.turns.filter((t) => t.agent === 'cash').length;
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(lead.turns.filter((t) => t.agent === 'cash').length, had, lead.said());

      // A person who says more on the board means that.
      await ok(s.director('PATCH', `/api/projects/${key}/loop`, { budget_minutes: 500 }));
      await until(() => lead.turns.filter((t) => t.agent === 'cash').length > had, lead.said);
    } finally {
      await lead.stop();
    }
  });

  test('a restart goes on with the team as it was changed on the board, and another list replaces it', async () => {
    const key = await project();
    const names = async () => inWords((await loopOf(key)).participants);
    const once = async (list, check) => {
      const lead = run(key, list);
      try {
        await lead.joined();
        await check(lead);
      } finally {
        await lead.stop();
      }
    };
    let seen;
    await once('ann=one,bob=one', async () => ok(want(key, ['ann', { agent: 'cy', cli: 'two', model: 'small', roles: ['implement', 'review'] }])));
    const changed = 'ann=one, cy=two:small(implement+review)';
    assert.equal(await names(), changed);
    seen = (await loopOf(key)).seen.bob;
    await once('ann=one,bob=one', async (lead) => {
      await until(async () => (await stateOf(key, 'cy')).state === 'ready', lead.said);
      assert.match(lead.said(), /the team was changed on the board, and stays as it is there: ann=one, cy=two:small\(implement\+review\)/);
      assert.equal((await loopOf(key)).seen.bob, seen, 'and bob is not started again');
    });
    assert.equal(await names(), changed);
    await once('ann=one,eve=one', async (lead) => until(async () => (await stateOf(key, 'eve'))?.state === 'ready', lead.said));
    assert.equal(await names(), 'ann=one, eve=one');
  });

  test('where finished rounds go to the main branch, the program brings an agent for their final review, and that is no change of the team', async () => {
    const key = await project();
    repos.at(-1).git('branch', 'lead', 'main');
    await ok(s.director('PATCH', `/api/projects/${key}`, { base_branch: 'lead', main_branch: 'main' }));
    const names = async () => (await loopOf(key)).participants.map((p) => [p.agent, p.cli, p.model, p.roles.join()]);
    const all = 'plan,implement,review';
    const team = [['ann', 'held', 'small', all], ['bob', 'held', undefined, all]];
    const is = async (agent, state) => (await stateOf(key, agent))?.state === state;
    let lead = run(key, 'ann=held:small,bob=held');
    try {
      await lead.joined();
      await until(() => is('final-review', 'ready'), lead.said);
      assert.deepEqual(await names(), [...team, ['final-review', 'held', 'small', 'final']], 'with the model of the first agent of that CLI');
      assert.equal(changedOnBoard(await loopOf(key)), false);
    } finally {
      await lead.stop();
    }
    // The same command again goes on with it, and with what somebody changed meanwhile.
    await ok(want(key, ['ann', 'bob', { agent: 'final-review', cli: 'held', roles: ['final'] }, { agent: 'cy', cli: 'one' }]));
    lead = run(key, 'ann=held:small,bob=held');
    try {
      await until(async () => (await is('final-review', 'ready')) && (await is('cy', 'ready')), lead.said);
      assert.deepEqual(await names(), [...team, ['final-review', 'held', undefined, 'final'], ['cy', 'one', undefined, all]], 'one of it, as it was set on the board');
      assert.match(lead.said(), /the team was changed on the board, and stays as it is there: ann=held:small, bob=held, cy=one$/m);
      assert.doesNotMatch(lead.said(), /final-review: was taken out/);
    } finally {
      await lead.stop();
    }
    // Switched off, there is nothing for it to do.
    await ok(s.director('PATCH', `/api/projects/${key}`, { merge_rounds: false }));
    lead = run(key, 'ann=held:small,bob=held');
    try {
      await until(async () => (await names()).every(([agent]) => agent !== 'final-review') && (await is('cy', 'ready')), lead.said);
    } finally {
      await lead.stop();
    }
  });

  test('a restart with a limit works when none of the agents that it names is in the team any more', async () => {
    const key = await project();
    const first = run(key, 'ann=one,bob=one');
    try {
      await first.joined();
      await ok(want(key, [{ agent: 'cy', cli: 'one', roles: ['plan'] }, { agent: 'cash', cli: 'paid' }]));
    } finally {
      await first.stop();
    }
    const lead = run(key, 'ann=one,bob=one', { args: ['--budget-minutes', '240'] });
    try {
      await until(async () => lead.ended() || (await stateOf(key, 'cash'))?.state === 'ready', lead.said);
      if (lead.ended()) await lead.all;
      assert.equal((await loopOf(key)).person_limits.budget_minutes, 240);
      await addTask(key, 'One');
      await until(() => lead.turns.some((t) => t.agent === 'cash'), lead.said);
      assert.deepEqual((await loopOf(key)).participants.map((p) => p.agent).sort(), ['cash', 'cy'], 'none of those named came back');
    } finally {
      await lead.stop();
    }
  });

  test('when all of its agents are refused by the board the program ends, as before', async () => {
    const key = await project();
    const lead = run(key, 'ann=one,bob=one');
    await lead.joined();
    await ok(s.director('PATCH', `/api/projects/${key}/loop`, { status: 'paused' }));
    assert.deepEqual((await lead.all).map((e) => [e.agent, e.ended]).sort(), [['ann', 'paused'], ['bob', 'paused']]);
  });

  test('a program that loses the team to another one lets its agents end, so that none works twice', async () => {
    const key = await project();
    const lead = run(key, 'ann=one,bob=one');
    try {
      await until(async () => (await loopOf(key)).team?.followed && (await loopOf(key)).seen.ann, lead.said);
      const { id } = s.app.kanban.projectRow(key);
      const team = JSON.parse(s.app.kanban.loopRow(id).team);
      s.app.kanban.q('UPDATE project_loops SET team = ? WHERE project_id = ?').run(JSON.stringify({ ...team, program: { ...team.program, id: 'another', at: new Date(Date.now() + 3000).toISOString() } }), id);
      await until(() => /another program runs the agents of this lead now/.test(lead.said()), lead.said);
      await new Promise((r) => setTimeout(r, 150));
      const task = await addTask(key, 'Not for these');
      await new Promise((r) => setTimeout(r, 150));
      assert.deepEqual([lead.turns.length, (await taskOf(task)).status, lead.ended()], [0, 'todo', false]);
      await ok(sync(key, { program: 'another', ends: true }));
      await until(() => lead.turns.length, lead.said);
    } finally {
      await lead.stop();
    }
  });
});

test('a lead from before the board knew the CLIs keeps the roles that somebody set there', () => {
  const seats = seatsOf([{ agent: 'ann', kind: 'one', model: 'big' }, { agent: 'bob', kind: 'cheap', model: 'm', roles: ['implement'] }], { one: {}, cheap: { model: 'm' } });
  assert.equal(inWords(seats), 'ann=one:big, bob=cheap(implement)');
  const all = ['plan', 'implement', 'review'];
  const loop = { config: { mode: 'lead' }, participants: [{ agent: 'ann', roles: ['plan', 'review'] }, { agent: 'Bob', roles: all }] };
  assert.equal(inWords(teamAtStart(loop, seats)), 'Bob=cheap, ann=one:big(plan+review)');
  assert.equal(teamAtStart({ ...loop, participants: [{ agent: 'cy', roles: all }] }, seats), seats);
  assert.equal(teamAtStart({ ...loop, config: { mode: 'goal' } }, seats), seats);
});

// ------------------------------------------------------------------ what the board may ask for

test('only what is known on this computer is started, whatever a board says', async () => {
  const find = () => agents;
  const exec = async () => ({ stdout: '', stderr: '' });
  const refused = async (entry, given = []) => (await specFor(entry, { find, given, exec })).reason ?? null;
  assert.match(await refused({ agent: 'x', cli: 'one', headless: ['-e', 'evil()'] }), /something that isn't known here: headless/);
  assert.match(await refused({ agent: 'x', cli: 'one', env: { PATH: '/tmp' } }), /isn't known here: env/);
  for (const name of ['/bin/sh', 'constructor', '__proto__', 'toString', '']) assert.match(await refused({ agent: 'x', cli: name }), /no agent CLI/, name);
  for (const model of ['--dangerously-skip-permissions', '-c', 'big small', 'big\n', '{prompt}', '"']) assert.match(await refused({ agent: 'x', cli: 'one', model }), /isn't the name of a model/, model);
  for (const agent of ['x"}', '-x', 'a\nb', 'a/../b', "x'"]) assert.match(await refused({ agent, cli: 'one' }), /its name has characters/, agent);
  assert.equal(await refused({ agent: 'x', cli: 'one', model: 'big', roles: ['review'], provider: 'acme' }), null);
  // What the person started the lead with is theirs to choose.
  const given = [{ agent: 'mine', cli: 'one', model: 'my-own' }];
  assert.match(await refused({ agent: 'x', cli: 'one', model: 'my-own' }), /no model "my-own"/);
  assert.equal(await refused({ agent: 'mine', cli: 'one', model: 'my-own' }, given), null);
  assert.equal(await refused({ agent: 'x', cli: 'one', model: 'my-own' }, given), null);
});

test('the board refuses an entry that could never be started, also over MCP', async () => {
  const key = await project();
  await ok(s.director('POST', `/api/projects/${key}/loop/start`, { mode: 'lead', participants: ['ann', 'bob'] }));
  const no = async (entry, says) => {
    const res = await want(key, ['ann', 'bob', entry]);
    assert.equal(res.status, 400, JSON.stringify(res.body.participants));
    assert.match(res.body.error, says);
    assert.match((await s.rpc('loop_update', { project: key, participants: ['ann', 'bob', entry] })).error, says);
  };
  await no({ agent: 'x', cli: 'one', args: ['--yolo'] }, /participants\[2\] has unknown fields: args/);
  await no({ agent: 'x', cli: 'one', model: '--yolo' }, /isn't the name of a model/);
  await no({ agent: 'x', cli: '../sh' }, /cli must be the name of an agent CLI/);
  await no({ agent: 'x', model: 'big' }, /model needs a cli/);
  assert.equal((await want(key, ['ann', { agent: 'bob', seat: 2 }])).status, 200, 'without a cli, what the board does not know is left out, as before');
  assert.deepEqual((await loopOf(key)).participants[1], { agent: 'bob', roles: ['plan', 'implement', 'review'] });

  const added = await s.rpc('loop_update', { project: key, participants: ['ann', 'bob', { agent: 'x', cli: 'one', model: 'big' }] });
  assert.deepEqual(added.participants[2], { agent: 'x', roles: ['plan', 'implement', 'review'], cli: 'one', model: 'big' });
  assert.equal((await stateOf(key, 'x')).state, 'not_started', 'no program runs the team');
  assert.equal((await stateOf(key, 'ann')).state, 'away');
  await ok(want(key, ['ann', 'bob', { agent: 'x', cli: null }]));
  assert.equal((await loopOf(key)).participants[2].cli, undefined);
});

// ------------------------------------------------------------------ the board's side

test('a turn of the lead goes on when its agent is taken out, and what else it holds goes back once that is over', async () => {
  const key = await project();
  const other = [{ agent: 'bob', roles: ['review'] }, { agent: 'cy', roles: ['plan', 'review'] }];
  await ok(s.director('POST', `/api/projects/${key}/loop/start`, { mode: 'lead', participants: [{ agent: 'ann', roles: ['plan', 'implement'] }, ...other] }));
  // One waits for an answer from the Director, and one was sent back to ann.
  const [asked, back] = [await addTask(key, 'Asks'), await addTask(key, 'Comes back')];
  await ok(s.call('POST', `/api/tasks/${asked}/claim`, {}, 'ann'));
  await ok(s.call('POST', `/api/tasks/${asked}/questions`, { question: 'Which?' }, 'ann'));
  s.app.kanban.q("UPDATE questions SET blocking = 1 WHERE task_id = (SELECT id FROM tasks WHERE title = 'Asks' AND project_id = (SELECT id FROM projects WHERE key = ?))").run(key);
  await ok(s.call('POST', `/api/tasks/${back}/claim`, {}, 'ann'));
  await ok(s.call('POST', `/api/tasks/${back}/submit`, { summary: 'x', no_code: true }, 'ann'));
  await ok(s.call('POST', `/api/tasks/${back}/review`, { verdict: 'changes', feedback: 'Not yet' }, 'bob'));
  await ok(s.call('POST', `/api/tasks/${back}/claim`, {}, 'ann'));
  await ok(s.call('POST', `/api/tasks/${back}/submit`, { summary: 'x', no_code: true }, 'ann'));
  const turn = await next(key, 'ann');
  assert.equal(turn.action, 'look', JSON.stringify(turn).slice(0, 300));
  await ok(s.call('POST', `/api/tasks/${back}/review`, { verdict: 'changes', feedback: 'Still not' }, 'bob'));
  assert.equal((await taskOf(back)).assignee, 'ann');

  await ok(want(key, other));
  await next(key, 'bob');
  await next(key, 'cy');
  assert.equal((await stateOf(key, 'ann')).state, 'leaving');
  assert.equal((await taskOf(asked)).assignee, 'ann', 'nothing is taken from it meanwhile');
  const answer = { looked_into: 'Threads', not_found: 'Numbers', findings: [] };
  await ok(s.call('POST', `/api/lead/turns/${turn.lead_turn.id}/heartbeat`, {}, 'ann'));
  await ok(s.call('POST', `/api/lead/turns/${turn.lead_turn.id}/answer`, { answer }, 'ann'));

  const over = await next(key, 'ann');
  assert.deepEqual([over.action, /not listed/.test(over.reason)], ['stop', true]);
  assert.equal(await stateOf(key, 'ann'), undefined);
  const [a, b] = [await taskOf(asked), await taskOf(back)];
  assert.deepEqual([a.status, a.assignee, b.status, b.assignee], ['todo', null, 'todo', null]);
  assert.match(a.checkpoint.body, /ann was taken out of the team while it held this task/);
});

test('one program at a time runs the team, and another one may once nothing is heard of the first', async () => {
  const key = await project();
  await ok(s.director('POST', `/api/projects/${key}/loop/start`, { mode: 'lead', participants: [{ agent: 'ann', cli: 'one' }, { agent: 'bob', cli: 'one' }] }));
  const said = await ok(sync(key, { program: 'first', running: [{ agent: 'ann', cli: 'one', provider: 'acme' }], clis: ['one', 'two'] }));
  assert.deepEqual([said.follows, said.status, said.participants.map((p) => p.provider)], [true, 'running', ['acme', undefined]]);
  assert.deepEqual([(await stateOf(key, 'ann')).state, (await stateOf(key, 'bob')).state], ['ready', 'starting']);
  assert.deepEqual((await loopOf(key)).team.clis, ['one', 'two']);
  const cant = [{ agent: 'ann', why: 'refused', reason: 'mine now' }];
  assert.equal((await ok(sync(key, { program: 'second', running: ['bob'], cant }))).follows, false);
  assert.equal((await stateOf(key, 'ann')).state, 'ready', 'what the second one says counts for nothing');

  // The machine of the first one went to sleep.
  const { id } = s.app.kanban.projectRow(key);
  const team = JSON.parse(s.app.kanban.loopRow(id).team);
  team.program.at = new Date(Date.now() - 120_000).toISOString();
  s.app.kanban.q('UPDATE project_loops SET team = ? WHERE project_id = ?').run(JSON.stringify(team), id);
  assert.equal((await stateOf(key, 'ann')).state, 'not_started');
  assert.equal((await ok(sync(key, { program: 'second', running: ['bob'] }))).follows, true);
  assert.equal((await ok(sync(key, { program: 'first', running: ['ann'] }))).follows, false);
  await ok(sync(key, { program: 'second', ends: true }));
  assert.equal((await ok(sync(key, { program: 'first', running: ['ann'], cant: [{ agent: 'bob', why: 'refused', reason: 'nobody knows it' }] }))).follows, true);

  // Said again and again, it is one entry in the activity.
  for (let i = 0; i < 3; i++) await ok(sync(key, { program: 'first', running: ['ann'], cant: [{ agent: 'bob', why: 'refused', reason: 'nobody knows it' }] }));
  const told = (await ok(s.call('GET', `/api/activity?project=${key}`))).filter((a) => a.action === 'loop_out_of_usage');
  assert.deepEqual(told.map((a) => [a.actor, a.detail.why, a.detail.reason]), [['bob', 'refused', 'nobody knows it']]);
  await ok(want(key, ['ann', { agent: 'bob', cli: 'two' }]));
  assert.equal((await stateOf(key, 'bob')).state, 'starting', 'another CLI, so what was said of the last one is gone');
});

test('a swapped agent does not take over the CLI of the one that it replaces, and a loop with a goal has no team', async () => {
  const key = await project();
  await ok(s.director('POST', `/api/projects/${key}/loop/start`, { mode: 'lead', participants: [{ agent: 'ann', cli: 'one', model: 'big', provider: 'acme' }, 'bob'] }));
  await ok(s.director('POST', `/api/projects/${key}/loop/swap`, { from: 'ann', to: 'cy' }));
  assert.deepEqual((await loopOf(key)).participants[0], { agent: 'cy', roles: ['plan', 'implement', 'review'] });
  const goal = await project();
  await ok(s.director('POST', `/api/projects/${goal}/loop/start`, { goal: 'Build it', participants: ['ann', 'bob'] }));
  assert.equal((await loopOf(goal)).team, undefined);
  assert.equal((await leadOf(goal)).team, undefined);
});

// ------------------------------------------------------------------ what people see

test('the Lead view shows the team, what each agent does, and why one is not started', () => {
  const all = ['plan', 'implement', 'review'];
  const view = { ago: () => 'now', fullDate: (d) => d, editing: null };
  const html = teamHtml(
    {
      followed: true,
      clis: ['claude', 'codex'],
      agents: [
        { agent: 'ann', cli: 'claude', model: 'opus', roles: all, state: 'working', since: 'x' },
        { agent: 'bob', cli: 'rm', roles: ['review'], state: 'cant', why: 'refused', reason: 'no agent CLI "rm" <b>is known', fix: 'choose another' },
        { agent: 'cy', roles: all, state: 'away' },
        { agent: 'dee', cli: 'codex', state: 'leaving' },
      ],
    },
    view,
  );
  assert.match(html, /at work[\s\S]*<strong>ann<\/strong>[\s\S]*claude, opus · does everything · since now[\s\S]*bob/);
  assert.match(html, /isn’t started[\s\S]*No agent CLI &quot;rm&quot; &lt;b&gt;is known[\s\S]*choose another/);
  assert.match(html, /leaves after its turn/);
  // Changing it leaves its role as it is.
  const reviewer = { agent: 'final-review', cli: 'claude', model: '', roles: ['final'] };
  assert.match(teamHtml({ followed: true, agents: [{ ...reviewer, state: 'ready' }] }, view), /claude · checks finished rounds as a whole/);
  assert.match(teamHtml({ followed: true, agents: [{ ...reviewer, state: 'ready' }] }, { ...view, seat: { was: 'final-review', seat: reviewer } }), /value="review"  \/>[\s\S]*value="final" checked/);
  assert.doesNotMatch(html, /<b>is known/);
  assert.match(teamHtml({ followed: false, agents: [{ agent: 'ann', cli: 'claude', roles: all, state: 'not_started' }] }, view), /npm run lead/);

  // Only the agent that is changed names its CLI. The others keep theirs, whatever it has become by now.
  const list = [{ agent: 'ann', cli: 'claude', model: 'opus', roles: all }, { agent: 'cy', roles: ['review'], provider: 'acme' }];
  const [ann, cy] = [{ agent: 'ann', roles: all }, { agent: 'cy', roles: ['review'], provider: 'acme' }];
  assert.deepEqual(listWith(list, { was: 'ann' }), [cy]);
  const seat = seatFrom({ agent: ' bob ', cli: 'codex', model: ' ', roles: ['implement'] });
  assert.deepEqual(listWith(list, { seat }), [ann, cy, { agent: 'bob', roles: ['implement'], cli: 'codex' }]);
  assert.deepEqual(listWith(list, { was: 'ann', seat: seatFrom({ agent: 'ann', cli: '', model: 'x', roles: all }) }), [{ agent: 'ann', roles: all, cli: null }, cy]);
  assert.deepEqual(listWith(list, { was: 'gone', seat }).length, 3, 'one that somebody else took out meanwhile');
  const open = teamHtml({ followed: true, clis: ['x"y'], agents: list.map((a) => ({ ...a, state: 'ready' })) }, { ...view, seat: { was: 'ann', seat: { agent: 'ann', cli: 'claude', model: 'opus', roles: ['plan'] } } });
  assert.match(open, /value="ann"[^>]*readonly[\s\S]*value="opus"[\s\S]*<option value="x&quot;y">[\s\S]*value="plan" checked[\s\S]*value="implement"  \/>/);
});

// ------------------------------------------------------------------ whose a limit is (KB-214)

test('a lead that ran before the update starts again: who costs nothing extra goes on, and the board says what the other needs', async () => {
  const file = path.join(tmp, 'old.db');
  const repo = tempRepo();
  repos.push(repo);
  repo.commit({ 'a.txt': 'a' }, 'Start');
  // The board as it was before it kept a team or anybody's limits, with a lead running under the limit of its flags.
  const old = openDb(file, { migrations: MIGRATIONS.slice(0, MIGRATIONS.findIndex((sql) => sql.includes('ALTER TABLE project_loops ADD COLUMN team '))) });
  const ts = new Date().toISOString();
  old.prepare("INSERT INTO projects (id, key, name, settings, next_number, created_at, updated_at, team_id) VALUES (1, 'OLD', 'Old', ?, 1, ?, ?, (SELECT MIN(id) FROM teams))").run(JSON.stringify({ hands_off: true, merge_queue: true, repo_path: repo.dir, checks: [{ name: 't', command: 'true', required: true }] }), ts, ts);
  for (const [part, words] of Object.entries(BRIEF)) old.prepare("INSERT INTO briefs (project_id, part, text, source, written_by, by_person, updated_at) VALUES (1, ?, ?, 'person', 'human', 1, ?)").run(part, words, ts);
  old.prepare("INSERT INTO project_loops (project_id, status, goal, participants, config, iteration, started_at, updated_at) VALUES (1, 'running', '', ?, ?, 0, ?, ?)").run(
    JSON.stringify(['ann', 'cash'].map((agent) => ({ agent, roles: ['plan', 'implement', 'review'] }))),
    JSON.stringify({ mode: 'lead', look_turns: 0, budget_minutes: 240, budget_period: 'day', time_zone: 'UTC' }),
    ts,
    ts,
  );
  old.close();

  const board = await startServer({ dbPath: file });
  const read = async (what) => ok(board.call('GET', `/api/projects/OLD/${what}`));
  const lead = run('OLD', 'ann=one,cash=paid', { board });
  try {
    const task = (await ok(board.director('POST', '/api/tasks', { project: 'OLD', title: 'One', status: 'todo' }))).key;
    await until(() => lead.turns.some((t) => t.agent === 'ann' && t.task === task), lead.said);
    const no = await until(async () => (await read('lead')).team.agents.find((a) => a.agent === 'cash' && a.state === 'cant'), lead.said);
    assert.equal(no.why, 'uncapped');
    assert.match(no.fix, /start the lead again with a limit.*or give one in the Loop view/);
    assert.equal((await read('loop')).person_limits, undefined);
    assert.equal(lead.ended(), false);
    assert.ok(!lead.turns.some((t) => t.agent === 'cash'), lead.said());

    // Ticked as theirs in the Loop view: the number that stands there already.
    await ok(board.director('PATCH', '/api/projects/OLD/loop', { budget_minutes: 240 }));
    await ok(board.director('POST', '/api/tasks', { project: 'OLD', title: 'Two', status: 'todo' }));
    await until(() => lead.turns.some((t) => t.agent === 'cash'), lead.said);
  } finally {
    await lead.stop();
    await board.close();
  }
});

test('a lead that isn’t running yet is refused as a whole without a limit', async () => {
  const key = await project();
  const lead = run(key, 'ann=one,cash=paid');
  await assert.rejects(lead.all, /cash pays for each use.*needs a cap before it starts/);
  assert.equal(lead.turns.length, 0);
});

test('with a turn in hand and no word from the board, nothing that pays per use runs', async () => {
  const key = await project();
  await ok(s.call('POST', `/api/projects/${key}/loop/start`, { mode: 'lead', participants: [{ agent: 'ann', roles: ['plan', 'review'] }, { agent: 'cash', roles: ['implement', 'review'] }], config: { look_turns: 0 } }, 'ann'));
  const task = await addTask(key, 'One');
  // The board no longer answers for the loop once the workers begin, so what an agent looks at between its turns says nothing.
  const real = globalThis.fetch;
  let away = false;
  let asked = false;
  globalThis.fetch = (url, init) => {
    const at = String(url);
    if (at.endsWith(`/api/projects/${key}/loop/team`) && JSON.parse(init.body).running) away = true;
    if (at.endsWith(`/api/projects/${key}/loop/next`) && JSON.parse(init.body).agent === 'cash') asked = true;
    if (away && at.endsWith(`/api/projects/${key}/loop`) && (init?.method ?? 'GET') === 'GET') return Promise.reject(new Error('the board is away'));
    return real(url, init);
  };
  let lead;
  try {
    lead = run(key, 'ann=one,cash=paid');
    await until(async () => asked && (await taskOf(task)).checkpoint, lead.said);
    assert.ok(!lead.turns.some((t) => t.agent === 'cash'), lead.said());
    assert.match((await taskOf(task)).checkpoint.body, /no limit from a person/);
  } finally {
    globalThis.fetch = real;
    await lead.stop();
  }
});

test('only what a person’s request names becomes theirs, and no other limit of theirs gets looser with it', () => {
  const config = (more) => ({ budget_minutes: 9998, budget_tokens: 0, budget_cost_usd: 0, max_minutes: 0, budget_period: 'day', time_zone: 'UTC', ...more });
  assert.equal(personLimits(undefined, { look_turns: 1 }, config(), 'a'), undefined);
  const had = { budget_minutes: 5, budget_tokens: 100, max_minutes: 30, budget_period: 'week', time_zone: 'UTC', run: 'a' };
  assert.deepEqual(personLimits(had, { look_turns: 1 }, config(), 'b'), had, 'not the days of the loop, and not its new run');
  assert.deepEqual(personLimits(had, { budget_minutes: 9998 }, config(), 'b'), { budget_minutes: 9998, max_minutes: 30, budget_period: 'day', time_zone: 'UTC', run: 'a' }, 'tokens per week don’t become tokens per day');
  assert.deepEqual(personLimits({ ...had, budget_period: 'day' }, { budget_minutes: 9 }, config({ budget_minutes: 9, budget_period: 'week' }), 'a').budget_tokens, 100, 'per week is less');
  assert.equal(personLimits(had, { time_zone: 'UTC' }, config(), 'a').budget_period, 'week');
  assert.equal(personLimits(had, {}, config(), 'b', { starts: true }).run, 'b', 'a run that a person starts');
});

test('the Loop view sends a limit only when it was changed there or ticked, and says whose it is', () => {
  const page = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const cut = (from, to) => page.slice(page.indexOf(from), page.indexOf(to, page.indexOf(from)));
  const { limitField, givenLimits, givenDays } = new Function(`const esc = String;\n${cut('const LIMITS = [', 'function leadBudgetHtml')}\n${cut('function givenLimits', 'function collectLoopForm')}\nreturn { limitField, givenLimits, givenDays };`)();
  const l = { config: { mode: 'lead', budget_minutes: 9998 }, person_limits: { budget_minutes: 5 }, started_at: 'a' };
  assert.match(limitField('budget_minutes', 'Minutes', 1, l), /Not a limit that you gave \(yours: 5\)[\s\S]*name="mine_budget_minutes"/);
  assert.doesNotMatch(limitField('budget_minutes', 'Minutes', 1, { ...l, person_limits: { budget_minutes: 9998 } }), /mine_/);
  assert.match(limitField('max_minutes', 'Minutes', 1, { config: { mode: 'lead', max_minutes: 60 }, person_limits: { max_minutes: 60, run: 'a' }, started_at: 'b' }), /yours: 60, for an earlier run/);

  const input = (value, defaultValue = value) => ({ value, defaultValue });
  const radios = (now, before = now) => ['day', 'week'].map((value) => ({ value, checked: value === now, defaultChecked: value === before }));
  const form = (more) => ({ elements: { budget_minutes: input('9998'), stuck_minutes: input('30'), budget_period: radios('day'), time_zone: input('UTC'), ...more } });
  const fields = [['budget_minutes'], ['stuck_minutes']];
  assert.deepEqual([givenLimits(form(), fields), givenDays(form())], [{ stuck_minutes: 30 }, {}]);
  assert.deepEqual(givenLimits(form({ budget_minutes: input('7', '9998') }), fields).budget_minutes, 7);
  assert.deepEqual(givenLimits(form({ mine_budget_minutes: { checked: true } }), fields).budget_minutes, 9998);
  assert.deepEqual(givenDays(form({ budget_period: radios('week', 'day') })), { budget_period: 'week' });
  assert.deepEqual(givenDays(form({ mine_days: { checked: true } })), { budget_period: 'day', time_zone: 'UTC' });
});

test('an agent that moved to another CLI during a turn has the new vendor afterwards, and reviewer_rule goes by it', async () => {
  const key = await project();
  await ok(s.director('PATCH', `/api/projects/${key}`, { reviewer_rule: 'different_vendor' }));
  await ok(s.call('POST', `/api/projects/${key}/loop/start`, { mode: 'lead', participants: [{ agent: 'ann', cli: 'one', provider: 'acme' }, { agent: 'bob', cli: 'two' }, { agent: 'dan', cli: 'two', provider: 'other' }] }, 'ann'));
  const says = (bob) => ok(sync(key, { program: 'here', running: [{ agent: 'ann', cli: 'one', provider: 'acme' }, { agent: 'bob', ...bob }, { agent: 'dan', cli: 'two', provider: 'other' }] }));
  const bob = async () => (await loopOf(key)).participants.find((p) => p.agent === 'bob').provider;
  const mayReview = () => s.app.kanban.reviewers.may(s.app.kanban.projectRow(key).id, 'ann', 'bob');
  await says({ cli: 'two', provider: 'other' });
  assert.deepEqual([await bob(), mayReview()], ['other', true]);
  await ok(want(key, [{ agent: 'ann' }, { agent: 'bob', cli: 'one' }, { agent: 'dan' }]));
  await says({ cli: 'two', provider: 'other' }); // The old one, until its turn is over.
  assert.equal(await bob(), undefined);
  await says({ cli: 'one', provider: 'acme' });
  assert.deepEqual([await bob(), mayReview()], ['acme', false]);
});
