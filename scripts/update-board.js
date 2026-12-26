#!/usr/bin/env node
// Brings what is on the main branch to the board that you use, if that runs in Docker from this folder:
//
//   npm run update-board
//
// It looks through what is new, tests it, tries the upgrade on a copy of your data, and only then exchanges the version. The first thing that is
// wrong ends it, and until the exchange nothing on your board has changed. During the exchange the board is stopped, and the new version is checked
// on a copy of what it has then, where nobody can reach it. If something is wrong after that, the board goes back to the version and the data from
// before, and this says what agents had done meanwhile.
//
// It can be cut off at any moment, by a power cut for example. Up to the end of the exchange nothing has changed but that the board is stopped, and
// after that "docker compose up -d" starts a version that can use the data that is there. The next run of this looks what became of it (settle).
// It never touches a board that runs and answers, and what it takes away from one that doesn't is set aside under a name that it says.
//
// The lead starts it by itself after a reviewed merge if the Director put it into the project's settings (deliver_command), and nowhere else.
//
// It ends with 0 when it is done, 1 when something is wrong with the new version, and 75 when something else was in the way, such as Docker that
// isn't running.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withoutKeys } from '../src/keys.js';
import { Login } from './at-login.js';
import { DockerBoard, Later, run } from './board-docker.js';
import { TRY_LATER, cameWith, mainOf } from './deliver.js';
import { readJson, readText, writeJson, writeWhole } from './files.js';
import { HOSTS } from './git-hosts.js';
import { Stop, leadsOf, newRounds } from './lead.js';
import { lookThrough, newBetween, wordsToKeep } from './look-through.js';
import { execChild } from './loop-bridge.js';
import { endGroup, isStill, newProcess, onStop, outliveReader, thisProcess } from './processes.js';
import { git, parseRunnerArgs, readEnvFile, runCommand, withCheckout } from './runner.js';
import { takeLock } from './update-lock.js';
import { endNote, inExchange, readNote, underWay, writeNote } from './update-note.js';

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const filesOf = (repo) => ({ env: path.join(repo, '.env'), data: path.join(repo, 'data') });
// How long the running loops are watched, on the copy and after the exchange.
const WATCH_SECONDS = 80;
// How long a request for a turn is held in the try.
const HOLD_SECONDS = 8;
// What agents do on a version until this long after it went wrong belongs to that: it takes a moment until the board is stopped.
const GOING_BACK_MS = 3 * 60_000;
const MB = 1024 ** 2;
// On the disk of this folder, before the board is stopped: for what is written down meanwhile, the files of the new version, and a way back. The copies of the
// database look for their own room (src/backups.js).
const ROOM_NEEDED = 100 * MB;
const roomIn = (dir) => {
  try {
    const { bavail, bsize } = fs.statfsSync(dir);
    return bavail * bsize;
  } catch {
    return Infinity; // Nobody can tell.
  }
};
// Whether it could be done.
const ifItCan = (write) => {
  try {
    write();
    return true;
  } catch {
    return false;
  }
};
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const isIn = async (repo, a, b) => (await git(repo, ['merge-base', '--is-ancestor', a, b], { allowFail: true })).ok;
const short = (sha) => String(sha).slice(0, 10);
const plural = (n, one, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
const time = (at) => new Date(at).toTimeString().slice(0, 5);
const cut = (text, n) => (text.length > n ? `${text.slice(0, n).trimEnd()}…` : text);
const and = (all) => (all.length > 1 ? `${all.slice(0, -1).join(', ')} and ${all.at(-1)}` : (all[0] ?? ''));

// ------------------------------------------------------------------ comparing

// What differs between two looks at a board that nobody could reach in between, in words. Empty when all is as it was.
export function differences(before, after) {
  const out = [];
  for (const [key, was] of Object.entries(before.projects)) {
    const is = after.projects[key];
    if (!is) {
      out.push(`Project ${key} is gone`);
      continue;
    }
    const kinds = [...new Set([...Object.keys(was), ...Object.keys(is)])].filter((k) => (was[k] ?? 0) !== (is[k] ?? 0));
    if (kinds.length) out.push(`${key} has ${and(kinds.map((k) => `${is[k] ?? 0} instead of ${was[k] ?? 0} ${['comments', 'attachments'].includes(k) ? k : `tasks in ${k}`}`))}`);
  }
  for (const key of Object.keys(after.projects)) if (!before.projects[key]) out.push(`Project ${key} is new`);
  for (const was of before.loops) {
    const is = after.loops.find((l) => l.project === was.project);
    const other = is ? Object.keys(was).filter((k) => JSON.stringify(was[k]) !== JSON.stringify(is[k])) : null;
    if (!is) out.push(`The loop of ${was.project} is gone`);
    else if (other.length) out.push(`The loop of ${was.project} has another ${and(other.map((k) => `${k.replace('_', ' ')} (${JSON.stringify(is[k])} instead of ${JSON.stringify(was[k])})`))}`);
  }
  const one = ({ task, status, assignee, reviewer, hold_ms: hold }) => JSON.stringify([task, status, assignee, reviewer, hold]);
  const is = new Set(after.claims.map(one));
  for (const c of before.claims) if (!is.has(one(c))) out.push(`${c.task} is no longer with ${c.reviewer ?? c.assignee} as before`);
  return out;
}

// The projects that somebody deleted between two looks: [{key, by, at}].
const deletedBetween = (before, after) => (after.deleted ?? []).filter((d) => !(before?.deleted ?? []).some((x) => x.key === d.key && x.at === d.at));

// The same for a board that agents worked on meanwhile: what neither they nor a person did. after.done: what was done since.
export function unexplained(before, after) {
  const out = [];
  const by = (who, acts) => acts.some((a) => (who === 'system') === (a.actor === 'system'));
  const deleted = new Set(deletedBetween(before, after).map((d) => d.key));
  for (const key of Object.keys(before.projects)) if (!after.projects[key] && !deleted.has(key)) out.push(`Project ${key} is gone`);
  for (const was of before.loops.filter((l) => l.status === 'running' && !deleted.has(l.project))) {
    const is = after.loops.find((l) => l.project === was.project);
    if (is?.status === 'running') continue;
    const acts = after.done.filter((a) => a.project === was.project && a.action.startsWith('loop_'));
    // A limit that a person set was reached (max_minutes, say). That can happen in any minute.
    if (by('others', acts) || /\(max_\w+\)/.test(is?.stop_reason ?? '')) continue;
    out.push(`The loop of ${was.project} is ${is?.status ?? 'gone'}, and nobody did that${is?.stop_reason ? `: ${is.stop_reason}` : ''}`);
  }
  for (const c of before.claims.filter((x) => !deleted.has(x.task.replace(/-\d+$/, '')))) {
    if (after.claims.some((x) => x.task === c.task && x.assignee === c.assignee && x.reviewer === c.reviewer)) continue;
    const acts = after.done.filter((a) => a.task === c.task);
    if (by('others', acts)) continue;
    // It ran out, and was due to.
    const over = acts.find((a) => /claim_expired$/.test(a.action));
    if (over && Date.parse(over.at) >= c.quiet_since + Math.max((over.detail.ttl_minutes ?? 0) * 60_000, c.hold_ms ?? 0)) continue;
    out.push(`${c.task} is no longer with ${c.reviewer ?? c.assignee}, and nobody gave it back`);
  }
  return out;
}

const WORDS = { created: 'made', submitted: 'handed in', reviewed: 'reviewed', commented: 'wrote a comment on', claimed: 'took', released: 'gave back', review_claimed: 'began to review' };
// What agents and people did on a board since a moment, as far as its record shows that: {count, brief: one line for each, long: all that they wrote,
// as Markdown}. The board's own doings aren't in it. deleted: projects that are gone since, whose record went with them.
export function doneSince({ done, comments, tasks }, deleted = []) {
  const theirs = [...done.filter((a) => a.actor !== 'system').map((a) => ({ ...a, did: WORDS[a.action] ?? a.action.replaceAll('_', ' ') })), ...deleted.map((d) => ({ at: d.at, actor: d.by, did: 'deleted the project', project: d.key }))].sort((a, b) => a.at.localeCompare(b.at));
  const lines = theirs.map((a) => `${time(a.at)}  ${a.actor} ${a.did} ${a.task ?? a.project}`);
  const long = [
    ...lines.map((l) => `- ${l}`),
    ...tasks.filter((t) => t.made !== undefined || t.handoff).map((t) => `\n## ${t.task}: ${t.title}\n${t.made !== undefined ? `\nNew. ${t.made}\n` : ''}${t.handoff ? `\nHanded in${t.commit ? ` as commit ${t.commit}` : ''}:\n\n${t.handoff}\n` : ''}`),
    ...comments.map((c) => `\n## ${c.author} on ${c.task}, ${time(c.at)}\n\n${c.body}\n`),
  ];
  return { count: theirs.length, brief: lines, long: long.join('\n') };
}

// ------------------------------------------------------------------ the parts

// {main, from, to, sure}. from: what runs now, as far as anybody knows. to: what is to run, which is on the main branch.
async function versions(repo, place, { commit: wanted, from: given }) {
  const at = async (ref) => ((await git(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { allowFail: true })).stdout || null);
  const { name: main, commit: newest, remote, trouble } = await mainOf(repo);
  if (!main) throw new Stop(`${repo} has no main branch.`);
  if (trouble !== undefined) throw new Later(`Nobody could ask origin what is on ${main}: ${trouble}`);
  const local = await at(`refs/heads/${main}`);
  if (!local) throw new Later(`${repo} has no branch ${main} of its own yet. The board and the lead run from there, so make it with "git switch ${main}".`);
  const to = wanted ? await at(wanted) : newest;
  if (!to || !(await isIn(repo, to, newest))) throw new Stop(`${wanted} isn't on ${remote ? 'origin/' : ''}${main}. Only what is there goes to the board.`);
  // Boards that were built by hand don't say from what. It was what the main branch had here when the image was made.
  const guess = async () => {
    if (local !== to && (await isIn(repo, local, to))) return local;
    return (await git(repo, ['rev-list', '-1', '--first-parent', `--before=${place.created}`, to], { allowFail: true })).stdout || null;
  };
  const from = given ? await at(given) : ((place.commit && (await at(place.commit))) ?? (await guess()));
  if (!from) throw new Stop('Nobody can tell which version runs now. Say so with --from <commit>.');
  if (!(await isIn(repo, from, to))) throw new Stop(`The board runs ${short(from)}, which isn't in ${short(to)}. It would lose something, so this doesn't do it.`);
  return { main, from, to, sure: Boolean(given || place.commit) };
}

// Moves the main branch here up to a commit, or back. It is checked out in the folder that the board and the lead run from.
class Folder {
  constructor(repo, main) {
    Object.assign(this, { repo, main });
  }

  // Why it can't be moved up now, or ''. What isn't committed is somebody's work.
  async inTheWay(to) {
    const on = (await git(this.repo, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { allowFail: true })).stdout;
    if (on !== this.main) return `${this.repo} has ${on ? `the branch ${on}` : 'no branch'} checked out. The board and the lead run from there, so switch it to ${this.main}.`;
    if (!(await isIn(this.repo, 'HEAD', to))) {
      if (await isIn(this.repo, to, 'HEAD')) return '';
      return `${this.main} in ${this.repo} has commits that aren't on the main branch of origin. Push them, or move them to a branch of their own.`;
    }
    const names = async (...args) => (await git(this.repo, args)).stdout.split('\0').filter(Boolean);
    const theirs = new Set([...(await names('diff', '-z', '--name-only', '--no-renames', 'HEAD')), ...(await names('ls-files', '-z', '--others', '--exclude-standard'))]);
    const both = (await names('diff', '-z', '--name-only', '--no-renames', 'HEAD', to)).filter((f) => theirs.has(f));
    return both.length ? `${and(both.slice(0, 5))} in ${this.repo} ${both.length === 1 ? 'has' : 'have'} changes that aren't committed, and the new version changes ${both.length === 1 ? 'it' : 'them'} too. Commit them first.` : '';
  }

  // Where it is, or null if it doesn't have to move.
  async before(to) {
    const was = (await git(this.repo, ['rev-parse', 'HEAD'])).stdout;
    return (await isIn(this.repo, to, was)) ? null : was;
  }

  async up(to) {
    if (await this.before(to)) await git(this.repo, ['merge', '--ff-only', '--quiet', to]);
  }

  // Only if nobody has committed since. What isn't committed stays. Returns '', or why it isn't there now.
  async back(from, was) {
    const at = (await git(this.repo, ['rev-parse', 'HEAD'])).stdout;
    if (at === was) return '';
    if (at !== from) return 'since somebody has worked there';
    const { ok, stderr } = await git(this.repo, ['reset', '--keep', '--quiet', was], { allowFail: true });
    return ok ? '' : `since git couldn't move it back (${stderr.trim().split('\n')[0]}). Once it can: git reset --keep ${was}`;
  }
}

// The text of the pull requests that brought these commits: [{where, text}], and why not if that can't be seen.
async function pullTexts(repo, subjects, whole, hosts) {
  const named = subjects.flatMap((s) => {
    const merge = /^Merge pull request #(\d+) from [^/\s]+\/(\S+)/.exec(s);
    return merge ? [{ number: Number(merge[1]), branch: merge[2] }] : [];
  });
  if (!named.length) return { texts: [], ...(/^See merge request /m.test(whole) && { problem: 'this can only read those on GitHub. Look at the merge requests yourself' }) };
  try {
    const url = (await git(repo, ['remote', 'get-url', 'origin'])).stdout;
    const host = await HOSTS.github.connect(url, { ...hosts?.github, dir: repo });
    const texts = [];
    const missing = [];
    for (const { number, branch } of named) {
      const pull = (await host.find(branch)).find((p) => p.number === number);
      if (pull) texts.push({ where: `the text of pull request ${number}`, text: String(pull.body ?? '') });
      else missing.push(number);
    }
    return { texts, ...(missing.length && { problem: `${and(missing)} couldn't be found` }) };
  } catch (err) {
    return { texts: [], problem: err.message };
  }
}

// ------------------------------------------------------------------ all of it

// place: the board (board-docker.js). moment: called at each step of the exchange, and while leads finish their turns, with its name. That and lock can
// be others for this program's own tests, which end it there, as a power cut would.
export async function updateBoard(opts, { say = console.log, repo = HERE, files = filesOf(repo), place = null, terminal = false, signal, login = new Login({ exec: execChild }), hosts = null, startLead = goOnWith, loopCommand = null, freeRoom = roomIn, leadWait = 5000, retryMs = 5000, lock = takeLock, moment = async () => {} } = {}) {
  const from = Date.now();
  const env = readEnvFile(files.env);
  const saved = parseRunnerArgs([], process.env, env);
  let step = 0;
  let hide = (text) => text;
  const tell = (text) => say(hide(text));
  const begin = (title) => tell(`${++step}/8  ${title}`);
  const note = (text) => tell(`     ${text.replaceAll('\n', '\n     ')}`);
  let changed = false; // whether the board isn't as it was
  const badFile = path.join(files.data, 'update-bad.json');
  // Before anything else, so that two that start at the same moment can't both go on.
  const unlock = lock(files);
  if (!unlock) throw new Later(`Another update is under way${readNote(files)?.pid ? ` (process ${readNote(files).pid})` : ''}. This one has changed nothing.`);
  try {
    return await steps();
  } catch (err) {
    const known = err instanceof Stop || err instanceof Later;
    const where = step ? `Stopped at step ${step} of 8. ` : '';
    const after = changed || err.told ? '' : ' Nothing on your board has changed.';
    throw Object.assign(known ? err : Object.assign(new Stop(''), { cause: err }), { message: hide(`${where}${err.message}${/[.!?:)\n]$/.test(err.message) ? '' : '.'}${after}`) });
  } finally {
    unlock();
  }

  async function steps() {
    const other = await underWay(files);
    if (other) throw new Later(`Another update is under way (process ${other.pid}). This one has changed nothing.`);
    const earlier = readNote(files);
    await lastCall(earlier);
    place ??= await DockerBoard.find(repo, { signal, compose: inExchange(earlier) ? earlier.compose : null });
    if (!place) throw new Stop(`No board runs in Docker from ${repo}. "docker compose up -d" starts one there. A board that was started with npm start is updated by starting it again.`);
    await place.clearUp();
    await finishEarlier(earlier);
    if (!(await place.runs())) throw new Later('The board is stopped. Start it with "docker compose up -d" first.');

    // Whose board this is, and whether this may touch it.
    const get = async (at) => {
      const { status, body } = await place.ask('GET', at, undefined, { role: 'director' });
      if (status !== 200) throw new Later(`The board doesn't answer: ${body?.error ?? status}`);
      return body;
    };
    if ((await get('/api/auth')).mode === 'team') throw new Stop("This is a team board. Others work on it, so nobody updates it from one person's machine: see docs/setup/team-server.md.");
    const projects = await get('/api/projects');
    const real = (dir) => (fs.existsSync(dir) ? fs.realpathSync(dir) : dir);
    const known = projects.filter((p) => (opts.project ? p.key === opts.project : p.repo_path && real(p.repo_path) === real(repo)));
    const project = known.find((p) => p.deliver_command) ?? known[0] ?? null;
    if (opts.project && !project) throw new Stop(`There is no project ${opts.project} on this board.`);
    if (!terminal && !project?.deliver_command) {
      throw new Stop(`Nobody has allowed this without a person in front of it. The Director can, in the settings of ${project?.key ?? 'the project'}, under "After a merge into the main branch, run" (deliver_command). Or run it in a terminal.`);
    }
    const others = projects.filter((p) => p !== project).map((p) => ({ key: p.key, name: p.name, folder: p.repo_path ? path.basename(p.repo_path) : null }));
    // What the lead starts is told on the board, where names of other projects have no place.
    if (opts.quiet) hide = withoutNames(others);

    const { main, from: was, to, sure } = await versions(repo, place, opts);
    // What took the board away for nothing once.
    const bad = opts.again ? null : (readJson(badFile) ?? []).find((b) => b.commit === to);
    const wrong = bad && `on ${bad.at.slice(0, 16).replace('T', ' at ')} UTC: ${bad.why}`;
    if (place.commit === to && bad) throw new Stop(`The board runs ${short(to)}, which went wrong when it was put there, ${wrong}\nIt stays, since somebody can have worked on it since then. To go back by hand: the image ${bad.kept} together with the backup ${bad.backup}. If it is fine, say so with --again.`);
    if (place.commit === to) {
      forgetBad(to);
      tell(`The board runs ${short(to)} already, which is all there is on ${main}.`);
      await delivered(project, to);
      return { done: true, already: true };
    }
    if (bad) throw new Stop(`${short(to)} went wrong when it was put on this board, ${wrong}\nSo it isn't tried again by itself. Bring something better to ${main}, or, if the trouble was somewhere else, run this with --again.`);
    const folder = new Folder(repo, main);
    const blocked = await folder.inTheWay(to);
    if (blocked) throw new Later(blocked);
    await place.check(async (file) => (await git(repo, ['show', `${to}:${file}`], { allowFail: true })).stdout || null);
    const now = { pid: process.pid, ...thisProcess(), phase: 'trying', asked: [], from: was, to, main, old_image: place.image, compose: { project: place.project, files: place.files } };
    writeNote(files, now);
    try {
      tell(`From ${short(was)}${sure ? '' : ' (as far as anybody can tell)'} to ${short(to)}, for the board at ${place.url}`);
      await look({ was, to, main, others });
      await tests({ to, project });
      begin('Build the new version');
      const { name, id: image } = await place.build(to);
      note(`built from ${short(to)}`);
      const other = await startedAnew();
      if (other) throw new Later(other);
      await tryOnCopy(image);
      begin('Keep the version that runs now');
      const kept = await place.keepImage(to);
      now.kept = kept.name;
      now.names = [{ name, id: image }, kept];
      note(`its image is ${now.kept}. Its data is copied in the next step, when nobody can change it any more`);
      return await exchange({ now, folder, image, project });
    } finally {
      // The leads go on once this is gone.
      if (!now.unfinished) endNote(files);
    }
  }

  // What a killed update had asked of Docker goes on without it. A board that is just being stopped or started can't be judged.
  async function lastCall(earlier) {
    if (!inExchange(earlier) || !(await isStill(earlier.call ?? {}))) return;
    tell('Docker still does what the last update had asked of it. This waits for that.');
    for (const until = Date.now() + 3 * 60_000; Date.now() < until && (await isStill(earlier.call)); ) await pause(200);
    if (await isStill(earlier.call)) await endGroup(earlier.call.pid);
  }

  async function finishEarlier(earlier) {
    if (!earlier) return;
    if (inExchange(earlier)) await place.toTheEnd(() => settle(earlier));
    endNote(files);
    // If somebody has stopped this meanwhile, it ends here.
    await place.look();
  }

  // An update that was cut off in the exchange, or on the way back. How far it had come says little about the board, since somebody can have started
  // that by hand and worked on it for a day. So the board itself is looked at:
  //   it runs and answers              it stays as it is, whichever version that is
  //   its data is its own, or          a version is started that can use what is there
  //   somebody worked on the new one
  //   nobody did, or that one had      it goes back to the version and the data from before
  //   gone wrong and was on its way back
  async function settle(earlier) {
    const save = saver(earlier).ifItCan;
    // It is this process's now: leads stay away, and no other update begins.
    save({ ...thisProcess(), asked: [], call: null });
    const folder = new Folder(repo, earlier.main);
    // It can have been cut off between the data and the note about it.
    const lost = earlier.lost?.at(-1);
    if (earlier.phase === 'open' && lost && (await place.isBack(earlier.old_image, lost.aside))) {
      lost.back = true;
      save({ phase: 'restored' });
    }
    if ((await place.runs()) && (await place.ready().then(() => true, () => false))) return stays(earlier, folder);
    tell("The last update was cut off, and the board doesn't answer. So that comes first.");
    changed = true;
    await place.stop();
    if (earlier.phase !== 'open' || (await workedOn(earlier))) {
      const trouble = await startAsItIs(earlier, folder);
      if (!trouble) {
        await stays(earlier, folder);
        changed = false;
        return;
      }
      // If Docker can't start any version, then going back to another one doesn't help, and would only take the work off the board.
      if (!trouble.failed || !earlier.backup) {
        save({ unfinished: true });
        throw new Later(`The board couldn't be started: ${trouble.message}\nIts data is as it was left. ${byHand(earlier, { restore: false })}`);
      }
      // None of them can use what is there.
      save({ phase: 'open' });
    }
    const { failed, said } = await goBack(earlier, folder);
    if (failed) throw new Later(said);
    tell(said);
    changed = false;
  }

  // Whether somebody did something on the new version since it was opened, or, if it went wrong, long after that. If that can't be read, then maybe.
  async function workedOn({ image, since, before, wrong_at: wrong }) {
    const later = (all) => all.filter((a) => !wrong || Date.parse(a.at) > Date.parse(wrong) + GOING_BACK_MS);
    return place.factsOf(image, { since }).then((is) => doneSince({ ...is, done: later(is.done) }, later(deletedBetween(before, is))).count > 0, () => !wrong);
  }

  // Starts the board with the data that is there: the version that it had last, or another one that can use it. An older one refuses a newer database
  // and leaves it as it is, so trying costs nothing. Returns null, or the error.
  async function startAsItIs(earlier, folder) {
    let trouble = null;
    const { image: next, old_image: old, phase } = earlier;
    const first = { exchange: [place.image, old, next], open: [place.image, next, old], restored: [old, place.image, next] }[phase];
    for (const image of new Set(first.filter(Boolean))) {
      // Before the start: docker-compose.yml is in there.
      if (image === old && earlier.main_before) await folder.back(earlier.to, earlier.main_before);
      try {
        await place.open(image);
        return null;
      } catch (err) {
        if (!trouble || trouble.failed) trouble = err;
      }
      await place.stop();
    }
    return trouble;
  }

  async function stays(earlier, folder) {
    await place.look();
    const old = place.image === earlier.old_image;
    const which = old ? `the version from before, ${short(earlier.from)}` : place.image === earlier.image ? short(earlier.to) : 'a version that somebody has started since';
    tell(`The last update was cut off. The board runs ${which}, and answers. So it stays as it is, with all that is on it.${earlier.backup ? ` What it had before that update is in the backup ${earlier.backup}.` : ''}`);
    const stay = old && earlier.main_before && (await folder.back(earlier.to, earlier.main_before));
    if (stay) tell(folderStays(earlier, folder, stay));
    // It was on its way back, and nobody has heard yet what that took off the board.
    for (const it of earlier.lost ?? []) if (it.back) tell(lostText(it));
  }

  async function look({ was, to, main, others }) {
    begin('Look for keys, and for names of your other projects');
    const mail = readJson(path.join(files.data, 'mail.json'));
    const secrets = [...Object.entries(env).filter(([name]) => /KEY$|TOKEN$|SECRET$|PASS(WORD)?$/.test(name)).map(([, value]) => value), mail?.pass, mail?.password].filter((s) => typeof s === 'string');
    const words = wordsToKeep({ projects: others, secrets, allow: opts.allow });
    const fresh = await newBetween(repo, was, to);
    const { commits } = fresh;
    const pulls = await pullTexts(repo, commits.map((c) => c.message.split('\n')[0]), commits.map((c) => c.message).join('\n'), hosts ?? saved.hosts);
    const names = new Set((await git(repo, ['ls-tree', '-r', '-z', '--name-only', to])).stdout.split('\0'));
    // Somebody who has worked on this before is no news either.
    const people = new Set((await git(repo, ['log', '--format=%an <%ae>%n%cn <%ce>', was])).stdout.split('\n'));
    // A name that the version before has too is no news.
    const known = async (word) => (await git(repo, ['grep', '-q', '-i', '-F', '-e', word, was], { allowFail: true })).ok;
    const here = ({ file }) => ({ where: `the name of the file ${file}`, text: file });
    const found = await lookThrough([...fresh.lines.map((l) => ({ ...l, where: `${l.file}:${l.line}` })), ...fresh.names.filter((n) => names.has(n.file)).map(here)], words, known);
    // What can't be taken out by a new commit any more.
    const said = await lookThrough(
      [
        ...commits.map((c) => ({ where: `the message of commit ${c.sha}`, text: c.message })),
        ...commits.flatMap((c) => c.people.filter((p) => !people.has(p)).map((p) => ({ where: `who made commit ${c.sha}`, text: p }))),
        ...pulls.texts,
        ...fresh.way.map((l) => ({ ...l, where: `${l.file}:${l.line} as commit ${l.commit} had it` })),
        ...fresh.names.filter((n) => !names.has(n.file)).map((n) => ({ where: `the name of a file in commit ${n.commit}`, text: n.file })),
      ],
      words,
      known,
    );
    // It ends the first run, so that somebody hears of it, and no later one.
    const toldFile = path.join(files.data, 'update-told.json');
    const told = readJson(toldFile) ?? [];
    const mark = (f) => createHash('sha256').update(`${f.where}\0${f.word}`).digest('hex');
    const news = said.filter((f) => !told.includes(mark(f)));
    if (news.length) writeJson(toldFile, [...told, ...news.map(mark)].slice(-500), { mode: 0o600 });
    // The word itself is never said, and it can be in the name of a file.
    const clean = (where) => [...found, ...said].reduce((text, { word }) => text.replaceAll(word, '…'), where);
    const list = (all) => all.slice(0, 20).map((f) => `  ${clean(f.where)}: ${f.what}`).join('\n');
    if (found.length || news.length) {
      const how = [
        found.length && 'Take it out of the files, and bring that to the main branch.',
        news.length && `What is in a message, a pull request or a commit on the way is on ${main} already, and can't be taken back by a new commit. If it is a key, make a new one. The next run only mentions it.`,
        'If it is meant to be there: --allow "<the word>".',
      ].filter(Boolean);
      throw new Stop(`This shouldn't be in there:\n${list([...found, ...news])}\n${how.join(' ')}`);
    }
    if (said.length) note(`Said before, and still there:\n${list(said)}`);
    const unseen = [...(pulls.problem ? [`the texts of the pull requests: ${pulls.problem}`] : []), ...[...fresh.unseen].map(([file, why]) => `${file}: ${why}`)];
    note(`${plural(fresh.lines.length, 'new line')}, ${plural(fresh.names.length, 'new file name')}, ${plural(commits.length, 'commit')} with ${commits.length === 1 ? 'its' : 'their'} message and author, and ${plural(pulls.texts.length, 'pull request')}: nothing${said.length ? ' else' : ''} found${unseen.length ? ' in what this can read' : ''}`);
    if (unseen.length) note(`It couldn't look at all of it. Look at this yourself:\n${unseen.slice(0, 20).map((u) => `  ${clean(u)}`).join('\n')}${unseen.length > 20 ? `\n  and ${unseen.length - 20} more` : ''}`);
  }

  async function tests({ to, project }) {
    begin('Run every test, on Linux with the oldest Node and on this machine');
    const oldest = /(\d+(?:\.\d+)*)/.exec(JSON.parse((await git(repo, ['show', `${to}:package.json`])).stdout).engines?.node ?? '')?.[1] ?? '22';
    const linux = await place.testOnLinux(to, oldest);
    if (!linux.passed) throw new Stop(`${and(linux.failed)} ${linux.failed.length === 1 ? 'fails' : 'fail'} on Linux with Node ${oldest}, twice:\n${linux.output.slice(-6000)}`);
    note(`Linux, Node ${oldest}: ${plural(linux.files, 'test file')} passed in ${plural(Math.max(1, Math.round(linux.seconds / 60)), 'minute')}${linux.again.length ? `, ${and(linux.again)} only the second time` : ''}`);
    const required = project?.checks?.filter((c) => c.required) ?? [];
    const checks = required.length ? required : [{ name: 'tests', command: 'npm test' }];
    await withCheckout(repo, to, saved.workDir, 'update', async (dir) => {
      const limits = { timeoutMs: saved.checkTimeoutMinutes * 60_000 * 2, signal };
      for (const { name, command } of [...(project?.setup_command ? [{ name: 'setup', command: project.setup_command }] : []), ...checks]) {
        let out = await runCommand(command, dir, limits);
        const again = !out.passed && !signal?.aborted;
        if (again) out = await runCommand(command, dir, limits);
        if (signal?.aborted) throw new Later('It was stopped.');
        if (!out.passed) throw new Stop(`${name} fails here, twice:\n${out.output_tail.slice(-6000)}`);
        note(`here, Node ${process.versions.node}: ${command} passed${again ? ', the second time' : ''}`);
      }
    });
  }

  // Steps 4 and 5: both versions run side by side, each on a copy of its own, so that what the new one does can be told from what would have
  // happened anyway.
  async function tryOnCopy(image) {
    begin('Try the upgrade on a copy of your data, without a network');
    const copies = await place.copies(['old', 'new']);
    try {
      const [older, newer] = await Promise.all([copies.open('old', place.image), copies.open('new', image)]);
      await Promise.all([older.ready(), newer.ready()]);
      const at = Date.now();
      const { was, is, other } = await bothAre(older, newer, differences);
      if (other.length) throw new Stop(`On a copy of your data, the new version changes what is on the board:\n  ${other.join('\n  ')}`);
      const tasks = Object.values(is.projects).reduce((sum, p) => sum + Object.entries(p).reduce((n, [k, v]) => (['comments', 'attachments'].includes(k) ? n : n + v), 0), 0);
      note(`${plural(Object.keys(is.projects).length, 'project')} and ${plural(tasks, 'task')} are the same in every column${is.version === was.version ? '' : `, and the database went from version ${was.version} to ${is.version}`}`);

      begin('See what it does with loops that run now');
      const running = was.loops.filter((l) => l.status === 'running');
      // The time counts from when both were up.
      await pause(Math.max(0, opts.watch * 1000 - (Date.now() - at)));
      const { was: then, other: later } = await bothAre(older, newer, (old, fresh) => [
        ...running.flatMap((l) => {
          const [a, b] = [old, fresh].map((f) => f.loops.find((x) => x.project === l.project));
          return a.status === b?.status ? [] : [`the loop of ${l.project} is ${b?.status}${b?.stop_reason ? ` (${b.stop_reason})` : ''} in the new version, and ${a.status} in the one that runs now`];
        }),
        ...old.claims.filter((c) => !fresh.claims.some((x) => x.task === c.task && x.assignee === c.assignee && x.reviewer === c.reviewer)).map((c) => `${c.task} is no longer with ${c.reviewer ?? c.assignee} in the new version, but still is in the one that runs now`),
      ]);
      if (later.length) throw new Stop(`After ${opts.watch} seconds without agents, ${later.join('; ')}`);
      note(running.length ? `${plural(running.length, 'running loop')} and ${plural(then.claims.length, 'claim')}: the same in both versions after ${opts.watch} seconds` : `no loop runs now. ${plural(then.claims.length, 'claim')}: the same in both versions after ${opts.watch} seconds`);
      await asAgents({ older, newer, running, claims: then.claims });
      const [sound, before] = await Promise.all([newer.facts({ check: true }), older.facts({ check: true })]);
      if (sound.damage.length) throw new Stop(`After the upgrade, the database isn't sound: ${sound.damage.join('; ')}`);
      if (sound.loose > before.loose) throw new Stop(`After the upgrade, ${sound.loose} rows of the database point to something that isn't there. Before, ${before.loose} did`);
      note('the database is sound');
    } finally {
      await copies.end();
    }
    const left = await place.left();
    if (left.length) throw new Stop(`The try left something behind: ${left.join(', ')}`);
  }

  // Two boards don't do everything in the same moment, such as giving back a claim that ran out. So what differs is looked at again before it counts.
  async function bothAre(older, newer, compare) {
    for (let tries = 1; ; tries++) {
      const [was, is] = await Promise.all([older.facts(), newer.facts()]);
      const other = compare(was, is);
      if (!other.length || tries === 4) return { was, is, other };
      await pause(1500);
    }
  }

  // What agents do first on a board that was away: say that they are still there, and ask for a turn. In both versions, since a refusal can be right.
  async function asAgents({ older, newer, running, claims }) {
    const both = async (method, at, body, agent, timeout) => Promise.all([older, newer].map((b) => b.ask(method, at, body, { agent, timeout })));
    const mine = claims.find((c) => c.status === 'in_progress' && c.assignee);
    if (mine) {
      const [a, b] = await both('POST', `/api/tasks/${mine.task}/heartbeat`, { agent: mine.assignee, minutes: 60 }, mine.assignee);
      if (a.status === 200 && b.status !== 200) throw new Stop(`${mine.assignee} can't keep ${mine.task} in the new version: ${b.body?.error ?? b.status}`);
      const kept = (await newer.facts()).claims.some((c) => c.task === mine.task && c.assignee === mine.assignee);
      if (b.status === 200 && !kept) throw new Stop(`${mine.task} is lost in the new version right after ${mine.assignee} asked to keep it`);
      note(`${mine.task}: a heartbeat keeps the claim`);
    }
    for (const l of running) {
      const agent = l.agents[0];
      if (!agent) continue;
      const at = Date.now();
      const [a, b] = await both('POST', `/api/projects/${l.project}/loop/next`, { agent, wait_seconds: opts.hold }, agent, (opts.hold + 60) * 1000);
      if (a.status === 200 && b.status !== 200) throw new Stop(`${agent} gets no turn in the loop of ${l.project} any more: ${b.body?.error ?? b.status}`);
      if (b.status !== 200) continue;
      const [x, y] = [a, b].map((r) => r.body?.action);
      if (!y) throw new Stop(`${agent} asks for a turn in the loop of ${l.project}, and the answer says nothing to do`);
      if (y === 'stop' && x !== 'stop') throw new Stop(`${agent} is told to stop in the loop of ${l.project}: ${b.body.reason ?? 'without a reason'}. In the version that runs now it gets "${x}"`);
      note(`${l.project}: ${agent} asked for a turn and got "${y}" after ${Math.round((Date.now() - at) / 1000)} seconds${x === y ? ', as in the version that runs now' : `. The version that runs now says "${x}"`}`);
    }
  }

  async function exchange({ now, folder, image, project }) {
    begin('Exchange the version');
    const free = freeRoom(files.data);
    if (free < ROOM_NEEDED) throw new Later(`The disk of this computer is nearly full: ${Math.round(free / MB)} MB are free, and at least ${ROOM_NEEDED / MB} are needed to exchange the version safely.`);
    const save = saver(now);
    const installed = loopCommand ?? loopCommandOf(repo);
    const command = await installed.before();
    save({ phase: 'leads', image });
    const leads = await askLeads(now, save);
    try {
      // While the lead finished its turns, somebody may have begun to work in the folder.
      const blocked = await folder.inTheWay(now.to);
      const other = await startedAnew();
      // The last moment to stop. No "await" from here to toTheEnd(), or a Ctrl-C in between would go unheard.
      if (signal?.aborted) throw new Later('It was stopped.');
      if (blocked || other) throw new Later(blocked || other);
      save({ phase: 'exchange' });
    } catch (err) {
      await goOnLeads(leads, now);
      throw err;
    }
    changed = true;
    return place.toTheEnd(() => swap({ now, save, folder, image, project, leads, installed, command }));
  }

  // From here on it ends with the new version or with the old one, and nothing stops it on the way. Its order is what makes it safe to cut off.
  // First all that can go wrong, on a copy, while the board is only stopped. Then the folder and the name that Docker Compose starts the board by,
  // and last the new version gets the data. An older one couldn't use that any more.
  async function swap({ now, save, folder, image, project, leads, installed, command }) {
    try {
      const at = Date.now();
      await moment('before the stop');
      await place.stop();
      await moment('stopped');
      const stopped = new Date().toISOString();
      const { backup, facts: before } = await place.keepData(image);
      await moment('copied');
      save({ backup, before, since: { activity: before.last, at: stopped } });
      const aside = await place.openAside(image, backup);
      await moment('open aside');
      await aside.ready();
      const is = await aside.facts({ since: now.since });
      // A claim can run out in just these seconds, and then its task is somewhere else too.
      const other = is.done.some((a) => a.actor === 'system' && /claim_expired$/.test(a.action)) ? unexplained(before, is) : differences(before, is);
      if (other.length) throw new Stop(`The new version changes what is on the board:\n  ${other.join('\n  ')}`);
      await aside.end();
      await moment('before it opens');
      save({ phase: 'open', main_before: await folder.before(now.to) });
      await moment('open is noted');
      await folder.up(now.to);
      await moment('folder is up');
      await place.open(image);
      await moment('open');
      note(`the board was away for ${((Date.now() - at) / 1000).toFixed(1)} seconds. Its data from before is in the backup ${backup}`);
      note(`while nobody could reach the new version, it had everything as before: ${plural(before.loops.filter((l) => l.status === 'running').length, 'running loop')}, ${plural(before.claims.length, 'claim')}`);

      begin(`Compare with before, and watch it for ${opts.watch} seconds`);
      for (const until = Date.now() + opts.watch * 1000; ; await pause(Math.min(5000, opts.watch * 200))) {
        const { status, body } = await place.ask('GET', '/api/health');
        if (status !== 200) throw new Stop(`The new version doesn't answer any more: ${body?.error ?? status}`);
        const odd = unexplained(before, await place.facts({ since: now.since }));
        if (odd.length) throw new Stop(`Something changed that nobody did:\n  ${odd.join('\n  ')}`);
        if (Date.now() >= until) break;
      }
      const sound = await place.facts({ check: true, since: now.since });
      if (sound.damage.length) throw new Stop(`The database isn't sound: ${sound.damage.join('; ')}`);
      const deleted = deletedBetween(before, sound);
      note(`loops and claims are as before. Agents and people did ${plural(doneSince(sound, deleted).count, 'thing')} on it meanwhile`);
      if (deleted.length) note(`${and(deleted.map((d) => `${d.by} deleted the project ${d.key}`))}. The backup still has ${deleted.length === 1 ? 'it' : 'them'}`);
    } catch (err) {
      const why = err.message.split('\n').slice(0, 2).map((l) => l.trim()).join(' ');
      // Whatever it was, it came with the new version, and a second try would take the board away again. Before the way back, which can be cut off too.
      // Where that can't be written, the disk is the trouble: the board comes first, and then the version may well be tried again.
      const noted = ifItCan(() => writeJson(badFile, [...(readJson(badFile) ?? []).filter((b) => b.commit !== now.to), { commit: now.to, at: new Date().toISOString(), why: cut(why, 500), kept: now.kept, backup: now.backup }].slice(-20), { mode: 0o600 }));
      save.ifItCan({ wrong_at: new Date().toISOString() });
      tell(`Going back to the version from before. ${why}`);
      const { said } = await goBack(now, folder);
      // What the check ran on, if that is still there. The board comes first.
      await place.clearUp().catch(() => {});
      await goOnLeads(leads, now);
      throw Object.assign(new (noted ? Stop : Later)(`${err.message}\n${said}`), { told: true, ...(!(err instanceof Stop) && { cause: err }) });
    }
    const told = await installed.after(command).catch((err) => `/kanban-loop couldn't be installed again: ${err.message}`);
    if (told) note(told);
    const namesFile = path.join(files.data, 'update-images.json');
    const mine = now.names.map((n) => n.name);
    // The new version runs, whatever becomes of these two.
    const names = await place.tidy([...(readJson(namesFile) ?? []).filter((n) => !mine.includes(n.name)), ...now.names]);
    const listed = ifItCan(() => (writeJson(namesFile, names), forgetBad(now.to)));
    if (!listed) note(`There was no room to write down which images this has made, so later updates don't remove them: ${and(mine)}`);
    await goOnLeads(leads, now);
    await delivered(project, now.to);
    tell(`The board runs ${short(now.to)} now. That took ${plural(Math.max(1, Math.round((Date.now() - from) / 60_000)), 'minute')} in all. To go back by hand: the image ${now.kept} together with the backup ${now.backup}.`);
    return { done: true, from: now.from, to: now.to, backup: now.backup };
  }

  function forgetBad(commit) {
    const all = readJson(badFile) ?? [];
    if (all.some((b) => b.commit === commit)) writeJson(badFile, all.filter((b) => b.commit !== commit), { mode: 0o600 });
  }

  // The tests take a while. If somebody has updated the board by hand meanwhile, then what is tried here isn't what it has. Says so, or ''.
  async function startedAnew() {
    return (await place.replaced()) ? 'Somebody has started the board anew meanwhile, maybe with another version. Run this again, and it begins with what is there now.' : '';
  }

  // Writes down more about an update, and which program of Docker's is stopping or starting the board for it. What can't be written, because the disk
  // is full for one, isn't so, and ends the update before it goes any further. ifItCan: for all that is on the way to a board that runs. That
  // goes on without the note, which only somebody who cuts it off just then would miss.
  function saver(now) {
    const save = (more) => {
      writeNote(files, { ...now, ...more });
      Object.assign(now, more);
    };
    save.ifItCan = (more) => {
      Object.assign(now, more);
      ifItCan(() => writeNote(files, now));
    };
    place.onChange = (pid) => save.ifItCan({ call: pid ? newProcess(pid) : null });
    return save;
  }

  // The old version with its data. now: the note of the update, this one's or that of one that was killed. Returns {said, failed}.
  async function goBack(now, folder) {
    const save = saver(now).ifItCan;
    for (let tries = 1; ; tries++) {
      try {
        return { said: await takeBack(now, folder, save) };
      } catch (err) {
        // Docker can have been busy, or the port not free yet. It goes on where it was.
        if (tries < 3 && !err.failed) {
          await pause(retryMs);
          continue;
        }
        // Kept, so that the next run goes on from here.
        save({ unfinished: true });
        return { failed: true, said: `Going back failed: ${err.message}\n${byHand(now, { restore: now.phase === 'open' && Boolean(now.backup) })}` };
      }
    }
  }

  // What a person can do when this can't. Each line can be copied as it is.
  function byHand(now, { restore }) {
    return [
      `THE BOARD MAY BE DOWN. Run npm run update-board again: it goes on from here, and leaves a board alone that runs by then. Or by hand, in ${repo}:`,
      ...(restore && now.main_before ? [`  git reset --keep ${now.main_before}`] : []),
      ...(restore || now.phase !== 'open' ? [`  docker tag ${now.kept} ${place.tag}`] : []),
      '  docker compose stop',
      ...(restore ? [`  docker compose run --rm kanban node src/admin.js restore ${now.backup}`] : []),
      '  docker compose up -d --no-build',
      restore ? 'That brings back the version and the data from before. What was done on the new one is set aside then, next to it.' : 'That starts it with the data that is there.',
    ].join('\n');
  }

  // Each step of it can be done twice, since it can be cut off anywhere.
  async function takeBack(now, folder, save) {
    await moment('going back');
    await place.stop();
    await moment('stopped again');
    // Before that, nothing had touched the data.
    if (now.phase === 'open') await dataBack(now, save);
    await moment('data is back');
    // The folder before the start: docker-compose.yml is in there.
    const stay = now.main_before && (await folder.back(now.to, now.main_before));
    await moment('folder is back');
    await place.open(now.old_image);
    await moment('back');
    const other = now.before && !now.unfinished ? differences(now.before, await place.facts()) : [];
    const lost = now.lost ?? [];
    return [
      [
        `The board is back on the version from before, ${lost.length ? 'with its data' : 'and nothing had touched its data'}.`,
        stay && folderStays(now, folder, stay),
        other.length && `But not all is as it was: ${other.join('; ')}.`,
      ].filter(Boolean).join(' '),
      ...lost.map(lostText),
    ].join('\n');
  }

  function folderStays(now, folder, why) {
    return `${now.main} in ${folder.repo} stays at ${short(now.to)}, ${why}.`;
  }

  // The data from before comes back. What is there now is set aside, with all that somebody did on it, also what the board keeps no record of.
  async function dataBack(now, save) {
    const lost = now.lost ?? [];
    let it = lost.at(-1);
    // It was cut off right after this.
    const done = it && !it.back && (await place.isBack(now.old_image, it.aside));
    if (!done) {
      if (!it || it.back) {
        const stamp = new Date().toISOString().slice(0, 19).replaceAll(':', '-');
        it = { aside: `kanban.db.replaced-${stamp}`, file: path.join(files.data, 'updates', `${stamp}-taken-back.md`), from: now.since.at };
        lost.push(it);
      }
      // Nobody can do anything on it any more. What they did is read from its file, and written down before that file is exchanged.
      const what = await place.factsOf(now.image, { since: now.since }).then((is) => doneSince(is, deletedBetween(now.before, is)), (err) => ({ count: null, brief: [], why: err.message.split('\n')[0] }));
      Object.assign(it, { count: what.count, brief: what.brief.slice(0, 40), more: Math.max(0, what.brief.length - 40), why: what.why });
      if (what.count) {
        it.unwritten = !ifItCan(() => writeWhole(it.file, `# What was done on the new version, from ${time(it.from)} until it was taken back\n\nIt isn't on the board any more. The database with all of it is ${it.aside}, in the board's data volume.\n\n${what.long}\n`, { mode: 0o600, flush: true }));
      }
      save({ lost });
      await moment('about to put data back');
      await place.putDataBack(now.old_image, now.backup, it.aside);
      await moment('data is put back');
    }
    it.back = true;
    // From here on, what is there is the board's own data again, and people work with it.
    save({ phase: 'restored', lost });
  }

  function lostText({ aside, file, unwritten, from: at, count, brief, more, why }) {
    const kept = `The database as it was left is ${aside}, next to the board's own`;
    if (count === null) return `What was done on the new one from ${time(at)} on isn't on the board any more, and couldn't be read: ${why}\n${kept}.`;
    // Lessons and reports of usage, for example.
    if (!count) return `The record of the new one shows nothing that anybody did there. ${kept}, also with what no record is kept of, such as a lesson.`;
    return [`From ${time(at)} on, this was done on the new one, and isn't on the board any more:`, ...brief.map((l) => `  ${l}`), ...(more ? [`  and ${more} more`] : []), `${unwritten ? 'There was no room for a file with all that was written.' : `All that was written is in ${file}.`} ${kept}, also with what no record is kept of, such as a lesson.`].join('\n');
  }

  // Asks the leads that run from this folder to finish their turns, and waits for that. A lead of this version or a later one then waits for the
  // end of the update by itself (lead.js).
  async function askLeads(now, save) {
    const port = (url) => new URL(url).port || '80';
    const mine = [];
    for (const l of leadsOf(files)) if (port(l.url) === port(place.url) && l.started && (await isStill(l))) mine.push(l);
    if (!mine.length) note('no lead runs from here');
    // Before the first one hears of it, so that none is left waiting if this can't be written.
    if (mine.length) save({ asked: mine.map((l) => l.pid) });
    for (const l of mine) {
      process.kill(l.pid, 'SIGINT');
      note(`the lead of ${l.key} finishes the turns that are running, and then makes room`);
    }
    const at = Date.now();
    let said = at;
    for (const l of mine) {
      while (!signal?.aborted && !outOfTheWay(l) && (await isStill(l))) {
        if (Date.now() - said > 15 * 60_000) {
          note(`the lead of ${l.key} still has turns that are running, after ${Math.round((Date.now() - at) / 60_000)} minutes`);
          said = Date.now();
        }
        await moment('waiting for the leads');
        await pause(leadWait);
      }
    }
    return mine;
  }

  // They go on where they were: by themselves, or, those of an older version, started from here.
  async function goOnLeads(leads, now) {
    if (!leads.length) return;
    // Before they start, since that is what makes it so.
    const news = new Map();
    for (const l of leads) news.set(l, await roundsOfLead(l));
    const waiting = new Set(leads.filter(outOfTheWay));
    if (!now.unfinished) endNote(files);
    for (const l of leads) {
      const by = `npm run lead -- ${l.repo}`;
      const there = await isStill(l);
      if (there && (waiting.has(l) || l.goes_on)) note(`the lead of ${l.key} goes on by itself`);
      else if (login.isOn(l.label)) note(`the lead of ${l.key} is started again by macOS within a minute`);
      else if (there) note(`the lead of ${l.key} still finishes its turns, and ends then. To start it again: ${by}`);
      else note(await startLead(l, { repo, files }).then((log) => `the lead of ${l.key} goes on in the background. What it says is in ${log}`, (err) => `the lead of ${l.key} couldn't be started again: ${err.message}. Start it with: ${by}`));
      // The lead itself says it in its log, or in another window.
      if (news.get(l)) note(`new from its next start on: ${news.get(l)}`);
    }
  }

  // Where a lead brings its finished rounds from its next start on, if it didn't until now, or null. Not worth an update that fails.
  async function roundsOfLead(l) {
    try {
      const { status, body } = await place.ask('GET', `/api/projects/${l.key}`, undefined, { role: 'director' });
      return status === 200 ? await newRounds({ dir: l.repo, base: l.base }, body, hosts ?? saved.hosts) : null;
    } catch {
      return null;
    }
  }

  // Whether a lead that was asked has finished its turns and waits.
  function outOfTheWay(l) {
    return leadsOf(files).some((x) => x.label === l.label && x.waits_for_update === l.pid);
  }

  // Says which bets users have now: those whose work is all in it. When the lead started this, the board does that itself once it hears how it went.
  async function delivered(project, commit) {
    if (!project || opts.quiet) return;
    const ask = async (method, at, body) => {
      const out = await place.ask(method, at, body);
      if (out.status !== 200) throw new Error(out.body?.error ?? `HTTP ${out.status}`);
      return out.body;
    };
    try {
      const refs = [];
      const { bets } = await ask('GET', `/api/projects/${project.key}/bets?state=built&limit=200`);
      const waiting = bets.filter((b) => b.epic && !b.in_hands);
      if (!waiting.length) return;
      // A board from before KB-169, put there with --commit, doesn't say.
      const { rounds } = await ask('GET', `/api/projects/${project.key}/rounds`).catch((err) => (/^No route/.test(err.message) ? {} : Promise.reject(err)));
      const there = await cameWith(repo, commit, { rounds });
      for (const bet of waiting) {
        const tasks = await ask('GET', `/api/tasks?project=${project.key}&epic=${bet.epic}&status=done`);
        const commits = [];
        for (const t of tasks) commits.push((await ask('GET', `/api/tasks/${t.key}`)).handoff?.merged?.sha);
        if (!commits.length || !commits.every((sha) => there.has(sha))) continue;
        await ask('POST', `/api/projects/${project.key}/bets/${bet.ref}/delivered`, {});
        refs.push(bet.ref);
      }
      if (refs.length) note(`your users have ${and(refs)} now, and the lead checks next whether that helped`);
    } catch (err) {
      note(`The board wasn't told which bets users have now: ${err.message}. Say so in the Lead view.`);
    }
  }
}

const withoutNames = (projects) => (text) =>
  projects.reduce((out, p) => {
    const names = [p.name, p.folder].filter((n) => n?.length > 3).map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    return out.replace(new RegExp(`(?<![\\w-])(?:${[`${p.key}(?:-\\d+)?`, ...names].join('|')})(?![\\w-])`, 'g'), 'another project');
  }, String(text));

// ------------------------------------------------------------------ what belongs to it on this machine

// The /kanban-loop command of Claude Code, which is a file in the home folder that was made from this folder.
function loopCommandOf(repo, dest = path.join(os.homedir(), '.claude', 'commands', 'kanban-loop.md')) {
  const script = path.join(repo, 'scripts', 'install-claude-loop.js');
  const would = async () => (await run(process.execPath, [script, '--dry-run'], { cwd: repo })).stdout.replace(/^.*\n\n/, '').trim();
  return {
    // Whether it is there, and as this folder makes it. What somebody made with other options isn't replaced.
    before: async () => (!fs.existsSync(dest) ? 'none' : readText(dest).trim() === (await would().catch(() => null)) ? 'ours' : 'theirs'),
    after: async (was) => {
      if (was === 'none' || (was === 'theirs' && readText(dest).trim() === (await would()))) return '';
      if (was === 'theirs') return '/kanban-loop was installed with options of its own, so it stays as it is. To replace it: npm run install:claude-loop';
      await run(process.execPath, [script], { cwd: repo });
      return '/kanban-loop is installed again';
    },
  };
}

// Starts a lead again that ended for this, without a window. Returns its log.
async function goOnWith(lead, { repo, files }) {
  const log = path.join(files.data, `lead-${lead.key}.log`);
  const out = fs.openSync(log, 'a');
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(repo, 'scripts', 'lead.js'), lead.repo, '--key', lead.key, '--url', lead.url], { cwd: repo, env: withoutKeys(), detached: true, stdio: ['ignore', out, out] });
  fs.closeSync(out);
  await new Promise((resolve, reject) => {
    child.on('spawn', resolve);
    child.on('error', reject);
  });
  child.unref();
  return log;
}

