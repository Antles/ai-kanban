// Tries scripts/update-board.js with Docker, on boards of their own beside the one that you use: other Compose projects, names, ports and volumes, which
// are all removed at the end. The tests (test/update-*.test.js, test/board-docker.test.js) do the same without Docker, and more of it.
//
//   node test/proof/update-board.js            all parts at the same time, about four minutes. Only the committed files count.
//   node test/proof/update-board.js cut-off    one of them: whole, cut-off, back, port or hang
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { freePort } from '../local-board.js';

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PARTS = { whole, 'cut-off': cutOff, back, port: portTaken, hang };
const [part] = process.argv.slice(2);
if (!part) {
  const all = await Promise.all(Object.keys(PARTS).map((name) => new Promise((resolve) => {
    const child = spawn(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), name], { stdio: ['ignore', 'pipe', 'pipe'] });
    for (const out of [child.stdout, child.stderr]) out.on('data', (d) => process.stdout.write(String(d).replace(/^(?=.)/gm, `${name.padEnd(8)}| `)));
    child.on('exit', (code) => resolve([name, code]));
  })));
  const bad = all.filter(([, code]) => code !== 0).map(([name]) => name);
  console.log(bad.length ? `\nWent wrong: ${bad.join(', ')}` : '\nAll parts worked');
  process.exit(bad.length ? 1 : 0);
}
if (!PARTS[part]) throw new Error(`There is no part ${part}. There are ${Object.keys(PARTS).join(', ')}`);

const name = `kanban-proof-${randomBytes(3).toString('hex')}`;
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`)));
const repo = path.join(home, 'ai-kanban');
const port = await freePort();
const KEYS = { api: `${randomBytes(12).toString('hex')}$x`, director: randomBytes(12).toString('hex') };
// Its own home, so that nothing of yours is replaced (/kanban-loop), but your way to Docker.
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(KANBAN_|COMPOSE_)/.test(k))), HOME: path.join(home, 'home'), DOCKER_CONFIG: process.env.DOCKER_CONFIG ?? path.join(os.homedir(), '.docker') };
const DOCKER = execFileSync('/bin/sh', ['-c', 'command -v docker'], { encoding: 'utf8' }).trim();
const sh = (bin, args, opts = {}) => execFileSync(bin, args, { cwd: fs.existsSync(repo) ? repo : home, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts })?.trim();
const git = (...args) => sh('git', args);
const docker = (...args) => sh('docker', args);
const compose = (...args) => sh('docker', ['compose', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
const say = (line) => console.log(`\n== ${line}`);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

const call = async (method, at, body, agent = 'human') => {
  const director = agent === 'human';
  const res = await fetch(`http://127.0.0.1:${port}${at}`, { method, headers: { 'content-type': 'application/json', 'x-agent': agent, authorization: `Bearer ${KEYS.api}`, ...(director && { 'x-role': 'director', 'x-director-key': KEYS.director }) }, ...(body && { body: JSON.stringify(body) }) });
  const out = await res.json();
  if (!res.ok) throw new Error(`${method} ${at}: ${res.status} ${JSON.stringify(out)}`);
  return out;
};
const answers = () => fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(3000) }).then((r) => r.ok, () => false);
const up = async () => {
  for (let i = 0; i < 150 && !(await answers()); i++) await pause(200);
  assert.ok(await answers(), 'the board answers');
};
const comment = (body) => call('POST', '/api/tasks/APP-1/comments', { body }, 'ann');
const comments = async () => (await call('GET', '/api/tasks/APP-1')).comments.map((c) => c.body);
const note = () => {
  try {
    return JSON.parse(fs.readFileSync(path.join(repo, 'data', 'update.json'), 'utf8'));
  } catch {
    return null; // It isn't there, or is being written.
  }
};
const commit = (files, message) => {
  for (const [file, change] of Object.entries(files)) fs.writeFileSync(path.join(repo, file), change(fs.readFileSync(path.join(repo, file), 'utf8')));
  git('add', '-A');
  git('commit', '-qm', message);
  return git('rev-parse', 'HEAD');
};
// Something new gets to the main branch of origin. The folder that the board runs from stays where it is.
const next = (files, message) => {
  const at = git('rev-parse', 'HEAD');
  const sha = commit(files, message);
  git('push', '-q', '-f', 'origin', 'HEAD:main');
  git('reset', '-q', '--hard', at);
  return sha;
};
const migration = (table) => (t) => t.replace(/\n\];\n/, `\n  \`CREATE TABLE ${table} (id INTEGER PRIMARY KEY);\`,\n];\n`);
// A version that pauses the loop by itself some seconds after people get to it: only then has it a network.
const harm = `\nif (process.env.HOSTNAME && (await import('node:os')).networkInterfaces().eth0) setTimeout(() => app.kanban.tx(() => { app.kanban.db.exec("UPDATE project_loops SET status = 'paused', stop_reason = 'It got that wrong'"); app.kanban.log(1, null, null, 'system', 'loop_paused', {}); }), 3000);\n`;

