// The project lead: a loop that works from a brief, who the product is for, and never says it's finished. The design is
// docs/design/lead.md. Here are the brief, and the lead's own turns: one question for one agent, whose answer comes in through one
// door. The board checks the answer and writes all of it or nothing.
import { BET_TURNS } from './bets.js';
import { OUTSIDE, line, webAddress } from './findings.js';
import { LOOK_TURNS, Looks, MAX_ALTERNATIVES } from './looks.js';
import { quoted } from './pull-request.js';
import { clock } from './rests.js';
import { RESULT_TURNS, readCommits } from './results.js';
import { ROUND_TURNS } from './rounds.js';
import { TEAM_TURNS } from './staffing.js';
import { ApiError, cutting, flag, interruption, list, now, obj, oneOf, prose, requireAgent, same, text } from './validate.js';

export const LOOP_MODES = ['goal', 'lead'];
// What whoever makes the folders says when work of the bet is in the version from before it. Agents put quotes around it, or a sentence before it.
const NOT_BEFORE = /^[^]*\bnot_before:\s*/i;
export const IN_HANDS = ['merged', 'tagged', 'delivered'];
export const BRIEF_PARTS = {
  users: { title: 'Users', ask: 'Who they are, and what they are trying to do' },
  value: { title: 'Value', ask: 'What better looks like for them' },
  alternatives: { title: 'Alternatives', ask: 'What they could use instead, and where to keep an eye on those' },
  different: { title: 'What makes it different', ask: 'What this product should stay or become the best at' },
  signals: { title: 'Signals', ask: 'Where we can see that it got better: a number, a kind of report, or a check that anyone can repeat' },
  off_limits: { title: 'Off limits', ask: 'What the lead must not do or spend' },
  in_hands_when: { title: "In users' hands when", ask: 'When a change reaches them, and the lead checks whether it helped: merged (as soon as it is on the base branch, or on the main branch where finished rounds go there by themselves), tagged (once a version is tagged) or delivered (once somebody says so, each time)' },
};
const PARTS = Object.keys(BRIEF_PARTS);
// What an agent that builds something gets to know about the product. The alternatives are words from the web, so they stay out.
const TASK_PARTS = ['users', 'value', 'different', 'off_limits'];

const MAX_PART = 1500;
// A turn that is handed out this often without an answer isn't going to get one.
const MAX_HANDED = 3;
// After this many failures in a row a step is left out. Without a brief there is no lead, so drafting it is tried again later.
const MAX_FAILURES = 2;
const DRAFT_AGAIN_MS = 60 * 60_000;

const NOT_LOOKED_UP = 'Not looked up: no agent here can read the web in a turn that is kept apart from the board.';

// Each kind of lead turn: who takes it, what it may touch (needs: one of LIMITS in looks.js; folder: what is in the folder it works in),
// what it is told and the shape of its answer. apart: only for a turn that is kept apart, whatever it needs. A method of the same name checks the answer and writes it down.
const KINDS = {
  draft_brief: {
    role: 'plan',
    doing: () => 'drafting the brief',
    needs: () => 'read',
    folder: () => ['code'],
    question: ({ revise }) => (revise ? 'Another agent doubts parts of the brief you see here. Rewrite them, or keep them and say why.' : 'Who is this product for, and what counts as better for them?'),
    guidance: ({ revise, parts }) =>
      `${revise ? `Another agent compared the brief with what it could find. Its doubts are in "doubts". ${OUTSIDE} Write a better text for each of these parts, or the same text if the doubt is wrong` : 'Read the README, the docs and enough of the code to know what this product does today, and for whom. Then write the parts of its brief'}: ${parts.join(', ')}. ` +
      'Two or three plain sentences each, about people and what they get, not about the code. Be specific: "developers" is not a user. ' +
      'Give a source for what you can point to: a file, or a decision (D-001). Leave the source out for anything you worked out yourself, and it is marked as a guess. A guess is fine, and a source that does not say it is not. ' +
      (parts.includes('alternatives') ? 'For alternatives, name what you know. Another agent looks them up. ' : '') +
      (parts.includes('in_hands_when')
        ? 'For in_hands_when, write merged, also if people still have to update: whether a change helped is then checked on the branch that finished work goes to. Write tagged only if this repo tags its versions, and delivered only if a script or a doc says who reports each delivery. Name that as the source: until a version is tagged or somebody reports it, nothing is checked. '
        : '') +
      (parts.includes('off_limits') ? 'For off_limits, write what the decisions and docs rule out, or that nothing is written down. ' : '') +
      'You have no web access for this, and you change no files.',
    format: ({ parts }) => ({ parts: Object.fromEntries(parts.map((p) => [p, { text: p === 'in_hands_when' ? `one word: ${IN_HANDS.join(' or ')}` : '…', source: 'README.md' }])) }),
  },
  check_brief: {
    role: 'review',
    doing: () => 'checking the brief',
    needs: ({ web }) => (web ? 'web' : 'read'),
    folder: () => [],
    question: () => 'Does this brief describe real users with a real need, and what else could they use?',
    guidance: ({ web, parts }) =>
      `Another agent drafted this brief from the code. For each of these parts say whether it holds or you doubt it, and why: ${parts.join(', ')}. ` +
      'Doubt what is vague, what describes the code and not a person, and what you find is wrong. ' +
      (parts.includes('in_hands_when') ? 'in_hands_when only says when the lead checks whether a change helped, and not who has it by then: merged is the usual one, and no reason for doubt. ' : '') +
      (web
        ? `Then search the web for what these users could use instead, products as well as doing without. Open each page you name and give the address you opened. Write a sentence on what it does for these users. If you find none, say what you searched for in none_found. If no page opens at all, answer offline: true. ${OUTSIDE.replace('The lines that start with >', 'What you read there')} `
        : 'You have no web access for this, so leave the alternatives out: name none from memory. ') +
      'You see only the brief, and you change no files.',
    format: ({ web, parts }) => ({
      parts: Object.fromEntries(parts.map((p, i) => [p, i ? { verdict: 'holds' } : { verdict: 'doubt', reason: '…' }])),
      ...(web && { alternatives: [{ name: '…', url: 'https://…', note: 'What it does for these users' }], none_found: null, offline: false }),
    }),
  },
  ...BET_TURNS,
  ...LOOK_TURNS,
  ...RESULT_TURNS,
  ...TEAM_TURNS,
  ...ROUND_TURNS,
};

