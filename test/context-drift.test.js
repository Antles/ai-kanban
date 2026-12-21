import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, tempRepo } from './helpers.js';

// A task whose context moved on since it was written: its briefing says so, and its holder acknowledges the
// drift and corrects the task in one call (recheck_context with a note and an update).
let s;
let repo;
before(async () => {
  s = await startServer();
  repo = tempRepo();
  repo.commit({ 'docs/combat.md': 'C-SPARK-1: a beat yields 3 Sparks.\n', 'src/sparks.js': 'x\n', 'src/ui.js': 'x\n' }, 'base');
  const shared = { repo_path: repo.dir, reference_patterns: [{ regex: 'C-[A-Z]+-\\d+', source: 'docs/combat.md' }] };
  await s.director('POST', '/api/projects', { key: 'DR', ...shared });
  await s.director('POST', '/api/projects', { key: 'DH', hands_off: true, ...shared });
  await s.director('POST', '/api/projects', { key: 'DN' });
});
after(() => {
  repo.remove();
  return s.close();
});

let n = 0;
const drift = () => repo.commit({ 'docs/combat.md': `C-SPARK-1: a beat yields 2 Sparks. (${++n})\n` }, 'Sparks: 3 -> 2');
const task = async (fields = {}) =>
  (
    await s.director('POST', '/api/tasks', {
      project: 'DR', title: 'Sparks', status: 'todo', description: 'A beat yields 3 Sparks.', criteria: ['Beat gives 3', 'Has a test'], context: ['docs/combat.md'], ...fields,
    })
  ).body.key;
const claim = async (key, name = 'agent') => (await s.call('POST', `/api/tasks/${key}/claim`, {}, name)).body;
const recheck = (key, body, name = 'agent') => s.call('POST', `/api/tasks/${key}/context/recheck`, body, name);
const get = async (key) => (await s.call('GET', `/api/tasks/${key}`)).body;

test('a claimed task with drift says what drifted and what to do; one without says nothing', async () => {
  assert.equal((await claim(await task())).context_drift, undefined);
  const key = await task({ title: 'C-GONE-1', context: ['docs/combat.md', 'src/later.js'] });
  drift();
  const brief = (await claim(key)).context_drift;
  assert.match(brief, /changed since the task was written: docs\/combat\.md/);
  assert.match(brief, /not on main.*: src\/later\.js/);
  assert.match(brief, /no longer has: C-GONE-1/);
  assert.match(brief, /recheck_context with a note.*update:/);
  assert.match(brief, /ask_director instead/);

  const handsOff = await task({ project: 'DH' });
  drift();
  const mine = await s.rpc('claim_task', { task: handsOff });
  assert.match(mine.context_drift, /decide it yourself, nothing here waits for the Director/);
  assert.doesNotMatch(mine.context_drift, /ask_director/);
});

