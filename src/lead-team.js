// The team of a lead while it runs (KB-156): docs/design/lead.md, section 8. The loop's participants are the team that is wanted. A seat with a
// cli is for the program that runs the lead's agents (scripts/lead-team.js), which asks for the team every few seconds, and starts and ends
// agents until it has what is wanted. A seat without one is somebody else's: an open session, or a program on another machine.
import { ApiError, CANT_WORK, agentName, list, now, obj, oneOf, requireAgent, same, text } from './validate.js';
import { normProvider } from './scores.js';
import { personLimits } from './rests.js';

// A program that wasn't heard for this long no longer runs the team, and another one may.
const PROGRAM_MS = 60_000;
// How many of the times in which none did are kept, apart from those since the change of the team that is being tried.
const KEEP_UNLED = 200;
// How long the board goes on saying that an agent can't be started, when nobody repeats it.
const CANT_MS = 60 * 60_000;
const SEEN_MS = 10 * 60_000;
const LISTED = ['running', 'paused'];

const CLI = /^[A-Za-z0-9][\w.-]{0,63}$/;
// It becomes an argument of a command, so it can't look like an option.
const MODEL = /^[A-Za-z0-9][\w.:/@+[\]-]{0,119}$/;

// The cli and model of a participant. had: the seat of that name until now, which keeps what isn't said.
export function normSeat(item, had, field) {
  if (item.cli === undefined && item.model === undefined) return had?.cli ? { cli: had.cli, ...(had.model && { model: had.model }) } : {};
  const cli = item.cli === undefined ? had?.cli : item.cli === null ? null : text(item.cli, `${field}.cli`, { max: 64 });
  if (!cli) {
    if (item.model) throw new ApiError(400, `${field}.model needs a cli: which agent CLI is to run with it`);
    return {};
  }
  const unknown = Object.keys(item).filter((k) => !['agent', 'roles', 'provider', 'cli', 'model'].includes(k));
  if (unknown.length) throw new ApiError(400, `${field} has unknown fields: ${unknown.join(', ')}. An agent of a team has a name (agent), a cli, a model and roles. How a CLI is started is set on the computer that runs it, in agents.json`);
  if (!CLI.test(cli)) throw new ApiError(400, `${field}.cli must be the name of an agent CLI, such as claude or codex`);
  const model = text(item.model, `${field}.model`, { max: 120 });
  if (model && !MODEL.test(model)) throw new ApiError(400, `${field}.model isn't the name of a model: "${model.slice(0, 60)}"`);
  return { cli, ...(model && { model }) };
}

const seatOf = (p) => ({ agent: p.agent, ...(p.cli && { cli: p.cli }), ...(p.model && { model: p.model }), ...(p.roles.length < 3 && { roles: p.roles }) });
const sameCli = (a, b) => a.cli === b.cli && a.model === b.model;

export class LeadTeam {
  constructor(kanban) {
    this.kanban = kanban;
  }

  q(sql) {
    return this.kanban.q(sql);
  }

  // {program?: {id, at, running, clis}, leaving: {name: {agent, since}}, started_with?, heard?, unled?}. heard: when a program last reported.
  // unled: the times in which none did while the machine was awake, as [from, to] (withGap).
  of(loop) {
    return { leaving: {}, ...JSON.parse(loop?.team ?? '{}') };
  }

  save(projectId, team) {
    this.q('UPDATE project_loops SET team = ? WHERE project_id = ?').run(JSON.stringify(team), projectId);
  }

  // A person named limits, or started the loop. In a tx.
  gave(projectId, said, config, run, how) {
    const team = this.of(this.kanban.loopRow(projectId));
    team.limits = personLimits(team.limits, said, config, run, how);
    this.save(projectId, team);
  }

  leads(loop) {
    return loop && this.kanban.loopConfig(loop).mode === 'lead';
  }

  isLeaving(loop, name) {
    return Object.values(this.of(loop).leaving).some((l) => this.kanban.oneAgent(l.agent, name));
  }

