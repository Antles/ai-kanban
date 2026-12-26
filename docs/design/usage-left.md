# Do the agent CLIs say how much usage is left?

This is the report of KB-212, for the bet B-016. It was measured on 26 December 2026 (UTC) on one Mac (macOS 26.6.2), with the code at 12e6d96. CLI versions: Claude Code 2.1.358, `agy` 1.5.19, codex-cli 0.177.3.

**4 of 4 probes: yes.** Three CLIs answer, and all three can be asked without a model turn.

| Probe | Says what is left? | Without a model turn? | Seen well below the limit? | Form |
|---|---|---|---|---|
| 1. Claude Code, headless `-p` | **Yes.** `rate_limit_event` in `stream-json --verbose`; not in `json` | The event: no. `claude -p "/usage"`: **yes** | Yes (63% and 27% used) | Event: JSON. `/usage`: English text |
| 2. Claude Code, status line of a window | **Yes**, `rate_limits`, after the first answer only | No | Yes (63% and 27% used) | JSON |
| 3. `agy -p "/usage"` | **Yes** | **Yes** | Yes (58% and 53% used) | JSON |
| 4. `codex app-server`, `account/rateLimits/read` | **Yes** | **Yes** | Yes (0% used) | JSON |

**This meets outcome 1 of B-016:** CLIs return remaining usage without a model turn. Outcome 2 is also true of `stream-json` taken alone. Outcomes 3 and 4 aren't met. `gives_up_when` isn't met: 3 model turns were spent, and nothing needed a paid API call, a new dependency or a direct call to a usage endpoint.

**Next step, by that outcome:** read the figures before a claim, report them to the board so that the lead holds back claims ahead of a shared limit, and change `src/staffing.js:338`. This task changed no code and no other text.

**What no probe could show:** how any of them answers near a limit or past it. No account was near one.

## The three statements

| Statement | Still holds? |
|---|---|
| `src/staffing.js:338`: `left_of_a_subscription: 'not known: no CLI says it'` | **No.** "No CLI says it" is false for all three versions above. "Not known" stays true of the board until something reads the figures. |
| `docs/design/lead.md:415` (now line 421): "The board can't see how much of a subscription is left, so this lowers the risk and doesn't remove it." | **As a description of today's board, yes**: nothing reads the figures. **As a limit on what is possible, no.** |
| `docs/design/lead.md:620` (now line 626): "**Knowing how much usage is left** on a subscription." | **Yes**, as a line in the list of what this version leaves out. It can now be built. |

The line numbers moved with KB-205. The words are the same.

## To weigh when building it

- **Claude's free reading is text.** `/usage` in print mode gives sentences such as `Current session: 63% used · … · resets <date> at <time> (<time zone>)`. A new version may word them differently. The JSON forms need a turn. A parser must treat a text that it can't read as "not known".
- **A running headless turn can report for free.** The bridge could switch to `stream-json --verbose` and take `rate_limit_event` from the turns that it runs anyway. It then has to read lines instead of one object.
- **The buckets differ.** `agy` has one pair of limits for Gemini models and another for Claude and GPT models. Those are `agy`'s own, not the Claude subscription. Claude has a session window, a week for all models and a week for one model. Codex lists its limits by `limitId`.
- **A window that hasn't started has no real reset time.** `agy` gives `1970-01-01T00:00:00Z` at 100% left. Codex gave "now plus the length of the window" at 0% used.
- **The figures are rough.** Three `agy` calls within 2 minutes gave 0.419, 0.410 and 0.419 for the same bucket. Claude's `/usage` said 28% for the week, and 33 s later the event said 0.27. Why isn't known. A threshold should leave room.

## Probe 1: Claude Code, headless

**Verdict: yes.** Run at 00:39:40 (`/usage`) and 00:40:11 UTC (the two turns).

```sh
F=(--model haiku --no-session-persistence --restricted --strict-mcp-config --mcp-config '{"mcpServers":{}}' --tools "")
claude -p /usage --output-format json "${F[@]}"
claude -p "Reply with the word ok." --output-format json "${F[@]}"
claude -p "Reply with the word ok." --output-format stream-json --verbose "${F[@]}"
```

The model was `claude-haiku-5-5`. No settings file was passed, so the user's settings were loaded as in any headless run.

