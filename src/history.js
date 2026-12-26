// Findings from the board's own records, by fixed rules and without a model (KB-100, docs/design/lead.md section 5). Each rule counts one
// kind of trouble. What it counts becomes one finding, with a sighting for every event. One bad day isn't a pattern, so each rule has a
// minimum and wants it on two days. Reading the same history again adds nothing.
import { isConflictBounce } from './accepted.js';
import { OUTSIDE, line } from './findings.js';
import { isPageFile } from './page-files.js';
import { visible } from './pull-request.js';
import { now } from './validate.js';

const DAYS = 30;
const HOUR = 3_600_000;
// A lead looks this often by itself.
const EVERY_MS = 6 * HOUR;
const LONG_REVIEW = HOUR;
const LONG_RUNNER = HOUR;
const LONG_ANSWER = 8 * HOUR;
// What an agent gets as files, to look for what no rule counts: this many days, and at most this much of each kind.
const FILE_DAYS = 90;
const MAX_FILE = 4_000_000;
const MAX_WORDS = 2000;
// Waiting is only trouble if it isn't rare.
const WAIT_SHARE = 0.1;

const per = (rows, of) => {
  const out = new Map();
  for (const r of rows) out.set(of(r), [...(out.get(of(r)) ?? []), r]);
  return out;
};
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const lasted = (ms) => (ms < 2 * HOUR ? plural(Math.round(ms / 60_000), 'minute') : ms < 48 * HOUR ? plural(Math.round(ms / HOUR), 'hour') : plural(Math.round(ms / (24 * HOUR)), 'day'));
const tasksIn = (events) => new Set(events.map((e) => e.task)).size;
const casesIn = (events, perTask) => (perTask ? tasksIn(events) : new Set(events.map((e) => e.id)).size);
// How long a task waited for the answer to a question of its agent, and why it doesn't any more if it was never answered: {ms, over, again}.
// q runs SQL. Nobody waits while the task is done, or put away: somebody chose the backlog for it. It isn't put away when the board
// puts it there by itself, because its agent let go of it and a field is missing.
export function waited(question, q, ts) {
  // Some entries name a status that stayed the same: letting go of a task in the backlog doesn't take it out of there.
  const changes = q(
    `SELECT created_at AS at, json_extract(detail, '$.changes.status[1]') AS went, action = 'released' AND json_extract(detail, '$.chosen') IS NULL AS let_go
     FROM activity WHERE task_id = ? AND went IS NOT NULL AND went <> json_extract(detail, '$.changes.status[0]') ORDER BY id`,
  ).all(question.task_id);
  const until = question.answered_at ?? '9';
  const later = [...changes, ...(question.done_at ? [{ at: question.done_at, went: 'done' }] : [])].filter((c) => c.at > question.asked_at && c.at <= until);
  let from = question.asked_at;
  let [ms, over, again] = [0, null, false];
  const add = (to) => (ms += Math.max(0, Date.parse(to) - Date.parse(from)));
  for (const { at, went, let_go: letGo } of later) {
    const ends = went === 'done' ? 'done' : went === 'backlog' && !letGo ? 'put away' : null;
    if (from && ends) {
      add(at);
      [from, over] = [null, ends];
    } else if (!from && !ends) [from, over, again] = [at, null, true];
  }
  if (from) add(question.answered_at ?? ts);
  return { ms, over, again };
}
const median = (list) => [...list].sort((a, b) => a - b)[Math.floor((list.length - 1) / 2)];

