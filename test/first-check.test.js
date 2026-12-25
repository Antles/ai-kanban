// A project without a check that has to pass gets one before a lead builds anything else (KB-108). docs/design/lead.md, section 8.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadAgents } from '../scripts/agents.js';
import { parseBridgeArgs } from '../scripts/loop-bridge.js';
import { createWorker } from '../scripts/loop-worker.js';
import { buildTextPrompt, parseReply } from '../scripts/text-protocol.js';
import { startServer } from './helpers.js';
import { runnerKit } from './runner-helpers.js';

let s;
before(async () => {
  s = await startServer();
});
after(() => s.close());

const kit = runnerKit(() => s);
const BOTH = [{ agent: 'ann', roles: ['plan', 'implement', 'review'] }, { agent: 'bob', roles: ['plan', 'implement', 'review'] }];
const post = (at, body, agent) => s.call('POST', at, body, agent);
const next = async (key, agent) => (await post(`/api/projects/${key}/loop/next`, { agent }, agent)).body;
const settings = async (key) => (await s.call('GET', `/api/projects/${key}`)).body;
const list = async (at) => [(await s.call('GET', at)).body].flat().flatMap((b) => b.tasks ?? b.activity ?? b);
const tasks = (key) => list(`/api/tasks?project=${key}`);
const make = async (project, title, extra = {}) => (await post('/api/tasks', { project, title, status: 'todo', ...extra }, 'ann')).body.key;
const PASSES = { command: 'grep -qx ready setup.txt && test -f tests.txt && grep -qx ok ok.txt', setup: 'echo ready > setup.txt' };

// A lead whose brief is written, in a project with code and no checks.
async function lead(key, extra = {}) {
  const repo = await kit.project(key, { checks: [], verification: false, merge_queue: true, ...extra });
  await s.director('PATCH', `/api/projects/${key}/brief`, { users: 'Solo builders', value: 'Work they can trust' });
  const res = await s.director('POST', `/api/projects/${key}/loop/start`, { mode: 'lead', participants: BOTH });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return repo;
}
const first = async (key) => (await tasks(key)).find((t) => t.external_id?.startsWith('lead:first-check'));
const submit = (repo, key, files, extra, agent = 'ann') => post(`/api/tasks/${key}/submit`, { summary: 'Done', ...(files && { commit: kit.commitOn(repo, `kanban/${key.toLowerCase()}`, files) }), ...extra }, agent);

test('making the first check comes before all other work, and nothing else is accepted until it is in', async () => {
  const repo = await lead('FC');
  const early = (await kit.work(repo, 'FC', { 'b.txt': 'b\n' }, { agent: 'ann', title: 'Handed in early' })).key;
  const waiting = await make('FC', 'Something urgent', { priority: 'urgent' });
  const task = await first('FC');
  assert.equal(task.priority, 'urgent');

  const refused = await kit.review(early, 'accept');
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, new RegExp(`FC has no check that has to pass yet\\. ${task.key} makes the first one`));
  const turn = await next('FC', 'ann');
  assert.deepEqual([turn.action, turn.task.key], ['implement', task.key], 'the other urgent task and the review both wait');
  const idle = await next('FC', 'bob');
  assert.equal(idle.action, 'wait', `bob gets neither ${waiting} nor the review of ${early}`);

  const without = await submit(repo, task.key, { 'd.txt': 'd\n' }, {});
  assert.equal(without.status, 400);
  assert.match(without.body.error, /first_check: \{"command"/);
  assert.equal((await kit.get(task.key)).status, 'in_progress', 'nothing was saved');

  // It fails where the runner tries it: back it goes, and nothing was required of anyone.
  assert.equal((await submit(repo, task.key, { 'c.txt': 'c\n' }, { first_check: PASSES })).status, 200);
  assert.equal((await next('FC', 'bob')).action, 'wait', 'nobody reviews what the runner has not tried');
  await kit.run('FC');
  assert.equal((await kit.get(task.key)).status, 'todo');
  assert.match(await kit.comments(task.key), /`tests` failed on/);
  assert.deepEqual((await settings('FC')).checks, []);

  const again = await next('FC', 'ann');
  assert.equal(again.task.key, task.key);
  assert.equal((await submit(repo, task.key, { 'tests.txt': 'a test\n' }, { first_check: PASSES })).status, 200);
  await kit.run('FC');
  const review = await next('FC', 'bob');
  assert.deepEqual([review.action, review.task.key], ['review', task.key]);
  assert.deepEqual(review.task.handoff.first_check, { name: 'tests', ...PASSES }, 'the reviewer sees the command');
  assert.equal(review.task.handoff.proof.checks[0].passed, true);
  assert.equal((await kit.review(task.key, 'accept')).status, 200);
  assert.deepEqual((await settings('FC')).checks, [], 'not before it is merged');
  await kit.run('FC');

  assert.equal((await kit.get(task.key)).status, 'done');
  const project = await settings('FC');
  assert.deepEqual(project.checks.map(({ name, command, required }) => ({ name, command, required })), [{ name: 'tests', command: PASSES.command, required: true }]);
  assert.deepEqual([project.verification, project.setup_command], [true, PASSES.setup]);
  assert.ok((await list('/api/activity?project=FC')).some((a) => a.action === 'check_added' && a.detail.command === PASSES.command));

  // What was handed in before has to pass it too. It started from a base without the tests, so it comes back.
  await kit.run('FC');
  assert.equal((await kit.get(early)).status, 'todo');
  assert.match(await kit.comments(early), /`tests` failed on/);
});

