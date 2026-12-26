#!/usr/bin/env node
// An exam for the project lead: versions of it take the same frozen cases, and the result says which one is better, and by how much more than
// chance (docs/design/lead.md, section 15; decision D-044).
//
//   npm run exam -- --cases <folder> --versions main,lead --agents claude:opus --scorer codex
//
// Each version runs from its own copy of the code, with a new board for every turn, and its own worker asks the question. Another agent, which
// isn't told the version, scores the answer. What this program prints and saves are numbers. Of a case it shows nothing, also when something
// goes wrong: whoever builds or reviews the lead may read all of it.
//
// One turn at a time, also with several agents: what a scorer can read, no reviewer may be there to see, and all versions get the same computer.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { askSignIn, cutOffBy, findUsageLimit, howItPays, limitPatterns, limitedCommand, loadAgents, parseAgentList, parseOutput, troubleIn } from './agents.js';
import { PROJECT, Shown, copyCode, oneTurn, openBoard } from './exam-board.js';
import * as review from './exam-review.js';
import { readJson, writeJson } from './files.js';
import { put } from './lead-folder.js';
import { execChild, unknownOption } from './loop-bridge.js';
import { runCli } from './loop-worker.js';
import { endGroup, isStill, newProcess, onStop, outliveReader, thisProcess } from './processes.js';
import { git } from './runner.js';

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TURNS = { review };
const MOST_TRIES = 2;
const SCORER = 'scorer';

const hash = (...parts) => parts.reduce((h, part) => h.update(part).update('\0'), createHash('sha256')).digest('hex').slice(0, 12);
const sum = (list, key) => (list.some((x) => x[key] === null) ? null : list.reduce((n, x) => n + (x[key] ?? 0), 0));
const round = (n) => Math.round(n * 1000) / 1000;

// ------------------------------------------------------------------- the cases

// The folder that git would take this one for a part of, or null.
function checkoutAround(dir) {
  for (let at = dir; ; at = path.dirname(at)) {
    if (fs.existsSync(path.join(at, '.git'))) return at;
    if (at === path.dirname(at)) return null;
  }
}

// Reads all cases into memory: {hash, faults, list: [{n, dir, given, answers}]}. A case is only ever called by its number, in the order of names.
export function readCases(folder, turn) {
  const list = fs.readdirSync(folder).filter((name) => !name.startsWith('.')).sort().map((name) => path.join(folder, name)).filter((dir) => fs.statSync(dir).isDirectory());
  if (!list.length) throw new Shown('There is no case in that folder. Each case is a folder of its own in it.');
  const parts = [];
  const cases = list.map((dir, i) => {
    // What a link leads to can be anywhere, also where whoever works on a repo comes upon it, and it stays open while an agent works (Lock).
    if (fs.lstatSync(dir).isSymbolicLink()) throw new Shown(`Case ${i + 1} is a link. Put the case itself there.`);
    if (checkoutAround(dir)) throw new Shown(`Case ${i + 1} is a git checkout. A case only has the bundle of its repo.`);
    const missing = turn.files.filter((name) => !fs.existsSync(path.join(dir, name)));
    if (missing.length) throw new Shown(`Case ${i + 1} has no ${missing.join(', ')}`);
    parts.push(...turn.files.map((name) => fs.readFileSync(path.join(dir, name))));
    return { n: i + 1, bundle: path.join(dir, turn.files[0]), ...inCase(i + 1, () => turn.read(dir)) };
  });
  return { hash: hash(...parts), faults: cases.reduce((n, c) => n + c.answers.length, 0), list: cases };
}
function inCase(n, fn) {
  const named = (err) => {
    throw err instanceof Shown ? new Shown(`Case ${n}: ${err.message}`) : err;
  };
  try {
    const out = fn();
    return out instanceof Promise ? out.catch(named) : out;
  } catch (err) {
    return named(err);
  }
}

// What decides the scores beside the version: how a case is put to it, and how the answer is scored.
export const scoringOf = (turn) => hash(...[`exam-${turn.kind}.js`, 'exam-board.js'].map((f) => fs.readFileSync(path.join(HERE, 'scripts', f))));

