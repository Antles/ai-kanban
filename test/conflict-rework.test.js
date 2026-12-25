// Accepted work that conflicts with the base branch: the agent only solves the conflict, the next reviewer only looks at what changed,
// and it counts against nobody.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer, tempRepo } from './helpers.js';
import { runnerKit, workDir } from './runner-helpers.js';
import { acceptedBeforeConflict, conflictedBefore, reviewNote } from '../src/accepted.js';
import { conflictsWith, isIn } from '../scripts/runner.js';
import { buildTurnPrompt } from '../scripts/loop-bridge.js';
import { buildTextPrompt } from '../scripts/text-protocol.js';

let s;
const { project, run, get, work, review } = runnerKit(() => s);
before(async () => {
  s = await startServer();
});
after(async () => {
  await s.close();
  fs.rmSync(workDir, { recursive: true, force: true });
});

// Two tasks that change the same line: the first lands, the second comes back.
async function clash(key, { rounds = 2, beforeItComesBack } = {}) {
  const repo = await project(key, { merge_queue: true, max_review_rounds: rounds });
  const one = await work(repo, key, { 'a.txt': 'one\n' });
  const two = await work(repo, key, { 'a.txt': 'two\n' });
  await run(key);
  await review(one.key, 'accept');
  await review(two.key, 'accept');
  await beforeItComesBack?.();
  await run(key);
  assert.equal((await get(two.key)).status, 'todo');
  return { repo, two };
}

// The agent merges the base in and hands it in again.
async function resolve(repo, { key }, content, from = 'main') {
  const dir = path.join(workDir, `resolve-${key}-${content.length}`);
  repo.git('worktree', 'add', '-q', dir, `kanban/${key.toLowerCase()}`);
  try {
    repo.git('-C', dir, 'merge', from);
  } catch {}
  fs.writeFileSync(path.join(dir, 'a.txt'), content);
  repo.git('-C', dir, 'commit', '-qam', 'merge main');
  const commit = repo.git('-C', dir, 'rev-parse', 'HEAD');
  repo.git('worktree', 'remove', '--force', dir);
  const res = await s.call('POST', `/api/tasks/${key}/submit`, { summary: 'merged', commit, checks: [] }, 'ann');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return commit;
}

