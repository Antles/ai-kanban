#!/usr/bin/env node
// Installs the global Claude Code slash command `~/.claude/commands/kanban-loop.md`
// so you can type `/kanban-loop <PROJECT> <goal>` from ANY Claude Code terminal
// to start the AI Kanban loop, pop open a visible side-by-side Gemini (`agy`)
// terminal, and immediately join the loop.
//
// Usage:
//   npm run install:claude-loop
//   node scripts/install-claude-loop.js [--dest ~/.claude/commands/kanban-loop.md] [--url http://localhost:8080] [--mode auto] [--setup-mcp]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AGENT_KINDS, ensureAgyKanbanMcp, ensureCodexKanbanMcp, parseFallback } from './launch-gemini-loop.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_LAUNCHER_PATH = path.join(REPO_ROOT, 'scripts', 'launch-gemini-loop.js');
const DEFAULT_DEST = path.join(os.homedir(), '.claude', 'commands', 'kanban-loop.md');

export function parseInstallArgs(argv = process.argv.slice(2), env = process.env) {
  const opts = {
    dest: DEFAULT_DEST,
    launcherPath: DEFAULT_LAUNCHER_PATH,
    url: (env.KANBAN_URL || 'http://localhost:8080').replace(/\/+$/, ''),
    apiKey: env.KANBAN_API_KEY || env.API_KEY || '',
    claudeAgent: 'claude',
    agAgent: 'antigravity',
    codexAgent: 'codex',
    fallback: ['codex'], // agent CLIs that take over when Gemini runs out of usage; [] = none
    mode: 'auto',
    layout: 'side-by-side',
    agyBin: env.AGY_BIN || 'agy',
    codexBin: env.CODEX_BIN || 'codex',
    setupMcp: false,
    dryRun: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => argv[++i] ?? '';
    if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--setup-mcp') opts.setupMcp = true;
    else if (arg === '--dest') opts.dest = path.resolve(next());
    else if (arg === '--launcher') opts.launcherPath = path.resolve(next());
    else if (arg === '--url') opts.url = next().replace(/\/+$/, '');
    else if (arg === '--api-key') opts.apiKey = next();
    else if (arg === '--claude-agent') opts.claudeAgent = next();
    else if (arg === '--ag-agent') opts.agAgent = next();
    else if (arg === '--codex-agent') opts.codexAgent = next();
    else if (arg === '--fallback') opts.fallback = parseFallback(next());
    else if (arg === '--no-fallback') opts.fallback = [];
    else if (arg === '--codex-bin') opts.codexBin = next();
    else if (arg === '--mode') opts.mode = next();
    else if (arg === '--layout') opts.layout = next();
    else if (arg === '--agy-bin') opts.agyBin = next();
  }
  return opts;
}

