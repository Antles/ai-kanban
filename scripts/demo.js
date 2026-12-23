#!/usr/bin/env node
// Watch a whole loop without an API key: a private board, a small git repo, the real runner and bridge, and
// two pretend agents. They plan, build, get caught reporting tests that fail, send each other's work back,
// merge, and finish. Nothing touches your own board or repos.
//
//   npm run demo             open the printed address and watch
//   npm run demo -- --exit   run at full speed, check the outcome, and quit (CI does this)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createApp } from '../src/server.js';
import { loadAgents, tokenVar } from './agents.js';
import { killRunning } from './loop-worker.js';
import { parseBridgeArgs, runAgents } from './loop-bridge.js';

const AGENT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'demo-agent.js');
const GOAL = 'A small text toolkit: count words and sentences, turn titles into slugs, and a command that prints both for a file. Every part has tests.';

// team: on a team board, where each agent and the runner has a token of its own, with its limits (the tests do this).
export async function runDemo({ port = 0, pace = 0, team = false, log = () => {}, onReady = () => {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-kanban-demo-'));
  const repo = path.join(dir, 'text-toolkit');
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  fs.mkdirSync(repo);
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Demo');
  git('config', 'user.email', 'demo@ai-kanban.local');
  fs.writeFileSync(path.join(repo, 'package.json'), `${JSON.stringify({ name: 'text-toolkit', type: 'module', scripts: { test: 'node --test' } }, null, 2)}\n`);
  git('add', '-A');
  git('commit', '-q', '-m', 'Start');

  const app = createApp({ dbPath: path.join(dir, 'board.db') });
  await new Promise((resolve, reject) => app.server.once('error', reject).listen(port, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${app.server.address().port}`;
  let cookie = '';
  const board = async (method, at, body) => {
    const res = await fetch(url + at, { method, headers: { 'Content-Type': 'application/json', 'X-Agent': 'human', 'X-Role': 'director', ...(cookie && { cookie }) }, ...(body && { body: JSON.stringify(body) }) });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    if (at === '/api/team-mode') cookie = res.headers.get('set-cookie').split(';')[0];
    return data;
  };
  const tokens = {};
  if (team) {
    await board('POST', '/api/team-mode', { username: 'director-of-demo', password: `demo ${path.basename(dir)}` });
    for (const [name, kind] of [['ada', 'agent'], ['bo', 'agent'], ['machine', 'runner']]) tokens[name] = (await board('POST', '/api/teams/1/tokens', { name, kind })).token;
    for (const name of ['ada', 'bo']) process.env[tokenVar(name)] = tokens[name];
  }
  await board('POST', '/api/projects', {
    key: 'DEMO',
    name: 'Text toolkit',
    description: 'Built by two pretend agents, to show a loop from start to finish.',
    repo_path: repo,
    hands_off: true,
    verification: true,
    merge_queue: true,
    checks: [{ name: 'tests', command: 'node --test', required: true }],
  });
  await onReady({ url, repo, dir });

  const demo = (name) => ({ label: `Pretend agent ${name}`, bin: process.execPath, protocol: 'text', headless: [AGENT, name, '{prompt}', String(pace)], provider: `demo-${name}` });
  const file = path.join(dir, 'agents.json');
  fs.writeFileSync(file, JSON.stringify({ agents: { ada: demo('ada'), bo: demo('bo') } }));
  const opts = { ...parseBridgeArgs(['DEMO', '--agents', 'ada,bo', '--goal', GOAL, '--max-minutes', '10', '--poll', '1', '--turn-timeout', '2'], {}), url, apiKey: '', waitSeconds: 5, ...(team && { runner: { token: tokens.machine } }) };
  const ended = await runAgents(opts, { log, agents: loadAgents({ file }), exec: async () => ({ stdout: '' }), state: {} , deps: {} });
  const report = await board('GET', '/api/projects/DEMO/loop/runs/latest');
  const reportFile = path.join(dir, 'report.html');
  fs.writeFileSync(reportFile, await (await fetch(`${url}${report.run.report_url}`, { headers: { cookie } })).text());
  const usage = team ? (await board('GET', '/api/teams/1/tokens')).tokens : [];
  const close = async () => {
    for (const name of Object.keys(tokens)) delete process.env[tokenVar(name)];
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { url, repo, dir, ended, report, reportFile, git, usage, close };
}

// What the demo promises to show. Returns what's missing.
export function demoProblems({ report, git, ended }) {
  const want = [
    [ended.every((e) => e.ended === 'completed'), `the loop didn't complete: ${JSON.stringify(ended.map(({ agent, ended: e, reason }) => ({ agent, e, reason })))}`],
    [report.totals.done === 3, `expected 3 tasks done, got ${report.totals.done}`],
    [report.totals.proven === 3, `expected all 3 proven by the runner, got ${report.totals.proven}`],
    [report.totals.false_claims === 1, `expected the false claim to be caught once, got ${report.totals.false_claims}`],
    [report.disagreements.some((d) => d.kind === 'review'), 'expected a review that asked for changes'],
    [git('ls-files').includes('src/cli.js'), 'the work is not on main'],
    [git('status', '--porcelain') === '', 'the repo was left dirty'],
    [git('branch', '--list', 'kanban/*') === '', 'task branches were left behind'],
  ];
  return want.filter(([ok]) => !ok).map(([, why]) => why);
}

async function main() {
  const quick = process.argv.includes('--exit');
  const at = process.argv.indexOf('--port');
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      killRunning();
      process.exit(0);
    });
  }
  const out = await runDemo({
    port: at > 0 ? Number(process.argv[at + 1]) || 0 : 0,
    pace: quick ? 0 : 1500,
    log: (tag, msg) => console.log(`  ${tag.padEnd(7)} ${msg}`),
    onReady: async ({ url }) => {
      if (quick) return;
      console.log(`\nWatch it here: ${url}/#/DEMO\nStarting in 5 seconds…\n`);
      await new Promise((r) => setTimeout(r, 5000));
    },
  });
  const problems = demoProblems(out);
  if (problems.length) {
    console.error(`\nThe demo didn't go as it should:\n- ${problems.join('\n- ')}`);
    process.exit(1);
  }
  console.log(`\nDone: 3 tasks built, each proven by the runner and merged. One false claim caught, one review sent back.`);
  if (quick) {
    await out.close();
    process.exit(0);
  }
  console.log(`Board:  ${out.url}/#/DEMO\nReport: ${out.url}${out.report.run.report_url}\nRepo:   ${out.repo}\n\nCtrl-C to stop.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