| | `/usage` | turn, `json` | turn, `stream-json --verbose` |
|---|---|---|---|
| Model turns | 0 (`num_turns: 0`, `duration_api_ms: 0`) | 1 | 1 |
| Tokens (input / cache write / cache read / output) | 0 / 0 / 0 / 0 | 2 / 2385 / 649 / 4 | 2 / 0 / 3034 / 4 |
| `total_cost_usd` (list price; this is a subscription) | 0 | 0.00048569 | 0.00003254 |
| Quota figures | in the text of `result` | **none** | `rate_limit_event` |

- **Fields of the event:** `rate_limit_info.status`, `resetsAt`, `rateLimitType`, `overageStatus`, `overageDisabledReason`, `isUsingOverage`, `unifiedWindows.five_hour` and `.seven_day` (each `utilization` from 0 to 1, `resetsAt`, `status`), and `usageScopes.others.<opaque key>` (`utilization`, `resets_at`, `at_limit`). The last may be the one-model week of `/usage`; that isn't confirmed.
- **Limit kinds:** 5-hour session and 7 days; `/usage` also has a week for one model.
- **Reset time:** `resetsAt` in Unix seconds (`1798250400` is 26 December 02:00 UTC). `/usage` writes it in words, in the computer's time zone: a short month, a day, an hour with am or pm, and the name of the zone, such as `Jan 5 at 3pm (Europe/Berlin)` (a made-up example).
- **% well below the limit:** yes. Near the limit: not tested.
- **`/usage` is read-only here:** it answered with no turn and no tokens. It isn't an error or a message that the command needs a window.

`/usage`, the `result` field. The rest of it is a breakdown of what the sessions on this machine did, which was cut because it describes other work:

```text
You are currently using your subscription to power your Claude Code usage

Current session: 63% used · 3h 39m of 5h · resets <date> at <time> (<time zone>)
Current week (all models): 28% used · day 6 of 7 · resets <date> at <time> (<time zone>)
Current week (Fable): 0% used · resets <date> at <time> (<time zone>)
```

`/usage`, the counters of the same object:

```json
{"type":"result","subtype":"success","is_error":false,"local_command":"usage","num_turns":0,"duration_api_ms":0,"duration_ms":4720,"total_cost_usd":0,"modelUsage":{}}
```

`--output-format json`, the whole output:

```json
{"duration_api_ms":585,"stop_reason":"end_turn","session_id":"<uuid>","total_cost_usd":0.00048569,"usage":{"input_tokens":2,"cache_creation_input_tokens":2385,"cache_read_input_tokens":649,"output_tokens":4,"output_tokens_details":{"thinking_tokens":0},"server_tool_use":{"web_search_requests":0,"web_fetch_requests":0},"service_tier":"standard","cache_creation":{"ephemeral_1h_input_tokens":2385,"ephemeral_5m_input_tokens":0},"inference_geo":"global","iterations":[{"input_tokens":2,"output_tokens":4,"cache_read_input_tokens":649,"cache_creation_input_tokens":2385,"cache_creation":{"ephemeral_5m_input_tokens":0,"ephemeral_1h_input_tokens":2385},"type":"message"}],"speed":"standard","fallback_credit":null},"modelUsage":{"claude-haiku-5-5":{"inputTokens":2,"outputTokens":4,"cacheReadInputTokens":649,"cacheCreationInputTokens":2385,"webSearchRequests":0,"costUSD":0.00048569,"contextWindow":1000000,"maxOutputTokens":128000,"thinkingTokens":0,"cacheCreationEphemeral5mInputTokens":0,"cacheCreationEphemeral1hInputTokens":2385,"canonicalModel":"claude-haiku-5-5","provider":"firstParty","costBasis":"list"}},"permission_denials":[],"terminal_reason":"completed","fast_mode_state":"off","fast_mode_disabled_reason":"sdk_opt_in_required","subagent_stats":{"spawned":0,"requested":{"background":0,"foreground":0,"unset":0},"started_in_background":0,"max_depth":0,"spawned_by_subagents":0,"completed":0,"failed":0,"killed":{"parent":0,"user":0,"system":0},"refused":{"depth_limit":0,"concurrency_limit":0,"budget":0},"by_type":{}},"safety_stops":0,"is_error":false,"num_turns":1,"subtype":"success","api_error_status":null,"result":"ok","ttft_ms":799,"type":"result","duration_ms":807,"uuid":"<uuid>","ttft_stream_ms":799,"time_to_request_ms":221,"first_content_frame_ms":799,"queued_turn_count":0,"result_index":0,"credential_expires_at":"<redacted>"}
```

`--output-format stream-json --verbose`, the whole output. In the first line, the long lists are cut to `…`:

