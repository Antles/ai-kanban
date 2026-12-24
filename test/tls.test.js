// HTTPS from the board itself (src/tls.js), with certificates made here by openssl.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { Accounts } from '../src/accounts.js';
import { createApp } from '../src/server.js';
import { describe, readCertificate } from '../src/tls.js';
import { BoardError } from '../src/upgrade.js';

const skip = spawnSync('openssl', ['version']).status !== 0 && 'openssl is not installed';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-tls-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const at = (name) => path.join(dir, name);

function make(name, { days = 90, names = 'DNS:localhost,IP:127.0.0.1' } = {}) {
  fs.writeFileSync(at('conf'), `[req]\ndistinguished_name=dn\nprompt=no\nx509_extensions=ext\n[dn]\nCN=${name}\n[ext]\nbasicConstraints=CA:TRUE\n${names ? `subjectAltName=${names}\n` : ''}`);
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', String(days), '-config', at('conf'), '-keyout', at(`${name}.key`), '-out', at(`${name}.crt`)], { stdio: 'ignore' });
  return { cert: at(`${name}.crt`), key: at(`${name}.key`) };
}

function ask(port, { method = 'GET', route = '/api/health', body, headers = {}, ca }) {
  return new Promise((resolve, reject) => {
    const req = https.request({ host: '127.0.0.1', port, method, path: route, ca, servername: 'localhost', agent: false, headers: { 'content-type': 'application/json', ...headers } }, (res) => {
      const serial = res.socket.getPeerCertificate().serialNumber;
      let text = '';
      res.on('data', (d) => (text += d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(text), serial }));
    });
    req.on('error', reject);
    req.end(body && JSON.stringify(body));
  });
}

