#!/usr/bin/env node
// Launches a visible terminal next to Claude Code (an Apple Terminal window, or a tmux pane on Linux and
// inside tmux) running a partner agent, pre-connected to the AI Kanban loop: Antigravity CLI (`agy`) unless
// --cli names another one from scripts/agents.js or your agents.json.
// The window is supervised (scripts/loop-agent-runner.js): when the agent runs out of usage or goes
// silent, the next agent in the rotation (Codex by default) takes its seat in the loop, and hands it
// back to Gemini when it runs out in turn, round and round until the loop is over.
//
// Usage:
//   node scripts/launch-gemini-loop.js APP
//   node scripts/launch-gemini-loop.js APP --goal "Build X with tests" --cwd /path/to/repo
//   node scripts/launch-gemini-loop.js APP --layout side-by-side --mode auto
//   node scripts/launch-gemini-loop.js APP --fallback codex        (the default; --no-fallback turns it off)
//   node scripts/launch-gemini-loop.js APP --cli codex --replace antigravity   (swap by hand)
//   node scripts/launch-gemini-loop.js APP --cli opencode --fallback aider --terminal tmux
//   node scripts/launch-gemini-loop.js APP --peek
//   node scripts/launch-gemini-loop.js APP --dry-run
//
// Zero dependencies: Node >= 22 built-ins only.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CODEX_NO_UPDATE, agentCommand, agentEnv, agentSpec, ensureMcp, keyFor, loadAgents, otherBoard, runnerEnv, tokenVar } from './agents.js';
import { boardFetch } from './board-fetch.js';
import { trustQuestion } from './folder-trust.js';
import { loadRepos } from './repos.js';
import { hasRunnerHere, parseRunnerArgs } from './runner.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUNNER_PATH = path.join(HERE, 'loop-agent-runner.js');
const BRIDGE_PATH = path.join(HERE, 'loop-bridge.js');
const JOB_RUNNER_PATH = path.join(HERE, 'runner.js');

// The agent CLIs the side terminal has options of its own for; any other comes from the registry
// (scripts/agents.js). `flags` are the CLI's own flags for a launch; `promptArgs`
// is how it takes an opening prompt and stays interactive; `trust` is as in the registry.
export const AGENT_KINDS = {
  gemini: {
    label: 'Gemini',
    agent: (opts) => opts.agAgent,
    bin: (opts) => opts.agyBin,
    flags: (opts) => buildAgyArgs(opts),
    promptArgs: (prompt) => ['-i', prompt],
    trust: 'agy',
  },
  codex: {
    label: 'Codex',
    agent: (opts) => opts.codexAgent,
    bin: (opts) => opts.codexBin,
    flags: (opts) => buildCodexArgs(opts),
    promptArgs: (prompt) => [...CODEX_NO_UPDATE, prompt],
    trust: 'codex',
  },
};
const KIND_ALIASES = { gemini: 'gemini', agy: 'gemini', antigravity: 'gemini', codex: 'codex' };
const DEFAULT_FALLBACK = ['codex'];

export function agentKind(value, agents = loadAgents()) {
  return KIND_ALIASES[String(value).trim().toLowerCase()] ?? agentSpec(value, agents).kind;
}

