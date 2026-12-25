// An agent CLI that asks something before it starts, with nobody there to answer (KB-118).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer, tempRepo } from './helpers.js';
import { findQuestion, loadAgents } from '../scripts/agents.js';
import { codexTrust, trustQuestion } from '../scripts/folder-trust.js';
import { buildKickoffPrompt, entryArgs, agentChain, launchGeminiLoop, parseLaunchArgs } from '../scripts/launch-gemini-loop.js';
import { createScreenWatch, restAfter, superviseChain } from '../scripts/loop-agent-runner.js';
import { outHtml } from '../public/lead.js';

// What the real ones show, as read off a terminal: Codex 0.177.3, Claude Code 2.1.358 and Antigravity 1.5.19.
const CODEX = `  Folder access
  /home/ann/app

  Trust this folder? Codex can read, edit, and run files here, subject to your permission settings. Folder settings can run code
  automatically, even without a model request. Continue only if you trust these files. Your trust decision will be saved.

› 1. Trust and continue
  2. Back to Agent Command Center

  enter continue · esc back · ⌃c quit`;
const CODEX_UPDATE = `  Update available · 0.177.3 → 0.180.0
  Release notes: https://github.com/openai/codex/releases/latest

› 1. Update now (runs \`brew upgrade --cask codex\`)
  2. Skip
  3. Skip until next version

  enter continue · esc skip`;
const CODEX_UNTRUSTED = `  Folder access
  /home/ann/app

  Config, hooks, and exec policies from untrusted folders stay disabled. Trusted project folders can still contribute settings.

› 1. Open restricted
  2. Back to Agent Command Center

  enter continue · esc back · ⌃c quit`;
const CLAUDE = `────────────────
 Trust this folder?

 /home/ann/app

 Files here can run code without asking. Learn more: https://code.claude.com/docs/en/permissions

 ❯ No, exit
   Yes, I trust this folder

 enter to confirm · esc to cancel`;
const AGY = `Accessing workspace:

/home/ann/app

Do you trust the contents of this project?

Antigravity CLI requires permission to read, edit, and execute files here.

> Yes, I trust this folder
  No, exit

  ↑/↓ Navigate · enter Confirm
                                             auto · Gemini Helium · high`;

let s;
let repo;
const homes = [];
before(async () => {
  s = await startServer();
  repo = tempRepo();
  repo.commit({ 'README.md': '# Demo\n', 'src/app.js': 'export const v = 1;\n' }, 'init');
});
after(() => {
  repo.remove();
  for (const dir of homes) fs.rmSync(dir, { recursive: true, force: true });
  return s.close();
});

// A home folder with what the CLIs saved in it: {path: text}.
function home(files) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-home-')));
  homes.push(dir);
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}
const agents = loadAgents({ env: {} });
const asks = (kind, HOME, cwd, env = {}) => trustQuestion(agents[kind], cwd, { env: { ...env, HOME } });

test('the question is found on the screen of each CLI, and nowhere else', () => {
  assert.equal(findQuestion(CODEX), 'Trust this folder?');
  assert.equal(findQuestion(CLAUDE), 'Trust this folder?');
  assert.equal(findQuestion(AGY), 'Do you trust the contents of this project?');
  assert.equal(findQuestion(CODEX_UPDATE), 'Update available · 0.177.3 → 0.180.0');
  assert.match(findQuestion(CODEX_UNTRUSTED), /untrusted folders stay disabled/);
  for (const [why, screen] of [
    ['an agent that writes about it', '• The window asks "Trust this folder?" and waits.\n\n› Ask Codex to do anything\n\n  ? for shortcuts'],
    ['one that has the whole menu in what it wrote', `${CODEX}\n\n• That is what it showed.\n• I will look for it.\n\n› Ask Codex to do anything\n  ? for shortcuts`],
    ['a menu about something else', 'Select a model\n\n❯ 1. Opus\n  2. Sonnet\n\n enter to confirm · esc to cancel'],
    ['nothing', ''],
  ]) assert.equal(findQuestion(screen), null, why);
  // Nor in what the window itself puts in front of an agent.
  assert.equal(findQuestion(buildKickoffPrompt('APP', 'codex', { goal: 'Ship it', replaced: { agent: 'x', reason: 'its CLI needs an answer from the user first' } })), null);
});

