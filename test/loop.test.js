import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer, tempRepo } from './helpers.js';
import { EventEmitter } from 'node:events';
import { parseBridgeArgs, buildTurnPrompt } from '../scripts/loop-bridge.js';
import {
  parseLaunchArgs,
  agentChain,
  buildKickoffPrompt,
  buildAgyArgs,
  buildCodexArgs,
  buildRunnerScript,
  buildTerminalPeekScript,
  ensureAgyKanbanMcp,
  ensureCodexKanbanMcp,
  launchGeminiLoop,
} from '../scripts/launch-gemini-loop.js';
import {
  findUsageLimit,
  sessionMarker,
  sessionView,
  createScreenWatch,
  buildScreenReadScript,
  boardClient,
  runAgent,
  superviseChain,
} from '../scripts/loop-agent-runner.js';
import { renderClaudeLoopCommand, installClaudeLoopCommand, parseInstallArgs } from '../scripts/install-claude-loop.js';

let s;
let repo;
let commitSha;
before(async () => {
  s = await startServer();
  repo = tempRepo();
  repo.commit({ 'README.md': '# Demo\n', 'src/app.js': 'export const v = 1;\n' }, 'init');
  repo.git('checkout', '-q', '-b', 'feat/loop');
  commitSha = repo.commit({ 'src/app.js': 'export const v = 2;\n' }, 'feat: bump v');
  repo.git('checkout', '-q', 'main');
  await s.director('POST', '/api/projects', {
    key: 'LP',
    name: 'Loop Project',
    agent_brief: 'Follow clean modular code.',
    repo_path: repo.dir,
    checks: [{ name: 'unit', command: 'npm test', required: true }],
  });
});
after(() => {
  repo.remove();
  return s.close();
});

const asAgent = (name, method, path, body) => s.call(method, path, body, name);

test('atomic review claiming, full review briefings, diff endpoint, and review release', async () => {
  await s.director('PATCH', '/api/projects/LP', { hands_off: true });
  const created = await asAgent('claude', 'POST', '/api/tasks', {
    project: 'LP',
    title: 'Bump version',
    status: 'todo',
    criteria: ['v is 2'],
  });
  const key = created.body.key;
  await asAgent('claude', 'POST', `/api/tasks/${key}/claim`, {});
  await asAgent('claude', 'POST', `/api/tasks/${key}/criteria`, { items: [0], evidence: 'verified' });
  await asAgent('claude', 'POST', `/api/tasks/${key}/submit`, {
    summary: 'Bumped v to 2',
    branch: 'feat/loop',
    commit: commitSha,
    checks: [{ name: 'unit', passed: true }],
  });

  // Submitter cannot claim its own review.
  assert.equal((await asAgent('claude', 'POST', `/api/tasks/${key}/claim-review`, {})).status, 403);

  // Antigravity claims the review atomically and receives a full review briefing.
  const reviewBrief = await asAgent('antigravity', 'POST', `/api/tasks/${key}/claim-review`, {});
  assert.equal(reviewBrief.status, 200);
  assert.equal(reviewBrief.body.review_assignee, 'antigravity');
  assert.equal(reviewBrief.body.assignee, 'claude', 'original submitter stays assignee');
  assert.equal(reviewBrief.body.agent_brief, 'Follow clean modular code.');
  assert.equal(reviewBrief.body.checks[0].name, 'unit');
  assert.match(reviewBrief.body.diff_stat, /src\/app\.js/);

  // Another reviewer gets 409 while antigravity holds the review lock.
  const clash = await asAgent('codex', 'POST', `/api/tasks/${key}/claim-review`, {});
  assert.equal(clash.status, 409);
  assert.equal(clash.body.review_assignee, 'antigravity');
  assert.equal((await asAgent('codex', 'POST', `/api/tasks/${key}/review`, { verdict: 'accept' })).status, 409);

  // Diff endpoint returns stat + patch.
  const diff = await s.call('GET', `/api/tasks/${key}/diff`);
  assert.equal(diff.status, 200);
  assert.match(diff.body.patch, /\+export const v = 2;/);

  // Releasing a review claim leaves the task in review with its original submitter.
  const rel = await asAgent('antigravity', 'POST', `/api/tasks/${key}/release`, {});
  assert.deepEqual([rel.status, rel.body.status, rel.body.assignee, rel.body.review_assignee], [200, 'review', 'claude', null]);

  // MCP claim_review by project picks it up, and review_task completes it.
  const claimedViaMcp = await s.rpc('claim_review', { project: 'LP', agent: 'antigravity' });
  assert.equal(claimedViaMcp.key, key);
  assert.equal(claimedViaMcp.review_assignee, 'antigravity');
  const accepted = await s.rpc('review_task', { task: key, agent: 'antigravity', verdict: 'accept', feedback: 'LGTM' });
  assert.equal(accepted.status, 'done');
});