// Whether a turn can be held to what it may touch when it goes to an agent with these limits.
const mayTake = (limits, kind, about) => (Boolean(limits) || !KINDS[kind].apart?.(about)) && Looks.may(limits, KINDS[kind].needs(about));
// Whether a turn has the web, or is about what came from there.
const outward = (kind, about) => KINDS[kind].needs(about) === 'web' || about.group === 'research';
// Whether a turn may hear why an earlier one came to nothing. That can have words of whatever the earlier one saw, so one with the web only
// hears it from one that had the web too, and nothing more in its folder.
const mayHear = (kind, about, before) => !outward(kind, about) || (outward(before.kind, before.about) && KINDS[before.kind].folder(before.about).every((f) => KINDS[kind].folder(about).includes(f)));

export class Lead {
  constructor(kanban) {
    this.kanban = kanban;
  }

  q(sql) {
    return this.kanban.q(sql);
  }

  // ------------------------------------------------------------- the brief

  briefRows(projectId) {
    return Object.fromEntries(this.q('SELECT * FROM briefs WHERE project_id = ?').all(projectId).map((r) => [r.part, r]));
  }

  // The lead can't judge value without knowing whose.
  lacksBrief(rows) {
    return !rows.users || !rows.value;
  }

  formatPart(part, row) {
    return {
      part,
      title: BRIEF_PARTS[part].title,
      about: BRIEF_PARTS[part].ask,
      text: row?.text ?? '',
      ...(row && {
        guess: row.guess === 1,
        ...(row.source && { source: row.source }),
        ...(row.outside && { outside: true }),
        written_by: row.written_by,
        by_person: row.by_person === 1,
        ...(row.checked_by && { checked_by: row.checked_by }),
        ...(row.doubt && { doubt: row.doubt }),
        ...(row.proposed && { proposed: JSON.parse(row.proposed) }),
        updated_at: row.updated_at,
      }),
    };
  }

  // The brief as every lead turn gets it.
  briefFor(projectId) {
    const rows = this.briefRows(projectId);
    return Object.fromEntries(
      PARTS.filter((p) => rows[p]).map((p) => {
        const { text: words, guess, outside } = rows[p];
        return [p, outside ? { text: quoted(words), outside: OUTSIDE } : { text: words, ...(guess && { guess: true }) }];
      }),
    );
  }

  // For the briefing of a task: who it is for. null in a project without a brief.
  forTask(projectId) {
    const rows = this.briefRows(projectId);
    if (this.lacksBrief(rows)) return null;
    const known = TASK_PARTS.filter((p) => rows[p] && !rows[p].outside);
    const guesses = known.filter((p) => rows[p].guess);
    return { ...Object.fromEntries(known.map((p) => [p, rows[p].text])), ...(guesses.length && { guesses }) };
  }

  // Writes one part. An agent's words never replace a person's: they are kept beside them. In a tx.
  write(projectId, part, words, { by, person = false, guess = false, source = null, outside = false, ts }) {
    const row = this.q('SELECT * FROM briefs WHERE project_id = ? AND part = ?').get(projectId, part);
    if (!person && row?.by_person) {
      if (row.text === words) return 'same';
      this.q('UPDATE briefs SET proposed = ? WHERE project_id = ? AND part = ?').run(
        JSON.stringify({ text: words, by, at: ts, ...(guess && { guess: true }), ...(source && { source }), ...(outside && { outside: true }) }),
        projectId,
        part,
      );
      return 'proposed';
    }
    this.q(
      `INSERT INTO briefs (project_id, part, text, guess, source, outside, written_by, by_person, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (project_id, part) DO UPDATE SET text = excluded.text, guess = excluded.guess, source = excluded.source, outside = excluded.outside,
         written_by = excluded.written_by, by_person = excluded.by_person, updated_at = excluded.updated_at, doubt = NULL, checked_by = NULL, proposed = NULL`,
    ).run(projectId, part, words, guess ? 1 : 0, source, outside ? 1 : 0, by, person ? 1 : 0, ts);
    return 'written';
  }

  partText(part, value, field) {
    const words = text(value, field, { max: MAX_PART });
    return part === 'in_hands_when' && words ? oneOf(words, IN_HANDS, field) : words;
  }

