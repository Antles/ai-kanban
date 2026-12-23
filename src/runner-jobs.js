// The queue of work the host runner (scripts/runner.js) does for the board: run a submission's checks on
// its exact commit in a clean checkout ("verify"), land accepted work on the base branch ("merge"), and
// check the base branch itself before a loop may complete ("base").
//
// The board never runs a command and never writes to a repo. It hands out jobs, records what the runner
// found as proof, and moves the task on: verified work goes to a reviewer, failed work goes back to its
// agent with the output, and accepted work is done once it is on the base branch.
import { detached } from './caller.js';
import { matchesAny } from './glob.js';
import { ApiError, csv, list, now, num, obj, oneOf, requireAgent, same, text } from './validate.js';

export const JOB_KINDS = ['verify', 'merge', 'base'];
export const JOB_OUTCOMES = ['passed', 'failed', 'retry'];
// A running job whose runner hasn't been heard from for this long goes back in the queue.
const LEASE_MS = 120_000;
// A runner counts as online while it has been heard from this recently (it polls every 25 s at most).
const ONLINE_MS = 90_000;
// Times a job is tried when the runner itself has trouble (a crash, a locked repo) before it counts as failed.
const MAX_ATTEMPTS = 5;
const RETRY_BASE_MS = 15_000;
// External id of the task that fixes a base branch whose checks fail, one per broken commit.
const FIX_PREFIX = 'runner:base-broken:';
const OUTPUT_TAIL = 4000;

const isOnline = (r) => Date.parse(r.last_seen_at) >= Date.now() - ONLINE_MS;
const short = (sha) => String(sha ?? '').slice(0, 10);
const readJson = (value, fallback) => (value ? JSON.parse(value) : fallback);
const named = (names) => names.map((n) => `"${n}"`).join(', ');

function normResults(value) {
  return list(value, 'checks', 60).map((raw, i) => {
    const r = obj(raw, `checks[${i}]`);
    if (typeof r.passed !== 'boolean') throw new ApiError(400, `checks[${i}].passed must be true or false`);
    return {
      name: text(r.name, `checks[${i}].name`, { max: 100, required: true }),
      passed: r.passed,
      ...(Number.isInteger(r.exit_code) && { exit_code: r.exit_code }),
      ...(r.timed_out === true && { timed_out: true }),
      duration_ms: Math.round(num(r.duration_ms, `checks[${i}].duration_ms`, { fallback: 0 })),
      output_tail: String(r.output_tail ?? '').slice(-OUTPUT_TAIL),
    };
  });
}

export class RunnerJobs {
  constructor(kanban) {
    this.kanban = kanban;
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
    const checks = this.checksFor(this.kanban.settingsFor(row.project_id), handoff.files);
    const passed = this.q(
      "SELECT id FROM runner_jobs WHERE task_id = ? AND kind = 'verify' AND status = 'passed' AND commit_sha = ? AND checks = ? ORDER BY id DESC LIMIT 1",
    ).get(row.id, handoff.commit_sha, JSON.stringify(checks));
    return passed ? passed.id : this.insert(row.project_id, row.id, 'verify', { commit: handoff.commit_sha, checks, by });
  }

  // Queues landing accepted work on the base branch. In a tx.
  requestMerge(row, handoff, by) {
    this.cancel(row.id);
    const checks = this.checksFor(this.kanban.settingsFor(row.project_id), handoff.files);
    return this.insert(row.project_id, row.id, 'merge', { commit: handoff.commit_sha, checks, by });
  }

  // Queues the checks of the base branch itself, which gate a loop's completion. In a tx.
  requestBase(projectId, by) {
    this.q("UPDATE runner_jobs SET status = 'cancelled', finished_at = ? WHERE project_id = ? AND kind = 'base' AND status IN ('queued', 'running')").run(
      now(),
      projectId,
    );
    return this.insert(projectId, null, 'base', { checks: this.checksFor(this.kanban.settingsFor(projectId)), by });
  }

  latest(taskId, kind, commit) {
    return this.q(
      "SELECT * FROM runner_jobs WHERE task_id = ? AND kind = ? AND commit_sha = ? AND status <> 'cancelled' ORDER BY id DESC LIMIT 1",
    ).get(taskId, kind, commit);
  }

