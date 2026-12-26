// The person's own board in Docker, as update-board.js needs it: what runs there now, other versions of it on a copy of the data, and the
// exchange of one version for another. Nothing in here decides anything.
//
// Whatever this makes for a try (containers, volumes, a network) carries a label with the process that made it, so that the next run can
// clear up after one that was killed.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readText } from './files.js';
import { endGroup, isStill, thisProcess } from './processes.js';

// Something is in the way that says nothing about the new version, such as Docker not running. It is worth another try later.
export class Later extends Error {}

const LABEL = 'ai-kanban.update';
const REVISION = 'org.opencontainers.image.revision';
const SERVICE = 'kanban';
const DB = '/data/kanban.db';
const FACTS = readText(new URL('./board-facts.js', import.meta.url));
const OUTPUT_KEEP = 4 * 1024 * 1024;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
// How long Docker gets for one thing, in ms. During the exchange the board is away, so nothing may hang for ever: what takes longer than this is
// ended, and the board goes back. What reads or copies all of the data gets longer, by how much there is (forData below).
const PATIENCE = { call: 60_000, stop: 120_000, up: 180_000, ready: 300_000, data: 120_000 };
const BYTES_PER_MS = 10_000; // 10 MB in a second, for a slow disk
const UNKNOWN_BYTES = 8 * 1024 ** 3;
const inWords = (ms) => (ms < 120_000 ? `${Math.max(1, Math.round(ms / 1000))} seconds` : `${Math.round(ms / 60_000)} minutes`);
// What Docker says when the machine or the internet is the trouble, and not what it was asked to do.
const NOT_THE_VERSION = /no space left on device|not enough disk space|ENOSPC|failed to (?:do request|resolve (?:source|reference)|fetch)|i\/o timeout|TLS handshake|no such host|connection (?:refused|reset)|temporary (?:error|failure)|cannot connect to the docker daemon|toomanyrequests/i;

// What Docker Compose says about each thing that it does, before it says what went wrong.
const PROGRESS = /^\s*(?:Container|Network|Volume|Image) \S+ +[A-Z][a-z]+\s*$/;

// Runs a program to its end: {ok, stdout, stderr}, or an error with what it said. In a process group of its own, so that Ctrl-C in the window
// doesn't end it in the middle of the exchange. from: a program whose output it reads, as [bin, ...args]. signal: ends it, and refuses to start it.
// That is always an error, also with allowFail, so that nobody takes it for an answer. onStart: gets the program's number, and null at its end.
export function run(bin, args, { input = '', from = null, cwd, env, timeout = 0, signal, allowFail = false, onStart = null } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Later('It was stopped.'));
    const options = { cwd, env: env ? { ...process.env, ...env } : process.env, detached: true };
    const child = spawn(bin, args, { ...options, stdio: ['pipe', 'pipe', 'pipe'] });
    const source = from && spawn(from[0], from.slice(1), { ...options, stdio: ['ignore', 'pipe', 'inherit'] });
    let sourceFailed = null;
    let stdout = '';
    let stderr = '';
    let why = '';
    const end = (reason) => {
      why ||= reason;
      for (const p of [child, source]) if (p?.pid) endGroup(p.pid);
    };
    const onAbort = () => end('It was stopped.');
    signal?.addEventListener('abort', onAbort, { once: true });
    const limit = timeout && setTimeout(() => end(`It took longer than ${inWords(timeout)}.`), timeout);
    if (child.pid) onStart?.(child.pid);
    child.stdout.on('data', (d) => (stdout = (stdout + d).slice(-OUTPUT_KEEP)));
    child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-OUTPUT_KEEP)));
    child.stdin.on('error', () => {}); // It ended without reading all of it, and says why itself.
    if (source) {
      source.on('error', (err) => end(err.message));
      source.on('exit', (code) => code && (sourceFailed = `${from[0]} ended with ${code}`));
      source.stdout.pipe(child.stdin);
    } else child.stdin.end(input);
    const done = (code, error) => {
      clearTimeout(limit);
      signal?.removeEventListener('abort', onAbort);
      onStart?.(null);
      const ok = code === 0 && !why && !sourceFailed;
      if (ok || (allowFail && !signal?.aborted)) return resolve({ ok, stdout: stdout.trimEnd(), stderr: [stderr.trimEnd(), why].filter(Boolean).join('\n') });
      const said = why || sourceFailed || error?.message || (stderr.trim() || stdout.trim()).split('\n').filter((l) => !PROGRESS.test(l)).slice(-15).join('\n') || `ended with ${code}`;
      reject(Object.assign(signal?.aborted || (bin === 'docker' && NOT_THE_VERSION.test(stderr)) ? new Later(said) : new Error(`${bin} ${args[0]}: ${said}`), { code: error?.code, stdout, stderr }));
    };
    child.on('error', (err) => done(null, err));
    child.on('close', (code) => done(code));
  });
}

