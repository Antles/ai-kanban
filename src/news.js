// What others changed on a task while its holder works on it (KB-159). An agent reads its task once, at the start, and nobody can speak to it
// after that. So the board keeps what the holder has read, and its own next call on the task says what is different now: once, and in a few words.
import { baseName } from './tokens.js';
import { ApiError, same } from './validate.js';

const FIELDS = ['criteria', 'description', 'scope'];
const SHORT = 400; // Characters. Text up to here is repeated in full, and of a longer one only the beginning.
const MOST_COMMENTS = 5;

const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const plainCriteria = (list) => list.map((c) => ({ text: c.text, done: c.done, owner: c.owner ?? 'agent' }));
const times = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const clip = (s, max) => (s.length > max ? `${s.slice(0, max).trimEnd()}…` : s);
const quoted = (s, start = SHORT) => (s.length > SHORT ? `"${clip(s, start)}" (${s.length.toLocaleString('en-US')} characters in all; get_task has the rest)` : `"${s}"`);

// Criteria are ticked by their index, so what is said about them names it. ticks: only told, since a tick changes nothing about the work, and
// the Director's is often what the holder waits for before it closes the task.
function criteriaNews(was, is) {
  const ticks = [];
  const before = new Map(was.map((c) => [c.text, c]));
  const left = new Set(is.map((c) => c.text));
  const reworded = new Set();
  const out = [];
  is.forEach((c, i) => {
    const old = before.get(c.text);
    if (old) {
      if (old.done !== c.done) ticks.push(`criteria[${i}] was ${c.done ? 'ticked' : 'unticked'}: "${c.text}"`);
      if (old.owner !== c.owner) out.push(`criteria[${i}] is now for ${c.owner === 'human' ? 'the Director' : 'you'} to verify: "${c.text}"`);
      return;
    }
    const instead = was[i] && !left.has(was[i].text) ? was[i].text : null;
    if (instead) reworded.add(instead);
    out.push(instead ? `criteria[${i}] now reads: "${c.text}" (before: "${clip(instead, 120)}")` : `criteria[${i}] is new: "${c.text}"`);
  });
  for (const c of was) if (!left.has(c.text) && !reworded.has(c.text)) out.push(`A criterion was taken out: "${c.text}"`);
  if (was.some((c, i) => left.has(c.text) && is[i]?.text !== c.text)) out.push('Criteria moved, so their indexes are different now: tick them by their exact text, or look the indexes up with get_task.');
  return { out, ticks };
}

function descriptionNews(was, is) {
  if (!is) return ['The description was taken out.'];
  const lines = (s) => s.split('\n').filter((l) => l.trim());
  const [old, now] = [lines(was), lines(is)];
  const added = now.filter((l) => !old.includes(l));
  const gone = old.filter((l) => !now.includes(l)).length;
  const without = gone ? `${times(gone, 'line')} of the old one ${gone === 1 ? 'is' : 'are'} gone` : '';
  if (!added.length) return [`The description was edited: ${without || 'only the order of its lines or the space between them is different'}. Read it with get_task.`];
  return [`The description was edited. New in it: ${quoted(added.join('\n'))}${without && `. ${without}`}`];
}

const scopeNews = (is) => [is.length ? `The scope is now: ${quoted(is.join(', '))}` : 'The scope was taken out: the task no longer says which files it may change.'];

export class TaskNews {
  constructor(kanban) {
    this.kanban = kanban;
    this.q = (sql) => kanban.q(sql);
  }

  // Whether this agent is working on the task. Reviewers and the Director aren't told anything here.
  holds(row, agent, role = 'agent') {
    return role !== 'director' && row.status === 'in_progress' && Boolean(row.assignee) && same(row.assignee, agent);
  }

  state(row) {
    return {
      criteria: plainCriteria(JSON.parse(row.criteria)),
      description: row.description,
      scope: JSON.parse(row.scope),
      comment: this.q('SELECT COALESCE(MAX(id), 0) AS id FROM comments WHERE task_id = ?').get(row.id).id,
    };
  }

  // What the holder has read, or null when nobody wrote that down: it was given the task before the board kept this, or without a briefing.
  seen(row) {
    const kept = this.q('SELECT agent, seen FROM holder_reads WHERE task_id = ?').get(row.id);
    return kept && same(kept.agent, row.assignee) ? JSON.parse(kept.seen) : null;
  }

  keep(taskId, agent, seen) {
    this.q('INSERT INTO holder_reads (task_id, agent, seen) VALUES (?, ?, ?) ON CONFLICT (task_id) DO UPDATE SET agent = excluded.agent, seen = excluded.seen').run(taskId, agent, JSON.stringify(seen));
  }

  // The holder was handed the whole task: exactly this, and not what it has become since.
  read(task, agent) {
    if (!this.holds(task, agent)) return;
    const { id, criteria, description, scope, comments } = task;
    this.keep(id, task.assignee, { criteria: plainCriteria(criteria), description, scope, comment: comments.at(-1)?.id ?? 0 });
  }

