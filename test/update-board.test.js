// The one command that brings the main branch to the board that people use (KB-152): scripts/update-board.js, whole, on a real board of the
// version from before, one of the next, and agents that work on it meanwhile. Only Docker is left out (test/local-board.js);
// test/proof/update-board.js tries that part.
import { describe, test as single, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MIGRATIONS } from '../src/db.js';
import { DockerBoard, Later } from '../scripts/board-docker.js';
import { thisProcess } from '../scripts/processes.js';
import { differences, doneSince, parseUpdateArgs, unexplained, updateBoard } from '../scripts/update-board.js';
import { afterUpdate, askedToFinish, readNote, writeNote } from '../scripts/update-note.js';
import { LocalBoard, boardRepo } from './local-board.js';

const NEXT = MIGRATIONS.length + 1;
const ends = [];
// Each has a board and a repo of its own, and most of the time they wait.
const tests = [];
const test = (...args) => tests.push(args);
let repo;
let first;
let home;
const realHome = process.env.HOME;
const versions = {};
const HOST = 'src/index.js';
// What a version does by itself in the board's process a moment after its start, for the tests of versions that do harm.
const soon = (when, code) => (text) => `${text}\nif (${when}) setTimeout(() => { ${code} }, 400);\n`;
const PAUSE = "app.kanban.tx(() => { app.kanban.db.exec(\"UPDATE project_loops SET status = 'paused', stop_reason = 'It got that wrong'\"); app.kanban.log(1, null, null, 'system', 'loop_paused', {}); });";

before(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'update-home-'))); // where the runner keeps its checkouts
  process.env.HOME = home;
  repo = boardRepo();
  first = repo.git('rev-parse', 'HEAD');
  // Each from the first one, as a merge into the main branch would bring it. All but one change the database, as versions do.
  const from = (name, files) => {
    repo.git('checkout', '-q', '-B', name, first);
    versions[name] = repo.change({ 'src/version-note.js': `export const NOTE = '${name}';\n`, ...files }, `Make it ${name}`);
  };
  const migration = (sql) => ({ 'src/db.js': (text) => text.replace(/\n\];\n/, `\n  \`${sql}\`,\n];\n`) });
  from('good', migration('CREATE TABLE added (id INTEGER PRIMARY KEY);'));
  from('same-schema', {});
  from('loses-comments', migration('DELETE FROM comments;'));
  from('pauses', { [HOST]: soon('true', PAUSE) });
  from('wont-start', { [HOST]: (text) => `${text}\nif (process.env.LIVE) throw new Error('No start today');\n` });
  from('harms-aside', { [HOST]: (text) => `${text}\nif (process.env.ASIDE) app.kanban.db.exec("DELETE FROM comments");\n` });
  from('harms-later', { ...migration('CREATE TABLE added (id INTEGER PRIMARY KEY);'), [HOST]: (text) => `${text}\nif (process.env.LIVE && !process.env.ASIDE) setTimeout(() => { ${PAUSE} }, 1500);\n` });
  from('keyed', { 'src/key.js': `export const KEY = 'ghp_${'a1'.repeat(18)}';\n` });
  from('named', { 'docs/notes.md': 'As we did it in Secret Garden.\n' });
  repo.git('checkout', '-q', 'main');
});
after(async () => {
  for (const end of ends.reverse()) await end();
  process.env.HOME = realHome;
  fs.rmSync(home, { recursive: true, force: true });
  repo.remove();
});

