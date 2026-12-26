// A task that is moved by hand while the runner works on it (KB-184): what the runner had done by then stays known, and what it still had to do
// is asked for again when the task comes back.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, before, test } from 'node:test';
import { runRunner, runnerClient } from '../scripts/runner.js';
import { activityOf, hosted } from './fake-git-host.js';
import { startServer } from './helpers.js';
import { runnerKit, workDir } from './runner-helpers.js';

let s;
before(async () => (s = await startServer()));
after(async () => {
  await s.close();
  fs.rmSync(workDir, { recursive: true, force: true });
});
const { project, run, get, comments, work, review } = runnerKit(() => s);

const sweep = () => s.app.kanban.jobs.sweep();
const asRunner = (at, body, name = 'runner') => s.call('POST', `/api/runner/${at}`, body, name, { role: 'runner' });
const jobsOf = (key) => s.app.kanban.q('SELECT * FROM runner_jobs WHERE task_id = ? ORDER BY id').all(s.app.kanban.taskRow(key).id);
const move = async (key, status) => {
  const res = await s.director('POST', `/api/tasks/${key}/move`, { status });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
};
async function until(what, holds) {
  for (let i = 0; !holds(); i++) {
    assert.ok(i < 1000, `${what} didn't happen`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
// Until the runner has heard from the board that a job isn't wanted any more: it asks every few ms, so by the third refusal it has the first.
async function heard(id) {
  const kanban = s.app.kanban.jobs;
  const { heartbeat } = kanban;
  let refused = 0;
  kanban.heartbeat = (...args) => {
    try {
      return heartbeat.apply(kanban, args);
    } catch (err) {
      if (Number(args[0]) === id) refused++;
      throw err;
    }
  };
  try {
    await until('the third refusal', () => refused >= 3);
  } finally {
    delete kanban.heartbeat;
  }
}

for (const [key, status, { told = false, ...settings }] of [
  ['PRTODO', 'todo', {}],
  ['PRBACK', 'backlog', {}],
  ['PRTOLD', 'todo', { told: true }],
  ['MRTOLD', 'todo', { told: true, pull_requests: 'gitlab' }],
]) {
  test(`accepted work that is taken back while its pull request is opened (${settings.pull_requests ?? 'github'}, to ${status}${told ? ', and the runner hears of it first' : ''}): the board knows it, and the task is done once it is merged`, async (t) => {
    const { host, repo, run: go } = await hosted(t, s, key, settings);
    const one = await work(repo, key, { 'a.txt': '1\n' });
    assert.equal((await review(one.key, 'accept')).status, 200);
    host.opening = async () => {
      await move(one.key, status);
      sweep();
      if (told) await heard(jobsOf(one.key).at(-1).id);
    };
    const log = (await go({ heartbeatMs: told ? 10 : 20_000 })).join('\n');
    assert.equal(host.pulls.length, 1);
    const number = host.pulls[0].number ?? host.pulls[0].iid;
    const back = await get(one.key);
    assert.deepEqual([back.status, back.pull_request?.number, back.pull_request?.state], [status, number, 'open'], log);
    assert.equal(jobsOf(one.key).at(-1).status, 'cancelled');
    assert.match(log, /taken back meanwhile/);
    assert.equal((await activityOf(s, one.key)).filter((a) => a.action === 'pull_request_opened' && a.detail.number === number).length, 1);

    host.merge(number, 'paula');
    await go();
    const done = await get(one.key);
    assert.deepEqual([done.status, done.pull_request.state, done.merge.merged_by], ['done', 'merged', 'paula']);
  });
}

test('a late word about a pull request counts once, only from the runner that had the job, and never against what is known since', async (t) => {
  const { host, repo, run: go, again } = await hosted(t, s, 'LATE');
  const one = await work(repo, 'LATE', { 'a.txt': '1\n' });
  await review(one.key, 'accept');
  const { job } = (await asRunner('claim', { projects: ['LATE'], kinds: ['pull_request'] })).body;
  const said = { status: 'passed', lease: job.lease, checks: [], base_sha: repo.git('rev-parse', 'main'), pull_request: { number: 11, url: 'https://github.example/acme/app/pull/11', head_sha: one.commit, created: true } };
  const finish = (result, name) => asRunner(`jobs/${job.id}/finish`, result, name);
  await move(one.key, 'todo');
  sweep();
  const known = async () => (await get(one.key)).pull_request;

  // Nothing is left of a job like this but what the runner did outside of the board.
  assert.equal((await finish({ ...said, pull_request: undefined })).status, 409);
  assert.equal((await finish(said, 'another')).status, 409);
  assert.equal((await finish({ ...said, lease: 'an-older-one' })).status, 409);
  assert.ok(!(await known()));
  const out = await finish(said);
  assert.deepEqual([out.status, out.body.status], [200, 'cancelled']);
  assert.deepEqual([(await known()).number, (await known()).head_sha], [11, one.commit]);

  // The next round is on the git host by the time that the runner, which got no answer, says the same again.
  const next = repo.git('commit-tree', `${one.commit}^{tree}`, '-p', one.commit, '-m', 'second round');
  repo.git('update-ref', `refs/heads/kanban/${one.key.toLowerCase()}`, next);
  await again(one.key, next);
  assert.equal(host.pulls.length, 1);
  host.merge(host.pulls[0].number, 'paula');
  await go();
  const opened = async () => (await activityOf(s, one.key)).filter((a) => a.action === 'pull_request_opened').length;
  const [before, times] = [await known(), await opened()];
  assert.deepEqual([before.state, before.head_sha], ['merged', next]);
  assert.equal((await finish(said)).body.status, 'cancelled');
  assert.deepEqual([await known(), await opened()], [before, times]);
});

test('once pull requests are switched off, a late word about one changes nothing', async (t) => {
  const { host, repo, run: go } = await hosted(t, s, 'OFFPR');
  const one = await work(repo, 'OFFPR', { 'a.txt': '1\n' });
  await review(one.key, 'accept');
  host.opening = () => s.director('PATCH', '/api/projects/OFFPR', { pull_requests: null });
  await go();
  assert.equal(host.pulls.length, 1);
  const now = await get(one.key);
  assert.deepEqual([now.status, now.pull_request ?? null], ['review', null]);
});

for (const [key, swept] of [['LANDS', true], ['LANDU', false]]) {
  test(`work that is taken back right after it landed stays taken back, and the task says that it is on the base branch${swept ? '' : ', also when the board had not ended the merge yet'}`, async () => {
    const repo = await project(key, { merge_queue: true });
    const one = await work(repo, key, { 'b.txt': 'b\n' });
    await run(key);
    assert.equal((await review(one.key, 'accept')).status, 200);
    const opts = { url: s.base, projects: [key], name: 'runner', workDir, checkTimeoutMinutes: 1, once: true, machineId: null };
    const client = runnerClient(opts);
    const { finish } = client;
    client.finish = async (...args) => {
      await move(one.key, 'todo');
      if (swept) sweep();
      // The first answer got lost, so the runner says it again.
      await finish(...args);
      return finish(...args);
    };
    await runRunner(opts, { client, log: () => {} });
    assert.ok(repo.git('ls-tree', '--name-only', 'main').split('\n').includes('b.txt'), 'it landed');
    assert.equal((await get(one.key)).status, 'todo');
    assert.equal(jobsOf(one.key).at(-1).status, 'cancelled');
    const said = await comments(one.key);
    assert.match(said, /Merged already.*on the base branch/s);
    assert.equal(said.split('Merged already').length, 2, 'said once');
    assert.ok(said.includes(repo.git('rev-parse', 'main').slice(0, 10)), said);
  });
}

test('a task of a batch that is taken back after the batch landed says so too, though the runner has heard that it is not wanted', async () => {
  const repo = await project('LANDB', { merge_queue: true, merge_batch_size: 2 });
  const [one, two] = [await work(repo, 'LANDB', { 'b.txt': 'b\n' }), await work(repo, 'LANDB', { 'c.txt': 'c\n' })];
  await run('LANDB');
  for (const { key } of [one, two]) assert.equal((await review(key, 'accept')).status, 200);
  const opts = { url: s.base, projects: ['LANDB'], name: 'runner', workDir, checkTimeoutMinutes: 1, once: true, machineId: null, heartbeatMs: 10 };
  const client = runnerClient(opts);
  const { finish } = client;
  const log = [];
  client.finish = async (id, ...args) => {
    if (id === jobsOf(one.key).at(-1).id) {
      await move(two.key, 'todo');
      sweep();
      await until('the word that the second is dropped', () => log.some((l) => l.startsWith(`${two.key}: dropped`)));
    }
    return finish(id, ...args);
  };
  await runRunner(opts, { client, log: (l) => log.push(l) });
  assert.deepEqual([(await get(one.key)).status, (await get(two.key)).status], ['done', 'todo'], log.join('\n'));
  assert.match(await comments(two.key), /Merged already/);
  assert.doesNotMatch(await comments(one.key), /Merged already/);
});

const patch = async (key, status) => (await s.director('PATCH', `/api/tasks/${key}`, { status })).body;
for (const [key, how, out] of [['BYMOVE', move, 'in_progress'], ['BYEDIT', patch, 'todo'], ['BYDONE', move, 'done']]) {
  test(`a task that is moved out of review by hand while its check runs, and back, gets the check again: ${how === move ? 'moved' : 'edited'}, by way of ${out}`, async () => {
    const repo = await project(key);
    const one = await work(repo, key, { 'b.txt': 'b\n' });
    if (out !== 'done') assert.ok((await asRunner('claim', { projects: [key] })).body.job);
    await how(one.key, out);
    sweep();
    assert.equal(jobsOf(one.key)[0].status, 'cancelled');
    const back = await how(one.key, 'review');
    assert.deepEqual([back.status, back.verification.state], ['review', 'queued']);
    await run(key);
    assert.equal((await get(one.key)).verification.state, 'passed');
    assert.equal((await review(one.key, 'accept')).body.status, 'done');
  });
}

test('coming back to review by hand asks for nothing that is known, still runs, or needs a new verdict', async () => {
  const repo = await project('NOTTWICE', { merge_queue: true });
  const kinds = (key) => jobsOf(key).map((j) => [j.kind, j.status]);
  const outAndBack = async (key, seen = true) => {
    await move(key, 'todo');
    if (seen) sweep();
    return move(key, 'review');
  };
  const one = await work(repo, 'NOTTWICE', { 'b.txt': 'b\n' });
  // Nobody has looked meanwhile, so the runner is still on it.
  assert.ok((await asRunner('claim', { projects: ['NOTTWICE'] })).body.job);
  await outAndBack(one.key, false);
  assert.deepEqual(kinds(one.key), [['verify', 'running']]);
  s.app.kanban.q("UPDATE runner_jobs SET status = 'queued', runner = NULL, lease = NULL").run();
  await run('NOTTWICE');
  assert.equal((await outAndBack(one.key)).verification.state, 'passed');
  assert.deepEqual(kinds(one.key), [['verify', 'passed']]);

  // Taken back after it was accepted: what is reviewed again is accepted again.
  await review(one.key, 'accept');
  await outAndBack(one.key);
  assert.deepEqual(kinds(one.key), [['verify', 'passed'], ['merge', 'cancelled']]);
  await review(one.key, 'accept');
  await run('NOTTWICE');
  assert.equal((await get(one.key)).status, 'done');
  await move(one.key, 'review');
  assert.equal(jobsOf(one.key).length, 3, 'it is on the base branch');

  // One that failed says so, for whoever wants to look at it all the same.
  const two = await work(repo, 'NOTTWICE', { 'ok.txt': 'broken\n' });
  await run('NOTTWICE');
  assert.equal((await get(two.key)).status, 'todo');
  assert.equal((await move(two.key, 'review')).verification.state, 'failed');
  assert.deepEqual(kinds(two.key), [['verify', 'failed']]);

  const { key } = (await s.director('POST', '/api/tasks', { project: 'NOTTWICE', title: 'No work yet', status: 'todo' })).body;
  assert.equal((await move(key, 'review')).status, 'review');
  assert.deepEqual(kinds(key), []);
});