// "codex", "codex,gemini" or "none" -> a list of kinds.
export function parseFallback(value, agents) {
  const names = String(value ?? '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
  if (names.some((n) => n.toLowerCase() === 'none')) return [];
  return [...new Set(names.map((n) => agentKind(n, agents)))];
}

export function parseLaunchArgs(argv = process.argv.slice(2), env = process.env) {
  const opts = {
    project: '',
    goal: '',
    start: false,
    url: (env.KANBAN_URL || 'http://localhost:8080').replace(/\/+$/, ''),
    apiKey: env.KANBAN_API_KEY || env.API_KEY || '',
    claudeAgent: 'claude',
    agAgent: 'antigravity',
    cwd: '',
    cwdExplicit: false,
    agyBin: env.AGY_BIN || 'agy',
    cli: 'gemini', // which agent CLI opens first: gemini (agy) | codex
    fallback: null, // agent CLIs that take turns with the first one, in order; null = the default (codex)
    codexAgent: 'codex',
    codexBin: env.CODEX_BIN || 'codex',
    replace: '', // board agent this launch takes over from (swaps the loop participant first)
    stallMinutes: 15, // silent this long, on screen and to the board, while the loop runs = swapped out; 0 turns it off
    quietSeconds: 90, // how long a usage-limit message must sit on a still screen before the swap
    retryMinutes: 30, // how long an agent that ran out of usage rests before its turn comes back
    mode: 'auto', // auto | accept-edits | plan | default
    skipPermissions: false,
    model: '',
    effort: '',
    layout: 'side-by-side', // side-by-side | window
    skipMcpSetup: false,
    skipTrustCheck: false,
    reconfigureMcp: false,
    maxIterations: 0,
    maxReviewRounds: -1,
    peek: false,
    peekLines: 40,
    windowId: '',
    terminal: 'auto', // auto | apple | tmux
    agentsFile: '',
    noRunner: false,
    dryRun: false,
    help: false,
  };
  // --cli and --fallback may name agents from this file, wherever it comes in the command.
  const fileAt = argv.indexOf('--agents-file');
  if (fileAt >= 0) opts.agentsFile = argv[fileAt + 1] ?? '';
  const kinds = () => loadAgents({ file: opts.agentsFile, env });
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => argv[++i] ?? '';
    if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--agents-file') next();
    else if (arg === '--terminal') opts.terminal = next();
    else if (arg === '--no-runner') opts.noRunner = true;
    else if (arg === '--start') opts.start = true;
    else if (arg === '--skip-mcp-setup') opts.skipMcpSetup = true;
    else if (arg === '--skip-trust-check') opts.skipTrustCheck = true;
    else if (arg === '--reconfigure-mcp') opts.reconfigureMcp = true;
    else if (arg === '--skip-permissions' || arg === '--dangerously-skip-permissions') opts.skipPermissions = true;
    else if (arg === '--peek') opts.peek = true;
    else if (arg === '--lines') opts.peekLines = Math.max(1, Number(next()) || 40);
    else if (arg === '--window-id') opts.windowId = next();
    else if (arg === '--goal') {
      opts.goal = next();
      opts.start = true;
    } else if (arg === '--url') opts.url = next().replace(/\/+$/, '');
    else if (arg === '--api-key') opts.apiKey = next();
    else if (arg === '--claude-agent') opts.claudeAgent = next();
    else if (arg === '--ag-agent' || arg === '--agent') opts.agAgent = next();
    else if (arg === '--cwd') {
      opts.cwd = next();
      opts.cwdExplicit = true;
    } else if (arg === '--agy-bin') opts.agyBin = next();
    else if (arg === '--cli') opts.cli = agentKind(next(), kinds());
    else if (arg === '--fallback') opts.fallback = parseFallback(next(), kinds());
    else if (arg === '--no-fallback') opts.fallback = [];
    else if (arg === '--codex-agent') opts.codexAgent = next();
    else if (arg === '--codex-bin') opts.codexBin = next();
    else if (arg === '--replace') opts.replace = next();
    else if (arg === '--stall-minutes') opts.stallMinutes = Math.max(0, Number(next()) || 0);
    else if (arg === '--quiet-seconds') opts.quietSeconds = Math.max(5, Number(next()) || 90);
    else if (arg === '--retry-minutes') opts.retryMinutes = Math.max(1, Number(next()) || 30);
    else if (arg === '--mode') opts.mode = next();
    else if (arg === '--model') opts.model = next();
    else if (arg === '--effort') opts.effort = next();
    else if (arg === '--layout') opts.layout = next();
    else if (arg === '--max-iterations') opts.maxIterations = Math.max(1, Number(next()) || 0);
    else if (arg === '--max-review-rounds') opts.maxReviewRounds = Math.max(0, Number(next()) || 0);
    else if (!arg.startsWith('-') && !opts.project) opts.project = arg.toUpperCase();
  }
  return opts;
}

export function shellQuote(str) {
  return `'${String(str).replace(/'/g, "'\\''")}'`;
}

// replaced: {agent, reason} when this agent is taking over a seat mid-loop.
export function buildKickoffPrompt(projectKey, agentName = 'antigravity', { boardUrl = 'http://localhost:8080', goal = '', replaced = null } = {}) {
  const lines = [
    `Join the autonomous AI Kanban loop for project ${projectKey} as agent "${agentName}" (board: ${boardUrl}).`,
    goal ? `Project goal: ${goal}` : '',
    replaced
      ? `You are taking over from agent "${replaced.agent}", which left mid-loop${replaced.reason ? ` (${replaced.reason})` : ''}. Its unfinished work went back to the board, so a task you get may be half done: read its checkpoint and comments, and check git status and existing branches before redoing anything.`
      : '',
    `Repeatedly call the kanban MCP tool loop_next_turn with {"project": "${projectKey}", "agent": "${agentName}", "wait_seconds": 55}.`,
    `Always pass agent: "${agentName}" on every kanban MCP call so peer review and ownership stay attributed to you.`,
    'Follow the returned action and instructions each turn:',
    '- "implement": read the full briefing (agent_brief, checkpoint, criteria, context, comments), implement or rework the task, tick criteria with check_criteria + evidence, run checks, commit, and call submit_for_review.',
    '- "review": inspect the handoff, diff, criteria and verify steps, run checks, and call review_task (verdict: "accept" or "changes").',
    '- "plan": triage backlog tasks to todo and/or create next tasks toward the project goal; once everything in the goal is genuinely built and verified with zero open tasks left, call loop_complete (mode: "propose").',
    '- "verify_completion": independently audit the project goal and run checks/tests, then call loop_complete (mode: "verify", verdict: "accept" or "reject").',
    '- "wait": immediately call loop_next_turn again with wait_seconds: 55.',
    '- "stop": summarize the final state and stop.',
    'Begin now by calling loop_next_turn.',
  ];
  return lines.filter(Boolean).join('\n');
}
export const buildGeminiKickoffPrompt = buildKickoffPrompt;

export function buildAgyArgs(opts) {
  const args = [];
  if (opts.skipPermissions) {
    args.push('--dangerously-skip-permissions');
  } else if (opts.mode && opts.mode !== 'default') {
    args.push('--mode', opts.mode);
  }
  if (opts.model) args.push('--model', opts.model);
  if (opts.effort) args.push('--effort', opts.effort);
  return args;
}

// The same launch modes, in Codex CLI's terms.
export function buildCodexArgs(opts) {
  const args = [];
  if (opts.skipPermissions) args.push('--dangerously-bypass-approvals-and-sandbox');
  else if (opts.mode === 'auto') args.push('--approve-for-me');
  else if (opts.mode === 'accept-edits') args.push('--sandbox', 'workspace-write', '--ask-for-approval', 'on-request');
  else if (opts.mode === 'plan') args.push('--sandbox', 'read-only');
  if (opts.model) args.push('--model', opts.model);
  return args;
}

