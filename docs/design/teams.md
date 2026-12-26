# Accounts, teams, roles and tokens

How a board goes from one person on localhost to a team, and who may do what once it has. This is the design for
milestone "Version 1: one team can rely on it"; the tasks that build it are named where they apply.

**In one paragraph.** A board is either *personal* or a *team board*. A personal board works as it always has: no
accounts, names are whatever the caller says. On a team board every request carries a credential the board issued: a
person's sign-in cookie, an agent's token or a runner's token. People are admins, members or viewers of a team, and a
project belongs to exactly one team. **Members do the work and make the calls. Admins decide who is in, what runs on
people's machines, and what gets deleted.** An agent never gets a person's rights, whoever owns it.

## 1. Two kinds of board

| | Personal board (the default) | Team board |
|---|---|---|
| Who it's for | One person and their agents | Several people, each with their own agents |
| Accounts | None | Everyone signs in |
| An agent's name | What it sends in `X-Agent` or `agent` | What its token says |
| The Director | Anyone sending `X-Role: director`, or only the holder of `DIRECTOR_KEY` when set | Signed-in members and admins |
| `API_KEY`, `DIRECTOR_KEY`, `RUNNER_KEY` | Work as they do today | Not used |
| Reached from other machines | Only with an `API_KEY` | Yes; every request needs a credential |

The kind is stored in the database (`board_settings`), not in an environment variable, so a board can't fall back to
running open because someone started it without a flag.

**A personal board needs no account.** The person check is skipped entirely: the request is treated as it is now, and
the rules in `src/service.js` that tell the Director from an agent keep deciding. It has one team in the database that
owns every project and that nobody sees. No screen, prompt or field about teams appears, except one line in the
settings that offers to turn team mode on.

## 2. Data model

New tables, added as migrations (KB-70, KB-71, KB-72, KB-77). Names are unique ignoring case.

| Table | Columns that matter | Notes |
|---|---|---|
| `board_settings` | `key`, `value` | `mode` (`personal` or `team`), `board_id` (random, made once) |
| `teams` | `id`, `name` | Many from the start. The first is the default team |
| `users` | `id`, `username`, `display_name`, `password_hash`, `disabled_at` | `username` is unique on the board and is what the activity log records |
| `memberships` | `team_id`, `user_id`, `role` | One role per person per team |
| `sessions` | `token_hash`, `user_id`, `expires_at`, `last_seen_at` | `user_id` is null for a personal board's key session (section 6) |
| `one_time_links` | `kind`, `token_hash`, `team_id`, `role`, `user_id`, `created_by`, `expires_at`, `used_at`, `cancelled_at` | `kind` is `invite`, `reset` or `setup` |
| `tokens` | `id`, `kind`, `team_id`, `owner_id`, `name`, `vendor`, `token_hash`, `hint`, `last_used_at`, `revoked_at`, `request_limit` | `kind` is `agent` or `runner`. `name` is unique per team, revoked ones included |
| `team_log` | `team_id`, `user_id`, `action`, `detail`, `created_at` | Invites, role changes, tokens. `activity` can't hold these: its rows need a project |

Changes to existing tables:

- `projects.team_id`: the team that owns the project. SQLite can't add a `NOT NULL` reference to a table with rows, and
  rebuilding `projects` would put every table that points at it at risk, so the column is nullable and two triggers
  refuse a project without a team. A team that has projects can't be deleted.
- `activity.token_id` and `activity.user_id`: which token acted, and the person behind it (its owner, or the person
  themselves). Null on personal boards and on old entries.

**Why agents and runners share one table.** They are made, listed, limited and revoked the same way. What they may do
differs, and that is decided by `kind`.

**Project keys stay unique across the whole board**, not per team. Task keys appear in branches, commits, pull requests
and web addresses, where `APP-12` has to mean one thing. The cost: making a project with a key another team uses answers
"That key is taken", which reveals that the key exists and nothing else.

**Links between projects** (`depends_on`, `parent`) only work within one team, also for someone who is in both. Otherwise the
one team would see the other's tasks in them.

## 3. Roles

| Role | In short |
|---|---|
| **Viewer** | Sees everything in the team's projects, including diffs and files. Changes nothing, owns no tokens |
| **Member** | Everything the Director does today, except project settings and deleting projects. Owns agents and runners |
| **Admin** | A member who also runs the team: people, everyone's tokens, project settings, creating and deleting projects |
| **Agent token** | What an agent may do today. Never a person's rights |
| **Runner token** | Takes jobs and answers repository reads. Can't touch tasks |

