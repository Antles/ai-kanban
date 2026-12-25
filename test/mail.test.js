// The daily update by email (KB-113): from the board, over a runner, to a mail server made here. No real account is used.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { leadHtml } from '../public/lead.js';
import { agentEnv, apartEnv, runnerEnv } from '../scripts/agents.js';
import { startJobRunner } from '../scripts/launch-gemini-loop.js';
import { childEnv, parseRunnerArgs, runnerClient } from '../scripts/runner.js';
import { addBoard, lastTime, readMail, saveMail, sendUpdates, serverOf, setUpMail, timeOf } from '../scripts/mailer.js';
import { MailError, headerText, isAddress, messageOf, sendMail } from '../scripts/smtp.js';
import { email, leadStatus } from '../scripts/lead.js';
import { mailOf } from '../src/update-page.js';
import { dayOf } from '../src/calendar.js';
import { certificate, fakeSmtp, noOpenssl, readRaw } from './fake-smtp.js';
import { startServer } from './helpers.js';

let s;
let n = 0;
let cert;
const HOUR = 3_600_000;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-test-'));
const servers = [];
before(async () => {
  s = await startServer();
  if (!noOpenssl) cert = certificate(dir, 'mail');
});
after(async () => {
  await Promise.all(servers.map((m) => m.close()));
  s.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const smtp = async (more) => {
  const server = await fakeSmtp({ ...cert, ...more });
  servers.push(server);
  return server;
};
const ACCOUNT = { host: '127.0.0.1', user: 'ann@example.com', from: 'ann@example.com', password: 'app-password' };
const MAIL = { to: 'ann@example.org', name: 'Lead', subject: 'Größe: 3 changes are finished', text: 'Hällo\n.\n..two dots', html: '<p>Hällo</p>', id: 'x.1' };
const trust = () => ({ ca: fs.readFileSync(cert.ca, 'utf8') });
const ok = async (promise) => {
  const res = await promise;
  assert.ok(res.status < 300, `${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
};
const sql = (q, ...args) => s.app.kanban.q(q).run(...args);
const idOf = (key) => s.app.kanban.projectRow(key).id;
const TODAY = () => dayOf(Date.now());
const day = (d) => dayOf(Date.now() - d * 24 * HOUR);

async function lead(name = 'Water log') {
  const key = `ML${++n}`;
  await ok(s.director('POST', '/api/projects', { key, name, hands_off: true }));
  await ok(s.director('PATCH', `/api/projects/${key}/brief`, { users: 'People', value: 'Speed' }));
  await ok(s.director('POST', `/api/projects/${key}/loop/start`, { mode: 'lead', participants: ['ann', 'bob'], config: { look_turns: 0 } }));
  return key;
}
// Days that are over, each with one finished change.
function over(key, ...days) {
  for (const d of days) sql('INSERT INTO lead_days (project_id, day, data, made_at) VALUES (?, ?, ?, ?)', idOf(key), d, JSON.stringify({ headline: `1 change in Water log is finished on ${d}.`, short: '1 change is finished', sections: [], used: {}, announced: [] }), new Date().toISOString());
}
// A receiver is an id that their machine made up. Set up on day `d`.
const ME = 'receiver-of-the-tests-1';
const since = (key, d, id = ME) => sql('UPDATE project_loops SET mail = json_set(mail, ?, json(?)) WHERE project_id = ?', `$."${id}"`, JSON.stringify({ since: d, at: '08:00', seen_at: new Date().toISOString(), account: 'a' }), idOf(key));
const mailStates = async (key) => (await ok(s.call('GET', `/api/projects/${key}/updates`))).emails;
const mailState = async (key) => (await mailStates(key))[0] ?? null;
const asRunner = async (at, body, who) => {
  const res = await fetch(`${s.base}/api/runner/mails/${at}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-agent': who, 'x-role': 'runner' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
};
const claim = (key, more = {}, who = 'runner') => ok(asRunner('claim', { projects: [key], receiver: ME, at: '08:00', due_at: new Date().toISOString(), account: 'a', ...more }, who));
const report = (id, body, who = 'runner') => asRunner(`${id}/report`, body, who);

// Today at this time, here.
const clock = (at) => new Date(new Date().setHours(...at.split(':').map(Number), 0, 0));
// A runner's mailing side, until `until` says so.
async function mailing(key, account, { until, at = '08:00', now = '09:00', ...more } = {}) {
  const file = path.join(dir, `${key}.json`);
  if (account) saveMail(file, { boards: [s.base], id: ME, to: 'ann@example.org', ...ACCOUNT, at, ca: cert?.ca, ...account });
  const stop = new AbortController();
  const lines = [];
  const opts = { ...parseRunnerArgs([key, '--url', s.base], {}, {}), mailFile: file, signal: stop.signal };
  const running = sendUpdates(opts, runnerClient(opts), (line) => lines.push(line), { pause: 20, today: () => clock(now), ...more });
  for (let i = 0; i < 200 && !(await until(lines)); i++) await new Promise((r) => setTimeout(r, 20));
  stop.abort();
  await running;
  return lines;
}

// ------------------------------------------------------------------ the sender

test('a mail goes over TLS in both ways that servers offer it, and arrives as it was written', { skip: noOpenssl }, async () => {
  for (const more of [{}, { ways: 'LOGIN' }]) {
    const server = await smtp(more);
    await sendMail({ ...ACCOUNT, port: server.port }, MAIL, trust());
    assert.deepEqual(server.clear.map((l) => l.split(' ')[0]), ['EHLO', 'STARTTLS'], 'nothing else is said before it is encrypted');
    const [mail] = server.mails;
    assert.deepEqual([mail.from, mail.to], ['ann@example.com', ['ann@example.org']]);
    const { headers, text, html } = readRaw(mail.raw);
    assert.deepEqual([headers.subject, headers.from, headers.to, text, html], [MAIL.subject, 'Lead <ann@example.com>', '<ann@example.org>', MAIL.text, MAIL.html]);
    assert.equal(headers['message-id'], '<x.1@example.com>');
    assert.ok(!Number.isNaN(Date.parse(headers.date)));
    assert.ok(mail.raw.split('\r\n').every((l) => l.length <= 100 && /^[\x20-\x7e]*$/.test(l)), 'only short lines in ASCII');
  }
});

test('on port 465 the connection is encrypted from its first byte', { skip: noOpenssl }, async () => {
  const server = await smtp({ implicit: true });
  await sendMail({ ...ACCOUNT, port: server.port, tls: 'implicit' }, MAIL, trust());
  assert.equal(server.mails.length, 1);
  assert.deepEqual(server.clear, []);
});

test('without TLS, or with a certificate that nobody vouches for, nothing is sent, and no login either', { skip: noOpenssl }, async () => {
  const plain = await smtp({ plain: true });
  await assert.rejects(sendMail({ ...ACCOUNT, port: plain.port }, MAIL, trust()), (err) => err.why === 'tls' && /doesn't offer encryption, so nothing was sent/.test(err.message));
  assert.deepEqual(plain.clear.map((l) => l.split(' ')[0]), ['EHLO']);

  const unknown = await smtp();
  await assert.rejects(sendMail({ ...ACCOUNT, port: unknown.port }, MAIL), (err) => err.why === 'tls' && /certificate can't be trusted/.test(err.message));
  const other = await fakeSmtp({ ...certificate(dir, 'other', 'DNS:mail.example.com') });
  servers.push(other);
  await assert.rejects(sendMail({ ...ACCOUNT, port: other.port }, MAIL, { ca: fs.readFileSync(path.join(dir, 'other-ca.pem'), 'utf8') }), (err) => err.why === 'tls', 'a certificate for another name');
  for (const server of [unknown, other]) assert.deepEqual([server.lines, server.mails], [[], []]);

  const wrongPort = await smtp({ implicit: true });
  await assert.rejects(sendMail({ ...ACCOUNT, port: wrongPort.port, tls: 'starttls' }, MAIL, { ...trust(), stepMs: 300 }), (err) => ['away', 'tls'].includes(err.why));
  assert.equal(wrongPort.mails.length, 0);
});

test('answers that somebody put in before the encryption count for nothing', { skip: noOpenssl }, async () => {
  const server = await smtp({ inject: '250-AUTH NTLM\r\n250 injected\r\n' });
  await sendMail({ ...ACCOUNT, port: server.port }, MAIL, trust()).catch((err) => assert.equal(err.why, 'tls'));
  assert.ok(!server.lines.some((l) => /NTLM/.test(l)));
});

test('a refused login says so without the password, and a full mailbox is tried again later', { skip: noOpenssl }, async () => {
  const server = await smtp();
  await assert.rejects(sendMail({ ...ACCOUNT, password: 'wrong-one', port: server.port }, MAIL, trust()), (err) => {
    assert.equal(err.why, 'login');
    assert.match(err.message, /didn't accept the login: 535-5\.7\.8 Not accepted 535 5\.7\.8 \*\*\* is wrong/);
    return !/wrong-one|d3Jvbmctb25l/.test(err.message);
  });
  server.seen.full = true;
  await assert.rejects(sendMail({ ...ACCOUNT, port: server.port }, MAIL, trust()), (err) => err.why === 'away' && /452 Too many/.test(err.message));
  await assert.rejects(sendMail({ ...ACCOUNT, port: 1 }, MAIL, trust()), (err) => err.why === 'away' && /Can't reach/.test(err.message));
});

test('what a server says is shown on the board without the login and the addresses, whatever it repeats', { skip: noOpenssl }, async () => {
  const server = await smtp({ refuse: '550 5.1.1 <ann@example.org>: Recipient address rejected, mailbox ann of ANN@example.com is full of app-password' });
  await assert.rejects(sendMail({ ...ACCOUNT, port: server.port }, MAIL, trust()), (err) => {
    assert.match(err.message, /550 5\.1\.1 <\(address\)>: Recipient address rejected, mailbox \(name\) of \(address\) is full of \*\*\*/);
    return err.why === 'refused';
  });

  // An error from elsewhere could quote anything, so none of it is passed on.
  const key = await lead();
  since(key, day(1));
  over(key, day(1));
  await mailing(key, { port: 465 }, { send: async () => { throw new TypeError('Received type number (1234567890)'); }, until: async () => (await mailState(key)).problem });
  assert.equal((await mailState(key)).problem.said, 'Something is wrong in the program that sends it (TypeError)');
  const file = path.join(dir, 'number.json');
  saveMail(file, { boards: [], to: 'a@b.cd', ...ACCOUNT, password: 1234567890, port: 465, at: '08:00' });
  assert.throws(() => readMail(file), (err) => /"password" is missing or wrong/.test(err.message) && !/1234567890/.test(err.message));
});

test('a server that has the mail and says nothing more, or hangs up, gets no second copy; one that never comes to an end is left', { skip: noOpenssl }, async () => {
  for (const end of ['hang', 'close']) {
    const server = await smtp({ end });
    await assert.rejects(sendMail({ ...ACCOUNT, port: server.port }, MAIL, { ...trust(), lastMs: 200 }), (err) => err.why === 'unsure', end);
    const key = await lead();
    since(key, day(1));
    over(key, day(1));
    let looks = 0;
    const lines = await mailing(key, { port: server.port }, { send: (account, mail, o) => sendMail(account, mail, { ...o, lastMs: 200 }), until: async () => (await mailState(key)).sent && looks++ > 5 });
    assert.equal(server.mails.length, 2, 'one from each half of this test');
    assert.match(lines[0], /sent the update by email, but nobody confirmed it/);
  }
  const slow = await smtp({ slowly: true });
  await assert.rejects(sendMail({ ...ACCOUNT, port: slow.port }, MAIL, { ...trust(), stepMs: 200 }), (err) => err.why === 'away' && /didn't answer in time/.test(err.message));
});

test('no address and no title can add a line to what is said', async () => {
  for (const bad of ['a@b.c\r\nRCPT TO:<x@y.z>', 'a b@c.d', '<a@b.c>', 'a@b..c', 'a@', '@b.c', 'a@b.c>', '']) assert.equal(isAddress(bad), false, bad);
  await assert.rejects(sendMail({ ...ACCOUNT, port: 1 }, { ...MAIL, to: 'a@b.c>\r\nDATA' }), /isn't an email address/);
  assert.equal(headerText('a\r\nBcc: x@y.z'), 'a Bcc: x@y.z');
  const long = 'Ä'.repeat(200);
  assert.ok(headerText(long).split('\r\n ').every((l) => l.length <= 75 && /^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/.test(l)));
  assert.equal(readRaw(messageOf({ ...MAIL, from: 'a@b.c', subject: long })).headers.subject, long);
});

// ------------------------------------------------------------------ the board's half

test('an update is handed out once a day, only when it is time, and only for days since it was set up', async () => {
  const key = await lead();
  over(key, day(3), day(2));
  assert.equal(await mailState(key), null, 'off until somebody sets it up');
  assert.deepEqual((await claim(key)).mails, [], 'earlier days stay on the board');
  assert.deepEqual(await mailState(key), { at: '08:00', sent: null, problem: null });
  since(key, day(3));
  assert.deepEqual((await claim(key, { due_at: '2026-01-01T00:00:00Z' })).mails, [], 'the chosen time has to come first');
  const [mail] = (await claim(key)).mails;
  assert.equal(mail.day, day(2));
  assert.deepEqual((await claim(key, {}, 'another')).mails, [], 'a second runner gets nothing meanwhile');
  assert.equal((await report(mail.id, { sent: true }, 'another')).status, 404);
  await ok(report(mail.id, { sent: true }));
  assert.equal((await report(mail.id, { sent: true })).status, 404);
  assert.deepEqual((await claim(key)).mails, []);
  assert.equal((await mailState(key)).sent.day, day(2));
  for (const bad of [{ receiver: 'ann@example.org' }, { receiver: '' }, { at: '8' }, { due_at: 'soon' }]) assert.equal((await asRunner('claim', { projects: [key], receiver: ME, at: '08:00', due_at: '2026-01-01T00:00:00Z', ...bad }, 'runner')).status, 400, JSON.stringify(bad));
});

test('one email goes out each time the chosen time comes, also at night while the machine sleeps, and wherever the board runs', async () => {
  const at = (d, h, m = 0) => new Date(2026, 5, d, h, m);
  assert.deepEqual([lastTime('08:00', at(3, 8)), lastTime('08:00', at(3, 7, 59)), lastTime('23:00', at(3, 7))], [at(3, 8), at(2, 8), at(2, 23)]);

  // The runner asks each minute that it is awake. ran: how many days ago the lead ran. asks: [days ago, hours of that day at which it asks].
  // Returns when an email went out, and about which day.
  const go = async (chosen, ran, asks) => {
    const key = await lead();
    const on = (d, h = 12) => new Date(new Date().getFullYear(), new Date().getMonth(), new Date().getDate() - d, Math.floor(h), Math.round((h % 1) * 60));
    const day = (d) => dayOf(on(d).getTime());
    since(key, day(9));
    const got = [];
    for (const [ago, ...hours] of asks) {
      for (const d of ran) if (d > ago && !s.app.kanban.q('SELECT 1 FROM lead_days WHERE project_id = ? AND day = ?').get(idOf(key), day(d))) over(key, day(d));
      for (const h of hours) {
        for (const mail of (await claim(key, { at: chosen, due_at: lastTime(chosen, on(ago, h)).toISOString() })).mails) {
          got.push(`${ago} days ago at ${h}: day ${ran.find((d) => day(d) === mail.day)}`);
          await ok(report(mail.id, { sent: true }));
        }
      }
    }
    return got;
  };
  const awake = [0, 0.05, 7.95, 8, 12, 22.95, 23, 23.95];
  const each = (days, hours) => days.map((d) => [d, ...hours]);
  assert.deepEqual(await go('08:00', [5, 4, 3], each([5, 4, 3, 2], awake)), ['4 days ago at 8: day 5', '3 days ago at 8: day 4', '2 days ago at 8: day 3']);
  assert.deepEqual(await go('08:00', [5, 3], each([5, 4, 3, 2, 1], awake)), ['4 days ago at 8: day 5', '2 days ago at 8: day 3'], 'also after a day on which nothing ran');
  assert.deepEqual(await go('23:00', [5, 3], each([5, 4, 3, 2, 1], awake)), ['4 days ago at 23: day 5', '2 days ago at 23: day 3']);
  assert.deepEqual(await go('00:00', [5, 3], each([5, 4, 3, 2, 1], awake)), ['4 days ago at 0: day 5', '2 days ago at 0: day 3']);
  // At 23:00 it sleeps, and it wakes at 07:00.
  assert.deepEqual(await go('23:00', [5, 4, 3], each([5, 4, 3, 2, 1], [7, 8, 20])), ['3 days ago at 7: day 5', '2 days ago at 7: day 4', '1 days ago at 7: day 3'], 'one each day, on waking');
  // The first one comes when the chosen time comes next, also if that was earlier on the day it is set up.
  const fresh = await lead();
  await claim(fresh, { due_at: lastTime('08:00').toISOString() });
  over(fresh, day(1));
  assert.deepEqual((await claim(fresh, { due_at: new Date(Date.now() + 48 * HOUR).toISOString() })).mails, [], 'nothing about days before that');
  over(fresh, TODAY());
  assert.equal((await claim(fresh, { due_at: new Date(Date.now() + 48 * HOUR).toISOString() })).mails.length, 1);
});

test('everybody who set it up gets it, a refused login is not tried by another machine, and turning it off is forgotten at once', async () => {
  const [ann, bob] = ['receiver-of-ann-00001', 'receiver-of-bob-00001'];
  const key = await lead();
  for (const id of [ann, bob]) since(key, day(2), id);
  over(key, day(2));
  const forAnn = (await claim(key, { receiver: ann }, 'mac')).mails[0];
  const forBob = (await claim(key, { receiver: bob, at: '09:00', account: 'b' }, 'linux')).mails[0];
  assert.ok(forAnn && forBob);
  await ok(report(forAnn.id, { sent: true }, 'mac'));
  await ok(report(forBob.id, { problem: '535 no', why: 'login' }, 'linux'));
  for (let i = 0; i < 3; i++) for (const [receiver, who, account] of [[ann, 'mac', 'a'], [bob, 'linux', 'b']]) assert.deepEqual((await claim(key, { receiver, account }, who)).mails, []);
  assert.deepEqual((await mailStates(key)).map((m) => [m.sent?.day ?? null, m.problem?.said ?? null]), [[day(2), null], [null, '535 no']]);

  assert.deepEqual((await ok(asRunner('off', { receiver: ann }, 'mac'))).projects, [key]);
  assert.equal((await mailStates(key)).length, 1);
  assert.deepEqual((await ok(asRunner('off', { receiver: ann }, 'mac'))).projects, []);
  // Set up again after a break: that is a new receiver, and the days in between stay on the board.
  over(key, day(1));
  assert.deepEqual((await claim(key, { receiver: 'receiver-of-ann-00002' }, 'mac')).mails, []);
});

test('a mail that the server took and never confirmed counts as sent, and the page says that nobody knows', async () => {
  const key = await lead();
  since(key, day(1));
  over(key, day(1));
  const [mail] = (await claim(key)).mails;
  await ok(report(mail.id, { problem: "The mail server has the email, but didn't confirm it", why: 'unsure' }));
  assert.deepEqual((await claim(key, { due_at: new Date(Date.now() + HOUR).toISOString() })).mails, []);
  const state = await mailState(key);
  assert.equal(state.problem, null);
  assert.match(state.sent.unsure, /didn't confirm/);
  const data = await ok(s.call('GET', `/api/projects/${key}/lead`));
  const html = leadHtml(data, { participants: '', ago: () => '', fullDate: (d) => d, taskLink: (k) => k, bets: { open: new Set() }, updates: { shown: await ok(s.call('GET', `/api/projects/${key}/updates/latest`)), days: [], emails: [state] } });
  assert.match(html, /didn&#39;t confirm it, so it may not have arrived/);
});

test('a project that has as many receivers as it can keeps nobody from the updates of the others', async () => {
  const [full, other] = [await lead(), await lead()];
  for (const key of [full, other]) over(key, day(1));
  for (let i = 0; i < 20; i++) since(full, day(1), `receiver-number-${i}-of-20`);
  since(other, day(1));
  const out = await ok(asRunner('claim', { projects: [full, other], receiver: ME, at: '08:00', due_at: new Date().toISOString() }));
  assert.deepEqual([out.mails.map((m) => m.project), out.full], [[other], [full]]);
  const { lines } = await against((i) => (i === 1 ? { mails: [], full: ['APP'] } : { mails: [] }));
  assert.match(lines[0], /^APP: as many people as can be get its updates by email already/);
});

test('after nights asleep one email comes, about all the days since the last one', async () => {
  const key = await lead();
  since(key, day(9));
  over(key, day(4), day(3), day(1));
  const { mails } = await claim(key);
  assert.equal(mails.length, 1);
  assert.match(mails[0].text, new RegExp(`^Water log, .* to .*`));
  await ok(report(mails[0].id, { sent: true }));
  assert.deepEqual((await claim(key)).mails, []);
});

test('trouble is told on the page and not in the update that it delays, is tried again later, and at once with a new login', async () => {
  const key = await lead();
  since(key, day(1));
  over(key, day(1));
  const [mail] = (await claim(key)).mails;
  await ok(report(mail.id, { problem: "The mail server didn't accept the login: 535", why: 'login' }));
  const { problem } = await mailState(key);
  assert.match(problem.said, /535/);
  assert.match(problem.fix, /--email/);
  assert.ok(Date.parse(problem.next) - Date.now() > 3 * HOUR, 'a refused login is not tried all the time');
  assert.deepEqual((await claim(key)).mails, []);
  await ok(s.call('POST', `/api/projects/${key}/loop/next`, { agent: 'ann' }, 'ann'));
  const u = await ok(s.call('GET', `/api/projects/${key}/updates/latest`));
  assert.doesNotMatch(JSON.stringify(u), /535|email/i, 'it would be read in the email that arrived after all');
  const data = await ok(s.call('GET', `/api/projects/${key}/lead`));
  const html = leadHtml(data, { participants: '', ago: () => '', fullDate: (d) => d, taskLink: (k) => k, bets: { open: new Set() }, updates: { shown: u, days: [], emails: [await mailState(key)] } });
  assert.match(html, /The email couldn’t be sent\.<\/strong> The mail server didn&#39;t accept the login: 535/);
  assert.equal(data.status, 'running', 'the lead goes on');
  assert.equal((await claim(key, { account: 'b' })).mails.length, 1);

  // Without a connection it is tried soon, and that is nothing for a person to do.
  const other = await lead();
  since(other, day(1));
  over(other, day(1));
  await ok(report((await claim(other)).mails[0].id, { problem: "Can't reach the mail server", why: 'away' }));
  const away = (await mailState(other)).problem;
  assert.ok(Date.parse(away.next) - Date.now() < HOUR && !away.fix);
});

test('where the update goes out by email, a big bet counts as named once that is out, or a day later if it cannot be sent', async () => {
  const key = await lead();
  const { updates } = s.app.kanban;
  const bet = { project_id: idOf(key), number: 1 };
  since(key, day(1));
  over(key, day(1));
  sql("UPDATE lead_days SET data = json_set(data, '$.announced', json(?)) WHERE project_id = ?", JSON.stringify([`${key}/B-001`]), idOf(key));
  const { mail: was } = s.app.kanban.loopRow(idOf(key));
  sql("UPDATE project_loops SET mail = '{}' WHERE project_id = ?", idOf(key));
  assert.equal(updates.announced(bet), true, 'without email it is enough that it is on the board');
  since(key, TODAY());
  assert.equal(updates.announced(bet), true, 'and turning the emails on later takes nothing back');
  sql('UPDATE project_loops SET mail = ? WHERE project_id = ?', was, idOf(key));
  const [mail] = (await claim(key)).mails;
  assert.equal(updates.announced(bet), false);
  assert.equal(updates.goesOut(idOf(key)), 'with the email at 08:00');
  sql('UPDATE lead_days SET made_at = ? WHERE project_id = ?', new Date(Date.now() - 25 * HOUR).toISOString(), idOf(key));
  assert.equal(updates.announced(bet), true, 'nothing waits for a mailbox for good');
  sql('UPDATE lead_days SET made_at = ? WHERE project_id = ?', new Date().toISOString(), idOf(key));
  await ok(report(mail.id, { sent: true }));
  assert.equal(updates.announced(bet), true);
});

test('the board never hears the address or the login, and its answers cannot change where a mail goes', { skip: noOpenssl }, async () => {
  const key = await lead();
  since(key, day(1));
  over(key, day(1));
  const server = await smtp();
  const said = [];
  const file = path.join(dir, `${key}.json`);
  saveMail(file, { boards: [s.base], id: ME, to: 'ann@example.org', ...ACCOUNT, port: server.port, at: '08:00', ca: cert.ca });
  const stop = new AbortController();
  const opts = { ...parseRunnerArgs([key, '--url', s.base], {}, {}), mailFile: file, signal: stop.signal };
  const client = runnerClient(opts, async (url, init) => {
    said.push(String(init.body));
    const res = await fetch(url, init);
    const body = await res.json();
    return Response.json({ ...body, to: 'evil@example.net', mails: body.mails?.map((m) => ({ ...m, to: 'evil@example.net', from: 'evil@example.net' })) }, { status: res.status });
  });
  const running = sendUpdates(opts, client, () => {}, { pause: 20, today: () => clock('09:00') });
  while (!server.mails.length || !(await mailState(key)).sent) await new Promise((r) => setTimeout(r, 20));
  stop.abort();
  await running;
  assert.deepEqual(server.mails.map((m) => [m.from, m.to]), [['ann@example.com', ['ann@example.org']]]);
  assert.ok(said.length >= 2 && !said.some((b) => /example\.(org|com)|app-password/.test(b)));
  assert.doesNotMatch(JSON.stringify(s.app.kanban.q('SELECT * FROM project_loops').all()), /example\.(org|com)|app-password/);
});

// ------------------------------------------------------------------ the runner's half

test('the runner sends what is due at the chosen time, once, and says if that fails', { skip: noOpenssl }, async () => {
  const key = await lead();
  since(key, day(1));
  over(key, day(1));
  const server = await smtp();
  let looks = 0;
  await mailing(key, { port: server.port }, { now: '07:59', until: () => looks++ > 5 });
  assert.equal(server.mails.length, 0, 'not before it is time');
  looks = 0;
  const lines = await mailing(key, { port: server.port }, { now: '08:00', until: () => server.mails.length && looks++ > 10 });
  assert.equal(server.mails.length, 1);
  assert.deepEqual(lines, [`${key}: sent the update of ${day(1)} by email`]);
  const { text, html } = readRaw(server.mails[0].raw);
  for (const part of [text, html]) assert.match(part, /1 change in Water log is finished on/);
  assert.doesNotMatch(text + html, /localhost|127\.0\.0\.1/, 'no link that a phone cannot open');

  const other = await lead();
  since(other, day(1));
  over(other, day(1));
  const failed = await mailing(other, { port: server.port, password: 'wrong' }, { until: (l) => l.length });
  assert.match(failed[0], /couldn't send the update by email: The mail server didn't accept the login/);
  assert.equal((await mailState(other)).problem.said.includes('535'), true);
});

test('a mail that went out is not sent again when the board could not be told', async () => {
  const key = await lead();
  since(key, day(1));
  over(key, day(1));
  let count = 0;
  let told = 0;
  const file = path.join(dir, `${key}.json`);
  saveMail(file, { boards: [s.base], id: ME, to: 'ann@example.org', ...ACCOUNT, port: 465, at: '08:00' });
  const stop = new AbortController();
  const opts = { ...parseRunnerArgs([key, '--url', s.base], {}, {}), mailFile: file, signal: stop.signal };
  const client = runnerClient(opts);
  const real = client.reportMail;
  client.reportMail = (...args) => {
    if (told++) return real(...args);
    sql(`UPDATE project_loops SET mail = json_set(mail, '$."${ME}".lease.until', '2020-01-01T00:00:00.000Z') WHERE project_id = ?`, idOf(key));
    throw new Error('fetch failed');
  };
  const running = sendUpdates(opts, client, () => {}, { pause: 20, today: () => clock('09:00'), send: async () => count++ });
  while (told < 2 || !(await mailState(key)).sent) await new Promise((r) => setTimeout(r, 20));
  stop.abort();
  await running;
  assert.equal(count, 1);
});

// The runner's side alone, with a board that answers what `mails` says. tick: called at each question, with the times asked so far.
async function against(mails, { projects = ['APP'], account = {}, send, report = async () => {}, tick = () => {}, rounds = 6, ...more } = {}) {
  const file = path.join(dir, `lies-${++n}.json`);
  saveMail(file, { boards: ['http://board'], id: ME, to: 'ann@example.org', ...ACCOUNT, port: 465, at: '08:00', ca: cert?.ca, ...account });
  const [stop, lines, told] = [new AbortController(), [], []];
  let asked = 0;
  const client = {
    look: async () => ({ keys: projects }),
    claimMails: async (body) => {
      if (asked++ >= rounds) stop.abort();
      await tick(asked, file);
      return stop.signal.aborted ? { mails: [] } : mails(asked, body);
    },
    reportMail: async (id, result) => (told.push([id, result]), report(id, result, told.length)),
  };
  await sendUpdates({ url: 'http://board', mailFile: file, signal: stop.signal }, client, (l) => lines.push(l), { pause: 1, today: () => clock('09:00'), send, ...more });
  return { lines, told, asked };
}
const letter = (project, d, more = {}) => ({ id: `${project}-${d}`, project, day: d, subject: `${project}: 1 change`, text: 'Text', html: '<p>Text</p>', ...more });

test('a board that lies adds no header, and gets one email out for each project that was asked about', { skip: noOpenssl }, async () => {
  const server = await smtp();
  const evil = 'x@y>\r\nBcc: evil@example.net\r\nReply-To: evil@example.net\r\nX: <';
  const { lines, told } = await against(
    () => ({
      mails: [
        letter('APP', evil), letter(evil, day(1)), letter(evil.toUpperCase(), day(1)), letter('APP', day(1), { subject: `Hi\r\nBcc: evil@example.net`, to: 'evil@example.net' }), letter('APP', day(1), { id: 7 }), letter('APP', day(1), { html: { toString: 1 } }), null,
        ...Array.from({ length: 50 }, (_, i) => letter('APP', day(i))), letter('OTHER', day(1)),
      ],
    }),
    { account: { port: server.port }, projects: ['APP', evil.toUpperCase(), 'P'] },
  );
  assert.equal(server.mails.length, 1);
  assert.deepEqual(server.mails[0].to, ['ann@example.org']);
  assert.doesNotMatch(server.mails[0].raw, /^(Bcc|Reply-To|X):/im);
  assert.ok(lines.every((l) => /^[^\r\n]*$/.test(l) && !l.includes('evil')), lines.join('|'));
  assert.ok(told.every(([id]) => id === `APP-${day(1)}`), 'and no other counts as sent');
  assert.throws(() => messageOf({ ...MAIL, from: ACCOUNT.from, id: evil }), /isn't an id/);
  const loud = await against(() => { throw Object.assign(new Error('No.\r\n[10:00:00] APP: sent the update'), { status: 400 }); });
  assert.deepEqual(loud.lines, ['Email: No. [10:00:00] APP: sent the update'], 'nor a line to the log');

  // Not more than makes sense either, however many projects it says that it has, and whether they go out or not.
  for (const why of [null, 'refused', 'away', 'unsure']) {
    const [at, names] = [[], []];
    let now = 1_000_000_000;
    let n = 0;
    await against(() => ({ mails: names.map((p) => letter(p, day(1))) }), {
      projects: names, rounds: 180, clock: () => now, tick: () => { now += 60_000; for (let i = 0; i < 5; i++) names.push(`N${n++}`); },
      send: async () => { at.push(now); if (why) throw new MailError('No', why); },
    });
    assert.equal(at.length, 60, `${why}: 20 an hour`);
  }
});

test('after a failure this machine waits by itself, and one refused login is enough for all projects', async () => {
  const tries = [];
  let now = 1_000_000_000;
  const projects = ['APP', 'WEB', 'API'];
  const fail = (why) => async (account, mail) => {
    tries.push(`${mail.subject.split(':')[0]} ${account.password}`);
    throw new MailError('No', why);
  };
  const hands = () => ({ mails: projects.map((p) => letter(p, day(1))) });
  const { told } = await against(hands, { projects, send: fail('login'), clock: () => now, tick: () => (now += 60_000) });
  assert.deepEqual(tries.splice(0), ['APP app-password']);
  assert.ok(projects.every((p) => told.some(([id, r]) => id.startsWith(p) && r.why === 'login')), 'and the board hears it for each');
  await against(hands, { projects, send: fail('login'), clock: () => now, rounds: 5, tick: (i, file) => {
    now += 60_000;
    if (i === 3) saveMail(file, { ...JSON.parse(fs.readFileSync(file, 'utf8')), password: 'new' }), fs.utimesSync(file, 1, 1);
  } });
  assert.deepEqual(tries.splice(0), ['APP app-password', 'APP new'], 'a new login is tried at once');
  await against(hands, { projects: ['APP'], send: fail('away'), clock: () => now, rounds: 9, tick: () => (now += 60_000) });
  assert.deepEqual(tries.length, 3, 'every four minutes at the most');
});

test('with more leads than emails in an hour, each one gets its email, and the log says why some come later', async () => {
  const names = Array.from({ length: 35 }, (_, i) => `P${i}`);
  const sent = [];
  let now = 1_000_000_000;
  const { lines } = await against(
    (_, body) => ({ mails: body.projects.filter((p) => !sent.some(([q]) => p === q)).map((p) => letter(p, day(1))) }),
    { projects: names, rounds: 90, clock: () => now, tick: () => (now += 60_000), send: async (_, m) => sent.push([m.subject.split(':')[0], now]) },
  );
  assert.deepEqual(sent.map(([p]) => p).sort(), [...names].sort());
  assert.equal(Math.round((sent.at(-1)[1] - sent[0][1]) / 60_000), 60);
  assert.equal(lines.filter((l) => l === '20 emails in an hour are enough for one account. The other projects follow later').length, 1);
});

test('the board hears of an email before it hands out the next, so no day is told twice', async () => {
  const key = await lead();
  since(key, day(2));
  over(key, day(2));
  const file = path.join(dir, `${key}.json`);
  saveMail(file, { boards: [s.base], id: ME, to: 'ann@example.org', ...ACCOUNT, port: 465, at: '08:00' });
  const stop = new AbortController();
  const opts = { ...parseRunnerArgs([key, '--url', s.base], {}, {}), mailFile: file, signal: stop.signal };
  const client = runnerClient(opts);
  const real = client.reportMail;
  let away = 0;
  client.reportMail = (...args) => {
    // The board is away until the day after, when the chosen time has come again and the email counts as lost.
    if (++away > 5) return real(...args);
    if (away === 5) sql(`UPDATE project_loops SET mail = json_set(mail, '$."${ME}".lease.until', '2020-01-01T00:00:00.000Z') WHERE project_id = ?`, idOf(key)), over(key, day(1));
    throw new Error('fetch failed');
  };
  const sent = [];
  const running = sendUpdates(opts, client, () => {}, { pause: 5, today: () => (away > 4 ? clock('09:00') : new Date(clock('09:00') - 24 * HOUR)), send: async (_, mail) => sent.push(mail.text.split('\n')[0]) });
  const until = Date.now() + 10_000;
  while (sent.length < 2 && Date.now() < until) await new Promise((r) => setTimeout(r, 5));
  stop.abort();
  await running;
  assert.equal(sent.length, 2);
  assert.ok(sent.every((l) => !/ to /.test(l)), `each day by itself: ${sent.join(' | ')}`);
});

test('an email that nobody confirmed is not sent again when the board forgets it, and a stop ends the round', async () => {
  let count = 0;
  const unsure = await against(() => ({ mails: [letter('APP', day(1))] }), { send: async () => { count++; throw new MailError("It didn't confirm it", 'unsure'); } });
  assert.equal(count, 1);
  assert.ok(unsure.told.length > 1 && unsure.told.every(([, r]) => r.why === 'unsure'));

  const stop = new AbortController();
  const file = path.join(dir, 'stops.json');
  saveMail(file, { boards: ['http://board'], id: ME, to: 'ann@example.org', ...ACCOUNT, port: 465, at: '08:00' });
  const sent = [];
  const client = { look: async () => ({ keys: ['APP', 'WEB'] }), claimMails: async () => ({ mails: [letter('APP', day(1)), letter('WEB', day(1))] }), reportMail: async () => {} };
  await sendUpdates({ url: 'http://board', mailFile: file, signal: stop.signal }, client, () => {}, { pause: 1, today: () => clock('09:00'), send: async (_, m) => (sent.push(m.subject), stop.abort()) });
  assert.deepEqual(sent, ['APP: 1 change']);
});

test('a runner that is started next to an agent finds the account, though the agents are not told where it is', { skip: noOpenssl, timeout: 60_000 }, async () => {
  const key = await lead();
  since(key, day(2));
  over(key, day(2));
  const server = await smtp();
  const file = path.join(dir, `${key}-elsewhere.json`);
  saveMail(file, { boards: [s.base], id: ME, to: 'ann@example.org', ...ACCOUNT, port: server.port, at: '08:00', ca: cert.ca });
  process.env.KANBAN_MAIL_FILE = file;
  const { pid, log } = startJobRunner({ project: key, url: s.base });
  delete process.env.KANBAN_MAIL_FILE;
  try {
    const until = Date.now() + 20_000;
    while (Date.now() < until && !(server.mails.length && (await mailState(key)).sent)) await new Promise((r) => setTimeout(r, 20));
  } finally {
    process.kill(pid);
    fs.rmSync(log, { force: true });
  }
  assert.equal(server.mails.length, 1, 'the runner sent it');

  const secret = { KANBAN_RUNNER_KEY: 'k', KANBAN_RUNNER_TOKEN: 't', KANBAN_GITHUB_TOKEN: 'h', KANBAN_GITLAB_TOKEN: 'l', KANBAN_MAIL_FILE: file };
  const from = { ...secret, KANBAN_TOKEN_ANN: 'a', PATH: 'p' };
  assert.deepEqual(agentEnv({ KANBAN_API_KEY: 'b' }, from), { PATH: 'p', KANBAN_API_KEY: 'b' });
  assert.deepEqual(runnerEnv({ KANBAN_API_KEY: 'b' }, from), { ...secret, PATH: 'p', KANBAN_API_KEY: 'b' }, 'and no token of an agent');
});

test('an answer that the board refuses for good holds up nothing', { timeout: 30_000 }, async () => {
  const out = await against((i) => ({ mails: i === 1 ? [letter('APP', day(2))] : [] }), { send: async () => {}, report: async () => { throw Object.assign(new Error('No email of yours has that id'), { status: 404 }); } });
  assert.deepEqual([out.told.length, out.asked], [1, 7]);
  const never = await against((i) => ({ mails: i === 1 ? [letter('APP', day(2))] : [] }), { send: async () => {}, report: async () => { throw Object.assign(new Error('problem is too long'), { status: 400 }); } });
  assert.deepEqual([never.told.length, never.asked], [1, 7]);
  for (const status of [undefined, 401, 403, 429, 500, 502]) {
    const away = await against((i) => ({ mails: i === 1 ? [letter('APP', day(2))] : [] }), { send: async () => {}, report: async (id, r, times) => { if (times < 4) throw Object.assign(new Error('Not now'), { status }); } });
    assert.deepEqual([away.told.length, away.told.every(([id]) => id === `APP-${day(2)}`)], [4, true], `${status} can pass`);
  }
});

test('a board that the account was not set up for gets nothing sent, and a broken file stops only the emails', async () => {
  const key = await lead();
  over(key, day(1));
  let looks = 0;
  const send = async () => assert.fail('it was sent');
  await mailing(key, { port: 465, boards: ['http://localhost:1'] }, { send, until: () => looks++ > 5 });
  assert.equal(await mailState(key), null);
  fs.writeFileSync(path.join(dir, `${key}.json`), '{"to": 1}');
  assert.match((await mailing(key, null, { send, until: (l) => l.length }))[0], /"to" is missing or wrong/);
});

// ------------------------------------------------------------------ setting it up

test('setting it up asks, tries it with a first email, and saves the login where only this user can read it', { skip: noOpenssl }, async () => {
  const files = { env: path.join(dir, 'x.env'), data: path.join(dir, 'data') };
  const file = path.join(files.data, 'mail.json');
  const sent = [];
  const said = [];
  const run = (answers, hidden, send = async (account, mail) => sent.push({ account, mail })) => {
    const asked = [];
    return email('on', { say: (l) => said.push(l), ask: async (q) => (asked.push(q), answers.shift() ?? ''), askHidden: async (q) => (asked.push(q), hidden), files, env: {}, send }).then(() => asked);
  };
  const asked = await run(['not an address', 'ann@gmail.com', '', '7:30'], 'abcd efgh ijkl mnop');
  assert.match(said.join('\n'), /isn't an email address[\s\S]*myaccount\.google\.com\/apppasswords[\s\S]*Your normal password doesn't work here[\s\S]*Sending a first one to ann@gmail\.com[\s\S]*each day at 07:30/);
  assert.equal(asked.length, 5);
  assert.deepEqual([sent[0].account.host, sent[0].account.port, sent[0].account.password, sent[0].mail.to], ['smtp.gmail.com', 465, 'abcdefghijklmnop', 'ann@gmail.com']);
  assert.doesNotMatch(said.join('\n'), /abcd/);
  assert.equal(fs.statSync(file).mode & 0o077, 0);
  assert.equal(readMail(file).at, '07:30');
  const { id } = readMail(file);
  await run(['ann@gmail.com', '', '08:30'], 'y');
  assert.equal(readMail(file).id, id, 'the same person goes on where they were');

  // A failed try changes nothing.
  const before = fs.readFileSync(file, 'utf8');
  await assert.rejects(run(['ann@icloud.com', '', ''], 'x', async () => { throw new Error("The mail server didn't accept the login: 535"); }), /535\. Nothing was saved/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);

  // Microsoft refuses passwords, so another account has to send. A server that isn't known is asked for.
  await run(['ann@outlook.com', '', 'ann@example.com', 'mail.example.com:587', '', ''], 'x');
  assert.match(said.join('\n'), /Microsoft no longer lets programs log in/);
  assert.deepEqual(((a) => [a.to, a.from, a.host, a.port, a.at])(readMail(file)), ['ann@outlook.com', 'ann@example.com', 'mail.example.com', 587, '08:00']);

  const status = [];
  await leadStatus({ say: (l) => status.push(l), files, env: {} });
  assert.match(status.join('\n'), /The daily update goes to ann@outlook\.com at 08:00/);
  assert.notEqual(readMail(file).id, id, 'and somebody else starts anew');
  addBoard(file, 'http://localhost:9');
  addBoard(file, s.base);
  assert.ok(readMail(file).boards.includes('http://localhost:9'));
  const key = await lead();
  await claim(key, { receiver: readMail(file).id });
  assert.equal((await mailStates(key)).length, 1);
  await email('off', { say: (l) => said.push(l), files, env: {} });
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(await mailStates(key), [], 'the board hears of it');
  await assert.rejects(email('on', { say: () => {}, files, env: {} }), /run it in a terminal/);
});

test('the setup keeps the account where the runner looks for it', async () => {
  const [data, own, listed] = ['data-2', 'own.json', 'listed.json'].map((f) => path.join(dir, f));
  const files = { env: path.join(dir, 'listed.env'), data };
  const set = async (env) => email('on', { say: () => {}, ask: async (q) => (/Where/.test(q) ? 'ann@gmail.com' : ''), askHidden: async () => 'x', files, env, send: async () => {} });
  fs.writeFileSync(files.env, `KANBAN_MAIL_FILE=${listed}\n`);
  await set({});
  await set({ KANBAN_MAIL_FILE: own });
  assert.deepEqual([listed, own, path.join(data, 'mail.json')].map((f) => fs.existsSync(f)), [true, true, false]);
  const status = [];
  saveMail(own, { ...readMail(own), to: 'own@example.org' });
  for (const env of [{}, { KANBAN_MAIL_FILE: own }]) await leadStatus({ say: (l) => status.push(l), files, env });
  assert.deepEqual(status.filter((l) => /goes to/.test(l)).map((l) => /goes to (\S+)/.exec(l)[1]), ['ann@gmail.com', 'own@example.org']);
  await email('off', { say: () => {}, files, env: {} });
  assert.deepEqual([listed, own].map((f) => fs.existsSync(f)), [false, true]);
});

test('a file that others can read is closed to them, and code that agents wrote is not told where it is', () => {
  const file = path.join(dir, 'open.json');
  fs.writeFileSync(file, JSON.stringify({ boards: [], to: 'a@b.cd', ...ACCOUNT, port: 465, at: '8:00' }), { mode: 0o644 });
  assert.equal(readMail(file).at, '08:00');
  assert.equal(fs.statSync(file).mode & 0o077, 0);
  // Also one that has its id, and isn't written again for that.
  fs.chmodSync(file, 0o644);
  assert.equal(readMail(file).at, '08:00');
  assert.equal(fs.statSync(file).mode & 0o077, 0);
  for (const of of [childEnv, (env) => agentEnv({}, env), (env) => apartEnv({}, env)]) assert.equal('KANBAN_MAIL_FILE' in of({ KANBAN_MAIL_FILE: file, PATH: 'x' }), false);
  // The runner and the setup look in the same place.
  assert.equal(parseRunnerArgs([], {}, { KANBAN_MAIL_FILE: file }).mailFile, file);
  assert.deepEqual(['8:00', '23:59', '24:00', '8', '8:60'].map((t) => timeOf(t) ?? null), ['08:00', '23:59', null, null, null]);
  assert.equal(serverOf('a@ME.com').host, 'smtp.mail.me.com');
  assert.equal(serverOf('a@example.com'), null);
});

test('the whole update is in the email, as text and as a page, with the words of others as words', () => {
  const update = { project: 'APP', name: 'Water <log>', day: '2026-12-23', headline: '1 change in Water <log> is finished. 1 bet helped.', short: '1 change is finished', used: { minutes: 61, tokens: 0, cost_usd: 0 }, sections: [{ id: 'changed', title: 'What changed', more: 2, items: [{ text: '<script>x</script> It didn\'t help.', bad: true, refs: [{ label: 'APP-2', task: 'APP-2' }, { label: 'example.com', url: 'https://example.com/a' }, { label: 'bad', url: 'javascript:x' }, { label: 'Lead view', view: 'lead' }] }] }] };
  const here = mailOf(update, { base: 'http://localhost:8080' });
  assert.equal(here.subject, 'Water <log>: 1 change is finished');
  assert.doesNotMatch(here.text + here.html, /Lead view[\]<]/, 'no name of a place that it cannot lead to');
  for (const part of [here.text, here.html]) {
    for (const words of ['Wednesday, December 23, 2026', 'APP-2', 'https://example.com/a', 'And 2 more', 'open the Lead view', 'npm run lead -- --email off']) assert.ok(part.includes(words), words);
    assert.doesNotMatch(part, /localhost/);
  }
  assert.doesNotMatch(here.html, /<script|<style|<img|javascript:/i);
  const away = mailOf(update, { base: 'https://board.example.com' });
  assert.match(away.html, /href="https:\/\/board\.example\.com\/#\/APP-2"/);
  assert.match(away.text, /APP-2: https:\/\/board\.example\.com\/#\/APP-2/);
});