// The agents this window runs, in order: the one that opens first, then its fallbacks. --model and
// --effort name one CLI's models, so they go to the first agent only.
export function agentChain(opts) {
  const agents = loadAgents({ file: opts.agentsFile });
  const first = agentKind(opts.cli || 'gemini', agents);
  const kinds = [...new Set([first, ...(opts.fallback ?? DEFAULT_FALLBACK)])];
  return kinds.map((kind, i) => {
    const spec = AGENT_KINDS[kind];
    if (!spec) return registryEntry(agents[kind], i === 0 ? opts : { ...opts, model: '' });
    return {
      kind,
      label: spec.label,
      agent: spec.agent(opts),
      bin: spec.bin(opts),
      args: spec.flags(i === 0 ? opts : { ...opts, model: '', effort: '' }),
      trust: spec.trust,
    };
  });
}

// A registry agent's place in the window. One that talks to the board itself opens its own interactive
// session; one that only answers in text runs there through the bridge, which has its own timeouts, so the
// supervisor doesn't judge it by a quiet screen.
function registryEntry(spec, opts) {
  const { kind, label, agent } = spec;
  if (spec.protocol === 'mcp' && spec.interactive) {
    const { bin, args, env } = agentCommand(spec, 'interactive', { prompt: '{prompt}', model: opts.model, repo: opts.cwd, project: opts.project, board: opts.url, apiKey: opts.apiKey });
    delete env.KANBAN_API_KEY;
    return { kind, label, agent, bin, args: [], interactive: args, ...(Object.keys(env).length && { env }), ...(spec.usage_limit && { usageLimit: spec.usage_limit }), ...(spec.trust && { trust: spec.trust }) };
  }
  return {
    kind,
    label,
    agent,
    bin: process.execPath,
    args: [BRIDGE_PATH, opts.project, '--agents', `${agent}=${kind}`, '--url', opts.url, '--exit-on-limit', ...(opts.agentsFile ? ['--agents-file', path.resolve(opts.agentsFile)] : [])],
    interactive: [],
    unwatched: true,
  };
}

// The opening arguments of a chain entry, prompt included.
export const entryArgs = (entry, prompt) =>
  entry.interactive ? [...entry.args, ...entry.interactive.map((a) => a.replaceAll('{prompt}', () => prompt))] : [...entry.args, ...AGENT_KINDS[entry.kind].promptArgs(prompt)];

// The tab title: names the agent running in it, and is what --peek looks for.
export function loopWindowTitle(project, entry) {
  return `${entry.label} Loop · ${project} (${entry.agent})`;
}

// The script the new window or pane runs (zsh or any sh): a header, then the supervisor, which runs the agent CLIs on this TTY.
export function buildRunnerScript({
  scriptPath,
  configPath,
  nodeBin = process.execPath,
  runnerPath = RUNNER_PATH,
  project,
  chain,
  claudeAgent,
  boardUrl,
  cwd,
  goal,
  title,
}) {
  const [first, ...fallbacks] = chain;
  const goalSummary = goal ? (goal.length > 160 ? `${goal.slice(0, 157)}...` : goal) : '';
  const rotationSummary = chain.map((f) => `${f.label} (${f.agent})`).join(' → ');

  return [
    '#!/bin/zsh',
    'set -u',
    `trap ${shellQuote(`rm -f ${shellQuote(scriptPath)} ${shellQuote(configPath)}`)} EXIT`,
    `cd ${shellQuote(cwd)} || exit 1`,
    `printf '\\033]0;%s\\007' ${shellQuote(title)}`,
    'clear',
    `printf '\\033[1;36m=== AI Kanban Loop · %s (%s) ===\\033[0m\\n' ${shellQuote(first.label)} ${shellQuote(first.agent)}`,
    `printf 'Project:  %s  |  Partner: %s\\n' ${shellQuote(project)} ${shellQuote(claudeAgent)}`,
    `printf 'Board:    %s\\n' ${shellQuote(boardUrl)}`,
    `printf 'Repo:     %s\\n' ${shellQuote(cwd)}`,
    goalSummary ? `printf 'Goal:     %s\\n' ${shellQuote(goalSummary)}` : '',
    fallbacks.length ? `printf 'Rotation: %s\\n' ${shellQuote(`${rotationSummary} → ${first.label} ...: each takes over when the one before it runs out of usage`)}` : '',
    `printf '\\033[2mInteractive session — watch live or type anytime to steer.\\033[0m\\n\\n'`,
    `${shellQuote(nodeBin)} ${shellQuote(runnerPath)} ${shellQuote(configPath)}`,
    'STATUS=$?',
    `printf '\\n\\033[2mLoop agent session exited (status %s). Window kept open for inspection.\\033[0m\\n' "$STATUS"`,
  ]
    .filter(Boolean)
    .join('\n')
    .concat('\n');
}