const updates = new Set();
// What a "docker" before the real one does with a call that has these words in it: "fail" or "hang".
const rule = (words, what) => fs.writeFileSync(path.join(home, 'rule'), words ? `case "$*" in *${words.map((w) => `"${w}"`).join('*')}*) ${what === 'hang' ? 'sleep 600' : 'echo "made to fail" >&2; exit 1'} ;; esac\n` : '');
// stopAt: Ctrl-C once it is in this phase (scripts/update-note.js), after so many ms. killAt: the same as a power cut, for it and all that it started.
const update = ({ stopAt = null, killAt = null, after = 0, watch = 6, args = [] } = {}) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/update-board.js', '--watch', String(watch), ...args], { cwd: repo, env: { ...env, PATH: `${path.join(home, 'bin')}:${env.PATH}` }, stdio: ['ignore', 'pipe', 'pipe'] });
    updates.add(child);
    let said = '';
    for (const out of [child.stdout, child.stderr]) out.on('data', (d) => (process.stdout.write(d), (said += d)));
    const looking = setInterval(() => {
      const at = stopAt ?? killAt;
      if (!at || !(typeof at === 'function' ? at(note()) : note()?.phase === at)) return;
      clearInterval(looking);
      setTimeout(() => {
        console.log(`   (${stopAt ? 'Ctrl-C' : 'power cut'}, ${after} ms after it was at "${note()?.phase}")`);
        if (stopAt) return child.kill('SIGINT');
        const started = sh('ps', ['-A', '-o', 'pid=,ppid=']).split('\n').map((l) => l.trim().split(/\s+/).map(Number)).filter(([, parent]) => parent === child.pid);
        child.kill('SIGKILL');
        for (const [pid] of started) for (const it of [-pid, pid]) try { process.kill(it, 'SIGKILL'); } catch {} // It can have ended.
      }, after);
    }, 5);
    child.on('exit', (code) => (clearInterval(looking), resolve({ code, said })));
  });
// Another run that gets no further than the tests.
const again = async () => {
  rule(['build -t ai-kanban-tests'], 'fail');
  const out = await update();
  rule(null);
  return out;
};
// What an update left behind: whatever carries the label of a process that is gone.
const left = () => [['ps', '-a'], ['volume', 'ls'], ['network', 'ls']].flatMap((list) => docker(...list, '--filter', 'label=ai-kanban.update', '--format', '{{.Label "ai-kanban.update.by"}}').split('\n').filter((by) => [...updates].some((child) => child.pid === Number(by.split(':')[0]))));
const running = () => docker('inspect', '--format', '{{.Image}} {{.State.Status}}', name);
const version = () => Number(docker('exec', name, 'node', '--disable-warning=ExperimentalWarning', '-e', "const {DatabaseSync}=require('node:sqlite');console.log(new DatabaseSync('/data/kanban.db',{readOnly:true}).prepare('PRAGMA user_version').get().user_version)"));
// How often a text is in one of the databases that were set aside.
const inAside = (file, body) => Number(docker('exec', name, 'node', '--disable-warning=ExperimentalWarning', '-e', `const {DatabaseSync}=require('node:sqlite');console.log(new DatabaseSync('/data/${file}',{readOnly:true}).prepare('SELECT COUNT(*) AS n FROM comments WHERE body = ?').get(${JSON.stringify(body)}).n)`));

