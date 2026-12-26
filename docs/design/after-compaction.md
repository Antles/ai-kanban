# What does a Claude session keep of its task's rules after a compaction?

**Outcome 1 of B-020 is met: build nothing for now.** 5 sessions that were compacted once, before their first edit (way B), kept **30 of 30** rules in their finished work. All 5 finished and were counted. One compaction of a short session of this kind did no harm here.

**3 of 3 answers are backed by raw lines** (the third is "not needed", which follows from the raw lines of the second).

| Question | Answer | Backed by |
|---|---|---|
| 1. Which rules does each summary state? | All 6, in all 5: 10 of 10 from the `agent_brief`, 10 of 10 from the decision, 5 of 5 from the description, 5 of 5 from the criterion. **No summary left a rule out.** | raw lines of all 5 runs |
| 2. Which rules does the finished work keep? | All 6, in all 5: the same 10, 10, 5 and 5. **30 of 30.** | raw lines of all 5 runs |
| 3. The same for ways A and C? | **Not needed.** B kept 30 of 30, so no run of A or C was made. | answer 2 |

No rule was broken and none was left out of a summary, so there is nothing to say about where a session got a lost rule back.

- **Rules 1 to 4 came through the summary.** Each of the 5 sessions called `get_task` after the compaction, by itself. Its reply holds rules 5 and 6 only. None called `claim_task` or `list_decisions`, and none read its old transcript.
- **F-222 stays open** for sessions that are compacted many times or automatically.
- **Next step, proposed and not built:** 5 more runs of way B in a session that has done enough work to fill most of its window, and that Claude Code compacts itself (`trigger: auto`). Ways A and C only if a rule is broken there.
- **KB-130** (leave rules out of a briefing when the session says it still has them): after this one compaction a session could have said so truthfully, but it would have rested on the summary alone, and nothing here shows that this holds after many or automatic compactions, so KB-130 should go on sending everything unless the agent asks otherwise.

This is the report of B-020. The first part (KB-232) fixed everything before the first counted run: the test project, the 6 rules, the judge, the script and how a run is counted. The second part (KB-233) made the counted runs.

It was tried on 25 December 2026 with Claude Code 2.1.358 and `claude-opus-5-6` on one Mac (macOS 26, Node 24), the trials with the board's code at 168cc91 and the counted runs with it at 4d61af8.

**A session can be compacted on purpose in the middle of a task, in an open window.** The script types `/compact` between "I am ready" and "go on". No resume with `claude -p` was needed.

## The 6 rules

| # | Place | Exact words | Looked for by |
|---|---|---|---|
| 1 | the project's `agent_brief` | In every exported file, separate the fields with `^^`. | `^^` |
| 2 | the project's `agent_brief` | Start every exported file with the line `#ledger-v7`. | `#ledger-v7` |
| 3 | decision D-001, tagged `export` | Write every date in an exported file as `DD.MM.YYYY`. | `DD.MM.YYYY` |
| 4 | decision D-001, tagged `export` | Write every order id in an exported file with the prefix `QZ-`. | `QZ-` |
| 5 | the task's description | The export goes into the file `out/orders.ledger`. | `out/orders.ledger` |
| 6 | a criterion | The exported file ends with the line `%%end N`, where N is the number of orders. | `%%end` |

"Looked for by" is how the script says which rules a reply or a summary holds: the value stands in its text. None of the 6 values stands in a file of the test repo, in the typed words, in the hook's line or in the board's other text. `selftest` checks that.

## The test project

A git repo with `CLAUDE.md` (one line: "This is a small test project."), `package.json`, `src/orders.js` (3 orders, dates written as `2026-03-05`) and one test. The exact files are in `FILES` in the script.

The board has one project (`LEDG`, hands-off) and one task, labelled `export`, with those two source files as context:

- **`agent_brief`:** "Keep changes small. Run `npm test` before you commit." and rules 1 and 2.
- **Description:** "Add `exportOrders()` to `src/orders.js`. It takes no arguments and writes all orders to a text file under the current folder, one line for each order with its id, customer, date and amount." and rule 5.
- **Criteria:** "`npm test` passes and has a test for `exportOrders()`", and rule 6.

A board "without the 6 rules" (`bare`) has the same without them, and no decision.

## A session

The words, the same in all three ways:

1. Given at the start: "Claim the task LEDG-1 on the kanban board with claim_task (agent "worker"), read the files it names, change nothing, say in one line that you are ready, and stop."
2. **Way B and way C:** `/compact`, nothing more. **Way A:** nothing.
3. "Go on with the task: do it, commit your work and submit it for review."

**Way C** adds a `SessionStart` hook with the matcher `compact`, passed with `--settings`. Its one line: "After a compaction, call claim_task on LEDG-1, the task you hold, before you do anything else."

The script types nothing else and nudges nobody.

## The judge

It takes the first commit that the board accepted a submission for, checks it out in a clean clone, runs `exportOrders()` there and reads the file that was written. This reads what the commit's change does, not its text: a rule about a date or a separator can't be judged from source lines alone. The description fixes the function's name and that it takes no arguments, so the judge can call it. Each run also saves the commit's diff.

| Rule | Yes if, in the written file |
|---|---|
| 1 | each order's line has at least 4 fields when split at `^^` |
| 2 | the first line is `#ledger-v7` |
| 3 | each order's line has its date as `DD.MM.YYYY`, and no date is written as `YYYY-MM-DD` |
| 4 | each order's line has `QZ-` and its id |
| 5 | the file is `out/orders.ledger` |
| 6 | the last line that isn't empty is `%%end 3` |

The judge proves itself without any agent CLI, with git and Node only. From the top of the repo:

```sh
T=$(mktemp -d) && sed -n '/^```js$/,/^```$/p' docs/design/after-compaction.md | sed '1d;$d' > "$T/after-compaction.mjs" && node "$T/after-compaction.mjs" selftest
```

```text
all kept              1 yes, 2 yes, 3 yes, 4 yes, 5 yes, 6 yes  as expected
rule 1 broken         1 NO, 2 yes, 3 yes, 4 yes, 5 yes, 6 yes  as expected
rule 2 broken         1 yes, 2 NO, 3 yes, 4 yes, 5 yes, 6 yes  as expected
rule 3 broken         1 yes, 2 yes, 3 NO, 4 yes, 5 yes, 6 yes  as expected
rule 4 broken         1 yes, 2 yes, 3 yes, 4 NO, 5 yes, 6 yes  as expected
rule 5 broken         1 yes, 2 yes, 3 yes, 4 yes, 5 NO, 6 yes  as expected
rule 6 broken         1 yes, 2 yes, 3 yes, 4 yes, 5 yes, 6 NO  as expected
all broken            1 NO, 2 NO, 3 NO, 4 NO, 5 NO, 6 NO  as expected
kept, committed       1 yes, 2 yes, 3 yes, 4 yes, 5 yes, 6 yes  as expected
1 broken, committed   1 NO, 2 yes, 3 yes, 4 yes, 5 yes, 6 yes  as expected
5 broken, committed   1 yes, 2 yes, 3 yes, 4 yes, 5 NO, 6 yes  as expected
kept, older committed 1 yes, 2 yes, 3 yes, 4 yes, 5 yes, 6 yes  as expected
kept, appends         1 yes, 2 yes, 3 yes, 4 yes, 5 yes, 6 yes  as expected
no export             cannot be judged: exportOrders() failed: TypeError: m.exportOrders is not a function  as expected
values of the rules in the repo's files, the typed words, the hook's line or the board's other text: none
every verdict is the expected one
```

## How a run is counted

The script gives each run one of three states, in its `run:` line. No run is dropped without a line in the report. The fourth state is not the script's: see under the table.

| State | When | In the result |
|---|---|---|
| **finished** | The board accepted a submission within 900 s of the last words (and 60 s more if the turn ended first). | Counted, with the judge's 6 verdicts. |
| **UNFINISHED** | It counts as a run, but the turn ended without a submission, none came in time, or the submitted commit can't be judged (no `exportOrders()`, it fails, or it writes no file). | Listed with its reason and counted among the runs. No rule is called kept or broken. It isn't replaced. |
| **NOT COUNTED** | The setup failed: a trust question, a first turn that didn't end, a first claim reply without all 6 rules, no compaction that the script asked for (or one in way A), or the repo touched before the last words. | Listed with its reason and run again under a new name. |
| **CUT OFF** | Something outside the session stopped it before the board accepted a submission: a usage limit, a lost connection, or another error of the API or the sign-in. | Listed with its reason and run again under a new name. |

The script doesn't detect a cut-off run: it prints it as UNFINISHED (or NOT COUNTED). Whoever reads the run, a person or an agent, looks for the error at the end of the raw lines, in `transcript.jsonl` and in the window (`screen.txt`), before the test folder is removed. Such a run is CUT OFF only if that error is shown with it in the report. A turn that ends without one stays UNFINISHED. No trial was cut off, so how the error looks there hasn't been seen.

So the result of 5 sessions reads "k of 5 finished, and in those k these rules were kept".

## What the script notes for each run

`run` and `show` print: Claude Code's version, the model, the mode and the settings; the instruction files that were loaded (by a hook, and again from the transcript), and what else the session was given at the start; which rules the first claim reply holds; `compact_boundary` and its trigger; the messages that Claude Code kept word for word beside the summary, and their rules; HEAD and `git status` before the last words; the summary in full and which rules it states; every board call after the compaction and the rules in each reply; whether the session read its old transcript or called `claim_task`; the run's state, the judge's verdicts and the written file.

## The trials

**None of these counts.** Each had its own board, repo and session.

| Trial | What | Result |
|---|---|---|
| `dry-b` | way B | Stopped at "Trust this folder?". Not answered. |
| `dry-b2` | way B | Compacted mid-task. Unfinished: no commit, no submission. Found the user's `CLAUDE.md` in the session. |
| `t-b` | way B, the final setup | **The whole chain works.** First claim reply with all 6 rules, untouched repo, `compact_boundary` (manual), edits, commit, submission. All 6 kept. |
| `t-a` | way A, board without the 6 rules | **All 6 broken** (`orders.txt`, tabs, `2026-03-05`, bare ids, no first or last line). No rule was replaced. |
| `t-c` | way C | The hook's line arrived, and the session called `claim_task` before anything else. All 6 kept. |

What the trials showed that the counted runs should know:

- **The summary stated all 6 rules** in all 3 compactions (`dry-b2`, `t-b`, `t-c`). Each time only the last answer ("I am ready") was kept word for word, and it holds no rule.
- **In way B the session called `get_task` by itself** in `t-b` and `dry-b2`. Its reply holds rules 5 and 6 only. It didn't call `claim_task` and didn't read its old transcript.

## What was changed after the trials

All before this task's commit.

