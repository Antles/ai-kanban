#!/usr/bin/env node
// Host CLI bridge that drives an AI Kanban autonomous project loop using
// Claude Code (CLI / --resume / tmux) and Antigravity (ConversationService / tmux).
//
// Usage:
//   npm run loop -- APP
//   npm run loop -- APP --url http://localhost:8080 --claude-agent claude --ag-agent antigravity
//   npm run loop -- APP --claude-mode tmux --claude-tmux main:0.0 --ag-mode conversation
//   npm run loop -- APP --dry-run
//
// Zero dependencies: Node >= 22 built-ins only.
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export function parseBridgeArgs(argv = process.argv.slice(2), env = process.env) {
  const opts = {
    project: '',
    url: env.KANBAN_URL || 'http://localhost:8080',
    apiKey: env.KANBAN_API_KEY || env.API_KEY || '',
    claudeAgent: 'claude',
    claudeMode: 'cli', // cli | tmux | none
    claudeSession: '',
    claudeTmux: '',
    claudeCwd: process.cwd(),
    claudeBin: env.CLAUDE_BIN || 'claude',
    agAgent: 'antigravity',
    agMode: 'conversation', // conversation | tmux | none
    agTmux: '',
    agModel: 'pro',
    agAddress: env.ANTIGRAVITY_LS_ADDRESS || '',
    agCsrf: env.ANTIGRAVITY_CSRF_TOKEN || '',
    agProjectId: env.ANTIGRAVITY_PROJECT_ID || '',
    waitSeconds: 25,
    pollSeconds: 5,
    dryRun: false,
    once: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => argv[++i] ?? '';
    if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--once') opts.once = true;
    else if (arg === '--url') opts.url = next().replace(/\/+$/, '');
    else if (arg === '--api-key') opts.apiKey = next();
    else if (arg === '--claude-agent') opts.claudeAgent = next();
    else if (arg === '--claude-mode') opts.claudeMode = next();
    else if (arg === '--claude-session') opts.claudeSession = next();
    else if (arg === '--claude-tmux') opts.claudeTmux = next();
    else if (arg === '--claude-cwd') opts.claudeCwd = next();
    else if (arg === '--claude-bin') opts.claudeBin = next();
    else if (arg === '--ag-agent') opts.agAgent = next();
    else if (arg === '--ag-mode') opts.agMode = next();
    else if (arg === '--ag-tmux') opts.agTmux = next();
    else if (arg === '--ag-model') opts.agModel = next();
    else if (arg === '--ag-address') opts.agAddress = next();
    else if (arg === '--ag-csrf') opts.agCsrf = next();
    else if (arg === '--ag-project-id') opts.agProjectId = next();
    else if (arg === '--wait') opts.waitSeconds = Math.max(0, Math.min(60, Number(next()) || 25));
    else if (arg === '--poll') opts.pollSeconds = Math.max(1, Number(next()) || 5);
    else if (!arg.startsWith('-') && !opts.project) opts.project = arg.toUpperCase();
  }
  return opts;
}

export function buildTurnPrompt(project, agentName, turn, boardUrl) {
  const header = `AI Kanban autonomous loop turn #${turn.iteration ?? '?'} for project ${project} as agent "${agentName}" (board: ${boardUrl}).`;
  if (turn.action === 'implement') {
    const t = turn.task;
    return [
      header,
      `ACTION: ${turn.is_rework ? 'REWORK' : 'IMPLEMENT'} ${t.key} — ${t.title}`,
      t.repo ? `Repo: ${t.repo.path} (base: ${t.repo.base_branch})` : '',
      t.checkpoint ? `Checkpoint:\n${t.checkpoint.body}` : '',
      `Instructions: ${turn.instructions}`,
      `Always pass agent: "${agentName}" on kanban MCP calls (or header X-Agent: ${agentName} on HTTP).`,
      'Complete this single turn thoroughly, commit your work, tick criteria with evidence, call submit_for_review, and exit.',
    ]
      .filter(Boolean)
      .join('\n\n');
  }
  if (turn.action === 'review') {
    const t = turn.task;
    return [
      header,
      `ACTION: REVIEW ${t.key} — ${t.title} (submitted by ${t.handoff?.submitted_by ?? t.assignee}, round ${t.review_round ?? 1})`,
      t.repo ? `Repo: ${t.repo.path} (base: ${t.repo.base_branch})` : '',
      t.handoff?.summary ? `Handoff summary:\n${t.handoff.summary}` : '',
      t.diff_stat ? `Diff stat:\n${t.diff_stat}` : '',
      `Instructions: ${turn.instructions}`,
      `Always pass agent: "${agentName}" on kanban MCP calls (or header X-Agent: ${agentName} on HTTP).`,
      `After verifying code, criteria, and checks, post your verdict with review_task for ${t.key} and exit.`,
    ]
      .filter(Boolean)
      .join('\n\n');
  }
  if (turn.action === 'plan') {
    const backlog = (turn.backlog_tasks ?? []).map((t) => `- ${t.key}: ${t.title}`).join('\n');
    return [
      header,
      'ACTION: PLAN / TRIAGE',
      turn.goal ? `Project Goal:\n${turn.goal}` : '',
      backlog ? `Untriaged Backlog:\n${backlog}` : 'Backlog is empty.',
      `Done tasks so far: ${(turn.done_tasks ?? []).length}`,
      `Instructions: ${turn.instructions}`,
      `Always pass agent: "${agentName}" on kanban MCP calls (or header X-Agent: ${agentName} on HTTP).`,
      'Finish this planning turn (either create/promote tasks into "todo" OR call loop_complete with mode: "propose") and exit.',
    ]
      .filter(Boolean)
      .join('\n\n');
  }
  if (turn.action === 'verify_completion') {
    return [
      header,
      `ACTION: VERIFY COMPLETION (proposed by ${turn.proposal?.proposed_by})`,
      turn.goal ? `Project Goal:\n${turn.goal}` : '',
      turn.proposal?.summary ? `Proposal Summary:\n${turn.proposal.summary}` : '',
      `Instructions: ${turn.instructions}`,
      `Always pass agent: "${agentName}" on kanban MCP calls (or header X-Agent: ${agentName} on HTTP).`,
      'Audit everything against the goal, run tests, then call loop_complete with mode: "verify" (verdict: "accept" or "reject") and exit.',
    ]
      .filter(Boolean)
      .join('\n\n');
  }
  return `${header}\nACTION: ${turn.action}\n${turn.instructions || ''}`;
}