test('a CLI that has just started and sits at a question waits for an answer, also with the check for silence off', () => {
  const sec = (n) => n * 1000;
  const watch = createScreenWatch({ quietMs: sec(90), stallMs: 0 });
  assert.equal(watch('starting', sec(0)), null);
  assert.equal(watch(CODEX, sec(15)), null);
  assert.equal(watch(CODEX, sec(90)), null);
  assert.deepEqual(watch(CODEX, sec(105)), { type: 'asking', evidence: 'Trust this folder?' });
  // One that has worked for a while isn't starting.
  const later = createScreenWatch({ quietMs: sec(90), stallMs: 0 });
  for (let t = 0; t <= 600; t += 15) assert.equal(later(`working ${t}`, sec(t)), null);
  assert.equal(later(CODEX, sec(615)), null);
  assert.equal(later(CODEX, sec(7200)), null);
  // It is tried again like one out of usage, less and less often.
  const first = restAfter(null, { why: 'asking' }, sec(90), 0);
  assert.equal(first.delayMs, 30 * 60_000);
  assert.equal(restAfter(first, { why: 'asking' }, sec(90), 0).delayMs, 60 * 60_000);
});

test('which folders are trusted is read as each CLI goes by it', async () => {
  const main = fs.realpathSync(repo.dir);
  const tree = path.join(home({}), 'tree');
  repo.git('worktree', 'add', '-q', '-b', 'side', tree);
  const sub = path.join(main, 'src');
  const other = home({ 'x.txt': '' });
  const where = async (kind, dir, env) => {
    const out = {};
    for (const [name, cwd] of Object.entries({ main, sub, tree, other })) out[name] = (await asks(kind, dir, cwd, env))?.question ?? null;
    return out;
  };

  // Codex: the repo counts for what is in it and for its worktrees. It doesn't ask where there is no git and no settings.
  const Q = 'Trust this folder?';
  assert.deepEqual(await where('codex', home({ '.codex/config.toml': `model = "x"\n\n[projects."${main}"]\ntrust_level = "trusted"\n` })), { main: null, sub: null, tree: null, other: null });
  assert.deepEqual(await where('codex', home({ '.codex/config.toml': `[projects."${path.dirname(main)}"]\ntrust_level = "trusted"\n` })), { main: Q, sub: Q, tree: Q, other: null });
  assert.deepEqual(await where('codex', home({ '.codex/auth.json': '{}' })), { main: Q, sub: Q, tree: Q, other: null }, 'signed in, and never opened in a window');
  assert.deepEqual(await where('codex', home({ '.codex/config.toml': `[projects."${main}"]\ntrust_level = "untrusted"\n` })), { main: 'Open restricted?', sub: 'Open restricted?', tree: 'Open restricted?', other: null });
  assert.equal((await asks('codex', home({ '.codex/config.toml': '' }), tree)).fix, `run codex in ${main} and answer the question yourself`);

  // Claude Code: the folders above count too.
  const A = 'Trust this folder?';
  const claude = (dir, ok = true) => home({ '.claude/settings.json': '{}', '.claude.json': JSON.stringify({ projects: { [dir]: { hasTrustDialogAccepted: ok } } }) });
  assert.deepEqual(await where('claude', claude(main)), { main: null, sub: null, tree: null, other: A });
  assert.deepEqual(await where('claude', claude(path.dirname(main))), { main: null, sub: null, tree: null, other: fs.realpathSync(path.dirname(other)) === path.dirname(main) ? null : A });
  assert.deepEqual(await where('claude', claude(main, false)), { main: A, sub: A, tree: A, other: A });
  assert.equal(await asks('claude', home({}), main, { CLAUDE_CONFIG_DIR: claude(main) }), null, 'its settings are somewhere else');

  // Antigravity: that very folder.
  const G = 'Do you trust the contents of this project?';
  assert.deepEqual(await where('gemini', home({ '.gemini/antigravity-cli/settings.json': JSON.stringify({ trustedWorkspaces: [main] }) })), { main: null, sub: G, tree: G, other: G });

  // A CLI that has never run here, one that can't be read, and one that keeps no such list: nobody can tell.
  for (const kind of ['codex', 'claude', 'gemini', 'opencode']) assert.equal(await asks(kind, home({}), main), null, kind);
  assert.equal(await asks('gemini', home({ '.gemini/antigravity-cli/settings.json': '{ // a comment' }), main), null);
  assert.equal(codexTrust('[projects]\n"/a" = { trust_level = "trusted" }', '/a'), 'unclear');
  assert.equal(codexTrust("[projects.'/a']\n# trust_level = \"untrusted\"\ntrust_level = 'trusted'", '/a'), 'trusted');
  assert.equal(codexTrust('[projects."/a/b"]\ntrust_level = "trusted"\n[projects."/a"]\n[tui]\ntrust_level = "trusted"', '/a'), null);
  assert.throws(() => loadAgents({ file: path.join(home({ 'a.json': JSON.stringify({ agents: { x: { bin: 'a', headless: ['{prompt}'], trust: 'blind' } } }) }), 'a.json') }), /trust must be one of: claude, codex, agy/);
  assert.equal(repo.git('status', '--porcelain'), '');
});

