// The daily update (KB-103): what the lead did for the people who don't watch it, one page a day, read in about a minute.
// It is put together from the board's records and no model writes it. So each line leads to what it rests on, it costs nothing, and there is
// one also when every agent is out of usage. When a day is over its update is kept as it is, since what comes next and what needs a person
// can't be worked out later.
import { betRef } from './bets.js';
import { dayOf, startOf, inZone } from './calendar.js';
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
// After this many updates that should have named a big bet and didn't, it goes on all the same.
const MAX_UNNAMED = 3;
const SAYS = { helped: (it) => `${it} helped`, not_enough: (it) => `${it} helped, but not enough`, no_help: (it) => `${it} didn't help`, cant_tell: (it) => `Nobody can tell whether ${lower(it)} helped` };
// A big bet is built, used, checked and taken back in parts, so every line about one says which part it means.
const PARTS = { smallest: 'Its smallest version', rest: 'The rest of it' };
const HOLDS = { holds: 'checked, and it holds', partly: 'checked, and it holds only in part', wrong: 'checked, and it is wrong', new: 'not checked yet' };
// What a decided big bet does next, before "unless you stop it": by its part, with a + for the follow-up of that.
const BIG = {
  'smallest accepted': 'Its smallest version comes first. If that helps, the rest follows,',
  'smallest built': 'Its smallest version is built. If that helped, the rest follows,',
  'smallest+ accepted': 'Its smallest version helped, but not enough, and gets a follow-up. If that helps, the rest follows,',
  'smallest+ built': 'The follow-up of its smallest version is built. If that helped, the rest follows,',
  'rest accepted': 'Its smallest version helped. The rest is built next,',
  'rest+ accepted': 'The rest of it helped, but not enough, and gets a follow-up,',
};
const MOST_LEARNED = 3;
// Why the lead is paused, in letters, however full the day is: the board's own reasons end with what to do.
const LONGEST_REASON = 600;
// So many lines of each part stay, whatever else there is. What needs a person and what went wrong stay whole: both are a few lines at most.
const KEEP = { needs: Infinity, changed: 3, results: 2, wrong: Infinity, learned: 1, next: 2, untested: 1, numbers: Infinity };

