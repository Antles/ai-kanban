// Merge requests on GitLab, also on a server of your own with a certificate from your own authority. The server is a fake one that does what
// a real one was seen to do. What GitHub and GitLab share is in pull-requests.test.js and pull-request-trouble.test.js.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { HOSTS } from '../scripts/git-hosts.js';
import { parseRunnerArgs } from '../scripts/runner.js';
import { GITLAB_TOKEN, activityOf, assertGentle, fakeGitLab, hosted } from './fake-git-host.js';
import { startServer } from './helpers.js';
import { runnerKit } from './runner-helpers.js';

let s;
let dir;
before(async () => {
  s = await startServer();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-gitlab-'));
});
after(async () => {
  await s.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
const { get, work, review } = runnerKit(() => s);
const GITLAB = { pull_requests: 'gitlab' };

// An authority of a company's own, and a certificate from it for a name: {ca: file, key, cert}.
// The two have different names: with the same one, a certificate made by macOS's own openssl (LibreSSL) counts as self-signed.
const noOpenssl = spawnSync('openssl', ['version']).status !== 0 && 'openssl isn’t installed';
function authority(name, san = 'IP:127.0.0.1') {
  const at = (f) => path.join(dir, `${name}-${f}`);
  const ssl = (...args) => execFileSync('openssl', args, { stdio: 'ignore' });
  ssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', `/CN=${name} authority`, '-keyout', at('ca.key'), '-out', at('ca.pem'));
  ssl('req', '-newkey', 'rsa:2048', '-nodes', '-subj', `/CN=${name}`, '-keyout', at('key'), '-out', at('csr'));
  fs.writeFileSync(at('ext'), `subjectAltName=${san}\nbasicConstraints=CA:FALSE\n`);
  ssl('x509', '-req', '-in', at('csr'), '-CA', at('ca.pem'), '-CAkey', at('ca.key'), '-CAcreateserial', '-days', '2', '-extfile', at('ext'), '-out', at('cert'));
  return { ca: at('ca.pem'), key: fs.readFileSync(at('key')), cert: fs.readFileSync(at('cert')) };
}
const problemOf = async (key, run, opts) => {
  await s.director('POST', `/api/tasks/${key}/pull-request/retry`);
  await run(opts);
  const { status, merge } = await get(key);
  assert.equal(status, 'review');
  return `${merge.problem}\n${merge.fix ?? ''}`;
};

test('accepted work becomes a merge request with the same information, and another round updates it', async (t) => {
  const { host, repo, accepted, again } = await hosted(t, s, 'LAB', { ...GITLAB, verification: true }, { at: '/gitlab' });
  host.slow = 2; // Right after the push, GitLab doesn't know the branch yet.
  const text = 'Adds the total.\n\n/merge\n/close\n\nAsk @someone about #7.\n\n```sh\n/usr/bin/env node\n```';
  const { key, commit, log } = await accepted({ 'a.txt': 'total\n' }, { summary: text });
  assert.match(String(log), /opened merge request 11/);
  const [mr] = host.pulls;
  assert.deepEqual([host.pulls.length, mr.title.startsWith(`${key}: `), mr.source_branch, mr.target_branch], [1, true, `kanban/${key.toLowerCase()}`, 'main']);
  assert.equal(host.git('rev-parse', mr.source_branch), commit);
  for (const part of ['Adds the total.', '- Built by **ann**', '- Reviewed by **', '| Check | Result | Seen by |', `The runner, on a clean checkout of ${commit.slice(0, 10)}`]) assert.ok(mr.description.includes(part), `${part}\n--- isn't in ---\n${mr.description}`);
  assert.deepEqual(host.orders, [], 'what an agent wrote is never an order');
  assert.ok(mr.description.includes('```sh\n/usr/bin/env node\n```'));
  assertGentle(host);

  const task = await get(key);
  assert.deepEqual([task.status, task.merge.state, task.merge.host, task.pull_request.host], ['review', 'open', 'gitlab', 'gitlab']);
  assert.equal(task.pull_request.url, `${host.url}/acme/shop/app/-/merge_requests/11`);
  const opened = (await activityOf(s, key)).find((a) => a.action === 'pull_request_opened');
  assert.equal(opened.detail.host, 'gitlab');
  const taken = await s.call('POST', `/api/tasks/${key}/claim-review`, {}, 'gemini');
  assert.match(taken.body.error, /its merge request is open/);

  mr.description = `From a person.\n\n${mr.description}`;
  mr.state = 'closed';
  assert.equal((await s.director('POST', `/api/tasks/${key}/review`, { verdict: 'changes', feedback: 'More' })).status, 200);
  repo.git('checkout', '-q', `kanban/${key.toLowerCase()}`);
  const next = repo.commit({ 'a.txt': 'total 2\n' }, 'more');
  repo.git('checkout', '-q', 'main');
  await again(key, next);
  assert.deepEqual([host.pulls.length, mr.state, host.git('rev-parse', mr.source_branch)], [1, 'opened', next]);
  assert.match(mr.description, /^From a person\.\n\n<!-- ai-kanban -->\nSecond round/);

  // A branch of the same name in a fork is somebody else's.
  host.pulls.push({ ...mr, iid: 40, source_project_id: 99 });
  const host2 = await HOSTS.gitlab.connect(host.origin, host.hosts.gitlab);
  assert.deepEqual((await host2.find(mr.source_branch)).map((p) => p.number), [11]);
});

test('agents and the Inbox hear of merge requests, not pull requests', async (t) => {
  const { host, repo, run } = await hosted(t, s, 'WORDS', GITLAB);
  const { body } = await s.call('POST', '/api/tasks', { project: 'WORDS', title: 'T', status: 'todo' }, 'ann');
  assert.match((await get(body.key)).workspace.rule, /opens a merge request on GitLab/);
  await s.director('POST', `/api/tasks/${body.key}/move`, { status: 'done' });
  const { key } = await work(repo, 'WORDS', { 'a.txt': '1\n' });
  await review(key, 'accept');
  await run({ hosts: { gitlab: { url: host.url } } });
  const { merge } = await get(key);
  assert.match(merge.problem, /isn't signed in to GitLab/);
  assert.match(merge.fix, new RegExp(`KANBAN_GITLAB_TOKEN.*KANBAN_GITLAB_URL=${host.url}\``, 's'));
  assert.deepEqual(host.calls, []);
  const { items } = (await s.director('GET', '/api/projects/WORDS/inbox')).body;
  assert.deepEqual(items.map((i) => [i.kind, i.host]), [['pull_request', 'gitlab']]);
  await s.director('POST', `/api/tasks/${key}/pull-request/retry`);
  await run();
  await s.director('POST', '/api/projects/WORDS/loop/start', { goal: 'Ship', participants: ['ann', 'bob'] });
  assert.match((await s.call('POST', '/api/projects/WORDS/loop/next', {}, 'bob')).body.reason, /waiting for its merge request to be merged/);
});

test('a certificate from a company’s own authority works once it is named, and is checked all the same', { skip: noOpenssl }, async (t) => {
  const own = authority('company');
  const { host, repo, run } = await hosted(t, s, 'CERT', GITLAB, { tls: own });
  const { key, commit } = await work(repo, 'CERT', { 'a.txt': '1\n' });
  await review(key, 'accept');
  const using = (ca) => ({ hosts: { gitlab: { ...host.hosts.gitlab, ca } } });
  const unknown = await problemOf(key, run, using(''));
  assert.match(unknown, /Can't reach GitLab at 127\.0\.0\.1:\d+ \(.*certificate/i);
  assert.match(unknown, /KANBAN_CA_FILE=.*Don't turn certificate checks off/s);
  assert.match(await problemOf(key, run, using(path.join(dir, 'nothing'))), /KANBAN_CA_FILE is .*nothing, and there is no certificate to read there/);
  assert.match(await problemOf(key, run, using(authority('another').ca)), /certificate/);
  // Nobody can switch it off by the way.
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  t.after(() => delete process.env.NODE_TLS_REJECT_UNAUTHORIZED);
  assert.match(await problemOf(key, run, using('')), /certificate/);
  delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  assert.deepEqual([host.calls, host.pushes()], [[], []], 'the login went nowhere');

  await s.director('POST', `/api/tasks/${key}/pull-request/retry`);
  await run(using(own.ca));
  assert.equal((await get(key)).merge.state, 'open', JSON.stringify((await get(key)).merge));
  assert.equal(host.git('rev-parse', `kanban/${key.toLowerCase()}`), commit);

  // Known to git only, as after "git clone -c http.sslCAInfo=...".
  repo.git('config', 'http.sslCAInfo', own.ca);
  const second = await work(repo, 'CERT', { 'b.txt': '1\n' });
  await review(second.key, 'accept');
  await run(using(''));
  assert.equal((await get(second.key)).merge.state, 'open', JSON.stringify((await get(second.key)).merge));
});

test('a certificate for another name is refused, whoever signed it', { skip: noOpenssl }, async (t) => {
  const wrong = authority('wrong', 'DNS:git.example.com');
  const host = await fakeGitLab({ tls: wrong });
  t.after(() => host.close());
  const client = await HOSTS.gitlab.connect(host.origin, { ...host.hosts.gitlab, ca: wrong.ca });
  await assert.rejects(client.about(), (err) => /altnames/i.test(err.message) && /another name/.test(err.fix));
  assert.deepEqual(host.calls, []);
});

test('the token goes to its own server only', async (t) => {
  const host = await fakeGitLab({ at: '/gitlab' });
  t.after(() => host.close());
  const { gitlab } = HOSTS;
  const opts = host.hosts.gitlab;
  const base = new URL(host.url).origin;
  await assert.rejects(gitlab.connect('https://gitlab.com/acme/app.git', opts), /isn't signed in to GitLab \(gitlab\.com\)/);
  await assert.rejects(gitlab.connect('https://evil.example/gitlab/acme/shop/app.git', opts), /isn't signed in to GitLab \(evil\.example\)/);
  await assert.rejects(gitlab.connect(`${base}/other/acme/app.git`, opts), /outside http.*\/gitlab\) isn't a GitLab project/);
  for (const remote of ['/srv/app.git', 'https://gitlab.com/app']) await assert.rejects(gitlab.connect(remote, opts), /isn't a GitLab project/);
  await assert.rejects(gitlab.connect(host.origin, { token: 't', url: 'https://' }), /isn't the address of a git host/);

  // git gets it for this address, and nothing over ssh.
  const https = await gitlab.connect(host.origin, opts);
  assert.ok(Object.values(https.gitEnv).includes(`http.${host.url}/.extraHeader`), JSON.stringify(Object.keys(https.gitEnv)));
  const ssh = await gitlab.connect('git@127.0.0.1:acme/shop/app.git', opts);
  assert.deepEqual([ssh.gitEnv, ssh.loginFix, (await ssh.about()).canPush], [{}, undefined, true]);
  // The name for ssh can be another one, if the server says that it is its own.
  host.project = { ssh_url_to_repo: 'ssh://git@ssh.example.test:2222/acme/shop/app.git' };
  assert.equal((await (await gitlab.connect('ssh://git@ssh.example.test:2222/acme/shop/app.git', opts)).about()).base, 'main');
  await assert.rejects((await gitlab.connect('git@another.example.test:acme/shop/app.git', opts)).about(), /another\.example\.test\/acme\/shop\/app, not on 127/);

  // An answer that sends the request elsewhere is not followed.
  const heard = [];
  const other = http.createServer((req, res) => (heard.push(req.headers.authorization), res.end('{}')));
  await new Promise((r) => other.listen(0, '127.0.0.1', r));
  t.after(() => other.close());
  host.answer = (req, res) => res.writeHead(302, { location: `http://127.0.0.1:${other.address().port}/users/sign_in` }).end();
  await assert.rejects((await gitlab.connect(host.origin, opts)).about(), /sends requests on to http:.*sign_in/);
  assert.deepEqual(heard, []);
  host.answer = (req, res) => res.end('<html>A portal</html>');
  await assert.rejects((await gitlab.connect(host.origin, opts)).about(), /What answers at .* isn't GitLab/);
});

test('where the token comes from', async () => {
  const { gitlab } = HOSTS;
  const lab = new URL('https://git.lan');
  const com = new URL('https://gitlab.com');
  const none = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1' };
  assert.equal(await gitlab.token(lab, { token: 'a', url: 'git.lan' }, none), 'a');
  assert.equal(await gitlab.token(com, { token: 'a', url: 'git.lan' }, none), null);
  assert.equal(await gitlab.token(com, {}, { ...none, GITLAB_TOKEN: 'b' }), 'b');
  assert.equal(await gitlab.token(lab, {}, { ...none, GITLAB_TOKEN: 'b' }), null, 'that one is for gitlab.com');
  assert.equal(await gitlab.token(lab, {}, { ...none, GITLAB_TOKEN: 'b', GITLAB_HOST: 'git.lan' }), 'b');
  // What git has for this address: a token, not somebody's password.
  const store = path.join(dir, 'credentials');
  const config = path.join(dir, 'gitconfig');
  fs.writeFileSync(config, `[credential]\n\thelper = store --file ${store}\n`);
  const env = { ...none, GIT_CONFIG_GLOBAL: config };
  for (const [login, found] of [['oauth2:abc', 'abc'], ['ann:glpat-1', 'glpat-1'], ['ann:hunter2', null]]) {
    fs.writeFileSync(store, `https://${login}@git.lan\n`);
    assert.equal(await gitlab.token(lab, {}, env), found, login);
  }
  assert.equal(await gitlab.token(new URL('https://other.lan'), {}, env), null);

  const opts = parseRunnerArgs([], { KANBAN_GITLAB_TOKEN: 't', KANBAN_CA_FILE: '/ca.pem' }, { KANBAN_GITLAB_URL: 'https://git.lan' });
  assert.deepEqual(opts.hosts.gitlab, { token: 't', url: 'https://git.lan', ca: '/ca.pem' });
  assert.equal(opts.hosts.github.ca, '/ca.pem');
});

test('what GitLab refuses is said in words that help', async (t) => {
  const { host, repo, run } = await hosted(t, s, 'NOPE', GITLAB);
  const { key } = await work(repo, 'NOPE', { 'a.txt': '1\n' });
  await review(key, 'accept');
  const says = (status, data, headers = {}) => (host.answer = (req, res) => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(typeof data === 'string' ? data : JSON.stringify(data)));
  says(403, { error: 'insufficient_scope', error_description: 'The request requires higher privileges', scope: 'api' });
  assert.match(await problemOf(key, run), /lacks the `api` scope/);
  says(429, 'Retry later\n');
  assert.match(await problemOf(key, run), /request limit is used up\n.*tries again by itself/);
  says(500, { message: { base: ['is broken', 'and sad'] } });
  assert.match(await problemOf(key, run), /GitLab answered 500: base is broken: and sad/);
  host.answer = null;
  host.token = 'glpat-another';
  assert.match(await problemOf(key, run), /GitLab refused the login/);
  host.token = GITLAB_TOKEN;
  host.canPush = false;
  assert.match(await problemOf(key, run), /may read acme\/shop\/app, but not push to it/);
  host.canPush = true;
  host.project = { archived: true };
  assert.match(await problemOf(key, run), /is archived on GitLab/);
  host.project = { merge_requests_access_level: 'disabled' };
  assert.match(await problemOf(key, run), /Merge requests are switched off/);
  host.project = {};
  host.refuse('GitLab: You are not allowed to push code to protected branches on this project.');
  assert.match(await problemOf(key, run), /protected branches[\s\S]*has to be allowed to push to acme\/shop\/app\. Make an access token/);
  assert.equal(host.pulls.length, 0);
  const seen = JSON.stringify([await get(key), await activityOf(s, key)]);
  for (const secret of [GITLAB_TOKEN, 'glpat-another', Buffer.from(`oauth2:${GITLAB_TOKEN}`).toString('base64')]) assert.equal(seen.includes(secret), false);

  // Only what is wrong with the commits goes back to the agent.
  host.refuse('GitLab: Commit message does not follow the pattern "^APP-"');
  await s.director('POST', `/api/tasks/${key}/pull-request/retry`);
  await run();
  const back = await get(key);
  assert.deepEqual([back.status, back.rework], ['todo', true]);
  assert.match(back.comments.at(-1).body, /GitLab refuses these commits:[\s\S]*does not follow the pattern/);
});