// A board of the first version with a loop that runs, a task that somebody holds, and one that is under review. allowed: deliver_command is set.
async function inUse({ to = 'good', allowed = true, live } = {}) {
  const mine = { dir: fs.realpathSync(fs.mkdtempSync(path.join(repo.dir, '..', 'update-repo-'))) };
  repo.git('clone', '-q', repo.dir, mine.dir);
  const git = (...args) => repo.git('-C', mine.dir, ...args);
  git('remote', 'remove', 'origin');
  git('config', 'user.name', 't');
  git('config', 'user.email', 't@t');
  const place = await LocalBoard.start({ dir: mine.dir }, first, { live });
  const files = { env: path.join(mine.dir, '.env'), data: path.join(mine.dir, 'data') };
  ends.push(async () => {
    await place.end();
    fs.rmSync(mine.dir, { recursive: true, force: true });
  });
  const call = async (method, at, body, agent = 'human', role = agent === 'human' ? 'director' : undefined) => {
    const out = await place.ask(method, at, body, { agent, role });
    assert.ok(out.status >= 200 && out.status < 300, `${method} ${at}: ${JSON.stringify(out.body)}`);
    return out.body;
  };
  await call('POST', '/api/projects', { key: 'APP', name: 'App', repo_path: mine.dir, hands_off: true, ...(allowed && { deliver_command: 'npm run update-board' }) });
  await call('POST', '/api/projects', { key: 'GARDEN', name: 'Secret Garden', hands_off: true });
  for (const title of ['Held', 'Reviewed', 'Free', 'Free too', 'Free as well']) await call('POST', '/api/tasks', { project: 'APP', title, status: 'todo', criteria: ['It works'] });
  await call('POST', '/api/projects/APP/loop/start', { goal: 'Finish it', participants: [{ agent: 'ann' }, { agent: 'bob' }] });
  await call('POST', '/api/tasks/APP-1/claim', {}, 'ann');
  await call('POST', '/api/tasks/APP-1/heartbeat', { minutes: 120 }, 'ann');
  await call('POST', '/api/tasks/APP-1/comments', { body: 'Half of it is there' }, 'ann');
  await call('POST', '/api/tasks/APP-2/claim', {}, 'ann');
  await call('POST', '/api/tasks/APP-2/criteria', { items: [0], evidence: 'Seen' }, 'ann');
  await call('POST', '/api/tasks/APP-2/submit', { summary: 'Done', no_code: true }, 'ann');
  await call('POST', '/api/tasks/APP-2/claim-review', {}, 'bob');
  // The next version gets to the main branch.
  git('branch', '-q', 'incoming', versions[to]);
  const lines = [];
  const update = (opts = {}, more = {}) => {
    place.signal = more.signal;
    return updateBoard({ ...parseUpdateArgs([], {}), commit: versions[to], watch: 2, hold: 1, from: first, ...opts }, {
      say: (l) => lines.push(l), repo: mine.dir, files, place, login: { isOn: () => false }, leadWait: 100, loopCommand: { before: async () => 'none', after: async () => '' }, ...more,
    }).finally(() => (place.signal = undefined));
  };
  // A main branch without "origin": what is merged there is what is new.
  const merge = () => git('update-ref', 'refs/heads/main', versions[to]);
  return { place, call, git, update, merge, files, said: () => lines.join('\n'), dir: mine.dir };
}
// A lead of this board that ends its turns 700 ms after it was asked to. waits: it knows of updates, and otherwise it just ends.
async function leadOf(b, key, waits, url = b.place.url) {
  const file = path.join(b.files.data, 'leads', `ai-kanban.lead.${key.toLowerCase()}.${new URL(url).port}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ url, key, repo: `/code/${key}`, chosen: 'claude' }));
  const program = `
    const fs = require('node:fs'); const file = ${JSON.stringify(file)};
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), pid: process.pid, started: Math.round(performance.timeOrigin) }));
    process.on('SIGINT', () => setTimeout(() => {
      if (!${waits}) process.exit(0);
      fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), waits_for_update: process.pid }));
    }, 700));
    setInterval(() => {}, 1000); console.log('up');`;
  const child = spawn(process.execPath, ['-e', program], { stdio: ['ignore', 'pipe', 'inherit'] });
  ends.push(async () => child.kill('SIGKILL'));
  await once(child.stdout, 'data');
  return child;
}
// The tests of the project itself are not what is tested here.
const checks = (b) => b.call('PATCH', '/api/projects/APP', { checks: [{ name: 'tests', command: 'true', required: true }] });
// The folder still has the version from before, though its main branch has moved: as after a merge elsewhere and a fetch.
async function ready(opts) {
  const b = await inUse(opts);
  await checks(b);
  const origin = `${b.dir}-origin`;
  b.git('clone', '-q', '--bare', b.dir, origin);
  ends.push(async () => fs.rmSync(origin, { recursive: true, force: true }));
  b.git('--git-dir', origin, 'update-ref', 'refs/heads/main', versions[opts?.to ?? 'good']);
  b.git('remote', 'add', 'origin', origin);
  return b;
}
const failure = (promise) => promise.then(() => assert.fail('It went through'), (err) => err);
const untouched = async (b, was) => {
  assert.equal(b.place.now?.child.pid, was, 'the board was never away');
  assert.deepEqual(await b.place.left(), []);
  assert.equal(b.git('rev-parse', 'main'), first);
  assert.equal(readNote(b.files), null);
};

test('one command brings a board in use to the next version: loops, claims and all that is written stay', { timeout: 120_000 }, async () => {
  const b = await ready();
  const was = await b.place.facts();
  assert.equal(was.version, MIGRATIONS.length);
  // Agents that know nothing of it: one asks for turns and waits for them, one works. While the board is away they try again.
  const over = new AbortController();
  const did = { turns: 0, beats: 0, away: 0 };
  const agent = async (fn) => {
    while (!over.signal.aborted) {
      (await fn()) || (did.away += 1);
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const agents = [
    agent(async () => {
      const { status, body } = await b.place.ask('POST', '/api/projects/APP/loop/next', { agent: 'bob', wait_seconds: 1 }, { agent: 'bob' });
      if (status === 200) assert.notEqual(body.action, 'stop', body.reason);
      return status === 200 && (did.turns += 1);
    }),
    agent(async () => (await b.place.ask('POST', '/api/tasks/APP-1/heartbeat', { minutes: 120 }, { agent: 'ann' })).status === 200 && (did.beats += 1)),
  ];
  const out = await b.update();
  const said = b.said();
  over.abort();
  await Promise.all(agents);

  assert.equal(out.to, versions.good);
  for (let step = 1; step <= 8; step++) assert.match(said, new RegExp(`^${step}/8  `, 'm'));
  assert.deepEqual(b.place.asked, ['test 22.13', 'build', 'copies', 'keep', 'stop', 'aside', 'open', 'tidy']);
  assert.match(said, /2 projects and 5 tasks are the same in every column, and the database went from version \d+ to \d+/);
  assert.match(said, /1 running loop and 2 claims: the same in both versions after 2 seconds/);
  assert.match(said, /APP-1: a heartbeat keeps the claim/);
  assert.match(said, /APP: ann asked for a turn and got "\w+" after \d+ seconds, as in the version that runs now/);
  assert.match(said, /the database is sound/);
  assert.match(said, /the board was away for \d+\.\d seconds/);

  const is = await b.place.facts({ check: true });
  assert.equal(is.version, NEXT);
  assert.deepEqual(is.damage, []);
  assert.equal(is.loops[0].status, 'running');
  assert.deepEqual(is.claims.map((c) => [c.task, c.assignee, c.reviewer, c.hold_ms]), was.claims.map((c) => [c.task, c.assignee, c.reviewer, c.hold_ms]));
  assert.deepEqual(is.projects, was.projects);
  assert.ok(did.turns > 2 && did.beats > 10 && did.away > 0, JSON.stringify(did));
  assert.equal(b.git('rev-parse', 'HEAD'), versions.good, 'the folder that the lead runs from is up to date too');
  assert.deepEqual(await b.place.left(), [], 'the copies are gone');
  assert.equal(readNote(b.files), null);
  // The data from before, once: the new version took this copy for the one that it makes before an upgrade.
  assert.deepEqual(fs.readdirSync(path.join(b.place.home, 'backups')).filter((f) => f.endsWith('.db')), [out.backup]);

  // Once more: there is nothing to do.
  b.place.commit = versions.good;
  assert.equal((await b.update({ from: '' })).already, true);
});

test('a version that loses something is found on the copy, and the board has noticed nothing', { timeout: 60_000 }, async () => {
  const b = await ready({ to: 'loses-comments' });
  const { pid } = b.place.now.child;
  const err = await failure(b.update());
  assert.match(err.message, /^Stopped at step 4 of 8\. On a copy of your data, the new version changes what is on the board:\n  APP has 0 instead of 1 comments\. Nothing on your board has changed\.$/);
  await untouched(b, pid);
});

test('a version that stops a running loop is found on the copy too', { timeout: 60_000 }, async () => {
  const b = await ready({ to: 'pauses' });
  const { pid } = b.place.now.child;
  const err = await failure(b.update());
  assert.match(err.message, /^Stopped at step [45] of 8\. .*(another status|the loop of APP is paused \(It got that wrong\) in the new version, and running in the one that runs now)/s);
  await untouched(b, pid);
});

test('tests that fail, a key and the name of another project each stop it at the first look, without saying the word', { timeout: 60_000 }, async () => {
  const b = await ready({ to: 'keyed' });
  const { pid } = b.place.now.child;
  let err = await failure(b.update());
  assert.match(err.message, /^Stopped at step 1 of 8\. This shouldn't be in there:\n  src\/key\.js:1: a GitHub token/);
  assert.doesNotMatch(err.message, /ghp_/);
  err = await failure(b.update({ commit: versions.named }));
  assert.match(err.message, /isn't on origin\/main/);
  b.git('--git-dir', `${b.dir}-origin`, 'update-ref', 'refs/heads/main', versions.named);
  err = await failure(b.update({ commit: '' }));
  assert.match(err.message, /docs\/notes\.md:1: the name of another project of yours/);
  assert.doesNotMatch(err.message, /Garden/);
  b.place.suite = { ...b.place.suite, passed: false, failed: ['test/a.test.js'], output: 'not ok 1' };
  err = await failure(b.update({ commit: '', allow: ['secret garden'] }));
  assert.match(err.message, /^Stopped at step 2 of 8\. test\/a\.test\.js fails on Linux with Node 22\.13, twice:\nnot ok 1/);
  b.place.suite = { ...b.place.suite, passed: true };
  await b.call('PATCH', '/api/projects/APP', { checks: [{ name: 'tests', command: 'echo broken here; exit 1', required: true }] });
  err = await failure(b.update({ commit: '', allow: ['Secret Garden'] }));
  assert.match(err.message, /tests fails here, twice:\nbroken here/);
  await untouched(b, pid);
});

for (const [to, live, why] of [['wont-start', { LIVE: '1' }, /It didn't start\. What it said:.*No start today/s], ['harms-aside', {}, /The new version changes what is on the board:\n  APP has 0 instead of 1 comments/]]) {
  test(`what goes wrong before anybody can reach the new version takes nobody's work: ${to}`, { timeout: 60_000 }, async () => {
    const b = await ready({ to, live });
    const was = await b.place.facts();
    const err = await failure(b.update());
    assert.match(err.message, /^Stopped at step 7 of 8\./);
    assert.match(err.message, why);
    assert.match(err.message, /The board is back on the version from before, with its data\. Nobody could reach the new one, so nothing is lost\.$/);
    assert.equal(b.place.running, b.place.image);
    assert.deepEqual(differences(was, await b.place.facts()), []);
    assert.equal(b.git('rev-parse', 'HEAD'), first);
    assert.equal(readNote(b.files), null);
  });
}

