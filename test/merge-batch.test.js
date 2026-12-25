// Merge batching (KB-155): accepted merges waiting together are stacked and tested once, then landed as
// separate merge commits. When a batch fails, it is split until only the task at fault goes back with output.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runnerClient } from '../scripts/runner.js';
import { startServer } from './helpers.js';
import { runnerKit, workDir } from './runner-helpers.js';

let s;
const { project, run, get, comments, work, commitOn, review } = runnerKit(() => s);
before(async () => {
  s = await startServer();
});
after(async () => {
  await s.close();
  fs.rmSync(workDir, { recursive: true, force: true });
});

function noteFile() {
  return path.join(fs.mkdtempSync(path.join(workDir, 'batch-notes-')), 'ran');
}
const readRuns = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);
const mergeRuns = (file) => readRuns(file).filter((line) => line.startsWith('merge'));
const firstParent = (repo, from, to = 'main') => repo.git('rev-list', '--reverse', '--first-parent', `${from}..${to}`).split('\n').filter(Boolean);

// Sets up a project with a check that logs each run and fails when any marker file exists (or a custom script).
async function setupProject(key, settings = {}, { body = 'true' } = {}) {
  const notes = noteFile();
  const check = { name: 'test', command: `echo "$(basename "$PWD" | cut -d- -f1)" >> '${notes}'; ${body}`, required: true };
  const repo = await project(key, { merge_queue: true, checks: [check], ...settings });
  const base = repo.git('rev-parse', 'main');
  return { repo, base, notes, check };
}

// Submits and verifies a batch of tasks so they all sit accepted in the merge queue together.
async function queueAccepted(repo, key, items, { verify = true, runOpts = {} } = {}) {
  const tasks = [];
  for (const { files, title } of items) {
    tasks.push(await work(repo, key, files, { title }));
  }
  if (verify) {
    await run(key, s, runOpts);
    for (const t of tasks) assert.equal((await get(t.key)).verification.state, 'passed', `${t.key} should verify`);
  }
  for (const t of tasks) assert.equal((await review(t.key, 'accept')).status, 200, `${t.key} should be accepted`);
  return tasks;
}

test('batches are off by default, and a project sets the largest size', async () => {
  const { repo, notes } = await setupProject('DEF');
  const proj = (await s.call('GET', '/api/projects/DEF')).body;
  assert.equal(proj.merge_batch_size, 1);
  assert.equal((await s.call('GET', '/api/projects/DEF/runner')).body.merge_batch_size, 1);

  for (const bad of [0, -1, 21, 2.5, 'abc']) {
    const res = await s.director('PATCH', '/api/projects/DEF', { merge_batch_size: bad });
    assert.equal(res.status, 400, `merge_batch_size=${bad} should be rejected`);
  }

  // With default (1), three waiting accepted merges each run checks at merge time.
  const tasks = await queueAccepted(repo, 'DEF', [
    { files: { 'a1.txt': '1\n' }, title: 'One' },
    { files: { 'a2.txt': '2\n' }, title: 'Two' },
    { files: { 'a3.txt': '3\n' }, title: 'Three' },
  ]);
  await run('DEF', s);
  for (const t of tasks) assert.equal((await get(t.key)).status, 'done');
  assert.equal(mergeRuns(notes).length, 3);

  // Setting merge_batch_size to 2 batches two at a time (2 merge runs for 3 waiting tasks).
  assert.equal((await s.director('PATCH', '/api/projects/DEF', { merge_batch_size: 2 })).status, 200);
  assert.equal((await s.call('GET', '/api/projects/DEF')).body.merge_batch_size, 2);
  const notesBefore = mergeRuns(notes).length;
  const more = await queueAccepted(repo, 'DEF', [
    { files: { 'b1.txt': '1\n' }, title: 'Four' },
    { files: { 'b2.txt': '2\n' }, title: 'Five' },
    { files: { 'b3.txt': '3\n' }, title: 'Six' },
  ]);
  await run('DEF', s);
  for (const t of more) assert.equal((await get(t.key)).status, 'done');
  assert.equal(mergeRuns(notes).length - notesBefore, 2);
});

test('older runners that do not ask for batches still receive one merge job at a time', async () => {
  const { repo } = await setupProject('OLD', { merge_batch_size: 3 });
  await queueAccepted(repo, 'OLD', [
    { files: { '1.txt': '1\n' }, title: 'One' },
    { files: { '2.txt': '2\n' }, title: 'Two' },
  ]);
  const client = runnerClient({ url: s.base, projects: ['OLD'], name: 'old-runner', workDir, machineId: null, apiKey: '', runnerKey: '' });
  const data = await client.call('POST', '/api/runner/claim', { kinds: ['verify', 'merge', 'base'], projects: ['OLD'], repos: ['OLD'], wait_seconds: 0 });
  assert.equal(data.job.kind, 'merge');
  assert.equal(data.job.batch, undefined);
});

