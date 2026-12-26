// Decides how many checks the runner runs at once, from what it can measure: how many jobs wait,
// the computer's load per CPU, how many checks got done per minute at each number, and whether
// a check failed side by side and passed when run again.
//
// Without a fixed limit, it starts at 1 and changes on its own:
// - up by 1 when jobs wait, load per CPU is at or below UP_LOAD_PER_CPU, past cooldown, and under max.
//   From 2 on, only after as many as may run have run for COOLDOWN_MS: the load is an average over the
//   last minute, so before that it tells nothing about them
// - down by 1 when load per CPU is above DOWN_LOAD_PER_CPU, or when n at once didn't get MIN_GAIN times as many checks done per minute as
//   n - 1. A number it went down from isn't tried again for a while, twice as long each time, until it shows that it gets more done
// - down by 1, without that wait, when it can't tell: it judges n only with SURE_SAMPLES durations at n - 1 from the last FRESH_MS. So one
//   wrong duration doesn't decide, and while jobs keep waiting it measures again from time to time
// - to 1 when a check fails side by side and passes alone. Its project's checks then run with nothing beside
//   them for APART_MS, and twice as long each time it happens again: two of them may want the same port
//
// The durations and the waits are kept in a file in the runner's work folder, so a restart keeps them.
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
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rest } from './board-fetch.js';

export const UP_LOAD_PER_CPU = 3.0;
export const DOWN_LOAD_PER_CPU = 4.5;
// How many times as many checks per minute one more at once has to get done.
export const MIN_GAIN = 1.2;
export const SURE_SAMPLES = 3;
export const FRESH_MS = 4 * 60 * 60_000;
export const COOLDOWN_MS = 60_000;
// The longest wait before a number is tried again: after too much load, which passes, and after no gain.
const LOAD_WAIT_MAX_MS = 60 * 60_000;
const GAIN_WAIT_MAX_MS = 8 * 60 * 60_000;
// The first wait after no gain, in cooldowns: trying again costs a whole round of checks.
const GAIN_WAIT_FIRST = 10;
// After so many runs without the durations it wants, it stops waiting for them.
const MEASURE_RUNS = 6;
const KEYS_KEEP = 200;
export const APART_MS = 60 * 60_000;
const APART_MAX_MS = 24 * 60 * 60_000;
const SAMPLES_KEEP = 8;
// One check ends and the next takes its place: a gap this short is no break.
const HANDOVER_MS = 5_000;
// How often a job that waits for a place looks for one.
const LOOK_AGAIN_MS = 250;
// The kinds of job that run checks. The others only push.
const CHECKS = ['verify', 'merge', 'base', 'round'];
// Work that is accepted, or passed and has to get to its reviewer. The board hands it out first too (claimWithQueue in src/runner-jobs.js).
const FIRST = ['merge', 'pull_request', 'share', 'round'];

const median = (list) => {
  if (!list?.length) return null;
  const sorted = [...list].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

// What an earlier run of the runner measured: {samples: {key: {n: [[duration_ms, at]]}}, held: {n: {times, until, gain}}, apart: {project:
// {times, until}}, verdicts: {n: text}}. A file that is missing or broken says nothing.
function readMeasured(file) {
  const out = { samples: new Map(), held: new Map(), apart: new Map(), verdicts: new Map() };
  if (!file) return out;
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const [key, levels] of Object.entries(data.samples ?? {})) {
      const byLevel = new Map();
      for (const [n, list] of Object.entries(levels)) {
        byLevel.set(Number(n), list.filter(([ms, at]) => ms > 0 && Number.isFinite(at)).slice(-SAMPLES_KEEP));
      }
      out.samples.set(key, byLevel);
    }
    for (const [n, h] of Object.entries(data.held ?? {})) if (h?.times >= 1 && Number.isFinite(h.until)) out.held.set(Number(n), h);
    for (const [project, a] of Object.entries(data.apart ?? {})) if (a?.times >= 1 && Number.isFinite(a.until)) out.apart.set(project, a);
    for (const [n, text] of Object.entries(data.verdicts ?? {})) if (typeof text === 'string') out.verdicts.set(Number(n), text);
  } catch {
    // Then it measures again.
  }
  return out;
}

