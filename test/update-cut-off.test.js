// An update of the board that is cut off (KB-181): scripts/update-board.js, ended at each step of the exchange and of the way back as a power cut
// would end it. Then somebody starts the board by hand or runs the update again. The board has to run, and whatever anybody wrote has to be on it, or
// in a copy that is named. Without Docker (test/local-board.js); test/proof/update-board.js does some of it with Docker.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS } from '../src/db.js';
import { Later } from '../scripts/board-docker.js';
import { differences } from '../scripts/update-board.js';
import { takeLock } from '../scripts/update-lock.js';
import { readNote, writeNote } from '../scripts/update-note.js';
import { failure, updateKit } from './update-kit.js';

const { test, run, versions, ready, worksOnNew } = updateKit('an update that is cut off');

// The program is gone at this moment: nothing of it goes on, and what it had done and written down is all that there is.
async function cutOff(b, moment, opts = {}) {
  let unlock;
  const at = await new Promise((resolve) => {
    b.update({ watch: 0.2, hold: 0.1, ...opts }, {
      lock: (files) => (unlock = takeLock(files)),
      moment: async (name) => {
        if (name !== moment) return;
        resolve(name);
        await new Promise(() => {});
      },
    }).then(() => resolve('it went through'), (err) => resolve(err.message));
  });
  assert.equal(at, moment);
  // The operating system does that.
  unlock();
  await ended(b);
}
// What this process did for the board was done by one that has ended.
async function ended(b) {
  const gone = spawn('true');
  await once(gone, 'exit');
  writeNote(b.files, { ...readNote(b.files), pid: gone.pid, started: 1 });
}
// It gets no further than the tests, so that only what it does about the one before is looked at.
const again = (b) => {
  b.place.suite = { ...b.place.suite, passed: false, failed: ['test/a.test.js'] };
  return b.update().then(({ already }) => (already ? 'runs already' : 'went through'), (err) => err.message);
};
const has = (file, body) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare('SELECT COUNT(*) AS n FROM comments WHERE body = ?').get(body).n > 0;
  } finally {
    db.close();
  }
};
// On the board, or in a database that was named to whoever ran it.
function isKept(b, body, said = b.said()) {
  if (has(b.place.db, body)) return 'on the board';
  const aside = [...said.matchAll(/kanban\.db\.replaced-[\dT-]+/g)].map(([name]) => path.join(path.dirname(b.place.db), name));
  assert.ok(aside.some((file) => has(file, body)), `"${body}" is gone, and no copy with it was named:\n${said}`);
  return 'aside';
}
const comment = (b, body) => b.call('POST', '/api/tasks/APP-1/comments', { body }, 'ann');