  followed(team) {
    return Boolean(team.program) && Date.now() - Date.parse(team.program.at) < PROGRAM_MS;
  }

  // ------------------------------------------------------------- joining and leaving

  // Whether an agent is in the middle of something: a turn, or a task or review that it claimed. A task that waits for an answer from the
  // Director is only kept for it.
  atWork(projectId, name) {
    return Boolean(
      this.q('SELECT 1 FROM lead_clock WHERE project_id = ? AND ended_at IS NULL AND LOWER(agent) = LOWER(?) LIMIT 1').get(projectId, name) ??
        this.q(
          `SELECT 1 FROM tasks t WHERE t.project_id = ? AND ((t.status = 'review' AND LOWER(t.review_assignee) = LOWER(?)) OR (t.status = 'in_progress' AND LOWER(t.assignee) = LOWER(?)
             AND NOT EXISTS (SELECT 1 FROM questions q WHERE q.task_id = t.id AND q.answer IS NULL AND q.blocking = 1))) LIMIT 1`,
        ).get(projectId, name, name),
    );
  }

  // The participants were changed. In a tx, after the loop's row is saved. before: that row until now.
  changed(project, before, participants, actor, ts, { startedWith } = {}) {
    const loop = this.kanban.loopRow(project.id);
    const team = this.of(loop);
    if (startedWith !== undefined) team.started_with = startedWith;
    const had = JSON.parse(before?.participants ?? '[]');
    const find = (all, name) => all.find((p) => same(p.agent, name));
    const added = participants.filter((p) => !find(had, p.agent));
    const removed = had.filter((p) => !find(participants, p.agent));
    const other = participants.filter((p) => find(had, p.agent) && JSON.stringify(seatOf(p)) !== JSON.stringify(seatOf(find(had, p.agent))));
    // What kept an agent from working was said of the CLI that it had.
    const out = JSON.parse(loop.out_of_usage);
    for (const p of [...removed, ...other.filter((o) => !sameCli(o, find(had, o.agent)))]) delete out[p.agent.toLowerCase()];
    this.q('UPDATE project_loops SET out_of_usage = ? WHERE project_id = ?').run(JSON.stringify(out), project.id);
    for (const p of participants) delete team.leaving[p.agent.toLowerCase()];
    const goesOn = this.leads(before) && this.leads(loop) && LISTED.includes(before.status);
    const gone = [];
    if (goesOn) for (const p of removed) (this.atWork(project.id, p.agent) ? (team.leaving[p.agent.toLowerCase()] = { agent: p.agent, since: ts, ...(p.cli && { cli: p.cli }) }) : gone.push(p.agent));
    this.save(project.id, team);
    for (const name of gone) this.left(project, name, ts);
    if (goesOn && added.length + removed.length + other.length) {
      this.kanban.log(project.id, null, null, actor, 'loop_team', { ...(added.length && { added: added.map(seatOf) }), ...(removed.length && { removed: removed.map((p) => p.agent) }), ...(other.length && { changed: other.map(seatOf) }) });
    }
  }

  // An agent that was taken out has ended its last turn. What it still holds goes back to the board, with a note for whoever is next. In a tx.
  left(project, name, ts) {
    const loop = this.kanban.loopRow(project.id);
    const team = this.of(loop);
    delete team.leaving[name.toLowerCase()];
    this.save(project.id, team);
    for (const row of this.q("SELECT * FROM lead_turns WHERE project_id = ? AND status = 'running'").all(project.id)) {
      if (same(row.agent, name)) this.kanban.lead.end(row, 'released', `${row.agent} left the loop`);
    }
    if (loop.active_plan_agent && same(loop.active_plan_agent, name)) {
      this.q('UPDATE project_loops SET active_plan_agent = NULL, active_plan_at = NULL, updated_at = ? WHERE project_id = ?').run(ts, project.id);
      this.kanban.setEscalations(project.id, 'planning', 'open');
    }
    const note = `${name} was taken out of the team while it held this task. Check git status, branches and the comments here before redoing any work.`;
    for (const { key } of this.kanban.releaseAgentClaims(project, name, note, ts)) this.kanban.emit('task.released', project.key, key);
  }