test('with batches on, three accepted tasks that wait together are tested once and land as three commits', async () => {
  const { repo, base, notes } = await setupProject('THREE', { merge_batch_size: 3 });
  const tasks = await queueAccepted(repo, 'THREE', [
    { files: { 'one.txt': '1\n' }, title: 'First' },
    { files: { 'two.txt': '2\n' }, title: 'Second' },
    { files: { 'three.txt': '3\n' }, title: 'Third' },
  ]);
  const log = await run('THREE', s);
  assert.match(log.join('\n'), /merging batch of 3:/);
  assert.equal(mergeRuns(notes).length, 1, 'all three must be tested in a single merge check run');

  const landed = firstParent(repo, base);
  assert.equal(landed.length, 3, 'all three must land as separate commits');
  let prev = base;
  for (let i = 0; i < 3; i++) {
    const done = await get(tasks[i].key);
    assert.equal(done.status, 'done');
    assert.equal(done.merge.sha, landed[i]);
    assert.equal(done.merge.base_sha, prev);
    assert.equal(repo.git('rev-parse', `${landed[i]}^1`), prev);
    assert.equal(repo.git('rev-parse', `${landed[i]}^2`), tasks[i].commit);
    const { result } = s.app.kanban.q("SELECT result FROM runner_jobs WHERE task_id = ? AND kind = 'merge'").get(s.app.kanban.taskRow(tasks[i].key).id);
    assert.equal(JSON.parse(result).tree, repo.git('rev-parse', `${tasks[i].commit}^{tree}`), 'each with the files of its own commit');
    prev = landed[i];
  }
  assert.equal(repo.git('rev-parse', 'main'), landed[2]);
});

for (const badIndex of [0, 1, 2]) {
  test(`when task ${badIndex + 1} of 3 breaks the checks, the other two land and only it goes back with output`, async () => {
    const key = `BAD${badIndex}`;
    const { repo, base } = await setupProject(
      key,
      { merge_batch_size: 3, verification: false },
      { body: 'if [ -f break.txt ]; then echo "BOOM-CULPRIT"; exit 1; fi' },
    );
    const items = [0, 1, 2].map((i) => ({
      files: i === badIndex ? { 'break.txt': 'bad\n' } : { [`g${i}.txt`]: `${i}\n` },
      title: i === badIndex ? 'Culprit' : `Good ${i}`,
    }));
    const tasks = await queueAccepted(repo, key, items, { verify: false });
    await run(key, s);

    const landed = firstParent(repo, base);
    assert.equal(landed.length, 2, 'exactly the two good tasks land as two commits');

    const bad = await get(tasks[badIndex].key);
    assert.equal(bad.status, 'todo');
    assert.equal(bad.rework, true);
    assert.match(await comments(tasks[badIndex].key), /BOOM-CULPRIT/);

    let prev = base;
    let landedIdx = 0;
    for (let i = 0; i < 3; i++) {
      if (i === badIndex) continue;
      const good = await get(tasks[i].key);
      assert.equal(good.status, 'done');
      assert.equal(good.merge.sha, landed[landedIdx]);
      assert.equal(good.merge.base_sha, prev);
      prev = landed[landedIdx++];
    }
  });
}

test('two individually passing tasks that fail together land the first and send back only the second', async () => {
  const { repo, base } = await setupProject(
    'PAIR',
    { merge_batch_size: 3 },
    { body: 'if [ -f x.txt ] && [ -f y.txt ]; then echo "PAIR-FAIL"; exit 1; fi' },
  );
  const [first, second] = await queueAccepted(repo, 'PAIR', [
    { files: { 'x.txt': 'x\n' }, title: 'X' },
    { files: { 'y.txt': 'y\n' }, title: 'Y' },
  ]);
  await run('PAIR', s);
  const landed = firstParent(repo, base);
  assert.equal(landed.length, 1);
  assert.equal((await get(first.key)).status, 'done');
  assert.equal((await get(first.key)).merge.sha, landed[0]);
  assert.equal((await get(second.key)).status, 'todo');
  assert.equal((await get(second.key)).rework, true);
  assert.match(await comments(second.key), /PAIR-FAIL/);
});

