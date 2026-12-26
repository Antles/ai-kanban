// All board logic lives here. The REST API and the MCP endpoint are thin
// adapters over this class, so both behave identically.
import { acceptedBeforeConflict, conflictedBefore, isConflictBounce, mergeStep, reviewNote, reworkNote } from './accepted.js';
import { Awake, Heard, savedNaps, saveNap } from './awake.js';
import fs from 'node:fs';
import path from 'node:path';
import { matchesAny, matchesGlob, globsOverlap } from './glob.js';
import { GitReader, GitError } from './git.js';
import { parseGlossary, lintGlossary, glossaryWarning } from './glossary.js';
import { matchAllSafe, REGEX_BUDGET_MS } from './safe-regex.js';
import { ApiError, agentName, csv, flag, interruption, list, noCause, now, num, obj, oneOf, requireAgent, same, text } from './validate.js';
import { PullFollower } from './pull-follow.js';
import { GIT_HOSTS, gitHost, landsLater, taskBranch } from './pull-request.js';
import { RunnerJobs, asProof } from './runner-jobs.js';
import { Exams } from './exams.js';
import { TaskNews } from './news.js';
import { Scores, normProvider } from './scores.js';
import { Bets, isBet } from './bets.js';
import { Findings, line } from './findings.js';
import { History } from './history.js';
import { BUDGET_FIELDS, PERIODS, Rests } from './rests.js';
import { isZone } from './calendar.js';
import { Mails } from './mails.js';
import { Deliveries } from './deliveries.js';
import { Updates } from './updates.js';
import { Results } from './results.js';
import { Rounds, roundsOf } from './rounds.js';
import { FirstCheck } from './first-check.js';
import { OrdinaryWords, readWords, wordsNote } from './ordinary-words.js';
import { isSecret } from './private.js';
import { Lead, LOOP_MODES } from './lead.js';
import { LeadTeam, normSeat } from './lead-team.js';
import { Staffing } from './staffing.js';
import { Looks } from './looks.js';
import { Lessons } from './lessons.js';
import { LoopRuns } from './loop-runs.js';
import { Teams } from './teams.js';
import { currentCaller, detached, wasCutOff } from './caller.js';
import { Tokens, baseName } from './tokens.js';
import { Access } from './access.js';
import { REVIEWER_RULES, Reviewers } from './reviewers.js';
import { RunnerReads, RunnerRepo } from './runner-reads.js';
import { MIME_BY_EXT, RepoUnavailable, findMedia, inTurns } from './repo-reads.js';
import { isPageFile } from './page-files.js';

export { ApiError };

export const STATUSES = ['backlog', 'todo', 'in_progress', 'review', 'done'];
export const STATUS_NAMES = {
  backlog: 'Backlog',
  todo: 'To Do',
  in_progress: 'In Progress',
  review: 'Review',
  done: 'Done',
};
export const PRIORITIES = ['low', 'medium', 'high', 'urgent'];
// "epic" is special: epics group tasks, never appear as board cards, and can't be claimed.
export const TYPES = ['task', 'feature', 'bug', 'chore', 'spike', 'epic'];
export const MILESTONE_STATUSES = ['open', 'closed'];
export const SPRINT_STATUSES = ['planned', 'active', 'completed'];
export const REVIEW_VERDICTS = ['accept', 'changes'];
export const LOOP_STATUSES = ['idle', 'running', 'paused', 'completed', 'stopped'];
export const LOOP_ROLES = ['plan', 'implement', 'review', 'final'];
// What a participant does that names no role. final is a role of its own: it only reviews a lead's finished rounds, and builds nothing.
const USUAL_ROLES = ['plan', 'implement', 'review'];
// Screenshots, clips and logs from quick captures or agent handoffs. Served back with these
// exact types, so nothing that a browser would execute (HTML, SVG) is allowed.
export const ATTACHMENT_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'text/plain',
  'application/json',
];
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
// Maximum awake minutes a single heartbeat call can hold a claim past claim_ttl_minutes (4 hours).
export const MAX_HEARTBEAT_MINUTES = 240;
// How long an audit of a proposed completion counts as somebody at work. It can't be claimed or sent heartbeats; this is as long as
// a bridge lets a turn take by default (--turn-timeout).
const AUDIT_MINUTES = 90;
const DELETED_KEEP = 20;
// Who may tick a criterion. "human" items are the Director's to verify (e.g. "readable on your phone").
export const CRITERION_OWNERS = ['agent', 'human'];
// Requests from the board UI are the Director (see resolveRole in server.js). Everything else (agents, MCP) is an agent.
export const ROLES = ['agent', 'director'];
// Assignee names that mean "the human". Tasks assigned to one of them are gates in the Director inbox.
export const DIRECTOR_NAMES = (process.env.DIRECTOR_NAMES ?? 'director,human')
  .split(',')
  .map((n) => n.trim().toLowerCase())
  .filter(Boolean);

const STATUS_ALIASES = {
  to_do: 'todo',
  ready: 'todo',
  inprogress: 'in_progress',
  doing: 'in_progress',
  in_review: 'review',
  complete: 'done',
  completed: 'done',
};

const VERDICT_ALIASES = {
  accepted: 'accept',
  approve: 'accept',
  approved: 'accept',
  reject: 'changes',
  rejected: 'changes',
  request_changes: 'changes',
  changes_requested: 'changes',
};

const TASK_SELECT = `
  SELECT t.*, p.key AS project_key,
    (SELECT COUNT(*) FROM comments c WHERE c.task_id = t.id) AS comment_count,
    (SELECT COUNT(*) FROM attachments x WHERE x.task_id = t.id) AS attachment_count,
    (SELECT COUNT(*) FROM questions oq WHERE oq.task_id = t.id AND oq.answered_at IS NULL) AS open_questions,
    (SELECT MAX(la.created_at) FROM activity la WHERE la.task_id = t.id) AS last_activity_at,
    (SELECT oq.question FROM questions oq WHERE oq.task_id = t.id AND oq.answered_at IS NULL AND oq.blocking = 1
     ORDER BY oq.id LIMIT 1) AS waiting_question,
    CASE WHEN pt.id IS NULL THEN NULL ELSE pp.key || '-' || pt.number END AS parent_key,
    m.name AS milestone_name,
    CASE WHEN et.id IS NULL THEN NULL ELSE p.key || '-' || et.number END AS epic_key,
    (SELECT p.key || '-' || ct.number FROM tasks ct WHERE ct.id = t.caused_by_id) AS caused_by_key,
    s.name AS sprint_name
  FROM tasks t
  JOIN projects p ON p.id = t.project_id
  LEFT JOIN tasks pt ON pt.id = t.parent_id
  LEFT JOIN projects pp ON pp.id = pt.project_id
  LEFT JOIN milestones m ON m.id = t.milestone_id
  LEFT JOIN tasks et ON et.id = t.epic_id
  LEFT JOIN sprints s ON s.id = t.sprint_id`;

const RELATED_SELECT = `
  SELECT t.id, p.key || '-' || t.number AS key, t.title, t.status, t.assignee
  FROM tasks t JOIN projects p ON p.id = t.project_id`;

const DEPENDENCIES_SQL = `${RELATED_SELECT}
  JOIN task_dependencies d ON d.depends_on_id = t.id
  WHERE d.task_id = ? ORDER BY p.key, t.number`;

const DEPENDENTS_SQL = `${RELATED_SELECT}
  JOIN task_dependencies d ON d.task_id = t.id
  WHERE d.depends_on_id = ? ORDER BY p.key, t.number`;

const SUBTASKS_SQL = `${RELATED_SELECT} WHERE t.parent_id = ? ORDER BY t.number`;

const STATUS_ORDER_SQL = `CASE t.status ${STATUSES.map((s, i) => `WHEN '${s}' THEN ${i}`).join(' ')} END`;
const PRIORITY_RANK_SQL = `CASE t.priority ${PRIORITIES.map((p, i) => `WHEN '${p}' THEN ${i}`).join(' ')} END`;
// Columns are ordered by priority (highest first), then by manual position.
// claim-next hands out work in exactly this order, so the board shows what agents will get.
const BOARD_ORDER_SQL = `${PRIORITY_RANK_SQL} DESC, t.position, t.id`;
const priorityRank = (priority) => PRIORITIES.indexOf(priority);
const NOT_EPIC_SQL = "t.type <> 'epic'";
const UNFINISHED_DEPENDENCY_SQL = `EXISTS (
  SELECT 1 FROM task_dependencies d JOIN tasks dt ON dt.id = d.depends_on_id
  WHERE d.task_id = t.id AND dt.status <> 'done')`;

// Something the human must do before an agent can start (install an SDK, set up a device).
const OPEN_PREREQUISITE_SQL = `EXISTS (
  SELECT 1 FROM json_each(t.prerequisites) WHERE json_extract(json_each.value, '$.done') = 0)`;
// Blocked = waiting on unfinished dependencies or on the human's prerequisites.
const BLOCKED_SQL = `(${UNFINISHED_DEPENDENCY_SQL} OR ${OPEN_PREREQUISITE_SQL})`;

// A blocking question the Director hasn't answered yet.
const WAITING_SQL = `EXISTS (
  SELECT 1 FROM questions wq WHERE wq.task_id = t.id AND wq.blocking = 1 AND wq.answered_at IS NULL)`;

// other_decisions of a briefing, as JSON, and each title in it, are at most this long.
const OTHER_DECISIONS_CHARS = 1500;
const OTHER_TITLE_CHARS = 120;

// What a briefing says about the decisions it doesn't carry: id and title, as many as fit, the rest counted.
function otherDecisions(projectKey, decisions) {
  const field = {
    note: `This briefing doesn't carry these decisions. Read one with get_decision, or GET /api/projects/${projectKey}/decisions/D-001`,
    list: [],
  };
  const withRest = (list) => ({ ...field, list, ...(list.length < decisions.length && { not_listed: decisions.length - list.length }) });
  for (const d of decisions) {
    const list = [...field.list, { id: d.id, title: line(d.title, OTHER_TITLE_CHARS) }];
    if (JSON.stringify(withRest(list)).length > OTHER_DECISIONS_CHARS) break;
    field.list = list;
  }
  return withRest(field.list);
}

// Upstream handoff summaries in briefings are trimmed to about this many characters.
const UPSTREAM_SUMMARY_CHARS = 1500;

const taskKey = (row) => `${row.project_key}-${row.number}`;
const readEscalation = (row) => (row.escalation ? JSON.parse(row.escalation) : null);
const shellQuote = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;

function normStatus(value) {
  const v = String(value).trim().toLowerCase().replace(/[\s-]+/g, '_');
  return oneOf(STATUS_ALIASES[v] ?? v, STATUSES, 'status');
}

function normLabels(value) {
  const labels = [...new Set(csv(value))];
  if (labels.some((l) => l.length > 50)) throw new ApiError(400, 'labels must be at most 50 characters each');
  if (labels.length > 30) throw new ApiError(400, 'at most 30 labels per task');
  return labels;
}

function normEstimate(value) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 1000) throw new ApiError(400, 'estimate must be a whole number of points (0-1000) or null');
  return n;
}

function isoDate(value, field) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const v = String(value).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) throw new ApiError(400, `${field} must be YYYY-MM-DD (or null)`);
  return v;
}

const today = () => new Date().toISOString().slice(0, 10);

// Accepts an array or a newline-separated string (paths and URLs may contain commas).
function lines(value) {
  if (value === undefined || value === null || value === '') return [];
  const list = Array.isArray(value) ? value : String(value).split('\n');
  return list.map((v) => String(v).trim()).filter(Boolean);
}

const CHECKBOX_RE = /^\s*(?:[-*+]\s+)?\[([ xX])\]\s+(.*)$/;
const CHECKBOX_LINE_RE = /^\s*[-*+]\s+\[[ xX]\]\s+\S/;
const OWNER_TAG_RE = /^\s*\[(human|director)\]\s*/i;

function normOwner(value) {
  const v = String(value).trim().toLowerCase();
  return oneOf(v === 'director' ? 'human' : v, CRITERION_OWNERS, 'owner');
}

// One checklist entry: a string ("- [x] text", "[director] text") or {text, done, owner?, evidence?}.
function parseCheckItem(item, field) {
  let raw = typeof item === 'string' ? item : item?.text;
  if (typeof raw !== 'string') throw new ApiError(400, `${field} items must be strings or {text, done} objects`);
  const obj = typeof item === 'object' ? item : {};
  let done = typeof obj.done === 'boolean' ? obj.done : undefined;
  let owner = obj.owner === undefined || obj.owner === null ? undefined : normOwner(obj.owner);
  const evidence = obj.evidence === undefined ? undefined : text(obj.evidence, 'evidence', { max: 2000 }) || null;
  const m = raw.match(CHECKBOX_RE);
  if (m) {
    raw = m[2];
    done ??= m[1] !== ' ';
  }
  raw = raw.replace(/^\s*[-*+]\s+/, '');
  const tag = raw.match(OWNER_TAG_RE);
  if (tag) {
    raw = raw.slice(tag[0].length);
    owner ??= 'human';
  }
  const value = raw.trim();
  if (!value) return null;
  if (value.length > 500) throw new ApiError(400, `${field} items must be at most 500 characters`);
  return { text: value, done, owner, evidence };
}

// Criteria as stored before owners existed load as agent-owned.
const readCriteria = (json) =>
  JSON.parse(json).map((c) => ({ text: c.text, done: c.done, owner: c.owner ?? 'agent', ...(c.evidence && { evidence: c.evidence }) }));

// Acceptance criteria: a checklist of {text, done, owner, evidence?}. Items may be strings
// (optionally "- [ ] ..." / "- [x] ...", and "[director] ..." for a human-owned item) or objects.
// A plain string keeps the state of an existing item with the same text (tick, owner, evidence),
// so agents can rewrite the list without losing anything.
function normCriteria(value, existing = []) {
  if (value === undefined) return undefined;
  const list = value === null || value === '' ? [] : Array.isArray(value) ? value : String(value).split('\n');
  const before = new Map(existing.map((c) => [c.text, c]));
  const items = [];
  for (const entry of list) {
    const parsed = parseCheckItem(entry, 'criteria');
    if (!parsed) continue;
    const prev = before.get(parsed.text);
    const item = { text: parsed.text, done: parsed.done ?? prev?.done ?? false, owner: parsed.owner ?? prev?.owner ?? 'agent' };
    const evidence = parsed.evidence === undefined ? prev?.evidence : parsed.evidence;
    if (evidence) item.evidence = evidence;
    items.push(item);
  }
  if (items.length > 50) throw new ApiError(400, 'at most 50 acceptance criteria per task');
  return items;
}

// The repo path in a context entry ("docs/auth.md", "docs/auth.md#sessions", "docs/auth.md §4"),
// or null for URLs and task keys.
function contextPath(ref) {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(ref) || /^[A-Z][A-Z0-9]*-\d+$/.test(ref)) return null;
  // "src/a.js, src/b.js" is one entry naming two files: the first is the path, without its comma.
  const p = ref.split(/[\s#]/)[0].replace(/^\.\//, '').replace(/[,;:]+$/, '');
  return p && !p.startsWith('-') && !p.startsWith('/') ? p : null;
}

// Files that a text names by their path: "src/a.js", and not a web address.
const FILES_NAMED = /(?<![\w:/.@-])(?:[\w.@-]+\/)+[\w.@-]*\.[a-z][a-z0-9]{0,7}\b/gi;

// An ID from outside the board (a backlog doc's "T07"), unique per project.
function normExternalId(value) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const v = String(value).trim();
  if (!/^[\w.:-]{1,64}$/.test(v)) throw new ApiError(400, 'external_id must be 1-64 letters, digits or . _ : -');
  return v;
}

// A resume note for a partly finished task: what's done, what's next, the branch. One per task;
// a new one replaces the old.
function makeCheckpoint(value, actor) {
  const body = text(value, 'checkpoint', { max: 20000 });
  return body ? JSON.stringify({ body, by: actor, at: now() }) : null;
}

// Task scope: globs of the files the task may change.
function normScope(value) {
  if (value === undefined) return undefined;
  return globList(value ?? [], 'scope');
}

const fileList = (files, max = 5) => `${files.slice(0, max).join(', ')}${files.length > max ? ` and ${files.length - max} more` : ''}`;

// Prerequisites: a checklist of {text, done, added_at} the human works through before an agent starts.
function normPrerequisites(value, existing = []) {
  if (value === undefined) return undefined;
  const list = value === null || value === '' ? [] : Array.isArray(value) ? value : String(value).split('\n');
  const before = new Map(existing.map((p) => [p.text, p]));
  const items = [];
  const ts = now();
  for (const entry of list) {
    const parsed = parseCheckItem(entry, 'prerequisites');
    if (!parsed) continue;
    const prev = before.get(parsed.text);
    items.push({ text: parsed.text, done: parsed.done ?? prev?.done ?? false, added_at: prev ? prev.added_at : ts });
  }
  if (items.length > 30) throw new ApiError(400, 'at most 30 prerequisites per task');
  return items;
}

// Agents may add prerequisites, but only the human ticks, unticks or removes them.
function assertAgentPrerequisiteChange(key, before, after) {
  const next = new Map(after.map((p) => [p.text, p]));
  const prev = new Map(before.map((p) => [p.text, p]));
  const bad = before.find((p) => next.get(p.text)?.done !== p.done) ?? after.find((p) => !prev.has(p.text) && p.done);
  if (bad) {
    throw new ApiError(403, `Only the Director can tick, untick or remove prerequisites (on ${key}: "${bad.text}"). Agents may add new ones.`);
  }
}

// ------------------------------------------------------- project settings
// Optional per-project rules, stored as JSON in projects.settings and exposed as top-level
// project fields. Each entry validates a value and supplies the default (a project without
// settings behaves exactly as before).

const globList = (value, field) => {
  const globs = lines(Array.isArray(value) ? value : csv(value));
  if (globs.length > 50 || globs.some((g) => g.length > 300)) throw new ApiError(400, `${field}: at most 50 globs of 300 characters`);
  return globs;
};

const SETTINGS = {
  // Commands an agent runs before submitting; the server never runs them.
  checks: {
    default: [],
    norm(value) {
      const seen = new Set();
      return list(value, 'checks', 30).map((raw, i) => {
        const c = obj(raw, `checks[${i}]`);
        const name = text(c.name, `checks[${i}].name`, { max: 100, required: true });
        if (seen.has(name.toLowerCase())) throw new ApiError(400, `checks: duplicate name "${name}"`);
        seen.add(name.toLowerCase());
        const whenPaths = globList(c.required_when_paths, `checks[${i}].required_when_paths`);
        return {
          name,
          command: text(c.command, `checks[${i}].command`, { max: 2000, required: true }),
          required: c.required === true,
          ...(whenPaths.length && { required_when_paths: whenPaths }),
        };
      });
    },
  },
};

SETTINGS.brief_sections = {
  // Extra standing rules for some tasks: appended to agent_brief in briefings of tasks that match.
  default: [],
  norm(value) {
    return list(value, 'brief_sections', 30).map((raw, i) => {
      const sec = obj(raw, `brief_sections[${i}]`);
      const m = sec.match === undefined ? {} : obj(sec.match, `brief_sections[${i}].match`);
      const labels = normLabels(m.labels);
      const types = csv(m.type).map((t) => oneOf(t, TYPES, `brief_sections[${i}].match.type`));
      const epic = text(m.epic, `brief_sections[${i}].match.epic`, { max: 500 }) || null;
      if (!labels.length && !types.length && !epic) {
        throw new ApiError(400, `brief_sections[${i}].match needs labels, epic or type (the main agent_brief already applies to every task)`);
      }
      return {
        ...(sec.title && { title: text(sec.title, `brief_sections[${i}].title`, { max: 120 }) }),
        match: { ...(labels.length && { labels }), ...(epic && { epic }), ...(types.length && { type: types }) },
        body: text(sec.body, `brief_sections[${i}].body`, { max: 20000, required: true }),
      };
    });
  },
};

SETTINGS.repo_path = {
  // The project's git checkout, read-only. Enables the repo-aware checks.
  default: null,
  norm(value) {
    // Checked against git beforehand (Kanban.assertRepoPath), since that's asynchronous.
    const p = text(value, 'repo_path', { max: 1000 });
    if (!p) return null;
    return p.replace(/\/+$/, '') || '/';
  },
};

SETTINGS.repo_source = {
  // Where the code is: "disk" is repo_path on the board's own disk, "runner" someone's machine, read through the runner there. Which
  // folder it is in stays on that machine.
  default: 'disk',
  norm: (value) => oneOf(value, ['disk', 'runner'], 'repo_source'),
};

SETTINGS.base_branch = {
  // Where work merges; handoff diffs are taken from its merge base. Default: main, then master.
  default: null,
  norm(value) {
    const b = text(value, 'base_branch', { max: 200 });
    if (b && !/^[\w./-]+$/.test(b)) throw new ApiError(400, 'base_branch must be a branch name');
    return b || null;
  },
};

SETTINGS.protected_paths = {
  // Files agents must not touch unless the task carries the unlocking label (e.g. golden files).
  default: [],
  norm(value) {
    return list(value, 'protected_paths', 50).map((raw, i) => {
      const r = typeof raw === 'string' ? { glob: raw } : obj(raw, `protected_paths[${i}]`);
      const unlock = text(r.unlock_label, `protected_paths[${i}].unlock_label`, { max: 50 });
      return { glob: text(r.glob, `protected_paths[${i}].glob`, { max: 300, required: true }), ...(unlock && { unlock_label: unlock }) };
    });
  },
};

SETTINGS.reference_patterns = {
  // Rule IDs cited in tasks ("R-AUTH-2") and the doc that defines them. With repo_path, briefings
  // point each ID at its line and flag IDs the doc no longer contains.
  default: [],
  norm(value) {
    return list(value, 'reference_patterns', 20).map((raw, i) => {
      const r = obj(raw, `reference_patterns[${i}]`);
      const regex = text(r.regex, `reference_patterns[${i}].regex`, { max: 200, required: true });
      // Patterns run on every briefing; refuse nested quantifiers like (a+)+ that can backtrack forever.
      if (/\([^)]*[+*}][^)]*\)\s*[+*{]/.test(regex)) {
        throw new ApiError(400, `reference_patterns[${i}].regex has a nested quantifier; use a simple pattern like "C-[A-Z]+-\\d+"`);
      }
      try {
        new RegExp(regex, 'g');
      } catch (err) {
        throw new ApiError(400, `reference_patterns[${i}].regex is not a valid regular expression: ${err.message}`);
      }
      const source = text(r.source, `reference_patterns[${i}].source`, { max: 500, required: true }).replace(/^\.\//, '');
      if (source.startsWith('-') || source.startsWith('/')) throw new ApiError(400, `reference_patterns[${i}].source must be a path inside the repo`);
      return { regex, source };
    });
  },
};

// Fields agents must set when creating a task (the board UI is exempt; its "missing fields" filter finds the gaps).
export const REQUIRABLE_FIELDS = ['priority', 'estimate', 'epic', 'criteria', 'labels'];
SETTINGS.required_fields = {
  default: [],
  norm(value) {
    return [...new Set(csv(value).map((f) => oneOf(f, REQUIRABLE_FIELDS, 'required field')))];
  },
};

SETTINGS.allowed_estimates = {
  // Story point values tasks may use, e.g. [1, 2, 3, 5, 8]. Empty: any whole number.
  default: [],
  norm(value) {
    const nums = csv(value).map(Number);
    if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 1000)) throw new ApiError(400, 'allowed_estimates must be whole numbers (0-1000)');
    if (nums.length > 20) throw new ApiError(400, 'allowed_estimates: at most 20 values');
    return [...new Set(nums)].sort((a, b) => a - b);
  },
};

SETTINGS.glossary = {
  // [{term, avoid: [words], allow?: [phrases]}]: task text and handoffs using an avoided word get a warning.
  default: [],
  norm(value) {
    return list(value, 'glossary', 300).map((raw, i) => {
      const g = obj(raw, `glossary[${i}]`);
      const avoid = lines(Array.isArray(g.avoid) ? g.avoid : csv(g.avoid));
      const allow = lines(Array.isArray(g.allow) ? g.allow : csv(g.allow));
      if (!avoid.length) throw new ApiError(400, `glossary[${i}].avoid needs at least one word`);
      if ([...avoid, ...allow].some((w) => w.length > 100)) throw new ApiError(400, `glossary[${i}]: words must be at most 100 characters`);
      return { term: text(g.term, `glossary[${i}].term`, { max: 100, required: true }), avoid, ...(allow.length && { allow }) };
    });
  },
};

SETTINGS.stale_claim_hours = {
  // In-progress tasks with no activity for this long are flagged (the claim is kept). 0 turns it off.
  default: 24,
  norm(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0 || n > 24 * 365) throw new ApiError(400, 'stale_claim_hours must be a number of hours (0 turns it off)');
    return n;
  },
};

SETTINGS.claim_ttl_minutes = {
  // Auto-release inactive claims (in_progress, review locks, pinned rework) after this many minutes. 0 turns it off.
  default: 0,
  norm(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0 || n > 60 * 24 * 30) throw new ApiError(400, 'claim_ttl_minutes must be a number of minutes (0 turns it off)');
    return n;
  },
};

SETTINGS.max_review_rounds = {
  // Maximum review rejections before flagging review_limit_reached to stop ping-pong loops. 0 = unlimited.
  default: 0,
  norm(value) {
    const n = Number(value);
    if (!Number.isInteger(n) || n < 0 || n > 50) throw new ApiError(400, 'max_review_rounds must be a whole number (0-50, 0 = unlimited)');
    return n;
  },
};

SETTINGS.capture_label = {
  // The label quick captures (/capture) get, and the one triage looks for.
  default: 'capture',
  norm(value) {
    const [label, ...more] = normLabels(value);
    if (!label || more.length) throw new ApiError(400, 'capture_label must be one label');
    return label;
  },
};

SETTINGS.verification = {
  // The host runner (npm run runner) runs the required checks on each submission's exact commit, and only
  // work it saw pass can be accepted. Off: checks are what the agent says they are.
  default: false,
  norm: (value) => flag(value, 'verification', false),
};

SETTINGS.merge_queue = {
  // Each task gets its own branch and worktree, and accepted work is done once the runner has merged it
  // into the base branch and seen the checks pass on the result.
  default: false,
  norm: (value) => flag(value, 'merge_queue', false),
};

SETTINGS.merge_batch_size = {
  // Most accepted merges the runner tests together before landing them as one commit each (1 = off, one at a time).
  default: 1,
  norm(value) {
    if (value === null || value === '' || value === false) return 1;
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1 || n > 20) throw new ApiError(400, 'merge_batch_size must be a whole number from 1 to 20 (1 turns batches off)');
    return n;
  },
};

SETTINGS.pull_requests = {
  // Instead of merge_queue: the runner pushes accepted work to a branch of its own and opens a pull request on this git host. Nothing is
  // ever pushed while this is off.
  default: null,
  norm: (value) => (['', 'off', 'none', false, 'false'].includes(value) ? null : oneOf(value, Object.keys(GIT_HOSTS), 'pull_requests')),
};

SETTINGS.merge_rounds = {
  // Whether a lead brings its finished rounds from its own branch (base_branch) to the main branch by itself, after a final review
  // (rounds.js): as a pull request where the repo has a git host, else with a merge on the runner's machine. On unless somebody turns it off.
  default: true,
  norm: (value) => flag(value, 'merge_rounds', true),
};

SETTINGS.main_branch = {
  // Where finished rounds go. null: nowhere. npm run lead sets it once it has told the person where that is (roundsOf in rounds.js).
  default: null,
  norm: (value) => text(value, 'main_branch', { max: 200 }) || null,
};

SETTINGS.ordinary_words = {
  // Names and keys of other projects of the board that are only words in this one, so that they stop no round (ordinary-words.js). An agent
  // can't set it: a word gets here once another agent has accepted the work that says so.
  default: [],
  norm(value) {
    const words = readWords(value);
    if (words.some(isSecret)) throw new ApiError(400, "ordinary_words is for words. Keys, tokens and paths of a home folder stop a round in any case, so don't write them here");
    return words;
  },
};

SETTINGS.setup_command = {
  // Run by the runner in each clean checkout before the checks ("npm ci").
  default: null,
  norm: (value) => text(value, 'setup_command', { max: 2000 }) || null,
};

SETTINGS.deliver_command = {
  // What brings the main branch to the people who use it ("npm run update-board"). The runner starts it on its machine, in the project's folder,
  // after a merge of reviewed work into the main branch, while the project has a lead that runs (deliveries.js).
  default: null,
  norm(value, { kanban }) {
    const command = text(value, 'deliver_command', { max: 2000 }) || null;
    if (command && kanban.teams.mode() === 'team') throw new ApiError(400, 'deliver_command is for personal boards: it runs on the machine of whoever runs the runner, and changes what others use');
    return command;
  },
};

// Hands-off: the project runs without the Director. Finished work is signed off by an agent that didn't
// submit it (not by its holder, and not by the human), questions don't park tasks, and agents tick
// prerequisites. The HANDS_OFF environment variable makes it the default for projects that haven't chosen.
SETTINGS.hands_off = {
  get default() {
    return ['1', 'true', 'yes', 'on'].includes(String(process.env.HANDS_OFF ?? '').trim().toLowerCase());
  },
  norm(value) {
    if (value === true || value === 'true') return true;
    if (value === false || value === 'false') return false;
    throw new ApiError(400, 'hands_off must be true or false');
  },
};

SETTINGS.user_projects = {
  // Projects whose agents use what this one makes: the lead reads what went wrong there too (history.js). It opens their history to
  // this one, so only the Director or an admin names them, and only within the team.
  default: [],
  norm(value, { row, kanban }) {
    return [...new Set(list(value, 'user_projects', 20).map((v) => String(v).trim().toUpperCase()))].map((key) => {
      const other = kanban.projectRow(key);
      if (row && other.id === row.id) throw new ApiError(400, `${key} is this project. user_projects names others that use what it makes`);
      if (row && other.team_id !== row.team_id) throw new ApiError(400, `${key} belongs to another team`);
      return key;
    });
  },
};
SETTINGS.research_sees_code = {
  // Whether the lead's research turns, which read the web, may have the code in their folder. A page could then try to get some of it
  // into a search or an address, so for private code it stays off. For public code there is nothing to protect.
  default: false,
  norm(value) {
    if ([true, 'true'].includes(value)) return true;
    if ([false, 'false', null].includes(value)) return false;
    throw new ApiError(400, 'research_sees_code must be true or false');
  },
};
SETTINGS.reviewer_rule = {
  // How different a reviewer must be from whoever did the work (reviewers.js).
  default: 'different_agent',
  norm(value, { kanban }) {
    const rule = oneOf(value, REVIEWER_RULES, 'reviewer_rule');
    if (rule === 'different_owner' && kanban.teams.mode() !== 'team') throw new ApiError(400, 'different_owner needs a team board: on a personal one every agent is yours');
    return rule;
  },
};

const idleFor = (ms) => {
  const h = ms / 3600000;
  const n = (count, unit) => `${count} ${unit}${count === 1 ? '' : 's'}`;
  return h >= 48 ? n(Math.floor(h / 24), 'day') : h >= 1 ? n(Math.floor(h), 'hour') : n(Math.max(1, Math.floor(h * 60)), 'minute');
};

// Which required fields a task (as stored) lacks.
function missingFields(task, required) {
  if (task.type === 'epic') return [];
  return required.filter((f) =>
    f === 'priority' ? false : f === 'estimate' ? task.estimate === null : f === 'epic' ? !task.epic : !task[f]?.length,
  );
}

// Required fields gate readiness, not capture: a backlog task may lack them until it moves to todo.
// Backlog tasks may lack required fields until they move to todo; past backlog they just aren't ready.
const readinessWarning = (missing, status = 'backlog') =>
  `Needs ${missing.join(', ')} ${status === 'backlog' ? 'before it can move to todo' : 'to be ready'}.`;
// What others changed on the task since its holder read it (src/news.js).
const withNews = (answer, news) => (news.length ? { ...answer, changed_by_others: news } : answer);
const withWarnings = (task, warnings) => (warnings.length ? { ...task, warnings: [...(task.warnings ?? []), ...warnings] } : task);

function checkEstimate(estimate, allowed, key) {
  if (estimate === null || estimate === undefined || !allowed.length || allowed.includes(estimate)) return;
  throw new ApiError(400, `estimate ${estimate} is not allowed${key ? ` on ${key}` : ''}; use one of ${allowed.join(', ')}`, { field: 'estimate' });
}

// A section matches when every condition it sets holds: any of its labels, the epic (key or title), the type.
function sectionMatches(section, task, epicTitle) {
  const { labels, epic, type } = section.match;
  if (labels && !labels.some((l) => task.labels.some((x) => x.toLowerCase() === l.toLowerCase()))) return false;
  if (type && !type.includes(task.type)) return false;
  if (epic && ![task.epic, epicTitle].some((e) => e && e.toLowerCase() === epic.toLowerCase())) return false;
  return true;
}

const sectionTitle = (sec) =>
  sec.title ??
  `For ${[
    sec.match.labels && `tasks labeled ${sec.match.labels.join(' or ')}`,
    sec.match.type && `${sec.match.type.join('/')} tasks`,
    sec.match.epic && `epic ${sec.match.epic}`,
  ]
    .filter(Boolean)
    .join(', ')}`;

// The runner works on commits, so it needs to know the repo they're in.
function assertRunnerSettings(settings) {
  if (settings.merge_queue && settings.pull_requests) {
    throw new ApiError(400, 'Accepted work is either merged by the runner (merge_queue) or becomes a pull request (pull_requests): switch one of them off');
  }
  if ((settings.verification || landsLater(settings)) && !hasRepo(settings)) {
    throw new ApiError(400, `${settings.merge_queue ? 'merge_queue' : settings.pull_requests ? 'pull_requests' : 'verification'} needs repo_path (or repo_source: "runner"): the runner checks out commits from the project's repo`);
  }
  // Without one the runner would have nothing to run, and "verified" would mean nothing.
  if (settings.verification && !settings.checks.some((c) => c.required || c.required_when_paths?.length)) {
    throw new ApiError(400, 'verification needs at least one check that is required (required: true, or required_when_paths): those are what the runner runs');
  }
}

// Whether the board can read the project's code, from its own disk or through a runner.
const hasRepo = (settings) => settings.repo_source === 'runner' || Boolean(settings.repo_path);

function readSettings(row) {
  const stored = JSON.parse(row.settings ?? '{}');
  return Object.fromEntries(Object.entries(SETTINGS).map(([key, spec]) => [key, stored[key] ?? structuredClone(spec.default)]));
}

// Checks reported in a handoff: [{name, passed, output_tail?}].
function normCheckResults(value) {
  return list(value, 'checks', 50).map((raw, i) => {
    const r = obj(raw, `checks[${i}]`);
    if (typeof r.passed !== 'boolean') throw new ApiError(400, `checks[${i}].passed must be true or false`);
    const tail = text(r.output_tail, `checks[${i}].output_tail`, { max: 100000 });
    return {
      name: text(r.name, `checks[${i}].name`, { max: 100, required: true }),
      passed: r.passed,
      ...(tail && { output_tail: tail.slice(-4000) }),
    };
  });
}

// Asked of work that changed page files and has no picture from whoever submitted it. Kept word for word, so that it can be taken out
// of the stored handoff once the picture is there.
const lookWarning = (key) =>
  `If this changes what people see, open the page, look at it, and attach a picture of the changed part (POST /api/tasks/${key}/attachments?filename=NAME), or say in a comment why not.`;

// Which configured checks the handoff should have reported, and what it's missing.
function checkWarnings(checks, results, files) {
  const warnings = [];
  const warned = new Set();
  for (const c of checks) {
    const byPath = c.required_when_paths?.length ? files.filter((f) => matchesAny(f, c.required_when_paths)) : [];
    if (!c.required && !byPath.length) continue;
    const why = c.required ? 'required' : `required because you changed ${byPath.slice(0, 3).join(', ')}${byPath.length > 3 ? ', …' : ''}`;
    const r = results.find((x) => x.name.toLowerCase() === c.name.toLowerCase());
    if (!r) warnings.push(`Check "${c.name}" (${why}) was not reported. Run \`${c.command}\` and include the result in checks.`);
    else if (!r.passed) {
      warnings.push(`Check "${c.name}" (${why}) failed.`);
      warned.add(r.name.toLowerCase());
    }
  }
  // A failure is worth the reviewer's eye whether or not the project asked for that check.
  for (const r of results) {
    if (!r.passed && !warned.has(r.name.toLowerCase())) warnings.push(`Check "${r.name}" failed.`);
  }
  return warnings;
}

const humanItemError = (key, c) =>
  new ApiError(
    403,
    `"${c.text}" on ${key} is a Director criterion (owner: human): only the human can tick, untick, reassign or remove it. ` +
      'Do the work toward it and say in your submit summary how the Director can check it.',
    { owner: 'human', criterion: c.text },
  );

// Agents may add criteria (including Director ones) but never change the state of a Director item.
function assertAgentCriteriaChange(key, before, after) {
  const next = new Map(after.map((c) => [c.text, c]));
  for (const p of before) {
    if (p.owner !== 'human') continue;
    const c = next.get(p.text);
    if (!c || c.owner !== 'human' || c.done !== p.done || (c.evidence ?? null) !== (p.evidence ?? null)) throw humanItemError(key, p);
  }
  // No ticked Director item may appear unless it was already a ticked Director item (e.g. by flipping a ticked agent item's owner).
  const prev = new Map(before.map((c) => [c.text, c]));
  for (const c of after) {
    const p = prev.get(c.text);
    if (c.owner === 'human' && c.done && !(p?.owner === 'human' && p.done)) throw humanItemError(key, c);
    if (c.owner === 'human' && c.evidence && !(p?.owner === 'human' && p.evidence === c.evidence)) throw humanItemError(key, c);
  }
}

// On create, an agent may add Director criteria and prerequisites, but not already ticked ones
// (or ones carrying evidence: that's the Director's to judge).
const directorOnly = (what) => new ApiError(403, `Only the Director can ${what} (from the board). To propose it, ask_director on your task.`);

// Labels that unlock a protected path ("golden-change"): adding one lifts a guard, so only the Director may.
// A hands-off project has no such guard (its protected paths are open to agents), so there they are plain labels.
const unlockLabels = (settings) => new Set(settings.hands_off ? [] : settings.protected_paths.map((r) => r.unlock_label).filter(Boolean));

const hasUnlockLabel = (rule, labels) => Boolean(rule.unlock_label && labels.includes(rule.unlock_label));

// Whether a task with these labels may change the files a protected_paths rule covers. In a hands-off project
// it always may, since nobody is there to hand out the label; the handoff names the files for the reviewer.
const pathUnlocked = (rule, labels, settings) => settings.hands_off || hasUnlockLabel(rule, labels);

// Where a task is worked on when accepted work goes through the merge queue: its own branch, checked out in
// its own folder, so agents working at the same time never touch each other's files. The folder is inside
// the repo (some agents may only write there) and ignored through .git/info/exclude, not a commit.
// repo: null when it's in the agent's own clone, wherever that is: then create finds the clone from where it is run.
// host: where its pull request is opened once it is accepted, if it is.
function taskWorkspace(repo, base, key, host = null) {
  const branch = taskBranch(key);
  const inside = `.kanban/worktrees/${key}`;
  const dir = repo ? `${repo}/${inside}` : inside;
  // $TOP has to be in double quotes. What follows it is a task key, so there is nothing in it to escape.
  const at = (rest) => (repo ? shellQuote(`${repo}${rest}`) : `"$TOP${rest}"`);
  const git = `git -C ${at('')}`;
  const exclude = `"$(${git} rev-parse --path-format=absolute --git-common-dir)/info/exclude"`;
  return {
    branch,
    path: dir,
    create: [
      ...(repo ? [] : ['TOP="$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")"']),
      `mkdir -p "$(dirname ${exclude})"`,
      `{ grep -qxF .kanban/ ${exclude} 2>/dev/null || echo .kanban/ >> ${exclude}; }`,
      `${git} worktree prune`,
      // Others' work lands on the git host. Without a network, it starts from what was fetched last.
      ...(host ? [`{ GIT_TERMINAL_PROMPT=0 ${git} fetch -q origin 2>/dev/null || true; }`] : []),
      `{ [ -e ${at(`/${inside}/.git`)} ] || ${git} worktree add ${at(`/${inside}`)} ${shellQuote(branch)} 2>/dev/null || ${git} worktree add ${host ? '--no-track ' : ''}-b ${shellQuote(branch)} ${at(`/${inside}`)} ${shellQuote(base)}; }`,
    ].join(' && '),
    ...(host && { git_host: host }),
    rule: `Work only in ${dir}${repo ? '' : ' of your own clone of the repo'}, on ${branch}: run create${repo ? '' : ' anywhere in the clone'} (safe to repeat; then setup, if there is one), edit and commit there, and submit that branch and commit. ${host ? `Never push, and never commit to ${base}: once your work is accepted, the runner pushes it and opens a ${gitHost(host).pull} on ${gitHost(host).label}` : `Never commit to ${base} or merge into it; the runner merges your work once it is accepted`}.`,
  };
}

// The task fields recheck_context may correct along with acknowledging drift: the ones that say what the work is.
const DRIFT_FIELDS = ['title', 'description', 'criteria', 'context', 'scope', 'depends_on', 'labels', 'estimate'];

// What a briefing tells the holder of a task whose context moved on since it was written, or null.
function driftStep(task, handsOff) {
  const found = [
    task.stale_context && `changed since the task was written: ${task.stale_context.map((c) => c.path).join(', ')}`,
    task.missing_context && `not on ${task.repo?.base_branch ?? 'the base branch'}, which is fine only if this task or an earlier one creates it: ${task.missing_context.join(', ')}`,
    task.dangling_references && `rule IDs their doc no longer has: ${task.dangling_references.map((r) => r.id).join(', ')}`,
  ].filter(Boolean);
  if (!found.length) return null;
  return (
    `This task's context has drifted (${found.join('; ')}). Before you build, read what changed and compare it with the task. ` +
    'Then call recheck_context with a note saying what drifted, and update: {description, criteria, context, scope, ...} for anything the task now gets wrong. ' +
    (handsOff
      ? 'This is a hands-off project: decide it yourself, nothing here waits for the Director.'
      : 'If the drift changes what the Director asked for, ask_director instead of rewriting it.')
  );
}

// What the board can't tell about a task while nothing can read its code, in words, or null when there was nothing to look up.
function skippedChecks(row, settings, ...more) {
  const out = [
    JSON.parse(row.context).some(contextPath) && 'whether its context files exist and have changed',
    settings.reference_patterns.length && 'the rule IDs it cites',
    ...more,
  ].filter(Boolean);
  return out.length > 2 ? `${out.slice(0, -1).join(', ')}, or ${out.at(-1)}` : out.join(' or ') || null;
}

function assertAgentNewChecklists(criteria, prerequisites) {
  const ticked = criteria.find((c) => c.owner === 'human' && (c.done || c.evidence));
  if (ticked) throw humanItemError('a new task', ticked);
  const done = prerequisites.find((p) => p.done);
  if (done) throw new ApiError(403, `Only the Director can tick prerequisites ("${done.text}"); create it unticked.`);
}

// Appends extracted checklist lines to criteria, skipping texts already present. Only the Director's
// extraction keeps "[x]" on Director items; for agents they come out unticked.
function withExtracted(criteria, lines, role = 'agent') {
  const have = new Set(criteria.map((c) => c.text));
  const fresh = lines
    .map((l) => parseCheckItem(l, 'criteria'))
    .filter((c) => c && !have.has(c.text) && have.add(c.text))
    .map((c) => (role !== 'director' && c.owner === 'human' ? { ...c, done: false } : c));
  return normCriteria([...criteria, ...fresh], criteria);
}

// Moves "- [ ]" lines out of a Markdown description. A heading or bold label that only
// introduced those lines ("**Acceptance:**") goes too. Fenced code is left alone.
function extractChecklist(description) {
  const isLabel = (line) => /^\s*#{1,6}\s+\S/.test(line) || /^\s*\*\*[^*]+\*\*:?\s*$/.test(line);
  const items = [];
  const kept = [];
  const emptied = new Set();
  let fence = false;
  let label = -1;
  for (const line of description.split('\n')) {
    if (/^\s*```/.test(line)) fence = !fence;
    if (!fence && CHECKBOX_LINE_RE.test(line)) {
      items.push(line);
      if (label >= 0) emptied.add(label);
      continue;
    }
    if (!fence && isLabel(line)) label = kept.length;
    kept.push(line);
  }
  const out = kept.filter((line, i) => {
    if (!emptied.has(i)) return true;
    const next = kept.slice(i + 1).find((l) => l.trim());
    return next !== undefined && !isLabel(next);
  });
  return {
    items,
    description: out.join('\n').replace(/\n{3,}/g, '\n\n').trim(),
  };
}

// Context refs: repo paths, docs, URLs an agent should read before starting.
function normContext(value) {
  if (value === undefined) return undefined;
  const refs = [...new Set(lines(value))];
  if (refs.some((r) => r.length > 500)) throw new ApiError(400, 'context entries must be at most 500 characters');
  if (refs.length > 30) throw new ApiError(400, 'at most 30 context entries per task');
  return refs;
}

function normHandoff(input, actor) {
  const files = lines(input.files);
  if (files.length > 300) throw new ApiError(400, 'handoff files: at most 300 entries');
  const media = lines(input.media);
  if (media.length > 30) throw new ApiError(400, 'handoff media: at most 30 entries');
  const untested = text(input.untested, 'untested', { max: 2000 });
  return {
    summary: text(input.summary, 'summary', { max: 20000, required: true }),
    branch: text(input.branch, 'branch', { max: 200 }) || null,
    commit: text(input.commit, 'commit', { max: 100 }) || null,
    files,
    verify: text(input.verify, 'verify', { max: 20000 }) || null,
    // What the builder says it didn't try. "Nothing" is no news.
    ...(untested && !/^(nothing|none|n\/a|no|-)[.!]?$/i.test(untested) && { untested }),
    media,
    submitted_by: actor,
    submitted_at: now(),
  };
}

// Handing work in (review) or finishing it clears the "sent back for rework" flag.
const criteriaSummary = (items) => `${items.filter((c) => c.done).length}/${items.length}`;

const reworkAfter = (row, status) => (['review', 'done'].includes(status) ? 0 : row.rework);

// Work on a task (ticking criteria, submitting, re-checking context, asking on it) is its holder's.
// Unassigned tasks are open; the Director may act on any task.
function assertHolder(row, actor, role = 'agent') {
  if (role === 'director' || !row.assignee || row.assignee === actor) return;
  throw new ApiError(
    403,
    `${taskKey(row)} is held by ${row.assignee}. Pass agent: "${row.assignee}" if that's you, or claim it first.`,
    { assignee: row.assignee },
  );
}

const VERDICT_DIRECTOR_ONLY = "Only the Director can accept or send back work (from the board). Tell the human it's ready.";

// What a handoff flagged for the Director: path-rule violations and failed checks.
function handoffFlags(row) {
  const handoff = row.handoff ? JSON.parse(row.handoff) : {};
  const failed = (handoff.checks ?? []).filter((c) => !c.passed).map((c) => c.name);
  return [
    ...(handoff.violations ?? []).map((v) => v.message),
    ...failed.map((name) => `Check "${name}" failed.`),
    ...(handoff.no_code ? ['It says it changed no files, so nothing was verified or merged.'] : []),
    ...(handoff.ordinary_words ? [wordsNote(handoff.ordinary_words)] : []),
  ];
}

const openDirectorCriteria = (row) => readCriteria(row.criteria).filter((c) => c.owner === 'human' && !c.done).map((c) => c.text);

// One door per status for agents: in_progress through a claim, review through submit_for_review, and
// done through its holder's move once nothing needs the Director (or the Director's verdict).
// Work in review counts as needing the Director only when its handoff flagged a problem.
// In a hands-off project the holder doesn't close its own work: it submits, and done comes
// from the verdict of an agent that didn't submit it (reviewTask) or the Director.
// Nobody changes the status of a task another agent holds. Backlog <-> todo stays open for planning.
function assertAgentStatusChange(row, status, actor, role = 'agent', peer = false) {
  if (role === 'director' || status === row.status) return;
  const key = taskKey(row);
  if (peer && status === 'done' && row.status === 'review' && row.assignee && row.assignee !== actor) {
    throw new ApiError(409, `Give your verdict on ${key} with review_task (accept or changes): it records the review.`);
  }
  assertHolder(row, actor);
  if (status === 'in_progress') {
    throw new ApiError(409, `Claim it instead (claim_task ${key}): a claim checks its dependencies, prerequisites and Director questions.`);
  }
  if (status === 'review') throw new ApiError(409, `Use submit_for_review to put ${key} in review: it records the handoff and runs the checks.`);
  if (status === 'done') {
    if (row.status === 'review' && !peer) {
      const flagged = handoffFlags(row);
      if (flagged.length) throw new ApiError(403, `${VERDICT_DIRECTOR_ONLY} The handoff flagged: ${flagged.join(' ')}`, { flagged });
    }
    if (row.needs_review) {
      throw new ApiError(403, `The Director wants to review ${key}. Submit it with submit_for_review; the Director accepts it from the board.`);
    }
    if (peer) {
      throw new ApiError(
        403,
        row.status === 'review'
          ? `${key} is waiting for its review: another agent accepts it (review_task), not the agent that submitted it.`
          : `${key} needs a review by another agent. Submit it with submit_for_review; another agent accepts it (review_task).`,
      );
    }
    if (!row.assignee) throw new ApiError(409, `${key} isn't claimed. Claim it first (claim_task ${key}), then move it to done.`);
    const forDirector = openDirectorCriteria(row);
    if (forDirector.length) {
      throw new ApiError(403, `${key} has Director criteria the human must check: ${forDirector.join('; ')}. Submit it with submit_for_review.`, {
        awaiting_director: forDirector,
      });
    }
    const unchecked = readCriteria(row.criteria).filter((c) => c.owner !== 'human' && !c.done).map((c) => c.text);
    if (unchecked.length) {
      throw new ApiError(
        409,
        `Tick ${key}'s criteria with evidence first (check_criteria): ${unchecked.join('; ')}. If one can't be met, submit_for_review and say why.`,
        { unchecked_criteria: unchecked },
      );
    }
  }
}

// New tasks get the same doors: agents create (or import) them in backlog or todo, then claim and submit them.
function assertAgentCreateStatus(status, role = 'agent') {
  if (role === 'director' || status === 'backlog' || status === 'todo') return;
  if (status === 'in_progress') {
    throw new ApiError(409, 'Claim it instead: create it in todo, then claim_task it (a claim checks its dependencies, prerequisites and Director questions).');
  }
  if (status === 'review') throw new ApiError(409, 'Use submit_for_review to put a task in review: create it in todo, claim it, then submit it with its handoff.');
  throw new ApiError(403, 'Only the Director can create a task in done. Create it in backlog or todo; the Director accepts finished work from the board.');
}

// Validates an attachment like the upload endpoint does: allowed type, not empty, at most 20 MB.
function checkAttachment({ filename, mime, data }, label = null) {
  const at = label ? `${label}: ` : '';
  const type = String(mime ?? '').split(';')[0].trim().toLowerCase();
  if (!ATTACHMENT_TYPES.includes(type)) {
    throw new ApiError(415, `${at}Unsupported attachment type "${type || '(none)'}". Allowed: ${ATTACHMENT_TYPES.join(', ')}`);
  }
  if (!data?.length) throw new ApiError(400, `${at}Attachment is empty`);
  if (data.length > MAX_ATTACHMENT_BYTES) throw new ApiError(413, `${at}Attachments must be at most ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB`);
  const ext = type.split('/')[1].replace('quicktime', 'mov').replace('plain', 'txt').replace('jpeg', 'jpg');
  const name =
    String(filename ?? '')
      .split(/[\\/]/)
      .pop()
      .replace(/[\u0000-\u001f"]/g, '')
      .trim()
      .slice(0, 200) || `attachment.${ext}`;
  return { name, type, data };
}

function clampInt(value, min, max, fallback) {
  const n = Number.parseInt(value, 10);
  if (Number.isNaN(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function statusTimestamps(prev, status, ts) {
  const started = ['in_progress', 'review', 'done'].includes(status);
  return {
    started_at: prev.started_at ?? (started ? ts : null),
    completed_at: status === 'done' ? (prev.status === 'done' ? prev.completed_at : ts) : null,
  };
}

// Whose agent did it, for entries made with a token.
const ACTIVITY_OWNER = 'CASE WHEN a.token_id IS NOT NULL THEN (SELECT username FROM users WHERE id = a.user_id) END AS owner';

function formatActivity(row) {
  return {
    id: row.id,
    project: row.project_key,
    task: row.task_key,
    actor: row.actor,
    ...(row.owner && { owner: row.owner }),
    action: row.action,
    detail: JSON.parse(row.detail),
    created_at: row.created_at,
  };
}

const DEFAULT_LOOP_CONFIG = {
  // goal: work toward the goal, then stop. lead: work from the project's brief, and never stop by itself (lead.js).
  mode: 'goal',
  // Turns a lead spends on looking for evidence before it chooses. Two of three are research. 0: only what others find.
  look_turns: 3,
  // What a lead may use per budget_period (day or week). It rests until the next one starts. 0: no limit.
  budget_minutes: 0,
  budget_tokens: 0,
  budget_cost_usd: 0,
  budget_period: 'day',
  // Whose days those are, and the days of the daily update: a name like Europe/Berlin. '': where the board runs, which is UTC in Docker.
  time_zone: '',
  max_iterations: 100,
  max_review_rounds: 3,
  auto_triage_backlog: true,
  allow_task_generation: true,
  claim_ttl_minutes: 30,
  require_completion_signoff: true,
  // Budgets for the whole run and for each task; 0 means no limit. Tokens and cost only count what's
  // reported (the bridge reports every turn; interactive sessions can't).
  max_tokens: 0,
  max_cost_usd: 0,
  max_minutes: 0,
  task_max_tokens: 0,
  task_max_cost_usd: 0,
  // Pause after this long with nothing anyone in the loop could do. 0 waits forever.
  stuck_minutes: 30,
  // Give tasks to the agent with the best record on that kind of work, once there is a record.
  routing: true,
};
const LOOP_LIMITS = {
  look_turns: { max: 12, integer: true },
  budget_minutes: { max: 60 * 24 * 7 * 20 },
  budget_tokens: { max: 1e12, integer: true },
  budget_cost_usd: { max: 1e6 },
  max_iterations: { min: 1, max: 10000, integer: true },
  max_review_rounds: { max: 50, integer: true },
  claim_ttl_minutes: { max: 60 * 24 * 30 },
  max_tokens: { max: 1e12, integer: true },
  max_cost_usd: { max: 1e6 },
  max_minutes: { max: 60 * 24 * 90 },
  task_max_tokens: { max: 1e12, integer: true },
  task_max_cost_usd: { max: 1e6 },
  stuck_minutes: { max: 60 * 24 * 7 },
};

// A task that keeps failing goes back to a planner this many times before it's shelved.
const MAX_REPLANS = 2;
// Times a task may be claimed and handed back unsubmitted before a planner looks at it.
const MAX_HANDED_BACK = 3;
// Planning turns in a row that change nothing before the loop pauses instead of planning again.
const MAX_IDLE_PLANS = 3;
// How long work is held for a better-placed agent (a fresh pair of eyes, another provider) before anyone gets it.
const PREFERENCE_MS = 10 * 60_000;
// An agent that nobody has heard from for so long is gone, as far as rework is concerned. Its program sends a sign of life a minute.
const GONE_MS = 10 * 60_000;
// How long a lead's others wait for a look or a check that only an agent that is away could take. The first tries of an agent that doesn't know
// when it can work again fit in (30 minutes at most). A usage limit of five hours doesn't, nor one of a week.
const LONG_AWAY_MS = 60 * 60_000;
// The comment that sendBack writes: its heading, the round and the feedback.
const SENT_BACK = /^\*\*((?:Changes requested|Sent back by the runner|Sent back by the review of round |Closed on )[^*\n]*)\*\* \(review round (\d+)\)\n\n([\s\S]*)$/;
// How much of it a turn that takes over rework repeats. The task has all of it.
const MAX_REWORK_FEEDBACK = 8_000;
// The longest a loop_next_turn call is held, and how often the next step is worked out again meanwhile: a claim that expires and a
// rest that ends wake nobody, and the agent in the call counts as here (seen) only when its step is worked out.
const LOOP_WAIT_MAX_S = 240;
const LOOP_RECHECK_MS = 25_000;

// had: the participants until now. An entry that doesn't say which CLI and model it is for keeps those of its name.
function normParticipants(value, had = []) {
  if (value === undefined) return undefined;
  const raw = list(value, 'participants', 20);
  const seen = new Set();
  const out = [];
  for (const [i, entry] of raw.entries()) {
    const item = typeof entry === 'string' ? { agent: entry } : obj(entry, `participants[${i}]`);
    const name = agentName(item.agent);
    if (!name || name === 'anonymous') throw new ApiError(400, `participants[${i}].agent is required`);
    const key = name.toLowerCase();
    if (seen.has(key)) throw new ApiError(400, `participants: duplicate agent "${name}"`);
    seen.add(key);
    const rolesRaw = item.roles === undefined ? USUAL_ROLES : csv(item.roles);
    const roles = [...new Set(rolesRaw.map((r) => oneOf(r, LOOP_ROLES, `participants[${i}].roles`)))];
    if (!roles.length) throw new ApiError(400, `participants[${i}].roles must include at least one of: ${LOOP_ROLES.join(', ')}`);
    const before = had.find((p) => same(p.agent, name));
    const seat = normSeat(item, before, `participants[${i}]`);
    const kept = seat.cli && seat.cli === before?.cli && item.provider === undefined ? before.provider : null;
    const provider = normProvider(item.provider, `participants[${i}].provider`) ?? kept;
    out.push({ agent: name, roles, ...(provider && { provider }), ...seat });
  }
  return out;
}

function normLoopConfig(input = {}, current = DEFAULT_LOOP_CONFIG) {
  const next = { ...DEFAULT_LOOP_CONFIG, ...current };
  for (const [field, limits] of Object.entries(LOOP_LIMITS)) next[field] = num(input[field], field, { ...limits, fallback: next[field] });
  if (input.mode !== undefined) next.mode = oneOf(input.mode, LOOP_MODES, 'mode');
  if (input.budget_period !== undefined) next.budget_period = oneOf(input.budget_period, PERIODS, 'budget_period');
  if (input.time_zone !== undefined) {
    next.time_zone = text(input.time_zone, 'time_zone', { max: 60 }) || '';
    if (next.time_zone && !isZone(next.time_zone)) throw new ApiError(400, `time_zone: "${next.time_zone}" isn't a time zone. Give a name like Europe/Berlin`);
  }
  for (const field of ['auto_triage_backlog', 'allow_task_generation', 'require_completion_signoff', 'routing']) {
    if (input[field] !== undefined) next[field] = input[field] === true || input[field] === 'true';
  }
  return next;
}

const LOOP_VERIFY_VERDICTS = {
  accept: 'accept',
  accepted: 'accept',
  approve: 'accept',
  approved: 'accept',
  reject: 'reject',
  rejected: 'reject',
  changes: 'reject',
  changes_requested: 'reject',
};

// What a reviewer is asked to do, given what the runner has already settled.
// Where merged work is, for turns that look at all of it. With pull requests nobody has to have pulled.
function mergedWork({ pull_requests: host, base_branch: base }) {
  if (!host) return '';
  const branch = base ? `\`origin/${base.replace(/^origin\//, '')}\`` : "origin's base branch";
  return `Merged work is on ${branch}, as it is on ${gitHost(host).label}: run \`git fetch origin\` if your clone is behind, and judge that, not what happens to be checked out. `;
}

// What sent a task back last, as sendBack wrote it in the comments: {heading, round, by, at, feedback}. by is "runner" for its checks, its
// merges and what it saw on the git host. outside: {host, url} when it quotes people there. null if it never was.
function lastSendBack(comments) {
  for (const c of comments.toReversed()) {
    const [, heading, round, feedback] = SENT_BACK.exec(c.body) ?? [];
    if (!heading) continue;
    const cut = feedback.length > MAX_REWORK_FEEDBACK;
    return {
      heading,
      round: Number(round),
      by: c.author,
      at: c.created_at,
      feedback: cut ? `${feedback.slice(0, MAX_REWORK_FEEDBACK).trimEnd()} […]\n\n(Cut here. The comment on the task has all of it.)` : feedback,
      ...(c.outside && { outside: c.outside }),
    };
  }
  return null;
}

// For an agent that takes over rework: who built it, why it isn't theirs now, and what there is to go on.
function reworkFrom(task, { previousAuthor: author, builders, why }) {
  const h = task.handoff ?? {};
  const branch = h.branch ?? task.workspace?.branch;
  const commit = h.commit_sha ?? h.commit;
  return {
    author,
    builders,
    why,
    ...(branch && { branch }),
    ...(commit && { commit }),
    review: lastSendBack(task.comments),
    handoff: task.handoff
      ? { submitted_by: h.submitted_by, summary: h.summary, ...(h.commit_sha && { commit_sha: h.commit_sha }), ...(h.branch && { branch: h.branch }) }
      : null,
  };
}

function takeoverNote({ author, why, branch, commit, review, handoff }) {
  const at = commit?.slice(0, 10);
  const parts = [`${author} built this before (${why}, so you are taking over the rework).`];
  if (branch) parts.push(`Branch: ${branch}${at ? ` (${at})` : ''}.`);
  else if (at) parts.push(`Commit: ${at}.`);
  if (review) parts.push(`What sent it back last: ${review.heading}${review.by === 'runner' ? '' : ` by ${review.by}`} (review round ${review.round}). Fix that, and read what was written since.`);
  else parts.push('The comments say why it was sent back.');
  if (handoff?.summary) parts.push(`Previous handoff by ${handoff.submitted_by ?? author}: read task.handoff.`);
  return parts.join(' ');
}

// Checks the runner runs on a submission: always-required ones, and path-conditional ones.
function runnerChecksFor(settings) {
  return settings.checks.filter((c) => c.required || c.required_when_paths?.length);
}

// Optional checks stay the agent's to run and report (see RunnerJobs.checksFor).
function agentChecksFor(settings) {
  return settings.checks.filter((c) => !c.required && !c.required_when_paths?.length);
}

function formatRunnerChecks(checks) {
  return checks
    .map((c) =>
      c.required
        ? `${c.name} (\`${c.command}\`)`
        : `${c.name} (\`${c.command}\`, when changing ${c.required_when_paths.join(', ')})`,
    )
    .join(', ');
}

function formatAgentChecks(checks) {
  return checks.map((c) => `${c.name} (\`${c.command}\`)`).join(', ');
}

function runnerChecksText(checks) {
  return `The runner runs ${formatRunnerChecks(checks)} on what you submit, in a clean checkout, and sends it straight back if a check fails.`;
}

function optionalChecksClause(optional) {
  if (!optional.length) return '';
  return ` and ${formatAgentChecks(optional)} (the runner doesn't run ${optional.length === 1 ? 'it' : 'them'})`;
}

// quick: {name, seconds} of those that take the runner so little time that they are worth running first (RunnerJobs.quickOnes).
function quickChecksText(checks, quick = []) {
  const each = checks.flatMap((c) => {
    const took = quick.find((q) => q.name === c.name);
    return took ? [`${c.name} (\`${c.command}\`, ${took.seconds} s${c.required ? '' : `, when changing ${c.required_when_paths.join(', ')}`})`] : [];
  });
  return each.length === 0 ? '' : ` Before you hand it in, also run the required checks that are quick in the runner: ${each.join(', ')}.`;
}

function runnerChecksNote(checks, optional, quick) {
  return `${runnerChecksText(checks)} Run only the tests that cover your change${optionalChecksClause(optional)}, commit, and submit with that commit.${quickChecksText(checks, quick)}`;
}

function reviewInstructions(task) {
  const h = task.handoff ?? {};
  const ran = h.proof?.checks?.map((c) => c.name) ?? [];
  const unsteady = (h.proof?.checks ?? []).filter((c) => c.failed_beside_others).map((c) => c.name);
  const thinner = (h.test_changes ?? []).filter((t) => t.deleted || t.removed > t.added).map((t) => t.file);
  return (
    `Review ${task.key} (submitted by ${h.submitted_by ?? task.assignee}). ` +
    (h.pushed ? `If your clone lacks its commit, run \`git fetch origin ${h.pushed.branch}\` first. Read and test ${h.pushed.commit.slice(0, 10)}. ` : '') +
    (task.accepted_work ? `${task.accepted_work.note} ` : '') +
    (ran.length
      ? `The runner already passed ${ran.join(', ')} on ${h.proof.commit.slice(0, 10)} in a clean checkout, so don't rerun the checks. ${task.accepted_work ? '' : "Judge what they can't: does the diff meet every criterion, is it the right change, and would the tests fail if it broke? "}`
      : h.proof
        ? `No required check covers the files it changed, so the runner ran nothing. ${task.accepted_work ? 'Run whatever applies to what changed yourself. ' : 'Inspect the diff, criteria evidence and verify steps, and run whatever applies yourself. '}`
        : task.accepted_work
          ? 'Run the project checks. '
          : 'Inspect the handoff, diff, criteria evidence, verify steps, and run the project checks. ') +
    (unsteady.length
      ? `${unsteady.join(', ')} failed first, while other checks ran beside it, and passed alone. Mostly two of them wanted the same port or the computer was busy, but look whether something in this change can race. `
      : '') +
    (h.no_code ? 'It says no files changed, so nothing was checked: make sure that is right for this task. ' : '') +
    (h.ordinary_words ? `${wordsNote(h.ordinary_words)} Look at each place in the files and commit messages. Accept it only if none of them means that project, and say in the feedback that you looked. ` : '') +
    (thinner.length ? `It removes more test code than it adds (${thinner.slice(0, 5).join(', ')}): make sure no check was weakened to pass. ` : '') +
    ((h.files ?? []).some(isPageFile)
      ? "If this changes what people see, open the submitter's images (get_attachment) and judge the look from them, or say in the feedback that there is none. "
      : '') +
    (h.protected_changes ? `It changed protected files (${h.protected_changes.flatMap((c) => c.files).join(', ')}). This project allows that: check each change was needed and is right. ` : '') +
    `Then call review_task (task: "${task.key}", verdict: "accept" or "changes", feedback: "..."). ` +
    'If the feedback holds for other tasks too, add it as a one-sentence rule in lesson.'
  );
}

const plain = (row) => ({ ...row });
const decisionId = (n) => `D-${String(n).padStart(3, '0')}`;

export class Kanban {
  constructor(db, { onChange = () => {}, waitForChange = () => Promise.resolve(null) } = {}) {
    this.db = db;
    this.onChange = onChange;
    this.waitForChange = waitForChange;
    this.stmts = new Map();
    this.beats = new Heard(this);
    this.news = new TaskNews(this);
    this.jobs = new RunnerJobs(this);
    this.pulls = new PullFollower(this);
    this.scores = new Scores(this);
    this.exams = new Exams(this);
    this.lessons = new Lessons(this);
    this.lead = new Lead(this);
    this.leadTeam = new LeadTeam(this);
    this.staffing = new Staffing(this);
    this.findings = new Findings(this);
    this.history = new History(this);
    this.bets = new Bets(this);
    this.looks = new Looks(this);
    this.rests = new Rests(this);
    this.results = new Results(this);
    this.rounds = new Rounds(this);
    this.updates = new Updates(this);
    this.mails = new Mails(this);
    this.deliveries = new Deliveries(this);
    this.firstCheck = new FirstCheck(this);
    this.ordinaryWords = new OrdinaryWords(this);
    this.runs = new LoopRuns(this);
    this.teams = new Teams(this);
    this.tokens = new Tokens(this);
    this.access = new Access(this);
    this.reviewers = new Reviewers(this, DIRECTOR_NAMES);
    this.reads = new RunnerReads(this);
    this.finishing = new Set(); // projects whose skipped checks are being made up for
    this.reads.onRunner = (projects) => this.catchUp(projects);
    this.awake = new Awake({ from: this.lastSign(), naps: savedNaps((sql) => this.q(sql)), onNap: (nap) => this.slept(nap) });
  }

  // When the board was last seen running, before it was started now: the latest thing written down that happens again and again.
  lastSign() {
    const { at } = this.q("SELECT MAX(at) AS at FROM (SELECT MAX(created_at) AS at FROM activity UNION ALL SELECT MAX(last_seen_at) FROM runners UNION ALL SELECT MAX(seen_at) FROM lead_turns UNION ALL SELECT value FROM board_settings WHERE key = 'awake_at')").get();
    const { heard } = this.q('SELECT MAX(at) AS heard FROM heard').get();
    return Math.max(at ? Date.parse(at) : 0, heard ?? 0) || null;
  }

  // The board starts serving. What was handed out before it stopped wasn't worked on by anybody that it could hear.
  begin() {
    if (this.awake.off) this.slept(this.awake.off);
  }

  // The board stops serving, and says when, so that the next start knows from when on it was away.
  end() {
    this.awake.stop();
    // It may have been woken only to be stopped.
    this.awake.look();
    this.wasAwake(Date.now());
  }

  wasAwake(at) {
    this.q("INSERT INTO board_settings (key, value) VALUES ('awake_at', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(new Date(at).toISOString());
  }

  // The machine slept: that time belongs to nobody's turn, and to no run.
  slept({ from, to }) {
    // from is when the board last looked, so something can have begun after it and before the sleep.
    this.q("UPDATE project_loops SET active_ms = active_ms - MAX(0, ? - MAX(?, unixepoch(resumed_at, 'subsec') * 1000)) WHERE status = 'running' AND resumed_at IS NOT NULL").run(to, from);
    this.rests.slept({ from, to });
    saveNap((sql) => this.q(sql), { from, to });
    // Otherwise a start soon after this would take the same time off once more.
    this.wasAwake(to);
  }

  // ---------------------------------------------------------------- helpers

  q(sql) {
    let stmt = this.stmts.get(sql);
    if (!stmt) {
      stmt = this.db.prepare(sql);
      this.stmts.set(sql, stmt);
    }
    return stmt;
  }

  // Public mutating methods wrap their work in exactly one tx; helpers never open one.
  tx(fn) {
    // Before it begins: a sleep that is noticed in here would be forgotten if this is refused.
    this.awake?.look();
    // A request can wait, or check a repo, before it writes. If its token was revoked by then, it no longer may.
    if (wasCutOff()) throw new ApiError(401, 'Not saved: your access ended while this request was being answered');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      err?.afterRollback?.(); // All that stays of a refusal: that the agent was told why.
      throw err;
    }
  }

  // team: whose it is, for who may hear of it. Only a project that is gone by now needs it given.
  emit(type, project, task = null, extra = {}, team = this.q('SELECT team_id FROM projects WHERE key = ?').get(project)?.team_id ?? null) {
    this.onChange({ type, project, task, ...extra }, team);
  }

  log(projectId, taskId, key, actor, action, detail = {}) {
    // What the board did by itself during someone's request ("system") isn't theirs.
    const caller = currentCaller();
    const who = caller && same(baseName(actor), caller.name ?? caller.user.username) ? caller : null;
    this.q(
      'INSERT INTO activity (project_id, task_id, task_key, actor, action, detail, created_at, user_id, token_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(projectId, taskId, key, actor, action, JSON.stringify(detail), now(), who?.user.id ?? null, who?.token_id ?? null);
  }

  // --------------------------------------------------------------- projects

  // This and the other lookups by a caller's reference (taskRow, milestoneRow, sprintRow, attachmentRow, questionRow) are where
  // team boards keep teams apart: what is another team's isn't found.
  hasProject(key) {
    const row = this.q('SELECT id FROM projects WHERE key = ?').get(key);
    return Boolean(row) && this.access.admits(row.id);
  }

  projectRow(key) {
    const row = this.q('SELECT * FROM projects WHERE key = ?').get(String(key ?? '').trim().toUpperCase());
    if (!row || !this.access.admits(row.id)) throw new ApiError(404, `Project not found: ${key}`);
    return row;
  }

  formatProject(row) {
    const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
    for (const c of this.q('SELECT status, COUNT(*) AS n FROM tasks WHERE project_id = ? GROUP BY status').all(row.id)) {
      counts[c.status] = c.n;
    }
    return {
      id: row.id,
      key: row.key,
      name: row.name,
      description: row.description,
      agent_brief: row.agent_brief,
      ...(this.teams.mode() === 'team' && { team: { id: row.team_id, name: this.teams.row(row.team_id).name } }),
      ...readSettings(row),
      task_counts: counts,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  listProjects() {
    return this.db.prepare(`SELECT * FROM projects WHERE ${this.access.within('team_id')} ORDER BY name COLLATE NOCASE`).all().map((r) => this.formatProject(r));
  }

  getProject(key) {
    return this.formatProject(this.projectRow(key));
  }

  // Refuses a repo_path that isn't the top of a git work tree.
  async assertRepoPath(value) {
    const p = text(value, 'repo_path', { max: 1000 });
    if (!p) return;
    let top;
    try {
      top = await new GitReader(p).validate();
    } catch (err) {
      throw new ApiError(400, err.message);
    }
    // A folder inside the repo would make path lookups (log -- path, show rev:path) disagree.
    if (fs.realpathSync(p) !== fs.realpathSync(top)) {
      throw new ApiError(400, `repo_path must be the top of the repository (${top}), not a folder inside it`);
    }
  }

  // On a team board input.team says which team will own it, if the caller is an admin of several. `team` is for callers inside
  // the board; a personal board's input doesn't get to pick.
  async createProject(input, actor, { team, role = 'agent' } = {}) {
    if (role !== 'director') {
      if (input.deliver_command) throw directorOnly('let a project bring its work to users by itself (deliver_command)');
      if (input.main_branch) throw directorOnly('say which branch finished rounds go to (main_branch)');
      if (input.ordinary_words?.length) throw directorOnly('say which names of other projects are only words here (ordinary_words)');
    }
    const teamId = this.access.limited ? this.access.teamForNewProject(input.team) : this.teams.forNewProject(team);
    if (input.repo_path) await this.assertRepoPath(input.repo_path);
    const key = String(input.key ?? '').trim().toUpperCase();
    if (!/^[A-Z][A-Z0-9]{1,9}$/.test(key)) {
      throw new ApiError(400, 'Project key must be 2-10 characters: a letter followed by letters or digits (e.g. "APP")');
    }
    const name = text(input.name, 'name', { max: 200 }) || key;
    const description = text(input.description, 'description', { max: 20000 }) ?? '';
    const brief = text(input.agent_brief, 'agent_brief', { max: 20000 }) ?? '';
    const settings = this.settingsPatch({}, input);
    assertRunnerSettings(settings);
    const project = this.tx(() => {
      if (this.q('SELECT 1 FROM projects WHERE key = ?').get(key)) {
        throw new ApiError(409, `Project ${key} already exists`);
      }
      const ts = now();
      const { lastInsertRowid } = this.q(
        'INSERT INTO projects (team_id, key, name, description, agent_brief, settings, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(teamId, key, name, description, brief, JSON.stringify(settings), ts, ts);
      this.log(Number(lastInsertRowid), null, null, actor, 'project_created', { name });
      return this.getProject(key);
    });
    this.emit('project.created', key);
    return project;
  }

  async updateProject(key, patch, actor, { role = 'agent' } = {}) {
    if (role !== 'director') throw directorOnly('change project settings');
    this.projectRow(key);
    if (patch.repo_path) await this.assertRepoPath(patch.repo_path);
    const project = this.tx(() => {
      const row = this.projectRow(key);
      const name = patch.name === undefined ? row.name : text(patch.name, 'name', { max: 200, required: true });
      const description =
        patch.description === undefined ? row.description : (text(patch.description, 'description', { max: 20000 }) ?? '');
      const brief =
        patch.agent_brief === undefined ? row.agent_brief : (text(patch.agent_brief, 'agent_brief', { max: 20000 }) ?? '');
      const before = JSON.parse(row.settings);
      const settings = this.settingsPatch(before, patch, row);
      assertRunnerSettings(settings);
      const changed = Object.keys(SETTINGS).filter((k) => JSON.stringify(settings[k]) !== JSON.stringify(before[k]));
      this.q('UPDATE projects SET name = ?, description = ?, agent_brief = ?, settings = ?, updated_at = ? WHERE id = ?').run(
        name,
        description,
        brief,
        JSON.stringify(settings),
        now(),
        row.id,
      );
      if (before.pull_requests && !settings.pull_requests) this.jobs.stopPushing(row.id);
      if (!before.pull_requests && settings.pull_requests) this.jobs.startPushing(row.id);
      if (before.research_sees_code && !settings.research_sees_code) this.lead.hideCode(row.id);
      // With the defaults: a project that never said anything about merge_rounds has it on.
      if (!roundsOf(this.settingsFor(row.id))) this.rounds.stop(row.id);
      if (Boolean(before.deliver_command) !== Boolean(settings.deliver_command)) this.deliveries.switched(row.id, Boolean(settings.deliver_command));
      this.log(row.id, null, null, actor, 'project_updated', {
        name,
        ...(brief !== row.agent_brief && { brief: 'edited' }),
        ...(changed.length && { settings: changed }),
      });
      return this.getProject(row.key);
    });
    this.emit('project.updated', project.key);
    // Work handed in while its runner was away can be looked at now that the code is somewhere else.
    if (patch.repo_source !== undefined || patch.repo_path !== undefined) this.catchUp([project.key]);
    return project;
  }

  // Validates the settings present in `input` and merges them over `current`. null resets one.
  settingsPatch(current, input, row = null) {
    const next = { ...current };
    for (const [key, spec] of Object.entries(SETTINGS)) {
      if (input[key] === undefined) continue;
      if (input[key] === null) delete next[key];
      else next[key] = spec.norm(input[key], { row, kanban: this });
    }
    return next;
  }

  // Glossary findings for a task's text (and its handoff), or [] when the project has no glossary.
  glossaryFindings(projectId, task) {
    const { glossary } = this.settingsFor(projectId);
    if (!glossary.length) return [];
    const fields = { title: task.title, description: task.description, criteria: (task.criteria ?? []).map((c) => c.text).join('\n') };
    if (task.handoff) Object.assign(fields, { handoff_summary: task.handoff.summary, handoff_verify: task.handoff.verify });
    return lintGlossary(glossary, fields);
  }

  withGlossaryWarnings(task) {
    const findings = this.glossaryFindings(this.projectRow(task.project).id, { ...task, handoff: null });
    return findings.length ? { ...task, warnings: findings.map(glossaryWarning) } : task;
  }

  // Replaces (or merges into) the glossary from CONTEXT.md-style Markdown, pasted or read from the repo.
  async importGlossary(key, { markdown, path: file, mode = 'replace' } = {}, actor, { role = 'agent' } = {}) {
    if (role !== 'director') throw directorOnly('change the glossary');
    const project = this.projectRow(key);
    let source = text(markdown, 'markdown', { max: 500000 });
    if (!source) {
      if (!file) throw new ApiError(400, 'Send markdown (the file content) or path (a file in the project repo)');
      source = await this.repoFile(key, file);
    }
    const parsed = parseGlossary(source);
    if (!parsed.length) throw new ApiError(400, 'No glossary entries found: expected "**Term**:" lines followed by "_Avoid_: word, word" lines');
    const current = readSettings(project).glossary;
    const merged =
      oneOf(mode, ['replace', 'merge'], 'mode') === 'merge'
        ? [...current.filter((g) => !parsed.some((p) => p.term.toLowerCase() === g.term.toLowerCase())), ...parsed]
        : parsed;
    const updated = await this.updateProject(key, { glossary: merged }, actor, { role });
    return { ...updated, imported: parsed.length };
  }

  // What answers questions about the project's code (one per request), or null when the board can't read it. Through a runner,
  // every answer can be a RepoUnavailable instead: whoever asks says what they skipped.
  // by: whose work it is about, if not the caller's own. With several machines, their owner's is asked first.
  repoFor(projectId, by = null) {
    const { repo_path: repoPath, repo_source: source } = this.settingsFor(projectId);
    if (source === 'runner') {
      const owner = by ? this.reviewers.who(projectId, by).owner : currentCaller()?.user?.username;
      return new RunnerRepo(this.reads, this.q('SELECT key FROM projects WHERE id = ?').get(projectId).key, owner ?? null);
    }
    return repoPath ? new GitReader(repoPath) : null;
  }

  // The branch work starts from and is compared with. With pull requests it lands on the git host, so that is origin's copy, as far as
  // it was fetched (the runner does that).
  async baseOf(git, settings) {
    const named = settings.base_branch;
    if (settings.pull_requests && !named?.startsWith('origin/')) {
      for (const name of named ? [named] : ['main', 'master']) if (await git.resolve(`origin/${name}`)) return `origin/${name}`;
    }
    return git.baseRef(named);
  }

  // The baseline entries a task keeps when its context changes: the ones still in its context.
  // New entries are filled in by recordBaselines once the change is saved (git is asynchronous,
  // transactions aren't).
  keptBaseline(context, previous = {}) {
    const out = {};
    for (const ref of context) {
      const p = contextPath(ref);
      if (p && previous[p]) out[p] = previous[p];
    }
    return out;
  }

  // Records the last commit touching each repo-path context entry that has no baseline yet (or
  // every entry, with reset): the point the task was written against. Returns the baseline.
  async recordBaselines(taskId, { reset = false } = {}) {
    const row = this.taskRow(taskId);
    const settings = this.settingsFor(row.project_id);
    const previous = JSON.parse(row.context_baseline);
    const git = this.repoFor(row.project_id);
    if (!git) return previous;
    const paths = [...new Set(JSON.parse(row.context).map(contextPath).filter(Boolean))];
    let out;
    try {
      const rev = await this.baseOf(git, settings);
      const found = await inTurns(paths, (p) => (!reset && previous[p] ? previous[p] : git.lastCommit(p, rev)));
      out = Object.fromEntries(paths.map((p, i) => [p, found[i]]).filter(([, sha]) => sha));
    } catch (err) {
      // Without one, the task's creation is what its docs are compared with.
      if (err instanceof RepoUnavailable) return previous;
      throw err;
    }
    // The context may have been edited while git ran; only write if it's the one we looked at.
    this.q('UPDATE tasks SET context_baseline = ? WHERE id = ? AND context = ?').run(JSON.stringify(out), row.id, row.context);
    return out;
  }

  // Context docs that changed since the task recorded its baseline (or, without one, since it was created),
  // and rule IDs it cites, checked against their source docs.
  async repoInsights(row, git = this.repoFor(row.project_id)) {
    const settings = this.settingsFor(row.project_id);
    if (!git) return {};
    const rev = await this.baseOf(git, settings);
    const baseline = JSON.parse(row.context_baseline);
    const missingContext = [];
    const paths = JSON.parse(row.context).map(contextPath).filter(Boolean);
    const looked = await inTurns(paths, async (p) => {
      if (!(await git.exists(rev, p))) {
        missingContext.push(p);
        return null;
      }
      // A baseline commit the repo no longer has (rewritten history) can't be compared against, so
      // say so and fall back to the task's creation time rather than reporting nothing.
      const missing = Boolean(baseline[p]) && !(await git.resolve(baseline[p]));
      const commits = baseline[p] && !missing ? await git.commitsSince(baseline[p], p, rev) : await git.commitsAfter(row.created_at, p, rev);
      if (!commits.length && !missing) return null;
      return {
        path: p,
        since: missing ? row.created_at : (baseline[p] ?? row.created_at),
        commits_since: commits.slice(0, 20),
        ...(missing && { baseline_missing: baseline[p] }),
      };
    });
    const stale = looked.filter(Boolean);
    missingContext.sort((x, y) => paths.indexOf(x) - paths.indexOf(y));
    const references = [];
    const dangling = [];
    let referenceError = null;
    if (settings.reference_patterns.length) {
      const haystack = [row.title, row.description, ...readCriteria(row.criteria).map((c) => c.text)].join('\n');
      const docs = new Map();
      // Patterns come from project settings, so they run in a worker under a time budget.
      const found = await matchAllSafe(settings.reference_patterns.map((p) => p.regex), haystack);
      if (found.timed_out !== undefined) {
        const { regex } = settings.reference_patterns[found.timed_out];
        referenceError = `Reference pattern ${regex} took longer than ${REGEX_BUDGET_MS} ms and was skipped; simplify it in Project settings.`;
      }
      for (const [i, { source }] of settings.reference_patterns.entries()) {
        const ids = found.matches?.[i] ?? [];
        if (!ids.length) continue;
        if (!docs.has(source)) docs.set(source, await git.showFile(rev, source));
        const doc = docs.get(source);
        const docLines = doc?.split('\n') ?? [];
        for (const id of ids) {
          const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const re = new RegExp(`(^|[^\\w-])${escaped}(?![\\w-])`);
          const at = docLines.findIndex((l) => re.test(l));
          if (at < 0) dangling.push({ id, source, ...(doc === null && { source_missing: true }) });
          else {
            references.push({
              id,
              source,
              line: at + 1,
              excerpt: docLines.slice(Math.max(0, at - 1), at + 3).join('\n').slice(0, 600),
            });
          }
        }
      }
    }
    return {
      ...(missingContext.length && { missing_context: missingContext }),
      ...(stale.length && { stale_context: stale }),
      ...(references.length && { references }),
      ...(dangling.length && { dangling_references: dangling }),
      ...(referenceError && { reference_error: referenceError }),
    };
  }

  // The files that a task is about, as far as the board knows: what was handed in, or else its scope, or else what it says to read and what
  // its text names.
  filesOf(row) {
    const handed = JSON.parse(row.handoff ?? 'null')?.files ?? [];
    const scope = handed.length ? handed : JSON.parse(row.scope);
    if (scope.length) return scope;
    return [...new Set([...JSON.parse(row.context).map(contextPath).filter(Boolean), ...(`${row.title}\n${row.description}`.match(FILES_NAMED) ?? [])])];
  }

  // Problems a worker would hit later, reported to whoever writes the task (warnings, never errors):
  // cited rule IDs their source doc lacks, context paths missing on the base branch, and a scope that
  // reaches into a protected path that is locked for it. Only for projects with repo_path.
  async planningWarnings(taskId) {
    const row = this.taskRow(taskId);
    const settings = this.settingsFor(row.project_id);
    const git = this.repoFor(row.project_id);
    if (!git || row.type === 'epic') return [];
    const out = [];
    let insights = {};
    let base = null;
    try {
      insights = await this.repoInsights(row, git);
      base = await this.baseOf(git, settings);
    } catch (err) {
      if (!(err instanceof RepoUnavailable)) throw err;
      const skipped = skippedChecks(row, settings);
      if (skipped) out.push(`${err.message}, so the board didn't check ${skipped}.`);
    }
    for (const d of insights.dangling_references ?? []) {
      out.push(d.source_missing ? `${d.id}: its source ${d.source} isn't in the repo (reference_patterns).` : `${d.id} isn't in ${d.source} (reference_patterns).`);
    }
    for (const p of insights.missing_context ?? []) {
      out.push(`Context ${p} doesn't exist on ${base} (fine if an earlier task creates it; add it to depends_on).`);
    }
    const labels = JSON.parse(row.labels);
    for (const glob of JSON.parse(row.scope)) {
      for (const rule of settings.protected_paths) {
        if (pathUnlocked(rule, labels, settings) || !globsOverlap(glob, rule.glob)) continue;
        out.push(
          rule.unlock_label
            ? `Scope ${glob} is protected (${rule.glob}); only the Director can add "${rule.unlock_label}". Ask when you start.`
            : `Scope ${glob} reaches ${rule.glob}, which no task may change.`,
        );
      }
    }
    return [...new Set(out)];
  }

  // Where to work and what not to touch: the checkout with its base branch and head, and the protected
  // paths (see pathUnlocked). Each is omitted when its setting is empty.
  async workspaceFor(row, git = this.repoFor(row.project_id)) {
    const settings = this.settingsFor(row.project_id);
    const out = {};
    if (git) {
      let base = settings.base_branch ?? 'main';
      let head = null;
      try {
        base = await this.baseOf(git, settings);
        head = await git.head(base);
      } catch (err) {
        if (!(err instanceof RepoUnavailable)) throw err;
        out.repo_unavailable = `${err.message}, so the board didn't check ${skippedChecks(row, settings, `where ${base} is now`)}. Check that yourself in your clone.`;
      }
      // Through a runner, the folder is that machine's own business: null means your own clone.
      const folder = settings.repo_source === 'runner' ? null : settings.repo_path;
      out.repo = { path: folder, base_branch: base, head: head ? head.sha.slice(0, 10) : null };
      if (landsLater(settings) && row.type !== 'epic') out.workspace = { ...taskWorkspace(folder, base, taskKey(row), settings.pull_requests), ...(settings.setup_command && { setup: settings.setup_command }) };
    }
    if (settings.protected_paths.length) {
      const labels = JSON.parse(row.labels);
      out.protected_paths = settings.protected_paths.map((r) => ({ ...r, unlocked: pathUnlocked(r, labels, settings) }));
    }
    return out;
  }

  // "I re-read the context docs": moves every baseline to the docs' latest commit. With a note and/or an
  // update (DRIFT_FIELDS) it also corrects the task to match the repo and leaves a comment saying what
  // drifted, so whoever picks the task up next can see why it reads differently.
  async recheckContext(ref, input = {}, actor, { role = 'agent' } = {}) {
    const row = this.taskRow(ref);
    assertHolder(row, actor, role);
    const note = text(input.note, 'note', { max: 20000 }) || '';
    const update = input.update === undefined || input.update === null ? {} : obj(input.update, 'update');
    const other = Object.keys(update).filter((f) => !DRIFT_FIELDS.includes(f));
    if (other.length) throw new ApiError(400, `update can't set ${other.join(', ')} here; it takes ${DRIFT_FIELDS.join(', ')}. Use update_task for the rest.`);
    const updating = Object.keys(update).length > 0;
    if (!hasRepo(this.settingsFor(row.project_id)) && !note && !updating) {
      throw new ApiError(400, `${row.project_key} has no repo_path, so there is nothing to re-check. To record drift you found yourself, pass note and/or update`);
    }
    let skipped = null;
    const { stale_context: stale = [] } = await this.repoInsights(row).catch((err) => {
      // What the agent found itself can still be written down.
      if (!(err instanceof RepoUnavailable) || (!note && !updating)) throw err;
      skipped = `${err.message}, so the docs still count as changed. Call recheck_context again once it is.`;
      return {};
    });

    // Git ran in between, so the claim may have moved. The update comes first: if it is refused, nothing is acknowledged.
    const before = this.taskRow(row.id);
    assertHolder(before, actor, role);
    const was = this.formatTask(before);
    const updated = updating ? await this.updateTask(row.id, update, actor, { role }) : null;
    const changed = updated ? DRIFT_FIELDS.filter((f) => JSON.stringify(was[f]) !== JSON.stringify(updated[f])) : [];
    const baseline = await this.recordBaselines(row.id, { reset: true });

    const news = [...(updated?.changed_by_others ?? [])];
    this.tx(() => {
      const ts = now();
      news.push(...this.news.take(this.taskRow(row.id), actor, role));
      this.q('UPDATE tasks SET updated_at = ? WHERE id = ?').run(ts, row.id);
      this.log(row.project_id, row.id, taskKey(row), actor, 'context_rechecked', {
        paths: Object.keys(baseline),
        ...(changed.length && { updated: changed }),
        ...(note && { note: note.slice(0, 300) }),
      });
      if (!note && !changed.length) return;
      const lines = stale.map((c) => {
        const n = c.commits_since.length;
        return `- \`${c.path}\`: ${n >= 20 ? '20 or more' : n} commit${n === 1 ? '' : 's'}${baseline[c.path] ? `, up to ${baseline[c.path].slice(0, 7)}` : ', no longer in this task\'s context'}`;
      });
      const parts = ['**Context drift acknowledged**', note, lines.join('\n'), changed.length ? `Updated: ${changed.join(', ')}.` : 'The task itself is unchanged.'];
      this.insertComment(row, parts.filter(Boolean).join('\n\n'), actor, ts);
    });
    const task = await this.getTask(row.id);
    this.emit('task.updated', task.project, task.key);
    // What is still off (a missing file, a rule ID its doc lacks) comes back as warnings.
    return withNews(withWarnings(task, [...(skipped ? [skipped] : []), ...(updated ? (updated.warnings ?? []) : skipped ? [] : await this.planningWarnings(row.id))]), news);
  }

  // Reads one file from the project repo at the base branch (for rule-ID links in the UI).
  async repoFile(key, file) {
    const project = this.projectRow(key);
    const settings = readSettings(project);
    const git = this.repoFor(project.id);
    if (!git) throw new ApiError(400, `${project.key} has no repo_path`);
    const p = contextPath(String(file ?? ''));
    if (!p) throw new ApiError(400, 'path must be a file path inside the repo');
    const content = await git.showFile(await this.baseOf(git, settings), p);
    if (content === null) throw new ApiError(404, `Not in the repo: ${p}`);
    return content;
  }

  // What the settings UI shows next to repo_path: whether it's a usable repo and where HEAD is.
  async repoStatus(key, { path: candidate } = {}, { role = 'agent' } = {}) {
    if (candidate !== undefined && role !== 'director') throw new ApiError(403, 'Only the Director can check a path before saving it');
    const project = this.projectRow(key);
    if (candidate !== undefined && !this.access.isAdmin(project.team_id)) throw new ApiError(403, 'Only an admin can check a path before saving it');
    const settings = readSettings(project);
    const { repo_path: saved, repo_source: source, pull_requests: host } = settings;
    const onHost = host ? { git_host: host } : {};
    if (source === 'runner' && candidate === undefined) {
      const git = this.repoFor(project.id);
      try {
        await git.validate();
        const baseRef = await this.baseOf(git, settings);
        return { repo_path: null, repo_source: source, ok: true, head: await git.head(), base: baseRef, base_head: await git.head(baseRef), ...onHost };
      } catch (err) {
        if (!(err instanceof RepoUnavailable)) throw err;
        return { repo_path: null, repo_source: source, ok: false, error: err.message };
      }
    }
    const repoPath = candidate ?? saved;
    if (!repoPath) return { repo_path: null, ok: false, error: 'No repo_path set' };
    const git = new GitReader(repoPath);
    try {
      const toplevel = await git.validate();
      const baseRef = await this.baseOf(git, settings);
      return { repo_path: repoPath, ok: true, toplevel, head: await git.head(), base: baseRef, base_head: await git.head(baseRef), ...onHost };
    } catch (err) {
      if (!(err instanceof GitError)) throw err;
      return { repo_path: repoPath, ok: false, error: err.message };
    }
  }

  settingsFor(projectId) {
    return readSettings(this.q('SELECT settings FROM projects WHERE id = ?').get(projectId));
  }

  deleteProject(key, actor, { role = 'agent' } = {}) {
    if (role !== 'director') throw directorOnly('delete a project');
    const row = this.projectRow(key);
    this.tx(() => {
      this.q('DELETE FROM projects WHERE id = ?').run(row.id);
      // Its activity went with it. This is what is left to show that somebody did that, and not a new version of the board (scripts/update-board.js).
      const known = JSON.parse(this.q("SELECT value FROM board_settings WHERE key = 'deleted_projects'").get()?.value ?? '[]');
      this.q("INSERT INTO board_settings (key, value) VALUES ('deleted_projects', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(JSON.stringify([...known, { key: row.key, by: actor, at: now() }].slice(-DELETED_KEEP)));
    });
    this.emit('project.deleted', row.key, null, {}, row.team_id);
    return { deleted: row.key, by: actor };
  }

  // ------------------------------------------------------------------ tasks

  taskRow(ref) {
    const s = String(ref ?? '').trim();
    let row;
    if (/^\d+$/.test(s)) {
      row = this.q(`${TASK_SELECT} WHERE t.id = ?`).get(Number(s));
    } else {
      const m = s.match(/^([A-Za-z][A-Za-z0-9]*)-(\d+)$/);
      if (m) row = this.q(`${TASK_SELECT} WHERE p.key = ? AND t.number = ?`).get(m[1].toUpperCase(), Number(m[2]));
    }
    if (!row || !this.access.admits(row.project_id)) throw new ApiError(404, `Task not found: ${s || '(empty)'}`);
    return row;
  }

  formatTask(row) {
    const task = this.formatTaskBase(row);
    const rules = this.settingsFor(row.project_id);
    const { required_fields: required, allowed_estimates: allowed, stale_claim_hours: staleHours } = rules;
    const missing = required.length ? missingFields(task, required) : [];
    // An estimate the project no longer allows (the list changed after the task was sized) needs redoing too.
    if (task.type !== 'epic' && task.estimate !== null && allowed.length && !allowed.includes(task.estimate) && !missing.includes('estimate')) {
      missing.push('estimate');
    }
    const lastActivity = row.last_activity_at ?? row.updated_at;
    const idle = this.awake.since(lastActivity);
    // Waiting on the Director isn't the agent's idleness; answering the question posts a comment,
    // which restarts the clock.
    const stale =
      task.status === 'in_progress' &&
      task.type !== 'epic' &&
      Boolean(task.assignee) &&
      !task.waiting_on_director &&
      staleHours > 0 &&
      idle > staleHours * 3600000;
    const proof = this.jobs.proofOf(row, rules);
    const merge = this.jobs.mergeOf(row);
    const sharing = merge ? null : this.jobs.sharingOf(row);
    const pull = this.jobs.pullOf(row.id);
    const nobody = merge ? null : this.reviewers.nobody(row, rules);
    const escalation = readEscalation(row);
    return {
      ...task,
      ...(proof && { verification: proof }),
      ...(merge && { merge }),
      ...(sharing && { sharing }),
      ...(pull && { pull_request: pull }),
      ...(nobody && { no_reviewer: nobody }),
      ...((row.caused_by_key || row.no_cause) && { caused_by: row.caused_by_key ?? row.no_cause }),
      ...(row.shelved && { shelved: true }),
      ...(escalation && { escalation: { state: escalation.state, reason: escalation.reason, plans: escalation.plans, failed_by: escalation.failed_by } }),
      last_activity_at: lastActivity,
      ...(stale && { stale_claim: { idle: idleFor(idle), since: lastActivity } }),
      ...(missing.length && { missing_fields: missing }),
    };
  }

  formatTaskBase(row) {
    const deps = this.q(DEPENDENCIES_SQL).all(row.id);
    const prerequisites = JSON.parse(row.prerequisites);
    const pending = prerequisites.filter((p) => !p.done).map((p) => p.text);
    return {
      id: row.id,
      key: taskKey(row),
      project: row.project_key,
      number: row.number,
      external_id: row.external_id,
      title: row.title,
      description: row.description,
      status: row.status,
      priority: row.priority,
      type: row.type,
      assignee: row.assignee,
      review_assignee: row.review_assignee ?? null,
      review_claimed_at: row.review_claimed_at ?? null,
      labels: JSON.parse(row.labels),
      parent: row.parent_key,
      milestone: row.milestone_name,
      milestone_id: row.milestone_id,
      epic: row.epic_key,
      sprint: row.sprint_name,
      sprint_id: row.sprint_id,
      estimate: row.estimate,
      criteria: readCriteria(row.criteria),
      context: JSON.parse(row.context),
      scope: JSON.parse(row.scope),
      handoff: row.handoff ? JSON.parse(row.handoff) : null,
      checkpoint: row.checkpoint ? JSON.parse(row.checkpoint) : null,
      rework: row.rework === 1,
      needs_review: row.needs_review === 1,
      waiting_on_director: row.waiting_question !== null,
      open_questions: row.open_questions,
      prerequisites,
      pending_prerequisites: pending,
      depends_on: deps.map((d) => d.key),
      blocked_by: deps.filter((d) => d.status !== 'done').map((d) => d.key),
      blocked: pending.length > 0 || deps.some((d) => d.status !== 'done'),
      position: row.position,
      comment_count: row.comment_count,
      attachment_count: row.attachment_count,
      created_by: row.created_by,
      created_at: row.created_at,
      updated_at: row.updated_at,
      started_at: row.started_at,
      completed_at: row.completed_at,
    };
  }

  listTasks(f = {}) {
    const where = [this.access.within('p.team_id')];
    const params = [];
    const inList = (column, values) => {
      where.push(`${column} IN (${values.map(() => '?').join(', ')})`);
      params.push(...values);
    };
    if (f.project) {
      where.push('t.project_id = ?');
      params.push(this.projectRow(f.project).id);
    }
    if (f.status) inList('t.status', csv(f.status).map(normStatus));
    if (f.priority) inList('t.priority', csv(f.priority).map((p) => oneOf(p, PRIORITIES, 'priority')));
    if (f.type) inList('t.type', csv(f.type).map((t) => oneOf(t, TYPES, 'type')));
    if (f.assignee) inList('t.assignee', csv(f.assignee));
    if (f.unassigned === true || f.unassigned === 'true') where.push('t.assignee IS NULL');
    if (f.blocked === true || f.blocked === 'true') where.push(BLOCKED_SQL);
    if (f.blocked === false || f.blocked === 'false') where.push(`NOT ${BLOCKED_SQL}`);
    for (const label of csv(f.label)) {
      where.push('EXISTS (SELECT 1 FROM json_each(t.labels) WHERE json_each.value = ?)');
      params.push(label);
    }
    if (f.milestone) {
      if (String(f.milestone).toLowerCase() === 'none') {
        where.push('t.milestone_id IS NULL');
      } else {
        const projectId = f.project ? this.projectRow(f.project).id : null;
        where.push('t.milestone_id = ?');
        params.push(this.milestoneRow(f.milestone, projectId).id);
      }
    }
    if (f.parent) {
      where.push('t.parent_id = ?');
      params.push(this.taskRow(f.parent).id);
    }
    if (f.epic) {
      if (String(f.epic).toLowerCase() === 'none') {
        where.push(`t.epic_id IS NULL AND ${NOT_EPIC_SQL}`);
      } else {
        where.push('t.epic_id = ?');
        params.push(this.epicRow(f.epic).id);
      }
    }
    if (f.sprint) {
      if (String(f.sprint).toLowerCase() === 'none') {
        where.push(`t.sprint_id IS NULL AND ${NOT_EPIC_SQL}`);
      } else {
        if (!f.project && String(f.sprint).toLowerCase() === 'active') {
          throw new ApiError(400, 'sprint=active needs a project');
        }
        where.push('t.sprint_id = ?');
        params.push(this.sprintRow(f.sprint, f.project ? this.projectRow(f.project).id : null).id);
      }
    }
    if (f.external_id) inList('t.external_id', csv(f.external_id));
    if (f.q) {
      where.push('(t.title LIKE ? OR t.description LIKE ? OR t.external_id = ?)');
      params.push(`%${f.q}%`, `%${f.q}%`, String(f.q).trim());
    }
    const limit = clampInt(f.limit, 1, 1000, 200);
    const missingOnly = f.missing_fields === true || f.missing_fields === 'true';
    const tasks = this.db
      .prepare(
        `${TASK_SELECT} WHERE ${where.join(' AND ')}
         ORDER BY p.key, ${STATUS_ORDER_SQL}, ${BOARD_ORDER_SQL} ${missingOnly ? '' : `LIMIT ${limit}`}`,
      )
      .all(...params)
      .map((r) => this.formatTask(r));
    return missingOnly ? tasks.filter((t) => t.missing_fields).slice(0, limit) : tasks;
  }

  getBoard(key) {
    const project = this.projectRow(key);
    this.reclaimExpiredClaims(project.id);
    const tasks = this.q(`${TASK_SELECT} WHERE t.project_id = ? AND ${NOT_EPIC_SQL} ORDER BY ${BOARD_ORDER_SQL}`)
      .all(project.id)
      .map((r) => this.formatTask(r));
    const nextUp = tasks.find((t) => t.status === 'todo' && !t.assignee && !t.blocked && !t.waiting_on_director);
    return {
      project: this.formatProject(project),
      milestones: this.listMilestones(project.key),
      epics: this.listEpics(project.key),
      sprints: this.listSprints(project.key),
      next_up: nextUp?.key ?? null,
      ...(!nextUp && tasks.some((t) => t.status === 'todo') && { next_up_reasons: this.explainEmptyClaim(project.key, null) }),
      columns: STATUSES.map((status) => ({
        status,
        name: STATUS_NAMES[status],
        tasks: tasks.filter((t) => t.status === status),
      })),
    };
  }

  // What each direct dependency handed over: its summary (trimmed), files, commit, and the final
  // review verdict. Saves the next agent from reconstructing it from git log.
  upstreamFor(taskId) {
    const clip = (value) => (value && value.length > UPSTREAM_SUMMARY_CHARS ? `${value.slice(0, UPSTREAM_SUMMARY_CHARS).trimEnd()}…` : value);
    return this.q(`${TASK_SELECT} JOIN task_dependencies d ON d.depends_on_id = t.id WHERE d.task_id = ? ORDER BY p.key, t.number`)
      .all(taskId)
      .filter((dep) => dep.handoff)
      .map((dep) => {
        const h = JSON.parse(dep.handoff);
        const verdict = this.q(
          "SELECT actor, detail, created_at FROM activity WHERE task_id = ? AND action = 'reviewed' ORDER BY id DESC LIMIT 1",
        ).get(dep.id);
        // A verdict from an earlier round (before this handoff was submitted) isn't about this work.
        const current = verdict && (!h.submitted_at || verdict.created_at >= h.submitted_at);
        const v = current && JSON.parse(verdict.detail);
        return {
          key: taskKey(dep),
          title: dep.title,
          status: dep.status,
          summary: clip(h.summary),
          files: h.files,
          commit: h.commit,
          branch: h.branch,
          submitted_by: h.submitted_by,
          submitted_at: h.submitted_at,
          review: v ? { verdict: v.verdict, by: verdict.actor, ...v.who, at: verdict.created_at, feedback: clip(v.feedback) || null } : null,
        };
      });
  }

  // reader: the agent that gets to see all of this. If it holds the task, it has now read what others changed on it.
  async getTask(ref, { reader = null } = {}) {
    let row = this.taskRow(ref);
    // One reader per request, so a query both need runs git once.
    const git = this.repoFor(row.project_id);
    const insights = await this.repoInsights(row, git).catch((err) => {
      if (err instanceof RepoUnavailable) return {}; // workspaceFor says so
      throw err;
    });
    const workspace = await this.workspaceFor(row, git);
    row = this.taskRow(row.id); // It may have changed while a machine answered.
    const upstream = this.upstreamFor(row.id);
    const epicInfo =
      row.type === 'epic'
        ? {
            progress: this.childProgress(row.id),
            children: this.q(`${TASK_SELECT} WHERE t.epic_id = ? ORDER BY ${STATUS_ORDER_SQL}, ${BOARD_ORDER_SQL}`)
              .all(row.id)
              .map((r) => this.formatTask(r)),
          }
        : {};
    const task = this.formatTask(row);
    const wording = this.glossaryFindings(row.project_id, task);
    const unread = this.news.holds(row, reader) ? null : this.news.unreadBy(row);
    const detail = {
      ...task,
      ...epicInfo,
      ...(unread && { changes_unread_by: unread }),
      ...(wording.length && { glossary_warnings: wording }),
      ...workspace,
      ...insights,
      ...(upstream.length && { upstream }),
      dependencies: this.q(DEPENDENCIES_SQL).all(row.id).map(plain),
      dependents: this.q(DEPENDENTS_SQL).all(row.id).map(plain),
      subtasks: this.q(SUBTASKS_SQL).all(row.id).map(plain),
      attachments: this.attachmentsFor(row.id),
      questions: this.questionsFor(row.id),
      reviews: this.reviewsFor(row.id),
      comments: this.commentsFor(row),
      activity: this.q(
        `SELECT a.*, p.key AS project_key, ${ACTIVITY_OWNER} FROM activity a JOIN projects p ON p.id = a.project_id
         WHERE a.task_id = ? ORDER BY a.id DESC LIMIT 100`,
      )
        .all(row.id)
        .map(formatActivity),
    };
    this.news.read(detail, reader);
    return detail;
  }

  // The task that this agent's request made already, when it is sent again because the answer got lost.
  madeBy(input, actor) {
    const request = text(input.request_id, 'request_id', { max: 64 });
    if (!request || !input.project) return null;
    const made = this.q(
      "SELECT task_id FROM activity WHERE project_id = ? AND actor = ? AND action = 'created' AND task_id IS NOT NULL AND json_extract(detail, '$.request_id') = ?",
    ).get(this.projectRow(input.project).id, actor, request);
    return made ? this.formatTask(this.taskRow(made.task_id)) : null;
  }

  async createTask(input, actor, options) {
    const made = input?.request_id && this.madeBy(input, actor);
    if (made) return made;
    return (await this.createTasks([input], actor, options))[0];
  }

  // Fills in context baselines for tasks just saved with repo-path context entries lacking one.
  async recordNewBaselines(tasks) {
    for (const t of tasks) {
      const row = this.taskRow(t.id);
      if (row.context === '[]' || !hasRepo(this.settingsFor(row.project_id))) continue;
      const stored = JSON.parse(row.context_baseline);
      if (JSON.parse(row.context).some((ref) => contextPath(ref) && !stored[contextPath(ref)])) await this.recordBaselines(row.id);
    }
  }

  // Bulk create in one transaction. Within a batch, "parent" and "depends_on"
  // may reference earlier items by index as "#0", "#1", ...
  async createTasks(inputs, actor, { role = 'agent' } = {}) {
    if (!Array.isArray(inputs) || inputs.length === 0) throw new ApiError(400, 'tasks must be a non-empty array');
    if (inputs.length > 200) throw new ApiError(400, 'at most 200 tasks per request');
    const created = this.tx(() => {
      const ids = [];
      const resolve = (ref) => {
        const m = String(ref).trim().match(/^#(\d+)$/);
        if (!m) return ref;
        const at = Number(m[1]);
        const id = ids[at];
        if (id === undefined) {
          throw new ApiError(400, at < ids.length ? `Batch reference ${ref} points to an item that failed` : `Batch reference ${ref} must point to an earlier task in the same request`);
        }
        return String(id);
      };
      // Every item is validated, so one error names all the items that fail (grouped by message).
      const failures = [];
      for (const [i, input] of inputs.entries()) {
        try {
          ids.push(this.insertTask(input ?? {}, actor, resolve, { role }));
        } catch (err) {
          if (!(err instanceof ApiError) || inputs.length === 1) throw err;
          ids.push(undefined);
          failures.push({ index: i, status: err.status, error: err.message, extra: err.extra });
        }
      }
      if (failures.length) {
        const groups = new Map();
        for (const f of failures) groups.set(f.error, [...(groups.get(f.error) ?? []), f.index]);
        const message = [...groups].map(([error, idx]) => `${idx.map((i) => `tasks[${i}]`).join(', ')}: ${error}`).join('\n');
        throw new ApiError(failures[0].status, message, {
          ...failures[0].extra,
          index: failures[0].index,
          errors: failures.map(({ index, status, error }) => ({ index, status, error })),
        });
      }
      return ids.map((id) => this.formatTask(this.taskRow(id)));
    });
    await this.recordNewBaselines(created);
    for (const t of created) this.emit('task.created', t.project, t.key);
    const out = [];
    for (const t of created) {
      const readiness = t.status === 'backlog' && t.missing_fields ? [readinessWarning(t.missing_fields)] : [];
      const cause = role === 'director' ? [] : this.askForCause(t);
      out.push(withWarnings(this.withGlossaryWarnings(t), [...readiness, ...cause, ...(await this.planningWarnings(t.id))]));
    }
    return out;
  }

  insertTask(input, actor, resolve = (r) => r, { role = 'agent', epicGiven = false } = {}) {
    const title = text(input.title, 'title', { max: 500, required: true });
    const status = input.status === undefined ? 'backlog' : normStatus(input.status);
    assertAgentCreateStatus(status, role);
    const priority = input.priority === undefined ? 'medium' : oneOf(input.priority, PRIORITIES, 'priority');
    const type = input.type === undefined ? 'task' : oneOf(input.type, TYPES, 'type');
    const assignee = agentName(input.assignee) ?? null;
    const labels = normLabels(input.labels);
    let description = text(input.description, 'description', { max: 100000 }) ?? '';
    let criteria = normCriteria(input.criteria) ?? [];
    if (input.extract_criteria === true) {
      const extracted = extractChecklist(description);
      description = extracted.description;
      criteria = withExtracted(criteria, extracted.items, role);
    }
    const context = normContext(input.context) ?? [];
    const prerequisites = normPrerequisites(input.prerequisites) ?? [];
    if (role !== 'director') assertAgentNewChecklists(criteria, prerequisites);
    const scope = normScope(input.scope) ?? [];
    const externalId = normExternalId(input.external_id) ?? null;
    const needsReview = input.needs_review === true || input.needs_review === 'true';
    if (needsReview && role !== 'director') throw directorOnly('mark a task as needing review');

    const parent = input.parent ? this.taskRow(resolve(input.parent)) : null;
    const projectRef = input.project ?? parent?.project_key;
    if (!projectRef) throw new ApiError(400, 'project is required (e.g. "APP")');
    const project = this.projectRow(projectRef);
    if (parent) this.assertSameTeam(project.id, parent);
    const milestone = input.milestone ? this.milestoneRow(input.milestone, project.id) : null;
    const estimate = normEstimate(input.estimate) ?? null;
    const rules = this.settingsFor(project.id);
    if (type !== 'epic') checkEstimate(estimate, rules.allowed_estimates);
    if (role !== 'director') {
      const unlocking = labels.filter((l) => unlockLabels(rules).has(l));
      if (unlocking.length) throw directorOnly(`add the label "${unlocking[0]}", which unlocks a protected path`);
    }
    if (role !== 'director' && rules.required_fields.length) {
      const given = {
        priority: input.priority !== undefined,
        estimate: estimate !== null,
        epic: Boolean(input.epic) || Boolean(parent?.epic_id) || epicGiven,
        criteria: criteria.length > 0,
        labels: labels.length > 0,
      };
      const missing = rules.required_fields.filter((f) => !given[f] && (type !== 'epic' || f === 'priority'));
      // Capturing into backlog is fine without them (the response warns); being ready (todo and on) isn't.
      if (missing.length && (status !== 'backlog' || type === 'epic')) {
        throw new ApiError(
          400,
          `${missing.join(', ')} ${missing.length > 1 ? 'are' : 'is'} required when creating tasks in ${project.key} (required: ${rules.required_fields.join(', ')}${
            rules.allowed_estimates.length ? `; estimate one of ${rules.allowed_estimates.join(', ')}` : ''
          })`,
          { field: missing[0], missing },
        );
      }
    }
    let epic = null;
    let sprint = null;
    if (type === 'epic') {
      if (input.epic || input.sprint) throw new ApiError(400, 'An epic cannot belong to another epic or to a sprint');
    } else {
      // Subtasks inherit their parent's epic unless told otherwise.
      const epicRef = input.epic !== undefined ? input.epic : parent?.epic_id ? String(parent.epic_id) : null;
      epic = epicRef ? this.epicRow(resolve(epicRef), project.id) : null;
      if (epic) this.bets.assertTakesTask(epic.id);
      sprint = input.sprint ? this.sprintRow(input.sprint, project.id) : null;
    }

    if (externalId) this.assertExternalIdFree(project.id, externalId);
    const ts = now();
    const stamps = statusTimestamps({}, status, ts);
    this.q('UPDATE projects SET next_number = next_number + 1 WHERE id = ?').run(project.id);
    const { lastInsertRowid } = this.q(
      `INSERT INTO tasks (project_id, number, title, description, status, priority, type, assignee, labels,
         parent_id, milestone_id, epic_id, sprint_id, estimate, criteria, context, context_baseline, prerequisites, scope,
         position, created_by, created_at, updated_at, started_at, completed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      project.id,
      project.next_number,
      title,
      description,
      status,
      priority,
      type,
      assignee,
      JSON.stringify(labels),
      parent?.id ?? null,
      milestone?.id ?? null,
      epic?.id ?? null,
      sprint?.id ?? null,
      estimate,
      JSON.stringify(criteria),
      JSON.stringify(context),
      '{}', // filled in by recordBaselines after the insert
      JSON.stringify(prerequisites),
      JSON.stringify(scope),
      this.nextPosition(project.id, status),
      actor,
      ts,
      ts,
      stamps.started_at,
      stamps.completed_at,
    );
    const id = Number(lastInsertRowid);
    if (externalId) this.q('UPDATE tasks SET external_id = ? WHERE id = ?').run(externalId, id);
    if (needsReview) this.q('UPDATE tasks SET needs_review = 1 WHERE id = ?').run(id);
    if (input.caused_by) {
      const cause = this.readCause(input.caused_by, project.id);
      this.q('UPDATE tasks SET caused_by_id = ?, no_cause = ? WHERE id = ?').run(cause.id, cause.none, id);
    }
    if (input.depends_on !== undefined) this.setDependencies(id, csv(input.depends_on).map(resolve));
    this.log(project.id, id, `${project.key}-${project.next_number}`, actor, 'created', { title, status, ...(input.request_id && { request_id: text(input.request_id, 'request_id', { max: 64 }) }) });
    return id;
  }

  async updateTask(ref, patch, actor, { role = 'agent' } = {}) {
    let missingBefore = [];
    let news = [];
    const task = this.tx(() => {
      const row = this.taskRow(ref);
      missingBefore = this.formatTask(row).missing_fields ?? [];
      news = this.newsBeforeEdit(row, patch, actor, role);
      return this.applyTaskPatch(row, patch, actor, { role });
    });
    if (patch.context !== undefined) await this.recordNewBaselines([task]);
    this.emit('task.updated', task.project, task.key);
    const touchedText = ['title', 'description', 'criteria', 'extract_criteria'].some((f) => patch[f] !== undefined);
    const cleared = (task.missing_fields ?? []).filter((f) => !missingBefore.includes(f));
    const planning = touchedText || ['context', 'scope', 'labels'].some((f) => patch[f] !== undefined) ? await this.planningWarnings(task.id) : [];
    const out = withWarnings(touchedText ? this.withGlossaryWarnings(task) : task, [...(cleared.length ? [readinessWarning(task.missing_fields, task.status)] : []), ...planning]);
    return withNews(out, news);
  }

  // What others changed, for the holder that edits its task: said before the edit, which may write over it. Closing the task has a refusal of
  // its own (assertClosable).
  newsBeforeEdit(row, patch, actor, role) {
    return patch.status !== undefined && normStatus(patch.status) === 'done' ? [] : this.news.take(row, actor, role);
  }

  // The required fields a task lacks (or an estimate that isn't allowed); epics are never held to them.
  missingFields(row) {
    return row.type === 'epic' ? [] : (this.formatTask(row).missing_fields ?? []);
  }

  // An agent can't put a task into To Do (or claim it out of backlog) while it lacks a field the project
  // requires: backlog may, but To Do and later mean ready.
  assertReady(row, role, doing = 'move to todo') {
    if (role === 'director' || row.status !== 'todo' || row.type === 'epic') return;
    const task = this.formatTask(row);
    if (!task.missing_fields?.length) return;
    const { required_fields: required, allowed_estimates: allowed } = this.settingsFor(row.project_id);
    throw new ApiError(
      400,
      `${task.key} needs ${task.missing_fields.join(', ')} before it can ${doing} (required in ${row.project_key}: ${required.join(', ')}${
        allowed.length ? `; estimate one of ${allowed.join(', ')}` : ''
      }). Set ${task.missing_fields.length > 1 ? 'them' : 'it'} with update_task first.`,
      { field: task.missing_fields[0], missing: task.missing_fields },
    );
  }

  // The finished task a bug came from (caused_by), which is how the scoreboard counts bugs that got past review, and the daily update how much
  // work repaired the lead's own changes: {id, none, said}. none: older or unknown, where no task is named. said: what caused_by shows.
  readCause(ref, projectId) {
    if (ref === null || ref === '') return { id: null, none: null, said: null };
    const none = noCause(ref);
    if (none) return { id: null, none, said: none };
    const cause = this.taskRow(ref);
    if (cause.project_id !== projectId) throw new ApiError(400, `caused_by must be a task in the same project (${taskKey(cause)} isn't)`);
    return { id: cause.id, none: null, said: taskKey(cause) };
  }

  // Asks for the cause of a bug that has none, in a project with a lead: [a warning], or []. Never a refusal, since whoever sees a bug may not know.
  askForCause(task) {
    if (task.type !== 'bug' || task.caused_by || !this.hasLead(this.projectRow(task.project).id)) return [];
    return [`caused_by is missing: name the finished task that brought this bug in (git blame and git log show it), "older" if none did, or "unknown" if you can't tell. Set it with update_task on ${task.key}. The lead's daily update counts from it how much work repairs its own changes.`];
  }

  hasLead(projectId) {
    const loop = this.loopRow(projectId);
    return Boolean(loop) && this.loopConfig(loop).mode === 'lead';
  }

  // The body of updateTask, for callers already inside a transaction. Returns the formatted task.
  applyTaskPatch(row, patch, actor, options) {
    return this.patchTask(row, patch, actor, options).task;
  }

  // The same, and whether the patch changed anything. updated_at can't tell: two changes in one millisecond have the same.
  patchTask(row, patch, actor, { role = 'agent' } = {}) {
    const sets = {};
    const changes = {};
    const set = (field, value) => {
      if (value !== row[field]) {
        sets[field] = value;
        changes[field] = [row[field], value];
      }
    };

    if (patch.title !== undefined) set('title', text(patch.title, 'title', { max: 500, required: true }));
    if (patch.priority !== undefined) set('priority', oneOf(patch.priority, PRIORITIES, 'priority'));
    if (patch.type !== undefined) set('type', oneOf(patch.type, TYPES, 'type'));
    if (patch.assignee !== undefined) {
      const assignee = agentName(patch.assignee);
      if (role !== 'director' && assignee !== row.assignee) {
        // Only a task's holder hands it off or lets it go; unassigned tasks stay open for planning.
        assertHolder(row, actor);
        // A task parked by a blocking question stays with the agent that asked (or nobody) until the Director answers.
        if (row.waiting_question !== null && assignee) throw directorOnly(`assign ${taskKey(row)} while it is waiting on the Director`);
      }
      set('assignee', assignee);
    }
    let description = patch.description === undefined ? row.description : (text(patch.description, 'description', { max: 100000 }) ?? '');
    const before = readCriteria(row.criteria);
    let criteria = patch.criteria === undefined ? before : normCriteria(patch.criteria, before);
    if (patch.extract_criteria === true) {
      const extracted = extractChecklist(description);
      description = extracted.description;
      criteria = withExtracted(criteria, extracted.items, role);
    }
    if (role !== 'director') assertAgentCriteriaChange(taskKey(row), before, criteria);
    if (description !== row.description) {
      sets.description = description;
      changes.description = 'edited';
    }
    if (JSON.stringify(criteria) !== JSON.stringify(before)) {
      sets.criteria = JSON.stringify(criteria);
      changes.criteria = [criteriaSummary(before), criteriaSummary(criteria)];
    }
    if (patch.labels !== undefined) {
      const labels = normLabels(patch.labels);
      if (role !== 'director') {
        const had = new Set(JSON.parse(row.labels));
        const unlocking = labels.filter((l) => !had.has(l) && unlockLabels(this.settingsFor(row.project_id)).has(l));
        if (unlocking.length) throw directorOnly(`add the label "${unlocking[0]}", which unlocks a protected path`);
      }
      if (JSON.stringify(labels) !== row.labels) {
        sets.labels = JSON.stringify(labels);
        changes.labels = [JSON.parse(row.labels), labels];
      }
    }
    if (patch.parent !== undefined) {
      const parent = this.resolveParent(row.id, patch.parent);
      if ((parent?.id ?? null) !== row.parent_id) {
        sets.parent_id = parent?.id ?? null;
        changes.parent = [row.parent_key, parent ? taskKey(parent) : null];
      }
    }
    if (patch.milestone !== undefined) {
      const milestone = patch.milestone === null || patch.milestone === '' ? null : this.milestoneRow(patch.milestone, row.project_id);
      if ((milestone?.id ?? null) !== row.milestone_id) {
        sets.milestone_id = milestone?.id ?? null;
        changes.milestone = [row.milestone_name, milestone?.name ?? null];
      }
    }
    if (patch.estimate !== undefined) {
      const estimate = normEstimate(patch.estimate);
      checkEstimate(estimate, this.settingsFor(row.project_id).allowed_estimates, taskKey(row));
      set('estimate', estimate);
    }
    if (patch.prerequisites !== undefined) {
      const was = JSON.parse(row.prerequisites);
      const prerequisites = normPrerequisites(patch.prerequisites, was);
      if (role !== 'director' && !this.settingsFor(row.project_id).hands_off) assertAgentPrerequisiteChange(taskKey(row), was, prerequisites);
      if (JSON.stringify(prerequisites) !== row.prerequisites) {
        sets.prerequisites = JSON.stringify(prerequisites);
        changes.prerequisites = [criteriaSummary(was), criteriaSummary(prerequisites)];
      }
    }
    if (patch.checkpoint !== undefined) {
      const note = makeCheckpoint(patch.checkpoint, actor);
      if (note !== row.checkpoint) {
        sets.checkpoint = note;
        changes.checkpoint = [row.checkpoint ? 'set' : null, note ? 'set' : null];
      }
    }
    if (patch.external_id !== undefined) {
      const externalId = normExternalId(patch.external_id);
      if (externalId && externalId !== row.external_id) this.assertExternalIdFree(row.project_id, externalId, row.id);
      set('external_id', externalId);
    }
    if (patch.caused_by !== undefined) {
      const cause = this.readCause(patch.caused_by, row.project_id);
      if (cause.id !== row.caused_by_id || cause.none !== row.no_cause) {
        sets.caused_by_id = cause.id;
        sets.no_cause = cause.none;
        changes.caused_by = [row.caused_by_key ?? row.no_cause, cause.said];
      }
    }
    if (patch.scope !== undefined) {
      const scope = normScope(patch.scope);
      if (JSON.stringify(scope) !== row.scope) {
        sets.scope = JSON.stringify(scope);
        changes.scope = [JSON.parse(row.scope), scope];
      }
    }
    if (patch.needs_review !== undefined && patch.needs_review !== null) {
      const needsReview = patch.needs_review === true || patch.needs_review === 'true' ? 1 : 0;
      if (needsReview !== row.needs_review) {
        if (role !== 'director') throw directorOnly(`change whether ${taskKey(row)} needs review`);
        set('needs_review', needsReview);
      }
    }
    if (patch.context !== undefined) {
      const context = normContext(patch.context);
      if (JSON.stringify(context) !== row.context) {
        sets.context = JSON.stringify(context);
        sets.context_baseline = JSON.stringify(this.keptBaseline(context, JSON.parse(row.context_baseline)));
        changes.context = [JSON.parse(row.context), context];
      }
    }
    const type = sets.type ?? row.type;
    if (type === 'epic') {
      if (patch.epic || patch.sprint) throw new ApiError(400, 'An epic cannot belong to another epic or to a sprint');
      // Becoming an epic: leave any epic/sprint it was in.
      if (row.epic_id) {
        sets.epic_id = null;
        changes.epic = [row.epic_key, null];
      }
      if (row.sprint_id) {
        sets.sprint_id = null;
        changes.sprint = [row.sprint_name, null];
      }
    } else {
      if (row.type === 'epic') {
        const children = this.q('SELECT COUNT(*) AS n FROM tasks WHERE epic_id = ?').get(row.id).n;
        if (children) throw new ApiError(400, `${taskKey(row)} is an epic with ${children} tasks; move them to another epic first`);
        if (this.bets.ofEpic(row.id)) throw new ApiError(409, `${taskKey(row)} is the epic of a bet, so it stays one`);
      }
      if (patch.epic !== undefined) {
        const epic = patch.epic === null || patch.epic === '' ? null : this.epicRow(patch.epic, row.project_id);
        if ((epic?.id ?? null) !== row.epic_id) {
          if (epic) this.bets.assertTakesTask(epic.id);
          sets.epic_id = epic?.id ?? null;
          changes.epic = [row.epic_key, epic ? taskKey(epic) : null];
        }
      }
      if (patch.sprint !== undefined) {
        const sprint = patch.sprint === null || patch.sprint === '' ? null : this.sprintRow(patch.sprint, row.project_id);
        if ((sprint?.id ?? null) !== row.sprint_id) {
          sets.sprint_id = sprint?.id ?? null;
          changes.sprint = [row.sprint_name, sprint?.name ?? null];
        }
      }
    }
    if (patch.depends_on !== undefined) {
      const before = this.q(DEPENDENCIES_SQL).all(row.id).map((d) => d.key);
      this.setDependencies(row.id, csv(patch.depends_on));
      const after = this.q(DEPENDENCIES_SQL).all(row.id).map((d) => d.key);
      if (before.join() !== after.join()) changes.depends_on = [before, after];
    }
    const ts = now();
    if (patch.status !== undefined) {
      const status = normStatus(patch.status);
      assertAgentStatusChange(row, status, actor, role, this.settingsFor(row.project_id).hands_off);
      this.assertClosable(row, status, actor, role);
      if (status !== row.status) {
        this.bets.assertMayMove({ ...row, ...('epic_id' in sets && { epic_id: sets.epic_id }) }, status);
        Object.assign(
          sets,
          {
            status,
            position: this.nextPosition(row.project_id, status),
            rework: reworkAfter(row, status),
            ...(row.status === 'review' && { review_assignee: null, review_claimed_at: null }),
          },
          statusTimestamps(row, status, ts),
        );
        changes.status = [row.status, status];
      }
    }

    if (Object.keys(changes).length === 0) return { task: this.formatTask(row), changed: false };
    // A task joining a column or a priority level goes to the bottom of that level.
    if (changes.priority && !changes.status) sets.position = this.nextPosition(row.project_id, row.status);
    sets.updated_at = ts;
    const cols = Object.keys(sets);
    this.db
      .prepare(`UPDATE tasks SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`)
      .run(...cols.map((c) => sets[c]), row.id);
    this.log(row.project_id, row.id, taskKey(row), actor, 'updated', { changes });
    if (changes.status) this.closedByHand(row, sets.status, actor, role);
    if (changes.status) this.unshelve(row, sets.status, role);
    const updated = this.taskRow(row.id);
    if (changes.status) this.assertReady(updated, role);
    this.askAgain(updated, row.status);
    this.news.own(row, updated, actor, role);
    return { task: this.formatTask(this.taskRow(row.id)), changed: true };
  }

  // With an index, the task's priority is adjusted to fit its new neighbours
  // (dragging above an "urgent" card makes it urgent), since columns sort by priority.
  // Outside hands-off an agent closes its own work, but not past the runner: it submits first, and can
  // close it once it's verified. With a merge queue, done is the runner's to give.
  // Every way to done but a verdict comes through here: an edit, a move and a release.
  assertClosable(row, status, actor, role) {
    if (status !== 'done' || row.status === 'done') return;
    const key = taskKey(row);
    if (role === 'director') return this.reviewers.assertPerson(row, key, actor);
    const settings = this.settingsFor(row.project_id);
    if (row.status === 'review' && this.reviewers.team()) throw new ApiError(403, `${key} is in review: a person in the team accepts it, not the agent that submitted it.`);
    if (settings.reviewer_rule !== 'different_agent') {
      throw new ApiError(403, `This project wants someone else to review every task. Submit ${key} with submit_for_review.`, { reviewer_rule: settings.reviewer_rule });
    }
    if (row.status !== 'review' && (settings.verification || landsLater(settings))) {
      throw new ApiError(409, `Submit ${key} with submit_for_review (with its commit): the runner checks it before it can be done.`);
    }
    if (landsLater(settings)) throw new ApiError(409, `${key} is done once it's accepted and ${settings.pull_requests ? `its ${gitHost(settings.pull_requests).pull} is merged` : 'the runner has merged it'}.`);
    this.assertProven(row);
    this.news.assertTold(row, actor, role, `${key} isn't closed yet: others changed it since you read it. Make sure that your work fits changed_by_others, then close it again.`);
  }

  // A person who moves work from review to Done has accepted it, with the words that came with it (ordinary-words.js). row: as it was. In a tx.
  closedByHand(row, status, actor, role) {
    if (role === 'director' && row.status === 'review' && status === 'done' && row.handoff) this.ordinaryWords.agreed(row, JSON.parse(row.handoff), actor);
  }

  // Work that comes back to review by hand: what the runner still had to do for it ended when it was moved out, so that is asked for again. Not
  // what is known by now or still runs, and not a merge: that takes a new verdict. was: the status before. In a tx.
  askAgain(row, was) {
    if (row.status !== 'review' || was === 'review' || !row.handoff) return;
    const handoff = JSON.parse(row.handoff);
    // Without a commit there is nothing to run. One that nobody could look for yet is checked once somebody can (finishRepoChecks).
    if (!handoff.commit_sha || handoff.no_code || handoff.repo_unchecked || this.jobs.mergeOf(row)) return;
    const by = this.latestSubmitter(row);
    const { state = 'passed' } = this.jobs.proofOf(row) ?? {};
    if (state === 'missing') this.requestProof(row, handoff, by);
    else if (state === 'passed' && handoff.pushed?.commit !== handoff.commit_sha) this.jobs.requestShare(row, handoff, by);
  }

  // Taking a shelved task out of the backlog gives it another go; the Director's go starts from scratch.
  unshelve(row, status, role) {
    if (!row.shelved || status === 'backlog') return;
    this.q(`UPDATE tasks SET shelved = 0${role === 'director' ? ', escalation = NULL' : ''} WHERE id = ?`).run(row.id);
  }

  moveTask(ref, input, actor, { role = 'agent' } = {}) {
    const task = this.tx(() => {
      const row = this.taskRow(ref);
      const status = input.status === undefined ? row.status : normStatus(input.status);
      assertAgentStatusChange(row, status, actor, role, this.settingsFor(row.project_id).hands_off);
      this.assertClosable(row, status, actor, role);
      if (status !== row.status) this.assertReady({ ...row, status }, role);
      this.bets.assertMayMove(row, status);
      const changes = {};
      let priority = row.priority;
      if (input.index !== undefined && input.index !== null) {
        const others = this.columnRows(row.project_id, status, row.id);
        const at = clampInt(input.index, 0, others.length, others.length);
        const above = others[at - 1];
        const below = others[at];
        if (above && priorityRank(priority) > priorityRank(above.priority)) priority = above.priority;
        else if (below && priorityRank(priority) < priorityRank(below.priority)) priority = below.priority;
      }
      if (priority !== row.priority) changes.priority = [row.priority, priority];
      if (status !== row.status) changes.status = [row.status, status];
      if (Object.keys(changes).length) {
        const ts = now();
        const stamps = statusTimestamps(row, status, ts);
        const keepReview = status === 'review';
        this.q(
          'UPDATE tasks SET status = ?, priority = ?, rework = ?, review_assignee = ?, review_claimed_at = ?, started_at = ?, completed_at = ?, updated_at = ? WHERE id = ?',
        ).run(
          status,
          priority,
          reworkAfter(row, status),
          keepReview ? row.review_assignee : null,
          keepReview ? row.review_claimed_at : null,
          stamps.started_at,
          stamps.completed_at,
          ts,
          row.id,
        );
        this.log(row.project_id, row.id, taskKey(row), actor, 'updated', { changes });
        this.closedByHand(row, status, actor, role);
        this.unshelve(row, status, role);
      }
      this.placeInColumn(row.project_id, status, row.id, input.index);
      this.askAgain(this.taskRow(row.id), row.status);
      return this.formatTask(this.taskRow(row.id));
    });
    this.emit('task.moved', task.project, task.key);
    return task;
  }

  // Agents may delete their own task or an unassigned one; work in review or done is the Director's.
  deleteTask(ref, actor, { role = 'agent' } = {}) {
    const row = this.taskRow(ref);
    const key = taskKey(row);
    if (role !== 'director') {
      assertHolder(row, actor);
      if (row.status === 'review' || row.status === 'done') throw directorOnly(`delete a task in ${row.status}`);
    }
    this.tx(() => {
      this.q('DELETE FROM tasks WHERE id = ?').run(row.id);
      this.log(row.project_id, null, key, actor, 'deleted', { title: row.title });
    });
    this.emit('task.deleted', row.project_key, key);
    return { deleted: key };
  }

  // ----------------------------------------------------------- agent flow

  latestSubmitter(row) {
    if (row.handoff) {
      const by = JSON.parse(row.handoff).submitted_by;
      if (by) return by;
    }
    const last = this.q("SELECT actor FROM activity WHERE task_id = ? AND action = 'submitted' ORDER BY id DESC LIMIT 1").get(row.id);
    return last?.actor ?? row.assignee ?? null;
  }

  effectiveClaimTtl(projectId, overrideTtl = null) {
    if (overrideTtl !== null && overrideTtl !== undefined) return Number(overrideTtl) || 0;
    const projectTtl = this.settingsFor(projectId).claim_ttl_minutes || 0;
    const loop = this.q('SELECT status, config FROM project_loops WHERE project_id = ?').get(projectId);
    const loopTtl = loop && loop.status === 'running' ? Number(JSON.parse(loop.config || '{}').claim_ttl_minutes) || 0 : 0;
    if (projectTtl > 0 && loopTtl > 0) return Math.min(projectTtl, loopTtl);
    return projectTtl || loopTtl;
  }

  // Whether a claim taken at baseAt has had no sign of life for ttlMinutes.
  claimExpired(taskId, baseAt, ttlMinutes) {
    const heard = this.beats.hold(taskId);
    const baseMs = typeof baseAt === 'number' ? baseAt : Date.parse(baseAt);
    const lastAt = Math.max(baseMs, heard?.at ?? 0);
    // An explicit heartbeat hold (e.g. for a 60-minute check) keeps the claim until its awake duration elapses.
    if (heard?.hold_ms && this.awake.since(heard.at) < heard.hold_ms) return false;
    return this.awake.since(lastAt) >= ttlMinutes * 60_000;
  }

  // Auto-releases claims that have gone inactive past claim_ttl_minutes (in_progress tasks, review locks,
  // pinned rework in todo, and active planning locks). Safe to call outside or inside a tx.
  reclaimExpiredClaims(projectId, overrideTtl = null) {
    const ttlMinutes = this.effectiveClaimTtl(projectId, overrideTtl);
    if (!ttlMinutes || ttlMinutes <= 0) return [];
    const quiet = (at) => this.awake.since(at) >= ttlMinutes * 60_000;
    const isExpired = (taskId, baseAt) => this.claimExpired(taskId, baseAt, ttlMinutes);
    const project = this.q('SELECT key FROM projects WHERE id = ?').get(projectId);
    if (!project) return [];
    const released = [];
    const ts = now();

    // 1. Expired in_progress claims (not waiting on Director)
    const inProg = this.q(
      `${TASK_SELECT} WHERE t.project_id = ? AND t.status = 'in_progress' AND t.assignee IS NOT NULL AND ${NOT_EPIC_SQL}`,
    ).all(projectId);
    for (const row of inProg) {
      if (row.waiting_question !== null) continue;
      if (!isExpired(row.id, row.last_activity_at ?? row.updated_at)) continue;
      const next = this.missingFields(row).length ? 'backlog' : 'todo';
      const note =
        row.checkpoint ??
        JSON.stringify({
          body: `Claim by ${row.assignee} expired after ${ttlMinutes} minutes of inactivity. Pick up from here or inspect git status/branches.`,
          by: 'system',
          at: ts,
        });
      this.q('UPDATE tasks SET assignee = NULL, status = ?, checkpoint = ?, updated_at = ? WHERE id = ?').run(next, note, ts, row.id);
      this.placeInColumn(projectId, next, row.id);
      this.log(projectId, row.id, taskKey(row), 'system', 'claim_expired', {
        previous_assignee: row.assignee,
        ttl_minutes: ttlMinutes,
        changes: { status: [row.status, next], assignee: [row.assignee, null] },
      });
      released.push({ kind: 'work', key: taskKey(row), previous: row.assignee });
    }

    // 2. Expired review locks
    const reviews = this.q(
      `${TASK_SELECT} WHERE t.project_id = ? AND t.status = 'review' AND t.review_assignee IS NOT NULL AND ${NOT_EPIC_SQL}`,
    ).all(projectId);
    for (const row of reviews) {
      if (!isExpired(row.id, row.review_claimed_at ?? row.updated_at)) continue;
      this.q('UPDATE tasks SET review_assignee = NULL, review_claimed_at = NULL, updated_at = ? WHERE id = ?').run(ts, row.id);
      this.log(projectId, row.id, taskKey(row), 'system', 'review_claim_expired', {
        previous_reviewer: row.review_assignee,
        ttl_minutes: ttlMinutes,
      });
      released.push({ kind: 'review', key: taskKey(row), previous: row.review_assignee });
    }

    // 3. Pinned rework tasks sitting unclaimed in todo past TTL: unpin so any agent can fix them. One that was given to somebody who
    // didn't build it stays there, like any other task in To Do that has an assignee.
    const reworks = this.q(
      `${TASK_SELECT} WHERE t.project_id = ? AND t.status = 'todo' AND t.rework = 1 AND t.assignee IS NOT NULL AND ${NOT_EPIC_SQL}`,
    ).all(projectId);
    for (const row of reworks) {
      if (!quiet(row.last_activity_at ?? row.updated_at) || !this.builtBefore(row, row.assignee)) continue;
      this.q('UPDATE tasks SET assignee = NULL, updated_at = ? WHERE id = ?').run(ts, row.id);
      this.log(projectId, row.id, taskKey(row), 'system', 'rework_unpinned', {
        previous_assignee: row.assignee,
        ttl_minutes: ttlMinutes,
      });
      released.push({ kind: 'rework', key: taskKey(row), previous: row.assignee });
    }

    // 4. Expired planning lock on project_loops
    const loop = this.q('SELECT active_plan_agent, active_plan_at FROM project_loops WHERE project_id = ?').get(projectId);
    if (loop?.active_plan_agent && loop.active_plan_at && quiet(loop.active_plan_at)) {
      this.q('UPDATE project_loops SET active_plan_agent = NULL, active_plan_at = NULL, updated_at = ? WHERE project_id = ?').run(ts, projectId);
      released.push({ kind: 'plan', previous: loop.active_plan_agent });
    }

    for (const item of released) {
      if (item.key) this.emit('task.released', project.key, item.key);
    }
    return released;
  }

  async claimTask(ref, agent, { force = false, role = 'agent' } = {}) {
    if (force && role !== 'director') throw directorOnly('force a claim past its checks');
    const name = requireAgent(agent);
    let wasReview = false;
    const task = this.tx(() => {
      const row = this.taskRow(ref);
      this.reclaimExpiredClaims(row.project_id);
      const fresh = this.taskRow(row.id);
      wasReview = fresh.status === 'review';
      return wasReview ? this.claimReviewRow(fresh, name, force, role) : this.claimRow(fresh, name, force, role);
    });
    this.emit(wasReview ? 'task.review_claimed' : 'task.claimed', task.project, task.key, { actor: name });
    return wasReview ? this.reviewBriefing(task.key) : this.briefing(task.key, name);
  }

  async claimReview(ref, agent, { force = false, role = 'agent' } = {}) {
    if (force && role !== 'director') throw directorOnly('force a review claim');
    const name = requireAgent(agent);
    const task = this.tx(() => {
      const row = this.taskRow(ref);
      this.reclaimExpiredClaims(row.project_id);
      const fresh = this.taskRow(row.id);
      if (fresh.status !== 'review') throw new ApiError(409, `${taskKey(fresh)} is not in review (it's ${fresh.status})`);
      return this.claimReviewRow(fresh, name, force, role);
    });
    this.emit('task.review_claimed', task.project, task.key, { actor: name });
    return this.reviewBriefing(task.key);
  }

  async claimNextReview(projectKey, agent, { role = 'agent' } = {}) {
    const name = requireAgent(agent);
    const task = this.tx(() => {
      const project = this.projectRow(projectKey);
      this.reclaimExpiredClaims(project.id);
      const settings = this.settingsFor(project.id);
      if (role !== 'director' && !settings.hands_off) throw new ApiError(403, VERDICT_DIRECTOR_ONLY);
      const candidates = this.q(
        `${TASK_SELECT} WHERE t.project_id = ? AND t.status = 'review' AND ${NOT_EPIC_SQL} ORDER BY ${BOARD_ORDER_SQL}`,
      ).all(project.id);
      const pick = candidates.find((row) => {
        if (role !== 'director' && row.needs_review) return false;
        if (role !== 'director' && !this.reviewers.may(project.id, this.latestSubmitter(row), name)) return false;
        if (row.review_assignee && row.review_assignee.toLowerCase() !== name.toLowerCase()) return false;
        return role === 'director' || this.jobs.reviewable(row, settings);
      });
      return pick ? this.claimReviewRow(pick, name, false, role) : null;
    });
    if (!task) return null;
    this.emit('task.review_claimed', task.project, task.key, { actor: name });
    return this.reviewBriefing(task.key);
  }

  claimReviewRow(row, agent, force = false, role = 'agent') {
    const key = taskKey(row);
    if (row.type === 'epic') throw new ApiError(409, `${key} is an epic; claim one of its tasks instead`);
    if (row.status !== 'review') throw new ApiError(409, `${key} is not in review (it's ${row.status})`);
    const settings = this.settingsFor(row.project_id);
    if (role !== 'director') {
      if (!settings.hands_off) throw new ApiError(403, VERDICT_DIRECTOR_ONLY);
      if (row.needs_review) throw new ApiError(403, `The Director asked to review ${key} themselves. Leave it for them.`);
      this.reviewers.assertAgent(key, row.project_id, this.latestSubmitter(row), agent);
      if (!this.jobs.reviewable(row, settings)) {
        throw new ApiError(409, this.jobs.landingNote(row, key) ?? `The runner ${this.jobs.sharingOf(row) ? `is about to push ${key} to where you can get it` : `is still verifying ${key}`}: it comes up for review after that.`);
      }
    }
    if (!force && row.review_assignee && row.review_assignee.toLowerCase() !== agent.toLowerCase()) {
      const when = row.review_claimed_at ?? row.updated_at ?? null;
      throw new ApiError(409, `${key} is already being reviewed by ${row.review_assignee}${when ? ` (since ${when})` : ''}`, {
        review_assignee: row.review_assignee,
        ...(when && { review_claimed_at: when }),
      });
    }
    const ts = now();
    this.q('UPDATE tasks SET review_assignee = ?, review_claimed_at = ?, updated_at = ? WHERE id = ?').run(agent, ts, ts, row.id);
    this.log(row.project_id, row.id, key, agent, 'review_claimed', {
      review_assignee: [row.review_assignee ?? null, agent],
    });
    return this.formatTask(this.taskRow(row.id));
  }

  // Full briefing tailored for a reviewer: everything a worker gets, plus review metadata and git diff stat.
  async reviewBriefing(ref) {
    const b = await this.briefing(ref);
    const row = this.taskRow(b.key);
    const settings = this.settingsFor(row.project_id);
    const round = Math.max(1, this.reviewRound(row.id));
    let diffStat = null;
    if (hasRepo(settings) && b.handoff) {
      const diff = await this.taskDiff(b.key, { statOnly: true }).catch(() => null);
      if (diff?.stat) diffStat = diff.stat;
    }
    return {
      ...b,
      reviewer: settings.hands_off && !row.needs_review ? 'agent' : 'director',
      reviewer_rule: settings.reviewer_rule,
      review_round: round,
      ...(settings.max_review_rounds > 0 && { max_review_rounds: settings.max_review_rounds }),
      ...(diffStat && { diff_stat: diffStat }),
    };
  }

  // Read-only git diff for a task's handoff (stat + truncated patch).
  async taskDiff(ref, { statOnly = false, maxBytes = 65536 } = {}) {
    const row = this.taskRow(ref);
    const settings = this.settingsFor(row.project_id);
    const git = this.repoFor(row.project_id, this.latestSubmitter(row));
    if (!git) throw new ApiError(400, `${row.project_key} has no repo_path`);
    const handoff = row.handoff ? JSON.parse(row.handoff) : null;
    if (!handoff || (!handoff.commit && !handoff.branch)) {
      throw new ApiError(400, `${taskKey(row)} has no handoff commit or branch to diff`);
    }
    const head = (handoff.commit && (await git.resolve(handoff.commit))) || (handoff.branch && (await git.resolve(handoff.branch)));
    if (!head) throw new ApiError(404, `Handoff commit/branch not found in ${settings.repo_source === 'runner' ? "the runner's repo" : settings.repo_path}`);
    let baseRef = handoff.diff_base?.ref ?? (await this.baseOf(git, settings));
    let base = handoff.diff_base?.sha ?? (await git.mergeBase(baseRef, head));
    if (base === head && (await git.resolve(`${head}^`))) {
      baseRef = `${head.slice(0, 10)}^`;
      base = await git.resolve(`${head}^`);
    }
    if (!base) throw new ApiError(404, `Could not find a merge base against ${baseRef}`);
    const stat = await git.diffStat(base, head);
    const patch = statOnly ? undefined : await git.diffPatch(base, head, maxBytes);
    return {
      task: taskKey(row),
      base_ref: baseRef,
      base_sha: base,
      head_sha: head,
      stat: stat ?? '',
      ...(patch !== undefined && { patch }),
    };
  }

  // Checks the runner will run on what gets submitted, when verification is on and a runner is online.
  runnerChecksFor(project, settings = this.settingsFor(project.id)) {
    if (!settings.verification || !this.jobs.online(project.key)) return null;
    const checks = runnerChecksFor(settings);
    return checks.length ? checks : null;
  }

  // What an agent needs to start work, in one response: the full task (criteria, context,
  // comments, review feedback, attachments) plus the project's standing instructions. holder: the agent that starts work with it.
  async briefing(ref, holder = null) {
    const { activity, ...task } = await this.getTask(ref, { reader: holder });
    const { decisions, others } = this.decisionsFor(this.taskRow(task.key));
    const project = this.projectRow(task.project);
    const settings = readSettings(project);
    const { checks, brief_sections: sections, hands_off: handsOff } = settings;
    // Only for whoever is working on it: a reviewer can't correct the task, and its own commits show up as drift.
    const drift = task.status === 'in_progress' ? driftStep(task, handsOff) : null;
    // Only for whoever is building: reviewers get reviewBriefing(), which says what the runner already passed.
    const runnerChecks = task.status === 'in_progress' ? this.runnerChecksFor(project, settings) : null;
    const quick = runnerChecks ? this.jobs.quickOnes(project.id, runnerChecks) : [];
    const lessons = this.lessons.forTask(this.taskRow(task.key));
    const accepted = this.acceptedWork(task, settings);
    const epicTitle = task.epic ? this.taskRow(task.epic).title : null;
    const matched = sections.filter((sec) => sectionMatches(sec, task, epicTitle));
    const product = this.lead.forTask(project.id);
    const brief = [project.agent_brief, ...matched.map((sec) => `## ${sectionTitle(sec)}\n\n${sec.body}`)].filter(Boolean).join('\n\n');
    // The resume note goes right after the title, so it's read before the description.
    const { id, key, project: projectKey, number, external_id: externalId, title, checkpoint, ...rest } = task;
    return {
      id,
      key,
      project: projectKey,
      number,
      external_id: externalId,
      title,
      checkpoint,
      ...(drift && { context_drift: drift }),
      ...(accepted && { accepted_work: accepted }),
      ...rest,
      agent_brief: brief,
      ...(matched.length && { brief_sections: matched.map(sectionTitle) }),
      ...(lessons.length && { lessons }),
      ...(product && { product }),
      ...(checks.length && { checks }),
      ...(runnerChecks && { runner_checks: runnerChecksNote(runnerChecks, agentChecksFor(settings), quick) }),
      ...(quick.length && { quick_checks: quick }),
      ...(decisions.length && { decisions }),
      ...(others.length && { other_decisions: otherDecisions(projectKey, others) }),
    };
  }

  claimRow(row, agent, force, role = 'agent') {
    const key = taskKey(row);
    if (row.type === 'epic') throw new ApiError(409, `${key} is an epic; claim one of its tasks instead`);
    if (row.status === 'review') return this.claimReviewRow(row, agent, force, role);
    if (!force) {
      if (row.assignee && row.assignee !== agent) {
        const when = this.claimedAt(row);
        const expired = this.expiredClaimFor(row, agent);
        const detail = expired
          ? ` (your claim expired at ${expired.created_at}; ${row.assignee} took it at ${when})`
          : when
            ? ` (since ${when})`
            : '';
        throw new ApiError(409, `${key} is already claimed by ${row.assignee}${detail}`, {
          assignee: row.assignee,
          ...(when && { claimed_at: when }),
          ...(expired && { expired_at: expired.created_at }),
        });
      }
      if (row.status === 'done') throw new ApiError(409, `${key} is already done`);
      const open = this.q(DEPENDENCIES_SQL).all(row.id).filter((d) => d.status !== 'done');
      if (open.length) {
        const keys = open.map((d) => d.key);
        throw new ApiError(409, `${key} is blocked by ${keys.join(', ')}`, { blocked_by: keys });
      }
      const pending = JSON.parse(row.prerequisites).filter((p) => !p.done).map((p) => p.text);
      if (pending.length) {
        const yours = this.settingsFor(row.project_id).hands_off
          ? ` ${row.project_key} is hands-off: do them yourself, then tick them (update_task prerequisites: ["[x] <text>"]) and claim again.`
          : '';
        throw new ApiError(409, `${key} is waiting on the Director's prerequisites: ${pending.map((p) => `"${p}"`).join(', ')}${yours}`, {
          prerequisites: pending,
        });
      }
      if (row.waiting_question !== null && row.assignee !== agent) {
        throw new ApiError(409, `${key} is waiting on the Director: "${row.waiting_question}"`, { waiting_on_director: true });
      }
      // Claiming skips To Do, so it needs what To Do needs.
      if (row.status === 'backlog') this.assertReady({ ...row, status: 'todo' }, role, 'be claimed');
    }
    const status = 'in_progress';
    this.bets.assertMayMove(row, status);
    const ts = now();
    const stamps = statusTimestamps(row, status, ts);
    this.q(
      'UPDATE tasks SET shelved = 0, assignee = ?, status = ?, started_at = ?, completed_at = ?, updated_at = ? WHERE id = ?',
    ).run(agent, status, stamps.started_at, stamps.completed_at, ts, row.id);
    if (status !== row.status) this.placeInColumn(row.project_id, status, row.id);
    this.lessons.forTask(row, { claim: true });
    this.log(row.project_id, row.id, key, agent, 'claimed', {
      changes: { status: [row.status, status], assignee: [row.assignee, agent] },
    });
    return this.formatTask(this.taskRow(row.id));
  }

  // Tasks this agent holds in progress, parked or not, with the activity ids of the last answer to a
  // blocking question and of the agent's own last action on them (ids, unlike timestamps, never tie).
  heldRows(projectId, name) {
    return this.q(
      `SELECT t.id,
         (SELECT MAX(aa.id) FROM activity aa
           WHERE aa.task_id = t.id AND aa.action = 'answered' AND json_extract(aa.detail, '$.blocking') = 1) AS answered_seq,
         (SELECT MAX(ma.id) FROM activity ma WHERE ma.task_id = t.id AND ma.actor = ?) AS own_seq
       FROM tasks t WHERE t.project_id = ? AND t.status = 'in_progress' AND t.assignee = ? AND ${NOT_EPIC_SQL} ORDER BY t.id`,
    )
      .all(name, projectId, name)
      .map((r) => ({ ...this.taskRow(r.id), answered_seq: r.answered_seq, own_seq: r.own_seq }));
  }

  // Claims the first "To Do" task in board order (priority, then position) that is
  // unblocked and either unassigned or pre-assigned to this agent. A held task whose blocking question
  // was answered since the agent last acted on it comes back first (resumed: true); then work that
  // review sent back to it, since it still has the context. Other held tasks aren't handed out: a
  // parallel session under the same name may be working them (claimNextResponse lists them). Atomic.
  async claimNext(projectKey, agent, { labels, types, milestone, epic, sprint, new_only: newOnly } = {}) {
    const name = requireAgent(agent);
    const wantLabels = csv(labels);
    const wantTypes = csv(types).map((t) => oneOf(t, TYPES, 'type'));
    let resumed = false;
    const task = this.tx(() => {
      const project = this.projectRow(projectKey);
      this.reclaimExpiredClaims(project.id);
      const milestoneId = milestone ? this.milestoneRow(milestone, project.id).id : null;
      const epicId = epic ? this.epicRow(epic, project.id).id : null;
      const sprintId = sprint ? this.sprintRow(sprint, project.id).id : null;
      const candidates = this.q(
        `${TASK_SELECT}
         WHERE t.project_id = ? AND t.status = 'todo' AND (t.assignee IS NULL OR t.assignee = ?)
           AND ${NOT_EPIC_SQL} AND NOT ${BLOCKED_SQL} AND (NOT ${WAITING_SQL} OR t.assignee = ?)
         ORDER BY ${BOARD_ORDER_SQL}`,
      ).all(project.id, name, name);
      const wanted = (row) => {
        const rowLabels = JSON.parse(row.labels);
        if (milestoneId !== null && row.milestone_id !== milestoneId) return false;
        if (epicId !== null && row.epic_id !== epicId) return false;
        if (sprintId !== null && row.sprint_id !== sprintId) return false;
        if (wantTypes.length && !wantTypes.includes(row.type)) return false;
        if (wantLabels.length && !wantLabels.some((l) => rowLabels.includes(l))) return false;
        return true;
      };
      if (newOnly !== true && newOnly !== 'true') {
        // An answer the holder hasn't acted on yet, earliest first. Logging the resume counts as acting,
        // so a second session under the same name gets new work instead of the same task.
        const fresh = (row) => row.answered_seq !== null && (row.own_seq === null || row.answered_seq > row.own_seq);
        const [answered] = this.heldRows(project.id, name)
          .filter((row) => row.waiting_question === null && fresh(row) && wanted(row))
          .sort((a, b) => a.answered_seq - b.answered_seq);
        if (answered) {
          resumed = true;
          this.log(project.id, answered.id, taskKey(answered), name, 'resumed', {});
          return this.formatTask(this.taskRow(answered.id));
        }
      }
      const pick = candidates.find((row) => row.rework && row.assignee === name && wanted(row)) ?? candidates.find(wanted);
      return pick ? this.claimRow(pick, name, false) : null;
    });
    if (!task) return null;
    this.emit(resumed ? 'task.updated' : 'task.claimed', task.project, task.key);
    const briefing = await this.briefing(task.key, name);
    return resumed ? { ...briefing, resumed: true } : briefing;
  }

  // claim-next's response: {task} when something was claimed, otherwise {task: null, reasons} saying
  // why each of the top 5 To Do cards couldn't be handed to this agent. Either way, held lists the other
  // tasks the caller holds in progress, to pick back up on purpose with claim_task.
  async claimNextResponse(projectKey, agent, filters = {}) {
    const task = await this.claimNext(projectKey, agent, filters);
    const project = this.projectRow(projectKey);
    const name = agentName(agent);
    const held = (name ? this.heldRows(project.id, name) : [])
      .filter((row) => taskKey(row) !== task?.key)
      .map((row) => ({
        key: taskKey(row),
        title: row.title,
        last_activity_at: row.last_activity_at ?? row.updated_at,
        ...(row.waiting_question !== null && { waiting_on_director: true }),
      }))
      .sort((a, b) => b.last_activity_at.localeCompare(a.last_activity_at));
    const withHeld = held.length ? { held } : {};
    if (task) return { task, ...withHeld };
    const reasons = this.explainEmptyClaim(projectKey, agent, filters);
    const todo = this.q(`SELECT COUNT(*) AS n FROM tasks t WHERE t.project_id = ? AND t.status = 'todo' AND ${NOT_EPIC_SQL}`).get(project.id).n;
    return {
      task: null,
      reasons,
      ...withHeld,
      ...(!todo && { hint: 'The To Do column is empty: nothing is ready. New work sits in backlog until the human moves it.' }),
    };
  }

  explainEmptyClaim(projectKey, agent, { labels, types, milestone, epic, sprint } = {}) {
    const name = agentName(agent);
    const project = this.projectRow(projectKey);
    const wantLabels = csv(labels);
    const wantTypes = csv(types).map((t) => oneOf(t, TYPES, 'type'));
    const milestoneRow = milestone ? this.milestoneRow(milestone, project.id) : null;
    const epicRow = epic ? this.epicRow(epic, project.id) : null;
    const sprintRow = sprint ? this.sprintRow(sprint, project.id) : null;
    // Why a task falls outside the caller's filters.
    const filteredOut = (row) => {
      const why = [];
      const rowLabels = JSON.parse(row.labels);
      if (milestoneRow && row.milestone_id !== milestoneRow.id) why.push(`not in milestone ${milestoneRow.name}`);
      if (epicRow && row.epic_id !== epicRow.id) why.push(`not in epic ${taskKey(epicRow)}`);
      if (sprintRow && row.sprint_id !== sprintRow.id) why.push(`not in sprint ${sprintRow.name}`);
      if (wantTypes.length && !wantTypes.includes(row.type)) why.push(`type ${row.type}, not ${wantTypes.join('/')}`);
      if (wantLabels.length && !wantLabels.some((l) => rowLabels.includes(l))) why.push(`no label ${wantLabels.join('/')}`);
      return why;
    };
    // The caller's own parked tasks that match its filters come first: they're its work, waiting on the human.
    const parked = (name ? this.heldRows(project.id, name) : [])
      .filter((row) => row.waiting_question !== null && !filteredOut(row).length)
      .map((row) => {
        const asked = this.q('SELECT asked_at FROM questions WHERE task_id = ? AND blocking = 1 AND answered_at IS NULL ORDER BY id LIMIT 1').get(row.id);
        const first = row.waiting_question.split('\n')[0].slice(0, 120);
        return { key: taskKey(row), title: row.title, why: `yours, waiting on the Director: "${first}" (asked ${asked.asked_at.slice(0, 16).replace('T', ' ')} UTC)` };
      });
    const todo = this.q(`${TASK_SELECT} WHERE t.project_id = ? AND t.status = 'todo' AND ${NOT_EPIC_SQL} ORDER BY ${BOARD_ORDER_SQL} LIMIT 5`)
      .all(project.id)
      .map((row) => {
        const why = [];
        if (row.assignee && row.assignee !== name) why.push(`assigned to ${row.assignee}`);
        for (const d of this.q(DEPENDENCIES_SQL).all(row.id).filter((d) => d.status !== 'done')) why.push(`blocked by ${d.key} (${d.status})`);
        for (const p of JSON.parse(row.prerequisites).filter((p) => !p.done)) why.push(`prerequisite: ${p.text}`);
        if (row.waiting_question !== null && !(row.assignee && row.assignee === name)) why.push(`waiting on Director: "${row.waiting_question.split('\n')[0].slice(0, 120)}"`);
        why.push(...filteredOut(row));
        return { key: taskKey(row), title: row.title, why: why.join('; ') || 'available' };
      });
    return [...parked, ...todo];
  }

  claimedAt(row) {
    if (!row.assignee) return null;
    const last = this.q(
      "SELECT created_at FROM activity WHERE task_id = ? AND action = 'claimed' AND actor = ? ORDER BY id DESC LIMIT 1",
    ).get(row.id, row.assignee);
    return last?.created_at ?? row.started_at ?? row.updated_at ?? null;
  }

  // Most recent claim_expired event for actor on row if actor never claimed, released or submitted it since.
  expiredClaimFor(row, actor) {
    if (!actor) return null;
    const events = this.q(
      `SELECT actor, action, detail, created_at FROM activity
       WHERE task_id = ? AND action IN ('claimed', 'released', 'claim_expired', 'submitted', 'reviewed', 'shelved')
       ORDER BY id DESC`,
    ).all(row.id);
    for (const ev of events) {
      if (ev.action === 'claim_expired') {
        if (same(JSON.parse(ev.detail).previous_assignee, actor)) return ev;
        continue;
      }
      if (['claimed', 'released', 'submitted'].includes(ev.action) && same(ev.actor, actor)) return null;
    }
    return null;
  }

  // Non-null when row is unassigned because actor's own claim expired and nobody else took, moved or shelved it since.
  canReclaimExpired(row, actor) {
    if (row.assignee || row.shelved || !actor || !['todo', 'backlog'].includes(row.status)) return null;
    const events = this.q(
      `SELECT actor, action, detail, created_at FROM activity
       WHERE task_id = ? AND action IN ('claimed', 'released', 'claim_expired', 'submitted', 'reviewed', 'shelved', 'escalated', 'rework_unpinned', 'merged', 'updated')
       ORDER BY id DESC`,
    ).all(row.id);
    for (const ev of events) {
      if (ev.action === 'updated') {
        const changes = (() => {
          try {
            return JSON.parse(ev.detail)?.changes;
          } catch {
            return null;
          }
        })();
        // Ordinary edits (title, description, labels, etc.) may follow an expiry; status, assignee or shelved changes must not be undone.
        if (changes && (Object.hasOwn(changes, 'status') || Object.hasOwn(changes, 'assignee') || Object.hasOwn(changes, 'shelved'))) {
          return null;
        }
        continue;
      }
      if (ev.action !== 'claim_expired') return null;
      return same(JSON.parse(ev.detail).previous_assignee, actor) ? ev : null;
    }
    return null;
  }

  reclaimExpiredIfOurs(row, actor, role = 'agent') {
    if (role === 'director') return null;
    const expired = this.canReclaimExpired(row, actor);
    if (!expired) return null;
    this.claimRow(row, actor, false, role);
    const cp = row.checkpoint ? (() => { try { return JSON.parse(row.checkpoint); } catch { return null; } })() : null;
    if (cp?.by === 'system' && /^Claim by .+ expired after /.test(cp.body ?? '')) {
      this.q('UPDATE tasks SET checkpoint = NULL WHERE id = ?').run(row.id);
    }
    return {
      expired_at: expired.created_at,
      note: `Your claim on ${taskKey(row)} expired at ${expired.created_at}, so it was claimed again for you.`,
    };
  }

  assertTaskHolder(row, actor, role = 'agent') {
    if (role === 'director' || !row.assignee || row.assignee === actor) return;
    const key = taskKey(row);
    const when = this.claimedAt(row);
    const expired = this.expiredClaimFor(row, actor);
    const extra = expired
      ? ` (Your claim expired at ${expired.created_at}; ${row.assignee} took it at ${when}.)`
      : when
        ? ` (Claimed at ${when}.)`
        : '';
    throw new ApiError(
      403,
      `${key} is held by ${row.assignee}. Pass agent: "${row.assignee}" if that's you, or claim it first.${extra}`,
      { assignee: row.assignee, ...(when && { claimed_at: when }), ...(expired && { expired_at: expired.created_at }) },
    );
  }

  // force releases another agent's claim (say, one it abandoned); anyone may.
  // Keeps a claim (work or review) from expiring while its agent is busy. The bridge sends one a minute.
  // Optional minutes (1-240) holds the claim past claim_ttl_minutes during long checks; sleep still does not count.
  // by_program: the agent doesn't get to see the answer, so what others changed on its task waits for its own next call.
  heartbeat(ref, agent, { minutes, by_program: byProgram = false } = {}) {
    const name = requireAgent(agent);
    const row = this.taskRow(ref);
    const held = this.keepClaim(row, name, minutes);
    const news = byProgram === true ? [] : this.news.take(row, name);
    if (news.length) this.emit('task.updated', row.project_key, taskKey(row));
    return withNews(held, news);
  }

  keepClaim(row, name, minutes) {
    const key = taskKey(row);
    const holder = row.status === 'review' ? row.review_assignee : row.status === 'in_progress' ? row.assignee : null;
    if (!same(holder, name)) {
      if (holder) {
        const when = row.status === 'review' ? (row.review_claimed_at ?? row.updated_at ?? null) : this.claimedAt(row);
        const expired = row.status === 'in_progress' ? this.expiredClaimFor(row, name) : null;
        const why = expired
          ? `: your claim expired at ${expired.created_at}; ${holder} took it at ${when}.`
          : when
            ? `: ${holder} claimed it at ${when}.`
            : '';
        throw new ApiError(409, `${key} isn't claimed by ${name}${why}`, {
          assignee: holder,
          ...(when && { claimed_at: when }),
          ...(expired && { expired_at: expired.created_at }),
        });
      }
      const expired = this.expiredClaimFor(row, name);
      if (expired) {
        throw new ApiError(409, `${key} isn't claimed by ${name}: your claim expired at ${expired.created_at}. Claim it again (claim_task ${key}).`, {
          assignee: null,
          expired_at: expired.created_at,
        });
      }
      throw new ApiError(409, `${key} isn't claimed by ${name}`, { assignee: holder });
    }
    const ttlMinutes = this.effectiveClaimTtl(row.project_id);
    const ttlMs = ttlMinutes * 60_000;
    const at = this.awake.look();
    let holdMs = null;
    if (minutes !== undefined && minutes !== null) {
      const n = Number(minutes);
      if (!Number.isFinite(n) || n < 1 || n > MAX_HEARTBEAT_MINUTES) {
        throw new ApiError(400, `minutes must be a number between 1 and ${MAX_HEARTBEAT_MINUTES}`);
      }
      holdMs = Math.round(n * 60_000);
      this.beats.set(row.id, at, holdMs);
      const effectiveMs = Math.max(holdMs, ttlMs);
      return {
        key,
        claimed_by: holder,
        minutes: Math.round(effectiveMs / 60_000),
        held_until: new Date(at + effectiveMs).toISOString(),
      };
    }
    const prev = this.beats.hold(row.id);
    if (prev?.hold_ms) {
      const remaining = prev.hold_ms - this.awake.since(prev.at);
      if (remaining > ttlMs) {
        return {
          key,
          claimed_by: holder,
          minutes: Math.round(remaining / 60_000),
          held_until: new Date(at + remaining).toISOString(),
        };
      }
    }
    this.beats.set(row.id, at, null);
    if (ttlMs > 0) {
      return {
        key,
        claimed_by: holder,
        minutes: ttlMinutes,
        held_until: new Date(at + ttlMs).toISOString(),
      };
    }
    return { key, claimed_by: holder };
  }

  releaseTask(ref, agent, { status, force = false, checkpoint, interrupted = null, role = 'agent' } = {}) {
    const name = agentName(agent);
    const note = checkpoint === undefined ? undefined : makeCheckpoint(checkpoint, name ?? 'anonymous');
    // On a team board people take over from an agent that went quiet, or its token is revoked. Claims also run out by themselves.
    const mayForce = role === 'director' || !this.access.limited;
    if (force && !mayForce) throw new ApiError(403, "Only the task's holder can release it, or a person in the team");
    const task = this.tx(() => {
      const row = this.taskRow(ref);
      const key = taskKey(row);
      // Releasing a review claim keeps the task in review with its original submitter.
      if (row.status === 'review' && !status && row.review_assignee && (row.review_assignee === name || force || role === 'director')) {
        const ts = now();
        this.q('UPDATE tasks SET review_assignee = NULL, review_claimed_at = NULL, updated_at = ? WHERE id = ?').run(ts, row.id);
        this.log(row.project_id, row.id, key, name ?? 'anonymous', 'review_released', {
          review_assignee: [row.review_assignee, null],
        });
        return this.formatTask(this.taskRow(row.id));
      }
      if (row.assignee && row.assignee !== name && !force && role !== 'director') {
        throw new ApiError(409, `${key} is claimed by ${row.assignee}, not ${name ?? 'you'}. Only its holder releases it${mayForce ? `; if ${row.assignee} abandoned it, pass force: true` : ', or a person in the team'}.`, {
          assignee: row.assignee,
        });
      }
      let next = status ? normStatus(status) : row.status === 'in_progress' ? 'todo' : row.status;
      // A plain release of a task that isn't ready (say, a field was cleared) returns it to backlog instead.
      if (!status && next === 'todo' && role !== 'director' && this.missingFields(row).length) next = 'backlog';
      assertAgentStatusChange({ ...row, assignee: name }, next, name, role, this.settingsFor(row.project_id).hands_off);
      this.assertClosable(row, next, name, role);
      if (next !== row.status) this.assertReady({ ...row, status: next }, role);
      this.bets.assertMayMove(row, next);
      const ts = now();
      const stamps = statusTimestamps(row, next, ts);
      this.q(
        // No checkpoint keeps the note; an empty one ("") clears it.
        `UPDATE tasks SET assignee = NULL, review_assignee = NULL, review_claimed_at = NULL, status = ?, started_at = ?, completed_at = ?, updated_at = ?${note === undefined ? '' : ', checkpoint = ?'} WHERE id = ?`,
      ).run(next, stamps.started_at, stamps.completed_at, ts, ...(note === undefined ? [] : [note]), row.id);
      if (next !== row.status) this.placeInColumn(row.project_id, next, row.id);
      this.unshelve(row, next, role);
      this.log(row.project_id, row.id, key, name ?? 'anonymous', 'released', {
        changes: { status: [row.status, next], assignee: [row.assignee, null] },
        ...(note && { checkpoint: JSON.parse(note).body.slice(0, 300) }),
        // Somebody said where it goes, and not the board.
        ...(status && next !== row.status && { chosen: true }),
        // Not the task's fault, so it doesn't count towards replanning it (see handedBack).
        ...(interrupted && { interrupted }),
      });
      const released = this.formatTask(this.taskRow(row.id));
      return !status && next === 'backlog' && row.status === 'in_progress'
        ? withWarnings(released, [`Released to backlog, not todo: ${readinessWarning(released.missing_fields)}`])
        : released;
    });
    this.emit('task.released', task.project, task.key);
    return task;
  }

  // ------------------------------------------------------ criteria & review

  // Tick (or untick) acceptance criteria by 0-based index or exact text. An item may be
  // {item, evidence} to record how it was verified (a test name, command output, file:line);
  // a top-level "evidence" applies to items without their own. Director (owner: human) items
  // can only be ticked by the human.
  checkCriteria(ref, { items, done = true, evidence } = {}, actor, { role = 'agent' } = {}) {
    const task = this.tx(() => {
      const row = this.taskRow(ref);
      const key = taskKey(row);
      const reclaimed = !row.assignee ? this.reclaimExpiredIfOurs(row, actor, role) : null;
      const current = reclaimed ? this.taskRow(row.id) : row;
      if (!current.assignee && role !== 'director') {
        const expired = this.expiredClaimFor(current, actor);
        if (expired) {
          throw new ApiError(
            409,
            `${key} isn't claimed by ${actor}: your claim expired at ${expired.created_at}, and the task changed since. Claim it again (claim_task ${key}) if it should still be worked on.`,
            { assignee: null, expired_at: expired.created_at },
          );
        }
      }
      this.assertTaskHolder(current, actor, role);
      const criteria = readCriteria(current.criteria);
      const refs = items === undefined || items === null ? [] : Array.isArray(items) ? items : [items];
      const named = (r) => {
        const entry = r !== null && typeof r === 'object' ? r : { item: r };
        return String(entry.item ?? entry.index ?? entry.text ?? '').trim();
      };
      this.news.assertRead(current, refs.map(named), actor, role, key);
      if (!criteria.length) throw new ApiError(400, `${key} has no acceptance criteria`);
      if (!refs.length) throw new ApiError(400, 'items is required: criterion indexes (0-based) or exact texts');
      const shared = text(evidence, 'evidence', { max: 2000 }) || undefined;
      const value = done !== false && done !== 'false';
      const picks = new Map();
      for (const r of refs) {
        const s = named(r);
        const i = /^\d+$/.test(s) ? Number(s) : criteria.findIndex((c) => c.text === s);
        if (i < 0 || i >= criteria.length) {
          throw new ApiError(400, `No criterion ${JSON.stringify(r)} on ${key}; it has ${criteria.length} (indexes 0-${criteria.length - 1})`);
        }
        if (criteria[i].owner === 'human' && role !== 'director') throw humanItemError(key, criteria[i]);
        picks.set(i, text(r?.evidence, 'evidence', { max: 2000 }) || shared);
      }
      const changed = [];
      for (const [i, proof] of picks) {
        const c = criteria[i];
        const nextEvidence = value ? (proof ?? c.evidence) : proof;
        if (c.done === value && c.evidence === nextEvidence) continue;
        c.done = value;
        if (nextEvidence) c.evidence = nextEvidence;
        else delete c.evidence;
        changed.push(i);
      }
      const news = this.news.take(current, actor, role);
      if (!changed.length) {
        const out = withNews(this.formatTask(current), news);
        return reclaimed ? { ...out, reclaimed: true, note: reclaimed.note } : out;
      }
      this.q('UPDATE tasks SET criteria = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(criteria), now(), current.id);
      this.news.own(current, this.taskRow(current.id), actor, role);
      this.log(current.project_id, current.id, key, actor, 'criteria_checked', {
        done: value,
        items: changed.map((i) => criteria[i].text),
        ...(changed.some((i) => criteria[i].evidence) && { evidence: changed.map((i) => criteria[i].evidence ?? null) }),
        progress: criteriaSummary(criteria),
      });
      const out = withNews(this.formatTask(this.taskRow(current.id)), news);
      return reclaimed ? { ...out, reclaimed: true, note: reclaimed.note } : out;
    });
    this.emit('task.updated', task.project, task.key);
    return task;
  }

  // Moves the description's "- [ ]" checklist into criteria (for tasks written before criteria existed).
  extractCriteria(ref, actor, { role = 'agent' } = {}) {
    const task = this.tx(() => {
      const row = this.taskRow(ref);
      const key = taskKey(row);
      const { items, description } = extractChecklist(row.description);
      if (!items.length) throw new ApiError(400, `${key}'s description has no "- [ ]" checklist lines to convert`);
      const news = this.news.take(row, actor, role);
      const before = readCriteria(row.criteria);
      const criteria = withExtracted(before, items, role);
      this.q('UPDATE tasks SET criteria = ?, description = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(criteria), description, now(), row.id);
      this.log(row.project_id, row.id, key, actor, 'updated', {
        changes: { description: 'edited', criteria: [criteriaSummary(before), criteriaSummary(criteria)] },
      });
      this.news.own(row, this.taskRow(row.id), actor, role);
      return withNews({ ...this.formatTask(this.taskRow(row.id)), extracted: items.length }, news);
    });
    this.emit('task.updated', task.project, task.key);
    return task;
  }

  // The Director ticks (or unticks) prerequisites by 0-based index or exact text.
  checkPrerequisites(ref, { items, done = true } = {}, actor, { role = 'agent' } = {}) {
    const task = this.tx(() => {
      const row = this.taskRow(ref);
      const key = taskKey(row);
      // In a hands-off project the agent that did the setup step ticks it.
      if (role !== 'director' && !this.settingsFor(row.project_id).hands_off) {
        throw new ApiError(403, 'Only the Director ticks prerequisites (from the board)');
      }
      const list = JSON.parse(row.prerequisites);
      const refs = items === undefined || items === null ? [] : Array.isArray(items) ? items : [items];
      if (!refs.length) throw new ApiError(400, 'items is required: prerequisite indexes (0-based) or exact texts');
      const value = done !== false && done !== 'false';
      const indexes = refs.map((r) => {
        const s = String(r).trim();
        const i = /^\d+$/.test(s) ? Number(s) : list.findIndex((p) => p.text === s);
        if (i < 0 || i >= list.length) throw new ApiError(400, `No prerequisite ${JSON.stringify(r)} on ${key}; it has ${list.length}`);
        return i;
      });
      const changed = [...new Set(indexes)].filter((i) => list[i].done !== value);
      if (!changed.length) return this.formatTask(row);
      for (const i of changed) list[i].done = value;
      this.q('UPDATE tasks SET prerequisites = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(list), now(), row.id);
      this.log(row.project_id, row.id, key, actor, 'prerequisites_checked', {
        done: value,
        items: changed.map((i) => list[i].text),
        progress: criteriaSummary(list),
      });
      return this.formatTask(this.taskRow(row.id));
    });
    this.emit('task.updated', task.project, task.key);
    return task;
  }

  reviewRound(taskId) {
    return this.q("SELECT COUNT(*) AS n FROM activity WHERE task_id = ? AND action = 'submitted'").get(taskId).n;
  }

  // How many rounds after `since` ended only in a merge conflict, and count toward no limit. Those that handed in a commit again that had
  // come back for conflicts already do count, or accepted work could go round for ever.
  conflictRounds(taskId, since) {
    let [round, conflicts] = [0, 0];
    const events = this.taskEvents(taskId);
    for (const [i, { action, detail }] of events.entries()) {
      if (action === 'submitted') round += 1;
      else if (round > since && isConflictBounce(action, detail) && !conflictedBefore(events.slice(0, i), detail.commit)) conflicts += 1;
    }
    return conflicts;
  }

  taskEvents(taskId) {
    return this.q('SELECT action, detail FROM activity WHERE task_id = ? ORDER BY id')
      .all(taskId)
      .map(({ action, detail }) => ({ action, detail: JSON.parse(detail) }));
  }

  // For the briefing of accepted work that a merge conflict sent back: {commit, conflicts, note}, or null. The builder gets it while the
  // conflict is what it works on, the reviewer until the work is accepted again.
  acceptedWork(task, settings) {
    const building = ['todo', 'in_progress'].includes(task.status) && task.rework;
    if (!building && task.status !== 'review') return null;
    const found = acceptedBeforeConflict(this.taskEvents(task.id));
    if (!found || (building && !found.latest)) return null;
    const base = [Boolean(settings.pull_requests), settings.base_branch ?? task.repo?.base_branch];
    const note = building ? reworkNote(found, mergeStep(...base)) : reviewNote(found, task.handoff?.commit_sha ?? task.handoff?.commit, ...base);
    return { commit: found.commit, conflicts: found.files, note };
  }

  // An agent hands finished work to the human: what changed, where, and how to check it.
  async submitForReview(ref, input, actor, { role = 'agent' } = {}) {
    const submittable = (row, { allowExpired = false } = {}) => {
      const key = taskKey(row);
      if (row.type === 'epic') throw new ApiError(400, `${key} is an epic; submit its tasks instead`);
      if (row.status === 'done') throw new ApiError(409, `${key} is already done`);
      if (role !== 'director' && !row.assignee) {
        if (allowExpired && this.canReclaimExpired(row, actor)) return key;
        const expired = this.expiredClaimFor(row, actor);
        if (expired) {
          throw new ApiError(
            409,
            `${key} isn't claimed by ${actor}: your claim expired at ${expired.created_at}, and the task changed since. Claim it again (claim_task ${key}) if it should still be worked on.`,
            { assignee: null, expired_at: expired.created_at },
          );
        }
        throw new ApiError(409, `${key} isn't claimed. Claim it first (claim_task ${key}), then submit.`);
      }
      this.assertTaskHolder(row, actor, role);
      return key;
    };
    const before = this.taskRow(ref);
    submittable(before, { allowExpired: true });
    const handoff = normHandoff(input, actor);
    if (input.no_code === true || input.no_code === 'true') {
      if (handoff.commit || handoff.branch) throw new ApiError(400, 'no_code is for work that changed no files; leave it out when you pass a commit or branch');
      handoff.no_code = true;
    }
    const results = normCheckResults(input.checks);
    if (results.length) handoff.checks = results;
    const firstCheck = this.firstCheck.read(before, input);
    if (firstCheck) handoff.first_check = firstCheck;
    const words = this.ordinaryWords.read(before, input);
    if (words) handoff.ordinary_words = words;
    const { files: repoMedia, warnings: mediaWarnings } = await this.readRepoMedia(before, handoff.media);
    // Git runs before the transaction (it's asynchronous); the task is re-checked inside it.
    const repoWarnings = [...mediaWarnings, ...(await this.checkHandoff(before, handoff))];
    let reclaimed = null;
    const task = this.tx(() => {
      let row = this.taskRow(before.id);
      if (role !== 'director' && !row.assignee) {
        reclaimed = this.reclaimExpiredIfOurs(row, actor, role);
        if (reclaimed) row = this.taskRow(before.id);
      }
      const key = submittable(row);
      this.bets.assertMayMove(row, 'review');
      this.news.assertTold(row, actor, role, `${key} wasn't submitted and stays in progress: others changed it since you read it. Make sure that your work fits changed_by_others, then submit again.`);
      // Files attached by repo path become attachments; the handoff keeps their URLs in place.
      for (const file of repoMedia) {
        const { url } = this.insertAttachment(row, file, actor);
        handoff.media = handoff.media.map((m) => (m === file.entry ? url : m));
      }
      const { checks, verification } = this.settingsFor(row.project_id);
      const wording = this.glossaryFindings(row.project_id, { handoff }).map(glossaryWarning);
      // With a runner on the job, what the agent reported about the checks doesn't matter.
      const warnings = [...repoWarnings, ...(verification ? [] : checkWarnings(checks, results, handoff.files)), ...wording];
      // After the repo: media are attached, so that they count.
      if (handoff.files.some(isPageFile) && !this.hasImageFrom(row.id, handoff.submitted_by)) warnings.push(lookWarning(key));
      // Whoever has fixed it knows best, also when the board made the task and could not tell.
      warnings.push(...this.askForCause(this.formatTask(row)));
      if (warnings.length) handoff.warnings = warnings;
      const stamps = statusTimestamps(row, 'review', handoff.submitted_at);
      this.q(
        // The resume note is about unfinished work; once it's submitted, it would only mislead a rework briefing.
        `UPDATE tasks SET status = 'review', handoff = ?, rework = 0, checkpoint = NULL, review_assignee = NULL, review_claimed_at = NULL, started_at = ?, completed_at = ?, updated_at = ? WHERE id = ?`,
      ).run(JSON.stringify(handoff), stamps.started_at, stamps.completed_at, handoff.submitted_at, row.id);
      if (row.status !== 'review') this.placeInColumn(row.project_id, 'review', row.id);
      this.unshelve(row, 'review', role);
      this.requestProof(row, handoff, actor);
      this.log(row.project_id, row.id, key, actor, 'submitted', {
        round: this.reviewRound(row.id) + 1,
        who: this.reviewers.record(row.project_id, actor, role),
        summary: handoff.summary.slice(0, 300),
        ...(row.status !== 'review' && { changes: { status: [row.status, 'review'] } }),
      });
      return this.formatTask(this.taskRow(row.id));
    });
    this.emit('task.moved', task.project, task.key);
    const unchecked = task.criteria.filter((c) => !c.done && c.owner !== 'human').map((c) => c.text);
    const forDirector = task.criteria.filter((c) => !c.done && c.owner === 'human').map((c) => c.text);
    return {
      ...task,
      ...(reclaimed && { reclaimed: true, note: reclaimed.note }),
      ...(unchecked.length && { unchecked_criteria: unchecked }),
      ...(forDirector.length && { awaiting_director: forDirector }),
      ...((task.handoff.warnings || task.handoff.violations || task.no_reviewer) && {
        warnings: [...(task.handoff.warnings ?? []), ...(task.handoff.violations ?? []).map((v) => v.message), ...(task.no_reviewer ? [task.no_reviewer] : [])],
      }),
    };
  }

  // Compares a handoff with the project's repo: the commit exists, and the files are the ones it changed. A commit that isn't there is
  // a 409, since nobody can review it. When no runner can look right now, the work goes in all the same: the handoff says what
  // wasn't checked, and finishRepoChecks does it once there is one. Returns warnings, and fills in what it learned.
  async checkHandoff(row, handoff) {
    const settings = this.settingsFor(row.project_id);
    const git = this.repoFor(row.project_id);
    const proven = settings.verification || landsLater(settings);
    // A first check that no file had to change for is tried on the base branch as it is.
    if (git && handoff.first_check && handoff.no_code) {
      const base = await git.head(await this.baseOf(git, settings)).catch((err) => {
        if (!(err instanceof RepoUnavailable)) throw err;
        return null;
      });
      if (base) {
        handoff.commit = base.sha;
        delete handoff.no_code;
      }
    }
    if (!git || !proven) delete handoff.no_code;
    const stays = `${taskKey(row)} stays ${row.status === 'in_progress' ? 'in progress' : `in ${row.status}`}.`;
    if (git && proven && !handoff.commit && !handoff.branch && !handoff.no_code) {
      throw new ApiError(409, `The runner checks a commit, and this handoff names none. Commit your work and pass commit (or no_code: true if the task changed no files). ${stays}`);
    }
    let found = { warnings: [], unlisted: [] };
    if (git && (handoff.commit || handoff.branch)) {
      try {
        found = await this.compareWithRepo(handoff, git, settings);
      } catch (err) {
        if (!(err instanceof RepoUnavailable)) throw err;
        const listed = handoff.files.length ? ' (the files you listed were)' : '';
        handoff.repo_unchecked = `${err.message}, so the board didn't check that ${handoff.commit ? `commit ${handoff.commit}` : `branch "${handoff.branch}"`} exists, which files it changed, or whether those are protected or outside the task's scope${listed}. It will once the runner is back${proven ? ', and the work can only be accepted after that' : ''}.`;
        found.warnings = [handoff.repo_unchecked];
      }
      if (found.missing) {
        // Only the machines that are connected were asked, and the agent's own isn't one of them.
        const away = this.machinesAway(row.project_id, currentCaller()?.user?.username);
        if (!away.length) throw new ApiError(409, `${found.missing}${this.machinesAsked(row.project_id)} ${stays}`, found.details);
        handoff.repo_unchecked = `${away.join(' and ')} ${away.length > 1 ? "aren't" : "isn't"} connected, and no other machine has ${handoff.commit ? `commit ${handoff.commit}` : `branch "${handoff.branch}"`}, so the board didn't check it. It will once that machine's runner is back${proven ? ', and the work can only be accepted after that' : ''}.`;
        found = { warnings: [handoff.repo_unchecked], unlisted: [] };
      }
    }
    Object.assign(handoff, found.learned);
    this.flagPaths(row, handoff, settings, found.unlisted);
    return found.warnings;
  }

  // Machines of this person's that have the project's code and aren't connected: what the others lack may be there.
  machinesAway(projectId, owner) {
    if (this.settingsFor(projectId).repo_source !== 'runner') return [];
    return this.jobs.away(this.q('SELECT * FROM projects WHERE id = ?').get(projectId), owner);
  }

  machinesAsked(projectId) {
    const { repo_source: source } = this.settingsFor(projectId);
    const asked = source === 'runner' ? this.reads.machines(this.q('SELECT key FROM projects WHERE id = ?').get(projectId).key).filter((m) => m.owner) : [];
    return asked.length ? ` The board asked ${asked.map((m) => m.name).join(' and ')}; if it is on another machine, start the runner there.` : '';
  }

  // {missing, details} when the repo doesn't have the work, else {learned, unlisted, warnings}: what the handoff should say, changed
  // files the agent left out of its list, and what to tell it. Changes nothing itself.
  async compareWithRepo(handoff, git, settings) {
    const warnings = [];
    const learned = {};
    let unlisted = [];
    let head = null;
    // git can fail for reasons of its own, and the work is not to blame for that.
    const unasked = (ref, what) => {
      const why = git.troubleWith?.(ref);
      return why && { missing: `The board couldn't ask git about ${what} in the project repo (${why}). That says nothing about your work: submit again, and if this goes on, the repo needs looking at.`, details: {} };
    };
    if (handoff.commit) {
      head = await git.resolve(handoff.commit);
      if (!head && unasked(handoff.commit, `commit ${handoff.commit}`)) return unasked(handoff.commit, `commit ${handoff.commit}`);
      if (!head) return { missing: `Commit ${handoff.commit} doesn't exist in the project repo. Commit your work, or fix the SHA.`, details: { commit: handoff.commit } };
    }
    if (handoff.branch) {
      if (await git.hasBranch(handoff.branch)) head ??= await git.resolve(handoff.branch);
      else if (!head) {
        return unasked(handoff.branch, `branch "${handoff.branch}"`) || {
          missing: `Branch "${handoff.branch}" doesn't exist in the project repo. Push or create it where ${settings.repo_source === 'runner' ? "the runner's clone is" : 'repo_path points'}, or pass the commit.`,
          details: { branch: handoff.branch },
        };
      } else warnings.push(`Branch "${handoff.branch}" doesn't exist in the project repo.`);
    }
    if (!head) return { warnings, learned, unlisted };
    if (settings.verification || landsLater(settings)) learned.commit_sha = head;
    let baseRef = await this.baseOf(git, settings);
    let base = await git.mergeBase(baseRef, head);
    if (landsLater(settings) && base === head) {
      warnings.push(`${head.slice(0, 10)} is already on ${baseRef}. Work on the task's own branch (see workspace in the briefing), so it only lands once it's accepted.`);
    }
    // Already merged into the base: fall back to the commit's own changes.
    if (base === head && (await git.resolve(`${head}^`))) {
      baseRef = `${head.slice(0, 10)}^`;
      base = await git.resolve(`${head}^`);
    }
    const diff = base ? await git.changedFiles(base, head) : null;
    if (diff) {
      learned.diff_base = { ref: baseRef, sha: base };
      if (!handoff.files.length) {
        learned.files = diff;
        learned.files_derived = true;
      } else {
        const listed = new Set(handoff.files);
        const changed = new Set(diff);
        unlisted = diff.filter((f) => !listed.has(f));
        const untouched = handoff.files.filter((f) => !changed.has(f));
        if (unlisted.length) warnings.push(`Changed since ${baseRef} but missing from files: ${fileList(unlisted)}.`);
        if (untouched.length) warnings.push(`Listed in files but not changed since ${baseRef}: ${fileList(untouched)}.`);
      }
    }
    return { warnings, learned, unlisted };
  }

  // Marks the handoff where the work touched a protected path or left the task's scope. The rules run over every file it touched, the
  // listed ones and the diff's (unlisted), so an agent can't pass them by leaving a file out of its list.
  flagPaths(row, handoff, settings, unlisted) {
    const touched = [...handoff.files, ...unlisted];
    const labels = JSON.parse(row.labels);
    const violations = [];
    const opened = [];
    for (const rule of settings.protected_paths) {
      const hits = touched.filter((f) => matchesGlob(f, rule.glob));
      if (!hits.length || hasUnlockLabel(rule, labels)) continue;
      if (pathUnlocked(rule, labels, settings)) {
        opened.push({ rule: rule.glob, files: hits });
        continue;
      }
      violations.push({
        kind: 'protected_path',
        rule: rule.glob,
        files: hits,
        message: `Protected path ${rule.glob} touched: ${fileList(hits)}.${
          rule.unlock_label
            ? ` Only tasks labeled "${rule.unlock_label}" may change it. Revert it, or ask_director for the "${rule.unlock_label}" label (only the Director can add it).`
            : ' No task may change it. Revert it.'
        }`,
      });
    }
    const scope = JSON.parse(row.scope);
    const outside = scope.length ? touched.filter((f) => !matchesAny(f, scope)) : [];
    if (outside.length) {
      violations.push({ kind: 'out_of_scope', rule: scope.join(', '), files: outside, message: `Outside the task's scope (${scope.join(', ')}): ${fileList(outside)}. Revert it, or widen the scope with update_task and say why.` });
    }
    if (violations.length) handoff.violations = violations;
    // Allowed, so not a violation, but the reviewer should know these files were touched.
    if (opened.length) handoff.protected_changes = opened;
  }

  // Starts finishRepoChecks without waiting for it.
  catchUp(projects) {
    detached(() => this.finishRepoChecks(projects)).catch((err) => console.error(`Couldn't finish the checks that were skipped: ${err.message}`));
  }

  // Work handed in while nobody could read the code: checked now, as submitting would have. In review with a commit that doesn't exist
  // after all, there is nothing to review, so it goes back.
  async finishRepoChecks(projects) {
    for (const key of projects.filter((p) => !this.finishing.has(p))) {
      this.finishing.add(key);
      try {
        const waiting = this.q(
          `SELECT t.id FROM tasks t JOIN projects p ON p.id = t.project_id
           WHERE p.key = ? AND t.status = 'review' AND json_extract(t.handoff, '$.repo_unchecked') IS NOT NULL ORDER BY t.id`,
        ).all(key);
        for (const { id } of waiting) await this.finishRepoCheck(id);
      } catch (err) {
        if (!(err instanceof RepoUnavailable)) throw err; // Next time, then.
      } finally {
        this.finishing.delete(key);
      }
    }
  }

  async finishRepoCheck(id) {
    const before = this.taskRow(id);
    const { submitted_at: round } = JSON.parse(before.handoff);
    const by = this.latestSubmitter(before);
    const git = this.repoFor(before.project_id, by);
    if (!git) return;
    const found = await this.compareWithRepo(JSON.parse(before.handoff), git, this.settingsFor(before.project_id));
    // It may be on the agent's own machine, which isn't the one that connected.
    if (found.missing && this.machinesAway(before.project_id, this.reviewers.who(before.project_id, by).owner).length) return;
    const moved = this.tx(() => {
      const row = this.taskRow(id);
      const handoff = row.handoff ? JSON.parse(row.handoff) : {};
      if (row.status !== 'review' || !handoff.repo_unchecked || handoff.submitted_at !== round) return null;
      const settings = this.settingsFor(row.project_id);
      const key = taskKey(row);
      if (found.missing) {
        const { changes } = this.sendBack(row, { actor: 'runner', heading: 'Sent back by the runner', feedback: `${found.missing} Then submit again.` });
        this.log(row.project_id, row.id, key, 'runner', 'verify_failed', { commit: handoff.commit ?? null, failed: [], message: found.missing, changes });
        return 'task.moved';
      }
      const skipped = handoff.repo_unchecked;
      delete handoff.repo_unchecked;
      delete handoff.violations;
      delete handoff.protected_changes;
      Object.assign(handoff, found.learned);
      this.flagPaths(row, handoff, settings, found.unlisted);
      const checks = settings.verification ? [] : checkWarnings(settings.checks, handoff.checks ?? [], handoff.files);
      handoff.warnings = [...new Set([...found.warnings, ...(handoff.warnings ?? []).filter((w) => w !== skipped), ...checks])];
      if (!handoff.warnings.length) delete handoff.warnings;
      this.q('UPDATE tasks SET handoff = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(handoff), now(), row.id);
      this.requestProof(row, handoff, by);
      this.log(row.project_id, row.id, key, 'runner', 'repo_checked', { commit: handoff.commit ?? handoff.branch, violations: handoff.violations?.length ?? 0 });
      return 'task.updated';
    });
    if (moved) this.emit(moved, before.project_key, taskKey(before));
  }

  // Asks the runner to run the checks on submitted work, where the project wants that. In a tx.
  requestProof(row, handoff, actor) {
    if (!(this.settingsFor(row.project_id).verification || handoff.first_check) || !handoff.commit_sha) {
      this.jobs.cancel(row.id);
      return this.jobs.requestShare(row, handoff, actor);
    }
    const jobId = this.jobs.requestVerify(row, handoff, actor);
    const known = this.q("SELECT * FROM runner_jobs WHERE id = ? AND status = 'passed'").get(jobId);
    if (!known) return;
    const { checks: ran, signed, machine, owner } = JSON.parse(known.result);
    handoff.proof = { job_id: known.id, commit: known.commit_sha, at: known.finished_at, signed: signed === true, ...(machine && { machine }), ...(owner && { owner }), checks: ran.map(asProof) };
    this.q('UPDATE tasks SET handoff = ? WHERE id = ?').run(JSON.stringify(handoff), row.id);
    this.jobs.requestShare(row, handoff, actor);
  }

  // The verdict on a task in review. "accept" moves it to done. "changes" sends it
  // back to To Do, still assigned to the agent that submitted it and flagged as rework, at
  // the top of its priority level; the feedback is posted as a comment the agent will read.
  // It is the Director's, and in a hands-off project any agent's that didn't submit the latest round.
  reviewTask(ref, input = {}, actor, { role = 'agent' } = {}) {
    let limitReached = false;
    let maxRounds = 0;
    let merging = false;
    let learned = null;
    const task = this.tx(() => {
      const row = this.taskRow(ref);
      this.reclaimExpiredClaims(row.project_id);
      const fresh = this.taskRow(row.id);
      const key = taskKey(fresh);
      const peer = role !== 'director';
      const settings = this.settingsFor(fresh.project_id);
      if (peer && !settings.hands_off) throw new ApiError(403, VERDICT_DIRECTOR_ONLY);
      const v = String(input.verdict ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
      const verdict = oneOf(VERDICT_ALIASES[v] ?? v, REVIEW_VERDICTS, 'verdict');
      const feedback = text(input.feedback, 'feedback', { max: 50000, required: verdict === 'changes' }) || '';
      const lesson = text(input.lesson, 'lesson', { max: 400 }) || '';
      if (fresh.status !== 'review') throw new ApiError(409, `${key} is not in review (it's ${fresh.status})`);
      if (peer) this.assertPeerVerdict(fresh, verdict, feedback, actor);
      else if (verdict === 'accept') this.reviewers.assertPerson(fresh, key, actor);
      const ts = now();
      const round = Math.max(1, this.reviewRound(fresh.id));
      const handoff = fresh.handoff ? JSON.parse(fresh.handoff) : {};
      let changes = {};
      // It takes nothing but this verdict, so it holds whatever becomes of the merge.
      if (verdict === 'accept') this.ordinaryWords.agreed(fresh, handoff, actor);
      if (verdict === 'accept' && landsLater(settings) && handoff.commit_sha) {
        // Accepted, but not done: it still has to land (see finishMerged). With its pull request open already, that is up to the git host.
        const note = role === 'director' && this.jobs.mergeOf(fresh)?.state === 'open' && this.jobs.landingNote(fresh, key);
        if (note) throw new ApiError(409, `${note}. Merge it there, or move ${key} to Done yourself.`);
        merging = settings.pull_requests ? 'pull_request' : true;
        this.jobs.requestLanding(fresh, handoff, actor);
        this.q('UPDATE tasks SET rework = 0, review_assignee = NULL, review_claimed_at = NULL, updated_at = ? WHERE id = ?').run(ts, fresh.id);
      } else if (verdict === 'accept') {
        const stamps = statusTimestamps(fresh, 'done', ts);
        changes = { status: [fresh.status, 'done'] };
        this.jobs.cancel(fresh.id);
        this.q(
          'UPDATE tasks SET status = ?, rework = 0, escalation = NULL, review_assignee = NULL, review_claimed_at = NULL, started_at = ?, completed_at = ?, updated_at = ? WHERE id = ?',
        ).run('done', stamps.started_at, stamps.completed_at, ts, fresh.id);
        this.placeInColumn(fresh.project_id, 'done', fresh.id);
        this.firstCheck.adopt(fresh, handoff);
      }
      if (verdict === 'accept' && feedback) this.insertComment(fresh, `**Accepted** (review round ${round})\n\n${feedback}`, actor, ts);
      if (verdict === 'changes') ({ changes, limitReached, maxRounds } = this.sendBack(fresh, { actor, heading: 'Changes requested', feedback, ts }));
      this.log(fresh.project_id, fresh.id, key, actor, 'reviewed', {
        verdict: verdict === 'accept' ? 'accepted' : 'changes_requested',
        round,
        who: this.reviewers.record(fresh.project_id, actor, role),
        ...(settings.reviewer_rule !== 'different_agent' && { rule: settings.reviewer_rule }),
        ...(limitReached && { review_limit_reached: true, max_review_rounds: maxRounds }),
        ...(merging && { merging }), ...(merging === 'pull_request' && { host: settings.pull_requests }),
        feedback: feedback.slice(0, 5000),
        changes,
      });
      if (lesson) learned = this.lessons.saw(fresh.project_id, lesson, { taskId: fresh.id, by: actor, person: !peer });
      return this.formatTask(this.taskRow(fresh.id));
    });
    this.emit('task.moved', task.project, task.key, { status: task.status, actor });
    const out = learned ? { ...task, lesson: learned } : task;
    return limitReached
      ? withWarnings({ ...out, review_limit_reached: true }, [`${task.key} reached the review round limit (${maxRounds}); unassigned for a fresh approach or split.`])
      : out;
  }

  // Sends work in review back to To Do as rework, at the top of its priority level, with the feedback as a
  // comment. It stays with the agent that submitted it, unless that agent left the running loop or the
  // round limit is reached: then it's unassigned and, in a loop, a planner rethinks it first (escalate).
  // Used by reviewTask, by the runner's failures, and for what people say on a pull request (outside: {host, url} of it). In a tx.
  // conflictOnly: accepted work that only has to be merged again, and wasn't sent back for that with this commit before. That says nothing
  // against it, so it counts toward no round limit.
  sendBack(row, { actor, heading, feedback, outside = null, ts = now(), conflictOnly = false }) {
    const settings = this.settingsFor(row.project_id);
    const loop = this.loopRow(row.project_id);
    const running = loop?.status === 'running';
    const maxRounds = settings.max_review_rounds || (running ? Number(JSON.parse(loop.config || '{}').max_review_rounds) || 0 : 0);
    const round = Math.max(1, this.reviewRound(row.id));
    // Rounds spent before a planner last rethought the task don't count against the new plan.
    const since = readEscalation(row)?.rounds_at ?? 0;
    const used = round - since - this.conflictRounds(row.id, since);
    const limitReached = !conflictOnly && maxRounds > 0 && used >= maxRounds;
    const submitter = this.latestSubmitter(row);
    const agents = running ? JSON.parse(loop.participants || '[]').map((p) => p.agent.toLowerCase()) : [];
    const leftLoop = Boolean(submitter) && agents.length > 0 && !agents.includes(submitter.toLowerCase());
    const assignee = limitReached || leftLoop ? null : submitter;
    const changes = { status: [row.status, 'todo'], ...(assignee !== row.assignee && { assignee: [row.assignee, assignee] }) };
    const stamps = statusTimestamps(row, 'todo', ts);
    this.jobs.cancel(row.id);
    this.q(
      "UPDATE tasks SET status = 'todo', assignee = ?, rework = 1, review_assignee = NULL, review_claimed_at = NULL, started_at = ?, completed_at = ?, updated_at = ? WHERE id = ?",
    ).run(assignee, stamps.started_at, stamps.completed_at, ts, row.id);
    const higher = this.columnRows(row.project_id, 'todo', row.id).filter((o) => priorityRank(o.priority) > priorityRank(row.priority));
    this.placeInColumn(row.project_id, 'todo', row.id, higher.length);
    const limitNote = limitReached
      ? `\n\n> **Review limit reached (${used}/${maxRounds} rounds):** unassigned so another agent can take a fresh look, re-scope, or split this task.`
      : '';
    // Next to quoted outside text, the board's own words aren't quoted. SENT_BACK reads this again, so it has to know each heading.
    this.insertComment(row, `**${heading}** (review round ${round})\n\n${feedback}${outside ? limitNote.replace('> ', '') : limitNote}`, actor, ts, outside);
    if (limitReached && running) this.escalate(this.taskRow(row.id), `sent back ${used} time${used === 1 ? '' : 's'}`, submitter);
    return { changes, limitReached, maxRounds, round };
  }

  // Takes a task that keeps failing out of the implementers' hands: a planner rewrites or splits it, and
  // then an agent that hasn't failed it goes first. After MAX_REPLANS plans it's shelved, so one
  // impossible task can't eat the whole run. Only while a loop runs. In a tx.
  escalate(row, reason, failedBy = null) {
    const loop = this.loopRow(row.project_id);
    const prev = readEscalation(row);
    const failed = [...new Set([...(prev?.failed_by ?? []), ...(failedBy ? [failedBy] : [])])];
    const plans = (prev?.plans ?? 0) + 1;
    const ts = now();
    const participants = JSON.parse(loop?.participants || '[]');
    const planner = !participants.length || participants.some((p) => p.roles.includes('plan'));
    const next = { state: planner ? 'open' : 'cleared', reason, plans, failed_by: failed, rounds_at: this.reviewRound(row.id), at: ts };
    const key = taskKey(row);
    if (plans > MAX_REPLANS) {
      this.q("UPDATE tasks SET status = 'backlog', shelved = 1, assignee = NULL, escalation = ?, updated_at = ? WHERE id = ?").run(JSON.stringify({ ...next, state: 'cleared' }), ts, row.id);
      this.placeInColumn(row.project_id, 'backlog', row.id);
      this.insertComment(
        row,
        `**Shelved.** It was ${reason} after ${MAX_REPLANS} new plans (tried by ${failed.join(', ') || 'nobody'}). The loop carries on without it; move it to To Do to try again.`,
        'system',
        ts,
      );
      this.log(row.project_id, row.id, key, 'system', 'shelved', { reason, changes: { status: [row.status, 'backlog'] } });
      return;
    }
    this.q('UPDATE tasks SET assignee = NULL, escalation = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(next), ts, row.id);
    this.log(row.project_id, row.id, key, 'system', 'escalated', { reason, plans, failed_by: failed });
  }

  // Accepted work that is on the base branch now: merged by the runner, or by somebody on the git host. In a tx.
  finishMerged(row, handoff, ts) {
    const failedFirst = (handoff.merged.checks ?? []).filter((c) => c.failed_first).map((c) => c.name);
    const stamps = statusTimestamps(row, 'done', ts);
    this.q(
      "UPDATE tasks SET status = 'done', handoff = ?, rework = 0, escalation = NULL, review_assignee = NULL, review_claimed_at = NULL, started_at = ?, completed_at = ?, updated_at = ? WHERE id = ?",
    ).run(JSON.stringify(handoff), stamps.started_at, stamps.completed_at, ts, row.id);
    this.placeInColumn(row.project_id, 'done', row.id);
    this.unshelve(row, 'done', 'agent');
    this.firstCheck.adopt(row, handoff);
    this.log(row.project_id, row.id, taskKey(row), 'runner', 'merged', { sha: handoff.merged.sha, accepted_by: handoff.merged.accepted_by, machine: handoff.merged.machine, owner: handoff.merged.owner, ...(handoff.merged.proven_by && { proven_by: handoff.merged.proven_by }), ...(failedFirst.length && { failed_first: failedFirst }), ...(handoff.merged.via && (({ via, host, number, url, merged_by: by }) => ({ via, host, number, url, by }))(handoff.merged)), changes: { status: [row.status, 'done'] } });
  }

  // Someone fixed what kept a pull request from being opened (a login, say) and doesn't want to wait for the next try.
  retryPullRequest(ref, actor, { role = 'agent' } = {}) {
    if (role !== 'director') throw directorOnly('try a pull request again');
    const task = this.tx(() => {
      const row = this.taskRow(ref);
      this.jobs.retryNow(row, taskKey(row));
      return this.formatTask(row);
    });
    this.emit('task.updated', task.project, task.key, { actor });
    return task;
  }

  // Agents can't finish work the runner hasn't proven, whatever the feedback says. The Director can.
  assertProven(row) {
    const key = taskKey(row);
    const settings = this.settingsFor(row.project_id);
    const first = !(row.handoff && JSON.parse(row.handoff).no_code) && this.firstCheck.holds(row, settings);
    if (first) throw new ApiError(409, `${key} can't be accepted yet: ${first}`);
    const proof = this.jobs.proofOf(row, settings);
    if (proof && !['passed', 'not_needed'].includes(proof.state)) {
      const pending = ['queued', 'running'].includes(proof.state);
      throw new ApiError(
        409,
        pending
          ? `The runner hasn't verified ${key} yet (${proof.waits_for ? `waiting for ${proof.waits_for}` : proof.state}). Take other work; it comes up for review once it passes.`
          : `${key} names no commit the runner verified. Send it back (verdict "changes") and ask for one.`,
        { verification: proof },
      );
    }
    if (this.jobs.unseen(row, settings)) throw new ApiError(409, `${key} can't be accepted yet: no runner has looked at its commit. It comes up for review once one has.`);
    if (landsLater(settings) && row.handoff && !JSON.parse(row.handoff).commit_sha && !JSON.parse(row.handoff).no_code) {
      throw new ApiError(409, `${key} names no commit to merge. Send it back (verdict "changes") and ask for one.`);
    }
  }

  // An agent's verdict (hands-off projects) is never on its own latest submission. Checking the latest
  // submitter (rather than all historical submitters) prevents 2-agent deadlocks if another agent takes
  // over rework in round 2. Nothing else needs the human: a reviewer may accept past a flagged handoff,
  // Director criteria or unticked criteria, with feedback saying why. The one exception is needs_review.
  assertPeerVerdict(row, verdict, feedback, actor) {
    const key = taskKey(row);
    const name = requireAgent(actor).toLowerCase();
    this.reviewers.assertAgent(key, row.project_id, this.latestSubmitter(row), name);
    if (row.review_assignee && row.review_assignee.toLowerCase() !== name) {
      throw new ApiError(409, `${key} is already being reviewed by ${row.review_assignee}`, { review_assignee: row.review_assignee });
    }
    if (row.needs_review) throw new ApiError(403, `The Director asked to review ${key} themselves. Leave it for them.`);
    const landing = this.jobs.landingNote(row, key);
    if (landing) throw new ApiError(409, landing);
    if (verdict === 'accept') this.assertProven(row);
    if (verdict !== 'accept' || feedback) return;
    const unticked = readCriteria(row.criteria).filter((c) => c.owner !== 'human' && !c.done).map((c) => c.text);
    const forDirector = openDirectorCriteria(row);
    const issues = [
      ...handoffFlags(row),
      ...(forDirector.length ? [`Director criteria nobody has checked: ${forDirector.join('; ')}.`] : []),
      ...(unticked.length ? [`Criteria left unticked: ${unticked.join('; ')}.`] : []),
    ];
    if (issues.length) {
      throw new ApiError(400, `${key} has open issues: ${issues.join(' ')} To accept it anyway, say why in feedback; if it needs work, send it back (verdict "changes").`, {
        open_issues: issues,
      });
    }
  }

  // Submissions and verdicts, oldest first.
  reviewsFor(taskId) {
    return this.q(
      "SELECT actor, action, detail, created_at FROM activity WHERE task_id = ? AND action IN ('submitted', 'reviewed') ORDER BY id",
    )
      .all(taskId)
      .map((r) => {
        const d = JSON.parse(r.detail);
        return r.action === 'submitted'
          ? { event: 'submitted', round: d.round, by: r.actor, ...d.who, summary: d.summary, at: r.created_at }
          : { event: d.verdict, round: d.round, by: r.actor, ...d.who, ...(d.rule && { rule: d.rule }), feedback: d.feedback, at: r.created_at };
      });
  }

  // Everything waiting for a verdict, with what's needed to judge it. reviewer says whose it is:
  // "agent" (hands-off: any agent that didn't submit it) or "director".
  getReviewQueue(projectKey) {
    const project = this.projectRow(projectKey);
    this.reclaimExpiredClaims(project.id);
    const { hands_off: peer } = readSettings(project);
    return this.q(`${TASK_SELECT} WHERE t.project_id = ? AND t.status = 'review' AND ${NOT_EPIC_SQL} ORDER BY ${BOARD_ORDER_SQL}`)
      .all(project.id)
      .map((r) => ({
        ...this.formatTask(r),
        reviewer: peer && !r.needs_review ? 'agent' : 'director',
        attachments: this.attachmentsFor(r.id),
        reviews: this.reviewsFor(r.id),
      }));
  }

  // --------------------------------------------------------------- inbox

  // Everything waiting on the human, oldest first: open questions, reviews (with the Director's own
  // unticked criteria), prerequisites blocking agent work, and director-assigned gates now unblocked.
  // In a hands-off project only the reviews the Director asked for (needs_review) wait on the human.
  // `me` adds the board user's own name to the names that count as the Director.
  getInbox(projectKey, { me } = {}) {
    const project = this.projectRow(projectKey);
    const { hands_off: peer } = readSettings(project);
    const directors = new Set([...DIRECTOR_NAMES, ...(me ? [String(me).trim().toLowerCase()] : [])]);
    const items = [];
    for (const q of this.listQuestions(project.key, { status: 'open' })) {
      // Hands-off questions don't park anything, so they aren't waiting on the human; ones from before still do.
      if (peer && !q.blocking) continue;
      items.push({ kind: 'question', since: q.asked_at, task: q.task, title: q.task_title, question: q });
    }
    const rows = this.q(`${TASK_SELECT} WHERE t.project_id = ? AND ${NOT_EPIC_SQL} AND t.status <> 'done' ORDER BY t.id`).all(project.id);
    const onHost = []; // Accepted, with an open pull request.
    for (const row of rows) {
      const t = this.formatTask(row);
      if (t.merge?.state === 'open') {
        onHost.push(t);
        const { checks, host, number, url, updated_at: since } = t.pull_request ?? {};
        if (checks?.state === 'failed') items.push({ kind: 'pull_request_checks', host, since, task: t.key, title: t.title, number, url, failed: checks.failed });
      }
      if (t.merge?.problem) {
        items.push({ kind: t.merge.via ?? 'merge', ...(t.merge.host && { host: t.merge.host }), since: t.updated_at, task: t.key, title: t.title, problem: t.merge.problem, fix: t.merge.fix ?? null, retry_at: t.merge.retry_at ?? null });
      } else if (t.sharing?.problem) {
        const { host, problem, fix = null, retry_at = null } = t.sharing;
        items.push({ kind: 'pull_request', sharing: true, host, since: t.updated_at, task: t.key, title: t.title, problem, fix, retry_at });
      } else if (t.status === 'review' && !t.merge && (!peer || row.needs_review || t.no_reviewer)) {
        items.push({
          kind: 'review',
          since: t.handoff?.submitted_at ?? t.updated_at,
          task: t.key,
          title: t.title,
          submitted_by: t.handoff?.submitted_by ?? t.assignee,
          criteria: t.criteria,
          director_items_open: t.criteria.filter((c) => c.owner === 'human' && !c.done).length,
          warnings: (t.handoff?.warnings?.length ?? 0) + (t.handoff?.violations?.length ?? 0),
          ...(t.no_reviewer && { no_reviewer: t.no_reviewer }),
        });
      }
      if (!peer && t.pending_prerequisites.length) {
        items.push({
          kind: 'prerequisite',
          // Older items have no added_at; the task's creation is the best guess for those.
          since: t.prerequisites.filter((p) => !p.done).map((p) => p.added_at ?? t.created_at).sort()[0],
          task: t.key,
          title: t.title,
          status: t.status,
          prerequisites: t.prerequisites.map((p, index) => ({ ...p, index })).filter((p) => !p.done),
        });
      }
      if (!peer && t.stale_claim) {
        items.push({ kind: 'stale', since: t.stale_claim.since, task: t.key, title: t.title, assignee: t.assignee, idle: t.stale_claim.idle });
      }
      if (!peer && ['todo', 'in_progress'].includes(t.status) && t.assignee && directors.has(t.assignee.toLowerCase()) && !t.blocked) {
        const deps = this.q(DEPENDENCIES_SQL).all(row.id).map((d) => this.taskRow(d.id).completed_at).filter(Boolean);
        items.push({ kind: 'gate', since: deps.sort().at(-1) ?? t.created_at, task: t.key, title: t.title, status: t.status, assignee: t.assignee });
      }
    }
    const stuck = onHost.length ? this.pulls.stuck(project.id) : null;
    if (stuck) {
      const [t] = onHost;
      items.push({ kind: 'pull_request_unseen', host: t.merge.host, since: stuck.since, task: t.key, title: t.title, count: onHost.length, problem: stuck.problem, fix: stuck.fix ?? null, retry_at: stuck.retry_at });
    }
    items.sort((a, b) => a.since.localeCompare(b.since));
    return { project: project.key, count: items.length, items };
  }

  // ------------------------------------------------------------ attachments

  attachmentsFor(taskId) {
    return this.q('SELECT id, filename, mime, size, created_by, created_at FROM attachments WHERE task_id = ? ORDER BY id')
      .all(taskId)
      .map((a) => ({ ...a, url: `/api/attachments/${a.id}` }));
  }

  addAttachment(ref, file, actor) {
    const checked = checkAttachment(file);
    const row = this.taskRow(ref);
    const attachment = this.tx(() => this.insertAttachment(row, checked, actor));
    this.emit('task.updated', row.project_key, taskKey(row));
    return { ...attachment, task: taskKey(row) };
  }

  // For callers inside a transaction; the file was checked with checkAttachment.
  insertAttachment(row, { name, type, data }, actor) {
    const ts = now();
    const { lastInsertRowid } = this.q(
      'INSERT INTO attachments (task_id, filename, mime, size, data, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(row.id, name, type, data.length, data, actor, ts);
    this.q('UPDATE tasks SET updated_at = ? WHERE id = ?').run(ts, row.id);
    this.log(row.project_id, row.id, taskKey(row), actor, 'attached', { filename: name, mime: type, size: data.length });
    if (type.startsWith('image/')) this.dropLookWarning(row.id);
    return this.attachmentsFor(row.id).find((a) => a.id === Number(lastInsertRowid));
  }

  hasImageFrom(taskId, name) {
    return Boolean(this.q("SELECT 1 FROM attachments WHERE task_id = ? AND mime LIKE 'image/%' AND created_by = ? COLLATE NOCASE").get(taskId, name));
  }

  // The stored handoff stops asking for a picture once its submitter has attached one. In a tx.
  dropLookWarning(taskId) {
    const row = this.taskRow(taskId);
    const handoff = row.handoff ? JSON.parse(row.handoff) : null;
    const asked = lookWarning(taskKey(row));
    if (!handoff?.warnings?.includes(asked) || !this.hasImageFrom(row.id, handoff.submitted_by)) return;
    handoff.warnings = handoff.warnings.filter((w) => w !== asked);
    if (!handoff.warnings.length) delete handoff.warnings;
    this.q('UPDATE tasks SET handoff = ? WHERE id = ?').run(JSON.stringify(handoff), row.id);
  }

  // Reads the handoff's "repo:<path>" media from the project's checkout (read-only), confined to it:
  // no absolute paths, no "..", and no symlink that resolves outside. Checked like an upload.
  async readRepoMedia(row, media) {
    const wanted = media.filter((m) => /^repo:/i.test(m));
    if (!wanted.length) return { files: [], warnings: [] };
    const { repo_path: repoPath, repo_source: source } = this.settingsFor(row.project_id);
    const upload = `POST /api/tasks/${taskKey(row)}/attachments`;
    if (source === 'runner') {
      const git = this.repoFor(row.project_id);
      const warnings = [];
      // A file in the checkout of whoever asks. A machine of someone else's may have another by that name.
      const away = this.machinesAway(row.project_id, currentCaller()?.user?.username);
      const files = await inTurns(wanted, async (entry) => {
        const rel = entry.slice(5).trim();
        try {
          if (away.length) throw new RepoUnavailable(`${away.join(' and ')} ${away.length > 1 ? "aren't" : "isn't"} connected`);
          const { data } = await git.media(rel);
          return { entry, ...checkAttachment({ filename: path.basename(rel), mime: MIME_BY_EXT[path.extname(rel).slice(1).toLowerCase()], data: Buffer.from(data, 'base64') }, entry) };
        } catch (err) {
          if (!(err instanceof RepoUnavailable)) throw err;
          warnings.push(`${entry} wasn't attached: ${err.message}. Upload it with ${upload}.`);
          return null;
        }
      }, 1); // Each can be 20 MB.
      return { files: files.filter(Boolean), warnings };
    }
    if (!repoPath) {
      throw new ApiError(400, `repo: media needs the project's repo_path, and ${row.project_key} has none. Upload with ${upload} instead.`);
    }
    let root;
    try {
      root = fs.realpathSync(repoPath);
    } catch {
      throw new ApiError(400, `The project's repo_path isn't readable here: ${repoPath}`);
    }
    const files = wanted.map((entry) => {
      const rel = entry.slice(5).trim();
      const { file, type, size } = findMedia(root, rel, entry);
      if (size > MAX_ATTACHMENT_BYTES) checkAttachment({ filename: rel, mime: type, data: { length: size } });
      return { entry, ...checkAttachment({ filename: path.basename(rel), mime: type, data: fs.readFileSync(file) }, entry) };
    });
    return { files, warnings: [] };
  }

  attachmentRow(id) {
    const s = String(id ?? '').trim();
    const row = /^\d+$/.test(s) ? this.q('SELECT * FROM attachments WHERE id = ?').get(Number(s)) : undefined;
    if (!row || !this.access.admits(this.q('SELECT project_id FROM tasks WHERE id = ?').get(row.task_id).project_id)) throw new ApiError(404, `Attachment not found: ${s || '(empty)'}`);
    return row;
  }

  getAttachment(id) {
    const row = this.attachmentRow(id);
    return { ...row, task: taskKey(this.taskRow(row.task_id)) };
  }

  // Same rule as deleting the task: an attachment on work in review or done may be evidence a handoff cites.
  deleteAttachment(id, actor, { role = 'agent' } = {}) {
    const attachment = this.attachmentRow(id);
    const row = this.taskRow(attachment.task_id);
    if (role !== 'director') {
      assertHolder(row, actor);
      if (row.status === 'review' || row.status === 'done') throw directorOnly(`delete an attachment on a task in ${row.status}`);
    }
    this.tx(() => {
      this.q('DELETE FROM attachments WHERE id = ?').run(attachment.id);
      this.log(row.project_id, row.id, taskKey(row), actor, 'attachment_deleted', { filename: attachment.filename });
    });
    this.emit('task.updated', row.project_key, taskKey(row));
    return { deleted: attachment.id, task: taskKey(row) };
  }

  // ------------------------------------------------- questions & decisions

  formatQuestion(r) {
    return {
      id: r.id,
      task: r.task_key,
      status: r.answered_at ? 'answered' : 'open',
      question: r.question,
      options: JSON.parse(r.options),
      recommendation: r.recommendation,
      blocking: r.blocking === 1,
      asked_by: r.asked_by,
      asked_at: r.asked_at,
      answer: r.answer,
      answered_by: r.answered_by,
      answered_at: r.answered_at,
      decision: r.decision_number ? decisionId(r.decision_number) : null,
    };
  }

  questionRows(where, ...params) {
    return this.q(
      `SELECT q.*, t.project_id, p.key || '-' || t.number AS task_key, t.title AS task_title, d.number AS decision_number
       FROM questions q JOIN tasks t ON t.id = q.task_id JOIN projects p ON p.id = t.project_id
       LEFT JOIN decisions d ON d.id = q.decision_id
       WHERE ${where} ORDER BY q.id`,
    ).all(...params);
  }

  questionsFor(taskId) {
    return this.questionRows('q.task_id = ?', taskId).map((r) => this.formatQuestion(r));
  }

  listQuestions(projectKey, { status } = {}) {
    const project = this.projectRow(projectKey);
    const want = status ? oneOf(status, ['open', 'answered'], 'status') : null;
    const where = want === 'open' ? ' AND q.answered_at IS NULL' : want === 'answered' ? ' AND q.answered_at IS NOT NULL' : '';
    return this.questionRows(`t.project_id = ?${where}`, project.id).map((r) => ({ ...this.formatQuestion(r), task_title: r.task_title }));
  }

  // An agent asks the human. A blocking question parks the task: nobody but its holder can claim it
  // until the Director answers.
  askDirector(ref, input = {}, actor) {
    const question = text(input.question, 'question', { max: 5000, required: true });
    const options = lines(input.options);
    if (options.length > 12) throw new ApiError(400, 'at most 12 options');
    if (options.some((o) => o.length > 500)) throw new ApiError(400, 'options must be at most 500 characters each');
    const recommendation = text(input.recommendation, 'recommendation', { max: 5000 }) || null;
    const wantsAnswer = input.blocking !== false && input.blocking !== 'false';
    const row = this.taskRow(ref);
    const key = taskKey(row);
    // In a hands-off project nobody is waiting to answer, so a question never parks its task.
    const handsOff = this.settingsFor(row.project_id).hands_off;
    const blocking = wantsAnswer && !handsOff;
    if (row.type === 'epic') throw new ApiError(409, `${key} is an epic; ask on one of its tasks`);
    if (row.status === 'done') throw new ApiError(409, `${key} is done; ask on an open task (or create one)`);
    assertHolder(row, actor);
    const created = this.tx(() => {
      const ts = now();
      const { lastInsertRowid } = this.q(
        'INSERT INTO questions (task_id, question, options, recommendation, blocking, asked_by, asked_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(row.id, question, JSON.stringify(options), recommendation, blocking ? 1 : 0, actor, ts);
      this.q('UPDATE tasks SET updated_at = ? WHERE id = ?').run(ts, row.id);
      this.log(row.project_id, row.id, taskKey(row), actor, 'asked', { question: question.slice(0, 300), blocking });
      const asked = this.formatQuestion(this.questionRows('q.id = ?', Number(lastInsertRowid))[0]);
      if (wantsAnswer && handsOff) {
        return {
          ...asked,
          note: `${row.project_key} is hands-off: the Director may never answer, so ${key} is not parked. Decide it yourself (your recommendation, if you gave one), carry on, and add_comment what you chose and why.`,
        };
      }
      if (!blocking) return asked;
      // What happens to the task now, so the asker doesn't have to look it up.
      const note =
        row.assignee === actor
          ? "You keep the claim; claim_next_task returns it to you once it's answered. Do other work meanwhile."
          : 'Nobody can claim it until the Director answers.';
      return { ...asked, parked: { task: key, status: row.status, note } };
    });
    this.emit('task.updated', row.project_key, taskKey(row));
    return created;
  }

  questionRow(id) {
    const s = String(id ?? '').trim();
    const row = /^\d+$/.test(s) ? this.questionRows('q.id = ?', Number(s))[0] : undefined;
    if (!row || !this.access.admits(row.project_id)) throw new ApiError(404, `Question not found: ${s || '(empty)'}`);
    return row;
  }

  // The Director's answer: an option (index or text) and/or free text. It's posted as a comment the
  // agent reads in its next briefing, and can be recorded as a project Decision.
  answerQuestion(id, input = {}, actor, { role = 'agent' } = {}) {
    const q = this.questionRow(id);
    // In a hands-off project an agent makes the call the question asked for, frees the task it parked,
    // and may also record it as a project Decision so future briefings inherit it.
    const byAgent = role !== 'director';
    if (byAgent) {
      if (!this.settingsFor(this.taskRow(q.task_id).project_id).hands_off) throw new ApiError(403, 'Only the Director answers questions (from the board)');
      requireAgent(actor);
    }
    if (q.answered_at) throw new ApiError(409, `Question ${q.id} was already answered by ${q.answered_by}`);
    const options = JSON.parse(q.options);
    let picked = null;
    if (input.option !== undefined && input.option !== null && input.option !== '') {
      const o = String(input.option).trim();
      // A number is an index; a string is the option text (or an index, if no option reads like that).
      picked = typeof input.option === 'number' ? options[input.option] : options.find((x) => x === o);
      if (picked === undefined && typeof input.option === 'string' && /^\d+$/.test(o)) picked = options[Number(o)];
      if (picked === undefined) throw new ApiError(400, `No option ${JSON.stringify(input.option)}; options: ${options.join(' | ') || 'none'}`);
    }
    const note = text(input.answer, 'answer', { max: 20000 }) || '';
    if (!picked && !note) throw new ApiError(400, 'Pick an option or write an answer');
    const answer = picked && note ? `${picked}\n\n${note}` : picked || note;
    const row = this.taskRow(q.task_id);
    const result = this.tx(() => {
      const ts = now();
      let decision = null;
      if (input.record_decision === true || input.record_decision === 'true') {
        const d = input.decision ?? {};
        decision = this.insertDecision(
          row.project_id,
          {
            title: d.title || q.question.split('\n')[0].replace(/[*_`]/g, ''),
            decision: d.decision || answer,
            rationale: d.rationale,
            // No tags (or an empty list from a form) means the task's labels and epic, so it reaches briefings.
            tags: d.tags?.length ? d.tags : [...JSON.parse(row.labels), ...(row.epic_key ? [row.epic_key] : [])],
            source_task_id: row.id,
          },
          actor,
          ts,
        );
      }
      this.q('UPDATE questions SET answer = ?, answered_by = ?, answered_at = ?, decision_id = ? WHERE id = ?').run(
        answer,
        actor,
        ts,
        decision?.id ?? null,
        q.id,
      );
      const quoted = q.question.split('\n').map((l) => `> ${l}`).join('\n');
      this.insertComment(
        row,
        `**${byAgent ? `${actor} decided` : 'Director answered'}** (question ${q.id})\n\n${quoted}\n\n${answer}${decision ? `\n\nRecorded as decision **${decisionId(decision.number)}**.` : ''}`,
        actor,
        ts,
      );
      this.log(row.project_id, row.id, taskKey(row), actor, 'answered', {
        question: q.question.slice(0, 300),
        answer: answer.slice(0, 300),
        ...(decision && { decision: decisionId(decision.number) }),
        ...(q.blocking && { blocking: true }),
      });
      return this.formatQuestion(this.questionRow(q.id));
    });
    this.emit('task.updated', row.project_key, taskKey(row));
    return result;
  }

  formatDecision(r) {
    return {
      id: decisionId(r.number),
      number: r.number,
      project: r.project_key,
      title: r.title,
      decision: r.decision,
      rationale: r.rationale,
      date: r.created_at.slice(0, 10),
      source_task: r.source_key,
      tags: JSON.parse(r.tags),
      created_by: r.created_by,
      created_at: r.created_at,
    };
  }

  decisionRows(where, ...params) {
    return this.q(
      `SELECT d.*, p.key AS project_key, CASE WHEN t.id IS NULL THEN NULL ELSE p.key || '-' || t.number END AS source_key
       FROM decisions d JOIN projects p ON p.id = d.project_id LEFT JOIN tasks t ON t.id = d.source_task_id
       WHERE ${where} ORDER BY d.number DESC`,
    ).all(...params);
  }

  insertDecision(projectId, input, actor, ts = now()) {
    const title = text(input.title, 'title', { max: 300, required: true }).split('\n')[0].slice(0, 300);
    const decision = text(input.decision, 'decision', { max: 20000, required: true });
    const rationale = text(input.rationale, 'rationale', { max: 20000 }) ?? '';
    const tags = normLabels(input.tags);
    const number = this.q('SELECT COALESCE(MAX(number), 0) + 1 AS n FROM decisions WHERE project_id = ?').get(projectId).n;
    const { lastInsertRowid } = this.q(
      `INSERT INTO decisions (project_id, number, title, decision, rationale, tags, source_task_id, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(projectId, number, title, decision, rationale, JSON.stringify(tags), input.source_task_id ?? null, actor, ts);
    const sourceKey = input.source_task_id ? taskKey(this.taskRow(input.source_task_id)) : null;
    this.log(projectId, input.source_task_id ?? null, sourceKey, actor, 'decision_recorded', { id: decisionId(number), title });
    return { id: Number(lastInsertRowid), number };
  }

  createDecision(projectKey, input = {}, actor, { role = 'agent' } = {}) {
    const project = this.projectRow(projectKey);
    if (role !== 'director') {
      if (!readSettings(project).hands_off) {
        throw new ApiError(403, 'Only the Director records decisions (from the board, or by answering a question)');
      }
      requireAgent(actor);
    }
    const source = input.source_task ? this.taskRow(input.source_task) : null;
    if (source && source.project_id !== project.id) throw new ApiError(400, `${taskKey(source)} is in another project`);
    const d = this.tx(() => this.insertDecision(project.id, { ...input, source_task_id: source?.id ?? null }, actor));
    this.emit('decision.created', project.key);
    return this.getDecision(project.key, d.number);
  }

  listDecisions(projectKey, { tag, q } = {}) {
    const project = this.projectRow(projectKey);
    const tags = csv(tag).map((t) => t.toLowerCase());
    const needle = String(q ?? '').trim().toLowerCase();
    return this.decisionRows('d.project_id = ?', project.id)
      .map((r) => this.formatDecision(r))
      .filter((d) => !tags.length || d.tags.some((t) => tags.includes(t.toLowerCase())))
      .filter((d) => !needle || `${d.title}\n${d.decision}\n${d.rationale}`.toLowerCase().includes(needle));
  }

  // "D-7", "D-007" or 7.
  getDecision(projectKey, ref) {
    const project = this.projectRow(projectKey);
    const m = String(ref ?? '').trim().match(/^(?:D-?)?(\d+)$/i);
    const row = m ? this.decisionRows('d.project_id = ? AND d.number = ?', project.id, Number(m[1]))[0] : undefined;
    if (!row) throw new ApiError(404, `Decision not found in ${project.key}: ${ref}. List them with list_decisions.`);
    return this.formatDecision(row);
  }

  // decisions: the 10 most recent tagged with one of the task's labels or its epic (key or title). others: all the
  // rest of the project's, untagged ones first, each group newest first.
  decisionsFor(row) {
    const wanted = new Set([...JSON.parse(row.labels), row.epic_key].filter(Boolean).map((t) => t.toLowerCase()));
    if (row.epic_id) wanted.add(this.q('SELECT title FROM tasks WHERE id = ?').get(row.epic_id).title.toLowerCase());
    const all = this.decisionRows('d.project_id = ?', row.project_id).map((r) => this.formatDecision(r));
    const decisions = all.filter((d) => d.tags.some((t) => wanted.has(t.toLowerCase()))).slice(0, 10);
    const carried = new Set(decisions);
    const others = all.filter((d) => !carried.has(d));
    return { decisions, others: [...others.filter((d) => !d.tags.length), ...others.filter((d) => d.tags.length)] };
  }

  // -------------------------------------------------------- import / export

  assertExternalIdFree(projectId, externalId, exceptId = null) {
    const clash = this.q(`${TASK_SELECT} WHERE t.project_id = ? AND t.external_id = ? AND t.id <> ?`).get(projectId, externalId, exceptId ?? -1);
    if (clash) throw new ApiError(409, `external_id ${externalId} is already ${taskKey(clash)}`, { task: taskKey(clash) });
  }

  // Upserts tasks (and epics, type "epic") on external_id: existing ones get the fields given,
  // new ones are created. epic, parent and depends_on may name other items by external_id.
  // All or nothing. Returns what was created, updated and left unchanged.
  async importTasks(projectKey, items, actor, { role = 'agent' } = {}) {
    if (!Array.isArray(items) || !items.length) throw new ApiError(400, 'tasks must be a non-empty array');
    if (items.length > 500) throw new ApiError(400, 'at most 500 tasks per import');
    const result = this.tx(() => {
      const project = this.projectRow(projectKey);
      const seen = new Set();
      const plan = items.map((raw, i) => {
        const item = obj(raw ?? {}, `tasks[${i}]`);
        const externalId = normExternalId(item.external_id);
        if (!externalId) throw new ApiError(400, `tasks[${i}]: external_id is required to import`);
        if (seen.has(externalId)) throw new ApiError(400, `tasks[${i}]: external_id ${externalId} appears twice`);
        seen.add(externalId);
        return { i, item, externalId };
      });
      // Epics first so tasks can join them; links are set once every item exists.
      plan.sort((a, b) => (b.item.type === 'epic') - (a.item.type === 'epic') || a.i - b.i);
      const out = { created: [], updated: [], unchanged: [] };
      const ids = new Map();
      const LINKS = ['epic', 'parent', 'depends_on'];
      for (const { i, item, externalId } of plan) {
        const { external_id: _, project: __, tasks: ___, ...fields } = item;
        const base = Object.fromEntries(Object.entries(fields).filter(([k]) => !LINKS.includes(k)));
        try {
          const existing = this.q('SELECT id FROM tasks WHERE project_id = ? AND external_id = ?').get(project.id, externalId);
          if (existing) {
            if (base.type !== undefined && (base.type === 'epic') !== (this.taskRow(existing.id).type === 'epic')) {
              throw new ApiError(400, 'cannot turn a task into an epic (or back) by import');
            }
            const { type, ...patch } = base;
            const row = this.taskRow(existing.id);
            const news = this.newsBeforeEdit(row, base, actor, role);
            const { task, changed } = this.patchTask(row, type === 'epic' ? patch : base, actor, { role });
            ids.set(externalId, existing.id);
            (changed ? out.updated : out.unchanged).push(withNews({ key: task.key, external_id: externalId }, news));
          } else {
            const status = base.status ?? (base.type === 'epic' ? 'todo' : undefined);
            const id = this.insertTask({ ...base, status, project: project.key, external_id: externalId }, actor, undefined, {
              role,
              epicGiven: item.epic !== undefined && item.epic !== null && item.epic !== '',
            });
            ids.set(externalId, id);
            out.created.push({ key: taskKey(this.taskRow(id)), external_id: externalId });
          }
        } catch (err) {
          if (err instanceof ApiError) err.message = `tasks[${i}] (${externalId}): ${err.message}`;
          throw err;
        }
      }
      // A reference is a task key, an external_id from this import or the project, or (epics) a title.
      const ref = (r) => {
        const v = String(r).trim();
        if (ids.has(v)) return String(ids.get(v));
        const byExternal = this.q('SELECT id FROM tasks WHERE project_id = ? AND external_id = ?').get(project.id, v);
        return byExternal ? String(byExternal.id) : v;
      };
      for (const { i, item, externalId } of plan) {
        const links = {};
        if (item.epic !== undefined) links.epic = item.epic === null || item.epic === '' ? null : ref(item.epic);
        if (item.parent !== undefined) links.parent = item.parent === null || item.parent === '' ? null : ref(item.parent);
        if (item.depends_on !== undefined) links.depends_on = csv(item.depends_on).map(ref);
        if (!Object.keys(links).length) continue;
        try {
          const id = ids.get(externalId);
          const { changed } = this.patchTask(this.taskRow(id), links, actor, { role });
          const entry = out.unchanged.find((u) => u.external_id === externalId);
          if (changed && entry) {
            out.unchanged = out.unchanged.filter((u) => u !== entry);
            out.updated.push(entry);
          }
        } catch (err) {
          if (err instanceof ApiError) err.message = `tasks[${i}] (${externalId}): ${err.message}`;
          throw err;
        }
      }
      this.log(project.id, null, null, actor, 'imported', { created: out.created.length, updated: out.updated.length, unchanged: out.unchanged.length });
      return { project: project.key, ...out };
    });
    await this.recordNewBaselines([...result.created, ...result.updated].map((e) => this.taskRow(e.key)));
    this.emit('project.updated', result.project);
    return result;
  }

  // A read-only Markdown snapshot of the project for a repo to commit: epics, then their tasks with
  // status, priority, estimate, dependencies, criteria and description. Ordered by key and free of
  // timestamps, so a re-export only changes when the board does.
  exportMarkdown(projectKey) {
    const project = this.projectRow(projectKey);
    const tasks = this.q(`${TASK_SELECT} WHERE t.project_id = ? ORDER BY t.number`).all(project.id).map((r) => this.formatTask(r));
    const epics = tasks.filter((t) => t.type === 'epic');
    const byKey = new Map(tasks.map((t) => [t.key, t]));
    const name = (key) => {
      const t = byKey.get(key);
      return t?.external_id ? `${key} (${t.external_id})` : key;
    };
    const counts = STATUSES.map((st) => `${tasks.filter((t) => t.type !== 'epic' && t.status === st).length} ${STATUS_NAMES[st].toLowerCase()}`);
    const out = [
      `# ${project.name} (${project.key})`,
      '',
      `> Generated from the AI Kanban board. Read-only snapshot: change the board, not this file.`,
      '',
      `${tasks.filter((t) => t.type !== 'epic').length} tasks: ${counts.join(', ')}.`,
    ];
    const taskBlock = (t) => {
      const lines = [
        '',
        `### ${t.key}${t.external_id ? ` · ${t.external_id}` : ''} · ${t.title}`,
        '',
        `- **Status:** ${STATUS_NAMES[t.status]} · **Priority:** ${t.priority} · **Type:** ${t.type}${t.estimate !== null ? ` · **Estimate:** ${t.estimate}` : ''}${
          t.assignee ? ` · **Assignee:** ${t.assignee}` : ''
        }`,
      ];
      if (t.parent) lines.push(`- **Parent:** ${name(t.parent)}`);
      if (t.depends_on.length) lines.push(`- **Depends on:** ${t.depends_on.map(name).join(', ')}`);
      if (t.labels.length) lines.push(`- **Labels:** ${t.labels.join(', ')}`);
      if (t.milestone) lines.push(`- **Milestone:** ${t.milestone}`);
      if (t.sprint) lines.push(`- **Sprint:** ${t.sprint}`);
      if (t.prerequisites.length) lines.push(`- **Prerequisites:** ${t.prerequisites.map((p) => `[${p.done ? 'x' : ' '}] ${p.text}`).join('; ')}`);
      if (t.context.length) lines.push(`- **Context:** ${t.context.join(', ')}`);
      if (t.criteria.length) {
        lines.push('', '**Criteria**', '');
        for (const c of t.criteria) lines.push(`- [${c.done ? 'x' : ' '}] ${c.owner === 'human' ? '(Director) ' : ''}${c.text}`);
      }
      if (t.description.trim()) lines.push('', '**Description**', '', t.description.trim().replace(/^(#{1,3}) /gm, '#### '));
      return lines;
    };
    // Subtasks follow their parent, wherever the parent is listed; a task is placed by its top-level ancestor.
    const subtasksOf = new Map();
    for (const t of tasks) if (t.parent && byKey.has(t.parent)) subtasksOf.set(t.parent, [...(subtasksOf.get(t.parent) ?? []), t]);
    const withSubtasks = (t, seen = new Set()) => {
      if (seen.has(t.key)) return [];
      seen.add(t.key);
      return [...taskBlock(t), ...(subtasksOf.get(t.key) ?? []).flatMap((c) => withSubtasks(c, seen))];
    };
    const topLevel = (t) => t.type !== 'epic' && !(t.parent && byKey.has(t.parent));
    for (const epic of epics) {
      const children = tasks.filter((t) => t.epic === epic.key);
      out.push('', `## ${epic.title} (${epic.key}${epic.external_id ? ` · ${epic.external_id}` : ''})`, '');
      out.push(`${STATUS_NAMES[epic.status]} · ${children.filter((c) => c.status === 'done').length}/${children.length} done`);
      if (epic.description.trim()) out.push('', epic.description.trim().replace(/^(#{1,3}) /gm, '#### '));
      for (const t of children.filter(topLevel)) out.push(...withSubtasks(t));
    }
    const loose = tasks.filter((t) => topLevel(t) && !t.epic);
    if (loose.length) {
      out.push('', epics.length ? '## Not in an epic' : '## Tasks');
      for (const t of loose) out.push(...withSubtasks(t));
    }
    return `${out.join('\n')}\n`;
  }

  // --------------------------------------------------------------- comments

  commentsFor(row) {
    return this.q('SELECT id, author, body, outside, created_at FROM comments WHERE task_id = ? ORDER BY id')
      .all(row.id)
      .map(({ outside, ...c }) => ({ ...c, task: taskKey(row), ...(outside && { outside: JSON.parse(outside) }) }));
  }

  listComments(ref) {
    return this.commentsFor(this.taskRow(ref));
  }

  addComment(ref, input, actor) {
    const body = text(input.body, 'body', { max: 50000, required: true });
    const row = this.taskRow(ref);
    const asCheckpoint = input.checkpoint === true || input.checkpoint === 'true';
    const comment = this.tx(() => {
      const news = this.news.take(this.taskRow(row.id), actor);
      const created = withNews(this.insertComment(row, body, actor, now()), news);
      if (asCheckpoint) {
        this.q('UPDATE tasks SET checkpoint = ?, updated_at = ? WHERE id = ?').run(makeCheckpoint(body.slice(0, 20000), actor), created.created_at, row.id);
        this.log(row.project_id, row.id, taskKey(row), actor, 'checkpoint_set', { excerpt: body.slice(0, 160) });
      }
      return asCheckpoint ? { ...created, checkpoint: true } : created;
    });
    this.emit('comment.created', row.project_key, comment.task);
    return comment;
  }

  // outside: {host, url} when it quotes people on a git host.
  insertComment(row, body, actor, ts, outside = null) {
    const { lastInsertRowid } = this.q('INSERT INTO comments (task_id, author, body, created_at, outside) VALUES (?, ?, ?, ?, ?)').run(
      row.id,
      actor,
      body,
      ts,
      outside && JSON.stringify(outside),
    );
    this.q('UPDATE tasks SET updated_at = ? WHERE id = ?').run(ts, row.id);
    this.log(row.project_id, row.id, taskKey(row), actor, 'commented', { excerpt: body.slice(0, 160), ...(outside && { outside }) });
    return { id: Number(lastInsertRowid), task: taskKey(row), author: actor, body, created_at: ts, ...(outside && { outside }) };
  }

  // --------------------------------------------------------------- activity

  listActivity(f = {}) {
    const where = [this.access.within('p.team_id')];
    const params = [];
    if (f.project) {
      where.push('a.project_id = ?');
      params.push(this.projectRow(f.project).id);
    }
    if (f.task) {
      where.push('a.task_key = ?');
      params.push(String(f.task).trim().toUpperCase());
    }
    if (f.actor) {
      where.push('a.actor = ?');
      params.push(f.actor);
    }
    if (f.after) {
      where.push('a.id > ?');
      params.push(clampInt(f.after, 0, Number.MAX_SAFE_INTEGER, 0));
    }
    const limit = clampInt(f.limit, 1, 500, 50);
    return this.db
      .prepare(
        `SELECT a.*, p.key AS project_key, ${ACTIVITY_OWNER} FROM activity a JOIN projects p ON p.id = a.project_id
         WHERE ${where.join(' AND ')} ORDER BY a.id DESC LIMIT ${limit}`,
      )
      .all(...params)
      .map(formatActivity);
  }

  // ------------------------------------------------------------- milestones

  // A milestone is referenced by numeric id or by name (case-insensitive, within the project).
  milestoneRow(ref, projectId = null) {
    const s = String(ref ?? '').trim();
    let row;
    if (/^\d+$/.test(s)) {
      row = this.q('SELECT * FROM milestones WHERE id = ?').get(Number(s));
      if (row && projectId !== null && row.project_id !== projectId) row = undefined;
    } else if (projectId !== null) {
      row = this.q('SELECT * FROM milestones WHERE project_id = ? AND name = ? COLLATE NOCASE').get(projectId, s);
    } else {
      const matches = this.q('SELECT * FROM milestones WHERE name = ? COLLATE NOCASE').all(s).filter((m) => this.access.sees(m.project_id));
      if (matches.length > 1) throw new ApiError(400, `Milestone name "${s}" exists in several projects; pass the project too`);
      row = matches[0];
    }
    if (!row || !this.access.admits(row.project_id)) throw new ApiError(404, `Milestone not found: ${s || '(empty)'}. Create it first (create_milestone) or list them (list_milestones).`);
    return row;
  }

  formatMilestone(row) {
    const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
    for (const c of this.q('SELECT status, COUNT(*) AS n FROM tasks WHERE milestone_id = ? GROUP BY status').all(row.id)) {
      counts[c.status] = c.n;
    }
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    return {
      id: row.id,
      project: this.q('SELECT key FROM projects WHERE id = ?').get(row.project_id).key,
      name: row.name,
      description: row.description,
      due_date: row.due_date,
      status: row.status,
      task_counts: counts,
      total,
      done: counts.done,
      progress: total ? Math.round((counts.done / total) * 100) : 0,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  milestoneInput(input, existing = {}) {
    const out = {};
    if (input.name !== undefined || !existing.name) out.name = text(input.name, 'name', { max: 120, required: true });
    if (input.description !== undefined) out.description = text(input.description, 'description', { max: 20000 }) ?? '';
    if (input.due_date !== undefined) {
      const due = input.due_date === null || input.due_date === '' ? null : String(input.due_date).trim();
      if (due !== null && (!/^\d{4}-\d{2}-\d{2}$/.test(due) || Number.isNaN(Date.parse(due)))) {
        throw new ApiError(400, 'due_date must be YYYY-MM-DD (or null)');
      }
      out.due_date = due;
    }
    if (input.status !== undefined) out.status = oneOf(input.status, MILESTONE_STATUSES, 'milestone status');
    return out;
  }

  listMilestones(projectKey, { status } = {}) {
    const project = this.projectRow(projectKey);
    const statuses = csv(status).map((s) => oneOf(s, MILESTONE_STATUSES, 'milestone status'));
    return this.q(
      // Open first, then by due date (undated last), then creation order.
      `SELECT * FROM milestones WHERE project_id = ?
       ORDER BY status = 'closed', due_date IS NULL, due_date, id`,
    )
      .all(project.id)
      .filter((m) => !statuses.length || statuses.includes(m.status))
      .map((m) => this.formatMilestone(m));
  }

  getMilestone(ref, projectKey) {
    const row = this.milestoneRow(ref, projectKey ? this.projectRow(projectKey).id : null);
    const tasks = this.q(`${TASK_SELECT} WHERE t.milestone_id = ? ORDER BY ${STATUS_ORDER_SQL}, ${BOARD_ORDER_SQL}`)
      .all(row.id)
      .map((r) => this.formatTask(r));
    return { ...this.formatMilestone(row), tasks };
  }

  createMilestone(projectKey, input, actor) {
    const milestone = this.tx(() => {
      const project = this.projectRow(projectKey);
      const data = { description: '', due_date: null, status: 'open', ...this.milestoneInput(input) };
      if (this.q('SELECT 1 FROM milestones WHERE project_id = ? AND name = ? COLLATE NOCASE').get(project.id, data.name)) {
        throw new ApiError(409, `Milestone "${data.name}" already exists in ${project.key}`);
      }
      const ts = now();
      const { lastInsertRowid } = this.q(
        'INSERT INTO milestones (project_id, name, description, due_date, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(project.id, data.name, data.description, data.due_date, data.status, ts, ts);
      const id = Number(lastInsertRowid);
      for (const ref of csv(input.tasks)) this.attachToMilestone(this.taskRow(ref), { id, name: data.name }, project.id, actor);
      this.log(project.id, null, null, actor, 'milestone_created', { name: data.name, due_date: data.due_date });
      return this.formatMilestone(this.milestoneRow(id));
    });
    this.emit('milestone.created', milestone.project);
    return milestone;
  }

  updateMilestone(ref, patch, actor) {
    const milestone = this.tx(() => {
      const row = this.milestoneRow(ref, patch.project ? this.projectRow(patch.project).id : null);
      const data = this.milestoneInput(patch, row);
      const changes = {};
      for (const [field, value] of Object.entries(data)) {
        if (field === 'description' ? value !== row.description : value !== row[field]) {
          changes[field] = field === 'description' ? 'edited' : [row[field], value];
        }
      }
      if (data.name && data.name.toLowerCase() !== row.name.toLowerCase()) {
        const clash = this.q('SELECT 1 FROM milestones WHERE project_id = ? AND name = ? COLLATE NOCASE AND id <> ?').get(
          row.project_id,
          data.name,
          row.id,
        );
        if (clash) throw new ApiError(409, `Milestone "${data.name}" already exists`);
      }
      const merged = { ...row, ...data };
      this.q('UPDATE milestones SET name = ?, description = ?, due_date = ?, status = ?, updated_at = ? WHERE id = ?').run(
        merged.name,
        merged.description,
        merged.due_date,
        merged.status,
        now(),
        row.id,
      );
      for (const taskRef of csv(patch.add_tasks)) this.attachToMilestone(this.taskRow(taskRef), merged, row.project_id, actor);
      if (Object.keys(changes).length) {
        this.log(row.project_id, null, null, actor, 'milestone_updated', { name: merged.name, changes });
      }
      return this.formatMilestone(this.milestoneRow(row.id));
    });
    this.emit('milestone.updated', milestone.project);
    return milestone;
  }

  // Agents fill and close sprints and milestones, but the plan is the Director's, so only they delete one.
  deleteMilestone(ref, actor, { role = 'agent' } = {}) {
    const row = this.milestoneRow(ref);
    if (role !== 'director') throw directorOnly('delete a milestone');
    const project = this.q('SELECT key FROM projects WHERE id = ?').get(row.project_id).key;
    this.tx(() => {
      this.q('DELETE FROM milestones WHERE id = ?').run(row.id);
      this.log(row.project_id, null, null, actor, 'milestone_deleted', { name: row.name });
    });
    this.emit('milestone.deleted', project);
    return { deleted: row.name, tasks_detached: true };
  }

  attachToMilestone(taskRow, milestone, projectId, actor) {
    if (taskRow.project_id !== projectId) {
      throw new ApiError(400, `${taskKey(taskRow)} belongs to another project than this milestone`);
    }
    if (taskRow.milestone_id === milestone.id) return;
    this.q('UPDATE tasks SET milestone_id = ?, updated_at = ? WHERE id = ?').run(milestone.id, now(), taskRow.id);
    this.log(projectId, taskRow.id, taskKey(taskRow), actor, 'updated', {
      changes: { milestone: [taskRow.milestone_name, milestone.name] },
    });
  }

  // ------------------------------------------------------------------ epics

  // An epic is referenced by key/id, or by title within a project.
  epicRow(ref, projectId = null) {
    const s = String(ref ?? '').trim();
    let row;
    if (projectId !== null && isBet(s)) {
      row = this.taskRow(String(this.bets.epicOf(projectId, s)));
    } else if (/^\d+$/.test(s) || /^[A-Za-z][A-Za-z0-9]*-\d+$/.test(s)) {
      row = this.taskRow(s);
    } else if (projectId !== null) {
      row = this.q(`${TASK_SELECT} WHERE t.project_id = ? AND t.type = 'epic' AND t.title = ? COLLATE NOCASE`).get(projectId, s);
      if (!row) throw new ApiError(404, `Epic not found: ${s}. List them with list_epics or create one with create_epic.`);
    } else {
      throw new ApiError(400, `Reference epics by key (e.g. "AS-21"), or pass the project to look up "${s}" by title`);
    }
    if (row.type !== 'epic') throw new ApiError(400, `${taskKey(row)} is not an epic (it's a ${row.type})`);
    if (projectId !== null && row.project_id !== projectId) throw new ApiError(400, `Epic ${taskKey(row)} belongs to another project`);
    return row;
  }

  // What a bet does to its epic and tasks when it ends (src/bets.js). In a tx.
  closeBetEpic(epicId, { stopped, note, by, ts }) {
    const row = this.taskRow(String(epicId));
    const title = stopped ? `Stopped: ${row.title}`.slice(0, 500) : row.title;
    this.q("UPDATE tasks SET status = 'done', title = ?, completed_at = ?, updated_at = ? WHERE id = ?").run(title, ts, ts, row.id);
    this.log(row.project_id, row.id, taskKey(row), by, 'updated', { changes: { status: [row.status, 'done'], ...(title !== row.title && { title: [row.title, title] }) } });
    this.insertComment(row, note, by, ts);
  }

  // A bet goes on after a result, so its epic is open again. In a tx.
  reopenBetEpic(epicId, { note, by, ts }) {
    const row = this.taskRow(String(epicId));
    this.q("UPDATE tasks SET status = 'in_progress', completed_at = NULL, updated_at = ? WHERE id = ?").run(ts, row.id);
    this.log(row.project_id, row.id, taskKey(row), by, 'updated', { changes: { status: [row.status, 'in_progress'] } });
    this.insertComment(row, note, by, ts);
  }

  // Takes the unfinished tasks of an epic back to the backlog and out of it: running ones are released, submitted ones aren't merged.
  // Those made since `madeSince` have no use without it, so they count as given up on. In a tx. The keys.
  letGoOfTasks(epicId, { note, madeSince, by, ts }) {
    const rows = this.q(`${TASK_SELECT} WHERE t.epic_id = ? AND t.status <> 'done' ORDER BY t.id`).all(epicId);
    for (const row of rows) {
      if (row.status === 'review') this.jobs.cancel(row.id);
      const stamps = statusTimestamps(row, 'backlog', ts);
      const given = row.shelved || row.created_at >= madeSince;
      const checkpoint = row.checkpoint ?? (row.status === 'in_progress' ? JSON.stringify({ body: note, by, at: ts }) : null);
      this.q(
        `UPDATE tasks SET status = 'backlog', epic_id = NULL, assignee = NULL, review_assignee = NULL, review_claimed_at = NULL, checkpoint = ?, shelved = ?, escalation = ?,
           started_at = ?, completed_at = ?, updated_at = ? WHERE id = ?`,
      ).run(checkpoint, given ? 1 : 0, given ? JSON.stringify({ state: 'cleared', reason: note.replace(/\*\*/g, '').slice(0, 300), plans: 0, failed_by: [], rounds_at: 0, at: ts }) : row.escalation, stamps.started_at, stamps.completed_at, ts, row.id);
      this.placeInColumn(row.project_id, 'backlog', row.id);
      this.log(row.project_id, row.id, taskKey(row), by, 'updated', {
        changes: { ...(row.status !== 'backlog' && { status: [row.status, 'backlog'] }), ...(row.assignee && { assignee: [row.assignee, null] }), epic: [row.epic_key, null] },
      });
      this.insertComment(row, note, by, ts);
    }
    return rows.map(taskKey);
  }

  childProgress(epicId) {
    return this.progressFor('epic_id', epicId);
  }

  progressFor(column, id) {
    const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
    let pointsTotal = 0;
    let pointsDone = 0;
    for (const c of this.q(
      `SELECT status, COUNT(*) AS n, COALESCE(SUM(estimate), 0) AS pts FROM tasks WHERE ${column} = ? GROUP BY status`,
    ).all(id)) {
      counts[c.status] = c.n;
      pointsTotal += c.pts;
      if (c.status === 'done') pointsDone += c.pts;
    }
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    return {
      task_counts: counts,
      total,
      done: counts.done,
      percent: total ? Math.round((counts.done / total) * 100) : 0,
      points_total: pointsTotal,
      points_done: pointsDone,
    };
  }

  listEpics(projectKey) {
    const project = this.projectRow(projectKey);
    return this.q(`${TASK_SELECT} WHERE t.project_id = ? AND t.type = 'epic' ORDER BY t.status = 'done', ${BOARD_ORDER_SQL}`)
      .all(project.id)
      .map((r) => ({ ...this.formatTask(r), progress: this.childProgress(r.id) }));
  }

  createEpic(projectKey, input, actor, { role = 'agent' } = {}) {
    const epic = this.tx(() => {
      const id = this.insertTask(
        { ...input, project: projectKey, type: 'epic', status: input.status ?? 'todo', epic: undefined, sprint: undefined },
        actor,
        undefined,
        { role },
      );
      const row = this.taskRow(id);
      for (const ref of csv(input.tasks)) this.attachToEpic(this.taskRow(ref), row, actor);
      return { ...this.formatTask(this.taskRow(id)), progress: this.childProgress(id) };
    });
    this.emit('task.created', epic.project, epic.key);
    return epic;
  }

  attachToEpic(task, epic, actor) {
    if (task.type === 'epic') throw new ApiError(400, `${taskKey(task)} is an epic; epics can't be nested`);
    if (task.project_id !== epic.project_id) throw new ApiError(400, `${taskKey(task)} is in another project`);
    if (task.epic_id === epic.id) return;
    this.q('UPDATE tasks SET epic_id = ?, updated_at = ? WHERE id = ?').run(epic.id, now(), task.id);
    this.log(task.project_id, task.id, taskKey(task), actor, 'updated', { changes: { epic: [task.epic_key, taskKey(epic)] } });
  }

  // ---------------------------------------------------------------- sprints

  // A sprint is referenced by id, by name (within a project), or as "active".
  sprintRow(ref, projectId = null) {
    const s = String(ref ?? '').trim();
    let row;
    if (/^\d+$/.test(s)) {
      row = this.q('SELECT * FROM sprints WHERE id = ?').get(Number(s));
      if (row && projectId !== null && row.project_id !== projectId) row = undefined;
    } else if (projectId !== null && s.toLowerCase() === 'active') {
      row = this.q("SELECT * FROM sprints WHERE project_id = ? AND status = 'active'").get(projectId);
      if (!row) throw new ApiError(404, 'There is no active sprint');
    } else if (projectId !== null) {
      row = this.q('SELECT * FROM sprints WHERE project_id = ? AND name = ? COLLATE NOCASE').get(projectId, s);
    } else {
      const matches = this.q('SELECT * FROM sprints WHERE name = ? COLLATE NOCASE').all(s).filter((x) => this.access.sees(x.project_id));
      if (matches.length > 1) throw new ApiError(400, `Sprint name "${s}" exists in several projects; pass the project too`);
      row = matches[0];
    }
    if (!row || !this.access.admits(row.project_id)) throw new ApiError(404, `Sprint not found: ${s || '(empty)'}. List them with list_sprints or create one with create_sprint.`);
    return row;
  }

  formatSprint(row) {
    return {
      id: row.id,
      project: this.q('SELECT key FROM projects WHERE id = ?').get(row.project_id).key,
      name: row.name,
      goal: row.goal,
      status: row.status,
      start_date: row.start_date,
      end_date: row.end_date,
      position: row.position,
      ...this.progressFor('sprint_id', row.id),
      created_at: row.created_at,
      updated_at: row.updated_at,
      completed_at: row.completed_at,
    };
  }

  listSprints(projectKey, { status } = {}) {
    const project = this.projectRow(projectKey);
    const statuses = csv(status).map((s) => oneOf(s, SPRINT_STATUSES, 'sprint status'));
    // Active first, then upcoming in planned order, then finished ones.
    return this.q(
      `SELECT * FROM sprints WHERE project_id = ?
       ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'planned' THEN 1 ELSE 2 END, position, id`,
    )
      .all(project.id)
      .filter((row) => !statuses.length || statuses.includes(row.status))
      .map((row) => this.formatSprint(row));
  }

  sprintTasks(sprintId) {
    return this.q(`${TASK_SELECT} WHERE t.sprint_id = ? ORDER BY t.status = 'done', ${BOARD_ORDER_SQL}`)
      .all(sprintId)
      .map((r) => this.formatTask(r));
  }

  getSprint(ref, projectKey) {
    const row = this.sprintRow(ref, projectKey ? this.projectRow(projectKey).id : null);
    return { ...this.formatSprint(row), tasks: this.sprintTasks(row.id) };
  }

  // The whole plan at a glance: every sprint with its tasks, plus unscheduled work.
  getPlan(projectKey) {
    const project = this.projectRow(projectKey);
    return {
      project: this.formatProject(project),
      sprints: this.listSprints(project.key).map((s) => ({ ...s, tasks: this.sprintTasks(s.id) })),
      unscheduled: this.q(
        `${TASK_SELECT} WHERE t.project_id = ? AND t.sprint_id IS NULL AND ${NOT_EPIC_SQL} AND t.status <> 'done'
         ORDER BY ${BOARD_ORDER_SQL}`,
      )
        .all(project.id)
        .map((r) => this.formatTask(r)),
      epics: this.listEpics(project.key),
      decisions: this.listDecisions(project.key),
    };
  }

  sprintInput(input, existing = {}) {
    const out = {};
    if (input.name !== undefined) out.name = text(input.name, 'name', { max: 120, required: true });
    if (input.goal !== undefined) out.goal = text(input.goal, 'goal', { max: 20000 }) ?? '';
    const start = isoDate(input.start_date, 'start_date');
    const end = isoDate(input.end_date, 'end_date');
    if (start !== undefined) out.start_date = start;
    if (end !== undefined) out.end_date = end;
    const s = out.start_date === undefined ? existing.start_date : out.start_date;
    const e = out.end_date === undefined ? existing.end_date : out.end_date;
    if (s && e && e < s) throw new ApiError(400, 'end_date must be on or after start_date');
    return out;
  }

  createSprint(projectKey, input, actor) {
    const sprint = this.tx(() => {
      const project = this.projectRow(projectKey);
      const data = { goal: '', start_date: null, end_date: null, ...this.sprintInput(input) };
      if (!data.name) {
        const count = this.q('SELECT COUNT(*) AS n FROM sprints WHERE project_id = ?').get(project.id).n;
        let n = count + 1;
        while (this.q('SELECT 1 FROM sprints WHERE project_id = ? AND name = ? COLLATE NOCASE').get(project.id, `Sprint ${n}`)) n++;
        data.name = `Sprint ${n}`;
      }
      if (this.q('SELECT 1 FROM sprints WHERE project_id = ? AND name = ? COLLATE NOCASE').get(project.id, data.name)) {
        throw new ApiError(409, `Sprint "${data.name}" already exists in ${project.key}`);
      }
      const position = this.q('SELECT COALESCE(MAX(position), -1) + 1 AS pos FROM sprints WHERE project_id = ?').get(project.id).pos;
      const ts = now();
      const { lastInsertRowid } = this.q(
        `INSERT INTO sprints (project_id, name, goal, start_date, end_date, status, position, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'planned', ?, ?, ?)`,
      ).run(project.id, data.name, data.goal, data.start_date, data.end_date, position, ts, ts);
      const row = this.sprintRow(Number(lastInsertRowid));
      for (const ref of csv(input.tasks)) this.attachToSprint(this.taskRow(ref), row, actor);
      this.log(project.id, null, null, actor, 'sprint_created', { name: data.name });
      if (input.status && input.status !== 'planned') this.setSprintStatus(row, input.status, input, actor);
      return this.formatSprint(this.sprintRow(row.id));
    });
    this.emit('sprint.created', sprint.project);
    return sprint;
  }

  updateSprint(ref, patch, actor) {
    const result = this.tx(() => {
      const row = this.sprintRow(ref, patch.project ? this.projectRow(patch.project).id : null);
      const data = this.sprintInput(patch, row);
      const changes = {};
      for (const [field, value] of Object.entries(data)) {
        if (value !== row[field]) changes[field] = field === 'goal' ? 'edited' : [row[field], value];
      }
      if (data.name && data.name.toLowerCase() !== row.name.toLowerCase()) {
        if (this.q('SELECT 1 FROM sprints WHERE project_id = ? AND name = ? COLLATE NOCASE AND id <> ?').get(row.project_id, data.name, row.id)) {
          throw new ApiError(409, `Sprint "${data.name}" already exists`);
        }
      }
      if (Object.keys(changes).length) {
        const merged = { ...row, ...data };
        this.q('UPDATE sprints SET name = ?, goal = ?, start_date = ?, end_date = ?, updated_at = ? WHERE id = ?').run(
          merged.name,
          merged.goal,
          merged.start_date,
          merged.end_date,
          now(),
          row.id,
        );
        this.log(row.project_id, null, null, actor, 'sprint_updated', { name: merged.name, changes });
      }
      const current = this.sprintRow(row.id);
      for (const taskRef of csv(patch.add_tasks)) this.attachToSprint(this.taskRow(taskRef), current, actor);
      for (const taskRef of csv(patch.remove_tasks)) {
        const task = this.taskRow(taskRef);
        if (task.sprint_id !== row.id) continue;
        this.q('UPDATE tasks SET sprint_id = NULL, updated_at = ? WHERE id = ?').run(now(), task.id);
        this.log(task.project_id, task.id, taskKey(task), actor, 'updated', { changes: { sprint: [row.name, null] } });
      }
      const transition = patch.status !== undefined ? this.setSprintStatus(current, patch.status, patch, actor) : {};
      return { ...this.formatSprint(this.sprintRow(row.id)), ...transition };
    });
    this.emit('sprint.updated', result.project);
    return result;
  }

  // planned -> active -> completed. Completing carries unfinished tasks over to
  // `carry_over_to` (a sprint, or null for unscheduled); by default the next planned sprint.
  setSprintStatus(row, value, { carry_over_to: carryOver } = {}, actor) {
    const status = oneOf(value, SPRINT_STATUSES, 'sprint status');
    if (status === row.status) return {};
    const ts = now();
    const result = {};
    if (status === 'active') {
      const active = this.q("SELECT name FROM sprints WHERE project_id = ? AND status = 'active' AND id <> ?").get(row.project_id, row.id);
      if (active) throw new ApiError(409, `"${active.name}" is already active; complete it first`);
      this.q("UPDATE sprints SET status = 'active', start_date = COALESCE(start_date, ?), completed_at = NULL, updated_at = ? WHERE id = ?").run(
        today(),
        ts,
        row.id,
      );
      this.log(row.project_id, null, null, actor, 'sprint_started', { name: row.name });
    } else if (status === 'completed') {
      let target = null;
      if (carryOver === undefined) {
        target =
          this.q("SELECT * FROM sprints WHERE project_id = ? AND status = 'planned' AND id <> ? ORDER BY position, id").get(
            row.project_id,
            row.id,
          ) ?? null;
      } else if (carryOver !== null && carryOver !== '' && String(carryOver).toLowerCase() !== 'none') {
        target = this.sprintRow(carryOver, row.project_id);
        if (target.id === row.id) throw new ApiError(400, 'carry_over_to must be a different sprint');
      }
      const open = this.q(`${TASK_SELECT} WHERE t.sprint_id = ? AND t.status <> 'done'`).all(row.id);
      for (const task of open) {
        this.q('UPDATE tasks SET sprint_id = ?, updated_at = ? WHERE id = ?').run(target?.id ?? null, ts, task.id);
      }
      this.q("UPDATE sprints SET status = 'completed', end_date = COALESCE(end_date, ?), completed_at = ?, updated_at = ? WHERE id = ?").run(
        today(),
        ts,
        ts,
        row.id,
      );
      result.carried_over = open.map(taskKey);
      result.carried_to = target?.name ?? null;
      this.log(row.project_id, null, null, actor, 'sprint_completed', { name: row.name, ...result });
    } else {
      this.q("UPDATE sprints SET status = 'planned', completed_at = NULL, updated_at = ? WHERE id = ?").run(ts, row.id);
      this.log(row.project_id, null, null, actor, 'sprint_updated', { name: row.name, changes: { status: [row.status, 'planned'] } });
    }
    return result;
  }

  // The Director's, like deleting a milestone.
  deleteSprint(ref, actor, { role = 'agent' } = {}) {
    const row = this.sprintRow(ref);
    if (role !== 'director') throw directorOnly('delete a sprint');
    const project = this.q('SELECT key FROM projects WHERE id = ?').get(row.project_id).key;
    this.tx(() => {
      this.q('DELETE FROM sprints WHERE id = ?').run(row.id);
      this.log(row.project_id, null, null, actor, 'sprint_deleted', { name: row.name });
    });
    this.emit('sprint.deleted', project);
    return { deleted: row.name, tasks_unscheduled: true };
  }

  attachToSprint(task, sprint, actor) {
    if (task.type === 'epic') throw new ApiError(400, `${taskKey(task)} is an epic; put its tasks in sprints instead`);
    if (task.project_id !== sprint.project_id) throw new ApiError(400, `${taskKey(task)} is in another project`);
    if (task.sprint_id === sprint.id) return;
    this.q('UPDATE tasks SET sprint_id = ?, updated_at = ? WHERE id = ?').run(sprint.id, now(), task.id);
    this.log(task.project_id, task.id, taskKey(task), actor, 'updated', { changes: { sprint: [task.sprint_name, sprint.name] } });
  }

  // ------------------------------------------------------------------ loops

  loopRow(projectId) {
    return this.q('SELECT * FROM project_loops WHERE project_id = ?').get(projectId) ?? null;
  }

  loopConfig(row) {
    return normLoopConfig({}, JSON.parse(row?.config || '{}'));
  }

  boardSummary(projectId) {
    const rows = this.q(`${TASK_SELECT} WHERE t.project_id = ? AND ${NOT_EPIC_SQL}`).all(projectId);
    const counts = { backlog: 0, todo: 0, in_progress: 0, review: 0, done: 0, claimable: 0, blocked_todo: 0, reviewable: 0, shelved: 0 };
    for (const r of rows) {
      counts[r.status] = (counts[r.status] ?? 0) + 1;
      const t = this.formatTaskBase(r);
      if (r.status === 'todo') {
        if (!t.blocked && !t.waiting_on_director) counts.claimable++;
        else counts.blocked_todo++;
      }
      if (r.status === 'review' && !r.needs_review) counts.reviewable++;
      if (r.shelved) counts.shelved++;
    }
    return counts;
  }

  formatLoop(project, row) {
    const settings = readSettings(project);
    const out = this.rests.outOfUsage(row);
    const config = normLoopConfig({}, row ? JSON.parse(row.config || '{}') : {});
    return {
      project: project.key,
      status: row?.status ?? 'idle',
      goal: row?.goal ?? '',
      participants: row ? JSON.parse(row.participants || '[]') : [],
      config,
      iteration: row?.iteration ?? 0,
      active_plan_agent: row?.active_plan_agent ?? null,
      active_plan_at: row?.active_plan_at ?? null,
      completion_proposal: row?.completion_proposal ? JSON.parse(row.completion_proposal) : null,
      stop_reason: row?.stop_reason ?? null,
      started_at: row?.started_at ?? null,
      updated_at: row?.updated_at ?? null,
      completed_at: row?.completed_at ?? null,
      hands_off: settings.hands_off,
      active_ms: row ? this.runs.activeMs(row) : 0,
      run_id: row?.run_id ?? null,
      spent: row?.started_at ? this.scores.spentOnLoop(project.id, row.started_at) : { tokens: 0, cached_tokens: 0, cost_usd: 0, turns: 0 },
      seen: row ? JSON.parse(row.seen) : {},
      ...(out.length && { out_of_usage: out }),
      ...(config.mode === 'lead' && { team: this.leadTeam.summary(row) }),
      ...(row && this.leadTeam.of(row).limits && { person_limits: this.leadTeam.of(row).limits }),
      ...((settings.verification || landsLater(settings)) && { runner: { online: Boolean(this.jobs.online(project.key)), pending: this.jobs.pending(project.id) } }),
      board_summary: this.boardSummary(project.id),
    };
  }

  getLoop(projectKey) {
    const project = this.projectRow(projectKey);
    this.reclaimExpiredClaims(project.id);
    return this.formatLoop(project, this.loopRow(project.id));
  }

  assertLoopAdmin(project, role, what) {
    if (role === 'director') return;
    if (!readSettings(project).hands_off) throw directorOnly(what);
  }

  // A loop needs hands-off. That is a project setting, so on a team board it takes an admin.
  switchHandsOff(project, ts = now()) {
    if (!this.access.isAdmin(project.team_id)) {
      throw new ApiError(403, `A loop needs ${project.key} to be hands-off, and only an admin can switch that on: in the project's settings, or by starting the loop`);
    }
    this.q('UPDATE projects SET settings = ?, updated_at = ? WHERE id = ?').run(JSON.stringify({ ...JSON.parse(project.settings ?? '{}'), hands_off: true }), ts, project.id);
  }

  // A lead works for weeks on people's machines, so on a team board an admin turns it on. Anyone who works there can stop it.
  // In a tx, after the loop's row is written.
  assertLeadMode(project, before, status, config, participants) {
    if (config.mode !== 'lead') return;
    const wasOn = before && JSON.parse(before.config || '{}').mode === 'lead';
    const goesOn = wasOn && (status !== 'running' || ['running', 'paused'].includes(before.status));
    const admin = this.access.isAdmin(project.team_id);
    if (!goesOn && !admin) throw new ApiError(403, `Only an admin can turn on lead mode in ${project.key}: it decides what is built there for as long as it runs`);
    const had = normLoopConfig({}, JSON.parse(before?.config || '{}'));
    if (!admin && BUDGET_FIELDS.some((f) => had[f] !== config[f])) throw new ApiError(403, `Only an admin can change what the lead of ${project.key} may use (${BUDGET_FIELDS.join(', ')}). Any member can pause it`);
    if (status === 'running') this.lead.assertCanLead(project, participants);
  }

  startLoop(projectKey, input = {}, actor, { role = 'agent' } = {}) {
    const loop = this.tx(() => {
      const project = this.projectRow(projectKey);
      const settings = readSettings(project);
      if (role !== 'director' && !settings.hands_off) {
        throw directorOnly('start a project loop (enable hands_off first, or start it from the board)');
      }
      // When the Director starts a loop, auto-enable hands_off unless explicitly opted out.
      if (role === 'director' && !settings.hands_off && input.enable_hands_off !== false) {
        this.switchHandsOff(project);
      }
      const existing = this.loopRow(project.id);
      const participants =
        input.participants !== undefined
          ? normParticipants(input.participants, JSON.parse(existing?.participants || '[]'))
          : existing
            ? JSON.parse(existing.participants || '[]')
            : [];
      const mergedInput = { ...(input.config ?? {}), ...input };
      const before = existing ? JSON.parse(existing.config || '{}') : DEFAULT_LOOP_CONFIG;
      const config = normLoopConfig(mergedInput, before);
      // A lead works from its brief. The goal of a loop that ran here earlier isn't what somebody wants from it now.
      const lastGoal = config.mode === 'lead' && before.mode !== 'lead' ? '' : (existing?.goal ?? project.description ?? '');
      const goal = input.goal !== undefined ? (text(input.goal, 'goal', { max: 20000 }) ?? '') : lastGoal;
      const resetIterations =
        input.reset_iterations !== undefined
          ? input.reset_iterations === true || input.reset_iterations === 'true'
          : !existing || ['idle', 'completed', 'stopped'].includes(existing.status);
      const ts = now();
      const iteration = resetIterations ? 0 : (existing?.iteration ?? 0);
      const startedAt = resetIterations || !existing?.started_at ? ts : existing.started_at;
      if (existing) {
        this.q(
          `UPDATE project_loops
           SET status = 'running', goal = ?, participants = ?, config = ?, iteration = ?,
               active_plan_agent = NULL, active_plan_at = NULL, completion_proposal = NULL,
               stop_reason = NULL, started_at = ?, updated_at = ?, completed_at = NULL
           WHERE project_id = ?`,
        ).run(goal, JSON.stringify(participants), JSON.stringify(config), iteration, startedAt, ts, project.id);
      } else {
        this.q(
          `INSERT INTO project_loops (project_id, status, goal, participants, config, iteration, started_at, updated_at)
           VALUES (?, 'running', ?, ?, ?, ?, ?, ?)`,
        ).run(project.id, goal, JSON.stringify(participants), JSON.stringify(config), iteration, startedAt, ts);
      }
      this.assertLeadMode(project, existing, 'running', config, participants);
      if (role === 'director') this.leadTeam.gave(project.id, mergedInput, config, startedAt, { starts: resetIterations });
      this.leadTeam.changed(project, existing, participants, actor, ts, { startedWith: text(input.started_with, 'started_with', { max: 4000 }) });
      // A worker that sat out left when its loop did, so what it said then says nothing about a fresh run. In one that is running, it still waits.
      if (resetIterations && existing && existing.status !== 'running') this.q("UPDATE project_loops SET out_of_usage = '{}' WHERE project_id = ?").run(project.id);
      if (config.mode === 'lead') this.firstCheck.settle(project);
      this.runs.sync(project.id, { restart: resetIterations });
      this.q("UPDATE project_loops SET plan_state = NULL, seen = '{}' WHERE project_id = ?").run(project.id);
      this.log(project.id, null, null, actor, 'loop_started', {
        goal: goal.slice(0, 300),
        participants: participants.map((p) => p.agent),
        max_iterations: config.max_iterations,
        ...(config.mode === 'lead' && { mode: 'lead' }),
      });
      return this.formatLoop(this.projectRow(project.key), this.loopRow(project.id));
    });
    this.emit('loop.started', loop.project, null, { loop_status: loop.status, actor });
    return loop;
  }

  updateLoop(projectKey, patch = {}, actor, { role = 'agent' } = {}) {
    const loop = this.tx(() => {
      const project = this.projectRow(projectKey);
      this.assertLoopAdmin(project, role, 'update project loop settings');
      const existing = this.loopRow(project.id);
      const ts = now();
      const nextStatus = patch.status === undefined ? (existing?.status ?? 'idle') : oneOf(patch.status, LOOP_STATUSES, 'loop status');
      if (nextStatus === 'running' && !readSettings(project).hands_off) {
        if (role === 'director') {
          this.switchHandsOff(project, ts);
        } else {
          throw new ApiError(409, `${project.key} must have hands_off enabled to run a loop`);
        }
      }
      const participants =
        patch.participants === undefined ? (existing ? JSON.parse(existing.participants || '[]') : []) : normParticipants(patch.participants, JSON.parse(existing?.participants || '[]'));
      const cfgPatch = { ...(patch.config ?? {}), ...patch };
      const before = existing ? JSON.parse(existing.config || '{}') : DEFAULT_LOOP_CONFIG;
      const config = normLoopConfig(cfgPatch, before);
      const lastGoal = config.mode === 'lead' && before.mode !== 'lead' ? '' : (existing?.goal ?? '');
      const goal = patch.goal === undefined ? lastGoal : (text(patch.goal, 'goal', { max: 20000 }) ?? '');
      const stopReason =
        patch.stop_reason !== undefined
          ? (text(patch.stop_reason, 'stop_reason', { max: 2000 }) || null)
          : nextStatus === 'running'
            ? null
            : (existing?.stop_reason ?? null);
      const clearPlan = patch.clear_plan_lock === true || ['idle', 'stopped', 'completed'].includes(nextStatus);
      if (patch.wake === true) this.rests.wake(project, ts);
      const activePlanAgent = clearPlan ? null : (existing?.active_plan_agent ?? null);
      const activePlanAt = clearPlan ? null : (existing?.active_plan_at ?? null);
      const leading = config.mode === 'lead';
      if (leading && nextStatus === 'completed') throw new ApiError(409, this.lead.noFinish(project.key));
      const proposal = nextStatus === 'idle' || nextStatus === 'stopped' || leading ? null : (existing?.completion_proposal ?? null);
      const iteration = patch.reset_iterations === true ? 0 : (existing?.iteration ?? 0);
      const startedAt = nextStatus === 'running' && !existing?.started_at ? ts : (existing?.started_at ?? null);
      const completedAt = nextStatus === 'completed' ? (existing?.completed_at ?? ts) : nextStatus === 'running' ? null : (existing?.completed_at ?? null);
      if (existing) {
        this.q(
          `UPDATE project_loops
           SET status = ?, goal = ?, participants = ?, config = ?, iteration = ?,
               active_plan_agent = ?, active_plan_at = ?, completion_proposal = ?,
               stop_reason = ?, started_at = ?, updated_at = ?, completed_at = ?
           WHERE project_id = ?`,
        ).run(
          nextStatus,
          goal,
          JSON.stringify(participants),
          JSON.stringify(config),
          iteration,
          activePlanAgent,
          activePlanAt,
          proposal,
          stopReason,
          startedAt,
          ts,
          completedAt,
          project.id,
        );
      } else {
        this.q(
          `INSERT INTO project_loops (project_id, status, goal, participants, config, iteration, active_plan_agent, active_plan_at, completion_proposal, stop_reason, started_at, updated_at, completed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          project.id,
          nextStatus,
          goal,
          JSON.stringify(participants),
          JSON.stringify(config),
          iteration,
          activePlanAgent,
          activePlanAt,
          proposal,
          stopReason,
          startedAt,
          ts,
          completedAt,
        );
      }
      this.assertLeadMode(project, existing, nextStatus, config, participants);
      if (role === 'director') this.leadTeam.gave(project.id, cfgPatch, config, startedAt);
      const startedWith = text(patch.started_with, 'started_with', { max: 4000 });
      if (patch.participants !== undefined || startedWith !== undefined) this.leadTeam.changed(project, existing, participants, actor, ts, { startedWith });
      this.runs.sync(project.id);
      if (nextStatus === 'running' && existing?.status !== 'running') this.q('UPDATE project_loops SET plan_state = NULL WHERE project_id = ?').run(project.id);
      this.log(project.id, null, null, actor, 'loop_updated', { status: nextStatus, ...(stopReason && { stop_reason: stopReason }) });
      return this.formatLoop(this.projectRow(project.key), this.loopRow(project.id));
    });
    this.emit('loop.updated', loop.project, null, { loop_status: loop.status, actor });
    return loop;
  }

  // The participants that the lead decided on (staffing.js), read as any change of the team is. In a tx.
  normSeats(seats, had, field) {
    try {
      return normParticipants(seats, had);
    } catch (err) {
      if (err instanceof ApiError) throw new ApiError(err.status, err.message.replace(/participants(\[0\])?/, field));
      throw err;
    }
  }

  setTeam(project, participants, actor, ts) {
    const before = this.loopRow(project.id);
    this.q('UPDATE project_loops SET participants = ?, updated_at = ? WHERE project_id = ?').run(JSON.stringify(participants), ts, project.id);
    this.lead.assertCanLead(project, participants);
    this.leadTeam.changed(project, before, participants, actor, ts);
    this.runs.sync(project.id);
  }

  // Ends a loop as completed. In a tx.
  completeLoop(project, proposal, by, reason) {
    const ts = now();
    this.q(
      `UPDATE project_loops
       SET status = 'completed', active_plan_agent = NULL, active_plan_at = NULL,
           completion_proposal = ?, stop_reason = ?, completed_at = ?, updated_at = ?
       WHERE project_id = ?`,
    ).run(JSON.stringify(proposal), reason.slice(0, 500), ts, ts, project.id);
    this.log(project.id, null, null, by, 'loop_completed', {
      proposed_by: proposal.proposed_by,
      ...(proposal.verified_by && { verified_by: proposal.verified_by }),
      summary: proposal.summary.slice(0, 300),
      ...(proposal.feedback && { feedback: proposal.feedback.slice(0, 300) }),
    });
    this.runs.sync(project.id);
  }

  proposeLoopCompletion(projectKey, input = {}, actor) {
    const name = requireAgent(actor);
    const summary = text(input.summary, 'summary', { max: 20000, required: true });
    const verifiedChecks = lines(input.verified_checks);
    const out = this.tx(() => {
      const project = this.projectRow(projectKey);
      const row = this.loopRow(project.id);
      if (!row || row.status !== 'running') {
        throw new ApiError(409, `Loop for ${project.key} is not running (status: ${row?.status ?? 'idle'})`);
      }
      const config = normLoopConfig({}, JSON.parse(row.config || '{}'));
      if (config.mode === 'lead') throw new ApiError(409, this.lead.noFinish(project.key));
      const openStatuses = config.auto_triage_backlog ? ['backlog', 'todo', 'in_progress', 'review'] : ['todo', 'in_progress', 'review'];
      const remaining = this.q(
        `${TASK_SELECT} WHERE t.project_id = ? AND ${NOT_EPIC_SQL} AND t.shelved = 0 AND t.status IN (${openStatuses.map(() => '?').join(', ')}) ORDER BY ${BOARD_ORDER_SQL}`,
      ).all(project.id, ...openStatuses);
      if (remaining.length) {
        const listKeys = remaining.slice(0, 10).map((r) => `${taskKey(r)} (${r.status})`);
        throw new ApiError(
          409,
          `Cannot complete ${project.key} yet — ${remaining.length} open task${remaining.length === 1 ? '' : 's'} remain: ${listKeys.join(', ')}`,
          { remaining: remaining.map(taskKey) },
        );
      }
      const ts = now();
      const proposal = { proposed_by: name, summary, ...(verifiedChecks.length && { verified_checks: verifiedChecks }), at: ts };
      // With a runner, nobody signs off on a base branch that hasn't passed: the audit starts when it has.
      if (readSettings(project).verification) proposal.proof = { state: 'queued', job_id: this.jobs.requestBase(project.id, name) };
      if (!config.require_completion_signoff && !proposal.proof) {
        this.completeLoop(project, proposal, name, summary);
        return { status: 'completed', loop: this.formatLoop(project, this.loopRow(project.id)) };
      }
      this.q(
        `UPDATE project_loops
         SET active_plan_agent = NULL, active_plan_at = NULL, completion_proposal = ?, updated_at = ?
         WHERE project_id = ?`,
      ).run(JSON.stringify(proposal), ts, project.id);
      this.log(project.id, null, null, name, 'loop_completion_proposed', { summary: summary.slice(0, 300) });
      return { status: proposal.proof ? 'awaiting_runner' : 'awaiting_signoff', loop: this.formatLoop(project, this.loopRow(project.id)) };
    });
    this.emit(out.status === 'completed' ? 'loop.completed' : 'loop.updated', out.loop.project, null, {
      loop_status: out.loop.status,
      actor: name,
    });
    return out;
  }

  verifyLoopCompletion(projectKey, input = {}, actor, { role = 'agent' } = {}) {
    const name = role === 'director' ? (agentName(actor) ?? 'director') : requireAgent(actor);
    const vRaw = String(input.verdict ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
    const verdict = LOOP_VERIFY_VERDICTS[vRaw];
    if (!verdict) throw new ApiError(400, `Invalid verdict "${input.verdict}". Expected "accept" or "reject".`);
    const feedback = text(input.feedback, 'feedback', { max: 20000, required: verdict === 'reject' }) || '';
    const out = this.tx(() => {
      const project = this.projectRow(projectKey);
      const row = this.loopRow(project.id);
      if (!row || row.status !== 'running') {
        throw new ApiError(409, `Loop for ${project.key} is not running (status: ${row?.status ?? 'idle'})`);
      }
      const proposal = row.completion_proposal ? JSON.parse(row.completion_proposal) : null;
      if (!proposal) throw new ApiError(409, `There is no pending completion proposal on ${project.key}`);
      if (role !== 'director' && this.oneAgent(proposal.proposed_by, name)) {
        throw new ApiError(403, `Another agent must verify completion of ${project.key}; you proposed it.`);
      }
      if (role !== 'director') this.reviewers.assertAgent(`the completion of ${project.key}`, project.id, proposal.proposed_by, name);
      const ts = now();
      if (verdict === 'accept') {
        if (role !== 'director' && proposal.proof && proposal.proof.state !== 'passed') {
          throw new ApiError(409, `The runner is still checking the base branch of ${project.key}. Call loop_next_turn: the audit comes to you once it passes.`);
        }
        this.completeLoop(project, { ...proposal, verified_by: name, verified_at: ts, ...(feedback && { feedback }) }, name, feedback || proposal.summary);
        return { status: 'completed', loop: this.formatLoop(project, this.loopRow(project.id)) };
      }
      this.q(
        `UPDATE project_loops
         SET completion_proposal = NULL, active_plan_agent = NULL, active_plan_at = NULL, updated_at = ?
         WHERE project_id = ?`,
      ).run(ts, project.id);
      this.log(project.id, null, null, name, 'loop_completion_rejected', {
        proposed_by: proposal.proposed_by,
        feedback: feedback.slice(0, 300),
      });
      return { status: 'running', rejected: true, feedback, loop: this.formatLoop(project, this.loopRow(project.id)) };
    });
    this.emit(out.status === 'completed' ? 'loop.completed' : 'loop.updated', out.loop.project, null, {
      loop_status: out.loop.status,
      actor: name,
    });
    return out;
  }

  // Whether two names are the same agent, for reviews. On a team board a subagent (token/name) is its token's agent.
  oneAgent(a, b) {
    return same(a, b) || (this.teams.mode() === 'team' && same(baseName(a), baseName(b)));
  }

  // In a tx. Hands back what a token's agent and its subagents hold in every project of the team, and the planning turn.
  releaseAgent(teamId, name, note) {
    const ts = now();
    return this.q('SELECT * FROM projects WHERE team_id = ? ORDER BY id').all(teamId).flatMap((project) => {
      const holders = this.q(
        "SELECT assignee AS name FROM tasks WHERE project_id = ? AND status <> 'done' UNION SELECT review_assignee FROM tasks WHERE project_id = ? AND status <> 'done'",
      ).all(project.id, project.id).filter((r) => r.name && same(baseName(r.name), name));
      const loop = this.loopRow(project.id);
      if (loop?.active_plan_agent && same(baseName(loop.active_plan_agent), name)) {
        this.q('UPDATE project_loops SET active_plan_agent = NULL, active_plan_at = NULL, updated_at = ? WHERE project_id = ?').run(ts, project.id);
      }
      return holders.flatMap((h) => this.releaseAgentClaims(project, h.name, note, ts)).map((r) => ({ ...r, project: project.key }));
    });
  }

  // An agent's turn is over, and it won't ask for the next one now. A planning turn that it held goes back. interrupted: for a reason that says
  // nothing about what there is to plan, such as a lost connection. The turn then counts neither towards those that changed nothing nor
  // towards those of its bet.
  releasePlan(ref, input = {}, actor) {
    const project = this.projectRow(ref);
    const name = requireAgent(input.agent ?? actor, 'give back a planning turn');
    const why = interruption(input);
    return this.tx(() => {
      const loop = this.loopRow(project.id);
      const ts = now();
      this.rests.stopClock(project.id, name, ts);
      // A worker whose audit was cut short gives it back the same way.
      const proposal = JSON.parse(loop?.completion_proposal ?? 'null');
      if (loop?.status !== 'completed' && proposal?.audit && same(proposal.audit.agent, name)) {
        const { audit, ...open } = proposal;
        this.q('UPDATE project_loops SET completion_proposal = ? WHERE project_id = ?').run(JSON.stringify(open), project.id);
      }
      if (!loop?.active_plan_agent || !same(loop.active_plan_agent, name)) {
        if (loop) this.leadTeam.turnOver(project, name, ts);
        return { released: false };
      }
      const state = JSON.parse(loop.plan_state ?? 'null');
      if (why && state) {
        state.repeats -= 1;
        const bet = /^bet (\d+)$/.exec(state.why);
        if (bet) this.bets.unplanned(Number(bet[1]));
      }
      this.q('UPDATE project_loops SET active_plan_agent = NULL, active_plan_at = NULL, plan_state = ?, updated_at = ? WHERE project_id = ?').run(state && JSON.stringify(state), ts, project.id);
      this.setEscalations(project.id, 'planning', why ? 'open' : 'cleared');
      this.log(project.id, null, null, name, 'plan_released', { ...(why && { interrupted: why }) });
      this.leadTeam.turnOver(project, name, ts);
      return { released: true };
    });
  }

  // Hands everything an agent holds in a project back to the board: in-progress work returns to To Do
  // (Backlog if it isn't ready) with a resume note, review locks drop, and tasks pinned to it are unpinned.
  // Its submissions waiting in Review stay put: another agent can still review them. Call inside a tx.
  releaseAgentClaims(project, agent, noteBody, ts = now()) {
    const lower = agent.toLowerCase();
    this.rests.stopClock(project.id, agent, ts);
    const rows = this.q(
      `${TASK_SELECT} WHERE t.project_id = ? AND ${NOT_EPIC_SQL} AND t.status <> 'done'
         AND (LOWER(t.assignee) = ? OR LOWER(t.review_assignee) = ?) ORDER BY t.id`,
    ).all(project.id, lower, lower);
    const released = [];
    for (const row of rows) {
      const key = taskKey(row);
      if (row.status === 'review') {
        if (row.review_assignee?.toLowerCase() !== lower) continue;
        this.q('UPDATE tasks SET review_assignee = NULL, review_claimed_at = NULL, updated_at = ? WHERE id = ?').run(ts, row.id);
        this.log(project.id, row.id, key, 'system', 'review_released', { review_assignee: [row.review_assignee, null] });
        released.push({ kind: 'review', key });
      } else if (row.status === 'in_progress') {
        const next = this.missingFields(row).length ? 'backlog' : 'todo';
        const note = row.checkpoint ?? JSON.stringify({ body: noteBody, by: 'system', at: ts });
        this.q('UPDATE tasks SET assignee = NULL, status = ?, checkpoint = ?, updated_at = ? WHERE id = ?').run(next, note, ts, row.id);
        this.placeInColumn(project.id, next, row.id);
        this.log(project.id, row.id, key, 'system', 'released', {
          changes: { status: [row.status, next], assignee: [row.assignee, null] },
          ...(!row.checkpoint && { checkpoint: noteBody.slice(0, 300) }),
        });
        released.push({ kind: 'work', key });
      } else {
        this.q('UPDATE tasks SET assignee = NULL, updated_at = ? WHERE id = ?').run(ts, row.id);
        this.log(project.id, row.id, key, 'system', 'updated', { changes: { assignee: [row.assignee, null] } });
        released.push({ kind: row.rework ? 'rework' : 'assigned', key });
      }
    }
    return released;
  }

  // Replaces one loop participant with another: say, an agent that ran out of usage with its fallback.
  // The newcomer takes over the leaver's roles and seat, and the leaver's claims go back to the board
  // (see releaseAgentClaims), so the loop keeps moving instead of waiting on an agent that can't answer.
  swapLoopParticipant(projectKey, input = {}, actor, { role = 'agent' } = {}) {
    const from = agentName(text(input.from, 'from', { max: 64, required: true }));
    const to = agentName(text(input.to, 'to', { max: 64, required: true }));
    const reason = text(input.reason, 'reason', { max: 2000 }) || '';
    const same = (a, b) => a.toLowerCase() === b.toLowerCase();
    if (same(to, 'anonymous')) throw new ApiError(400, 'to must name the agent taking over');
    if (same(from, to)) throw new ApiError(400, 'from and to must be different agents');
    const out = this.tx(() => {
      const project = this.projectRow(projectKey);
      this.assertLoopAdmin(project, role, 'swap a loop participant');
      const row = this.loopRow(project.id);
      if (!row) throw new ApiError(409, `${project.key} has no loop yet: start one with loop_start`);
      const participants = JSON.parse(row.participants || '[]');
      // An open loop (no participant list) has no seat to hand over: the swap just frees the leaver's claims.
      if (participants.length) {
        const names = participants.map((p) => p.agent).join(', ');
        const seat = participants.findIndex((p) => same(p.agent, from));
        if (participants.some((p) => same(p.agent, to))) {
          throw new ApiError(409, `"${to}" is already a participant of the ${project.key} loop (${names})`, { participants });
        }
        if (seat < 0) throw new ApiError(409, `"${from}" is not a participant of the ${project.key} loop (${names})`, { participants });
        // How the leaver was started says nothing about the newcomer.
        const { cli, model, provider, ...kept } = participants[seat];
        participants[seat] = { ...kept, agent: to, ...(!cli && provider && { provider }) };
      }
      const ts = now();
      // The why stays in the activity log: quoted in a resume note, an agent's own usage-limit error would
      // sit in the next agent's window and read like that agent had run out too.
      const note =
        `${from} left the loop and ${to} took over its seat. ` +
        'This task was mid-flight: check git status, branches and the comments here before redoing any work.';
      const released = this.releaseAgentClaims(project, from, note, ts);
      const heldPlan = Boolean(row.active_plan_agent) && same(row.active_plan_agent, from);
      if (heldPlan) released.push({ kind: 'plan' });
      this.q(
        'UPDATE project_loops SET participants = ?, active_plan_agent = ?, active_plan_at = ?, updated_at = ? WHERE project_id = ?',
      ).run(
        JSON.stringify(participants),
        heldPlan ? null : row.active_plan_agent,
        heldPlan ? null : row.active_plan_at,
        ts,
        project.id,
      );
      this.log(project.id, null, null, agentName(actor) ?? 'anonymous', 'loop_agent_swapped', {
        from,
        to,
        ...(reason && { reason: reason.slice(0, 300) }),
        released: released.filter((r) => r.key).map((r) => r.key),
      });
      return {
        swapped: { from, to, ...(reason && { reason }) },
        released,
        loop: this.formatLoop(project, this.loopRow(project.id)),
      };
    });
    for (const item of out.released) {
      if (item.key) this.emit('task.released', out.loop.project, item.key);
    }
    this.emit('loop.updated', out.loop.project, null, { loop_status: out.loop.status, actor: agentName(actor) ?? 'anonymous' });
    return out;
  }

  // nextLoopTurn decides whether a loop is stuck, so one that no agent ever asks would stay "running" for good. The board looks
  // for those itself, once a minute. A loop that was joined waits for its agents, however long, and so does a lead.
  pauseUnjoined() {
    const paused = this.tx(() =>
      this.q("SELECT * FROM project_loops WHERE status = 'running'")
        .all()
        .flatMap((row) => {
          const config = normLoopConfig({}, JSON.parse(row.config || '{}'));
          if (config.mode === 'lead' || !(config.stuck_minutes > 0) || row.active_plan_agent) return [];
          const since = Math.max(Date.parse(row.started_at ?? 0), Date.parse(row.resumed_at ?? 0));
          if (Object.values(JSON.parse(row.seen)).some((at) => Date.parse(at) >= since)) return [];
          // An agent that said it can't work has a worker that will ask again, so its wait counts from when it said it would be back.
          const out = JSON.parse(row.out_of_usage);
          const due = JSON.parse(row.participants || '[]').map((p) => Date.parse(out[p.agent.toLowerCase()]?.until ?? 0));
          // Somebody who works on the board without asking the loop for turns is still somebody at work.
          const last = Math.max(since, Date.parse(this.lastProgress(row.project_id)?.created_at ?? 0), ...due);
          if (this.awake.since(last) < config.stuck_minutes * 60_000) return [];
          if (this.q("SELECT 1 FROM tasks WHERE project_id = ? AND status = 'in_progress'").get(row.project_id)) return [];
          if (this.beingReviewed(row, config)) return [];
          const project = this.q('SELECT * FROM projects WHERE id = ?').get(row.project_id);
          this.pauseLoop(
            project,
            `Stuck for ${config.stuck_minutes} minutes. No agent has joined: none has asked for a turn since the loop was ${row.resumed_at > row.started_at ? 'resumed' : 'started'}. ` +
              `Start its agents (npm run loop -- ${project.key} --agents claude,codex), or have an open session call loop_next_turn, then resume.`,
          );
          return [project.key];
        }),
    );
    for (const key of paused) this.emit('loop.updated', key, null, { loop_status: 'paused', actor: 'system' });
  }

  // Whether a reviewer is on a task, or an auditor on the proposed completion. Neither shows as work in progress.
  beingReviewed(loop, config) {
    const audit = JSON.parse(loop.completion_proposal ?? 'null')?.audit;
    if (audit && this.awake.since(audit.at) < AUDIT_MINUTES * 60_000) return true;
    const ttl = this.effectiveClaimTtl(loop.project_id, config.claim_ttl_minutes);
    return this.q("SELECT id, review_claimed_at, updated_at FROM tasks WHERE project_id = ? AND status = 'review' AND review_assignee IS NOT NULL")
      .all(loop.project_id)
      .some((t) => !ttl || !this.claimExpired(t.id, t.review_claimed_at ?? t.updated_at, ttl));
  }

  // Pauses the loop with the reason on record. In a tx.
  pauseLoop(project, reason) {
    this.q("UPDATE project_loops SET status = 'paused', stop_reason = ?, updated_at = ? WHERE project_id = ?").run(reason, now(), project.id);
    this.log(project.id, null, null, 'system', 'loop_paused', { reason });
    this.runs.sync(project.id);
  }

  // Which budget of the whole run is used up, as the reason to pause, or null.
  overBudget(project, loop, config) {
    if (config.max_minutes > 0 && this.runs.activeMs(loop) >= config.max_minutes * 60_000) {
      return `Used its ${config.max_minutes} minutes (max_minutes). Raise it and resume to carry on.`;
    }
    if (!config.max_tokens && !config.max_cost_usd) return null;
    const spent = this.scores.spentOnLoop(project.id, loop.started_at);
    if (config.max_tokens > 0 && spent.tokens >= config.max_tokens) return `Used ${spent.tokens} of ${config.max_tokens} tokens (max_tokens). Raise it and resume to carry on.`;
    if (config.max_cost_usd > 0 && spent.cost_usd >= config.max_cost_usd) return `Spent $${spent.cost_usd} of $${config.max_cost_usd} (max_cost_usd). Raise it and resume to carry on.`;
    return null;
  }

  // Which of its own budgets a task has used up since it was last replanned, or null.
  taskOverBudget(row, config) {
    if (!config.task_max_tokens && !config.task_max_cost_usd) return null;
    const spent = this.scores.spentOnTask(row.id, readEscalation(row)?.at);
    if (config.task_max_tokens > 0 && spent.tokens >= config.task_max_tokens) return `over its budget of ${config.task_max_tokens} tokens (${spent.tokens} used)`;
    if (config.task_max_cost_usd > 0 && spent.cost_usd >= config.task_max_cost_usd) return `over its budget of $${config.task_max_cost_usd} ($${spent.cost_usd} spent)`;
    return null;
  }

  // How often agents handed a task back (or let its claim run out) since anything was submitted for it.
  // Seats the supervisor swapped ("system") and agents out of usage say nothing about the task.
  handedBack(row, since) {
    return this.q(
      `SELECT COUNT(*) AS n FROM activity WHERE task_id = ? AND created_at > ?
         AND (action = 'claim_expired' OR (action = 'released' AND actor <> 'system' AND detail NOT LIKE '%"out_of_usage":true%' AND detail NOT LIKE '%"interrupted":%'))
         AND id > COALESCE((SELECT MAX(id) FROM activity WHERE task_id = ? AND action = 'submitted'), 0)`,
    ).get(row.id, readEscalation(row)?.at ?? since ?? '', row.id).n;
  }

  // The last change to the board that wasn't talk or the loop's own bookkeeping.
  lastProgress(projectId) {
    return this.q(
      `SELECT id, created_at FROM activity WHERE project_id = ? AND action NOT LIKE 'loop_%' AND action NOT IN ('commented', 'checkpoint_set', 'review_claimed', 'review_released', 'escalated')
       ORDER BY id DESC LIMIT 1`,
    ).get(projectId);
  }

  // Why nobody in the loop can do anything, or null while somebody can (or is). Each reason says whether
  // planning could clear it: a blocker in the backlog, say, but not a runner that isn't running.
  stallReasons(project, participants, proposal) {
    const has = (role) => !participants.length || participants.some((p) => p.roles.includes(role));
    const member = (agent) => !participants.length || participants.some((p) => same(p.agent, agent) && p.roles.includes('implement'));
    const offline = !this.jobs.online(project.key);
    const noRunner = `needs the runner, and none is running (npm run runner -- ${project.key})`;
    const reasons = [];
    const add = (key, why, fixable = false) => reasons.push({ key, why, fixable });
    const landing = (key, why) => reasons.push({ key, why, fixable: false, landing: true }); // The board notices by itself when that is over.
    if (proposal) {
      if (proposal.proof && proposal.proof.state !== 'passed') {
        const held = this.jobs.heldUp(proposal.proof.job_id);
        if (!offline && !held) return null;
        add(null, offline ? `Completion ${noRunner}` : `the completion waits: ${held}`);
      } else {
        const why = this.reviewers.lacking(project.id, proposal.proposed_by);
        if (!why) return null;
        add(null, `the completion ${why}`);
      }
      return reasons;
    }
    const rows = this.q(`${TASK_SELECT} WHERE t.project_id = ? AND ${NOT_EPIC_SQL} AND t.status IN ('todo', 'in_progress', 'review') ORDER BY ${BOARD_ORDER_SQL}`).all(project.id);
    for (const row of rows) {
      const key = taskKey(row);
      if (row.status === 'in_progress') {
        if (row.waiting_question === null) return null;
        add(key, 'is waiting for the Director to answer a question');
      } else if (row.status === 'review') {
        const settings = readSettings(project);
        const sharing = this.jobs.sharingOf(row);
        const job = this.jobs.mergeOf(row) ?? sharing ?? this.jobs.proofOf(row, settings);
        if (job?.state === 'open') landing(key, `is waiting for its ${gitHost(job.host).pull} to be merged (${job.url})`);
        else if (['queued', 'running'].includes(job?.state) || this.jobs.unseen(row, settings)) {
          if (job?.waits_for) continue; // The task it waits for speaks for itself.
          if (!offline && !job?.problem && !job?.waits_for_machines) return null;
          if (offline) landing(key, noRunner);
          else if (job.problem) landing(key, sharing ? `can't be reviewed yet, because it isn't on ${gitHost(job.host).label}: ${job.problem}` : `is accepted, but ${job.via ? `has no ${gitHost(job.host).pull}` : "isn't merged"} yet: ${job.problem}`);
          else landing(key, `waits for ${job.waits_for_machines.join(' or ')}: no machine that is connected has its commit`);
        } else if (row.needs_review) add(key, 'is waiting for the Director to review it');
        else {
          const why = this.reviewers.lacking(project.id, this.latestSubmitter(row), settings.reviewer_rule);
          if (!why) return null;
          add(key, why);
        }
      } else {
        const open = this.q(DEPENDENCIES_SQL).all(row.id).filter((d) => d.status !== 'done');
        const setup = JSON.parse(row.prerequisites).filter((p) => !p.done).map((p) => `"${p.text}"`);
        if (open.length) add(key, `is blocked by ${open.map((d) => `${d.key} (${STATUS_NAMES[d.status]})`).join(', ')}`, open.some((d) => d.status === 'backlog'));
        else if (setup.length) add(key, `needs setup first: ${setup.join(', ')}`, true);
        else if (row.waiting_question !== null) add(key, 'is waiting for the Director to answer a question');
        else if (row.assignee && !member(row.assignee)) add(key, `is assigned to ${row.assignee}, who can't implement in this loop`, true);
        else if (!has('implement')) add(key, 'has nobody to implement it: no participant has that role');
        else return null;
      }
    }
    return reasons.length ? reasons : null;
  }

  // Whether to leave a review to a reviewer from another provider, who won't share the author's blind spots.
  // Only for a while, and only when one has been around lately and wouldn't leave it to somebody else itself (leaveReworkReview).
  leaveReview(row, name, project, participants, loop, seen) {
    const projectId = project.id;
    const submitter = this.latestSubmitter(row);
    if (!submitter || participants.length < 3) return false;
    const provider = this.scores.providerOf(projectId, submitter);
    if (!provider || this.scores.providerOf(projectId, name) !== provider) return false;
    const since = Date.parse((row.handoff && JSON.parse(row.handoff).submitted_at) ?? row.updated_at);
    if (Date.now() - since > PREFERENCE_MS) return false;
    return participants.some(
      (p) =>
        p.roles.includes('review') &&
        this.reviewers.may(projectId, submitter, p.agent) &&
        ![null, provider].includes(this.scores.providerOf(projectId, p.agent)) &&
        Date.now() - Date.parse(seen[p.agent.toLowerCase()] ?? 0) < PREFERENCE_MS &&
        !this.leaveReworkReview(row, p.agent, project, participants, loop, seen),
    );
  }

  // Whether to leave a replanned task to an agent that hasn't failed it. Same limits.
  leaveTask(row, name, participants, seen) {
    const escalation = readEscalation(row);
    if (!escalation?.failed_by?.some((a) => same(a, name))) return false;
    if (Date.now() - Date.parse(row.updated_at) > PREFERENCE_MS) return false;
    return participants.some(
      (p) => p.roles.includes('implement') && !escalation.failed_by.some((a) => same(a, p.agent)) && Date.now() - Date.parse(seen[p.agent.toLowerCase()] ?? 0) < PREFERENCE_MS,
    );
  }

  // Distinct agents that submitted a round of this task.
  submitters(row) {
    return this.q("SELECT DISTINCT actor FROM activity WHERE task_id = ? AND action = 'submitted' ORDER BY id").all(row.id).map((r) => r.actor);
  }

  // Those, and whoever has it as rework now.
  reworkBuilders(row) {
    return [...new Set([...this.submitters(row), row.assignee].filter(Boolean))];
  }

  // Whether `agent` submitted a round of this task. What somebody else has as rework was given to them, and is no pin left over.
  builtBefore(row, agent) {
    return this.submitters(row).some((a) => same(a, agent)) || same(row.handoff ? JSON.parse(row.handoff).submitted_by : null, agent);
  }

  // For how long (awake, in ms) nobody has heard from `agent` in this project: it asked for no turn, wrote nothing and sent no heartbeat.
  silentFor(project, loop, agent) {
    const lower = agent.toLowerCase();
    // Nothing is heard from these two while they last.
    const audit = JSON.parse(loop?.completion_proposal ?? 'null')?.audit;
    const plan = loop?.active_plan_agent && { agent: loop.active_plan_agent, at: loop.active_plan_at };
    if ([audit, plan].some((turn) => turn?.agent && same(turn.agent, agent) && this.awake.since(turn.at) < AUDIT_MINUTES * 60_000)) return 0;
    const claims = this.q(
      `SELECT h.at, h.hold_ms FROM heard h JOIN tasks t ON t.id = h.task_id
       WHERE t.project_id = ? AND ((t.status = 'in_progress' AND LOWER(t.assignee) = ?) OR (t.status = 'review' AND LOWER(t.review_assignee) = ?))`,
    ).all(project.id, lower, lower);
    if (claims.some((c) => c.hold_ms && this.awake.since(c.at) < c.hold_ms)) return 0;
    const signs = [
      JSON.parse(loop?.seen || '{}')[lower],
      this.q('SELECT created_at AS at FROM activity WHERE project_id = ? AND LOWER(actor) = ? ORDER BY id DESC LIMIT 1').get(project.id, lower)?.at,
      this.q('SELECT MAX(seen_at) AS at FROM lead_turns WHERE project_id = ? AND LOWER(agent) = ?').get(project.id, lower).at,
      ...claims.map((c) => c.at),
    ];
    return Math.min(Infinity, ...signs.filter(Boolean).map((at) => this.awake.since(at)));
  }

  // For how long an author has been gone (ms), or 0 while it isn't. A loop that has just started or gone on gives everybody the time to ask.
  goneFor(project, loop, agent) {
    const silent = this.silentFor(project, loop, agent);
    return silent < GONE_MS || this.sinceBegun(project) < GONE_MS ? 0 : silent;
  }

  // For how long (awake, in ms) the loop has run since it was started or changed.
  sinceBegun(project) {
    const began = this.q("SELECT created_at AS at FROM activity WHERE project_id = ? AND action IN ('loop_started', 'loop_updated') ORDER BY id DESC LIMIT 1").get(project.id)?.at;
    return began ? this.awake.since(began) : Infinity;
  }

  // Why `agent` can take nothing in a running loop now, in words that follow its name, or '': it said so (rests.js), or it is gone.
  away(project, loop, agent) {
    if (loop?.status !== 'running') return '';
    if (this.rests.outOfUsage(loop).some((o) => same(o.agent, agent))) return "can't work now";
    const gone = this.goneFor(project, loop, agent);
    if (!gone) return '';
    return Number.isFinite(gone) ? `hasn't been heard from for ${idleFor(gone)}` : 'was never heard from';
  }

  // Whether `agent` is away for so long that the others go on without it: from when it couldn't work any more until it is due back, or for as long as
  // nobody has heard from it.
  awayLong(project, loop, agent) {
    if (loop?.status !== 'running') return false;
    const out = this.rests.outFor(loop, agent);
    return (out || Math.min(this.goneFor(project, loop, agent), this.sinceBegun(project))) > LONG_AWAY_MS;
  }

  // Those of `agents` that can work now, or all of them if none can: whom it really waits for when each of them could do it.
  whoCan(project, loop, agents) {
    const here = agents.filter((agent) => !this.away(project, loop, agent));
    return here.length ? here : agents;
  }

  // When a rework task was last sent back to To Do.
  reworkSince(row) {
    return lastSendBack(this.commentsFor(row))?.at ?? row.updated_at;
  }

  // Whether `agent` is currently working on something else in this project (task, review, plan, lead turn or audit).
  agentBusy(project, loop, agent) {
    const lower = agent.toLowerCase();
    if (this.q(`SELECT 1 FROM tasks t WHERE t.project_id = ? AND t.status = 'in_progress' AND LOWER(t.assignee) = ? AND ${NOT_EPIC_SQL} AND NOT ${WAITING_SQL}`).get(project.id, lower)) return true;
    if (this.q(`SELECT 1 FROM tasks t WHERE t.project_id = ? AND t.status = 'review' AND LOWER(t.review_assignee) = ? AND ${NOT_EPIC_SQL}`).get(project.id, lower)) return true;
    if (loop?.active_plan_agent && same(loop.active_plan_agent, agent)) return true;
    if (this.q("SELECT 1 FROM lead_turns WHERE project_id = ? AND status = 'running' AND LOWER(agent) = ?").get(project.id, lower)) return true;
    const audit = JSON.parse(loop?.completion_proposal ?? 'null')?.audit;
    if (audit?.agent && same(audit.agent, agent) && this.awake.since(audit.at) < AUDIT_MINUTES * 60_000) return true;
    return false;
  }

  // Leave the review of a task with more than one builder to an agent that didn't build any round,
  // only while one can work and has been seen recently, and only for PREFERENCE_MS of awake time.
  leaveReworkReview(row, name, project, participants, loop, seen) {
    if (!participants.length) return false;
    const builders = this.reworkBuilders(row);
    if (builders.length < 2 || !builders.some((b) => this.oneAgent(b, name))) return false;
    const since = (row.handoff && JSON.parse(row.handoff).submitted_at) ?? row.updated_at;
    if (this.awake.since(since) >= PREFERENCE_MS) return false;
    const out = this.rests.outOfUsage(loop);
    return participants.some(
      (p) =>
        p.roles.includes('review') &&
        this.bets.mayJudge(project, builders, p.agent) &&
        !out.some((o) => same(o.agent, p.agent)) &&
        this.awake.since(seen[p.agent.toLowerCase()] ?? 0) < PREFERENCE_MS,
    );
  }

  // The agents other than `authors` (earlier builders and the prospective taker) that may review.
  reworkReviewers(project, loop, authors, participants, settings) {
    let names = participants.filter((p) => p.roles.includes('review')).map((p) => p.agent);
    if (!participants.length) {
      names = this.reviewers.candidates(project.id, settings.reviewer_rule)?.names;
      if (!this.reviewers.team()) {
        const skip = new Set(['system', 'runner', 'anonymous', ...this.reviewers.directors]);
        const seen = Object.keys(JSON.parse(loop?.seen || '{}')).filter((n) => !skip.has(n.toLowerCase()));
        const base = names ?? this.q('SELECT DISTINCT actor FROM activity WHERE project_id = ?').all(project.id).map((r) => r.actor).filter((n) => !skip.has(n.toLowerCase()));
        names = [...new Set([...base, ...seen])];
      }
    }
    return names.filter((n) => this.bets.mayJudge(project, authors, n));
  }

  // Whether `name` may take over a rework task pinned to `row.assignee`: only from somebody who built it. Who else has it was chosen.
  // An author that can't work (out of usage, not heard from, or unable to implement in this loop) would keep it waiting, so then it is enough
  // that somebody else may review it later. From one that is only busy, it isn't taken while no such reviewer is around, or the author would
  // end up accepting its own task; nor by the last agent that could check independently what came of the bet.
  // Fresh-process workers remember nothing between turns, so takeover happens immediately. Open sessions keep the rework for the author for
  // PREFERENCE_MS of awake time first, unless that one is gone or can't implement in this loop (any more).
  checkReworkTakeover(project, loop, row, name, participants, settings) {
    const key = taskKey(row);
    const author = row.assignee;
    const seat = participants.find((p) => same(p.agent, author));
    const builds = !participants.length || Boolean(seat?.roles.includes('implement'));
    const no = (reason) => ({ ok: false, reason });
    if (!this.builtBefore(row, author)) return no(`${key} is assigned to ${author}, ${builds ? "who didn't build it, so it stays there" : "who can't implement in this loop"}.`);
    const builders = this.reworkBuilders(row);
    const others = this.reworkReviewers(project, loop, [...builders, name], participants, settings);
    if (!others.length) {
      const why = 'nobody else would be left to review it';
      return no(builds ? `${key} is kept for ${author} because ${why}.` : `${key} waits: ${author}, who built it, can't implement in this loop, and if ${name} did, ${why}.`);
    }
    const yes = (why) => ({ ok: true, previousAuthor: author, builders, why });
    if (!builds) return yes(seat ? 'not an implementer in this loop' : 'no longer in this loop');
    const resting = this.rests.outOfUsage(loop);
    const out = resting.find((o) => same(o.agent, author));
    const gone = this.goneFor(project, loop, author);
    if (!out && !gone) {
      if (!this.agentBusy(project, loop, author)) return no(`${key} is kept for ${author} while it is free.`);
      if (!others.some((n) => !resting.some((o) => same(o.agent, n)) && this.silentFor(project, loop, n) < GONE_MS)) {
        return no(`${key} is kept for ${author} because whoever else could review it (${others.slice(0, 3).join(', ')}${others.length > 3 ? ', …' : ''}) can't work now or hasn't been heard from for ${GONE_MS / 60_000} minutes.`);
      }
      const bet = this.loopConfig(loop).mode === 'lead' && this.results.lastToCheck(row, name);
      if (bet) return no(`${key} is kept for ${author}, who is only busy: ${name} is the last agent here that could check what came of ${bet} without having built a part of it.`);
    }
    const freshAuthor = Array.isArray(this.looks.known(project.id, author));
    if (!gone && !freshAuthor) {
      const elapsed = this.awake.since(this.reworkSince(row));
      if (elapsed < PREFERENCE_MS) {
        const left = Math.max(1, Math.ceil((PREFERENCE_MS - elapsed) / 60_000));
        return no(`${key} is kept for ${author} for ${left} more minute${left === 1 ? '' : 's'} (up to ${PREFERENCE_MS / 60_000} minutes) because it runs in an open session and still has the context.`);
      }
    }
    const outWhy = {
      usage: 'out of usage',
      asking: 'stopped at a question',
      signed_out: 'signed out',
      offline: 'offline',
      missing: "can't be started",
      uncapped: 'missing a spending limit',
    };
    if (out) return yes(outWhy[out.why] ?? "can't work right now");
    if (gone) return yes(Number.isFinite(gone) ? `not heard from for ${idleFor(gone)}` : 'never heard from');
    return yes('busy with other work');
  }

  // Deterministic turn dispatcher for autonomous loops. Supports SSE-backed long-polling via wait_seconds.
  // In order: audit a proposed completion, review, rethink failing tasks, implement, plan, wait.
  async nextLoopTurn(projectKey, agent, options = {}, signal) {
    const name = requireAgent(agent);
    const waitSeconds = Math.min(LOOP_WAIT_MAX_S, Math.max(0, Number(options.wait_seconds) || 0));
    const deadline = Date.now() + waitSeconds * 1000;
    const wantLabels = csv(options.labels);
    const wantTypes = csv(options.types).map((t) => oneOf(t, TYPES, 'type'));

    while (true) {
      await this.results.lookForTags(projectKey);
      if (signal?.aborted) return { action: 'wait', reason: 'The request was cancelled.', retry_after_seconds: 2 };
      let autoPaused = false;
      const nextStep = () => {
        const project = this.projectRow(projectKey);
        const settings = readSettings(project);
        const row = this.loopRow(project.id);
        // Its last turn is over, also when it gets no other because the loop was paused or stopped meanwhile.
        if (row) {
          this.rests.stopClock(project.id, name, now());
          this.leadTeam.turnOver(project, name, now());
        }
        if (!row || row.status !== 'running') {
          return {
            _kind: 'stop',
            action: 'stop',
            loop_status: row?.status ?? 'idle',
            reason: row?.stop_reason || (row?.status === 'completed' ? 'Project loop completed.' : 'Project loop is not running.'),
            loop: this.formatLoop(project, row),
          };
        }
        const config = normLoopConfig({}, JSON.parse(row.config || '{}'));
        // A loop started before runs were recorded gets its record now.
        if (!row.run_id) this.runs.sync(project.id);
        this.reclaimExpiredClaims(project.id, config.claim_ttl_minutes);
        const fresh = this.loopRow(project.id);
        const ts = now();
        const pause = (reason) => {
          this.pauseLoop(project, reason);
          autoPaused = true;
          return { _kind: 'stop', action: 'stop', loop_status: 'paused', reason, loop: this.formatLoop(project, this.loopRow(project.id)) };
        };

        const participants = JSON.parse(fresh.participants || '[]');
        const mine = participants.find((p) => same(p.agent, name));
        if (participants.length && !mine) {
          return {
            _kind: 'stop',
            action: 'stop',
            loop_status: fresh.status,
            reason: `Agent "${name}" is not listed in this loop's participants (${participants.map((p) => p.agent).join(', ')}).`,
            loop: this.formatLoop(project, fresh),
          };
        }
        const roles = mine?.roles ?? USUAL_ROLES;
        const seen = { ...JSON.parse(fresh.seen), [name.toLowerCase()]: ts };
        this.q('UPDATE project_loops SET seen = ? WHERE project_id = ?').run(JSON.stringify(seen), project.id);

        // If this agent held the planning lock on its previous turn and is now asking for the next turn,
        // release the planning lock so work can proceed cleanly. The failing tasks it was given to rethink
        // go back to the implementers; ones left by a planner that never came back are open again.
        if (fresh.active_plan_agent && same(fresh.active_plan_agent, name)) {
          this.q('UPDATE project_loops SET active_plan_agent = NULL, active_plan_at = NULL, updated_at = ? WHERE project_id = ?').run(ts, project.id);
          fresh.active_plan_agent = null;
          fresh.active_plan_at = null;
          this.setEscalations(project.id, 'planning', 'cleared');
        } else if (!fresh.active_plan_agent) this.setEscalations(project.id, 'planning', 'open');

        const leading = config.mode === 'lead';
        if (leading) {
          this.updates.ran(project.id);
          this.leadTeam.tidy(project, ts);
        }
        this.rests.asks(project, fresh, name, ts);
        if (!leading && fresh.iteration >= config.max_iterations) {
          return pause(`Reached max_iterations (${config.max_iterations}). Review progress and resume or increase max_iterations.`);
        }
        const over = this.overBudget(project, fresh, config);
        if (over) return pause(over);
        if (leading) {
          this.rounds.settle(project, ts);
          this.rests.settle(project, fresh, ts);
          const spent = this.rests.forBudget(project, config, ts);
          if (spent) return { _kind: 'wait', projectKey: project.key, reason: this.rests.say(spent), rest: spent };
          // Whoever asks, so that a change of the team is looked at also when none that plans can work. Then all of the above is read again.
          if (this.staffing.settle(project, ts)) return { _kind: 'wait', projectKey: project.key, reason: 'The team has just changed. Ask again.' };
        }
        // Without a check that has to pass, making one comes before all other work.
        const first = leading ? this.firstCheck.settle(project) : null;
        if (first?.status === 'backlog') {
          return pause(`Nothing can be built: ${project.key} has no check that has to pass, and ${taskKey(first)}, which makes the first one, ${first.shelved ? 'failed too often' : 'is in the backlog'}. Add a required check in the project's settings (the command that runs its tests), or move ${taskKey(first)} to To Do. Then resume.`);
        }
        const mayDo = (r) => !first || r.id === first.id;

        const milestoneId = options.milestone ? this.milestoneRow(options.milestone, project.id).id : null;
        const epicId = options.epic ? this.epicRow(options.epic, project.id).id : null;
        const sprintId = options.sprint ? this.sprintRow(options.sprint, project.id).id : null;
        const matchesFilter = (tRow) => {
          const rowLabels = JSON.parse(tRow.labels);
          if (milestoneId !== null && tRow.milestone_id !== milestoneId) return false;
          if (epicId !== null && tRow.epic_id !== epicId) return false;
          if (sprintId !== null && tRow.sprint_id !== sprintId) return false;
          if (wantTypes.length && !wantTypes.includes(tRow.type)) return false;
          if (wantLabels.length && !wantLabels.some((l) => rowLabels.includes(l))) return false;
          return true;
        };

        const bump = () => {
          const nextIter = fresh.iteration + 1;
          this.q('UPDATE project_loops SET iteration = ?, updated_at = ? WHERE project_id = ?').run(nextIter, ts, project.id);
          return nextIter;
        };

        // A lead's own turns: what this agent still has to answer, then the brief, which every other step needs
        const asked = { name, roles, participants, limits: Looks.limitsOf(options.isolated), looks: config.look_turns, ttlMinutes: config.claim_ttl_minutes, planning: Boolean(fresh.active_plan_agent), ts };
        const leadStep = (turn) => turn && { _kind: 'lead', projectKey: project.key, turnId: turn.id, iteration: turn.again ? fresh.iteration : bump() };
        if (leading) {
          const step = leadStep(this.lead.next(project, asked)) ?? leadStep(this.lead.staffing(project, asked));
          if (step) return step;
        } else {
          this.looks.heard(project.id, name, asked.limits);
        }

        // 1. Verify pending completion proposal from another agent (once the runner has passed the base branch)
        const proposal = fresh.completion_proposal ? JSON.parse(fresh.completion_proposal) : null;
        const auditable = proposal && (!proposal.proof || proposal.proof.state === 'passed');
        if (auditable && roles.includes('review') && this.reviewers.may(project.id, proposal.proposed_by, name)) {
          const iteration = bump();
          this.q('UPDATE project_loops SET completion_proposal = ? WHERE project_id = ?').run(JSON.stringify({ ...proposal, audit: { agent: name, at: ts } }), project.id);
          return {
            _kind: 'verify_completion',
            projectKey: project.key,
            iteration,
            goal: fresh.goal,
            proposal,
          };
        }

        // 2. Peer review an unclaimed task submitted by another agent
        if (roles.includes('review') && settings.hands_off) {
          const reviewRows = this.q(
            `${TASK_SELECT} WHERE t.project_id = ? AND t.status = 'review' AND ${NOT_EPIC_SQL} ORDER BY ${BOARD_ORDER_SQL}`,
          ).all(project.id);
          const pick = reviewRows.find((r) => {
            if (r.needs_review || !matchesFilter(r) || !mayDo(r)) return false;
            if (!this.reviewers.may(project.id, this.latestSubmitter(r), name)) return false;
            if (r.review_assignee && !same(r.review_assignee, name)) return false;
            return this.jobs.reviewable(r, settings) && !this.leaveReview(r, name, project, participants, fresh, seen) && !this.leaveReworkReview(r, name, project, participants, fresh, seen);
          });
          if (pick) {
            this.claimReviewRow(pick, name, false, 'agent');
            const iteration = bump();
            return { _kind: 'review', projectKey: project.key, taskKey: taskKey(pick), iteration };
          }
        }

        // Then what a lead wants to build: another agent challenges it before anything is
        if (leading) {
          const step = leadStep(this.lead.judge(project, asked));
          if (step) return step;
        }

        const plan = (why, extra = {}, about = why) => {
          // Planning turns that leave the board as it was are a loop going nowhere, at full price.
          const at = this.lastProgress(project.id)?.id ?? 0;
          const state = JSON.parse(fresh.plan_state ?? 'null');
          const repeats = state?.at === at && state.why === about ? state.repeats + 1 : 1;
          if (repeats > MAX_IDLE_PLANS) {
            const stuck = extra.stuck?.length ? ` Stuck: ${extra.stuck.map((r) => `${r.key ?? ''} ${r.why}`.trim()).slice(0, 5).join('; ')}.` : '';
            const busy = leading ? this.lead.atWork(project.id) : '';
            // What that agent brings can change what there is to plan, so this isn't the end yet.
            if (busy) return { _kind: 'wait', projectKey: project.key, reason: `Planned ${MAX_IDLE_PLANS} times in a row without changing the board.${stuck}${busy}` };
            return pause(`Planned ${MAX_IDLE_PLANS} times in a row without changing the board, so more turns would only cost money.${stuck}`);
          }
          this.q('UPDATE project_loops SET active_plan_agent = ?, active_plan_at = ?, plan_state = ?, updated_at = ? WHERE project_id = ?').run(
            name,
            ts,
            JSON.stringify({ at, why: about, repeats }),
            ts,
            project.id,
          );
          return { _kind: 'plan', why, projectId: project.id, projectKey: project.key, iteration: bump(), goal: fresh.goal, config, ...extra };
        };
        const canPlan = roles.includes('plan') && !proposal && !fresh.active_plan_agent;

        // 3. Rethink tasks that keep failing, before anyone spends more on them
        if (canPlan) {
          const failing = this.q(`${TASK_SELECT} WHERE t.project_id = ? AND t.status = 'todo' AND t.escalation IS NOT NULL ORDER BY ${BOARD_ORDER_SQL}`)
            .all(project.id)
            .filter((r) => readEscalation(r).state === 'open');
          if (failing.length) {
            const step = plan('replan', { failing: failing.map(taskKey) });
            if (step._kind === 'plan') this.setEscalations(project.id, 'open', 'planning');
            return step;
          }
        }

        // 4. Implement: resumed answered task -> own rework -> next unblocked todo -> rework whose author is busy
        const heldRework = [];
        if (roles.includes('implement')) {
          const freshAnswered = (r) => r.answered_seq !== null && (r.own_seq === null || r.answered_seq > r.own_seq);
          const [answered] = this.heldRows(project.id, name)
            .filter((r) => r.waiting_question === null && freshAnswered(r) && matchesFilter(r))
            .sort((a, b) => a.answered_seq - b.answered_seq);
          if (answered) {
            this.log(project.id, answered.id, taskKey(answered), name, 'resumed', {});
            const iteration = bump();
            return { _kind: 'implement', projectKey: project.key, taskKey: taskKey(answered), resumed: true, isRework: answered.rework === 1, iteration };
          }
          const candidates = this.q(
            `${TASK_SELECT}
             WHERE t.project_id = ? AND t.status = 'todo' AND (t.assignee IS NULL OR t.assignee = ?)
               AND ${NOT_EPIC_SQL} AND NOT ${BLOCKED_SQL} AND (NOT ${WAITING_SQL} OR t.assignee = ?)
             ORDER BY ${BOARD_ORDER_SQL}`,
          )
            .all(project.id, name, name)
            .filter((r) => {
              if (['open', 'planning'].includes(readEscalation(r)?.state) || !mayDo(r)) return false;
              const back = this.handedBack(r, fresh.started_at);
              const spent = this.taskOverBudget(r, config) ?? (back >= MAX_HANDED_BACK ? `handed back ${back} times without being submitted` : null);
              if (spent) this.escalate(r, spent, this.latestSubmitter(r) ?? r.assignee);
              return !spent && matchesFilter(r) && !this.leaveTask(r, name, participants, seen);
            });
          const partners = participants.filter((p) => p.roles.includes('implement') && !same(p.agent, name)).map((p) => p.agent);
          // So that a bet can be checked by an agent that didn't build it, one that hasn't yet gets its tasks last.
          const first = leading ? candidates.filter((r) => !this.results.keepFree(r, name)) : candidates;
          const offered = first.length ? first : candidates;
          const pick = candidates.find((r) => r.rework && r.assignee === name) ?? (config.routing ? this.scores.pick(project.id, name, offered, partners) : offered[0]);
          if (pick) {
            this.claimRow(pick, name, false, 'agent');
            const iteration = bump();
            return { _kind: 'implement', projectKey: project.key, taskKey: taskKey(pick), resumed: false, isRework: pick.rework === 1, iteration };
          }
          const otherRework = this.q(
            `${TASK_SELECT}
             WHERE t.project_id = ? AND t.status = 'todo' AND t.rework = 1 AND t.assignee IS NOT NULL AND LOWER(t.assignee) <> LOWER(?)
               AND ${NOT_EPIC_SQL} AND NOT ${BLOCKED_SQL} AND NOT ${WAITING_SQL}
             ORDER BY ${BOARD_ORDER_SQL}`,
          )
            .all(project.id, name)
            .filter((r) => {
              if (['open', 'planning'].includes(readEscalation(r)?.state) || !mayDo(r) || !matchesFilter(r)) return false;
              if (this.taskOverBudget(r, config) || this.leaveTask(r, name, participants, seen)) return false;
              return true;
            });
          const takeable = [];
          for (const r of otherRework) {
            const check = this.checkReworkTakeover(project, fresh, r, name, participants, settings);
            if (check.ok) takeable.push({ row: r, ...check });
            else if (check.reason) heldRework.push(check.reason);
          }
          const firstTake = leading ? takeable.filter((x) => !this.results.keepFree(x.row, name)) : takeable;
          const takeover = (firstTake[0] ?? takeable[0]) ?? null;
          if (takeover) {
            const { row: target, previousAuthor, builders, why } = takeover;
            this.q('UPDATE tasks SET assignee = NULL, updated_at = ? WHERE id = ?').run(ts, target.id);
            this.log(project.id, target.id, taskKey(target), 'system', 'rework_unpinned', {
              previous_assignee: previousAuthor,
              taken_over_by: name,
              reason: why,
            });
            this.claimRow({ ...target, assignee: null }, name, false, 'agent');
            const iteration = bump();
            return { _kind: 'implement', projectKey: project.key, taskKey: taskKey(target), resumed: false, isRework: true, previousAuthor, builders, why, iteration };
          }
        }

        // 5. Plan / Triage: when To Do is empty (either backlog needs triage, or all active work is drained),
        // or when it isn't but nothing in it can start
        const summary = this.boardSummary(project.id);
        const needTriage = summary.todo === 0 && summary.backlog > summary.shelved && config.auto_triage_backlog;
        const allActiveDrained = summary.todo === 0 && summary.in_progress === 0 && summary.review === 0;
        if (canPlan && !leading && (needTriage || allActiveDrained)) return plan(needTriage ? 'triage' : 'next');
        const stuck = fresh.active_plan_agent ? null : this.stallReasons(project, participants, proposal);
        if (canPlan && stuck?.some((r) => r.fixable)) return plan('unblock', { stuck });
        if (leading) {
          const bet = canPlan ? this.bets.toPlan(project.id) : null;
          if (bet) {
            this.bets.planned(bet);
            return plan('bet', { bet: bet.id }, `bet ${bet.id}`);
          }
          // Not while somebody plans, who is about to bring work, nor before the first check is in.
          const mayGoOn = !fresh.active_plan_agent && !first;
          const wanting = mayGoOn && (allActiveDrained || this.bets.wantsMore(project.id, summary, participants));
          const step = leadStep(this.lead.decide(project, { ...asked, wanting, idle: allActiveDrained || Boolean(stuck) }));
          if (step) return step;
        }

        // 6. Wait: explain what we are waiting on. If nothing here can move, don't wait forever.
        let reason = 'Waiting for other agents to finish or produce new work.';
        if (stuck) {
          reason = `Nothing can move: ${stuck.slice(0, 5).map((r) => `${r.key ?? ''} ${r.why}`.trim()).join('; ')}.`;
          if (leading) reason += this.lead.atWork(project.id);
          const planners = stuck.some((r) => r.fixable) ? participants.filter((p) => p.roles.includes('plan')) : [];
          const since = Math.max(Date.parse(this.lastProgress(project.id)?.created_at ?? 0), Date.parse(fresh.resumed_at ?? 0), leading ? this.rests.couldGoOnSince(project, fresh, planners) : 0);
          // A lead has nobody who would notice a pause and end it. Where the way gets clear by itself, as when a person commits what a
          // merge is waiting for, it goes on from there.
          const waits = leading && stuck.some((r) => r.landing);
          if (!waits && config.stuck_minutes > 0 && this.awake.since(since) >= config.stuck_minutes * 60_000) {
            return pause(`Stuck for ${config.stuck_minutes} minutes. ${reason}`);
          }
        } else if (proposal) {
          reason = auditable ? `Waiting for another agent to verify ${proposal.proposed_by}'s completion proposal.` : 'Waiting for the runner to check the base branch before the completion is audited.';
        } else if (fresh.active_plan_agent) {
          reason = `Waiting for ${fresh.active_plan_agent} to finish planning/triaging.`;
        } else if (summary.review > 0) {
          const checking = this.jobs.pending(project.id);
          reason = checking ? `Waiting for the runner to check ${checking} submission(s) or merge(s).` : `Waiting for another agent to review ${summary.review} task(s) in Review.`;
          for (const r of this.q(`${TASK_SELECT} WHERE t.project_id = ? AND t.status = 'review' AND t.needs_review = 0 AND ${NOT_EPIC_SQL}`).all(project.id)) {
            const why = this.jobs.mergeOf(r) ? null : this.reviewers.lacking(project.id, this.latestSubmitter(r), settings.reviewer_rule);
            if (why) reason += ` ${taskKey(r)} ${why}.`;
          }
          if (heldRework.length) reason += ` ${heldRework.join(' ')}`;
        } else if (summary.in_progress > 0) {
          reason = `Waiting for ${summary.in_progress} in-progress task(s) to be submitted.${heldRework.length ? ` ${heldRework.join(' ')}` : ''}`;
        } else if (heldRework.length) {
          reason = heldRework.join(' ');
        } else if (summary.blocked_todo > 0) {
          reason = `${summary.blocked_todo} task(s) in To Do are blocked by dependencies or prerequisites.`;
        } else if (leading && allActiveDrained) {
          reason = `${this.lead.waiting(project.id)}${this.rounds.say(project.id)}`;
        }
        const rest = leading && allActiveDrained ? this.rests.current(project.id) : null;
        return { _kind: 'wait', projectKey: project.key, reason: `${reason}${this.rests.sayOut(this.loopRow(project.id))}`, rest };
      };
      const step = this.tx(() => {
        const turn = nextStep();
        // A lead's budget in minutes counts from here until the same agent asks again.
        const project = this.projectRow(projectKey);
        if (!['stop', 'wait'].includes(turn._kind) && this.loopConfig(this.loopRow(project.id)).mode === 'lead') this.rests.startClock(project, name, turn._kind, now());
        return turn;
      });

      if (step._kind === 'stop') {
        if (autoPaused) this.emit('loop.updated', step.loop.project, null, { loop_status: 'paused', actor: 'system' });
        const { _kind, ...res } = step;
        return res;
      }

      if (step._kind === 'review') {
        this.emit('task.review_claimed', step.projectKey, step.taskKey, { actor: name });
        this.emit('loop.turn', step.projectKey, step.taskKey, { action: 'review', actor: name });
        const task = await this.reviewBriefing(step.taskKey);
        return { action: 'review', iteration: step.iteration, task, instructions: `${reviewInstructions(task)} Then call loop_next_turn again.` };
      }

      if (step._kind === 'implement') {
        this.emit(step.resumed ? 'task.updated' : 'task.claimed', step.projectKey, step.taskKey, { actor: name });
        this.emit('loop.turn', step.projectKey, step.taskKey, { action: 'implement', actor: name });
        const task = await this.briefing(step.taskKey, name);
        const from = step.previousAuthor ? reworkFrom(task, step) : null;
        const settings = readSettings(this.projectRow(step.projectKey));
        const runnerChecks = task.runner_checks ? runnerChecksFor(settings) : null;
        const optionalChecks = runnerChecks ? agentChecksFor(settings) : [];
        return {
          action: 'implement',
          iteration: step.iteration,
          resumed: step.resumed,
          is_rework: step.isRework,
          ...(from && { rework_from: from }),
          task,
          instructions:
            (task.accepted_work
              ? `Resolve the merge conflict on ${task.key}. ${task.accepted_work.note} `
              : `${step.isRework ? `Address review feedback (latest comment) on ${task.key}` : `Implement ${task.key}`}. `) +
            (from ? `${takeoverNote(from)} ` : '') +
            'Read the briefing, context files, upstream handoffs, and decisions. ' +
            (task.context_drift ? 'Its context has drifted: do what context_drift says first. ' : '') +
            (task.workspace ? `${task.workspace.rule} ` : '') +
            (task.lessons ? 'Follow the lessons: they come from earlier reviews in this project. ' : '') +
            (runnerChecks
              ? `Tick each criterion with check_criteria (with evidence), run only the tests that cover your change${optionalChecksClause(optionalChecks)}, commit your changes, and call submit_for_review. Pass the commit: ${runnerChecksText(runnerChecks)}${quickChecksText(runnerChecks, task.quick_checks)} `
              : 'Tick each criterion with check_criteria (with evidence), run the briefing checks, commit your changes, and call submit_for_review. ' +
                (settings.verification ? 'Pass the commit: a runner checks exactly that commit in a clean checkout, and sends it straight back if a check fails. ' : '')) +
            'Then call loop_next_turn again.',
        };
      }

      if (step._kind === 'lead') {
        const turn = this.lead.turn(step.turnId, step.iteration);
        this.emit('loop.turn', step.projectKey, null, { action: turn.action, actor: name });
        return turn;
      }

      if (step._kind === 'plan') {
        this.emit('loop.turn', step.projectKey, null, { action: 'plan', actor: name });
        return this.planTurn(step);
      }

      if (step._kind === 'verify_completion') {
        this.emit('loop.turn', step.projectKey, null, { action: 'verify_completion', actor: name });
        const projectObj = this.getProject(step.projectKey);
        const shelved = this.shelvedTasks(step.projectKey);
        return {
          action: 'verify_completion',
          iteration: step.iteration,
          goal: step.goal,
          agent_brief: projectObj.agent_brief,
          repo_path: projectObj.repo_path,
          checks: projectObj.checks,
          proposal: step.proposal,
          done_tasks: this.doneTasks(step.projectKey),
          ...(shelved.length && { shelved_tasks: shelved }),
          instructions:
            `${step.proposal.proposed_by} proposed completing ${step.projectKey}. Independently verify that the project goal is fully satisfied${
              step.proposal.proof ? `. The runner has already passed the checks on ${step.proposal.proof.commit?.slice(0, 10) ?? 'the base branch'}, so look for what's missing from the goal, not for failing tests` : ' and all checks/tests pass'
            }. ` +
            mergedWork(projectObj) +
            (shelved.length ? 'shelved_tasks were given up on: reject if the goal needs any of them, and say what to try instead. ' : '') +
            'If anything is missing or broken, create follow-up task(s) in "todo" and call loop_complete (mode: "verify", verdict: "reject", feedback: "..."). ' +
            'If everything is genuinely complete, call loop_complete (mode: "verify", verdict: "accept", feedback: "..."). ' +
            'Then call loop_next_turn again.',
        };
      }

      // _kind === 'wait'
      const remainingMs = deadline - Date.now();
      if (remainingMs > 0) {
        await this.waitForChange(step.projectKey, Math.min(remainingMs, LOOP_RECHECK_MS), signal);
        continue;
      }
      return {
        action: 'wait',
        reason: step.reason,
        // Nothing changes before a rest is over, unless somebody wakes it: a worker goes on listening, and an open session needn't ask.
        retry_after_seconds: step.rest ? Math.max(2, Math.min(3600, Math.ceil((Date.parse(step.rest.until) - Date.now()) / 1000))) : 2,
        ...(step.rest && { rest: this.rests.format(step.rest) }),
        loop: this.getLoop(step.projectKey),
      };
    }
  }

  // Moves every escalated task in one state to another. In a tx.
  setEscalations(projectId, from, to) {
    for (const row of this.q('SELECT id, escalation FROM tasks WHERE project_id = ? AND escalation IS NOT NULL').all(projectId)) {
      const escalation = JSON.parse(row.escalation);
      if (escalation.state === from) this.q('UPDATE tasks SET escalation = ? WHERE id = ?').run(JSON.stringify({ ...escalation, state: to }), row.id);
    }
  }

  doneTasks(projectKey) {
    return this.listTasks({ project: projectKey, status: 'done' }).map((t) => ({ key: t.key, title: t.title, type: t.type }));
  }

  shelvedTasks(projectKey) {
    return this.listTasks({ project: projectKey, status: 'backlog' })
      .filter((t) => t.shelved)
      .map((t) => ({ key: t.key, title: t.title, reason: t.escalation?.reason, failed_by: t.escalation?.failed_by }));
  }

  // The planning turn: what's on the board, why planning is needed now, and what to do about it.
  planTurn(step) {
    const { config } = step;
    if (step.why === 'bet') {
      const { agent_brief, repo_path } = this.getProject(step.projectKey);
      const { instructions, ...material } = this.bets.planTurn(step.bet);
      return { action: 'plan', why: 'bet', iteration: step.iteration, agent_brief, repo_path, ...material, brief: this.lead.briefFor(step.projectId), instructions: `${instructions}Then call loop_next_turn again.` };
    }
    const backlogTasks = this.listTasks({ project: step.projectKey, status: 'backlog' })
      .filter((t) => !t.shelved)
      .map((t) => ({
        key: t.key,
        title: t.title,
        priority: t.priority,
        type: t.type,
        labels: t.labels,
        missing_fields: t.missing_fields,
        description: t.description.slice(0, 600),
      }));
    const projectObj = this.getProject(step.projectKey);
    const shelved = this.shelvedTasks(step.projectKey);
    const failing = (step.failing ?? []).map((key) => {
      const row = this.taskRow(key);
      const { reason, plans, failed_by: failedBy } = readEscalation(row);
      const feedback = this.commentsFor(row).filter((c) => /^\*\*(Changes requested|Sent back by the runner|Closed on )/.test(c.body)).slice(-3);
      return { key, title: row.title, ...(row.epic_key && { epic: row.epic_key }), reason, plan: plans, last_plan: plans >= MAX_REPLANS, failed_by: failedBy, feedback: feedback.map((c) => ({ by: c.author, ...(c.outside && { outside: c.outside }), body: c.body.slice(0, 1500) })) };
    });
    const focus = {
      replan: `These tasks keep failing (failing_tasks). For each, work out why from its feedback and get_task, then change the plan: rewrite it with update_task (clearer description, criteria, context), or split it with create_tasks and depends_on (in the same epic, if it has one). Repeating it unchanged will fail again. When you ask for your next turn they go back to the implementers, ones that haven't failed them first; a last_plan task that fails again is shelved. `,
      unblock: `To Do has tasks but none can start (stuck). Clear what's in the way: move the blocking backlog tasks to "todo" (refine them first), do setup steps and tick them with check_prerequisites, fix wrong depends_on, or unassign tasks nobody here can take. `,
    }[step.why];
    return {
      action: 'plan',
      why: step.why,
      iteration: step.iteration,
      goal: step.goal,
      agent_brief: projectObj.agent_brief,
      repo_path: projectObj.repo_path,
      allow_task_generation: config.allow_task_generation,
      auto_triage_backlog: config.auto_triage_backlog,
      ...(failing.length && { failing_tasks: failing }),
      ...(step.stuck && { stuck: step.stuck.map(({ key, why }) => ({ key, why })) }),
      backlog_tasks: backlogTasks,
      done_tasks: this.doneTasks(step.projectKey),
      ...(shelved.length && { shelved_tasks: shelved }),
      epics: this.listEpics(step.projectKey).map((e) => ({ key: e.key, title: e.title, progress: e.progress })),
      sprints: this.listSprints(step.projectKey).map((s) => ({ id: s.id, name: s.name, status: s.status, progress: s.percent })),
      decisions: this.listDecisions(step.projectKey).slice(0, 15),
      instructions: focus
        ? `${focus}Then call loop_next_turn again.`
        : (backlogTasks.length && config.auto_triage_backlog
            ? `Triage the ${backlogTasks.length} backlog task(s): refine criteria/context and move valid ones to "todo" (or delete/close duplicates). `
            : '') +
          mergedWork(projectObj) +
          (config.allow_task_generation
            ? 'Compare the codebase and completed tasks against the project goal. If work remains, create focused tasks in status "todo" (with acceptance criteria, context, priority, and depends_on) via create_tasks. For a bug in finished work, set caused_by to the task it came from. '
            : '') +
          (shelved.length ? 'shelved_tasks were given up on after repeated failures: if the goal needs one, plan a different way to get there. ' : '') +
          'If NO work remains and every aspect of the goal is built and verified, call loop_complete (mode: "propose", summary: "...", verified_checks: [...]). ' +
          'Then call loop_next_turn again.',
    };
  }

  // ---------------------------------------------------------------- private

  nextPosition(projectId, status) {
    return this.q('SELECT COALESCE(MAX(position), -1) + 1 AS pos FROM tasks WHERE project_id = ? AND status = ?').get(
      projectId,
      status,
    ).pos;
  }

  // Renumbers the column so the task sits at `index` (end of column when omitted).
  columnRows(projectId, status, excludeId) {
    return this.q(
      `SELECT t.id, t.priority FROM tasks t
       WHERE t.project_id = ? AND t.status = ? AND t.id <> ? AND ${NOT_EPIC_SQL} ORDER BY ${BOARD_ORDER_SQL}`,
    ).all(projectId, status, excludeId);
  }

  placeInColumn(projectId, status, taskId, index) {
    const ids = this.columnRows(projectId, status, taskId).map((r) => r.id);
    const at = index === undefined || index === null ? ids.length : clampInt(index, 0, ids.length, ids.length);
    ids.splice(at, 0, taskId);
    const update = this.q('UPDATE tasks SET position = ? WHERE id = ?');
    ids.forEach((id, pos) => update.run(pos, id));
  }

  // Links stay within a team, or the people of one would see the other's tasks in them.
  assertSameTeam(projectId, other) {
    if (other.project_id === projectId || this.access.teamOf(projectId).team_id === this.access.teamOf(other.project_id).team_id) return;
    throw new ApiError(400, `${taskKey(other)} belongs to another team. Tasks can only be linked within one team`);
  }

  setDependencies(taskId, refs) {
    const { project_id: projectId } = this.q('SELECT project_id FROM tasks WHERE id = ?').get(taskId);
    const ids = [...new Set(refs.map((r) => {
      const other = this.taskRow(r);
      this.assertSameTeam(projectId, other);
      return other.id;
    }))];
    for (const depId of ids) {
      if (depId === taskId) throw new ApiError(400, 'A task cannot depend on itself');
      if (this.dependsOn(depId, taskId)) throw new ApiError(400, 'That dependency would create a cycle');
    }
    this.q('DELETE FROM task_dependencies WHERE task_id = ?').run(taskId);
    const insert = this.q('INSERT INTO task_dependencies (task_id, depends_on_id) VALUES (?, ?)');
    for (const depId of ids) insert.run(taskId, depId);
  }

  // True when `fromId` depends on `targetId`, directly or transitively.
  dependsOn(fromId, targetId) {
    const seen = new Set();
    const stack = [fromId];
    while (stack.length) {
      const id = stack.pop();
      if (id === targetId) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      for (const r of this.q('SELECT depends_on_id FROM task_dependencies WHERE task_id = ?').all(id)) {
        stack.push(r.depends_on_id);
      }
    }
    return false;
  }

  resolveParent(taskId, ref) {
    if (ref === null || ref === '') return null;
    const parent = this.taskRow(ref);
    this.assertSameTeam(this.q('SELECT project_id FROM tasks WHERE id = ?').get(taskId).project_id, parent);
    for (let id = parent.id; id !== null; ) {
      if (id === taskId) throw new ApiError(400, 'A task cannot be its own ancestor');
      id = this.q('SELECT parent_id FROM tasks WHERE id = ?').get(id)?.parent_id ?? null;
    }
    return parent;
  }
}