export function buildTerminalLaunchScript({ scriptPath, title, layout = 'side-by-side' }) {
  // JXA (JavaScript for Automation) script for Apple Terminal.
  // Uses AppKit NSScreen directly so no Finder Automation permission is needed.
  return `
ObjC.import('AppKit');
const term = Application('Terminal');
const prevWinId = term.windows.length > 0 ? term.windows[0].id() : null;
const command = ${JSON.stringify(`/bin/zsh ${shellQuote(scriptPath)}`)};
const title = ${JSON.stringify(title)};
const layout = ${JSON.stringify(layout)};

const tab = term.doScript(command);
delay(0.15);
let tty = '';
try { tty = String(tab.tty() || ''); } catch (e) {}
const allWins = term.windows();
let newWin = allWins[0];
if (tty) {
  for (let i = 0; i < allWins.length; i++) {
    const tabs = allWins[i].tabs();
    for (let j = 0; j < tabs.length; j++) {
      try {
        if (String(tabs[j].tty() || '') === tty) {
          newWin = allWins[i];
          break;
        }
      } catch (e) {}
    }
  }
}
const newWinId = newWin.id();
try { tab.customTitle = title; } catch (e) {}
try { tab.titleDisplaysCustomTitle = true; } catch (e) {}

if (layout === 'side-by-side') {
  try {
    const screens = $.NSScreen.screens;
    const primaryH = screens.objectAtIndex(0).frame.size.height;
    const vis = $.NSScreen.mainScreen.visibleFrame;
    const left = Math.round(vis.origin.x);
    const width = Math.round(vis.size.width);
    const height = Math.round(vis.size.height);
    const top = Math.round(primaryH - (vis.origin.y + vis.size.height));
    const halfW = Math.floor(width / 2);

    newWin.bounds = { x: left + halfW, y: top, width: width - halfW, height: height };
    if (prevWinId !== null && prevWinId !== newWinId) {
      for (let i = 0; i < allWins.length; i++) {
        if (allWins[i].id() === prevWinId) {
          allWins[i].bounds = { x: left, y: top, width: halfW, height: height };
          break;
        }
      }
    }
  } catch (e) {}
}

term.activate();
JSON.stringify({ windowId: newWinId, prevWindowId: prevWinId, tty: tty, title: title, layout: layout });
`.trim();
}

export function buildTerminalPeekScript({ project, windowId = '', lines = 40 }) {
  return `
const term = Application('Terminal');
const targetId = ${JSON.stringify(windowId ? Number(windowId) : null)};
const titleNeedle = ${JSON.stringify(`Loop · ${project} (`)};
const maxLines = ${Number(lines) || 40};
const wins = term.windows();
let matchTab = null;
let matchWinId = null;
for (let i = 0; i < wins.length; i++) {
  const w = wins[i];
  const wid = w.id();
  const tabs = w.tabs();
  for (let j = 0; j < tabs.length; j++) {
    const t = tabs[j];
    let title = '';
    try { title = String(t.customTitle() || ''); } catch (e) {}
    if ((targetId !== null && wid === targetId) || (!targetId && title.includes(titleNeedle))) {
      matchTab = t;
      matchWinId = wid;
      break;
    }
  }
  if (matchTab) break;
}
if (!matchTab) {
  JSON.stringify({ found: false, reason: 'No matching loop agent Apple Terminal window found.' });
} else {
  const raw = String(matchTab.contents() || '');
  const trimmed = raw.replace(/\\s+$/, '').split('\\n');
  const tail = trimmed.slice(-maxLines).join('\\n');
  let tabTitle = '';
  try { tabTitle = String(matchTab.customTitle() || ''); } catch (e) {}
  JSON.stringify({ found: true, windowId: matchWinId, title: tabTitle, tty: matchTab.tty(), busy: matchTab.busy(), output: tail });
}
`.trim();
}

// ------------------------------------------------------------------- tmux

// Where to open the partner: inside tmux, next to this pane; else in Apple Terminal on a Mac; else in a tmux
// session of its own, to attach to.
export async function pickTerminal(wanted, { env = process.env, platform = process.platform, exec = execChild } = {}) {
  if (!['auto', 'apple', 'tmux'].includes(wanted)) throw new Error(`--terminal must be auto, apple or tmux, not "${wanted}"`);
  if (wanted === 'apple' || (wanted === 'auto' && !env.TMUX && platform === 'darwin')) return 'apple';
  try {
    await exec('tmux', ['-V']);
  } catch {
    throw new Error("tmux isn't installed. Install it, or run the agents without a window: npm run loop -- APP --agents claude,codex");
  }
  return 'tmux';
}

export function buildTmuxLaunch({ project, scriptPath, cwd, layout = 'side-by-side', inTmux = false }) {
  const command = `/bin/sh ${shellQuote(scriptPath)}`;
  const print = ['-P', '-F', '#{pane_id} #{session_name}'];
  if (!inTmux) return ['new-session', '-d', ...print, '-s', `kanban-${project.toLowerCase()}-${process.pid}`, '-x', '200', '-y', '50', '-c', cwd, command];
  return layout === 'window' ? ['new-window', '-d', ...print, '-n', `kanban-${project.toLowerCase()}`, '-c', cwd, command] : ['split-window', '-h', '-d', ...print, '-c', cwd, command];
}

async function openTmux({ project, scriptPath, cwd, layout, title }, exec, env = process.env) {
  const inTmux = Boolean(env.TMUX);
  const { stdout } = await exec('tmux', buildTmuxLaunch({ project, scriptPath, cwd, layout, inTmux }));
  const [pane, session] = stdout.trim().split(' ');
  // Marked so --peek finds it, and kept after the agents end, like a Terminal window.
  await exec('tmux', ['set-option', '-p', '-t', pane, '@kanban_loop', project]);
  await exec('tmux', ['set-option', '-p', '-t', pane, 'remain-on-exit', 'on']);
  await exec('tmux', ['select-pane', '-t', pane, '-T', title]);
  return { kind: 'tmux', windowId: pane, tty: '', title, ...(!inTmux && { attach: `tmux attach -t ${session}` }) };
}

export async function peekTmux({ project, paneId = '', lines = 40 }, exec = execChild) {
  let panes;
  try {
    panes = (await exec('tmux', ['list-panes', '-a', '-F', '#{pane_id}|#{@kanban_loop}|#{pane_dead}|#{pane_title}'])).stdout.trim().split('\n');
  } catch {
    return { found: false, reason: 'No tmux server is running.' };
  }
  // The newest pane for the project: ids only go up.
  const mine = panes.map((p) => p.split('|')).filter(([id, key]) => (paneId ? id === paneId : key === project));
  const [id, , dead, ...title] = mine.sort((a, b) => Number(b[0].slice(1)) - Number(a[0].slice(1)))[0] ?? [];
  if (!id) return { found: false, reason: `No tmux pane is running a loop agent for ${project}.` };
  const { stdout } = await exec('tmux', ['capture-pane', '-p', '-t', id, '-S', '-200']);
  return { found: true, windowId: id, title: title.join('|'), tty: 'tmux', busy: dead !== '1', output: stdout.replace(/\n{4,}/g, '\n\n').replace(/\s+$/, '').split('\n').slice(-lines).join('\n') };
}

// ------------------------------------------------------------------ runner

// A project that has its work verified or merged by the runner stands still without one, so the launcher
// starts one that ends with the loop. Its output goes to a log file.
export function startJobRunner({ project, url, apiKey }) {
  const logPath = path.join(os.tmpdir(), `ai-kanban-runner-${project.toLowerCase()}.log`);
  const out = fs.openSync(logPath, 'a', 0o600);
  const child = spawn(process.execPath, [JOB_RUNNER_PATH, project, '--url', url, '--name', `runner-${project.toLowerCase()}`, '--until-loop-ends'], {
    detached: true,
    stdio: ['ignore', out, out],
    env: runnerEnv(apiKey && { KANBAN_API_KEY: apiKey }),
  });
  child.on('error', () => {});
  child.unref();
  fs.closeSync(out);
  return { pid: child.pid, log: logPath };
}

async function ensureJobRunner(opts, project, { fetchApi, startRunner }) {
  if (opts.noRunner || !(project?.verification || project?.merge_queue || project?.pull_requests)) return { status: 'not_needed' };
  const status = await fetchApi(opts, 'GET', `/api/projects/${encodeURIComponent(opts.project)}/runner`);
  if (await hasRunnerHere(status, { ...parseRunnerArgs([]), url: opts.url })) return { status: 'online' };
  return { status: 'started', ...startRunner({ project: opts.project, url: opts.url, apiKey: opts.apiKey }) };
}

function execChild(cmd, args, { cwd, env, stdin } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      env: agentEnv(env),
      stdio: [stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve({ code, stdout, stderr });
      else reject(new Error(`${cmd} exited with code ${code}: ${stderr.trim() || stdout.trim()}`));
    });
    if (stdin !== undefined) {
      child.stdin.write(stdin);
      child.stdin.end();
    }
  });
}