let first;
let imageFirst;
let schema;
let lead;
try {
  say('A board of this version, in use');
  fs.mkdirSync(env.HOME);
  fs.mkdirSync(path.join(home, 'bin'));
  rule(null);
  fs.writeFileSync(path.join(home, 'bin', 'docker'), `#!/bin/sh\n. '${home}/rule'\nexec '${DOCKER}' "$@"\n`, { mode: 0o755 });
  execFileSync('git', ['clone', '-q', HERE, repo], { env });
  git('config', 'user.name', 't');
  git('config', 'user.email', 't@t');
  git('checkout', '-q', '-B', 'main');
  git('remote', 'remove', 'origin');
  // Two test files are enough here: whether all pass on Linux is another question.
  for (const f of fs.readdirSync(path.join(repo, 'test')).filter((f) => f.endsWith('.test.js') && !['criteria.test.js', 'backups.test.js'].includes(f))) fs.rmSync(path.join(repo, 'test', f));
  first = commit({ 'docker-compose.yml': (t) => t.replace('image: ai-kanban:latest', `image: ${name}:latest`).replace('container_name: ai-kanban', `container_name: ${name}`) }, 'As it is now');
  // $$ is a $ for Docker Compose.
  fs.writeFileSync(path.join(repo, '.env'), `COMPOSE_PROJECT_NAME=${name}\nKANBAN_PORT=${port}\nKANBAN_API_KEY='${KEYS.api}'\nKANBAN_DIRECTOR_KEY=${KEYS.director}\nKANBAN_REPOS=${home}\n`);
  compose('up', '-d', '--build');
  await up();
  await call('POST', '/api/projects', { key: 'APP', name: 'App', repo_path: repo, hands_off: true, deliver_command: 'npm run update-board', checks: [{ name: 'tests', command: 'node --test test/criteria.test.js', required: true }] });
  for (const title of ['Held', 'Free', 'Free too']) await call('POST', '/api/tasks', { project: 'APP', title, status: 'todo', criteria: ['It works'] });
  await call('POST', '/api/projects/APP/loop/start', { goal: 'Finish it', participants: [{ agent: 'ann' }, { agent: 'bob' }] });
  await call('POST', '/api/tasks/APP-1/claim', {}, 'ann');
  await call('POST', '/api/tasks/APP-1/heartbeat', { minutes: 60 }, 'ann');
  await comment('Half of it');
  [imageFirst] = running().split(' ');
  schema = version();
  git('init', '-q', '--bare', '-b', 'main', path.join(home, 'origin'));
  git('remote', 'add', 'origin', path.join(home, 'origin'));
  git('push', '-q', 'origin', 'main');
  await PARTS[part]();
  assert.deepEqual(left(), [], 'nothing of the tries is left');
  say('All of it worked');
} finally {
  lead?.kill('SIGKILL');
  // One that still runs, because something else went wrong, would make again what is removed here.
  await Promise.all([...updates].map((child) => child.exitCode === null && child.signalCode === null && new Promise((resolve) => (child.once('exit', resolve), child.kill('SIGKILL')))));
  if (fs.existsSync(path.join(repo, '.env'))) sh('docker', ['compose', 'down', '-v', '--remove-orphans'], { stdio: 'ignore' });
  const images = docker('image', 'ls', '--format', '{{.Repository}}:{{.Tag}}', name).split('\n').filter(Boolean);
  if (images.length) docker('image', 'rm', '-f', ...images);
  fs.rmSync(home, { recursive: true, force: true });
}

