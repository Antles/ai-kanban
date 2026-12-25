// Decides how many checks the runner runs at once, from what it can measure: how many jobs wait,
// the computer's load per CPU, how long the same checks took alone and side by side, and whether
// a check failed side by side and passed when run again.
//
// Without a fixed limit, it starts at 1 and changes on its own:
// - up by 1 when jobs wait, load per CPU is at or below UP_LOAD_PER_CPU, past cooldown, and under max.
//   From 2 on, only after as many as may run have run for COOLDOWN_MS: the load is an average over the
//   last minute, so before that it tells nothing about them
// - down by 1 when load per CPU is above DOWN_LOAD_PER_CPU, or a check that passed took MAX_SLOWDOWN times
//   as long side by side as alone
// - to 1 when a check fails side by side and passes alone. Its project's checks then run with nothing beside
//   them for APART_MS, and twice as long each time it happens again: two of them may want the same port
//
// A claim can wait long for a job, so whether the job starts beside others is asked when it comes (admit).
// Every job that may run checks takes a place first (createPlaces), whatever the number is and whoever set it.
//
// Measured on a 10-CPU Mac running 9 representative ai-kanban test files (see KB-154 handoff):
// 1x: 216.55s wall (load 18.94 -> peak 35.29, 0.28 jobs/min, 140/140 passed)
// 2x: 210.70s wall / 210.18s avg (load 27.54 -> peak 41.57, 0.57 jobs/min, 2.04x throughput, 280/280 passed)
// 3x: 228.40s wall / 227.43s avg (load 32.40 -> peak 62.62, 0.79 jobs/min, 2.82x throughput, 420/420 passed)
// UP_LOAD_PER_CPU = 3.0 allows stepping up on this busy Mac (2x started at 2.75/CPU); DOWN_LOAD_PER_CPU = 4.5
// stays steady through 2x's 4.16/CPU peak and steps back down when 3x drives load past 45 toward 62.62.
import os from 'node:os';
import { rest } from './board-fetch.js';

