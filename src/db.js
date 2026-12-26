import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

// Each entry upgrades the schema by one version (tracked in PRAGMA user_version).
// Append new migrations; never edit ones that have shipped. They run in one transaction, so none may hold a BEGIN or COMMIT.
export const MIGRATIONS = [
  `
  CREATE TABLE projects (
    id          INTEGER PRIMARY KEY,
    key         TEXT NOT NULL UNIQUE,
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    next_number INTEGER NOT NULL DEFAULT 1,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
  );

  CREATE TABLE tasks (
    id           INTEGER PRIMARY KEY,
    project_id   INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    number       INTEGER NOT NULL,
    title        TEXT NOT NULL,
    description  TEXT NOT NULL DEFAULT '',
    status       TEXT NOT NULL DEFAULT 'backlog',
    priority     TEXT NOT NULL DEFAULT 'medium',
    type         TEXT NOT NULL DEFAULT 'task',
    assignee     TEXT,
    labels       TEXT NOT NULL DEFAULT '[]',
    parent_id    INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
    position     INTEGER NOT NULL DEFAULT 0,
    created_by   TEXT,
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL,
    started_at   TEXT,
    completed_at TEXT,
    UNIQUE (project_id, number)
  );
  CREATE INDEX tasks_board ON tasks (project_id, status, position);
  CREATE INDEX tasks_assignee ON tasks (assignee);
  CREATE INDEX tasks_parent ON tasks (parent_id);

  CREATE TABLE task_dependencies (
    task_id       INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    depends_on_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    PRIMARY KEY (task_id, depends_on_id)
  );
  CREATE INDEX task_dependencies_rev ON task_dependencies (depends_on_id);

  CREATE TABLE comments (
    id         INTEGER PRIMARY KEY,
    task_id    INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    author     TEXT NOT NULL,
    body       TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX comments_task ON comments (task_id);

  CREATE TABLE activity (
    id         INTEGER PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    task_id    INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
    task_key   TEXT,
    actor      TEXT NOT NULL,
    action     TEXT NOT NULL,
    detail     TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  );
  CREATE INDEX activity_project ON activity (project_id, id);
  CREATE INDEX activity_task ON activity (task_id, id);
  `,
  `
  CREATE TABLE milestones (
    id          INTEGER PRIMARY KEY,
    project_id  INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    due_date    TEXT,
    status      TEXT NOT NULL DEFAULT 'open',
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
  );
  CREATE UNIQUE INDEX milestones_name ON milestones (project_id, name COLLATE NOCASE);

  ALTER TABLE tasks ADD COLUMN milestone_id INTEGER REFERENCES milestones(id) ON DELETE SET NULL;
  CREATE INDEX tasks_milestone ON tasks (milestone_id);
  `,
  `
  CREATE TABLE sprints (
    id           INTEGER PRIMARY KEY,
    project_id   INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name         TEXT NOT NULL,
    goal         TEXT NOT NULL DEFAULT '',
    start_date   TEXT,
    end_date     TEXT,
    status       TEXT NOT NULL DEFAULT 'planned',
    position     INTEGER NOT NULL DEFAULT 0,
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL,
    completed_at TEXT
  );
  CREATE UNIQUE INDEX sprints_name ON sprints (project_id, name COLLATE NOCASE);

  ALTER TABLE tasks ADD COLUMN epic_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL;
  ALTER TABLE tasks ADD COLUMN sprint_id INTEGER REFERENCES sprints(id) ON DELETE SET NULL;
  ALTER TABLE tasks ADD COLUMN estimate INTEGER;
  CREATE INDEX tasks_epic ON tasks (epic_id);
  CREATE INDEX tasks_sprint ON tasks (sprint_id);
  `,
  `
  ALTER TABLE projects ADD COLUMN agent_brief TEXT NOT NULL DEFAULT '';

  ALTER TABLE tasks ADD COLUMN criteria TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE tasks ADD COLUMN context TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE tasks ADD COLUMN handoff TEXT;
  ALTER TABLE tasks ADD COLUMN rework INTEGER NOT NULL DEFAULT 0;

  CREATE TABLE attachments (
    id         INTEGER PRIMARY KEY,
    task_id    INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    filename   TEXT NOT NULL,
    mime       TEXT NOT NULL,
    size       INTEGER NOT NULL,
    data       BLOB NOT NULL,
    created_by TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX attachments_task ON attachments (task_id);
  `,
  `
  CREATE TABLE decisions (
    id             INTEGER PRIMARY KEY,
    project_id     INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    number         INTEGER NOT NULL,
    title          TEXT NOT NULL,
    decision       TEXT NOT NULL,
    rationale      TEXT NOT NULL DEFAULT '',
    tags           TEXT NOT NULL DEFAULT '[]',
    source_task_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
    created_by     TEXT NOT NULL,
    created_at     TEXT NOT NULL,
    UNIQUE (project_id, number)
  );

  CREATE TABLE questions (
    id             INTEGER PRIMARY KEY,
    task_id        INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    question       TEXT NOT NULL,
    options        TEXT NOT NULL DEFAULT '[]',
    recommendation TEXT,
    blocking       INTEGER NOT NULL DEFAULT 1,
    asked_by       TEXT NOT NULL,
    asked_at       TEXT NOT NULL,
    answer         TEXT,
    answered_by    TEXT,
    answered_at    TEXT,
    decision_id    INTEGER REFERENCES decisions(id) ON DELETE SET NULL
  );
  CREATE INDEX questions_task ON questions (task_id);
  `,
  `
  ALTER TABLE tasks ADD COLUMN prerequisites TEXT NOT NULL DEFAULT '[]';
  `,
  `
  ALTER TABLE projects ADD COLUMN settings TEXT NOT NULL DEFAULT '{}';
  `,
  `
  ALTER TABLE tasks ADD COLUMN scope TEXT NOT NULL DEFAULT '[]';
  `,
  `
  ALTER TABLE tasks ADD COLUMN context_baseline TEXT NOT NULL DEFAULT '{}';
  `,
  `
  ALTER TABLE tasks ADD COLUMN external_id TEXT;
  CREATE UNIQUE INDEX tasks_external_id ON tasks (project_id, external_id) WHERE external_id IS NOT NULL;
  `,
  `
  ALTER TABLE tasks ADD COLUMN checkpoint TEXT;
  `,
  `
  ALTER TABLE tasks ADD COLUMN no_review INTEGER NOT NULL DEFAULT 0;
  `,
  // Agents now close their own tasks unless the Director asks to review one, so the flag flips.
  `
  ALTER TABLE tasks RENAME COLUMN no_review TO needs_review;
  UPDATE tasks SET needs_review = 0;
  `,
  // Atomic review claiming and autonomous project loops.
  `
  ALTER TABLE tasks ADD COLUMN review_assignee TEXT;
  ALTER TABLE tasks ADD COLUMN review_claimed_at TEXT;

  CREATE TABLE project_loops (
    project_id          INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    status              TEXT NOT NULL DEFAULT 'idle',
    goal                TEXT NOT NULL DEFAULT '',
    participants        TEXT NOT NULL DEFAULT '[]',
    config              TEXT NOT NULL DEFAULT '{}',
    iteration           INTEGER NOT NULL DEFAULT 0,
    active_plan_agent   TEXT,
    active_plan_at      TEXT,
    completion_proposal TEXT,
    stop_reason         TEXT,
    started_at          TEXT,
    updated_at          TEXT NOT NULL,
    completed_at        TEXT
  );
  `,
  // Unattended loops: work the host runner verifies and merges, spend, lessons, and a record of each run.
  `
  ALTER TABLE tasks ADD COLUMN escalation TEXT;
  ALTER TABLE tasks ADD COLUMN shelved INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE tasks ADD COLUMN caused_by_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL;

  ALTER TABLE project_loops ADD COLUMN active_ms INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE project_loops ADD COLUMN resumed_at TEXT;
  ALTER TABLE project_loops ADD COLUMN plan_state TEXT;
  ALTER TABLE project_loops ADD COLUMN seen TEXT NOT NULL DEFAULT '{}';
  ALTER TABLE project_loops ADD COLUMN run_id INTEGER;
  UPDATE project_loops SET resumed_at = updated_at WHERE status = 'running';

  CREATE TABLE loop_runs (
    id                INTEGER PRIMARY KEY,
    project_id        INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    goal              TEXT NOT NULL DEFAULT '',
    participants      TEXT NOT NULL DEFAULT '[]',
    status            TEXT NOT NULL DEFAULT 'running',
    stop_reason       TEXT,
    iteration         INTEGER NOT NULL DEFAULT 0,
    active_ms         INTEGER NOT NULL DEFAULT 0,
    first_activity_id INTEGER NOT NULL DEFAULT 0,
    last_activity_id  INTEGER,
    started_at        TEXT NOT NULL,
    ended_at          TEXT
  );
  CREATE INDEX loop_runs_project ON loop_runs (project_id, id);

  CREATE TABLE runner_jobs (
    id           INTEGER PRIMARY KEY,
    project_id   INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    task_id      INTEGER REFERENCES tasks(id) ON DELETE CASCADE,
    kind         TEXT NOT NULL,
    status       TEXT NOT NULL DEFAULT 'queued',
    commit_sha   TEXT,
    checks       TEXT NOT NULL DEFAULT '[]',
    result       TEXT,
    signature    TEXT,
    attempts     INTEGER NOT NULL DEFAULT 0,
    waits_for_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
    requested_by TEXT,
    runner       TEXT,
    not_before   TEXT,
    created_at   TEXT NOT NULL,
    heartbeat_at TEXT,
    finished_at  TEXT
  );
  CREATE INDEX runner_jobs_queue ON runner_jobs (status, id);
  CREATE INDEX runner_jobs_task ON runner_jobs (task_id, id);

  CREATE TABLE runners (
    name         TEXT PRIMARY KEY,
    projects     TEXT NOT NULL DEFAULT '[]',
    signed       INTEGER NOT NULL DEFAULT 0,
    last_seen_at TEXT NOT NULL
  );

  CREATE TABLE usage_reports (
    id            INTEGER PRIMARY KEY,
    project_id    INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    task_id       INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
    agent         TEXT NOT NULL,
    provider      TEXT,
    model         TEXT,
    action        TEXT,
    input_tokens  INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cached_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd      REAL NOT NULL DEFAULT 0,
    duration_ms   INTEGER NOT NULL DEFAULT 0,
    created_at    TEXT NOT NULL
  );
  CREATE INDEX usage_reports_project ON usage_reports (project_id, created_at);
  CREATE INDEX usage_reports_task ON usage_reports (task_id);

  CREATE TABLE lessons (
    id             INTEGER PRIMARY KEY,
    project_id     INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    number         INTEGER NOT NULL,
    text           TEXT NOT NULL,
    match          TEXT NOT NULL DEFAULT '{}',
    status         TEXT NOT NULL DEFAULT 'candidate',
    sightings      INTEGER NOT NULL DEFAULT 1,
    shown          INTEGER NOT NULL DEFAULT 0,
    recurred       INTEGER NOT NULL DEFAULT 0,
    source_task_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
    created_by     TEXT NOT NULL,
    retired_reason TEXT,
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL,
    UNIQUE (project_id, number)
  );

  -- One row per task a lesson was seen on (review feedback) or shown to (a briefing).
  CREATE TABLE lesson_tasks (
    lesson_id INTEGER NOT NULL REFERENCES lessons(id) ON DELETE CASCADE,
    task_id   INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    kind      TEXT NOT NULL,
    PRIMARY KEY (lesson_id, task_id, kind)
  );
  `,
  // Teams and people (docs/design/teams.md, section 2). The board so far becomes one team that owns every project.
  `
  CREATE TABLE board_settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  INSERT INTO board_settings (key, value) VALUES ('mode', 'personal'), ('board_id', lower(hex(randomblob(8))));

  CREATE TABLE teams (
    id         INTEGER PRIMARY KEY,
    name       TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX teams_name ON teams (name COLLATE NOCASE);
  INSERT INTO teams (name, created_at, updated_at)
    VALUES ('My team', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

  CREATE TABLE users (
    id            INTEGER PRIMARY KEY,
    username      TEXT NOT NULL,
    display_name  TEXT NOT NULL,
    password_hash TEXT,
    disabled_at   TEXT,
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL
  );
  CREATE UNIQUE INDEX users_username ON users (username COLLATE NOCASE);

  CREATE TABLE memberships (
    team_id    INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role       TEXT NOT NULL CHECK (role IN ('viewer', 'member', 'admin')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (team_id, user_id)
  );
  CREATE INDEX memberships_user ON memberships (user_id);

  -- SQLite can't add a NOT NULL reference to a table with rows, so triggers refuse a project without a team.
  ALTER TABLE projects ADD COLUMN team_id INTEGER REFERENCES teams(id);
  UPDATE projects SET team_id = (SELECT MIN(id) FROM teams);
  CREATE INDEX projects_team ON projects (team_id);
  CREATE TRIGGER projects_team_on_insert BEFORE INSERT ON projects WHEN NEW.team_id IS NULL
    BEGIN SELECT RAISE(ABORT, 'a project needs a team'); END;
  CREATE TRIGGER projects_team_on_update BEFORE UPDATE OF team_id ON projects WHEN NEW.team_id IS NULL
    BEGIN SELECT RAISE(ABORT, 'a project needs a team'); END;
  `,
  // Signing in (docs/design/teams.md, section 5). Secrets are stored only as hashes.
  `
  CREATE TABLE sessions (
    token_hash   TEXT PRIMARY KEY,
    user_id      INTEGER REFERENCES users(id) ON DELETE CASCADE,
    created_at   TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    expires_at   TEXT NOT NULL
  );
  CREATE INDEX sessions_user ON sessions (user_id);

  CREATE TABLE one_time_links (
    id           INTEGER PRIMARY KEY,
    kind         TEXT NOT NULL CHECK (kind IN ('invite', 'reset', 'setup')),
    token_hash   TEXT NOT NULL UNIQUE,
    team_id      INTEGER REFERENCES teams(id) ON DELETE CASCADE,
    role         TEXT,
    user_id      INTEGER REFERENCES users(id) ON DELETE CASCADE,
    created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at   TEXT NOT NULL,
    expires_at   TEXT NOT NULL,
    used_at      TEXT,
    cancelled_at TEXT
  );
  CREATE INDEX one_time_links_team ON one_time_links (team_id, id);

  -- What happened in a team outside its projects: invites, roles, tokens.
  CREATE TABLE team_log (
    id         INTEGER PRIMARY KEY,
    team_id    INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
    action     TEXT NOT NULL,
    detail     TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  );
  CREATE INDEX team_log_team ON team_log (team_id, id);

  ALTER TABLE activity ADD COLUMN user_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
  `,
  // An agent's or a runner's credential (docs/design/teams.md, section 4). A revoked one keeps its row, so nobody can
  // take over its name and history.
  `
  CREATE TABLE tokens (
    id           INTEGER PRIMARY KEY,
    kind         TEXT NOT NULL CHECK (kind IN ('agent', 'runner')),
    team_id      INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    owner_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,
    name         TEXT NOT NULL COLLATE NOCASE,
    vendor       TEXT,
    token_hash   TEXT NOT NULL UNIQUE,
    hint         TEXT NOT NULL,
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL,
    last_used_at TEXT,
    revoked_at   TEXT,
    UNIQUE (team_id, name)
  );
  CREATE INDEX tokens_owner ON tokens (owner_id);

  ALTER TABLE activity ADD COLUMN token_id INTEGER REFERENCES tokens(id) ON DELETE SET NULL;
  `,

  // A runner on a team board is its token: two teams can both have one called "laptop". Without a token it is one of a personal board.
  `
  CREATE TABLE runners_new (
    name         TEXT NOT NULL,
    token_id     INTEGER REFERENCES tokens(id) ON DELETE CASCADE,
    projects     TEXT NOT NULL DEFAULT '[]',
    signed       INTEGER NOT NULL DEFAULT 0,
    last_seen_at TEXT NOT NULL
  );
  INSERT INTO runners_new (name, projects, signed, last_seen_at) SELECT name, projects, signed, last_seen_at FROM runners;
  DROP TABLE runners;
  ALTER TABLE runners_new RENAME TO runners;
  CREATE UNIQUE INDEX runners_who ON runners (name, COALESCE(token_id, 0));
  `,

  // The pull request of a task's accepted work. number is null while its branch is pushed and the pull request isn't opened yet.
  `CREATE TABLE pull_requests (
    task_id    INTEGER PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    host       TEXT NOT NULL,
    branch     TEXT NOT NULL,
    head_sha   TEXT NOT NULL,
    number     INTEGER,
    url        TEXT,
    state      TEXT NOT NULL,
    opened_at  TEXT,
    updated_at TEXT NOT NULL
  );`,

  // Several machines. runners.lists: it named every project it has, so an empty list means none and not all. runner_jobs: whose token is on
  // the job, an id for each time it is handed out (a late result carries an old one), and the machines that lack something it needs.
  `ALTER TABLE runners ADD COLUMN lists INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE runner_jobs ADD COLUMN token_id INTEGER;
  ALTER TABLE runner_jobs ADD COLUMN lease TEXT;
  ALTER TABLE runner_jobs ADD COLUMN passed_on TEXT;`,

  // What became of a pull request on its git host. known: the comments there that were passed on. checks: {state, total, failed: [{name,
  // url}]}. comments.outside: {host, url} of a comment that quotes people on a git host.
  `ALTER TABLE pull_requests ADD COLUMN known TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE pull_requests ADD COLUMN checks TEXT;
  ALTER TABLE pull_requests ADD COLUMN looked_at TEXT;
  ALTER TABLE comments ADD COLUMN outside TEXT;`,

  // Requests a minute that an admin allows a token. Null: the default for its kind (src/limits.js).
  `ALTER TABLE tokens ADD COLUMN request_limit INTEGER;`,

  // The project lead (docs/design/lead.md). briefs: who the product is for, one row per part. outside: the words come from the web.
  // doubt: what the agent that checked it wrote. proposed: {text, by, at, ...} from an agent, where a person wrote the text.
  // lead_turns: one question for one agent. about and answer are JSON. handed: how often it was given out. status: running, done,
  // failed, or released (the agent ran out of usage, which says nothing about the question).
  `CREATE TABLE briefs (
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    part       TEXT NOT NULL,
    text       TEXT NOT NULL,
    guess      INTEGER NOT NULL DEFAULT 0,
    source     TEXT,
    outside    INTEGER NOT NULL DEFAULT 0,
    written_by TEXT NOT NULL,
    by_person  INTEGER NOT NULL DEFAULT 0,
    doubt      TEXT,
    checked_by TEXT,
    proposed   TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (project_id, part)
  );
  CREATE TABLE lead_turns (
    id         INTEGER PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    cycle      INTEGER NOT NULL DEFAULT 0,
    kind       TEXT NOT NULL,
    question   TEXT NOT NULL,
    about      TEXT NOT NULL DEFAULT '{}',
    agent      TEXT NOT NULL,
    status     TEXT NOT NULL DEFAULT 'running',
    handed     INTEGER NOT NULL DEFAULT 1,
    answer     TEXT,
    note       TEXT,
    started_at TEXT NOT NULL,
    seen_at    TEXT NOT NULL,
    ended_at   TEXT
  );
  CREATE INDEX lead_turns_project ON lead_turns (project_id, id);`,

  // Findings: something seen that may matter to the product's users. number: F-012. outside: its words come from the web or from
  // users. checked: {verdict, narrower, found, by, at} and dismissed: {reason, by, at}, both with back_at once something new was
  // seen. same_as: it turned out to be this other finding, which has its sightings. task_id: the task about the same thing.
  // rule: the fixed rule that counted it in the board's records (history.js), as sent_back:own.
  // sightings: place is url, file, task, command or run, and source is which. quote: what is there. event: the row that a rule counted.
  `CREATE TABLE findings (
    id         INTEGER PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    number     INTEGER NOT NULL,
    kind       TEXT NOT NULL,
    title      TEXT NOT NULL,
    claim      TEXT NOT NULL,
    affects    TEXT,
    outside    INTEGER NOT NULL DEFAULT 0,
    by         TEXT NOT NULL,
    by_person  INTEGER NOT NULL DEFAULT 0,
    state      TEXT NOT NULL DEFAULT 'new',
    checked    TEXT,
    dismissed  TEXT,
    rule       TEXT,
    same_as    INTEGER REFERENCES findings(id) ON DELETE SET NULL,
    task_id    INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (project_id, number)
  );
  CREATE TABLE sightings (
    id         INTEGER PRIMARY KEY,
    finding_id INTEGER NOT NULL REFERENCES findings(id) ON DELETE CASCADE,
    place      TEXT NOT NULL,
    source     TEXT NOT NULL,
    commit_sha TEXT,
    quote      TEXT NOT NULL,
    outside    INTEGER NOT NULL DEFAULT 0,
    by         TEXT NOT NULL,
    at         TEXT NOT NULL,
    event      TEXT
  );
  CREATE INDEX sightings_finding ON sightings (finding_id, at);
  CREATE UNIQUE INDEX sightings_event ON sightings (finding_id, event) WHERE event IS NOT NULL;
  CREATE UNIQUE INDEX findings_rule ON findings (project_id, rule) WHERE rule IS NOT NULL;`,

  // Bets: what the lead builds because it expects it to help users. number: B-001. terms: what it promises and how that is seen (JSON).
  // awaits, while it is proposed: challenge or revise. authors: every agent that wrote a version of it, so that none of them judges it.
  // stage, once accepted: what is being built of a big bet. planned: planning turns in a row that left nothing to work on.
  // challenge, starting_point and ended are JSON, with who and when. epic_id: set when it is accepted, never before.
  // bet_findings: what a bet rests on, and what the product does about it today, where nobody had compared the two (here).
  `CREATE TABLE bets (
    id             INTEGER PRIMARY KEY,
    project_id     INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    number         INTEGER NOT NULL,
    turn_id        INTEGER REFERENCES lead_turns(id) ON DELETE SET NULL,
    epic_id        INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
    kind           TEXT NOT NULL,
    title          TEXT NOT NULL,
    terms          TEXT NOT NULL,
    big            INTEGER NOT NULL DEFAULT 0,
    state          TEXT NOT NULL,
    awaits         TEXT,
    stage          TEXT,
    authors        TEXT NOT NULL,
    changes        INTEGER NOT NULL DEFAULT 0,
    planned        INTEGER NOT NULL DEFAULT 0,
    challenge      TEXT,
    starting_point TEXT,
    ended          TEXT,
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL,
    accepted_at    TEXT,
    built_at       TEXT,
    UNIQUE (project_id, number)
  );
  CREATE UNIQUE INDEX bets_epic ON bets (epic_id) WHERE epic_id IS NOT NULL;
  CREATE TABLE bet_findings (
    bet_id     INTEGER NOT NULL REFERENCES bets(id) ON DELETE CASCADE,
    finding_id INTEGER NOT NULL REFERENCES findings(id) ON DELETE CASCADE,
    here       TEXT,
    PRIMARY KEY (bet_id, finding_id)
  );`,

  // A lead that runs for weeks (KB-98). lead_rests: why it waits (nothing worth doing, a budget, or usage limits) and until when; turn_id:
  // the last lead turn before it ended, after which a new round of looks starts. lead_clock: how long each turn took, for a budget in
  // minutes. able: what each agent's turns can be held to, as its worker said. out_of_usage: which agents are, and until about when.
  `ALTER TABLE project_loops ADD COLUMN able TEXT NOT NULL DEFAULT '{}';
  ALTER TABLE project_loops ADD COLUMN out_of_usage TEXT NOT NULL DEFAULT '{}';
  CREATE TABLE lead_rests (
    id         INTEGER PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    why        TEXT NOT NULL,
    note       TEXT NOT NULL,
    cycle      INTEGER NOT NULL DEFAULT 0,
    in_a_row   INTEGER NOT NULL DEFAULT 1,
    started_at TEXT NOT NULL,
    until      TEXT NOT NULL,
    ended_at   TEXT,
    end_note   TEXT,
    turn_id    INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX lead_rests_project ON lead_rests (project_id, id);
  CREATE TABLE lead_clock (
    id         INTEGER PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    agent      TEXT NOT NULL,
    action     TEXT NOT NULL,
    started_at TEXT NOT NULL,
    ended_at   TEXT
  );
  CREATE INDEX lead_clock_project ON lead_clock (project_id, started_at);`,

  // Whether bets helped (KB-99). in_hands: since when users have one, and how we know. results: what each check said, the oldest first: a
  // bet can go on after one (stage), and what is built counts from stage_since on. undo_id: the task that takes it back.
  `ALTER TABLE bets ADD COLUMN in_hands TEXT;
  ALTER TABLE bets ADD COLUMN results TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE bets ADD COLUMN stage_since TEXT;
  ALTER TABLE bets ADD COLUMN undo_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL;`,

  // What kind of finding a sighting came with (KB-97). Joined findings keep their sightings together, and a turn that has the web may only
  // get those that came from there. Of the pages that are there already only the first is sure to be the finding's own. Where the others came
  // from was never written down, so they count as unknown.
  `ALTER TABLE sightings ADD COLUMN came_with TEXT;
  UPDATE sightings SET came_with = (SELECT kind FROM findings f WHERE f.id = finding_id)
    WHERE id IN (SELECT MIN(s.id) FROM sightings s JOIN findings f ON f.id = s.finding_id WHERE s.place = 'url' AND s.at = f.created_at AND s.by = f.by GROUP BY s.finding_id);`,

  // What the product does today about a finding of research, from a turn that could see the code (KB-97). It was written at the end of the
  // claim before. Where nothing stood in front of it, the title is all that is left of the claim.
  `ALTER TABLE findings ADD COLUMN here TEXT;
  UPDATE findings SET here = substr(claim, instr(claim, char(10, 10) || 'In this product today: ') + 25), claim = substr(claim, 1, instr(claim, char(10, 10) || 'In this product today: ') - 1)
    WHERE kind = 'research' AND instr(claim, char(10, 10) || 'In this product today: ') > 1;
  UPDATE findings SET here = substr(ltrim(claim, char(9, 10, 13, 32)), 24), claim = title
    WHERE kind = 'research' AND ltrim(claim, char(9, 10, 13, 32)) LIKE 'In this product today: %';`,

  // When a lesson was shown or seen on a task, and who said so (KB-100). A third kind, recurred: it was seen although it had been shown.
  // For what is there already nobody wrote that down, so it has no such row.
  `ALTER TABLE lesson_tasks ADD COLUMN at TEXT;
  ALTER TABLE lesson_tasks ADD COLUMN by TEXT;`,

  // KB-112: the time in which the machine slept during a turn, which nobody used.
  "ALTER TABLE lead_clock ADD COLUMN slept_ms INTEGER NOT NULL DEFAULT 0;",

  // One row for each day on which a lead ran (KB-103). data: its update, kept as it was once the day was over. Until then it is worked out anew.
  `CREATE TABLE lead_days (
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    day        TEXT NOT NULL,
    data       TEXT,
    made_at    TEXT,
    PRIMARY KEY (project_id, day)
  );`,

  // The daily update by email (KB-113). mail: what is known of each receiver (src/mails.js), never an address or a login.
  "ALTER TABLE project_loops ADD COLUMN mail TEXT NOT NULL DEFAULT '{}';",

  // KB-100: which words of a lesson a row is about, since other words make another lesson. What was in a briefing before anybody wrote down
  // when may have been either, so it is about none (0).
  `ALTER TABLE lessons ADD COLUMN edition INTEGER NOT NULL DEFAULT 1;
  CREATE TABLE lesson_tasks_new (
    lesson_id INTEGER NOT NULL REFERENCES lessons(id) ON DELETE CASCADE,
    task_id   INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    kind      TEXT NOT NULL,
    at        TEXT,
    by        TEXT,
    edition   INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (lesson_id, task_id, kind, edition)
  );
  INSERT INTO lesson_tasks_new (lesson_id, task_id, kind, at, by, edition) SELECT lesson_id, task_id, kind, at, by, CASE WHEN kind = 'shown' AND at IS NULL THEN 0 ELSE 1 END FROM lesson_tasks;
  DROP TABLE lesson_tasks;
  ALTER TABLE lesson_tasks_new RENAME TO lesson_tasks;`,

  // KB-112: when the machine slept during a turn, as [[from, to]] in milliseconds. How long alone doesn't say which day a minute belongs to.
  `ALTER TABLE lead_clock DROP COLUMN slept_ms;
  ALTER TABLE lead_clock ADD COLUMN naps TEXT NOT NULL DEFAULT '[]';`,

  // KB-99: each time that work for a bet was finished. A task that is opened again and lands a second time loses what its handoff said about
  // the first time, and one that is given up on after that, or deleted, is gone from the bet, but what it brought is still in the product.
  // handoff: what the task's own said then about where its work is. pull_requests.base_sha: the base branch when it was last pushed, at based_at.
  `CREATE TABLE landings (
    id         INTEGER PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    epic_id    INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    task_id    INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
    number     INTEGER NOT NULL,
    handoff    TEXT NOT NULL,
    done_at    TEXT NOT NULL
  );
  CREATE INDEX landings_epic ON landings (epic_id, done_at);
  CREATE INDEX landings_task ON landings (task_id);
  CREATE TRIGGER tasks_landed AFTER UPDATE OF status ON tasks
    WHEN NEW.status = 'done' AND OLD.status <> 'done' AND EXISTS (SELECT 1 FROM bets WHERE epic_id = NEW.epic_id)
  BEGIN
    INSERT INTO landings (project_id, epic_id, task_id, number, handoff, done_at)
    SELECT NEW.project_id, NEW.epic_id, NEW.id, NEW.number,
      json_object('submitted_by', h ->> 'submitted_by', 'commit', h ->> 'commit', 'commit_sha', h ->> 'commit_sha', 'merged', h -> 'merged', 'pull_request', h -> 'pull_request'), NEW.completed_at
    FROM (SELECT COALESCE(NEW.handoff, '{}') AS h);
  END;
  ALTER TABLE pull_requests ADD COLUMN base_sha TEXT;
  ALTER TABLE pull_requests ADD COLUMN based_at TEXT;`,

  // KB-112: what a board that is started again has to know, or it takes an agent that works quietly for one that is gone. When the agent on a
  // task was last heard, and when the machine slept or the board was off. All in milliseconds.
  `CREATE TABLE heard (
    task_id INTEGER PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    at      INTEGER NOT NULL
  );
  CREATE TABLE naps (
    id       INTEGER PRIMARY KEY,
    began_at INTEGER NOT NULL,
    ended_at INTEGER NOT NULL
  );`,

  // KB-99: each commit of a bet's work that a runner was given to land or to push. From then on it can be on the base branch without the board
  // hearing of it, so a version from before the bet is only one if none of these is in it. A task that is deleted takes its jobs with it.
  `CREATE TABLE bet_commits (
    epic_id    INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    commit_sha TEXT NOT NULL,
    at         TEXT NOT NULL,
    PRIMARY KEY (epic_id, commit_sha, at)
  );
  CREATE TRIGGER bet_commits_sent AFTER INSERT ON runner_jobs
    WHEN NEW.kind IN ('merge', 'pull_request', 'share') AND NEW.commit_sha IS NOT NULL
  BEGIN
    INSERT OR IGNORE INTO bet_commits (epic_id, commit_sha, at) SELECT t.epic_id, NEW.commit_sha, NEW.created_at FROM tasks t WHERE t.id = NEW.task_id AND EXISTS (SELECT 1 FROM bets WHERE epic_id = t.epic_id);
  END;`,

  // KB-129: how long a heartbeat asked to keep the claim, in milliseconds, so a long check isn't cut short and sleep still doesn't count.
  // Clear heard whenever a claim changes or ends (assignee, review_assignee or status) so a hold never carries over to the next claim.
  `ALTER TABLE heard ADD COLUMN hold_ms INTEGER;
  CREATE TRIGGER heard_clear_on_claim_change AFTER UPDATE OF assignee, review_assignee, status ON tasks
    WHEN NEW.assignee IS NOT OLD.assignee OR NEW.review_assignee IS NOT OLD.review_assignee OR NEW.status IS NOT OLD.status
  BEGIN
    DELETE FROM heard WHERE task_id = NEW.id;
  END;`,

  // KB-154: how many checks a runner runs at once, whether it picks that itself, and why it last changed.
  `CREATE TABLE runner_scale (
    name       TEXT NOT NULL,
    token_id   INTEGER NOT NULL DEFAULT 0,
    at_once    INTEGER NOT NULL,
    auto       INTEGER NOT NULL DEFAULT 1,
    max        INTEGER NOT NULL,
    reason     TEXT,
    changed_at TEXT NOT NULL,
    PRIMARY KEY (name, token_id)
  );`,

  // KB-159: what the agent that holds a task has read of it, as JSON {criteria, description, scope, comment: the last one's id}, to tell it what
  // others changed since. It outlasts a claim that ran out, since the agent's next tick takes that up again.
  `CREATE TABLE holder_reads (
    task_id INTEGER PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    agent   TEXT NOT NULL,
    seen    TEXT NOT NULL
  );
  CREATE TRIGGER holder_reads_done AFTER UPDATE OF status ON tasks WHEN NEW.status = 'done'
  BEGIN
    DELETE FROM holder_reads WHERE task_id = NEW.id;
  END;`,

  // Finished work on its way to users (KB-152, src/deliveries.js). sha: the commit of the main branch. covers: the commits of the accepted work
  // that it brings. said: the end of what the command printed. task_id: the task that puts right what went wrong.
  `CREATE TABLE deliveries (
    id INTEGER PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    sha TEXT,
    state TEXT NOT NULL,
    by TEXT NOT NULL,
    covers TEXT NOT NULL DEFAULT '[]',
    tries INTEGER NOT NULL DEFAULT 0,
    said TEXT,
    task_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
    started_at TEXT NOT NULL,
    heard_at TEXT NOT NULL,
    again_at TEXT,
    ended_at TEXT
  );
  CREATE INDEX deliveries_project ON deliveries(project_id, id);`,

  // KB-156: the team of a lead, next to its participants: the program that starts and ends the agents, those that leave once their turn is
  // over, and the list that the program was started with.
  "ALTER TABLE project_loops ADD COLUMN team TEXT NOT NULL DEFAULT '{}';",
  // KB-149: the rounds of a lead on their way to the main branch (src/rounds.js). state: preparing, review, changes, merging, merged,
  // nothing or dropped. tasks: the keys of what it brings. waits: ids of the tasks it waits for after it didn't pass. upto: work that lands
  // later is the next round's. reviews, checks, pull ({number, url, host}) and problem ({message, fix}) are JSON.
  `CREATE TABLE rounds (
    id         INTEGER PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    number     INTEGER NOT NULL,
    state      TEXT NOT NULL,
    job_id     INTEGER,
    head_sha   TEXT,
    base_sha   TEXT,
    pushed_sha TEXT,
    main       TEXT,
    merged_sha TEXT,
    tasks      TEXT NOT NULL DEFAULT '[]',
    waits      TEXT NOT NULL DEFAULT '[]',
    reviews    TEXT NOT NULL DEFAULT '[]',
    checks     TEXT NOT NULL DEFAULT '[]',
    pull       TEXT,
    problem    TEXT,
    upto       TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX rounds_project ON rounds (project_id, id);`,

  // KB-157: which CLI and model each turn of a lead was, so that it can see how each has done (staffing.js).
  `ALTER TABLE lead_clock ADD COLUMN cli TEXT;
  ALTER TABLE lead_clock ADD COLUMN model TEXT;`,

  // KB-180: the person who wrote a lesson or switched it on, or null when only agents and the board itself did. Who switched on one that is
  // there already wasn't written down, but who wrote it was.
  `ALTER TABLE lessons ADD COLUMN by_person TEXT;
  UPDATE lessons SET by_person = created_by WHERE lower(created_by) IN ('director', 'human') OR created_by COLLATE NOCASE IN (SELECT username FROM users);`,

  // KB-209: the commits of a round that no task brought, as the runner found them.
  'ALTER TABLE rounds ADD COLUMN loose TEXT;',

  // KB-222: what the look-through before the push found in the files the last time, until it finds nothing.
  'ALTER TABLE rounds ADD COLUMN found TEXT;',

  // KB-244: what is said of a bug when no finished task is named as its cause (caused_by_id): older (none brought it in) or unknown. And the
  // results of the exam that compares versions of the lead (src/exams.js), one row for each version. scores: {found, missed, false_alarms}, each
  // {mean, spread}. tokens: null where the agent's CLI counts none.
  // against_id: the version that it is compared with.
  `ALTER TABLE tasks ADD COLUMN no_cause TEXT;
  CREATE TABLE exam_results (
    id         INTEGER PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    commit_sha TEXT NOT NULL,
    cases      TEXT NOT NULL,
    scoring    TEXT NOT NULL,
    runs       INTEGER NOT NULL,
    scores     TEXT NOT NULL,
    minutes    REAL NOT NULL,
    tokens     INTEGER,
    cost_usd   REAL NOT NULL DEFAULT 0,
    against_id INTEGER REFERENCES exam_results(id) ON DELETE SET NULL,
    by         TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX exam_results_project ON exam_results (project_id, id);`,
];

