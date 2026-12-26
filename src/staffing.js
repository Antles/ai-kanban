// The lead decides its own team (KB-157): how many agents, on which CLI and model, with which roles. docs/design/lead.md, section 8. The board
// sees when the team doesn't fit, gives one agent that plans the facts, applies what it answers, and later looks whether the change brought
// what it was meant to. One that didn't is taken back. What keeps money, reviews and permissions safe is checked here, not left to the answer.
import { roundsOf } from './rounds.js';
import { PAYS_NOTHING_MORE, seatWords } from './team-words.js';
import { ApiError, obj, prose, same, text } from './validate.js';
import { line } from './findings.js';

const MINUTE = 60_000;
// These only say when the lead is asked, never what it has to answer. Something has to last this long to say that the team doesn't fit:
// between two turns an agent always waits for a moment.
export const SETTLE_MS = 10 * MINUTE;
// The same as DOWN_LOAD_PER_CPU in scripts/runner-scale.js: above it the runner takes fewer checks at once.
const LOAD_PER_CPU = 4.5;
// Turns or submissions of one agent in a row that came to nothing.
const FAILS = 3;
// A turn that decides and fails this often in a row is tried again only after a while, so that the planner gets to other work.
const MAX_FAILURES = 2;
const TRY_AGAIN_MS = 60 * MINUTE;
const BUDGET_NEAR = 0.8;
// Against a broken answer only: how long a change may run before it is looked at, and how many agents there can be (as normParticipants has it).
const LEAST_CHECK = 5;
const MOST_CHECK = 7 * 24 * 60;
const MOST_SEATS = 20;
// Kept of the past: changes, and samples of the computer's load.
const KEEP_CHANGES = 20;
const KEEP_LOAD = 600;
const LOAD_EVERY_MS = MINUTE;
const FACTS_WINDOW_MS = 24 * 60 * MINUTE;
const NOW_WINDOW_MS = 60 * MINUTE;
// Nothing finished for a few minutes may be chance. After so much time to work, it counts against a change.
const STILL_MS = 60 * MINUTE;
// While an agent has been building one task for so long, that may be why nothing else is finished: then it takes longer to count.
const LONG_TASK_MS = 30 * MINUTE;
const STILL_AT_A_LONG_TASK_MS = 4 * 60 * MINUTE;
// How long the same team isn't tried again for the same reasons.
const NOT_AGAIN_MS = 24 * 60 * MINUTE;
// A signal of this kind says that nobody who can work now has a role: the lead stands still, or soon will.
const NOBODY = 'nobody:';
const WHY_ANOTHER = '. Nobody accepts their own work, so it takes another agent that reviews';
const RESERVED = ['director', 'human', 'system', 'runner', 'anonymous'];
// What an agent's worker says when a tool was refused (deniedIn in scripts/agents.js). That is about the CLI's permissions on the computer,
// and says nothing about the model.
const REFUSED = /it stopped because (.+?) (?:was|were) refused|as happens when a command is refused/;

const round = (n, places = 2) => Math.round(n * 10 ** places) / 10 ** places;
const average = (list) => (list.length ? round(list.reduce((a, b) => a + b, 0) / list.length) : null);
const iso = (ms) => new Date(ms).toISOString();
const seatsInWords = (list) => list.map(seatWords).sort().join(', ');
// The same agents under other names are the same team.
const kindOf = (list) => list.map((p) => `${p.cli}:${p.model ?? ''}:${[...p.roles].sort()}`).sort().join();
// The seats of the program that are there to work all the time. One that only does the final review of a round waits for the next one.
const workers = (seats) => seats.filter((p) => p.cli && p.roles.join() !== 'final');

// What a change can be expected to bring. better: which way is better.
export const MEASURES = {
  done_per_hour: { better: 'higher', is: 'tasks finished per hour' },
  review_wait_minutes: { better: 'lower', is: 'minutes from handing in until a review, also of what still waits' },
  check_wait_minutes: { better: 'lower', is: 'minutes from handing in until the runner has checked it, also of what still waits' },
  accepted_first_round: { better: 'higher', is: 'share of tasks that were accepted the first time' },
  failed_turns: { better: 'lower', is: 'share of turns that came to nothing, without those that a missing permission caused' },
  idle_share: { better: 'lower', is: 'share of their time in which the agents had no turn' },
  load_per_cpu: { better: 'lower', is: 'load of the computer per CPU' },
  agent_minutes_per_done_task: { better: 'lower', is: 'minutes of agents’ turns for each finished task' },
  tokens_per_done_task: { better: 'lower', is: 'tokens for each finished task' },
};

export const TEAM_TURNS = {
  staff: {
    role: 'plan',
    doing: () => 'deciding who works in the team',
    needs: () => 'read',
    folder: () => [],
    question: () => 'Does the team fit the work? If not, who should be in it?',
    guidance: () =>
      'You decide how many agents work, on which CLI and model, and with which roles: more builders while much is ready, a stronger model for a hard task, a cheaper one for small fixes, or another company’s model to challenge and review. ' +
      '"why_now" says what shows that the team may not fit. "team_now", "time", "record", "computer", "usage" and "clis" have what was measured here. Where something says that it isn’t known, don’t assume it. ' +
      'To change the team, give all the agents that the lead’s program runs in "agents", also those that stay as they are (agents that somebody opens themselves are left alone, and you don’t list them), say in "why" why, and in "expects" what it should bring: one of "measures", and after how many minutes to look. The board measures the same length of time before and after, without time in which the lead couldn’t work (asleep, paused, its window closed, out of usage), and takes the change back if the number didn’t get better. ' +
      'To leave the team as it is, say why in "keep" and leave the rest out. Look at "changes" first: don’t try again what was taken back, unless what it was tried on has changed. ' +
      'Take on only a CLI and a model that "clis" lists as ready. One that costs money for each use only works once a person has set a limit, so you can’t add it without one. Keep to what the brief rules out under off_limits. ' +
      'Nobody accepts their own work, so whoever builds needs another agent that reviews. An agent with the role final only reviews finished rounds, as a whole, before they go to the main branch, and is idle in between: list it too, as it takes one that built none of a round. An agent that is there and that you give no roles keeps its own. You can’t change what a CLI is allowed to do on the computer: if "held_back_by_permissions" costs a lot, say so to the person in your "why" or "keep". ' +
      'You change no files and run no commands.',
    format: () => ({
      why: 'What doesn’t fit, and why this team fits better',
      agents: [{ agent: 'a name', cli: 'claude', model: 'Leave out for the CLI’s own', roles: ['plan', 'implement', 'review'] }],
      expects: { measure: Object.keys(MEASURES).join(', '), check_after_minutes: 60 },
      keep: 'Instead of all the above, if the team stays as it is: why',
    }),
  },
};