export const UP_LOAD_PER_CPU = 3.0;
export const DOWN_LOAD_PER_CPU = 4.5;
export const MAX_SLOWDOWN = 1.6;
export const COOLDOWN_MS = 60_000;
export const APART_MS = 60 * 60_000;
const APART_MAX_MS = 24 * 60 * 60_000;
const SAMPLES_KEEP = 8;
// One check ends and the next takes its place: a gap this short is no break.
const HANDOVER_MS = 5_000;
// How often a job that waits for a place looks for one.
const LOOK_AGAIN_MS = 250;
// The kinds of job that run checks. The others only push.
const CHECKS = ['verify', 'merge', 'base'];
// Work that is accepted, or passed and has to get to its reviewer. The board hands it out first too (claimWithQueue in src/runner-jobs.js).
const FIRST = ['merge', 'pull_request', 'share'];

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
// Reasons are read long after the change, next to numbers of now, so they are in the past.
const loadWas = (load, cpus) => `the load was ${load.toFixed(1)} on ${cpus} CPU${cpus === 1 ? '' : 's'}`;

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
  // Since when as many run as may, and since when it is fewer again.
  let fullSince = null;
  let fewerSince = null;
  // `${project}:${checkName}` -> how long it took alone, the last few times that it passed
  const alone = new Map();
  // project -> {times, until}: its checks failed side by side and passed alone, so until then nothing runs beside them.
  const apart = new Map();

  const readLoad = () => {
    const val = Number(loadavg());
    return Number.isFinite(val) && val > 0 ? val : 0;
  };

  // Windows returns 0 for os.loadavg(); treat 0 as no pressure reported.
  const hasRoom = (load) => load === 0 || load / cpus <= upLoadPerCpu;
  const overloaded = (load) => load > 0 && load / cpus > downLoadPerCpu;

  // Whether one runs that nothing may run beside.
  const oneAlone = () => [...running].some((r) => r.alone);

  // Whether a job may start now: {ok, grow, why}. grow: only with a limit of one more. Changes nothing, so it can be asked again and again.
  const room = (wantsAlone) => {
    if (running.size === 0) return { ok: true };
    if (oneAlone()) return { ok: false, why: 'one of them has to run alone' };
    if (wantsAlone) return { ok: false, why: 'this one has to run alone' };
    if (!auto) return running.size < limit ? { ok: true } : { ok: false, why: `${limit} at a time, ${reason}` };
    const load = readLoad();
    if (overloaded(load)) return { ok: false, why: loadWas(load, cpus) };
    if (running.size < limit) return { ok: true };
    if (running.size === limit && mayGrow(load)) return { ok: true, grow: true };
    return { ok: false, why: hasRoom(load) ? `${limit} at a time, ${reason}` : loadWas(load, cpus) };
  };

  const recount = () => {
    if (running.size < limit) {
      if (fullSince !== null) fewerSince ??= now();
      return;
    }
    if (fullSince === null || (fewerSince !== null && now() - fewerSince > HANDOVER_MS)) fullSince = now();
    fewerSince = null;
  };

  const setLimit = (next, why) => {
    const from = limit;
    limit = next;
    reason = why;
    changedAt = new Date(now()).toISOString();
    fullSince = fewerSince = null;
    recount();
    return { from, to: limit, reason };
  };

  // At 1 there is nothing to lower, but it doesn't go up again under the same pressure.
  const stepDown = (why) => {
    if (!auto) return null;
    cooldownUntil = now() + cooldownMs;
    return limit > 1 ? setLimit(limit - 1, `lowered when ${why}`) : null;
  };

  const checkLoad = () => {
    const load = readLoad();
    return overloaded(load) ? stepDown(loadWas(load, cpus)) : null;
  };

  // Whether one more than the limit may run, as things are now. Up to 2 at once it doesn't wait for the load of the first (see the measurement).
  const mayGrow = (load) => {
    if (!auto || limit >= cap || now() < cooldownUntil || oneAlone() || !hasRoom(load)) return false;
    return limit === 1 || (running.size >= limit && now() - fullSince >= cooldownMs);
  };
  const stepUp = (why, load) => setLimit(limit + 1, `raised when ${why}${load > 0 ? ` and ${loadWas(load, cpus)}` : ''}`);

  // `ran` at once was too many. Checks of the same round say the same thing: that lowers the limit once.
  const tooMany = (ran, why) => {
    if (limit >= ran) return stepDown(why);
    cooldownUntil = now() + cooldownMs;
    return null;
  };

  // Only a check that passed ran to its end: one that failed or was cut off says nothing about how long it takes. Each run is judged by
  // itself, so a slow round isn't held against the ones after it.
  const compareDurations = (job, peakActive, result) => {
    if (!CHECKS.includes(job?.kind) || !Array.isArray(result?.checks)) return null;
    let worst = null;
    for (const c of result.checks) {
      if (c?.passed !== true || !(c.duration_ms > 0)) continue;
      const key = `${job.project}:${c.name}`;
      if (peakActive <= 1) {
        if (!alone.has(key)) alone.set(key, []);
        pushSample(alone.get(key), c.duration_ms);
        continue;
      }
      const ratio = c.duration_ms / (median(alone.get(key)) ?? Infinity);
      if (ratio > maxSlowdown && !(worst?.ratio >= ratio)) worst = { name: c.name, ratio };
    }
    return worst && tooMany(peakActive, `${worst.name} took ${worst.ratio.toFixed(1)} times as long side by side as alone`);
  };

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
    // Asked when a claim brings a job, however long the claim has waited. With nothing beside it, it always starts. Beside others it starts
    // when the limit has a place for it as things are now, or can go up by one now, and never when it or one of them has to run alone.
    // {ok, change, why}: why not.
    admit(wantsAlone = false) {
      const { ok, grow, why } = room(wantsAlone);
      if (ok) return { ok, change: grow ? stepUp('another job arrived', readLoad()) : null };
      return { ok, change: checkLoad(), why };
    },
    // The same question without lowering or raising anything, for whoever asks until the answer is yes.
    hasPlace: (wantsAlone = false) => room(wantsAlone).ok,
    // Whether this project's checks have to run with nothing beside them for now.
    apart: (project) => now() < (apart.get(project)?.until ?? 0),
    // A check of this project failed when `ran` ran side by side, and passed alone. Returns {minutes, change}: for how long the project's
    // checks run alone now. Two that failed in the same round count once.
    clashed(project, ran, name) {
      const times = (apart.get(project)?.times ?? 0) + (this.apart(project) ? 0 : 1);
      const ms = Math.min(APART_MAX_MS, APART_MS * 2 ** (times - 1));
      apart.set(project, { times, until: now() + ms });
      cooldownUntil = now() + cooldownMs;
      const change = auto && limit > 1 ? setLimit(1, `lowered when ${name} failed with ${ran} side by side and passed alone`) : null;
      return { minutes: Math.round(ms / 60_000), change };
    },
    // Updates the number of queued jobs waiting on the board and adjusts the limit if needed.
    onQueue(nextWaiting) {
      if (typeof nextWaiting === 'number' && Number.isFinite(nextWaiting)) waiting = Math.max(0, nextWaiting);
      const down = checkLoad();
      if (down) return down;
      const load = readLoad();
      if (waiting > 0 && running.size + waiting > limit && mayGrow(load)) {
        return stepUp(`${waiting} ${waiting === 1 ? 'was' : 'were'} waiting`, load);
      }
      return null;
    },
    // Marks a job as running and bumps peakActive on every concurrent job so alone vs side-by-side is exact. alone: nothing may start beside it.
    onStart(job, alone = false) {
      const token = { job, alone, peakActive: running.size + 1 };
      running.add(token);
      for (const r of running) r.peakActive = Math.max(r.peakActive, running.size);
      recount();
      return token;
    },
    // Records how a job finished and adjusts the limit if checks slowed down side by side.
    onFinish(token, result) {
      running.delete(token);
      recount();
      if (!auto || result?.status === 'retry' || result?.status === 'not_here') return null;
      return compareDurations(token.job, token.peakActive, result) ?? checkLoad();
    },
    checkLoad,
    // Whether another worker should claim a job right now.
    canStartMore(pendingClaims = 0) {
      return running.size + pendingClaims < limit && !oneAlone() && !(auto && running.size > 0 && overloaded(readLoad()));
    },
    // Whether one extra worker should wait on claim while as many run as may, so a newly arriving job
    // starts right away when the computer has room instead of waiting for a running job to end.
    canScout(pendingClaims = 0) {
      return pendingClaims === 0 && running.size === limit && mayGrow(readLoad());
    },
  };
}

