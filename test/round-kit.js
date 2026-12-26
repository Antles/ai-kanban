// Shared by the tests of a lead's rounds (KB-149): a lead on a real git repo, work that lands on its branch, and the round that brings it to the main
// branch, with or without the fake git host.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hosted } from './fake-git-host.js';
import { runnerKit } from './runner-helpers.js';

export const TEAM = [{ agent: 'ann', roles: ['plan', 'implement'] }, { agent: 'bob', roles: ['review'] }];
export const PARTS = ['users', 'value', 'different', 'signals', 'off_limits', 'in_hands_when'];
export const BRIEF = Object.fromEntries([...PARTS, 'alternatives'].map((p) => [p, { text: p === 'in_hands_when' ? 'merged' : `About ${p}`, source: 'README.md' }]));
export const SETTINGS = { merge_queue: true, verification: false, base_branch: 'lead', main_branch: 'main' };
export const HOME = os.homedir();
// Put together here, so that this file holds nothing that looks like a key.
export const KEY = `ghp_${'a1B2'.repeat(9)}`;

// server: gives the board that the tests of this file run on.
export function roundKit(server) {
  let n = 0;
  const kit = runnerKit(server);
  const { project, run, get, commitOn, review } = kit;

  const next = async (key, agent) => (await server().call('POST', `/api/projects/${key}/loop/next`, { agent, isolated: true }, agent)).body;
  const answer = async (turn, agent, body) => {
    const res = await server().call('POST', `/api/lead/turns/${turn.lead_turn.id}/answer`, { answer: body }, agent);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body;
  };
  const lead = async (key) => (await server().call('GET', `/api/projects/${key}/lead`)).body;
  const round = async (key) => (await lead(key)).rounds.latest;

  // A lead on the project, with a brief that needs no more turns.
  async function start(key, repo, participants = TEAM) {
    repo.git('branch', 'lead', 'main');
    const res = await server().director('POST', `/api/projects/${key}/loop/start`, { mode: 'lead', participants, config: { look_turns: 0 } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    await answer(await next(key, 'ann'), 'ann', { parts: BRIEF });
    await answer(await next(key, 'bob'), 'bob', { parts: Object.fromEntries(PARTS.map((p) => [p, { verdict: 'holds' }])), none_found: 'x' });
  }
  async function local(settings = {}, participants) {
    const key = `RD${n++}`;
    const repo = await project(key, { ...SETTINGS, ...settings });
    await start(key, repo, participants);
    return { key, repo };
  }

  // Work on the lead's branch: built by ann (or `agent`), accepted by another, and merged by the runner.
  async function build(key, repo, files, { agent = 'ann', title = 'Work', task = null, summary = 'did it', from = 'lead', opts = {} } = {}) {
    const made = task ?? (await server().call('POST', '/api/tasks', { project: key, title, status: 'todo', criteria: [] }, agent)).body.key;
    assert.equal((await server().call('POST', `/api/tasks/${made}/claim`, {}, agent)).status, 200);
    const commit = commitOn(repo, `kanban/${made.toLowerCase()}`, files, from);
    assert.equal((await server().call('POST', `/api/tasks/${made}/submit`, { summary, commit, checks: [{ name: 'test', passed: true }] }, agent)).status, 200);
    assert.equal((await review(made, 'accept', agent === 'bob' ? 'carl' : 'bob')).status, 200);
    await run(key, server(), opts);
    assert.equal((await get(made)).status, 'done');
    return made;
  }
  // The board sees that something is finished, and the runner checks the round.
  async function prepare(key, opts) {
    await next(key, 'ann');
    await run(key, server(), opts);
    return round(key);
  }

  // With a git host: one pull request, from the pushed copy of the lead's branch.
  // then: settings to change once the host is there, which is the one that pull_requests names (GitHub's by default).
  async function withHost(t, settings = {}, then = null) {
    const key = `RH${n++}`;
    const kit = await hosted(t, server(), key, { ...SETTINGS, pull_requests: null, ...settings });
    if (then) assert.equal((await server().director('PATCH', `/api/projects/${key}`, then)).status, 200);
    await start(key, kit.repo);
    const opts = { hosts: kit.host.hosts };
    return { key, ...kit, opts };
  }

  const fixesOf = async (key) => (await server().call('GET', `/api/tasks?project=${key}`)).body.filter((t) => /^Fix what keeps round/.test(t.title));

  async function publicRound(t) {
    const other = `OTHER${n++}`;
    assert.equal((await server().director('POST', '/api/projects', { key: other, name: 'Quiet Harbour' })).status, 201);
    const kit = await withHost(t, { user_projects: [other] });
    kit.host.roles = {};
    return { ...kit, other };
  }

  // Another project of the board that user_projects doesn't name.
  async function neighbour(key, name, extra = {}) {
    assert.equal((await server().director('POST', '/api/projects', { key, name, ...extra })).status, 201);
    return key;
  }
  // Everything the git host has, renamed, binary and `-diff` files included.
  const everything = (host) => host.git('log', '--all', '-p', '--cc', '--text', '--no-renames', '--name-status', '--format=%B');
  const passed = async (key, opts) => {
    await answer(await next(key, 'bob'), 'bob', { verdict: 'pass', reason: 'Good.' });
    await run(key, server(), opts);
    assert.equal((await round(key)).state, 'merged');
  };
  const fixText = async (key) => {
    const [fix] = await fixesOf(key);
    return JSON.stringify((await server().call('GET', `/api/tasks/${fix.key}`)).body);
  };

  // A commit made by hand on the lead's branch, which no task brought.
  function byHand(repo, files, message) {
    repo.git('checkout', '-q', 'lead');
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(repo.dir, file)), { recursive: true });
      fs.writeFileSync(path.join(repo.dir, file), content);
    }
    repo.git('add', '-A', '-f');
    repo.git('commit', '-q', '--allow-empty', '-m', message);
    repo.git('checkout', '-q', 'main');
  }

  return { ...kit, next, answer, lead, round, start, local, build, prepare, withHost, fixesOf, publicRound, neighbour, everything, passed, fixText, byHand };
}
