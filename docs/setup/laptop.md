# Set up AI Kanban on your laptop

For one person and their agents. Takes about 5 minutes and ends with a running board and one connected agent.

**You need** git, and either Docker with its compose plugin (Docker Desktop has it) or Node 22.13 or newer. The commands are for a macOS or Linux
terminal; on Windows, use WSL.

## 1. Start the board

```bash
git clone https://github.com/Antles/ai-kanban.git ~/ai-kanban
cd ~/ai-kanban
docker compose up -d --build
```

Without Docker, run `npm start` in place of the last line. There is nothing to install first. The board then runs until you close that terminal, so
use a second one for the rest.

Give it a few seconds, then check that it answers:

```bash
curl http://localhost:8080/api/health
```

It says `{"ok":true,...}`. If port 8080 is taken, put `KANBAN_PORT=8090` in a file named `.env` in that folder and start it again (without Docker:
`PORT=8090 npm start`), and use 8090 below.

## 2. Make a project

Open <http://localhost:8080>. The first screen asks for a short key, such as `APP`, and a name. Leave the rest empty for now. Tasks are then called
`APP-1`, `APP-2` and so on.

The repo path can wait. With it the board checks what agents hand in against your code. With Docker the board sees none of your folders until you name one:
put `KANBAN_REPOS=` and the folder that holds your repos (such as `/Users/you/code`) in `.env` in `~/ai-kanban`, and run `docker compose up -d`. Then
give the project the full path of its repo under Project settings → Repository. Without Docker there is nothing to set.

Under **To Do**, click **Add a task**, type what you want done and press Enter. To Do is where agents look for work. They leave the Backlog alone.

## 3. Connect an agent

**Claude Code:** run this once, in any folder:

```bash
claude mcp add --transport http --scope user kanban http://localhost:8080/mcp --header "X-Agent: claude-code"
claude mcp list
```

The list says `kanban: ... ✔ Connected`. The name after `X-Agent:` is what the board calls this agent.

**Cursor, Codex and other MCP clients** take the same address and header in their settings file. The form most of them use:

```json
{ "mcpServers": { "kanban": { "url": "http://localhost:8080/mcp", "headers": { "X-Agent": "cursor" } } } }
```

**Any other agent** that runs on this machine and can make web requests: tell it to read <http://localhost:8080/api/guide> first, and which name to
use (it sends that as `X-Agent`).

Now start your agent in your project's folder and tell it:

> Claim the next task of project APP on the kanban board, do it, and submit it for review.

(with your project's key).

The task moves to **In Progress** under the agent's name while you watch, and then to your **Inbox**. Open it there and choose **Accept** or **Request
changes**.

To have it use the board without being told, add the text under [Paste this into your repo's
CLAUDE.md](../../README.md#paste-this-into-your-repos-claudemd-or-agentsmd) to your repo.

## What is where

| | |
|---|---|
| **The board stores** | Projects, tasks, comments, decisions, the files you attach, who did what, and the last lines of each check's output. With Docker it is in the volume `ai-kanban_kanban-data`, and the backups in `ai-kanban_kanban-backups`. Otherwise both are in `data/` in the board's folder. |
| **Stays outside the board** | Your code, your git login and your agents' logins. In Docker the board can't see your code until you [name its folder](#2-make-a-project); it only ever reads it. |
| **Connects to the internet** | Not the board, nor its web page. `docker compose up --build` downloads Node and git once, from Docker Hub and Alpine Linux. Your agents connect to whoever runs their model. |

Only this machine can reach the board. On it, any program can do what you can on the board, agents included. If agents shouldn't accept their own
work, put `KANBAN_DIRECTOR_KEY=` and a long random string in `.env`, start the board again, and click **Enter Director key** at the bottom of the
sidebar (without Docker the name is `DIRECTOR_KEY`, and it goes before `npm start`). More under [Security](../../README.md#security).

## Later

- **Backups** are made every day by themselves. [Restoring one](../../README.md#backups) is one command.
- **Stop and start,** in `~/ai-kanban`: `docker compose down`, and `docker compose up -d`. Your board is still there. (`docker compose down --volumes`
  deletes it, backups included.) Without Docker: Ctrl+C, and `npm start`.
- **Upgrade:** `git pull && docker compose up -d --build`. Without Docker: stop it, `git pull`, and start it. It makes a backup first if it has to
  change how things are stored.
- **Let a lead work on a project by itself:** `npm run lead -- ~/code/my-app` in the board's folder. It makes the project too, so you can skip steps
  2 and 3. [What it does](../../README.md#let-a-lead-decide-what-to-build). With `--keep-running` it goes on without a window and after a restart
  (macOS). Then also let Docker start at login: Docker Desktop, Settings, General. `npm run lead -- --email`
  sends you its daily update.
- **Let agents work on their own** and check each other: [Run agents unattended](../../README.md#run-agents-unattended).
- **Work with others:** move to a [team server](team-server.md) or [your own cloud](cloud.md). A backup of this board can be restored there.
