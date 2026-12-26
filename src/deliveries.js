// What is on the main branch on its way to the people who use it (KB-152). A project can name a command for that (deliver_command), which only the
// Director can write, and only on a personal board: it runs on the Director's own machine. This is the board's half: whether something is there
// that users don't have yet, what became of it, and what follows from that. The runner looks at the main branch and starts the command
// (scripts/deliver.js), after a merge of work that passed its review and never for anything else.
//
// A row in deliveries: on (the setting was switched on when the main branch was at this commit, and what was there before starts nothing) or running → done | failed | later. later: it ran into something that says nothing about the work, and is tried again.
import { ApiError, csv, now, oneOf, requireAgent, text } from './validate.js';

const MINUTE = 60_000;
// A command that nobody has heard of for this long is gone, with the machine or with whoever killed it.
const LOST_MS = 10 * MINUTE;
const AGAIN_MIN = [15, 30, 60, 180];
const MAX_SAID = 8000;
const MAX_WORKS = 1000;
const ENDS = ['done', 'failed', 'later'];

const plural = (n, one) => `${n} ${n === 1 ? one : `${one}s`}`;
const list = (value) => JSON.parse(value ?? '[]');
const sha = (value, field) => {
  const it = text(value, field, { max: 64, required: true });
  if (!/^[0-9a-f]{40,64}$/.test(it)) throw new ApiError(400, `${field} must be a full commit id`);
  return it;
};
const clip = (said, max) => (said.length > max ? `…${said.slice(-max)}` : said);
// What it said last is mostly why.
const whyOf = (said) => {
  const lines = String(said ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  const at = lines.findLastIndex((l) => l.startsWith('Stopped at step'));
  return lines.at(at)?.slice(0, 300) ?? '';
};

export class Deliveries {
  constructor(kanban) {
    this.kanban = kanban;
  }

  q(sql) {
    return this.kanban.q(sql);
  }

  reason(said) {
    return whyOf(said);
  }

  last(projectId) {
    return this.q('SELECT * FROM deliveries WHERE project_id = ? ORDER BY id DESC LIMIT 1').get(projectId) ?? null;
  }

  // Whether something of this project is brought to users by itself now: {command, main}, or null.
  allowed(project) {
    const { deliver_command: command, main_branch: main } = this.kanban.settingsFor(project.id);
    if (!command || this.kanban.teams.mode() === 'team') return null;
    const loop = this.kanban.loopRow(project.id);
    return loop?.status === 'running' && this.kanban.loopConfig(loop).mode === 'lead' ? { command, main: main ?? null } : null;
  }

  // The Director wrote or took away the command. In a tx.
  switched(projectId, on) {
    // From where the main branch is now, which the runner says when it asks next.
    if (on) this.insert(projectId, { state: 'on', by: 'director' });
    // What runs already isn't stopped by that, but it is the last one.
    else this.q("DELETE FROM deliveries WHERE project_id = ? AND state IN ('on', 'later')").run(projectId);
  }

  insert(projectId, { sha: commit = null, state, by, covers = [], tries = 0 }) {
    const ts = now();
    const { lastInsertRowid } = this.q('INSERT INTO deliveries (project_id, sha, state, by, covers, tries, started_at, heard_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(projectId, commit, state, by, JSON.stringify(covers), tries, ts, ts);
    return Number(lastInsertRowid);
  }

  // The commits of accepted work that users have: what was on the main branch when this was switched on goes to them with the first delivery.
  brought(projectId) {
    return new Set(this.q("SELECT covers FROM deliveries WHERE project_id = ? AND state IN ('on', 'done')").all(projectId).flatMap((d) => list(d.covers)));
  }

  // The commits of accepted work that no delivery has brought yet, the newest first. Only what passed its review is done.
  works(projectId) {
    const have = this.brought(projectId);
    return this.q("SELECT json_extract(handoff, '$.merged.sha') AS sha FROM tasks WHERE project_id = ? AND status = 'done' AND json_extract(handoff, '$.merged.sha') IS NOT NULL ORDER BY completed_at DESC LIMIT ?")
      .all(projectId, MAX_WORKS)
      .map((r) => r.sha)
      .filter((s) => !have.has(s));
  }

  // ------------------------------------------------------------- the runner's side

  // What the runner should look at: {deliveries: [{project, command, main, from, failed?, works, rounds?}]}. main: the name of the main branch, if the project
  // says. from: the commit up to which users have everything, or null when the runner has to say where the main branch is now. failed: the later
  // one that couldn't be brought. works: commits that users don't have. When one of them has come to the main branch since then, it is time. rounds:
  // [{head, commit}], since what is in head has come there with commit (Rounds.commits).
  claim(runnerName, input = {}) {
    requireAgent(runnerName);
    const deliveries = [];
    for (const key of csv(input?.projects).map((p) => p.toUpperCase()).filter((p) => this.kanban.hasProject(p))) {
      const project = this.kanban.projectRow(key);
      this.settle(project);
      const how = this.allowed(project);
      const last = this.last(project.id);
      if (!how || last?.state === 'running' || (last?.state === 'later' && last.again_at > now())) continue;
      const works = this.works(project.id);
      const good = this.q("SELECT id, sha FROM deliveries WHERE project_id = ? AND state IN ('on', 'done') ORDER BY id DESC LIMIT 1").get(project.id);
      const bad = this.q("SELECT sha FROM deliveries WHERE project_id = ? AND state = 'failed' AND id > ? ORDER BY id DESC LIMIT 1").get(project.id, good?.id ?? 0);
      const rounds = this.kanban.rounds.commits(project.id).map(({ head, commit }) => ({ head, commit }));
      if (!good?.sha || works.length) deliveries.push({ project: key, ...how, from: good?.sha ?? null, ...(good?.sha && bad && { failed: bad.sha }), works, ...(rounds.length && { rounds }) });
    }
    return { deliveries };
  }

  // The runner is about to start the command for this commit of the main branch, which has these works in it. When "from" was null, it only says
  // where the main branch is, and nothing is started: what is there already goes to users with the first work that comes after it.
  start(runnerName, input = {}) {
    const by = requireAgent(runnerName);
    const commit = sha(input?.commit, 'commit');
    const project = this.kanban.projectRow(input?.project);
    const out = this.kanban.tx(() => {
      this.settle(project);
      if (!this.allowed(project)) throw new ApiError(409, `Nobody has allowed ${project.key} to bring its work to users by itself, or its lead isn't running`);
      const last = this.last(project.id);
      if (last?.state === 'running') throw new ApiError(409, `${project.key} is at it already`);
      const known = new Set(this.works(project.id));
      const covers = [...new Set(csv(input?.covers))].filter((s) => known.has(s));
      if (!last || (last.state === 'on' && !last.sha)) {
        if (last) this.q('DELETE FROM deliveries WHERE id = ?').run(last.id);
        this.insert(project.id, { sha: commit, state: 'on', by, covers });
        return { project: project.key, from: commit };
      }
      if (!covers.length) throw new ApiError(400, "covers must name accepted work that users don't have yet");
      const id = this.insert(project.id, { sha: commit, state: 'running', by, covers, tries: last?.state === 'later' ? last.tries : 0 });
      this.kanban.log(project.id, null, null, by, 'delivery_started', { commit, tasks: covers.length });
      return { id, project: project.key, commit };
    });
    this.kanban.emit('lead.updated', project.key, null, { actor: by });
    return out;
  }

  // {state?: done | failed | later, said?: the end of what the command printed}. Without a state it is still at it.
  report(id, runnerName, input = {}) {
    const by = requireAgent(runnerName);
    const state = input?.state === undefined ? null : oneOf(input.state, ENDS, 'state');
    const said = clip(text(input?.said, 'said', { max: 1_000_000 }) ?? '', MAX_SAID);
    const { project, row } = this.kanban.tx(() => {
      const row = this.q('SELECT * FROM deliveries WHERE id = ?').get(Number(id) || 0);
      if (!row || !this.kanban.access.admits(row.project_id) || (row.by !== by && state === null)) throw new ApiError(404, `No delivery ${id}`);
      const project = this.kanban.lead.projectById(row.project_id);
      // One that was given up as lost has come back, for example after the machine slept. How it ended counts, unless there is a newer one.
      if (row.state !== 'running' && !(row.state === 'later' && this.last(row.project_id).id === row.id)) throw new ApiError(409, `Delivery ${id} is over (${row.state})`);
      this.q("UPDATE deliveries SET state = 'running', heard_at = ?, said = ?, again_at = NULL WHERE id = ?").run(now(), said || row.said, row.id);
      if (state) this.end({ ...row, said: said || row.said }, project, state);
      return { project, row };
    });
    this.kanban.emit('lead.updated', project.key, null, { actor: by });
    return { id: row.id, project: project.key, state: state ?? 'running' };
  }

  // In a tx.
  end(row, project, state) {
    const ts = now();
    const tries = state === 'later' ? row.tries + 1 : row.tries;
    const again = state === 'later' ? new Date(Date.now() + AGAIN_MIN[Math.min(tries, AGAIN_MIN.length) - 1] * MINUTE).toISOString() : null;
    this.q('UPDATE deliveries SET state = ?, ended_at = ?, again_at = ?, tries = ? WHERE id = ?').run(state, ts, again, tries, row.id);
    const covers = list(row.covers);
    if (state === 'done') {
      const bets = this.kanban.results.broughtBy(project, this.brought(project.id), row.by, ts);
      this.kanban.log(project.id, null, null, row.by, 'delivered', { commit: row.sha, tasks: covers.length, ...(bets.length && { bets }) });
    } else if (state === 'failed') {
      const task = this.fix(project, row);
      this.q('UPDATE deliveries SET task_id = ? WHERE id = ?').run(task.id, row.id);
      this.kanban.log(project.id, task.id, task.key, row.by, 'delivery_failed', { commit: row.sha, reason: whyOf(row.said) });
    } else if (row.tries === 0) this.kanban.log(project.id, null, null, row.by, 'delivery_waits', { commit: row.sha, reason: whyOf(row.said) });
  }

  // Something in the work keeps it from users, so that is the next thing to do. In a tx.
  fix(project, row) {
    const said = `\`\`\`\n${String(row.said ?? '(it printed nothing)').replaceAll('```', "'''")}\n\`\`\``;
    const open = this.q("SELECT t.*, p.key AS project_key FROM deliveries d JOIN tasks t ON t.id = d.task_id JOIN projects p ON p.id = t.project_id WHERE d.project_id = ? AND t.status <> 'done' AND t.shelved = 0 ORDER BY d.id DESC LIMIT 1").get(project.id);
    if (open) {
      this.kanban.insertComment(open, `Tried again with ${row.sha.slice(0, 10)}, and it still fails:\n\n${said}`, row.by, now());
      return { id: open.id, key: `${project.key}-${open.number}` };
    }
    const { deliver_command: command } = this.kanban.settingsFor(project.id);
    const id = this.kanban.insertTask(
      {
        project: project.key,
        title: 'Fix what keeps finished work from users',
        type: 'bug',
        priority: 'high',
        status: 'todo',
        description:
          `\`${command}\` failed for ${row.sha.slice(0, 10)} on the main branch, so users still have the version from before. ${plural(list(row.covers).length, 'finished task')} ${list(row.covers).length === 1 ? 'waits' : 'wait'} for this. ` +
          `Find out why from what it printed, and fix it. Try it on something other than what people use. It runs again by itself once the fix is on the main branch.\n\n${said}`,
        criteria: ['What the command stopped at no longer happens, with a test or a run that shows it'],
      },
      row.by,
      undefined,
      { role: 'director' },
    );
    return { id, key: `${project.key}-${this.q('SELECT number FROM tasks WHERE id = ?').get(id).number}` };
  }

  // Gives up on one whose program is gone. What it was doing can be half done, so it is tried again and the command has to sort that out.
  settle(project) {
    const last = this.last(project.id);
    if (last?.state !== 'running' || this.kanban.awake.since(last.heard_at) < LOST_MS) return;
    const said = `Nothing was heard of it for ${LOST_MS / MINUTE} minutes: the program that ran it is gone.`;
    this.q('UPDATE deliveries SET said = ? WHERE id = ?').run([last.said, said].filter(Boolean).join('\n'), last.id);
    this.end({ ...last, said }, project, 'later');
  }

  // ------------------------------------------------------------- what people see

  // For the Lead view: the last one, or null. state: running, done, failed or later.
  view(projectId) {
    const row = this.q("SELECT d.*, p.key AS project_key, t.number FROM deliveries d JOIN projects p ON p.id = d.project_id LEFT JOIN tasks t ON t.id = d.task_id WHERE d.project_id = ? AND d.state <> 'on' ORDER BY d.id DESC LIMIT 1").get(projectId);
    if (!row) return null;
    return {
      commit: row.sha,
      state: row.state,
      tasks: list(row.covers).length,
      started_at: row.started_at,
      ...(row.ended_at && { ended_at: row.ended_at }),
      ...(row.state === 'later' && { again_at: row.again_at }),
      ...(row.number && { task: `${row.project_key}-${row.number}` }),
      ...(row.state !== 'done' && row.said && { reason: whyOf(row.said) }),
      ...(row.said && { said: row.said }),
    };
  }

  // One sentence for what the lead is doing now, or ''.
  sayNow(projectId) {
    const it = this.view(projectId);
    return it?.state === 'running' ? ` ${plural(it.tasks, 'finished task')} ${it.tasks === 1 ? 'is' : 'are'} on the way to your users.` : '';
  }
}