  // Where a submission's proof stands: null when the project doesn't ask for it, else
  // {state: "queued"|"running"|"passed"|"failed"|"not_needed"|"missing", ...}.
  proofOf(row, settings = this.kanban.settingsFor(row.project_id)) {
    if (!settings.verification || !row.handoff) return null;
    const handoff = JSON.parse(row.handoff);
    if (handoff.no_code) return { state: 'not_needed' };
    if (handoff.proof && handoff.proof.commit === handoff.commit_sha) return { state: 'passed', ...handoff.proof };
    // Handed in while no runner could look: its checks are queued once one has found the commit.
    if (handoff.repo_unchecked) return { state: 'queued', commit: handoff.commit ?? null, waits_for_runner: true };
    const job = handoff.commit_sha ? this.latest(row.id, 'verify', handoff.commit_sha) : null;
    if (!job) return { state: 'missing' };
    return { state: job.status, commit: job.commit_sha, job_id: job.id, attempts: job.attempts, ...this.waiting(job) };
  }

  // Where accepted work stands on its way to the base branch, or null when it isn't on its way.
  mergeOf(row) {
    if (!row.handoff) return null;
    const handoff = JSON.parse(row.handoff);
    if (handoff.merged) return { state: 'merged', ...handoff.merged };
    const job = row.status === 'review' && handoff.commit_sha ? this.latest(row.id, 'merge', handoff.commit_sha) : null;
    if (!job || !['queued', 'running'].includes(job.status)) return null;
    return { state: job.status, commit: job.commit_sha, job_id: job.id, accepted_by: job.requested_by, ...this.waiting(job) };
  }

  waiting(job) {
    if (!job.waits_for_id || job.status !== 'queued') return {};
    const fix = this.kanban.taskRow(job.waits_for_id);
    return fix.status === 'done' ? {} : { waits_for: `${fix.project_key}-${fix.number}` };
  }

  // Whether work that has to go through the runner was handed in while none was there, and still waits for one to look at it.
  unseen(row, settings) {
    return Boolean((settings.verification || settings.merge_queue) && row.handoff && JSON.parse(row.handoff).repo_unchecked);
  }

  // Whether a reviewer can start: the runner is done with it, and it isn't already accepted and merging.
  reviewable(row, settings) {
    if (this.mergeOf(row) || this.unseen(row, settings)) return false;
    const proof = this.proofOf(row, settings);
    return !proof || !['queued', 'running'].includes(proof.state);
  }

  // ------------------------------------------------------------ runner side

  // token: the id of the runner's token on a team board.
  touch(runner, projects, signed, token = null) {
    const before = token && this.presence(token);
    this.q(
      `INSERT INTO runners (name, token_id, projects, signed, last_seen_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (name, COALESCE(token_id, 0)) DO UPDATE SET projects = COALESCE(?, projects), signed = excluded.signed, last_seen_at = excluded.last_seen_at`,
    ).run(runner, token, JSON.stringify(projects ?? []), signed ? 1 : 0, now(), projects ? JSON.stringify(projects) : null);
    // The page that shows the team's machines.
    if (before && (!before.connected || (projects && before.projects.join() !== projects.join()))) this.kanban.teams.changed(this.kanban.tokens.row(token).team_id);
  }

  // How the runner with this token is doing. No projects means it takes jobs for all of them.
  presence(token) {
    const row = this.q('SELECT * FROM runners WHERE token_id = ?').get(token);
    return { connected: Boolean(row) && isOnline(row), projects: row ? JSON.parse(row.projects) : [] };
  }

  // Those that can serve this project, the one heard from last first. On a team board, the ones with a token of its team.
  runnersOf(project) {
    const team = this.kanban.teams.mode() === 'team';
    return this.q(
      `SELECT r.* FROM runners r LEFT JOIN tokens t ON t.id = r.token_id
       WHERE ${team ? 't.team_id = ? AND t.revoked_at IS NULL' : 'r.token_id IS NULL AND ? IS NOT NULL'} ORDER BY r.last_seen_at DESC`,
    )
      .all(project.team_id)
      .filter((r) => r.projects === '[]' || JSON.parse(r.projects).includes(project.key));
  }

