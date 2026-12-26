# Changelog

Each version says what changed and whether you need to do anything when you upgrade. Versions follow
[semantic versioning](https://semver.org): only a new first number can need work from you.

## Not released yet

### New

- **The lead also looks for better ways of working.** Beside what your users need, it now asks what has been measured to work better than how the project
  is built and tested, and which method from somewhere else could solve what keeps going wrong. These looks take turns with the ones inside the project, so
  research about users keeps two of three looks. A bet on how the work is done names the number it should move, such as minutes of agents for each
  finished task, and is only accepted once somebody has measured that number. Nothing for you to do.
- **Each daily update says how well the lead itself works.** A new last part, "Numbers", says how many of the finished tasks repaired something that the lead
  had finished in the seven days before, and how many tasks it finished per hour, with the day before beside it. Time in which the lead was paused or the
  computer slept doesn't count. If somebody ran the exam that compares versions of the lead and sent in its scores (`POST /api/projects/:key/exams`), the
  update of that day has them too, with those of the last version, the spread and what it cost. For the first number, a bug has to say where it came from:
  `caused_by` now also takes `older` (no finished task brought it in) and `unknown`. A final review of a round has to say it for new work that it asks for,
  the board fills it in when a round fails its checks and it can tell, and an agent that makes a bug without it in a project with a lead gets a warning.
  Update the runner with the board: an older one doesn't try the main branch by itself, so the board can tell less often. Nothing else for you to do.
- **An exam for the project lead,** for whoever works on AI Kanban itself: `npm run exam` lets two versions of the lead review the same frozen cases, several
  times each, and says how many real faults each one found, its false alarms, minutes and tokens, and whether they differ by more than chance. It needs cases of your
  own and agents on a plan. [How it works](docs/design/lead.md#15-the-exam-is-this-version-of-the-lead-better-than-the-last-one). Nothing for you to do.
- **The lead goes on while the only agent that can look on the web, or check what was found there, is away for long.** Until now it chose nothing until that
  agent was back, even for days. Now the others wait for it for up to an hour, so a short rest costs a round no research. After that they choose from the
  evidence that is checked. What still waits for its check is checked and chosen from later, and research that a round went without is made up for once the
  agent is back. The Lead view says that there is no research for now, and for whom it
  waits. With only two agents nothing changes, since a choice needs one that plans and another that judges. Nothing for you to do.
- **A lead's turn is no longer lost because one text is too long.** The board cuts such a text at a word, marks it with "…" and notes in the turn what
  it cut. What has to be exact, such as a quote, an address or a command, is still refused, and the message says how long it was. Nothing for you to
  do.
- **A bet that was sent back no longer waits for an agent that can't work.** While its author is out of usage, resting or not heard from for ten
  minutes, another agent that plans reworks it, as long as somebody else could then judge it at once. An author that can work still gets its own bet
  back. The lead also says better whom it waits for: it names who is reworking or challenging a bet, and leaves out an agent that is away while another could
  take the turn. Nothing for you to do.
- **One failure by chance no longer makes a task.** A check that fails on a lead's finished round, or on the base branch, is run once more on
  the same files first, as on a merge. If it passes then, the round goes to its review and no "Fix the base branch" task is made. The activity
  says which check failed first, and the final review of a round also gets what it printed. If it fails both times, nothing changes. Update the
  runner with the board: an older board refuses such a pass.
- **A big board comes short over MCP.** Above 50,000 characters, `get_board` answers with task summaries and the latest done tasks, and says what it
  left out and how to read it, so that an agent can take it in. `full: true` gives the whole board as before. The HTTP API and the web page haven't
  changed. Nothing for you to do.
- **A briefing names the decisions it doesn't carry.** It still carries in full only those tagged with the task's labels or epic (at most 10).
  The rest of the project's decisions are now listed by id and title in `other_decisions`, untagged ones first, as many as fit in 1,500
  characters, and the agent can read any of them. Nothing for you to do.
- **Agents that only answer in text get the decisions that match their task,** in full and with the reasons, when they build and when they review.
  Until now they got none. Nothing for you to do.
- **They also get the titles of the project's other decisions,** as many as fit in 1,500 characters. They can't open one, so they are asked to name
  a title that seems to matter in their answer, where the next agent sees it. Nothing for you to do.
- **A bet counts as in your users' hands once its round is on the main branch.** Where a lead brings finished rounds there (`merge_rounds`) and the brief
  says `merged`, the clock started as soon as the work was on the lead's own branch. Now it starts when the round is merged, whether the bet helped is checked on
  that merge, and until then the bet and the daily update say that users don't have it yet. A bet that already counted before the update stays as it is.
  Without rounds nothing changes. Nothing for you to do.
- **The lead decides its own team:** how many agents work, on which CLI and model, and with which roles. It looks at the team when something shows that
  it doesn't fit for ten minutes (agents with nothing to do, work that waits for a check, review or merge, an overloaded computer, an agent that keeps failing
  or can't work, a budget that is nearly used up). It gets what was measured: what waits and how long, how each agent and model has done, what is refused for
  want of a permission, the CLIs and models on your computer and how you pay for them. It says what a change should bring, the board looks afterwards, and takes
  back one that didn't help. A change that leaves nobody who can build, review or plan, for one because an agent is out of usage, is taken back after ten
  minutes, and one after which nothing gets finished any more after an hour (four while an agent is at a long task). Time in which the lead couldn't work, for one because you
  paused it or closed its window, counts neither for a change nor against it. An agent that stands in for one who is out of usage
  stays as long as that one is out, and what you change in the team while the lead decides on it stays too. The Lead view shows each change with its reason. It can't add a CLI that costs
  money without a limit of yours, can't leave work without somebody else to review it, and can't change what a CLI may do. `--agents` now means "start with
  these". To rule out a CLI, say so under "Off limits" in the brief. Start the lead again after the update, so that your computer reports what it has.
- **A bet says how big its parts are.** An experiment may take as many agent turns as it needs (it was 20 at most), a big bet says how many tasks its
  smallest version takes (`first_tasks`, 3 if left out), and one look brings as many findings and bugs as it saw.
- **A project lead brings its finished rounds to your main branch by itself,** after a final review of the whole round by an agent that
  built none of it (the lead starts one for this, `final-review`), and passing checks: as one pull request where the repo has a GitHub or GitLab origin, else with a merge on your
  machine. **It is on by default.** `npm run lead` now works on a branch of its own (`lead`) and says before it starts where rounds go.
  **If you already run a lead:** nothing goes anywhere until its next start. That says where rounds go from then on, waits five seconds in a
  terminal so that you can stop it, and only then sets the project's main branch (`main_branch`); one that works on your main branch moves
  to `lead`. **The update that brings this version can't say it for a lead that it starts again in the background,** since it still runs
  as the version before: look at the end of `data/lead-<KEY>.log`, or start the lead yourself. Later ones print it. On a team board, or for a lead that you start with `npm run loop`, an
  admin or the Director names the main branch in the project's settings. To keep merging yourself: `npm run lead -- <folder> --rounds off`,
  or the project's settings (`merge_rounds`).
  **Commits on your main branch that you haven't pushed yet go along with the first round,** since the lead's branch begins with them. With a GitHub or
  GitLab origin, the start says how many there are and names the newest of your own. A start that nobody sees (in the background, after an update, or without a terminal)
  brings no rounds there while it has such commits to take along: they stay on your machine until you have pushed those commits, or start the lead yourself. Its log and the Lead view say so.
  A round waits and says why when its pull request was pointed at another branch, when somebody else pushed to the round's branch, and when the
  machine that took it lacks work that another one merged: then the other machine gets it. Update the runner on every machine with the board.
  Before a push it looks for names of the other projects on your board, your home folder and keys: found in the files, they stop it, and found only in
  the history, that stays on your machine. Names count in most spellings (`QuietHarbour`, `quiet-harbour`, `com.quiet.harbour.app`), inside a Japanese or
  Korean sentence, and also those that a project had before. **It can miss some**, so where others can read the repo, don't rely on it alone
  ([what it doesn't catch](docs/design/lead.md#what-isnt-caught-before-a-push)). A project with an ordinary word as its name, such as Calendar, doesn't
  block rounds for good: a word that your main branch shows already is no finding, and for others an agent can say that it is only a word here, which another
  agent has to agree to, or you, by moving that task to Done. You see those words in the project's settings (`ordinary_words`) and can take them out.
  What is found twice in a row holds the round and says what to do. Commits that no task brought are named to the final review, and in the pull request unless their history stays here: then
  it says only how many there are. A lead that is running already needs a restart to get its `final-review` agent; until then its rounds
  wait and say so. That agent is in the Team card. Taken out there, it comes back at the lead's next start, unless `merge_rounds` is off.
- **Testing several accepted merges together.** A project with `merge_queue` can set `merge_batch_size` (default `1`, off; up to `20`) so
  accepted merges that wait together are stacked and tested once, then landed as separate merge commits. If a batch fails, it is split until
  only the task at fault is sent back with the failing output. A commit on which a check failed before is tested by itself, and a task that was
  in a batch that failed always runs its checks before it lands. Like a single merge, a batch runs its checks with nothing beside them. A task
  that is taken back meanwhile doesn't land; the others are tested again without it and still do. Nothing changes unless you raise
  `merge_batch_size`.
- **The team of a lead changes while it runs,** without a restart. In the Lead view, under Team, add an agent, give one another CLI, model or role, or
  take one out; agents do the same with `loop_update`. A new agent starts within seconds. One that is taken out finishes its turn first, and what it doesn't
  finish goes back to the board with a note. The board can only choose among the CLIs that your computer knows (`scripts/agents.js` and your `agents.json`) and the models
  they list. It never says how one is started. One that isn't known, is signed out, or costs money with each use while the lead keeps to no limit of yours isn't started,
  and the board says why.
- **Only a limit that you gave lets an agent that pays per use work.** Agents can change a lead's limits, so the board keeps yours apart: what you save
  in the Loop view as the lead's limits, or give with `--budget-*`. A limit that only an agent set doesn't count, and when an agent raises or removes yours, such an
  agent stops until the limit is back at yours or below. The Loop view says where a limit isn't one of yours, and saving it counts only what you changed or
  ticked there. If you pay per use and gave a limit before this version, on the board, with `--budget-*` or through `--keep-running`, give it once more: in
  the Loop view, tick "Make it mine when I save", or start the lead with `--budget-*`. Until then a lead that was running starts again, and that agent sits out.
  Otherwise nothing for you to do. A lead that is running already follows the board once you have updated the board and started the lead again.
- **An agent is told when its task changes while it works on it.** When somebody else changes the criteria, description or scope, or writes a
  comment, the next call of the agent that holds the task says so in `changed_by_others`, once, with the new text. Ticking a criterion that was
  reworded, and submitting or closing with changes the agent hasn't been told about, are refused once with that list. The task's page says
  while the agent doesn't know yet (`changes_unread_by`). An agent that only answers in text can't be told. If the wording of the criteria, the
  description or the scope changed, its work goes back to To Do with a note of what changed, and that doesn't count as a failed try. Comments and
  ticks go to the reviewer with the work. A script that sends heartbeats for an agent should send `by_program: true`, or it uses the news up.
  An agent's own comments are no news to it. On a team board, neither are those under its token's name to a subagent (`token/name`).
- **Several checks at once.** The runner, also the one that `npm run lead` and `npm run loop` start, finds out by itself how many checks to
  run side by side: more when work waits and the computer has room, fewer when the load gets high, when one more doesn't get more checks done
  per minute, or when one fails beside others and passes alone. A number it went down from is tried again later, and the wait doubles each
  time. To compare, it now and then runs checks with one fewer. What it measured is kept in the work folder, so a restart doesn't forget it.
  The log, the Loop view and the activity say how many and why. Merges, and the rounds of a lead, still go one at a
  time and run their checks with nothing beside them, and accepted work gets its turn before new submissions. Nothing for you to do. To fix the number, use `--checks <n>`, or
  `--concurrency <n>` with `npm run runner`, which did one at a time until now.
- **A check that fails beside others is no verdict.** Two of them may want the same port, or the computer has too much to do. So all checks of
  that job run again with nothing beside them, and only that counts: for a submission and for the base branch. If a check passes then,
  nothing runs beside that project's checks for an hour, and twice as long each time it happens again, up to a day. The reviewer and the
  activity are told (`failed_beside_others` in `verification.checks`), and the merge runs the checks again. The runner only knows what it runs
  itself: a check that you or an agent start by hand at the same time can still be in its way, and so can a second runner for the same project
  on this computer. Two jobs that make or remove their
  checkouts at the same moment no longer hand each other's work back. Update the runner with the board.
- **One failure by chance no longer sends accepted work back.** A check that fails on a merge is run once more on the same merged files, also with
  nothing beside it. If it passes then, the work lands. That is never silent: the task (`failed_first` in `merge.checks`), the activity and a comment with the
  output of the failure say it, and it still counts for the lead as a check that keeps failing. If it fails both times, the work comes back as before. A check that ran out of
  time, or whose setup failed, isn't run again. Submitted work still comes back when a check fails, whatever the second run says. Update the runner with the board:
  an older board refuses the result of such a merge, and takes it only when the runner has tried again.
- **A merge conflict costs less.** Accepted work that only conflicts with the base branch goes back with the accepted commit and the
  files: the agent solves the conflict and nothing that wasn't asked for since, and the next reviewer checks what changed since that commit. It counts toward no
  review round limit, unless the same commit is handed in again unchanged, and is no finding about work sent back. The check before a pull request reads `.gitattributes` from the base branch
  (git 2.41 or newer), so that `merge=union` and the like hold there too. Update the runner with the board.
- A merge no longer runs the checks again when the merged files are exactly the ones that passed when the work was submitted: same checks, same
  setup command, same time limit, same runner on the same machine, nothing beside them, and no check that ever failed on that commit or on another one of the task with the same files (whether on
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
- **One command brings a new version to your board, with proof:** `npm run update-board`, for a board that runs with Docker from a clone. It looks for keys
  and names of your other projects in what is new, runs every test on Linux and here, and tries the upgrade on a copy of your data without a
  network. Then it lets the lead finish its turns, exchanges the version and compares loops and claims with before. The board is away for some seconds. If
  something is wrong afterwards, it goes back by itself, says what agents had done meanwhile and keeps the database that has it. A power cut in the middle
  loses nothing: start the board as always, or run the command again. A disk that is full doesn't keep it from going back either. README, "Upgrading, and going back".
- **The lead can bring finished work to your users by itself,** after each reviewed merge into the main branch: write the command for that into Project settings,
  under Repository (`deliver_command`). What fails becomes the next bug to fix. It also starts when a round went to the main branch as one commit without its
  history, because something private was in that; bets in it count as delivered, also after `npm run update-board` by hand. It is off until you do, and it is there on personal boards
  only. An agent that sets it is refused. But without a Director key, names on the board are only claims, so any program on that machine can act as you
  and set it, as with the checks and the setup command. Set a Director key (`KANBAN_DIRECTOR_KEY`) if you don't want that.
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
  evidence led to bets that helped. Where users have what is tagged, a tag also counts when a round went to the main branch as one commit without its
  history. Such a bet used to wait for 90 days and end without a result.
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
  doesn't run. Required checks that lately took the runner 10 seconds or less are named as worth running first (`quick_checks`), so that work
  doesn't come back for what a moment would have shown. Without a runner online, or with verification off, nothing changes.

### Fixed

- **The agents of `npm run lead` see the numbers for a decision about the team, and what is in a round that they review.** The board gathered both, but
  the text that the agent got left them out: the first team decisions rested on nothing, and the last review before the main branch didn't know the
  round's tasks, the commits that no task brought, or the checks that passed only when they ran again. What the board gives a turn is now always in
  the text, also when it is new. Nothing for you to do.
- An urgent task no longer waits for its check behind every ordinary one that was handed in before it. The runner still takes merges and a lead's
  finished rounds first. Then it goes by the priority of the task, and the older one goes first among equals. Each level of priority counts as an
  hour of waiting (time asleep doesn't count), so work of low priority still gets its turn when more urgent work keeps coming. Nothing for you to do.
- **Work that breaks a test itself is no longer taken for a broken base branch** because the base branch happens to fail something else at that moment. When a
  check fails on both, the runner now compares the tests that failed, where the output names them (Node's own runner, TAP, Jest, Vitest, pytest, unittest, Go,
  Cargo and .NET). Work whose failed tests all pass there goes back to its author, and the message names them. It waits for the base branch only
  when at least one of them fails there too, both times. The task "Fix the base branch" now quotes what the check printed on the base branch, not on the work, and
  the job keeps both. Any other output is compared as a whole, as before. Update the runner with the board.
- An agent with board tools that `npm run loop` or `npm run lead` starts is told how to get its briefing: `claim_task` for building, `claim_review` for
  a review. Its prompt said to read the briefing and the decisions, but had neither, and `get_task`, which most agents called, leaves out the project's
  rules, decisions and lessons. Reading the briefing again doesn't restart the time that the scoreboard shows for a task. Stop the loop or the lead and
  start it again after the update.
- An import (`import_tasks`) could list a task under `unchanged` although it had changed it, when the task's last change was in the same
  millisecond. It goes by what it changed now, for the links between tasks too.
- Ctrl-C of the runner while the board is handing it a job no longer leaves that job marked as running for two minutes, which held up every
  merge of the project. And a runner that is stopped starts no further check or setup command; before, the next one ran to its end.
- Accepted work that is taken back to To Do while its merge waits or runs its checks no longer lands.
- When accepted work was taken back in the seconds in which its pull request was opened, the pull request was open on the git host and the board
  didn't know. If somebody merged it there, the task stayed in To Do. Now the task shows it, and is done once it is merged. When work was taken
  back just as it landed on the base branch, a comment on the task says so. Update the runner with the board.
- A card that you drag out of review and back gets its check again, if moving it had ended the check. Before, nothing ran any more, and the work
  couldn't be accepted by another agent. On a team board, the push for its review is asked for again too. A merge isn't: accept the work once more.
- Rework no longer keeps an idle agent waiting while the agent that built it is busy with other work or can't work (out of usage, signed out,
  offline, etc.). In a loop of fresh-process workers the idle agent takes it over at once; for an author running in an open session (which
  still holds the context), the rework stays pinned for 10 minutes of awake time first, and the wait reason says how long and why. Rework of
  an agent that has no `implement` role in the loop, has left it, or hasn't been heard from for 10 minutes (whatever the claim time is) is
  handed over at once. Takeover only happens when another agent would
  remain who may review it (excluding earlier builders), and the turn carries `rework_from` naming the previous author, branch, commit and
  handoff, and what sent the work back last: a reviewer, the runner, or people on the git host. An agent that only answers in text is told
  the same, and the activity says who took the work over from whom and why. While the author is only busy, its rework stays with it if every
  such reviewer is out of usage or hasn't been heard from for 10 minutes, or if the idle agent is the last one that could check independently
  whether a bet helped. Rework that you assign to somebody who didn't build it stays there, also when the claim time is over. When a task has more than one builder,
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
- A scope such as `*.py` or `docs/*.md` was warned about protected paths that it can't reach, such as `tools/review/rubric-*.json` or
  `docs/review/phase1-*.md`. The warning now comes only when some path matches both.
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
  One that a person wrote or switched on is shown there too. The list of lessons says when one isn't (`not_shown`), and the Loop view has
  "Show anyway" next to it. If you switched one on before this version, do it once more: who did that wasn't written down.
- A new lesson about one command could be taken for an old one about another command, and was lost. Rules that quote different code are two now.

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