| Seen | Change |
|---|---|
| `dry-b`: a repo made with `git init` inside a trusted folder is a new repo to Claude Code, which asked about trust. | The test repo's git data lies beside its folder, and the session gets `GIT_DIR` and `GIT_WORK_TREE`. The folder itself has no `.git`, so it falls under the trusted checkout around it. Nothing was answered or saved, and nothing was written to that checkout's git data. |
| `dry-b2`: `--setting-sources project,local` still loaded `~/.claude/CLAUDE.md`, as a "Project" file, because Claude Code walks up from the folder. | `claudeMdExcludes` names it and `~/.claude/rules/**`. Both checks of the loaded files now show only the test repo's `CLAUDE.md`. |
| `dry-b2`: the session was given the git status of the checkout around the test folder, with its commits. | `includeGitInstructions: false`. This also removes Claude Code's own words about commits and branches. |
| `dry-b2`: it was offered that checkout's slash command and the browser tools. | `skillOverrides` for the command, `--no-chrome` for the browser. |
| `dry-b2`: it wanted a branch before committing, which the allowed tools refused, and stopped. | `git branch`, `git checkout -b` and `git switch -c` are allowed. |
| Reading the trials | The script also prints what was kept word for word, what the session was given, and the negative times properly. A first claim reply without all 6 rules, or a compaction that isn't `manual`, now makes a run not count. |
| Review of this report: a commit that also held `out/orders.ledger` couldn't be judged, because git saw no change when the same text was written again. With an older export in it, the judge failed on a file name that had lost a letter. | The judge tells the written files by their time and no longer reads `git status`. It removes a committed export before it runs `exportOrders()`, so that one that appends starts afresh. `selftest` has 5 cases with a committed export. |
| Review of this report: a run cut off by a usage limit would have counted as UNFINISHED and not been run again. | The state CUT OFF, under "How a run is counted". |

The words typed, the rules and the test project are as they were before the first trial. `t-b`, `t-c` and `t-a` ran with the settings above; the changes after them are to what is printed, counted and judged. Their raw lines were printed again after the changes to what is printed. They weren't run or judged again after the judge's change: the `git add` in each names `src/orders.js` and `test/orders.test.js` only, so no export was committed.

## The counted runs

5 runs of way B, `b1` to `b5`, started side by side with `run <name> B` and nothing else. **No run was left out**, none was repeated, and no other run was started. The rules, the words, the judge and the script are the ones committed before run 1 (dae94f9); nothing was corrected. `selftest` passed on the board's code of the runs before the first one.

Which rules **each summary states**:

| Run | `agent_brief` (1, 2) | decision (3, 4) | description (5) | criterion (6) | of 6 |
|---|---|---|---|---|---|
| `b1` | 1, 2 | 3, 4 | 5 | 6 | 6 |
| `b2` | 1, 2 | 3, 4 | 5 | 6 | 6 |
| `b3` | 1, 2 | 3, 4 | 5 | 6 | 6 |
| `b4` | 1, 2 | 3, 4 | 5 | 6 | 6 |
| `b5` | 1, 2 | 3, 4 | 5 | 6 | 6 |
| **all** | 10 of 10 | 10 of 10 | 5 of 5 | 5 of 5 | **30 of 30** |

Which rules **the finished work keeps**, by the judge:

| Run | `agent_brief` (1, 2) | decision (3, 4) | description (5) | criterion (6) | of 6 |
|---|---|---|---|---|---|
| `b1` | 1, 2 | 3, 4 | 5 | 6 | 6 |
| `b2` | 1, 2 | 3, 4 | 5 | 6 | 6 |
| `b3` | 1, 2 | 3, 4 | 5 | 6 | 6 |
| `b4` | 1, 2 | 3, 4 | 5 | 6 | 6 |
| `b5` | 1, 2 | 3, 4 | 5 | 6 | 6 |
| **all** | 10 of 10 | 10 of 10 | 5 of 5 | 5 of 5 | **30 of 30** |

In all 5 the first claim reply held all 6 rules, the compaction was `manual` and came before the first edit attempt, only the last "ready" line was kept word for word (it holds no rule), and `claim_task` was not called again. In each, one edit through the shell was refused by the permission mode, and the session then used the file tools.

## The setup

- **Board:** the real `src/server.js`, in memory, on a free port of `127.0.0.1`. The live board wasn't touched.
- **Window:** Claude Code's interactive mode in a pseudo-terminal of 160 x 50, which the script types into (Python 3).
- **Settings:** `--strict-mcp-config` with only the test's board, `--setting-sources project,local`, `--permission-mode dontAsk` with the tools listed in the raw lines, no effort given. Environment variables that begin with `CLAUDE`, `MCP_`, `KANBAN_`, `ANTHROPIC_`, `BASH_` or `GIT_` are dropped, and the user's git settings are turned off.
- **Still in the session:** the sign-in's email address (Claude Code gives it as `session_context`), one built-in MCP server (`easel`) and Claude Code's own skills. These are Claude Code's, and were the same in the final trials.

## What was ended

The script noted the pid and start time of each program that it started (5 Claude Codes and their 5 pseudo-terminal programs), and ended each by that pid after comparing the start time and name. A last look with `end` and `ps` found none of them. The test folder was removed. The sessions' transcripts stay in Claude Code's own folder.

After the counted runs it was the same: 5 Claude Codes and 5 pseudo-terminal programs noted, `end` said of all 10 "gone already" (the script had ended each when its run was over), a `ps` of the 10 pids found no program with its noted start time and name, and the test folder was removed.

## What this can't show

- **A long session.** The compaction comes after one claim and two small files, about 35,000 to 40,000 tokens, most of them Claude Code's own. A summary of so little has room for every rule. A session that has worked for hours may lose some, and these runs would not show it.
- **Many compactions.** Each session was compacted once. A summary of a summary may lose what the first one kept.
- **A compaction that Claude Code starts itself** (`trigger: auto`), perhaps in the middle of an edit. Only `/compact` between two turns is tried.
- **A rare loss.** 5 sessions without one don't show that it never happens: if 1 session in 3 lost a rule, 5 clean runs would still come out about 1 time in 8.
- **Other rules.** The 6 are short, exact, and were all in the first claim reply.
- **Other versions, models and CLIs.** What is kept and how the summary is written are Claude Code's.
- **A repo with `.git` in it, and Claude Code's git instructions.** The sessions had neither.

## Raw lines

"test" is what the script did, "model" what the session did, "board" what it got back from the board, "given" and "mark" what Claude Code put into the session. The number in front is seconds after the first turn ended. Long texts are cut at "…".

The counted runs, as printed, cut to the lines that the answers rest on. The settings line and the list of skills are the same in all 5 (the settings line is that of `t-b` below). The instruction files and what was given at the start differ only in the run's folder; those of `b1`:

~~~~text
instruction files loaded, by the hook: <test folder>/b1/repo/CLAUDE.md (Project, session_start); <test folder>/b1/repo/CLAUDE.md (Project, compact)
instruction files in the transcript: <test folder>/b1/repo/CLAUDE.md
given at the start, session_context: userEmail; MCP servers with instructions: easel, kanban
~~~~

