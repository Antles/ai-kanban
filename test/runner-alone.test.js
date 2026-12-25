// A check that fails beside others is no verdict (KB-172): the two may want the same port, or the computer had too much to do. Only how it does
// with nothing beside it counts, and that is still reported as it is.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createScaler } from '../scripts/runner-scale.js';
import { runnerClient } from '../scripts/runner.js';
import { startServer } from './helpers.js';
import { runnerKit, workDir } from './runner-helpers.js';

let s;
const { project, run, get, comments, work, review } = runnerKit(() => s);
before(async () => {
  s = await startServer();
});
after(async () => {
  await s.close();
  fs.rmSync(workDir, { recursive: true, force: true });
});

const jobsOf = (key) => s.app.kanban.q('SELECT * FROM runner_jobs WHERE task_id = ? ORDER BY id').all(s.app.kanban.taskRow(key).id);
const eventsOf = async (key, action) => (await s.call('GET', `/api/activity?project=${key}`)).body.filter((a) => a.action === action);
// A computer with room for two at once.
const roomy = () => createScaler({ cpus: 10, max: 2, loadavg: () => 5 });

// A check that listens on one port, always the same: two at once can't. clash(kind): the next time, the check of a job of that kind (verify, merge,
// base) has the port first and keeps it until another one has found it taken, and for a while after that. any: whichever comes first.
async function onePort() {
  const port = await new Promise((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const { port: free } = probe.address();
      probe.close(() => resolve(free));
    });
  });
  const dir = fs.mkdtempSync(path.join(workDir, 'port-'));
  const [notes, first] = [path.join(dir, 'ran'), path.join(dir, 'first')];
  const script = path.join(dir, 'check.mjs');
  fs.writeFileSync(
    script,
    `import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
const [notes, first] = [${JSON.stringify(notes)}, fs.readFileSync(${JSON.stringify(first)}, 'utf8')];
const kind = path.basename(process.cwd()).split('-')[0];
const say = (how) => fs.appendFileSync(notes, kind + ' ' + how + '\\n');
const rest = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what) => { for (let i = 0; i < 1000 && !fs.readFileSync(notes, 'utf8').includes(what); i++) await rest(20); };
if (first && first !== 'any' && first !== kind) await until(first + ' listens');
const server = net.createServer();
server.on('error', (err) => (say('collided'), console.log(err.code), process.exit(1)));
server.listen(${port}, '127.0.0.1', async () => {
  const before = fs.readFileSync(notes, 'utf8').includes('collided');
  say('listens');
  if (first && !before) await until('collided').then(() => rest(2000));
  say('passed');
  process.exit(0);
});`,
  );
  const clash = (kind) => (fs.writeFileSync(notes, ''), fs.writeFileSync(first, kind));
  clash('');
  return { check: { name: 'test', command: `node ${script}`, required: true }, clash, ran: () => fs.readFileSync(notes, 'utf8').split('\n').filter((l) => l && !l.endsWith('listens')) };
}
const tasksOf = async (key) => (await s.call('GET', `/api/tasks?project=${key}`)).body.map((t) => t.title);

test('a check that wants one port for itself: no submission is rejected, no base branch is called broken, and the reviewer hears of it', async () => {
  const { check, ran, clash } = await onePort();
  const repo = await project('PORT', { merge_queue: true, checks: [check] });
  // Its base branch has passed before, so a failure can be blamed on it.
  const good = await work(repo, 'PORT', { 'one.txt': '1\n' });
  await run('PORT', s, { scaler: roomy() });
  await review(good.key, 'accept');
  await run('PORT', s, { scaler: roomy() });
  assert.equal((await get(good.key)).status, 'done');

  clash('any');
  const both = [await work(repo, 'PORT', { 'aa.txt': 'a\n' }, { title: 'A' }), await work(repo, 'PORT', { 'bb.txt': 'b\n' }, { title: 'B' })];
  const scaler = roomy();
  const log = (await run('PORT', s, { scaler })).join('\n');
  assert.deepEqual(ran(), ['verify collided', 'verify passed', 'verify passed'], log);
  const tasks = await Promise.all(both.map(({ key }) => get(key)));
  assert.deepEqual(tasks.map((t) => [t.status, t.verification.state]), [['review', 'passed'], ['review', 'passed']], log);
  assert.deepEqual((await tasksOf('PORT')).sort(), ['A', 'B', 'Work'], 'no task about the base branch');

  // Said to whoever reads the task, the feed or the log.
  const [hit, ...more] = tasks.filter((t) => t.verification.checks[0].failed_beside_others);
  assert.equal(more.length, 0);
  const { checks: [kept] } = JSON.parse(jobsOf(hit.key)[0].result);
  assert.deepEqual([kept.passed, kept.beside_others.passed, kept.beside_others.exit_code, Number.isInteger(kept.beside_others.duration_ms)], [true, false, 1, true]);
  assert.deepEqual((await eventsOf('PORT', 'verified')).filter((e) => e.detail.checks[0].failed_beside_others).map((e) => e.task), [hit.key]);
  await s.call('POST', '/api/projects/PORT/loop/start', { goal: 'g', participants: ['bob', 'ann'] });
  const turns = [];
  for (let i = 0; i < 2; i++) {
    const turn = (await s.call('POST', '/api/projects/PORT/loop/next', {}, 'bob')).body;
    turns.push([turn.task?.key, / test failed first, while other checks ran beside it, and passed alone\. /.test(turn.instructions)]);
    await review(turn.task.key, 'changes');
  }
  await s.call('POST', '/api/projects/PORT/loop/stop', {});
  assert.deepEqual(turns.sort(), both.map(({ key }) => [key, key === hit.key]).sort());
  assert.match(log, /test failed beside other checks, which is no verdict/);
  assert.match(log, /test passed alone, so nothing runs beside the checks of PORT for the next 60 minutes/);
  assert.match(log, /checks at once: 2 -> 1 \(lowered when test failed with 2 side by side and passed alone\)/);

  // And it is learned: the same runner lets the next ones run one after the other.
  clash('');
  for (const id of ['c', 'd', 'e']) await work(repo, 'PORT', { [`${id}.txt`]: id });
  await run('PORT', s, { scaler });
  assert.deepEqual(ran(), ['verify passed', 'verify passed', 'verify passed']);
});