// Up to here nothing but the board's being stopped, and then the new version comes in.
const THERE = ['before the stop', 'stopped', 'copied', 'open aside', 'before it opens', 'open is noted', 'folder is up', 'open'];
// After somebody worked on a new version that then went wrong.
const BACK = ['going back', 'stopped again', 'about to put data back', 'data is put back', 'data is back', 'folder is back', 'back'];
const MIXED = ['open is noted', 'folder is up', 'stopped again', 'data is put back', 'folder is back'];
for (const [moments, to] of [[THERE, 'good'], [BACK, 'harms-later']]) {
  for (const moment of moments) {
    const begin = async () => {
      const b = await ready({ to, live: { LIVE: '1' } });
      const was = await b.place.facts();
      const work = to === 'harms-later' ? worksOnNew(b) : null;
      await cutOff(b, moment, work ? { watchOpen: 30 } : {});
      if (work) assert.equal(await work.stop(), true, `somebody worked on the new one:\n${b.said()}`);
      return { b, was };
    };

    // A build is another version than the one that Docker Compose has only while the two are being exchanged.
    for (const build of [false, ...(MIXED.includes(moment) ? [true] : [])]) {
      test(`cut off at "${moment}", then docker compose up${build ? ' --build' : ''}: the board runs, and the next update leaves it alone`, { timeout: 90_000 }, async () => {
        const { b, was } = await begin();
        await b.place.byHand({ build });
        assert.equal((await b.place.ask('GET', '/api/health')).status, 200);
        await comment(b, 'A day of work');
        const asked = b.place.asked.length;
        const out = await again(b);
        assert.match(out, to === 'good' ? /^Stopped at step 2 of 8|^runs already$/ : /which went wrong when it was put there, on .*: Something changed that nobody did.*It stays|went wrong when it was put on this board/s);
        assert.ok(!b.place.asked.slice(asked).some((a) => ['stop', 'open'].includes(a)), 'it was never away');
        assert.match(b.said(), /The last update was cut off\. The board runs .*, and answers\. So it stays as it is/);
        assert.equal(isKept(b, 'A day of work'), 'on the board');
        assert.equal(isKept(b, 'Half of it is there'), 'on the board');
        if (to === 'harms-later') isKept(b, 'The other half is there now');
        else assert.deepEqual(differences(was, await b.place.facts()).filter((d) => !/instead of/.test(d)), []);
        assert.equal(readNote(b.files), null);
      });
    }

    test(`cut off at "${moment}", then the update again: the board runs, with all that was written or a copy of it`, { timeout: 90_000 }, async () => {
      const { b, was } = await begin();
      // The machine was off, so nothing of the board runs.
      if (['open', 'back', 'going back'].includes(moment)) await b.place.now?.end();
      const out = await again(b);
      assert.equal((await b.place.ask('GET', '/api/health')).status, 200);
      const { damage } = await b.place.facts({ check: true });
      assert.deepEqual(damage, []);
      if (to === 'harms-later') {
        isKept(b, 'The other half is there now');
        // It is known to go wrong, so it doesn't take the board away a second time.
        assert.match(out, /went wrong when it was put on this board, on .*: Something changed that nobody did/);
        assert.equal(b.place.now.dir, b.place.dirOf(versions.first), 'and it went back');
        assert.doesNotMatch(b.said(), /shows nothing that anybody did/);
      } else {
        assert.deepEqual(differences(was, await b.place.facts()), []);
        assert.match(out, /^Stopped at step 2 of 8/);
      }
      assert.equal(readNote(b.files), null);
    });
  }
}

test('killed again and again on the way back, it still ends with the old version, its data and one copy of what was done', { timeout: 90_000 }, async () => {
  const b = await ready({ to: 'harms-later', live: { LIVE: '1' } });
  const work = worksOnNew(b);
  await cutOff(b, 'about to put data back', { watchOpen: 30 });
  await work.stop();
  await cutOff(b, 'going back');
  await cutOff(b, 'data is put back');
  const out = await again(b);
  assert.match(out, /went wrong when it was put on this board/);
  assert.equal(b.place.now.dir, b.place.dirOf(versions.first));
  assert.equal(b.git('rev-parse', 'HEAD'), versions.first);
  assert.equal(isKept(b, 'The other half is there now'), 'aside');
  assert.equal(fs.readdirSync(path.dirname(b.place.db)).filter((f) => /replaced/.test(f)).length, 1, 'one copy, and nothing half done');
});

test('data is put back so that there is a board at every moment, and what is in its log comes along', { timeout: 60_000 }, async () => {
  const b = await ready();
  await b.place.stop();
  const { backup } = await b.place.keepData(b.place.image);
  // One that was killed: what was written last is only in the log beside the file.
  const db = new DatabaseSync(b.place.db);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; UPDATE comments SET body = 'Only in the log'");
  for (const end of ['', '-wal']) fs.copyFileSync(b.place.db + end, `${b.place.db}.killed${end}`);
  db.close();
  for (const end of ['', '-wal']) fs.renameSync(`${b.place.db}.killed${end}`, b.place.db + end);
  const aside = 'kanban.db.replaced-x';
  assert.equal(await b.place.isBack(b.place.image, aside), false);
  await b.place.putDataBack(b.place.image, backup, aside);
  assert.equal(await b.place.isBack(b.place.image, aside), true);
  assert.ok(has(b.place.db, 'Half of it is there'));
  assert.ok(has(path.join(path.dirname(b.place.db), aside), 'Only in the log'));
  // Once more changes nothing, whatever was done on the board since.
  await b.place.byHand();
  await comment(b, 'Later');
  await b.place.stop();
  await b.place.putDataBack(b.place.image, backup, aside);
  assert.ok(has(b.place.db, 'Later'));
  // Cut off after the copy got its name and before that took its place: it is done from the start, with what came since.
  fs.copyFileSync(path.join(b.place.home, 'backups', backup), path.join(path.dirname(b.place.db), 'kanban.db.replaced-y.next'));
  fs.linkSync(b.place.db, path.join(path.dirname(b.place.db), 'kanban.db.replaced-y'));
  assert.equal(await b.place.isBack(b.place.image, 'kanban.db.replaced-y'), false);
  await b.place.putDataBack(b.place.image, backup, 'kanban.db.replaced-y');
  assert.ok(has(path.join(path.dirname(b.place.db), 'kanban.db.replaced-y'), 'Later'));
  assert.ok(!has(b.place.db, 'Later'));
});

