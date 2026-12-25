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
import { parseRunnerArgs, runRunner } from '../scripts/runner.js';
import { createScaler, DOWN_LOAD_PER_CPU, UP_LOAD_PER_CPU } from '../scripts/runner-scale.js';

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
  assert.match(up1.reason, /2 waiting/);
  assert.match(up1.reason, /load 10\.0 on 10 CPUs/);

  // Load above DOWN_LOAD_PER_CPU -> scales down and cools down
  load = (DOWN_LOAD_PER_CPU + 0.5) * 10;
  const down1 = sc.checkLoad();
  assert.deepEqual([down1.from, down1.to], [2, 1]);
  assert.match(down1.reason, /load 50\.0 on 10 CPUs/);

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
  assert.match(slow.reason, /test slowed down 2\.1x side by side/);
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
  const up = sc.onScoutClaimed();
  assert.deepEqual([up.from, up.to], [1, 2]);
  sc.onFinish(t1, { status: 'passed', checks: [] });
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
  assert.match(logUp.join('\n'), /checks at once: 1 -> 2 \(1 waiting, load 5\.0 on 10 CPUs\)/);
  assert.equal((await get(a.key)).verification.state, 'passed');
  assert.equal((await get(b.key)).verification.state, 'passed');

  const statusUp = (await s.call('GET', '/api/projects/AUTOUP/runner')).body;
  assert.equal(statusUp.runner.at_once, 2);
  assert.equal(statusUp.runner.auto, true);
  assert.match(statusUp.runner.reason, /1 waiting/);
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
  assert.match(logSwing.join('\n'), /checks at once: 2 -> 1 \(load 55\.0 on 10 CPUs\)/);
  const statusSwing = (await s.call('GET', '/api/projects/AUTOSWING/runner')).body;
  assert.equal(statusSwing.runner.at_once, 1);
  assert.match(statusSwing.runner.reason, /load 55\.0 on 10 CPUs/);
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

test('the board UI shows how many checks run at once and why, and lists all running jobs', () => {
  const app = fs.readFileSync(path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'public', 'app.js'), 'utf8');
  const html = app.slice(app.indexOf('function runnerHtml('), app.indexOf('const percent ='));
  assert.match(html, /runner\.queue\.filter\(\(j\) => j\.status === 'running'\)/, 'lists all running jobs, not just the first');
  assert.match(html, /r\.at_once/, 'shows how many checks run at once');
  assert.match(html, /r\.reason/, 'shows why it changed');
  assert.match(app, /case 'runner_scale':/, 'formats runner_scale activity events');
});
