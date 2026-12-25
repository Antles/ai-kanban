// Rounds of a lead (KB-149): finished work goes from the lead's branch to the main branch, as a whole, after a final review by an agent that
// built none of it (there is no other way through). The runner merges the main branch into the lead's branch, runs the checks and, with a git host, opens one pull
// request; then an agent reviews the round; then the runner merges it. What doesn't pass goes back to To Do, and the same round goes on once
// that is done. docs/design/lead.md, section 8.
//
// A round: preparing (the runner checks it) → review → merging → merged. From preparing, review or merging it can go to changes, and from
// there to preparing again. nothing: there turned out to be nothing to merge. dropped: switched off.
import { line } from './findings.js';
import { withoutPrivate } from './private.js';
import { quiet } from './pull-request.js';
import { asProof, failedLine } from './runner-jobs.js';
import { now, same, text } from './validate.js';

const DONE = ['merged', 'nothing', 'dropped'];
// A bet of which only a part has landed holds the round back, but not for longer than this.
const HALF_BUILT_MS = 24 * 60 * 60_000;
const MAX_FAILED = 2;
// A later round has the work of those before it in its head, so the newest ones say it all.
const MAX_COMMITS = 50;
const AGAIN_MS = 60 * 60_000;
const UNFINISHED = ['todo', 'in_progress', 'review'];