  // Hands the next job to a runner, waiting up to wait_seconds for one. Merges go first (they free
  // dependent tasks) and one at a time per project, so each is tested on top of the one before.
  async claim(runnerName, input = {}, { signed = false, signal, token = null } = {}) {
    const runner = requireAgent(runnerName);
    // The projects whose code it has a folder for: only such a runner can work on one that says its code is with a runner. They are also
    // all it serves, unless it names others.
    const repos = csv(input.repos).map((p) => p.toUpperCase()).filter((p) => this.kanban.hasProject(p));
    const named = csv(input.projects).map((p) => this.kanban.projectRow(p).key);
    const projects = named.length ? named : repos;
    const none = !projects.length && csv(input.repos).length > 0; // It has a list, but of another board's projects.
    const deadline = Date.now() + num(input.wait_seconds, 'wait_seconds', { max: 60, fallback: 0 }) * 1000;
    while (true) {
      if (signal?.aborted) return null;
      const moved = [];
      const id = this.kanban.tx(() => {
        if (!none) this.touch(runner, projects, signed, token);
        moved.push(...detached(() => this.reapExpired())); // Of every team, so not as this runner.
        this.sweep();
        const ids = projects.map((p) => this.kanban.projectRow(p).id);
        const job = !none && this.q(
          `SELECT j.id FROM runner_jobs j JOIN projects p ON p.id = j.project_id LEFT JOIN tasks w ON w.id = j.waits_for_id
           WHERE j.status = 'queued' AND (j.not_before IS NULL OR j.not_before <= ?)
             AND (w.id IS NULL OR w.status = 'done' OR w.shelved = 1)
             AND (COALESCE(json_extract(p.settings, '$.repo_source'), 'disk') <> 'runner' OR p.key IN (SELECT value FROM json_each(?)))
             AND ${this.kanban.access.within('p.team_id')}
             AND NOT (j.kind = 'merge' AND EXISTS (
               SELECT 1 FROM runner_jobs m WHERE m.project_id = j.project_id AND m.kind = 'merge' AND m.status = 'running'))
             ${ids.length ? `AND j.project_id IN (${ids.map(() => '?').join(', ')})` : ''}
           ORDER BY (j.kind = 'merge') DESC, j.id LIMIT 1`,
        ).get(now(), JSON.stringify(repos), ...ids);
        if (!job) return null;
        const ts = now();
        this.q("UPDATE runner_jobs SET status = 'running', runner = ?, attempts = attempts + 1, heartbeat_at = ?, not_before = NULL WHERE id = ?").run(runner, ts, job.id);
        return job.id;
      });
      for (const m of moved) this.kanban.emit('task.moved', m.project, m.key);
      if (id !== null) {
        const job = await this.payload(id);
        this.kanban.emit('runner.started', job.project, job.task?.key ?? null, { actor: runner, kind: job.kind });
        return job;
      }
      const left = deadline - Date.now();
      if (left <= 0) return null;
      await this.kanban.waitForChange(null, left, signal);
    }
  }

  // Everything the runner needs to do a job without asking again.
  async payload(id) {
    const job = this.q('SELECT j.*, p.key AS project_key FROM runner_jobs j JOIN projects p ON p.id = j.project_id WHERE j.id = ?').get(id);
    const settings = this.kanban.settingsFor(job.project_id);
    const task = job.task_id ? this.kanban.taskRow(job.task_id) : null;
    return {
      id: job.id,
      kind: job.kind,
      project: job.project_key,
      task: task ? { key: `${task.project_key}-${task.number}`, title: task.title } : null,
      // null: in the folder the runner has for it, where it also looks up the base branch.
      repo_path: settings.repo_source === 'runner' ? null : settings.repo_path,
      repo_source: settings.repo_source,
      base_branch: settings.repo_source === 'disk' && settings.repo_path ? await this.kanban.repoFor(job.project_id).baseRef(settings.base_branch) : settings.base_branch,
      commit: job.commit_sha,
      checks: JSON.parse(job.checks),
      setup_command: settings.setup_command,
      attempt: job.attempts,
      requested_by: job.requested_by,
      // Failures are only blamed on the base branch if its checks have passed before.
      compare_base: job.kind !== 'base' && this.baseWasGood(job.project_id),
    };
  }

