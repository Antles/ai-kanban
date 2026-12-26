// Runs one agent CLI through a loop, a fresh process per turn: gets the turn from the board, starts the CLI
// in the right folder, keeps its claim alive while it works, reports what it spent, and makes sure nothing
// it held is left hanging when it stops, fails or runs out of usage. Used by scripts/loop-bridge.js.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { agentCommand, agentEnv, apartEnv, cutOffBy, deniedIn, findUsageLimit, ignoredRulesIn, keyFor, limitPatterns, limitedCommand, limitsOf, parseOutput, resetAt, troubleIn } from './agents.js';
import { afterAwake } from './awake.js';
import { boardFetch, boardIsAway, rest as waitFor } from './board-fetch.js';
import { sweep, withFolder } from './lead-folder.js';
import { endGroup, killGroup } from './processes.js';
import { TurnNote } from './turn-note.js';
import { restAfter } from './loop-agent-runner.js';
import { forgetWorktree, fromHost, git, sweepCheckouts, withCheckout } from './runner.js';
import { applyPlan, buildTextPrompt, parseReply, repairPrompt, unnamedWords } from './text-protocol.js';

const OUTPUT_KEEP = 4 * 1024 * 1024;
const BEAT_MS = 60_000;
const MAX_FRUITLESS = 5;
const MAX_REST_MS = 4 * 60 * 60_000;
const MINUTE = 60_000;
const AWAKE_MS = 2 * MINUTE;
// An agent that can't work for a reason of its own rests: [the first time, the longest]. Its work goes back without a mark against it.
const RESTS = { signed_out: [30 * MINUTE, MAX_REST_MS], offline: [MINUTE, 15 * MINUTE], missing: [10 * MINUTE, MAX_REST_MS], uncapped: [30 * MINUTE, MAX_REST_MS], broken: [30 * MINUTE, MAX_REST_MS] };
const SIGN_IN_MS = 5 * MINUTE;
const FIXABLE = ['signed_out', 'missing', 'uncapped'];
const SILENT = 'it ended with an empty answer, as happens when a command is refused';
const CUT_OFF = {
  usage: 'it ran out of usage',
  signed_out: 'its CLI is signed out',
  offline: 'it had no connection',
  asleep: 'the machine slept, and that ended its session',
  stopped: 'the lead was stopped',
  uncapped: 'it may cost money with each use, and the lead has no limit from a person that it could keep to',
};
// How long a finished turn waits for a board that isn't there. A claim lasts longer than this without a heartbeat.
const OUTAGE_MS = 60 * 60_000;
// The last line of what a CLI said about its own trouble.
const lastWords = (...texts) => {
  const said = texts.map((t) => stripVTControlCharacters(t).split('\n').map((l) => l.trim()).filter(Boolean).at(-1)).find(Boolean) ?? '';
  return said && `: ${said.length > 200 ? `${said.slice(0, 199)}…` : said}`;
};
const LOOP_OVER = new Set(['completed', 'stopped', 'idle', 'paused']);
// Checkouts for turns that only read.
const READ_DIR = path.join(os.homedir(), '.cache', 'ai-kanban', 'loop');
// Whether this machine has any connection at all. Asks nobody.
const hasNetwork = () => {
  try {
    return Object.values(os.networkInterfaces()).flat().some((i) => !i.internal && !/^(fe80:|169\.254\.)/i.test(i.address));
  } catch {
    return true; // Not allowed to look, as in some sandboxes.
  }
};