async function apiJson(opts, method, apiPath, body) {
  const headers = { 'Content-Type': 'application/json', 'X-Agent': opts.claudeAgent };
  const key = [opts.claudeAgent, opts.agAgent, opts.codexAgent].map((agent) => agent && keyFor(agent)).find(Boolean) ?? opts.apiKey;
  if (key) headers.Authorization = `Bearer ${key}`;
  const res = await boardFetch(`${opts.url}${apiPath}`, {
    method,
    headers,
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status} on ${method} ${apiPath}`);
  return data;
}

export async function ensureAgyKanbanMcp(opts, exec = execChild) {
  if (opts.skipMcpSetup) return { status: 'skipped' };
  const mcpUrl = `${opts.url}/mcp`;
  let existing = '';
  try {
    const listed = await exec(opts.agyBin, ['mcp', 'list']);
    existing = listed.stdout;
  } catch (err) {
    return { status: 'warning', message: `Could not inspect agy MCP config (${err.message}); continuing.` };
  }
  const other = otherBoard(existing, opts.url);
  if (other && !opts.reconfigureMcp) return { status: 'other_board', url: other };
  const hasKanban = /^\s*kanban\b|"kanban"\s*:|\bkanban\b.*\/mcp/im.test(existing);
  if (hasKanban && !opts.reconfigureMcp) {
    return { status: 'already_configured' };
  }
  const args = ['mcp', 'add', '--header', `X-Agent: ${opts.agAgent}`];
  const key = keyFor(opts.agAgent, opts.apiKey);
  if (key) args.push('--header', `Authorization: Bearer ${key}`);
  args.push('kanban', mcpUrl);
  await exec(opts.agyBin, args);
  return { status: 'configured', url: mcpUrl, agent: opts.agAgent };
}

export async function ensureCodexKanbanMcp(opts, exec = execChild) {
  if (opts.skipMcpSetup) return { status: 'skipped' };
  const mcpUrl = `${opts.url}/mcp`;
  let existing = '';
  try {
    existing = (await exec(opts.codexBin, ['mcp', 'list'])).stdout;
  } catch (err) {
    return { status: 'warning', message: `Could not inspect codex MCP config (${err.message}); continuing.` };
  }
  const other = otherBoard(existing, opts.url);
  if (other && !opts.reconfigureMcp) return { status: 'other_board', url: other };
  if (/^\s*kanban\b/im.test(existing) && !opts.reconfigureMcp) return { status: 'already_configured' };
  // Codex takes a bearer token from an environment variable; the supervisor sets KANBAN_API_KEY for it.
  const args = ['mcp', 'add', 'kanban', '--url', mcpUrl];
  if (keyFor(opts.codexAgent, opts.apiKey)) args.push('--bearer-token-env-var', 'KANBAN_API_KEY');
  await exec(opts.codexBin, args);
  return { status: 'configured', url: mcpUrl, agent: opts.codexAgent };
}

export function ensureKanbanMcp(kind, opts, exec = execChild) {
  if (!AGENT_KINDS[kind]) return opts.skipMcpSetup ? { status: 'skipped' } : ensureMcp(loadAgents({ file: opts.agentsFile })[kind], { board: opts.url, apiKey: opts.apiKey }, exec);
  return kind === 'codex' ? ensureCodexKanbanMcp(opts, exec) : ensureAgyKanbanMcp(opts, exec);
}

export async function launchGeminiLoop(opts, { exec = execChild, fetchApi = apiJson, startRunner = startJobRunner, env = process.env, platform = process.platform } = {}) {
  if (!opts.project) throw new Error('Project key is required (e.g. APP)');

  if (opts.peek && opts.terminal !== 'apple' && !opts.dryRun && (opts.terminal === 'tmux' || env.TMUX || platform !== 'darwin' || opts.windowId.startsWith('%'))) {
    const seen = await peekTmux({ project: opts.project, paneId: opts.windowId, lines: opts.peekLines }, exec);
    if (seen.found || opts.terminal === 'tmux' || platform !== 'darwin') return seen;
  }
  if (opts.peek) {
    const jxa = buildTerminalPeekScript({ project: opts.project, windowId: opts.windowId, lines: opts.peekLines });
    if (opts.dryRun) return { dryRun: true, peek: true, jxa };
    const res = await exec('osascript', ['-l', 'JavaScript'], { stdin: jxa });
    return JSON.parse(res.stdout.trim());
  }

  const terminalKind = opts.dryRun && opts.terminal === 'auto' ? (env.TMUX || platform !== 'darwin' ? 'tmux' : 'apple') : await pickTerminal(opts.terminal || 'auto', { env, platform, exec });
  const chain = agentChain(opts);
  const [first, ...fallbacks] = chain;
  const names = [opts.claudeAgent, ...chain.map((c) => c.agent)].map((n) => n.toLowerCase());
  if (new Set(names).size !== names.length) {
    throw new Error(`Agent names must differ so reviews stay independent: ${[opts.claudeAgent, ...chain.map((c) => c.agent)].join(', ')}`);
  }

  let loop = null;
  let projectInfo = null;
  let swap = null;

  try {
    projectInfo = await fetchApi(opts, 'GET', `/api/projects/${encodeURIComponent(opts.project)}`);
  } catch {
    projectInfo = null;
  }

  // Resolve working directory: explicit --cwd > this machine's folder for it (repos.json) > project's repo_path (if exists locally) > process.cwd().
  let cwd = opts.cwd || process.cwd();
  if (!opts.cwdExplicit) {
    const listed = (await loadRepos({ file: process.env.KANBAN_REPOS_FILE, log: console.error }))[opts.project];
    if (listed) cwd = listed;
    else if (projectInfo?.repo_path && fs.existsSync(projectInfo.repo_path)) cwd = projectInfo.repo_path;
  }
  cwd = path.resolve(cwd);

  // Who would stop at "Trust this folder?" there, with nobody to answer: known before anything changes on the board. The window passes over
  // the others until somebody has answered, but the first one has to be able to start.
  const questions = [];
  for (const c of opts.skipTrustCheck ? [] : chain) {
    const asked = c.unwatched ? null : await trustQuestion(c, cwd, { env });
    if (asked) questions.push({ agent: c.agent, ...asked });
  }
  const askedOf = (c) => questions.find((q) => q.agent === c.agent);
  if (askedOf(first) && !opts.dryRun) {
    const other = fallbacks.find((c) => !askedOf(c));
    const instead = other && `--cli ${other.kind} --fallback ${first.kind}${opts.start ? '' : ` --replace ${opts.replace || first.agent}`}`;
    throw new Error(
      `${first.label} would stop at a question before it starts: "${askedOf(first).question}". Nothing was started or changed. To put that right: ${askedOf(first).fix}, then launch again. ` +
        "Trusting a folder is saved, and lets that folder's settings run code, so it is up to you." +
        `${other ? ` ${other.label} can start now: ${instead}.` : ''} If it doesn't ask any more, leave this check out: --skip-trust-check`,
    );
  }

  // 1. Start or inspect loop on the board.
  if (opts.start) {
    const payload = {
      ...(opts.goal && { goal: opts.goal }),
      participants: [opts.claudeAgent, first.agent],
      ...(opts.maxIterations > 0 && { max_iterations: opts.maxIterations }),
      ...(opts.maxReviewRounds >= 0 && { max_review_rounds: opts.maxReviewRounds }),
      reset_iterations: true,
    };
    loop = await fetchApi(opts, 'POST', `/api/projects/${encodeURIComponent(opts.project)}/loop/start`, payload);
  } else {
    try {
      loop = await fetchApi(opts, 'GET', `/api/projects/${encodeURIComponent(opts.project)}/loop`);
    } catch {
      loop = null;
    }
  }

  // Taking over a seat by hand: the board swaps the participant and frees whatever the leaver held.
  if (opts.replace && !opts.dryRun) {
    swap = await fetchApi(opts, 'POST', `/api/projects/${encodeURIComponent(opts.project)}/loop/swap`, {
      from: opts.replace,
      to: first.agent,
      reason: `replaced by ${first.label} from the launcher`,
    });
    loop = swap.loop;
  }

  const effectiveGoal = opts.goal || loop?.goal || '';
  const title = loopWindowTitle(opts.project, first);
  const replaced = opts.replace ? { agent: opts.replace, reason: '' } : null;
  const prompt = buildKickoffPrompt(opts.project, first.agent, { boardUrl: opts.url, goal: effectiveGoal, replaced });
  const id = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const base = path.join(os.tmpdir(), `ai-kanban-loop-${opts.project.toLowerCase()}-${id}`);
  const scriptPath = `${base}.zsh`;
  const configPath = `${base}.json`;
  // What the supervisor in the window needs to run the chain and swap agents on the board.
  const runnerConfig = {
    project: opts.project,
    boardUrl: opts.url,
    apiKey: opts.apiKey,
    // The window doesn't get this shell's environment, so it is told which token belongs to which agent.
    keys: Object.fromEntries(chain.map((c) => [c.agent, env[tokenVar(c.agent)]]).filter(([, key]) => key)),
    claudeAgent: opts.claudeAgent,
    cwd,
    goal: effectiveGoal,
    replaced,
    chain,
    stallMinutes: opts.stallMinutes,
    quietSeconds: opts.quietSeconds,
    retryMinutes: opts.retryMinutes,
    trustCheck: !opts.skipTrustCheck,
  };
  const runnerScript = buildRunnerScript({
    scriptPath,
    configPath,
    project: opts.project,
    chain,
    claudeAgent: opts.claudeAgent,
    boardUrl: opts.url,
    cwd,
    goal: effectiveGoal,
    title,
  });
  const jxa = buildTerminalLaunchScript({ scriptPath, title, layout: opts.layout });

  if (opts.dryRun) {
    return {
      dryRun: true,
      project: opts.project,
      cwd,
      title,
      layout: opts.layout,
      loopStatus: loop?.status ?? null,
      ...(opts.replace && { wouldReplace: { from: opts.replace, to: first.agent } }),
      questions,
      scriptPath,
      prompt,
      terminal: terminalKind,
      ...(terminalKind === 'tmux' && { tmux: buildTmuxLaunch({ project: opts.project, scriptPath, cwd, layout: opts.layout, inTmux: Boolean(env.TMUX) }) }),
      runnerConfig: { ...runnerConfig, apiKey: runnerConfig.apiKey ? '<redacted>' : '', keys: Object.fromEntries(Object.keys(runnerConfig.keys).map((agent) => [agent, '<redacted>'])) },
      runnerScript,
      jxa,
    };
  }

  // 2. Ensure every agent CLI in the chain has the `kanban` MCP server configured, so a swap needs no setup.
  const mcp = await ensureKanbanMcp(first.kind, opts, exec);
  if (mcp.status === 'other_board') {
    throw new Error(`${first.label}'s kanban MCP server points at ${mcp.url}, but this loop is on ${opts.url}. Point it here with --reconfigure-mcp, or leave its config alone and use: npm run loop -- ${opts.project} --url ${opts.url} --agents ${first.kind}`);
  }
  const fallbackMcp = [];
  for (const entry of fallbacks) {
    const status = await ensureKanbanMcp(entry.kind, opts, exec).catch((err) => ({ status: 'warning', message: err.message }));
    fallbackMcp.push({ agent: entry.agent, label: entry.label, ...status, ...(askedOf(entry) && { asks: askedOf(entry) }) });
  }

  const runner = await ensureJobRunner(opts, projectInfo, { fetchApi, startRunner }).catch((err) => ({ status: 'warning', message: err.message }));

  // 3. Write the supervisor config and runner script, then open the terminal side-by-side.
  fs.writeFileSync(configPath, JSON.stringify(runnerConfig), { mode: 0o600 });
  fs.writeFileSync(scriptPath, runnerScript, { mode: 0o700 });
  let terminal = null;
  try {
    if (terminalKind === 'tmux') terminal = await openTmux({ project: opts.project, scriptPath, cwd, layout: opts.layout, title }, exec, env);
    else {
      const res = await exec('osascript', ['-l', 'JavaScript'], { stdin: jxa });
      terminal = JSON.parse(res.stdout.trim());
    }
  } catch (err) {
    for (const file of [scriptPath, configPath]) {
      try {
        fs.unlinkSync(file);
      } catch {}
    }
    throw new Error(`Failed to open ${terminalKind === 'tmux' ? 'a tmux pane' : 'Apple Terminal'}: ${err.message}`);
  }

  return {
    ok: true,
    project: opts.project,
    cwd,
    boardUrl: opts.url,
    label: first.label,
    agAgent: first.agent,
    claudeAgent: opts.claudeAgent,
    loopStatus: loop?.status ?? 'unknown',
    ...(swap && { swapped: swap.swapped, released: swap.released }),
    mcp,
    fallback: fallbackMcp,
    runner,
    terminal,
  };
}

