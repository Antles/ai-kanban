// An update of the board while the disk is full (KB-216): scripts/update-board.js. From a certain step on nothing can be written into data/, or into the
// repo either. Afterwards the old or the new version has to run, or the last lines have to say how to get the old one back. Without Docker
// (test/local-board.js).
import { after, before, mock } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Later } from '../scripts/board-docker.js';
import { differences } from '../scripts/update-board.js';
import { readNote, writeNote } from '../scripts/update-note.js';
import { failure, updateKit } from './update-kit.js';

const { test, run, versions, ready, leadOf, worksOnNew } = updateKit('an update on a full disk');

// Folders that have no room. The programs of the stand-in board write elsewhere, as Docker has a disk of its own on many computers.
const full = new Set();
before(() => {
  const real = fs.writeFileSync;
  mock.method(fs, 'writeFileSync', (file, ...more) => {
    if ([...full].some((dir) => String(file).startsWith(dir + path.sep))) throw Object.assign(new Error(`ENOSPC: no space left on device, open '${file}'`), { code: 'ENOSPC' });
    return real(file, ...more);
  });
});
after(() => mock.restoreAll());

// Updates it on a disk that is full from this step on. git: that of the repo is too, so git can't move the folder. Returns {ok} or {err}.
async function onFullDisk(b, at, { git = false } = {}, opts = {}) {
  const lock = path.join(b.dir, '.git', 'index.lock');
  // As DockerBoard does around each call: which program of Docker's is at it is written down.
  for (const name of ['stop', 'open']) {
    const real = b.place[name];
    b.place[name] = async (...args) => {
      b.place.onChange?.(null);
      return real.apply(b.place, args).finally(() => b.place.onChange?.(null));
    };
  }
  const moment = async (name) => {
    if (name !== at) return;
    full.add(b.files.data);
    if (git) fs.closeSync(fs.openSync(lock, 'w'));
  };
  const out = await b.update({ watch: 0.2, hold: 0.1, ...opts }, { retryMs: 10, moment }).then((ok) => ({ ok }), (err) => ({ err }));
  assert.ok(full.has(b.files.data), `it got to "${at}"`);
  return { ...out, room: () => (full.delete(b.files.data), fs.rmSync(lock, { force: true })) };
}
const runs = async (b) => ((await b.place.ask('GET', '/api/health')).status === 200 ? Object.keys(versions).find((v) => b.place.dirOf(versions[v]) === b.place.now.dir) : 'nothing');
// It gets no further than the tests, so that only what it does about the one before is looked at.
const again = (b) => {
  b.place.suite = { ...b.place.suite, passed: false, failed: ['test/a.test.js'] };
  return b.update().then(() => 'went through', (err) => err.message);
};

const THERE = ['before the stop', 'stopped', 'copied', 'open aside', 'before it opens', 'open is noted', 'folder is up', 'open'];
for (const at of THERE) {
  // Up to where the new version is written down as the one that opens, nothing had touched the data. From there on it goes through.
  const through = THERE.indexOf(at) >= THERE.indexOf('open is noted');
  test(`full from "${at}" on, the ${through ? 'new' : 'old'} version runs afterwards`, { timeout: 90_000 }, async () => {
    const b = await ready();
    const was = await b.place.facts();
    const { ok, err, room } = await onFullDisk(b, at);
    assert.deepEqual([await runs(b), Boolean(ok?.done)], [through ? 'good' : 'first', through], err?.message);
    assert.deepEqual(differences(was, await b.place.facts()), []);
    assert.equal(readNote(b.files), null, 'nothing is left to go on with');
    if (through) assert.match(b.said(), /There was no room to write down which images this has made/);
    else {
      assert.match(err.message, /^Stopped at step 7 of 8\. ENOSPC: no space left on device.*\nThe board is back on the version from before, and nothing had touched its data\.$/s);
      assert.ok(err instanceof Later, 'the version is not to blame, so the lead may try it again later');
      assert.equal(b.git('rev-parse', 'HEAD'), versions.first);
    }
    room();
  });
}

for (const at of ['folder is up', 'going back']) {
  test(`full from "${at}" on, a version that does not start leads back to the old one`, { timeout: 90_000 }, async () => {
    const b = await ready({ to: 'wont-open', live: { LIVE: '1' } });
    const was = await b.place.facts();
    const { err, room } = await onFullDisk(b, at);
    assert.equal(await runs(b), 'first', err?.message);
    assert.match(err.message, /The board is back on the version from before, with its data\./);
    assert.deepEqual(differences(was, await b.place.facts()), []);
    assert.deepEqual([readNote(b.files), b.git('rev-parse', 'HEAD')], [null, versions.first]);
    room();
  });
}