// While an agent works, nobody gets into the folder of cases, so one that looks around the disk doesn't come upon the answers. The same user
// can open it again, so this keeps out the curious and not the determined.
class Lock {
  constructor(folder) {
    this.folder = folder;
    this.mode = fs.statSync(folder).mode & 0o777 || 0o700;
    fs.chmodSync(folder, this.mode); // A killed exam left it closed.
    this.leave = () => fs.chmodSync(folder, this.mode);
    process.on('exit', () => {
      try {
        this.leave();
      } catch {} // Somebody moved it away.
    });
  }
  async closed(fn) {
    fs.chmodSync(this.folder, 0);
    try {
      return await fn();
    } finally {
      this.leave();
    }
  }
}

// ------------------------------------------------------------------ what runs

// What an exam has running, written down where the next one finds it: a killed one leaves programs, folders with cases in them, and the folder
// of cases closed. One exam at a time for each folder of cases.
class Note {
  constructor(folder, dir) {
    this.file = path.join(dir, `running-${hash(folder)}.json`);
    this.now = { exam: thisProcess(), programs: [], folders: [] };
  }
  write() {
    writeJson(this.file, this.now, { mode: 0o600 });
  }
  async take() {
    const before = readJson(this.file);
    if (before && (await isStill(before.exam))) throw new Shown('An exam with these cases is running already.');
    for (const program of before?.programs ?? []) {
      if (!(await isStill(program))) continue;
      process.kill(program.pid, 'SIGTERM'); // A worker ends its agent then.
      for (let i = 0; i < 100 && (await isStill(program)); i++) await new Promise((r) => setTimeout(r, 100));
      await endGroup(program.pid);
    }
    for (const dir of before?.folders ?? []) remove(dir);
    this.write();
  }
  started(pid) {
    this.now.programs.push(newProcess(pid));
    this.write();
  }
  ended(pid) {
    this.now.programs = this.now.programs.filter((p) => p.pid !== pid);
    this.write();
  }
  // A folder for one purpose. Its name doesn't say that this is an exam, since whoever works in it can see that.
  folder() {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-kanban-work-')));
    this.now.folders.push(dir);
    this.write();
    return dir;
  }
  drop(dir) {
    remove(dir);
    this.now.folders = this.now.folders.filter((d) => d !== dir);
    this.write();
  }
  end() {
    for (const dir of this.now.folders) remove(dir);
    fs.rmSync(this.file, { force: true });
  }
}
// Programs that an agent started may still be ending.
const remove = (dir) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });

// ------------------------------------------------------------------ the result

const over = (t) => ['scored', 'no_verdict'].includes(t.state);
const measuresOf = (turn) => [...turn.measures, { key: 'no_verdict', name: 'turns without a verdict', of: 'cases', better: 'less' }, { key: 'minutes', name: 'minutes', better: 'less' }, { key: 'tokens', name: 'tokens', better: 'less' }];

// The mean of the runs and how far they are apart: from the lowest to the highest. null where a CLI doesn't say.
export function spreadOf(runs) {
  if (!runs.length || runs.includes(null)) return null;
  const [min, max] = [Math.min(...runs), Math.max(...runs)];
  return { mean: round(runs.reduce((a, b) => a + b, 0) / runs.length), min: round(min), max: round(max), spread: runs.length > 1 ? round(max - min) : null, runs: runs.map(round) };
}

// Per version, from its complete runs only: half a run would have found half of the faults.
function resultOf(state, turn) {
  const size = state.cases.count * state.agents.length;
  return state.versions.map(({ name, commit }) => {
    const runs = Array.from({ length: state.runs }, (_, i) => state.turns.filter((t) => t.version === commit && t.run === i + 1 && over(t))).filter((list) => list.length === size);
    return { name, commit, complete_runs: runs.length, ...Object.fromEntries(measuresOf(turn).map(({ key }) => [key, spreadOf(runs.map((list) => sum(list, key)))])) };
  });
}

