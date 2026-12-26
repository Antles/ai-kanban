// The one command that brings the main branch to the board that people use (KB-152): scripts/update-board.js, whole, on a real board of the
// version from before, one of the next, and agents that work on it meanwhile. Only Docker is left out (test/local-board.js);
// test/proof/update-board.js tries that part. What happens when it is cut off is in test/update-cut-off.test.js.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS } from '../src/db.js';
import { DockerBoard, Later } from '../scripts/board-docker.js';
import { thisProcess } from '../scripts/processes.js';
import { differences, doneSince, unexplained } from '../scripts/update-board.js';
import { afterUpdate, askedToFinish, readNote, writeNote } from '../scripts/update-note.js';
import { tempRepo } from './helpers.js';
import { NEXT, failure, updateKit } from './update-kit.js';

const { test, run, versions, ready, leadOf, untouched, worksOnNew, dir } = updateKit('updating a board');

test('one command brings a board in use to the next version: loops, claims and all that is written stay', { timeout: 120_000 }, async () => {
  const b = await ready();
  const was = await b.place.facts();
  assert.equal(was.version, MIGRATIONS.length);
  // Agents that know nothing of it: one asks for turns and waits for them, one works. While the board is away they try again.
  const over = new AbortController();
  const did = { turns: 0, beats: 0, away: 0 };
  const agent = async (fn) => {
    while (!over.signal.aborted) {
      (await fn()) || (did.away += 1);
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const agents = [
    agent(async () => {
      const { status, body } = await b.place.ask('POST', '/api/projects/APP/loop/next', { agent: 'bob', wait_seconds: 1 }, { agent: 'bob' });
      if (status === 200) assert.notEqual(body.action, 'stop', body.reason);
      return status === 200 && (did.turns += 1);
    }),
    agent(async () => (await b.place.ask('POST', '/api/tasks/APP-1/heartbeat', { minutes: 120 }, { agent: 'ann' })).status === 200 && (did.beats += 1)),
  ];
  const out = await b.update();
  const said = b.said();
  over.abort();
  await Promise.all(agents);

  assert.equal(out.to, versions.good);
  for (let step = 1; step <= 8; step++) assert.match(said, new RegExp(`^${step}/8  `, 'm'));
  assert.deepEqual(b.place.asked, ['test 22.13', 'build', 'copies', 'keep', 'stop', 'aside', 'open', 'tidy']);
  assert.match(said, /2 projects and 5 tasks are the same in every column, and the database went from version \d+ to \d+/);
  assert.match(said, /1 running loop and 2 claims: the same in both versions after 1 seconds/);
  assert.match(said, /APP-1: a heartbeat keeps the claim/);
  assert.match(said, /APP: ann asked for a turn and got "\w+" after \d+ seconds, as in the version that runs now/);
  assert.match(said, /the database is sound/);
  assert.match(said, /the board was away for \d+\.\d seconds/);

  const is = await b.place.facts({ check: true });
  assert.equal(is.version, NEXT);
  assert.deepEqual(is.damage, []);
  assert.equal(is.loops[0].status, 'running');
  assert.deepEqual(is.claims.map((c) => [c.task, c.assignee, c.reviewer, c.hold_ms]), was.claims.map((c) => [c.task, c.assignee, c.reviewer, c.hold_ms]));
  assert.deepEqual(is.projects, was.projects);
  assert.ok(did.turns > 2 && did.beats > 10 && did.away > 0, JSON.stringify(did));
  assert.equal(b.git('rev-parse', 'HEAD'), versions.good, 'the folder that the lead runs from is up to date too');
  assert.deepEqual(await b.place.left(), [], 'the copies are gone');
  assert.equal(readNote(b.files), null);
  // The data from before, once: the new version took this copy for the one that it makes before an upgrade.
  assert.deepEqual(fs.readdirSync(path.join(b.place.home, 'backups')).filter((f) => f.endsWith('.db')), [out.backup]);

  // Once more: there is nothing to do.
  assert.equal((await b.update({ from: '' })).already, true);
});

test('a version that loses something is found on the copy, and the board has noticed nothing', { timeout: 60_000 }, async () => {
  const b = await ready({ to: 'loses-comments' });
  const { pid } = b.place.now.child;
  const err = await failure(b.update());
  assert.match(err.message, /^Stopped at step 4 of 8\. On a copy of your data, the new version changes what is on the board:\n  APP has 0 instead of 1 comments\. Nothing on your board has changed\.$/);
  await untouched(b, pid);
});

test('a version that stops a running loop is found on the copy too', { timeout: 60_000 }, async () => {
  const b = await ready({ to: 'pauses' });
  const { pid } = b.place.now.child;
  const err = await failure(b.update());
  assert.match(err.message, /^Stopped at step [45] of 8\. .*(another status|the loop of APP is paused \(It got that wrong\) in the new version, and running in the one that runs now)/s);
  await untouched(b, pid);
});

test('tests that fail, a key and the name of another project each stop it at the first look, without saying the word', { timeout: 60_000 }, async () => {
  const b = await ready({ to: 'keyed' });
  const { pid } = b.place.now.child;
  let err = await failure(b.update());
  assert.match(err.message, /^Stopped at step 1 of 8\. This shouldn't be in there:\n  src\/key\.js:1: a GitHub token/);
  assert.doesNotMatch(err.message, /ghp_/);
  err = await failure(b.update({ commit: versions.named }));
  assert.match(err.message, /isn't on origin\/main/);
  b.git('--git-dir', `${b.dir}-origin`, 'update-ref', 'refs/heads/main', versions.named);
  err = await failure(b.update({ commit: '' }));
  assert.match(err.message, /docs\/notes\.md:1: the name of another project of yours/);
  assert.doesNotMatch(err.message, /Garden/);
  b.place.suite = { ...b.place.suite, passed: false, failed: ['test/a.test.js'], output: 'not ok 1' };
  err = await failure(b.update({ commit: '', allow: ['secret garden'] }));
  assert.match(err.message, /^Stopped at step 2 of 8\. test\/a\.test\.js fails on Linux with Node 22\.13, twice:\nnot ok 1/);
  b.place.suite = { ...b.place.suite, passed: true };
  await b.call('PATCH', '/api/projects/APP', { checks: [{ name: 'tests', command: 'echo broken here; exit 1', required: true }] });
  err = await failure(b.update({ commit: '', allow: ['Secret Garden'] }));
  assert.match(err.message, /tests fails here, twice:\nbroken here/);
  await untouched(b, pid);
});

test('what was taken out again on the way ends the first run, and every run says what it could not look at', { timeout: 60_000 }, async () => {
  const b = await ready({ to: 'taken-out' });
  const { pid } = b.place.now.child;
  b.place.suite = { ...b.place.suite, passed: false, failed: ['test/a.test.js'] };
  let err = await failure(b.update());
  assert.match(err.message, /^Stopped at step 1 of 8\. This shouldn't be in there:\n {2}src\/key\.js:1 as commit \w+ had it: a GitHub token\n/m);
  assert.match(err.message, /the name of a file in commit \w+: the name of another project of yours/);
  assert.match(err.message, /is on main already, and can't be taken back by a new commit\. If it is a key, make a new one\./);
  err = await failure(b.update());
  assert.match(err.message, /^Stopped at step 2 of 8/);
  assert.match(b.said(), /Said before, and still there:\n.*src\/key\.js:1 as commit/);
  assert.match(b.said(), /: nothing else found in what this can read\n/);
  assert.match(b.said(), /It couldn't look at all of it\. Look at this yourself:\n {7}the texts of the pull requests: /);
  for (const file of ['shot', '…']) assert.ok(b.said().includes(`       docs/${file}.png: only the plain text in it was looked at`), b.said());
  assert.doesNotMatch(b.said() + err.message, /ghp_|secret-garden/i);
  await untouched(b, pid);
});

for (const [to, live, why] of [['wont-start', { LIVE: '1' }, /It didn't start\. What it said:.*No start today/s], ['harms-aside', {}, /The new version changes what is on the board:\n  APP has 0 instead of 1 comments/]]) {
  test(`what goes wrong before anybody can reach the new version takes nobody's work: ${to}`, { timeout: 60_000 }, async () => {
    const b = await ready({ to, live });
    const was = await b.place.facts();
    const err = await failure(b.update());
    assert.match(err.message, /^Stopped at step 7 of 8\./);
    assert.match(err.message, why);
    assert.match(err.message, /The board is back on the version from before, and nothing had touched its data\.$/);
    assert.equal(b.place.running, b.place.image);
    assert.deepEqual(differences(was, await b.place.facts()), []);
    assert.equal(b.git('rev-parse', 'HEAD'), versions.first);
    assert.equal(readNote(b.files), null);
  });
}

test('when a check fails after people are on it, the board goes back with its data, and it says what agents did meanwhile', { timeout: 120_000 }, async () => {
  const b = await ready({ to: 'harms-later', live: { LIVE: '1' } });
  const was = await b.place.facts();
  const work = worksOnNew(b);
  const err = await failure(b.update({ watchOpen: 20 }).finally(work.stop));
  assert.match(err.message, /^Stopped at step 8 of 8\. Something changed that nobody did:\n  The loop of APP is paused, and nobody did that: It got that wrong/);
  assert.match(err.message, /The board is back on the version from before, with its data\./);
  assert.match(err.message, /this was done on the new one, and isn't on the board any more:\n  \d\d:\d\d  ann wrote a comment on APP-1\n  \d\d:\d\d  ann made APP-6\n/);
  const file = /All that was written is in (\S+\.md)\. The database as it was left is (kanban\.db\.replaced-\S+), next/.exec(err.message);
  const kept = fs.readFileSync(file[1], 'utf8');
  assert.match(kept, /The other half is there now/);
  assert.match(kept, /APP-6: Found on the way[\s\S]*It breaks when it is empty/);
  assert.ok(fs.existsSync(path.join(path.dirname(b.place.db), file[2])));
  const is = await b.place.facts({ check: true });
  assert.deepEqual(differences(was, is), []);
  assert.deepEqual(is.damage, []);
  assert.equal(is.version, MIGRATIONS.length);
  assert.equal(b.place.running, b.place.image);
  assert.equal(b.git('rev-parse', 'HEAD'), versions.first);
});

test('without a person in front of it, it runs only where the Director has allowed that, and never on a team board', { timeout: 60_000 }, async () => {
  const b = await ready({ allowed: false });
  const { pid } = b.place.now.child;
  let err = await failure(b.update());
  assert.match(err.message, /^Nobody has allowed this without a person in front of it\. The Director can, in the settings of APP/);
  assert.deepEqual(b.place.asked, []);
  // An agent can't allow it, neither here nor in a project that it makes.
  let out = await b.place.ask('PATCH', '/api/projects/APP', { deliver_command: 'npm run update-board' }, { agent: 'ann' });
  assert.equal(out.status, 403);
  out = await b.place.ask('POST', '/api/projects', { key: 'MINE', name: 'Mine', deliver_command: 'npm run update-board' }, { agent: 'ann' });
  assert.equal(out.status, 403, JSON.stringify(out.body));
  // A person in a terminal needs no such setting. What they have not committed is not theirs to lose.
  fs.writeFileSync(path.join(b.dir, 'src', 'version-note.js'), 'mine');
  err = await failure(b.update({}, { terminal: true }));
  assert.ok(err instanceof Later);
  assert.match(err.message, /src\/version-note\.js in .* has changes that aren't committed, and the new version changes it too\. Commit them first\. Nothing on your board has changed/);
  fs.rmSync(path.join(b.dir, 'src', 'version-note.js'));
  // One at a time.
  writeNote(b.files, { ...thisProcess(), phase: 'trying' });
  err = await failure(b.update({}, { terminal: true }));
  assert.ok(err instanceof Later && /Another update is under way/.test(err.message));
  fs.rmSync(path.join(b.files.data, 'update.json'));
  await untouched(b, pid);
  b.place.ask = async () => ({ status: 200, body: { mode: 'team' } });
  assert.match((await failure(b.update({}, { terminal: true }))).message, /This is a team board/);
});

test('by hand too, users have the bets whose work is all there, also when a round went to the main branch as one commit without its history', { timeout: 60_000 }, async () => {
  const b = await ready({ to: 'same-schema' });
  // On the lead's branch: the work of two tasks, and what came after the round. The commit on the main branch has the files, and none of these.
  const onLead = (parent) => b.git('commit-tree', `${versions['same-schema']}^{tree}`, '-p', parent, '-m', 'Work');
  const one = onLead(versions.first);
  const two = onLead(one);
  const later = onLead(two);
  const works = [[one, two], [two, later], [versions['same-schema']], [null]];
  const keys = [];
  for (const [i, shas] of works.entries()) {
    const { key: epic } = await b.call('POST', '/api/projects/APP/epics', { title: `Bet ${i + 1}` });
    const tasks = [];
    for (const sha of shas) {
      const { key } = await b.call('POST', '/api/tasks', { project: 'APP', title: 'A part', status: 'todo', epic });
      await b.call('POST', `/api/tasks/${key}/move`, { status: 'done' });
      tasks.push([key, sha]);
    }
    keys.push([epic, tasks]);
  }
  const db = new DatabaseSync(b.place.db);
  const idOf = (key) => db.prepare('SELECT id FROM tasks WHERE project_id = 1 AND number = ?').get(Number(key.split('-')[1])).id;
  for (const [i, [epic, tasks]] of keys.entries()) {
    db.prepare("INSERT INTO bets (project_id, number, epic_id, kind, title, terms, state, authors, created_at, updated_at, accepted_at, built_at) VALUES (1, ?, ?, 'change', 'A bet', '{\"helps\":\"Builders\"}', 'built', '[\"ann\"]', '2026', '2026', '2026', '2026')").run(i + 1, idOf(epic));
    for (const [key, sha] of tasks) if (sha) db.prepare('UPDATE tasks SET handoff = ? WHERE id = ?').run(JSON.stringify({ submitted_by: 'ann', merged: { sha, at: '2026-12-01T00:00:00.000Z' } }), idOf(key));
  }
  db.prepare("INSERT INTO rounds (project_id, number, state, head_sha, pushed_sha, merged_sha, upto, created_at, updated_at) VALUES (1, 1, 'merged', ?, ?, ?, '2026', '2026', '2026')").run(two, versions['same-schema'], versions['same-schema']);
  db.close();

  await b.update();
  assert.match(b.said(), /your users have B-003 and B-001 now, and the lead checks next whether that helped/);
  const { bets } = await b.call('GET', '/api/projects/APP/bets');
  assert.deepEqual(Object.fromEntries(bets.map((x) => [x.ref, x.in_hands?.how ?? null])), { 'B-001': 'delivered', 'B-002': null, 'B-003': 'delivered', 'B-004': null });
});

test('leads are asked to finish, wait for the end, and go on: by themselves, or started again if they are of an older version', { timeout: 60_000 }, async () => {
  const b = await ready({ to: 'same-schema' });
  const [knows, older, elsewhere] = [await leadOf(b, 'NEW', true), await leadOf(b, 'OLD', false), await leadOf(b, 'FAR', false, { url: 'http://127.0.0.1:1' })];
  const started = [];
  const out = await b.update({}, { startLead: async (l) => (started.push(l.key), assert.equal(readNote(b.files), null, 'the update is over'), '/log') });
  assert.equal(out.done, true);
  assert.deepEqual(started, ['OLD']);
  assert.equal(older.exitCode, 0);
  assert.equal(knows.exitCode, null);
  assert.equal(elsewhere.exitCode, null, "another board's lead isn't asked");
  assert.match(b.said(), /the lead of NEW goes on by itself/);
  assert.match(b.said(), /the lead of OLD goes on in the background\. What it says is in \/log/);
});

test('where the next start of a lead brings its finished rounds to the main branch for the first time, it says so', { timeout: 60_000 }, async (t) => {
  const b = await ready({ to: 'same-schema' });
  const leads = [['BEFORE', 'develop', null], ['ONMAIN', 'main', null], ['KNOWN', 'develop', 'main']];
  for (const [key, base, main] of leads) {
    const repo = tempRepo({ named: true });
    t.after(() => repo.remove());
    repo.commit({ 'a.txt': 'a\n' }, 'start');
    repo.git('branch', 'develop');
    await b.call('POST', '/api/projects', { key, name: `${key} here`, repo_path: repo.dir, hands_off: true, merge_queue: true, base_branch: base, main_branch: main });
    await leadOf(b, key, key === 'ONMAIN', { at: { repo: repo.dir, base } });
  }
  // It is asked before that start, which sets the main branch.
  const startLead = async (l) => {
    await b.call('PATCH', `/api/projects/${l.key}`, { main_branch: 'main' });
    return '/log';
  };
  assert.equal((await b.update({}, { startLead })).done, true);
  const said = b.said().split('\n').map((l) => l.trim());
  const after = (line) => said[said.findIndex((l) => l.startsWith(line)) + 1];
  const news = /^new from its next start on: Finished rounds go to the branch main here \(nothing is pushed, so nobody else sees it\), after a final review by another agent\. To turn that off: npm run lead -- \S+ --rounds off$/;
  assert.match(after('the lead of BEFORE goes on in the background'), news);
  assert.match(after('the lead of ONMAIN goes on by itself'), news);
  assert.doesNotMatch(after('the lead of KNOWN goes on in the background'), /Finished rounds/);
});

test('whoever stops it before the exchange keeps the version that runs, also when the lead makes room at that very moment', { timeout: 60_000 }, async () => {
  const b = await ready({ to: 'same-schema' });
  const { pid } = b.place.now.child;
  const stopped = /^Stopped at step 7 of 8\. It was stopped\. Nothing on your board has changed\.$/;
  // Without a lead, while it looks for /kanban-loop.
  let stop = new AbortController();
  let err = await failure(b.update({}, { signal: stop.signal, loopCommand: { before: async () => (stop.abort(), 'none'), after: async () => assert.fail('it went on') } }));
  assert.ok(err instanceof Later);
  assert.match(err.message, stopped);
  await untouched(b, pid);
  // It is stopped while the leads finish their turns, and when it looks again, they have made room.
  const [knows, older] = [await leadOf(b, 'NEW', true, { long: true }), await leadOf(b, 'OLD', false, { long: true })];
  stop = new AbortController();
  const started = [];
  const moment = async (at) => {
    if (at !== 'waiting for the leads' || stop.signal.aborted) return;
    assert.equal(readNote(b.files).phase, 'leads');
    assert.match(b.said(), /the lead of OLD finishes the turns/);
    stop.abort();
    await Promise.all([knows.finish(), older.finish()]);
  };
  err = await failure(b.update({}, { signal: stop.signal, moment, startLead: async (l) => (started.push(l.key), '/log') }));
  assert.ok(stop.signal.aborted);
  assert.ok(err instanceof Later);
  assert.match(err.message, stopped);
  assert.equal(older.exitCode, 0, 'it had made room');
  assert.equal(knows.exitCode, null);
  assert.deepEqual(started, ['OLD'], 'the leads go on');
  assert.match(b.said(), /the lead of NEW goes on by itself/);
  assert.ok(!b.place.asked.includes('stop'), b.place.asked.join());
  await untouched(b, pid);
});

// The signal stays, so this is about all that comes after that moment too.
const stopsAt = (b, method) => {
  const stop = new AbortController();
  const real = b.place[method];
  b.place[method] = function (...args) {
    stop.abort();
    return real.apply(this, args);
  };
  return stop.signal;
};

test('an exchange that has begun goes to its end, whoever stops it', { timeout: 60_000 }, async () => {
  const b = await ready();
  const out = await b.update({}, { signal: stopsAt(b, 'toTheEnd') });
  assert.equal(out.done, true);
  assert.deepEqual(b.place.asked, ['test 22.13', 'build', 'copies', 'keep', 'stop', 'aside', 'open', 'tidy']);
  assert.equal((await b.place.facts()).version, NEXT);
  assert.match(b.said(), /The board runs \w+ now\./);
  assert.doesNotMatch(b.said(), /It was stopped/);
  assert.equal(readNote(b.files), null);
});

test('going back goes to its end too, whoever stops it', { timeout: 60_000 }, async () => {
  const b = await ready({ to: 'wont-open', live: { LIVE: '1' } });
  const was = await b.place.facts();
  const err = await failure(b.update({}, { signal: stopsAt(b, 'putDataBack') }));
  assert.match(err.message, /No start for everybody/);
  assert.match(err.message, /The board is back on the version from before, with its data\.\nThe record of the new one shows nothing that anybody did there\. The database as it was left is kanban\.db\.replaced-/);
  assert.equal(b.place.running, b.place.image);
  assert.ok(await b.place.runs());
  assert.deepEqual(differences(was, await b.place.facts()), []);
  assert.equal(readNote(b.files), null);
});

test('what is asked of Docker is refused or cut short once somebody has stopped it, and never during the exchange', { timeout: 30_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pretend-docker-'));
  const at = (file) => path.join(dir, file);
  // A board that runs. Docker says when it begins to stop it, and goes on once it is told to. No times: a busy machine would mix them up.
  fs.writeFileSync(at('running'), 'true\n');
  fs.writeFileSync(at('name'), 'c1\n');
  fs.writeFileSync(at('container'), JSON.stringify([{ Image: 'old', Name: '/board', Config: { Image: 'board:latest', Labels: { 'com.docker.compose.project': 'mine', 'com.docker.compose.project.config_files': '/code/docker-compose.yml' } }, NetworkSettings: {}, Mounts: [] }]));
  fs.writeFileSync(at('image'), JSON.stringify([{ Config: {} }]));
  fs.writeFileSync(at('docker'), `#!/bin/sh
cd '${dir}'
waits() { for i in $(seq 1000); do [ -f go ] && return; sleep 0.05; done; }
case "$*" in
  version*) echo 29 ;;
  "ps -a"*) echo "running $(cat name) mine" ;;
  *State.Running*) cat running ;;
  "inspect --format {{.Image}}"*) echo new ;;
  inspect*) cat container ;;
  "image inspect"*) cat image ;;
  stop*) echo > stopping; waits; echo false > running ;;
  compose*" up "*) echo true > running; echo c2 > name ;;
  exec*) cat > /dev/null; echo > asking; waits; echo '{"status":200,"body":{"ok":true}}' ;;
esac
`, { mode: 0o755 });
  const begun = async (file) => {
    while (!fs.existsSync(at(file))) await new Promise((r) => setTimeout(r, 20));
  };
  const { PATH } = process.env;
  process.env.PATH = `${dir}${path.delimiter}${PATH}`;
  try {
    const stop = new AbortController();
    const place = await DockerBoard.find('/code', { signal: stop.signal });
    await place.toTheEnd(async () => {
      const stopping = place.stop();
      await begun('stopping');
      stop.abort();
      fs.writeFileSync(at('go'), '');
      await stopping;
      assert.equal(await place.runs(), false);
      assert.deepEqual(await place.open('new'), { ok: true });
      assert.equal((await place.ask('GET', '/api/health')).status, 200);
      assert.equal((await place.facts()).status, 200);
    });
    assert.equal(place.container, 'c2');
    const stopped = (err) => err instanceof Later && err.message === 'It was stopped.';
    for (const what of ['look', 'runs', 'facts', 'ready', 'stop']) await assert.rejects(place[what](), stopped, what);
    await assert.rejects(place.ask('GET', '/api/health'), stopped);
    assert.equal(fs.readFileSync(at('running'), 'utf8'), 'true\n');
    // Cut short in the middle: an error too, and not taken for what Docker answered.
    const later = new AbortController();
    const other = await DockerBoard.find('/code', { signal: later.signal });
    for (const file of ['go', 'stopping', 'asking']) fs.rmSync(at(file));
    const both = [assert.rejects(other.stop(), stopped), assert.rejects(other.ask('GET', '/api/health'), stopped)];
    await Promise.all([begun('stopping'), begun('asking')]);
    later.abort();
    await Promise.all(both);
    assert.equal(fs.readFileSync(at('running'), 'utf8'), 'true\n');
  } finally {
    process.env.PATH = PATH;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a lead stays away while the version is exchanged, and only then', async () => {
  const files = { data: path.join(dir(), 'data') };
  assert.equal(await afterUpdate(files), false);
  writeNote(files, { ...thisProcess(), phase: 'trying', asked: [] });
  assert.equal(await afterUpdate(files), false, 'while it is tried, a lead can work');
  assert.equal(await askedToFinish(files), false);
  writeNote(files, { ...thisProcess(), phase: 'leads', asked: [process.pid] });
  assert.equal(await askedToFinish(files), true);
  let said = 0;
  const waiting = afterUpdate(files, { said: () => (said += 1), every: 20 });
  await new Promise((r) => setTimeout(r, 200));
  fs.rmSync(path.join(files.data, 'update.json'));
  assert.equal(await waiting, true);
  assert.equal(said, 1);
  // One that was killed keeps nobody away.
  writeNote(files, { pid: process.pid, started: 1, phase: 'exchange', asked: [] });
  assert.equal(await afterUpdate(files), false);
  fs.rmSync(path.join(files.data, 'update.json'));
});

test('what a board did by itself is told apart from what somebody did', () => {
  const claim = { task: 'APP-1', status: 'in_progress', assignee: 'ann', reviewer: null, hold_ms: null, quiet_since: Date.parse('2026-01-01T10:00:00Z') };
  const loop = { project: 'APP', status: 'running', mode: 'lead', goal: '', agents: ['ann'], iteration: 3, stop_reason: null };
  const was = { projects: { APP: { todo: 1 } }, loops: [loop], claims: [claim] };
  const act = (actor, action, detail = {}, at = '2026-01-01T11:00:00Z') => ({ actor, action, detail, at, project: 'APP', task: action.startsWith('loop') ? null : 'APP-1' });
  const seen = (more) => unexplained(was, { ...was, done: [], ...more });
  assert.deepEqual(seen({}), []);
  assert.deepEqual(seen({ projects: { APP: { todo: 0, done: 1 } } }), [], 'agents work');
  const paused = { loops: [{ ...loop, status: 'paused', stop_reason: 'Nobody has joined' }] };
  assert.match(seen(paused)[0], /The loop of APP is paused, and nobody did that: Nobody has joined/);
  assert.equal(seen({ ...paused, done: [act('system', 'loop_paused')] }).length, 1);
  assert.deepEqual(seen({ ...paused, done: [act('human', 'loop_updated')] }), []);
  assert.deepEqual(seen({ loops: [{ ...loop, status: 'paused', stop_reason: 'It ran for as long as it may (max_minutes)' }] }), []);
  assert.match(seen({ claims: [] })[0], /APP-1 is no longer with ann, and nobody gave it back/);
  assert.deepEqual(seen({ claims: [], done: [act('ann', 'submitted')] }), []);
  assert.deepEqual(seen({ claims: [], done: [act('system', 'claim_expired', { ttl_minutes: 60 })] }), [], 'it was due');
  assert.equal(seen({ claims: [], done: [act('system', 'claim_expired', { ttl_minutes: 90 })] }).length, 1, 'it was not');
  assert.match(differences(was, { ...was, loops: [{ ...loop, iteration: 4 }] })[0], /The loop of APP has another iteration \(4 instead of 3\)/);
  const said = doneSince({ done: [act('ann', 'submitted'), act('system', 'claim_expired')], comments: [], tasks: [{ task: 'APP-1', title: 'T', handoff: 'All of it', commit: 'abc' }] });
  assert.equal(said.count, 1);
  assert.match(said.brief[0], /^\d\d:\d\d  ann handed in APP-1$/);
  assert.match(said.long, /Handed in as commit abc:\n\nAll of it/);
});

run();
