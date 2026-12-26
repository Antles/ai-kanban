// What each agent spends and how its work holds up: usage reports (from the bridge that runs the agent
// CLIs), and a scoreboard worked out from the activity log, which the loop uses to decide who gets what.
import { baseName } from './tokens.js';
import { now, num, requireAgent, same, text } from './validate.js';

// Below this many finished submissions of a kind of task, an agent's record says nothing yet.
export const MIN_SAMPLES = 5;
const HOUR = 3_600_000;
// Work that came from something finished within this time repairs the lead's own recent changes.
const RECENT_MS = 7 * 24 * HOUR;

const PROVIDERS = [
  [/claude|anthropic/i, 'anthropic'],
  [/codex|gpt|openai/i, 'openai'],
  [/gemini|antigravity|agy|google/i, 'google'],
  [/qwen/i, 'alibaba'],
  [/deepseek/i, 'deepseek'],
  [/mistral|devstral/i, 'mistral'],
  [/ollama|llama|local/i, 'local'],
];
export const guessProvider = (agent) => PROVIDERS.find(([re]) => re.test(agent))?.[1] ?? null;

const rate = (good, total) => (total ? Math.round((good / total) * 1000) / 1000 : null);
const median = (values) => {
  if (!values.length) return null;
  const v = [...values].sort((a, b) => a - b);
  const mid = v.length >> 1;
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
};

export class Scores {
  constructor(kanban) {
    this.kanban = kanban;
  }

  q(sql) {
    return this.kanban.q(sql);
  }

  // ------------------------------------------------------------------ usage

