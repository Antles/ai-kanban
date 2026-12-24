// When a pull request can't be opened: what counts against the work and what doesn't, and that nothing of anyone's is lost.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { runJob } from '../scripts/runner.js';
import { TOKEN, activityOf, assertGentle, hosted } from './fake-git-host.js';
import { startServer } from './helpers.js';
import { runnerKit, workDir } from './runner-helpers.js';

let s;
before(async () => (s = await startServer()));
after(() => s.close());
const kit = runnerKit(() => s);
const { get, comments, work, commitOn, review } = kit;

test('what someone else pushed to the branch is never lost', async (t) => {
  const { host, repo, accepted, again, elsewhere } = await hosted(t, s, 'SHARED');
  const { key, commit } = await accepted({ 'a.txt': 'agent\n' });
  const branch = `kanban/${key.toLowerCase()}`;
  const theirs = elsewhere(branch, { 'person.txt': 'hello\n' });
  await s.director('POST', `/api/tasks/${key}/review`, { verdict: 'changes', feedback: 'More' });
  const next = commitOn(repo, branch, { 'a.txt': 'agent 2\n' });
  await again(key, next);
  assert.equal(host.git('rev-parse', branch), theirs);
  const back = await get(key);
  assert.deepEqual([back.status, back.rework], ['todo', true]);
  assert.match(await comments(key), /someone else has pushed to `kanban\/shared-1` on GitHub.*git fetch origin kanban\/shared-1/s);

  // As the comment says: with their work merged in, it goes through.
  repo.git('fetch', '-q', host.dir, branch);
  const merged = repo.git('commit-tree', repo.git('merge-tree', '--write-tree', next, theirs).split('\n')[0], '-p', next, '-p', theirs, '-m', 'merge');
  repo.git('update-ref', `refs/heads/${branch}`, merged);
  await again(key, merged);
  assert.equal(host.git('rev-parse', branch), merged);
  assert.equal(host.git('show', `${branch}:person.txt`), 'hello');
  assertGentle(host);
  assert.notEqual(commit, next);
});