test('hands-off parity: MCP check_prerequisites, answer_question, create_decision, and clean inbox', async () => {
  await s.director('POST', '/api/projects', { key: 'HO' });
  const t = (
    await s.director('POST', '/api/tasks', {
      project: 'HO',
      title: 'Setup',
      status: 'todo',
      prerequisites: ['Install CLI'],
      labels: ['infra'],
    })
  ).body;
  const q = (await asAgent('claude', 'POST', `/api/tasks/${t.key}/questions`, { question: 'Use v1 or v2?', options: ['v1', 'v2'] })).body;

  // Before hands_off, agents are blocked from answering/ticking/deciding.
  assert.match((await s.rpc('check_prerequisites', { task: t.key, items: [0], agent: 'claude' })).error, /Only the Director/);
  assert.match((await s.rpc('answer_question', { question_id: q.id, option: 1, agent: 'antigravity' })).error, /Only the Director/);
  assert.match((await s.rpc('create_decision', { project: 'HO', title: 'CLI', decision: 'Use v2', agent: 'antigravity' })).error, /Only the Director/);

  // Turn on hands_off: all three MCP tools work and inbox excludes prerequisites.
  await s.director('PATCH', '/api/projects/HO', { hands_off: true });
  const inboxBefore = (await s.call('GET', '/api/projects/HO/inbox')).body;
  assert.deepEqual(
    inboxBefore.items.map((i) => i.kind),
    ['question'],
    'hands-off inbox omits prerequisites and only shows pre-existing blocking questions',
  );

  const ticked = await s.rpc('check_prerequisites', { task: t.key, items: [0], agent: 'claude' });
  assert.equal(ticked.error, undefined);
  const ans = await s.rpc('answer_question', { question_id: q.id, option: 1, record_decision: true, agent: 'antigravity' });
  assert.equal(ans.decision, 'D-001');
  const dec = await s.rpc('create_decision', { project: 'HO', title: 'Format', decision: 'Use JSON', tags: ['infra'], agent: 'claude' });
  assert.equal(dec.id, 'D-002');
  assert.equal((await s.call('GET', '/api/projects/HO/inbox')).body.count, 0);
});

test('review-round circuit breaker and claim TTL auto-reclaim', async () => {
  await s.director('POST', '/api/projects', { key: 'CB', hands_off: true, max_review_rounds: 2, claim_ttl_minutes: 10 });
  const key = (await asAgent('claude', 'POST', '/api/tasks', { project: 'CB', title: 'Tricky bug', status: 'todo' })).body.key;

  // Round 1 reject -> still pinned to claude
  await asAgent('claude', 'POST', `/api/tasks/${key}/claim`, {});
  await asAgent('claude', 'POST', `/api/tasks/${key}/submit`, { summary: 'attempt 1' });
  const r1 = await asAgent('antigravity', 'POST', `/api/tasks/${key}/review`, { verdict: 'changes', feedback: 'fix A' });
  assert.equal(r1.body.assignee, 'claude');
  assert.equal(r1.body.review_limit_reached, undefined);

  // Round 2 reject -> hits max_review_rounds (2), unassigns so another agent can take over
  await asAgent('claude', 'POST', `/api/tasks/${key}/claim`, {});
  await asAgent('claude', 'POST', `/api/tasks/${key}/submit`, { summary: 'attempt 2' });
  const r2 = await asAgent('antigravity', 'POST', `/api/tasks/${key}/review`, { verdict: 'changes', feedback: 'still broken' });
  assert.equal(r2.body.review_limit_reached, true);
  assert.equal(r2.body.assignee, null);

  // Now antigravity takes over and submits round 3; claude can review round 3 (no 2-agent deadlock!).
  await asAgent('antigravity', 'POST', `/api/tasks/${key}/claim`, {});
  await asAgent('antigravity', 'POST', `/api/tasks/${key}/submit`, { summary: 'attempt 3 by ag' });
  const r3 = await asAgent('claude', 'POST', `/api/tasks/${key}/review`, { verdict: 'accept', feedback: 'clean fix' });
  assert.equal(r3.status, 200);
  assert.equal(r3.body.status, 'done');

  // Claim TTL auto-reclaims inactive in_progress tasks.
  const staleKey = (await asAgent('claude', 'POST', '/api/tasks', { project: 'CB', title: 'Stale work', status: 'todo' })).body.key;
  await asAgent('claude', 'POST', `/api/tasks/${staleKey}/claim`, {});
  const row = s.app.kanban.taskRow(staleKey);
  const oldTs = new Date(Date.now() - 20 * 60000).toISOString();
  s.app.kanban.db.prepare('UPDATE activity SET created_at = ? WHERE task_id = ?').run(oldTs, row.id);
  s.app.kanban.db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(oldTs, row.id);

  const reclaimed = await asAgent('antigravity', 'POST', '/api/projects/CB/claim-next', {});
  assert.equal(reclaimed.body.task.key, staleKey, 'expired claim auto-released and claimed by antigravity');
  assert.match(reclaimed.body.task.checkpoint.body, /Claim by claude expired/);
});