export class Staffing {
  constructor(kanban) {
    this.kanban = kanban;
  }

  q(sql) {
    return this.kanban.q(sql);
  }

  of(projectId) {
    return this.kanban.leadTeam.of(this.kanban.loopRow(projectId));
  }

  save(projectId, patch) {
    this.kanban.leadTeam.save(projectId, { ...this.of(projectId), ...patch });
  }

  seatsOf(projectId) {
    return JSON.parse(this.kanban.loopRow(projectId)?.participants ?? '[]');
  }

  // ------------------------------------------------------------- what the program that runs the agents reports

  // host: {cpus, load_per_cpu, clis: [{cli, label, provider, state, models, pays}]}. In a tx.
  heard(projectId, host, ts) {
    if (host === undefined || host === null) return;
    const said = obj(host, 'host');
    const patch = {};
    const perCpu = Number(said.load_per_cpu);
    if (Number.isFinite(perCpu) && perCpu >= 0) {
      const had = this.of(projectId).load ?? [];
      if (!had.length || Date.parse(ts) - Date.parse(had.at(-1)[0]) >= LOAD_EVERY_MS) patch.load = [...had, [ts, round(perCpu)]].slice(-KEEP_LOAD);
      patch.computer = { cpus: Math.max(1, Math.trunc(Number(said.cpus)) || 1), load_per_cpu: round(perCpu), at: ts };
    }
    if (Array.isArray(said.clis)) {
      patch.inventory = said.clis.slice(0, 100).flatMap((c) => {
        const { cli, label, provider, state, models, pays, limits } = obj(c, 'host.clis');
        if (typeof cli !== 'string' || !cli) return [];
        return [{
          cli: line(cli, 64),
          ...(label && { label: line(label, 80) }),
          ...(provider && { provider: line(provider, 60) }),
          state: ['ready', 'signed_out', 'missing'].includes(state) ? state : 'missing',
          ...(Array.isArray(models) && { models: models.slice(0, 100).map((m) => line(m, 120)).filter(Boolean) }),
          pays: ['plan', 'use'].includes(pays) ? pays : 'unknown',
          ...(Array.isArray(limits) && { can_be_held_to: limits.slice(0, 5).map((l) => line(l, 20)) }),
        }];
      });
    }
    if (Object.keys(patch).length) this.save(projectId, patch);
  }

  // ------------------------------------------------------------- what shows that the team doesn't fit

  // {key: words} of what is so now.
  signalsNow(project) {
    const out = new Map();
    const id = project.id;
    const seats = this.seatsOf(id);
    const team = this.of(id);
    const { agents_that_build: builders, can_build_now: able, tasks, waiting_for: waits } = this.kanban.bets.team(id);
    if (tasks.unfinished && able > tasks.ready + tasks.being_built) out.set('agents_wait', `${able - tasks.ready - tasks.being_built} of ${builders} agents that build have nothing to build, while ${tasks.unfinished} tasks are unfinished`);
    if (tasks.ready > able) out.set('work_waits:build', `${tasks.ready} tasks are ready, and ${able} agents can build`);
    for (const stage of ['check', 'review', 'merge']) {
      if (waits[stage].longest_minutes >= SETTLE_MS / MINUTE) out.set(`work_waits:${stage}`, `${waits[stage].tasks} tasks wait for a ${stage}`);
    }
    const perCpu = this.loadSince(team, iso(Date.now() - SETTLE_MS));
    if (perCpu !== null && perCpu > LOAD_PER_CPU) out.set('overloaded', `the computer is overloaded: a load of ${perCpu} per CPU`);
    for (const o of this.kanban.rests.outOfUsage(this.kanban.loopRow(id))) out.set(`cant:${o.agent.toLowerCase()}`, `${o.agent} can't work now (${o.why})`);
    const submissions = this.kanban.scores.submissions(id);
    for (const [role, words] of Object.entries(this.stuck(project))) out.set(`${NOBODY}${role}`, words);
    for (const p of seats) if (this.failingInARow(id, p, submissions)) out.set(`fails:${p.agent.toLowerCase()}`, `the last ${FAILS} turns or submissions of ${p.agent} came to nothing`);
    const config = this.kanban.loopConfig(this.kanban.loopRow(id));
    if (config.budget_minutes || config.budget_tokens || config.budget_cost_usd) {
      const spent = this.kanban.rests.spent(id, config);
      const share = Math.max(...['minutes', 'tokens', 'cost_usd'].map((f) => (config[`budget_${f}`] ? spent[f] / config[`budget_${f}`] : 0)));
      if (share >= BUDGET_NEAR) out.set('usage_low', `${Math.round(share * 100)}% of the budget of this ${config.budget_period} is used`);
    }
    return out;
  }

  // Whether the last turns and submissions of an agent all came to nothing. A verdict counts for the submission of its own task, whatever
  // others did in between. Work that isn't judged yet says nothing, and neither does a return for a conflict with what landed meanwhile.
  // What the agent did on another CLI or model says nothing about the one that it has now.
  failingInARow(projectId, { agent, cli, model }, submissions) {
    const other = cli && this.q('SELECT MAX(COALESCE(ended_at, started_at)) AS at FROM lead_clock WHERE project_id = ? AND LOWER(agent) = LOWER(?) AND cli IS NOT NULL AND (cli <> ? OR model IS NOT ?)').get(projectId, agent, cli, model ?? null).at;
    const since = other || '';
    const judged = submissions.filter((s) => same(s.agent, agent) && s.at > since && s.outcome && !s.conflict).map((s) => ({ id: s.id, failed: s.outcome === 'returned' }));
    const stopped = this.q("SELECT id, detail FROM activity WHERE project_id = ? AND action = 'released' AND LOWER(actor) = LOWER(?) AND created_at > ? ORDER BY id DESC LIMIT 50").all(projectId, agent, since)
      .filter((e) => {
        const detail = JSON.parse(e.detail);
        return !detail.interrupted && /stopped without submitting/.test(detail.checkpoint ?? '') && !REFUSED.test(detail.checkpoint);
      })
      .map((e) => ({ id: e.id, failed: true }));
    const last = [...judged, ...stopped].sort((a, b) => b.id - a.id).slice(0, FAILS);
    return last.length >= FAILS && last.every((r) => r.failed);
  }

