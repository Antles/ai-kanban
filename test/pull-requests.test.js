// Accepted work as a pull request: the board's setting and text (src/pull-request.js), the runner's push, and the git host
// (scripts/git-hosts.js). The host is a fake one on localhost with a real git server, so what is pushed is real. What can go wrong is in
// pull-request-trouble.test.js.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { agentEnv } from '../scripts/agents.js';
import { parseRemote } from '../scripts/git-hosts.js';
import { childEnv, parseRunnerArgs, updatedBody } from '../scripts/runner.js';
import { pullRequestText, quiet } from '../src/pull-request.js';
import { activityOf, assertGentle, hosted } from './fake-git-host.js';
import { startServer } from './helpers.js';
import { runnerKit } from './runner-helpers.js';

let s;
before(async () => (s = await startServer()));
after(() => s.close());
const kit = runnerKit(() => s);
const { get, work, commitOn, review } = kit;

test('accepted work is pushed to its own branch and becomes a pull request that says who did what', async (t) => {
  const { host, repo } = await hosted(t, s, 'PULL', { verification: true });
  const base = repo.git('rev-parse', 'main');
  const made = (await s.call('POST', '/api/tasks', { project: 'PULL', title: 'Total | per order', status: 'todo', criteria: ['Shows the total', 'Works offline'] }, 'claude-ann')).body;
  await s.call('POST', `/api/tasks/${made.key}/claim`, {}, 'claude-ann');
  await s.call('POST', `/api/tasks/${made.key}/criteria`, { items: [{ item: 0, evidence: 'node --test test/total.test.js: 3 passed' }] }, 'claude-ann');
  const commit = commitOn(repo, `kanban/${made.key.toLowerCase()}`, { 'a.txt': 'total\n' });
  await s.call('POST', `/api/tasks/${made.key}/submit`, { summary: 'Adds the total under each order.\n\nAsk @someone about #7.', verify: 'Open an order', commit, checks: [{ name: 'lint', passed: true }] }, 'claude-ann');
  await kit.run('PULL', s, { hosts: host.hosts });
  await review(made.key, 'accept', 'codex-bob', { feedback: 'Read it and tried it' });
  await kit.run('PULL', s, { hosts: host.hosts });

  assert.equal(host.git('rev-parse', `kanban/${made.key.toLowerCase()}`), commit);
  assert.equal(host.pulls.length, 1);
  const [pull] = host.pulls;
  assert.deepEqual([pull.title, pull.head.ref, pull.base.ref], [`${made.key}: Total | per order`, `kanban/${made.key.toLowerCase()}`, 'main']);
  for (const part of [
    'Adds the total under each order.',
    '- [x] Shows the total\n  node --test test/total.test.js: 3 passed',
    '- [ ] Works offline *(not met)*',
    '- Built by **claude-ann** (Anthropic)',
    '- Reviewed by **codex-bob** (OpenAI), who accepted it:\n\n  Read it and tried it',
    `The runner, on a clean checkout of ${commit.slice(0, 10)}`,
    '| lint | Passed | Reported by the agent, not run again |',
    '### How to verify\n\nOpen an order',
  ]) assert.ok(pull.body.includes(part), `${part}\n--- isn't in ---\n${pull.body}`);

  const task = await get(made.key);
  assert.deepEqual([task.status, task.merge.state, task.merge.via, task.merge.accepted_by], ['review', 'open', 'pull_request', 'codex-bob']);
  assert.deepEqual([task.pull_request.number, task.pull_request.url, task.pull_request.head_sha], [11, `${host.url}/acme/app/pull/11`, commit]);
  // Neither base branch moved.
  assert.deepEqual([repo.git('rev-parse', 'main'), host.git('rev-parse', 'main')], [base, base]);
  assertGentle(host);

  // It is accepted: nobody is asked to review it, and an agent can't call it done.
  const claimed = await s.call('POST', `/api/tasks/${made.key}/claim-review`, {}, 'gemini');
  assert.deepEqual([claimed.status, /already accepted: its pull request is open/.test(claimed.body.error)], [409, true]);
  assert.ok([403, 409].includes((await s.call('POST', `/api/tasks/${made.key}/move`, { status: 'done' }, 'claude-ann')).status));
  assert.equal((await s.director('POST', `/api/tasks/${made.key}/review`, { verdict: 'accept' })).status, 409);
  assert.equal((await s.director('GET', '/api/projects/PULL/inbox')).body.count, 0);
  assert.equal((await s.director('POST', `/api/tasks/${made.key}/move`, { status: 'done' })).status, 200);
  assert.ok((await get(made.key)).pull_request.url, 'the link stays');
});