function execChild(cmd, args, { cwd, env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve({ code, stdout, stderr });
      else reject(new Error(`${cmd} exited with code ${code}: ${stderr.trim() || stdout.trim()}`));
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createClaudeDriver(opts, log) {
  if (opts.claudeMode === 'none') return null;
  if (opts.claudeMode === 'tmux') {
    if (!opts.claudeTmux) throw new Error('--claude-tmux <session:window.pane> is required for --claude-mode tmux');
    return {
      name: opts.claudeAgent,
      async run(prompt, turn) {
        const oneLine = prompt.replace(/\s+/g, ' ').trim();
        log(`Sending ${turn.action} turn to Claude tmux pane ${opts.claudeTmux}`);
        if (opts.dryRun) return { dryRun: true, mode: 'tmux', target: opts.claudeTmux, prompt: oneLine };
        await execChild('tmux', ['send-keys', '-t', opts.claudeTmux, '-l', oneLine]);
        await execChild('tmux', ['send-keys', '-t', opts.claudeTmux, 'Enter']);
        // Give the interactive session time to claim/update before checking again.
        await sleep(opts.pollSeconds * 1000);
        return { ok: true };
      },
    };
  }
  return {
    name: opts.claudeAgent,
    async run(prompt, turn) {
      const args = ['-p', prompt];
      if (opts.claudeSession) args.push('--resume', opts.claudeSession);
      log(`Running Claude CLI for ${turn.action}${turn.task ? ` (${turn.task.key})` : ''}`);
      if (opts.dryRun) return { dryRun: true, mode: 'cli', cmd: opts.claudeBin, args };
      const res = await execChild(opts.claudeBin, args, { cwd: opts.claudeCwd });
      return { ok: true, stdout: res.stdout.slice(-1000) };
    },
  };
}

export function createAntigravityDriver(opts, log) {
  if (opts.agMode === 'none') return null;
  if (opts.agMode === 'tmux') {
    if (!opts.agTmux) throw new Error('--ag-tmux <session:window.pane> is required for --ag-mode tmux');
    return {
      name: opts.agAgent,
      async run(prompt, turn) {
        const oneLine = prompt.replace(/\s+/g, ' ').trim();
        log(`Sending ${turn.action} turn to Antigravity tmux pane ${opts.agTmux}`);
        if (opts.dryRun) return { dryRun: true, mode: 'tmux', target: opts.agTmux, prompt: oneLine };
        await execChild('tmux', ['send-keys', '-t', opts.agTmux, '-l', oneLine]);
        await execChild('tmux', ['send-keys', '-t', opts.agTmux, 'Enter']);
        await sleep(opts.pollSeconds * 1000);
        return { ok: true };
      },
    };
  }
  return {
    name: opts.agAgent,
    async run(prompt, turn) {
      const title = `Kanban ${opts.project} · ${turn.action}${turn.task ? ` ${turn.task.key}` : ''}`;
      log(`Dispatching Antigravity conversation "${title}"`);
      if (opts.dryRun) return { dryRun: true, mode: 'conversation', title, prompt };
      if (!opts.agAddress || !opts.agCsrf) {
        throw new Error(
          'ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN are required for --ag-mode conversation (or use --ag-mode none / --ag-mode tmux).',
        );
      }
      const headers = {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': opts.agCsrf,
      };
      const base = `http://${opts.agAddress}/product.v1.ConversationService`;
      const createBody = {
        title,
        model: opts.agModel,
        tags: ['ai-kanban-loop', opts.project.toLowerCase()],
        prompt: [{ text: prompt }],
        ...(opts.agProjectId && { projectId: opts.agProjectId }),
      };
      const createdRes = await fetch(`${base}/CreateConversation`, {
        method: 'POST',
        headers,
        body: JSON.stringify(createBody),
      });
      if (!createdRes.ok) throw new Error(`CreateConversation failed (${createdRes.status}): ${await createdRes.text()}`);
      const { conversation } = await createdRes.json();
      const id = conversation?.id;
      if (!id) throw new Error('CreateConversation returned no conversation id');
      log(`Antigravity conversation ${id} started; waiting for RUN_STATE_IDLE…`);
      while (true) {
        await sleep(opts.pollSeconds * 1000);
        const getRes = await fetch(`${base}/GetConversation`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ conversationId: id }),
        });
        if (!getRes.ok) throw new Error(`GetConversation failed (${getRes.status}): ${await getRes.text()}`);
        const data = await getRes.json();
        const runState = data.state?.runState ?? data.conversation?.state?.runState;
        if (runState === 'RUN_STATE_IDLE') {
          log(`Antigravity conversation ${id} finished.`);
          return { ok: true, conversationId: id };
        }
      }
    },
  };
}