  // Which of what is so now has lasted long enough to count: {key: words}. Also keeps since when each is so. In a tx.
  watch(project, ts) {
    const found = this.signalsNow(project);
    const team = this.of(project.id);
    const since = Object.fromEntries([...found.keys()].map((key) => [key, team.signals?.[key] ?? ts]));
    // What was answered and is over now is new again if it comes back.
    const asked = (team.asked ?? []).filter((key) => found.has(key));
    this.save(project.id, { signals: since, asked });
    return new Map([...found].filter(([key]) => this.kanban.awake.since(since[key]) >= SETTLE_MS));
  }

  // What nobody of these could do: [{role, words}]. The rules of any team, also of the part of one that can work now.
  gaps(projectId, all) {
    const vendors = this.vendorsOf(projectId, all);
    const has = (role) => all.some((p) => p.roles.includes(role));
    return [
      ...(has('implement') ? [] : [{ role: 'implement', words: 'nobody would build' }]),
      ...all
        .filter((p) => p.roles.includes('implement') || p.roles.includes('plan'))
        .filter((author) => !all.some((r) => r.roles.includes('review') && this.kanban.reviewers.may(projectId, author.agent, r.agent, vendors)))
        .map((author) => ({ role: 'review', words: `nobody could review the work of ${author.agent}` })),
      ...(has('plan') ? [] : [{ role: 'plan', words: 'nobody would plan' }]),
    ];
  }

  // What nobody who can work now could do, with this team or another one: {role: words}. Empty while all of them can work: how the team is
  // put together is then what somebody wanted.
  // out: [{agent, until}] of those who couldn't work when they were last in the team, for seats that aren't in it now.
  stuck(project, seats = this.seatsOf(project.id), out = []) {
    const loop = this.kanban.loopRow(project.id);
    const now = this.kanban.leadTeam.seats(project, loop);
    // What is known of an agent is known of the CLI and model that it has.
    const known = (p) => now.find((s) => same(s.agent, p.agent) && s.cli === p.cli && s.model === p.model);
    const away = (p) => (known(p) ? ['cant', 'away'].includes(known(p).state) : out.some((o) => same(o.agent, p.agent) && Date.parse(o.until) > Date.now()));
    const here = seats.filter((p) => !away(p));
    if (here.length === seats.length) return {};
    return Object.fromEntries(this.gaps(project.id, here).map(({ role, words }) => [role, `of those who can work now, ${words}`]));
  }

  // The roles that nobody who can work now has had for long enough to count. Also keeps since when, as watch() does, but looks at nothing
  // else, so that every request for a turn can ask it. In a tx.
  stuckFor(project, ts) {
    const team = this.of(project.id);
    const now = Object.keys(this.stuck(project)).map((role) => NOBODY + role);
    const over = (key) => key.startsWith(NOBODY) && !now.includes(key);
    const signals = Object.fromEntries(Object.entries(team.signals ?? {}).filter(([key]) => !over(key)));
    for (const key of now) signals[key] ??= ts;
    if (Object.keys(signals).join() !== Object.keys(team.signals ?? {}).join()) this.save(project.id, { signals, asked: (team.asked ?? []).filter((key) => !over(key)) });
    return now.filter((key) => this.kanban.awake.since(signals[key]) >= SETTLE_MS).map((key) => key.slice(NOBODY.length));
  }

  // ------------------------------------------------------------- the turn

  // The step for a turn that decides on the team, or null. Only while a program runs the agents: without one, nothing would change.
  // needs: the signals of which one has to be there, if it isn't handed out for any.
  step(project, ts, needs = null) {
    const team = this.of(project.id);
    if (!this.kanban.leadTeam.followed(team)) return null;
    const settled = this.watch(project, ts);
    if (needs && !needs.some((key) => settled.has(key))) return null;
    const { asked = [], changes = [] } = this.of(project.id);
    const turns = this.q("SELECT id, status, ended_at FROM lead_turns WHERE project_id = ? AND kind = 'staff' AND status <> 'released' ORDER BY id").all(project.id);
    if (turns.some((t) => t.status === 'running')) return null;
    const failed = turns.slice(turns.findLastIndex((t) => t.status === 'done') + 1);
    if (failed.length >= MAX_FAILURES && Date.parse(failed.at(-1).ended_at) + TRY_AGAIN_MS > Date.parse(ts)) return null;
    let news = [...settled.keys()].filter((key) => !asked.includes(key));
    // While a change is being tried, an overloaded computer can't wait for its result, and neither can work that nobody can do now.
    const open = changes.find((c) => c.result === null);
    if (open) news = news.filter((key) => (key === 'overloaded' && !open.signals.includes(key)) || key.startsWith(NOBODY));
    if (!news.length) return null;
    return { kind: 'staff', about: { signals: Object.fromEntries(settled), team: this.seatsOf(project.id).filter((p) => p.cli).map((p) => [p.agent, seatWords(p)]) } };
  }

  // ------------------------------------------------------------- the facts

  loadSince(team, from) {
    return average((team.load ?? []).filter(([at]) => at >= from).map(([, load]) => load));
  }