export function renderClaudeLoopCommand({
  launcherPath = DEFAULT_LAUNCHER_PATH,
  url = 'http://localhost:8080',
  claudeAgent = 'claude',
  agAgent = 'antigravity',
  codexAgent = 'codex',
  fallback = ['codex'],
  mode = 'auto',
  layout = 'side-by-side',
} = {}) {
  const fallbacks = fallback.filter((kind) => kind !== 'gemini');
  const fallbackAgent = (kind) => (kind === 'codex' ? codexAgent : agAgent);
  const extraFlags = [
    url !== 'http://localhost:8080' ? `--url ${url}` : '',
    claudeAgent !== 'claude' ? `--claude-agent ${claudeAgent}` : '',
    agAgent !== 'antigravity' ? `--ag-agent ${agAgent}` : '',
    codexAgent !== 'codex' ? `--codex-agent ${codexAgent}` : '',
    fallbacks.length === 0 ? '--no-fallback' : fallbacks.join(',') !== 'codex' ? `--fallback ${fallbacks.join(',')}` : '',
    mode !== 'auto' ? `--mode ${mode}` : '',
    layout !== 'side-by-side' ? `--layout ${layout}` : '',
  ]
    .filter(Boolean)
    .join(' ');
  const flagSuffix = extraFlags ? ` ${extraFlags}` : '';
  const [next] = fallbacks;
  const nextLabel = next ? AGENT_KINDS[next].label : '';
  const nextAgent = next ? fallbackAgent(next) : '';
  const fallbackNote = next
    ? `\n   - The window is supervised: if Gemini runs out of usage (or its CLI crashes or goes silent) while the loop is running, the supervisor swaps ${nextLabel} in by itself. The board replaces participant \`"${agAgent}"\` with \`"${nextAgent}"\`, hands Gemini's unfinished claims back, and \`${next}\` starts in the same window. When ${nextLabel} runs out in turn, Gemini gets the seat back the same way, and so on until the loop is over; if both are out, the window waits for usage to come back. You don't need to do anything: your partner's name simply changes.`
    : '';
  const trustNote = `\n   - If it says that an agent would stop at a question such as "Trust this folder?", tell the user, with what to do about it. Never answer it yourself: that is saved, and lets the folder's settings run code. ${
    next ? `If it opened no terminal because of that and names ${nextLabel} as able to start, run it again with the options it gives.` : 'If it opened no terminal because of that, go on alone until the user has answered, then run it again.'
  }`;
  const waitNote = next
    ? ` If the loop sits waiting on your partner for several turns, peek. A window that says it is waiting for usage to come back is handled: carry on. If it shows a usage-limit error that has sat there for minutes and no swap has happened (\`loop_status\` still lists the same partner), swap it yourself: \`node ${launcherPath} <PROJECT> --cli ${next} --replace ${agAgent} --cwd "$(pwd)"${flagSuffix}\` when \`"${agAgent}"\` is the one out, or \`--cli gemini --replace ${nextAgent}\` when it is \`"${nextAgent}"\`, then carry on.`
    : '';

  return `---
description: Start an AI Kanban autonomous loop, launch a visible side-by-side Gemini (agy) terminal, and join the loop
argument-hint: [PROJECT_KEY] <goal description>
---

Start an autonomous AI Kanban project loop, open a visible side-by-side Gemini (\`agy\`) terminal so the user can watch both agents live, and then immediately join the loop yourself.

User request: \`$ARGUMENTS\`

Follow these steps in order:

1. **Resolve project key and goal**
   - Call the \`kanban\` MCP tool \`list_projects\`.
   - If the first word of \`$ARGUMENTS\` matches an existing project key (case-insensitive), use it as \`PROJECT\` and the rest of \`$ARGUMENTS\` as \`GOAL\`.
   - Otherwise, check whether any project's \`repo_path\` matches the current working directory (\`pwd\`); if so, use that project's key as \`PROJECT\` and all of \`$ARGUMENTS\` as \`GOAL\`.
   - If only one project exists on the board and no key was supplied, use it.
   - If the project still cannot be determined, ask the user which project key to use (or offer to create one with \`create_project\`) and stop before launching.

2. **Start the loop on the board**
   - Call the \`kanban\` MCP tool \`loop_start\` with:
     - \`project\`: \`<PROJECT>\`
     - \`agent\`: \`"${claudeAgent}"\`
     - \`participants\`: \`["${claudeAgent}", "${agAgent}"]\`
     - \`reset_iterations\`: \`true\`
     - \`goal\`: \`<GOAL>\` (omit \`goal\` only if the user gave no goal text and wants to reuse the existing saved goal)
   - If \`loop_start\` fails because \`hands_off\` is not enabled on that project, tell the user to enable Hands-off mode on the board (or start the board with \`KANBAN_HANDS_OFF=1\`) and stop.

3. **Launch the visible Gemini (\`agy\`) terminal side-by-side**
   - Run this command via Bash (replace \`<PROJECT>\` with the resolved uppercase project key):
     \`\`\`bash
     node ${launcherPath} <PROJECT> --cwd "$(pwd)"${flagSuffix}
     \`\`\`
   - This automatically checks/registers the \`kanban\` MCP server in \`agy\`, opens it next to this one (a pane when you're in tmux, else an Apple Terminal window on a Mac, else a new tmux session: the output then says how to attach), starts the runner if the project has its work checked or merged by one, and starts \`agy --mode ${mode} -i "<kickoff prompt>"\` so Gemini immediately begins calling \`loop_next_turn\`.${fallbackNote}${trustNote}
   - Report in one short line that the loop for \`<PROJECT>\` is running and the Gemini terminal is open side-by-side (include the window ID, or the \`tmux attach\` command, from the launcher output and the board URL \`${url}\`).

4. **Immediately join the loop in this Claude Code terminal**
   - Repeatedly call \`loop_next_turn\` with \`{"project": "<PROJECT>", "agent": "${claudeAgent}", "wait_seconds": 55}\` until it returns \`action: "stop"\`.
   - Always pass \`agent: "${claudeAgent}"\` on every \`kanban\` MCP call so peer review and task ownership remain distinct from your partner (\`"${agAgent}"\`${next ? `, or \`"${nextAgent}"\` after a swap` : ''}).
   - Handle each returned \`action\` thoroughly:
     - \`"plan"\`: triage backlog tasks into \`todo\` and/or create concrete, well-scoped tasks toward the goal (with \`criteria\`, \`context\`, \`scope\`). When the turn names \`failing_tasks\`, rewrite or split those first. Once everything in the goal is genuinely built and verified with zero open tasks remaining, call \`loop_complete\` with \`mode: "propose"\`.
     - \`"implement"\`: read the full briefing (\`agent_brief\`, \`checkpoint\`, \`criteria\`, \`context\`, \`comments\`), implement or rework the task in its \`workspace\` if the turn names one (create the worktree with the command given), tick criteria with \`check_criteria\` + evidence, run required checks (unless the turn names what the runner runs: then run only the tests covering your change and any optional checks it names), commit your changes, and call \`submit_for_review\` with the commit. If a runner checks the project, what you submit is run on a clean checkout and comes back if it fails.
     - \`"review"\`: inspect the handoff, diff, criteria and verification steps, run checks, and call \`review_task\` (\`verdict: "accept"\` or \`"changes"\`). Feedback that would apply to other tasks too also goes in \`lesson\`, as one general sentence.
     - \`"verify_completion"\`: independently audit all work against the project goal and run checks/tests, then call \`loop_complete\` with \`mode: "verify"\` and \`verdict: "accept"\` or \`"reject"\`.
     - \`"wait"\`: immediately call \`loop_next_turn\` again with \`wait_seconds: 55\`. If you want to check on Gemini's terminal after several waits, you can run \`node ${launcherPath} <PROJECT> --peek\`.${waitNote}
     - \`"stop"\`: summarize the final outcome and stop.
`;
}

