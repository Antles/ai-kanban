// Who may use what on a team board: every route and every tool, as everyone. docs/design/teams.md, section 9.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ROUTES, TOOLS, assertComplete, enough } from '../src/access.js';
import { cheapPasswords, startServer, tempRepo } from './helpers.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PASSWORD = 'correct horse battery';
cheapPasswords();
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
// In everything our team wrote, so it can be looked for in what others get to see.
const SECRET = 'XYZZY';

// ---------------------------------------------------------------- the board
//
// Our team: the admin ann, the member max (whose agents are max-bot and max-peer, and whose machine is max-mac) and the viewer vic.
// The other team: its admin oz, their agent oz-bot and their machine, called max-mac too. Our projects: OPEN is hands-off, SHUT isn't, DONE and SIGN are for ending a loop.

let dir;
let repo;
let file;
let who; // {name: {headers, id}}
let ids; // what the requests below name

const request = async (base, headers, { method = 'GET', url, body, raw }) => {
  const res = await fetch(base + url, {
    method,
    headers: { 'content-type': raw ? 'image/png' : 'application/json', ...headers },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  const text = await res.text();
  return { status: res.status, text, vary: res.headers.get('vary'), set: res.headers.get('set-cookie'), body: res.headers.get('content-type')?.includes('json') && text ? JSON.parse(text) : text };
};

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-access-'));
  repo = tempRepo();
  const first = repo.commit({ 'README.md': 'hello\n', 'src/a.js': '1\n' });
  repo.git('checkout', '-q', '-b', 'work');
  const commit = repo.commit({ 'src/a.js': '2\n' });
  repo.git('checkout', '-q', 'main');
  assert.notEqual(first, commit);
  file = path.join(dir, 'kanban.db');
  const s = await startServer({ dbPath: file });
  who = {};
  const as = (name) => async (method, url, body, raw) => {
    const res = await request(s.base, who[name]?.headers ?? {}, { method, url, body, raw });
    assert.ok(res.status < 300, `${name} ${method} ${url}: ${res.status} ${res.text}`);
    return res.set ? { ...res.body, cookie: res.set.split(';')[0] } : res.body;
  };
  for (const [key, hands_off] of [['OPEN', true], ['SHUT', false], ['DONE', true], ['SIGN', true]]) {
    await s.director('POST', '/api/projects', { key, name: `${SECRET} ${key}`, description: SECRET, hands_off, repo_path: repo.dir });
  }
  who.ann = { headers: { 'x-role': 'director' } };
  who.ann = { headers: { cookie: (await as('ann')('POST', '/api/team-mode', { username: 'ann', password: PASSWORD })).cookie }, id: 1 };
  const ann = as('ann');
  const join = async (username, invite) => {
    const made = await as('nobody')('POST', '/api/links/accept', { secret: invite.secret, username, password: PASSWORD });
    who[username] = { headers: { cookie: made.cookie }, id: made.user.id };
  };
  await join('max', await ann('POST', '/api/teams/1/invites', { role: 'member' }));
  await join('vic', await ann('POST', '/api/teams/1/invites', { role: 'viewer' }));
  // A second team is made on the server. Ann invites its first admin, then leaves it.
  const theirs = s.app.kanban.teams.create({ name: 'Theirs' });
  s.app.kanban.teams.setRole(theirs.id, who.ann.id, 'admin');
  await join('oz', await ann('POST', `/api/teams/${theirs.id}/invites`, { role: 'admin' }));
  s.app.kanban.teams.removeMember(theirs.id, who.ann.id);
  const tokens = {};
  for (const [owner, name, team] of [['ann', 'ann-bot', 1], ['max', 'max-bot', 1], ['max', 'max-peer', 1], ['oz', 'oz-bot', theirs.id]]) {
    const made = await as(owner)('POST', `/api/teams/${team}/tokens`, { name });
    who[name] = { headers: { authorization: `Bearer ${made.token}` } };
    tokens[name] = made.id;
  }
  for (const [owner, name, team] of [['max', 'max-mac', 1], ['oz', 'oz-mac', theirs.id]]) {
    const made = await as(owner)('POST', `/api/teams/${team}/tokens`, { name: 'max-mac', kind: 'runner' });
    who[name] = { headers: { authorization: `Bearer ${made.token}` } };
  }
  await as('oz')('POST', '/api/projects', { key: 'THEIRS', name: 'Theirs' });

  ids = { commit, theirs: theirs.id, tokens };
  const bot = as('max-bot');
  for (const key of ['OPEN', 'SHUT']) {
    const task = async (fields) => (await ann('POST', '/api/tasks', { project: key, title: SECRET, description: SECRET, status: 'todo', ...fields })).key;
    const c = { key, epic: (await ann('POST', `/api/projects/${key}/epics`, { title: `${SECRET} epic` })).key };
    c.free = await task({ context: ['README.md'] });
    c.held = await task({ criteria: [SECRET, '[director] looks right'], description: `${SECRET}\n- [ ] in the text`, context: ['README.md'], labels: [SECRET] });
    c.plain = await task();
    c.gated = await task({ prerequisites: [SECRET] });
    c.review = await task();
    for (const ref of [c.held, c.plain, c.review]) await bot('POST', `/api/tasks/${ref}/claim`, {});
    await bot('POST', `/api/tasks/${c.review}/submit`, { summary: SECRET, commit, branch: 'work' });
    await bot('POST', `/api/tasks/${c.held}/comments`, { body: SECRET });
    c.attachment = (await bot('POST', `/api/tasks/${c.held}/attachments?filename=${SECRET}.png`, undefined, PNG)).id;
    c.question = (await bot('POST', `/api/tasks/${c.held}/questions`, { question: `${SECRET}?`, blocking: false })).id;
    c.milestone = (await ann('POST', `/api/projects/${key}/milestones`, { name: `${SECRET} ${key} milestone`, tasks: [c.held] })).id;
    c.sprint = (await ann('POST', `/api/projects/${key}/sprints`, { name: `${SECRET} ${key} sprint`, tasks: [c.held] })).id;
    await ann('POST', `/api/projects/${key}/decisions`, { title: SECRET, decision: SECRET });
    await ann('POST', `/api/projects/${key}/lessons`, { text: `${SECRET} rule` });
    await ann('PATCH', `/api/projects/${key}/brief`, { users: SECRET, value: SECRET });
    await ann('POST', `/api/projects/${key}/findings`, { title: SECRET, claim: SECRET, task: c.held, quote: SECRET });
    c.turn = Number(
      s.app.kanban.q("INSERT INTO lead_turns (project_id, kind, question, about, agent, started_at, seen_at) SELECT id, 'check_brief', ?, '{\"parts\":[]}', 'max-bot', '2026', '2026' FROM projects WHERE key = ?").run(SECRET, key).lastInsertRowid,
    );
    s.app.kanban.q("INSERT INTO bets (project_id, number, kind, title, terms, state, awaits, authors, created_at, updated_at) SELECT id, 1, 'change', ?, '{}', 'proposed', 'challenge', '[\"max-bot\"]', '2026', '2026' FROM projects WHERE key = ?").run(SECRET, key);
    ids[key] = c;
  }
  for (const key of ['OPEN', 'DONE', 'SIGN']) {
    await ann('POST', `/api/projects/${key}/loop/start`, { goal: SECRET, participants: ['max-bot', 'max-peer'], ...(key !== 'OPEN' && { allow_task_generation: false }) });
  }
  s.app.kanban.q("INSERT INTO lead_days (project_id, day) SELECT id, '2026-12-20' FROM projects WHERE key IN ('OPEN', 'SHUT', 'DONE', 'SIGN')").run();
  await bot('POST', '/api/projects/SIGN/loop/complete', { summary: SECRET });
  const spare = await ann('POST', '/api/teams/1/invites', { role: 'member' });
  Object.assign(ids, { invite: spare.id, secret: spare.secret });
  await s.close();
});

