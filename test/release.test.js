import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildBundle, bundleCompose, changelogEntry, parsePackages, releaseProblems } from '../scripts/release.js';
import { createApp } from '../src/server.js';
import { VERSION } from '../src/version.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => fs.readFileSync(path.join(REPO, file), 'utf8');
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const tmp = (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kb-release-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('the board, the API spec and the MCP server all report the version in package.json', async (t) => {
  const app = createApp({ dbPath: ':memory:' });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  t.after(() => app.close());
  const base = `http://127.0.0.1:${app.server.address().port}`;
  assert.equal(VERSION, JSON.parse(read('package.json')).version);
  assert.deepEqual(await (await fetch(`${base}/api/health`)).json(), { ok: true, version: VERSION });
  assert.equal((await (await fetch(`${base}/api/openapi.json`)).json()).info.version, VERSION);
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
  });
  assert.ok((await res.text()).includes(`"version":"${VERSION}"`));
  assert.match(read('public/index.html'), /id="version"/);
});

test('this version can be released: the changelog has it and says what upgrading takes', () => {
  assert.deepEqual(releaseProblems({ version: VERSION, changelog: read('CHANGELOG.md'), tag: `v${VERSION}` }), []);
});

test('GitHub runs all that npm test runs, on each system and Node version, and cuts off a test that hangs', () => {
  const [, job] = /^  test:\n([\s\S]*?)(?=^  \w+:$)/m.exec(read('.github/workflows/ci.yml'));
  const [, command] = /^      - run: (node .*--test .*)$/m.exec(job);
  assert.equal(command.replace('--test-shard=${{ matrix.where.part }} ', ''), JSON.parse(read('package.json')).scripts.test);
  assert.ok(command.indexOf('--test-shard=') < command.indexOf('test/*'), 'Node ignores what comes after the files');
  // Each part once: with 1/2 alone, half of the files would never run and everything would be green.
  const parts = {};
  for (const [, os, part, of] of job.matchAll(/\{ os: (\S+), part: (\d+)\/(\d+) \}/g)) (parts[os] ??= []).push([Number(part), Number(of)]);
  assert.deepEqual(Object.keys(parts), ['ubuntu-latest', 'macos-latest']);
  for (const [os, all] of Object.entries(parts)) assert.deepEqual(all, all.map((_, i) => [i + 1, all.length]), os);
  assert.match(job, /^        node: \['22\.13', '24'\]$/m);
  assert.doesNotMatch(job, /exclude:|^ +if:/m);
  const limit = Number(/^    timeout-minutes: (\d+)$/m.exec(job)?.[1]);
  assert.ok(limit > 0 && limit <= 30, `${limit} minutes`);
});

test('a tag that doesn’t match, or a changelog that says too little, stops a release', () => {
  const changelog = '# Changelog\n\n## 2.0.0\n\nBig.\n\n### Upgrading\n\nNothing to do.\n\n## 1.0.0\n\nFirst.\n';
  assert.deepEqual(releaseProblems({ version: '2.0.0', changelog, tag: 'v2.0.0' }), []);
  assert.match(releaseProblems({ version: '2.0.0', changelog, tag: 'v2.0.1' })[0], /must be v2\.0\.0/);
  assert.match(releaseProblems({ version: '2.0.0', changelog, tag: '' })[0], /must be v2\.0\.0/);
  assert.match(releaseProblems({ version: '3.0.0', changelog })[0], /no entry for 3\.0\.0/);
  assert.match(releaseProblems({ version: '1.0.0', changelog })[0], /Upgrading/);
  assert.equal(changelogEntry(changelog, '2.0.0'), 'Big.\n\n### Upgrading\n\nNothing to do.');
});

test('the bundle’s compose file uses the loaded image and never builds or pulls one', () => {
  const compose = bundleCompose(read('docker-compose.yml'), '9.9.9');
  assert.match(compose, /^name: ai-kanban$/m);
  assert.match(compose, /^ {4}image: ai-kanban:9\.9\.9\n {4}pull_policy: never$/m);
  assert.doesNotMatch(compose, /build:|latest/);
  assert.throws(() => bundleCompose('services: {}', '9.9.9'), /no longer has/);
});