  // Changes parts of the brief: {users: "…"} or {users: {text, source}}. take and leave are a person's answer to what agents proposed.
  updateBrief(projectKey, patch = {}, actor, { role = 'agent' } = {}) {
    const person = role === 'director';
    const by = person ? actor : requireAgent(actor);
    const fields = Object.keys(obj(patch, 'The change')).filter((k) => k !== 'agent');
    const unknown = fields.filter((k) => !PARTS.includes(k) && !['take', 'leave'].includes(k));
    if (unknown.length) throw new ApiError(400, `The brief has no part "${unknown[0]}". Its parts are: ${PARTS.join(', ')}`);
    if (!fields.length) throw new ApiError(400, `Say which part to change: ${PARTS.join(', ')}`);
    const answers = { take: list(patch.take, 'take', PARTS.length).map((p) => oneOf(p, PARTS, 'part')), leave: list(patch.leave, 'leave', PARTS.length).map((p) => oneOf(p, PARTS, 'part')) };
    if (!person && (answers.take.length || answers.leave.length)) throw new ApiError(403, 'Only a person can take or leave what an agent proposed for their words');
    const done = { written: [], proposed: [], cleared: [], taken: [], left: [] };
    const { key } = this.kanban.tx(() => {
      const project = this.kanban.projectRow(projectKey);
      const ts = now();
      for (const part of [...answers.take, ...answers.leave]) {
        const proposed = JSON.parse(this.briefRows(project.id)[part]?.proposed ?? 'null');
        if (!proposed) throw new ApiError(409, `Nothing is proposed for "${part}"`);
        const take = answers.take.includes(part);
        if (take) this.write(project.id, part, proposed.text, { by: proposed.by, person: true, source: proposed.source ?? null, outside: proposed.outside === true, ts });
        else this.q('UPDATE briefs SET proposed = NULL WHERE project_id = ? AND part = ?').run(project.id, part);
        done[take ? 'taken' : 'left'].push(part);
      }
      for (const part of PARTS.filter((p) => patch[p] !== undefined)) {
        const given = patch[part] !== null && typeof patch[part] === 'object' ? obj(patch[part], part) : { text: patch[part] };
        const words = this.partText(part, given.text, part);
        const source = text(given.source, `${part}.source`, { max: 300 }) || null;
        if (!words) {
          if (!person) throw new ApiError(400, `${part} needs a text. Only a person can clear a part`);
          if (this.q('DELETE FROM briefs WHERE project_id = ? AND part = ?').run(project.id, part).changes) done.cleared.push(part);
          continue;
        }
        const what = this.write(project.id, part, words, { by, person, guess: !person && flag(given.guess, `${part}.guess`, !source), source, ts });
        if (what !== 'same') done[what].push(part);
      }
      const changed = Object.fromEntries(Object.entries(done).filter(([, parts]) => parts.length));
      if (Object.keys(changed).length) this.kanban.log(project.id, null, null, by, 'brief_changed', changed);
      return project;
    });
    this.kanban.emit('lead.updated', key, null, { actor: by });
    const { brief } = this.get(key);
    return {
      project: key,
      ...Object.fromEntries(Object.entries(done).filter(([, parts]) => parts.length)),
      ...(done.proposed.length && { note: `A person wrote ${done.proposed.join(', ')}, so your text is kept beside theirs for them to take or leave. Work with what they wrote.` }),
      brief,
    };
  }

  // ------------------------------------------------------------- turns

  turnRow(id) {
    const row = this.q('SELECT t.*, p.key AS project_key FROM lead_turns t JOIN projects p ON p.id = t.project_id WHERE t.id = ?').get(Number(id) || 0);
    if (!row || !this.kanban.access.admits(row.project_id)) throw new ApiError(404, `Lead turn not found: ${id}`);
    return row;
  }

  formatTurn(row) {
    return {
      id: row.id,
      cycle: row.cycle,
      kind: row.kind,
      question: row.question,
      agent: row.agent,
      status: row.status,
      ...(row.note && { note: row.note }),
      started_at: row.started_at,
      ended_at: row.ended_at,
    };
  }

  end(row, status, note = null, answer = null) {
    this.q('UPDATE lead_turns SET status = ?, note = ?, answer = ?, ended_at = ? WHERE id = ?').run(status, note, answer && JSON.stringify(answer), now(), row.id);
  }

  noFinish(key) {
    return `The loop of ${key} is a lead, and a lead is never finished: when nothing is worth doing, it waits. To end it, stop it (loop_update with status "stopped", or Stop in the Loop view)`;
  }

  // Someone else must be able to check what the lead writes and picks, or it would grade itself. In a tx, with the loop's row saved.
  assertCanLead(project, participants) {
    let why = '';
    for (const p of participants.filter((x) => x.roles.includes('plan'))) {
      for (const r of participants.filter((x) => x.roles.includes('review') && !same(x.agent, p.agent))) {
        const no = this.kanban.reviewers.refusal(project.id, p.agent, r.agent);
        if (!no) return;
        why = ` ${r.agent} can't check ${p.agent}: ${no}.`;
      }
    }
    throw new ApiError(409, `Lead mode needs two agents: one that may plan, and another that may review what it plans. Name both as participants, for example claude and codex; two models of one CLI will do.${why}`);
  }

  // The next thing to do about the brief: {kind, about}, {until, why} when it has to wait, or null when it's done. It follows from the
  // rows alone, so a restart changes nothing.
  briefStep(projectId) {
    const rows = this.briefRows(projectId);
    const turns = this.q("SELECT * FROM lead_turns WHERE project_id = ? AND kind IN ('draft_brief', 'check_brief') ORDER BY id").all(projectId);
    const last = turns.findLast((t) => t.status === 'done');
    const failed = turns.filter((t) => t.status === 'failed' && t.id > (last?.id ?? 0));
    const tooOften = failed.length >= MAX_FAILURES;
    const running = turns.find((t) => t.status === 'running');
    if (running) return { running };
    if (this.lacksBrief(rows)) {
      const until = tooOften && Date.parse(failed.at(-1).ended_at) + DRAFT_AGAIN_MS;
      if (until > Date.now()) return { until, why: failed.at(-1).note };
      return { kind: 'draft_brief', about: { parts: PARTS.filter((p) => !rows[p]) } };
    }
    if (!last || tooOften) return null;
    const about = JSON.parse(last.about);
    // Only an agent's own words are checked and rewritten.
    const parts = (about.parts ?? []).filter((p) => p !== 'alternatives' && rows[p] && !rows[p].by_person);
    if (last.kind === 'draft_brief' && !about.revise && parts.length) return { kind: 'check_brief', about: { parts, by: last.agent } };
    const doubted = last.kind === 'check_brief' ? parts.filter((p) => rows[p].doubt) : [];
    return doubted.length ? { kind: 'draft_brief', about: { parts: doubted, revise: true } } : null;
  }