test('tests that exist need no change of a file: the command is tried on the base branch as it is', async () => {
  const repo = await lead('FE');
  const task = await first('FE');
  assert.equal((await next('FE', 'ann')).task.key, task.key);
  const handed = await submit(repo, task.key, null, { no_code: true, first_check: { command: 'grep -qx ok ok.txt' } });
  assert.equal(handed.status, 200, JSON.stringify(handed.body));
  assert.equal(handed.body.handoff.commit_sha, repo.git('rev-parse', 'main'));
  await kit.run('FE');
  assert.equal((await next('FE', 'bob')).task.key, task.key);
  assert.equal((await kit.review(task.key, 'accept')).status, 200);
  await kit.run('FE');
  assert.equal((await settings('FE')).checks[0].command, 'grep -qx ok ok.txt');
  assert.equal(repo.git('log', '--oneline').split('\n').length, 1, 'main is as it was');
});

test('a check that somebody sets makes the task for it unnecessary, and one taken away brings it back', async () => {
  await lead('FS');
  const before = await first('FS');
  assert.equal((await s.director('PATCH', '/api/projects/FS', { checks: [{ name: 'mine', command: 'true', required: true }], verification: true })).status, 200);
  const other = await make('FS', 'Work');
  assert.equal((await next('FS', 'ann')).task.key, other);
  assert.equal(await first('FS'), undefined);

  assert.equal((await s.director('PATCH', '/api/projects/FS', { checks: [], verification: false })).status, 200);
  assert.equal((await next('FS', 'bob')).task.external_id, 'lead:first-check');
  assert.notEqual((await first('FS')).key, before.key);
});

test('when it fails too often the lead stops and says what a person can do', async () => {
  await lead('FT');
  const { key } = await first('FT');
  s.app.kanban.q("UPDATE tasks SET status = 'backlog', shelved = 1 WHERE id = ?").run(s.app.kanban.taskRow(key).id);
  const stop = await next('FT', 'ann');
  assert.equal(stop.action, 'stop');
  assert.match(stop.reason, new RegExp(`${key}, which makes the first one, failed too often\\. Add a required check`));
  assert.equal((await s.director('POST', `/api/tasks/${key}/move`, { status: 'todo' })).status, 200);
  assert.equal((await s.director('PATCH', '/api/projects/FT/loop', { status: 'running' })).status, 200);
  assert.equal((await next('FT', 'ann')).task.key, key);
});

test('it is only for a lead, and only where there is code', async () => {
  const repo = await kit.project('FG', { checks: [], verification: false, merge_queue: true });
  await s.director('POST', '/api/projects/FG/loop/start', { goal: 'Build it', participants: BOTH });
  const key = await make('FG', 'Work');
  assert.equal((await next('FG', 'ann')).task.key, key);
  assert.equal(await first('FG'), undefined);
  assert.equal((await submit(repo, key, { 'b.txt': 'b\n' })).status, 200);
  assert.equal((await kit.review(key, 'accept')).status, 200);

  await s.director('POST', '/api/projects', { key: 'FN', name: 'No code', hands_off: true });
  await s.director('POST', '/api/projects/FN/loop/start', { mode: 'lead', participants: BOTH });
  await next('FN', 'ann');
  assert.equal(await first('FN'), undefined);
});

