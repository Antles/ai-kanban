#!/usr/bin/env node
// Runs inside the loop's side terminal window (scripts/launch-gemini-loop.js opens it). It starts the
// partner agent's CLI on the window's own TTY, watches what the window shows, and when that agent has
// run out of usage, crashed or gone silent while the loop is still running, swaps the next agent in the
// rotation into its seat: the board hands the leaver's claims back (POST /loop/swap) and the next CLI
// starts here with a prompt that says what it is taking over. The rotation goes round (Gemini, Codex,
// Gemini, ...) until the loop is over, waiting for usage to come back when every agent is out.
//
// Usage: node scripts/loop-agent-runner.js <config.json>   (the launcher writes the config)
//
// Zero dependencies: Node >= 22 built-ins only.
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { USAGE_LIMIT_PATTERNS, agentEnv, findUsageLimit } from './agents.js';
import { boardFetch } from './board-fetch.js';
import { withoutKeys } from '../src/keys.js';
import { buildKickoffPrompt, entryArgs, loopWindowTitle } from './launch-gemini-loop.js';

export { USAGE_LIMIT_PATTERNS, findUsageLimit };

// What the supervisor prints before it starts an agent. Only what the window shows below the latest
// marker belongs to that agent: the header and the last agent's dying words above it are not its own.
export const sessionMarker = (entry) => `── ${entry.label} (${entry.agent}) session ──`;
export function sessionView(screen, marker) {
  const at = screen.lastIndexOf(marker);
  return at < 0 ? screen : screen.slice(at + marker.length);
}

// Judges successive snapshots of the window. An agent at work keeps redrawing; one that is out of
// usage sits on its error. So a usage-limit message on a screen that has been still for quietMs is a
// limit, and a screen still for stallMs is a stall whatever it says. The words alone never count: an
// agent may be writing a rate limiter. Returns null while the agent looks alive.
export function createScreenWatch({ quietMs = 90_000, stallMs = 900_000, patterns = USAGE_LIMIT_PATTERNS } = {}) {
  let last = null;
  let changedAt = 0;
  return (screen, at) => {
    if (screen !== last) {
      last = screen;
      changedAt = at;
    }
    const quiet = at - changedAt;
    const evidence = quiet >= quietMs ? findUsageLimit(screen, patterns) : null;
    if (evidence) return { type: 'limit', evidence };
    if (stallMs > 0 && quiet >= stallMs) return { type: 'stalled', minutes: Math.round(quiet / 60_000) };
    return null;
  };
}

// JXA: finds this TTY's Terminal tab, retitles it when asked, and returns the text it shows.
export function buildScreenReadScript({ tty, title = '' }) {
  return `
const term = Application('Terminal');
const tty = ${JSON.stringify(tty)};
const title = ${JSON.stringify(title)};
let out = { found: false };
const wins = term.windows();
for (let i = 0; i < wins.length && !out.found; i++) {
  const tabs = wins[i].tabs();
  for (let j = 0; j < tabs.length; j++) {
    let tabTty = '';
    try { tabTty = String(tabs[j].tty() || ''); } catch (e) {}
    if (tabTty !== tty) continue;
    if (title) { try { tabs[j].customTitle = title; } catch (e) {} }
    out = { found: true, screen: String(tabs[j].contents() || '') };
    break;
  }
}
JSON.stringify(out);
`.trim();
}

function osascript(script) {
  return new Promise((resolve, reject) => {
    execFile('osascript', ['-l', 'JavaScript', '-e', script], { env: withoutKeys(), timeout: 15_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout.trim());
    });
  });
}