const handoffOf = (task) => JSON.parse(task.handoff ?? 'null') ?? {};
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
// Without the signs of Markdown, but with those that belong to the words: a_name, C# and 2 * 3 stay.
const flat = (words) =>
  String(words ?? '')
    .replace(/^(> ?|#{1,6} )+/gm, '')
    .replace(/`+/g, '')
    .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, '$2')
    .replace(/(?<![\w*])([*_])(?=\S)(.+?)(?<=\S)\1(?![\w*])/g, '$2')
    .replace(/\s+/g, ' ')
    .trim();
// Languages that put no spaces between words, and say as much in a third of the letters.
const DENSE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const clip = (words, max) => {
  const all = flat(words);
  let size = 0;
  let end = 0;
  for (const letter of all) {
    size += DENSE.test(letter) ? 3 : 1;
    // Not in the middle of a word, unless that is a very long one.
    if (size > max) return `${all.slice(0, end).replace(/\s+\S{0,30}$/, '')}…`;
    end += letter.length;
  }
  return all;
};
// A point that ends no sentence: that of a short form, or one before a small letter.
const SHORT = /(?:^|[\s(])(?:e\. ?g|i\. ?e|z\. ?B|d\. ?h|vs|cf|ca|approx|incl|Mr|Mrs|Ms|Dr)\.$/i;
// The first sentence, if it isn't too long.
const first = (words, max) => {
  const all = flat(words);
  for (const { 0: sign, index } of all.matchAll(/[.!?](?=\s|$)|[。！？]/gu)) {
    const sentence = all.slice(0, index + 1);
    if (sign !== '.' || !(SHORT.test(sentence) || /^\s+\p{Ll}/u.test(all.slice(index + 1)))) return clip(sentence, max);
  }
  return clip(all, max);
};
const names = (list) => (list.length > 4 ? `${list.slice(0, 3).join(', ')} and ${list.length - 3} more` : list.join(', ').replace(/, ([^,]*)$/, ' and $1'));
const lower = (words) => `${words[0].toLowerCase()}${words.slice(1)}`;
const stop = (words) => (/[.!?…。！？]$/.test(words) ? words : `${words}.`);
const segments = new Intl.Segmenter('en', { granularity: 'word' });
// What there is to read: a very long word takes longer than a short one, and not every language has spaces.
const wordsIn = (words) =>
  words
    .split(/\s+/)
    .filter(Boolean)
    .reduce((n, w) => n + Math.max(1, Math.ceil(w.length / 25), DENSE.test(w) ? [...segments.segment(w)].filter((s) => s.isWordLike).length : 0), 0);
export const wordsToRead = (u) => wordsIn([u.headline, ...u.sections.flatMap((s) => [s.title, ...s.items.map((i) => i.text), s.more ? `And ${s.more} more` : '']), usedText(u.used)].join(' '));

// ------------------------------------------------------------------ days

const readDay = (value, what) => {
  const day = String(value ?? '');
  if (!DAY.test(day) || Number.isNaN(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day) throw new ApiError(400, `${what} must be a day, such as 2026-12-24`);
  return day;
};

export class Updates {
  constructor(kanban) {
    this.kanban = kanban;
    this.log = () => {}; // Set by the server.
  }

  q(sql) {
    return this.kanban.q(sql);
  }

  // Whose days a project's are (time_zone in the loop's settings).
  zoneOf(projectId) {
    return this.q("SELECT json_extract(config, '$.time_zone') AS zone FROM project_loops WHERE project_id = ?").get(projectId)?.zone ?? '';
  }

  today(projectId, at = Date.now()) {
    return dayOf(at, this.zoneOf(projectId));
  }

  // From midnight to midnight. But a day that is kept ended when it did, and the next one starts there: otherwise work would be missing from
  // both, or be in both, once a project gets another time zone.
  span(projectId, day, last = day) {
    const zone = this.zoneOf(projectId);
    const ended = (d) => this.q("SELECT json_extract(data, '$.until') AS until FROM lead_days WHERE project_id = ? AND day = ?").get(projectId, d)?.until;
    const from = ended(new Date(Date.parse(day) - 24 * 3_600_000).toISOString().slice(0, 10)) ?? startOf(day, 0, zone);
    const until = ended(last) ?? startOf(last, 1, zone);
    return { from, until: until > from ? until : from };
  }

  // The days to compare with: the last one before on which the lead ran, or for a stretch the same number of days before it. {day, last, says}, or null.
  before(projectId, day, last) {
    const ago = (n) => new Date(Date.parse(day) - n * 24 * 3_600_000).toISOString().slice(0, 10);
    const { day: ran } = this.q('SELECT MAX(day) AS day FROM lead_days WHERE project_id = ? AND day < ?').get(projectId, day);
    if (day === last) return ran && { day: ran, last: ran, says: ran === ago(1) ? 'The day before' : `On ${ran}` };
    const days = Math.round((Date.parse(last) - Date.parse(day)) / (24 * 3_600_000)) + 1;
    return ran >= ago(days) ? { day: ago(days), last: ago(1), says: `The ${days} days before` } : null;
  }

  // The lead ran on this day: an agent asked it for work.
  ran(projectId, at = Date.now()) {
    this.q('INSERT OR IGNORE INTO lead_days (project_id, day) VALUES (?, ?)').run(projectId, this.today(projectId, at));
  }

  // Closes the days that are over: of every project each minute and at the start of the board, and of one (`only`) before it is asked about.
  // A day on which no agent could work counts too, since then somebody has to hear of it. One on which nobody started an agent doesn't.
  tick(at = Date.now(), only = null) {
    const stuck = this.q("SELECT r.project_id FROM lead_rests r JOIN project_loops l ON l.project_id = r.project_id WHERE r.why = 'usage' AND r.ended_at IS NULL AND r.until > ? AND l.status = 'running' AND json_extract(l.config, '$.mode') = 'lead' AND (? IS NULL OR r.project_id = ?)").all(new Date(at).toISOString(), only, only);
    for (const { project_id: id } of stuck) this.ran(id, at);
    const open = this.q('SELECT project_id, day FROM lead_days WHERE data IS NULL AND (? IS NULL OR project_id = ?) ORDER BY day').all(only, only);
    for (const { project_id: id, day } of open) {
      if (day >= this.today(id, at)) continue;
      const project = this.q('SELECT * FROM projects WHERE id = ?').get(id);
      const span = this.span(id, day);
      const data = { ...this.build(project, { ...span, day, last: day }), until: span.until };
      this.q('UPDATE lead_days SET data = ?, made_at = ? WHERE project_id = ? AND day = ?').run(JSON.stringify(data), now(), id, day);
      this.kanban.emit('lead.updated', project.key, null, { actor: 'system' });
    }
  }

  // Whether an update went out that named this big bet. Only then is more of it built than its smallest version, so that nobody is surprised.
  announced(bet) {
    const { key } = this.q('SELECT key FROM projects WHERE id = ?').get(bet.project_id);
    const named = this.q("SELECT d.day, d.made_at FROM lead_days d, json_each(d.data, '$.announced') a WHERE d.project_id = ? AND a.value = ?").all(bet.project_id, `${key}/${betRef(bet.number)}`);
    // Where it goes out by email, once everybody has it who had the emails turned on by then. If that fails, a day later all the same.
    const to = this.kanban.mails.receivers(bet.project_id);
    if (named.some((d) => to.every((m) => d.day < m.since || m.sent?.day >= d.day) || Date.now() - Date.parse(d.made_at) > MAIL_WAIT_MS)) return true;
    // Updates that couldn't be made name nothing, and nothing waits for good.
    return this.q('SELECT COUNT(*) AS n FROM lead_days WHERE project_id = ? AND made_at > ?').get(bet.project_id, bet.stage_since ?? bet.accepted_at ?? now()).n >= MAX_UNNAMED;
  }

  // When the update of today reaches somebody.
  goesOut(projectId) {
    const at = [...new Set(this.kanban.mails.receivers(projectId).map((m) => m.at))].sort();
    return at.length ? `with the email at ${at.join(' and ')}` : 'after midnight';
  }

  // The days that have an update, the newest first.
  list(projectKey) {
    const project = this.kanban.projectRow(projectKey);
    this.tick(Date.now(), project.id);
    const rows = this.q('SELECT * FROM lead_days WHERE project_id = ? ORDER BY day DESC LIMIT ?').all(project.id, MAX_DAYS);
    return { project: project.key, emails: this.kanban.mails.status(project.id), days: rows.map((r) => ({ day: r.day, headline: this.read(project, r).headline, ...(!r.data && { so_far: true }) })) };
  }

  read(project, row) {
    if (!row.data) return this.build(project, { ...this.span(project.id, row.day), day: row.day, last: row.day });
    const { until, ...update } = JSON.parse(row.data);
    return update;
  }

  // One day's update, or with `from` one for all the days up to it. day: such as 2026-12-24, or "latest".
  get(projectKey, wanted, { from } = {}) {
    const project = this.kanban.projectRow(projectKey);
    this.tick(Date.now(), project.id);
    const last = this.q('SELECT * FROM lead_days WHERE project_id = ? ORDER BY day DESC LIMIT 1').get(project.id);
    if (!last) throw new ApiError(404, `${project.key} has no update yet: there is one for each day on which its lead runs`);
    const day = wanted === 'latest' ? last.day : readDay(wanted, 'day');
    const start = from && readDay(from, 'from');
    if (start && start > day) throw new ApiError(400, 'from is after the day it goes up to');
    if (start && start < day) {
      return { project: project.key, name: project.name, day, from: start, ...this.build(project, { ...this.span(project.id, start, day), day: start, last: day, max: MAX_WORDS_LONG }) };
    }
    const row = this.q('SELECT * FROM lead_days WHERE project_id = ? AND day = ?').get(project.id, day);
    if (!row) throw new ApiError(404, `The lead of ${project.key} didn't run on ${day}`);
    return { project: project.key, name: project.name, day, ...(row.data ? { made_at: row.made_at } : { so_far: true }), ...this.read(project, row) };
  }

  // ------------------------------------------------------------------ what is in it

  // {headline, short, sections: [{id, title, items: [{text, refs, bad?, stop?, big?}], more?}], used, announced}. short: the first sentence
  // without the project's name. announced: the big bets that this update really names, as decided.
  build(project, span) {
    try {
      const update = this.fitted(project, span);
      const zone = this.zoneOf(project.id);
      for (const item of update.sections.flatMap((s) => s.items)) item.text = inZone(item.text, zone);
      const named = update.sections.find((s) => s.id === 'next')?.items.filter((i) => i.named) ?? [];
      return { ...update, announced: named.map((i) => `${project.key}/${i.stop}`) };
    } catch (err) {
      // One record that can't be read keeps neither the other projects nor the days after it from their update.
      this.log(`The daily update of ${project.key} from ${span.from.slice(0, 10)} can't be made: ${err.stack ?? err.message}`);
      const short = "The update of this day couldn't be made";
      return { headline: `${short}, because one of the board's records can't be read. The board's log says which.`, short, sections: [], used: { minutes: 0, tokens: 0, cost_usd: 0 }, announced: [] };
    }
  }

  // Kept to a length: first by leaving out what matters least, and then by saying the rest shorter. A big bet is never left out.
  fitted(project, { max = MAX_WORDS, ...span }) {
    const scales = [1, 0.8, 0.65, 0.5, 0.35, 0.2, 0.12];
    for (const scale of scales) {
      const update = this.collect(project, { ...span, scale });
      const long = () => wordsToRead(update) > max;
      const { sections } = update;
      while (long()) {
        const over = sections.map((s) => ({ s, spare: s.items.length - Math.max(KEEP[s.id], s.items.filter((i) => i.big).length) })).filter((x) => x.spare > 0).sort((a, b) => b.spare - a.spare)[0];
        if (!over) break;
        over.s.items.pop();
        over.s.more = (over.s.more ?? 0) + 1;
      }
      if (!long() || scale === scales.at(-1)) return update;
    }
  }

  collect(project, { from, until, day, last, scale }) {
    const at = { project, from, until, cut: (words, n) => clip(words, Math.round(n * scale)), first: (words, n) => first(words, Math.round(n * scale)) };
    const tasks = this.q("SELECT * FROM tasks WHERE project_id = ? AND type <> 'epic' AND status = 'done' AND completed_at >= ? AND completed_at < ? ORDER BY completed_at, id").all(project.id, from, until);
    const now = this.q('SELECT * FROM bets WHERE project_id = ? ORDER BY number').all(project.id);
    // One that was accepted after that is none of theirs, though a task that was finished by then may have been put into it since.
    const bets = now.filter((b) => !(b.accepted_at >= until)).map((b) => this.asOf(b, until));
    // Of each bet the last one: a bet that helped twice is one that helped.
    const results = bets.flatMap((b) => JSON.parse(b.results).filter((r) => r.at >= from && r.at < until).slice(-1).map((r) => ({ bet: b, ...r }))).sort((a, b) => (a.at < b.at ? -1 : 1));
    const told = new Set(); // results that are said where the change itself is
    const changed = this.changed(at, tasks, bets, results, told);
    const next = this.next(at, now);
    const pace = this.pace(project, { from, until, day, last });
    const exam = this.kanban.exams.between(project.id, from, until);
    const sections = [
      { id: 'needs', title: 'What needs you', items: this.needs(at, now) },
      { id: 'changed', title: 'What changed', items: changed },
      { id: 'results', title: 'Did it help?', items: this.results(at, results.filter((r) => !told.has(r)), bets) },
      { id: 'wrong', title: 'What went wrong', items: this.wrong(at) },
      { id: 'learned', title: 'What it learned', items: this.learned(at) },
      { id: 'next', title: "What's next", items: next },
      { id: 'untested', title: 'Not tested', items: this.untested(at, tasks) },
      { id: 'numbers', title: 'Numbers', items: [...this.paceSaid(pace, scale < 0.5), ...this.examSaid(exam)] },
    ].filter((s) => s.items.length);
    const learned = sections.find((s) => s.id === 'learned');
    if (learned?.items.length > MOST_LEARNED) learned.more = learned.items.splice(MOST_LEARNED).length;
    return { ...this.headline(at, { changes: tasks.filter((t) => !handoffOf(t).no_code), results, reached: bets.filter((b) => this.reachedIn(at, b)) }), sections, used: this.used(at), pace, ...(exam && { exam }) };
  }

  key(project, number) {
    return { label: `${project.key}-${number}`, task: `${project.key}-${number}` };
  }

  // Whether users got a bet in this time that was built before: by a tag, with a round, or because somebody said so.
  reachedIn({ project, from, until }, bet) {
    const hands = JSON.parse(bet.in_hands ?? 'null');
    const seen = hands && (hands.seen ?? hands.at);
    return !this.kanban.results.atOnce(project.id) && seen >= from && seen < until ? hands : null;
  }

  headline({ project, from, until }, { changes, results, reached }) {
    const day = Date.parse(until) - Date.parse(from) < 26 * 3_600_000;
    const n = (kind) => results.filter((r) => r.result === kind).length;
    const said = [n('helped') && `${plural(n('helped'), 'bet')} helped`, n('not_enough') && `${plural(n('not_enough'), 'bet')} helped too little`, n('no_help') && `${plural(n('no_help'), 'bet')} didn't help`, n('cant_tell') && `for ${plural(n('cant_tell'), 'bet')} nobody can tell`].filter(Boolean);
    const outcome = said.length ? ` Of what was built, ${said.join(', ')}.` : '';
    const has = this.kanban.results.atOnce(project.id) ? `, and your users have ${changes.length === 1 ? 'it' : 'them'}` : '';
    const got = reached.length ? ` Your users got ${plural(reached.length, 'bet')} that ${reached.length === 1 ? 'was' : 'were'} built.` : '';
    // where: " in Water log", or nothing where the name stands beside it.
    const say = (where) =>
      changes.length ? `${plural(changes.length, 'change')}${where} ${changes.length === 1 ? 'is' : 'are'} finished${has}.${got}`
      : reached.length ? `Your users got ${plural(reached.length, 'change')}${where} that ${reached.length === 1 ? 'was' : 'were'} built before.`
      : `Nothing changed${where} ${day ? 'on this day' : 'in this time'}.`;
    return { headline: `${say(` in ${project.name.length > 80 ? `${project.name.slice(0, 80).trim()}…` : project.name}`)}${outcome}`, short: say('').replace(/\..*$/, '') };
  }

  // A bet as it was when the days that are told were over. The lead goes on: an email about yesterday goes out in the morning, a page can be about
  // last week, and even the update of one day is made a little after midnight. What comes next and what needs a person are told as they are now.
  asOf(bet, until) {
    if (!bet.accepted_at) return bet;
    const results = JSON.parse(bet.results);
    const later = results.findIndex((r) => r.at >= until);
    const past = later < 0 ? null : results[later];
    const then = past ? { ...bet, stage: past.stage, stage_since: results[later - 1]?.at ?? null, built_at: past.built_at ?? past.had_it ?? past.at, in_hands: past.in_hands ? JSON.stringify(past.in_hands) : null, results: JSON.stringify(results.slice(0, later)) } : bet;
    const hands = JSON.parse(then.in_hands ?? 'null');
    const had = hands && (hands.seen ?? hands.at) < until ? then.in_hands : null;
    const open = past || JSON.parse(bet.ended ?? '{}').at >= until || ['accepted', 'built'].includes(bet.state);
    return { ...then, in_hands: had, ...(open && { state: then.built_at && then.built_at < until ? 'built' : 'accepted', ended: null }) };
  }

  // The part of a bet that is at hand. It: how a sentence about it begins, or null where that is the whole bet. of(title): its name.
  partOf(bet) {
    const { stage } = this.kanban.results.about(bet);
    const follows = bet.stage === 'follow_up';
    const [It, name] = follows ? [stage ? `The follow-up of ${lower(PARTS[stage])}` : 'Its follow-up', 'the follow-up of '] : [PARTS[stage] ?? null, { smallest: 'the smallest version of ', rest: 'the rest of ' }[stage] ?? ''];
    return { stage, follows, It, of: (title) => `${name}${title}` };
  }

  // Finished work: once for each bet, with what came of it if that is known by now, and each other task by itself.
  changed(at, tasks, bets, results, told) {
    const { project, until, cut } = at;
    const atOnce = this.kanban.results.atOnce(project.id);
    const items = [];
    for (const bet of bets) {
      const mine = tasks.filter((t) => t.epic_id && t.epic_id === bet.epic_id);
      const reached = this.reachedIn(at, bet);
      if (!mine.length && !reached) continue;
      // Only what is done, and not of how many: what wasn't finished leaves a bet that goes on or ends, and nothing says when.
      const done = this.q("SELECT COUNT(*) AS n FROM tasks WHERE epic_id = ? AND status = 'done' AND completed_at >= ? AND completed_at < ?").get(bet.epic_id, bet.stage_since ?? '', until).n;
      const { It, follows } = this.partOf(bet);
      // One that was stopped after it was built is as much in the product as any other. That it was stopped has a line of its own.
      const state = bet.state === 'stopped' && bet.built_at ? 'built' : bet.state;
      const some = ['accepted', 'stopped'].includes(state);
      const built = some ? ` ${It ? `${It}: ` : ''}${plural(done, 'task')} done${state === 'stopped' ? '. Then it was stopped.' : ' so far.'}` : state === 'built' && It ? ` ${It} is built.` : '';
      const hands = reached ? ` Users have ${It && !built ? lower(It) : 'it'} now${reached.tag ? ` (${reached.tag})` : ''}.` : !atOnce && state === 'built' && !bet.in_hands ? " Users don't have it yet." : '';
      const result = results.findLast((r) => r.bet.id === bet.id);
      if (result) {
        told.add(result);
        const line = this.resultOf(at, result, mine);
        const next = !done ? '' : state === 'built' ? ` Since then ${lower(It)} was built.${hands}` : some ? ` Since then ${plural(done, 'task')} of ${follows ? 'its follow-up' : 'the rest'} ${done === 1 ? 'is' : 'are'} done.` : '';
        items.unshift({ ...line, text: `${line.text}${next}` });
        continue;
      }
      items.push({ text: `${stop(cut(bet.title, 110))}${built}${hands}`, refs: [{ label: betRef(bet.number), bet: betRef(bet.number) }, ...mine.slice(0, 3).map((t) => this.key(project, t.number))] });
    }
    for (const t of tasks.filter((t) => !bets.some((b) => t.epic_id && t.epic_id === b.epic_id))) {
      const handoff = handoffOf(t);
      const undone = bets.find((b) => b.undo_id === t.id);
      const rest = undone && this.partOf(undone).stage === 'rest';
      items.push({ text: `${undone ? `Taken back: ${rest ? 'the rest of ' : ''}` : ''}${stop(cut((undone ?? t).title, 110))}${rest ? ' Its smallest version stays.' : ''}${handoff.no_code ? ' It changed no code.' : ''}`, refs: [this.key(project, t.number)] });
    }
    return items;
  }

  resultOf({ project, until, cut, first: opening }, { bet, ...r }, tasks = []) {
    const numbers = r.after && r.way !== 'trial' ? `Before: ${stop(cut(r.before.is, 80))} After: ${stop(cut(r.after.is, 80))}` : stop(opening(r.why, 160));
    const undo = r.result === 'no_help' && bet.undo_id && this.q("SELECT number, CASE WHEN completed_at >= ? THEN 'todo' ELSE status END AS status, shelved FROM tasks WHERE id = ?").get(until, bet.undo_id);
    // A follow-up belongs to the part that it follows.
    const before = JSON.parse(bet.results).filter((x) => x.at <= r.at && x.stage !== 'follow_up').at(-1);
    const stage = r.stage === 'follow_up' ? before?.stage : r.stage;
    const [it, that, stays] = stage === 'rest' ? ['that part', 'That part', ', and its smallest version stays'] : ['it', 'It', ''];
    const back = undo && (undo.status === 'done' ? `${that} was taken back${stays}.` : undo.shelved ? `Taking ${it} back didn't work, so it is still in.` : undo.status === 'backlog' ? `Taking ${it} back waits in the backlog, so it is still in.` : `${that} is being taken back${stays}.`);
    return {
      text: `${stop(cut(bet.title, 110))} ${SAYS[r.result](PARTS[stage] ?? 'It')}. ${numbers}${back ? ` ${back}` : ''}`,
      refs: [{ label: betRef(bet.number), bet: betRef(bet.number) }, ...tasks.slice(0, 3).map((t) => this.key(project, t.number)), ...(undo ? [this.key(project, undo.number)] : [])],
      ...(r.result !== 'helped' && { bad: true }),
    };
  }

  // What came of changes from an earlier day, and what was stopped.
  results(at, results, bets) {
    const { from, until, cut } = at;
    const said = results.map((r) => this.resultOf(at, r));
    // Stopped before there was a result, or never built. What was only an idea when it was dropped is no news. With its smallest version the
    // whole of a big bet is stopped, and later only what was still to come.
    const over = bets.map((b) => ({ b, ended: JSON.parse(b.ended ?? '{}') })).filter(({ b, ended }) => (b.state === 'stopped' || ended.never_built) && ended.at >= from && ended.at < until);
    const what = (b) => { const part = this.partOf(b); return part.stage === 'smallest' && b.state === 'stopped' ? b.title : part.of(b.title); };
    const noRest = (b) => (b.state !== 'stopped' && this.partOf(b).stage === 'smallest' ? " So its rest doesn't follow." : '');
    const stays = (b) => (this.kanban.results.landed(b).length ? ' What was built before stays.' : '');
    return [...said, ...over.map(({ b, ended }) => ({ text: `${b.state === 'stopped' ? 'Stopped' : 'Never built'}: ${stop(cut(what(b), 90))} ${stop(cut(ended.never_built ?? ended.why, 120))}${noRest(b)}${stays(b)}`, refs: [{ label: betRef(b.number), bet: betRef(b.number) }], bad: true }))];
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

  // When the lead wasn't meant to run, as [from, to] in ms, because somebody stopped it or it paused itself. A rest goes on in that time, since a
  // budget that is used up still is when it starts again. But it isn't the rest that keeps it still.
  off(projectId, until) {
    const out = [];
    let since = null;
    for (const { status, at } of this.statuses(projectId, until)) {
      if (status !== 'running') since ??= Date.parse(at);
      else if (since !== null) {
        out.push([since, Date.parse(at)]);
        since = null;
      }
    }
    return since === null ? out : [...out, [since, Infinity]];
  }

  // What the loop was from when on, up to a time: [{status, at}].
  statuses(projectId, until) {
    return this.q("SELECT action, detail, created_at AS at FROM activity WHERE project_id = ? AND action IN ('loop_started', 'loop_updated', 'loop_paused', 'loop_completed') AND created_at < ? ORDER BY created_at, id")
      .all(projectId, until)
      .map(({ action, detail, at }) => ({ at, status: { loop_started: 'running', loop_paused: 'paused', loop_completed: 'completed' }[action] ?? JSON.parse(detail).status }));
  }

  // When the lead was meant to run, from one time to another and up to now, as [from, to] in ms. The time before its first start is none of it.
  ranIn(projectId, from, until) {
    const [first, last] = [Date.parse(from), Math.min(Date.parse(until), Date.now())];
    const all = this.statuses(projectId, until).map(({ status, at }) => ({ status, at: Date.parse(at) }));
    return all.flatMap(({ status, at }, i) => {
      const [a, b] = [Math.max(first, at), Math.min(last, all[i + 1]?.at ?? Infinity)];
      return status === 'running' && b > a ? [[a, b]] : [];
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
    const warned = this.q("SELECT agent, note FROM lead_turns WHERE project_id = ? AND ended_at >= ? AND ended_at < ? AND status = 'done' AND note IS NOT NULL ORDER BY id DESC").all(...within);
    if (warned.length) items.push({ text: `${warned[0].agent} reported a problem with its limits: ${stop(cut(warned[0].note, 160))}`, refs: [board] });
    const kept = this.q("SELECT d.said, t.number, t.status, t.title FROM deliveries d LEFT JOIN tasks t ON t.id = d.task_id WHERE d.project_id = ? AND d.state = 'failed' AND d.ended_at >= ? AND d.ended_at < ? ORDER BY d.id DESC").all(...within);
    if (kept.length) items.push({ text: `Finished work didn't reach your users${kept.length > 1 ? ` (${kept.length} tries)` : ''}: ${stop(cut(flat(this.kanban.deliveries.reason(kept[0].said) || 'the command failed'), 200))}${kept[0].number ? ` ${kept[0].status === 'done' ? 'That is fixed.' : 'That gets fixed first.'}` : ''}`, refs: [kept[0].number ? this.key(project, kept[0].number) : board] });
    const web = this.q("SELECT COUNT(*) AS looks, SUM(COALESCE(json_extract(answer, '$.offline'), 0)) AS offline FROM lead_turns WHERE project_id = ? AND ended_at >= ? AND ended_at < ? AND status = 'done' AND kind = 'look' AND json_extract(about, '$.look') IN ('research', 'ways')").get(...within);
    if (web.offline) items.push({ text: `No page opened at ${web.offline < web.looks ? `${web.offline} of its ${web.looks} looks` : web.looks > 1 ? `any of its ${web.looks} looks` : 'its look'} on the web.`, refs: [board] });
    for (const [why, says] of [['budget', 'its budget was used up'], ['usage', 'no agent could work']]) {
      // A rest is over at the time it was for. ended_at can be much later: it is when an agent next asked for work, such as after a night asleep.
      const rests = this.q('SELECT started_at, MIN(COALESCE(ended_at, until), until) AS over_at, note FROM lead_rests WHERE project_id = ? AND why = ? AND started_at < ? AND over_at > ? ORDER BY id').all(project.id, why, until, from);
      const shared = ([a, b], [c, d]) => Math.max(0, Math.min(b, d) - Math.max(a, c));
      const day = [Date.parse(from), Math.min(Date.parse(until), Date.now())];
      const off = this.off(project.id, until);
      const ms = rests.reduce((sum, r) => {
        const rest = [Math.max(day[0], Date.parse(r.started_at)), Math.min(day[1], Date.parse(r.over_at))];
        return sum + shared(rest, rest) - off.reduce((n, o) => n + shared(rest, o), 0);
      }, 0);
      if (ms >= 60_000) items.push({ text: `It stood still for ${duration(ms)}, because ${says}. ${stop(cut(rests.at(-1).note, 140))}`, refs: [board] });
    }
    return items;
  }

  // What comes now. Big bets are first, since they are said here before more of them is built.
  next({ project, cut, first: opening }, bets) {
    const items = [];
    const about = (b) => this.kanban.bets.nowOf(b, JSON.parse(b.authors), this.kanban.bets.tasksOf(b));
    const open = bets.filter((b) => ['proposed', 'accepted'].includes(b.state) || (b.state === 'built' && this.partOf(b).stage === 'smallest'));
    for (const b of open.sort((a, z) => z.big - a.big)) {
      const terms = JSON.parse(b.terms);
      const ref = betRef(b.number);
      // Only what is decided counts as named: until then the challenge can still make something else of it.
      const named = b.big && b.state !== 'proposed';
      const { stage, follows } = this.partOf(b);
      const goesOn = b.stage === 'rest' && !this.kanban.bets.unannounced(b);
      const state = !named || goesOn ? stop(cut(about(b), 120)) : `${BIG[`${stage}${follows ? '+' : ''} ${b.state}`]} unless you stop it.`;
      items.push({ text: `${b.big ? 'Something big: ' : ''}${stop(cut(b.title, 110))} For: ${stop(opening(terms.helps, 120))} ${state}`, refs: [{ label: ref, bet: ref }], stop: ref, ...(b.big && { big: true }), ...(named && { named: true }) });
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
    // One that is broken for a reason that nobody foresaw has only what it said to go by.
    // What to do is never cut, since half of it is of no use. Agents of one CLI mostly need the same thing done, once.
    const out = Map.groupBy(this.kanban.rests.outOfUsage(loop).filter((o) => o.fix || ['broken', 'refused'].includes(o.why)), (o) => JSON.stringify(o.why === 'refused' ? [o.why, o.reason, o.fix] : o.fix ? [o.why === 'signed_out', o.fix] : [o.reason]));
    const items = [...out.values()].map((all) => {
      const [{ why, fix, reason }] = all;
      // Somebody wanted it in the team, and what to do makes no sense without what is wrong.
      if (why === 'refused') return { text: `${names(all.map((o) => o.agent))} ${all.length > 1 ? "aren't" : "isn't"} started: ${stop(cut(reason || 'nobody said why', 260))}${fix ? ` To put that right: ${stop(flat(fix))}` : ''}`, refs: [lead] };
      const who = `${names(all.map((o) => o.agent))} can't work now`;
      const [they, only] = all.length > 1 ? ['they are', 'only try'] : ['it is', 'only tries'];
      return { text: fix ? `${who}${why === 'signed_out' ? `, because ${they} signed out` : ''}. To put that right: ${stop(flat(fix))}` : `${who}, and ${only} again now and then: ${stop(cut(reason || 'nobody said why', 260))}`, refs: [lead] };
    });
    if (loop.status === 'paused' && loop.stop_reason) items.unshift({ text: `The lead is paused: ${stop(clip(loop.stop_reason, LONGEST_REASON))}`, refs: [lead] });
    const held = this.kanban.jobs.sayHeld(project.id, (problem) => cut(problem, 160)).trim();
    if (held) items.push({ text: stop(flat(held)), refs: this.kanban.jobs.heldMerges(project.id).slice(0, 3).map((m) => this.key(project, m.number)) });
    const way = this.kanban.deliveries.view(project.id);
    if (way?.state === 'later') items.push({ text: `Finished work can't reach your users now: ${stop(cut(flat(way.reason || 'nobody said why'), 260))} It is tried again by itself.`, refs: [lead] });
    // Where that happens by itself, nobody has to say so.
    if (this.kanban.results.inHandsWhen(project.id) === 'delivered' && !this.kanban.deliveries.allowed(project)) {
      const mine = bets.filter((b) => b.state === 'built' && !b.in_hands);
      if (mine.length) items.push({ text: `Built, and waiting for you to say that users have it: ${stop(cut(mine.map((b) => this.partOf(b).of(b.title)).join('; '), 160))}`, refs: mine.slice(0, 3).map((b) => ({ label: betRef(b.number), bet: betRef(b.number) })) });
    }
    const proposed = this.q('SELECT COUNT(*) AS n FROM briefs WHERE project_id = ? AND proposed IS NOT NULL').get(project.id).n;
    if (proposed) items.push({ text: `An agent suggests other words for ${plural(proposed, 'part')} of the brief that you wrote. Until you choose, yours count.`, refs: [lead] });
    return items;
  }

  untested({ project, cut }, tasks) {
    return tasks
      .map((t) => ({ t, untested: handoffOf(t).untested }))
      .filter((x) => x.untested)
      .map(({ t, untested }) => ({ text: stop(cut(untested, 150)), refs: [this.key(project, t.number)] }));
  }

  // How much of the finished work repaired the lead's own recent changes, and how fast tasks get finished (Scores.pace), with the same of the
  // days before in `before`. A time in which nothing was finished and the lead hardly ran is nothing to compare with.
  pace(project, { from, until, day, last }) {
    const counted = this.kanban.scores.pace(project.id, from, until);
    const now = { ...counted, repaired: counted.repaired.map((n) => `${project.key}-${n}`) };
    const earlier = day && this.before(project.id, day, last);
    const span = earlier && this.span(project.id, earlier.day, earlier.last);
    const then = span && this.kanban.scores.pace(project.id, span.from, span.until);
    if (!then || (!then.finished && then.per_hour === null)) return now;
    const { repaired: _, ...numbers } = then;
    return { ...now, before: { says: earlier.says, from: earlier.day, to: earlier.last, ...numbers } };
  }

  // short: for a day with too much else to say.
  paceSaid(pace, short) {
    const { finished, unknown, hours, per_hour: rate, repaired, before } = pace;
    if (!finished && rate === null) return [];
    const share = (p) => (p.repairs ? `${p.repairs} of ${p.finished} (${Math.round(p.share * 100)}%)` : `${short || p === before ? 0 : 'None'} of ${p.finished}`);
    const main = !finished ? `No task was finished in ${plural(hours, 'hour')}.` : short ? `Own changes repaired: ${share(pace)}.` : `${share(pace)} finished ${finished === 1 ? 'task' : 'tasks'} repaired the lead's own changes of the 7 days before.`;
    const gap = !unknown ? '' : short ? ` Causes missing: ${unknown}.` : ` ${plural(unknown, "bug doesn't", "bugs don't")} say where ${unknown === 1 ? 'it' : 'they'} came from.`;
    const speed = finished && rate !== null ? ` ${short ? 'Per hour' : 'Tasks finished per hour'}: ${rate}.` : '';
    const then = before ? ` ${before.says}: ${[before.finished ? share(before) : 'no task finished', before.finished && before.per_hour !== null && `${before.per_hour} per hour`].filter(Boolean).join(', ')}.` : '';
    return [{ text: `${main}${gap}${speed}${then}`, refs: repaired.length ? repaired.slice(0, 3).map((task) => ({ label: task, task })) : [{ label: 'Lead view', view: 'lead' }] }];
  }

  // The exam's scores with those of the last version, how far its runs lay apart, and what it cost. Nothing where none came in.
  examSaid(exam) {
    if (!exam) return [];
    const one = (n) => Math.round(n * 10) / 10;
    const withSpread = ({ mean, spread }) => `${one(mean)} (spread ${one(spread)})`;
    const said = (e) => `${withSpread(e.found)} of ${one(e.found.mean + e.missed.mean)} faults found, ${withSpread(e.false_alarms)} false alarms`;
    const { against, cost } = exam;
    const last = against ? `The last version, ${against.commit.slice(0, 10)}: ${said(against)}.` : 'No earlier version was scored on the same cases.';
    const uncounted = cost.uncounted ? ` Not in it: the tokens of ${plural(cost.uncounted, 'version')}, which nobody counted.` : '';
    return [{ text: `Exam of version ${exam.commit.slice(0, 10)}, ${exam.runs} runs: ${said(exam)}. ${last} The exam cost ${usedText(cost) || 'nothing that anybody measured'}.${uncounted}`, refs: [{ label: 'Lead view', view: 'lead' }] }];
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
