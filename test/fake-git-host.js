// Git hosts for tests, on localhost: a real git server over HTTP (git's own http-backend) that wants a login, and as much of GitHub's or
// GitLab's API as the runner uses, at the address a server of your own has it. No test needs the internet. What the GitLab here does was
// seen on a real one (GitLab CE 19.7).
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { runnerKit } from './runner-helpers.js';

export const TOKEN = 'ghp_only-for-this-fake-host';
// The tests must not find the login of whoever runs them.
export const GITLAB_TOKEN = 'glpat-only-for-this-fake-host';
for (const name of ['GH_TOKEN', 'GITHUB_TOKEN', 'KANBAN_GITHUB_TOKEN', 'KANBAN_GITHUB_URL', 'GITLAB_TOKEN', 'GITLAB_HOST', 'KANBAN_GITLAB_TOKEN', 'KANBAN_GITLAB_URL', 'KANBAN_CA_FILE', 'NODE_EXTRA_CA_CERTS', 'GIT_SSL_CAINFO']) delete process.env[name];
// Nor the settings of their git, which can hold one.
process.env.GIT_CONFIG_GLOBAL = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-no-git-')), 'config');
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GH_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-no-gh-'));

const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const body = async (req) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
};

// {url, origin, dir, pulls, calls, pushes(), hosts, close} for the repository acme/app. Change token, canPush, down or drop to make trouble.
export const fakeGitHub = () => fakeHost('github');
// The same with GitLab's API, for the project acme/shop/app, whose pulls are merge requests as GitLab gives them. at: the folder it is in.
// tls: {key, cert}. It also counts orders: what it was told to do by a line such as "/merge".
export const fakeGitLab = (opts = {}) => fakeHost('gitlab', opts);