test('nothing is pushed until a person switches it on, nor after they switch it off', async (t) => {
  const { host, repo, run } = await hosted(t, s, 'OFFP', { pull_requests: null });
  const set = (body, who = s.director) => who('PATCH', '/api/projects/OFFP', body);
  assert.equal((await s.call('GET', '/api/projects/OFFP')).body.pull_requests, null);
  const one = await work(repo, 'OFFP', { 'a.txt': '1\n' });
  await review(one.key, 'accept');
  await run();
  assert.equal((await get(one.key)).status, 'done');

  assert.equal((await set({ pull_requests: 'github' }, (m, u, b) => s.call(m, u, b, 'ann'))).status, 403, 'an agent can’t');
  assert.equal((await set({ pull_requests: 'github', merge_queue: true })).status, 400, 'one or the other');
  assert.equal((await set({ pull_requests: 'sourceforge' })).status, 400);
  assert.equal((await s.director('POST', '/api/projects', { key: 'NOWHERE', name: 'x', pull_requests: 'github' })).status, 400, 'needs a repo');
  assert.equal((await set({ pull_requests: 'github' })).status, 200);
  const two = await work(repo, 'OFFP', { 'b.txt': '2\n' });
  await review(two.key, 'accept');
  assert.equal((await get(two.key)).merge.state, 'queued');
  assert.equal((await set({ pull_requests: null })).status, 200);
  await run();
  assert.deepEqual([host.pushes(), host.pulls, host.calls], [[], [], []]);
  // It comes up for review again, under the project's new rules.
  assert.equal((await get(two.key)).merge, undefined);
  await review(two.key, 'accept');
  assert.equal((await get(two.key)).status, 'done');
});

test('on a personal board nothing is pushed before the review has accepted it', async (t) => {
  for (const [key, verification] of [['MINE', true], ['MINEB', false]]) {
    const { host, repo, run } = await hosted(t, s, key, { verification });
    const one = await work(repo, key, { 'a.txt': '1\n' });
    await run();
    const task = await get(one.key);
    assert.deepEqual([task.status, task.sharing, task.handoff.pushed, host.pushes(), host.calls], ['review', undefined, undefined, [], []]);
    assert.equal((await review(one.key, 'accept')).status, 200);
    await run();
    assert.deepEqual([host.pushes().length, host.pulls.length], [1, 1]);
  }
});

test('a second round updates the same pull request, without force, even when the commits were rewritten', async (t) => {
  const { host, repo, accepted, again } = await hosted(t, s, 'AGAIN');
  const { key, commit } = await accepted({ 'a.txt': 'first\n', 'extra.txt': 'x\n' });
  const branch = `kanban/${key.toLowerCase()}`;
  host.pulls[0].body = `Please look at the totals.\n\n${host.pulls[0].body}\n\nReviewed on Tuesday.`;

  await s.director('POST', `/api/tasks/${key}/review`, { verdict: 'changes', feedback: 'Leave extra.txt out' });
  assert.deepEqual([(await get(key)).status, (await get(key)).pull_request.number], ['todo', 11]);
  // As after "git commit --amend": not a descendant of what was pushed.
  repo.git('branch', '-D', branch);
  const rewritten = commitOn(repo, branch, { 'a.txt': 'second\n' });
  await again(key, rewritten);

  assert.equal(host.pulls.length, 1);
  assert.equal(host.git('rev-parse', `${branch}^{tree}`), repo.git('rev-parse', `${rewritten}^{tree}`), 'exactly the accepted files');
  for (const sha of [commit, rewritten]) assert.equal(host.git('merge-base', sha, branch), sha);
  assertGentle(host);
  const [{ body }] = host.pulls;
  assert.match(body, /^Please look at the totals\.\n\n<!-- ai-kanban -->\nSecond round\n[\s\S]*in round 2[\s\S]*<!-- \/ai-kanban -->\n\nReviewed on Tuesday\.$/);
  assert.equal(body.includes('did it'), false);

  // And a plain third round, on top of the second.
  await s.director('POST', `/api/tasks/${key}/review`, { verdict: 'changes', feedback: 'Once more' });
  const third = commitOn(repo, branch, { 'b.txt': 'third\n' });
  await again(key, third);
  assert.equal(host.git('rev-parse', `${branch}^{tree}`), repo.git('rev-parse', `${third}^{tree}`));
  assert.equal(host.pulls.length, 1);
  assertGentle(host);
  assert.deepEqual((await activityOf(s, key)).filter((a) => a.action.startsWith('pull_request')).map((a) => a.action).sort(), ['pull_request_opened', 'pull_request_updated', 'pull_request_updated']);
});

