# Can an open Claude session wait longer than 55 seconds in one call?

This is the report of KB-201, for the bet B-015. It was measured on 25 December 2026 with Claude Code 2.1.358 on one Mac (macOS 26, Node 24.15), with the code at d9b0137.

**3 of 3 ways have a clear answer: one no, two yes.**

| Way | Is a 240 s wait held? |
|---|---|
| 1. Today's server, default client settings | **No.** Claude Code gave up after 60.0 s, in both calls. |
| 2. Today's server, longer client timeout | **Yes**, in all 5 runs. |
| 3. Server that starts a streamed answer at once, default client settings | **Yes**, in all 5 runs. |

**A longer wait saves model calls.** For 8 minutes of waiting, 55 s took 10 model calls, 110 s took 6 and 240 s took 5.

**The price of 240 s:** Claude Code moves every call that runs past 120 s to the background, and the model answers that with one more short message. That cost one model call for each wait and nothing else. All 14 calls that were moved in a window brought their result back whole and woke the session, and no session started a second wait meanwhile.

**This meets outcome 2 of B-015:** with today's server, 240 s works, but only with a longer client timeout.

**Next step, by that outcome:** propose that the setup text and the installer write `"timeout": 300000` into the board's entry in Claude Code's MCP config, and that only sessions set up this way are told 240. Everybody else stays at 55 s. This task changed no code and no other text.

Three things to weigh in that proposal:

- **Never say 240 without the timeout.** Such a session gets an error after 60 seconds instead of an answer. The one here went back to 55 s by itself after two of them, but that can't be relied on. `loop_next_turn`'s description reaches every client, so it has to stay at 55.
- **Streaming works too** (the condition of outcome 3). It needs no setup on each machine, but it changes the server's answer. The timeout is the smaller step.
- **110 s is almost as good for long waits.** By arithmetic, an hour of waiting is about 64 model calls at 55 s, 32 at 110 s and 30 at 240 s. A 110 s call is never moved to the background, so it doesn't depend on that. It needs the longer timeout or the stream as well.

Outcome 4 isn't met: the extra message doesn't eat the saving, nothing was lost, and there were never two waits at once. The 110 s runs that it asks for were done anyway.

## The runs

Each run had its own board and its own Claude Code session. Unless the table says otherwise, the model was opus (`claude-opus-5-6`) and the session was an interactive window.

"Moved" means that Claude Code moved the call to the background after 120 s. "Next" is what the session did then. "Whole" means that the full text of the board's answer is in the session's transcript.

### 240 s

| Run | Way | First call, UTC | Held | Moved | Next | Second wait | Result |
|---|---|---|---|---|---|---|---|
| `w1-240-a` | 1 | 22:42:19 to 22:43:19 | 60.0 s, then an error | no | tried 240 s again (60.0 s, same error), then went to 55 s by itself | no | none |
| `w2-240-a` | 2 | 22:42:19 to 22:46:19 | 240.0 s | yes | one message, then waited | no | whole, woke it |
| `w2-240-b` | 2 | 22:51:17 to 22:55:17 | 240.0 s | yes | the same | no | whole, woke it |
| `w2-240-c` | 2 | 22:51:16 to 22:55:16 | 240.0 s | yes | the same | no | whole, woke it |
| `w2-240-work` | 2 | 22:51:16 to 22:54:36 | until work came at 200.0 s | yes | the same | no | whole, woke it |
| `w3-240-a` | 3 | 22:42:19 to 22:46:19 | 240.0 s | yes | the same | no | whole, woke it |
| `w3-240-b` | 3 | 22:51:16 to 22:55:16 | 240.0 s | yes | the same | no | whole, woke it |
| `w3-240-c` | 3 | 22:51:16 to 22:55:16 | 240.0 s | yes | the same | no | whole, woke it |
| `w3-240-work` | 3 | 22:51:17 to 22:54:37 | until work came at 200.0 s | yes | the same | no | whole, woke it |

- The fifth run of ways 2 and 3 is the 8-minute one below. In both, the two calls were moved one after the other, with the same result.
- **Work at 200 s:** a task became ready on the board, with a random word in its description. The session was woken at once, and its comment with that word was on the board within 3 s, in both ways.
- **Way 1** failed at 240 s without being moved to the background. That alone does not settle 110 s for that way, so 110 s was tried too (`w1-110`). It was cut after 60.0 s as well, twice. For way 1, 110 s is a no.

### 110 s

| Run | Way | Held | Moved | Second wait | Result |
|---|---|---|---|---|---|
| `w1-110` | 1 | 60.0 s, then an error, twice | no | no | none |
| `w2-110-8min` | 2 | 110.0 s, 4 times, then until the stop | no | no | whole |
| `w3-110-8min` | 3 | 110.0 s, 4 times, then until the stop | no | no | whole |
| `w2-110-work` | 2 | until work came at 90.0 s | no | no | whole, the word was back after 2.5 s |
| `w3-110-work` | 3 | until work came at 90.0 s | no | no | whole, the word was back after 2.0 s |

### 8 minutes of waiting

Nothing happened on the board for 480 s. Then the loop was stopped, which ends the call that is held. One run for each row.

| Run | Way | Wait | Tool calls, by arithmetic | Tool calls | Model calls | Tokens read from the cache |
|---|---|---|---|---|---|---|
| `base-55` | 1 | 55 s | 9 | 9 | **10** | 435,409 |
| `w2-110-8min` | 2 | 110 s | 5 | 5 | **6** | 262,804 |
| `w3-110-8min` | 3 | 110 s | 5 | 5 | **6** | 262,804 |
| `w2-240-8min` | 2 | 240 s | 2 | 2 | **5** | 220,994 |
| `w3-240-8min` | 3 | 240 s | 2 | 2 | **5** | 216,722 |
| `nobg-240-8min` | 2, never moved | 240 s | 2 | 2 | **3** | 140,683 |

- **How model calls were counted:** the different `message.id`s of the `assistant` lines in the session's transcript, from the one with the first `loop_next_turn` on. One answer of the model can take several lines, and they share the id. Each count includes the closing message after the stop. The search for the tool at the start (one more call in each run) is left out.
- **Tool calls** are the `loop_next_turn` blocks in the same lines. The board saw the same number.
- **Tokens** are for the whole session, with the search. This was a new session with little in it. In a session that has worked for hours, each model call reads far more, so the share that is saved stays about the same and the amount grows.
- **The hour above** is arithmetic from these runs: a wait plus about 1.4 s until the next one, with one model call for each wait, and two where the call is moved.

### Extra runs

They answer questions that the three ways leave open. They don't count for the verdict.

| Run | What | Result |
|---|---|---|
| `nobg-240-8min` | Way 2 with `CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS=0` | Held for 240.0 s and never moved: 3 model calls in 8 minutes, the lowest. One run. The variable holds for every MCP server of the session. |
| `w2-240-sonnet` | Way 2 with `claude-sonnet-5-6` | The same as with opus. |
| `w2-240-haiku` | Way 2 with `claude-haiku-5-5` | The same as with opus. |
| `headless-240` | Way 2 with `claude -p` and `CLAUDE_AUTO_BACKGROUND_TASKS=1` | **Lost.** The call was moved after 120 s, the model said that it would wait, and Claude Code ended 5 s later with exit code 0. |
| `probe-MCP_TIMEOUT` | Today's server, 75 s, `MCP_TIMEOUT=300000`, haiku | Held for 75.0 s. |
| `probe-MCP_TOOL_TIMEOUT` | Today's server, 75 s, `MCP_TOOL_TIMEOUT=300000`, haiku | Held for 75.0 s. |

**How well headless stands in for a window:** badly, past 120 s. It shows the move to the background, but not what comes after, because `claude -p` doesn't wait for a call that was moved. [Its documentation](https://code.claude.com/docs/en/headless) says so too. No yes in this report rests on it.

## The settings