// The same for a tmux pane: what it shows, and its title.
export function tmuxScreen(pane, run = execFile) {
  const tmux = (...args) =>
    new Promise((resolve) => {
      run('tmux', args, { env: withoutKeys(), timeout: 15_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => resolve(err ? null : stdout));
    });
  return {
    read: () => tmux('capture-pane', '-p', '-t', pane),
    setTitle: (title) => tmux('select-pane', '-t', pane, '-T', title).then(() => {}),
  };
}

// Reads this process's own Terminal tab. Resolves null when the window can't be read (not a TTY, not
// Apple Terminal, Automation not allowed): the supervisor then only reacts to the CLI exiting.
export function terminalScreen() {
  if (process.env.TMUX_PANE) return tmuxScreen(process.env.TMUX_PANE);
  let tty = '';
  try {
    tty = execFileSync('tty', { env: withoutKeys(), stdio: ['inherit', 'pipe', 'ignore'], encoding: 'utf8' }).trim();
  } catch {}
  if (!tty.startsWith('/dev/')) return { read: async () => null, setTitle: async () => {} };
  const run = async (title) => {
    try {
      const out = JSON.parse(await osascript(buildScreenReadScript({ tty, title })));
      return out.found ? out.screen : null;
    } catch {
      return null;
    }
  };
  return { read: () => run(''), setTitle: (title) => run(title).then(() => {}) };
}

export function boardClient(cfg, fetchFn = fetch) {
  const base = `${cfg.boardUrl}/api/projects/${encodeURIComponent(cfg.project)}/loop`;
  const headers = { 'Content-Type': 'application/json', 'X-Agent': 'loop-supervisor' };
  // On a team board it has no name of its own: it speaks with the token of an agent in this window.
  const key = Object.values(cfg.keys ?? {})[0] ?? cfg.apiKey;
  if (key) headers.Authorization = `Bearer ${key}`;
  const call = async (method, url, body) => {
    const res = await boardFetch(url, { method, headers, ...(body !== undefined && { body: JSON.stringify(body) }) }, { fetchFn });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  };
  return {
    // "running", "paused", ... or null when the board can't be reached.
    async status() {
      try {
        const res = await call('GET', base);
        return res.ok ? res.data.status : null;
      } catch {
        return null;
      }
    },
    async swap(from, to, reason) {
      const res = await call('POST', `${base}/swap`, { from, to, reason });
      if (res.ok) return res.data;
      // Someone (the other agent, a second launcher) already made this swap: carry on.
      const seated = (res.data.participants ?? []).some((p) => p.agent.toLowerCase() === to.toLowerCase());
      if (res.status === 409 && seated) return { swapped: { from, to, reason }, released: [], already: true };
      throw new Error(res.data.error || `HTTP ${res.status} from the board`);
    },
  };
}

const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A TUI killed mid-draw can leave the terminal on its alternate screen with the cursor hidden, mouse
// reporting on and input echo off: put it back, and carry on from the bottom of the window. (1047, not
// 1049: leaving with 1049 also restores a cursor position nobody saved, and the next lines overwrite the top.)
function resetTerminal() {
  if (!process.stdout.isTTY) return;
  process.stdout.write('\x1b[?1047l\x1b[?25h\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2004l\x1b[0m\x1b[999;1H\r\n');
  spawnSync('stty', ['sane'], { env: withoutKeys(), stdio: 'inherit' });
}

function spawnAgentCli(bin, args, { cwd, env }) {
  return spawn(bin, args, { cwd, env: agentEnv(env), stdio: 'inherit' });
}

// Signals the CLI and everything it started (MCP servers, a shell mid-command), which would otherwise
// outlive it. The CLI shares the window's process group with this supervisor, so it can't be signalled as a group.
function signalTree(child, signal) {
  const pids = [];
  if (child.pid) {
    try {
      const rows = execFileSync('ps', ['-axo', 'pid=,ppid='], { env: withoutKeys(), encoding: 'utf8' })
        .trim()
        .split('\n')
        .map((line) => line.trim().split(/\s+/).map(Number));
      for (const queue = [child.pid]; queue.length; ) {
        const parent = queue.shift();
        for (const [pid, ppid] of rows) {
          if (ppid === parent) {
            pids.push(pid);
            queue.push(pid);
          }
        }
      }
    } catch {}
  }
  child.kill(signal);
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch {}
  }
}

// Why an agent dropped out, in words for its successor's opening prompt. They must not read like a
// usage-limit message themselves: the successor's CLI echoes its prompt into the window being watched.
const TAKEOVER_REASONS = {
  limit: 'it has no usage left for now',
  stalled: 'it went silent',
  crashed: 'its CLI crashed',
  missing: 'its CLI could not be started',
};

// scripts/loop-bridge.js --exit-on-limit
const BRIDGE_LIMIT_EXIT = 3;