// Runs inside a container, next to the board: one request to it, without a network. The key stays in there.
const ASK = `
let raw = ''; for await (const chunk of process.stdin) raw += chunk;
const { method, path, body, agent, role, timeout } = JSON.parse(raw);
const headers = { 'content-type': 'application/json', 'x-agent': agent, ...(role && { 'x-role': role }), ...(process.env.API_KEY && { authorization: 'Bearer ' + process.env.API_KEY }), ...(role === 'director' && process.env.DIRECTOR_KEY && { 'x-director-key': process.env.DIRECTOR_KEY }) };
try {
  const res = await fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + path, { method, headers, signal: AbortSignal.timeout(timeout), ...(body && { body: JSON.stringify(body) }) });
  const text = await res.text(); let said; try { said = JSON.parse(text); } catch { said = text; }
  console.log(JSON.stringify({ status: res.status, body: said }));
} catch (err) { console.log(JSON.stringify({ status: 0, body: { error: err.cause?.message ?? err.message } })); }`;

const NO_SUCH = /no such (?:object|container)/i;
const quoted = (value) => JSON.stringify(value);
const quiet = ['--input-type=module', '--disable-warning=ExperimentalWarning'];

// A board in a container that is there: ask it something, or look into its database.
class Board {
  constructor(docker, container, { patience, forData }) {
    Object.assign(this, { docker, container, patience, forData });
  }

  // {status, body}. status 0: it couldn't be reached.
  async ask(method, at, body, { agent = 'update-board', role, timeout = 20_000 } = {}) {
    const out = await this.docker(['exec', '-i', this.container, 'node', ...quiet, '-e', ASK], { input: JSON.stringify({ method, path: at, body, agent, role, timeout }), timeout: timeout + this.patience.call / 2, allowFail: true });
    return out.ok ? JSON.parse(out.stdout) : { status: 0, body: { error: out.stderr } };
  }

  async facts(what = {}) {
    const db = what.db ?? DB;
    return JSON.parse((await this.docker(['exec', '-i', '-e', `FACTS=${JSON.stringify({ ...what, db })}`, this.container, 'node', ...quiet, '-'], { input: FACTS, timeout: this.forData() })).stdout);
  }

  // {running, restarts}. An error when Docker doesn't say: a board of which nothing is known isn't one that is stopped.
  async state() {
    const out = await this.docker(['inspect', '--format', '{{.State.Running}} {{.RestartCount}}', this.container], { allowFail: true });
    if (!out.ok && !NO_SUCH.test(out.stderr)) throw new Error(`Docker doesn't say whether the board runs: ${out.stderr}`);
    const [running, restarts] = out.ok ? out.stdout.split(' ') : [];
    return { running: running === 'true', restarts: Number(restarts) || 0 };
  }
  async runs() {
    return (await this.state()).running;
  }

  // Waits until it answers. Otherwise an error with what the board itself said, and failed: true, since then it was the version, and not Docker.
  async ready(ms = this.patience.ready) {
    const { restarts: before } = await this.state();
    for (const until = Date.now() + ms; Date.now() < until; await pause(250)) {
      const { status, body } = await this.ask('GET', '/api/health', undefined, { timeout: 5000 });
      if (status === 200 && body.ok) return body;
      const { running, restarts } = await this.state();
      // Docker starts one that ends again and again.
      if (!running || restarts >= before + 3) break;
    }
    const { stdout, stderr } = await this.docker(['logs', '--tail', '15', this.container], { allowFail: true });
    throw Object.assign(new Error(`It didn't start. What it said:\n${`${stdout}\n${stderr}`.trim() || '(nothing)'}`), { failed: true });
  }

  // Its volume without a name goes with it.
  async end() {
    await this.docker(['rm', '-f', '-v', this.container], { allowFail: true });
  }
}