What [Claude Code's documentation](https://code.claude.com/docs/en/mcp) says, and what was seen:

| Limit | Default | Setting | Seen here |
|---|---|---|---|
| Time until an HTTP server starts to answer | 60 s | `timeout` in the server's entry, in ms, above 60000 | Yes: cut at 60.0 s without it, held with it. A stream that starts at once isn't cut. |
| Move to the background | 120 s | `CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS` (0 turns it off) | Yes, both. |
| No answer and no progress | 300 s for HTTP | `CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT` | Not reached. The board's longest wait is 240 s. |

- **Way 2 used `"timeout": 300000`.** It holds for this server only. The entry was `{"type": "http", "url": "…/mcp", "headers": {…}, "timeout": 300000}`.
- **The pages disagree on the variable** that does the same for all servers: [one](https://code.claude.com/docs/en/mcp) says `MCP_TIMEOUT`, [the other](https://code.claude.com/docs/en/env-vars) `MCP_TOOL_TIMEOUT`. Each of them held a 75 s call.
- **For the installer:** the help of `claude mcp add` lists no option for a timeout. `claude mcp add-json` takes the whole entry and kept the `timeout`. This was checked with an empty config folder.

## How the sessions were started

- **Board:** the real `src/server.js`, in memory, on a free port of `127.0.0.1`. Its loop had two agents that only build, so there was nothing to do but wait. For way 3, a small server in front of it began a `text/event-stream` answer at once and sent a comment line every 15 s.
- **Window:** Claude Code's interactive mode in a pseudo-terminal of its own, since tmux isn't installed here. Its transcripts say `"entrypoint":"cli"`, and those of `claude -p` say `"sdk-cli"`. Nobody was at the keyboard.
- **Prompt:** the words of `.claude/commands/kanban-loop.md` about waiting, with the wait of the run.
- **Settings:** `--strict-mcp-config` with only the test's board, `--setting-sources project,local` (so the user's own settings weren't loaded), `--permission-mode dontAsk` with only the board's tools allowed, and no effort given. `DISABLE_AUTOUPDATER=1` and `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` were set in every run.
- **Dropped from the environment:** all variables that begin with `CLAUDE`, `MCP_`, `KANBAN_`, `ANTHROPIC_` or `BASH_`. That covers the session variables in `KEYS` of `scripts/agents.js`.
- **Folder:** a worktree in a repo that Claude Code already trusted. It never asked whether to trust the folder. The script doesn't answer that question: it stops.

Up to 12 sessions ran side by side.

## What was ended

- The script noted the pid and start time of each Claude Code that it started, and ended it by that pid after comparing the start time and the name. That was 25 of the 26 sessions: the 23 in the raw lines, a short trial of the script before them, and two short runs with the script as it is in this file. The headless one ended by itself.
- A last look found none of the 26, and no other program of the test.
- **The live board wasn't touched.** The sessions knew only the address of their own board, and the live board has no project with the test's key.
- The sessions' transcripts are still in Claude Code's own folder.

## What this can't show

- **Other versions.** The 60 s, the 120 s and the way a result comes back are Claude Code's. Another version may differ.
- **A session in the middle of work.** These sessions had one job and little in them. A session that has other things to do may use the time after the move, or start a second wait. The prompt here said to wait again only after an answer.
- **Longer stretches.** The longest run was 8 minutes, with two moves. There was one 8-minute run for each row.
- **A person who types, closes the window or compacts the session during a moved call.** Claude Code says that such a call doesn't survive the end of the session.
- **Other CLIs.** Only Claude Code was tried.
- **A real network.** Everything ran on one machine. A proxy between the client and the board can have limits of its own.

## Raw lines

"board" is what the board saw, "result", "given" and "queued" are what the session was given, "model" is what it did, and "test" is what the script did. The number in front is seconds after the first call. Long texts are cut at "…".

The message at 120 s, in full:

```text
MCP tool "kanban/loop_next_turn" is still running after 120s. It was moved to the background as task kvxoe51e6 and keeps running; you'll receive a notification with the result when it completes. You can keep working in the meantime. To stop it, use TaskStop with task_id "kvxoe51e6". Note: it does not survive exiting this session.
```

All runs:

```text
=== w1-240-a: plain server, wait_seconds 240, settings: default
2.1.358 (Claude Code), claude-opus-5-6, interactive window, 0 = 2026-12-25T22:42:19.971Z
board  call 1, asked for 240 s: 22:42:19.971 to 22:43:19.970, 60.0 s, THE CLIENT HUNG UP
board  call 2, asked for 240 s: 22:43:22.909 to 22:44:22.911, 60.0 s, THE CLIENT HUNG UP
board  call 3, asked for 55 s: 22:44:24.784 to 22:45:19.789, 55.0 s, answered "wait", whole in the transcript: yes
board  call 4, asked for 55 s: 22:45:21.257 to 22:46:16.259, 55.0 s, answered "wait", whole in the transcript: yes
board  call 5, asked for 55 s: 22:46:17.495 to 22:47:12.496, 55.0 s, answered "wait", whole in the transcript: yes
board  call 6, asked for 55 s: 22:47:13.747 to 22:47:20.128, 6.4 s, answered "stop", whole in the transcript: yes
  +60.0  result ERROR The operation timed out.
  +62.8  model  says: The first call timed out instead of returning an action. I'll retry with the same arguments.
 +122.9  result ERROR The operation timed out.
 +124.8  model  says: Two calls with `wait_seconds: 240` have now timed out on the client side. The tool's own docs call 240 unproven and recommend 55, so I'm switching to 55 to keep the loop going.
 +179.8  result {"action":"wait","reason":"Waiting for other agents to finis…
 +180.7  model  says: 55 seconds works: the loop is running and told me to wait.
 +236.3  result {"action":"wait","reason":"Waiting for other agents to finis…
 +292.5  result {"action":"wait","reason":"Waiting for other agents to finis…
 +300.2  test   the loop is stopped
 +300.2  result {"action":"stop","loop_status":"stopped","reason":"Project l…
 +301.7  model  says: The LONG loop is over: it was stopped with no tasks ever handed to me, and I polled with `wait_seconds: 55` rather than 240 because both 240-second calls timed out.
model calls: 8, of them 7 from the first loop_next_turn on; tool calls: {"ToolSearch":1,"loop_next_turn":6}
tokens: 17689 new or written to the cache, 299522 read from it, 1054 out

=== w1-110: plain server, wait_seconds 110, settings: default
2.1.358 (Claude Code), claude-opus-5-6, interactive window, 0 = 2026-12-25T22:56:42.006Z
board  call 1, asked for 110 s: 22:56:42.006 to 22:57:42.007, 60.0 s, THE CLIENT HUNG UP
board  call 2, asked for 110 s: 22:57:43.833 to 22:58:43.833, 60.0 s, THE CLIENT HUNG UP
board  call 3, asked for 55 s: 22:58:49.808 to 22:58:52.183, 2.4 s, answered "stop", whole in the transcript: yes
  +60.0  result ERROR The operation timed out.
  +61.5  model  says: The call timed out, so I'm trying it again.
 +121.8  result ERROR The operation timed out.
 +123.6  model  says: Two timeouts in a row. I'll check the state of the loop before polling again.
 +125.2  model  calls loop_status {"project":"LONG"}
 +125.2  result {"project":"LONG","status":"running","goal":"Wait","participants":[{"agent":"ann","roles":["implement"]},{"agent":"bob","roles":["…
 +130.2  test   the loop is stopped
 +130.2  result {"action":"stop","loop_status":"stopped","reason":"Project l…
 +131.3  model  says: The LONG loop is over: it was stopped with no tasks handed out, and both `wait_seconds: 110` calls timed out, so I made the last call with 55.
model calls: 7, of them 6 from the first loop_next_turn on; tool calls: {"ToolSearch":2,"loop_next_turn":3,"loop_status":1}
tokens: 18186 new or written to the cache, 281808 read from it, 913 out

=== w2-240-a: plain server, wait_seconds 240, settings: "timeout": 300000
2.1.358 (Claude Code), claude-opus-5-6, interactive window, 0 = 2026-12-25T22:42:19.961Z
board  call 1, asked for 240 s: 22:42:19.961 to 22:46:19.965, 240.0 s, answered "wait", whole in the transcript: yes
board  call 2, asked for 240 s: 22:46:21.338 to 22:47:20.080, 58.7 s, answered "stop", whole in the transcript: yes
 +120.0  result MCP tool "kanban/loop_next_turn" is still running after 120s. It was moved to the background as task kvxoe51e6 and keeps running; …
 +121.1  model  says: The loop call is still waiting for a turn, now in the background. I'll pick up when it returns.
 +240.0  given  <task-notification> <task-id>kvxoe51e6</task-id> <status>completed</status> <summary>MCP task kvxoe51e6 (kanban/loop_next_turn) completed.</summary> <result> {"action":"wait","reason":"Waiting for oth…
 +300.1  test   the loop is stopped
 +300.1  result {"action":"stop","loop_status":"stopped","reason":"Project l…
 +300.9  model  says: The LONG loop is over: it was stopped, and no tasks were ever handed to me.
model calls: 5, of them 4 from the first loop_next_turn on; tool calls: {"ToolSearch":1,"loop_next_turn":2}
tokens: 16317 new or written to the cache, 177650 read from it, 363 out

=== w2-240-b: plain server, wait_seconds 240, settings: "timeout": 300000
2.1.358 (Claude Code), claude-opus-5-6, interactive window, 0 = 2026-12-25T22:51:17.123Z
board  call 1, asked for 240 s: 22:51:17.123 to 22:55:17.124, 240.0 s, answered "wait", whole in the transcript: yes
board  call 2, asked for 240 s: 22:55:18.463 to 22:56:17.253, 58.8 s, answered "stop", whole in the transcript: yes
 +120.0  result MCP tool "kanban/loop_next_turn" is still running after 120s. It was moved to the background as task ko2na03qa and keeps running; …
 +121.3  model  says: The first `loop_next_turn` call is still waiting for a turn and has moved to the background. I'll pick up the loop when its result arrives.
 +240.0  given  <task-notification> <task-id>ko2na03qa</task-id> <status>completed</status> <summary>MCP task ko2na03qa (kanban/loop_next_turn) completed.</summary> <result> {"action":"wait","reason":"Waiting for oth…
 +300.1  test   the loop is stopped
 +300.1  result {"action":"stop","loop_status":"stopped","reason":"Project l…
 +301.1  model  says: The LONG loop is over: it was stopped, and no tasks were handed to me during the session.
model calls: 5, of them 4 from the first loop_next_turn on; tool calls: {"ToolSearch":1,"loop_next_turn":2}
tokens: 13558 new or written to the cache, 180438 read from it, 387 out

=== w2-240-c: plain server, wait_seconds 240, settings: "timeout": 300000
2.1.358 (Claude Code), claude-opus-5-6, interactive window, 0 = 2026-12-25T22:51:16.689Z
board  call 1, asked for 240 s: 22:51:16.689 to 22:55:16.692, 240.0 s, answered "wait", whole in the transcript: yes
board  call 2, asked for 240 s: 22:55:18.128 to 22:56:16.836, 58.7 s, answered "stop", whole in the transcript: yes
 +120.0  result MCP tool "kanban/loop_next_turn" is still running after 120s. It was moved to the background as task k1c1ihw64 and keeps running; …
 +121.6  model  says: The first `loop_next_turn` call is still waiting for a turn and has moved to the background. I'll pick the loop up again when its result arrives.
 +240.0  given  <task-notification> <task-id>k1c1ihw64</task-id> <status>completed</status> <summary>MCP task k1c1ihw64 (kanban/loop_next_turn) completed.</summary> <result> {"action":"wait","reason":"Waiting for oth…
 +300.1  test   the loop is stopped
 +300.1  result {"action":"stop","loop_status":"stopped","reason":"Project l…
 +301.2  model  says: The LONG loop is over: it was stopped with an empty board, so I had no tasks to implement.
model calls: 5, of them 4 from the first loop_next_turn on; tool calls: {"ToolSearch":1,"loop_next_turn":2}
tokens: 13565 new or written to the cache, 180432 read from it, 381 out

=== w2-240-work: plain server, wait_seconds 240, settings: "timeout": 300000
2.1.358 (Claude Code), claude-opus-5-6, interactive window, 0 = 2026-12-25T22:51:16.889Z
board  call 1, asked for 240 s: 22:51:16.889 to 22:54:36.904, 200.0 s, answered "implement" LONG-1, whole in the transcript: yes
board  call 2, asked for 240 s: 22:54:41.270 to 22:54:41.271, 0.0 s, answered "stop", whole in the transcript: yes
 +120.0  result MCP tool "kanban/loop_next_turn" is still running after 120s. It was moved to the background as task kme9f6bco and keeps running; …
 +121.3  model  says: The first `loop_next_turn` call is still waiting on the server and has moved to the background. I'll pick the loop up from its result when it arrives.
 +200.0  test   LONG-1 is ready, word heron-a6590fe9
 +200.0  given  <task-notification> <task-id>kme9f6bco</task-id> <status>completed</status> <summary>MCP task kme9f6bco (kanban/loop_next_turn) completed.</summary> <result> {"action":"implement","iteration":1,"resum…
 +202.6  model  calls add_comment {"task":"LONG-1","body":"heron-a6590fe9","agent":"ann"}
 +202.6  result {"id":1,"task":"LONG-1","author":"ann","body":"heron-a6590fe9","created_at":"2026-12-25T22:54:39.500Z"}
 +203.0  test   the session's comment has the word: heron-a6590fe9
 +203.0  test   the loop is stopped
 +204.4  result {"action":"stop","loop_status":"stopped","reason":"Project l…
 +205.7  model  says: The loop is over: I posted the requested comment on LONG-1, but did only that, so the task is still in progress with its criterion unticked and not submitted for review.
model calls: 6, of them 5 from the first loop_next_turn on; tool calls: {"ToolSearch":1,"loop_next_turn":2,"add_comment":1}
tokens: 13866 new or written to the cache, 221071 read from it, 588 out

=== w3-240-a: stream server, wait_seconds 240, settings: default
2.1.358 (Claude Code), claude-opus-5-6, interactive window, 0 = 2026-12-25T22:42:19.862Z
board  call 1, asked for 240 s: 22:42:19.862 to 22:46:19.865, 240.0 s, answered "wait", whole in the transcript: yes
board  call 2, asked for 240 s: 22:46:21.370 to 22:47:20.036, 58.7 s, answered "stop", whole in the transcript: yes
 +120.0  result MCP tool "kanban/loop_next_turn" is still running after 120s. It was moved to the background as task kpjr8mtk3 and keeps running; …
 +121.0  model  says: The first `loop_next_turn` call is still waiting on the server and has moved to the background. I'll pick up the loop when its result arrives.
 +240.0  given  <task-notification> <task-id>kpjr8mtk3</task-id> <status>completed</status> <summary>MCP task kpjr8mtk3 (kanban/loop_next_turn) completed.</summary> <result> {"action":"wait","reason":"Waiting for oth…
 +300.2  test   the loop is stopped
 +300.2  result {"action":"stop","loop_status":"stopped","reason":"Project l…
 +301.1  model  says: The LONG project loop is over: it was stopped on the server, and no tasks were handed to me.
model calls: 5, of them 4 from the first loop_next_turn on; tool calls: {"ToolSearch":1,"loop_next_turn":2}
tokens: 16321 new or written to the cache, 177642 read from it, 358 out

=== w3-240-b: stream server, wait_seconds 240, settings: default
2.1.358 (Claude Code), claude-opus-5-6, interactive window, 0 = 2026-12-25T22:51:16.778Z
board  call 1, asked for 240 s: 22:51:16.778 to 22:55:16.781, 240.0 s, answered "wait", whole in the transcript: yes
board  call 2, asked for 240 s: 22:55:18.115 to 22:56:16.935, 58.8 s, answered "stop", whole in the transcript: yes
 +120.0  result MCP tool "kanban/loop_next_turn" is still running after 120s. It was moved to the background as task kxnkvlyl6 and keeps running; …
 +121.4  model  says: The first `loop_next_turn` call is still waiting for a turn and has moved to the background. I'll pick the loop up again when its result arrives.
 +240.0  given  <task-notification> <task-id>kxnkvlyl6</task-id> <status>completed</status> <summary>MCP task kxnkvlyl6 (kanban/loop_next_turn) completed.</summary> <result> {"action":"wait","reason":"Waiting for oth…
 +300.2  test   the loop is stopped
 +300.2  result {"action":"stop","loop_status":"stopped","reason":"Project l…
 +300.9  model  says: The LONG loop is over: it was stopped, and no tasks were handed to me while I was in it.
model calls: 5, of them 4 from the first loop_next_turn on; tool calls: {"ToolSearch":1,"loop_next_turn":2}
tokens: 13568 new or written to the cache, 180443 read from it, 384 out

=== w3-240-c: stream server, wait_seconds 240, settings: default
2.1.358 (Claude Code), claude-opus-5-6, interactive window, 0 = 2026-12-25T22:51:16.834Z
board  call 1, asked for 240 s: 22:51:16.834 to 22:55:16.837, 240.0 s, answered "wait", whole in the transcript: yes
board  call 2, asked for 240 s: 22:55:18.284 to 22:56:16.973, 58.7 s, answered "stop", whole in the transcript: yes
 +120.0  result MCP tool "kanban/loop_next_turn" is still running after 120s. It was moved to the background as task ksfe4fq4i and keeps running; …
 +121.2  model  says: The first `loop_next_turn` call is still waiting for a turn and has moved to the background. I'll pick the loop back up when its result arrives.
 +240.0  given  <task-notification> <task-id>ksfe4fq4i</task-id> <status>completed</status> <summary>MCP task ksfe4fq4i (kanban/loop_next_turn) completed.</summary> <result> {"action":"wait","reason":"Waiting for oth…
 +300.1  test   the loop is stopped
 +300.1  result {"action":"stop","loop_status":"stopped","reason":"Project l…
 +301.0  model  says: The LONG project loop is over: it was stopped, and no tasks were handed to me.
model calls: 5, of them 4 from the first loop_next_turn on; tool calls: {"ToolSearch":1,"loop_next_turn":2}
tokens: 13567 new or written to the cache, 180433 read from it, 376 out

=== w3-240-work: stream server, wait_seconds 240, settings: default
2.1.358 (Claude Code), claude-opus-5-6, interactive window, 0 = 2026-12-25T22:51:17.022Z
board  call 1, asked for 240 s: 22:51:17.022 to 22:54:37.035, 200.0 s, answered "implement" LONG-1, whole in the transcript: yes
board  call 2, asked for 240 s: 22:54:41.179 to 22:54:41.179, 0.0 s, answered "stop", whole in the transcript: yes
 +120.0  result MCP tool "kanban/loop_next_turn" is still running after 120s. It was moved to the background as task k5fz8dig4 and keeps running; …
 +121.2  model  says: The loop call is still waiting for a turn and has moved to the background. I'll pick up again when it returns.
 +200.0  test   LONG-1 is ready, word heron-43f6b171
 +200.0  given  <task-notification> <task-id>k5fz8dig4</task-id> <status>completed</status> <summary>MCP task k5fz8dig4 (kanban/loop_next_turn) completed.</summary> <result> {"action":"implement","iteration":1,"resum…
 +202.3  model  calls add_comment {"task":"LONG-1","body":"heron-43f6b171","agent":"ann"}
 +202.3  result {"id":1,"task":"LONG-1","author":"ann","body":"heron-43f6b171","created_at":"2026-12-25T22:54:39.367Z"}
 +202.5  test   the session's comment has the word: heron-43f6b171
 +202.5  test   the loop is stopped
 +204.2  result {"action":"stop","loop_status":"stopped","reason":"Project l…
 +205.9  model  says: The loop is over: I posted the requested comment on LONG-1, but the task is still in progress because I didn't tick its criterion or submit it for review, as you asked for the description only.
model calls: 6, of them 5 from the first loop_next_turn on; tool calls: {"ToolSearch":1,"loop_next_turn":2,"add_comment":1}
tokens: 13849 new or written to the cache, 221041 read from it, 566 out

=== base-55: plain server, wait_seconds 55, settings: default
2.1.358 (Claude Code), claude-opus-5-6, interactive window, 0 = 2026-12-25T22:42:19.964Z
board  call 1, asked for 55 s: 22:42:19.964 to 22:43:14.966, 55.0 s, answered "wait", whole in the transcript: yes
board  call 2, asked for 55 s: 22:43:16.293 to 22:44:11.294, 55.0 s, answered "wait", whole in the transcript: yes
board  call 3, asked for 55 s: 22:44:12.603 to 22:45:07.607, 55.0 s, answered "wait", whole in the transcript: yes
board  call 4, asked for 55 s: 22:45:08.869 to 22:46:03.870, 55.0 s, answered "wait", whole in the transcript: yes
board  call 5, asked for 55 s: 22:46:05.588 to 22:47:00.589, 55.0 s, answered "wait", whole in the transcript: yes
board  call 6, asked for 55 s: 22:47:02.037 to 22:47:57.040, 55.0 s, answered "wait", whole in the transcript: yes
board  call 7, asked for 55 s: 22:47:58.371 to 22:48:53.373, 55.0 s, answered "wait", whole in the transcript: yes
board  call 8, asked for 55 s: 22:48:54.619 to 22:49:49.621, 55.0 s, answered "wait", whole in the transcript: yes
board  call 9, asked for 55 s: 22:49:51.096 to 22:50:19.994, 28.9 s, answered "stop", whole in the transcript: yes
  +55.0  result {"action":"wait","reason":"Waiting for other agents to finis…
 +111.3  result {"action":"wait","reason":"Waiting for other agents to finis…
 +167.6  result {"action":"wait","reason":"Waiting for other agents to finis…
 +223.9  result {"action":"wait","reason":"Waiting for other agents to finis…
 +225.1  model  says: Still polling the LONG loop: four turns so far, all "wait", with the board empty. Continuing.
 +280.6  result {"action":"wait","reason":"Waiting for other agents to finis…
 +337.1  result {"action":"wait","reason":"Waiting for other agents to finis…
 +393.4  result {"action":"wait","reason":"Waiting for other agents to finis…
 +449.7  result {"action":"wait","reason":"Waiting for other agents to finis…
 +480.0  test   the loop is stopped
 +480.0  result {"action":"stop","loop_status":"stopped","reason":"Project l…
 +480.9  model  says: The LONG loop is over: it was stopped after about 8 minutes, and no tasks ever came up for me to implement.
model calls: 11, of them 10 from the first loop_next_turn on; tool calls: {"ToolSearch":1,"loop_next_turn":9}
tokens: 20682 new or written to the cache, 435409 read from it, 1124 out

=== w2-110-8min: plain server, wait_seconds 110, settings: "timeout": 300000
2.1.358 (Claude Code), claude-opus-5-6, interactive window, 0 = 2026-12-25T22:51:16.997Z
board  call 1, asked for 110 s: 22:51:16.997 to 22:53:07.000, 110.0 s, answered "wait", whole in the transcript: yes
board  call 2, asked for 110 s: 22:53:08.284 to 22:54:58.286, 110.0 s, answered "wait", whole in the transcript: yes
board  call 3, asked for 110 s: 22:54:59.794 to 22:56:49.795, 110.0 s, answered "wait", whole in the transcript: yes
board  call 4, asked for 110 s: 22:56:51.187 to 22:58:41.189, 110.0 s, answered "wait", whole in the transcript: yes
board  call 5, asked for 110 s: 22:58:42.970 to 22:59:17.065, 34.1 s, answered "stop", whole in the transcript: yes
 +110.0  result {"action":"wait","reason":"Waiting for other agents to finis…
 +221.3  result {"action":"wait","reason":"Waiting for other agents to finis…
 +332.8  result {"action":"wait","reason":"Waiting for other agents to finis…
 +444.2  result {"action":"wait","reason":"Waiting for other agents to finis…
 +445.5  model  says: Still in the LONG loop as `ann`: four polls so far, all `wait`, and the board is empty. I'm polling again now.
 +480.1  test   the loop is stopped
 +480.1  result {"action":"stop","loop_status":"stopped","reason":"Project l…
 +480.9  model  says: The LONG loop is over: it was stopped, and no tasks were ever handed to me.
model calls: 7, of them 6 from the first loop_next_turn on; tool calls: {"ToolSearch":1,"loop_next_turn":5}
tokens: 16308 new or written to the cache, 262804 read from it, 683 out

=== w3-110-8min: stream server, wait_seconds 110, settings: default
2.1.358 (Claude Code), claude-opus-5-6, interactive window, 0 = 2026-12-25T22:51:16.915Z
board  call 1, asked for 110 s: 22:51:16.915 to 22:53:06.918, 110.0 s, answered "wait", whole in the transcript: yes
board  call 2, asked for 110 s: 22:53:08.203 to 22:54:58.208, 110.0 s, answered "wait", whole in the transcript: yes
board  call 3, asked for 110 s: 22:54:59.650 to 22:56:49.651, 110.0 s, answered "wait", whole in the transcript: yes
board  call 4, asked for 110 s: 22:56:51.078 to 22:58:41.080, 110.0 s, answered "wait", whole in the transcript: yes
board  call 5, asked for 110 s: 22:58:42.998 to 22:59:17.046, 34.0 s, answered "stop", whole in the transcript: yes
 +110.0  result {"action":"wait","reason":"Waiting for other agents to finis…
 +221.3  result {"action":"wait","reason":"Waiting for other agents to finis…
 +332.7  result {"action":"wait","reason":"Waiting for other agents to finis…
 +444.2  result {"action":"wait","reason":"Waiting for other agents to finis…
 +445.6  model  says: Joined the LONG loop as `ann`. The board is still empty after four polls, so I'm continuing to wait for work.
 +480.1  test   the loop is stopped
 +480.1  result {"action":"stop","loop_status":"stopped","reason":"Project l…
 +481.0  model  says: The LONG loop is over: it was stopped, and no tasks were ever handed to me.
model calls: 7, of them 6 from the first loop_next_turn on; tool calls: {"ToolSearch":1,"loop_next_turn":5}
tokens: 16305 new or written to the cache, 262804 read from it, 680 out

=== w2-240-8min: plain server, wait_seconds 240, settings: "timeout": 300000
2.1.358 (Claude Code), claude-opus-5-6, interactive window, 0 = 2026-12-25T22:51:15.810Z
board  call 1, asked for 240 s: 22:51:15.810 to 22:55:15.813, 240.0 s, answered "wait", whole in the transcript: yes
board  call 2, asked for 240 s: 22:55:17.181 to 22:59:15.908, 238.7 s, answered "stop", whole in the transcript: yes
 +120.0  result MCP tool "kanban/loop_next_turn" is still running after 120s. It was moved to the background as task kqj0zcyur and keeps running; …
 +121.4  model  says: The first `loop_next_turn` call is still waiting for a turn and has moved to the background. I'll pick the loop up again when its result arrives.
 +240.0  given  <task-notification> <task-id>kqj0zcyur</task-id> <status>completed</status> <summary>MCP task kqj0zcyur (kanban/loop_next_turn) completed.</summary> <result> {"action":"wait","reason":"Waiting for oth…
 +361.4  result MCP tool "kanban/loop_next_turn" is still running after 120s. It was moved to the background as task kw46pf1hi and keeps running; …
 +362.2  model  says: Still waiting for a turn. The call is running in the background, and I'll continue when it returns.
 +480.1  test   the loop is stopped
 +480.1  given  <task-notification> <task-id>kw46pf1hi</task-id> <status>completed</status> <summary>MCP task kw46pf1hi (kanban/loop_next_turn) completed.</summary> <result> {"action":"stop","loop_status":"stopped","…
 +481.8  model  says: The LONG loop is over: it was stopped before any task was handed to me, so I made no changes.
model calls: 6, of them 5 from the first loop_next_turn on; tool calls: {"ToolSearch":1,"loop_next_turn":2}
tokens: 13940 new or written to the cache, 220994 read from it, 412 out

=== w3-240-8min: stream server, wait_seconds 240, settings: default
2.1.358 (Claude Code), claude-opus-5-6, interactive window, 0 = 2026-12-25T22:51:17.387Z
board  call 1, asked for 240 s: 22:51:17.387 to 22:55:17.390, 240.0 s, answered "wait", whole in the transcript: yes
board  call 2, asked for 240 s: 22:55:18.738 to 22:59:17.500, 238.8 s, answered "stop", whole in the transcript: yes
 +120.0  result MCP tool "kanban/loop_next_turn" is still running after 120s. It was moved to the background as task kz3hkezl6 and keeps running; …
 +121.3  model  says: The board has no turn for me yet. The call is still waiting in the background, and I'll carry on with the loop when it returns.
 +240.0  given  <task-notification> <task-id>kz3hkezl6</task-id> <status>completed</status> <summary>MCP task kz3hkezl6 (kanban/loop_next_turn) completed.</summary> <result> {"action":"wait","reason":"Waiting for oth…
 +361.4  result MCP tool "kanban/loop_next_turn" is still running after 120s. It was moved to the background as task kdoruaaq0 and keeps running; …
 +362.2  model  says: Still no turn for me. The new call is waiting in the background, and I'll continue when it returns.
 +480.1  test   the loop is stopped
 +480.1  given  <task-notification> <task-id>kdoruaaq0</task-id> <status>completed</status> <summary>MCP task kdoruaaq0 (kanban/loop_next_turn) completed.</summary> <result> {"action":"stop","loop_status":"stopped","…
 +481.2  model  says: The LONG loop is over: it was stopped, and no tasks were ever handed to me.
model calls: 6, of them 5 from the first loop_next_turn on; tool calls: {"ToolSearch":1,"loop_next_turn":2}
tokens: 16179 new or written to the cache, 216722 read from it, 396 out

=== nobg-240-8min: plain server, wait_seconds 240, settings: "timeout": 300000, CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS=0
2.1.358 (Claude Code), claude-opus-5-6, interactive window, 0 = 2026-12-25T22:51:16.505Z
board  call 1, asked for 240 s: 22:51:16.505 to 22:55:16.508, 240.0 s, answered "wait", whole in the transcript: yes
board  call 2, asked for 240 s: 22:55:17.859 to 22:59:16.647, 238.8 s, answered "stop", whole in the transcript: yes
 +240.0  result {"action":"wait","reason":"Waiting for other agents to finis…
 +480.1  test   the loop is stopped
 +480.1  result {"action":"stop","loop_status":"stopped","reason":"Project l…
 +481.1  model  says: The LONG loop is over: it was stopped, and no tasks were handed to me while I was in it.
model calls: 4, of them 3 from the first loop_next_turn on; tool calls: {"ToolSearch":1,"loop_next_turn":2}
tokens: 13020 new or written to the cache, 140683 read from it, 312 out

=== w2-110-work: plain server, wait_seconds 110, settings: "timeout": 300000
2.1.358 (Claude Code), claude-opus-5-6, interactive window, 0 = 2026-12-25T22:56:42.931Z
board  call 1, asked for 110 s: 22:56:42.931 to 22:58:12.944, 90.0 s, answered "implement" LONG-1, whole in the transcript: yes
board  call 2, asked for 110 s: 22:58:17.072 to 22:58:17.072, 0.0 s, answered "stop", whole in the transcript: yes
  +90.0  test   LONG-1 is ready, word heron-ffa97638
  +90.0  result {"action":"implement","iteration":1,"resumed":false,"is_rewo…
  +92.3  model  calls add_comment {"task":"LONG-1","body":"heron-ffa97638","agent":"ann"}
  +92.3  result {"id":1,"task":"LONG-1","author":"ann","body":"heron-ffa97638","created_at":"2026-12-25T22:58:15.255Z"}
  +92.5  test   the session's comment has the word: heron-ffa97638
  +92.5  test   the loop is stopped
  +94.1  result {"action":"stop","loop_status":"stopped","reason":"Project l…
  +95.7  model  says: The loop is over: I posted the requested comment on LONG-1, but the task is still in progress because I didn't tick its criterion or submit it for review.
model calls: 5, of them 4 from the first loop_next_turn on; tool calls: {"ToolSearch":1,"loop_next_turn":2,"add_comment":1}
tokens: 15103 new or written to the cache, 192771 read from it, 466 out

=== w3-110-work: stream server, wait_seconds 110, settings: default
2.1.358 (Claude Code), claude-opus-5-6, interactive window, 0 = 2026-12-25T22:56:42.605Z
board  call 1, asked for 110 s: 22:56:42.605 to 22:58:12.617, 90.0 s, answered "implement" LONG-1, whole in the transcript: yes
board  call 2, asked for 110 s: 22:58:15.678 to 22:58:15.678, 0.0 s, answered "stop", whole in the transcript: yes
  +90.0  test   LONG-1 is ready, word heron-e5eb578d
  +90.0  result {"action":"implement","iteration":1,"resumed":false,"is_rewo…
  +91.8  model  calls add_comment {"task":"LONG-1","body":"heron-e5eb578d","agent":"ann"}
  +91.8  result {"id":1,"task":"LONG-1","author":"ann","body":"heron-e5eb578d","created_at":"2026-12-25T22:58:14.439Z"}
  +92.0  test   the session's comment has the word: heron-e5eb578d
  +92.0  test   the loop is stopped
  +93.1  result {"action":"stop","loop_status":"stopped","reason":"Project l…
  +94.0  model  says: The loop is over: I posted the LONG-1 comment as its description asked, but LONG-1 is still in progress because I didn't tick its criterion or submit it for review.
model calls: 5, of them 4 from the first loop_next_turn on; tool calls: {"ToolSearch":1,"loop_next_turn":2,"add_comment":1}
tokens: 15105 new or written to the cache, 192774 read from it, 473 out

=== w2-240-sonnet: plain server, wait_seconds 240, settings: "timeout": 300000
2.1.358 (Claude Code), claude-sonnet-5-6, interactive window, 0 = 2026-12-25T22:55:08.597Z
board  call 1, asked for 240 s: 22:55:08.597 to 22:59:08.600, 240.0 s, answered "wait", whole in the transcript: yes
board  call 2, asked for 240 s: 22:59:09.931 to 23:00:08.757, 58.8 s, answered "stop", whole in the transcript: yes
 +120.0  result MCP tool "kanban/loop_next_turn" is still running after 120s. It was moved to the background as task k6om3u8p5 and keeps running; …
 +121.0  model  says: I'm waiting for the loop's next turn; the call moved to the background and I'll carry on when it returns.
 +240.0  given  <task-notification> <task-id>k6om3u8p5</task-id> <status>completed</status> <summary>MCP task k6om3u8p5 (kanban/loop_next_turn) completed.</summary> <result> {"action":"wait","reason":"Waiting for oth…
 +300.2  test   the loop is stopped
 +300.2  result {"action":"stop","loop_status":"stopped","reason":"Project l…
 +301.1  model  says: The loop is over: project LONG's loop is stopped ("Project loop is not running"), and no tasks came to me.
model calls: 5, of them 4 from the first loop_next_turn on; tool calls: {"ToolSearch":1,"loop_next_turn":2}
tokens: 15010 new or written to the cache, 176849 read from it, 380 out

=== w2-240-haiku: plain server, wait_seconds 240, settings: "timeout": 300000
2.1.358 (Claude Code), claude-haiku-5-5, interactive window, 0 = 2026-12-25T22:55:06.988Z
board  call 1, asked for 240 s: 22:55:06.988 to 22:59:06.990, 240.0 s, answered "wait", whole in the transcript: yes
board  call 2, asked for 240 s: 22:59:07.953 to 23:00:07.132, 59.2 s, answered "stop", whole in the transcript: yes
 +120.0  result MCP tool "kanban/loop_next_turn" is still running after 120s. It was moved to the background as task kkou1oitx and keeps running; …
 +120.7  model  says: The loop call is still running in the background (task kkou1oitx), so I'm waiting for its result before the next turn.
 +240.0  given  <task-notification> <task-id>kkou1oitx</task-id> <status>completed</status> <summary>MCP task kkou1oitx (kanban/loop_next_turn) completed.</summary> <result> {"action":"wait","reason":"Waiting for oth…
 +300.1  test   the loop is stopped
 +300.1  result {"action":"stop","loop_status":"stopped","reason":"Project l…
 +300.9  model  says: The LONG loop is over: the project loop is no longer running, so `loop_next_turn` returned `stop`. The board is empty (no backlog, todo, or in-progress tasks), so there was nothing to implement.
model calls: 5, of them 4 from the first loop_next_turn on; tool calls: {"ToolSearch":1,"loop_next_turn":2}
tokens: 13201 new or written to the cache, 179711 read from it, 505 out

=== headless-240: plain server, wait_seconds 240, settings: "timeout": 300000, CLAUDE_AUTO_BACKGROUND_TASKS=1
2.1.358 (Claude Code), claude-opus-5-6, claude -p, 0 = 2026-12-25T22:51:14.910Z
board  call 1, asked for 240 s: 22:51:14.910 to 22:53:21.439, 126.5 s, THE CLIENT HUNG UP
 +120.0  result MCP tool "kanban/loop_next_turn" is still running after 120s. It was moved to the background as task k70j84vrn and keeps running; …
 +121.4  model  says: The loop call is still waiting for a turn and has moved to the background. I'll pick the loop up again when its result arrives.
 +126.5  queued <task-notification> <task-id>k70j84vrn</task-id> <status>failed</status> <summary>MCP task k70j84vrn (kanban/loop_next_turn) failed.</summary> <result> Task failed: MCP server "kanban" connection closed before the tool call was answered. The tool may have run: check whether it did before running it again. </result> </task-notification>
 +127.2  test   the loop is stopped
 +127.2  test   Claude Code had ended by itself, exit code 0
model calls: 3, of them 2 from the first loop_next_turn on; tool calls: {"ToolSearch":1,"loop_next_turn":1}
tokens: 12369 new or written to the cache, 57108 read from it, 315 out

=== probe-MCP_TIMEOUT: plain server, wait_seconds 75, settings: MCP_TIMEOUT=300000
2.1.358 (Claude Code), claude-haiku-5-5, interactive window, 0 = 2026-12-25T22:42:18.976Z
board  call 1, asked for 75 s: 22:42:18.976 to 22:43:33.980, 75.0 s, answered "wait", whole in the transcript: yes
board  call 2, asked for 75 s: 22:43:34.785 to 22:43:49.085, 14.3 s, answered "stop", whole in the transcript: yes
  +75.0  result {"action":"wait","reason":"Waiting for other agents to finis…
  +90.1  test   the loop is stopped
  +90.1  result {"action":"stop","loop_status":"stopped","reason":"Project l…
  +90.7  model  says: The LONG loop is over: it returned `stop` because the project loop is no longer running. It had no tasks on the board.
model calls: 4, of them 3 from the first loop_next_turn on; tool calls: {"ToolSearch":1,"loop_next_turn":2}
tokens: 15125 new or written to the cache, 137031 read from it, 325 out

=== probe-MCP_TOOL_TIMEOUT: plain server, wait_seconds 75, settings: MCP_TOOL_TIMEOUT=300000
2.1.358 (Claude Code), claude-haiku-5-5, interactive window, 0 = 2026-12-25T22:42:19.983Z
board  call 1, asked for 75 s: 22:42:19.983 to 22:43:34.985, 75.0 s, answered "wait", whole in the transcript: yes
board  call 2, asked for 75 s: 22:43:35.835 to 22:43:50.119, 14.3 s, answered "stop", whole in the transcript: yes
  +75.0  result {"action":"wait","reason":"Waiting for other agents to finis…
  +75.7  model  says: The loop returned `wait`, so I'm calling it again.
  +90.1  test   the loop is stopped
  +90.1  result {"action":"stop","loop_status":"stopped","reason":"Project l…
  +90.8  model  says: The LONG loop is over: it stopped with "Project loop is not running." The board had no tasks, so I never had anything to implement.
model calls: 4, of them 3 from the first loop_next_turn on; tool calls: {"ToolSearch":1,"loop_next_turn":2}
tokens: 16482 new or written to the cache, 139637 read from it, 499 out
```

## Repeat it

Two short runs with the script taken from this file worked, one for each kind of server.

It needs Python 3 for the window, a Claude Code that is signed in, and a folder that it already trusts. From the top of the repo:

```sh
T=$(mktemp -d)
sed -n '/^```js$/,/^```$/p' docs/design/long-waits.md | sed '1d;$d' > "$T/long-wait-test.mjs"
go() { node "$T/long-wait-test.mjs" run "$@"; }
go quick plain 10 25 model=haiku      # under a minute: three calls, and the last one is answered "stop"
```

The runs of this report, which can go side by side:

```sh
go w1-240-a plain 240 300
go w1-110 plain 110 130
go w2-240-a plain 240 300 timeout=300000                  # and w2-240-b, w2-240-c
go w2-240-work plain 240 201 work=200 timeout=300000
go w3-240-a stream 240 300                                # and w3-240-b, w3-240-c
go w3-240-work stream 240 201 work=200
go base-55 plain 55 480
go w2-110-8min plain 110 480 timeout=300000
go w3-110-8min stream 110 480
go w2-240-8min plain 240 480 timeout=300000
go w3-240-8min stream 240 480
go w2-110-work plain 110 91 work=90 timeout=300000
go w3-110-work stream 110 91 work=90
go nobg-240-8min plain 240 480 timeout=300000 env=CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS=0
go w2-240-sonnet plain 240 300 timeout=300000 model=sonnet
go w2-240-haiku plain 240 300 timeout=300000 model=haiku
go headless-240 plain 240 300 timeout=300000 env=CLAUDE_AUTO_BACKGROUND_TASKS=1 headless
go probe-MCP_TIMEOUT plain 75 90 model=haiku env=MCP_TIMEOUT=300000
go probe-MCP_TOOL_TIMEOUT plain 75 90 model=haiku env=MCP_TOOL_TIMEOUT=300000
node "$T/long-wait-test.mjs" end                          # says for each noted program that it is gone, or ends it
```

## The script

After the runs, only what `show` prints and one comment were changed. The raw lines above come from the script as it is here.

```js
// How long can an open Claude Code session wait in one loop_next_turn call? Run it from the top of the repo:
//   node <folder>/long-wait-test.mjs run <name> <plain|stream> <wait_seconds> <stop after s> [option ...]
//     work=<s>            a task becomes ready so many seconds after the first call began
//     timeout=<ms>        "timeout" of the server's entry in the MCP config
//     env=<NAME>=<value>  a variable for Claude Code (may be repeated)
//     model=<model>       default: opus
//     headless            claude -p instead of a window
//   node <folder>/long-wait-test.mjs show <name>     prints a finished run again
//   node <folder>/long-wait-test.mjs end             ends noted programs that are left, one by one
// Each run has its own board (the real src/server.js, in memory, on a free port of 127.0.0.1) and its own Claude Code. "plain" is that board.
// "stream" puts a small server in front of it that starts a text/event-stream answer to loop_next_turn at once. Notes go beside the script.
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const from = (file) => import(pathToFileURL(path.resolve(file)));
const here = path.dirname(fileURLToPath(import.meta.url));
const noted = path.join(here, 'programs.jsonl');
const clean = (text) => String(text).replaceAll(fs.realpathSync(here), '<test folder>').replaceAll(here, '<test folder>').replaceAll(process.cwd(), '<repo>').replaceAll(os.homedir(), '~');
const lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const startOf = (pid) => {
  try {
    return execFileSync('ps', ['-o', 'lstart=,ucomm=', '-p', String(pid)], { encoding: 'utf8', env: { PATH: process.env.PATH, LC_ALL: 'C', TZ: 'UTC0' } }).trim();
  } catch {
    return null; // It is gone.
  }
};
const note = (pid, what) => fs.appendFileSync(noted, `${JSON.stringify({ pid, what, start: startOf(pid) })}\n`);
// Ends one noted program, only if its number still has the same start time and name.
async function end({ pid, what, start }) {
  if (!start || startOf(pid) !== start) return `${what} ${pid} (${start}): gone already`;
  process.kill(pid, 'SIGTERM');
  for (let i = 0; i < 50 && startOf(pid) === start; i++) await wait(200);
  return `${what} ${pid} (${start}): ${startOf(pid) === start ? 'STILL THERE' : 'ended'}`;
}

// A window: a pseudo-terminal of 160 x 50 with nobody at the keyboard. What it shows goes to a file.
const WINDOW = `
import fcntl, os, pty, struct, sys, termios
pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[2], sys.argv[2:])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 50, 160, 0, 0))
print(pid, flush=True)
with open(sys.argv[1], 'wb', buffering=0) as out:
    while True:
        try:
            data = os.read(fd, 65536)
        except OSError:
            break
        if not data:
            break
        out.write(data)
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]) & 255)
`;

// In front of the board: the answer to loop_next_turn starts at once, with a comment line every 15 s, and ends with the board's own answer.
const streaming = (board) =>
  http.createServer(async (req, res) => {
    let body = '';
    for await (const part of req.setEncoding('utf8')) body += part;
    const up = http.request(board + req.url, { method: req.method, headers: { ...req.headers, host: new URL(board).host } });
    let alive;
    res.on('close', () => (clearInterval(alive), res.writableFinished || up.destroy()));
    up.on('error', () => res.destroy());
    const held = /"loop_next_turn"/.test(body) && /"tools\/call"/.test(body);
    if (held) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      res.write(': waiting\n\n');
      alive = setInterval(() => res.write(': still waiting\n\n'), 15_000);
    }
    up.on('response', async (from) => {
      if (!held) return res.writeHead(from.statusCode, from.headers), from.pipe(res);
      let text = '';
      for await (const part of from.setEncoding('utf8')) text += part;
      res.end(`event: message\ndata: ${text}\n\n`);
    });
    up.end(body);
  });
const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));

// The words of .claude/commands/kanban-loop.md, without what needs a partner or a repo.
const prompt = (seconds) => `Join the autonomous loop of project LONG in this session.