  // When the lead couldn't work up to a time, as [from, to] in ms, in order and apart from each other: nobody could (usage), a budget was used up,
  // somebody had paused it, or its program didn't run, as when its window was closed. No change of the team is to blame for that. Several can be
  // so at once. runner: only when its runner couldn't work either. That one goes on while the agents are out, and ends with the program, which a
  // pause ends too.
  restsOf(projectId, until, { runner = false } = {}) {
    const rests = runner ? [] : this.q("SELECT started_at, COALESCE(ended_at, until) AS ended FROM lead_rests WHERE project_id = ? AND why IN ('budget', 'usage')").all(projectId).map((r) => [Date.parse(r.started_at), Date.parse(r.ended)]);
    const unled = (this.of(projectId).unled ?? []).map((gap) => gap.map(Date.parse));
    const out = [];
    for (const [from, to] of [...rests, ...unled, ...this.kanban.updates.off(projectId, until)].filter(([a, b]) => b > a).sort((a, b) => a[0] - b[0])) {
      const last = out.at(-1);
      if (last && from <= last[1]) last[1] = Math.max(last[1], to);
      else out.push([from, to]);
    }
    return out;
  }

  // Milliseconds from one time to another in which the lead could work: the machine was awake, and none of the rests was on.
  worked(projectId, from, to, rests = this.restsOf(projectId, to)) {
    const [first, last] = [Date.parse(from), Date.parse(to)];
    const { awake } = this.kanban;
    return rests.filter(([a, b]) => a < last && b > first).reduce((ms, [a, b]) => ms - awake.between(Math.max(a, first), Math.min(b, last)), awake.between(first, last));
  }

  // Where the last `ms` up to `to` began in which the lead could work.
  workedBefore(projectId, to, ms) {
    const { awake } = this.kanban;
    let at = Date.parse(to);
    let left = ms;
    for (const [from, end] of this.restsOf(projectId, to).reverse()) {
      if (from >= at) continue;
      const between = awake.between(Math.min(end, at), at);
      if (between >= left) break;
      left -= between;
      at = from;
    }
    return iso(awake.before(left, at));
  }

  // One measure over [from, to], or null when there is nothing to measure it on. seats: the team that worked then. Only time in which the lead
  // could work counts, as rates and waits would else look worse for every night that the machine slept through, and for every pause.
  measure(projectId, name, from, to, seats) {
    const rests = this.restsOf(projectId, to, { runner: name === 'check_wait_minutes' });
    const waited = (a, b) => this.worked(projectId, a, b, rests) / MINUTE;
    const hours = waited(from, to) / 60;
    const minutesOf = (agents) => this.kanban.rests.minutesOfTurns(projectId, from, to, agents, rests);
    const done = () => this.q("SELECT COUNT(*) AS n FROM tasks WHERE project_id = ? AND type <> 'epic' AND status = 'done' AND completed_at >= ? AND completed_at <= ?").get(projectId, from, to).n;
    if (name === 'done_per_hour') return hours > 0 ? round(done() / hours) : null;
    if (name === 'review_wait_minutes' || name === 'check_wait_minutes') {
      const ends = name === 'review_wait_minutes' ? ['reviewed'] : ['verified', 'verify_failed'];
      const events = this.q(`SELECT task_id, action, created_at FROM activity WHERE project_id = ? AND action IN ('submitted', ${ends.map(() => '?')}) AND created_at <= ? ORDER BY id`).all(projectId, ...ends, to);
      const open = new Map();
      const waits = [];
      for (const e of events) {
        if (e.action === 'submitted') open.set(e.task_id, e.created_at);
        else if (open.has(e.task_id)) {
          if (e.created_at >= from) waits.push(waited(open.get(e.task_id), e.created_at));
          open.delete(e.task_id);
        }
      }
      // What still waits counts with its age, or a queue that stands still would look like the best one.
      const inReview = new Set(this.q("SELECT id FROM tasks WHERE project_id = ? AND status = 'review'").all(projectId).map((t) => t.id));
      for (const [task, at] of open) if (inReview.has(task)) waits.push(waited(at, to));
      return average(waits);
    }
    if (name === 'accepted_first_round') {
      const settled = this.kanban.scores.submissions(projectId, from).filter((s) => s.first && s.outcome && s.at <= to);
      return settled.length ? round(settled.filter((s) => s.outcome === 'passed').length / settled.length) : null;
    }
    if (name === 'failed_turns') {
      const turns = this.q('SELECT COUNT(*) AS n FROM lead_clock WHERE project_id = ? AND started_at >= ? AND started_at <= ?').get(projectId, from, to).n;
      return turns ? round(Math.min(1, this.failures(projectId, from, to).filter((f) => !f.tool).length / turns)) : null;
    }
    if (name === 'idle_share') {
      const names = workers(seats).map((p) => p.agent);
      return names.length && hours > 0 ? round(Math.max(0, 1 - minutesOf(names) / (hours * 60 * names.length))) : null;
    }
    // A computer on which nobody works has little load, whatever the team is.
    const atRest = (at) => rests.some(([a, b]) => a < Date.parse(at) && Date.parse(at) < b);
    if (name === 'load_per_cpu') return average((this.of(projectId).load ?? []).filter(([at]) => at >= from && at <= to && !atRest(at)).map(([, load]) => load));
    if (name === 'agent_minutes_per_done_task') return done() ? round(minutesOf(null) / done()) : null;
    if (name === 'tokens_per_done_task') {
      const { n } = this.q('SELECT SUM(input_tokens + output_tokens) AS n FROM usage_reports WHERE project_id = ? AND created_at >= ? AND created_at <= ?').get(projectId, from, to);
      return n && done() ? Math.round(n / done()) : null;
    }
    return null;
  }

  // Turns that came to nothing: {agent, at, why, tool?}. tool: what a missing permission refused.
  failures(projectId, from, to) {
    const of = (agent, at, why) => {
      const refused = REFUSED.exec(why);
      return { agent, at, why: line(why, 200), ...(refused && { tool: refused[1] ?? 'a command' }) };
    };
    const tasks = this.q("SELECT actor, detail, created_at FROM activity WHERE project_id = ? AND action = 'released' AND created_at >= ? AND created_at <= ?").all(projectId, from, to)
      .map((e) => ({ ...e, detail: JSON.parse(e.detail) }))
      .filter((e) => !e.detail.interrupted && /stopped without submitting/.test(e.detail.checkpoint ?? ''))
      .map((e) => of(e.actor, e.created_at, e.detail.checkpoint.replace(/^[^]*?stopped without submitting: /, '')));
    const turns = this.q("SELECT agent, note, ended_at FROM lead_turns WHERE project_id = ? AND status = 'failed' AND ended_at >= ? AND ended_at <= ?").all(projectId, from, to)
      .map((t) => of(t.agent, t.ended_at, t.note ?? 'no reason given'));
    return [...tasks, ...turns];
  }