const read = (value, fallback) => (value ? JSON.parse(value) : fallback);
const keyOf = (row) => `${row.project_key}-${row.number}`;
// What a round keeps of the checks that ran on it. One that failed first keeps what it printed then, for the final review.
const keptChecks = (results) => results.map((c) => ({ ...asProof(c), ...(asProof(c).failed_first && { first_output: String(c.output_tail).slice(-2000) }) }));
// {failed_first: names} of those that passed only when run again, or {}. checks: as the runner reported them, or as a round keeps them.
function failedFirstOf(checks) {
  const names = checks.filter((c) => c.failed_first || (!c.passed && c.rerun?.passed)).map((c) => c.name);
  return names.length ? { failed_first: names } : {};
}
const branchName = (name) => String(name ?? '').replace(/^origin\//, '');

// Whether finished rounds of this project go to a main branch: {lead, main}, or null. main null: the runner looks which one it is.
export function roundsOf(settings) {
  const lead = branchName(settings.base_branch);
  const main = branchName(settings.main_branch) || null;
  if (!settings.merge_rounds || !settings.merge_queue || !lead || lead === main || (!main && ['main', 'master'].includes(lead))) return null;
  return { lead, main };
}

// The branch of the git host that the lead's branch is pushed to.
export const roundBranch = (projectKey) => `kanban/${projectKey.toLowerCase()}-lead`;

export { withoutPrivate };

export class Rounds {
  constructor(kanban) {
    this.kanban = kanban;
  }

  q(sql) {
    return this.kanban.q(sql);
  }

  open(projectId) {
    return this.q(`SELECT * FROM rounds WHERE project_id = ? AND state NOT IN ('merged', 'nothing', 'dropped') ORDER BY id DESC LIMIT 1`).get(projectId) ?? null;
  }

  last(projectId) {
    return this.q('SELECT * FROM rounds WHERE project_id = ? ORDER BY id DESC LIMIT 1').get(projectId) ?? null;
  }

  update(id, fields) {
    const names = Object.keys(fields);
    this.q(`UPDATE rounds SET ${names.map((n) => `${n} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(
      ...names.map((n) => (fields[n] !== null && typeof fields[n] === 'object' ? JSON.stringify(fields[n]) : fields[n])),
      now(),
      id,
    );
  }

  // ------------------------------------------------------------- when

  // Tasks whose work landed on the lead's branch since the last round that is over: [{row, sha}].
  landed(projectId) {
    const since = this.q(`SELECT upto FROM rounds WHERE project_id = ? AND state IN ('merged', 'nothing') ORDER BY id DESC LIMIT 1`).get(projectId)?.upto ?? '';
    return this.q(
      `SELECT t.*, p.key AS project_key FROM tasks t JOIN projects p ON p.id = t.project_id
       WHERE t.project_id = ? AND t.status = 'done' AND t.type <> 'epic' AND t.completed_at > ? ORDER BY t.completed_at, t.id`,
    )
      .all(projectId, since)
      .flatMap((row) => {
        const { merged } = read(row.handoff, {});
        return merged?.sha && !merged.via ? [{ row, sha: merged.sha }] : [];
      });
  }

  // The first round that is over and took in what had landed by then: {number, merged_sha, at}, or null while that is still to come. at: when it was
  // merged. merged_sha is null where the runner found nothing left to merge, since the main branch had it all.
  tookIn(projectId, landedAt) {
    return this.q("SELECT number, merged_sha, updated_at AS at FROM rounds WHERE project_id = ? AND state IN ('merged', 'nothing') AND upto >= ? ORDER BY id LIMIT 1").get(projectId, landedAt) ?? null;
  }

  // A bet that is partly on the lead's branch: what it built wouldn't work together yet.
  halfBuilt(projectId, landed) {
    const epics = new Set(landed.map(({ row }) => row.epic_id).filter(Boolean));
    return this.q("SELECT epic_id FROM bets WHERE project_id = ? AND state = 'accepted' AND epic_id IS NOT NULL")
      .all(projectId)
      .some(({ epic_id: epic }) => epics.has(epic) && this.q(`SELECT 1 FROM tasks WHERE epic_id = ? AND type <> 'epic' AND shelved = 0 AND status IN (${UNFINISHED.map(() => '?').join(', ')})`).get(epic, ...UNFINISHED));
  }

  // What the round waits for before it is looked at again, after it didn't pass.
  unfinished(round) {
    return read(round.waits, []).filter((id) => {
      const row = this.q('SELECT status, shelved FROM tasks WHERE id = ?').get(id);
      return row && !row.shelved && UNFINISHED.includes(row.status);
    });
  }

  // Starts a round, or takes one further. In a tx.
  settle(project, ts) {
    const settings = this.kanban.settingsFor(project.id);
    if (!roundsOf(settings)) return this.stop(project.id);
    const round = this.open(project.id);
    if (!round) {
      const landed = this.landed(project.id);
      if (!landed.length) return;
      if (this.halfBuilt(project.id, landed) && this.kanban.awake.since(landed[0].row.completed_at) < HALF_BUILT_MS) return;
      const number = (this.last(project.id)?.number ?? 0) + 1;
      // One pull request for as long as it is open: the runner finds it by the branch.
      const before = this.last(project.id);
      const { pull = null, pushed_sha: pushed = null } = before && before.state !== 'merged' ? before : {};
      const { lastInsertRowid } = this.q("INSERT INTO rounds (project_id, number, state, pull, pushed_sha, upto, created_at, updated_at) VALUES (?, ?, 'preparing', ?, ?, ?, ?, ?)").run(project.id, number, pull, pushed, ts, ts, ts);
      this.queue(Number(lastInsertRowid), project.id);
    } else if (round.state === 'changes' && !this.unfinished(round).length) {
      this.update(round.id, { state: 'preparing', waits: [], problem: null, upto: ts });
      this.queue(round.id, project.id);
    } else if (['preparing', 'merging'].includes(round.state) && !this.job(round)) {
      this.queue(round.id, project.id);
    }
  }

  job(round) {
    return this.q("SELECT * FROM runner_jobs WHERE id = ? AND status IN ('queued', 'running')").get(round.job_id ?? 0) ?? null;
  }

  queue(id, projectId) {
    this.cancel(projectId);
    const settings = this.kanban.settingsFor(projectId);
    // Every check that is ever required: there is no single change to go by.
    const checks = settings.checks.filter((c) => c.required || c.required_when_paths?.length).map(({ name, command }) => ({ name, command }));
    this.update(id, { job_id: this.kanban.jobs.insert(projectId, null, 'round', { checks }) });
  }

  cancel(projectId) {
    this.q("UPDATE runner_jobs SET status = 'cancelled', finished_at = ? WHERE project_id = ? AND kind = 'round' AND status IN ('queued', 'running')").run(now(), projectId);
  }

  // Switched off, or the project has no branch of its own for the lead any more. In a tx.
  stop(projectId) {
    const round = this.open(projectId);
    if (!round) return;
    this.cancel(projectId);
    for (const turn of this.turns(projectId, round.id).filter((t) => t.status === 'running')) this.kanban.lead.end(turn, 'released', 'Rounds no longer go to the main branch by themselves');
    this.update(round.id, { state: 'dropped' });
  }

  // ------------------------------------------------------------- the runner's side

  // What the runner needs for the round's job. action: check (merge main in, run the checks, open or update the pull request), merge, or
  // note (put why it didn't pass on the pull request).
  payload(projectId, jobId) {
    const round = this.q('SELECT * FROM rounds WHERE project_id = ? AND job_id = ?').get(projectId, jobId);
    if (!round) return null;
    const rounds = roundsOf(this.kanban.settingsFor(projectId));
    if (!rounds) return null;
    const project = this.q('SELECT key FROM projects WHERE id = ?').get(projectId);
    const pull = read(round.pull, null);
    // It takes in what has landed by now, and not only what had when it was queued.
    if (round.state === 'preparing') this.update(round.id, { upto: now() });
    return {
      id: round.id,
      number: round.number,
      action: { preparing: 'check', merging: 'merge' }[round.state] ?? 'note',
      lead: rounds.lead,
      main: rounds.main,
      branch: roundBranch(project.key),
      head: round.head_sha,
      ...(round.pushed_sha && { pushed: round.pushed_sha }),
      ...(pull && { pull }),
      private: this.others(projectId),
      ...this.text(projectId, round),
    };
  }

  // The other projects of the same person, whose names stay off the git host: {keys, names (their names and folders)}.
  others(projectId) {
    const keys = this.kanban.settingsFor(projectId).user_projects;
    const names = keys.flatMap((key) => {
      const other = this.q('SELECT name, settings FROM projects WHERE key = ?').get(key);
      const folder = other && read(other.settings, {}).repo_path?.split(/[/\\]/).filter(Boolean).at(-1);
      return [other?.name, folder].filter((n) => n && n.length > 1);
    });
    return { keys, names };
  }

  // The text of the round's pull request, in parts that roundBody (pull-request.js) puts together: {title, intro, tasks: [{task, text}],
  // review}. While the round is being checked, tasks are all that landed since the last one, each with its sha: the runner leaves out those
  // that the main branch has already.
  text(projectId, round) {
    const others = this.others(projectId);
    const safe = (value) => withoutPrivate(value, [...others.keys, ...others.names]);
    const landed = round.state === 'preparing' ? this.landed(projectId) : read(round.tasks, []).map((key) => ({ row: this.kanban.taskRow(key) }));
    const last = read(round.reviews, []).at(-1);
    const said = last && [quiet(last.reason), ...(last.tasks ?? []).map((t) => `- **${t.task}**: ${quiet(t.reason)}`)].join('\n');
    return {
      title: `Lead round ${round.number}`,
      intro: `Finished work of the lead's branch, round ${round.number}. It is merged once it passes a final review by an agent that built none of it, and the checks pass.`,
      tasks: landed.map(({ row, sha }) => ({
        task: keyOf(row),
        ...(sha && { sha }),
        text: safe(`- **${keyOf(row)}: ${quiet(line(row.title, 200))}**\n  ${quiet(line(read(row.handoff, {}).summary, 700))}`.trimEnd()),
      })),
      ...(last && { review: safe(`### ${round.state === 'preparing' ? 'Earlier review' : 'Final review'}: ${last.verdict === 'pass' ? 'passed' : 'changes needed'}\n\n${said}`) }),
    };
  }

  // Whether a job of the round that passed had nothing to run checks on: a note on the pull request, a round with nothing to merge, or one
  // that was on the main branch already. Anything else passes only with its checks.
  runsNothing(job, seen) {
    const state = this.q('SELECT state FROM rounds WHERE project_id = ? AND job_id = ?').get(job.project_id, job.id)?.state;
    if (state === 'preparing') return Boolean(seen?.nothing);
    return state !== 'merging' || Boolean(seen?.already_merged);
  }

  // What the runner found: {status, round: {head, base, tasks, pull, pushed, nothing, already_merged, merged_sha, left_out}} and the usual checks, conflicts and
  // message. In a tx. retry: trouble that says nothing about the work.
  finished(job, status, result) {
    const round = this.q('SELECT * FROM rounds WHERE project_id = ? AND job_id = ?').get(job.project_id, job.id);
    if (!round || DONE.includes(round.state)) return;
    const seen = result.round ?? {};
    const project = this.q('SELECT * FROM projects WHERE id = ?').get(job.project_id);
    const fields = { problem: null, ...(seen.pull && { pull: seen.pull }), ...(seen.main && { main: seen.main }), ...(seen.pushed && { pushed_sha: seen.pushed }) };
    if (seen.left_out) this.kanban.log(project.id, null, null, 'runner', 'round_history_left_out', { round: round.number, found: seen.left_out });
    if (status === 'retry') {
      // Something of the runner's own came in between, such as a main branch that moved meanwhile: it is tried again soon, and nobody has to do anything.
      if (result.busy) return;
      const problem = result.message && { message: result.message, ...(result.fix && { fix: result.fix }) };
      if (problem && problem.message !== read(round.problem, null)?.message) {
        this.kanban.log(project.id, null, null, 'runner', 'round_waits', { round: round.number, ...problem });
      }
      return this.update(round.id, { ...fields, problem });
    }
    if (round.state === 'changes') return this.update(round.id, fields);
    if (status === 'failed') return this.broke(project, round, result, fields);
    if (seen.nothing) return this.update(round.id, { ...fields, state: 'nothing' });
    if (round.state === 'preparing') {
      this.update(round.id, { ...fields, state: 'review', head_sha: seen.head, base_sha: seen.base, tasks: seen.tasks ?? [], checks: keptChecks(result.checks) });
      this.kanban.log(project.id, null, null, 'runner', 'round_ready', { round: round.number, tasks: seen.tasks, ...failedFirstOf(result.checks), ...(seen.pull && { number: seen.pull.number, url: seen.pull.url }) });
    } else if (round.state === 'merging') {
      // What failed first while it was checked before the review stays beside what did now.
      const before = read(round.checks, []);
      const ran = keptChecks(result.checks);
      const kept = [...ran.map((c) => (!c.failed_first && before.find((b) => b.failed_first && b.name === c.name)) || c), ...before.filter((b) => !ran.some((c) => c.name === b.name))];
      this.update(round.id, { ...fields, state: 'merged', merged_sha: seen.merged_sha, checks: kept });
      this.kanban.log(project.id, null, null, 'runner', 'round_merged', { round: round.number, sha: seen.merged_sha, ...failedFirstOf(result.checks), ...(seen.pull && { number: seen.pull.number, url: seen.pull.url }) });
    }
  }

  // The checks fail on the round, or it doesn't merge: that is new work. In a tx.
  broke(project, round, result, fields) {
    // One that passed when run again didn't keep the round back, but its output is there to read.
    const failed = result.checks.filter((c) => !c.passed && !c.rerun?.passed);
    const what = result.conflicts?.length ? `conflicts with the main branch in ${result.conflicts.join(', ')}` : failed.length ? `${failed.map((c) => c.name).join(', ')} fail${failed.length === 1 ? 's' : ''}` : (result.message ?? 'it could not be checked');
    const tails = result.checks.filter((c) => !c.passed).map((c) => `${failedLine(c, 'the round')}\n\`\`\`\n${String(c.output_tail).slice(-2000).replaceAll('```', "'''")}\n\`\`\``);
    const main = fields.main ?? round.main ?? 'the main branch';
    const fix = this.newTask(project, {
      title: `Fix what keeps round ${round.number} from ${main}: ${line(what, 120)}`,
      description: [
        `Round ${round.number} can't go to ${main}: ${what}.`,
        result.conflicts?.length ? `Merge \`${main}\` into your branch (\`git merge ${main}\`, or, where the repo has a git host, \`git fetch origin\` and \`git merge origin/${main}\`), resolve the conflicts, run the checks and submit.` : 'The work that is merged already stays. Put the fix on top of it.',
        ...tails,
      ].join('\n\n'),
      criteria: result.conflicts?.length ? [`The branch contains ${main} and the checks pass`] : failed.map((c) => `${c.name} passes`),
    });
    this.sendBack(project, round, { by: 'runner', reason: `${what}.`, tasks: [], fixes: [fix] }, fields);
  }

  newTask(project, { title, description, criteria }, by = 'runner') {
    return this.kanban.insertTask({ project: project.key, title, type: 'bug', priority: 'high', status: 'todo', description, criteria: criteria.length ? criteria : [title] }, by, undefined, { role: 'director' });
  }

  // In a tx. tasks: [{task, reason, row}] that are done and go back; fixes: ids of new ones.
  sendBack(project, round, { by, reason, tasks, fixes }, fields = {}) {
    for (const t of tasks) {
      if (t.row.status !== 'done') continue;
      const { changes } = this.kanban.sendBack(t.row, { actor: by, heading: `Sent back by the review of round ${round.number}`, feedback: t.reason });
      this.kanban.log(project.id, t.row.id, t.task, by, 'round_sent_back', { round: round.number, changes });
    }
    const reviews = [...read(round.reviews, []), { by, at: now(), head: round.head_sha, verdict: 'changes', reason, tasks: tasks.map(({ task, reason: why }) => ({ task, reason: why })) }];
    this.update(round.id, { ...fields, state: 'changes', reviews, waits: [...tasks.map((t) => t.row.id), ...fixes] });
    this.kanban.log(project.id, null, null, by, 'round_changes', { round: round.number, reason });
    // The reasons go on the pull request too.
    if (read(fields.pull ?? round.pull, null)) this.queue(round.id, project.id);
  }

  // As which commit each round goes to the main branch, the newest first: [{number, state, tasks, head, commit}]. Once commit is there, the work in
  // head is too. It can be one commit with the files of head and none of its history (publishable in scripts/runner.js), or a git host can squash it.
  // Then nothing on the main branch has the commits of that work in it, and only this says that it is there. One that isn't merged is among them: the board
  // can be the last to hear of a merge, and a person can merge the pull request of a round that was switched off.
  commits(projectId) {
    return this.q(
      `SELECT number, state, tasks, head_sha AS head, COALESCE(merged_sha, pushed_sha) AS "commit" FROM rounds
       WHERE project_id = ? AND head_sha IS NOT NULL AND COALESCE(merged_sha, pushed_sha) <> head_sha ORDER BY id DESC LIMIT ?`,
    )
      .all(projectId, MAX_COMMITS)
      .map((r) => ({ ...r, tasks: read(r.tasks, []) }));
  }

  // The same for git, as [{head, commit}]: what contains commit has the work in the history of head. Also the commit that was pushed, where a merge is
  // known: a person can have merged it and gone on from there before the runner looked, and then merged_sha is a later one.
  stands(projectId) {
    const pushed = this.q('SELECT head_sha AS head, pushed_sha AS "commit" FROM rounds WHERE project_id = ? AND merged_sha IS NOT NULL AND pushed_sha NOT IN (head_sha, merged_sha) ORDER BY id DESC LIMIT ?').all(projectId, MAX_COMMITS);
    return [...this.commits(projectId).map(({ head, commit }) => ({ head, commit })), ...pushed];
  }

  list(projectKey) {
    return { rounds: this.commits(this.kanban.projectRow(projectKey).id) };
  }

  // ------------------------------------------------------------- the review

  turns(projectId, roundId) {
    return this.q("SELECT * FROM lead_turns WHERE project_id = ? AND kind = 'review_round' ORDER BY id")
      .all(projectId)
      .filter((t) => JSON.parse(t.about).round === roundId);
  }

  // Everybody who ever submitted one of the round's tasks.
  builders(round) {
    return read(round.tasks, []).flatMap((key) => {
      const row = this.kanban.taskRow(key);
      const submitted = this.kanban.reviewsFor(row.id).filter((r) => r.event === 'submitted').map((r) => r.by);
      return [...submitted, read(row.handoff, {}).submitted_by].filter(Boolean);
    });
  }

  // Whether this participant may review the round: it reviews, and built none of it.
  independent(participant, built) {
    return participant.roles.some((r) => r === 'final' || r === 'review') && !built.some((b) => this.kanban.oneAgent(b, participant.agent));
  }

  // Why nobody can review the round that waits for it, or null.
  unreviewable(projectId, round) {
    const participants = JSON.parse(this.kanban.loopRow(projectId)?.participants ?? '[]');
    const built = this.builders(round);
    if (participants.some((p) => this.independent(p, built))) return null;
    return {
      message: 'Every agent that could review it built a part of it, and it takes one that built none',
      fix: 'Start the lead again (npm run lead): it brings an agent for this review. Or add one with the role "final" to its team, in the Lead view.',
    };
  }

  // The step for the agent that asks, or null: the round that waits for a review, if it may do it.
  reviewFor(project, { name, roles }) {
    const round = this.open(project.id);
    if (round?.state !== 'review' || !this.independent({ agent: name, roles }, this.builders(round))) return null;
    const turns = this.turns(project.id, round.id).filter((t) => JSON.parse(t.about).head === round.head_sha);
    if (turns.some((t) => t.status === 'running')) return null;
    const failed = turns.filter((t) => t.status === 'failed');
    if (failed.length >= MAX_FAILED && this.kanban.awake.since(failed.at(-1).ended_at) < AGAIN_MS) return null;
    return { kind: 'review_round', about: { round: round.id, number: round.number, head: round.head_sha, base: round.base_sha } };
  }

  material(row, about) {
    const round = this.q('SELECT * FROM rounds WHERE id = ?').get(about.round);
    return {
      round: round.number,
      tasks: read(round.tasks, []).map((key) => {
        const task = this.kanban.taskRow(key);
        const handoff = read(task.handoff, {});
        return { task: key, title: task.title, built_by: handoff.submitted_by, summary: line(handoff.summary, 1200), criteria: read(task.criteria, []).map((c) => line(c.text, 200)), ...(handoff.untested && { untested: line(handoff.untested, 400) }) };
      }),
      checks: read(round.checks, []),
      earlier_reviews: read(round.reviews, []).slice(-3),
    };
  }

  // The answer of a review_round turn. In a tx.
  reviewed(turn, about, answer, problems) {
    const round = this.q('SELECT * FROM rounds WHERE id = ?').get(about.round);
    // It moved on: switched off, or somebody merged it.
    if (round.state !== 'review' || round.head_sha !== about.head) return { stale: true };
    const verdict = String(answer.verdict ?? '').trim().toLowerCase();
    if (!['pass', 'changes'].includes(verdict)) problems.push('verdict must be pass or changes');
    let reason = '';
    try {
      reason = text(answer.reason, 'reason', { max: 2000, required: true });
    } catch (err) {
      problems.push(err.message);
    }
    const named = read(round.tasks, []);
    const tasks = [];
    const fixes = [];
    if (verdict === 'changes') {
      for (const [i, t] of (Array.isArray(answer.tasks) ? answer.tasks : []).entries()) {
        const key = named.find((k) => same(k, String(t?.task ?? '').trim()));
        const why = line(t?.reason, 1000);
        if (!key) problems.push(`tasks[${i}].task must be one of ${named.join(', ')}`);
        else if (!why) problems.push(`tasks[${i}].reason: say what is wrong`);
        else tasks.push({ task: key, reason: why, row: this.kanban.taskRow(key) });
      }
      for (const [i, f] of (Array.isArray(answer.fixes) ? answer.fixes : []).entries()) {
        const title = line(f?.title, 200);
        const description = String(f?.description ?? '').slice(0, 4000);
        const criteria = (Array.isArray(f?.criteria) ? f.criteria : []).map((c) => line(c, 300)).filter(Boolean).slice(0, 10);
        if (!title || !description || !criteria.length) problems.push(`fixes[${i}] needs a title, a description and criteria`);
        else fixes.push({ title, description, criteria });
      }
      if (!tasks.length && !fixes.length && !problems.length) problems.push('With changes, name the tasks concerned under tasks, or new work under fixes');
    }
    if (problems.length) return {};
    const project = this.q('SELECT * FROM projects WHERE id = ?').get(round.project_id);
    if (verdict === 'pass') {
      const reviews = [...read(round.reviews, []), { by: turn.agent, at: now(), head: round.head_sha, verdict: 'pass', reason }];
      this.update(round.id, { state: 'merging', reviews });
      this.kanban.log(project.id, null, null, turn.agent, 'round_passed', { round: round.number, reason });
      this.queue(round.id, project.id);
      return { verdict };
    }
    this.sendBack(project, round, { by: turn.agent, reason, tasks, fixes: fixes.map((f) => this.newTask(project, f, turn.agent)) });
    return { verdict, events: tasks.map((t) => ['task.moved', t.task]) };
  }

  // ------------------------------------------------------------- what people and agents see

  format(projectId) {
    const settings = this.kanban.settingsFor(projectId);
    const to = roundsOf(settings);
    const row = this.last(projectId);
    const review = row && read(row.reviews, []).at(-1);
    const problem = row && !DONE.includes(row.state) ? (read(row.problem, null) ?? (row.state === 'review' ? this.unreviewable(projectId, row) : null)) : null;
    return {
      on: Boolean(to),
      ...(to && { from: to.lead, to: to.main ?? row?.main ?? null }),
      ...(row && {
        latest: {
          ...failedFirstOf(read(row.checks, [])),
          number: row.number,
          state: row.state,
          tasks: read(row.tasks, []),
          ...(read(row.pull, null) && { pull_request: read(row.pull, null) }),
          ...(review && { review: { by: review.by, verdict: review.verdict, reason: review.reason } }),
          ...(problem && { problem: problem.message, ...(problem.fix && { fix: problem.fix }) }),
        },
      }),
    };
  }

  // A sentence about the round that is under way, or ''.
  say(projectId) {
    const round = this.open(projectId);
    if (!round) return '';
    const problem = read(round.problem, null) ?? (round.state === 'review' ? this.unreviewable(projectId, round) : null);
    if (problem) return ` Round ${round.number} waits: ${problem.message}${problem.fix ? `. ${problem.fix}` : ''}`;
    const what = { preparing: 'is being checked by the runner', review: 'waits for its final review', changes: "didn't pass, and waits for the fixes", merging: 'passed, and is being merged' }[round.state];
    return ` Round ${round.number} ${what}.`;
  }
}

export const ROUND_TURNS = {
  review_round: {
    role: 'review',
    doing: () => 'reviewing the round',
    needs: () => 'run',
    folder: () => ['versions'],
    versions: ({ base, head }) => [{ folder: 'before', commit: base }, { folder: 'after', commit: head }],
    question: ({ number }) => `May round ${number} go to the main branch, as a whole?`,
    guidance: () =>
      'You are the last check before this goes to the main branch. Every task in it was reviewed by itself, so look at what only shows when they are together. ' +
      'The folder before/ is the main branch, after/ is what it would become; compare them (diff -ru before after, without .git). ' +
      'Answer three questions, by trying and not only by reading: do the parts work together? Does it fit the brief (what is off limits included)? ' +
      'Can a board or an installation that is in use be upgraded to it (start the version before with some data, then the one after on the same data)? ' +
      'The checks have passed already. One with failed_first did so only when it was run again on the same files, and first_output is what it printed when it failed: that can be chance, or two things that race, so look into it. ' +
      'pass: it goes to the main branch. changes: say why, and name under "tasks" those of its tasks that are wrong, each with what is wrong. They go back to To Do, and the fix goes on top of what is merged. ' +
      'What no single task did wrong goes under "fixes", as new work. Only ask for changes that are worth holding up the whole round for. You change no files.',
    format: () => ({
      verdict: 'pass or changes',
      reason: 'What you tried, and why',
      tasks: [{ task: 'Only with changes: APP-12', reason: 'What is wrong with it' }],
      fixes: [{ title: 'Only with changes, for what no task did', description: '…', criteria: ['A checkable statement of done'] }],
    }),
  },
};