test('when a check fails after people are on it, the board goes back with its data, and it says what agents did meanwhile', { timeout: 60_000 }, async () => {
  const b = await ready({ to: 'harms-later', live: { LIVE: '1' } });
  const was = await b.place.facts();
  let opened = false;
  const working = (async () => {
    while (!opened) {
      await new Promise((r) => setTimeout(r, 50));
      if ((await b.place.facts().catch(() => was)).version !== NEXT || !b.place.running || !(await b.place.runs())) continue;
      if ((await b.place.ask('POST', '/api/tasks/APP-1/comments', { body: 'The other half is there now' }, { agent: 'ann' })).status !== 201) continue;
      opened = true;
      await b.place.ask('POST', '/api/tasks', { project: 'APP', title: 'Found on the way', description: 'It breaks when it is empty' }, { agent: 'ann' });
    }
  })();
  const err = await failure(b.update({ watch: 4 }));
  await working;
  assert.match(err.message, /^Stopped at step 8 of 8\. Something changed that nobody did:\n  The loop of APP is paused, and nobody did that: It got that wrong/);
  assert.match(err.message, /The board is back on the version from before, with its data\./);
  assert.match(err.message, /this was done on the new one, and isn't on the board any more:\n  \d\d:\d\d  ann wrote a comment on APP-1\n  \d\d:\d\d  ann made APP-6\n/);
  const file = /All that was written is in (\S+\.md), and the database as it was left is (kanban\.db\.replaced-\S+), next/.exec(err.message);
  const kept = fs.readFileSync(file[1], 'utf8');
  assert.match(kept, /The other half is there now/);
  assert.match(kept, /APP-6: Found on the way[\s\S]*It breaks when it is empty/);
  assert.ok(fs.existsSync(path.join(path.dirname(b.place.db), file[2])));
  const is = await b.place.facts({ check: true });
  assert.deepEqual(differences(was, is), []);
  assert.deepEqual(is.damage, []);
  assert.equal(is.version, MIGRATIONS.length);
  assert.equal(b.place.running, b.place.image);
  assert.equal(b.git('rev-parse', 'HEAD'), first);
});

// As it is when the machine goes off right after the old board was stopped and its data copied, and the new version has begun to change it.
async function cutOff(b) {
  await b.place.stop();
  const image = await b.place.build(versions.good);
  const { backup, facts } = await b.place.keepData(image);
  const aside = await b.place.openAside(image);
  await aside.ready();
  await aside.end();
  b.git('merge', '-q', '--ff-only', versions.good);
  const gone = spawn('true');
  await once(gone, 'exit');
  writeNote(b.files, { pid: gone.pid, started: 1, phase: 'exchange', asked: [], from: first, to: versions.good, main: 'main', main_before: first, old_image: b.place.image, image, backup, before: facts });
  b.place.asked.length = 0;
}

test('an update that was killed in the middle of the exchange is taken back first', { timeout: 60_000 }, async () => {
  const b = await ready();
  const was = await b.place.facts();
  await cutOff(b);
  b.place.suite = { ...b.place.suite, passed: false, failed: ['test/a.test.js'] };
  const err = await failure(b.update());
  assert.match(b.said(), /The last update was cut off in the middle of the exchange\. First the board goes back.*\nThe board is back on the version from before, with its data\. Nobody could reach the new one/);
  assert.match(err.message, /Stopped at step 2.*Nothing on your board has changed\.$/s);
  assert.deepEqual(differences(was, await b.place.facts()), []);
  assert.equal(b.git('rev-parse', 'HEAD'), first);
});

test('without a person in front of it, it runs only where the Director has allowed that, and never on a team board', { timeout: 60_000 }, async () => {
  const b = await ready({ allowed: false });
  const { pid } = b.place.now.child;
  let err = await failure(b.update());
  assert.match(err.message, /^Nobody has allowed this without a person in front of it\. The Director can, in the settings of APP/);
  assert.deepEqual(b.place.asked, []);
  // An agent can't allow it, neither here nor in a project that it makes.
  let out = await b.place.ask('PATCH', '/api/projects/APP', { deliver_command: 'npm run update-board' }, { agent: 'ann' });
  assert.equal(out.status, 403);
  out = await b.place.ask('POST', '/api/projects', { key: 'MINE', name: 'Mine', deliver_command: 'npm run update-board' }, { agent: 'ann' });
  assert.equal(out.status, 403, JSON.stringify(out.body));
  // A person in a terminal needs no such setting. What they have not committed is not theirs to lose.
  fs.writeFileSync(path.join(b.dir, 'src', 'version-note.js'), 'mine');
  err = await failure(b.update({}, { terminal: true }));
  assert.ok(err instanceof Later);
  assert.match(err.message, /src\/version-note\.js in .* has changes that aren't committed, and the new version changes it too\. Commit them first\. Nothing on your board has changed/);
  fs.rmSync(path.join(b.dir, 'src', 'version-note.js'));
  // One at a time.
  writeNote(b.files, { ...thisProcess(), phase: 'trying' });
  err = await failure(b.update({}, { terminal: true }));
  assert.ok(err instanceof Later && /Another update is under way/.test(err.message));
  fs.rmSync(path.join(b.files.data, 'update.json'));
  await untouched(b, pid);
  b.place.ask = async () => ({ status: 200, body: { mode: 'team' } });
  assert.match((await failure(b.update({}, { terminal: true }))).message, /This is a team board/);
});

test('leads are asked to finish, wait for the end, and go on: by themselves, or started again if they are of an older version', { timeout: 60_000 }, async () => {
  const b = await ready({ to: 'same-schema' });
  const [knows, older, elsewhere] = [await leadOf(b, 'NEW', true), await leadOf(b, 'OLD', false), await leadOf(b, 'FAR', false, 'http://127.0.0.1:1')];
  const started = [];
  const out = await b.update({}, { startLead: async (l) => (started.push(l.key), assert.equal(readNote(b.files), null, 'the update is over'), '/log') });
  assert.equal(out.done, true);
  assert.deepEqual(started, ['OLD']);
  assert.equal(older.exitCode, 0);
  assert.equal(knows.exitCode, null);
  assert.equal(elsewhere.exitCode, null, "another board's lead isn't asked");
  assert.match(b.said(), /the lead of NEW goes on by itself/);
  assert.match(b.said(), /the lead of OLD goes on in the background\. What it says is in \/log/);
});

test('whoever stops it before the exchange keeps the version that runs, also when the lead makes room at that very moment', { timeout: 60_000 }, async () => {
  const b = await ready({ to: 'same-schema' });
  const { pid } = b.place.now.child;
  const stopped = /^Stopped at step 7 of 8\. It was stopped\. Nothing on your board has changed\.$/;
  // Without a lead, while it looks for /kanban-loop.
  let stop = new AbortController();
  let err = await failure(b.update({}, { signal: stop.signal, loopCommand: { before: async () => (stop.abort(), 'none'), after: async () => assert.fail('it went on') } }));
  assert.ok(err instanceof Later);
  assert.match(err.message, stopped);
  await untouched(b, pid);
  // The leads are out of the way 700 ms after they were asked. It was stopped before that, and looks again after it.
  const [knows, older] = [await leadOf(b, 'NEW', true), await leadOf(b, 'OLD', false)];
  stop = new AbortController();
  const started = [];
  const running = failure(b.update({}, { signal: stop.signal, leadWait: 2500, startLead: async (l) => (started.push(l.key), '/log') }));
  while (!/the lead of OLD finishes the turns/.test(b.said())) await new Promise((r) => setTimeout(r, 20));
  assert.equal(readNote(b.files).phase, 'leads');
  setTimeout(() => stop.abort(), 200);
  err = await running;
  assert.ok(err instanceof Later);
  assert.match(err.message, stopped);
  assert.equal(older.exitCode, 0, 'it had made room');
  assert.equal(knows.exitCode, null);
  assert.deepEqual(started, ['OLD'], 'the leads go on');
  assert.match(b.said(), /the lead of NEW goes on by itself/);
  assert.ok(!b.place.asked.includes('stop'), b.place.asked.join());
  await untouched(b, pid);
});

// The signal stays, so this is about all that comes after that moment too.
const stopsAt = (b, method) => {
  const stop = new AbortController();
  const real = b.place[method];
  b.place[method] = function (...args) {
    stop.abort();
    return real.apply(this, args);
  };
  return stop.signal;
};

test('an exchange that has begun goes to its end, whoever stops it', { timeout: 60_000 }, async () => {
  const b = await ready();
  const out = await b.update({}, { signal: stopsAt(b, 'toTheEnd') });
  assert.equal(out.done, true);
  assert.deepEqual(b.place.asked, ['test 22.13', 'build', 'copies', 'keep', 'stop', 'aside', 'open', 'tidy']);
  assert.equal((await b.place.facts()).version, NEXT);
  assert.match(b.said(), /The board runs \w+ now\./);
  assert.doesNotMatch(b.said(), /It was stopped/);
  assert.equal(readNote(b.files), null);
});

test('going back goes to its end too, whoever stops it', { timeout: 60_000 }, async () => {
  const b = await ready({ to: 'wont-start', live: { LIVE: '1' } });
  const was = await b.place.facts();
  const err = await failure(b.update({}, { signal: stopsAt(b, 'putDataBack') }));
  assert.match(err.message, /No start today/);
  assert.match(err.message, /The board is back on the version from before, with its data\. Nobody could reach the new one, so nothing is lost\.$/);
  assert.equal(b.place.running, b.place.image);
  assert.ok(await b.place.runs());
  assert.deepEqual(differences(was, await b.place.facts()), []);
  assert.equal(readNote(b.files), null);
});

test('whoever stops it while an earlier update is taken back gets the board back, and no new version', { timeout: 60_000 }, async () => {
  const b = await ready();
  const was = await b.place.facts();
  await cutOff(b);
  const signal = stopsAt(b, 'putDataBack');
  const { putDataBack } = b.place;
  let note;
  b.place.putDataBack = function (...args) {
    note = readNote(b.files);
    return putDataBack.apply(this, args);
  };
  const err = await failure(b.update({}, { signal }));
  assert.equal(note.pid, process.pid, 'it is under way again, so leads and other updates wait');
  assert.ok(err instanceof Later);
  assert.match(err.message, /^It was stopped\./);
  assert.match(b.said(), /The board is back on the version from before, with its data/);
  assert.deepEqual(b.place.asked, ['stop', 'open']);
  assert.ok(await b.place.runs());
  assert.deepEqual(differences(was, await b.place.facts()), []);
  assert.equal(readNote(b.files), null);
});

test('what is asked of Docker is refused or cut short once somebody has stopped it, and never during the exchange', { timeout: 30_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pretend-docker-'));
  const at = (file) => path.join(dir, file);
  // A board that runs, and needs half a second to stop.
  fs.writeFileSync(at('running'), 'true\n');
  fs.writeFileSync(at('container'), JSON.stringify([{ Image: 'old', Name: '/board', Config: { Image: 'board:latest', Labels: { 'com.docker.compose.project': 'mine', 'com.docker.compose.project.config_files': '/code/docker-compose.yml' } }, NetworkSettings: {}, Mounts: [] }]));
  fs.writeFileSync(at('image'), JSON.stringify([{ Config: {} }]));
  fs.writeFileSync(at('docker'), `#!/bin/sh
cd '${dir}'
case "$*" in
  version*) echo 29 ;;
  "ps -a"*) echo "running c1 mine" ;;
  *State.Running*) cat running ;;
  "inspect --format {{.Image}}"*) echo new ;;
  inspect*) cat container ;;
  "image inspect"*) cat image ;;
  stop*) sleep 0.5; echo false > running ;;
  compose*" up "*) sleep 0.2; echo true > running ;;
  compose*" ps "*) echo c2 ;;
  exec*) cat > /dev/null; sleep 0.3; echo '{"status":200,"body":{"ok":true}}' ;;
esac
`, { mode: 0o755 });
  const { PATH } = process.env;
  process.env.PATH = `${dir}${path.delimiter}${PATH}`;
  try {
    const stop = new AbortController();
    const place = await DockerBoard.find('/code', { signal: stop.signal });
    await place.toTheEnd(async () => {
      setTimeout(() => stop.abort(), 150);
      await place.stop();
      assert.ok(stop.signal.aborted);
      assert.equal(await place.runs(), false);
      assert.deepEqual(await place.open('new'), { ok: true });
      assert.equal((await place.ask('GET', '/api/health')).status, 200);
      assert.equal((await place.facts()).status, 200);
    });
    assert.equal(place.container, 'c2');
    const stopped = (err) => err instanceof Later && err.message === 'It was stopped.';
    for (const what of ['look', 'runs', 'facts', 'ready', 'stop']) await assert.rejects(place[what](), stopped, what);
    await assert.rejects(place.ask('GET', '/api/health'), stopped);
    assert.equal(fs.readFileSync(at('running'), 'utf8'), 'true\n');
    // Cut short in the middle: an error too, and not taken for what Docker answered.
    const later = new AbortController();
    const other = await DockerBoard.find('/code', { signal: later.signal });
    setTimeout(() => later.abort(), 150);
    await Promise.all([assert.rejects(other.stop(), stopped), assert.rejects(other.ask('GET', '/api/health'), stopped)]);
    assert.equal(fs.readFileSync(at('running'), 'utf8'), 'true\n');
  } finally {
    process.env.PATH = PATH;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a lead stays away while the version is exchanged, and only then', async () => {
  const files = { data: path.join(repo.dir, 'data') };
  assert.equal(await afterUpdate(files), false);
  writeNote(files, { ...thisProcess(), phase: 'trying', asked: [] });
  assert.equal(await afterUpdate(files), false, 'while it is tried, a lead can work');
  assert.equal(await askedToFinish(files), false);
  writeNote(files, { ...thisProcess(), phase: 'leads', asked: [process.pid] });
  assert.equal(await askedToFinish(files), true);
  let said = 0;
  const waiting = afterUpdate(files, { said: () => (said += 1), every: 20 });
  await new Promise((r) => setTimeout(r, 200));
  fs.rmSync(path.join(files.data, 'update.json'));
  assert.equal(await waiting, true);
  assert.equal(said, 1);
  // One that was killed keeps nobody away.
  writeNote(files, { pid: process.pid, started: 1, phase: 'exchange', asked: [] });
  assert.equal(await afterUpdate(files), false);
  fs.rmSync(path.join(files.data, 'update.json'));
});

test('what a board did by itself is told apart from what somebody did', () => {
  const claim = { task: 'APP-1', status: 'in_progress', assignee: 'ann', reviewer: null, hold_ms: null, quiet_since: Date.parse('2026-01-01T10:00:00Z') };
  const loop = { project: 'APP', status: 'running', mode: 'lead', goal: '', agents: ['ann'], iteration: 3, stop_reason: null };
  const was = { projects: { APP: { todo: 1 } }, loops: [loop], claims: [claim] };
  const act = (actor, action, detail = {}, at = '2026-01-01T11:00:00Z') => ({ actor, action, detail, at, project: 'APP', task: action.startsWith('loop') ? null : 'APP-1' });
  const seen = (more) => unexplained(was, { ...was, done: [], ...more });
  assert.deepEqual(seen({}), []);
  assert.deepEqual(seen({ projects: { APP: { todo: 0, done: 1 } } }), [], 'agents work');
  const paused = { loops: [{ ...loop, status: 'paused', stop_reason: 'Nobody has joined' }] };
  assert.match(seen(paused)[0], /The loop of APP is paused, and nobody did that: Nobody has joined/);
  assert.equal(seen({ ...paused, done: [act('system', 'loop_paused')] }).length, 1);
  assert.deepEqual(seen({ ...paused, done: [act('human', 'loop_updated')] }), []);
  assert.deepEqual(seen({ loops: [{ ...loop, status: 'paused', stop_reason: 'It ran for as long as it may (max_minutes)' }] }), []);
  assert.match(seen({ claims: [] })[0], /APP-1 is no longer with ann, and nobody gave it back/);
  assert.deepEqual(seen({ claims: [], done: [act('ann', 'submitted')] }), []);
  assert.deepEqual(seen({ claims: [], done: [act('system', 'claim_expired', { ttl_minutes: 60 })] }), [], 'it was due');
  assert.equal(seen({ claims: [], done: [act('system', 'claim_expired', { ttl_minutes: 90 })] }).length, 1, 'it was not');
  assert.match(differences(was, { ...was, loops: [{ ...loop, iteration: 4 }] })[0], /The loop of APP has another iteration \(4 instead of 3\)/);
  const said = doneSince({ done: [act('ann', 'submitted'), act('system', 'claim_expired')], comments: [], tasks: [{ task: 'APP-1', title: 'T', handoff: 'All of it', commit: 'abc' }] });
  assert.equal(said.count, 1);
  assert.match(said.brief[0], /^\d\d:\d\d  ann handed in APP-1$/);
  assert.match(said.long, /Handed in as commit abc:\n\nAll of it/);
});

test('the command is locked until a cut-off update can lose nothing, also when the lead starts it', async () => {
  // Without a PATH there is no Docker and no git, so that nothing could happen here if the lock were gone.
  for (const env of [{}, { KANBAN_DELIVERY: '1', KANBAN_PROJECT: 'APP', KANBAN_COMMIT: 'abc' }]) {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(new URL('../scripts/update-board.js', import.meta.url))], { env: { ...env, PATH: '' } });
    let said = '';
    for (const out of [child.stdout, child.stderr]) out.on('data', (d) => (said += d));
    const code = await new Promise((resolve) => child.on('close', resolve));
    assert.match(said, /This command isn't ready yet, and nothing was changed/);
    // Something in the way, and no fault of what was delivered.
    assert.equal(code, 75);
  }
});

describe('updating a board', { concurrency: 4 }, () => tests.forEach((args) => single(...args)));