test('one that was closed is opened again, and after a merge there is a new one', async (t) => {
  const { host, repo, accepted, again } = await hosted(t, s, 'SHUT');
  const { key } = await accepted({ 'a.txt': '1\n' });
  const branch = `kanban/${key.toLowerCase()}`;
  const round = async (files) => {
    await s.director('POST', `/api/tasks/${key}/review`, { verdict: 'changes', feedback: 'More' });
    await again(key, commitOn(repo, branch, files));
  };
  host.pulls[0].state = 'closed';
  await round({ 'a.txt': '2\n' });
  assert.deepEqual(host.pulls.map((p) => p.state), ['open']);
  Object.assign(host.pulls[0], { state: 'closed', merged_at: '2026-01-01T00:00:00Z' });
  await round({ 'a.txt': '3\n' });
  assert.deepEqual(host.pulls.map((p) => [p.number, p.state]), [[11, 'closed'], [12, 'open']]);
  assert.equal((await get(key)).pull_request.number, 12);
});

const lfs = spawnSync('git', ['lfs', 'version']).status === 0;
test('files in Git LFS are sent too, though the push skips the hooks', { skip: !lfs && 'Git LFS isn’t installed' }, async (t) => {
  const { host, repo, accepted } = await hosted(t, s, 'LARGE');
  // As "git lfs install" does it, but for this repo only.
  repo.git('config', 'filter.lfs.clean', 'git-lfs clean -- %f');
  repo.git('config', 'filter.lfs.smudge', 'cat');
  const hook = path.join(repo.dir, '.git', 'hooks', 'pre-push');
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const { key } = await accepted({ '.gitattributes': '*.png filter=lfs -text\n', 'art.png': 'a large picture' });
  assert.equal((await get(key)).merge.state, 'open', JSON.stringify((await get(key)).merge));
  assert.match(host.git('show', `kanban/${key.toLowerCase()}:art.png`), /^version https:\/\/git-lfs/);
  assert.deepEqual([...host.large.values()], ['a large picture']);
});

test('work that is on the host’s base branch already is done', async (t) => {
  const { host, repo, run } = await hosted(t, s, 'THERE');
  const { key, commit } = await work(repo, 'THERE', { 'b.txt': '1\n' });
  host.git('fetch', '-q', repo.dir, `${commit}:main`);
  await review(key, 'accept');
  await run();
  const task = await get(key);
  assert.deepEqual([task.status, task.merge.state, host.pulls.length, host.pushes().length], ['done', 'merged', 0, 0]);
});

test('agents work from the host’s base branch and are told not to push', async (t) => {
  const { host, repo, elsewhere, accepted } = await hosted(t, s, 'START');
  await accepted({ 'b.txt': '1\n' });
  const landed = elsewhere('main', { 'c.txt': 'landed\n' });
  const { key } = (await s.call('POST', '/api/tasks', { project: 'START', title: 'Next', status: 'todo' }, 'ann')).body;
  const briefing = (await s.call('POST', `/api/tasks/${key}/claim`, {}, 'ann')).body;
  assert.equal(briefing.repo.base_branch, 'origin/main');
  assert.match(briefing.workspace.rule, /Never push, and never commit to origin\/main.*opens a pull request on GitHub/);
  // Its command fetches first, with the person's own login (here: a folder), and sets no upstream that a bare "git push" would go to.
  repo.git('remote', 'set-url', 'origin', host.dir);
  execFileSync('/bin/sh', ['-c', briefing.workspace.create], { stdio: 'pipe' });
  assert.equal(repo.git('-C', briefing.workspace.path, 'rev-parse', 'HEAD'), landed);
  assert.equal(repo.git('-C', briefing.workspace.path, 'for-each-ref', '--format=%(upstream)', `refs/heads/${briefing.workspace.branch}`), '');
});

test('a loop that only waits for merges on the host says so', async (t) => {
  const { accepted } = await hosted(t, s, 'WAITS');
  await s.call('POST', '/api/projects/WAITS/loop/start', { goal: 'Ship it', participants: ['ann', 'bob'] }, 'ann');
  const { key } = await accepted({ 'a.txt': '1\n' });
  const turn = (await s.call('POST', '/api/projects/WAITS/loop/next', {}, 'bob')).body;
  assert.equal(turn.action, 'wait');
  assert.match(turn.reason, new RegExp(`${key} is waiting for its pull request to be merged \\(http`));
});

