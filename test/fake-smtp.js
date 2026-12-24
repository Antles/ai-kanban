// A mail server to test against, with a certificate of its own made-up authority. It keeps what it gets, and can misbehave.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';

export const noOpenssl = spawnSync('openssl', ['version']).status !== 0 && 'openssl isn’t installed';

// {ca: file, key, cert} for 127.0.0.1, or for another name.
export function certificate(dir, name, san = 'IP:127.0.0.1') {
  const at = (f) => path.join(dir, `${name}-${f}`);
  const ssl = (...args) => execFileSync('openssl', args, { stdio: 'ignore' });
  ssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', `/CN=${name} authority`, '-keyout', at('ca.key'), '-out', at('ca.pem'));
  ssl('req', '-newkey', 'rsa:2048', '-nodes', '-subj', `/CN=${name}`, '-keyout', at('key'), '-out', at('csr'));
  fs.writeFileSync(at('ext'), `subjectAltName=${san}\nbasicConstraints=CA:FALSE\n`);
  ssl('x509', '-req', '-in', at('csr'), '-CA', at('ca.pem'), '-CAkey', at('ca.key'), '-CAcreateserial', '-days', '2', '-extfile', at('ext'), '-out', at('cert'));
  return { ca: at('ca.pem'), key: fs.readFileSync(at('key')), cert: fs.readFileSync(at('cert')) };
}

// refuse: what it says to every receiver. end: "hang" or "close" once it has a mail. slowly: its greeting never comes to an end.
// implicit: encrypted from the first byte, as on port 465. Otherwise with STARTTLS, unless `plain` says that it has none.
export async function fakeSmtp({ key, cert, implicit = false, plain = false, password = 'app-password', ways = 'PLAIN LOGIN', inject = '', refuse = '', end = '', slowly = false }) {
  const seen = { mails: [], lines: [], clear: [], full: false };
  const talk = (socket, secure) => {
    const say = (line) => socket.write(`${line}\r\n`);
    const state = { step: '', mail: null };
    let buffer = '';
    socket.on('error', () => {});
    const onLine = (line) => {
      if (state.step === 'data') {
        if (line !== '.') return void state.mail.lines.push(line.replace(/^\.\./, '.'));
        state.step = '';
        seen.mails.push({ ...state.mail, raw: state.mail.lines.join('\r\n') });
        return end === 'hang' ? null : end === 'close' ? socket.destroy() : say('250 Kept');
      }
      (secure ? seen.lines : seen.clear).push(line);
      const login = (user, given) => (given === password ? say('235 Welcome') : say(`535-5.7.8 Not accepted\r\n535 5.7.8 ${Buffer.from(given).toString('base64')} is wrong for ${user}`));
      if (state.step === 'user') return (state.user = Buffer.from(line, 'base64').toString()), (state.step = 'pass'), say('334 UGFzc3dvcmQ6');
      if (state.step === 'pass') return (state.step = ''), login(state.user, Buffer.from(line, 'base64').toString());
      if (/^EHLO /.test(line)) return say(`250-fake greets you\r\n${secure || plain ? `250-AUTH ${ways}\r\n` : ''}${secure || plain ? '' : '250-STARTTLS\r\n'}250 SIZE 1000000`);
      if (line === 'STARTTLS') {
        socket.removeAllListeners('data');
        socket.write(`220 Go on\r\n${inject}`);
        const inner = new tls.TLSSocket(socket, { isServer: true, key, cert });
        return void talk(inner, true);
      }
      if (/^AUTH PLAIN /.test(line)) return login(...Buffer.from(line.slice(11), 'base64').toString().split('\0').slice(1));
      if (line === 'AUTH LOGIN') return (state.step = 'user'), say('334 VXNlcm5hbWU6');
      const [, from] = /^MAIL FROM:<(.*)>$/.exec(line) ?? [];
      if (from) return (state.mail = { from, to: [], lines: [] }), say('250 OK');
      const [, to] = /^RCPT TO:<(.*)>$/.exec(line) ?? [];
      if (to && refuse) return say(refuse);
      if (to) return seen.full ? say('452 Too many today') : (state.mail.to.push(to), say('250 OK'));
      if (line === 'DATA') return (state.step = 'data'), say('354 Go');
      if (line === 'QUIT') return say('221 Bye'), socket.end();
      return say('500 What?');
    };
    socket.on('data', (chunk) => {
      buffer += chunk;
      for (let i; (i = buffer.indexOf('\r\n')) >= 0; ) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 2);
        onLine(line);
      }
    });
    return say;
  };
  const server = implicit ? tls.createServer({ key, cert }, (socket) => talk(socket, true)('220 fake')) : net.createServer((socket) => {
    const say = talk(socket, false);
    if (!slowly) return say('220 fake');
    const more = setInterval(() => say('220-fake'), 20);
    socket.on('close', () => clearInterval(more));
  });
  server.on('tlsClientError', () => {});
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  return { ...seen, seen, port: server.address().port, close: () => new Promise((ok) => (server.close(ok), server.closeAllConnections?.())) };
}

// What a mail program would show: {headers, text, html}.
export function readRaw(raw) {
  const [head, ...rest] = raw.split('\r\n\r\n');
  const headers = Object.fromEntries(head.replace(/\r\n /g, ' ').split('\r\n').map((l) => [l.slice(0, l.indexOf(':')).toLowerCase(), l.slice(l.indexOf(':') + 2)]));
  const words = (s) => s.replace(/=\?UTF-8\?B\?([^?]*)\?=\s*/g, (all, b) => Buffer.from(b, 'base64').toString());
  const edge = /boundary="([^"]+)"/.exec(headers['content-type'])[1];
  const part = (type) => {
    const body = rest.join('\r\n\r\n').split(`--${edge}`).find((p) => p.includes(`Content-Type: ${type}`));
    return Buffer.from(body.split('\r\n\r\n')[1], 'base64').toString();
  };
  return { headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, words(v)])), text: part('text/plain'), html: part('text/html') };
}
