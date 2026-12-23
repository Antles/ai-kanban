// Git hosts the runner can open pull requests on. Everything that differs between them is in here; pushing is plain git (runner.js).
//
// A host is {label, token, connect}. connect(remote, {token, url}) gives a client for the repository at a remote's address:
//   label, repo                           "GitHub", "acme/app"
//   gitEnv                                environment for git, so that a push over https uses the same login. Empty over ssh
//   secrets                               what must never show up in a message
//   about()                               {base, canPush}: its default branch, and whether this login may push
//   find(branch)                          its newest pull requests: [{number, url, state: "open"|"closed"|"merged", body}]
//   create({branch, base, title, body})   {number, url}
//   update(number, {body, reopen})        {number, url}
// Whatever goes wrong is a HostTrouble, with a fix that a person can follow. It never says anything about the work itself.
//
// The login stays here. The board is never told it, and it is only sent to the host it is for: the address of the repo's "origin" has to
// be that host's, whatever the board or an agent says.
import { execFile } from 'node:child_process';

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
const output = (cmd, args, env) =>
  new Promise((resolve) => execFile(cmd, args, { encoding: 'utf8', timeout: 10_000, env }, (err, stdout) => resolve(err ? null : stdout.trim())));

// The host that ssh really connects to: "github-work" can be a name from ~/.ssh/config, for people with two accounts.
async function sshHost(name) {
  const real = (await output('ssh', ['-G', name], process.env))?.match(/^hostname (\S+)$/m)?.[1]?.toLowerCase() ?? name;
  return real === 'ssh.github.com' ? 'github.com' : real;
}

const originOf = (address) => new URL(/^https?:\/\//.test(address) ? address : `https://${address}`);

// A header for git to send to one address only, added to what the environment has already.
function gitHeader(address, header, env = process.env) {
  const n = Number(env.GIT_CONFIG_COUNT) || 0;
  return { GIT_CONFIG_COUNT: String(n + 1), [`GIT_CONFIG_KEY_${n}`]: `http.${address}/.extraHeader`, [`GIT_CONFIG_VALUE_${n}`]: header };
}

// Calls a host's API. told(res, data) turns an answer that isn't ok into a HostTrouble, or null for a general one.
async function request(label, method, url, { headers, body, told }) {
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: { Accept: 'application/json', 'User-Agent': 'ai-kanban', ...(body && { 'Content-Type': 'application/json' }), ...headers },
      ...(body && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    const why = err.name === 'TimeoutError' ? `no answer in ${TIMEOUT_MS / 1000} seconds` : (err.cause?.code ?? err.cause?.message ?? err.message);
    throw new HostTrouble(`Can't reach ${label} at ${new URL(url).host} (${why})`, 'Check the network on the machine that runs the runner.');
  }
  const data = await res.json().catch(() => null);
  if (res.ok) return data;
  const said = [data?.message, ...(data?.errors ?? []).map((e) => (typeof e === 'string' ? e : (e.message ?? [e.resource, e.field, e.code].filter(Boolean).join(' '))))].filter(Boolean).join(': ');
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
    return (await output('gh', ['auth', 'token', '--hostname', host], env)) || null;
  },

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
    const told = (res, said) => {
      if (res.status === 401) return new HostTrouble('GitHub refused the login: it is wrong or has run out', LOGIN_FIX);
      if (res.status === 429 || (res.status === 403 && (res.headers.get('x-ratelimit-remaining') === '0' || res.headers.get('retry-after')))) {
        return new HostTrouble(`GitHub's request limit is used up${said ? `: ${said}` : ''}`, 'Nothing to do: the runner tries again by itself.');
      }
      if (res.status === 404 || res.status === 403) return new HostTrouble(`This login may not do that on ${at.repo} (GitHub answered ${res.status}${said ? `: ${said}` : ''})`, `Check that the repository exists and that the login may write to it. ${LOGIN_FIX}`);
      return null;
    };
    const call = (method, route, body) =>
      request('GitHub', method, `${root}/repos/${at.repo}${route}`, { body, told, headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28' } });
    const brief = (p) => ({ number: p.number, url: p.html_url, state: p.merged_at ? 'merged' : p.state, body: p.body ?? '' });
    return {
      label: 'GitHub',
      repo: at.repo,
      // In the environment, not on the command line, where other programs could read it. For this host only.
      gitEnv: at.protocol === 'ssh' ? {} : gitHeader(web.origin, `Authorization: Basic ${basic}`),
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

export const HOSTS = { github };