There are three roles, set per team. **There are no per-project roles in this version**: a small team trusts its members with
the work, and someone who shouldn't decide anything is a viewer. A `project_members` table can be added later without
changing any of this.

**An agent's rights depend on its owner.** An agent token works only while its owner is a member or admin of the token's
team. Making someone a viewer pauses their tokens (403, saying why); removing them revokes the tokens.

**Nobody is above the teams.** There is no board-wide super-admin over HTTP. Whoever has a shell on the server is the
operator, and has a command (`node src/admin.js`, KB-71) for what no team admin may do: turn team mode on from the shell,
add a team, or make a reset link for anyone. That needs no email, no internet and no second kind of account.

### What the Director does today, and who does it on a team board

| Today, Director only | Team board |
|---|---|
| Review verdicts in a project that isn't hands-off, and on tasks marked *I review it* | Member |
| Tick `[director]` criteria and prerequisites | Member |
| Answer questions, record decisions | Member |
| Set *I review it*, add a protected path's unlock label | Member |
| Force a claim, move any task to any column, delete a task in review or done, delete a sprint or milestone | Member |
| *(Open to agents today: force a release)* | Member |
| Start, change or stop a loop in a project that isn't hands-off | Member; hands-off itself is a project setting, so if it's off an admin turns it on first |
| Change project settings, the agent brief and the glossary | Admin |
| Delete a project | Admin |

Project settings are for admins because they reach past the board: `checks` and `setup_command` run on the runner
owners' machines, the git host settings push code out, and `hands_off` takes people out of the reviews. The whole form is
one permission rather than a list of fields, because "members can't change settings" is a rule people remember.
Loosening it later is easy; tightening it would break teams that rely on it.

In a **hands-off** project agents keep the rights hands-off gives them today. *I review it* still waits for a person: any
member or admin.

**The reviewer rule** (KB-74) compares tokens, not names. The project setting is `different_agent` (the default),
`different_vendor` or `different_owner`. With `different_owner`, a person can't accept their own agents' work either,
admins included: the point of that rule is a second pair of eyes. That covers every way to Done, not only the verdict.

- The vendor and owner are the token's. What an agent reports about itself (usage, its seat in a loop) doesn't count. A token with no
  vendor goes by its name (`ann-claude`), and if that says nothing either, the stricter rule refuses it and says why.
- With either of the stricter rules every task needs a review, so an agent can't close its own outside hands-off.
- The rule also covers the sign-off of a finished loop. A person can always end a loop: that accepts no work.
- If no agent can review something, the task, its card, the review queue, the Inbox and the loop say so.
- `different_owner` doesn't exist on a personal board, where every agent has the same owner.

## 4. How a request is identified

| Credential | Sent as | Who it is |
|---|---|---|
| Sign-in | Cookie `kanban_session_<board_id>` | A person |
| Agent token | `Authorization: Bearer kba_...` | That agent |
| Runner token | `Authorization: Bearer kbr_...` | That runner |

On a team board:

- `X-Agent`, `X-Role`, `X-Director-Key`, `X-Api-Key`, `?actor=` and `actor` in a body count for nothing. A request without a
  valid credential gets 401, and so does any request with `?api_key=` in its address.
- `/mcp` takes agent tokens only, so an MCP call can never act as a person. That holds on personal boards today too.
- **Subagents.** `agent: "reviewer"` sent with the token `ann-claude` is recorded as `ann-claude/reviewer`. For claims it is its
  own holder, as today. For reviews, everything before the slash is what counts, so it can't review `ann-claude`'s
  work. `agent: "ann-claude"` is just the token itself. Token names can't contain a slash.
- **Names can't be confused.** A token can't have a username's name or the other way round, and `system`, `runner`,
  `director`, `human` and `anonymous` are reserved.

**Tokens.** 32 random bytes behind a prefix that secret scanners can spot. The board shows a token once and stores its
SHA-256 hash plus a short hint to recognise it by. A slow hash is for guessable secrets, which these aren't. Replacing a
token's secret keeps its name, claims and history and stops the old one at once. A revoked name stays reserved, so nobody
can take over its history.

**Revoking takes effect at once.** The board keeps a list of open requests and live streams by credential. Revoking a
token, signing out or removing a person ends the ones already waiting, not only the next one. What a revoked agent was working on
goes back to the board with a note, as `loop_swap_agent` does today.