test('a lead that waits for a person to commit says so and goes on by itself, however long it takes', async () => {
  const repo = await lead('FU', { checks: [{ name: 'test', command: 'true', required: true }], verification: true, merge_queue: true });
  // It looks for nothing else to do meanwhile, so that only this is left.
  assert.equal((await s.director('PATCH', '/api/projects/FU/loop', { config: { look_turns: 0 } })).status, 200);
  const key = await make('FU', 'Change a');
  const after = await make('FU', 'Build on it', { depends_on: [key] });
  assert.equal((await next('FU', 'ann')).task.key, key);
  assert.equal((await submit(repo, key, { 'a.txt': 'new\n' })).status, 200);
  await kit.run('FU');
  assert.equal((await kit.review(key, 'accept')).status, 200);
  fs.writeFileSync(path.join(repo.dir, 'a.txt'), 'mine\n');
  await kit.run('FU');
  assert.match((await next('FU', 'ann')).reason, /^Nothing can move: .*isn't committed/);

  // Hours later, with nothing else on the board that could move.
  const { id } = s.app.kanban.projectRow('FU');
  s.app.kanban.q("UPDATE activity SET created_at = '2020-01-01T00:00:00.000Z' WHERE project_id = ?").run(id);
  s.app.kanban.q("UPDATE project_loops SET resumed_at = '2020-01-01T00:00:00.000Z', started_at = '2020-01-01T00:00:00.000Z' WHERE project_id = ?").run(id);
  assert.equal((await next('FU', 'bob')).action, 'wait');
  const { now, status } = (await s.call('GET', '/api/projects/FU/lead')).body;
  assert.equal(status, 'running');
  assert.match(now, /One accepted task waits for you: main is checked out in .*, and there is work in a\.txt that isn't committed\. Commit it/);
  assert.equal((await s.call('GET', '/api/projects/FU/inbox')).body.items[0].kind, 'merge');

  repo.git('checkout', '-q', '--', 'a.txt');
  s.app.kanban.q("UPDATE runner_jobs SET not_before = NULL WHERE status = 'queued'").run();
  await kit.run('FU');
  assert.equal((await next('FU', 'bob')).task.key, after);
});

test('under a lead an agent that plans works in a clean copy, not in the folder where a person works', async () => {
  const repo = await lead('FP', { checks: [{ name: 'test', command: 'true', required: true }], verification: true });
  fs.writeFileSync(path.join(repo.dir, 'a.txt'), 'not committed\n');
  const key = await make('FP', 'Keeps failing');
  s.app.kanban.q('UPDATE tasks SET escalation = ? WHERE id = ?').run(JSON.stringify({ state: 'open', reason: 'sent back 3 times', plans: 1, failed_by: ['ann'] }), s.app.kanban.taskRow(key).id);
  // It writes to the folder that it is in, whatever it was told.
  const bin = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'planner-')), 'planner');
  fs.writeFileSync(bin, '#!/bin/sh\ncat a.txt > "$1"; echo "$2" >> "$1"; pwd >> "$1"; echo spoiled > a.txt\n', { mode: 0o755 });
  const seen = `${bin}.seen`;
  const spec = { ...loadAgents({ env: {} }).claude, agent: 'ann', bin, headless: [seen, '{prompt}'], output: 'text' };
  const opts = { ...parseBridgeArgs(['FP', '--turn-timeout', '0.5'], {}), url: s.base, waitSeconds: 0, once: true, repo: repo.dir };
  const turn = async (aside) => {
    s.app.kanban.q("UPDATE project_loops SET active_plan_agent = NULL, plan_state = NULL WHERE project_id = ?").run(s.app.kanban.projectRow('FP').id);
    s.app.kanban.q("UPDATE tasks SET escalation = json_set(escalation, '$.state', 'open') WHERE id = ?").run(s.app.kanban.taskRow(key).id);
    await createWorker({ ...opts, aside }, spec, { log: () => {}, sleep: async () => {}, buildMcpPrompt: (t, dir) => `${t.action} in ${dir}` }).work();
    return fs.readFileSync(seen, 'utf8').trim().split('\n');
  };
  const [content, prompt, cwd] = await turn(true);
  assert.equal(content, 'a', 'what is committed');
  assert.match(prompt, /^plan in /);
  assert.ok(!cwd.startsWith(fs.realpathSync(repo.dir)));
  assert.ok(!fs.existsSync(cwd), 'thrown away');
  assert.equal(fs.readFileSync(path.join(repo.dir, 'a.txt'), 'utf8'), 'not committed\n');
});

test('an agent that answers in text can hand in the command', async () => {
  const task = { key: 'T-1', title: 'Give the project a first check', external_id: 'lead:first-check', criteria: [], repo: { base_branch: 'main' } };
  const prompt = buildTextPrompt({ action: 'implement', task }, { project: 'T', agent: 'ann' });
  assert.match(prompt, /CHECK_COMMAND: </);
  assert.doesNotMatch(buildTextPrompt({ action: 'implement', task: { ...task, external_id: null } }, { project: 'T', agent: 'ann' }), /CHECK_COMMAND/);
  const reply = parseReply(`${prompt}\nSUMMARY: Tests for the parser\nCHECK tests: passed\n**CHECK_COMMAND:** \`npm test\`\nSETUP_COMMAND: npm ci\nCRITERION 1: ran it`, prompt);
  assert.deepEqual(reply.first_check, { command: 'npm test', setup: 'npm ci' });
  assert.deepEqual(reply.checks, [{ name: 'tests', passed: true }]);
  assert.equal(parseReply('SUMMARY: x\nCHECK_COMMAND: <the command>').first_check, undefined);
  const toReview = buildTextPrompt({ action: 'review', instructions: 'Judge it.', task: { ...task, handoff: { summary: 'Tests', commit: 'abc', first_check: { command: 'npm test', setup: 'npm ci' } } } }, { project: 'T', agent: 'bob' });
  assert.match(toReview, /`npm test`, after `npm ci`\. Once this is merged, all work has to pass it/);
});
