// Tries scripts/update-board.js with Docker, on a board of its own beside the one that you use: another Compose project, name, port and volumes, which
// are all removed at the end. The tests (test/update-board.test.js) do the same without Docker, and more of it.
//
//   node test/proof/update-board.js            about two minutes. Only the committed files count.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { freePort } from '../local-board.js';

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const name = `kanban-proof-${randomBytes(3).toString('hex')}`;
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`)));
const repo = path.join(home, 'ai-kanban');
const port = await freePort();
const KEYS = { api: randomBytes(12).toString('hex'), director: randomBytes(12).toString('hex') };
// Its own home, so that nothing of yours is replaced (/kanban-loop), but your way to Docker.
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(KANBAN_|COMPOSE_)/.test(k))), HOME: path.join(home, 'home'), KANBAN_UPDATE_PROOF: '1', DOCKER_CONFIG: process.env.DOCKER_CONFIG ?? path.join(os.homedir(), '.docker') };
const sh = (bin, args, opts = {}) => execFileSync(bin, args, { cwd: fs.existsSync(repo) ? repo : home, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts })?.trim();
const git = (...args) => sh('git', args);
const docker = (...args) => sh('docker', args);
const say = (line) => console.log(`\n== ${line}`);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

const call = async (method, at, body, agent = 'human') => {
  const director = agent === 'human';
  const res = await fetch(`http://127.0.0.1:${port}${at}`, { method, headers: { 'content-type': 'application/json', 'x-agent': agent, authorization: `Bearer ${KEYS.api}`, ...(director && { 'x-role': 'director', 'x-director-key': KEYS.director }) }, ...(body && { body: JSON.stringify(body) }) });
  const out = await res.json();
  if (!res.ok) throw new Error(`${method} ${at}: ${res.status} ${JSON.stringify(out)}`);
  return out;
};
const commit = (files, message) => {
  for (const [file, change] of Object.entries(files)) fs.writeFileSync(path.join(repo, file), change(fs.readFileSync(path.join(repo, file), 'utf8')));
  git('add', '-A');
  git('commit', '-qm', message);
  return git('rev-parse', 'HEAD');
};
// stopAt: Ctrl-C once it is in this phase (scripts/update-note.js), after so many ms.
const update = ({ stopAt = null, after = 0, watch = 6 } = {}) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/update-board.js', '--watch', String(watch)], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let said = '';
    for (const out of [child.stdout, child.stderr]) out.on('data', (d) => (process.stdout.write(d), (said += d)));
    const looking = setInterval(() => {
      let phase = null;
      try {
        ({ phase } = JSON.parse(fs.readFileSync(path.join(repo, 'data', 'update.json'), 'utf8')));
      } catch {} // It isn't there, or is being written.
      if (!stopAt || phase !== stopAt) return;
      clearInterval(looking);
      setTimeout(() => (console.log(`   (Ctrl-C, ${after} ms after it was in the phase "${stopAt}")`), child.kill('SIGINT')), after);
    }, 5);
    child.on('exit', (code) => (clearInterval(looking), resolve({ code, said })));
  });
const mine = () => {
  const list = (args) => docker(...args, '--format', '{{json .}}').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return [...list(['ps', '-a', '--filter', 'label=ai-kanban.update']), ...list(['volume', 'ls', '--filter', 'label=ai-kanban.update']), ...list(['network', 'ls', '--filter', 'label=ai-kanban.update'])];
};
const running = () => docker('inspect', '--format', '{{.Image}} {{.State.Status}}', name);
const version = () => Number(docker('exec', name, 'node', '--disable-warning=ExperimentalWarning', '-e', "const {DatabaseSync}=require('node:sqlite');console.log(new DatabaseSync('/data/kanban.db',{readOnly:true}).prepare('PRAGMA user_version').get().user_version)"));

