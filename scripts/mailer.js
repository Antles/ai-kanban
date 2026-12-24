// Sends the lead's daily update by email (KB-113), from this machine and through a person's own account. The board says what is due
// (src/mails.js). The address and the login are in data/mail.json here, only for this user to read. They are never sent to the board, and no
// agent is given them.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { MailError, isAddress, sendMail } from './smtp.js';

const LOOK_MS = 60_000;
const APP_PASSWORDS = {
  google: 'Make an app password at https://myaccount.google.com/apppasswords (your account needs 2-Step Verification for that)',
  apple: 'Make an app-specific password at https://account.apple.com, under Sign-In and Security',
  yahoo: 'Make an app password in your Yahoo account, under Security',
  fastmail: 'Make an app password in Fastmail, under Settings, Privacy & Security (the cheapest plan has none)',
};
const SERVERS = [
  [/^(gmail|googlemail)\.com$/, { host: 'smtp.gmail.com', port: 465, how: APP_PASSWORDS.google }],
  [/^(icloud|me|mac)\.com$/, { host: 'smtp.mail.me.com', port: 587, how: APP_PASSWORDS.apple }],
  [/^(yahoo\.[a-z.]+|ymail\.com)$/, { host: 'smtp.mail.yahoo.com', port: 465, how: APP_PASSWORDS.yahoo }],
  [/^fastmail\.(com|fm)$/, { host: 'smtp.fastmail.com', port: 465, how: APP_PASSWORDS.fastmail }],
  [/^(outlook|hotmail|live|msn)\.[a-z.]+$/, { none: "Microsoft no longer lets programs log in to personal accounts with a password. Use another account to send from. The email can still go to this address" }],
];
export const serverOf = (address) => SERVERS.find(([domain]) => domain.test(address.split('@')[1].toLowerCase()))?.[1] ?? null;

const TIME = /^([01]?\d|2[0-3]):([0-5]\d)$/;
export const timeOf = (words) => {
  const [, h, m] = TIME.exec(String(words).trim()) ?? [];
  return h && `${h.padStart(2, '0')}:${m}`;
};
const clock = (at) => `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;

// {boards, to, from, user, password, host, port, at, ca?}, or null if there is none. Throws if it can't be used.
export function readMail(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  let mail;
  try {
    mail = JSON.parse(raw);
  } catch {
    throw new Error(`${file} isn't valid JSON`);
  }
  const wrong = !isAddress(mail.to) ? 'to' : !isAddress(mail.from) ? 'from' : !mail.host ? 'host' : !Number.isInteger(mail.port) ? 'port' : !mail.password ? 'password' : !timeOf(mail.at) ? 'at' : !Array.isArray(mail.boards) ? 'boards' : null;
  if (wrong) throw new Error(`${file}: "${wrong}" is missing or wrong`);
  const { mode, mtimeMs } = fs.statSync(file);
  if (mode & 0o077) fs.chmodSync(file, 0o600);
  return { ...mail, user: mail.user || mail.from, at: timeOf(mail.at), changed: String(mtimeMs) };
}
export function saveMail(file, mail) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fresh = `${file}.${process.pid}`;
  fs.writeFileSync(fresh, `${JSON.stringify(mail, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(fresh, file);
}
// A lead that starts on another board has its updates sent too.
export function addBoard(file, url) {
  const mail = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!mail.boards?.includes(url)) saveMail(file, { ...mail, boards: [...(mail.boards ?? []), url] });
}

const letterFrom = (account, mail, board) => ({
  to: account.to,
  name: 'AI Kanban lead',
  subject: mail.subject,
  text: mail.text,
  html: mail.html,
  // The same for the same update, so that one that is sent twice by accident is shown once.
  id: `ai-kanban.${mail.project}.${mail.day}.${crypto.createHash('sha256').update(`${board} ${account.to}`).digest('hex').slice(0, 12)}`,
});
const caOf = (file) => (file ? fs.readFileSync(file, 'utf8') : undefined);

// Sends what is due, until told to stop (opts.signal). opts.mailFile says where the account is, and is read again each time.
export async function sendUpdates(opts, client, log, { send = sendMail, pause = LOOK_MS, today = () => new Date() } = {}) {
  const sent = new Set();
  let said = '';
  const say = (line) => {
    if (line && line !== said) log(line);
    said = line;
  };
  while (!opts.signal?.aborted) {
    try {
      const account = readMail(opts.mailFile);
      if (account?.boards.includes(opts.url)) {
        const projects = opts.projects?.length ? opts.projects : (await client.look()).keys;
        const { mails } = await client.claimMails({ projects, at: account.at, due: clock(today()) >= account.at, account: account.changed });
        for (const mail of mails) {
          const key = `${mail.project} ${mail.day}`;
          let result = { sent: true };
          try {
            // It went out already, and the board didn't hear of it.
            if (!sent.has(key)) await send(account, letterFrom(account, mail, opts.url), { ca: caOf(account.ca) });
            sent.add(key);
          } catch (err) {
            result = { problem: err.message, why: err instanceof MailError ? err.why : 'away' };
          }
          await client.reportMail(mail.id, result);
          say(result.sent ? `${mail.project}: sent the update of ${mail.day} by email` : `${mail.project}: couldn't send the update by email: ${result.problem}`);
        }
      }
    } catch (err) {
      if (opts.signal?.aborted) return;
      if (err.status === 404 && !/No email of yours/.test(err.message)) return; // A board from before there were emails.
      // The jobs' side says that the board can't be reached.
      if (err.status || !/fetch failed|HTTP 5/.test(err.message)) say(`Email: ${err.message}`);
    }
    await sleep(pause, undefined, { signal: opts.signal }).catch(() => {});
  }
}