  // What the turn gets, all of it from the records of this board and from what the program on the computer reports.
  material(row, about, project) {
    const { id } = this.kanban.projectRow(project.key);
    const loop = this.kanban.loopRow(id);
    const team = this.of(id);
    const config = this.kanban.loopConfig(loop);
    const seats = JSON.parse(loop.participants);
    const at = Date.now();
    const [dayAgo, to] = [iso(at - FACTS_WINDOW_MS), iso(at)];
    const [workedDay, workedHour] = [this.workedBefore(id, to, FACTS_WINDOW_MS), this.workedBefore(id, to, NOW_WINDOW_MS)];
    const failures = this.failures(id, dayAgo, to);
    const clock = this.q('SELECT agent, cli, model, action, started_at, ended_at FROM lead_clock WHERE project_id = ? AND started_at >= ?').all(id, dayAgo);
    const submissions = this.kanban.scores.submissions(id);
    // Which model did it: the one of the turn that was running when it was handed in.
    const modelAt = (agent, when) => {
      const turn = this.q('SELECT cli, model FROM lead_clock WHERE project_id = ? AND LOWER(agent) = LOWER(?) AND started_at <= ? ORDER BY id DESC LIMIT 1').get(id, agent, when);
      return turn?.cli ? [turn.cli, turn.model].filter(Boolean).join(':') : 'not recorded';
    };
    const byModel = new Map();
    const entry = (model) => byModel.get(model) ?? byModel.set(model, { model, turns: 0, failed_turns: 0, handed_in: 0, accepted_first_round: 0, sent_back: 0 }).get(model);
    // All of a row is of the same time: everything the board has on record.
    for (const t of this.q('SELECT cli, model, COUNT(*) AS n FROM lead_clock WHERE project_id = ? GROUP BY cli, model').all(id)) entry(t.cli ? [t.cli, t.model].filter(Boolean).join(':') : 'not recorded').turns += t.n;
    for (const f of this.failures(id, '', to).filter((x) => !x.tool)) entry(modelAt(f.agent, f.at)).failed_turns++;
    for (const s of submissions) {
      const e = entry(modelAt(s.agent, s.at));
      e.handed_in++;
      if (s.first && s.outcome === 'passed') e.accepted_first_round++;
      if (s.outcome === 'returned') e.sent_back++;
    }
    const board = this.kanban.scores.scoreboard(project.key).agents;
    const minutes = (t) => Math.max(0, Math.round((Date.parse(t.ended_at ?? to) - Date.parse(t.started_at)) / MINUTE));
    const spent = this.kanban.rests.spent(id, config);
    const limited = config.budget_minutes || config.budget_tokens || config.budget_cost_usd;
    const seated = new Map(this.kanban.leadTeam.seats(this.kanban.projectRow(project.key), loop).map((s) => [s.agent.toLowerCase(), s]));
    const others = this.kanban.bets.otherLoops(this.kanban.projectRow(project.key));
    const measured = Object.fromEntries(Object.entries(MEASURES).map(([name, m]) => [name, { is: m.is, better: m.better, last_hour: this.measure(id, name, workedHour, to, seats), last_day: this.measure(id, name, workedDay, to, seats) }]));
    return {
      why_now: Object.values(about.signals),
      team_now: seats.map((p) => ({ ...p, ...(!p.cli && { opened_by_somebody: true }), state: seated.get(p.agent.toLowerCase())?.state })),
      measures: measured,
      time: {
        waiting_now: this.kanban.bets.team(id),
        agents_last_day: seats.map((p) => {
          const mine = clock.filter((t) => same(t.agent, p.agent));
          const by = {};
          for (const t of mine) by[t.action] = (by[t.action] ?? 0) + minutes(t);
          return { agent: p.agent, turns: mine.length, minutes_by_kind_of_turn: by };
        }),
      },
      record: {
        by_model: [...byModel.values()],
        by_model_covers: 'everything on record, not only the last day',
        by_agent: board.map((a) => ({ agent: a.agent, handed_in: a.submissions, first_pass_rate: a.first_pass_rate, returned_by_review: a.returned_by_review, returned_by_runner: a.returned_by_runner, reviews: a.reviews, faults_found_after_it_accepted: a.missed_in_review })),
        failed_turns_last_day: failures.filter((f) => !f.tool).slice(-10).map(({ agent, why }) => ({ agent, why })),
        held_back_by_permissions: Object.values(Object.groupBy(failures.filter((f) => f.tool), (f) => `${f.agent}\n${f.tool}`)).map((list) => ({ agent: list[0].agent, refused: list[0].tool, turns_lost_last_day: list.length })),
      },
      computer: team.computer ?? { note: 'the program that runs the agents doesn’t report it' },
      usage: {
        cant_work_now: this.kanban.rests.outOfUsage(loop).map(({ agent, why, until }) => ({ agent, why, until })),
        ...(limited ? { budget: { period: config.budget_period, minutes: config.budget_minutes, tokens: config.budget_tokens, cost_usd: config.budget_cost_usd }, used: { minutes: spent.minutes, tokens: spent.tokens, cost_usd: spent.cost_usd } } : { budget: 'none is set' }),
        person_set_a_limit: Boolean(team.limits),
        left_of_a_subscription: 'not known: no CLI says it',
      },
      clis: team.inventory ?? { note: 'the program that runs the agents hasn’t said which there are', known: team.program?.clis ?? [] },
      ...(others.length && { other_loops: others }),
      changes: (team.changes ?? []).slice(-6).map(({ at: when, why, to: after, expects, result, because, measured: m }) => ({ at: when, why, team: after.map(seatWords), expected: expects.measure, result: result ?? 'being tried', ...(because && { because }), ...(m && { measured: m }) })),
    };
  }

