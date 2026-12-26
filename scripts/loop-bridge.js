#!/usr/bin/env node
// Host CLI bridge that drives an AI Kanban autonomous project loop. It runs any mix of agent CLIs
// (scripts/agents.js; add your own in agents.json), a fresh process per turn, plus the runner when the
// project needs one:
//
//   npm run loop -- APP --agents claude,codex --goal "Build X with tests"
//   npm run loop -- APP --agents claude,opencode --enable --max-cost 20 --max-minutes 480
//   npm run loop -- APP --agents claude,codex --lead --budget-minutes 600 --per day
//
// Without --agents it drives Claude Code (CLI / --resume / tmux) and Antigravity (ConversationService / tmux):
//
//   npm run loop -- APP
//   npm run loop -- APP --url http://localhost:8080 --claude-agent claude --ag-agent antigravity
//   npm run loop -- APP --claude-mode tmux --claude-tmux main:0.0 --ag-mode conversation
//   npm run loop -- APP --dry-run
//
// Zero dependencies: Node >= 22 built-ins only.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { roundsOf } from '../src/rounds.js';
import { agentEnv, askSignIn, capsFor, ensureMcp, howItPays, keyFor, loadAgents, parseAgentList } from './agents.js';
import { boardFetch, rest, tooOldForLead } from './board-fetch.js';
import { broughtSeats, followTeam, hostFacts, inWords, isSeat, namedSeats, programId, seatsOf, specFor, teamAtStart } from './lead-team.js';
import { boardApi, createWorker, killRunning, newShared } from './loop-worker.js';
import { onStop, outliveReader } from './processes.js';
import { loadRepos } from './repos.js';
import { enabledMessage, hasRunnerHere, parseRunnerArgs, runRunner, runnerClient } from './runner.js';

// Ends the CLIs and the checks that are running. What was being worked on is handed back first. If that takes long, for one because the board
// is away, the next start does it (turn-note.js).
const HAND_BACK_MS = 8000;
export function stopNow(stop) {
  killRunning();
  stop.abort();
  setTimeout(() => process.exit(1), HAND_BACK_MS).unref();
}

// Where the person is who starts it: a lead's days are theirs, also when the board runs elsewhere.
export const hereZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

// The number of a limit. One that can't be read is refused: without it, everything would go on with no limit at all.
function limitOf(option, value) {
  const given = String(value ?? '').trim();
  const number = given === '' ? NaN : Number(given);
  if (Number.isFinite(number) && number >= 0) return number;
  throw new Error(`${option} needs a plain number, such as 5${given ? `, not "${given}"` : ''}.`);
}

export const unknownOption = (arg, command) => `Unknown option: ${arg}${/^--[\w-]+=/.test(arg) ? `. Write its value after a space: ${arg.replace('=', ' ')}` : ''} (${command} -- --help)`;

const FLAGS = { '--help': 'help', '--dry-run': 'dryRun', '--once': 'once', '--start': 'start', '--lead': 'lead', '--enable': 'enable', '--no-runner': 'noRunner', '--exit-on-limit': 'exitOnLimit' };
const TEXTS = {
  '--agents': 'agents', '--agents-file': 'agentsFile', '--goal': 'goal', '--url': 'url', '--api-key': 'apiKey', '--cwd': 'cwd',
  '--claude-agent': 'claudeAgent', '--claude-mode': 'claudeMode', '--claude-session': 'claudeSession', '--claude-tmux': 'claudeTmux', '--claude-cwd': 'claudeCwd', '--claude-bin': 'claudeBin',
  '--ag-agent': 'agAgent', '--ag-mode': 'agMode', '--ag-tmux': 'agTmux', '--ag-model': 'agModel', '--ag-address': 'agAddress', '--ag-csrf': 'agCsrf', '--ag-project-id': 'agProjectId',
};
const BUDGETS = {
  '--max-iterations': 'max_iterations', '--max-minutes': 'max_minutes', '--max-tokens': 'max_tokens', '--max-cost': 'max_cost_usd', '--task-max-tokens': 'task_max_tokens', '--task-max-cost': 'task_max_cost_usd',
  '--budget-minutes': 'budget_minutes', '--budget-tokens': 'budget_tokens', '--budget-cost': 'budget_cost_usd', '--looks': 'look_turns',
};
// [name, least, most, what 0 means]
const TIMES = { '--turn-timeout': ['turnTimeoutMinutes', 0.05, Infinity, 90], '--retry-minutes': ['retryMinutes', 1, Infinity, 30], '--wait': ['waitSeconds', 0, 60, 25], '--poll': ['pollSeconds', 1, Infinity, 5] };

