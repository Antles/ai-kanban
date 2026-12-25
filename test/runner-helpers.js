// Shared by the runner tests: a project on a real git repo, work submitted from its own branch, and the
// real runner (scripts/runner.js) doing what's queued.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { commitOnBranch, tempRepo } from './helpers.js';
import { runRunner } from '../scripts/runner.js';

export const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-runner-'));

// Passes while ok.txt says ok; prints it, so the output tail can be checked.
export const CHECK = { name: 'test', command: 'cat ok.txt && grep -qx ok ok.txt', required: true };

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
  return { project, run, get, comments, work, commitOn, review };
}