// The database version of a board file, read without changing a byte of it. 0 for one with nothing in it yet.
export function versionOf(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare('PRAGMA user_version').get().user_version;
  } finally {
    db.close();
  }
}

export class NewerDatabaseError extends Error {
  constructor(file, version) {
    super(`${file} was last used by a newer version of AI Kanban: its database version is ${version}, and this one knows up to ${MIGRATIONS.length}.`);
    this.version = version;
  }
}

// Opens the board, bringing it up to this version. All of it or none: when a migration fails, the version it had
// before can still use it. Upgrading a real board goes through openBoard (upgrade.js), which backs it up first.
export function openDb(file, { migrations = MIGRATIONS } = {}) {
  const inMemory = file === ':memory:';
  if (!inMemory) {
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    if (fs.existsSync(file)) {
      const version = versionOf(file);
      if (version > migrations.length) throw new NewerDatabaseError(file, version);
    }
  }

  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    if (!inMemory) db.exec('PRAGMA journal_mode = WAL;');
    const version = () => db.prepare('PRAGMA user_version').get().user_version;
    if (version() < migrations.length) {
      db.exec('BEGIN IMMEDIATE');
      try {
        // Read again: another process may have upgraded it while this one waited.
        for (const sql of migrations.slice(version())) db.exec(sql);
        if (version() < migrations.length) db.exec(`PRAGMA user_version = ${migrations.length}`);
        db.exec('COMMIT');
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // SQLite already rolled it back, as it does when the disk is full.
        }
        throw err;
      }
    }
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}