test('a task that conflicts with an earlier task in the batch does not block the others', async () => {
  const { repo, base, notes } = await setupProject('CONF', { merge_batch_size: 3 });
  const [first, clash, third] = await queueAccepted(repo, 'CONF', [
    { files: { 'a.txt': 'first\n' }, title: 'First' },
    { files: { 'a.txt': 'clash\n' }, title: 'Clash' },
    { files: { 'c.txt': 'third\n' }, title: 'Third' },
  ]);
  await run('CONF', s);
  assert.equal((await get(first.key)).status, 'done');
  assert.equal((await get(third.key)).status, 'done');
  const bounced = await get(clash.key);
  assert.equal(bounced.status, 'todo');
  assert.match(await comments(clash.key), /conflicts in `a\.txt`/);
  assert.equal(firstParent(repo, base).length, 2);
  assert.equal(mergeRuns(notes).length, 1, 'non-conflicting tasks still ran checks once');
});

test('when the first task fails checks, a task that conflicted only with it still lands', async () => {
  const { repo, base } = await setupProject(
    'CONF2',
    { merge_batch_size: 3, verification: false },
    { body: 'if grep -q BAD a.txt; then echo "BAD-A"; exit 1; fi' },
  );
  const [badFirst, goodClash] = await queueAccepted(
    repo,
    'CONF2',
    [
      { files: { 'a.txt': 'BAD\n' }, title: 'Bad first' },
      { files: { 'a.txt': 'good\n' }, title: 'Good clash' },
    ],
    { verify: false },
  );
  await run('CONF2', s);
  const bounced = await get(badFirst.key);
  assert.equal(bounced.status, 'todo');
  assert.match(await comments(badFirst.key), /BAD-A/);
  const landed = firstParent(repo, base);
  assert.equal(landed.length, 1);
  const done = await get(goodClash.key);
  assert.equal(done.status, 'done');
  assert.equal(done.merge.sha, landed[0]);
  assert.equal(done.merge.base_sha, base);
});

test('a leading proven task skips checks while the rest of the batch is tested once', async () => {
  const { repo, base, notes } = await setupProject('PROVB', { merge_batch_size: 3 });
  // One at a time: no merge rests on a run that had company.
  const opts = { machineId: 'batch-machine', concurrency: 1 };
  const [one, two, three] = await queueAccepted(
    repo,
    'PROVB',
    [
      { files: { 'one.txt': '1\n' }, title: 'One' },
      { files: { 'two.txt': '2\n' }, title: 'Two' },
      { files: { 'three.txt': '3\n' }, title: 'Three' },
    ],
    { runOpts: opts },
  );
  await run('PROVB', s, opts);
  assert.equal(mergeRuns(notes).length, 1, 'one ran on its verify proof; two and three shared one merge run');
  const d1 = await get(one.key);
  const d2 = await get(two.key);
  const d3 = await get(three.key);
  assert.ok(d1.merge.proven_by);
  assert.equal(d2.merge.proven_by, undefined);
  assert.equal(d3.merge.proven_by, undefined);
  const landed = firstParent(repo, base);
  assert.deepEqual([d1.merge.sha, d2.merge.sha, d3.merge.sha], landed);
  assert.deepEqual([d1.merge.base_sha, d2.merge.base_sha, d3.merge.base_sha], [base, landed[0], landed[1]]);
});

test('tasks with different required checks are not mixed in one batch', async () => {
  const notes = noteFile();
  const baseCheck = { name: 'test', command: `echo "$(basename "$PWD" | cut -d- -f1)" >> '${notes}'`, required: true };
  const uiCheck = { name: 'ui', command: 'test -f ui/page.html', required: false, required_when_paths: ['ui/**'] };
  const repo = await project('DIFF', { merge_queue: true, merge_batch_size: 3, checks: [baseCheck, uiCheck] });
  const [t1, t2, t3] = await queueAccepted(repo, 'DIFF', [
    { files: { 'a1.txt': '1\n' }, title: 'Plain 1' },
    { files: { 'ui/page.html': '<p>hi</p>\n' }, title: 'UI' },
    { files: { 'a3.txt': '3\n' }, title: 'Plain 3' },
  ]);
  await run('DIFF', s);
  for (const t of [t1, t2, t3]) assert.equal((await get(t.key)).status, 'done');
  assert.equal(mergeRuns(notes).length, 2, 't1 and t3 batch together; t2 runs alone with its extra check');
});

// What KB-166 says about resting on an earlier run holds in a batch as well: no failure on record, and the same time limit.

