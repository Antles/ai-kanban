// The queue of work the host runner (scripts/runner.js) does for the board: run a submission's checks on
// its exact commit in a clean checkout ("verify"), land accepted work on the base branch ("merge"), and
// check the base branch itself before a loop may complete ("base").
//
// The board never runs a command and never writes to a repo. It hands out jobs, records what the runner
// found as proof, and moves the task on: verified work goes to a reviewer, failed work goes back to its
// agent with the output, and accepted work is done once it is on the base branch. In a project with pull requests, accepted work
// is pushed to a branch of its own instead ("pull_request") and stays accepted until it is merged on the git host.
//
// Several machines can work for one board, each with its own runner. A job is handed to one of them at a time. A commit may exist only
// where its agent works, so that person's machines are asked first, and a machine that lacks something says so ("not_here") and the next
// one is asked: that says nothing about the work.
import crypto from 'node:crypto';
import { conflictedBefore, isConflictBounce, mergeStep, reworkNote } from './accepted.js';
import { detached } from './caller.js';
import { matchesAny } from './glob.js';
import { normSeen } from './pull-follow.js';
import { gitHost, landsLater, pullRequestText, taskBranch } from './pull-request.js';
import { ApiError, csv, list, now, num, obj, oneOf, requireAgent, same, text } from './validate.js';

// round: a lead's finished round on its way to the main branch (rounds.js).
export const JOB_KINDS = ['verify', 'merge', 'base', 'pull_request', 'share', 'round'];
// The ones that push to the git host. Trouble there says nothing about the work, so they are tried until it is over.
const ON_HOST = ['pull_request', 'share'];
const ON_HOST_SQL = "('pull_request', 'share')";
// Work that is accepted already, or a lead's finished round: before all submissions (KB-172).
const FIRST = ['merge', 'pull_request', 'share', 'round'];
// The ones that move the lead's branch, one at a time per project: each is tested on top of the one before, and a round reads that branch too.
const LANDS = ['merge', 'round'];
// The loop of a project whose lead is at work, neither paused nor stopped. project: its id, in SQL.
const leadRunsSql = (project) => `SELECT 1 FROM project_loops l WHERE l.project_id = ${project} AND l.status = 'running' AND json_extract(l.config, '$.mode') = 'lead'`;
// Whether a queued job (j, with w: the task it waits for) can be handed out as things are now.
const MAY_RUN_SQL = `(w.id IS NULL OR w.status = 'done' OR w.shelved = 1)
  -- A round waits while its lead is paused or stopped: nothing goes to the main branch then.
  AND (j.kind <> 'round' OR EXISTS (${leadRunsSql('j.project_id')}))
  AND NOT (j.kind IN ('merge', 'round') AND EXISTS (
    SELECT 1 FROM runner_jobs m WHERE m.project_id = j.project_id AND m.kind IN ('merge', 'round') AND m.status = 'running'))`;
// What a runner can do that doesn't say: one from before pull requests.
const OLD_KINDS = ['verify', 'merge', 'base'];
export const JOB_OUTCOMES = ['passed', 'failed', 'retry', 'not_here'];
// What "not_here" can be about: the commit, or a base branch that has the work merged on another machine before.
const LACKS = ['commit', 'base'];
// How long a machine that lacks something isn't asked for the same job again.
const PASS_MS = 5 * 60_000;
// How long until a merge is tried again that somebody's uncommitted work is in the way of.
const HELD_MS = 60_000;
// How long a job waits for the machines of its agent's owner when they are busy, before others are asked.
const HEAD_START_MS = 60_000;
// What each priority counts for in the queue, as time waited (inTurn): an hour a level.
const AHEAD_MS = { urgent: 3 * 3_600_000, high: 2 * 3_600_000, medium: 3_600_000, low: 0 };
// A running job whose runner hasn't been heard from for this long goes back in the queue.
const LEASE_MS = 120_000;
// A runner counts as online while it has been heard from this recently (it polls every 25 s at most).
const ONLINE_MS = 90_000;
// Answering questions about code keeps it so, too: written down this often.
const MEET_MS = 20_000;
// Times a job is tried when the runner itself has trouble (a crash, a locked repo) before it counts as failed.
const MAX_ATTEMPTS = 5;
const RETRY_BASE_MS = 15_000;
// A pull request is tried until it works: a missing login or a git host that is down says nothing about the work.
const RETRY_MAX_MS = 10 * 60_000;
// External id of the task that fixes a base branch whose checks fail, one per broken commit.
const FIX_PREFIX = 'runner:base-broken:';
const OUTPUT_TAIL = 4000;
// Names of failed tests that are kept for one check, and that are shown in a sentence.
const TESTS_KEPT = 20;
const TESTS_SHOWN = 5;
// A required check that takes no longer than this is worth running before the work is handed in (quickOnes): coming back costs far more.
const QUICK_MS = 10_000;
const QUICK_RUNS = 5; // go by this many of its last runs
const QUICK_JOBS = 50; // among this many of the project's last jobs