test('full continuous project loop: plan -> implement -> cross-review -> peer-verified completion + SSE long-poll', async () => {
  await s.director('POST', '/api/projects', { key: 'AUTO', name: 'Auto App' });
  // Start loop from Director seat; auto-enables hands_off.
  const started = await s.director('POST', '/api/projects/AUTO/loop/start', {
    goal: 'Build feature X with unit tests.',
    participants: ['claude', 'antigravity'],
    max_iterations: 20,
    max_review_rounds: 3,
    require_completion_signoff: true,
  });
  assert.equal(started.status, 200);
  assert.equal(started.body.status, 'running');
  assert.equal(started.body.hands_off, true);

  // 1. Board is empty -> claude gets a "plan" turn; antigravity gets "wait" while claude plans.
  const planTurn = await s.rpc('loop_next_turn', { project: 'AUTO', agent: 'claude' });
  assert.equal(planTurn.action, 'plan');
  assert.equal(planTurn.goal, 'Build feature X with unit tests.');

  const waitWhilePlanning = await s.rpc('loop_next_turn', { project: 'AUTO', agent: 'antigravity', wait_seconds: 0 });
  assert.equal(waitWhilePlanning.action, 'wait');
  assert.match(waitWhilePlanning.reason, /claude to finish planning/);

  // 2. Claude creates a task in todo -> antigravity long-poll wakes up IMMEDIATELY and claims it!
  const wakePromise = s.rpc('loop_next_turn', { project: 'AUTO', agent: 'antigravity', wait_seconds: 5 });
  await new Promise((r) => setTimeout(r, 40));
  const created = await s.rpc('create_task', {
    project: 'AUTO',
    agent: 'claude',
    title: 'Implement feature X',
    status: 'todo',
    criteria: ['X works'],
  });
  const implTurn = await wakePromise;
  assert.equal(implTurn.action, 'implement');
  assert.equal(implTurn.task.key, created.key);

  // 3. Antigravity finishes and submits -> claude gets "review" turn!
  await s.rpc('check_criteria', { task: created.key, agent: 'antigravity', items: [0], evidence: 'test passes' });
  await s.rpc('submit_for_review', { task: created.key, agent: 'antigravity', summary: 'Implemented X' });

  const reviewTurn = await s.rpc('loop_next_turn', { project: 'AUTO', agent: 'claude' });
  assert.equal(reviewTurn.action, 'review');
  assert.equal(reviewTurn.task.key, created.key);
  assert.equal(reviewTurn.task.review_assignee, 'claude');

  // Claude accepts -> board has 0 open tasks.
  await s.rpc('review_task', { task: created.key, agent: 'claude', verdict: 'accept', feedback: 'Verified X' });

  // 4. Next turn: claude gets "plan" turn, sees goal is done, and proposes completion.
  const finalPlan = await s.rpc('loop_next_turn', { project: 'AUTO', agent: 'claude' });
  assert.equal(finalPlan.action, 'plan');

  // Cannot self-verify completion.
  const proposed = await s.rpc('loop_complete', {
    project: 'AUTO',
    agent: 'claude',
    mode: 'propose',
    summary: 'Feature X built and tested.',
    verified_checks: ['npm test'],
  });
  assert.equal(proposed.status, 'awaiting_signoff');
  assert.match((await s.rpc('loop_complete', { project: 'AUTO', agent: 'claude', mode: 'verify', verdict: 'accept' })).error, /Another agent must verify/);

  // 5. Antigravity receives "verify_completion" turn, rejects first, then accepts after re-proposal.
  const verifyTurn = await s.rpc('loop_next_turn', { project: 'AUTO', agent: 'antigravity' });
  assert.equal(verifyTurn.action, 'verify_completion');
  assert.equal(verifyTurn.proposal.proposed_by, 'claude');

  const rejected = await s.rpc('loop_complete', {
    project: 'AUTO',
    agent: 'antigravity',
    mode: 'verify',
    verdict: 'reject',
    feedback: 'Double check edge case Y.',
  });
  assert.equal(rejected.status, 'running');
  assert.equal(rejected.rejected, true);

  // Re-propose and accept!
  await s.rpc('loop_complete', { project: 'AUTO', agent: 'claude', mode: 'propose', summary: 'Edge case Y verified.' });
  const doneRes = await s.rpc('loop_complete', {
    project: 'AUTO',
    agent: 'antigravity',
    mode: 'verify',
    verdict: 'accept',
    feedback: 'All checks pass.',
  });
  assert.equal(doneRes.status, 'completed');
  assert.equal(doneRes.loop.status, 'completed');

  // 6. Both agents now receive action: "stop".
  const stopClaude = await s.rpc('loop_next_turn', { project: 'AUTO', agent: 'claude' });
  const stopAg = await s.rpc('loop_next_turn', { project: 'AUTO', agent: 'antigravity' });
  assert.deepEqual([stopClaude.action, stopClaude.loop_status], ['stop', 'completed']);
  assert.deepEqual([stopAg.action, stopAg.loop_status], ['stop', 'completed']);
});

