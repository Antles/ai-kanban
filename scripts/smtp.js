// Sends one email through a person's own account (KB-113). Node has no SMTP client and this project adds no packages, so this is a small
// one that does only that: over TLS or not at all, with the server's certificate checked, and with a login.
import net from 'node:net';
import tls from 'node:tls';

const STEP_MS = 30_000;
// Once it has the whole mail, a server may take its time to look through it (RFC 5321, 4.5.3.2.6). Asking again sooner makes a second copy.
const LAST_MS = 10 * 60_000;
const MAX_REPLY = 64 * 1024;
// Plain addresses only. No spaces, brackets or line breaks, so that nothing can be added to a command or a header.
export const isAddress = (s) => /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9.-]{0,252}[A-Za-z0-9])?$/.test(String(s ?? '')) && !String(s).includes('..');

// why: "login" (the password is refused), "tls", "refused" (the server won't take it), "away" (try again later) or "unsure" (it has the mail, and
// didn't say what became of it).
export class MailError extends Error {
  constructor(message, why) {
    super(message);
    this.why = why;
  }
}

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
const lines76 = (s) => b64(s).replace(/.{76}/g, '$&\r\n');
// A header in plain ASCII, with other letters encoded in pieces that are short enough and never cut through one.
export function headerText(words) {
  const flat = String(words).replace(/[\r\n\t]+/g, ' ').trim();
  if (/^[\x20-\x7e]*$/.test(flat) && !flat.includes('=?') && flat.length < 70) return flat;
  const pieces = [''];
  for (const letter of flat) {
    if (Buffer.byteLength(pieces.at(-1) + letter) > 42) pieces.push('');
    pieces[pieces.length - 1] += letter;
  }
  return pieces.map((p) => `=?UTF-8?B?${b64(p)}?=`).join('\r\n ');
}

export function messageOf({ from, to, name, subject, text, html, id, date = new Date() }) {
  if (!/^[A-Za-z0-9.-]{1,200}$/.test(id)) throw new MailError("That isn't an id for an email", 'refused');
  const edge = `part-${id.replace(/[^A-Za-z0-9]/g, '').slice(0, 40)}`;
  const part = (type, body) => `--${edge}\r\nContent-Type: ${type}; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${lines76(body)}\r\n`;
  return [
    `From: ${headerText(name)} <${from}>`,
    `To: <${to}>`,
    `Subject: ${headerText(subject)}`,
    `Date: ${date.toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${id}@${from.split('@')[1]}>`,
    'MIME-Version: 1.0',
    'Auto-Submitted: auto-generated',
    `Content-Type: multipart/alternative; boundary="${edge}"`,
    '',
    `${part('text/plain', text)}${part('text/html', html)}--${edge}--`,
  ].join('\r\n');
}

const escaped = (s) => s.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
// Takes the login and the addresses out of what a server says, since that is shown on the board: servers like to repeat them.
function hiderOf({ user = '', password, from }, to = '') {
  const secrets = [`\0${user}\0${password}`, password].flatMap((s) => [b64(s), s]);
  const addresses = [...new Set([to, from, user].filter(Boolean))];
  const names = addresses.map((a) => a.split('@')[0]).filter((n) => n.length > 2);
  const whole = (list, instead) => (words) => list.reduce((all, s) => all.replace(new RegExp(`(?<![A-Za-z0-9])${escaped(s)}(?![A-Za-z0-9])`, 'gi'), instead), words);
  const [hideAddresses, hideNames] = [whole(addresses.flatMap((a) => [a, b64(a)]), '(address)'), whole(names, '(name)')];
  return (words) => hideNames(hideAddresses(secrets.reduce((all, s) => (s ? all.replaceAll(s, '***') : all), words)));
}

// One connection: send(line) and the answers to it.
class Talk {
  constructor(socket, hide, stepMs) {
    this.hide = hide;
    this.stepMs = stepMs;
    this.use(socket);
  }

  use(socket) {
    this.socket = socket;
    this.buffer = '';
    this.failed = null;
    this.waiting = null;
    this.onData = (chunk) => {
      this.buffer += chunk.toString('latin1');
      if (this.buffer.length > MAX_REPLY) this.fail(new MailError('The mail server sent more than makes sense', 'away'));
      this.check();
    };
    socket.on('data', this.onData);
    socket.on('error', (err) => this.fail(asMailError(err)));
    socket.on('close', () => this.fail(new MailError('The mail server closed the connection', 'away')));
  }

  fail(err) {
    this.failed ??= err;
    this.check();
    this.socket.destroy();
  }

  check() {
    if (!this.waiting) return;
    const m = /^(?:\d{3}-[^\n]*\n)*(\d{3})(?: [^\n]*)?\r?\n/.exec(this.buffer);
    const { ok, no } = this.waiting;
    if (m) {
      this.buffer = this.buffer.slice(m[0].length);
      this.waiting = null;
      ok({ code: Number(m[1]), text: m[0].trim() });
    } else if (this.failed) {
      this.waiting = null;
      no(this.failed);
    }
  }

  // The whole answer has to be there in this time: a server can also keep somebody waiting by saying a little now and then.
  answer(ms = this.stepMs) {
    return new Promise((ok, no) => {
      const late = setTimeout(() => this.fail(new MailError("The mail server didn't answer in time", 'away')), ms);
      this.waiting = { ok: (out) => (clearTimeout(late), ok(out)), no: (err) => (clearTimeout(late), no(err)) };
      this.check();
    });
  }

