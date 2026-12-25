// Signing in, inviting, resetting and removing people, over HTTP as the page does it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { listBackups, restoreBackup } from '../src/backups.js';
import { PASSWORD_COST, hashPassword, passwordMatches } from '../src/accounts.js';
import { cheapPasswords, startServer } from './helpers.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PASSWORD = 'correct horse battery';
// What a password costs on a real board. Only the test about how they are stored needs it.
const REAL = { ...PASSWORD_COST };
cheapPasswords();

const server = async (t, opts) => {
  const s = await startServer(opts);
  t.after(() => s.close());
  return s;
};

// A browser: it keeps the cookie it is given.
function browser(s, headers = {}) {
  const jar = new Map();
  const call = async (method, route, body, extra = {}) => {
    const res = await fetch(s.base + route, {
      method,
      headers: { 'content-type': 'application/json', ...(jar.size && { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') }), ...headers, ...extra },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = res.headers.get('set-cookie');
    if (set) {
      const [pair] = set.split(';');
      const [name, value] = pair.split('=');
      if (value) jar.set(name, value);
      else jar.delete(name);
    }
    return { status: res.status, body: await res.json().catch(() => null), cookie: set };
  };
  return { call, jar };
}

// A team board with Ann as its admin.
async function teamBoard(t, opts) {
  const s = await server(t, opts);
  await s.director('POST', '/api/projects', { key: 'APP' });
  const ann = browser(s);
  const made = await ann.call('POST', '/api/team-mode', { username: 'ann', password: PASSWORD, display_name: 'Ann A.' }, { 'x-role': 'director' });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  return { s, ann, id: made.body.user.id };
}
async function join(s, admin, username, role = 'member') {
  const { secret } = (await admin.call('POST', '/api/teams/1/invites', { role })).body;
  const who = browser(s);
  const made = await who.call('POST', '/api/links/accept', { secret, username, password: PASSWORD });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  return { ...who, id: made.body.user.id, secret };
}
// Live updates as the page holds them open. ended resolves when the server hangs up.
function stream(s, who) {
  return new Promise((resolve, reject) => {
    const req = http.get(`${s.base}/api/events`, { headers: { cookie: [...who.jar].map(([k, v]) => `${k}=${v}`).join('; ') } }, (res) => {
      res.resume();
      resolve({ status: res.statusCode, ended: new Promise((r) => res.on('close', r)) });
    });
    req.on('error', reject);
  });
}
const soon = (promise) => Promise.race([promise.then(() => true), new Promise((r) => setTimeout(() => r(false), 2000).unref())]);

test('the first person to turn on team mode becomes the admin, and from then on everything needs a sign-in', async (t) => {
  const s = await server(t);
  await s.director('POST', '/api/projects', { key: 'APP' });
  await s.director('POST', '/api/projects/APP/loop/start', { goal: 'g', participants: ['a', 'b'] });
  await s.director('PATCH', '/api/projects/APP', { hands_off: true });
  await s.director('POST', '/api/projects/APP/loop/start', { goal: 'g', participants: ['a', 'b'] });
  assert.equal((await s.call('GET', '/api/auth')).body.mode, 'personal');
  const before = await stream(s, browser(s));
  assert.equal((await s.call('POST', '/api/team-mode', { username: 'eve', password: PASSWORD })).status, 403, 'an agent can’t');

  const ann = browser(s);
  const made = await ann.call('POST', '/api/team-mode', { username: 'ann', password: PASSWORD }, { 'x-role': 'director' });
  assert.equal(made.status, 201);
  assert.deepEqual(made.body.user.teams, [{ id: 1, name: 'My team', role: 'admin' }]);
  assert.ok(await soon(before.ended), 'updates opened without a sign-in end');

  assert.equal((await ann.call('GET', '/api/projects')).body[0].key, 'APP');
  const loop = (await ann.call('GET', '/api/projects/APP/loop')).body;
  assert.equal(loop.status, 'paused');
  assert.match(loop.stop_reason, /Team mode/);
  // Nothing that used to say who you are says anything now.
  for (const headers of [{ 'x-role': 'director' }, { 'x-agent': 'ann' }, { authorization: 'Bearer x' }, { cookie: `${[...ann.jar.keys()][0]}=made-up` }]) {
    assert.equal((await browser(s, headers).call('GET', '/api/projects')).status, 401);
  }
  assert.match((await browser(s, { 'x-api-key': 'old' }).call('GET', '/api/tasks')).body.error, /team board now.*token/);
  assert.equal((await stream(s, browser(s))).status, 401);
  assert.equal((await browser(s).call('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 401);
  assert.equal((await browser(s).call('GET', '/api/health')).status, 200);
  assert.equal((await ann.call('POST', '/api/team-mode', { username: 'eve', password: PASSWORD }, { 'x-role': 'director' })).status, 409);
});

test('what a person does is recorded under their username, whatever name they send', async (t) => {
  const { s, ann, id } = await teamBoard(t);
  const task = (await ann.call('POST', '/api/tasks', { project: 'APP', title: 'x', agent: 'claude', actor: 'eve' }, { 'x-agent': 'mallory' })).body;
  assert.equal(task.created_by, 'ann');
  // Every route that takes a name, claims included.
  assert.equal((await ann.call('POST', `/api/tasks/${task.key}/claim`, { agent: 'mallory', force: true })).body.assignee, 'ann');
  assert.equal((await ann.call('POST', `/api/tasks/${task.key}/release`, { agent: 'mallory' })).status, 200);
  assert.equal((await ann.call('POST', '/api/projects/APP/claim-next', { agent: 'mallory' })).body.task?.assignee ?? 'ann', 'ann');
  assert.deepEqual(s.app.kanban.db.prepare("SELECT DISTINCT actor FROM activity WHERE id > 1").all().map((r) => r.actor), ['ann']);
  const row = s.app.kanban.db.prepare('SELECT actor, user_id FROM activity ORDER BY id DESC LIMIT 1').get();
  assert.deepEqual({ ...row }, { actor: 'ann', user_id: id });
});

test('an invite works once, can be cancelled, and expires', async (t) => {
  const { s, ann } = await teamBoard(t);
  const bob = await join(s, ann, 'bob');
  assert.deepEqual((await bob.call('GET', '/api/auth')).body.user.teams, [{ id: 1, name: 'My team', role: 'member' }]);
  const again = await browser(s).call('POST', '/api/links/accept', { secret: bob.secret, username: 'carl', password: PASSWORD });
  assert.deepEqual([again.status, /already been used/.test(again.body.error)], [410, true]);

  const cancelled = (await ann.call('POST', '/api/teams/1/invites', { role: 'viewer' })).body;
  assert.deepEqual((await browser(s).call('POST', '/api/links/look', { secret: cancelled.secret })).body, { kind: 'invite', expires_at: cancelled.expires_at, team: 'My team', role: 'viewer' });
  assert.equal((await ann.call('GET', '/api/teams/1/invites')).body.length, 1);
  assert.equal((await ann.call('DELETE', `/api/teams/1/invites/${cancelled.id}`)).status, 200);
  assert.match((await browser(s).call('POST', '/api/links/look', { secret: cancelled.secret })).body.error, /was cancelled/);

  const old = (await ann.call('POST', '/api/teams/1/invites', {})).body;
  assert.ok(Date.parse(old.expires_at) - Date.now() <= 7 * 86_400_000);
  s.app.kanban.db.prepare("UPDATE one_time_links SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(old.id);
  assert.match((await browser(s).call('POST', '/api/links/accept', { secret: old.secret, username: 'carl', password: PASSWORD })).body.error, /has expired/);
  assert.equal((await browser(s).call('POST', '/api/links/look', { secret: 'nonsense' })).status, 404);

  // Two people open the same link at the same moment.
  const { secret } = (await ann.call('POST', '/api/teams/1/invites', {})).body;
  const both = await Promise.all(['dan', 'eva'].map((username) => browser(s).call('POST', '/api/links/accept', { secret, username, password: PASSWORD })));
  assert.deepEqual(both.map((r) => r.status).sort(), [201, 410]);
  // A name that's taken doesn't use the link up.
  const retry = (await ann.call('POST', '/api/teams/1/invites', {})).body.secret;
  assert.equal((await browser(s).call('POST', '/api/links/accept', { secret: retry, username: 'ANN', password: PASSWORD })).status, 409);
  assert.equal((await browser(s).call('POST', '/api/links/accept', { secret: retry, username: 'fay', password: PASSWORD })).status, 201);
});

test('passwords and secrets are stored only as hashes, each password with its own salt', async (t) => {
  Object.assign(PASSWORD_COST, REAL);
  t.after(cheapPasswords);
  const { s, ann } = await teamBoard(t);
  const bob = await join(s, ann, 'bob');
  const { db } = s.app.kanban;
  const hashes = db.prepare('SELECT password_hash FROM users').all().map((r) => r.password_hash);
  for (const hash of hashes) assert.match(hash, /^scrypt\$32768\$8\$3\$[\w-]{22}\$[\w-]{43}$/);
  assert.notEqual(hashes[0], hashes[1]);
  const everything = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(({ name }) => JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all())).join('\n');
  for (const secret of [PASSWORD, bob.secret, ...ann.jar.values(), ...bob.jar.values()]) assert.ok(!everything.includes(secret));

  // Costs that change later don't lock anyone out, and the same letters typed another way are the same password.
  const cheap = await hashPassword('Zoë’s password', { N: 1024, r: 8, p: 1 });
  assert.ok(await passwordMatches('Zoe\u0308’s password', cheap));
  assert.ok(!(await passwordMatches('Zoe’s password', cheap)));
});

test('the cookie is HttpOnly and SameSite, Secure over HTTPS, and named after the board', async (t) => {
  const { s } = await teamBoard(t);
  const plain = await browser(s).call('POST', '/api/session', { username: 'ANN', password: PASSWORD });
  assert.equal(plain.status, 201);
  const [session, known] = plain.cookie.split(', ');
  assert.match(session, /^kanban_session_[0-9a-f]{16}=[\w-]{43}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=7776000$/);
  assert.match(known, /^kanban_browser_[0-9a-f]{16}=\d+\.[\w-]{16}\.[\w-]{43}; Path=\/api\/session; HttpOnly; SameSite=Strict; Max-Age=31536000$/);
  const https = await browser(s, { 'x-forwarded-proto': 'https' }).call('POST', '/api/session', { username: 'ann', password: PASSWORD });
  assert.ok(https.cookie.split(', ').every((c) => c.endsWith('; Secure')), https.cookie);
  // Another site's page can't use it, whatever the browser sends.
  assert.equal((await browser(s, { origin: 'https://evil.example' }).call('POST', '/api/session', { username: 'ann', password: PASSWORD })).status, 403);
});

test('a wrong password and an unknown name get the same answer', async (t) => {
  const { s } = await teamBoard(t);
  const answers = [];
  for (const body of [{ username: 'ann', password: 'wrong password' }, { username: 'nobody', password: PASSWORD }, {}]) answers.push(await browser(s).call('POST', '/api/session', body));
  for (const a of answers) assert.deepEqual([a.status, a.body.error, a.cookie], [401, 'Wrong username or password', null]);
});

test('weak passwords are refused with what to do instead', async (t) => {
  const { s, ann } = await teamBoard(t);
  const { secret } = (await ann.call('POST', '/api/teams/1/invites', {})).body;
  const attempt = (username, password) => browser(s).call('POST', '/api/links/accept', { secret, username, password });
  assert.match((await attempt('bob', 'short')).body.error, /at least 10/);
  assert.match((await attempt('bob', undefined)).body.error, /required/);
  assert.match((await attempt('bobbobbobbob', 'BobBobBobBob')).body.error, /can't be the username/);
  assert.match((await attempt('bob', 'x'.repeat(201))).body.error, /at most 200/);
});

test('signing out, being removed and changing a password end sessions at once, live updates included', async (t) => {
  const { s, ann } = await teamBoard(t);
  const bob = await join(s, ann, 'bob');
  const phone = browser(s);
  await phone.call('POST', '/api/session', { username: 'bob', password: PASSWORD });

  // Changing the password ends the others, not this one.
  const onPhone = await stream(s, phone);
  assert.equal((await bob.call('PATCH', '/api/me', { password: 'a new password', current_password: 'wrong' })).status, 403);
  assert.equal((await bob.call('PATCH', '/api/me', { password: 'a new password', current_password: PASSWORD })).status, 200);
  assert.ok(await soon(onPhone.ended));
  assert.equal((await phone.call('GET', '/api/projects')).status, 401);
  assert.equal((await bob.call('GET', '/api/projects')).status, 200);

  const copy = browser(s);
  for (const [k, v] of bob.jar) copy.jar.set(k, v);
  const open = await stream(s, bob);
  assert.equal((await bob.call('DELETE', '/api/session')).status, 200);
  assert.ok(await soon(open.ended));
  assert.equal(bob.jar.size, 0, 'the browser forgets it');
  assert.equal((await copy.call('GET', '/api/projects')).status, 401, 'and so does the board');

  await bob.call('POST', '/api/session', { username: 'bob', password: 'a new password' });
  const last = await stream(s, bob);
  assert.equal((await ann.call('DELETE', `/api/teams/1/members/${bob.id}`)).status, 200);
  assert.ok(await soon(last.ended));
  assert.equal((await bob.call('GET', '/api/projects')).status, 401);
  // Signing in again gets them their account, and nothing of the board's.
  assert.equal((await bob.call('POST', '/api/session', { username: 'bob', password: 'a new password' })).status, 201);
  for (const route of ['/api/projects', '/api/projects/APP/board', '/api/tasks', '/api/tasks?q=x']) assert.equal((await bob.call('GET', route)).status, 403, route);
  assert.equal((await stream(s, bob)).status, 403);
  assert.deepEqual((await bob.call('GET', '/api/teams')).body, []);
  assert.equal((await bob.call('POST', '/api/links/accept', { secret: (await ann.call('POST', '/api/teams/1/invites', {})).body.secret })).status, 201);
  assert.equal((await bob.call('GET', '/api/projects')).status, 200, 'until someone invites them back');
});

test('a session ends after 30 days without use, and after 90 in all', async (t) => {
  const { s, ann } = await teamBoard(t);
  const { db } = s.app.kanban;
  const ago = (days) => new Date(Date.now() - days * 86_400_000).toISOString();
  db.prepare('UPDATE sessions SET last_seen_at = ?').run(ago(29));
  assert.equal((await ann.call('GET', '/api/projects')).status, 200);
  assert.ok(Date.parse(db.prepare('SELECT last_seen_at FROM sessions').get().last_seen_at) > Date.now() - 60_000, 'using it keeps it');
  db.prepare('UPDATE sessions SET last_seen_at = ?').run(ago(31));
  assert.equal((await ann.call('GET', '/api/projects')).status, 401);
  db.prepare('UPDATE sessions SET last_seen_at = ?, expires_at = ?').run(ago(0), ago(0.01));
  assert.equal((await ann.call('GET', '/api/projects')).status, 401);
});

test('an admin resets a password with a link, but not for someone who is in another team too', async (t) => {
  const { s, ann } = await teamBoard(t);
  const bob = await join(s, ann, 'bob');
  assert.equal((await bob.call('POST', `/api/teams/1/members/${bob.id}/reset`)).status, 403);
  const first = (await ann.call('POST', `/api/teams/1/members/${bob.id}/reset`)).body;
  const second = (await ann.call('POST', `/api/teams/1/members/${bob.id}/reset`)).body;
  assert.match((await browser(s).call('POST', '/api/links/look', { secret: first.secret })).body.error, /cancelled/, 'only the newest works');
  const fresh = browser(s);
  assert.equal((await fresh.call('POST', '/api/links/look', { secret: second.secret })).body.username, 'bob');
  assert.equal((await fresh.call('POST', '/api/links/accept', { secret: second.secret, password: 'bob forgets less' })).status, 201);
  assert.equal((await fresh.call('GET', '/api/projects')).status, 200);
  assert.equal((await bob.call('GET', '/api/projects')).status, 401, 'whoever had the old one is out');
  assert.equal((await browser(s).call('POST', '/api/session', { username: 'bob', password: PASSWORD })).status, 401);

  const { teams } = s.app.kanban;
  teams.setRole(teams.create({ name: 'Second' }).id, bob.id, 'member');
  const refused = await ann.call('POST', `/api/teams/1/members/${bob.id}/reset`);
  assert.deepEqual([refused.status, /another team.*reset-link bob/.test(refused.body.error)], [403, true]);
});

test('someone with an account joins a second team with it', async (t) => {
  const { s, ann } = await teamBoard(t);
  const bob = await join(s, ann, 'bob');
  const { teams } = s.app.kanban;
  const second = teams.create({ name: 'Second' });
  teams.setRole(second.id, 1, 'admin');
  const { secret } = (await ann.call('POST', `/api/teams/${second.id}/invites`, { role: 'viewer' })).body;
  const reset = (await ann.call('POST', `/api/teams/1/members/${bob.id}/reset`)).body;
  assert.equal((await bob.call('POST', '/api/links/accept', { secret })).status, 201);
  assert.equal((await browser(s).call('POST', '/api/links/look', { secret: reset.secret })).status, 410, 'the first team’s admin can’t take over an account that opens a second');
  assert.deepEqual((await bob.call('GET', '/api/teams')).body.map((x) => [x.name, x.role]), [['My team', 'member'], ['Second', 'viewer']]);
  // Opening an invite to a team you're in doesn't use it up or change your role.
  const same = (await ann.call('POST', '/api/teams/1/invites', { role: 'viewer' })).body.secret;
  assert.equal((await bob.call('POST', '/api/links/accept', { secret: same })).status, 409);
  assert.equal((await browser(s).call('POST', '/api/links/accept', { secret: same, username: 'carl', password: PASSWORD })).status, 201);
});

test('people are the admins’ to manage, and other teams look like they don’t exist', async (t) => {
  const { s, ann } = await teamBoard(t);
  const bob = await join(s, ann, 'bob');
  const vic = await join(s, ann, 'vic', 'viewer');
  assert.deepEqual((await vic.call('GET', '/api/teams/1/members')).body.map((m) => [m.username, m.role]), [['ann', 'admin'], ['bob', 'member'], ['vic', 'viewer']]);
  for (const [method, route, body] of [
    ['PATCH', '/api/teams/1', { name: 'Mine' }],
    ['PATCH', `/api/teams/1/members/${bob.id}`, { role: 'admin' }],
    ['DELETE', `/api/teams/1/members/${vic.id}`],
    ['GET', '/api/teams/1/invites'],
    ['POST', '/api/teams/1/invites', {}],
    ['GET', '/api/teams/1/log'],
  ]) {
    assert.equal((await bob.call(method, route, body)).status, 403, `${method} ${route}`);
  }
  s.app.kanban.teams.create({ name: 'Second' });
  assert.deepEqual((await ann.call('GET', '/api/teams/2/members')).body, { error: 'Team not found: 2' });
  assert.deepEqual((await ann.call('GET', '/api/teams/9/members')).body, { error: 'Team not found: 9' });

  // A viewer looks and changes nothing, but still runs their own account.
  assert.equal((await vic.call('GET', '/api/projects/APP/board')).status, 200);
  assert.match((await vic.call('POST', '/api/tasks', { project: 'APP', title: 'x' })).body.error, /Viewers/);
  assert.equal((await vic.call('PATCH', '/api/me', { display_name: 'Vic V.' })).body.display_name, 'Vic V.');

  assert.equal((await ann.call('PATCH', '/api/teams/1/members/1', { role: 'member' })).status, 409, 'the last admin stays one');
  assert.equal((await ann.call('PATCH', `/api/teams/1/members/${bob.id}`, { role: 'admin' })).body.role, 'admin');
  assert.equal((await vic.call('DELETE', `/api/teams/1/members/${vic.id}`)).status, 200, 'anyone may leave');
  const log = (await ann.call('GET', '/api/teams/1/log')).body.map((e) => [e.action, e.by]);
  assert.deepEqual(log.slice(0, 3), [['left', 'vic'], ['role_changed', 'ann'], ['joined', 'vic']]);
  assert.deepEqual(log.at(-1), ['team_mode_on', 'ann']);
});

test('the operator’s commands: a setup link that works from another machine, a second team, a reset for anyone', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-accounts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'kanban.db');
  const backups = path.join(dir, 'backups');
  const s = await server(t, { dbPath, backups: { dir: backups, everyHours: 0, keep: 7 } });
  const admin = (...args) => {
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/admin.js', ...args], { cwd: REPO, encoding: 'utf8', env: { ...process.env, DB_PATH: dbPath, BACKUP_DIR: backups, PORT: '8080' } });
    return { status: r.status, out: r.stdout + r.stderr, secret: /#\/join\/([\w-]{43})/.exec(r.stdout)?.[1] };
  };
  assert.match(admin('add-team', 'Early').out, /personal board/);
  const setup = admin('team-mode');
  assert.equal(setup.status, 0, setup.out);

  // From another machine, a board with no key answers nothing but the link. fetch can't set Host, so by hand.
  const from = (method, route, body) =>
    new Promise((resolve) => {
      const req = http.request(s.base + route, { method, headers: { host: 'board.lan:8080', 'content-type': 'application/json' } }, (res) => {
        let data = '';
        res.on('data', (d) => (data += d)).on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
      });
      req.end(body && JSON.stringify(body));
    });
  assert.equal((await from('GET', '/api/projects')).status, 403);
  assert.equal((await from('POST', '/api/links/look', { secret: setup.secret })).body.kind, 'setup');
  assert.equal((await from('POST', '/api/links/accept', { secret: setup.secret, username: 'ann', password: PASSWORD })).status, 201);
  assert.equal((await from('POST', '/api/links/accept', { secret: setup.secret, username: 'eve', password: PASSWORD })).status, 410);
  assert.equal((await from('GET', '/api/projects')).status, 401);
  assert.match(admin('team-mode').out, /already on/);
  assert.equal(listBackups(backups).filter((b) => b.reason === 'before-team-mode').length, 1);

  const second = admin('add-team', 'Second', 'team');
  const cy = browser(s);
  assert.equal((await cy.call('POST', '/api/links/accept', { secret: second.secret, username: 'cy', password: PASSWORD })).status, 201);
  assert.deepEqual((await cy.call('GET', '/api/teams')).body.map((x) => [x.name, x.role]), [['Second team', 'admin']]);
  assert.match(admin('teams').out, /My team: 0 projects\n {2}ann {2}admin\n\nSecond team: 0 projects\n {2}cy {2}admin/);
  const reset = admin('reset-link', 'CY');
  assert.equal((await browser(s).call('POST', '/api/links/accept', { secret: reset.secret, password: 'another password' })).status, 201);
  assert.match(admin('reset-link', 'nobody').out, /nobody called/);
});

test('restoring a backup brings back the people, but no session and no link', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-accounts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'kanban.db');
  const backups = path.join(dir, 'backups');
  const { s, ann } = await teamBoard(t, { dbPath, backups: { dir: backups, everyHours: 0, keep: 7 } });
  const { secret } = (await ann.call('POST', '/api/teams/1/invites', {})).body;
  const { file } = await s.app.backups.run('manual');
  await ann.call('DELETE', '/api/session');
  restoreBackup({ dbPath, dir: backups, which: file });
  assert.equal((await ann.call('GET', '/api/projects')).status, 401);
  assert.equal((await browser(s).call('POST', '/api/links/look', { secret })).status, 410);
  assert.equal((await ann.call('POST', '/api/session', { username: 'ann', password: PASSWORD })).status, 201);
});

test('a personal board has no accounts, and nothing asks for one', async (t) => {
  const s = await server(t);
  assert.equal((await s.call('GET', '/api/projects')).status, 200);
  assert.equal((await s.call('POST', '/api/session', { username: 'x', password: 'y' })).status, 409);
  assert.equal((await s.call('GET', '/api/teams')).status, 409);
  assert.equal('user' in (await s.call('GET', '/api/auth')).body, false);
});