export class DockerBoard extends Board {
  // The board that was started with Docker Compose from this folder. compose: {project, files} of one that was being exchanged. If its container is
  // gone, because Docker Compose was cut off between taking the old one away and starting the new one, it is made again, and not started.
  static async find(repo, { signal, compose = null } = {}) {
    const place = new DockerBoard(null, repo, signal);
    const { docker } = place;
    const up = await docker(['version', '--format', '{{.Server.Version}}'], { timeout: 30_000 }).catch((err) => err);
    if (up instanceof Error) throw signal?.aborted ? up : new Later(up.code === 'ENOENT' ? "Docker isn't installed on this machine, or isn't on the PATH." : "Docker isn't running, or doesn't answer. Start it first.");
    let all = await place.listed();
    if (!all.length && compose) {
      await Object.assign(place, { project: compose.project }).compose(compose.files, ['create', '--no-build', SERVICE], { timeout: PATIENCE.up });
      all = await place.listed();
    }
    if (new Set(all.map(({ project }) => project)).size > 1) throw new Later(`${all.length} boards were started from ${repo}. This knows how to update one.`);
    return all.length ? Object.assign(place, { container: all[0].id }).look() : null;
  }

  // The containers of the board, [{id, project}]. An exchange that was cut off can leave two. The one that runs comes first, and otherwise the
  // newest, as Docker lists them.
  async listed() {
    const { stdout } = await this.docker(['ps', '-a', '--no-trunc', '--format', '{{.State}} {{.ID}} {{.Label "com.docker.compose.project"}}', '--filter', `label=com.docker.compose.service=${SERVICE}`, '--filter', `label=com.docker.compose.project.working_dir=${this.repo}`]);
    const all = stdout.split('\n').filter(Boolean).map((row) => row.split(' ')).map(([state, id, project]) => ({ state, id, project }));
    return [...all.filter((c) => c.state === 'running'), ...all.filter((c) => c.state !== 'running')];
  }

  // Whether another container is there now than the one that this looked at: somebody has started the board anew meanwhile.
  async replaced() {
    return (await this.listed())[0]?.id !== this.container;
  }

  // signal: ends whatever it is doing, except inside toTheEnd(). last: this one call goes on all the same, since it clears up.
  constructor(container, repo, signal) {
    super((args, { last = false, ...opts } = {}) => run('docker', args, { timeout: this.patience.call, ...opts, signal: last ? undefined : this.signal }), container, {
      patience: { ...PATIENCE },
      forData: () => this.patience.data + (this.bytes ?? UNKNOWN_BYTES) / BYTES_PER_MS,
    });
    // How big the database is, once that is known.
    this.bytes = null;
    // Called with the number of a program that stops or starts the board, and with null once that is over. It goes on when this one is killed.
    this.onChange = null;
    this.repo = repo;
    this.signal = signal;
    this.id = randomBytes(4).toString('hex');
    const me = thisProcess();
    this.label = ['--label', `${LABEL}=${this.id}`, '--label', `${LABEL}.by=${me.pid}:${me.started}`];
  }

  // Does all of fn, also if somebody stops this program before or meanwhile. A board that is half exchanged is down.
  async toTheEnd(fn) {
    const { signal } = this;
    this.signal = undefined;
    try {
      return await fn();
    } finally {
      this.signal = signal;
    }
  }