  // Its turn is over, as it says itself or by asking for another one. In a tx.
  turnOver(project, name, ts) {
    if (Object.hasOwn(this.of(this.kanban.loopRow(project.id)).leaving, name.toLowerCase())) this.left(project, name, ts);
  }

  // Those that nobody will hear from any more, for one because their claims ran out. In a tx.
  tidy(project, ts) {
    for (const { agent } of Object.values(this.of(this.kanban.loopRow(project.id)).leaving)) if (!this.atWork(project.id, agent)) this.left(project, agent, ts);
  }

  // ------------------------------------------------------------- the program that runs the agents

  // It says which of them run and which can't be started, and gets the team that is wanted. One program at a time: with two, an agent would
  // work twice under one name.
  sync(projectKey, input = {}) {
    const id = text(input.program, 'program', { max: 100, required: true });
    const running = list(input.running, 'running', 50).map((r, i) => {
      const seat = typeof r === 'string' ? { agent: r } : obj(r, `running[${i}]`);
      return { agent: requireAgent(seat.agent), cli: text(seat.cli, `running[${i}].cli`, { max: 64 }), provider: normProvider(seat.provider, `running[${i}].provider`) };
    });
    const cant = list(input.cant, 'cant', 50).map((c, i) => {
      const said = obj(c, `cant[${i}]`);
      return { agent: requireAgent(agentName(said.agent)), why: oneOf(said.why, CANT_WORK, `cant[${i}].why`), reason: text(said.reason, `cant[${i}].reason`, { max: 600 }) || '', fix: text(said.fix, `cant[${i}].fix`, { max: 300 }) || '' };
    });
    const clis = list(input.clis, 'clis', 100).map((c) => text(c, 'clis', { max: 64, required: true }));
    let news = false;
    const out = this.kanban.tx(() => {
      const project = this.kanban.projectRow(projectKey);
      const loop = this.kanban.loopRow(project.id);
      const team = this.of(loop);
      const follows = !this.followed(team) || team.program.id === id;
      if (loop && follows) {
        const ts = now();
        const names = running.map((r) => r.agent);
        news = !this.followed(team) || input.ends === true || names.join('\n') !== team.program.running.join('\n');
        // A record from before the board kept `heard` has the last report of its program.
        const heard = team.heard ?? team.program?.at;
        if (heard && this.awakeIn([heard, ts]) >= PROGRAM_MS) team.unled = this.withGap(team, heard, ts);
        team.heard = ts;
        if (input.ends === true) delete team.program;
        else team.program = { id, at: ts, running: names, ...((clis.length || team.program?.clis) && { clis: clis.length ? clis : team.program.clis }) };
        this.save(project.id, team);
        if (this.leads(loop)) {
          for (const l of Object.values(team.leaving)) if (l.cli && !names.some((n) => same(n, l.agent))) this.left(project, l.agent, ts);
          this.nameProviders(project, loop, running);
          this.kanban.staffing.heard(project.id, input.host, ts);
          for (const c of cant) news = this.cant(project, c, ts) || news;
          // When nobody can work, nobody asks for a turn either.
          this.kanban.staffing.rescue(project, ts);
        }
      }
      const fresh = this.kanban.loopRow(project.id);
      return { project: project.key, follows, status: fresh?.status ?? 'idle', lead: this.leads(fresh) === true, participants: JSON.parse(fresh?.participants ?? '[]') };
    });
    if (news) this.kanban.emit('loop.updated', out.project, null, { loop_status: out.status, actor: 'system' });
    return out;
  }

  awakeIn([from, to]) {
    return this.kanban.awake.between(Date.parse(from), Date.parse(to));
  }

