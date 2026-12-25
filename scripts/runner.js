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
import { gitHost } from '../src/pull-request.js';
import { signedHeaders } from '../src/runner-auth.js';
import { afterAwake } from './awake.js';
import { boardFetch, boardIsAway, rest } from './board-fetch.js';
import { readJson, readText } from './files.js';
import { CERT_FIX, HOSTS, HostTrouble } from './git-hosts.js';
import { sendUpdates } from './mailer.js';
import { followMain } from './deliver.js';
import { endGroup, isStill, newProcess, onStop, outliveReader, thisProcess } from './processes.js';
import { loadRepos, parseRepo } from './repos.js';
import { createPlaces, createScaler } from './runner-scale.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUTPUT_KEEP = 64 * 1024;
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

// Runs git without hooks, signing or prompts, so nothing in the repo's config runs or waits for a person.
export function git(cwd, args, { allowFail = false, env = {}, timeout = 0 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-C', cwd, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout, env: { ...withoutKeys(), GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true', ...env } },
      (err, stdout, stderr) => {
        const out = { ok: !err, code: err ? err.code : 0, stdout: stdout.trimEnd(), stderr: `${String(stderr).trim()}${err?.killed ? `\nIt took longer than ${timeout / 1000} seconds.` : ''}`.trim() };
        if (err && !allowFail) reject(new GitFailure(`git ${args[0]} failed: ${out.stderr || out.stdout || err.message}`));
        else resolve(out);
      },
    );
  });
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
export function runCommand(command, cwd, { timeoutMs, signal } = {}) {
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

async function runCheck({ name, command }, dir, opts, log) {
  const result = await runCommand(command, dir, limits(opts));
  log(`${name}: ${result.passed ? 'passed' : result.timed_out ? 'timed out' : 'FAILED'} (${(result.duration_ms / 1000).toFixed(1)} s)`);
  return { name, ...result };
}

// Runs the setup and every check in a checkout. A broken setup fails every check that needed it, with not_run: the check itself never ran.
async function runChecks(job, dir, opts, log) {
  const results = [];
  if (!job.checks.length) return results;
  const broken = await setUp(job, dir, opts, log);
  if (broken) return job.checks.map((c) => ({ ...broken, name: c.name, not_run: true, output_tail: `The setup command failed (${job.setup_command}), so this didn't run.\n${broken.output_tail}` }));
  for (const check of job.checks) results.push(await runCheck(check, dir, opts, log));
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

// Runs the checks that failed on a submitted commit once more, in a new checkout, and notes on each how that went (`rerun`). They stay failed:
// it only tells the agent and the board whether the same commit can also pass. One that timed out would take as long again, and one that failed
// beside others before has run twice already. Whatever goes wrong in here says nothing about the work, so the first results stand as they are.
async function runAgain(job, failed, opts, log) {
  const again = failed.filter((c) => !c.timed_out && !c.not_run && !c.beside_others);
  const stopped = () => Boolean(opts.signal?.aborted);
  if (!again.length || stopped()) return;
  log(`running again on the same commit: ${again.map((c) => c.name).join(', ')}`);
  try {
    await withCheckout(job.repo_path, job.commit, opts.workDir, 'verify', async (dir) => {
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

// Which of the failed checks also fail on the base branch, so this work isn't to blame for them. Notes it on each, too (`fails_on_base`).
async function brokenOnBase(job, baseSha, failed, opts, log) {
  if (!job.compare_base || !failed.length) return [];
  log(`checking whether ${job.base_branch} fails too`);
  const names = new Set(failed.map((c) => c.name));
  const results = await withCheckout(job.repo_path, baseSha, opts.workDir, 'base', (dir) =>
    runChecks({ ...job, checks: job.checks.filter((c) => names.has(c.name)) }, dir, opts, () => {}),
  );
  const broken = results.filter((r) => !r.passed).map((r) => r.name);
  for (const c of failed) if (broken.includes(c.name)) c.fails_on_base = true;
  return broken;
}

// ------------------------------------------------------------------ jobs

async function verify(job, opts, log) {
  const repo = job.repo_path;
  const baseSha = await revParse(repo, job.base_branch);
  // A base branch that is behind the one the team merges into can't be blamed for anything.
  if (!(await hasLanded(job, baseSha))) job = { ...job, compare_base: false };
  const checks = await judge(() => withCheckout(repo, job.commit, opts.workDir, 'verify', (dir) => runChecks(job, dir, opts, log)), opts, log);
  const failed = checks.filter((c) => !c.passed);
  if (failed.length) {
    await runAgain(job, failed, opts, log);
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
  return { status: checks.every((c) => c.passed) ? 'passed' : 'failed', checks, base_sha: baseSha };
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
      // What lands has passed with nothing of this runner beside it: a check can also pass on what another job has started, such as its server.
      if (!proven && job.checks.length && opts.company && !(await opts.company.leave())) throw new Error('The runner was stopped.');
      // The merge is in this folder. A second run gets a new one, without what the first has left in it.
      let used = false;
      const inFolder = (fn) => (used ? withCheckout(repo, mergedSha, opts.workDir, 'merge', fn) : ((used = true), fn(dir)));
      const checks = proven ? [] : await judge(() => inFolder((folder) => runChecks(job, folder, opts, log)), opts, log);
      const failed = checks.filter((c) => !c.passed);
      if (failed.length) {
        const broken = await brokenOnBase(job, baseSha, failed, opts, log);
        return { status: 'failed', checks, base_sha: baseSha, ...(broken.length === failed.length && { base_broken: broken }) };
      }
      if (!already) {
        const not = await land(job, baseSha, mergedSha, opts);
        if (not) return { status: 'retry', checks: [], ...not };
        log(`landed on ${job.base_branch} as ${mergedSha.slice(0, 10)}`);
      }
      await tidy(job, mergedSha);
      return { status: 'passed', checks, base_sha: baseSha, merged_sha: mergedSha, ...(proven && { proven_by: proven.job_id }) };
    });
  });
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

// Does one job and returns what to report. Trouble of the runner's own is a "retry", never a verdict on the work.
export async function runJob(job, opts, log = () => {}) {
  const listed = opts.repos?.[job.project];
  opts = { ...opts, secrets: [] };
  // The board isn't told where a listed project is, nor any login: git can repeat one that is part of an address.
  const report = (result) => {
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
    const lacks = await lacking(job, opts, log);
    if (lacks) return report(lacks);
    if (job.kind === 'verify') return report(await verify(job, opts, log));
    if (job.kind === 'merge') return report(await merge(job, opts, log));
    if (job.kind === 'pull_request') return report(await pullRequest(job, opts, log));
    if (job.kind === 'share') return report(await share(job, opts, log));
    return report(await checkBase(job, opts, log));
  } catch (err) {
    return report({ status: 'retry', checks: [], message: err.message.slice(0, 2000), ...(err.fix && { fix: err.fix }), ...(err.held && { held: true }), ...(err.wait && { wait_seconds: Math.ceil(err.wait / 1000) }), ...(err.pushed && { pull_request: err.pushed }) });
  }
}

// ---------------------------------------------------------------- client

// The kinds of job it can do, which it tells the board.
const DOING = { verify: 'verifying', merge: 'merging', base: 'checking', pull_request: 'opening a pull request for', share: 'pushing for review' };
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
    const data = await call('POST', '/api/runner/claim', { kinds: Object.keys(DOING), projects: opts.projects, repos: (await look()).keys, identity, ...(timeoutMs !== null && { timeout_ms: timeoutMs }), wait_seconds: waitSeconds, ...(scale && { scale }) }, {}, opts.signal);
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
  const scaler = opts.scaler ?? createScaler({ fixed });
  const logScale = (change) => {
    if (change) log(`checks at once: ${change.from} -> ${change.to} (${change.reason})`);
  };
  const places = createPlaces(scaler, { onChange: logScale });
  if (!opts.once) {
    if (fixed) log(`checks at once: fixed at ${fixed}`);
    else log(`checks at once: automatic (starts at ${scaler.limit}, up to ${scaler.max})`);
  }

  const take = async (waitSeconds) => {
    const job = await client.claim(waitSeconds, scaler.state());
    const waiting = typeof client.claim[WAITING] === 'number' ? client.claim[WAITING] : null;
    client.claim[WAITING] = null;
    return { job: job ?? null, waiting };
  };

  const finishJob = async (job, result, label, say) => {
    for (let attempt = 1; ; attempt++) {
      try {
        const out = await client.finish(job.id, { ...result, lease: job.lease });
        if (!result.held) say(`${result.status}${out.next ? ` (${out.next})` : ''}${['retry', 'not_here'].includes(result.status) ? `: ${result.message}` : ''}`);
        else if (held.get(label) !== result.message) say(`waits: ${result.message}${result.fix ? `. ${result.fix}` : ''}`);
        if (result.held) held.set(label, result.message);
        else held.delete(label);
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
    const label = job.kind === 'base' ? job.project : job.task.key;
    const say = (line) => log(`${label}: ${line}`);
    const stop = new AbortController();
    const onAbort = () => stop.abort();
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    // The board takes a job back when it's cancelled (the agent resubmitted) or handed to another machine, and refuses a token that was
    // revoked: stop working on it. Resolves with whether the board said that the job is still this runner's.
    let dropped = false;
    const confirm = () => {
      logScale(scaler.checkLoad());
      return client.heartbeat(job.id, job.lease, scaler.state()).then(
        (res) => {
          logScale(scaler.onQueue(res?.waiting));
          if (scaler.canStartMore(claiming.size) || scaler.canScout(claiming.size)) wake();
          return true;
        },
        (err) => {
          if ([401, 403, 404, 409].includes(err.status)) {
            dropped = true;
            stop.abort();
          }
          return false;
        },
      );
    };
    const beat = setInterval(confirm, HEARTBEAT_MS);
    const end = () => {
      clearInterval(beat);
      opts.signal?.removeEventListener('abort', onAbort);
    };
    // Every job takes a place before it does anything, also a merge that may rest on an earlier run: whether it can is known only once it has
    // merged, and the place it needs then would be taken. With once, nobody comes back for a job that was handed back, so all of them wait.
    // A merge runs its checks alone. Where it can't rest on an earlier run that is known now, so nothing gets in before it.
    const alone = job.kind === 'merge' && !job.proven && job.checks.length > 0;
    let { token = null, why } = await places.take(job, { signal: stop.signal, wait: Boolean(opts.once), alone });
    const stopped = { status: 'retry', busy: true, checks: [], message: 'The runner was stopped.' };
    let result = stopped;
    if (why) result = { status: 'retry', busy: true, checks: [], message: `No room for another check beside those that run (${why}).` };
    if (token) {
      logScale(scaler.onQueue(waiting));
      // It may have waited, and nobody was asked for more work meanwhile.
      wake();
      if (!held.has(label)) say(`${DOING[job.kind]} ${job.commit?.slice(0, 10) ?? `the base branch${job.base_branch ? `, ${job.base_branch}` : ''}`}`);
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
      result = await runJob(job, { ...opts, signal: stop.signal, confirm, company }, say);
      if (token) logScale(scaler.onFinish(token, result));
    }
    end();
    if (dropped) {
      say('dropped: the board no longer needs it');
      return;
    }
    // A run cut short by a shutdown says nothing about the work, unless it had already landed.
    if (opts.signal?.aborted && !result.merged_sha && !result.pull_request) result = stopped;
    // What this run of the checks was, so that a merge later knows whether it can rest on it.
    const timeoutMs = timeoutMsOf(opts);
    const ran = ['verify', 'merge'].includes(job.kind) ? { identity: client.identity, setup_command: job.setup_command, ...(timeoutMs !== null && { timeout_ms: timeoutMs }), ...(token && { most_at_once: token.peakActive }) } : {};
    await finishJob(job, { ...result, ...ran }, label, say);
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
