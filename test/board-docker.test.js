// What scripts/board-docker.js asks of Docker while the board is exchanged, with a pretend one that hangs, fails or says something else than it should.
// test/proof/update-board.js does it with the real one.
import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DockerBoard } from '../scripts/board-docker.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pretend-docker-'));
const { PATH } = process.env;
after(() => {
  process.env.PATH = PATH;
  fs.rmSync(home, { recursive: true, force: true });
});
const CONTAINER = {
  Image: 'sha256:old',
  Name: '/board',
  Config: { Image: 'board:latest', Env: ['API_KEY=a$b'], Labels: { 'com.docker.compose.project': 'mine', 'com.docker.compose.project.config_files': '/code/docker-compose.yml' } },
  NetworkSettings: {},
  Mounts: [{ Type: 'volume', Name: 'mine_data', Destination: '/data', RW: true }, { Type: 'volume', Name: 'mine_backups', Destination: '/backups', RW: true }, { Type: 'bind', Source: '/host_mnt/code', Destination: '/code', RW: false }],
};
// One "docker" for all, which looks into the folder of the board that asks (its repo). rules: [[pattern of the shell, what it does]], the first one that fits.
fs.writeFileSync(path.join(home, 'docker'), `#!/bin/sh
cd "$DOCKER_DIR" || exit 9
echo "$(printf '%s' "$*" | tr '\\n' ' ' | cut -c1-900)" >> log
. ./rules
case "$*" in
  version*) echo 29 ;;
  "ps -a"*service=kanban*) echo "running c1 mine" ;;
  "ps -a"* | "volume ls"* | "network ls"*) ;;
  *State.Running*) echo "false 0" ;;
  "inspect --format {{.Image}}"*) echo sha256:new ;;
  "inspect"*) cat container ;;
  "image inspect"*) echo '[{"Config":{}}]' ;;
  *FACTS=*) cat > /dev/null; echo '{"last":1}' ;;
  "exec"*) cat > /dev/null; echo '{"status":200,"body":{"ok":true}}' ;;
esac
`, { mode: 0o755 });
process.env.PATH = `${home}${path.delimiter}${PATH}`;

let boards = 0;
async function board(rules = [], { patience = 120_000 } = {}) {
  const dir = path.join(home, `board-${++boards}`);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'container'), JSON.stringify([CONTAINER]));
  const set = (all) => fs.writeFileSync(path.join(dir, 'rules'), `case "$*" in\n${all.map(([pattern, what]) => `  ${pattern}) ${what} ;;\n`).join('')}  *) ;;\nesac\n`);
  set(rules);
  fs.writeFileSync(path.join(dir, 'log'), '');
  // Each call reads its folder from its own environment.
  const { docker } = new DockerBoard(null, dir);
  assert.ok(docker);
  const place = await inDir(dir, () => DockerBoard.find(dir));
  place.bytes = 0;
  // Only where something hangs is it short: on a busy machine, everything takes a while.
  const ms = patience;
  place.patience = { call: ms, stop: ms, up: ms, ready: ms, data: ms };
  return { place, set, log: () => fs.readFileSync(path.join(dir, 'log'), 'utf8').split('\n').filter(Boolean), does: (fn) => inDir(dir, () => fn(place)) };
}
// One at a time, since the environment is this process's.
let last = Promise.resolve();
function inDir(dir, fn) {
  const mine = last.then(async () => {
    process.env.DOCKER_DIR = dir;
    return fn();
  });
  last = mine.catch(() => {});
  return mine;
}

