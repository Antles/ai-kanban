// Two people, each with a machine of their own that has its own clone and runner, on one team board. docs/design/teams.md, section 8.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadAgents } from '../scripts/agents.js';
import { parseBridgeArgs, runAgents } from '../scripts/loop-bridge.js';
import { boardApi, createWorker } from '../scripts/loop-worker.js';
import { hasRunnerHere, runJob, runRunner, runnerClient } from '../scripts/runner.js';
import { assertGentle, fakeGitHub } from './fake-git-host.js';
import { cheapPasswords, commitOnBranch, startServer, tempRepo } from './helpers.js';
import { CHECK, workDir } from './runner-helpers.js';

const PASSWORD = 'correct horse battery';
cheapPasswords();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, check, ms = 15_000) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(25)) {
    const out = await check();
    if (out) return out;
  }
  throw new Error(`Waited in vain for ${what}`);
}

// A clone as on someone's machine, with commitOn(branch, files) → sha.
function machine(t, from) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-machine-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  execFileSync('git', ['clone', '-q', '-c', 'user.name=t', '-c', 'user.email=t@t', from, dir]);
  const commitOn = (branch, files) => commitOnBranch(dir, branch, files, 'main');
  return { dir, git, commitOn };
}

// ann (admin) and bob, each with an agent and a machine that has the project APP.
async function team(t, settings = {}) {
  const s = await startServer();
  const origin = tempRepo();
  t.after(async () => {
    await s.close();
    origin.remove();
  });
  origin.commit({ 'ok.txt': 'ok\n', 'a.txt': 'a\n' }, 'start');
  const as = (headers) => async (method, url, body) => {
    const res = await fetch(s.base + url, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, cookie: res.headers.get('set-cookie')?.split(';')[0], body: await res.json().catch(() => null) };
  };
  const ann = as({ cookie: (await as({ 'x-role': 'director' })('POST', '/api/team-mode', { username: 'ann', password: PASSWORD })).cookie });
  const invite = (await ann('POST', '/api/teams/1/invites', { role: 'member' })).body.secret;
  const bob = as({ cookie: (await as({})('POST', '/api/links/accept', { secret: invite, username: 'bob', password: PASSWORD })).cookie });
  const token = async (who, name, kind) => {
    const { body, status } = await who('POST', '/api/teams/1/tokens', { name, kind });
    assert.equal(status, 201, JSON.stringify(body));
    return Object.assign(as({ authorization: `Bearer ${body.token}` }), { id: body.id, secret: body.token });
  };
  const made = await ann('POST', '/api/projects', { key: 'APP', name: 'App', repo_source: 'runner', hands_off: true, checks: [CHECK], verification: true, ...settings });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const annMac = Object.assign(machine(t, origin.dir), { token: await token(ann, 'ann-mac', 'runner') });
  const bobLaptop = Object.assign(machine(t, origin.dir), { token: await token(bob, 'bob-laptop', 'runner') });

  // Does what is queued for a machine, once. Its log says what it did.
  const run = async (m, more = {}) => {
    const log = [];
    const opts = { url: s.base, projects: [], token: m.token.secret, repos: { APP: m.dir }, workDir, checkTimeoutMinutes: 1, once: true, ...more };
    // Doesn't wait a second for questions about code first.
    await runRunner(opts, { client: { ...runnerClient(opts), claimReads: async () => ({ reads: [] }) }, log: (line) => log.push(line) });
    return log.join('\n');
  };
  // Leaves only the part of a runner on that answers questions about code. Returns how to stop it: to the board the machine stays on, with
  // its jobs waiting.
  const readsFrom = async (m, name) => {
    const stop = new AbortController();
    const running = runRunner({ url: s.base, projects: [], token: m.token.secret, repos: { APP: m.dir }, workDir, signal: stop.signal, waitSeconds: 20 }, {
      client: { ...runnerClient({ url: s.base, token: m.token.secret, repos: { APP: m.dir }, signal: stop.signal }), claim: () => new Promise((r) => stop.signal.addEventListener('abort', () => r(null))), leave: async () => {} },
      log: () => {},
    });
    await until(name, () => s.app.kanban.reads.machines('APP').some((x) => x.name === name));
    const off = async () => (stop.abort(), await running, await until(`${name} to go`, () => !s.app.kanban.reads.machines('APP').some((x) => x.name === name)));
    t.after(off);
    return off;
  };
  const client = (m, more = {}) => runnerClient({ url: s.base, projects: [], token: m.token.secret, repos: { APP: m.dir }, ...more });
  const get = async (key) => (await ann('GET', `/api/tasks/${key}`)).body;
  // A task of this agent's, with work on that person's machine only, handed in while its runner can be asked.
  const submit = async (bot, m, files, name = m === annMac ? 'ann-mac' : 'bob-laptop') => {
    const { key } = (await ann('POST', '/api/tasks', { project: 'APP', title: 'Work', status: 'todo' })).body;
    await bot('POST', `/api/tasks/${key}/claim`, {});
    const commit = m.commitOn(`kanban/${key.toLowerCase()}`, files);
    const off = await readsFrom(m, name);
    const res = await bot('POST', `/api/tasks/${key}/submit`, { summary: 'Done', commit });
    await off();
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return { key, commit };
  };
  const db = s.app.kanban.db;
  return {
    s, db, ann, bob, annMac, bobLaptop, run, readsFrom, client, get, submit, origin, token,
    annBot: await token(ann, 'ann-claude', 'agent'),
    bobBot: await token(bob, 'bob-codex', 'agent'),
    // As if the owner's machine had its chance and was busy.
    overdue: () => db.exec("UPDATE runner_jobs SET created_at = '2020-01-01T00:00:00.000Z' WHERE status = 'queued'"),
    comments: async (key) => (await get(key)).comments.map((c) => c.body).join('\n'),
  };
}
// The same commits on both machines.
const share = (from, to, ...shas) => to.git('fetch', '-q', from.dir, ...shas);