async function fakeHost(kind, { at = '', tls = null } = {}) {
  const lab = kind === 'gitlab';
  const name = lab ? 'acme/shop/app' : 'acme/app';
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-git-host-'));
  const dir = path.join(root, `${name}.git`);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '--bare', '-b', 'main');
  git(dir, 'config', 'http.receivepack', 'true');
  // It allows force, so that a test sees it when one is used.
  git(dir, 'config', 'receive.denyNonFastForwards', 'false');
  const log = path.join(root, 'pushes.log');
  const refuse = path.join(root, 'refuse');
  fs.writeFileSync(log, '');
  fs.writeFileSync(path.join(dir, 'hooks', 'update'), `#!/bin/sh\nif [ -f '${refuse}' ]; then cat '${refuse}' >&2; exit 1; fi\necho "$1 $2 $3" >> '${log}'\n`, { mode: 0o755 });

  const host = {
    dir,
    token: lab ? GITLAB_TOKEN : TOKEN,
    canPush: true,
    down: false,
    drop: null, // "POST": does what it is asked, and the answer never arrives
    pulls: [],
    calls: [],
    large: new Map(), // files of Git LFS, by their hash
    git: (...args) => git(dir, ...args),
    refuse: (why) => (why ? fs.writeFileSync(refuse, `${why}\n`) : fs.rmSync(refuse, { force: true })),
    pushes: () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => l.split(' ')).map(([ref, from, to]) => ({ ref, from, to })),
  };

  function api(method, route, query, input) {
    if (route === '') return [200, { full_name: 'acme/app', default_branch: 'main', permissions: { push: host.canPush, pull: true } }];
    const brief = (p) => ({ ...p, html_url: `${host.url}/acme/app/pull/${p.number}` });
    if (route === '/pulls' && method === 'GET') {
      return [200, host.pulls.filter((p) => `acme:${p.head.ref}` === query.get('head') && (query.get('state') === 'all' || p.state === query.get('state'))).map(brief).reverse()];
    }
    if (route === '/pulls' && method === 'POST') {
      const refused = (message) => [422, { message: 'Validation Failed', errors: [{ resource: 'PullRequest', code: 'custom', message }] }];
      if (host.pulls.some((p) => p.state === 'open' && p.head.ref === input.head)) return refused(`A pull request already exists for acme:${input.head}.`);
      if (!host.git('for-each-ref', `refs/heads/${input.head}`)) return refused('Head sha can\'t be blank');
      const pull = { number: 11 + host.pulls.length, state: 'open', merged_at: null, title: input.title, body: input.body, head: { ref: input.head }, base: { ref: input.base } };
      host.pulls.push(pull);
      return [201, brief(pull)];
    }
    const pull = host.pulls.find((p) => route === `/pulls/${p.number}`);
    if (pull && method === 'PATCH') return [200, brief(Object.assign(pull, input))];
    return [404, { message: 'Not Found' }];
  }

  Object.assign(host, { project: {}, orders: [], slow: 0 });
  function labApi(method, route, query, input) {
    if (route === '/projects/acme%2Fshop%2Fapp' && method === 'GET') {
      return [200, { id: 7, path_with_namespace: name, default_branch: 'main', ssh_url_to_repo: `git@127.0.0.1:${name}.git`, archived: false, merge_requests_access_level: 'enabled', permissions: { project_access: { access_level: host.canPush ? 30 : 20 }, group_access: null }, ...host.project }];
    }
    if (!route.startsWith('/projects/7/merge_requests')) return [404, { message: '404 Project Not Found' }];
    const brief = (m) => ({ ...m, web_url: `${host.url}/${name}/-/merge_requests/${m.iid}` });
    // As GitLab does: a line that starts with an order is carried out and taken out, except in a block of code.
    const obey = (text) =>
      text
        .split(/(^```[^\n]*\n[\s\S]*?^```$)/m)
        .map((part, i) => (i % 2 ? part : part.replace(/^\/([a-z_]+)\b.*\n?/gim, (line) => (host.orders.push(line.trim()), ''))))
        .join('');
    const rest = route.slice('/projects/7/merge_requests'.length);
    if (rest === '' && method === 'GET') return [200, host.pulls.filter((m) => m.source_branch === query.get('source_branch') && (query.get('state') === 'all' || m.state === query.get('state'))).map(brief).reverse()];
    if (rest === '' && method === 'POST') {
      if (host.slow > 0 || !host.git('for-each-ref', `refs/heads/${input.source_branch}`)) return (host.slow -= 1), [400, { message: { source_branch: ['does not exist'] } }];
      if (host.pulls.some((m) => m.state === 'opened' && m.source_branch === input.source_branch)) return [409, { message: ['Another open merge request already exists for this source branch: !11'] }];
      const made = { iid: 11 + host.pulls.length, state: 'opened', source_project_id: 7, title: input.title, description: obey(input.description), source_branch: input.source_branch, target_branch: input.target_branch };
      host.pulls.push(made);
      return [201, brief(made)];
    }
    const mr = host.pulls.find((m) => rest === `/${m.iid}`);
    if (!mr || method !== 'PUT') return [404, { message: '404 Not found' }];
    if (input.description !== undefined) mr.description = obey(input.description);
    if (input.state_event === 'reopen') mr.state = 'opened';
    return [200, brief(mr)];
  }

  const answer = async (req, res) => {
    const url = new URL(req.url, host.url);
    const input = await body(req);
    if (host.down) return req.socket.destroy();
    if (host.answer) return host.answer(req, res);
    const auth = req.headers.authorization ?? '';
    if (lab) {
      if (!url.pathname.startsWith(`${at}/`)) return res.writeHead(404).end('Not here');
      url.pathname = url.pathname.slice(at.length);
      if (url.pathname.startsWith('/api/v4/')) {
        host.calls.push({ method: req.method, path: url.pathname, auth });
        const send = ([status, data]) => (res.writeHead(status, { 'content-type': 'application/json' }), res.end(JSON.stringify(data)));
        if (auth !== `Bearer ${host.token}`) return send([401, { message: '401 Unauthorized' }]);
        return send(labApi(req.method, url.pathname.slice('/api/v4'.length), url.searchParams, input.length ? JSON.parse(input) : {}));
      }
    }
    if (url.pathname.startsWith('/api/v3/')) {
      host.calls.push({ method: req.method, path: url.pathname, auth });
      const send = ([status, data]) => (res.writeHead(status, { 'content-type': 'application/json' }), res.end(JSON.stringify(data)));
      if (auth !== `Bearer ${host.token}`) return send([401, { message: 'Bad credentials' }]);
      if (!url.pathname.startsWith('/api/v3/repos/acme/app')) return send([404, { message: 'Not Found' }]);
      const answer = api(req.method, url.pathname.slice('/api/v3/repos/acme/app'.length), url.searchParams, input.length ? JSON.parse(input) : {});
      return host.drop === req.method ? req.socket.destroy() : send(answer);
    }
    // Git LFS: which files it still needs, and those files.
    if (url.pathname.startsWith('/lfs/')) return host.large.set(path.basename(url.pathname), input.toString()), res.writeHead(200).end();
    const login = Buffer.from(auth.replace(/^Basic /, ''), 'base64').toString();
    if (login !== `${lab ? 'oauth2' : 'x-access-token'}:${host.token}`) return res.writeHead(401, { 'www-authenticate': 'Basic realm="fake"' }).end();
    if (!host.canPush && /receive-pack/.test(req.url)) return res.writeHead(403).end('Permission to acme/app.git denied to someone.');
    if (url.pathname.endsWith('/info/lfs/objects/batch')) {
      const objects = JSON.parse(input).objects.map((o) => ({ ...o, ...(!host.large.has(o.oid) && { actions: { upload: { href: `${host.url}/lfs/${o.oid}` } } }) }));
      return res.writeHead(200, { 'content-type': 'application/vnd.git-lfs+json' }).end(JSON.stringify({ transfer: 'basic', objects }));
    }
    if (url.pathname.includes('/info/lfs/')) return res.writeHead(404).end();
    const child = spawn('git', ['http-backend'], {
      env: {
        PATH: process.env.PATH,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: '1',
        REMOTE_USER: 'someone',
        REQUEST_METHOD: req.method,
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: req.headers['content-type'] ?? '',
        CONTENT_LENGTH: String(input.length),
        ...(req.headers['content-encoding'] && { HTTP_CONTENT_ENCODING: req.headers['content-encoding'] }),
        ...(req.headers['git-protocol'] && { GIT_PROTOCOL: req.headers['git-protocol'] }),
      },
    });
    const chunks = [];
    child.stdout.on('data', (c) => chunks.push(c));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    child.on('close', () => {
      const out = Buffer.concat(chunks);
      const split = out.indexOf('\r\n\r\n');
      const headers = Object.fromEntries(out.subarray(0, split).toString().split('\r\n').map((l) => l.split(/:\s*/, 2)));
      const { Status: status = '200', ...rest } = headers;
      res.writeHead(parseInt(status, 10), rest).end(out.subarray(split + 4));
    });
  };
  const server = tls ? https.createServer(tls, answer) : http.createServer(answer);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  host.url = `${tls ? 'https' : 'http'}://127.0.0.1:${server.address().port}${at}`;
  host.origin = `${host.url}/${name}.git`;
  host.hosts = { [kind]: { token: host.token, url: host.url } };
  host.close = () => {
    server.closeAllConnections();
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  };
  return host;
}