// Hands a commit in again as it is, the way an agent does that takes a failure for chance.
async function submitAgain(key, commit) {
  assert.equal((await s.call('POST', `/api/tasks/${key}/claim`, {}, 'ann')).status, 200);
  const res = await s.call('POST', `/api/tasks/${key}/submit`, { summary: 'again', commit, checks: [{ name: 'test', passed: true }] }, 'ann');
  assert.equal(res.status, 200, JSON.stringify(res.body));
}

test('work that passed with another time limit does not skip its checks in a batch', async () => {
  const { repo, notes } = await setupProject('LIMIT', { merge_batch_size: 3 });
  const tasks = await queueAccepted(
    repo,
    'LIMIT',
    [1, 2, 3].map((n) => ({ files: { [`${n}.txt`]: `${n}\n` }, title: `Task ${n}` })),
    { runOpts: { machineId: 'limit-machine', checkTimeoutMinutes: 1, concurrency: 1 } },
  );
  await run('LIMIT', s, { machineId: 'limit-machine', checkTimeoutMinutes: 2 });
  for (const t of tasks) {
    const done = await get(t.key);
    assert.equal(done.status, 'done');
    assert.equal(done.merge.proven_by, undefined);
  }
  assert.equal(mergeRuns(notes).length, 1, 'all three were tested together, with the limit of today');
});

for (const [key, what, empty] of [
  ['ALONE', 'a commit that failed a check before', false],
  ['ONTOP', 'an empty commit on top of one that failed a check', true],
]) {
  test(`${what} is tested by itself, and the others together`, async () => {
    const flag = noteFile();
    const { repo, notes } = await setupProject(key, { merge_batch_size: 3 }, { body: `if [ -f flaky.txt ] && [ ! -f '${flag}' ]; then touch '${flag}'; exit 1; fi` });
    const [before, flaky, after] = [
      await work(repo, key, { 'before.txt': '1\n' }, { title: 'Before' }),
      await work(repo, key, { 'flaky.txt': '2\n' }, { title: 'Flaky' }),
      await work(repo, key, { 'after.txt': '3\n' }, { title: 'After' }),
    ];
    // One at a time: a failure beside others would be no verdict.
    await run(key, s, { concurrency: 1 });
    assert.equal((await get(flaky.key)).status, 'todo', 'its first run failed');
    // Its files are the same, so that is no other work to a check.
    if (empty) flaky.commit = commitOn(repo, `kanban/${flaky.key.toLowerCase()}`, {});
    await submitAgain(flaky.key, flaky.commit);
    await run(key, s);
    for (const t of [before, flaky, after]) assert.equal((await review(t.key, 'accept')).status, 200);
    const log = (await run(key, s)).join('\n');
    for (const t of [before, flaky, after]) assert.equal((await get(t.key)).status, 'done');
    assert.match(log, new RegExp(`merging batch of 2: ${before.key}, ${after.key}`));
    assert.equal(mergeRuns(notes).length, 2, 'one for the two, one for the commit that had failed');
  });
}

// Two accepted tasks of which the second is built on the first, so that the two together are exactly the files of the second. Only the second
// may rest on its run: the first passed with another time limit. The runs of the check: 1 and 2 on submission, 3 on both together, which
// fails, 4 on the first alone, 5 on the second, which is the second run on the files of 3. onRun: what else a run does, by its number.
async function failsTogether(key, failing, onRun = {}) {
  const count = noteFile();
  const doing = Object.entries(onRun).map(([n, what]) => `if [ $n -eq ${n} ]; then ${what}; fi; `).join('');
  const { repo, base, notes } = await setupProject(key, { merge_batch_size: 3 }, { body: `echo x >> '${count}'; n=$(($(wc -l < '${count}'))); ${doing}case $n in ${failing.join('|')}) echo "RUN-$n-FAILED"; exit 1;; esac` });
  const opts = { machineId: 'together-machine', checkTimeoutMinutes: 1 };
  const first = await work(repo, key, { 'one.txt': '1\n' }, { title: 'First' });
  await run(key, s, { ...opts, checkTimeoutMinutes: 2 });
  const second = (await s.call('POST', '/api/tasks', { project: key, title: 'Second', status: 'todo', criteria: [] }, 'ann')).body;
  await s.call('POST', `/api/tasks/${second.key}/claim`, {}, 'ann');
  second.commit = commitOn(repo, `kanban/${second.key.toLowerCase()}`, { 'two.txt': '2\n' }, first.commit);
  assert.equal((await s.call('POST', `/api/tasks/${second.key}/submit`, { summary: 'did it', commit: second.commit, checks: [{ name: 'test', passed: true }] }, 'ann')).status, 200);
  await run(key, s, opts);
  for (const t of [first, second]) assert.equal((await review(t.key, 'accept')).status, 200);
  const again = (more = {}) => {
    s.app.kanban.q("UPDATE runner_jobs SET not_before = NULL WHERE status = 'queued'").run();
    return run(key, s, { ...opts, ...more });
  };
  return { repo, base, notes, first, second, again };
}