  async look() {
    const [c] = JSON.parse((await this.docker(['inspect', this.container])).stdout);
    const [image] = JSON.parse((await this.docker(['image', 'inspect', c.Image])).stdout);
    const labels = c.Config.Labels;
    const known = new Set(image.Config.Env ?? []);
    // The second one is for a board that is stopped.
    const port = (c.NetworkSettings.Ports?.['8080/tcp'] ?? c.HostConfig?.PortBindings?.['8080/tcp'])?.[0];
    Object.assign(this, {
      image: c.Image,
      name: c.Name.replace(/^\//, ''),
      // Which commit it was built from, if whoever built it wrote that down, and when.
      commit: /^[0-9a-f]{40,64}$/.exec(image.Config.Labels?.[REVISION] ?? '')?.[0] ?? null,
      created: image.Created,
      // The name that Docker Compose starts the board by.
      tag: c.Config.Image,
      project: labels['com.docker.compose.project'],
      files: labels['com.docker.compose.project.config_files'].split(','),
      env: Object.fromEntries((c.Config.Env ?? []).filter((e) => !known.has(e)).map((e) => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1)])),
      mounts: c.Mounts,
      url: port && `http://${['0.0.0.0', '::', ''].includes(port.HostIp) ? '127.0.0.1' : port.HostIp}:${port.HostPort}`,
    });
    return this;
  }

  mount(at) {
    const m = this.mounts.find((x) => x.Destination === at);
    return m && (m.Name ?? m.Source);
  }

  // The board's volumes and folders for another container. Named one by one, since the container that has them can be gone.
  get volumes() {
    return this.mounts.filter((m) => ['volume', 'bind'].includes(m.Type)).flatMap((m) => ['-v', `${m.Type === 'volume' ? m.Name : m.Source.replace(/^\/host_mnt/, '')}:${m.Destination}${m.RW === false ? ':ro' : ''}`]);
  }

  // The options that give a container the settings of the board, without showing their values in the list of programs.
  settings(more = {}) {
    const env = { ...this.env, ...more };
    return { args: Object.keys(env).flatMap((name) => ['-e', name]), env };
  }

  // Removes what an earlier run left that was killed. Returns how much that was.
  async clearUp() {
    let gone = 0;
    for (const [list, remove] of [[['ps', '-a'], ['rm', '-f', '-v']], [['volume', 'ls'], ['volume', 'rm', '-f']], [['network', 'ls'], ['network', 'rm']]]) {
      const name = list[0] === 'ps' ? '{{.ID}}' : '{{.Name}}';
      for (const row of (await this.docker([...list, '--filter', `label=${LABEL}`, '--format', `${name} {{.Label "${LABEL}.by"}}`], { last: true })).stdout.split('\n').filter(Boolean)) {
        const [id, by] = row.split(' ');
        const [pid, started] = (by ?? '').split(':').map(Number);
        if (pid && pid !== process.pid && (await isStill({ pid, started }))) continue;
        if (list[0] === 'ps') await this.remove(id);
        else await this.docker([...remove, id], { allowFail: true, last: true });
        gone += 1;
      }
    }
    return gone;
  }

  // Removes a container, for certain: one that is still at the board's data would go on changing it.
  async remove(container) {
    let said;
    for (let tries = 0; tries < 20; tries++) {
      const { ok, stderr } = await this.docker(['rm', '-f', '-v', container], { allowFail: true, last: true });
      if (ok || NO_SUCH.test(stderr)) return;
      said = stderr;
      // Docker can be at it already, since most are started with --rm.
      if (!/already in progress/i.test(stderr)) break;
      await pause(500);
    }
    throw new Later(`Docker doesn't remove the container ${container}: ${said}`);
  }

  // ------------------------------------------------------------- what the new version would run as

  compose(files, args, opts) {
    return this.docker(['compose', '-p', this.project, '--project-directory', this.repo, ...files.flatMap((f) => ['-f', f]), ...args], opts);
  }

  // Whether the compose files of that commit still mean this board, with this data. Otherwise it would come up empty. fileAt(path): a file of the
  // repo as it is in that commit, or null.
  async check(fileAt) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'update-board-'));
    try {
      const files = [];
      for (const file of this.files) {
        const inside = path.relative(this.repo, file);
        const text = inside.startsWith('..') ? null : await fileAt(inside);
        if (text === null) files.push(file);
        else {
          files.push(path.join(dir, `${files.length}-${path.basename(file)}`));
          fs.writeFileSync(files.at(-1), text);
        }
      }
      const config = JSON.parse((await this.compose(files, ['config', '--format', 'json'])).stdout);
      const service = config.services?.[SERVICE];
      if (!service) throw new Error(`The new docker-compose.yml has no service "${SERVICE}".`);
      for (const at of ['/data', '/backups']) {
        const volume = service.volumes?.find((v) => v.target === at);
        const name = volume?.type === 'volume' ? config.volumes[volume.source].name : volume?.source;
        const mine = this.mount(at);
        const same = name && mine && (name === mine || mine === `/host_mnt${name}`);
        if (!same) throw new Error(`The board keeps ${at} in ${mine ?? 'no place of its own'}, and the new version would look in ${name ?? 'none'}. Look at COMPOSE_PROJECT_NAME and KANBAN_BACKUPS in .env.`);
      }
      // What it was started with can differ from what this program sees, such as a port that was set in that window only.
      const [port] = service.ports ?? [];
      const mine = this.url && new URL(this.url).port;
      if (mine && String(port?.published) !== mine) throw new Error(`The board is at port ${mine}, and would come back at ${port?.published ?? 'none'}. Set KANBAN_PORT in .env.`);
      for (const name of ['API_KEY', 'DIRECTOR_KEY', 'RUNNER_KEY']) {
        // Docker Compose writes a $ as $$ there.
        if (this.env[name] && this.env[name] !== service.environment?.[name]?.replaceAll('$$', () => '$')) throw new Error(`The board has ${name === 'API_KEY' ? 'an' : 'a'} ${name}, and would come back ${service.environment?.[name] ? 'with another' : 'without it'}. Set KANBAN_${name} in .env.`);
      }
      this.tag = service.image ?? this.tag;
      this.next = { service, secrets: config.secrets, configs: config.configs };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // A name for one of the board's images, beside the one that Docker Compose uses.
  called(version) {
    return `${this.tag.replace(/@.*$|:[^:/]*$/, '')}:${version}`;
  }

  // Builds the image from the commit itself, never from the files in the folder. Returns its {name, id}.
  async build(commit) {
    const name = this.called(commit.slice(0, 12));
    await run('docker', ['build', '--label', `${REVISION}=${commit}`, '-t', name, '-'], { from: ['git', '-C', this.repo, 'archive', '--format=tar', commit], signal: this.signal, timeout: 30 * 60_000 });
    return { name, id: (await this.docker(['image', 'inspect', '--format', '{{.Id}}', name])).stdout };
  }

  // Every test file of that commit on Linux with this version of Node, in a container that can't reach the internet. One that fails is run a
  // second time by itself. Returns {passed, failed: [names], output, files, seconds}.
  async testOnLinux(commit, node) {
    const image = `ai-kanban-tests:node${node}`;
    // tar and ps as on a full Linux. The ones in this small image know less, and tests that start the release or look for programs need more.
    await this.docker(['build', '-t', image, '-'], { input: `FROM node:${node}-alpine\nRUN apk add --no-cache git tar procps openssl openssh-client curl\n`, timeout: 15 * 60_000 }).catch((err) => {
      throw new Later(`The image for the tests couldn't be made: ${err.message}`);
    });
    // Not "none": there, git waits for ten seconds each time it looks for the name of the machine.
    const network = `ai-kanban-update-${this.id}`;
    const name = `ai-kanban-tests-${this.id}`;
    const from = Date.now();
    await this.docker(['network', 'create', '--internal', ...this.label, network]);
    try {
      const { stdout } = await run('docker', ['run', '--rm', '-i', '--init', '--name', name, ...this.label, '--network', network, '--user', 'node', '--entrypoint', 'sh', image, '-c', SUITE], {
        from: ['git', '-C', this.repo, 'archive', '--format=tar', commit],
        signal: this.signal,
        timeout: 60 * 60_000,
      });
      const failed = [...stdout.matchAll(/^FAILED (\S+)$/gm)].map((m) => m[1]);
      const files = Number(/^FILES (\d+)$/m.exec(stdout)?.[1] ?? 0);
      if (!files) throw new Error(`No test ran:\n${stdout.slice(-2000)}`);
      return { passed: !failed.length, failed, again: [...stdout.matchAll(/^SECOND TRY (\S+)$/gm)].map((m) => m[1]), files, output: stdout.replace(/^FILES .*\n/m, ''), seconds: Math.round((Date.now() - from) / 1000) };
    } finally {
      await this.docker(['rm', '-f', '-v', name], { allowFail: true, last: true });
      await this.docker(['network', 'rm', network], { allowFail: true, last: true });
    }
  }

  // ------------------------------------------------------------- a try on a copy

  // Copies of the board as it is now, one for each name, which boards without a network can be started on.
  async copies(names) {
    const volume = (name) => `ai-kanban-update-${this.id}-${name}`;
    const boards = [];
    const end = async () => {
      for (const b of boards) await b.end();
      for (const name of names) await this.dropVolume(volume(name));
    };
    try {
      for (const name of names) await this.makeVolume(volume(name), this.image);
      const [first, ...rest] = names;
      const script = `import { copyFileSync, renameSync } from 'node:fs'; import { writeBackup } from './src/backups.js';
        const made = writeBackup({ dbPath: ${quoted(DB)}, dir: '/copies/${first}' }); renameSync(made.file, '/copies/${first}/kanban.db');
        ${rest.map((name) => `copyFileSync('/copies/${first}/kanban.db', '/copies/${name}/kanban.db');`).join(' ')}
        console.log(JSON.stringify(made));`;
      const made = await this.docker(['run', '--rm', ...this.label, '--network', 'none', ...this.volumes, ...names.flatMap((name) => ['-v', `${volume(name)}:/copies/${name}`]), '--entrypoint', 'node', this.image, ...quiet, '-e', script], { timeout: this.forData() });
      this.bytes = JSON.parse(made.stdout).bytes;
      return {
        bytes: this.bytes,
        // Starts this image on one of the copies: the new version as its docker-compose.yml says.
        open: async (name, image) => {
          const board = this.pretend(volume(name));
          // Before the start, so that end() removes one that is only half there too.
          boards.push(board);
          await this.startOn(volume(name), image, { compose: image !== this.image });
          return board;
        },
        end,
      };
    } catch (err) {
      await end();
      throw err;
    }
  }

  async makeVolume(volume, image) {
    await this.docker(['volume', 'create', ...this.label, volume]);
    // A new volume that is mounted where the image has a folder gets that folder's owner. The board isn't root.
    await this.docker(['run', '--rm', ...this.label, '--network', 'none', '-v', `${volume}:/data`, '--entrypoint', 'true', image]);
  }
  async dropVolume(volume) {
    await this.docker(['volume', 'rm', '-f', volume], { allowFail: true, last: true });
  }

  // The board that startOn() starts on this volume.
  pretend(volume) {
    const board = new Board((a, o) => this.docker(a, o), `${volume}-board`, this);
    board.end = async () => {
      await this.docker(['rm', '-f', '-v', board.container], { allowFail: true, last: true });
    };
    return board;
  }

  // Starts this image on a volume that has a copy of the data, without a network.
  async startOn(volume, image, { compose = false } = {}) {
    const own = { DB_PATH: DB, BACKUP_DIR: '/data/backups', BACKUP_HOURS: '0' };
    const { args, env } = this.settings(own);
    // As it is for the real one, so that what happens there has been tried too.
    await this.docker(['run', '--rm', ...this.label, '--network', 'none', '-v', `${volume}:/data`, ...args, '--entrypoint', 'node', image, ...quiet, '-e', COPY(image === this.image)], { env, timeout: this.forData() });
    if (compose && this.next) {
      return this.docker(['compose', '-p', `ai-kanban-update-${this.id}`, '--project-directory', this.repo, '-f', '-', 'up', '-d', '--no-build'], { input: JSON.stringify(this.composed({ volume, image, own })), timeout: this.patience.up }).catch((err) => {
        throw err instanceof Later ? err : new Error(`Docker can't start the new version as its docker-compose.yml says: ${err.message}`);
      });
    }
    const repos = this.mounts.filter((m) => m.Type === 'bind' && !['/data', '/backups'].includes(m.Destination)).flatMap((m) => ['-v', `${m.Source.replace(/^\/host_mnt/, '')}:${m.Destination}:ro`]);
    return this.docker(['run', '-d', '--name', `${volume}-board`, ...this.label, '--network', 'none', '-v', `${volume}:/data`, ...repos, ...args, image], { env });
  }

  // The new version's docker-compose.yml, with the volume in the place of the data, and without what would reach the board that runs: its name,
  // its port and its network. What Docker can't start that way it couldn't start in the exchange either, and then the board would be away.
  composed({ volume, image, own }) {
    const { build, container_name, ports, expose, networks, depends_on, links, profiles, volumes = [], ...service } = this.next.service;
    const [id, by] = [this.label[1], this.label[3]].map((l) => l.split('='));
    const others = volumes.filter((v) => !['/data', '/backups'].includes(v.target)).map((v) => (v.type === 'bind' ? { ...v, read_only: true } : v.type === 'volume' ? { type: 'volume', target: v.target } : v));
    return {
      // Under another name, or it would be taken for the board (listed() above).
      services: {
        try: {
          ...service,
          image,
          container_name: `${volume}-board`,
          network_mode: 'none',
          restart: 'no',
          labels: { ...service.labels, [id[0]]: id[1], [by[0]]: by[1] },
          environment: { ...service.environment, ...own },
          volumes: [{ type: 'volume', source: 'copy', target: '/data' }, ...others],
        },
      },
      volumes: { copy: { external: true, name: volume } },
      ...(this.next.secrets && { secrets: this.next.secrets }),
      ...(this.next.configs && { configs: this.next.configs }),
    };
  }

  // Whether anything that carries this run's label is still there.
  async left() {
    const lists = [['ps', '-aq'], ['volume', 'ls', '-q'], ['network', 'ls', '-q']];
    return (await Promise.all(lists.map((list) => this.docker([...list, '--filter', `label=${LABEL}=${this.id}`], { last: true })))).flatMap((o) => o.stdout.split('\n').filter(Boolean));
  }

  // ------------------------------------------------------------- the exchange, which is always done inside toTheEnd()

  // Gives the image that runs now a name of its own, so that nothing clears it away. Returns {name, id}. before: the commit that comes in its place.
  async keepImage(before) {
    const name = this.called(`before-${before.slice(0, 12)}`);
    await this.docker(['tag', this.image, name]);
    return { name, id: this.image };
  }

  async stop() {
    // Docker Compose can have made another one meanwhile, also when it couldn't start that.
    this.container = (await this.listed())[0]?.id ?? this.container;
    const { stderr } = await this.docker(['stop', '-t', '30', this.container], { timeout: this.patience.stop, allowFail: true, onStart: this.onChange });
    if (await this.runs()) throw new Error(`The board couldn't be stopped: ${stderr}`);
  }

  // A program of this image on the data of the board. If Docker gives no answer in time, it is ended for certain, before anything else is done
  // with that data.
  async beside(image, script, more = []) {
    const { args, env } = this.settings();
    const name = `ai-kanban-update-${this.id}-${randomBytes(3).toString('hex')}`;
    try {
      return await this.docker(['run', '--rm', '-i', '--name', name, ...this.label, '--network', 'none', ...this.volumes, ...args, ...more, '--entrypoint', 'node', image, ...quiet, ...(script === '-' ? ['-'] : ['-e', script])], { env, timeout: this.forData(), ...(script === '-' && { input: FACTS }) });
    } catch (err) {
      await this.remove(name);
      throw err;
    }
  }

  // Copies the stopped board's data, and returns {backup, facts}: the copy's name, and what is in it.
  async keepData(image) {
    const backup = path.basename((await this.beside(image, COPY(false))).stdout);
    return { backup, facts: await this.factsOf(image) };
  }

  // The same as facts(), for a board that is stopped.
  async factsOf(image, what = {}) {
    return JSON.parse((await this.beside(image, '-', ['-e', `FACTS=${JSON.stringify({ ...what, db: DB })}`])).stdout);
  }

  // Starts this version where nobody can reach it, on a copy of what the stopped board has: the file that keepData() made. So until everybody gets
  // to it, a new version has never had the board's own data in its hands, and whoever starts the old one again finds that as it was.
  // {ready, ask, facts, end}. clearUp() removes it too.
  async openAside(image, backup) {
    const volume = `ai-kanban-update-${this.id}-aside`;
    const board = this.pretend(volume);
    const { end } = board;
    board.end = async () => {
      await end();
      await this.dropVolume(volume);
    };
    await this.makeVolume(volume, image);
    await this.beside(image, `import { copyFileSync } from 'node:fs'; copyFileSync((process.env.BACKUP_DIR || '/backups') + '/' + ${quoted(path.basename(backup))}, '/aside/kanban.db');`, ['-v', `${volume}:/aside`]);
    await this.startOn(volume, image);
    return board;
  }

  // Puts this version in the place of the one before, for everybody. When Docker did its part and the version is the trouble, the error has failed: true.
  async open(image) {
    await this.docker(['tag', image, this.tag]);
    try {
      await this.compose(this.files, ['up', '-d', '--no-build', '--no-deps', SERVICE], { timeout: this.patience.up, onStart: this.onChange });
    } finally {
      // The one before is gone by now, also when the new one couldn't be started.
      const [now] = await this.listed().catch(() => []);
      this.container = now?.id ?? this.container;
    }
    const runs = (await this.docker(['inspect', '--format', '{{.Image}}', this.container])).stdout;
    if (runs !== image) throw new Error(`Docker started ${runs.slice(7, 19)} instead of ${image.slice(7, 19)}.`);
    const health = await this.ready();
    // From outside too: this is where people and agents come in.
    const outside = () => fetch(`${this.url}/api/health`, { signal: AbortSignal.timeout(10_000) }).then((r) => r.ok, () => false);
    for (let tries = 1; this.url && !(await outside()); tries++) {
      if (tries === 5) throw new Error(`It runs, but doesn't answer at ${this.url}.`);
      await pause(1000);
    }
    return health;
  }

  // Puts the data from before back. aside: the name under which the database that is there now stays beside it. There is a board at every moment, the
  // one or the other, and one that was cut off here is done from the start again. isBack() says whether it is done.
  async putDataBack(image, backup, aside) {
    await this.beside(
      image,
      `import fs from 'node:fs'; import path from 'node:path'; import { DatabaseSync } from 'node:sqlite';
       const from = path.join(process.env.BACKUP_DIR || '/backups', ${quoted(path.basename(backup))}); const db = process.env.DB_PATH || ${quoted(DB)};
       const aside = path.join(path.dirname(db), ${quoted(aside)}); const fresh = aside + '.next';
       const flush = (file) => { const fd = fs.openSync(file, 'r'); fs.fsyncSync(fd); fs.closeSync(fd); };
       if (fs.existsSync(aside) && !fs.existsSync(fresh)) process.exit(0);
       fs.copyFileSync(from, fresh + '.partial'); fs.chmodSync(fresh + '.partial', 0o600); flush(fresh + '.partial'); fs.renameSync(fresh + '.partial', fresh);
       if (fs.existsSync(db)) {
         // What is still in its log goes into the file. Left there, it would be taken for the other's. That is refused while somebody has it open: a
         // board that was started by hand meanwhile, and that would go on writing into a file that is no longer its own.
         try { const it = new DatabaseSync(db); it.exec('PRAGMA busy_timeout = 10000; PRAGMA journal_mode = DELETE'); it.close(); } catch (err) {
           if (/locked|busy/i.test(err.message)) { console.error('Somebody has started the board meanwhile, so its data stays as it is.'); process.exit(1); }
         }
         // Two names for one file, so that nothing has to be copied. Where a disk can't do that, a copy.
         fs.rmSync(aside, { force: true });
         try { fs.linkSync(db, aside); } catch { fs.copyFileSync(db, aside + '.partial'); flush(aside + '.partial'); fs.renameSync(aside + '.partial', aside); }
         for (const end of ['-wal', '-shm']) if (fs.existsSync(db + end)) fs.renameSync(db + end, aside + end);
       } else fs.writeFileSync(aside, '');
       fs.renameSync(fresh, db);
       flush(path.dirname(db));`,
    );
  }

  // Whether the database that was there is set aside under this name, and the one from before in its place.
  async isBack(image, aside) {
    const { stdout } = await this.beside(image, `import fs from 'node:fs'; import path from 'node:path'; const aside = path.join(path.dirname(process.env.DB_PATH || ${quoted(DB)}), ${quoted(aside)}); console.log(fs.existsSync(aside) && !fs.existsSync(aside + '.next'));`);
    return stdout === 'true';
  }

  // Removes the oldest of these names of images, [{name, id}], and returns what stays: the last few of each kind. Only names that this program gave
  // (whoever calls this wrote them down) and that still mean the same image. Somebody can have one of their own that looks like it.
  async tidy(names, keep = 3) {
    const kept = (name) => /:before-[^:]*$/.test(name);
    const old = [names.filter((n) => kept(n.name)), names.filter((n) => !kept(n.name))].flatMap((kind) => kind.slice(0, -keep));
    for (const { name, id } of old) {
      const is = await this.docker(['image', 'inspect', '--format', '{{.Id}}', name], { allowFail: true });
      if (is.ok && is.stdout === id) await this.docker(['image', 'rm', name], { allowFail: true });
    }
    return names.filter((n) => !old.includes(n));
  }
}

