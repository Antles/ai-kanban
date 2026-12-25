// Decides how many checks the runner runs at once, from what it can measure: how many jobs wait,
// the computer's load per CPU, how long the same checks took alone and side by side, and whether
// a check failed side by side and passed when run again.
//
// Without a fixed limit, it starts at 1 and changes on its own:
// - up by 1 when jobs wait, load per CPU is at or below UP_LOAD_PER_CPU, past cooldown, and under max
// - down by 1 when load per CPU is above DOWN_LOAD_PER_CPU, checks slow down past MAX_SLOWDOWN
//   side by side compared to alone, or a check fails side by side and passes when run again
//
// Measured on a 10-CPU Mac running 9 representative ai-kanban test files (see KB-154 handoff):
// 1x: 216.55s wall (load 18.94 -> peak 35.29, 0.28 jobs/min, 140/140 passed)
// 2x: 210.70s wall / 210.18s avg (load 27.54 -> peak 41.57, 0.57 jobs/min, 2.04x throughput, 280/280 passed)
// 3x: 228.40s wall / 227.43s avg (load 32.40 -> peak 62.62, 0.79 jobs/min, 2.82x throughput, 420/420 passed)
// UP_LOAD_PER_CPU = 3.0 allows stepping up on this busy Mac (2x started at 2.75/CPU); DOWN_LOAD_PER_CPU = 4.5
// stays steady through 2x's 4.16/CPU peak and steps back down when 3x drives load past 45 toward 62.62.
import os from 'node:os';

export const UP_LOAD_PER_CPU = 3.0;
export const DOWN_LOAD_PER_CPU = 4.5;
export const MAX_SLOWDOWN = 1.6;
export const COOLDOWN_MS = 60_000;
const SAMPLES_KEEP = 8;

