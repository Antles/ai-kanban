// Boards to update, for the tests of scripts/update-board.js: each a real one of the version that runs now, in use, with a repo of its own whose main
// branch has the next version. updateKit() is called once by a test file.
import { describe, test as single, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MIGRATIONS } from '../src/db.js';
import { parseUpdateArgs, updateBoard } from '../scripts/update-board.js';
import { readNote } from '../scripts/update-note.js';
import { LocalBoard, boardRepo } from './local-board.js';

export const NEXT = MIGRATIONS.length + 1;
export const failure = (promise) => promise.then(() => assert.fail('It went through'), (err) => err);
const HOST = 'src/index.js';

export function updateKit(title) {
  const ends = [];
  // Each has a board and a repo of its own, and most of the time they wait.
  const tests = [];
  const test = (...args) => tests.push(args);
  let repo;
  let first;
  let home;
  const realHome = process.env.HOME;
  // Each by its name: the commit. "first" is the one that runs.
  const versions = {};
  // What a version does by itself in the board's process a moment after its start, for the tests of versions that do harm.
  const soon = (when, code) => (text) => `${text}\nif (${when}) setTimeout(() => { ${code} }, 400);\n`;
  const PAUSE = "app.kanban.tx(() => { app.kanban.db.exec(\"UPDATE project_loops SET status = 'paused', stop_reason = 'It got that wrong'\"); app.kanban.log(1, null, null, 'system', 'loop_paused', {}); });";

  before(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'update-home-'))); // where the runner keeps its checkouts
    process.env.HOME = home;
    repo = boardRepo();
    first = versions.first = repo.git('rev-parse', 'HEAD');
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
    // It fails only once it is the board.
    from('wont-open', { ...migration('CREATE TABLE added (id INTEGER PRIMARY KEY);'), [HOST]: (text) => `${text}\nif (process.env.LIVE && !process.env.ASIDE) throw new Error('No start for everybody');\n` });
    from('harms-aside', { [HOST]: (text) => `${text}\nif (process.env.ASIDE) app.kanban.db.exec("DELETE FROM comments");\n` });
    // These break once an agent has made this task or taught this lesson, however long that takes.
    const harmsAfter = (there) => ({ ...migration('CREATE TABLE added (id INTEGER PRIMARY KEY);'), [HOST]: (text) => `${text}\nif (process.env.LIVE && !process.env.ASIDE) {
    const looks = setInterval(() => {
      if (!app.kanban.db.prepare(${JSON.stringify(there)}).get()) return;
      clearInterval(looks);
      ${PAUSE}
    }, 50);
  }\n` });
    from('harms-later', harmsAfter("SELECT 1 FROM tasks WHERE title = 'Found on the way'"));
    from('harms-taught', harmsAfter("SELECT 1 FROM lessons WHERE text = 'Never on a Friday'"));
    from('keyed', { 'src/key.js': `export const KEY = 'ghp_${'a1'.repeat(18)}';\n` });
    from('named', { 'docs/notes.md': 'As we did it in Secret Garden.\n' });
    // A key that was there for one commit, and a picture. The pull request that brought them can't be read, since there is no git host.
    from('taken-out', { 'src/key.js': `export const KEY = 'ghp_${'a1'.repeat(18)}';\n`, 'docs/secret-garden.png': Buffer.from([137, 80, 78, 71, 0, 0, 0, 13]) });
    versions['taken-out'] = repo.commit({ 'src/key.js': '', 'docs/secret-garden.png': null, 'docs/shot.png': Buffer.from([137, 80, 78, 71, 0, 0, 0, 13]) }, 'Merge pull request #7 from somebody/kanban/app-7');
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
    // watch: how long loops are watched, on the copy and after the exchange. watchOpen: only after it, where that is another time.
    const update = async ({ watchOpen, ...opts } = {}, more = {}) => {
      // As DockerBoard.find() does.
      await place.look();
      place.signal = more.signal;
      const all = { ...parseUpdateArgs([], {}), commit: versions[to], watch: 1, hold: 0.5, from: first, ...opts };
      if (watchOpen) Object.defineProperty(all, 'watch', { get: () => (readNote(files)?.phase === 'open' ? watchOpen : opts.watch ?? 1) });
      return updateBoard(all, {
        say: (l) => lines.push(l), repo: mine.dir, files, place, login: { isOn: () => false }, leadWait: 100, loopCommand: { before: async () => 'none', after: async () => '' }, ...more,
      }).finally(() => (place.signal = undefined));
    };
    // A main branch without "origin": what is merged there is what is new.
    const merge = () => git('update-ref', 'refs/heads/main', versions[to]);
    return { place, call, git, update, merge, files, said: () => lines.join('\n'), dir: mine.dir, next: versions[to] };
  }
  // A lead of this board that ends its turns 700 ms after it was asked to, or, if it has a long one, once finish() was called. waits: it knows of
  // updates, and otherwise it just ends. finish() returns when it has made room. at: the repo that it works on, {repo, base}.
  async function leadOf(b, key, waits, { url = b.place.url, long = false, at = { repo: `/code/${key}` } } = {}) {
    const file = path.join(b.files.data, 'leads', `ai-kanban.lead.${key.toLowerCase()}.${new URL(url).port}.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ url, key, ...at, chosen: 'claude' }));
    const program = `
      const fs = require('node:fs'); const file = ${JSON.stringify(file)};
      fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), pid: process.pid, started: Math.round(performance.timeOrigin) }));
      const ends = () => {
        if (fs.existsSync(file + '.busy')) return setTimeout(ends, 20);
        if (!${waits}) process.exit(0);
        fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), waits_for_update: process.pid }));
        console.log('made room');
      };
      process.on('SIGINT', () => setTimeout(ends, 700));
      setInterval(() => {}, 1000); console.log('up');`;
    if (long) fs.writeFileSync(`${file}.busy`, '');
    const child = spawn(process.execPath, ['-e', program], { stdio: ['ignore', 'pipe', 'inherit'] });
    ends.push(async () => child.kill('SIGKILL'));
    await once(child.stdout, 'data');
    const over = waits ? once(child.stdout, 'data') : once(child, 'exit');
    child.finish = () => (fs.rmSync(`${file}.busy`), over);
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
  const untouched = async (b, was) => {
    assert.equal(b.place.now?.child.pid, was, 'the board was never away');
    assert.deepEqual(await b.place.left(), []);
    assert.equal(b.git('rev-parse', 'main'), first);
    assert.equal(readNote(b.files), null);
  };
  const run = () => describe(title, { concurrency: 4 }, () => tests.forEach((args) => single(...args)));
  // Agents that write a comment and a task on the new version as soon as people get to it. Ends when they have, or with stop().
  function worksOnNew(b) {
    let over = false;
    const done = (async () => {
      while (!over) {
        await new Promise((r) => setTimeout(r, 50));
        // Not by a look into the database: that is copied while the board is stopped, and nobody else may have it open then.
        if (b.place.now?.dir !== b.place.dirOf(b.next) || !(await b.place.runs())) continue;
        if ((await b.place.ask('POST', '/api/tasks/APP-1/comments', { body: 'The other half is there now' }, { agent: 'ann' })).status !== 201) continue;
        await b.place.ask('POST', '/api/tasks', { project: 'APP', title: 'Found on the way', description: 'It breaks when it is empty' }, { agent: 'ann' });
        return true;
      }
      return false;
    })();
    return { done, stop: () => ((over = true), done) };
  }

  return { test, run, versions, inUse, ready, checks, leadOf, untouched, worksOnNew, dir: () => repo.dir };
}
