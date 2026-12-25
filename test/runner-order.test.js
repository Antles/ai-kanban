// Who gets the next place among the checks that run at once (KB-172): accepted work goes before what is submitted after it, and a fixed number
// is never exceeded.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadAgents } from '../scripts/agents.js';
import { parseBridgeArgs, runAgents } from '../scripts/loop-bridge.js';
import { parseRunnerArgs } from '../scripts/runner.js';
import { createPlaces, createScaler } from '../scripts/runner-scale.js';
import { startServer } from './helpers.js';
import { runnerKit, workDir } from './runner-helpers.js';

let s;
const { run, get, review, keepsGoing } = runnerKit(() => s);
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
