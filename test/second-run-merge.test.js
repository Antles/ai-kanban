// A check that fails on a merge runs a second time on the same merged files (KB-163). If it passes then, the accepted work lands, and the board
// says what failed first. If it fails again, the work goes back.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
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
const eventsOf = async (key, action) => (await s.call('GET', `/api/activity?project=${key.split('-')[0]}`)).body.filter((a) => a.task === key && a.action === action).map((a) => a.detail);
const lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);
const failedFirst = async (key) => (await get(key)).merge.checks.filter((c) => c.failed_first).map((c) => c.name);

// A check that writes down each run on a merge, as "<folder> <commit>", and fails on those in `fails`, counted from 1. then: what a run does
// besides, by its number.
function onMerges(name, fails, then = {}) {
  const file = path.join(fs.mkdtempSync(path.join(workDir, 'merges-')), 'ran');
  const doing = Object.entries(then).map(([n, what]) => `if [ $n -eq ${n} ]; then ${what}; fi; `).join('');
  const command = `case "$(basename "$PWD")" in merge-*) echo "$(basename "$PWD") $(git rev-parse HEAD)" >> '${file}'; n=$(($(wc -l < '${file}'))); ${doing}case $n in ${fails.join('|') || 'none'}) echo "${name.toUpperCase()}-$n-FAILED"; exit 1;; esac;; esac`;
  return { check: { name, command, required: true }, ran: () => lines(file) };
}
// Accepted tasks that wait for their merge, each with a file of its own.
async function accepted(key, checks, files, settings = {}) {
  const repo = await project(key, { merge_queue: true, checks, ...settings });
  const tasks = [];
  for (const file of files) tasks.push((await work(repo, key, { [file]: `${file}\n` }, { title: file })).key);
  await run(key);
  for (const task of tasks) assert.equal((await review(task, 'accept')).status, 200);
  return { repo, tasks, base: repo.git('rev-parse', 'main') };
}

test('a check that fails on a merge and passes when run again there lets the work land, and the board says so', async () => {
  const flaky = onMerges('test', [1]);
  const lint = onMerges('lint', []);
  const { repo, tasks: [task] } = await accepted('LANDS', [flaky.check, lint.check], ['b.txt']);
  await run('LANDS');
  const done = await get(task);
  assert.equal(done.status, 'done');
  assert.equal(repo.git('rev-parse', 'main'), done.merge.sha);
  const [first, second, ...more] = flaky.ran().map((l) => l.split(' '));
  assert.deepEqual([first[1], second[1], more], [done.merge.sha, done.merge.sha, []], 'both times what landed');
  assert.notEqual(first[0], second[0], 'in a new checkout');
  assert.equal(lint.ran().length, 1, 'what passed is not run again');

  assert.deepEqual(done.merge.checks.map(({ duration_ms, ...c }) => [Number.isInteger(duration_ms), c]), [[true, { name: 'test', passed: true, failed_first: true }], [true, { name: 'lint', passed: true }]]);
  assert.deepEqual((await eventsOf(task, 'merged')).map((e) => e.failed_first), [['test']]);
  assert.deepEqual(await eventsOf(task, 'merge_failed'), []);
  const said = await comments(task);
  assert.match(said, /\*\*Merged, although a check failed first\*\*\n\n`test` failed on the merge with the base branch, then passed when it was run again on the same commit\. .*\n\n```\nTEST-1-FAILED\n/);
  const { recent } = (await s.call('GET', '/api/projects/LANDS/runner')).body;
  assert.deepEqual(recent[0].checks.map((c) => [c.name, c.passed, c.failed_first]), [['test', true, true], ['lint', true, undefined]]);
});

test('when one of two checks fails both times, the work goes back, and nothing lands', async () => {
  const [flaky, broken] = [onMerges('flaky', [1]), onMerges('broken', [1, 2])];
  const { repo, base, tasks: [task] } = await accepted('BOTH', [flaky.check, broken.check], ['b.txt']);
  await run('BOTH');
  assert.equal((await get(task)).status, 'todo');
  assert.equal(repo.git('rev-parse', 'main'), base);
  assert.deepEqual([flaky.ran().length, broken.ran().length], [2, 2]);
  const said = await comments(task);
  assert.match(said, /`broken` failed on the merge with the base branch both times it was run:\n\n```\nBROKEN-1-FAILED\n/);
  assert.match(said, /`flaky` failed on the merge with the base branch, then passed when it was run again on the same commit\./);
  const [event] = await eventsOf(task, 'merge_failed');
  assert.deepEqual(event.failed_checks.map((c) => [c.name, c.rerun.passed]), [['flaky', true], ['broken', false]]);
});