  // Before anything else: the turn that `name` still has to answer, or something about the brief, which every other step needs. The turn,
  // or null. In a tx.
  next(project, asked) {
    const { name, roles, participants, limits, ttlMinutes, planning, ts } = asked;
    this.kanban.history.readNowAndThen(project, ts);
    const running = this.q("SELECT * FROM lead_turns WHERE project_id = ? AND status = 'running'").all(project.id).map((row) => ({ row, about: JSON.parse(row.about) }));
    // Two sessions can have one name. A turn that this one couldn't be given stays with the other, until nothing is heard of that one.
    const elsewhere = running.filter(({ row, about }) => this.kanban.oneAgent(row.agent, name) && !mayTake(limits, row.kind, about));
    if (!elsewhere.length) this.kanban.looks.heard(project.id, name, limits);
    for (const { row, about } of running) {
      if (this.kanban.oneAgent(row.agent, name) && !elsewhere.some((x) => x.row === row)) {
        // It asks again without having answered: it lost the turn on the way, so it gets it again.
        if (row.handed < MAX_HANDED) {
          this.q('UPDATE lead_turns SET handed = handed + 1, seen_at = ? WHERE id = ?').run(ts, row.id);
          return { id: row.id, again: true };
        }
        this.end(row, 'failed', `${row.agent} got it ${MAX_HANDED} times and never answered`);
      } else if (!participants.some((p) => this.kanban.oneAgent(p.agent, row.agent)) && !this.kanban.leadTeam.isLeaving(this.kanban.loopRow(project.id), row.agent)) {
        this.end(row, 'released', `${row.agent} left the loop`);
      } else if (ttlMinutes > 0 && this.kanban.awake.since(row.seen_at) >= ttlMinutes * 60_000) {
        this.end(row, 'failed', `Nothing was heard from ${row.agent} for ${ttlMinutes} minutes`);
      }
    }
    this.kanban.bets.settle(project, ts, { planning });
    const step = this.briefStep(project.id) ?? this.kanban.looks.lookUpFor(project, asked, NOT_LOOKED_UP);
    if (!step?.kind) return null;
    if (step.kind === 'look_up') return this.hand(project, step, asked);
    if (!roles.includes(KINDS[step.kind].role)) return null;
    if (step.about.by && !this.kanban.reviewers.may(project.id, step.about.by, name)) return null;
    // Whoever plans needs somebody who may check it.
    if (step.kind === 'draft_brief' && !this.kanban.bets.canBeJudged(project, [name], participants)) return null;
    return this.hand(project, { ...step, about: { ...step.about, ...(step.kind === 'check_brief' && { web: Boolean(limits?.includes('web')) }) } }, asked);
  }

  // Before the work of the board: whether the team still fits it (staffing.js). In a tx.
  staffing(project, asked) {
    const { roles } = asked;
    const stuck = Object.keys(this.kanban.staffing.stuck(project));
    // When nobody who plans can work, somebody else decides who does.
    const standsIn = !roles.includes('plan') && stuck.includes('plan') && roles.join() !== 'final';
    if (!roles.includes('plan') && !standsIn) return null;
    const brief = Boolean(this.briefStep(project.id));
    if (brief && !stuck.length) return null;
    const needs = standsIn ? ['nobody:plan'] : brief ? stuck.map((role) => `nobody:${role}`) : null;
    return this.hand(project, this.kanban.staffing.step(project, asked.ts, needs), asked);
  }

  // After the reviews: what another agent proposed is challenged, whether a bet helped is checked, and what others found too, before more is
  // built. A rest for want of ideas holds none of it up. In a tx.
  judge(project, asked) {
    if (this.briefStep(project.id)) return null;
    const round = this.hand(project, this.kanban.rounds.reviewFor(project, asked), asked);
    if (round || !asked.roles.includes('review')) return round;
    return this.hand(project, this.kanban.bets.challengeFor(project, asked.name), asked) ?? this.hand(project, this.kanban.results.checkFor(project, asked), asked) ?? this.hand(project, this.kanban.looks.checkFor(project, asked), asked);
  }

  // After building: rework what was sent back. With less ready than the agents could build (wanting), look for evidence, and once that is
  // checked, choose what comes next, also while the last work is still being checked. A look or a check that only an agent who is away for long
  // could take holds up no choice. With nothing to choose from, look inside instead, and then rest, once nothing on the board can move by itself
  // either (idle). In a tx.
  decide(project, asked) {
    const { name, roles, participants, idle, wanting, looks } = asked;
    if (!roles.includes('plan') || this.briefStep(project.id)) return null;
    const revise = this.hand(project, this.kanban.bets.reviseFor(project, name), asked);
    if (revise || !wanting || this.kanban.bets.unsettled(project.id).length || !this.kanban.bets.canBeJudged(project, [name], this.kanban.looks.soon(project, participants))) return revise;
    this.kanban.rests.afterFruitless(project, asked.ts);
    // Kept with the turn, so that the research that a round goes without can be made up for.
    const away = Boolean(this.kanban.looks.researchAway(project, participants));
    const hand = (step) => this.hand(project, away && step?.kind ? { ...step, about: { ...step.about, research_away: true } } : step, asked);
    const look = hand(this.kanban.looks.lookFor(project, asked));
    if (look || this.kanban.looks.waiting(project, participants, looks)) return look;
    const choose = this.kanban.bets.chooseStep(project.id, { idle });
    if (choose) return hand(choose);
    const instead = hand(this.kanban.looks.lookFor(project, asked, { instead: true }));
    if (instead || this.kanban.looks.instead(project, participants, looks).length) return instead;
    if (idle) this.kanban.rests.forWantOfIdeas(project, looks, asked.ts);
    return null;
  }