  // The times in which no program ran, with one more. When there are too many, the shortest goes, so that many short ones never push out a long
  // one. None goes that the change which is being tried still needs: its time is measured without them (staffing.js).
  withGap({ unled = [], changes = [] }, from, to) {
    const last = unled.at(-1);
    // A program that reports too seldom has one long gap.
    const gaps = last?.[1] === from ? [...unled.slice(0, -1), [last[0], to]] : [...unled, [from, to]];
    const tried = changes.find((c) => c.result === null)?.at ?? to;
    for (let over = gaps.length - KEEP_UNLED; over > 0; over--) {
      const old = gaps.filter(([, end]) => end < tried);
      if (!old.length) break;
      gaps.splice(gaps.indexOf(old.reduce((a, b) => (this.awakeIn(b) < this.awakeIn(a) ? b : a))), 1);
    }
    return gaps;
  }

  // Who makes the model of an agent counts when the project wants reviewers from another vendor, and only the program knows it. In a tx.
  nameProviders(project, loop, running) {
    const participants = JSON.parse(loop.participants);
    let any = false;
    for (const p of participants) {
      // One that moved to another CLI still runs on the old one until its turn is over, and that one's vendor isn't the new one's.
      const provider = p.cli && !p.provider && running.find((r) => same(r.agent, p.agent) && r.cli === p.cli)?.provider;
      if (provider) any = Boolean((p.provider = provider));
    }
    if (any) this.q('UPDATE project_loops SET participants = ? WHERE project_id = ?').run(JSON.stringify(participants), project.id);
  }

  // An agent that can't be started counts as one that can't work now. Returns whether that is news. In a tx.
  cant(project, { agent, why, reason, fix }, ts) {
    const loop = this.kanban.loopRow(project.id);
    const seat = JSON.parse(loop.participants).find((p) => p.cli && same(p.agent, agent));
    if (!seat) return false;
    const known = JSON.parse(loop.out_of_usage)[seat.agent.toLowerCase()];
    const same_ = known?.why === why && known.reason === reason && (known.fix ?? '') === fix;
    if (same_ && Date.parse(known.until) > Date.now() + CANT_MS / 2) return false;
    this.kanban.rests.cantWork(project, loop, seat.agent, { until: new Date(Date.now() + CANT_MS).toISOString(), why, reason, fix }, ts);
    return !same_;
  }

  // ------------------------------------------------------------- what people and agents see

  summary(loop) {
    const team = this.of(loop);
    return { followed: this.followed(team), ...(team.started_with && { started_with: team.started_with }), leaving: Object.values(team.leaving).map((l) => l.agent), ...(team.program?.clis && { clis: team.program.clis }) };
  }

  // Each agent, with what it is doing: working, ready, starting, not_started (no program runs the team), cant (why, reason, fix), away
  // (somebody else's, not heard of lately) or leaving.
  seats(project, loop) {
    const team = this.of(loop);
    const followed = this.followed(team);
    const out = this.kanban.rests.outOfUsage(loop);
    const seen = JSON.parse(loop.seen);
    const turn = (name) => this.q('SELECT action, started_at FROM lead_clock WHERE project_id = ? AND ended_at IS NULL AND LOWER(agent) = LOWER(?) ORDER BY id DESC LIMIT 1').get(project.id, name);
    const at = (p) => {
      const no = out.find((o) => same(o.agent, p.agent));
      if (no) return { state: 'cant', why: no.why, until: no.until, ...(no.reason && { reason: no.reason }), ...(no.fix && { fix: no.fix }) };
      if (p.cli && !followed) return { state: 'not_started' };
      const doing = turn(p.agent);
      if (doing) return { state: 'working', since: doing.started_at };
      if (p.cli) return { state: team.program.running.some((n) => same(n, p.agent)) ? 'ready' : 'starting' };
      return { state: Date.now() - Date.parse(seen[p.agent.toLowerCase()] ?? 0) < SEEN_MS ? 'ready' : 'away' };
    };
    return [...JSON.parse(loop.participants).map((p) => ({ ...p, ...at(p) })), ...Object.values(team.leaving).map((l) => ({ agent: l.agent, ...(l.cli && { cli: l.cli }), state: 'leaving', since: l.since }))];
  }
}