// Those of "npm run lead", but for --key: npm has a setting of that name too, and doesn't pass it on.
const OF_LEAD = ['--status', '--stop', '--stop-board', '--keep-running', '--stay-awake', '--background', '--email', '--base', '--rounds', '--test', '--setup'];

// Without "--" before them, npm keeps the options for itself and passes on the rest: "npm run lead --stop ~/my-app" would start a lead, and
// a limit would be gone. What npm kept is in its environment. So is what stands in an .npmrc, and "email" is an old setting there.
export function assertNotKept(env, command, script, example) {
  const kept = [...[FLAGS, TEXTS, BUDGETS, TIMES].flatMap(Object.keys), '--per', '--checks', ...OF_LEAD].filter((o) => {
    const value = env[`npm_config_${o.replace(/^--(no-)?/, '').replaceAll('-', '_')}`];
    return value !== undefined && (o !== '--email' || ['true', 'off'].includes(value));
  });
  if (!kept.length) return;
  throw new Error(`Nothing was done, because npm kept ${kept.join(', ')} for itself. Put "--" before the options: ${command} -- ${example}\nIf it is there, your .npmrc has a setting of that name. Then write "node ${script}" instead of "${command} --".`);
}

export function parseBridgeArgs(argv = process.argv.slice(2), env = process.env) {
  assertNotKept(env, 'npm run loop', 'scripts/loop-bridge.js', 'APP --agents claude,codex');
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
    // --agents mode
    agents: '',
    agentsFile: '',
    goal: '',
    start: false,
    lead: false,
    enable: false,
    cwd: '',
    noRunner: false,
    exitOnLimit: false,
    turnTimeoutMinutes: 90,
    retryMinutes: 30,
    budgets: {},
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] === '-h' ? '--help' : argv[i];
    const text = () => {
      const given = argv[++i];
      if (given === undefined || given.startsWith('--')) throw new Error(`${arg} needs a value (npm run loop -- --help)`);
      return given;
    };
    if (FLAGS[arg]) opts[FLAGS[arg]] = true;
    else if (TEXTS[arg]) opts[TEXTS[arg]] = text();
    else if (BUDGETS[arg]) opts.budgets[BUDGETS[arg]] = limitOf(arg, argv[++i]);
    else if (arg === '--per') opts.budgets.budget_period = text();
    else if (arg === '--checks') {
      const value = text();
      if (value === 'auto') opts.checks = null;
      else {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 1 || n > 8) throw new Error(`--checks needs a whole number from 1 to 8, or auto, not "${value}".`);
        opts.checks = n;
      }
    }
    else if (TIMES[arg]) {
      const [name, least, most, usual] = TIMES[arg];
      opts[name] = Math.min(most, Math.max(least, limitOf(arg, argv[++i]) || usual));
    } else if (arg.startsWith('-')) throw new Error(unknownOption(arg, 'npm run loop'));
    else if (opts.project) throw new Error(`One project at a time: ${opts.project} or ${arg}? (npm run loop -- --help)`);
    else opts.project = arg.toUpperCase();
  }
  if (argv.includes('--goal')) opts.start = true;
  if (opts.cwd) opts.cwd = path.resolve(opts.cwd);
  opts.url = opts.url.replace(/\/+$/, '');
  return opts;
}

// The prompt has only part of the briefing, and get_task, the obvious call, leaves out the project's rules and decisions. The agent holds the
// task or the review already, so claiming it once more only returns the briefing.
const briefingLine = (key, tool, route) =>
  `Get your briefing before anything else: call ${tool} (task: "${key}"), or POST /api/tasks/${key}/${route} over HTTP. You hold it already, so this only returns the briefing. ` +
  "It has what get_task and this prompt leave out: the project's rules (agent_brief), the decisions and lessons that hold for this task, and who the product is for.";