  baseWasGood(projectId) {
    return Boolean(
      this.q("SELECT 1 FROM runner_jobs WHERE project_id = ? AND kind IN ('merge', 'base') AND status = 'passed' AND checks <> '[]' LIMIT 1").get(projectId),
    );
  }

  runningJob(id, runner) {
    const job = this.q('SELECT * FROM runner_jobs WHERE id = ?').get(Number(id));
    // Within a team a name is one runner's.
    if (!job || !this.kanban.access.admits(job.project_id)) throw new ApiError(404, `Runner job not found: ${id}`);
    if (job.status !== 'running' || job.runner !== runner) {
      throw new ApiError(409, `Job ${job.id} is ${job.status}${job.runner ? ` (runner ${job.runner})` : ''}: stop working on it`, { status: job.status });
    }
    return job;
  }

  heartbeat(id, runnerName, { signed = false, token = null } = {}) {
    const runner = requireAgent(runnerName);
    return this.kanban.tx(() => {
      const job = this.runningJob(id, runner);
      this.touch(runner, null, signed, token);
      this.q('UPDATE runner_jobs SET heartbeat_at = ? WHERE id = ?').run(now(), job.id);
      return { id: job.id, status: job.status };
    });
  }

  // Jobs whose runner died. In a tx; returns the tasks that moved.
  reapExpired() {
    const cutoff = new Date(Date.now() - LEASE_MS).toISOString();
    const moved = [];
    for (const job of this.q("SELECT * FROM runner_jobs WHERE status = 'running' AND heartbeat_at < ?").all(cutoff)) {
      const out = this.settle(job, 'retry', { checks: [], message: `The runner (${job.runner}) stopped responding.` });
      if (out.moved) moved.push(out.moved);
    }
    return moved;
  }

  // The runner's verdict on a job: {status: "passed"|"failed"|"retry", checks, message?, merged_sha?,
  // base_sha?, base_broken?: [check names], conflicts?: [files], test_changes?: [...]}. "retry" means the
  // runner had trouble, not the work.
  finish(id, runnerName, input = {}, { signed = false, signature = null, token = null } = {}) {
    const runner = requireAgent(runnerName);
    const outcome = oneOf(input.status, JOB_OUTCOMES, 'status');
    const result = {
      checks: normResults(input.checks),
      message: text(input.message, 'message', { max: 5000 }) || null,
      merged_sha: text(input.merged_sha, 'merged_sha', { max: 64 }) || null,
      base_sha: text(input.base_sha, 'base_sha', { max: 64 }) || null,
      base_broken: csv(input.base_broken).slice(0, 60),
      conflicts: csv(input.conflicts).slice(0, 100),
      test_changes: list(input.test_changes, 'test_changes', 200).map((t) => ({
        file: String(t.file ?? '').slice(0, 500),
        added: Number(t.added) || 0,
        removed: Number(t.removed) || 0,
        ...(t.deleted === true && { deleted: true }),
      })),
      signed,
    };
    const out = this.kanban.tx(() => {
      const job = this.runningJob(id, runner);
      this.touch(runner, null, signed, token);
      if (outcome === 'passed') {
        const unproven = JSON.parse(job.checks).filter((c) => !result.checks.some((r) => r.name === c.name && r.passed));
        if (unproven.length) throw new ApiError(400, `Job ${job.id} can't pass without a passing result for ${named(unproven.map((c) => c.name))}`);
        if (job.kind === 'merge' && !result.merged_sha) throw new ApiError(400, 'A passed merge needs merged_sha');
      }
      return this.settle(job, outcome, result, signature);
    });
    const { key } = this.q('SELECT p.key FROM runner_jobs j JOIN projects p ON p.id = j.project_id WHERE j.id = ?').get(Number(id));
    this.kanban.emit(out.moved ? 'task.moved' : 'runner.finished', key, out.moved?.key ?? out.task ?? null, { actor: runner });
    return { id: Number(id), status: out.status, ...(out.next && { next: out.next }) };
  }