  // ------------------------------------------------------------- the answer

  // Who makes the model of each seat of a team that isn't saved yet: {name: vendor or null}. A seat that moves to another CLI can't keep
  // what was known of its name.
  vendorsOf(projectId, seats) {
    const current = this.seatsOf(projectId);
    const inventory = this.of(projectId).inventory ?? [];
    return new Map(seats.map((p) => {
      const stays = current.some((c) => same(c.agent, p.agent) && c.cli === p.cli);
      const vendor = p.provider ?? inventory.find((c) => c.cli === p.cli)?.provider ?? (stays ? this.kanban.scores.providerOf(projectId, p.agent) : null);
      return [p.agent.toLowerCase(), vendor];
    }));
  }

  // Whether finished rounds go to the main branch and these seats have somebody to let them through: an agent that built none of the one
  // under way (rounds.js) and won't build the next ones.
  passesRounds(projectId, seats) {
    if (!roundsOf(this.kanban.settingsFor(projectId))) return false;
    const round = this.kanban.rounds.open(projectId);
    const built = round ? this.kanban.rounds.builders(round) : [];
    return seats.some((p) => !p.roles.includes('implement') && this.kanban.rounds.independent(p, built));
  }

  // Which of the team's rules a list of seats would break.
  unsafe(project, sessions, seats) {
    const problems = [];
    const all = [...sessions, ...seats];
    if (all.length > MOST_SEATS) problems.push(`agents: at most ${MOST_SEATS}`);
    for (const { role, words } of this.gaps(project.id, all)) problems.push(`agents: ${words}${role === 'review' ? WHY_ANOTHER : ''}`);
    if (this.passesRounds(project.id, this.seatsOf(project.id)) && !this.passesRounds(project.id, all)) problems.push('agents: nobody could review a finished round before it goes to the main branch. It takes an agent that builds nothing, with the role final (or review)');
    return [...new Set(problems)];
  }

  // What the answer asks for, checked: the seats that the program is to run.
  read(project, answer, problems) {
    const current = this.seatsOf(project.id);
    const sessions = current.filter((p) => !p.cli);
    const given = Array.isArray(answer.agents) ? answer.agents : [];
    if (!given.length) {
      problems.push('agents: the agents that the program runs, or keep: why the team stays as it is');
      return null;
    }
    const team = this.of(project.id);
    const seats = [];
    for (const [i, raw] of given.slice(0, MOST_SEATS + 1).entries()) {
      try {
        const item = obj(raw, `agents[${i}]`);
        const extra = Object.keys(item).filter((k) => !['agent', 'cli', 'model', 'roles'].includes(k));
        if (extra.length) throw new ApiError(400, `agents[${i}] has ${extra.join(', ')}. An agent has a name, a CLI, a model and roles. What a CLI may do is set on the computer, by the person, and not here`);
        if (!item.cli) throw new ApiError(400, `agents[${i}].cli is required`);
        // One that is there and is given no roles keeps its own: a final reviewer would else become a builder.
        const roles = item.roles ?? current.find((p) => same(p.agent, String(item.agent ?? '').trim()))?.roles;
        const [seat] = this.kanban.normSeats([{ ...item, ...(roles && { roles }) }], current, `agents[${i}]`);
        if (RESERVED.includes(seat.agent.toLowerCase())) throw new ApiError(400, `agents[${i}].agent: "${seat.agent}" isn't a name for an agent`);
        if (sessions.some((s) => same(s.agent, seat.agent))) throw new ApiError(400, `agents[${i}].agent: ${seat.agent} is opened by somebody, and stays as it is`);
        if (seats.some((s) => same(s.agent, seat.agent))) throw new ApiError(400, `agents: ${seat.agent} is there twice`);
        const had = current.find((p) => same(p.agent, seat.agent));
        const same_ = had?.cli === seat.cli && (had?.model ?? '') === (seat.model ?? '');
        if (!same_) this.assertMayStart(team, seat, `agents[${i}]`);
        const provider = seat.provider ?? team.inventory?.find((c) => c.cli === seat.cli)?.provider;
        seats.push({ ...seat, ...(provider && { provider }) });
      } catch (err) {
        if (!(err instanceof ApiError)) throw err;
        problems.push(err.message);
      }
    }
    if (!problems.length) problems.push(...this.unsafe(project, sessions, seats));
    return problems.length ? null : { sessions, seats };
  }

  // A seat that is new, or has another CLI or model now.
  assertMayStart(team, seat, field) {
    const inventory = team.inventory;
    if (!inventory) throw new ApiError(400, `${field}: the program that runs the agents hasn't said yet which CLIs there are and how they are paid for, so only the roles and the agents that are there can change`);
    const cli = inventory.find((c) => c.cli === seat.cli);
    if (!cli) throw new ApiError(400, `${field}.cli: "${seat.cli}" isn't known on this computer. There is: ${inventory.filter((c) => c.state === 'ready').map((c) => c.cli).join(', ')}`);
    if (cli.state !== 'ready') throw new ApiError(400, `${field}.cli: ${seat.cli} is ${cli.state === 'missing' ? 'not installed' : 'signed out'}`);
    if (seat.model && cli.models && !cli.models.includes(seat.model)) throw new ApiError(400, `${field}.model: ${seat.cli} has no model "${seat.model}". It has: ${cli.models.slice(0, 20).join(', ')}`);
    if (!PAYS_NOTHING_MORE.includes(cli.pays) && !team.limits) throw new ApiError(400, `${field}.cli: ${seat.cli} ${cli.pays === 'use' ? 'costs money for each use' : 'may cost money for each use (nobody can tell how it pays)'}, and no person has set a limit. Spending money needs their yes: leave it out, and say in why what it would bring`);
  }

