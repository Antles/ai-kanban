# Contributing

Thanks for helping. You need Node 22.13 or newer and git. There is nothing to install and no build step.

```bash
npm test                 # everything, about two to five minutes on 10 processors, depending on what else runs
npm run demo             # a whole loop with pretend agents, no API keys; watch it on the board
npm run demo -- --exit   # the same at full speed, checked, as CI runs it
npm run proof            # a team of two on two machines, in containers; needs Docker and openssl, about five minutes
DB_PATH=/tmp/dev.db PORT=8081 npm run dev   # a board of your own, restarted when you save
```

`npm run proof` is version 1 in one run: the board's image, two people's machines, somebody from another team and a git host, each in a
container, on a network with no way out. On the way it revokes an agent, kills a runner and the board, and moves the board to a fresh
machine. It prints what it checked and removes its containers. `-- --keep` leaves them, to look around. CI runs it too.

Its git host is a small stand-in that speaks GitLab's API. To use a real GitLab, put it on an *internal* Docker network with an empty
project and two people who may merge there, and pass a file about it with `-- --git-host gitlab.json`:

```json
{ "network": "gitlab-net", "url": "https://gitlab.test", "origin": "https://gitlab.test/acme/app.git", "ca": "/path/to/its-ca.pem",
  "tokens": { "ann": "glpat-…", "bob": "glpat-…" } }
```

## Ground rules

- **No dependencies.** Node built-ins on the server, plain ES modules in the browser. That is what makes the board
  safe to clone and run, so a pull request that adds a package needs a very good reason.
- **The board never runs anything.** It reads git, and that's all. Commands (checks, merges, agents) belong to the
  scripts on the user's machine: `scripts/runner.js` and `scripts/loop-bridge.js`.
- **Nothing in a loop waits for a person.** When agents get stuck, the board replans, reroutes, shelves or pauses with
  a reason. Don't add a step that needs someone to click.
- **Logic goes in `src/service.js`** or a module it owns. `src/api.js` and `src/mcp.js` only translate, so REST and MCP
  can't drift apart. A public method that writes opens exactly one `this.tx(...)`; helpers never open one.
- **Tool descriptions are paid for on every agent turn.** `test/tool-descriptions.test.js` caps their size.
- **The UI uses the tokens** in [docs/design-system.md](docs/design-system.md); tests fail on raw colors and sizes.
- **A migration that has shipped never changes.** Append a new one to `src/db.js`. Upgrades run them all in one transaction, after a
  backup, and `test/safe-upgrade.test.js` tries them on a board from every published version.
- **Every behavior has a test.** Bug fixes start with a test that fails.

## Adding an agent CLI

If it can take a prompt on the command line and edit files, it needs no code: try it in `agents.json`
([example](agents.example.json)). To make it built in, add an entry to `BUILTIN_AGENTS` in `scripts/agents.js`:

1. Start with `protocol: 'text'`: the bridge talks to the board and the agent only answers. Use `mcp` when the CLI
   can load an MCP server from its command line or add one with a command.
2. If it can print token counts, add a parser to `OUTPUT_PARSERS`, so budgets and the scoreboard see it.
3. Add its usage-limit message to a test if the shared patterns miss it.
4. Say in the pull request which version you ran it with, and what one real turn printed.

## Releasing

Every change that people should know about adds a line to the newest entry in `CHANGELOG.md`, and says under **Upgrading** if
anything needs doing. To release:

1. Set `version` in `package.json` and make sure `CHANGELOG.md` has a `## <version>` entry with an `### Upgrading` part.
2. Try it here (needs Docker, a few minutes): `npm run release -- images && npm run release -- bundle && npm run release -- check`.
   The last one installs the bundle, upgrades it and uses it inside a container with networking off.
3. If the version before this one has no saved board in `test/boards`, make it from a checkout of its tag:
   `node scripts/saved-board.js <checkout> test/boards/v<version>.db.gz`. The tests upgrade every saved board, and fail if one is missing.
4. Push the tag, `v<version>`. The Release workflow builds and checks both kinds of image and the bundle, pushes the images to
   `ghcr.io` and leaves a **draft** release with the bundle, its contents and the checksums.
5. Read the draft and publish it. The first time only, also make the `ai-kanban` package public in the repository's Packages.

To rehearse without publishing, run the Release workflow by hand from the Actions tab.

## Where things are

| Path | What |
|---|---|
| `src/service.js` | Board rules, the loop's turns |
| `src/news.js` | What the holder of a task has read of it, and what others changed since. Whatever answers a holder's call on its task passes `changed_by_others` on, since each change is said once |
| `src/access.js` | Who may use each route and tool on a team board. A new one needs a row there and in `docs/design/teams.md`, or the server doesn't start |
| `src/runner-jobs.js`, `scripts/runner.js` | Proof and merges: the queue on the board, the work on the host |
| `src/teams.js` | Teams, people and their roles; the design is in `docs/design/teams.md` |
| `src/lead.js`, `src/looks.js`, `src/findings.js`, `src/history.js`, `src/bets.js`, `src/results.js`, `src/rests.js`, `src/calendar.js`, `src/updates.js`, `src/update-page.js`, `src/mails.js`, `public/lead.js`, `public/findings.js`, `public/bets.js`, `public/updates.js` | The project lead: its brief, its turns, how it looks for evidence, what was found, what the board's own records show, the bets it builds, whether they helped, when it rests, and its daily update, also by email (sent by `scripts/mailer.js` and `scripts/smtp.js`). The design is in `docs/design/lead.md` |
| `src/scores.js`, `src/lessons.js`, `src/loop-runs.js` | Scoreboard and routing, lessons, run reports |
| `scripts/loop-bridge.js`, `scripts/loop-worker.js` | Runs agent CLIs one turn at a time |
| `scripts/lead.js`, `scripts/find-checks.js` | The one command that starts a lead on a repo, and how it finds the repo's tests |
| `src/awake.js`, `scripts/awake.js` | Time asleep doesn't count. Compare times with `awake.since`, and end a program with `afterAwake`, whenever something runs out because nobody was heard |
| `scripts/processes.js`, `scripts/files.js` | Finding a process again that was written down, and files that are written whole or not at all. Never end a process by its number alone |
| `scripts/at-login.js`, `scripts/turn-note.js` | A lead that starts at login (launchd), and what it was doing when it was killed. The tests use `test/fake-launchctl.js` and never the real launchd |
| `scripts/lead-exam.js`, `scripts/exam-board.js`, `scripts/exam-review.js` | The exam that scores versions of the lead on frozen cases ([how it works](docs/design/lead.md#15-the-exam-is-this-version-of-the-lead-better-than-the-last-one)). A change in the last two makes it another exam. Never make it in the same round as a change of what it judges |
| `scripts/agents.js`, `scripts/text-protocol.js` | Which CLIs, and how the ones without MCP take part |
| `scripts/lead-folder.js`, `scripts/pages.js` | Where the lead's turns run, and how the pages they cite get there. What each CLI is held to is `limits` in `scripts/agents.js`: when you change it, try the real CLI with a prompt that asks it to get out |
| `scripts/release.js`, `release/`, `.github/workflows/release.yml` | Releases and the offline bundle |
| `scripts/launch-gemini-loop.js`, `scripts/loop-agent-runner.js` | The visible side window (tmux or Terminal) |

Report security problems privately through the repository's Security tab, not in an issue.