// Hands out the places among the jobs that run at once. When there is none, accepted work waits here for the next one, and so does a job
// that has to run alone. Nothing else starts before those: handed back to the board, they would find the place taken each time they return.
export function createPlaces(scaler, { onChange = () => {} } = {}) {
  const line = [];
  return {
    // Whether nobody waits here. While somebody does, no more work is to be asked for.
    get open() {
      return line.length === 0;
    },
    // {token}: it has a place, until scaler.onFinish(token). {why}: there is none, and it isn't one that waits. {}: `signal` ended the wait.
    // wait: whatever it is, it waits. alone: nothing may run beside it, also when its project's checks can run side by side.
    async take(job, { signal, wait = false, alone = false } = {}) {
      const turn = { first: FIRST.includes(job.kind) };
      const behind = turn.first ? line.findIndex((t) => !t.first) : -1;
      line.splice(behind === -1 ? line.length : behind, 0, turn);
      try {
        for (let asked = false; !signal?.aborted; ) {
          const wantsAlone = alone || (CHECKS.includes(job.kind) && scaler.apart(job.project));
          let why = 'others wait for one already';
          if (line[0] === turn && (!asked || scaler.hasPlace(wantsAlone))) {
            asked = true;
            const place = scaler.admit(wantsAlone);
            onChange(place.change);
            if (place.ok) return { token: scaler.onStart(job, wantsAlone) };
            why = place.why;
          }
          if (!wait && !turn.first && !wantsAlone) return { why };
          await rest(LOOK_AGAIN_MS, signal);
        }
        return {};
      } finally {
        line.splice(line.indexOf(turn), 1);
      }
    },
  };
}