describe('what Docker is asked during the exchange', () => {
  const HANGS = 'sleep 600';
  for (const [what, pattern, fn] of [
    ['stopping the board', 'stop*', (p) => p.stop()],
    ['the look whether it is stopped', '*State.Running*', (p) => p.stop()],
    ['copying its data', '*copyBeforeUpdate*', (p) => p.keepData('sha256:new')],
    ['reading what is in it', '*FACTS=*', (p) => p.factsOf('sha256:new')],
    ['starting the new version aside', '"run -d"*', (p) => p.openAside('sha256:new', 'kanban-x.db')],
    ['the name for the new version', 'tag*', (p) => p.open('sha256:new')],
    ['docker compose up', '"compose "*" up "*', (p) => p.open('sha256:new')],
    ['putting the data back', '*linkSync*', (p) => p.putDataBack('sha256:old', 'kanban-x.db', 'aside')],
  ]) {
    test(`${what} is ended when it hangs, so that the board can go back`, { timeout: 30_000 }, async () => {
      const b = await board([[pattern, HANGS], ...(pattern === 'stop*' ? [['*State.Running*', 'echo "true 0"; exit 0']] : [])], { patience: 3000 });
      const err = await b.does((p) => fn(p).then(() => null, (e) => e));
      assert.match(err?.message ?? 'no error', /It took longer than \d+ seconds/);
      // What it had started inside Docker would go on, at the data that is put back next.
      if (/data|reading/.test(what)) {
        const [, name] = /--name (\S+)/.exec(b.log().find((l) => l.startsWith('run --rm -i')));
        assert.ok(b.log().includes(`rm -f -v ${name}`), b.log().join('\n'));
      }
    });
  }

  test('a container that Docker does not remove is an error, since it may still change the data', { timeout: 30_000 }, async () => {
    const b = await board([['*linkSync*', 'exit 1'], ['"rm -f"*', 'echo "Error response from daemon: device busy" >&2; exit 1']]);
    await assert.rejects(b.does((p) => p.putDataBack('sha256:old', 'kanban-x.db', 'aside')), /Docker doesn't remove the container \S+: .*device busy/);
  });

  test('when Docker Compose cannot start the new version, the way back is with the container that is there then', { timeout: 30_000 }, async () => {
    const b = await board([['"compose "*" up "*', 'echo c2 > made; echo "Bind for 127.0.0.1:8080 failed: port is already allocated" >&2; exit 1'], ['"ps -a"*service=kanban*', 'echo "exited $(cat made 2>/dev/null || echo c1) mine"; exit 0']]);
    const err = await b.does((p) => p.open('sha256:new').then(() => null, (e) => e));
    assert.match(err.message, /port is already allocated/);
    assert.ok(!err.failed, "it isn't the version that failed");
    assert.equal(b.place.container, 'c2');
    await b.does((p) => p.stop());
    assert.ok(b.log().some((l) => /^stop -t 30 c2\b/.test(l)));
    // The data is reached without the container that had it, which is gone.
    await b.does((p) => p.factsOf('sha256:old'));
    assert.match(b.log().at(-1), /-v mine_data:\/data -v mine_backups:\/backups -v \/code:\/code:ro/);
    assert.ok(!b.log().some((l) => l.includes('--volumes-from')));
  });

  test('a Docker that says nothing about the board is not taken for one that has stopped it', { timeout: 30_000 }, async () => {
    const b = await board([['*State.Running*', 'echo "Cannot connect to the Docker daemon" >&2; exit 1']]);
    await assert.rejects(b.does((p) => p.stop()), /Docker doesn't say whether the board runs/);
    b.set([['*State.Running*', 'echo "Error: No such object: c1" >&2; exit 1']]);
    await b.does((p) => p.stop());
  });

  test('a board that starts and ends again and again is not waited for', { timeout: 30_000 }, async () => {
    const b = await board([['exec*', 'exit 1'], ['*State.Running*', 'n=$(cat n 2>/dev/null || echo 0); echo $((n + 1)) > n; echo "true $n"; exit 0'], ['logs*', 'echo "No start today"; exit 0']]);
    const err = await b.does((p) => p.ready().then(() => null, (e) => e));
    assert.match(err.message, /No start today/);
    assert.ok(err.failed);
  });

  test('a container that is gone is made again from what the update wrote down', { timeout: 30_000 }, async () => {
    const dir = path.join(home, 'gone');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'container'), JSON.stringify([CONTAINER]));
    fs.writeFileSync(path.join(dir, 'rules'), 'case "$*" in "ps -a"*) [ -f made ] && echo "created c3 mine"; exit 0 ;; "compose "*" create "*) echo > made; exit 0 ;; esac\n');
    assert.equal(await inDir(dir, () => DockerBoard.find(dir)), null);
    const place = await inDir(dir, () => DockerBoard.find(dir, { compose: { project: 'mine', files: ['/code/docker-compose.yml'] } }));
    assert.equal(place.container, 'c3');
    assert.match(fs.readFileSync(path.join(dir, 'log'), 'utf8'), /compose -p mine --project-directory \S+ -f \/code\/docker-compose\.yml create --no-build kanban/);
  });
});