**Restoring a backup** ends every session, and doesn't undo what was done to tokens since: a revoked token stays revoked, and a
replaced one keeps its new secret. People who were removed after the backup are members again, because the backup says so, and so are
agents that the board no longer knew. The command names them, so the operator can take them out again.

**Requests per token** (KB-85). Each token may make a number of requests a minute, all at once or spread out: 600 for an agent, 6,000 for a
machine, or what an admin sets. Calls in one MCP request count one by one. Over it the answer is 429 with `Retry-After`, before
anything is done. A two-agent loop at full speed makes about 25 requests per agent in all. A machine gets more because it
answers what the board asks: about 4,000 requests in the busiest minute we could make with a project of 400 tasks. People have no such limit. The
counts are in memory (`src/limits.js`).

**Two layers keep teams apart** (KB-73):

1. *The door.* Every route and MCP tool declares who may use it, from the tables below. One that declares nothing stops the
   board from starting, so a new route is closed until someone decides.
2. *The lookup.* Finding a project, task, milestone, sprint, question, attachment, run or job by any id goes through the
   service, which only finds what the caller's teams own. Anything else is a **404** with the same words as something that doesn't
   exist. Lists, search, activity and live updates are filtered the same way. A **403** means "you can see it, but your
   role may not do this", and names the role that may.

## 5. Signing in without internet or email

- **Passwords** are hashed with `node:crypto` scrypt (N=32768, r=8, p=3, a 16-byte salt), with the parameters stored in the
  hash so they can be raised later. At least 10 characters, not the username. No outside breach check, since there may be no
  internet.
- **Sessions** are 32 random bytes in a cookie, stored hashed. The cookie is `HttpOnly` and `SameSite=Strict`, and `Secure`
  when the board is reached over HTTPS. `Strict` costs nothing here: the page itself is public and static, and its own
  requests carry the cookie. A session ends after 30 days without use, or 90 days in all. The cookie's name includes the board's id
  because browsers share cookies between ports, and two boards on one machine would sign each other out.
- **Wrong passwords** (KB-85) are counted for the name together with the address (5 free, then 2 to 32 seconds, then 15 minutes), for the address
  over all names (30 free, then the same), and for the name over all addresses (50 free, never more than 30 seconds). A try counts before it is
  checked, so many at once are no way around it, and signing in only clears the count for that name at that address. An unknown name is counted
  like a known one.
- **Nobody gets locked out by a stranger.** After signing in, a browser keeps a mark for a year (`kanban_browser_<board_id>`, signed, for
  this person only, sent only to `/api/session`). It opens nothing, but its wrong tries are counted apart from everyone else's. For a new browser
  there is a choice to make, since a right password that always worked at once would leave guessing unlimited: it may have to wait, and
  an admin's one-time link is the way in that no guessing can block.
- **The address** is the connection's, unless that is a proxy named in `TRUSTED_PROXIES`. Then it is the last entry of `X-Forwarded-For`, and so on
  backwards while the entry is a named proxy too. What comes before that is the caller's to make up. IPv6 addresses count per /64.
- **Other websites** are kept out by `SameSite=Strict` and by today's check that a request's `Origin` is this board.
- **Invites, resets and setup** are one-time links that an admin copies and sends however they like: `https://board/#/join/<secret>`.
  The secret is after the `#`, a part browsers never send, so it reaches no server log; the page then posts it in a body and removes
  it from the address. Links are stored hashed, work once and can be cancelled. An invite lasts 7 days, a reset 24
  hours, a setup link 1 hour.
- **Someone with an account** who opens an invite to another team signs in and joins it with the same account.
- **Resetting a password** is for an admin only while the person is in no other team. Otherwise an admin of one team could take over an
  account that opens another team's projects. In that case the operator makes the link from the shell.
- **The last admin** of a team can't leave, be removed or be demoted.
- **Being removed** ends the person's sessions and revokes their tokens in that team. Their name stays on what they did.

## 6. What happens to today's keys

| | Personal board | Team board |
|---|---|---|
| `API_KEY` | As today | Not used. The log says so at start, and a request that sends it gets a 401 that says where to get a token |
| `DIRECTOR_KEY` | As today | Not used: signing in as a member or admin replaces it |
| `RUNNER_KEY` | As today, signing each request | Not used: each runner has its own token |
| `HANDS_OFF`, `DIRECTOR_NAMES` | As today | As today. Every username also counts as a person |

