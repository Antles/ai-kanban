// Rounds of a lead (KB-149): finished work goes from the lead's branch to the main branch, as a whole, after a final review by an agent that
// built none of it (there is no other way through). The runner merges the main branch into the lead's branch, runs the checks and, with a git host, opens one pull
// request; then an agent reviews the round; then the runner merges it. What doesn't pass goes back to To Do, and the same round goes on once
// that is done. docs/design/lead.md, section 8.
//
// A round: preparing (the runner checks it) → review → merging → merged. From preparing, review or merging it can go to changes, and from
// there to preparing again. nothing: there turned out to be nothing to merge. dropped: switched off.
import { line } from './findings.js';
import { namedIn, OTHER_FOLDER, OTHER_PROJECT, withoutPrivate } from './private.js';
import { cleaned, forHost, quiet } from './pull-request.js';
import { asProof, failedLine } from './runner-jobs.js';
import { now, prose, same, text } from './validate.js';

const DONE = ['merged', 'nothing', 'dropped'];
// A bet of which only a part has landed holds the round back, but not for longer than this.
const HALF_BUILT_MS = 24 * 60 * 60_000;
const MAX_FAILED = 2;
// A later round has the work of those before it in its head, so the newest ones say it all.
const MAX_COMMITS = 50;
const AGAIN_MS = 60 * 60_000;
const UNFINISHED = ['todo', 'in_progress', 'review'];
// External id of the task that takes out what the look-through before a push found. What it is about isn't for the public: nothing there says where to look.
const LOOK_THROUGH = 'lead:look-through:';
// The same for tasks and reviews from before KB-222, which only their words tell.
const WOULD_PUBLISH = 'it would publish what must not be';
const aboutPrivate = (row) => String(row.external_id ?? '').startsWith(LOOK_THROUGH) || (row.title.startsWith('Fix what keeps round') && row.title.includes(WOULD_PUBLISH));