test('a check that ran out of time on a merge is not run again', async () => {
  const slow = onMerges('slow', [], { 1: 'sleep 20' });
  const { repo, base, tasks: [task] } = await accepted('SLOW', [slow.check], ['b.txt']);
  await run('SLOW', s, { checkTimeoutMinutes: 0.01 });
  assert.deepEqual([(await get(task)).status, slow.ran().length, repo.git('rev-parse', 'main')], ['todo', 1, base]);
  assert.match(await comments(task), /`slow` failed on the merge with the base branch \(timed out\):/);
});

test('a check that only failed by chance does not keep the work from waiting for a base branch that fails the other one', async () => {
  const flaky = onMerges('flaky', [2]);
  const repo = await project('WAITB', { merge_queue: true, checks: [flaky.check, { name: 'test', command: 'grep -qx ok ok.txt', required: true }] });
  const [good, task] = [(await work(repo, 'WAITB', { 'a1.txt': '1\n' })).key, (await work(repo, 'WAITB', { 'b.txt': 'b\n' })).key];
  await run('WAITB');
  await review(good, 'accept');
  await run('WAITB');
  assert.equal((await get(good)).status, 'done');
  repo.commit({ 'ok.txt': 'someone broke main\n' }, 'break it');
  await review(task, 'accept');
  await run('WAITB');
  assert.equal((await get(task)).status, 'review');
  const [event] = await eventsOf(task, 'waiting_on_base');
  assert.deepEqual(event.checks, ['test']);
});

test('merges that are tested together: a run on files that failed before is their second one, and each task says what failed on its files', async () => {
  // 1: both together. 2: the first alone, and 3 again. 4: the second on top, which are the files of run 1.
  const chance = onMerges('test', [1, 2]);
  const { repo, base, tasks } = await accepted('STACK', [chance.check], ['one.txt', 'two.txt'], { merge_batch_size: 2 });
  const log = (await run('STACK')).join('\n');
  assert.match(log, /batch of 2 .* failed: splitting to 1/);
  for (const task of tasks) assert.equal((await get(task)).status, 'done', log);
  assert.equal(chance.ran().length, 4);
  assert.equal(repo.git('rev-list', '--count', '--first-parent', `${base}..main`), '2');
  for (const [i, n] of [[0, 2], [1, 1]]) {
    assert.deepEqual(await failedFirst(tasks[i]), ['test']);
    assert.match(await comments(tasks[i]), new RegExp(`Merged, although a check failed first[^]*TEST-${n}-FAILED`));
  }

  // The first alone passes at once, so only the second has something to say.
  const once = onMerges('test', [1]);
  const other = await accepted('STACK1', [once.check], ['one.txt', 'two.txt'], { merge_batch_size: 2 });
  await run('STACK1');
  assert.deepEqual([await failedFirst(other.tasks[0]), await failedFirst(other.tasks[1]), once.ran().length], [[], ['test'], 3]);
});

for (const [key, size] of [['HELD', 1], ['HELDB', 2]]) {
  test(`what failed first is not forgotten when the work has to wait before it lands${size > 1 ? ', also in a batch' : ''}`, async () => {
    const where = path.join(fs.mkdtempSync(path.join(workDir, 'where-')), 'file');
    // Alone it fails in run 1. Two together fail in run 1, and the first of them in run 2.
    const chance = onMerges('test', size > 1 ? [1, 2] : [1], { [size + 1]: `touch "$(cat '${where}')"` });
    const { repo, base, tasks } = await accepted(key, [chance.check], ['one.txt', 'two.txt'].slice(0, size), { merge_batch_size: size });
    const mine = path.join(repo.dir, 'one.txt');
    fs.writeFileSync(where, mine);
    await run(key);
    const waiting = await get(tasks[0]);
    assert.deepEqual([waiting.status, waiting.merge.state, repo.git('rev-parse', 'main')], ['review', 'queued', base]);
    assert.match(waiting.merge.problem, /one\.txt/);
    const again = () => {
      s.app.kanban.q("UPDATE runner_jobs SET not_before = NULL WHERE status = 'queued'").run();
      return run(key);
    };
    // Tried once more while the file is still in the way: that try runs no check.
    const runs = chance.ran().length;
    await again();
    assert.equal(jobsOf(tasks[0]).at(-1).status, 'queued');
    fs.rmSync(mine);
    await again();
    assert.ok(chance.ran().length > runs);
    for (const task of tasks) assert.equal((await get(task)).status, 'done');
    assert.deepEqual(await failedFirst(tasks[0]), ['test']);
    assert.match(await comments(tasks[0]), new RegExp(`Merged, although a check failed first[^]*TEST-${size}-FAILED`));
  });
}