let others;
let lead;
try {
  others = docker('ps', '--format', '{{.ID}} {{.Names}}');
  say('A board of this version, in use');
  fs.mkdirSync(env.HOME);
  execFileSync('git', ['clone', '-q', HERE, repo], { env });
  git('config', 'user.name', 't');
  git('config', 'user.email', 't@t');
  git('checkout', '-q', '-B', 'main');
  git('remote', 'remove', 'origin');
  // Two test files are enough here: whether all pass on Linux is another question.
  for (const f of fs.readdirSync(path.join(repo, 'test')).filter((f) => f.endsWith('.test.js') && !['criteria.test.js', 'backups.test.js'].includes(f))) fs.rmSync(path.join(repo, 'test', f));
  const first = commit({ 'docker-compose.yml': (t) => t.replace('image: ai-kanban:latest', `image: ${name}:latest`).replace('container_name: ai-kanban', `container_name: ${name}`) }, 'As it is now');
  fs.writeFileSync(path.join(repo, '.env'), `COMPOSE_PROJECT_NAME=${name}\nKANBAN_PORT=${port}\nKANBAN_API_KEY=${KEYS.api}\nKANBAN_DIRECTOR_KEY=${KEYS.director}\nKANBAN_REPOS=${home}\n`);
  sh('docker', ['compose', 'up', '-d', '--build'], { stdio: ['ignore', 'ignore', 'pipe'] });
  for (let i = 0; i < 100 && !(await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.ok, () => false)); i++) await pause(200);
  await call('POST', '/api/projects', { key: 'APP', name: 'App', repo_path: repo, hands_off: true, deliver_command: 'npm run update-board', checks: [{ name: 'tests', command: 'node --test test/criteria.test.js', required: true }] });
  for (const title of ['Held', 'Free', 'Free too']) await call('POST', '/api/tasks', { project: 'APP', title, status: 'todo', criteria: ['It works'] });
  await call('POST', '/api/projects/APP/loop/start', { goal: 'Finish it', participants: [{ agent: 'ann' }, { agent: 'bob' }] });
  await call('POST', '/api/tasks/APP-1/claim', {}, 'ann');
  await call('POST', '/api/tasks/APP-1/heartbeat', { minutes: 60 }, 'ann');
  await call('POST', '/api/tasks/APP-1/comments', { body: 'Half of it' }, 'ann');
  const [imageBefore] = running().split(' ');
  const schema = version();

  const migration = (t) => t.replace(/\n\];\n/, '\n  `CREATE TABLE added (id INTEGER PRIMARY KEY);`,\n];\n');
  const good = commit({ 'src/db.js': migration }, 'Something better');
  // The board runs from this folder, which still has the version from before.
  git('branch', '-f', 'next', good);
  git('reset', '-q', '--hard', first);
  git('init', '-q', '--bare', path.join(home, 'origin'));
  git('remote', 'add', 'origin', path.join(home, 'origin'));
  git('push', '-q', 'origin', 'next:main');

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
  assert.equal(running(), `${imageBefore} running`);
  assert.equal(git('rev-parse', 'HEAD'), first);
  assert.deepEqual(mine(), []);
  lead.kill('SIGKILL');
  fs.rmSync(file);

  say('An update, while an agent works on it. Ctrl-C while the version is exchanged changes nothing about it');
  let beats = 0;
  let busy = true;
  const working = (async () => {
    while (busy) {
      if (await call('POST', '/api/tasks/APP-1/heartbeat', { minutes: 60 }, 'ann').then(() => true, () => false)) beats += 1;
      await pause(250);
    }
  })();
  out = await update({ stopAt: 'exchange' });
  busy = false;
  await working;
  assert.equal(out.code, 0);
  assert.match(out.said, /The version is being exchanged\. This ends by itself/);
  for (let step = 1; step <= 8; step++) assert.match(out.said, new RegExp(`^${step}/8  `, 'm'));
  assert.equal(version(), schema + 1);
  assert.equal(git('rev-parse', 'HEAD'), good);
  const loop = await call('GET', '/api/projects/APP/loop');
  assert.equal(loop.status, 'running');
  let task = await call('GET', '/api/tasks/APP-1');
  assert.equal(task.assignee, 'ann');
  assert.deepEqual(mine(), [], 'nothing of the try is left');
  const [imageGood] = running().split(' ');
  assert.notEqual(imageGood, imageBefore);
  assert.equal(docker('image', 'inspect', '--format', '{{.Id}}', `${name}:before-${good.slice(0, 12)}`), imageBefore);
  console.log(`   (${beats} heartbeats got through)`);

  say('Once more: nothing to do');
  out = await update();
  assert.equal(out.code, 0);
  assert.match(out.said, /The board runs \w+ already/);

  say('A version that goes wrong once people are on it. Ctrl-C on the way back changes nothing about that either');
  const harm = `\nif (!process.env.KANBAN_TRY && process.env.HOSTNAME && (await import('node:os')).networkInterfaces().eth0) setTimeout(() => app.kanban.tx(() => { app.kanban.db.exec("UPDATE project_loops SET status = 'paused', stop_reason = 'It got that wrong'"); app.kanban.log(1, null, null, 'system', 'loop_paused', {}); }), 3000);\n`;
  const bad = commit({ 'src/db.js': (t) => migration(t).replace(/added \(id INTEGER PRIMARY KEY\);`,\n\];/, 'more (id INTEGER PRIMARY KEY);`,\n];'), 'src/index.js': (t) => t + harm }, 'Something worse');
  git('push', '-q', 'origin', 'main');
  git('reset', '-q', '--hard', good);
  const opened = (async () => {
    for (;;) {
      await pause(100);
      const now = await Promise.resolve().then(running).catch(() => '');
      if (now.startsWith(imageGood) || !now.includes('running')) continue;
      if (await call('POST', '/api/tasks/APP-1/comments', { body: 'The other half' }, 'ann').then(() => true, () => false)) return;
    }
  })();
  out = await update({ stopAt: 'restored' });
  await opened;
  assert.equal(out.code, 1);
  assert.match(out.said, /The version is being exchanged\. This ends by itself/);
  assert.doesNotMatch(out.said, /MAY BE DOWN/);
  assert.match(out.said, /The loop of APP is paused, and nobody did that: It got that wrong/);
  assert.match(out.said, /The board is back on the version from before, with its data/);
  assert.match(out.said, /ann wrote a comment on APP-1/);
  assert.equal(running().split(' ')[0], imageGood);
  assert.equal(version(), schema + 1);
  assert.equal(git('rev-parse', 'HEAD'), good);
  task = await call('GET', '/api/tasks/APP-1');
  assert.equal(task.assignee, 'ann');
  assert.equal(task.comments.length, 1);
  assert.equal((await call('GET', '/api/projects/APP/loop')).status, 'running');
  assert.match(docker('exec', name, 'ls', '/data'), /kanban\.db\.replaced-/);
  assert.deepEqual(mine(), []);
  assert.notEqual(bad, good);

  assert.equal(docker('ps', '--format', '{{.ID}} {{.Names}}').split('\n').filter((l) => !l.endsWith(name)).join('\n'), others, 'your own containers are as they were');
  say('All of it worked');
} finally {
  lead?.kill('SIGKILL');
  if (fs.existsSync(path.join(repo, '.env'))) sh('docker', ['compose', 'down', '-v', '--remove-orphans'], { stdio: 'ignore' });
  const images = docker('image', 'ls', '--format', '{{.Repository}}:{{.Tag}}', name).split('\n').filter(Boolean);
  if (images.length) docker('image', 'rm', '-f', ...images);
  fs.rmSync(home, { recursive: true, force: true });
}
