// When a lead rests, what it may spend in a day or a week, and which agents are out of usage (KB-98). Sections 3 and 8 of
// docs/design/lead.md. A lead has no finish line, so resting is its normal end of a cycle. Everything here is in the database, so a
// restart of the board changes nothing.
import { periodOf } from './calendar.js';
import { ApiError, CANT_WORK, agentName, now, oneOf, requireAgent, same, text } from './validate.js';

const HOUR = 60 * 60_000;
// With nothing worth doing: this long, and twice as long each further time in a row.
const FIRST_REST_MS = 6 * HOUR;
const LONGEST_REST_MS = 48 * HOUR;
// When nobody could look at all, trying again soon costs little.
const FAILED_REST_MS = HOUR;
// A turn counts for this long at most, so that an agent that vanished doesn't use up the budget.
const MAX_TURN_MS = 4 * HOUR;
// An agent can't be out of usage for longer than this: a time beyond it was read wrongly.
const MAX_OUT_MS = 14 * 24 * HOUR;
// What is on the record of an agent that got a turn and gave it back, without anything done.
const NOTHING_DONE = ['claimed', 'review_claimed', 'resumed', 'commented', 'checkpoint_set', 'released', 'review_released', 'plan_released', 'loop_out_of_usage'];

export const PERIODS = ['day', 'week'];
export const BUDGET_FIELDS = ['budget_minutes', 'budget_tokens', 'budget_cost_usd', 'budget_period', 'time_zone'];
// The limits that a person gave a loop. An agent can change a loop's limits too, so the board keeps these apart: an agent CLI that pays per use
// only works while the lead keeps to one of them (loop-bridge.js). said: what this request of theirs names, and only that becomes theirs.
// run: the run that the loop is in. starts: their request began it, so their limits for a whole run are for this one.
const LIMIT_FIELDS = ['budget_minutes', 'budget_tokens', 'budget_cost_usd', 'max_minutes', 'max_tokens', 'max_cost_usd'];
export function personLimits(had, said, config, run, { starts = false } = {}) {
  const named = LIMIT_FIELDS.filter((f) => said[f] !== undefined);
  const next = { ...had };
  for (const f of named) config[f] > 0 ? (next[f] = config[f]) : delete next[f];
  // A new number for a day or week counts per the days that the loop has now, which is what whoever gave it saw.
  const budget = named.some((f) => f.startsWith('budget_'));
  const day = (f) => (!had?.budget_period || budget || said[f] !== undefined ? config[f] : had[f]);
  const days = { budget_period: day('budget_period'), time_zone: day('time_zone') };
  // Where an agent changed those days, another limit of theirs doesn't move along if that would let more be used: per day instead of per week,
  // or days that begin elsewhere.
  const moved = (f) => had?.budget_period && said[f] === undefined && had[f] !== days[f];
  if (budget && (moved('time_zone') || (moved('budget_period') && days.budget_period !== 'week'))) {
    for (const f of LIMIT_FIELDS) if (f.startsWith('budget_') && !named.includes(f)) delete next[f];
  }
  if (!LIMIT_FIELDS.some((f) => next[f])) return undefined;
  const anew = starts || !had || named.some((f) => f.startsWith('max_'));
  return { ...next, ...days, run: anew ? run : had.run };
}
export const clock = (value) => `${new Date(value).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
// The parts of a turn that count, as [from, to] in ms: while the machine was awake, up to the most that one turn can count for. A turn
// that runs on has no end yet, and is given the end that it is looked at.
function partsOf({ started_at: started, naps }, end) {
  const parts = [];
  let [at, left] = [Date.parse(started), MAX_TURN_MS];
  const add = (to) => {
    const ms = Math.min(to - at, left);
    if (ms > 0) parts.push([at, at + ms]);
    left -= Math.max(0, ms);
  };
  for (const [from, to] of JSON.parse(naps).sort((a, b) => a[0] - b[0])) {
    add(Math.min(from, end));
    at = Math.max(at, to);
  }
  add(end);
  return parts;
}
const plural = (n, one) => `${n} ${n === 1 ? one : `${one}s`}`;

// Why an agent can't work for now, in words.
function sayOne({ agent, why = 'usage', until, reason, fix }) {
  const again = `It is tried again at about ${clock(until)}`;
  if (why === 'usage') return `${agent} is out of usage until about ${clock(until)}${fix ? `. To go on sooner: ${fix}` : ''}`;
  if (why === 'asking') return `${agent} stopped at a question before it started, and goes on once somebody has answered it${fix ? `: ${fix}` : ''}`;
  if (why === 'signed_out') return `${agent} is signed out, and goes on once somebody signs in${fix ? `: ${fix}` : ''}`;
  if (why === 'offline') return `${agent} has no connection. ${again}`;
  if (why === 'missing') return `${agent} can't be started${fix ? `: ${fix}` : ''}. ${again}`;
  if (why === 'uncapped') return `${agent} may cost money with each use, and the lead has no limit from a person that it could keep to${fix ? `: ${fix}` : ''}`;
  if (why === 'refused') return `${agent} isn't started${reason ? `: ${reason.replace(/\.$/, '')}` : ''}${fix ? `. To put that right: ${fix}` : ''}`;
  return `${agent} can't work now${reason ? ` (${reason.replace(/\.$/, '')})` : ''}. ${again}`;
}

