// The short answers of submit_for_review and review_task say what the runner still has to do: check the commit (verification), and
// merge accepted work or open its pull request (merge). Without that, an accepted merge looks as if nothing had happened.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, before, test } from 'node:test';
import { hosted } from './fake-git-host.js';
import { startServer } from './helpers.js';
import { runnerKit, workDir } from './runner-helpers.js';

let s;
before(async () => (s = await startServer()));
after(async () => {
  await s.close();
  fs.rmSync(workDir, { recursive: true, force: true });
});
const { project, run, get, commitOn } = runnerKit(() => s);

// A task that ann has claimed, with a commit for it.
async function claimed(repo, key, files) {
  const made = await s.rpc('create_task', { project: key, title: 'Work', status: 'todo' }, 'ann');
  await s.rpc('claim_task', { task: made.key }, 'ann');
  return { task: made.key, commit: commitOn(repo, `kanban/${made.key.toLowerCase()}`, files) };
}
const submit = (work, more = {}) => s.rpc('submit_for_review', { ...work, summary: 'did it', ...more }, 'ann');
const accept = (task, more = {}) => s.rpc('review_task', { task, verdict: 'accept', feedback: 'read it', ...more }, 'bob');

test('with verification and a merge queue, submitting shows the queued checks and accepting shows the queued merge', async () => {
  const repo = await project('CRQ', { merge_queue: true });
  const work = await claimed(repo, 'CRQ', { 'one.txt': '1\n' });
  const sent = await submit(work);
  assert.deepEqual(sent, { key: work.task, status: 'review', changed: ['status', 'handoff', 'verification'], verification: { state: 'queued' } });
  assert.match((await accept(work.task)).error, /The runner hasn't verified CRQ-1 yet/);

  await run('CRQ');
  assert.deepEqual(await accept(work.task), { key: work.task, status: 'review', changed: ['merge'], verification: { state: 'passed' }, merge: { state: 'queued' } });
  // Other tools say so too while the task waits. Once it is done, there is nothing left to say.
  assert.deepEqual((await s.rpc('update_task', { task: work.task, priority: 'high' }, 'ann')).merge, { state: 'queued' });
  await run('CRQ');
  assert.equal((await get(work.task)).merge.state, 'merged');
  assert.deepEqual(await s.rpc('update_task', { task: work.task, priority: 'low' }, 'ann'), { key: work.task, status: 'done', changed: ['priority'] });
});

test('verbose still gives the whole task', async () => {
  const repo = await project('CRV', { merge_queue: true });
  const work = await claimed(repo, 'CRV', { 'one.txt': '1\n' });
  const sent = await submit(work, { verbose: true });
  assert.deepEqual([sent.verification.state, sent.verification.commit, sent.title], ['queued', work.commit, 'Work']);
  await run('CRV');
  const accepted = await accept(work.task, { verbose: true });
  assert.deepEqual([accepted.merge.state, accepted.merge.accepted_by], ['queued', 'bob']);
});

test('with pull requests, accepting shows that one is on its way, and later answers where it is', async (t) => {
  const { host, repo, run: push } = await hosted(t, s, 'CRP', { verification: true });
  const work = await claimed(repo, 'CRP', { 'one.txt': '1\n' });
  assert.deepEqual((await submit(work)).verification, { state: 'queued' });
  await push();
  const accepted = await accept(work.task);
  assert.deepEqual([accepted.status, accepted.changed, accepted.merge], ['review', ['merge'], { state: 'queued', via: 'pull_request', host: 'github' }]);
  await push();
  const open = await s.rpc('update_task', { task: work.task, priority: 'high' }, 'ann');
  assert.deepEqual(open.merge, { state: 'open', via: 'pull_request', host: 'github', url: `${host.url}/acme/app/pull/11` });
});

test('work sent back has neither, and a project without a runner answers as before', async () => {
  const repo = await project('CRB', { merge_queue: true });
  const back = await claimed(repo, 'CRB', { 'one.txt': '1\n' });
  await submit(back);
  await run('CRB');
  const sent = await s.rpc('review_task', { task: back.task, verdict: 'changes', feedback: 'Name it better' }, 'bob');
  assert.deepEqual(sent, { key: back.task, status: 'todo', changed: ['status'] });

  const plain = await project('CRN', { verification: false });
  const work = await claimed(plain, 'CRN', { 'one.txt': '1\n' });
  const reported = await submit(work, { checks: [{ name: 'test', passed: true }] });
  assert.deepEqual(reported, { key: work.task, status: 'review', changed: ['status', 'handoff'] });
  assert.deepEqual(await accept(work.task), { key: work.task, status: 'done', changed: ['status'] });
});

test('the tool descriptions say that accepted work stays in review until it is merged', async () => {
  const tools = Object.fromEntries((await s.mcp('tools/list')).tools.map((tool) => [tool.name, tool.description]));
  assert.match(tools.review_task, /with merge_queue or pull_requests it stays in review \(merge\.state\) until the runner has checked and merged it, or its pull request is merged/);
  assert.match(tools.submit_for_review, /With verification, verification\.state says where the runner's checks are/);
});