  // What somebody else changed in the team while an agent was deciding on it, and its answer would undo: in words. It can't have meant that, as it
  // was never told.
  overlooked(projectId, was, seats) {
    const byName = (pairs) => new Map(pairs.map(([name, words]) => [name.toLowerCase(), words]));
    const words = (list) => byName(list.map((p) => [p.agent, seatWords(p)]));
    const [before, now, then] = [byName(was), words(this.seatsOf(projectId).filter((p) => p.cli)), words(seats)];
    return [...new Set([...before.keys(), ...now.keys()])].filter((name) => before.get(name) !== now.get(name) && then.get(name) !== now.get(name)).map((name) => (now.has(name) ? `${now.get(name)} is in it now` : `${before.get(name)} was taken out`));
  }

  // The answer of the turn. In a tx.
  staff(row, about, answer, problems, ts) {
    const project = this.kanban.lead.projectById(row.project_id);
    const signals = Object.keys(about.signals);
    const keep = typeof answer.keep === 'string' ? answer.keep.trim() : '';
    if (keep && answer.agents === undefined) {
      const why = text(prose(keep, 'keep', 1000), 'keep', { max: 1000 });
      this.save(project.id, { asked: signals, kept: { at: ts, by: row.agent, why } });
      this.kanban.log(project.id, null, null, row.agent, 'team_kept', { why: why.slice(0, 300) });
      return { kept: why };
    }
    const why = text(prose(answer.why, 'why', 1000), 'why', { max: 1000 });
    if (!why) problems.push('why: what doesn’t fit, and why this team fits better');
    const expects = answer.expects && typeof answer.expects === 'object' ? answer.expects : {};
    const measure = String(expects.measure ?? '').trim();
    const minutes = Number(expects.check_after_minutes);
    if (!Object.hasOwn(MEASURES, measure)) problems.push(`expects.measure must be one of ${Object.keys(MEASURES).join(', ')}`);
    if (!(minutes >= LEAST_CHECK && minutes <= MOST_CHECK)) problems.push(`expects.check_after_minutes must be a number from ${LEAST_CHECK} to ${MOST_CHECK}`);
    const next = this.read(project, answer, problems);
    const others = next && about.team ? this.overlooked(project.id, about.team, next.seats) : [];
    if (others.length) problems.push(`agents: somebody changed the team while you were deciding: ${others.join(', and ')}. Leave that as it is, and decide on the rest`);
    if (problems.length) return {};
    // With their vendors, so that taking the change back is judged and saved the same way.
    const had = this.seatsOf(project.id).filter((p) => p.cli);
    const vendors = this.vendorsOf(project.id, had);
    const before = had.map((p) => ({ ...p, ...(vendors.get(p.agent.toLowerCase()) && { provider: vendors.get(p.agent.toLowerCase()) }) }));
    if (seatsInWords(before) === seatsInWords(next.seats)) {
      problems.push('agents: that is the team as it is. To leave it, say why in keep');
      return {};
    }
    const left = this.stuck(project, [...next.sessions, ...next.seats]);
    for (const [role, words] of Object.entries(left)) if (signals.includes(NOBODY + role)) problems.push(`agents: ${words}, and that is why you are asked. Give it to an agent that can work now, or say in keep why it waits`);
    // A team that has somebody for a role which nobody can fill now may be tried again: without them that work stands still.
    const fills = signals.some((key) => key.startsWith(NOBODY) && !left[key.slice(NOBODY.length)]);
    const tried = !fills && (this.of(project.id).changes ?? []).findLast((c) => c.result === 'taken_back' && kindOf(c.to) === kindOf(next.seats) && signals.every((key) => c.signals.includes(key)) && Date.parse(ts) - Date.parse(c.ended_at) < NOT_AGAIN_MS);
    if (tried) problems.push(`agents: this team was tried for the same reasons and taken back at ${tried.ended_at}${tried.because ? `: ${tried.because}` : `, as ${tried.expects.measure} went from ${tried.expects.before} to ${tried.measured}`}. Choose another one, or say in keep why the team stays as it is`);
    if (problems.length) return {};
    const baseline = this.measure(project.id, measure, this.workedBefore(project.id, ts, minutes * MINUTE), ts, before);
    if (baseline === null) {
      problems.push(`expects.measure: there is nothing to measure ${measure} on in the last ${minutes} minutes, so nothing could be compared. Choose another measure, or a longer time`);
      return {};
    }
    // One that is still being tried was overtaken by this.
    const changes = (this.of(project.id).changes ?? []).map((c) => (c.result === null ? { ...c, result: 'overtaken', ended_at: ts } : c));
    // Who couldn't work with the team before. Nothing more is known of them once they are out of it, or have another CLI.
    const out = this.kanban.rests.outOfUsage(this.kanban.loopRow(project.id)).filter((o) => before.some((p) => same(p.agent, o.agent))).map(({ agent, until }) => ({ agent, until }));
    this.kanban.setTeam(project, [...next.sessions, ...next.seats], row.agent, ts);
    changes.push({ at: ts, by: row.agent, why, signals, from: before, to: next.seats, expects: { measure, check_after_minutes: minutes, before: baseline }, ...(out.length && { out }), result: null });
    this.save(project.id, { changes: changes.slice(-KEEP_CHANGES), asked: signals, kept: undefined });
    this.kanban.log(project.id, null, null, row.agent, 'team_decided', { why: why.slice(0, 300), team: next.seats.map(seatWords), expects: `${measure}, ${MEASURES[measure].better} than ${baseline} after ${minutes} minutes` });
    return { team: next.seats.map(seatWords), expects: { measure, before: baseline, check_after_minutes: minutes }, events: [['loop.updated', null]] };
  }

  // ------------------------------------------------------------- did it help

  // Ends a change that is being tried. In a tx.
  close(project, changes, open, result, ts, { measured, because } = {}) {
    const found = { result, ...(measured !== undefined && measured !== null && { measured }), ...(because && { because }) };
    Object.assign(open, found, { ended_at: ts });
    // What still doesn't fit is looked at again, with what was tried.
    this.save(project.id, { changes, asked: [] });
    this.kanban.log(project.id, null, null, 'system', 'team_change_checked', { expected: open.expects.measure, before: open.expects.before, ...found });
    this.kanban.emit('lead.updated', project.key, null, { actor: 'system' });
  }

