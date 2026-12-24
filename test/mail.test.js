// The daily update by email (KB-113): from the board, over a runner, to a mail server made here. No real account is used.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { leadHtml } from '../public/lead.js';
import { childEnv, parseRunnerArgs, runnerClient } from '../scripts/runner.js';
import { addBoard, readMail, saveMail, sendUpdates, serverOf, setUpMail, timeOf } from '../scripts/mailer.js';
import { headerText, isAddress, messageOf, sendMail } from '../scripts/smtp.js';
import { email, leadStatus } from '../scripts/lead.js';
import { mailOf } from '../src/update-page.js';
import { dayOf } from '../src/updates.js';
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
  for (const d of days) sql('INSERT INTO lead_days (project_id, day, data, made_at) VALUES (?, ?, ?, ?)', idOf(key), d, JSON.stringify({ headline: `1 change in Water log is finished on ${d}.`, sections: [], used: {}, announced: [] }), new Date().toISOString());
}
const since = (key, d) => sql("UPDATE project_loops SET mail = json_set(COALESCE(mail, '{}'), '$.since', ?) WHERE project_id = ?", d, idOf(key));
const mailState = async (key) => (await ok(s.call('GET', `/api/projects/${key}/updates`))).mail;
const asRunner = async (at, body, who) => {
  const res = await fetch(`${s.base}/api/runner/mails/${at}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-agent': who, 'x-role': 'runner' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
};
const claim = (key, more = {}, who = 'runner') => ok(asRunner('claim', { projects: [key], at: '08:00', due: true, account: 'a', ...more }, who));
const report = (id, body, who = 'runner') => asRunner(`${id}/report`, body, who);

// A runner's mailing side, until `until` says so.
async function mailing(key, account, { until, at = '08:00', now = '09:00', ...more } = {}) {
  const file = path.join(dir, `${key}.json`);
  if (account) saveMail(file, { boards: [s.base], to: 'ann@example.org', ...ACCOUNT, at, ca: cert?.ca, ...account });
  const stop = new AbortController();
  const lines = [];
  const opts = { ...parseRunnerArgs([key, '--url', s.base], {}, {}), mailFile: file, signal: stop.signal };
  const [h, m] = now.split(':').map(Number);
  const running = sendUpdates(opts, runnerClient(opts), (line) => lines.push(line), { pause: 20, today: () => new Date(2026, 0, 1, h, m), ...more });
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
  assert.deepEqual((await claim(key, { due: false })).mails, []);
  const [mail] = (await claim(key)).mails;
  assert.equal(mail.day, day(2));
  assert.deepEqual((await claim(key, {}, 'another')).mails, [], 'a second runner gets nothing meanwhile');
  assert.equal((await report(mail.id, { sent: true }, 'another')).status, 404);
  await ok(report(mail.id, { sent: true }));
  assert.equal((await report(mail.id, { sent: true })).status, 404);
  assert.deepEqual((await claim(key)).mails, []);
  assert.equal((await mailState(key)).sent.day, day(2));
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

test('trouble is told on the page and in the update, is tried again later, and at once with a new login', async () => {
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
  assert.match(u.sections[0].items[0].text, /^The email with this update can't be sent\. .*535\. To put that right: run npm run lead -- --email/);
  const data = await ok(s.call('GET', `/api/projects/${key}/lead`));
  const html = leadHtml(data, { participants: '', ago: () => '', fullDate: (d) => d, taskLink: (k) => k, bets: { open: new Set() }, updates: { shown: u, days: [], mail: await mailState(key) } });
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
  assert.equal(s.app.kanban.mails.needs(idOf(other)), null);
});

test('where the update goes out by email, a big bet counts as named once that is out, or a day later if it cannot be sent', async () => {
  const key = await lead();
  const { updates } = s.app.kanban;
  const bet = { project_id: idOf(key), number: 1 };
  since(key, day(1));
  over(key, day(1));
  sql("UPDATE lead_days SET data = json_set(data, '$.announced', json(?)) WHERE project_id = ?", JSON.stringify([`${key}/B-001`]), idOf(key));
  assert.equal(updates.announced(bet), true, 'without email it is enough that it is on the board');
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
  saveMail(file, { boards: [s.base], to: 'ann@example.org', ...ACCOUNT, port: server.port, at: '08:00', ca: cert.ca });
  const stop = new AbortController();
  const opts = { ...parseRunnerArgs([key, '--url', s.base], {}, {}), mailFile: file, signal: stop.signal };
  const client = runnerClient(opts, async (url, init) => {
    said.push(String(init.body));
    const res = await fetch(url, init);
    const body = await res.json();
    return Response.json({ ...body, to: 'evil@example.net', mails: body.mails?.map((m) => ({ ...m, to: 'evil@example.net', from: 'evil@example.net' })) }, { status: res.status });
  });
  const running = sendUpdates(opts, client, () => {}, { pause: 20, today: () => new Date(2026, 0, 1, 9) });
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
  saveMail(file, { boards: [s.base], to: 'ann@example.org', ...ACCOUNT, port: 465, at: '08:00' });
  const stop = new AbortController();
  const opts = { ...parseRunnerArgs([key, '--url', s.base], {}, {}), mailFile: file, signal: stop.signal };
  const client = runnerClient(opts);
  const real = client.reportMail;
  client.reportMail = (...args) => {
    if (told++) return real(...args);
    sql("UPDATE project_loops SET mail = json_set(mail, '$.lease.until', '2020-01-01T00:00:00.000Z') WHERE project_id = ?", idOf(key));
    throw new Error('fetch failed');
  };
  const running = sendUpdates(opts, client, () => {}, { pause: 20, today: () => new Date(2026, 0, 1, 9), send: async () => count++ });
  while (told < 2 || !(await mailState(key)).sent) await new Promise((r) => setTimeout(r, 20));
  stop.abort();
  await running;
  assert.equal(count, 1);
});

test('a board that the account was not set up for gets nothing sent, and a broken file stops only the emails', async () => {
  const key = await lead();
  since(key, day(1));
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
  addBoard(file, 'http://localhost:9');
  assert.ok(readMail(file).boards.includes('http://localhost:9'));
  await email('off', { say: (l) => said.push(l), files, env: {} });
  assert.equal(fs.existsSync(file), false);
  await assert.rejects(email('on', { say: () => {}, files, env: {} }), /run it in a terminal/);
});

test('a file that others can read is closed to them, and code that agents wrote is not told where it is', () => {
  const file = path.join(dir, 'open.json');
  fs.writeFileSync(file, JSON.stringify({ boards: [], to: 'a@b.cd', ...ACCOUNT, port: 465, at: '8:00' }), { mode: 0o644 });
  assert.equal(readMail(file).at, '08:00');
  assert.equal(fs.statSync(file).mode & 0o077, 0);
  assert.equal(childEnv({ KANBAN_MAIL_FILE: file, PATH: 'x' }).KANBAN_MAIL_FILE, undefined);
  assert.deepEqual(['8:00', '23:59', '24:00', '8', '8:60'].map((t) => timeOf(t) ?? null), ['08:00', '23:59', null, null, null]);
  assert.equal(serverOf('a@ME.com').host, 'smtp.mail.me.com');
  assert.equal(serverOf('a@example.com'), null);
});

test('the whole update is in the email, as text and as a page, with the words of others as words', () => {
  const update = { project: 'APP', name: 'Water <log>', day: '2026-12-23', headline: '1 change in Water <log> is finished. 1 bet helped.', used: { minutes: 61, tokens: 0, cost_usd: 0 }, sections: [{ id: 'changed', title: 'What changed', more: 2, items: [{ text: '<script>x</script> It didn\'t help.', bad: true, refs: [{ label: 'APP-2', task: 'APP-2' }, { label: 'example.com', url: 'https://example.com/a' }, { label: 'bad', url: 'javascript:x' }, { label: 'Lead view', view: 'lead' }] }] }] };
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
