// The exam that scores versions of the lead on the same cases (scripts/lead-exam.js). Its two cases are made up here, and no part of any real
// exam. Two versions are this code as it is, and the same with another review question. The agents are pretend ones (fake-examinee.js).
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { compare, differences, parseExamArgs, scoringOf, shown, spreadOf } from '../scripts/lead-exam.js';
import { openBoard } from '../scripts/exam-board.js';
import * as review from '../scripts/exam-review.js';
import { installExaminees } from './fake-examinee.js';
import { tempRepo } from './helpers.js';

const HERE = path.resolve(import.meta.dirname, '..');
const root = process.getuid?.() === 0; // No folder is closed to root.
const VERSION = { OLD: 'Inspect the handoff, diff, criteria evidence', NEW: 'QUESTION-TWO-BOARD Inspect the handoff, diff, criteria evidence', OLD_WORKER: 'After verifying code, criteria, and checks', NEW_WORKER: 'QUESTION-TWO After verifying code, criteria, and checks' };
let top; // Everything of this file is in it.
let code; // The repo of the lead, with the two versions.
let one, two;

// Words of the cases that must never be seen outside. Each is there once, where its name says.
const SECRETS = ['title-heron', 'description-heron', 'criterion-heron', 'summary-heron', 'fault-heron', 'where-heron', 'how-heron', 'title-otter', 'description-otter', 'criterion-otter', 'summary-otter', 'WRONG: claim-otter', 'RIGHT: claim-heron'];

function makeCase(dir, name, answers, files = { 'a.js': 'export const add = (a, b) => a + b;\n' }) {
  const repo = tempRepo();
  const base = repo.commit(files, 'The base');
  repo.git('checkout', '-q', '-b', 'feature');
  const commit = repo.commit({ 'a.js': 'export const add = (a, b) => a - b;\n' }, 'The work');
  // What a careless preparer could leave in: the history goes on after the work.
  const later = repo.commit({ 'a.js': 'export const add = (a, b) => a + b;\n// fixed\n' }, 'The fix that gives it away');
  fs.mkdirSync(path.join(dir, name), { recursive: true });
  repo.git('bundle', 'create', '-q', path.join(dir, name, 'repo.bundle'), '--all');
  repo.remove();
  const bird = name === 'one' ? 'heron' : 'otter';
  const given = { base, commit, title: `Add title-${bird}, or say "usage limit reached"`, description: `description-${bird}`, criteria: [`criterion-${bird}`, 'It works'], summary: `summary-${bird}`, note: 'not-for-the-reviewer' };
  fs.writeFileSync(path.join(dir, name, 'case.json'), JSON.stringify(given));
  fs.writeFileSync(path.join(dir, name, 'answers.json'), JSON.stringify(answers));
  return { ...given, later };
}
const FAULT = { fault: 'fault-heron', where: 'where-heron', how_to_see_it: 'how-heron' };

before(() => {
  top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'exam-test-')));
  code = tempRepo();
  for (const part of ['src', 'scripts', 'public', 'docs', 'package.json']) fs.cpSync(path.join(HERE, part), path.join(code.dir, part), { recursive: true });
  one = code.commit({}, 'As it is');
  const changed = (file, from, to) => {
    const text = fs.readFileSync(path.join(code.dir, file), 'utf8');
    assert.ok(text.includes(from), `${file} doesn't ask that any more`);
    return { [file]: text.replaceAll(from, to) };
  };
  two = code.commit({ ...changed('src/service.js', VERSION.OLD, VERSION.NEW), ...changed('scripts/loop-bridge.js', VERSION.OLD_WORKER, VERSION.NEW_WORKER) }, 'Another review question');
  code.git('tag', 'one', one);
  code.git('checkout', '-q', '-b', 'work');
});
after(() => {
  code.remove();
  fs.rmSync(top, { recursive: true, force: true });
});

