// Processes that were written down, to find them again later. A number alone says little: once its process is gone, any other program can
// get it, and after a restart of the machine most do. So the moment when it started is kept with it.
import { execFile } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

// ps tells whole seconds, and a program needs a moment before it can look at the clock itself.
const NEAR_MS = 3000;

// This process, or one that it starts right now: {pid, started}.
export const thisProcess = () => ({ pid: process.pid, started: Math.round(performance.timeOrigin) });
export const newProcess = (pid) => ({ pid, started: Date.now() });

const isThere = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
};

// When a process started, in ms, or null when this machine can't say.
const startOf = (pid) =>
  new Promise((resolve) => {
    execFile('ps', ['-o', 'lstart=', '-p', String(pid)], { env: { PATH: process.env.PATH, LC_ALL: 'C', TZ: 'UTC0' } }, (err, stdout) => resolve(err ? null : Date.parse(`${stdout.trim()} UTC`) || null));
  });

// Whether the process that was written down is still there.
export async function isStill({ pid, started } = {}) {
  if (!Number.isInteger(pid) || pid <= 0 || !isThere(pid)) return false;
  if (!started) return true;
  const at = await startOf(pid);
  return at === null || Math.abs(at - started) <= NEAR_MS;
}

// ---- Process groups: a program that was started with `detached`, and all that it started.
//
// One SIGKILL to a group doesn't end it for certain, on macOS at least (measured for KB-91):
//  - A process that is being created at that moment is missed, and goes on without its parent.
//  - The members are killed one after another. When the "sleep" in `sleep 1; touch x` goes first, its shell can get to the "touch" before its
//    own turn comes. Nothing outlives the group then, but the file is there. So all of them are stopped first: a shell doesn't go on for that.
// So whoever has to know that a group is gone asks endGroup, which looks, and tries again.

// How long it waits before each look. A busy machine takes a moment to clear a process away.
const LOOKS_MS = [10, 40, 50, 100, 300, 500, 1000];

// Kills a group once. Returns null, or the error: ESRCH when there is none any more.
export function killGroup(pid) {
  try {
    process.kill(-pid, 'SIGSTOP');
    process.kill(-pid, 'SIGKILL');
    return null;
  } catch (err) {
    return err;
  }
}

// What still runs in a group, as "<pid> <command>", or null when this machine can't say. A process that has ended but that its parent hasn't
// asked about (Z) doesn't run. The group is still there because of it, and a signal to it fails with EPERM on macOS and works on Linux.
const runningIn = (pid) =>
  new Promise((resolve) => {
    const columns = ['pid', 'pgid', 'stat', 'args'].flatMap((name) => ['-o', `${name}=`]);
    execFile('ps', ['-A', ...columns], { env: { PATH: process.env.PATH, LC_ALL: 'C' }, maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve(null);
      const all = stdout.split('\n').map((line) => line.trim().split(/\s+/));
      const running = all.filter(([, group, stat]) => Number(group) === pid && !stat.startsWith('Z'));
      resolve(running.map(([member, , , ...command]) => `${member} ${command.join(' ').slice(0, 200)}`));
    });
  });

// Kills a group until it is gone. Returns null, or, after about two seconds, a line that says what is left and why.
export async function endGroup(pid) {
  let refused = killGroup(pid);
  let left = null;
  for (const ms of LOOKS_MS) {
    if (refused?.code === 'ESRCH') return null;
    await sleep(ms);
    refused = killGroup(pid);
    if (refused?.code === 'ESRCH') return null;
    left = await runningIn(pid);
    if (left && !left.length) return null;
  }
  // Without ps, nobody can tell whether what takes the signals still runs.
  if (!left && !refused) return null;
  return `Not everything that this had started could be ended${refused ? ` (${refused.message})` : ''}.${left ? ` Still running: ${left.join(', ')}` : ''}`;
}

// Calls fn(signal, again) when somebody ends this program. again: they did before. Under "npm run" one Ctrl-C arrives twice, from the
// terminal and passed on by npm, so what comes right after another of its kind is the same one.
const SAME_MS = 500;
export function onStop(signals, fn) {
  let last = null;
  for (const signal of signals) {
    process.on(signal, () => {
      const at = performance.now();
      if (last?.signal === signal && at - last.at < SAME_MS) return;
      const again = last !== null;
      last = { signal, at };
      fn(signal, again);
    });
  }
}

// Whatever read this program's output can go before it: a window that is closed, or "tee" at Ctrl-C. It still has work to hand back then.
export function outliveReader() {
  for (const out of [process.stdout, process.stderr]) out.on('error', () => {});
}
