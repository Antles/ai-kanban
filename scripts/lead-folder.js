// The folder that a turn of the project lead works in: a copy of what it may read, made for this one turn and thrown away after it
// (docs/design/lead.md, section 9). Nothing in it leads back to the project: it has no remote and shares no branches with it.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apartEnv } from './agents.js';
import { pagesOf } from './pages.js';
import { git, isIn } from './runner.js';

const PREFIX = 'ai-kanban-lead-';
const DEPTH = 200;
const SETUP_MS = 10 * 60_000;
const LEFT_MS = 24 * 60 * 60_000;

// A bridge that was killed left its folders behind.
export function sweep(tmp = os.tmpdir(), now = Date.now()) {
  for (const name of fs.readdirSync(tmp).filter((n) => n.startsWith(PREFIX))) {
    const dir = path.join(tmp, name);
    try {
      if (now - fs.statSync(dir).mtimeMs > LEFT_MS) fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}

// Writes files into the folder. A link of the project's in the way is removed first: it could lead out of the folder.
export function put(dir, files) {
  for (const { path: name, text } of files) {
    const file = path.resolve(dir, name);
    if (!file.startsWith(`${dir}${path.sep}`)) throw new Error(`${name} isn't in the folder of the turn`);
    let at = dir;
    for (const part of path.relative(dir, file).split(path.sep)) {
      at = path.join(at, part);
      if (fs.lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(at);
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
}

// The code at base, with its latest history, and without a way back. Returns the commit. bare: without any history either, for an agent that
// must not know which version it has.
async function copyCode(repo, base, dir, { bare = false } = {}) {
  const commit = (await git(repo, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`], { allowFail: true })).stdout;
  // A project that was only just started has no commit yet.
  if (!commit && base === 'HEAD' && (await git(repo, ['rev-parse', '--git-dir'], { allowFail: true })).ok) return;
  if (!commit) throw new Error(`${base} isn't in ${repo}${/^[0-9a-f]{40}/.test(base) ? '. Another machine merged it: fetch it there (git fetch)' : ''}`);
  const ref = (await git(repo, ['rev-parse', '--symbolic-full-name', base], { allowFail: true })).stdout || commit;
  await git(dir, ['init', '--quiet']);
  await git(dir, ['fetch', '--quiet', '--no-tags', '--depth', String(DEPTH), repo, ref]);
  // Large files that git keeps elsewhere stay there: fetching them could take a login.
  await git(dir, ['checkout', '--quiet', '--detach', 'FETCH_HEAD'], { env: { GIT_LFS_SKIP_SMUDGE: '1' } });
  fs.rmSync(path.join(dir, '.git', 'FETCH_HEAD'), { force: true });
  if (bare) fs.rmSync(path.join(dir, '.git'), { recursive: true, force: true });
  return commit;
}

const setUp = (dir, command) =>
  new Promise((resolve) => {
    execFile('/bin/sh', ['-c', command], { cwd: dir, env: apartEnv(), timeout: SETUP_MS, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => resolve(err ? `${stdout}\n${stderr}`.trim().slice(-600) || err.message : null));
  });

// Makes the folder for a turn, runs fn(dir, {setup, commits}) in it, and removes it. files() asks the board for what else belongs in it.
// commits: which one is in which folder, for the board. The agent isn't told. It throws when a version isn't what the board takes it for: with
// not_before when the one from before the bet has some of the bet in it. Then the board has to name another one.
export async function withFolder(turn, { repo, base, spec, files, open }, fn) {
  const { folder = [], versions = [], setup, limits } = turn.lead_turn;
  const commits = {};
  // Outside the home folder, which is closed to the agent, and by its real name, since sandboxes compare names.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), PREFIX)));
  try {
    if (folder.includes('code')) commits.code = await copyCode(repo, base, dir);
    for (const { folder: name, commit, blind, has = [], without = [] } of folder.includes('versions') ? versions : []) {
      fs.mkdirSync(path.join(dir, name));
      commits[name] = await copyCode(repo, commit ?? base, path.join(dir, name), { bare: blind });
      for (const part of without) {
        if (!(await isIn(repo, part, commits[name]))) continue;
        throw Object.assign(new Error(`${commits[name].slice(0, 10)} was to be the version before, and ${part.slice(0, 10)}, which was built for this, is in it`), { not_before: true });
      }
      for (const part of has) {
        if (await isIn(repo, part, commits[name])) continue;
        throw new Error(`${commit ?? base} in ${repo} is at ${commits[name].slice(0, 10)}, and ${part.slice(0, 10)}, which was built for this, isn't in it. If another machine merged it, fetch it there (git fetch). If nobody did, merge it first`);
      }
    }
    // Whatever led to this: comparing a version with itself would say that nothing helped.
    if (versions.length === 2 && commits[versions[0].folder] === commits[versions[1].folder]) throw new Error(`The version before and the version after are the same commit, ${commits[versions[0].folder].slice(0, 10)}, so there is nothing to compare`);
    if (folder.includes('history')) put(dir, (await files()).files);
    if (folder.includes('pages')) put(dir, await pagesOf(turn.findings, { ...(open && { open }) }));
    put(dir, Object.entries(spec.limits.files ?? {}).map(([name, text]) => ({ path: name, text })));
    const places = folder.includes('versions') ? versions.map((v) => path.join(dir, v.folder)) : [dir];
    // One after the other: two installs at once can get in each other's way.
    let failed = null;
    for (const at of setup && limits === 'run' ? places : []) failed ??= await setUp(at, setup);
    return await fn(dir, { ...(failed && { setup: failed }), commits });
  } finally {
    // Programs that the agent started may still be ending.
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
