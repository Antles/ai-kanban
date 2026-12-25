# Changelog

Each version says what changed and whether you need to do anything when you upgrade. Versions follow
[semantic versioning](https://semver.org): only a new first number can need work from you.

## Not released yet

### New

- **An agent is told when its task changes while it works on it.** When somebody else changes the criteria, description or scope, or writes a
  comment, the next call of the agent that holds the task says so in `changed_by_others`, once, with the new text. Ticking a criterion that was
  reworded, and submitting or closing with changes the agent hasn't been told about, are refused once with that list. The task's page says
  while the agent doesn't know yet (`changes_unread_by`). An agent that only answers in text can't be told. If the wording of the criteria, the
  description or the scope changed, its work goes back to To Do with a note of what changed, and that doesn't count as a failed try. Comments and
  ticks go to the reviewer with the work. A script that sends heartbeats for an agent should send `by_program: true`, or it uses the news up.
  An agent's own comments are no news to it. On a team board, neither are those under its token's name to a subagent (`token/name`).
- **Several checks at once.** The runner, also the one that `npm run lead` and `npm run loop` start, finds out by itself how many checks to
  run side by side: more when work waits and the computer has room, fewer when the load gets high, checks get slow, or one fails beside
  others and passes alone. The log, the Loop view and the activity say how many and why. Merges still go one at a time and run their checks
  with nothing beside them, and accepted work gets its turn before new submissions. Nothing for you to do. To fix the number, use `--checks <n>`, or
  `--concurrency <n>` with `npm run runner`, which did one at a time until now.
- **A check that fails beside others is no verdict.** Two of them may want the same port, or the computer has too much to do. So all checks of
  that job run again with nothing beside them, and only that counts: for a submission, a merge and the base branch. If a check passes then,
  nothing runs beside that project's checks for an hour, and twice as long each time it happens again, up to a day. The reviewer and the
  activity are told (`failed_beside_others` in `verification.checks`), and the merge runs the checks again. The runner only knows what it runs
  itself: a check that you or an agent start by hand at the same time can still be in its way, and so can a second runner for the same project
  on this computer. Two jobs that make or remove their
  checkouts at the same moment no longer hand each other's work back. Update the runner with the board.
- **A merge conflict costs less.** Accepted work that only conflicts with the base branch goes back with the accepted commit and the
  files: the agent solves the conflict and nothing that wasn't asked for since, and the next reviewer checks what changed since that commit. It counts toward no
  review round limit and is no finding about work sent back. The check before a pull request reads `.gitattributes` from the base branch
  (git 2.41 or newer), so that `merge=union` and the like hold there too. Update the runner with the board.
- A merge no longer runs the checks again when the merged files are exactly the ones that passed when the work was submitted: same checks, same
  setup command, same time limit, same runner on the same machine, nothing beside them, and no check that ever failed on that commit (whether on
  submission or at a merge, also if the project's checks were others then). The task says which run it rests on (`merge.proven_by`: job and commit). If any of that differs or isn't known, everything runs
  as before. Update the runner with the board. A runner tells the board an id of its machine (hashed), one of its own kept in its work folder, and
  its check time limit; where the system has no machine id (many containers), everything runs as before. The runner's environment isn't compared:
  if you restart a runner with different environment variables, change the setup command or the checks (or pass a different `--check-timeout`)
  if the checks must run again. A check that passes only by chance (without having failed on that commit before), or that reads git history,
  gets no second run.
- Long briefings reach Claude Code agents in the tool's answer, not as a file: `claim_task`, `claim_next_task`, `claim_review` and
  `loop_next_turn` declare a limit of 100,000 characters (Claude Code's own is 50,000). Nothing for you to do; an agent that is already
  connected gets it when it reconnects.
- Submitting work that changed page files, without a picture of your own on the task, now returns a warning that starts "If this changes
  what people see": look at the page and attach a picture, or say why not. It goes once you attach one, and nothing is blocked. In a
  loop, the reviewer of such work is asked to judge the look from the submitter's images.
- The history files that a lead gets say, on each task's last `submitted` line, how many page files its handoff lists (`page_files`) and
  how many images its submitter attached (`images`). Older tasks have the numbers too.
- **The project lead, first steps.** A loop can run as a lead: without a goal, from a brief that says who the product is for. An agent
  drafts the brief from the code and docs, another one checks it, and you can change any part in the new Lead view. Agents never
  replace what you wrote. It needs two agents. Loops with a goal work as before.
- Briefings say who a task is for, in projects that have a brief.
- **Findings:** things seen that may matter to users, with where they were seen and what shows it. Agents record them with `add_finding`,
  and are shown the closest ones there are, so the same thing seen twice is counted and not written down twice.
- **Findings from the board's own history,** by fixed rules and without a model: tasks sent back again and again, bugs in accepted work,
  stuck runs, checks that keep failing, long waits and claims that run out. The setting `user_projects` names projects whose agents use
  what this one makes, so that their history counts too. It is empty by default.
- **Bets:** from checked findings the lead picks what to build, or nothing. Each says who it helps, what should change and
  how anyone can see that. Another agent challenges it and measures how things are today before any task exists. Known bugs can go straight
  to To Do. You can stop a bet at any time.

- **The lead doesn't wait for the last work to be finished.** It used to choose only with To Do, In Progress and Review empty, so one slow test
  run kept every agent waiting. Now it looks and chooses again as soon as less is ready than its agents could build. It sees what is still
  being built, checked or merged, with the files, and can't choose that again. Nothing for you to do, but it uses more of your AI plans in the
  same time: set a budget if you don't want that. When all work waits for you, it isn't paused as stuck (`stuck_minutes`) while one of its
  agents still looks for evidence, chooses or challenges.
- **Not ready yet: one command that brings a new version to your board, with proof.** `npm run update-board` only says so for now and changes nothing, since a cut-off
  update could lose work. It is for a board that runs with Docker from a clone. It looks for keys
  and names of your other projects in what is new, runs every test on Linux and here, and tries the upgrade on a copy of your data without a
  network. Then it lets the lead finish its turns, exchanges the version and compares loops and claims with before. The board is away for a few seconds. If
  something is wrong afterwards, it goes back by itself and says what agents had done meanwhile. README, "Upgrading, and going back".
- **The lead can bring finished work to your users by itself,** after each reviewed merge into the main branch: write the command for that into Project settings,
  under Repository (`deliver_command`). What fails becomes the next bug to fix. It is off until you do, agents can't switch it on, and it is there on
  personal boards only.
- **The lead decides how much it takes on.** There is no fixed number of bets or known bugs any more. It sees how many agents can build and how
  long work has waited for a check, a review or a merge, and says how much it takes on and why. The Lead view shows that. When too much is
  waiting, it can leave a choice for later, and chooses again once as few tasks are unfinished as it said, or half of them if it gave no
  number. It deals with a finding once: a choice with a bet and a fix on the same one is refused.
- **The lead looks for evidence:** on the web, by using the product, in its code and in the board's history. Another agent checks every finding
  before the lead chooses. These turns run in a copy that is thrown away, without the board, its keys or a way to push. One that reads the
  web can't run commands, and one that runs commands has no internet. Research needs agents that the bridge starts (`npm run loop`). The
  setting `research_sees_code`, off by default, lets it have the code at hand. `look_turns` in the loop's config says how often it looks.
- **Whether a bet helped** is checked once users have it (merged, tagged or delivered, as the brief says), by an agent that didn't build it. It
  repeats the check on the version before and after, and has to say what else changed. For what can't be counted, an agent tries both versions
  without knowing which is newer. What didn't help is taken back by a task that is reviewed like any other. The lead sees which kinds of
  evidence led to bets that helped.
- Who checks a finding says which finished task brought the fault in, and the fix carries that (`caused_by`).
- In `agents.json`, `limits` says how to hold a CLI of your own to that. Without it, the CLI gets none of the lead's turns.
- **The lead goes on for weeks.** `npm run loop -- APP --agents claude,codex --lead` starts it, and joins it again after a restart. With nothing
  worth doing it rests, 6 to 48 hours, and says until when and why. A new finding or task is taken up at once. `--budget-minutes`,
  `--budget-tokens` and `--budget-cost` with `--per day` or `week` limit what it uses. An agent that pays for each use needs such a cap, and
  rests if somebody takes it away later.
- `npm run loop` refuses an option that it doesn't know, one without its value, and a limit that isn't a plain number. It used to go on without: `--max-cost '$5'` and `--max-cost=5`
  meant no limit. It also notices when the `--` before the options is missing, since npm keeps them for itself then.
- Closing the window of `npm run loop` stops its agents and hands their work back, as Ctrl-C twice does.
- The board knows when an agent that the bridge runs is out of usage, and until about when. The bridge reads the time from the CLI's own message.
- **One command starts the lead on any repo:** `npm run lead -- ~/code/my-app`. It starts a board if none is running, makes the project, finds the
  agents that are signed in and the repo's tests, says what is going to happen, and goes. The same command goes on where it was.
- **A first check comes first.** In a project without a check that has to pass, a lead has one made before anything else is accepted. The agent
  hands in the command with the work (`first_check`), the runner tries it on that commit, and once it is merged all work has to pass it.
- `--agents` takes a model: `ann=claude:opus,bob=claude:sonnet`.
- **The lead runs day after day.** `npm run lead -- ~/code/my-app --keep-running` has it go on in the background, and start again at login and after
  a crash (macOS). `--status` shows each lead and what needs you, `--stop` ends one for good, and `--stay-awake` keeps the Mac from going to sleep by itself.
- **Time asleep doesn't count.** When the machine slept, no agent loses its claim or its turn for having been silent, and no time limit or budget in
  minutes is used up. Nor does the time in which the board was off. Work that sleep cut off starts again soon after the machine is awake.
- **An agent that can't work rests, and the others go on:** when its sign-in ran out, when there is no connection, or when its CLI is gone. The Lead view
  says what to do. Its work goes back without counting as a failed try, and it is back soon after somebody put it right.
- **One update a day from the lead,** at the top of the Lead view and as one file: what changed, whether it helped, what went wrong, what needs you, what
  comes next and what nobody tested. It takes about a minute, and each line leads to what it rests on. The board makes it from its records, without a model.
- **The daily update by email,** through your own account: `npm run lead -- --email` sets it up, `--email off` ends it. Off by default. Your runner sends it, over TLS
  only, and the login stays on your machine.
- **The rest of a big bet waits until an update has named it,** so that you can stop it first. Nothing waits for an answer.
- A handoff has a field for what wasn't tested (`untested`). The reviewer, the run report and the daily update show it.
- **A check that fails on submitted work runs once more,** on the same commit in a new checkout. The work goes back either way, and its agent reads whether
  the second run passed: that can be chance, or a fault that only shows sometimes. The activity feed says it too. Not after a check that timed
  out or a setup command that failed, and not for merges. An older runner works as before, without the second run.
- When verification is on and a runner is online, the agent that builds is told which checks the runner will run on its commit (`runner_checks`
  in the briefing and in the turn's instructions) and asked to run only the tests that cover its change, plus any optional checks the runner
  doesn't run. Without a runner online, or with verification off, nothing changes.

### Fixed

- Accepted work that is taken back to To Do while its merge waits or runs its checks no longer lands.
- Rework no longer keeps an idle agent waiting while the agent that built it is busy with other work or can't work (out of usage, signed out,
  offline, etc.). In a loop of fresh-process workers the idle agent takes it over at once; for an author running in an open session (which
  still holds the context), the rework stays pinned for 10 minutes of awake time first, and the wait reason says how long and why. Rework of
  an agent that has no `implement` role in the loop, or has left it, is handed over at once. Takeover only happens when another agent would
  remain who may review it (excluding earlier builders), and the turn carries `rework_from` naming the previous author, branch, commit and
  handoff, and what sent the work back last: a reviewer, the runner, or people on the git host. When a task has more than one builder,
  earlier builders leave its review to an independent reviewer only while one can work, has been seen recently, and for up to 10 minutes of
  awake time. Meanwhile nobody leaves that review to an earlier builder for being from another vendor.
- A loop with a goal was paused as "No agent has joined" after it was resumed, while a reviewer held a review or an agent was auditing
  the completion, and when every agent reported that it was out of usage before one asked for a turn. It waits now: for a review as long
  as its claim holds, for an audit up to 90 minutes, and for an agent that is out until `stuck_minutes` after it said it would be back.
- A check or an agent that was stopped at its time limit could leave something running that it had just started, or get to its next command
  before it ended. It is now stopped as a whole, and the runner looks whether all of it is gone and tries again if not. If something can't be
  ended, the check's output says what and why; for an agent, the log of `npm run loop` does.
- A task whose scope names one file, such as `LOG.md`, was warned that it is protected because another file name is, such as `AGENTS.md`
  or `KICKOFF*.md`. A scope of a whole folder is still warned, since the folder could hold a file of that name.
- The loop window no longer swaps out an agent that is waiting on the board. Some CLIs fold repeated `loop_next_turn` calls into one
  line, so the screen barely changes. It now takes a still screen and no such call for `--stall-minutes`.
- A loop started again right after it was stopped had no runner for up to two minutes, because the board still counted the old one. A
  runner that is stopped now says so. One that is killed still counts as online for 90 seconds.
- Text that a git host doesn't show, on the line that opens a block of code, no longer reaches agents with a pull request's comments.
  Nor do link definitions (`[//]: # (like this)`), which are often used as hidden comments. A link that uses one keeps its text.
  Nor do footnotes that nothing refers to, cells of a table beyond the width of its header, `<? ?>` and `<! >`, or a comment after what only
  looks like a block of code. What is in code stays, and so does `<!--` inside a line without an end, since people see it.
- A merge that would touch a file somebody has uncommitted work in now waits for that person, and the board says so. Before, the work was sent back
  after five tries as if something were wrong with it. A file that git ignores isn't written over any more either. Moving your work away
  is enough for the merge to go on.
- A merge that puts a file or a link in place of a submodule deleted the submodule's folder, with ignored files in it such as an `.env`, and
  with commits that were never pushed if its `.git` folder was in there. Now it waits, and the board says what is in there and what to do.
- A merge waits while somebody is in the middle of a merge or rebase of the base branch. One that was cut off, or that finds another runner merging,
  doesn't count as a failed try, and the lock of a runner that was killed holds nobody up any more.
- With pull requests: when one was merged shortly before the next round of its task was accepted, the board never heard that it was. Now the
  task says so. When it was merged with that round in it already, the task is done, instead of getting an empty pull request.
- Restarting the board, for one to update it, could take the task from an agent that had worked for longer than `claim_ttl_minutes` without
  writing on the board. Another one then did the same work again.
- An agent that waited for long tests or a render lost its task after `claim_ttl_minutes`, and heard of it only when it handed the work in. It can
  now keep its claim with one call: `heartbeat` with `minutes`, up to 240. If a claim ran out anyway, ticking a criterion or submitting claims the
  task again, as long as nobody took or moved it. Otherwise the error says who has it and since when, or that it was changed.
- The window of `npm run loop:agent` no longer hangs when an agent asks whether to trust the folder. The launcher says so before the loop starts,
  with what to do. An agent that would ask is passed over until you have answered, and one that asks anyway loses its seat to one that can work.
  While nobody can work, because the others are out of usage for instance, the Loop view says why and what would help, and whoever can start first
  goes first. Codex's question about updates is left out in that window, which hung in the same way.
- `npm run loop` runs a runner whenever none does, also later on. Started right after another one had stopped, it took that one to be still
  there, and nothing was checked or merged from then on.
- Stopping `npm run loop` while an agent works no longer counts against the task. Three times used to send it back to be planned again.
- A merge into a folder where you work could lose something of yours in a few rare cases. What you had staged stays as it is now, also if your
  git is set to `merge.autoStash` or has `mergeOptions` for the branch. An ignored or staged file whose name the merge needs for a folder, or
  whose folder becomes a file, holds the merge up, and the board says so. On a Mac that includes names that differ only in upper and lower case.
- On a Mac, a merge that only changes the case of a file's name (`Readme.md` to `README.md`) waited forever.
- One Ctrl-C in `npm run runner` or `npm run loop` counted as two, since npm passes it on as well, and so it stopped at once.
- With runners on several machines: a merge could go on without one that had landed before it, when that one had been queued first. A runner
  whose token was revoked, or whose job was given to another machine, could still land its merge.
- A reviewer that `npm run loop` starts, in a folder with uncommitted files or newer commits, read those instead of the submitted work. It now
  reviews a copy of the submitted commit.
- With pull requests, the check before a loop ends looked at the base branch as last fetched when the git host couldn't be reached. It waits now.
- When the answer to a new task got lost on the way, `npm run loop` made the planned task a second time.
- The short answers of the MCP tools left out what the runner still has to do. Accepting work that waits to be merged looked as if nothing
  had happened. `submit_for_review` now says where the checks are (`verification`), and `review_task` where the merge or pull request is (`merge`).
- With `KANBAN_DIRECTOR_KEY`, `DIRECTOR_KEY` or `RUNNER_KEY` exported in the shell that a loop or the runner was started from, agents could
  see it, and with the Director key act as you. These keys and `API_KEY` are no longer passed on to agents. An agent gets the board's key in
  `KANBAN_API_KEY`, as before. If one of them used `API_KEY` for something else, put it in that agent's `env` in `agents.json`.
- On a personal board, any agent could delete a sprint or a milestone over HTTP. Only you can now, from the board, as it was on team boards already.
  Agents get a 403 that tells them to ask you. They still create, fill, start and complete sprints, and create and close milestones.
- The token counts of Antigravity showed no fresh input.
- The check before a loop ends left out the checks that depend on paths. It now runs those for what the loop's tasks changed.
- The scoreboard counted any task that came from another as an escaped bug. Only bugs count now, and it shows "—" when no bug says where
  it came from.
- "Try again now" did nothing in the task window.
- After a change from the merge queue to pull requests, work that still waited was merged here. It becomes a pull request now.
- A job that had moved to another machine was shown on the old one, and the activity feed didn't say which machine checked the base branch.
- Joining a team with an account you had left an empty page when it failed.
- A turn of Antigravity that ended with an empty answer, as after a refused command, could pass as done.
- `npm run loop -- APP --enable` started agents on a project without a required check, so accepted work was merged with nothing run on it. It
  stops now and changes nothing. Add a check in the project's settings first.
- A loop that no agent joined stayed "running" for good. It pauses after `stuck_minutes` now and says why.
- With Docker and no `KANBAN_REPOS`, a correct repo path was refused as one that "does not exist". The message now says to set it.
- `npm start` with its port taken ended in a stack trace. It says how to choose another port.
- When git itself failed, a submit was told that its commit or branch doesn't exist. It now says that git couldn't be asked, and why.
- When the same check failed on three tasks, the board wrote a lesson that told every agent to run that whole check before it submits. Where
  a runner checks the work, the turn says the opposite, so there the lesson isn't written any more, and one from before reaches no briefing.
  Where the runner only merges, it is written as before, but a check that passed when it was run again, that failed only beside other
  checks, or that fails on the base branch too, no longer counts towards it. For the last two, update the runner with the board.

### Upgrading

For the lead, update the board too (`docker compose up -d --build`). With an older one, `npm run lead` says so and starts nothing.

**After updating the board, stop every `npm run loop` and `npm run lead` that still runs, and start it again** with the same command as before. A lead
with `--keep-running` is stopped with `npm run lead -- --stop <folder>`. The new board tells agents when somebody changes their task or comments on
it, and a loop or lead that still runs from before can't handle that:

- An agent that only answers in text can lose a turn. The board refuses its finished work once, because of a change or a comment that it hasn't
  been told about. The old loop then gives up instead of handing the work in again. The work stays on its branch, and the task goes back to
  To Do for another turn.
- Other agents hear of changes to their task only when a new turn starts, as before: the old loop asks for their news in their place, and drops it.

## 1.0.0

The first release.

### New

- **Backups.** The board backs itself up every 24 hours if something changed, checks each copy and keeps the last 7. One command
  restores one. The sidebar says so when a backup fails.
- **Safe upgrades.** The board is backed up before an upgrade changes how it stores things. A failed upgrade leaves everything as it
  was, and a board that a newer version has used is refused instead of damaged.
- **Team mode.** Turn a personal board into one where everyone signs in. Admins invite people and reset passwords with one-time links,
  without email or the internet. A personal board works as before.
- **Agent tokens.** On a team board an agent's name comes from its token, so it can't review its own work under another name. Tokens
  belong to a person, are shown once, and stop at once when revoked. The activity log says whose agent did what.
- **Team settings.** One place for the people, agents and machines of a team. A new agent comes with the command to paste for Claude Code
  and the JSON for other clients, and the page says when it has connected. The board leaves out the buttons your role can't use.
- **Machines.** On a team board each runner has its own token. It works for that team only and can't touch tasks.
- **Roles.** Viewers look, members work, and admins also run projects and people. A team sees only its own projects, everywhere: lists,
  search, activity, live updates, files and exports. Another team's are "not found".
- **Who may review.** A project can ask for a reviewer from another vendor, or on a team board from another owner. If nobody can
  review something, its card and your Inbox say so. Each task lists its reviews with the reviewer's agent, vendor and owner.
- **Several machines.** Everyone on a team can run the checks on their own machine. Each job goes to one machine that has the project and the
  commit, the agent's owner's first. If a machine goes away, another takes over. Results say which machine they came from and whose it is.
  A loop fetches what each turn is about, so a review, rework or the final audit never looks at an old copy.
- **A board that goes away for a while** costs no work. Agents and machines wait for it, and what a finished turn did is handed in once it is
  back, also when it was restored on another server.
- **Pull requests.** Accepted work can become a pull request on GitHub, or a merge request on GitLab, with the summary, the evidence for
  each criterion, the review and the checks. Another round updates the same one. Off until you turn it on, per project. The runner pushes
  to a branch per task, never to the base branch and never with force, and the login never leaves its machine. If it can't push, the task
  says how to fix that. On a team board the branch is pushed before the review, so that a reviewer on another machine gets exactly that commit.
- **What happens to a pull request comes back.** Merged there means done here. If somebody requests changes or closes it, the task goes back
  to its agent with what they wrote, marked as outside text. Checks that fail there show on the task and in the Inbox, with a link. The
  runner asks every minute, within the host's request limits, so the git host never has to reach the board.
- **Setup guides** for [a laptop](docs/setup/laptop.md), [a team server](docs/setup/team-server.md) with or without internet, and
  [your own cloud](docs/setup/cloud.md).
- **HTTPS.** Give the board a certificate and it answers over HTTPS itself, with nothing else to install. It notices a renewed one by itself. For a server on
  the internet, `docker-compose.caddy.yml` puts Caddy in front, which gets a certificate for you. Until there is a sign-in or an API key, a board
  tells nobody who comes in either way anything but its version.
- **Limits.** Wrong passwords slow down and then pause, without letting whoever guesses keep the real person out. Each token has a number of
  requests a minute (600 for an agent, 6,000 for a machine), so one agent stuck in a loop can't take the board down for everyone. Admins
  change it in Team settings. Behind a proxy, set `KANBAN_TRUSTED_PROXIES`.
- **The board needs no copy of the code.** A project's code can stay on your machine: the runner there answers the board's questions
  about it. It answers only for the projects you list, and nothing has to be able to reach your machine. When no runner is
  connected, agents can still claim and submit, and the board catches up on the checks later. `repo_path` works as before.
- **Keys stay out of addresses.** The board no longer puts your API key in web addresses or keeps it in the browser's storage. It is
  traded for a cookie. `?api_key=` still works on personal boards, with a warning in the log; team boards refuse it.
- **`npm run proof`** runs all of this: two people on two machines, a board and a git host, in containers without internet.
- **Releases.** Images for Intel and ARM machines, and a bundle that installs without the internet.
- **The version** shows at the bottom of the sidebar and in `/api/health`.

### Fixed

- An agent could release a task straight to Done in a project where the runner has to prove the work first. Releasing now follows the
  same rules as moving it there.
- On an empty board, **+ Task** opened a field that you couldn't see.

### Upgrading

From a copy of the repository made before this release: pull, then `docker compose up -d --build`. Your data stays. Good to
know:

- Backups go to a new Docker volume, `kanban-backups`. Each is a full copy of the board, so with the default of 7, allow 7 times its
  size, or set `KANBAN_BACKUP_KEEP`.
- The first start makes a backup named `...-before-upgrade.db`. The versions before this one don't have the restore command and
  don't notice a newer board, so to go back to one of them, stop the board, put that file in place yourself, then start the old
  version: `docker compose run --rm kanban sh -c 'rm -f /data/kanban.db-wal /data/kanban.db-shm && cp /backups/<file> /data/kanban.db'`
- Nothing else needs doing.
