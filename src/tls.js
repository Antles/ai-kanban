// HTTPS from the board itself, for a server that has a certificate and no web server in front (docs/setup/team-server.md).

import { X509Certificate, createPrivateKey } from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import { createSecureContext } from 'node:tls';
import { BoardError } from './upgrade.js';

const LOOK_EVERY_MS = 60_000;
const SOON_MS = 21 * 24 * 60 * 60 * 1000;

function read(name, file) {
  try {
    return fs.readFileSync(file);
  } catch (err) {
    const user = process.getuid?.();
    const why = { ENOENT: 'there is no such file', EISDIR: 'that is a folder', EACCES: `user ${user}, which the board runs as, may not read it. Give it to that user: chown ${user} <the file>` };
    throw new BoardError(`Can't read ${name} (${file}): ${why[err.code] ?? err.message}`);
  }
}

// The two files, checked against each other: {cert, key, leaf}. Throws a BoardError that says what to fix.
export function readCertificate(files) {
  if (!files.cert || !files.key) throw new BoardError('HTTPS needs both TLS_CERT and TLS_KEY');
  const cert = read('TLS_CERT', files.cert);
  const key = read('TLS_KEY', files.key);
  let leaf;
  let secret;
  try {
    leaf = new X509Certificate(cert);
  } catch {
    throw new BoardError(`TLS_CERT (${files.cert}) is not a certificate in PEM form ("-----BEGIN CERTIFICATE-----")`);
  }
  try {
    secret = createPrivateKey(key);
  } catch {
    throw new BoardError(`TLS_KEY (${files.key}) is not a private key in PEM form, or it has a passphrase. The board needs one without`);
  }
  if (!leaf.checkPrivateKey(secret)) throw new BoardError("TLS_KEY doesn't belong to TLS_CERT. If TLS_CERT holds several certificates, the board's own must come first");
  try {
    createSecureContext({ cert, key });
  } catch (err) {
    throw new BoardError(`TLS_CERT and TLS_KEY can't be used: ${err.message}`);
  }
  return { cert, key, leaf };
}

const namesOf = (leaf) => (leaf.subjectAltName ?? '').split(', ').filter(Boolean).map((n) => n.replace(/^(DNS|IP Address):/, ''));

// What the log says about a certificate: [the line, then warnings].
export function describe(leaf, now = Date.now()) {
  const names = namesOf(leaf);
  const until = new Date(leaf.validTo);
  const day = until.toISOString().slice(0, 10);
  const lines = [`certificate for ${names.join(', ') || 'no name'}, valid until ${day}`];
  if (!names.length) lines.push('The certificate has no "subject alternative name", so browsers and agents will refuse it');
  if (now < Date.parse(leaf.validFrom)) lines.push(`The certificate isn't valid before ${new Date(leaf.validFrom).toISOString()}. Is this machine's clock right?`);
  if (until - now < 0) lines.push(`The certificate ran out on ${day}: browsers and agents refuse it. Replace the files; the board notices within a minute`);
  else if (until - now < SOON_MS) lines.push(`The certificate runs out on ${day}. Replace the files in time; the board notices within a minute`);
  return lines;
}

// An HTTPS server for the same requests. It takes up a renewed certificate without a restart, and keeps the one it has while the files
// are being replaced or are wrong.
export function createHttps(files, handler, { log = () => {}, every = LOOK_EVERY_MS } = {}) {
  let now = readCertificate(files);
  let said = '';
  let warned = 0;
  const server = https.createServer({ cert: now.cert, key: now.key }, handler);
  const warn = () => {
    warned = Date.now();
    for (const line of describe(now.leaf).slice(1)) log(line);
  };
  const look = () => {
    try {
      const next = readCertificate(files);
      said = '';
      if (!next.cert.equals(now.cert) || !next.key.equals(now.key)) {
        server.setSecureContext({ cert: next.cert, key: next.key });
        now = next;
        log(`HTTPS: new ${describe(now.leaf)[0]}`);
        warn();
      } else if (Date.now() - warned > 24 * 60 * 60 * 1000) warn();
    } catch (err) {
      if (err.message !== said) log(`HTTPS goes on with the certificate it had. ${err.message}`);
      said = err.message;
    }
  };
  const timer = setInterval(look, every);
  timer.unref();
  server.on('close', () => clearInterval(timer));
  warn();
  return Object.assign(server, { certificate: () => describe(now.leaf)[0] });
}