test('the runner refuses every branch that isn’t a task’s own, whatever the board says', async (t) => {
  const { host, repo } = await hosted(t, s, 'SAFE');
  const commit = commitOn(repo, 'kanban/safe-1', { 'a.txt': '1\n' });
  const job = (branch, base = 'main') => runJob(
    { kind: 'pull_request', project: 'SAFE', task: { key: 'SAFE-1', title: 'T' }, repo_path: repo.dir, base_branch: base, commit, pull_request: { host: 'github', branch, title: 't', body: 'b', ours: [] } },
    { workDir, hosts: host.hosts },
  );
  host.git('branch', 'kanban/safe-1', 'main');
  for (const [branch, base] of [['main'], ['release'], ['+kanban/safe-1'], ['kanban/safe-1:main'], ['kanban/../main'], ['kanban/safe-1', 'kanban/safe-1']]) {
    const out = await job(branch, base);
    assert.deepEqual([out.status, /only pushes to a task's own branch/.test(out.message)], ['retry', true], branch);
  }
  assert.deepEqual(host.pushes(), []);
});

test('a missing login leaves the work accepted, says how to fix it, and goes through once it is there', async (t) => {
  const { host, repo, run } = await hosted(t, s, 'LOGIN');
  const { key } = await work(repo, 'LOGIN', { 'a.txt': '1\n' });
  await review(key, 'accept');
  await run({ hosts: { github: { url: host.url } } });
  const stuck = await get(key);
  assert.deepEqual([stuck.status, stuck.rework, stuck.merge.state], ['review', false, 'queued']);
  assert.match(stuck.merge.problem, /isn't signed in to GitHub/);
  assert.match(stuck.merge.fix, /gh auth login.*KANBAN_GITHUB_TOKEN/s);
  assert.ok(Date.parse(stuck.merge.retry_at) > Date.now());
  assert.deepEqual(host.calls, []);
  const { items } = (await s.director('GET', '/api/projects/LOGIN/inbox')).body;
  assert.deepEqual(items.map((i) => [i.kind, i.task, i.fix === stuck.merge.fix]), [['pull_request', key, true]]);

  // Not before its time, unless a person says so.
  await run();
  assert.equal(host.pulls.length, 0);
  assert.equal((await s.call('POST', `/api/tasks/${key}/pull-request/retry`, {}, 'ann')).status, 403);
  assert.equal((await s.director('POST', `/api/tasks/${key}/pull-request/retry`)).status, 200);
  await run();
  assert.equal((await get(key)).merge.state, 'open');
  assert.equal((await s.director('POST', `/api/tasks/${key}/pull-request/retry`)).status, 409);
});

test('trouble with the host never counts against the work, however long it lasts, and never shows the login', async (t) => {
  const { host, repo, run } = await hosted(t, s, 'TROUBLE');
  const { key } = await work(repo, 'TROUBLE', { 'a.txt': '1\n' });
  await review(key, 'accept');
  const tryOnce = async () => {
    await s.director('POST', `/api/tasks/${key}/pull-request/retry`);
    await run();
    const { status, merge } = await get(key);
    assert.equal(status, 'review');
    return `${merge.problem}\n${merge.fix ?? ''}`;
  };
  host.token = 'ghp_another';
  assert.match(await tryOnce(), /refused the login/);
  host.token = TOKEN;
  host.canPush = false;
  assert.match(await tryOnce(), /may read acme\/app, but not push to it/);
  host.canPush = true;
  host.down = true;
  assert.match(await tryOnce(), /Can't reach GitHub/);
  host.down = false;
  host.refuse('GH013: Repository rule violations found: branch names must start with feature/');
  assert.match(await tryOnce(), /branch names must start with feature/);
  repo.git('remote', 'set-url', 'origin', `http://someone:${TOKEN}@127.0.0.1:1/acme/app.git`);
  const elsewhere = await tryOnce();
  assert.match(elsewhere, /isn't signed in to GitHub \(127\.0\.0\.1:1\)/, 'a login is for one host');
  repo.git('remote', 'set-url', 'origin', '/tmp/somewhere');
  assert.match(await tryOnce(), /isn't a GitHub repository/);
  repo.git('remote', 'remove', 'origin');
  assert.match(await tryOnce(), /no remote called "origin"/);
  repo.git('remote', 'add', 'origin', host.origin);
  const task = JSON.stringify([await get(key), await activityOf(s, key)]);
  for (const secret of [TOKEN, 'ghp_another', Buffer.from(`x-access-token:${TOKEN}`).toString('base64')]) assert.equal(task.includes(secret), false);
  host.refuse(null);
  await tryOnce();
  assert.equal((await get(key)).merge.state, 'open');
});

test('a runner that dies after opening it doesn’t open a second one', async (t) => {
  const { host, repo, run } = await hosted(t, s, 'CRASH');
  const { key } = await work(repo, 'CRASH', { 'a.txt': '1\n' });
  await review(key, 'accept');
  host.drop = 'POST';
  await run();
  assert.equal(host.pulls.length, 1);
  assert.match((await get(key)).merge.problem, /Can't reach GitHub/);
  host.drop = null;
  await s.director('POST', `/api/tasks/${key}/pull-request/retry`);
  await run();
  assert.equal(host.pulls.length, 1);
  assert.equal((await get(key)).pull_request.number, 11);
  assert.equal(host.pushes().length, 1);
});

test('what only the agent can fix goes back to it: conflicts on the host, and commits the host refuses', async (t) => {
  const { host, repo, accepted, elsewhere } = await hosted(t, s, 'BACK');
  elsewhere('main', { 'a.txt': 'someone else\n' });
  const clash = await accepted({ 'a.txt': 'agent\n' });
  assert.deepEqual([(await get(clash.key)).status, (await get(clash.key)).rework], ['todo', true]);
  assert.match(await comments(clash.key), /doesn't merge with the base branch on GitHub: conflicts in `a\.txt`.*git fetch origin/s);
  // New work starts from the host's copy, which the runner fetched.
  assert.equal(repo.git('rev-parse', 'origin/main'), host.git('rev-parse', 'main'));

  host.refuse('remote: error: GH013: Repository rule violations found.\n- GITHUB PUSH PROTECTION\n  - Push cannot contain secrets');
  const leak = await accepted({ 'key.txt': 'secret\n' });
  assert.equal((await get(leak.key)).status, 'todo');
  assert.match(await comments(leak.key), /GitHub refuses these commits:.*Push cannot contain secrets.*rewrite them/s);
  const [refused, conflict] = s.app.kanban.db.prepare("SELECT detail FROM activity WHERE action = 'merge_failed' AND task_key IN (?, ?) ORDER BY id DESC").all(leak.key, clash.key).map((r) => JSON.parse(r.detail));
  assert.deepEqual([refused.not_pushed, refused.sharing, conflict.not_pushed, conflict.conflicts], ['github', undefined, undefined, ['a.txt']], 'only a conflict is a merge that failed');
  assert.equal(host.pulls.length, 0);
});

test('a runner from before pull requests isn’t given one', async (t) => {
  const { repo, run } = await hosted(t, s, 'OLDR');
  const { key } = await work(repo, 'OLDR', { 'a.txt': '1\n' });
  await review(key, 'accept');
  const claim = (body) => fetch(`${s.base}/api/runner/claim`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-agent': 'old', 'x-role': 'runner' }, body: JSON.stringify({ projects: ['OLDR'], ...body }) }).then((r) => r.json());
  assert.equal((await claim({})).job, null);
  const { job } = await claim({ kinds: ['verify', 'pull_request'] });
  assert.equal(job.kind, 'pull_request');
  // It can't call that done without saying which one it is.
  const finish = await fetch(`${s.base}/api/runner/jobs/${job.id}/finish`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-agent': 'old', 'x-role': 'runner' }, body: '{"status":"passed"}' });
  assert.equal(finish.status, 400);
});
