// The one command that starts the lead on a repo (KB-108): scripts/lead.js, with pretend agent CLIs on the PATH and a board of its own.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadAgents, parseAgentList, twoModels } from '../scripts/agents.js';
import { findChecks, ranNothing } from '../scripts/find-checks.js';
import { hereZone } from '../scripts/loop-bridge.js';
import { chooseAgents, ensureBoard, lookAtRepo, lookForAgents, parseLeadArgs, projectKey, startLead, stopBoard } from '../scripts/lead.js';
import { saveMail } from '../scripts/mailer.js';
import { installFakes } from './fake-agent-cli.js';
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
  const repo = tempRepo();
  repo.git('config', 'user.name', 't');
  repo.git('config', 'user.email', 't@t');
  if (files) repo.commit(files, 'Start');
  return repo;
}
const env = {};
// Starts it, and stops it at the first look for evidence, or whenever until() says so.
async function start(folder, { files, fakes, args = [], until = (calls) => calls.some((c) => c.kind === 'look'), ...more }) {
  const lines = [];
  const state = { stopping: false };
  const poll = setInterval(() => (state.stopping ||= until(fakes.calls(), lines)), 100);
  try {
    const out = await startLead(parseLeadArgs([folder, '--wait', '1', '--poll', '1', ...args], env), { say: (line) => lines.push(line), files, env, state, ...more });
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
  assert.match(first.said, /merged into main here, once the tests pass and a second agent has accepted it\. Nothing is pushed or released/);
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

test('a repo without tests gets a first check, made by one agent and accepted by another, before the lead looks for anything to build', { timeout: 120_000 }, async () => {
  const files = await home();
  const fakes = withClis({ codex: {} });
  const repo = repoWith({ 'app.txt': 'hello\n', 'package.json': JSON.stringify({ scripts: { test: 'grep -q "good bye" app.txt' } }) });
  // An email account is set up on this machine, for another board so far.
  saveMail(path.join(files.data, 'mail.json'), { boards: [], to: 'ann@example.org', from: 'ann@example.com', password: 'x', host: '127.0.0.1', port: 465, at: '23:59' });
  const out = await start(repo.dir, { files, fakes });
  assert.match(out.said, /Codex, with two models: what m-2-astra builds, m-2-sol checks, and the other way round/);
  assert.match(out.said, /npm test fails in a clean copy of main/);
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
  assert.equal(repo.git('show', 'main:check.sh'), 'grep -q "hello" app.txt');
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
  const repo = repoWith({ 'src/a.txt': 'a' });
  repo.git('branch', '-m', 'trunk');
  assert.equal((await lookAtRepo(path.join(repo.dir, 'src'))).base, 'trunk', 'a folder inside it stands for the repo');
  await assert.rejects(lookAtRepo(repo.dir, 'gone'), /has no branch gone/);

  const other = createServer((req, res) => res.end('{"ok":true}'));
  await new Promise((r) => other.listen(0, '127.0.0.1', r));
  const { port } = other.address();
  const files = await home({ port });
  withClis({});
  const lines = [];
  const board = await ensureBoard({ url: `http://localhost:${port}`, apiKey: '', directorKey: '' }, { files, say: (l) => lines.push(l) });
  other.close();
  assert.notEqual(new URL(board.url).port, String(port));
  assert.match(lines[0], /is taken by something else/);
  assert.match(fs.readFileSync(files.env, 'utf8'), new RegExp(`KANBAN_PORT=${new URL(board.url).port}\\n`));
  assert.equal(await stopBoard(files), true);
  assert.equal(await stopBoard(files), false, 'only one that it started');
  await assert.rejects(ensureBoard({ url: 'http://board.example.invalid:8080' }, { files }), /No board answers at/);
});

test('a board in Docker that is down is not replaced by an empty one', async () => {
  const files = await home();
  const url = `http://localhost:${await freePort()}`;
  await assert.rejects(ensureBoard({ url }, { files, exec: async () => ({ stdout: 'kanban_kanban-data\n', stderr: '' }) }), /You have a board in Docker, and nothing answers at/);
  assert.ok(!fs.existsSync(files.data));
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