function writeMeasured(file, { samples, held, apart, verdicts }) {
  if (!file) return;
  const data = {
    samples: Object.fromEntries([...samples].slice(-KEYS_KEEP).map(([key, levels]) => [key, Object.fromEntries(levels)])),
    held: Object.fromEntries(held),
    apart: Object.fromEntries(apart),
    verdicts: Object.fromEntries(verdicts),
  };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.${process.pid}`, JSON.stringify(data));
    fs.renameSync(`${file}.${process.pid}`, file);
  } catch {
    // A work folder that can't be written only means that a restart forgets.
  }
}

const seconds = (ms) => `${ms < 10_000 ? (ms / 1000).toFixed(1) : Math.round(ms / 1000)} s`;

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
  minGain = MIN_GAIN,
  file = null, // where the measurements are kept over a restart
} = {}) {
  const isFixed = Number.isInteger(fixed) && fixed >= 1;
  const auto = !isFixed;
  const cap = isFixed ? Math.min(8, fixed) : Math.max(1, Math.min(8, max));

  const measured = readMeasured(auto ? file : null);
  // samples: `${project}:${checkName}` -> how many ran at once -> how long it took the last few times that it passed, and when
  // held: a number -> {times, until}: it went down from there, so not up to it again before `until`
  // apart: project -> {times, until}: its checks failed side by side and passed alone, so until then nothing runs beside them
  // verdicts: a number -> what was last measured about it, in words
  const { samples, held, apart, verdicts } = measured;
  const save = () => writeMeasured(auto ? file : null, measured);

  let limit = isFixed ? cap : 1;
  let reason = isFixed ? `set to ${cap}` : verdicts.has(2) ? `starting at 1; measured before: ${verdicts.get(2)}` : 'starting at 1';
  // What it waits to measure before it goes up again: {level, keys, runs}.
  let measuring = null;
  let changedAt = new Date(now()).toISOString();
  let cooldownUntil = 0;
  let waiting = 0;
  const running = new Set();
  // Since when as many run as may, and since when it is fewer again.
  let fullSince = null;
  let fewerSince = null;
  let countedAt = now();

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

  // Adds up, for each that runs, how many ran while it did. Called before that changes.
  const count = () => {
    const at = now();
    for (const r of running) r.area += running.size * (at - countedAt);
    countedAt = at;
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

  // At 1 there is nothing to lower, but it doesn't go up again under the same pressure. noGain: that was measured, so it waits longer.
  const stepDown = (why, noGain = false) => {
    if (!auto) return null;
    cooldownUntil = now() + cooldownMs;
    if (limit <= 1) return null;
    const times = (held.get(limit)?.times ?? 0) + 1;
    const ms = Math.min(noGain ? GAIN_WAIT_MAX_MS : LOAD_WAIT_MAX_MS, cooldownMs * (noGain ? GAIN_WAIT_FIRST : 1) * 2 ** (times - 1));
    held.set(limit, { times, until: now() + ms });
    save();
    const wait = noGain || times > 1 ? `; ${limit} not tried again for ${Math.round(ms / 60_000)} min` : '';
    return setLimit(limit - 1, `lowered when ${why}${wait}`);
  };

  const checkLoad = () => {
    const load = readLoad();
    return overloaded(load) ? stepDown(loadWas(load, cpus)) : null;
  };

  // Whether one more than the limit may run, as things are now. Up to 2 at once it doesn't wait for the load of the first (see the measurement).
  const mayGrow = (load) => {
    if (!auto || limit >= cap || now() < cooldownUntil || oneAlone() || !hasRoom(load)) return false;
    if (measuring || now() < (held.get(limit + 1)?.until ?? 0)) return false;
    return limit === 1 || (running.size >= limit && now() - fullSince >= cooldownMs);
  };
  const stepUp = (why, load) => {
    const basis = (verdicts.has(limit + 1) && `last time, ${verdicts.get(limit + 1)}`) || 'not yet measured whether that gets more done';
    return setLimit(limit + 1, `raised when ${why}${load > 0 ? ` and ${loadWas(load, cpus)}` : ''}; ${basis}`);
  };

  // The durations of one check at `n` at once that are new enough to go by.
  const fresh = (key, n) => (samples.get(key)?.get(n) ?? []).filter(([, at]) => now() - at <= FRESH_MS).map(([ms]) => ms);
  const sure = (key, n) => fresh(key, n).length >= SURE_SAMPLES;

  const keep = (key, n, ms) => {
    const levels = samples.get(key) ?? new Map();
    // Back to the end, so that the checks that haven't run for longest are dropped first.
    samples.delete(key);
    samples.set(key, levels);
    levels.set(n, [...(levels.get(n) ?? []), [ms, now()]].slice(-SAMPLES_KEEP));
  };

  // Compares what a job's checks took with `ran` at once to what they took with one fewer. Only a check that passed ran to its end: one that
  // failed or was cut off says nothing about how long it takes. The job's checks count together, so a very short one doesn't decide. Each run
  // is judged by itself, so a slow round isn't held against the ones after it. `full`: that many ran for most of its time. The checks of a
  // merge, and of a lead's round, run alone, so they count as one at a time.
  const judgeRun = ({ job, alone, peakActive: ran }, full, result) => {
    // A merge that rests on an earlier run ran no check, so it isn't one of the runs that a measurement waits for.
    if (!CHECKS.includes(job?.kind) || !result?.checks?.length) return null;
    const passed = result.checks.filter((c) => c?.passed === true && c.duration_ms > 0).map((c) => ({ key: `${job.project}:${c.name}`, name: c.name, ms: c.duration_ms }));
    // Nor is one that had to run alone, when more at once are to be measured: it couldn't have been one of those.
    if (measuring && ran <= measuring.level && !(alone && measuring.level > 1) && (--measuring.runs <= 0 || passed.some((c) => measuring.keys.includes(c.key)))) {
      // After this run's durations are in.
      for (const c of passed) if (full) keep(c.key, ran, c.ms);
      if (measuring.runs <= 0 || measuring.keys.every((key) => sure(key, measuring.level))) measuring = null;
      save();
      return null;
    }
    if (!passed.length || !full) return null;
    for (const c of passed) keep(c.key, ran, c.ms);
    save();
    const fewer = ran - 1;
    // Nothing to compare to, or a round that began before the number was last lowered.
    if (!fewer || ran > limit) return null;
    const known = passed.filter((c) => sure(c.key, fewer));
    if (!known.length) {
      // With nothing waiting, checks run by themselves often enough anyway.
      if (!waiting || measuring) return null;
      measuring = { level: fewer, keys: passed.map((c) => c.key), runs: MEASURE_RUNS };
      cooldownUntil = now() + cooldownMs;
      return setLimit(fewer, `lowered to measure how long ${passed[0].name} takes with ${fewer} at a time, to see whether ${ran} get more done`);
    }
    const took = known.reduce((sum, c) => sum + c.ms, 0);
    const before = known.reduce((sum, c) => sum + median(fresh(c.key, fewer)), 0);
    const gain = (ran * before) / (fewer * took);
    const names = known.length === 1 ? known[0].name : `${known.length} checks`;
    const verdict = `${ran} at once got ${gain.toFixed(1)} times as many checks done per minute as ${fewer} (${names}: ${seconds(took)} each, ${seconds(before)} with ${fewer})`;
    const news = !verdicts.has(ran) || held.has(ran);
    verdicts.set(ran, verdict);
    if (gain < minGain) {
      const change = stepDown(verdict, true);
      save();
      return change;
    }
    held.delete(ran);
    save();
    if (limit !== ran) return null;
    reason = `kept: ${verdict}`;
    return news ? { from: limit, to: limit, reason } : null;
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
      save();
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
      count();
      const token = { job, alone, peakActive: running.size + 1, from: countedAt, area: 0 };
      running.add(token);
      for (const r of running) r.peakActive = Math.max(r.peakActive, running.size);
      recount();
      return token;
    },
    // Records how a job finished and adjusts the limit if running more at once didn't get more done.
    onFinish(token, result) {
      count();
      running.delete(token);
      recount();
      if (!auto || result?.status === 'retry' || result?.status === 'not_here') return null;
      const ran = token.peakActive;
      const lasted = countedAt - token.from;
      const full = ran <= 1 || lasted <= 0 || token.area / lasted >= ran - 0.25;
      // Too much load comes first: the number it lowers to is then not judged by this round.
      const down = checkLoad();
      const judged = judgeRun(token, full, result);
      return down ?? judged;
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