test('the same board answers over HTTPS, and the sign-in cookie is for HTTPS only', { skip }, async () => {
  const tls = make('a');
  const ca = fs.readFileSync(tls.cert);
  const app = createApp({ dbPath: ':memory:', tls });
  try {
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    await new Promise((r) => app.secureServer.listen(0, '127.0.0.1', r));
    const { port } = app.secureServer.address();
    assert.equal((await ask(port, { ca })).body.ok, true);
    await assert.rejects(ask(port, {}), /self-signed|unable to verify/i, 'a client that doesn’t know the certificate is right to refuse it');
    // Until somebody can sign in, calling itself "localhost" opens nothing to another machine: not the projects, and not becoming its first admin.
    for (const [method, route, body] of [['GET', '/api/projects'], ['GET', '/api/auth'], ['POST', '/api/team-mode', { username: 'eve', password: 'correct horse battery' }], ['POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }]]) {
      const res = await ask(port, { ca, method, route, body, headers: { host: 'localhost', 'x-role': 'director' } });
      assert.deepEqual([res.status, res.headers['retry-after']], [503, '10'], `${route}: not ready, so runners try again`);
      assert.match(res.body.error, /answers only on the machine it runs on/);
      assert.equal((await ask(port, { ca, method, route, body, headers: { host: 'board.example.com' } })).body.error, res.body.error, 'the same under its real name');
    }
    assert.equal(app.kanban.teams.mode(), 'personal');
    const origin = `https://127.0.0.1:${port}`;
    const { secret } = new Accounts(app.kanban).setupLink();
    const on = await ask(port, { ca, method: 'POST', route: '/api/links/accept', body: { secret, username: 'ann', password: 'correct horse battery' }, headers: { origin } });
    assert.ok(on.status < 300, JSON.stringify(on.body));
    assert.ok(on.headers['set-cookie'].every((c) => /; Secure/.test(c)));
    const spec = await ask(port, { ca, route: '/api/openapi.json', headers: { cookie: on.headers['set-cookie'].map((c) => c.split(';')[0]).join('; ') } });
    assert.equal(spec.body.servers[0].url, origin, 'links say https');
    await app.close();
    await assert.rejects(ask(port, { ca }), /ECONNREFUSED/, 'it stops with the board');
  } finally {
    app.secureServer.close();
    app.server.close();
  }
});

test('a renewed certificate is taken up without a restart, and a broken one is not', { skip }, async () => {
  const { createHttps } = await import('../src/tls.js');
  const tls = make('live');
  const first = readCertificate(tls).leaf.serialNumber;
  const log = [];
  const server = createHttps(tls, (req, res) => res.end('{}'), { log: (line) => log.push(line), every: 20 });
  try {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const ca = [fs.readFileSync(tls.cert)];
    const serial = async () => (await ask(server.address().port, { ca })).serial;
    const until = async (ok) => { for (let i = 0; i < 250 && !ok(); i++) await new Promise((r) => setTimeout(r, 20)); assert.ok(ok(), log.join('\n')); };
    assert.equal(await serial(), first);
    const next = make('next');
    ca.push(fs.readFileSync(next.cert));
    fs.copyFileSync(next.cert, tls.cert); // the key comes a moment later
    await until(() => log.some((l) => /goes on with the certificate it had\. TLS_KEY doesn't belong/.test(l)));
    assert.equal(await serial(), first);
    fs.copyFileSync(next.key, tls.key);
    await until(() => log.some((l) => /HTTPS: new certificate for localhost, 127\.0\.0\.1, valid until/.test(l)));
    assert.equal(await serial(), readCertificate(next).leaf.serialNumber);
    fs.rmSync(tls.key);
    await until(() => log.some((l) => /no such file/.test(l)));
    const lines = log.length;
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(log.length, lines, 'said once, not every time it looks');
    assert.equal(await serial(), readCertificate(next).leaf.serialNumber);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test('a wrong certificate stops the start with what to fix, before the database is touched', { skip }, () => {
  const [a, b] = [make('one'), make('two')];
  const db = at('untouched.db');
  const why = (tls) => {
    let message;
    assert.throws(() => createApp({ dbPath: db, tls }), (err) => { message = err.message; return err instanceof BoardError; });
    return message;
  };
  assert.match(why({ cert: a.cert, key: '' }), /both TLS_CERT and TLS_KEY/);
  assert.match(why({ cert: at('none.crt'), key: a.key }), /TLS_CERT \(.*none\.crt\): there is no such file/);
  assert.match(why({ cert: dir, key: a.key }), /that is a folder/);
  assert.match(why({ cert: a.key, key: a.key }), /not a certificate in PEM form/);
  assert.match(why({ cert: a.cert, key: a.cert }), /not a private key in PEM form/);
  assert.match(why({ cert: a.cert, key: b.key }), /doesn't belong to TLS_CERT/);
  execFileSync('openssl', ['rsa', '-aes256', '-passout', 'pass:secret', '-in', a.key, '-out', at('locked.key')], { stdio: 'ignore' });
  assert.match(why({ cert: a.cert, key: at('locked.key') }), /has a passphrase/);
  if (process.getuid?.() !== 0 && process.platform !== 'win32') {
    fs.chmodSync(b.key, 0);
    assert.match(why({ cert: b.cert, key: b.key }), new RegExp(`user ${process.getuid()}, which the board runs as, may not read it`));
  }
  assert.equal(fs.existsSync(db), false);
});

test('the log says when a certificate runs out, and when browsers will refuse it', { skip }, () => {
  const { leaf } = readCertificate(make('dates'));
  const end = Date.parse(leaf.validTo);
  const DAY = 24 * 60 * 60 * 1000;
  assert.match(describe(leaf)[0], /^certificate for localhost, 127\.0\.0\.1, valid until \d{4}-\d\d-\d\d$/);
  assert.equal(describe(leaf).length, 1);
  assert.match(describe(leaf, end - 20 * DAY)[1], /runs out on/);
  assert.match(describe(leaf, end + 1000)[1], /ran out on/);
  assert.match(describe(leaf, Date.parse(leaf.validFrom) - DAY)[1], /isn't valid before .* clock right/);
  assert.match(describe(readCertificate(make('nameless', { names: '' })).leaf)[1], /no "subject alternative name"/);
});
