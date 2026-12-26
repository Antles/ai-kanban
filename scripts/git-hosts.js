// Git hosts the runner can open pull requests on. Everything that differs between them is in here; pushing is plain git (runner.js).
//
// A host is {label, token, connect}. connect(remote, {token, url, ca, dir}) gives a client for the repository at a remote's address:
//   (dir: the repo's folder, for what git is told in there)
//   label, repo, pull                     "GitHub", "acme/app", "pull request"
//   gitEnv                                environment for git, so that a push over https uses the same login. Empty over ssh
//   loginFix                              what to do about a token that isn't enough. Nothing over ssh, where git has a login of its own
//   secrets                               what must never show up in a message
//   refuses                               matches what it says about commits that it won't have, whoever pushes them
//   about()                               {base, canPush, private}: its default branch, whether this login may push, and whether only some can read it
//   find(branch)                          its newest pull requests: [{number, url, state: "open"|"closed"|"merged", base, body}]. base: the branch
//                                         that it goes to, which people can change there
//   create({branch, base, title, body})   {number, url}
//   update(number, {body, reopen})        {number, url}
//   merge(number, sha)                    merges it, if its head is still sha
//   look(number, known)                   what became of it (see look below)
//   spent()                               when to go on, if its request limit is nearly used up: milliseconds from now, or 0
// Whatever goes wrong is a HostTrouble, with a fix that a person can follow. It never says anything about the work itself.
//
// look gives {state, head_sha, by, at, merged_sha, requests, comments, left_out, checks}, all in the same words for every host:
//   by, at                                who merged or closed it, and when
//   requests                              people who asked for changes: [{id, by}]
//   comments                              what people wrote: [{id, by, body, path, line, url}]. Those in known (ids) are left out
//   left_out                              how many comments aren't there because their writer has no role in the repository: on a public
//                                         one, anybody can write. Nor do they get to ask for changes
//   checks                                {state: "passed"|"failed"|"pending"|"none"|"unknown", failed: [{name, url}], total, problem}
//
// The login stays here. The board is never told it, and it is only sent to the host it is for: the address of the repo's "origin" has to
// be that host's, whatever the board or an agent says.
//
// Certificates are always checked. A server with one from a company's own authority works once that authority is known: to the system, to
// git (http.sslCAInfo), or in the file named by KANBAN_CA_FILE.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { withoutKeys } from '../src/keys.js';

export class HostTrouble extends Error {
  // wait: milliseconds that the host wants to be left alone for.
  constructor(message, fix = '', { wait = 0 } = {}) {
    super(message);
    this.fix = fix;
    this.wait = wait;
  }
}

const TIMEOUT_MS = 30_000;
// Without another word from the host about when to come back.
const LIMIT_WAIT_MS = 60_000;
// Limits are per hour at most. A clock that is wrong doesn't make it longer.
const LIMIT_MAX_MS = 65 * 60_000;
// This part of a request limit is left alone: the login can be a person's own, with other programs on it.
const SPARE = 0.2;

// {protocol, host, repo} of a git remote, or null: https://host/acme/app.git, git@host:acme/app.git, ssh://git@host:22/acme/app
export function parseRemote(url) {
  const s = String(url ?? '').trim();
  const web = s.match(/^(https?|ssh):\/\/(?:[^@/]*@)?([^/-][^/]*)\/(.+?)(?:\.git)?\/?$/i);
  if (web) {
    const protocol = web[1].toLowerCase();
    // The port of ssh says nothing about the web address.
    return { protocol, host: (protocol === 'ssh' ? web[2].replace(/:\d+$/, '') : web[2]).toLowerCase(), repo: web[3] };
  }
  const scp = s.match(/^(?:[^@/\s]+@)?([^:/\s-][^:/\s]*):(?!\/)(.+?)(?:\.git)?\/?$/);
  return scp && scp[1].length > 1 ? { protocol: 'ssh', host: scp[1].toLowerCase(), repo: scp[2] } : null;
}

// What a program prints, or null when it isn't there or fails.
const output = (cmd, args, { env = process.env, input = '', cwd = os.tmpdir() } = {}) =>
  new Promise((resolve) => {
    const child = execFile(cmd, args, { encoding: 'utf8', timeout: 10_000, env: withoutKeys(env), cwd }, (err, stdout) => resolve(err ? null : stdout.trim()));
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });

