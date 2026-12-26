// The one command that starts the lead on a repo (KB-108): scripts/lead.js, with pretend agent CLIs on the PATH and a board of its own.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadAgents, parseAgentList, twoModels } from '../scripts/agents.js';
import { findChecks, ranNothing } from '../scripts/find-checks.js';
import { hereZone } from '../scripts/loop-bridge.js';
import { chooseAgents, ensureBoard, leadStatus, lookAtRepo, lookForAgents, parseLeadArgs, projectKey, startLead, Stop, stopBoard, stopLead } from '../scripts/lead.js';
import { saveMail } from '../scripts/mailer.js';
import { newProcess } from '../scripts/processes.js';
import { installFakes } from './fake-agent-cli.js';
import { fakeGitHub, TOKEN } from './fake-git-host.js';
import { tempRepo } from './helpers.js';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'start-lead-')));
const was = { PATH: process.env.PATH, HOME: process.env.HOME };
const homes = [];
before(() => {
  process.env.HOME = path.join(tmp, 'home'); // where the runner and the worker keep their checkouts
  fs.mkdirSync(process.env.HOME);
});
after(async () => {
  for (const files of homes) await stopBoard(files);
  Object.assign(process.env, was);
  fs.rmSync(tmp, { recursive: true, force: true });
});

// Where nothing listens.
async function freePort() {
  const server = createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  await new Promise((r) => server.close(r));
  return port;
}
// A place for the board's files, as this repo's folder is for a real one.
async function home({ port } = {}) {
  const dir = fs.mkdtempSync(path.join(tmp, 'kanban-'));
  const files = { env: path.join(dir, '.env'), data: path.join(dir, 'data') };
  fs.writeFileSync(files.env, `KANBAN_PORT=${port ?? (await freePort())}\n`);
  homes.push(files);
  return files;
}
// Only these CLIs, whatever this machine has. No docker either.
function withClis(clis) {
  const fakes = installFakes(clis);
  const tools = path.join(fakes.dir, 'tools');
  fs.mkdirSync(tools);
  for (const tool of ['git', 'sh', 'ps', 'grep', 'cat', 'env', 'npm', 'node', 'sleep']) {
    const at = was.PATH.split(':').map((d) => path.join(d, tool)).find((f) => fs.existsSync(f));
    if (at) fs.symlinkSync(at, path.join(tools, tool));
  }
  process.env.PATH = `${fakes.bin}:${tools}`;
  return fakes;
}
function repoWith(files) {
  const repo = tempRepo({ named: true });
  if (files) repo.commit(files, 'Start');
  return repo;
}
const env = {};
// Starts it, and stops it at the first look for evidence, or whenever until() says so.
async function start(folder, { files, fakes, quick = ['--wait', '1', '--poll', '1'], args = [], until = (calls) => calls.some((c) => c.kind === 'look'), ...more }) {
  const lines = [];
  const state = { stopping: false };
  const poll = setInterval(() => (state.stopping ||= until(fakes.calls(), lines)), 100);
  try {
    const out = await startLead(parseLeadArgs([folder, ...quick, ...args], env), { say: (line) => lines.push(line), files, env, state, ...more });
    return { ...out, said: lines.join('\n') };
  } finally {
    clearInterval(poll);
  }
}
const boardOf = (files) => {
  const saved = Object.fromEntries(fs.readFileSync(files.env, 'utf8').split('\n').filter(Boolean).map((l) => l.split('=')));
  return async (at) => (await fetch(`http://localhost:${saved.KANBAN_PORT}${at}`, { headers: { authorization: `Bearer ${saved.KANBAN_API_KEY ?? ''}` } })).json();
};
const NODE = { 'package.json': JSON.stringify({ name: 'app', scripts: { test: 'node --test' } }), 'app.test.js': "import('node:test').then(({ test }) => test('works', () => {}));\n", 'app.txt': 'hello\n' };