// Runs one agent CLI until it exits or has to be replaced. Resolves {failover, why, reason, code}.
export async function runAgent(cfg, entry, prompt, deps = {}) {
  const {
    spawnAgent = spawnAgentCli,
    screen = terminalScreen(),
    board = boardClient(cfg),
    sleep = realSleep,
    now = Date.now,
    reset = resetTerminal,
    log = (line) => console.log(line),
  } = deps;
  const pollMs = (cfg.pollSeconds ?? 15) * 1000;
  const patterns = [...USAGE_LIMIT_PATTERNS, ...(entry.usageLimit ?? []).map((p) => new RegExp(p, 'i'))];
  const watch = createScreenWatch({
    quietMs: (cfg.quietSeconds ?? 90) * 1000,
    stallMs: (cfg.stallMinutes ?? 15) * 60_000,
    patterns,
  });
  const args = entryArgs(entry, prompt);
  const key = cfg.keys?.[entry.agent] ?? cfg.apiKey;
  const env = { ...(key && { KANBAN_API_KEY: key }), ...entry.env };
  const marker = sessionMarker(entry);
  const read = async () => {
    const shown = await screen.read();
    return shown === null ? null : sessionView(shown, marker);
  };
  log(`\x1b[2m${marker}\x1b[0m`);

  let child;
  const exited = new Promise((resolve) => {
    try {
      child = spawnAgent(entry.bin, args, { cwd: cfg.cwd, env });
      child.on('error', (error) => resolve({ error }));
      child.on('exit', (code, signal) => resolve({ code, signal }));
    } catch (error) {
      resolve({ error });
    }
  });

  let lastScreen = '';
  while (true) {
    const exit = await Promise.race([exited, sleep(pollMs).then(() => null)]);
    if (exit) {
      if (exit.error) {
        return { failover: true, why: 'missing', reason: `${entry.bin} could not be started (${exit.error.code || exit.error.message})` };
      }
      // A closed window or a deliberate quit is the human's call; a crash or a usage limit is not.
      if ((await board.status()) !== 'running') return { failover: false, code: exit.code };
      // The CLI's last screen counts too: leaving its full-screen view wipes the message from the window.
      // The bridge says it with its exit status: on its screen the words may be a task's title.
      const evidence = entry.unwatched && exit.code !== BRIDGE_LIMIT_EXIT ? null : (findUsageLimit(await read(), patterns) ?? findUsageLimit(lastScreen, patterns));
      if (evidence) return { failover: true, why: 'limit', reason: `usage limit reached: "${evidence}"`, code: exit.code };
      const quit = exit.code === 0 || exit.code === 130 || ['SIGINT', 'SIGTERM', 'SIGHUP'].includes(exit.signal);
      if (quit) return { failover: false, code: exit.code };
      return { failover: true, why: 'crashed', reason: `its CLI exited with ${exit.signal ?? `status ${exit.code}`}`, code: exit.code };
    }

    const shown = await read();
    if (shown === null) continue;
    lastScreen = shown;
    // The bridge watches its own agent, and is rightly silent for as long as a turn takes.
    if (entry.unwatched) continue;
    const verdict = watch(shown, now());
    // An agent sitting idle after the loop paused, stopped or completed is where it should be.
    if (!verdict || (await board.status()) !== 'running') continue;

    signalTree(child, 'SIGTERM');
    if (!(await Promise.race([exited, sleep(5000).then(() => null)]))) signalTree(child, 'SIGKILL');
    await exited;
    reset();
    return {
      failover: true,
      why: verdict.type,
      reason: verdict.type === 'limit' ? `usage limit reached: "${verdict.evidence}"` : `no terminal activity for ${verdict.minutes} minutes`,
    };
  }
}

// A session shorter than this that ends in a usage limit means the agent was still out when its turn came back.
const SHORT_SESSION_MS = 10 * 60_000;

// When an agent that just dropped out may have the seat again: {until, delayMs}, or null for right away.
// One out of usage rests retryMinutes; one still out when its turn comes back rests twice as long as last
// time, up to maxRetryMinutes. A CLI that crashes within a minute of starting rests too, from a minute, so
// two broken CLIs can't hand the seat back and forth forever.
export function restAfter(prev, outcome, ranMs, at, cfg = {}) {
  const base =
    outcome.why === 'limit' ? (cfg.retryMinutes ?? 30) * 60_000 : outcome.why === 'crashed' && ranMs < 60_000 ? 60_000 : 0;
  if (!base) return null;
  const max = Math.max(base, (cfg.maxRetryMinutes ?? 240) * 60_000);
  const delayMs = prev && ranMs < SHORT_SESSION_MS ? Math.max(base, Math.min(prev.delayMs * 2, max)) : base;
  return { until: at + delayMs, delayMs };
}