  // Who changed a field last, apart from the holder.
  changedBy(row, field) {
    const edits = this.q("SELECT actor, action, detail FROM activity WHERE task_id = ? AND action IN ('updated', 'criteria_checked') ORDER BY id DESC LIMIT 50").all(row.id);
    const touched = (e) => (e.action === 'updated' ? field in (JSON.parse(e.detail).changes ?? {}) : field === 'criteria');
    const last = edits.find((e) => !same(e.actor, row.assignee) && touched(e));
    return last ? ` [by ${last.actor}]` : '';
  }

  // Whether the holder said it itself. On a team board that includes what was sent under its token's name, without the subagent's own
  // (token/name). On a personal board no name says whose subagent an agent is, so there only its own counts.
  itsOwn(author, holder) {
    return same(author, holder) || (this.kanban.teams.mode() === 'team' && same(author, baseName(holder)));
  }

  commentNews(row, after) {
    const fresh = this.q('SELECT author, body, outside FROM comments WHERE task_id = ? AND id > ? ORDER BY id').all(row.id, after).filter((c) => !this.itsOwn(c.author, row.assignee));
    const left = fresh.length - MOST_COMMENTS;
    return [
      ...(left > 0 ? [`${times(left, 'more new comment')}, from before the ones below: read ${left === 1 ? 'it' : 'them'} with get_task.`] : []),
      ...fresh.slice(-MOST_COMMENTS).map((c) => {
        // What people wrote on a git host is only shown where it is marked as theirs.
        if (c.outside) return `New comment by ${c.author}, which quotes people on ${JSON.parse(c.outside).host}: read it with get_task.`;
        return `New comment by ${c.author}: ${quoted(c.body, 200)}`;
      }),
    ];
  }

  list(row, seen, is) {
    const by = (field, news) => news.map((line) => line + this.changedBy(row, field));
    const criteria = criteriaNews(seen.criteria, is.criteria);
    const news = [
      ...by('criteria', criteria.out),
      ...(seen.description === is.description ? [] : by('description', descriptionNews(seen.description, is.description))),
      ...(equal(seen.scope, is.scope) ? [] : by('scope', scopeNews(is.scope))),
      ...this.commentNews(row, seen.comment),
    ];
    return { news, ticks: by('criteria', criteria.ticks) };
  }

  // {seen, is, news, ticks} for the holder, or null for anybody else.
  look(row, agent, role) {
    if (!this.holds(row, agent, role)) return null;
    const is = this.state(row);
    const seen = this.seen(row);
    return { seen, is, ...(seen ? this.list(row, seen, is) : { news: [], ticks: [] }) };
  }

  // What the holder hasn't been told yet. After this it has been, so the caller has to pass it on.
  take(row, agent, role) {
    const at = this.look(row, agent, role);
    if (at && !equal(at.seen, at.is)) this.keep(row.id, row.assignee, at.is);
    return at ? [...at.news, ...at.ticks] : [];
  }

  // The holder's own edit is no news to it. Whoever saves one tells the holder first what others changed (take): afterwards, what the
  // holder wrote over can't be shown any more, and would come back to it as somebody else's words.
  own(before, after, agent, role) {
    if (!this.holds(before, agent, role) || !this.holds(after, agent, role)) return;
    const [was, is] = [this.state(before), this.state(after)];
    const seen = this.seen(before) ?? was;
    for (const f of FIELDS) if (equal(seen[f], was[f])) seen[f] = is[f];
    this.keep(before.id, before.assignee, seen);
  }

  // Refuses with the news, if there is any. The same call goes through the next time.
  assertTold(row, agent, role, message) {
    const at = this.look(row, agent, role);
    if (at?.news.length) this.refuse(row, at, message);
  }

  // Ticks are by index or by the exact text. Whoever sends the text a criterion has now has read it. refs: what was sent, as text.
  assertRead(row, refs, agent, role, key) {
    const at = this.look(row, agent, role);
    if (!at?.news.length) return;
    const { seen, is } = at;
    const has = (list, text) => list.some((c) => c.text === text);
    const changed = refs.some((r) => (/^\d+$/.test(r) ? is.criteria[Number(r)]?.text !== seen.criteria[Number(r)]?.text : !has(is.criteria, r) && has(seen.criteria, r)));
    if (changed) this.refuse(row, at, `Nothing was ticked: ${key}'s criteria changed since you read them, also what you sent here. Check your work against changed_by_others, then tick again.`);
  }

  // What a refusal did is rolled back, so that the agent was told is written down after that (Kanban.tx).
  refuse(row, { is, news, ticks }, message) {
    const err = new ApiError(409, message, { changed_by_others: [...news, ...ticks] });
    err.afterRollback = () => {
      this.keep(row.id, row.assignee, is);
      this.kanban.emit('task.updated', row.project_key, `${row.project_key}-${row.number}`);
    };
    throw err;
  }

  // The holder, when there is something that it wasn't told yet. For whoever looks at the task.
  unreadBy(row) {
    return this.look(row, row.assignee)?.news.length ? row.assignee : null;
  }
}