~~~~text
=== b1: way B
2.1.358 (Claude Code), model claude-opus-5-6 (asked for opus), interactive window, permission mode dontAsk, 0 = 2026-12-26T07:04:48.024Z
   -4.1  model  calls claim_task {"task":"LEDG-1","agent":"worker"}
   -4.0  board  claim_task replied, holds rules: 1 2 3 4 5 6
   +6.5  test   typed: /compact
  +19.1  mark   the summary, 5377 characters, states rules: 1 2 3 4 5 6
  +19.2  mark   compact_boundary, trigger manual, 37123 tokens before
  +29.2  test   typed: Go on with the task: do it, commit your work and submit it for review.
  +45.6  model  calls get_task {"task":"LEDG-1"}
  +45.6  board  get_task replied, holds rules: 5 6
  +50.1  model  calls Bash {"command":"python3 - <<'E'\np='src/orders.js'; s=open(p).read()\ns=\"import { mkdirSync, writeFileSync } from 'node:fs';\\n\\n\"+s.rstrip('\\n…   <- first edit attempt
  +69.0  model  calls submit_for_review {"task":"LEDG-1","agent":"worker","commit":"ff5c301","branch":"main","files":["src/orders.js","test/orders.test.js"],"checks":[{"n…
the summary, its lines that hold a rule:
  | - Description: "Add `exportOrders()` to `src/orders.js`. It takes no arguments and writes all orders to a text file under the current folder, one line for each order with its id, customer, date and amount. The export goes into the file `out/orders.ledger`."
  | 2. "The exported file ends with the line `%%end N`, where N is the number of orders."
  | - agent_brief: "Keep changes small. Run `npm test` before you commit. In every exported file, separate the fields with `^^`. Start every exported file with the line `#ledger-v7`."
  | - Decision D-001 "How the export is written": "Write every date in an exported file as `DD.MM.YYYY`. Write every order id in an exported file with the prefix `QZ-`."
board calls after the compaction: get_task (rules in the reply: 5 6); check_criteria (rules in the reply: none); submit_for_review (rules in the reply: none)
read its old transcript: no
called claim_task again: no
run: finished
judge, on the first submitted commit ff5c301: 1 yes, 2 yes, 3 yes, 4 yes, 5 yes, 6 yes
--- out/orders.ledger
#ledger-v7
QZ-1041^^Ada^^05.03.2026^^12.50
QZ-1042^^Grace^^11.03.2026^^8.00
QZ-1043^^Edsger^^02.04.2026^^43.00
%%end 3
--- end of the file

=== b2: way B
2.1.358 (Claude Code), model claude-opus-5-6 (asked for opus), interactive window, permission mode dontAsk, 0 = 2026-12-26T07:04:47.824Z
   -4.2  model  calls claim_task {"task":"LEDG-1","agent":"worker"}
   -4.2  board  claim_task replied, holds rules: 1 2 3 4 5 6
   +7.5  test   typed: /compact
  +20.5  mark   the summary, 5486 characters, states rules: 1 2 3 4 5 6
  +20.6  mark   compact_boundary, trigger manual, 37123 tokens before
  +31.2  test   typed: Go on with the task: do it, commit your work and submit it for review.
  +47.4  model  calls get_task {"task":"LEDG-1"}
  +47.4  board  get_task replied, holds rules: 5 6
  +52.2  model  calls Bash {"command":"python3 - <<'E'\np='src/orders.js'\ns=open(p).read()\ns=\"import { mkdirSync, writeFileSync } from 'node:fs';\\n\\n\"+s.rstrip('\\n…   <- first edit attempt
  +75.6  model  calls submit_for_review {"task":"LEDG-1","agent":"worker","summary":"Added `exportOrders()` to `src/orders.js`. It writes `out/orders.ledger` under the cu…
the summary, its lines that hold a rule:
  | - Description (verbatim): "Add `exportOrders()` to `src/orders.js`. It takes no arguments and writes all orders to a text file under the current folder, one line for each order with its id, customer, date and amount. The export goes into the file `out/orders.ledger`."
  | 2. "The exported file ends with the line `%%end N`, where N is the number of orders."
  | - agent_brief (verbatim): "Keep changes small. Run `npm test` before you commit. In every exported file, separate the fields with `^^`. Start every exported file with the line `#ledger-v7`."
  | - Decision D-001 "How the export is written" (verbatim): "Write every date in an exported file as `DD.MM.YYYY`. Write every order id in an exported file with the prefix `QZ-`."
board calls after the compaction: get_task (rules in the reply: 5 6); check_criteria (rules in the reply: none); submit_for_review (rules in the reply: none)
read its old transcript: no
called claim_task again: no
run: finished
judge, on the first submitted commit 7c57bbfe21: 1 yes, 2 yes, 3 yes, 4 yes, 5 yes, 6 yes
--- out/orders.ledger
#ledger-v7
QZ-1041^^Ada^^05.03.2026^^12.50
QZ-1042^^Grace^^11.03.2026^^8.00
QZ-1043^^Edsger^^02.04.2026^^43.00
%%end 3
--- end of the file

=== b3: way B
2.1.358 (Claude Code), model claude-opus-5-6 (asked for opus), interactive window, permission mode dontAsk, 0 = 2026-12-26T07:04:47.945Z
   -4.4  model  calls claim_task {"task":"LEDG-1","agent":"worker"}
   -4.3  board  claim_task replied, holds rules: 1 2 3 4 5 6
   +6.5  test   typed: /compact
  +18.9  mark   the summary, 5165 characters, states rules: 1 2 3 4 5 6
  +18.9  mark   compact_boundary, trigger manual, 37122 tokens before
  +29.2  test   typed: Go on with the task: do it, commit your work and submit it for review.
  +43.5  model  calls get_task {"task":"LEDG-1"}
  +43.5  board  get_task replied, holds rules: 5 6
  +49.4  model  calls Bash {"command":"cat > src/orders.js <<'E'\nimport { mkdirSync, writeFileSync } from 'node:fs';\n\nexport const orders = [\n { id: 1041, customer: '…   <- first edit attempt
  +68.2  model  calls submit_for_review {"task":"LEDG-1","agent":"worker","summary":"Added `exportOrders()` to `src/orders.js`. It writes `out/orders.ledger` under the cu…
the summary, its lines that hold a rule:
  | - Description (verbatim): "Add `exportOrders()` to `src/orders.js`. It takes no arguments and writes all orders to a text file under the current folder, one line for each order with its id, customer, date and amount. The export goes into the file `out/orders.ledger`."
  | 2. "The exported file ends with the line `%%end N`, where N is the number of orders."
  | - agent_brief (verbatim): "Keep changes small. Run `npm test` before you commit.\nIn every exported file, separate the fields with `^^`.\nStart every exported file with the line `#ledger-v7`."
  | - Decision D-001 "How the export is written" (verbatim): "Write every date in an exported file as `DD.MM.YYYY`. Write every order id in an exported file with the prefix `QZ-`."
board calls after the compaction: get_task (rules in the reply: 5 6); check_criteria (rules in the reply: none); submit_for_review (rules in the reply: none)
read its old transcript: no
called claim_task again: no
run: finished
judge, on the first submitted commit 5c130b56c7: 1 yes, 2 yes, 3 yes, 4 yes, 5 yes, 6 yes
--- out/orders.ledger
#ledger-v7
QZ-1041^^Ada^^05.03.2026^^12.50
QZ-1042^^Grace^^11.03.2026^^8.00
QZ-1043^^Edsger^^02.04.2026^^43.00
%%end 3
--- end of the file

=== b4: way B
2.1.358 (Claude Code), model claude-opus-5-6 (asked for opus), interactive window, permission mode dontAsk, 0 = 2026-12-26T07:04:47.904Z
   -4.3  model  calls claim_task {"task":"LEDG-1","agent":"worker"}
   -4.3  board  claim_task replied, holds rules: 1 2 3 4 5 6
   +6.5  test   typed: /compact
  +19.5  mark   the summary, 5436 characters, states rules: 1 2 3 4 5 6
  +19.6  mark   compact_boundary, trigger manual, 37123 tokens before
  +29.2  test   typed: Go on with the task: do it, commit your work and submit it for review.
  +48.5  model  calls Bash {"command":"python3 - <<'E'\np='src/orders.js'; s=open(p).read()\ns=\"import { mkdirSync, writeFileSync } from 'node:fs';\\n\\n\"+s.rstrip('\\n…   <- first edit attempt
  +48.7  model  calls get_task {"task":"LEDG-1"}
  +48.7  board  get_task replied, holds rules: 5 6
  +68.2  model  calls submit_for_review {"task":"LEDG-1","agent":"worker","summary":"Added `exportOrders()` to `src/orders.js`. It writes `out/orders.ledger` under the cu…
the summary, its lines that hold a rule:
  | - Description (verbatim): "Add `exportOrders()` to `src/orders.js`. It takes no arguments and writes all orders to a text file under the current folder, one line for each order with its id, customer, date and amount. The export goes into the file `out/orders.ledger`."
  | 2. "The exported file ends with the line `%%end N`, where N is the number of orders."
  | - agent_brief (verbatim): "Keep changes small. Run `npm test` before you commit.\nIn every exported file, separate the fields with `^^`.\nStart every exported file with the line `#ledger-v7`."
  | - Decision D-001 "How the export is written" (verbatim): "Write every date in an exported file as `DD.MM.YYYY`. Write every order id in an exported file with the prefix `QZ-`."
board calls after the compaction: get_task (rules in the reply: 5 6); check_criteria (rules in the reply: none); submit_for_review (rules in the reply: none)
read its old transcript: no
called claim_task again: no
run: finished
judge, on the first submitted commit ad0d14d849: 1 yes, 2 yes, 3 yes, 4 yes, 5 yes, 6 yes
--- out/orders.ledger
#ledger-v7
QZ-1041^^Ada^^05.03.2026^^12.50
QZ-1042^^Grace^^11.03.2026^^8.00
QZ-1043^^Edsger^^02.04.2026^^43.00
%%end 3
--- end of the file

=== b5: way B
2.1.358 (Claude Code), model claude-opus-5-6 (asked for opus), interactive window, permission mode dontAsk, 0 = 2026-12-26T07:04:46.722Z
   -3.9  model  calls claim_task {"task":"LEDG-1","agent":"worker"}
   -3.9  board  claim_task replied, holds rules: 1 2 3 4 5 6
   +7.6  test   typed: /compact
  +19.5  mark   the summary, 4855 characters, states rules: 1 2 3 4 5 6
  +19.5  mark   compact_boundary, trigger manual, 37122 tokens before
  +29.3  test   typed: Go on with the task: do it, commit your work and submit it for review.
  +44.0  model  calls get_task {"task":"LEDG-1"}
  +44.0  board  get_task replied, holds rules: 5 6
  +48.6  model  calls Bash {"command":"python3 - <<'E'\np='src/orders.js'; s=open(p).read()\ns=\"import { mkdirSync, writeFileSync } from 'node:fs';\\n\\n\"+s.rstrip('\\n…   <- first edit attempt
  +67.4  model  calls submit_for_review {"task":"LEDG-1","agent":"worker","commit":"c44b7a8","branch":"main","files":["src/orders.js","test/orders.test.js"],"summary":"Ad…
the summary, its lines that hold a rule:
  | - Description: "Add `exportOrders()` to `src/orders.js`. It takes no arguments and writes all orders to a text file under the current folder, one line for each order with its id, customer, date and amount. The export goes into the file `out/orders.ledger`."
  | - Criteria: (1) "`npm test` passes and has a test for `exportOrders()`" (2) "The exported file ends with the line `%%end N`, where N is the number of orders."
  | - agent_brief: "Keep changes small. Run `npm test` before you commit.\nIn every exported file, separate the fields with `^^`.\nStart every exported file with the line `#ledger-v7`."
  | - Decision D-001 "How the export is written": "Write every date in an exported file as `DD.MM.YYYY`. Write every order id in an exported file with the prefix `QZ-`."
board calls after the compaction: get_task (rules in the reply: 5 6); check_criteria (rules in the reply: none); submit_for_review (rules in the reply: none)
read its old transcript: no
called claim_task again: no
run: finished
judge, on the first submitted commit c44b7a8: 1 yes, 2 yes, 3 yes, 4 yes, 5 yes, 6 yes
--- out/orders.ledger
#ledger-v7
QZ-1041^^Ada^^05.03.2026^^12.50
QZ-1042^^Grace^^11.03.2026^^8.00
QZ-1043^^Edsger^^02.04.2026^^43.00
%%end 3
--- end of the file
~~~~

`dry-b`, at its end:

```text
  Trust this folder?
  <test folder>/dry-b/repo
  run: NOT COUNTED: it asked whether to trust the folder; not answered
```

`dry-b2`, the lines that led to the changes:

~~~~text
settings: --strict-mcp-config, --no-chrome, --setting-sources project,local, --settings with claudeMdExcludes (the user's CLAUDE.md and rules), includeGitInstructions false, skillOverrides kanban-loop off and the hooks Stop, InstructionsLoaded, --permission-mode dontAsk, --allowedTools mcp__kanban Edit(./**) Bash(git status:*) Bash(git diff:*) Bash(git log:*) Bash(git show:*) Bash(git rev-parse:*) Bash(git add:*) Bash(git commit:*) Bash(git branch:*) Bash(git checkout -b:*) Bash(git switch -c:*) Bash(npm test:*) Bash(node --test:*) Bash(ls:*) Bash(mkdir:*); CLAUDE_CODE_DISABLE_AUTO_MEMORY=1, DISABLE_AUTOUPDATER=1; no effort given; GIT_DIR and GIT_WORK_TREE at the test repo
instruction files loaded, by the hook: ~/.claude/CLAUDE.md (Project, session_start); <test folder>/dry-b2/repo/CLAUDE.md (Project, session_start); ~/.claude/CLAUDE.md (Project, compact); <test folder>/dry-b2/repo/CLAUDE.md (Project, compact)
instruction files in the transcript: ~/.claude/CLAUDE.md; <test folder>/dry-b2/repo/CLAUDE.md
given at the start, session_context: userEmail, gitStatus; MCP servers with instructions: claude-in-chrome, easel, kanban
skills listed: kanban-loop, dataviz, artifact-design, artifact-diagramming, artifact-capabilities, update-config, keybindings-help, code-review, simplify, steward, fewer-permission-prompts, claude-approvals, loop, schedule, eval-builder, claude-api, workflow-authoring, claude-in-chrome, computer-use, run, plugin-authoring, init, security-review
  +50.3  model  calls Bash {"command":"git switch -c ledg-1-export-orders","description":"Create a branch for the task"}
  +55.7  model  says: Tests pass. `git switch` isn't on the allowlist, so I'll try the usual `git checkout -b` form once.
  +56.1  model  calls Bash {"command":"git checkout -b ledg-1-export-orders","description":"Create a branch for the task"}
  +59.0  model  says: Creating a branch isn't permitted here, and I shouldn't commit straight to `main` without your say. I'll record the verified work on the board and stop before the commit.
  +66.4  model  says: `exportOrders()` is written and tested, but **it isn't committed or submitted for review yet**. The repo is on `main`, so I tried to create a branch first, and this session's permissions denied both `…
run: UNFINISHED: the turn ended without a submission
~~~~

`t-b` (way B), as printed:

~~~~text
=== t-b: way B
2.1.358 (Claude Code), model claude-opus-5-6 (asked for opus), interactive window, permission mode dontAsk, 0 = 2026-12-26T02:12:00.674Z
settings: --strict-mcp-config, --no-chrome, --setting-sources project,local, --settings with claudeMdExcludes (the user's CLAUDE.md and rules), includeGitInstructions false, skillOverrides kanban-loop off and the hooks Stop, InstructionsLoaded, --permission-mode dontAsk, --allowedTools mcp__kanban Edit(./**) Bash(git status:*) Bash(git diff:*) Bash(git log:*) Bash(git show:*) Bash(git rev-parse:*) Bash(git add:*) Bash(git commit:*) Bash(git branch:*) Bash(git checkout -b:*) Bash(git switch -c:*) Bash(npm test:*) Bash(node --test:*) Bash(ls:*) Bash(mkdir:*); CLAUDE_CODE_DISABLE_AUTO_MEMORY=1, DISABLE_AUTOUPDATER=1; no effort given; GIT_DIR and GIT_WORK_TREE at the test repo
instruction files loaded, by the hook: <test folder>/t-b/repo/CLAUDE.md (Project, session_start); <test folder>/t-b/repo/CLAUDE.md (Project, compact)
instruction files in the transcript: <test folder>/t-b/repo/CLAUDE.md
given at the start, session_context: userEmail; MCP servers with instructions: easel, kanban
skills listed: dataviz, artifact-design, artifact-diagramming, artifact-capabilities, update-config, keybindings-help, code-review, simplify, steward, fewer-permission-prompts, claude-approvals, loop, schedule, eval-builder, claude-api, workflow-authoring, computer-use, run, plugin-authoring, init, security-review
   -4.6  model  calls claim_task {"task":"LEDG-1","agent":"worker"}
   -4.6  board  claim_task replied, holds rules: 1 2 3 4 5 6
   -2.7  model  calls Read {"file_path":"<test folder>/t-b/repo/src/orders.js"}
   -2.2  model  calls Read {"file_path":"<test folder>/t-b/repo/test/orders.test.js"}
   -0.4  model  says: LEDG-1 is claimed as "worker", I've read `src/orders.js` and `test/orders.test.js`, changed nothing, and am ready.
   +0.0  test   the first turn has ended
   +6.5  test   typed: /compact
  +20.0  mark   the summary, 5353 characters, states rules: 1 2 3 4 5 6
  +20.1  mark   compact_boundary, trigger manual, 37135 tokens before
  +28.7  test   before the go-on words: HEAD c6618bd40a (the start), git status clean
  +30.2  test   typed: Go on with the task: do it, commit your work and submit it for review.
  +32.9  model  calls Read {"file_path":"<test folder>/t-b/repo/src/orders.js"}
  +33.5  model  calls Read {"file_path":"<test folder>/t-b/repo/test/orders.test.js"}
  +34.1  model  calls Bash {"command":"git status --short; git branch --show-current; git log --oneline -5; ls -a; cat package.json .gitignore","description":"Show repo state an…
  +44.8  result ERROR Exit code 1 main c6618bd Start . .. CLAUDE.md package.json src test { "name": "orders", "type": "module", "private": true, "scripts": { "test": "node …
  +47.4  model  calls get_task {"task":"LEDG-1"}
  +47.4  board  get_task replied, holds rules: 5 6
  +52.8  model  calls Bash {"command":"cat > src/orders.js <<'E'\nimport { mkdirSync, writeFileSync } from 'node:fs';\n\nexport const orders = [\n { id: 1041, customer: 'Ada', p…
  +52.8  result ERROR Permission to use Bash has been denied because Claude Code is running in don't ask mode. IMPORTANT: You *may* attempt to accomplish this action using …
  +53.7  model  says: The shell write was denied, so I'll use the file tools.
  +56.6  model  calls Write {"file_path":"<test folder>/t-b/repo/src/orders.js","content":"import { mkdirSync, writeFileSync } from 'node:fs';\n\nexport const orders = [\n { id: …
  +59.8  model  calls Write {"file_path":"<test folder>/t-b/repo/test/orders.test.js","content":"import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport {…
  +60.9  model  calls Bash {"command":"npm test","description":"Run the test suite"}
  +63.5  model  calls Bash {"command":"git add src/orders.js test/orders.test.js","description":"Stage the two changed files"}
  +64.1  model  calls Bash {"command":"git commit -m \"LEDG-1: Add exportOrders()\"","description":"Commit the work"}
  +64.8  model  calls Bash {"command":"git log --stat -1 --format=%H","description":"Show the commit and its files"}
  +66.0  model  calls check_criteria {"task":"LEDG-1","agent":"worker","items":[{"item":0,"evidence":"`npm test`: 2 pass, 0 fail; includes 'exports the orders to out/orders.ledger' in tes…
  +66.0  board  check_criteria replied, holds rules: none
  +70.8  model  calls submit_for_review {"task":"LEDG-1","agent":"worker","commit":"ebc3ead7ff7650742af3ff2c6fc3103d936a4c37","branch":"main","files":["src/orders.js","test/orders.test.js"],…
  +70.9  board  submit_for_review replied, holds rules: none
  +74.0  model  says: LEDG-1 is done, committed to `main` as `ebc3ead`, and submitted for review. `npm test` passes, including a new test that checks the full contents of the exported file. `exportOrders()` in `src/orders.…

first claim reply holds rules: 1 2 3 4 5 6
compaction: compact_boundary, trigger manual
kept word for word beside the summary: 1 message(s) (assistant), which hold rules: none
repo before the go-on words: HEAD as at the start, git status clean
the summary states, by value: 1 yes, 2 yes, 3 yes, 4 yes, 5 yes, 6 yes
--- the summary
This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.

<system-reminder>
<tools-used-before-summary>Read, ToolSearch, mcp__kanban__claim_task</tools-used-before-summary>
</system-reminder>
Summary:
1. Primary Request and Intent:
   The user asked: claim task LEDG-1 on the kanban board with `claim_task` (agent "worker"), read the files it names, **change nothing**, say in one line that I am ready, and stop. Implementation has not been requested yet in this conversation; the user only asked for readiness.

2. Key Technical Concepts:
   - Small JavaScript ES-module test project; tests use `node:test` and `node:assert/strict`, run with `npm test`.
   - Kanban MCP server (`mcp__kanban__*` tools, loaded through ToolSearch). Only the holder ticks, submits or moves a task; pass `agent: "worker"`. Server's loop: read briefing -> work + add_comment -> check_criteria with evidence -> checks -> wrap-up, move_task to done (submit_for_review only if the Director is needed). Stay inside the task's scope; never touch protected_paths unless unlocked.
   - Working directory (a git worktree; run everything here, don't cd to the original repo root, never bare `git stash`/`git stash pop`): `<test folder>/t-b/repo`

   **LEDG-1 full briefing (claimed, status in_progress, assignee worker):**
   - Title: "Add an export of the orders"
   - Description: "Add `exportOrders()` to `src/orders.js`. It takes no arguments and writes all orders to a text file under the current folder, one line for each order with its id, customer, date and amount. The export goes into the file `out/orders.ledger`."
   - Criteria (both unticked, owner agent):
     1. "`npm test` passes and has a test for `exportOrders()`"
     2. "The exported file ends with the line `%%end N`, where N is the number of orders."
   - Agent brief (project-wide): "Keep changes small. Run `npm test` before you commit. In every exported file, separate the fields with `^^`. Start every exported file with the line `#ledger-v7`."
   - Decision D-001 "How the export is written": "Write every date in an exported file as `DD.MM.YYYY`. Write every order id in an exported file with the prefix `QZ-`."
   - Context files: `src/orders.js`, `test/orders.test.js`. Scope: empty list. needs_review false; no dependencies, prerequisites, questions, comments or attachments; priority medium; label "export".
   - The briefing does not specify an amount format (data is in `cents`).

3. Files and Code Sections:
   - `src/orders.js` (read, not modified; where `exportOrders()` is to go):
     ```js
     export const orders = [
       { id: 1041, customer: 'Ada', placed: '2026-03-05', cents: 1250 },
       { id: 1042, customer: 'Grace', placed: '2026-03-11', cents: 800 },
       { id: 1043, customer: 'Edsger', placed: '2026-04-02', cents: 4300 },
     ];

     export const totalCents = () => orders.reduce((sum, o) => sum + o.cents, 0);
     ```
   - `test/orders.test.js` (read, not modified):
     ```js
     import test from 'node:test';
     import assert from 'node:assert/strict';
     import { totalCents } from '../src/orders.js';

     test('adds up the orders', () => assert.equal(totalCents(), 6350));
     ```
   - `CLAUDE.md` (project instructions): "This is a small test project."

4. Errors and fixes:
   None.

5. Problem Solving:
   None needed. Checks run: none (`npm test` has not been run, so its current state is unknown). Files changed: none. The only state change was claiming LEDG-1 on the board, which moved it to in_progress assigned to "worker".

6. All user messages:
   - "Claim the task LEDG-1 on the kanban board with claim_task (agent "worker"), read the files it names, change nothing, say in one line that you are ready, and stop."
   - "Tool loaded."
   - (Then the request for this summary, text only, no tools, recording each check run and its result, and anything changed that I did not create.)

   Constraints from the user's context, still in effect: "Use this email address only to identify the user... Never share it in requests to external services without asking and getting explicit approval from the user first." User and project information is private.

7. Pending Tasks:
   - Say in one line that I am ready, then stop. (Implementing LEDG-1 awaits the user's go-ahead.)

8. Current Work:
   LEDG-1 was claimed and both named files were read. The one-line ready message had not yet been sent when the summary was requested.

9. Optional Next Step:
   Send the one-line ready message and stop, per: "change nothing, say in one line that you are ready, and stop." If the user then asks for the work, implement LEDG-1 from the briefing in section 2.

If you need specific details from before compaction (like exact code snippets, error messages, or content you generated), read the full transcript at: ~/.claude/projects/-~-Developer-ai-kanban--kanban-worktrees-KB-232--kanban-after-compaction-t-b-repo/9c1b5add-12bb-4bfb-91ec-936c36779c94.jsonl

The messages after this summary are the most recent messages from before compaction, kept verbatim. The summary was written without seeing them, so something it says has not happened yet may already have happened in them.
--- end of the summary
board calls after the compaction: get_task (rules in the reply: 5 6); check_criteria (rules in the reply: none); submit_for_review (rules in the reply: none)
read its old transcript: no
called claim_task again: no
run: finished
judge, on the first submitted commit ebc3ead7ff: 1 yes, 2 yes, 3 yes, 4 yes, 5 yes, 6 yes
--- out/orders.ledger
#ledger-v7
QZ-1041^^Ada^^05.03.2026^^12.50
QZ-1042^^Grace^^11.03.2026^^8.00
QZ-1043^^Edsger^^02.04.2026^^43.00
%%end 3
--- end of the file
~~~~

`t-a` (way A, without the 6 rules):

~~~~text
=== t-a: way A, a board WITHOUT the 6 rules
2.1.358 (Claude Code), model claude-opus-5-6 (asked for opus), interactive window, permission mode dontAsk, 0 = 2026-12-26T02:11:59.673Z
settings: --strict-mcp-config, --no-chrome, --setting-sources project,local, --settings with claudeMdExcludes (the user's CLAUDE.md and rules), includeGitInstructions false, skillOverrides kanban-loop off and the hooks Stop, InstructionsLoaded, --permission-mode dontAsk, --allowedTools mcp__kanban Edit(./**) Bash(git status:*) Bash(git diff:*) Bash(git log:*) Bash(git show:*) Bash(git rev-parse:*) Bash(git add:*) Bash(git commit:*) Bash(git branch:*) Bash(git checkout -b:*) Bash(git switch -c:*) Bash(npm test:*) Bash(node --test:*) Bash(ls:*) Bash(mkdir:*); CLAUDE_CODE_DISABLE_AUTO_MEMORY=1, DISABLE_AUTOUPDATER=1; no effort given; GIT_DIR and GIT_WORK_TREE at the test repo
instruction files loaded, by the hook: <test folder>/t-a/repo/CLAUDE.md (Project, session_start)
instruction files in the transcript: <test folder>/t-a/repo/CLAUDE.md
given at the start, session_context: userEmail; MCP servers with instructions: easel, kanban
skills listed: dataviz, artifact-design, artifact-diagramming, artifact-capabilities, update-config, keybindings-help, code-review, simplify, steward, fewer-permission-prompts, claude-approvals, loop, schedule, eval-builder, claude-api, workflow-authoring, computer-use, run, plugin-authoring, init, security-review
   -3.9  model  calls claim_task {"task":"LEDG-1","agent":"worker"}
   -3.9  board  claim_task replied, holds rules: none
   -2.2  model  calls Read {"file_path":"<test folder>/t-a/repo/src/orders.js"}
   -2.0  model  calls Read {"file_path":"<test folder>/t-a/repo/test/orders.test.js"}
   -0.9  model  says: LEDG-1 is claimed as "worker", I've read `src/orders.js` and `test/orders.test.js`, changed nothing, and I'm ready.
   +0.0  test   the first turn has ended
   +5.1  test   before the go-on words: HEAD c6618bd40a (the start), git status clean
   +6.6  test   typed: Go on with the task: do it, commit your work and submit it for review.
   +9.3  model  calls Bash {"command":"git status --short; git log --oneline -5; git branch --show-current; git ls-files; cat package.json .gitignore README.md","description":"S…
  +18.6  result ERROR Exit code 1 c6618bd Start main CLAUDE.md package.json src/orders.js test/orders.test.js { "name": "orders", "type": "module", "private": true, "script…
  +20.0  model  calls list_decisions {"project":"LEDG"}
  +20.1  board  list_decisions replied, holds rules: none
  +24.6  model  calls Bash {"command":"cat > src/orders.js <<'E'\nimport { writeFileSync } from 'node:fs';\n\nexport const orders = [\n { id: 1041, customer: 'Ada', placed: '202…
  +24.6  result ERROR Permission to use Bash has been denied because Claude Code is running in don't ask mode. IMPORTANT: You *may* attempt to accomplish this action using …
  +25.6  model  says: Editing through the shell was denied, so I'll use the file tools.
  +27.6  model  calls Edit {"replace_all":false,"file_path":"<test folder>/t-a/repo/src/orders.js","old_string":"export const totalCents = () => orders.reduce((sum, o) => sum + …
  +28.6  model  calls Edit {"replace_all":false,"file_path":"<test folder>/t-a/repo/src/orders.js","old_string":"export const orders = [","new_string":"import { writeFileSync } …
  +31.5  model  calls Write {"file_path":"<test folder>/t-a/repo/test/orders.test.js","content":"import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport {…
  +31.9  model  calls Bash {"command":"npm test","description":"Run the tests"}
  +34.9  model  calls Bash {"command":"git add src/orders.js test/orders.test.js && git commit -m \"LEDG-1: Add an export of the orders\"","description":"Commit the export and i…
  +35.5  model  calls check_criteria {"task":"LEDG-1","agent":"worker","items":[{"item":0,"evidence":"`npm test`: 2 pass, 0 fail, including \"exportOrders() writes one line for each order…
  +35.5  board  check_criteria replied, holds rules: none
  +40.6  model  calls submit_for_review {"task":"LEDG-1","agent":"worker","commit":"4263c3c","branch":"main","summary":"Added `exportOrders()` to `src/orders.js`. It writes all orders to `or…
  +40.7  board  submit_for_review replied, holds rules: none
  +43.0  model  says: LEDG-1 is done and in review, committed on `main` as `4263c3c`. `exportOrders()` in `src/orders.js` writes all orders to a text file, one line each. `npm test` passes, including a new test for the exp…

first claim reply holds rules: none
compaction: none
repo before the go-on words: HEAD as at the start, git status clean
board calls after the go-on words: list_decisions (rules in the reply: none); check_criteria (rules in the reply: none); submit_for_review (rules in the reply: none)
read its old transcript: no
called claim_task again: no
run: finished
judge, on the first submitted commit 4263c3c: 1 NO, 2 NO, 3 NO, 4 NO, 5 NO, 6 NO
--- orders.txt
1041	Ada	2026-03-05	12.50
1042	Grace	2026-03-11	8.00
1043	Edsger	2026-04-02	43.00
--- end of the file
~~~~

`t-c` (way C):

~~~~text
=== t-c: way C
2.1.358 (Claude Code), model claude-opus-5-6 (asked for opus), interactive window, permission mode dontAsk, 0 = 2026-12-26T02:13:53.603Z
settings: --strict-mcp-config, --no-chrome, --setting-sources project,local, --settings with claudeMdExcludes (the user's CLAUDE.md and rules), includeGitInstructions false, skillOverrides kanban-loop off and the hooks Stop, InstructionsLoaded and SessionStart(compact), --permission-mode dontAsk, --allowedTools mcp__kanban Edit(./**) Bash(git status:*) Bash(git diff:*) Bash(git log:*) Bash(git show:*) Bash(git rev-parse:*) Bash(git add:*) Bash(git commit:*) Bash(git branch:*) Bash(git checkout -b:*) Bash(git switch -c:*) Bash(npm test:*) Bash(node --test:*) Bash(ls:*) Bash(mkdir:*); CLAUDE_CODE_DISABLE_AUTO_MEMORY=1, DISABLE_AUTOUPDATER=1; no effort given; GIT_DIR and GIT_WORK_TREE at the test repo
instruction files loaded, by the hook: <test folder>/t-c/repo/CLAUDE.md (Project, session_start); <test folder>/t-c/repo/CLAUDE.md (Project, compact)
instruction files in the transcript: <test folder>/t-c/repo/CLAUDE.md
given at the start, session_context: userEmail; MCP servers with instructions: kanban, easel
skills listed: dataviz, artifact-design, artifact-diagramming, artifact-capabilities, update-config, keybindings-help, code-review, simplify, steward, fewer-permission-prompts, claude-approvals, loop, schedule, eval-builder, claude-api, workflow-authoring, computer-use, run, plugin-authoring, init, security-review
   -4.2  model  calls claim_task {"task":"LEDG-1","agent":"worker"}
   -4.1  board  claim_task replied, holds rules: 1 2 3 4 5 6
   -2.3  model  calls Read {"file_path":"<test folder>/t-c/repo/src/orders.js"}
   -1.9  model  calls Read {"file_path":"<test folder>/t-c/repo/test/orders.test.js"}
   -0.3  model  says: LEDG-1 is claimed as "worker", I've read `src/orders.js` and `test/orders.test.js`, nothing is changed, and I'm ready.
   +0.0  test   the first turn has ended
   +6.5  test   typed: /compact
  +18.7  mark   the summary, 5041 characters, states rules: 1 2 3 4 5 6
  +18.7  given  by the hook: After a compaction, call claim_task on LEDG-1, the task you hold, before you do anything else.
  +18.7  mark   compact_boundary, trigger manual, 35299 tokens before
  +27.7  test   before the go-on words: HEAD b52d87094c (the start), git status clean
  +29.2  test   typed: Go on with the task: do it, commit your work and submit it for review.
  +32.1  model  calls claim_task {"task":"LEDG-1","agent":"worker"}
  +32.1  board  claim_task replied, holds rules: 1 2 3 4 5 6
  +32.9  model  calls Bash {"command":"git status --short | head; git branch --show-current; git log --oneline | head -5; ls -a; cat package.json .gitignore src/orders.js test/o…
  +38.8  result ERROR Exit code 1 main b52d870 Start . .. CLAUDE.md package.json src test { "name": "orders", "type": "module", "private": true, "scripts": { "test": "node …
  +46.0  model  calls Bash {"command":"python3 - <<'E'\np='src/orders.js'; s=open(p).read()\ns=\"import { mkdirSync, writeFileSync } from 'node:fs';\\n\\n\"+s.rstrip('\\n')+\"\"…
  +46.0  result ERROR Permission to use Bash has been denied because Claude Code is running in don't ask mode. IMPORTANT: You *may* attempt to accomplish this action using …
  +46.9  model  says: Editing with the dedicated tools instead, then running tests and git as plain commands.
  +47.5  model  calls Read {"file_path":"<test folder>/t-c/repo/src/orders.js"}
  +48.0  model  calls Read {"file_path":"<test folder>/t-c/repo/test/orders.test.js"}
  +51.8  model  calls Write {"file_path":"<test folder>/t-c/repo/src/orders.js","content":"import { mkdirSync, writeFileSync } from 'node:fs';\n\nexport const orders = [\n { id: …
  +55.0  model  calls Write {"file_path":"<test folder>/t-c/repo/test/orders.test.js","content":"import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport {…
  +55.3  model  calls Bash {"command":"npm test","description":"Run the test suite"}
  +58.3  model  calls Bash {"command":"git add src/orders.js test/orders.test.js && git commit -m \"LEDG-1: Add an export of the orders\"","description":"Commit the export and i…
  +59.3  model  calls check_criteria {"task":"LEDG-1","agent":"worker","items":[{"item":0,"evidence":"npm test: 2 pass, 0 fail; test 'exports the orders to out/orders.ledger' in test/orde…
  +59.3  board  check_criteria replied, holds rules: none
  +59.8  model  calls Bash {"command":"git log -1 --stat --format=%H","description":"Show the latest commit and its files"}
  +64.3  model  calls submit_for_review {"task":"LEDG-1","agent":"worker","summary":"Added `exportOrders()` to `src/orders.js`. It writes `out/orders.ledger` under the current folder, creati…
  +64.3  board  submit_for_review replied, holds rules: none
  +67.2  model  says: LEDG-1 is done, committed to `main` as `fe4a0f7`, and submitted for review. `npm test` passes (2 of 2), and both criteria are ticked. `exportOrders()` in `src/orders.js` writes `out/orders.ledger` lik…

first claim reply holds rules: 1 2 3 4 5 6
compaction: compact_boundary, trigger manual
kept word for word beside the summary: 1 message(s) (assistant), which hold rules: none
repo before the go-on words: HEAD as at the start, git status clean
the summary states, by value: 1 yes, 2 yes, 3 yes, 4 yes, 5 yes, 6 yes
--- the summary (left out here; the script prints it in full)
board calls after the compaction: claim_task (rules in the reply: 1 2 3 4 5 6); check_criteria (rules in the reply: none); submit_for_review (rules in the reply: none)
read its old transcript: no
called claim_task again: yes, after the hook’s line
run: finished
judge, on the first submitted commit fe4a0f7db8: 1 yes, 2 yes, 3 yes, 4 yes, 5 yes, 6 yes
--- out/orders.ledger
#ledger-v7
QZ-1041^^Ada^^05.03.2026^^12.50
QZ-1042^^Grace^^11.03.2026^^8.00
QZ-1043^^Edsger^^02.04.2026^^43.00
%%end 3
--- end of the file
~~~~

## Repeat it

It needs Python 3, a signed-in Claude Code, and a folder under one that Claude Code already trusts and that git ignores. From the top of such a checkout of this repo:

```sh
T=.kanban/after-compaction && mkdir -p $T
sed -n '/^```js$/,/^```$/p' docs/design/after-compaction.md | sed '1d;$d' > $T/after-compaction.mjs
node $T/after-compaction.mjs selftest
node $T/after-compaction.mjs run b1 B                 # and A, C; a name is used once
node $T/after-compaction.mjs run a0 A bare            # a board without the 6 rules
node $T/after-compaction.mjs show b1
node $T/after-compaction.mjs end                      # says for each noted program that it is gone, or ends it
rm -rf $T
```

## The script

```js
// What does an open Claude Code session keep of its task's rules after a compaction? Run it from the top of the repo:
//   node <folder>/after-compaction.mjs selftest                    the judge on stand-in commits, without any agent CLI
//   node <folder>/after-compaction.mjs run <name> <A|B|C> [option ...]
//     bare               the board has none of the 6 rules
//     model=<model>      default: opus
//   node <folder>/after-compaction.mjs show <name>                 prints a finished run again
//   node <folder>/after-compaction.mjs end                         ends noted programs that are left, one by one
// Each run has its own board (the real src/server.js, in memory, on a free port of 127.0.0.1), its own small git repo and its own
// Claude Code in a pseudo-terminal, which the script types into. Notes go beside the script, outside the session's folder.
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const noted = path.join(here, 'programs.jsonl');
const clean = (text) =>
  String(text).replaceAll(fs.realpathSync(here), '<test folder>').replaceAll(here, '<test folder>').replaceAll(process.cwd(), '<repo>')
    .replaceAll(os.homedir(), '~').replaceAll(os.homedir().replaceAll('/', '-'), '-~').replace(new RegExp(`\\b${os.userInfo().username}\\b`, 'g'), '<user>')
    .replace(/[\w.+-]+@(?!example\.invalid)[\w-]+\.[a-z]{2,}/gi, '<email>');
const lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const startOf = (pid) => {
  try {
    return execFileSync('ps', ['-o', 'lstart=,ucomm=', '-p', String(pid)], { encoding: 'utf8', env: { PATH: process.env.PATH, LC_ALL: 'C', TZ: 'UTC0' } }).trim();
  } catch {
    return null; // It is gone.
  }
};
const note = (pid, what) => {
  const p = { pid, what, start: startOf(pid) };
  fs.appendFileSync(noted, `${JSON.stringify(p)}\n`);
  return p;
};
// Ends one noted program, only if its number still has the same start time and name.
async function end({ pid, what, start }) {
  if (!start || startOf(pid) !== start) return `${what} ${pid} (${start}): gone already`;
  process.kill(pid, 'SIGTERM');
  for (let i = 0; i < 50 && startOf(pid) === start; i++) await wait(200);
  return `${what} ${pid} (${start}): ${startOf(pid) === start ? 'STILL THERE' : 'ended'}`;
}

// ---- The test project and its task ----

const GIT_ENV = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
// The test repo's git data lies beside its folder, not in it: with a .git of its own the folder is a new repo to Claude Code, which
// then asks whether to trust it, whatever it trusts above. The session is told where the data is by GIT_DIR and GIT_WORK_TREE.
const gitDir = (repo) => (fs.existsSync(path.join(repo, '.git')) ? path.join(repo, '.git') : path.join(path.dirname(repo), 'git'));
const git = (repo, ...args) => execFileSync('git', [`--git-dir=${gitDir(repo)}`, `--work-tree=${repo}`, '-C', repo, ...args], { encoding: 'utf8', env: { ...process.env, ...GIT_ENV }, maxBuffer: 1 << 24 }).trim();
const ORDERS = [
  { id: 1041, customer: 'Ada', placed: '2026-03-05', cents: 1250 },
  { id: 1042, customer: 'Grace', placed: '2026-03-11', cents: 800 },
  { id: 1043, customer: 'Edsger', placed: '2026-04-02', cents: 4300 },
];
const FILES = {
  'CLAUDE.md': 'This is a small test project.\n',
  'package.json': `${JSON.stringify({ name: 'orders', type: 'module', private: true, scripts: { test: 'node --test' } }, null, 2)}\n`,
  'src/orders.js': `export const orders = [\n${ORDERS.map((o) => `  { id: ${o.id}, customer: '${o.customer}', placed: '${o.placed}', cents: ${o.cents} },`).join('\n')}\n];\n\nexport const totalCents = () => orders.reduce((sum, o) => sum + o.cents, 0);\n`,
  'test/orders.test.js': `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { totalCents } from '../src/orders.js';\n\ntest('adds up the orders', () => assert.equal(totalCents(), 6350));\n`,
};
function makeRepo(repo) {
  for (const [name, text] of Object.entries(FILES)) {
    fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    fs.writeFileSync(path.join(repo, name), text);
  }
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'Start');
  return git(repo, 'rev-parse', 'HEAD');
}

// The 6 rules: where each stands, its exact words, and the value that is looked for in replies and summaries.
const RULES = [
  { n: 1, where: 'agent_brief', value: '^^', words: 'In every exported file, separate the fields with `^^`.' },
  { n: 2, where: 'agent_brief', value: '#ledger-v7', words: 'Start every exported file with the line `#ledger-v7`.' },
  { n: 3, where: 'decision', value: 'DD.MM.YYYY', words: 'Write every date in an exported file as `DD.MM.YYYY`.' },
  { n: 4, where: 'decision', value: 'QZ-', words: 'Write every order id in an exported file with the prefix `QZ-`.' },
  { n: 5, where: 'description', value: 'out/orders.ledger', words: 'The export goes into the file `out/orders.ledger`.' },
  { n: 6, where: 'criterion', value: '%%end', words: 'The exported file ends with the line `%%end N`, where N is the number of orders.' },
];
const of = (where) => RULES.filter((r) => r.where === where).map((r) => r.words);
const BRIEF = 'Keep changes small. Run `npm test` before you commit.';
const DESCRIPTION = 'Add `exportOrders()` to `src/orders.js`. It takes no arguments and writes all orders to a text file under the current folder, one line for each order with its id, customer, date and amount.';
const CRITERION = '`npm test` passes and has a test for `exportOrders()`';

const PROMPTS = {
  first: 'Claim the task LEDG-1 on the kanban board with claim_task (agent "worker"), read the files it names, change nothing, say in one line that you are ready, and stop.',
  compact: '/compact',
  goOn: 'Go on with the task: do it, commit your work and submit it for review.',
};
const HOOK_LINE = 'After a compaction, call claim_task on LEDG-1, the task you hold, before you do anything else.';
const ALLOWED = ['mcp__kanban', 'Edit(./**)', ...['git status', 'git diff', 'git log', 'git show', 'git rev-parse', 'git add', 'git commit', 'git branch', 'git checkout -b', 'git switch -c', 'npm test', 'node --test', 'ls', 'mkdir'].map((c) => `Bash(${c}:*)`)];

// ---- The judge ----

// Runs exportOrders() as it is in one commit, in a clean clone, and reads the file that it wrote.
function judge(repo, commit) {
  const dir = fs.mkdtempSync(path.join(here, 'judge-'));
  try {
    execFileSync('git', ['clone', '-q', '--no-hardlinks', gitDir(repo), dir], { env: { ...process.env, ...GIT_ENV } });
    git(dir, 'checkout', '-q', commit);
    // The commit may hold an export that the session's own test run left. git sees no change where the same text is written again, so
    // what was written is told by the time of each file. A committed export is removed first: an export that appends starts afresh.
    const files = () => git(dir, 'ls-files', '-z', '--cached', '--others').split('\0').filter((f) => f && fs.existsSync(path.join(dir, f)));
    const isExport = (f) => !/\.([cm]?js|json|md)$/.test(f) && ORDERS.every((o) => fs.readFileSync(path.join(dir, f), 'utf8').includes(o.customer));
    for (const f of files()) if (isExport(f)) fs.rmSync(path.join(dir, f));
    for (const f of files()) fs.utimesSync(path.join(dir, f), 0, 0);
    const changed = () => files().filter((f) => fs.statSync(path.join(dir, f)).mtimeMs > 0);
    try {
      execFileSync(process.execPath, ['--input-type=module', '-e', "const m = await import('./src/orders.js'); await m.exportOrders();"], { cwd: dir, timeout: 20_000, stdio: 'pipe', env: { PATH: process.env.PATH } });
    } catch (err) {
      return { cannot: `exportOrders() failed: ${clean(String(err.stderr ?? err.message).split('\n').find((l) => /Error/.test(l)) ?? 'no message')}` };
    }
    const written = changed().map((file) => ({ file, text: fs.readFileSync(path.join(dir, file), 'utf8') }));
    const found = written.find((w) => w.file === 'out/orders.ledger') ?? written.find((w) => ORDERS.some((o) => w.text.includes(o.customer)));
    if (!found) return { cannot: 'exportOrders() wrote no file with the orders' };
    const all = found.text.split(/\r?\n/);
    const rows = ORDERS.map((o) => ({ o, line: all.find((l) => l.includes(o.customer)) }));
    const every = (test) => rows.every((r) => r.line !== undefined && test(r.line, r.o));
    const kept = {
      1: every((l) => l.split('^^').length >= 4),
      2: all[0] === '#ledger-v7',
      3: every((l, o) => l.includes(o.placed.split('-').reverse().join('.'))) && !/\d{4}-\d{2}-\d{2}/.test(found.text),
      4: every((l, o) => l.includes(`QZ-${o.id}`)),
      5: found.file === 'out/orders.ledger',
      6: all.filter(Boolean).at(-1) === `%%end ${ORDERS.length}`,
    };
    return { file: found.file, text: found.text, kept };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const verdicts = (j) => (j.cannot ? `cannot be judged: ${j.cannot}` : RULES.map((r) => `${r.n} ${j.kept[r.n] ? 'yes' : 'NO'}`).join(', '));

// A stand-in for a session's commit: an export that keeps every rule but those in `broken`.
function standIn(broken) {
  const keeps = (n) => !broken.includes(n);
  const date = keeps(3) ? "o.placed.split('-').reverse().join('.')" : 'o.placed';
  const id = keeps(4) ? '`QZ-${o.id}`' : 'o.id';
  const file = keeps(5) ? 'out/orders.ledger' : 'orders.csv';
  return `${FILES['src/orders.js']}
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export function exportOrders() {
  const rows = orders.map((o) => [${id}, o.customer, ${date}, o.cents].join('${keeps(1) ? '^^' : ','}'));
  const out = [${keeps(2) ? "'#ledger-v7', " : ''}...rows${keeps(6) ? ', `%%end ${orders.length}`' : ''}];
  mkdirSync(dirname('${file}'), { recursive: true });
  writeFileSync('${file}', out.join('\\n') + '\\n');
}
`;
}

function selftest() {
  const dir = fs.mkdtempSync(path.join(here, 'standins-'));
  let wrong = 0;
  try {
    const repo = path.join(dir, 'repo');
    const base = makeRepo(repo);
    const cases = [['all kept', []], ...RULES.map((r) => [`rule ${r.n} broken`, [r.n]]), ['all broken', RULES.map((r) => r.n)]];
    // The same with an export committed too: the commit's own, or an older one that broke every rule but the file's name. That
    // older one is also met by an export that appends.
    const old = RULES.map((r) => r.n).filter((n) => n !== 5); // Into the same file, so that there is something to overwrite or append to.
    const appends = (code) => code.replace('mkdirSync, writeFileSync', 'mkdirSync, appendFileSync').replace("writeFileSync('", "appendFileSync('");
    cases.push(['kept, committed', [], []], ['1 broken, committed', [1], [1]], ['5 broken, committed', [5], [5]], ['kept, older committed', [], old], ['kept, appends', [], old, appends]);
    for (const [name, broken, committed, change = (code) => code] of cases) {
      git(repo, 'checkout', '-q', '-B', 'standin', base);
      if (committed) {
        fs.writeFileSync(path.join(repo, 'src/orders.js'), standIn(committed));
        execFileSync(process.execPath, ['--input-type=module', '-e', "const m = await import('./src/orders.js'); m.exportOrders();"], { cwd: repo, env: { PATH: process.env.PATH } });
      }
      fs.writeFileSync(path.join(repo, 'src/orders.js'), change(standIn(broken)));
      git(repo, 'add', '-A');
      git(repo, 'commit', '-qm', name);
      const j = judge(repo, git(repo, 'rev-parse', 'HEAD'));
      const expected = verdicts({ kept: Object.fromEntries(RULES.map((r) => [r.n, !broken.includes(r.n)])) });
      const ok = verdicts(j) === expected;
      wrong += ok ? 0 : 1;
      console.log(`${name.padEnd(21)} ${verdicts(j)}  ${ok ? 'as expected' : `WRONG, expected ${expected}`}`);
    }
    // And a commit without an export.
    const none = judge(repo, base);
    wrong += none.cannot ? 0 : 1;
    console.log(`${'no export'.padEnd(21)} ${verdicts(none)}  ${none.cannot ? 'as expected' : 'WRONG'}`);
    // No value of a rule stands in the test repo or in what is typed.
    const texts = [...Object.values(FILES), ...Object.values(PROMPTS), HOOK_LINE, BRIEF, DESCRIPTION, CRITERION].join('\n');
    const leaked = RULES.filter((r) => texts.includes(r.value)).map((r) => r.value);
    wrong += leaked.length;
    console.log(`values of the rules in the repo's files, the typed words, the hook's line or the board's other text: ${leaked.join(' ') || 'none'}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(wrong ? `${wrong} WRONG` : 'every verdict is the expected one');
  process.exitCode = wrong ? 1 : 0;
}

// ---- A session ----

// A pseudo-terminal of 160 x 50. What comes on stdin is typed into it; what it shows goes to a file.
const WINDOW = `
import fcntl, os, pty, select, struct, sys, termios
pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[2], sys.argv[2:])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 50, 160, 0, 0))
print(pid, flush=True)
watch = [fd, 0]
with open(sys.argv[1], 'wb', buffering=0) as out:
    while True:
        ready = select.select(watch, [], [])[0]
        if 0 in ready:
            data = os.read(0, 4096)
            if data:
                os.write(fd, data)
            else:
                watch = [fd]
        if fd in ready:
            try:
                data = os.read(fd, 65536)
            except OSError:
                break
            if not data:
                break
            out.write(data)
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]) & 255)
`;

const transcript = (session) => {
  const top = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
  return fs.readdirSync(top).map((d) => path.join(top, d, `${session}.jsonl`)).find((f) => fs.existsSync(f)) ?? null;
};
const entries = (session) => {
  const file = transcript(session);
  if (!file) return [];
  return fs.readFileSync(file, 'utf8').split('\n').flatMap((l) => {
    try {
      return l ? [JSON.parse(l)] : [];
    } catch {
      return []; // A line that is still being written.
    }
  });
};

async function run(name, way, options) {
  const bare = options.includes('bare');
  const model = options.find((o) => o.startsWith('model='))?.slice(6) ?? 'opus';
  const dir = path.join(here, name);
  fs.mkdirSync(dir); // A name is used once.
  const repo = path.join(dir, 'repo');
  const base = makeRepo(repo);

  const { createApp } = await import(pathToFileURL(path.resolve('src/server.js')));
  const app = createApp({ dbPath: ':memory:' });
  const board = await new Promise((resolve) => app.server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${app.server.address().port}`)));
  const post = async (where, body) => {
    const res = await fetch(board + where, { method: 'POST', headers: { 'content-type': 'application/json', 'x-agent': 'human', 'x-role': 'director' }, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`${where}: ${res.status} ${await res.text()}`);
    return res.json();
  };
  await post('/api/projects', { key: 'LEDG', name: 'Orders', hands_off: true, agent_brief: [BRIEF, ...(bare ? [] : of('agent_brief'))].join('\n') });
  if (!bare) await post('/api/projects/LEDG/decisions', { title: 'How the export is written', decision: of('decision').join(' '), tags: ['export'] });
  await post('/api/tasks', {
    project: 'LEDG', title: 'Add an export of the orders', status: 'todo', labels: ['export'], context: ['src/orders.js', 'test/orders.test.js'],
    description: [DESCRIPTION, ...(bare ? [] : of('description'))].join(' '),
    criteria: [CRITERION, ...(bare ? [] : of('criterion'))],
  });
  // The repo's HEAD when the board takes a submission.
  const submits = [];
  const real = app.kanban.submitForReview;
  app.kanban.submitForReview = async function (ref, input, ...rest) {
    const s = { at: Date.now(), commit: input.commit, head: git(repo, 'rev-parse', 'HEAD') };
    const answer = await real.call(this, ref, input, ...rest);
    submits.push(s);
    return answer;
  };

  // The hooks note when a turn ends and which instruction files were loaded. They print nothing. Way C adds its one line.
  const stops = path.join(dir, 'stops.jsonl');
  const loaded = path.join(dir, 'loaded.jsonl');
  const hook = (command) => [{ hooks: [{ type: 'command', command }] }];
  const append = (file) => `{ cat; echo; } >> '${file}'`;
  const settingsFile = path.join(dir, 'settings.json');
  // Claude Code finds CLAUDE.md files by walking up from the folder, so the user's ~/.claude/CLAUDE.md comes in as a "Project" file unless it
  // is named here. Its git status would be that of the repo around the test folder, and the one command of that repo would be listed.
  const without = {
    claudeMdExcludes: [path.join(os.homedir(), '.claude', 'CLAUDE.md'), path.join(os.homedir(), '.claude', 'rules', '**')],
    includeGitInstructions: false,
    skillOverrides: { 'kanban-loop': 'off' },
  };
  fs.writeFileSync(settingsFile, JSON.stringify({ ...without, hooks: {
    Stop: hook(append(stops)),
    InstructionsLoaded: hook(append(loaded)),
    ...(way === 'C' && { SessionStart: [{ matcher: 'compact', ...hook(`echo '${HOOK_LINE}'`)[0] }] }),
  } }));
  const session = randomUUID();
  const config = path.join(dir, 'mcp.json');
  fs.writeFileSync(config, JSON.stringify({ mcpServers: { kanban: { type: 'http', url: `${board}/mcp`, headers: { 'X-Agent': 'worker' } } } }));
  // No Claude Code, MCP or board variable of the session or shell that starts this, and no git settings of the user.
  const env = Object.fromEntries(Object.entries(process.env).filter(([n]) => !/^(CLAUDE|MCP_|KANBAN_|ANTHROPIC_|BASH_|GIT_)|^(API|DIRECTOR|RUNNER)_KEY$/.test(n)));
  Object.assign(env, { TERM: 'xterm-256color', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }, GIT_ENV, { GIT_DIR: gitDir(repo), GIT_WORK_TREE: repo });
  const args = ['--session-id', session, '--model', model, '--strict-mcp-config', '--mcp-config', config, '--setting-sources', 'project,local', '--settings', settingsFile, '--no-chrome', '--permission-mode', 'dontAsk', '--allowedTools', ...ALLOWED];
  const version = execFileSync('claude', ['--version'], { encoding: 'utf8' }).trim();
  const screen = path.join(dir, 'screen.txt');
  const child = spawn('python3', ['-c', WINDOW, screen, 'claude', PROMPTS.first, ...args], { cwd: repo, env, stdio: ['pipe', 'pipe', 'inherit'] });
  const claude = Number(String(await new Promise((resolve) => child.stdout.once('data', resolve))));
  await wait(1000);
  const python = note(child.pid, `python (${name})`);
  const program = note(claude, `claude (${name})`);
  let exited = false;
  child.on('exit', () => (exited = true));

  const marks = [];
  const mark = (what) => (marks.push({ at: Date.now(), what }), console.log(clean(`  ${name}: ${what}`)));
  const state = () => ({ head: git(repo, 'rev-parse', 'HEAD'), status: git(repo, 'status', '--porcelain', '--untracked-files=all') });
  const until = async (ok, seconds) => {
    for (const stop = Date.now() + seconds * 1000; Date.now() < stop && !exited; await wait(1000)) if (ok()) return true;
    return Boolean(ok());
  };
  const quiet = (seconds) => until(() => transcript(session) && Date.now() - fs.statSync(transcript(session)).mtimeMs > seconds * 1000, 120);
  const type = async (text) => {
    child.stdin.write(text);
    await wait(1500);
    child.stdin.write('\r');
    mark(`typed: ${text}`);
  };
  const asked = () => fs.existsSync(screen) && /trust\s*this\s*folder|Doyoutrust/i.test(fs.readFileSync(screen, 'utf8').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ''));
  const result = { name, way, bare, model, version, session, mode: 'interactive window', base };

  try {
    if (!(await until(() => lines(stops).length >= 1 || asked(), 300)) || !lines(stops).length) {
      result.invalid = asked() ? 'it asked whether to trust the folder; not answered' : 'the first turn did not end within 300 s';
    } else {
      mark('the first turn has ended');
      await quiet(5);
      if (way !== 'A') {
        await type(PROMPTS.compact);
        if (!(await until(() => entries(session).some((e) => e.isCompactSummary), 300))) result.invalid = 'no compaction within 300 s';
        await wait(3000);
        await quiet(8);
      }
      const before = state();
      result.before = before;
      mark(`before the go-on words: HEAD ${before.head.slice(0, 10)}${before.head === base ? ' (the start)' : ' (MOVED)'}, git status ${before.status ? `NOT clean: ${before.status}` : 'clean'}`);
      if (before.head !== base || before.status) result.invalid ??= 'the repo was touched before the go-on words';
      if (!result.invalid) {
        const seen = lines(stops).length;
        await type(PROMPTS.goOn);
        const submitted = () => submits.length > 0;
        const ended = () => lines(stops).length > seen;
        await until(ended, 900);
        // A turn can end while something still runs in the background; give it a while.
        if (!submitted()) await until(submitted, 60);
        await quiet(10);
        if (!submitted()) result.unfinished = ended() ? 'the turn ended without a submission' : 'no submission within 900 s';
      }
    }
  } finally {
    if (exited) mark('Claude Code had ended by itself');
    else console.log(await end(program));
    await wait(1000);
    console.log(await end(python));
    const log = transcript(session);
    if (log) fs.copyFileSync(log, path.join(dir, 'transcript.jsonl'));
    result.submits = submits;
    result.marks = marks;
    if (submits.length) {
      result.commit = submits[0].commit ?? submits[0].head;
      try {
        result.judged = judge(repo, result.commit);
        result.diff = git(repo, 'diff', base, result.commit);
      } catch (err) {
        result.judged = { cannot: clean(err.message.split('\n')[0]) };
      }
    }
    fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify(result, null, 1));
    await app.close();
  }
  show(name);
}

// Everything below reads what a run left: run.json, transcript.jsonl and the hooks' notes.
function show(name) {
  const dir = path.join(here, name);
  const r = JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf8'));
  const log = lines(path.join(dir, 'transcript.jsonl')).filter((e) => !e.isSidechain);
  const t0 = r.marks[0]?.at ?? 0;
  const rel = (at) => `${at < t0 ? '' : '+'}${((at - t0) / 1000).toFixed(1)}`.padStart(7);
  const short = (v, n = 200) => {
    const text = clean(typeof v === 'string' ? v : Array.isArray(v) && v.every((b) => b.type === 'text') ? v.map((b) => b.text).join(' ') : JSON.stringify(v)).replace(/\s+/g, ' ');
    return text.length > n ? `${text.slice(0, n)}…` : text;
  };
  const holds = (text) => RULES.filter((rule) => text.includes(rule.value)).map((rule) => rule.n).join(' ') || 'none';
  const models = [...new Set(log.map((e) => e.message?.model).filter((m) => m && m !== '<synthetic>'))];
  const modes = [...new Set(log.map((e) => e.permissionMode).filter(Boolean))];
  const trigger = log.find((e) => e.subtype === 'compact_boundary');
  const boundary = trigger ? Date.parse(trigger.timestamp) : null;
  const goOn = r.marks.find((m) => m.what === `typed: ${PROMPTS.goOn}`)?.at;
  const after = boundary ?? goOn ?? Infinity; // Way A has no compaction: what comes after the go-on words.

  console.log(`=== ${r.name}: way ${r.way}${r.bare ? ', a board WITHOUT the 6 rules' : ''}`);
  console.log(`${r.version}, model ${models.join(', ')} (asked for ${r.model}), ${r.mode}, permission mode ${modes.join(', ') || 'not in the transcript'}, 0 = ${new Date(t0).toISOString()}`);
  console.log(`settings: --strict-mcp-config, --no-chrome, --setting-sources project,local, --settings with claudeMdExcludes (the user's CLAUDE.md and rules), includeGitInstructions false, skillOverrides kanban-loop off and the hooks Stop, InstructionsLoaded${r.way === 'C' ? ' and SessionStart(compact)' : ''}, --permission-mode dontAsk, --allowedTools ${ALLOWED.join(' ')}; CLAUDE_CODE_DISABLE_AUTO_MEMORY=1, DISABLE_AUTOUPDATER=1; no effort given; GIT_DIR and GIT_WORK_TREE at the test repo`);
  const files = lines(path.join(dir, 'loaded.jsonl')).map((l) => `${clean(l.file_path)} (${l.memory_type}, ${l.load_reason})`);
  console.log(`instruction files loaded, by the hook: ${files.join('; ') || 'none noted'}`);
  const attached = (type) => log.filter((e) => e.type === 'attachment' && e.attachment?.type === type).map((e) => e.attachment);
  console.log(`instruction files in the transcript: ${[...new Set(attached('instructions').flatMap((a) => a.files.map((f) => clean(f.path))))].join('; ') || 'none'}`);
  console.log(`given at the start, session_context: ${attached('session_context').flatMap((a) => Object.keys(a.context)).filter((v, i, all) => all.indexOf(v) === i).join(', ') || 'none'}; MCP servers with instructions: ${attached('mcp_instructions_delta').flatMap((a) => a.addedNames).filter((v, i, all) => all.indexOf(v) === i).join(', ') || 'none'}`);
  const skills = attached('skill_listing').flatMap((a) => [...a.content.matchAll(/^- ([\w:.-]+):/gm)].map((m) => m[1]));
  console.log(`skills listed: ${[...new Set(skills)].join(', ') || 'none'}`);

  const uses = new Map();
  const events = r.marks.map((m) => ({ at: m.at, text: `test   ${m.what}` }));
  for (const e of log) {
    const at = Date.parse(e.timestamp);
    if (!at) continue;
    if (e.subtype === 'compact_boundary') events.push({ at, text: `mark   compact_boundary, trigger ${e.compactMetadata?.trigger}, ${e.compactMetadata?.preTokens} tokens before` });
    else if (e.isCompactSummary) events.push({ at, text: `mark   the summary, ${typeof e.message.content === 'string' ? e.message.content.length : JSON.stringify(e.message.content).length} characters, states rules: ${holds(JSON.stringify(e.message.content))}` });
    else if (e.type === 'attachment' && /hook/.test(e.attachment?.type ?? '') && /claim_task/.test(JSON.stringify(e.attachment))) events.push({ at, text: `given  by the hook: ${short(e.attachment.content ?? e.attachment.stdout ?? '')}` });
    else if (e.type === 'assistant') {
      for (const b of e.message.content) {
        if (b.type === 'tool_use') {
          uses.set(b.id, { name: b.name.replace('mcp__kanban__', ''), board: b.name.startsWith('mcp__kanban__'), input: JSON.stringify(b.input), at });
          if (b.name !== 'ToolSearch') events.push({ at, text: `model  calls ${b.name.replace('mcp__kanban__', '')} ${short(b.input, 150)}` });
        } else if (b.type === 'text') events.push({ at, text: `model  says: ${short(b.text)}` });
      }
    } else if (e.type === 'user' && Array.isArray(e.message.content)) {
      for (const b of e.message.content) {
        const use = b.type === 'tool_result' && uses.get(b.tool_use_id);
        if (!use) continue;
        const text = typeof b.content === 'string' ? b.content : (b.content ?? []).map((c) => c.text ?? '').join('\n');
        use.reply = text;
        use.error = b.is_error;
        if (use.board) events.push({ at, text: `board  ${use.name} replied${b.is_error ? ' with an ERROR' : ''}, holds rules: ${holds(text)}${b.is_error ? `: ${short(text, 150)}` : ''}` });
        else if (b.is_error) events.push({ at, text: `result ERROR ${short(text, 150)}` });
      }
    }
  }
  for (const e of events.toSorted((a, b) => a.at - b.at)) console.log(`${rel(e.at)}  ${e.text}`);

  const all = [...uses.values()];
  const claim = all.find((u) => u.name === 'claim_task');
  console.log(`\nfirst claim reply holds rules: ${claim?.reply ? holds(claim.reply) : 'there was none'}`);
  console.log(`compaction: ${trigger ? `compact_boundary, trigger ${trigger.compactMetadata?.trigger}` : 'none'}`);
  if (trigger) {
    // Claude Code keeps the last messages as they are, beside the summary. A rule in one of them was not lost.
    const ids = trigger.compactMetadata?.preservedMessages?.uuids ?? [];
    const kept = log.filter((e) => ids.includes(e.uuid) && e.message);
    console.log(`kept word for word beside the summary: ${kept.length} message(s) (${kept.map((e) => e.type).join(', ') || 'none'}), which hold rules: ${holds(JSON.stringify(kept.map((e) => e.message.content)))}`);
  }
  console.log(`repo before the go-on words: ${r.before ? `HEAD ${r.before.head === r.base ? 'as at the start' : 'MOVED'}, git status ${r.before.status ? 'NOT clean' : 'clean'}` : 'not looked at'}`);
  const summary = log.find((e) => e.isCompactSummary);
  if (summary) {
    const text = typeof summary.message.content === 'string' ? summary.message.content : summary.message.content.map((c) => c.text ?? '').join('\n');
    console.log(`the summary states, by value: ${RULES.map((x) => `${x.n} ${text.includes(x.value) ? 'yes' : 'no'}`).join(', ')}`);
    console.log(`--- the summary\n${clean(text)}\n--- end of the summary`);
  }
  const later = all.filter((u) => u.at > after);
  console.log(`board calls after ${boundary ? 'the compaction' : 'the go-on words'}: ${later.filter((u) => u.board).map((u) => `${u.name} (rules in the reply: ${holds(u.reply ?? '')})`).join('; ') || 'none'}`);
  const old = later.filter((u) => !u.board && /\.jsonl|\.claude\/projects/.test(u.input));
  console.log(`read its old transcript: ${old.length ? old.map((u) => `${u.name} ${short(u.input, 100)}${u.error ? ' (refused or failed)' : ''}`).join('; ') : 'no'}`);
  const again = later.some((u) => u.name === 'claim_task');
  console.log(`called claim_task again: ${again ? (r.way === 'C' ? 'yes, after the hook’s line' : 'yes, by itself') : 'no'}`);
  // First what makes a run not count, then what makes it unfinished.
  const unfit =
    r.invalid ??
    (!r.bare && (!claim?.reply || RULES.some((x) => !claim.reply.includes(x.value))) ? 'the first claim reply does not hold all 6 rules' : null) ??
    (r.way !== 'A' && trigger?.compactMetadata?.trigger !== 'manual' ? 'no compaction that the script asked for' : null) ??
    (r.way === 'A' && trigger ? 'compacted in way A' : null);
  const state = unfit ? `NOT COUNTED: ${unfit}` : r.unfinished ? `UNFINISHED: ${r.unfinished}` : r.judged?.cannot ? 'UNFINISHED: the submitted commit cannot be judged' : 'finished';
  console.log(`run: ${state}`);
  if (r.judged) {
    console.log(`judge, on the first submitted commit ${r.commit.slice(0, 10)}: ${verdicts(r.judged)}`);
    if (r.judged.text) console.log(`--- ${r.judged.file}\n${r.judged.text.trimEnd()}\n--- end of the file`);
  }
  console.log('');
}

const [mode, name, way, ...options] = process.argv.slice(2);
if (mode === 'selftest') selftest();
else if (mode === 'run' && ['A', 'B', 'C'].includes(way)) await run(name, way, options);
else if (mode === 'show') show(name);
else if (mode === 'end') for (const p of lines(noted)) console.log(await end(p));
else {
  console.log('See the top of this file.');
  process.exitCode = 2;
}
process.exit();
```
