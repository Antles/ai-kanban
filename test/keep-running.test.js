// The lead in the background, day after day (KB-112): started at login, waiting for its board, shown and stopped by one command each.
// launchctl and caffeinate are pretend ones. What they are given is run for real, from a copy of this repo.
import { describe, test as single, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Login, labelOf, nodePath, plistOf } from '../scripts/at-login.js';
import { ensureBoard, parseLeadArgs, startLead } from '../scripts/lead.js';
import { thisProcess } from '../scripts/processes.js';
import { installFakes } from './fake-agent-cli.js';
import { fakeGitHub, TOKEN } from './fake-git-host.js';
import { installLaunchd, readJob } from './fake-launchctl.js';
import { tempRepo } from './helpers.js';

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mac = process.platform === 'darwin';
const SCRIPT = process.env.PATH.split(':').map((d) => path.join(d, 'script')).find((f) => fs.existsSync(f));
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'keep-running-')));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ends = [];
// Each test that starts leads has a Mac of its own, and most of the time they wait. So they run side by side.
const tests = [];
const test = (...args) => tests.push(args);
// How long an agent waits for the board to have something, and between two tries: with the usual 25 seconds that is most of what a test takes.
const QUICK = ['--wait', '1', '--poll', '1'];
after(async () => {
  for (const end of ends) await end();
  fs.rmSync(tmp, { recursive: true, force: true });
});
async function until(what, check, ms = 60_000) {
  for (const stop = Date.now() + ms; Date.now() < stop; await sleep(100)) {
    const found = await check();
    if (found) return found;
  }
  throw new Error(`Never came: ${what}`);
}
async function freePort() {
  const server = createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  await new Promise((r) => server.close(r));
  return port;
}

test('the job says what to run, in words that launchd reads, and has no key in it', async () => {
  const job = { label: 'ai-kanban.lead.app.8080', args: ['/opt/node', 'scripts/lead.js', '/Users/x/my & "odd" <repo>', '--background'], cwd: '/srv/ai kanban', log: '/tmp/a.log', env: { PATH: '/usr/bin:/opt/a & b' } };
  const file = path.join(tmp, 'a.plist');
  fs.writeFileSync(file, plistOf(job));
  assert.deepEqual(readJob(file), job);
  if (mac) assert.match(execFileSync('plutil', ['-lint', file], { encoding: 'utf8' }), /OK/);
  assert.equal(labelOf('APP', 'http://localhost:8080'), 'ai-kanban.lead.app.8080');

  // An update of Node takes the folder of the old version away. The link to it stays.
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin);
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  assert.equal(nodePath({ PATH: `/nowhere:${bin}:/usr/bin` }), path.join(bin, 'node'));
  assert.equal(nodePath({ PATH: '/nowhere' }), process.execPath);
});

test('a job that launchd refuses leaves nothing behind, and elsewhere than on a Mac it says so before it starts anything', async () => {
  const folder = path.join(tmp, 'agents');
  const exec = async (bin, args) => {
    if (args[0] === 'enable') return { stdout: '', stderr: '' };
    throw new Error(args[0] === 'bootstrap' ? 'Bootstrap failed: 125' : 'not found');
  };
  const login = new Login({ exec, folder, uid: 501, platform: 'darwin' });
  await assert.rejects(login.turnOn({ label: 'x', args: [], cwd: '/', log: '/dev/null', env: {} }), /Bootstrap failed/);
  assert.deepEqual(fs.readdirSync(folder), []);
  assert.equal(await login.turnOff('x'), false);
  const linux = new Login({ exec, folder, platform: 'linux' });
  await assert.rejects(startLead(parseLeadArgs([tmp, '--keep-running'], {}), { login: linux }), /is for a Mac/);
});