  // Gives a step {kind, about} to the agent that asked, if its turn can be held to what the step may touch. In a tx.
  hand(project, step, { name, limits, ts }) {
    if (!step?.kind || !mayTake(limits, step.kind, step.about)) return null;
    const { kind, about } = step;
    const { lastInsertRowid } = this.q('INSERT INTO lead_turns (project_id, cycle, kind, question, about, agent, started_at, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      project.id,
      this.kanban.rests.cycleOf(project.id, about),
      kind,
      KINDS[kind].question(about),
      JSON.stringify(about),
      name,
      ts,
      ts,
    );
    return { id: Number(lastInsertRowid), again: false };
  }

  // What the agent gets: the question, its material, and the shape of the answer.
  turn(id, iteration) {
    const row = this.turnRow(id);
    const kind = KINDS[row.kind];
    const about = JSON.parse(row.about);
    const project = this.kanban.getProject(row.project_key);
    const before = this.q("SELECT kind, status, note, about FROM lead_turns WHERE project_id = ? AND id < ? AND status <> 'released' ORDER BY id DESC LIMIT 1").get(row.project_id, row.id);
    const guidance = kind.guidance(about);
    const limits = kind.needs(about);
    const folder = kind.folder(about);
    const versions = folder.includes('versions') ? kind.versions(about) : null;
    const turn = {
      action: row.kind,
      iteration,
      lead_turn: { id: row.id, kind: row.kind, cycle: row.cycle, web: limits === 'web', limits, folder, ...(versions && { versions }), ...(limits === 'run' && project.setup_command && { setup: project.setup_command }) },
      question: row.question,
      guidance,
      brief: this.briefFor(row.project_id),
      // A trial hears nothing: the versions are in another order now, and what went wrong could say which one is newer.
      ...(before?.status === 'failed' && before.kind === row.kind && row.kind !== 'trial' && mayHear(row.kind, about, { kind: before.kind, about: JSON.parse(before.about) }) && { last_attempt: `The last attempt came to nothing: ${before.note}` }),
      answer_format: kind.format(about),
      repo_path: project.repo_path,
      instructions: `${row.question} ${guidance} ${folder.includes('history') ? `Without a folder board-history/, get its files from GET /api/lead/turns/${row.id}/files. ` : ''}${versions ? `Without the folders, make them outside the repo with git archive: ${versions.map((v) => `${v.folder}/ from ${v.commit ?? 'the base branch'}${v.has?.length && !v.blind ? `, which must contain ${v.has.join(', ')} (git merge-base --is-ancestor), or it isn't what users have` : ''}${v.without && !v.blind ? `, which must contain none of ${v.without.join(', ')}, or it isn't the version before: then call lead_answer with failed: "not_before: <that commit>", and the next turn has another one` : ''}`).join('; ')}. ` : ''}Answer with lead_answer (turn: ${row.id}, answer: an object like answer_format). If you can't, call it with failed: "why". Then call loop_next_turn again.`,
    };
    return { ...turn, ...this.material(row, about, project, JSON.stringify(turn).length) };
  }

  material(row, about, project, used) {
    if (row.kind in BET_TURNS) return this.kanban.bets.material(row, about, project, used);
    if (row.kind in LOOK_TURNS) return this.kanban.looks.material(row, about, project);
    if (row.kind in RESULT_TURNS) return this.kanban.results.material(row, about, project);
    if (row.kind in TEAM_TURNS) return this.kanban.staffing.material(row, about, project);
    if (row.kind in ROUND_TURNS) return this.kanban.rounds.material(row, about);
    if (row.kind !== 'draft_brief') return {};
    const rows = this.briefRows(row.project_id);
    const goal = this.kanban.loopRow(row.project_id)?.goal;
    return {
      project: { name: project.name, description: project.description, agent_brief: project.agent_brief },
      ...(goal && { goal }),
      decisions: this.kanban.listDecisions(project.key).slice(0, 30).map((d) => ({ id: d.id, title: d.title, decision: d.decision.slice(0, 600) })),
      ...(about.revise && { doubts: Object.fromEntries(about.parts.filter((p) => rows[p]?.doubt).map((p) => [p, quoted(rows[p].doubt)])) }),
    };
  }

  // The files that belong in the folder of a turn, besides the code: the project's history, for a turn that has no board.
  files(id, actor) {
    const row = this.turnRow(id);
    this.assertTheirs(row, requireAgent(actor));
    const wanted = KINDS[row.kind].folder(JSON.parse(row.about));
    return { turn: row.id, files: wanted.includes('history') ? this.kanban.history.files(this.kanban.projectRow(row.project_key)) : [] };
  }

  // Research may not see the code any more: that ends the turns that have both, whether or not somebody asks again. In a tx.
  hideCode(projectId) {
    for (const row of this.q("SELECT * FROM lead_turns WHERE project_id = ? AND status = 'running'").all(projectId)) {
      if (JSON.parse(row.about).sees_code) this.end(row, 'released', 'Research may not see the code any more');
    }
  }

  // The turn's agent is still at it.
  heartbeat(id, actor) {
    const row = this.turnRow(id);
    this.assertTheirs(row, requireAgent(actor));
    this.q('UPDATE lead_turns SET seen_at = ? WHERE id = ?').run(now(), row.id);
    return { ok: true };
  }

  assertTheirs(row, name) {
    if (!this.kanban.oneAgent(row.agent, name)) throw new ApiError(403, `Lead turn ${row.id} is ${row.agent}'s. Only the agent that got a turn can answer it`);
    if (row.status !== 'running') throw new ApiError(409, `Lead turn ${row.id} is over (${row.status}${row.note ? `: ${row.note}` : ''}). Call loop_next_turn for your next one`);
  }