export function boardApi({ url, apiKey }, agent, fetchFn = fetch, more = {}) {
  const key = keyFor(agent, apiKey);
  return async (method, apiPath, body, { signal } = {}) => {
    const res = await boardFetch(`${url}${apiPath}`, {
      method,
      signal,
      headers: { 'Content-Type': 'application/json', 'X-Agent': agent, ...(key && { Authorization: `Bearer ${key}` }), ...more },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    }, { fetchFn });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status} on ${method} ${apiPath}`), { status: res.status, missing: data.missing, changes: data.changed_by_others });
    return data;
  };
}

// Processes to end if the bridge itself is stopped.
const running = new Map();
export function killRunning() {
  for (const [pid, how] of running) {
    how.stopped = true;
    killGroup(pid);
  }
}

// Runs a CLI to its end, or kills it (and everything it started) at the timeout or when `signal` says so. apart: its environment opens
// nothing. left: what of it could not be ended, in a line.
export function runCli({ bin, args, env, apart }, { cwd, timeoutMs, signal, started = () => {} }) {
  return new Promise((resolve) => {
    const how = { stopped: false };
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let child;
    try {
      child = spawn(bin, args, { cwd, env: apart ? apartEnv(env) : agentEnv(env), stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    } catch (error) {
      resolve({ code: null, stdout, stderr: error.message, error });
      return;
    }
    if (child.pid) {
      running.set(child.pid, how);
      started(child.pid);
    }
    let ending = null;
    const end = () => (ending ??= child.pid ? endGroup(child.pid) : Promise.resolve(null));
    // What can't be ended may never exit, and nobody waits for that.
    const cutOff = () => end().then((left) => left && finish({ code: null }));
    const limit = afterAwake(timeoutMs, () => {
      timedOut = true;
      cutOff();
    });
    signal?.addEventListener('abort', cutOff, { once: true });
    child.stdout.on('data', (d) => (stdout = (stdout + d).slice(-OUTPUT_KEEP)));
    child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-256 * 1024)));
    let done = false;
    const finish = async (out) => {
      if (done) return;
      done = true;
      const slept = limit.slept();
      limit.clear();
      signal?.removeEventListener('abort', cutOff);
      const left = await end();
      running.delete(child.pid);
      resolve({ stdout, stderr, timedOut, slept, stopped: how.stopped, ...(left && { left }), ...out });
    };
    child.on('error', (error) => finish({ code: null, error, stderr: stderr || error.message }));
    child.on('exit', (code, signal) => setTimeout(() => finish({ code, signal }), 100));
  });
}

// ------------------------------------------------------------- workspaces

// A folder that's gone has nothing in it to lose: the runner clears a task's away once it's merged, which can
// be before the reviewer's own process has ended.
const dirty = async (dir) => fs.existsSync(dir) && (await git(dir, ['status', '--porcelain'])).stdout !== '';

// The task's own worktree and branch, as the briefing's "workspace" describes it. Safe to repeat.
export async function ensureWorkspace(repo, base, { path: inside, branch }) {
  const dir = path.resolve(repo, inside); // Relative when the board doesn't know where the repo is.
  if (fs.existsSync(path.join(dir, '.git'))) return dir;
  const common = (await git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).stdout;
  const exclude = path.join(common, 'info', 'exclude');
  const known = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '';
  if (!/^\.kanban\/$/m.test(known)) {
    fs.mkdirSync(path.dirname(exclude), { recursive: true });
    fs.writeFileSync(exclude, `${known}${known && !known.endsWith('\n') ? '\n' : ''}.kanban/\n`);
  }
  await forgetWorktree(repo, dir);
  const exists = (await git(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { allowFail: true })).ok;
  await git(repo, ['worktree', 'add', ...(exists ? [dir, branch] : ['-b', branch, dir, base])]);
  return dir;
}

// Merged work is on the project's git host, and nobody has to have pulled. Brings the base branch here as it is there.
async function freshBase(repo, kind, branch, opts, log) {
  const base = branch.replace(/^origin\//, '');
  await fromHost({ repo_path: repo, git_host: kind }, [`+refs/heads/${base}:refs/remotes/origin/${base}`], opts).catch((err) => log(`${base} may be out of date here: ${err.message}`));
}

// Others on the team push to the project's git host. Brings what a turn builds on to this machine: the base branch as it is there, and the
// submitted commit that is reviewed or reworked, which it returns. A review of other code would be worse than none, so without it that throws.
export async function catchUp(repo, { action, task }, opts = {}, log = () => {}) {
  const { git_host: kind, branch } = task.workspace;
  const { commit_sha: sha, commit: named } = task.handoff ?? {};
  const commit = [sha, named].find((c) => /^[0-9a-f]{7,64}$/i.test(c ?? '')) ?? null; // What an agent wrote isn't always one.
  const has = async () => (await git(repo, ['rev-parse', '--verify', '--quiet', `${commit}^{commit}`], { allowFail: true })).ok;
  if (kind) {
    await freshBase(repo, kind, task.repo.base_branch, opts, log);
    if (commit && !(await has())) await fromHost({ repo_path: repo, git_host: kind }, [`refs/heads/${branch}`], opts).catch((err) => log(`couldn't fetch ${branch}: ${err.message}`));
  }
  if (!commit || (await has())) return commit;
  if (action === 'review') throw new Error(`Commit ${commit.slice(0, 10)} of ${task.key} isn't on this machine${kind ? ', and its git host doesn’t have it either' : ''}`);
  return null;
}

// Puts a task's folder at a submitted commit. What is newer here, or not committed, stays: that is the author's own machine.
export async function putAt(dir, branch, commit, log = () => {}) {
  const at = (await git(dir, ['rev-parse', 'HEAD'])).stdout;
  const within = async (a, b) => (await git(dir, ['merge-base', '--is-ancestor', a, b], { allowFail: true })).ok;
  if ((await within(commit, at)) || (await dirty(dir))) return;
  if (!(await within(at, commit))) log(`${branch} was at ${at.slice(0, 10)} here, and is now at the submitted ${commit.slice(0, 10)}`);
  await git(dir, ['checkout', '-q', '-B', branch, commit]);
}

// Whether a folder has exactly this commit's files: nothing newer, older or not committed.
async function isAt(dir, commit) {
  const [head, wanted] = (await git(dir, ['rev-parse', 'HEAD', `${commit}^{commit}`])).stdout.split('\n');
  return head === wanted && !(await dirty(dir));
}

// Commits whatever an agent left behind in its worktree, and returns the head.
export async function commitAll(dir, message, agent) {
  if (await dirty(dir)) {
    await git(dir, ['add', '-A']);
    const known = (await git(dir, ['config', 'user.email'], { allowFail: true })).ok;
    const env = known ? {} : { GIT_AUTHOR_NAME: agent, GIT_AUTHOR_EMAIL: `${agent}@ai-kanban.local`, GIT_COMMITTER_NAME: agent, GIT_COMMITTER_EMAIL: `${agent}@ai-kanban.local` };
    await git(dir, ['commit', '-m', message], { env });
  }
  return (await git(dir, ['rev-parse', 'HEAD'])).stdout;
}