const read = (value, fallback) => (value ? JSON.parse(value) : fallback);
const keyOf = (row) => `${row.project_key}-${row.number}`;
// What a round keeps of the checks that ran on it. One that failed first keeps what it printed then, for the final review.
const keptChecks = (results) => results.map((c) => ({ ...asProof(c), ...(asProof(c).failed_first && { first_output: String(c.output_tail).slice(-2000) }) }));
// {failed_first: names} of those that passed only when run again, or {}. checks: as the runner reported them, or as a round keeps them.
function failedFirstOf(checks) {
  const names = checks.filter((c) => c.failed_first || (!c.passed && c.rerun?.passed)).map((c) => c.name);
  return names.length ? { failed_first: names } : {};
}
// What a task asks of whoever does it where the runner can't tell who brought in what it fixes. among: the tasks that may have.
const NAMES_CAUSE = 'caused_by names the finished task that brought this in, or says older';
function askCause(among = []) {
  const list = among.length ? `. The round has ${among.slice(0, 20).join(', ')}${among.length > 20 ? ` and ${among.length - 20} more` : ''}` : '';
  return `The runner can't tell which task brought this in${list}. Once you know, say it in \`caused_by\` with \`update_task\`: the task, or \`older\` if no finished task did.`;
}
const branchName = (name) => String(name ?? '').replace(/^origin\//, '');

// Whether finished rounds of this project go to a main branch: {lead, main}, or null. Never without a main_branch: npm run lead sets it, once it
// has told the person where they go. What merge_rounds says by itself, being on by default, starts nothing that nobody has heard of (KB-210).
export function roundsOf(settings) {
  const lead = branchName(settings.base_branch);
  const main = branchName(settings.main_branch);
  if (!settings.merge_rounds || !settings.merge_queue || !lead || !main || lead === main) return null;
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
  // runner and identity: of the machine that asks.
  payload(projectId, jobId, { runner = null, identity = null } = {}) {
    const round = this.q('SELECT * FROM rounds WHERE project_id = ? AND job_id = ?').get(projectId, jobId);
    if (!round) return null;
    const rounds = roundsOf(this.kanban.settingsFor(projectId));
    if (!rounds) return null;
    const project = this.q('SELECT key FROM projects WHERE id = ?').get(projectId);
    const pull = read(round.pull, null);
    // It takes in what has landed by now, and not only what had when it was queued.
    if (round.state === 'preparing') this.update(round.id, { upto: now() });
    const { tasks, ...said } = this.text(projectId, round);
    const elsewhere = round.state === 'preparing' ? this.elsewhere(projectId, runner, identity) : new Set();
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
      ...this.history(projectId),
      loose: read(round.loose, []),
      found: read(round.found, []),
      ...said,
      tasks: tasks.map((t) => (elsewhere.has(t.sha) ? { ...t, elsewhere: true } : t)),
    };
  }

  // What another machine than this one landed on the lead's branch: the commits. Each machine has a branch of its own by that name, so this one may
  // not have them, and a round without them would be over before that work is on the main branch. What this machine landed itself and has no more,
  // somebody took out on purpose. By the runner's name and by the machine, as far as both said which it is: runners on two machines can have the same name.
  elsewhere(projectId, runner, identity) {
    const landed = this.q(
      `SELECT json_extract(result, '$.merged_sha') AS sha, json_extract(result, '$.machine') AS name, json_extract(result, '$.identity.machine') AS machine
       FROM runner_jobs WHERE project_id = ? AND kind = 'merge' AND json_extract(result, '$.merged_sha') IS NOT NULL`,
    ).all(projectId);
    return new Set(landed.filter((l) => l.name !== runner || (l.machine && identity && l.machine !== identity.machine)).map((l) => l.sha));
  }

  // The other projects of the same team, whose names stay off the git host: {keys, names (their names, also those that they had before, and folders), ordinary
  // (words that were agreed to mean none of them here), own (what this project is called)}. The team is what its people can see. Those that the setting
  // user_projects doesn't name are left out where they can't be told from this project itself.
  others(projectId) {
    const { user_projects: listed, ordinary_words: ordinary } = this.kanban.settingsFor(projectId);
    const described = (row) => {
      const repo = read(row.settings, {}).repo_path;
      const folder = repo?.split(/[/\\]/).filter(Boolean).at(-1);
      return { id: row.id, key: row.key, repo, names: [row.name, folder].filter((n) => n && n.length > 1) };
    };
    const before = this.formerNames(projectId);
    const own = described(this.q('SELECT id, key, name, settings FROM projects WHERE id = ?').get(projectId));
    const mine = [own.key, ...own.names];
    const others = this.q('SELECT id, key, name, settings FROM projects WHERE id <> ? AND team_id IS (SELECT team_id FROM projects WHERE id = ?)')
      .all(projectId, projectId)
      .map(described)
      .flatMap((other) => {
        if (listed.includes(other.key)) return [other];
        // A second project on the same folder is about the same code.
        if (own.repo && other.repo === own.repo) return [];
        return [{ ...other, key: namedIn(other.key, mine) ? null : other.key, names: other.names.filter((n) => !namedIn(n, mine)) }];
      });
    // A name that this project had itself is no news in it.
    const old = others.flatMap((o) => before.get(o.id) ?? []).filter((n) => n.length > 1 && !namedIn(n, [...mine, ...(before.get(projectId) ?? [])]));
    return { keys: others.flatMap((o) => o.key ?? []), names: [...new Set([...others.flatMap((o) => o.names), ...old])], ordinary, own: mine };
  }

  // The names that the projects of this one's team had before, as the record of what happened has them: Map of project id → names.
  formerNames(projectId) {
    const names = new Map();
    const rows = this.q(
      `SELECT DISTINCT p.id, json_extract(a.detail, '$.name') AS name FROM projects p JOIN activity a ON a.project_id = p.id
       WHERE p.team_id IS (SELECT team_id FROM projects WHERE id = ?) AND a.action IN ('project_created', 'project_updated') AND json_extract(a.detail, '$.name') <> p.name`,
    ).all(projectId);
    for (const { id, name } of rows) names.set(id, [...(names.get(id) ?? []), name]);
    return names;
  }

  // Whether the last look before a push found the name of a folder that only the runner's machine knows (OTHER_FOLDER).
  foundFolder(projectId) {
    return read(this.open(projectId)?.found, []).some((f) => f.startsWith(OTHER_FOLDER));
  }

  // What the runner needs to know of earlier rounds. held: heads whose history didn't go to the git host. done: heads of rounds that are
  // over. landed: what accepted work ever landed as, also work that was sent back since.
  history(projectId) {
    const heads = (where) => this.q(`SELECT head_sha AS sha FROM rounds WHERE project_id = ? AND head_sha IS NOT NULL AND ${where} ORDER BY id DESC LIMIT ?`).all(projectId, MAX_COMMITS).map((r) => r.sha);
    return {
      held: heads('pushed_sha <> head_sha'),
      done: heads("state IN ('merged', 'nothing')"),
      landed: this.q("SELECT DISTINCT json_extract(detail, '$.sha') AS sha FROM activity WHERE project_id = ? AND action = 'merged'").all(projectId).flatMap((r) => r.sha ?? []),
    };
  }

  // The text of the round's pull request, in parts that roundBody (pull-request.js) puts together: {title, intro, tasks: [{task, text}],
  // review}. While the round is being checked, tasks are all that landed since the last one, each with its sha: the runner leaves out those
  // that the main branch has already, and takes out what only it knows of, such as its home folder (roundText in scripts/runner.js).
  text(projectId, round) {
    const others = this.others(projectId);
    const short = (value, max) => quiet(line(cleaned(value, others), max));
    const landed = round.state === 'preparing' ? this.landed(projectId) : read(round.tasks, []).map((key) => ({ row: this.kanban.taskRow(key) }));
    const last = read(round.reviews, []).at(-1);
    // The review says it of each task (sendBack), since a task can be deleted. One from before KB-222 doesn't, and without the task nobody can tell any more.
    const hidden = ({ task, look_through: said }) => {
      if (said !== undefined) return said;
      const row = this.q('SELECT title, external_id FROM tasks WHERE project_id = ? AND number = ?').get(projectId, Number(task.split('-').at(-1)));
      return !row || aboutPrivate(row);
    };
    const why = (t) => (hidden(t) ? 'it is not done yet' : forHost(t.reason, others));
    const reason = last && (last.look_through || last.reason.startsWith(WOULD_PUBLISH) ? 'Something in it has to change before it can go on.' : forHost(last.reason, others));
    const said = last && [reason, ...(last.tasks ?? []).map((t) => `- **${t.task}**: ${why(t)}`)].join('\n');
    return {
      title: `Lead round ${round.number}`,
      intro: `Finished work of the lead's branch, round ${round.number}. It is merged once it passes a final review by an agent that built none of it, and the checks pass.`,
      tasks: landed.map(({ row, sha }) => ({
        task: keyOf(row),
        ...(sha && { sha }),
        text: aboutPrivate(row)
          ? `- **${keyOf(row)}: Get the round ready for the main branch**`
          : `- **${keyOf(row)}: ${short(row.title, 200)}**\n  ${short(read(row.handoff, {}).summary, 700)}`.trimEnd(),
      })),
      ...(last && { review: `### ${round.state === 'preparing' ? 'Earlier review' : 'Final review'}: ${last.verdict === 'pass' ? 'passed' : 'changes needed'}\n\n${said}` }),
    };
  }

  // Whether a job of the round that passed had nothing to run checks on: a note on the pull request, a round with nothing to merge, or one
  // that was on the main branch already. Anything else passes only with its checks.
  runsNothing(job, seen) {
    const state = this.q('SELECT state FROM rounds WHERE project_id = ? AND job_id = ?').get(job.project_id, job.id)?.state;
    if (state === 'preparing') return Boolean(seen?.nothing);
    return state !== 'merging' || Boolean(seen?.already_merged);
  }

  // What the runner found: {status, round: {head, base, tasks, pull, pushed, nothing, already_merged, merged_sha, left_out, found}} and the usual checks,
  // conflicts and message. In a tx. found: what the look-through before the push found in the files. The next check gets it, to see whether anything of it
  // is gone. retry: trouble that says nothing about the work.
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
      this.update(round.id, { ...fields, state: 'review', head_sha: seen.head, base_sha: seen.base, tasks: seen.tasks ?? [], loose: seen.loose ?? [], found: null, checks: keptChecks(result.checks) });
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

  // Who brought in what keeps the round back, as far as that can be told without reading the code: a task's key, older, or null. A conflict comes
  // from what others put on the main branch meanwhile, and what fails there by itself isn't from this round. Where the main branch passes and the
  // round has one task and nothing else, it was that one. seen.tasks is only there from a runner that has tried the main branch by itself.
  causeOf(result, failed) {
    const { tasks = [], loose = [] } = result.round ?? {};
    if (result.conflicts?.length || (failed.length && failed.every((c) => c.fails_on_base))) return 'older';
    const sure = failed.length && !failed.some((c) => c.fails_on_base || c.base_failed_first);
    return sure && tasks.length === 1 && !loose.length ? tasks[0] : null;
  }

  // The checks fail on the round, it doesn't merge, or it holds what must not be published: that is new work. In a tx.
  broke(project, round, result, fields) {
    if (result.round?.found?.length) return this.wouldPublish(project, round, result.round.found, fields);
    // One that passed when run again didn't keep the round back, but its output is there to read.
    const failed = result.checks.filter((c) => !c.passed && !c.rerun?.passed);
    const what = result.conflicts?.length ? `conflicts with the main branch in ${result.conflicts.join(', ')}` : failed.length ? `${failed.map((c) => c.name).join(', ')} fail${failed.length === 1 ? 's' : ''}` : (result.message ?? 'it could not be checked');
    const tails = result.checks.filter((c) => !c.passed).map((c) => `${failedLine(c, 'the round')}\n\`\`\`\n${String(c.output_tail).slice(-2000).replaceAll('```', "'''")}\n\`\`\``);
    const main = fields.main ?? round.main ?? 'the main branch';
    const cause = this.causeOf(result, failed);
    const fix = this.newTask(project, {
      title: `Fix what keeps round ${round.number} from ${main}: ${line(what, 120)}`,
      description: [
        `Round ${round.number} can't go to ${main}: ${what}.`,
        result.conflicts?.length ? `Merge \`${main}\` into your branch (\`git merge ${main}\`, or, where the repo has a git host, \`git fetch origin\` and \`git merge origin/${main}\`), resolve the conflicts, run the checks and submit.` : 'The work that is merged already stays. Put the fix on top of it.',
        ...(cause ? [] : [askCause(result.round?.tasks)]),
        ...tails,
      ].join('\n\n'),
      criteria: [...(result.conflicts?.length ? [`The branch contains ${main} and the checks pass`] : failed.map((c) => `${c.name} passes`)), ...(cause ? [] : [NAMES_CAUSE])],
      caused_by: cause,
    });
    this.sendBack(project, round, { by: 'runner', reason: `${what}.`, tasks: [], fixes: [fix] }, fields);
  }

  // The look-through before the push found something in the files: ["what in where"]. The places are only in the description. The title gets into
  // the message of the commit that merges the task, and with that it can get to the git host. In a tx.
  wouldPublish(project, round, found, fields) {
    const main = fields.main ?? round.main ?? 'the main branch';
    const words = found.some((f) => f.startsWith(OTHER_PROJECT));
    const only = found.every((f) => f.startsWith(OTHER_PROJECT));
    const shown = found.slice(0, 100);
    const fix = this.newTask(project, {
      title: `Fix what keeps round ${round.number} from ${main}: see what the look-through before the push found`,
      description: [
        `Round ${round.number} can't go to ${main}: ${WOULD_PUBLISH}. The runner found this in the files:`,
        [...shown.map((f) => `- ${f}`), ...(found.length > shown.length ? [`- and ${found.length - shown.length} more`] : [])].join('\n'),
        ...(only ? [] : ['Take it out of the files. That is the only way for a key, a token, a path in the home folder and a file that is too large to look through. A key that was in there is known to others: say so, so that it gets replaced.']),
        ...(words
          ? [
              'For the name of another project (its name, also one that it had before, its key or the folder of its repo, see list_projects) there are two ways:\n\n' +
                '- The text means that project: take the name out.\n' +
                '- It is only a word there, such as `const calendar` where another project is called Calendar: leave it, and hand the word in with your work, `ordinary_words: ["calendar"]` in submit_for_review. Pass `no_code: true` if you changed no file. Name it without what it is joined to (`weather app` for `WeatherAppView`). `sha-256` covers only that number, and `sha` any. Another agent has to agree in its review. After that, rounds of this project leave the word alone.',
            ]
          : []),
        "Don't write in a commit message or in your summary what it was: both can become public. The work that is merged already stays, so put the fix on top of it. If this is finished and nothing of the list is gone, the round waits, and the task isn't made again.",
        askCause(),
      ].join('\n\n'),
      criteria: [words ? 'What the list names is out of the files, or handed in as ordinary_words where it is only a word' : 'What the list names is out of the files', NAMES_CAUSE],
      external_id: `${LOOK_THROUGH}${round.id}.${read(round.reviews, []).length + 1}`,
    });
    const reason = `${WOULD_PUBLISH}: ${found.slice(0, 8).join('; ')}${found.length > 8 ? ` and ${found.length - 8} more` : ''}.`;
    this.sendBack(project, round, { by: 'runner', reason, tasks: [], fixes: [fix], lookThrough: true }, { ...fields, found });
  }

  newTask(project, { title, description, criteria, caused_by, external_id: externalId }, by = 'runner') {
    return this.kanban.insertTask(
      { project: project.key, title, type: 'bug', priority: 'high', status: 'todo', description, criteria: criteria.length ? criteria : [title], caused_by, ...(externalId && { external_id: externalId }) },
      by,
      undefined,
      { role: 'director' },
    );
  }

  // In a tx. tasks: [{task, reason, row}] that are done and go back; fixes: ids of new ones. lookThrough: the reason isn't for the public. The review
  // keeps the same of each task, as look_through.
  sendBack(project, round, { by, reason, tasks, fixes, lookThrough = false }, fields = {}) {
    for (const t of tasks) {
      if (t.row.status !== 'done') continue;
      const { changes } = this.kanban.sendBack(t.row, { actor: by, heading: `Sent back by the review of round ${round.number}`, feedback: t.reason });
      this.kanban.log(project.id, t.row.id, t.task, by, 'round_sent_back', { round: round.number, changes });
    }
    const reviews = [...read(round.reviews, []), { by, at: now(), head: round.head_sha, verdict: 'changes', reason, tasks: tasks.map(({ task, reason: why, row }) => ({ task, reason: why, look_through: aboutPrivate(row) })), ...(lookThrough && { look_through: true }) }];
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
      ...(read(round.loose, []).length && { commits_without_a_task: read(round.loose, []) }),
      ...(round.pushed_sha && round.pushed_sha !== round.head_sha && { history_stays_here: true }),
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
      reason = text(prose(answer.reason, 'reason', 2000), 'reason', { max: 2000, required: true });
    } catch (err) {
      problems.push(err.message);
    }
    const named = read(round.tasks, []);
    const project = this.q('SELECT * FROM projects WHERE id = ?').get(round.project_id);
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
        const { cause, no } = line(f?.caused_by, 40) ? this.kanban.results.readCause(project, f.caused_by) : { no: 'the finished task that brought it in, older if none did, or unknown' };
        if (!title || !description || !criteria.length) problems.push(`fixes[${i}] needs a title, a description and criteria`);
        if (no) problems.push(`fixes[${i}].caused_by: ${no}`);
        fixes.push({ title, description, criteria, caused_by: cause });
      }
      if (!tasks.length && !fixes.length && !problems.length) problems.push('With changes, name the tasks concerned under tasks, or new work under fixes');
    }
    if (problems.length) return {};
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
      ...(to && { from: to.lead, to: to.main }),
      // They would go somewhere, but npm run lead hasn't said where yet: a lead from before that still runs, or one that was started another way.
      ...(!to && settings.merge_rounds && settings.merge_queue && !settings.main_branch && { needs_main_branch: true }),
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
      'commits_without_a_task are commits that no task brought, such as one that a person made by hand: nobody has reviewed them, and they go along. Ask for changes if one says, or looks like, it shouldn\'t go yet. ' +
      'Your reasons go on the pull request, which others may read: name nothing private in them. With history_stays_here, only the files go there and not the commits, so don\'t repeat what a commit says either. ' +
      'What no single task did wrong goes under "fixes", as new work. Say in caused_by which finished task brought it in, also one of an earlier round: commits name their task, so git log and git blame in after/ show it. ' +
      'Where two tasks don\'t fit together, that is the one that was merged last. older: no finished task did, it was there before them or came from elsewhere. unknown: you looked and can\'t tell. Only ask for changes that are worth holding up the whole round for. You change no files.',
    format: () => ({
      verdict: 'pass or changes',
      reason: 'What you tried, and why',
      tasks: [{ task: 'Only with changes: APP-12', reason: 'What is wrong with it' }],
      fixes: [{ title: 'Only with changes, for what no task did', description: '…', criteria: ['A checkable statement of done'], caused_by: 'The finished task that brought it in, like APP-12, older if none did, or unknown' }],
    }),
  },
};