describe('what else Docker is asked', () => {
  test('two versions that are opened at the same time on copies are two boards, whichever is up first', { timeout: 30_000 }, async () => {
    const b = await board([['*writeBackup*', `echo '{"bytes":1}'; exit 0`], ['"exec -i "*-old-board*', `cat > /dev/null; echo '{"status":200,"body":"old"}'; exit 0`], ['"exec -i "*-new-board*', `cat > /dev/null; echo '{"status":200,"body":"new"}'; exit 0`]]);
    const said = await b.does(async (p) => {
      const copies = await p.copies(['old', 'new']);
      const both = await Promise.all([copies.open('old', p.image), copies.open('new', 'sha256:new')]);
      const answers = await Promise.all(both.map((it) => it.ask('GET', '/')));
      await copies.end();
      return answers.map((a) => a.body);
    });
    assert.deepEqual(said, ['old', 'new']);
    for (const name of ['old', 'new']) assert.ok(b.log().some((l) => l.startsWith('rm -f -v ') && l.endsWith(`-${name}-board`)), `${name} is removed`);
  });

  test('only names of images that this program gave are taken away, and only while they mean what they meant', { timeout: 30_000 }, async () => {
    const b = await board();
    b.set([['"image inspect"*before-0*', 'echo sha256:somebody-elses; exit 0'], ['"image inspect"*', 'echo sha256:mine; exit 0']]);
    const names = [0, 1, 2, 3, 4].flatMap((n) => [{ name: `board:${n}`, id: 'sha256:mine' }, { name: `board:before-${n}`, id: 'sha256:mine' }]);
    const stay = await b.does((p) => p.tidy(names));
    assert.deepEqual(stay.map((n) => n.name), ['board:2', 'board:before-2', 'board:3', 'board:before-3', 'board:4', 'board:before-4']);
    assert.deepEqual(b.log().filter((l) => l.startsWith('image rm')), ['image rm board:before-1', 'image rm board:0', 'image rm board:1']);
    assert.ok(!b.log().some((l) => l.startsWith('image ls')), 'it goes by its own list');
  });

  test('the new docker-compose.yml is tried on the copy with all that it says, but without the name, port, network and data of the board', { timeout: 30_000 }, async () => {
    const b = await board();
    b.place.next = {
      service: {
        build: { context: '.' }, container_name: 'board', image: 'board:latest', user: 'nosuchuser', restart: 'unless-stopped', ports: [{ published: '8080', target: 8080 }], networks: { default: null },
        environment: { API_KEY: 'a$$b', BACKUP_DIR: '/backups' },
        volumes: [{ type: 'volume', source: 'data', target: '/data' }, { type: 'volume', source: 'backups', target: '/backups' }, { type: 'bind', source: '/code', target: '/code' }, { type: 'volume', source: 'more', target: '/more' }],
      },
    };
    const { services, volumes, networks } = b.place.composed({ volume: 'copy-new', image: 'sha256:new', own: { DB_PATH: '/data/kanban.db', BACKUP_DIR: '/data/backups' } });
    const [[name, it], ...others] = Object.entries(services);
    assert.deepEqual([others.length, networks], [0, undefined]);
    assert.notEqual(name, 'kanban', 'or it would be taken for the board');
    assert.equal(it.user, 'nosuchuser');
    assert.equal(it.network_mode, 'none');
    assert.equal(it.container_name, 'copy-new-board');
    assert.equal(it.image, 'sha256:new');
    assert.deepEqual([it.ports, it.networks, it.build, it.restart], [undefined, undefined, undefined, 'no']);
    assert.deepEqual(it.environment, { API_KEY: 'a$$b', BACKUP_DIR: '/data/backups', DB_PATH: '/data/kanban.db' });
    assert.deepEqual(it.volumes, [{ type: 'volume', source: 'copy', target: '/data' }, { type: 'bind', source: '/code', target: '/code', read_only: true }, { type: 'volume', target: '/more' }]);
    assert.deepEqual(volumes, { copy: { external: true, name: 'copy-new' } });
    assert.deepEqual(Object.keys(it.labels), ['ai-kanban.update', 'ai-kanban.update.by']);
  });
});