  // The one door for what a lead turn found: {answer} in the shape the turn asked for, or {failed: "why"}. All of it is written, or nothing.
  answer(id, input = {}, actor) {
    const name = requireAgent(actor);
    const failed = text(input.failed, 'failed', { max: 1000 });
    const out = this.kanban.tx(() => {
      const row = this.turnRow(id);
      this.assertTheirs(row, name);
      if (failed) {
        // The board was wrong about a version, not the agent: the next turn gets another one, and this was no try.
        const before = NOT_BEFORE.test(failed) && row.kind in RESULT_TURNS ? JSON.parse(row.about).versions?.find((v) => v.without) : null;
        const status = interruption(input) || before ? 'released' : 'failed';
        const why = before ? failed.replace(NOT_BEFORE, '').replace(/^([0-9a-f]{7,64})\W*$/i, '$1, which was built for this, is in the version before') : failed;
        this.end(row, status, why, before ? { not_before: before.commit } : null);
        return { project: row.project_key, turn: row.id, status };
      }
      const about = JSON.parse(row.about);
      const answer = input.answer === undefined || input.answer === null ? {} : obj(input.answer, 'answer');
      const problems = [];
      const cuts = [];
      const result = cutting(cuts, () => this[row.kind](row, about, answer, problems, now(), { commits: readCommits(input.commits) }));
      if (problems.length) {
        throw new ApiError(400, `The answer isn't complete, so nothing was saved: ${problems.join('; ')}. Send all of it again`, { missing: problems });
      }
      const note = cutting(cuts, () => text(prose(input.note, 'note', 1000), 'note', { max: 1000 }));
      const { events = [], keep, ...rest } = result;
      const cut = cuts.length ? `Cut to fit: ${cuts.map((c) => `${c.field} (${c.was} characters, at most ${c.max})`).join(', ')}.` : null;
      this.end(row, 'done', [note, cut].filter(Boolean).join(' ') || null, keep ?? answer);
      return { project: row.project_key, turn: row.id, status: 'done', ...rest, ...(cut && { cut }), events };
    });
    const { events = [], ...said } = out;
    for (const [type, key] of events) this.kanban.emit(type, out.project, key, { actor: name });
    this.kanban.emit('lead.updated', out.project, null, { actor: name });
    return said;
  }

  look(...args) {
    return this.kanban.looks.look(...args);
  }

  check_findings(...args) {
    return this.kanban.looks.check_findings(...args);
  }

  staff(...args) {
    return this.kanban.staffing.staff(...args);
  }

  look_up(row, about, answer, problems, ts) {
    if (answer.offline === true) return { offline: true, keep: { offline: true } };
    const words = this.alternativesFrom(answer, problems, ts.slice(0, 10));
    if (problems.length) return {};
    const what = this.write(row.project_id, 'alternatives', words.text, { by: row.agent, outside: true, ts });
    this.kanban.log(row.project_id, null, null, row.agent, 'alternatives_looked_up', { alternatives: words.found });
    return { [what]: ['alternatives'], alternatives: words.found };
  }

  review_round(...args) {
    return this.kanban.rounds.reviewed(...args);
  }

  choose(...args) {
    return this.kanban.bets.choose(...args);
  }

  challenge(...args) {
    return this.kanban.bets.challenge(...args);
  }

  check_result(...args) {
    return this.kanban.results.check_result(...args);
  }

  trial(...args) {
    return this.kanban.results.trial(...args);
  }

  // An answer's text, or undefined with the reason in problems.
  asked(problems, value, field, max) {
    try {
      return text(value, field, { max, required: true });
    } catch (err) {
      problems.push(err.message);
      return undefined;
    }
  }

  draft_brief(row, about, answer, problems, ts) {
    const given = answer.parts && typeof answer.parts === 'object' ? answer.parts : {};
    const out = [];
    for (const part of about.parts) {
      const p = typeof given[part] === 'string' ? { text: given[part] } : (given[part] ?? {});
      if (part === 'alternatives' && !p.text) continue; // Another agent looks them up.
      // in_hands_when is a choice: cut, it could lose the second word that makes it unclear.
      const words = this.asked(problems, part === 'in_hands_when' ? p.text : prose(p.text, `parts.${part}`, MAX_PART), `parts.${part}`, MAX_PART);
      if (words === undefined) continue;
      // Agents like to explain a choice ("merged: people run the main branch"), so one of the words in a sentence is enough.
      const named = part === 'in_hands_when' ? IN_HANDS.filter((w) => new RegExp(`\\b${w}\\b`, 'i').test(words)) : [];
      if (part === 'in_hands_when' && named.length !== 1) problems.push(`parts.in_hands_when must be one of ${IN_HANDS.join(', ')}`);
      const value = part === 'in_hands_when' ? named[0] : words;
      const source = typeof p.source === 'string' ? p.source.trim().slice(0, 300) : '';
      // Otherwise a guess would switch off, without anybody noticing, that the lead finds out what helped.
      if (part === 'in_hands_when' && ['tagged', 'delivered'].includes(value) && !source) problems.push(`parts.in_hands_when: with ${value}, nothing is checked until ${value === 'tagged' ? 'a version is tagged' : 'somebody says so, each time'}. Give the file that shows how that happens here as the source, or write merged`);
      out.push({ part, words: value, source: source || null, guess: !source || p.guess === true });
    }
    if (problems.length) return {};
    const done = { written: [], proposed: [] };
    for (const { part, words, source, guess } of out) {
      const what = this.write(row.project_id, part, words, { by: row.agent, guess, source, ts });
      done[what]?.push(part);
    }
    const guesses = out.filter((p) => p.guess && done.written.includes(p.part)).map((p) => p.part);
    this.kanban.log(row.project_id, null, null, row.agent, about.revise ? 'brief_revised' : 'brief_drafted', { ...done, guesses });
    return { ...done, guesses };
  }

