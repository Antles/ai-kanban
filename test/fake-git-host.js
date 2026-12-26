// Git hosts for tests, on localhost: git's own server programs over HTTP, which want a login, and as much of GitHub's or
// GitLab's API as the runner uses, at the address a server of your own has it. No test needs the internet. What the GitLab here does was
// seen on a real one (GitLab CE 19.7).
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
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
//
// What people do there, the same for both: say(number, who, text, {path, line}), ask(number, who, text) for changes, approve(number, who),
// merge(number, who, {squash}), shut(number, who), and check(number, name, state, url) for a check's result (failed, passed or pending).
// roles says what somebody is to the repository: "member", "bot", or nothing. Without it, it is a private one.
// limit: {limit, remaining, reset} is in the headers of every answer; with remaining 0 there is no other answer.
export const fakeGitHub = () => fakeHost('github');
// The same with GitLab's API, for the project acme/shop/app, whose pulls are merge requests as GitLab gives them. at: the folder it is in.
// tls: {key, cert}. listen: {name, host, port}, for others than this machine. people: {token: name}, who can sign in as well and merge with
// PUT .../merge, as they would on GitLab. It also counts orders: what it was told to do by a line such as "/merge".
export const fakeGitLab = (opts = {}) => fakeHost('gitlab', opts);

