// Git hosts the runner can open pull requests on. Everything that differs between them is in here; pushing is plain git (runner.js).
//
// A host is {label, token, connect}. connect(remote, {token, url, ca, dir}) gives a client for the repository at a remote's address:
//   (dir: the repo's folder, for what git is told in there)
//   label, repo, pull                     "GitHub", "acme/app", "pull request"
//   gitEnv                                environment for git, so that a push over https uses the same login. Empty over ssh
//   loginFix                              what to do about a token that isn't enough. Nothing over ssh, where git has a login of its own
//   secrets                               what must never show up in a message
//   refuses                               matches what it says about commits that it won't have, whoever pushes them
//   about()                               {base, canPush}: its default branch, and whether this login may push
//   find(branch)                          its newest pull requests: [{number, url, state: "open"|"closed"|"merged", body}]
//   create({branch, base, title, body})   {number, url}
//   update(number, {body, reopen})        {number, url}
// Whatever goes wrong is a HostTrouble, with a fix that a person can follow. It never says anything about the work itself.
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

export class HostTrouble extends Error {
  constructor(message, fix = '') {
    super(message);
    this.fix = fix;
  }
}

const TIMEOUT_MS = 30_000;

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
    const child = execFile(cmd, args, { encoding: 'utf8', timeout: 10_000, env, cwd }, (err, stdout) => resolve(err ? null : stdout.trim()));
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });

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

// Calls a host's API. told(res, said) turns an answer that isn't ok into a HostTrouble, or null for a general one.
async function request(label, method, address, { headers, body, ca, told }) {
  const payload = body && JSON.stringify(body);
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let url = new URL(address);
  let res;
  for (let hops = 0; ; hops += 1) {
    try {
      res = await send(method, url, {
        ca,
        signal,
        body: payload,
        headers: { Accept: 'application/json', 'User-Agent': 'ai-kanban', ...(payload && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }), ...headers },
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
  let data = null;
  try {
    data = JSON.parse(res.text);
  } catch {
    // An error page, or a proxy's own answer.
  }
  if (res.status < 300 && data !== null) return data;
  if (res.status < 300) throw new HostTrouble(`What answers at ${url.host} isn't ${label}`, `Check the address: ${url.origin}.`);
  const said = [data?.message, data?.errors, data?.error, data?.error_description].map(words).filter(Boolean).join(': ').slice(0, 1000);
  throw told(res, said) ?? new HostTrouble(`${label} answered ${res.status}${said ? `: ${said}` : ''}`);
}

// ---------------------------------------------------------------- GitHub

const LOGIN_FIX =
  'On the machine that runs the runner, run `gh auth login`. Or make a fine-grained token for this repository with read and write access to Contents and Pull requests, ' +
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
      if (res.status === 429 || (res.status === 403 && (res.headers['x-ratelimit-remaining'] === '0' || res.headers['retry-after']))) {
        return new HostTrouble(`GitHub's request limit is used up${said ? `: ${said}` : ''}`, 'Nothing to do: the runner tries again by itself.');
      }
      if (res.status === 404 || res.status === 403) return new HostTrouble(`This login may not do that on ${at.repo} (GitHub answered ${res.status}${said ? `: ${said}` : ''})`, `Check that the repository exists and that the login may write to it. ${LOGIN_FIX}`);
      return null;
    };
    const call = (method, route, body) =>
      request('GitHub', method, `${root}/repos/${at.repo}${route}`, { body, ca, told, headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28' } });
    const brief = (p) => ({ number: p.number, url: p.html_url, state: p.merged_at ? 'merged' : p.state, body: p.body ?? '' });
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
        return { base: repo.default_branch, canPush: repo.permissions?.push !== false };
      },
      find: async (branch) => (await call('GET', `/pulls?state=all&per_page=30&head=${encodeURIComponent(`${owner}:${branch}`)}`)).map(brief),
      create: async ({ branch, base, title, body }) => brief(await call('POST', '/pulls', { head: branch, base, title, body })),
      update: async (number, { body, reopen }) => brief(await call('PATCH', `/pulls/${number}`, { ...(body !== undefined && { body }), ...(reopen && { state: 'open' }) })),
    };
  },
};

// ---------------------------------------------------------------- GitLab

const SETTLE_MS = 20_000;
const DEVELOPER = 30; // The lowest role that may push a branch and open a merge request.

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
      if (res.status === 429) return new HostTrouble('GitLab\'s request limit is used up', 'Nothing to do: the runner tries again by itself.');
      if (/insufficient_scope/.test(said)) return new HostTrouble('The token on the runner\'s machine lacks the `api` scope', fix);
      if (res.status === 404 || res.status === 403) return new HostTrouble(`This login may not do that on ${at.repo} (GitLab answered ${res.status}${said ? `: ${said}` : ''})`, `Check that the project exists and that the login has at least the Developer role in it. ${fix}`);
      return null;
    };
    const call = (method, route, body) => request('GitLab', method, `${root}/api/v4${route}`, { body, ca, told, headers: { Authorization: `Bearer ${token}` } });
    let asked;
    // By its number from then on: a project that was moved can only be read by its old name.
    const project = () =>
      (asked ??= call('GET', `/projects/${encodeURIComponent(at.repo)}`).then((p) => {
        const theirs = parseRemote(p.ssh_url_to_repo)?.host;
        if (at.protocol === 'ssh' && ![web.hostname, theirs].some((h) => h === at.host || h === named)) throw no(`${named}/${at.repo}, not on ${web.host}`);
        return p;
      }));
    const pulls = async (method, rest = '', body) => call(method, `/projects/${(await project()).id}/merge_requests${rest}`, body);
    const brief = (m) => ({ number: m.iid, url: m.web_url, state: { merged: 'merged', closed: 'closed' }[m.state] ?? 'open', body: m.description ?? '' });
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
        return { base: p.default_branch, canPush: role === 0 || role >= DEVELOPER };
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
      update: async (number, { body, reopen }) => brief(await pulls('PUT', `/${number}`, { ...(body !== undefined && { description: body }), ...(reopen && { state_event: 'reopen' }) })),
    };
  },
};

export const HOSTS = { github, gitlab };