async function fetchNextTurn(opts, agentName) {
  const headers = { 'Content-Type': 'application/json', 'X-Agent': agentName };
  if (opts.apiKey) headers.Authorization = `Bearer ${opts.apiKey}`;
  const res = await fetch(`${opts.url}/api/projects/${encodeURIComponent(opts.project)}/loop/next`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ agent: agentName, wait_seconds: opts.once ? 0 : opts.waitSeconds }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

export async function runAgentWorker(opts, driver, state, log) {
  while (!state.stopping) {
    let turn;
    try {
      turn = await fetchNextTurn(opts, driver.name);
    } catch (err) {
      log(`Board error: ${err.message}; retrying in ${opts.pollSeconds}s`);
      if (opts.once) return;
      await sleep(opts.pollSeconds * 1000);
      continue;
    }

    if (turn.action === 'stop') {
      log(`Stopping (${turn.loop_status}): ${turn.reason}`);
      return turn;
    }
    if (turn.action === 'wait') {
      log(`Waiting: ${turn.reason}`);
      if (opts.once) return turn;
      await sleep((turn.retry_after_seconds ?? 2) * 1000);
      continue;
    }

    const prompt = buildTurnPrompt(opts.project, driver.name, turn, opts.url);
    try {
      const result = await driver.run(prompt, turn);
      if (opts.dryRun) log(`Dry run result: ${JSON.stringify(result).slice(0, 400)}`);
    } catch (err) {
      log(`Driver error on ${turn.action}: ${err.message}`);
      await sleep(opts.pollSeconds * 1000);
    }
    if (opts.once) return turn;
  }
}

function usage() {
  console.log(`AI Kanban Loop Bridge — drives Claude Code and Antigravity against a project loop.

Usage:
  npm run loop -- <PROJECT> [options]

Options:
  --url <url>                Board URL (default: $KANBAN_URL or http://localhost:8080)
  --api-key <key>            Board API key (default: $KANBAN_API_KEY)
  --claude-agent <name>      Claude agent name on the board (default: claude)
  --claude-mode <mode>       cli | tmux | none (default: cli)
  --claude-session <id>      Resume an existing Claude Code session ID (cli mode)
  --claude-tmux <target>     Target tmux pane for an open Claude session (tmux mode)
  --claude-cwd <dir>         Working directory for Claude CLI (default: cwd)
  --ag-agent <name>          Antigravity agent name on the board (default: antigravity)
  --ag-mode <mode>           conversation | tmux | none (default: conversation)
  --ag-tmux <target>         Target tmux pane for an open Antigravity CLI session
  --ag-model <model>         Antigravity model alias for CreateConversation (default: pro)
  --ag-project-id <id>       Antigravity projectId (default: $ANTIGRAVITY_PROJECT_ID)
  --wait <seconds>           Long-poll seconds per request, 0-60 (default: 25)
  --once                     Run at most one turn per worker and exit
  --dry-run                  Fetch turn and print prompts without spawning agents
`);
}

async function main() {
  const opts = parseBridgeArgs();
  if (opts.help || !opts.project) {
    usage();
    process.exit(opts.help ? 0 : 1);
  }
  const makeLog = (tag) => (msg) => console.log(`[${new Date().toISOString().slice(11, 19)}] [${tag}] ${msg}`);
  const drivers = [
    createClaudeDriver(opts, makeLog(opts.claudeAgent)),
    createAntigravityDriver(opts, makeLog(opts.agAgent)),
  ].filter(Boolean);

  if (!drivers.length) {
    console.error('Both drivers are disabled (--claude-mode none and --ag-mode none). Nothing to run.');
    process.exit(1);
  }

  const state = { stopping: false };
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      if (state.stopping) process.exit(1);
      state.stopping = true;
      console.log('\nStopping loop bridge after active turns finish…');
    });
  }

  console.log(`Loop bridge connected to ${opts.url} for project ${opts.project} (workers: ${drivers.map((d) => d.name).join(', ')})`);
  await Promise.all(drivers.map((d) => runAgentWorker(opts, d, state, makeLog(d.name))));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
