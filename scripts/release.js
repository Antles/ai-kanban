#!/usr/bin/env node
// Builds and checks a release. It publishes nothing: .github/workflows/release.yml does that, from a tag.
//
//   node scripts/release.js images [--arch amd64,arm64]   dist/images/: one image file per kind of machine
//   node scripts/release.js bundle [--arch amd64,arm64]   dist/: the offline bundle, its contents, checksums
//   node scripts/release.js check                         install the bundle where there is no network, and use it
//   node scripts/release.js verify-tag v1.0.0             does the tag match package.json and the changelog?
//   node scripts/release.js notes                         this version's part of the changelog
//
// Zero dependencies: Node built-ins, git, tar and Docker.
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createGzip } from 'node:zlib';
import { VERSION } from '../src/version.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARCHES = ['amd64', 'arm64'];
// For contributors and for building, so not in the bundle. release/ goes to its top folder instead.
const LEFT_OUT = /^(test|\.github|release)\/|^(Dockerfile|\.dockerignore|\.gitattributes|\.gitignore)$/;
const DIND = 'docker:29-dind';

const out = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });
const show = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: 'inherit', ...opts });
const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const imageName = (version, arch) => `ai-kanban-${version}-${arch}`;

export function changelogEntry(changelog, version) {
  const lines = changelog.split('\n');
  const start = lines.findIndex((l) => l.trim() === `## ${version}`);
  if (start < 0) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => l.startsWith('## '));
  return (end < 0 ? rest : rest.slice(0, end)).join('\n').trim();
}

