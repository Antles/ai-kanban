// What is on a board, read from its database, so that two versions of AI Kanban can be compared (update-board.js). It runs next to the
// database, inside the container of whichever version that is, so it is one file, needs nothing but Node, and takes columns as it finds them.
//
//   FACTS='{"db": "/data/kanban.db"}' node --input-type=module - < scripts/board-facts.js
//
// FACTS: {db, check?: also look whether the file is sound, since?: also say what was done after this activity id}. It changes nothing.
import { DatabaseSync } from 'node:sqlite';

const { db: file, check = false, since = null } = JSON.parse(process.env.FACTS);
const db = new DatabaseSync(file, { readOnly: true });
db.exec('PRAGMA busy_timeout = 10000');
const all = (sql, ...values) => db.prepare(sql).all(...values);
const columns = (table) => new Set(all(`PRAGMA table_info("${table}")`).map((c) => c.name));
const has = (table, column) => columns(table).has(column);
const json = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
};

const facts = {
  version: db.prepare('PRAGMA user_version').get().user_version,
  last: db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM activity').get().id,
  // {APP: {todo: 3, done: 12, comments: 40}}
  projects: {},
  loops: [],
  claims: [],
  // [{key, by, at}]: projects that somebody deleted, the last few.
  deleted: [],
};
for (const { key } of all('SELECT key FROM projects ORDER BY key')) facts.projects[key] = {};
for (const { key, status, n } of all('SELECT p.key, t.status, COUNT(*) AS n FROM tasks t JOIN projects p ON p.id = t.project_id GROUP BY 1, 2 ORDER BY 1, 2')) facts.projects[key][status] = n;
for (const table of ['comments', 'attachments']) {
  if (!has(table, 'task_id')) continue;
  for (const { key, n } of all(`SELECT p.key, COUNT(*) AS n FROM ${table} c JOIN tasks t ON t.id = c.task_id JOIN projects p ON p.id = t.project_id GROUP BY 1`)) facts.projects[key][table] = n;
}

if (has('board_settings', 'value')) facts.deleted = json(all("SELECT value FROM board_settings WHERE key = 'deleted_projects'")[0]?.value ?? '[]');

if (has('project_loops', 'status')) {
  facts.loops = all('SELECT p.key AS project, l.* FROM project_loops l JOIN projects p ON p.id = l.project_id ORDER BY 1').map((l) => ({
    project: l.project,
    status: l.status,
    mode: json(l.config).mode ?? 'goal',
    goal: l.goal,
    agents: json(l.participants).map?.((p) => p.agent ?? p) ?? [],
    iteration: l.iteration,
    stop_reason: l.stop_reason ?? null,
  }));
}

// Who works on what, or reviews it, when that was last heard of (quiet_since), and how long a heartbeat asked to keep it.
const [reviewer, claimed] = has('tasks', 'review_assignee') ? ['t.review_assignee', 't.review_claimed_at'] : ['NULL', 'NULL'];
const heard = (what) => (has('heard', what) ? `(SELECT ${what} FROM heard h WHERE h.task_id = t.id)` : 'NULL');
facts.claims = all(
  `SELECT p.key || '-' || t.number AS task, t.status, t.assignee, ${reviewer} AS reviewer, ${heard('hold_ms')} AS hold_ms, ${heard('at')} AS heard_at, t.updated_at, ${claimed} AS claimed_at,
     (SELECT MAX(created_at) FROM activity a WHERE a.task_id = t.id) AS active_at
   FROM tasks t JOIN projects p ON p.id = t.project_id WHERE (t.status = 'in_progress' AND t.assignee IS NOT NULL) OR ${reviewer} IS NOT NULL ORDER BY t.id`,
).map(({ heard_at: at, updated_at: updated, claimed_at: since, active_at: active, ...claim }) => ({
  ...claim,
  quiet_since: Math.max(at ?? 0, ...[updated, since, active].filter(Boolean).map((t) => Date.parse(t))),
}));

if (check) {
  const sound = all('PRAGMA integrity_check(5)').map((r) => r.integrity_check);
  facts.damage = sound.join() === 'ok' ? [] : sound;
  // Rows that point to one that isn't there.
  facts.loose = all('PRAGMA foreign_key_check').length;
}

if (since !== null) {
  facts.done = all(
    'SELECT a.id, a.created_at AS at, a.actor, a.action, p.key AS project, a.task_key AS task, a.detail FROM activity a JOIN projects p ON p.id = a.project_id WHERE a.id > ? ORDER BY a.id',
    since.activity,
  ).map((a) => ({ ...a, detail: json(a.detail) }));
  facts.comments = all(
    "SELECT p.key || '-' || t.number AS task, c.author, c.body, c.created_at AS at FROM comments c JOIN tasks t ON t.id = c.task_id JOIN projects p ON p.id = t.project_id WHERE c.created_at >= ? ORDER BY c.id",
    since.at,
  );
  // What was written on the tasks that somebody worked on: new ones, and handoffs.
  const touched = [...new Set(facts.done.map((a) => a.task).filter(Boolean))];
  const one = db.prepare(
    `SELECT t.title, t.description, t.status, t.assignee, t.created_at, ${has('tasks', 'handoff') ? 't.handoff' : 'NULL AS handoff'} FROM tasks t JOIN projects p ON p.id = t.project_id WHERE p.key || '-' || t.number = ?`,
  );
  facts.tasks = touched.flatMap((task) => {
    const row = one.get(task);
    if (!row) return [];
    const { summary, commit_sha: commit, submitted_at: handedIn } = json(row.handoff ?? '{}');
    return [{ task, title: row.title, status: row.status, assignee: row.assignee, ...(row.created_at >= since.at && { made: row.description }), ...(handedIn >= since.at && { handoff: summary, commit }) }];
  });
}
db.close();
console.log(JSON.stringify(facts));