// Which git host a remote's address is on, "github" or "gitlab", or null for none that is known: a folder, or another server. opts: the
// hosts' own settings, whose url names a server of one's own.
export async function hostKind(remote, opts = {}) {
  const at = parseRemote(remote);
  if (!at) return null;
  if (at.protocol === 'ssh') at.host = await sshHost(at.host);
  for (const kind of ['github', 'gitlab']) {
    const own = opts[kind]?.url ? originOf(opts[kind].url) : null;
    if (own && (at.protocol === 'ssh' ? own.hostname : own.host) === at.host) return kind;
  }
  return ['github', 'gitlab'].find((kind) => at.host.includes(kind)) ?? null;
}

// The host that ssh really connects to: "github-work" can be a name from ~/.ssh/config, for people with two accounts.
async function sshHost(name) {
  const real = (await output('ssh', ['-G', name]))?.match(/^hostname (\S+)$/m)?.[1]?.toLowerCase() ?? name;
  return { 'ssh.github.com': 'github.com', 'altssh.gitlab.com': 'gitlab.com' }[real] ?? real;
}

function originOf(address) {
  try {
    return new URL(/^https?:\/\//.test(address) ? address : `https://${address}`);
  } catch {
    throw new HostTrouble(`"${address}" isn't the address of a git host`, 'It has to look like https://git.example.com. Correct it in the .env of the AI Kanban folder on the machine that runs the runner.');
  }
}

// ---------------------------------------------------------------- certificates

export const CERT_FIX =
  "Its certificate is from an authority this machine doesn't know, or is for another name. If it is your company's own, put that authority's certificate (PEM) in a file on the machine that runs " +
  'the runner, add `KANBAN_CA_FILE=/path/to/company-ca.pem` to the .env of its AI Kanban folder, and restart the runner. Don\'t turn certificate checks off: the login would go to whoever answers.';

const readPem = (file) => {
  try {
    const pem = fs.readFileSync(file, 'utf8');
    return pem.includes('-----BEGIN CERTIFICATE-----') ? pem : null;
  } catch {
    return null;
  }
};

let systemCerts; // Those Node comes with, and those of this machine as far as this version of Node can read them (22.15 and up).
const known = () => (systemCerts ??= tls.getCACertificates ? [...tls.getCACertificates('default'), ...tls.getCACertificates('system')] : [...tls.rootCertificates]);

const bundles = new Map();
// Git takes one file, instead of what it knows. So everything goes in.
function bundle(certs) {
  const pem = certs.map((c) => c.trim()).join('\n');
  if (!bundles.has(pem)) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-kanban-ca-'));
    process.once('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, 'ca.pem'), `${pem}\n`);
    bundles.set(pem, path.join(dir, 'ca.pem'));
  }
  return bundles.get(pem);
}

// Who may vouch for this server: {ca: for our own requests, gitEnv: for git}.
async function trust(web, { ca: file, dir }) {
  if (web.protocol !== 'https:') return { gitEnv: {} };
  const named = file ? readPem(file) : null;
  if (file && !named) throw new HostTrouble(`KANBAN_CA_FILE is ${file}, and there is no certificate to read there`, 'It has to be a file with one or more certificates in PEM form ("-----BEGIN CERTIFICATE-----").');
  const nodes = process.env.NODE_EXTRA_CA_CERTS ? readPem(process.env.NODE_EXTRA_CA_CERTS) : null;
  const gits = process.env.GIT_SSL_CAINFO || (await output('git', ['config', '--type=path', '--get-urlmatch', 'http.sslCAInfo', web.href], { cwd: dir }));
  const ca = [...new Set([...known(), named, nodes, gits && readPem(gits)].filter(Boolean))];
  return { ca, gitEnv: named || (nodes && !gits) ? { GIT_SSL_CAINFO: bundle(ca) } : {} };
}

// ---------------------------------------------------------------- requests

// A header for git to send to one address only, added to what the environment has already.
function gitHeader(address, header, env = process.env) {
  const n = Number(env.GIT_CONFIG_COUNT) || 0;
  return { GIT_CONFIG_COUNT: String(n + 1), [`GIT_CONFIG_KEY_${n}`]: `http.${address}/.extraHeader`, [`GIT_CONFIG_VALUE_${n}`]: header };
}

// {status, headers, text}. Not fetch, which can't be told about a certificate authority.
function send(method, url, { headers, body, ca, signal }) {
  return new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? https : http).request(url, { method, headers, ca, signal, rejectUnauthorized: true }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

// What a host says went wrong, in whichever of their ways: a text, a list, or {field: [texts]}.
function words(value) {
  if (!value || typeof value !== 'object') return value ? String(value) : '';
  if (Array.isArray(value)) return value.map((v) => (v?.message ?? (v?.code ? [v.resource, v.field, v.code].filter(Boolean).join(' ') : words(v)))).filter(Boolean).join(': ');
  return Object.entries(value).map(([k, v]) => `${k} ${words(v)}`).join(': ');
}

// A host's request limit, in the headers of its answers: {left: part of it that is left, wait: milliseconds until it starts again}, or null.
function limitOf({ headers: h }) {
  const [limit, remaining, reset] = ['limit', 'remaining', 'reset'].map((k) => Number(h[`x-ratelimit-${k}`] ?? h[`ratelimit-${k}`] ?? NaN));
  if (!(limit > 0) || Number.isNaN(remaining)) return null;
  // By the host's own clock.
  const now = Date.parse(h.date ?? '') || Date.now();
  return { left: remaining / limit, wait: Math.min(Math.max(reset * 1000 - now, 1000) || LIMIT_WAIT_MS, LIMIT_MAX_MS) };
}

// How long to stay away after a refusal because of the limit.
function waitOf(res) {
  const after = Number(res.headers['retry-after']);
  if (after > 0) return Math.min(after * 1000, LIMIT_MAX_MS);
  const limit = limitOf(res);
  return limit?.left === 0 ? limit.wait : LIMIT_WAIT_MS;
}
const limitTrouble = (label, res, said) => new HostTrouble(`${label}'s request limit is used up${said ? `: ${said}` : ''}`, 'Nothing to do: the runner tries again by itself.', { wait: waitOf(res) });

// Answers that a host gave before, to ask "has this changed?" (If-None-Match). "No" is a short answer, which GitHub doesn't count.
const answers = new Map();
const MAX_ANSWERS = 500;
function remember(key, value) {
  answers.delete(key);
  answers.set(key, value);
  if (answers.size > MAX_ANSWERS) answers.delete(answers.keys().next().value);
}

// Calls a host's API. told(res, said) turns an answer that isn't ok into a HostTrouble, or null for a general one. heard(res) gets to see
// every answer.
async function request(label, method, address, { headers, body, ca, told, heard }) {
  const payload = body && JSON.stringify(body);
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const question = method === 'GET' ? `${headers.Authorization} ${address}` : null;
  const before = answers.get(question);
  let url = new URL(address);
  let res;
  for (let hops = 0; ; hops += 1) {
    try {
      res = await send(method, url, {
        ca,
        signal,
        body: payload,
        headers: { Accept: 'application/json', 'User-Agent': 'ai-kanban', ...(payload && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }), ...(before && { 'If-None-Match': before.etag }), ...headers },
      });
    } catch (err) {
      const cert = /CERT|ISSUER|SIGNATURE|SELF_SIGNED/.test(err.code ?? '');
      const why = signal.aborted ? `no answer in ${TIMEOUT_MS / 1000} seconds` : cert ? err.message : (err.code ?? err.message);
      throw new HostTrouble(`Can't reach ${label} at ${url.host} (${why})`, cert ? CERT_FIX : 'Check the network on the machine that runs the runner.');
    }
    if (![301, 302, 307, 308].includes(res.status) || !res.headers.location) break;
    const to = new URL(res.headers.location, url);
    // A renamed repository, say. The login goes nowhere else.
    if (to.origin !== url.origin || hops === 3) throw new HostTrouble(`${label} at ${url.origin} sends requests on to ${to.origin}${to.pathname}`, `Is ${url.origin} the right address, starting with the right one of http:// and https://?`);
    url = to;
  }
  heard?.(res);
  if (res.status === 304 && before) {
    remember(question, before);
    return JSON.parse(before.text);
  }
  let data = null;
  try {
    data = JSON.parse(res.text);
  } catch {
    // An error page, or a proxy's own answer.
  }
  if (res.status < 300 && data !== null) {
    if (question && res.headers.etag) remember(question, { etag: res.headers.etag, text: res.text });
    return data;
  }
  if (res.status < 300) throw new HostTrouble(`What answers at ${url.host} isn't ${label}`, `Check the address: ${url.origin}.`);
  const said = [data?.message, data?.errors, data?.error, data?.error_description].map(words).filter(Boolean).join(': ').slice(0, 1000);
  throw told(res, said) ?? new HostTrouble(`${label} answered ${res.status}${said ? `: ${said}` : ''}`);
}

// Every page of a list, oldest first. get(query) asks for one.
const PAGE = 100;
const MAX_PAGES = 20;
async function pages(get, list = (page) => page) {
  const all = [];
  for (let n = 1; n <= MAX_PAGES; n += 1) {
    const page = list(await get(`per_page=${PAGE}&page=${n}`));
    all.push(...page);
    if (page.length < PAGE) break;
  }
  return all;
}

// Which of a list of people may have a say, asked once for each. may(person) asks the host.
function sayOf(may) {
  const asked = new Map();
  return (id, person) => {
    if (!asked.has(id)) asked.set(id, may(person));
    return asked.get(id);
  };
}

// {spent, heard} for a client: how much of the limit was left in the last answer that said so.
function budget() {
  let limit = null;
  return { heard: (res) => void (limit = limitOf(res) ?? limit), spent: () => (limit && limit.left < SPARE ? limit.wait : 0) };
}

const checksOf = (total, failed, pending) => ({ state: failed.length ? 'failed' : pending ? 'pending' : total ? 'passed' : 'none', failed, total });

// ---------------------------------------------------------------- GitHub

const INSIDERS = ['OWNER', 'MEMBER', 'COLLABORATOR'];
const LOGIN_FIX =
  'On the machine that runs the runner, run `gh auth login`. Or make a fine-grained token for this repository with read and write access to Contents and Pull requests, and read access to Checks and Commit statuses, ' +
  'put `KANBAN_GITHUB_TOKEN=...` in the .env of its AI Kanban folder, and restart the runner.';

const github = {
  label: 'GitHub',
  // KANBAN_GITHUB_URL: a GitHub Enterprise server, which is then the host KANBAN_GITHUB_TOKEN is for.
  web: (opts) => originOf(opts.url || 'https://github.com'),

  // The token kept for the runner, the usual variables, or the login of GitHub's own program (gh).
  async token(host, opts, env = process.env) {
    if (opts.token && host === github.web(opts).host) return opts.token;
    if (host === 'github.com' && (env.GH_TOKEN || env.GITHUB_TOKEN)) return env.GH_TOKEN || env.GITHUB_TOKEN;
    return (await output('gh', ['auth', 'token', '--hostname', host], { env })) || null;
  },

  refuses: /push protection|cannot contain secrets|GH001|exceeds .* file size limit/i,

  async connect(remote, opts = {}) {
    const at = parseRemote(remote);
    if (!at || !/^[^/\s]+\/[^/\s]+$/.test(at.repo)) throw new HostTrouble(`The repo's "origin" (${at ? `${at.host}/${at.repo}` : 'a folder or an unknown address'}) isn't a GitHub repository`, 'Set it with `git remote set-url origin https://github.com/<owner>/<name>.git`, or switch pull requests off in Project settings.');
    if (at.protocol === 'ssh') at.host = await sshHost(at.host);
    const token = await github.token(at.host, opts);
    if (!token) throw new HostTrouble(`The runner isn't signed in to GitHub (${at.host})`, LOGIN_FIX);
    const own = github.web(opts);
    const web = own.host === at.host ? own : originOf(at.host);
    const root = web.host === 'github.com' ? 'https://api.github.com' : `${web.origin}/api/v3`;
    const [owner] = at.repo.split('/');
    const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
    const { ca, gitEnv } = await trust(web, opts);
    const told = (res, said) => {
      if (res.status === 401) return new HostTrouble('GitHub refused the login: it is wrong or has run out', LOGIN_FIX);
      if (res.status === 429 || (res.status === 403 && (res.headers['x-ratelimit-remaining'] === '0' || res.headers['retry-after'] || /rate limit/i.test(said)))) return limitTrouble('GitHub', res, said);
      if (res.status === 404 || res.status === 403) return new HostTrouble(`This login may not do that on ${at.repo} (GitHub answered ${res.status}${said ? `: ${said}` : ''})`, `Check that the repository exists and that the login may write to it. ${LOGIN_FIX}`);
      return null;
    };
    const { heard, spent } = budget();
    const call = (method, route, body) =>
      request('GitHub', method, `${root}/repos/${at.repo}${route}`, { body, ca, told, heard, headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28' } });
    const stateOf = (p) => (p.merged_at ? 'merged' : p.state);
    const brief = (p) => ({ number: p.number, url: p.html_url, state: stateOf(p), base: p.base?.ref, body: p.body ?? '' });
    const checks = async (sha) => {
      try {
        const runs = await pages((q) => call('GET', `/commits/${sha}/check-runs?${q}`), (page) => page.check_runs);
        const { statuses } = await call('GET', `/commits/${sha}/status?per_page=${PAGE}`);
        const failed = [
          ...runs.filter((r) => r.status === 'completed' && !['success', 'neutral', 'skipped'].includes(r.conclusion)).map((r) => ({ name: r.name, url: r.html_url ?? r.details_url })),
          ...statuses.filter((s) => ['error', 'failure'].includes(s.state)).map((s) => ({ name: s.context, url: s.target_url })),
        ];
        return checksOf(runs.length + statuses.length, failed, runs.some((r) => r.status !== 'completed') || statuses.some((s) => s.state === 'pending'));
      } catch (err) {
        // Not every token may read them. The rest still counts.
        if (!/answered 40[34]/.test(err.message)) throw err;
        return { state: 'unknown', failed: [], total: 0, problem: 'The token may not read checks: give it read access to Checks and Commit statuses' };
      }
    };
    // On a public repository, what the host says somebody is to it isn't always the whole answer.
    const role = sayOf(async (login) => {
      const { permission, role_name: name } = await call('GET', `/collaborators/${encodeURIComponent(login)}/permission`).catch((err) => {
        if (err.wait || !/answered 40[34]/.test(err.message)) throw err;
        return {};
      });
      return ['admin', 'write'].includes(permission) || ['maintain', 'triage'].includes(name);
    });
    return {
      label: 'GitHub',
      pull: 'pull request',
      repo: at.repo,
      refuses: github.refuses,
      // In the environment, not on the command line, where other programs could read it. For this host only.
      ...(at.protocol !== 'ssh' && { loginFix: LOGIN_FIX }),
      gitEnv: at.protocol === 'ssh' ? {} : { ...gitEnv, ...gitHeader(web.origin, `Authorization: Basic ${basic}`) },
      secrets: [token, basic],
      about: async () => {
        const repo = await call('GET', '');
        return { base: repo.default_branch, canPush: repo.permissions?.push !== false, private: repo.private };
      },
      find: async (branch) => (await call('GET', `/pulls?state=all&per_page=30&head=${encodeURIComponent(`${owner}:${branch}`)}`)).map(brief),
      create: async ({ branch, base, title, body }) => brief(await call('POST', '/pulls', { head: branch, base, title, body })),
      spent,
      look: async (number, known = []) => {
        const p = await call('GET', `/pulls/${number}`);
        const seen = { state: stateOf(p), head_sha: p.head.sha, by: null, at: null, requests: [], comments: [], left_out: 0 };
        if (seen.state === 'merged') return { ...seen, by: p.merged_by?.login ?? null, at: p.merged_at, merged_sha: p.merge_commit_sha };
        const say = (user, association) => (!user || user.type === 'Bot' ? false : p.base.repo.private || INSIDERS.includes(association) || role(user.login, user.login));
        const old = new Set(known);
        const reviews = await pages((q) => call('GET', `/pulls/${number}/reviews?${q}`));
        const wrote = [
          ...reviews.filter((r) => r.state !== 'PENDING').map((r) => ({ id: `review:${r.id}`, at: r.submitted_at, body: r.body, url: r.html_url, of: r })),
          ...(await pages((q) => call('GET', `/pulls/${number}/comments?${q}`))).map((c) => ({ id: `line:${c.id}`, at: c.created_at, body: c.body, path: c.path, line: c.line ?? c.original_line, url: c.html_url, of: c })),
          ...(await pages((q) => call('GET', `/issues/${number}/comments?${q}`))).map((c) => ({ id: `comment:${c.id}`, at: c.created_at, body: c.body, url: c.html_url, of: c })),
        ].sort((a, b) => String(a.at).localeCompare(String(b.at)));
        // What counts is somebody's last verdict: they may have approved it since.
        const verdicts = new Map(reviews.filter((r) => ['CHANGES_REQUESTED', 'APPROVED', 'DISMISSED'].includes(r.state)).map((r) => [r.user?.login, r]));
        for (const { of, at: when, ...c } of wrote) {
          if (old.has(c.id)) continue;
          const asks = of.state === 'CHANGES_REQUESTED' && verdicts.get(of.user?.login) === of;
          if (!asks && !c.body?.trim()) continue;
          if (of.user?.type === 'Bot') continue;
          if (!(await say(of.user, of.author_association))) seen.left_out += 1;
          else {
            if (asks) seen.requests.push({ id: c.id, by: of.user.login });
            if (c.body?.trim()) seen.comments.push({ ...c, by: of.user.login });
          }
        }
        if (seen.state === 'closed') return { ...seen, by: (await call('GET', `/issues/${number}`)).closed_by?.login ?? null, at: p.closed_at };
        return { ...seen, checks: await checks(p.head.sha) };
      },
      update: async (number, { body, reopen }) => brief(await call('PATCH', `/pulls/${number}`, { ...(body !== undefined && { body }), ...(reopen && { state: 'open' }) })),
      merge: async (number, sha) => void (await call('PUT', `/pulls/${number}/merge`, { sha, merge_method: 'merge' })),
    };
  },
};

// ---------------------------------------------------------------- GitLab

const SETTLE_MS = 20_000;
const DEVELOPER = 30; // The lowest role that may push a branch and open a merge request.
const REPORTER = 20; // The lowest one that somebody on the team would have.
const LAB_STATES = { merged: 'merged', closed: 'closed' };

const gitlab = {
  label: 'GitLab',
  // KANBAN_GITLAB_URL: a GitLab of your own, which is then the one KANBAN_GITLAB_TOKEN is for. It can be in a folder of its server.
  web: (opts) => originOf(opts.url || 'https://gitlab.com'),

  loginFix: (web) =>
    `Make an access token on ${web.host} with the \`api\` scope: a project access token with the Developer role, or a personal one. On the machine that runs the runner, put \`KANBAN_GITLAB_TOKEN=...\` ` +
    `${web.host === 'gitlab.com' ? '' : `and \`KANBAN_GITLAB_URL=${web.href.replace(/\/$/, '')}\` `}in the .env of its AI Kanban folder, and restart the runner.`,

  // The token kept for the runner, the usual variable, or one that git has for this address (GitLab's own program, glab, can put it there).
  async token(web, opts, env = process.env) {
    if (opts.token && web.host === gitlab.web(opts).host) return opts.token;
    if (env.GITLAB_TOKEN && web.host === originOf(env.GITLAB_HOST || 'gitlab.com').host) return env.GITLAB_TOKEN;
    const quietly = { ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: '', SSH_ASKPASS: '' };
    const login = await output('git', ['-c', 'credential.interactive=false', 'credential', 'fill'], { env: quietly, cwd: opts.dir, input: `protocol=${web.protocol.slice(0, -1)}\nhost=${web.host}\n\n` });
    const [user, secret] = ['username', 'password'].map((k) => login?.match(new RegExp(`^${k}=(.*)$`, 'm'))?.[1]);
    // Somebody's password is none of our business.
    return secret && (user === 'oauth2' || /^gl[a-z]+-/.test(secret)) ? secret : null;
  },

  // Commits that are too big, have a secret in them, or break the project's push rules.
  refuses: /secrets? detected|push rule|does not follow the pattern|larger than the allowed size|exceeds? (the )?.*(size|limit)/i,

  async connect(remote, opts = {}) {
    const at = parseRemote(remote);
    const no = (where) => new HostTrouble(`The repo's "origin" (${where}) isn't a GitLab project`, 'Set it with `git remote set-url origin https://gitlab.com/<group>/<name>.git` (or the address of your own GitLab), or choose something else under Project settings, When work is accepted.');
    if (!at?.repo.includes('/')) throw no(at ? `${at.host}/${at.repo}` : 'a folder or an unknown address');
    const own = gitlab.web(opts);
    const named = at.host;
    if (at.protocol === 'ssh') at.host = await sshHost(at.host);
    // Over ssh, the name can be another than the one for the web, so then the server is asked whether this is its project (see project).
    const mine = at.protocol === 'ssh' ? own.hostname === at.host || (Boolean(opts.url) && at.host !== 'gitlab.com') : own.host === at.host;
    const web = mine ? own : originOf(at.host);
    const root = `${web.origin}${web.pathname.replace(/\/+$/, '')}`;
    if (at.protocol !== 'ssh' && root !== web.origin) {
      const folder = `${root.slice(web.origin.length + 1)}/`;
      if (!at.repo.startsWith(folder)) throw no(`${at.host}/${at.repo}, outside ${root}`);
      at.repo = at.repo.slice(folder.length);
    }
    const fix = gitlab.loginFix(web);
    const token = await gitlab.token(web, opts);
    if (!token) throw new HostTrouble(`The runner isn't signed in to GitLab (${web.host})`, fix);
    const basic = Buffer.from(`oauth2:${token}`).toString('base64');
    const { ca, gitEnv } = await trust(web, opts);
    const told = (res, said) => {
      if (res.status === 401) return new HostTrouble('GitLab refused the login: it is wrong or has run out', fix);
      if (res.status === 429) return limitTrouble('GitLab', res);
      if (/insufficient_scope/.test(said)) return new HostTrouble('The token on the runner\'s machine lacks the `api` scope', fix);
      if (res.status === 404 || res.status === 403) return new HostTrouble(`This login may not do that on ${at.repo} (GitLab answered ${res.status}${said ? `: ${said}` : ''})`, `Check that the project exists and that the login has at least the Developer role in it. ${fix}`);
      return null;
    };
    const { heard, spent } = budget();
    const call = (method, route, body) => request('GitLab', method, `${root}/api/v4${route}`, { body, ca, told, heard, headers: { Authorization: `Bearer ${token}` } });
    let asked;
    // By its number from then on: a project that was moved can only be read by its old name.
    const project = () =>
      (asked ??= call('GET', `/projects/${encodeURIComponent(at.repo)}`).then((p) => {
        const theirs = parseRemote(p.ssh_url_to_repo)?.host;
        if (at.protocol === 'ssh' && ![web.hostname, theirs].some((h) => h === at.host || h === named)) throw no(`${named}/${at.repo}, not on ${web.host}`);
        return p;
      }));
    const pulls = async (method, rest = '', body) => call(method, `/projects/${(await project()).id}/merge_requests${rest}`, body);
    const brief = (m) => ({ number: m.iid, url: m.web_url, state: LAB_STATES[m.state] ?? 'open', base: m.target_branch, body: m.description ?? '' });
    const checks = async (p, run) => {
      if (!run) return checksOf(0, [], false);
      if (!['failed', 'canceled'].includes(run.status)) return checksOf(1, [], !['success', 'skipped'].includes(run.status));
      const all = await pages((q) => call('GET', `/projects/${p.id}/repository/commits/${run.sha}/statuses?pipeline_id=${run.id}&${q}`));
      const jobs = all.filter((j) => j.status === 'failed' && !j.allow_failure && (j.pipeline_id ?? run.id) === run.id);
      return checksOf(all.length || 1, jobs.length ? jobs.map((j) => ({ name: j.name, url: j.target_url })) : [{ name: run.status === 'failed' ? 'Pipeline' : 'Pipeline (cancelled)', url: run.web_url }]);
    };
    return {
      label: 'GitLab',
      pull: 'merge request',
      repo: at.repo,
      refuses: gitlab.refuses,
      ...(at.protocol !== 'ssh' && { loginFix: fix }),
      gitEnv: at.protocol === 'ssh' ? {} : { ...gitEnv, ...gitHeader(root, `Authorization: Basic ${basic}`) },
      secrets: [token, basic],
      about: async () => {
        const p = await project();
        if (p.archived) throw new HostTrouble(`${at.repo} is archived on GitLab`, 'Unarchive it there, under Settings, General.');
        if (p.merge_requests_access_level === 'disabled') throw new HostTrouble(`Merge requests are switched off for ${at.repo} on GitLab`, 'Switch them on there, under Settings, General, Visibility.');
        const role = Math.max(p.permissions?.project_access?.access_level ?? 0, p.permissions?.group_access?.access_level ?? 0);
        // Without a role it can still be an administrator. The push will tell.
        return { base: p.default_branch, canPush: role === 0 || role >= DEVELOPER, private: p.visibility === undefined ? undefined : p.visibility === 'private' };
      },
      find: async (branch) => {
        const { id } = await project();
        // Not those from a fork, which can have a branch of the same name.
        return (await pulls('GET', `?state=all&per_page=30&source_branch=${encodeURIComponent(branch)}`)).filter((m) => m.source_project_id === id).map(brief);
      },
      create: async ({ branch, base, title, body }) => {
        // Right after a push, GitLab can say for a moment that there is no such branch.
        for (const end = Date.now() + SETTLE_MS; ; await new Promise((r) => setTimeout(r, 500))) {
          try {
            return brief(await pulls('POST', '', { source_branch: branch, target_branch: base, title, description: body }));
          } catch (err) {
            if (!/source.branch.*does not exist/i.test(err.message) || Date.now() > end) throw err;
          }
        }
      },
      spent,
      look: async (number, known = []) => {
        const p = await project();
        const m = await pulls('GET', `/${number}`);
        const seen = { state: LAB_STATES[m.state] ?? 'open', head_sha: m.sha, by: null, at: null, requests: [], comments: [], left_out: 0 };
        if (seen.state === 'merged') return { ...seen, by: (m.merge_user ?? m.merged_by)?.username ?? null, at: m.merged_at, merged_sha: m.merge_commit_sha ?? m.squash_commit_sha ?? m.sha };
        const role = sayOf(async (id) => {
          const member = await call('GET', `/projects/${p.id}/members/all/${id}`).catch((err) => {
            if (err.wait || !/answered 40[34]/.test(err.message)) throw err;
            return null;
          });
          return (member?.access_level ?? 0) >= REPORTER;
        });
        const say = (user) => p.visibility === 'private' || role(user.id, user.id);
        const old = new Set(known);
        // "Request changes" leaves a line of GitLab's own among the comments.
        const asked = (n) => n.system && /^requested changes$/i.test(n.body);
        const notes = (await pages((q) => pulls('GET', `/${number}/notes?sort=asc&order_by=created_at&${q}`))).map((n) => ({ ...n, key: `note:${n.id}` })).filter((n) => !old.has(n.key));
        const still = notes.some(asked) ? new Set((await pulls('GET', `/${number}/reviewers`)).filter((r) => r.state === 'requested_changes').map((r) => r.user.id)) : null;
        for (const n of notes) {
          // Not what is for the project's own people only, nor what is settled, nor what a program wrote.
          if ((n.system && !asked(n)) || n.internal || n.confidential || n.resolved || /^(project|group)_\d+_bot/.test(n.author.username)) continue;
          if (asked(n) && !still.has(n.author.id)) continue;
          if (!(await say(n.author))) seen.left_out += 1;
          else if (n.system) seen.requests.push({ id: n.key, by: n.author.username });
          else if (n.body.trim()) seen.comments.push({ id: n.key, by: n.author.username, body: n.body, path: n.position?.new_path ?? n.position?.old_path, line: n.position?.new_line ?? n.position?.old_line, url: `${m.web_url}#note_${n.id}` });
        }
        if (seen.state === 'closed') return { ...seen, by: m.closed_by?.username ?? null, at: m.closed_at };
        return { ...seen, checks: await checks(p, m.head_pipeline) };
      },
      update: async (number, { body, reopen }) => brief(await pulls('PUT', `/${number}`, { ...(body !== undefined && { description: body }), ...(reopen && { state_event: 'reopen' }) })),
      merge: async (number, sha) => void (await pulls('PUT', `/${number}/merge`, { sha })),
    };
  },
};

export const HOSTS = { github, gitlab };