// How each later version differs from the first. A difference counts only when it is larger than what either of them has between its own runs.
export function differences([first, ...others], turn) {
  return others.flatMap((v) =>
    measuresOf(turn).flatMap(({ key, name, better }) => {
      const [a, b] = [first[key], v[key]];
      if (!a || !b || a.spread === null || b.spread === null) return [];
      const by = round(b.mean - a.mean);
      const beyond = Math.abs(by) > Math.max(a.spread, b.spread);
      return [{ version: v.commit, than: first.commit, measure: key, name, by, more_than_spread: beyond, ...(better && beyond && { is: by > 0 === (better === 'more') ? 'better' : 'worse' }) }];
    }),
  );
}

const number = (n) => n.toLocaleString('en-US', { maximumFractionDigits: n < 100 ? 1 : 0 });
const inAll = ({ count, faults }) => `${count} case${count === 1 ? '' : 's'} with ${faults} real fault${faults === 1 ? '' : 's'}`;
const label = (v) => (v.commit.startsWith(v.name) ? v.commit.slice(0, 10) : `${v.name} ${v.commit.slice(0, 10)}`);

export function report(state, turn) {
  const { cases, result } = state;
  const rows = [
    ['', ...result.map(label)],
    ['complete runs', ...result.map((v) => String(v.complete_runs))],
    ...measuresOf(turn)
      .filter(({ key }) => !['unsure', 'no_verdict'].includes(key) || result.some((v) => v[key]?.max))
      .map(({ key, name, of }) => [`${name}${of ? ` (of ${(of === 'faults' ? cases.faults : cases.count) * state.agents.length})` : ''}`, ...result.map((v) => (v[key] ? `${number(v[key].mean)}${v[key].spread === null ? '' : ` (${number(v[key].min)} to ${number(v[key].max)})`}` : '-'))]),
  ];
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  const beyond = differences(result, turn).filter((d) => d.more_than_spread);
  const compared = result.filter((v) => v.complete_runs > 1).length;
  return [
    `The ${state.turn} turn: ${inAll(cases)}, taken by ${state.agents.join(' and ')}, scored by ${state.scorer}`,
    `cases ${cases.hash}, scoring ${state.scoring}`,
    '',
    ...rows.map((r) => r.map((cell, i) => cell.padEnd(widths[i])).join('   ').trimEnd()),
    '',
    'The mean of the complete runs, and in brackets the lowest and the highest.',
    ...(compared < 2
      ? ['Two versions need at least two complete runs each before anything can be said about the difference.']
      : beyond.length
        ? beyond.map((d) => `${label(result.find((v) => v.commit === d.version))} against ${label(result[0])}: ${d.by > 0 ? '+' : '-'}${number(Math.abs(d.by))} ${d.name}, which is more than the spread${d.is ? `, and ${d.is}` : ''}.`)
        : ['No difference is larger than the spread, so these scores name no winner.']),
  ].join('\n');
}

// Puts saved results next to each other. Refused when they aren't from the same exam: then a difference would say nothing about the versions.
export function compare(states) {
  const [first, ...others] = states;
  const same = { turn: (s) => s.turn, cases: (s) => s.cases.hash, scoring: (s) => s.scoring, scorer: (s) => s.scorer, agents: (s) => s.agents.join(' and '), 'minutes for a turn': (s) => String(s.turn_minutes) };
  for (const [what, of] of Object.entries(same)) {
    const other = others.find((s) => of(s) !== of(first));
    if (other) throw new Shown(`These results can't be compared, because they differ in more than the version. Other ${what}: ${of(first)} and ${of(other)}.`);
  }
  const versions = states.flatMap((s) => s.result);
  if (new Set(versions.map((v) => v.commit)).size < versions.length) throw new Shown('The same version is in more than one of these results.');
  return { ...first, result: versions };
}

// --------------------------------------------------------------------- the exam