function usage() {
  console.log(`AI Kanban Loop Terminal — opens a visible terminal side-by-side running a partner agent: Antigravity CLI (agy), or --cli.
The window is supervised: if the agent runs out of usage or goes silent, the next agent CLI (Codex by default) takes its place in the loop,
and hands it back when it runs out in turn, round and round until the loop is over.

Usage:
  node scripts/launch-gemini-loop.js <PROJECT> [options]

Options:
  --goal <text>              Start/restart the project loop with this goal before launching Gemini
  --start                    Start the project loop using its saved goal before launching Gemini
  --url <url>                Board URL (default: $KANBAN_URL or http://localhost:8080)
  --api-key <key>            Board API key (default: $KANBAN_API_KEY)
  --cwd <dir>                Repo directory for Gemini (default: project repo_path or current dir)
  --ag-agent <name>          Gemini/Antigravity agent name on the board (default: antigravity)
  --claude-agent <name>      Claude partner agent name on the board (default: claude)
  --mode <mode>              agy mode: auto | accept-edits | plan | default (default: auto)
  --skip-permissions         Pass --dangerously-skip-permissions to agy instead of --mode
  --model <model>            Optional --model passed to agy
  --effort <level>           Optional --effort passed to agy (low|medium|high|xhigh|max)
  --layout <mode>            side-by-side | window (default: side-by-side)
  --agy-bin <path>           Path to agy binary (default: $AGY_BIN or agy)
  --cli <agent>              Agent CLI that opens first (default: gemini). Any from scripts/agents.js or agents.json:
                             ${Object.keys(loadAgents({ env: {} })).join(', ')}
  --agents-file <path>       Agents file (default: $KANBAN_AGENTS, then agents.json in this repo)
  --terminal <where>         auto | apple | tmux (default: auto: a pane if you're in tmux, Apple Terminal on a Mac,
                             else a new tmux session)
  --no-runner                Don't start the runner for a project that needs one
  --fallback <list>          Agent CLIs that take turns with the first one: each takes over, in order, when the
                             one running hits its usage limit, and the last hands back to the first
                             (default: codex; "none" or --no-fallback turns it off)
  --codex-agent <name>       Codex agent name on the board (default: codex)
  --codex-bin <path>         Path to codex binary (default: $CODEX_BIN or codex)
  --replace <agent>          Take over this agent's seat in the loop before launching, e.g.
                             --cli codex --replace antigravity
  --stall-minutes <n>        Also swap an agent whose window shows no activity for n minutes while the loop runs,
                             and that hasn't called loop_next_turn in that time
                             (default: 15; 0 turns it off)
  --quiet-seconds <n>        How long a usage-limit message must sit on a still screen before the swap (default: 90)
  --retry-minutes <n>        How long an agent that ran out of usage rests before its turn comes back; if it is still
                             out then, it rests twice as long next time, up to 4 hours (default: 30)
  --skip-mcp-setup           Skip checking/adding the kanban MCP server in agy
  --skip-trust-check         Don't look first whether an agent would stop at "Trust this folder?" when it starts
  --reconfigure-mcp          Force-update the kanban MCP server URL/headers in agy
  --peek                     Read the last lines of the partner's live window or pane
  --lines <n>                Number of lines for --peek (default: 40)
  --window-id <id>           Target window ID (or tmux pane, like %3) for --peek
  --dry-run                  Print generated prompt, runner script, and AppleScript without launching
`);
}

