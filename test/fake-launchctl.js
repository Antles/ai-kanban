// A pretend `launchctl` for tests: it runs what a job's file says, the way launchd does, and starts it again when it ends badly. Nothing
// is asked of the real one. FAKE_LAUNCHD is a folder with <label>.pid for each job that is loaded, and calls.txt.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const me = fileURLToPath(import.meta.url);
const plain = (text) => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const strings = (text) => [...text.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => plain(m[1]));
const after = (xml, key, end) => new RegExp(`<key>${key}</key>\\s*([\\s\\S]*?${end})`).exec(xml)?.[1] ?? '';

export function readJob(file) {
  const xml = fs.readFileSync(file, 'utf8');
  const env = after(xml, 'EnvironmentVariables', '</dict>');
  const names = [...env.matchAll(/<key>([\s\S]*?)<\/key>/g)].map((m) => plain(m[1]));
  return {
    label: strings(after(xml, 'Label', '</string>'))[0],
    args: strings(after(xml, 'ProgramArguments', '</array>')),
    cwd: strings(after(xml, 'WorkingDirectory', '</string>'))[0],
    log: strings(after(xml, 'StandardOutPath', '</string>'))[0],
    env: Object.fromEntries(names.map((n, i) => [n, strings(env)[i]])),
  };
}

export function installLaunchd(dir) {
  const state = path.join(dir, 'launchd');
  fs.mkdirSync(state);
  fs.writeFileSync(path.join(state, 'calls.txt'), '');
  const file = path.join(state, 'launchctl');
  fs.writeFileSync(file, `#!/bin/sh\nFAKE_LAUNCHD='${state}' exec '${process.execPath}' '${me}' "$@"\n`, { mode: 0o755 });
  return { state, file, calls: () => fs.readFileSync(path.join(state, 'calls.txt'), 'utf8') };
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const pidOf = (label) => {
  const file = path.join(process.env.FAKE_LAUNCHD, `${label}.pid`);
  const pid = fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0;
  return pid && alive(pid) ? pid : 0;
};

function supervise(file) {
  const job = readJob(file);
  const log = fs.openSync(job.log, 'a');
  let child;
  let over = false;
  const run = () => {
    // launchd gives a job no more of its surroundings than this.
    const { HOME, TMPDIR, USER } = process.env;
    child = spawn(job.args[0], job.args.slice(1), { cwd: job.cwd, env: { HOME, TMPDIR, USER, ...job.env }, stdio: ['ignore', log, log] });
    child.on('exit', (code) => (over || code === 0 ? process.exit(0) : setTimeout(run, 300)));
  };
  process.on('SIGTERM', () => {
    over = true;
    child.kill('SIGTERM');
  });
  run();
}

async function main([command, ...args]) {
  if (command === 'supervise') return supervise(args[0]);
  fs.appendFileSync(path.join(process.env.FAKE_LAUNCHD, 'calls.txt'), `${[command, ...args].join(' ')}\n`);
  if (command === 'enable') return;
  if (command === 'bootstrap') {
    const { label } = readJob(args[1]);
    if (pidOf(label)) throw new Error('Bootstrap failed: 5: Input/output error');
    const child = spawn(process.execPath, [me, 'supervise', args[1]], { detached: true, stdio: 'ignore' });
    fs.writeFileSync(path.join(process.env.FAKE_LAUNCHD, `${label}.pid`), String(child.pid));
    child.unref();
    return;
  }
  const pid = pidOf(args[0].split('/').at(-1));
  if (!pid) throw new Error('Could not find service');
  if (command === 'bootout') process.kill(pid, 'SIGTERM');
}

if (process.env.FAKE_LAUNCHD && process.argv[1] === me) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err.message);
    process.exit(113);
  });
}