```json
{"type":"system","subtype":"init","cwd":"<tmp>/work","session_id":"<uuid>","tools":[],"mcp_servers":[],"model":"claude-haiku-5-5","permissionMode":"default","slash_commands":"…","terminal_slash_commands":"…","apiKeySource":"none","claude_code_version":"2.1.358","output_style":"default","agents":"…","skills":"…","plugins":"…","capabilities":"…","analytics_disabled":false,"product_feedback_disabled":false,"served_by_anthropic":true,"uuid":"<uuid>","sandbox_enabled":false,"original_cwd":"<tmp>/work","additional_directories":[],"fast_mode_state":"off","fast_mode_disabled_reason":"sdk_opt_in_required","per_turn_effort_active":true,"ultrathink_available":false,"ultrathink_typed_raises":false,"view_mode":"default","written_at":"2026-12-26T00:40:13.876Z"}
{"type":"assistant","message":{"model":"claude-haiku-5-5","id":"msg_<id>","type":"message","role":"assistant","content":[{"type":"text","text":"ok"}],"container":null,"stop_reason":null,"stop_sequence":null,"stop_details":null,"usage":{"input_tokens":2,"cache_creation_input_tokens":0,"cache_read_input_tokens":3034,"cache_creation":{"ephemeral_5m_input_tokens":0,"ephemeral_1h_input_tokens":0},"output_tokens":4,"service_tier":"standard","inference_geo":"global","speed":"standard"},"input_transformations":[],"diagnostics":null,"context_management":null},"parent_tool_use_id":null,"session_id":"<uuid>","uuid":"<uuid>","timestamp":"2026-12-26T00:40:14.497Z","request_id":"req_<id>"}
{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","resetsAt":1798250400,"rateLimitType":"five_hour","overageStatus":"rejected","overageDisabledReason":"org_level_disabled","isUsingOverage":false,"unifiedWindows":{"five_hour":{"utilization":0.63,"resetsAt":1798250400,"status":"allowed"},"seven_day":{"utilization":0.27,"resetsAt":1798354800,"status":"allowed"}},"usageScopes":{"others":{"<key>":{"utilization":0,"resets_at":1798354800,"at_limit":false}}}},"uuid":"<uuid>","session_id":"<uuid>","written_at":"2026-12-26T00:40:14.502Z"}
{"duration_api_ms":407,"stop_reason":"end_turn","session_id":"<uuid>","total_cost_usd":3.254e-05,"usage":{"input_tokens":2,"cache_creation_input_tokens":0,"cache_read_input_tokens":3034,"output_tokens":4,"output_tokens_details":{"thinking_tokens":0},"server_tool_use":{"web_search_requests":0,"web_fetch_requests":0},"service_tier":"standard","cache_creation":{"ephemeral_1h_input_tokens":0,"ephemeral_5m_input_tokens":0},"inference_geo":"global","iterations":[{"input_tokens":2,"output_tokens":4,"cache_read_input_tokens":3034,"cache_creation_input_tokens":0,"cache_creation":{"ephemeral_5m_input_tokens":0,"ephemeral_1h_input_tokens":0},"type":"message"}],"speed":"standard","fallback_credit":null},"modelUsage":{"claude-haiku-5-5":{"inputTokens":2,"outputTokens":4,"cacheReadInputTokens":3034,"cacheCreationInputTokens":0,"webSearchRequests":0,"costUSD":3.254e-05,"contextWindow":1000000,"maxOutputTokens":128000,"thinkingTokens":0,"cacheCreationEphemeral5mInputTokens":0,"cacheCreationEphemeral1hInputTokens":0,"canonicalModel":"claude-haiku-5-5","provider":"firstParty","costBasis":"list"}},"permission_denials":[],"terminal_reason":"completed","fast_mode_state":"off","fast_mode_disabled_reason":"sdk_opt_in_required","subagent_stats":{"spawned":0,"requested":{"background":0,"foreground":0,"unset":0},"started_in_background":0,"max_depth":0,"spawned_by_subagents":0,"completed":0,"failed":0,"killed":{"parent":0,"user":0,"system":0},"refused":{"depth_limit":0,"concurrency_limit":0,"budget":0},"by_type":{}},"safety_stops":0,"is_error":false,"num_turns":1,"subtype":"success","api_error_status":null,"result":"ok","ttft_ms":631,"type":"result","duration_ms":637,"uuid":"<uuid>","ttft_stream_ms":630,"time_to_request_ms":229,"first_content_frame_ms":630,"queued_turn_count":0,"result_index":0,"model_usage_since_last_result":{"claude-haiku-5-5":{"inputTokens":2,"outputTokens":4,"cacheReadInputTokens":3034,"cacheCreationInputTokens":0,"webSearchRequests":0,"costUSD":3.254e-05,"contextWindow":1000000,"maxOutputTokens":128000,"thinkingTokens":0,"cacheCreationEphemeral5mInputTokens":0,"cacheCreationEphemeral1hInputTokens":0,"canonicalModel":"claude-haiku-5-5","provider":"firstParty","costBasis":"list"}},"credential_expires_at":"<redacted>","written_at":"2026-12-26T00:40:14.504Z"}
```

