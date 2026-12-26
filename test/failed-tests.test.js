// A check that fails with a task's change and on the base branch only waits for the base when a test fails in both places (KB-236, KB-262).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { compareFailures, failedTests } from '../scripts/failed-tests.js';
import { runCommand, runnerClient } from '../scripts/runner.js';
import { startServer } from './helpers.js';
import { runnerKit, workDir } from './runner-helpers.js';

let s;
const { project, run, work, review, comments, get } = runnerKit(() => s);
before(async () => {
  s = await startServer();
});
after(async () => {
  await s.close();
  fs.rmSync(workDir, { recursive: true, force: true });
});

const namesIn = (text, dir = '/work/verify-1-abc') => {
  const tests = failedTests(dir);
  tests.read(Buffer.from(text));
  return tests.names();
};

test('what common test runners print names the tests that failed', () => {
  const jest = 'FAIL src/sum.test.js (5.1 s)\n  sum\n    ✓ adds (2 ms)\n    ✕ takes away (5 ms)\n\n  ● Console\n\n  ● sum › takes away\n\n    expect(received)';
  assert.deepEqual(namesIn(jest), ['src/sum.test.js', 'sum › takes away']);
  assert.deepEqual(namesIn(' ❯ src/a.test.ts (2 tests | 1 failed) 12ms\n\n FAIL  src/a.test.ts > suite > works\nAssertionError: no'), ['src/a.test.ts > suite > works']);
  assert.deepEqual(namesIn('=== short test summary info ===\nFAILED tests/test_a.py::test_b[x - 1] - assert 1 == 2\nERROR tests/test_c.py - ImportError: no\n=== 1 failed in 0.12s ==='), ['tests/test_a.py::test_b[x - 1]', 'tests/test_c.py']);
  assert.deepEqual(namesIn('FAIL: test_b (tests.test_a.Case)\nERROR: Could not install packages\nFAILED (failures=1)'), ['test_b (tests.test_a.Case)']);
  assert.deepEqual(namesIn('--- FAIL: TestA (0.01s)\n    --- FAIL: TestA/case (0.00s)\nFAIL\nFAIL\texample.com/pkg\t0.012s\n'), ['TestA', 'TestA/case', 'example.com/pkg']);
  assert.deepEqual(namesIn('test a::b ... FAILED\ntest a::c ... ok\ntest result: FAILED. 1 passed; 1 failed'), ['a::b']);
  assert.deepEqual(namesIn('  Failed Shop.Tests.Adds(x: 1) [12 ms]\n  Error Message:\n   no\nFailed!  - Failed: 1, Passed: 2'), ['Shop.Tests.Adds(x: 1)']);
  assert.deepEqual(namesIn('1..3\nok 1 one\nnot ok 2 two \\# more # time=5ms\nnot ok 3 three # TODO later\n# failed 1'), ['two # more']);
});

test('what names no test gives none, and so does a line that is far too long', () => {
  assert.deepEqual(namesIn('✖ 3 problems (3 errors, 0 warnings)\nError: it failed\nFAILED\nFAIL\nmake: *** [test] Error 1'), []);
  assert.deepEqual(namesIn(`not ok 1 - ${'x'.repeat(5000)}\n`), []);
});

test('names are read from output that is cut anywhere, coloured, or mixed with the other stream', () => {
  const listing = Buffer.from('✖ failing tests:\n\ntest at test/a.test.js:4:1\n\u001b[31m✖ breaks – always \u001b[90m(1.5ms)\u001b[39m\u001b[39m\n  Error: no\n');
  const tests = failedTests('/work/base-1-abc');
  for (const byte of listing) {
    tests.read(Buffer.from([byte]));
    tests.read(Buffer.from('warning\n'), 'err');
  }
  assert.deepEqual(tests.names(), ['test/a.test.js > breaks – always']);
  // Cut off before the list at the end, there is what it said on the way.
  assert.deepEqual(namesIn('✔ fine (1ms)\n✖ breaks (3.2ms)\n▶ next'), ['breaks']);
});

const SUITE = `import { test, describe, it } from 'node:test';
test('passes', () => {});
test('breaks: (always) # 1', () => { throw new Error('no'); });
test('is not made yet', { todo: true }, () => { throw new Error('no'); });
describe('group', () => { it('breaks inside', () => { throw new Error('not ok 7 - said by the test'); }); });
test('parent', async (t) => { await t.test('child', () => { throw new Error('no'); }); });
`;