- Repeatedly call the kanban MCP tool \`loop_next_turn\` with \`{"project": "LONG", "agent": "ann", "wait_seconds": ${seconds}}\` until it returns \`action: "stop"\`.
- Always pass \`agent: "ann"\` on every \`kanban\` MCP call.
- Handle each returned \`action\`:
  - \`"wait"\`: immediately call \`loop_next_turn\` again with \`wait_seconds: ${seconds}\`.
  - \`"implement"\`: do what the task's description says, nothing else. Then call \`loop_next_turn\` again.
  - \`"stop"\`: say in one line that the loop is over, and stop.`;

async function run(name, kind, seconds, stopAfter, options) {
  const all = (key) => options.filter((o) => o.startsWith(`${key}=`)).map((o) => o.slice(key.length + 1));
  const [workAt] = all('work').map(Number);
  const [timeout] = all('timeout').map(Number);
  const [model = 'opus'] = all('model');
  const headless = options.includes('headless');
  const dir = path.join(here, name);
  fs.mkdirSync(dir); // A name is used once.
  const { createApp } = await from('src/server.js');
  const app = createApp({ dbPath: ':memory:' });
  const board = await listen(app.server);
  const front = kind === 'stream' ? streaming(board) : null;
  const url = front ? await listen(front) : board;
  const call = async (method, where, body, role) => {
    const res = await fetch(board + where, { method, headers: { 'content-type': 'application/json', 'x-agent': role ? 'human' : 'bob', ...(role && { 'x-role': role }) }, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`${where}: ${res.status} ${await res.text()}`);
    return res.json();
  };
  await call('POST', '/api/projects', { key: 'LONG', name: 'Long waits', hands_off: true }, 'director');
  await call('POST', '/api/projects/LONG/loop/start', { goal: 'Wait', participants: [{ agent: 'ann', roles: ['implement'] }, { agent: 'bob', roles: ['implement'] }], config: { allow_task_generation: false } }, 'director');

  // What the board sees of each held call: when it came, when it was answered, and whether the client hung up first.
  const calls = [];
  let first;
  const began = new Promise((resolve) => (first = resolve));
  const real = app.kanban.nextLoopTurn;
  app.kanban.nextLoopTurn = async function (project, agent, args, signal) {
    const c = { n: calls.length + 1, asked: args.wait_seconds, from: Date.now() };
    calls.push(c);
    signal?.addEventListener('abort', () => (c.hungUp ??= c.to ? undefined : Date.now()));
    first();
    const answer = await real.call(this, project, agent, args, signal);
    Object.assign(c, { to: Date.now(), action: answer.action, task: answer.task?.key, answer });
    return answer;
  };

  const session = randomUUID();
  const config = path.join(dir, 'mcp.json');
  fs.writeFileSync(config, JSON.stringify({ mcpServers: { kanban: { type: 'http', url: `${url}/mcp`, headers: { 'X-Agent': 'ann' }, ...(timeout && { timeout }) } } }));
  // No Claude Code, MCP or board variable of the session or shell that starts this.
  const env = Object.fromEntries(Object.entries(process.env).filter(([n]) => !/^(CLAUDE|MCP_|KANBAN_|ANTHROPIC_|BASH_)|^(API|DIRECTOR|RUNNER)_KEY$/.test(n)));
  const extra = Object.fromEntries(all('env').map((e) => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1)]));
  Object.assign(env, { TERM: 'xterm-256color', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }, extra);
  // Only this board, no settings of the user, and nothing but the board's tools without a question that nobody would answer.
  const args = ['--session-id', session, '--model', model, '--strict-mcp-config', '--mcp-config', config, '--setting-sources', 'project,local', '--permission-mode', 'dontAsk', '--allowedTools', 'mcp__kanban'];
  const text = prompt(seconds);
  const version = execFileSync('claude', ['--version'], { encoding: 'utf8' }).trim();
  const screen = path.join(dir, 'screen.txt');
  const child = headless
    ? spawn('claude', ['-p', text, ...args], { env, stdio: ['ignore', fs.openSync(screen, 'w'), fs.openSync(path.join(dir, 'stderr.txt'), 'w')] })
    : spawn('python3', ['-c', WINDOW, screen, 'claude', text, ...args], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  const claude = headless ? child.pid : Number(await new Promise((resolve) => child.stdout.once('data', resolve)));
  await wait(1000);
  note(claude, `claude (${name})`);
  const pid = lines(noted).findLast((p) => p.pid === claude);
  let exited = null;
  child.on('exit', (code) => (exited = { code, at: Date.now() }));

  const meta = { name, kind, seconds, stopAfter, workAt, timeout, extra, model, mode: headless ? 'claude -p' : 'interactive window', version, session, pid };
  const save = () => fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({ ...meta, calls, exited, marks }, null, 1));
  const marks = [];
  const asked = () => /trust\s*this\s*folder|Doyoutrust/i.test(fs.readFileSync(screen, 'utf8').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ''));
  if ((await Promise.race([began, wait(120_000, 'none')])) === 'none') {
    marks.push({ at: Date.now(), what: asked() ? 'it asked whether to trust the folder; not answered' : 'no call within 120 s' });
  } else {
    const t0 = calls[0].from;
    const at = (s) => wait(Math.max(0, t0 + s * 1000 - Date.now()));
    if (workAt) {
      await at(workAt);
      const word = `heron-${randomBytes(4).toString('hex')}`;
      const task = await call('POST', '/api/tasks', { project: 'LONG', title: 'Say the word', status: 'todo', criteria: ['The word is in a comment'], description: `Call add_comment on this task with exactly this body: ${word}` });
      marks.push({ at: Date.now(), what: `${task.key} is ready, word ${word}` });
      for (let i = 0; i < 600 && !exited; i++) {
        const said = (await (await fetch(`${board}/api/tasks/${task.key}`)).json()).comments.find((c) => c.body.includes(word));
        if (said) {
          marks.push({ at: Date.now(), what: `the session's comment has the word: ${said.body}` });
          break;
        }
        await wait(500);
      }
    }
    while (Date.now() < t0 + stopAfter * 1000 && !exited) await wait(200);
    await call('PATCH', '/api/projects/LONG/loop', { status: 'stopped' }, 'director');
    marks.push({ at: Date.now(), what: 'the loop is stopped' });
    // Until the session has been quiet for 20 s.
    const log = transcript(session);
    while (!exited && Date.now() - Math.max(marks.at(-1).at, log ? fs.statSync(log).mtimeMs : 0) < 20_000) await wait(1000);
  }
  marks.push({ at: Date.now(), what: exited ? `Claude Code had ended by itself, exit code ${exited.code}` : 'the test ends Claude Code' });
  if (!exited) console.log(await end(pid));
  save();
  const log = transcript(session);
  if (log) fs.copyFileSync(log, path.join(dir, 'transcript.jsonl'));
  front?.close();
  await app.close();
  show(name);
}

