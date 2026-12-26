// Who gets the next place among the checks that run at once (KB-172): accepted work goes before what is submitted after it, and a fixed number
// is never exceeded. Among submissions the more urgent task goes first, and none waits for ever (KB-224).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadAgents } from '../scripts/agents.js';
import { parseBridgeArgs, runAgents } from '../scripts/loop-bridge.js';
import { parseRunnerArgs, runnerClient } from '../scripts/runner.js';
import { createPlaces, createScaler } from '../scripts/runner-scale.js';
import { startServer } from './helpers.js';
import { runnerKit, workDir } from './runner-helpers.js';

let s;
const { project, work, run, get, review, keepsGoing } = runnerKit(() => s);
before(async () => {
  s = await startServer();
});
after(async () => {
  await s.close();
  fs.rmSync(workDir, { recursive: true, force: true });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HERE = { machineId: 'this-machine' };
const jobsOf = (key) => s.app.kanban.q('SELECT * FROM runner_jobs WHERE task_id = ? ORDER BY id').all(s.app.kanban.taskRow(key).id);
// The most that ran at the same time, from lines that begin with "start" or "end".
const most = (lines) => {
  let now = 0;
  return Math.max(0, ...lines.map((l) => (now += l.startsWith('start') ? 1 : -1)));
};

test('a place: accepted work waits for the next one, what must run alone waits for nothing beside it, and the rest is handed back', async () => {
  const sc = createScaler({ fixed: 2 });
  const places = createPlaces(sc);
  const job = (kind, more) => ({ kind, project: 'APP', ...more });
  const [a, b] = [await places.take(job('verify')), await places.take(job('verify'))];
  assert.deepEqual([Boolean(a.token), Boolean(b.token), places.open], [true, true, true]);
  assert.deepEqual(await places.take(job('verify')), { why: '2 at a time, set to 2' });

  const order = [];
  const note = (name) => (got) => (order.push(name), got);
  const alone = places.take(job('verify'), { alone: true }).then(note('alone'));
  const merge = places.take(job('merge')).then(note('merge'));
  assert.equal(places.open, false);
  assert.deepEqual(await places.take(job('verify')), { why: 'others wait for one already' });
  const left = new AbortController();
  const gone = places.take(job('merge'), { signal: left.signal });
  left.abort();
  assert.deepEqual(await gone, {}, 'who is stopped waits no longer, and is in nobody\'s way');

  sc.onFinish(a.token, { status: 'passed', checks: [] });
  const merging = await merge;
  await sleep(600);
  assert.deepEqual([order, sc.active], [['merge'], 2], 'one place is free only for what may run beside others');
  sc.onFinish(b.token, { status: 'passed', checks: [] });
  sc.onFinish(merging.token, { status: 'passed', checks: [] });
  const by = await alone;
  assert.deepEqual([by.token.alone, sc.active, places.open], [true, 1, true]);
  assert.deepEqual(await places.take(job('verify')), { why: 'one of them has to run alone' });
});

// Work that is accepted and has to run its checks again, since the base branch has moved. Then three submissions that come after it.
async function mergeFirst(key, r, { hold = false } = {}) {
  const m = await r.submit('m');
  r.letGo('m', ...(hold ? [] : ['merge m', 'a', 'b', 'c']));
  await run(key, s, HERE);
  r.repo.commit({ 'other.txt': 'landed in between\n' }, 'other');
  assert.equal((await review(m.key, 'accept')).status, 200);
  r.forget();
  const later = [];
  for (const id of ['a', 'b', 'c']) later.push(await r.submit(id));
  return { m: m.key, later: later.map((t) => t.key) };
}
// Each check runs until it is let go, so whatever else is started has the time to show itself.
async function onlyOne(r) {
  await r.until('a check', () => r.said().length > 0);
  await sleep(2500);
  assert.deepEqual(r.said(), ['start merge m']);
  r.letGo('merge m', 'a', 'b', 'c');
}
const allPassed = async (keys) => (await Promise.all(keys.map((k) => get(k)))).every((t) => t.verification.state === 'passed');

for (const [name, key, scaler] of [
  ['one at a time, fixed', 'FIRSTA', () => createScaler({ fixed: 1 })],
  ['one at a time, by itself', 'FIRSTB', () => createScaler({ cpus: 10, max: 1, loadavg: () => 5 })],
  ['a busy computer', 'FIRSTC', () => createScaler({ cpus: 10, max: 3, loadavg: () => 60 })],
]) {
  test(`accepted work whose base has moved lands before the submissions queued after it: ${name}`, async () => {
    const r = await keepsGoing(key, scaler(), { settings: { merge_queue: true }, ...HERE });
    const { m, later } = await mergeFirst(key, r);
    r.start();
    try {
      await r.until('the pass of all three', () => allPassed(later));
      assert.equal((await get(m)).status, 'done');
      const said = r.said();
      assert.deepEqual(said.slice(0, 2), ['start merge m', 'end merge m'], said.join('\n'));
      assert.equal(most(said), 1);
      assert.doesNotMatch(r.log.join('\n'), /No room/);
    } finally {
      await r.end();
    }
  });
}

test('accepted work that comes while there is no place for it gets the next one, before what is submitted meanwhile', async () => {
  let load = 5;
  const r = await keepsGoing('NEXT', createScaler({ cpus: 10, max: 3, loadavg: () => load }), { settings: { merge_queue: true }, ...HERE });
  const m = await r.submit('m');
  r.letGo('m');
  await run('NEXT', s, HERE);
  r.repo.commit({ 'other.txt': 'landed in between\n' }, 'other');
  r.forget();
  r.start();
  try {
    await r.submit('a');
    await r.started('a');
    await r.waits();
    load = 60;
    assert.equal((await review(m.key, 'accept')).status, 200);
    const merge = () => jobsOf(m.key).find((j) => j.kind === 'merge');
    await r.until('the claim of the merge', () => merge().status === 'running');
    const b = await r.submit('b');
    await sleep(500);
    assert.deepEqual(r.said(), ['start a'], r.log.join('\n'));
    r.letGo('a', 'b', 'merge m');
    await r.until('the pass of b', () => allPassed([b.key]));
    assert.deepEqual(r.said(), ['start a', 'end a', 'start merge m', 'end merge m', 'start b', 'end b'], r.log.join('\n'));
    assert.equal((await get(m.key)).status, 'done');
  } finally {
    await r.end();
  }
});

test('a runner that is stopped while accepted work waits for a place puts it back, as if it had never been taken', async () => {
  let load = 5;
  const r = await keepsGoing('STOPW', createScaler({ cpus: 10, max: 3, loadavg: () => load }), { settings: { merge_queue: true }, ...HERE });
  const m = await r.submit('m');
  r.letGo('m');
  await run('STOPW', s, HERE);
  r.start();
  await r.submit('a');
  await r.started('a');
  await r.waits();
  load = 60;
  assert.equal((await review(m.key, 'accept')).status, 200);
  const merge = () => jobsOf(m.key).find((j) => j.kind === 'merge');
  await r.until('the claim of the merge', () => merge().status === 'running');
  await sleep(300);
  await r.stop();
  assert.deepEqual([merge().status, merge().attempts], ['queued', 0], r.log.join('\n'));
  assert.equal(r.said().includes('start merge m'), false);
});

test('a merge that has to run its checks waits until nothing runs beside it, also where there is room, and nothing starts beside it', async () => {
  const r = await keepsGoing('ALONE', createScaler({ cpus: 10, max: 3, loadavg: () => 5 }), { settings: { merge_queue: true }, ...HERE });
  const m = await r.submit('m');
  r.letGo('m');
  await run('ALONE', s, HERE);
  r.repo.commit({ 'other.txt': 'landed in between\n' }, 'other');
  r.forget();
  r.start();
  try {
    await r.submit('a');
    await r.started('a');
    assert.equal((await review(m.key, 'accept')).status, 200);
    const merge = () => jobsOf(m.key).find((j) => j.kind === 'merge');
    await r.until('the claim of the merge', () => merge().status === 'running');
    await sleep(500);
    assert.deepEqual(r.said(), ['start a'], r.log.join('\n'));
    r.letGo('a');
    await r.started('merge m');
    const b = await r.submit('b');
    await sleep(500);
    assert.deepEqual(r.said(), ['start a', 'end a', 'start merge m'], r.log.join('\n'));
    r.letGo('merge m', 'b');
    await r.until('the pass of b', () => allPassed([b.key]));
    assert.equal((await get(m.key)).status, 'done');
    assert.equal(JSON.parse(merge().result).most_at_once, 1);
  } finally {
    await r.end();
  }
});

for (const [key, what, settings] of [
  ['HELD', 'a merge that waits', {}],
  ['HELDB', 'a batch of merges that all wait', { merge_batch_size: 2 }],
]) {
  test(`${what} for a person is tried again beside the checks that run, and keeps nobody waiting`, async () => {
    const r = await keepsGoing(key, createScaler({ cpus: 10, max: 3, loadavg: () => 5 }), { settings: { merge_queue: true, ...settings }, waitSeconds: 1 });
    r.repo.commit({ 'id.txt': 'n\n' }, 'What the other one keeps');
    const tasks = [await r.submit('m')];
    if (settings.merge_batch_size) tasks.push(await work(r.repo, key, { 'n.txt': 'n\n' }));
    r.letGo('m', 'n', 'merge m', 'merge n');
    await run(key, s);
    const mine = ['id.txt', 'n.txt'].map((f) => path.join(r.repo.dir, f));
    for (const f of mine) fs.writeFileSync(f, 'mine\n');
    const merges = () => tasks.map((t) => jobsOf(t.key).find((j) => j.kind === 'merge'));
    const isHeld = () => merges().every((m) => m.status === 'queued' && m.not_before !== null);
    r.start();
    try {
      for (const t of tasks) assert.equal((await review(t.key, 'accept')).status, 200);
      await r.until('the merges being held', isHeld);
      await r.submit('a');
      await r.started('a');
      r.offerNow();
      assert.equal(isHeld(), false);
      await r.until('another try', isHeld);
      assert.equal(r.said().includes('end a'), false, 'a still runs');
      r.repo.git('checkout', '-q', '--', 'id.txt');
      fs.rmSync(mine[1]);
      r.letGo('a');
      r.offerNow();
      await r.until('the merges', async () => (await Promise.all(tasks.map((t) => get(t.key)))).every((t) => t.status === 'done'));
      assert.equal(r.log.some((l) => l.includes('batch of 2: ')), tasks.length > 1);
    } finally {
      await r.end();
    }
  });
}

for (const [key, when] of [
  ['BACKW', 'waits until it can run alone'],
  ['BACKR', 'runs its checks'],
]) {
  test(`accepted work that is taken back while its merge ${when} does not land`, async () => {
    const waits = key === 'BACKW';
    const r = await keepsGoing(key, createScaler({ cpus: 10, max: 3, loadavg: () => 5 }), { settings: { merge_queue: true }, ...HERE });
    const m = await r.submit('m');
    r.letGo('m');
    await run(key, s, HERE);
    r.repo.commit({ 'other.txt': 'landed in between\n' }, 'other');
    const base = r.repo.git('rev-parse', 'main');
    r.forget();
    r.start();
    const merge = () => jobsOf(m.key).find((j) => j.kind === 'merge');
    try {
      if (waits) {
        await r.submit('a');
        await r.started('a');
      }
      assert.equal((await review(m.key, 'accept')).status, 200);
      await r.until('the claim of the merge', () => merge().status === 'running');
      if (waits) await sleep(500);
      else await r.started('merge m');
      assert.equal(r.said().includes('start merge m'), !waits, r.log.join('\n'));
      assert.equal((await s.director('PATCH', `/api/tasks/${m.key}`, { status: 'todo' })).status, 200);
      r.letGo('all');
      await r.until('the end of the merge', () => r.log.some((l) => l.startsWith(`${m.key}: dropped`)));
      assert.equal((await get(m.key)).status, 'todo');
      assert.equal(merge().status, 'cancelled');
      assert.equal(r.repo.git('rev-parse', 'main'), base, 'nothing landed');
    } finally {
      await r.end();
    }
  });
}

test('a fixed number of 1 is never exceeded, by a merge that may rest on an earlier run either', async () => {
  // As typed: npm run runner -- --concurrency 1.
  const { concurrency } = parseRunnerArgs(['--concurrency', '1'], {}, {});
  assert.equal(concurrency, 1);
  const r = await keepsGoing('FIXRUN', null, { settings: { merge_queue: true }, ...HERE, concurrency });
  const { m, later } = await mergeFirst('FIXRUN', r, { hold: true });
  r.start();
  try {
    await onlyOne(r);
    await r.until('the pass of all three', () => allPassed(later));
    assert.equal((await get(m)).status, 'done');
    assert.equal(most(r.said()), 1, r.said().join('\n'));
  } finally {
    await r.end();
  }

  // npm run loop -- FIXLOOP --checks 1.
  const l = await keepsGoing('FIXLOOP', null, { settings: { merge_queue: true }, ...HERE });
  const loop = await mergeFirst('FIXLOOP', l, { hold: true });
  await s.call('POST', '/api/projects/FIXLOOP/loop/start', { goal: 'g', participants: ['zed', 'yan'] });
  const file = path.join(workDir, 'fixloop-agents.json');
  fs.writeFileSync(file, JSON.stringify({ agents: { zed: { bin: process.execPath, headless: ['-v', '{prompt}'], provider: 'zed' } } }));
  // The one that checked the work before the merge has just stopped, and would count for a while.
  s.app.kanban.q("UPDATE runners SET last_seen_at = '2020-01-01T00:00:00.000Z'").run();
  const stop = new AbortController();
  const log = [];
  const bridge = runAgents(
    { ...parseBridgeArgs(['FIXLOOP', '--agents', 'zed', '--checks', '1'], {}), url: s.base, waitSeconds: 0, repo: l.repo.dir, runnerLookMs: 30, runner: { workDir, checkTimeoutMinutes: 1, waitSeconds: 1, name: 'runner', ...HERE } },
    { agents: loadAgents({ file }), signal: stop.signal, retryMs: 20, log: (tag, line) => log.push(`${tag}: ${line}`), deps: { sleep: () => sleep(20) } },
  );
  try {
    await onlyOne(l);
    await l.until('the pass of all three', () => allPassed(loop.later));
  } finally {
    l.letGo('all');
    await s.call('POST', '/api/projects/FIXLOOP/loop/stop', {});
    stop.abort();
    await bridge;
  }
  assert.match(log.join('\n'), /checks at once: fixed at 1/);
  assert.equal((await get(loop.m)).status, 'done');
  assert.equal(most(l.said()), 1, l.said().join('\n'));
});

test('a batch of merges takes a place like any other job: a fixed number of 1 holds, and it goes before what was submitted after it', async () => {
  const notes = path.join(fs.mkdtempSync(path.join(workDir, 'batch-')), 'ran');
  const command = `kind=$(basename "$PWD" | cut -d- -f1); echo "start $kind" >> '${notes}'; sleep 0.4; echo "end $kind" >> '${notes}'`;
  const repo = await project('FIXB', { merge_queue: true, merge_batch_size: 3, checks: [{ name: 'test', command, required: true }] });
  const accepted = [];
  for (const id of ['a', 'b', 'c']) accepted.push(await work(repo, 'FIXB', { [`${id}.txt`]: id }));
  await run('FIXB', s, { ...HERE, concurrency: 1 });
  for (const { key } of accepted) assert.equal((await review(key, 'accept')).status, 200);
  const later = [];
  for (const id of ['d', 'e']) later.push(await work(repo, 'FIXB', { [`${id}.txt`]: id }));
  fs.writeFileSync(notes, '');
  // The first of the batch rests on its earlier run, so the checks run on the two others.
  const log = (await run('FIXB', s, { ...HERE, concurrency: 1 })).join('\n');
  assert.deepEqual(fs.readFileSync(notes, 'utf8').split('\n').filter(Boolean), ['start merge', 'end merge', 'start verify', 'end verify', 'start verify', 'end verify'], log);
  assert.doesNotMatch(log, /No room/);
  for (const { key } of accepted) assert.equal((await get(key)).status, 'done');
  assert.equal(await allPassed(later.map((t) => t.key)), true);
});

// Three accepted tasks that a runner takes as one batch, while a check of another project keeps the place beside it. Each task has a file of its own.
// All may rest on an earlier run when they are claimed; moved: the base branch has moved since, so none can. Merges say "start merge m".
async function batchOf(key, { fixed = 2, moved = true, lint = false, ...opts } = {}) {
  const scaler = createScaler({ fixed });
  const r = await keepsGoing(key, scaler, { settings: { merge_queue: true, merge_batch_size: 3 }, ...HERE, ...opts });
  if (lint) {
    const { checks } = (await s.call('GET', `/api/projects/${key}`)).body;
    assert.equal((await s.director('PATCH', `/api/projects/${key}`, { checks: [...checks, { name: 'lint', command: 'true', required: true }] })).status, 200);
  }
  r.repo.commit({ 'id.txt': 'm\n' }, 'start');
  const tasks = [];
  for (const id of ['x', 'y', 'z']) tasks.push(await work(r.repo, key, { [`${id}.txt`]: `${id}\n` }));
  r.letGo('m');
  await run(key, s, { ...HERE, concurrency: 1 });
  if (moved) r.repo.commit({ 'other.txt': 'landed in between\n' }, 'other');
  const base = r.repo.git('rev-parse', 'main');
  for (const t of tasks) assert.equal((await review(t.key, 'accept')).status, 200);
  r.forget();
  const other = scaler.onStart({ kind: 'verify', project: 'OTHER' });
  const merges = () => tasks.map((t) => jobsOf(t.key).find((j) => j.kind === 'merge'));
  return {
    ...r,
    tasks,
    base,
    merges,
    alone: () => scaler.onFinish(other, { status: 'passed', checks: [] }),
    // Claimed, and waiting for a place. stacked: it had one, has put the three on top of each other, and now waits until nothing runs beside it.
    waiting: async (stacked) => {
      await r.until('the claim of all three', () => merges().every((j) => j.status === 'running'));
      if (stacked) await r.until('the stack', () => r.log.some((l) => / batch of 3: /.test(l) && !/merging/.test(l)));
      await sleep(500);
      assert.deepEqual(r.said(), [], r.log.join('\n'));
    },
    statuses: () => Promise.all(tasks.map(async (t) => (await get(t.key)).status)),
    landed: () => r.repo.git('log', '--reverse', '--first-parent', '--format=%P', `${base}..main`).split('\n').filter(Boolean).map((l) => l.split(' ')[1]),
  };
}

test('a batch of merges runs its checks once nothing runs beside it, and nothing starts beside it, also when each might have rested on an earlier run', async () => {
  const r = await batchOf('ALONEB');
  r.start();
  try {
    await r.waiting(true);
    r.alone();
    await r.started('merge m');
    const b = await r.submit('b');
    await sleep(500);
    assert.deepEqual(r.said(), ['start merge m'], r.log.join('\n'));
    r.letGo('merge m', 'b');
    await r.until('the pass of b', () => allPassed([b.key]));
    assert.deepEqual(await r.statuses(), ['done', 'done', 'done']);
    assert.deepEqual(r.said(), ['start merge m', 'end merge m', 'start b', 'end b']);
    assert.deepEqual(r.merges().map((j) => JSON.parse(j.result).most_at_once), [1, 1, 1]);
  } finally {
    await r.end();
  }
});

// back: which of the three is taken back. runs: how often the checks run then.
for (const [when, key, { back = 1, opts, runs = 2, ...at }] of [
  ['waits until it can run alone', 'BACKBW', { waits: true, opts: { heartbeatMs: 50 }, runs: 1 }],
  ['runs its checks, which stop at once', 'BACKBR', { cut: true, opts: { heartbeatMs: 50 } }],
  ['runs the first of two checks', 'BACKBF', { cut: true, opts: { heartbeatMs: 50, lint: true } }],
  ['is about to land', 'BACKBL', {}],
  ['is about to land without running checks', 'BACKBP', { back: 0, waits: true, opts: { fixed: 1, moved: false }, runs: 1 }],
]) {
  test(`accepted work that is taken back while its batch ${when} does not land, and the others do`, async () => {
    const r = await batchOf(key, opts);
    const gone = r.tasks[back];
    const others = r.tasks.filter((t) => t !== gone);
    const dropped = () => r.log.filter((l) => l.startsWith(`${gone.key}: dropped`)).length;
    if (!at.waits) r.alone();
    r.start();
    try {
      if (at.waits) await r.waiting(opts.fixed !== 1);
      else await r.started('merge m');
      assert.equal((await s.director('PATCH', `/api/tasks/${gone.key}`, { status: 'todo' })).status, 200);
      if (opts?.heartbeatMs) await r.until('the word of it', () => dropped() === 1);
      if (at.waits) r.alone();
      // Nothing let the first run go on, so it was ended.
      if (at.cut) await r.until('the second run', () => r.said().length === 2);
      assert.equal(r.said().includes('end merge m'), false);
      r.letGo('merge m');
      await r.until('the end of the batch', () => r.merges().every((j) => j.status !== 'running'));
      const log = r.log.join('\n');
      assert.deepEqual(r.merges().map((j) => j.status), r.tasks.map((t) => (t === gone ? 'cancelled' : 'passed')), log);
      assert.deepEqual(await r.statuses(), r.tasks.map((t) => (t === gone ? 'todo' : 'done')), log);
      assert.deepEqual(r.landed(), others.map((t) => t.commit), log);
      assert.equal(r.said().filter((l) => l === 'start merge m').length, runs, log);
      assert.equal(dropped(), 1, log);
    } finally {
      await r.end();
    }
  });
}

for (const [name, key, fixed] of [
  ['while it waits for a place', 'STOPB', 1],
  ['while it waits until it can run alone', 'STOPC', 2],
]) {
  test(`a runner that is stopped puts a whole batch back, as if it had never been taken: ${name}`, async () => {
    const r = await batchOf(key, { fixed });
    r.start();
    try {
      await r.waiting(fixed === 2);
      await r.stop();
      assert.deepEqual(r.merges().map((j) => [j.status, j.attempts]), Array(3).fill(['queued', 0]), r.log.join('\n'));
      assert.deepEqual(r.said(), []);
      assert.deepEqual(await r.statuses(), ['review', 'review', 'review']);
      assert.deepEqual(r.landed(), []);
    } finally {
      await r.end();
    }
  });
}

// The order in which submissions are checked. later: so much time goes by for what waits. next: what the runner gets now; it passes.
async function queueOf(key, settings = {}) {
  const repo = await project(key, settings);
  const sha = repo.git('rev-parse', 'main');
  const client = runnerClient({ url: s.base, projects: [key], name: 'runner' });
  const names = new Map();
  let n = 0;
  return {
    submit: async (name, priority) => {
      const t = await work(repo, key, { [`f${++n}.txt`]: name }, { priority });
      names.set(t.key, name);
      return t;
    },
    later: (minutes) => {
      const waits = s.app.kanban.q("SELECT j.id, j.created_at FROM runner_jobs j JOIN projects p ON p.id = j.project_id WHERE p.key = ? AND j.status = 'queued'").all(key);
      for (const j of waits) s.app.kanban.q('UPDATE runner_jobs SET created_at = ? WHERE id = ?').run(new Date(Date.parse(j.created_at) - minutes * 60_000).toISOString(), j.id);
    },
    next: async () => {
      const job = await client.claim(0);
      if (!job) return null;
      await client.finish(job.id, { status: 'passed', lease: job.lease, ...(job.kind === 'merge' && { merged_sha: sha }), checks: job.checks.map((c) => ({ name: c.name, passed: true, exit_code: 0, duration_ms: 5, output_tail: '' })) });
      return `${job.kind === 'verify' ? '' : `${job.kind} `}${names.get(job.task?.key) ?? ''}`.trim();
    },
  };
}

test('of the submissions that wait, the one of the most urgent task is checked first, and the older one among equals', async () => {
  const r = await keepsGoing('URGENT', createScaler({ fixed: 1 }));
  for (const [id, priority] of [['a', 'low'], ['b', 'medium'], ['c', 'high'], ['d', 'urgent'], ['e', 'medium'], ['f', 'urgent']]) await r.submit(id, { priority });
  r.letGo('all');
  r.start();
  try {
    await r.until('all six checks', () => r.said().length === 12);
    assert.deepEqual(r.said().filter((l) => l.startsWith('start')), ['d', 'f', 'c', 'b', 'e', 'a'].map((id) => `start ${id}`));
  } finally {
    await r.end();
  }
});

test('the priority that counts is the one the task has now, and a check of the base branch goes as a task of medium priority', async () => {
  const q = await queueOf('NOWPRIO');
  await q.submit('d', 'low');
  const { kanban } = s.app;
  kanban.tx(() => kanban.jobs.requestBase(kanban.projectRow('NOWPRIO').id, 'ann'));
  await q.submit('c', 'medium');
  await q.submit('b', 'high');
  const a = await q.submit('a', 'low');
  assert.equal((await s.director('PATCH', `/api/tasks/${a.key}`, { priority: 'urgent' })).status, 200);
  const order = [];
  for (let i = 0; i < 5; i++) order.push(await q.next());
  assert.deepEqual(order, ['a', 'b', 'base', 'c', 'd']);
});

test('a submission of low priority gets its turn although more urgent ones keep coming', async () => {
  const q = await queueOf('KEEPSON');
  await q.submit('low', 'low');
  const order = [];
  // Each hour brings two urgent ones, and the runner gets through one.
  for (let hour = 0; !order.includes('low') && hour < 12; hour++) {
    for (const id of ['a', 'b']) await q.submit(`${id}${hour}`, 'urgent');
    order.push(await q.next());
    await q.later(60);
  }
  // Those of the first three hours go before it, and no later one does.
  assert.deepEqual(order, ['a0', 'b0', 'a1', 'b1', 'a2', 'b2', 'low']);
});

test('one level of priority is worth an hour of waiting, and the time in which the computer slept does not count', async () => {
  const { kanban } = s.app;
  const q = await queueOf('ANHOUR');
  await q.submit('old', 'medium');
  await q.later(55);
  await q.submit('new', 'high');
  assert.deepEqual([await q.next(), await q.next()], ['new', 'old']);

  await q.submit('old', 'medium');
  await q.later(65);
  await q.submit('new', 'high');
  assert.deepEqual([await q.next(), await q.next()], ['old', 'new']);

  await q.submit('evening', 'medium');
  await q.later(600);
  const nap = { from: Date.now() - 599 * 60_000, to: Date.now() - 60_000 };
  kanban.awake.naps.push(nap);
  try {
    await q.submit('morning', 'high');
    assert.deepEqual([await q.next(), await q.next()], ['morning', 'evening']);
  } finally {
    kanban.awake.naps.splice(kanban.awake.naps.indexOf(nap), 1);
  }
});

test('accepted work goes before an urgent submission, whatever its own priority, and in the order in which it was accepted', async () => {
  const q = await queueOf('ACCEPT', { merge_queue: true });
  const [a, b] = [await q.submit('a', 'low'), await q.submit('b', 'urgent')];
  assert.deepEqual([await q.next(), await q.next()], ['b', 'a']);
  await q.submit('c', 'urgent');
  await q.later(600);
  for (const t of [a, b]) assert.equal((await review(t.key, 'accept')).status, 200);
  assert.deepEqual([await q.next(), await q.next(), await q.next()], ['merge a', 'merge b', 'c']);
});