export class Rests {
  constructor(kanban) {
    this.kanban = kanban;
  }

  q(sql) {
    return this.kanban.q(sql);
  }

  // ------------------------------------------------------------- the record

  active(projectId, why) {
    return this.q('SELECT * FROM lead_rests WHERE project_id = ? AND why = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1').get(projectId, why) ?? null;
  }

  last(projectId, why) {
    return this.q('SELECT * FROM lead_rests WHERE project_id = ? AND why = ? ORDER BY id DESC LIMIT 1').get(projectId, why) ?? null;
  }

  // Starts a rest, or moves the end of the one of its kind that is under way. In a tx.
  start(project, why, { note, until, cycle = 0, inARow = 1 }, ts) {
    const open = this.active(project.id, why);
    if (open) {
      if (open.until !== until || open.note !== note) this.q('UPDATE lead_rests SET until = ?, note = ? WHERE id = ?').run(until, note, open.id);
      return this.active(project.id, why);
    }
    this.q('INSERT INTO lead_rests (project_id, why, note, cycle, in_a_row, started_at, until) VALUES (?, ?, ?, ?, ?, ?, ?)').run(project.id, why, note, cycle, inARow, ts, until);
    this.kanban.log(project.id, null, null, 'system', 'loop_resting', { why, note: note.slice(0, 300), until });
    this.kanban.emit('lead.updated', project.key, null, { actor: 'system' });
    return this.active(project.id, why);
  }

  // turn_id marks where the next round of looks starts.
  end(row, how, ts) {
    this.q('UPDATE lead_rests SET ended_at = ?, end_note = ?, turn_id = (SELECT COALESCE(MAX(id), 0) FROM lead_turns WHERE project_id = ?) WHERE id = ?').run(ts, how, row.project_id, row.id);
  }

  format(row) {
    return row && { why: row.why, note: row.note, since: row.started_at, until: row.until, ...(row.why === 'nothing' && { in_a_row: row.in_a_row }) };
  }

  // The rest that holds everybody up now. One for a budget or for usage goes before one for want of ideas.
  current(projectId) {
    return ['budget', 'usage', 'nothing'].map((why) => this.active(projectId, why)).find((r) => r && Date.parse(r.until) > Date.now()) ?? null;
  }

  say(row) {
    const wake = row.why === 'nothing' ? ' New evidence starts it again: add a finding, or put work in To Do.' : row.why === 'budget' ? ' A higher budget ends the rest.' : '';
    return `Resting until ${clock(row.until)}. ${row.note}${wake}`;
  }

  // ------------------------------------------------------------- nothing worth doing

  // Which cycle a new turn belongs to. A cycle is over once a choice is made, or once a rest follows because there was nothing to choose.
  closed(projectId) {
    return this.q(
      `SELECT MAX(COALESCE((SELECT MAX(cycle) FROM lead_turns WHERE project_id = ? AND kind = 'choose' AND status = 'done' AND json_extract(about, '$.bet') IS NULL), 0),
         COALESCE((SELECT MAX(cycle) FROM lead_rests WHERE project_id = ? AND why = 'nothing'), 0)) AS n`,
    ).get(projectId, projectId).n;
  }

