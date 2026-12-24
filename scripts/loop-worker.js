// Runs one agent CLI through a loop, a fresh process per turn: gets the turn from the board, starts the CLI
// in the right folder, keeps its claim alive while it works, reports what it spent, and makes sure nothing
// it held is left hanging when it stops, fails or runs out of usage. Used by scripts/loop-bridge.js.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agentCommand, agentEnv, apartEnv, findUsageLimit, keyFor, limitPatterns, limitedCommand, limitsOf, parseOutput, resetAt } from './agents.js';
import { boardFetch, boardIsAway } from './board-fetch.js';
import { sweep, withFolder } from './lead-folder.js';
import { restAfter } from './loop-agent-runner.js';
import { fromHost, git, withCheckout } from './runner.js';
import { applyPlan, buildTextPrompt, parseReply, repairPrompt } from './text-protocol.js';

const OUTPUT_KEEP = 4 * 1024 * 1024;
const BEAT_MS = 60_000;
const MAX_FRUITLESS = 5;
const MAX_REST_MS = 4 * 60 * 60_000;
// How long a finished turn waits for a board that isn't there. A claim lasts longer than this without a heartbeat.
const OUTAGE_MS = 60 * 60_000;
const LOOP_OVER = new Set(['completed', 'stopped', 'idle', 'paused']);
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function boardApi({ url, apiKey }, agent, fetchFn = fetch) {
  const key = keyFor(agent, apiKey);
  return async (method, apiPath, body) => {
    const res = await boardFetch(`${url}${apiPath}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Agent': agent, ...(key && { Authorization: `Bearer ${key}` }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    }, { fetchFn });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status} on ${method} ${apiPath}`), { status: res.status, missing: data.missing });
    return data;
  };
}

// Processes to end if the bridge itself is stopped.
const running = new Set();
export function killRunning() {
  for (const pid of running) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {}
  }
}

// Runs a CLI to its end, or kills it (and everything it started) at the timeout or when `signal` says so. apart: its environment opens
// nothing.
export function runCli({ bin, args, env, apart }, { cwd, timeoutMs, signal }) {
  return new Promise((resolve) => {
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
    if (child.pid) running.add(child.pid);
    const kill = () => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {}
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    signal?.addEventListener('abort', kill, { once: true });
    child.stdout.on('data', (d) => (stdout = (stdout + d).slice(-OUTPUT_KEEP)));
    child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-256 * 1024)));
    let done = false;
    const finish = (out) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', kill);
      running.delete(child.pid);
      if (child.pid) kill();
      resolve({ stdout, stderr, timedOut, ...out });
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
  await git(repo, ['worktree', 'prune']);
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

