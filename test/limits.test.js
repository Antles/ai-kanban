// Wrong passwords and keys, and tokens that ask too much (src/limits.js). docs/design/teams.md, sections 4 and 5.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Accounts, hashPassword } from '../src/accounts.js';
import { boardFetch } from '../scripts/board-fetch.js';
import { boardApi } from '../scripts/loop-worker.js';
import { runnerClient } from '../scripts/runner.js';
import { PAUSE_MS, RULES, RequestLimit, WrongTries, addressGroup, clientAddress, inTurn, inWords, parseProxies, waitAfter } from '../src/limits.js';
import { startServer } from './helpers.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PASSWORD = 'correct horse battery';
// Checking a real one takes a tenth of a second, and these tests check hundreds.
const CHEAP = await hashPassword(PASSWORD, { N: 1024, r: 8, p: 1 });
const SECOND = 1000;
const MINUTE = 60 * SECOND;

// Requests go through a proxy on this machine that the board trusts, so each can come from another address.
async function board(t, opts = {}) {
  const logged = [];
  const s = await startServer({ trustedProxies: '127.0.0.1', log: (line) => logged.push(line), ...opts });
  t.after(() => s.close());
  const clock = { t: Date.now() };
  const { signIns, keys } = s.app.limits;
  signIns.tries.now = keys.tries.now = s.app.kanban.tokens.requests.now = () => clock.t;
  const from = (address, headers = {}) => {
    const jar = new Map();
    const call = async (method, route, body, extra = {}) => {
      const cookies = [...jar].filter(([name]) => !name.includes('_browser_') || route.startsWith('/api/session'));
      const res = await fetch(s.base + route, {
        method,
        headers: { 'content-type': 'application/json', ...(address && { 'x-forwarded-for': address }), ...(cookies.length && { cookie: cookies.map((c) => c.join('=')).join('; ') }), ...headers, ...extra },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      for (const c of res.headers.getSetCookie()) {
        const [, name, value] = /^([^=]+)=([^;]*)/.exec(c);
        if (value) jar.set(name, value);
        else jar.delete(name);
      }
      return { status: res.status, after: Number(res.headers.get('retry-after')) || null, body: await res.json().catch(() => null) };
    };
    const signIn = (username, password = PASSWORD, extra) => call('POST', '/api/session', { username, password }, extra);
    return { call, signIn, jar };
  };
  return { s, clock, logged, from, pass: (ms) => (clock.t += ms) };
}
async function teamBoard(t, opts) {
  const b = await board(t, opts);
  const ann = b.from('10.0.0.1');
  assert.equal((await ann.call('POST', '/api/links/accept', { secret: new Accounts(b.s.app.kanban).setupLink().secret, username: 'ann', password: PASSWORD })).status, 201);
  assert.equal((await ann.call('POST', '/api/projects', { key: 'APP', hands_off: true })).status, 201);
  const cheap = () => b.s.app.kanban.q('UPDATE users SET password_hash = ?').run(CHEAP);
  cheap();
  const member = async (username, address) => {
    const { secret } = (await ann.call('POST', '/api/teams/1/invites', { role: 'member' })).body;
    const who = b.from(address);
    assert.equal((await who.call('POST', '/api/links/accept', { secret, username, password: PASSWORD })).status, 201);
    cheap();
    return who;
  };
  return { ...b, ann, member };
}
// Wrong tries until it is paused, each as soon as it is let. Returns how many passwords were looked at, and how long that took.
async function guess(b, who, username, extra) {
  const start = b.clock.t;
  for (let tries = 0, i = 0; ; i++) {
    const res = await who.signIn(username, `wrong password ${i}`, extra?.(i));
    if (res.status === 401) tries++;
    else if (res.after * SECOND > MINUTE) return { tries, ms: b.clock.t - start, last: res };
    else b.pass(res.after * SECOND);
  }
}

// ------------------------------------------------------------------- the parts

test('a few wrong tries are free, then each doubles the wait, then it pauses', () => {
  const waits = Array.from({ length: 12 }, (_, i) => waitAfter(RULES.person, i + 1) / SECOND);
  assert.deepEqual(waits, [0, 0, 0, 0, 2, 4, 8, 16, 32, 900, 900, 900]);
  assert.equal(waitAfter(RULES.username, 10_000), 30 * SECOND, 'a name alone is only ever slowed down');
  assert.deepEqual([500, 1000, 89_000, 90_000, PAUSE_MS].map(inWords), ['1 second', '1 second', '89 seconds', '2 minutes', '15 minutes']);
});

test('wrong tries are forgotten after an hour, and there is an end to how many are remembered', () => {
  let now = 0;
  const tries = new WrongTries({ now: () => now });
  for (let i = 0; i < 9; i++) tries.begin([['a', RULES.person]]);
  assert.equal(tries.wait([['a']]), 32 * SECOND);
  now += 59 * MINUTE;
  tries.begin([['a', RULES.person]]);
  assert.equal(tries.wait([['a']]), PAUSE_MS, 'still counted');
  now += 61 * MINUTE;
  tries.begin([['a', RULES.person]]);
  assert.equal(tries.wait([['a']]), 0, 'forgotten');
  for (let i = 0; i < 25_000; i++) tries.begin([[`b${i}`, RULES.person]]);
  assert.equal(tries.size, 20_000);
});

test('the address is the one the last trusted proxy saw, never one the caller made up', () => {
  const at = (peer, forwarded, trusted) => clientAddress({ socket: { remoteAddress: peer }, headers: forwarded === undefined ? {} : { 'x-forwarded-for': forwarded } }, parseProxies(trusted));
  assert.equal(at('203.0.113.9', '1.1.1.1', ''), '203.0.113.9', 'no proxy: the header counts for nothing');
  assert.equal(at('203.0.113.9', '1.1.1.1', '10.0.0.5'), '203.0.113.9', 'not from the proxy');
  assert.equal(at('10.0.0.5', '203.0.113.9', '10.0.0.5'), '203.0.113.9');
  assert.equal(at('::ffff:10.0.0.5', '1.1.1.1, 2.2.2.2, 203.0.113.9', '10.0.0.5'), '203.0.113.9', 'what came before is what the caller sent');
  assert.equal(at('10.0.0.5', '1.1.1.1, 203.0.113.9, 10.0.1.7', '10.0.0.5, 10.0.1.0/24'), '203.0.113.9', 'two proxies');
  assert.equal(at('10.0.0.5', undefined, '10.0.0.5'), '10.0.0.5');
  assert.equal(at('10.0.0.5', '203.0.113.9, unknown', '10.0.0.5'), '10.0.0.5', 'nothing before something unreadable is believed');
  assert.equal(at('10.0.0.5', '203.0.113.9:4711', '10.0.0.5'), '203.0.113.9');
  assert.equal(at('::1', '[2001:db8::1]:4711', '::1'), '2001:db8::1');
  // One who has an IPv6 address has a whole network of them.
  assert.equal(addressGroup('2001:DB8:1:2::1'), addressGroup('2001:db8:1:2:ffff:1:2:3'));
  assert.notEqual(addressGroup('2001:db8:1:2::1'), addressGroup('2001:db8:1:3::1'));
  assert.equal(addressGroup('203.0.113.9'), '203.0.113.9');
});

test('a proxy that is misspelled keeps the board from starting, and says why', () => {
  for (const [value, why] of [['caddy', /"caddy" isn't an address/], ['10.0.0.0/33', /isn't an address/], ['0.0.0.0/0', /every address there is/], ['10.0.0.5, 1.2.3', /"1.2.3"/]]) assert.throws(() => parseProxies(value), why);
  const { status, stderr } = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/index.js'], { cwd: REPO, encoding: 'utf8', env: { PATH: process.env.PATH, DB_PATH: ':memory:', PORT: '0', TRUSTED_PROXIES: 'caddy' }, timeout: 20_000 });
  assert.equal(status, 1);
  assert.match(stderr, /^KANBAN_TRUSTED_PROXIES .*"caddy" isn't an address like/);
});

test('passwords are checked two at a time, and the line has an end', async () => {
  let at = 0;
  let most = 0;
  const slow = () => inTurn(async () => {
    most = Math.max(most, ++at);
    await new Promise((r) => setTimeout(r, 2));
    at--;
  });
  const all = await Promise.allSettled(Array.from({ length: 60 }, slow));
  assert.equal(most, 2);
  assert.deepEqual([all.filter((r) => r.status === 'fulfilled').length, all.at(-1).reason.status, all.at(-1).reason.extra], [52, 429, { retry_after_seconds: 5 }]);
  await slow();
});

// ------------------------------------------------------------------ signing in

test('wrong passwords slow down, then pause, and the answer says until when', async (t) => {
  const b = await teamBoard(t);
  const stranger = b.from('203.0.113.9');
  for (let i = 0; i < 5; i++) assert.equal((await stranger.signIn('ann', 'wrong password')).status, 401);
  const wait = await stranger.signIn('ann', 'wrong password');
  assert.deepEqual([wait.status, wait.after, wait.body], [429, 2, { error: 'Too many wrong passwords. Try again in 2 seconds', retry_after_seconds: 2 }]);
  assert.equal((await stranger.signIn('ANN ')).status, 429, 'the right one waits too: otherwise it would tell');
  const { tries, last } = await guess(b, stranger, 'ann');
  assert.equal(tries, 5);
  assert.deepEqual([last.status, last.after], [429, 900]);
  assert.match(last.body.error, /Try again in 15 minutes, or ask your team's admin for a link/);
  assert.ok(b.logged.some((l) => /paused for 15 minutes for 203\.0\.113\.9/.test(l)) && !b.logged.some((l) => /ann/.test(l)), b.logged.join('\n'));
  // From then on four an hour.
  b.pass(PAUSE_MS);
  assert.equal((await stranger.signIn('ann', 'wrong')).status, 401);
  assert.equal((await stranger.signIn('ann', 'wrong')).after, 900);
  b.pass(PAUSE_MS);
  assert.equal((await stranger.signIn('ann')).status, 201);
  assert.equal((await stranger.signIn('ann', 'wrong')).status, 401, 'and starts again');
});

test('many at once are no way around it', async (t) => {
  const b = await teamBoard(t);
  const stranger = b.from('203.0.113.9');
  const all = await Promise.all(Array.from({ length: 40 }, (_, i) => stranger.signIn('ann', `wrong ${i}`)));
  assert.deepEqual([all.filter((r) => r.status === 401).length, all.filter((r) => r.status === 429).length], [5, 35]);
});

test('whoever guesses at someone’s password can’t keep that person out', async (t) => {
  const b = await teamBoard(t);
  // Ann's own browser is behind the same address as the stranger.
  const stranger = b.from('10.0.0.1');
  await guess(b, stranger, 'ann');
  assert.equal((await stranger.signIn('ann')).status, 429);
  assert.equal((await b.ann.signIn('ann')).status, 201, 'a browser she signed in from before');
  assert.equal((await b.from('198.51.100.7').signIn('ann')).status, 201, 'a new browser somewhere else');

  // From hundreds of addresses: a new browser is slowed down, hers isn't.
  for (let i = 0; i < 80; i++) await b.from(`198.51.100.${i + 10}`).signIn('ann', 'wrong');
  const late = await b.from('192.0.2.1').signIn('ann');
  assert.ok(late.status === 429 && late.after <= 30, JSON.stringify(late));
  assert.equal((await b.ann.signIn('ann')).status, 201);
  b.pass(30 * SECOND);
  assert.equal((await b.from('192.0.2.1').signIn('ann')).status, 201, 'never more than half a minute');

  // An admin's link works at any time, also from the address that is paused.
  const member = await b.member('bob', '10.0.0.2');
  await guess(b, b.from('10.0.0.2'), 'bob');
  assert.equal((await b.from('10.0.0.2').signIn('bob')).status, 429);
  const { id } = (await member.call('GET', '/api/teams/1/members')).body.find((m) => m.username === 'bob');
  const { secret } = (await b.ann.call('POST', `/api/teams/1/members/${id}/reset`)).body;
  assert.equal((await b.from('10.0.0.2').call('POST', '/api/links/accept', { secret, password: 'another good password' })).status, 201);
});

test('a browser’s mark gives it tries of its own for one person, and nothing else', async (t) => {
  const b = await teamBoard(t);
  const bob = await b.member('bob', '10.0.0.2');
  const [name, mark] = [...bob.jar].find(([k]) => k.includes('_browser_'));
  // It opens nothing.
  assert.equal((await b.from('10.0.0.2').call('GET', '/api/projects', undefined, { cookie: `${name}=${mark}` })).status, 401);
  // Bob's is worth nothing for Ann, and neither is one with her number on it.
  const ann = (await bob.call('GET', '/api/teams/1/members')).body.find((m) => m.username === 'ann').id;
  await guess(b, b.from('203.0.113.9'), 'ann');
  for (const value of [mark, `${ann}.${mark.split('.').slice(1).join('.')}`, `${ann}.x.`, '..', 'x']) {
    assert.equal((await b.from('203.0.113.9').signIn('ann', 'wrong', { cookie: `${name}=${value}` })).status, 429, value);
  }
  // Wrong tries in Bob's own browser are counted too, and only there.
  const own = await guess(b, bob, 'bob');
  assert.equal(own.tries, 10);
  assert.equal((await b.from('10.0.0.2').signIn('bob')).status, 201);
});

test('one address can’t try a few passwords on everybody, nor clear its record with an account of its own', async (t) => {
  const b = await teamBoard(t);
  await b.member('eve', '10.0.0.3');
  const eve = b.from('203.0.113.9');
  let looked = 0;
  for (let i = 0; i < 200; i++) {
    const res = await eve.signIn(`someone${i}`, 'Summer 2026!');
    if (res.status === 401) looked++;
    else if (res.after > 60) break;
    else b.pass(res.after * SECOND);
    // A new browser each time, or the mark would keep it apart.
    if (i % 5 === 0) await b.from('203.0.113.9').signIn('eve');
  }
  assert.equal(looked, 35);
  assert.equal((await b.from('203.0.113.9').signIn('eve')).status, 429);
  assert.equal((await b.from('203.0.113.10').signIn('eve')).status, 201);
});

test('a made-up address header changes nothing, with a proxy and without', async (t) => {
  const direct = await teamBoard(t, { trustedProxies: '' });
  const made = (i) => ({ 'x-forwarded-for': `198.51.100.${i % 250}, 10.0.0.${i % 250}`, 'x-real-ip': `198.51.100.${i % 250}`, forwarded: `for=198.51.100.${i % 250}` });
  assert.equal((await guess(direct, direct.from(null), 'ann', made)).tries, 10);
  assert.equal(direct.logged.filter((l) => /X-Forwarded-For header from (::ffff:)?127\.0\.0\.1.*KANBAN_TRUSTED_PROXIES/.test(l)).length, 1, 'said once');

  const behind = await teamBoard(t);
  const forged = (i) => ({ 'x-forwarded-for': `198.51.100.${i % 250}, 203.0.113.9` });
  assert.equal((await guess(behind, behind.from(null), 'ann', forged)).tries, 10);
  assert.equal((await behind.from('203.0.113.10').signIn('ann')).status, 201, 'the others behind the proxy go on');
});

test('an unknown name is counted like a known one', async (t) => {
  const b = await teamBoard(t);
  const known = await guess(b, b.from('203.0.113.9'), 'ann');
  const unknown = await guess(b, b.from('203.0.113.10'), 'nobody');
  assert.deepEqual(unknown, known);
});

test('the current password can’t be guessed from a browser that was left signed in', async (t) => {
  const b = await teamBoard(t);
  const change = (current_password) => b.ann.call('PATCH', '/api/me', { current_password, password: 'a new long password' });
  for (let i = 0; i < 5; i++) assert.equal((await change('wrong')).status, 403);
  assert.equal((await change('wrong')).status, 429);
  b.pass(2 * SECOND);
  assert.equal((await change(PASSWORD)).status, 200);
});

// ------------------------------------------------------- a personal board's keys

test('a short API key can’t be guessed quickly, and one old key sent forever pauses nobody', async (t) => {
  const b = await board(t, { apiKey: 'hunter2' });
  assert.ok(b.logged.some((l) => /KANBAN_API_KEY has fewer than 20 characters/.test(l)));
  const as = (address, key) => b.from(address).call('GET', '/api/projects', undefined, { authorization: `Bearer ${key}` });
  for (let i = 0; i < 100; i++) assert.equal((await as('10.0.0.8', 'the old key')).status, 401);
  assert.equal((await as('10.0.0.8', 'hunter2')).status, 200);

  const mine = b.from('203.0.113.9');
  assert.equal((await mine.call('POST', '/api/session', { api_key: 'hunter2' })).status, 201);
  let looked = 0;
  for (let i = 0; i < 100; i++) {
    // Both ways to send one count together.
    const res = i % 2 ? await as('203.0.113.9', `hunter${i + 100}`) : await b.from('203.0.113.9').call('POST', '/api/session', { api_key: `hunter${i + 100}` });
    if (res.status === 401) looked++;
    else if (res.after > 60) break;
    else b.pass(res.after * SECOND);
  }
  assert.equal(looked, 25);
  const paused = await as('203.0.113.9', 'hunter2');
  assert.deepEqual([paused.status, paused.body.error], [429, 'Too many wrong API keys from your address. Try again in 15 minutes']);
  assert.equal((await as('203.0.113.10', 'hunter2')).status, 200, 'other addresses go on');
  assert.equal((await mine.call('GET', '/api/projects')).status, 200, 'and so does a browser that has traded the key for its cookie');
});

test('the Director key is not to be guessed by an agent either, and with long keys nobody is ever paused', async (t) => {
  const apiKey = 'k'.repeat(40);
  const b = await board(t, { directorKey: 'letmein', apiKey });
  const as = (key) => b.from('10.0.0.8').call('POST', '/api/projects', { key: `P${Math.random().toString(36).slice(2, 8)}` }, { 'x-director-key': key, authorization: `Bearer ${apiKey}` });
  let res;
  for (let i = 0; i < 60; i++) if ((res = await as(`guess ${i}`)).status === 429) break;
  assert.deepEqual([res.status, res.after], [429, 2]);
  assert.match(res.body.error, /Too many wrong Director keys/);

  const long = 'a-long-key-nobody-can-guess-0123456789';
  const l = await board(t, { apiKey: long });
  assert.ok(!l.logged.some((x) => /can be guessed/.test(x)));
  for (let i = 0; i < 60; i++) assert.equal((await l.from('10.0.0.8').call('GET', '/api/projects', undefined, { 'x-api-key': `guess ${i}` })).status, 401);
  assert.equal((await l.from('10.0.0.8').call('GET', '/api/projects', undefined, { 'x-api-key': long })).status, 200);
});

// --------------------------------------------------------------------- tokens

async function agents(t) {
  const b = await teamBoard(t);
  const bob = await b.member('bob', '10.0.0.2');
  const make = async (who, name, kind = 'agent') => (await who.call('POST', '/api/teams/1/tokens', { name, kind })).body;
  const as = (token) => b.from('10.0.0.8', { authorization: `Bearer ${token.token}` });
  return { ...b, bob, make, as };
}
const listTool = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_projects', arguments: {} } };

test('an agent that asks without end gets 429 and when to try again, and the others go on', async (t) => {
  const b = await agents(t);
  const [token, other] = [await b.make(b.bob, 'bob-claude'), await b.make(b.ann, 'ann-claude')];
  assert.deepEqual([token.request_limit, token.requests_a_minute, token.over_limit_at], [null, 600, null]);
  const stuck = b.as(token);
  // A few at a time: a machine holds only so many connections that the board has not taken yet (128 on macOS), and with 640
  // opened at once on a busy one, some time out before they are ever a request.
  const all = [];
  while (all.length < 640) all.push(...(await Promise.all(Array.from({ length: 64 }, () => stuck.call('GET', '/api/projects')))));
  assert.deepEqual([200, 429].map((status) => all.filter((r) => r.status === status).length), [600, 40]);
  const no = all.find((r) => r.status === 429);
  assert.deepEqual([no.after, no.body.retry_after_seconds], [6, 6]);
  assert.match(no.body.error, /^"bob-claude" made more than 600 requests in a minute\. Wait 6 seconds, then go on\. .*an admin can raise its limit/);
  const mcp = await stuck.call('POST', '/mcp', listTool);
  assert.deepEqual([mcp.status, mcp.after], [429, 6], 'over MCP too');
  for (const who of [b.as(other), b.bob, b.ann]) assert.equal((await who.call('GET', '/api/projects')).status, 200);
  assert.equal(b.logged.filter((l) => /"bob-claude" made more than 600/.test(l)).length, 1, 'said once');
  assert.ok((await b.ann.call('GET', '/api/teams/1/tokens')).body.tokens.find((x) => x.name === 'bob-claude').over_limit_at);

  b.pass(6 * SECOND);
  const again = await Promise.all(Array.from({ length: 70 }, () => stuck.call('POST', '/mcp', listTool)));
  assert.equal(again.filter((r) => r.status === 200).length, 60, 'as many as those seconds are worth');
});

test('calls in one MCP request count one by one', async (t) => {
  const b = await agents(t);
  const agent = b.as(await b.make(b.ann, 'ann-claude'));
  const batch = (n) => agent.call('POST', '/mcp', Array.from({ length: n }, (_, id) => ({ ...listTool, id })));
  const first = await batch(590);
  assert.deepEqual([first.status, first.body.length], [200, 590]);
  assert.equal((await batch(20)).status, 429);
  const huge = await batch(5000);
  assert.ok([400, 429].includes(huge.status));
  b.pass(MINUTE);
  const tooBig = await batch(5000);
  assert.deepEqual([tooBig.status, /4999 calls in one request.*600 a minute/.test(tooBig.body.error)], [400, true]);
});

test('only an admin changes a limit, and it holds at once', async (t) => {
  const b = await agents(t);
  const token = await b.make(b.bob, 'bob-claude');
  const set = (who, request_limit) => who.call('PATCH', `/api/tokens/${token.id}`, { request_limit });
  const refused = await set(b.bob, 5000);
  assert.deepEqual([refused.status, refused.body.error], [403, "Only the team's admins can change a token's request limit"]);
  assert.equal((await b.bob.call('PATCH', `/api/tokens/${token.id}`, { vendor: 'openai' })).status, 200, 'the rest is still the owner’s');
  assert.equal((await set(b.as(token), 5000)).status, 403);
  for (const wrong of [0, 9, -1, 1.5, 100_001, 'many']) assert.equal((await set(b.ann, wrong)).status, 400, String(wrong));

  const agent = b.as(token);
  const answers = async (n) => (await Promise.all(Array.from({ length: n }, () => agent.call('GET', '/api/projects')))).filter((r) => r.status === 200).length;
  const lower = await set(b.ann, 20);
  assert.deepEqual([lower.body.request_limit, lower.body.requests_a_minute, lower.body.vendor], [20, 20, 'openai']);
  assert.equal(await answers(30), 20);
  await set(b.ann, 50);
  assert.equal(await answers(60), 50, 'without waiting');
  assert.deepEqual([(await set(b.ann, null)).body.requests_a_minute, await answers(100)], [600, 100]);
  const log = (await b.ann.call('GET', '/api/teams/1/log')).body.filter((e) => e.action === 'token_limit_changed');
  assert.deepEqual(log.map((e) => [e.by, e.detail]), [[50, null], [20, 50], [null, 20]].map(([from, to]) => ['ann', { token: 'bob-claude', from, to }]));

  // A new secret is still the same agent.
  await set(b.ann, 20);
  await answers(20);
  const next = (await b.bob.call('POST', `/api/tokens/${token.id}/replace`)).body;
  assert.equal((await b.as(next).call('GET', '/api/projects')).status, 429);
});

test('time gives requests back evenly, never more than a minute’s worth', () => {
  let now = 0;
  const limit = new RequestLimit({ now: () => now });
  const count = (n) => {
    let ok = 0;
    for (let i = 0; i < n; i++) {
      try {
        limit.count({ id: 'x', name: 'x' }, 60);
        ok++;
      } catch (err) {
        assert.equal(err.status, 429);
      }
    }
    return ok;
  };
  assert.equal(count(100), 60);
  now += 10 * SECOND;
  assert.equal(count(100), 10);
  now += 60 * MINUTE;
  assert.equal(count(100), 60);
  now -= MINUTE; // The machine's clock was set back.
  assert.equal(count(10), 0);
});

// ---------------------------------------------------------------- the scripts

test('an agent’s worker and a runner wait when they are told to, and drop nothing', async (t) => {
  const b = await agents(t);
  // The wait as the board says it, but a second long.
  const waits = [];
  const quick = async (url, init) => {
    const res = await fetch(url, init);
    if (res.status !== 429) return res;
    waits.push(res.headers.get('retry-after'));
    b.pass(Number(res.headers.get('retry-after')) * SECOND);
    return new Response(await res.text(), { status: 429, headers: { 'retry-after': '1' } });
  };
  const used = async (token) => {
    await b.ann.call('PATCH', `/api/tokens/${token.id}`, { request_limit: 10 });
    for (let i = 0; i < 10; i++) await b.as(token).call('GET', '/api/projects');
  };
  const token = await b.make(b.ann, 'ann-claude');
  await used(token);
  process.env.KANBAN_TOKEN_ANN_CLAUDE = token.token;
  t.after(() => delete process.env.KANBAN_TOKEN_ANN_CLAUDE);
  const made = await boardApi({ url: b.s.base }, 'ann-claude', quick)('POST', '/api/tasks', { project: 'APP', title: 'Not lost' });
  assert.equal(made.title, 'Not lost');

  const machine = await b.make(b.ann, 'ann-laptop', 'runner');
  await used(machine);
  const runner = runnerClient({ url: b.s.base, token: machine.token, name: 'x', repos: { APP: '/nowhere' }, projects: [] }, quick);
  assert.deepEqual((await runner.claimReads(0)).reads, []);
  assert.deepEqual(waits, ['6', '6']);
});

test('a script doesn’t wait forever, nor when it is being stopped', async () => {
  let asked = 0;
  const waits = [];
  const busy = async () => (asked++, new Response('{}', { status: 429, headers: { 'retry-after': '9999' } }));
  assert.equal((await boardFetch('http://board', {}, { fetchFn: busy, sleep: async (ms) => waits.push(ms) })).status, 429);
  assert.deepEqual([asked, new Set(waits)], [10, new Set([MINUTE])]);
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 20);
  const start = Date.now();
  await boardFetch('http://board', { signal: stop.signal }, { fetchFn: busy });
  assert.ok(Date.now() - start < 5000 && asked === 11);
});
