#!/usr/bin/env node
// The host runner. The board never runs anything, so this process does the part agents can't be trusted to
// report on themselves: it runs a project's checks on the exact commit an agent submitted, in a clean
// checkout, and lands accepted work on the base branch once the checks pass on the merged result.
//
//   npm run runner                     every project that asks for it
//   npm run runner -- APP              one project
//   npm run runner -- APP --enable     also switch verification and the merge queue on for it
//
// A board that doesn't have the code itself reads it through here: list the projects and their folders in repos.json (see
// scripts/repos.js). The runner asks the board for questions, so nothing has to be able to reach this machine.
//
// It runs the commands in your project settings and the code your agents wrote, as you. Give it the same
// trust you'd give the agents. It never touches your uncommitted work. It pushes only for a project with pull requests switched on:
// accepted work, to the task's own branch on "origin", never with force and never to the base branch.
//
// Zero dependencies: Node >= 22 built-ins only.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { GitReader } from '../src/git.js';
import { withoutKeys } from '../src/keys.js';
import { ReadRefused, answerRead } from '../src/repo-reads.js';
import { namedIn, nameReader, OTHER_PROJECT, patchReader, placeOf, plainWord, privateFinder } from '../src/private.js';
import { cleaned, forHost, gitHost, quiet, roundBody } from '../src/pull-request.js';
import { signedHeaders } from '../src/runner-auth.js';
import { afterAwake } from './awake.js';
import { boardFetch, boardIsAway, rest } from './board-fetch.js';
import { compareFailures, failedForGood, failedTests } from './failed-tests.js';
import { readJson, readText } from './files.js';
import { CERT_FIX, HOSTS, HostTrouble, hostKind, parseRemote } from './git-hosts.js';
import { sendUpdates } from './mailer.js';
import { followMain } from './deliver.js';
import { endGroup, isStill, newProcess, onStop, outliveReader, thisProcess } from './processes.js';
import { loadRepos, parseRepo } from './repos.js';
import { createPlaces, createScaler } from './runner-scale.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUTPUT_KEEP = 64 * 1024;
const OUTPUT_SENT = 4000;
// Names of failed tests that the board gets for one check.
const NAMES_SENT = 20;
const HEARTBEAT_MS = 20_000;
const LOCK_STALE_MS = 10 * 60_000;
// For what git does over the network: long, for a big repo on a slow line. The first question gets less, to notice a host that is gone.
const NETWORK_MS = 30 * 60_000;
const FIRST_MS = 60_000;
// What may be fetched by its id. It can come from another person's machine: not something git takes for an option.
const COMMIT_ID = /^[0-9a-f]{40,64}$/;
// How old the list of projects may be that says whose folder is on this machine.
const FOLDERS_MS = 5_000;
// The only kind of branch it ever pushes to (taskBranch in src/pull-request.js).
const TASK_BRANCH = /^kanban\/[a-z][a-z0-9]*-\d+$/;
// Questions about the repos answered at a time: each is a git process.
const READS_AT_ONCE = 6;
// Files that hold tests, to tell the reviewer when a change removes some.
const TEST_FILE = /(^|\/)(tests?|__tests__|specs?|e2e)\/|(^|[./_-])(test|spec)\.[a-z]+$|(^|\/)test_[^/]+\.py$|_test\.(go|py|rb|exs?)$/i;

// Values from this repo's .env, so the runner finds the same keys and port as docker compose.
export function readEnvFile(file) {
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return {};
  }
  const out = {};
  for (const line of raw.split('\n')) {
    const m = line.match(/^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}

export function parseRunnerArgs(argv = process.argv.slice(2), env = process.env, file = readEnvFile(path.join(REPO_ROOT, '.env'))) {
  const get = (name) => env[name] || file[name] || '';
  const opts = {
    projects: [],
    url: get('KANBAN_URL') || `http://localhost:${get('KANBAN_PORT') || 8080}`,
    apiKey: get('KANBAN_API_KEY') || env.API_KEY || '',
    runnerKey: get('KANBAN_RUNNER_KEY') || env.RUNNER_KEY || '',
    token: get('KANBAN_RUNNER_TOKEN'),
    directorKey: get('KANBAN_DIRECTOR_KEY') || env.DIRECTOR_KEY || '',
    name: 'runner',
    workDir: path.join(os.homedir(), '.cache', 'ai-kanban', 'runner'),
    checkTimeoutMinutes: 20,
    concurrency: null, // null = automatic (scripts/runner-scale.js)
    repos: {}, // project → folder: from --repo here, with those in reposFile once they are loaded
    reposFile: get('KANBAN_REPOS_FILE'),
    // Logins for pull requests, when not the git host's own program's. They stay here. ca: a company's own certificate authority.
    hosts: Object.fromEntries(['github', 'gitlab'].map((h) => [h, { token: get(`KANBAN_${h.toUpperCase()}_TOKEN`), url: get(`KANBAN_${h.toUpperCase()}_URL`), ca: get('KANBAN_CA_FILE') }])),
    // The account that the lead's daily update is sent with, if there is one (mailer.js).
    mailFile: get('KANBAN_MAIL_FILE') || path.join(REPO_ROOT, 'data', 'mail.json'),
    dataDir: path.join(REPO_ROOT, 'data'),
    enable: false,
    once: false,
    untilLoopEnds: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => argv[++i] ?? '';
    if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg === '--url') opts.url = next();
    else if (arg === '--api-key') opts.apiKey = next();
    else if (arg === '--runner-key') opts.runnerKey = next();
    else if (arg === '--token') opts.token = next();
    else if (arg === '--director-key') opts.directorKey = next();
    else if (arg === '--name') opts.name = next() || 'runner';
    else if (arg === '--work-dir') opts.workDir = path.resolve(next());
    else if (arg === '--check-timeout') opts.checkTimeoutMinutes = Math.max(0.01, Number(next()) || 20);
    else if (arg === '--concurrency') {
      const value = next();
      opts.concurrency = value === 'auto' ? null : Math.min(8, Math.max(1, Math.round(Number(value) || 1)));
    }
    else if (arg === '--repos-file') opts.reposFile = path.resolve(next());
    else if (arg === '--repo') {
      const [key, dir] = parseRepo(next());
      opts.repos[key] = dir;
    } else if (arg === '--enable') opts.enable = true;
    else if (arg === '--once') opts.once = true;
    else if (arg === '--until-loop-ends') opts.untilLoopEnds = true;
    else if (!arg.startsWith('-')) opts.projects.push(arg.toUpperCase());
    else throw new Error(`Unknown option: ${arg}`);
  }
  opts.url = opts.url.replace(/\/+$/, '');
  return opts;
}

// ------------------------------------------------------------------- identity

// The operating system's own id of this machine, or null. A host name isn't one: two machines can have the same.
function machineId() {
  try {
    if (process.platform === 'darwin') {
      const out = execFileSync('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] });
      return /"IOPlatformUUID" = "([^"]+)"/.exec(out)?.[1] ?? null;
    }
    return ['/etc/machine-id', '/var/lib/dbus/machine-id'].map((file) => readText(file).trim()).find(Boolean) ?? null;
  } catch {
    return null;
  }
}
let thisMachine;

// What the board compares to know that a run of the checks was on this machine, by this runner: {machine, runner}, or null when one of the two
// can't be said, and then every check runs. runner: made up once and kept in the work folder, so it lasts over a restart. machine: a hash, so
// that the id itself doesn't leave here. opts.machineId: instead of the system's, for tests.
export function identityOf(opts) {
  const id = opts.machineId === undefined ? (thisMachine ??= machineId()) : opts.machineId;
  if (!id) return null;
  const file = path.join(opts.workDir, 'runner-id');
  try {
    fs.mkdirSync(opts.workDir, { recursive: true });
    if (!fs.existsSync(file)) fs.writeFileSync(file, randomUUID(), { flag: 'wx' });
  } catch {
    // Another one that started at the same time made it, or the folder can't be written.
  }
  const runner = readText(file).trim();
  return runner ? { machine: createHash('sha256').update(`ai-kanban:${id}`).digest('hex'), runner } : null;
}

// ------------------------------------------------------------------- git

export class GitFailure extends Error {}

// Runs git without hooks, signing or prompts, so nothing in the repo's config runs or waits for a person. Messages come in UTF-8, whatever that config
// says, and each commit as it is: with `git replace` git would show another one in its place, and push the first.
const gitArgs = (cwd, args) => ['-C', cwd, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', '-c', 'i18n.logOutputEncoding=UTF-8', '-c', 'log.showSignature=false', ...args];
const gitEnv = (env) => ({ ...withoutKeys(), GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true', GIT_NO_REPLACE_OBJECTS: '1', ...env });

export function git(cwd, args, { allowFail = false, env = {}, timeout = 0, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile('git', gitArgs(cwd, args), { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout, env: gitEnv(env) }, (err, stdout, stderr) => {
      const out = { ok: !err, code: err ? err.code : 0, stdout: stdout.trimEnd(), stderr: `${String(stderr).trim()}${err?.killed ? `\nIt took longer than ${timeout / 1000} seconds.` : ''}`.trim() };
      if (err && !allowFail) reject(new GitFailure(`git ${args[0]} failed: ${out.stderr || out.stdout || err.message}`));
      else resolve(out);
    });
    if (input !== undefined) child.stdin.end(input);
  });
}

// The same for output of any size: handed on in blocks of whole lines as it comes, without the last end. Only "\n" ends a line: a binary file holds lone "\r"
// too. end: '\0' where git ends each piece with that (-z). none: the exit code that says there was nothing to find. encoding: null gives the bytes as they come.
function gitBlocks(cwd, args, onBlock, { none = 0, input, end = '\n', encoding = 'utf8' } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', gitArgs(cwd, args), { env: gitEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    let parts = [];
    let stderr = '';
    let failed = null;
    const hand = (block) => {
      try {
        if (!failed) onBlock(block);
      } catch (err) {
        failed = err;
        child.kill();
      }
    };
    if (encoding) child.stdout.setEncoding(encoding);
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (!encoding) return hand(chunk);
      const at = chunk.lastIndexOf(end);
      if (at === -1) return parts.push(chunk);
      hand(parts.join('') + chunk.slice(0, at));
      parts = [chunk.slice(at + 1)];
    });
    child.stderr.on('data', (chunk) => (stderr = `${stderr}${chunk}`.slice(-4000)));
    child.on('error', reject);
    // It may end before it has read everything.
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
    child.on('close', (code) => {
      if (!failed && code !== 0 && code !== none) failed = new GitFailure(`git failed: ${stderr.trim() || `exit ${code}`}`);
      if (parts.join('')) hand(parts.join(''));
      if (failed) reject(failed);
      else resolve();
    });
  });
}
const gitLines = (cwd, args, onLine, opts = {}) => gitBlocks(cwd, args, (block) => block.split(opts.end ?? '\n').forEach(onLine), opts);

// Reads these objects one after the other: onObject(sha, bytes). What isn't there, such as the commit of a submodule, is left out.
async function readObjects(repo, shas, onObject) {
  if (!shas.length) return;
  let held = [];
  let size = 0;
  let next = null;
  const take = (bytes) => {
    const all = held.length ? Buffer.concat([...held, bytes]) : bytes;
    let at = 0;
    for (;;) {
      if (!next) {
        const end = all.indexOf(10, at);
        if (end === -1) break;
        const [sha, , length] = all.toString('utf8', at, end).split(' ');
        at = end + 1;
        if (length !== undefined) next = { sha, length: Number(length) };
      } else {
        if (all.length - at < next.length + 1) break;
        onObject(next.sha, all.subarray(at, at + next.length));
        at += next.length + 1;
        next = null;
      }
    }
    held = at < all.length ? [all.subarray(at)] : [];
    size = all.length - at;
  };
  await gitBlocks(repo, ['cat-file', '--batch'], (bytes) => {
    // A large one comes in many pieces, which are only put together once it is there.
    if (next && size + bytes.length < next.length + 1) {
      held.push(bytes);
      size += bytes.length;
    } else take(bytes);
  }, { input: shas.map((sha) => `${sha}\n`).join(''), encoding: null });
}

const revParse = async (cwd, ref) => {
  const out = await git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { allowFail: true });
  return out.ok ? out.stdout : null;
};

// `git worktree` reads all worktrees of the repo, and gives up on one that another job or an agent is just making. It has changed nothing then,
// so it is asked again.
async function gitWorktree(repo, args) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await git(repo, ['worktree', ...args]);
    } catch (err) {
      if (attempt >= 6 || !/worktrees[/\\][^/\\]+[/\\]commondir/.test(err.message)) throw err;
      await rest(50 * attempt);
    }
  }
}

const worktrees = async (repo) =>
  (await gitWorktree(repo, ['list', '--porcelain'])).stdout.split('\n\n').map((block) => {
    const get = (key) => block.match(new RegExp(`^${key} (.*)$`, 'm'))?.[1] ?? null;
    return { path: get('worktree'), branch: get('branch') };
  });

// Makes git forget one worktree whose folder is gone. `git worktree prune` would also forget the person's own ones, on a drive that just isn't
// connected.
export async function forgetWorktree(repo, dir) {
  const common = (await git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { allowFail: true })).stdout;
  const all = path.join(common, 'worktrees');
  const same = [dir, real(dir)].map((d) => path.join(d, '.git'));
  let names = [];
  try {
    if (common) names = fs.readdirSync(all);
  } catch (err) {
    // Git removes the folder with the last worktree in it, which may be that of another job that ends at the same moment.
    if (err.code !== 'ENOENT') throw err;
  }
  for (const name of names) {
    if (same.includes(readText(path.join(all, name, 'gitdir')).trim())) fs.rmSync(path.join(all, name), { recursive: true, force: true });
  }
}
// Of a folder that may be gone: then of the one it was in.
const real = (dir) => {
  try {
    return fs.realpathSync(dir);
  } catch {
    const up = path.dirname(dir);
    return up === dir ? dir : path.join(real(up), path.basename(dir));
  }
};

// Folders that are in use now. What runs in one is written down next to it, for whoever clears up after a program that was killed.
const inUse = new Set();
const notesOf = (dir) => `${dir}.json`;

// Checks a commit out in a folder of its own, runs fn in it, and removes it again.
export async function withCheckout(repo, commit, workDir, label, fn) {
  fs.mkdirSync(workDir, { recursive: true });
  const dir = fs.mkdtempSync(path.join(workDir, `${label}-${process.pid}-`));
  inUse.add(dir);
  try {
    await gitWorktree(repo, ['add', '--detach', '--force', dir, commit]);
    return await fn(dir);
  } finally {
    await removeCheckout(repo, dir);
  }
}

async function removeCheckout(repo, dir) {
  inUse.delete(dir);
  await git(repo, ['worktree', 'remove', '--force', dir], { allowFail: true });
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(notesOf(dir), { force: true });
  await forgetWorktree(repo, dir);
}