export async function installClaudeLoopCommand(opts) {
  const content = renderClaudeLoopCommand({
    launcherPath: opts.launcherPath,
    url: opts.url,
    claudeAgent: opts.claudeAgent,
    agAgent: opts.agAgent,
    codexAgent: opts.codexAgent,
    fallback: opts.fallback,
    mode: opts.mode,
    layout: opts.layout,
  });

  if (opts.dryRun) {
    return { dryRun: true, dest: opts.dest, launcherPath: opts.launcherPath, content };
  }

  fs.mkdirSync(path.dirname(opts.dest), { recursive: true });
  fs.writeFileSync(opts.dest, content, 'utf8');

  let mcp = { status: 'skipped' };
  if (opts.setupMcp) {
    mcp = await ensureAgyKanbanMcp({
      url: opts.url,
      apiKey: opts.apiKey,
      agAgent: opts.agAgent,
      agyBin: opts.agyBin,
      skipMcpSetup: false,
      reconfigureMcp: false,
    });
    if (opts.fallback.includes('codex')) {
      const codex = await ensureCodexKanbanMcp({
        url: opts.url,
        apiKey: opts.apiKey,
        codexAgent: opts.codexAgent,
        codexBin: opts.codexBin,
        skipMcpSetup: false,
        reconfigureMcp: false,
      }).catch((err) => ({ status: 'warning', message: err.message }));
      mcp = { ...mcp, codex };
    }
  }

  return { ok: true, dest: opts.dest, launcherPath: opts.launcherPath, mcp };
}

function usage() {
  console.log(`Install the /kanban-loop slash command for Claude Code.

Usage:
  npm run install:claude-loop [-- options]

Options:
  --dest <path>          Destination command file (default: ~/.claude/commands/kanban-loop.md)
  --url <url>            Board URL (default: $KANBAN_URL or http://localhost:8080)
  --api-key <key>        Board API key (default: $KANBAN_API_KEY)
  --claude-agent <name>  Claude agent name (default: claude)
  --ag-agent <name>      Gemini/Antigravity agent name (default: antigravity)
  --fallback <list>      Agent CLIs that take over when Gemini runs out of usage (default: codex; --no-fallback for none)
  --codex-agent <name>   Codex agent name (default: codex)
  --mode <mode>          agy mode: auto | accept-edits | plan | default (default: auto)
  --layout <layout>      Terminal layout: side-by-side | window (default: side-by-side)
  --setup-mcp            Also ensure the kanban MCP server is registered in agy (and in codex, as the fallback)
  --dry-run              Print what would be written without touching disk
`);
}

async function main() {
  const opts = parseInstallArgs();
  if (opts.help) {
    usage();
    process.exit(0);
  }
  const res = await installClaudeLoopCommand(opts);
  if (opts.dryRun) {
    console.log(`Would write ${res.dest}:\n\n${res.content}`);
    return;
  }
  console.log(`Installed Claude Code command: ${res.dest}`);
  console.log(`Launcher script: ${res.launcherPath}`);
  if (opts.setupMcp) {
    console.log(`Antigravity MCP setup: ${res.mcp.status}${res.mcp.message ? ` (${res.mcp.message})` : ''}`);
    if (res.mcp.codex) console.log(`Codex MCP setup: ${res.mcp.codex.status}${res.mcp.codex.message ? ` (${res.mcp.codex.message})` : ''}`);
  }
  console.log('\nIn any Claude Code terminal, run:');
  console.log('  /kanban-loop <PROJECT> <your goal here>');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