  // One turn's spend: {agent?, task?, action?, provider?, model?, input_tokens, output_tokens, cached_tokens, cost_usd, duration_ms}.
  report(projectKey, input = {}, actor) {
    const agent = requireAgent(input.agent ?? actor);
    const project = this.kanban.projectRow(projectKey);
    const task = input.task ? this.kanban.taskRow(input.task) : null;
    const count = (field) => num(input[field], field, { max: 1e12, integer: true, fallback: 0 });
    const usage = {
      agent,
      provider: text(input.provider, 'provider', { max: 60 }) || this.providerOf(project.id, agent),
      model: text(input.model, 'model', { max: 120 }) || null,
      action: text(input.action, 'action', { max: 40 }) || null,
      input_tokens: count('input_tokens'),
      output_tokens: count('output_tokens'),
      cached_tokens: count('cached_tokens'),
      cost_usd: num(input.cost_usd, 'cost_usd', { max: 1e6, fallback: 0 }),
      duration_ms: count('duration_ms'),
    };
    this.q(
      `INSERT INTO usage_reports (project_id, task_id, agent, provider, model, action, input_tokens, output_tokens, cached_tokens, cost_usd, duration_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(project.id, task?.id ?? null, ...Object.values(usage), now());
    this.kanban.emit('usage.reported', project.key, null, { actor: agent });
    return { project: project.key, task: task ? `${task.project_key}-${task.number}` : null, ...usage };
  }

  // Tokens count input and output; cached reads are kept apart, since they cost a fraction.
  spent(where, ...params) {
    const r = this.q(
      `SELECT COALESCE(SUM(input_tokens + output_tokens), 0) AS tokens, COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
         COALESCE(SUM(cost_usd), 0) AS cost_usd, COUNT(*) AS turns FROM usage_reports WHERE ${where}`,
    ).get(...params);
    return { ...r, cost_usd: Math.round(r.cost_usd * 1e4) / 1e4 };
  }

  spentOnLoop(projectId, since) {
    return this.spent('project_id = ? AND created_at >= ?', projectId, since ?? '');
  }

  spentOnTask(taskId, since = '') {
    return this.spent('task_id = ? AND created_at >= ?', taskId, since);
  }

  providerOf(projectId, agent) {
    // On a team board, what a person said it is.
    const token = this.q('SELECT t.vendor FROM tokens t JOIN projects p ON p.team_id = t.team_id WHERE p.id = ? AND t.name = ?').get(projectId, baseName(agent));
    if (token?.vendor) return token.vendor;
    const loop = this.q('SELECT participants FROM project_loops WHERE project_id = ?').get(projectId);
    const seat = JSON.parse(loop?.participants ?? '[]').find((p) => same(p.agent, agent));
    if (seat?.provider) return seat.provider;
    const used = this.q('SELECT provider FROM usage_reports WHERE LOWER(agent) = LOWER(?) AND provider IS NOT NULL ORDER BY id DESC LIMIT 1').get(agent);
    return used?.provider ?? guessProvider(agent);
  }

  // ------------------------------------------------------------- scoreboard

  // Every submission with who made it, how it ended and what ended it, from the activity log. A submission
  // "passed" when it was accepted (and merged, where there's a merge queue); it was "returned" by the
  // runner, a reviewer, or a failed merge.
  submissions(projectId, since = '') {
    const events = this.q(
      `SELECT a.id, a.task_id, a.actor, a.action, a.detail, a.created_at, t.type FROM activity a JOIN tasks t ON t.id = a.task_id
       WHERE a.project_id = ? AND a.created_at >= ? AND a.action IN ('claimed', 'submitted', 'reviewed', 'verify_failed', 'merge_failed', 'merged', 'pull_request_changes') ORDER BY a.id`,
    ).all(projectId, since);
    const out = [];
    const open = new Map();
    const claimed = new Map();
    const seen = new Set();
    for (const e of events) {
      const detail = JSON.parse(e.detail);
      if (e.action === 'claimed') {
        // An agent that claims what it is at work on already only reads its briefing again: its time goes on from the first claim.
        const again = detail.changes?.status?.[0] === 'in_progress' && same(detail.changes.assignee?.[0], e.actor);
        if (!again || !claimed.has(e.task_id)) claimed.set(e.task_id, e);
        continue;
      }
      if (e.action === 'submitted') {
        const start = claimed.get(e.task_id);
        const s = {
          id: e.id,
          task_id: e.task_id,
          type: e.type,
          agent: e.actor,
          at: e.created_at,
          first: !seen.has(e.task_id),
          minutes: start && same(start.actor, e.actor) ? (Date.parse(e.created_at) - Date.parse(start.created_at)) / 60000 : null,
          outcome: null,
          by: null,
          reviewer: null,
        };
        seen.add(e.task_id);
        claimed.delete(e.task_id);
        out.push(s);
        open.set(e.task_id, s);
        continue;
      }
      const s = open.get(e.task_id);
      if (!s) continue;
      const set = (outcome, by) => Object.assign(s, { outcome, by });
      if (e.action === 'reviewed') {
        s.reviewer = e.actor;
        set(detail.verdict === 'accepted' ? 'passed' : 'returned', 'review');
      } else if (e.action === 'merged') set('passed', 'review');
      // A person who read it on the git host is a reviewer too.
      else if (e.action === 'pull_request_changes') set('returned', 'review');
      else {
        set('returned', e.action === 'merge_failed' && !detail.sharing ? 'merge' : 'runner');
        if (detail.claimed_passed?.length) s.false_claim = true;
        if (detail.conflicts?.length) s.conflict = true;
      }
    }
    return out;
  }

  // How each agent's work holds up, overall and by task type.
  scoreboard(projectKey, { since } = {}) {
    const project = this.kanban.projectRow(projectKey);
    const from = text(since, 'since', { max: 40 }) || '';
    const submissions = this.submissions(project.id, from);
    const escaped = this.q(
      `SELECT b.caused_by_id AS task_id, COUNT(*) AS n, COUNT(CASE WHEN b.no_cause = 'older' THEN 1 END) AS older FROM tasks b WHERE b.project_id = ? AND b.type = 'bug' AND b.created_at >= ? GROUP BY b.caused_by_id`,
    ).all(project.id, from);
    // Bugs, but none says where it came from: how many got past a review isn't known.
    const unrecorded = escaped.length > 0 && escaped.every((e) => e.task_id === null && !e.older);
    const escapes = new Map(escaped.map((e) => [e.task_id, e.n]));
    const agents = new Map();
    const entry = (name) => {
      const id = name.toLowerCase();
      if (!agents.has(id)) agents.set(id, { agent: name, submissions: [], reviews: [] });
      return agents.get(id);
    };
    for (const s of submissions) {
      entry(s.agent).submissions.push(s);
      if (s.reviewer) entry(s.reviewer).reviews.push(s);
    }
    const usage = this.q(
      `SELECT agent, SUM(input_tokens + output_tokens) AS tokens, SUM(cost_usd) AS cost_usd, COUNT(*) AS turns FROM usage_reports
       WHERE project_id = ? AND created_at >= ? GROUP BY LOWER(agent)`,
    ).all(project.id, from);
    for (const u of usage) entry(u.agent).usage = u;

    const tally = (list) => {
      const settled = list.filter((s) => s.outcome);
      const first = settled.filter((s) => s.first);
      const passed = settled.filter((s) => s.outcome === 'passed');
      return {
        submissions: list.length,
        accepted: passed.length,
        first_pass_rate: rate(first.filter((s) => s.outcome === 'passed').length, first.length),
        acceptance_rate: rate(passed.length, settled.length),
        returned_by_runner: settled.filter((s) => s.by === 'runner').length,
        returned_by_review: settled.filter((s) => s.by === 'review' && s.outcome === 'returned').length,
        failed_merges: settled.filter((s) => s.by === 'merge').length,
        false_claims: settled.filter((s) => s.false_claim).length,
        escaped_bugs: unrecorded ? null : [...new Set(passed.map((s) => s.task_id))].reduce((n, id) => n + (escapes.get(id) ?? 0), 0),
        median_minutes: ((m) => (m === null ? null : Math.round(m * 10) / 10))(median(list.map((s) => s.minutes).filter((m) => m !== null))),
      };
    };
    const rows = [...agents.values()].map((a) => {
      const work = tally(a.submissions);
      const cost = Math.round((a.usage?.cost_usd ?? 0) * 1e4) / 1e4;
      return {
        agent: a.agent,
        provider: this.providerOf(project.id, a.agent),
        ...work,
        reviews: a.reviews.length,
        // Accepted work that then broke the merge or came back as a bug: the review missed something.
        missed_in_review: a.reviews.filter((s) => (s.by === 'merge' && !s.conflict) || (s.outcome === 'passed' && escapes.has(s.task_id))).length,
        tokens: a.usage?.tokens ?? 0,
        cost_usd: cost,
        cost_per_accepted: work.accepted && cost ? Math.round((cost / work.accepted) * 1e4) / 1e4 : null,
        by_type: Object.fromEntries(
          [...new Set(a.submissions.map((s) => s.type))].map((type) => [type, tally(a.submissions.filter((s) => s.type === type))]),
        ),
      };
    });
    rows.sort((a, b) => b.accepted - a.accepted || (b.first_pass_rate ?? 0) - (a.first_pass_rate ?? 0) || a.agent.localeCompare(b.agent));
    return { project: project.key, since: from || null, min_samples: MIN_SAMPLES, agents: rows };
  }

  // ----------------------------------------------------------------- pace

  // How much of the work that was finished from one time to another repaired what the lead had finished shortly before, and how fast tasks get
  // finished (D-044): {finished, repairs, share, unknown, hours, per_hour, repaired}. repairs: finished tasks whose cause was itself finished in
  // the seven days before. unknown: finished bugs that don't say where they came from, so the share can be higher. repaired: the task numbers of the
  // repairs. Only the time counts in which the lead ran and the computer was awake: a rest does, since the lead ran, and a pause doesn't. Nor
  // does what somebody finished meanwhile count for the rate.
  pace(projectId, from, until) {
    const tasks = this.q(
      `SELECT t.number, t.type, t.completed_at AS at, t.no_cause, c.id AS cause, COALESCE(
         (SELECT MAX(a.created_at) FROM activity a WHERE a.task_id = c.id AND a.created_at <= t.completed_at AND json_extract(a.detail, '$.changes.status[1]') = 'done'), c.completed_at) AS cause_at
       FROM tasks t LEFT JOIN tasks c ON c.id = t.caused_by_id
       WHERE t.project_id = ? AND t.type <> 'epic' AND t.status = 'done' AND t.completed_at >= ? AND t.completed_at < ? ORDER BY t.completed_at, t.id`,
    ).all(projectId, from, until);
    const repaired = tasks.filter((t) => t.cause_at && t.cause_at <= t.at && Date.parse(t.at) - Date.parse(t.cause_at) <= RECENT_MS);
    const ran = this.kanban.updates.ranIn(projectId, from, until);
    const hours = ran.reduce((ms, [a, b]) => ms + this.kanban.awake.between(a, b), 0) / HOUR;
    const meanwhile = tasks.filter((t) => ran.some(([a, b]) => Date.parse(t.at) >= a && Date.parse(t.at) <= b)).length;
    return {
      finished: tasks.length,
      repairs: repaired.length,
      share: rate(repaired.length, tasks.length),
      unknown: tasks.filter((t) => t.type === 'bug' && !t.cause && t.no_cause !== 'older').length,
      hours: Math.round(hours * 10) / 10,
      // In less than an hour, one task more or less would change it too much.
      per_hour: hours >= 1 ? Number((meanwhile / hours).toFixed(meanwhile < hours ? 2 : 1)) : null,
      repaired: repaired.map((t) => t.number),
    };
  }

  // ---------------------------------------------------------------- routing

  // Acceptance rates for routing: (agent, type) -> 0..1, or null until there are enough samples.
  records(projectId) {
    const counts = new Map();
    for (const s of this.submissions(projectId)) {
      if (!s.outcome) continue;
      const id = `${s.agent.toLowerCase()} ${s.type}`;
      const c = counts.get(id) ?? { good: 0, n: 0 };
      c.n++;
      if (s.outcome === 'passed') c.good++;
      counts.set(id, c);
    }
    return (agent, type) => {
      const c = counts.get(`${agent.toLowerCase()} ${type}`);
      return c && c.n >= MIN_SAMPLES ? (c.good + 1) / (c.n + 2) : null;
    };
  }

  // Picks this agent's task among candidates in board order. Priority always comes first: only tasks of the
  // top candidate's priority compete. Among those it takes the one where it beats its partners by the
  // most, so each kind of work drifts to whoever does it best, and nobody is ever left without work.
  pick(projectId, agent, candidates, partners) {
    const [top] = candidates;
    const level = candidates.filter((c) => c.priority === top?.priority);
    if (level.length < 2 || !partners.length) return top;
    const record = this.records(projectId);
    const edge = (type) => {
      const mine = record(agent, type);
      const theirs = partners.map((p) => record(p, type)).filter((r) => r !== null);
      return mine === null || !theirs.length ? 0 : mine - Math.max(...theirs);
    };
    const edges = new Map([...new Set(level.map((c) => c.type))].map((type) => [type, edge(type)]));
    // Small differences are noise; board order decides those.
    return level.reduce((best, c) => (edges.get(c.type) - edges.get(best.type) > 0.05 ? c : best), top);
  }
}

// {agent, roles, provider?}: the optional provider of a loop participant.
export const normProvider = (value, field) => {
  const p = text(value, field, { max: 60 });
  return p ? p.toLowerCase() : null;
};