  cycleOf(projectId, about) {
    const closed = this.closed(projectId);
    return about.bet ? Math.max(1, closed) : closed + 1;
  }

  // Ends a rest for want of ideas whose reason is gone: its time is up, somebody changed the brief or asked for it, or something was chosen
  // after all. In a tx.
  settle(project, loop, ts) {
    const rest = this.active(project.id, 'nothing');
    if (!rest) return;
    const choice = this.kanban.bets.lastTurn(project.id, 'done');
    const chosen = choice && choice.started_at >= rest.started_at && !JSON.parse(choice.answer).nothing;
    const brief = this.q('SELECT 1 FROM briefs WHERE project_id = ? AND by_person = 1 AND updated_at > ? LIMIT 1').get(project.id, rest.started_at);
    if (chosen) this.end(rest, 'chose', ts);
    else if (Date.parse(rest.until) <= Date.now()) this.end(rest, 'over', ts);
    else if (brief) this.end(rest, 'brief', ts);
    else if (loop.resumed_at > rest.started_at) this.end(rest, 'asked', ts);
  }

  // A person wants it to look again now. In a tx.
  wake(project, ts) {
    const rest = this.active(project.id, 'nothing');
    if (rest) this.end(rest, 'asked', ts);
  }

  rest(project, { note, cycle, base = FIRST_REST_MS }, ts) {
    const last = this.last(project.id, 'nothing');
    // Work that was finished since the last rest is a reason to believe in the next round again.
    const worked = !last || this.q("SELECT 1 FROM tasks WHERE project_id = ? AND type <> 'epic' AND status = 'done' AND completed_at > ? LIMIT 1").get(project.id, last.started_at);
    const inARow = worked ? 1 : last.in_a_row + 1;
    const ms = Math.min(LONGEST_REST_MS, base * 2 ** Math.min(inARow - 1, 10));
    return this.start(project, 'nothing', { note, cycle: Math.max(1, cycle), inARow, until: new Date(Date.parse(ts) + ms).toISOString() }, ts);
  }

  // When nothing of what the last choice picked got through, the next round would go the same way, at full price. So it rests first. In a tx.
  afterFruitless(project, ts) {
    const choice = this.kanban.bets.lastTurn(project.id, 'done');
    if (!choice || this.active(project.id, 'nothing')) return;
    const last = this.last(project.id, 'nothing');
    if (last && last.started_at >= choice.ended_at) return;
    const { nothing, later, result } = JSON.parse(choice.answer);
    if (nothing || later) return;
    const bets = (result?.bets ?? []).map((ref) => ({ ref, state: this.kanban.bets.row(project.id, ref).state }));
    // One that is still being built or checked can still come through.
    const fixes = (result?.fixes ?? []).map((key) => {
      const status = this.q('SELECT status FROM tasks WHERE project_id = ? AND number = ?').get(project.id, Number(key.split('-')[1]))?.status ?? 'backlog';
      return { ref: key, state: status === 'backlog' ? 'not finished' : status };
    });
    const all = [...bets, ...fixes];
    if (!all.length || all.some((x) => !['dropped', 'stopped', 'not finished'].includes(x.state))) return;
    this.rest(project, { note: `Nothing of the last choice came through: ${all.map((x) => `${x.ref} was ${x.state}`).join(', ')}.`, cycle: choice.cycle }, ts);
  }