// Each rule: least (how many cases it takes), of (what one case is), and find(h), which gives [{key?, title, claim, events}] for one
// project. An event is {id, at, task or run, quote}, and at is when it happened: what nobody can date is left out. An event is a case, or
// with perTask all those of one task are. key: which of several troubles it is. With ownKey it only means something in its project: the
// check "test" of one project has nothing to do with that of another. over: it makes no finding any more, and still counts for whoever
// measures a bet. about: what several keys have in common for them. What the rules answer is in section 5 of the design.
const RULES = {
  sent_back: {
    least: 3,
    perTask: true,
    of: 'tasks that were sent back twice or more',
    find(h) {
      // Accepted work that only had to be merged again wasn't sent back for anything it did.
      const back = h.events('reviewed', 'verify_failed', 'merge_failed', 'pull_request_changes').filter((e) => (e.action !== 'reviewed' || e.detail.verdict === 'changes_requested') && !isConflictBounce(e.action, e.detail));
      const again = [...per(back, (e) => e.task_key).values()].filter((list) => list.length > 1).flat();
      const events = again.map((e) => {
        // On a git host, people wrote the reason. It stays out: this finding is in the board's own words.
        const why = e.action === 'reviewed' && !e.detail.host ? e.detail.feedback : e.action === 'reviewed' || e.action === 'pull_request_changes' ? '' : (e.detail.message ?? (e.detail.failed?.length ? `${e.detail.failed.join(', ')} failed` : ''));
        return h.event(e, `Sent back by ${e.actor}${e.detail.round ? ` in round ${e.detail.round}` : ''}${why ? `: ${line(why, 240)}` : ''}`, e.task_key);
      });
      const submitted = new Set([...h.events('submitted'), ...back].map((e) => e.task_key)).size;
      return [{ title: 'Tasks are sent back more than once', claim: `${tasksIn(events)} of ${plural(submitted, 'submitted task')} came back twice or more, ${events.length} times in all.`, events }];
    },
  },
  replanned: {
    least: 3,
    perTask: true,
    of: 'tasks that needed a new plan or were given up on',
    find(h) {
      const list = h.events('escalated', 'shelved');
      const shelved = new Set(list.filter((e) => e.action === 'shelved').map((e) => e.task_key)).size;
      const events = list.map((e) => h.event(e, `${e.action === 'shelved' ? 'Shelved' : 'It needed a new plan'}: ${line(e.detail.reason, 240)}`, e.task_key));
      return [{ title: 'Tasks need a new plan, or are given up on', claim: `${plural(tasksIn(events), 'task')} needed a new plan or ${tasksIn(events) === 1 ? 'was' : 'were'} given up on, because agents could not finish them. ${shelved} of them ${shelved === 1 ? 'was' : 'were'} given up on.`, events }];
    },
  },
  bugs: {
    least: 3,
    of: 'bugs that came from finished tasks',
    find(h) {
      const events = h
        // The cause was finished by then, even if it has been opened again since.
        .q(
          `SELECT t.id, t.number, t.title, t.created_at, c.number AS cause FROM tasks t JOIN tasks c ON c.id = t.caused_by_id WHERE t.project_id = ? AND t.type = 'bug' AND t.created_at >= ?
           AND (c.completed_at <= t.created_at OR EXISTS (SELECT 1 FROM activity a WHERE a.task_id = c.id AND a.created_at <= t.created_at AND json_extract(a.detail, '$.changes.status[1]') = 'done')) ORDER BY t.id`,
        )
        .all(h.project.id, h.since)
        .map((t) => ({ id: `task:${t.id}`, at: t.created_at, task: `${h.project.key}-${t.number}`, quote: `Caused by ${h.project.key}-${t.cause}, which was finished: ${line(t.title, 200)}` }));
      const done = h.q("SELECT COUNT(*) AS n FROM tasks WHERE project_id = ? AND status = 'done' AND type <> 'epic' AND completed_at >= ?").get(h.project.id, h.since).n;
      return [{ title: 'Finished work turns out to have bugs', claim: `${plural(events.length, 'bug')} came from work that had been finished, while ${plural(done, 'task')} were finished.`, events }];
    },
  },
  stuck: {
    least: 2,
    of: 'times that a run paused because nothing moved',
    find(h) {
      const list = h.events('loop_paused').filter((e) => /^(Stuck for|Planned \d+ times)/.test(e.detail.reason ?? ''));
      const events = list.map((e) => h.event(e, `Paused: ${line(e.detail.reason, 400)}`));
      return [{ title: 'Runs get stuck and pause', claim: `A run paused ${plural(events.length, 'time')} because nothing moved any more.`, events }];
    },
  },
  check: {
    least: 3,
    perTask: true,
    ownKey: true,
    of: 'tasks on which the same check failed',
    find(h) {
      // failed_first: it failed on a merge that then landed, because it passed when it was run again there.
      const failed = h.events('verify_failed', 'merge_failed', 'merged').flatMap((e) => (e.detail.failed ?? e.detail.failed_first ?? []).map((name) => ({ name, e })));
      return [...per(failed, (f) => f.name)].map(([name, list]) => {
        const events = list.map(({ e }) => h.event(e, `"${line(name, 100)}" failed${e.detail.claimed_passed?.includes(name) ? ', and the agent had said that it passed' : ''}${e.action === 'merged' ? ' when the work was merged, and then passed when it was run again' : e.action === 'merge_failed' && !e.detail.sharing ? ' when the work was merged' : ''}.`, e.task_key));
        return { key: name, title: `The check "${line(name, 100)}" keeps failing`, claim: `It failed ${plural(events.length, 'time')} on ${plural(tasksIn(events), 'task')}.`, events };
      });
    },
  },
  lesson: {
    least: 3,
    perTask: true,
    ownKey: true,
    of: 'tasks on which a lesson came up again, although it was in their briefing',
    // "1", and with other words "1.2": another lesson, which may help or not. Whoever changed the words wants to know about both.
    about: (key) => key.replace(/\.\d+$/, ''),
    find(h) {
      const rows = h
        .q("SELECT l.number, l.text, l.status, l.edition AS latest, s.edition, s.lesson_id, s.task_id, s.at, s.by, t.number AS task FROM lesson_tasks s JOIN lessons l ON l.id = s.lesson_id JOIN tasks t ON t.id = s.task_id WHERE l.project_id = ? AND l.status <> 'candidate' AND s.kind = 'recurred' AND s.at >= ? ORDER BY s.at, s.task_id")
        .all(h.project.id, h.since);
      return [...per(rows, (r) => `${r.number}.${r.edition}`)].map(([key, list]) => {
        const [l] = list;
        const over = l.edition !== l.latest;
        const events = list.map((r) => ({ id: `lesson:${r.lesson_id}:${r.task_id}${r.edition > 1 ? `:${r.edition}` : ''}`, at: r.at, task: `${h.project.key}-${r.task}`, quote: `Lesson L-${r.number} was in the briefing, and ${r.by === 'runner' ? 'the runner found the same again' : `${r.by} raised it again`}.` }));
        return {
          key: l.edition === 1 ? String(l.number) : key,
          over,
          title: `A lesson doesn't help: ${over ? `L-${l.number}, with the words it had before` : line(l.text, 120)}`,
          claim: `Lesson L-${l.number} came up again on ${plural(events.length, 'task')} that had it in the briefing${over ? ', with other words than it has now.' : `: ${line(l.text, 400)}`}${l.status === 'retired' ? '\nIt has been retired since, so no briefing has it any more.' : ''}`,
          events,
        };
      });
    },
  },
  review_wait: {
    least: 5,
    share: WAIT_SHARE,
    of: 'submissions that waited more than an hour for a review',
    find(h) {
      const all = h.submissions();
      // What the runner sent back, or the agent took back or handed in again, has had no review of its own to wait for.
      // Moved to done without a verdict, a person has accepted it all the same.
      const waited = all.filter((x) => (x.end ? x.end.action === 'reviewed' || x.end.went === 'done' : h.waitsForReview(x.e))).map((x) => ({ ...x, ms: Date.parse(x.end?.created_at ?? h.ts) - Date.parse(x.ready) }));
      const long = waited.filter((x) => x.ms > LONG_REVIEW);
      const events = long.map(({ e, end, ms }) => h.event(e, `${e.actor} submitted it, and ${end ? `${end.action === 'reviewed' ? 'the review came' : 'it was done'} ${lasted(ms)} later` : `there was no review yet ${lasted(ms)} later`}.`, e.task_key));
      const pending = long.filter((x) => !x.end).length;
      const none = all.length - waited.length;
      const claim = `${events.length} of ${plural(waited.length, 'submission')} waited more than an hour for a review${long.length ? `, about ${lasted(median(long.map((x) => x.ms)))} in the middle case` : ''}. ${pending} of them had no review yet.${none ? ` ${plural(none, 'more submission')} ended without a review and ${none === 1 ? "isn't" : "aren't"} counted.` : ''}`;
      return [{ title: 'Finished work waits long for a review', claim, events, base: waited.length }];
    },
  },
  runner_wait: {
    least: 5,
    share: WAIT_SHARE,
    of: 'jobs that took the runner more than an hour',
    find(h) {
      // A job that waits until the base branch is repaired doesn't wait for the runner. It does from then on, if that is known.
      const jobs = h
        .q("SELECT j.*, t.number, w.id AS repair, CASE WHEN w.status = 'done' THEN w.completed_at END AS repaired FROM runner_jobs j LEFT JOIN tasks t ON t.id = j.task_id LEFT JOIN tasks w ON w.id = j.waits_for_id WHERE j.project_id = ? AND j.created_at >= ? AND j.status <> 'cancelled' ORDER BY j.id")
        .all(h.project.id, h.since)
        .filter((j) => !j.repair || j.repaired);
      const took = jobs.map((j) => ({ j, ms: Date.parse(j.finished_at ?? h.ts) - Math.max(Date.parse(j.created_at), Date.parse(j.repaired ?? j.created_at)) })).filter(({ ms }) => ms > LONG_RUNNER);
      // The checks of the base branch belong to a run, not to a task.
      const events = took.map(({ j, ms }) => ({ id: `job:${j.id}`, at: j.created_at, ...(j.number ? { task: `${h.project.key}-${j.number}` } : { run: h.runAt(j.created_at) }), quote: `${j.finished_at ? `The runner was done with it ${lasted(ms)} after ${j.repair ? 'the base branch was repaired' : 'it was asked'}` : `${j.repair ? 'The base branch was repaired' : 'The runner was asked'}, and the runner wasn't done ${lasted(ms)} later`} (${j.kind}, job ${j.id}).` }));
      return [{ title: 'Work waits long for the runner', claim: `${events.length} of ${plural(jobs.length, 'job')} for the runner took more than an hour from when it was asked${took.some(({ j }) => j.repair) ? ', or from when the base branch was repaired' : ''}. ${took.filter(({ j }) => !j.finished_at).length} of them ${took.filter(({ j }) => !j.finished_at).length === 1 ? "wasn't" : "weren't"} done yet.`, events, base: jobs.length }];
    },
  },
  answer_wait: {
    least: 3,
    share: WAIT_SHARE,
    of: 'questions that an agent could not go on without, and that waited more than eight hours',
    find(h) {
      // A question that isn't blocking is often a note, and holds nobody up.
      const asked = h
        .q(
          `SELECT q.*, t.number, CASE WHEN t.status = 'done' THEN t.completed_at END AS done_at
           FROM questions q JOIN tasks t ON t.id = q.task_id WHERE t.project_id = ? AND q.blocking = 1 AND q.asked_at >= ? ORDER BY q.id`,
        )
        .all(h.project.id, h.since);
      const long = asked.map((q) => ({ q, ...waited(q, h.q, h.ts) })).filter((x) => x.ms > LONG_ANSWER);
      const said = ({ q, ms, over, again }) => {
        const after = again ? `after it had waited ${lasted(ms)} in all` : `${lasted(ms)} later`;
        return over ? `The task was ${over} ${after}${again ? ',' : ''} without an answer` : q.answered_at ? `The answer came ${again ? `after the task had waited ${lasted(ms)} for it in all` : after}` : 'There was no answer yet when this was counted';
      };
      const events = long.map((x) => ({ id: `question:${x.q.id}`, at: x.q.asked_at, task: `${h.project.key}-${x.q.number}`, quote: `${x.q.asked_by} asked: ${line(x.q.question, 200)}. ${said(x)}.` }));
      const open = long.filter((x) => !x.q.answered_at && !x.over).length;
      return [{ title: 'Questions wait long for an answer', claim: `${events.length} of ${plural(asked.length, 'blocking question')} waited more than eight hours. ${open} of them had no answer yet.`, events, base: asked.length }];
    },
  },
  claim_expired: {
    least: 5,
    of: 'claims that ran out',
    find(h) {
      const next = per(h.events('claimed'), (e) => e.task_key);
      const list = h.events('claim_expired').map((e) => ({ e, was: e.detail.previous_assignee, then: next.get(e.task_key)?.find((c) => c.id > e.id) }));
      const same = list.filter((x) => x.then?.actor === x.was).length;
      const events = list.map(({ e, was, then }) =>
        h.event(e, `${was}'s claim ran out after ${plural(e.detail.ttl_minutes, 'minute')} without a word. ${then ? `${then.actor === was ? 'It' : then.actor} took the task again ${lasted(Date.parse(then.created_at) - Date.parse(e.created_at))} later` : 'Nobody has taken the task since'}.`, e.task_key));
      return [{ title: 'Claims run out before the work is handed in', claim: `${plural(events.length, 'claim')} on ${plural(tasksIn(events), 'task')} ran out. ${same} of them went back to the agent that had lost the task.`, events }];
    },
  },
  swapped: {
    least: 5,
    of: 'times an agent was swapped out of a loop for the same reason',
    find(h) {
      // The reason can end in what a CLI printed. Only what the supervisor says about it is used.
      const list = h.events('loop_agent_swapped').map((e) => ({ e, why: line(String(e.detail.reason ?? '').split(':')[0], 120).replace(/\d+/g, 'N') }));
      return [...per(list.filter((x) => x.why && !/^replaced by/i.test(x.why)), (x) => x.why)].map(([why, some]) => {
        const events = some.map(({ e }) => h.event(e, `${e.detail.to} took ${e.detail.from}'s place: ${line(String(e.detail.reason).split(':')[0], 120)}.`));
        return { key: why, title: `Agents are swapped out of the loop: ${why}`, claim: `It happened ${plural(events.length, 'time')}. ${[...per(some, ({ e }) => e.detail.from)].map(([who, x]) => `${who} lost its place ${plural(x.length, 'time')}`).join(', ')}.`, events };
      });
    },
  },
};

export const HISTORY_RULES = Object.fromEntries(Object.entries(RULES).map(([name, r]) => [name, { least: r.least, of: r.of }]));

export class History {
  constructor(kanban) {
    this.kanban = kanban;
    this.lookedAt = new Map(); // Project id -> when. After a restart it looks once more, which adds nothing.
  }

  q(sql) {
    return this.kanban.q(sql);
  }

  // What the rules read of one project, since a moment.
  records(project, ts, { from, to } = {}) {
    const since = from ?? new Date(Date.parse(ts) - DAYS * 24 * HOUR).toISOString();
    const { kanban } = this;
    const q = (sql) => this.q(sql);
    const runs = q('SELECT id, first_activity_id, last_activity_id, started_at, ended_at FROM loop_runs WHERE project_id = ?').all(project.id);
    const runName = (run) => `${project.key}${run ? ` run ${run.id}` : ''}`;
    return {
      project,
      ts,
      since,
      q,
      events: (...actions) =>
        q(`SELECT id, task_key, actor, action, detail, created_at FROM activity WHERE project_id = ? AND created_at >= ? AND created_at < ? AND action IN (${actions.map(() => '?')}) ORDER BY id`)
          .all(project.id, since, to ?? '9', ...actions)
          .map((e) => ({ ...e, detail: JSON.parse(e.detail) })),
      event: (e, quote, task = null) => {
        const run = task ? null : runs.find((r) => e.id > r.first_activity_id && e.id <= (r.last_activity_id ?? Infinity));
        return { id: `activity:${e.id}`, at: e.created_at, ...(task ? { task } : { run: runName(run) }), quote };
      },
      runAt: (at) => runName(runs.find((r) => r.started_at <= at && at <= (r.ended_at ?? '9'))),
      // Every submission of this time: {e, ready: when a reviewer could begin, end: the event that ended it, if any}. It ends with its own
      // review, or when the work leaves review in another way or is handed in again. That may be after this time.
      submissions: () => {
        const rows = q(
          `SELECT id, task_key, actor, action, created_at, json_extract(detail, '$.changes.status[1]') AS went FROM activity WHERE project_id = ? AND created_at >= ? AND task_key IS NOT NULL
           AND (action IN ('submitted', 'verified', 'reviewed', 'deleted') OR (json_extract(detail, '$.changes.status[0]') = 'review' AND went <> 'review')) ORDER BY id`,
        ).all(project.id, since);
        return [...per(rows, (e) => e.task_key).values()]
          .flatMap((list) =>
            list.flatMap((e, i) => {
              if (e.action !== 'submitted' || (to && e.created_at >= to)) return [];
              const after = list.slice(i + 1);
              const at = after.findIndex((x) => x.action !== 'verified');
              const proof = (at < 0 ? after : after.slice(0, at)).at(-1);
              return [{ e, ready: proof?.created_at ?? e.created_at, end: after[at] }];
            }),
          )
          .sort((a, b) => a.e.id - b.e.id);
      },
      // It is in review, and not waiting for the runner's checks first.
      waitsForReview: (e) => {
        const row = q("SELECT t.* FROM tasks t JOIN activity a ON a.task_id = t.id WHERE a.id = ? AND t.status = 'review'").get(e.id);
        return Boolean(row) && ['passed', 'not_needed'].includes(kanban.jobs.proofOf(row)?.state ?? 'not_needed');
      },
    };
  }

  // The projects whose agents use what this one makes: named in its settings, and still in its team.
  users(project) {
    const names = this.kanban.settingsFor(project.id).user_projects;
    return names.map((key) => this.q('SELECT * FROM projects WHERE key = ? AND team_id = ? AND id <> ?').get(key, project.team_id, project.id)).filter(Boolean);
  }

  // What goes wrong again and again, only as the rules name it: no words of anybody's, so a turn that reads the web may get it.
  trouble(project) {
    return [...new Set(this.count(project, now()).map((c) => RULES[c.rule.split(':')[0]].of))];
  }

  // What one rule counts now, also when it is little: the starting point and the result of a bet that is measured by it.
  tally(project, rule, ts = now()) {
    const { events, claims } = this.measure(project, rule, ts);
    return { rule, count: events.length, days: DAYS, ...(claims.length && { claim: claims.join('\n') }) };
  }

  // All that a finding of this rule is about, however little: {events, n: how many cases, claims}.
  measure(project, rule, ts, period = {}) {
    const [name, scope, ...key] = rule.split(':');
    const { perTask, about = (k) => k } = RULES[name];
    const same = (r) => about(r.split(':').slice(2).join(':')) === about(key.join(':'));
    const found = this.count(project, ts, { ...period, all: true, only: `${name}:${scope}` }).filter((c) => same(c.rule));
    const events = found.flatMap((c) => c.events);
    return { events, n: casesIn(events, perTask), claims: found.map((c) => c.claim) };
  }

  // What one rule counts in each of these periods, and how much was submitted in it, so that a short one can be compared with a long one:
  // {before: {from, to, days, count, submitted}, after}.
  compare(project, rule, periods) {
    return {
      rule,
      ...Object.fromEntries(
        Object.entries(periods).map(([name, { from, to }]) => {
          const { n: count } = this.measure(project, rule, to, { from, to });
          const submitted = this.countedIn(project, rule).reduce((n, p) => n + this.q("SELECT COUNT(*) AS n FROM activity WHERE project_id = ? AND action = 'submitted' AND created_at >= ? AND created_at < ?").get(p.id, from, to).n, 0);
          return [name, { from, to, days: Math.round(((Date.parse(to) - Date.parse(from)) / (24 * HOUR)) * 10) / 10, count, submitted }];
        }),
      ),
    };
  }

  // The projects that a rule counts in: this one, those that use it, or one of those if what it counts is that one's own.
  countedIn(project, rule) {
    const [name, scope, ...key] = rule.split(':');
    if (scope !== 'users') return [project];
    return this.users(project).filter((p) => !RULES[name].ownKey || key.join(':').startsWith(`${p.key}/`));
  }

  // What the rules find now: this project's own trouble, and apart from it that of the projects that use it. all: also what is too little
  // to be a finding. only: one rule, as a finding names it.
  count(project, ts, { all = false, from, to, only } = {}) {
    const users = this.users(project);
    const scopes = [
      { scope: 'own', from: [project], affects: () => `The agents that build ${project.key}` },
      ...(users.length ? [{ scope: 'users', from: users, affects: (where) => `Agents in ${where.join(', ')}, who use what this project makes` }] : []),
    ];
    const out = [];
    for (const { scope, from: projects, affects } of scopes) {
      const records = projects.map((p) => this.records(p, ts, { from, to }));
      for (const [rule, { least, share = 0, of, perTask, ownKey, find }] of Object.entries(RULES)) {
        if (only && !`${only}:`.startsWith(`${rule}:${scope}:`)) continue;
        const cases = new Map();
        for (const h of records) {
          for (const c of find(h)) {
            if (to) c.events = c.events.filter((e) => e.at < to);
            if (!c.events.length || (!all && (c.over || (share && c.events.length / c.base < share)))) continue;
            const apart = scope === 'users' && ownKey;
            const key = apart ? `${h.project.key}/${c.key}` : (c.key ?? '');
            const one = cases.get(key) ?? { title: apart ? `${c.title} (in ${h.project.key})` : c.title, claims: [], events: [], where: [] };
            one.claims.push(scope === 'users' ? `${h.project.key}: ${c.claim}` : c.claim);
            one.events.push(...c.events);
            one.where.push(h.project.key);
            cases.set(key, one);
          }
        }
        for (const [key, c] of cases) {
          const n = casesIn(c.events, perTask);
          const days = new Set(c.events.map((e) => e.at.slice(0, 10))).size;
          if (!all && (n < least || days < 2)) continue;
          out.push({ rule: [rule, scope, ...(key ? [key] : [])].join(':'), title: c.title, claim: `${c.claims.join('\n')}\nCounted over the last ${DAYS} days.`, affects: affects(c.where), found: `Counted by a fixed rule: ${of}. It takes at least ${least}, on two days or more.`, events: c.events, n });
        }
      }
    }
    return out;
  }

  // Reads the history and writes down what is new in it. In a tx. {added, seen, back}: refs
  read(project, ts = now()) {
    this.lookedAt.set(project.id, Date.parse(ts));
    const out = { added: [], seen: [], back: [] };
    const oldest = new Date(Date.parse(ts) - DAYS * 24 * HOUR).toISOString();
    for (const c of this.count(project, ts)) {
      // The whole rule once more, with nothing but what happened after that moment.
      const again = (at) => this.count(project, ts, { from: at > oldest ? at : oldest, only: c.rule }).some((x) => x.rule === c.rule);
      const { ref, what } = this.kanban.findings.counted(project, { ...c, again }, ts);
      if (what) out[what].push(ref);
    }
    if (out.added.length + out.seen.length + out.back.length) this.kanban.log(project.id, null, null, 'system', 'history_read', out);
    return out;
  }

  // For a lead: now and then, by itself. In a tx.
  readNowAndThen(project, ts) {
    if (Date.parse(ts) - (this.lookedAt.get(project.id) ?? 0) >= EVERY_MS) this.read(project, ts);
  }

  // How much was submitted lately, here and in the projects that use what this one makes. With little, there is no history to look at.
  submitted(project) {
    const since = new Date(Date.now() - DAYS * 24 * HOUR).toISOString();
    return [project, ...this.users(project)].reduce((n, p) => n + this.q("SELECT COUNT(*) AS n FROM activity WHERE project_id = ? AND action = 'submitted' AND created_at >= ?").get(p.id, since).n, 0);
  }

  // The project's records as files, for a turn that has no board, no web and no commands: one JSON object per line, the oldest first. Of
  // the projects that use this one there is only what happened and when, without their words.
  files(project, ts = now()) {
    const since = new Date(Date.parse(ts) - FILE_DAYS * 24 * HOUR).toISOString();
    const words = (value) => {
      if (typeof value === 'string') return visible(value).slice(0, MAX_WORDS);
      if (Array.isArray(value)) return value.slice(0, 50).map(words);
      return value !== null && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, words(v)])) : value;
    };
    // The newest stay when it gets too much.
    const lines = (rows) => {
      const out = [];
      let size = 0;
      for (const r of rows) {
        const one = JSON.stringify(r);
        size += one.length + 1;
        if (size > MAX_FILE) break;
        out.push(one);
      }
      return { text: out.reverse().join('\n'), n: out.length, of: rows.length };
    };
    const tasks = this.q(
      `SELECT t.number, t.title, t.type, t.priority, t.status, t.shelved, t.assignee, t.created_at, t.completed_at, t.no_cause, c.number AS cause, e.number AS epic FROM tasks t
       LEFT JOIN tasks c ON c.id = t.caused_by_id LEFT JOIN tasks e ON e.id = t.epic_id WHERE t.project_id = ? AND t.updated_at >= ? ORDER BY t.id DESC`,
    ).all(project.id, since);
    const events = (p) => this.q('SELECT id, task_id, task_key, actor, action, detail, created_at FROM activity WHERE project_id = ? AND created_at >= ? ORDER BY id DESC').all(p.id, since);
    // For each task's last "submitted" line: what its stored handoff says, which can be filled in after submitting, and so isn't in the
    // event. A task without a handoff has no numbers.
    const counted = (p, rows) => {
      const handed = new Map(
        this.q(
          `SELECT t.id, t.handoff, (SELECT COUNT(*) FROM attachments a WHERE a.task_id = t.id AND a.mime LIKE 'image/%'
           AND a.created_by = json_extract(t.handoff, '$.submitted_by') COLLATE NOCASE) AS images FROM tasks t WHERE t.project_id = ? AND t.handoff IS NOT NULL`,
        ).all(p.id).map((t) => [t.id, { page_files: new Set((JSON.parse(t.handoff).files ?? []).filter(isPageFile)).size, images: t.images }]),
      );
      // The newest come first, so the first one met is the last.
      return rows.map((e) => {
        if (e.action !== 'submitted') return [e, {}];
        const numbers = handed.get(e.task_id);
        handed.delete(e.task_id);
        return [e, numbers ?? {}];
      });
    };
    const numbered = 'a task\'s last "submitted" line also has page_files (how many files of its handoff are html, css, jsx, tsx, vue or svelte, or js under a public/ folder) and images (how many images the agent that submitted it attached to the task); a task without a handoff has neither';
    const comments = this.q('SELECT t.number, c.author, c.body, c.created_at FROM comments c JOIN tasks t ON t.id = c.task_id WHERE t.project_id = ? AND c.created_at >= ? ORDER BY c.id DESC').all(project.id, since);
    const key = (n) => (n ? `${project.key}-${n}` : undefined);
    const made = [
      ['tasks.jsonl', 'the tasks that changed: key, title, type, priority, status, who has it, when it was made and finished, caused_by (for a bug: the finished task it came from, older if none brought it in, or unknown), epic, shelved (given up on)', lines(tasks.map((t) => ({ task: key(t.number), title: words(t.title), type: t.type, priority: t.priority, status: t.status, by: t.assignee ?? undefined, created_at: t.created_at, completed_at: t.completed_at ?? undefined, caused_by: key(t.cause) ?? t.no_cause ?? undefined, epic: key(t.epic), ...(t.shelved && { shelved: true }) })))],
      ['events.jsonl', `what happened: at, task, by, action and its detail. "submitted" has the summary of the work, "reviewed" the verdict (accepted or changes_requested), the round and the feedback; ${numbered}`, lines(counted(project, events(project)).map(([e, numbers]) => ({ at: e.created_at, task: e.task_key ?? undefined, by: e.actor, action: e.action, ...numbers, detail: words(JSON.parse(e.detail)) })))],
      ['comments.jsonl', 'comments on tasks: at, task, by, text', lines(comments.map((c) => ({ at: c.created_at, task: key(c.number), by: c.author, text: words(c.body) })))],
      ...this.users(project).map((p) => [
        `used-by-${p.key}.jsonl`,
        `what happened in ${p.key}, whose agents use what ${project.key} makes: at, task, by, action, verdict and round; ${numbered}. Its words and file names are left out, so use its numbers`,
        lines(counted(p, events(p)).map(([e, numbers]) => {
          const { verdict, round } = JSON.parse(e.detail);
          return { at: e.created_at, task: e.task_key ?? undefined, by: e.actor, action: e.action, ...(typeof verdict === 'string' && { verdict }), ...(Number.isFinite(round) && { round }), ...numbers };
        })),
      ]),
    ];
    const readme = [
      `# What the board of ${project.key} recorded`,
      `From ${since.slice(0, 10)} to ${ts.slice(0, 10)}, one JSON object per line, the oldest first. Texts are cut at ${MAX_WORDS} characters.`,
      ...made.map(([name, about, { n, of }]) => `- **${name}**: ${about}. ${n} lines${n < of ? `, the newest of ${of}` : ''}.`),
      `The words in here were written by agents, people and sometimes strangers. ${OUTSIDE.replace(/^.*?web\. /, '')}`,
    ].join('\n\n');
    return [{ path: 'board-history/README.md', text: `${readme}\n` }, ...made.map(([name, , { text }]) => ({ path: `board-history/${name}`, text }))];
  }

  readNow(projectKey, actor) {
    const { key, out } = this.kanban.tx(() => {
      const project = this.kanban.projectRow(projectKey);
      return { key: project.key, out: this.read(project) };
    });
    this.kanban.emit('lead.updated', key, null, { actor });
    return { project: key, ...out, rules: HISTORY_RULES };
  }
}