const median = (list) => {
  if (!list?.length) return null;
  const sorted = [...list].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

const pushSample = (list, value) => {
  list.push(value);
  if (list.length > SAMPLES_KEEP) list.shift();
};

const defaultMax = (cpus) => Math.min(4, Math.max(2, Math.floor(cpus / 3)));
const fmtLoad = (load, cpus) => `load ${load.toFixed(1)} on ${cpus} CPU${cpus === 1 ? '' : 's'}`;

export function createScaler({
  fixed = null,
  cpus = Math.max(1, os.cpus().length || 1),
  loadavg = () => os.loadavg()[0] ?? 0,
  now = Date.now,
  max = defaultMax(cpus),
  cooldownMs = COOLDOWN_MS,
  upLoadPerCpu = UP_LOAD_PER_CPU,
  downLoadPerCpu = DOWN_LOAD_PER_CPU,
  maxSlowdown = MAX_SLOWDOWN,
} = {}) {
  const isFixed = Number.isInteger(fixed) && fixed >= 1;
  const auto = !isFixed;
  const cap = isFixed ? Math.min(8, fixed) : Math.max(1, Math.min(8, max));

  let limit = isFixed ? cap : 1;
  let reason = isFixed ? `set to ${cap}` : 'starting at 1';
  let changedAt = new Date(now()).toISOString();
  let cooldownUntil = 0;
  let waiting = 0;
  const running = new Set();
  // `${project}:${checkName}` -> { alone: number[], together: number[] }
  const durations = new Map();

  const readLoad = () => {
    const val = Number(loadavg());
    return Number.isFinite(val) && val > 0 ? val : 0;
  };

  // Windows returns 0 for os.loadavg(); treat 0 as no pressure reported.
  const hasRoom = (load = readLoad()) => load === 0 || load / cpus <= upLoadPerCpu;
  const overloaded = (load = readLoad()) => load > 0 && load / cpus > downLoadPerCpu;

  const setLimit = (next, why, { cool = false } = {}) => {
    const clamped = Math.max(1, Math.min(cap, next));
    if (clamped === limit) return null;
    const from = limit;
    limit = clamped;
    reason = why;
    changedAt = new Date(now()).toISOString();
    if (cool) cooldownUntil = now() + cooldownMs;
    return { from, to: limit, reason };
  };

  const stepDown = (why) => {
    if (!auto) return null;
    if (limit <= 1) {
      // Still push out cooldown so we don't bounce right back up under the same pressure.
      cooldownUntil = now() + cooldownMs;
      return null;
    }
    return setLimit(limit - 1, why, { cool: true });
  };

  const checkLoad = () => {
    if (!auto) return null;
    const load = readLoad();
    if (overloaded(load)) return stepDown(fmtLoad(load, cpus));
    return null;
  };

  const maybeScaleUp = (whyPrefix) => {
    if (!auto || limit >= cap || now() < cooldownUntil) return null;
    const load = readLoad();
    if (overloaded(load)) return stepDown(fmtLoad(load, cpus));
    if (!hasRoom(load)) return null;
    const tail = load > 0 ? fmtLoad(load, cpus) : `${cpus} CPU${cpus === 1 ? '' : 's'}`;
    return setLimit(limit + 1, `${whyPrefix}, ${tail}`);
  };

  const recordDurations = (job, peakActive, result) => {
    if (!['verify', 'base'].includes(job?.kind) || !Array.isArray(result?.checks)) return null;
    let worst = null;
    for (const c of result.checks) {
      if (!c || typeof c.duration_ms !== 'number' || c.duration_ms <= 0 || c.not_run) continue;
      const key = `${job.project}:${c.name}`;
      let entry = durations.get(key);
      if (!entry) {
        entry = { alone: [], together: [] };
        durations.set(key, entry);
      }
      if (peakActive <= 1) pushSample(entry.alone, c.duration_ms);
      else {
        pushSample(entry.together, c.duration_ms);
        const solo = median(entry.alone);
        const sideBySide = median(entry.together);
        if (solo && sideBySide && sideBySide / solo > maxSlowdown) {
          const ratio = sideBySide / solo;
          if (!worst || ratio > worst.ratio) worst = { name: c.name, ratio };
        }
      }
    }
    if (worst && peakActive >= 2) {
      return stepDown(`${worst.name} slowed down ${worst.ratio.toFixed(1)}x side by side`);
    }
    return null;
  };

  const failedSideBySidePassedAgain = (job, peakActive, result) =>
    job?.kind === 'verify' && peakActive >= 2 && Array.isArray(result?.checks) && result.checks.some((c) => !c.passed && c.rerun?.passed === true);

  return {
    get limit() {
      return limit;
    },
    get auto() {
      return auto;
    },
    get max() {
      return cap;
    },
    get active() {
      return running.size;
    },
    get reason() {
      return reason;
    },
    get waiting() {
      return waiting;
    },
    state() {
      return { at_once: limit, auto, max: cap, reason, changed_at: changedAt };
    },
    // Updates the number of queued jobs waiting on the board and adjusts the limit if needed.
    onQueue(nextWaiting, activeCount = running.size) {
      if (typeof nextWaiting === 'number' && Number.isFinite(nextWaiting)) waiting = Math.max(0, nextWaiting);
      const down = checkLoad();
      if (down) return down;
      if (auto && waiting > 0 && activeCount + waiting > limit) {
        return maybeScaleUp(`${waiting} waiting`);
      }
      return null;
    },
    // Marks a job as running and bumps peakActive on every concurrent job so alone vs side-by-side is exact.
    onStart(job) {
      const token = { job, peakActive: running.size + 1, startedAt: now() };
      running.add(token);
      const count = running.size;
      for (const r of running) {
        if (count > r.peakActive) r.peakActive = count;
      }
      return token;
    },
    // Records how a job finished and adjusts the limit if checks slowed down or flaked side by side.
    onFinish(token, result) {
      running.delete(token);
      if (!auto || result?.status === 'retry' || result?.status === 'not_here') return null;
      if (failedSideBySidePassedAgain(token.job, token.peakActive, result)) {
        return stepDown('a check failed side by side and passed when run again');
      }
      return recordDurations(token.job, token.peakActive, result) ?? checkLoad();
    },
    checkLoad,
    // Whether another worker should claim a job right now.
    canStartMore(pendingClaims = 0) {
      return running.size + pendingClaims < limit;
    },
    // Whether one extra worker should wait on claim while another job is running, so a newly arriving
    // job starts right away when the computer has room instead of waiting for the running job to end.
    canScout(pendingClaims = 0) {
      if (!auto || running.size === 0 || running.size + pendingClaims >= cap || pendingClaims > 0) return false;
      if (now() < cooldownUntil) return false;
      const load = readLoad();
      return hasRoom(load) && !overloaded(load);
    },
    // Called when a scout worker actually gets a job while another is already running.
    onScoutClaimed() {
      if (!auto || running.size + 1 <= limit) return null;
      const load = readLoad();
      const tail = load > 0 ? fmtLoad(load, cpus) : `${cpus} CPU${cpus === 1 ? '' : 's'}`;
      return setLimit(running.size + 1, `another job arrived while checking, ${tail}`);
    },
    // Exposed for inspection/tests.
    durations() {
      return Object.fromEntries([...durations.entries()].map(([k, v]) => [k, { alone: median(v.alone), together: median(v.together) }]));
    },
  };
}