for (const reporter of ['spec', 'tap']) {
  test(`Node's own runner: each failed test with its file, wherever the checkout is and whatever line it is on (${reporter})`, async () => {
    const found = [];
    for (const shift of ['', '\n\n// moved down\n']) {
      const dir = fs.mkdtempSync(path.join(workDir, 'node-'));
      fs.writeFileSync(path.join(dir, 'a.test.mjs'), shift + SUITE);
      fs.writeFileSync(path.join(dir, 'b.test.mjs'), "import './gone.mjs';\n");
      const tests = failedTests(dir);
      const out = await runCommand(`'${process.execPath}' --test --test-reporter=${reporter} a.test.mjs b.test.mjs`, dir, { timeoutMs: 60_000, onOutput: tests.read });
      assert.equal(out.passed, false);
      found.push(tests.names().sort());
    }
    assert.deepEqual(found[0], ['a.test.mjs > breaks inside', 'a.test.mjs > breaks: (always) # 1', 'a.test.mjs > child', 'b.test.mjs']);
    assert.deepEqual(found[1], found[0]);
  });
}

test('a failure is the same when a test that fails here fails there too, every time', () => {
  const failed = (names, more = {}) => ({ passed: false, ...(names && { failed_tests: names }), ...more });
  const twice = (first, second) => failed(first, { rerun: failed(second) });
  const says = (here, there) => {
    const { same, only_here: own } = compareFailures(here, there);
    return [same, own];
  };
  assert.deepEqual(says(twice(['a'], ['a']), twice(['a', 'b'], ['a'])), [true, []]);
  assert.deepEqual(says(twice(['a'], ['a']), twice(['b'], ['b'])), [false, ['a']]);
  // "a" may be a test that only this work has.
  assert.deepEqual(says(twice(['a', 'b'], ['a', 'b']), twice(['b'], ['b'])), [true, ['a']]);
  assert.deepEqual(says(twice(['a', 'b'], ['a', 'b']), twice(['b'], ['c'])), [false, ['a', 'b']]);
  // There it failed once and passed once: other tests failed the second time.
  assert.deepEqual(says(twice(['a'], ['a']), twice(['a'], ['b'])), [false, ['a']]);
  // Here only "a" failed both times, so "c" was chance.
  assert.deepEqual(says(twice(['a', 'c'], ['a']), twice(['a'], ['a'])), [true, []]);
  assert.deepEqual(says(failed(['a', 'c'], { beside_others: failed(['a']) }), twice(['a'], ['a'])), [true, []]);
  // Without names there is only the check as a whole, on both sides.
  assert.deepEqual(says(twice(), twice()), [true, []]);
  assert.deepEqual(says(twice(), twice(['b'], ['b'])), [false, []]);
  assert.deepEqual(says(twice(['a'], ['a']), twice()), [false, ['a']]);
  // It hangs only here.
  assert.deepEqual(says(failed(['a'], { timed_out: true }), twice(['a'], ['a'])), [false, []]);
  assert.deepEqual(says(failed(null, { timed_out: true }), failed(['b'], { timed_out: true })), [true, []]);
});

const jobsOf = (key) => s.app.kanban.q('SELECT * FROM runner_jobs WHERE task_id = ? ORDER BY id').all(s.app.kanban.taskRow(key).id);
const resultOf = (key, kind) => JSON.parse(jobsOf(key).filter((j) => j.kind === kind && j.result).at(-1).result).checks[0];
const fixTasks = async (key) => (await s.call('GET', `/api/tasks?project=${key}`)).body.filter((t) => /^Fix the base branch/.test(t.title));

// A project whose base branch was good once, which is when it can be blamed. onBase: shell that runs in checkouts of the base branch only,
// with $n: how many times it has run there. The check fails "own test" on work that has own.txt, and "shared test" where ok.txt isn't ok.
async function goodOnce(key, onBase, settings = {}) {
  const dir = fs.mkdtempSync(path.join(workDir, 'on-base-'));
  const ran = path.join(dir, 'ran');
  const command = `k=$(basename "$PWD" | cut -d- -f1); bad=0; no() { echo "not ok 1 - $1"; bad=1; }; echo "printed on $k"
if [ "$k" = base ]; then echo x >> '${ran}'; n=$(($(wc -l < '${ran}'))); ${onBase}; fi
test ! -f own.txt || no "own test"; grep -qx ok ok.txt || no "shared test"; exit $bad`;
  const repo = await project(key, { merge_queue: true, checks: [{ name: 'test', command, required: true }], ...settings });
  const { key: good } = await work(repo, key, { 'good.txt': '1\n' });
  await run(key);
  await review(good, 'accept');
  await run(key);
  assert.equal((await get(good)).status, 'done');
  return { repo, runsOnBase: () => (fs.existsSync(ran) ? fs.readFileSync(ran, 'utf8').split('\n').length - 1 : 0) };
}