// ------------------------------------------------------------------ the parts

// One that goes well, with Ctrl-C at the wrong moments, and two at a time.
async function whole() {
  const good = next({ 'src/db.js': migration('added') }, 'Something better');

  say('Ctrl-C while the lead finishes its turns: the lead makes room a moment later, and nothing is exchanged');
  const file = path.join(repo, 'data', 'leads', `ai-kanban.lead.app.${port}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ url: `http://127.0.0.1:${port}`, key: 'APP', repo, chosen: 'claude' }));
  lead = spawn(process.execPath, ['-e', `
    const fs = require('node:fs'); const file = ${JSON.stringify(file)}; const save = (more) => fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), ...more }));
    save({ pid: process.pid, started: Math.round(performance.timeOrigin) });
    process.on('SIGINT', () => setTimeout(() => save({ waits_for_update: process.pid }), 1500));
    setInterval(() => {}, 1000);`], { stdio: 'ignore' });
  let out = await update({ stopAt: 'leads', after: 700, watch: 2 });
  assert.equal(out.code, 75);
  assert.match(out.said, /Stopped at step 7 of 8\. It was stopped\. Nothing on your board has changed\./);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).waits_for_update, lead.pid, 'the lead had made room before it looked again');
  assert.equal(running(), `${imageFirst} running`);
  assert.equal(git('rev-parse', 'HEAD'), first);
  lead.kill('SIGKILL');
  fs.rmSync(file);

  say('An update, while an agent works on it. Ctrl-C while the version is exchanged changes nothing about it, and a second update that is started then neither');
  let beats = 0;
  let busy = true;
  const working = (async () => {
    while (busy) {
      if (await call('POST', '/api/tasks/APP-1/heartbeat', { minutes: 60 }, 'ann').then(() => true, () => false)) beats += 1;
      await pause(250);
    }
  })();
  const seconds = [];
  const more = (async () => {
    for (const phase of ['trying', 'exchange', 'open']) {
      while (note()?.phase !== phase) await pause(20);
      seconds.push(await update());
    }
  })();
  out = await update({ stopAt: 'exchange' });
  busy = false;
  await Promise.all([working, more]);
  for (const s of seconds) assert.deepEqual([s.code, s.said.trim()], [75, s.said.trim().replace(/.*/, (l) => /^Another update is under way( \(process \d+\))?\. This one has changed nothing\.$/.exec(l)?.[0] ?? 'something else')]);
  assert.equal(out.code, 0);
  assert.match(out.said, /The version is being exchanged\. This ends by itself/);
  assert.match(out.said, new RegExp(`the database went from version ${schema} to ${schema + 1}`), 'on the copy, the old version was beside the new one');
  for (let step = 1; step <= 8; step++) assert.match(out.said, new RegExp(`^${step}/8  `, 'm'));
  assert.equal(version(), schema + 1);
  assert.equal(git('rev-parse', 'HEAD'), good);
  assert.equal((await call('GET', '/api/projects/APP/loop')).status, 'running');
  assert.equal((await call('GET', '/api/tasks/APP-1')).assignee, 'ann');
  const [imageGood] = running().split(' ');
  assert.notEqual(imageGood, imageFirst);
  assert.equal(docker('image', 'inspect', '--format', '{{.Id}}', `${name}:before-${good.slice(0, 12)}`), imageFirst);
  console.log(`   (${beats} heartbeats got through)`);

  say('Once more: nothing to do');
  out = await update();
  assert.equal(out.code, 0);
  assert.match(out.said, /The board runs \w+ already/);
}