## Probe 2: Claude Code, status line of a window

**Verdict: yes**, after the first answer. Run at 00:40:28 UTC.

```sh
claude --model haiku --restricted --strict-mcp-config --mcp-config '{"mcpServers":{}}' --tools "" \
  --setting-sources project,local --settings "$D/bin/settings.json"
```

It ran in a pseudo-terminal (`tui.py` below), in a worktree of this repo that Claude Code already trusted. `settings.json` set `statusLine` to `sl.sh`. The user's own settings weren't loaded. The transcript says `"entrypoint":"cli"` and holds one answer of the model.

- **Before a turn** (two payloads in the first 12 s): **no `rate_limits` field.**
- **After the turn** (the third payload): `rate_limits.five_hour` and `.seven_day`, each with `used_percentage` (0 to 100) and `resets_at` (Unix seconds).
- **Limit kinds:** 5-hour and 7 days. No week for one model was in it.
- **% well below the limit:** yes (63 and 27). Near the limit: not tested.
- **Cost:** 1 turn, 4032 input tokens and 4 output tokens, `total_cost_usd` 0.00081 at list price. The session also got a name (`session_name`), which may be a small request of its own.
- **Leaving:** typing `/exit` did not end the window. The screen showed `/auto-mode-setup` with its question instead. Nothing was chosen. The script ended the process by its pid, and `~/.claude/settings.json` had not changed since 21 December.
- **Not the same as `context_window.used_percentage`**, which is about the size of the conversation.

The first payload (the second differs only in `total_duration_ms`):

```json
{"session_id":"<uuid>","transcript_path":"~/.claude/projects/-<home>-Developer-ai-kanban--kanban-worktrees-KB-212/<uuid>.jsonl","cwd":"~/Developer/ai-kanban/.kanban/worktrees/KB-212","scratchpad_dir":"<tmp>/scratchpad","effort":{"level":"medium"},"model":{"id":"claude-haiku-5-5","display_name":"Haiku 5.5"},"workspace":{"current_dir":"~/Developer/ai-kanban/.kanban/worktrees/KB-212","project_dir":"~/Developer/ai-kanban/.kanban/worktrees/KB-212","added_dirs":[],"git_worktree":"KB-212","repo":{"host":"github.com","owner":"<owner>","name":"ai-kanban"}},"version":"2.1.358","output_style":{"name":"default"},"cost":{"total_cost_usd":0,"total_duration_ms":656,"total_api_duration_ms":0,"total_lines_added":0,"total_lines_removed":0},"context_window":{"total_input_tokens":0,"total_output_tokens":0,"context_window_size":1000000,"current_usage":null,"used_percentage":null,"remaining_percentage":null},"exceeds_200k_tokens":false,"fast_mode":false,"thinking":{"enabled":true}}
```

The payload after the turn:

```json
{"session_id":"<uuid>","transcript_path":"~/.claude/projects/-<home>-Developer-ai-kanban--kanban-worktrees-KB-212/<uuid>.jsonl","cwd":"~/Developer/ai-kanban/.kanban/worktrees/KB-212","scratchpad_dir":"<tmp>/scratchpad","prompt_id":"<uuid>","effort":{"level":"medium"},"session_name":"Ok reply","model":{"id":"claude-haiku-5-5","display_name":"Haiku 5.5"},"workspace":{"current_dir":"~/Developer/ai-kanban/.kanban/worktrees/KB-212","project_dir":"~/Developer/ai-kanban/.kanban/worktrees/KB-212","added_dirs":[],"git_worktree":"KB-212","repo":{"host":"github.com","owner":"<owner>","name":"ai-kanban"}},"version":"2.1.358","output_style":{"name":"default"},"cost":{"total_cost_usd":0.0008129500000000001,"total_duration_ms":14399,"total_api_duration_ms":1326,"total_lines_added":0,"total_lines_removed":0},"context_window":{"total_input_tokens":4032,"total_output_tokens":4,"context_window_size":1000000,"current_usage":{"input_tokens":2,"output_tokens":4,"cache_creation_input_tokens":3385,"cache_read_input_tokens":645},"used_percentage":1,"remaining_percentage":99},"exceeds_200k_tokens":false,"prompt_cache":{"warm":true,"caching_observed":true,"ttl":"1h","expires_at":1798249243,"requests":1,"misses":0,"expected_rebuilds":0,"hit_ratio":0.15997023809523808,"cache_write_tokens":3385,"miss_recache_tokens":0,"last_miss_at":null,"last_miss_cause":null,"miss_causes":{},"recache_tokens_if_cold":4032},"fast_mode":false,"thinking":{"enabled":true},"rate_limits":{"five_hour":{"used_percentage":63,"resets_at":1798250400},"seven_day":{"used_percentage":27,"resets_at":1798354800}}}
```