// A project whose repo has the fake host as its origin, with main pushed to it.
export async function hosted(t, s, key, settings = {}, opts = {}) {
  const kit = runnerKit(() => s);
  const { work, review } = kit;
  const host = await fakeHost(settings.pull_requests ?? 'github', opts);
  t.after(() => host.close());
  const repo = await kit.project(key, { pull_requests: 'github', verification: false, ...settings });
  repo.git('remote', 'add', 'origin', host.origin);
  host.git('fetch', '-q', repo.dir, 'main:main');
  const run = (opts = {}) => kit.run(key, s, { hosts: host.hosts, ...opts });
  const prove = () => (settings.verification ? run() : null);
  // Submitted, accepted, and then whatever the runner makes of it.
  const accepted = async (files, extra) => {
    const done = await work(repo, key, files, extra);
    await prove();
    const res = await review(done.key, 'accept');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return { ...done, log: await run() };
  };
  const again = async (task, commit) => {
    await s.call('POST', `/api/tasks/${task}/claim`, {}, 'ann');
    const res = await s.call('POST', `/api/tasks/${task}/submit`, { summary: 'Second round', commit, checks: [{ name: 'test', passed: true }] }, 'ann');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    await prove();
    assert.equal((await review(task, 'accept')).status, 200);
    return run();
  };
  // Pushes from another clone, as a person on the team would.
  const elsewhere = (branch, files) => {
    const dir = path.join(root(host), `clone-${branch.replaceAll('/', '-')}-${Date.now()}`);
    repo.git('clone', '-q', '-b', branch, host.dir, dir);
    for (const [f, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), content);
    repo.git('-C', dir, 'add', '-A');
    repo.git('-C', dir, '-c', 'user.name=p', '-c', 'user.email=p@p', 'commit', '-q', '-m', 'by a person');
    repo.git('-C', dir, 'push', '-q', 'origin', branch);
    return repo.git('-C', dir, 'rev-parse', 'HEAD');
  };
  return { host, repo, run, accepted, again, elsewhere };
}
export async function activityOf(s, key) {
  return (await s.call('GET', `/api/activity?task=${key}`)).body;
}
// The folder of a fake host: there, a test's clones go with it.
const root = (host) => host.dir.slice(0, host.dir.lastIndexOf('/acme/'));
// Every push so far went to a task's branch and only added to it.
export function assertGentle(host) {
  for (const { ref, from, to } of host.pushes()) {
    assert.match(ref, /^refs\/heads\/kanban\/[a-z0-9]+-\d+$/);
    if (!/^0+$/.test(from)) assert.equal(host.git('merge-base', from, to), from, `${ref} was pushed with force`);
  }
}
