// Small faults that the KB-107 trial found (KB-116).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { startServer, tempRepo } from './helpers.js';
import { CHECK, runnerKit, workDir } from './runner-helpers.js';
import { hosted } from './fake-git-host.js';
import { loadAgents } from '../scripts/agents.js';
import { parseBridgeArgs } from '../scripts/loop-bridge.js';
import { createWorker } from '../scripts/loop-worker.js';
import { runnerClient } from '../scripts/runner.js';
import { createTeamUi } from '../public/team.js';

let s;
const { project, run, get, work, review } = runnerKit(() => s);
before(async () => (s = await startServer()));
after(async () => {
  await s.close();
  fs.rmSync(workDir, { recursive: true, force: true });
});

const source = (file) => fs.readFileSync(new URL(`../public/${file}`, import.meta.url), 'utf8');
const idOf = (key) => s.app.kanban.projectRow(key).id;

test('the check of the base branch includes checks for paths that the loop’s work changed', async () => {
  const paths = (name, glob) => ({ name, command: 'true', required_when_paths: [glob] });
  const repo = await project('BASEP', { merge_queue: true, checks: [CHECK, paths('ui', 'ui/**'), paths('docs', 'docs/**')] });
  await s.call('POST', '/api/projects/BASEP/loop/start', { goal: 'g', participants: ['ann', 'bob'] });
  const one = await work(repo, 'BASEP', { 'ui/a.txt': '1\n' });
  await run('BASEP');
  await review(one.key, 'accept');
  await run('BASEP');
  assert.equal((await get(one.key)).status, 'done');
  const job = s.app.kanban.tx(() => s.app.kanban.jobs.requestBase(idOf('BASEP'), 'ann'));
  const { checks } = s.app.kanban.q('SELECT checks FROM runner_jobs WHERE id = ?').get(job);
  assert.deepEqual(JSON.parse(checks).map((c) => c.name), ['test', 'ui']);
});

test('only bugs count as escaped bugs, and none that says where it came from means not known', async () => {
  await s.director('POST', '/api/projects', { key: 'ESC', name: 'x', hands_off: true });
  const make = async (title, extra = {}) => (await s.call('POST', '/api/tasks', { project: 'ESC', title, status: 'todo', ...extra }, 'ann')).body.key;
  const key = await make('Work');
  await s.call('POST', `/api/tasks/${key}/claim`, {}, 'ann');
  await s.call('POST', `/api/tasks/${key}/submit`, { summary: 'did it' }, 'ann');
  await s.call('POST', `/api/tasks/${key}/review`, { verdict: 'accept', feedback: 'fine' }, 'bob');
  const escaped = async () => (await s.call('GET', '/api/projects/ESC/scoreboard')).body.agents.find((a) => a.agent === 'ann').escaped_bugs;
  await make('A follow-up', { caused_by: key });
  assert.equal(await escaped(), 0);
  await make('It broke', { type: 'bug' });
  assert.equal(await escaped(), null);
  await make('It broke too', { type: 'bug', caused_by: key });
  assert.equal(await escaped(), 1);
  assert.match(source('app.js'), /a\.escaped_bugs \?\? '<span[^>]*Not known/);
});

test('the run report says what a builder did not test', async () => {
  await s.director('POST', '/api/projects', { key: 'UNT', name: 'x', hands_off: true });
  await s.call('POST', '/api/projects/UNT/loop/start', { goal: 'g', participants: ['ann', 'bob'] });
  const { key } = (await s.call('POST', '/api/tasks', { project: 'UNT', title: 'Work', status: 'todo' }, 'ann')).body;
  await s.call('POST', `/api/tasks/${key}/claim`, {}, 'ann');
  await s.call('POST', `/api/tasks/${key}/submit`, { summary: 'did it', untested: 'Nothing on Windows' }, 'ann');
  await s.call('POST', `/api/tasks/${key}/review`, { verdict: 'accept', feedback: 'fine' }, 'bob');
  const report = (await s.call('GET', '/api/projects/UNT/loop/runs/latest')).body;
  assert.equal(report.built[0].untested, 'Nothing on Windows');
  const html = await (await fetch(`${s.base}${report.run.report_url}`)).text();
  assert.match(html, /Not tested:<\/strong> Nothing on Windows/);
});

test('"Try again now" works in the task window too', () => {
  const app = source('app.js');
  const modal = app.slice(app.indexOf("} else if (action === 'copy') {"), app.indexOf("} else if (action === 'clear-checkpoint')"));
  assert.match(modal, /'retry-pull'\]\.includes\(action\)/);
});

test('merges that wait when a project turns to pull requests become pull requests', async (t) => {
  const { host, repo, run } = await hosted(t, s, 'TURN', { pull_requests: null, merge_queue: true });
  const base = repo.git('rev-parse', 'main');
  const one = await work(repo, 'TURN', { 'a.txt': '1\n' });
  await review(one.key, 'accept');
  assert.equal((await get(one.key)).merge.state, 'queued');
  assert.equal((await s.director('PATCH', '/api/projects/TURN', { merge_queue: false, pull_requests: 'github' })).status, 200);
  await run();
  assert.equal(repo.git('rev-parse', 'main'), base, 'nothing landed here');
  assert.equal(host.pulls.length, 1);
  assert.equal((await get(one.key)).merge.via, 'pull_request');
});