// Clears up after a program that was killed: its folders, and what still runs in them.
export async function sweepCheckouts(workDir) {
  for (const name of fs.existsSync(workDir) ? fs.readdirSync(workDir) : []) {
    const pid = Number(/^[a-z]+-(\d+)-\w+$/.exec(name)?.[1]);
    const dir = path.join(workDir, name);
    if (!pid || inUse.has(dir) || (await isStill({ pid }))) continue;
    const runs = readJson(notesOf(dir));
    const left = runs?.started && (await isStill(runs)) ? await endGroup(runs.pid) : null;
    if (left) console.error(left);
    // "gitdir: <repo>/.git/worktrees/<name>"
    const repo = /^gitdir: (.*)[/\\]worktrees[/\\][^/\\]+$/m.exec(readText(path.join(dir, '.git')))?.[1];
    if (repo && fs.existsSync(repo)) await removeCheckout(repo, dir);
    else for (const gone of [dir, notesOf(dir)]) fs.rmSync(gone, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- checks

// The checks run code that agents wrote: it gets none of the board's keys.
export function childEnv(env = process.env) {
  const out = { ...env, CI: '1' };
  for (const key of Object.keys(out)) {
    if (/^(KANBAN_|API_KEY$|DIRECTOR_KEY$|RUNNER_KEY$|GIT_DIR$|GIT_WORK_TREE$|GIT_INDEX_FILE$|NODE_TEST_CONTEXT$)/.test(key)) delete out[key];
  }
  return out;
}

// Runs a command to its end, or ends it at the timeout or when `signal` says so. Either way it is over only once all that it had started is
// gone. If that can't be done, the last line of the output says what is left.
// onOutput: gets all of the output as it comes, of which only the end is returned: (chunk, "out" or "err").
export function runCommand(command, cwd, { timeoutMs, signal, onOutput } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    let output = '';
    let timedOut = false;
    // Its own process group, so a timeout also ends what the command started.
    const child = spawn('/bin/sh', ['-c', command], { cwd, env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    if (child.pid && inUse.has(cwd)) fs.writeFileSync(notesOf(cwd), JSON.stringify(newProcess(child.pid)));
    let ending = null;
    const end = () => (ending ??= child.pid ? endGroup(child.pid) : Promise.resolve(null));
    // What can't be ended may never exit, and nobody waits for that.
    const cutOff = () => end().then((left) => left && done(null));
    const limit = afterAwake(timeoutMs, () => {
      timedOut = true;
      cutOff();
    });
    signal?.addEventListener('abort', cutOff, { once: true });
    const keep = (chunk) => {
      output = (output + chunk).slice(-OUTPUT_KEEP);
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    if (onOutput) for (const [name, stream] of [['out', child.stdout], ['err', child.stderr]]) stream.on('data', (chunk) => onOutput(chunk, name));
    let over = false;
    const done = async (code, error) => {
      if (over) return;
      over = true;
      const duration = Date.now() - started;
      limit.clear();
      signal?.removeEventListener('abort', cutOff);
      const left = await end();
      resolve({
        passed: code === 0 && !timedOut,
        ...(Number.isInteger(code) && { exit_code: code }),
        ...(timedOut && { timed_out: true }),
        duration_ms: duration,
        output_tail: [output, error?.message, left].filter((text, i) => !i || text).join('\n'),
      });
    };
    child.on('error', (error) => done(null, error));
    // "exit", not "close": a background process the check left behind may hold the pipes open.
    child.on('exit', (code) => setTimeout(() => done(code), 50));
  });
}

const timeoutMsOf = (opts) => (opts.checkTimeoutMinutes > 0 ? Math.round(opts.checkTimeoutMinutes * 60_000) : null);
const limits = (opts) => ({ timeoutMs: opts.checkTimeoutMinutes * 60_000, signal: opts.signal });

// Runs the setup command in a checkout. Returns how it failed, or null.
async function setUp(job, dir, opts, log) {
  if (!job.setup_command) return null;
  log(`setup: ${job.setup_command}`);
  const setup = await runCommand(job.setup_command, dir, limits(opts));
  return setup.passed ? null : setup;
}

// failed_tests: the tests it says have failed, where its output names them.
async function runCheck({ name, command }, dir, opts, log) {
  const tests = failedTests(dir);
  const result = await runCommand(command, dir, { ...limits(opts), onOutput: tests.read });
  log(`${name}: ${result.passed ? 'passed' : result.timed_out ? 'timed out' : 'FAILED'} (${(result.duration_ms / 1000).toFixed(1)} s)`);
  const failed = result.passed ? [] : tests.names();
  return { name, ...result, ...(failed.length && { failed_tests: failed }) };
}

// Runs the setup and every check in a checkout. A broken setup fails every check that needed it, with not_run: the check itself never ran.
async function runChecks(job, dir, opts, log) {
  const results = [];
  if (!job.checks.length) return results;
  // Stopped, nothing more is started. It throws: checks that didn't all run must not count as passed.
  const goOn = () => {
    if (opts.signal?.aborted) throw new Error('The runner was stopped.');
  };
  goOn();
  const broken = await setUp(job, dir, opts, log);
  if (broken) return job.checks.map((c) => ({ ...broken, name: c.name, not_run: true, output_tail: `The setup command failed (${job.setup_command}), so this didn't run.\n${broken.output_tail}` }));
  for (const check of job.checks) {
    goOn();
    results.push(await runCheck(check, dir, opts, log));
  }
  return results;
}

// Runs all checks of a job with run() and returns their results. What failed beside other checks is no verdict: the two may want the same port,
// or the computer had too much to do. So all of them run once more with nothing beside them, and only that counts. What failed the first time
// has that as `beside_others`. After any failure nothing starts beside this job any more, so what it does next to judge the failure runs alone too.
// opts.company: who runs beside it. Without it, nobody does.
async function judge(run, { company }, log) {
  const first = await run();
  const failed = first.filter((c) => !c.passed);
  if (!failed.length || !company) return first;
  const ran = company.most();
  if (ran > 1) log(`${failed.map((c) => c.name).join(', ')} failed beside other checks, which is no verdict: all of them run again once nothing else does`);
  if (!(await company.leave())) throw new Error('The runner was stopped.');
  if (ran < 2) return first;
  const again = await run();
  for (const c of again) {
    const { name, output_tail: _, not_run, rerun, ...was } = failed.find((f) => f.name === c.name) ?? {};
    if (name) c.beside_others = was;
  }
  const clash = again.find((c) => c.passed && c.beside_others);
  if (clash) company.clashed(ran, clash.name);
  return again;
}

// Runs the checks that failed on a commit once more, in a new checkout, and notes on each how that went (`rerun`). For a submission they stay
// failed: it only tells the agent and the board whether the same commit can also pass. A merge, a lead's round and the base branch pass when all
// of them pass now (stillFails), and the board says so. One that timed out would take as long again, and one that failed beside others before, or already has a second run, has run
// twice. Whatever goes wrong in here says nothing about the work, so the first results stand as they are.
// commit: what they failed on. label: of the new checkout.
async function runAgain(job, failed, { commit, label }, opts, log) {
  const again = failed.filter((c) => !c.timed_out && !c.not_run && !c.beside_others && !c.rerun);
  const stopped = () => Boolean(opts.signal?.aborted);
  if (!again.length || stopped()) return;
  log(`running again on the same commit: ${again.map((c) => c.name).join(', ')}`);
  try {
    await withCheckout(job.repo_path, commit, opts.workDir, label, async (dir) => {
      if (stopped()) return;
      if (await setUp(job, dir, opts, log)) throw new Error('the setup command failed this time');
      for (const result of again) {
        if (stopped()) return;
        const { name, output_tail: _, ...rerun } = await runCheck(job.checks.find((c) => c.name === result.name), dir, opts, log);
        // One that was cut off has no result.
        if (!stopped()) result.rerun = rerun;
      }
    });
  } catch (err) {
    if (!stopped()) log(`the checks couldn't be run again: ${err.message}`);
  }
}

// Whether a check of a merge, a round or the base branch failed for good: a second run on the same files that passes counts.
const stillFails = (c) => !c.passed && !c.rerun?.passed;

// Test files the change made smaller or deleted: a common way to make a check "pass".
export async function testChanges(repo, from, to) {
  const out = await git(repo, ['diff', '--numstat', '--no-renames', `${from}..${to}`], { allowFail: true });
  const gone = await git(repo, ['diff', '--name-only', '--diff-filter=D', '--no-renames', `${from}..${to}`], { allowFail: true });
  const deleted = new Set(gone.stdout.split('\n').filter(Boolean));
  return out.stdout
    .split('\n')
    .map((line) => line.split('\t'))
    .filter(([added, removed, file]) => file && TEST_FILE.test(file) && Number(removed) > Number(added))
    .map(([added, removed, file]) => ({ file, added: Number(added) || 0, removed: Number(removed) || 0, ...(deleted.has(file) && { deleted: true }) }));
}

// Runs the checks on what is about to land, a merge or a lead's round, once nothing of this runner runs beside them: a check can also pass on
// what another job has started, such as its server. So no failure comes from what runs beside it either (see judge).
async function checksAlone(job, dir, opts, log) {
  if (job.checks.length && opts.company && !(await opts.company.leave())) throw new Error('The runner was stopped.');
  return runChecks(job, dir, opts, log);
}

// Which of the failed checks also fail on the base branch, so the work waits until that is repaired. The same check is not enough: where the output
// names the failed tests, one that fails with this work has to fail there too (compareFailures). What this work breaks itself shows once the base
// branch is good again. One failure there may be chance, so it runs there once more. Notes on each check how it went there (`on_base`), and that it is the base's own failure (`fails_on_base`), or passed there when
// run again (`base_failed_first`), or fails there on something else, with the tests that only fail with this work (`only_here`).
async function brokenOnBase(job, baseSha, failed, opts, log) {
  if (!job.compare_base || !failed.length) return [];
  log(`checking whether ${job.base_branch} fails too`);
  const names = new Set(failed.map((c) => c.name));
  const theirs = { ...job, checks: job.checks.filter((c) => names.has(c.name)) };
  const results = await withCheckout(job.repo_path, baseSha, opts.workDir, 'base', (dir) => runChecks(theirs, dir, opts, () => {}));
  await runAgain(theirs, results.filter(stillFails), { commit: baseSha, label: 'base' }, opts, log);
  const broken = [];
  for (const c of failed) {
    const there = results.find((r) => r.name === c.name && !r.passed);
    if (!there) continue;
    const { name, not_run: _, ...ran } = there;
    c.on_base = { ...ran, failed_tests: failedForGood(there).slice(0, NAMES_SENT) };
    const { same, only_here: onlyHere } = compareFailures(c, there);
    if (!stillFails(there)) c.base_failed_first = true;
    else if (same) {
      c.fails_on_base = true;
      broken.push(name);
    } else {
      if (onlyHere.length) c.only_here = onlyHere.slice(0, NAMES_SENT);
      log(`${job.base_branch} fails ${name} too, but not in the same way`);
    }
  }
  return broken;
}

// What the board gets of a check: not every failed test, which can be thousands, and no more output than it keeps. It refuses a result that is
// too large, and then nobody would learn how the checks went.
const forBoard = ({ failed_tests: _, ...run }) => ({
  ...run,
  ...(run.output_tail && { output_tail: run.output_tail.slice(-OUTPUT_SENT) }),
  ...(run.rerun && { rerun: forBoard(run.rerun) }),
  ...(run.beside_others && { beside_others: forBoard(run.beside_others) }),
  ...(run.on_base && { on_base: { ...forBoard(run.on_base), failed_tests: run.on_base.failed_tests } }),
});

// ------------------------------------------------------------------ jobs

async function verify(job, opts, log) {
  const repo = job.repo_path;
  const baseSha = await revParse(repo, job.base_branch);
  // A base branch that is behind the one the team merges into can't be blamed for anything.
  if (!(await hasLanded(job, baseSha))) job = { ...job, compare_base: false };
  const checks = await judge(() => withCheckout(repo, job.commit, opts.workDir, 'verify', (dir) => runChecks(job, dir, opts, log)), opts, log);
  const failed = checks.filter((c) => !c.passed);
  if (failed.length) {
    await runAgain(job, failed, { commit: job.commit, label: 'verify' }, opts, log);
    // What can pass on this commit doesn't come from a broken base branch.
    const canPass = failed.every((c) => c.rerun?.passed);
    const broken = baseSha && !canPass ? await brokenOnBase(job, baseSha, failed, opts, log) : [];
    // Only when every failure is the base's own: one failure of its own is enough to send the work back.
    return { status: 'failed', checks, base_sha: baseSha, ...(broken.length === failed.length && { base_broken: broken }) };
  }
  const from = baseSha && (await git(repo, ['merge-base', baseSha, job.commit], { allowFail: true })).stdout;
  return { status: 'passed', checks, base_sha: baseSha, test_changes: from ? await testChanges(repo, from, job.commit) : [] };
}

async function checkBase(job, opts, log) {
  const baseSha = await revParse(job.repo_path, job.base_branch);
  if (!baseSha) return { status: 'failed', checks: [], message: `The base branch ${job.base_branch} doesn't exist.` };
  const checks = await judge(() => withCheckout(job.repo_path, baseSha, opts.workDir, 'base', (dir) => runChecks(job, dir, opts, log)), opts, log);
  // One failure by chance would make an urgent task that all other work waits for.
  await runAgain(job, checks.filter(stillFails), { commit: baseSha, label: 'base' }, opts, log);
  return { status: checks.some(stillFails) ? 'failed' : 'passed', checks, base_sha: baseSha };
}

// Whether this machine's base branch has what another machine merged last.
const hasLanded = async (job, base) => !job.landed || (Boolean(base) && (await isAncestor(job.repo_path, job.landed, base)));

// What this machine lacks for a job, or null. Another machine may have it.
async function lacking(job, opts, log) {
  const repo = job.repo_path;
  if (job.commit && !(await revParse(repo, job.commit))) {
    // Somebody may have pushed it to the git host the project uses.
    if (job.git_host && COMMIT_ID.test(job.commit)) await fromHost(job, [job.commit], opts).catch((err) => log(`couldn't fetch ${job.commit.slice(0, 10)}: ${err.message}`));
    if (!(await revParse(repo, job.commit))) return { status: 'not_here', lacks: 'commit', checks: [], message: `Commit ${job.commit} isn't in ${repo}.` };
  }
  if (['merge', 'base'].includes(job.kind) && !(await hasLanded(job, await revParse(repo, job.base_branch)))) {
    return { status: 'not_here', lacks: 'base', checks: [], message: `${job.base_branch} in ${repo} doesn't have ${job.landed}, which another machine merged last.` };
  }
  return null;
}

// Gets refs or commits from the project's git host: {repo_path, git_host}.
export async function fromHost(job, refs, opts = {}) {
  const remote = await git(job.repo_path, ['remote', 'get-url', 'origin'], { allowFail: true });
  if (!remote.ok || !Object.hasOwn(HOSTS, job.git_host)) throw new Error('there is no git host to fetch from');
  const host = await HOSTS[job.git_host].connect(remote.stdout, { ...opts.hosts?.[job.git_host], dir: job.repo_path });
  opts.secrets?.push(...host.secrets);
  await overNetwork(job.repo_path, host)(['fetch', '-q', '--no-tags', '--no-recurse-submodules', 'origin', ...refs]);
}

// With pull requests, the shared base branch is the git host's. Its copy here is as new as the last fetch. Checking the base itself needs a
// new one: what was fetched last may be long past, so without the git host that check waits.
async function hostBase(job, opts) {
  const name = job.base_branch.replace(/^origin\//, '');
  if (job.kind === 'base') {
    await fromHost(job, [`+refs/heads/${name}:refs/remotes/origin/${name}`], opts).catch((err) => {
      throw Object.assign(new Error(`${name} couldn't be fetched from the git host, so it isn't checked: ${err.message}`), { held: true, fix: err.fix });
    });
  }
  return (await revParse(job.repo_path, `origin/${name}`)) ? `origin/${name}` : job.base_branch;
}

// One merge at a time per repo, even with several runners on it.
async function withRepoLock(repo, fn) {
  const common = (await git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).stdout;
  const lock = path.join(common, 'ai-kanban-merge.lock');
  // Left by a runner that was killed: its process is gone, or, when it ran on another machine or in a container, nothing has touched it.
  try {
    const { host, ...by } = readJson(lock) ?? {};
    if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS || (host === os.hostname() && !(await isStill(by)))) fs.rmSync(lock, { force: true });
  } catch {}
  try {
    fs.writeFileSync(lock, JSON.stringify({ ...thisProcess(), host: os.hostname() }), { flag: 'wx' });
  } catch {
    return { status: 'retry', busy: true, checks: [], message: 'Another runner is merging into this repo.' };
  }
  const beat = setInterval(() => fs.utimesSync(lock, new Date(), new Date()), 60_000);
  try {
    return await fn();
  } finally {
    clearInterval(beat);
    fs.rmSync(lock, { force: true });
  }
}

// What git keeps in its folder while somebody is in the middle of something, and what that is.
const UNDER_WAY = [['rebase-merge', 'rebase'], ['rebase-apply/applying', 'am'], ['rebase-apply', 'rebase'], ['MERGE_HEAD', 'merge'], ['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert']];

// Where the base branch is checked out: {path, doing}. doing: what a person has begun there and not finished. While they rebase it, git calls
// no branch checked out, and still needs it to stay where it is.
async function homeOf(repo, branch) {
  const ref = `refs/heads/${branch}`;
  for (const w of await worktrees(repo)) {
    if (w.branch && w.branch !== ref) continue;
    const dir = (await git(w.path, ['rev-parse', '--absolute-git-dir'], { allowFail: true })).stdout;
    if (!dir) continue;
    const doing = UNDER_WAY.find(([name]) => fs.existsSync(path.join(dir, name)))?.[1] ?? null;
    if (w.branch || ['rebase-merge', 'rebase-apply'].some((d) => readText(path.join(dir, d, 'head-name')).trim() === ref)) return { path: w.path, doing };
  }
  return null;
}

// What lies in a place on the disk, a link as itself, or null. Also null where a folder above it is a file now.
function entryAt(place) {
  try {
    return fs.lstatSync(place);
  } catch (err) {
    if (['ENOENT', 'ENOTDIR'].includes(err.code)) return null;
    throw err;
  }
}

// Everything in a folder. A repo of its own in there counts as one thing.
function filesIn(home, folder) {
  const there = fs.readdirSync(path.join(home, folder), { withFileTypes: true });
  if (there.some((e) => e.name === '.git')) return [folder];
  return there.flatMap((e) => (e.isDirectory() ? filesIn(home, `${folder}/${e.name}`) : [`${folder}/${e.name}`]));
}

// What lies where a merge puts a new file, or where one of its folders goes, and doesn't go away with it. known: the files in git that the
// merge changes. as: how this disk tells names apart.
function inPlaceOf(home, file, known, as) {
  const look = (f) => entryAt(path.join(home, f));
  const parts = file.split('/');
  for (let i = 1; i <= parts.length; i++) {
    const place = parts.slice(0, i).join('/');
    const there = look(place);
    if (!there) return [];
    if (there.isDirectory()) continue;
    // It may be one that the merge takes away. On most Macs, Readme.md is found as README.md too.
    const same = (f) => f.toLowerCase() === place.toLowerCase() && look(f)?.ino === there.ino;
    return known.some(same) ? [] : [place];
  }
  const gone = new Set(known.map(as));
  return filesIn(home, file).filter((f) => !gone.has(as(f)));
}

const above = (file) => file.split('/').slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join('/'));
// Whether a file is only missing: moved away, or deleted. Not where a file or a link of theirs now stands where one of its folders was.
const onlyMissing = (home, file) => !entryAt(path.join(home, file)) && above(file).every((d) => entryAt(path.join(home, d))?.isDirectory() !== false);
const few = (list) => `${list.slice(0, 5).join(', ')}${list.length > 5 ? ` and ${list.length - 5} more` : ''}`;
const listOf = async (dir, ...args) => (await git(dir, args)).stdout.split('\0').filter(Boolean);

// Files that git was told to look away from, and that aren't as they were committed. "S": skip-worktree. A small letter: assume-unchanged.
async function hiddenWork(dir, among = () => true) {
  // "h 100644 <sha> 0", a tab, the file. 160000: a submodule.
  const hidden = (await listOf(dir, 'ls-files', '-z', '-v', '-s'))
    .filter((l) => /^[Sa-z] /.test(l))
    .map((l) => ({ f: l.slice(l.indexOf('\t') + 1), submodule: l.slice(2, 8) === '160000' }))
    .filter(({ f }) => among(f) && fs.existsSync(path.join(dir, f)));
  const theirs = [];
  for (const { f, submodule } of hidden) {
    const place = path.join(dir, f);
    // Of a submodule, the commit that is checked out in it. Where it isn't fetched, none is, and git would answer for the repo around it.
    const folder = submodule && entryAt(place)?.isDirectory();
    if (folder && !entryAt(path.join(place, '.git'))) continue;
    const [here, known] = await Promise.all([
      git(folder ? place : dir, folder ? ['rev-parse', 'HEAD'] : ['hash-object', '--', f], { allowFail: true }),
      git(dir, ['rev-parse', `HEAD:${f}`], { allowFail: true }),
    ]);
    if (here.stdout !== known.stdout) theirs.push(f);
  }
  return theirs;
}

// What is lost when a submodule's folder is deleted, as [kind, place]. A file that isn't in a commit, ignored or not, but not one that is
// missing: that is how it looks once somebody has moved their work away. And when its .git folder is in there too, what is staged, and commits
// that no remote has. After `git submodule add` those are in the .git folder of the repo around it, and stay. git says nothing of all that when
// it is asked about the repo around it. top: the submodule whose folder goes, with those inside it.
async function lostWith(home, sub, top = sub) {
  const dir = path.join(home, sub);
  if (!entryAt(dir)?.isDirectory()) return [];
  if (!fs.readdirSync(dir).includes('.git')) return filesIn(home, sub).map((f) => ['file', f]); // not fetched here
  const onDisk = fs.realpathSync.native; // big and small letters too
  try {
    const [store, root] = (await git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel'])).stdout.split('\n');
    if (onDisk(root) !== onDisk(dir)) throw new Error('That was the answer of the repo around it.');
    const [status, hidden, index] = await Promise.all([
      listOf(dir, 'status', '--porcelain', '-z', '--no-renames', '--untracked-files=all', '--ignored', '--ignore-submodules=dirty'),
      hiddenWork(dir),
      listOf(dir, 'ls-files', '-z', '-s'),
    ]);
    const here = status.map((l) => l.slice(3)).filter((f) => entryAt(path.join(dir, f)));
    const lost = [...new Set([...here, ...hidden])].map((f) => ['file', `${sub}/${f}`]);
    const goes = onDisk(store).startsWith(onDisk(path.join(home, top)) + path.sep);
    if (goes && status.some((l) => /^[MTA]/.test(l))) lost.push(['staged', sub]);
    if (goes && (await git(dir, ['rev-list', '--max-count=1', '--all', '--not', '--remotes'])).stdout) lost.push(['commits', sub]);
    for (const l of index.filter((l) => l.startsWith('160000 '))) lost.push(...(await lostWith(home, `${sub}/${l.slice(l.indexOf('\t') + 1)}`, top)));
    return lost;
  } catch {
    return [['unread', sub]];
  }
}

// Why the merge can't be brought to where the base branch is checked out, as {message, fix}, or null: somebody is in the middle of something
// there, or has work in a place that it would change. That is what is changed or staged and not committed, also when git was told to look away
// from it, or what git doesn't know. A place is taken by a file, and by the folders above it. Git itself would drop some of that without a word.
async function inTheWay(job, baseSha, mergedSha) {
  const home = await homeOf(job.repo_path, job.base_branch);
  if (!home) return null;
  if (home.doing) return { message: `Somebody is in the middle of a ${home.doing} of ${job.base_branch} in ${home.path}`, fix: `Finish it, or end it with git ${home.doing} --abort. The merge is tried again by itself.` };
  const list = (...args) => listOf(home.path, ...args);
  const [raw, edited, staged] = await Promise.all([
    list('diff', '-z', '--raw', '--no-renames', '--ignore-submodules=none', baseSha, mergedSha),
    list('diff', '-z', '--name-only', '--no-renames', 'HEAD'),
    list('diff', '-z', '--cached', '--name-only', '--no-renames', 'HEAD'),
  ]);
  // ":100644 120000 <sha> <sha> T", then the file. 000000: there is none, 160000: a submodule.
  const changes = raw.flatMap((l, i) => (i % 2 ? [] : [{ file: raw[i + 1], was: l.slice(1, 7), is: l.slice(8, 14) }]));
  const changed = changes.map((c) => c.file);
  // Most Macs take D and d for the same name, and an accent for the same in both of its spellings. git has looked which disk this is.
  const disk = (await git(home.path, ['config', '--type=bool', '--get-regexp', '^core\\.(ignorecase|precomposeunicode)$'], { allowFail: true })).stdout;
  const as = (f) => {
    const name = /precomposeunicode true/.test(disk) ? f.normalize('NFC') : f;
    return /ignorecase true/.test(disk) ? name.toLowerCase() : name;
  };
  const touched = new Set(changed.map(as));
  const folders = new Set(changed.flatMap(above).map(as));
  // A file or a link in place of a submodule, or of a folder above it. git deletes the submodule's folder then, whatever is in it. When a
  // submodule is only removed, or another one comes there, git leaves the folder.
  const put = new Set(changes.filter((c) => !['000000', '160000'].includes(c.is)).map((c) => as(c.file)));
  const replaced = changes.filter((c) => c.was === '160000' && [c.file, ...above(c.file)].some((f) => put.has(as(f)))).map((c) => c.file);
  // lostWith looks at the files in those. Of the submodule itself, only that another commit is checked out in it counts here.
  const apart = replaced.length ? await list('diff', '-z', '--name-only', '--no-renames', '--ignore-submodules=dirty', 'HEAD') : [];
  // A file that is only missing loses nothing: the merge brings it back, or takes it away too. So moving work away is enough. A deletion that
  // is meant is held once it is staged.
  const changedHere = edited.filter((f) => (!replaced.includes(f) || apart.includes(f)) && !onlyMissing(home.path, f));
  const theirs = [...changedHere, ...staged].filter((f) => touched.has(as(f)) || folders.has(as(f)) || above(f).some((d) => touched.has(as(d))));
  theirs.push(...(await hiddenWork(home.path, (f) => touched.has(as(f)))));
  const known = changes.filter((c) => c.was !== '000000').map((c) => c.file);
  for (const c of changes.filter((c) => c.was === '000000')) theirs.push(...inPlaceOf(home.path, c.file, known, as));
  const subs = [];
  const lost = [];
  for (const file of replaced) {
    const found = await lostWith(home.path, file);
    if (found.length) subs.push(file);
    lost.push(...found);
  }
  const within = new Set(subs.map(as));
  const files = [...new Map(theirs.reverse().map((f) => [as(f), f])).values()].filter((f) => !above(f).some((d) => within.has(as(d)))).sort();
  const why = [];
  const fix = [];
  if (files.length) {
    why.push(`there is work in ${few(files)} that isn't committed`);
    fix.push('Commit it, or move it away.');
  }
  if (subs.length) {
    const of = (kind) => lost.filter(([k]) => k === kind).map(([, place]) => place);
    const what = [...of('commits').map((f) => `commits in ${f} that no remote has`), ...of('staged').map((f) => `what is staged in ${f}`), ...of('unread').map((f) => `${f}, which git can't read`), ...of('file')];
    why.push(`the merge would delete the folder of the submodule${subs.length > 1 ? 's' : ''} ${few(subs)} there, with work in it that is nowhere else: ${few(what)}`);
    // Whoever does all of this isn't held up again by the same work.
    const steps = [of('file').length && 'move the files away', of('staged').length && 'unstage what is staged', of('commits').length && 'push every commit to a branch, also those of a stash or a tag'].filter(Boolean);
    const ways = [steps.join(' and '), 'move everything, with its .git, somewhere else and leave the folder empty'];
    fix.push(`In ${few(subs)}: ${ways.filter(Boolean).join(', or ')}.`);
  }
  if (why.length) return { message: [`${job.base_branch} is checked out in ${home.path}`, ...why].join(', and '), fix: [...fix, 'The merge is tried again by itself.'].join(' ') };
  // Whatever else git would refuse, such as a lock that a program left behind. This only asks.
  const asked = await git(home.path, ['read-tree', '-n', '-m', '-u', 'HEAD', mergedSha], { allowFail: true });
  return asked.ok ? null : refused(job, home, asked);
}
const refused = (job, home, out) => ({
  message: `Can't update ${job.base_branch} in ${home.path}: ${(out.stderr || out.stdout).split('\n').filter(Boolean).slice(0, 12).join('\n')}`,
  fix: `Put that right in ${home.path}. The merge is tried again by itself.`,
});

// Moves the base branch to the tested merge. Where it's checked out the files have to follow, so that goes
// through a fast-forward, which refuses rather than overwrite anyone's uncommitted work. Returns why it couldn't, or null.
async function land(job, baseSha, mergedSha, opts) {
  const ref = `refs/heads/${job.base_branch}`;
  const moved = { busy: true, message: `${job.base_branch} moved while the merge was being tested.` };
  if ((await revParse(job.repo_path, ref)) !== baseSha) return moved;
  // The checks took a while, and somebody may have begun something since.
  const theirs = await inTheWay(job, baseSha, mergedSha);
  if (theirs) return { held: true, ...theirs };
  // Another machine may have the job by now: its token was revoked, or it wasn't heard from. Without the board's word it doesn't land.
  if (opts.confirm && !(await opts.confirm())) return { busy: true, message: "The board didn't say that this merge is still wanted." };
  const home = await homeOf(job.repo_path, job.base_branch);
  if (home) {
    // Without their own settings for merges: with autostash, git would put back what they had staged as if they hadn't.
    const plain = ['-c', 'merge.autoStash=false', '-c', `branch.${job.base_branch}.mergeOptions=`];
    const out = await git(home.path, [...plain, 'merge', '--ff-only', '--no-overwrite-ignore', mergedSha], { allowFail: true });
    // Not foreseen, so the checks would run again each time.
    return out.ok ? null : { held: true, wait_seconds: 900, ...refused(job, home, out) };
  }
  const out = await git(job.repo_path, ['update-ref', '-m', `kanban: merge ${job.task.key}`, ref, mergedSha, baseSha], { allowFail: true });
  return out.ok ? null : moved;
}

// The task's own worktree and branch have done their job once the work is on the base branch. Anything
// uncommitted in there keeps both.
async function tidy(job, mergedSha, pushed = null) {
  const branch = `kanban/${job.task.key.toLowerCase()}`;
  const home = (await worktrees(job.repo_path)).find((w) => w.branch === `refs/heads/${branch}`);
  if (home) {
    const out = await git(job.repo_path, ['worktree', 'remove', home.path], { allowFail: true });
    if (!out.ok) return;
  }
  const tip = await revParse(job.repo_path, `refs/heads/${branch}`);
  // pushed: what the git host has of it. A squash there leaves the branch out of the base branch's history.
  const safe = async (sha) => sha && (await git(job.repo_path, ['merge-base', '--is-ancestor', tip, sha], { allowFail: true })).ok;
  if (tip && ((await safe(mergedSha)) || (await safe(pushed)))) {
    await git(job.repo_path, ['update-ref', '-d', `refs/heads/${branch}`, tip], { allowFail: true });
  }
}

// The author of the runner's own commits is whoever commits in this repo; without an identity, the runner.
async function committer(repo) {
  const known = (await git(repo, ['config', 'user.email'], { allowFail: true })).ok;
  return known ? {} : { GIT_AUTHOR_NAME: 'AI Kanban', GIT_AUTHOR_EMAIL: 'runner@ai-kanban.local', GIT_COMMITTER_NAME: 'AI Kanban', GIT_COMMITTER_EMAIL: 'runner@ai-kanban.local' };
}

async function merge(job, opts, log) {
  const repo = job.repo_path;
  if (!(await revParse(repo, job.commit))) return { status: 'failed', checks: [], message: `Commit ${job.commit} isn't in ${repo}.` };
  const baseSha = await revParse(repo, `refs/heads/${job.base_branch}`);
  if (!baseSha) return { status: 'failed', checks: [], message: `The merge queue needs a local branch to merge into, and ${job.base_branch} isn't one. Set base_branch in the project settings.` };
  return withRepoLock(repo, async () => {
    const already = (await git(repo, ['merge-base', '--is-ancestor', job.commit, baseSha], { allowFail: true })).ok;
    if (already) log(`already on ${job.base_branch}`);
    return withCheckout(repo, baseSha, opts.workDir, 'merge', async (dir) => {
      let mergedSha = baseSha;
      if (!already) {
        const out = await git(dir, ['merge', '--no-ff', '--no-edit', '-m', `Merge ${job.task.key}: ${job.task.title}`, job.commit], { allowFail: true, env: await committer(repo) });
        if (!out.ok) {
          const conflicts = (await git(dir, ['diff', '--name-only', '--diff-filter=U'], { allowFail: true })).stdout.split('\n').filter(Boolean);
          if (conflicts.length) return { status: 'failed', checks: [], conflicts, base_sha: baseSha };
          return { status: 'failed', checks: [], base_sha: baseSha, message: `git merge failed: ${out.stderr || out.stdout}` };
        }
        mergedSha = await revParse(dir, 'HEAD');
        // That says nothing about the work, so it waits, for as long as it takes, and the checks don't run for nothing.
        const theirs = await inTheWay(job, baseSha, mergedSha);
        if (theirs) return { status: 'retry', held: true, checks: [], ...theirs };
      }
      // Files that are exactly the ones these checks passed on, when the work was submitted, don't have to pass them again.
      const proven = job.proven && (await treeOf(dir, mergedSha)) === (await treeOf(dir, job.proven.commit)) ? job.proven : null;
      if (proven) log(`the same files passed the checks already (job ${proven.job_id}, ${proven.commit.slice(0, 10)}): not run again`);
      const checks = proven ? [] : await checksAlone(job, dir, opts, log);
      // Nothing runs beside the second run either: the place is this job's alone from checksAlone on.
      await runAgain(job, checks.filter(stillFails), { commit: mergedSha, label: 'merge' }, opts, log);
      const failed = checks.filter(stillFails);
      if (failed.length) {
        const broken = await brokenOnBase(job, baseSha, failed, opts, log);
        return { status: 'failed', checks, base_sha: baseSha, ...(broken.length === failed.length && { base_broken: broken }) };
      }
      if (!already) {
        const not = await land(job, baseSha, mergedSha, opts);
        // What failed first is said now: the next try may not see it.
        if (not) return { status: 'retry', checks: checks.filter((c) => !c.passed), ...not };
        log(`landed on ${job.base_branch} as ${mergedSha.slice(0, 10)}`);
      }
      await tidy(job, mergedSha);
      return { status: 'passed', checks, base_sha: baseSha, merged_sha: mergedSha, ...(proven && { proven_by: proven.job_id }) };
    });
  });
}

// Tests several queued merges stacked on top of each other as separate merge commits. When the stack passes, all of
// them land together in one fast-forward. When it fails, the group is split until the one at fault is found and sent
// back with the output. Each member is reported individually so every task keeps its own base_sha and merged_sha.
async function mergeBatch(job, opts, log) {
  const repo = job.repo_path;
  const reportMember = (member, result) => opts.reportMember(member, { ...result, ...(member.tree && { tree: member.tree }) });
  const reportAll = async (list, result) => {
    for (const member of list) await reportMember(member, result);
  };
  const baseBranch = job.base_branch;
  const baseRef = `refs/heads/${baseBranch}`;
  const baseTip = await revParse(repo, baseRef);
  if (!(await hasLanded(job, baseTip))) {
    await reportAll(job.batch, { status: 'not_here', lacks: 'base', checks: [], message: `${baseBranch} in ${repo} doesn't have ${job.landed}, which another machine merged last.` });
    return;
  }
  let rest = [];
  for (const member of job.batch) {
    if (opts.isDropped(member.id)) continue;
    const lackingMember = await lacking({ ...member, kind: 'merge', repo_path: repo, base_branch: baseBranch, landed: null }, opts, log);
    if (lackingMember) await reportMember(member, lackingMember);
    // With the files of its commit, as for any other check or merge (runJob).
    else rest.push(Object.assign(member, { tree: await treeOf(repo, member.commit) }));
  }
  if (!rest.length) return;
  const baseShaStart = await revParse(repo, baseRef);
  if (!baseShaStart) {
    await reportAll(rest, { status: 'failed', checks: [], message: `The merge queue needs a local branch to merge into, and ${baseBranch} isn't one. Set base_branch in the project settings.` });
    return;
  }
  const locked = await withRepoLock(repo, async () => {
    let baseSha = baseShaStart;
    // The files that checks failed on in here -> those checks. The last part of a stack that was split can have the very files of the whole
    // stack, and then its run is their second one.
    const failedOn = new Map();
    const tryPeelProven = async (member) =>
      withCheckout(repo, baseSha, opts.workDir, 'merge', async (dir) => {
        const already = await isAncestor(repo, member.commit, baseSha);
        let mergedSha = baseSha;
        if (!already) {
          const out = await git(dir, ['merge', '--no-ff', '--no-edit', '-m', `Merge ${member.task.key}: ${member.task.title}`, member.commit], { allowFail: true, env: await committer(repo) });
          if (!out.ok) return { done: false };
          mergedSha = await revParse(dir, 'HEAD');
        }
        if ((await treeOf(dir, mergedSha)) !== (await treeOf(dir, member.proven.commit))) return { done: false };
        if (!already) {
          const theirs = await inTheWay({ ...member, repo_path: repo, base_branch: baseBranch }, baseSha, mergedSha);
          if (theirs) {
            await reportMember(member, { status: 'retry', held: true, checks: [], ...theirs });
            return { done: true, baseSha };
          }
          log(`${member.task.key}: the same files passed the checks already (job ${member.proven.job_id}, ${member.proven.commit.slice(0, 10)}): not run again`);
          const not = await land(
            { ...member, repo_path: repo, base_branch: baseBranch },
            baseSha,
            mergedSha,
            { confirm: () => opts.confirmStack([member]) },
          );
          if (not && opts.isDropped(member.id)) return { done: true, baseSha };
          if (not) return { stop: { status: 'retry', checks: [], ...not } };
          log(`${member.task.key}: landed on ${baseBranch} as ${mergedSha.slice(0, 10)}`);
        } else {
          log(`${member.task.key}: the same files passed the checks already (job ${member.proven.job_id}, ${member.proven.commit.slice(0, 10)}): not run again`);
        }
        await tidy({ ...member, repo_path: repo }, mergedSha);
        await reportMember(member, { status: 'passed', checks: [], base_sha: baseSha, merged_sha: mergedSha, proven_by: member.proven.job_id });
        return { done: true, baseSha: mergedSha };
      });

    const tryStack = async (fromSha, candidate) =>
      withCheckout(repo, fromSha, opts.workDir, 'merge', async (dir) => {
        const who = await committer(repo);
        const stack = [];
        const rejected = [];
        const deferred = [];
        let prevSha = fromSha;
        for (let i = 0; i < candidate.length; i++) {
          const member = candidate[i];
          if (opts.isDropped(member.id)) continue;
          const already = await isAncestor(repo, member.commit, prevSha);
          if (already) {
            stack.push({ member, baseSha: prevSha, mergedSha: prevSha, already: true });
            continue;
          }
          const out = await git(dir, ['merge', '--no-ff', '--no-edit', '-m', `Merge ${member.task.key}: ${member.task.title}`, member.commit], { allowFail: true, env: who });
          if (!out.ok) {
            const conflicts = (await git(dir, ['diff', '--name-only', '--diff-filter=U'], { allowFail: true })).stdout.split('\n').filter(Boolean);
            await git(dir, ['merge', '--abort'], { allowFail: true });
            await git(dir, ['reset', '--hard', prevSha], { allowFail: true });
            if (stack.length === 0) {
              rejected.push({
                member,
                result: conflicts.length
                  ? { status: 'failed', checks: [], conflicts, base_sha: fromSha }
                  : { status: 'failed', checks: [], base_sha: fromSha, message: `git merge failed: ${out.stderr || out.stdout}` },
              });
            } else {
              deferred.push(member);
            }
            continue;
          }
          const mergedSha = await revParse(dir, 'HEAD');
          const theirs = await inTheWay({ ...member, repo_path: repo, base_branch: baseBranch }, prevSha, mergedSha);
          if (theirs) {
            await git(dir, ['reset', '--hard', prevSha], { allowFail: true });
            if (stack.length === 0) {
              return {
                outcome: 'held',
                held: { member, result: { status: 'retry', held: true, checks: [], ...theirs } },
                rejected,
                deferred: [...deferred, ...candidate.slice(i + 1)],
              };
            }
            deferred.push(member);
            continue;
          }
          stack.push({ member, baseSha: prevSha, mergedSha, already: false });
          prevSha = mergedSha;
        }
        if (!stack.length) return { outcome: 'none', rejected, deferred };
        if (stack.length > 1) log(`batch of ${stack.length}: ${stack.map((s) => s.member.task.key).join(', ')}`);
        else log(`checking ${stack[0].member.task.key}`);
        // Once a task of this stack is taken back, the stack can't land: its checks stop, and the others are tested without that task.
        const signal = AbortSignal.any([opts.signal, ...stack.map((s) => opts.whenDropped(s.member.id))]);
        // As with a single merge: what lands has passed with nothing of this runner beside it. So a failure is a verdict at once, too.
        if (job.checks.length && !(await opts.company.leave())) throw new Error('The runner was stopped.');
        const dropped = () => signal.aborted && !opts.signal.aborted;
        if (dropped()) return { outcome: 'dropped', stack, rejected, deferred };
        const onStack = { ...stack[0].member, repo_path: repo };
        const ran = await runChecks(onStack, dir, { ...opts, signal }, log).catch((err) => {
          if (dropped()) return [];
          throw err;
        });
        // None of them may skip the checks after a failure, also not in a later try: these may be the very files that an earlier run passed on.
        // A run that was cut off may have failed before that, so it counts as failed here, which costs a run at most.
        if (stack.length > 1 && (signal.aborted || ran.some((c) => !c.passed))) {
          for (const { member } of stack) Object.assign(member, { proven: null, failed_together: true });
        }
        const files = await treeOf(repo, prevSha);
        const checks = ran.map((c) => {
          const first = failedOn.get(files)?.find((f) => f.name === c.name);
          const { name: _, output_tail: __, ...rerun } = c;
          return first ? { ...first, rerun } : c;
        });
        if (!signal.aborted) failedOn.set(files, checks.filter((c) => !c.passed));
        // A stack of several is split instead, which says more. One task that fails here would go back.
        if (stack.length === 1) await runAgain(onStack, checks.filter(stillFails), { commit: prevSha, label: 'merge' }, { ...opts, signal }, log);
        if (opts.signal.aborted) {
          return { outcome: 'stop', stop: { status: 'retry', busy: true, checks: [], message: 'The runner was stopped.' }, stack, rejected, deferred };
        }
        if (dropped()) return { outcome: 'dropped', stack, rejected, deferred };
        const failed = checks.filter(stillFails);
        opts.onCheckResult?.({ status: failed.length ? 'failed' : 'passed', checks: ran });
        return { outcome: failed.length ? 'failed' : 'passed', stack, rejected, deferred, checks, failed };
      });

    let size = rest.length;
    while (rest.length) {
      if (opts.signal?.aborted) {
        await reportAll(rest, { status: 'retry', busy: true, checks: [], message: 'The runner was stopped.' });
        return;
      }
      rest = rest.filter((m) => !opts.isDropped(m.id));
      if (!rest.length) return;
      if (rest[0].proven) {
        const peeled = await tryPeelProven(rest[0]);
        if (peeled.stop) {
          await reportAll(rest, peeled.stop);
          return;
        }
        if (peeled.done) {
          baseSha = peeled.baseSha;
          rest = rest.slice(1);
          size = Math.min(size, rest.length);
          continue;
        }
      }
      const take = Math.min(size, rest.length);
      const candidate = rest.slice(0, take);
      const tail = rest.slice(take);
      const out = await tryStack(baseSha, candidate);
      for (const r of out.rejected ?? []) await reportMember(r.member, r.result);
      if (out.outcome === 'stop') {
        await reportAll([...(out.stack?.map((s) => s.member) ?? []), ...(out.deferred ?? []), ...tail], out.stop);
        return;
      }
      if (out.outcome === 'held') {
        await reportMember(out.held.member, out.held.result);
        rest = [...(out.deferred ?? []), ...tail];
        size = Math.min(size, rest.length);
        continue;
      }
      if (out.outcome === 'none') {
        rest = [...(out.deferred ?? []), ...tail];
        size = Math.min(size, rest.length);
        continue;
      }
      // One of them was taken back. It is left out above, and the others are stacked again.
      if (out.outcome === 'dropped') {
        rest = [...out.stack.map((s) => s.member), ...out.deferred, ...tail];
        continue;
      }
      if (out.outcome === 'passed') {
        const activeStack = out.stack;
        const tip = activeStack.at(-1).mergedSha;
        const not = await land(
          { ...activeStack.at(-1).member, repo_path: repo, base_branch: baseBranch, task: { key: activeStack.map((s) => s.member.task.key).join(', ') } },
          baseSha,
          tip,
          { confirm: () => opts.confirmStack(activeStack.map((s) => s.member)) },
        );
        // The same, said by the board when it was asked right before they would have landed.
        if (not && activeStack.some((s) => opts.isDropped(s.member.id)) && (await revParse(repo, baseRef)) === baseSha) {
          rest = [...activeStack.map((s) => s.member), ...out.deferred, ...tail];
          continue;
        }
        if (not) {
          await reportAll(activeStack.map((s) => s.member), { status: 'retry', checks: out.checks.filter((c) => !c.passed), ...not });
          await reportAll([...(out.deferred ?? []), ...tail], { status: 'retry', checks: [], ...not });
          return;
        }
        for (const s of activeStack) {
          await tidy({ ...s.member, repo_path: repo }, s.mergedSha);
          await reportMember(s.member, {
            status: 'passed',
            checks: out.checks,
            base_sha: s.baseSha,
            merged_sha: s.mergedSha,
          });
        }
        log(`landed ${activeStack.map((s) => s.member.task.key).join(', ')} on ${baseBranch} (${activeStack.length} commit${activeStack.length === 1 ? '' : 's'})`);
        baseSha = tip;
        rest = [...(out.deferred ?? []), ...tail];
        size = Math.max(1, Math.min(size, rest.length));
        continue;
      }
      // failed
      if (out.stack.length === 1) {
        const single = out.stack[0];
        const broken = await brokenOnBase({ ...single.member, repo_path: repo, base_branch: baseBranch }, baseSha, out.failed, opts, log);
        const isBaseBroken = broken.length === out.failed.length;
        await reportMember(single.member, {
          status: 'failed',
          checks: out.checks,
          base_sha: baseSha,
          ...(isBaseBroken && { base_broken: broken }),
        });
        rest = [...(out.deferred ?? []), ...tail];
        if (isBaseBroken) {
          await reportAll(rest, { status: 'retry', busy: true, checks: [], message: `${baseBranch} failed the same checks.` });
          return;
        }
        size = rest.length;
      } else {
        const nextSize = Math.ceil(out.stack.length / 2);
        log(`batch of ${out.stack.length} (${out.stack.map((s) => s.member.task.key).join(', ')}) failed: splitting to ${nextSize}`);
        rest = [...out.stack.map((s) => s.member), ...(out.deferred ?? []), ...tail];
        size = nextSize;
      }
    }
  });
  if (locked?.status === 'retry') await reportAll(rest, locked);
}

// ---------------------------------------------------------------- pull requests

const isAncestor = async (repo, a, b) => (await git(repo, ['merge-base', '--is-ancestor', a, b], { allowFail: true })).ok;
const treeOf = async (repo, commit) => (await git(repo, ['rev-parse', `${commit}^{tree}`])).stdout;

// Makes merge-tree go by the .gitattributes of the base commit, as a merge into it would, not by those in whatever is checked out. It is
// what `git --attr-source` sets; a git too old for it (before 2.41) ignores it.
const attributesOf = (commit) => ({ GIT_ATTR_SOURCE: commit });

// Whether the work of `commit` is in `base`: as itself, or squashed or rebased, when merging it would change nothing more.
export async function isIn(repo, commit, base) {
  if (await isAncestor(repo, commit, base)) return true;
  const merged = await git(repo, ['merge-tree', '--write-tree', base, commit], { allowFail: true, env: attributesOf(base) });
  return merged.ok && merged.stdout.split('\n')[0] === (await treeOf(repo, base));
}

// Files that conflict when the work is merged into the base branch. None too when git is too old to say (before 2.38): then the git host does.
export async function conflictsWith(repo, base, commit) {
  const out = await git(repo, ['merge-tree', '--write-tree', '--name-only', '--no-messages', base, commit], { allowFail: true, env: attributesOf(base) });
  return out.code === 1 ? out.stdout.split('\n').slice(1).filter(Boolean) : [];
}

// git over the network, for one host: with its login, never asking anyone, and saying what to do when it is refused.
function overNetwork(repo, host) {
  const env = { ...host.gitEnv, ...(process.env.GIT_SSH_COMMAND ? {} : { GIT_SSH_COMMAND: 'ssh -oBatchMode=yes -oConnectTimeout=20' }) };
  return async (args, timeout = NETWORK_MS) => {
    const out = await git(repo, args, { allowFail: true, env, timeout });
    if (out.ok) return out;
    const said = (out.stderr || out.stdout).split('\n').filter((l) => l.trim() && !/^(hint|To |Everything)/.test(l)).slice(-12).join('\n');
    const login = /authentication failed|could not read (username|password)|permission denied|access denied|write access|not allowed to|returned error: 40[13]|host key verification|repository .*not found/i.test(said);
    throw Object.assign(
      new HostTrouble(
        `git ${args[0]} was refused by ${host.label}: ${said || `exit code ${out.code}`}`,
        /certificate|SSL/i.test(said)
          ? CERT_FIX
          : login && host.loginFix
          ? `The login has to be allowed to push to ${host.repo}. ${host.loginFix}`
          : login
          ? `Check that this works in the repo's folder on the machine that runs the runner: \`git ls-remote origin\`. The login also needs to be allowed to push to ${host.repo}.`
          : `Try it by hand in the repo's folder on the machine that runs the runner: \`git fetch origin\`.`,
      ),
      { said },
    );
  };
}

const fetchBase = (net, base, ...also) => net(['fetch', '-q', '--no-tags', '--no-recurse-submodules', 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`, ...also]);

// The push skips the hooks (they are the person's own, and can take long or ask something), one of which sends the files of Git LFS.
async function pushLargeFiles(repo, head, net) {
  const uses = await git(repo, ['grep', '-q', 'filter=lfs', head, '--', ':(glob)**/.gitattributes'], { allowFail: true });
  if (!uses.ok) return;
  if (!(await git(repo, ['lfs', 'version'], { allowFail: true })).ok) throw new HostTrouble('This repo keeps files in Git LFS, which this machine lacks', 'Install it on the machine that runs the runner: https://git-lfs.com');
  await net(['lfs', 'push', 'origin', head]);
}

// What to push so that the branch ends with exactly the accepted files, without force. {head}, or {foreign: true} when somebody else
// pushed to the branch and their work would be lost.
async function headFor(job, tip, who) {
  const repo = job.repo_path;
  const { commit } = job;
  if (!tip || (await isAncestor(repo, tip, commit))) return { head: commit };
  const contained = await isAncestor(repo, commit, tip);
  if (contained && (await treeOf(repo, tip)) === (await treeOf(repo, commit))) return { head: tip };
  if (job.pull_request.ours.includes(tip)) {
    // The agent rewrote its commits (or went back to an older one) since the last round. One more commit joins the two.
    const message = `Merge the last round of ${job.task.key}\n\nIts commits were rewritten. The files are those of ${commit}.`;
    const out = await git(repo, ['commit-tree', await treeOf(repo, commit), '-p', tip, ...(contained ? [] : ['-p', commit]), '-m', message], { env: who });
    return { head: out.stdout };
  }
  // Someone added to the accepted work, on the git host: that stays.
  const ours = (await Promise.all(job.pull_request.ours.map(async (sha) => !(await revParse(repo, sha)) || (await isAncestor(repo, sha, commit))))).every(Boolean);
  return contained && ours ? { head: tip } : { foreign: true };
}

// Replaces what the board wrote in the text of a pull request, and leaves the rest. null when somebody took the board's part out.
export function updatedBody(now, ours) {
  const [start, end] = [ours.split('\n', 1)[0], ours.slice(ours.lastIndexOf('\n') + 1)];
  const [from, to] = [now.indexOf(start), now.lastIndexOf(end)];
  return from === -1 || to < from ? null : `${now.slice(0, from)}${ours}${now.slice(to + end.length)}`;
}

// Pushes a task's commit to its own branch. {done}: what to report when there is nothing to push or it can't be, else {host, base, baseTip, head}.
async function pushTask(job, opts, log) {
  const repo = job.repo_path;
  const { host: kind, branch, ours } = job.pull_request;
  const review = job.kind === 'share';
  const but = review ? 'Submitted' : 'Accepted';
  const host = await hostOf(repo, kind, opts);
  const net = overNetwork(repo, host);

  const about = await host.about();
  if (!about.canPush) throw new HostTrouble(`This login may read ${host.repo}, but not push to it`, `Give it write access on ${host.label}, or sign the runner in as someone who has it.`);
  const base = job.base_branch ?? about.base;
  if (!TASK_BRANCH.test(branch) || branch === base || branch === about.base) throw new HostTrouble(`Refused to push to ${branch}: the runner only pushes to a task's own branch`);
  const tips = Object.fromEntries((await net(['ls-remote', '--heads', 'origin', `refs/heads/${base}`, `refs/heads/${branch}`], FIRST_MS)).stdout.split('\n').filter(Boolean).map((l) => l.split('\t').reverse()));
  const [baseTip, tip] = [tips[`refs/heads/${base}`], tips[`refs/heads/${branch}`]];
  if (!baseTip) throw new HostTrouble(`${host.repo} has no branch ${base} on ${host.label}`, `Push it there once, or set another base branch in Project settings.`);
  // Also brings origin/<base> up to date, which is what new work starts from.
  await fetchBase(net, base, ...(tip ? [`refs/heads/${branch}`] : []));
  if (await isAncestor(repo, job.commit, baseTip)) {
    log(`already on ${base}`);
    return { host, done: { status: 'passed', checks: [], base_sha: baseTip, ...(!review && { merged_sha: baseTip }) } };
  }
  // Before the review that can still change: the base branch moves on.
  const conflicts = review ? [] : await conflictsWith(repo, baseTip, job.commit);
  if (conflicts.length) return { host, done: { status: 'failed', checks: [], conflicts, base_sha: baseTip } };

  const { head, foreign } = await headFor({ ...job, pull_request: { ours } }, tip, await committer(repo));
  if (foreign) {
    const message = `${but}, but someone else has pushed to \`${branch}\` on ${host.label}, and that isn't in your work. Run \`git fetch origin ${branch}\`, merge \`FETCH_HEAD\` into your branch, check the result, commit, and submit again.`;
    return { host, done: { status: 'failed', checks: [], message } };
  }
  if (head !== tip) {
    // Cancelled in the meantime (sent back, or pull requests switched off): then nothing leaves this machine.
    await opts.confirm?.();
    if (opts.signal?.aborted) return { done: { status: 'retry', checks: [], message: 'The runner was stopped.' } };
    await pushLargeFiles(repo, head, net);
    try {
      await net(['push', '--porcelain', '--no-verify', '--no-follow-tags', '--no-signed', '--recurse-submodules=no', 'origin', `${head}:refs/heads/${branch}`]);
    } catch (err) {
      // The git host looked at the commits and won't have them: only the agent can change that.
      if (host.refuses.test(err.said ?? '')) {
        return { host, done: { status: 'failed', checks: [], message: `${but}, but ${host.label} refuses these commits:\n\n\`\`\`\n${err.said.replaceAll('```', "'''")}\n\`\`\`\n\nTake it out of the commits themselves (rewrite them), and submit again.` } };
      }
      throw err;
    }
    log(`pushed ${head.slice(0, 10)} to ${branch} on ${host.label}`);
  }
  return { host, base, baseTip, head };
}

// So that a reviewer on another machine can fetch it. Nothing is opened yet.
async function share(job, opts, log) {
  const { done, head } = await pushTask(job, opts, log);
  return done ?? { status: 'passed', checks: [], pull_request: { head_sha: head } };
}

// The merged pull requests of this task that the board doesn't have yet: {earlier: [{number, url, ...what look says}]}, or {}. The board looks
// now and then, and a push can come first. Nothing may take the place of one, finish the task or send it back, before the board knows. That goes
// for all of them, not only for the one it follows: the answer about a new one can get lost, and people open some themselves.
async function mergedSoFar(job, host, known) {
  const { branch, follows, settled, since } = job.pull_request;
  if (!settled) return {}; // A board from before it wanted to know.
  known ??= await host.find(branch);
  const earlier = [];
  for (const { number, url } of known.filter((p) => p.state === 'merged' && !settled.includes(p.number))) {
    try {
      const seen = await host.look(number);
      // Another board may have had a task of the same name in this repo, and its branch.
      if (seen.state === 'merged' && (number === follows || !(Date.parse(seen.at) < Date.parse(since)))) earlier.push({ number, url, ...seen });
    } catch (err) {
      if (err.wait || !/answered 404/.test(err.message)) throw err; // Gone there: nobody will ever know more.
    }
  }
  return earlier.length ? { earlier } : {};
}

async function pullRequest(job, opts, log) {
  const { done, host, base, baseTip, head } = await pushTask(job, opts, log);
  if (done) return host ? { ...done, ...(await mergedSoFar(job, host)) } : done;
  const { branch, title, body } = job.pull_request;
  const pushed = { head_sha: head };
  try {
    const known = await host.find(branch);
    const open = known.find((p) => p.state === 'open');
    const before = await mergedSoFar(job, host, known);
    if (!open && known.some((p) => p.state === 'merged')) {
      // Somebody may have merged it in the moment since the push, with this work in it. Another one would have nothing to merge.
      await fetchBase(overNetwork(job.repo_path, host), base);
      const tip = await revParse(job.repo_path, `refs/remotes/origin/${base}`);
      if (await isIn(job.repo_path, head, tip)) {
        log(`already on ${base}`);
        return { status: 'passed', checks: [], base_sha: tip, merged_sha: tip, ...before };
      }
    }
    let pull = null;
    if (open) {
      const text = updatedBody(open.body, body);
      pull = text === null || text === open.body ? open : await host.update(open.number, { body: text });
    } else {
      const closed = known.find((p) => p.state === 'closed');
      // One that was closed is opened again if the host still can.
      if (closed) pull = await host.update(closed.number, { body: updatedBody(closed.body, body) ?? undefined, reopen: true }).catch((err) => (log(`couldn't reopen ${closed.number}: ${err.message}`), null));
      pull ??= { ...(await host.create({ branch, base, title, body })), created: true };
    }
    log(`${pull.created ? 'opened' : 'updated'} ${host.pull} ${pull.number}`);
    return { status: 'passed', checks: [], base_sha: baseTip, pull_request: { ...pushed, number: pull.number, url: pull.url, created: pull.created === true }, ...before };
  } catch (err) {
    throw Object.assign(err, { pushed });
  }
}

// ---------------------------------------------------------------- what became of them

const hostOf = async (repo, kind, opts) => {
  if (!Object.hasOwn(HOSTS, kind)) throw new HostTrouble(`This runner doesn't know the git host "${kind}"`, 'Update AI Kanban on the machine that runs the runner.');
  const remote = await git(repo, ['remote', 'get-url', '--push', 'origin'], { allowFail: true });
  if (!remote.ok) throw new HostTrouble('The repo has no remote called "origin", so there is nowhere to push', "In the repo's folder on the machine that runs the runner: `git remote add origin <address>`.");
  const host = await HOSTS[kind].connect(remote.stdout, { ...opts.hosts?.[kind], dir: repo });
  opts.secrets?.push(...host.secrets);
  return host;
};

// Looks at a project's pull requests on the git host, one after the other, and returns what to report: what it saw, and what stopped it.
export async function lookAtPulls(look, opts, log = () => {}) {
  const repo = opts.repos?.[look.project] ?? look.repo_path;
  const pulls = [];
  const inSeconds = (ms) => Math.ceil(ms / 1000);
  try {
    if (!repo || !fs.existsSync(repo)) throw new HostTrouble(`This runner has no folder for ${look.project}`);
    const host = await hostOf(repo, look.host, opts);
    let missing = null;
    for (const { task, number, known } of look.pulls) {
      if (opts.signal?.aborted) break;
      try {
        pulls.push({ task, number, ...(await host.look(number, known)) });
      } catch (err) {
        // One that is gone doesn't keep the others from being seen.
        if (err.wait || !/answered 404/.test(err.message)) throw err;
        missing = err;
      }
      const wait = host.spent();
      if (wait) return { pulls, wait_seconds: inSeconds(wait), limit: true };
    }
    if (missing && !pulls.length) throw missing;
    return { pulls };
  } catch (err) {
    log(`${look.project}: couldn't look at its pull requests: ${err.message}`);
    return { pulls, problem: err.message.slice(0, 2000), ...(err.fix && { fix: err.fix }), ...(err.wait && { wait_seconds: inSeconds(err.wait), limit: true }) };
  }
}

// Work was merged on the git host: new work here starts from it, and the task's own worktree and branch go.
async function afterMerge(look, landed, opts, log) {
  const repo = opts.repos?.[look.project] ?? look.repo_path;
  const host = await hostOf(repo, look.host, opts);
  const base = look.base_branch ?? (await host.about()).base;
  await fetchBase(overNetwork(repo, host), base);
  for (const { task, sha, head_sha: pushed } of landed) {
    await tidy({ repo_path: repo, task: { key: task } }, sha, pushed);
    log(`${task}: merged on ${host.label} as ${sha.slice(0, 10)}`);
  }
}

// Looks when the board says it is time, until told to stop (opts.signal). With once, one time.
async function followPulls(opts, client, log) {
  let trouble = 0;
  for (let fresh = true; !opts.signal?.aborted; ) {
    let seconds = 30;
    try {
      const out = await client.claimPulls(fresh);
      fresh = false;
      trouble = 0;
      seconds = out.wait_seconds;
      for (const look of out.looks) {
        const mine = { ...opts, secrets: [] };
        const seen = await lookAtPulls(look, mine, log);
        const hide = (s) => mine.secrets.reduce((text, secret) => text.replaceAll(secret, '***'), opts.repos?.[look.project] ? s.replaceAll(opts.repos[look.project], 'the repo') : s);
        // One that took too long was handed out again: the next look says the same.
        const { landed } = await client.reportPulls(look.look, { ...seen, ...(seen.problem && { problem: hide(seen.problem) }) }).catch((err) => {
          if (err.status !== 404) throw err;
          return { landed: [] };
        });
        if (landed.length) await afterMerge(look, landed, mine, log).catch((err) => log(`${look.project}: couldn't bring the base branch up to date: ${hide(err.message)}`));
      }
    } catch (err) {
      if (opts.signal?.aborted) return;
      // A board from before it wanted to know.
      if (err.status === 404) return;
      if (opts.once) throw err;
      if (err.status >= 400 && err.status < 500) return void log(`The board refused to hear what became of pull requests: ${err.message}`);
      seconds = Math.min(60, 5 * 2 ** trouble++); // The jobs' side says that the board can't be reached.
    }
    if (opts.once) return;
    await rest(seconds * 1000, opts.signal);
  }
}

// ---------------------------------------------------------------- a lead's rounds (src/rounds.js)

// The branch of the git host that a lead's branch is pushed to: the only other kind it ever pushes to.
const ROUND_BRANCH = /^kanban\/[a-z][a-z0-9]*-lead$/;

// Where finished rounds of a repo go: {main, mainSha, host, about}. host: null without a git host, and then the merge is made here. The
// git host's main branch is fetched.
export async function roundTarget(repo, { lead, main = null }, opts) {
  const remote = await git(repo, ['remote', 'get-url', '--push', 'origin'], { allowFail: true });
  const kind = remote.ok ? await hostKind(remote.stdout, opts.hosts) : null;
  // A board from before KB-210 asks for one that nobody named. It isn't guessed: the person hasn't been told of it.
  if (!main || main === lead) throw new HostTrouble(`Nobody has said which branch finished rounds go to from ${lead}`, 'Start the lead again (npm run lead), which says it first. Or set main_branch in the project settings.');
  if (!kind) {
    const mainSha = await revParse(repo, `refs/heads/${main}`);
    if (!mainSha) throw new HostTrouble(`The repo has no branch ${main}`, 'Make it, or set main_branch in the project settings.');
    return { main, mainSha, host: null };
  }
  const host = await hostOf(repo, kind, opts);
  const net = overNetwork(repo, host);
  await fetchBase(net, main);
  return { main, mainSha: await revParse(repo, `refs/remotes/origin/${main}`), host, net, kind, about: await host.about() };
}

// How long until a round is tried again that the git host refused after the checks: they all run before it is asked again.
const REFUSED_MS = 15 * 60_000;

// What is asked of the git host once the checks have run. Whatever can be known earlier belongs before them (mayPush, openPull).
async function afterChecks(ask) {
  try {
    return await ask();
  } catch (err) {
    throw Object.assign(err, { held: err.held ?? !err.wait, wait: Math.max(err.wait ?? 0, REFUSED_MS) });
  }
}

function mayPush({ host, main, about }, { branch }) {
  if (!about.canPush) throw new HostTrouble(`This login may read ${host.repo}, but not push to it`, `Give it write access on ${host.label}.`);
  if (!ROUND_BRANCH.test(branch) || branch === main) throw new HostTrouble(`Refused to push to ${branch}`);
}

// Merges one commit into another in a folder of its own, runs the checks there, and hands both on: {sha, checks} or what to report.
// into: the job of the local branch that the result goes to. Work of a person's that is in the way there holds it before the checks run.
async function mergedAndChecked(job, { onto, commit, message, into }, opts, log) {
  return withCheckout(job.repo_path, onto, opts.workDir, 'merge', async (dir) => {
    if (commit) {
      const out = await git(dir, ['merge', '--no-ff', '--no-edit', '-m', message, commit], { allowFail: true, env: await committer(job.repo_path) });
      if (!out.ok) {
        const conflicts = (await git(dir, ['diff', '--name-only', '--diff-filter=U'], { allowFail: true })).stdout.split('\n').filter(Boolean);
        return { report: { status: 'failed', checks: [], ...(conflicts.length ? { conflicts } : { message: `git merge failed: ${out.stderr || out.stdout}` }) } };
      }
    }
    const sha = await revParse(dir, 'HEAD');
    const theirs = into && sha !== onto && (await inTheWay(into, onto, sha));
    if (theirs) return { report: { status: 'retry', held: true, checks: [], ...theirs } };
    const checks = await checksAlone(job, dir, opts, log);
    await runAgain(job, checks.filter(stillFails), { commit: sha, label: 'merge' }, opts, log);
    if (checks.some(stillFails)) return { report: { status: 'failed', checks } };
    // What failed first is said, whatever still comes in the way of the round (bringRound).
    opts.failedFirst.push(...checks.filter((c) => !c.passed));
    return { sha, checks };
  });
}

// The round's pull request if it is open, or null. One that somebody closed holds the round, and so does one that goes to another branch: merged
// there, the round would be over, and the main branch had none of it. People may have opened others from this branch, which are theirs.
async function openPull({ host, main }, { branch, pull: before }) {
  const known = await host.find(branch);
  const there = known.find((p) => p.state === 'open' && p.base === main);
  const ours = !there && before && known.find((p) => p.number === before.number);
  if (ours?.state === 'closed') throw new HostTrouble(`Somebody closed ${host.pull} ${ours.number} without merging it`, `Open it again there (${ours.url}) to go on, or switch merge_rounds off in the project settings.`);
  if (ours?.state === 'open') {
    throw new HostTrouble(`${host.pull} ${ours.number} goes to ${ours.base}, and finished rounds go to ${main}`.replace(/^./, (c) => c.toUpperCase()), `Point it at ${main} again there (${ours.url}), and the round goes on by itself. If rounds are to go to ${ours.base} from now on, set main_branch in the project settings.`);
  }
  return there ?? null;
}

// Somebody else pushed to the branch of the rounds. Nobody has reviewed that, so it isn't merged, and it isn't overwritten either. ours: what the
// branch had from here.
const pushedByOthers = ({ host }, { branch, pull }, ours) =>
  new HostTrouble(
    `Somebody pushed to ${branch} on ${host.label}, and nobody has reviewed that, so the round doesn't go on`,
    `See what was pushed${pull ? ` (${pull.url})` : ''}, and keep what you want of it on a branch of its own, or as a task. Then ${
      ours ? `put the branch back, in the repo's folder on the machine that runs the runner: \`git push --force origin ${ours}:refs/heads/${branch}\`` : `delete ${branch} there`
    }. The round goes on by itself after that.`,
  );

// The last commit of the round's branch on the git host, or ''.
const roundTip = async ({ net }, { branch }) => (await net(['ls-remote', 'origin', `refs/heads/${branch}`])).stdout.split(/\s/)[0];

// Makes sure that the git host's branch still ends with what was reviewed.
async function asReviewed(target, round, pushed) {
  const tip = await roundTip(target, round);
  if (tip && tip !== pushed) throw pushedByOthers(target, round, pushed);
}

// What the board wrote for the round's pull request, fit to be read by anybody. The board has taken out what it knows of, but only this machine knows
// its home folder. The fixed words around it are the same everywhere, and name nobody. What stands for head on the git host (round.pushed) isn't head
// itself when its history stays here (publishable).
function roundText(round, tasks) {
  const safe = (text) => forHost(text, { ...round.private, home: os.homedir() });
  return roundBody(
    {
      intro: round.intro,
      review: round.review && safe(round.review),
      loose: (round.loose ?? []).map((c) => ({ ...c, subject: safe(c.subject) })),
      held: Boolean(round.pushed && round.head && round.pushed !== round.head),
    },
    tasks.map((t) => ({ text: safe(t.text) })),
  );
}

// Puts that on the round's pull request, opening it if there is none: {number, url, host}. tasks: those it is about.
async function roundPull(target, round, tasks, { open = true } = {}) {
  const { host, kind, main } = target;
  const { branch, title } = round;
  const body = roundText(round, tasks);
  const there = await openPull(target, round);
  if (there) {
    const text = updatedBody(there.body, body);
    if (text !== null && text !== there.body) await host.update(there.number, { body: text });
    return { number: there.number, url: there.url, host: kind };
  }
  if (!open) return null;
  const made = await host.create({ branch, base: main, title, body });
  return { number: made.number, url: made.url, host: kind };
}

// A file that is larger than this isn't looked through, and so isn't pushed.
const LOOK_BYTES = 32 * 1024 * 1024;

// Hands on each file that `git diff` or `git log` with --raw -z puts in place: {commit, sha, path, merge, before}. merge: whether the commit is one, and before
// what the file was in its parents. Those that are gone are left out. A patch doesn't name a file that was renamed, is empty or is binary; this does.
function rawReader(onEntry) {
  let commit = null;
  let entry = null;
  return (piece) => {
    if (entry) {
      if (!/^0+$/.test(entry.sha)) onEntry({ ...entry, path: piece });
      entry = null;
      return;
    }
    const token = piece.replace(/^\n+/, '');
    if (token.startsWith('\x01')) commit = token.slice(1);
    else if (token.startsWith(':')) {
      const parents = /^:+/.exec(token)[0].length;
      const shas = token.slice(parents).split(' ').slice(parents + 1, 2 * parents + 2);
      entry = { commit, sha: shas.at(-1), merge: parents > 1, before: shas.slice(0, -1).filter((sha) => !/^0+$/.test(sha)) };
    }
  };
}

// The names and keys of other projects that a commit shows already, in its files or in their names. Files that git takes for binary aren't read:
// a few letters by chance in one of them would say nothing.
async function shownIn(repo, commit, about) {
  const names = nameReader(about);
  if (!names.starts.length) return [];
  await gitLines(repo, ['ls-tree', '-r', '-z', '--name-only', commit], names.read, { end: '\0' });
  const grep = ['grep', '-I', '-h', '-i', '-F', '--no-color', '--no-line-number', '--no-column', '--no-textconv', '--no-recurse-submodules'];
  await gitLines(repo, [...grep, ...names.starts.flatMap((word) => ['-e', word]), commit, '--'], names.read, { none: 1 });
  return names.found();
}

// What a push of head would publish that must not be: {files: in what it changes, history: only in commits on the way there}. from: the main branch
// as the git host has it. Whoever can read that knows the names in it, so they are no finding.
// held: heads whose history was held back before; that stays so, whatever is found in it now. The history is only read where that decides something: not
// when it stays here in any case, nor when the files can't go out as they are.
export async function unpublishable(repo, from, head, about, { held = [], lookBytes = LOOK_BYTES } = {}) {
  const find = privateFinder({ ...about, ordinary: [...(about?.ordinary ?? []), ...(await shownIn(repo, from, about ?? {}))], home: os.homedir() });
  const files = await foundIn(repo, find, ['diff'], [from, head], lookBytes);
  if (files.length) return { files, history: [] };
  const stays = await heldBack(repo, from, head, held);
  if (stays.length) return { files, history: stays };
  const range = [`${from}..${head}`];
  const told = await lookAtMessages(repo, find, range);
  return { files, history: told.length ? told : await foundIn(repo, find, ['log', '--format=%x01%H'], range, lookBytes) };
}

const asPlaces = (found) => [...new Set(found.map((f) => f.slice(0, 300)))]; // What the board takes.

// The messages of the commits, and those of the tags that were merged: git keeps such a one in the merge commit.
async function lookAtMessages(repo, find, range) {
  const found = [];
  const merges = [];
  const read = (text, where) => {
    if (!find.maybe(text)) return;
    for (const line of text.split('\n')) if (find(line)) found.push(`${find(line)} in ${where}`);
  };
  await gitLines(repo, ['log', '-z', '--format=%H %P%n%B', ...range], (message) => {
    const [ids, ...lines] = message.split('\n');
    const [sha, ...parents] = ids.split(' ');
    if (parents.length > 1) merges.push(sha);
    read(lines.join('\n'), `the message of commit ${sha.slice(0, 10)}`);
  }, { end: '\0' });
  await readObjects(repo, merges, (sha, bytes) => {
    const head = bytes.toString('utf8').split('\n\n', 1)[0];
    // All lines of such a header but the first begin with a space. Who made the tag is no finding, as with commits.
    for (const [tag] of head.matchAll(/^mergetag [^\n]*(?:\n [^\n]*)*/gm)) read(tag.replace(/^ tagger [^\n]*/m, ''), `the message of a tag that commit ${sha.slice(0, 10)} merged`);
  });
  return asPlaces(found);
}

// What a finder says of the files that `git diff` or `git log` (how, with the commits in `of`) puts in place: of their names, and of the lines that they add. In a
// history one finding decides, so it isn't read any further then.
async function foundIn(repo, find, how, of, lookBytes) {
  const history = how[0] === 'log';
  // A first commit without a parent counts too.
  const command = (...flags) => ['-c', 'core.quotePath=false', '-c', 'log.showroot=true', ...how, ...flags, '--no-renames', ...of];
  const found = [];
  const entries = [];
  let maybe = false;
  const read = rawReader((entry) => {
    const named = maybe && find(entry.path);
    if (named) found.push(`${named} in the name of a file${entry.commit ? ` in commit ${entry.commit.slice(0, 10)}` : ''}`);
    entries.push(entry);
  });
  // --cc: of a merge, only the files that it has as none of its parents has them. The others are in the commits that it merges.
  await gitBlocks(repo, command('--raw', '-z', '--no-abbrev', ...(history ? ['--cc'] : [])), (block) => {
    maybe = find.maybe(block);
    block.split('\0').forEach(read);
  }, { end: '\0' });
  if (history && found.length) return asPlaces(found);

  const large = new Set();
  const shas = [...new Set(entries.map((e) => e.sha))];
  await gitLines(repo, ['cat-file', '--batch-check=%(objectname) %(objectsize)'], (line) => {
    const [sha, size] = line.split(' ');
    if (Number(size) > lookBytes) large.add(sha);
  }, { input: shas.map((sha) => `${sha}\n`).join('') });
  // With such a file, it isn't pushed whatever else is in there.
  if (large.size) {
    for (const { commit, sha, path: file } of entries) {
      if (large.has(sha)) found.push(`what is too large to look through (over ${Math.round(lookBytes / 1024 / 1024)} MB) in ${find(file) ? 'a file' : file}${commit ? ` in commit ${commit.slice(0, 10)}` : ''}`);
    }
    return asPlaces(found);
  }

  // A merge isn't in here: git leaves out what it takes for binary there, whatever it is told.
  const patch = patchReader(find);
  await gitBlocks(repo, command('-p', '--unified=0', '--no-color', '--no-ext-diff', '--no-textconv', '--text', '--src-prefix=a/', '--dst-prefix=b/'), patch.read);
  found.push(...patch.found().map(({ what, at }) => `${what} in ${at}`));
  if (history && !found.length) found.push(...(await foundInMerges(repo, find, entries.filter((e) => e.merge))));
  return asPlaces(found);
}

// The same for what somebody changed in a merge: the lines that none of its parents has in that file.
async function foundInMerges(repo, find, entries) {
  const lines = new Map();
  await readObjects(repo, [...new Set(entries.map((e) => e.sha))], (sha, bytes) => {
    const text = bytes.toString('utf8');
    if (!find.maybe(text)) return;
    const all = text.split('\n').map((line, i) => ({ line, number: i + 1, what: find(line) })).filter(({ what }) => what);
    if (all.length) lines.set(sha, all);
  });
  const held = entries.filter((e) => lines.has(e.sha));
  const wanted = new Set([...lines.values()].flat().map(({ line }) => line));
  const had = new Map();
  await readObjects(repo, [...new Set(held.flatMap((e) => e.before))], (sha, bytes) => had.set(sha, new Set(bytes.toString('utf8').split('\n').filter((line) => wanted.has(line)))));
  return held.flatMap(({ commit, sha, path: file, before }) =>
    lines.get(sha).filter(({ line }) => !before.some((old) => had.get(old)?.has(line))).map(({ what, number }) => `${what} in ${placeOf(find, file, number, commit)}`),
  );
}

// Whether nothing of what was found before is gone: the same things in the same files. The lines can have moved.
function noneGone(before, now) {
  const place = (found) => found.replace(/:\d+$/, '');
  const left = now.map(place);
  return before.every((found) => {
    const i = left.indexOf(place(found));
    if (i !== -1) left.splice(i, 1);
    return i !== -1;
  });
}

const FOUND_MAX = 500;
const listed = (places) => `${places.slice(0, 8).join('; ')}${places.length > 8 ? ` and ${places.length - 8} more` : ''}`;

// The task that was made for these places is done, and they are as they were. The same task again would end the same way, so the round waits.
// took: how long it took to look, in ms. A look that takes long isn't repeated every minute.
function stillThere(places, main, took) {
  const words = places.some((p) => p.startsWith(OTHER_PROJECT));
  return {
    status: 'retry',
    held: true,
    checks: [],
    message: `It would still publish what must not be: ${listed(places)}. The task that was made for this is done, and nothing of it is gone, so the same task isn't made again`,
    fix:
      'Make a task that takes it out of the files. ' +
      (words ? "Where the word doesn't mean the other project, hand in that task with it instead (ordinary_words in submit_for_review): once another agent has agreed, rounds leave it alone. A person can also add it in the project settings. " : '') +
      'The round goes on by itself after that.',
    wait_seconds: Math.min(3600, Math.round((20 * took) / 1000)),
    round: { main },
  };
}

// History that stays here whatever is found in it now: it was held back before (held, which the board remembers), or it went to the main branch as one commit by
// hand or by a runner. Then a merge has the very files of two of its parents, the history and that one commit. That merge never gets to the main branch itself, so
// this holds for every later round. The commit can be on the main branch, or not even that, where the git host squashed the round once more: then the two have come
// to the same files on separate ways. A branch that changed nothing hasn't, and is no such case.
async function heldBack(repo, from, head, held) {
  for (const sha of held) {
    if ((await revParse(repo, sha)) && (await isAncestor(repo, sha, head)) && !(await isAncestor(repo, sha, from))) return [`history that was held back before, up to ${sha.slice(0, 10)}`];
  }
  const merges = [];
  await gitLines(repo, ['log', '--merges', '--format=%H %T %P', `${from}..${head}`], (line) => {
    const [sha, tree, ...parents] = line.split(' ');
    merges.push({ sha, tree, parents });
  });
  const parents = [...new Set(merges.flatMap((m) => m.parents))];
  const trees = [];
  if (parents.length) await gitLines(repo, ['cat-file', '--batch-check=%(objectname)'], (tree) => trees.push(tree), { input: parents.map((sha) => `${sha}^{tree}\n`).join('') });
  const treeIn = new Map(parents.map((sha, i) => [sha, trees[i]]));
  for (const { sha, tree, parents: all } of merges) {
    const same = all.filter((parent) => treeIn.get(parent) === tree);
    if (same.length < 2) continue;
    const there = [];
    for (const parent of same) there.push(await isAncestor(repo, parent, from));
    if (!there.includes(false) || (!there.includes(true) && !(await cameApart(repo, same, tree)))) continue;
    return [`history that went to the main branch as one commit, before ${sha.slice(0, 10)}`];
  }
  return [];
}

// Whether these commits, which all have the files of `tree`, came to them each by itself: what they have in common has other files.
async function cameApart(repo, commits, tree) {
  const bases = (await git(repo, ['merge-base', '--all', ...commits], { allowFail: true })).stdout.split('\n').filter(Boolean);
  for (const base of bases) if ((await treeOf(repo, base)) === tree) return false;
  return true;
}

// The commits on the way from the main branch to head that no task brought, the newest first: [{sha, subject}]. landed: the commits that
// accepted work landed as. done: the heads of rounds that are over. A merge counts if somebody changed something in it.
async function withoutTask(repo, from, head, { landed = [], done = [] }, about) {
  const not = [from];
  for (const sha of done) if (await revParse(repo, sha)) not.push(sha);
  const range = [head, ...not.map((sha) => `^${sha}`)];
  const commits = new Map();
  await gitLines(repo, ['log', '--format=%H%x00%P%x00%s', ...range], (line) => {
    const [sha, parents, subject] = line.split('\0');
    commits.set(sha, { parents: parents.split(' '), subject });
  });
  const reach = (start, stop = new Set()) => {
    const seen = new Set();
    const stack = [start];
    while (stack.length) {
      const sha = stack.pop();
      if (seen.has(sha) || stop.has(sha) || !commits.has(sha)) continue;
      seen.add(sha);
      stack.push(...commits.get(sha).parents);
    }
    return seen;
  };
  const brought = new Set();
  for (const sha of landed) {
    if (!commits.has(sha)) continue;
    brought.add(sha);
    const [first, ...others] = commits.get(sha).parents;
    if (!others.length) continue;
    const before = reach(first);
    for (const parent of others) for (const c of reach(parent, before)) brought.add(c);
  }
  const changed = new Set();
  let merge = null;
  await gitLines(repo, ['log', '--merges', '--format=%x01%H', '-p', '--cc', '--no-color', '--no-ext-diff', '--no-textconv', ...range], (line) => {
    if (line.startsWith('\x01')) merge = line.slice(1);
    else if (line.startsWith('@@@')) changed.add(merge);
  });
  const loose = [...commits].filter(([sha, c]) => !brought.has(sha) && (c.parents.length < 2 || changed.has(sha)));
  const shown = loose.slice(0, 20).map(([sha, c]) => ({ sha: sha.slice(0, 10), subject: quiet(cleaned(c.subject, about).slice(0, 200)) }));
  return loose.length > shown.length ? [...shown, { sha: '', subject: `and ${loose.length - shown.length} more` }] : shown;
}

// A commit with the files of `commit` and the given parents, and none of its history.
async function commitOf(repo, commit, parents, message) {
  return (await git(repo, ['commit-tree', await treeOf(repo, commit), ...parents.flatMap((p) => ['-p', p]), '-m', message], { env: await committer(repo) })).stdout;
}

// What to push for head. That is head itself, unless something private is in a commit on the way there, or in one of its messages: then it
// is one commit with head's files, so that the lead's commits stay as they are and are never published. Its parents are what was pushed last
// and the main branch, so that the push only adds to the branch on the git host.
async function publishable(repo, { net, mainSha }, round, head, dirty) {
  const there = (await net(['ls-remote', 'origin', `refs/heads/${round.branch}`])).stdout.split(/\s/)[0] || null;
  // What somebody else put on that branch is left alone: the push is refused then. Ours is also what the board never heard of, because
  // something went wrong right after the push: a commit of the lead's, or one that was made here.
  const made = async () => /^Lead round \d+$/.test((await git(repo, ['log', '-1', '--format=%s', there])).stdout);
  const ours = Boolean(there && (await revParse(repo, there)) && (there === round.pushed || (await isAncestor(repo, there, head)) || (await made())));
  if (!dirty && !(ours && !(await isAncestor(repo, there, head)))) return head;
  if (ours && (await treeOf(repo, there)) === (await treeOf(repo, head)) && (await isAncestor(repo, mainSha, there))) return there;
  if (!ours || (await isAncestor(repo, there, mainSha))) return commitOf(repo, head, [mainSha], `Lead round ${round.number}`);
  return commitOf(repo, head, [there, ...((await isAncestor(repo, mainSha, there)) ? [] : [mainSha])], `Lead round ${round.number}`);
}

// After a round went to the main branch as one commit (publishable): the lead's branch takes that commit in, with its own files, or the
// next merge of the main branch would meet the same changes twice.
async function takeIn(job, head, pushed, opts) {
  const repo = job.repo_path;
  const tip = await revParse(repo, `refs/heads/${job.base_branch}`);
  if (await isAncestor(repo, pushed, tip)) return;
  const message = 'Take in what went to the main branch';
  const joined = await commitOf(repo, head, [head, pushed], message);
  if (tip === head) return land(job, tip, joined, { ...opts, confirm: null });
  const sha = await withCheckout(repo, tip, opts.workDir, 'merge', async (dir) => {
    const out = await git(dir, ['merge', '--no-ff', '--no-edit', '-m', message, joined], { allowFail: true, env: await committer(repo) });
    return out.ok ? revParse(dir, 'HEAD') : null;
  });
  if (sha) await land(job, tip, sha, { ...opts, confirm: null });
}

// The folders of other projects whose code only this machine has, by their names. The board doesn't know them.
function foldersHere({ project, repo_path: repo, round }, repos = {}) {
  const { names = [], own = [project] } = round.private ?? {};
  const known = new Set(names.map(plainWord));
  const others = Object.entries(repos).filter(([key, dir]) => key !== project && path.resolve(dir) !== path.resolve(repo)).map(([, dir]) => path.basename(path.resolve(dir)));
  return [...new Set(others)].filter((name) => name.length > 2 && !known.has(plainWord(name)) && !namedIn(name, [...own, path.basename(repo)]));
}

async function roundSteps(job, opts, log) {
  const round = { ...job.round, private: { ...job.round.private, folders: foldersHere(job, opts.repos) } };
  const repo = job.repo_path;
  const lead = job.base_branch;
  const leadSha = await revParse(repo, `refs/heads/${lead}`);
  if (!leadSha) throw new HostTrouble(`The repo has no branch ${lead}`, 'It is the branch that finished work is merged into (base_branch in the project settings).');
  const target = await roundTarget(repo, { lead, main: round.main }, opts);
  const { main, mainSha, host } = target;
  const onLead = { ...job, base_branch: lead, task: { key: `round ${round.number}`, title: '' } };

  if (round.action === 'note') {
    if (host) await roundPull(target, round, round.tasks, { open: false });
    return { status: 'passed', checks: [], round: { main } };
  }

  // The checks failed on the round for good. Whether they fail on the main branch by itself too says if the round brought that in, and then what is in
  // the round says who may have. Without that answer the board is told neither, and asks whoever fixes it. what: {tasks, loose} of the round.
  const whoseFault = async (report, what) => {
    const failed = report.checks.filter(stillFails);
    if (!failed.length) return { ...report, round: { main } };
    try {
      await brokenOnBase({ ...job, compare_base: true, base_branch: main }, mainSha, failed, opts, log);
      if (!opts.signal?.aborted) return { ...report, round: { main, ...(await what()) } };
    } catch (err) {
      log(`couldn't try ${main} by itself: ${err.message}`);
    }
    return { ...report, round: { main } };
  };

  return withRepoLock(repo, async () => {
    if (round.action === 'check') {
      const away = [];
      for (const t of round.tasks) if (t.elsewhere && !(await isAncestor(repo, t.sha, leadSha)) && !(await isAncestor(repo, t.sha, mainSha))) away.push(t.task);
      if (away.length) {
        const named = `${away.slice(0, 5).join(', ')}${away.length > 5 ? ` and ${away.length - 5} more` : ''}`;
        return {
          status: 'not_here',
          lacks: 'base',
          checks: [],
          message: `${lead} on this machine doesn't have the finished work of ${named}, which another machine merged`,
          fix: `Run the lead or the runner on the machine that merged it, or bring its branch ${lead} into the one here with \`git fetch\` and \`git merge\`. If that work is gone for good, move ${away.length > 1 ? 'those tasks' : 'the task'} out of Done.`,
        };
      }
      if (await isIn(repo, leadSha, mainSha)) return { status: 'passed', checks: [], round: { nothing: true, main } };
      if (!job.checks.length) throw new HostTrouble('The project has no check that has to pass, and nothing goes to the main branch without one', 'Add a required check in the project settings.');
      if (host) {
        mayPush(target, round);
        await openPull(target, round);
      }
      // What others put on the main branch meanwhile comes onto the lead's branch first, so that what is reviewed is what gets merged.
      const behind = !(await isAncestor(repo, mainSha, leadSha));
      const look = async (sha) => {
        const began = Date.now();
        const found = await unpublishable(repo, mainSha, sha, round.private, { held: round.held, lookBytes: opts.lookBytes });
        const same = Boolean(round.found?.length) && noneGone(round.found, found.files);
        return { sha, ...found, hold: same ? stillThere(found.files, main, Date.now() - began) : null };
      };
      // What was found the last time is looked for before the checks: they would run in vain for as long as it is there.
      const early = host && round.found?.length && !behind ? await look(leadSha) : null;
      if (early?.hold) return early.hold;
      const made = await mergedAndChecked(job, { onto: leadSha, commit: behind ? mainSha : null, message: `Merge ${main} into ${lead}`, into: onLead }, opts, log);
      if (made.report) {
        const landed = async (t) => (await revParse(repo, t.sha)) && (await isAncestor(repo, t.sha, leadSha)) && !(await isAncestor(repo, t.sha, mainSha));
        return whoseFault(made.report, async () => {
          const tasks = [];
          for (const t of round.tasks) if (await landed(t)) tasks.push(t.task);
          return { tasks, loose: await withoutTask(repo, mainSha, leadSha, round, round.private) };
        });
      }
      const head = made.sha;
      if (head !== leadSha) {
        const not = await land(onLead, leadSha, head, opts);
        if (not) return { status: 'retry', checks: [], ...not };
      }
      const tasks = [];
      for (const t of round.tasks) if ((await revParse(repo, t.sha)) && (await isAncestor(repo, t.sha, head)) && !(await isAncestor(repo, t.sha, mainSha))) tasks.push(t);
      const loose = await withoutTask(repo, mainSha, head, round, { ...round.private, home: os.homedir() });
      const ready = { status: 'passed', checks: made.checks, round: { main, head, base: mainSha, tasks: tasks.map((t) => t.task), loose } };
      if (!host) return ready;
      return afterChecks(async () => {
        const found = early?.sha === head ? early : await look(head);
        if (found.hold) return { ...found.hold, checks: made.checks };
        if (found.files.length) {
          return { status: 'failed', checks: made.checks, message: `it would publish what must not be: ${listed(found.files)}. Take it out of the files`, round: { main, found: found.files.slice(0, FOUND_MAX) } };
        }
        const pushed = await publishable(repo, target, round, head, found.history.length > 0);
        if (opts.confirm && !(await opts.confirm())) return { status: 'retry', busy: true, checks: [], message: "The board didn't say that this push is still wanted." };
        if (opts.signal?.aborted) return { status: 'retry', busy: true, checks: [], message: 'The runner was stopped.' };
        await pushLargeFiles(repo, pushed, target.net);
        await target.net(['push', '--porcelain', '--no-verify', '--no-follow-tags', '--no-signed', '--recurse-submodules=no', 'origin', `${pushed}:refs/heads/${round.branch}`]).catch(async (err) => {
          // What is pushed has everything of ours in it (publishable), and no force is used.
          const tip = await roundTip(target, round).catch(() => '');
          throw tip && !(await isAncestor(repo, tip, pushed)) ? pushedByOthers(target, round, round.pushed) : err;
        });
        const pull = await roundPull(target, { ...round, head, pushed, loose }, tasks);
        log(`${host.pull} ${pull.number} is ready for its review`);
        return { ...ready, round: { ...ready.round, pull, pushed, ...(found.history.length && { left_out: found.history.slice(0, 10) }) } };
      });
    }

    // Merging. round.head is what was reviewed: nothing newer goes with it.
    const { head } = round;
    // What the git host has of it: head itself, or one commit with its files (publishable).
    const pushed = (host && round.pushed) || head;
    for (const [sha, what] of [[head, 'reviewed'], [pushed, 'pushed']]) {
      if (!sha || !(await revParse(repo, sha))) return { status: 'not_here', lacks: 'commit', checks: [], message: `This machine doesn't have ${String(sha).slice(0, 10)}, which was ${what}`, fix: 'Run the lead or the runner on the machine that checked the round.' };
    }
    let merged = mainSha;
    let checks = [];
    const already = (await isIn(repo, head, mainSha)) || (pushed !== head && (await isIn(repo, pushed, mainSha)));
    if (!already) {
      // Checked again as it would be now: the main branch can have moved.
      if (host) {
        mayPush(target, round);
        await openPull(target, round);
        await asReviewed(target, round, pushed);
      }
      const pull = host ? await roundPull(target, round, round.tasks) : null;
      const onMain = { ...onLead, base_branch: main };
      const made = await mergedAndChecked(job, { onto: mainSha, commit: pushed, message: `Merge round ${round.number} of ${lead}`, into: host ? null : onMain }, opts, log);
      if (made.report) return whoseFault(made.report, () => ({ tasks: round.tasks.map((t) => t.task), loose: round.loose }));
      checks = made.checks;
      if (host) {
        const not = await afterChecks(async () => {
          // The git host merges into whatever is there by now. Somebody may have changed that while the round waited for its turn and ran its checks.
          await fetchBase(target.net, main);
          if ((await revParse(repo, `refs/remotes/origin/${main}`)) !== mainSha) return { status: 'retry', busy: true, checks: [], message: `${main} moved while the round was being checked.` };
          // So can they have changed where the pull request goes, which the git host doesn't look at.
          await openPull(target, { ...round, pull });
          if (opts.confirm && !(await opts.confirm())) return { status: 'retry', busy: true, checks: [], message: "The board didn't say that this merge is still wanted." };
          try {
            await host.merge(pull.number, pushed);
          } catch (err) {
            if (err.wait) throw err;
            await asReviewed(target, { ...round, pull }, pushed);
            const fix = `If ${main} is protected there, merge it yourself (${pull.url}) or let this login do it. ${err.fix ?? ''}`.trim();
            throw new HostTrouble(`${host.label} didn't merge ${host.pull} ${pull.number}: ${err.message}`, fix);
          }
          return null;
        });
        if (not) return not;
        // From here on it is merged, and the next try runs no checks.
        await fetchBase(target.net, main);
        merged = await revParse(repo, `refs/remotes/origin/${main}`);
      } else {
        const not = await land(onMain, mainSha, made.sha, opts);
        if (not) return { status: 'retry', checks: [], ...not };
        merged = made.sha;
      }
      log(`merged into ${main} as ${merged.slice(0, 10)}`);
    }
    // New work starts from what is on the main branch now. It waits if the lead's branch has moved on: the next round brings it.
    const tip = await revParse(repo, `refs/heads/${lead}`);
    if (tip !== merged && (await isAncestor(repo, tip, merged))) await land(onLead, tip, merged, { ...opts, confirm: null });
    if (pushed !== head) await takeIn(onLead, head, pushed, opts);
    return { status: 'passed', checks, round: { main, merged_sha: merged, ...(already && { already_merged: true }) } };
  });
}

// Whatever keeps a round from going on by itself is said on the board until it is gone; the lead builds on meanwhile.
async function bringRound(job, opts, log) {
  if (!job.round) return { status: 'passed', checks: [] };
  const failedFirst = [];
  try {
    const result = await roundSteps(job, { ...opts, failedFirst }, log);
    // The next try may not see it.
    return result.status === 'retry' && !result.checks.length ? { ...result, checks: failedFirst } : result;
  } catch (err) {
    throw Object.assign(err, { held: err.held ?? !err.wait, checks: failedFirst });
  }
}

// Does one job and returns what to report. Trouble of the runner's own is a "retry", never a verdict on the work.
export async function runJob(job, opts, log = () => {}) {
  const listed = opts.repos?.[job.project];
  opts = { ...opts, secrets: [] };
  // The board isn't told where a listed project is, nor any login: git can repeat one that is part of an address.
  const report = (result) => {
    if (result.checks) result = { ...result, checks: result.checks.map(forBoard) };
    if (!result.message) return result;
    let message = listed ? result.message.replaceAll(listed, 'the repo') : result.message;
    for (const secret of opts.secrets) message = message.replaceAll(secret, '***');
    return { ...result, message: message.replace(/(https?:\/\/)[^/@\s]+@/g, '$1***@') };
  };
  try {
    if (listed) job = { ...job, repo_path: listed, base_branch: ['pull_request', 'share'].includes(job.kind) ? job.base_branch : await new GitReader(listed).baseRef(job.base_branch) };
    else if (job.repo_source === 'runner') return { status: 'retry', checks: [], message: `This runner has no folder for ${job.project}.` };
    if (!job.repo_path || !fs.existsSync(job.repo_path)) return report({ status: 'retry', checks: [], message: `The runner can't see ${job.repo_path ?? 'a repo_path'}.` });
    if (job.git_host && !['pull_request', 'share'].includes(job.kind)) job = { ...job, base_branch: await hostBase(job, opts) };
    if (job.batch?.length > 1) {
      const reportMember = (member, result) => opts.reportMember(member, report(result));
      await mergeBatch(job, { ...opts, reportMember }, log);
      return { batched: true };
    }
    const lacks = await lacking(job, opts, log);
    if (lacks) return report(lacks);
    // With the files of the commit: the board can't tell that two commits have the same ones. Read before the checks run, which could
    // take the commit away.
    const tree = ['verify', 'merge'].includes(job.kind) ? await treeOf(job.repo_path, job.commit) : null;
    if (job.kind === 'verify') return report({ ...(await verify(job, opts, log)), tree });
    if (job.kind === 'merge') return report({ ...(await merge(job, opts, log)), tree });
    if (job.kind === 'pull_request') return report(await pullRequest(job, opts, log));
    if (job.kind === 'share') return report(await share(job, opts, log));
    if (job.kind === 'round') return report(await bringRound(job, opts, log));
    return report(await checkBase(job, opts, log));
  } catch (err) {
    return report({ status: 'retry', checks: err.checks ?? [], message: err.message.slice(0, 2000), ...(err.fix && { fix: err.fix }), ...(err.held && { held: true }), ...(err.wait && { wait_seconds: Math.ceil(err.wait / 1000) }), ...(err.pushed && { pull_request: err.pushed }) });
  }
}

// ---------------------------------------------------------------- client

// The kinds of job it can do, which it tells the board.
const DOING = { verify: 'verifying', merge: 'merging', base: 'checking', pull_request: 'opening a pull request for', share: 'pushing for review', round: 'bringing to the main branch:' };
// Carries the queue count from runnerClient's claim without adding a second method that mocks miss.
const WAITING = Symbol('waiting');

export function runnerClient(opts, fetchFn = fetch) {
  const call = async (method, apiPath, body, extra = {}, signal) => {
    const raw = body === undefined ? '' : JSON.stringify(body);
    // On a team board the token says who this is, and counts as the signature.
    const signed = apiPath.startsWith('/api/runner/') && !opts.token ? signedHeaders(opts.runnerKey, { method, path: apiPath, body: raw }) : {};
    const key = opts.token || opts.apiKey;
    const res = await boardFetch(`${opts.url}${apiPath}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Agent': opts.name, ...(key && { Authorization: `Bearer ${key}` }), ...signed, ...extra },
      ...(raw && { body: raw }),
      ...(signal && { signal }),
    }, { fetchFn });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status });
    return data;
  };
  const repos = Object.keys(opts.repos ?? {});
  const identity = opts.workDir ? identityOf(opts) : null;
  const timeoutMs = timeoutMsOf(opts);
  // The projects this machine has the code of: those on its list, or without one, those whose folder on the board's disk is here too. A list is
  // what its owner agreed to: of the others only what they name (npm run runner -- APP) is added.
  let here = { at: 0, keys: repos, elsewhere: {} };
  const look = async () => {
    if (Date.now() - here.at < FOLDERS_MS) return here;
    const onDisk = (await call('GET', '/api/projects', undefined, {}, opts.signal)).filter(
      (p) => p.repo_path && p.repo_source !== 'runner' && !repos.includes(p.key) && (!repos.length || opts.projects?.includes(p.key)),
    );
    const [found, not] = [onDisk.filter((p) => fs.existsSync(p.repo_path)), onDisk.filter((p) => !fs.existsSync(p.repo_path))];
    here = { at: Date.now(), keys: [...repos, ...found.map((p) => p.key)], elsewhere: Object.fromEntries(not.map((p) => [p.key, p.repo_path])) };
    return here;
  };
  const claim = async (waitSeconds, scale) => {
    const data = await call('POST', '/api/runner/claim', { kinds: Object.keys(DOING), projects: opts.projects, repos: (await look()).keys, identity, ...(timeoutMs !== null && { timeout_ms: timeoutMs }), batch: true, wait_seconds: waitSeconds, ...(scale && { scale }) }, {}, opts.signal);
    claim[WAITING] = typeof data.waiting === 'number' ? data.waiting : null;
    return data.job ?? null;
  };
  return {
    call,
    look,
    identity,
    timeoutMs,
    claim,
    claimReads: (waitSeconds) => call('POST', '/api/runner/reads/claim', { projects: repos, wait_seconds: waitSeconds }, {}, opts.signal),
    // Not opts.signal, which is why it is leaving. A board that can't be reached finds out by itself.
    leaveReads: () => call('POST', '/api/runner/reads/claim', { projects: repos, leaving: true }, {}, AbortSignal.timeout(3000)).catch(() => {}),
    // With no kinds, a board from before this gives it no job.
    leave: () => call('POST', '/api/runner/claim', { kinds: [], projects: opts.projects, repos: [], leaving: true }, {}, AbortSignal.timeout(3000)).catch(() => {}),
    answerRead: (id, answer) => call('POST', `/api/runner/reads/${encodeURIComponent(id)}/answer`, answer),
    claimPulls: async (fresh) => call('POST', '/api/runner/pulls/claim', { projects: opts.projects, repos: (await look()).keys, fresh }, {}, opts.signal),
    reportPulls: (id, seen) => call('POST', `/api/runner/pulls/${encodeURIComponent(id)}/report`, seen),
    claimMails: (body) => call('POST', '/api/runner/mails/claim', body, {}, opts.signal),
    endMails: (receiver) => call('POST', '/api/runner/mails/off', { receiver }),
    reportMail: (id, result) => call('POST', `/api/runner/mails/${encodeURIComponent(id)}/report`, result),
    claimDeliveries: (projects) => call('POST', '/api/runner/deliveries/claim', { projects }, {}, opts.signal),
    startDelivery: (body) => call('POST', '/api/runner/deliveries/start', body),
    reportDelivery: (id, body) => call('POST', `/api/runner/deliveries/${id}/report`, body),
    heartbeat: (id, lease, scale) => call('POST', `/api/runner/jobs/${id}/heartbeat`, { lease, ...(scale && { scale }) }),
    finish: (id, result) => call('POST', `/api/runner/jobs/${id}/finish`, result),
    me: () => call('GET', '/api/auth'),
    project: (key) => call('GET', `/api/projects/${encodeURIComponent(key)}`),
    loop: (key) => call('GET', `/api/projects/${encodeURIComponent(key)}/loop`),
    // Without a required check there's nothing to verify, so such a project gets the merge queue alone.
    enable: async (key, extra = {}) => {
      const at = `/api/projects/${encodeURIComponent(key)}`;
      const { checks, repo_path: onBoard, pull_requests: pulls } = await call('GET', at);
      const verification = checks.some((c) => c.required || c.required_when_paths?.length);
      return call('PATCH', at, { ...(!pulls && { merge_queue: true }), verification, ...(!onBoard && opts.repos?.[key] && { repo_source: 'runner' }), ...extra }, { 'X-Role': 'director', ...(opts.directorKey && { 'X-Director-Key': opts.directorKey }) });
    },
  };
}

export const enabledMessage = (project) =>
  `${project.key}: ${project.pull_requests ? `accepted work becomes a ${gitHost(project.pull_requests).pull}` : 'merge queue on'}${project.verification ? ' and submissions verified' : '. It has no required checks, so nothing is run on its work: add some in its settings to have it verified'} (${project.repo_source === 'runner' ? 'its code is read through the runner that has it' : `repo ${project.repo_path}`})`;

const LOOP_OVER = new Set(['completed', 'stopped', 'idle']);
// Answers what the board asks about the repos listed here, until told to stop. With once, until it has nothing more to ask.
async function serveReads(opts, client, log) {
  let trouble = 0;
  const answering = new Set();
  const told = new Set();
  const answer = async ({ id, project, op, args }) => {
    let out;
    try {
      const dir = Object.hasOwn(opts.repos, project) ? opts.repos[project] : null;
      if (!dir) throw new ReadRefused(`This runner doesn't have ${project}`);
      out = { result: await answerRead(dir, { op, args }) };
    } catch (err) {
      const refused = err instanceof ReadRefused;
      if (!refused) log(`${project}: couldn't answer ${op}: ${err.message}`);
      out = refused ? { error: err.message, refused } : { error: "git couldn't answer (the runner's output says why)" };
    }
    // One that comes too late isn't wanted any more.
    await client.answerRead(id, out).catch((err) => err.status === 404 || log(`${project}: couldn't send an answer: ${err.message}`));
  };
  while (!opts.signal?.aborted) {
    let out;
    try {
      out = await client.claimReads(opts.once ? 1 : (opts.waitSeconds ?? 25));
      trouble = 0;
    } catch (err) {
      if (opts.signal?.aborted) return;
      if (err.status >= 400 && err.status < 500) {
        log(`The board refused to read through this runner: ${err.message}`);
        return;
      }
      if (opts.once) throw err;
      trouble++; // The jobs' side says that the board can't be reached.
      await rest(Math.min(30_000, 1000 * 2 ** Math.min(trouble, 5)), opts.signal);
      continue;
    }
    for (const key of out.unknown ?? []) {
      if (!told.has(key)) log(`The board has no project ${key}`);
      told.add(key);
    }
    if (opts.once && !out.reads.length && !answering.size) return;
    for (const read of out.reads) {
      while (answering.size >= READS_AT_ONCE) await Promise.race(answering);
      const one = answer(read).finally(() => answering.delete(one));
      answering.add(one);
    }
  }
}

// Whether this machine has its runner, given what the board says of a project's (GET /runner). On a team board a teammate's doesn't count:
// commits that nobody has pushed yet are only here.
export async function hasRunnerHere({ online, machines = [] }, opts, client = runnerClient(opts)) {
  const mine = opts.token ? (await client.me().catch(() => null))?.runner?.name : null;
  return mine ? machines.some((m) => m.online && m.name === mine) : online;
}

// Takes jobs until told to stop (opts.signal), or until there are none left (once), or the loops are over. Meanwhile, answers what the
// board asks about the repos listed here.
export async function runRunner(opts, { client = runnerClient(opts), log = (line) => console.log(line) } = {}) {
  let trouble = 0;
  let sawLoop = false;
  const told = new Set();
  const held = new Map(); // merges that wait for a person: said once, not every minute
  const startedAt = Date.now();
  await sweepCheckouts(opts.workDir).catch((err) => log(`(${err.message})`));
  const fixed = Number.isInteger(opts.concurrency) && opts.concurrency >= 1 ? opts.concurrency : null;
  const scaler = opts.scaler ?? createScaler({ fixed, ...(opts.workDir && { file: path.join(opts.workDir, 'checks-at-once.json') }) });
  const logScale = (change) => {
    if (change) log(`checks at once: ${change.from === change.to ? `stays ${change.to}` : `${change.from} -> ${change.to}`} (${change.reason})`);
  };
  const places = createPlaces(scaler, { onChange: logScale });
  if (!opts.once) {
    if (fixed) log(`checks at once: fixed at ${fixed}`);
    else log(`checks at once: automatic (up to ${scaler.max}; ${scaler.reason})`);
  }

  const take = async (waitSeconds) => {
    const job = await client.claim(waitSeconds, scaler.state());
    const waiting = typeof client.claim[WAITING] === 'number' ? client.claim[WAITING] : null;
    client.claim[WAITING] = null;
    return { job: job ?? null, waiting };
  };

  const finishJob = async (job, result, heldAs, say) => {
    for (let attempt = 1; ; attempt++) {
      try {
        const out = await client.finish(job.id, { ...result, lease: job.lease });
        if (!result.held) say(`${result.status}${out.next ? ` (${out.next})` : ''}${['retry', 'not_here'].includes(result.status) ? `: ${result.message}` : ''}`);
        else if (held.get(heldAs) !== result.message) say(`waits: ${result.message}${result.fix ? `. ${result.fix}` : ''}`);
        if (result.held) held.set(heldAs, result.message);
        else held.delete(heldAs);
        break;
      } catch (err) {
        if (!boardIsAway(err) || attempt >= 5) {
          say(`couldn't report the result: ${err.message}`);
          break;
        }
        await rest(1000 * 2 ** attempt);
      }
    }
  };

  // What a run of the checks was, so that a merge later knows whether it can rest on it.
  const timeoutMs = timeoutMsOf(opts);
  const ranAs = ({ kind, setup_command }, token) =>
    ['verify', 'merge'].includes(kind) ? { identity: client.identity, setup_command, ...(timeoutMs !== null && { timeout_ms: timeoutMs }), ...(token && { most_at_once: token.peakActive }) } : {};

  const running = new Set();
  const claiming = new Set();
  let fatal = null;
  let exhausted = false;
  let loopEnded = false;
  let wakeFn = null;
  const wake = () => {
    const fn = wakeFn;
    wakeFn = null;
    fn?.();
  };
  const sleepUntilWake = () =>
    new Promise((resolve) => {
      wakeFn = resolve;
    });
  const onStopMain = () => wake();
  opts.signal?.addEventListener('abort', onStopMain, { once: true });

  const runOne = async (job, waiting) => {
    const members = job.batch?.length > 1 ? job.batch : null;
    const label = members ? members.map((m) => m.task.key).join(', ') : (job.task?.key ?? job.project);
    const heldAs = job.round ? `${label} round` : label; // Not with the check of the project's base branch.
    const say = (line) => log(`${label}: ${line}`);
    const stop = new AbortController();
    const onAbort = () => stop.abort();
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    // The board takes a job back when it's cancelled (the agent resubmitted) or handed to another machine, and refuses a token that was
    // revoked: stop working on it. Resolves with whether the board said that the job is still this runner's.
    let dropped = false;
    const finishedIds = new Set();
    // The same for each task of a batch. The others go on without it.
    const gone = new Map((members ?? []).map((m) => [m.id, new AbortController()]));
    const isDropped = (id) => gone.get(id).signal.aborted;
    const pingMember = (member) =>
      client.heartbeat(member.id, member.lease, scaler.state()).then(
        (res) => {
          logScale(scaler.onQueue(res?.waiting));
          if (scaler.canStartMore(claiming.size) || scaler.canScout(claiming.size)) wake();
          return true;
        },
        (err) => {
          if ([401, 403, 404, 409].includes(err.status)) {
            if (members) {
              if (finishedIds.has(member.id) || isDropped(member.id)) return false;
              log(`${member.task.key}: dropped: the board no longer needs it`);
              gone.get(member.id).abort();
            } else {
              dropped = true;
              stop.abort();
            }
          }
          return false;
        },
      );
    const confirm = () => {
      logScale(scaler.checkLoad());
      if (!members) return pingMember(job);
      const alive = members.filter((m) => !finishedIds.has(m.id) && !isDropped(m.id));
      if (!alive.length) return Promise.resolve(false);
      return Promise.all(alive.map(pingMember)).then((results) => {
        if (members.every((m) => finishedIds.has(m.id) || isDropped(m.id))) {
          dropped = true;
          stop.abort();
        }
        return results.every(Boolean);
      });
    };
    const confirmStack = async (stackMembers) => {
      logScale(scaler.checkLoad());
      const results = await Promise.all(stackMembers.map(pingMember));
      return results.every(Boolean);
    };
    const beat = setInterval(confirm, opts.heartbeatMs ?? HEARTBEAT_MS);
    const end = () => {
      clearInterval(beat);
      opts.signal?.removeEventListener('abort', onAbort);
    };
    // Every job takes a place before it does anything, also a merge that may rest on an earlier run: whether it can is known only once it has
    // merged, and the place it needs then would be taken. With once, nobody comes back for a job that was handed back, so all of them wait.
    // What lands runs its checks alone (checksAlone, and mergeBatch): a merge that can't rest on an earlier run, and a lead's round. That is known
    // now, so nothing gets in before it. One that waited for a person the last time may not get as far as its checks: nobody makes room for it until
    // it does. A batch is one job here: it runs the checks as often as it has to in the same place, one run after the other.
    const lands = job.kind === 'merge' ? (members ?? [job]).some((m) => !m.proven) : job.kind === 'round' && job.round?.action !== 'note';
    const waited = members ? members.every((m) => held.has(m.task.key)) : held.has(heldAs);
    const alone = lands && job.checks.length > 0 && !waited;
    let { token = null, why } = await places.take(job, { signal: stop.signal, wait: Boolean(opts.once), alone });
    const stopped = { status: 'retry', busy: true, checks: [], message: 'The runner was stopped.' };
    // What is on the base branch or the git host by now, the board has to hear of, also when it has taken the job back meanwhile.
    const stays = (res) => Boolean(res.merged_sha || res.pull_request);
    const reportMember = async (member, res) => {
      if (finishedIds.has(member.id) || (isDropped(member.id) && !stays(res))) return;
      finishedIds.add(member.id);
      if (opts.signal?.aborted && !res.merged_sha && !res.pull_request) res = stopped;
      await finishJob(member, { ...res, ...ranAs(member, token), ...(member.failed_together && { failed_together: true }) }, member.task.key, (line) => log(`${member.task.key}: ${line}`));
    };
    // The first run of the checks in a batch: what the scaler learns from.
    let firstRun = null;
    let result = stopped;
    if (why) result = { status: 'retry', busy: true, checks: [], message: `No room for another check beside those that run (${why}).` };
    if (token) {
      logScale(scaler.onQueue(waiting));
      // It may have waited, and nobody was asked for more work meanwhile.
      wake();
      if (members && !waited) say(`merging batch of ${members.length}: ${label}`);
      else if (!waited) say(`${DOING[job.kind]} ${job.round ? `round ${job.round.number}` : (job.commit?.slice(0, 10) ?? `the base branch${job.base_branch ? `, ${job.base_branch}` : ''}`)}`);
      // What runs beside this job, for judge(): a failure only counts with nothing beside it.
      const company = {
        most: () => token.peakActive,
        // From here on nothing runs beside it. Where something does, it gives its place back and waits until it can run alone. False: it was stopped.
        leave: async () => {
          if (scaler.active > 1) {
            scaler.onFinish(token, stopped);
            ({ token = null } = await places.take(job, { signal: stop.signal, wait: true, alone: true }));
          }
          if (token) Object.assign(token, { alone: true, peakActive: 1 });
          return Boolean(token) && !stop.signal.aborted;
        },
        clashed: (ran, name) => {
          const { minutes, change } = scaler.clashed(job.project, ran, name);
          say(`${name} passed alone, so nothing runs beside the checks of ${job.project} for the next ${minutes} minutes`);
          logScale(change);
        },
      };
      const ofBatch = {
        reportMember,
        confirmStack,
        isDropped,
        whenDropped: (id) => gone.get(id).signal,
        onCheckResult: (res) => {
          firstRun ??= res;
        },
      };
      result = await runJob(job, { ...opts, signal: stop.signal, confirm, company, ...(members && ofBatch) }, say);
      if (token) logScale(scaler.onFinish(token, members ? (firstRun ?? stopped) : result));
    }
    end();
    if (members) {
      if (!result.batched) for (const m of members) await reportMember(m, result);
      return;
    }
    if (dropped && !stays(result)) {
      say('dropped: the board no longer needs it');
      return;
    }
    // A run cut short by a shutdown says nothing about the work, unless it had already landed.
    if (opts.signal?.aborted && !result.merged_sha && !result.pull_request) result = stopped;
    await finishJob(job, { ...result, ...ranAs(job, token) }, heldAs, say);
  };

  const startClaim = ({ scout = false } = {}) => {
    const waitSeconds = opts.once ? 0 : scout ? Math.min(opts.waitSeconds ?? 25, 5) : (opts.waitSeconds ?? 25);
    const promise = (async () => {
      let claimed;
      try {
        claimed = await take(waitSeconds);
        trouble = 0;
        for (const [key, dir] of Object.entries((await client.look?.())?.elsewhere ?? {})) {
          if (opts.projects.includes(key) && !told.has(key)) log(`${key} is in ${dir}, which isn't on this machine. Say where it is here with --repo ${key}=<folder>`);
          told.add(key);
        }
      } catch (err) {
        if (opts.signal?.aborted || fatal) return;
        // A refusal (bad key, unknown project) won't fix itself; a board that's restarting will.
        if ((err.status >= 400 && err.status < 500) || opts.once) {
          fatal = err;
          return;
        }
        if (trouble++ === 0) log(`Can't reach the board at ${opts.url} (${err.message}); trying again.`);
        await rest(Math.min(30_000, 1000 * 2 ** Math.min(trouble, 5)), opts.signal);
        return;
      }
      const { job, waiting } = claimed ?? { job: null, waiting: null };
      if (!job) {
        if (opts.once) {
          if (!scout) exhausted = true;
          return;
        }
        if (scout && waitSeconds === 0) {
          await rest(50, opts.signal);
          return;
        }
        if (opts.untilLoopEnds && opts.projects.length && running.size === 0 && !scout) {
          const states = await Promise.all(opts.projects.map((p) => client.loop(p).then((l) => l.status, () => null)));
          sawLoop ||= states.includes('running');
          // One that hasn't started yet isn't over, for an hour.
          if ((sawLoop || Date.now() - startedAt > 3_600_000) && states.every((s) => LOOP_OVER.has(s))) loopEnded = true;
        }
        return;
      }
      exhausted = false;
      sawLoop = true;
      let work;
      work = runOne(job, waiting).finally(() => {
        running.delete(work);
        // A job that finished may unblock a queued merge (once mode) or open capacity.
        if (opts.once) exhausted = false;
        wake();
      });
      running.add(work);
    })().finally(() => {
      claiming.delete(promise);
      wake();
    });
    claiming.add(promise);
  };

  const pump = async () => {
    try {
      while (!opts.signal?.aborted && !fatal && !loopEnded) {
        logScale(scaler.checkLoad());
        // When idle, one claim is enough; once work is running, fill up to the current limit. Not while a job waits here for a place.
        while (!exhausted && !opts.signal?.aborted && !fatal && !loopEnded && (running.size === 0 ? claiming.size === 0 : places.open && scaler.canStartMore(claiming.size))) {
          startClaim({ scout: false });
        }
        // In auto continuous mode, when a job is already running and the computer has room, keep one scout
        // listening so a newly arriving job starts right away instead of waiting for the running job to finish.
        if (!opts.once && !opts.signal?.aborted && !fatal && !loopEnded && places.open && scaler.canScout(claiming.size)) {
          startClaim({ scout: true });
        }
        if (opts.once && exhausted && running.size === 0 && claiming.size === 0) break;
        if (claiming.size === 0 && running.size === 0) continue;
        await sleepUntilWake();
      }
      await Promise.all([...claiming]);
      await Promise.all([...running]);
      if (fatal) throw fatal;
    } finally {
      opts.signal?.removeEventListener('abort', onStopMain);
    }
  };
  const reads = Object.keys(opts.repos ?? {}).length > 0;
  // Work handed in while no runner was there gets its jobs from what the board reads first.
  if (opts.once && reads) await serveReads(opts, client, log);
  const done = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, done.signal]) : done.signal;
  const beside = runnerClient({ ...opts, signal });
  // Next to the jobs, which can take long.
  const reading = reads ? serveReads({ ...opts, once: false, signal }, beside, log) : null;
  const following = opts.once ? null : followPulls({ ...opts, signal }, beside, log);
  const mailing = opts.once || !opts.mailFile ? null : sendUpdates({ ...opts, signal }, beside, log);
  // Finished work goes on to users, where the project says how. Only from this machine's own board.
  const delivering = opts.once || opts.token ? null : followMain({ ...opts, signal }, beside, log);
  try {
    await pump();
    if (opts.once) await followPulls(opts, client, log);
  } finally {
    done.abort();
    await Promise.all([reading, following, mailing, delivering]);
    // Stopped, it says so. One that only ran out of work (once) is expected back, and keeps its place among the machines.
    await Promise.all([reads && beside.leaveReads(), opts.signal?.aborted && client.leave()]);
  }
}

function usage() {
  console.log(`AI Kanban runner — runs checks on submitted commits in a clean checkout, and merges accepted work.

Usage:
  npm run runner -- [PROJECT ...] [options]

Without a project it serves the ones in repos.json. If there is none, every project whose folder (as set on the board) is on this machine.
Several people can each run one on their own machine: each gets the jobs for the projects and commits it has.

Options:
  --repo <PROJECT>=<dir>   Where a project's code is on this machine, for a board that doesn't have it. Repeat for more, or list
                           them in repos.json (see repos.example.json). The board can read these projects only
  --repos-file <path>      Another file than repos.json (default: $KANBAN_REPOS_FILE)
  --enable                 Switch verification and the merge queue on for the named projects first
  --url <url>              Board URL (default: $KANBAN_URL, or localhost on $KANBAN_PORT)
  --api-key <key>          Board API key (default: $KANBAN_API_KEY)
  --runner-key <key>       Signs results (default: $KANBAN_RUNNER_KEY; must match the board's)
  --token <token>          This machine's token, on a team board: made in Team settings, under Machines (default:
                           $KANBAN_RUNNER_TOKEN, which keeps it out of the list of running programs)
  --director-key <key>     For --enable, on boards that have one (default: $KANBAN_DIRECTOR_KEY)
  --check-timeout <min>    Minutes one check may take (default: 20)
  --concurrency <n|auto>   Jobs at a time (default: auto; merges are always one at a time per project). What fails beside others runs
                           again alone before it counts
  --work-dir <dir>         Where checkouts go (default: ~/.cache/ai-kanban/runner)
  --name <name>            Name on the board (default: runner). On a team board it's the token's
  --until-loop-ends        Exit when the named projects' loops are over
  --once                   Do what's queued now and exit

It reads KANBAN_* values from this repo's .env when they aren't set. It pushes only for projects with pull requests switched on: accepted
work, to a branch of its own on "origin". On GitHub it uses the login of gh (gh auth login), or $KANBAN_GITHUB_TOKEN; on GitLab,
$KANBAN_GITLAB_TOKEN. For a server of your own, set $KANBAN_GITHUB_URL or $KANBAN_GITLAB_URL too, and $KANBAN_CA_FILE if its certificate is from
your company's own authority.
`);
}

async function main() {
  outliveReader();
  const opts = parseRunnerArgs();
  if (opts.help) return usage();
  const stop = new AbortController();
  opts.signal = stop.signal;
  opts.repos = await loadRepos({ file: opts.reposFile, flags: opts.repos, log: console.error });
  const client = runnerClient(opts);
  // A board that is down now is waited for below.
  const board = await client.me().catch((err) => (boardIsAway(err) ? null : Promise.reject(err)));
  if (board?.mode === 'team') {
    if (!board.runner) throw new Error(`${opts.url} is a team board: this machine needs a token of its own. Make one there in Team settings, under Machines, and run the command it shows`);
    if (opts.enable) throw new Error("--enable doesn't work on a team board: an admin switches verification and the merge queue on in the project's settings");
    opts.name = board.runner.name;
  }
  if (opts.enable) {
    const named = opts.projects.length ? opts.projects : Object.keys(opts.repos);
    if (!named.length) throw new Error('--enable needs a project: npm run runner -- APP --enable');
    for (const key of named) {
      const project = await client.enable(key);
      console.log(enabledMessage(project));
    }
  }
  onStop(['SIGINT', 'SIGTERM'], (_, again) => {
    if (again) process.exit(1);
    console.log('\nStopping…');
    stop.abort();
  });
  console.log(`Runner "${opts.name}" serving ${opts.projects.join(', ') || Object.keys(opts.repos).join(', ') || 'every project whose folder is on this machine,'} on ${opts.url}${opts.runnerKey ? ' (signed results)' : ''}`);
  await runRunner(opts, { client, log: (line) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${line}`) });
  process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