async function main() {
  const opts = parseLaunchArgs();
  if (opts.help || !opts.project) {
    usage();
    process.exit(opts.help ? 0 : 1);
  }
  const result = await launchGeminiLoop(opts);
  if (opts.peek) {
    if (!result.found) {
      console.error(result.reason);
      process.exit(1);
    }
    console.log(`--- ${result.title || 'Loop agent terminal'} (window ${result.windowId}, tty ${result.tty}, busy: ${result.busy}) ---`);
    console.log(result.output);
    return;
  }
  if (opts.dryRun) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(
    `${result.label} terminal launched side-by-side for ${result.project} as "${result.agAgent}" (window ${result.terminal?.windowId}, tty ${result.terminal?.tty || 'n/a'}, mode: ${opts.skipPermissions ? 'skip-permissions' : opts.mode}, mcp: ${result.mcp?.status}).`,
  );
  if (result.terminal?.attach) console.log(`Watch it with: ${result.terminal.attach}`);
  if (result.runner?.status === 'started') console.log(`Runner started for ${result.project}: it checks and merges the work until the loop ends (log: ${result.runner.log}).`);
  if (result.runner?.status === 'warning') console.log(`Runner not started: ${result.runner.message}`);
  if (result.swapped) {
    console.log(`Took over from "${result.swapped.from}" in the loop (${result.released.length} claim(s) handed back to the board).`);
  }
  for (const f of result.fallback) {
    if (f.asks) console.log(`${f.label} can't take over yet: it would stop at a question before it starts, "${f.asks.question}". To put that right: ${f.asks.fix}. Until then its turn is passed over.`);
    console.log(
      `Rotation: ${f.label} takes over as "${f.agent}" when ${result.label} runs out of usage, and hands back when it runs out too (mcp: ${f.status}${f.message ? ` — ${f.message}` : ''}).`,
    );
  }
  if (result.loopStatus && result.loopStatus !== 'running') {
    console.log(`Note: project loop status is currently "${result.loopStatus}". Start it via loop_start MCP tool or --goal.`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