test('the launcher says which agent would ask before anything starts, and what to do', async () => {
  const main = fs.realpathSync(repo.dir);
  const agy = { '.gemini/antigravity-cli/settings.json': JSON.stringify({ trustedWorkspaces: [main] }) };
  const codex = { '.codex/config.toml': `[projects."${main}"]\ntrust_level = "trusted"\n` };
  const launch = async (HOME, ...argv) => {
    const [calls, opened] = [[], []];
    const exec = async (cmd, args) => {
      if (args[0] === 'new-session') opened.push(args.at(-1).match(/'(.+)'/)[1]);
      return { stdout: args[0] === 'new-session' ? '%7 kanban-app-1\n' : 'kanban' };
    };
    const fetchApi = async (_, method, url) => (calls.push(`${method} ${url}`), { status: 'running', goal: 'G', repo_path: main });
    const run = launchGeminiLoop(parseLaunchArgs(['APP', '--goal', 'G', ...argv], {}), { exec, fetchApi, env: { HOME }, platform: 'linux' });
    const out = await run.then((result) => ({ result }), (err) => ({ error: err.message }));
    const configs = opened.map((f) => JSON.parse(fs.readFileSync(f.replace(/\.zsh$/, '.json'), 'utf8')));
    for (const f of opened) for (const file of [f, f.replace(/\.zsh$/, '.json')]) fs.rmSync(file, { force: true });
    return { ...out, calls, opened: opened.length, configs };
  };

  // The one that opens first: nothing is started, on the board or on the screen.
  const refused = await launch(home({ '.gemini/antigravity-cli/settings.json': '{}', ...codex }));
  assert.match(refused.error, /^Gemini would stop at a question before it starts: "Do you trust the contents of this project\?"\. Nothing was started or changed\./);
  assert.ok(refused.error.includes(`run agy in ${main} and answer the question yourself, then launch again`));
  assert.match(refused.error, /it is up to you\. Codex can start now: --cli codex --fallback gemini\. If it doesn't ask any more, leave this check out: --skip-trust-check/);
  assert.deepEqual(refused.calls.filter((c) => !c.startsWith('GET')), []);
  assert.equal(refused.opened, 0);

  // One that takes over later: said, and passed over by the window until somebody has answered.
  const warned = await launch(home({ ...agy, '.codex/config.toml': '' }));
  assert.equal(warned.opened, 1);
  assert.deepEqual(warned.result.fallback.map((f) => f.asks), [{ agent: 'codex', question: 'Trust this folder?', fix: `run codex in ${main} and answer the question yourself` }]);
  assert.equal(warned.configs[0].trustCheck, true);

  const fine = await launch(home({ ...agy, ...codex }));
  assert.equal(fine.opened, 1);
  assert.equal(fine.result.fallback[0].asks, undefined);

  // Left out, and only looked at.
  const skipped = await launch(home({ '.gemini/antigravity-cli/settings.json': '{}' }), '--skip-trust-check');
  assert.equal(skipped.opened, 1);
  assert.equal(skipped.configs[0].trustCheck, false);
  const dry = await launch(home({ '.gemini/antigravity-cli/settings.json': '{}', ...codex }), '--dry-run');
  assert.deepEqual(dry.result.questions.map((q) => q.agent), ['antigravity']);
});

test("Codex isn't let ask about updates in a window", () => {
  const [codex] = agentChain(parseLaunchArgs(['APP', '--cli', 'codex'], {}));
  assert.deepEqual(entryArgs(codex, 'hi'), ['--approve-for-me', '-c', 'check_for_update_on_startup=false', 'hi']);
});

// ------------------------------------------------------------- a window with pretend CLIs

// Each is a program of its own. "asks" keeps the folders it trusts where Claude Code does, waits at its question for as long as it isn't
// answered, and works once it is. "limited" is out of usage, and "works" does a little and ends.
const PRETEND = `
const fs = require('node:fs');
const [how, dir] = [process.env.HOW, process.env.CLAUDE_CONFIG_DIR];
const work = () => { let n = 0; setInterval(() => (++n > 5 ? process.exit(0) : console.log(process.env.NAME + ' working ' + n)), 40); };
if (how === 'limited') { console.log("You've hit your usage limit."); setInterval(() => {}, 1000); }
else if (how === 'asks' && !JSON.parse(fs.readFileSync(dir + '/.claude.json', 'utf8')).projects[process.cwd()]?.hasTrustDialogAccepted) {
  console.log(${JSON.stringify(CLAUDE)});
  process.stdin.on('data', () => {});
  setInterval(() => {}, 1000);
} else work();
`;

function windowOf(project, chain, cfg = {}) {
  const w = { shows: '', ran: [], pids: [] };
  const dir = home({ 'cli.cjs': PRETEND, '.claude.json': JSON.stringify({ projects: {} }) });
  const cwd = fs.realpathSync(repo.dir);
  w.answer = () => fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ projects: { [cwd]: { hasTrustDialogAccepted: true } } }));
  const entries = chain.map(([agent, HOW, more]) => ({ kind: agent, label: agent.toUpperCase(), agent, bin: process.execPath, args: [path.join(dir, 'cli.cjs')], interactive: ['{prompt}'], env: { HOW, NAME: agent, CLAUDE_CONFIG_DIR: dir }, ...more }));
  const deps = {
    log: (line) => (w.shows += `${line}\n`),
    reset: () => {},
    // The window's own timers mustn't keep the test waiting at the end.
    sleep: (ms) => new Promise((r) => setTimeout(r, ms).unref()),
    screen: { read: async () => w.shows, setTitle: async () => {} },
    spawnAgent: (bin, args, { cwd: at, env }) => {
      const child = spawn(bin, args, { cwd: at, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'inherit'] });
      w.ran.push(env.NAME);
      w.pids.push(child.pid);
      child.stdout.on('data', (d) => (w.shows += d));
      return child;
    },
  };
  // stallMinutes 0: the check for silence is off, as on the day this was seen.
  w.done = superviseChain({ project, boardUrl: s.base, apiKey: '', cwd, goal: '', chain: entries, stallMinutes: 0, pollSeconds: 0.05, quietSeconds: 0.4, retryMinutes: 5, trustCheck: true, ...cfg }, deps);
  return w;
}
const loopOf = async (key) => (await s.call('GET', `/api/projects/${key}/loop`)).body;
async function until(what, look) {
  for (const end = Date.now() + 15_000; Date.now() < end; await new Promise((r) => setTimeout(r, 40))) {
    const seen = await look();
    if (seen) return seen;
  }
  throw new Error(`waited 15 s for ${what}`);
}
async function project(key, partner) {
  await s.director('POST', '/api/projects', { key, name: key });
  await s.director('POST', `/api/projects/${key}/loop/start`, { goal: 'Ship it.', participants: ['claude', partner] });
  // As on that day: work that is handed in, and nobody to review it.
  const task = await s.rpc('create_task', { project: key, agent: 'claude', title: 'Build it', status: 'todo', criteria: ['works'] });
  await s.rpc('claim_task', { task: task.key, agent: 'claude' });
  await s.rpc('submit_for_review', { task: task.key, agent: 'claude', summary: 'Built', no_code: true });
}
const waits = async (key) => (await s.rpc('loop_next_turn', { project: key, agent: 'claude' })).reason;
const gone = (pid) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};

