// Ending a command with all that it started (KB-91): one signal can miss a process, and what can't be ended is said.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import { runCli } from '../scripts/loop-worker.js';
import { endGroup } from '../scripts/processes.js';
import { runCommand } from '../scripts/runner.js';

const kill = process.kill.bind(process);
const cwd = os.tmpdir();
// Puts something between the signals and the groups they are for. fn(real, nth) stands in for the nth signal to a group.
function between(t, fn) {
  const sent = new Map();
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid >= 0) return kill(pid, signal);
    const signals = sent.get(-pid) ?? sent.set(-pid, []).get(-pid);
    signals.push(signal);
    return fn(() => kill(pid, signal), signals.length);
  });
  return sent;
}
const refuse = () => {
  throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
};
const isGone = (group) => assert.throws(() => kill(-group, 0), { code: 'ESRCH' });

test('a command is over only once its group is gone, also when the first signals miss it', async (t) => {
  const sent = between(t, (real, nth) => (nth <= 4 ? true : real()));
  const [check, cli] = await Promise.all([
    runCommand('sleep 30 & sleep 30', cwd, { timeoutMs: 100 }),
    runCli({ bin: '/bin/sh', args: ['-c', 'sleep 30 & sleep 30'], env: {} }, { cwd, timeoutMs: 100 }),
  ]);
  assert.deepEqual([check.timed_out, check.output_tail, cli.timedOut, cli.left], [true, '', true, undefined]);
  assert.equal(sent.size, 2);
  for (const [group, signals] of sent) {
    isGone(group);
    // Stopped first, so that no shell goes on to its next command when what it waits for is killed before it is.
    assert.deepEqual(signals.slice(0, 6), ['SIGSTOP', 'SIGKILL', 'SIGSTOP', 'SIGKILL', 'SIGSTOP', 'SIGKILL']);
  }
});

test('what a command leaves behind when it ends by itself is ended as well', async (t) => {
  const sent = between(t, (real, nth) => (nth <= 2 ? true : real()));
  const out = await runCommand('sleep 30 & echo done', cwd, { timeoutMs: 20_000 });
  assert.deepEqual([out.passed, out.output_tail], [true, 'done\n']);
  isGone([...sent.keys()][0]);
});

test('what can’t be ended is said, with the reason, and nobody waits for it', async (t) => {
  const sent = between(t, refuse);
  try {
    const [check, cli] = await Promise.all([
      runCommand('echo began; sleep 31', cwd, { timeoutMs: 300 }),
      runCli({ bin: '/bin/sh', args: ['-c', 'sleep 32; true'], env: {} }, { cwd, timeoutMs: 300 }),
    ]);
    assert.deepEqual([check.passed, check.timed_out, cli.timedOut, cli.code], [false, true, true, null]);
    assert.match(check.output_tail, /^began\n+Not everything that this had started could be ended \(kill EPERM\)\. Still running: .*\d+ sleep 31/);
    assert.match(cli.left, /\(kill EPERM\)\. Still running: .*\d+ sleep 32/);
  } finally {
    for (const group of sent.keys()) kill(-group, 'SIGKILL');
  }
});

test('a group in which nothing runs any more is gone, whatever a signal to it says', async (t) => {
  const { pid } = spawnSync('true');
  // As macOS and Linux answer for one that has ended while its parent hasn't asked about it.
  for (const answer of [refuse, () => true]) {
    const sent = between(t, answer);
    assert.equal(await endGroup(pid), null);
    assert.ok(sent.get(pid).length <= 4, 'without trying for long');
    t.mock.restoreAll();
  }
});