for (const at of ['open', 'about to put data back']) {
  test(`full from "${at}" on, one that goes wrong later does too, and what was done on it is named`, { timeout: 90_000 }, async () => {
    const b = await ready({ to: 'harms-later', live: { LIVE: '1' } });
    const { done } = worksOnNew(b);
    const { err, room } = await onFullDisk(b, at, {}, { watchOpen: 20 });
    await done;
    assert.equal(await runs(b), 'first', err?.message);
    assert.match(err.message, /The board is back on the version from before, with its data\..*ann made APP-6\n.*The database as it was left is kanban\.db\.replaced-/s);
    const there = fs.readdirSync(path.join(b.files.data, 'updates')).length > 0;
    assert.equal(/There was no room for a file with all that was written\./.test(err.message), !there);
    assert.equal(there, at !== 'open', 'the second time there was still room when it was written');
    assert.equal(readNote(b.files), null);
    room();
  });
}

test('when git has no room either, the old version starts all the same, and it says how to move the folder back', { timeout: 60_000 }, async () => {
  const b = await ready({ to: 'wont-open', live: { LIVE: '1' } });
  const { err, room } = await onFullDisk(b, 'folder is up', { git: true });
  assert.equal(await runs(b), 'first', err.message);
  const [, command] = /stays at \w+, since git couldn't move it back \(.*index\.lock.*\)\. Once it can: (git reset --keep \w+)\./.exec(err.message);
  room();
  b.git(...command.split(' ').slice(1));
  assert.equal(b.git('rev-parse', 'HEAD'), versions.first);
});

test('when no version starts and nothing can be written, the last lines say what to do, and the next run goes on from there', { timeout: 90_000 }, async () => {
  const b = await ready({ to: 'wont-open', live: { LIVE: '1' } });
  const was = await b.place.facts();
  let stuck = false;
  b.place.cantStart = () => (stuck ? 'no space left on device' : '');
  const real = b.place.open;
  b.place.open = async (...args) => ((stuck = true), real.apply(b.place, args));
  const { err, room } = await onFullDisk(b, 'folder is up');
  assert.equal(await runs(b), 'nothing');
  assert.match(err.message, /THE BOARD MAY BE DOWN\. Run npm run update-board again/);
  const commands = err.message.split('\n').filter((l) => /^ {2}(docker|git) /.test(l)).map((l) => l.trim());
  assert.ok(commands[0].startsWith('docker tag local:before-') && commands.at(-1) === 'docker compose up -d --no-build', commands.join('\n'));
  assert.ok(readNote(b.files), 'what was written down before the disk was full is still there');
  // The program has ended.
  const gone = spawn('true');
  await once(gone, 'exit');
  full.delete(b.files.data);
  writeNote(b.files, { ...readNote(b.files), pid: gone.pid, started: 1 });
  full.add(b.files.data);
  // Still full: it tells the same, and doesn't advise to start the version that doesn't.
  const still = await failure(b.update({}, { retryMs: 10 }));
  assert.match(still.message, /docker compose up -d --no-build/);
  assert.doesNotMatch(still.message, /Start it with "docker compose up -d" first/);
  room();
  b.place.open = real;
  b.place.cantStart = null;
  assert.match(await again(b), /a\.test\.js|went wrong when it was put on this board/);
  assert.equal(await runs(b), 'first');
  assert.deepEqual(differences(was, await b.place.facts()), []);
  assert.equal(readNote(b.files), null);
});

test('with too little room it does not begin, and a lead that was not asked is not left waiting', { timeout: 60_000 }, async () => {
  const b = await ready();
  const was = b.place.now.child.pid;
  const lead = await leadOf(b, 'APP', true);
  const err = await failure(b.update({}, { freeRoom: () => 30 * 1024 ** 2 }));
  assert.ok(err instanceof Later);
  assert.match(err.message, /The disk of this computer is nearly full: 30 MB are free, and at least 100 are needed.* Nothing on your board has changed\./);
  assert.deepEqual([b.place.now.child.pid, readNote(b.files), lead.exitCode], [was, null, null]);
});

test('data is not exchanged under a board that somebody started meanwhile', { timeout: 60_000 }, async () => {
  const b = await ready();
  await b.place.stop();
  const { backup } = await b.place.keepData(b.place.image);
  await b.place.byHand();
  await b.call('POST', '/api/tasks/APP-1/comments', { body: 'A day of work' }, 'ann');
  await assert.rejects(b.place.putDataBack(b.place.image, backup, 'kanban.db.replaced-x'), /Somebody has started the board meanwhile, so its data stays as it is/);
  await b.place.stop();
  await b.place.byHand();
  const db = new DatabaseSync(b.place.db, { readOnly: true });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM comments WHERE body = 'A day of work'").get().n, 1);
  db.close();
});
run();