**Runner tokens are sent as they are, not used to sign requests.** Signing needs the secret itself on the board, and the board only
keeps hashes. Results that arrive with a runner token count as signed proof. The connection needs HTTPS, as it does for every
other credential.

**No personal tokens for people.** A script that needs an admin (`npm run runner -- APP --enable`) says which setting to switch on
in the board instead. A person's token would sit in a file on the same machine as the agents, which could read it and act as
an admin.

**Keys in web addresses** (KB-84). The web app stops sending `?api_key=`. On a personal board with an `API_KEY`, it sends the
key once to `POST /api/session` and gets a cookie that stands for "knows the key", so live updates and images keep
working. The Director role still needs its own header. Changing `API_KEY` ends those sessions. The server keeps accepting
`?api_key=` on personal boards during version 1, so existing scripts and bookmarks don't break, but logs a warning and no
longer documents it. Team boards refuse it.

## 7. Turning a personal board into a team board

1. The Director opens **Settings → Turn on team mode** and picks a username and password. On a server that can't be opened as
   `localhost`, the operator runs `node src/admin.js team-mode` and opens the one-time link it prints.
2. In one transaction the board becomes a team board, the account is made, and it becomes the admin of the default team, which already
   owns every project. A backup is made first (KB-81); restoring it is the way back.
3. Running loops are paused with the reason, because their agents have no tokens yet.
4. Team settings (KB-75) lists the agent names the board has seen and offers to make a token for each. With its old name, an agent
   finds its claims, rework, scores and loop seat where it left them.
5. The admin gives each agent and runner its token, resumes the loops and invites the others.

There is no period in which names and tokens both work. While it lasted, any agent could still pass as another, which is the
thing team mode exists to stop.

### What carries over

| Today | On the team board |
|---|---|
| Projects, tasks, comments, attachments, decisions, runs, settings | Untouched, in the default team |
| Agent names on tasks, comments, activity, scores and loop seats | Stay as written. A name in the history with no token yet is reserved: only an admin can make a token with it |
| The person's old name (`human`, or what the name box said) | Stays on old entries. New ones carry the username |
| Tasks assigned to `human` or `director` | Stay assigned, and show in every member's Inbox until someone takes them |
| Tasks in progress, reviews under way | Stay claimed by the same names |
| `runners` rows | Kept as history. Runners register again with their token |
| Keys in `.env` | Ignored, never deleted |

## 8. Runners and where the code lives

- **The board needs no copy of the code** (KB-76). A runner connects out to the board, says which projects it has, and
  answers the reads that `GitReader` does now. Which folder a project is in stays in a file on the runner's machine, and it refuses
  anything outside that list. `repo_path` on the board's own disk keeps working for personal boards.
- **What is kept of a repository** is the same either way: names of changed files, commit ids, the rules a change broke, and the files
  agents attach. Not what is in the files, and not the diffs: those are read again each time someone looks.
- **With no runner connected** agents still claim and submit. The board says what it couldn't check, and does it once a runner
  is back. Work that has to be proven or merged isn't reviewed before that.
- **Job choice** (KB-77). A runner is only offered jobs for projects it has. A commit may exist only on its author's machine, so
  checks go first to a runner of the submitting agent's owner. Others are asked after a minute, or at once when none of the owner's is
  connected. One that lacks the commit (and can't fetch it from the project's git host) answers `not_here`: the job goes to the next
  machine and nothing counts against the work. When every machine that has the project lacks it, the work goes back to its agent.
- **Questions about the code** go the same way: to a machine of whoever the work belongs to, then to the others for a commit or
  branch it lacks. While the owner's machines are away, "it doesn't exist" from the others isn't believed.
- **One job, one machine.** Handing out is one transaction, and each time gives the job a new `lease`, which comes back with the result. A
  result with an old lease is refused, also from the same machine. Revoking or replacing a runner's token frees its jobs at once. A runner
  asks once more just before it lands a merge, and without a yes it doesn't land (KB-115).
- **A check of the base branch needs the base branch as it is.** If the git host can't be reached, the check that ends a loop waits.
- **The shared base branch lives on the git host.** With several machines, a local `main` on one of them isn't shared, and
  copying it around would be a git host of our own. So a project worked on from several machines needs a git host to merge:
  accepted work becomes a pull request (KB-78, KB-79). A project with no git host merges into the local base branch, as
  today. Another machine than the last may only merge if its base branch has that last merge, so two never grow apart. If the work is on
  one machine and the base branch on another, the work stays accepted, and the task and the Inbox say what to do.
