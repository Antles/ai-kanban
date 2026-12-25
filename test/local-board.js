// A board that runs as plain programs on this machine, in the place of the one in Docker (scripts/board-docker.js), so that the update of a board
// can be tried whole and without Docker. An "image" is a folder with the files of one commit. What is asked of a container is asked of a program.
// byHand() is what a person does with Docker Compose.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DockerBoard, Later, run } from '../scripts/board-docker.js';
import { readText } from '../scripts/files.js';
import { tempRepo } from './helpers.js';

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FACTS = readText(path.join(HERE, 'scripts', 'board-facts.js'));
const quiet = ['--input-type=module', '--disable-warning=ExperimentalWarning'];

export async function freePort() {
  const server = createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  await new Promise((r) => server.close(r));
  return port;
}

// This version of the board, as a repo of its own. files: what differs, {path: text or (text now) => text}.
export function boardRepo() {
  const repo = tempRepo();
  repo.git('config', 'user.name', 't');
  repo.git('config', 'user.email', 't@t');
  for (const part of ['src', 'public', 'docs', 'package.json']) fs.cpSync(path.join(HERE, part), path.join(repo.dir, part), { recursive: true });
  repo.commit({ '.gitignore': 'data/\n.env\n', 'docker-compose.yml': 'services: {}\n' }, 'As it is now');
  repo.change = (changes, message) =>
    repo.commit(Object.fromEntries(Object.entries(changes).map(([file, to]) => [file, typeof to === 'function' ? to(readText(path.join(repo.dir, file))) : to])), message);
  return repo;
}

class Program {
  constructor(place, dir, db, port, env = {}) {
    Object.assign(this, { place, dir, db, port, env });
    this.said = '';
  }

  start() {
    this.child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/index.js'], { cwd: this.dir, env: { PATH: process.env.PATH, HOME: this.place.home, HOST: '127.0.0.1', PORT: String(this.port), DB_PATH: this.db, BACKUP_DIR: path.join(path.dirname(this.db), 'backups'), BACKUP_HOURS: '0', ...this.env }, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const out of [this.child.stdout, this.child.stderr]) out.on('data', (d) => (this.said += d));
    this.over = new Promise((r) => this.child.on('exit', r));
    this.place.programs.add(this);
    return this;
  }

  async runs() {
    return Boolean(this.child) && this.child.exitCode === null && this.child.signalCode === null;
  }

  async ask(method, at, body, { agent = 'update-board', role, timeout = 20_000 } = {}) {
    try {
      const res = await fetch(`http://127.0.0.1:${this.port}${at}`, { method, headers: { 'content-type': 'application/json', 'x-agent': agent, ...(role && { 'x-role': role }) }, signal: AbortSignal.timeout(timeout), ...(body && { body: JSON.stringify(body) }) });
      return { status: res.status, body: await res.json() };
    } catch (err) {
      return { status: 0, body: { error: err.message } };
    }
  }

  async facts(what = {}) {
    return factsOf(this.db, what);
  }

  async ready() {
    for (const until = Date.now() + 30_000; Date.now() < until && (await this.runs()); await new Promise((r) => setTimeout(r, 50))) if ((await this.ask('GET', '/api/health')).status === 200) return;
    throw Object.assign(new Error(`It didn't start. What it said:\n${this.said}`), { failed: true });
  }

  async end() {
    if (await this.runs()) this.child.kill('SIGTERM');
    await this.over;
    this.place.programs.delete(this);
  }
}

const factsOf = async (db, what) => JSON.parse((await run(process.execPath, [...quiet, '-'], { input: FACTS, env: { FACTS: JSON.stringify({ ...what, db }) } })).stdout);

