// The Director key and the runner key of the shell stay with the board and the runner (KB-123).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { startServer, tempRepo } from './helpers.js';
import { GitReader } from '../src/git.js';
import { agentCommand, agentSpec, loadAgents, runnerEnv } from '../scripts/agents.js';
import { trustQuestion } from '../scripts/folder-trust.js';
import { HOSTS } from '../scripts/git-hosts.js';
import { ensureBoard } from '../scripts/lead.js';
import { tmuxScreen } from '../scripts/loop-agent-runner.js';
import { execChild, parseBridgeArgs } from '../scripts/loop-bridge.js';
import { runCli } from '../scripts/loop-worker.js';
import { git, runCommand } from '../scripts/runner.js';

const SHELL = { KANBAN_DIRECTOR_KEY: 'director-1', DIRECTOR_KEY: 'director-2', KANBAN_RUNNER_KEY: 'runner-1', RUNNER_KEY: 'runner-2' };
const NAMES = Object.keys(SHELL);

// Runs the rest of a test as if these had been exported in the shell.
function inShell(t, vars) {
  const before = Object.fromEntries(Object.keys(vars).map((name) => [name, process.env[name]]));
  Object.assign(process.env, vars);
  t.after(() => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}
const tmp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-keys-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const program = (dir, name) => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, '#!/bin/sh\nenv\n', { mode: 0o755 });
  return file;
};
const seen = (printed, what) => {
  assert.match(printed, /^PATH=/m, `${what} printed its environment`);
  assert.deepEqual(NAMES.filter((name) => new RegExp(`^${name}=`, 'm').test(printed)), [], what);
};

test('no program that the loop or the runner starts gets the Director key or the runner key of the shell', async (t) => {
  inShell(t, SHELL);
  const dir = tmp(t);
  const repo = tempRepo();
  t.after(() => fs.rmSync(repo.dir, { recursive: true, force: true }));
  const env = program(dir, 'env-printer');
  const at = { cwd: dir, timeoutMs: 20_000 };

  seen((await execChild(env, [], { cwd: dir })).stdout, 'a program of the bridge');
  seen((await runCli({ bin: env, args: [], env: {} }, at)).stdout, 'an agent that builds or reviews');
  seen((await runCli({ bin: env, args: [], env: {}, apart: true }, at)).stdout, 'a turn of the lead');
  seen((await runCommand(env, dir, at)).output_tail, 'a check');
  seen((await git(repo.dir, ['-c', 'alias.show-env=!env', 'show-env'])).stdout, 'git of the runner');

  const binary = GitReader.binary;
  GitReader.binary = env;
  t.after(() => (GitReader.binary = binary));
  seen(await new GitReader(dir).run('log'), 'git that reads for the board');

  program(dir, 'gh');
  seen(await HOSTS.github.token('github.example', {}, { ...process.env, PATH: `${dir}:${process.env.PATH}` }), 'the program of a git host');

  const heard = path.join(dir, 'heard.txt');
  const { PATH } = process.env;
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.writeFileSync(path.join(dir, 'bin', 'git'), `#!/bin/sh\nenv > '${heard}'\n`, { mode: 0o755 });
  fs.mkdirSync(path.join(dir, '.codex'));
  process.env.PATH = `${path.join(dir, 'bin')}:${PATH}`;
  try {
    await trustQuestion({ trust: 'codex', bin: 'codex' }, dir, { env: { HOME: dir } });
  } finally {
    process.env.PATH = PATH;
  }
  seen(fs.readFileSync(heard, 'utf8'), 'git of the look at which folders are trusted');

  let given;
  await tmuxScreen('%1', (bin, args, options, done) => done(null, (given = options.env))).read();
  assert.deepEqual(NAMES.filter((name) => name in given), [], 'tmux');
});

test('the runner that the loop starts still gets the runner key, and not the Director key', () => {
  const env = runnerEnv({}, { ...SHELL, PATH: 'p' });
  assert.deepEqual(env, { PATH: 'p', KANBAN_RUNNER_KEY: 'runner-1', RUNNER_KEY: 'runner-2' });
});

test('a board that the lead starts gets the keys it was given, and no other name of them', async (t) => {
  inShell(t, SHELL);
  const dir = tmp(t);
  const out = path.join(dir, 'env.json');
  const server = path.join(dir, 'board.mjs');
  fs.writeFileSync(
    server,
    `import fs from 'node:fs';
import http from 'node:http';
fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.env));
http.createServer((req, res) => res.end(JSON.stringify({ ok: true, version: '0' }))).listen(Number(process.env.PORT), '127.0.0.1');
`,
  );
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));

  const files = { data: path.join(dir, 'data'), env: path.join(dir, '.env') };
  fs.mkdirSync(files.data);
  const board = await ensureBoard({ url: `http://127.0.0.1:${port}`, apiKey: 'api', directorKey: 'director-1', runnerKey: 'runner-1' }, { files, server, exec: async () => ({ stdout: '' }) });
  t.after(() => process.kill(board.started));
  const env = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.deepEqual(Object.fromEntries(NAMES.filter((name) => name in env).map((name) => [name, env[name]])), { DIRECTOR_KEY: 'director-1', RUNNER_KEY: 'runner-1' });
});

test('an agent still reaches a board that has a key, also when the shell has it as API_KEY', async (t) => {
  const s = await startServer({ apiKey: 'board-key', directorKey: 'director-2', runnerKey: 'runner-2' });
  t.after(() => s.close());
  inShell(t, { ...SHELL, API_KEY: 'board-key' });
  const { KANBAN_API_KEY } = process.env;
  delete process.env.KANBAN_API_KEY;
  t.after(() => KANBAN_API_KEY !== undefined && (process.env.KANBAN_API_KEY = KANBAN_API_KEY));

  const { apiKey } = parseBridgeArgs(['APP'], process.env);
  const { env } = agentCommand(agentSpec('claude', loadAgents({ env: {}, file: undefined })), 'headless', { prompt: 'p', board: s.base, apiKey });
  const script = `fetch('${s.base}/api/projects', { headers: { authorization: 'Bearer ' + process.env.KANBAN_API_KEY } })
    .then((r) => console.log(JSON.stringify({ status: r.status, others: ['API_KEY', 'DIRECTOR_KEY', 'RUNNER_KEY'].filter((n) => n in process.env) })))`;
  const run = await runCli({ bin: process.execPath, args: ['-e', script], env }, { cwd: os.tmpdir(), timeoutMs: 20_000 });
  assert.deepEqual(JSON.parse(run.stdout), { status: 200, others: [] });
});