test('a board that a lead worked with before is waited for, and never replaced by an empty one', async () => {
  const files = { env: path.join(tmp, 'w', '.env'), data: path.join(tmp, 'w', 'data') };
  fs.mkdirSync(files.data, { recursive: true });
  const url = `http://localhost:${await freePort()}`;
  const docker = (code) => async () => {
    throw Object.assign(new Error('Cannot connect to the Docker daemon'), { code });
  };
  const never = path.join(tmp, 'never.js');
  const refused = async (board, exec, why) => {
    const before = fs.readdirSync(files.data);
    await assert.rejects(ensureBoard({ url, ...board }, { files, exec, server: never }), why);
    assert.deepEqual(fs.readdirSync(files.data), before);
  };
  const volume = async () => ({ stdout: 'aikanban_kanban-data\n' });
  await refused({ ours: false }, docker('ENOENT'), /Your board was there before/);
  fs.writeFileSync(files.env, 'COMPOSE_PROJECT_NAME=mine\n');
  await refused({}, docker(1), /Docker isn't running\. The settings in .* say that your board is in Docker/);
  // One from long ago in this folder is no better than an empty one, unless it is the one that the lead worked with.
  fs.writeFileSync(path.join(files.data, 'kanban.db'), 'old');
  await refused({ ours: false }, docker('ENOENT'), /Your board was there before/);
  await refused({}, docker(1), /say that your board is in Docker/);
  await refused({}, volume, /You have a board in Docker[\s\S]*To use the one in .*kanban\.db instead, start that with npm start/);
  await assert.rejects(ensureBoard({ url, ours: true }, { files, exec: volume, server: never }), /The board didn't start/);
});

// As the terminal does it: everything that the command started gets the signal.
function endGroup(child, signal) {
  try {
    process.kill(-child.pid, signal);
  } catch {}
}

// A copy of this repo, a repo to work on, pretend CLIs and a pretend launchd, as on somebody's Mac.
async function machine({ url } = {}) {
  const home = fs.mkdtempSync(path.join(tmp, 'mac-'));
  const kanban = path.join(home, 'ai-kanban');
  for (const part of ['src', 'scripts', 'public', 'package.json', 'docs']) fs.cpSync(path.join(HERE, part), path.join(kanban, part), { recursive: true });
  const port = await freePort();
  fs.writeFileSync(path.join(kanban, '.env'), `KANBAN_PORT=${port}\n${url ? 'KANBAN_API_KEY=\n' : ''}`);
  const fakes = installFakes({ claude: {}, codex: {} });
  const launchd = installLaunchd(home);
  // Not called "bin": a git that is linked into one takes the folder around it for where all of git is.
  const bin = path.join(home, 'tools');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'caffeinate'), `#!/bin/sh\necho "$@" >> '${home}/caffeinate.txt'\n`, { mode: 0o755 });
  for (const tool of ['git', 'sh', 'ps', 'grep', 'cat', 'env', 'npm', 'node', 'sleep']) {
    const at = process.env.PATH.split(':').map((d) => path.join(d, tool)).find((f) => fs.existsSync(f));
    if (at) fs.symlinkSync(at, path.join(bin, tool));
  }
  const repo = tempRepo({ named: true });
  repo.commit({ 'package.json': JSON.stringify({ name: 'app', scripts: { test: 'node --test' } }), 'app.test.js': "import('node:test').then(({ test }) => test('works', () => {}));\n" }, 'Start');
  const env = { HOME: home, TMPDIR: os.tmpdir(), USER: 'x', PATH: `${bin}:${fakes.bin}:${launchd.state}`, ANTHROPIC_API_KEY: 'sk-not-real', KANBAN_MAIL_FILE: path.join(home, 'mail.json') };
  const lead = (...args) =>
    new Promise((resolve) => {
      execFile(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(kanban, 'scripts', 'lead.js'), ...args], { cwd: home, env, timeout: 90_000 }, (err, stdout, stderr) => resolve({ code: err?.code ?? 0, out: `${stdout}\n${stderr}` }));
    });
  // As in a window that stays open: {child, out(), done}. A test that fails leaves none behind.
  const windows = [];
  const open = (...args) => inWindow(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(kanban, 'scripts', 'lead.js'), ...args], home);
  const openWithNpm = (...args) => inWindow('npm', ['run', '--silent', 'lead', '--', ...args], kanban);
  // The same in a terminal, which a pipe is not: script(1) makes one.
  const openInTerminal = (...args) => {
    const command = [process.execPath, '--disable-warning=ExperimentalWarning', path.join(kanban, 'scripts', 'lead.js'), ...args];
    return inWindow(SCRIPT, mac ? ['-q', '/dev/null', ...command] : ['-qec', command.map((a) => `'${a}'`).join(' '), '/dev/null'], home);
  };
  const inWindow = (bin, args, cwd) => {
    const child = spawn(bin, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    windows.push(child);
    let said = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (d) => (said += d));
    return { child, out: () => said, done: new Promise((r) => child.on('exit', (code) => r(code))) };
  };
  const data = path.join(kanban, 'data');
  const agents = path.join(home, 'Library', 'LaunchAgents');
  const plist = () => (fs.existsSync(agents) ? fs.readdirSync(agents).map((f) => path.join(agents, f))[0] : undefined);
  const entry = () => {
    const dir = path.join(data, 'leads');
    return JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir).find((f) => f.endsWith('.json'))), 'utf8'));
  };
  const log = () => fs.readdirSync(data).filter((f) => /^lead-.*\.log$/.test(f)).map((f) => fs.readFileSync(path.join(data, f), 'utf8')).join('');
  const boardPid = () => (fs.existsSync(path.join(data, 'board.json')) ? JSON.parse(fs.readFileSync(path.join(data, 'board.json'), 'utf8')).pid : 0);
  const supervisor = () => Number(fs.readFileSync(path.join(launchd.state, `${readJob(plist()).label}.pid`), 'utf8'));
  // The power goes, and nobody gets to say goodbye.
  const crash = () => {
    for (const pid of [supervisor(), entry().pid, boardPid()]) {
      try {
        if (pid) process.kill(pid, 'SIGKILL');
      } catch {}
    }
  };
  const login = () => execFileSync(path.join(launchd.state, 'launchctl'), ['bootstrap', 'gui/501', plist()], { env });
  ends.push(async () => {
    for (const child of windows) endGroup(child, 'SIGKILL');
    if (plist()) await lead('--stop');
    await lead('--stop-board');
  });
  const board = async (at, options = {}) => {
    const saved = Object.fromEntries(fs.readFileSync(path.join(kanban, '.env'), 'utf8').split('\n').filter(Boolean).map((l) => l.split('=')));
    const res = await fetch(`${url ?? `http://localhost:${saved.KANBAN_PORT}`}${at}`, { ...options, headers: { 'content-type': 'application/json', 'x-role': 'director', authorization: `Bearer ${saved.KANBAN_API_KEY ?? ''}` } });
    return res.json();
  };
  return { home, repo, fakes, launchd, lead, open, openWithNpm, openInTerminal, plist, entry, log, crash, login, board, boardPid, data };
}
const looks = (m) => m.fakes.calls().filter((c) => c.kind === 'look').length;