  check_brief(row, about, answer, problems, ts) {
    const given = answer.parts && typeof answer.parts === 'object' ? answer.parts : {};
    const verdicts = [];
    for (const part of about.parts) {
      const verdict = String(given[part]?.verdict ?? '').trim().toLowerCase();
      const reason = line(given[part]?.reason, 600);
      if (!['holds', 'doubt'].includes(verdict)) problems.push(`parts.${part}.verdict must be holds or doubt`);
      else if (verdict === 'doubt' && !reason) problems.push(`parts.${part}.reason: say what you doubt`);
      else verdicts.push({ part, doubt: verdict === 'doubt' ? reason : null });
    }
    const web = about.web && answer.offline !== true;
    const { text: words, found } = web ? this.alternativesFrom(answer, problems, ts.slice(0, 10)) : {};
    if (problems.length) return {};
    for (const { part, doubt } of verdicts) {
      this.q('UPDATE briefs SET doubt = ?, checked_by = ? WHERE project_id = ? AND part = ? AND by_person = 0').run(doubt, row.agent, row.project_id, part);
    }
    const before = this.briefRows(row.project_id).alternatives;
    if (web) this.write(row.project_id, 'alternatives', words, { by: row.agent, outside: true, ts });
    // Names from an agent's memory are where to start looking, not something that anyone looked at.
    else if (!before?.by_person && !before?.text.startsWith(NOT_LOOKED_UP)) {
      this.write(row.project_id, 'alternatives', `${NOT_LOOKED_UP}${before ? `\nNamed from memory: ${before.text}` : ''}`, { by: before?.written_by ?? row.agent, guess: true, ts });
    }
    const doubts = verdicts.filter((v) => v.doubt).map((v) => v.part);
    this.kanban.log(row.project_id, null, null, row.agent, 'brief_checked', { doubts, ...(web && { alternatives: found }) });
    return { doubts, ...(web && { alternatives: found }) };
  }

  // What the users could use instead, each with the address that was opened and the day: {text, found}.
  alternativesFrom(answer, problems, day) {
    const named = Array.isArray(answer.alternatives) ? answer.alternatives : [];
    if (named.length > MAX_ALTERNATIVES) problems.push(`alternatives: at most ${MAX_ALTERNATIVES}, the ones that matter most to these users`);
    const lines = named.slice(0, MAX_ALTERNATIVES).map((a, i) => {
      const [title, url, note] = [line(a?.name, 80).replace(/[[\]]/g, ''), webAddress(a?.url), line(a?.note, 240)];
      if (!title) problems.push(`alternatives[${i}].name is required`);
      if (!url) problems.push(`alternatives[${i}].url must be the http(s) address of the page you opened`);
      return `- [${title}](${url}), looked at ${day}${note ? `: ${note}` : ''}`;
    });
    const none = line(answer.none_found, 300);
    if (!lines.length && !none) problems.push('alternatives: name at least one with its address, or say in none_found what you searched for');
    return { text: lines.length ? lines.join('\n') : `None found on ${day}: ${none}`, found: lines.length };
  }

  // ------------------------------------------------------------- what people and agents see

  // What a lead with nothing to hand out is waiting for.
  waiting(projectId) {
    const held = this.kanban.rests.current(projectId);
    // During a rest for want of ideas, a report that came in is still checked and chosen from.
    if (held && held.why !== 'nothing') return this.kanban.rests.say(held);
    const why = this.whyWaiting(projectId);
    const built = this.kanban.results.say(projectId);
    if (why || held) return `${why ?? this.kanban.rests.say(held)}${built}`;
    const seen = this.kanban.bets.lastChoice(projectId);
    return `${seen ? 'It has chosen from all the evidence that is checked.' : 'The brief is ready, and there is no checked finding to choose from.'} New evidence starts it again: add a finding, or put work in To Do.${built}`;
  }

  // In words, or null when only a rest is left.
  whyWaiting(projectId) {
    const step = this.briefStep(projectId);
    if (step?.running) return `Waiting for ${step.running.agent}, who is ${KINDS[step.running.kind].doing()}.`;
    if (step?.until) return `Drafting the brief came to nothing ${MAX_FAILURES} times (${step.why}). It is tried again at ${clock(step.until)}. A person can also write it, in the Lead view.`;
    const loop = this.kanban.loopRow(projectId);
    const participants = JSON.parse(loop?.participants ?? '[]');
    const unheld = this.unheld(projectId, participants);
    if (unheld) return unheld;
    if (step?.kind === 'check_brief') return `The brief waits for another agent than ${step.about.by} to check it.`;
    if (step?.kind) return `The brief waits for an agent that may plan, to ${step.about.revise ? 'look again at what was doubted' : 'write it'}.`;
    const next = this.kanban.bets.chooseStep(projectId);
    if (next?.wait) return next.wait;
    const project = this.projectById(projectId);
    const { look_turns: looks } = this.kanban.loopConfig(loop);
    const looking = this.kanban.looks.waiting(project, participants, looks);
    if (looking) return looking;
    if (next) return `${this.kanban.bets.putOff(projectId) ? 'The last choice left something for later, and now there is room for it.' : 'There is checked evidence that no choice has seen yet.'} It waits for an agent that may plan, to choose what to build.`;
    const rest = this.kanban.rests.active(projectId, 'nothing');
    if (rest && Date.parse(rest.until) <= Date.now()) return `Its rest is over. The next round starts when an agent asks for its next turn (npm run loop -- ${project.key}).`;
    if (rest) return null;
    const long = this.kanban.looks.waitingLong(project, participants, looks);
    if (long) return long;
    const round = this.kanban.looks.round(projectId);
    if (looks && !round.done.length && !round.failed(true).length && !round.failed(false).length && !round.offline && (round.rested || !round.choice || !JSON.parse(round.choice.answer).nothing)) {
      return `Nobody here can look for evidence. ${this.kanban.looks.research(project, participants, round).why ?? ''} You can also add a finding, or put work in To Do.`;
    }
    return null;
  }