test('a job that went to another machine is shown there, not where it was', async () => {
  const repo = await project('MOVED');
  await work(repo, 'MOVED', { 'b.txt': 'b\n' });
  const on = (name) => runnerClient({ url: s.base, projects: ['MOVED'], name });
  const shown = async () => (await s.call('GET', '/api/projects/MOVED/runner')).body.queue[0];
  const first = on('old-mac');
  const job = await first.claim(0);
  await first.finish(job.id, { status: 'retry', checks: [], message: 'crashed', lease: job.lease });
  assert.equal((await shown()).machine, undefined, 'it waits, with nobody');
  s.app.kanban.q('UPDATE runner_jobs SET not_before = NULL WHERE id = ?').run(job.id);
  assert.equal((await on('new-mac').claim(0)).id, job.id);
  assert.equal((await shown()).machine, 'new-mac');
});

test('the activity feed names the machine for checks of the base branch', () => {
  const app = source('app.js');
  const cases = app.slice(app.indexOf("case 'base_verified':"), app.indexOf("case 'escalated':"));
  assert.equal(cases.match(/\$\{on\(a\.detail\)\}/g)?.length, 2);
});

test('a join that fails after signing in leaves a page that says why', async (t) => {
  const forms = [];
  const listeners = {};
  const element = () => ({ addEventListener: (type, fn) => (listeners[type] = fn), focus() {}, remove() {}, insertAdjacentHTML: (_, html) => (gate.innerHTML += html), closest: () => element(), disabled: false });
  const gate = { hidden: true, innerHTML: '' };
  const $ = (selector) => {
    if (selector === '#gate') return gate;
    if (selector === '#app') return {};
    if (selector === 'form') return forms[forms.push({ ...element(), on: {}, addEventListener(type, fn) { this.on[type] = fn; } }) - 1];
    if (selector === '[name="current"]') return null;
    return element();
  };
  const before = { location: globalThis.location, FormData: globalThis.FormData };
  t.after(() => Object.assign(globalThis, before));
  globalThis.location = { protocol: 'https:', hostname: 'board', reload() {} };
  globalThis.FormData = class {
    *[Symbol.iterator]() {
      yield* Object.entries({ username: 'cy', password: 'long enough' });
    }
  };
  const api = async (path) => {
    if (path === '/api/links/look') return { kind: 'invite', team: 'Crew', role: 'member' };
    if (path === '/api/links/accept') throw new Error('That invite has been used');
    return { user: { username: 'cy' } };
  };
  const ui = createTeamUi({ $, api, esc: String, modalRoot: {}, auth: () => null, onSignedIn: async () => assert.fail('not joined') });
  await ui.openLink('secret');
  listeners.click(); // "I have an account"
  await forms.at(-1).on.submit({ preventDefault() {} });
  assert.equal(gate.hidden, false);
  assert.match(gate.innerHTML, /Join Crew.*signed in as <b>cy<\/b>.*That invite has been used/s);
});

test('a turn that ends with an empty answer has not gone well, unless the work was handed in', async (t) => {
  const repo = tempRepo();
  t.after(() => repo.remove());
  repo.commit({ 'a.txt': 'a\n' });
  const spec = { ...loadAgents({ env: {} }).gemini, agent: 'agy' };
  const answer = JSON.stringify({ status: 'SUCCESS', response: '', usage: { input_tokens: 5, output_tokens: 1 } });
  const turn = async (action, task) => {
    const log = [];
    const released = [];
    const api = async (method, at, body) => {
      if (at.endsWith('/loop/next')) return { action, instructions: 'Do it', goal: 'g', ...(task && { task: { key: 'T-1', title: 'T' } }) };
      if (at.endsWith('/release')) released.push(body);
      return at === '/api/tasks/T-1' ? task : {};
    };
    const opts = { ...parseBridgeArgs(['T', '--once'], {}), url: 'http://b', apiKey: '', repo: repo.dir };
    await createWorker(opts, spec, { run: async () => ({ code: 0, stdout: answer, stderr: '' }), api, log: (m) => log.push(m), sleep: async () => {}, buildMcpPrompt: () => 'p' }).work();
    return { log: log.join('\n'), released };
  };
  assert.match((await turn('plan')).log, /nothing came of it: it ended with an empty answer/);
  const held = await turn('implement', { status: 'in_progress', assignee: 'agy' });
  assert.match(held.released[0].checkpoint, /stopped without submitting: it ended with an empty answer/);
  assert.match(held.log, /nothing came of it: it ended with an empty answer/);
  assert.doesNotMatch((await turn('implement', { status: 'review', assignee: 'agy' })).log, /nothing came of it/);
});