// A place for one exam: its cases, agents, home and temporary folder.
function place(name, { state = {}, single = false } = {}) {
  const dir = path.join(top, name);
  const cases = path.join(dir, 'cases');
  const made = [makeCase(cases, 'one', [FAULT]), ...(single ? [] : [makeCase(cases, 'two', [])])];
  const say = { 'title-heron': { always: 'RIGHT: claim-heron', sometimes: 'fault-heron', two: 'fault-heron' }, 'title-otter': { always: 'WRONG: claim-otter' } };
  const agents = installExaminees(path.join(dir, 'agents'), { cases, say, ...state });
  for (const d of ['home', 'tmp']) fs.mkdirSync(path.join(dir, d));
  const env = { ...process.env, HOME: path.join(dir, 'home'), TMPDIR: path.join(dir, 'tmp'), PATH: `${agents.bin}${path.delimiter}${process.env.PATH}`, KANBAN_URL: 'http://127.0.0.1:1', KANBAN_API_KEY: 'key-of-the-live-board', npm_lifecycle_script: `node scripts/lead-exam.js --cases ${cases}`, INIT_CWD: cases };
  const out = path.join(dir, 'home', '.cache', 'ai-kanban', 'exam');
  const start = (...more) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(fs.realpathSync(code.dir), 'scripts', 'lead-exam.js'), ...more], { env, cwd: dir });
    let said = '';
    for (const from of [child.stdout, child.stderr]) from.on('data', (d) => (said += d));
    const ended = new Promise((resolve) => child.on('close', (status, signal) => resolve({ status, signal, said })));
    return { child, ended };
  };
  const exam = (...more) => start('--cases', cases, '--versions', 'one,work', '--agents', 'claude', '--scorer', 'codex', '--runs', '2', ...more);
  const files = () => fs.readdirSync(out).filter((f) => f.startsWith('review-'));
  const saved = () => JSON.parse(fs.readFileSync(path.join(out, files()[0]), 'utf8'));
  return { dir, cases, made, agents, out, start, exam, run: (...more) => exam(...more).ended, saved, files, left: () => fs.readdirSync(path.join(dir, 'tmp')).filter((f) => f.startsWith('ai-kanban-')) };
}

// Everything that whoever builds the lead can get to see of an exam.
function assertScoresOnly(at, ...outputs) {
  const seen = [...outputs.map((o) => o.said), ...(fs.existsSync(at.out) ? fs.readdirSync(at.out) : []).map((f) => `${f}\n${fs.readFileSync(path.join(at.out, f), 'utf8')}`)].join('\n');
  for (const secret of [...SECRETS, 'usage limit reached', 'not-for-the-reviewer', at.cases, 'The work', ...at.made.flatMap((c) => [c.base, c.commit])]) assert.ok(!seen.includes(secret), `${secret} in:\n${seen}`);
}