test('nothing runs beside the second run either, and a pass then does not change how many run at once', async () => {
  const file = path.join(fs.mkdtempSync(path.join(workDir, 'alone-')), 'ran');
  // Fails on the first run on a merge. Each run takes long enough for another one to start beside it.
  const command = `k=$(basename "$PWD" | cut -d- -f1); echo "$k starts" >> '${file}'; sleep 0.5; echo "$k ends" >> '${file}'; test "$k" != merge || test "$(grep -c 'merge ends' '${file}')" -gt 1`;
  const { repo, tasks: [task] } = await accepted('SOLO', [{ name: 'test', command, required: true }], ['b.txt']);
  for (const id of ['c', 'd', 'e']) await work(repo, 'SOLO', { [`${id}.txt`]: id });
  fs.writeFileSync(file, '');
  const scaler = createScaler({ cpus: 10, max: 2, loadavg: () => 5 });
  const log = (await run('SOLO', s, { scaler })).join('\n');
  assert.equal((await get(task)).status, 'done', log);
  assert.deepEqual(lines(file).slice(0, 4), ['merge starts', 'merge ends', 'merge starts', 'merge ends'], log);
  assert.ok(lines(file).join().includes('verify starts,verify starts'), 'and there was room for two');
  assert.equal(scaler.apart('SOLO'), false);
  assert.match(log, /checks at once: 1 -> 2/);
  assert.doesNotMatch(log, /passed alone/);
});

test('a runner that is stopped in the middle of the second run lands nothing, and sends nothing back', async () => {
  const dir = fs.mkdtempSync(path.join(workDir, 'halt-'));
  const halt = onMerges('test', [1], { 2: `touch '${dir}/now'; sleep 20` });
  const { repo, base, tasks: [task] } = await accepted('HALT', [halt.check], ['b.txt']);
  const stop = new AbortController();
  const running = run('HALT', s, { signal: stop.signal, once: false, waitSeconds: 0 });
  for (let i = 0; i < 400 && !fs.existsSync(path.join(dir, 'now')); i++) await new Promise((r) => setTimeout(r, 25));
  stop.abort();
  await running;
  assert.equal(halt.ran().length, 2);
  assert.deepEqual([(await get(task)).status, jobsOf(task).at(-1).status, repo.git('rev-parse', 'main')], ['review', 'queued', base]);
});

test('the board takes a second run that passed for a merge only, and says what failed first also on work that was taken back while it landed', async () => {
  const repo = await project('TELL', { merge_queue: true });
  const { key } = await work(repo, 'TELL', { 'b.txt': 'b\n' });
  const client = runnerClient({ url: s.base, projects: ['TELL'], name: 'teller' });
  const chance = { name: 'test', passed: false, duration_ms: 5, output_tail: 'by chance', rerun: { passed: true, duration_ms: 7 } };
  const verify = await client.claim(0);
  await assert.rejects(client.finish(verify.id, { status: 'passed', lease: verify.lease, checks: [chance] }), /can't pass without a passing result for "test"/);
  await client.finish(verify.id, { status: 'passed', lease: verify.lease, checks: [{ ...chance, passed: true, rerun: undefined }] });
  await review(key, 'accept');
  const merge = await client.claim(0);
  const landed = { status: 'passed', lease: merge.lease, merged_sha: repo.git('rev-parse', 'main') };
  for (const rerun of [undefined, { passed: false, duration_ms: 7 }]) {
    await assert.rejects(client.finish(merge.id, { ...landed, checks: [{ ...chance, rerun }] }), /can't pass without a passing result for "test"/);
  }
  assert.equal((await s.director('PATCH', `/api/tasks/${key}`, { status: 'todo' })).status, 200);
  assert.equal((await client.finish(merge.id, { ...landed, checks: [chance] })).status, 'cancelled');
  const said = await comments(key);
  for (const part of ['**Merged already**', '**Merged, although a check failed first**', 'by chance']) assert.ok(said.includes(part), said);
});

test('the API says what a merge with a failure first looks like', async () => {
  const { paths, components } = (await s.call('GET', '/api/openapi.json')).body;
  assert.match(paths['/api/runner/jobs/{id}/finish'].post.summary, /A merge, a lead's round and a check of the base branch pass with it if every check that failed passed then/);
  assert.match(JSON.stringify(components), /"failed_first":\{"type":"boolean"/);
});