test('a CLI that stops at a question loses its seat to one that can work, and the board says why', async () => {
  await project('ASKS', 'asker');
  // Nothing says beforehand that it will ask (no trust): it is noticed once it has.
  const w = windowOf('ASKS', [['asker', 'asks'], ['worker', 'works']]);
  const history = await w.done;
  assert.deepEqual(w.ran, ['asker', 'worker']);
  assert.deepEqual(history.map((h) => [h.agent, h.why]), [['asker', 'asking'], ['worker', undefined]]);
  assert.ok(gone(w.pids[0]), 'the one that waited is ended');
  assert.deepEqual((await loopOf('ASKS')).participants.map((p) => p.agent), ['claude', 'worker']);
  const [swap] = (await s.call('GET', '/api/activity?project=ASKS&limit=50')).body.filter((a) => a.action === 'loop_agent_swapped');
  assert.deepEqual([swap.detail.from, swap.detail.to], ['asker', 'worker']);
  assert.ok(swap.detail.reason.startsWith('it stopped at a question before it started: "Trust this folder?". To put that right: run '), swap.detail.reason);
});

test('one that would ask is never started, and takes over as soon as somebody has answered', async () => {
  await project('PASS', 'limited');
  const w = windowOf('PASS', [['limited', 'limited'], ['asker', 'asks', { trust: 'claude' }]]);
  // Nobody can work: the board says so, with what would help.
  const { out_of_usage: [out] } = await until('the board to say why', async () => ((await loopOf('PASS')).out_of_usage ? loopOf('PASS') : null));
  assert.deepEqual([out.agent, out.why], ['limited', 'usage']);
  assert.match(out.fix, /^run .+ and answer the question yourself, so that asker can take over$/);
  assert.match(await waits('PASS'), /limited is out of usage until about .+ UTC\. To go on sooner: run .+ so that asker can take over\./);
  assert.match(outHtml([out], { fullDate: (d) => d }), /<strong>limited is out of usage until about <time [^>]+>[^<]+<\/time>\.<\/strong> To put that right: run /);
  assert.deepEqual(w.ran, ['limited']);
  assert.equal(w.shows.split('is passed over').length - 1, 1, 'said once');

  w.answer();
  await w.done;
  assert.deepEqual(w.ran, ['limited', 'asker']);
  const loop = await loopOf('PASS');
  assert.deepEqual(loop.participants.map((p) => p.agent), ['claude', 'asker']);
  assert.equal(loop.out_of_usage, undefined);
});