## Probe 3: `agy -p "/usage"`

**Verdict: yes.** Run at 00:39:38 UTC, with exit code 0 and nothing on stderr.

```sh
sandbox-exec -f "$D/no-board.sb" agy -p "/usage" --output-format json --log-file "$D/out/agy-usage.log"
```

`agy`'s own settings hold an entry for the board, and no flag to leave it out was found. So the call ran in a sandbox that blocks only `localhost:8080` (profile below). The log shows no attempt to start an MCP server.

- **Fields:** `command.data.groups[].buckets[]` with `id`, `window` (`weekly` or `5h`), `remaining_fraction` (0 to 1) and `reset_time` (ISO 8601, UTC). `response` has the same as tab-separated text, with whole percentages **remaining**.
- **Limit kinds:** weekly and 5-hour, for each of two groups of models.
- **% well below the limit:** yes. Near the limit: not tested.
- **Model turn:** none. `num_turns: 0`, all token counts 0, no model was chosen by flag.
- **Quota spent:** none reported.
- **Conversation left behind:** none. `conversation_id` is empty, there was no new file in `~/.gemini/antigravity-cli/conversations`, and `history.jsonl` stayed at 106 lines. This held for all three calls.
- **It takes 2 to 4 s.**

```json
{"conversation_id":"","status":"SUCCESS","response":"Gemini Models\tWeekly Limit Remaining\t47%\t2026-12-28T20:34:55Z\nGemini Models\tFive Hour Limit Remaining\t42%\t2026-12-26T02:05:06Z\nClaude and GPT models\tWeekly Limit Remaining\t77%\t2026-12-31T10:04:27Z\nClaude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z\n","duration_seconds":0,"num_turns":0,"usage":{"input_tokens":0,"output_tokens":0,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":0},"command":{"name":"usage","data":{"description":"Within each group, models share a weekly limit and a 5-hour limit. Quota is consumed proportionally to the cost of the tokens. Thus, limits will last longer with shorter tasks or using more cost-effective models. The 5-hour limit smooths out aggregate demand to fairly distribute global capacity across all users, while your weekly limit is tied directly to your individual tier.","groups":[{"name":"Gemini Models","description":"Models within this group: Gemini Neon, Gemini Carbon, Gemini Helium, Gemini Hydrogen, Orchestrator (Neon), Orchestrator (Carbon)","buckets":[{"id":"gemini-weekly","name":"Weekly Limit Remaining","description":"You have used some of your weekly limit, it will fully refresh in 2 days, 19 hours.","window":"weekly","remaining_fraction":0.47086578607559204,"reset_time":"2026-12-28T20:34:55Z"},{"id":"gemini-5h","name":"Five Hour Limit Remaining","description":"You have used some of your 5-hour limit, it will fully refresh in 1 hour, 25 minutes.","window":"5h","remaining_fraction":0.41877686977386475,"reset_time":"2026-12-26T02:05:06Z"}]},{"name":"Claude and GPT models","description":"Models within this group: Claude Opus 5.5, Claude Sonnet 5.5","buckets":[{"id":"3p-weekly","name":"Weekly Limit Remaining","description":"You have used some of your weekly limit, it will fully refresh in 5 days, 9 hours.","window":"weekly","remaining_fraction":0.7747183442115784,"reset_time":"2026-12-31T10:04:27Z"},{"id":"3p-5h","name":"Five Hour Limit Remaining","window":"5h","remaining_fraction":1,"reset_time":"1970-01-01T00:00:00Z"}]}]}}}
```

**Extra, at 00:41:19 and 00:41:23 UTC:** `-p "/quota"` is the same command (the answer says `"name":"usage"`). With `--output-format stream-json` the same object comes in a `command_result` event and again in a `result` event. The `response` of each:

```text
quota, json:
Gemini Models	Weekly Limit Remaining	47%	2026-12-28T20:34:55Z
Gemini Models	Five Hour Limit Remaining	41%	2026-12-26T02:05:06Z
Claude and GPT models	Weekly Limit Remaining	77%	2026-12-31T10:04:27Z
Claude and GPT models	Five Hour Limit Remaining	100%	1970-01-01T00:00:00Z
usage, stream-json (result event):
Gemini Models	Weekly Limit Remaining	47%	2026-12-28T20:34:55Z
Gemini Models	Five Hour Limit Remaining	42%	2026-12-26T02:05:06Z
Claude and GPT models	Weekly Limit Remaining	77%	2026-12-31T10:04:27Z
Claude and GPT models	Five Hour Limit Remaining	100%	1970-01-01T00:00:00Z
```

## Probe 4: `codex app-server`

**Verdict: yes.** Run at 00:40:02 UTC, with exit code 0, nothing on stderr and 1.1 s in all.

```sh
sandbox-exec -f "$D/no-board.sb" python3 -I "$D/bin/codex_limits.py" -c mcp_servers.kanban.enabled=false
```

The script (below) sends `initialize`, `initialized` and `account/rateLimits/read` to `codex app-server` over stdio. Lines with `->` were sent, lines with `<-` came back:

```text
-> {"id": 1, "method": "initialize", "params": {"clientInfo": {"name": "usage-probe", "version": "0"}}}
<- {"id":1,"result":{"userAgent":"usage-probe/0.177.3 (Mac OS 26.6.2; arm64) Apple_Terminal/470.2 (usage-probe; 0)","codexHome":"~/.codex","platformFamily":"unix","platformOs":"macos"}}
-> {"method": "initialized"}
-> {"id": 2, "method": "account/rateLimits/read"}
<- {"method":"remoteControl/status/changed","params":{"status":"disabled","serverName":"<computer>","installationId":"<redacted>","environmentId":null},"emittedAtMs":1798245603250}
<- {"id":2,"result":{"ordinaryUsageAllowed":true,"rateLimits":{"limitId":"codex","limitName":null,"normalModelSlug":null,"primary":{"usedPercent":0,"windowDurationMins":300,"resetsAt":1798263603},"secondary":{"usedPercent":0,"windowDurationMins":10080,"resetsAt":1798850403},"credits":{"hasCredits":false,"unlimited":false,"balance":"0"},"individualLimit":null,"spendControlReached":false,"planType":"<plan>","rateLimitReachedType":null},"rateLimitsByLimitId":{"codex":{"limitId":"codex","limitName":null,"normalModelSlug":null,"primary":{"usedPercent":0,"windowDurationMins":300,"resetsAt":1798263603},"secondary":{"usedPercent":0,"windowDurationMins":10080,"resetsAt":1798850403},"credits":{"hasCredits":false,"unlimited":false,"balance":"0"},"individualLimit":null,"spendControlReached":false,"planType":"<plan>","rateLimitReachedType":null}},"rateLimitResetCredits":{"availableCount":1,"credits":[{"id":"RateLimitResetCredit_<id>","resetType":"codexRateLimits","status":"available","grantedAt":1795672666,"expiresAt":1798264666,"title":"Full reset (Weekly + 5 hr)","description":"Thanks for using Codex! You've been granted one free rate limit reset."}]},"accountId":"<redacted>","rateLimitUpsell":null}}
```

- **Fields:** `ordinaryUsageAllowed`; `rateLimits` and `rateLimitsByLimitId.<id>` with `primary` and `secondary` (`usedPercent`, `windowDurationMins`, `resetsAt`), `credits`, `individualLimit`, `spendControlReached`, `planType`, `rateLimitReachedType`; `rateLimitResetCredits`; `accountId`; `rateLimitUpsell`.
- **Limit kinds:** 300 minutes (5 hours) and 10080 minutes (7 days), and credits.
- **Reset time:** `resetsAt` in Unix seconds.
- **% well below the limit:** yes, 0% used. Near or past it: not tested. KB-190 saw this account out of usage until 26 December, so whether the call answers then was to be checked. By the time of this probe it showed 0% used, so that stays open.
- **Cost:** no thread and no turn was started, and no file appeared in `~/.codex/sessions`.
- **Not tried:** the schema of this version (`codex app-server generate-json-schema`) also lists `account/rateLimits/updated`, a notification, and `account/usage/read`.

## How to repeat it

