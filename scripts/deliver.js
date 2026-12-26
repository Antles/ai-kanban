// Brings finished work to the people who use it, by itself (KB-152): the runner's half of src/deliveries.js. It looks now and then where the main
// branch is. When accepted work has got there that users don't have, it starts the project's own command for that (deliver_command) in the project's
// folder, and tells the board how it went.
//
// The command runs in a program of its own (this file, started below), since it can end what started it: update-board.js asks the lead to stop,
// and the runner is part of that. That program lives until the command is over and the board knows.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { rest } from './board-fetch.js';
import { childEnv, git, runnerClient } from './runner.js';

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const TRY_LATER = 75; // EX_TEMPFAIL
const LOOK_MS = 60_000;
const FETCH_MS = 5 * 60_000;
const BEAT_MS = 60_000;
// A board that is being exchanged is away for a moment, and one that needs somebody for longer.
const TELL_MS = 60 * 60_000;
const KEEP_LOGS = 20;
const SAID = 8000;

const commitOf = async (repo, ref) => (await git(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { allowFail: true })).stdout || null;

// Where the main branch is: on "origin" if the repo has one, and else here. {name, commit, trouble?}. trouble: it couldn't be asked, so this is what
// was known. fetch: ask it now.
export async function mainOf(repo, { name = null, fetch = true } = {}) {
  const remote = (await git(repo, ['remote'], { allowFail: true })).stdout.split('\n').includes('origin');
  const named = remote ? (await git(repo, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], { allowFail: true })).stdout.replace(/^origin\//, '') : '';
  let main = null;
  for (const it of name ? [name.replace(/^origin\//, '')] : [named, 'main', 'master']) {
    if (!main && it && ((await commitOf(repo, `refs/heads/${it}`)) || (remote && (await commitOf(repo, `refs/remotes/origin/${it}`))))) main = it;
  }
  if (!main) return { name: null, commit: null };
  if (!remote) return { name: main, commit: await commitOf(repo, `refs/heads/${main}`) };
  const at = `refs/remotes/origin/${main}`;
  const asked = fetch ? await git(repo, ['fetch', '--quiet', '--no-tags', 'origin', `+refs/heads/${main}:${at}`], { allowFail: true, timeout: 10 * 60_000 }) : { ok: true };
  return { name: main, remote, commit: await commitOf(repo, at), ...(!asked.ok && { trouble: asked.stderr }) };
}

// What came to the main branch with this commit and wasn't there with `from`: a set of commits, or null when one of the two isn't here any more, because
// somebody rewrote the branch. rounds: [{head, commit}] from the board. Where such a commit came, the work in its head did too, though it can be one
// commit with none of the history (publishable in runner.js).
export async function cameWith(repo, commit, { from = null, rounds = [] } = {}) {
  const list = async (...args) => {
    const out = await git(repo, ['rev-list', '--ignore-missing', ...args], { allowFail: true });
    return out.ok ? out.stdout.split('\n').filter(Boolean) : null;
  };
  for (const it of [commit, from]) if (it && !(await commitOf(repo, it))) return null;
  const came = new Set(await list(commit, ...(from ? [`^${from}`] : [])));
  const heads = rounds.filter((r) => came.has(r.commit)).map((r) => r.head);
  // A head that isn't here says nothing: the round was made in another clone.
  if (heads.length) for (const sha of (await list(...heads, `^${commit}`)) ?? []) came.add(sha);
  return came;
}

// Looks after the main branches until told to stop (opts.signal). opts: {url, name, repos, projects, dataDir, ...}, as the runner has them.
export async function followMain(opts, client, log, { every = LOOK_MS, start = startCommand } = {}) {
  const asked = new Map(); // project → when origin was last asked
  const said = new Map();
  const once = (project, line) => {
    if (line && said.get(project) !== line) log(`${project}: ${line}`);
    said.set(project, line);
  };
  while (!opts.signal?.aborted) {
    try {
      const { keys } = await client.look();
      const projects = opts.projects?.length ? opts.projects.filter((p) => keys.includes(p)) : keys;
      const { deliveries } = projects.length ? await client.claimDeliveries(projects) : { deliveries: [] };
      for (const d of deliveries) {
        const repo = opts.repos?.[d.project] ?? (await client.project(d.project)).repo_path;
        const fetch = Date.now() - (asked.get(d.project) ?? 0) >= Math.min(FETCH_MS, every * 5);
        if (fetch) asked.set(d.project, Date.now());
        const main = await mainOf(repo, { name: d.main, fetch });
        if (!main.commit) {
          once(d.project, `there is no main branch in ${repo}, so nothing can go to users from there`);
          continue;
        }
        const { from, rounds } = d;
        const since = async (commit) => (await cameWith(repo, commit, { from, rounds })) ?? (await cameWith(repo, commit, { rounds }));
        const all = await since(main.commit);
        const covers = d.works.filter((sha) => all.has(sha));
        const tried = d.failed ? await since(d.failed) : null;
        if (from && !covers.some((sha) => !tried?.has(sha))) continue;
        const { id } = await client.startDelivery({ project: d.project, commit: main.commit, covers });
        if (!id) continue;
        once(d.project, `${main.commit.slice(0, 10)} is on ${main.name}, and goes to users now: ${d.command}`);
        await start({ id, project: d.project, commit: main.commit, command: d.command, repo, url: opts.url, name: opts.name, dataDir: opts.dataDir }, opts);
      }
    } catch (err) {
      if (opts.signal?.aborted) return;
      // A board from before this.
      if (err.status === 404 && /^No route/.test(err.message)) return;
      // That it can't be reached is said by the side that does the jobs. Another machine can have been faster.
      if (err.status !== 409 && !/fetch failed|HTTP 5/.test(err.message)) once('Main branch', err.message);
    }
    await rest(every, opts.signal);
  }
}

// Starts the program below, and doesn't wait for it.
export function startCommand(what, { apiKey, runnerKey }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(import.meta.url)], {
      cwd: what.repo,
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, KANBAN_DELIVER: JSON.stringify({ ...what, apiKey, runnerKey }) },
    });
    child.on('error', reject);
    child.on('spawn', () => (child.unref(), resolve(child.pid)));
  });
}