- **One exception, decided by the Director on 25 December 2026:** a project lead's finished rounds (`merge_rounds`, KB-149) are on by
  default. In a project with a lead that has a branch of its own, the runner pushes that branch to `kanban/<key>-lead`, opens one pull request
  into the main branch and merges it after a review. What an admin has set still counts: with `merge_rounds` off, nothing of this happens, and
  nothing does before the project has a main branch (`main_branch`), which an admin names in its settings (KB-210).
- **Pushing is off** until an admin turns it on for a project (`pull_requests`), apart from that exception. The board says whether; the machine says where: the
  runner pushes to the `origin` its owner set, to the task's own branch only (`kanban/app-12`), never with force. The git host's
  login stays on the runner's machine and is sent to that host only. On a team board the push is before the review, once the checks have passed
  (KB-87): the reviewer's agent may be on another machine, and a review of anything but that commit is worthless. Until it is pushed the
  task isn't up for review. What is rejected stays on its branch there, and the next round goes on top. The host's certificate is
  always checked; a company's own authority is named on that machine (KB-79).
- **The runner asks the git host what became of pull requests** (KB-80); the host never calls the board, which may be on a private network.
  A look asks how things are and not what is new, so nothing is missed while something was away. One machine at a time looks at a project;
  if it can't, another is asked. Only people with a role in the repository can send work back or be quoted to an agent, always as
  marked outside text.
- **An accepted task with an open pull request stays in Review** until it is merged on the git host. Trouble there (a missing login, a
  host that is down) never sends work back: the runner keeps trying, and the task says how to fix it.

## 9. Who may use what

**Person** is the lowest role that may use it; "signed in" also covers someone who is in no team. **Agent** and **Runner** say
whether that kind of token may. "Hands-off" means agents may only in hands-off projects. "Own" means the task's holder (anyone,
while nobody holds it) or the runner's own job. All of it is within the caller's teams. On a personal board everything stays
open, with the Director rules as they are today.

These tables are also code: `src/access.js`. The server doesn't start when a route or tool has no row there, and a test
compares it with this section.

### HTTP