test('loop_swap_agent: an out-of-usage participant is replaced and its claims go back to the board', async () => {
  await s.director('POST', '/api/projects', { key: 'SWAP', name: 'Swap App' });
  await s.director('POST', '/api/projects/SWAP/loop/start', { goal: 'Ship it.', participants: ['claude', { agent: 'antigravity', roles: ['implement', 'review'] }] });
  const mk = async (title) => (await s.rpc('create_task', { project: 'SWAP', agent: 'claude', title, status: 'todo', criteria: ['works'] })).key;
  const [working, reviewing, rework, submitted] = [await mk('Half done'), await mk('Under review'), await mk('Needs rework'), await mk('Submitted by gemini')];

  // Antigravity holds one of everything: work in progress, a review lock, pinned rework and a submission.
  await asAgent('antigravity', 'POST', `/api/tasks/${rework}/claim`, {});
  await asAgent('antigravity', 'POST', `/api/tasks/${rework}/submit`, { summary: 'first try' });
  await asAgent('claude', 'POST', `/api/tasks/${rework}/review`, { verdict: 'changes', feedback: 'fix it' });
  await asAgent('antigravity', 'POST', `/api/tasks/${submitted}/claim`, {});
  await asAgent('antigravity', 'POST', `/api/tasks/${submitted}/submit`, { summary: 'done by gemini' });
  await asAgent('claude', 'POST', `/api/tasks/${reviewing}/claim`, {});
  await asAgent('claude', 'POST', `/api/tasks/${reviewing}/submit`, { summary: 'done by claude' });
  await asAgent('antigravity', 'POST', `/api/tasks/${reviewing}/claim-review`, {});
  await asAgent('antigravity', 'POST', `/api/tasks/${working}/claim`, {});

  // Bad swaps are refused.
  assert.match((await s.rpc('loop_swap_agent', { project: 'SWAP', agent: 'claude', from: 'ghost', to: 'codex' })).error, /"ghost" is not a participant/);
  assert.match((await s.rpc('loop_swap_agent', { project: 'SWAP', agent: 'claude', from: 'antigravity', to: 'claude' })).error, /already a participant/);
  assert.match((await s.rpc('loop_swap_agent', { project: 'SWAP', agent: 'claude', from: 'codex', to: 'codex' })).error, /different agents/);

  // Claude is long-polling for work when the swap lands: it wakes up straight away.
  const wake = s.rpc('loop_next_turn', { project: 'SWAP', agent: 'claude', wait_seconds: 5 });
  await new Promise((r) => setTimeout(r, 40));
  const swap = await s.rpc('loop_swap_agent', { project: 'SWAP', agent: 'supervisor', from: 'antigravity', to: 'codex', reason: 'usage limit reached' });
  assert.deepEqual(swap.swapped, { from: 'antigravity', to: 'codex', reason: 'usage limit reached' });
  assert.deepEqual(swap.loop.participants, [
    { agent: 'claude', roles: ['plan', 'implement', 'review'] },
    { agent: 'codex', roles: ['implement', 'review'] },
  ]);
  assert.deepEqual(
    swap.released.map((r) => `${r.kind}:${r.key}`).sort(),
    [`work:${working}`, `review:${reviewing}`, `rework:${rework}`].sort(),
  );

  const task = async (key) => (await s.call('GET', `/api/tasks/${key}`)).body;
  const woke = await wake;
  assert.equal(woke.action, 'review', 'claude reviews the leaver\'s submission rather than waiting on it');
  assert.equal(woke.task.key, submitted);
  const half = await task(working);
  assert.deepEqual([half.status, half.assignee], ['todo', null]);
  assert.match(half.checkpoint.body, /antigravity left the loop and codex took over/);
  assert.equal((await task(reviewing)).review_assignee, null);
  assert.deepEqual([(await task(rework)).status, (await task(rework)).assignee], ['todo', null]);

  // The leaver is out; the newcomer picks up the freed review, then the freed rework.
  assert.match((await s.rpc('loop_next_turn', { project: 'SWAP', agent: 'antigravity' })).reason, /not listed in this loop's participants/);
  const codexReview = await s.rpc('loop_next_turn', { project: 'SWAP', agent: 'codex' });
  assert.deepEqual([codexReview.action, codexReview.task.key], ['review', reviewing]);
  await s.rpc('review_task', { task: reviewing, agent: 'codex', verdict: 'accept', feedback: 'LGTM' });
  const codexWork = await s.rpc('loop_next_turn', { project: 'SWAP', agent: 'codex' });
  assert.deepEqual([codexWork.action, codexWork.task.key, codexWork.is_rework], ['implement', rework, true]);

  // Rejecting the leaver's submission doesn't pin the rework to an agent that can no longer claim it.
  await s.rpc('review_task', { task: submitted, agent: 'claude', verdict: 'changes', feedback: 'missing tests' });
  assert.deepEqual([(await task(submitted)).status, (await task(submitted)).assignee], ['todo', null]);

  // Agents may swap only in hands-off projects.
  await s.director('POST', '/api/projects', { key: 'GATED' });
  assert.match((await s.rpc('loop_swap_agent', { project: 'GATED', agent: 'claude', from: 'a', to: 'b' })).error, /Only the Director/);
});

test('loop bridge CLI arg parser and prompt builder', () => {
  const opts = parseBridgeArgs(
    ['APP', '--url', 'http://localhost:9000/', '--claude-mode', 'tmux', '--claude-tmux', 'dev:0.1', '--ag-mode', 'conversation', '--dry-run'],
    {},
  );
  assert.equal(opts.project, 'APP');
  assert.equal(opts.url, 'http://localhost:9000');
  assert.equal(opts.claudeMode, 'tmux');
  assert.equal(opts.claudeTmux, 'dev:0.1');
  assert.equal(opts.dryRun, true);

  const prompt = buildTurnPrompt(
    'APP',
    'claude',
    {
      action: 'implement',
      iteration: 3,
      is_rework: false,
      task: { key: 'APP-4', title: 'Add auth' },
      instructions: 'Implement APP-4.',
    },
    'http://localhost:8080',
  );
  assert.match(prompt, /ACTION: IMPLEMENT APP-4/);
  assert.match(prompt, /agent: "claude"/);
});

test('MCP loop_start and loop_update require hands_off and manage loop lifecycle', async () => {
  await s.director('POST', '/api/projects', { key: 'MLOOP', name: 'MCP Loop Project', repo_path: repo.dir });

  // Before hands_off, agents cannot start or update a loop.
  const denied = await s.rpc('loop_start', { project: 'MLOOP', agent: 'claude', goal: 'Ship v1' });
  assert.match(denied.error, /Only the Director/);

  // Once hands_off is enabled, Claude can start, pause, update, and stop via MCP.
  await s.director('PATCH', '/api/projects/MLOOP', { hands_off: true });
  const started = await s.rpc('loop_start', {
    project: 'MLOOP',
    agent: 'claude',
    goal: 'Build v1 with unit tests',
    participants: ['claude', 'antigravity'],
    max_iterations: 40,
  });
  assert.equal(started.status, 'running');
  assert.equal(started.goal, 'Build v1 with unit tests');
  assert.deepEqual(
    started.participants.map((p) => p.agent),
    ['claude', 'antigravity'],
  );
  assert.equal(started.config.max_iterations, 40);

  const paused = await s.rpc('loop_update', {
    project: 'MLOOP',
    agent: 'claude',
    status: 'paused',
    stop_reason: 'Checking diffs',
  });
  assert.equal(paused.status, 'paused');
  assert.equal(paused.stop_reason, 'Checking diffs');

  const resumed = await s.rpc('loop_update', {
    project: 'MLOOP',
    agent: 'claude',
    status: 'running',
    goal: 'Build v1 + docs',
  });
  assert.equal(resumed.status, 'running');
  assert.equal(resumed.goal, 'Build v1 + docs');

  const stopped = await s.rpc('loop_update', { project: 'MLOOP', agent: 'claude', status: 'stopped', stop_reason: 'Done for now' });
  assert.equal(stopped.status, 'stopped');
});

test('Gemini terminal launcher: args, safe runner script, side-by-side JXA, MCP setup, and live dry-run', async () => {
  const opts = parseLaunchArgs(
    ['mloop', '--url', `${s.base}/`, '--goal', "Ship $USER's `auth` flow", '--mode', 'auto', '--layout', 'side-by-side', '--dry-run'],
    {},
  );
  assert.equal(opts.project, 'MLOOP');
  assert.equal(opts.start, true);
  assert.equal(opts.mode, 'auto');
  assert.equal(opts.layout, 'side-by-side');
  assert.deepEqual(buildAgyArgs(opts), ['--mode', 'auto']);
  assert.deepEqual(buildAgyArgs({ ...opts, skipPermissions: true }), ['--dangerously-skip-permissions']);

  // Live dry-run against the test board starts the loop and resolves cwd from project repo_path.
  const dry = await launchGeminiLoop(opts);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.loopStatus, 'running');
  assert.equal(dry.cwd, path.resolve(repo.dir));
  assert.match(dry.prompt, /loop_next_turn/);
  assert.match(dry.prompt, /agent": "antigravity"/);
  // The window runs the supervisor, which gets the chain: Gemini first, Codex as its fallback.
  assert.match(dry.runnerScript, /scripts\/loop-agent-runner\.js' '[^']+\.json'\n/);
  assert.match(dry.runnerScript, /'Codex \(codex\) takes over if Gemini runs out of usage'/);
  assert.deepEqual(dry.runnerConfig.chain, [
    { kind: 'gemini', label: 'Gemini', agent: 'antigravity', bin: 'agy', args: ['--mode', 'auto'] },
    { kind: 'codex', label: 'Codex', agent: 'codex', bin: 'codex', args: ['--approve-for-me'] },
  ]);
  assert.equal(dry.title, 'Gemini Loop · MLOOP (antigravity)');
  assert.match(dry.jxa, /Application\('Terminal'\)/);
  assert.match(dry.jxa, /NSScreen\.mainScreen\.visibleFrame/);

  // Paths and goals with quotes are shell-quoted; the goal and prompts travel in the config file, not the script.
  const tricky = buildRunnerScript({
    scriptPath: '/tmp/test.zsh',
    configPath: '/tmp/test.json',
    project: 'MLOOP',
    chain: agentChain(parseLaunchArgs(['MLOOP', '--no-fallback'], {})),
    claudeAgent: 'claude',
    boardUrl: 'http://localhost:8080',
    cwd: "/tmp/it's here",
    goal: "User's `goal` with $HOME",
    title: 'Gemini Loop · MLOOP (antigravity)',
  });
  assert.match(tricky, /cd '\/tmp\/it'\\''s here'/);
  assert.match(tricky, /'User'\\''s `goal` with \$HOME'/);
  assert.doesNotMatch(tricky, /Fallback:/);

  // Peek finds the window whichever agent is running in it now.
  const peekJxa = buildTerminalPeekScript({ project: 'MLOOP', lines: 25 });
  assert.match(peekJxa, /"Loop · MLOOP \("/);

  // The chain: --cli picks who opens, --fallback who takes over; --model stays with the first agent.
  const chainOf = (...argv) => agentChain(parseLaunchArgs(['MLOOP', ...argv], {})).map((c) => `${c.kind}:${c.agent}:${c.args.join(' ')}`);
  assert.deepEqual(chainOf('--model', 'flash'), ['gemini:antigravity:--mode auto --model flash', 'codex:codex:--approve-for-me']);
  assert.deepEqual(chainOf('--cli', 'codex', '--fallback', 'agy', '--ag-agent', 'gemini'), ['codex:codex:--approve-for-me', 'gemini:gemini:--mode auto']);
  assert.deepEqual(chainOf('--fallback', 'none'), ['gemini:antigravity:--mode auto']);
  assert.deepEqual(buildCodexArgs({ skipPermissions: true }), ['--dangerously-bypass-approvals-and-sandbox']);
  assert.deepEqual(buildCodexArgs({ mode: 'plan' }), ['--sandbox', 'read-only']);
  assert.throws(() => parseLaunchArgs(['MLOOP', '--cli', 'cursor'], {}), /Unknown agent CLI "cursor"/);
  await assert.rejects(launchGeminiLoop(parseLaunchArgs(['MLOOP', '--codex-agent', 'claude', '--dry-run'], {})), /Agent names must differ/);

  // MCP auto-setup skips if already configured and adds when missing.
  const calls = [];
  const fakeExecAlready = async (cmd, args) => {
    calls.push([cmd, args]);
    return { code: 0, stdout: 'kanban  http://localhost:8080/mcp\n', stderr: '' };
  };
  const already = await ensureAgyKanbanMcp({ agyBin: 'agy', url: 'http://localhost:8080', agAgent: 'antigravity' }, fakeExecAlready);
  assert.equal(already.status, 'already_configured');
  assert.equal(calls.length, 1);

  const addCalls = [];
  const fakeExecMissing = async (cmd, args) => {
    addCalls.push([cmd, args]);
    return { code: 0, stdout: 'cloudflare  https://mcp.cloudflare.com\n', stderr: '' };
  };
  const added = await ensureAgyKanbanMcp(
    { agyBin: 'agy', url: 'http://localhost:8080', agAgent: 'antigravity', apiKey: 'secret' },
    fakeExecMissing,
  );
  assert.equal(added.status, 'configured');
  assert.deepEqual(addCalls[1], [
    'agy',
    ['mcp', 'add', '--header', 'X-Agent: antigravity', '--header', 'Authorization: Bearer secret', 'kanban', 'http://localhost:8080/mcp'],
  ]);

  // The Codex fallback gets the same server, in Codex's own flags.
  const codexCalls = [];
  const fakeCodex = (stdout) => async (cmd, args) => {
    codexCalls.push([cmd, args]);
    return { code: 0, stdout, stderr: '' };
  };
  const codexOpts = { codexBin: 'codex', url: 'http://localhost:8080', codexAgent: 'codex', apiKey: 'secret' };
  assert.equal((await ensureCodexKanbanMcp(codexOpts, fakeCodex('Name    Url\nkanban  http://localhost:8080/mcp\n'))).status, 'already_configured');
  codexCalls.length = 0;
  assert.equal((await ensureCodexKanbanMcp(codexOpts, fakeCodex('Name  Command\n'))).status, 'configured');
  assert.deepEqual(codexCalls[1], ['codex', ['mcp', 'add', 'kanban', '--url', 'http://localhost:8080/mcp', '--bearer-token-env-var', 'KANBAN_API_KEY']]);
});

test('usage-limit detection: the message alone never swaps an agent, a still screen does', () => {
  for (const line of [
    "You've hit your usage limit. Upgrade to Pro or try again at 3:15 PM.",
    'Claude usage limit reached. Your limit will reset at 5pm.',
    'You have exhausted your capacity on this model. Your quota will reset after 2h.',
    'Error: Resource has been exhausted (e.g. check quota).',
    'Model quota limit exceeded for gemini-3-pro',
    '[API Error: 429 Too Many Requests]',
    'Rate limit reached for requests',
  ]) {
    assert.ok(findUsageLimit(`working...\n  ${line}\n> `), line);
  }
  for (const line of ['Added a rate limiter with a limit of 10 req/s', 'context window: 40% used', 'All 12 tests passed']) {
    assert.equal(findUsageLimit(line), null, line);
  }

  const sec = (n) => n * 1000;
  // An agent that keeps redrawing with the words on screen (say, it is writing a rate limiter) is left alone.
  const busy = createScreenWatch({ quietMs: sec(60), stallMs: sec(900) });
  for (let t = 0; t <= 3600; t += 15) assert.equal(busy(`test: usage limit reached\nrunning ${t}s`, sec(t)), null);

  // The real thing: the message appears and the window stops moving.
  const dead = createScreenWatch({ quietMs: sec(60), stallMs: sec(900) });
  assert.equal(dead('thinking', sec(0)), null);
  assert.equal(dead("thinking\nYou've hit your usage limit.", sec(15)), null);
  assert.equal(dead("thinking\nYou've hit your usage limit.", sec(60)), null);
  assert.deepEqual(dead("thinking\nYou've hit your usage limit.", sec(75)), { type: 'limit', evidence: "You've hit your usage limit." });

  // Only what the window shows below the agent's own session marker is its own: not the launcher's header,
  // and not the error the agent before it died on.
  const codex = { label: 'Codex', agent: 'codex' };
  const window = `Error: quota exceeded\n=== Gemini dropped out: usage limit reached ===\n${sessionMarker(codex)}\ncodex working`;
  assert.equal(findUsageLimit(sessionView(window, sessionMarker(codex))), null);
  assert.equal(sessionView('full-screen TUI, no marker in sight', sessionMarker(codex)), 'full-screen TUI, no marker in sight');
  // Nor do the words the supervisor itself puts in front of an agent: every opening prompt is clean.
  for (const reason of ['it has no usage left for now', 'it went silent', 'its CLI crashed', 'its CLI could not be started']) {
    const prompt = buildKickoffPrompt('APP', 'codex', { goal: 'Ship it', replaced: { agent: 'antigravity', reason } });
    assert.equal(findUsageLimit(prompt), null, reason);
  }

  // No message at all, but nothing has moved for the stall window. stallMs 0 turns that off.
  const stuck = createScreenWatch({ stallMs: sec(900) });
  assert.equal(stuck('> ', sec(0)), null);
  assert.equal(stuck('> ', sec(885)), null);
  assert.deepEqual(stuck('> ', sec(900)), { type: 'stalled', minutes: 15 });
  const patient = createScreenWatch({ stallMs: 0 });
  patient('> ', 0);
  assert.equal(patient('> ', sec(36000)), null);

  assert.match(buildScreenReadScript({ tty: '/dev/ttys004', title: 'Codex Loop · APP (codex)' }), /const tty = "\/dev\/ttys004";/);
});

test('loop supervisor: Gemini runs out of usage mid-task and Codex takes its seat on the board', async () => {
  await s.director('POST', '/api/projects', { key: 'FAIL', name: 'Failover App' });
  await s.director('POST', '/api/projects/FAIL/loop/start', { goal: 'Ship it.', participants: ['claude', 'antigravity'] });
  const key = (await s.rpc('create_task', { project: 'FAIL', agent: 'claude', title: 'Build it', status: 'todo', criteria: ['works'] })).key;
  await asAgent('antigravity', 'POST', `/api/tasks/${key}/claim`, {});

  const cfg = {
    project: 'FAIL',
    boardUrl: s.base,
    apiKey: '',
    claudeAgent: 'claude',
    cwd: repo.dir,
    goal: 'Ship it.',
    chain: agentChain(parseLaunchArgs(['FAIL'], {})),
    stallMinutes: 15,
  };

  // A fake window: Gemini works for a minute, then sits on its usage-limit error. Codex just works.
  let clock = 0;
  const spawned = [];
  const titles = [];
  const logs = [];
  let running = null;
  const geminiPolls = [];
  const deps = {
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    reset: () => {},
    log: (line) => logs.push(line),
    screen: {
      read: async () => {
        // The launcher's header mentions running out of usage; it sits above Gemini's marker and must not count.
        const header = 'Fallback: Codex (codex) takes over if Gemini runs out of usage\n── Gemini (antigravity) session ──\n';
        if (running.bin === 'agy') {
          geminiPolls.push(clock);
          return header + (clock < 60_000 ? `gemini working ${clock}` : 'Error: You have exhausted your capacity on this model.');
        }
        // Codex gets through three polls of real work, then the human closes the session.
        if (++running.polls === 3) queueMicrotask(() => running.emit('exit', 0, null));
        return `codex working ${clock}`;
      },
      setTitle: async (title) => titles.push(title),
    },
    spawnAgent: (bin, args, opts) => {
      const child = new EventEmitter();
      Object.assign(child, { bin, args, opts, polls: 0, killed: [] });
      child.kill = (sig) => {
        child.killed.push(sig);
        queueMicrotask(() => child.emit('exit', null, sig));
      };
      spawned.push(child);
      running = child;
      return child;
    },
  };

  const history = await superviseChain(cfg, deps);

  // Gemini was stopped once its error had sat still for a minute, and Codex started with a takeover prompt.
  assert.deepEqual(spawned.map((c) => c.bin), ['agy', 'codex']);
  assert.deepEqual(spawned[0].killed, ['SIGTERM']);
  assert.equal(geminiPolls.at(-1), 150_000, 'stopped 90s after its error went up at 60s, not on the header above its session');
  assert.equal(history[0].reason, 'usage limit reached: "Error: You have exhausted your capacity on this model."');
  assert.deepEqual(spawned[0].args.slice(0, 3), ['--mode', 'auto', '-i']);
  assert.match(spawned[0].args[3], /as agent "antigravity"/);
  assert.equal(spawned[1].args[0], '--approve-for-me');
  assert.match(spawned[1].args[1], /as agent "codex"/);
  assert.match(spawned[1].args[1], /taking over from agent "antigravity", which left mid-loop \(it has no usage left for now\)/);
  assert.equal(findUsageLimit(spawned[1].args[1]), null, "the takeover prompt can't be mistaken for Codex running out");
  assert.deepEqual(titles, ['Codex Loop · FAIL (codex)']);
  assert.deepEqual(
    history.map((h) => [h.agent, h.failover]),
    [
      ['antigravity', true],
      ['codex', false],
    ],
  );
  assert.ok(logs.some((l) => l.includes('Gemini (antigravity) dropped out: usage limit reached')));
  assert.ok(logs.some((l) => l.includes(`handed back to the board: ${key}`)));

  // On the board: Codex has the seat, and Gemini's half-done task is back in To Do for whoever is next.
  const loop = (await s.call('GET', '/api/projects/FAIL/loop')).body;
  assert.deepEqual(loop.participants.map((p) => p.agent), ['claude', 'codex']);
  const turn = await s.rpc('loop_next_turn', { project: 'FAIL', agent: 'codex' });
  assert.deepEqual([turn.action, turn.task.key], ['implement', key]);
  assert.match(turn.task.checkpoint.body, /antigravity left the loop/);

  // A second supervisor making the same swap is told it already happened, not an error.
  assert.equal((await boardClient(cfg).swap('antigravity', 'codex', 'again')).already, true);
});

test('loop supervisor: leaves a quit or an idle agent alone, and replaces one that crashes', async () => {
  await s.director('POST', '/api/projects', { key: 'CALM', name: 'Calm App' });
  await s.director('POST', '/api/projects/CALM/loop/start', { goal: 'Ship it.', participants: ['claude', 'antigravity'] });
  const cfg = { project: 'CALM', boardUrl: s.base, apiKey: '', cwd: repo.dir, goal: '', chain: agentChain(parseLaunchArgs(['CALM'], {})), stallMinutes: 15 };
  const [gemini] = cfg.chain;
  const fake = (script) => {
    let clock = 0;
    const child = new EventEmitter();
    child.killed = [];
    child.kill = (sig) => child.killed.push(sig);
    let polls = 0;
    return {
      child,
      deps: {
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        reset: () => {},
        log: () => {},
        spawnAgent: () => child,
        screen: { read: async () => script(++polls, child), setTitle: async () => {} },
      },
    };
  };

  // The human quits the CLI (exit 0) while the loop runs: no swap.
  const quit = fake((n, child) => {
    if (n === 2) queueMicrotask(() => child.emit('exit', 0, null));
    return `working ${n}`;
  });
  assert.deepEqual(await runAgent(cfg, gemini, 'go', quit.deps), { failover: false, code: 0 });

  // The CLI crashes: its fallback takes over.
  const crash = fake((n, child) => {
    if (n === 2) queueMicrotask(() => child.emit('exit', 1, null));
    return `working ${n}`;
  });
  assert.deepEqual(await runAgent(cfg, gemini, 'go', crash.deps), { failover: true, why: 'crashed', reason: 'its CLI exited with status 1', code: 1 });

  // The CLI isn't installed at all.
  const missing = fake(() => '');
  queueMicrotask(() => missing.child.emit('error', Object.assign(new Error('spawn agy ENOENT'), { code: 'ENOENT' })));
  assert.deepEqual(await runAgent(cfg, gemini, 'go', missing.deps), { failover: true, why: 'missing', reason: 'agy could not be started (ENOENT)' });

  // The loop is paused: an agent sitting still at its prompt for an hour is not swapped out.
  await s.director('PATCH', '/api/projects/CALM/loop', { status: 'paused' });
  const idle = fake((n, child) => {
    if (n === 240) queueMicrotask(() => child.emit('exit', 0, null));
    return 'Loop paused. Waiting.';
  });
  assert.deepEqual(await runAgent(cfg, gemini, 'go', idle.deps), { failover: false, code: 0 });
  assert.deepEqual(idle.child.killed, []);
});

test('Claude Code /kanban-loop command renderer and installer', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-kanban-cmd-'));
  try {
    const dest = path.join(tmpDir, 'commands', 'kanban-loop.md');
    const opts = parseInstallArgs(['--dest', dest, '--url', 'http://localhost:8080', '--mode', 'auto'], {});
    const res = await installClaudeLoopCommand(opts);
    assert.equal(res.ok, true);
    const written = fs.readFileSync(dest, 'utf8');
    assert.match(written, /loop_start/);
    assert.match(written, /launch-gemini-loop\.js/);
    assert.match(written, /loop_next_turn/);
    assert.match(written, /--peek/);
    // The command tells Claude that Codex takes over by itself, and how to swap by hand if it hasn't.
    assert.match(written, /the supervisor swaps Codex in by itself/);
    assert.match(written, /--cli codex --replace antigravity --cwd "\$\(pwd\)"/);
    assert.match(written, /distinct from your partner \(`"antigravity"`, or `"codex"` after a swap\)/);

    const custom = renderClaudeLoopCommand({
      launcherPath: '/opt/ai-kanban/scripts/launch-gemini-loop.js',
      url: 'http://localhost:9090',
      agAgent: 'gemini',
      mode: 'accept-edits',
    });
    assert.match(custom, /--url http:\/\/localhost:9090/);
    assert.match(custom, /--ag-agent gemini/);
    assert.match(custom, /--mode accept-edits/);
    assert.match(custom, /--cli codex --replace gemini --cwd "\$\(pwd\)" --url http:\/\/localhost:9090 --ag-agent gemini --mode accept-edits/);

    const alone = renderClaudeLoopCommand({ fallback: [] });
    assert.match(alone, /launch-gemini-loop\.js <PROJECT> --cwd "\$\(pwd\)" --no-fallback/);
    assert.doesNotMatch(alone, /--replace|Codex/);
    assert.deepEqual(parseInstallArgs(['--fallback', 'none'], {}).fallback, []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
