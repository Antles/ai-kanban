#!/usr/bin/env node
// Starts the project lead on a repo, with one command:
//
//   npm run lead -- ~/code/my-app
//
// It starts a board if none is running, makes the project, finds the agent CLIs that are signed in and the repo's own tests, says what
// is going to happen, and goes. Run it again on the same repo and it goes on where it was. It asks nothing, except for a cap when an
// agent pays for each use. docs/design/lead.md, section 8.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadAgents, parseAgentList, twoModels } from './agents.js';
import { boardFetch, rest } from './board-fetch.js';
import { findChecks, ranNothing } from './find-checks.js';
import { execChild, parseBridgeArgs, participantsOf, runAgents, uncapped } from './loop-bridge.js';
import { killRunning } from './loop-worker.js';
import { loadRepos } from './repos.js';
import { git, parseRunnerArgs, readEnvFile, runCommand, runnerClient, withCheckout } from './runner.js';

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOCAL = ['localhost', '127.0.0.1', '[::1]'];
const cut = (text, n) => (text.length > n ? `${text.slice(0, n).replace(/\s+\S*$/, '')}…` : text);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const and = (list) => (list.length > 1 ? `${list.slice(0, -1).join(', ')} and ${list.at(-1)}` : (list[0] ?? ''));
// A path as the person would type it.
const short = (dir) => (dir.startsWith(`${os.homedir()}/`) ? `~${dir.slice(os.homedir().length)}` : dir);

// Something the person has to do first. Shown without a stack.
export class Stop extends Error {}

// ------------------------------------------------------------------ what was asked

// Options that go to the bridge as they are.
const WITH_VALUE = ['--budget-minutes', '--budget-tokens', '--budget-cost', '--per', '--looks', '--agents-file', '--turn-timeout', '--retry-minutes', '--wait', '--poll'];

export function parseLeadArgs(argv = process.argv.slice(2), env = process.env) {
  const opts = { folder: '', key: '', agents: '', base: '', test: '', setup: '', url: '', stopBoard: false, help: false, bridge: [] };
  const own = { '--key': 'key', '--agents': 'agents', '--base': 'base', '--test': 'test', '--setup': 'setup', '--url': 'url' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const given = argv[++i];
      if (!given || given.startsWith('--')) throw new Stop(`${arg} needs a value (npm run lead -- --help)`);
      return given;
    };
    if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg === '--stop-board') opts.stopBoard = true;
    else if (own[arg]) opts[own[arg]] = value();
    else if (WITH_VALUE.includes(arg)) opts.bridge.push(arg, value());
    else if (arg.startsWith('-')) throw new Stop(`Unknown option: ${arg} (npm run lead -- --help)`);
    else if (opts.folder) throw new Stop(`One repo at a time: ${opts.folder} or ${arg}? Quote a path that has spaces in it.`);
    else opts.folder = arg;
  }
  // npm runs this in its own folder. A relative path is meant from where the person is.
  if (opts.folder) opts.folder = path.resolve(env.INIT_CWD || process.cwd(), opts.folder.replace(/^~(?=$|\/)/, os.homedir()));
  opts.key = opts.key.toUpperCase();
  return opts;
}

// ------------------------------------------------------------------ the repo