const checkOf = (key) => s.app.kanban.settingsFor(s.app.kanban.projectRow(key).id).checks[0].command;

// Somebody repairs what was broken and closes the task for it.
async function repaired(key) {
  const [fix] = await fixTasks(key);
  assert.equal((await s.director('PATCH', `/api/tasks/${fix.key}`, { status: 'done' })).status, 200);
  await run(key);
}

test('the task for the base branch quotes what the base branch printed, and the job keeps both outputs', async () => {
  const { repo } = await goodOnce('QUOTE', ':');
  repo.commit({ 'ok.txt': 'someone broke main\n' }, 'break it');
  const { key } = await work(repo, 'QUOTE', { 'b.txt': 'b\n' });
  await run('QUOTE');
  assert.equal((await get(key)).status, 'review');
  const [fix, ...more] = await fixTasks('QUOTE');
  assert.equal(more.length, 0);
  const { description } = await get(fix.key);
  assert.ok(description.includes(`(it looked there because of ${key})`), description);
  assert.ok(description.includes('`test` on the base branch, where it fails `shared test`:\n```\nprinted on base\nnot ok 1 - shared test'), description);
  assert.doesNotMatch(description, /printed on verify/);

  const check = resultOf(key, 'verify');
  assert.match(check.output_tail, /^printed on verify\n/);
  assert.match(check.on_base.output_tail, /^printed on base\n/);
  assert.deepEqual([check.fails_on_base, check.on_base.passed, check.on_base.rerun.passed, check.on_base.failed_tests, check.only_here], [true, false, false, ['shared test'], undefined]);
});

test('a task whose failed test passes on the base branch, which fails another one, goes back to its author with its own failure', async () => {
  const { repo, runsOnBase } = await goodOnce('OTHER', 'no "busy computer"');
  const { key } = await work(repo, 'OTHER', { 'own.txt': 'x\n' });
  await run('OTHER');
  const back = await get(key);
  assert.deepEqual([back.status, back.assignee, runsOnBase()], ['todo', 'ann', 2]);
  assert.deepEqual(await fixTasks('OTHER'), []);
  const said = await comments(key);
  assert.ok(said.includes("both times it was run. Only with this work it fails `own test`. The base branch fails this check at the moment too, but not in the same way: there it fails `busy computer`. So this failure is the work's own:\n\n```\nprinted on verify\nnot ok 1 - own test"), said);
  const check = resultOf(key, 'verify');
  assert.deepEqual([check.only_here, check.on_base.failed_tests, check.fails_on_base], [['own test'], ['busy computer'], undefined]);
  assert.match(check.on_base.output_tail, /^printed on base\nnot ok 1 - busy computer/);
});

test('the same with Node’s own runner, as npm test prints it', async () => {
  const flag = path.join(fs.mkdtempSync(path.join(workDir, 'busy-')), 'busy');
  const files = {
    'sum.mjs': 'export const sum = (a, b) => a + b;\n',
    'sum.test.mjs': "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { sum } from './sum.mjs';\ntest('adds', () => assert.equal(sum(1, 2), 3));\n",
    // Fails on the base branch only, while the flag is there.
    'busy.test.mjs': `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport fs from 'node:fs';\ntest('answers in time', () => assert.ok(!process.cwd().includes('base-') || !fs.existsSync(${JSON.stringify(flag)})));\n`,
  };
  const repo = await project('NODE', { merge_queue: true, checks: [{ name: 'test', command: `'${process.execPath}' --test sum.test.mjs busy.test.mjs`, required: true }] });
  const { key: good } = await work(repo, 'NODE', files);
  await run('NODE');
  await review(good, 'accept');
  await run('NODE');
  assert.equal((await get(good)).status, 'done');
  fs.writeFileSync(flag, '');
  const { key } = await work(repo, 'NODE', { 'sum.mjs': 'export const sum = (a, b) => a - b;\n' });
  await run('NODE');
  assert.equal((await get(key)).status, 'todo');
  assert.deepEqual(await fixTasks('NODE'), []);
  assert.match(await comments(key), /Only with this work it fails `sum\.test\.mjs > adds`\..* there it fails `busy\.test\.mjs > answers in time`\./);
});

