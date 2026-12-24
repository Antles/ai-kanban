// Processes that were written down, to find them again later. A number alone says little: once its process is gone, any other program can
// get it, and after a restart of the machine most do. So the moment when it started is kept with it.
import { execFile } from 'node:child_process';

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