test('what leaves no entry in the record is in the copy, and it says so instead of that nobody did anything', { timeout: 60_000 }, async () => {
  const b = await ready({ to: 'harms-taught', live: { LIVE: '1' } });
  const lesson = (async () => {
    for (;;) {
      await new Promise((r) => setTimeout(r, 20));
      if (b.place.now?.dir === b.place.dirOf(b.next) && /^20/.test((await b.place.ask('POST', '/api/projects/APP/lessons', { text: 'Never on a Friday' }, { agent: 'ann' })).status)) return;
    }
  })();
  const err = await failure(b.update({ watchOpen: 20 }));
  await lesson;
  const [, aside] = /The database as it was left is (kanban\.db\.replaced-\S+), next to the board's own, also with what no record is kept of, such as a lesson\.$/.exec(err.message);
  assert.doesNotMatch(err.message, /nothing is lost|Nobody had done/);
  const db = new DatabaseSync(path.join(path.dirname(b.place.db), aside), { readOnly: true });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM lessons').get().n, 1);
  db.close();
});

test('a version that Docker cannot start leads back to the old one with its data, and is not tried again by itself', { timeout: 60_000 }, async () => {
  const b = await ready();
  const was = await b.place.facts();
  b.place.cantStart = (image) => (image === b.place.dirOf(versions.good) ? 'unable to find user nosuchuser' : '');
  const err = await failure(b.update());
  assert.match(err.message, /^Stopped at step 7 of 8\. unable to find user nosuchuser\nThe board is back on the version from before, with its data\./);
  assert.equal((await b.place.ask('GET', '/api/health')).status, 200);
  assert.deepEqual(differences(was, await b.place.facts()), []);
  assert.equal(b.place.now.dir, b.place.dirOf(versions.first));
  assert.equal(b.git('rev-parse', 'HEAD'), versions.first);
  const asked = b.place.asked.length;
  const next = await failure(b.update());
  assert.ok(!(next instanceof Later), 'so the lead makes a bug of it, and does not come back in 15 minutes');
  assert.match(next.message, /went wrong when it was put on this board, on [\d-]+ at [\d:]+ UTC: unable to find user nosuchuser\nSo it isn't tried again by itself.*--again/);
  assert.deepEqual(b.place.asked.slice(asked), [], 'and nothing of the board was touched');
  // A person who has put it right can say so.
  b.place.cantStart = null;
  assert.equal((await b.update({ again: true })).done, true);
  assert.equal((await b.update()).already, true);
});

test('when Docker can start neither version, the data stays as it is, the commands to go on by hand are there, and the next run goes on', { timeout: 90_000 }, async () => {
  const b = await ready();
  const was = await b.place.facts();
  let taken = false;
  b.place.cantStart = (image) => ((taken ||= image === b.place.dirOf(versions.good)) ? 'port is already allocated' : '');
  let err = await failure(b.update());
  assert.match(err.message, /Going back failed: port is already allocated\nTHE BOARD MAY BE DOWN\. Run npm run update-board again/);
  const commands = err.message.split('\n').filter((l) => /^ {2}(docker|git) /.test(l));
  assert.deepEqual(commands.map((c) => c.trim().split(' ').slice(0, 3).join(' ')), ['docker tag local:before-' + versions.good.slice(0, 12), 'docker compose stop', 'docker compose up']);
  assert.ok(commands.every((c) => !/[.:,]$/.test(c)), 'each can be copied as it is');
  // Still taken: nothing is lost by trying.
  await ended(b);
  err = await failure(b.update());
  assert.ok(err instanceof Later);
  assert.match(err.message, /The board couldn't be started: port is already allocated\nIts data is as it was left\./);
  assert.ok(readNote(b.files).unfinished);
  await ended(b);
  b.place.cantStart = null;
  assert.match(await again(b), /went wrong when it was put on this board/);
  assert.equal((await b.place.ask('GET', '/api/health')).status, 200);
  assert.deepEqual(differences(was, await b.place.facts()), []);
  assert.equal(readNote(b.files), null);
});

test('work on a new version isn\'t taken off the board because Docker can\'t start that', { timeout: 60_000 }, async () => {
  const b = await ready();
  await cutOff(b, 'open');
  await comment(b, 'A day of work');
  await b.place.stop();
  b.place.cantStart = () => 'port is already allocated';
  const err = await failure(b.update());
  assert.match(err.message, /The board couldn't be started: port is already allocated\nIts data is as it was left/);
  assert.doesNotMatch(err.message, / restore | tag /);
  assert.ok(has(b.place.db, 'A day of work'));
  await ended(b);
  b.place.cantStart = null;
  assert.equal(await again(b), 'runs already');
  assert.ok(has(b.place.db, 'A day of work'));
});

test('of two updates at the same time or seconds apart one does it, and the other says so and changes nothing', { timeout: 60_000 }, async () => {
  const b = await ready();
  const refused = [];
  const second = async () => {
    const asked = b.place.asked.length;
    const note = fs.readFileSync(path.join(b.files.data, 'update.json'), 'utf8');
    const err = await failure(b.update());
    assert.ok(err instanceof Later);
    refused.push(err.message);
    assert.equal(b.place.asked.length, asked);
    assert.equal(fs.readFileSync(path.join(b.files.data, 'update.json'), 'utf8'), note);
  };
  const both = await Promise.allSettled([b.update({}, { moment: async (at) => ['before the stop', 'open aside', 'folder is up'].includes(at) && second() }), b.update()]);
  assert.deepEqual(both.map((r) => r.status), ['fulfilled', 'rejected']);
  for (const said of [both[1].reason.message, ...refused]) assert.match(said, /^Another update is under way( \(process \d+\))?\. This one has changed nothing\.$/);
  assert.equal(refused.length, 3);
  assert.equal(b.place.asked.filter((a) => a === 'stop').length, 1);
  assert.equal(b.place.now.dir, b.place.dirOf(versions.good));
});

test('the lock is free as soon as the process that has it is gone, however it ended', { timeout: 30_000 }, async () => {
  const b = await ready();
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', `import { takeLock } from ${JSON.stringify(new URL('../scripts/update-lock.js', import.meta.url).href)}; globalThis.free = takeLock(${JSON.stringify(b.files)}); console.log(Boolean(free)); setInterval(() => {}, 1000);`], { stdio: ['ignore', 'pipe', 'inherit'] });
  assert.equal(String((await once(child.stdout, 'data'))[0]).trim(), 'true');
  assert.match((await failure(b.update())).message, /^Another update is under way/);
  child.kill('SIGKILL');
  await once(child, 'exit');
  const free = takeLock(b.files);
  assert.equal(typeof free, 'function');
  assert.equal(takeLock(b.files), null);
  free();
});

for (const when of ['while the new version is built', 'right before the exchange']) {
  test(`a board that somebody starts anew ${when} stays as it is`, { timeout: 60_000 }, async () => {
    const b = await ready({ to: 'same-schema' });
    const byHand = async () => {
      b.git('checkout', '-q', '-b', 'mine', versions.good);
      await b.place.byHand({ build: true });
      b.git('checkout', '-q', 'main');
      await comment(b, 'On the one that I started');
      return 'none';
    };
    const { testOnLinux } = b.place;
    const early = when.startsWith('while');
    if (early) b.place.testOnLinux = async (...args) => (await byHand(), testOnLinux.apply(b.place, args));
    const err = await failure(b.update({}, { ...(!early && { loopCommand: { before: byHand, after: async () => '' } }) }));
    assert.ok(err instanceof Later, err.message);
    assert.match(err.message, /Somebody has started the board anew meanwhile.*Nothing on your board has changed\.$/s);
    assert.equal(b.place.now.dir, b.place.dirOf(versions.good));
    assert.ok(has(b.place.db, 'On the one that I started'));
  });
}

test('a project that the Director deletes while the new version is watched stays deleted, and the update stays', { timeout: 60_000 }, async () => {
  const b = await ready();
  const out = await b.update({ watchOpen: 2 }, { moment: async (at) => at === 'open' && b.call('DELETE', '/api/projects/GARDEN') });
  assert.equal(out.done, true);
  assert.match(b.said(), /human deleted the project GARDEN\. The backup still has it/);
  assert.deepEqual(Object.keys((await b.place.facts()).projects), ['APP']);
});

run();