test('accepted work waits when its merge fails what the base branch fails, and goes back for what it fails itself once that is repaired', async () => {
  const { repo } = await goodOnce('MERGE', ':');
  const { key } = await work(repo, 'MERGE', { 'c.txt': 'c\n' });
  await run('MERGE');
  repo.commit({ 'ok.txt': 'someone broke main\n' }, 'break it');
  await review(key, 'accept');
  await run('MERGE');
  assert.equal((await get(key)).status, 'review');
  assert.equal((await fixTasks('MERGE')).length, 1);

  // This work passes when it is submitted, and fails "own test" once it is merged.
  const { repo: other } = await goodOnce('MERGE2', ':');
  const command = checkOf('MERGE2').replace('test ! -f own.txt ||', 'test ! -f late.txt || [ "$k" = verify ] ||');
  assert.equal((await s.director('PATCH', '/api/projects/MERGE2', { checks: [{ name: 'test', command, required: true }] })).status, 200);
  const late = await work(other, 'MERGE2', { 'late.txt': 'x\n' });
  await run('MERGE2');
  other.commit({ 'ok.txt': 'someone broke main\n' }, 'break it');
  await review(late.key, 'accept');
  await run('MERGE2');
  assert.equal((await get(late.key)).status, 'review');
  assert.equal((await fixTasks('MERGE2')).length, 1);
  other.commit({ 'ok.txt': 'ok\n' }, 'repair it');
  await repaired('MERGE2');
  assert.equal((await get(late.key)).status, 'todo');
  assert.match(await comments(late.key), /own test/);
});

test('work with a new test of its own waits when something is down that all tests need, also when several merges are tested together', async () => {
  const service = path.join(fs.mkdtempSync(path.join(workDir, 'service-')), 'up');
  fs.writeFileSync(service, '');
  const { repo } = await goodOnce('ALL', ':', { merge_batch_size: 4 });
  // The base branch doesn't have the new tests, so there only the shared one can fail.
  const command = checkOf('ALL').replace('grep -qx ok ok.txt ||', `if ! test -f '${service}'; then no "shared test"; for t in new-*.txt; do ! test -f $t || no "$t"; done; fi; grep -qx ok ok.txt ||`);
  assert.equal((await s.director('PATCH', '/api/projects/ALL', { checks: [{ name: 'test', command, required: true }] })).status, 200);
  const accepted = [await work(repo, 'ALL', { 'new-1.txt': '1\n' }), await work(repo, 'ALL', { 'new-2.txt': '2\n' })];
  await run('ALL');
  fs.rmSync(service);
  for (const { key } of accepted) await review(key, 'accept');
  const fine = await work(repo, 'ALL', { 'new-3.txt': '3\n' });
  const wrong = await work(repo, 'ALL', { 'new-4.txt': '4\n', 'own.txt': 'x\n' });
  await run('ALL');
  // Those that were tested together with the first one are tried again a little later.
  s.app.kanban.db.exec('UPDATE runner_jobs SET not_before = NULL');
  await run('ALL');
  for (const { key } of [...accepted, fine, wrong]) assert.equal((await get(key)).status, 'review', key);
  assert.equal((await fixTasks('ALL')).length, 1);
  assert.deepEqual(resultOf(fine.key, 'verify').on_base.failed_tests, ['shared test']);

  fs.writeFileSync(service, '');
  await repaired('ALL');
  assert.deepEqual(await Promise.all(accepted.map(async ({ key }) => (await get(key)).status)), ['done', 'done']);
  assert.equal((await get(fine.key)).verification.state, 'passed');
  assert.equal((await get(wrong.key)).status, 'todo');
  assert.match(await comments(wrong.key), /not ok 1 - own test/);
  assert.equal((await fixTasks('ALL')).length, 1);
});

