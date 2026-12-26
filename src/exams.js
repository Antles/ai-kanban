// The exam that compares versions of the lead (D-044): whoever ran it sends the scores in, and the daily update of that day says them. The
// cases and the answers never come here, so nothing but numbers, a commit and a hash is taken.
import { ApiError, list, now, num, obj, requireAgent, text } from './validate.js';

const MAX_VERSIONS = 20;
const SCORES = ['found', 'missed', 'false_alarms'];
const need = (value, field, options) => {
  const n = num(value, field, options);
  if (n === undefined) throw new ApiError(400, `${field} is required`);
  return n;
};
const matching = (value, field, pattern, what) => {
  const v = text(value, field, { max: 100, required: true });
  if (!pattern.test(v)) throw new ApiError(400, `${field} must be ${what}`);
  return v;
};

// One version's scores. found, missed: how many of the cases' real faults. false_alarms: faults that are none.
function readVersion(value, at) {
  const v = obj(value, at);
  return {
    commit: matching(v.commit, `${at}.commit`, /^[0-9a-f]{7,64}$/i, 'the commit of the version, such as 1a2b3c4d5e').toLowerCase(),
    // One run has no spread, and without that nobody can say whether a difference means anything.
    runs: need(v.runs, `${at}.runs`, { min: 2, max: 1000, integer: true }),
    scores: Object.fromEntries(
      SCORES.map((name) => {
        const score = obj(v[name], `${at}.${name}`);
        return [name, Object.fromEntries(['mean', 'spread'].map((k) => [k, need(score[k], `${at}.${name}.${k}`, { max: 1e6 })]))];
      }),
    ),
    minutes: need(v.minutes, `${at}.minutes`, { max: 1e6 }),
    // null: the agent's CLI counts none. Left out, it is a mistake, since the cost would look lower than it was.
    tokens: v.tokens === null ? null : need(v.tokens, `${at}.tokens`, { max: 1e12, integer: true }),
    cost_usd: num(v.cost_usd, `${at}.cost_usd`, { max: 1e6, fallback: 0 }),
  };
}

export class Exams {
  constructor(kanban) {
    this.kanban = kanban;
  }

  q(sql) {
    return this.kanban.q(sql);
  }

  // {cases: a hash of them, scoring: the version of the scoring, versions: [{commit, runs, found, missed, false_alarms, minutes, tokens, cost_usd?}]},
  // the oldest version first. Each is compared with the one before it, and the first with the last one that was scored on the same cases in the same
  // way. What is here already is left out, so sending it twice, or a saved score of an older version with a new one, counts no cost twice.
  add(projectKey, input = {}, actor) {
    const by = requireAgent(actor);
    const cases = matching(input?.cases, 'cases', /^[0-9a-f]{8,128}$/i, 'the hash of the cases').toLowerCase();
    const scoring = matching(typeof input.scoring === 'number' ? String(input.scoring) : input.scoring, 'scoring', /^[\w.-]{1,64}$/, 'the version of the scoring, such as 1');
    const versions = list(input.versions, 'versions', MAX_VERSIONS).map((v, i) => readVersion(v, `versions[${i}]`));
    if (!versions.length) throw new ApiError(400, 'versions: the scores of at least one version');
    if (new Set(versions.map((v) => v.commit)).size < versions.length) throw new ApiError(400, 'versions: one of them is there twice');
    const { project, added } = this.kanban.tx(() => {
      const project = this.kanban.projectRow(projectKey);
      if (!this.kanban.hasLead(project.id)) throw new ApiError(409, `${project.key} has no lead, so there is no daily update that could say this`);
      const ts = now();
      let before = null;
      const added = [];
      for (const v of versions) {
        const scores = JSON.stringify(v.scores);
        const same = this.q('SELECT id FROM exam_results WHERE project_id = ? AND commit_sha = ? AND cases = ? AND scoring = ? AND runs = ? AND scores = ? AND minutes = ? AND tokens IS ? AND cost_usd = ?').get(project.id, v.commit, cases, scoring, v.runs, scores, v.minutes, v.tokens, v.cost_usd);
        if (same) {
          before = same.id;
          continue;
        }
        before ??= this.q('SELECT id FROM exam_results WHERE project_id = ? AND cases = ? AND scoring = ? AND commit_sha <> ? ORDER BY id DESC LIMIT 1').get(project.id, cases, scoring, v.commit)?.id ?? null;
        const { lastInsertRowid } = this.q('INSERT INTO exam_results (project_id, commit_sha, cases, scoring, runs, scores, minutes, tokens, cost_usd, against_id, by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(project.id, v.commit, cases, scoring, v.runs, scores, v.minutes, v.tokens, v.cost_usd, before, by, ts);
        before = Number(lastInsertRowid);
        added.push(before);
      }
      if (added.length) {
        // The day has an update then, also when the lead is paused while its exam runs.
        this.kanban.updates.ran(project.id);
        this.kanban.log(project.id, null, null, by, 'exam_scored', { commits: versions.map((v) => v.commit.slice(0, 10)) });
      }
      return { project, added };
    });
    if (added.length) this.kanban.emit('lead.updated', project.key, null, { actor: by });
    return { project: project.key, added: added.length, results: added.map((id) => this.format(this.row(id))) };
  }

  row(id) {
    return this.q('SELECT * FROM exam_results WHERE id = ?').get(id);
  }

  format(row, { compare = true } = {}) {
    const against = compare && row.against_id ? this.row(row.against_id) : null;
    return {
      commit: row.commit_sha,
      runs: row.runs,
      ...JSON.parse(row.scores),
      ...(compare && { cases: row.cases, scoring: row.scoring, minutes: row.minutes, tokens: row.tokens, cost_usd: row.cost_usd, by: row.by, at: row.created_at, against: against && this.format(against, { compare: false }) }),
    };
  }

  list(projectKey) {
    const project = this.kanban.projectRow(projectKey);
    return { project: project.key, results: this.q('SELECT * FROM exam_results WHERE project_id = ? ORDER BY id DESC LIMIT 200').all(project.id).map((r) => this.format(r)) };
  }

  // What came in from one time to another, or null: the newest version's scores beside those of the last one (against), and in `cost` what all of
  // it took together. uncounted: how many of the versions have no tokens to add.
  between(projectId, from, until) {
    const rows = this.q('SELECT * FROM exam_results WHERE project_id = ? AND created_at >= ? AND created_at < ? ORDER BY id').all(projectId, from, until);
    if (!rows.length) return null;
    const sum = (field) => rows.reduce((n, r) => n + r[field], 0);
    const { minutes, tokens, cost_usd: _, ...newest } = this.format(rows.at(-1));
    const uncounted = rows.filter((r) => r.tokens === null).length;
    return { ...newest, cost: { versions: rows.length, minutes: Math.round(sum('minutes')), tokens: sum('tokens'), cost_usd: Math.round(sum('cost_usd') * 1e4) / 1e4, ...(uncounted && { uncounted }) } };
  }
}