test('one that stops at a question and has nobody to take over keeps its seat, and the board says so until it is answered', async () => {
  await project('ALONE', 'asker');
  const w = windowOf('ALONE', [['asker', 'asks', { trust: 'claude' }]]);
  await until('the board to say why', async () => (await loopOf('ALONE')).out_of_usage);
  assert.match(await waits('ALONE'), /asker stopped at a question before it started, and goes on once somebody has answered it: run .+ and answer the question yourself\./);
  const [said] = (await s.call('GET', '/api/activity?project=ALONE&limit=50')).body.filter((a) => a.action === 'loop_out_of_usage');
  assert.deepEqual([said.detail.why, said.actor], ['asking', 'asker']);
  w.answer();
  await w.done;
  assert.deepEqual(w.ran, ['asker', 'asker']);
  assert.match(w.shows, /asker working 5/);
});

test('with three, the seat goes past the one that would ask, and a loop that ends ends the wait', async () => {
  await project('THREE', 'limited');
  const three = windowOf('THREE', [['limited', 'limited'], ['asker', 'asks', { trust: 'claude' }], ['worker', 'works']]);
  await three.done;
  assert.deepEqual(three.ran, ['limited', 'worker']);

  await project('ENDS', 'limited');
  const ends = windowOf('ENDS', [['limited', 'limited'], ['asker', 'asks', { trust: 'claude' }]]);
  await until('the wait', async () => (await loopOf('ENDS')).out_of_usage);
  await s.director('PATCH', '/api/projects/ENDS/loop', { status: 'stopped' });
  await ends.done;
  assert.deepEqual(ends.ran, ['limited']);
  assert.match(ends.shows, /The ENDS loop is over: LIMITED won't be started/);
});

test('when the other one is still out of usage, the board says why nobody works, and an answer ends the wait', async () => {
  // As on that day: the first is out of usage, and the one that takes over stops at a question that nobody saw coming.
  await project('BOTH', 'limited');
  const w = windowOf('BOTH', [['limited', 'limited'], ['asker', 'asks', { trust: 'claude' }]], { trustCheck: false });
  const loop = await until('the board to say why', async () => ((await loopOf('BOTH')).out_of_usage ? loopOf('BOTH') : null));
  assert.deepEqual(w.ran, ['limited', 'asker']);
  assert.deepEqual(loop.participants.map((p) => p.agent), ['claude', 'limited']);
  const [out] = loop.out_of_usage;
  assert.deepEqual([loop.out_of_usage.length, out.agent, out.why], [1, 'limited', 'usage']);
  const rest = Date.parse(out.until) - Date.now();
  assert.ok(rest > 4 * 60_000 && rest < 5 * 60_000, `its rest, and not the other one's: ${rest} ms`);
  assert.match(out.fix, /^run .+ and answer the question yourself, so that asker can take over$/);
  assert.match(await waits('BOTH'), /review 1 task\(s\).+limited is out of usage until about .+ UTC\. To go on sooner: run .+ so that asker can take over\./);
  assert.match(w.shows, /LIMITED \(limited\) ran out of usage too recently: it gets another try in 5 min \(.+\)\. To go on sooner: run .+ so that asker can take over\./);

  w.answer();
  await w.done;
  assert.deepEqual(w.ran, ['limited', 'asker', 'asker']);
  const later = await loopOf('BOTH');
  assert.deepEqual([later.participants.map((p) => p.agent), later.out_of_usage], [['claude', 'asker'], undefined]);
});

test('the same with a CLI that keeps no list of folders: the board says so, and it gets its next try', async () => {
  await project('BLIND', 'limited');
  const w = windowOf('BLIND', [['limited', 'limited'], ['asker', 'asks']], { retryMinutes: 0.03 });
  const [out] = await until('the board to say why', async () => (await loopOf('BLIND')).out_of_usage);
  assert.deepEqual([out.agent, out.why], ['limited', 'usage']);
  assert.match(out.fix, /^run .+ and answer the question yourself, so that asker can take over at its next try$/);
  assert.match(await waits('BLIND'), /limited is out of usage until about .+ UTC\. To go on sooner: run /);
  w.answer();
  await w.done;
  assert.equal(w.ran.at(-1), 'asker');
  assert.match(w.shows, /asker working 5/);
  assert.deepEqual((await loopOf('BLIND')).participants.map((p) => p.agent), ['claude', 'asker']);
});
