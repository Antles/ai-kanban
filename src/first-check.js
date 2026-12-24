// The first check of a project that a lead works in (KB-108). Without a check that has to pass, nothing shows whether a change breaks what
// people use. So making one is the first thing that is built, and no other code is accepted before it is in. The agent hands in the
// command with the work, the runner tries it on that very commit, another agent judges it, and once it is merged everything after it has to pass it.
import { ApiError, now, text } from './validate.js';

// The external id of the task. With a number behind it when somebody took the checks away again later.
export const FIRST_CHECK = 'lead:first-check';
export const isFirstCheck = (row) => String(row?.external_id ?? '').startsWith(FIRST_CHECK);
// Whether something has to pass before work is accepted.
export const hasChecks = (settings) => settings.checks.some((c) => c.required || c.required_when_paths?.length);

const TASK = {
  title: 'Give the project a first check',
  type: 'task',
  priority: 'urgent',
  status: 'todo',
  description: `This project has no check that has to pass, so nothing shows whether a change breaks it. Nothing else is accepted until there is one.

If tests exist already, find the command that runs all of them and make it pass in a clean checkout. If there are none, write a few that cover what people use most, with what the project uses already or what its language brings along. Don't change what the product does. A fault you find on the way is a task of its own.

Hand in the command together with the work: \`first_check\` in submit_for_review, for example \`{"command": "npm test", "setup": "npm ci"}\`. It runs with sh from the top of the repo. \`setup\` is what a clean checkout needs first; leave it out if that is nothing. If the command exists already and no file has to change, hand it in with \`no_code: true\`.

The runner then tries it on your commit. Once it is merged, all work has to pass it.`,
  criteria: [
    'One command runs the check in a clean checkout, and it passes',
    'It fails when something that people use is broken: break one thing, run it, and put what it printed in the evidence',
    'It needs no login, no key and nothing that was set up by hand',
  ],
};

export class FirstCheck {
  constructor(kanban) {
    this.kanban = kanban;
  }

  q(sql) {
    return this.kanban.q(sql);
  }

  // Whether the lead of this project has to get a check first. Without code there is nothing to check.
  wanted(projectId, settings = this.kanban.settingsFor(projectId)) {
    if (hasChecks(settings) || !(settings.repo_source === 'runner' || settings.repo_path)) return false;
    const loop = this.kanban.loopRow(projectId);
    return ['running', 'paused'].includes(loop?.status) && this.kanban.loopConfig(loop).mode === 'lead';
  }

  // The task for it that isn't done.
  open(projectId) {
    const row = this.q("SELECT id FROM tasks WHERE project_id = ? AND external_id LIKE ? AND status <> 'done' ORDER BY id DESC LIMIT 1").get(projectId, `${FIRST_CHECK}%`);
    return row ? this.kanban.taskRow(row.id) : null;
  }

  // The task that everything else waits for, or null when nothing does. Makes it when it isn't there. One that nobody began goes away when
  // somebody set a check themselves. In a tx.
  settle(project) {
    const open = this.open(project.id);
    if (this.wanted(project.id)) return open ?? this.make(project);
    if (open && hasChecks(this.kanban.settingsFor(project.id)) && ['backlog', 'todo'].includes(open.status) && !open.started_at && !open.handoff) {
      this.q('DELETE FROM tasks WHERE id = ?').run(open.id);
      this.kanban.log(project.id, null, `${project.key}-${open.number}`, 'lead', 'deleted', { title: open.title, why: 'the project has a check now' });
    }
    return null;
  }

  make(project) {
    const { n } = this.q('SELECT COUNT(*) AS n FROM tasks WHERE project_id = ? AND external_id LIKE ?').get(project.id, `${FIRST_CHECK}%`);
    const id = this.kanban.insertTask({ ...TASK, project: project.key, external_id: n ? `${FIRST_CHECK}:${n + 1}` : FIRST_CHECK }, 'lead', undefined, { role: 'director' });
    return this.kanban.taskRow(id);
  }

  // What a task waits for, in words, or null: other work than the first check isn't accepted before that is in.
  holds(row, settings) {
    if (isFirstCheck(row) || !this.wanted(row.project_id, settings)) return null;
    const open = this.open(row.project_id);
    return `${row.project_key} has no check that has to pass yet. ${open ? `${row.project_key}-${open.number} makes the first one, and` : 'A first one comes first, and'} no other code is accepted before that.`;
  }

  // The command that comes with the work: {name, command, setup?}, or null when this isn't the task for it.
  read(row, input) {
    if (!isFirstCheck(row) || hasChecks(this.kanban.settingsFor(row.project_id))) return null;
    const given = input.first_check;
    if (given === null || typeof given !== 'object' || Array.isArray(given)) {
      throw new ApiError(400, 'This task is about a check, so hand in its command too: first_check: {"command": "npm test", "setup": "npm ci"}. It runs with sh from the top of a clean checkout. Leave setup out if nothing has to be set up');
    }
    const setup = text(given.setup, 'first_check.setup', { max: 2000 });
    return { name: text(given.name, 'first_check.name', { max: 100 }) || 'tests', command: text(given.command, 'first_check.command', { max: 2000, required: true }), ...(setup && { setup }) };
  }

  // It's merged: from now on all work has to pass it, what is up for review already too. In a tx.
  adopt(row, handoff) {
    const check = handoff.first_check;
    const project = this.q('SELECT * FROM projects WHERE id = ?').get(row.project_id);
    const settings = this.kanban.settingsFor(project.id);
    if (!check || hasChecks(settings)) return;
    const checks = [...settings.checks.filter((c) => c.name.toLowerCase() !== check.name.toLowerCase()), { name: check.name, command: check.command, required: true }];
    const next = this.kanban.settingsPatch(JSON.parse(project.settings), { checks, verification: true, ...(check.setup && { setup_command: check.setup }) }, project);
    this.q('UPDATE projects SET settings = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(next), now(), project.id);
    this.kanban.log(project.id, row.id, `${project.key}-${row.number}`, 'lead', 'check_added', { name: check.name, command: check.command, ...(check.setup && { setup: check.setup }) });
    for (const other of this.q("SELECT * FROM tasks WHERE project_id = ? AND status = 'review' AND id <> ?").all(project.id, row.id)) {
      const waiting = other.handoff && JSON.parse(other.handoff);
      if (waiting?.commit_sha && !this.kanban.jobs.mergeOf(other)) this.kanban.jobs.requestVerify(other, waiting, waiting.submitted_by);
    }
  }
}