// Whether an agent can take part. An agent that costs money with each use, or that could reach another board, can't.
async function assertFit(seat, { scores = false } = {}) {
  const { spec, name } = seat;
  if (scores && !spec.limits?.run) throw new Shown(`${name} can't score: nothing says how to keep it inside its folder (limits.run in agents.json).`);
  if (!scores && spec.mcp_add) throw new Shown(`${name} can't take the exam: it reaches a board through its own settings, which would be the live one. It can score.`);
  const at = await askSignIn(spec, execChild);
  if (at !== 'ready') throw new Shown(at === 'missing' ? `${name} can't take part: ${spec.bin} isn't installed or isn't on the PATH.` : `${name} can't take part: its CLI is signed out${spec.signed_out?.fix ? ` (${spec.signed_out.fix})` : ''}.`);
  if ((await howItPays(spec, (bin, args) => execChild(bin, args, { env: spec.env, timeout: 30_000 }))) !== 'plan') {
    throw new Shown(`${name} can't take part: it isn't known to be on a plan, so each turn could cost money. If it is a subscription or a model of your own, say "pays": "plan" for it in agents.json.`);
  }
}

// "claude:opus" → {name, spec}. The name is what the version's own worker is given.
function seatsOf(list, agents) {
  const out = list.split(',').filter((item) => item.trim()).map((item) => {
    const [spec] = parseAgentList(item, agents);
    return { name: `${spec.kind}${spec.model ? `:${spec.model}` : ''}`, spec };
  });
  const twice = out.find((s, i) => out.findIndex((o) => o.name === s.name) !== i);
  if (twice) throw new Shown(`${twice.name} is there twice.`);
  return out;
}

function whoTakesPart(opts, file) {
  try {
    const agents = loadAgents({ file, env: {} });
    return { seats: seatsOf(opts.agents, agents), scorers: seatsOf(opts.scorer, agents) };
  } catch (err) {
    throw new Shown(err.message); // No case was read yet.
  }
}