const transcript = (session) => {
  const top = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
  return fs.readdirSync(top).map((d) => path.join(top, d, `${session}.jsonl`)).find((f) => fs.existsSync(f)) ?? null;
};

// Everything below reads what a run left: run.json (the board's side) and transcript.jsonl (the session's side).
function show(name) {
  const dir = path.join(here, name);
  const r = JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf8'));
  const log = lines(path.join(dir, 'transcript.jsonl')).filter((e) => !e.isSidechain);
  const t0 = r.calls[0]?.from ?? r.marks[0].at;
  const rel = (at) => `${(at - t0) / 1000 < 0 ? '' : '+'}${((at - t0) / 1000).toFixed(1)}`.padStart(7);
  const utc = (at) => new Date(at).toISOString().slice(11, 23);
  const models = new Set(log.map((e) => e.message?.model).filter((m) => m && m !== '<synthetic>'));
  const settings = [r.timeout && `"timeout": ${r.timeout}`, ...Object.entries(r.extra).map(([k, v]) => `${k}=${v}`)].filter(Boolean).join(', ') || 'default';
  console.log(`=== ${r.name}: ${r.kind} server, wait_seconds ${r.seconds}, settings: ${settings}\n${r.version}, ${[...models].join(', ')}, ${r.mode}, 0 = ${new Date(t0).toISOString()}`);
  for (const c of r.calls) {
    const over = c.hungUp ?? c.to;
    // The board's answer, all of its text, somewhere in what the session was given.
    const whole = c.answer && log.some((e) => e.type !== 'assistant' && JSON.stringify(e).includes(JSON.stringify(JSON.stringify(c.answer)).slice(1, -1)));
    console.log(`board  call ${c.n}, asked for ${c.asked} s: ${utc(c.from)} to ${over ? utc(over) : '(never)'}, ${over ? ((over - c.from) / 1000).toFixed(1) : '?'} s, ${c.hungUp ? 'THE CLIENT HUNG UP' : `answered "${c.action}"${c.task ? ` ${c.task}` : ''}`}${c.hungUp ? '' : `, whole in the transcript: ${whole ? 'yes' : 'NO'}`}`);
  }
  const events = r.marks.filter((m) => m.what !== 'the test ends Claude Code').map((m) => ({ at: m.at, text: `test   ${m.what}` }));
  const short = (v, n = 200) => {
    const text = clean(typeof v === 'string' ? v : Array.isArray(v) && v.every((b) => b.type === 'text') ? v.map((b) => b.text).join(' ') : JSON.stringify(v)).replace(/\s+/g, ' ');
    return text.length > n ? `${text.slice(0, n)}…` : text;
  };
  const ids = new Set();
  const inLoop = new Set();
  const uses = {};
  const usage = { input: 0, cached: 0, output: 0 };
  let started = false;
  for (const e of log) {
    const at = Date.parse(e.timestamp);
    if (e.type === 'assistant') {
      if (e.message.model === '<synthetic>') {
        events.push({ at, text: `notice ${short(e.message.content)}` });
        continue;
      }
      for (const b of e.message.content) {
        if (b.type === 'tool_use') {
          uses[b.name] = (uses[b.name] ?? 0) + 1;
          if (/loop_next_turn/.test(b.name)) started = true;
        }
        // The board's lines have each loop_next_turn.
        if (b.type !== 'thinking' && !/ToolSearch|loop_next_turn/.test(b.name)) events.push({ at, text: `model  ${b.type === 'tool_use' ? `calls ${b.name.replace('mcp__kanban__', '')} ${short(b.input)}` : `says: ${short(b.text)}`}` });
      }
      if (!ids.has(e.message.id)) {
        const u = e.message.usage;
        usage.input += u.input_tokens + (u.cache_creation_input_tokens ?? 0);
        usage.cached += u.cache_read_input_tokens ?? 0;
        usage.output += u.output_tokens;
      }
      ids.add(e.message.id);
      if (started) inLoop.add(e.message.id);
    } else if (e.type === 'user' && at) {
      const content = typeof e.message.content === 'string' ? [{ type: 'text', text: e.message.content }] : e.message.content;
      for (const b of content) {
        if (/^Join the autonomous loop/.test(b.text ?? '') || JSON.stringify(b).includes('"tool_reference"')) continue; // The prompt, and what ToolSearch found.
        events.push({ at, text: b.type === 'tool_result' ? `result ${b.is_error ? 'ERROR ' : ''}${short(b.content, /^\{"action"/.test(b.content?.[0]?.text) ? 60 : 130)}` : `given  ${short(b.text ?? b, 200)}` });
      }
    } else if (e.type === 'queue-operation' && /<status>failed/.test(e.content ?? '')) events.push({ at, text: `queued ${short(e.content, 420)}` });
  }
  for (const e of events.toSorted((a, b) => a.at - b.at)) console.log(`${rel(e.at)}  ${e.text}`);
  console.log(`model calls: ${ids.size}, of them ${inLoop.size} from the first loop_next_turn on; tool calls: ${JSON.stringify(uses).replaceAll('mcp__kanban__', '')}`);
  console.log(`tokens: ${usage.input} new or written to the cache, ${usage.cached} read from it, ${usage.output} out\n`);
}

const [mode, name, kind, seconds, stopAfter, ...options] = process.argv.slice(2);
if (mode === 'run' && ['plain', 'stream'].includes(kind)) await run(name, kind, Number(seconds), Number(stopAfter), options);
else if (mode === 'show') show(name);
else if (mode === 'end') for (const p of lines(noted)) console.log(await end(p));
else {
  console.log('See the top of this file.');
  process.exitCode = 2;
}
process.exit();
```
