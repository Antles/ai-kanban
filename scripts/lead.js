#!/usr/bin/env node
// Starts the project lead on a repo, with one command:
//
//   npm run lead -- ~/code/my-app
//
// It starts a board if none is running, makes the project, finds the agent CLIs that are signed in and the repo's own tests, says what
// is going to happen, and goes. Run it again on the same repo and it goes on where it was. It asks nothing, except for a cap when an
// agent pays for each use. docs/design/lead.md, section 8.
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { Writable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { withoutKeys } from '../src/keys.js';
import { roundsOf } from '../src/rounds.js';
import { mailOf as mailText } from '../src/update-page.js';
import { askSignIn, loadAgents, parseAgentList, twoModels } from './agents.js';
import { Login, labelOf, nodePath } from './at-login.js';
import { boardFetch, rest, tooOldForLead } from './board-fetch.js';
import { readJson, writeJson } from './files.js';
import { findChecks, ranNothing } from './find-checks.js';
import { HOSTS, hostKind, parseRemote } from './git-hosts.js';
import { changedOnBoard, inWords, isSeat, namedSeats, seatsOf, teamAtStart } from './lead-team.js';
import { assertNotKept, execChild, hereZone, parseBridgeArgs, runAgents, stopNow, uncapped, unknownOption } from './loop-bridge.js';
import { NotSetUp, addBoard, readMail, setUpMail } from './mailer.js';
import { isStill, newProcess, onStop, outliveReader, thisProcess } from './processes.js';
import { loadRepos } from './repos.js';
import { git, parseRunnerArgs, readEnvFile, runCommand, runnerClient, withCheckout } from './runner.js';
import { afterUpdate, askedToFinish } from './update-note.js';

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOCAL = ['localhost', '127.0.0.1', '[::1]'];
const cut = (text, n) => (text.length > n ? `${text.slice(0, n).replace(/\s+\S*$/, '')}…` : text);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const and = (list) => (list.length > 1 ? `${list.slice(0, -1).join(', ')} and ${list.at(-1)}` : (list[0] ?? ''));
// A path as the person would type it.
const short = (dir) => (dir.startsWith(`${os.homedir()}/`) ? `~${dir.slice(os.homedir().length)}` : dir);
// The same in a command that can be copied. In quotes the shell leaves ~ alone, and this command reads it itself.
const typed = (dir) => (/^[\w./~@%+:,=-]+$/.test(short(dir)) ? short(dir) : `'${short(dir).replaceAll("'", "'\\''")}'`);

// Something the person has to do first. Shown without a stack.
export class Stop extends Error {}

// ------------------------------------------------------------------ what was asked

// Options that go to the bridge as they are.
const WITH_VALUE = ['--budget-minutes', '--budget-tokens', '--budget-cost', '--per', '--looks', '--agents-file', '--turn-timeout', '--retry-minutes', '--wait', '--poll', '--checks'];

export function parseLeadArgs(argv = process.argv.slice(2), env = process.env) {
  const opts = { folder: '', key: '', agents: '', base: '', test: '', setup: '', url: '', stopBoard: false, help: false, keepRunning: false, stayAwake: false, background: false, status: false, stop: false, bridge: [] };
  const flags = { '-h': 'help', '--help': 'help', '--stop-board': 'stopBoard', '--keep-running': 'keepRunning', '--stay-awake': 'stayAwake', '--background': 'background', '--status': 'status', '--stop': 'stop' };
  const own = { '--key': 'key', '--agents': 'agents', '--base': 'base', '--test': 'test', '--setup': 'setup', '--url': 'url', '--rounds': 'rounds' };
  try {
    assertNotKept(env, 'npm run lead', 'scripts/lead.js', '~/code/my-app --looks 2');
  } catch (err) {
    throw new Stop(err.message);
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const given = argv[++i];
      if (!given || given.startsWith('--')) throw new Stop(`${arg} needs a value (npm run lead -- --help)`);
      return given;
    };
    if (flags[arg]) opts[flags[arg]] = true;
    else if (arg === '--email') opts.email = argv[i + 1] === 'off' ? argv[++i] : 'on';
    else if (own[arg]) opts[own[arg]] = value();
    else if (WITH_VALUE.includes(arg)) opts.bridge.push(arg, value());
    else if (arg.startsWith('-')) throw new Stop(unknownOption(arg, 'npm run lead'));
    else if (opts.folder) throw new Stop(`One repo at a time: ${opts.folder} or ${arg}? Quote a path that has spaces in it.`);
    else opts.folder = arg;
  }
  try {
    parseBridgeArgs(opts.bridge, {});
  } catch (err) {
    throw new Stop(err.message);
  }
  // npm runs this in its own folder. A relative path is meant from where the person is.
  if (opts.folder) opts.folder = path.resolve(env.INIT_CWD || process.cwd(), opts.folder.replace(/^~(?=$|\/)/, os.homedir()));
  opts.key = opts.key.toUpperCase();
  if (opts.rounds !== undefined && !['on', 'off'].includes(opts.rounds)) throw new Stop('--rounds is on or off.');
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
  if (!top && (await ask('rev-parse', '--is-bare-repository')) === 'true') throw new Stop(`${folder} is a bare repo: it has no files to work with. Make a clone of it (git clone ${typed(folder)} <new folder>), and give that folder.`);
  if (!top) throw new Stop(`${folder} isn't a git repo. The lead builds each change on a branch of its own, so it needs one. Run git init there, commit what belongs in it, and try again.`);
  const dir = fs.realpathSync(top);
  // The folder may lie inside another repo, such as a home folder with its settings in git. Without a file in there, that one isn't meant.
  const inside = await ask('rev-parse', '--show-prefix');
  const knows = async (at) => Boolean((await git(dir, ['ls-tree', '--name-only', at, '--', inside], { allowFail: true })).stdout);
  if (inside && !(await knows('HEAD')) && !(wanted && (await knows(`refs/heads/${wanted}`)))) {
    throw new Stop(`${folder} isn't a git repo of its own. It lies inside another one, ${dir}, which has none of its files. Run git init in ${folder} and commit what belongs in it, and try again. If you mean the other one, give that folder.`);
  }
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
  return Promise.all(Object.entries(agents).map(async ([name, spec]) => ({ name, spec, state: await askSignIn(spec, exec) })));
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

// The agents of a list, once it's sure that all of them can work. later: one that can't work now joins once it can.
function seats(list, known, found, later = false) {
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
  for (const spec of later ? [] : specs) {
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

// The board that this command started last on this machine, or null: {pid, started, url, stopped?}. stopped: with --stop-board.
const ownBoard = (files) => readJson(path.join(files.data, 'board.json'));

// Another start may have made a new board, with a key, since this one read the settings.
const keyIn = (files) => parseRunnerArgs([], {}, readEnvFile(files.env)).apiKey;

// Makes sure that a board is up: {url, apiKey, directorKey, started?, newKey?}. One that it starts goes on without this program. ours: of the
// board that a lead worked with here before, whether this command had started it.
export async function ensureBoard({ url, apiKey, directorKey, runnerKey, fixed, ours = null }, { say = () => {}, exec = execChild, files = FILES, server = path.join(HERE, 'src', 'index.js') } = {}) {
  let there = await answers(url);
  if (there === 'board') return { url, apiKey: apiKey || keyIn(files), directorKey };
  ours ??= ownBoard(files) ? true : null;
  const at = new URL(url);
  if (!LOCAL.includes(at.hostname) || at.protocol !== 'http:') throw new Stop(`No board answers at ${url}. Start it there, or leave out the address to have one on this machine.`);
  const db = path.join(files.data, 'kanban.db');
  const who = there ? 'Something else' : 'Nothing';
  if (ours === false) throw new Stop(`${who} answers at ${url}. Your board was there before, and this command didn't start it. If it is in Docker, it is back as soon as Docker is.`);
  if (!ours) {
    // Its board may be in Docker, which isn't up. Another one in its place, empty or from long ago, would only confuse.
    let asleep = false;
    const volumes = await exec('docker', ['volume', 'ls', '-q', '--filter', 'label=com.docker.compose.volume=kanban-data'], { timeout: 10_000 }).then((r) => r.stdout.trim(), (err) => ((asleep = err.code !== 'ENOENT'), ''));
    // Docker is on this machine and doesn't answer, so it can't say what it has. Settings that only Docker reads are a sign of a board in it.
    if (asleep && fs.existsSync(files.env) && /^(COMPOSE_|KANBAN_(BIND|REPOS|BACKUPS|CERTS|DOMAIN)=)/m.test(fs.readFileSync(files.env, 'utf8'))) {
      throw new Stop(`${who} answers at ${url}, and Docker isn't running. The settings in ${short(files.env)} say that your board is in Docker. Start Docker, and then run this again.`);
    }
    if (asleep) say("Docker isn't running, so this can't see whether you have a board in it. If you do: stop this, start Docker, and run it again.");
    if (volumes) throw new Stop(`You have a board in Docker, and ${who.toLowerCase()} answers at ${url}. If it isn't running, start it with docker compose up -d in ${short(HERE)}. If it has another address, add --url <address>.${fs.existsSync(db) ? ` To use the one in ${short(db)} instead, start that with npm start.` : ''} Then run this again.`);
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
  // Two leads that start at the same login would both start it, and both think of a key for it.
  return oneAtATime(path.join(files.data, 'board.lock'), async () => {
    if ((await answers(url)) === 'board') return { url, apiKey: apiKey || keyIn(files), directorKey };
    // A new board gets a key. Agents may then start servers of their own when they try the product: nothing that they run can change the
    // board. A board that is in use already stays as it is, since adding a key would lock out what is connected to it.
    let newKey = null;
    if (!apiKey && !fs.existsSync(db)) {
      apiKey = newKey = randomBytes(24).toString('base64url');
      remember(files.env, 'KANBAN_API_KEY', apiKey);
    }
    const log = path.join(files.data, 'board.log');
    const out = fs.openSync(log, 'a');
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', server], {
      cwd: path.dirname(files.data),
      detached: true,
      stdio: ['ignore', out, out],
      env: { ...withoutKeys(), PORT: String(port), HOST: '127.0.0.1', DB_PATH: db, API_KEY: apiKey, DIRECTOR_KEY: directorKey ?? '', RUNNER_KEY: runnerKey ?? '' },
    });
    fs.closeSync(out);
    if (child.pid) writeJson(path.join(files.data, 'board.json'), { ...newProcess(child.pid), url });
    let ended = false;
    child.on('exit', () => (ended = true));
    child.on('error', () => (ended = true));
    child.unref();
    for (let i = 0; i < 150 && !ended; i++) {
      if ((await answers(url)) === 'board') return { url, apiKey, directorKey, started: child.pid, newKey };
      await sleep(200);
    }
    throw new Stop(`The board didn't start. The end of ${log}:\n${fs.readFileSync(log, 'utf8').trim().split('\n').slice(-12).join('\n')}`);
  });
}

// Whether another process runs the lead that this record is about. It gets stopped by its number, so that has to be certain.
const isAlive = async (lead) => Boolean(lead.started) && lead.pid !== process.pid && (await isStill(lead));

// Stops the board that this program started, and no other.
export async function stopBoard(files = FILES) {
  const board = ownBoard(files);
  if (!board || board.stopped) return false;
  // Written down first: a lead that sees it end would start it again.
  writeJson(path.join(files.data, 'board.json'), { ...board, stopped: true });
  if (!board.started || !(await isStill(board))) return false;
  process.kill(board.pid, 'SIGTERM');
  return true;
}

// A board that this command started has nobody else who would start it again when it ends. One that was stopped on purpose stays away.
async function keepBoard(at, { files, signal, say, every = 10_000, ...deps }) {
  while (!signal.aborted) {
    await rest(every, signal);
    const board = ownBoard(files);
    if (signal.aborted || !board || board.stopped || board.url !== at.url || (await isStill(board)) || (await answers(at.url)) === 'board') continue;
    say(`The board ended, and is started again. Why it ended may be at the end of ${short(path.join(files.data, 'board.log'))}`);
    await ensureBoard({ ...at, fixed: true, ours: true }, { ...deps, files }).catch((err) => say(err.message));
  }
}

// ------------------------------------------------------------------ the project

// timeout: for a question that somebody waits for in front of the screen.
function boardAs(board, { timeout = 0 } = {}) {
  return async (method, at, body) => {
    const res = await boardFetch(`${board.url}${at}`, {
      method,
      ...(timeout && { signal: AbortSignal.timeout(timeout) }),
      headers: { 'Content-Type': 'application/json', 'X-Agent': 'lead-setup', 'X-Role': 'director', ...(board.apiKey && { Authorization: `Bearer ${board.apiKey}` }), ...(board.directorKey && { 'X-Director-Key': board.directorKey }) },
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
export async function ensureProject(api, repo, { key: wanted, base: asked, reposFile }) {
  const projects = list(await api('GET', '/api/projects'), 'projects');
  const here = await loadRepos({ file: fs.existsSync(reposFile) ? reposFile : '' });
  const isHere = (p) => (p.repo_source === 'runner' ? here[p.key] === repo.dir : p.repo_path && real(p.repo_path) === repo.dir);
  const known = wanted ? projects.find((p) => p.key === wanted) : projects.find(isHere);
  if (known && isHere(known)) {
    // With a merge queue, --base says where finished rounds go (see ownBranch).
    const moved = asked && !known.merge_queue && known.base_branch !== repo.base;
    return { project: moved ? await api('PATCH', `/api/projects/${known.key}`, { base_branch: repo.base }) : known, isNew: false };
  }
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

// ------------------------------------------------------------------ where finished work goes

// The branches a lead may make for itself: not one that is there with other work on it.
const LEAD_BRANCHES = ['lead', 'kanban-lead', 'kanban-lead-2', 'kanban-lead-3'];

const tipOf = async (dir, name) => (await git(dir, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}^{commit}`], { allowFail: true })).stdout;

// The project as it is to be when the lead starts: with a branch for the lead alone (base_branch), so that finished rounds can be reviewed as a
// whole before they go to the main one (main_branch, src/rounds.js). wanted: --base, where they go. Changes nothing yet.
async function withBranches(repo, project, { wanted = '' } = {}) {
  // With pull requests, each task goes to the main branch by itself.
  if (!project.merge_queue || project.pull_requests) return project;
  const tip = (name) => tipOf(repo.dir, name);
  const usual = await lookAtRepo(repo.dir).then((r) => r.base, () => repo.base);
  const main = wanted || project.main_branch || usual;
  const current = project.base_branch?.replace(/^origin\//, '');
  let lead = current && current !== main && (await tip(current)) ? current : null;
  if (!lead) {
    const start = await tip(main);
    for (const name of LEAD_BRANCHES.filter((n) => n !== main)) {
      const there = await tip(name);
      if (there && there !== start) continue;
      lead = name;
      break;
    }
    if (!lead) throw new Stop(`The lead needs a branch of its own, and ${and(LEAD_BRANCHES)} all have work on them. Set base_branch in the project's settings to the one it may use.`);
  }
  return { ...project, base_branch: lead, main_branch: main };
}

// Where the lead's branch begins. Once rounds go to a git host, no start says any more what goes along (notPushed). So one that is made again begins
// with what is there, and what the person never pushed stays here.
async function beginsAt(repo, project, main, hosts) {
  const at = roundsOf(project) ? await pushedTo(repo, hosts) : null;
  if (!at) return tipOf(repo.dir, main);
  const there = await thereNow(repo, at, main);
  if (!there) throw new Stop(`The lead's branch isn't here any more. To make it again, it has to be known what ${parseRemote(at.url).host} has on ${main}, and that can't be read there now. Try again when it answers: git ls-remote ${typed(at.url)}`);
  return there;
}

// Gives the lead its branch, and tells the board where rounds go. From then on they go there (roundsOf in src/rounds.js), so the person hears of it
// first. Returns the project as it is then.
export async function ownBranch(api, repo, project, opts) {
  const { base_branch: lead, main_branch: main } = await withBranches(repo, project, opts);
  // Also where the board knows them already: a new clone or another machine has no branch for the lead yet, and somebody can have deleted it.
  if (project.merge_queue && !project.pull_requests && !(await tipOf(repo.dir, lead))) await git(repo.dir, ['branch', lead, await beginsAt(repo, project, main, opts?.hosts)]);
  if (project.base_branch === lead && project.main_branch === main) return project;
  return api('PATCH', `/api/projects/${project.key}`, { base_branch: lead, main_branch: main });
}

// Whether the next start of a lead is the first that brings its finished rounds to the main branch. planned: the project as it is to be then.
const roundsAreNew = (project, planned) => !roundsOf(project) && Boolean(roundsOf(planned));

// What goes to the git host with the first round though the host doesn't have it yet: {count, own, newest, host}, or null. The lead's branch begins
// with what the person has on their main branch, also what they never pushed (KB-234), and a lead from before there were rounds merged its work there.
// own: how many of them no task brought. newest: the subject of the newest of those, or of all if there are none.
async function notPushed(repo, { key, base_branch: lead, main_branch: main }, hosts = {}) {
  const at = await pushedTo(repo, hosts);
  if (!at) return null;
  const from = (await tipOf(repo.dir, lead)) || (await tipOf(repo.dir, main));
  if (!from) return null;
  const there = await onHost(repo, at, main);
  const { stdout } = await git(repo.dir, ['log', '--format=%H%x00%P%x00%s', '--stdin'], { input: [from, ...there.map((sha) => `^${sha}`), ''].join('\n') });
  if (!stdout) return null;
  const commits = new Map(stdout.split('\n').map((l) => l.split('\0')).map(([sha, parents, subject]) => [sha, { parents: parents.split(' ').filter(Boolean), subject }]));
  const reach = (start) => {
    const seen = new Set();
    for (const stack = [start]; stack.length; ) {
      const sha = stack.pop();
      if (seen.has(sha) || !commits.has(sha)) continue;
      seen.add(sha);
      stack.push(...commits.get(sha).parents);
    }
    return seen;
  };
  // What the merge of a finished task brought.
  const brought = new Set();
  for (const [sha, { parents, subject }] of commits) {
    if (parents.length !== 2 || !new RegExp(`^Merge ${key}-\\d+: `).test(subject)) continue;
    const before = reach(parents[0]);
    for (const c of [sha, ...reach(parents[1])]) if (!before.has(c)) brought.add(c);
  }
  const own = [...commits].filter(([sha]) => !brought.has(sha)).map(([, c]) => c);
  const newest = own.find((c) => c.parents.length < 2) ?? own[0] ?? commits.values().next().value;
  const subject = stripVTControlCharacters(newest.subject).replace(/\p{Cc}+/gu, ' ');
  return { count: commits.size, own: own.length, newest: subject.length > 80 ? `${subject.slice(0, 79)}…` : subject, host: parseRemote(at.url).host };
}

// The git host that rounds are pushed to: {url, kind, same, net}, or null. same: whether it is also where this folder fetches from, so that
// refs/remotes/origin is about it; an https and an ssh address of one repository are. net: git over the network with the host's login, never asking.
async function pushedTo(repo, hosts = {}) {
  const address = (...args) => git(repo.dir, ['remote', 'get-url', ...args, 'origin'], { allowFail: true });
  const [push, fetch] = await Promise.all([address('--push'), address()]);
  const kind = push.ok && (await hostKind(push.stdout, hosts));
  if (!kind) return null;
  const place = (url) => (({ host, repo: name }) => `${host}/${name}`.toLowerCase())(parseRemote(url) ?? { host: '', repo: url });
  const login = await HOSTS[kind].connect(push.stdout, { ...hosts[kind], dir: repo.dir }).then((host) => host.gitEnv, () => ({}));
  const env = { ...login, ...(process.env.GIT_SSH_COMMAND ? {} : { GIT_SSH_COMMAND: 'ssh -oBatchMode=yes -oConnectTimeout=10' }) };
  return { url: push.stdout, kind, same: place(push.stdout) === place(fetch.stdout), net: (args, timeout = 15_000) => git(repo.dir, args, { allowFail: true, timeout, env }) };
}

const isHere = async (repo, sha) => (await git(repo.dir, ['cat-file', '-e', `${sha}^{commit}`], { allowFail: true })).ok;

// What a branch of the git host is at now, or was at when it was fetched last if the host doesn't answer: a commit that this folder has, or null.
async function thereNow(repo, { url, same, net }, branch) {
  const sha = (await net(['ls-remote', url, `refs/heads/${branch}`])).stdout.split(/\s/)[0];
  if (sha && ((await isHere(repo, sha)) || ((await net(['fetch', '-q', '--no-tags', '--no-recurse-submodules', url, `refs/heads/${branch}`], 120_000)).ok && (await isHere(repo, sha))))) return sha;
  return (same && (await git(repo.dir, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}^{commit}`], { allowFail: true })).stdout) || null;
}

// The commits that the git host has, as far as this folder knows them. It is asked itself, at the address that rounds are pushed to: what was fetched
// last can be from another one. Only if it doesn't answer does what was fetched count, and that only from the same address. A branch other than main
// that moved on there counts up to where it was at the last fetch.
async function onHost(repo, at, main) {
  const lines = async (args, opts) => (await git(repo.dir, args, { allowFail: true, ...opts })).stdout.split('\n').filter(Boolean);
  const fetched = new Map(at.same ? (await lines(['for-each-ref', '--format=%(objectname) %(refname:lstrip=3)', 'refs/remotes/origin'])).map((l) => [l.slice(l.indexOf(' ') + 1), l.split(' ')[0]]) : []);
  const asked = await at.net(['ls-remote', '--heads', at.url]);
  if (!asked.ok) return [...fetched.values()];
  const heads = asked.stdout.split('\n').filter(Boolean).map((l) => l.split('\t')).map(([sha, ref]) => [sha, ref.replace('refs/heads/', '')]);
  if (heads.some(([, name]) => name === main)) fetched.set(main, await thereNow(repo, at, main));
  const known = new Set((await lines(['cat-file', '--batch-check=%(objectname) %(objecttype)'], { input: `${heads.map(([sha]) => sha).join('\n')}\n` })).filter((l) => l.endsWith(' commit')).map((l) => l.split(' ')[0]));
  return heads.map(([sha, name]) => (known.has(sha) ? sha : fetched.get(name))).filter(Boolean);
}

const inCommits = ({ count, own, newest, host }) => {
  const which = count === 1 ? '' : !own ? 'all came with finished tasks, the newest: ' : own === count ? 'the newest: ' : own === 1 ? '1 of them from no finished task: ' : `${own} of them from no finished task, the newest: `;
  return `${count} ${count === 1 ? 'commit' : 'commits'} that ${host} doesn't have yet (${which}"${newest}")`;
};

// For whoever starts a lead where nobody sees what it says (update-board.js): where its rounds go from that start on, in one line, or null if that
// is no news. repo: {dir, base}, as the lead was started with last.
export async function newRounds(repo, project, hosts) {
  const planned = await withBranches(repo, project);
  if (!roundsAreNew(project, planned)) return null;
  return whereRoundsGo(repo, planned, hosts, { along: await notPushed(repo, planned, hosts), unseen: true });
}

// Where finished rounds go, in one line, or null for a project that has none. hosts: the runner's logins, to ask who can read there. along: what
// goes there with the first one (notPushed), also for a project where that is switched off: the page can switch it on, and names nothing. unseen: nobody
// watches this start, so with something along they go nowhere yet.
export async function whereRoundsGo(repo, project, hosts = {}, { along = null, unseen = false } = {}) {
  if (!project.merge_queue || project.pull_requests || !project.main_branch) return null;
  const again = `npm run lead -- ${typed(repo.dir)} --rounds`;
  const main = project.main_branch;
  const first = along ? ` The first one ${project.merge_rounds === false ? 'would then take' : 'takes'} along ${inCommits(along)}.` : '';
  if (project.merge_rounds === false) return `Finished rounds stay on ${project.base_branch}: nothing reaches ${main} until you merge it. To have the lead bring them there: ${again} on${first && `.${first}`}`;
  const remote = await git(repo.dir, ['remote', 'get-url', '--push', 'origin'], { allowFail: true });
  const kind = remote.ok ? await hostKind(remote.stdout, hosts) : null;
  let where = `the branch ${main} here (nothing is pushed, so nobody else sees it)`;
  if (kind) {
    const at = parseRemote(remote.stdout);
    const readers = await HOSTS[kind]
      .connect(remote.stdout, { ...hosts[kind], dir: repo.dir })
      .then((host) => host.about())
      .then(
        (about) => (about.private === false ? 'public: anybody can read it' : about.private ? 'not public' : "the host doesn't say whether it is public"),
        () => "whether it is public can't be seen without a login that works",
      );
    where = `${at.host}/${at.repo}, branch ${main} (${readers}), as a pull request`;
  }
  if (along && unseen) {
    const start = `npm run lead -- ${typed(repo.dir)}`;
    return `Finished rounds can go to ${where}. The first one would take along ${inCommits(along)}, so none goes there before you have pushed those, or start the lead yourself in a terminal: npm run lead -- --stop ${typed(repo.dir)}, and then ${start} (with --keep-running to have it in the background again)`;
  }
  return `Finished rounds go to ${where}, after a final review by another agent.${first} To turn that off: ${again} off`;
}

// ------------------------------------------------------------------ the tests

const lastLines = (text, n) => text.trimEnd().split('\n').slice(-n).join('\n');
// Without the empty ones, and those that only say where in the code it was.
const tellingLines = (text, n) => lastLines(stripVTControlCharacters(text).split('\n').filter((l) => l.trim() && !/^\s+at /.test(l)).join('\n'), n);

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
export function introduction({ repo, agents, project, waits, rounds = null }) {
  const pulls = project?.pull_requests;
  return `What it does on this machine
  - Its agents run commands and change files as you, without asking. Use a machine or an account where that's fine.
  - Each change gets a folder of its own (.kanban/ in the repo, which git ignores). Your files, and what you haven't committed${repo.uncommitted ? ` (${repo.uncommitted} ${repo.uncommitted === 1 ? 'change' : 'changes'} now)` : ''}, stay as they are. Finished work that touches the same file waits until you commit.
  - ${pulls ? `Finished work goes to ${pulls === 'gitlab' ? 'GitLab as a merge request' : 'GitHub as a pull request'}, as the project's settings say.` : rounds ? `Each finished task is merged into ${repo.base} here, once the tests pass and a second agent has accepted it.\n  - ${rounds}` : `Finished work is merged into ${repo.base} here, once the tests pass and a second agent has accepted it. Nothing is pushed or released.`}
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

// What is remembered of each lead that was started here: {url, key, repo, base, ours, agents | chosen, pid?, started?, since?, log?}. ours:
// whether this command started its board. goes_on: it goes on by itself after an update of the board (update-board.js). One file each, since
// two of them can start in the same moment.
const leadFile = (files, url, key) => path.join(files.data, 'leads', `${labelOf(key, url)}.json`);
// Beside it: the program in the background that has no lead to run now, and what it waits for.
const waitsFile = (files, url, key) => leadFile(files, url, key).replace(/json$/, 'waits');
export function leadsOf(files) {
  const dir = path.join(files.data, 'leads');
  const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort() : [];
  return names.map((f) => readJson(path.join(dir, f))).filter(Boolean).map((l) => ({ ...l, label: labelOf(l.key, l.url) }));
}

// Lets one program at a time do something on this machine. Two that start in the same moment would both go on otherwise: each looks what is
// there before the other has written itself down.
async function oneAtATime(name, fn) {
  fs.mkdirSync(path.dirname(name), { recursive: true });
  for (let tries = 0; ; tries++) {
    try {
      fs.writeFileSync(name, JSON.stringify(thisProcess()), { flag: 'wx' });
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    const by = readJson(name);
    if (by ? !(await isStill(by)) : tries > 50) fs.rmSync(name, { force: true });
    else if (tries > 1200) throw new Stop(`Another command (process ${by?.pid}) is starting something here, and doesn't get on with it. End that one, and run this again.`);
    else await sleep(100);
  }
  try {
    return await fn();
  } finally {
    fs.rmSync(name, { force: true });
  }
}

// Options that a lead only reads when it starts.
const AT_START = ['agents', 'test', 'setup'];
// What somebody asked of a lead that runs already: the board keeps its limits, and the rest needs a new start. Whether all of it was done.
async function tellRunning({ opts, bridge, mine, api, at, again, say }) {
  if (Object.keys(bridge.budgets).length) {
    await api('PATCH', at, bridge.budgets);
    say('It keeps to the new limits from now on.');
  }
  const left = [...AT_START.filter((name) => opts[name] && opts[name] !== (mine.agents ?? mine.chosen)).map((name) => `--${name}`), ...(opts.stayAwake ? ['--stay-awake'] : []), ...opts.bridge.filter((arg) => KEPT.includes(arg))];
  if (left.length) say(`Not done: ${and(left)}. That needs a new start: ${again}`);
  return !left.length;
}

// Who works on it from now on, when nobody named them: those of the last time, and a CLI that is new here. Two models of one CLI only stood
// in for a second one.
async function chooseAgain(list, { known, found, exec, named }) {
  const specs = seats(list, known, found, true);
  const fresh = found.filter((f) => f.state === 'ready' && f.spec.limits && !specs.some((s) => s.bin === f.spec.bin)).filter((f, i, all) => all.findIndex((o) => o.spec.bin === f.spec.bin) === i);
  if (!fresh.length) return named(list, true);
  if (new Set(specs.map((s) => s.bin)).size === 1) return chooseAgents(found, exec);
  return named([list, ...fresh.map((f) => f.name)].join(','), true);
}

export async function startLead(opts, deps = {}) {
  // What to put back when it doesn't get as far as running.
  const undo = [];
  try {
    return await begin(opts, deps, undo);
  } catch (err) {
    for (const back of undo) back();
    throw err;
  }
}

async function begin(opts, { say = console.log, ask = null, exec = execChild, files = FILES, env = process.env, agentsFile, run = runAgents, state = {}, pause = 0, watched = !opts.background, signal, server, login = new Login({ exec }), boardEvery }, undo) {
  if ((opts.keepRunning || opts.stayAwake) && !login.works) throw new Stop(`${opts.keepRunning ? '--keep-running' : '--stay-awake'} is for a Mac. Elsewhere, run this in tmux, or as a service of your system with the option --background.`);
  // Named once, it stays: a repo on another branch, or on none, doesn't have to be told each time.
  const inside = real(opts.folder) ?? opts.folder;
  const before = leadsOf(files).find((l) => inside === l.repo || inside.startsWith(`${l.repo}${path.sep}`));
  const repo = await lookAtRepo(opts.folder, opts.base || before?.base).catch((err) => {
    if (opts.base || !before?.base) throw err;
    return lookAtRepo(opts.folder); // That branch is gone.
  });
  const saved = parseRunnerArgs([], env, readEnvFile(files.env));
  const reposFile = saved.reposFile || path.join(path.dirname(files.data), 'repos.json');
  const bridge = { ...parseBridgeArgs(opts.bridge, {}), aside: true, lead: true };
  const known = loadAgents({ file: bridge.agentsFile || agentsFile, env });

  // Who is there, before anything is started: without an agent there is nothing to start. A lead that runs already has its agents, and
  // goes on with those that can work (scripts/loop-worker.js).
  const found = opts.background ? [] : await lookForAgents(known, exec);
  const at = { url: opts.url.replace(/\/+$/, '') || saved.url, apiKey: saved.apiKey, directorKey: saved.directorKey, runnerKey: saved.runnerKey, fixed: Boolean(opts.url || env.KANBAN_URL) };
  const named = (list, later) => ({ list, words: `${and(seats(list, known, found, later).map((s) => `${s.agent} (${s.label}${s.model ? `, ${s.model}` : ''})`))}. What one builds, another checks` });
  const going = leadsOf(files).some((l) => l.repo === repo.dir && (l.agents || l.chosen));
  let agents = opts.agents ? named(opts.agents) : going ? null : await chooseAgents(found, exec);
  let specs = agents && seats(agents.list, known, found);

  const last = leadsOf(files).filter((l) => l.url === at.url).sort((a, b) => String(a.since).localeCompare(String(b.since))).at(-1);
  if (last) at.ours = last.ours === true;
  const board = await ensureBoard(at, { say, exec, files, ...(server && { server }) });
  const api = boardAs(board);
  const mode = await api('GET', '/api/auth').catch((err) => {
    throw err.status === 401 ? new Stop(`The board at ${board.url} wants its key. Put KANBAN_API_KEY=<key> in ${short(files.env)}, and run this again.`) : err;
  });
  const old = await tooOldForLead(api, board.url);
  if (old) throw new Stop(old);
  if (mode.mode === 'team') throw new Stop(`${board.url} is a team board. There an admin makes the project and gives the agents their tokens: see docs/setup/team-server.md, then npm run loop -- KEY --agents claude,codex --lead.`);
  if (mode.director_key_required && mode.role !== 'director') throw new Stop(`The board at ${board.url} wants its Director key. Put KANBAN_DIRECTOR_KEY=<key> in ${short(files.env)}, and run this again.`);

  const own = ownBoard(files);
  const ours = own?.url === board.url && (await isStill(own));
  const { isNew, file, mine, running, project: first } = await oneAtATime(path.join(files.data, 'leads', `${createHash('sha256').update(repo.dir).digest('hex').slice(0, 16)}.lock`), async () => {
    const it = await ensureProject(api, repo, { key: opts.key, base: opts.base, reposFile });
    const file = leadFile(files, board.url, it.project.key);
    const was = fs.existsSync(file) ? fs.readFileSync(file) : null;
    const mine = readJson(file) ?? {};
    if (await isAlive(mine)) return { ...it, file, mine, running: true };
    undo.push(() => (was ? fs.writeFileSync(file, was) : fs.rmSync(file, { force: true })));
    writeJson(file, { ...mine, url: board.url, key: it.project.key, repo: repo.dir, ours, ...thisProcess(), since: new Date().toISOString() });
    return { ...it, file, mine };
  });
  const { key } = first;
  if (!opts.base && first.base_branch) repo.base = first.base_branch;
  const path_ = `/api/projects/${key}`;
  const label = labelOf(key, board.url);
  const atLogin = !opts.background && login.isOn(label);
  const stopIt = `npm run lead -- --stop ${typed(repo.dir)}, and then this again.`;
  if (opts.rounds) {
    const { merge_queue: queue, main_branch: main } = await api('PATCH', path_, { merge_rounds: opts.rounds === 'on' });
    // One that runs since before there were rounds hasn't said yet where they go.
    const from = opts.rounds === 'on' && queue && !main && (running || (atLogin && !opts.keepRunning)) ? `once it is started again: ${stopIt}` : 'from now on.';
    say(`Finished rounds of ${key} are ${opts.rounds === 'on' ? 'brought to the main branch by the lead' : 'left on its branch for you to merge'} ${from}`);
    const along = opts.rounds === 'on' && queue && main && first.merge_rounds === false ? await notPushed(repo, first, saved.hosts) : null;
    if (along) say(`The next one takes along ${inCommits(along)}.`);
  }
  if (running && !opts.background) {
    say(`The lead of ${key} is running already (process ${mine.pid}${atLogin ? ', in the background' : ''}). Watch it at ${board.url}/#/${key}, under Lead`);
    const done = await tellRunning({ opts, bridge, mine, api, at: `${path_}/loop`, again: stopIt, say });
    if (opts.keepRunning && !atLogin) say(`It runs in another window, and ends with that. To have it in the background instead: ${stopIt}`);
    return { already: true, key, undone: !done || (opts.keepRunning && !atLogin) };
  }
  if (running) return { already: true, key };
  if (atLogin && !opts.keepRunning) {
    for (const back of undo.splice(0)) back();
    say(`The lead of ${key} starts at login and runs in the background. Watch it at ${board.url}/#/${key}, under Lead\nTo have it in this window instead: ${stopIt}`);
    return { already: true, key, undone: !(await tellRunning({ opts, bridge, mine, api, at: `${path_}/loop`, again: stopIt, say })) };
  }
  const loop = await api('GET', `${path_}/loop`);
  const led = loop.config?.mode === 'lead';
  if (!led && ['running', 'paused'].includes(loop.status)) throw new Stop(`${key} has a loop with a goal that isn't finished. Stop it in the Loop view first, or let it finish.`);
  // Somebody paused or stopped it on the board. A restart of the machine doesn't overrule that.
  if (opts.background && loop.status !== 'running') {
    for (const back of undo.splice(0)) back();
    return { key, api, waits: loop.status };
  }
  // Named once, they stay. One that can't work now doesn't keep the others from it.
  if (!agents) {
    const of = mine.agents ?? mine.chosen;
    agents = !of ? await chooseAgents(found, exec) : mine.agents || opts.background || changedOnBoard(loop) ? named(of, true) : await chooseAgain(of, { known, found, exec, named });
    specs = seats(agents.list, known, found, Boolean(of));
  }
  const asked = seatsOf(specs, known);
  // Somebody who names the agents now means those. Otherwise what was changed on the board since the last start stands.
  const team = opts.agents ? asked : teamAtStart(loop, asked);
  specs = specs.filter((s, i) => team.some((p) => isSeat(p, asked[i])));
  if (inWords(namedSeats(team)) !== inWords(asked)) agents.words = `${inWords(namedSeats(team))}, as the team was changed on the board`;
  const tell = opts.background ? () => {} : say;

  tell(`
AI Kanban lead for ${short(repo.dir)}
  Board    ${board.url}/#/${key}${board.started ? `\n           It keeps running when you stop the lead. To stop it too: npm run lead -- --stop-board` : ''}${board.newKey ? `\n           The page asks once for the board's key: ${board.newKey}\n           (KANBAN_API_KEY in ${short(files.env)})` : ''}
  Project  ${key}${isNew ? ', new' : led ? ', goes on where it was' : ''}
  Agents   ${agents.words}
`);
  const caps = { ...loop.config, ...bridge.budgets };
  // Only a limit that a person gave lets an agent that pays per use work, so one that an agent set doesn't spare the question.
  const given = { ...loop.person_limits, ...bridge.budgets };
  const open = opts.background ? [] : await uncapped(specs.filter((s) => !led || found.find((f) => f.name === s.kind)?.state === 'ready'), given, (bin, args, o) => exec(bin, args, { ...o, timeout: 30_000 }));
  if (open.length) Object.assign(bridge.budgets, await askForCap(open, ask));
  const limited = Object.entries(capOf).filter(([, [field]]) => (bridge.budgets[field] ?? caps[field]) > 0).map(([, [field, unit]]) => `${bridge.budgets[field] ?? caps[field]} ${unit}`);
  const current = await api('GET', path_);
  const planned = await withBranches(repo, current, { wanted: opts.base });
  const firstRounds = roundsAreNew(current, planned);
  const off = planned.merge_rounds === false && planned.merge_queue && !planned.pull_requests;
  const along = firstRounds || off ? await notPushed(repo, planned, saved.hosts) : null;
  // Nobody sees this start (watched), so nobody could stop it: what the person hasn't pushed stays here. The lead works all the same, and names no
  // main branch. An update starts leads this way too (goOnWith in update-board.js).
  const held = Boolean(!watched && firstRounds && along);
  if (planned.merge_queue && !planned.pull_requests && !held) repo.base = planned.base_branch;
  const rounds = await whereRoundsGo(repo, planned, saved.hosts, { along, unseen: held });
  const news = led && firstRounds && !held;
  // In the background nobody watches, so the log has at least this. Whoever updated the board has seen it there (newRounds).
  if (opts.background && rounds) say(rounds);
  tell(introduction({ repo, agents, project: planned, rounds, waits: limited.length ? `You limited it to ${and(limited)} a ${bridge.budgets.budget_period ?? caps.budget_period ?? 'day'}.` : undefined }));
  if (news) tell(`\nNew from this start on: the lead brings finished rounds to ${planned.main_branch} by itself, as it says above. Until now it didn't.`);
  if (pause && (!led || news)) {
    say(`\nStarting in ${pause} seconds. Ctrl-C to stop.`);
    await rest(pause * 1000, signal);
  }
  const goOn = () => {
    if (signal?.aborted) throw new Stop('Stopped before it began.');
  };
  goOn();
  // Not before the person had the time to stop it: this is what makes rounds go to the main branch.
  const ready = held ? current : await ownBranch(api, repo, current, { wanted: planned.main_branch, hosts: saved.hosts });
  tell('');

  // Its tests: the check that all work has to pass.
  const project = await api('GET', path_);
  const required = project.checks.filter((c) => c.required || c.required_when_paths?.length);
  let tried = { passed: [], failed: [] };
  if (required.length && !opts.test) tell(`Tests: ${and(required.map((c) => c.command))}`);
  else {
    tried = await tryTests(repo, { test: opts.test, setup: opts.setup || project.setup_command || '', workDir: saved.workDir, timeoutMs: saved.checkTimeoutMinutes * 60_000, signal, say: (line) => say(`Tests: ${line}…`) });
    goOn();
    for (const t of tried.passed) say(`Tests: ${t.command} passes (${t.seconds} s). All work has to pass it.`);
    for (const t of tried.failed) say(`Tests: ${t.command} ${t.why} in a clean copy of ${repo.base}, so it can't show yet whether a change is sound.${t.output ? ` The end of what it printed:\n${tellingLines(t.output, 8).replace(/^/gm, '    ')}` : ''}`);
    if (tried.failed.length) say('  If a clean copy only needs something first, or the tests run another way: stop this, and start it again with --setup "<command>" or --test "<command>".');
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
    await api('POST', `${path_}/loop/start`, { mode: 'lead', participants: team, started_with: inWords(asked), config: { ...(!loop.config?.time_zone && { time_zone: hereZone() }), ...bridge.budgets } });
    const task = list(await api('GET', `/api/tasks?project=${key}`), 'tasks').find((t) => t.external_id?.startsWith('lead:first-check') && t.status !== 'done');
    if (task && tried.failed.length) {
      const said = tried.failed.map((t) => `\`${t.command}\` ${t.why}:\n\`\`\`\n${t.output.replaceAll('```', "'''") || '(no output)'}\n\`\`\``).join('\n\n');
      await api('POST', `/api/tasks/${task.key}/comments`, { body: `Tried when the lead was started, in a clean checkout of ${repo.base}:\n\n${said}` });
    }
  } else if (Object.keys(bridge.budgets).length || opts.agents) {
    // Also when it goes on in the background, which is told none of this.
    await api('PATCH', `${path_}/loop`, { ...bridge.budgets, ...(opts.agents && { participants: team, started_with: inWords(asked) }) });
  }

  const save = (now) => writeJson(file, { url: board.url, key, repo: repo.dir, base: ready.main_branch ?? repo.base, ours, ...(opts.agents || mine.agents ? { agents: opts.agents || mine.agents } : { chosen: agents.list }), since: new Date().toISOString(), ...now });
  if (opts.keepRunning) {
    const log = path.join(files.data, `lead-${key}.log`);
    save({ log });
    undo.length = 0;
    const withLogin = PASSED_ON.filter((name) => /_proxy$/i.test(name) && env[name]?.includes('@'));
    await login.turnOn({
      label,
      args: [nodePath(env), '--disable-warning=ExperimentalWarning', path.join(HERE, 'scripts', 'lead.js'), repo.dir, '--background', '--key', key, '--url', board.url, ...(opts.stayAwake ? ['--stay-awake'] : []), ...forever(opts.bridge)],
      cwd: HERE,
      log,
      env: Object.fromEntries(['PATH', ...PASSED_ON].filter((name) => env[name] && !withLogin.includes(name)).map((name) => [name, env[name]])),
    });
    const secret = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'].filter((name) => env[name]);
    say(`\nThe lead of ${key} runs in the background now, and starts again when you log in. You can close this window.
  Watch it    ${board.url}/#/${key}, under Lead
  How is it?  npm run lead -- --status
  Stop it     npm run lead -- --stop ${typed(repo.dir)}
  By email?   npm run lead -- --email
  Its log     ${short(log)}${guardedFolder(repo.dir) ? `\n\nYour project is in ${guardedFolder(repo.dir)}, which macOS guards. It may ask whether node may look there. Without that, the lead can't work: check with --status in a minute.` : ''}${secret.length ? `\n\n${and(secret)} ${secret.length > 1 ? 'are' : 'is'} set in this window, and not written down for the background. There the agents use the login that they have themselves.` : ''}${withLogin.length ? `\n\n${and(withLogin)} ${withLogin.length > 1 ? 'have' : 'has'} a login in it, so that isn't written down for the background either. If the internet can't be reached without it, run the lead in a window.` : ''}`);
    return { key, kept: true };
  }
  if (opts.stayAwake) keepAwake();
  const mail = mailOf(files, env);
  if (mail.account) addBoard(mail.file, board.url);
  save({ ...thisProcess(), goes_on: true, ...(opts.background && { log: mine.log }) });
  undo.length = 0;
  if (opts.background) say(`The lead of ${key} goes on with ${and(team.map((p) => p.agent))}`);
  tell(`\nThe lead of ${key} ${led ? 'goes on' : 'has started'}. Watch it, or change its mind, at ${board.url}/#/${key}, under Lead.\nCtrl-C stops it after the turns that are running. The same command goes on from there. To have it go on without this window, and after a restart: add --keep-running${mail.account || mail.trouble ? '' : '\nOne update a day tells what came of it, in the Lead view. To have it by email too: npm run lead -- --email'}\n`);
  const watching = new AbortController();
  const beside = [opts.background ? null : showBrief(api, key, say, watching.signal), keepBoard({ ...at, url: board.url, apiKey: board.apiKey }, { files, signal: watching.signal, say, exec, every: boardEvery, ...(server && { server }) })];
  try {
    const ended = await run({ ...bridge, project: key, url: board.url, apiKey: board.apiKey ?? '', agents: agents.list, begun: true, repos: { [key]: repo.dir }, runner: { mailFile: mail.file, dataDir: files.data } }, { state, signal, agents: known, exec });
    return { key, api, ended, url: board.url };
  } finally {
    watching.abort();
    await Promise.all(beside);
    save(opts.background ? { log: mine.log } : {});
  }
}

// ------------------------------------------------------------------ day after day (KB-112)

// Options of the bridge that the board doesn't keep, for a lead that starts by itself.
const KEPT = ['--agents-file', '--turn-timeout', '--retry-minutes', '--wait', '--poll', '--checks'];
const forever = (bridge) => bridge.flatMap((arg, i) => (KEPT.includes(arg) ? [arg, bridge[i + 1]] : []));

// What a lead in the background knows of the terminal that it was started from. No keys: launchd's file is no place for them.
const PASSED_ON = ['LANG', 'LC_ALL', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'KANBAN_MAIL_FILE'];

// Folders that macOS keeps from programs until the person allows it.
const guardedFolder = (dir) => ['Desktop', 'Documents', 'Downloads', 'Library/Mobile Documents'].find((f) => dir.startsWith(path.join(os.homedir(), f) + path.sep)) ?? null;

// Keeps the Mac from going to sleep by itself for as long as this process is there.
const keepAwake = () => spawn('caffeinate', ['-i', '-w', String(process.pid)], { env: withoutKeys(), stdio: 'ignore' }).on('error', () => {}).unref();

const FIRST_MS = 2000;
const LONGEST_MS = 60_000;
const LOG_KEEP = 1024 * 1024;
// launchd writes on at the end of the same file, so it is shortened in place.
function shorten(log) {
  if (!log || !fs.existsSync(log) || fs.statSync(log).size < 5 * LOG_KEEP) return;
  const end = fs.readFileSync(log).subarray(-LOG_KEEP);
  fs.writeFileSync(log, end.subarray(end.indexOf(10) + 1));
}

// Runs a lead with nobody there: what is missing now, such as the board after a restart, may be there in a minute. Ends when told to.
export async function keepLead(opts, deps = {}) {
  const { say = (line) => console.log(`[${new Date().toISOString().slice(0, 19)}] ${line}`), state = {}, signal, files = FILES } = deps;
  let said = '';
  let wait = FIRST_MS; // Docker needs a moment after a login. What is still missing after some minutes needs somebody.
  const once = (line) => {
    if (line !== said) say(line);
    said = line;
  };
  const waits = waitsFile(files, opts.url, opts.key);
  const waitsFor = (why, more = {}) => {
    once(why);
    fs.mkdirSync(path.dirname(waits), { recursive: true });
    writeJson(waits, { ...thisProcess(), why, ...more });
  };
  while (!state.stopping && !signal?.aborted) {
    const from = Date.now();
    try {
      shorten(path.join(files.data, `lead-${opts.key}.log`));
      const out = await startLead({ ...opts, background: true }, { ...deps, say: once });
      if (out.waits || out.ended) {
        // Paused or stopped on the board. It goes on once somebody resumes it there.
        const loop = await out.api('GET', `/api/projects/${out.key}/loop`);
        if (loop.status !== 'running') waitsFor(`The lead of ${out.key} is ${loop.status} on the board${loop.stop_reason ? ` (${loop.stop_reason})` : ''}. It goes on when somebody resumes it there.`, { paused: true });
      }
    } catch (err) {
      waitsFor(`${err instanceof Stop ? '' : 'It could not start: '}${err.message} It is tried again until it works.`);
    }
    wait = Date.now() - from > 10 * LONGEST_MS ? FIRST_MS : Math.min(wait * 2, LONGEST_MS);
    if (!state.stopping) await rest(wait, signal);
  }
  fs.rmSync(waits, { force: true });
  return 1; // For launchd: whoever wanted it gone for good took the job away first.
}

// How long somebody in front of the screen waits for a board that hangs.
const BOARD_MS = 10_000;

const local = (at) => new Date(at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
// The board writes its times in UTC, since it doesn't know who reads them.
const inLocal = (text) => String(text).replace(/(\d{4}-\d\d-\d\d) (\d\d:\d\d) UTC/g, (_, day, time) => local(`${day}T${time}Z`));

// Says for each lead whether it runs, what it is doing, and what a person has to do.
export async function leadStatus({ say = console.log, exec = execChild, files = FILES, env = process.env, login = new Login({ exec }), timeout = BOARD_MS } = {}) {
  const leads = leadsOf(files);
  if (!leads.length) say('No lead has been started here. Start one with: npm run lead -- <folder of your project>');
  const saved = parseRunnerArgs([], env, readEnvFile(files.env));
  let all = true;
  for (const l of leads) {
    const alive = await isAlive(l);
    const atLogin = login.isOn(l.label);
    const board = await boardAs({ ...saved, url: l.url }, { timeout })('GET', `/api/projects/${l.key}/lead`).catch((err) => ({ trouble: err.status ? err.message : `The board at ${l.url} doesn't answer.` }));
    if (board.trouble) all = false;
    // In the background there is a program also while there is nothing to run: the lead is paused, or something isn't there yet.
    const keeper = alive || !atLogin ? null : readJson(waitsFile(files, l.url, l.key));
    const resumed = keeper?.paused && board.status === 'running';
    const waits = keeper && (await isAlive(keeper)) ? (resumed ? 'It was resumed on the board, and goes on within a minute.' : inLocal(keeper.why)) : null;
    const paused = Boolean(waits) && !board.trouble && board.status !== 'running';
    const runs = alive ? `running since ${local(l.since)}` : paused ? board.status : waits ? 'waiting' : atLogin ? 'not running, although it should be' : 'not running';
    const lines = [`${l.key}  ${runs}${atLogin ? ', starts at login' : ''}`, `  ${short(l.repo)}, ${l.url}/#/${l.key}`];
    all &&= alive || paused;
    if (board.trouble) lines.push(`  ${board.trouble}`);
    if (waits) lines.push(`  ${waits}`);
    else if (!board.trouble && (alive || board.status !== 'running')) lines.push(`  ${board.status === 'running' ? inLocal(board.now) : `The lead is ${board.status} on the board.`}`);
    for (const o of board.out_of_usage ?? []) lines.push(`  ${o.agent}: ${o.why === 'refused' ? `isn't started: ${o.reason}${o.fix ? `. ${o.fix}` : ''}` : o.fix ? `${{ signed_out: 'is signed out', missing: "can't be started", uncapped: 'has no limit', asking: 'stopped at a question' }[o.why] ?? "can't work"}. ${o.fix}` : `${o.why === 'usage' ? 'out of usage' : o.reason || o.why} until about ${local(o.until)}`}`);
    if (!alive && !waits && atLogin) lines.push(`  See the end of ${short(l.log ?? path.join(files.data, `lead-${l.key}.log`))}`);
    if (!alive && !waits) lines.push(`  To go on: npm run lead -- ${typed(l.repo)}${atLogin ? ' --keep-running' : ''}`);
    say(lines.join('\n'));
  }
  const mail = mailOf(files, env);
  if (mail.trouble) say(`The daily update can't be sent by email: ${mail.trouble}. To set it up again: npm run lead -- --email`);
  else if (mail.account) say(`The daily update goes to ${mail.account.to} at ${mail.account.at}. To change that: npm run lead -- --email`);
  return leads.length && all ? 0 : 1;
}

// ------------------------------------------------------------------ the daily update by email

// {file, account} of the email account on this machine, or what is wrong with it.
function mailOf(files, env) {
  const file = env.KANBAN_MAIL_FILE || readEnvFile(files.env).KANBAN_MAIL_FILE || path.join(files.data, 'mail.json');
  try {
    return { file, account: readMail(file) };
  } catch (err) {
    return { file, trouble: err.message };
  }
}

export async function email(what, { say = console.log, ask = null, askHidden = null, files = FILES, env = process.env, send } = {}) {
  const { file, account: was = null } = mailOf(files, env);
  const saved = parseRunnerArgs([], env, readEnvFile(files.env));
  // The boards forget them by themselves after two days. Until then they'd say that emails go out, and a big bet would wait for one.
  const tellBoards = async () => {
    for (const url of was?.boards ?? []) await runnerClient({ ...saved, url }).endMails(was.id).catch(() => {});
  };
  if (what === 'off') {
    const had = fs.existsSync(file);
    fs.rmSync(file, { force: true });
    await tellBoards();
    say(had ? 'No more emails. The login is deleted from this machine. To be thorough, delete the app password in your email account too.' : 'There were no emails to end.');
    return 0;
  }
  if (!ask) throw new Stop('This asks a few questions, so run it in a terminal.');
  const leads = leadsOf(files);
  // The first one shows how it looks, with today's update if a lead ran.
  let first = { subject: 'The daily update of your project lead', text: 'This is how it will arrive. It tells about the day before.\n', html: '<p>This is how it will arrive. It tells about the day before.</p>' };
  for (const l of leads) {
    const update = await boardAs({ ...saved, url: l.url })('GET', `/api/projects/${l.key}/updates/latest`).catch(() => null);
    if (update) first = mailText(update, { base: l.url });
  }
  try {
    const { id } = await setUpMail({ file, was, boards: [...new Set([saved.url, ...leads.map((l) => l.url)])], ask, askHidden, say, first, ca: env.KANBAN_CA_FILE || readEnvFile(files.env).KANBAN_CA_FILE, ...(send && { send }) });
    if (was && was.id !== id) await tellBoards();
  } catch (err) {
    throw err instanceof NotSetUp ? new Stop(err.message) : err;
  }
  return 0;
}

// Ends a lead for good: the program that runs now, and its start at login. On the board it is paused, and everything is kept.
export async function stopLead({ folder = '', key = '' }, { say = console.log, exec = execChild, files = FILES, env = process.env, login = new Login({ exec }), wait = 10_000, timeout = BOARD_MS } = {}) {
  const leads = leadsOf(files);
  const dir = folder && (real(folder) ?? folder);
  const mine = leads.filter((l) => (key ? l.key === key : !dir || l.repo === dir || dir.startsWith(`${l.repo}${path.sep}`)));
  if (!mine.length) throw new Stop(leads.length ? `No lead was started for ${short(dir) || key}. There ${leads.length === 1 ? 'is one' : 'are some'} for ${and(leads.map((l) => short(l.repo)))}.` : 'No lead has been started here.');
  if (mine.length > 1) throw new Stop(`Which one? ${mine.map((l) => `\n  npm run lead -- --stop ${typed(l.repo)}`).join('')}`);
  const [lead] = mine;
  const saved = parseRunnerArgs([], env, readEnvFile(files.env));
  const wasOn = await login.turnOff(lead.label);
  const ran = await isAlive(lead);
  if (ran) {
    process.kill(lead.pid, 'SIGTERM');
    for (const until = Date.now() + wait; Date.now() < until && (await isAlive(lead)); ) await sleep(200);
  }
  const api = boardAs({ ...saved, url: lead.url }, { timeout });
  const at = `/api/projects/${lead.key}/loop`;
  const paused = await api('GET', at)
    .then((loop) => (loop.status === 'running' ? api('PATCH', at, { status: 'paused', stop_reason: 'Stopped with npm run lead -- --stop. The same command as before starts it again.' }) : loop))
    .then(() => '', (err) => ` The board couldn't be told (${err.name === 'TimeoutError' ? "it doesn't answer" : err.message}), so it doesn't know yet.`);
  say(`The lead of ${lead.key} ${wasOn || ran ? 'is stopped' : 'was not running'}${wasOn ? ', and no longer starts at login' : ''}. What it was working on is kept.${paused}\nTo go on: npm run lead -- ${typed(lead.repo)}`);
  return 0;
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

  --agents <list>        Who works on it, e.g. claude,codex or a=claude:opus,b=claude:sonnet (default: all that are signed in).
                         You can change the team in the Lead view while it runs. That stays, until you give another list here
  --budget-cost <n>, --budget-tokens <n>, --budget-minutes <n>, --per day|week
                         What it may use before it rests until the next day or week (default: whatever your plans give)
  --test <command>       How to run the repo's tests, when it can't find that out (--setup <command>: what a clean copy needs first)
  --base <branch>        Where finished work goes (default: the repo's main branch)
  --rounds on|off        Whether the lead brings finished rounds there itself, from its own branch, after a final review (default: on)
  --key <KEY>            The project's key on the board (default: made from the folder's name)
  --looks <n>            How often it looks for evidence before it chooses (default: 3)
  --url <url>            A board that runs somewhere else
  --keep-running         Go on in the background without this window, and start again at login (macOS)
  --stay-awake           Don't let the Mac go to sleep by itself while the lead runs. Without this, it rests while the Mac sleeps
  --stop-board           Stop the board that this command started

npm run lead -- --status            Whether it runs, what it is doing, and what needs you
npm run lead -- --stop [folder]     Stop it for good: now, and at login
npm run lead -- --email             Send the daily update to you, through your own email account. --email off ends it`);
}

async function main() {
  outliveReader();
  const opts = parseLeadArgs();
  if (opts.stopBoard) {
    console.log((await stopBoard()) ? 'The board is stopped. Everything on it is kept.' : 'This command has no board running.');
    return 0;
  }
  if (opts.help) return usage(), 0;
  if (opts.status) return leadStatus();
  if (opts.stop) return stopLead(opts);
  const terminal = process.stdin.isTTY && process.stdout.isTTY;
  // hidden: what is typed isn't shown.
  const askFor = (hidden) => async (question) => {
    if (hidden) process.stdout.write(question);
    const output = hidden ? new Writable({ write: (chunk, encoding, done) => done() }) : process.stdout;
    const rl = readline.createInterface({ input: process.stdin, output, terminal: true });
    // Ctrl-C there ends the command, as anywhere else.
    rl.on('SIGINT', () => (console.log(), process.exit(130)));
    try {
      return await rl.question(hidden ? '' : question);
    } finally {
      rl.close();
      if (hidden) console.log();
    }
  };
  if (opts.email) return email(opts.email, terminal ? { ask: askFor(false), askHidden: askFor(true) } : {});
  if (!opts.folder) return usage(), 1;
  const state = { stopping: false };
  const stop = new AbortController();
  let working = false;
  let asked = false; // By whoever updates the board (update-board.js), and not by the person.
  let next = null; // The program that took over from this one after that.
  onStop(['SIGINT', 'SIGTERM', 'SIGHUP'], async (signal, again) => {
    // Ctrl-C reaches both by itself.
    if (next) return signal === 'SIGINT' ? undefined : next.kill(signal);
    state.stopping = true;
    if (again || !working || signal !== 'SIGINT') {
      stopNow(stop);
      // Nothing to hand back yet, only a copy to remove that the tests ran in.
      if (!working) setTimeout(() => process.exit(1), 1500);
      return;
    }
    asked = await askedToFinish(FILES);
    console.log(`\n${asked ? 'The board gets a new version. The lead lets the turns end that are running, waits for that, and then goes on.' : 'Stopping after the turns that are running.'} Ctrl-C ${asked ? 'to stop it instead' : 'again to stop now'}.`);
  });
  // The board is away for a moment then, and what the lead itself runs is exchanged too.
  await afterUpdate(FILES, { said: () => console.log('The board gets a new version now. The lead starts after that.'), signal: stop.signal });
  const deps = { state, signal: stop.signal, run: (...args) => ((working = true), runAgents(...args)) };
  let code = 1;
  let at = opts;
  if (opts.background) code = await keepLead(opts, deps);
  else {
    // One that goes on in its window after an update wasn't started by anybody who watches (goOn).
    const out = await startLead(opts, { ...deps, ask: terminal ? askFor(false) : null, pause: terminal ? 5 : 0, watched: Boolean(terminal && !wentOn()) });
    if (out.already || out.kept) return out.undone ? 1 : 0;
    code = out.ended.every((e) => ['missing', 'refused', 'broken'].includes(e.ended)) ? 1 : 0;
    at = out;
  }
  if (!asked || stop.signal.aborted) return code;
  working = false;
  outOfTheWay(at);
  await afterUpdate(FILES, { signal: stop.signal });
  return stop.signal.aborted ? code : goOn((child) => (next = child));
}

// So that whoever updates the board sees that this lead has finished its turns, and goes on by itself.
export function outOfTheWay({ key, url }, files = FILES) {
  const file = leadFile(files, url, key);
  writeJson(file, { ...readJson(file), waits_for_update: process.pid });
}

// Goes on in the same window as the version that is there now. This program still has the old one in memory, so it only stays to wait for the
// other, and starts it once more after the next update.
const START_AGAIN = 79;
const wentOn = () => process.env.KANBAN_LEAD_IN === String(process.ppid);
async function goOn(started) {
  if (wentOn()) return START_AGAIN;
  for (;;) {
    const child = spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], { stdio: 'inherit', env: { ...process.env, KANBAN_LEAD_IN: String(process.pid) } });
    started(child);
    const code = await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', (ended) => resolve(ended ?? 1));
    });
    if (code !== START_AGAIN) return code;
  }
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