| Route | Person | Agent | Runner | Notes |
|---|---|---|---|---|
| Static pages, `GET /llms.txt` | anyone | anyone | anyone | No board data |
| `GET /api/health` | anyone | anyone | anyone | Says it is up, and its version |
| `GET /api/guide` | anyone | anyone | anyone | No board data |
| `GET /api/openapi.json` | anyone | anyone | anyone | No board data |
| `GET /api/auth` | anyone | anyone | anyone | Says how the caller is seen, and nothing about others |
| `GET /api/meta` | viewer | yes | yes | |
| `GET /api/board` | admin | no | no | Backup status. No project data |
| `POST /api/board/backup` | admin | no | no | |
| `GET /api/events` | viewer | yes | no | Only their teams' projects; ends when the credential does |
| `POST /mcp` | no | yes | no | |
| `GET /api/projects` | viewer | yes | yes | Only their teams' |
| `POST /api/projects` | admin | no | no | Sets the same things as project settings |
| `GET /api/projects/:key` | viewer | yes | yes | |
| `PATCH /api/projects/:key` | admin | no | no | |
| `DELETE /api/projects/:key` | admin | no | no | |
| `GET /api/projects/:key/board` | viewer | yes | no | |
| `GET /api/projects/:key/repo` | viewer | yes | no | `?path=` is admin only, and only where the board reads its own disk |
| `POST /api/projects/:key/glossary/import` | admin | no | no | A project setting |
| `GET /api/projects/:key/repo/file` | viewer | yes | no | |
| `POST /api/projects/:key/claim-next` | member | yes | no | |
| `POST /api/projects/:key/claim-review` | member | hands-off | no | |
| `GET /api/projects/:key/review` | viewer | yes | no | |
| `GET /api/projects/:key/inbox` | viewer | yes | no | |
| `POST /api/projects/:key/import` | member | yes | no | |
| `GET /api/projects/:key/export.md` | viewer | yes | no | |
| `GET /api/projects/:key/loop` | viewer | yes | yes | |
| `POST /api/projects/:key/loop/start` | member | hands-off | no | Only an admin's start may switch hands-off or lead mode on |
| `PATCH /api/projects/:key/loop` | member | hands-off | no | Lead mode as above. Anyone here may pause or stop it |
| `POST /api/projects/:key/loop/next` | no | yes | no | People don't take turns |
| `POST /api/projects/:key/loop/release` | no | yes | no | An agent gives back its own planning turn |
| `POST /api/projects/:key/loop/resting` | no | yes | no | An agent's worker says that it is out of usage |
| `POST /api/projects/:key/loop/team` | no | yes | no | The program that runs a lead's agents says which of them run, and gets the team that is wanted |
| `POST /api/projects/:key/loop/swap` | member | hands-off | no | |
| `POST /api/projects/:key/loop/complete` | no | yes | no | |
| `POST /api/projects/:key/loop/verify` | member | yes | no | Never the one who proposed it |
| `GET /api/projects/:key/lead` | viewer | yes | no | |
| `PATCH /api/projects/:key/brief` | member | yes | no | An agent never replaces a person's words |
| `GET /api/projects/:key/rounds` | viewer | yes | no | |
| `GET /api/projects/:key/exams` | viewer | yes | no | |
| `POST /api/projects/:key/exams` | member | yes | no | For whoever ran the exam |
| `GET /api/projects/:key/bets` | viewer | yes | no | |
| `GET /api/projects/:key/bets/:id` | viewer | yes | no | |
| `POST /api/projects/:key/bets/:id/stop` | member | no | no | Agents propose and challenge bets only in lead turns |
| `POST /api/projects/:key/bets/:id/delivered` | member | yes | no | For the end of a deploy script |
| `GET /api/projects/:key/findings` | viewer | yes | no | |
| `POST /api/projects/:key/findings` | member | yes | no | |
| `POST /api/projects/:key/findings/history` | member | yes | no | Reads other projects only if an admin named them in `user_projects` |
| `GET /api/projects/:key/findings/:id` | viewer | yes | no | |
| `PATCH /api/projects/:key/findings/:id` | member | yes | no | An agent never undoes what a person decided, and checks findings only in lead turns |
| `GET /api/lead/turns/:id/files` | no | own | no | The project's history as files, for the agent that got the turn |
| `POST /api/lead/turns/:id/answer` | no | own | no | Only the agent that got the turn |
| `POST /api/lead/turns/:id/heartbeat` | no | own | no | |
| `GET /api/projects/:key/loop/runs` | viewer | yes | no | |
| `GET /api/projects/:key/loop/runs/:id` | viewer | yes | no | |
| `GET /api/projects/:key/loop/runs/:id/report.html` | viewer | yes | no | |
| `GET /api/projects/:key/updates` | viewer | yes | no | The lead's daily updates |
| `GET /api/projects/:key/updates/:day` | viewer | yes | no | |
| `GET /api/projects/:key/updates/:day/page.html` | viewer | yes | no | |
| `POST /api/projects/:key/usage` | no | yes | no | Recorded under the token's name |
| `GET /api/projects/:key/scoreboard` | viewer | yes | no | |
| `GET /api/projects/:key/lessons` | viewer | yes | no | |
| `POST /api/projects/:key/lessons` | member | yes | no | |
| `PATCH /api/projects/:key/lessons/:id` | member | yes | no | |
| `GET /api/projects/:key/runner` | viewer | yes | yes | |
| `POST /api/runner/claim` | no | no | yes | |
| `POST /api/runner/reads/claim` | no | no | yes | What the board asks about code that is on the runner's machine (KB-76) |
| `POST /api/runner/reads/:id/answer` | no | no | own | Its answer |
| `POST /api/runner/pulls/claim` | no | no | yes | Which pull requests to look at on the git host (KB-80) |
| `POST /api/runner/pulls/:id/report` | no | no | own | What became of them |
| `POST /api/runner/mails/claim` | no | no | yes | The lead's daily updates to send by email |
| `POST /api/runner/mails/off` | no | no | own | End the emails to one receiver |
| `POST /api/runner/mails/:id/report` | no | no | own | Whether that worked |
| `POST /api/runner/deliveries/claim` | no | no | yes | Finished work on its way to users. On a team board there is none: `deliver_command` is for personal ones |
| `POST /api/runner/deliveries/start` | no | no | yes | As above |
| `POST /api/runner/deliveries/:id/report` | no | no | own | As above |
| `POST /api/runner/jobs/:id/heartbeat` | no | no | own | |
| `POST /api/runner/jobs/:id/finish` | no | no | own | |
| `GET /api/projects/:key/milestones` | viewer | yes | no | |
| `POST /api/projects/:key/milestones` | member | yes | no | |
| `GET /api/milestones/:id` | viewer | yes | no | |
| `PATCH /api/milestones/:id` | member | yes | no | |
| `DELETE /api/milestones/:id` | member | no | no | |
| `GET /api/projects/:key/epics` | viewer | yes | no | |
| `POST /api/projects/:key/epics` | member | yes | no | |
| `GET /api/projects/:key/plan` | viewer | yes | no | |
| `GET /api/projects/:key/sprints` | viewer | yes | no | |
| `POST /api/projects/:key/sprints` | member | yes | no | |
| `GET /api/sprints/:id` | viewer | yes | no | |
| `PATCH /api/sprints/:id` | member | yes | no | |
| `DELETE /api/sprints/:id` | member | no | no | |
| `GET /api/tasks` | viewer | yes | no | |
| `POST /api/tasks` | member | yes | no | |
| `POST /api/tasks/bulk` | member | yes | no | |
| `GET /api/tasks/:ref` | viewer | yes | no | |
| `GET /api/tasks/:ref/diff` | viewer | yes | no | |
| `PATCH /api/tasks/:ref` | member | yes | no | Field rules as today |
| `DELETE /api/tasks/:ref` | member | own | no | Agents: not in review or done |
| `POST /api/tasks/:ref/move` | member | own | no | Unclaimed tasks: backlog and todo only |
| `POST /api/tasks/:ref/claim` | member | yes | no | `force` is member only |
| `POST /api/tasks/:ref/claim-review` | member | hands-off | no | |
| `POST /api/tasks/:ref/release` | member | own | no | On team boards `force` is member only |
| `POST /api/tasks/:ref/heartbeat` | member | own | no | |
| `POST /api/tasks/:ref/criteria` | member | own | no | `[director]` items are member only |
| `POST /api/tasks/:ref/criteria/extract` | member | yes | no | |
| `POST /api/tasks/:ref/context/recheck` | member | own | no | |
| `POST /api/tasks/:ref/prerequisites` | member | hands-off | no | |
| `POST /api/tasks/:ref/submit` | member | own | no | |
| `POST /api/tasks/:ref/review` | member | hands-off | no | The reviewer rule applies |
| `POST /api/tasks/:ref/pull-request/retry` | member | no | no | Doesn't wait for the runner's next try (KB-78) |
| `GET /api/tasks/:ref/comments` | viewer | yes | no | |
| `POST /api/tasks/:ref/comments` | member | yes | no | |
| `GET /api/tasks/:ref/questions` | viewer | yes | no | |
| `POST /api/tasks/:ref/questions` | member | own | no | |
| `GET /api/projects/:key/questions` | viewer | yes | no | |
| `POST /api/questions/:id/answer` | member | hands-off | no | |
| `GET /api/projects/:key/decisions` | viewer | yes | no | |
| `POST /api/projects/:key/decisions` | member | hands-off | no | |
| `GET /api/projects/:key/decisions/:id` | viewer | yes | no | |
| `GET /api/tasks/:ref/attachments` | viewer | yes | no | |
| `POST /api/tasks/:ref/attachments` | member | yes | no | |
| `GET /api/attachments/:id` | viewer | yes | no | |
| `DELETE /api/attachments/:id` | member | own | no | Agents: not on tasks in review or done |
| `GET /api/activity` | viewer | yes | no | Only their teams' projects |
| `POST /api/session` | anyone | no | no | Signs in. On a personal board, trades the API key for a cookie |
| `DELETE /api/session` | signed in | no | no | Signs out |
| `POST /api/team-mode` | no | no | no | Personal boards only: the Director, or anyone with a setup link through `links/accept` |
| `POST /api/links/look` | anyone | no | no | The link's secret is in the body |
| `POST /api/links/accept` | anyone | no | no | The link's secret is in the body |
| `PATCH /api/me` | signed in | no | no | Own display name and password |
| `GET /api/teams` | signed in | no | no | The teams you're in |
| `PATCH /api/teams/:id` | admin | no | no | |
| `GET /api/teams/:id/members` | viewer | no | no | |
| `PATCH /api/teams/:id/members/:user` | admin | no | no | |
| `DELETE /api/teams/:id/members/:user` | viewer | no | no | Yourself, except as the last admin. Admins remove others |
| `POST /api/teams/:id/members/:user/reset` | admin | no | no | Only if the person is in no other team |
| `GET /api/teams/:id/invites` | admin | no | no | |
| `POST /api/teams/:id/invites` | admin | no | no | |
| `DELETE /api/teams/:id/invites/:invite` | admin | no | no | |
| `GET /api/teams/:id/log` | admin | no | no | |
| `GET /api/teams/:id/tokens` | member | no | no | Agents' and runners': your own, or everyone's as an admin. Never holds a secret |
| `POST /api/teams/:id/tokens` | member | no | no | You make your own. A name with history here: admins only |
| `POST /api/tokens/:id/replace` | member | no | no | Own only: whoever replaces a token gets the new secret |
| `PATCH /api/tokens/:id` | member | no | no | Own, or any as an admin. Request limits are admin only |
| `DELETE /api/tokens/:id` | member | no | no | Own, or any as an admin |