export function createWorker(opts, spec, deps = {}) {
  const { log = console.log, run = runCli, sleep = realSleep, now = Date.now, api: ask = boardApi(opts, spec.agent), buildMcpPrompt, fetchFn = fetch, open } = deps;
  const me = spec.agent;
  const mine = (name) => String(name ?? '').toLowerCase() === me.toLowerCase();
  const leadUrl = (turn) => `/api/lead/turns/${turn.lead_turn.id}`;
  const taskUrl = (key) => `/api/tasks/${encodeURIComponent(key)}`;
  const projectUrl = `/api/projects/${encodeURIComponent(opts.project)}`;
  const quietly = (promise) => promise.catch((err) => log(`(${err.message})`));
  // A turn can take an hour and cost money, so what came of it isn't thrown away because the board is restarting just then.
  async function api(method, at, body) {
    const until = now() + OUTAGE_MS;
    for (let tries = 0; ; tries++) {
      try {
        return await ask(method, at, body);
      } catch (err) {
        if (!boardIsAway(err) || now() >= until) throw err;
        if (!tries) log(`Can't reach the board (${err.message}); keeping what this turn did until it is back`);
        await sleep(opts.pollSeconds * 1000);
      }
    }
  }

  // Gives back whatever of this turn the agent still holds, with a note for whoever is next. Returns
  // whether there was anything, which means the turn came to nothing.
  async function settle(turn, { reason, dir, outOfUsage = false, tail = '' }) {
    if (turn.lead_turn) {
      if (turn.answered) return false;
      // Without an answer by now, there won't be one. If there is, the board says that the turn is over.
      return api('POST', `${leadUrl(turn)}/answer`, { failed: reason.slice(0, 1000), ...(outOfUsage && { out_of_usage: true }) }).then(() => true, (err) => {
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
      if (head !== before) kept = ` Its unfinished work is committed on ${turn.task.workspace.branch}.`;
    }
    await api('POST', `${taskUrl(task.key)}/release`, {
      checkpoint: `${me} stopped without submitting: ${reason}.${kept}${tail ? `\n\nThe end of its output:\n${tail.slice(-1500)}` : ''}`,
      ...(outOfUsage && { out_of_usage: true }),
    });
    return true;
  }

  // The board's side of a turn, for an agent that only answers in text. Returns why nothing came of it, or null.
  async function applyReply(turn, reply, dir) {
    const { task } = turn;
    if (turn.lead_turn) {
      if (reply.plan_error || !reply.plan) return reply.plan_error ?? 'it gave no JSON block';
      await api('POST', `${leadUrl(turn)}/answer`, { answer: reply.plan, ...(turn.commits && { commits: turn.commits }) });
      return null;
    }
    if (turn.action === 'implement') {
      if (reply.blocked && !reply.summary) return `blocked: ${reply.blocked}`;
      const before = (await git(dir, ['merge-base', 'HEAD', task.repo.base_branch], { allowFail: true })).stdout;
      const head = await commitAll(dir, `${task.key}: ${task.title}`, me);
      const changed = head !== before;
      if (!changed && !reply.no_code) return 'it changed no files';
      const met = [...reply.criteria].filter(([n]) => n >= 1 && n <= (task.criteria ?? []).length && task.criteria[n - 1].owner !== 'human');
      if (met.length) await quietly(api('POST', `${taskUrl(task.key)}/criteria`, { items: met.map(([n, evidence]) => ({ item: n - 1, evidence })) }));
      await api('POST', `${taskUrl(task.key)}/submit`, {
        summary: reply.summary || `(${me} gave no summary)`,
        checks: reply.checks,
        ...(reply.first_check && { first_check: reply.first_check }),
        ...(changed ? { commit: head, branch: task.workspace.branch } : { no_code: true }),
      });
      return null;
    }
    if (turn.action === 'review') {
      const verdict = reply.verdict === 'reject' ? 'changes' : reply.verdict;
      if (!verdict) return 'it gave no verdict';
      if (verdict === 'changes' && !reply.feedback) return 'it asked for changes without saying which';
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
    const prompt = again ? repairPrompt(turn, again) : text ? buildTextPrompt(turn, { project: opts.project, agent: me, ...(apart && { dir, local, setup: apart.setup }) }) : buildMcpPrompt(turn, dir);
    const command = apart
      ? limitedCommand(spec, limits, { prompt, dir, local, closed: [repo] })
      : agentCommand(spec, 'headless', { prompt, repo, project: opts.project, board: opts.url, apiKey: opts.apiKey });
    if (opts.dryRun) {
      log(`Dry run: ${command.bin} ${JSON.stringify(command.args).slice(0, 600)} (in ${dir})`);
      return {};
    }
    const wasClean = turn.action === 'review' && turn.task.workspace ? !(await dirty(dir)) : false;
    const held = turn.lead_turn ? leadUrl(turn) : turn.task && taskUrl(turn.task.key);
    // The board can end a lead turn, for one because the agent may not see the code any more. Then its CLI stops too.
    const over = new AbortController();
    const beat = held ? setInterval(() => ask('POST', `${held}/heartbeat`, {}).catch((err) => turn.lead_turn && err.status === 409 && over.abort()), opts.beatMs ?? BEAT_MS) : null;
    const startedAt = now();
    let out;
    try {
      out = await run(command, { cwd: dir, timeoutMs: opts.turnTimeoutMinutes * 60_000, signal: over.signal });
    } finally {
      clearInterval(beat);
    }
    const parsed = parseOutput(spec, out.stdout);
    if (parsed.usage) {
      await quietly(api('POST', `${projectUrl}/usage`, { ...parsed.usage, action: turn.action, duration_ms: now() - startedAt, ...(turn.task && { task: turn.task.key }), ...(spec.provider && { provider: spec.provider }) }));
    }
    if (over.signal.aborted) return { why: 'the board ended the turn' };
    const tail = `${parsed.text}\n${out.stderr}`.trim();
    if (out.error?.code === 'ENOENT') return { missing: `${spec.bin} isn't installed or isn't on the PATH` };
    const failed = out.code !== 0 || parsed.error;
    const limit = failed && !out.timedOut ? findUsageLimit(tail.slice(-4000), limitPatterns(spec)) : null;
    let why = out.timedOut ? `it ran longer than ${opts.turnTimeoutMinutes} minutes` : failed ? `its CLI failed (${out.signal ?? `status ${out.code}`})` : null;
    if (text && !limit && !out.timedOut) {
      const reply = parseReply(parsed.text, prompt);
      try {
        // A CLI may finish its work and still exit badly, so a usable answer counts.
        const nothing = await applyReply(turn, reply, dir);
        why = nothing ? (why ?? nothing) : null;
        if (!nothing) turn.answered = true;
      } catch (err) {
        // What is wrong with an answer is mostly its form. The agent gets one chance to put that right, in the same folder.
        if (apart && !again && err.status === 400) {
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
    const left = await settle(turn, { reason: limit ? 'it ran out of usage' : (why ?? 'its session ended'), dir, outOfUsage: Boolean(limit), tail: limit ? '' : tail });
    return { limit, reset: limit && resetAt(tail.slice(-4000), limitPatterns(spec), now()), why: why ?? (left ? 'its session ended without finishing' : null) };
  }

  async function runTurn(turn) {
    const { task } = turn;
    const repo = opts.repo ?? task?.repo?.path ?? turn.repo_path ?? opts.cwd ?? process.cwd();
    if (task?.workspace && !opts.dryRun) {
      const commit = await catchUp(repo, turn, opts, log);
      const dir = await ensureWorkspace(repo, task.repo.base_branch, task.workspace);
      if (commit) await putAt(dir, task.workspace.branch, commit, log);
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
        await api('POST', `${taskUrl(task.key)}/release`, { checkpoint: '', out_of_usage: true });
        return { missing: `${spec.label} needs the project's merge queue, so each task has a folder of its own (npm run loop -- ${opts.project} --enable)` };
      }
      return withCheckout(repo, base, path.join(os.homedir(), '.cache', 'ai-kanban', 'loop'), 'read', (dir) => turnIn(turn, dir, opts.aside ? dir : repo));
    }
    return turnIn(turn, opts.cwd && !task ? opts.cwd : repo, repo);
  }

  // Waits, unless the loop ends first.
  async function rest(ms, state) {
    const until = now() + ms;
    while (now() < until && !state.stopping) {
      const loop = await ask('GET', `${projectUrl}/loop`).catch(() => null);
      if (loop && LOOP_OVER.has(loop.status)) return loop.status !== 'paused' ? 'over' : 'paused';
      await sleep(Math.min(60_000, Math.max(0, until - now())));
    }
    return null;
  }

  // Takes turns until the loop stops. Resolves with why it ended.
  async function work(state = {}) {
    sweep();
    let resting = null;
    let waitsFor = null;
    let fruitless = 0;
    while (!state.stopping) {
      let turn;
      try {
        turn = await ask('POST', `${projectUrl}/loop/next`, { agent: me, wait_seconds: opts.once ? 0 : opts.waitSeconds, isolated: limitsOf(spec) });
      } catch (err) {
        if (err.status >= 400 && err.status < 500) return { ended: 'refused', reason: err.message };
        log(`Board error: ${err.message}; retrying in ${opts.pollSeconds}s`);
        if (opts.once) return { ended: 'error', reason: err.message };
        await sleep(opts.pollSeconds * 1000);
        continue;
      }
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
      log(`${turn.action.replaceAll('_', ' ')}${turn.task ? ` ${turn.task.key}: ${turn.task.title}` : ''}`);
      const startedAt = now();
      let outcome;
      try {
        outcome = await runTurn(turn);
      } catch (err) {
        outcome = { why: err.message };
        await quietly(settle(turn, { reason: err.message }));
      }
      if (outcome.missing) {
        log(outcome.missing);
        await quietly(settle(turn, { reason: outcome.missing, outOfUsage: true }));
        return { ended: 'missing', reason: outcome.missing };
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
      } else resting = null;
      // An agent whose turns come to nothing slows down, so a broken setup doesn't burn through the loop.
      fruitless = outcome.why && !outcome.limit ? fruitless + 1 : 0;
      if (fruitless >= MAX_FRUITLESS) return { ended: 'broken', reason: `${MAX_FRUITLESS} turns in a row came to nothing; the last: ${outcome.why}` };
      if (fruitless) await sleep(Math.min(120_000, opts.pollSeconds * 1000 * 2 ** (fruitless - 1)));
    }
    return { ended: 'asked' };
  }

  return { name: me, spec, work, runTurn };
}