// {dir, name, base, uncommitted} of the repo that has this folder.
export async function lookAtRepo(folder, wanted = '') {
  if (!fs.existsSync(folder)) throw new Stop(`There is no ${folder}.`);
  if (!fs.statSync(folder).isDirectory()) throw new Stop(`${folder} is a file. Give the folder of the repo.`);
  const ask = async (...args) => {
    const out = await git(folder, args, { allowFail: true });
    return out.ok ? out.stdout.trim() : '';
  };
  const top = await ask('rev-parse', '--show-toplevel');
  if (!top) throw new Stop(`${folder} isn't a git repo. The lead builds each change on a branch of its own, so it needs one. Run git init there, commit what belongs in it, and try again.`);
  const dir = fs.realpathSync(top);
  if (!(await ask('rev-parse', '--verify', '--quiet', 'HEAD^{commit}'))) throw new Stop(`${dir} has no commit yet. Commit what belongs in it, and try again.`);
  const isBranch = async (name) => Boolean(name && (await ask('rev-parse', '--verify', '--quiet', `refs/heads/${name}^{commit}`)));
  let base = wanted;
  if (wanted && !(await isBranch(wanted))) throw new Stop(`${dir} has no branch ${wanted}.`);
  // The branch that the git host calls the main one, then the usual names, then the one that is checked out.
  if (!base) {
    const tries = [(await ask('symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD')).replace(/^origin\//, ''), 'main', 'master', await ask('symbolic-ref', '--quiet', '--short', 'HEAD')];
    for (const name of tries) if (!base && (await isBranch(name))) base = name;
  }
  if (!base) throw new Stop(`Which branch of ${dir} should finished work go to? Say so with --base <branch>.`);
  const uncommitted = (await ask('status', '--porcelain')).split('\n').filter(Boolean).length;
  return { dir, name: path.basename(dir), base, uncommitted };
}

// "my-app" → MYAPP, "customer-portal-backend" → CPB, and with a number when that is taken.
export function projectKey(name, taken = []) {
  const words = name.normalize('NFKD').replace(/[^\x20-\x7e]/g, '').split(/[^a-zA-Z0-9]+/).filter(Boolean);
  const whole = words.join('');
  const initials = words.map((w) => w[0]).join('');
  let key = (whole.length <= 10 ? whole : initials.length > 1 && initials.length <= 10 ? initials : whole.slice(0, 10)).toUpperCase().replace(/^[^A-Z]+/, '');
  if (key.length < 2) key = `P${key}`.padEnd(2, 'R').slice(0, 10);
  const free = (k) => !taken.some((t) => same(t, k));
  if (free(key)) return key;
  for (let n = 2; ; n++) if (free(`${key.slice(0, 10 - String(n).length)}${n}`)) return `${key.slice(0, 10 - String(n).length)}${n}`;
}

// ------------------------------------------------------------------ the agents

// What there is of the known CLIs on this machine: [{name, spec, state: "ready" | "missing" | "signed_out"}]. Runs only commands that
// ask about the login, which cost no usage.
export async function lookForAgents(agents, exec = execChild) {
  const each = Object.entries(agents).map(async ([name, spec]) => {
    const { ask = ['--version'], says } = spec.signed_out ?? {};
    const said = await exec(spec.bin, ask, { env: spec.env, timeout: 30_000 }).then((r) => `${r.stdout}\n${r.stderr}`, (err) => (err.code === 'ENOENT' ? null : String(err.message)));
    return { name, spec, state: said === null ? 'missing' : says && new RegExp(says, 'i').test(said) ? 'signed_out' : 'ready' };
  });
  return Promise.all(each);
}

// Who works on it: {list, words}. list is what --agents takes. All that are there, since each has usage of its own; with one CLI, two of
// its models. A CLI that can't be held to what a turn may touch gets no turns that look for evidence, so it only joins when it's named.
export async function chooseAgents(found, exec = execChild) {
  const ready = found.filter((f) => f.state === 'ready' && f.spec.limits).filter((f, i, all) => all.findIndex((o) => o.spec.bin === f.spec.bin) === i);
  if (ready.length > 1) return { list: ready.map((f) => f.name).join(','), words: `${and(ready.map((f) => f.spec.label))}. What one builds, another checks` };
  if (ready.length === 1) {
    const [{ name, spec }] = ready;
    const models = await twoModels(spec, (bin, args) => exec(bin, args, { env: spec.env, timeout: 30_000 }));
    const seat = (as, model) => `${as}=${name}${model ? `:${model}` : ''}`;
    return {
      list: `${seat(spec.agent, models[0])},${seat(`${spec.agent}-2`, models[1])}`,
      words: models.length > 1 ? `${spec.label}, with two models: what ${models[0]} builds, ${models[1]} checks, and the other way round` : `${spec.label}, twice: what one session builds, another one checks`,
      alone: true,
    };
  }
  throw new Stop(nobody(found));
}

// The agents of a list, once it's sure that all of them can work.
function seats(list, known, found) {
  let specs;
  try {
    specs = parseAgentList(list, known);
  } catch (err) {
    throw new Stop(err.message);
  }
  if (specs.length < 2) {
    const [{ agent, kind }] = [...specs, { agent: 'claude', kind: 'claude' }];
    throw new Stop(`The lead needs two agents, because one checks what the other does. Two models of one CLI will do: --agents ${agent}=${kind}:<model>,${agent}-2=${kind}:<another model>`);
  }
  for (const spec of specs) {
    const { state } = found.find((f) => f.name === spec.kind) ?? {};
    if (state === 'missing') throw new Stop(`${spec.label} isn't installed (${spec.bin}), or isn't on the PATH.`);
    if (state === 'signed_out') throw new Stop(`${spec.label} isn't signed in: ${spec.signed_out.fix}.`);
  }
  return specs;
}

function nobody(found) {
  const usual = found.filter((f) => f.spec.limits);
  const out = usual.filter((f) => f.state === 'signed_out');
  const other = found.filter((f) => f.state === 'ready' && !f.spec.limits);
  return [
    out.length ? `${and(out.map((f) => f.spec.label))} ${out.length > 1 ? 'are' : 'is'} installed, but not signed in.` : 'The lead needs an AI agent that runs in a terminal, and found none on this machine.',
    ...out.map((f) => `  ${f.spec.label}: ${f.spec.signed_out.fix ?? 'sign in'}`),
    ...(out.length ? [] : ['Install one of these and sign in. One is enough:', '  Claude Code   https://claude.com/claude-code', '  Codex         https://developers.openai.com/codex/cli', '  Antigravity   https://antigravity.google']),
    ...(other.length ? [`${and(other.map((f) => f.spec.label))} ${other.length > 1 ? 'are' : 'is'} here, and can build, but not do research on its own. Name two agents with --agents to use ${other.length > 1 ? 'them' : 'it'} anyway.`] : []),
    'Then run this again.',
  ].join('\n');
}

// ------------------------------------------------------------------ the board

const FILES = { env: path.join(HERE, '.env'), data: path.join(HERE, 'data') };

// Adds a line to .env, where the runner and Docker find it too. With a secret in it, only this user may read it.
function remember(file, name, value) {
  const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  fs.writeFileSync(file, `${before}${before && !before.endsWith('\n') ? '\n' : ''}${name}=${value}\n`, { mode: 0o600 });
  if (name.endsWith('_KEY')) fs.chmodSync(file, 0o600);
}

// What answers there: "board", "other", or null for nothing.
async function answers(url) {
  try {
    const res = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(3000) });
    const said = await res.json().catch(() => ({}));
    return said.ok === true && typeof said.version === 'string' ? 'board' : 'other';
  } catch (err) {
    return err.cause?.code === 'ECONNREFUSED' || err.name === 'TimeoutError' || err.cause?.code === 'ENOTFOUND' ? null : 'other';
  }
}