test('a conflict-only return tells the builder to solve just that, and the reviewer to look at what changed', async () => {
  const { repo, two } = await clash('DELTA');
  const accepted = two.commit.slice(0, 10);

  const briefing = (await s.call('POST', `/api/tasks/${two.key}/claim`, {}, 'ann')).body;
  assert.equal(briefing.accepted_work.commit, two.commit);
  assert.deepEqual(briefing.accepted_work.conflicts, ['a.txt']);
  assert.match(briefing.accepted_work.note, new RegExp(`\`${accepted}\` was reviewed and accepted.*conflicts in \`a\\.txt\`.*Only resolve the conflict: merge the base branch`));
  assert.match((await get(two.key)).comments.at(-1).body, new RegExp(`\`${accepted}\` was reviewed and accepted`));
  const prompt = buildTextPrompt({ action: 'implement', is_rework: true, task: briefing }, { project: 'DELTA', agent: 'ann' });
  assert.match(prompt, /# Resolve a merge conflict in accepted work/);
  assert.match(prompt, /Merge only the base branch/);
  assert.doesNotMatch(prompt, /Don't merge/);

  const head = await resolve(repo, two, 'one and two\n');
  await run('DELTA');
  const claim = await s.call('POST', '/api/projects/DELTA/claim-review', {}, 'bob');
  assert.equal(claim.status, 200, JSON.stringify(claim.body));
  const { note, commit } = claim.body.accepted_work;
  assert.equal(commit, two.commit);
  assert.ok(note.includes(`\`git log ${accepted}..${head.slice(0, 10)} --not main\``), note);
  assert.match(note, /Don't review everything again.*which should be the conflict resolution/);
  assert.match(note, /comments made since it came back ask for is done/);
  assert.match(note, new RegExp(`Ask for changes if nothing changed since ${accepted} or the base branch isn't merged in`));

  // Accepted again and landed: nothing of it is left to say.
  await review(two.key, 'accept');
  await run('DELTA');
  const done = await get(two.key);
  assert.equal(done.status, 'done');
});

test('the short review shows a commit that the merge brought in from somewhere else, and none of the base branch', async () => {
  const { repo, two } = await clash('HIDDEN');
  await s.call('POST', `/api/tasks/${two.key}/claim`, {}, 'ann');
  repo.git('branch', 'elsewhere', 'main');
  const dir = path.join(workDir, 'elsewhere');
  repo.git('worktree', 'add', '-q', dir, 'elsewhere');
  fs.writeFileSync(path.join(dir, 'backdoor.js'), 'open()\n');
  repo.git('-C', dir, 'add', '-A');
  repo.git('-C', dir, 'commit', '-qm', 'Something nobody asked for');
  await resolve(repo, two, 'one and two\n', 'elsewhere');
  await run('HIDDEN');
  const { note } = (await s.call('POST', '/api/projects/HIDDEN/claim-review', {}, 'bob')).body.accepted_work;
  const [, args] = /`git (log [^`]+)`/.exec(note);
  const listed = repo.git(...args.split(' '), '--format=%s').split('\n');
  assert.deepEqual(listed, ['merge main', 'Something nobody asked for'], note);
});

test('the command in the short review works, also when nobody knows the base branch', () => {
  const repo = tempRepo();
  try {
    const accepted = repo.commit({ 'a.txt': 'one\n' }, 'accepted');
    const head = repo.commit({ 'a.txt': 'two\n' }, 'solved');
    for (const [pulls, base] of [[false, null], [true, null], [true, undefined], [false, 'main']]) {
      const note = reviewNote({ commit: accepted, files: ['a.txt'], latest: true }, head, pulls, base);
      const [, args] = /`git (log [^`]+)`/.exec(note);
      assert.equal(repo.git(...args.split(' '), '--format=%s'), base ? '' : 'solved', note);
      assert.doesNotMatch(note, /<base|undefined|null/);
    }
  } finally {
    repo.remove();
  }
});

test('the loop hands out the conflict as its own kind of rework and review', async () => {
  const { repo, two } = await clash('LOOP');
  const participants = [{ agent: 'ann', roles: ['implement'] }, { agent: 'bob', roles: ['review'] }];
  const started = await s.director('POST', '/api/projects/LOOP/loop/start', { goal: 'g', participants });
  assert.ok(started.status < 300, JSON.stringify(started.body));
  const turn = async (agent) => (await s.call('POST', '/api/projects/LOOP/loop/next', { agent }, agent)).body;

  const build = await turn('ann');
  assert.equal(build.action, 'implement');
  assert.match(build.instructions, new RegExp(`^Resolve the merge conflict on ${two.key}\\. .*Only resolve the conflict`));
  assert.doesNotMatch(build.instructions, /Address review feedback/);

  await resolve(repo, two, 'one and two\n');
  await run('LOOP');
  const check = await turn('bob');
  assert.equal(check.action, 'review', JSON.stringify(check));
  assert.match(check.instructions, /was accepted before.*git show --remerge-diff/);
  assert.doesNotMatch(check.instructions, /does the diff meet every criterion/);
  const prompt = buildTextPrompt(check, { project: 'LOOP', agent: 'bob' });
  assert.match(prompt, new RegExp(`compare it with the accepted commit ${two.commit}`));
  assert.doesNotMatch(prompt, /git diff main\.\.\./);
});

test('another agent that takes over a conflict hears that only the conflict is left, and whose work it is', async () => {
  const { two } = await clash('TAKEN');
  const participants = [{ agent: 'ann', roles: ['implement'] }, { agent: 'bob', roles: ['review'] }, { agent: 'carl', roles: ['implement'] }];
  const started = await s.director('POST', '/api/projects/TAKEN/loop/start', { goal: 'g', participants });
  assert.ok(started.status < 300, JSON.stringify(started.body));
  const pid = s.app.kanban.projectRow('TAKEN').id;
  for (const { agent } of participants) s.app.kanban.looks.heard(pid, agent, ['web', 'read', 'run']);
  const other = (await s.call('POST', '/api/tasks', { project: 'TAKEN', title: 'Other', status: 'todo', criteria: [] }, 'ann')).body;
  await s.call('POST', `/api/tasks/${other.key}/claim`, {}, 'ann');

  const turn = (await s.call('POST', '/api/projects/TAKEN/loop/next', { agent: 'carl', isolated: ['web', 'read', 'run'] }, 'carl')).body;
  assert.equal(turn.action, 'implement', JSON.stringify(turn));
  assert.equal(turn.task.key, two.key);
  assert.equal(turn.rework_from.author, 'ann');
  assert.match(turn.instructions, new RegExp(`^Resolve the merge conflict on ${two.key}\\. .*Only resolve the conflict.*ann built this before \\(busy with other work`));
  assert.doesNotMatch(turn.instructions, /Address review feedback/);
  const prompt = buildTurnPrompt('TAKEN', 'carl', turn, s.base);
  assert.match(prompt, /Only resolve the conflict/);
  assert.match(prompt, /Previous author: ann/);
});

test('a conflict counts against no round limit', async () => {
  // The limit is 2 rounds. The conflict ends the first, so the rejection of the second is only the first that counts.
  const { repo, two } = await clash('ROUNDS');
  await s.call('POST', `/api/tasks/${two.key}/claim`, {}, 'ann');
  await resolve(repo, two, 'one and two\n');
  await run('ROUNDS');
  const rejected = (await review(two.key, 'changes')).body;
  assert.equal(rejected.review_limit_reached, undefined);
  assert.equal(rejected.assignee, 'ann');
  // What the reviewer rejected is ordinary rework.
  const again = (await s.call('POST', `/api/tasks/${two.key}/claim`, {}, 'ann')).body;
  assert.equal(again.accepted_work, undefined);
});

test('a conflict in the last allowed round takes the task from nobody', async () => {
  // Only a running loop takes a task away at the limit.
  const participants = [{ agent: 'ann', roles: ['implement'] }, { agent: 'bob', roles: ['review'] }];
  const beforeItComesBack = async () => {
    const started = await s.director('POST', '/api/projects/LAST/loop/start', { goal: 'g', participants });
    assert.ok(started.status < 300, JSON.stringify(started.body));
  };
  const { two } = await clash('LAST', { rounds: 1, beforeItComesBack });
  const task = await get(two.key);
  assert.equal(task.assignee, 'ann');
  assert.ok(!task.comments.some((c) => /Review limit reached/.test(c.body)));
  const actions = (await s.call('GET', `/api/activity?task=${two.key}`)).body.map((a) => a.action);
  assert.ok(actions.includes('merge_failed'));
  assert.ok(!actions.includes('escalated'), actions.join());
});

test('accepted work handed in again unchanged after a conflict counts as a round, so it cannot go round for ever', async () => {
  const participants = [{ agent: 'ann', roles: ['implement'] }, { agent: 'bob', roles: ['review', 'plan'] }];
  const beforeItComesBack = async () => {
    const started = await s.director('POST', '/api/projects/CIRCLE/loop/start', { goal: 'g', participants });
    assert.ok(started.status < 300, JSON.stringify(started.body));
  };
  const { two } = await clash('CIRCLE', { rounds: 2, beforeItComesBack });
  // The same commit once more, and a reviewer who lets it pass.
  const around = async () => {
    await s.call('POST', `/api/tasks/${two.key}/claim`, {}, 'ann');
    const sent = await s.call('POST', `/api/tasks/${two.key}/submit`, { summary: 'the same', commit: two.commit, checks: [] }, 'ann');
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    await run('CIRCLE');
    assert.equal((await review(two.key, 'accept')).status, 200);
    await run('CIRCLE');
    return get(two.key);
  };
  const said = (task) => task.comments.at(-1).body;
  assert.doesNotMatch(said(await get(two.key)), /same commit/, 'the first conflict is nobody\'s fault');

  let task = await around();
  assert.deepEqual([task.status, task.assignee, task.escalation], ['todo', 'ann', undefined], 'one of two rounds');
  assert.match(said(task), /This same commit had already come back for conflicts.*counts as a review round/);
  assert.doesNotMatch(said(task), /Review limit reached/);

  task = await around();
  assert.deepEqual([task.status, task.assignee, task.escalation.state], ['todo', null, 'open']);
  assert.match(said(task), /Review limit reached \(2\/2 rounds\)/);
});

test('a new conflict after the first was solved still counts against no round limit', async () => {
  const { repo, two } = await clash('MOVES', { rounds: 1 });
  await s.call('POST', `/api/tasks/${two.key}/claim`, {}, 'ann');
  await resolve(repo, two, 'one and two\n');
  await run('MOVES');
  // The base branch goes on while it is reviewed.
  repo.commit({ 'a.txt': 'three\n' }, 'three');
  await review(two.key, 'accept');
  await run('MOVES');
  const task = await get(two.key);
  assert.deepEqual([task.status, task.assignee], ['todo', 'ann']);
  assert.match(task.comments.at(-1).body, /conflicts in `a\.txt`/);
  assert.doesNotMatch(task.comments.at(-1).body, /same commit|Review limit reached/);
});

test('only a return for conflicts alone keeps the acceptance, until something ends it', () => {
  const bounce = { action: 'merge_failed', detail: { commit: 'c1', failed: [], conflicts: ['a'] } };
  assert.deepEqual(acceptedBeforeConflict([bounce]), { commit: 'c1', files: ['a'], latest: true });
  assert.equal(acceptedBeforeConflict([{ action: 'merge_failed', detail: { commit: 'c1', failed: ['test'] } }]), null);
  assert.equal(acceptedBeforeConflict([bounce, { action: 'verify_failed', detail: {} }]).latest, false);
  // Also one that was handed in between two others.
  const other = { action: 'merge_failed', detail: { commit: 'c2', failed: [], conflicts: ['a'] } };
  assert.deepEqual(['c1', 'c2', 'c3'].map((c) => conflictedBefore([bounce, other], c)), [true, true, false]);
  assert.equal(conflictedBefore([{ action: 'merge_failed', detail: { commit: 'c1', failed: ['test'] } }], 'c1'), false);
  for (const end of [
    { action: 'merged', detail: {} },
    { action: 'reviewed', detail: { verdict: 'accepted' } },
    { action: 'escalated', detail: {} },
    { action: 'pull_request_changes', detail: { changes: {} } },
    { action: 'updated', detail: { changes: { criteria: [] } } },
  ]) {
    assert.equal(acceptedBeforeConflict([bounce, end]), null, end.action);
  }
});

test('the pull request check goes by the .gitattributes of the base commit, also when it is not checked out', async (t) => {
  const repo = tempRepo();
  repo.git('config', 'user.name', 't');
  repo.git('config', 'user.email', 't@t');
  repo.commit({ 'log.txt': 'start\n' }, 'start');
  repo.git('branch', 'old');
  repo.commit({ '.gitattributes': 'log.txt merge=union\n', 'log.txt': 'start\nbase\n' }, 'base');
  const base = repo.git('rev-parse', 'HEAD');
  repo.git('checkout', '-q', '-b', 'work', 'old');
  repo.commit({ 'log.txt': 'start\nwork\n' }, 'work');
  const commit = repo.git('rev-parse', 'HEAD');
  assert.equal(fs.existsSync(path.join(repo.dir, '.gitattributes')), false);
  const [major, minor] = repo.git('--version').match(/\d+/g).map(Number);
  if (major === 2 && minor < 41) return t.skip('git before 2.41 reads attributes from the checkout only');
  assert.deepEqual(await conflictsWith(repo.dir, base, commit), []);
  assert.equal(await isIn(repo.dir, commit, base), false);
  // Squashed onto the base branch, beside its own line: only a union merge sees that the work is in it.
  repo.git('checkout', '-q', 'main');
  repo.commit({ 'log.txt': 'start\nbase\nwork\n' }, 'squashed');
  const squashed = repo.git('rev-parse', 'HEAD');
  repo.git('checkout', '-q', 'old');
  assert.equal(await isIn(repo.dir, commit, squashed), true);
});
