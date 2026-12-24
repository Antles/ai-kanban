#!/usr/bin/env node
// The whole of version 1 in one run: two people, two machines, one board and a git host, each in a container of its own, on a network with
// no way out. Pretend agents, so it needs no model and no key. Everything else is real: the board's image, HTTPS, sign-in, tokens, the
// runner, the loop, git. What it promises to show is in PROMISES.
//
//   npm run proof                        builds the board's image first; needs Docker and openssl, and takes a few minutes
//   npm run proof -- --image NAME        with an image that is here already
//   npm run proof -- --keep              leaves the containers, to look around
//   npm run proof -- --git-host FILE     with a GitLab of your own: {network, url, origin, ca, tokens: {ann, bob}} (docs: CONTRIBUTING.md)
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BOARD = 'https://board.test:8443';
const GOAL = 'A small text toolkit: count words and sentences, turn titles into slugs, and a command that prints both for a file. Every part has tests.';
const TURN_MS = 8000; // How long a pretend agent takes for a turn, so that there is a middle to disturb.
const APP = '/home/node/ai-kanban'; // AI Kanban on someone's machine
const CODE = '/home/node/code/app'; // and their clone of the project
const PROMISES = {
  goal: 'Two people sign in, connect an agent each, and take a goal from plan to merged pull requests, each reviewing the other’s work',
  code: 'The board’s container has no copy of the code at any point',
  team: 'A person from a second team on the same board sees none of it',
  trouble: 'A revoked agent, a stopped runner and a board restart mid-run each recover without losing work',
  move: 'The board is backed up, restored on a fresh machine and carries on',
};