// ------------------------------------------------------------------- turns

// What agents that work next to each other on one machine have to know of each other: whose claims need a word after the machine slept, and
// who works in which folder.
export const newShared = () => ({ beats: new Set(), folders: new Map() });

// deps.signal: stop now, and not after the turn. What is waited for then ends at once.
export function createWorker(opts, spec, deps = {}) {
  const { log = console.log, run = runCli, signal, sleep = (ms) => waitFor(ms, signal), now = Date.now, api: callBoard = boardApi(opts, spec.agent), shared = newShared(), buildMcpPrompt, fetchFn = fetch, open, signIn = async () => 'ready', noCap = async () => false, online = hasNetwork } = deps;
  const me = spec.agent;
  const note = opts.keep ? new TurnNote({ url: opts.url, project: opts.project, agent: me, dir: opts.notesDir }) : null;
  const mine = (name) => String(name ?? '').toLowerCase() === me.toLowerCase();
  const leadUrl = (turn) => `/api/lead/turns/${turn.lead_turn.id}`;
  const taskUrl = (key) => `/api/tasks/${encodeURIComponent(key)}`;
  const projectUrl = `/api/projects/${encodeURIComponent(opts.project)}`;
  let untold = false; // Whether it took a turn and hasn't asked for another since.
  const quietly = (promise) => promise.catch((err) => log(`(${err.message})`));
  // Nobody hears from this machine while it sleeps. A board on another one, which doesn't, would then give away what the agents here still
  // work on, at the first question from any of them. So after a while without a word, the claims come first.
  async function ask(...args) {
    await Promise.all([...shared.beats].filter((b) => b.late()).map((b) => b.beat()));
    return callBoard(...args);
  }
  // A turn can take an hour and cost money, so what came of it isn't thrown away because the board is restarting just then.
  async function api(method, at, body) {
    // Counted in tries and not by the clock, which goes on while the machine sleeps.
    const enough = OUTAGE_MS / (opts.pollSeconds * 1000);
    for (let tries = 0; ; tries++) {
      try {
        return await ask(method, at, body);
      } catch (err) {
        if (!boardIsAway(err) || tries >= enough || signal?.aborted) throw err;
        if (!tries) log(`Can't reach the board (${err.message}); keeping what this turn did until it is back`);
        await sleep(opts.pollSeconds * 1000);
      }
    }
  }

  // Gives back whatever of this turn the agent still holds, with a note for whoever is next. Returns
  // whether there was anything, which means the turn came to nothing.
  async function settle(turn, { reason, dir, cut = null, tail = '' }) {
    if (turn.action === 'plan') {
      // What it had planned by then is on the board. A turn that was cut short says nothing about the bet or the tasks it was for.
      return cut ? (await api('POST', `${projectUrl}/loop/release`, { interrupted: cut })).released : false;
    }
    if (turn.lead_turn) {
      if (turn.answered) return false;
      // Without an answer by now, there won't be one. If there is, the board says that the turn is over.
      return api('POST', `${leadUrl(turn)}/answer`, { failed: reason.slice(0, 1000), ...(cut && { interrupted: cut }) }).then(() => true, (err) => {
        if (err.status === 409) return false;
        throw err;
      });
    }
    if (!turn.task || !['implement', 'review'].includes(turn.action)) return false;
    const task = await api('GET', taskUrl(turn.task.key));
    if (turn.action === 'review') {
      if (task.status !== 'review' || !mine(task.review_assignee)) return false;
      await api('POST', `${taskUrl(task.key)}/release`, {});
      return true;
    }
    // A question to the Director keeps its claim: the answer brings the agent back.
    if (task.status !== 'in_progress' || !mine(task.assignee) || task.waiting_on_director) return false;
    let kept = '';
    if (dir && turn.task.workspace) {
      const before = (await git(dir, ['rev-parse', 'HEAD'])).stdout;
      const head = await commitAll(dir, `${task.key}: work in progress (${me})`, me);
      // Also what was committed before, by the agent or in a turn that was cut off too: this note takes the place of the last one.
      const base = task.repo && (await git(dir, ['merge-base', 'HEAD', task.repo.base_branch], { allowFail: true })).stdout;
      if ((head !== before || (base && head !== base)) && !(task.handoff?.commit && head.startsWith(task.handoff.commit))) kept = ` Its unfinished work is committed on ${turn.task.workspace.branch}.`;
    }
    await api('POST', `${taskUrl(task.key)}/release`, {
      checkpoint: `${me} stopped without submitting: ${reason}.${kept}${tail ? `\n\nThe end of its output:\n${tail.slice(-1500)}` : ''}`,
      ...(cut && { interrupted: cut }),
    });
    return true;
  }

  // The board's side of a turn, for an agent that only answers in text. Returns why nothing came of it, or null. {changed}: why, when the agent
  // did its work and somebody changed the task meanwhile.
  async function applyReply(turn, reply, dir, { note: turnNote } = {}) {
    const { task } = turn;
    if (turn.lead_turn) {
      if (reply.plan_error || !reply.plan) return reply.plan_error ?? 'it gave no JSON block';
      await api('POST', `${leadUrl(turn)}/answer`, { answer: reply.plan, ...(turn.commits && { commits: turn.commits }), ...(turnNote && { note: turnNote }) });
      return null;
    }
    if (turn.action === 'implement') {
      if (reply.blocked && !reply.summary) return `blocked: ${reply.blocked}`;
      const before = (await git(dir, ['merge-base', 'HEAD', task.repo.base_branch], { allowFail: true })).stdout;
      const head = await commitAll(dir, `${task.key}: ${task.title}`, me);
      const changed = head !== before;
      if (!changed && !reply.no_code) return 'it changed no files';
      const met = [...reply.criteria].filter(([n]) => n >= 1 && n <= (task.criteria ?? []).length && task.criteria[n - 1].owner !== 'human');
      // This agent has ended, so it can't be told what others changed on the task meanwhile. If that is what the task asks for, the work goes back,
      // and whoever takes it up next reads the changes in the note. Comments and ticks go to the reviewer with the work.
      const news = [];
      const asksFor = (t) => JSON.stringify([(t.criteria ?? []).map((c) => c.text), t.description ?? '', t.scope ?? []]);
      const outdated = async (changes) => {
        news.push(...changes);
        if (asksFor(await api('GET', taskUrl(task.key))) === asksFor(task)) return null;
        return { changed: `the task was changed while it was worked on, and this work doesn't take that into account (${news.join('; ')})` };
      };
      const forReviewer = () => {
        if (!news.length) return '';
        return `\n\n**For the reviewer:** this came while ${me} worked. It only answers at the end, so its work doesn't take it into account:\n\n${news.map((n) => `- ${n.replaceAll('\n', '\n  ')}`).join('\n')}`;
      };
      if (met.length) {
        const items = met.map(([n, evidence]) => ({ item: n - 1, evidence }));
        const changes = await api('POST', `${taskUrl(task.key)}/criteria`, { items }).then((t) => t.changed_by_others, (err) => err.changes ?? log(`(${err.message})`));
        const back = changes && (await outdated(changes));
        if (back) return back;
      }
      // Refused once for each time that somebody changed something.
      for (let tries = 0; ; tries++) {
        const refused = await api('POST', `${taskUrl(task.key)}/submit`, {
          summary: (reply.summary || `(${me} gave no summary)`) + forReviewer(),
          checks: reply.checks,
          ...(reply.untested && { untested: reply.untested }),
          ...(reply.first_check && { first_check: reply.first_check }),
          ...(reply.ordinary_words && { ordinary_words: reply.ordinary_words }),
          ...(changed ? { commit: head, branch: task.workspace.branch } : { no_code: true }),
        }).then(() => null, (err) => {
          if (!err.changes || tries >= 5) throw err;
          return err.changes;
        });
        const back = refused && (await outdated(refused));
        if (!refused || back) return back;
      }
    }
    if (turn.action === 'review') {
      const verdict = reply.verdict === 'reject' ? 'changes' : reply.verdict;
      if (!verdict) return 'it gave no verdict';
      if (verdict === 'changes' && !reply.feedback) return 'it asked for changes without saying which';
      // Accepting publishes these words, so silence isn't agreement.
      const unsaid = verdict === 'accept' ? unnamedWords(task.handoff?.ordinary_words, reply) : [];
      if (unsaid.length) return `it accepted the work without saying that it agrees to these words: ${unsaid.join(', ')}`;
      await api('POST', `${taskUrl(task.key)}/review`, { verdict, feedback: reply.feedback || 'Accepted without comment.', ...(reply.lesson && { lesson: reply.lesson }) });
      return null;
    }
    if (turn.action === 'verify_completion') {
      if (!reply.verdict) return 'it gave no verdict';
      if (reply.verdict !== 'accept' && reply.plan) await planned(reply.plan);
      await api('POST', `${projectUrl}/loop/verify`, { verdict: reply.verdict === 'accept' ? 'accept' : 'reject', feedback: reply.feedback || 'No reason given.' });
      return null;
    }
    if (reply.plan_error || !reply.plan) return reply.plan_error ?? 'it gave no plan';
    const out = await planned(reply.plan, turn.bet?.epic);
    if (turn.bet) return out.created.length || out.updated.length ? null : 'it planned no task';
    if (reply.plan.complete && !out.created.length && !out.updated.length) {
      const summary = typeof reply.plan.complete === 'string' ? reply.plan.complete : (reply.plan.complete.summary ?? 'Everything in the goal is done.');
      await api('POST', `${projectUrl}/loop/complete`, { summary });
      log('proposed that the project is complete');
    }
    return null;
  }
  async function planned(plan, epic) {
    const out = await applyPlan(plan, { project: opts.project, board: api, epic });
    log(`planned: ${out.created.length} new, ${out.updated.length} changed${out.problems.length ? `; refused: ${out.problems.join('; ').slice(0, 600)}` : ''}`);
    return out;
  }

  // Commands of a lead turn may only reach servers on this machine when the board, which often is one, refuses whoever has no key. An agent
  // whose commands read what others wrote could change it otherwise.
  let guarded = null;
  async function localIsSafe() {
    if (!guarded || now() - guarded.at > 10 * 60_000) {
      const status = await fetchFn(`${opts.url}/api/projects`, { signal: AbortSignal.timeout(10_000) }).then((res) => res.status, () => 0);
      guarded = { at: now(), yes: status === 401 || status === 403 };
    }
    return guarded.yes;
  }

  // Runs one turn. Returns {limit, why}: the usage-limit message if it hit one, and why nothing came of it. apart: a lead turn in a folder
  // of its own, with what setting that up said. again: what the board said about the first answer, with that answer.
  async function turnIn(turn, dir, repo, { apart, again } = {}) {
    // The board checks what a lead turn finds, so every agent answers those in text, also one that could talk to the board.
    const text = spec.protocol === 'text' || Boolean(turn.lead_turn);
    const limits = apart && turn.lead_turn.limits;
    const local = limits === 'run' && Boolean(spec.limits.run_local) && (await localIsSafe());
    const prompt = again ? repairPrompt(turn, again, apart ? { dir, local, setup: apart.setup } : {}) : text ? buildTextPrompt(turn, { project: opts.project, agent: me, ...(apart && { dir, local, setup: apart.setup }) }) : buildMcpPrompt(turn, dir);
    const logDir = apart && !opts.dryRun && spec.output === 'agy-json' ? fs.mkdtempSync(path.join(os.tmpdir(), 'ai-kanban-agy-log-')) : null;
    const logFile = logDir ? path.join(logDir, 'agy.log') : null;
    const command = apart
      ? limitedCommand(spec, limits, { prompt, dir, local, closed: [repo], logFile })
      : agentCommand(spec, 'headless', { prompt, repo, project: opts.project, board: opts.url, apiKey: opts.apiKey });
    // Headless Claude Code stops a background command after 10 minutes unless it asks for longer. A default that was set by hand stands.
    if (!apart && !turn.lead_turn && spec.output === 'claude-json' && ['implement', 'review'].includes(turn.action) && process.env.BASH_DEFAULT_TIMEOUT_MS === undefined && spec.env?.BASH_DEFAULT_TIMEOUT_MS === undefined) {
      command.env.BASH_DEFAULT_TIMEOUT_MS = '1800000';
    }
    if (opts.dryRun) {
      log(`Dry run: ${command.bin} ${JSON.stringify(command.args).slice(0, 600)} (in ${dir})`);
      return {};
    }
    // Stopped while its folder was being made. A CLI that began now would go on after this program.
    if (signal?.aborted) {
      if (logDir) fs.rmSync(logDir, { recursive: true, force: true });
      await settle(turn, { reason: CUT_OFF.stopped, dir, cut: 'stopped' });
      return { cut: 'stopped', why: CUT_OFF.stopped };
    }
    const wasClean = turn.action === 'review' && turn.task.workspace ? !(await dirty(dir)) : false;
    note?.add({ dir });
    const held = turn.lead_turn ? leadUrl(turn) : turn.task && taskUrl(turn.task.key);
    // The board can end a lead turn, for one because the agent may not see the code any more. Then its CLI stops too. So does one whose task
    // was given to somebody else.
    const over = new AbortController();
    const lost = async () => {
      if (turn.lead_turn) return true;
      const task = await callBoard('GET', taskUrl(turn.task.key)).catch(() => null);
      const [status, holder] = turn.action === 'review' ? ['review', task?.review_assignee] : ['in_progress', task?.assignee];
      return task?.status === status && Boolean(holder) && !mine(holder);
    };
    const every = opts.beatMs ?? BEAT_MS;
    let heard = now();
    const beat = async () => {
      try {
        // by_program: the agent doesn't see the answer, so what others changed on its task is kept for its own next call.
        await callBoard('POST', `${held}/heartbeat`, { by_program: true });
      } catch (err) {
        if (boardIsAway(err)) throw err;
        if (err.status === 409 && (await lost())) over.abort();
      }
      heard = now();
    };
    const mark = { late: () => now() - heard > every + 15_000, beat };
    // An agent of this program that still works in the same folder, on a task that isn't its own any more, ends first.
    const before = shared.folders.get(dir);
    if (before && (await before.lost())) {
      before.end();
      await before.done;
    }
    let done;
    const here = { lost, end: () => over.abort(), done: new Promise((resolve) => (done = resolve)) };
    if (turn.task?.workspace) shared.folders.set(dir, here);
    if (held) shared.beats.add(mark);
    const timer = held ? setInterval(() => beat().catch(() => {}), every) : null;
    const startedAt = now();
    let out;
    let logText = '';
    try {
      out = await run(command, { cwd: dir, timeoutMs: opts.turnTimeoutMinutes * 60_000, signal: over.signal, started: (pid) => note?.runs(pid) });
    } finally {
      if (logFile) {
        try {
          logText = fs.readFileSync(logFile, 'utf8');
        } catch {}
        fs.rmSync(logDir, { recursive: true, force: true });
      }
      clearInterval(timer);
      shared.beats.delete(mark);
      if (shared.folders.get(dir) === here) shared.folders.delete(dir);
      done();
    }
    if (out.left) log(out.left);
    const parsed = parseOutput(spec, out.stdout);
    if (parsed.usage) {
      await quietly(api('POST', `${projectUrl}/usage`, { ...parsed.usage, action: turn.action, duration_ms: now() - startedAt, ...(turn.task && { task: turn.task.key }), ...(spec.provider && { provider: spec.provider }) }));
    }
    if (over.signal.aborted) return { why: 'the board ended the turn' };
    const tail = `${parsed.text}\n${out.stderr}`.trim();
    if (out.error?.code === 'ENOENT') return { missing: `${spec.bin} isn't installed or isn't on the PATH` };
    const failed = out.code !== 0 || parsed.error;
    const told = failed ? troubleIn(spec, out.stdout) : '';
    const own = failed ? `${told}\n${out.stderr}`.trim().slice(-4000) : '';
    const limit = failed && !out.timedOut ? findUsageLimit(own, limitPatterns(spec)) : null;
    let cut = limit ? 'usage' : out.stopped ? 'stopped' : !failed || out.timedOut ? null : (cutOffBy(own) ?? (online() ? (out.slept > 0 ? 'asleep' : null) : 'offline'));
    const denied = !out.timedOut && !cut ? deniedIn(spec, out.stdout, logText) : null;
    const ignored = ignoredRulesIn(spec, logText, out.stderr, out.stdout);
    if (ignored) log(ignored);
    // Antigravity can end as a success with nothing to say when a command was refused.
    const silent = !failed && !out.timedOut && spec.output === 'agy-json' && !parsed.text.trim();
    let why = cut ? CUT_OFF[cut] : out.timedOut ? `it ran longer than ${opts.turnTimeoutMinutes} minutes` : failed ? `its CLI failed (${out.signal ?? `status ${out.code}`})${spec.output === 'text' ? lastWords(out.stderr, told) : lastWords(told, out.stderr)}` : null;
    if (text && !cut && !out.timedOut) {
      const reply = parseReply(parsed.text, prompt);
      try {
        // A CLI may finish its work and still exit badly, so a usable answer counts.
        const nothing = await applyReply(turn, reply, dir, { note: ignored });
        if (nothing?.changed) [cut, why] = ['changed', nothing.changed];
        else why = nothing ? (why ?? denied ?? nothing) : null;
        if (!nothing) turn.answered = true;
      } catch (err) {
        // What is wrong with an answer is mostly its form. The agent gets one chance to put that right, in the same folder.
        if (apart && !again && !denied && err.status === 400) {
          log(`the board refused its answer (${err.message.slice(0, 300)}); asking once more`);
          return turnIn(turn, dir, repo, { apart, again: { problems: err.missing ?? [err.message], reply: parsed.text } });
        }
        why = `the board refused its answer: ${err.message}`;
      }
    }
    if (wasClean && (await dirty(dir))) {
      // A reviewer that edited files anyway: its edits aren't the author's work.
      await git(dir, ['reset', '--hard', '--quiet']);
      await git(dir, ['clean', '-fdq']);
    }
    const fallback = denied ?? SILENT;
    const reason = [why ?? (silent ? fallback : 'its session ended'), ignored].filter(Boolean).join('; ');
    const left = await settle(turn, { reason, dir, cut, tail: cut && cut !== 'changed' ? '' : tail });
    // A task or a review that was handed in got done, whatever was said at the end.
    if (silent && !why && !turn.answered && (left || !['implement', 'review'].includes(turn.action))) why = fallback;
    return { cut, limit, reset: limit && resetAt(own, limitPatterns(spec), now()), why: why ?? (left ? 'its session ended without finishing' : null) };
  }

  async function runTurn(turn) {
    const { task } = turn;
    const repo = opts.repo ?? task?.repo?.path ?? turn.repo_path ?? opts.cwd ?? process.cwd();
    if (task?.workspace && !opts.dryRun) {
      const commit = await catchUp(repo, turn, opts, log);
      const dir = await ensureWorkspace(repo, task.repo.base_branch, task.workspace);
      if (commit) await putAt(dir, task.workspace.branch, commit, log);
      // What putAt leaves as it is would be reviewed in place of the submitted work. That is read in a copy of its own.
      if (turn.action === 'review' && commit && !(await isAt(dir, commit))) {
        log(`${task.workspace.branch} here has other work than the submitted ${commit.slice(0, 10)}, which is reviewed in a copy`);
        return withCheckout(repo, commit, READ_DIR, 'review', (copy) => turnIn({ ...turn, copy: true }, copy, opts.aside ? copy : repo));
      }
      return turnIn(turn, dir, repo);
    }
    const plain = !task && !opts.dryRun;
    const { base = 'HEAD', git_host: host } = (plain && (await api('GET', `${projectUrl}/repo`).catch(() => null))) || {};
    // An agent that talks to the board itself works in the clone as it is. It is told to look at this branch, and may have no login to fetch it.
    if (host) await freshBase(repo, host, base, opts, log);
    // The lead's own turns see a copy, and only as much of the world as each needs.
    if (turn.lead_turn && !opts.dryRun) {
      const files = () => api('GET', `${leadUrl(turn)}/files`);
      return withFolder(turn, { repo, base, spec, files, open }, (dir, { setup, commits }) => {
        turn.commits = commits;
        return turnIn(turn, dir, repo, { apart: { setup } });
      });
    }
    // Planning and audits read the base branch as it is, in a checkout where a stray edit does no harm.
    if ((spec.protocol === 'text' || opts.aside) && !opts.dryRun) {
      if (turn.action === 'implement') {
        await api('POST', `${taskUrl(task.key)}/release`, { checkpoint: '', interrupted: 'missing' });
        return { missing: `${spec.label} needs the project's merge queue, so each task has a folder of its own`, fix: `switch it on with npm run loop -- ${opts.project} --enable` };
      }
      return withCheckout(repo, base, READ_DIR, 'read', (dir) => turnIn(turn, dir, opts.aside ? dir : repo));
    }
    return turnIn(turn, opts.cwd && !task ? opts.cwd : repo, repo);
  }

  // A Mac that sleeps wakes for less than a minute now and then. A session that was begun in one of those would be cut off again.
  async function awakeAgain(state) {
    for (let left = AWAKE_MS; left > 0 && !state.stopping; ) {
      const from = now();
      await sleep(10_000);
      left = now() - from > 40_000 ? AWAKE_MS : left - 10_000;
    }
  }

  // Waits, unless the loop ends first, or ready() says that there is no need to wait any longer.
  async function rest(ms, state, ready = async () => false) {
    const until = now() + ms;
    while (now() < until && !state.stopping && !(await ready())) {
      const loop = await ask('GET', `${projectUrl}/loop`).catch(() => null);
      if (loop && LOOP_OVER.has(loop.status)) return loop.status !== 'paused' ? 'over' : 'paused';
      await sleep(Math.min(10_000, Math.max(0, until - now()))); // Soon enough for whoever stops or pauses it.
    }
    return null;
  }

  // Rests until what keeps this agent from working may be over, and tells the board, so that others and the daily update know.
  async function sitOut(why, reason, resting, state, known) {
    const [first, longest] = RESTS[why];
    const delayMs = resting?.why === why ? Math.min(resting.delayMs * 2, longest) : first;
    const fix = known ?? { signed_out: spec.signed_out?.fix, missing: `install ${spec.label}, or put ${spec.bin} on the PATH`, uncapped: 'start the lead again with a limit, such as --budget-cost 5 --per day, or give one in the Loop view' }[why];
    // What can be seen to be over ends the rest at once: somebody signed in, or the connection is back. Also if it is something else now,
    // such as signed in with a key that costs money: then that is told.
    const seen = !known && FIXABLE.includes(why) && (await signIn(spec)) === why;
    const gone = why === 'offline' && !online();
    let asked = now();
    const ready = async () => {
      if (gone) return online();
      if (!seen || now() - asked < SIGN_IN_MS) return false;
      asked = now();
      return (await signIn(spec)) !== why;
    };
    await quietly(api('POST', `${projectUrl}/loop/resting`, { agent: me, until: new Date(now() + delayMs).toISOString(), reason: reason.slice(0, 300), why, ...(fix && { fix }) }));
    log(`${reason.slice(0, 500)}${fix ? `. To put that right: ${fix}` : ''}. Trying again in ${Math.round(delayMs / MINUTE)} min${seen || gone ? ', or as soon as that is over' : ''}.`);
    const ended = await rest(delayMs, state, ready);
    // Still the same, as far as can be seen, so a turn would only fail. After the longest rest it takes one anyway: a CLI can be wrong about itself.
    const still = async () => (gone ? !online() : seen && (await signIn(spec)) === why);
    if (ended === null && !state.stopping && delayMs < longest && (await still())) return sitOut(why, reason, { why, delayMs }, state);
    return { why, delayMs };
  }

  // Takes turns until the loop stops. Resolves with why it ended.
  async function work(state = {}) {
    try {
      return await takeTurns(state);
    } finally {
      // The board takes a turn for running until its agent asks for the next one. Said once: whoever leaves doesn't wait for a board that is away.
      if (untold) await quietly(callBoard('POST', `${projectUrl}/loop/release`, {}));
    }
  }

  async function takeTurns(state) {
    // Nothing is waited for any more then, so going on would only spin.
    const end = () => (state.stopping = true);
    if (signal?.aborted) end();
    signal?.addEventListener('abort', end, { once: true });
    sweep();
    await quietly(sweepCheckouts(READ_DIR));
    let resting = null;
    let waitsFor = null;
    let trouble = null;
    let fruitless = 0;
    // What a worker before this one was doing when it was killed, or the machine was restarted.
    const before = await note?.left();
    if (before) {
      if (await settle(before, { reason: CUT_OFF.stopped, dir: before.dir, cut: 'stopped' }).catch((err) => (log(`(${err.message})`), false))) log(`gave back ${before.task?.key ?? `the turn (${before.action.replaceAll('_', ' ')})`}, which it was working on when it was stopped`);
      note.end();
    }
    // Whether it can work at all. If not, it has rested by the time this is answered.
    const fit = async () => {
      const at = await signIn(spec);
      if (at !== 'ready') resting = await sitOut(at, at === 'missing' ? `${spec.bin} isn't installed or isn't on the PATH` : CUT_OFF[at], resting, state);
      return at === 'ready';
    };
    if (opts.keep) await fit();
    while (!state.stopping) {
      // One that was signed out can't say how it pays either. Then that is what it says it needs.
      if (!opts.once && (await noCap(spec)) && !(await fit())) continue;
      let turn;
      try {
        turn = await ask('POST', `${projectUrl}/loop/next`, { agent: me, wait_seconds: opts.once ? 0 : opts.waitSeconds, isolated: limitsOf(spec) }, { signal });
      } catch (err) {
        if (state.stopping) break;
        if (err.status >= 400 && err.status < 500) return { ended: 'refused', reason: err.message };
        if (err.message !== trouble) log(`Board error: ${err.message}; retrying every ${opts.pollSeconds}s`);
        trouble = err.message;
        if (opts.once) return { ended: 'error', reason: err.message };
        await sleep(opts.pollSeconds * 1000);
        continue;
      }
      trouble = null;
      untold = !['stop', 'wait'].includes(turn.action);
      if (turn.action === 'stop') {
        log(`Stopping (${turn.loop_status}): ${turn.reason}`);
        return { ended: turn.loop_status, reason: turn.reason };
      }
      if (turn.action === 'wait') {
        if (turn.reason !== waitsFor) log(`Waiting: ${turn.reason}`); // said once, or days of it would fill the terminal
        waitsFor = turn.reason;
        if (opts.once) return { ended: 'wait', reason: turn.reason };
        await sleep(Math.min(turn.retry_after_seconds ?? 2, opts.pollSeconds) * 1000);
        continue;
      }
      waitsFor = null;
      // A limit can have been raised or taken away while it waited for this turn.
      if (!opts.once && (await noCap(spec, true))) {
        await quietly(settle(turn, { reason: CUT_OFF.uncapped, cut: 'uncapped' }));
        continue;
      }
      log(`${turn.action.replaceAll('_', ' ')}${turn.task ? ` ${turn.task.key}: ${turn.task.title}` : ''}`);
      const startedAt = now();
      let outcome;
      note?.begin(turn);
      let told = true;
      try {
        outcome = await runTurn(turn);
      } catch (err) {
        outcome = { why: err.message };
        await settle(turn, { reason: err.message, cut: signal?.aborted ? 'stopped' : null }).catch((e) => {
          log(`(${e.message})`);
          told = !boardIsAway(e);
        });
      }
      // When the board couldn't be told, the next start does it.
      if (told) note?.end();
      if (outcome.missing) {
        log(`${outcome.missing}${outcome.fix ? ` (${outcome.fix})` : ''}`);
        await quietly(settle(turn, { reason: outcome.missing, cut: 'missing' }));
        if (!opts.keep || opts.once) return { ended: 'missing', reason: outcome.missing };
        resting = await sitOut('missing', outcome.missing, resting, state, outcome.fix);
        continue;
      }
      if (outcome.why) log(`nothing came of it: ${outcome.why.slice(0, 500)}`);
      if (opts.once) return { ended: 'once', turn };
      if (outcome.limit) {
        if (opts.exitOnLimit) return { ended: 'limit', reason: outcome.limit };
        resting = restAfter(resting, { why: 'limit' }, now() - startedAt, now(), { retryMinutes: opts.retryMinutes });
        // When it said when, that is when. A far-off time is checked now and then, since usage can also be bought.
        if (outcome.reset) resting.delayMs = Math.min(outcome.reset - now() + 60_000, MAX_REST_MS);
        const until = new Date(outcome.reset ?? now() + resting.delayMs).toISOString();
        await quietly(api('POST', `${projectUrl}/loop/resting`, { agent: me, until, reason: outcome.limit }));
        log(`out of usage ("${outcome.limit}"); trying again in ${Math.round(resting.delayMs / 60_000)} min. Its work went back to the board.`);
        if ((await rest(resting.delayMs, state)) !== null) continue;
      } else if (outcome.cut === 'stopped') continue;
      else if (outcome.cut === 'changed') {
        // The agent did its work, so nothing is wrong with it.
        resting = null;
        fruitless = 0;
        continue;
      }
      else if (outcome.cut === 'asleep') {
        await awakeAgain(state);
        continue;
      }
      else if (outcome.cut) {
        resting = await sitOut(outcome.cut, CUT_OFF[outcome.cut], resting, state);
        continue;
      } else if (!outcome.why) resting = null;
      // An agent whose turns come to nothing slows down, so a broken setup doesn't burn through the loop.
      fruitless = outcome.why && !outcome.limit ? fruitless + 1 : 0;
      if (fruitless >= MAX_FRUITLESS) {
        const reason = `${MAX_FRUITLESS} turns in a row came to nothing; the last: ${outcome.why}`;
        if (!opts.keep) return { ended: 'broken', reason };
        // Nobody is there to start it again, so it doesn't leave.
        resting = await sitOut('broken', reason, resting, state);
        fruitless = MAX_FRUITLESS - 1;
        continue;
      }
      if (fruitless) await sleep(Math.min(120_000, opts.pollSeconds * 1000 * 2 ** (fruitless - 1)));
    }
    return { ended: 'asked' };
  }

  return { name: me, spec, work, runTurn };
}