  // Puts the team back that was there before a change, and says why. In a tx.
  takeBack(project, changes, open, ts, found) {
    const sessions = this.seatsOf(project.id).filter((p) => !p.cli);
    this.kanban.setTeam(project, [...sessions, ...open.from], 'system', ts);
    this.close(project, changes, open, 'taken_back', ts, found);
    this.kanban.emit('loop.updated', project.key, null, { actor: 'system' });
  }

  // The roles that the team can fill now, and couldn't with the one before a change, since agents of that one are still out: in words.
  neededNow(project, open) {
    const sessions = this.seatsOf(project.id).filter((p) => !p.cli);
    const now = this.stuck(project);
    return Object.entries(this.stuck(project, [...sessions, ...open.from], open.out)).filter(([role]) => !now[role]).map(([, words]) => words);
  }

  // Since a change is being tried, nobody who can work now could build, review or plan, and with the team before it somebody could. That
  // doesn't wait until the change is looked at, and needs no agent that plans: maybe there is none. Returns whether it was taken back. In a tx.
  rescue(project, ts) {
    const team = this.of(project.id);
    const { changes = [] } = team;
    const open = changes.find((c) => c.result === null);
    if (!open || !this.kanban.leadTeam.followed(team) || this.kanban.loopRow(project.id).status !== 'running') return false;
    const lasting = this.stuckFor(project, ts);
    if (!lasting.length) return false;
    const current = this.seatsOf(project.id);
    const sessions = current.filter((p) => !p.cli);
    if (seatsInWords(current.filter((p) => p.cli)) !== seatsInWords(open.to) || this.unsafe(project, sessions, open.from).length) return false;
    const now = this.stuck(project);
    const then = this.stuck(project, [...sessions, ...open.from], open.out);
    if (!lasting.some((role) => !then[role]) || this.neededNow(project, open).length) return false;
    this.takeBack(project, changes, open, ts, { because: lasting.map((role) => now[role]).join(', and ') });
    return true;
  }

  // Whether tasks were finished before a change, none is since, and agents have work: {worked, long}, the time there was for it and whether it is
  // long enough to count, or null. What is blocked, or waits for a person or the runner, says nothing about the team.
  standstill(projectId, since, ts) {
    const finished = (from, to) => this.q("SELECT 1 FROM tasks WHERE project_id = ? AND type <> 'epic' AND status = 'done' AND completed_at >= ? AND completed_at <= ? LIMIT 1").get(projectId, from, to);
    if (finished(since, ts)) return null;
    const worked = this.worked(projectId, since, ts);
    if (!finished(this.workedBefore(projectId, since, Math.max(worked, STILL_MS)), since)) return null;
    const { tasks, waiting_for: waits } = this.kanban.bets.team(projectId);
    if (!(tasks.ready + tasks.being_built + waits.review.tasks > 0)) return null;
    // Also one that was handed in not long ago: it still has to be reviewed and checked.
    const atOne = this.q("SELECT started_at, COALESCE(ended_at, ?) AS ended FROM lead_clock WHERE project_id = ? AND action = 'implement' AND (ended_at IS NULL OR ended_at >= ?)")
      .all(ts, projectId, this.workedBefore(projectId, ts, STILL_MS))
      .some((t) => this.worked(projectId, t.started_at, t.ended) >= LONG_TASK_MS);
    return { worked, long: worked >= (atOne ? STILL_AT_A_LONG_TASK_MS : STILL_MS) };
  }

  // Looks at a change whose time has come, or after which nothing gets finished, and takes back one that didn't help. Returns whether the team changed. Only while a program runs
  // the agents: without one, nothing gets done with any team. In a tx.
  settle(project, ts) {
    if (this.rescue(project, ts)) return true;
    const team = this.of(project.id);
    if (!this.kanban.leadTeam.followed(team)) return false;
    const { changes = [] } = team;
    const open = changes.find((c) => c.result === null);
    if (!open) return false;
    const { measure, check_after_minutes: minutes, before } = open.expects;
    // Asked with every request for a turn. Rests only make it less, so there is mostly no need to look them up.
    if (this.kanban.awake.since(open.at) < Math.min(minutes * MINUTE, STILL_MS)) return false;
    const ran = this.worked(project.id, open.at, ts);
    const due = ran >= minutes * MINUTE;
    // The look may be days away. A lead that stands still doesn't wait for it.
    const early = !due && ran >= STILL_MS ? this.standstill(project.id, open.at, ts) : null;
    if (!due && !early?.long) return false;
    const current = this.seatsOf(project.id);
    const end = (result, found) => {
      this.close(project, changes, open, result, ts, found);
      return false;
    };
    // Somebody else changed the team meanwhile: theirs stands.
    if (seatsInWords(current.filter((p) => p.cli)) !== seatsInWords(open.to)) return end('overtaken');
    const measured = this.measure(project.id, measure, open.at, ts, open.to);
    const better = measured !== null && (MEASURES[measure].better === 'higher' ? measured > before : measured < before);
    // Some measures say nothing when nothing gets finished any more, and others look better then.
    const still = early ?? (measured === null || better ? this.standstill(project.id, open.at, ts) : null);
    if (still && !still.long) return false;
    if (measured === null && !still) return ran >= 4 * minutes * MINUTE && end('cant_tell');
    if (better && !still) return end('helped', { measured });
    const found = { measured, ...(still && { because: 'nothing was finished any more' }) };
    if (this.unsafe(project, current.filter((p) => !p.cli), open.from).length) return end('no_help_kept', found);
    // One that stands in for an agent who is out stays, however much more the team did before that.
    const needed = this.neededNow(project, open);
    if (needed.length) return end('stands_in', { ...found, because: needed.join(', and ') });
    this.takeBack(project, changes, open, ts, found);
    return true;
  }

  // ------------------------------------------------------------- what people see

  view(loop) {
    const { changes = [], kept } = this.kanban.leadTeam.of(loop);
    return {
      changes: changes.slice(-5).reverse().map(({ at, by, why, from, to, expects, result, because, measured }) => ({ at, by, why, from: from.map(seatWords), to: to.map(seatWords), expects, result: result ?? 'being_tried', ...(because && { because }), ...(measured !== undefined && { measured }) })),
      ...(kept && { kept }),
    };
  }
}