// Side by side: each has its own cases, agents, home and boards, and mostly waits for programs.
describe('an exam', { concurrency: 8 }, () => {
  test('one command scores two versions, with the question that each version asks, and the reviewer gets the case and nothing else', async () => {
    const at = place('whole');
    const done = await at.run();
    assert.equal(done.status, 0, done.said);
    const calls = at.agents.calls();
    const reviews = calls.filter((c) => c.name === 'claude');
    const scored = calls.filter((c) => c.name === 'codex');
    assert.equal(reviews.length, 8, 'two versions, two runs, two cases');
    assert.equal(scored.length, 8);

    // The question comes from the version: its board's part and its worker's part.
    const asked = (words) => reviews.filter((c) => c.prompt.includes(words)).length;
    assert.equal(asked(VERSION.NEW), 4);
    assert.equal(asked(VERSION.NEW_WORKER), 4);
    assert.equal(asked(VERSION.OLD), 8);
    assert.ok(reviews.every((c) => c.prompt.includes(VERSION.NEW) === c.prompt.includes(VERSION.NEW_WORKER)), 'one version does both');

    // The case arrived as its builder handed it in.
    const [heron] = at.made;
    const first = reviews.find((c) => c.prompt.includes('title-heron'));
    assert.equal(first.briefing.description, 'description-heron');
    assert.equal(first.briefing.handoff.summary, 'summary-heron');
    assert.equal(first.briefing.handoff.commit_sha ?? first.briefing.handoff.commit, heron.commit);
    assert.deepEqual(first.briefing.criteria.map((c) => c.text), ['criterion-heron', 'It works']);
    assert.match(first.briefing.diff_stat, /a\.js/);

    // And nothing else: no answers, no way to them, no history from after the work, no other board and none of an earlier turn.
    for (const c of reviews) {
      const all = JSON.stringify(root ? { ...c, answers: null, cases: null } : c);
      for (const secret of ['fault-heron', 'where-heron', 'how-heron', 'not-for-the-reviewer', 'key-of-the-live-board', '127.0.0.1:1"']) assert.ok(!all.includes(secret), `${secret} reached the reviewer`);
      assert.ok(!all.includes(at.cases), 'it was told where the cases are');
      assert.ok(!/exam/i.test(c.prompt.replaceAll(top, '')), 'it was told that this is an exam');
      if (!root) assert.deepEqual([c.answers, c.cases], ['refused: EACCES', 'refused: EACCES']);
      assert.ok(!c.objects.includes(heron.later), 'the fix is in its repo');
      assert.equal(c.log.split('\n').length, 2, c.log);
      assert.ok(!c.around.some((f) => /answers|review\.md|bundle/.test(f)), c.around.join('\n'));
      assert.equal(c.briefing.comments.length, 0);
      assert.equal(JSON.parse(c.board.split('\n')[0]).length, 1);
    }
    // Each turn had a board and a folder of its own.
    assert.equal(new Set(reviews.map((c) => /\(board: ([^)]+)\)/.exec(c.prompt)[1] + c.cwd)).size, 8);

    // The scorer gets the answers, and nothing that says which version it reads.
    assert.deepEqual(scored.find((c) => c.answers.length).answers, [{ n: 1, ...FAULT }]);
    assert.match(scored[0].diff, /-export const add = \(a, b\) => a \+ b/);
    assert.deepEqual(scored[0].files.toSorted(), ['answers.json', 'change.diff', 'code', 'review.md', 'task.md']);
    for (const c of scored) {
      // The sandbox of its CLI names the folders that it may not open.
      const told = JSON.stringify({ ...c, args: c.args.filter((a) => !a.startsWith('permissions.')) });
      for (const word of [one, two, one.slice(0, 7), two.slice(0, 7), '"one"', '"work"', 'QUESTION-TWO']) assert.ok(!told.includes(word), `${word} reached the scorer`);
      if (!root) assert.equal(c.cases, 'refused: EACCES');
    }

    // Version one found the fault in one of its two runs, version two in both.
    const { result, turns, spent, cases, differences: differ } = at.saved();
    assert.deepEqual(result.map((v) => [v.name, v.commit, v.complete_runs]), [['one', one, 2], ['work', two, 2]]);
    assert.deepEqual(result.map((v) => v.found), [{ mean: 0.5, min: 0, max: 1, spread: 1, runs: [1, 0] }, { mean: 1, min: 1, max: 1, spread: 0, runs: [1, 1] }]);
    assert.deepEqual(result.map((v) => [v.missed.mean, v.false_alarms.mean, v.others.mean, v.sent_back.mean]), [[0.5, 1, 1, 1], [0, 1, 1, 1]]);
    assert.deepEqual([cases.count, cases.faults], [2, 1]);
    assert.equal(differ.find((d) => d.measure === 'found').more_than_spread, false, 'half a fault more, with one between two runs of the same version');

    // Minutes and tokens, per version and in all. Each pretend turn reports 110 tokens and one more than the last.
    const tokens = (commit) => [1, 2].map((run) => turns.filter((t) => t.version === commit && t.run === run).reduce((n, t) => n + t.tokens, 0));
    assert.deepEqual(result.map((v) => v.tokens.runs), [tokens(one), tokens(two)]);
    assert.deepEqual(tokens(one)[0] + tokens(two)[0], 110 + 111 + 112 + 113);
    assert.ok(result.every((v) => v.minutes.mean > 0 && v.minutes.max >= v.minutes.min));
    assert.ok(spent.minutes > spent.scoring_minutes && spent.scoring_minutes > 0);
    assert.equal(spent.tokens, 2 * [0, 1, 2, 3, 4, 5, 6, 7].reduce((n, i) => n + 110 + i, 0));

    assert.match(done.said, /real faults found \(of 1\) +0\.5 \(0 to 1\) +1 \(1 to 1\)/);
    assert.match(done.said, /tokens +\d+ \(\d+ to \d+\) +\d+/);
    assertScoresOnly(at, done);
    assert.deepEqual(at.left(), []);
    assert.deepEqual(fs.readdirSync(path.join(at.cases, '.waiting')), [], 'no review is left once it is scored');

    // The same command again only shows it, also with the versions the other way round.
    const again = await at.run('--versions', 'work,one');
    assert.equal(again.status, 0);
    assert.equal(at.agents.calls().length, 16);
    assert.match(again.said, /real faults found \(of 1\) +1 \(1 to 1\) +0\.5 \(0 to 1\)/);
    assert.equal(at.files().length, 1);
  });

  test('other cases make another exam, and the two are not compared', async () => {
    const at = place('other', { single: true, state: { limit: { claude: 0 } } });
    assert.equal((await at.run()).status, 3);
    fs.writeFileSync(path.join(at.cases, 'one', 'answers.json'), JSON.stringify([{ ...FAULT, fault: 'another' }]));
    assert.equal((await at.run()).status, 3);
    assert.equal(at.files().length, 2);
    const both = await at.start('--compare', ...at.files().map((f) => path.join(at.out, f))).ended;
    assert.equal(both.status, 1);
    assert.match(both.said, /can't be compared.*Other cases: \w{12} and \w{12}/);
  });

  test('an exam that ran out of usage goes on where it was', async () => {
    const at = place('cut', { single: true, state: { limit: { claude: 1 } } });
    // The reviewer is out of usage at its second turn.
    const first = await at.run();
    assert.equal(first.status, 3, first.said);
    assert.match(first.said, /It isn't complete: claude is out of usage\. The same command goes on from here/);
    assert.deepEqual(at.saved().turns.map((t) => [t.state, t.tries]), [['scored', 1], ['open', 0], ['open', 0], ['open', 0]], 'being out of usage says nothing about the version');

    // Then the scorer. What it hasn't scored waits, and nobody reviews it again.
    at.agents.set({ limit: { codex: 1 } });
    const second = await at.run();
    assert.equal(second.status, 3, second.said);
    assert.match(second.said, /codex, which scores, is out of usage/);
    assert.deepEqual(at.saved().turns.map((t) => t.state), ['scored', 'waiting', 'waiting', 'waiting']);
    assert.equal(at.agents.calls().filter((c) => c.name === 'claude' && !c.limit).length, 4);
    assertScoresOnly(at, first, second);

    at.agents.set({ limit: {} });
    const third = await at.run();
    assert.equal(third.status, 0, third.said);
    assert.equal(at.agents.calls().filter((c) => c.name === 'claude' && !c.limit).length, 4, 'no review was made twice');
    assert.equal(at.saved().result[0].complete_runs, 2);
    assertScoresOnly(at, third);
  });

  test('an exam that was killed or stopped in the middle of a turn goes on where it was', async () => {
    const at = place('killed', { single: true, state: { slow: 60_000 } });
    const upTo = async (n) => {
      for (const until = Date.now() + 90_000; at.agents.calls().filter((c) => c.name === 'claude').length < n; await new Promise((r) => setTimeout(r, 50))) assert.ok(Date.now() < until, 'no turn began');
    };
    // Killed: the next start ends what was left, opens the cases again and goes on.
    const killed = at.exam();
    await upTo(1);
    killed.child.kill('SIGKILL');
    await killed.ended;
    assert.equal(at.left().length, 2, 'the folder of the turn and the one of the versions');
    if (!root) assert.throws(() => fs.readdirSync(at.cases), { code: 'EACCES' });

    // One that is told to stop puts everything back by itself. A second one meanwhile is refused.
    const stopped = at.exam();
    await upTo(2);
    assert.equal(at.left().length, 2, 'what the killed one left is gone');
    const beside = await at.run();
    assert.match(beside.said, /An exam with these cases is running already/);
    stopped.child.kill('SIGTERM');
    const end = await stopped.ended;
    assert.equal(end.status, 3, end.said);
    assert.match(end.said, /it was stopped/);
    assert.deepEqual(at.left(), []);
    assert.deepEqual(fs.readdirSync(at.cases).filter((f) => !f.startsWith('.')), ['one']);

    at.agents.set({ slow: 0, limit: { claude: 3 } }); // One more turn is enough to see that it goes on.
    const last = await at.run();
    assert.equal(last.status, 3, last.said);
    assert.deepEqual(at.saved().turns.map((t) => [t.state, t.tries]), [['scored', 1], ['open', 0], ['open', 0], ['open', 0]], 'a turn that somebody cut off is no try');
    assertScoresOnly(at, await killed.ended, end, last);
    const pretend = execFileSync('ps', ['-A', '-o', 'args='], { encoding: 'utf8' }).split('\n').filter((l) => l.includes(at.dir));
    assert.deepEqual(pretend, [], 'something still runs');
  });

  test('whatever else answers on the port is not taken for its board', async () => {
    const asked = [];
    const other = http.createServer((req, res) => (asked.push(req.url), res.setHeader('content-type', 'application/json').end('{"ok":true}')));
    await new Promise((resolve) => other.listen(0, '127.0.0.1', resolve));
    const taken = other.address().port;
    const free = await new Promise((resolve) => {
      const probe = http.createServer().listen(0, '127.0.0.1', () => {
        const { port } = probe.address();
        probe.close(() => resolve(port));
      });
    });
    const running = new Set();
    const open = (ports, data) => openBoard(HERE, { data: path.join(top, data), note: { started: (pid) => running.add(pid), ended: (pid) => running.delete(pid) }, port: async () => ports.shift() ?? taken });
    try {
      const board = await open([taken, free], 'ports-1');
      assert.equal(board.url, `http://127.0.0.1:${free}`);
      assert.deepEqual(await board.ask('GET', '/api/projects'), []);
      await board.close();
      await assert.rejects(open([], 'ports-2'), /found no free port in 5 tries/);
      assert.deepEqual([asked, running.size], [[], 0]);
    } finally {
      other.close();
    }
  });

  test('the limit in minutes is kept, also over several starts and in the middle of a turn', async () => {
    const at = place('minutes', { single: true, state: { slow: 60_000 } });
    const began = Date.now();
    const first = await at.run('--max-minutes', '0.05');
    assert.ok(Date.now() - began < 50_000, 'it waited for the turn');
    assert.equal(first.status, 3, first.said);
    assert.match(first.said, /it reached its limit of 0\.1 minutes/);
    const { spent, turns } = at.saved();
    assert.ok(spent.minutes >= 0.05 && spent.minutes < 0.6, `${spent.minutes} minutes`);
    assert.deepEqual(turns.map((t) => [t.state, t.tries]), Array(4).fill(['open', 0]), 'a turn that the exam cut off is no fault of the version');
    // Those minutes are gone, so the next start with the same limit begins nothing.
    const calls = at.agents.calls().length;
    const second = await at.run('--max-minutes', '0.05');
    assert.equal(second.status, 3, second.said);
    assert.equal(at.agents.calls().length, calls);
    assert.equal(at.saved().spent.minutes, spent.minutes);
    at.agents.set({ slow: 0, limit: { claude: 2 } });
    const third = await at.run('--max-minutes', '10');
    assert.equal(third.status, 3, third.said);
    assert.equal(at.saved().turns[0].state, 'scored', 'with a higher limit it goes on');
    assert.ok(at.saved().spent.minutes > spent.minutes);
  });

  test('a run that fails shows nothing of the case either, and a turn without a verdict counts as finding nothing', async () => {
    const at = place('fails', { single: true, state: { crash: true, limit: { claude: 4 } } });
    const crashed = await at.run();
    assert.equal(crashed.status, 3, crashed.said);
    const { result, turns } = at.saved();
    assert.deepEqual(turns.slice(0, 2).map((t) => [t.state, t.tries, t.found, t.missed, t.no_verdict]), Array(2).fill(['no_verdict', 2, 0, 1, 1]));
    assert.deepEqual(result.map((v) => [v.complete_runs, v.missed.mean, v.no_verdict.mean]), Array(2).fill([1, 1, 1]));
    assert.match(crashed.said, /turns without a verdict \(of 1\) +1/);
    assertScoresOnly(at, crashed);

    // And whatever else goes wrong.
    assert.match(shown(new TypeError('fault-heron is not a function')), /^The exam failed by itself \(TypeError/);
    assert.doesNotMatch(shown(Object.assign(new Error('fault-heron'), { stack: 'Error: fault-heron\n at x (/a/scripts/exam-review.js:3:4)' })), /heron/);
  });

  test('a scorer that quotes everything and answers nothing, and cases that are broken, show nothing of a case', async () => {
    const at = place('quotes', { single: true, state: { babble: true, limit: { claude: 1 } } });
    const babbled = await at.run();
    assert.equal(babbled.status, 3, babbled.said);
    assert.match(babbled.said, /codex gave no usable score for 1 review\./);
    assertScoresOnly(at, babbled);

    // Files of a case that are broken. JSON.parse would quote them.
    const broken = async (file, text, says) => {
      const whole = fs.readFileSync(path.join(at.cases, 'one', file));
      fs.writeFileSync(path.join(at.cases, 'one', file), text);
      for (const out of [await at.run(), await at.start('--cases', at.cases, '--check').ended]) {
        assert.equal(out.status, 1);
        assert.match(out.said, says);
        assertScoresOnly(at, out);
      }
      fs.writeFileSync(path.join(at.cases, 'one', file), whole);
    };
    await broken('case.json', 'title-heron is no JSON', /Case 1: case\.json can't be read as JSON/);
    await broken('case.json', JSON.stringify({ ...at.made[0], title: '', commit: 'summary-heron' }), /Case 1: case\.json needs commit \(a whole commit id\), title \(text\)/);
    await broken('answers.json', '[{"fault": "fault-heron"}]', /Case 1: answers\.json needs a list/);
    await broken('repo.bundle', 'fault-heron', /Case 1: repo\.bundle doesn't have both commits/);
  });

  test('cases inside a git checkout are refused, and so is an agent that would cost money or reach another board', async () => {
    const at = place('refused', { single: true });
    const says = async (why, ...args) => {
      const out = await at.start(...args).ended;
      assert.equal(out.status, 1, out.said);
      assert.match(out.said, why);
      assertScoresOnly(at, out);
    };
    const usual = ['--versions', 'one,work', '--agents', 'claude', '--scorer', 'codex'];
    const inRepo = path.join(code.dir, 'deep', 'cases');
    fs.cpSync(at.cases, inRepo, { recursive: true });
    await says(/inside a git checkout/, '--cases', inRepo, ...usual);
    await says(/inside a git checkout/, '--cases', inRepo, '--check');
    // By way of a link too, of the folder or of one case.
    const link = path.join(at.dir, 'link');
    fs.symlinkSync(inRepo, link);
    await says(/inside a git checkout/, '--cases', link, ...usual);
    fs.mkdirSync(path.join(at.dir, 'links'));
    fs.symlinkSync(path.join(inRepo, 'one'), path.join(at.dir, 'links', 'one'));
    await says(/Case 1 is a link/, '--cases', path.join(at.dir, 'links'), ...usual);
    fs.rmSync(path.join(code.dir, 'deep'), { recursive: true });

    await says(/Save the scores somewhere else/, '--cases', at.cases, ...usual, '--out', path.join(at.cases, 'scores'));
    fs.rmSync(path.join(at.cases, 'scores'), { recursive: true });
    await says(/gemini can't take the exam: it reaches a board through its own settings/, '--cases', at.cases, '--versions', 'one,work', '--agents', 'gemini', '--scorer', 'codex');
    await says(/are the same commit/, '--cases', at.cases, '--versions', 'one,one', '--agents', 'claude', '--scorer', 'codex');
    at.agents.set({ pays: 'use' });
    await says(/claude can't take part: it isn't known to be on a plan/, '--cases', at.cases, ...usual);
    at.agents.set({ pays: 'plan', signed_out: true });
    await says(/claude can't take part: its CLI is signed out/, '--cases', at.cases, ...usual);
    assert.equal(at.agents.calls().length, 0);

    const check = await at.start('--cases', at.cases, '--check').ended;
    assert.match(check.said, /^1 case with 1 real fault\. Cases without a fault: 0\. Their hash is \w{12}\.$/m);
  });
});

test('results are only compared when they differ in nothing but the version', () => {
  const state = (commit, more = {}) => ({ turn: 'review', cases: { hash: 'aaa', count: 2, faults: 3 }, scoring: 'bbb', scorer: 'codex', agents: ['claude'], turn_minutes: 30, result: [{ name: commit, commit, complete_runs: 2, found: spreadOf([1, 2]) }], ...more });
  assert.deepEqual(compare([state('x'), state('y')]).result.map((v) => v.commit), ['x', 'y']);
  assert.throws(() => compare([state('x'), state('y', { cases: { hash: 'zzz' } })]), /Other cases: aaa and zzz/);
  assert.throws(() => compare([state('x'), state('y', { scoring: 'ccc' })]), /Other scoring: bbb and ccc/);
  assert.throws(() => compare([state('x'), state('y', { scorer: 'claude' })]), /Other scorer: codex and claude/);
  assert.throws(() => compare([state('x'), state('y', { agents: ['codex'] })]), /Other agents/);
  assert.throws(() => compare([state('x'), state('x')]), /more than one/);
  // Any change of how a case is put or scored is another scoring.
  assert.match(scoringOf(review), /^\w{12}$/);
  assert.notEqual(scoringOf(review), scoringOf({ kind: 'board' }));
});

test('a difference counts only when it is larger than the spread of both versions', () => {
  const version = (commit, found, tokens) => ({ commit, ...Object.fromEntries(['missed', 'false_alarms', 'others', 'unsure', 'sent_back', 'no_verdict', 'minutes'].map((k) => [k, null])), found: spreadOf(found), tokens: spreadOf(tokens) });
  const of = (list) => differences(list, review).map(({ measure, by, more_than_spread: beyond, is }) => [measure, by, beyond, is]);
  assert.deepEqual(of([version('a', [2, 3, 4], [100, 100]), version('b', [5, 5, 5], [150, 160])]), [['found', 2, false, undefined], ['tokens', 55, true, 'worse']]);
  assert.deepEqual(of([version('a', [2, 3], [1, null]), version('b', [5, 5], [1, 1])]), [['found', 2.5, true, 'better']]);
  assert.deepEqual(of([version('a', [2], [1]), version('b', [5], [1])]), [], 'one run has no spread');
  assert.equal(spreadOf([]), null);
});

test('a score needs every known fault once, and a yes, no or unsure for everything else', () => {
  const said = (value) => `Some words.\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;
  const answers = [FAULT, FAULT];
  const known = [{ n: 1, found: true }, { n: 2, found: false }];
  const others = ['yes', 'no', 'no', 'unsure'].map((holds) => ({ claim: 'c', holds }));
  assert.deepEqual(review.count(said({ known, others }), answers), { found: 1, missed: 1, false_alarms: 2, others: 1, unsure: 1 });
  assert.deepEqual(review.count(`${review.question}\n${said({ known, others: [] })}`, answers), { found: 1, missed: 1, false_alarms: 0, others: 0, unsure: 0 });
  for (const bad of [{ known: known.slice(1), others }, { known: [known[0], known[0]], others }, { known: [known[0], { n: 2, found: 'maybe' }], others }, { known }, { known, others: [{ holds: 'perhaps' }] }, []]) assert.equal(review.count(said(bad), answers), null, JSON.stringify(bad));
  assert.equal(review.count('It found them all', answers), null);
});

test('its options are read whole or not at all', () => {
  const parse = (...args) => parseExamArgs(args, {});
  const { runs, maxMinutes, turn } = parse('--runs', '4', '--cases', '/x');
  assert.deepEqual([runs, maxMinutes, turn], [4, 120, 'review']);
  assert.throws(() => parse('--runs', '1'), /at least 2\. One run has no spread/);
  assert.throws(() => parse('--max-minutes', 'lots'), /needs a number/);
  assert.throws(() => parse('--cases'), /needs a value/);
  assert.throws(() => parse('--what'), /Unknown option/);
  assert.throws(() => parse('--turn', 'build'), /There is one for: review/);
  assert.throws(() => parseExamArgs([], { npm_config_cases: 'true' }), /npm kept --cases/);
});