// What's wrong with releasing this version, in words. Empty when nothing is.
export function releaseProblems({ version, changelog, tag }) {
  const problems = [];
  if (tag !== undefined && tag !== `v${version}`) problems.push(`The tag is ${tag}, but package.json says ${version}. The tag must be v${version}.`);
  const entry = changelogEntry(changelog, version);
  if (!entry) problems.push(`CHANGELOG.md has no entry for ${version}: add a "## ${version}" section.`);
  else if (!/^### Upgrading$/m.test(entry)) problems.push(`CHANGELOG.md doesn't say what to do when upgrading to ${version}: add an "### Upgrading" part, even if it says nothing needs doing.`);
  return problems;
}

// The compose file for the bundle: the loaded image, never built or pulled, and one project name whatever
// the folder is called, so the next version's folder finds the same data.
export function bundleCompose(compose, version) {
  const from = '    build: .\n    image: ai-kanban:latest\n';
  if (!compose.includes(from)) throw new Error('docker-compose.yml no longer has the build and image lines that release.js replaces');
  return `name: ai-kanban\n\n${compose.replace(from, `    image: ai-kanban:${version}\n    pull_policy: never\n`)}`;
}

// Alpine's package database, as [{name, version, license}].
export function parsePackages(db) {
  return db
    .split('\n\n')
    .map((block) => Object.fromEntries(block.split('\n').filter((l) => /^[PVL]:/.test(l)).map((l) => [l[0], l.slice(2)])))
    .filter((p) => p.P)
    .map((p) => ({ name: p.P, version: p.V, license: p.L ?? 'unknown' }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function commitOf(repo) {
  const commit = out('git', ['rev-parse', 'HEAD'], { cwd: repo }).trim();
  return out('git', ['status', '--porcelain'], { cwd: repo }).trim() ? `${commit} with uncommitted changes` : commit;
}

export async function buildImages({ repo = REPO, dist, version = VERSION, arches = ARCHES }) {
  const dir = path.join(dist, 'images');
  fs.mkdirSync(dir, { recursive: true });
  const commit = commitOf(repo);
  for (const arch of arches) {
    const tag = `ai-kanban:${version}-${arch}`;
    const platform = ['--platform', `linux/${arch}`];
    show('docker', ['build', ...platform, '--provenance=false', '--label', `org.opencontainers.image.version=${version}`, '--label', `org.opencontainers.image.revision=${commit}`, '-t', tag, '.'], { cwd: repo });
    const inside = out('docker', ['run', '--rm', ...platform, '--network', 'none', tag, 'sh', '-c', 'node --version; git --version; cat /lib/apk/db/installed']);
    const [node, git, ...db] = inside.split('\n');
    const id = out('docker', ['image', 'inspect', '--format', '{{.Id}}', tag]).trim();
    const file = path.join(dir, `${imageName(version, arch)}.tar.gz`);
    const save = spawn('docker', ['save', tag], { stdio: ['ignore', 'pipe', 'inherit'] });
    const saved = new Promise((resolve, reject) => save.on('error', reject).on('close', (code) => (code ? reject(new Error(`docker save failed (${code})`)) : resolve())));
    await Promise.all([pipeline(save.stdout, createGzip(), fs.createWriteStream(file)), saved]);
    fs.writeFileSync(path.join(dir, `${imageName(version, arch)}.json`), JSON.stringify({ arch, id, commit, node, git: git.replace('git version ', ''), packages: parsePackages(db.join('\n')) }, null, 2));
    out('docker', ['image', 'rm', tag]);
    console.log(`${file} (${Math.round(fs.statSync(file).size / 1e6)} MB)`);
  }
}

const filesIn = (dir) =>
  fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.relative(dir, path.join(e.parentPath, e.name))).sort();

// dist/ai-kanban-<version>.tar.gz, its -contents.txt, and SHA256SUMS for both.
export function buildBundle({ repo = REPO, dist, version = VERSION, arches = ARCHES }) {
  const problems = releaseProblems({ version, changelog: fs.readFileSync(path.join(repo, 'CHANGELOG.md'), 'utf8') });
  if (problems.length) throw new Error(problems.join('\n'));
  const images = arches.map((arch) => {
    const file = path.join(dist, 'images', `${imageName(version, arch)}.json`);
    if (!fs.existsSync(file)) throw new Error(`There is no ${arch} image for ${version} in ${dist}/images. Build it first: node scripts/release.js images --arch ${arch}`);
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  });
  const commit = commitOf(repo);
  for (const image of images) if (image.commit !== commit) throw new Error(`The ${image.arch} image was built from ${image.commit}, and this is ${commit}. Build it again.`);

  const name = `ai-kanban-${version}`;
  const dir = path.join(dist, name);
  fs.rmSync(dir, { recursive: true, force: true });
  const copy = (from, to = from) => {
    const target = path.join(dir, to);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(repo, from), target);
  };
  const tracked = out('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: repo }).split('\0').filter(Boolean);
  for (const file of tracked) if (!LEFT_OUT.test(file) && fs.existsSync(path.join(repo, file))) copy(file);
  copy('release/install.sh', 'install.sh');
  copy('release/INSTALL.md', 'INSTALL.md');
  fs.chmodSync(path.join(dir, 'install.sh'), 0o755);
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), bundleCompose(fs.readFileSync(path.join(repo, 'docker-compose.yml'), 'utf8'), version));
  // INSTALL.md is at the top here.
  const readme = path.join(dir, 'README.md');
  fs.writeFileSync(readme, fs.readFileSync(readme, 'utf8').replaceAll('release/INSTALL.md', 'INSTALL.md'));
  fs.mkdirSync(path.join(dir, 'images'));
  for (const { arch } of images) fs.copyFileSync(path.join(dist, 'images', `${imageName(version, arch)}.tar.gz`), path.join(dir, 'images', `${imageName(version, arch)}.tar.gz`));

  const sums = filesIn(dir).map((file) => `${sha256(path.join(dir, file))}  ${file}`);
  fs.writeFileSync(path.join(dir, 'SHA256SUMS'), `${sums.join('\n')}\n`);
  const contents = [
    `AI Kanban ${version}`,
    `Built from commit ${commit}`,
    '',
    'The software in each image, with its license:',
    ...images.flatMap((i) => ['', `linux/${i.arch}, image ${i.id}`, `  Node.js ${i.node} (MIT)`, `  AI Kanban ${version} (MIT), with no npm packages`, ...i.packages.map((p) => `  ${p.name} ${p.version} (${p.license})`)]),
    '',
    `Every file in ${name}.tar.gz, with its SHA-256:`,
    '',
    ...sums,
    '',
  ].join('\n');
  fs.writeFileSync(path.join(dist, `${name}-contents.txt`), contents);
  // No names of the person who built it, and none of macOS's extra files.
  const mac = /bsdtar/.test(out('tar', ['--version']));
  const owner = mac ? ['--uid', '0', '--gid', '0', '--uname', '', '--gname', '', '--no-xattrs'] : ['--owner=0', '--group=0', '--numeric-owner'];
  out('tar', ['-czf', path.join(dist, `${name}.tar.gz`), ...owner, '-C', dist, name], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  fs.rmSync(dir, { recursive: true });
  const files = [`${name}.tar.gz`, `${name}-contents.txt`];
  fs.writeFileSync(path.join(dist, 'SHA256SUMS'), files.map((f) => `${sha256(path.join(dist, f))}  ${f}\n`).join(''));
  return files.map((f) => path.join(dist, f));
}

// A Docker daemon of its own in a container with networking off, as on a closed network: the bundle must
// install, run, keep its data through an upgrade from another folder, and bring a runner that works.
export function checkOffline({ dist, version = VERSION, log = console.log }) {
  const name = `kb-offline-${randomBytes(4).toString('hex')}`;
  const inside = (script) => out('docker', ['exec', name, 'sh', '-euc', script], { stdio: ['ignore', 'pipe', 'pipe'] });
  const step = (what, fn) => {
    const start = Date.now();
    const result = fn();
    log(`ok  ${what} (${((Date.now() - start) / 1000).toFixed(1)} s)`);
    return result;
  };
  const expect = (value, pattern, what) => {
    if (!pattern.test(value)) throw new Error(`${what}. Got:\n${value}`);
  };
  const fails = (script) => {
    try {
      inside(script);
    } catch (err) {
      return `${err.stdout}${err.stderr}`;
    }
    throw new Error(`This should have failed: ${script}`);
  };
  out('docker', ['run', '-d', '--rm', '--privileged', '--network', 'none', '--name', name, '-v', `${path.resolve(dist)}:/release:ro`, DIND, 'dockerd', '--host=unix:///var/run/docker.sock']);
  try {
    step('a machine with Docker and no network', () => {
      inside('for i in $(seq 60); do docker info >/dev/null 2>&1 && exit 0; sleep 0.5; done; exit 1');
      expect(inside('ls /sys/class/net'), /^(?!.*eth).*lo/s, 'There is a network');
      expect(fails('timeout 20 docker pull hello-world'), /lookup|dial|network|resolv/i, 'Docker can reach a registry');
    });
    step('the checksums match', () => inside('cd /release && sha256sum -c SHA256SUMS'));
    const get = (port, route) => inside(`wget -qO- http://127.0.0.1:${port}/api/${route}`);
    step('install.sh starts the board', () => {
      inside(`mkdir -p /old /new && tar xzf /release/ai-kanban-${version}.tar.gz -C /old && tar xzf /release/ai-kanban-${version}.tar.gz -C /new`);
      inside(`cd /old/ai-kanban-${version} && sha256sum -c SHA256SUMS && printf 'COMPOSE_PROJECT_NAME=first\\nKANBAN_PORT=8090\\n' > .env`);
      expect(inside(`/old/ai-kanban-${version}/install.sh 2>&1`), new RegExp(`AI Kanban ${version} is running: http://localhost:8090`), "install.sh didn't say where the board is");
      expect(get(8090, 'health'), new RegExp(`"version":"${version}"`), 'The board reports another version');
      inside(`wget -qO- --header 'content-type: application/json' --header 'x-role: director' --post-data '{"key":"KEPT","name":"Kept"}' http://127.0.0.1:8090/api/projects`);
    });
    step('the runner in the bundle works with it', () =>
      expect(inside(`docker run --rm --network host -v /new/ai-kanban-${version}:/b:ro -w /b ai-kanban:${version} node scripts/runner.js --once --url http://127.0.0.1:8090 2>&1`), /serving every project whose folder is on this machine, on http:\/\/127\.0\.0\.1:8090/, "The runner didn't start")); // it exits 1, and this throws, when it can't reach the board
    step('a second copy leaves the board alone unless told to upgrade it', () => expect(fails(`/new/ai-kanban-${version}/install.sh`), /already installed.*--upgrade/s, 'It replaced the board without being asked'));
    step('--upgrade keeps the data and the settings', () => {
      inside(`/new/ai-kanban-${version}/install.sh --upgrade 2>&1`);
      expect(get(8090, 'projects'), /"KEPT"/, 'The project is gone');
      expect(inside('docker inspect --format \'{{index .Config.Labels "com.docker.compose.project.working_dir"}}\' ai-kanban'), /^\/new\//, 'The old copy is still running');
    });
    step('and it can back itself up', () => expect(inside(`cd /new/ai-kanban-${version} && docker compose exec -T kanban node src/admin.js backup`), /checked: 1 projects/, 'No backup'));
  } catch (err) {
    err.message += `\n${err.stdout ?? ''}${err.stderr ?? ''}`;
    throw err;
  } finally {
    out('docker', ['rm', '-f', '-v', name]);
  }
}

async function main([command, ...args]) {
  const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
  const dist = path.resolve(option('--out', path.join(REPO, 'dist')));
  const arches = option('--arch', ARCHES.join(',')).split(',');
  const changelog = fs.readFileSync(path.join(REPO, 'CHANGELOG.md'), 'utf8');
  if (arches.some((a) => !ARCHES.includes(a))) throw new Error(`--arch takes ${ARCHES.join(', ')}`);
  if (command === 'images') await buildImages({ dist, arches });
  else if (command === 'bundle') console.log(buildBundle({ dist, arches }).join('\n'));
  else if (command === 'check') checkOffline({ dist });
  else if (command === 'notes') console.log(changelogEntry(changelog, VERSION));
  else if (command === 'verify-tag') {
    const problems = releaseProblems({ version: VERSION, changelog, tag: args[0] ?? '' });
    if (problems.length) throw new Error(problems.join('\n'));
    console.log(`${args[0]} is ready to release`);
  } else throw new Error('Usage: node scripts/release.js images|bundle|check|notes|verify-tag <tag> [--arch amd64,arm64] [--out dist]');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