// Killed on the way there. Nobody had anything against the version.
async function cutOff() {
  next({ 'src/db.js': migration('added') }, 'Something better');
  say('A power cut while the board is stopped, and then docker compose up -d --build: what was there and what comes after stays');
  let out = await update({ killAt: (n) => n?.phase === 'exchange' && n.backup, after: 1500 });
  assert.equal(out.code, null);
  assert.equal(running(), `${imageFirst} exited`);
  compose('up', '-d', '--build');
  await up();
  assert.deepEqual(await comments(), ['Half of it']);
  await comment('A day of work');
  await call('POST', '/api/tasks', { project: 'APP', title: 'Made by hand' }, 'ann');
  out = await again();
  assert.match(out.said, /The last update was cut off\. The board runs .*, and answers\. So it stays as it is, with all that is on it\. What it had before that update is in the backup kanban-/);
  assert.deepEqual(await comments(), ['Half of it', 'A day of work']);
  assert.equal((await call('GET', '/api/tasks?project=APP')).length, 4);

  say('The same, and then the update again');
  out = await update({ killAt: 'exchange', after: 300 });
  out = await again();
  assert.match(out.said, /The board runs .*, and answers/);
  assert.ok(await answers());
  assert.deepEqual(await comments(), ['Half of it', 'A day of work']);

  say('A power cut while Docker Compose exchanges the version, and then docker compose up -d');
  out = await update({ killAt: 'open', after: 600 });
  await pause(1000);
  compose('up', '-d');
  await up();
  assert.deepEqual(await comments(), ['Half of it', 'A day of work']);
  await comment('Another day');
  out = await again();
  assert.deepEqual(await comments(), ['Half of it', 'A day of work', 'Another day']);
  assert.equal(note(), null);
}