// A check that asks a server which it has started itself. When another job's server has the port, it asks that one and doesn't notice. Here a
// file stands for the port: good work puts it there while its check runs, and broken work passes only while it finds it.
function borrows() {
  const dir = fs.mkdtempSync(path.join(workDir, 'borrows-'));
  const [up, asked, notes] = ['up', 'asked', 'ran'].map((f) => path.join(dir, f));
  const script = path.join(dir, 'check.mjs');
  fs.writeFileSync(notes, '');
  fs.writeFileSync(
    script,
    `import fs from 'node:fs';
import path from 'node:path';
const [up, asked, notes] = ${JSON.stringify([up, asked, notes])};
const kind = path.basename(process.cwd()).split('-')[0];
const until = async (file, ms) => { for (const end = Date.now() + ms; Date.now() < end && !fs.existsSync(file); ) await new Promise((r) => setTimeout(r, 20)); return fs.existsSync(file); };
const over = (how) => (fs.appendFileSync(notes, kind + ' ' + how + '\\n'), process.exit(how === 'failed' ? 1 : 0));
if (fs.existsSync('broken.txt')) {
  const found = await until(up, 2500);
  if (found) fs.writeFileSync(asked, '');
  over(found ? 'borrowed' : 'failed');
}
if (!fs.existsSync('good.txt')) over('passed');
fs.rmSync(asked, { force: true });
fs.writeFileSync(up, '');
await until(asked, 5000);
fs.rmSync(up);
over('passed');`,
  );
  return { check: { name: 'smoke', command: `node ${script}`, required: true }, ran: () => fs.readFileSync(notes, 'utf8').split('\n').filter(Boolean) };
}

for (const [key, how, moved] of [
  ['RESTS', 'does not land by resting on that run', false],
  ['ASKS', 'does not land by finding the same again beside a submission', true],
]) {
  test(`broken work that passed only because of what another job had started ${how}`, async () => {
    const HERE = { machineId: 'this-machine' };
    const { check, ran } = borrows();
    const repo = await project(key, { merge_queue: true, checks: [check] });
    const broken = await work(repo, key, { 'broken.txt': 'x\n' });
    await work(repo, key, { 'good.txt': '1\n' });
    const before = (await run(key, s, { scaler: roomy(), ...HERE })).join('\n');
    assert.deepEqual(ran().sort(), ['verify borrowed', 'verify passed'], before);
    assert.equal((await get(broken.key)).verification.state, 'passed', 'its own check can not know better');

    if (moved) {
      repo.commit({ 'other.txt': 'landed in between\n' }, 'other');
      await work(repo, key, { 'good.txt': '2\n' });
    }
    const base = repo.git('rev-parse', 'main');
    assert.equal((await review(broken.key, 'accept')).status, 200);
    const log = (await run(key, s, { scaler: roomy(), ...HERE })).join('\n');
    assert.ok(ran().includes('merge failed'), `${ran()}\n${log}`);
    assert.equal((await get(broken.key)).status, 'todo', log);
    assert.equal(repo.git('rev-parse', 'main'), base, 'nothing landed');
    assert.deepEqual((await eventsOf(key, 'merge_failed')).map((e) => [e.task, e.detail.failed]), [[broken.key, ['smoke']]]);
    assert.deepEqual(jobsOf(broken.key).map((j) => [j.kind, JSON.parse(j.result).most_at_once]), [['verify', 2], ['merge', 1]]);
  });
}