// ------------------------------------------------------------------ the command

export function parseUpdateArgs(argv = process.argv.slice(2), env = process.env) {
  // KANBAN_DELIVERY: the runner started it (deliver.js), for this project and commit.
  const opts = { project: env.KANBAN_DELIVERY ? env.KANBAN_PROJECT || '' : '', commit: env.KANBAN_DELIVERY ? env.KANBAN_COMMIT || '' : '', quiet: Boolean(env.KANBAN_DELIVERY), from: '', allow: [], again: false, watch: WATCH_SECONDS, hold: HOLD_SECONDS, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const given = argv[++i];
      if (!given || given.startsWith('--')) throw new Stop(`${arg} needs a value (npm run update-board -- --help)`);
      return given;
    };
    if (['-h', '--help'].includes(arg)) opts.help = true;
    else if (arg === '--again') opts.again = true;
    else if (arg === '--project') opts.project = value().toUpperCase();
    else if (arg === '--commit') opts.commit = value();
    else if (arg === '--from') opts.from = value();
    else if (arg === '--allow') opts.allow.push(value());
    else if (arg === '--watch') opts.watch = Math.max(1, Number(value()) || WATCH_SECONDS);
    else throw new Stop(`Unknown option: ${arg} (npm run update-board -- --help)`);
  }
  return opts;
}