// Killed on the way back from a version that went wrong once people were on it.
async function back() {
  next({ 'src/db.js': migration('added'), 'src/index.js': (t) => t + harm }, 'Something worse');
  // Somebody works on it as soon as they can.
  const works = async (body) => {
    while (note()?.phase !== 'open') await pause(50);
    while (running().startsWith(imageFirst) || !(await comment(body).then(() => true, () => false))) await pause(100);
  };

  say('It goes wrong once people are on it. Ctrl-C on the way back changes nothing about that');
  let [out] = await Promise.all([update({ stopAt: 'restored', watch: 20 }), works('The other half')]);
  assert.equal(out.code, 1);
  assert.match(out.said, /The version is being exchanged\. This ends by itself/);
  assert.doesNotMatch(out.said, /MAY BE DOWN/);
  assert.match(out.said, /The loop of APP is paused, and nobody did that: It got that wrong/);
  assert.match(out.said, /The board is back on the version from before, with its data/);
  assert.match(out.said, /ann wrote a comment on APP-1/);
  const aside = /database as it was left is (kanban\.db\.replaced-\S+),/.exec(out.said)[1];
  assert.equal(inAside(aside, 'The other half'), 1);
  assert.equal(running(), `${imageFirst} running`);
  assert.equal(version(), schema);
  assert.equal(git('rev-parse', 'HEAD'), first);
  assert.deepEqual(await comments(), ['Half of it']);
  assert.equal((await call('GET', '/api/projects/APP/loop')).status, 'running');

  say('By itself, it is not tried again');
  out = await update();
  assert.equal(out.code, 1);
  assert.match(out.said, /went wrong when it was put on this board, on .*: Something changed that nobody did.*\nSo it isn't tried again by itself/);

  say('A power cut on the way back, right after the data was put back. docker compose up -d starts the board, and the next update leaves it alone');
  [out] = await Promise.all([update({ killAt: 'restored', watch: 20, args: ['--again'] }), works('The other half again')]);
  await pause(1500);
  compose('up', '-d');
  await up();
  await comment('A day of work');
  out = await again();
  assert.match(out.said, /So it stays as it is/);
  const file = /All that was written is in (\S+\.md)\. The database as it was left is (\S+),/.exec(out.said);
  assert.match(fs.readFileSync(file[1], 'utf8'), /The other half again/);
  assert.equal(inAside(file[2], 'The other half again'), 1);
  assert.deepEqual(await comments(), ['Half of it', 'A day of work']);
}

// Docker itself can't start the new version, or not at that moment.
async function portTaken() {
  say('A docker-compose.yml that cannot start: that is found on the copy, and the board is never away');
  const since = docker('inspect', '--format', '{{.State.StartedAt}}', name);
  next({ 'docker-compose.yml': (t) => t.replace('    restart: unless-stopped', '    restart: unless-stopped\n    user: nosuchuser') }, 'A user that is not there');
  let out = await update();
  assert.equal(out.code, 1);
  assert.match(out.said, /Stopped at step 4 of 8\. Docker can't start the new version as its docker-compose\.yml says: .*nosuchuser[\s\S]*Nothing on your board has changed/);
  assert.equal(docker('inspect', '--format', '{{.State.StartedAt}}', name), since);

  say('A version that loses something: that is found on the copy too');
  next({ 'src/db.js': (t) => t.replace(/\n\];\n/, '\n  `DELETE FROM comments;`,\n];\n') }, 'Something that loses comments');
  out = await update();
  assert.equal(out.code, 1);
  assert.match(out.said, /Stopped at step 4 of 8\. On a copy of your data, the new version changes what is on the board:\n {2}APP has 0 instead of 1 comments\. Nothing on your board has changed/);
  assert.equal(docker('inspect', '--format', '{{.State.StartedAt}}', name), since);

  say('Somebody takes the port while the board is away. Both versions need it, so it says how to go on by hand, and that works as it is printed');
  next({ 'src/db.js': migration('added') }, 'Something better');
  const taker = createServer();
  const taken = (async () => {
    while (note()?.phase !== 'exchange' || !running().endsWith('exited')) await pause(50);
    // Docker says that the board has ended a moment before it lets go of the port.
    while (!(await new Promise((resolve) => taker.once('error', () => resolve(false)).listen(port, '127.0.0.1', () => resolve(true))))) await pause(20);
  })();
  [out] = await Promise.all([update(), taken]);
  assert.equal(out.code, 1);
  assert.match(out.said, /Going back failed: [\s\S]*THE BOARD MAY BE DOWN/);
  await new Promise((r) => taker.close(r));
  const commands = out.said.split('\n').filter((l) => /^ {2}(docker|git) /.test(l));
  console.log(`   (by hand: ${commands.map((c) => c.trim()).join(' && ')})`);
  sh('/bin/sh', ['-ec', commands.join('\n')]);
  await up();
  assert.deepEqual(await comments(), ['Half of it']);
  assert.equal(running(), `${imageFirst} running`);
  await comment('After that');
  out = await update();
  assert.match(out.said, /So it stays as it is/);
  assert.match(out.said, /So it isn't tried again by itself/);
  assert.deepEqual(await comments(), ['Half of it', 'After that']);

  say('Whoever knows better can have it tried again');
  out = await update({ args: ['--again'] });
  assert.equal(out.code, 0);
  assert.equal(version(), schema + 1);
  assert.deepEqual(await comments(), ['Half of it', 'After that']);
}

async function hang() {
  say('Docker hangs while the new version is checked aside: after a minute the board goes back');
  next({ 'src/db.js': migration('added') }, 'Something better');
  rule(['run -d', '-aside-board'], 'hang');
  const out = await update();
  rule(null);
  assert.equal(out.code, 1);
  assert.match(out.said, /It took longer than 60 seconds/);
  assert.match(out.said, /The board is back on the version from before, and nothing had touched its data\./);
  assert.equal(running(), `${imageFirst} running`);
  assert.equal(version(), schema);
  assert.deepEqual(await comments(), ['Half of it']);
}
