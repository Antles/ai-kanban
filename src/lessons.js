// Lessons: short rules a project learns from its own reviews. A reviewer attaches one to feedback that
// would apply to other tasks too; the second time it comes up it goes into every matching briefing. A
// lesson that keeps coming up on tasks that had it in their briefing isn't working, so it is retired.
// Other words make another lesson (its edition): how often the old ones were shown and didn't help says nothing about the new ones.
import { ApiError, csv, now, oneOf, text } from './validate.js';

export const LESSON_STATUSES = ['candidate', 'active', 'retired'];
const PROMOTE_AT = 2;
const MAX_ACTIVE = 12;
const CHECK_FAILS = 3;
// Retired once it was shown to this many tasks and came up again on at least half of them.
const MIN_SHOWN = 6;
const FAIL_RATE = 0.5;
// The lesson that the board writes by itself about a check that keeps failing (sawCheckFail), and how to know one.
const checkRule = (what) => `Run ${what} on a clean checkout of your commit before you submit; the runner keeps rejecting work that fails it.`;
const CHECK_RULE = new RegExp(`^${checkRule('.+')}$`, 's');

const STOP = new Set('a an the to of in on for and or is are be it its this that with when your you must should always never not do don t before after'.split(' '));
export const wordsOf = (s) => new Set(s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').split(' ').filter((w) => w && !STOP.has(w)));

// How much two rules say the same thing: shared words over all words.
export function similarity(a, b) {
  const x = wordsOf(a);
  const y = wordsOf(b);
  if (!x.size || !y.size) return a.trim().toLowerCase() === b.trim().toLowerCase() ? 1 : 0;
  const shared = [...x].filter((w) => y.has(w)).length;
  return shared / (x.size + y.size - shared);
}

export class Lessons {
  constructor(kanban) {
    this.kanban = kanban;
  }

  q(sql) {
    return this.kanban.q(sql);
  }

  format(row) {
    return {
      id: `L-${row.number}`,
      text: row.text,
      match: JSON.parse(row.match),
      status: row.status,
      sightings: row.sightings,
      shown: row.shown,
      recurred: row.recurred,
      created_by: row.created_by,
      ...(row.retired_reason && { retired_reason: row.retired_reason }),
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  rows(projectId) {
    return this.q('SELECT * FROM lessons WHERE project_id = ? ORDER BY number').all(projectId);
  }

  list(projectKey, { status } = {}) {
    const project = this.kanban.projectRow(projectKey);
    const want = csv(status).map((s) => oneOf(s, LESSON_STATUSES, 'status'));
    return this.rows(project.id).filter((l) => !want.length || want.includes(l.status)).map((l) => this.format(l));
  }

  // Records a rule seen on a task: a new candidate, or another sighting of one that says the same. In a tx.
  saw(projectId, rule, { taskId = null, by, match = {}, promoteAt = PROMOTE_AT, exact = false } = {}) {
    const known = this.rows(projectId)
      .filter((l) => !exact || l.text === rule)
      .map((l) => ({ l, score: similarity(l.text, rule) }))
      .filter((m) => m.score >= 0.6)
      .sort((a, b) => b.score - a.score)[0]?.l;
    const ts = now();
    if (!known) {
      const number = (this.q('SELECT MAX(number) AS n FROM lessons WHERE project_id = ?').get(projectId).n ?? 0) + 1;
      const { lastInsertRowid } = this.q(
        `INSERT INTO lessons (project_id, number, text, match, status, source_task_id, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(projectId, number, rule, JSON.stringify(match), promoteAt <= 1 ? 'active' : 'candidate', taskId, by, ts, ts);
      const made = this.q('SELECT * FROM lessons WHERE id = ?').get(Number(lastInsertRowid));
      if (taskId) this.mark(made, taskId, 'seen', by);
      if (promoteAt <= 1) this.trim(projectId);
      return this.format(this.q('SELECT * FROM lessons WHERE id = ?').get(made.id));
    }
    // Several rounds on one task are one sighting: a lesson is about more than the task it came from.
    if (taskId && !this.mark(known, taskId, 'seen', by)) return this.format(known);
    const recurred = taskId && this.q("SELECT 1 FROM lesson_tasks WHERE lesson_id = ? AND task_id = ? AND kind = 'shown' AND edition = ?").get(known.id, taskId, known.edition) ? 1 : 0;
    if (recurred) this.mark(known, taskId, 'recurred', by);
    // Also when the lesson had other words the last time.
    const another = !taskId || !this.q("SELECT 1 FROM lesson_tasks WHERE lesson_id = ? AND task_id = ? AND kind = 'seen' AND edition <> ? LIMIT 1").get(known.id, taskId, known.edition);
    this.q('UPDATE lessons SET sightings = sightings + ?, recurred = recurred + ?, updated_at = ? WHERE id = ?').run(another ? 1 : 0, recurred, ts, known.id);
    const row = this.q('SELECT * FROM lessons WHERE id = ?').get(known.id);
    if (another && row.status === 'candidate' && row.sightings >= promoteAt) this.setStatus(row, 'active');
    else if (row.status === 'active' && row.shown >= MIN_SHOWN && row.recurred / row.shown >= FAIL_RATE) {
      this.setStatus(row, 'retired', `Came up again on ${row.recurred} of the ${row.shown} tasks that had it in their briefing.`);
    }
    return this.format(this.q('SELECT * FROM lessons WHERE id = ?').get(known.id));
  }

  // kind: shown (it was in the briefing), seen (somebody raised it), or recurred (raised although it had been shown). With the words it has now.
  mark(lesson, taskId, kind, by = null) {
    return this.q('INSERT OR IGNORE INTO lesson_tasks (lesson_id, task_id, kind, at, by, edition) VALUES (?, ?, ?, ?, ?, ?)').run(lesson.id, taskId, kind, now(), by, lesson.edition).changes > 0;
  }

  setStatus(row, status, reason = null) {
    this.q('UPDATE lessons SET status = ?, retired_reason = ?, updated_at = ? WHERE id = ?').run(status, reason, now(), row.id);
    this.kanban.log(row.project_id, null, null, 'system', status === 'active' ? 'lesson_learned' : 'lesson_retired', { id: `L-${row.number}`, text: row.text, ...(reason && { reason }) });
    if (status === 'active') this.trim(row.project_id);
  }

  // Briefings stay short: past the cap, the active lesson seen least often makes room.
  trim(projectId) {
    const active = this.rows(projectId).filter((l) => l.status === 'active');
    const worst = active.sort((a, b) => a.sightings - b.sightings || a.number - b.number);
    for (const l of worst.slice(0, Math.max(0, active.length - MAX_ACTIVE))) this.setStatus(l, 'retired', 'Made room for lessons that come up more often.');
  }

  // Whether agents are told that the runner runs the checks and that they only have to run the tests for their change (runner_checks in the
  // briefing). A lesson that asks for a whole check would say the opposite, so there it is neither written nor shown.
  leavesChecksToRunner(row) {
    return Boolean(this.kanban.runnerChecksFor({ id: row.project_id, key: row.project_key }));
  }

  // The runner failing the same check on several tasks is a lesson nobody has to write. In a tx.
  sawCheckFail(row, name) {
    if (this.leavesChecksToRunner(row)) return;
    const { checks } = this.kanban.settingsFor(row.project_id);
    const command = checks.find((c) => c.name === name)?.command;
    this.saw(row.project_id, checkRule(`${command ? `\`${command}\`` : name} (${name})`), {
      taskId: row.id,
      by: 'runner',
      promoteAt: CHECK_FAILS,
      // The rules for two checks read nearly the same; they aren't.
      exact: true,
    });
  }

  // The active lessons for a task, most often seen first. With claim, counts the task as having been told. In a tx when claiming.
  forTask(row, { claim = false } = {}) {
    const labels = JSON.parse(row.labels).map((l) => l.toLowerCase());
    const byRunner = this.leavesChecksToRunner(row);
    const active = this.rows(row.project_id)
      .filter((l) => l.status === 'active' && !(byRunner && CHECK_RULE.test(l.text)))
      .filter((l) => {
        const m = JSON.parse(l.match);
        return (!m.labels?.length || m.labels.some((x) => labels.includes(x.toLowerCase()))) && (!m.types?.length || m.types.includes(row.type));
      })
      .sort((a, b) => b.sightings - a.sightings);
    if (claim) {
      for (const l of active) {
        if (this.mark(l, row.id, 'shown')) this.q('UPDATE lessons SET shown = shown + 1 WHERE id = ?').run(l.id);
      }
    }
    return active.map((l) => ({ id: `L-${l.number}`, text: l.text }));
  }

  // A rule added by hand is active right away.
  create(projectKey, input = {}, actor) {
    const project = this.kanban.projectRow(projectKey);
    const rule = text(input.text, 'text', { max: 400, required: true });
    const match = { ...(csv(input.labels).length && { labels: csv(input.labels) }), ...(csv(input.types).length && { types: csv(input.types) }) };
    const lesson = this.kanban.tx(() => this.saw(project.id, rule, { by: actor, match, promoteAt: 1 }));
    this.kanban.emit('lesson.updated', project.key);
    return lesson;
  }

  update(projectKey, id, patch = {}) {
    const project = this.kanban.projectRow(projectKey);
    const number = Number(String(id).replace(/^L-/i, ''));
    const lesson = this.kanban.tx(() => {
      const row = this.q('SELECT * FROM lessons WHERE project_id = ? AND number = ?').get(project.id, number);
      if (!row) throw new ApiError(404, `Lesson not found: ${id}`);
      if (patch.text !== undefined) {
        const words = text(patch.text, 'text', { max: 400, required: true });
        if (words !== row.text) this.q('UPDATE lessons SET text = ?, edition = edition + 1, shown = 0, recurred = 0, updated_at = ? WHERE id = ?').run(words, now(), row.id);
      }
      if (patch.status !== undefined) {
        const status = oneOf(patch.status, LESSON_STATUSES, 'status');
        if (status !== row.status) this.setStatus(row, status, status === 'retired' ? text(patch.reason, 'reason', { max: 300 }) || 'Retired by hand.' : null);
      }
      return this.format(this.q('SELECT * FROM lessons WHERE id = ?').get(row.id));
    });
    this.kanban.emit('lesson.updated', project.key);
    return lesson;
  }
}