// The copy that a version makes before it opens a board that another one used. same: for the version that runs already, which needs none.
const COPY = (same) =>
  same
    ? "console.log('')"
    : `import { readConfig } from './src/config.js'; import { copyBeforeUpdate } from './src/upgrade.js';
       const { dbPath, backups } = readConfig(); console.log(copyBeforeUpdate(dbPath, backups));`;

// All test files, several at a time, as continuous integration runs them. Tests that fail when the machine is busy get a second try by themselves.
const SUITE = `
set -e
export HOME=/tmp/home CI=true GITHUB_ACTIONS=true RUNNER_OS=Linux RUNNER_NAME=x RUNNER_TEMP=/tmp ENABLE_RUNNER_TRACING=true ACTIONS_RUNNER_X=1 AGENT_TOOLSDIRECTORY=/x
mkdir -p $HOME /tmp/app /tmp/logs; cd /tmp/app; tar xf -
git config --global user.name t; git config --global user.email t@t; git config --global init.defaultBranch main; git config --global --add safe.directory '*'
git init -q; git add -A; git commit -qm 'The version that is tested'
cat > /tmp/one.sh <<'END'
n=$(basename "$1")
timeout -s KILL 600 node --disable-warning=ExperimentalWarning --test --test-reporter=spec "$1" > "/tmp/logs/$n" 2>&1 < /dev/null || echo "$1" >> /tmp/$2
END
touch /tmp/first /tmp/second
at=$(( $(nproc) * 6 / 10 )); [ $at -lt 2 ] && at=2
ls test/*.test.js | xargs -P $at -I{} sh /tmp/one.sh {} first
while read -r f; do echo "SECOND TRY $f"; sh /tmp/one.sh "$f" second; done < /tmp/first
while read -r f; do echo "FAILED $f"; sed -n '/failing tests:/,$p' "/tmp/logs/$(basename "$f")" | head -60; done < /tmp/second
echo "FILES $(ls test/*.test.js | wc -l | tr -d ' ')"
`;