export function buildTurnPrompt(project, agentName, turn, boardUrl) {
  const header = `AI Kanban autonomous loop turn #${turn.iteration ?? '?'} for project ${project} as agent "${agentName}" (board: ${boardUrl}).`;
  if (turn.action === 'implement') {
    const t = turn.task;
    const from = turn.rework_from;
    const takeover = from
      ? [
          `Previous author: ${from.author}${from.branch ? ` (branch: ${from.branch})` : ''}`,
          from.review ? `What sent it back last: ${from.review.heading} (review round ${from.review.round}${from.review.by === 'runner' ? '' : `, by ${from.review.by}`}):\n${from.review.feedback}` : '',
          from.handoff?.summary ? `Previous handoff (${from.handoff.submitted_by ?? from.author}):\n${from.handoff.summary}` : '',
        ]
          .filter(Boolean)
          .join('\n\n')
      : '';
    return [
      header,
      `ACTION: ${turn.is_rework ? 'REWORK' : 'IMPLEMENT'} ${t.key} — ${t.title}`,
      t.repo ? `Repo: ${t.repo.path} (base: ${t.repo.base_branch})` : '',
      takeover,
      t.checkpoint ? `Checkpoint:\n${t.checkpoint.body}` : '',
      briefingLine(t.key, 'claim_task', 'claim'),
      `Instructions: ${turn.instructions}`,
      `Always pass agent: "${agentName}" on kanban MCP calls (or header X-Agent: ${agentName} on HTTP).`,
      'Complete this single turn thoroughly, commit your work, tick criteria with evidence, call submit_for_review (with what you did not test in untested), and exit.',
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
      briefingLine(t.key, 'claim_review', 'claim-review'),
      `Instructions: ${turn.instructions}`,
      `Always pass agent: "${agentName}" on kanban MCP calls (or header X-Agent: ${agentName} on HTTP).`,
      `After verifying code, criteria, and checks, post your verdict with review_task for ${t.key} and exit.`,
    ]
      .filter(Boolean)
      .join('\n\n');
  }
  if (turn.action === 'plan' && turn.why === 'bet') {
    const { action, why, iteration, instructions, repo_path: repo, ...material } = turn;
    return [
      header,
      `ACTION: PLAN THE TASKS OF ${turn.bet.ref} — ${turn.bet.title}`,
      repo ? `Repo: ${repo}` : '',
      `What you have:\n${JSON.stringify(material, null, 2)}`,
      `Instructions: ${instructions}`,
      `Always pass agent: "${agentName}" on kanban MCP calls (or header X-Agent: ${agentName} on HTTP).`,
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
      ...(turn.failing_tasks ?? []).map((f) => `FAILING ${f.key} — ${f.title} (${f.reason})\n${f.feedback.map((c) => `${c.by}: ${c.body}`).join('\n')}`),
      turn.stuck?.length ? `STUCK:\n${turn.stuck.map((x) => `- ${x.key ?? ''} ${x.why}`).join('\n')}` : '',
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
  if (turn.lead_turn) {
    const { action, iteration, instructions, lead_turn: lead, repo_path: repo, guidance, question, ...material } = turn;
    return [
      header,
      `ACTION: ${action.toUpperCase().replaceAll('_', ' ')} (lead turn ${lead.id})`,
      repo ? `Repo: ${repo}` : '',
      `What you have:\n${JSON.stringify(material, null, 2)}`,
      `Instructions: ${instructions}`,
      `Always pass agent: "${agentName}" on kanban MCP calls (or header X-Agent: ${agentName} on HTTP).`,
    ]
      .filter(Boolean)
      .join('\n\n');
  }
  return `${header}\nACTION: ${turn.action}\n${turn.instructions || ''}`;
}

export function execChild(cmd, args, { cwd, env, timeout } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env: agentEnv(env), stdio: ['ignore', 'pipe', 'pipe'] });
    // Not spawn's own timeout: its timer goes on when the program isn't there.
    const timer = timeout && setTimeout(() => child.kill('SIGKILL'), timeout);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (err) => (clearTimeout(timer), reject(err)));
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ code, stdout, stderr });
      else reject(Object.assign(new Error(`${cmd} exited with code ${code}: ${stderr.trim() || stdout.trim()}`), { stdout, stderr }));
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
  const key = keyFor(agentName, opts.apiKey);
  if (key) headers.Authorization = `Bearer ${key}`;
  const res = await boardFetch(`${opts.url}/api/projects/${encodeURIComponent(opts.project)}/loop/next`, {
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

// How long the answer to how an agent pays is good for. Somebody can sign it in another way while the lead runs.
const PAYS_MS = 10 * 60_000;
const hasCap = (spec, config) => capsFor(spec).some((c) => CAPS[c].some((f) => config[f] > 0));
const CAPS = { minutes: ['budget_minutes', 'max_minutes'], tokens: ['budget_tokens', 'max_tokens'], cost_usd: ['budget_cost_usd', 'max_cost_usd'] };

// Whether the lead still keeps to a limit that a person gave. given: theirs, with the days and the run that they meant. config and run: what
// the board keeps to now, which an agent can change too.
export function keptTo(spec, given, config, run) {
  if (!given) return false;
  const sameDays = config.time_zone === given.time_zone && (config.budget_period === given.budget_period || config.budget_period === 'week');
  return capsFor(spec).some((c) => CAPS[c].some((f) => config[f] > 0 && config[f] <= given[f] && (f.startsWith('budget_') ? sameDays : run === given.run)));
}

// A lead never finishes, so with an agent that costs money each time, only a cap would stop the bill. Subscriptions have their own.
export async function uncapped(specs, config, exec = execChild) {
  const open = [];
  for (const spec of specs) {
    const caps = capsFor(spec);
    if (hasCap(spec, config)) continue;
    const pays = await howItPays(spec, (bin, args) => exec(bin, args, { env: spec.env, timeout: 30_000 }));
    if (pays !== 'plan') open.push({ spec, caps, pays });
  }
  return open;
}

export async function assertCapped(specs, config, exec = execChild) {
  const open = await uncapped(specs, config, exec);
  if (!open.length) return;
  const { spec, caps } = open[0];
  const flag = caps.includes('cost_usd') ? '--budget-cost 5 --per day' : caps.includes('tokens') ? '--budget-tokens 2000000 --per day' : '--budget-minutes 240 --per day';
  throw new Error(
    `${open.map((o) => (o.pays === 'use' ? `${o.spec.agent} pays for each use (an API key or a cloud account)` : `nobody can tell how ${o.spec.agent} pays`)).join(', and ')}. A lead never finishes, so it needs a cap before it starts: for example ${flag}. ` +
      `${caps.includes('cost_usd') ? '' : `${spec.agent} doesn't report dollars, so a cap in dollars would never be reached. `}${open.some((o) => o.pays === 'unknown') ? 'If it is a subscription or a model of your own, say so in agents.json instead: "pays": "plan".' : ''}`.trim(),
  );
}

// The agents that a lead adds for the final review of its rounds: one that never builds, per CLI, so that another one takes over while one
// is out of usage. Each has the model of that CLI's first seat.
export function finalReviewers(specs) {
  if (specs.some((s) => s.roles?.join() === 'final')) return [];
  const taken = new Set(specs.map((s) => s.agent.toLowerCase()));
  const seats = specs.filter((s, i) => s.limits && specs.findIndex((o) => o.bin === s.bin) === i);
  const out = [];
  for (let n = 1; out.length < seats.length; n++) {
    const agent = n === 1 ? 'final-review' : `final-review-${n}`;
    if (!taken.has(agent)) out.push({ ...seats[out.length], agent, roles: ['final'] });
  }
  return out;
}

// A team as the board has it, with the final reviewers that it lacks, or without them where no rounds go anywhere.
function withFinal(team, agents, rounds) {
  if (!rounds) return namedSeats(team);
  const specs = team.map((seat) => (Object.hasOwn(agents, seat.cli ?? '') ? { ...agents[seat.cli], ...seat } : seat));
  return [...team, ...seatsOf(finalReviewers(specs), agents)];
}

export const participantsOf = (specs) => specs.map((s) => ({ agent: s.agent, ...(s.roles && { roles: s.roles }), ...(s.provider && { provider: s.provider }) }));

// Runs the agents named in --agents until the loop ends, with a runner alongside when the project needs one
// and none is up. Returns how each worker ended. signal: stop now, and hand back what is under way.
export async function runAgents(opts, { log = (tag, msg) => console.log(`[${new Date().toISOString().slice(11, 19)}] [${tag}] ${msg}`), state = {}, signal, agents = loadAgents({ file: opts.agentsFile }), exec = execChild, retryMs = 60_000, deps = {} } = {}) {
  let specs = parseAgentList(opts.agents, agents);
  if (!specs.length) throw new Error('--agents needs at least one agent, e.g. --agents claude,codex');
  // On a team board the bridge has no name of its own: it speaks as the first of its agents.
  // Kept from here on: the team on the board can leave none of the agents that were named.
  const apiKey = keyFor(specs[0].agent, opts.apiKey);
  const board = boardApi({ ...opts, apiKey }, 'loop-bridge');
  const at = `/api/projects/${encodeURIComponent(opts.project)}`;
  const old = opts.lead && (await tooOldForLead(board, opts.url));
  if (old) throw new Error(old);
  const env = parseRunnerArgs([]);
  // Where the code is on this machine, when the board doesn't have it (repos.json).
  const repos = opts.repos ?? (await loadRepos({ file: env.reposFile, log: (line) => log('bridge', line) }));
  const mine = Object.hasOwn(repos, opts.project) ? { [opts.project]: repos[opts.project] } : {};
  const runnerOpts = { ...env, repos: mine, url: opts.url, apiKey: opts.apiKey || env.apiKey, projects: [opts.project], name: `runner-${opts.project.toLowerCase()}`, ...(opts.checks && { concurrency: opts.checks }), ...opts.runner };
  if (opts.enable) {
    // Agents that run unattended need something that fails bad work. A lead makes its first check itself, before anything else.
    const [before, loop] = await Promise.all([board('GET', at), board('GET', `${at}/loop`)]);
    const lead = opts.lead || (!opts.start && loop.config?.mode === 'lead' && ['running', 'paused'].includes(loop.status));
    if (!lead && !before.checks.some((c) => c.required || c.required_when_paths?.length)) {
      throw new Error(
        `${opts.project} has no required check, so work that another agent accepts would be merged with nothing run on it. ` +
          `Add one that runs your tests (${opts.url}, Project settings, Checks, marked required), then run this again. Nothing was changed.`,
      );
    }
    log('bridge', enabledMessage(await runnerClient(runnerOpts).enable(opts.project, { hands_off: true })));
  }
  const project = await board('GET', at);
  if (project.repo_source === 'runner' && !mine[opts.project]) {
    throw new Error(`${opts.project}'s code isn't on the board: say where it is on this machine, in repos.json (see repos.example.json).`);
  }
  opts = { ...opts, repo: mine[opts.project] ?? null, hosts: runnerOpts.hosts };
  const now = await board('GET', `${at}/loop`);
  const leads = now.config?.mode === 'lead' && ['running', 'paused'].includes(now.status);
  // The team of a lead is on the board, and this program follows it there while it runs (lead-team.js). A board from before that answers 404.
  const asked = seatsOf(specs, agents);
  const program = { program: programId(runnerOpts), clis: Object.keys(agents) };
  const joined = opts.lead && !opts.once && !opts.dryRun ? await board('POST', `${at}/loop/team`, program).catch((err) => (err.status === 404 ? null : Promise.reject(err))) : null;
  const follows = joined?.follows === true;
  if (joined && !follows) log('bridge', `another program runs the agents of this lead already, so this one only runs ${specs.map((s) => s.agent).join(', ')}`);
  const isLead = opts.lead || (leads && !opts.start);
  const rounds = isLead && Boolean(roundsOf(project));
  // The team on the board, with those for the final review of its rounds. They are started like any other seat of it.
  const team = follows && withFinal(teamAtStart(now, asked), agents, rounds);
  if (follows) {
    specs = specs.filter((s, i) => team.some((p) => isSeat(p, asked[i])));
    if (inWords(namedSeats(team)) !== inWords(asked)) log('bridge', `the team was changed on the board, and stays as it is there: ${inWords(namedSeats(team))}`);
  }
  const withMcp = async (spec) => {
    if (opts.dryRun) return spec;
    const mcp = await ensureMcp(spec, { board: opts.url, apiKey: opts.apiKey }, exec).catch((err) => ({ status: 'warning', message: err.message }));
    if (mcp.status === 'other_board') {
      // Its own config belongs to another board. Leave that alone, and do the board's side for it.
      log(spec.agent, `its kanban MCP server points at ${mcp.url}, so the bridge talks to ${opts.url} for it`);
      return { ...spec, protocol: 'text' };
    }
    if (mcp.status !== 'not_needed') log(spec.agent, `kanban MCP server: ${mcp.status.replace('_', ' ')}${mcp.message ? ` (${mcp.message})` : ''}`);
    return spec;
  };
  for (const [i, spec] of specs.entries()) specs[i] = await withMcp(spec);
  const buildsInText = (s) => s.protocol === 'text' && (s.roles ?? ['implement']).includes('implement');
  const textOnly = specs.filter(buildsInText);
  if (textOnly.length && !project.merge_queue && !project.pull_requests) {
    throw new Error(`${textOnly.map((s) => s.label).join(', ')} can only implement tasks in a folder of its own, which needs the merge queue on ${opts.project}. Add --enable to switch it on.`);
  }
  if (rounds && !joined) specs.push(...finalReviewers(specs));
  // One that is signed out can't spend anything, and doesn't say how it pays. It is asked again once it is back.
  const signedIn = isLead ? await Promise.all(specs.map(async (s) => (await askSignIn(s, exec)) === 'ready')) : [];
  // A lead works for weeks next to somebody who works in the same repo, so its agents stay out of that folder also when they plan.
  opts.aside ??= isLead;
  // And nobody watches it, so an agent that can't work for now stays and tries again, instead of leaving for good.
  opts.keep ??= opts.aside && !opts.once;
  // An agent can set a limit too, so what counts here is what a person gave: on the board, or with the flags of this program. A lead that runs
  // already isn't refused as a whole, as nobody may be there to read why: its agents start, and one without a limit sits out (noCap below).
  const goesOn = leads && now.status === 'running' && opts.keep && !opts.once;
  if (isLead && !goesOn) await assertCapped(leads ? specs.filter((s, i) => signedIn[i]) : specs, { ...now.person_limits, ...opts.budgets }, exec);
  // Another program that runs the lead has brought those for the final review.
  const participants = team || [...participantsOf(specs), ...(joined ? broughtSeats(now.participants ?? []) : [])];
  const startedWith = follows && { started_with: inWords(asked) };
  if (opts.lead && leads && now.status === 'running') {
    // It goes on where it was: starting it again would end its rest and begin a new round.
    const seats = (list) => list.map((p) => p.agent.toLowerCase()).sort().join();
    const others = follows ? inWords(now.participants) !== inWords(team) || now.team?.started_with !== startedWith.started_with : seats(now.participants) !== seats(participants);
    const patch = { ...opts.budgets, ...(opts.goal && { goal: opts.goal }), ...(others && { participants, ...startedWith }) };
    if (Object.keys(patch).length) await board('PATCH', `${at}/loop`, patch);
    if (!opts.begun) log('bridge', `the lead of ${opts.project} is running, and goes on`);
  } else if (opts.lead) {
    await board('POST', `${at}/loop/start`, { mode: 'lead', ...(opts.goal && { goal: opts.goal }), participants, ...startedWith, config: { ...(!now.config?.time_zone && { time_zone: hereZone() }), ...opts.budgets } });
    log('bridge', `the lead of ${opts.project} started: it works from the brief, and goes on until somebody stops it`);
  } else if (opts.start) {
    const loop = await board('POST', `${at}/loop/start`, {
      ...(opts.goal && { goal: opts.goal }),
      participants,
      config: opts.budgets,
      reset_iterations: true,
    });
    log('bridge', `loop started: ${loop.goal ?? '(no goal)'}`);
  } else if (Object.keys(opts.budgets).length) await board('PATCH', `${at}/loop`, opts.budgets);
  // Whoever runs this gave the limits of the flags, so the board keeps them as a person's: for the next start, which may name none, and against
  // an agent that raises them. A board that takes a key or a sign-in for that refuses, and then only this program knows them.
  const limits = Object.fromEntries(Object.entries(opts.budgets).filter(([f]) => Object.values(CAPS).flat().includes(f)));
  const named = Object.keys(limits).length > 0;
  if (named && !opts.dryRun) {
    const asPerson = boardApi({ ...opts, apiKey }, 'loop-bridge', fetch, { 'X-Role': 'director' });
    await asPerson('PATCH', `${at}/loop`, limits).catch((err) => log('bridge', `the board didn't keep the limits as yours (${err.message}), so only this program knows them`));
  }
  const after = await board('GET', `${at}/loop`);
  // With the days and the run that they are for. They count until a person says something else on the board.
  const flags = named && { ...limits, budget_period: after.config.budget_period, time_zone: after.config.time_zone, run: after.started_at };
  const boardSaid = JSON.stringify(after.person_limits);

  const stop = new AbortController();
  if (signal?.aborted) stop.abort();
  signal?.addEventListener('abort', () => stop.abort(), { once: true });
  // Runs one where none does, and looks again while agents work: one that was killed a moment ago still seems to be there for a while,
  // and one that somebody runs apart can end at any time. Without it, nothing would be checked or merged any more.
  const lacksRunner = async (p) =>
    Boolean(p.verification || p.merge_queue || p.pull_requests || p.repo_source === 'runner') && !(await hasRunnerHere(await board('GET', `${at}/runner`), runnerOpts));
  const keepRunner = async (lacking) => {
    while (!stop.signal.aborted) {
      let wait = opts.runnerLookMs ?? 30_000;
      if (lacking) {
        log('runner', `none is running${runnerOpts.token ? ' on this machine' : ''}, so the bridge runs one`);
        await runRunner({ ...runnerOpts, signal: stop.signal }, { log: (line) => log('runner', line) }).catch((err) => {
          log('runner', `stopped: ${err.message}`);
          wait *= 10; // What was refused is refused again.
        });
      }
      await rest(wait, stop.signal);
      lacking = !stop.signal.aborted && (await board('GET', at).then(lacksRunner).catch(() => false));
    }
  };
  const runner = opts.noRunner || opts.dryRun ? null : keepRunner(await lacksRunner(project));
  // Whether an agent that pays for each use has nothing that stops the bill (any more): somebody can take a limit away while it runs.
  const plans = new Map(); // agent → when it was last seen to have a plan
  const clock = deps.now ?? Date.now;
  // turnInHand: the next thing that happens is that its CLI runs, so no word from the board is no limit.
  const noCap = async (s, turnInHand = false) => {
    if (!opts.keep || clock() - (plans.get(s.agent) ?? -Infinity) < PAYS_MS) return false;
    const { config, status, started_at: run, person_limits: said } = await board('GET', `${at}/loop`).catch(() => ({}));
    // With the board away, no turn comes from it before it is back, and then this is asked again.
    if (config ? (status !== 'running' && !turnInHand) || (config.mode !== 'lead' && !isLead) : !(turnInHand && isLead)) return false;
    const theirs = flags && JSON.stringify(said) === boardSaid ? flags : said;
    // A loop with a goal has no budget per day, so there a lead's agent has nothing to keep to.
    if (config?.mode === 'lead' && keptTo(s, theirs, config, run)) return false;
    const open = (await uncapped([s], {}, exec)).length > 0;
    if (open) plans.delete(s.agent);
    else plans.set(s.agent, clock());
    return open;
  };
  const signIn = async (s) => {
    const is = await askSignIn(s, exec);
    plans.delete(s.agent); // It may have been signed in with a key this time.
    return is === 'ready' && (await noCap(s)) ? 'uncapped' : is;
  };
  // What the agents of this program share, since they work next to each other on one machine.
  const shared = newShared();
  const hire = (spec) =>
    createWorker(opts, spec, { signIn, noCap, signal, shared, ...deps, log: (msg) => log(spec.agent, msg), buildMcpPrompt: (turn, dir) => `${buildTurnPrompt(opts.project, spec.agent, opts.aside && !turn.task ? { ...turn, repo_path: dir } : turn, opts.url)}${turn.copy ? `\n\nYou are in a clean copy of the submitted commit (${dir}). Review it here: the task's workspace folder has other work in it. The copy is thrown away afterwards.${turn.task.workspace.setup ? ` Set it up first: ${turn.task.workspace.setup}` : ''}` : turn.task?.workspace ? `\n\nYou are already in the task's workspace (${dir}).` : opts.aside ? `\n\nYou are in a clean copy of the base branch (${dir}). It is thrown away afterwards, so change nothing. Stay out of the repo's own folder: somebody may have work in it that isn't committed.` : ''}${turn.task ? `\n\nThis turn is ended after ${opts.turnTimeoutMinutes} minutes, so commit as you go, and hand over what you have before then.` : ''}\n\nDo only this turn: don't call loop_next_turn. You're started again for the next one.` });
  const work = async (spec, its) => {
    const w = hire(spec);
    let out;
    // One that fails for a reason nobody foresaw must not take the others with it: whoever starts the lead again would have them twice.
    while (!out) {
      out = await w.work(its).catch((err) => {
        log(w.name, `stopped: ${err.message}`);
        return opts.keep && !its.stopping ? null : { ended: 'broken', reason: err.message };
      });
      if (!out) await rest(retryMs, stop.signal);
    }
    if (['missing', 'refused', 'broken'].includes(out.ended)) log(w.name, `left the loop: ${out.reason}`);
    return { agent: w.name, ...out };
  };
  // Somebody may have added a CLI to agents.json since this began.
  const find = (cli) => {
    if (Object.hasOwn(agents, cli)) return agents;
    try {
      return { ...loadAgents({ file: opts.agentsFile }), ...agents };
    } catch {
      return agents;
    }
  };
  const open = async (entry) => {
    const got = await specFor(entry, { find, given: asked, exec });
    if (!got.spec) return got;
    const spec = await withMcp(got.spec);
    if (!buildsInText({ ...spec, roles: entry.roles }) || (await board('GET', at)).merge_queue || project.pull_requests) return { spec };
    return { why: 'refused', reason: `${spec.label} can only build in a folder of its own, which needs the merge queue on ${opts.project}`, fix: `switch the merge queue on in the project's settings` };
  };
  const ended = follows
    ? await followTeam({ specs, seats: team, team: await board('POST', `${at}/loop/team`, { ...program, running: specs.map((s) => ({ agent: s.agent, cli: s.kind, ...(s.provider && { provider: s.provider }) })) }), open, work, sync: (said) => board('POST', `${at}/loop/team`, { ...program, ...said }), state, signal, log, host: hostFacts({ agents: () => ({ ...agents }), exec }), ...opts.team })
    : await Promise.all(specs.map((spec) => work(spec, state)));
  stop.abort();
  await runner;
  if (ended.some((e) => e.ended === 'completed')) log('bridge', `report: ${opts.url}${at}/loop/runs/latest/report.html`);
  return ended;
}

function usage() {
  console.log(`AI Kanban Loop Bridge — drives agent CLIs against a project loop, with nobody watching.

Usage:
  npm run loop -- <PROJECT> --agents <list> [options]

Options:
  --agents <list>            Agent CLIs to run, e.g. claude,codex,opencode. name=cli gives one its own board name, so
                             ann=claude,bob=claude is two, and ann=claude:opus,bob=claude:sonnet two models.
                             Built in: ${Object.keys(loadAgents({ env: {} })).join(', ')};
                             add others, or a local model, in agents.json (see agents.example.json)
  --agents-file <path>       Agents file (default: $KANBAN_AGENTS, then agents.json in this repo)
  --goal <text>              Start the loop with this goal and these agents (--start reuses the saved goal)
  --lead                     Start the project lead with these agents: it decides itself what to build, and never finishes.
                             If it runs already, it goes on where it was. Its team can be changed on the board meanwhile
  --budget-minutes, --budget-tokens, --budget-cost <n>, --per day|week
                             What the lead may use per day (or week) before it rests until the next one. Off by default. An
                             agent that pays for each use needs one
  --looks <n>                How often the lead looks for evidence before it chooses (default: 3)
  --enable                   Switch hands-off, the merge queue and verification on for the project first
  --max-minutes, --max-tokens, --max-cost, --max-iterations, --task-max-tokens, --task-max-cost <n>
                             Budgets: the loop pauses at its own, and a task over its own is replanned
  --turn-timeout <min>       Minutes one turn may take (default: 90)
  --retry-minutes <n>        How long an agent out of usage rests before it tries again (default: 30, then doubling)
  --no-runner                Don't run checks and merges here, even if no runner is up
  --checks <n|auto>          Checks at once (default: auto, adjusts to queue, load and check speed)
  --cwd <dir>                Where agents work outside a task's own folder (default: the project's repo, from its settings or repos.json)

Without --agents: Claude Code and Antigravity, as before.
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
  outliveReader();
  const opts = parseBridgeArgs();
  if (opts.help || !opts.project) {
    usage();
    process.exit(opts.help ? 0 : 1);
  }
  const state = { stopping: false };
  const stop = new AbortController();
  // SIGHUP: its window was closed.
  onStop(['SIGINT', 'SIGTERM', 'SIGHUP'], (signal, again) => {
    state.stopping = true;
    if (again || signal !== 'SIGINT') return stopNow(stop);
    console.log('\nStopping loop bridge after active turns finish… (Ctrl-C again to stop now)');
  });
  if (opts.agents) {
    const ended = await runAgents(opts, { state, signal: stop.signal });
    const limit = ended.find((e) => e.ended === 'limit');
    if (limit) console.log(limit.reason);
    process.exit(limit ? 3 : ended.every((e) => ['missing', 'refused', 'broken'].includes(e.ended)) ? 1 : 0);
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

  console.log(`Loop bridge connected to ${opts.url} for project ${opts.project} (workers: ${drivers.map((d) => d.name).join(', ')})`);
  await Promise.all(drivers.map((d) => runAgentWorker(opts, d, state, makeLog(d.name))));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