The three readings that cost nothing are `claude -p /usage …`, `agy -p "/usage" …` and `codex_limits.py`. Put the files below in `$D/bin`, a new folder outside the repo, and make `$D/out` and `$D/work`.

- **Environment:** every run dropped the variables that begin with `KANBAN_`, `CLAUDE`, `ANTHROPIC_`, `MCP_`, `BASH_`, `GH_`, `GITHUB_`, `GITLAB_`, `SSH_` or `GIT_`, and the board's and npm's keys. `run.py` and `tui.py` do that. It covers `KEYS` in `scripts/agents.js` for what was set here.
- **Folder:** the headless runs ran in the empty `$D/work`, as `python3 -I "$D/bin/run.py" <label> "$D/out" "$D/work" 120 -- <command>`.

`no-board.sb`. It was first checked on a port of the test's own, where both `127.0.0.1` and `localhost` were refused:

```scheme
(version 1)
(allow default)
(deny network-outbound (remote tcp "localhost:8080"))
```

`settings.json` (write the real path of `$D`):

```json
{"statusLine":{"type":"command","command":"sh $D/bin/sl.sh"}}
```

`sl.sh` (write the real path of `$D`):

```sh
#!/bin/sh
# status line command: keeps each JSON payload that it gets, one per line, and prints a short text
{ tr -d '\n'; echo; } >> $D/out/statusline.jsonl
echo usage-probe
```

`codex_limits.py`:

```python
# usage: python3 -I codex_limits.py [codex app-server options]
# Asks `codex app-server` over stdio for the account's rate limits. Starts no thread and no model turn.
import json, select, subprocess, sys, time

p = subprocess.Popen(['codex', 'app-server', *sys.argv[1:]], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=sys.stderr)

def send(msg):
    print('->', json.dumps(msg), flush=True)
    p.stdin.write((json.dumps(msg) + '\n').encode())
    p.stdin.flush()

buf = b''
def answer(want, limit=30):
    global buf
    end = time.time() + limit
    while time.time() < end:
        while b'\n' in buf:
            line, buf = buf.split(b'\n', 1)
            print('<-', line.decode(), flush=True)
            if json.loads(line).get('id') == want:
                return
        if select.select([p.stdout], [], [], 1)[0]:
            chunk = p.stdout.read1(65536)
            if not chunk:
                break
            buf += chunk
    print('no answer for id', want)

send({'id': 1, 'method': 'initialize', 'params': {'clientInfo': {'name': 'usage-probe', 'version': '0'}}})
answer(1)
send({'method': 'initialized'})
send({'id': 2, 'method': 'account/rateLimits/read'})
answer(2)
p.stdin.close()
try:
    p.wait(10)
except subprocess.TimeoutExpired:
    p.terminate()
    p.wait(10)
print('exit', p.returncode)
```

`run.py`:

```python
# usage: python3 -I run.py <label> <outdir> <cwd> <timeout_s> -- cmd args...
import os, re, signal, subprocess, sys, time
label, out, cwd, limit = sys.argv[1], sys.argv[2], sys.argv[3], float(sys.argv[4])
cmd = sys.argv[sys.argv.index('--') + 1:]
DROP = re.compile(r'^(KANBAN_|CLAUDE|ANTHROPIC_|MCP_|BASH_|(API|DIRECTOR|RUNNER)_KEY$|GH_|GITHUB_|GITLAB_|SSH_|GIT_|NPM_TOKEN$|NODE_AUTH_TOKEN$)')
env = {k: v for k, v in os.environ.items() if not DROP.match(k)}
env.update(DISABLE_AUTOUPDATER='1', CLAUDE_CODE_DISABLE_AUTO_MEMORY='1')

def started(pid):
    return subprocess.run(['ps', '-o', 'lstart=', '-p', str(pid)], capture_output=True, text=True).stdout.strip()

def descendants(root):
    rows = [l.split(None, 2) for l in subprocess.run(['ps', '-axo', 'pid=,ppid=,comm='], capture_output=True, text=True).stdout.splitlines()]
    found, todo = {}, [root]
    while todo:
        p = todo.pop()
        for pid, ppid, comm in rows:
            if int(ppid) == p:
                found[int(pid)] = comm
                todo.append(int(pid))
    return found

with open(f'{out}/{label}.stdout', 'wb') as so, open(f'{out}/{label}.stderr', 'wb') as se:
    t = time.time()
    p = subprocess.Popen(cmd, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=so, stderr=se)
    mine, seen = started(p.pid), {}
    while p.poll() is None and time.time() - t < limit:
        for pid, comm in descendants(p.pid).items():
            seen.setdefault(pid, (started(pid), comm))
        time.sleep(0.3)
    if p.poll() is None and started(p.pid) == mine:
        p.send_signal(signal.SIGTERM)
    p.wait(10)
    print(f'{label}: pid {p.pid} started [{mine}] exit {p.returncode} after {time.time() - t:.1f}s')
    for pid, (when, comm) in seen.items():
        left = when and started(pid) == when
        print(f'  child {pid} [{when}] {os.path.basename(comm)} {"STILL RUNNING" if left else "gone"}')
        if left:
            os.kill(pid, signal.SIGTERM)
            print('    sent SIGTERM')
```