  // Sends a line, and expects one of these codes back.
  async say(line, codes, why = 'refused', ms = this.stepMs) {
    if (line !== null) this.socket.write(`${line}\r\n`);
    const out = await this.answer(ms);
    if (codes.includes(out.code)) return out;
    const said = this.hide(out.text.replace(/\s+/g, ' ')).slice(0, 300);
    throw new MailError(`${why === 'login' ? "The mail server didn't accept the login" : "The mail server wouldn't take it"}: ${said}`, out.code >= 400 && out.code < 500 ? 'away' : why);
  }

  // The same connection, encrypted from here on. What came in before that is thrown away: somebody in between could have put it there.
  async encrypt(options) {
    this.socket.removeAllListeners('data');
    this.socket.removeAllListeners('close');
    const secure = tls.connect({ ...options, socket: this.socket });
    await secured(secure, this.stepMs);
    this.use(secure);
  }
}

const CERTIFICATE = /CERT|SELF_SIGNED|UNABLE_TO|ALTNAME|HOSTNAME/i;
function asMailError(err) {
  if (err instanceof MailError) return err;
  if (CERTIFICATE.test(err.code ?? '')) return new MailError(`The mail server's certificate can't be trusted (${err.code}), so nothing was sent`, 'tls');
  if (/^ERR_SSL|EPROTO/.test(err.code ?? '')) return new MailError(`No encrypted connection to the mail server (${err.code}), so nothing was sent. Is it the right port?`, 'tls');
  return new MailError(`Can't reach the mail server (${err.code ?? err.message})`, 'away');
}
const secured = (socket, stepMs) =>
  new Promise((ok, no) => {
    const late = setTimeout(() => socket.destroy(new MailError("The mail server didn't answer in time", 'away')), stepMs);
    socket.once('secureConnect', () => (clearTimeout(late), ok()));
    socket.once('error', (err) => (clearTimeout(late), no(asMailError(err))));
    socket.once('close', () => (clearTimeout(late), no(new MailError('The mail server closed the connection', 'away'))));
  });

// account: {host, port, user, password, from, tls?}. On port 465 it is encrypted from the start, elsewhere after STARTTLS; tls: "implicit" or
// "starttls" says it when a server has another port. mail: what messageOf takes, or null to try the login only. ca: a company's own certificate
// authority (PEM). The certificate is always checked.
export async function sendMail(account, mail, { ca, stepMs = STEP_MS, lastMs = LAST_MS } = {}) {
  const { host, port, user, password, from } = account;
  if (!isAddress(from) || (mail && !isAddress(mail.to))) throw new MailError("That isn't an email address", 'refused');
  const hide = hiderOf(account, mail?.to);
  const options = { host, ...(!net.isIP(host) && { servername: host }), minVersion: 'TLSv1.2', rejectUnauthorized: true, ...(ca && { ca: [...tls.rootCertificates, ca] }) };
  const me = 'EHLO localhost'; // The name of this machine is nobody's business.
  let socket;
  let talk;
  try {
    if (account.tls ? account.tls === 'implicit' : port === 465) {
      socket = tls.connect({ ...options, port });
      await secured(socket, stepMs);
      talk = new Talk(socket, hide, stepMs);
      await talk.say(null, [220]);
    } else {
      socket = net.connect({ host, port });
      talk = new Talk(socket, hide, stepMs);
      await talk.say(null, [220]);
      const { text } = await talk.say(me, [250]);
      if (!/^250[ -]STARTTLS\s*$/im.test(text)) throw new MailError("The mail server doesn't offer encryption, so nothing was sent", 'tls');
      await talk.say('STARTTLS', [220], 'tls');
      await talk.encrypt(options);
    }
    if (!talk.socket.encrypted || !talk.socket.authorized) throw new MailError('The connection is not encrypted, so nothing was sent', 'tls');
    const { text } = await talk.say(me, [250]);
    const ways = /^250[ -]AUTH[ =](.*)$/im.exec(text)?.[1].toUpperCase().split(/\s+/) ?? [];
    if (ways.includes('PLAIN')) await talk.say(`AUTH PLAIN ${b64(`\0${user}\0${password}`)}`, [235], 'login');
    else if (ways.includes('LOGIN')) {
      await talk.say('AUTH LOGIN', [334], 'login');
      await talk.say(b64(user), [334], 'login');
      await talk.say(b64(password), [235], 'login');
    } else throw new MailError(`The mail server takes no password${ways.length ? ` (only ${ways.join(', ').slice(0, 100)})` : ''}`, 'login');
    if (mail) {
      await talk.say(`MAIL FROM:<${from}>`, [250]);
      await talk.say(`RCPT TO:<${mail.to}>`, [250, 251]);
      await talk.say('DATA', [354]);
      // Everything but the headers is base64, so no line of it can begin with a dot.
      const said = talk.say(`${messageOf({ ...mail, from }).replace(/^\./gm, '..')}\r\n.`, [250], 'refused', lastMs);
      await said.catch((err) => {
        throw talk.failed ? new MailError("The mail server has the email, but didn't confirm it", 'unsure') : err;
      });
    }
    talk.socket.write('QUIT\r\n');
  } catch (err) {
    const known = asMailError(err);
    known.message = hide(known.message);
    throw known;
  } finally {
    socket?.destroy();
    talk?.socket.destroy();
  }
}