test('the board takes the result of many failed checks with long output', async () => {
  // Also what each of them prints on the base branch, which was good once.
  const { repo } = await goodOnce('LONG', ':');
  const checks = Array.from({ length: 20 }, (_, i) => ({ name: `check ${i}`, command: "head -c 63000 /dev/zero | tr '\\0' x; echo; echo the end; exit 1", required: true }));
  assert.equal((await s.director('PATCH', '/api/projects/LONG', { checks })).status, 200);
  const { key } = await work(repo, 'LONG', { 'f.txt': 'f\n' });
  const log = await run('LONG');
  assert.doesNotMatch(log.join('\n'), /couldn't report/);
  const check = resultOf(key, 'verify');
  for (const output of [check.output_tail, check.on_base.output_tail]) assert.match(output, /^x+\nthe end\n?$/);
});

test('what fails on the base branch once and passes when it is run again holds up nothing, also when a task’s check led there', async () => {
  // The very test that fails with the work fails there too, but only the first time.
  const { repo, runsOnBase } = await goodOnce('CHANCE', 'test $n -gt 1 || no "own test"');
  const { key } = await work(repo, 'CHANCE', { 'own.txt': 'x\n' });
  const { key: next } = await work(repo, 'CHANCE', { 'd.txt': 'd\n' });
  await run('CHANCE');
  assert.equal(runsOnBase(), 2);
  assert.equal((await get(key)).status, 'todo');
  assert.deepEqual(await fixTasks('CHANCE'), []);
  assert.match(await comments(key), /It failed on the base branch once too, and passed there when it was run again:/);
  const check = resultOf(key, 'verify');
  assert.deepEqual([check.base_failed_first, check.on_base.rerun.passed, check.on_base.failed_tests], [true, true, ['own test']]);
  const other = await get(next);
  assert.deepEqual([other.status, other.verification.state, other.verification.waits_for], ['review', 'passed', undefined]);
});

test('a test that fails on the base branch once holds up nothing either when another one fails there the second time', async () => {
  const { repo, runsOnBase } = await goodOnce('TURNS', 'if test $n -gt 1; then no "busy computer"; else no "own test"; fi');
  const { key } = await work(repo, 'TURNS', { 'own.txt': 'x\n' });
  await run('TURNS');
  assert.equal(runsOnBase(), 2);
  assert.equal((await get(key)).status, 'todo');
  assert.deepEqual(await fixTasks('TURNS'), []);
});

test('a runner from before this doesn’t say what the base branch printed, and then the task says whose output it quotes', async () => {
  const { repo } = await goodOnce('OLD', ':');
  const { key } = await work(repo, 'OLD', { 'b.txt': 'b\n' });
  const client = runnerClient({ url: s.base, projects: ['OLD'], name: 'runner' });
  const job = await client.claim(0);
  const base = repo.git('rev-parse', 'main');
  assert.equal((await client.finish(job.id, { status: 'failed', lease: job.lease, base_sha: base, base_broken: ['test'], checks: [{ name: 'test', passed: false, duration_ms: 5, output_tail: 'from the work' }] })).status, 'failed');
  const [fix] = await fixTasks('OLD');
  const { description } = await get(fix.key);
  assert.ok(description.includes(`\`test\` on the work of ${key}. The runner is older than the board, so what it printed on the base branch isn't known:\n\`\`\`\nfrom the work`), description);
});

test('the board keeps only so many names, each on one line, and refuses what is no list', async () => {
  const { repo } = await goodOnce('MANY', ':');
  const { key } = await work(repo, 'MANY', { 'b.txt': 'b\n' });
  const client = runnerClient({ url: s.base, projects: ['MANY'], name: 'runner' });
  const job = await client.claim(0);
  const names = Array.from({ length: 30 }, (_, i) => `test\n\`${i}\``);
  const send = (own) => client.finish(job.id, { status: 'failed', lease: job.lease, checks: [{ name: 'test', passed: false, duration_ms: 5, output_tail: 'no', only_here: own, on_base: { passed: false, duration_ms: 5, output_tail: 'other' } }] });
  await assert.rejects(send('all'), /checks\[0\]\.only_here must be an array/);
  await send(names);
  assert.equal(resultOf(key, 'verify').only_here.length, 20);
  assert.match(await comments(key), /Only with this work it fails `test '0'`, `test '1'`, `test '2'`, `test '3'`, `test '4'` and more\. The base branch fails this check at the moment too, but not in the same way\. So/);
});