`tui.py`:

```python
# usage: python3 -I tui.py <outdir> <folder that Claude Code already trusts>
# Opens Claude Code in a pseudo-terminal, waits, sends one tiny prompt, waits, and types /exit.
import json, os, pty, re, select, signal, subprocess, sys, time
out, cwd = sys.argv[1], sys.argv[2]
here = os.path.dirname(os.path.abspath(__file__))
DROP = re.compile(r'^(KANBAN_|CLAUDE|ANTHROPIC_|MCP_|BASH_|(API|DIRECTOR|RUNNER)_KEY$|GH_|GITHUB_|GITLAB_|SSH_|GIT_|NPM_TOKEN$|NODE_AUTH_TOKEN$)')
env = {k: v for k, v in os.environ.items() if not DROP.match(k)}
env.update(DISABLE_AUTOUPDATER='1', CLAUDE_CODE_DISABLE_AUTO_MEMORY='1', TERM='xterm-256color', COLUMNS='160', LINES='50')
cmd = ['claude', '--model', 'haiku', '--restricted', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
       '--tools', '', '--setting-sources', 'project,local', '--settings', f'{here}/settings.json']
pid, fd = pty.fork()
if pid == 0:
    os.chdir(cwd)
    os.execvpe(cmd[0], cmd, env)

def started():
    return subprocess.run(['ps', '-o', 'lstart=', '-p', str(pid)], capture_output=True, text=True).stdout.strip()

mine, screen, t0 = started(), bytearray(), time.time()
print('pid', pid, 'started', mine)

def wait(seconds):
    end = time.time() + seconds
    while time.time() < end:
        if select.select([fd], [], [], 0.5)[0]:
            try:
                chunk = os.read(fd, 65536)
            except OSError:
                return
            if not chunk:
                return
            screen.extend(chunk)

def payloads():
    try:
        return len(open(f'{out}/statusline.jsonl').read().splitlines())
    except FileNotFoundError:
        return 0

def text():
    return re.sub(r'\x1b\[[0-9;?]*[a-zA-Z]|\x1b[\]>][^\x07\x1b]*(\x07|\x1b\\)?', ' ', screen.decode(errors='replace'))

def stamp(what):
    print(f'{time.time() - t0:6.1f}s {what}: {payloads()} payloads', flush=True)

wait(12)
stamp('window open')
if re.search(r'trust\s*(this|the)?\s*(folder|files)', text(), re.I):
    print('a trust question is on the screen: stopping without an answer')
else:
    os.write(fd, b'Reply with the word ok.')
    wait(1)
    os.write(fd, b'\r')
    wait(20)
    stamp('after the turn')
    os.write(fd, b'/exit')
    wait(1)
    os.write(fd, b'\r')
    wait(8)
open(f'{out}/screen.txt', 'w').write(text())
done, status = os.waitpid(pid, os.WNOHANG)
if not done and started() == mine:
    os.kill(pid, signal.SIGTERM)
    wait(3)
    done, status = os.waitpid(pid, 0)
    print('ended by pid with SIGTERM')
print('exit status', status)
```

## What was left, and what was kept out

- **Processes:** `run.py` noted the pid and start time of each program and of its children. None was still running at the end. The window of probe 2 was ended by its pid, after its start time was compared. No `pkill` or `killall`.
- **The live board:** Claude Code ran with an empty MCP config, and `agy` and Codex ran with port 8080 blocked.
- **Settings:** no settings file of the user was edited. The CLIs wrote their own state as always, and probe 2 left a transcript in Claude Code's folder. The temporary folder was deleted afterwards.
- **Redacted:** ids of accounts, installations, sessions, messages and requests; the computer's name; home and temporary folders; the repo owner's name; the time when the login ends; the plan of the Codex account (`planType`); the computer's time zone, and the local dates and times in `/usage` that would give it away.
