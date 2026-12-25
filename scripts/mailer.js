// Sends the lead's daily update by email (KB-113), from this machine and through a person's own account. The board says what is due
// (src/mails.js). The address and the login are in data/mail.json here, only for this user to read. They are never sent to the board, and no
// agent is given them.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { writeJson } from './files.js';
import { MailError, isAddress, sendMail } from './smtp.js';

const LOOK_MS = 60_000;
const MINUTE = 60_000;
// What this machine allows, whatever a board hands out, so that one that is wrong or lies can't use the person's account for a flood: so many
// tries in an hour, sent or not, and none sooner than this after one that failed. Mail accounts allow a few hundred a day.
const HOUR = 60 * MINUTE;
const MOST = 20;
const REST_MS = { login: 180 * MINUTE, other: 4 * MINUTE };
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
// When a time of day last came, here.
export function lastTime(at, now = new Date()) {
  const [h, m] = at.split(':').map(Number);
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m);
  return today <= now ? today : new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, h, m);
}

// {boards, id, to, from, user, password, host, port, at, ca?}, or null if there is none. Throws if it can't be used.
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
  const wrong = !isAddress(mail.to) ? 'to' : !isAddress(mail.from) ? 'from' : typeof mail.host !== 'string' || !mail.host ? 'host' : !Number.isInteger(mail.port) ? 'port' : typeof mail.password !== 'string' || !mail.password ? 'password' : !timeOf(mail.at) ? 'at' : !Array.isArray(mail.boards) ? 'boards' : null;
  if (wrong) throw new Error(`${file}: "${wrong}" is missing or wrong`);
  // Who gets it, in words that say nothing about them: all that the board learns.
  if (!/^[A-Za-z0-9-]{16,64}$/.test(mail.id ?? '')) {
    mail.id = crypto.randomUUID();
    saveMail(file, mail);
  }
  const { mode, mtimeMs } = fs.statSync(file);
  if (mode & 0o077) fs.chmodSync(file, 0o600);
  return { ...mail, user: mail.user || mail.from, at: timeOf(mail.at), changed: String(mtimeMs) };
}
export function saveMail(file, mail) {
  writeJson(file, mail, { mode: 0o600 });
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
function caOf(file) {
  if (!file) return undefined;
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new MailError(`The certificate file for the mail server can't be read (${err.code})`, 'tls');
  }
}

// Only what was asked for. The rest of the letter is words, which can't be anything else in a mail (messageOf).
const isLetter = (mail, projects) =>
  projects.includes(mail?.project) && /^[A-Z][A-Z0-9]{1,9}$/.test(mail.project) && /^\d{4}-\d\d-\d\d$/.test(mail.day) && [mail.id, mail.subject, mail.text, mail.html].every((v) => typeof v === 'string');