async function fakeHost(kind, { at = '', tls = null, listen = {}, people = {} } = {}) {
  const lab = kind === 'gitlab';
  const name = lab ? 'acme/shop/app' : 'acme/app';
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-git-host-'));
  const dir = path.join(root, `${name}.git`);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '--bare', '-b', 'main');
  // It allows force, so that a test sees it when one is used.
  git(dir, 'config', 'receive.denyNonFastForwards', 'false');
  const log = path.join(root, 'pushes.log');
  const refuse = path.join(root, 'refuse');
  fs.writeFileSync(log, '');
  fs.writeFileSync(path.join(dir, 'hooks', 'update'), `#!/bin/sh\nif [ -f '${refuse}' ]; then cat '${refuse}' >&2; exit 1; fi\necho "$1 $2 $3" >> '${log}'\n`, { mode: 0o755 });

  // Where a branch is there, without a git process for each time that somebody asks.
  const fileOf = (branch) => path.join(dir, 'refs', 'heads', branch);
  const headOf = (branch) => fs.readFileSync(fileOf(branch), 'utf8').trim();

  const host = {
    dir,
    token: lab ? GITLAB_TOKEN : TOKEN,
    canPush: true,
    down: false,
    roles: null,
    limit: null,
    later: null, // seconds, for Retry-After
    noChecks: false,
    drop: null, // "POST": does what it is asked, and the answer never arrives
    opening: null, // called once and waited for, when somebody opens a pull request, before it is there
    broken: null, // /\/11$/: what is asked there gets no answer but an error
    asked: null, // called once, when somebody asks which pull requests a branch has
    noPulls: false, // GitHub's answer to a token that may push but not open a pull request
    pulls: [],
    calls: [],
    large: new Map(), // files of Git LFS, by their hash
    git: (...args) => git(dir, ...args),
    refuse: (why) => (why ? fs.writeFileSync(refuse, `${why}\n`) : fs.rmSync(refuse, { force: true })),
    pull: (n) => host.pulls.find((p) => (p.number ?? p.iid) === n),
    head: (p) => headOf(lab ? p.source_branch : p.head.ref),
    say: (n, by, text, at = {}) => host.pull(n).wrote.push({ id: next(), by, text, when: when(), ...at }),
    ask: (n, by, text = '') => host.pull(n).wrote.push({ id: next(), by, text, when: when(), verdict: 'CHANGES_REQUESTED' }),
    approve: (n, by) => host.pull(n).wrote.push({ id: next(), by, text: '', when: when(), verdict: 'APPROVED' }),
    check: (n, name, state, url = `https://ci.example/${name}`) => (host.pull(n).checks[name] = { state, url, sha: host.head(host.pull(n)) }),
    shut: (n, by) => Object.assign(host.pull(n), { state: 'closed', closed_at: when(), closer: by }),
    // As a person's button there does, in a repository without a checkout: into the branch that it goes to.
    merge(n, by, { squash = false } = {}) {
      const p = host.pull(n);
      const base = lab ? p.target_branch : p.base.ref;
      const [main, head] = [headOf(base), host.head(p)];
      const tree = host.git('merge-tree', '--write-tree', main, head);
      const sha = host.git('-c', 'user.name=p', '-c', 'user.email=p@p', 'commit-tree', tree, '-p', main, ...(squash ? [] : ['-p', head]), '-m', `Merge ${n}`);
      host.git('update-ref', `refs/heads/${base}`, sha);
      Object.assign(p, lab ? { state: 'merged' } : { state: 'closed' }, { merged_at: when(), merger: by, merged_as: sha });
      return sha;
    },
    pushes: () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => l.split(' ')).map(([ref, from, to]) => ({ ref, from, to })),
  };

  let ids = 100;
  const next = () => (ids += 1);
  const meanwhile = () => {
    const { asked } = host;
    host.asked = null;
    asked?.();
  };
  const opens = async (method, path) => {
    const { opening } = host;
    if (!opening || method !== 'POST' || !/\/(pulls|merge_requests)$/.test(path)) return;
    host.opening = null;
    await opening();
  };
  const when = () => new Date().toISOString();
  const roleOf = (by) => (host.roles ? (host.roles[by] ?? 'nobody') : 'member');
  const page = (all, query) => all.slice((Number(query.get('page') ?? 1) - 1) * Number(query.get('per_page') ?? 30)).slice(0, Number(query.get('per_page') ?? 30));

  // What the runner reads there later. On GitHub in four places, on GitLab in one.
  function results(route, query) {
    const [, n, what] = route.match(/^\/(?:pulls|issues)\/(\d+)(?:\/(\w+))?$/) ?? [];
    const p = n && host.pull(Number(n));
    const user = (by) => ({ login: by, type: roleOf(by) === 'bot' ? 'Bot' : 'User' });
    const written = (c) => ({ id: c.id, user: user(c.by), body: c.text, author_association: roleOf(c.by) === 'member' ? 'MEMBER' : 'NONE', html_url: `${host.url}/acme/app/pull/${n}#c${c.id}`, created_at: c.when });
    if (p && route === `/pulls/${n}`) return { ...p, html_url: `${host.url}/acme/app/pull/${n}`, head: { ...p.head, sha: host.head(p) }, base: { ...p.base, repo: { private: !host.roles } }, merged_by: p.merger ? user(p.merger) : null, merge_commit_sha: p.merged_as ?? null };
    if (p && route === `/issues/${n}`) return { number: p.number, closed_by: p.closer ? user(p.closer) : null };
    if (p && what === 'reviews') return page(p.wrote.filter((c) => c.verdict).map(({ verdict, when: at, ...c }) => ({ ...written({ ...c, when: at }), state: verdict, submitted_at: at })), query);
    if (p && what === 'comments') return page(p.wrote.filter((c) => !c.verdict && Boolean(c.path) === route.startsWith('/pulls')).map((c) => ({ ...written(c), ...(c.path && { path: c.path, line: c.line ?? null, original_line: c.line }) })), query);
    const person = route.match(/^\/collaborators\/(.+)\/permission$/)?.[1];
    if (person) return { permission: 'read', role_name: 'read', user: user(person) };
    const [, sha, kind] = route.match(/^\/commits\/([0-9a-f]+)\/(check-runs|status)$/) ?? [];
    if (!sha || host.noChecks) return null;
    const mine = host.pulls.flatMap((q) => Object.entries(q.checks)).filter(([, c]) => c.sha === sha);
    // Those with a slash in their name are statuses, from a service outside of GitHub.
    if (kind === 'status') return { state: 'pending', statuses: mine.filter(([k]) => k.includes('/')).map(([context, c]) => ({ context, state: { failed: 'failure', passed: 'success', pending: 'pending' }[c.state], target_url: c.url })) };
    return { check_runs: page(mine.filter(([k]) => !k.includes('/')), query).map(([k, c]) => ({ name: k, status: c.state === 'pending' ? 'in_progress' : 'completed', conclusion: { failed: 'failure', passed: 'success', pending: null }[c.state], html_url: c.url })) };
  }

  function api(method, route, query, input) {
    if (route === '') return [200, { full_name: 'acme/app', default_branch: 'main', private: !host.roles, permissions: { push: host.canPush, pull: true } }];
    const brief = (p) => ({ ...p, html_url: `${host.url}/acme/app/pull/${p.number}` });
    if (route === '/pulls' && method === 'GET') {
      meanwhile();
      return [200, host.pulls.filter((p) => `acme:${p.head.ref}` === query.get('head') && (query.get('state') === 'all' || p.state === query.get('state'))).map(brief).reverse()];
    }
    if (route === '/pulls' && method === 'POST') {
      if (host.noPulls) return [403, { message: 'Resource not accessible by personal access token' }];
      const refused = (message) => [422, { message: 'Validation Failed', errors: [{ resource: 'PullRequest', code: 'custom', message }] }];
      if (host.pulls.some((p) => p.state === 'open' && p.head.ref === input.head && p.base.ref === input.base)) return refused(`A pull request already exists for acme:${input.head}.`);
      if (!fs.existsSync(fileOf(input.head))) return refused('Head sha can\'t be blank');
      const pull = { number: 11 + host.pulls.length, state: 'open', merged_at: null, title: input.title, body: input.body, head: { ref: input.head }, base: { ref: input.base }, wrote: [], checks: {} };
      host.pulls.push(pull);
      return [201, brief(pull)];
    }
    const merging = method === 'PUT' && host.pulls.find((p) => route === `/pulls/${p.number}/merge`);
    if (merging) {
      if (host.guarded) return [405, { message: 'Protected branch update failed: at least 1 approving review is required' }];
      if (merging.state !== 'open' || input.sha !== host.head(merging)) return [409, { message: 'Head branch was modified' }];
      host.merge(merging.number, 'runner');
      return [200, { merged: true }];
    }
    const pull = host.pulls.find((p) => route === `/pulls/${p.number}`);
    if (pull && method === 'PATCH') return [200, brief(Object.assign(pull, input))];
    const found = method === 'GET' && results(route, query);
    return found ? [200, found] : [404, { message: 'Not Found' }];
  }

  Object.assign(host, { project: {}, orders: [], slow: 0 });
  const whose = (token) => (token === host.token ? 'runner' : people[token]);
  function labApi(method, route, query, input, by) {
    if (route === '/projects/acme%2Fshop%2Fapp' && method === 'GET') {
      return [200, { id: 7, path_with_namespace: name, default_branch: 'main', ssh_url_to_repo: `git@127.0.0.1:${name}.git`, archived: false, visibility: host.roles ? 'public' : 'private', merge_requests_access_level: 'enabled', permissions: { project_access: { access_level: host.canPush ? 30 : 20 }, group_access: null }, ...host.project }];
    }
    const member = route.match(/^\/projects\/7\/members\/all\/(.+)$/)?.[1];
    if (member) return roleOf(member) === 'member' ? [200, { id: member, access_level: 30 }] : [404, { message: '404 Not found' }];
    const sha = route.match(/^\/projects\/7\/repository\/commits\/(\w+)\/statuses$/)?.[1];
    const run = (m) => {
      const mine = Object.values(m.checks).filter((c) => c.sha === host.head(m));
      return mine.length ? { id: 900 + m.iid, sha: host.head(m), status: ['pending', 'failed'].find((s) => mine.some((c) => c.state === s)) ?? 'success', web_url: `${host.url}/${name}/-/pipelines/${900 + m.iid}` } : null;
    };
    if (sha) return [200, host.pulls.flatMap((m) => Object.entries(m.checks).filter(([, c]) => c.sha === sha).map(([k, c]) => ({ name: k, status: c.state === 'passed' ? 'success' : c.state, target_url: c.url, allow_failure: false, pipeline_id: 900 + m.iid })))];
    route = route.replace(/^\/projects\/acme%2Fshop%2Fapp\//, '/projects/7/'); // Either will do.
    if (!route.startsWith('/projects/7/merge_requests')) return [404, { message: '404 Project Not Found' }];
    // The id of somebody is their name here, which keeps it short.
    const user = (by) => (by ? { id: by, username: by } : null);
    const brief = (m) => ({ ...m, web_url: `${host.url}/${name}/-/merge_requests/${m.iid}`, sha: host.head(m), merge_user: user(m.merger), merge_commit_sha: m.merged_as ?? null, closed_by: user(m.closer), head_pipeline: run(m) });
    // As GitLab does: a line that starts with an order is carried out and taken out, except in a block of code.
    const obey = (text) =>
      text
        .split(/(^```[^\n]*\n[\s\S]*?^```$)/m)
        .map((part, i) => (i % 2 ? part : part.replace(/^\/([a-z_]+)\b.*\n?/gim, (line) => (host.orders.push(line.trim()), ''))))
        .join('');
    const rest = route.slice('/projects/7/merge_requests'.length);
    if (rest === '' && method === 'GET') meanwhile();
    if (rest === '' && method === 'GET') return [200, host.pulls.filter((m) => m.source_branch === query.get('source_branch') && (query.get('state') === 'all' || m.state === query.get('state'))).map(brief).reverse()];
    if (rest === '' && method === 'POST') {
      if (host.slow > 0 || !fs.existsSync(fileOf(input.source_branch))) return (host.slow -= 1), [400, { message: { source_branch: ['does not exist'] } }];
      if (host.pulls.some((m) => m.state === 'opened' && m.source_branch === input.source_branch && m.target_branch === input.target_branch)) return [409, { message: ['Another open merge request already exists for this source branch: !11'] }];
      const made = { iid: 11 + host.pulls.length, state: 'opened', source_project_id: 7, title: input.title, description: obey(input.description), source_branch: input.source_branch, target_branch: input.target_branch, wrote: [], checks: {} };
      host.pulls.push(made);
      return [201, brief(made)];
    }
    const [, n, what] = rest.match(/^\/(\d+)(?:\/(\w+))?$/) ?? [];
    const mr = n && host.pull(Number(n));
    if (mr && method === 'GET') {
      if (!what) return [200, brief(mr)];
      const last = new Map(mr.wrote.filter((c) => c.verdict).map((c) => [c.by, c.verdict]));
      if (what === 'reviewers') return [200, [...last].map(([by, v]) => ({ user: user(by), state: v === 'APPROVED' ? 'approved' : 'requested_changes' }))];
      // A request for changes is a comment, if there is one, and a line of GitLab's own.
      const notes = mr.wrote.flatMap((c) => [
        ...(c.text ? [{ id: c.id, body: c.text, system: false, position: c.path ? { new_path: c.path, new_line: c.line } : undefined }] : []),
        ...(c.verdict ? [{ id: c.id + 0.5, body: c.verdict === 'APPROVED' ? 'approved this merge request' : 'requested changes', system: true }] : []),
      ].map((x) => ({ ...x, author: { id: c.by, username: roleOf(c.by) === 'bot' ? `project_7_bot_${c.by}` : c.by }, internal: c.internal === true, resolvable: false, created_at: c.when })));
      return what === 'notes' ? [200, page(notes, query)] : [404, { message: '404 Not found' }];
    }
    if (mr && what === 'merge' && method === 'PUT') {
      if (mr.state !== 'opened') return [405, { message: '405 Method Not Allowed' }];
      if (input.sha && input.sha !== host.head(mr)) return [409, { message: 'SHA does not match HEAD of source branch: ' + host.head(mr) }];
      host.merge(mr.iid, by);
      return [200, brief(mr)];
    }
    if (!mr || what || method !== 'PUT') return [404, { message: '404 Not found' }];
    if (input.description !== undefined) mr.description = obey(input.description);
    if (input.state_event === 'reopen') mr.state = 'opened';
    return [200, brief(mr)];
  }

  // An answer of the API, or that it hasn't changed since the last time, or that there have been too many.
  const reply = (req, res, [status, data]) => {
    const text = JSON.stringify(data);
    const etag = `W/"${crypto.createHash('sha1').update(text).digest('hex')}"`;
    const prefix = lab ? 'ratelimit' : 'x-ratelimit';
    const headers = { 'content-type': 'application/json', ...(host.limit && Object.fromEntries(Object.entries(host.limit).map(([k, v]) => [`${prefix}-${k}`, String(v)]))), ...(host.later && { 'retry-after': String(host.later) }) };
    const over = host.later || host.limit?.remaining === 0;
    const same = req.method === 'GET' && status === 200 && req.headers['if-none-match'] === etag;
    host.calls.at(-1).status = over ? (lab ? 429 : 403) : same ? 304 : status;
    if (over) return res.writeHead(lab ? 429 : 403, headers).end(JSON.stringify({ message: 'API rate limit exceeded' }));
    if (same) return res.writeHead(304, { ...headers, etag }).end();
    res.writeHead(status, { ...headers, ...(req.method === 'GET' && { etag }) }).end(text);
  };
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
        await opens(req.method, url.pathname);
        const send = (out) => reply(req, res, host.broken?.test(url.pathname) ? [500, { message: 'Try again later' }] : out);
        const by = whose(auth.replace(/^Bearer /, ''));
        if (!by) return send([401, { message: '401 Unauthorized' }]);
        const answer = labApi(req.method, url.pathname.slice('/api/v4'.length), url.searchParams, input.length ? JSON.parse(input) : {}, by);
        return host.drop === req.method ? req.socket.destroy() : send(answer);
      }
    }
    if (url.pathname.startsWith('/api/v3/')) {
      host.calls.push({ method: req.method, path: url.pathname, auth });
      await opens(req.method, url.pathname);
      const send = (out) => reply(req, res, host.broken?.test(url.pathname) ? [500, { message: 'Try again later' }] : out);
      if (auth !== `Bearer ${host.token}`) return send([401, { message: 'Bad credentials' }]);
      if (!url.pathname.startsWith('/api/v3/repos/acme/app')) return send([404, { message: 'Not Found' }]);
      const answer = api(req.method, url.pathname.slice('/api/v3/repos/acme/app'.length), url.searchParams, input.length ? JSON.parse(input) : {});
      return host.drop === req.method ? req.socket.destroy() : send(answer);
    }
    // Git LFS: which files it still needs, and those files.
    if (url.pathname.startsWith('/lfs/')) return host.large.set(path.basename(url.pathname), input.toString()), res.writeHead(200).end();
    const login = Buffer.from(auth.replace(/^Basic /, ''), 'base64').toString();
    if (!login.startsWith(lab ? 'oauth2:' : 'x-access-token:') || !whose(login.slice(login.indexOf(':') + 1))) return res.writeHead(401, { 'www-authenticate': 'Basic realm="fake"' }).end();
    if (!host.canPush && /receive-pack/.test(req.url)) return res.writeHead(403).end('Permission to acme/app.git denied to someone.');
    if (url.pathname.endsWith('/info/lfs/objects/batch')) {
      const objects = JSON.parse(input).objects.map((o) => ({ ...o, ...(!host.large.has(o.oid) && { actions: { upload: { href: `${host.url}/lfs/${o.oid}` } } }) }));
      return res.writeHead(200, { 'content-type': 'application/vnd.git-lfs+json' }).end(JSON.stringify({ transfer: 'basic', objects }));
    }
    if (url.pathname.includes('/info/lfs/')) return res.writeHead(404).end();
    // git's "smart" protocol: what there is (GET .../info/refs?service=git-upload-pack), then the fetch or the push itself (POST .../git-upload-pack).
    const list = url.pathname.endsWith('/info/refs');
    const service = list ? url.searchParams.get('service') : path.basename(url.pathname);
    if (!/^git-(upload|receive)-pack$/.test(service) || !url.pathname.startsWith(`/${name}.git/`)) return res.writeHead(404).end();
    const version = req.headers['git-protocol'] ?? '';
    const child = spawn('git', [service.slice(4), '--stateless-rpc', ...(list ? ['--advertise-refs'] : []), dir], { env: { PATH: process.env.PATH, ...(version && { GIT_PROTOCOL: version }) }, stdio: ['pipe', 'pipe', 'inherit'] });
    res.writeHead(200, { 'content-type': `application/x-${service}-${list ? 'advertisement' : 'result'}`, 'cache-control': 'no-cache' });
    const title = `# service=${service}\n`;
    if (list && !version.includes('version=2')) res.write(`${(title.length + 4).toString(16).padStart(4, '0')}${title}0000`);
    child.stdin.on('error', () => {});
    child.stdin.end(req.headers['content-encoding'] === 'gzip' ? gunzipSync(input) : input);
    child.stdout.pipe(res);
  };
  const server = tls ? https.createServer(tls, answer) : http.createServer(answer);
  await new Promise((resolve) => server.listen(listen.port ?? 0, listen.host ?? '127.0.0.1', resolve));
  host.url = `${tls ? 'https' : 'http'}://${listen.name ?? '127.0.0.1'}:${server.address().port}${at}`;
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
    const log = await prove();
    const verdict = await review(task, 'accept');
    assert.equal(verdict.status, 200, [JSON.stringify(verdict.body), ...(log ?? [])].join('\n'));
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