  // Every look is taken, every finding is checked, and there is nothing that a choice hasn't seen. In a tx.
  forWantOfIdeas(project, looks, ts) {
    if (this.active(project.id, 'nothing')) return;
    const round = this.kanban.looks.round(project.id);
    const closed = this.closed(project.id);
    const nothing = !round.rested && round.choice && JSON.parse(round.choice.answer).nothing;
    if (nothing) {
      this.rest(project, { note: `Nothing was worth building: ${nothing}`, cycle: closed }, ts);
      return;
    }
    const failed = [...round.failed(true), ...round.failed(false)];
    const late = this.kanban.looks.uncheckedFor(project, JSON.parse(this.kanban.loopRow(project.id).participants));
    if (round.done.length) this.rest(project, { note: `It looked ${plural(round.done.length, 'time')} and found nothing new that holds up.${late && ` ${late}`}`, cycle: closed + 1 }, ts);
    else if (failed.length || round.offline) this.rest(project, { note: `Looking for evidence came to nothing: ${failed.at(-1)?.note ?? 'no page opened'}.`, cycle: closed + 1, base: FAILED_REST_MS }, ts);
    else if (!looks) this.rest(project, { note: "The brief is ready, and there is no checked finding that it hasn't chosen from yet. It is set to look for none itself.", cycle: closed + 1 }, ts);
    // Otherwise nobody here can look, and that isn't a rest: lead.waiting says what is missing.
  }

  // ------------------------------------------------------------- budgets

  // What the lead has used of its day or week: {period, from, until, minutes, tokens, cached_tokens, cost_usd}. Minutes are those of the
  // agents' turns. cached_tokens, which cost a fraction, are only told: no budget counts them.
  spent(projectId, config) {
    const { from, until } = periodOf(config.budget_period, new Date(), config.time_zone);
    const { tokens, cached_tokens, cost_usd } = this.kanban.scores.spent('project_id = ? AND created_at >= ?', projectId, from);
    return { period: config.budget_period, from, until, minutes: Math.round(this.minutesOfTurns(projectId, from) * 10) / 10, tokens, cached_tokens, cost_usd };
  }

  // Minutes that the agents' turns took from one moment on, up to another one or now. agents: only the turns of these. without: times that don't
  // count, as [from, to] in ms, none of which overlap. A turn that was on when the lead's program was killed has no end until its agent is back.
  minutesOfTurns(projectId, from, until = null, agents = null, without = []) {
    const at = Date.now();
    const [first, last] = [Date.parse(from), until ? Date.parse(until) : at];
    const ms = this.q('SELECT agent, started_at, ended_at, naps FROM lead_clock WHERE project_id = ? AND (ended_at IS NULL OR ended_at >= ?)')
      .all(projectId, from)
      .filter((t) => !agents || agents.some((name) => same(name, t.agent)))
      .flatMap((t) => partsOf(t, t.ended_at ? Date.parse(t.ended_at) : at))
      .map(([a, b]) => [Math.max(a, first), Math.min(b, last)])
      .filter(([a, b]) => b > a)
      .reduce((sum, [a, b]) => sum + b - a - without.reduce((n, [c, d]) => n + Math.max(0, Math.min(b, d) - Math.max(a, c)), 0), 0);
    return ms / 60_000;
  }

  // The rest that a used-up budget asks for, or null. It ends with the period, or with a higher budget. In a tx.
  forBudget(project, config, ts) {
    const { budget_minutes: minutes, budget_tokens: tokens, budget_cost_usd: cost } = config;
    let over = '';
    let until = '';
    if (minutes || tokens || cost) {
      const spent = this.spent(project.id, config);
      until = spent.until;
      if (minutes && spent.minutes >= minutes) over = `${Math.floor(spent.minutes)} of ${minutes} minutes (budget_minutes)`;
      else if (tokens && spent.tokens >= tokens) over = `${spent.tokens} of ${tokens} tokens (budget_tokens)`;
      else if (cost && spent.cost_usd >= cost) over = `$${spent.cost_usd.toFixed(2)} of $${cost} (budget_cost_usd)`;
    }
    if (over) return this.start(project, 'budget', { note: `The budget of this ${config.budget_period} is used up: ${over}.`, until }, ts);
    const rest = this.active(project.id, 'budget');
    if (rest) this.end(rest, 'over', ts);
    return null;
  }