test('the packages in an image are listed with versions and licenses', () => {
  const db = 'C:Q1x\nP:zlib\nV:1.3-r2\nL:Zlib\nF:lib\n\nP:git\nV:2.5-r0\nL:GPL-2.0-only\n\n';
  assert.deepEqual(parsePackages(db), [{ name: 'git', version: '2.5-r0', license: 'GPL-2.0-only' }, { name: 'zlib', version: '1.3-r2', license: 'Zlib' }]);
});

// A bundle of this repo with stand-ins for the images, unpacked.
function unpacked(t) {
  const dist = tmp(t);
  fs.mkdirSync(path.join(dist, 'images'));
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).trim();
  const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: REPO, encoding: 'utf8' }).trim();
  for (const arch of ['amd64', 'arm64']) {
    fs.writeFileSync(path.join(dist, 'images', `ai-kanban-${VERSION}-${arch}.tar.gz`), `the ${arch} image`);
    fs.writeFileSync(path.join(dist, 'images', `ai-kanban-${VERSION}-${arch}.json`), JSON.stringify({ arch, id: 'sha256:1', commit: dirty ? `${commit} with uncommitted changes` : commit, node: 'v24.0.0', git: '2.5', packages: [{ name: 'git', version: '2.5-r0', license: 'GPL-2.0-only' }] }));
  }
  buildBundle({ dist });
  const at = path.join(dist, 'unpacked');
  fs.mkdirSync(at);
  execFileSync('tar', ['-xzf', path.join(dist, `ai-kanban-${VERSION}.tar.gz`), '-C', at]);
  return { dist, dir: path.join(at, `ai-kanban-${VERSION}`) };
}

test('the bundle holds the images, the runner, the compose file and the docs, all in its checksums', (t) => {
  const { dist, dir } = unpacked(t);
  const files = ['docker-compose.yml', 'install.sh', 'INSTALL.md', 'README.md', 'CHANGELOG.md', 'LICENSE', 'package.json', '.env.example', 'scripts/runner.js', 'scripts/loop-bridge.js', 'src/index.js', 'public/app.js', 'docs/agent-guide.md', `images/ai-kanban-${VERSION}-amd64.tar.gz`, `images/ai-kanban-${VERSION}-arm64.tar.gz`];
  const sums = new Map(fs.readFileSync(path.join(dir, 'SHA256SUMS'), 'utf8').trim().split('\n').map((l) => [l.slice(66), l.slice(0, 64)]));
  for (const file of files) assert.equal(sums.get(file), sha256(fs.readFileSync(path.join(dir, file))), file);
  for (const file of sums.keys()) assert.doesNotMatch(file, /^(test|\.git|dist|data|node_modules)|\.db/, file);
  assert.ok(fs.statSync(path.join(dir, 'install.sh')).mode & 0o100);
  // Links between the documents work where they are now.
  for (const doc of ['README.md', 'INSTALL.md']) {
    for (const [, link] of fs.readFileSync(path.join(dir, doc), 'utf8').matchAll(/\]\((?!https?:|#)([^)#]+)/g)) assert.ok(fs.existsSync(path.join(dir, link)), `${doc} links to ${link}`);
  }
  const outer = fs.readFileSync(path.join(dist, 'SHA256SUMS'), 'utf8').trim().split('\n');
  assert.equal(outer.length, 2);
  for (const line of outer) assert.equal(line.slice(0, 64), sha256(fs.readFileSync(path.join(dist, line.slice(66)))));
  const contents = fs.readFileSync(path.join(dist, `ai-kanban-${VERSION}-contents.txt`), 'utf8');
  assert.match(contents, /linux\/arm64/);
  assert.match(contents, /git 2\.5-r0 \(GPL-2\.0-only\)/);
  assert.match(contents, /scripts\/runner\.js/);
  // Nothing in the archive names the person who built it: every file belongs to user 0 and group 0, without names. (GNU tar, then BSD tar.)
  const listing = execFileSync('tar', ['-tvzf', path.join(dist, `ai-kanban-${VERSION}.tar.gz`)], { encoding: 'utf8' });
  for (const line of listing.trim().split('\n')) assert.match(line, /^\S+ +(0\/0|0 +0 +0) /, 'the archive names its builder');
});

// install.sh with a pretend docker that writes down what it was asked to do.
test('install.sh leaves a board from another folder alone until told to upgrade it, and refuses a damaged image', (t) => {
  const { dist, dir } = unpacked(t);
  const bin = path.join(dist, 'bin');
  const old = path.join(dist, 'old');
  const log = path.join(dist, 'docker.log');
  fs.mkdirSync(bin);
  fs.mkdirSync(old);
  fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh
echo "$*" >> '${log}'
case "$*" in
  version*) echo arm64 ;;
  inspect*working_dir*) [ -n "$OLD" ] && echo "$OLD" || exit 1 ;;
  inspect*project*) echo elsewhere ;;
  'compose port'*) echo 127.0.0.1:8123 ;;
  inspect*RestartCount*) echo "\${RESTARTS:-0}" ;;
  'compose exec'*) [ -z "$RESTARTS" ] ;;
  'compose logs'*) echo 'last used by a newer version' ;;
