---
description: Start an AI Kanban autonomous loop, launch a visible side-by-side Gemini (agy) terminal, and join the loop
argument-hint: [PROJECT_KEY] <goal description>
---

Start an autonomous AI Kanban project loop, open a visible side-by-side Gemini (`agy`) terminal so the user can watch both agents live, and then immediately join the loop yourself.

User request: `$ARGUMENTS`

Follow these steps in order:

1. **Resolve project key and goal**
   - Call the `kanban` MCP tool `list_projects`.
   - If the first word of `$ARGUMENTS` matches an existing project key (case-insensitive), use it as `PROJECT` and the rest of `$ARGUMENTS` as `GOAL`.
   - Otherwise, check whether any project's `repo_path` matches the current working directory (`pwd`); if so, use that project's key as `PROJECT` and all of `$ARGUMENTS` as `GOAL`.
   - If only one project exists on the board and no key was supplied, use it.
   - If the project still cannot be determined, ask the user which project key to use (or offer to create one with `create_project`) and stop before launching.

2. **Start the loop on the board**
   - Call the `kanban` MCP tool `loop_start` with:
     - `project`: `<PROJECT>`
     - `agent`: `"claude"`
     - `participants`: `["claude", "antigravity"]`
     - `reset_iterations`: `true`
     - `goal`: `<GOAL>` (omit `goal` only if the user gave no goal text and wants to reuse the existing saved goal)
   - If `loop_start` fails because `hands_off` is not enabled on that project, tell the user to enable Hands-off mode on the board (or start the board with `KANBAN_HANDS_OFF=1`) and stop.

3. **Launch the visible Gemini (`agy`) terminal side-by-side**
   - Run this command via Bash (replace `<PROJECT>` with the resolved uppercase project key):
     ```bash
     node scripts/launch-gemini-loop.js <PROJECT> --cwd "$(pwd)"
     ```
   - This automatically checks/registers the `kanban` MCP server in `agy`, opens it next to this one (a pane when you're in tmux, else an Apple Terminal window on a Mac, else a new tmux session: the output then says how to attach), starts the runner if the project has its work checked or merged by one, and starts `agy --mode auto -i "<kickoff prompt>"` so Gemini immediately begins calling `loop_next_turn`.
   - The window is supervised: if Gemini runs out of usage (or its CLI crashes or goes silent) while the loop is running, the supervisor swaps Codex in by itself. The board replaces participant `"antigravity"` with `"codex"`, hands Gemini's unfinished claims back, and `codex` starts in the same window. When Codex runs out in turn, Gemini gets the seat back the same way, and so on until the loop is over; if both are out, the window waits for usage to come back, and `loop_status` says so in `out_of_usage`. You don't need to do anything: your partner's name simply changes.
   - If it says that an agent would stop at a question such as "Trust this folder?", tell the user, with what to do about it. Never answer it yourself: that is saved, and lets the folder's settings run code. If it opened no terminal because of that and names Codex as able to start, run it again with the options it gives.
   - Report in one short line that the loop for `<PROJECT>` is running and the Gemini terminal is open side-by-side (include the window ID, or the `tmux attach` command, from the launcher output and the board URL `http://localhost:8080`).

4. **Immediately join the loop in this Claude Code terminal**
   - Repeatedly call `loop_next_turn` with `{"project": "<PROJECT>", "agent": "claude", "wait_seconds": 55}` until it returns `action: "stop"`.
   - Always pass `agent: "claude"` on every `kanban` MCP call so peer review and task ownership remain distinct from your partner (`"antigravity"`, or `"codex"` after a swap).
   - Handle each returned `action` thoroughly:
     - `"plan"`: triage backlog tasks into `todo` and/or create concrete, well-scoped tasks toward the goal (with `criteria`, `context`, `scope`). When the turn names `failing_tasks`, rewrite or split those first. Once everything in the goal is genuinely built and verified with zero open tasks remaining, call `loop_complete` with `mode: "propose"`.
     - `"implement"`: read the full briefing (`agent_brief`, `checkpoint`, `criteria`, `context`, `comments`), implement or rework the task in its `workspace` if the turn names one (create the worktree with the command given), tick criteria with `check_criteria` + evidence, run required checks (unless the turn names what the runner runs: then run only the tests covering your change and any optional checks it names), commit your changes, and call `submit_for_review` with the commit. If a runner checks the project, what you submit is run on a clean checkout and comes back if it fails.
     - `"review"`: inspect the handoff, diff, criteria and verification steps, run checks, and call `review_task` (`verdict: "accept"` or `"changes"`). Feedback that would apply to other tasks too also goes in `lesson`, as one general sentence.
     - `"verify_completion"`: independently audit all work against the project goal and run checks/tests, then call `loop_complete` with `mode: "verify"` and `verdict: "accept"` or `"reject"`.
     - `"wait"`: immediately call `loop_next_turn` again with `wait_seconds: 55`. If you want to check on Gemini's terminal after several waits, you can run `node scripts/launch-gemini-loop.js <PROJECT> --peek`. If the loop sits waiting on your partner for several turns, peek. A window that says it is waiting for usage to come back is handled: carry on. If it shows a usage-limit error that has sat there for minutes and no swap has happened (`loop_status` still lists the same partner), swap it yourself: `node scripts/launch-gemini-loop.js <PROJECT> --cli codex --replace antigravity --cwd "$(pwd)"` when `"antigravity"` is the one out, or `--cli gemini --replace codex` when it is `"codex"`, then carry on.
     - `"stop"`: summarize the final outcome and stop.
