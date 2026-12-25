#!/usr/bin/env node
// Runs inside the loop's side terminal window (scripts/launch-gemini-loop.js opens it). It starts the
// partner agent's CLI on the window's own TTY, watches what the window shows, and when that agent has
// run out of usage, crashed or gone silent while the loop is still running, swaps the next agent in the
// rotation into its seat: the board hands the leaver's claims back (POST /loop/swap) and the next CLI
// starts here with a prompt that says what it is taking over. The rotation goes round (Gemini, Codex,
// Gemini, ...) until the loop is over, waiting for usage to come back when every agent is out. An agent that
// would stop at a question before it starts, such as "Trust this folder?", is passed over until somebody has answered it.
//
// Usage: node scripts/loop-agent-runner.js <config.json>   (the launcher writes the config)
//
// Zero dependencies: Node >= 22 built-ins only.
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { USAGE_LIMIT_PATTERNS, agentEnv, findQuestion, findUsageLimit } from './agents.js';
import { boardFetch } from './board-fetch.js';
import { answerIt, trustQuestion } from './folder-trust.js';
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

// A menu that comes up later than this isn't what the CLI asks before it starts.
const STARTING_MS = 5 * 60_000;

// Judges successive snapshots of the window. An agent at work keeps redrawing; one that is out of
// usage sits on its error. So a usage-limit message on a screen that has been still for quietMs is a
// limit, and a screen still for stallMs is a stall whatever it says, unless the agent has asked the board
// for a turn meanwhile: some CLIs fold a long poll into one line that barely changes. The words alone never count: an
// agent may be writing a rate limiter. In the same way, a CLI that sits at a menu when it has only just been started waits
// for an answer. Returns null while the agent looks alive.
// heard is when the board says the agent last asked for a turn: '' for never, null when the board can't say.
// Only a change of it counts, so the board's clock needn't agree with this one. beatMs is the least silence
// for one that has asked before, however short stallMs is: it may wait a minute between two calls.
export function createScreenWatch({ quietMs = 90_000, stallMs = 900_000, beatMs = 90_000, patterns = USAGE_LIMIT_PATTERNS } = {}) {
  let last = null;
  let changedAt = 0;
  let startedAt = null;
  let lastHeard = '';
  let heardAt = -Infinity;
  return (screen, at, heard) => {
    // While the board can't be asked, nothing says that the agent is silent.
    if (heard === null) heardAt = at;
    else if (heard !== undefined && (heard !== lastHeard || heardAt === -Infinity)) {
      lastHeard = heard;
      heardAt = at;
    }
    if (screen !== last) {
      last = screen;
      changedAt = at;
    }
    startedAt ??= at;
    const quiet = at - changedAt;
    const evidence = quiet >= quietMs ? findUsageLimit(screen, patterns) : null;
    if (evidence) return { type: 'limit', evidence };
    const question = quiet >= quietMs && changedAt - startedAt < STARTING_MS ? findQuestion(screen) : null;
    if (question) return { type: 'asking', evidence: question };
    const unheard = at - heardAt;
    const silent = Math.min(quiet, unheard);
    if (stallMs > 0 && silent >= stallMs && (!lastHeard || unheard >= beatMs)) return { type: 'stalled', minutes: Math.round(silent / 60_000) };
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
  const call = async (method, url, body, own = {}) => {
    const res = await boardFetch(url, { method, headers: { ...headers, ...own }, ...(body !== undefined && { body: JSON.stringify(body) }) }, { fetchFn });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  };
  return {
    // When this agent last asked for its next turn, by the board's clock: '' for never, null when the board can't say.
    async heard(agent) {
      try {
        const res = await call('GET', base);
        return res.ok ? (res.data.seen?.[agent.toLowerCase()] ?? '') : null;
      } catch {
        return null;
      }
    },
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
    // Has the board say why an agent that keeps its seat can't work, and what would help. The agent says so itself, as it would through
    // the bridge. Nothing here depends on it.
    async cant(agent, { until, why, reason, fix }) {
      const own = cfg.keys?.[agent] ?? cfg.apiKey;
      const body = { agent, until: new Date(until).toISOString(), why, reason: reason.slice(0, 300), ...(fix && { fix: fix.slice(0, 300) }) };
      await call('POST', `${base}/resting`, body, { 'X-Agent': agent, ...(own && { Authorization: `Bearer ${own}` }) }).catch(() => {});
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
// usage-limit message or a question themselves: the successor's CLI echoes its prompt into the window being watched.
const TAKEOVER_REASONS = {
  limit: 'it has no usage left for now',
  stalled: 'it went silent',
  crashed: 'its CLI crashed',
  missing: 'its CLI could not be started',
  asking: 'its CLI needs an answer from the user first',
};
// And for the board (INTERRUPTED in src/validate.js).
const BOARD_REASONS = { limit: 'usage', asking: 'asking', missing: 'missing' };

// scripts/loop-bridge.js --exit-on-limit
const BRIDGE_LIMIT_EXIT = 3;

// Runs one agent CLI until it exits or has to be replaced. Resolves {failover, why, reason, code, fix}: fix is what a person can do about it.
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
  const stallMs = (cfg.stallMinutes ?? 15) * 60_000;
  const watch = createScreenWatch({
    quietMs: (cfg.quietSeconds ?? 90) * 1000,
    stallMs,
    // A minute between two calls, and the polls that it takes to see them.
    beatMs: 60_000 + 2 * pollMs,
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
    const verdict = watch(shown, now(), stallMs > 0 ? await board.heard?.(entry.agent) : undefined);
    // An agent sitting idle after the loop paused, stopped or completed is where it should be.
    if (!verdict || (await board.status()) !== 'running') continue;

    signalTree(child, 'SIGTERM');
    if (!(await Promise.race([exited, sleep(5000).then(() => null)]))) signalTree(child, 'SIGKILL');
    await exited;
    reset();
    if (verdict.type === 'asking') {
      const fix = answerIt(entry.bin, cfg.cwd);
      return { failover: true, why: 'asking', reason: `it stopped at a question before it started: "${verdict.evidence}". To put that right: ${fix}`, fix };
    }
    return {
      failover: true,
      why: verdict.type,
      reason: verdict.type === 'limit' ? `usage limit reached: "${verdict.evidence}"` : `no terminal activity for ${verdict.minutes} minutes, and no call for a next turn`,
    };
  }
}

// A session shorter than this that ends in a usage limit means the agent was still out when its turn came back.
const SHORT_SESSION_MS = 10 * 60_000;

// When an agent that just dropped out may have the seat again: {until, delayMs}, or null for right away.
// One out of usage rests retryMinutes; one still out when its turn comes back rests twice as long as last
// time, up to maxRetryMinutes. A CLI that crashes within a minute of starting rests too, from a minute, so
// two broken CLIs can't hand the seat back and forth forever. One that stopped at a question is tried again like one out of usage:
// somebody may have answered it.
export function restAfter(prev, outcome, ranMs, at, cfg = {}) {
  const base =
    ['limit', 'asking'].includes(outcome.why) ? (cfg.retryMinutes ?? 30) * 60_000 : outcome.why === 'crashed' && ranMs < 60_000 ? 60_000 : 0;
  if (!base) return null;
  const max = Math.max(base, (cfg.maxRetryMinutes ?? 240) * 60_000);
  const delayMs = prev && ranMs < SHORT_SESSION_MS ? Math.max(base, Math.min(prev.delayMs * 2, max)) : base;
  return { until: at + delayMs, delayMs };
}

// Loop statuses that mean nobody needs the seat any more: a rotation stops on them.
const LOOP_OVER = new Set(['completed', 'stopped', 'idle']);

// An agent that can't be started at all gets no other try. The board takes no time that is further away than 14 days.
const LONGEST_HOLD_MS = 13 * 24 * 60 * 60_000;

const clockTime = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

// How the one that waits in the seat dropped out, in the window's own words.
const RESTS_BECAUSE = { limit: 'ran out of usage', asking: 'stopped at a question' };

// Runs the rotation: the first agent, then whoever is next whenever the one running drops out, round and
// round (Gemini, Codex, Gemini, ...) until the loop is over. An agent whose CLI can't be started leaves the
// rotation; one that ran out of usage gets its seat back once it has rested (see restAfter). One that would stop at a question
// is passed over. When nobody can start now, the board says until when, and what would help.
export async function superviseChain(cfg, deps = {}) {
  const {
    board = boardClient(cfg),
    screen = terminalScreen(),
    log = (line) => console.log(line),
    sleep = realSleep,
    now = Date.now,
    asks = async (entry) => (entry.unwatched ? null : trustQuestion(entry, cfg.cwd)),
  } = deps;
  const shared = { ...deps, board, screen, sleep, log, now };
  const pollMs = (cfg.pollSeconds ?? 15) * 1000;
  const history = [];
  const rotation = [...cfg.chain];
  const rests = new Map();
  let replaced = cfg.replaced ?? null;
  let entry = rotation[0];

  const lastOf = (e) => history.findLast((h) => h.agent === e.agent);
  const after = (e) => [...rotation.slice(rotation.indexOf(e) + 1), ...rotation.slice(0, rotation.indexOf(e))];

  // Who needs an answer from the user first: agent → {fix, reads}. reads: what its CLI saved says so too, so an answer will show there.
  const asking = new Map();
  const passedOver = (e) => Boolean(cfg.trustCheck && asking.get(e.agent)?.reads);
  // The first of these that can start now. Each one that is passed over is named once, until it can.
  const firstReady = async (entries) => {
    for (const e of entries) {
      const known = asking.get(e.agent);
      // Without the check beforehand, this only looks at one that has stopped at a question.
      const asked = cfg.trustCheck || known?.reads ? await asks(e) : null;
      if (asked && cfg.trustCheck) {
        if (!known) log(`\x1b[1;35m=== ${e.label} (${e.agent}) is passed over: it would stop at "${asked.question}". To put that right: ${asked.fix} ===\x1b[0m`);
        asking.set(e.agent, { fix: asked.fix, reads: true });
        continue;
      }
      if (!asked && known?.reads) {
        asking.delete(e.agent);
        if (lastOf(e)?.why === 'asking') rests.delete(e.agent);
      }
      if ((rests.get(e.agent)?.until ?? 0) <= now()) return e;
    }
    return null;
  };

  // Nobody can start now, and this one has the seat. Resolves who goes on: this one when it has rested or its question is answered, another
  // one as soon as it can start, or null when the loop is over.
  const waitIn = async (seat, others, until) => {
    if (until > now()) {
      const { why, reason } = lastOf(seat);
      const stopped = asking.get(seat.agent);
      const helps = others.filter((o) => asking.has(o.agent)).map((o) => ({ ...asking.get(o.agent), agent: o.agent }));
      // An answer that shows nowhere is only noticed when that one is tried again.
      const fixes = [
        stopped && `${stopped.fix}${stopped.reads ? '' : ' before its next try'}`,
        ...helps.map((h) => `${h.fix}, so that ${h.agent} can take over${h.reads ? '' : ' at its next try'}`),
      ].filter(Boolean);
      const sooner = until < Infinity && [stopped, ...helps].some((a) => a?.reads);
      const again =
        until === Infinity
          ? `Nobody can take over from ${seat.label} (${seat.agent}) now.`
          : `${seat.label} (${seat.agent}) ${RESTS_BECAUSE[why] ?? 'dropped out'} too recently: it gets another try in ${Math.ceil((until - now()) / 60_000)} min (${clockTime(until)}).`;
      log(`\x1b[1;35m=== ${again}${fixes.length ? ` To go on${sooner ? ' sooner' : ''}: ${fixes.join('. Or ')}.` : ''} ===\x1b[0m\n`);
      await board.cant(seat.agent, { until: Math.min(until, now() + LONGEST_HOLD_MS), why: BOARD_REASONS[why] ?? 'broken', reason, fix: fixes.join('. Or ') });
    }
    while (now() < until) {
      if (LOOP_OVER.has(await board.status())) return null;
      await sleep(Math.min(pollMs, until - now()));
      if (now() >= until || (asking.get(seat.agent)?.reads && !(await asks(seat)))) break;
      const ready = await firstReady(others);
      if (ready) return ready;
    }
    return seat;
  };

  // Gives the seat to another one on the board. Resolves false when the board doesn't take that.
  const handOver = async (from, to) => {
    const { why, reason } = lastOf(from);
    let swap = null;
    for (let attempt = 1; !swap; attempt++) {
      try {
        swap = await board.swap(from.agent, to.agent, reason);
      } catch (err) {
        if (attempt >= 3) {
          log(`Could not swap ${from.agent} for ${to.agent} on the board: ${err.message}`);
          history.push({ agent: to.agent, failover: false, error: err.message });
          return false;
        }
        await sleep(3000);
      }
    }
    const freed = swap.released.filter((r) => r.key).map((r) => r.key);
    log(
      `\x1b[1;36m=== ${to.label} (${to.agent}) is taking over its seat in the ${cfg.project} loop` +
        `${freed.length ? ` · handed back to the board: ${freed.join(', ')}` : ''} ===\x1b[0m\n`,
    );
    await screen.setTitle(loopWindowTitle(cfg.project, to));
    replaced = { agent: from.agent, reason: TAKEOVER_REASONS[why] };
    return true;
  };

  while (entry) {
    asking.delete(entry.agent);
    const prompt = buildKickoffPrompt(cfg.project, entry.agent, { boardUrl: cfg.boardUrl, goal: cfg.goal, replaced });
    const startedAt = now();
    const outcome = await runAgent(cfg, entry, prompt, shared);
    history.push({ agent: entry.agent, ...outcome });
    if (!outcome.failover) break;

    log(`\n\x1b[1;33m=== ${entry.label} (${entry.agent}) dropped out: ${outcome.reason} ===\x1b[0m`);
    const rest = restAfter(rests.get(entry.agent), outcome, now() - startedAt, now(), cfg);
    if (rest) rests.set(entry.agent, rest);
    else rests.delete(entry.agent);
    if (outcome.why === 'asking') {
      const asked = await asks(entry);
      asking.set(entry.agent, { fix: (asked ?? outcome).fix, reads: Boolean(asked) });
    }
    const others = after(entry);
    if (outcome.why === 'missing') rotation.splice(rotation.indexOf(entry), 1);
    let next = await firstReady(others);
    if (!next) {
      if (!others.length && outcome.why !== 'asking') {
        log('No other agent is left to take over. Relaunch one with: npm run loop:gemini -- ' + `${cfg.project} --cli <agent> --replace ${entry.agent}`);
        break;
      }
      // One that needs no rest goes on itself. Otherwise the seat goes to the one that has rested first, or stays where it is when all the
      // others are passed over.
      const until = outcome.why === 'missing' ? Infinity : (rest?.until ?? 0);
      const resting = until > now() ? others.filter((e) => !passedOver(e)).sort((a, b) => rests.get(a.agent).until - rests.get(b.agent).until) : [];
      const seat = resting[0] ?? entry;
      if (seat === entry) replaced = null;
      else if (!(await handOver(entry, seat))) return history;
      next = await (seat === entry ? waitIn(entry, others, until) : waitIn(seat, after(seat), rests.get(seat.agent).until));
      if (!next) {
        log(`The ${cfg.project} loop is over: ${seat.label} won't be started.`);
        break;
      }
      entry = seat;
    }
    if (next !== entry && !(await handOver(entry, next))) return history;
    entry = next;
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