const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const keep = args.includes('--keep');
const id = `kanban-proof-${crypto.randomBytes(3).toString('hex')}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `${id}-`));
const startedAt = Date.now();
const say = (line) => console.log(`${String(Math.round((Date.now() - startedAt) / 1000)).padStart(4)}s  ${line}`);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const secret = () => crypto.randomBytes(12).toString('hex');

// ---------------------------------------------------------------- checks

const seen = Object.fromEntries(Object.keys(PROMISES).map((k) => [k, []]));
const problems = [];
function check(promise, what, ok, more = '') {
  seen[promise].push(what);
  if (ok) return;
  problems.push(`${what}${more ? `: ${more}` : ''}`);
  say(`WRONG  ${what}${more ? `\n       ${more}` : ''}`);
}
async function until(what, fn, seconds = 60) {
  let last;
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await wait(400)) {
    last = await fn();
    if (last) return last;
  }
  throw new Error(`Waited ${seconds} seconds in vain for ${what}`);
}

// ------------------------------------------------------------ containers

const run = (bin, argv, { input } = {}) =>
  new Promise((resolve, reject) => {
    const child = execFile(bin, argv, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => (err ? reject(Object.assign(new Error(`${bin} ${argv.slice(0, 4).join(' ')}: ${(stderr || err.message).trim().slice(-1500)}`), { code: err.code, stdout })) : resolve(stdout.trim())));
    if (input !== undefined) child.stdin.end(input);
  });
const docker = (...argv) => run('docker', argv);
const names = { ann: `${id}-ann`, bob: `${id}-bob`, carol: `${id}-carol`, git: `${id}-git` };
const made = [];
const inside = (name, command, env = {}) => docker('exec', ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]), name, 'sh', '-c', command);

async function container(name, { image, network, alias, env = {}, volumes = [], command, files = [] }) {
  made.push(name);
  const vars = Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
  await docker('create', '--init', '--name', name, '--network', network, ...(alias ? ['--network-alias', alias] : []), ...vars, ...volumes.flatMap((v) => ['-v', v]), ...(command ? ['--entrypoint', command[0], image, ...command.slice(1)] : [image]));
  for (const [from, to] of files) await docker('cp', '-q', from, `${name}:${to}`);
  await docker('start', name);
}

// One openssl for the lot: an authority, and a certificate from it for the board and the git host.
async function certificates(ca) {
  const at = (f) => path.join(tmp, 'certs', f);
  fs.mkdirSync(at(''), { recursive: true });
  await run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=Only for this proof', '-keyout', path.join(tmp, 'ca.key'), '-out', at('ca.crt')]);
  await run('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=board.test', '-keyout', at('server.key'), '-out', path.join(tmp, 'server.csr')]);
  fs.writeFileSync(path.join(tmp, 'ext'), 'subjectAltName=DNS:board.test,DNS:git.test\nextendedKeyUsage=serverAuth\n');
  await run('openssl', ['x509', '-req', '-in', path.join(tmp, 'server.csr'), '-CA', at('ca.crt'), '-CAkey', path.join(tmp, 'ca.key'), '-CAcreateserial', '-days', '2', '-extfile', path.join(tmp, 'ext'), '-out', at('server.crt')]);
  if (ca) fs.appendFileSync(at('ca.crt'), `\n${fs.readFileSync(ca, 'utf8')}`);
  // Read in the containers by another user than the one here.
  fs.chmodSync(at(''), 0o755);
  for (const f of fs.readdirSync(at(''))) fs.chmodSync(at(f), 0o644);
  return at('');
}

// ---------------------------------------------------------------- people

// Someone at their own machine: everything they ask the board or the git host goes out from there.
class Person {
  constructor(name) {
    this.name = name;
    this.machine = names[name];
    this.password = secret();
    this.manuals = {};
    this.cookie = '';
    this.asked = new Map();
    this.next = 0;
    this.events = [];
  }

  open() {
    this.line = spawn('docker', ['exec', '-i', this.machine, 'node', `${APP}/test/proof/ask.js`], { stdio: ['pipe', 'pipe', 'inherit'] });
    readline.createInterface({ input: this.line.stdout }).on('line', (text) => {
      const out = JSON.parse(text);
      if (out.event) return void this.events.push(out.event);
      this.asked.get(out.id)?.(out);
      this.asked.delete(out.id);
    });
  }

  send(request) {
    const n = (this.next += 1);
    return new Promise((resolve) => {
      this.asked.set(n, resolve);
      this.line.stdin.write(`${JSON.stringify({ id: n, ...request })}\n`);
    });
  }

  // As send(), to the board, as whoever they are signed in as. token: as their agent instead.
  async ask(method, at, body, { token } = {}) {
    const out = await this.send({ method, url: BOARD + at, body, headers: token ? { authorization: `Bearer ${token}` } : { cookie: this.cookie } });
    try {
      out.body = JSON.parse(out.text);
    } catch {}
    return out;
  }

  // The same when it has to work. A board that isn't there now is asked again.
  async board(method, at, body) {
    for (let tries = 0; ; tries++) {
      const out = await this.ask(method, at, body);
      if (out.status >= 200 && out.status < 300) return out.body;
      if (out.status || tries > 60) throw new Error(`${this.name}: ${method} ${at}: ${out.status} ${out.text.slice(0, 500)}`);
      await wait(1000);
    }
  }

  async signIn() {
    const out = await this.ask('POST', '/api/session', { username: this.name, password: this.password });
    if (!out.cookie) throw new Error(`${this.name} can't sign in: ${out.status} ${out.text}`);
    this.cookie = out.cookie;
  }

  async join(link) {
    const out = await this.ask('POST', '/api/links/accept', { secret: link.replace(/.*\/join\//, ''), username: this.name, password: this.password });
    if (!out.cookie) throw new Error(`${this.name} can't join: ${out.status} ${out.text}`);
    this.cookie = out.cookie;
  }

  listen() {
    return this.send({ url: `${BOARD}/api/events`, headers: { cookie: this.cookie }, listen: true });
  }

  // As the runner and the loop are started from a terminal there. The log says what they did.
  start(what, command, env = {}) {
    return docker('exec', '-d', ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]), '-w', APP, this.machine, 'sh', '-c', `exec node ${command} >> /tmp/${what}.log 2>&1`);
  }

  log(what) {
    return inside(this.machine, `cat /tmp/${what}.log 2>/dev/null || true`);
  }

  startRunner() {
    return this.start('runner', 'scripts/runner.js');
  }

  // An agent of their own, with a token from the board and a line for the loop.
  async connectAgent(name) {
    this.bot = name;
    this.token = (await this.board('POST', '/api/teams/1/tokens', { name, kind: 'agent' })).token;
    const agent = { label: `${this.name}'s pretend agent`, bin: 'node', protocol: 'text', headless: [`${APP}/scripts/demo-agent.js`, name, '{prompt}', String(TURN_MS)], provider: `demo-${this.name}` };
    await inside(this.machine, `cat > ${APP}/agents.json <<'END'\n${JSON.stringify({ agents: { [name]: agent } })}\nEND`);
  }

  startAgent() {
    return this.start('agent', `scripts/loop-bridge.js APP --agents ${this.bot} --no-runner --url ${BOARD} --poll 1`, { [`KANBAN_TOKEN_${this.bot.toUpperCase().replace('-', '_')}`]: this.token });
  }
}

