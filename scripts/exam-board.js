// One version of the lead in the exam (scripts/lead-exam.js): its own copy of the code, a board of its own that starts empty, and its own worker.
// What a version is asked goes over the same doors that people and agents use (its HTTP API and `npm run loop`), so an older one can take the
// exam as it is.
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import path from 'node:path';
import { apartEnv } from './agents.js';
import { afterAwake } from './awake.js';
import { endGroup } from './processes.js';
import { git } from './runner.js';

const NODE = ['--disable-warning=ExperimentalWarning'];
const START_MS = 30_000;
// A worker that is told to stop ends its agent and hands back first (HAND_BACK_MS in loop-bridge.js).
const STOP_MS = 10_000;
const PORTS = 5;
const OUTPUT_KEEP = 256 * 1024;

// What may be shown to whoever runs the exam, and saved. Any other error can quote a case, so the exam doesn't show its words.
export class Shown extends Error {}

// The project and the names on the board. They say nothing of an exam, and no project of a real board should have this key.
export const PROJECT = 'WRKQ';
export const [BUILDER, EXAMINEE] = ['builder', 'reviewer'];

// The files of a commit, without git's folder: neither its history nor what came after it.
export async function copyCode(repo, commit, dir) {
  const env = { GIT_INDEX_FILE: `${dir}.index` };
  await git(repo, ['read-tree', commit], { env });
  await git(repo, ['checkout-index', '--all', '--quiet', `--prefix=${dir}${path.sep}`], { env });
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

// Starts a program of this version in a process group of its own. note: is told which processes run, so that the next exam can end what a killed
// one left. stop() lets it end by itself first.
function start(code, args, { env = {}, note, output = false }) {
  const child = spawn(process.execPath, [...NODE, ...args], { cwd: code, env: apartEnv(env), stdio: ['ignore', output ? 'pipe' : 'ignore', output ? 'pipe' : 'ignore'], detached: true });
  const program = { said: '', over: false };
  program.ended = new Promise((resolve) => {
    const end = () => {
      program.over = true;
      resolve();
    };
    child.on('error', end);
    child.on('exit', (code) => {
      program.code = code;
      end();
    });
  });
  for (const from of output ? [child.stdout, child.stderr] : []) from.on('data', (d) => (program.said = (program.said + d).slice(-OUTPUT_KEEP)));
  if (child.pid) note.started(child.pid);
  program.stop = async () => {
    if (!program.over) {
      child.kill('SIGTERM');
      let timer;
      await Promise.race([program.ended, new Promise((resolve) => (timer = setTimeout(resolve, STOP_MS)))]);
      clearTimeout(timer);
    }
    if (child.pid) {
      await endGroup(child.pid);
      note.ended(child.pid);
    }
  };
  return program;
}

// Starts the board on a port. Null if somebody took the port in the meantime. It is up once it says so itself: whatever answers on the port could
// be another exam's board, or a real one.
async function startOn(port, code, { data, note }) {
  const env = { HOST: '127.0.0.1', PORT: String(port), DB_PATH: path.join(data, 'kanban.db'), BACKUP_DIR: path.join(data, 'backups'), BACKUP_HOURS: '0' };
  const program = start(code, ['src/index.js'], { env, note, output: true });
  for (const until = Date.now() + START_MS; !program.said.includes(`AI Kanban listening on http://localhost:${port}\n`); await new Promise((r) => setTimeout(r, 50))) {
    if (!program.over && Date.now() < until) continue;
    await program.stop();
    if (/EADDRINUSE|Port \d+ is taken/.test(program.said)) return null;
    throw new Shown("the board of this version didn't start");
  }
  return program;
}

// The board of a version, with nothing on it. Never the live one: it gets a free port and a new file for its data.
export async function openBoard(code, { data, note, port: pick = freePort }) {
  let port, program;
  for (let left = PORTS; left && !program; left--) {
    port = await pick();
    program = await startOn(port, code, { data, note });
  }
  if (!program) throw new Shown(`the board of this version found no free port in ${PORTS} tries`);
  const url = `http://127.0.0.1:${port}`;
  // person: as somebody at the page. What the board answers to a refused call can quote the case, so only the call is named.
  const ask = async (method, at, body, { agent = BUILDER, person = false } = {}) => {
    const res = await fetch(`${url}${at}`, { method, headers: { 'content-type': 'application/json', 'x-agent': agent, ...(person && { 'x-role': 'director' }) }, ...(body && { body: JSON.stringify(body) }) });
    if (!res.ok) throw new Shown(`the board of this version refused ${method} ${at} (HTTP ${res.status})`);
    return res.json();
  };
  return { url, ask, close: program.stop };
}

// Lets this version's own worker do one turn. agent: a seat of the exam. minutes: what a turn may take, as the worker is told. most: how many of
// them are left of the exam's own limit. Returns {said, why: null | "timeout" | "limit" | "stopped", failed: whether the worker itself ended
// with an error, minutes}.
export async function oneTurn(code, { url, agent, agentsFile, minutes, most, signal, note }) {
  const args = ['scripts/loop-bridge.js', PROJECT, '--url', url, '--agents', `${EXAMINEE}=${agent}`, ...(agentsFile ? ['--agents-file', agentsFile] : []), '--once', '--no-runner', '--turn-timeout', String(minutes)];
  const from = Date.now();
  const program = start(code, args, { note, output: true });
  let cut;
  const over = new Promise((resolve) => (cut = resolve));
  // The worker keeps to its time by itself. One that doesn't is ended a minute later.
  const own = minutes + 1;
  const timer = afterAwake(Math.min(own, most) * 60_000, () => cut(most < own ? 'limit' : 'timeout'));
  const stopped = () => cut('stopped');
  if (signal.aborted) stopped();
  signal.addEventListener('abort', stopped, { once: true });
  const why = (await Promise.race([program.ended, over])) ?? null;
  const slept = timer.slept();
  timer.clear();
  signal.removeEventListener('abort', stopped);
  const failed = program.over && program.code !== 0;
  await program.stop();
  return { said: program.said, why, failed, minutes: Math.max(0, Date.now() - from - slept) / 60_000 };
}