esac
`, { mode: 0o755 });
  const install = (args = [], env = {}) => {
    fs.writeFileSync(log, '');
    const r = spawnSync('sh', [path.join(dir, 'install.sh'), ...args], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, OLD: '', ...env } });
    return { code: r.status, text: r.stdout + r.stderr, docker: fs.readFileSync(log, 'utf8') };
  };

  fs.writeFileSync(path.join(old, '.env'), 'KANBAN_PORT=8123');
  const refused = install([], { OLD: old });
  assert.equal(refused.code, 1);
  assert.match(refused.text, /already installed.*Nothing was changed.*--upgrade/s);
  assert.doesNotMatch(refused.docker, /load|up -d/);
  assert.ok(!fs.existsSync(path.join(dir, '.env')));

  const gone = install(['--upgrade'], { OLD: path.join(dist, 'gone') });
  assert.equal(gone.code, 1);
  assert.match(gone.text, /is gone, and its settings/);
  assert.doesNotMatch(gone.docker, /load|up -d/);

  const upgraded = install(['--upgrade'], { OLD: old });
  assert.equal(upgraded.code, 0, upgraded.text);
  assert.match(upgraded.text, /running: http:\/\/localhost:8123/);
  assert.match(upgraded.docker, new RegExp(`load -q -i images/ai-kanban-${VERSION}-arm64.tar.gz\\n.*tag ai-kanban:${VERSION}-arm64 ai-kanban:${VERSION}\\ncompose up -d`, 's'));
  const env = fs.readFileSync(path.join(dir, '.env'), 'utf8');
  assert.match(env, /^KANBAN_PORT=8123$/m);
  assert.match(env, /^COMPOSE_PROJECT_NAME=elsewhere$/m);
  assert.equal(fs.statSync(path.join(dir, '.env')).mode & 0o077, 0);

  // From its own folder it just starts again.
  assert.equal(install([], { OLD: dir }).code, 0);

  // One that can't start is stopped, and its own words say why.
  const stuck = install([], { OLD: dir, RESTARTS: '3' });
  assert.equal(stuck.code, 1);
  assert.match(stuck.text, /last used by a newer version.*doesn't start, so it was stopped/s);
  assert.match(stuck.docker, /^compose stop$/m);

  fs.appendFileSync(path.join(dir, 'images', `ai-kanban-${VERSION}-arm64.tar.gz`), 'x');
  const damaged = install();
  assert.equal(damaged.code, 1);
  assert.match(damaged.text, /damaged/);
  assert.doesNotMatch(damaged.docker, /load/);
});

test('behind Caddy, the board never gets the address that Caddy has', () => {
  const file = fs.readFileSync(new URL('../docker-compose.caddy.yml', import.meta.url), 'utf8');
  const at = (pattern) => pattern.exec(file)?.[1];
  const caddy = at(/ipv4_address: \$\{KANBAN_FRONT:-172\.30\.84\}\.(\d+)/);
  assert.equal(at(/TRUSTED_PROXIES: \$\{KANBAN_FRONT:-172\.30\.84\}\.(\d+)/), caddy, 'the board trusts Caddy, and only Caddy');
  assert.match(file, /subnet: \$\{KANBAN_FRONT:-172\.30\.84\}\.0\/24/);
  assert.equal(at(/ip_range: \$\{KANBAN_FRONT:-172\.30\.84\}\.(\d+\/\d+)/), '128/25', 'Docker picks the others from the upper half');
  assert.ok(Number(caddy) < 128);
});