const secretIn = (text) => text.match(/\/#\/join\/\S+/)?.[0] ?? (() => { throw new Error(`No link in: ${text}`); })();

// ------------------------------------------------------------- the board

const board = { n: 0, name: '' };
async function startBoard(image, network, certs) {
  board.n += 1;
  board.name = `${id}-board-${board.n}`;
  await container(board.name, {
    image,
    network,
    alias: 'board.test',
    env: { TLS_CERT: '/certs/server.crt', TLS_KEY: '/certs/server.key' },
    volumes: [`${board.name}-data:/data`, `${board.name}-backups:/backups`],
    files: [[certs, '/certs']],
  });
  await until('the board to start', () => inside(board.name, 'wget -qO- http://127.0.0.1:8080/api/health').catch(() => null));
}
const admin = (...argv) => docker('exec', board.name, 'node', 'src/admin.js', ...argv);

// Lines that are in the project's files and nowhere in what people and agents say about them.
const MARK = `proof-${secret()}`;
const CODE_LINES = [MARK, 'export const countWords = ', 'export const countSentences = ', 'export const slugify = ', 'export const report = '];
// Files anywhere in a container that hold a line of the code, or are part of a git repository.
async function codeIn(name) {
  const skip = "-path /proc -prune -o -path /sys -prune -o -path /dev -prune -o";
  const lines = CODE_LINES.map((l) => `-e '${l}'`).join(' ');
  const out = await docker('exec', '-u', 'root', name, 'sh', '-c', `find / ${skip} -type f -size +0 -print0 | xargs -0 grep -laF ${lines} 2>/dev/null; find / ${skip} \\( -name .git -o -name '*.pack' -o -path '*/refs/heads' \\) -print`).catch((err) => (err.stdout === undefined ? Promise.reject(err) : err.stdout));
  return out.split('\n').filter(Boolean);
}

// ------------------------------------------------------------ the second team

const MANUALS = ['/api/guide', '/api/openapi.json'];
const NOWHERE = { key: 'NONE', ref: 'NONE-3', id: 999_999 }; // Neither team has it.

// Everything the API can be asked about the first team's project, as somebody else. The answers must be the ones for a project that doesn't
// exist: another refusal would tell them that it does.
async function sweep(ann, carol, words) {
  const spec = (await ann.board('GET', '/api/openapi.json')).paths;
  const tasks = await ann.board('GET', '/api/tasks?project=APP');
  const run1 = (await ann.board('GET', '/api/projects/APP/loop/runs')).runs?.[0]?.id ?? 1;
  const values = { key: 'APP', ref: tasks[0].key };
  const blank = (text, { key, ref, id }) => [ref, key, id && String(id)].filter(Boolean).reduce((t, x) => t.replaceAll(x, '…'), text ?? '');
  const alike = (theirs, none) => theirs.status === none.status && blank(theirs.text, values) === blank(none.text, NOWHERE);
  const urls = Object.entries(spec)
    .filter(([, on]) => on.get)
    .flatMap(([at]) => (at.includes('/loop/runs/{id}') ? [at.replace('{id}', run1)] : at.startsWith('/api/teams/{id}') ? [at.replace('{id}', 1)] : /\{id\}/.test(at) ? [1, 2].map((n) => at.replace('{id}', at.includes('decisions') ? `D-00${n}` : n)) : [at]))
    .map((at) => at.replace(/\{(\w+)\}/g, (_, name) => values[name] ?? 1))
    .filter((at) => at !== '/api/events')
    .concat(['/api/tasks?project=APP', '/api/activity?project=APP', `/api/activity?task=${values.ref}`, '/api/events?project=APP', '/api/tasks?q=words', '/api/projects/APP/repo/file?path=src/count.js']);
  let theirs = 0;
  for (const at of urls) {
    const [a, c] = await Promise.all([at.startsWith('/api/events') ? { status: 200, text: 'APP' } : ann.ask('GET', at), carol.ask('GET', at)]);
    if (MANUALS.includes(at)) {
      check('team', `carol's ${at} says what it said before the project was there`, c.text === carol.manuals[at]);
      continue;
    }
    // A 404 may repeat what was asked for. Below, it is compared with the one for a project that doesn't exist.
    const told = (text, status = 200) => words.filter((w) => blank(text, status === 404 ? values : {}).includes(w));
    if (a.status === 200 && told(a.text).length) theirs += 1;
    check('team', `carol asks for ${at}`, !told(c.text, c.status).length, `${c.status}, and in it: ${told(c.text, c.status).join(', ')}`);
    if (/APP/.test(at)) {
      const none = await carol.ask('GET', at.replaceAll(values.ref, NOWHERE.ref).replaceAll('APP', NOWHERE.key));
      check('team', `carol's answer to ${at} is the one for a project that doesn't exist`, alike(c, none), `${c.status} ${c.text?.slice(0, 200)}\n       ${none.status} ${none.text?.slice(0, 200)}`);
    }
  }
  // Changing it is no better, nor is her agent.
  for (const [method, at, body] of [['PATCH', '/api/projects/APP', { name: 'Mine' }], ['POST', `/api/tasks/${values.ref}/comments`, { body: 'hello' }], ['POST', `/api/tasks/${values.ref}/claim`, {}], ['POST', '/api/projects/APP/loop/next', {}], ['DELETE', '/api/projects/APP']]) {
    const out = await carol.ask(method, at, body);
    const none = await carol.ask(method, at.replaceAll(values.ref, NOWHERE.ref).replaceAll('APP', NOWHERE.key), body);
    check('team', `carol can't ${method} ${at}`, [403, 404].includes(out.status) && alike(out, none), `${out.status} ${out.text.slice(0, 200)}\n       ${none.status} ${none.text.slice(0, 200)}`);
  }
  for (const [name, input] of [['list_projects', {}], ['list_tasks', { project: 'APP' }], ['get_task', { task: values.ref }], ['get_board', { project: 'APP' }], ['list_activity', {}], ['claim_next_task', { project: 'APP' }]]) {
    const use = (args) => carol.ask('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, { token: carol.token });
    const out = await use(input);
    const none = await use(Object.fromEntries(Object.entries(input).map(([k, v]) => [k, v === 'APP' ? NOWHERE.key : NOWHERE.ref])));
    const leaked = words.filter((w) => blank(out.text, values).includes(w));
    check('team', `carol's agent uses ${name}`, out.status === 200 && !leaked.length && alike(out, none), `${leaked.join(', ')} ${out.text.slice(0, 200)}\n       ${none.text.slice(0, 200)}`);
  }
  check('team', 'the questions were good ones: ann gets answers with the project in them', theirs >= 15, `${theirs} of ${urls.length}`);
  return `${urls.length} addresses: ann sees the project in ${theirs}, carol in none`;
}

// ---------------------------------------------------------------- the run

async function main() {
  const ready = option('--git-host') && JSON.parse(fs.readFileSync(option('--git-host'), 'utf8'));
  let image = option('--image');
  if (!image) {
    image = 'ai-kanban:proof';
    say('building the board’s image');
    await docker('build', '-q', '-t', image, REPO);
  }
  const network = ready?.network ?? id;
  if (!ready) await docker('network', 'create', '--internal', network);
  if ((await docker('network', 'inspect', network, '--format', '{{.Internal}}')) !== 'true') throw new Error(`The network ${network} has a way out`);
  const certs = await certificates(ready?.ca);

  // What someone has on their machine: AI Kanban, for its runner and loop. No Docker, no internet.
  const [ann, bob, carol] = ['ann', 'bob', 'carol'].map((n) => new Person(n));
  const files = ['package.json', 'src', 'scripts', 'test'].map((f) => [path.join(REPO, f), `${APP}/${f}`]);
  const machine = (name, more = {}) => container(name, { image, network, command: ['sleep', 'infinity'], files: [[certs, '/certs']], env: { NODE_EXTRA_CA_CERTS: '/certs/ca.crt', GIT_SSL_CAINFO: '/certs/ca.crt', NODE_OPTIONS: '--disable-warning=ExperimentalWarning', ...more.env }, ...more.options });
  const git = ready ?? { url: 'https://git.test:8443', origin: 'https://git.test:8443/acme/shop/app.git', tokens: { ann: `glpat-${secret()}`, bob: `glpat-${secret()}` } };
  const everyone = ready ? ['ann', 'bob', 'carol'] : ['ann', 'bob', 'carol', 'git'];
  await Promise.all(everyone.map(async (n) => {
    await machine(names[n], n === 'git' ? { env: { PEOPLE: JSON.stringify({ [git.tokens.ann]: 'ann', [git.tokens.bob]: 'bob' }) }, options: { network, alias: 'git.test' } } : {});
    await inside(names[n], `mkdir -p ${APP}`);
    for (const [from, to] of files) await docker('cp', '-q', from, `${names[n]}:${to}`);
  }));
  if (!ready) {
    await docker('exec', '-d', names.git, 'sh', '-c', `exec node ${APP}/test/proof/git-host.js > /tmp/git.log 2>&1`);
    await until('the git host', () => inside(names.git, 'grep ready: /tmp/git.log').catch(() => null));
  }
  await startBoard(image, network, certs);
  for (const p of [ann, bob, carol]) p.open();
  const online = await inside(names.ann, "node -e \"fetch('https://registry.npmjs.org', { signal: AbortSignal.timeout(4000) }).then(() => console.log('online'), () => console.log('offline'))\"");
  if (online !== 'offline') throw new Error('ann’s machine can reach the internet');
  say(`five containers on a closed network: the board, ${ready ? 'three machines, and a GitLab' : 'three people’s machines and a git host'}`);

  // -------------------------------------------- people, projects, agents
  check('team', 'before anybody has signed in, the board tells the network nothing', (await ann.ask('GET', '/api/projects')).status === 503);
  await ann.join(secretIn(await admin('team-mode')));
  await bob.join((await ann.board('POST', '/api/teams/1/invites', { role: 'member' })).secret);
  await carol.join(secretIn(await admin('add-team', 'Others')));
  await ann.board('POST', '/api/projects', {
    key: 'APP', name: 'Text toolkit', repo_source: 'runner', hands_off: true, verification: true, pull_requests: 'gitlab', reviewer_rule: 'different_owner',
    checks: [{ name: 'tests', command: 'sleep 3; node --test', required: true }],
  });
  const others = (await carol.board('GET', '/api/teams')).teams?.[0]?.id ?? 2;
  await carol.board('POST', '/api/projects', { key: 'ELSE', name: 'Something else', team: others });
  carol.token = (await carol.board('POST', `/api/teams/${others}/tokens`, { name: 'carol-bot', kind: 'agent' })).token;
  // What the board tells everybody. It has examples in it, so later it is compared with itself.
  for (const at of MANUALS) carol.manuals[at] = (await carol.ask('GET', at)).text;
  await carol.listen();
  say('ann, bob and carol have signed in: ann and bob in one team, carol in another');

  // ann puts the project on the git host, and bob clones it.
  const withLogin = (p) => git.origin.replace('://', `://oauth2:${git.tokens[p.name]}@`);
  for (const p of [ann, bob]) {
    const clone = `mkdir -p ~/code && git clone -q ${withLogin(p)} ${CODE} 2>&1 && cd ${CODE} && git remote set-url origin ${git.origin} && git config user.name ${p.name} && git config user.email ${p.name}@example.test`;
    if (p === ann) {
      const first = JSON.stringify({ name: 'text-toolkit', type: 'module', scripts: { test: 'node --test' } }, null, 2);
      await inside(p.machine, `${clone} && git checkout -q -B main && printf '%s\\n' '${first}' > package.json && echo '${MARK}' > NOTES && git add -A && git commit -q -m Start && git push -q ${withLogin(p)} main 2>&1 && git fetch -q ${withLogin(p)} '+refs/heads/main:refs/remotes/origin/main' 2>&1`);
    } else await inside(p.machine, clone);
    await p.connectAgent(`${p.name}-bot`);
    const runner = (await p.board('POST', '/api/teams/1/tokens', { name: `${p.name}-machine`, kind: 'runner' })).token;
    const env = { KANBAN_URL: BOARD, KANBAN_RUNNER_TOKEN: runner, KANBAN_GITLAB_TOKEN: git.tokens[p.name], KANBAN_GITLAB_URL: git.url, KANBAN_CA_FILE: '/certs/ca.crt' };
    await inside(p.machine, `cat > ${APP}/.env <<'END'\n${Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n')}\nEND\necho '${JSON.stringify({ APP: CODE })}' > ${APP}/repos.json`);
    await p.startRunner();
  }
  const online2 = () => ann.board('GET', '/api/projects/APP/runner').then((r) => r.machines?.filter((m) => m.online).length === 2);
  await until('both machines to connect', online2);
  check('code', 'the look for code finds it where it is: on ann’s machine', (await codeIn(names.ann)).some((f) => f.startsWith(CODE)));

  // From here on the board is looked through again and again, also while it is being restarted and moved.
  let looks = 0;
  let looking = true;
  const lookout = (async () => {
    while (looking) {
      const name = board.name;
      const found = await codeIn(name).catch(() => null); // Not running just now.
      if (found) {
        looks += 1;
        check('code', `look ${looks} at the board’s container`, !found.length, found.slice(0, 5).join(', '));
      }
      await wait(2000);
    }
  })();

  await ann.board('POST', '/api/projects/APP/loop/start', { goal: GOAL, participants: [ann.bot, bob.bot], reset_iterations: true });
  for (const p of [ann, bob]) await p.startAgent();
  say('ann’s and bob’s agents have started on the goal, each on its own machine');

  const tasks = () => ann.board('GET', '/api/tasks?project=APP');
  const task = (key) => ann.board('GET', `/api/tasks/${key}`);
  const turns = async (key) => ((await Promise.all([ann, bob].map((p) => p.log('agent')))).join('\n').match(new RegExp(`\\] implement ${key}: `, 'g')) ?? []).length;

  // ------------------------------------------------------ a revoked agent
  const held = await until('ann’s agent to be at work', async () => (await tasks()).find((t) => t.status === 'in_progress' && t.assignee === ann.bot));
  await wait(1000);
  const { tokens } = await ann.board('GET', '/api/teams/1/tokens');
  await ann.board('DELETE', `/api/tokens/${tokens.find((t) => t.name === ann.bot).id}`);
  const revoked = ann.bot;
  const freed = await task(held.key);
  check('trouble', 'work of a revoked agent is free again at once', freed.assignee !== revoked || freed.status !== 'in_progress', `${freed.status}, ${freed.assignee}`);
  check('trouble', 'a revoked token opens nothing', (await ann.ask('GET', '/api/projects', undefined, { token: ann.token })).status === 401);
  // Its name stays with what it did, so ann's next agent has another one, and takes its seat.
  await inside(ann.machine, "pkill -f 'scripts/loop-bridge[.]js'");
  await ann.connectAgent('ann-second');
  await ann.board('POST', '/api/projects/APP/loop/swap', { from: revoked, to: ann.bot });
  await ann.startAgent();
  say(`${revoked} was revoked while it worked on ${held.key}, and ann has connected ${ann.bot} instead`);

  // ----------------------------------------------------- a stopped runner
  const checking = async () => {
    for (const p of [ann, bob]) {
      const last = (await p.log('runner')).split('\n').at(-1);
      const key = last.match(/(APP-\d+): verifying/)?.[1];
      if (key) return { p, key };
    }
    return null;
  };
  const cut = await until('a runner to be in the middle of a check', checking, 120);
  await inside(cut.p.machine, "pkill -9 -f 'scripts/runner[.]js'");
  await wait(500);
  await cut.p.startRunner();
  say(`${cut.p.name}’s runner was killed while it checked ${cut.key}, and has started again`);

  // ------------------------------------------------------ a board restart
  const busy = await until('an agent to be in the middle of a turn', async () => (await tasks()).find((t) => (t.status === 'in_progress' && t.assignee) || (t.status === 'review' && t.review_assignee)), 200);
  await docker('kill', '--signal', 'KILL', board.name);
  await wait(TURN_MS + 4000);
  await docker('start', board.name);
  say(`the board was killed while an agent was busy with ${busy.key}, and is back after ${Math.round((TURN_MS + 4000) / 1000)} seconds`);
  const waited = await until('that agent to hand in its turn', async () => (await Promise.all([ann, bob].map((p) => p.log('agent')))).some((l) => /keeping what this turn did/.test(l)), 60).catch(() => false);
  check('trouble', 'an agent that finished while the board was away kept its work until the board was back', waited);
  const again = await until(`${cut.key} to be checked after all`, async () => {
    const t = await task(cut.key);
    return ['passed', 'failed'].includes(t.verification?.state) || t.reviews.some((r) => r.event !== 'submitted') ? t : null;
  }, 200);
  check('trouble', 'the check that was cut short was done again', Boolean(again));
  say(`${cut.key} was checked after all`);

  // ------------------------------------------- people merge what was reviewed
  const merged = [];
  const project = encodeURIComponent(new URL(git.origin).pathname.replace(new URL(git.url).pathname.replace(/\/$/, ''), '').replace(/^\/|\.git$/g, ''));
  async function mergeOpen() {
    for (const t of await tasks()) {
      const pull = t.merge ?? (await task(t.key)).merge;
      if (t.status === 'done' || pull?.state !== 'open' || !pull.number || merged.some((m) => m.key === t.key)) continue;
      const { handoff } = await task(t.key);
      const by = handoff.submitted_by === bob.bot ? ann : bob;
      const out = await by.send({ method: 'PUT', url: `${git.url}/api/v4/projects/${project}/merge_requests/${pull.number}/merge`, headers: { authorization: `Bearer ${git.tokens[by.name]}` }, body: {} });
      if (out.status !== 200) {
        if (ready && [405, 406, 422].includes(out.status)) continue; // GitLab is still looking whether it can be merged.
        throw new Error(`${by.name} can't merge !${pull.number}: ${out.status} ${out.text}`);
      }
      merged.push({ key: t.key, by: by.name, number: pull.number });
      say(`${by.name} merged !${pull.number}, ${t.key} by ${handoff.submitted_by}`);
    }
  }
  await until('the first merge to come back to the board', async () => (await mergeOpen(), (await tasks()).some((t) => t.status === 'done')), 300);

  // --------------------------------------------- the board moves elsewhere
  const words = ['Text toolkit', 'text toolkit', 'APP-', 'ann-bot', 'ann-second', 'bob-bot', 'Count words', 'slug', GOAL.slice(0, 20)];
  say(`second team: ${await sweep(ann, carol, words)}`);
  const before = await tasks();
  await admin('backup');
  const [file] = (await inside(board.name, 'ls -t /backups/*-manual.db')).split('\n');
  const copy = path.join(tmp, 'backup.db');
  await docker('cp', '-q', `${board.name}:${file}`, copy);
  const old = board.name;
  await docker('rm', '-f', '-v', old);
  await docker('volume', 'rm', `${old}-data`, `${old}-backups`);
  await startBoard(image, network, certs);
  await new Promise((resolve, reject) => {
    const child = spawn('docker', ['exec', '-i', board.name, 'node', 'src/admin.js', 'restore', '-'], { stdio: ['pipe', 'ignore', 'inherit'] });
    child.on('exit', (code) => (code ? reject(new Error('The restore failed')) : resolve()));
    fs.createReadStream(copy).pipe(child.stdin);
  });
  await docker('restart', board.name);
  await until('the restored board', () => ann.ask('GET', '/api/health').then((r) => r.status === 200));
  check('move', 'old sign-ins ended with the restore', (await ann.ask('GET', '/api/projects')).status === 401);
  for (const p of [ann, bob, carol]) await p.signIn();
  await carol.listen();
  const after = await tasks();
  check('move', 'every task is there, with what was done', before.every((t) => after.some((x) => x.key === t.key && (t.status !== 'done' || x.status === 'done'))), JSON.stringify(after.map((t) => [t.key, t.status])));
  await until('both machines to connect to the new board', online2, 90);
  say('the board’s machine is gone; its last backup runs on a fresh one, and both machines have connected');

  // ------------------------------------------------------------ to the end
  const loop = await until('the loop to finish', async () => {
    await mergeOpen();
    const l = await ann.board('GET', '/api/projects/APP/loop');
    if (['paused', 'stopped'].includes(l.status)) throw new Error(`The loop is ${l.status}: ${l.stop_reason}`);
    return l.status === 'completed' ? l : null;
  }, 600);
  say(`the goal is reached: ${loop.stop_reason ?? 'both agents agree'}`);
  looking = false;
  await lookout;

  const all = await Promise.all((await tasks()).map((t) => task(t.key)));
  check('goal', 'three tasks are done, each through a merged pull request', all.length === 3 && all.every((t) => t.status === 'done' && t.merge?.state === 'merged') && merged.length === 3, JSON.stringify(all.map((t) => [t.key, t.status, t.merge?.state])));
  const reviews = all.flatMap((t) => t.reviews.filter((r) => r.event === 'accepted').map((r) => ({ key: t.key, by: r.owner, of: t.reviews.findLast((x) => x.event === 'submitted').owner })));
  check('goal', 'nobody’s agent accepted work of the same person', reviews.length >= 3 && reviews.every((r) => r.by && r.of && r.by !== r.of), JSON.stringify(reviews));
  check('goal', 'each has reviewed the other’s', ['ann', 'bob'].every((n) => reviews.some((r) => r.by === n)), JSON.stringify(reviews));
  check('goal', 'both merged something of the other’s', new Set(merged.map((m) => m.by)).size === 2, JSON.stringify(merged));
  const report = await ann.board('GET', '/api/projects/APP/loop/runs/latest');
  check('goal', 'the runners proved all of it', report.totals.done === 3 && report.totals.proven === 3, JSON.stringify(report.totals));
  // What is on the git host now, in a clone that has never seen any of this.
  const fresh = await inside(names.bob, `git clone -q ${withLogin(bob)} /tmp/fresh 2>&1 && cd /tmp/fresh && ls src && node --test 2>&1 | grep -E '^. (pass|fail)' && node src/cli.js NOTES`).catch((err) => err.message);
  check('goal', 'the base branch on the git host has all three parts, and its tests pass', /cli\.js\s+count\.js\s+slug\.js/.test(fresh) && /fail 0/.test(fresh) && /words: 1/.test(fresh), fresh);

  for (const t of all) {
    const rounds = t.reviews.filter((r) => r.event === 'submitted').length;
    const n = await turns(t.key);
    say(`${t.key} ${t.title}: ${n} turns, ${rounds} submissions, by ${t.assignee}`);
    check('trouble', `no turn on ${t.key} was for nothing, but for the one that was revoked`, n - rounds <= (t.key === held.key ? 1 : 0), `${n} turns for ${rounds} submissions`);
  }
  check('code', 'the board’s container was looked through all along', looks >= 10, `${looks} times`);
  const mounts = await docker('inspect', board.name, '--format', '{{range .Mounts}}{{.Destination}} {{end}}');
  check('code', 'nothing but its data and backups is mounted in it', mounts.split(' ').filter(Boolean).sort().join() === '/backups,/data', mounts);
  say(`second team: ${await sweep(ann, carol, words)}`);
  const heard = carol.events.filter((e) => /APP|ann|bob/.test(e));
  await carol.board('POST', '/api/tasks', { project: 'ELSE', title: 'Seen by carol only' });
  await until('carol’s own live update', () => carol.events.some((e) => e.includes('ELSE')), 10);
  check('team', 'carol’s live updates never mentioned the other team', !heard.length, heard.slice(0, 3).join(' | '));
  check('move', 'work went on after the move', all.filter((t) => t.status === 'done').length > before.filter((t) => t.status === 'done').length);
  if (!ready) {
    const pushes = (await inside(names.git, 'cat "$(dirname "$(find /tmp -name pushes.log)")/pushes.log"')).split('\n').map((l) => l.split(' ')[0]);
    check('goal', 'only task branches were pushed, after ann’s first commit', pushes[0] === 'refs/heads/main' && pushes.slice(1).every((r) => /^refs\/heads\/kanban\/app-\d+$/.test(r)), pushes.join(', '));
  }
}

async function clean() {
  if (keep) return say(`left running: ${made.join(', ')}. Remove them with: docker rm -f -v ${made.join(' ')} && docker network rm ${id}`);
  await docker('rm', '-f', '-v', ...made).catch(() => {});
  const volumes = Array.from({ length: board.n }, (_, i) => `${id}-board-${i + 1}`).flatMap((n) => [`${n}-data`, `${n}-backups`]);
  for (const v of volumes) await docker('volume', 'rm', v).catch(() => {});
  await docker('network', 'rm', id).catch(() => {});
  fs.rmSync(tmp, { recursive: true, force: true });
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => clean().finally(() => process.exit(1)));

let failed = null;
try {
  await main();
} catch (err) {
  failed = err;
}
if (failed || problems.length) {
  for (const n of ['ann', 'bob']) {
    for (const what of ['agent', 'runner']) console.error(`\n--- ${n}: ${what}\n${(await inside(names[n], `tail -60 /tmp/${what}.log`).catch(() => '')).slice(-6000)}`);
  }
  console.error(`\n--- board\n${(await docker('logs', '--tail', '40', board.name).catch(() => '')).slice(-4000)}`);
}
await clean();
console.log('');
for (const [k, title] of Object.entries(PROMISES)) console.log(`${failed || !seen[k].length ? '?   ' : 'ok  '} ${title} (${seen[k].length} checks)`);
if (failed) console.error(`\nIt didn't get to the end: ${failed.stack}`);
if (problems.length) console.error(`\n${problems.length} wrong:\n- ${problems.join('\n- ')}`);
process.exit(failed || problems.length ? 1 : 0);