const USAGE = `Brings what is on the main branch to your board, if that runs in Docker from this folder.

  npm run update-board -- [options]

It looks through what is new, tests it on Linux and here, builds it, tries the upgrade on a copy of your data without a network, lets the lead
finish its turns, and exchanges the version. The first thing that is wrong ends it. If that is after the exchange, the board goes back to the
version and the data from before, and this says what agents had done meanwhile. Ctrl-C stops it until the exchange begins, and not after that.
If it is cut off, by a power cut for example, "docker compose up -d" starts the board, or run this again. It leaves a board alone that runs by then.

  --again           Try a version once more that went wrong on this board. By itself, this doesn't
  --allow <word>    A name or a word that it found and that is fine. Repeat for more
  --commit <sha>    Not the newest commit of the main branch, but this one
  --from <commit>   What runs now, for a board that doesn't say
  --project <KEY>   The project of this repo on the board (default: the one that has this folder)
  --watch <seconds> How long loops are watched, on the copy and after the exchange (default: ${WATCH_SECONDS})

To have the lead do it after each reviewed merge into the main branch: in the project's settings, under "After a merge into the main branch,
run", write npm run update-board. Only the Director can.`;

async function main() {
  outliveReader();
  const opts = parseUpdateArgs();
  if (opts.help) return console.log(USAGE), 0;
  const stop = new AbortController();
  onStop(['SIGINT', 'SIGTERM', 'SIGHUP'], () => {
    const note = readNote(filesOf(HERE));
    console.log(inExchange(note) && note.pid === process.pid ? '\nThe version is being exchanged. This ends by itself in a minute or two, with the new version or the old one.' : '\nStopping…');
    // An exchange doesn't hear it. If it is that of an earlier update, which is taken back first, this one ends after that.
    stop.abort();
  });
  await updateBoard(opts, { terminal: Boolean(process.stdin.isTTY && process.stdout.isTTY), signal: stop.signal });
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(`\n${err.message}`);
      if (err.cause) console.error(err.cause);
      process.exit(err instanceof Later ? TRY_LATER : 1);
    },
  );
}