test('two machines working at once never do the same job', async (t) => {
  const { db, annMac, bobLaptop, annBot, run, client, submit, overdue } = await team(t);
  const made = [];
  for (let i = 0; i < 6; i += 1) made.push(await submit(annBot, annMac, { [`f${i}.txt`]: `${i}\n` }));
  share(annMac, bobLaptop, ...made.map((m) => m.commit));
  overdue();
  const logs = await Promise.all([run(annMac, { concurrency: 3 }), run(bobLaptop, { concurrency: 3 })]);
  const did = logs.map((log) => made.filter((m) => log.includes(`${m.key}: verifying`)).map((m) => m.key));
  assert.deepEqual(did.flat().sort(), made.map((m) => m.key).sort(), 'every job was done, by one of them');
  assert.ok(did.every((d) => d.length), 'both had work');
  assert.deepEqual(db.prepare('SELECT DISTINCT attempts, status FROM runner_jobs').all().map((r) => ({ ...r })), [{ attempts: 1, status: 'passed' }], logs.join('\n---\n'));

  // And when both ask for the last job at the same moment, one gets it.
  const { commit } = await submit(annBot, annMac, { 'last.txt': 'x\n' });
  share(annMac, bobLaptop, commit);
  overdue();
  const asked = await Promise.all(Array.from({ length: 20 }, (_, i) => client(i % 2 ? annMac : bobLaptop).claim(0)));
  assert.equal(asked.filter(Boolean).length, 1);
});

test('a machine is only offered jobs for repositories it has', async (t) => {
  const { ann, annMac, bobLaptop, annBot, client, submit, overdue } = await team(t);
  const local = machine(t, annMac.dir);
  assert.equal((await ann('POST', '/api/projects', { key: 'DISK', name: 'On the board’s disk', repo_path: local.dir, hands_off: true, checks: [CHECK], verification: true })).status, 201);
  await submit(annBot, annMac, { 'b.txt': 'b\n' });
  overdue();
  const { key } = (await ann('POST', '/api/tasks', { project: 'DISK', title: 'T', status: 'todo' })).body;
  await annBot('POST', `/api/tasks/${key}/claim`, {});
  await annBot('POST', `/api/tasks/${key}/submit`, { summary: 'Done', commit: local.commitOn('w', { 'b.txt': 'b\n' }) });
  overdue();

  const claim = async (body) => (await bobLaptop.token('POST', '/api/runner/claim', body)).body.job?.project ?? null;
  assert.equal(await claim({ repos: [] }), null, 'it has none');
  assert.equal(await claim({ repos: ['WEB'] }), null, 'it has another');
  assert.equal(await claim({ repos: ['APP'], projects: ['DISK'] }), null, 'it was started for one it lacks');
  const machines = (await ann('GET', '/api/teams/1/tokens')).body;
  assert.deepEqual((machines.tokens ?? machines).find((m) => m.name === 'bob-laptop').projects, []);
  // The real client looks for the folder of a project on the board's disk by itself.
  const plain = client(bobLaptop, { repos: {} });
  assert.deepEqual((await plain.look()).keys, ['DISK']);
  assert.equal((await plain.claim(0)).project, 'DISK');
  // With a list, that is all it takes, unless its owner names another.
  assert.deepEqual((await client(bobLaptop).look()).keys, ['APP']);
  assert.deepEqual((await client(bobLaptop, { projects: ['DISK'] }).look()).keys, ['APP', 'DISK']);
  const elsewhere = client(annMac, { repos: {} });
  fs.renameSync(local.dir, `${local.dir}-gone`);
  t.after(() => fs.rmSync(`${local.dir}-gone`, { recursive: true, force: true }));
  assert.deepEqual(await elsewhere.look().then(({ keys, elsewhere: e }) => ({ keys, e })), { keys: [], e: { DISK: local.dir } });
  assert.equal(await elsewhere.claim(0), null);
  // One from before version 1 doesn't say what it has: it gets what is on the board's disk, as before, and nothing that isn't.
  assert.equal(await claim({}), null);
});

test('when a machine disappears in the middle of a job another does it, and the late result is ignored', async (t) => {
  const { db, annMac, bobLaptop, annBot, client, submit, run, get } = await team(t);
  const { key, commit } = await submit(annBot, annMac, { 'b.txt': 'b\n' });
  share(annMac, bobLaptop, commit);
  const gone = client(annMac);
  const job = await gone.claim(0);
  assert.equal(job.task.key, key);
  assert.equal(await client(bobLaptop).claim(0), null, 'it is being done');
  db.exec("UPDATE runner_jobs SET heartbeat_at = '2020-01-01T00:00:00.000Z'; UPDATE runners SET last_seen_at = '2020-01-01T00:00:00.000Z' WHERE name = 'ann-mac'");
  await client(bobLaptop).claim(0); // Notices, and leaves it a moment, as after any trouble.
  db.exec('UPDATE runner_jobs SET not_before = NULL');
  await run(bobLaptop);
  const late = { status: 'failed', checks: [{ name: 'test', passed: false, output_tail: 'late' }], lease: job.lease };
  await assert.rejects(gone.finish(job.id, late), /stop working on it/);
  await assert.rejects(gone.heartbeat(job.id, job.lease), /stop working on it/);
  const { status, verification } = await get(key);
  assert.deepEqual([status, verification.state, verification.machine, verification.owner], ['review', 'passed', 'bob-laptop', 'bob']);
});

test('a late result is told apart even when the same machine has the job again', async (t) => {
  const { db, annMac, annBot, client, submit, get } = await team(t);
  const { key } = await submit(annBot, annMac, { 'b.txt': 'b\n' });
  const asleep = client(annMac);
  const first = await asleep.claim(0);
  db.exec("UPDATE runner_jobs SET heartbeat_at = '2020-01-01T00:00:00.000Z'");
  await client(annMac).claim(0);
  db.exec('UPDATE runner_jobs SET not_before = NULL');
  const second = await client(annMac).claim(0);
  assert.equal(second.id, first.id);
  assert.notEqual(second.lease, first.lease);
  await assert.rejects(asleep.finish(first.id, { status: 'failed', checks: [], lease: first.lease }), /handed out again since/);
  assert.equal((await get(key)).verification.state, 'running');
  await client(annMac).finish(second.id, { status: 'passed', checks: [{ name: 'test', passed: true }], lease: second.lease });
  assert.equal((await get(key)).verification.state, 'passed');
});

