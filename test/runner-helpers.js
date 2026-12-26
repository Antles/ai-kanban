// Shared by the runner tests: a project on a real git repo, work submitted from its own branch, and the
// real runner (scripts/runner.js) doing what's queued.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { commitOnBranch, tempRepo } from './helpers.js';
import { runRunner, runnerClient } from '../scripts/runner.js';

export const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-runner-'));

// Passes while ok.txt says ok; prints it, so the output tail can be checked.
export const CHECK = { name: 'test', command: 'cat ok.txt && grep -qx ok ok.txt', required: true };

// A check that asks a server which it has started itself. When another job's server has the port, it asks that one and doesn't notice. Here a
// file stands for the port: good work puts it there while its check runs, and broken work passes only while it finds it.
export function borrows() {
  const dir = fs.mkdtempSync(path.join(workDir, 'borrows-'));
  const [up, asked, notes] = ['up', 'asked', 'ran'].map((f) => path.join(dir, f));
  const script = path.join(dir, 'check.mjs');
  fs.writeFileSync(notes, '');
  fs.writeFileSync(
    script,
    `import fs from 'node:fs';
import path from 'node:path';
const [up, asked, notes] = ${JSON.stringify([up, asked, notes])};
const kind = path.basename(process.cwd()).split('-')[0];
const until = async (file, ms) => { for (const end = Date.now() + ms; Date.now() < end && !fs.existsSync(file); ) await new Promise((r) => setTimeout(r, 20)); return fs.existsSync(file); };
const over = (how) => (fs.appendFileSync(notes, kind + ' ' + how + '\\n'), process.exit(how === 'failed' ? 1 : 0));
if (fs.existsSync('broken.txt')) {
  const found = await until(up, 2500);
  if (found) fs.writeFileSync(asked, '');
  over(found ? 'borrowed' : 'failed');
}
if (!fs.existsSync('good.txt')) over('passed');
fs.rmSync(asked, { force: true });
fs.writeFileSync(up, '');
await until(asked, 5000);
fs.rmSync(up);
over('passed');`,
  );
  return { check: { name: 'smoke', command: `node ${script}`, required: true }, ran: () => fs.readFileSync(notes, 'utf8').split('\n').filter(Boolean) };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function runnerKit(getServer) {
  async function project(key, settings = {}, server = getServer()) {
    const repo = tempRepo({ named: true });
    repo.commit({ 'ok.txt': 'ok\n', 'a.txt': 'a\n' }, 'start');
    const res = await server.director('POST', '/api/projects', { key, name: key, repo_path: repo.dir, hands_off: true, checks: [CHECK], verification: true, ...settings });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return repo;
  }
  const run = (key, server = getServer(), opts = {}) => {
    const log = [];
    // machineId null: a runner that can't say which machine it is on runs every check, also at a merge, which is what these tests are about.
    // test/proven-merge.test.js gives it one.
    const o = { url: server.base, projects: [key], name: 'runner', workDir, checkTimeoutMinutes: 1, once: true, machineId: null, ...opts };
    return runRunner(o, { log: (line) => log.push(line) }).then(() => log);
  };
  const get = async (key, server = getServer()) => (await server.call('GET', `/api/tasks/${key}`)).body;
  const comments = async (key) => (await get(key)).comments.map((c) => c.body).join('\n---\n');

  // Claims a task and commits files for it on its own branch, without touching the main checkout. A file is its text, null (gone) or {link}.
  async function work(repo, project, files, { agent = 'ann', title = 'Work', priority = 'medium', server = getServer(), ...extra } = {}) {
    const made = (await server.call('POST', '/api/tasks', { project, title, priority, status: 'todo', criteria: [] }, agent)).body;
    const { key } = made;
    await server.call('POST', `/api/tasks/${key}/claim`, {}, agent);
    const commit = commitOn(repo, `kanban/${key.toLowerCase()}`, files);
    const res = await server.call('POST', `/api/tasks/${key}/submit`, { summary: 'did it', commit, checks: [{ name: 'test', passed: true }], ...extra }, agent);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return { key, commit, task: res.body };
  }
  function commitOn(repo, branch, files, from = 'main') {
    if (files['.gitattributes']) return commitInFolder(repo, branch, files, from);
    const there = fs.existsSync(path.join(repo.dir, '.git', 'refs', 'heads', branch));
    return commitOnBranch(repo.dir, branch, files, there ? `refs/heads/${branch}` : from);
  }
  // As an agent does it. Git's filters, such as Git LFS, only see files that are in a folder.
  function commitInFolder(repo, branch, files, from) {
    const dir = `${repo.dir}-work`;
    repo.git('worktree', 'add', '-q', '-b', branch, dir, from);
    for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), text);
    repo.git('-C', dir, 'add', '-A');
    repo.git('-C', dir, 'commit', '-q', '-m', 'work');
    repo.git('worktree', 'remove', '--force', dir);
    return repo.git('rev-parse', branch);
  }
  const review = (key, verdict, agent = 'bob', body = {}) => getServer().call('POST', `/api/tasks/${key}/review`, { verdict, feedback: 'looked at it', ...body }, agent);

  // A runner that keeps going, like the one of npm run lead, so its claims wait for work. Each check runs until it is let go. opts: of the runner.
  async function keepsGoing(key, scaler, { settings = {}, ...opts } = {}) {
    const s = getServer();
    const dir = fs.mkdtempSync(path.join(workDir, 'going-'));
    const events = path.join(dir, 'events.log');
    fs.writeFileSync(events, '');
    const script = path.join(dir, 'check.mjs');
    // Says "start b" for the submission of b, and "start merge b" for its merge.
    fs.writeFileSync(
      script,
      `import fs from 'node:fs';
import path from 'node:path';
const kind = path.basename(process.cwd()).split('-')[0];
const id = (kind === 'verify' ? '' : kind + ' ') + fs.readFileSync('id.txt', 'utf8').trim();
const say = (what) => fs.appendFileSync(${JSON.stringify(events)}, what + ' ' + id + '\\n');
say('start');
while (!fs.existsSync(${JSON.stringify(dir)} + '/go-' + id.replace(' ', '-')) && !fs.existsSync(${JSON.stringify(dir)} + '/go-all')) await new Promise((r) => setTimeout(r, 20));
say('end');`,
    );
    const repo = await project(key, { checks: [{ name: 'test', command: `node ${script}`, required: true }], ...settings });
    const stop = new AbortController();
    const all = { url: s.base, projects: [key], name: 'runner', workDir, checkTimeoutMinutes: 1, waitSeconds: 25, signal: stop.signal, ...(scaler && { scaler }), ...opts };
    const client = runnerClient(all);
    // How many claims the board has open: those wait for a job.
    let open = 0;
    const claim = client.claim;
    client.claim = (...args) => {
      open++;
      return claim(...args).finally(() => open--);
    };
    const log = [];
    let over = null;
    const said = () => fs.readFileSync(events, 'utf8').split('\n').filter(Boolean);
    const until = async (what, holds) => {
      for (let i = 0; i < 800; i++) {
        if (await holds()) return;
        await sleep(25);
      }
      assert.fail(`${what} didn't happen:\n${said().join('\n')}\n${log.join('\n')}`);
    };
    const letGo = (...ids) => ids.forEach((id) => fs.writeFileSync(path.join(dir, `go-${id.replace(' ', '-')}`), ''));
    const start = () => (over = runRunner(all, { client, log: (line) => log.push(line) }));
    return {
      repo,
      log,
      said,
      until,
      start,
      letGo,
      forget: () => fs.writeFileSync(events, ''),
      submit: (id, extra) => work(repo, key, { 'id.txt': `${id}\n` }, extra),
      waits: () => until('a waiting claim', async () => open === 1 && (await sleep(100), open === 1)),
      started: (id) => until(`the start of ${id}`, () => said().includes(`start ${id}`)),
      // The job came: it was started or handed back.
      answered: (task, id) => until(`an answer to ${id}`, () => said().includes(`start ${id}`) || log.some((l) => l.startsWith(`${task}: retry`))),
      // What was handed back is offered again after a few seconds. Not to wait for that here.
      offerNow: () => s.app.kanban.q("UPDATE runner_jobs SET not_before = NULL WHERE status = 'queued'").run(),
      stop: async () => {
        stop.abort();
        await over;
      },
      end: async () => {
        letGo('all');
        stop.abort();
        await over;
      },
    };
  }
  return { project, run, get, comments, work, commitOn, review, keepsGoing };
}