// Makes sure that a board is up: {url, apiKey, directorKey, started?, newKey?}. One that it starts goes on without this program.
export async function ensureBoard({ url, apiKey, directorKey, runnerKey, fixed }, { say = () => {}, exec = execChild, files = FILES, server = path.join(HERE, 'src', 'index.js') } = {}) {
  let there = await answers(url);
  if (there === 'board') return { url, apiKey, directorKey };
  const at = new URL(url);
  if (!LOCAL.includes(at.hostname) || at.protocol !== 'http:') throw new Stop(`No board answers at ${url}. Start it there, or leave out the address to have one on this machine.`);
  const db = path.join(files.data, 'kanban.db');
  if (!there && !fs.existsSync(db)) {
    // Its board is in Docker, which isn't up. A second, empty one in its place would only confuse.
    const volumes = await exec('docker', ['volume', 'ls', '-q', '--filter', 'label=com.docker.compose.volume=kanban-data'], { timeout: 10_000 }).then((r) => r.stdout.trim(), () => '');
    if (volumes) throw new Stop(`You have a board in Docker, and nothing answers at ${url}. If it isn't running, start it with docker compose up -d in ${short(HERE)}. If it has another address, add --url <address>. Then run this again.`);
  }
  let port = Number(at.port) || 80;
  while (there) {
    if (fixed || port >= 65_000) throw new Stop(`Something else answers at ${url}, and it isn't an AI Kanban board.`);
    port += 1;
    there = await answers(`http://localhost:${port}`);
    if (there === 'board') break;
  }
  if (port !== (Number(at.port) || 80)) {
    url = `http://localhost:${port}`;
    remember(files.env, 'KANBAN_PORT', port);
    say(`Port ${at.port} is taken by something else, so the board is on ${port} (KANBAN_PORT in .env).`);
    if (there === 'board') return { url, apiKey, directorKey };
  }
  // A new board gets a key. Agents may then start servers of their own when they try the product: nothing that they run can change the
  // board. A board that is in use already stays as it is, since adding a key would lock out what is connected to it.
  let newKey = null;
  if (!apiKey && !fs.existsSync(db)) {
    apiKey = newKey = randomBytes(24).toString('base64url');
    remember(files.env, 'KANBAN_API_KEY', apiKey);
  }
  fs.mkdirSync(files.data, { recursive: true });
  const log = path.join(files.data, 'board.log');
  const out = fs.openSync(log, 'a');
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', server], {
    cwd: path.dirname(files.data),
    detached: true,
    stdio: ['ignore', out, out],
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DB_PATH: db, API_KEY: apiKey, DIRECTOR_KEY: directorKey ?? '', RUNNER_KEY: runnerKey ?? '' },
  });
  fs.closeSync(out);
  let ended = false;
  child.on('exit', () => (ended = true));
  child.on('error', () => (ended = true));
  child.unref();
  for (let i = 0; i < 150; i++) {
    if ((await answers(url)) === 'board') {
      fs.writeFileSync(path.join(files.data, 'board.pid'), `${child.pid}\n`);
      return { url, apiKey, directorKey, started: child.pid, newKey };
    }
    if (ended) break;
    await sleep(200);
  }
  throw new Stop(`The board didn't start. The end of ${log}:\n${fs.readFileSync(log, 'utf8').trim().split('\n').slice(-12).join('\n')}`);
}