test('revoking one machine leaves the others working, and they take over at once', async (t) => {
  const { ann, annMac, bobLaptop, annBot, client, submit, get, run } = await team(t);
  const { key, commit } = await submit(annBot, annMac, { 'b.txt': 'b\n' });
  share(annMac, bobLaptop, commit);
  const job = await client(annMac).claim(0);
  assert.ok(job);
  // bob's machine is waiting for work when it happens.
  const waiting = client(bobLaptop).claim(20);
  await wait(200);
  assert.equal((await ann('DELETE', `/api/tokens/${annMac.token.id}`)).status, 200);
  const taken = await waiting;
  assert.deepEqual([taken.id, taken.attempt], [job.id, 1]);
  await assert.rejects(client(annMac).finish(job.id, { status: 'failed', checks: [], lease: job.lease }), (err) => err.status === 401);
  await client(bobLaptop).finish(taken.id, { status: 'passed', checks: [{ name: 'test', passed: true }], lease: taken.lease });
  assert.equal((await get(key)).verification.machine, 'bob-laptop');
  assert.equal(await run(bobLaptop), '');
  const { machines } = (await ann('GET', '/api/projects/APP/runner')).body;
  assert.deepEqual(machines.map((m) => [m.name, m.owner, m.online]), [['bob-laptop', 'bob', true]]);
});

test('a machine whose runner is stopped is offline at once, and keeps its place in the list', async (t) => {
  const { s, ann, annMac } = await team(t);
  const machines = async () => (await ann('GET', '/api/projects/APP/runner')).body.machines.map((m) => [m.name, m.online]);
  const stop = new AbortController();
  const running = runRunner({ url: s.base, projects: [], token: annMac.token.secret, repos: { APP: annMac.dir }, workDir, signal: stop.signal, waitSeconds: 20 }, { log: () => {} });
  t.after(async () => (stop.abort(), await running));
  await until('ann-mac', async () => (await machines()).some(([name, online]) => name === 'ann-mac' && online));
  stop.abort();
  await running;
  assert.deepEqual(await machines(), [['ann-mac', false]]);
});