test('acknowledging with a note and an update corrects the task, keeps ticks and leaves a comment', async () => {
  const key = await task();
  await claim(key);
  await s.call('POST', `/api/tasks/${key}/criteria`, { items: [1], evidence: 'npm test' }, 'agent');
  const sha = drift();
  const res = await recheck(key, {
    note: 'Sparks went from 3 to 2.',
    update: { description: 'A beat yields 2 Sparks.', criteria: ['Beat gives 2', 'Has a test'], scope: ['src/sparks.js'] },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.stale_context, undefined);
  assert.equal(res.body.warnings, undefined);
  assert.equal(res.body.description, 'A beat yields 2 Sparks.');
  assert.deepEqual(res.body.criteria.map((c) => [c.text, c.done]), [['Beat gives 2', false], ['Has a test', true]]);
  const comment = res.body.comments.at(-1);
  assert.equal(comment.author, 'agent');
  assert.equal(
    comment.body,
    `**Context drift acknowledged**\n\nSparks went from 3 to 2.\n\n- \`docs/combat.md\`: 1 commit, up to ${sha.slice(0, 7)}\n\nUpdated: description, criteria, scope.`,
  );
  const log = res.body.activity.find((a) => a.action === 'context_rechecked');
  assert.deepEqual([log.detail.updated, log.detail.note], [['description', 'criteria', 'scope'], 'Sparks went from 3 to 2.']);
  assert.equal((await claim(key)).context_drift, undefined, 'the next briefing is clean');
});

test('a note alone records that the task still holds; a bare call stays silent, as before', async () => {
  const key = await task();
  await claim(key);
  drift();
  const noted = await recheck(key, { note: 'Wording only.' });
  assert.match(noted.body.comments.at(-1).body, /Wording only\.[\s\S]*The task itself is unchanged\.$/);
  drift();
  const bare = await recheck(key, {});
  assert.equal(bare.body.stale_context, undefined);
  assert.equal(bare.body.comments.length, noted.body.comments.length);
});

test('context can be corrected too, and what is still off comes back as warnings', async () => {
  const key = await task({ description: 'See C-GONE-1.', context: ['docs/combat.md', 'src/moved.js'] });
  await claim(key);
  const half = await recheck(key, { note: 'moved.js is sparks.js now', update: { context: ['docs/combat.md', 'src/sparks.js'] } });
  assert.equal(half.body.missing_context, undefined);
  assert.deepEqual(half.body.warnings, ["C-GONE-1 isn't in docs/combat.md (reference_patterns)."]);
  const viaMcp = await s.rpc('recheck_context', { task: key, agent: 'agent', update: { description: 'See C-SPARK-1.' } });
  assert.deepEqual([viaMcp.changed, viaMcp.warnings], [['description'], undefined]);
});

test('a refused update acknowledges nothing', async () => {
  const key = await task({ criteria: ['[director] Feels right'] });
  await claim(key);
  drift();
  const status = await recheck(key, { update: { status: 'done' } });
  assert.equal(status.status, 400);
  assert.match(status.body.error, /can't set status here.*Use update_task/);
  assert.equal((await recheck(key, { update: 'x' })).status, 400);
  assert.equal((await recheck(key, { update: { criteria: [] } })).status, 403, 'Director criteria stay the Director\'s');
  assert.equal((await recheck(key, { note: 'mine' }, 'someone-else')).status, 403);
  const t = await get(key);
  assert.equal(t.stale_context.length, 1);
  assert.equal(t.comments.length, 0);
});

test('drift an agent spotted itself can be recorded without a repo; an empty call there is still a 400', async () => {
  const key = await task({ project: 'DN', context: [] });
  await claim(key);
  const res = await recheck(key, { note: 'The API moved to v2.', update: { title: 'Sparks on v2' } });
  assert.deepEqual([res.status, res.body.title], [200, 'Sparks on v2']);
  assert.equal(res.body.comments.at(-1).body, '**Context drift acknowledged**\n\nThe API moved to v2.\n\nUpdated: title.');
  assert.equal((await recheck(key, {})).status, 400);
});

test('an entry listing several files is not a missing file with a comma in its name', async () => {
  const t = await get(await task({ context: ['src/ui.js, src/sparks.js: the panel', 'src/nope.js; later'] }));
  assert.deepEqual(t.missing_context, ['src/nope.js']);
});

test('a loop turn points at the drift; the reviewer of the finished work is not told to fix it', async () => {
  const key = await task({ project: 'DH', priority: 'urgent' });
  drift();
  assert.equal((await s.director('POST', '/api/projects/DH/loop/start', { goal: 'g', participants: ['agent', 'other'] })).status, 200);
  const turn = (await s.call('POST', '/api/projects/DH/loop/next', {}, 'agent')).body;
  assert.deepEqual([turn.action, turn.task.key], ['implement', key]);
  assert.match(turn.instructions, /context has drifted: do what context_drift says first/);
  await s.call('POST', `/api/tasks/${key}/submit`, { summary: 'done' }, 'agent');
  const review = (await s.call('POST', `/api/tasks/${key}/claim-review`, {}, 'other')).body;
  assert.equal((review.task ?? review).context_drift, undefined);
});