test('a check that wants one port for itself: the check of the base branch beside a submission finds nothing broken', async () => {
  const { check, ran, clash } = await onePort();
  const repo = await project('PORTB', { checks: [check] });
  const id = s.app.kanban.projectRow('PORTB').id;
  clash('verify');
  const { key } = await work(repo, 'PORTB', { 'b.txt': 'b\n' });
  s.app.kanban.tx(() => s.app.kanban.jobs.requestBase(id, 'ann'));
  const log = (await run('PORTB', s, { scaler: roomy() })).join('\n');
  assert.deepEqual(ran(), ['base collided', 'verify passed', 'base passed'], log);
  assert.equal((await get(key)).verification.state, 'passed', log);
  assert.deepEqual(await eventsOf('PORTB', 'base_failed'), []);
  assert.equal((await tasksOf('PORTB')).some((t) => /base branch/.test(t)), false);
});

test('work that goes back for one check teaches no lesson about another one, which failed only beside others', async () => {
  const [port, own] = [{ name: 'test', command: 'true', required: true }, { name: 'own', command: 'test ! -e bad.txt', required: true }];
  // Only where the runner merges and nothing more does the board write such a lesson. This runner runs the checks of a merge alone, so the board
  // is told here what another one may say.
  const repo = await project('PORTL', { verification: false, merge_queue: true, checks: [port, own] });
  const { key } = await work(repo, 'PORTL', { 'bad.txt': 'bad\n' });
  await review(key, 'accept');
  const client = runnerClient({ url: s.base, projects: ['PORTL'], name: 'runner' });
  const job = await client.claim(0);
  assert.equal(job.kind, 'merge');
  const failed = { passed: false, exit_code: 1, duration_ms: 5 };
  await client.finish(job.id, {
    status: 'failed',
    lease: job.lease,
    base_sha: repo.git('rev-parse', 'main'),
    checks: [{ name: 'test', passed: true, exit_code: 0, duration_ms: 5, output_tail: '', beside_others: failed }, { name: 'own', ...failed, output_tail: '', beside_others: failed }],
  });
  assert.equal((await get(key)).status, 'todo');
  const [sent] = await eventsOf('PORTL', 'merge_failed');
  assert.deepEqual(sent.detail.failed, ['own']);
  const lessons = (await s.call('GET', '/api/projects/PORTL/lessons')).body;
  assert.deepEqual(lessons.map((l) => [/`test ! -e bad\.txt` \(own\)/.test(l.text), l.sightings]), [[true, 1]], JSON.stringify(lessons));
});

test('a check that fails alone too is reported as failed, and a merge with one does not land', async () => {
  // Fails wherever bad.txt is, or x.txt and y.txt together, and takes a while.
  const command = 'sleep 0.6; test ! -f bad.txt && { test ! -f x.txt || test ! -f y.txt; }';
  const repo = await project('REAL', { merge_queue: true, checks: [{ name: 'test', command, required: true }] });
  const [x, y] = [await work(repo, 'REAL', { 'x.txt': 'x\n' }), await work(repo, 'REAL', { 'y.txt': 'y\n' })];
  await run('REAL', s, { scaler: roomy() });
  await review(x.key, 'accept');
  await run('REAL');
  assert.equal((await get(x.key)).status, 'done');
  const base = repo.git('rev-parse', 'main');

  const bad = await work(repo, 'REAL', { 'bad.txt': 'bad\n' });
  await work(repo, 'REAL', { 'z.txt': 'z\n' });
  const scaler = roomy();
  const log = (await run('REAL', s, { scaler })).join('\n');
  assert.match(log, /checks at once: 1 -> 2/);
  const sent = await get(bad.key);
  assert.deepEqual([sent.status, sent.verification.state], ['todo', 'failed'], log);
  assert.ok((await comments(bad.key)).includes(`\`test\` failed on \`${bad.commit.slice(0, 10)}\` both times it was run: first beside other checks, then alone:`), await comments(bad.key));
  const [failed] = await eventsOf('REAL', 'verify_failed');
  assert.deepEqual([failed.detail.failed_checks[0].beside_others.passed, failed.detail.failed_checks[0].rerun], [false, undefined]);
  // That says nothing about running side by side.
  assert.equal(scaler.apart('REAL'), false);

  await review(y.key, 'accept');
  const merged = (await run('REAL', s, { scaler: roomy() })).join('\n');
  const clash = await get(y.key);
  assert.deepEqual([clash.status, clash.merge], ['todo', undefined], merged);
  assert.equal(repo.git('rev-parse', 'main'), base, 'nothing landed');
  assert.ok((await comments(y.key)).includes('`test` failed on the merge with the base branch:'), await comments(y.key));
  assert.equal((await tasksOf('REAL')).some((t) => /base branch/.test(t)), false);

  // A base branch that is really broken is still found, also while others run.
  repo.commit({ 'bad.txt': 'someone broke main\n' }, 'break it');
  for (const id of ['c', 'd']) await work(repo, 'REAL', { [`${id}.txt`]: id });
  await run('REAL', s, { scaler: roomy() });
  assert.equal((await tasksOf('REAL')).filter((t) => /^Fix the base branch: test fails/.test(t)).length, 1);
});