const commandOf = (pid) => execChild('ps', ['-o', 'command=', '-p', String(pid)]).then((r) => r.stdout.trim(), () => '');

// Stops the board that this program started, and no other.
export async function stopBoard(files = FILES) {
  const file = path.join(files.data, 'board.pid');
  const pid = fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0;
  if (!pid || !(await commandOf(pid)).includes(path.join('src', 'index.js'))) return false;
  process.kill(pid, 'SIGTERM');
  fs.rmSync(file, { force: true });
  return true;
}

// ------------------------------------------------------------------ the project

function boardAs(board, name = 'lead-setup') {
  return async (method, at, body) => {
    const res = await boardFetch(`${board.url}${at}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Agent': name, 'X-Role': 'director', ...(board.apiKey && { Authorization: `Bearer ${board.apiKey}` }), ...(board.directorKey && { 'X-Director-Key': board.directorKey }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status });
    return data;
  };
}

const list = (body, name) => (Array.isArray(body) ? body : (body?.[name] ?? []));
const real = (dir) => {
  try {
    return fs.realpathSync(dir);
  } catch {
    return null;
  }
};

// The project of this repo, made if it isn't there yet: {project, isNew}. When the board can't see the folder (it runs in Docker, say), the
// runner on this machine reads the code for it, and finds the folder in repos.json.
export async function ensureProject(api, repo, { key: wanted, reposFile }) {
  const projects = list(await api('GET', '/api/projects'), 'projects');
  const here = await loadRepos({ file: fs.existsSync(reposFile) ? reposFile : '' });
  const isHere = (p) => (p.repo_source === 'runner' ? here[p.key] === repo.dir : p.repo_path && real(p.repo_path) === repo.dir);
  const known = wanted ? projects.find((p) => p.key === wanted) : projects.find(isHere);
  if (known && isHere(known)) return { project: known, isNew: false };
  if (known && (known.repo_path || here[known.key])) throw new Stop(`${known.key} is another repo on this board (${known.repo_path ?? here[known.key]}). Leave out --key, or choose another one.`);
  const key = wanted || projectKey(repo.name, [...projects.map((p) => p.key), ...Object.keys(here)]);
  const put = (where) =>
    known
      ? api('PATCH', `/api/projects/${key}`, { ...where, base_branch: repo.base })
      : api('POST', '/api/projects', { key, name: repo.name, hands_off: true, merge_queue: true, base_branch: repo.base, ...where });
  const seen = await put({ repo_path: repo.dir }).catch((err) => {
    if (err.status !== 400) throw err;
    return null;
  });
  if (seen) return { project: seen, isNew: true };
  const listed = fs.existsSync(reposFile) ? JSON.parse(fs.readFileSync(reposFile, 'utf8')) : {};
  fs.writeFileSync(reposFile, `${JSON.stringify({ ...listed, [key]: repo.dir }, null, 2)}\n`);
  return { project: await put({ repo_source: 'runner' }), isNew: true };
}

// ------------------------------------------------------------------ the tests

const lastLines = (text, n) => text.trimEnd().split('\n').slice(-n).join('\n');

// Tries the repo's own tests the way the runner will: on a clean checkout of the last commit. {passed: [{name, command, setup?}],
// failed: [{command, why, output}]}
export async function tryTests(repo, { test = '', setup = '', workDir, timeoutMs, say = () => {}, signal }) {
  const files = (await git(repo.dir, ['ls-tree', '-r', '-z', '--name-only', repo.base])).stdout.split('\0').filter(Boolean);
  const read = async (file) => {
    const out = await git(repo.dir, ['show', `${repo.base}:${file}`], { allowFail: true });
    return out.ok ? out.stdout : null;
  };
  const found = test ? [{ name: 'tests', command: test, ...(setup && { setup }) }] : (await findChecks({ files, read })).map((c) => (setup ? { ...c, setup } : c));
  const passed = [];
  const failed = [];
  for (const check of found) {
    say(`trying ${check.setup ? `${check.setup} && ` : ''}${check.command} on a clean copy`);
    await withCheckout(repo.dir, `refs/heads/${repo.base}`, workDir, 'try', async (dir) => {
      const step = async (command) => runCommand(command, dir, { timeoutMs, signal });
      const ready = check.setup ? await step(check.setup) : { passed: true };
      const ran = ready.passed ? await step(check.command) : ready;
      const nothing = ran.passed && ranNothing(ran.output_tail);
      if (ran.passed && !nothing) passed.push({ ...check, seconds: Math.round(ran.duration_ms / 1000) });
      else failed.push({ command: ready.passed ? check.command : check.setup, why: nothing ? 'passes, but runs no test' : ran.timed_out ? 'takes too long' : 'fails', output: lastLines(ran.output_tail, 40) });
    });
  }
  return { passed, failed };
}

// ------------------------------------------------------------------ all of it

// What the lead may do here, and where its work goes. Said before anything runs.
export function introduction({ repo, agents, project, waits }) {
  const pulls = project?.pull_requests;
  return `What it does on this machine
  - Its agents run commands and change files as you, without asking. Use a machine or an account where that's fine.
  - Each change gets a folder of its own (.kanban/ in the repo, which git ignores). Your files, and what you haven't committed${repo.uncommitted ? ` (${repo.uncommitted} ${repo.uncommitted === 1 ? 'change' : 'changes'} now)` : ''}, stay as they are. Finished work that touches the same file waits until you commit.
  - ${pulls ? `Finished work goes to ${pulls === 'gitlab' ? 'GitLab as a merge request' : 'GitHub as a pull request'}, as the project's settings say.` : `Finished work is merged into ${repo.base} here, once the tests pass and a second agent has accepted it. Nothing is pushed or released.`}
  - It uses whatever AI usage it can get, and rests when that is used up. ${waits ?? 'To limit it, add for example --budget-minutes 240 --per day.'}
  - It looks things up on the web, without showing your code to the turns that do. If your code is public, you can allow that in Project settings.${
    agents.alone ? '\n  - A second AI company would catch more than two models of one do. Install and sign in to another CLI, and run this again.' : ''
  }`;
}

const capOf = { cost_usd: ['budget_cost_usd', 'dollars'], tokens: ['budget_tokens', 'tokens'], minutes: ['budget_minutes', 'minutes of work'] };

// The one question: how much an agent that costs money each time may use.
async function askForCap(open, ask) {
  const { spec, caps, pays } = open[0];
  const [field, unit] = capOf[['cost_usd', 'tokens', 'minutes'].find((c) => caps.includes(c))];
  const flag = `--${field.replace('_usd', '').replaceAll('_', '-')} <${unit}> --per day`;
  const why = pays === 'use' ? `${spec.label} is signed in with a key that costs money each time it is used, and a lead never finishes.` : `Nobody can tell whether ${spec.label} costs money each time it is used, and a lead never finishes.`;
  if (!ask) throw new Stop(`${why} Say how much it may use: ${flag}`);
  for (;;) {
    const amount = Number((await ask(`${why}\nHow much may the lead use per day, in ${unit}? `)).replace(/[$,\s]/g, ''));
    if (amount > 0) return { [field]: amount, budget_period: 'day' };
  }
}

const readState = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
};

export async function startLead(opts, { say = console.log, ask = null, exec = execChild, files = FILES, env = process.env, agentsFile, run = runAgents, state = {}, pause = 0, signal, server } = {}) {
  const repo = await lookAtRepo(opts.folder, opts.base);
  const saved = parseRunnerArgs([], env, readEnvFile(files.env));
  const reposFile = saved.reposFile || path.join(path.dirname(files.data), 'repos.json');
  const bridge = { ...parseBridgeArgs(opts.bridge, {}), aside: true, lead: true };
  const known = loadAgents({ file: bridge.agentsFile || agentsFile, env });

  // Who is there, before anything is started: without an agent there is nothing to start.
  const found = await lookForAgents(known, exec);
  const at = { url: opts.url.replace(/\/+$/, '') || saved.url, apiKey: saved.apiKey, directorKey: saved.directorKey, runnerKey: saved.runnerKey, fixed: Boolean(opts.url || env.KANBAN_URL) };
  const leads = path.join(files.data, 'leads.json');
  const named = (list) => ({ list, words: `${and(seats(list, known, found).map((s) => `${s.agent} (${s.label}${s.model ? `, ${s.model}` : ''})`))}. What one builds, another checks` });
  let agents = opts.agents ? named(opts.agents) : await chooseAgents(found, exec);
  let specs = seats(agents.list, known, found);

  const board = await ensureBoard(at, { say, exec, files, ...(server && { server }) });
  const api = boardAs(board);
  const mode = await api('GET', '/api/auth').catch((err) => {
    throw err.status === 401 ? new Stop(`The board at ${board.url} wants its key. Put KANBAN_API_KEY=<key> in ${short(files.env)}, and run this again.`) : err;
  });
  if (mode.mode === 'team') throw new Stop(`${board.url} is a team board. There an admin makes the project and gives the agents their tokens: see docs/setup/team-server.md, then npm run loop -- KEY --agents claude,codex --lead.`);
  if (mode.director_key_required && mode.role !== 'director') throw new Stop(`The board at ${board.url} wants its Director key. Put KANBAN_DIRECTOR_KEY=<key> in ${short(files.env)}, and run this again.`);

  const { project: first, isNew } = await ensureProject(api, repo, { key: opts.key, reposFile });
  const { key } = first;
  const path_ = `/api/projects/${key}`;
  const id = `${board.url} ${key}`;
  const mine = readState(leads)[id] ?? {};
  if (mine.pid && mine.pid !== process.pid && (await commandOf(mine.pid)).includes('lead.js')) {
    say(`The lead of ${key} is running already (process ${mine.pid}). Watch it at ${board.url}/#/${key}, under Lead`);
    return { already: true, key };
  }
  const loop = await api('GET', `${path_}/loop`);
  const led = loop.config?.mode === 'lead';
  if (!led && ['running', 'paused'].includes(loop.status)) throw new Stop(`${key} has a loop with a goal that isn't finished. Stop it in the Loop view first, or let it finish.`);
  // Named once, they stay.
  if (!opts.agents && mine.agents) {
    agents = named(mine.agents);
    specs = seats(agents.list, known, found);
  }

  say(`
AI Kanban lead for ${short(repo.dir)}
  Board    ${board.url}/#/${key}${board.started ? `\n           It keeps running when you stop the lead. To stop it too: npm run lead -- --stop-board` : ''}${board.newKey ? `\n           The page asks once for the board's key: ${board.newKey}\n           (KANBAN_API_KEY in ${short(files.env)})` : ''}
  Project  ${key}${isNew ? ', new' : led ? ', goes on where it was' : ''}
  Agents   ${agents.words}
`);
  const caps = { ...loop.config, ...bridge.budgets };
  const open = await uncapped(specs, caps, (bin, args, o) => exec(bin, args, { ...o, timeout: 30_000 }));
  if (open.length) Object.assign(bridge.budgets, await askForCap(open, ask));
  const limited = Object.entries(capOf).filter(([, [field]]) => (bridge.budgets[field] ?? caps[field]) > 0).map(([, [field, unit]]) => `${bridge.budgets[field] ?? caps[field]} ${unit}`);
  say(introduction({ repo, agents, project: first, waits: limited.length ? `You limited it to ${and(limited)} a ${bridge.budgets.budget_period ?? caps.budget_period ?? 'day'}.` : undefined }));
  if (pause && !led) {
    say(`\nStarting in ${pause} seconds. Ctrl-C to stop.`);
    await sleep(pause * 1000);
  }
  say('');

  // Its tests: the check that all work has to pass.
  const project = await api('GET', path_);
  const required = project.checks.filter((c) => c.required || c.required_when_paths?.length);
  let tried = { passed: [], failed: [] };
  if (required.length && !opts.test) say(`Tests: ${and(required.map((c) => c.command))}`);
  else {
    tried = await tryTests(repo, { test: opts.test, setup: opts.setup || project.setup_command || '', workDir: saved.workDir, timeoutMs: saved.checkTimeoutMinutes * 60_000, signal, say: (line) => say(`Tests: ${line}…`) });
    for (const t of tried.passed) say(`Tests: ${t.command} passes (${t.seconds} s). All work has to pass it.`);
    for (const t of tried.failed) say(`Tests: ${t.command} ${t.why} in a clean copy of ${repo.base}, so it can't show yet whether a change is sound.`);
    if (!tried.passed.length) say(`Tests: ${tried.failed.length ? 'none that pass' : 'none found'}. So the first thing that gets built is a check, and nothing else is accepted before it is in.`);
    if (tried.passed.length) {
      const names = tried.passed.map((t) => t.name.toLowerCase());
      const setups = [...new Set(tried.passed.map((t) => t.setup).filter(Boolean))];
      await api('PATCH', path_, {
        checks: [...project.checks.filter((c) => !names.includes(c.name.toLowerCase())), ...tried.passed.map(({ name, command }) => ({ name, command, required: true }))],
        ...(setups.length && { setup_command: setups.join(' && ') }),
      });
    }
  }
  await runnerClient({ ...saved, ...board, repos: { [key]: repo.dir } }).enable(key, { hands_off: true });

  // Started here and not by the bridge, so that whoever makes the first check finds what was tried.
  if (!led || loop.status !== 'running') {
    await api('POST', `${path_}/loop/start`, { mode: 'lead', participants: participantsOf(specs), config: bridge.budgets });
    const task = list(await api('GET', `/api/tasks?project=${key}`), 'tasks').find((t) => t.external_id?.startsWith('lead:first-check') && t.status !== 'done');
    if (task && tried.failed.length) {
      const said = tried.failed.map((t) => `\`${t.command}\` ${t.why}:\n\`\`\`\n${t.output.replaceAll('```', "'''") || '(no output)'}\n\`\`\``).join('\n\n');
      await api('POST', `/api/tasks/${task.key}/comments`, { body: `Tried when the lead was started, in a clean checkout of ${repo.base}:\n\n${said}` });
    }
  }

  const save = (now) => {
    fs.mkdirSync(files.data, { recursive: true });
    fs.writeFileSync(leads, `${JSON.stringify({ ...readState(leads), [id]: { repo: repo.dir, ...(opts.agents ? { agents: opts.agents } : mine.agents && { agents: mine.agents }), ...now } }, null, 2)}\n`);
  };
  save({ pid: process.pid, since: new Date().toISOString() });
  say(`\nThe lead of ${key} ${led ? 'goes on' : 'has started'}. Watch it, or change its mind, at ${board.url}/#/${key}, under Lead.\nCtrl-C stops it after the turns that are running. The same command goes on from there.\n`);
  const watching = new AbortController();
  const brief = showBrief(api, key, say, watching.signal);
  try {
    const ended = await run({ ...bridge, project: key, url: board.url, apiKey: board.apiKey ?? '', agents: agents.list, begun: true, repos: { [key]: repo.dir } }, { state, agents: known, exec });
    return { key, ended };
  } finally {
    watching.abort();
    await brief;
    save({});
  }
}

// The brief decides what gets built, so it is shown as soon as another agent has checked it.
async function showBrief(api, key, say, signal, every = 10_000) {
  for (let last = false; !last; ) {
    last = signal.aborted; // one more look when it all ends
    const { brief } = await api('GET', `/api/projects/${key}/lead`).catch(() => ({}));
    if (brief?.settled) {
      const parts = brief.parts.filter((p) => p.text);
      say(`\nThis is what the lead works from. Change any part of it in the Lead view:\n${parts.map((p) => `  ${p.title}${p.guess ? ' (a guess)' : ''}: ${cut(p.text.replace(/\s+/g, ' '), 400)}`).join('\n')}\n`);
      return;
    }
    if (signal.aborted) continue;
    await rest(every, signal);
  }
}

function usage() {
  console.log(`AI Kanban lead: point it at a project, and it works out what would make that better, builds it, and checks whether it helped.

  npm run lead -- <folder of a git repo> [options]

It starts a board if none is running, uses the agent CLIs that are installed and signed in, and goes on until you stop it.
Run it again on the same repo and it goes on where it was.

  --agents <list>        Who works on it, e.g. claude,codex or a=claude:opus,b=claude:sonnet (default: all that are signed in)
  --budget-cost <n>, --budget-tokens <n>, --budget-minutes <n>, --per day|week
                         What it may use before it rests until the next day or week (default: whatever your plans give)
  --test <command>       How to run the repo's tests, when it can't find that out (--setup <command>: what a clean copy needs first)
  --base <branch>        Where finished work goes (default: the repo's main branch)
  --key <KEY>            The project's key on the board (default: made from the folder's name)
  --looks <n>            How often it looks for evidence before it chooses (default: 3)
  --url <url>            A board that runs somewhere else
  --stop-board           Stop the board that this command started`);
}

async function main() {
  const opts = parseLeadArgs();
  if (opts.stopBoard) {
    console.log((await stopBoard()) ? 'The board is stopped. Everything on it is kept.' : 'This command has no board running.');
    return 0;
  }
  if (opts.help || !opts.folder) {
    usage();
    return opts.help ? 0 : 1;
  }
  const state = { stopping: false };
  const stop = new AbortController();
  let working = false;
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      if (state.stopping || !working || sig === 'SIGTERM') {
        killRunning();
        stop.abort();
        process.exit(1);
      }
      state.stopping = true;
      console.log('\nStopping after the turns that are running. Ctrl-C again to stop now.');
    });
  }
  const terminal = process.stdin.isTTY && process.stdout.isTTY;
  const ask = async (question) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      return await rl.question(question);
    } finally {
      rl.close();
    }
  };
  const out = await startLead(opts, { ask: terminal ? ask : null, pause: terminal ? 5 : 0, state, signal: stop.signal, run: (...args) => ((working = true), runAgents(...args)) });
  if (out.already) return 0;
  return out.ended.every((e) => ['missing', 'refused', 'broken'].includes(e.ended)) ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(err instanceof Stop ? `\n${err.message}` : err);
      process.exit(1);
    },
  );
}