test('a task that failed together with others does not rest on its earlier run after that', async () => {
  const { repo, base, notes, first, second, again } = await failsTogether('GROUP', [3, 5]);
  const log = (await again()).join('\n');
  assert.match(log, /batch of 2 .* failed: splitting to 1/);
  assert.doesNotMatch(log, /not run again/);
  assert.equal((await get(first.key)).status, 'done');
  assert.equal((await get(second.key)).status, 'todo', 'its checks ran again, on the files on which they had just failed');
  assert.match(await comments(second.key), /both times it was run:\n\n```\nRUN-3-FAILED/);
  assert.equal(mergeRuns(notes).length, 3);
  assert.equal(firstParent(repo, base).length, 1);
});

test('nor when it had to wait after the failure, however often it is tried', async () => {
  const it = await failsTogether('WAITS', [3, 5, 6], { 4: 'touch "$OTHERS_WORK"' });
  const inTheWay = path.join(it.repo.dir, 'two.txt');
  process.env.OTHERS_WORK = inTheWay;
  try {
    await it.again();
  } finally {
    delete process.env.OTHERS_WORK;
  }
  assert.equal((await get(it.first.key)).status, 'done');
  assert.match((await get(it.second.key)).merge.problem, /two\.txt/);
  await it.again();
  assert.equal((await get(it.second.key)).merge.state, 'queued', 'the file is still in the way');
  fs.rmSync(inTheWay);
  assert.doesNotMatch((await it.again()).join('\n'), /not run again/);
  assert.equal((await get(it.second.key)).status, 'todo');
  assert.match(await comments(it.second.key), /RUN-5-FAILED/);
  assert.equal(firstParent(it.repo, it.base).length, 1);
});

test('a commit that failed a check that the project has dropped since is tested by itself, too', async () => {
  const { repo, notes, check } = await setupProject('DROPPED', { merge_batch_size: 3 });
  const lint = { name: 'lint', command: 'test ! -f ugly.txt', required: true };
  assert.equal((await s.director('PATCH', '/api/projects/DROPPED', { checks: [check, lint] })).status, 200);
  const [before, ugly, after] = [
    await work(repo, 'DROPPED', { 'before.txt': '1\n' }),
    await work(repo, 'DROPPED', { 'ugly.txt': '2\n' }),
    await work(repo, 'DROPPED', { 'after.txt': '3\n' }),
  ];
  await run('DROPPED', s);
  assert.equal((await get(ugly.key)).status, 'todo');
  assert.equal((await s.director('PATCH', '/api/projects/DROPPED', { checks: [check] })).status, 200);
  await submitAgain(ugly.key, ugly.commit);
  await run('DROPPED', s);
  for (const t of [before, ugly, after]) assert.equal((await review(t.key, 'accept')).status, 200);
  const log = (await run('DROPPED', s)).join('\n');
  for (const t of [before, ugly, after]) assert.equal((await get(t.key)).status, 'done');
  assert.match(log, new RegExp(`merging batch of 2: ${before.key}, ${after.key}`));
  assert.equal(mergeRuns(notes).length, 2);
});

test('a runner that is stopped while a batch is handed to it leaves none of its jobs marked as running', async () => {
  const { repo } = await setupProject('GONEB', { merge_batch_size: 3, verification: false });
  const tasks = await queueAccepted(repo, 'GONEB', [1, 2, 3].map((n) => ({ files: { [`${n}.txt`]: `${n}\n` }, title: `Task ${n}` })), { verify: false });
  const jobs = () => tasks.map((t) => s.app.kanban.q('SELECT status, attempts FROM runner_jobs WHERE task_id = ?').get(s.app.kanban.taskRow(t.key).id)).map((j) => [j.status, j.attempts]);
  const gone = new AbortController();
  const claim = s.app.kanban.jobs.claimWithQueue('runner', { projects: ['GONEB'], kinds: ['merge'], batch: true }, { signal: gone.signal });
  assert.deepEqual(jobs(), Array(3).fill(['running', 1]), 'taken, and the answer is being put together');
  gone.abort();
  assert.equal((await claim).job, null);
  assert.deepEqual(jobs(), Array(3).fill(['queued', 0]));
});