  // Records a job's outcome and moves its task on. In a tx.
  settle(job, outcome, result, signature = null) {
    const ts = now();
    if (outcome === 'retry' && job.attempts < MAX_ATTEMPTS) {
      const notBefore = new Date(Date.now() + RETRY_BASE_MS * 2 ** (job.attempts - 1)).toISOString();
      this.q("UPDATE runner_jobs SET status = 'queued', runner = NULL, heartbeat_at = NULL, not_before = ?, result = ? WHERE id = ?").run(
        notBefore,
        JSON.stringify(result),
        job.id,
      );
      return { status: 'queued', next: `retry after ${notBefore}` };
    }
    const status = outcome === 'passed' ? 'passed' : 'failed';
    const close = (as) =>
      this.q('UPDATE runner_jobs SET status = ?, result = ?, signature = ?, finished_at = ? WHERE id = ?').run(as, JSON.stringify(result), signature, ts, job.id);
    if (job.kind === 'base') {
      close(status);
      return { status, ...this.settleBase(job, status, result) };
    }
    const row = this.kanban.taskRow(job.task_id);
    const key = `${row.project_key}-${row.number}`;
    const handoff = readJson(row.handoff, {});
    // The task moved on (resubmitted, sent back, moved by hand) while the runner worked: the result is history.
    if (row.status !== 'review' || handoff.commit_sha !== job.commit_sha) {
      close('cancelled');
      return { status: 'cancelled', task: key };
    }
    close(status);
    const proof = {
      job_id: job.id,
      commit: job.commit_sha,
      at: ts,
      signed: result.signed === true,
      checks: result.checks.map(({ name, passed, duration_ms }) => ({ name, passed, duration_ms })),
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
      this.kanban.log(row.project_id, row.id, key, 'runner', 'verified', { commit: job.commit_sha, checks: proof.checks, signed: proof.signed });
      return { status, task: key };
    }
    if (status === 'passed') {
      handoff.merged = { sha: result.merged_sha, base_sha: result.base_sha, at: ts, accepted_by: job.requested_by, checks: proof.checks, signed: proof.signed };
      this.kanban.finishMerged(row, handoff, ts);
      return { status, task: key, moved: { project: row.project_key, key }, next: 'done' };
    }
    // The base branch fails the same checks, and used to pass them: this work isn't to blame, so it waits
    // for the fix. (The task that fixes the base always gets its own failures back.)
    if (result.base_broken?.length && this.baseWasGood(job.project_id) && !String(row.external_id ?? '').startsWith(FIX_PREFIX)) {
      const fix = this.baseFixTask(row.project_id, result);
      this.insert(row.project_id, row.id, job.kind, { commit: job.commit_sha, checks: JSON.parse(job.checks), by: job.requested_by, waitsFor: fix.id });
      this.kanban.log(row.project_id, row.id, key, 'runner', 'waiting_on_base', { fix: fix.key, checks: result.base_broken });
      return { status, task: key, next: `waits for ${fix.key}` };
    }
    this.bounce(job, row, key, handoff, result);
    return { status, task: key, moved: { project: row.project_key, key }, next: 'sent back' };
  }

