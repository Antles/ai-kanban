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
// What Docker says when the machine or the internet is the trouble, and not what it was asked to do.
const NOT_THE_VERSION = /no space left on device|not enough disk space|ENOSPC|failed to (?:do request|resolve (?:source|reference)|fetch)|i\/o timeout|TLS handshake|no such host|connection (?:refused|reset)|temporary (?:error|failure)|cannot connect to the docker daemon|toomanyrequests/i;

// Runs a program to its end: {ok, stdout, stderr}, or an error with what it said. In a process group of its own, so that Ctrl-C in the window
// doesn't end it in the middle of the exchange. from: a program whose output it reads, as [bin, ...args]. signal: ends it, and refuses to start it.
// That is always an error, also with allowFail, so that nobody takes it for an answer.
export function run(bin, args, { input = '', from = null, cwd, env, timeout = 0, signal, allowFail = false, onLine = null } = {}) {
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
    const limit = timeout && setTimeout(() => end(`It took longer than ${Math.round(timeout / 60_000)} minutes.`), timeout);
    child.stdout.on('data', (d) => {
      stdout = (stdout + d).slice(-OUTPUT_KEEP);
      if (onLine) for (const line of String(d).split('\n').filter(Boolean)) onLine(line);
    });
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
      const ok = code === 0 && !why && !sourceFailed;
      if (ok || (allowFail && !signal?.aborted)) return resolve({ ok, stdout: stdout.trimEnd(), stderr: stderr.trimEnd() });
      const said = why || sourceFailed || error?.message || (stderr.trim() || stdout.trim()).split('\n').slice(-15).join('\n') || `ended with ${code}`;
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

const quoted = (value) => JSON.stringify(value);
const quiet = ['--input-type=module', '--disable-warning=ExperimentalWarning'];

// A board in a container that is there: ask it something, or look into its database.
class Board {
  constructor(docker, container) {
    Object.assign(this, { docker, container });
  }

  // {status, body}. status 0: it couldn't be reached.
  async ask(method, at, body, { agent = 'update-board', role, timeout = 20_000 } = {}) {
    const out = await this.docker(['exec', '-i', this.container, 'node', ...quiet, '-e', ASK], { input: JSON.stringify({ method, path: at, body, agent, role, timeout }), timeout: timeout + 30_000, allowFail: true });
    return out.ok ? JSON.parse(out.stdout) : { status: 0, body: { error: out.stderr } };
  }

  async facts(what = {}) {
    const db = what.db ?? DB;
    return JSON.parse((await this.docker(['exec', '-i', '-e', `FACTS=${JSON.stringify({ ...what, db })}`, this.container, 'node', ...quiet, '-'], { input: FACTS })).stdout);
  }

  async runs() {
    const out = await this.docker(['inspect', '--format', '{{.State.Running}}', this.container], { allowFail: true });
    return out.ok && out.stdout === 'true';
  }

  // Waits until it answers. Otherwise an error with what the board itself said.
  async ready(seconds = 300) {
    for (const until = Date.now() + seconds * 1000; Date.now() < until; await pause(250)) {
      const { status, body } = await this.ask('GET', '/api/health', undefined, { timeout: 5000 });
      if (status === 200 && body.ok) return body;
      if (!(await this.runs())) break;
    }
    const { stdout, stderr } = await this.docker(['logs', '--tail', '15', this.container], { allowFail: true });
    throw new Error(`It didn't start. What it said:\n${`${stdout}\n${stderr}`.trim() || '(nothing)'}`);
  }

  // Its volume without a name goes with it.
  async end() {
    await this.docker(['rm', '-f', '-v', this.container], { allowFail: true });
  }
}

export class DockerBoard extends Board {
  // The board that was started with Docker Compose from this folder.
  static async find(repo, { signal } = {}) {
    const place = new DockerBoard(null, repo, signal);
    const { docker } = place;
    const up = await docker(['version', '--format', '{{.Server.Version}}'], { timeout: 30_000 }).catch((err) => err);
    if (up instanceof Error) throw signal?.aborted ? up : new Later(up.code === 'ENOENT' ? "Docker isn't installed on this machine, or isn't on the PATH." : "Docker isn't running, or doesn't answer. Start it first.");
    const list = (await docker(['ps', '-a', '--no-trunc', '--format', '{{.State}} {{.ID}} {{.Label "com.docker.compose.project"}}', '--filter', `label=com.docker.compose.service=${SERVICE}`, '--filter', `label=com.docker.compose.project.working_dir=${repo}`])).stdout;
    const all = list.split('\n').filter(Boolean).map((row) => row.split(' '));
    if (new Set(all.map(([, , project]) => project)).size > 1) throw new Later(`${all.length} boards were started from ${repo}. This knows how to update one.`);
    // An exchange that was cut off can leave two. The one that runs comes first, and otherwise the newest, as Docker lists them.
    const [, id] = all.find(([state]) => state === 'running') ?? all[0] ?? [];
    return id ? Object.assign(place, { container: id }).look() : null;
  }

  // signal: ends whatever it is doing, except inside toTheEnd(). last: this one call goes on all the same, since it clears up.
  constructor(container, repo, signal) {
    super((args, { last = false, ...opts } = {}) => run('docker', args, { ...opts, signal: last ? undefined : this.signal }), container);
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
    const port = c.NetworkSettings.Ports?.['8080/tcp']?.[0];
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
        await this.docker([...remove, id], { allowFail: true, last: true });
        gone += 1;
      }
    }
    return gone;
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
        if (this.env[name] && this.env[name] !== service.environment?.[name]) throw new Error(`The board has ${name === 'API_KEY' ? 'an' : 'a'} ${name}, and would come back ${service.environment?.[name] ? 'with another' : 'without it'}. Set KANBAN_${name} in .env.`);
      }
      this.tag = service.image ?? this.tag;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // A name for one of the board's images, beside the one that Docker Compose uses.
  called(version) {
    return `${this.tag.replace(/@.*$|:[^:/]*$/, '')}:${version}`;
  }

  // Builds the image from the commit itself, never from the files in the folder. Returns its id.
  async build(commit) {
    const name = this.called(commit.slice(0, 12));
    await run('docker', ['build', '--label', `${REVISION}=${commit}`, '-t', name, '-'], { from: ['git', '-C', this.repo, 'archive', '--format=tar', commit], signal: this.signal, timeout: 30 * 60_000 });
    return (await this.docker(['image', 'inspect', '--format', '{{.Id}}', name])).stdout;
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
      for (const b of boards) await this.docker(['rm', '-f', '-v', b.container], { allowFail: true, last: true });
      for (const name of names) await this.docker(['volume', 'rm', '-f', volume(name)], { allowFail: true, last: true });
    };
    try {
      for (const name of names) {
        await this.docker(['volume', 'create', ...this.label, volume(name)]);
        // A new volume that is mounted where the image has a folder gets that folder's owner. The board isn't root.
        await this.docker(['run', '--rm', ...this.label, '--network', 'none', '-v', `${volume(name)}:/data`, '--entrypoint', 'true', this.image]);
      }
      const [first, ...rest] = names;
      const script = `import { copyFileSync, renameSync } from 'node:fs'; import { writeBackup } from './src/backups.js';
        const made = writeBackup({ dbPath: ${quoted(DB)}, dir: '/copies/${first}' }); renameSync(made.file, '/copies/${first}/kanban.db');
        ${rest.map((name) => `copyFileSync('/copies/${first}/kanban.db', '/copies/${name}/kanban.db');`).join(' ')}
        console.log(JSON.stringify(made));`;
      const made = await this.docker(['run', '--rm', ...this.label, '--network', 'none', '--volumes-from', this.container, ...names.flatMap((name) => ['-v', `${volume(name)}:/copies/${name}`]), '--entrypoint', 'node', this.image, ...quiet, '-e', script]);
      return {
        bytes: JSON.parse(made.stdout).bytes,
        // Starts this image on one of the copies.
        open: async (name, image) => {
          const { args, env } = this.settings({ DB_PATH: DB, BACKUP_DIR: '/data/backups', BACKUP_HOURS: '0' });
          const container = `${volume(name)}-board`;
          boards.push(new Board((a, o) => this.docker(a, o), container));
          const repos = this.mounts.filter((m) => m.Type === 'bind' && !['/data', '/backups'].includes(m.Destination)).flatMap((m) => ['-v', `${m.Source.replace(/^\/host_mnt/, '')}:${m.Destination}:ro`]);
          // As before the real exchange, so that what happens there has been tried too.
          await this.docker(['run', '--rm', ...this.label, '--network', 'none', '-v', `${volume(name)}:/data`, ...args, '--entrypoint', 'node', image, ...quiet, '-e', COPY(image === this.image)], { env });
          await this.docker(['run', '-d', '--name', container, ...this.label, '--network', 'none', '-v', `${volume(name)}:/data`, ...repos, ...args, image], { env });
          return boards.at(-1);
        },
        end,
      };
    } catch (err) {
      await end();
      throw err;
    }
  }

  // Whether anything that carries this run's label is still there.
  async left() {
    const lists = [['ps', '-aq'], ['volume', 'ls', '-q'], ['network', 'ls', '-q']];
    return (await Promise.all(lists.map((list) => this.docker([...list, '--filter', `label=${LABEL}=${this.id}`], { last: true })))).flatMap((o) => o.stdout.split('\n').filter(Boolean));
  }

  // ------------------------------------------------------------- the exchange, which is always done inside toTheEnd()

  // Gives the image that runs now a name of its own, so that nothing clears it away. Returns that. before: the commit that comes in its place.
  async keepImage(before) {
    const name = this.called(`before-${before.slice(0, 12)}`);
    await this.docker(['tag', this.image, name]);
    return name;
  }

  async stop() {
    const { stderr } = await this.docker(['stop', '-t', '30', this.container], { timeout: 120_000, allowFail: true });
    if (await this.runs()) throw new Error(`The board couldn't be stopped: ${stderr}`);
  }

  // A program of this image on the data of the board that is stopped.
  beside(image, script, more = []) {
    const { args, env } = this.settings();
    return this.docker(['run', '--rm', '-i', ...this.label, '--network', 'none', '--volumes-from', this.container, ...args, ...more, '--entrypoint', 'node', image, ...quiet, ...(script === '-' ? ['-'] : ['-e', script])], { env, ...(script === '-' && { input: FACTS }) });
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

  // Starts this version on the real data where nobody can reach it. {ready, ask, facts, end}
  async openAside(image) {
    const { args, env } = this.settings({ BACKUP_HOURS: '0' });
    const container = `ai-kanban-update-${this.id}-aside`;
    await this.docker(['run', '-d', '--name', container, ...this.label, '--network', 'none', '--volumes-from', this.container, ...args, image], { env });
    const board = new Board((a, o) => this.docker(a, o), container);
    board.end = async () => {
      // Told to stop first, so that it closes its database.
      await this.docker(['stop', '-t', '30', container], { allowFail: true });
      await this.docker(['rm', '-f', '-v', container], { allowFail: true });
    };
    return board;
  }

  // Puts this version in the place of the one before, for everybody.
  async open(image) {
    await this.docker(['tag', image, this.tag]);
    await this.compose(this.files, ['up', '-d', '--no-build', '--no-deps', SERVICE], { timeout: 180_000 });
    this.container = (await this.compose(this.files, ['ps', '-q', '--no-trunc', SERVICE])).stdout.split('\n')[0];
    const runs = (await this.docker(['inspect', '--format', '{{.Image}}', this.container])).stdout;
    if (runs !== image) throw new Error(`Docker started ${runs.slice(7, 19)} instead of ${image.slice(7, 19)}.`);
    const health = await this.ready(60);
    // From outside too: this is where people and agents come in.
    if (this.url && !(await fetch(`${this.url}/api/health`, { signal: AbortSignal.timeout(10_000) }).then((r) => r.ok, () => false))) throw new Error(`It runs, but doesn't answer at ${this.url}.`);
    return health;
  }

  // Puts the data from before back. aside: the name under which the database that is there now stays beside it, since somebody worked with it.
  async putDataBack(image, backup, aside = null) {
    await this.beside(
      image,
      `import fs from 'node:fs'; import path from 'node:path';
       const from = path.join(process.env.BACKUP_DIR || '/backups', ${quoted(path.basename(backup))}); const db = process.env.DB_PATH || ${quoted(DB)};
       const fresh = db + '.back'; fs.copyFileSync(from, fresh); fs.chmodSync(fresh, 0o600);
       const aside = ${quoted(aside)} && path.join(path.dirname(db), ${quoted(aside)});
       for (const end of ['', '-wal', '-shm']) if (fs.existsSync(db + end)) aside ? fs.renameSync(db + end, aside + end) : fs.rmSync(db + end);
       fs.renameSync(fresh, db);`,
    );
  }

  // Removes what earlier updates kept, except for the last three: images of this program's own, by the names that it gives them.
  async tidy(keep = 3) {
    const rows = (await this.docker(['image', 'ls', '--format', '{{.Tag}} {{.ID}}', this.called('').slice(0, -1)], { allowFail: true })).stdout.split('\n').map((row) => row.split(' '));
    for (const mine of [/^before-[0-9a-f]{12}$/, /^[0-9a-f]{12}$/]) {
      // Docker lists the newest first.
      for (const [tag] of rows.filter(([t]) => mine.test(t)).slice(keep)) await this.docker(['image', 'rm', this.called(tag)], { allowFail: true });
    }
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