const isOnline = (r) => Date.parse(r.last_seen_at) >= Date.now() - ONLINE_MS;
const lately = (pass) => Boolean(pass) && Date.parse(pass.at) > Date.now() - PASS_MS;
const keyOfRunner = (r) => (r.token_id ? `token:${r.token_id}` : r.name);
// Which machine a result is from, and whose it is (on a team board).
const from = (result) => ({ ...(result.machine && { machine: result.machine }), ...(result.owner && { owner: result.owner }) });
const short = (sha) => String(sha ?? '').slice(0, 10);
// What a git host answered, in one line for lists. The agent gets all of it.
const inBrief = (said) => {
  const line = said.replace(/`{3}|\bremote:/g, ' ').replace(/\s+/g, ' ').trim();
  return line.length > 200 ? `${line.slice(0, 200).replace(/\s\S*$/, '')}…` : line;
};
const readJson = (value, fallback) => (value ? JSON.parse(value) : fallback);

// What a runner says it is: the machine it runs on and the installation of the runner there, or null when it can't say both. Its name and
// its folders are neither: two machines can have the same.
function normIdentity(value) {
  if (value === undefined || value === null) return null;
  const given = obj(value, 'identity');
  const [machine, runner] = ['machine', 'runner'].map((field) => text(given[field], `identity.${field}`, { max: 100 }) || null);
  return machine && runner ? { machine, runner } : null;
}
// How long the runner lets each check run, or null when it doesn't say.
const normTimeout = (value) => (value === undefined || value === null ? null : num(value, 'timeout_ms', { min: 1, integer: true }));
const named = (names) => names.map((n) => `"${n}"`).join(', ');

// How many checks a runner says it runs at once, and why that last changed.
function normScale(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const atOnce = Number(raw.at_once);
  if (!Number.isInteger(atOnce) || atOnce < 1) return null;
  const max = Number.isInteger(Number(raw.max)) && Number(raw.max) >= 1 ? Math.min(16, Math.max(atOnce, Number(raw.max))) : Math.min(16, atOnce);
  const reason = typeof raw.reason === 'string' ? raw.reason.slice(0, 300) : null;
  const changedAt = typeof raw.changed_at === 'string' && !Number.isNaN(Date.parse(raw.changed_at)) ? raw.changed_at : now();
  return {
    at_once: Math.min(16, atOnce),
    auto: raw.auto !== false,
    max,
    ...(reason && { reason }),
    changed_at: changedAt,
  };
}

const scaleFields = (row) =>
  row?.scale_at_once
    ? {
        at_once: row.scale_at_once,
        auto: row.scale_auto === 1,
        max: row.scale_max,
        ...(row.scale_reason && { reason: row.scale_reason }),
        changed_at: row.scale_changed_at,
      }
    : {};

// How one run of a check went.
function normRun(r, field) {
  if (typeof r.passed !== 'boolean') throw new ApiError(400, `${field}.passed must be true or false`);
  return {
    passed: r.passed,
    ...(Number.isInteger(r.exit_code) && { exit_code: r.exit_code }),
    ...(r.timed_out === true && { timed_out: true }),
    duration_ms: Math.round(num(r.duration_ms, `${field}.duration_ms`, { fallback: 0 })),
  };
}

const outputTail = (r) => String(r.output_tail ?? '').slice(-OUTPUT_TAIL);
const testNames = (value, field) => list(value, field, 1000).slice(0, TESTS_KEPT).map((name) => String(name).replace(/\s+/g, ' ').slice(0, 300));
// How a check that failed on the work did on the base branch, in one or two runs.
function normOnBase(value, field) {
  const r = obj(value, field);
  const tests = testNames(r.failed_tests, `${field}.failed_tests`);
  return {
    ...normRun(r, field),
    ...(r.rerun && { rerun: normRun(obj(r.rerun, `${field}.rerun`), `${field}.rerun`) }),
    ...(tests.length && { failed_tests: tests }),
    output_tail: outputTail(r),
  };
}

// rerun: how a check that failed did when it ran once more on the same commit. Older runners don't, and it isn't always possible. On a
// submission it still counts as failed. A merge, a lead's round and a check of the base branch pass when it passed then (passedAgain), and the
// board says that it failed first.
// base_failed_first: it failed on the base branch once as well, when this work was compared with it, and passed there when run again.
// beside_others: the check failed first beside other checks, which is no verdict. What it says itself is how it did alone after that.
// fails_on_base: it fails on the base branch too, without this work. Older runners only say so when every failed check does (base_broken).
// on_base: how it failed on the base branch, with what it printed there and the tests that failed. Older runners don't say.
// only_here: the tests that failed with this work, but not on the base branch, where the check fails on something else.
function normResults(value) {
  return list(value, 'checks', 60).map((raw, i) => {
    const field = `checks[${i}]`;
    const r = obj(raw, field);
    const onlyHere = testNames(r.only_here, `${field}.only_here`);
    return {
      name: text(r.name, `${field}.name`, { max: 100, required: true }),
      ...normRun(r, field),
      ...(r.rerun && { rerun: normRun(obj(r.rerun, `${field}.rerun`), `${field}.rerun`) }),
      ...(r.beside_others && { beside_others: normRun(obj(r.beside_others, `${field}.beside_others`), `${field}.beside_others`) }),
      ...(r.fails_on_base === true && { fails_on_base: true }),
      ...(r.base_failed_first === true && { base_failed_first: true }),
      ...(r.on_base && { on_base: normOnBase(r.on_base, `${field}.on_base`) }),
      ...(onlyHere.length && { only_here: onlyHere }),
      output_tail: outputTail(r),
    };
  });
}

// For the events: the failed checks with how long the first run took, and how the second one went.
const failedChecks = (checks) => checks.filter((c) => !c.passed).map(({ name, duration_ms, timed_out, rerun, beside_others, base_failed_first }) => ({ name, duration_ms, ...(timed_out && { timed_out }), ...(rerun && { rerun }), ...(beside_others && { beside_others }), ...(base_failed_first && { base_failed_first }) }));

// A check that failed, and passed when it was run again on the same files.
const passedAgain = (c) => !c.passed && c.rerun?.passed === true;
// The kinds of job that such a check passes: what they run on is there already, or has been reviewed.
const PASSES_AGAIN = ['merge', 'round', 'base'];

// What a task keeps of a check that the runner ran, without its output. failed_beside_others: it failed first beside other checks, and then
// passed alone. failed_first: it failed on the merge, the round or the base branch, and then passed there when it was run again.
export const asProof = (c) => ({
  name: c.name,
  passed: c.passed || passedAgain(c),
  duration_ms: passedAgain(c) ? c.rerun.duration_ms : c.duration_ms,
  ...(c.beside_others && { failed_beside_others: true }),
  ...(passedAgain(c) && { failed_first: true }),
});

// What a check that failed printed, for a comment.
const outputOf = ({ output_tail: said }, most = 2500) => `\`\`\`\n${said.slice(-most).replaceAll('```', "'''") || '(no output)'}\n\`\`\``;
const inWords = (tests) => `${tests.slice(0, TESTS_SHOWN).map((t) => `\`${t.replaceAll('`', "'")}\``).join(', ')}${tests.length > TESTS_SHOWN ? ' and more' : ''}`;

// What an agent reads above the output of a check that failed. where: what it ran on.
export function failedLine({ base_failed_first: chance, fails_on_base: same, on_base: there, only_here: own = [], ...check }, where) {
  const line = workLine(check, where);
  const start = line.slice(0, -1);
  if (chance) return `${start}. It failed on the base branch once too, and passed there when it was run again:`;
  if (!there || same) return line;
  const other = (there.failed_tests ?? []).filter((t) => !own.includes(t));
  const only = own.length ? ` Only with this work it fails ${inWords(own)}.` : '';
  return `${start}.${only} The base branch fails this check at the moment too, but not in the same way${other.length ? `: there it fails ${inWords(other)}` : ''}. So this failure is the work's own:`;
}

function workLine({ name, timed_out: late, rerun, beside_others: before }, where) {
  if (!rerun && before) return `\`${name}\` failed on ${where} both times it was run: first beside other checks, then alone${late ? ' (that time it timed out)' : ''}:`;
  if (!rerun) return `\`${name}\` failed on ${where}${late ? ' (timed out)' : ''}:`;
  if (rerun.passed) return `\`${name}\` failed on ${where}, then passed when it was run again on the same commit. That can be chance, but the product can still be at fault, for example when two things race:`;
  return `\`${name}\` failed on ${where} both times it was run${rerun.timed_out ? ' (the second time it timed out)' : ''}:`;
}

// What the runner says about the branch it pushed and its pull request.
function normPull(value) {
  if (value === undefined || value === null) return null;
  const p = obj(value, 'pull_request');
  const url = text(p.url, 'pull_request.url', { max: 1000 }) || null;
  if (url && !/^https?:\/\//.test(url)) throw new ApiError(400, 'pull_request.url must be a web address');
  const number = p.number === undefined || p.number === null ? null : Number(p.number);
  if (number !== null && !(Number.isInteger(number) && number > 0)) throw new ApiError(400, 'pull_request.number must be a whole number');
  return { number, url, head_sha: text(p.head_sha, 'pull_request.head_sha', { max: 64, required: true }), created: p.created === true };
}

// What the runner says about a lead's round: {head, base, main, tasks, pull: {number, url, host}, merged_sha, nothing}.
function normRound(value) {
  const r = obj(value, 'round');
  const sha = (v) => (/^[0-9a-f]{40,64}$/.test(String(v ?? '')) ? v : null);
  const p = r.pull ? obj(r.pull, 'round.pull') : null;
  return {
    head: sha(r.head),
    base: sha(r.base),
    pushed: sha(r.pushed),
    ...(r.already_merged === true && { already_merged: true }),
    ...(r.left_out && { left_out: list(r.left_out, 'round.left_out', 10).map((v) => text(v, 'round.left_out', { max: 300 })) }),
    ...(r.found && { found: list(r.found, 'round.found', 500).map((v) => text(v, 'round.found', { max: 300 })) }),
    ...(r.loose && {
      loose: list(r.loose, 'round.loose', 30).map((v) => {
        const c = obj(v, 'round.loose');
        return { sha: text(c.sha, 'round.loose.sha', { max: 64 }), subject: text(c.subject, 'round.loose.subject', { max: 1000 }) };
      }),
    }),
    main: text(r.main, 'round.main', { max: 200 }) || null,
    merged_sha: sha(r.merged_sha),
    nothing: r.nothing === true,
    tasks: csv(r.tasks).slice(0, 200),
    ...(p && Number.isInteger(p.number) && /^https?:\/\/[^\s<>"'`]+$/.test(p.url) && { pull: { number: p.number, url: p.url, host: text(p.host, 'round.pull.host', { max: 20 }) } }),
  };
}

export class RunnerJobs {
  constructor(kanban) {
    this.kanban = kanban;
    this.stops = new Map(); // runner → how often it has said that it is stopping
  }

  q(sql) {
    return this.kanban.q(sql);
  }

  // The checks the runner has to see pass: the required ones, and the ones the changed files call for.
  // Optional checks stay the agent's to report.
  checksFor(settings, files = []) {
    return settings.checks
      .filter((c) => c.required || (c.required_when_paths?.length && files.some((f) => matchesAny(f, c.required_when_paths))))
      .map(({ name, command }) => ({ name, command }));
  }

  // For one submission: a project's first check comes with the work that makes it.
  checksOf(row, handoff) {
    const first = handoff.first_check;
    return first ? [{ name: first.name, command: first.command }] : this.checksFor(this.kanban.settingsFor(row.project_id), handoff.files);
  }

  // Those of the project's checks that are quick, as {name, seconds}: by the middle one of their last runs with the command that they have now.
  // Only runs that passed, as a check can fail at its first line and take minutes otherwise. Not one that nothing ran for (restOn).
  quickOnes(projectId, checks) {
    const took = new Map(checks.map((c) => [c.name, []]));
    const jobs = this.q("SELECT checks, result FROM runner_jobs WHERE project_id = ? AND status IN ('passed', 'failed') AND checks <> '[]' AND result IS NOT NULL ORDER BY id DESC LIMIT ?");
    for (const job of jobs.all(projectId, QUICK_JOBS)) {
      const ran = new Map(JSON.parse(job.checks).map((c) => [c.name, c.command]));
      const results = JSON.parse(job.result).checks ?? [];
      for (const { name, command } of checks) {
        const run = ran.get(name) === command && results.find((r) => r.name === name);
        if (run?.passed && run.duration_ms > 0 && took.get(name).length < QUICK_RUNS) took.get(name).push(run.duration_ms);
      }
    }
    return checks.flatMap(({ name }) => {
      const times = took.get(name).sort((a, b) => a - b);
      const ms = times[Math.floor(times.length / 2)];
      return ms <= QUICK_MS ? [{ name, seconds: Math.max(1, Math.round(ms / 1000)) }] : [];
    });
  }

  insert(projectId, taskId, kind, { commit = null, checks = [], by = null, waitsFor = null } = {}) {
    const { lastInsertRowid } = this.q(
      `INSERT INTO runner_jobs (project_id, task_id, kind, commit_sha, checks, requested_by, waits_for_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(projectId, taskId, kind, commit, JSON.stringify(checks), by, waitsFor, now());
    return Number(lastInsertRowid);
  }

  cancel(taskId) {
    this.q("UPDATE runner_jobs SET status = 'cancelled', finished_at = ? WHERE task_id = ? AND status IN ('queued', 'running')").run(now(), taskId);
  }

  // Queues the checks of a submission, unless this very commit already passed the same ones. In a tx.
  requestVerify(row, handoff, by) {
    this.cancel(row.id);
    const checks = this.checksOf(row, handoff);
    const passed = this.q(
      "SELECT id FROM runner_jobs WHERE task_id = ? AND kind = 'verify' AND status = 'passed' AND commit_sha = ? AND checks = ? ORDER BY id DESC LIMIT 1",
    ).get(row.id, handoff.commit_sha, JSON.stringify(checks));
    return passed ? passed.id : this.insert(row.project_id, row.id, 'verify', { commit: handoff.commit_sha, checks, by });
  }

  // The run of the checks on submitted work that a merge can rest on, if the merged files turn out to be the ones it ran on: it passed the
  // same checks on this commit, after the same setup command, with the same time limit, runner and machine, and no verify or merge on record
  // failed a check on this commit, or on another commit of the task with the same files, whatever the project's checks were then, and whether or
  // not others ran beside it or other merges were on it. Nothing ran beside it when it passed: a check can also pass on what another job has
  // started. The run's own record says so, not the settings of today. null when any of that differs or isn't known.
  // job: the merge, as handed out. now: {setup, identity, timeoutMs, signed} of it.
  provingRun(job, { setup, identity, timeoutMs = null, signed }) {
    if (job.kind !== 'merge' || job.checks === '[]' || !identity || timeoutMs === null) return null;
    const run = this.latest(job.task_id, 'verify', job.commit_sha);
    if (run?.status !== 'passed' || run.checks !== job.checks) return null;
    const was = readJson(run.result, {});
    if (was.most_at_once !== 1 || !was.tree) return null;
    if (this.ranBefore(job).some((r) => r.failed_together || r.checks?.some((c) => !c.passed || c.beside_others))) return null;
    const sameRunner = run.token_id === job.token_id && (job.token_id !== null || run.runner === job.runner);
    const sameMachine = was.identity?.machine === identity.machine && was.identity?.runner === identity.runner;
    return sameRunner && sameMachine && was.setup_command === setup && was.timeout_ms === timeoutMs && (was.signed === true || !signed) ? run : null;
  }

  // What came of this commit before, when it was submitted or merged, and of other commits of the task with the same files: an empty commit on
  // top doesn't make a flaky check steady. Whatever the project's checks were then.
  ranBefore(job) {
    const { tree } = readJson(this.latest(job.task_id, 'verify', job.commit_sha)?.result, {});
    return this.q("SELECT commit_sha, result FROM runner_jobs WHERE task_id = ? AND kind IN ('verify', 'merge') AND result IS NOT NULL")
      .all(job.task_id)
      .map((j) => ({ commit: j.commit_sha, ...readJson(j.result, {}) }))
      .filter((r) => r.commit === job.commit_sha || (tree && r.tree === tree));
  }

  // Whether a check failed then. Not one that failed only beside other checks: alone it passed, and that is what counts.
  failedBefore(job) {
    return this.ranBefore(job).some((r) => r.checks?.some((c) => !c.passed));
  }

  // On a team board the reviewer's agent may be on another machine, so submitted work goes to its branch on the project's git host before
  // the review, once its checks have passed. If the commit is there already, the runner only says so. In a tx.
  requestShare(row, handoff, by) {
    const settings = this.kanban.settingsFor(row.project_id);
    if (!settings.pull_requests || this.kanban.teams.mode() !== 'team' || !handoff.commit_sha) return;
    if (!this.sharingJob(row, handoff)) this.insert(row.project_id, row.id, 'share', { commit: handoff.commit_sha, by });
  }

  sharingJob(row, handoff) {
    return this.q("SELECT * FROM runner_jobs WHERE task_id = ? AND kind = 'share' AND commit_sha = ? AND status IN ('queued', 'running') ORDER BY id DESC LIMIT 1").get(row.id, handoff.commit_sha);
  }

  // Submitted work on its way to where the reviewer can get it, or null: {state: "queued"|"running", host, branch, problem?, fix?, ...}.
  sharingOf(row) {
    if (row.status !== 'review' || !row.handoff) return null;
    const handoff = JSON.parse(row.handoff);
    const job = handoff.commit_sha ? this.sharingJob(row, handoff) : null;
    if (!job) return null;
    return { state: job.status, commit: job.commit_sha, host: this.kanban.settingsFor(row.project_id).pull_requests, branch: taskBranch(this.keyOf(job)), ...this.waiting(job), ...this.trouble(job) };
  }

  // Queues landing accepted work on the base branch, or its pull request. In a tx.
  requestLanding(row, handoff, by) {
    this.cancel(row.id);
    const settings = this.kanban.settingsFor(row.project_id);
    if (settings.pull_requests) return this.insert(row.project_id, row.id, 'pull_request', { commit: handoff.commit_sha, by });
    const checks = this.checksOf(row, handoff);
    return this.insert(row.project_id, row.id, 'merge', { commit: handoff.commit_sha, checks, by });
  }

  // Queues the checks of the base branch itself, which gate a loop's completion. In a tx.
  requestBase(projectId, by) {
    this.q("UPDATE runner_jobs SET status = 'cancelled', finished_at = ? WHERE project_id = ? AND kind = 'base' AND status IN ('queued', 'running')").run(
      now(),
      projectId,
    );
    // Checks that depend on paths go by what was finished since the loop started: no single submission stands for the base branch.
    const since = this.kanban.loopRow(projectId)?.started_at ?? '';
    const files = this.q("SELECT handoff FROM tasks WHERE project_id = ? AND status = 'done' AND completed_at >= ?")
      .all(projectId, since)
      .flatMap((t) => readJson(t.handoff, {}).files ?? []);
    return this.insert(projectId, null, 'base', { checks: this.checksFor(this.kanban.settingsFor(projectId), files), by });
  }

  // Someone switched from the merge queue to pull requests: what was still to be merged here becomes a pull request. In a tx.
  startPushing(projectId) {
    const waiting = this.q("SELECT * FROM runner_jobs WHERE project_id = ? AND kind = 'merge' AND status IN ('queued', 'running') ORDER BY id").all(projectId);
    for (const job of waiting) {
      const row = this.kanban.taskRow(job.task_id);
      this.requestLanding(row, JSON.parse(row.handoff), job.requested_by);
    }
  }

  // Someone switched pull requests off: nothing more is pushed. Work that waited for it comes up for review again. In a tx.
  stopPushing(projectId) {
    this.q("UPDATE runner_jobs SET status = 'cancelled', finished_at = ? WHERE project_id = ? AND kind IN ('pull_request', 'share') AND status IN ('queued', 'running')").run(now(), projectId);
  }

  // Doesn't wait for the next try. In a tx.
  retryNow(row, key) {
    const { changes } = this.q("UPDATE runner_jobs SET not_before = NULL, passed_on = NULL WHERE task_id = ? AND kind IN ('pull_request', 'share') AND status = 'queued'").run(row.id);
    if (!changes) throw new ApiError(409, `${key} has no pull request waiting to be tried again`);
  }

  latest(taskId, kind, commit) {
    return this.q(
      "SELECT * FROM runner_jobs WHERE task_id = ? AND kind = ? AND commit_sha = ? AND status <> 'cancelled' ORDER BY id DESC LIMIT 1",
    ).get(taskId, kind, commit);
  }

  // Where a submission's proof stands: null when the project doesn't ask for it, else
  // {state: "queued"|"running"|"passed"|"failed"|"not_needed"|"missing", ...}.
  proofOf(row, settings = this.kanban.settingsFor(row.project_id)) {
    if (!row.handoff) return null;
    const handoff = JSON.parse(row.handoff);
    if (!settings.verification && !handoff.first_check) return null;
    if (handoff.no_code) return { state: 'not_needed' };
    if (handoff.proof && handoff.proof.commit === handoff.commit_sha) return { state: 'passed', ...handoff.proof };
    // Handed in while no runner could look: its checks are queued once one has found the commit.
    if (handoff.repo_unchecked) return { state: 'queued', commit: handoff.commit ?? null, waits_for_runner: true };
    const job = handoff.commit_sha ? this.latest(row.id, 'verify', handoff.commit_sha) : null;
    if (!job) return { state: 'missing' };
    return { state: job.status, commit: job.commit_sha, job_id: job.id, attempts: job.attempts, ...this.waiting(job) };
  }

  // Where accepted work stands on its way to the base branch, or null when it isn't on its way. "open": its pull request is open.
  mergeOf(row) {
    if (!row.handoff) return null;
    const handoff = JSON.parse(row.handoff);
    if (handoff.merged) return { state: 'merged', ...handoff.merged };
    if (row.status !== 'review' || !handoff.commit_sha) return null;
    if (handoff.pull_request) return { state: 'open', via: 'pull_request', ...handoff.pull_request };
    const job = this.q(
      "SELECT * FROM runner_jobs WHERE task_id = ? AND kind IN ('merge', 'pull_request') AND commit_sha = ? AND status IN ('queued', 'running') ORDER BY id DESC LIMIT 1",
    ).get(row.id, handoff.commit_sha);
    if (!job) return null;
    return { state: job.status, commit: job.commit_sha, job_id: job.id, accepted_by: job.requested_by, ...this.waiting(job), ...(job.kind === 'pull_request' && { via: 'pull_request', host: this.kanban.settingsFor(row.project_id).pull_requests ?? 'github' }), ...this.trouble(job) };
  }

  // Why accepted work isn't merged or in a pull request yet, how to fix that, and when it is tried again. Only what needs a person.
  trouble(job) {
    const last = readJson(job.result, null);
    return last?.message && (ON_HOST.includes(job.kind) || last.held) ? { problem: last.message, ...(last.fix && { fix: last.fix }), ...(job.not_before && { retry_at: job.not_before }) } : {};
  }

  // What keeps accepted work from landing until a person does something, in words, or ''.
  heldMerges(projectId) {
    return this.q("SELECT * FROM tasks WHERE project_id = ? AND status = 'review' ORDER BY number").all(projectId).map((r) => ({ number: r.number, ...this.mergeOf(r) })).filter((m) => m.problem);
  }

  // say: how to shorten the problem, which can be long. What to do about it stays whole.
  sayHeld(projectId, say = (problem) => problem) {
    const held = this.heldMerges(projectId);
    if (!held.length) return '';
    const [{ problem, fix }] = held;
    return ` ${held.length === 1 ? 'One accepted task waits' : `${held.length} accepted tasks wait`} for you: ${say(problem).replace(/([^….])\.?$/, '$1.')}${fix ? ` ${fix}` : ''}`;
  }

  // What accepted work waits for, for whoever wants to do something else with it.
  landingNote(row, key) {
    const merge = this.mergeOf(row);
    if (!merge) return null;
    const { pull } = gitHost(merge.host);
    if (merge.state === 'open') return `${key} is already accepted: its ${pull} is open (${merge.url})`;
    return `${key} is already accepted: the runner is ${merge.via === 'pull_request' ? `opening its ${pull}` : 'merging it'}.`;
  }

  // The task's pull request, whatever became of the work since. A new round updates it.
  pullOf(taskId) {
    const row = this.q(
      'SELECT p.host, p.number, p.url, p.state, p.branch, p.head_sha, p.opened_at, p.updated_at, p.looked_at, p.checks, t.project_id FROM pull_requests p JOIN tasks t ON t.id = p.task_id WHERE p.task_id = ? AND p.number IS NOT NULL',
    ).get(taskId);
    if (!row) return null;
    const { project_id: project, checks, ...pull } = row;
    const trouble = pull.state === 'open' ? this.kanban.pulls.trouble(project) : null;
    return { ...pull, ...(checks && { checks: JSON.parse(checks) }), ...(trouble && { trouble }) };
  }

  // What the runner pushed for a task, also when there is no pull request yet. In a tx.
  rememberPull(row, host, { number, url, head_sha: head, base_sha: base = null }, ts) {
    this.q(
      `INSERT INTO pull_requests (task_id, host, branch, head_sha, number, url, state, opened_at, updated_at, base_sha, based_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (task_id) DO UPDATE SET checks = CASE WHEN excluded.head_sha = head_sha THEN checks END, host = excluded.host, head_sha = excluded.head_sha, updated_at = excluded.updated_at,
         base_sha = COALESCE(excluded.base_sha, base_sha), based_at = COALESCE(excluded.based_at, based_at),
         opened_at = CASE WHEN excluded.number IS NULL OR excluded.number = number THEN opened_at ELSE excluded.opened_at END,
         number = COALESCE(excluded.number, number), url = COALESCE(excluded.url, url), state = CASE WHEN excluded.number IS NULL THEN state ELSE excluded.state END`,
    ).run(row.id, host, taskBranch(`${row.project_key}-${row.number}`), head, number, url, number ? 'open' : 'pushed', number ? ts : null, ts, base, base && ts);
  }

  waiting(job) {
    if (job.status !== 'queued') return {};
    const machines = job.passed_on ? this.absent(job) : [];
    if (machines.length) return { waits_for_machines: machines };
    if (!job.waits_for_id) return {};
    const fix = this.kanban.taskRow(job.waits_for_id);
    return fix.status === 'done' ? {} : { waits_for: `${fix.project_key}-${fix.number}` };
  }

  // The machines a job waits for: every one that is connected lacks something it needs, and these haven't been asked.
  absent(job) {
    const passed = JSON.parse(job.passed_on);
    const left = this.runnersOf(this.projectOf(job)).filter((r) => !passed[keyOfRunner(r)]);
    return left.some(isOnline) ? [] : left.filter((r) => r.token_id).map((r) => r.name);
  }

  projectOf(job) {
    return this.q('SELECT * FROM projects WHERE id = ?').get(job.project_id);
  }

  // What keeps a job queued until a person does something about it, or null.
  heldUp(id) {
    const job = this.q("SELECT * FROM runner_jobs WHERE id = ? AND status = 'queued'").get(id);
    const last = readJson(job?.result, null);
    return last?.held ? last.message : null;
  }

  // Whether work that has to go through the runner was handed in while none was there, and still waits for one to look at it.
  unseen(row, settings) {
    return Boolean((settings.verification || landsLater(settings)) && row.handoff && JSON.parse(row.handoff).repo_unchecked);
  }

  // Whether a reviewer can start: the runner is done with it, and it isn't already accepted and merging.
  reviewable(row, settings) {
    if (this.mergeOf(row) || this.sharingOf(row) || this.unseen(row, settings)) return false;
    const proof = this.proofOf(row, settings);
    return !proof || !['queued', 'running'].includes(proof.state);
  }

  // What unfinished work waits for, and since when: [{for: "check"|"review"|"merge"|"person", since, status}]. What somebody builds or could begin
  // isn't in it. A person: a question, a review that only a person may do, or something in the way that only a person can clear.
  waitingWork(projectId) {
    const settings = this.kanban.settingsFor(projectId);
    const rows = this.q(
      `SELECT t.*, (SELECT MIN(asked_at) FROM questions WHERE task_id = t.id AND answered_at IS NULL AND blocking = 1) AS asked_at
       FROM tasks t WHERE t.project_id = ? AND t.type <> 'epic' AND t.status IN ('in_progress', 'review') ORDER BY t.id`,
    ).all(projectId);
    return rows.flatMap((row) => {
      if (row.asked_at) return [{ for: 'person', since: row.asked_at, status: row.status }];
      if (row.status !== 'review') return [];
      const { submitted_at: handedIn = row.updated_at } = readJson(row.handoff, {});
      const merge = this.mergeOf(row);
      const wait = (what, since = handedIn) => [{ for: what, since, status: row.status }];
      if (merge) return wait(merge.problem ? 'person' : 'merge', merge.at ?? this.q('SELECT created_at FROM runner_jobs WHERE id = ?').get(merge.job_id)?.created_at);
      if (!this.reviewable(row, settings)) return wait(this.sharingOf(row)?.problem ? 'person' : 'check');
      return wait(row.needs_review ? 'person' : 'review', this.proofOf(row, settings)?.at);
    });
  }

  // ------------------------------------------------------------ runner side

  // Who a runner is: its token on a team board, which also says whose it is, else its name.
  identity(runner, token = null) {
    const owner = token ? (this.q('SELECT u.username FROM tokens t JOIN users u ON u.id = t.owner_id WHERE t.id = ?').get(token)?.username ?? null) : null;
    return { key: keyOfRunner({ name: runner, token_id: token }), name: runner, token, owner };
  }

  // token: the id of the runner's token on a team board. lists: projects are all it has, so none means none. Returns the ids of the projects
  // whose page shows another number of checks at once now, for rescaled.
  touch(runner, projects, signed, token = null, lists = false, scale = null, logProjectIds = null) {
    const before = token && this.presence(token);
    let shown = [];
    const prevRow = scale ? this.q('SELECT projects FROM runners WHERE name = ? AND COALESCE(token_id, 0) = ?').get(runner, token ?? 0) : null;
    const prevScale = scale ? this.q('SELECT at_once FROM runner_scale WHERE name = ? AND token_id = ?').get(runner, token ?? 0) : null;
    this.q(
      `INSERT INTO runners (name, token_id, projects, lists, signed, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (name, COALESCE(token_id, 0)) DO UPDATE SET projects = COALESCE(?, projects), lists = COALESCE(?, lists), signed = excluded.signed, last_seen_at = excluded.last_seen_at`,
    ).run(runner, token, JSON.stringify(projects ?? []), lists ? 1 : 0, signed ? 1 : 0, now(), projects ? JSON.stringify(projects) : null, projects ? Number(lists) : null);
    if (scale) {
      this.q(
        `INSERT INTO runner_scale (name, token_id, at_once, auto, max, reason, changed_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (name, token_id) DO UPDATE SET at_once = excluded.at_once, auto = excluded.auto, max = excluded.max, reason = excluded.reason, changed_at = excluded.changed_at`,
      ).run(runner, token ?? 0, scale.at_once, scale.auto ? 1 : 0, scale.max, scale.reason ?? null, scale.changed_at);
      if (prevScale && prevScale.at_once !== scale.at_once) {
        const ids = logProjectIds ?? (projects ?? readJson(prevRow?.projects, [])).map((k) => this.kanban.hasProject(k) && this.kanban.projectRow(k).id).filter(Boolean);
        const me = this.identity(runner, token);
        const detail = { from: prevScale.at_once, to: scale.at_once, auto: scale.auto, max: scale.max, ...(scale.reason && { reason: scale.reason }), ...from({ machine: me.name, owner: me.owner }) };
        for (const projectId of ids) this.kanban.log(projectId, null, null, runner, 'runner_scale', detail);
        shown = ids;
      }
    }
    // The page that shows the team's machines.
    if (before && (!before.connected || (projects && before.projects.join() !== projects.join()))) this.kanban.teams.changed(this.kanban.tokens.row(token).team_id);
    return shown;
  }

  // A runner that can be asked about code: the board knows it, and which projects it has, also before it asks for work.
  meet(runnerName, input, { signed = false, token = null } = {}) {
    const runner = requireAgent(runnerName);
    const known = this.q('SELECT last_seen_at FROM runners WHERE name = ? AND COALESCE(token_id, 0) = ?').get(runner, token ?? 0);
    if (known && Date.parse(known.last_seen_at) > Date.now() - MEET_MS) return;
    const projects = csv(input?.projects).map((p) => p.toUpperCase()).filter((p) => this.kanban.hasProject(p));
    this.kanban.tx(() => this.touch(runner, known ? null : projects, signed, token, true));
  }

  // How the runner with this token is doing. every_project: it doesn't say which it has (one from before version 1).
  presence(token) {
    const row = this.q('SELECT * FROM runners WHERE token_id = ?').get(token);
    return { connected: Boolean(row) && isOnline(row), projects: row ? JSON.parse(row.projects) : [], ...(row && !row.lists && row.projects === '[]' && { every_project: true }) };
  }

  // Those that have this project, the one heard from last first, with their owners. On a team board, the ones with a token of its team.
  runnersOf(project) {
    const team = this.kanban.teams.mode() === 'team';
    return this.q(
      `SELECT r.*, u.username AS owner, s.at_once AS scale_at_once, s.auto AS scale_auto, s.max AS scale_max, s.reason AS scale_reason, s.changed_at AS scale_changed_at
       FROM runners r LEFT JOIN tokens t ON t.id = r.token_id LEFT JOIN users u ON u.id = t.owner_id
       LEFT JOIN runner_scale s ON s.name = r.name AND s.token_id = COALESCE(r.token_id, 0)
       WHERE ${team ? 't.team_id = ? AND t.revoked_at IS NULL' : 'r.token_id IS NULL AND ? IS NOT NULL'} ORDER BY r.last_seen_at DESC`,
    )
      .all(project.team_id)
      .filter((r) => (r.projects === '[]' && !r.lists) || JSON.parse(r.projects).includes(project.key));
  }

  // The machines of a person that have this project and can't be asked about its code now. What the others don't have may be there. None
  // when one of theirs is connected: that one knows.
  away(project, owner) {
    if (!owner || this.kanban.teams.mode() !== 'team') return [];
    const connected = new Set(this.kanban.reads.machines(project.key).map((m) => m.key));
    const theirs = this.runnersOf(project).filter((r) => r.owner && same(r.owner, owner));
    return theirs.some((r) => connected.has(keyOfRunner(r))) ? [] : theirs.map((r) => r.name);
  }

  // Whether a queued job goes to this machine now, or is left for another that is likelier to have what it needs.
  offered(job, me) {
    const passed = readJson(job.passed_on, {});
    if (lately(passed[me.key])) return false;
    if (!me.token || !job.task_id || Date.parse(job.created_at) < Date.now() - HEAD_START_MS) return true;
    const by = readJson(this.kanban.taskRow(job.task_id).handoff, {}).submitted_by;
    const owner = by && this.kanban.reviewers.who(job.project_id, by).owner;
    if (!owner || same(owner, me.owner ?? '')) return true;
    return !this.runnersOf(this.projectOf(job)).some((r) => r.owner && same(r.owner, owner) && isOnline(r) && !lately(passed[keyOfRunner(r)]));
  }

  // Queued jobs, given by id and with the priority of their task, in the order in which they are handed out. Accepted work goes first, as it
  // came. Then the submission that has waited longest, where a more urgent task counts as having waited longer. So a submission lets those pass
  // that come in the next hours, and never all that ever come. A check of the base branch, which has no task, counts as medium.
  inTurn(jobs) {
    const { awake } = this.kanban;
    const at = awake.look();
    const weight = new Map(jobs.map((j) => [j.id, FIRST.includes(j.kind) ? Number.MAX_VALUE : awake.between(Date.parse(j.created_at), at) + AHEAD_MS[j.priority ?? 'medium']]));
    return [...jobs].sort((a, b) => weight.get(b.id) - weight.get(a.id));
  }

  // A runner that is stopped says so, and isn't online from then on: what starts right after it brings its own. Its row stays, as last heard
  // from too long ago. One that is killed says nothing, and counts until ONLINE_MS is over.
  gone(runner, token = null) {
    const key = keyOfRunner({ name: runner, token_id: token });
    this.stops.set(key, (this.stops.get(key) ?? 0) + 1);
    const { changes } = this.q('UPDATE runners SET last_seen_at = ? WHERE name = ? AND COALESCE(token_id, 0) = ?').run(
      new Date(Date.now() - ONLINE_MS - 1000).toISOString(),
      runner,
      token ?? 0,
    );
    if (changes && token) this.kanban.teams.changed(this.kanban.tokens.row(token).team_id);
  }

  // Has open pages show the new number. After the tx.
  rescaled(ids, runner) {
    for (const id of ids) this.kanban.emit('runner.scale', this.q('SELECT key FROM projects WHERE id = ?').get(id).key, null, { actor: runner });
  }

  // Hands the next job to a runner, waiting up to wait_seconds for one. Merges go first (they free
  // dependent tasks) and one at a time per project (LANDS), so each is tested on top of the one before. Then submissions, by priority (inTurn).
  async claim(runnerName, input = {}, opts = {}) {
    return (await this.claimWithQueue(runnerName, input, opts)).job;
  }

  async claimWithQueue(runnerName, input = {}, { signed = false, signal, token = null } = {}) {
    const runner = requireAgent(runnerName);
    if (input.leaving === true) {
      this.gone(runner, token);
      return { job: null, waiting: 0 };
    }
    const me = this.identity(runner, token);
    let scale = normScale(input.scale);
    // The projects whose code it has: it is offered nothing else. One from before version 1 doesn't say, and gets what is on the board's disk.
    const lists = input.repos !== undefined;
    const repos = csv(input.repos).map((p) => p.toUpperCase()).filter((p) => this.kanban.hasProject(p));
    const named = csv(input.projects).map((p) => this.kanban.projectRow(p).key);
    const projects = !lists ? named : named.length ? repos.filter((p) => named.includes(p)) : repos;
    const none = lists && !projects.length;
    const kinds = input.kinds === undefined ? OLD_KINDS : csv(input.kinds).filter((k) => JOB_KINDS.includes(k));
    const deadline = Date.now() + num(input.wait_seconds, 'wait_seconds', { max: 60, fallback: 0 }) * 1000;
    const identity = normIdentity(input.identity);
    const timeoutMs = normTimeout(input.timeout_ms);
    // A request that was open when the runner stopped may not be seen to have closed yet. It must not mark the runner online again.
    const stops = this.stops.get(me.key);
    while (true) {
      if (signal?.aborted || this.stops.get(me.key) !== stops) return { job: null, waiting: 0 };
      const moved = [];
      const shown = [];
      let waiting = 0;
      const wantsBatch = input.batch === true;
      const claimedIds = this.kanban.tx(() => {
        const ids = projects.map((p) => this.kanban.projectRow(p).id);
        shown.push(...this.touch(runner, projects, signed, token, lists, scale, ids.length ? ids : null));
        moved.push(...detached(() => this.reapExpired())); // Of every team, so not as this runner.
        this.sweep();
        const available = none ? [] : this.q(
          `SELECT j.*, t.priority FROM runner_jobs j JOIN projects p ON p.id = j.project_id LEFT JOIN tasks t ON t.id = j.task_id
             LEFT JOIN tasks w ON w.id = j.waits_for_id
           WHERE j.status = 'queued' AND (j.not_before IS NULL OR j.not_before <= ?)
             AND ${MAY_RUN_SQL}
             ${lists ? '' : "AND COALESCE(json_extract(p.settings, '$.repo_source'), 'disk') <> 'runner'"}
             AND j.kind IN (SELECT value FROM json_each(?))
             AND (j.kind NOT IN ${ON_HOST_SQL} OR json_extract(p.settings, '$.pull_requests') IS NOT NULL)
             AND ${this.kanban.access.within('p.team_id')}
             ${ids.length ? `AND j.project_id IN (${ids.map(() => '?').join(', ')})` : ''}
           ORDER BY j.id`,
        ).all(now(), JSON.stringify(kinds), ...ids);
        const offered = this.inTurn(available.filter((j) => this.offered(j, me)));
        const job = offered[0] ?? null;
        if (!job) return null;
        const batchSize = wantsBatch && job.kind === 'merge' ? this.kanban.settingsFor(job.project_id).merge_batch_size : 1;
        const claimed = [job];
        // Work that failed a check before is tested by itself: a run with others doesn't say enough about it.
        if (batchSize > 1 && !this.failedBefore(job)) {
          const settings = this.kanban.settingsFor(job.project_id);
          const setupOf = (j) => (j.task_id ? readJson(this.kanban.taskRow(j.task_id)?.handoff, null)?.first_check?.setup : null) ?? settings.setup_command;
          const firstSetup = setupOf(job);
          for (const other of offered.slice(1)) {
            if (claimed.length >= batchSize) break;
            if (other.kind === 'merge' && other.project_id === job.project_id && other.checks === job.checks && setupOf(other) === firstSetup && !this.failedBefore(other)) {
              claimed.push(other);
            }
          }
        }
        const picked = new Set(claimed.map((c) => c.id));
        waiting = offered.slice(1).filter((j) => !picked.has(j.id) && !(LANDS.includes(job.kind) && LANDS.includes(j.kind) && j.project_id === job.project_id)).length;
        const claimAt = now();
        const update = this.q("UPDATE runner_jobs SET status = 'running', runner = ?, token_id = ?, lease = ?, attempts = attempts + 1, heartbeat_at = ?, not_before = NULL WHERE id = ?");
        for (const c of claimed) update.run(runner, token, crypto.randomUUID(), claimAt, c.id);
        return claimed.map((c) => c.id);
      });
      // True when it asked. By the next look, a heartbeat may have told of another.
      scale = null;
      this.rescaled(shown, runner);
      for (const m of moved) this.kanban.emit('task.moved', m.project, m.key);
      if (claimedIds !== null) {
        const who = { identity, timeoutMs, signed };
        const payloads = await Promise.all(claimedIds.map((id) => this.payload(id, who)));
        // Stopped while this was put together: the job would be nobody's until its lease ends, and a merge holds up all others.
        if (signal?.aborted || this.stops.get(me.key) !== stops) {
          for (const p of payloads) this.handBack(p.id, p.lease);
          return { job: null, waiting: 0 };
        }
        for (const p of payloads) this.kanban.emit('runner.started', p.project, p.task?.key ?? null, { actor: runner, kind: p.kind });
        const job = payloads.length > 1 ? { ...payloads[0], batch: payloads } : payloads[0];
        return { job, waiting };
      }
      const left = deadline - Date.now();
      if (left <= 0) return { job: null, waiting: 0 };
      await this.kanban.waitForChange(null, left, signal);
    }
  }

  // Everything the runner needs to do a job without asking again.
  async payload(id, { identity, timeoutMs = null, signed }) {
    const job = this.q('SELECT j.*, p.key AS project_key FROM runner_jobs j JOIN projects p ON p.id = j.project_id WHERE j.id = ?').get(id);
    const settings = this.kanban.settingsFor(job.project_id);
    const task = job.task_id ? this.kanban.taskRow(job.task_id) : null;
    const setup = readJson(task?.handoff, null)?.first_check?.setup ?? settings.setup_command;
    const run = this.provingRun(job, { setup, identity, timeoutMs, signed });
    return {
      id: job.id,
      kind: job.kind,
      project: job.project_key,
      task: task ? { key: `${task.project_key}-${task.number}`, title: task.title } : null,
      // null: in the folder the runner has for it, where it also looks up the base branch.
      repo_path: settings.repo_source === 'runner' ? null : settings.repo_path,
      repo_source: settings.repo_source,
      base_branch: ON_HOST.includes(job.kind) ? (settings.base_branch?.replace(/^origin\//, '') ?? null) : settings.repo_source === 'disk' && settings.repo_path ? await this.kanban.repoFor(job.project_id).baseRef(settings.base_branch) : settings.base_branch,
      commit: job.commit_sha,
      checks: JSON.parse(job.checks),
      setup_command: setup,
      // These checks passed already: a merge whose files are the ones of this commit runs none of them again.
      ...(run && { proven: { job_id: run.id, commit: run.commit_sha } }),
      attempt: job.attempts,
      // Comes back with the result, so that one from an earlier try is told apart.
      lease: job.lease,
      // Where the shared base branch is: on this git host (its "origin"), or with whoever merged last. landed is the last merge if another
      // machine made it: only a base branch that has it may be built on.
      git_host: settings.pull_requests ?? null,
      landed: settings.pull_requests || !job.token_id ? null : this.landedElsewhere(job),
      requested_by: job.requested_by,
      // Failures are only blamed on the base branch if its checks have passed before. A merge that fails may also count towards a lesson
      // (bounce), and then the board has to know about the base branch in any case.
      compare_base: job.kind !== 'base' && (this.baseWasGood(job.project_id) || (job.kind === 'merge' && !this.kanban.lessons.leavesChecksToRunner(task))),
      ...(job.kind === 'round' && { round: this.kanban.rounds.payload(job.project_id, job.id, { runner: job.runner, identity }) }),
      ...(ON_HOST.includes(job.kind) && { pull_request: this.pullPayload(job, settings, task) }),
    };
  }

  // base_branch null: the git host's default branch. ours: commits of this task that a runner may have pushed before, so that it can tell
  // them from what other people pushed to the branch. follows: its pull request so far, unless the board knows that it is merged. settled: those
  // that it does know to be merged. since: there is none of this task from before.
  pullPayload(job, settings, row) {
    // Not getTask: that may read the repo, through the very runner that is asking.
    const task = { ...this.kanban.formatTask(row), reviews: this.kanban.reviewsFor(row.id) };
    const { head_sha: pushed, number, state, host } = this.q('SELECT head_sha, number, state, host FROM pull_requests WHERE task_id = ?').get(row.id) ?? {};
    const tried = this.q("SELECT DISTINCT commit_sha FROM runner_jobs WHERE task_id = ? AND kind IN ('pull_request', 'share') AND commit_sha IS NOT NULL").all(row.id).map((j) => j.commit_sha);
    return { host: settings.pull_requests, branch: taskBranch(task.key), ...(job.kind === 'pull_request' && pullRequestText(task)), ours: [...new Set([...(pushed ? [pushed] : []), ...tried])], ...(number && host === settings.pull_requests && state !== 'merged' && { follows: number }), settled: this.kanban.pulls.settled(row.id, settings.pull_requests), since: row.created_at };
  }

  // The last to land, which isn't always the last to be queued: a merge that waits lets later ones go first.
  landedElsewhere(job) {
    const last = this.q("SELECT token_id, result FROM runner_jobs WHERE project_id = ? AND kind = 'merge' AND status = 'passed' ORDER BY finished_at DESC, id DESC LIMIT 1").get(job.project_id);
    return last && last.token_id !== job.token_id ? JSON.parse(last.result).merged_sha : null;
  }

  baseWasGood(projectId) {
    return Boolean(
      this.q("SELECT 1 FROM runner_jobs WHERE project_id = ? AND kind IN ('merge', 'base') AND status = 'passed' AND checks <> '[]' LIMIT 1").get(projectId),
    );
  }

  // The job this runner is on. lease: from the time it was handed out; one from before version 1 doesn't send it.
  runningJob(id, runner, token, lease) {
    const job = this.q('SELECT * FROM runner_jobs WHERE id = ?').get(Number(id));
    // Within a team a name is one runner's.
    if (!job || !this.kanban.access.admits(job.project_id)) throw new ApiError(404, `Runner job not found: ${id}`);
    const again = lease !== undefined && lease !== job.lease;
    if (job.status !== 'running' || job.runner !== runner || job.token_id !== token || again) {
      throw new ApiError(409, `Job ${job.id} is ${job.status}${job.runner ? ` (runner ${job.runner}${job.status === 'running' && again ? ', handed out again since' : ''})` : ''}: stop working on it`, { status: job.status });
    }
    return job;
  }

  // The job this runner was on when its task was taken back, or null. What the runner had done by then stays done.
  takenBack(id, runner, token, lease) {
    const job = this.q("SELECT * FROM runner_jobs WHERE id = ? AND status = 'cancelled' AND kind IN ('merge', 'pull_request', 'share') AND runner = ? AND token_id IS ?").get(Number(id), runner, token);
    return job && this.kanban.access.admits(job.project_id) && (lease === undefined || lease === job.lease) ? job : null;
  }

  heartbeat(id, runnerName, input, { signed = false, token = null } = {}) {
    const runner = requireAgent(runnerName);
    const scale = normScale(input?.scale);
    // Before the transaction, so that it stays when the runner is refused. It asks this right before it lands something, too.
    this.sweep();
    let shown = [];
    const out = this.kanban.tx(() => {
      const job = this.runningJob(id, runner, token, input?.lease);
      shown = this.touch(runner, null, signed, token, false, scale, [job.project_id]);
      // A lead that was paused or stopped meanwhile pushes and merges nothing: the round is there for when it goes on.
      if (job.kind === 'round' && !this.q(leadRunsSql('?')).get(job.project_id)) {
        this.requeue(job, { attempts: job.attempts - 1 });
        return null;
      }
      this.q('UPDATE runner_jobs SET heartbeat_at = ? WHERE id = ?').run(now(), job.id);
      const waiting = this.q(
        `SELECT COUNT(*) AS n FROM runner_jobs j LEFT JOIN tasks w ON w.id = j.waits_for_id
         WHERE j.project_id = ? AND j.status = 'queued' AND (j.not_before IS NULL OR j.not_before <= ?)
           AND ${MAY_RUN_SQL}`,
      ).get(job.project_id, now()).n;
      return { id: job.id, status: job.status, waiting };
    });
    this.rescaled(shown, runner);
    if (!out) throw new ApiError(409, `Job ${id} waits while the lead is paused: stop working on it`, { status: 'queued' });
    return out;
  }

  // A runner's token ended or was replaced: what it was doing is there for another at once, as if it had never been taken. In a tx; returns
  // {project, key} of each.
  dropToken(token) {
    return this.q("SELECT j.*, p.key AS project_key FROM runner_jobs j JOIN projects p ON p.id = j.project_id WHERE j.status = 'running' AND j.token_id = ?").all(token).map((job) => {
      this.requeue(job, { attempts: job.attempts - 1 });
      return { project: job.project_key, key: job.task_id ? this.keyOf(job) : null };
    });
  }

  // A claim whose runner was gone before it got the answer: as if it had never been taken.
  handBack(id, lease) {
    this.kanban.tx(() => {
      const job = this.q("SELECT * FROM runner_jobs WHERE id = ? AND status = 'running' AND lease = ?").get(id, lease);
      if (job) this.requeue(job, { attempts: job.attempts - 1 });
    });
  }

  requeue(job, { attempts = job.attempts, notBefore = null, result = job.result, passedOn = job.passed_on } = {}) {
    // Stays on record through every later try, whatever that one ended with: that it failed with others, and the checks that failed first.
    const { failed_together: together, checks: before = [] } = readJson(job.result, {});
    if (together || before.length) {
      const next = JSON.parse(result);
      result = JSON.stringify({ ...next, ...(together && { failed_together: true }), checks: [...next.checks, ...before.filter((b) => !next.checks.some((c) => c.name === b.name))] });
    }
    this.q("UPDATE runner_jobs SET status = 'queued', runner = NULL, token_id = NULL, lease = NULL, heartbeat_at = NULL, attempts = ?, not_before = ?, result = ?, passed_on = ? WHERE id = ?").run(
      attempts,
      notBefore,
      result,
      passedOn,
      job.id,
    );
  }

  // The machine lacks something this job needs. The next one is asked, also if it isn't connected now. When none is left: a commit that no
  // machine has (any more) is the agent's to bring back, as with one machine. Otherwise each lacks something else, and that takes a person.
  // In a tx.
  passOn(job, me, lacks, result) {
    const project = this.projectOf(job);
    const passed = Object.fromEntries(Object.entries(readJson(job.passed_on, {})).filter(([, p]) => lately(p)));
    passed[me.key] = { name: me.name, lacks, at: now() };
    const task = job.task_id ? this.keyOf(job) : null;
    const attempts = job.attempts - 1;
    const left = this.runnersOf(project).filter((r) => (r.token_id || isOnline(r)) && !passed[keyOfRunner(r)]);
    if (left.length) {
      this.requeue(job, { attempts, passedOn: JSON.stringify(passed) });
      return { status: 'queued', task, next: `left for ${left.map((r) => r.name).join(' or ')}` };
    }
    const asked = Object.values(passed);
    if (job.task_id && asked.every((p) => p.lacks === 'commit')) {
      const message = asked.length > 1 ? `No machine has commit ${job.commit_sha}. Asked: ${asked.map((p) => p.name).join(', ')}.` : result.message;
      return this.settle(job, 'failed', { ...result, message });
    }
    if (job.kind === 'round') return this.holdRound(job, asked, passed, result);
    const sha = short(job.commit_sha);
    const say = { commit: `doesn't have commit ${sha}`, base: "doesn't have the last merge on its base branch" };
    const held = {
      ...result,
      held: true,
      message: `No machine can ${job.kind === 'base' ? 'check the base branch' : 'merge this'}: ${asked.map((p) => `${p.name} ${say[p.lacks]}`).join(', ')}`,
      fix:
        'The base branch is on one machine and the work on another. Work from several machines comes together on a git host: under Project settings, set "When work is accepted" to a pull request. ' +
        (job.kind === 'base' ? 'Or bring the other base branch up to date by hand.' : `Or bring commit \`${sha}\` to the machine that merged last, with \`git fetch\`.`),
    };
    if (job.task_id && held.message !== readJson(job.result, null)?.message) {
      this.kanban.log(job.project_id, job.task_id, task, 'runner', 'merge_held', { message: held.message, fix: held.fix });
    }
    this.requeue(job, { attempts, notBefore: new Date(Date.now() + PASS_MS).toISOString(), result: JSON.stringify(held), passedOn: JSON.stringify(passed) });
    return { status: 'queued', task, next: 'no machine can do it now' };
  }

  // A round that no machine that is connected can go on with: each lacks something of it, and says what (runner.js). It is asked again later, since
  // the machine that has it may be back then. In a tx.
  holdRound(job, asked, passed, result) {
    const lacks = { commit: 'what was reviewed', base: "all finished work on its copy of the lead's branch" };
    const held = { ...result, held: true, ...(asked.length > 1 && { message: `No machine can go on with this round: ${asked.map((p) => `${p.name} doesn't have ${lacks[p.lacks]}`).join(', ')}` }) };
    this.requeue(job, { attempts: job.attempts - 1, notBefore: new Date(Date.now() + PASS_MS).toISOString(), result: JSON.stringify(held), passedOn: JSON.stringify(passed) });
    this.kanban.rounds.finished(job, 'retry', held);
    return { status: 'queued', task: null, next: 'no machine can do it now' };
  }

  // Jobs whose runner died. In a tx; returns the tasks that moved.
  reapExpired() {
    const moved = [];
    for (const job of this.q("SELECT * FROM runner_jobs WHERE status = 'running'").all()) {
      if (this.kanban.awake.since(job.heartbeat_at) <= LEASE_MS) continue;
      const out = this.settle(job, 'retry', { checks: [], message: `The runner (${job.runner}) stopped responding.` });
      if (out.moved) moved.push(out.moved);
    }
    return moved;
  }

  // The runner's verdict on a job: {status: "passed"|"failed"|"retry", checks, message?, merged_sha?,
  // base_sha?, base_broken?: [check names], conflicts?: [files], test_changes?: [...], pull_request?, earlier?: [the task's pull
  // requests that are merged and that the board didn't have as merged, as a look gives them]}. "retry" means the
  // runner had trouble, not the work. "not_here" means this machine lacks something: {lacks: "commit"|"base"}.
  // A task that was taken back meanwhile wants no verdict any more (409). But a pull request that is open by then, or work that has landed,
  // is written down all the same: {status: "cancelled"}.
  finish(id, runnerName, input = {}, { signed = false, signature = null, token = null } = {}) {
    const runner = requireAgent(runnerName);
    const outcome = oneOf(input.status, JOB_OUTCOMES, 'status');
    const lacks = outcome === 'not_here' ? oneOf(input.lacks, LACKS, 'lacks') : null;
    const me = this.identity(runner, token);
    const identity = normIdentity(input.identity);
    const timeoutMs = normTimeout(input.timeout_ms);
    const result = {
      machine: me.name,
      ...(me.owner && { owner: me.owner }),
      checks: normResults(input.checks),
      message: text(input.message, 'message', { max: 5000 }) || null,
      ...(input.fix && { fix: text(input.fix, 'fix', { max: 2000 }) }),
      // It waits for a person, not for the work: tried until it goes.
      ...(input.held === true && { held: true }),
      // Something of the runner's own came in between, such as another merge. That isn't a try.
      ...(input.busy === true && { busy: true }),
      ...(input.round && { round: normRound(input.round) }),
      // The checks failed on this merge with others on it. Whose fault that is isn't known, but no earlier run counts for it any more.
      ...(input.failed_together === true && { failed_together: true }),
      merged_sha: text(input.merged_sha, 'merged_sha', { max: 64 }) || null,
      base_sha: text(input.base_sha, 'base_sha', { max: 64 }) || null,
      // The git host's request limit is used up: until when.
      ...(input.wait_seconds && { wait_seconds: num(input.wait_seconds, 'wait_seconds', { max: 3900 }) }),
      base_broken: csv(input.base_broken).slice(0, 60),
      conflicts: csv(input.conflicts).slice(0, 100),
      earlier: list(input.earlier, 'earlier', 50).map((s, i) => normSeen({ ...obj(s, `earlier[${i}]`), task: 'its own' }, `earlier[${i}]`)),
      test_changes: list(input.test_changes, 'test_changes', 200).map((t) => ({
        file: String(t.file ?? '').slice(0, 500),
        added: Number(t.added) || 0,
        removed: Number(t.removed) || 0,
        ...(t.deleted === true && { deleted: true }),
      })),
      signed,
      // What the run was, for a later merge to compare with (provingRun). A runner from before this says none of them.
      ...(identity && { identity }),
      ...(timeoutMs !== null && { timeout_ms: timeoutMs }),
      // The files of the commit, as git names them: another commit with the same ones is the same work to a check.
      ...(input.tree && { tree: text(input.tree, 'tree', { max: 64 }) }),
      // How many jobs the runner had at once while these checks ran, this one included.
      ...(input.most_at_once !== undefined && { most_at_once: num(input.most_at_once, 'most_at_once', { min: 1, max: 1000, integer: true }) }),
      ...(input.setup_command !== undefined && { setup_command: text(input.setup_command, 'setup_command', { max: 2000 }) || null }),
    };
    const pull = normPull(input.pull_request);
    if (pull) result.pull_request = pull;
    const out = this.kanban.tx(() => {
      const late = pull || result.merged_sha ? this.takenBack(id, runner, token, input.lease) : null;
      const job = late ?? this.runningJob(id, runner, token, input.lease);
      this.touch(runner, null, signed, token);
      if (late) return this.settleLate(job, outcome, result);
      if (lacks) return this.passOn(job, me, lacks, result);
      if (outcome === 'passed') {
        if (input.proven_by !== undefined) this.restOn(job, input.proven_by, result);
        const required = job.kind === 'round' && this.kanban.rounds.runsNothing(job, result.round) ? [] : JSON.parse(job.checks);
        const unproven = required.filter((c) => !result.checks.some((r) => r.name === c.name && (r.passed || (PASSES_AGAIN.includes(job.kind) && passedAgain(r)))));
        if (unproven.length) throw new ApiError(400, `Job ${job.id} can't pass without a passing result for ${named(unproven.map((c) => c.name))}`);
        if (job.kind === 'merge' && !result.merged_sha) throw new ApiError(400, 'A passed merge needs merged_sha');
        // merged_sha: the work was on the git host's base branch already.
        if (job.kind === 'pull_request' && !result.merged_sha && !(pull?.number && pull.url)) throw new ApiError(400, 'A pull request that worked needs pull_request.number and .url');
      }
      return this.settle(job, outcome, result, signature);
    });
    const { key } = this.q('SELECT p.key FROM runner_jobs j JOIN projects p ON p.id = j.project_id WHERE j.id = ?').get(Number(id));
    this.kanban.emit(out.moved ? 'task.moved' : 'runner.finished', key, out.moved?.key ?? out.task ?? null, { actor: runner });
    return { id: Number(id), status: out.status, ...(out.next && { next: out.next }) };
  }

  // A merge that ran no check, because an earlier run had passed on the same files: its checks are that run's. The files are the runner's
  // word, like a check's result; that such a run is there is looked up again. In a tx.
  restOn(job, id, result) {
    const run = this.provingRun(job, { setup: result.setup_command, identity: result.identity, timeoutMs: result.timeout_ms ?? null, signed: result.signed });
    if (!run || run.id !== id) throw new ApiError(400, `Job ${job.id} can't rest on job ${id}: run its checks`);
    // Without their output: nothing ran now, so duration_ms is 0.
    result.checks = JSON.parse(run.result).checks.map(({ name, passed }) => ({ name, passed, duration_ms: 0, output_tail: '' }));
    result.proven_by = { job_id: run.id, commit: run.commit_sha };
  }

  // The task's pull requests that the runner found merged on the git host, whatever becomes of the job. In a tx.
  mergedBefore(job, outcome, result, ts) {
    for (const seen of result.earlier ?? []) this.kanban.pulls.overtaken(this.kanban.taskRow(job.task_id), seen, { now: outcome === 'failed' ? 'back' : result.pull_request ? 'replaced' : 'there' }, ts);
  }

  // The result of a job whose task was taken back between the push, or the landing, and this report. The task stays where it is. In a tx.
  settleLate(job, outcome, result) {
    const row = this.kanban.taskRow(job.task_id);
    const out = { status: 'cancelled', task: this.keyOf(job), next: 'its task was taken back meanwhile' };
    // The runner says it again when the answer got lost (late: it is on record), and a newer round may have been pushed since.
    const known = this.q('SELECT updated_at FROM pull_requests WHERE task_id = ?').get(row.id);
    if (readJson(job.result, {}).late || known?.updated_at > job.finished_at) return out;
    const ts = now();
    if (ON_HOST.includes(job.kind)) {
      const host = this.kanban.settingsFor(job.project_id).pull_requests;
      if (!host) return out; // Switched off since: nobody follows them.
      this.mergedBefore(job, outcome, result, ts);
      if (result.pull_request) this.rememberPull(row, host, { ...result.pull_request, base_sha: result.base_sha }, ts);
    }
    this.doneAnyway(job, row, result, ts);
    this.q('UPDATE runner_jobs SET result = ? WHERE id = ?').run(JSON.stringify({ ...result, late: true }), job.id);
    return out;
  }

  // The task has moved on, but its pull request is open, or its work is on the base branch: whoever has the task now is told. In a tx.
  doneAnyway(job, row, result, ts) {
    if (result.pull_request?.number) this.logPull(row, result);
    if (job.kind !== 'merge' || !result.merged_sha) return;
    this.sayFailedFirst(row, result, ts);
    if (row.status === 'done') return;
    const said = `This was taken back while it landed, so the work that had been accepted is on the base branch (\`${short(result.merged_sha)}\`). Changes from here on start from that. If the work isn't wanted any more, it has to be reverted there.`;
    this.kanban.insertComment(row, `**Merged already**\n\n${said}`, 'runner', ts);
  }

  // Work landed although a check failed on the merge first. Nothing goes back for it, so whoever looks for the cause finds the output here. In a tx.
  sayFailedFirst(row, result, ts) {
    const chance = result.checks.filter(passedAgain);
    if (!chance.length) return;
    this.kanban.insertComment(row, ['**Merged, although a check failed first**', ...chance.flatMap((c) => [failedLine(c, 'the merge with the base branch'), outputOf(c)])].join('\n\n'), 'runner', ts);
  }

  logPull(row, result) {
    const { number, url, head_sha: commit, created } = result.pull_request;
    const host = this.kanban.settingsFor(row.project_id).pull_requests ?? 'github';
    this.kanban.log(row.project_id, row.id, `${row.project_key}-${row.number}`, 'runner', created ? 'pull_request_opened' : 'pull_request_updated', { host, number, url, commit, ...from(result) });
  }

  // Records a job's outcome and moves its task on. In a tx.
  settle(job, outcome, result, signature = null) {
    const ts = now();
    const pulls = ON_HOST.includes(job.kind);
    if (pulls) this.mergedBefore(job, outcome, result, ts);
    if (pulls && result.pull_request) this.rememberPull(this.kanban.taskRow(job.task_id), this.kanban.settingsFor(job.project_id).pull_requests ?? 'github', { ...result.pull_request, base_sha: result.base_sha }, ts);
    if (outcome === 'retry' && (pulls || job.kind === 'round' || result.held || result.busy || job.attempts < MAX_ATTEMPTS)) {
      const notBefore = new Date(Date.now() + (result.held ? Math.max(HELD_MS, (result.wait_seconds ?? 0) * 1000) : Math.max((result.wait_seconds ?? 0) * 1000, Math.min(RETRY_BASE_MS * 2 ** Math.min(job.attempts - 1, 10), RETRY_MAX_MS)))).toISOString();
      if (pulls && result.message && result.message !== readJson(job.result, null)?.message) {
        const row = this.kanban.taskRow(job.task_id);
        this.kanban.log(row.project_id, row.id, `${row.project_key}-${row.number}`, 'runner', 'pull_request_failed', { ...(job.kind === 'share' && { sharing: true }), host: this.kanban.settingsFor(row.project_id).pull_requests, message: result.message.slice(0, 500), ...(result.fix && { fix: result.fix }), ...from(result) });
      }
      if (result.held && job.task_id && result.message !== readJson(job.result, null)?.message) {
        this.kanban.log(job.project_id, job.task_id, this.keyOf(job), 'runner', 'merge_held', { message: result.message, ...(result.fix && { fix: result.fix }) });
      }
      this.requeue(job, { notBefore, result: JSON.stringify(result), ...((result.held || result.busy) && { attempts: job.attempts - 1 }) });
      if (job.kind === 'round') this.kanban.rounds.finished(job, 'retry', result);
      return { status: 'queued', next: `retry after ${notBefore}`, ...((pulls || result.held) && job.task_id && { task: this.keyOf(job) }) };
    }
    const status = outcome === 'passed' ? 'passed' : 'failed';
    if (PASSES_AGAIN.includes(job.kind) && status === 'passed') {
      // A check may have failed first on an earlier try, one that then couldn't land. A try that found the work there already runs none.
      const before = (readJson(job.result, {}).checks ?? []).filter(passedAgain);
      result.checks = [...result.checks.map((c) => (c.passed && before.find((b) => b.name === c.name)) || c), ...before.filter((b) => !result.checks.some((c) => c.name === b.name))];
    }
    const close = (as) =>
      this.q('UPDATE runner_jobs SET status = ?, result = ?, signature = ?, finished_at = ? WHERE id = ?').run(as, JSON.stringify(result), signature, ts, job.id);
    if (job.kind === 'base') {
      close(status);
      return { status, ...this.settleBase(job, status, result) };
    }
    if (job.kind === 'round') {
      close(status);
      this.kanban.rounds.finished(job, status, result);
      return { status };
    }
    const row = this.kanban.taskRow(job.task_id);
    const key = `${row.project_key}-${row.number}`;
    const handoff = readJson(row.handoff, {});
    // The task moved on (resubmitted, sent back, moved by hand) while the runner worked: the result is history.
    if (row.status !== 'review' || handoff.commit_sha !== job.commit_sha) {
      this.doneAnyway(job, row, result, ts);
      result.late = true;
      close('cancelled');
      return { status: 'cancelled', task: key };
    }
    close(status);
    const proof = {
      job_id: job.id,
      commit: job.commit_sha,
      at: ts,
      signed: result.signed === true,
      ...from(result),
      checks: result.checks.map(asProof),
    };
    if (status === 'passed' && job.kind === 'verify') {
      handoff.proof = proof;
      if (result.test_changes?.length) handoff.test_changes = result.test_changes;
      // The runner's results replace what the agent reported for the same checks.
      const ran = new Set(result.checks.map((c) => c.name.toLowerCase()));
      handoff.checks = [
        ...result.checks.map((c) => ({ name: c.name, passed: c.passed, output_tail: c.output_tail, verified: true })),
        ...(handoff.checks ?? []).filter((c) => !ran.has(c.name.toLowerCase())),
      ];
      handoff.warnings = (handoff.warnings ?? []).filter((w) => ![...ran].some((n) => w.toLowerCase().startsWith(`check "${n}"`)));
      if (!handoff.warnings.length) delete handoff.warnings;
      this.q('UPDATE tasks SET handoff = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(handoff), ts, row.id);
      this.kanban.log(row.project_id, row.id, key, 'runner', 'verified', { commit: job.commit_sha, checks: proof.checks, signed: proof.signed, ...from(result) });
      this.requestShare(row, handoff, job.requested_by);
      return { status, task: key };
    }
    if (status === 'passed' && job.kind === 'share') {
      const host = this.kanban.settingsFor(row.project_id).pull_requests;
      const branch = taskBranch(key);
      handoff.pushed = { commit: job.commit_sha, host, branch, at: ts, ...from(result) };
      this.q('UPDATE tasks SET handoff = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(handoff), ts, row.id);
      this.kanban.log(row.project_id, row.id, key, 'runner', 'pushed_for_review', { host, branch, commit: job.commit_sha, ...from(result) });
      return { status, task: key, next: 'up for review' };
    }
    if (status === 'passed' && pulls && !result.merged_sha) {
      const { number, url, head_sha: head } = result.pull_request;
      const host = this.kanban.settingsFor(row.project_id).pull_requests;
      // base_sha: the base branch without this work, for whoever compares later (src/results.js).
      handoff.pull_request = { host, number, url, head_sha: head, base_sha: result.base_sha, at: ts, accepted_by: job.requested_by, ...from(result) };
      this.q('UPDATE tasks SET handoff = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(handoff), ts, row.id);
      this.logPull(row, result);
      return { status, task: key, next: `${gitHost(host).pull} ${number}` };
    }
    if (status === 'passed') {
      handoff.merged = { sha: result.merged_sha, base_sha: result.base_sha, at: ts, accepted_by: job.requested_by, ...from(result), checks: proof.checks, signed: proof.signed, ...(result.proven_by && { proven_by: result.proven_by }) };
      this.kanban.finishMerged(row, handoff, ts);
      this.sayFailedFirst(row, result, ts);
      return { status, task: key, moved: { project: row.project_key, key }, next: 'done' };
    }
    // The base branch fails the same checks, and used to pass them: this work isn't to blame, so it waits
    // for the fix. (The task that fixes the base always gets its own failures back.)
    if (result.base_broken?.length && this.baseWasGood(job.project_id) && !String(row.external_id ?? '').startsWith(FIX_PREFIX)) {
      const fix = this.baseFixTask(row.project_id, result, key);
      this.insert(row.project_id, row.id, job.kind, { commit: job.commit_sha, checks: JSON.parse(job.checks), by: job.requested_by, waitsFor: fix.id });
      this.kanban.log(row.project_id, row.id, key, 'runner', 'waiting_on_base', { fix: fix.key, checks: result.base_broken, failed_checks: failedChecks(result.checks) });
      return { status, task: key, next: `waits for ${fix.key}` };
    }
    this.bounce(job, row, key, handoff, result);
    return { status, task: key, moved: { project: row.project_key, key }, next: 'sent back' };
  }

  keyOf(job) {
    const row = this.kanban.taskRow(job.task_id);
    return `${row.project_key}-${row.number}`;
  }

  // Sends failed work back to its agent with the output it needs.
  bounce(job, row, key, handoff, result) {
    const failed = result.checks.filter((c) => !c.passed);
    // A claim the runner disproved is worth recording: it's the reason proof exists.
    const claimed = failed.map((c) => c.name).filter((n) => (handoff.checks ?? []).some((r) => !r.verified && r.passed && same(r.name, n)));
    const lines = [];
    // Only accepted work gets as far as a merge or a pull request.
    const conflictOnly = isConflictBounce('merge_failed', { conflicts: result.conflicts, failed, message: result.message });
    const unchanged = conflictOnly && conflictedBefore(this.kanban.taskEvents(row.id), job.commit_sha);
    if (result.conflicts?.length) {
      const settings = this.kanban.settingsFor(row.project_id);
      const pulls = job.kind === 'pull_request';
      lines.push(
        `Accepted, but it doesn't merge${pulls ? ` with the base branch on ${gitHost(settings.pull_requests).label}` : ''}: conflicts in ${result.conflicts.map((f) => `\`${f}\``).join(', ')}.`,
        reworkNote({ commit: job.commit_sha, files: result.conflicts }, mergeStep(pulls, settings.base_branch)),
      );
      if (unchanged) lines.push('This same commit had already come back for conflicts. Handing it in again unchanged solves nothing, so this time it counts as a review round.');
    }
    for (const c of failed) {
      lines.push(failedLine(c, job.kind === 'merge' ? 'the merge with the base branch' : `\`${short(job.commit_sha)}\``), outputOf(c));
    }
    if (claimed.length) lines.push(`The handoff reported ${named(claimed)} as passed. Run the checks on a clean checkout of the commit you submit.`);
    if (result.message) lines.push(result.message);
    if (result.owner) lines.push(`Seen on ${result.machine}, ${result.owner}'s machine.`);
    const { changes } = this.kanban.sendBack(row, {
      actor: 'runner',
      heading: 'Sent back by the runner',
      feedback: lines.join('\n\n') || 'The runner could not verify this commit.',
      conflictOnly: conflictOnly && !unchanged,
    });
    // It never got to a merge: the git host refused the commits, or somebody else's are on the branch.
    const notPushed = ON_HOST.includes(job.kind) && !result.conflicts?.length;
    this.kanban.log(row.project_id, row.id, key, 'runner', job.kind === 'verify' ? 'verify_failed' : 'merge_failed', {
      commit: job.commit_sha,
      failed: failed.map((c) => c.name),
      ...((job.kind === 'verify' || (job.kind === 'merge' && failed.length)) && { failed_checks: failedChecks(failed) }),
      ...(claimed.length && { claimed_passed: claimed }),
      ...(result.conflicts?.length && { conflicts: result.conflicts }),
      ...(result.message && { message: notPushed ? inBrief(result.message) : result.message.slice(0, 300) }),
      ...(notPushed && { not_pushed: this.kanban.settingsFor(row.project_id).pull_requests ?? 'github' }),
      ...(job.kind === 'share' && { sharing: true }),
      ...from(result),
      changes,
    });
    // What can pass on this commit, or fails without this work too, says nothing about how agents work.
    // What failed only beside other checks isn't here at all: it passed alone, and that is its result.
    const theirs = failed.filter((c) => !c.rerun?.passed && !c.fails_on_base && !result.base_broken?.includes(c.name));
    for (const c of theirs) this.kanban.lessons.sawCheckFail(row, c.name);
  }

  // The open task that repairs a base branch whose checks fail, created the first time it's seen. work: the task whose failure led there, or
  // null when it was a check of the base branch itself. In a tx.
  baseFixTask(projectId, result, work = null) {
    const open = this.q("SELECT id FROM tasks WHERE project_id = ? AND external_id LIKE ? AND status <> 'done' AND shelved = 0 ORDER BY id DESC LIMIT 1").get(
      projectId,
      `${FIX_PREFIX}%`,
    );
    const format = (id) => {
      const t = this.kanban.taskRow(id);
      return { id: t.id, key: `${t.project_key}-${t.number}` };
    };
    if (open) return format(open.id);
    const project = this.q('SELECT key FROM projects WHERE id = ?').get(projectId).key;
    const names = result.base_broken?.length ? result.base_broken : result.checks.filter((c) => !c.passed).map((c) => c.name);
    // What the check printed on the base branch. An older runner only tells what it printed on the work.
    const tails = result.checks.filter((c) => !c.passed && names.includes(c.name)).map((c) => {
      const there = c.on_base ?? (work ? null : c);
      if (!there) return `\`${c.name}\` on the work of ${work}. The runner is older than the board, so what it printed on the base branch isn't known:\n${outputOf(c, 1500)}`;
      return `\`${c.name}\` on the base branch${there.failed_tests ? `, where it fails ${inWords(there.failed_tests)}` : ''}:\n${outputOf(there, 1500)}`;
    });
    const externalId = `${FIX_PREFIX}${short(result.base_sha) || Date.now()}`;
    const taken = this.q('SELECT 1 FROM tasks WHERE project_id = ? AND external_id = ?').get(projectId, externalId);
    const id = this.kanban.insertTask(
      {
        project,
        title: `Fix the base branch: ${names.join(', ') || 'checks'} fail${names.length === 1 ? 's' : ''}`,
        type: 'bug',
        priority: 'urgent',
        status: 'todo',
        description: `The runner found the base branch${result.base_sha ? ` at \`${short(result.base_sha)}\`` : ''} failing checks it used to pass${work ? ` (it looked there because of ${work})` : ''}. Other work waits for this.\n\n${tails.join('\n\n')}`.trim(),
        criteria: names.map((n) => `${n} passes on the base branch`),
        external_id: taken ? `${externalId}:${Date.now()}` : externalId,
      },
      'runner',
      undefined,
      { role: 'director' },
    );
    return format(id);
  }

  // A loop's completion waits for the base branch to pass; a failure withdraws the proposal and queues the fix.
  settleBase(job, status, result) {
    const loop = this.kanban.loopRow(job.project_id);
    const proposal = readJson(loop?.completion_proposal, null);
    const proven = result.checks.map(asProof);
    const failedFirst = proven.filter((c) => c.failed_first).map((c) => c.name);
    const fix = status === 'failed' ? this.baseFixTask(job.project_id, { ...result, base_broken: proven.filter((c) => !c.passed).map((c) => c.name) }) : null;
    if (proposal?.proof?.job_id === job.id) {
      const next = fix ? null : { ...proposal, proof: { state: 'passed', job_id: job.id, commit: result.base_sha, at: now(), signed: result.signed === true, ...from(result), checks: proven.map(({ name, passed, failed_first }) => ({ name, passed, ...(failed_first && { failed_first }) })) } };
      this.q('UPDATE project_loops SET completion_proposal = ?, updated_at = ? WHERE project_id = ?').run(next && JSON.stringify(next), now(), job.project_id);
      // Without a peer sign-off, the runner's pass is the last word.
      if (next && loop.status === 'running' && JSON.parse(loop.config).require_completion_signoff === false) {
        const project = this.q('SELECT * FROM projects WHERE id = ?').get(job.project_id);
        this.kanban.completeLoop(project, next, next.proposed_by, next.summary);
      }
    }
    this.kanban.log(job.project_id, null, null, 'runner', fix ? 'base_failed' : 'base_verified', {
      commit: result.base_sha,
      checks: proven.map(({ name, passed }) => ({ name, passed })),
      ...(failedFirst.length && { failed_first: failedFirst }),
      ...from(result),
      ...(fix && { fix: fix.key }),
    });
    return fix ? { task: fix.key, next: `fix ${fix.key}` } : {};
  }

  // ------------------------------------------------------------------ status

  // The runner that serves this project and has been heard from lately, if there is one. Where the code is with a runner, only one that
  // has it counts.
  online(projectKey) {
    const project = this.kanban.projectRow(projectKey);
    if (this.kanban.settingsFor(project.id).repo_source === 'runner' && !this.kanban.reads.connected(projectKey)) return undefined;
    return this.runnersOf(project).find(isOnline);
  }

  // Queued work whose task has left review (sent back, moved by hand) isn't work any more. Neither is what a runner is on, unless somebody has
  // closed the task meanwhile: that doesn't say that its work isn't wanted.
  sweep() {
    this.q(
      `UPDATE runner_jobs SET status = 'cancelled', finished_at = ? WHERE (status = 'queued' AND task_id IN (SELECT id FROM tasks WHERE status <> 'review'))
         OR (status = 'running' AND task_id IN (SELECT id FROM tasks WHERE status NOT IN ('review', 'done')))`,
    ).run(now());
  }

  // Jobs a runner is on or could pick up now.
  pending(projectId) {
    this.sweep();
    return this.q("SELECT COUNT(*) AS n FROM runner_jobs WHERE project_id = ? AND status IN ('queued', 'running')").get(projectId).n;
  }

  status(projectKey) {
    const project = this.kanban.projectRow(projectKey);
    const settings = this.kanban.settingsFor(project.id);
    this.sweep();
    const seen = this.online(project.key);
    const machines = this.runnersOf(project);
    const [last] = machines;
    const jobs = this.q(
      `SELECT j.*, t.number, t.title, u.username AS owner FROM runner_jobs j LEFT JOIN tasks t ON t.id = j.task_id
         LEFT JOIN tokens k ON k.id = j.token_id LEFT JOIN users u ON u.id = k.owner_id
       WHERE j.project_id = ? AND j.status <> 'cancelled' ORDER BY j.id DESC LIMIT 30`,
    ).all(project.id);
    const format = (j) => {
      const result = readJson(j.result, null);
      return {
        id: j.id,
        kind: j.kind,
        status: j.status,
        task: j.task_id ? `${project.key}-${j.number}` : null,
        title: j.title ?? null,
        commit: j.commit_sha,
        attempts: j.attempts,
        requested_by: j.requested_by,
        created_at: j.created_at,
        finished_at: j.finished_at,
        // A job that is queued or running again may be with another machine than the one its last result came from.
        ...from({ machine: j.runner, owner: j.owner, ...(!['queued', 'running'].includes(j.status) && result?.machine && from(result)) }),
        ...this.waiting(j),
        ...(result && { checks: result.checks.map((c) => (PASSES_AGAIN.includes(j.kind) && passedAgain(c) ? asProof(c) : { name: c.name, passed: c.passed, duration_ms: c.duration_ms })), message: result.message, merged_sha: result.merged_sha, ...(result.fix && { fix: result.fix }), ...(result.pull_request && { pull_request: result.pull_request }), ...(result.proven_by && { proven_by: result.proven_by }) }),
      };
    };
    return {
      project: project.key,
      needed: settings.verification || landsLater(settings),
      verification: settings.verification,
      merge_queue: settings.merge_queue,
      merge_batch_size: settings.merge_batch_size,
      ...(settings.pull_requests && { pull_requests: settings.pull_requests }),
      online: Boolean(seen),
      runner: last ? { name: last.name, last_seen_at: last.last_seen_at, signed: last.signed === 1, ...scaleFields(last) } : null,
      machines: machines.filter((r) => r.token_id || isOnline(r)).map((r) => ({ name: r.name, ...(r.owner && { owner: r.owner }), online: isOnline(r), last_seen_at: r.last_seen_at, ...scaleFields(r) })),
      queue: jobs.filter((j) => ['queued', 'running'].includes(j.status)).reverse().map(format),
      recent: jobs.filter((j) => !['queued', 'running'].includes(j.status)).slice(0, 10).map(format),
    };
  }
}