export class LocalBoard extends DockerBoard {
  // The board of this commit. live: what is set only for the real board, and not for tries on a copy.
  static async start(repo, commit, { live = {} } = {}) {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'local-board-')));
    const board = new LocalBoard('local', repo.dir);
    Object.assign(board, { docker: async () => assert.fail('no Docker here'), home, live, programs: new Set(), asked: [], commit: null, commits: new Map(), files: [path.join(repo.dir, 'docker-compose.yml')], project: 'local', created: new Date().toISOString(), port: await freePort(), suite: { passed: true, failed: [], again: [], files: 100, output: '', seconds: 60 } });
    board.db = path.join(home, 'live', 'kanban.db');
    fs.mkdirSync(path.dirname(board.db));
    board.url = `http://127.0.0.1:${board.port}`;
    // What "docker compose up" starts: the image that the name means now.
    board.tag = 'local:latest';
    board.tagged = (await board.build(commit)).id;
    board.asked.length = 0;
    await board.up(board.tagged);
    return board.look();
  }

  // docker compose up -d, or with --build. It starts nothing if that version runs already.
  async byHand({ build = false } = {}) {
    if (build) this.tagged = (await this.build(execFileSync('git', ['-C', this.repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim())).id;
    if ((await this.now?.runs()) && this.now.dir === this.tagged) return;
    await this.now?.end();
    await this.up(this.tagged);
  }

  async up(image) {
    this.now = new Program(this, image, this.db, this.port, this.live).start();
    await this.now.ready();
  }

  // The container that is there, also when it is stopped.
  async look() {
    this.image = this.now?.dir ?? this.last ?? this.tagged;
    this.commit = this.commits.get(this.image) ?? null;
    return this;
  }
  async clearUp() {
    await this.apart?.end();
  }
  async check() {}
  async tidy(names) {
    this.asked.push('tidy');
    return names;
  }
  async replaced() {
    return this.now?.dir !== this.image;
  }

  // The "image" of a commit.
  dirOf(commit) {
    return path.join(this.home, `image-${commit.slice(0, 12)}`);
  }

  async build(commit) {
    this.asked.push('build');
    const dir = this.dirOf(commit);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir);
      execFileSync('sh', ['-c', `git -C "${this.repo}" archive --format=tar ${commit} | tar x -C "${dir}"`]);
    }
    this.commits.set(dir, commit);
    return { name: `local:${commit.slice(0, 12)}`, id: dir };
  }

  async testOnLinux(commit, node) {
    this.asked.push(`test ${node}`);
    return this.suite;
  }

  async copies(names) {
    this.asked.push('copies');
    const boards = [];
    const dirOf = (name) => path.join(this.home, `copy-${name}`);
    const [first] = names;
    for (const name of names) fs.mkdirSync(dirOf(name));
    const made = await run(process.execPath, [...quiet, '-e', `import { writeBackup } from './src/backups.js'; console.log(JSON.stringify(writeBackup({ dbPath: ${JSON.stringify(this.db)}, dir: ${JSON.stringify(dirOf(first))} })))`], { cwd: this.image });
    const { file, bytes } = JSON.parse(made.stdout);
    for (const name of names) fs.copyFileSync(file, path.join(dirOf(name), 'kanban.db'));
    return {
      bytes,
      open: async (name, image) => boards[boards.push(new Program(this, image, path.join(dirOf(name), 'kanban.db'), await freePort()).start()) - 1],
      end: async () => {
        for (const b of boards) await b.end();
        for (const name of names) fs.rmSync(dirOf(name), { recursive: true, force: true });
      },
    };
  }

  async left() {
    return fs.readdirSync(this.home).filter((f) => f.startsWith('copy-'));
  }
  async keepImage(before) {
    this.asked.push('keep');
    return { name: `local:before-${before.slice(0, 12)}`, id: this.image };
  }

  async stop() {
    this.asked.push('stop');
    this.last = this.now?.dir ?? this.last;
    await this.now?.end();
    this.now = null;
  }

  beside(image, script, [, facts] = []) {
    const env = { DB_PATH: this.db, BACKUP_DIR: path.join(this.home, 'backups') };
    if (script === '-') return run(process.execPath, [...quiet, '-'], { cwd: image, input: FACTS, env: { ...env, FACTS: JSON.stringify({ ...JSON.parse(facts.slice('FACTS='.length)), db: this.db }) } });
    return run(process.execPath, [...quiet, '-e', script], { cwd: image, env });
  }

  async openAside(image, backup) {
    this.asked.push('aside');
    const dir = path.join(this.home, 'copy-aside');
    fs.mkdirSync(dir);
    fs.copyFileSync(path.join(this.home, 'backups', backup), path.join(dir, 'kanban.db'));
    this.apart = new Program(this, image, path.join(dir, 'kanban.db'), await freePort(), { ...this.live, ASIDE: '1' }).start();
    const { end } = this.apart;
    this.apart.end = async () => {
      await end.call(this.apart);
      fs.rmSync(dir, { recursive: true, force: true });
    };
    return this.apart;
  }

  // cantStart(image): why Docker itself couldn't start this one, for the tests of that.
  async open(image) {
    this.asked.push('open');
    this.tagged = image;
    if (this.now?.dir === image && (await this.now.runs())) return;
    await this.now?.end();
    [this.now, this.last] = [null, image];
    const why = this.cantStart?.(image);
    if (why) throw new Error(why);
    await this.up(image);
    this.running = image;
  }

  ask(...args) {
    return this.now ? this.now.ask(...args) : Promise.resolve({ status: 0, body: { error: 'nobody there' } });
  }
  facts(what) {
    return factsOf(this.db, what);
  }
  async runs() {
    return Boolean(await this.now?.runs());
  }
  async ready() {
    return this.now.ready();
  }

  // Everything that a test began.
  async end() {
    for (const p of this.programs) await p.end();
    fs.rmSync(this.home, { recursive: true, force: true });
  }
}

// Once somebody has stopped the update (place.signal), each of these is refused, as every call to Docker is (run() in board-docker.js). What clears up isn't.
for (const [from, names] of [[LocalBoard, ['look', 'check', 'tidy', 'replaced', 'build', 'testOnLinux', 'copies', 'keepImage', 'stop', 'beside', 'openAside', 'open', 'ask', 'facts', 'runs', 'ready']], [Program, ['ask', 'facts', 'ready']]]) {
  for (const name of names) {
    const real = from.prototype[name];
    from.prototype[name] = async function (...args) {
      if ((this.place ?? this).signal?.aborted) throw new Later('It was stopped.');
      return real.apply(this, args);
    };
  }
}