  // An agent asks for its next turn: its last one is over, and it isn't out of usage. In a tx.
  asks(project, loop, name, ts) {
    const out = JSON.parse(loop.out_of_usage);
    const mine = out[name.toLowerCase()];
    if (mine) {
      // Whether it can work shows in the turn that it gets now. If that comes to nothing again, it was away all the time (since, see cantWork).
      if (mine.until && mine.since) out[name.toLowerCase()] = { since: mine.since };
      else delete out[name.toLowerCase()];
      this.q('UPDATE project_loops SET out_of_usage = ? WHERE project_id = ?').run(JSON.stringify(out), project.id);
    }
    const rest = this.active(project.id, 'usage');
    if (rest) this.end(rest, 'over', ts);
  }

  startClock(project, name, action, ts) {
    const seat = JSON.parse(this.kanban.loopRow(project.id)?.participants ?? '[]').find((p) => same(p.agent, name));
    this.q('INSERT INTO lead_clock (project_id, agent, action, started_at, cli, model) VALUES (?, ?, ?, ?, ?, ?)').run(project.id, name, action, ts, seat?.cli ?? null, seat?.model ?? null);
  }

  // The machine slept, or the board wasn't running: no turn used that time.
  slept(nap) {
    this.q("UPDATE lead_clock SET naps = json_insert(naps, '$[#]', json_array(?, ?)) WHERE ended_at IS NULL").run(nap.from, nap.to);
  }

  stopClock(projectId, name, ts) {
    this.q('UPDATE lead_clock SET ended_at = ? WHERE project_id = ? AND ended_at IS NULL AND LOWER(agent) = LOWER(?)').run(ts, projectId, name);
  }

  // Since when the lead could have gone on by itself, for one that is stuck: not while it rested because of a budget or usage, nor while an
  // agent was busy with one of its turns, which can bring new work. planners are the agents that could clear what is in the way, if one could:
  // not while one of them couldn't work, or was at work. May be in the future.
  couldGoOnSince(project, loop, planners) {
    const { rested } = this.q("SELECT MAX(COALESCE(ended_at, until)) AS rested FROM lead_rests WHERE project_id = ? AND why IN ('budget', 'usage')").get(project.id);
    const out = JSON.parse(loop.out_of_usage);
    const busy = planners.map((p) => {
      const turn = this.q('SELECT started_at, ended_at, naps FROM lead_clock WHERE project_id = ? AND LOWER(agent) = LOWER(?) ORDER BY id DESC LIMIT 1').get(project.id, p.agent);
      return Math.max(Date.parse(out[p.agent.toLowerCase()]?.until ?? 0), turn ? (turn.ended_at ? Date.parse(turn.ended_at) : partsOf(turn, Infinity).at(-1)[1]) : 0);
    });
    const { turned } = this.q('SELECT MAX(COALESCE(ended_at, ?)) AS turned FROM lead_turns WHERE project_id = ?').get(now(), project.id);
    return Math.max(Date.parse(rested ?? 0), Date.parse(turned ?? 0), ...busy);
  }

  // ------------------------------------------------------------- usage

  // The participants of a loop that said they can't work for now: [{agent, until, why, reason, fix?}]. Mostly they are out of usage.
  outOfUsage(loop) {
    const out = JSON.parse(loop?.out_of_usage ?? '{}');
    return JSON.parse(loop?.participants ?? '[]')
      .map((p) => ({ agent: p.agent, why: 'usage', ...out[p.agent.toLowerCase()] }))
      .filter((o) => o.until && Date.parse(o.until) > Date.now())
      .map(({ since, ...o }) => o);
  }

  // For how long (ms) `agent` can't work altogether: from when it said so first, however often it tried in vain since, until it is due back. The
  // machine's sleep doesn't count, nor do its turns: one that ran for an hour and then hit a limit was at work. 0 when it isn't out.
  outFor(loop, agent) {
    const { until, since } = JSON.parse(loop.out_of_usage)[agent.toLowerCase()] ?? {};
    const left = until ? Date.parse(until) - Date.now() : 0;
    if (left <= 0 || !since) return Math.max(0, left);
    return left + Math.max(0, this.kanban.awake.since(since) - this.minutesOfTurns(loop.project_id, since, null, [agent]) * 60_000);
  }