  // Sends failed work back to its agent with the output it needs.
  bounce(job, row, key, handoff, result) {
    const failed = result.checks.filter((c) => !c.passed);
    // A claim the runner disproved is worth recording: it's the reason proof exists.
    const claimed = failed.map((c) => c.name).filter((n) => (handoff.checks ?? []).some((r) => !r.verified && r.passed && same(r.name, n)));
    const lines = [];
    if (result.conflicts?.length) {
      lines.push(
        `Accepted, but it doesn't merge: conflicts in ${result.conflicts.map((f) => `\`${f}\``).join(', ')}. ` +
          'Merge the base branch into your branch, resolve them, rerun the checks, commit, and submit again.',
      );
    }
    for (const c of failed) {
      lines.push(
        `\`${c.name}\` failed on ${job.kind === 'merge' ? 'the merge with the base branch' : `\`${short(job.commit_sha)}\``}${c.timed_out ? ' (timed out)' : ''}:`,
        `\`\`\`\n${c.output_tail.slice(-2500).replaceAll('```', "'''") || '(no output)'}\n\`\`\``,
      );
    }
    if (claimed.length) lines.push(`The handoff reported ${named(claimed)} as passed. Run the checks on a clean checkout of the commit you submit.`);
    if (result.message) lines.push(result.message);
    const { changes } = this.kanban.sendBack(row, {
      actor: 'runner',
      heading: 'Sent back by the runner',
      feedback: lines.join('\n\n') || 'The runner could not verify this commit.',
    });
    this.kanban.log(row.project_id, row.id, key, 'runner', job.kind === 'merge' ? 'merge_failed' : 'verify_failed', {
      commit: job.commit_sha,
      failed: failed.map((c) => c.name),
      ...(claimed.length && { claimed_passed: claimed }),
      ...(result.conflicts?.length && { conflicts: result.conflicts }),
      ...(result.message && { message: result.message.slice(0, 300) }),
      changes,
    });
    for (const c of failed) this.kanban.lessons.sawCheckFail(row, c.name);
  }

  // The open task that repairs a base branch whose checks fail, created the first time it's seen. In a tx.
  baseFixTask(projectId, result) {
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
    const tails = result.checks.filter((c) => !c.passed && names.includes(c.name)).map((c) => `\`${c.name}\`:\n\`\`\`\n${c.output_tail.slice(-1500).replaceAll('```', "'''")}\n\`\`\``);
    const externalId = `${FIX_PREFIX}${short(result.base_sha) || Date.now()}`;
    const taken = this.q('SELECT 1 FROM tasks WHERE project_id = ? AND external_id = ?').get(projectId, externalId);
    const id = this.kanban.insertTask(
      {
        project,
        title: `Fix the base branch: ${names.join(', ') || 'checks'} fail${names.length === 1 ? 's' : ''}`,
        type: 'bug',
        priority: 'urgent',
        status: 'todo',
        description: `The runner found the base branch${result.base_sha ? ` at \`${short(result.base_sha)}\`` : ''} failing checks it used to pass. Other work waits for this.\n\n${tails.join('\n\n')}`.trim(),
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
    const fix = status === 'failed' ? this.baseFixTask(job.project_id, { ...result, base_broken: result.checks.filter((c) => !c.passed).map((c) => c.name) }) : null;
    if (proposal?.proof?.job_id === job.id) {
      const next = fix ? null : { ...proposal, proof: { state: 'passed', job_id: job.id, commit: result.base_sha, at: now(), signed: result.signed === true, checks: result.checks.map(({ name, passed }) => ({ name, passed })) } };
      this.q('UPDATE project_loops SET completion_proposal = ?, updated_at = ? WHERE project_id = ?').run(next && JSON.stringify(next), now(), job.project_id);
      // Without a peer sign-off, the runner's pass is the last word.
      if (next && loop.status === 'running' && JSON.parse(loop.config).require_completion_signoff === false) {
        const project = this.q('SELECT * FROM projects WHERE id = ?').get(job.project_id);
        this.kanban.completeLoop(project, next, next.proposed_by, next.summary);
      }
    }
    this.kanban.log(job.project_id, null, null, 'runner', fix ? 'base_failed' : 'base_verified', {
      commit: result.base_sha,
      checks: result.checks.map(({ name, passed }) => ({ name, passed })),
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

  // Queued work whose task has left review (sent back, moved by hand) isn't work any more.
  sweep() {
    this.q("UPDATE runner_jobs SET status = 'cancelled', finished_at = ? WHERE status = 'queued' AND task_id IN (SELECT id FROM tasks WHERE status <> 'review')").run(now());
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
    const [last] = this.runnersOf(project);
    const jobs = this.q(
      `SELECT j.*, t.number, t.title FROM runner_jobs j LEFT JOIN tasks t ON t.id = j.task_id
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
        ...this.waiting(j),
        ...(result && { checks: result.checks.map(({ name, passed, duration_ms }) => ({ name, passed, duration_ms })), message: result.message, merged_sha: result.merged_sha }),
      };
    };
    return {
      project: project.key,
      needed: settings.verification || settings.merge_queue,
      verification: settings.verification,
      merge_queue: settings.merge_queue,
      online: Boolean(seen),
      runner: last ? { name: last.name, last_seen_at: last.last_seen_at, signed: last.signed === 1 } : null,
      queue: jobs.filter((j) => ['queued', 'running'].includes(j.status)).reverse().map(format),
      recent: jobs.filter((j) => !['queued', 'running'].includes(j.status)).slice(0, 10).map(format),
    };
  }
}