// ------------------------------------------------------------------ setting it up

export class NotSetUp extends Error {}

// Asks for the account, tries it with a first email, and only then saves it. ask(question), askHidden(question). first: {subject, text, html}.
export async function setUpMail({ file, boards, ask, askHidden, say, first, send = sendMail, ca = '' }) {
  const wanted = async (question, read, otherwise) => {
    for (let i = 0; i < 3; i++) {
      const got = read((await ask(question)).trim());
      if (got) return got;
      say(otherwise);
    }
    throw new NotSetUp('Nothing was saved. Run this again when you have it.');
  };
  const address = (a) => isAddress(a) && a;
  const to = await wanted('Where should the daily update go? Email address: ', address, "That isn't an email address.");
  const from = await wanted(`From which account is it sent? [${to}] `, (a) => {
    const picked = address(a || to);
    const server = picked && serverOf(picked);
    if (server?.none) return void say(`${server.none}.`);
    return picked;
  }, 'Give the address of an account that can send.');
  const known = serverOf(from);
  const { host, port } = known ?? (await wanted('Its server for sending mail (SMTP), such as smtp.example.com:465: ', (s) => {
    const [, name, number] = /^([A-Za-z0-9.-]+)(?::(\d{1,5}))?$/.exec(s) ?? [];
    return name && { host: name, port: Number(number ?? 465) };
  }, 'Like smtp.example.com:465, with the port at the end.'));
  const user = known ? from : (await ask(`Its user name there: [${from}] `)).trim() || from;
  if (known) say(`${known.how}. Your normal password doesn't work here, and shouldn't be typed here.`);
  const password = (await askHidden('App password (it isn’t shown): ')).trim();
  if (!password) throw new NotSetUp('Nothing was saved.');
  const at = await wanted('When should it arrive? It tells about the day before. [08:00] ', (t) => timeOf(t || '08:00'), 'A time like 07:30, please.');
  const account = { boards, to, from, user, password: host === 'smtp.gmail.com' ? password.replace(/\s/g, '') : password, host, port, at, ...(ca && { ca }) };
  say(`Sending a first one to ${to}…`);
  try {
    await send(account, { to, name: 'AI Kanban lead', ...first, id: `ai-kanban.first.${Date.now()}` }, { ca: caOf(ca) });
  } catch (err) {
    throw new NotSetUp(`${err.message}. Nothing was saved. Try again: npm run lead -- --email`);
  }
  saveMail(file, account);
  say(`It's on its way. From tomorrow, one arrives each day at ${at}, about the day before, if the lead ran on that day.
The login is in ${file}, which only you can read. The board and the agents don't get it. To end the emails: npm run lead -- --email off`);
  return account;
}