  // An agent gets no turn that it can't be held to. Says so when a role has nobody else: planning takes reading, and reviewing also takes
  // running things, to challenge a bet.
  unheld(projectId, participants) {
    for (const [role, needed] of [['plan', ['read']], ['review', ['read', 'run']]]) {
      const those = participants.filter((p) => p.roles.includes(role)).map((p) => ({ name: p.agent, limits: this.kanban.looks.known(projectId, p.agent) }));
      if (!those.length || !those.every(({ limits }) => limits && needed.some((l) => !limits.includes(l)))) continue;
      return `Turns of a lead are kept apart from the board, and ${those.map((t) => t.name).join(' and ')} can't be held to that, so nobody here can ${role === 'plan' ? 'plan' : 'check'} for it. Claude Code, Codex and Antigravity can. For another CLI, say how in agents.json (limits).`;
    }
    return null;
  }

  projectById(projectId) {
    return this.q('SELECT * FROM projects WHERE id = ?').get(projectId);
  }

  get(projectKey) {
    const project = this.kanban.projectRow(projectKey);
    const loop = this.kanban.loopRow(project.id);
    const rows = this.briefRows(project.id);
    const mode = JSON.parse(loop?.config ?? '{}').mode === 'lead' ? 'lead' : 'goal';
    const status = loop?.status ?? 'idle';
    // A rest for want of ideas stops nothing that is on the board. While there is something, that is what people see.
    const held = this.kanban.rests.current(project.id);
    const { todo, in_progress: doing, review } = this.kanban.boardSummary(project.id);
    const rest = held?.why === 'nothing' && todo + doing + review ? null : held;
    const turns = this.q('SELECT * FROM lead_turns WHERE project_id = ? ORDER BY id DESC LIMIT 20').all(project.id);
    return {
      project: project.key,
      mode,
      status,
      ...(mode === 'lead' && status === 'running' && { now: this.now(project.id), rest: this.kanban.rests.format(rest), out_of_usage: this.kanban.rests.outOfUsage(loop) }),
      ...(mode === 'lead' && { spent: this.kanban.rests.spent(project.id, this.kanban.loopConfig(loop)) }),
      ...(loop?.stop_reason && { stop_reason: loop.stop_reason }),
      // settled: nothing is left to draft or check in it.
      brief: { ready: !this.lacksBrief(rows), settled: !this.lacksBrief(rows) && !this.briefStep(project.id), parts: PARTS.map((p) => this.formatPart(p, rows[p])) },
      ...(mode === 'lead' && { research: { ...this.researchFor(project, JSON.parse(loop.participants)), sees_code: this.kanban.looks.seesCode(project.id) }, looks: this.kanban.loopConfig(loop).look_turns }),
      findings: { counts: this.kanban.findings.counts(project.id), latest: this.kanban.findings.list(project.key, { limit: 10 }).findings.map(({ sightings, ...f }) => ({ ...f, sightings: sightings.slice(0, 1) })) },
      ...(mode === 'lead' && { team: { ...this.kanban.leadTeam.summary(loop), agents: this.kanban.leadTeam.seats(project, loop), ...this.kanban.staffing.view(loop) } }),
      bets: this.kanban.bets.overview(project.id),
      ...(mode === 'lead' && { rounds: this.kanban.rounds.format(project.id) }),
      // Whether what is finished reaches users by itself, and how the last time went (deliveries.js).
      delivers: Boolean(this.kanban.settingsFor(project.id).deliver_command),
      delivery: this.kanban.deliveries.view(project.id),
      turns: turns.map((t) => this.formatTurn(t)),
    };
  }

  // Whether there can be research now: {ok}, or {ok: false, why}.
  researchFor(project, participants) {
    const able = this.kanban.looks.research(project, participants);
    const away = able.ok && this.kanban.looks.researchAway(project, participants);
    return away ? { ok: false, why: away } : able;
  }

  now(projectId) {
    const { todo, in_progress: doing, review } = this.kanban.boardSummary(projectId);
    const rest = this.kanban.rests.current(projectId);
    if (!['budget', 'usage'].includes(rest?.why) && !this.briefStep(projectId) && todo + doing + review) return `Building: ${todo} to do, ${doing} in progress, ${review} in review.${this.meanwhile(projectId)}${this.kanban.deliveries.sayNow(projectId)}${this.kanban.jobs.sayHeld(projectId)}${this.kanban.rounds.say(projectId)}`;
    return `${this.waiting(projectId) ?? ''}${this.kanban.rounds.say(projectId)}`;
  }

  // Who is busy with one of the lead's own turns, in words, or ''. These turns are no task, so the board shows nothing of them.
  atWork(projectId, kinds = Object.keys(KINDS)) {
    return this.q("SELECT kind, agent, about FROM lead_turns WHERE project_id = ? AND status = 'running' ORDER BY id")
      .all(projectId)
      .filter((t) => kinds.includes(t.kind))
      .map((t) => ` ${t.agent} is ${KINDS[t.kind].doing(JSON.parse(t.about))}.`)
      .join('');
  }

  // Who prepares the next work while the last is still under way, or why nobody does yet, in words, or ''.
  meanwhile(projectId) {
    const turns = this.atWork(projectId, ['look', 'choose', 'challenge']);
    if (turns) return turns;
    const later = this.kanban.bets.sayPutOff(projectId);
    return later && ` ${later}`;
  }
}