// Runs the command to its end and tells the board. Returns {state, said}.
export async function runDelivery(what, { client = runnerClient(what), beat = BEAT_MS, tellFor = TELL_MS, pause = 5000 } = {}) {
  const dir = path.join(what.dataDir ?? path.join(HERE, 'data'), 'deliveries');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const logs = fs.readdirSync(dir).filter((f) => f.endsWith('.log')).map((f) => path.join(dir, f)).sort((a, b) => fs.statSync(a).mtimeMs - fs.statSync(b).mtimeMs);
  for (const old of logs.slice(0, Math.max(0, logs.length - KEEP_LOGS + 1))) fs.rmSync(old, { force: true });
  const file = path.join(dir, `${what.project}-${what.id}.log`);
  const out = fs.openSync(file, 'w', 0o600);
  const said = () => stripVTControlCharacters(fs.readFileSync(file, 'utf8')).trimEnd().slice(-SAID);
  const tell = (body) => client.reportDelivery(what.id, body);
  const { project, commit, id, url } = what;
  // Not the keys: a command that needs the board's reads them where people keep them, in .env.
  const child = spawn('/bin/sh', ['-c', what.command], { cwd: what.repo, stdio: ['ignore', out, out], env: { ...childEnv(), KANBAN_PROJECT: project, KANBAN_COMMIT: commit, KANBAN_DELIVERY: String(id), KANBAN_URL: url } });
  const timer = setInterval(() => tell({ said: said() }).catch(() => {}), beat);
  const code = await new Promise((resolve) => {
    child.on('error', (err) => (fs.writeSync(out, `${err.message}\n`), resolve(1)));
    child.on('exit', (ended) => resolve(ended ?? 1));
  });
  clearInterval(timer);
  fs.closeSync(out);
  const result = { state: code === 0 ? 'done' : code === TRY_LATER ? 'later' : 'failed', said: said() || `It ended with ${code} and printed nothing.` };
  for (const until = Date.now() + tellFor; ; await rest(pause)) {
    const err = await tell(result).then(() => null, (e) => e);
    // It said no, and will say no again: it gave up on this one, or knows nothing of it.
    if (!err || [400, 404, 409].includes(err.status) || Date.now() > until) return { ...result, ...(err && { untold: err.message }) };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const what = JSON.parse(process.env.KANBAN_DELIVER);
  delete process.env.KANBAN_DELIVER;
  for (const signal of ['SIGINT', 'SIGHUP']) process.on(signal, () => {});
  runDelivery(what).then((r) => process.exit(r.untold ? 1 : 0), () => process.exit(1));
}