// Sends what is due, until told to stop (opts.signal). opts.mailFile says where the account is, and is read again each time.
export async function sendUpdates(opts, client, log, { send = sendMail, pause = LOOK_MS, today = () => new Date(), clock = Date.now } = {}) {
  const went = new Map(); // by receiver and project: {due, day, result} of the last email that went out
  const rests = new Map(); // by project, or 'login' for the account: {account, until, result}, after a failure
  let tries = []; // when, in the last hour
  const untold = new Map(); // by the email's id: what came of it, until the board has heard it
  let said = '';
  const say = (words) => {
    const line = words.replace(/[\x00-\x1f\x7f]+/g, ' ');
    if (line && line !== said) log(line);
    said = line;
  };
  // Before anything else is asked for: a board that hasn't heard of an email would put its day into the next one too.
  const tell = async () => {
    for (const [id, result] of untold) {
      await client.reportMail(id, result).catch((err) => {
        // It was handed out again since, or is done, and saying so once more changes nothing. Whatever else is wrong can pass.
        if (![400, 404].includes(err.status)) throw err;
      });
      untold.delete(id);
    }
  };
  // What came of it, or null if it isn't tried now.
  const deliver = async (account, mail, due) => {
    const key = `${account.id} ${mail.project}`;
    const last = went.get(key);
    // The board forgot that it went out, for example since it was put back to an earlier copy. Another day has to wait for the next time.
    if (last?.due === due) return last.day === mail.day ? last.result : null;
    for (const what of ['login', mail.project]) {
      const rest = rests.get(what);
      if (rest?.account === account.changed && clock() < rest.until) return what === 'login' ? rest.result : null;
    }
    tries = tries.filter((at) => clock() - at < HOUR);
    if (tries.length >= MOST) return void say(`${MOST} emails in an hour are enough for one account. The other projects follow later`);
    tries.push(clock());
    let result = { sent: true };
    try {
      await send(account, letterFrom(account, mail, opts.url), { ca: caOf(account.ca) });
    } catch (err) {
      // Only what the mail side put in words itself. Another error could quote anything, also the login.
      result = err instanceof MailError ? { problem: err.message, why: err.why } : { problem: `Something is wrong in the program that sends it (${err.code ?? err.name})`, why: 'away' };
    }
    if (result.sent || result.why === 'unsure') went.set(key, { due, day: mail.day, result });
    else rests.set(result.why === 'login' ? 'login' : mail.project, { account: account.changed, until: clock() + (REST_MS[result.why] ?? REST_MS.other), result });
    return result;
  };
  while (!opts.signal?.aborted) {
    try {
      const account = readMail(opts.mailFile);
      if (account?.boards.includes(opts.url)) {
        await tell();
        const projects = opts.projects?.length ? opts.projects : (await client.look()).keys;
        const due = lastTime(account.at, today()).toISOString();
        const { mails, full = [] } = await client.claimMails({ projects, receiver: account.id, at: account.at, due_at: due, account: account.changed });
        if (full.length) say(`${full.join(', ')}: as many people as can be get its updates by email already, so yours stay on the board`);
        for (const mail of mails) {
          if (opts.signal?.aborted) return;
          if (!isLetter(mail, projects)) {
            say("The board handed out an email that nobody asked it for. It wasn't sent");
            continue;
          }
          const result = await deliver(account, mail, due);
          if (!result) continue;
          untold.set(mail.id, result);
          await tell();
          say(result.sent ? `${mail.project}: sent the update of ${mail.day} by email` : `${mail.project}: ${result.why === 'unsure' ? 'sent the update by email, but nobody confirmed it' : "couldn't send the update by email"}: ${result.problem}`);
        }
      }
    } catch (err) {
      if (opts.signal?.aborted) return;
      if (err.status === 404 && /^No route/.test(err.message)) say("This board can't hand out emails yet. It has to be updated for that");
      // That it can't be reached is said by the side that does the jobs.
      else if (err.status || !/fetch failed|HTTP 5/.test(err.message)) say(`Email: ${err.message}`);
    }
    await sleep(pause, undefined, { signal: opts.signal }).catch(() => {});
  }
}

// ------------------------------------------------------------------ setting it up

export class NotSetUp extends Error {}

// Asks for the account, tries it with a first email, and only then saves it. ask(question), askHidden(question). first: {subject, text, html}.
export async function setUpMail({ file, boards, was = null, ask, askHidden, say, first, send = sendMail, ca = '' }) {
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
  if (known) say(`${known.how}. Your normal password doesn't work here, and shouldn't be typed here. Whoever has an app password can read your mail too, not only send. You can take it back at any time.`);
  const password = (await askHidden('App password (it isn’t shown): ')).trim();
  if (!password) throw new NotSetUp('Nothing was saved.');
  const at = await wanted('When should it arrive? It tells about the day before. [08:00] ', (t) => timeOf(t || '08:00'), 'A time like 07:30, please.');
  // The same person goes on where they were. Somebody else starts anew.
  const id = was?.to === to ? was.id : crypto.randomUUID();
  const account = { id, boards, to, from, user, password: host === 'smtp.gmail.com' ? password.replace(/\s/g, '') : password, host, port, at, ...(ca && { ca }) };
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
