// Shared by the runner tests: a project on a real git repo, work submitted from its own branch, and the
// real runner (scripts/runner.js) doing what's queued.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tempRepo } from './helpers.js';
import { runRunner, runnerClient } from '../scripts/runner.js';

export const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-runner-'));

// Passes while ok.txt says ok; prints it, so the output tail can be checked.
export const CHECK = { name: 'test', command: 'cat ok.txt && grep -qx ok ok.txt', required: true };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function runnerKit(getServer) {
  async function project(key, settings = {}, server = getServer()) {
    const repo = tempRepo();
    repo.git('config', 'user.name', 't');
    repo.git('config', 'user.email', 't@t');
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
  async function work(repo, project, files, { agent = 'ann', title = 'Work', server = getServer(), ...extra } = {}) {
    const made = (await server.call('POST', '/api/tasks', { project, title, status: 'todo', criteria: [] }, agent)).body;
    const { key } = made;
    await server.call('POST', `/api/tasks/${key}/claim`, {}, agent);
    const commit = commitOn(repo, `kanban/${key.toLowerCase()}`, files);
    const res = await server.call('POST', `/api/tasks/${key}/submit`, { summary: 'did it', commit, checks: [{ name: 'test', passed: true }], ...extra }, agent);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return { key, commit, task: res.body };
  }
  function commitOn(repo, branch, files, from = 'main') {
    const dir = path.join(repo.dir, '..', `${path.basename(repo.dir)}-${branch.replaceAll('/', '-')}`);
    const exists = repo.git('branch', '--list', branch);
    repo.git('worktree', 'add', '-q', ...(exists ? [dir, branch] : ['-b', branch, dir, from]));
    for (const file of Object.keys(files).filter((f) => files[f] === null)) repo.git('-C', dir, 'rm', '-q', '--', file); // with its folder, if that is empty then
    for (const [file, content] of Object.entries(files).filter(([, c]) => c !== null)) {
      const place = path.join(dir, file);
      fs.mkdirSync(path.dirname(place), { recursive: true });
      fs.rmSync(place, { recursive: true, force: true }); // a link, or the empty folder of a submodule
      if (typeof content.link === 'string') fs.symlinkSync(content.link, place);
      else fs.writeFileSync(place, content);
    }
    repo.git('-C', dir, 'add', '-A');
    repo.git('-C', dir, 'commit', '-q', '-m', 'work');
    const sha = repo.git('-C', dir, 'rev-parse', 'HEAD');
    repo.git('worktree', 'remove', '--force', dir);
    return sha;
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
      submit: (id) => work(repo, key, { 'id.txt': `${id}\n` }),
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