async function versionsOf(list, repo) {
  const names = list.split(',').map((v) => v.trim()).filter(Boolean);
  const out = [];
  for (const name of names) {
    const { ok, stdout: commit } = await git(repo, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${name}^{commit}`], { allowFail: true });
    if (!ok) throw new Shown(`${name} is no commit of ${repo}.`);
    const twin = out.find((v) => v.commit === commit);
    if (twin) throw new Shown(`${twin.name} and ${name} are the same commit.`);
    out.push({ name, commit });
  }
  if (out.length < 2) throw new Shown('Name at least two versions to compare: --versions main,lead');
  return out;
}

// Why an agent that brought nothing can't work for now, which says nothing about the version: "usage", "signed_out", "missing", "offline" or null.
async function awayBecause(seat, said) {
  if (findUsageLimit(said, limitPatterns(seat.spec))) return 'usage';
  const at = await askSignIn(seat.spec, execChild);
  if (at !== 'ready') return at;
  return /\bno connection\b/i.test(said) ? 'offline' : cutOffBy(said);
}
const AWAY = { usage: 'is out of usage', signed_out: 'is signed out', missing: "isn't there any more", offline: 'has no connection' };

// Runs what is still to do and returns {state, file, stopped: null or why it isn't complete}.
export async function runExam(opts, { log = console.log, signal = new AbortController().signal } = {}) {
  const turn = TURNS[opts.turn];
  const usual = path.join(HERE, 'agents.json');
  const agentsFile = opts.agentsFile ? path.resolve(opts.agentsFile) : fs.existsSync(usual) ? usual : '';
  const { seats, scorers } = whoTakesPart(opts, agentsFile);
  const [scorer] = scorers;
  if (!seats.length || scorers.length !== 1) throw new Shown('Name who takes the exam (--agents claude:opus) and the one that scores it (--scorer codex).');
  const versions = await versionsOf(opts.versions, HERE);

  const given = path.resolve(opts.cases);
  const folder = openFolder(given);
  // npm and the shell put the command line and the folder it was typed in into the environment, and every program started from here gets that.
  for (const [name, value] of Object.entries(process.env)) if (/^(npm_|INIT_CWD$|OLDPWD$|PWD$|_$)/i.test(name) || value.includes(folder) || value.includes(given)) delete process.env[name];
  const outDir = path.resolve(opts.out);
  fs.mkdirSync(outDir, { recursive: true });
  if (`${fs.realpathSync(outDir)}${path.sep}`.startsWith(`${folder}${path.sep}`)) throw new Shown('Save the scores somewhere else than among the cases (--out).');

  const note = new Note(folder, path.join(os.homedir(), '.cache', 'ai-kanban', 'exam'));
  await note.take();
  try {
    const lock = new Lock(folder);
    const cases = readCases(folder, turn);
    const scoring = scoringOf(turn);
    const facts = { turn: opts.turn, cases: { hash: cases.hash, count: cases.list.length, faults: cases.faults }, scoring, scorer: scorer.name, agents: seats.map((s) => s.name), turn_minutes: opts.turnMinutes };
    // The number of runs and the limit can change from one start to the next. So can the order of the
    // versions. Anything else makes it another exam, with a file of its own.
    const id = hash(JSON.stringify(facts), ...versions.map((v) => v.commit).sort());
    const file = path.join(outDir, `${opts.turn}-${id}.json`);
    const before = readJson(file);
    const state = { exam: id, ...facts, versions, runs: Math.max(opts.runs, ...(before?.turns ?? []).map((t) => t.run)), spent: before?.spent ?? { minutes: 0, scoring_minutes: 0, tokens: 0 }, turns: before?.turns ?? [], result: [] };
    const save = () => {
      state.result = resultOf(state, turn);
      writeJson(file, { ...state, differences: differences(state.result, turn) });
    };

    // Which version goes first changes from case to case, so that neither always has the fresher computer or the fuller plan. Both have had the
    // same cases when it is cut off.
    const todo = [];
    for (let run = 1; run <= opts.runs; run++) {
      for (const c of cases.list) for (const seat of seats) versions.forEach((_, i) => todo.push({ run, c, seat, version: versions[(i + run + c.n) % versions.length] }));
    }
    const entryOf = ({ run, c, seat, version }) => {
      const is = (t) => t.run === run && t.case === c.n && t.agent === seat.name && t.version === version.commit;
      return state.turns.find(is) ?? state.turns[state.turns.push({ run, case: c.n, agent: seat.name, version: version.commit, state: 'open', tries: 0, minutes: 0, tokens: 0, cached_tokens: 0 }) - 1];
    };
    // A review that still waits for its scorer quotes the case, so it is kept with the cases and not with the scores, and only until then.
    const waiting = (t) => path.join(folder, '.waiting', `${id}-${t.run}-${t.case}-${hash(t.agent, t.version)}.txt`);
    for (const t of state.turns) if (t.state === 'waiting' && !fs.existsSync(waiting(t))) t.state = 'open';
    const open = () => todo.filter((x) => !over(entryOf(x)));

    if (!open().length) {
      save();
      return { state, file, stopped: null };
    }
    log(`${open().length} of ${todo.length} turns to go, each scored by ${scorer.name}. At most ${number(opts.maxMinutes)} minutes of agents, of which ${number(state.spent.minutes)} are used.`);
    for (const seat of seats) await assertFit(seat);
    await assertFit(scorer, { scores: true });
    const check = note.folder();
    for (const c of cases.list) await inCase(c.n, () => turn.placeRepo(c.bundle, c.given, path.join(check, String(c.n)), 'work'));
    note.drop(check);
    const codeDir = note.folder();
    for (const v of versions) await copyCode(HERE, v.commit, path.join(codeDir, v.commit.slice(0, 12)));

    const left = () => opts.maxMinutes - state.spent.minutes;
    const spend = (minutes, tokens, scoring = false) => {
      state.spent.minutes = round(state.spent.minutes + minutes);
      if (scoring) state.spent.scoring_minutes = round(state.spent.scoring_minutes + minutes);
      state.spent.tokens += tokens ?? 0;
    };
    const away = new Map(); // seat name, or SCORER → why
    const troubled = new Set(); // turns whose review can't be scored for now
    let stopped = null;

    // One try at a turn: a new board of that version, the case on it, and the version's own worker.
    const take = async ({ c, seat, version }, t) => {
      const dir = note.folder();
      const code = path.join(codeDir, version.commit.slice(0, 12));
      let board;
      try {
        board = await openBoard(code, { data: path.join(dir, 'data'), note });
        await turn.handIn(board, { given: c.given, bundle: c.bundle, dir });
        const did = await lock.closed(() => oneTurn(code, { url: board.url, agent: seat.name, agentsFile, minutes: opts.turnMinutes, most: left(), signal, note }));
        spend(did.minutes);
        const out = await turn.outcome(board);
        const { spent, iteration } = await board.ask('GET', `/api/projects/${PROJECT}/loop`);
        const tokens = spent.turns ? spent.tokens : null;
        spend(0, tokens);
        // The title of the case is in what the worker says, and may itself be about limits or logins.
        const why = out || did.why ? null : await awayBecause(seat, did.said.replaceAll(c.given.title, ''));
        if (why) return away.set(seat.name, why);
        if (!out && ['limit', 'stopped'].includes(did.why)) return (stopped ??= did.why);
        // A fault of the setup would look like a version that finds nothing.
        if (!out && (did.failed || !iteration)) throw new Shown("this version's worker did no turn. Perhaps the agents file has a field that this version doesn't know");
        t.tries += 1;
        t.minutes = round(t.minutes + did.minutes);
        t.tokens = tokens === null ? null : (t.tokens ?? 0) + tokens;
        t.cached_tokens += spent.cached_tokens ?? 0;
        if (out) {
          writeWaiting(waiting(t), out.text);
          Object.assign(t, { state: 'waiting', no_verdict: 0, ...out.facts });
        } else if (t.tries >= MOST_TRIES) Object.assign(t, { state: 'no_verdict', no_verdict: 1, ...turn.nothing(c.answers) });
      } catch (err) {
        throw err instanceof Shown ? new Shown(`${label(version)}, case ${c.n}: ${err.message}`) : err;
      } finally {
        await board?.close();
        note.drop(dir);
      }
    };

    // The scorer isn't told which version it reads, nor that there are any.
    const score = async ({ c }, t) => {
      for (let tries = 1; ; tries++) {
        const dir = note.folder();
        try {
          await turn.lay(dir, { given: c.given, bundle: c.bundle, answers: c.answers, text: fs.readFileSync(waiting(t), 'utf8') });
          put(dir, Object.entries(scorer.spec.limits.files ?? {}).map(([name, text]) => ({ path: name, text })));
          const command = limitedCommand(scorer.spec, 'run', { prompt: turn.question, dir, closed: [folder, codeDir, outDir] });
          let pid;
          const from = Date.now();
          const most = Math.min(opts.turnMinutes, left());
          const out = await lock.closed(() => runCli(command, { cwd: dir, timeoutMs: most * 60_000, signal, started: (p) => note.started((pid = p)) }));
          if (pid) note.ended(pid);
          const { text, error, usage } = parseOutput(scorer.spec, out.stdout);
          const minutes = Math.max(0, Date.now() - from - (out.slept ?? 0)) / 60_000;
          spend(minutes, usage && usage.input_tokens + usage.output_tokens, true);
          const scores = turn.count(text, c.answers);
          if (scores) {
            Object.assign(t, { state: 'scored', ...scores });
            fs.rmSync(waiting(t), { force: true });
            return;
          }
          if (signal.aborted) return (stopped ??= 'stopped');
          if (out.timedOut && most < opts.turnMinutes) return (stopped ??= 'limit');
          const why = out.timedOut || (out.code === 0 && !error) ? null : await awayBecause(scorer, `${troubleIn(scorer.spec, out.stdout)}\n${out.stderr}`);
          if (why) return away.set(SCORER, why);
          if (tries >= MOST_TRIES) return troubled.add(t);
          if (left() <= 0) return;
        } finally {
          note.drop(dir);
        }
      }
    };

    // Everything that can go on does, and each step is saved at once.
    while (!stopped) {
      if (signal.aborted) stopped = 'stopped';
      else if (left() <= 0) stopped = 'limit';
      if (stopped) break;
      const next = open().find((x) => {
        const t = entryOf(x);
        return t.state === 'waiting' ? !away.has(SCORER) && !troubled.has(t) : !away.has(x.seat.name);
      });
      if (!next) break;
      const t = entryOf(next);
      try {
        await (t.state === 'waiting' ? score : take)(next, t);
      } finally {
        save();
      }
      if (over(t)) log(`${todo.length - open().length} of ${todo.length} done, ${number(state.spent.minutes)} minutes`);
    }
    save();
    if (!open().length) return { state, file, stopped: null };
    const reasons = {
      limit: `it reached its limit of ${number(opts.maxMinutes)} minutes. With a higher one (--max-minutes) it goes on`,
      stopped: 'it was stopped',
    };
    const names = [...away].map(([who, why]) => `${who === SCORER ? `${scorer.name}, which scores,` : who} ${AWAY[why]}`);
    if (troubled.size) names.push(`${scorer.name} gave no usable score for ${troubled.size} review${troubled.size === 1 ? '' : 's'}`);
    return { state, file, stopped: reasons[stopped] ?? names.join(', and ') };
  } finally {
    note.end();
  }
}

function writeWaiting(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, text, { mode: 0o600 });
}

// The real folder of cases, when it can be one.
function openFolder(given) {
  if (!fs.statSync(given, { throwIfNoEntry: false })?.isDirectory()) throw new Shown('There is no such folder of cases.');
  const folder = fs.realpathSync(given);
  if (checkoutAround(folder)) throw new Shown('That folder of cases is inside a git checkout, where whoever works on that repo finds it. Keep the cases outside any.');
  return folder;
}

// ------------------------------------------------------------------ the command

const WITH_VALUE = { '--cases': 'cases', '--versions': 'versions', '--agents': 'agents', '--scorer': 'scorer', '--agents-file': 'agentsFile', '--out': 'out', '--turn': 'turn' };
const NUMBERS = { '--runs': ['runs', 2, true], '--max-minutes': ['maxMinutes', 0, false], '--turn-minutes': ['turnMinutes', 0.05, false] };

export function parseExamArgs(argv = process.argv.slice(2), env = process.env) {
  const opts = { cases: '', versions: '', agents: '', scorer: '', agentsFile: env.KANBAN_AGENTS ?? '', out: path.join(os.homedir(), '.cache', 'ai-kanban', 'exam'), turn: 'review', runs: 3, maxMinutes: 120, turnMinutes: 30, check: false, compare: false, help: false, files: [] };
  // Without "--" before them, npm keeps the options for itself.
  const kept = Object.keys({ ...WITH_VALUE, ...NUMBERS, '--compare': 1, '--check': 1 }).filter((o) => env[`npm_config_${o.slice(2).replaceAll('-', '_')}`] !== undefined);
  if (kept.length) throw new Shown(`Nothing was done, because npm kept ${kept.join(', ')} for itself. Put "--" before the options: npm run exam -- --cases …`);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const next = argv[++i];
      if (!next || next.startsWith('--')) throw new Shown(`${arg} needs a value (npm run exam -- --help)`);
      return next;
    };
    if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg === '--check' || arg === '--compare') opts[arg.slice(2)] = true;
    else if (WITH_VALUE[arg]) opts[WITH_VALUE[arg]] = value();
    else if (NUMBERS[arg]) {
      const [name, least, whole] = NUMBERS[arg];
      const n = Number(value());
      if (!Number.isFinite(n) || n < least || (whole && !Number.isInteger(n))) throw new Shown(`${arg} needs a ${whole ? 'whole ' : ''}number of at least ${least}.${arg === '--runs' ? ' One run has no spread, so nobody could tell a difference from chance.' : ''}`);
      opts[name] = n;
    } else if (arg.startsWith('-')) throw new Shown(unknownOption(arg, 'npm run exam'));
    else opts.files.push(arg);
  }
  if (!Object.hasOwn(TURNS, opts.turn)) throw new Shown(`There is no exam for "${opts.turn}". There is one for: ${Object.keys(TURNS).join(', ')}.`);
  if (opts.files.length && !opts.compare) throw new Shown(`What is ${opts.files[0]} for? (npm run exam -- --help)`);
  return opts;
}

const USAGE = `Scores versions of the project lead on the same frozen cases.

  npm run exam -- --cases <folder> --versions <a,b> --agents <list> --scorer <agent> [options]

  --cases <folder>       The cases, one folder each: repo.bundle, case.json and answers.json. Outside any git checkout
  --versions <a,b>       Two or more commits, branches or tags of this repo. The others are compared with the first
  --agents <list>        Who takes the exam, such as claude:opus. Each of them does every case with every version
  --scorer <agent>       Who compares the answers with the known faults, better one that doesn't take the exam
  --runs <n>             How often each version does all cases (default: 3, at least 2)
  --max-minutes <n>      Minutes of agents for the whole exam, with those of earlier starts (default: 120)
  --turn-minutes <n>     Minutes one turn may take (default: 30)
  --turn <kind>          Which turn of the lead (${Object.keys(TURNS).join(', ')})
  --out <folder>         Where the scores are saved (default: ~/.cache/ai-kanban/exam)
  --agents-file <file>   Agents of your own (default: $KANBAN_AGENTS, then agents.json in this repo)

  npm run exam -- --cases <folder> --check          Are the cases whole? How many there are, and their hash
  npm run exam -- --compare <scores> <scores>       Puts saved scores next to each other, if they are from the same exam

The same command goes on where an exam stopped. It ends with 0 when all is scored, and with 3 when something is still to do.`;

async function main() {
  outliveReader();
  const opts = parseExamArgs();
  if (opts.help) return console.log(USAGE);
  const turn = TURNS[opts.turn];
  if (opts.compare) {
    if (opts.files.length < 2) throw new Shown('Name two files with scores: --compare a.json b.json');
    const states = opts.files.map((file) => readJson(file) ?? file);
    const bad = states.find((s) => !s.scoring || !s.result);
    if (bad) throw new Shown(`${typeof bad === 'string' ? bad : 'One of them'} has no scores of an exam.`);
    const both = compare(states);
    return console.log(report(both, TURNS[both.turn] ?? turn));
  }
  if (!opts.cases) throw new Shown(USAGE);
  if (opts.check) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-kanban-work-'));
    try {
      const cases = readCases(openFolder(path.resolve(opts.cases)), turn);
      for (const c of cases.list) await inCase(c.n, () => turn.placeRepo(c.bundle, c.given, path.join(dir, String(c.n)), 'work'));
      return console.log(`${inAll({ count: cases.list.length, faults: cases.faults })}. Cases without a fault: ${cases.list.filter((c) => !c.answers.length).length}. Their hash is ${cases.hash}.`);
    } finally {
      remove(dir);
    }
  }
  const stop = new AbortController();
  onStop(['SIGINT', 'SIGTERM', 'SIGHUP'], (_, again) => {
    console.log(again ? 'Still ending what runs…' : 'Stopping. What is done is kept.');
    stop.abort();
  });
  const { state, file, stopped } = await runExam(opts, { signal: stop.signal });
  console.log(`\n${report(state, turn)}`);
  console.log(`\nThis exam used ${number(state.spent.minutes)} minutes of agents, ${number(state.spent.scoring_minutes)} of them to score, and ${number(state.spent.tokens)} tokens. Saved in ${file}`);
  if (!stopped) return;
  console.log(`\nIt isn't complete: ${stopped}. The same command goes on from here.`);
  process.exitCode = 3;
}

// Only words of this program are shown. Anything else could quote a case, so of that it says no more than where it happened.
export function shown(err) {
  if (err instanceof Shown) return err.message;
  const at = String(err?.stack ?? '').split('\n').map((l) => /\/((?:scripts|src)\/[\w./-]+:\d+)/.exec(l)?.[1]).find(Boolean);
  return `The exam failed by itself (${err?.code ?? err?.name ?? 'unknown'}${at ? ` at ${at}` : ''}). What it said isn't shown, because it could quote a case. What is done is kept.`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const fail = (err) => {
    console.error(shown(err));
    process.exit(1);
  };
  process.on('uncaughtException', fail); // Node would print the whole error.
  main().catch(fail);
}