after(() => {
  repo?.remove();
  fs.rmSync(dir, { recursive: true, force: true });
});

// A copy of that board of one's own, for requests that change it.
let copies = 0;
async function board() {
  const dbPath = path.join(dir, `copy-${copies++}.db`);
  fs.copyFileSync(file, dbPath);
  const s = await startServer({ dbPath });
  return { ...s, dbPath, ask: (name, req) => request(s.base, who[name]?.headers ?? {}, req) };
}

// Runs the jobs a few at a time.
async function each(jobs, run, width = 6) {
  const queue = [...jobs];
  await Promise.all(Array.from({ length: width }, async () => {
    while (queue.length) await run(queue.shift());
  }));
}

// ------------------------------------------------------- one request per route
//
// ({c, me}) => {url parameters, body, query}. c: the project it is about, or one that doesn't exist. me: who asks.
// `reached`: what an allowed request may be answered with instead of success, when that shows it got past every check.

const nothing = () => ({});
const target = ({ me }) => (me === 'ann' ? who.vic.id : who[me]?.id ?? who.vic.id);
const ownToken = ({ me }) => (me === 'ann' ? ids.tokens['ann-bot'] : ids.tokens['max-peer']);
const at = (key) => ({ c }) => ({ key: c.missing ? c.key : key });
const REQUESTS = {
  'POST /api/board/backup': () => ({ reached: /keeps nothing on disk|nothing to back up/ }),
  'POST /api/projects': () => ({ body: { key: 'NEW' } }),
  'PATCH /api/projects/:key': () => ({ body: { name: 'Renamed' } }),
  'POST /api/projects/:key/glossary/import': () => ({ body: { markdown: '**Task**:\n_Avoid_: ticket' } }),
  'GET /api/projects/:key/repo/file': () => ({ query: 'path=README.md' }),
  'POST /api/projects/:key/import': () => ({ body: { tasks: [{ external_id: 'X-1', title: 'T' }] } }),
  'POST /api/projects/:key/loop/start': () => ({ body: { goal: 'Go' } }),
  'PATCH /api/projects/:key/loop': () => ({ body: { goal: 'Go on' } }),
  'POST /api/projects/:key/loop/next': () => ({ body: { wait_seconds: 0 } }),
  'POST /api/projects/:key/loop/release': () => ({ body: { interrupted: 'offline' } }),
  'POST /api/projects/:key/loop/resting': () => ({ body: { until: new Date(Date.now() + 3_600_000).toISOString(), reason: 'usage limit reached' } }),
  'POST /api/projects/:key/loop/team': () => ({ body: { program: 'a-program' } }),
  'POST /api/projects/:key/loop/swap': () => ({ body: { from: 'max-peer', to: 'other' } }),
  'POST /api/projects/:key/loop/complete': (r) => ({ ...at('DONE')(r), body: { summary: 'All done' } }),
  'POST /api/projects/:key/loop/verify': (r) => ({ ...at('SIGN')(r), body: { verdict: 'accept' }, agent: 'max-peer' }),
  'PATCH /api/projects/:key/brief': () => ({ body: { signals: 'Fewer bugs' } }),
  'POST /api/projects/:key/exams': () => ({ body: { cases: 'a'.repeat(16), scoring: '1', versions: [{ commit: 'b'.repeat(10), runs: 3, found: { mean: 1, spread: 0 }, missed: { mean: 1, spread: 0 }, false_alarms: { mean: 0, spread: 0 }, minutes: 1, tokens: 1 }] }, reached: /has no lead/ }),
  'POST /api/projects/:key/findings': ({ c }) => ({ body: { title: 'T', claim: 'C', task: c.held, quote: 'Q' } }),
  'GET /api/projects/:key/bets/:id': () => ({ id: 'B-001' }),
  'POST /api/projects/:key/bets/:id/stop': () => ({ id: 'B-001', body: { reason: 'R' } }),
  'POST /api/projects/:key/bets/:id/delivered': () => ({ id: 'all' }),
  'GET /api/projects/:key/findings/:id': () => ({ id: 'F-001' }),
  'PATCH /api/projects/:key/findings/:id': () => ({ id: 'F-001', body: { state: 'dismissed', reason: 'R' } }),
  'GET /api/lead/turns/:id/files': ({ c }) => ({ id: c.turn }),
  'POST /api/lead/turns/:id/answer': ({ c }) => ({ id: c.turn, body: { answer: {} } }),
  'POST /api/lead/turns/:id/heartbeat': ({ c }) => ({ id: c.turn }),
  'GET /api/projects/:key/loop/runs/:id': () => ({ id: 'latest' }),
  'GET /api/projects/:key/loop/runs/:id/report.html': () => ({ id: 'latest' }),
  'GET /api/projects/:key/updates/:day': () => ({ day: 'latest' }),
  'GET /api/projects/:key/updates/:day/page.html': () => ({ day: 'latest' }),
  'POST /api/projects/:key/usage': () => ({ body: { input_tokens: 5 } }),
  'POST /api/projects/:key/lessons': () => ({ body: { text: 'Test first' } }),
  'PATCH /api/projects/:key/lessons/:id': () => ({ id: 'L-1', body: { text: 'Test last' } }),
  'POST /api/runner/reads/claim': () => ({ body: { projects: ['OPEN'] } }),
  'POST /api/runner/reads/:id/answer': () => ({ id: 1 }),
  'POST /api/runner/pulls/claim': () => ({ body: { repos: ['OPEN'] } }),
  'POST /api/runner/pulls/:id/report': () => ({ id: 1 }),
  'POST /api/runner/mails/claim': () => ({ body: { projects: ['OPEN'], at: '08:00', due_at: '2026-12-24T08:00:00Z', receiver: '0123456789abcdef' } }),
  'POST /api/runner/mails/off': () => ({ body: { receiver: '0123456789abcdef' } }),
  'POST /api/runner/mails/:id/report': () => ({ id: 1, body: { sent: true } }),
  'POST /api/runner/deliveries/claim': () => ({ body: { projects: ['OPEN'] } }),
  'POST /api/runner/deliveries/start': ({ c }) => ({ body: { project: c.key, commit: 'a'.repeat(40) }, reached: /Nobody has allowed/ }),
  'POST /api/runner/deliveries/:id/report': () => ({ id: 1 }),
  'POST /api/runner/jobs/:id/heartbeat': () => ({ id: 1 }),
  'POST /api/runner/jobs/:id/finish': () => ({ id: 1, body: { status: 'retry' } }),
  'POST /api/projects/:key/milestones': () => ({ body: { name: 'M' } }),
  'GET /api/milestones/:id': ({ c }) => ({ id: c.milestone }),
  'PATCH /api/milestones/:id': ({ c }) => ({ id: c.milestone, body: { description: 'x' } }),
  'DELETE /api/milestones/:id': ({ c }) => ({ id: c.milestone }),
  'POST /api/projects/:key/epics': () => ({ body: { title: 'E' } }),
  'POST /api/projects/:key/sprints': () => ({ body: { goal: 'G' } }),
  'GET /api/sprints/:id': ({ c }) => ({ id: c.sprint }),
  'PATCH /api/sprints/:id': ({ c }) => ({ id: c.sprint, body: { goal: 'x' } }),
  'DELETE /api/sprints/:id': ({ c }) => ({ id: c.sprint }),
  'POST /api/tasks': ({ c }) => ({ body: { project: c.key, title: 'T' } }),
  'POST /api/tasks/bulk': ({ c }) => ({ body: { tasks: [{ project: c.key, title: 'T' }] } }),
  'GET /api/tasks/:ref/diff': ({ c }) => ({ ref: c.review }),
  'PATCH /api/tasks/:ref': () => ({ body: { title: 'New title' } }),
  'DELETE /api/tasks/:ref': nothing,
  'POST /api/tasks/:ref/move': () => ({ body: { status: 'todo' } }),
  'POST /api/tasks/:ref/claim': ({ c }) => ({ ref: c.free, body: {} }),
  'POST /api/tasks/:ref/claim-review': ({ c }) => ({ ref: c.review, body: {}, agent: 'max-peer' }),
  'POST /api/projects/:key/claim-review': () => ({ body: {}, agent: 'max-peer' }),
  // People have no work of their own to keep alive.
  'POST /api/tasks/:ref/heartbeat': ({ me }) => (who[me]?.id ? { reached: /isn't claimed by/ } : {}),
  'POST /api/tasks/:ref/criteria': () => ({ body: { items: [0], evidence: 'saw it' } }),
  'POST /api/tasks/:ref/context/recheck': () => ({ body: { note: 'still right' } }),
  'POST /api/tasks/:ref/prerequisites': ({ c }) => ({ ref: c.gated, body: { items: [0] } }),
  'POST /api/tasks/:ref/submit': ({ c }) => ({ ref: c.plain, body: { summary: 'Done', commit: ids.commit, branch: 'work' } }),
  'POST /api/tasks/:ref/pull-request/retry': ({ c }) => ({ ref: c.review, reached: /no pull request waiting to be tried again/ }),
  'POST /api/tasks/:ref/review': ({ c }) => ({ ref: c.review, body: { verdict: 'accept', feedback: 'Read it' }, agent: 'max-peer' }),
  'POST /api/tasks/:ref/comments': () => ({ body: { body: 'Hi' } }),
  'POST /api/tasks/:ref/questions': ({ c, me }) => ({ ref: who[me]?.id ? c.free : c.held, body: { question: 'Which?' } }),
  'POST /api/questions/:id/answer': ({ c }) => ({ id: c.question, body: { answer: 'That' } }),
  'POST /api/projects/:key/decisions': () => ({ body: { title: 'T', decision: 'D' } }),
  'GET /api/projects/:key/decisions/:id': () => ({ id: 'D-001' }),
  'POST /api/tasks/:ref/attachments': () => ({ query: 'filename=a.png', raw: PNG }),
  'GET /api/attachments/:id': ({ c }) => ({ id: c.attachment }),
  'DELETE /api/attachments/:id': ({ c }) => ({ id: c.attachment }),
  'POST /api/session': ({ me }) => ({ body: { username: who[me]?.id ? me : 'vic', password: PASSWORD } }),
  'POST /api/links/look': () => ({ body: { secret: ids.secret } }),
  'POST /api/links/accept': () => ({ body: { secret: ids.secret, username: 'newcomer', password: PASSWORD }, reached: /already in/ }),
  'PATCH /api/me': () => ({ body: { display_name: 'Me' } }),
  'PATCH /api/teams/:id': ({ c }) => ({ id: c.team, body: { name: 'New name' } }),
  'GET /api/teams/:id/members': ({ c }) => ({ id: c.team }),
  'PATCH /api/teams/:id/members/:user': ({ c }) => ({ id: c.team, user: who.vic.id, body: { role: 'member' } }),
  'DELETE /api/teams/:id/members/:user': (r) => ({ id: r.c.team, user: target(r) }),
  'POST /api/teams/:id/members/:user/reset': ({ c }) => ({ id: c.team, user: who.vic.id }),
  'GET /api/teams/:id/invites': ({ c }) => ({ id: c.team }),
  'POST /api/teams/:id/invites': ({ c }) => ({ id: c.team, body: { role: 'member' } }),
  'DELETE /api/teams/:id/invites/:invite': ({ c }) => ({ id: c.team, invite: ids.invite }),
  'GET /api/teams/:id/log': ({ c }) => ({ id: c.team }),
  'GET /api/teams/:id/tokens': ({ c }) => ({ id: c.team }),
  'POST /api/teams/:id/tokens': ({ c }) => ({ id: c.team, body: { name: 'new-bot' } }),
  'POST /api/tokens/:id/replace': (r) => ({ id: r.c.token ?? ownToken(r) }),
  'PATCH /api/tokens/:id': (r) => ({ id: r.c.token ?? ownToken(r), body: { vendor: 'google' } }),
  'DELETE /api/tokens/:id': (r) => ({ id: r.c.token ?? ownToken(r) }),
};
const ours = (key) => ({ ...ids[key], team: 1 });
const missing = () => ({ missing: true, key: 'NOPE', team: 99, token: 99, ...Object.fromEntries(['epic', 'free', 'held', 'plain', 'gated', 'review'].map((k) => [k, 'NOPE-1'])), attachment: 99999, question: 99999, turn: 99999, milestone: 99999, sprint: 99999 });

// The request for a route, made from its pattern. A route this test has no request for fails it.
function make(route, me, c) {
  const [method, pattern] = route.split(' ');
  const { query, body, raw, reached, agent, ...params } = { key: c.key, ref: c.held, ...REQUESTS[route]?.({ c, me }) };
  const url = pattern.replace(/:(\w+)/g, (_, name) => {
    assert.ok(params[name] !== undefined, `test/access.test.js needs a request for ${route}`);
    return params[name];
  });
  return { route, method, url: query ? `${url}?${query}` : url, body: method === 'GET' ? undefined : (body ?? (raw ? undefined : {})), raw, reached, agent };
}
const passes = (res, { reached }) => res.status < 300 || (reached && res.status === 409 && reached.test(res.text));
const label = (me, req, res) => `${me} ${req.method} ${req.url}: ${res.status} ${res.text.slice(0, 200)}`;
// Everything but the live stream (a test of its own) and /mcp, which has a table of its own.
const routes = () => Object.entries(ROUTES).filter(([route]) => !['GET /api/events', 'POST /mcp'].includes(route));
const PERSONAL_ONLY = 'POST /api/team-mode';
// Those that name something of a team, so that another team's is not found.
const naming = (route) => /:/.test(route) || ['POST /api/tasks', 'POST /api/tasks/bulk'].includes(route);

test('every route does what the table says for an admin, a member and a viewer', async () => {
  const shared = await board();
  try {
    const jobs = routes().flatMap(([route, rule]) => [['ann', 'admin'], ['max', 'member'], ['vic', 'viewer']].map(([me, role]) => ({ route, rule, me, role })));
    // First what is refused, on one board that must come out of it as it was.
    const refused = jobs.filter(({ rule, role }) => rule.person === 'no' || !enough(role, rule.person));
    const watch = await watcher(shared, ['ann', 'max', 'vic']);
    await each(refused, async ({ route, me, rule }) => {
      const req = make(route, me, ours('OPEN'));
      const res = await shared.ask(me, req);
      assert.equal(res.status, route === PERSONAL_ONLY ? 409 : 403, label(me, req, res));
      assert.match(res.body.error, rule.person === 'no' ? /Only (agents|runners)|team board already/ : /admins|Viewers/);
    });
    watch('a refused request changed the board');
    await each(jobs.filter((j) => !refused.includes(j)), async ({ route, me }) => {
      const req = make(route, me, ours('OPEN'));
      const own = req.method === 'GET' ? shared : await board();
      const res = await own.ask(me, req);
      if (own !== shared) await own.close();
      assert.ok(passes(res, req), label(me, req, res));
    });
    assert.equal(jobs.length, 3 * (Object.keys(ROUTES).length - 2));
  } finally {
    await shared.close();
  }
});

test('every route does what the table says for a runner', async () => {
  const s = await board();
  try {
    const watch = await watcher(s, ['max-mac', 'oz-mac']);
    const allowed = [];
    await each(routes(), async ([route, rule]) => {
      const req = make(route, 'max-mac', ours('OPEN'));
      if (rule.runner !== 'no') return allowed.push(req);
      const res = await request(s.base, { ...who['max-mac'].headers, 'x-role': 'director', 'x-agent': 'max-bot' }, req);
      assert.equal(res.status, 403, label('max-mac', req, res));
      assert.match(res.body.error, /only for taking jobs and reading code/);
    });
    watch('a refused request changed the board');
    for (const req of allowed) {
      const mine = await s.ask('max-mac', req);
      // Nobody has job 1, and nobody asked question 1.
      assert.ok(/:id/.test(req.route) ? mine.status === 404 : passes(mine, req), label('max-mac', req, mine));
      const theirs = await s.ask('oz-mac', req);
      assert.equal(theirs.text.includes(SECRET), false, label('oz-mac', req, theirs));
      if (req.url.includes('OPEN')) assert.equal(theirs.status, 404, label('oz-mac', req, theirs));
    }
    assert.ok(allowed.length >= 10);
    assert.equal((await s.ask('max-mac', { method: 'POST', url: '/mcp', body: {} })).status, 401);
    assert.equal((await s.ask('max-mac', { url: '/api/events' })).status, 403);
  } finally {
    await s.close();
  }
});

test('every route does what the table says for an agent, in a hands-off project and in one that is not', async () => {
  const shared = await board();
  try {
    const watch = await watcher(shared, ['max-bot', 'max-peer']);
    const open = [];
    await each(routes(), async ([route, rule]) => {
      const req = make(route, 'max-bot', ours('OPEN'));
      if (rule.agent !== 'no') open.push(route);
      if (rule.agent === 'no') {
        // Whatever else it sends: a person's role and key count for nothing next to a token.
        const res = await request(shared.base, { ...who['max-bot'].headers, 'x-role': 'director', 'x-director-key': 'x', 'x-agent': 'ann' }, req);
        assert.equal(res.status, route === PERSONAL_ONLY ? 409 : 403, label('max-bot', req, res));
      } else if (rule.agent === 'hands-off') {
        const elsewhere = make(route, 'max-bot', ours('SHUT'));
        // These two are about OPEN's loop, which SHUT doesn't have.
        const res = await shared.ask(elsewhere.agent ?? 'max-bot', elsewhere);
        assert.equal(res.status, 403, label('max-bot', elsewhere, res));
        assert.match(res.body.error, /SHUT isn't one/);
      }
    });
    // Someone else's task: "own" is only for whoever holds it.
    await each(Object.entries(ROUTES).filter(([, rule]) => rule.agent === 'own'), async ([route]) => {
      const req = make(route, 'max-peer', ours('OPEN'));
      const res = await shared.ask('max-peer', req);
      assert.ok([403, 409].includes(res.status), label('max-peer', req, res));
      assert.match(res.body.error, /max-bot|isn't claimed by max-peer/, label('max-peer', req, res));
    });
    watch('a refused request changed the board');
    await each(open, async (route) => {
      const req = make(route, 'max-bot', ours('OPEN'));
      const own = req.method === 'GET' ? shared : await board();
      const res = await own.ask(req.agent ?? 'max-bot', req);
      if (own !== shared) await own.close();
      assert.ok(passes(res, req), label(req.agent ?? 'max-bot', req, res));
    });
  } finally {
    await shared.close();
  }
});

test('to another team, ours does not exist: the same answer as for something that never did, on every route', async () => {
  const shared = await board();
  try {
    const watch = await watcher(shared, ['oz', 'oz-bot']);
    // What they asked for is in the answer, so take that out before comparing.
    const same = ({ status, body }) => `${status} ${String(body?.error).replace(/\b(OPEN|SHUT|DONE|SIGN|NOPE)\b/g, 'KEY').replace(/\d+/g, '#')}`;
    let compared = 0;
    await each(routes().flatMap(([route, rule]) => [['oz', rule.person], ['oz-bot', rule.agent]].map(([me, may]) => ({ route, me, may }))), async ({ route, me, may }) => {
      // Asking about themselves is not about us, and joining us is what an invite is for.
      if (!naming(route) || (route.startsWith('GET /api/teams/') && !route.includes(':'))) return;
      const req = make(route, me, ours('OPEN'));
      const res = await shared.ask(me, req);
      if (may === 'no') return assert.equal(res.status, 403, label(me, req, res));
      const never = make(route, me, missing());
      assert.equal(res.status, 404, label(me, req, res));
      assert.equal(same(res), same(await shared.ask(me, never)), label(me, never, res));
      assert.equal(res.text.includes(SECRET), false, label(me, req, res));
      compared++;
    });
    assert.ok(compared > 120, `compared ${compared}`);
    watch('a request from another team changed the board');
  } finally {
    await shared.close();
  }
});

test("lists, search, activity and links hold nothing of another team's", async () => {
  const s = await board();
  try {
    await s.ask('ann', { method: 'PATCH', url: '/api/projects/SHUT', body: { required_fields: ['estimate'] } });
    const lists = [
      '/api/projects',
      '/api/tasks',
      '/api/tasks?limit=1000&missing_fields=true',
      `/api/tasks?q=${SECRET}`,
      `/api/tasks?label=${SECRET}`,
      '/api/tasks?assignee=max-bot',
      '/api/activity?limit=500',
      `/api/activity?task=${ids.OPEN.held}`,
      '/api/activity?actor=max-bot',
      '/api/auth',
      '/api/teams',
      '/api/board',
    ];
    for (const url of lists) {
      for (const me of ['oz', 'oz-bot']) {
        const res = await s.ask(me, { url });
        if (me === 'oz-bot' && ['/api/teams', '/api/board'].includes(url)) continue;
        assert.equal(res.status, 200, label(me, { method: 'GET', url }, res));
        assert.doesNotMatch(res.text, new RegExp(`${SECRET}|OPEN|SHUT|"max"|max-|"ann|My team`), label(me, { method: 'GET', url }, res));
      }
    }
    // The same requests do find it for someone in the team, or the above would prove nothing.
    for (const url of lists.slice(0, 9)) assert.match((await s.ask('vic', { url })).text, new RegExp(SECRET), url);
    for (const me of ['oz', 'oz-bot']) assert.deepEqual((await s.ask(me, { url: '/api/projects' })).body.map((p) => p.key), ['THEIRS']);

    // By number, by name, as a filter, and as something to link to.
    const task = (await s.ask('oz', { method: 'POST', url: '/api/tasks', body: { project: 'THEIRS', title: 'T' } })).body.key;
    const post = (url, body, method = 'POST') => ({ method, url, body });
    const hidden = [
      { url: '/api/tasks/2' },
      { url: `/api/tasks?project=OPEN` },
      { url: '/api/activity?project=OPEN' },
      { url: '/api/events?project=OPEN' },
      { url: `/api/tasks?epic=${ids.OPEN.epic}` },
      { url: `/api/tasks?parent=${ids.OPEN.held}` },
      { url: `/api/tasks?milestone=${ids.OPEN.milestone}` },
      { url: `/api/tasks?milestone=${SECRET}%20OPEN%20milestone` },
      { url: `/api/tasks?sprint=${SECRET}%20OPEN%20sprint` },
      { url: `/api/milestones/${SECRET}%20OPEN%20milestone` },
      { url: `/api/sprints/${SECRET}%20OPEN%20sprint` },
      post(`/api/tasks/${task}`, { depends_on: [ids.OPEN.held] }, 'PATCH'),
      post(`/api/tasks/${task}`, { parent: ids.OPEN.held }, 'PATCH'),
      post(`/api/tasks/${task}`, { epic: ids.OPEN.epic }, 'PATCH'),
      post(`/api/tasks/${task}`, { caused_by: ids.OPEN.held }, 'PATCH'),
      post('/api/tasks', { title: 'T', parent: ids.OPEN.held }),
      post('/api/tasks', { project: 'THEIRS', title: 'T', depends_on: [ids.OPEN.held] }),
      post('/api/projects/THEIRS/milestones', { name: 'M', tasks: [ids.OPEN.held] }),
      post('/api/projects/THEIRS/sprints', { tasks: [ids.OPEN.held] }),
      post('/api/projects/THEIRS/epics', { title: 'E', tasks: [ids.OPEN.held] }),
      post('/api/projects/THEIRS/decisions', { title: 'T', decision: 'D', source_task: ids.OPEN.held }),
      post('/api/projects/THEIRS/findings', { title: 'T', claim: 'C', task: ids.OPEN.held, quote: 'Q' }),
      post('/api/projects/THEIRS', { user_projects: ['OPEN'] }, 'PATCH'),
      post('/api/projects/THEIRS/findings', { title: 'T', claim: 'C', command: 'x', quote: 'Q', same_as: ids.OPEN.held }),
    ];
    for (const req of hidden) {
      const res = await s.ask('oz', req);
      assert.equal(res.status, 404, label('oz', { method: 'GET', ...req }, res));
    }
    assert.equal((await s.ask('oz-bot', post('/api/projects/THEIRS/usage', { task: ids.OPEN.held }))).status, 404);
  } finally {
    await s.close();
  }
});

test('without a credential only the doors answer', async () => {
  const s = await board();
  try {
    const watch = await watcher(s, []);
    for (const [route, rule] of Object.entries(ROUTES)) {
      const req = route === 'POST /mcp' ? { method: 'POST', url: '/mcp', body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } } : make(route, 'nobody', ours('OPEN'));
      if (rule.person === 'anyone' && req.method !== 'GET') continue;
      const res = await s.ask('nobody', req);
      assert.equal(res.status, rule.person === 'anyone' ? 200 : 401, label('nobody', req, res));
      assert.equal(res.text.includes(SECRET), false);
    }
    watch('a request without a credential changed the board');
    const doors = Object.entries(ROUTES).filter(([, rule]) => rule.person === 'anyone').map(([route]) => route);
    assert.deepEqual(doors, ['GET /api/health', 'GET /api/guide', 'GET /api/openapi.json', 'GET /api/auth', 'POST /api/session', 'POST /api/links/look', 'POST /api/links/accept']);
  } finally {
    await s.close();
  }
});

// ------------------------------------------------------------------ MCP tools

const CALLS = {
  create_project: () => ({ key: 'NEW' }),
  import_tasks: () => ({ tasks: [{ external_id: 'X-1', title: 'T' }] }),
  get_task: ({ c }) => ({ task: c.held }),
  create_task: () => ({ title: 'T' }),
  create_tasks: ({ c }) => ({ tasks: [{ project: c.key, title: 'T' }] }),
  update_task: ({ c }) => ({ task: c.held, title: 'New title' }),
  move_task: ({ c }) => ({ task: c.held, status: 'todo' }),
  claim_task: ({ c }) => ({ task: c.free }),
  release_task: ({ c }) => ({ task: c.held }),
  heartbeat: ({ c }) => ({ task: c.held }),
  recheck_context: ({ c }) => ({ task: c.held, note: 'still right' }),
  check_criteria: ({ c }) => ({ task: c.held, items: [0], evidence: 'saw it' }),
  submit_for_review: ({ c }) => ({ task: c.plain, summary: 'Done', commit: ids.commit, branch: 'work' }),
  ask_director: ({ c }) => ({ task: c.held, question: 'Which?' }),
  get_decision: () => ({ id: 'D-001' }),
  review_task: ({ c }) => ({ task: c.review, verdict: 'accept', feedback: 'Read it' }),
  claim_review: ({ c }) => ({ project: undefined, task: c.review }),
  check_prerequisites: ({ c }) => ({ task: c.gated, items: [0] }),
  answer_question: ({ c }) => ({ question_id: c.question, answer: 'That' }),
  create_decision: () => ({ title: 'T', decision: 'D' }),
  loop_swap_agent: () => ({ from: 'max-peer', to: 'other' }),
  loop_next_turn: () => ({ wait_seconds: 0 }),
  loop_complete: ({ c }) => ({ project: c.missing ? c.key : 'DONE', mode: 'propose', summary: 'All done' }),
  update_brief: () => ({ parts: { signals: 'Fewer bugs' } }),
  add_finding: () => ({ title: 'T', claim: 'C', command: 'x', quote: 'Q' }),
  lead_answer: ({ c }) => ({ turn: c.turn, answer: {} }),
  get_attachment: ({ c }) => ({ id: c.attachment }),
  create_epic: () => ({ title: 'E' }),
  update_sprint: ({ c }) => ({ sprint: String(c.sprint), goal: 'x', project: undefined }),
  get_milestone: ({ c }) => ({ milestone: String(c.milestone), project: undefined }),
  create_milestone: () => ({ name: 'M' }),
  update_milestone: ({ c }) => ({ milestone: String(c.milestone), description: 'x', project: undefined }),
  add_comment: ({ c }) => ({ task: c.held, body: 'Hi' }),
};
const REVIEWING = ['review_task', 'claim_review'];
const LISTS = ['list_projects', 'list_tasks', 'list_activity']; // These can go without a project.

async function use(s, me, name, args) {
  const { body } = await s.ask(me, { method: 'POST', url: '/mcp', body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } });
  return { failed: body.result.isError === true, text: body.result.content.map((c) => c.text ?? '').join('\n') };
}
const args = (name, c) => ({ project: c.key, ...CALLS[name]?.({ c }) });

test('every MCP tool does what the table says, and another team’s work is not found', async () => {
  const shared = await board();
  try {
    const watch = await watcher(shared, ['max-bot', 'max-peer', 'oz-bot']);
    const same = (text) => text.replace(/\b(OPEN|DONE|NOPE)\b/g, 'KEY').replace(/\d+/g, '#');
    await each(Object.entries(TOOLS), async ([name, rule]) => {
      const theirs = await use(shared, 'oz-bot', name, args(name, ours('OPEN')));
      if (name === 'list_projects') assert.equal(theirs.text.includes(SECRET), false);
      else assert.ok(theirs.failed, `oz-bot ${name}: ${theirs.text.slice(0, 200)}`);
      if (rule.agent === 'no') {
        const res = await use(shared, 'max-bot', name, args(name, ours('OPEN')));
        assert.match(res.text, /^Error \(403\): Only people can do that on a team board/, name);
        return;
      }
      if (theirs.failed) {
        assert.match(theirs.text, /^Error \(404\)/, `${name}: ${theirs.text}`);
        assert.equal(same(theirs.text), same((await use(shared, 'oz-bot', name, args(name, missing()))).text), name);
      }
      if (rule.agent === 'hands-off') {
        const res = await use(shared, REVIEWING.includes(name) ? 'max-peer' : 'max-bot', name, args(name, ours('SHUT')));
        assert.match(res.text, /^Error \(403\): .*SHUT isn't one/, name);
      }
      if (rule.agent === 'own') assert.match((await use(shared, 'max-peer', name, args(name, ours('OPEN')))).text, /^Error \(40[39]\): .*max-bot/, name);
    });
    for (const name of LISTS) {
      const res = await use(shared, 'oz-bot', name, {});
      assert.equal(res.failed || res.text.includes(SECRET), false, name);
      assert.match((await use(shared, 'max-bot', name, {})).text, new RegExp(SECRET), name);
    }
    watch('a refused call changed the board');
    await each(Object.entries(TOOLS).filter(([, rule]) => rule.agent !== 'no'), async ([name]) => {
      const own = /^(get|list|export)_|_status$/.test(name) ? shared : await board();
      const res = await use(own, REVIEWING.includes(name) ? 'max-peer' : 'max-bot', name, args(name, ours('OPEN')));
      if (own !== shared) await own.close();
      assert.equal(res.failed, false, `${name}: ${res.text.slice(0, 300)}`);
    });
    // One request can hold several calls, and each has its own rule.
    const step = (id, name, a) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: a } });
    const { body } = await shared.ask('max-bot', { method: 'POST', url: '/mcp', body: [step(1, 'create_decision', args('create_decision', ours('SHUT'))), step(2, 'get_task', { task: ids.SHUT.held }), step(3, 'create_decision', args('create_decision', ours('SHUT')))] });
    assert.deepEqual(body.map((m) => m.result.isError === true), [true, false, true]);
    const listed = await shared.ask('max-bot', { method: 'POST', url: '/mcp', body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
    assert.deepEqual(listed.body.result.tools.map((t) => t.name).sort(), Object.keys(TOOLS).filter((n) => TOOLS[n].agent !== 'no').sort(), 'a tool nobody may use is not offered');
  } finally {
    await shared.close();
  }
});

// ------------------------------------------------- what depends on what is sent

test('what was the Director’s alone is never an agent’s, whatever it sends', async () => {
  const s = await board();
  try {
    const { held, free, review, plain } = ids.SHUT;
    await s.ask('ann', { method: 'PATCH', url: '/api/projects/SHUT', body: { protected_paths: [{ glob: 'golden/**', unlock_label: 'golden' }] } });
    const watch = await watcher(s, ['max-bot', 'max-peer']);
    const spoof = { 'x-role': 'director', 'x-director-key': 'x', 'x-agent': 'ann', 'x-api-key': 'x', cookie: who.ann.headers.cookie };
    const tries = [
      ['max-bot', 'POST', `/api/tasks/${held}/criteria`, { items: [1], evidence: 'x' }],
      ['max-bot', 'PATCH', `/api/tasks/${held}`, { needs_review: true }],
      ['max-bot', 'PATCH', `/api/tasks/${held}`, { labels: ['golden'] }],
      ['max-bot', 'POST', '/api/tasks', { project: 'SHUT', title: 'T', needs_review: true }],
      ['max-peer', 'POST', `/api/tasks/${held}/claim`, { force: true }],
      ['max-peer', 'POST', `/api/tasks/${held}/release`, { force: true }],
      ['max-peer', 'POST', `/api/tasks/${ids.OPEN.held}/release`, { force: true }],
      ['max-peer', 'POST', `/api/tasks/${review}/review`, { verdict: 'accept' }],
      ['max-bot', 'DELETE', `/api/tasks/${review}`, {}],
      ['max-bot', 'POST', '/api/projects/SHUT/loop/start', { goal: 'x', enable_hands_off: true }],
      ['max-bot', 'GET', '/api/projects/OPEN/repo?path=/etc', undefined],
    ];
    for (const [me, method, url, body] of tries) {
      const res = await request(s.base, { ...spoof, ...who[me].headers }, { method, url, body });
      assert.equal(res.status, 403, label(me, { method, url }, res));
    }
    watch('a refused request changed the board');
    // To an agent the way out it had before isn't one here.
    const taken = await s.ask('max-peer', { method: 'POST', url: `/api/tasks/${plain}/release`, body: {} });
    assert.match(taken.body.error, /or a person in the team/);
    // Members do have those powers.
    for (const [method, url, body] of [
      ['POST', `/api/tasks/${held}/criteria`, { items: [1], evidence: 'x' }],
      ['POST', `/api/tasks/${held}/release`, { force: true }],
      ['POST', `/api/tasks/${review}/review`, { verdict: 'accept' }],
      ['PATCH', `/api/tasks/${free}`, { needs_review: true, labels: ['golden'] }],
      ['DELETE', `/api/tasks/${review}`, {}],
    ]) {
      const res = await s.ask('max', { method, url, body });
      assert.equal(res.status, 200, label('max', { method, url }, res));
    }
  } finally {
    await s.close();
  }
});

test('hands-off is a project setting: a member’s start of a loop can’t switch it on, an admin’s can', async () => {
  const s = await board();
  try {
    const start = (me) => s.ask(me, { method: 'POST', url: '/api/projects/SHUT/loop/start', body: { goal: 'Go' } });
    const resume = (me) => s.ask(me, { method: 'PATCH', url: '/api/projects/SHUT/loop', body: { status: 'running' } });
    for (const ask of [start, resume]) {
      const res = await ask('max');
      assert.equal(res.status, 403);
      assert.match(res.body.error, /only an admin can switch that on/);
    }
    assert.equal((await s.ask('max', { url: '/api/projects/SHUT' })).body.hands_off, false);
    assert.equal((await s.ask('max', { url: '/api/projects/SHUT/repo?path=/tmp' })).status, 403);
    assert.equal((await s.ask('ann', { url: `/api/projects/SHUT/repo?path=${repo.dir}` })).body.ok, true);
    assert.equal((await start('ann')).body.hands_off, true);
    assert.equal((await resume('max')).status, 200, 'now that it is on, a member runs loops');
  } finally {
    await s.close();
  }
});

test('only an admin turns on lead mode; a member may pause, resume and stop it', async () => {
  const s = await board();
  try {
    const loop = (me, method, body) => s.ask(me, { method, url: `/api/projects/OPEN/loop${method === 'POST' ? '/start' : ''}`, body });
    const lead = { mode: 'lead', participants: ['max-bot', 'max-peer'] };
    const refused = async (res) => {
      assert.equal(res.status, 403);
      assert.match(res.body.error, /Only an admin can turn on lead mode/);
    };
    for (const me of ['max', 'max-bot']) for (const method of ['POST', 'PATCH']) await refused(await loop(me, method, lead));
    // Nor in two steps, while the loop isn't running.
    await loop('max', 'PATCH', { status: 'paused' });
    await refused(await loop('max', 'PATCH', { mode: 'lead' }));

    assert.equal((await loop('ann', 'POST', lead)).body.config.mode, 'lead');
    for (const status of ['paused', 'running', 'stopped']) assert.equal((await loop('max', 'PATCH', { status })).status, 200, status);
    await refused(await loop('max', 'PATCH', { status: 'running' }));
    await refused(await loop('max', 'POST', {}));
    assert.equal((await loop('max', 'POST', { mode: 'goal', goal: 'Go' })).status, 200);

    // What it may use is an admin's to say, before it runs and while it does.
    assert.equal((await loop('ann', 'POST', { ...lead, config: { budget_minutes: 60 } })).body.config.budget_minutes, 60);
    for (const me of ['max', 'max-bot']) {
      for (const body of [{ budget_minutes: 0 }, { config: { budget_minutes: 600 } }, { budget_period: 'week' }, { status: 'paused', budget_cost_usd: 5 }]) {
        const res = await loop(me, 'PATCH', body);
        assert.equal(res.status, 403, JSON.stringify(body));
        assert.match(res.body.error, /Only an admin can change what the lead of OPEN may use/);
      }
      assert.equal((await loop(me, 'PATCH', { status: 'paused' })).body.config.budget_minutes, 60);
      assert.equal((await loop(me, 'PATCH', { status: 'running' })).status, 200);
    }
    assert.equal((await loop('ann', 'PATCH', { budget_minutes: 120 })).body.config.budget_minutes, 120);
  } finally {
    await s.close();
  }
});

test('a role counts in its own team only, for someone who is in two', async () => {
  const s = await board();
  try {
    // Max is a member of ours and now an admin of theirs. Vic is a viewer of ours and a member of theirs.
    s.app.kanban.teams.setRole(ids.theirs, who.max.id, 'admin');
    s.app.kanban.teams.setRole(ids.theirs, who.vic.id, 'member');
    const status = async (me, method, url, body) => (await s.ask(me, { method, url, body })).status;
    assert.deepEqual((await s.ask('max', { url: '/api/projects' })).body.map((p) => p.key).sort(), ['DONE', 'OPEN', 'SHUT', 'SIGN', 'THEIRS']);
    assert.equal(await status('max', 'PATCH', '/api/projects/THEIRS', { name: 'Mine' }), 200);
    assert.equal(await status('max', 'PATCH', '/api/projects/OPEN', { name: 'Mine' }), 403);
    assert.equal(await status('max', 'DELETE', '/api/projects/OPEN'), 403);
    assert.equal(await status('max', 'PATCH', '/api/teams/1', { name: 'Mine' }), 403);
    assert.equal(await status('max', 'POST', '/api/projects/SHUT/loop/start', {}), 403);
    assert.equal(await status('vic', 'POST', '/api/tasks', { project: 'THEIRS', title: 'T' }), 201);
    assert.equal(await status('vic', 'POST', '/api/tasks', { project: 'OPEN', title: 'T' }), 403);
    assert.equal(await status('vic', 'POST', `/api/tasks/${ids.OPEN.held}/comments`, { body: 'x' }), 403);
    assert.equal(await status('vic', 'GET', `/api/tasks/${ids.OPEN.held}`), 200);
    assert.equal(await status('vic', 'GET', '/api/teams/1/tokens'), 403);

    // A new project goes to the one team you're an admin of. With several, you say which.
    const create = (me, body) => s.ask(me, { method: 'POST', url: '/api/projects', body });
    assert.equal((await create('max', { key: 'MAXES' })).status, 201);
    assert.equal(await status('ann', 'GET', '/api/projects/MAXES'), 404);
    assert.equal((await create('max', { key: 'OURS', team: 1 })).status, 403);
    assert.equal((await create('ann', { key: 'OURS', team: ids.theirs })).status, 404);
    s.app.kanban.teams.setRole(ids.theirs, who.ann.id, 'admin');
    const which = await create('ann', { key: 'OURS' });
    assert.equal(which.status, 400);
    assert.match(which.body.error, /1 is My team, \d+ is Theirs/);
    assert.equal((await create('ann', { key: 'OURS', team: 1 })).status, 201);
    assert.equal(await status('oz', 'GET', '/api/projects/OURS'), 404);

    // Someone in both still can't tie them together: the others would see it in their own task.
    const link = await s.ask('ann', { method: 'POST', url: '/api/tasks', body: { project: 'THEIRS', title: 'T', depends_on: [ids.OPEN.held] } });
    assert.equal(link.status, 400);
    assert.match(link.body.error, /belongs to another team/);
    const own = (await s.ask('ann', { method: 'POST', url: '/api/tasks', body: { project: 'THEIRS', title: 'T' } })).body.key;
    assert.equal(await status('ann', 'PATCH', `/api/tasks/${own}`, { parent: ids.OPEN.held }), 400);
    assert.equal(await status('ann', 'POST', '/api/tasks', { project: 'THEIRS', title: 'T', parent: ids.OPEN.held }), 400);
    assert.equal(await status('ann', 'PATCH', `/api/tasks/${ids.SHUT.free}`, { depends_on: [ids.OPEN.held] }), 200, 'two projects of one team can');
  } finally {
    await s.close();
  }
});

test('live updates say only what happens in your own teams, from the moment you are in one until you are not', async () => {
  const s = await board();
  const open = [];
  try {
    const listen = async (me, query = '') => {
      const res = await new Promise((resolve) => open.push(http.get(`${s.base}/api/events${query}`, { headers: who[me].headers }, resolve)));
      const got = [];
      res.on('data', (d) => got.push(...[...String(d).matchAll(/^data: (.*)$/gm)].map((m) => JSON.parse(m[1]))));
      return { status: res.statusCode, got };
    };
    const [vic, oz, agent, bot] = [await listen('vic'), await listen('oz'), await listen('oz-bot'), await listen('max-bot', '?project=OPEN')];
    const post = (me, project) => s.ask(me, { method: 'POST', url: '/api/tasks', body: { project, title: 'T' } });
    await post('ann', 'OPEN');
    await post('ann', 'SHUT');
    await post('oz', 'THEIRS');
    await s.ask('ann', { method: 'DELETE', url: '/api/projects/DONE' });
    s.app.kanban.teams.setRole(ids.theirs, who.vic.id, 'viewer');
    await post('oz', 'THEIRS');
    s.app.kanban.teams.removeMember(ids.theirs, who.vic.id);
    await post('oz', 'THEIRS');
    await new Promise((r) => setTimeout(r, 50));
    const heard = ({ got }) => got.map((e) => `${e.type} ${e.project}`);
    assert.deepEqual(heard(vic), ['task.created OPEN', 'task.created SHUT', 'project.deleted DONE', 'task.created THEIRS']);
    // The first is oz-bot's token being used for the first time (by the stream after this one): news for its own team only.
    assert.deepEqual(heard(oz), ['team.changed null', ...Array(3).fill('task.created THEIRS')]);
    assert.deepEqual(heard(agent), Array(3).fill('task.created THEIRS'));
    assert.deepEqual(heard(bot), ['task.created OPEN']);
    assert.ok(oz.got.every((e) => !('team' in e)), 'which team it was is not said');
    assert.equal((await s.ask('oz', { url: '/api/events?project=OPEN' })).status, 404);
  } finally {
    for (const req of open) req.destroy();
    await s.close();
  }
});

test('a browser that kept an attachment asks again once someone else is signed in', async () => {
  const s = await board();
  try {
    const { status, vary } = await s.ask('vic', { url: `/api/attachments/${ids.OPEN.attachment}` });
    assert.equal(status, 200);
    assert.match(vary, /Cookie/);
  } finally {
    await s.close();
  }
});

test('leaving a team hands back what your agents hold there', async () => {
  const s = await board();
  try {
    assert.equal((await s.ask('max', { method: 'DELETE', url: `/api/teams/1/members/${who.max.id}` })).status, 200);
    assert.equal((await s.ask('ann', { url: `/api/tasks/${ids.OPEN.held}` })).body.assignee, null);
    // It also signed them out. The account is still theirs.
    const back = await s.ask('nobody', { method: 'POST', url: '/api/session', body: { username: 'max', password: PASSWORD } });
    const headers = { cookie: back.set.split(';')[0] };
    const res = await request(s.base, headers, { url: '/api/projects' });
    assert.equal(res.status, 403);
    assert.match(res.body.error, /not in a team/);
    assert.deepEqual((await request(s.base, headers, { url: '/api/teams' })).body, []);
  } finally {
    await s.close();
  }
});

// ------------------------------------------------------------------ the table

test('the table in the code is the one in the design', () => {
  const doc = fs.readFileSync(path.join(REPO, 'docs', 'design', 'teams.md'), 'utf8');
  const [routeRows, toolRows] = doc.split('### HTTP')[1].split('### MCP tools');
  const rows = (text) => text.split('\n').filter((l) => /^\| `/.test(l)).map((l) => l.split('|').slice(1, -1).map((c) => c.trim().replaceAll('`', '')));
  const planned = rows(routeRows.split('**New in this version.**')[1]).map(([route]) => route);
  const written = Object.fromEntries(rows(routeRows).filter(([route]) => !planned.includes(route)).map(([route, person, agent, runner]) => [route, { person, agent, runner }]));
  assert.deepEqual(written, ROUTES);
  assert.deepEqual(Object.fromEntries(rows(toolRows.split('\n## ')[0]).map(([name, agent]) => [name, agent])), Object.fromEntries(Object.entries(TOOLS).map(([name, { agent }]) => [name, agent])));
});

test('a route or tool without a role stops the server from starting', () => {
  const names = Object.keys(ROUTES);
  assert.doesNotThrow(() => assertComplete('route', ROUTES, names));
  assert.throws(() => assertComplete('route', ROUTES, [...names, 'GET /api/new']), /who may use the route GET \/api\/new/);
  assert.throws(() => assertComplete('route', ROUTES, names.slice(1)), /which don't exist/);
});

test('a personal board looks at none of this', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  // The table keeps agents out of making projects, and takes nobody's word for being the Director.
  assert.equal((await s.call('POST', '/api/projects', { key: 'APP', team: 99 })).status, 201);
  await s.call('POST', '/api/projects/APP/milestones', { name: 'M' });
  assert.equal((await s.director('DELETE', '/api/milestones/M')).status, 200);
  assert.equal((await s.rpc('create_project', { key: 'TWO' })).key, 'TWO');
  assert.equal((await s.mcp('tools/list')).tools.length, Object.keys(TOOLS).length);
  await s.call('POST', '/api/tasks', { project: 'APP', title: 'T', status: 'todo' });
  await s.call('POST', '/api/tasks/APP-1/claim', {}, 'one');
  assert.equal((await s.call('POST', '/api/tasks/APP-1/release', { force: true }, 'two')).status, 200);
});

// Sees whether anything was saved: this counter only moves when another connection commits. The first request with a
// credential notes that it was used, so those come first.
async function watcher(s, names) {
  for (const name of names) await s.ask(name, { url: '/api/meta' });
  const db = new DatabaseSync(s.dbPath);
  const version = () => db.prepare('PRAGMA data_version').get().data_version;
  const start = version();
  return (message) => {
    const end = version();
    db.close();
    assert.equal(end, start, message);
  };
}