test('it goes on without a window, after a crash and after a restart, and one command shows it and one stops it for good', { skip: !mac && 'launchd is only on a Mac', timeout: 240_000 }, async () => {
  const m = await machine();
  const started = await m.lead(m.repo.dir, '--keep-running', '--stay-awake', ...QUICK);
  assert.equal(started.code, 0, started.out);
  assert.match(started.out, /runs in the background now, and starts again when you log in\. You can close this window/);
  assert.match(started.out, /ANTHROPIC_API_KEY is set in this window, and not written down for the background/);
  const job = readJob(m.plist());
  assert.doesNotMatch(fs.readFileSync(m.plist(), 'utf8'), /sk-not-real/);
  assert.equal(job.env.KANBAN_MAIL_FILE, path.join(m.home, 'mail.json'), 'it looks for the email account in the same place');
  assert.equal(fs.statSync(m.plist()).mode & 0o077, 0);
  assert.ok(job.args.includes('--background'));
  assert.deepEqual(job.args.slice(job.args.indexOf('--wait')), QUICK);

  await until('the first look, without a window', () => looks(m) > 0);
  const shown = await until('a status that says it runs', async () => { const s = await m.lead('--status'); return s.code === 0 && s; });
  assert.match(shown.out, /running since .*, starts at login/);
  const awake = path.join(m.home, 'caffeinate.txt');
  await until('what keeps the Mac awake', () => fs.existsSync(awake) && fs.readFileSync(awake, 'utf8').includes(`-i -w ${m.entry().pid}`));
  assert.match((await m.lead(m.repo.dir)).out, /is running already/);

  // The lead alone is gone: it is back by itself.
  const was = m.entry().pid;
  process.kill(was, 'SIGKILL');
  await until('another process', () => m.entry().pid && m.entry().pid !== was && m.log().match(/goes on with/g).length > 1);

  // The whole machine: the board too, in the middle of a turn. After the login everything comes back, with one board and the same project.
  const projects = (await m.board('/api/projects')).length;
  m.crash();
  await sleep(300);
  // What a program that is gone now was waiting for says nothing any more.
  const leads = path.join(m.data, 'leads');
  fs.writeFileSync(path.join(leads, fs.readdirSync(leads).find((f) => f.endsWith('.json')).replace(/json$/, 'waits')), JSON.stringify({ ...m.entry(), why: 'Something' }));
  assert.match((await m.lead('--status')).out, /not running, although it should be, starts at login[\s\S]*The board at .* doesn't answer/);
  const seen = looks(m);
  const at = m.entry().pid;
  m.fakes.set('claude', { signed_in: false }); // Overnight its sign-in ran out.
  m.login();
  await until('a lead after the restart', () => m.entry().pid && m.entry().pid !== at);
  // The looks of a pretend agent come to nothing. When a round of them was over before the crash, it rests now, until somebody wakes it.
  const wake = () => m.board(`/api/projects/${m.entry().key}/loop`, { method: 'PATCH', body: JSON.stringify({ wake: true }) });
  await until('its next look', async () => looks(m) > seen || (await wake(), false));
  assert.equal((await m.board('/api/projects')).length, projects);
  assert.equal((m.log().match(/goes on with/g) ?? []).length, 3, m.log());

  // The other agent goes on without the one that is signed out, and the status says what to do.
  assert.equal(m.fakes.calls().filter((c) => c.kind === 'look').at(-1).name, 'codex');
  const out = await until('the agent that is signed out', async () => { const s = await m.lead('--status'); return /^ *claude: is signed out/m.test(s.out) && s; }); // The final review's agent can say it first.
  assert.match(out.out, /^ *claude: is signed out\. .*claude/im);

  // Paused on the board stays paused, also for the program in the background. Resumed there, it goes on.
  const key = m.entry().key;
  await m.board(`/api/projects/${key}/loop`, { method: 'PATCH', body: JSON.stringify({ status: 'paused' }) });
  await until('that it saw the pause', () => /is paused on the board.*It goes on when somebody resumes it there/.test(m.log()));
  const starts = () => (m.log().match(/goes on with/g) ?? []).length;
  const before = starts();
  await sleep(9000); // It looks again after 4 seconds.
  assert.deepEqual([(await m.board(`/api/projects/${key}/loop`)).status, starts()], ['paused', before]);
  const waits = await m.lead('--status');
  assert.match(waits.out, /paused, starts at login\n.*\n  The lead of \S+ is paused on the board.*It goes on when somebody resumes it there\./);
  assert.doesNotMatch(waits.out, /although it should be|See the end of|To go on/);
  assert.equal(waits.code, 0, 'as somebody wanted it');
  await m.board(`/api/projects/${key}/loop`, { method: 'PATCH', body: JSON.stringify({ status: 'running' }) });
  await until('that it goes on', () => starts() > before);

  const stopped = await m.lead('--stop');
  assert.equal(stopped.code, 0, stopped.out);
  assert.match(stopped.out, /is stopped, and no longer starts at login\. What it was working on is kept/);
  assert.equal(m.plist(), undefined);
  assert.equal((await m.board(`/api/projects/${key}/loop`)).status, 'paused');
  await sleep(500);
  assert.match((await m.lead('--status')).out, /not running\n/);
  assert.match(m.launchd.calls(), /bootout gui\/\d+\/ai-kanban\.lead\./);
});

test('of two that start on one repo in the same moment, one goes on, and it hands everything back when it is told to stop', { timeout: 120_000 }, async () => {
  const m = await machine();
  // What a turn left behind that only read, in a program that was killed.
  const old = path.join(m.home, '.cache', 'ai-kanban', 'loop', `read-${2 ** 22 + 1}-abcdef`);
  fs.mkdirSync(old, { recursive: true });
  const both = [1, 2].map(() => m.open(m.repo.dir));
  const [other] = await Promise.race(both.map(async (w) => [w, await w.done]));
  assert.equal(await other.done, 0, other.out());
  assert.match(other.out(), /The lead of \w+ is running already \(process \d+\)/);
  const one = both.find((w) => w !== other);
  await until('the first look', () => looks(m) > 0);
  assert.equal(fs.existsSync(old), false);
  assert.equal(m.entry().pid, one.child.pid);
  assert.equal((await m.board('/api/projects')).length, 1);
  assert.deepEqual(fs.readdirSync(path.join(m.data, 'leads')).length, 1);
  assert.equal(m.fakes.calls().filter((c) => c.kind === 'draft_brief').length, 1);

  // In a window of its own there is nothing to turn on in the background.
  const again = await m.lead(m.repo.dir, '--keep-running');
  assert.equal(again.code, 1);
  assert.match(again.out, mac ? /It runs in another window, and ends with that\. To have it in the background instead: npm run lead -- --stop/ : /--keep-running is for a Mac/);
  assert.equal(m.plist(), undefined);

  const began = Date.now();
  const stopped = await m.lead('--stop');
  assert.match(stopped.out, /is stopped\. What it was working on is kept/);
  await one.done;
  assert.ok(Date.now() - began < 5000, 'also while it waits for the board to have something');
  assert.equal(fs.readdirSync(path.join(m.home, '.cache', 'ai-kanban', 'turns')).length, 0, 'nothing is left for the next start to do');
  assert.equal(m.entry().pid, undefined);
});

test('one Ctrl-C through npm finishes the turns that run, and another one ends them', { timeout: 120_000 }, async () => {
  const m = await machine();
  const finished = () => m.fakes.calls().filter((c) => c.finished).length;
  const begun = () => m.fakes.calls().filter((c) => c.kind).length;
  for (const name of ['claude', 'codex']) m.fakes.set(name, { slow: 2500 });
  const first = m.openWithNpm(m.repo.dir, ...QUICK);
  await until('a turn', () => begun() > 0);
  endGroup(first.child, 'SIGINT');
  await first.done;
  assert.ok(begun() > 0 && finished() === begun(), first.out());
  assert.equal(first.out().match(/Stopping after the turns that are running/g)?.length, 1, first.out());

  for (const name of ['claude', 'codex']) m.fakes.set(name, { slow: 60_000 });
  const before = [begun(), finished()];
  const second = m.openWithNpm(m.repo.dir, ...QUICK);
  await until('another turn', () => begun() > before[0]);
  endGroup(second.child, 'SIGINT');
  await sleep(800);
  const began = Date.now();
  endGroup(second.child, 'SIGINT');
  await second.done;
  assert.ok(Date.now() - began < 10_000, second.out());
  assert.equal(finished(), before[1]);
});

test('a lead in a window makes room for an update of the board, and goes on there with the new version (KB-152)', { timeout: 120_000 }, async () => {
  const m = await machine();
  const begun = () => m.fakes.calls().filter((c) => c.kind).length;
  const finished = () => m.fakes.calls().filter((c) => c.finished).length;
  for (const name of ['claude', 'codex']) m.fakes.set(name, { slow: 1200 });
  const w = m.openWithNpm(m.repo.dir, ...QUICK);
  await until('a turn', () => begun() > 0);
  const note = path.join(m.data, 'update.json');
  const versions = [];
  for (let i = 1; i <= 2; i++) {
    const { pid } = m.entry();
    versions.push(pid);
    fs.writeFileSync(note, JSON.stringify({ ...thisProcess(), phase: 'leads', asked: [pid] }));
    process.kill(pid, 'SIGINT');
    await until('that it is out of the way', () => m.entry().waits_for_update === pid);
    assert.equal(finished(), begun(), 'its turns came to their end');
    const turns = begun();
    fs.appendFileSync(path.join(m.home, 'ai-kanban', 'scripts', 'lead.js'), `\nif (process.env.KANBAN_LEAD_IN) console.log('Version ${i} runs');\n`);
    await sleep(1200);
    assert.equal(begun(), turns, 'nothing starts while the version is exchanged');
    fs.rmSync(note);
    await until('that it goes on', () => m.entry().pid && m.entry().pid !== pid && begun() > turns);
  }
  assert.equal(w.out().match(/The board gets a new version\. The lead lets the turns end/g)?.length, 2, w.out());
  assert.match(w.out(), /Version 1 runs[\s\S]*Version 1 runs\nVersion 2 runs/);
  assert.doesNotMatch(w.out(), /Stopping after the turns/);
  // The one from the window waits for the newest, and there is none in between.
  const there = (pid) => { try { return process.kill(pid, 0); } catch { return false; } };
  assert.deepEqual([...versions, m.entry().pid].map(there), [true, false, true]);
  // Ctrl-C there still ends it.
  endGroup(w.child, 'SIGINT');
  await w.done;
  assert.match(w.out(), /Stopping after the turns that are running/);
  assert.equal(m.entry().pid, undefined);
  assert.equal(there(versions[0]), false);
});

// What startLead does with watched is in start-lead.test.js. This is about who counts as watching.
test('only a start in a terminal, and not one after an update there, sends along what the person never pushed (KB-234)', { skip: !SCRIPT && 'there is no script(1) to make a terminal with', timeout: 120_000 }, async (t) => {
  const host = await fakeGitHub();
  t.after(() => host.close());
  const m = await machine();
  fs.appendFileSync(path.join(m.home, 'ai-kanban', '.env'), `KANBAN_GITHUB_URL=${host.url}\nKANBAN_GITHUB_TOKEN=${TOKEN}\n`);
  m.repo.git('branch', '-M', 'main');
  m.repo.git('remote', 'add', 'origin', host.origin);
  m.repo.git('push', '-q', '-f', host.dir, 'main');
  m.repo.commit({ 'notes.txt': 'mine\n' }, 'WIP: my own notes');
  const begun = () => m.fakes.calls().filter((c) => c.kind).length;
  const project = async () => (await m.board('/api/projects'))[0];
  const stays = /Finished rounds can go to .*The first one would take along 1 commit .*"WIP: my own notes".*start the lead yourself in a terminal/;
  const stop = async (w) => {
    assert.equal((await m.lead('--stop', m.repo.dir)).code, 0);
    await w.done;
  };

  // As the command that updates the board starts it (goOnWith in update-board.js).
  const piped = m.open(m.repo.dir, ...QUICK);
  await until('a turn', () => begun() > 0);
  assert.match(piped.out(), stays);
  assert.equal((await project()).main_branch, null);
  await stop(piped);

  const w = m.openInTerminal(m.repo.dir, ...QUICK);
  await until('that it says when it starts', () => /Starting in 5 seconds/.test(w.out()));
  assert.match(w.out(), /Finished rounds go to .*The first one takes along 1 commit .*"WIP: my own notes"[\s\S]*Starting in/);
  assert.equal((await project()).main_branch, null, 'there is time to stop it');
  await until('that it goes on', async () => (await project()).main_branch === 'main' && /goes on\. Watch it|has started/.test(w.out()));

  // As a lead from before there were rounds has it, when the board gets a new version. Nobody sits there then.
  const { key } = await project();
  await m.board(`/api/projects/${key}`, { method: 'PATCH', body: JSON.stringify({ main_branch: null }) });
  const { pid } = m.entry();
  const before = w.out().length;
  const note = path.join(m.data, 'update.json');
  fs.writeFileSync(note, JSON.stringify({ ...thisProcess(), phase: 'leads', asked: [pid] }));
  process.kill(pid, 'SIGINT');
  await until('that it is out of the way', () => m.entry().waits_for_update === pid);
  const turns = begun();
  fs.rmSync(note);
  await until('that the new version goes on', () => m.entry().pid && m.entry().pid !== pid && begun() > turns);
  assert.match(w.out().slice(before), stays);
  assert.doesNotMatch(w.out().slice(before), /Starting in|Finished rounds go to/);
  assert.equal((await project()).main_branch, null);
  await stop(w);
  assert.equal(host.pushes().length, 1, 'nothing went there but what this test pushed at the start');
});

test('after a restart it waits until the board is there, as with Docker, and starts none of its own', { skip: !mac && 'launchd is only on a Mac', timeout: 240_000 }, async () => {
  const port = await freePort();
  const url = `http://localhost:${port}`;
  const m = await machine({ url });
  // A board that this command didn't start.
  const db = path.join(m.home, 'elsewhere.db');
  const up = async () => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(HERE, 'src', 'index.js')], { env: { PATH: process.env.PATH, PORT: String(port), HOST: '127.0.0.1', DB_PATH: db, BACKUP_HOURS: '0' }, stdio: 'ignore' });
    await until('the board', () => fetch(`${url}/api/health`).then((r) => r.ok, () => false));
    return child;
  };
  let board = await up();
  ends.push(() => board.kill());
  const started = await m.lead(m.repo.dir, '--keep-running', '--url', url, ...QUICK);
  assert.equal(started.code, 0, started.out);
  await until('the first look', () => looks(m) > 0);
  m.crash();
  board.kill();
  await sleep(300);
  m.login();
  await until('that it says what it waits for', () => /Nothing answers at .*Your board was there before.*It is tried again until it works/.test(m.log()));
  const waits = await m.lead('--status');
  assert.match(waits.out, /  waiting, starts at login\n[\s\S]*The board at .* doesn't answer[\s\S]*It is tried again until it works/);
  assert.equal(waits.code, 1);
  assert.equal(m.boardPid(), 0, 'no board of its own');
  assert.equal(fs.existsSync(path.join(m.data, 'kanban.db')), false);
  const seen = looks(m);
  board = await up();
  await until('that it goes on by itself', () => looks(m) > seen, 90_000);
});

describe('the lead in the background', { concurrency: 3 }, () => tests.forEach((args) => single(...args)));