test('on a repo that the board has never seen, one command gets to the first look, and a second one goes on from there', { timeout: 120_000 }, async () => {
  const files = await home();
  const fakes = withClis({ claude: {}, codex: {} });
  const repo = repoWith(NODE);
  // Work of a person, in every state it can be in.
  fs.writeFileSync(path.join(repo.dir, 'app.txt'), 'hello, not finished\n');
  fs.writeFileSync(path.join(repo.dir, 'notes.txt'), 'mine\n');
  fs.writeFileSync(path.join(repo.dir, 'staged.txt'), 'staged\n');
  repo.git('add', 'staged.txt');
  const before = [repo.git('status', '--porcelain'), repo.git('rev-parse', 'HEAD'), repo.git('diff', 'HEAD')];

  const first = await start(repo.dir, { files, fakes });
  assert.deepEqual([...new Set(fakes.calls().map((c) => c.kind))], ['draft_brief', 'check_brief', 'look']);
  const [draft, check] = fakes.calls();
  assert.notEqual(draft.name, check.name, 'another agent checks the brief');
  assert.match(first.said, /Agents {3}Claude Code and Codex\. What one builds, another checks/);
  assert.match(first.said, /what you haven't committed \(3 changes now\), stay as they are/);
  assert.match(first.said, /Each finished task is merged into lead here, once the tests pass and a second agent has accepted it\./);
  // Before the start: where finished rounds go, and how to turn that off.
  assert.match(first.said, /Finished rounds go to the branch main here \(nothing is pushed, so nobody else sees it\), after a final review by another agent\. To turn that off: npm run lead -- \S+ --rounds off/);
  assert.ok(first.said.indexOf('Finished rounds go to') < first.said.indexOf('has started'));
  assert.match(first.said, /uses whatever AI usage it can get.*--budget-minutes 240 --per day/);
  assert.match(first.said, /without showing your code to the turns that do.*you can allow that in Project settings/);
  assert.match(first.said, /Tests: npm test passes/);
  assert.match(first.said, /This is what the lead works from[\s\S]*Users.*\(a guess\): What the README says about users/i);
  assert.ok(first.said.indexOf('run commands and change files as you') < first.said.indexOf('Tests:'), 'it says so before it runs anything');
  assert.deepEqual([repo.git('status', '--porcelain'), repo.git('rev-parse', 'HEAD'), repo.git('diff', 'HEAD')], before);
  assert.equal(repo.git('worktree', 'list').split('\n').length, 1, 'no folder is left behind');

  const board = boardOf(files);
  const project = await board(`/api/projects/${first.key}`);
  assert.deepEqual([project.hands_off, project.merge_queue, project.verification, project.checks.map((c) => c.command)], [true, true, true, ['npm test']]);
  const key = /KANBAN_API_KEY=(.+)/.exec(fs.readFileSync(files.env, 'utf8'))[1];
  assert.match(first.said, new RegExp(`asks once for the board's key: ${key}`));
  assert.equal(fs.statSync(files.env).mode & 0o077, 0, 'nobody else on this machine can read it');
  assert.equal((await fetch(`http://localhost:${/KANBAN_PORT=(\d+)/.exec(fs.readFileSync(files.env, 'utf8'))[1]}/api/projects`)).status, 401);

  assert.deepEqual((await board(`/api/projects/${first.key}/loop`)).participants.map((p) => [p.agent, p.cli, p.model, p.roles.length]), [['claude', 'claude', undefined, 3], ['codex', 'codex', undefined, 3], ['final-review', 'claude', undefined, 1], ['final-review-2', 'codex', undefined, 1]], 'the team that it chose is on the board, with those for the final review of its rounds');
  const turns = (await board(`/api/projects/${first.key}/lead`)).turns.length;
  const already = fakes.calls().length;
  const again = await start(repo.dir, { files, fakes, until: (calls) => calls.length > already });
  assert.equal(again.key, first.key);
  assert.match(again.said, new RegExp(`Project {2}${first.key}, goes on where it was`));
  assert.doesNotMatch(again.said, /asks once for the board's key|trying npm test/);
  assert.deepEqual(fakes.calls().slice(already).map((c) => c.kind).filter((k) => k !== 'look'), [], 'the brief is not written again');
  assert.equal((await board('/api/projects')).length, 1);
  const events = [await board(`/api/activity?project=${first.key}&limit=500`)].flat().flatMap((b) => b.activity ?? b);
  assert.equal(events.filter((a) => a.action === 'loop_started').length, 1, 'it was not started a second time');
  assert.ok((await board(`/api/projects/${first.key}/lead`)).turns.length > turns);

  // One of them is signed out by now. A lead that is under way still starts: that agent joins once somebody signs in.
  fakes.set('claude', { signed_in: false });
  const third = await start(repo.dir, { files, fakes, until: (calls, lines) => lines.some((l) => /goes on where it was/.test(l)) });
  assert.match(third.said, /Agents {3}.*claude.*codex/i);
  assert.match(third.said, /To have it by email too: npm run lead -- --email/);

});

for (const base of ['develop', 'main']) {
  test(`a lead on ${base} from before there were rounds says where they go now, and gives time to stop it, before it brings any there`, { timeout: 120_000 }, async () => {
    const files = await home();
    const fakes = withClis({ claude: {}, codex: {} });
    const repo = repoWith(NODE);
    repo.git('branch', '-M', 'main');
    repo.git('branch', 'develop');
    const { key } = await start(repo.dir, { files, fakes });
    const saved = Object.fromEntries(fs.readFileSync(files.env, 'utf8').split('\n').filter(Boolean).map((l) => l.split('=')));
    const project = async (patch) => (await fetch(`http://localhost:${saved.KANBAN_PORT}/api/projects/${key}`, { method: patch ? 'PATCH' : 'GET', headers: { authorization: `Bearer ${saved.KANBAN_API_KEY}`, 'content-type': 'application/json', 'x-role': 'director' }, ...(patch && { body: JSON.stringify(patch) }) })).json();
    // As such a lead left it.
    await project({ base_branch: base, main_branch: null });
    repo.git('branch', '-D', 'lead');
    const [record] = fs.readdirSync(path.join(files.data, 'leads')).map((f) => path.join(files.data, 'leads', f));
    fs.writeFileSync(record, JSON.stringify({ ...JSON.parse(fs.readFileSync(record, 'utf8')), base }));

    const lines = [];
    const stop = new AbortController();
    const say = (line) => {
      lines.push(line);
      if (/Starting in/.test(line)) stop.abort();
    };
    await assert.rejects(start(repo.dir, { files, fakes, say, pause: 60, signal: stop.signal, until: () => false }), /Stopped before it began/);
    const said = lines.join('\n');
    const places = [/Finished rounds go to the branch main here .*To turn that off: npm run lead -- \S+ --rounds off/, /New from this start on: the lead brings finished rounds to main by itself/, /Starting in 60 seconds\. Ctrl-C to stop\./].map((r) => said.search(r));
    assert.ok(places[0] > -1 && places[0] < places[1] && places[1] < places[2], said);
    const left = await project();
    assert.deepEqual([left.base_branch, left.main_branch, repo.git('branch', '--list', 'lead')], [base, null, ''], 'stopped in time, it has changed nothing');

    const goesOn = (calls, all) => all.some((l) => /goes on\. Watch it/.test(l));
    const next = await start(repo.dir, { files, fakes, pause: 0.1, until: goesOn });
    assert.match(next.said, /New from this start on[\s\S]*Starting in/, 'it says it again, since nothing was begun');
    const now = await project();
    assert.deepEqual([now.base_branch, now.main_branch], [base === 'main' ? 'lead' : base, 'main']);
    const last = await start(repo.dir, { files, fakes, pause: 60, until: goesOn });
    assert.match(last.said, /Finished rounds go to the branch main here/);
    assert.doesNotMatch(last.said, /New from this start on|Starting in/, 'that is no news any more');
  });
}

test('what the person never pushed is named before the first round takes it along, and stays here when nobody sees the start', { timeout: 120_000 }, async (t) => {
  const host = await fakeGitHub();
  t.after(() => host.close());
  const files = await home();
  fs.appendFileSync(files.env, `KANBAN_GITHUB_URL=${host.url}\nKANBAN_GITHUB_TOKEN=${TOKEN}\n`);
  const fakes = withClis({ claude: {}, codex: {} });
  const repo = repoWith(NODE);
  repo.git('branch', '-M', 'main');
  repo.git('remote', 'add', 'origin', host.origin);
  repo.git('push', '-q', '-f', host.dir, 'main');
  repo.git('update-ref', 'refs/remotes/origin/main', 'main');
  repo.commit({ 'notes.txt': 'mine\n' }, 'WIP: my own notes');
  const pushed = host.git('rev-parse', 'main');
  const project = async (key) => boardOf(files)(`/api/projects/${key}`);
  const goesOn = (calls, all) => all.some((l) => /(goes on|has started)\. Watch it|goes on with/.test(l));

  // As the command that updates the board starts a lead: no terminal, so nobody could stop it.
  const unseen = await start(repo.dir, { files, fakes, watched: false, until: goesOn });
  assert.match(unseen.said, /Finished rounds can go to 127\.0\.0\.1:\d+\/acme\/app, branch main \(not public\), as a pull request\. The first one would take along 1 commit that 127\.0\.0\.1:\d+ doesn't have yet \("WIP: my own notes"\), so none goes there before you have pushed those, or start the lead yourself in a terminal: npm run lead -- --stop \S+, and then npm run lead -- \S+ \(with --keep-running/);
  assert.doesNotMatch(unseen.said, /New from this start on|Finished rounds go to/);
  const left = await project(unseen.key);
  assert.deepEqual([left.base_branch, left.main_branch, repo.git('branch', '--list', 'lead')], ['main', null, ''], 'it works as before, and no round starts');

  // One that was led before hears no other story.
  const again = await start(repo.dir, { files, fakes, watched: false, until: goesOn });
  assert.match(again.said, /The first one would take along 1 commit/);
  assert.doesNotMatch(again.said, /New from this start on|Finished rounds go to/);
  assert.equal((await project(unseen.key)).main_branch, null);

  // The person starts it, and hears it in time.
  repo.commit({ 'more.txt': 'more\n' }, `More of my own \x1b[31m${'and more '.repeat(20)}`);
  const lines = [];
  const stop = new AbortController();
  const say = (line) => {
    lines.push(line);
    if (/Starting in/.test(line)) stop.abort();
  };
  await assert.rejects(start(repo.dir, { files, fakes, say, pause: 60, signal: stop.signal, until: () => false }), /Stopped before it began/);
  const said = lines.join('\n');
  assert.match(said, /Finished rounds go to 127\.0\.0\.1:\d+\/acme\/app, branch main .*The first one takes along 2 commits that 127\.0\.0\.1:\d+ doesn't have yet \(the newest: "More of my own (and more )+a?n?d?…"\)\. To turn that off:/);
  assert.ok(said.indexOf('takes along 2 commits') < said.indexOf('Starting in'));
  assert.equal((await project(unseen.key)).main_branch, null);

  const seen = await start(repo.dir, { files, fakes, pause: 0.1, until: goesOn });
  assert.match(seen.said, /takes along 2 commits/);
  assert.deepEqual([(await project(unseen.key)).base_branch, (await project(unseen.key)).main_branch], ['lead', 'main']);
  // Once that is said, a start that nobody sees changes nothing, and says it no more.
  const after = await start(repo.dir, { files, fakes, watched: false, until: goesOn });
  assert.match(after.said, /Finished rounds go to/);
  assert.doesNotMatch(after.said, /takes? along/);
  assert.equal((await project(unseen.key)).main_branch, 'main');
  assert.equal(host.git('rev-parse', 'main'), pushed);
});

test('with rounds off, a start says what the first one would take along, since the page that can switch them on does not know', { timeout: 120_000 }, async (t) => {
  const host = await fakeGitHub();
  t.after(() => host.close());
  const files = await home();
  fs.appendFileSync(files.env, `KANBAN_GITHUB_URL=${host.url}\nKANBAN_GITHUB_TOKEN=${TOKEN}\n`);
  const repo = repoWith(NODE);
  repo.git('branch', '-M', 'main');
  repo.git('remote', 'add', 'origin', host.origin);
  repo.git('push', '-q', '-f', host.dir, 'main');
  repo.commit({ 'notes.txt': 'mine\n' }, 'WIP: my own notes');
  const { key, said } = await start(repo.dir, { files, fakes: withClis({ claude: {}, codex: {} }), args: ['--rounds', 'off'], watched: false, until: (calls, all) => all.some((l) => /has started/.test(l)) });
  assert.match(said, /Finished rounds stay on lead: .*--rounds on\. The first one would then take along 1 commit that 127\.0\.0\.1:\d+ doesn't have yet \("WIP: my own notes"\)\./);
  const made = await boardOf(files)(`/api/projects/${key}`);
  assert.deepEqual([made.merge_rounds, made.base_branch, made.main_branch], [false, 'lead', 'main']);
});

test('with everything pushed, a start that nobody sees brings rounds to the host as any other', { timeout: 120_000 }, async (t) => {
  const host = await fakeGitHub();
  t.after(() => host.close());
  const files = await home();
  fs.appendFileSync(files.env, `KANBAN_GITHUB_URL=${host.url}\nKANBAN_GITHUB_TOKEN=${TOKEN}\n`);
  const fakes = withClis({ claude: {}, codex: {} });
  const repo = repoWith(NODE);
  repo.git('branch', '-M', 'main');
  repo.git('remote', 'add', 'origin', host.origin);
  repo.git('push', '-q', '-f', host.dir, 'main');
  repo.git('update-ref', 'refs/remotes/origin/main', 'main');
  const { key, said } = await start(repo.dir, { files, fakes, watched: false, until: (calls, all) => all.some((l) => /has started/.test(l)) });
  assert.match(said, /Finished rounds go to 127\.0\.0\.1:\d+\/acme\/app/);
  assert.doesNotMatch(said, /takes? along/);
  assert.equal((await boardOf(files)(`/api/projects/${key}`)).main_branch, 'main');
});

test('a team that was changed on the board stays when the same command is given again, until somebody names the agents', { timeout: 120_000 }, async () => {
  const files = await home();
  const fakes = withClis({ claude: {}, codex: {} });
  const repo = repoWith(NODE);
  const { key } = await start(repo.dir, { files, fakes });
  const saved = Object.fromEntries(fs.readFileSync(files.env, 'utf8').split('\n').filter(Boolean).map((l) => l.split('=')));
  const changed = [{ agent: 'claude', roles: ['plan', 'review'] }, { agent: 'second', cli: 'claude', model: 'haiku' }];
  const res = await fetch(`http://localhost:${saved.KANBAN_PORT}/api/projects/${key}/loop`, { method: 'PATCH', headers: { authorization: `Bearer ${saved.KANBAN_API_KEY}`, 'content-type': 'application/json' }, body: JSON.stringify({ participants: changed }) });
  assert.equal(res.status, 200, await res.clone().text());
  // Without the final reviewers, which nobody names.
  const team = async () => (await boardOf(files)(`/api/projects/${key}/loop`)).participants.filter((p) => p.roles.join() !== 'final').map((p) => [p.agent, p.cli, p.model, p.roles.join('+')]);

  const again = await start(repo.dir, { files, fakes, until: (calls, lines) => lines.some((l) => /goes on\. Watch it/.test(l)) });
  assert.match(again.said, /Agents {3}claude=claude\(plan\+review\), second=claude:haiku, as the team was changed on the board/);
  assert.deepEqual(await team(), [['claude', 'claude', undefined, 'plan+review'], ['second', 'claude', 'haiku', 'plan+implement+review']]);

  await start(repo.dir, { files, fakes, args: ['--agents', 'claude,codex'], until: (calls, lines) => lines.some((l) => /goes on\. Watch it/.test(l)) });
  assert.deepEqual(await team(), [['claude', 'claude', undefined, 'plan+implement+review'], ['codex', 'codex', undefined, 'plan+implement+review']]);
});

test('a repo without tests gets a first check, made by one agent and accepted by another, before the lead looks for anything to build', { timeout: 120_000 }, async () => {
  const files = await home();
  const fakes = withClis({ codex: {} });
  const repo = repoWith({ 'app.txt': 'hello\n', 'package.json': JSON.stringify({ scripts: { test: 'grep -q "good bye" app.txt || node not-here.js' } }) });
  // An email account is set up on this machine, for another board so far, and kept where the person wants it.
  const mailFile = path.join(path.dirname(repo.dir), `${path.basename(repo.dir)}-mail.json`);
  saveMail(mailFile, { boards: [], to: 'ann@example.org', from: 'ann@example.com', password: 'x', host: '127.0.0.1', port: 465, at: '23:59' });
  const out = await start(repo.dir, { files, fakes, env: { ...env, KANBAN_MAIL_FILE: mailFile } });
  fs.rmSync(mailFile);
  assert.match(out.said, /Codex, with two models: what m-2-astra builds, m-2-sol checks, and the other way round/);
  assert.match(out.said, /npm test fails in a clean copy of lead[^\n]*The end of what it printed:\n(?: {4}[^\n]*\n)+ {2}If a clean copy only needs something first, .*--setup "<command>" or --test "<command>"/);
  assert.match(out.said, /\n {4}Error: Cannot find module '[^\n]*not-here\.js'\n/, 'what is wrong is in those few lines');
  assert.doesNotMatch(out.said, /\n {5,}at /);
  assert.match(out.said, /So the first thing that gets built is a check, and nothing else is accepted before it is in/);
  assert.doesNotMatch(out.said, /--email/);
  assert.equal((await boardOf(files)(`/api/projects/${out.key}/updates`)).emails[0].at, '23:59', 'its runner offers to send the daily update');
  assert.equal((await boardOf(files)(`/api/projects/${out.key}/loop`)).config.time_zone, hereZone(), 'its days are those of whoever started it');
  const kinds = [...new Set(fakes.calls().map((c) => c.kind))];
  assert.deepEqual([...kinds].sort(), ['check_brief', 'draft_brief', 'implement', 'look', 'review']);
  assert.equal(kinds.at(-1), 'look');
  const [made, judged] = ['implement', 'review'].map((kind) => fakes.calls().find((c) => c.kind === kind));
  assert.notEqual(made.model, judged.model);
  assert.match(made.prompt, /Give the project a first check/);
  const board = boardOf(files);
  assert.deepEqual((await board(`/api/projects/${out.key}`)).checks.map((c) => c.command), ['sh check.sh']);
  const [task] = [await board(`/api/tasks?project=${out.key}`)].flat().flatMap((b) => b.tasks ?? b);
  assert.match((await board(`/api/tasks/${task.key}`)).comments[0].body, /`npm test` fails:/, 'whoever makes it sees what was tried');
  // On the lead's branch. It reaches main with its round, after the final review (rounds.test.js).
  assert.equal(repo.git('show', 'lead:check.sh'), 'grep -q "hello" app.txt');
});

test('an agent that plans works in a copy, never in the folder where a person works', { timeout: 60_000 }, async () => {
  const files = await home();
  const fakes = withClis({ claude: {} });
  const repo = repoWith(NODE);
  await start(repo.dir, { files, fakes });
  for (const call of fakes.calls()) assert.ok(!call.cwd.startsWith(fs.realpathSync(repo.dir)), `${call.kind} ran in ${call.cwd}`);
  assert.deepEqual([...new Set(fakes.calls().map((c) => c.model))].sort(), ['opus', 'sonnet']);
});

test('a key that costs money needs a cap first: it is asked for, and without anybody to ask it says how to give one', { timeout: 60_000 }, async () => {
  const files = await home();
  const fakes = withClis({ claude: { pays: 'use' } });
  const repo = repoWith(NODE);
  await assert.rejects(start(repo.dir, { files, fakes }), /Claude Code is signed in with a key that costs money.*--budget-cost <dollars> --per day/);
  assert.equal(fakes.calls().length, 0);
  const asked = [];
  const out = await start(repo.dir, { files, fakes, ask: async (q) => (asked.push(q), ['', 'much', '$2.50'][asked.length - 1]) });
  assert.equal(asked.length, 3, 'until it is a number');
  assert.match(asked[0], /How much may the lead use per day, in dollars\?/);
  assert.match(out.said, /You limited it to 2\.5 dollars a day/);
  const { config } = await boardOf(files)(`/api/projects/${out.key}/loop`);
  assert.deepEqual([config.budget_cost_usd, config.budget_period], [2.5, 'day']);
  const more = asked.length;
  await start(repo.dir, { files, fakes, ask: async () => assert.fail('it has a cap now'), until: () => true });
  assert.equal(asked.length, more);
});

test('without an agent it says what is missing, and starts nothing', async () => {
  const files = await home();
  const repo = repoWith(NODE);
  let fakes = withClis({});
  await assert.rejects(start(repo.dir, { files, fakes }), /found none on this machine[\s\S]*One is enough:[\s\S]*Claude Code[\s\S]*Codex[\s\S]*Antigravity[\s\S]*run this again/);
  fakes = withClis({ claude: { signed_in: false }, codex: { signed_in: false } });
  await assert.rejects(start(repo.dir, { files, fakes }), /Claude Code and Codex are installed, but not signed in[\s\S]*Codex: run codex login/);
  fakes = withClis({ claude: { signed_in: false }, codex: {} });
  const { list } = await chooseAgents(await lookForAgents(loadAgents({ env })));
  assert.equal(list, 'codex=codex:m-2-astra,codex-2=codex:m-2-sol', 'the one that is signed in will do');
  await assert.rejects(start(repo.dir, { files, fakes, args: ['--agents', 'claude,codex'] }), /Claude Code isn't signed in: run claude and sign in/);
  assert.ok(!fs.existsSync(files.data), 'no board was made for nothing');
});

test('what is wrong with the folder is said in words, and an address that is taken is worked around', { timeout: 60_000 }, async () => {
  const plain = fs.mkdtempSync(path.join(tmp, 'plain-'));
  await assert.rejects(lookAtRepo(path.join(plain, 'nowhere')), /There is no /);
  await assert.rejects(lookAtRepo(plain), /isn't a git repo[\s\S]*Run git init there/);
  await assert.rejects(lookAtRepo(repoWith(null).dir), /has no commit yet/);
  const bare = path.join(plain, 'bare.git');
  repoWith({ 'a.txt': 'a' }).git('clone', '-q', '--bare', '.', bare);
  await assert.rejects(lookAtRepo(bare), /is a bare repo: it has no files to work with\. Make a clone of it/);
  const repo = repoWith({ 'src/a.txt': 'a' });
  repo.git('branch', '-m', 'trunk');
  assert.equal((await lookAtRepo(path.join(repo.dir, 'src'))).base, 'trunk', 'a folder inside it stands for the repo');
  await assert.rejects(lookAtRepo(repo.dir, 'gone'), /has no branch gone/);
  // As in a home folder with its settings in git: whoever gives a folder in it doesn't mean all of that.
  for (const outer of [repoWith({ '.zshrc': 'x', '.gitignore': 'code/\n' }), repoWith({ '.zshrc': 'x' }), repoWith(null)]) {
    const app = path.join(outer.dir, 'code', 'my-app');
    fs.mkdirSync(app, { recursive: true });
    fs.writeFileSync(path.join(app, 'a.js'), '1');
    await assert.rejects(lookAtRepo(app), /code\/my-app isn't a git repo of its own\. It lies inside another one, .*Run git init in .*code\/my-app and commit/);
  }

  // Not one of those that the system hands out: the next one could be a board of another test.
  const other = createServer((req, res) => res.end('{"ok":true}')).unref();
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  await new Promise((resolve, reject) => other.once('error', reject).listen(port, '127.0.0.1', resolve));
  const files = await home({ port });
  withClis({});
  const lines = [];
  const board = await ensureBoard({ url: `http://localhost:${port}`, apiKey: '', directorKey: '' }, { files, exec: noDocker, say: (l) => lines.push(l) });
  assert.notEqual(new URL(board.url).port, String(port));
  assert.match(lines[0], /is taken by something else/);
  assert.match(fs.readFileSync(files.env, 'utf8'), new RegExp(`KANBAN_PORT=${new URL(board.url).port}\\n`));
  assert.equal(await stopBoard(files), true);
  assert.equal(await stopBoard(files), false, 'only one that it started');
  // With a board of the person's own somewhere, a new one next to it would only confuse.
  const inDocker = async () => ({ stdout: 'kanban_kanban-data\n', stderr: '' });
  await assert.rejects(ensureBoard({ url: `http://localhost:${port}` }, { files: await home({ port }), exec: inDocker }), /You have a board in Docker, and something else answers at/);
  await assert.rejects(ensureBoard({ url: `http://localhost:${port}`, ours: false }, { files, exec: noDocker }), /Something else answers at .* this command didn't start it/);
  await assert.rejects(ensureBoard({ url: 'http://board.example.invalid:8080' }, { files }), /No board answers at/);
});

test('a board in Docker that is down is not replaced by an empty one', async () => {
  const files = await home();
  const url = `http://localhost:${await freePort()}`;
  await assert.rejects(ensureBoard({ url }, { files, exec: async () => ({ stdout: 'kanban_kanban-data\n', stderr: '' }) }), /You have a board in Docker, and nothing answers at/);
  assert.ok(!fs.existsSync(files.data));
});

const noDocker = async () => {
  throw Object.assign(new Error('no docker'), { code: 'ENOENT' });
};
const recordOf = (files) => {
  const dir = path.join(files.data, 'leads');
  const names = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  assert.ok(names.length < 2 && !names.some((f) => f.endsWith('.lock')), names.join(' '));
  return names.length ? JSON.parse(fs.readFileSync(path.join(dir, names[0]), 'utf8')) : null;
};
const launchd = (jobs) => ({ works: true, isOn: () => jobs.length > 0, turnOn: async (job) => jobs.push(job), turnOff: async () => false });

test('a CLI that was installed since joins the next time, and the branch that was named once stays, also when none is checked out', { timeout: 120_000 }, async () => {
  const files = await home();
  let fakes = withClis({ claude: {} });
  const repo = repoWith(NODE);
  repo.git('branch', '-m', 'develop');
  repo.git('checkout', '-q', '--detach');
  await assert.rejects(start(repo.dir, { files, fakes }), /Which branch of .* should finished work go to\?/);
  assert.equal(recordOf(files), null);
  const first = await start(repo.dir, { files, fakes, args: ['--base', 'develop'] });
  assert.match(first.said, /Claude Code, with two models/);
  assert.match(recordOf(files).chosen, /^claude=claude:\S+,claude-2=claude:\S+$/);
  assert.equal(recordOf(files).base, 'develop');

  fakes = withClis({ claude: {}, codex: {} });
  const second = await start(repo.dir, { files, fakes });
  assert.match(second.said, /Agents   Claude Code and Codex\. What one builds, another checks/);
  assert.equal(recordOf(files).chosen, 'claude,codex');
  const loop = await boardOf(files)(`/api/projects/${first.key}/loop`);
  assert.deepEqual(loop.participants.map((p) => p.agent), ['claude', 'codex', 'final-review', 'final-review-2']);

  // A third one joins those two. One that is signed out for now keeps its place.
  fakes = withClis({ claude: { signed_in: false }, codex: {}, agy: {} });
  await start(repo.dir, { files, fakes });
  assert.equal(recordOf(files).chosen, 'claude,codex,gemini');
  // Whom somebody named, they stay with.
  await start(repo.dir, { files, fakes: withClis({ claude: {}, codex: {}, agy: {} }), args: ['--agents', 'claude,codex'] });
  await start(repo.dir, { files, fakes: withClis({ claude: {}, codex: {}, agy: {} }) });
  assert.equal(recordOf(files).agents, 'claude,codex');
});

test('limits and options that are given to a lead in the background reach it, or it says that they did not', { timeout: 120_000 }, async () => {
  const files = await home();
  const fakes = withClis({ claude: {}, codex: {} });
  const dir = path.join(fs.mkdtempSync(path.join(tmp, 'odd-')), "my app's");
  fs.renameSync(repoWith(NODE).dir, dir);
  const jobs = [];
  const { key } = await start(dir, { files, fakes });
  const proxies = { PATH: process.env.PATH, HTTPS_PROXY: 'ann:secret@proxy.example:3128', HTTP_PROXY: 'http://proxy.example:3128' };
  const config = async () => (await boardOf(files)(`/api/projects/${key}/loop`)).config;
  const kept = await start(dir, { files, fakes, env: proxies, login: launchd(jobs), args: ['--keep-running', '--budget-minutes', '30', '--looks', '1'] });
  assert.equal(kept.kept, true);
  assert.deepEqual([(await config()).budget_minutes, (await config()).look_turns], [30, 1]);
  assert.match(kept.said, /You limited it to 30 minutes of work a day/);
  assert.deepEqual([jobs[0].env.HTTPS_PROXY, jobs[0].env.HTTP_PROXY], [undefined, 'http://proxy.example:3128']);
  assert.doesNotMatch(JSON.stringify(jobs), /secret/);
  assert.match(kept.said, /HTTPS_PROXY has a login in it, so that isn't written down for the background either/);
  assert.ok(kept.said.includes(`--stop '${dir.replace("'", "'\\''")}'`), kept.said);
  assert.equal(recordOf(files).pid, undefined, 'this command is not the lead');

  const more = await start(dir, { files, fakes, login: launchd(jobs), quick: [], args: ['--budget-minutes', '50'] });
  assert.deepEqual([more.already, more.undone, (await config()).budget_minutes], [true, false, 50]);
  assert.match(more.said, /starts at login and runs in the background[\s\S]*It keeps to the new limits from now on/);
  // As one that runs since before there were rounds: only its next start says where they go.
  const saved = Object.fromEntries(fs.readFileSync(files.env, 'utf8').split('\n').filter(Boolean).map((l) => l.split('=')));
  const rounds = async (main_branch) => {
    const res = await fetch(`http://localhost:${saved.KANBAN_PORT}/api/projects/${key}`, { method: 'PATCH', headers: { authorization: `Bearer ${saved.KANBAN_API_KEY}`, 'content-type': 'application/json', 'x-role': 'director' }, body: JSON.stringify({ main_branch }) });
    assert.equal(res.status, 200);
    return (await start(dir, { files, fakes, login: launchd(jobs), quick: [], args: ['--rounds', 'on'] })).said;
  };
  assert.match(await rounds(null), /Finished rounds of \S+ are brought to the main branch by the lead once it is started again: npm run lead -- --stop '/);
  assert.match(await rounds('main'), /are brought to the main branch by the lead from now on\./);
  const left = await start(dir, { files, fakes, login: launchd(jobs), quick: [], args: ['--agents', 'codex,claude', '--turn-timeout', '5'] });
  assert.equal(left.undone, true);
  assert.match(left.said, /Not done: --agents and --turn-timeout\. That needs a new start: npm run lead -- --stop '/);
});

test('a board that ends while the lead runs is started again, unless somebody stopped it', { timeout: 120_000 }, async () => {
  const files = await home();
  const fakes = withClis({ claude: {}, codex: {} });
  const board = () => JSON.parse(fs.readFileSync(path.join(files.data, 'board.json'), 'utf8'));
  const answers = () => fetch(`${board().url}/api/health`).then((r) => r.ok, () => false);
  const there = async (is) => {
    for (let i = 0; i < 200 && (await answers()) !== is; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(await answers(), is);
  };
  let end = false;
  let first;
  const stop = new AbortController();
  const running = start(repoWith(NODE).dir, { files, fakes, boardEvery: 100, signal: stop.signal, until: (calls, lines) => end || (!first && calls.some((c) => c.kind === 'look') && ((first = board().pid), false)) });
  for (let i = 0; i < 600 && !first; i++) await new Promise((r) => setTimeout(r, 50));
  process.kill(first, 'SIGKILL');
  await there(false);
  await there(true);
  assert.notEqual(board().pid, first, 'another process');
  assert.equal(await stopBoard(files), true);
  await there(false);
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(await answers(), false, 'stopped is stopped');
  assert.equal(board().stopped, true);
  end = true;
  stop.abort();
  const { said } = await running;
  assert.match(said, /The board ended, and is started again/);
});

test('stopped while its tests are tried, it leaves nothing behind and starts nothing', { timeout: 60_000 }, async () => {
  const files = await home();
  const fakes = withClis({ claude: {}, codex: {} });
  const repo = repoWith({ ...NODE, 'app.test.js': 'setTimeout(() => {}, 60_000);\n' });
  const stop = new AbortController();
  await assert.rejects(start(repo.dir, { files, fakes, signal: stop.signal, until: (calls, lines) => (lines.some((l) => /trying/.test(l)) && setTimeout(() => stop.abort(), 500), false) }), /Stopped before it began/);
  assert.equal(repo.git('worktree', 'list').split('\n').length, 1);
  assert.equal(recordOf(files), null);
  const [project] = await boardOf(files)('/api/projects');
  assert.equal((await boardOf(files)(`/api/projects/${project.key}/loop`)).status, 'idle');
  assert.equal(fakes.calls().length, 0);
});

test('a board from before the lead is left as it is, with what to do', async () => {
  // As version 1 answers: it takes a loop with a mode that it doesn't know.
  const asked = [];
  const board = createServer((req, res) => {
    asked.push(`${req.method} ${req.url}`);
    const said = { '/api/health': { ok: true, version: '1.0.0' }, '/api/auth': { mode: 'personal' }, '/api/openapi.json': { info: { version: '1.0.0' }, paths: { '/api/projects/{key}/loop': {} } } }[req.url];
    res.writeHead(said ? 200 : 404, { 'content-type': 'application/json' }).end(JSON.stringify(said ?? { error: `No route for ${req.method} ${req.url}` }));
  });
  await new Promise((r) => board.listen(0, '127.0.0.1', r));
  const { port } = board.address();
  const files = await home({ port });
  const fakes = withClis({ claude: {}, codex: {} });
  const repo = repoWith({ 'app.txt': 'x\n' });
  try {
    await assert.rejects(start(repo.dir, { files, fakes }), (err) => err instanceof Stop && /runs an older AI Kanban \(1\.0\.0\), which doesn't know the lead\. Nothing was started\. Update the board first/.test(err.message));
    const { runAgents, parseBridgeArgs } = await import('../scripts/loop-bridge.js');
    await assert.rejects(runAgents({ ...parseBridgeArgs(['APP', '--agents', 'claude,codex', '--lead', '--no-runner'], {}), url: `http://localhost:${port}` }, { log: () => {} }), /doesn't know the lead/);
    assert.deepEqual(asked.filter((a) => !a.startsWith('GET')), [], 'nothing was changed on it');
    assert.equal(fakes.calls().length, 0);
  } finally {
    board.closeAllConnections();
    board.close();
  }
});

test('a board that hangs keeps neither --status nor --stop waiting', async () => {
  const frozen = createServer(() => {});
  await new Promise((r) => frozen.listen(0, '127.0.0.1', r));
  const files = await home();
  const url = `http://localhost:${frozen.address().port}`;
  fs.mkdirSync(path.join(files.data, 'leads'), { recursive: true });
  // Written by something that has this process's number now, but started long before.
  fs.writeFileSync(path.join(files.data, 'leads', 'a.json'), JSON.stringify({ url, key: 'APP', repo: tmp, chosen: 'a,b', pid: process.ppid, started: 1 }));
  const lines = [];
  const common = { files, env, say: (l) => lines.push(l), login: launchd([]), timeout: 200 };
  const began = Date.now();
  assert.equal(await leadStatus(common), 1);
  assert.equal(await stopLead({ key: 'APP' }, common), 0);
  assert.ok(Date.now() - began < 3000);
  assert.match(lines[0], /APP  not running\n[\s\S]*The board at .* doesn't answer/);
  assert.match(lines[1], /The lead of APP was not running\..* The board couldn't be told \(it doesn't answer\), so it doesn't know yet/);
  frozen.closeAllConnections();
  frozen.close();
});

test('--status gives every time as the clock on this machine shows it', async () => {
  const lead = { status: 'running', now: 'Resting until 2026-12-24 23:28 UTC. codex until about 2026-12-25 01:05 UTC.', out_of_usage: [{ agent: 'codex', why: 'usage', until: '2026-12-25T01:05:00.000Z' }] };
  const board = createServer((req, res) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(lead)));
  await new Promise((r) => board.listen(0, '127.0.0.1', r));
  const files = await home();
  fs.mkdirSync(path.join(files.data, 'leads'), { recursive: true });
  const lasting = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); // stands in for the lead
  fs.writeFileSync(path.join(files.data, 'leads', 'a.json'), JSON.stringify({ url: `http://localhost:${board.address().port}`, key: 'APP', repo: tmp, chosen: 'a,b', since: '2026-12-24T16:51:00.000Z', ...newProcess(lasting.pid) }));
  const lines = [];
  await leadStatus({ files, env, say: (l) => lines.push(l), login: launchd([]) });
  lasting.kill();
  board.closeAllConnections();
  board.close();
  const local = (at) => new Date(at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  assert.ok(lines[0].includes(`Resting until ${local('2026-12-24T23:28Z')}. codex until about ${local('2026-12-25T01:05Z')}.`), lines[0]);
  assert.ok(lines[0].includes(`running since ${local('2026-12-24T16:51Z')}`), lines[0]);
  assert.doesNotMatch(lines[0], /UTC/);
});

test('the options are read strictly, and a path is meant from where the person is', () => {
  const at = parseLeadArgs(['../app', '--key', 'web', '--budget-cost', '5', '--per', 'week'], { INIT_CWD: '/home/ann/kanban' });
  assert.deepEqual([at.folder, at.key, at.bridge], ['/home/ann/app', 'WEB', ['--budget-cost', '5', '--per', 'week']]);
  assert.throws(() => parseLeadArgs(['app', '--budget', '5']), /Unknown option: --budget/);
  assert.throws(() => parseLeadArgs(['app', '--key', '--per']), /--key needs a value/);
  assert.throws(() => parseLeadArgs(['my', 'app']), /One repo at a time/);
});

test('a project key is short, readable and free', () => {
  const of = (name, taken) => projectKey(name, taken);
  assert.deepEqual([of('my-app'), of('customer-portal-backend'), of('internationalization'), of('2048'), of('a'), of('Über.App')], ['MYAPP', 'CPB', 'INTERNATIO', 'PR', 'PA', 'UBERAPP']);
  assert.deepEqual([of('my-app', ['MYAPP']), of('my-app', ['myapp', 'MYAPP2']), of('internationalization', ['INTERNATIO'])], ['MYAPP2', 'MYAPP3', 'INTERNATI2']);
  for (const name of ['x', '---', '9lives', 'ü', 'a b c d e f g h i j k l m']) assert.match(of(name), /^[A-Z][A-Z0-9]{1,9}$/, name);
});

test('the usual ways to run tests are found, and only where there are tests', async () => {
  const find = async (files) => (await findChecks({ files: Object.keys(files), read: async (f) => files[f] ?? null })).map((c) => [c.command, c.setup ?? '']);
  const pkg = (more) => JSON.stringify({ scripts: { test: 'vitest run' }, devDependencies: { vitest: '1' }, ...more });
  const cases = [
    [{ 'package.json': pkg(), 'package-lock.json': '' }, [['npm test', 'npm ci']]],
    [{ 'package.json': pkg(), 'pnpm-lock.yaml': '' }, [['pnpm test', 'pnpm install --frozen-lockfile']]],
    [{ 'package.json': pkg({ devDependencies: {} }) }, [['npm test', '']]],
    [{ 'package.json': pkg({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }) }, []],
    [{ 'package.json': 'not json' }, []],
    ...["echo 'no tests yet'", 'exit 0', 'true # vitest run', 'eslint . && tsc --noEmit', 'npm run lint', 'CI=1 npx prettier --check .', 'npm run build'].map((test) => [{ 'package.json': pkg({ scripts: { test }, devDependencies: {} }) }, []]),
    ...['tsc && node --test', 'npm run lint && npm run test:unit', 'NODE_ENV=test mocha', 'echo go; ./run-tests.sh'].map((test) => [{ 'package.json': pkg({ scripts: { test }, devDependencies: {} }) }, [['npm test', '']]]),
    [{ 'go.mod': '', 'a_test.go': '' }, [['go test ./...', '']]],
    [{ 'go.mod': '', 'a.go': '' }, []],
    [{ 'Cargo.toml': '', 'src/lib.rs': 'mod t { #[test] fn a() {} }' }, [['cargo test', '']]],
    [{ 'Cargo.toml': '', 'src/lib.rs': 'fn a() {}' }, []],
    [{ 'uv.lock': '', 'tests/test_a.py': '' }, [['uv run python -m pytest', 'uv sync --all-extras --all-groups']]],
    [{ 'requirements.txt': '', 'test_a.py': '' }, [['.venv/bin/python -m pytest', 'python3 -m venv .venv && .venv/bin/pip install -q -r requirements.txt pytest']]],
    [{ 'manage.py': '', 'shop/tests.py': '' }, [['python3 manage.py test', '']]],
    [{ 'main.py': '' }, []],
    [{ 'pom.xml': '', 'src/test/java/ATest.java': '' }, [['mvn -B test', '']]],
    [{ Makefile: 'build:\n\tcc a.c\ntest: build\n\t./a.out\n' }, [['make test', '']]],
    [{ Makefile: 'test := x\n' }, []],
    [{ 'README.md': '' }, []],
  ];
  for (const [files, want] of cases) assert.deepEqual(await find(files), want, Object.keys(files).join(' '));
  assert.ok(ranNothing('ℹ tests 0\nℹ pass 0') && ranNothing('?   	x	[no test files]') && ranNothing('Ran 0 tests in 0.000s'));
  for (const said of ['\n  0 passing (1ms)\n', 'No test files found, exiting with code 0', 'No tests found, exiting with code 0', 'No tests executed!', '0 examples, 0 failures', "\t Executed 0 tests, with 0 failures (0 unexpected) in 0.000 (0.001) seconds", 'running 0 tests\n\ntest result: ok. 0 passed\n\nrunning 0 tests\n', 'No test is available in a.dll.']) {
    assert.ok(ranNothing(said), said);
  }
  for (const said of ['  12 passing (1s)\n  1 pending', 'running 3 tests\n\nrunning 0 tests\n', 'Executed 0 tests, with 0 failures\nTest run with 5 tests passed', '10 examples, 0 failures', 'Executed 10 tests, with 0 failures']) {
    assert.ok(!ranNothing(said), said);
  }
  assert.ok(!ranNothing('ok  	x/a	0.2s\n?   	x	[no test files]') && !ranNothing('ℹ tests 10\n'));
});

test('two models of one CLI are of two kinds, and can be named by hand', async () => {
  const agents = loadAgents({ env });
  const from = (stdout) => async () => ({ stdout, stderr: '' });
  assert.deepEqual(await twoModels(agents.gemini, from('Fetching…\ngem-4-neon-high\tNeon (High)\ngem-4-neon-low\tNeon (Low)\ngem-4-carbon-high\tCarbon\n')), ['gem-4-neon-high', 'gem-4-carbon-high']);
  assert.deepEqual(await twoModels(agents.codex, from('{"models":[{"slug":"a-2-x"},{"slug":"a-2-y","visibility":"hide"},{"slug":"a-1-x"}]}')), ['a-2-x', 'a-1-x'], 'an older one, when there is nothing else');
  assert.deepEqual(await twoModels(agents.codex, from('not json')), []);
  assert.deepEqual(parseAgentList('ann=claude:opus, bob=opencode:ollama/qwen3:8b, codex:m-1', agents).map((a) => [a.agent, a.kind, a.model]), [['ann', 'claude', 'opus'], ['bob', 'opencode', 'ollama/qwen3:8b'], ['codex', 'codex', 'm-1']]);
});
