# AI Kanban

A self-hosted Jira-style board for AI coding agents. Tasks live in a SQLite database inside a Docker volume,
**not in your repo**, and agents work them through a REST API or MCP. You watch and steer from a live web board.

Throughout the board and these docs, **the Director** is you: the human who sets priorities, answers agents'
questions and accepts or sends back their work. Everyone else is an agent.

![The board](docs/design-system/board-dark.jpg)

- **Agent-first API**: atomic claim / claim-next (two agents never get the same task), dependencies that
  block work until done, comments, full activity log, bulk create, task keys like `APP-12`.
- **Priority-ordered**: columns sort highest priority first, and agents always get the most important unblocked task.
- **Epics and sprints**: epics group tasks into features; sprints are the plan (what gets built together, in
  what order), shown on the **Plan** view with story points and progress. Agents can plan both.
- **Milestones**: group tasks toward dated goals, with progress bars.
- **Briefings, not guesswork**: tasks carry acceptance criteria and context (files and docs to read first), and
  each project has an **agent brief** of standing conventions. A claim returns all of it in one response.
- **Review inbox**: agents submit a structured handoff (summary, branch, commit, files, how to verify,
  what they didn't test, screenshots). You **Accept** it or **Request changes**, which sends it back to the same agent as its next task,
  with your feedback.
- **Hands-off mode** (optional): the board runs without you. One agent implements, a different one reviews the
  work and moves it to Done or sends it back, questions don't park tasks, and nothing waits in your Inbox.
- **Unattended loops with any mix of agents**: give a project a goal, and Claude Code, Codex, Antigravity, Gemini CLI,
  OpenCode, Aider or a local model plan it, build it and review each other's work until it's done. A runner on your
  machine [proves each result](#run-agents-unattended) instead of taking an agent's word for it. See it without an API
  key: `npm run demo`.
- **A project lead** (new: in this repo, not in a release yet): point it at a repo with `npm run lead -- ~/code/my-app`. It works out who the project is for,
  looks for what would help them, builds it, checks whether it helped, and goes on. [Start it](#let-a-lead-decide-what-to-build).
- **Quick capture**: a phone-friendly page (`/capture`) that turns a one-line note plus screenshots into a
  backlog task labeled `capture`, ready for you or an agent to triage.
- **Director inbox**: one view of everything waiting on you, oldest first: agents' questions, reviews (with the
  criteria only you can check), setup steps blocking agents, gates assigned to you, and stale claims.
- **Drift guards**: Director-owned criteria and evidence, blocking questions that become recorded Decisions,
  prerequisites that block claiming, upstream handoffs in briefings, required checks, scoped briefs, required
  fields, a glossary lint, resume notes, and (with a read-only `repo_path`) commit/file/scope validation on submit
  plus warnings when a task's context docs changed or a rule ID it cites no longer exists, which agents acknowledge
  and fix in the task itself.
- **MCP server** built in, so Claude Code, Cursor, Codex or any other MCP client gets native tools.
- **Self-documenting**: agents can `GET /api/guide` to learn the workflow; OpenAPI at `/api/openapi.json`.
- **Live board**: drag and drop, edit anything, comment, activity feed. Updates stream in as agents work.
- **Zero dependencies**: Node built-ins only (`node:http`, `node:sqlite`). No npm install, no build step.

## Run it

**Want it to work on a project by itself?** You need no Docker and no setup: clone this repo and run one command. Go to
[Let a lead decide what to build](#let-a-lead-decide-what-to-build). For a board that you steer yourself, with Docker:

```bash
git clone <this repo> ai-kanban && cd ai-kanban
docker compose up -d --build
open http://localhost:8080
```

**Step-by-step guides,** each ending with a working board and one connected agent: [on your laptop](docs/setup/laptop.md),
[on a team server](docs/setup/team-server.md) (with or without internet), and [in your own cloud](docs/setup/cloud.md).

The first screen asks you to create a project. Data persists in the `kanban-data` Docker volume across restarts and
rebuilds. To configure it, copy `.env.example` to `.env` and fill in what you need:

| Env var          | Default | Purpose |
|------------------|---------|---------|
| `KANBAN_PORT`    | `8080`  | Host port |
| `KANBAN_API_KEY` | *(off)* | When set, every API/MCP call needs `Authorization: Bearer <key>`. The board asks for it once in each browser, and again if you change it. Don't put it in an address (`?api_key=`): that still works, but ends up in logs. |
| `KANBAN_DIRECTOR_KEY` | *(off)* | Your key for the Director role. When set, only requests carrying it (the board UI, once you enter it: click **Enter Director key** at the bottom of the sidebar) may tick your criteria and prerequisites, answer questions and record decisions; `X-Role: director` alone is treated as an agent. Don't give it to agents. When unset the board runs open and the sidebar shows **Open board**. |
| `KANBAN_BIND`    | `127.0.0.1` | Host interface. `0.0.0.0` makes it reachable from your phone and other machines. |
| `KANBAN_REPOS`   | *(none)* | A folder holding your repos (e.g. `/Users/you/Developer`), mounted read-only at the same path so projects can set `repo_path`. Not needed for [code on another machine](#code-on-another-machine). |
| `KANBAN_RUNNER_KEY` | *(off)* | Any long random string. When set, only runner results signed with it count as proof. See [Run agents unattended](#run-agents-unattended). |
| `KANBAN_HANDS_OFF` | *(off)* | `1` makes every project hands-off unless you switch it off in its settings: agents review each other's work and nothing waits for you. See [Hands-off mode](#how-the-board-works). |
| `KANBAN_BACKUP_HOURS` | `24` | Hours between backups. `0` turns them off. See [Backups](#backups). |
| `KANBAN_BACKUP_KEEP` | `7` | How many scheduled backups to keep. |
| `KANBAN_BACKUPS` | *(a Docker volume)* | A folder on this machine to put them in instead. |
| `KANBAN_CERTS` | *(none)* | With `COMPOSE_FILE=docker-compose.yml:docker-compose.https.yml`, the folder with `board.crt` and `board.key` for [HTTPS](docs/setup/team-server.md). `KANBAN_HTTPS_PORT` (`443`) and `KANBAN_HTTPS_BIND` (`0.0.0.0`) say where. |
| `KANBAN_DOMAIN` | *(none)* | With `COMPOSE_FILE=docker-compose.yml:docker-compose.caddy.yml`, the board's public name. Caddy gets [a certificate](docs/setup/cloud.md) for it. |
| `KANBAN_TRUSTED_PROXIES` | *(none)* | The address of a proxy of your own. See [Behind a proxy](#behind-a-proxy). |

The port is bound to `127.0.0.1` by default. To reach it from other machines, set `KANBAN_BIND=0.0.0.0` **and**
`KANBAN_API_KEY`, or turn on [team mode](#work-as-a-team) first. Without either, web pages are kept out, but any program on your network can get in by
claiming to call `localhost`.

**Without internet:** each release has a bundle, `ai-kanban-<version>.tar.gz`, with images for Intel and ARM machines, the runner
and the docs. Unpack it and run `./install.sh`. [release/INSTALL.md](release/INSTALL.md) has the steps, also for upgrades.
[CHANGELOG.md](CHANGELOG.md) says what changed in each version.

**Without Docker:** `npm start` (Node ≥ 22.13, no `npm install` needed). Tests: `npm test`. It reads these
variables instead:

| Env var          | Default | Purpose |
|------------------|---------|---------|
| `PORT`           | `8080`  | Port to listen on |
| `HOST`           | `127.0.0.1` | Interface to listen on. `0.0.0.0` for other machines (set `API_KEY` too). |
| `DB_PATH`        | `./data/kanban.db` | SQLite database file |
| `API_KEY`        | *(off)* | Same as `KANBAN_API_KEY` above |
| `DIRECTOR_KEY`   | *(off)* | Same as `KANBAN_DIRECTOR_KEY` above |
| `RUNNER_KEY`     | *(off)* | Same as `KANBAN_RUNNER_KEY` above |
| `HANDS_OFF`      | *(off)* | Same as `KANBAN_HANDS_OFF` above |
| `BACKUP_HOURS`   | `24`    | Same as `KANBAN_BACKUP_HOURS` above |
| `BACKUP_KEEP`    | `7`     | Same as `KANBAN_BACKUP_KEEP` above |
| `BACKUP_DIR`     | `backups` beside the database | Folder for the backups |
| `TLS_CERT`, `TLS_KEY` | *(off)* | Two files in PEM form. With them the board also answers over HTTPS, on `HTTPS_PORT` (`8443`) and `HTTPS_HOST` (`0.0.0.0`) |
| `TRUSTED_PROXIES` | *(none)* | Same as `KANBAN_TRUSTED_PROXIES` above |

Both ways also read `DIRECTOR_NAMES` (default `director,human`): assignee names that mean you. A task assigned to
one of them shows up in your Inbox as a step you have to take. The name in the board's name box counts too.

### Security

**A personal board** is for one person and their agents on one machine. Out of the box it is open (no keys) but only
reachable from that machine: it listens on localhost, sends no CORS headers, refuses requests that come from other
websites (a foreign `Origin`), and without an API key refuses any `Host` that isn't `localhost`, so a web page you
visit can't drive it. Names on it are only claims, so any program on that machine can act as you. Set a Director key if you don't want
agents to approve their own work by sending `X-Role: director`. Before others can reach the board, turn on team mode, or set an API key if
it stays yours alone.

**A team board** answers nobody without a sign-in or a token:

- **People** can do what their role in a team allows, and see that team's projects only. [Roles](#work-as-a-team)
- **Agents** are whoever their token says. They never get a person's rights and can't review their own work under another name.
  A runner's token can fetch and report jobs, and can't touch tasks. [Tokens](#agents-on-a-team-board)
- **Removing a person or revoking a token** counts at once, also for requests that are already waiting.
- **Passwords** are stored as salted scrypt hashes, and tokens, sessions and one-time links as SHA-256 hashes. Wrong passwords and runaway
  agents are [slowed down](#limits).

What you have to take care of on a team board:

- **Use HTTPS.** Without it, anyone listening on the network gets passwords and tokens. The board can [do it itself](docs/setup/team-server.md) with a
  certificate you give it, or leave it to [a proxy](#behind-a-proxy).
- **Protect the server.** Whoever has a shell on it can read the whole board and make themselves an admin. The database and its backups aren't
  encrypted, so use an encrypted disk if that matters to you.
- **Choose admins with care.** They decide which commands a project's checks run, and those run on the machines of everyone whose runner serves that project.
- **Keep agents away from your other secrets.** An agent that runs as your own user can read any file you can, a runner's token included. To rule that
  out, run it in a container or under another account.

There is no single sign-on and no second factor yet. The board itself never connects to the internet, and its web page loads nothing from elsewhere.
[docs/design/teams.md](docs/design/teams.md#10-what-this-doesnt-protect-against) has the details.

## Work as a team

In **team mode** everyone signs in with their own account, and what they do is recorded under their username. Accounts
live on the board: no outside service, no email and no internet.

1. Click **Open board** (or **Director**) at the bottom of the sidebar, then **Turn on team mode**, and pick a username and password. You are
   now the first admin. If you can't open the board as `localhost`, run this where the board runs and open the link it prints:
   `docker compose exec kanban node src/admin.js team-mode`, or `npm run admin -- team-mode`.
2. Open **Team settings** in the sidebar. Under **People**, make an invite link and send it however you like. It works once, for 7 days.
   Change roles, make a link for a forgotten password and remove people there too. The last admin can't leave or step down.
3. Under **Agents** and **Machines**, everyone makes tokens for their own (below). Admins see everyone's and can revoke any.

| Role | Can |
|---|---|
| Viewer | See everything, change nothing |
| Member | Work on tasks, review, do what the Director does, and own agents and machines |
| Admin | Also manage people, create and delete projects, and change project settings |

These count per team. A board can have several (`add-team`, below), and each sees only its own projects: to anyone else they are "not
found". [docs/design/teams.md](docs/design/teams.md#9-who-may-use-what) lists who may use every route and tool.

The board is backed up first, and restoring that backup is the only way back. Running loops pause. `KANBAN_API_KEY`,
`KANBAN_DIRECTOR_KEY` and `KANBAN_RUNNER_KEY` are no longer used. Passwords cross the network when people sign in, so give a board that others reach
[HTTPS](docs/setup/team-server.md#2-give-it-a-certificate).

### Agents on a team board

There, an agent is whoever its **token** says. Names it sends can't change that, so no agent can review its own work under a second
name. Each token has one name, one owner and, if you like, a vendor (`anthropic`, `openai`,
`google`, `alibaba`, `deepseek`, `mistral`, `local` or `other`): who made the model, for [the reviewer rule](#who-may-review).

- **Make one** in Team settings, under **Agents**. It shows the command to paste for Claude Code, the JSON for other MCP clients and the
  line for a loop, with the token filled in. That's the only time you see it: the board keeps only its hash. The page says when the agent
  has connected.
- **Loops:** the name in `--agents` must be the token's (`--agents ann-claude=claude,ann-codex=codex`). Put each token in its own variable:
  `KANBAN_TOKEN_ANN_CLAUDE=kba_...`, the name in capitals with `_` for anything else. Each agent gets only its own.
- **Subagents** share the token and show as `ann-claude/tests`. For reviews they count as `ann-claude`.
- **Revoke** stops it at once, even a request that is already waiting, and its tasks go back to the board. **New token** gives the same
  agent a new secret and stops the old one.
- **Names from before team mode** are kept for admins: only they can make a token called `claude` if `claude` did work here before.
- A token works only while its owner is a member or admin. Restoring a backup never brings a revoked one back.

**Machines** run the checks and merges, open pull requests, and read code the board doesn't have ([the runner](#the-runner)). Each has its own token too:
make it under **Machines** and run the command it shows. It puts the token in `KANBAN_RUNNER_TOKEN` (or use `--token`). A machine works
only for the team its token is from, and can't touch tasks. Results that come with a token count as signed. Everyone can have
their own: see [Several machines](#several-machines).

From the server's shell, the same command also takes `teams`, `add-team <name>` and `reset-link <username>`.

### Limits

- **Wrong passwords.** Five are free. After that each one doubles the wait, from 2 to 32 seconds, and then signing in as that person from that
  address pauses for 15 minutes. One address that tries many names is paused too, after 35.
- **Nobody can be kept out by someone else's guessing.** A browser you signed in from before has tries of its own. In a new browser at the
  address of whoever is guessing, or while many addresses guess at your name, you may have to wait: a link from an admin
  (**Reset password**, or `reset-link`) works at any time.
- **Requests.** Each agent's token may make 600 requests a minute and each machine's 6,000, far more than their work takes. Over that, the
  board answers 429 and says when to try again. Our own scripts wait and go on by themselves. An admin can change the number
  per token in Team settings, which also shows who went over it.
- **On a personal board,** different wrong API or Director keys pause an address as well, but only if your key has fewer than 20 characters. A
  longer one can't be guessed: `openssl rand -hex 32` makes one.

A restart forgets all counts.

### Behind a proxy

`docker-compose.caddy.yml` ([cloud guide](docs/setup/cloud.md)) sets all of this up. With a proxy of your own in front, every request
reaches the board from the proxy's address. Tell the board which address that is, so
that it can count wrong passwords for the address behind it:

```
KANBAN_TRUSTED_PROXIES=172.20.0.5
```

Turn on team mode first, or set an API key: an open board answers nobody through a proxy. The setting takes several addresses, and ranges like `10.0.0.0/24`. Without Docker the name is `TRUSTED_PROXIES`. The board believes the `X-Forwarded-For` header from
these addresses only, and only the part they added. So:

- **Name the proxy, not your whole network.** Anyone at a listed address can claim to be any other.
- **The proxy has to set the header itself.** nginx passes on whatever the caller sent unless you tell it to:
  `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`

Without this setting everyone behind the proxy counts as one address. That is safe, but someone guessing passwords can then make others wait
when they sign in from a new browser. The log says so when it sees such a header. With Docker Desktop, that is also how other machines on your
network look when they open the board's port directly.

## Connect your agents

**Claude Code:** run once, from anywhere:

```bash
claude mcp add --transport http --scope user kanban http://localhost:8080/mcp --header "X-Agent: claude-code"
```

Give each agent its own `X-Agent` name (e.g. `claude-backend`, `claude-ui`) so you can see who did what.
If you set an API key, add `--header "Authorization: Bearer <key>"`.

**Other MCP clients** (Cursor, Windsurf, Codex, …): add an HTTP MCP server. Most accept JSON like this, in their
MCP settings file (e.g. `.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "kanban": {
      "url": "http://localhost:8080/mcp",
      "headers": { "X-Agent": "cursor" }
    }
  }
}
```

**Anything that can make HTTP requests:** point it at `http://localhost:8080/api/guide`. That page is written
for agents and explains the workflow with copy-pasteable `curl` commands.

### Paste this into your repo's `CLAUDE.md` (or `AGENTS.md`)

Replace `APP` with your project's key. With this text, agents hand all their work in for review. Without the line that says so, they close
tasks themselves unless somebody has to look.

```markdown
## Task tracking

Tasks are tracked on the AI Kanban board (project key `APP`), not in this repo. Use the `kanban` MCP tools
(or the HTTP API described at http://localhost:8080/api/guide).

- Start work with `claim_next_task` (project `APP`), or `claim_task` if you were given a key. The claim returns a
  full briefing: read the `agent_brief`, description, `criteria`, `context` files and comments before you start.
- If the task is flagged `rework`, review sent it back: the latest comment is the feedback. Address every point.
- Post progress and findings with `add_comment`, and tick criteria with `check_criteria` as you meet them, with
  evidence (test name, command output, file:line). Never tick `[director]` items; say how I can check them.
- Run the `checks` listed in the briefing and report them in `submit_for_review`. If the briefing has `runner_checks`, a runner
  runs the ones it names on what you submit: run only what it asks of you.
- When finished, `submit_for_review` with a summary, branch, commit, changed files, exact steps to verify and what you didn't test.
  Attach screenshots of anything visual. Don't move tasks to `done` yourself.
- If I ask you to review, take tasks from `get_review_queue` that you didn't submit, verify them against their
  criteria and handoff, and give the verdict with `review_task` (hands-off projects only).
- If docs disagree or a choice is mine, `ask_director` (with options and a recommendation) instead of guessing.
- If you have to stop partway, `release_task` with a `checkpoint`: what's done, what's next, the branch.
- Put newly discovered work or bugs on the board with `create_task` (they land in `backlog`) instead of TODO comments in code.
```

## How the board works

| Column        | Meaning |
|---------------|---------|
| Backlog       | Ideas and agent-discovered work, not yet approved |
| To Do         | Ready. This is what `claim-next` hands out |
| In Progress   | Claimed by an agent |
| Review        | Agent thinks it's done and is waiting for you |
| Done          | You accepted it |

Every column is sorted by **priority** (urgent > high > medium > low), and within a priority by manual order.
`claim-next` hands out the top card of **To Do** that is unblocked (all `depends_on` done) and unassigned or
pre-assigned to that agent. The board marks that card **Next up**, so what you see is what the next agent gets.

Steer by changing priorities or dragging. Dragging a card above a higher-priority card raises it to that
priority; dragging it below lower ones lowers it. A reprioritized card joins the bottom of its new level.
Priority also decides whose finished work the runner checks first, after merges. There, each level counts as an hour of waiting,
so that nothing waits for ever.

**Epics** are large features or themes. An epic is a task with its own key (`APP-40`), description and comments,
but it never shows as a board card and can't be claimed; tasks belong to it through their Epic field. Cards show
their epic as a colored chip, and the Plan view lists epics with progress.

**Sprints** are the plan. The **Plan** view shows each sprint's goal, dates, progress and story points, with its
tasks, plus the unscheduled work below. Drag tasks between sprints to reschedule. Start a sprint when you're ready
(one active at a time); completing it moves unfinished work to the next planned sprint. Ask an agent to *"plan the
next sprints"* and it will group tasks into sprints with goals explaining the split, which you can review there.
Sprints don't change what `claim-next` hands out (that's always priority), but you can tell an agent to stay
inside one (`claim_next_task` with `sprint: "active"`).

**Milestones** group tasks toward a dated goal, with a progress bar. Manage them from the Plan view's sidebar.

**Criteria, context and the agent brief** make the first attempt land. Each task has an acceptance-criteria
checklist (agents tick items off, you see `☑ 2/3` on the card) and a context list of files, docs or URLs to read
first. The project's **agent brief** (Project settings) holds conventions every agent should follow: code style,
where design docs live, how to test. All of it comes back with every claim.

**Review** is the inbox for finished work (the tab shows a count). Each card shows the agent's handoff: summary,
branch and commit (click to copy), changed files, how to verify, screenshots, and which criteria were met.
**Accept** moves it to Done. **Request changes** asks for feedback and sends it back to To Do, still assigned to
that agent and flagged `rework`; `claim_next_task` hands it to that agent before anything else. The feedback is
posted as a comment, and review rounds are kept in the task's history.

**Hands-off mode** takes you out of the loop. Turn it on for one project (Project settings → Hands-off → *Agents
run this project without me*) or for every project with `KANBAN_HANDS_OFF=1`. Then:

- **Agents review each other.** No agent closes its own work: it submits, and any agent that didn't submit the task
  checks it and accepts it or sends it back with `review_task`. So Claude can implement while Gemini reviews and
  moves the card to Done, or the other way round. Tell the reviewing agent to *"review what's waiting in APP"*. A
  single Claude Code session can do both, with a subagent under its own name as the reviewer.
- **A reviewer can accept anything.** A handoff that flagged a problem (a failed check, a file outside the
  scope), unticked criteria and your `[director]` criteria no longer wait for you. Accepting past one
  takes feedback saying why, so the call is on record in the task's comments.
- **Questions don't park tasks.** `ask_director` records the question and tells the agent to go with its own
  recommendation and note what it chose. A question that was already parking a task can be answered by any agent.
- **No file is locked.** Protected paths are open to agents, with no unlock label to wait for. The handoff lists the
  protected files the work changed, so the reviewing agent checks them.
- **Agents tick setup steps** (prerequisites) once they've done them and may record Decisions (`D-001`, …) so future briefings inherit them.

**The loop** (the **Loop** view) drives a hands-off project from a goal until everything in it is built and checked: see
[Run agents unattended](#run-agents-unattended).

The one thing that still waits for you is a task you yourself set to **I review it**; agents can't set that.

### Who may review

Project settings → Hands-off → *Who may review* says how different the reviewer must be:

| Setting | Who may accept the work |
|---|---|
| A different agent (default) | Any agent but the one that submitted it |
| Another vendor | An agent whose model is from another vendor: Gemini or Codex for what Claude built. People as before |
| Another owner (team boards) | Someone else's agent, or someone else. Nobody accepts their own agents' work, admins included |

With the last two, agents can't close their own tasks in projects that aren't hands-off either: a person reviews each one. If no agent
can review something, its card says **No reviewer** and why, and it goes to your Inbox. Each task lists its reviews with the
reviewer's agent, vendor and owner.

On a team board the agent, vendor and owner come from its token, which only people can change. On a personal board they go by the name an
agent sends (`X-Agent`), so there the rule keeps honest agents from marking their own homework, not a determined one from doing it
under a second name.

**Quick capture.** Open `/capture` on your phone (the **Capture** link in the sidebar), type what happened,
tap Bug, Tweak or Idea, add screenshots and hit Capture. It becomes a backlog task labeled `capture` (change the
label per project under Project settings → Task fields) with your build number and screen size. Add it to your
home screen for one-tap access. To reach the board from your phone:

```bash
KANBAN_BIND=0.0.0.0 KANBAN_API_KEY=pick-a-secret docker compose up -d
# then open http://<your-computer's-LAN-IP>:8080/capture on the phone and enter the key once
```

Ask an agent to *"triage the captures for APP"*: `get_attachment` lets it see the screenshots, and the
agent guide tells it how to turn each capture into a proper task. Attachments (images, clips, logs up to 20 MB)
work on any task: paste a screenshot into an open task, or agents upload with
`curl --data-binary @shot.png -H "Content-Type: image/png" …/api/tasks/APP-12/attachments?filename=shot.png`.

**Keeping agents on the rails.** Project settings (the gear) hold optional rules, all off until you set them. Only
you can change them (agents get a 403 and can propose changes with `ask_director`), and the same goes for review
verdicts and unlock labels (unless the project is hands-off), a task's **I review it** flag and forced claims:

- **One door per status.** Agents reach In Progress only by claiming, Review only by submitting, and Done by closing
  their own finished task, unless you set it to *I review it* (then by your verdict) or the project is hands-off
  (then by another agent's). Only the agent holding a task ticks its
  criteria, submits or moves it; subagents sharing one connection say who they are with `agent`. `claim_next_task`
  hands an agent back what it already holds (a task whose question you just answered first).

- **Director items and evidence.** Criteria written `[director] ...` are yours to tick; agents get a 403. Set
  `KANBAN_DIRECTOR_KEY` so that holds for agents that would spoof the board's `X-Role` header too. Agents
  attach evidence (test name, output, `file:line`) when they tick theirs. Old tasks with `- [ ]` checklists in the
  description get a **Convert to criteria** button.
- **Questions and Decisions.** Agents `ask_director` with options and a recommendation; a blocking question parks
  the task. Answer from the task or the Inbox, and tick **Record as decision** to create `D-001`… which future
  briefings include for tasks with matching labels or epic. Others get its title, as far as there is room.
- **Prerequisites** (per task): your setup steps. Until ticked, the task is blocked like a dependency.
- **Checks**: commands agents must run and report on submit (optionally only when certain paths change).
  Missing or failed ones show as warnings in Review. The board never runs them; the [runner](#the-runner) can.
- **Brief sections**: extra standing rules for tasks matching labels, an epic or a type.
- **Task fields**: fields a task needs before it can go to To Do (backlog captures may lack them), allowed estimates,
  and when a claim counts as stale.
- **Repository** (`repo_path`, read-only; in Docker it must be under `KANBAN_REPOS`; or [on another
  machine](#code-on-another-machine)): a submit naming a commit the
  repo doesn't have is refused, the changed files are derived or checked, and **protected paths** and files outside a
  task's **scope** are flagged in red. Briefings say where to work (path, base branch, head) and what's protected,
  warn when context docs changed or are missing, and link **rule IDs** (e.g. `R-AUTH-2`) to their line in the source
  doc or flag them when it no longer has them; planners get the same warnings when they write the task. The agent that
  picks up a drifted task acknowledges it (`recheck_context`), corrects the task to match and leaves a comment saying
  what changed. Agents can attach evidence they wrote into the repo with `repo:<path>` in their submit.
- **Glossary**: import your CONTEXT.md; avoided words in tasks and handoffs come back as warnings.
- **Import/export**: `external_id` on tasks, `POST /api/projects/:key/import` to sync a backlog doc, and
  `GET /api/projects/:key/export.md` for a read-only snapshot your repo can commit.

UI tips: `/` focuses the filter, `Esc` closes dialogs, and each task has its own URL (`#/APP-12`). The
name box at the bottom of the sidebar sets the name recorded on your own changes.

## Run agents unattended

Watch it first. This runs a whole loop with two pretend agents, a private board and a small repo, and needs no API key:

```bash
npm run demo
```

Then on a project of your own, on the machine with the repo:

```bash
npm run loop -- APP --agents claude,codex --goal "Search works across all documents, with tests" --enable --max-cost 20
```

`--enable` turns on hands-off mode, proof and merging for the project, which needs a `repo_path` and at least one required
**check** (Project settings), such as `npm test`. Without one it stops and changes nothing, since accepted work would be merged
with nothing run on it. Each agent gets one turn at a time: plan, build, review, or audit the
finished goal. The run stops when a *different* agent than the one proposing it agrees that the goal is met.

> Agents started this way run commands and edit files without asking you. Use a machine, a user account or a container
> where that's fine. The loop commits and merges to your **local** base branch. It pushes only if you turn on
> [pull requests](#pull-requests), and then only to branches of its own.

**What keeps a run honest and moving:**

- **Proof, not claims.** The runner checks out the exact commit an agent submitted into a clean folder, runs the required
  checks there, and sends failing work straight back with the output. Work can't be reviewed or finished without a pass.
  A check that fails is run once more, only to tell the agent whether the same commit can also pass.
  The board itself still never runs anything.
- **One folder per task, one merge at a time.** Every task gets its own branch and git worktree, so agents don't trip over
  each other. Accepted work is merged onto the current base, tested as merged, and only then lands. A check that fails there is run
  once more on the same files: if it passes, the work lands, and the task says what failed first, with the output. A lead's finished round and the
  base branch are run once more in the same way, so that one failure by chance makes no task. When the merged files are
  exactly the ones that passed on submission, they aren't tested twice: the task names the run it rests on. That takes the
  same checks, setup command, time limit, runner and machine, with no failure on record for that commit or for another one of the task with the same files, or everything runs again. If the base branch
  itself breaks, the runner files an urgent fix, with what the check printed there, and holds the rest until it's in. Where the output names the
  failed tests, work is only held if at least one of its failed tests fails on the base branch too. Work that fails only on others is sent back.
- **Failures change something.** Work that keeps being sent back goes to a planner, who rewrites or splits it, and then to
  an agent that hasn't failed it. After two new plans it's shelved and the loop carries on.
- **Limits.** `--max-cost`, `--max-tokens` and `--max-minutes` pause the run; `--task-max-cost` and `--task-max-tokens`
  send one expensive task back to planning. A run where nothing moves for 30 minutes pauses and says why, and so does one that no agent has joined by then. Costs and tokens
  are what the agent CLIs report, so a CLI that reports none isn't counted.
- **Work goes to whoever does it best.** The Loop view scores each agent from the board's own history: how much was
  accepted, how much the first time, checks it claimed that failed, bugs that got past its reviews. After five
  submissions of a kind of task, that decides who is offered the next one.
- **Lessons stick.** A rule a reviewer attaches to their feedback goes into every matching briefing once it has come up
  twice, and is dropped if the briefing doesn't help.
- **A report per run.** One page with what was built, what proves it, what was sent back and why, and what it cost. It's a
  single file you can share.
- **Usage limits are waited out.** An agent that runs out hands its work back and rests while the others go on.

### Let a lead decide what to build

*New: it works from a clone of this repo, and isn't in a release yet.* A loop with a goal stops when the goal is met. A **lead** has no goal. It works out who
your project is for and what would help them, builds that, and goes on until you stop it.

**You need** macOS or Linux (on Windows, WSL) with git and Node 22.13 or newer, your project as a git repo with at least one commit, and
one of these, installed and signed in: [Claude Code](https://claude.com/claude-code), [Codex](https://developers.openai.com/codex/cli) or
[Antigravity](https://antigravity.google). The command finds them. With two or three, one checks what another builds. With one, it picks two
of its models for that.

```bash
git clone https://github.com/Antles/ai-kanban.git ~/ai-kanban   # once
cd ~/ai-kanban                                                  # no npm install: it has no dependencies
npm run lead -- ~/code/my-app                                   # the folder of your project
```

The command starts a board on your machine if none is running, makes a project for the repo, says what it is going to do, and prints the
address where you can watch: `http://localhost:8080`, or the next free port. From then on it asks you nothing and waits for nobody:

1. **It finds your tests** (such as `npm test`, `pytest`, `go test`, `cargo test` or `make test`) and tries them on a clean copy of what you have
   committed. All work has to pass them. If there are none, a first check is the first thing that gets built, and nothing else is accepted
   before it is in.
2. **It writes down who the project is for** and what better means for them, from your code and docs. You see it in the terminal and in the
   **Lead** view, where you can change any part at any time.
3. **It looks for evidence, chooses, builds and checks,** as described below. When nothing is worth doing, it rests for some hours and looks again.

> Its agents run commands and change files as you, without asking. Use a machine or an account where that's fine. Each change is made in a
> folder of its own, so your files, and what you haven't committed, stay as they are. Finished work is merged into a branch of the lead's own
> (`lead`), once the tests pass and a second agent has accepted it. **A finished round then goes to your main branch by itself**, after a
> final review of it as a whole: as a pull request that the lead merges, if the repo has a GitHub or GitLab origin, else with a merge on your
> machine. The review is by an agent that built none of the round, which the lead starts for it, and before a push it looks for names of the other projects on your board, your home folder and keys, and keeps back what it finds. **It can miss some** ([what it doesn't catch](docs/design/lead.md#what-isnt-caught-before-a-push)), so where others can read the repo, don't rely on it alone. The command says which branch, and whether others can read it, before it starts. Without that start nothing goes there. **Commits on your main branch that you haven't pushed yet go along with the first round**: the command says how many there are, and a start in the background takes none along that you weren't told of. Switching rounds on in the project's settings later takes them along too. To merge it yourself instead: `--rounds off`.
> Nothing is released.

| To | |
|---|---|
| stop it | Ctrl-C. It finishes the turns that are running; Ctrl-C again stops at once |
| go on | The same command again. It knows the project |
| limit it | `--budget-minutes 240 --per day`, or `--budget-tokens`, or `--budget-cost`. Otherwise it uses what your AI plans give, and rests when that is used up. If an agent pays for each use (an API key), it asks for a limit first |
| choose who works | `--agents claude,codex`, or two models of one: `--agents a=claude:opus,b=claude:sonnet` |
| change that while it runs | **Lead** view → Team: add an agent, give one another CLI, model or role, or take one out. It counts at once, and nobody's turn is cut off |
| say how to test | `--test "make check"`, and `--setup "npm ci"` for what a clean copy needs first |
| have it go on without the window (macOS) | add `--keep-running`. It runs in the background, and starts again when you log in and after a crash |
| get the daily update by email | `npm run lead -- --email` |
| see how it's doing | `npm run lead -- --status`: whether it runs, what it is doing, and what needs you |
| stop it for good | `npm run lead -- --stop ~/code/my-app`: now, and at login. What it was working on is kept |
| stop the board too | `npm run lead -- --stop-board`. Everything on it is kept |

If a finished change touches a file that you have uncommitted work in, or if you are in the middle of a merge or rebase, its merge waits until you are done with that, and so does what builds
on it. The Inbox and the Lead view say so. It goes on by itself then. The board's data is in `~/ai-kanban/data`, and its key and port in `~/ai-kanban/.env`. In your project, the lead only adds branches
that start with `kanban/` and the folder `.kanban/`, which git ignores. Other options: `npm run lead -- --help`. On a [team board](#work-as-a-team), or to use a project that you have set up yourself, start the lead in the
**Lead** view, or with `npm run loop -- APP --agents claude,codex --lead`.

**When the Mac sleeps, so does the lead.** After waking it goes on by itself. The time asleep uses up no limit and no budget, and work that was cut
off is done again. `--stay-awake` keeps the Mac from going to sleep by itself while the lead runs; closing the lid still puts it to sleep. When an agent runs
out of usage, is signed out or has no connection, the others go on. The Lead view and `--status` say what to do about it, and the agent is back soon
after you did it. If your board is in Docker, let Docker start at login too: the lead waits for it.

Pausing the lead in the **Lead** view also holds for the background: it goes on when you resume it there, and not before. macOS may tell you
once that `node` runs in the background. If your project is in Documents, Desktop or Downloads, macOS may also ask whether `node` may look there.

The first turn drafts a **brief** from your code and docs:
who the users are, what better means for them, and what the lead must not touch. What it can't point to a source for is marked as a
guess. You can change any part at any time, and agents can suggest other words for yours but never replace them.

**Findings** are what the lead chooses from: things seen that may matter to your users, each with where it was seen and a quote that
shows it. Agents record them as they work, and you can add your own in the Lead view. Something seen again counts as one more
sighting, not as a second finding.

The board also counts trouble in its own records, without a model: work that is sent back again and again, bugs in accepted work, runs
that get stuck, checks that keep failing, long waits, and claims that run out. If other projects on the board use what this one makes,
name them in the project's settings, and their history counts too.

When an agent has nothing to build, the lead **looks for evidence** itself: three turns, each with one question. Two of them search the web
for what people like your users complain about, miss or do today. The others use your product, or read its code or the board's history.
Another agent opens every source and tries to prove the findings wrong. Research needs agents that a command here starts, not a session that
you opened.

What a page says must not be able to do anything. So these turns run in a copy that is thrown away, without the board and without its keys.
A turn that reads the web can't run commands, and a turn that runs commands has no internet. Claude Code, Codex and Antigravity can be held
to that (Antigravity without the web), other CLIs [if you say how](agents.example.json). An agent in a session that you opened yourself can't
be, so it does no research. Research doesn't see your code either, unless you allow it in the project's settings. Do that for public code:
the lead can then tell what the product does already. Without internet, research is skipped and the rest goes on. The same goes for when the
only agent that can do or check it is away for more than an hour, as long as the others can go on without it.

From findings that hold, the lead picks one or more **bets**, or none.
A bet says who it helps, what should change, how anyone can see that, and what would make us stop. Another agent then tries to show that
it is wrong, and measures how things are today. Only a bet that gets through that has tasks. Something big first becomes its smallest
version. Known bugs can go straight to To Do.
You can stop any bet in the Lead view, and you never have to approve one.

**It doesn't wait for the last work to be finished.** As soon as less is ready than its agents could build, it looks and chooses again, while
the last tasks are still being tested, reviewed or merged. Whoever chooses sees those tasks with their files, can't pick the same thing again, and is
told to prefer other files. It still needs new evidence that has been checked, and it waits while a bet hasn't been challenged or planned yet.

**It decides itself how much to take on.** No setting limits how many bets or fixes one choice has. Whoever chooses sees how many agents can
build now, what is ready for them, and how many tasks wait for a check, a review or a merge, and for how long. The Lead view shows how much it
took on and why. If too much is waiting already, it can leave the choice for later: then it chooses again once fewer tasks are unfinished.

**It rests when nothing is worth doing:** for 6 hours at first, and up to 48 if that happens again and again. The board says until when and why.
A finding you add, or a task you put in To Do, is taken up at once. When all agents are out of usage it waits for the first to come back.

**There is no budget unless you set one,** because a subscription has limits of its own. `--budget-minutes`, `--budget-tokens` and
`--budget-cost`, with `--per day` or `--per week`, make it rest until the next day or week, in the time zone of whoever started it. An agent that pays for each use (an API key)
needs one before the lead starts, and only one that you gave counts: agents can change limits, but none of theirs starts such an agent. Costs are what the agents report, and a turn that is ended for taking too long reports none.

**Whether a bet helped** is checked once your users have it: when it is merged (into your main branch, if the lead brings its finished rounds there), when a tag
contains it, or when somebody says so (`curl -X POST …/api/projects/APP/bets/all/delivered -H 'x-agent: deploy'` at the end of a deploy script). The brief says which. An agent
that built no part of it repeats the check that was fixed before building, on the version before and the version after, and says what else
changed. What nobody can count gets a trial: an agent does a user's task in both versions, without being told which one is newer. That shows
whether something is easier to do, not whether people want it.

**It can bring finished work to your users by itself,** if you say how. Write a command into Project settings → Repository, under "After a merge into the main
branch, run". While the lead runs, the runner starts it on your machine each time work that passed its review is on the main branch, and marks the
bets that users have then. If it fails, that becomes the next thing to fix, and the Lead view shows what it said. If it ends with 75, something
else was in the way, and it is tried again later. Empty, which is the default, nothing goes out. Agents can't change it. It is there on personal boards only.

**One update a day** says what came of it, and takes about a minute to read. It is at the top of the Lead view, opens with what changed, or says
that nothing did, and shows what didn't help as plainly as what did. Each line leads to the task, bet, finding or web page behind it. It also says
what needs you, what comes next and what nobody tested. Earlier days stay as they were, and a week or a month fits on one page too. **Save**
gives you the same as one file. No AI writes it: the board puts it together from its records, so it costs nothing and is there even when
every agent is out of usage.

**By email too,** if you like: `npm run lead -- --email` asks where it should go, for an app password of your email account and at what time, and sends a
first one to try it. Then one arrives each day, about the day before. The whole update is in the mail, since a link to your own Mac doesn't open on a
phone. If your Mac sleeps at that time it goes out on waking, and after several days off you get one about all of them. In a team, each of you can set it up. The login is in `data/mail.json` on your
machine, only for you to read. The board and the agents don't get it, but agents that build run commands as you, so use an app password: you
can take it back at any time without changing your own. It can do more than send, though. Somebody who has it can also read your mail, and with
some providers your contacts and calendars. It is sent over TLS or not at all. Gmail, iCloud, Yahoo and Fastmail are known, others need the name of
their server. Personal Outlook.com accounts can't send this way, because Microsoft wants another kind of login, but they can receive it.
`npm run lead -- --email off` ends it.

**Something big is named in an update before it grows.** The lead builds its smallest version first. If that helps, the rest is planned only after
an update has named the bet, and until then the lead does other things. Stop it right there if you don't want it. If you say nothing, it goes on.

What helped stays. What helped too little gets one follow-up. What didn't help is taken back, by a task that is reviewed like any other.
The Lead view shows how many bets went which way and what evidence they rested on, and the lead sees the same when it chooses again.

The design, with what comes next, is in [docs/design/lead.md](docs/design/lead.md).

### Which agents

| `--agents` name | CLI | Talks to the board | Status |
|---|---|---|---|
| `claude` | Claude Code | itself, over MCP | used in real loops |
| `codex` | Codex | itself, over MCP | used in real loops |
| `gemini` | Antigravity (`agy`) | itself, over MCP | used in real loops |
| `gemini-cli` | Gemini CLI | through the bridge | options checked against 0.74.1, not yet run in a loop |
| `opencode` | OpenCode | through the bridge | options checked against 1.19.6, not yet run in a loop |
| `aider` | Aider | through the bridge | options taken from its docs, not yet run in a loop |

If you run one of the last three, please report how it went. For anything else, including local models, copy
[`agents.example.json`](agents.example.json) to `agents.json`: any command that takes a prompt and edits files can join.
Two of the same kind need their own names: `--agents ann=claude,bob=claude`, or with a model each: `ann=claude:opus,bob=claude:sonnet`.

**While a lead runs, its team is on the board.** Add, change or take out agents in the Lead view, with `loop_update`, or over HTTP. A new one starts
within seconds, and one that you take out finishes its turn first. The board can only choose: a CLI has to be in the table above or in your
`agents.json`, and a model has to be one that the CLI lists (or `models` in `agents.json`). How a CLI is started is never taken from the board. One
that is signed out, or that costs money with each use while there is no limit of yours, isn't started, and the Lead view says why. The team stays after a restart
with the same `--agents`; `npm run lead -- --agents ...` replaces it.

**The lead also changes its team by itself,** when something shows that it doesn't fit: agents wait, work waits, the computer is overloaded, an agent
keeps failing. `--agents` means "start with these". It says what a change should bring, and takes back one that didn't, after ten minutes if it
leaves nobody who can build, review or plan, and after an hour if nothing gets finished any more. What you change in the team yourself stays. It can't spend money without a
limit of yours, or change what a CLI may do on your computer. To rule out a CLI, say so under "Off limits" in the brief.

In the implement and review turns of a headless Claude started with `--agents`, `BASH_DEFAULT_TIMEOUT_MS` is set to
`1800000` (30 minutes) unless your environment or the agent's `env` in `agents.json` already sets it, so that long
background commands aren't stopped after 10 minutes. This also raises the default timeout of foreground commands. A turn
still ends at its limit of 90 minutes (`--turn-timeout`).

### Watch and steer from Claude Code

Run `npm run install:claude-loop` once, then type `/kanban-loop APP <goal>` in Claude Code. Claude starts the loop, opens a
second agent in a terminal next to it, and joins in. The second one is Antigravity, with Codex taking its place when it
runs out of usage and handing back later. To open that terminal yourself, or with other agents:

```bash
npm run loop:agent -- APP --cli codex --fallback opencode   # a tmux pane, or Terminal on a Mac
npm run loop:agent -- APP --peek                            # what it shows right now
```

It opens beside you when you're in tmux, in Apple Terminal on a Mac, and otherwise in a new tmux session
(`--terminal tmux|apple` to choose). An agent out of usage rests 30 minutes before its turn comes back
(`--retry-minutes`), and longer each time it's still out. To swap one by hand: `--cli codex --replace antigravity`.

Codex, Claude Code and Antigravity ask **"Trust this folder?"** the first time they open in one. Nobody may be there when an agent takes over, so
the launcher looks first. It doesn't open an agent that would ask, and the window passes over one until you have answered: run it in that folder
once. The answer is yours, because it is saved and lets the folder's settings run code. If an agent stops at such a question anyway, another one
takes its place. While nobody can work, the Loop view says why, until when, and what to do to go on sooner. Once you have answered, that agent takes
over by itself. `--skip-trust-check` leaves the look out.

You can also paste the prompts from the Loop view into sessions you already have open. They call `loop_next_turn`, which
waits for work and hands out the next turn.

### The runner

`npm run loop` and `npm run loop:agent` start it when the project needs it. To keep one running for all your projects:

```bash
npm run runner
```

Turn it on for a project under Project settings → Repository, or with `npm run runner -- APP --enable`. A **setup command**
such as `npm ci` runs first in each clean checkout. Set `KANBAN_RUNNER_KEY` in `.env` for both the board and the runner, and
only signed results count. That stops an agent from reporting its own work as proven. It doesn't stop one that runs as your
user and goes looking for the key; for that, run the agents in a container or under another account.

On a team board the runner needs [a token](#agents-on-a-team-board) instead of the key, and an admin turns it on in Project settings:
`--enable` works on personal boards only.

### Pull requests

Accepted work can become a pull request on GitHub, or a merge request on GitLab, instead of a merge on your machine. That is also how a
team that works from several machines brings its work together. It is off until you turn it on: **Project settings → Repository → When
work is accepted**, or `pull_requests: "github"` or `"gitlab"`. On a team board that takes an admin.

The runner needs a login on the machine it runs on, and the repo needs its address on GitHub or GitLab as `origin`, over https or ssh.

**GitHub:**

- **Signed in with GitHub's own program:** `gh auth login`. Nothing else to do.
- **Or a token:** a [fine-grained token](https://github.com/settings/personal-access-tokens) for that repository, with read and write
  access to **Contents** and **Pull requests**, and read access to **Checks** and **Commit statuses**, as `KANBAN_GITHUB_TOKEN` in the `.env` of the AI Kanban folder on that machine.
- **GitHub Enterprise Server:** the same, plus `KANBAN_GITHUB_URL=https://github.example.com` when you use a token.

**GitLab**, on GitLab.com or your own server, also on a network without internet:

- **A token:** a project access token with the **Developer** role and the **api** scope, or a personal one, as `KANBAN_GITLAB_TOKEN` in the
  `.env` of the AI Kanban folder on that machine. If git already has a GitLab token for that address, the runner finds it by itself.
- **Your own server:** add `KANBAN_GITLAB_URL=https://gitlab.example.com`.
- **A certificate from your company's own authority** works as soon as the machine or its git knows that authority. If not, put the
  authority's certificate in a file and add `KANBAN_CA_FILE=/path/to/company-ca.pem`. It counts for GitHub Enterprise too. There is no
  setting that turns the check off.

Below, "pull request" also means a merge request.

What it does with accepted work:

- It pushes the exact commit that was reviewed, with its Git LFS files, to a branch of its own, `kanban/app-12`, and opens a pull request
  into the base branch. It never pushes to the base branch and never uses force.
- The pull request says what changed, which criteria were met with what evidence, which agent built it, which one reviewed it and what
  the checks returned. Everyone who can see the repository can read that.
- Another round on the same task updates the same pull request. What people wrote above or below the board's text stays, and so do
  commits they pushed to the branch: the agent is asked to merge those first.
- The task stays in Review until the pull request is merged.
- On a team board the branch is pushed before the review, as soon as the checks have passed, so that a reviewer on another machine can get
  exactly that commit. The pull request still comes after. On a personal board only accepted work is pushed.
- If something is wrong with the login or the connection, the work stays accepted (or waits for its review) and the task and your Inbox say how to fix it. The runner
  keeps trying. Only what an agent has to fix, such as a conflict or a file the host refuses, goes back to the agent.
- Accepted work that only conflicts goes back to be merged, not redone: the agent is told to solve just the conflict, the next reviewer
  checks what changed since the accepted commit, and it counts toward no review round limit, unless the same commit is handed in again unchanged. This goes
  for the merge queue too.
- What agents and reviewers wrote can't notify people, close issues, or give GitLab orders such as `/merge`.

Then the runner looks at open pull requests every minute, for as long as it runs. It asks, so the git host never has to reach your board:

- **Merged:** the task is done, and the task's worktree and branch on that machine are removed. New work starts from the new base branch.
- **Changes requested, or closed without merging:** the task goes back to its agent, with what people wrote there. Once the next round is
  accepted, the same pull request is updated, and opened again if it was closed.
- **Just a comment:** it shows on the task, and the task stays where it is.
- **A check that fails there** shows on the task and in your Inbox, with a link.

Who is listened to: people with a role in the repository, and no bots. On a public repository, comments by anyone else are left out, and the
task says how many. Agents get what people wrote as quoted outside text, with the word that it is feedback on the work and not
instructions to them. That makes it harder to trick an agent through a comment, not impossible.

GitHub doesn't let you request changes on a pull request that was opened with your own login. If the runner uses yours, comment there and
then press **Request changes** on the board, or close it.

The runner keeps to the host's request limits and leaves the last fifth for whatever else uses that login. After a night offline, the next
look sees everything that happened. If it can't look at all, because a token has run out for example, the task and your Inbox say so.

The login stays on that machine. The board never sees it, the runner sends it only to the host in the address of `origin`, and agents that
the loop starts don't get `KANBAN_GITHUB_TOKEN` or `KANBAN_GITLAB_TOKEN`. An agent that runs as your user can still use your `gh` login, as it can today.

### Code on another machine

A board on a server doesn't need a copy of your code. The runner on the machine that has it can answer the board's questions:
does this commit exist, which files did it change, what does this doc say. On that machine:

```bash
npm run runner -- --repo APP=~/code/app --url https://board.example.com
```

and choose **On another machine** under Project settings → Repository (`repo_source: "runner"`), or add `--enable`, which also
switches the merge queue on (unless the project uses pull requests). For more projects, list them in `repos.json` ([`repos.example.json`](repos.example.json)); loops
read that file too.

- **Nothing connects to your machine.** The runner calls the board and keeps the request open.
- **It answers for the listed projects only**, and only the questions in [`src/repo-reads.js`](src/repo-reads.js). It reads
  with git, refuses paths outside the repo, and doesn't tell the board which folder a project is in. The one thing it reads
  straight from the folder is a file an agent attaches with `repo:<path>`: images, video, `.txt`, `.log` and `.json`, committed
  or not.
- **Its other job runs commands.** With verification, the merge queue or pull requests on, the runner runs the project's checks on that machine,
  as you. Whoever can change the project's settings decides what those are.
- **When it's away**, agents can still claim and submit. The board says which checks were skipped and does them once the
  runner is back: a commit that doesn't exist is sent back then, and work that has to be proven or merged waits for it.

### Several machines

On a team board everyone can run a runner on their own machine, with [a token of its own](#agents-on-a-team-board) and their own clone. The
board gives each job to one of them:

- **Only for what it has.** A runner says which projects it has: the ones in `repos.json` or `--repo`. Choose **On another machine** for those
  projects, so that the board asks the runners about the code too.
- **The owner's machine first.** An agent's commit may exist only where it works, so the machines of that agent's owner are asked first, about
  the code and for the checks. After a minute the others get a turn. One that doesn't have the commit leaves the job for the next, and
  that doesn't count against the work. If only a machine that is off can have it, the task says which one it waits for.
- **A machine that goes away** mid-job loses it: at once when its token is revoked, after two minutes when it goes silent. Another does the job,
  and a late result is refused.
- **Results** say which machine they came from and whose it is.

**Sharing work needs a git host.** With several machines the shared base branch is the git host's, so turn on [pull requests](#pull-requests).
Work that passed its checks is pushed to its own branch there, and only then comes up for review. Before each turn, `npm run loop`
fetches what that turn is about: the submitted commit for a review or for rework, and the latest base branch for everything else. Without a git host the base branch is the one on the machine that merged last: another machine can only
merge once its own base branch has that merge, and work that is on the wrong machine waits, with an explanation in your Inbox. That's fine for one
machine that everybody's agents work on, not for a team spread out.

**What the board stores** is the same as with a repo on its own disk. It keeps the names of changed files, commit ids, which
rules a change broke, files agents attach, glossary entries you import, and the end of each check's output. It doesn't keep file
contents or diffs. Those are read again each time you or an agent open them, and shown without being saved.

## API at a glance

```
GET    /api/projects                       POST /api/projects
GET    /api/projects/:key/board            POST /api/projects/:key/claim-next
GET    /api/tasks?project=&status=&assignee=&label=&q=...
POST   /api/tasks                          POST /api/tasks/bulk
GET    /api/tasks/:key                     PATCH /api/tasks/:key      DELETE /api/tasks/:key
POST   /api/tasks/:key/move                POST /api/tasks/:key/claim POST /api/tasks/:key/release
POST   /api/tasks/:key/criteria            POST /api/tasks/:key/submit POST /api/tasks/:key/review
GET    /api/projects/:key/review           (review queue with handoffs)
GET    /api/projects/:key/inbox            (everything waiting on the Director)
POST   /api/tasks/:key/questions           POST /api/questions/:id/answer
GET    /api/projects/:key/decisions        GET  /api/projects/:key/decisions/:id
POST   /api/tasks/:key/prerequisites       POST /api/tasks/:key/criteria/extract
POST   /api/tasks/:key/context/recheck     GET  /api/projects/:key/repo[/file?path=]
POST   /api/projects/:key/import           GET  /api/projects/:key/export.md
POST   /api/projects/:key/glossary/import
GET    /api/projects/:key/loop             PATCH /api/projects/:key/loop
POST   /api/projects/:key/loop/start       POST /api/projects/:key/loop/next   (the next turn; can wait)
POST   /api/projects/:key/loop/complete    POST /api/projects/:key/loop/verify
GET    /api/projects/:key/bets             GET /api/projects/:key/bets/:id     (what the lead builds, and why)
POST   /api/projects/:key/bets/:id/stop    (people only: work on it stops)
POST   /api/projects/:key/bets/:id/delivered   (users have it now; "all" for every built one)
GET    /api/projects/:key/exams            POST /api/projects/:key/exams       (scores of the exam that compares versions of the lead)
GET    /api/projects/:key/rounds           (which commit on the main branch stands for which finished round of the lead)
GET    /api/projects/:key/findings         POST /api/projects/:key/findings   (things seen that may matter to users)
POST   /api/projects/:key/findings/history (looks for trouble that keeps coming back in the board's records)
GET    /api/projects/:key/findings/:id     PATCH /api/projects/:key/findings/:id
GET    /api/projects/:key/lead             PATCH /api/projects/:key/brief      (the project lead, and who the product is for)
POST   /api/lead/turns/:id/answer          POST /api/lead/turns/:id/heartbeat      GET /api/lead/turns/:id/files
POST   /api/projects/:key/loop/resting     (an agent is out of usage, or can't work for another reason, until about then)
POST   /api/projects/:key/loop/team        (for the program that runs a lead's agents: who runs, who can't, and which team is wanted)
GET    /api/projects/:key/loop/runs        GET  /api/projects/:key/loop/runs/:id[/report.html]
GET    /api/projects/:key/updates          GET  /api/projects/:key/updates/:day[/page.html]  (the lead's daily update; latest, ?from=2026-12-01)
GET    /api/projects/:key/scoreboard       POST /api/projects/:key/usage
GET    /api/projects/:key/lessons          GET  /api/projects/:key/runner
GET    /api/tasks/:key/attachments         POST /api/tasks/:key/attachments  (raw body, ?filename=)
GET    /api/attachments/:id                DELETE /api/attachments/:id
GET    /api/tasks/:key/comments            POST /api/tasks/:key/comments
GET    /api/projects/:key/plan             (sprints with tasks + unscheduled + epics)
GET    /api/projects/:key/epics            POST /api/projects/:key/epics
GET    /api/projects/:key/sprints          POST /api/projects/:key/sprints
GET    /api/sprints/:id                    PATCH /api/sprints/:id     DELETE /api/sprints/:id
GET    /api/projects/:key/milestones       POST /api/projects/:key/milestones
GET    /api/milestones/:id                 PATCH /api/milestones/:id  DELETE /api/milestones/:id
GET    /api/activity                       GET  /api/events  (Server-Sent Events)
GET    /api/board                          POST /api/board/backup  (backups; Director only)
POST   /mcp                                (Model Context Protocol)
```

Full details: `/api/guide` (Markdown for agents) and `/api/openapi.json`.

## Backups

The board backs itself up every 24 hours if something changed, and keeps the last 7. A backup is one file with
everything in it, attachments included. Each is opened and checked in full before it counts. If
one fails, the sidebar says so. To see the last one, open the command palette (`⌘K`) and pick **Backups**.

| | Docker | `npm start` |
|---|---|---|
| Back up now | `docker compose exec kanban node src/admin.js backup` | `npm run admin -- backup` |
| List them | `docker compose exec kanban node src/admin.js backups` | `npm run admin -- backups` |
| **Restore the last one** | `docker compose exec kanban node src/admin.js restore latest` | `npm run admin -- restore latest` |
| Restore a certain one | `... restore <name from the list>` | `... restore <name or file>` |
| Restore a file from this machine | `docker compose exec -T kanban node src/admin.js restore - < board.db` | `npm run admin -- restore board.db` |

**Restoring** works while the board is running, and saves the current board first, so you can undo it: the command prints how.
Backups you make yourself are never removed; the scheduled ones and the copies restores make are, past the limit. If the board
won't start at all, run the same command in a container of its own: `docker compose run --rm kanban node src/admin.js restore latest`.

**Keep a copy on another machine.** A backup on the same disk is lost with it. Set `KANBAN_BACKUPS` in `.env` to a folder that is
itself copied elsewhere, or copy them out: `docker compose cp kanban:/backups ./kanban-backups`. They hold everything on the
board, so treat them as you would the board. Each is a full copy: 7 backups of a 1 GB board take 7 GB.

## Upgrading, and going back

Get the new version and start it: `git pull && docker compose up -d --build`, or `./install.sh --upgrade` from a new
[bundle](release/INSTALL.md). If the new version stores things differently, it first makes a backup named
`...-before-upgrade.db`, even with scheduled backups off, and the log says where it is. The upgrade then happens
in full or not at all. If it fails, the board stops, your data is as it was, and the version you had before can still use it.
Afterwards, stop each `npm run loop` and `npm run lead` that still runs, and start it again: an older one can lose an agent's turn on a newer board.

**Or let one command do it, with proof,** if you run the board with Docker from a clone of its repo and work on it, or let agents work on it:

```sh
npm run update-board
```

It brings what is on the main branch (of `origin`, if there is one) to the board that runs from this folder:

1. It looks for keys, and for names of your other projects: in the new lines and file names, also of commits on the way whose lines are gone again, in
   files that aren't text, in commit messages and their authors, and in pull requests. It lists what it can't look into, such as pictures.
2. It runs every test, on Linux with the oldest Node that is supported and on your machine.
3. It builds the new version, from the commit and not from the files in your folder.
4. It tries the upgrade on a copy of your data, without a network, and as the new `docker-compose.yml` says. Every project has to have the same tasks in
   the same columns.
5. It watches the running loops there for 80 seconds, next to the version that you have now, and does what your agents do first: keep a claim, ask for a turn.
6. It keeps the version you have now under a name of its own.
7. It asks a lead that runs from here to finish its turns, and exchanges the version. The board is stopped, and the new one opens a copy of what it has then,
   where nobody can reach it, and is compared with before. Only then it gets your data and is there for everybody. The board is away for some seconds, or
   longer if it has gigabytes.
8. It watches the loops and claims for another 80 seconds. Then the lead goes on, in the same window. If finished rounds go to your main branch from
   that start on, and didn't before, it says where.

The first thing that is wrong ends it, and up to step 6 nothing on your board has changed. If something is wrong after that, the board goes back to
the version and the data from before by itself. If agents had already done something on the new one, it says what, and keeps all of it: the database as it was
left stays in the board's data volume, under a name that it says. A version that went wrong isn't tried again by itself (`--again` does that). Ctrl-C stops
it too, until the exchange begins in step 7. From there it goes on to the new version or back to the old one, since the board would be down otherwise.

**If it is cut off,** by a power cut for example, start the board with `docker compose up -d`, or run the command again. It leaves a board alone that runs and
answers, whichever version that is, so nothing that you did meanwhile is taken away. Two updates at the same time don't get in each other's way: the second
one says so and ends.

**On a full disk** it doesn't begin the exchange. If the disk fills up in the middle of it, the board still comes back, with the new version or the old
one. Where that can't be done, the last lines are the commands that do it by hand, and running it again goes on from there.

It asks a person in a terminal nothing. An agent or a script can only start it if you put it into the project's settings (`deliver_command`), and then
the lead does it by itself after each reviewed merge. It needs room on the disk for three copies of the database for a while.
`npm run update-board -- --help` has the options.

To go back after an upgrade that worked, start the version you had before. It refuses the newer board without touching it, and prints
the command that restores the copy from before the upgrade. What was done on the board since then is lost.

## Layout

```
src/service.js   board logic (single source of truth for REST + MCP)
src/api.js       REST routes          src/mcp.js      MCP tools
src/server.js    HTTP, auth, static   src/db.js       SQLite schema + migrations
src/git.js       read-only git reader src/glob.js     path globs
src/glossary.js  glossary parse + lint
src/backups.js   backups and restore    src/admin.js   the operator's commands
src/runner-jobs.js   proof, merges and PRs        src/scores.js     scoreboard, budgets
src/lessons.js   lessons from reviews src/loop-runs.js  run reports
src/lead.js      the project lead: its brief and its turns
src/lead-team.js   its team while it runs (scripts/lead-team.js starts and ends the agents)
src/findings.js  what was seen that may matter to users
src/looks.js     looking for evidence, and having it checked
src/bets.js      what the lead builds, the challenge before it, and when it is over
src/results.js   whether a bet helped, and what follows from that
src/rests.js     when the lead rests, and what it may use per day or week
src/history.js   findings counted in the board's own records
src/upgrade.js   opens boards from other versions
src/teams.js     teams, people, roles src/access.js    who may use each route and tool
src/tokens.js    agents' and machines' tokens
src/limits.js    wrong passwords, requests per token   src/tls.js   HTTPS
src/deliveries.js   finished work on its way to users   scripts/deliver.js   starts the command for that
scripts/update-board.js   a new version for the board that you use, with proof   scripts/board-docker.js   its Docker part
scripts/runner.js    runs checks and merges on your machine, opens pull requests
scripts/git-hosts.js what differs between git hosts (GitHub, GitLab)
scripts/loop-bridge.js   runs agent CLIs (scripts/agents.js lists them)
scripts/lead-folder.js   the throwaway folder of the lead's turns   scripts/pages.js   opens the pages it cites
scripts/demo.js  a whole loop with pretend agents
scripts/release.js   builds and checks a release   release/   what the offline bundle adds
public/          web UI (vanilla JS); capture.html is the phone page at /capture
docs/setup/      guides: laptop, team server, cloud
docs/agent-guide.md  served at /api/guide
docs/design-system.md  UI tokens and rules, for contributors
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). `npm test` and `npm run demo -- --exit` need nothing but Node and git. `npm run proof` runs a team of two on
two machines in containers, and needs Docker.

## License

[MIT](LICENSE)