**New in this version.** The task that adds a route may adjust its shape, but not who may use it without changing this table.

| Route | Person | Agent | Runner | Notes |
|---|---|---|---|---|

### MCP tools

`/mcp` takes agent tokens only, so there is one column. Each tool follows the same rules as its HTTP route.

| Tool | Agent | Notes |
|---|---|---|
| `list_projects` | yes | Only the token's team |
| `create_project` | no | Admins create projects on team boards |
| `import_tasks` | yes | |
| `export_markdown` | yes | |
| `get_board` | yes | |
| `list_tasks` | yes | |
| `get_task` | yes | |
| `create_task` | yes | |
| `create_tasks` | yes | |
| `update_task` | yes | Field rules as today |
| `move_task` | own | Unclaimed tasks: backlog and todo only |
| `claim_task` | yes | Never `force` |
| `claim_next_task` | yes | |
| `release_task` | own | On team boards never `force` |
| `heartbeat` | own | Keep a claim alive for a long check (optional `minutes`) |
| `recheck_context` | own | |
| `check_criteria` | own | Never `[director]` items |
| `submit_for_review` | own | |
| `ask_director` | own | |
| `list_decisions` | yes | |
| `get_decision` | yes | |
| `get_review_queue` | yes | |
| `review_task` | hands-off | The reviewer rule applies |
| `claim_review` | hands-off | The reviewer rule applies |
| `check_prerequisites` | hands-off | |
| `answer_question` | hands-off | |
| `create_decision` | hands-off | |
| `loop_status` | yes | |
| `loop_start` | hands-off | |
| `loop_update` | hands-off | |
| `loop_swap_agent` | hands-off | |
| `loop_next_turn` | yes | |
| `loop_complete` | yes | Never verifies its own proposal |
| `get_lead` | yes | |
| `update_brief` | yes | |
| `add_finding` | yes | |
| `lead_answer` | own | |
| `get_attachment` | yes | |
| `list_epics` | yes | |
| `create_epic` | yes | |
| `get_plan` | yes | |
| `list_sprints` | yes | |
| `create_sprint` | yes | |
| `update_sprint` | yes | |
| `list_milestones` | yes | |
| `get_milestone` | yes | |
| `create_milestone` | yes | |
| `update_milestone` | yes | |
| `add_comment` | yes | |
| `list_activity` | yes | Only the token's team |

## 10. What this doesn't protect against

- **The server's operator** can read the database. Hashes keep passwords and tokens from them, not the board's contents.
- **An agent that runs as your own user** can read any file you can, a runner's token included. To rule that out, run agents
  in a container or under another account.
- **Names are shared by the whole board.** Project keys and usernames are unique across teams, so one that is taken says so.
- **Any repository the server can read** can be the `repo_path` of any team's project: an admin picks it. While the board reads
  its own disk, only mount what every team may see. Projects whose code is with a runner need nothing mounted.
- **A flood of requests without a token** is refused quickly, but not limited: that is for the proxy or firewall in front. Nor is there a request
  limit on a personal board, where names are only claims.
- **An open board** (personal, no API key) goes by the name a request calls. That keeps web pages out, not programs on other machines, which can say
  "localhost". So over HTTPS and through a named proxy, where other machines come in, it answers nothing but its version and one-time links until
  team mode or an API key is on. Published over plain HTTP (`KANBAN_BIND=0.0.0.0`), it is open to the network.
- **Plain HTTP on a shared network** shows cookies and tokens to anyone listening. With a certificate the board answers over HTTPS itself (`src/tls.js`). The board warns when a team board is reached
  that way from another machine.