  // Whether `agent` got anything done after a time: it answered a turn of the lead, or did something on the board, like submitting a task.
  didAnything(projectId, agent, after) {
    return Boolean(
      this.q("SELECT 1 FROM lead_turns WHERE project_id = ? AND LOWER(agent) = LOWER(?) AND status = 'done' AND ended_at > ? LIMIT 1").get(projectId, agent, after) ??
        this.q('SELECT 1 FROM activity WHERE project_id = ? AND LOWER(actor) = LOWER(?) AND created_at > ? AND action NOT IN (SELECT value FROM json_each(?)) LIMIT 1').get(projectId, agent, after, JSON.stringify(NOTHING_DONE)),
    );
  }

  sayOut(loop) {
    const out = this.outOfUsage(loop);
    return out.length ? ` ${out.map(sayOne).join('. ')}.` : '';
  }

  // Keeps why an agent can't work now, and lets the lead rest when none can. Returns all that can't. In a tx.
  cantWork(project, loop, name, { until, why, reason, fix }, ts) {
    const known = JSON.parse(loop.out_of_usage)[name.toLowerCase()];
    // Tries that came to nothing are part of one long absence. Once it got something done in between, this is a new one.
    const since = known?.since && !this.didAnything(project.id, name, known.since) ? known.since : ts;
    this.q('UPDATE project_loops SET out_of_usage = ? WHERE project_id = ?').run(JSON.stringify({ ...JSON.parse(loop.out_of_usage), [name.toLowerCase()]: { until, why, reason, ...(fix && { fix }), since } }), project.id);
    // Tried again and still the same: said once.
    if ((known?.why ?? 'usage') !== why || (why === 'usage' && known?.until !== until) || (why === 'refused' && known?.reason !== reason)) {
      this.kanban.log(project.id, null, null, name, 'loop_out_of_usage', { until, ...(why !== 'usage' && { why }), ...(reason && { reason }), ...(fix && { fix }) });
    }
    const others = this.outOfUsage(this.kanban.loopRow(project.id));
    // One that only does the final review of a round (final) can't go on alone.
    const working = JSON.parse(loop.participants).filter((p) => p.roles.join() !== 'final');
    if (loop.status === 'running' && this.kanban.loopConfig(loop).mode === 'lead' && working.every((p) => others.some((o) => same(o.agent, p.agent)))) {
      const first = others.map((o) => o.until).sort()[0];
      this.start(project, 'usage', { note: others.every((o) => o.why === 'usage') ? `Every agent is out of usage: ${others.map((o) => `${o.agent} until about ${clock(o.until)}`).join(', ')}.` : `No agent can work now. ${others.map(sayOne).join('. ')}.`, until: first }, ts);
    }
    return others;
  }

  // An agent's worker says that its CLI is out of usage until about then, or can't work for another reason (why), and what a person can do
  // about it (fix). The next time the agent asks for a turn, it is back.
  report(projectKey, input = {}, actor) {
    const name = requireAgent(agentName(input.agent) ?? actor);
    const until = Date.parse(text(input.until, 'until', { max: 40, required: true }));
    if (!(until > Date.now() - HOUR) || until > Date.now() + MAX_OUT_MS) throw new ApiError(400, 'until must be a time within the next 14 days, like 2026-12-24T11:28:00Z');
    const reason = text(input.reason, 'reason', { max: 300 }) || '';
    const why = input.why ? oneOf(input.why, CANT_WORK, 'why') : 'usage';
    const fix = text(input.fix, 'fix', { max: 300 }) || '';
    const out = this.kanban.tx(() => {
      const project = this.kanban.projectRow(projectKey);
      const loop = this.kanban.loopRow(project.id);
      const participants = JSON.parse(loop?.participants ?? '[]');
      if (!participants.some((p) => same(p.agent, name))) throw new ApiError(409, `"${name}" is not a participant of the ${project.key} loop`);
      this.stopClock(project.id, name, now());
      const others = this.cantWork(project, loop, name, { until: new Date(until).toISOString(), why, reason, fix }, now());
      return { project: project.key, out_of_usage: others.map(({ agent, until: at, why: w }) => ({ agent, until: at, why: w })) };
    });
    this.kanban.emit('loop.updated', out.project, null, { actor: name });
    return out;
  }
}