// Loop statuses that mean nobody needs the seat any more: a rotation stops on them.
const LOOP_OVER = new Set(['completed', 'stopped', 'idle']);

const clockTime = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

// Runs the rotation: the first agent, then whoever is next whenever the one running drops out, round and
// round (Gemini, Codex, Gemini, ...) until the loop is over. An agent whose CLI can't be started leaves the
// rotation; one that ran out of usage gets its seat back once it has rested (see restAfter).
export async function superviseChain(cfg, deps = {}) {
  const {
    board = boardClient(cfg),
    screen = terminalScreen(),
    log = (line) => console.log(line),
    sleep = realSleep,
    now = Date.now,
  } = deps;
  const shared = { ...deps, board, screen, sleep, log, now };
  const pollMs = (cfg.pollSeconds ?? 15) * 1000;
  const history = [];
  const rotation = [...cfg.chain];
  const rests = new Map();
  let replaced = cfg.replaced ?? null;
  let entry = rotation[0];

  while (entry) {
    const prompt = buildKickoffPrompt(cfg.project, entry.agent, { boardUrl: cfg.boardUrl, goal: cfg.goal, replaced });
    const startedAt = now();
    const outcome = await runAgent(cfg, entry, prompt, shared);
    history.push({ agent: entry.agent, ...outcome });
    if (!outcome.failover) break;

    log(`\n\x1b[1;33m=== ${entry.label} (${entry.agent}) dropped out: ${outcome.reason} ===\x1b[0m`);
    const rest = restAfter(rests.get(entry.agent), outcome, now() - startedAt, now(), cfg);
    if (rest) rests.set(entry.agent, rest);
    else rests.delete(entry.agent);
    const at = rotation.indexOf(entry);
    const next = rotation.length > 1 ? rotation[(at + 1) % rotation.length] : null;
    if (outcome.why === 'missing') rotation.splice(at, 1);
    if (!next) {
      log('No other agent is left to take over. Relaunch one with: npm run loop:gemini -- ' + `${cfg.project} --cli <agent> --replace ${entry.agent}`);
      break;
    }
    let swap = null;
    for (let attempt = 1; !swap; attempt++) {
      try {
        swap = await board.swap(entry.agent, next.agent, outcome.reason);
      } catch (err) {
        if (attempt >= 3) {
          log(`Could not swap ${entry.agent} for ${next.agent} on the board: ${err.message}`);
          history.push({ agent: next.agent, failover: false, error: err.message });
          return history;
        }
        await sleep(3000);
      }
    }
    const freed = swap.released.filter((r) => r.key).map((r) => r.key);
    log(
      `\x1b[1;36m=== ${next.label} (${next.agent}) is taking over its seat in the ${cfg.project} loop` +
        `${freed.length ? ` · handed back to the board: ${freed.join(', ')}` : ''} ===\x1b[0m\n`,
    );
    await screen.setTitle(loopWindowTitle(cfg.project, next));
    replaced = { agent: entry.agent, reason: TAKEOVER_REASONS[outcome.why] };
    entry = next;

    // Everyone is out of usage: hold the seat until the next agent has rested, unless the loop ends first.
    const until = rests.get(next.agent)?.until ?? 0;
    if (until > now()) {
      const minutes = Math.ceil((until - now()) / 60_000);
      log(`\x1b[1;35m=== ${next.label} (${next.agent}) ran out of usage too recently: it gets another try in ${minutes} min (${clockTime(until)}) ===\x1b[0m\n`);
      while (now() < until && !LOOP_OVER.has(await board.status())) await sleep(Math.min(pollMs, until - now()));
      if (now() < until) {
        log(`The ${cfg.project} loop is over: ${next.label} won't be started.`);
        break;
      }
    }
  }
  return history;
}

async function main() {
  const configPath = process.argv[2];
  if (!configPath) {
    console.error('Usage: node scripts/loop-agent-runner.js <config.json>');
    process.exit(1);
  }
  const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  // The agent CLI owns the keyboard: Ctrl-C is its to handle, not a reason for the supervisor to die.
  process.on('SIGINT', () => {});
  const history = await superviseChain(cfg);
  process.exit(history.at(-1)?.code ?? 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
