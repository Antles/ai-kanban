// The daily update (KB-103): what the lead did for the people who don't watch it, one page a day, read in about a minute.
// It is put together from the board's records and no model writes it. So each line leads to what it rests on, it costs nothing, and there is
// one also when every agent is out of usage. When a day is over its update is kept as it is, since what comes next and what needs a person
// can't be worked out later.
import { betRef } from './bets.js';
import { findingRef } from './findings.js';
import { duration } from './loop-runs.js';
import { ApiError, now } from './validate.js';

// Read at 240 words a minute. A longer stretch may take a little more. The names of tasks and pages behind a line aren't counted: they are
// there to be followed, not read.
export const MAX_WORDS = 240;
export const MAX_WORDS_LONG = 400;
const MAX_DAYS = 400;
const MAIL_WAIT_MS = 24 * 3_600_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const SAYS = { helped: 'It helped', not_enough: 'It helped, but not enough', no_help: "It didn't help", cant_tell: "Nobody can tell whether it helped" };
const HOLDS = { holds: 'checked, and it holds', partly: 'checked, and it holds only in part', wrong: 'checked, and it is wrong', new: 'not checked yet' };
const MOST_LEARNED = 3;
const KEEP = { needs: 3, changed: 3, results: 2, wrong: 1, learned: 1, next: 2, untested: 1 };

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const flat = (words) => String(words ?? '').replace(/^> ?/gm, '').replace(/[*_`#]+/g, '').replace(/\s+/g, ' ').trim();
const clip = (words, max) => {
  const all = flat(words);
  return all.length <= max ? all : `${all.slice(0, max).replace(/\s+\S*$/, '')}…`;
};
// The first sentence, if it isn't too long.
const first = (words, max) => clip(/^.+?[.!?](?=\s|$)/.exec(flat(words))?.[0] ?? words, max);
const stop = (words) => (/[.!?…]$/.test(words) ? words : `${words}.`);
const wordsIn = (words) => words.split(/\s+/).filter(Boolean).length;
export const wordsToRead = (u) => wordsIn([u.headline, ...u.sections.flatMap((s) => [s.title, ...s.items.map((i) => i.text), s.more ? `And ${s.more} more` : '']), usedText(u.used)].join(' '));

// ------------------------------------------------------------------ days

const two = (n) => String(n).padStart(2, '0');
// The calendar day of a time, where the board runs.
export const dayOf = (at) => {
  const d = new Date(at);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
};
const startOf = (day, plus = 0) => {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d + plus).toISOString();
};
const readDay = (value, what) => {
  const day = String(value ?? '');
  if (!DAY.test(day) || dayOf(new Date(startOf(day))) !== day) throw new ApiError(400, `${what} must be a day, such as 2026-12-24`);
  return day;
};

export class Updates {
  constructor(kanban) {
    this.kanban = kanban;
  }

  q(sql) {
    return this.kanban.q(sql);
  }

  // The lead ran on this day: an agent asked it for work.
  ran(projectId, at = Date.now()) {
    this.q('INSERT OR IGNORE INTO lead_days (project_id, day) VALUES (?, ?)').run(projectId, dayOf(at));
  }

  // Closes the days that are over. Called every minute, and at the start of the board. A day on which no agent could work counts too, since
  // then somebody has to hear of it. One on which nobody started an agent doesn't.
  tick(at = Date.now()) {
    const today = dayOf(at);
    const running = this.q("SELECT * FROM project_loops WHERE status = 'running' AND json_extract(config, '$.mode') = 'lead'").all().filter((loop) => this.kanban.rests.outOfUsage(loop).length);
    const open = this.q('SELECT d.project_id, d.day, p.key FROM lead_days d JOIN projects p ON p.id = d.project_id WHERE d.data IS NULL AND d.day < ? ORDER BY d.day').all(today);
    const isNew = running.filter((r) => !this.q('SELECT 1 FROM lead_days WHERE project_id = ? AND day = ?').get(r.project_id, today));
    if (!open.length && !isNew.length) return;
    this.kanban.tx(() => {
      for (const { project_id: id } of isNew) this.ran(id, at);
      for (const { project_id: id, day, key } of open) {
        const data = this.build(this.kanban.projectRow(key), { from: startOf(day), until: startOf(day, 1) });
        this.q('UPDATE lead_days SET data = ?, made_at = ? WHERE project_id = ? AND day = ?').run(JSON.stringify(data), now(), id, day);
      }
    });
    for (const { key } of open) this.kanban.emit('lead.updated', key, null, { actor: 'system' });
  }

  // Whether an update went out that named this big bet. Only then is more of it built than its smallest version, so that nobody is surprised.
  announced(bet) {
    const { key } = this.q('SELECT key FROM projects WHERE id = ?').get(bet.project_id);
    const days = this.q(`SELECT d.made_at, d.mailed_at FROM lead_days d, json_each(d.data, '$.announced') a WHERE d.project_id = ? AND a.value = ?`).all(bet.project_id, `${key}/${betRef(bet.number)}`);
    // Where it goes out by email, once it did. If that fails, a day later all the same.
    const mailed = this.kanban.mails.isOn(bet.project_id);
    return days.some((d) => !mailed || d.mailed_at || Date.now() - Date.parse(d.made_at) > MAIL_WAIT_MS);
  }

  // When the update of today reaches somebody.
  goesOut(projectId) {
    const mail = this.kanban.mails.status(projectId);
    return mail ? `with the email at ${mail.at}` : 'after midnight';
  }

  today() {
    return dayOf(Date.now());
  }

  // The days that have an update, the newest first.
  list(projectKey) {
    this.tick();
    const project = this.kanban.projectRow(projectKey);
    const rows = this.q('SELECT * FROM lead_days WHERE project_id = ? ORDER BY day DESC LIMIT ?').all(project.id, MAX_DAYS);
    return { project: project.key, mail: this.kanban.mails.status(project.id), days: rows.map((r) => ({ day: r.day, headline: this.read(project, r).headline, ...(!r.data && { so_far: true }) })) };
  }

  read(project, row) {
    return row.data ? JSON.parse(row.data) : this.build(project, { from: startOf(row.day), until: startOf(row.day, 1) });
  }

  // One day's update, or with `from` one for all the days up to it. day: such as 2026-12-24, or "latest".
  get(projectKey, wanted, { from } = {}) {
    this.tick();
    const project = this.kanban.projectRow(projectKey);
    const last = this.q('SELECT * FROM lead_days WHERE project_id = ? ORDER BY day DESC LIMIT 1').get(project.id);
    if (!last) throw new ApiError(404, `${project.key} has no update yet: there is one for each day on which its lead runs`);
    const day = wanted === 'latest' ? last.day : readDay(wanted, 'day');
    const start = from && readDay(from, 'from');
    if (start && start > day) throw new ApiError(400, 'from is after the day it goes up to');
    if (start && start < day) {
      return { project: project.key, name: project.name, day, from: start, ...this.build(project, { from: startOf(start), until: startOf(day, 1), max: MAX_WORDS_LONG }) };
    }
    const row = this.q('SELECT * FROM lead_days WHERE project_id = ? AND day = ?').get(project.id, day);
    if (!row) throw new ApiError(404, `The lead of ${project.key} didn't run on ${day}`);
    return { project: project.key, name: project.name, day, ...(row.data ? { made_at: row.made_at } : { so_far: true }), ...this.read(project, row) };
  }

  // ------------------------------------------------------------------ what is in it

  // {headline, sections: [{id, title, items: [{text, refs, bad?, stop?}], more?}], used, announced}. Kept to a length: first by leaving out
  // what matters least, and then by saying the rest shorter.
  build(project, { from, until, max = MAX_WORDS }) {
    for (const scale of [1, 0.8, 0.65, 0.5, 0.35]) {
      const update = this.collect(project, { from, until, scale });
      const long = () => wordsToRead(update) > max;
      const { sections } = update;
      while (long()) {
        const over = sections.map((s) => ({ s, spare: s.items.length - KEEP[s.id] })).filter((x) => x.spare > 0).sort((a, b) => b.spare - a.spare)[0];
        if (!over) break;
        over.s.items.pop();
        over.s.more = (over.s.more ?? 0) + 1;
      }
      if (!long() || scale === 0.35) return update;
    }
  }

  collect(project, { from, until, scale }) {
    const at = { project, from, until, cut: (words, n) => clip(words, Math.round(n * scale)), first: (words, n) => first(words, Math.round(n * scale)) };
    const tasks = this.q("SELECT * FROM tasks WHERE project_id = ? AND type <> 'epic' AND status = 'done' AND completed_at >= ? AND completed_at < ? ORDER BY completed_at, id").all(project.id, from, until);
    const bets = this.q('SELECT * FROM bets WHERE project_id = ? ORDER BY number').all(project.id);
    const results = bets.flatMap((b) => JSON.parse(b.results).filter((r) => r.at >= from && r.at < until).map((r) => ({ bet: b, ...r }))).sort((a, b) => (a.at < b.at ? -1 : 1));
    const told = new Set(); // results that are said where the change itself is
    const changed = this.changed(at, tasks, bets, results, told);
    const next = this.next(at, bets);
    const sections = [
      { id: 'needs', title: 'What needs you', items: this.needs(at, bets) },
      { id: 'changed', title: 'What changed', items: changed },
      { id: 'results', title: 'Did it help?', items: this.results(at, results.filter((r) => !told.has(r)), bets) },
      { id: 'wrong', title: 'What went wrong', items: this.wrong(at) },
      { id: 'learned', title: 'What it learned', items: this.learned(at) },
      { id: 'next', title: "What's next", items: next },
      { id: 'untested', title: 'Not tested', items: this.untested(at, tasks) },
    ].filter((s) => s.items.length);
    const learned = sections.find((s) => s.id === 'learned');
    if (learned?.items.length > MOST_LEARNED) learned.more = learned.items.splice(MOST_LEARNED).length;
    return { headline: this.headline(at, { changes: tasks.filter((t) => !JSON.parse(t.handoff ?? '{}').no_code), results }), sections, used: this.used(at), announced: next.filter((i) => i.big).map((i) => `${project.key}/${i.stop}`) };
  }

  key(project, number) {
    return { label: `${project.key}-${number}`, task: `${project.key}-${number}` };
  }

  headline({ project, from, until }, { changes, results }) {
    const day = Date.parse(until) - Date.parse(from) < 26 * 3_600_000;
    const n = (kind) => results.filter((r) => r.result === kind).length;
    const said = [n('helped') && `${plural(n('helped'), 'bet')} helped`, n('not_enough') && `${plural(n('not_enough'), 'bet')} helped too little`, n('no_help') && `${plural(n('no_help'), 'bet')} didn't help`, n('cant_tell') && `for ${plural(n('cant_tell'), 'bet')} nobody can tell`].filter(Boolean);
    const outcome = said.length ? ` Of what was built, ${said.join(', ')}.` : '';
    const when = !day ? 'in this time' : 'on this day';
    if (!changes.length) return `Nothing changed in ${project.name} ${when}.${outcome}`;
    const how = this.kanban.results.inHandsWhen(project.id);
    const has = how === 'merged' ? ', and your users have them' : '';
    return `${plural(changes.length, 'change')} in ${project.name} ${changes.length === 1 ? 'is' : 'are'} finished${changes.length === 1 ? has.replace('them', 'it') : has}.${outcome}`;
  }

  // Finished work: once for each bet, with what came of it if that is known by now, and each other task by itself.
  changed(at, tasks, bets, results, told) {
    const { project, from, until, cut } = at;
    const how = this.kanban.results.inHandsWhen(project.id);
    const items = [];
    for (const bet of bets) {
      const mine = tasks.filter((t) => t.epic_id && t.epic_id === bet.epic_id);
      const hands = JSON.parse(bet.in_hands ?? 'null');
      const reached = how !== 'merged' && hands && hands.at >= from && hands.at < until;
      if (!mine.length && !reached) continue;
      const { done, total } = this.kanban.bets.tasksOf(bet);
      const where = reached ? ` Users have it now${hands.tag ? ` (${hands.tag})` : ''}.` : bet.state === 'accepted' && total > done ? ` ${done} of ${plural(total, 'task')} done.` : how !== 'merged' && !hands ? " Users don't have it yet." : '';
      const result = results.findLast((r) => r.bet.id === bet.id);
      if (result) {
        told.add(result);
        items.unshift(this.resultOf(at, result, mine));
        continue;
      }
      items.push({ text: `${stop(cut(bet.title, 110))}${where}`, refs: [{ label: betRef(bet.number), bet: betRef(bet.number) }, ...mine.slice(0, 3).map((t) => this.key(project, t.number))] });
    }
    const undone = new Set(bets.map((b) => b.undo_id).filter(Boolean));
    for (const t of tasks.filter((t) => !bets.some((b) => t.epic_id && t.epic_id === b.epic_id))) {
      const handoff = JSON.parse(t.handoff ?? '{}');
      items.push({ text: `${undone.has(t.id) ? 'Taken back: ' : ''}${stop(cut(t.title, 110))}${handoff.no_code ? ' It changed no code.' : ''}`, refs: [this.key(project, t.number)] });
    }
    return items;
  }

  resultOf({ project, cut, first: opening }, { bet, ...r }, tasks = []) {
    const numbers = r.after && r.way !== 'trial' ? `Before: ${stop(cut(r.before.is, 80))} After: ${stop(cut(r.after.is, 80))}` : stop(opening(r.why, 160));
    const undo = r.result === 'no_help' && bet.undo_id && this.q('SELECT number, status FROM tasks WHERE id = ?').get(bet.undo_id);
    return {
      text: `${stop(cut(bet.title, 110))} ${SAYS[r.result]}. ${numbers}${undo ? (undo.status === 'done' ? ' It was taken back.' : ' It is being taken back.') : ''}`,
      refs: [{ label: betRef(bet.number), bet: betRef(bet.number) }, ...tasks.slice(0, 3).map((t) => this.key(project, t.number)), ...(undo ? [this.key(project, undo.number)] : [])],
      ...(r.result !== 'helped' && { bad: true }),
    };
  }

  // What came of changes from an earlier day, and what was stopped.
  results(at, results, bets) {
    const { from, until, cut } = at;
    const said = results.map((r) => this.resultOf(at, r));
    // Stopped before there was a result. What was only an idea when it was dropped is no news.
    const stopped = bets.filter((b) => b.state === 'stopped').map((b) => ({ b, ended: JSON.parse(b.ended ?? '{}') })).filter(({ ended }) => ended.at >= from && ended.at < until);
    return [...said, ...stopped.map(({ b, ended }) => ({ text: `Stopped: ${stop(cut(b.title, 90))} ${stop(cut(ended.why, 120))}`, refs: [{ label: betRef(b.number), bet: betRef(b.number) }], bad: true }))];
  }

  // Research first, and of that what a bet rests on.
  learned({ project, from, until, cut }) {
    const rows = this.q(
      `SELECT f.*, EXISTS (SELECT 1 FROM bet_findings b WHERE b.finding_id = f.id) AS used FROM findings f
       WHERE f.project_id = ? AND f.same_as IS NULL AND f.state IN ('holds', 'partly', 'wrong') AND f.kind <> 'history' AND json_extract(f.checked, '$.at') >= ? AND json_extract(f.checked, '$.at') < ?
       ORDER BY f.kind <> 'research', used DESC, f.state = 'wrong', f.state = 'partly', f.number`,
    ).all(project.id, from, until);
    return rows.map((f) => {
      const page = this.q("SELECT source FROM sightings WHERE finding_id = ? AND place = 'url' ORDER BY at LIMIT 1").get(f.id)?.source;
      const words = f.state === 'partly' ? (JSON.parse(f.checked).narrower ?? f.title) : f.title;
      return { text: `${f.outside ? `“${cut(words, 130)}”` : stop(cut(words, 130))} (${HOLDS[f.state]})`, refs: [{ label: findingRef(f.number), finding: findingRef(f.number) }, ...(page ? [{ label: new URL(page).hostname, url: page }] : [])], ...(f.outside && { outside: true }) };
    });
  }

  wrong({ project, from, until, cut }) {
    const within = [project.id, from, until];
    const items = [];
    const board = { label: 'Lead view', view: 'lead' };
    const shelved = this.q("SELECT DISTINCT t.number, t.title FROM activity a JOIN tasks t ON t.id = a.task_id WHERE a.project_id = ? AND a.action = 'shelved' AND a.created_at >= ? AND a.created_at < ? AND t.shelved = 1 ORDER BY t.number").all(...within);
    if (shelved.length) items.push({ text: `Given up after several tries: ${stop(cut(shelved.map((t) => t.title).join('; '), 160))}`, refs: shelved.slice(0, 3).map((t) => this.key(project, t.number)) });
    const failed = this.q("SELECT note, status FROM lead_turns WHERE project_id = ? AND ended_at >= ? AND ended_at < ? AND status = 'failed' ORDER BY id DESC").all(...within);
    if (failed.length) items.push({ text: `${plural(failed.length, 'turn')} of the lead's own came to nothing. The last: ${stop(cut(failed[0].note ?? 'no reason given', 120))}`, refs: [board] });
    if (this.q("SELECT 1 FROM activity WHERE project_id = ? AND created_at >= ? AND created_at < ? AND action = 'research_skipped' LIMIT 1").get(...within)) items.push({ text: 'No page opened when it wanted to look on the web, so there was no research.', refs: [board] });
    for (const [why, says] of [['budget', 'its budget was used up'], ['usage', 'no agent could work']]) {
      const rests = this.q('SELECT started_at, ended_at, until, note FROM lead_rests WHERE project_id = ? AND why = ? AND started_at < ? AND COALESCE(ended_at, until) >= ? ORDER BY id').all(project.id, why, until, from);
      const end = Math.min(Date.parse(until), Date.now());
      const ms = rests.reduce((sum, r) => sum + Math.max(0, Math.min(end, r.ended_at ? Date.parse(r.ended_at) : end) - Math.max(Date.parse(from), Date.parse(r.started_at))), 0);
      if (ms >= 60_000) items.push({ text: `It stood still for ${duration(ms)}, because ${says}. ${stop(cut(rests.at(-1).note, 140))}`, refs: [board] });
    }
    return items;
  }

  // What comes now. Big bets are first, since they are said here before more of them is built.
  next({ project, cut, first: opening }, bets) {
    const items = [];
    const about = (b) => this.kanban.bets.nowOf(b, JSON.parse(b.authors), this.kanban.bets.tasksOf(b));
    const open = bets.filter((b) => ['proposed', 'accepted'].includes(b.state) || (b.state === 'built' && b.big && b.stage === 'smallest'));
    for (const b of open.sort((a, z) => z.big - a.big)) {
      const terms = JSON.parse(b.terms);
      const ref = betRef(b.number);
      const state = !b.big || (b.stage === 'rest' && !this.kanban.bets.unannounced(b))
        ? stop(cut(about(b), 120))
        : b.stage === 'rest' ? 'Its smallest version helped. The rest is built next, unless you stop it.' : 'Its smallest version comes first. If that helps, the rest follows, unless you stop it.';
      items.push({ text: `${b.big ? 'Something big: ' : ''}${stop(cut(b.title, 110))} For: ${stop(opening(terms.helps, 120))} ${state}`, refs: [{ label: ref, bet: ref }], stop: ref, ...(b.big && { big: true }) });
    }
    const epics = new Set(bets.map((b) => b.epic_id).filter(Boolean));
    const waiting = this.q("SELECT number, title, epic_id, status FROM tasks WHERE project_id = ? AND type <> 'epic' AND status IN ('todo', 'in_progress', 'review') ORDER BY status = 'todo', number").all(project.id).filter((t) => !epics.has(t.epic_id));
    if (waiting.length) items.push({ text: `${plural(waiting.length, 'other task')}: ${stop(cut(waiting.slice(0, 3).map((t) => t.title).join('; '), 160))}`, refs: waiting.slice(0, 3).map((t) => this.key(project, t.number)) });
    if (!items.length) {
      const loop = this.kanban.loopRow(project.id);
      const words = loop?.status === 'running' ? this.kanban.lead.now(project.id) : `The lead is ${loop?.status ?? 'not running'}.`;
      items.push({ text: stop(cut(words, 200)), refs: [{ label: 'Lead view', view: 'lead' }] });
    }
    return items;
  }

  needs({ project, cut }, bets) {
    const loop = this.kanban.loopRow(project.id);
    if (!loop) return [];
    const lead = { label: 'Lead view', view: 'lead' };
    const items = this.kanban.rests.outOfUsage(loop).filter((o) => o.fix).map((o) => ({ text: `${o.agent} can't work now${o.why === 'signed_out' ? ', because it is signed out' : ''}. To put that right: ${stop(cut(o.fix, 160))}`, refs: [lead] }));
    if (loop.status === 'paused' && loop.stop_reason) items.unshift({ text: `The lead is paused: ${stop(cut(loop.stop_reason, 220))}`, refs: [lead] });
    const mail = this.kanban.mails.needs(project.id);
    if (mail) items.push({ text: stop(cut(mail, 300)), refs: [lead] });
    const held = this.kanban.jobs.sayHeld(project.id).trim();
    if (held) items.push({ text: stop(cut(held, 260)), refs: this.kanban.jobs.heldMerges(project.id).slice(0, 3).map((m) => this.key(project, m.number)) });
    if (this.kanban.results.inHandsWhen(project.id) === 'delivered') {
      const mine = bets.filter((b) => b.state === 'built' && !b.in_hands);
      if (mine.length) items.push({ text: `Built, and waiting for you to say that users have it: ${stop(cut(mine.map((b) => b.title).join('; '), 160))}`, refs: mine.slice(0, 3).map((b) => ({ label: betRef(b.number), bet: betRef(b.number) })) });
    }
    const proposed = this.q('SELECT COUNT(*) AS n FROM briefs WHERE project_id = ? AND proposed IS NOT NULL').get(project.id).n;
    if (proposed) items.push({ text: `An agent suggests other words for ${plural(proposed, 'part')} of the brief that you wrote. Until you choose, yours count.`, refs: [lead] });
    return items;
  }

  untested({ project, cut }, tasks) {
    return tasks
      .map((t) => ({ t, untested: JSON.parse(t.handoff ?? '{}').untested }))
      .filter((x) => x.untested)
      .map(({ t, untested }) => ({ text: stop(cut(untested, 150)), refs: [this.key(project, t.number)] }));
  }

  used({ project, from, until }) {
    const { tokens, cost_usd: cost } = this.kanban.scores.spent('project_id = ? AND created_at >= ? AND created_at < ?', project.id, from, until);
    return { minutes: Math.round(this.kanban.rests.minutesOfTurns(project.id, from, until)), tokens, cost_usd: cost };
  }
}

// ------------------------------------------------------------------ in words

const count = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} million` : n >= 1e3 ? `${Math.round(n / 1e3)} thousand` : String(n));
export const usedText = ({ minutes, tokens, cost_usd: cost }) =>
  [minutes && `${duration(minutes * 60_000)} of agents' work`, tokens && `${count(tokens)} tokens`, cost && `$${cost.toFixed(2)} as the agents report it`].filter(Boolean).join(', ');

// The update as plain text, for an email or a terminal. link(ref): the address of a ref, or null.
export function asText(update, { link = () => null } = {}) {
  const refs = (item) => item.refs.filter((r) => !r.view || link(r)).map((r) => (r.url ? r.url : link(r) ? `${r.label}: ${link(r)}` : r.label)).join(', ');
  const used = usedText(update.used);
  return [
    update.headline,
    ...update.sections.map((s) => [s.title.toUpperCase(), ...s.items.map((i) => `- ${i.text}${refs(i) && ` [${refs(i)}]`}`), ...(s.more ? [`- And ${s.more} more, on the board`] : [])].join('\n')),
    ...(used ? [`Used: ${used}.`] : []),
  ].join('\n\n');
}