test('results say which machine they came from and whose it is', async (t) => {
  const { ann, annMac, bobLaptop, annBot, bobBot, submit, run, get, comments } = await team(t, { merge_queue: true });
  const { key } = await submit(annBot, annMac, { 'b.txt': 'b\n' });
  await run(annMac);
  await bobBot('POST', `/api/tasks/${key}/review`, { verdict: 'accept', feedback: 'Read it' });
  await run(annMac);
  const { status, handoff } = await get(key);
  assert.equal(status, 'done');
  for (const part of [handoff.proof, handoff.merged]) assert.deepEqual([part.machine, part.owner], ['ann-mac', 'ann']);
  const { recent } = (await ann('GET', '/api/projects/APP/runner')).body;
  assert.deepEqual(recent.map((j) => [j.kind, j.machine, j.owner]), [['merge', 'ann-mac', 'ann'], ['verify', 'ann-mac', 'ann']]);
  const log = (await ann('GET', `/api/activity?task=${key}`)).body;
  for (const action of ['verified', 'merged']) assert.equal(log.find((a) => a.action === action).detail.machine, 'ann-mac');
  const bad = await submit(bobBot, bobLaptop, { 'ok.txt': 'broken\n' });
  await run(bobLaptop);
  assert.match(await comments(bad.key), /`test` failed[\s\S]*Seen on bob-laptop, bob's machine\./);
});

test('the agent’s own machine is asked first, and a commit that is nowhere else waits for it', async (t) => {
  const { annMac, bobLaptop, annBot, run, submit, get, overdue } = await team(t);
  const { key } = await submit(annBot, annMac, { 'b.txt': 'b\n' });
  // ann's machine is on: bob's leaves it the job, for a while.
  assert.equal(await run(bobLaptop), '');
  overdue();
  const log = await run(bobLaptop);
  assert.match(log, /not_here \(left for ann-mac\): Commit \w+ isn't in the repo/);
  assert.equal(log.includes(bobLaptop.dir), false);
  const waiting = await get(key);
  assert.deepEqual([waiting.status, waiting.rework, waiting.verification.state, waiting.verification.attempts], ['review', false, 'queued', 0]);
  assert.equal(await run(bobLaptop), '', 'it isn’t asked again at once');
  await run(annMac);
  assert.equal((await get(key)).verification.machine, 'ann-mac');
});

test('the board says which machine work waits for', async (t) => {
  const { db, ann, annMac, bobLaptop, annBot, bobBot, run, readsFrom, submit, get, overdue } = await team(t);
  await ann('POST', '/api/projects/APP/loop/start', { goal: 'Ship', participants: ['ann-claude', 'bob-codex'] });
  const { key } = await submit(annBot, annMac, { 'b.txt': 'b\n' });
  db.exec("UPDATE runners SET last_seen_at = '2020-01-01T00:00:00.000Z' WHERE name = 'ann-mac'");
  overdue();
  await run(bobLaptop);
  assert.deepEqual((await get(key)).verification.waits_for_machines, ['ann-mac']);
  await readsFrom(bobLaptop, 'bob-laptop');
  const turn = (await bobBot('POST', '/api/projects/APP/loop/next', {})).body;
  assert.match(turn.reason, new RegExp(`${key} waits for ann-mac: no machine that is connected has its commit`));
});

test('a commit that no machine has goes back to its agent', async (t) => {
  const { annMac, bobLaptop, annBot, run, submit, get, comments, overdue } = await team(t);
  const { key, commit } = await submit(annBot, annMac, { 'b.txt': 'b\n' });
  annMac.git('branch', '-D', `kanban/${key.toLowerCase()}`);
  annMac.git('reflog', 'expire', '--expire=now', '--all');
  annMac.git('gc', '-q', '--prune=now');
  overdue();
  await run(bobLaptop);
  await run(annMac);
  assert.deepEqual([(await get(key)).status, (await get(key)).rework], ['todo', true]);
  assert.match(await comments(key), new RegExp(`No machine has commit ${commit}\\. Asked: bob-laptop, ann-mac`));
});

test('the board asks the right machine about a commit', async (t) => {
  const { ann, annMac, bobLaptop, annBot, bobBot, readsFrom, get } = await team(t);
  const start = async (bot) => {
    const { key } = (await ann('POST', '/api/tasks', { project: 'APP', title: 'Work', status: 'todo' })).body;
    await bot('POST', `/api/tasks/${key}/claim`, {});
    return key;
  };
  const submit = (bot, key, commit) => bot('POST', `/api/tasks/${key}/submit`, { summary: 'Done', commit });
  await readsFrom(bobLaptop, 'bob-laptop');
  const off = await readsFrom(annMac, 'ann-mac');
  const one = await start(annBot);
  const commit = annMac.commitOn('one', { 'b.txt': 'b\n' });
  const sent = await submit(annBot, one, commit);
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.deepEqual((await get(one)).handoff.files, ['b.txt']);
  // For bob's reviewer the diff comes from ann's machine.
  assert.match((await bobBot('GET', `/api/tasks/${one}/diff`)).body.patch, /\+b/);

  // Work done on someone else's machine is found too, and a wrong commit is refused, naming the machines.
  const two = await start(bobBot);
  assert.equal((await submit(bobBot, two, annMac.commitOn('two', { 'c.txt': 'c\n' }))).status, 200);
  const three = await start(annBot);
  const wrong = await submit(annBot, three, 'abcdef1234');
  assert.equal(wrong.status, 409);
  assert.match(wrong.body.error, /doesn't exist.*The board asked (bob-laptop and ann-mac|ann-mac and bob-laptop);/);

  // With ann's machine away, bob's can't say that ann's commit doesn't exist.
  await off();
  const mine = annMac.commitOn('three', { 'd.txt': 'd\n' });
  const unchecked = await submit(annBot, three, mine);
  assert.equal(unchecked.status, 200, JSON.stringify(unchecked.body));
  assert.match((await get(three)).handoff.repo_unchecked, /^ann-mac isn't connected, and no other machine has commit/);
  await ann('PATCH', '/api/projects/APP', { repo_source: 'runner' }); // Tries again what was skipped, with only bob's machine there.
  await wait(300);
  assert.deepEqual([(await get(three)).status, Boolean((await get(three)).handoff.repo_unchecked)], ['review', true]);
  await readsFrom(annMac, 'ann-mac');
  await until('the check', async () => !(await get(three)).handoff.repo_unchecked);
  assert.deepEqual((await get(three)).handoff.files, ['d.txt']);
});

test('without a git host, only a base branch that has the last merge is built on', async (t) => {
  const { ann, annMac, bobLaptop, annBot, bobBot, submit, run, get, overdue, db } = await team(t, { merge_queue: true });
  const accept = (bot, key) => bot('POST', `/api/tasks/${key}/review`, { verdict: 'accept', feedback: 'Read it' });
  const one = await submit(annBot, annMac, { 'b.txt': 'b\n' });
  await run(annMac);
  await accept(bobBot, one.key);
  await run(annMac);
  assert.equal((await get(one.key)).status, 'done');

  const two = await submit(bobBot, bobLaptop, { 'c.txt': 'c\n' });
  await run(bobLaptop);
  await accept(annBot, two.key);
  const before = bobLaptop.git('rev-parse', 'main');
  assert.match(await run(bobLaptop), /left for ann-mac/);
  assert.match(await run(annMac), /no machine can do it now/);
  const { status, rework, merge } = await get(two.key);
  assert.deepEqual([status, rework, merge.state], ['review', false, 'queued']);
  assert.match(merge.problem, /bob-laptop doesn't have the last merge on its base branch, ann-mac doesn't have commit/);
  assert.match(merge.fix, /pull request.*git fetch/s);
  const { items } = (await ann('GET', '/api/projects/APP/inbox')).body;
  assert.deepEqual(items.map((i) => [i.kind, i.task]), [['merge', two.key]]);
  assert.equal(bobLaptop.git('rev-parse', 'main'), before);

  // As the fix says: with the commit on the machine that merges, it lands there.
  share(bobLaptop, annMac, two.commit);
  db.exec("UPDATE runner_jobs SET not_before = NULL, passed_on = NULL WHERE status = 'queued'");
  overdue();
  await run(annMac);
  assert.equal((await get(two.key)).status, 'done');
  assert.equal(annMac.git('show', 'main:c.txt'), 'c');
  // And bob's may merge again once its base branch has all of that.
  share(annMac, bobLaptop, 'main');
  bobLaptop.git('merge', '-q', '--ff-only', 'FETCH_HEAD');
  const three = await submit(bobBot, bobLaptop, { 'd.txt': 'd\n' });
  await run(bobLaptop);
  await accept(annBot, three.key);
  await run(bobLaptop);
  assert.deepEqual([(await get(three.key)).status, (await get(three.key)).handoff.merged.machine], ['done', 'bob-laptop']);
});

test('a merge that waited and landed late is not left out of the next one', async (t) => {
  const { annMac, bobLaptop, annBot, bobBot, submit, run, get, db } = await team(t, { merge_queue: true });
  const accept = (bot, key) => bot('POST', `/api/tasks/${key}/review`, { verdict: 'accept', feedback: 'Read it' });
  const one = await submit(annBot, annMac, { 'b.txt': 'b\n' });
  const two = await submit(annBot, annMac, { 'c.txt': 'c\n' });
  const three = await submit(bobBot, bobLaptop, { 'd.txt': 'd\n' });
  await run(annMac);
  await run(bobLaptop);
  for (const { key } of [one, two]) await accept(bobBot, key);
  // The merge that was queued first has to wait, so the second lands before it.
  db.exec("UPDATE runner_jobs SET not_before = '2999-01-01T00:00:00.000Z' WHERE id = (SELECT MIN(id) FROM runner_jobs WHERE kind = 'merge')");
  await run(annMac);
  assert.deepEqual([(await get(one.key)).status, (await get(two.key)).status], ['review', 'done']);
  share(annMac, bobLaptop, 'main');
  bobLaptop.git('merge', '-q', '--ff-only', 'FETCH_HEAD');
  await wait(5); // Not in the same millisecond.
  db.exec('UPDATE runner_jobs SET not_before = NULL');
  await run(annMac);
  assert.equal((await get(one.key)).status, 'done');

  // bob's base branch has the second merge, but not the one that landed last.
  await accept(annBot, three.key);
  const before = bobLaptop.git('rev-parse', 'main');
  assert.match(await run(bobLaptop), /not_here/);
  assert.equal(bobLaptop.git('rev-parse', 'main'), before);
  assert.equal((await get(three.key)).status, 'review');
});

test('a runner whose token is revoked during a merge does not land it', async (t) => {
  const { ann, annMac, annBot, bobBot, submit, run, client, get } = await team(t, { merge_queue: true });
  const { key } = await submit(annBot, annMac, { 'b.txt': 'b\n' });
  await run(annMac);
  await bobBot('POST', `/api/tasks/${key}/review`, { verdict: 'accept', feedback: 'Read it' });
  const before = annMac.git('rev-parse', 'main');
  const opts = { projects: [], token: annMac.token.secret, repos: { APP: annMac.dir }, workDir, checkTimeoutMinutes: 1, once: true };
  const real = client(annMac);
  const revoked = {
    ...real,
    claimReads: async () => ({ reads: [] }),
    claim: async (...args) => {
      const job = await real.claim(...args);
      if (job) assert.equal((await ann('DELETE', `/api/tokens/${annMac.token.id}`)).status, 200);
      return job;
    },
  };
  // It is turned away when it asks for the next job.
  await assert.rejects(runRunner(opts, { client: revoked, log: () => {} }), (err) => err.status === 401);
  assert.equal(annMac.git('rev-parse', 'main'), before);
  assert.equal((await get(key)).status, 'review');
});

test('with a git host, a machine fetches what it lacks, and the base branch is the host’s', async (t) => {
  const host = await fakeGitHub();
  t.after(() => host.close());
  const { ann, annMac, bobLaptop, annBot, run, submit, get, overdue, db } = await team(t, { pull_requests: 'github' });
  host.git('fetch', '-q', annMac.dir, 'main:main');
  for (const m of [annMac, bobLaptop]) m.git('remote', 'set-url', 'origin', host.origin);
  const { key, commit } = await submit(annBot, annMac, { 'b.txt': 'b\n' });
  host.git('fetch', '-q', annMac.dir, `${commit}:somewhere`);
  overdue();
  await run(bobLaptop, { hosts: host.hosts });
  assert.equal((await get(key)).verification.machine, 'bob-laptop');

  // Someone merges on the host. The check before a loop ends sees that, though no machine has pulled.
  await ann('POST', `/api/tasks/${key}/move`, { status: 'done' });
  host.git('update-ref', 'refs/heads/main', commit);
  await ann('POST', '/api/projects/APP/loop/start', { goal: 'Ship', participants: ['ann-claude', 'bob-codex'] });
  assert.equal((await annBot('POST', '/api/projects/APP/loop/complete', { summary: 'All done' })).status, 200);
  assert.match(await run(bobLaptop, { hosts: host.hosts }), /APP: checking the base branch/);
  const base = db.prepare("SELECT result FROM runner_jobs WHERE kind = 'base'").get();
  assert.equal(JSON.parse(base.result).base_sha, commit);
});

test('the check that ends a loop does not pass an old base branch when the git host can’t be reached', async (t) => {
  const host = await fakeGitHub();
  t.after(() => host.close());
  const { ann, annMac, annBot, run, db } = await team(t, { pull_requests: 'github' });
  host.git('fetch', '-q', annMac.dir, 'main:main');
  annMac.git('remote', 'set-url', 'origin', host.origin);
  await ann('POST', '/api/projects/APP/loop/start', { goal: 'Ship', participants: ['ann-claude', 'bob-codex'] });
  assert.equal((await annBot('POST', '/api/projects/APP/loop/complete', { summary: 'All done' })).status, 200);
  host.down = true;
  for (let i = 0; i < 6; i += 1) {
    await run(annMac, { hosts: host.hosts });
    db.exec('UPDATE runner_jobs SET not_before = NULL');
  }
  const job = () => db.prepare("SELECT status, result FROM runner_jobs WHERE kind = 'base'").get();
  assert.equal(job().status, 'queued', 'not passed, and not failed however long it takes');
  assert.match(JSON.parse(job().result).message, /couldn't be fetched/);
  host.down = false;
  await run(annMac, { hosts: host.hosts });
  assert.equal(job().status, 'passed');
});

test('a commit id from another machine is never an option for git', async (t) => {
  const host = await fakeGitHub();
  t.after(() => host.close());
  const repo = tempRepo();
  t.after(() => repo.remove());
  repo.commit({ 'a.txt': 'a\n' }, 'start');
  repo.git('remote', 'add', 'origin', host.origin);
  host.git('fetch', '-q', repo.dir, 'main:main');
  const job = { id: 1, kind: 'verify', project: 'APP', repo_path: repo.dir, base_branch: 'main', git_host: 'github', checks: [], commit: '--depth=1' };
  const result = await runJob(job, { workDir, checkTimeoutMinutes: 1, repos: {}, hosts: host.hosts });
  assert.deepEqual([result.status, result.lacks, repo.git('rev-parse', '--is-shallow-repository').trim()], ['not_here', 'commit', 'false']);
});

test('what changes while a machine answers is in the answer', async (t) => {
  const { s, ann, annMac, annBot, submit, client } = await team(t);
  const { key } = await submit(annBot, annMac, { 'b.txt': 'b\n' });
  const { kanban } = s.app;
  const job = await client(annMac).claim(0);
  const slow = kanban.workspaceFor.bind(kanban);
  kanban.workspaceFor = async (...args) => {
    kanban.workspaceFor = slow;
    await client(annMac).finish(job.id, { status: 'passed', checks: [{ name: 'test', passed: true }], lease: job.lease });
    await ann('PATCH', `/api/tasks/${key}`, { title: 'New title' });
    return slow(...args);
  };
  const { title, verification } = (await ann('GET', `/api/tasks/${key}`)).body;
  assert.deepEqual([title, verification.state, verification.machine], ['New title', 'passed', 'ann-mac']);
});

// ---------------------------------------------- reviewing what another machine made

// The team with a git host, and take(machine, bot, name, script): one turn of the loop there, by a pretend agent that runs that script.
async function onHost(t, settings = {}) {
  const host = await fakeGitHub();
  t.after(() => host.close());
  const f = await team(t, { pull_requests: 'github', ...settings });
  host.git('fetch', '-q', f.annMac.dir, 'main:main');
  for (const m of [f.annMac, f.bobLaptop]) {
    m.git('remote', 'set-url', 'origin', host.origin);
    m.git('update-ref', 'refs/remotes/origin/main', 'main');
  }
  const run = (m) => f.run(m, { hosts: host.hosts });
  // Both can be asked about their clone all along, and do a job when told to.
  await f.readsFrom(f.annMac, 'ann-mac');
  const bobLeaves = await f.readsFrom(f.bobLaptop, 'bob-laptop');
  await f.ann('POST', '/api/projects/APP/loop/start', { goal: 'Ship', participants: ['ann-claude', 'bob-codex'] });
  const take = async (m, bot, name, script) => {
    const file = path.join(m.dir, '..', `${path.basename(m.dir)}-${Math.random().toString(36).slice(2)}`);
    t.after(() => [`${file}.mjs`, `${file}.json`].forEach((x) => fs.rmSync(x, { force: true })));
    fs.writeFileSync(`${file}.mjs`, `import fs from 'node:fs';\n${script}`);
    fs.writeFileSync(`${file}.json`, JSON.stringify({ agents: { [name]: { bin: process.execPath, headless: [`${file}.mjs`, '{prompt}'] } } }));
    const opts = { ...parseBridgeArgs(['APP', '--once'], {}), url: f.s.base, apiKey: bot.secret, repo: m.dir, hosts: host.hosts };
    const log = [];
    const out = await createWorker(opts, loadAgents({ file: `${file}.json` })[name], { log: (line) => log.push(line), api: boardApi(opts, name) }).work();
    return { ...out, log: log.join('\n') };
  };
  const task = async (title) => (await f.ann('POST', '/api/tasks', { project: 'APP', title, status: 'todo' })).body.key;
  return { ...f, host, run, take, task, bobLeaves };
}
const WRITE = (file, text) => `fs.writeFileSync('${file}', '${text}\\n');\nconsole.log('SUMMARY: wrote ${file}');\n`;
// Accepts only what it finds in the folder it was started in.
const EXPECT = (file, text, verdict = 'accept') => `const got = fs.existsSync('${file}') ? fs.readFileSync('${file}', 'utf8').trim() : 'nothing';\nconsole.log(got === '${text}' ? 'VERDICT: ${verdict}\\nFEEDBACK: saw it' : 'VERDICT: changes\\nFEEDBACK: found ' + got);\n`;

test('a reviewer on another machine gets exactly the submitted commit, in every round', async (t) => {
  const { host, run, take, task, get, overdue, annMac, bobLaptop, annBot, bobBot, ann } = await onHost(t);
  const key = await task('One');
  await take(annMac, annBot, 'ann-claude', WRITE('one.txt', 'first'));
  const branch = `kanban/${key.toLowerCase()}`;
  assert.equal(host.pushes().length, 0, 'nothing leaves the machine before the checks have passed');
  assert.match((await bobBot('POST', `/api/tasks/${key}/claim-review`, {})).body.error, /still verifying/);

  // The checks, and then the push: two jobs, and the review waits for both.
  assert.match(await run(annMac), /verifying[^]*passed[^]*pushing for review[^]*pushed \w+ to kanban\/app-1 on GitHub/);
  let now = await get(key);
  assert.deepEqual([now.status, now.sharing, now.handoff.pushed.branch, now.handoff.pushed.owner], ['review', undefined, branch, 'ann']);
  assert.equal(host.git('rev-parse', branch), now.handoff.pushed.commit);
  assert.equal(host.pulls.length, 0, 'a pull request is for accepted work');
  const briefing = (await bobBot('POST', `/api/tasks/${key}/claim-review`, {})).body;
  assert.equal(briefing.workspace.git_host, 'github');
  await bobBot('POST', `/api/tasks/${key}/release`, {});

  const first = await take(bobLaptop, bobBot, 'bob-codex', EXPECT('one.txt', 'first', 'changes'));
  assert.equal(first.turn.action, 'review');
  assert.match(first.turn.instructions, /git fetch origin kanban\/app-1/);
  now = await get(key);
  assert.deepEqual([now.status, now.comments.at(-1).body.includes('saw it')], ['todo', true], now.comments.at(-1).body);

  // ann's agent rewrites its commit instead of adding one, twice. bob's folder still has the one before.
  const rewrite = (text) => `import { execFileSync } from 'node:child_process';\nfs.writeFileSync('one.txt', '${text}\\n');\nexecFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@a', 'commit', '-qa', '--amend', '-m', '${text}']);\nconsole.log('SUMMARY: ${text}');\n`;
  for (const [text, verdict] of [['second', 'changes'], ['third', 'accept']]) {
    await take(annMac, annBot, 'ann-claude', rewrite(text));
    await run(annMac);
    now = await get(key);
    assert.deepEqual([now.sharing, now.pull_request, host.pulls.length], [undefined, undefined, 0]);
    const out = await take(bobLaptop, bobBot, 'bob-codex', EXPECT('one.txt', text, verdict));
    assert.match(out.log, /was at \w{10} here, and is now at the submitted/);
    assert.match((await get(key)).comments.at(-1).body, /saw it/);
  }
  now = await get(key);
  assert.equal(now.reviews.at(-1).event, 'accepted', now.comments.at(-1).body);
  overdue(); // ann's machine doesn't get to it. bob's has all it needs as well.
  await run(bobLaptop);
  now = await get(key);
  assert.deepEqual([now.merge.state, host.pulls.length, host.git('show', `${branch}:one.txt`)], ['open', 1, 'third']);
  assertGentle(host);

  // Merged there: what bob's agent builds next starts from it, though nobody has pulled.
  host.merge(host.pulls[0].number, 'ann');
  await ann('POST', `/api/tasks/${key}/move`, { status: 'done' });
  await task('Two');
  await take(bobLaptop, bobBot, 'bob-codex', `fs.writeFileSync('two.txt', fs.readFileSync('one.txt'));\nconsole.log('SUMMARY: two');\n`);
  assert.equal((await get('APP-2')).status, 'review');
});

test('work that is sent back can be taken over on another machine', async (t) => {
  const { run, take, task, get, annMac, bobLaptop, annBot, bobBot, ann } = await onHost(t);
  const key = await task('One');
  await take(annMac, annBot, 'ann-claude', WRITE('one.txt', 'half'));
  await run(annMac);
  await take(bobLaptop, bobBot, 'bob-codex', EXPECT('one.txt', 'half', 'changes'));
  await ann('DELETE', `/api/tokens/${annBot.id}`);
  const out = await take(bobLaptop, bobBot, 'bob-codex', `fs.appendFileSync('one.txt', 'and the rest\\n');\nconsole.log('SUMMARY: finished');\n`);
  assert.deepEqual([out.turn.action, out.turn.task.key], ['implement', key]);
  const { commit } = (await get(key)).handoff;
  assert.equal(bobLaptop.git('show', `${commit}:one.txt`), 'half\nand the rest');
});

test('a review waits until the work is on the git host, and says what is wrong meanwhile', async (t) => {
  const { host, run, take, task, get, annMac, bobLaptop, annBot, bobBot, ann, db } = await onHost(t);
  const key = await task('One');
  await take(annMac, annBot, 'ann-claude', WRITE('one.txt', 'first'));
  host.canPush = false;
  await run(annMac);
  let now = await get(key);
  assert.equal(now.verification.state, 'passed');
  assert.deepEqual([now.sharing.state, now.sharing.host, now.sharing.branch], ['queued', 'github', 'kanban/app-1']);
  assert.match(now.sharing.problem, /may read acme\/app, but not push/);
  assert.match((await bobBot('POST', `/api/tasks/${key}/claim-review`, {})).body.error, /about to push APP-1 to where you can get it/);
  const out = await take(bobLaptop, bobBot, 'bob-codex', EXPECT('one.txt', 'first'));
  assert.equal(out.ended, 'wait');
  assert.match(out.reason, /APP-1 can't be reviewed yet, because it isn't on GitHub: .*not push/);
  const { items } = (await ann('GET', '/api/projects/APP/inbox')).body;
  assert.deepEqual(items.map((i) => [i.kind, i.sharing, i.task]), [['pull_request', true, key]]);
  assert.match(items[0].fix, /write access/);

  host.canPush = true;
  assert.equal((await ann('POST', `/api/tasks/${key}/pull-request/retry`)).status, 200);
  await run(annMac);
  now = await get(key);
  assert.deepEqual([now.sharing, Boolean(now.handoff.pushed)], [undefined, true]);

  // Somebody removed the branch: no review of other code, and the task isn't lost.
  host.git('update-ref', '-d', 'refs/heads/kanban/app-1');
  const none = await take(bobLaptop, bobBot, 'bob-codex', EXPECT('one.txt', 'first'));
  assert.match(none.log, /nothing came of it: Commit \w{10} of APP-1 isn't on this machine, and its git host doesn’t have it either/);
  now = await get(key);
  assert.deepEqual([now.status, now.review_assignee, now.reviews.length], ['review', null, 1]);

  // Switched off, nothing more is pushed and nothing waits for it.
  db.exec("UPDATE runner_jobs SET status = 'queued' WHERE kind = 'share'");
  assert.ok((await get(key)).sharing);
  await ann('PATCH', '/api/projects/APP', { pull_requests: null, merge_queue: true });
  assert.equal((await get(key)).sharing, undefined);
});

test('without checks the work is pushed for review as well, and a commit once', async (t) => {
  const { host, run, take, task, get, annMac, annBot } = await onHost(t, { verification: false });
  const key = await task('One');
  await take(annMac, annBot, 'ann-claude', WRITE('one.txt', 'first'));
  assert.equal((await get(key)).sharing.state, 'queued');
  await run(annMac);
  assert.equal(host.pushes().length, 1);
  const { commit } = (await get(key)).handoff;
  assert.equal((await get(key)).verification, undefined, 'and nobody says that it was proven');
  await annBot('POST', `/api/tasks/${key}/submit`, { summary: 'Same again', commit });
  await run(annMac);
  assert.equal(host.pushes().length, 1);
});

test('work that is moved out of review by hand and back is still pushed for its review, once', async (t) => {
  const { s, host, run, take, task, get, ann, annMac, annBot } = await onHost(t, { verification: false });
  const key = await task('One');
  await take(annMac, annBot, 'ann-claude', WRITE('one.txt', 'first'));
  const outAndBack = async () => {
    for (const status of ['todo', 'review']) {
      assert.equal((await ann('POST', `/api/tasks/${key}/move`, { status })).status, 200);
      s.app.kanban.jobs.sweep();
    }
  };
  await outAndBack();
  assert.equal((await get(key)).sharing?.state, 'queued');
  await run(annMac);
  assert.equal(host.pushes().length, 1);
  assert.ok((await get(key)).handoff.pushed);
  await outAndBack();
  assert.equal((await get(key)).sharing, undefined, 'it is there already');
});

test('the goal is audited on what is merged on the git host, though nobody has pulled', async (t) => {
  const { host, run, take, task, get, ann, annMac, bobLaptop, annBot, bobBot, overdue } = await onHost(t);
  const key = await task('One');
  await take(annMac, annBot, 'ann-claude', WRITE('one.txt', 'done'));
  await run(annMac);
  await take(bobLaptop, bobBot, 'bob-codex', EXPECT('one.txt', 'done'));
  await run(annMac);
  // ann's runner sees the merge. On bob's machine nobody fetches anything, and what is checked out there is old.
  host.merge(host.pulls[0].number, 'ann');
  overdue();
  await run(annMac);
  assert.equal((await get(key)).status, 'done');
  assert.ok(!fs.existsSync(path.join(bobLaptop.dir, 'one.txt')));
  assert.deepEqual(((r) => [r.ok, r.base, r.git_host])((await ann('GET', '/api/projects/APP/repo')).body), [true, 'origin/main', 'github']);

  await annBot('POST', '/api/projects/APP/loop/complete', { summary: 'All done' });
  await run(annMac);
  const audit = await take(bobLaptop, bobBot, 'bob-codex', EXPECT('one.txt', 'done').replace('VERDICT: changes', 'VERDICT: reject'));
  assert.equal(audit.turn.action, 'verify_completion');
  assert.match(audit.turn.instructions, /Merged work is on origin's base branch, as it is on GitHub: run `git fetch origin`/);
  const loop = (await ann('GET', '/api/projects/APP/loop')).body;
  assert.equal(loop.status, 'completed', JSON.stringify(loop).slice(0, 600));
});

test('a loop starts the runner of its own machine, whether or not a teammate has one', async (t) => {
  const { s, host, db, bobLaptop, bobBot, task, get, bobLeaves } = await onHost(t);
  await bobLeaves();
  db.exec("UPDATE runners SET last_seen_at = '2026-01-01T00:00:00.000Z' WHERE name = 'bob-laptop'");
  const key = await task('One');
  const file = path.join(bobLaptop.dir, '..', `${path.basename(bobLaptop.dir)}-own`);
  t.after(() => [`${file}.mjs`, `${file}.json`].forEach((x) => fs.rmSync(x, { force: true })));
  fs.writeFileSync(`${file}.mjs`, `import fs from 'node:fs';\n${WRITE('one.txt', 'one')}`);
  fs.writeFileSync(`${file}.json`, JSON.stringify({ agents: { 'bob-codex': { bin: process.execPath, headless: [`${file}.mjs`, '{prompt}'] } } }));
  const log = [];
  const loop = () =>
    runAgents({ ...parseBridgeArgs(['APP', '--agents', 'bob-codex', '--once'], {}), url: s.base, apiKey: bobBot.secret, waitSeconds: 0, repos: { APP: bobLaptop.dir }, runner: { workDir, token: bobLaptop.token.secret, hosts: host.hosts } }, { agents: loadAgents({ file: `${file}.json` }), log: (tag, m) => log.push(`${tag}: ${m}`) });
  await loop();
  assert.match(log.join('\n'), /runner: none is running on this machine, so the bridge runs one/);
  assert.equal((await get(key)).status, 'review');
  // One that is going here is enough; only one that a teammate has isn't.
  const here = (name) => hasRunnerHere({ online: true, machines: [{ name, online: true }] }, { url: s.base, token: bobLaptop.token.secret });
  assert.deepEqual([await here('bob-laptop'), await here('ann-mac')], [true, false]);
});

test('commits that the git host refuses before the review are nobody’s failed merge', async (t) => {
  const { s, host, run, take, task, get, ann, annMac, annBot, db } = await onHost(t);
  const key = await task('One');
  await take(annMac, annBot, 'ann-claude', WRITE('key.txt', 'secret'));
  host.refuse('remote: error: GH013: Repository rule violations found.\n- GITHUB PUSH PROTECTION\n  - Push cannot contain secrets');
  await run(annMac);
  const now = await get(key);
  assert.deepEqual([now.status, now.sharing, host.pushes().length], ['todo', undefined, 0]);
  assert.match(now.comments.at(-1).body, /Submitted, but GitHub refuses these commits:[^]*Push cannot contain secrets/);

  const detail = JSON.parse(db.prepare("SELECT detail FROM activity WHERE action = 'merge_failed'").get().detail);
  assert.deepEqual([detail.not_pushed, detail.sharing], ['github', true]);
  assert.match(detail.message, /^Submitted, but GitHub refuses these commits: error: GH013: Repository rule violations found\. - GITHUB PUSH PROTECTION - Push cannot contain secrets [^`]*…$/);
  const report = (await ann('GET', '/api/projects/APP/loop/runs/latest')).body;
  assert.deepEqual(report.disagreements.map((d) => [d.kind, /GitHub refuses these commits/.test(d.text)]), [['push', true]]);
  assert.ok(report.timeline.moves.some((m) => m.what === 'couldn’t be pushed'), JSON.stringify(report.timeline.moves));
  assert.match(s.app.kanban.runs.html('APP', 'latest'), /<h3>Couldn’t be pushed/);
  const { agents } = (await ann('GET', '/api/projects/APP/scoreboard')).body;
  const score = agents.find((a) => a.agent === 'ann-claude');
  assert.deepEqual([score.returned_by_runner, score.failed_merges], [1, 0]);
});
