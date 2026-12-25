// Adaptive concurrency for the host runner (KB-154): scales up when jobs wait and the computer has
// room, scales down under load, slowdown, or flaky reruns, reports count + reason in the log and on
// the board, keeps merges one at a time per branch, and isolates concurrent checkouts.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer } from './helpers.js';
import { runnerKit, workDir } from './runner-helpers.js';
import { loadAgents } from '../scripts/agents.js';
import { parseLeadArgs } from '../scripts/lead.js';
import { parseBridgeArgs, runAgents } from '../scripts/loop-bridge.js';
import { parseRunnerArgs, runJob, runRunner, runnerClient } from '../scripts/runner.js';
import { createScaler, DOWN_LOAD_PER_CPU, UP_LOAD_PER_CPU } from '../scripts/runner-scale.js';
import { runnerDoes } from '../public/activity.js';
import { esc } from '../public/markdown.js';

let s;
const { project, run, get, work, review } = runnerKit(() => s);
before(async () => {
  s = await startServer();
});
after(async () => {
  await s.close();
  fs.rmSync(workDir, { recursive: true, force: true });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('CLI defaults to automatic checks at once, with optional --concurrency / --checks override', () => {
  assert.equal(parseRunnerArgs([], {}, {}).concurrency, null);
  assert.equal(parseRunnerArgs(['--concurrency', '3'], {}, {}).concurrency, 3);
  assert.equal(parseRunnerArgs(['--concurrency', 'auto'], {}, {}).concurrency, null);

  assert.equal(parseBridgeArgs(['APP', '--agents', 'claude'], {}).checks ?? null, null);
  assert.equal(parseBridgeArgs(['APP', '--agents', 'claude', '--checks', '2'], {}).checks, 2);
  assert.equal(parseBridgeArgs(['APP', '--agents', 'claude', '--checks', 'auto'], {}).checks, null);
  assert.throws(() => parseBridgeArgs(['APP', '--agents', 'claude', '--checks', '0'], {}), /1 to 8/);

  assert.deepEqual(parseLeadArgs(['.', '--checks', '2'], {}).bridge, ['--checks', '2']);
});

test('scaler grows when jobs wait and load has room, and shrinks on load, slowdown, or flake', () => {
  let now = 1_000;
  let load = 10; // 1.0/CPU on 10 CPUs
  const sc = createScaler({ cpus: 10, max: 3, loadavg: () => load, now: () => now, cooldownMs: 60_000 });

  assert.equal(sc.auto, true);
  assert.equal(sc.limit, 1);

  // Room + waiting -> scales up
  const up1 = sc.onQueue(2);
  assert.deepEqual([up1.from, up1.to], [1, 2]);
  assert.equal(up1.reason, 'raised when 2 were waiting and the load was 10.0 on 10 CPUs');

  // Load above DOWN_LOAD_PER_CPU -> scales down and cools down
  load = (DOWN_LOAD_PER_CPU + 0.5) * 10;
  const down1 = sc.checkLoad();
  assert.deepEqual([down1.from, down1.to], [2, 1]);
  assert.equal(down1.reason, 'lowered when the load was 50.0 on 10 CPUs');

  // Even after load recovers, cooldown prevents immediate oscillation
  load = 5;
  assert.equal(sc.onQueue(2), null);
  now += 61_000;
  const up2 = sc.onQueue(2);
  assert.deepEqual([up2.from, up2.to], [1, 2]);

  // Solo baseline, then side-by-side slowdown > MAX_SLOWDOWN -> scales down
  const soloJob = { kind: 'verify', project: 'APP' };
  const t0 = sc.onStart(soloJob);
  assert.equal(sc.onFinish(t0, { status: 'passed', checks: [{ name: 'test', passed: true, duration_ms: 1000 }] }), null);

  const t1 = sc.onStart(soloJob);
  const t2 = sc.onStart(soloJob); // overlaps t1 -> both get peakActive === 2
  const slow = sc.onFinish(t1, { status: 'passed', checks: [{ name: 'test', passed: true, duration_ms: 2100 }] });
  assert.deepEqual([slow.from, slow.to], [2, 1]);
  assert.equal(slow.reason, 'lowered when test took 2.1 times as long side by side as alone');
  sc.onFinish(t2, { status: 'passed', checks: [{ name: 'test', passed: true, duration_ms: 2100 }] });

  // Recover after cooldown, then side-by-side failure that passes on rerun -> scales down immediately
  now += 61_000;
  assert.equal(sc.onQueue(2)?.to, 2);
  const f1 = sc.onStart(soloJob);
  const f2 = sc.onStart(soloJob);
  const flake = sc.onFinish(f1, { status: 'failed', checks: [{ name: 'test', passed: false, duration_ms: 900, rerun: { passed: true, duration_ms: 850 } }] });
  assert.deepEqual([flake.from, flake.to], [2, 1]);
  assert.match(flake.reason, /failed side by side and passed when run again/);
  sc.onFinish(f2, { status: 'passed', checks: [{ name: 'test', passed: true, duration_ms: 900 }] });

  // Genuine failure (rerun also failed) does NOT step down
  now += 61_000;
  assert.equal(sc.onQueue(2)?.to, 2);
  const r1 = sc.onStart(soloJob);
  const r2 = sc.onStart(soloJob);
  assert.equal(sc.onFinish(r1, { status: 'failed', checks: [{ name: 'test', passed: false, duration_ms: 900, rerun: { passed: false, duration_ms: 900 } }] }), null);
  sc.onFinish(r2, { status: 'passed', checks: [{ name: 'test', passed: true, duration_ms: 900 }] });

  // Windows loadavg === 0 allows scaling up
  const win = createScaler({ cpus: 4, loadavg: () => 0, now: () => now });
  assert.equal(win.onQueue(2)?.to, 2);

  // Fixed limit never changes
  const fixed = createScaler({ fixed: 2, cpus: 10, loadavg: () => 99 });
  assert.equal(fixed.auto, false);
  assert.equal(fixed.limit, 2);
  assert.equal(fixed.checkLoad(), null);
  assert.equal(fixed.onQueue(5), null);
  assert.equal(fixed.canScout(0), false);
});

test('scaler blocks scaling up above UP_LOAD_PER_CPU and supports scouting when room exists', () => {
  let load = (UP_LOAD_PER_CPU + 0.2) * 10;
  const sc = createScaler({ cpus: 10, max: 3, loadavg: () => load });
  assert.equal(sc.onQueue(3), null, 'above UP_LOAD_PER_CPU, do not grow');
  const t1 = sc.onStart({ kind: 'verify', project: 'APP' });
  assert.equal(sc.canScout(0), false, 'no scout when load has no room');
  load = (UP_LOAD_PER_CPU - 0.5) * 10;
  assert.equal(sc.canScout(0), true, 'scout allowed when load has room');
  const place = sc.admit();
  assert.equal(place.ok, true);
  assert.deepEqual([place.change.from, place.change.to], [1, 2]);
  sc.onFinish(t1, { status: 'passed', checks: [] });
});

// What a check took, as the runner hands it to the scaler.
const took = (ms, more = {}) => ({ status: more.passed === false ? 'failed' : 'passed', checks: [{ name: 'test', passed: true, duration_ms: ms, ...more }] });
// One round of checks that all run at the same time, each with its result. Returns what each end changed.
function round(sc, results, kind = 'verify') {
  const tokens = results.map(() => sc.onStart({ kind, project: 'APP' }));
  return tokens.map((t, i) => sc.onFinish(t, results[i]));
}

test('only a check that passed says how long it takes, also one of a merge, and a slow round is not held against later ones', () => {
  let now = 1_000;
  const at2 = () => {
    const sc = createScaler({ cpus: 10, max: 3, loadavg: () => 10, now: () => now });
    return { sc, up: () => ((now += 61_000), sc.limit === 1 && assert.equal(sc.onQueue(2)?.to, 2)) };
  };

  // Failed after 3 s, or was cut off: no baseline, so checks that take their usual time side by side aren't slow.
  for (const cut of [{ passed: false }, { passed: false, timed_out: true }]) {
    const { sc, up } = at2();
    round(sc, [took(3_000, cut)]);
    for (let i = 0; i < 4; i++) {
      up();
      assert.deepEqual(round(sc, [took(210_000), took(210_000)]), [null, null]);
    }
    assert.equal(sc.limit, 2);
  }
  // Nor is one that failed late slow.
  const late = at2();
  round(late.sc, [took(210_000)]);
  late.up();
  assert.deepEqual(round(late.sc, [took(900_000, { passed: false }), took(210_000)]), [null, null]);

  // Two really slow rounds lower it each time, and two at normal speed after them don't.
  const { sc, up } = at2();
  round(sc, [took(210_000)]);
  for (let i = 0; i < 2; i++) {
    up();
    const [first, second] = round(sc, [took(420_000), took(420_000)]);
    assert.deepEqual([first.from, first.to, second], [2, 1, null]);
    assert.equal(sc.onQueue(2), null, 'not up again within the cooldown');
  }
  for (let i = 0; i < 2; i++) {
    up();
    assert.deepEqual(round(sc, [took(210_000), took(210_000)]), [null, null]);
  }

  // The checks of a merge are the same commands: they count alone and side by side.
  const merges = at2();
  round(merges.sc, [took(210_000)], 'merge');
  merges.up();
  assert.match(round(merges.sc, [took(420_000), took(210_000)], 'merge')[0].reason, /test took 2\.0 times as long/);
});

test('the next step up waits until the load can show the checks that run', () => {
  let now = 1_000;
  let load = 25;
  const sc = createScaler({ cpus: 10, max: 4, loadavg: () => load, now: () => now });
  const job = { kind: 'verify', project: 'APP' };
  const start = (waiting) => {
    assert.equal(sc.admit().ok, true);
    sc.onStart(job);
    return sc.onQueue(waiting);
  };

  // Four jobs come in together.
  assert.equal(start(3).to, 2);
  now += 100;
  assert.equal(start(2), null, 'the load is from before the first check');
  now += 59_000;
  assert.equal(sc.onQueue(2), null);
  assert.equal(sc.canScout(), false);
  assert.equal(sc.admit().ok, false, 'nor for a job that comes just then');
  now += 1_000;
  assert.equal(sc.canScout(), true);
  assert.equal(sc.onQueue(2).to, 3, 'a minute with two, and there is still room');
  now += 100;
  assert.equal(start(1), null);

  // The load of three is too much: down, and not up again.
  load = 62;
  now += 60_000;
  assert.equal(sc.onQueue(1).to, 2);

  // A limit from earlier: two that begin after a quiet hour say nothing yet either.
  now = 0;
  load = 25;
  const quiet = createScaler({ cpus: 10, max: 4, loadavg: () => load, now: () => now });
  const token = quiet.onStart(job);
  assert.equal(quiet.onQueue(1).to, 2);
  const other = quiet.onStart(job);
  now += 50_000;
  // One check ends and the next takes its place: that is no break.
  quiet.onFinish(other, took(50_000));
  now += 1_000;
  const third = quiet.onStart(job);
  now += 9_000;
  assert.equal(quiet.canScout(), true);
  quiet.onFinish(token, took(60_000));
  quiet.onFinish(third, took(9_000));
  now += 3_600_000;
  quiet.onStart(job);
  assert.equal(quiet.onQueue(3), null);
  quiet.onStart(job);
  assert.equal(quiet.onQueue(2), null);
  now += 60_000;
  assert.equal(quiet.onQueue(2).to, 3);
});

test('a job that a waiting claim brings gets its place by how things are then', () => {
  let now = 1_000;
  let load = 10;
  const sc = createScaler({ cpus: 10, max: 3, loadavg: () => load, now: () => now });
  const job = { kind: 'verify', project: 'APP' };
  assert.equal(sc.admit().ok, true, 'alone, it always starts');
  const first = sc.onStart(job);

  // Limit 1, and too much load, or only not enough room.
  for (const high of [60, 35]) {
    load = high;
    assert.deepEqual(sc.admit(), { ok: false, change: null, why: `the load was ${high}.0 on 10 CPUs` });
    assert.equal(sc.limit, 1);
  }

  // Down for a check that passed when run again: a second later there is room by the load, but not yet by the clock.
  load = 10;
  now += 61_000;
  assert.equal(sc.admit().change.to, 2);
  const second = sc.onStart(job);
  assert.equal(sc.onFinish(second, took(900, { passed: false, rerun: { passed: true } })).to, 1);
  now += 1_000;
  const refused = sc.admit();
  assert.deepEqual([refused.ok, sc.limit], [false, 1]);
  assert.match(refused.why, /1 at a time, lowered when a check failed side by side/);
  now += 60_000;
  assert.equal(sc.admit().ok, true);

  // Limit 2 with one running, and too much load.
  assert.equal(sc.limit, 2);
  load = 60;
  const down = sc.admit();
  assert.deepEqual([down.ok, down.change.to], [false, 1]);
  assert.equal(sc.canStartMore(), false);
  load = 99;
  sc.onFinish(first, took(900));
  assert.equal(sc.admit().ok, true, 'alone, whatever the load');

  // Whoever fixes the number gets it.
  const fixed = createScaler({ fixed: 2, cpus: 10, loadavg: () => 99 });
  fixed.onStart(job);
  assert.deepEqual([fixed.canStartMore(), fixed.admit().ok], [true, true]);
});

// A runner that keeps going, like the one of npm run lead, so its claims wait for work. Each check runs until it is let go.
async function keepsGoing(key, scaler) {
  const dir = fs.mkdtempSync(path.join(workDir, 'going-'));
  const events = path.join(dir, 'events.log');
  fs.writeFileSync(events, '');
  const script = path.join(dir, 'check.mjs');
  fs.writeFileSync(
    script,
    `import fs from 'node:fs';
const id = fs.readFileSync('id.txt', 'utf8').trim();
const say = (what) => fs.appendFileSync(${JSON.stringify(events)}, what + ' ' + id + '\\n');
say('start');
while (!fs.existsSync(${JSON.stringify(dir)} + '/go-' + id)) await new Promise((r) => setTimeout(r, 20));
say('end');`,
  );
  const repo = await project(key, { checks: [{ name: 'test', command: `node ${script}`, required: true }] });
  const stop = new AbortController();
  const opts = { url: s.base, projects: [key], name: 'runner', workDir, checkTimeoutMinutes: 1, waitSeconds: 25, signal: stop.signal, scaler };
  const client = runnerClient(opts);
  // How many claims the board has open: those wait for a job.
  let open = 0;
  const claim = client.claim;
  client.claim = (...args) => {
    open++;
    return claim(...args).finally(() => open--);
  };
  const log = [];
  const over = runRunner(opts, { client, log: (line) => log.push(line) });
  const said = () => fs.readFileSync(events, 'utf8').trim().split('\n');
  const until = async (what, holds) => {
    for (let i = 0; i < 800; i++) {
      if (await holds()) return;
      await sleep(25);
    }
    assert.fail(`${what} didn't happen:\n${said().join('\n')}\n${log.join('\n')}`);
  };
  return {
    log,
    said,
    until,
    submit: (id) => work(repo, key, { 'id.txt': `${id}\n` }),
    letGo: (id) => fs.writeFileSync(path.join(dir, `go-${id}`), ''),
    waits: () => until('a waiting claim', async () => open === 1 && (await sleep(100), open === 1)),
    started: (id) => until(`the start of ${id}`, () => said().includes(`start ${id}`)),
    // The job came: it was started or handed back.
    answered: (task, id) => until(`an answer to ${id}`, () => said().includes(`start ${id}`) || log.some((l) => l.startsWith(`${task}: retry`))),
    // What was handed back is offered again after a few seconds. Not to wait for that here.
    offerNow: () => s.app.kanban.q("UPDATE runner_jobs SET not_before = NULL WHERE status = 'queued'").run(),
    end: async () => {
      for (const id of ['a', 'b', 'c']) fs.writeFileSync(path.join(dir, `go-${id}`), '');
      stop.abort();
      await over;
    },
  };
}

test('at limit 1, a job that comes after the load rose does not start beside the one that runs', async () => {
  let load = 5;
  const r = await keepsGoing('WAIT1', createScaler({ cpus: 10, max: 3, loadavg: () => load }));
  try {
    await r.submit('a');
    await r.started('a');
    await r.waits();
    load = 60;
    const { key } = await r.submit('b');
    await r.answered(key, 'b');
    await sleep(200);
    assert.deepEqual(r.said(), ['start a'], r.log.join('\n'));
    assert.match(r.log.join('\n'), /retry .*No room for another check beside those that run \(the load was 60\.0 on 10 CPUs\)/);
    assert.doesNotMatch(r.log.join('\n'), /checks at once: 1 -> 2/);
    assert.notEqual((await get(key)).verification.state, 'failed');

    // It isn't lost: it runs when the first is done.
    r.offerNow();
    r.letGo('a');
    r.letGo('b');
    await r.until('the pass of b', async () => (await get(key)).verification.state === 'passed');
    assert.deepEqual(r.said(), ['start a', 'end a', 'start b', 'end b']);
  } finally {
    await r.end();
  }
});

test('at limit 2, a claim that waits already does not bring a second check once the limit is 1', async () => {
  let load = 5;
  const scaler = createScaler({ cpus: 10, max: 2, loadavg: () => load });
  const r = await keepsGoing('WAIT2', scaler);
  try {
    await r.submit('a');
    await r.started('a');
    await r.waits();
    const b = await r.submit('b');
    await r.started('b');
    assert.equal(scaler.limit, 2);
    r.letGo('b');
    await r.until('the pass of b', async () => (await get(b.key)).verification.state === 'passed');
    await r.waits();

    // As a heartbeat does it.
    load = 60;
    assert.equal(scaler.checkLoad().to, 1);
    const c = await r.submit('c');
    await r.answered(c.key, 'c');
    await sleep(200);
    assert.deepEqual(r.said(), ['start a', 'start b', 'end b'], r.log.join('\n'));
    assert.match(r.log.join('\n'), new RegExp(`${c.key}: retry .*No room for another check`));

    r.offerNow();
    r.letGo('a');
    r.letGo('c');
    await r.until('the pass of c', async () => (await get(c.key)).verification.state === 'passed');
    assert.deepEqual(r.said().slice(3), ['end a', 'start c', 'end c']);
  } finally {
    await r.end();
  }
});

test('without any option, runRunner runs checks in parallel when jobs wait and room exists, and stays at 1 when loaded', async () => {
  const dir = fs.mkdtempSync(path.join(workDir, 'auto-'));
  const events = path.join(dir, 'events.log');
  const cmd = `node -e "const fs=require('fs'),id=fs.readFileSync('id.txt','utf8').trim(); fs.appendFileSync('${events}','start '+id+'\\n'); setTimeout(()=>{fs.appendFileSync('${events}','end '+id+'\\n');}, 350);"`;

  // Room exists -> runs 2 at once automatically, logs it, and reports it on the board.
  const repoUp = await project('AUTOUP', { checks: [{ name: 'test', command: cmd, required: true }] });
  const a = await work(repoUp, 'AUTOUP', { 'id.txt': 'a\n' });
  const b = await work(repoUp, 'AUTOUP', { 'id.txt': 'b\n' });
  const logUp = await run('AUTOUP', s, {
    scaler: createScaler({ cpus: 10, max: 2, loadavg: () => 5 }),
  });

  const linesUp = fs.readFileSync(events, 'utf8').trim().split('\n');
  assert.equal(linesUp.filter((l) => l.startsWith('start ')).length, 2);
  // Overlap: both starts happen before either end.
  assert.ok(linesUp.findIndex((l) => l.startsWith('end ')) >= 2, `expected overlap, got:\n${linesUp.join('\n')}`);
  assert.match(logUp.join('\n'), /checks at once: 1 -> 2 \(raised when 1 was waiting and the load was 5\.0 on 10 CPUs\)/);
  assert.equal((await get(a.key)).verification.state, 'passed');
  assert.equal((await get(b.key)).verification.state, 'passed');

  const statusUp = (await s.call('GET', '/api/projects/AUTOUP/runner')).body;
  assert.equal(statusUp.runner.at_once, 2);
  assert.equal(statusUp.runner.auto, true);
  assert.match(statusUp.runner.reason, /1 was waiting/);
  const activity = (await s.call('GET', '/api/activity?project=AUTOUP')).body;
  const scaleEvent = (activity.activity ?? activity).find((e) => e.action === 'runner_scale');
  assert.ok(scaleEvent, 'runner_scale event logged');
  assert.deepEqual([scaleEvent.detail.from, scaleEvent.detail.to], [1, 2]);
  assert.match(scaleEvent.detail.reason, /waiting/);

  // Loaded computer -> stays at 1 and runs sequentially (no overlap).
  const eventsDown = path.join(dir, 'events-down.log');
  const cmdDown = `node -e "const fs=require('fs'),id=fs.readFileSync('id.txt','utf8').trim(); fs.appendFileSync('${eventsDown}','start '+id+'\\n'); setTimeout(()=>{fs.appendFileSync('${eventsDown}','end '+id+'\\n');}, 250);"`;
  const repoDown = await project('AUTODOWN', { checks: [{ name: 'test', command: cmdDown, required: true }] });
  await work(repoDown, 'AUTODOWN', { 'id.txt': 'c\n' });
  await work(repoDown, 'AUTODOWN', { 'id.txt': 'd\n' });
  await run('AUTODOWN', s, {
    scaler: createScaler({ cpus: 10, max: 2, loadavg: () => 50 }),
  });
  const linesDown = fs.readFileSync(eventsDown, 'utf8').trim().split('\n');
  assert.ok(linesDown[0].startsWith('start ') && linesDown[1].startsWith('end '), `expected sequential, got:\n${linesDown.join('\n')}`);

  // Starts with room (scales 1 -> 2), then load spikes while running -> scales back down 2 -> 1 and runs the rest alone.
  const eventsSwing = path.join(dir, 'events-swing.log');
  let swingLoad = 4;
  const cmdSwing = `node -e "const fs=require('fs'),id=fs.readFileSync('id.txt','utf8').trim(); fs.appendFileSync('${eventsSwing}','start '+id+'\\n'); setTimeout(()=>{fs.appendFileSync('${eventsSwing}','end '+id+'\\n');}, 300);"`;
  const repoSwing = await project('AUTOSWING', { checks: [{ name: 'test', command: cmdSwing, required: true }] });
  await work(repoSwing, 'AUTOSWING', { 'id.txt': '1\n' });
  await work(repoSwing, 'AUTOSWING', { 'id.txt': '2\n' });
  await work(repoSwing, 'AUTOSWING', { 'id.txt': '3\n' });
  const swingScaler = createScaler({ cpus: 10, max: 2, loadavg: () => swingLoad });
  const timer = setInterval(() => {
    if (swingScaler.active >= 2) swingLoad = 55;
  }, 20);
  let logSwing;
  try {
    logSwing = await run('AUTOSWING', s, { scaler: swingScaler });
  } finally {
    clearInterval(timer);
  }
  assert.match(logSwing.join('\n'), /checks at once: 1 -> 2/);
  assert.match(logSwing.join('\n'), /checks at once: 2 -> 1 \(lowered when the load was 55\.0 on 10 CPUs\)/);
  const statusSwing = (await s.call('GET', '/api/projects/AUTOSWING/runner')).body;
  assert.equal(statusSwing.runner.at_once, 1);
  assert.match(statusSwing.runner.reason, /the load was 55\.0 on 10 CPUs/);
  const linesSwing = fs.readFileSync(eventsSwing, 'utf8').trim().split('\n');
  assert.equal(linesSwing.length, 6, linesSwing.join('\n'));
  assert.ok(linesSwing.slice(0, 3).filter((l) => l.startsWith('start ')).length >= 2, `first two should overlap:\n${linesSwing.join('\n')}`);
  assert.ok(linesSwing[4].startsWith('start ') && linesSwing[5].startsWith('end '), `third should run alone after drop:\n${linesSwing.join('\n')}`);
});

test('the bridge of npm run loop runs checks in parallel without any option when jobs wait and computer has room', async () => {
  const dir = fs.mkdtempSync(path.join(workDir, 'bridge-auto-'));
  const events = path.join(dir, 'events.log');
  const cmd = `node -e "const fs=require('fs'),id=fs.readFileSync('id.txt','utf8').trim(); fs.appendFileSync('${events}','start '+id+'\\n'); setTimeout(()=>{fs.appendFileSync('${events}','end '+id+'\\n');}, 350);"`;
  const repo = await project('LOOPPAR', { merge_queue: true, checks: [{ name: 'test', command: cmd, required: true }] });
  const one = await work(repo, 'LOOPPAR', { 'id.txt': '1\n' });
  const two = await work(repo, 'LOOPPAR', { 'id.txt': '2\n' });
  await s.call('POST', '/api/projects/LOOPPAR/loop/start', { goal: 'g', participants: ['zed', 'yan'] });

  const file = path.join(dir, 'agents.json');
  fs.writeFileSync(file, JSON.stringify({ agents: { zed: { bin: process.execPath, headless: ['-v', '{prompt}'], provider: 'zed' } } }));
  const agents = loadAgents({ file });
  const log = [];
  const stop = new AbortController();
  const loop = runAgents(
    {
      ...parseBridgeArgs(['LOOPPAR', '--agents', 'zed'], {}),
      url: s.base,
      waitSeconds: 0,
      repo: repo.dir,
      runnerLookMs: 30,
      runner: { workDir, checkTimeoutMinutes: 1, waitSeconds: 0, scaler: createScaler({ cpus: 10, max: 2, loadavg: () => 2 }) },
    },
    { agents, signal: stop.signal, retryMs: 20, log: (tag, m) => log.push(`${tag}: ${m}`), sleep: () => sleep(20) },
  );
  for (let i = 0; i < 400; i++) {
    const [s1, s2] = await Promise.all([get(one.key), get(two.key)]);
    if (s1.verification.state === 'passed' && s2.verification.state === 'passed') break;
    await sleep(25);
  }
  await s.call('POST', '/api/projects/LOOPPAR/loop/stop', {});
  stop.abort();
  await loop;

  const lines = fs.readFileSync(events, 'utf8').trim().split('\n');
  assert.ok(lines.findIndex((l) => l.startsWith('end ')) >= 2, `expected parallel checks from bridge runner, got:\n${lines.join('\n')}\n${log.join('\n')}`);
  assert.match(log.join('\n'), /checks at once: 1 -> 2/);
  const status = (await s.call('GET', '/api/projects/LOOPPAR/runner')).body;
  assert.equal(status.runner.at_once, 2);
});

test('two checks at once stay isolated by checkout folder and port', async () => {
  const dir = fs.mkdtempSync(path.join(workDir, 'iso-'));
  const seen = path.join(dir, 'seen.jsonl');
  // Each check verifies no leftover marker from the other check, writes one into its own checkout,
  // binds an ephemeral port on 127.0.0.1 while overlapping with the other check, and records cwd + port.
  const cmd = `node -e "
    const fs=require('fs'), http=require('http'), path=require('path');
    const id=fs.readFileSync('id.txt','utf8').trim();
    if (fs.existsSync('only-other.txt')) process.exit(2);
    fs.writeFileSync('only-'+id+'.txt', id);
    const srv=http.createServer((q,r)=>r.end(id));
    srv.listen(0,'127.0.0.1',()=>{
      const port=srv.address().port;
      fs.appendFileSync('${seen}', JSON.stringify({id, cwd:process.cwd(), port})+'\\n');
      setTimeout(()=>{ srv.close(()=>process.exit(0)); }, 300);
    });
  "`;
  const repo = await project('ISOCHK', { checks: [{ name: 'test', command: cmd, required: true }] });
  const a = await work(repo, 'ISOCHK', { 'id.txt': 'a\n' });
  const b = await work(repo, 'ISOCHK', { 'id.txt': 'b\n' });
  await run('ISOCHK', s, { concurrency: 2 });

  assert.equal((await get(a.key)).verification.state, 'passed');
  assert.equal((await get(b.key)).verification.state, 'passed');
  const rows = fs.readFileSync(seen, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rows.length, 2);
  assert.notEqual(rows[0].cwd, rows[1].cwd, 'each check gets its own checkout folder');
  assert.notEqual(rows[0].port, rows[1].port, 'each check gets its own port');
});

test('merges into one branch still land one at a time even when multiple checks at once are allowed', async () => {
  const dir = fs.mkdtempSync(path.join(workDir, 'merge-serial-'));
  const events = path.join(dir, 'merge-events.log');
  const cmd = `node -e "const fs=require('fs'); const tag=fs.existsSync('m1.txt') && fs.existsSync('m2.txt') ? 'both' : fs.existsSync('m1.txt') ? 'm1' : fs.existsSync('m2.txt') ? 'm2' : 'base'; fs.appendFileSync('${events}','start '+tag+'\\n'); setTimeout(()=>{fs.appendFileSync('${events}','end '+tag+'\\n');}, 250);"`;
  const repo = await project('MRGSER', { merge_queue: true, checks: [{ name: 'test', command: cmd, required: true }] });
  const one = await work(repo, 'MRGSER', { 'm1.txt': '1\n' });
  const two = await work(repo, 'MRGSER', { 'm2.txt': '2\n' });
  await run('MRGSER', s, { concurrency: 2 });
  fs.writeFileSync(events, ''); // measure only merges
  await review(one.key, 'accept');
  await review(two.key, 'accept');
  await run('MRGSER', s, { concurrency: 2 });

  assert.equal((await get(one.key)).status, 'done');
  assert.equal((await get(two.key)).status, 'done');
  const lines = fs.readFileSync(events, 'utf8').trim().split('\n');
  assert.equal(lines.length, 4, lines.join('\n'));
  assert.ok(lines[0].startsWith('start ') && lines[1].startsWith('end '), `merges overlapped:\n${lines.join('\n')}`);
  assert.ok(lines[2].startsWith('start ') && lines[3].startsWith('end '), `merges overlapped:\n${lines.join('\n')}`);
  assert.ok(lines[2].includes('both'), 'second merge runs on top of the first');
});

// A merge whose files passed already runs no check (KB-128): it takes no place among those that run, and what it took says nothing about a check.
test('a merge takes a place among the checks that run at once only if it has to run them', async () => {
  // Its own name: the board keeps the last limit that a runner of one name said.
  const HERE = { name: 'placer', machineId: 'this-machine' };
  // A scaler that notes what is asked of it, and refuses a place as often as it is told to.
  const watched = (refusals = 0) => {
    const real = createScaler({ cpus: 10, max: 2, loadavg: () => 1 });
    const asked = [];
    const scaler = Object.assign(Object.create(real), {
      admit: () => (asked.push('admit'), refusals-- > 0 ? { ok: false, change: null, why: 'busy' } : real.admit()),
      onStart: (job) => (asked.push(`start ${job.kind}`), real.onStart(job)),
      onFinish: (token, result) => (asked.push('finish'), real.onFinish(token, result)),
    });
    return { scaler, asked };
  };
  const accepted = async (key) => {
    const notes = path.join(fs.mkdtempSync(path.join(workDir, 'place-')), 'ran');
    const repo = await project(key, { merge_queue: true, checks: [{ name: 'test', command: `echo ran >> '${notes}'`, required: true }] });
    const { key: task } = await work(repo, key, { 'b.txt': 'b\n' });
    await run(key, s, HERE);
    assert.equal((await review(task, 'accept')).status, 200);
    return { repo, task, ran: () => fs.readFileSync(notes, 'utf8').split('\n').filter(Boolean).length };
  };

  const same = await accepted('PLACESAME');
  const none = watched();
  await run('PLACESAME', s, { ...HERE, scaler: none.scaler });
  assert.equal((await get(same.task)).status, 'done');
  assert.equal(same.ran(), 1);
  assert.deepEqual(none.asked, []);

  // Other files: it has to run the check, and first waits for a place.
  const moved = await accepted('PLACEMOVED');
  moved.repo.commit({ 'other.txt': 'landed in between\n' }, 'other');
  const busy = watched(2);
  await run('PLACEMOVED', s, { ...HERE, scaler: busy.scaler });
  assert.equal((await get(moved.task)).status, 'done');
  assert.equal(moved.ran(), 2);
  assert.deepEqual(busy.asked, ['admit', 'admit', 'admit', 'start merge', 'finish']);

  // A runner that keeps going hands such a merge back: nothing runs and nothing lands.
  const full = await accepted('PLACEFULL');
  const base = full.repo.commit({ 'other.txt': 'landed in between\n' }, 'other');
  const opts = { url: s.base, projects: ['PLACEFULL'], workDir, checkTimeoutMinutes: 1, apiKey: '', runnerKey: '', ...HERE };
  const job = await runnerClient(opts).claim(0);
  assert.ok(job.proven);
  const back = { status: 'retry', busy: true, checks: [], message: 'No room.' };
  assert.deepEqual(await runJob(job, { ...opts, takePlace: async () => back }), back);
  assert.equal(full.ran(), 1);
  assert.equal(full.repo.git('rev-parse', 'main'), base);
});

test('the board shows a lower limit at once, and a claim that waits since before does not bring the old one back', async () => {
  const repo = await project('SHOWN');
  await work(repo, 'SHOWN', { 'b.txt': 'b\n' });
  const client = runnerClient({ url: s.base, projects: ['SHOWN'], name: 'runner' });
  const scale = (at_once) => ({ at_once, auto: true, max: 3, reason: `for ${at_once}`, changed_at: new Date().toISOString() });
  const shown = async () => (await s.call('GET', '/api/projects/SHOWN/runner')).body.runner.at_once;
  const heard = [];
  const stop = new AbortController();
  const page = await fetch(`${s.base}/api/events?project=SHOWN`, { signal: stop.signal });
  const reading = (async () => {
    for await (const chunk of page.body) heard.push(Buffer.from(chunk).toString());
  })().catch(() => {});

  const job = await client.claim(0, scale(2));
  const waits = client.claim(2, scale(2));
  await sleep(200);
  await client.heartbeat(job.id, job.lease, scale(1));
  assert.equal(await shown(), 1);
  // Any change on the board has the waiting claim look again.
  await s.call('POST', '/api/tasks', { project: 'SHOWN', title: 'Anything' });
  await sleep(200);
  assert.equal(await shown(), 1);
  assert.equal(await waits, null);
  assert.equal(await shown(), 1);
  stop.abort();
  await reading;
  assert.equal(heard.join('').match(/"type":"runner\.scale"/g)?.length, 1, 'an open page hears of it once');
  const changes = (await s.call('GET', '/api/activity?project=SHOWN')).body.filter((a) => a.action === 'runner_scale');
  assert.deepEqual(changes.map((a) => [a.detail.from, a.detail.to]), [[2, 1]]);
});

// A function of the page, with what it uses from the rest of it.
function fromPage(name, uses) {
  const app = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const from = app.indexOf(`function ${name}(`);
  return new Function(...Object.keys(uses), `${app.slice(from, app.indexOf('\n}\n', from) + 2)}; return ${name};`)(...Object.values(uses));
}
const asText = (html) => html.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();

test('the board shows all that runs, how many at once and why, and says it as past', () => {
  const uses = { state: {}, location: { origin: 'http://x' }, gitHost: () => ({ label: 'GitHub', pull: 'pull request' }), taskLink: (key) => `<a>${key}</a>`, copyCode: (v) => v, ago: () => '5m ago', runnerDoes, esc };
  const show = (runner) => fromPage('runnerHtml', uses)({ project: 'APP', status: 'running' }, { needed: true, online: true, machines: [], queue: [], ...runner });
  const job = (kind, task, more) => ({ kind, task, status: 'running', ...more });
  const scale = { at_once: 3, auto: true, max: 3, reason: 'raised when 2 were waiting and the load was 25.0 on 10 CPUs' };

  assert.equal(
    asText(show({ runner: { name: 'runner-app', ...scale }, queue: [job('verify', 'APP-1'), job('merge', 'APP-2'), job('verify', 'APP-3', { status: 'queued' })] })),
    'Runner runner-app is connected: checking APP-1, merging APP-2 · 3 checks at a time (raised when 2 were waiting and the load was 25.0 on 10 CPUs) · 1 waiting',
  );
  assert.equal(asText(show({ runner: { name: 'r', at_once: 1, reason: 'starting at 1' } })), 'Runner r is connected: idle · 1 check at a time (starting at 1)');
  assert.equal(asText(show({ runner: { name: 'old' } })), 'Runner old is connected: idle', 'a runner from before says nothing of it');
  assert.ok(show({ runner: { name: 'r', at_once: 1, reason: 'lowered when <b>x</b> took long' } }).includes('lowered when &lt;b&gt;x&lt;/b&gt; took long'));

  // A team's machines have a line each.
  const machines = [
    { name: 'mac', owner: 'ann', online: true, ...scale },
    { name: 'pc', owner: 'bob', online: false, last_seen_at: 'x', at_once: 2, reason: 'set to 2' },
  ];
  const lines = show({ runner: { name: 'mac' }, machines, queue: [job('verify', 'APP-1', { machine: 'mac' }), job('base', null, { machine: 'mac' })] }).match(/<li>.*?<\/li>/gs).map(asText);
  assert.deepEqual(lines, [
    'mac (ann) checking APP-1, checking the base branch · 3 checks at a time (raised when 2 were waiting and the load was 25.0 on 10 CPUs)',
    'pc (bob) last seen 5m ago',
  ]);

  const describe = fromPage('describeActivity', { BRIEF_NAMES: {}, esc, taskLink: (key) => key, machineOf: (d) => d.machine });
  assert.equal(
    describe({ action: 'runner_scale', detail: { from: 2, to: 1, reason: 'lowered when the load was 55.0 on 10 CPUs' } }),
    'changed checks at once from 2 to 1 (lowered when the load was 55.0 on 10 CPUs)',
  );
});