test('text from agents can’t notify people or close issues on the host', () => {
  assert.equal(quiet('Thanks @octocat, fixes #12 and GH-9'), 'Thanks @<!-- -->octocat, fixes #<!-- -->12 and GH-<!-- -->9');
  assert.equal(quiet('Closes https://github.com/acme/app/issues/12.'), 'Closes `https://github.com/acme/app/issues/12.`');
  assert.equal(quiet('run `npm i @types/node` and\n```js\n@decorator // #1\n```'), 'run `npm i @types/node` and\n```js\n@decorator // #1\n```');
  assert.equal(quiet('a <!-- /ai-kanban --> b `<!-- x`'), 'a  b `<! -- x`');
  // Orders for GitLab, at the start of a line however it is reached. Seen on a real one: "/merge" in a description merges.
  assert.equal(quiet('Done.\n/merge\r\n  /close\nsee /docs'), 'Done.\n<!-- -->/merge\n  <!-- -->/close\nsee /docs');
  for (const text of ['/merge', '  /merge', '<!-- x -->/merge', '<!-- x -->  /merge', 'a\r/merge', 'a\u2028/merge', 'a ``` b\n\n/merge\n\n``` c', 'a\n\n    ```\n/merge\n    ```', '~~~\nx\n~~~\n/merge', '```\nx\n```\n/merge']) {
    assert.doesNotMatch(quiet(text), /^\/merge/m, JSON.stringify(text));
  }
  assert.equal(quiet('```sh\n/usr/bin/env node # @x\n```'), '```sh\n/usr/bin/env node # @x\n```');
  // A block that is left open would make text of the next one's code.
  assert.equal(quiet('a\n```\nx'), 'a\n```\nx\n```');
  assert.equal(quiet('a\n~~~~js'), 'a\n~~~~js\n~~~~');
  assert.equal(quiet('Fixes APP-12, implements: issue WEB-3, uses UTF-8'), 'Fixes APP<!-- -->-12, implements: issue WEB<!-- -->-3, uses UTF-8');
  assert.equal(quiet('Closes https://git.lan/a/b/-/work_items/4'), 'Closes `https://git.lan/a/b/-/work_items/4`');
  const task = {
    key: 'A-1',
    title: 'Two\nlines',
    criteria: Array.from({ length: 60 }, (_, i) => ({ text: `c${i}`, done: true, evidence: 'e'.repeat(5000) })),
    handoff: { summary: `${'word '.repeat(10_000)}\n\`\`\`\n${'x\n'.repeat(9000)}`, checks: [], verify: 'v'.repeat(20_000) },
    reviews: [{ event: 'submitted', round: 1, by: 'claude', vendor: 'anthropic', owner: 'ann' }, { event: 'accepted', round: 1, by: 'bob', person: true }],
  };
  const { title, body } = pullRequestText(task);
  assert.equal(title, 'A-1: Two lines');
  assert.ok(body.length <= 65_536, String(body.length));
  assert.ok(body.endsWith('<!-- /ai-kanban -->'));
  const short = pullRequestText({ ...task, criteria: [], handoff: { summary: 's' } }).body;
  assert.match(short, /Built by \*\*claude\*\* \(Anthropic, ann's agent\)\n- Reviewed by \*\*bob\*\* \(a person\), who accepted it\n/);
  assert.equal(updatedBody('someone emptied it', short), null);
});

test('addresses of repositories, and who gets to see the login', () => {
  const at = (url) => Object.values(parseRemote(url) ?? {}).join(' ');
  assert.equal(at('https://github.com/acme/app.git'), 'https github.com acme/app');
  assert.equal(at('https://me:secret@GitHub.com/acme/app/'), 'https github.com acme/app');
  assert.equal(at('git@github.com:acme/app.git'), 'ssh github.com acme/app');
  assert.equal(at('ssh://git@ghe.example.com:2222/acme/app'), 'ssh ghe.example.com acme/app');
  for (const url of ['/srv/app.git', '../app', 'C:\\app', 'file:///srv/app', '', '-oProxyCommand=x:acme/app', 'ssh://-oProxyCommand=x/acme/app']) assert.equal(parseRemote(url), null, url);
  const opts = parseRunnerArgs([], { KANBAN_GITHUB_TOKEN: 't' }, { KANBAN_GITHUB_URL: 'https://ghe.example.com' });
  assert.deepEqual(opts.hosts.github, { token: 't', url: 'https://ghe.example.com', ca: '' });
  // Not the agents, and not the checks, which run what agents wrote.
  for (const name of ['KANBAN_GITHUB_TOKEN', 'KANBAN_GITLAB_TOKEN']) {
    assert.equal(name in agentEnv({}, { [name]: 't' }), false);
    assert.equal(name in childEnv({ [name]: 't' }), false);
  }
});
