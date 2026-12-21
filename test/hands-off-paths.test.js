import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, tempRepo } from './helpers.js';

// In a hands-off project nobody is there to hand out unlock labels, so protected paths are open to agents.
// The handoff still names the protected files that changed, for the reviewing agent.
let s;
let repo;
let work;
const RULES = [{ glob: 'golden/**', unlock_label: 'golden-change' }, { glob: 'AGENTS.md' }];
before(async () => {
  s = await startServer();
  repo = tempRepo();
  repo.commit({ 'AGENTS.md': 'v1', 'golden/a.txt': '1', 'src/a.js': '1' }, 'base');
  work = repo.commit({ 'AGENTS.md': 'v2', 'golden/a.txt': '2', 'src/a.js': '2' }, 'work');
  await s.director('POST', '/api/projects', { key: 'HP', hands_off: true, repo_path: repo.dir, protected_paths: RULES });
});
after(() => {
  repo.remove();
  return s.close();
});

const agent = (method, path, body, name = 'claude') => s.call(method, path, body, name);
const task = async (fields = {}) => (await agent('POST', '/api/tasks', { project: 'HP', title: 't', status: 'todo', ...fields })).body;

test('every protected path is unlocked, and planning into one warns about nothing', async () => {
  const t = await task({ scope: ['golden/**', 'AGENTS.md'] });
  assert.equal(t.warnings, undefined);
  const brief = (await agent('POST', `/api/tasks/${t.key}/claim`, {})).body;
  assert.deepEqual(brief.protected_paths, RULES.map((r) => ({ ...r, unlocked: true })));
});

test('agents may use the unlock label themselves', async () => {
  const t = await task({ labels: ['golden-change'] });
  assert.deepEqual(t.labels, ['golden-change']);
  const other = await task();
  assert.equal((await agent('PATCH', `/api/tasks/${other.key}`, { labels: ['golden-change'] })).status, 200);
});

test('changing protected files is noted for the reviewer, not a violation, and accepting needs no excuse', async () => {
  const { key } = await task();
  await agent('POST', `/api/tasks/${key}/claim`, {});
  const sub = await agent('POST', `/api/tasks/${key}/submit`, { summary: 'done', commit: work });
  assert.equal(sub.status, 200);
  assert.equal(sub.body.warnings, undefined);
  assert.equal(sub.body.handoff.violations, undefined);
  assert.deepEqual(sub.body.handoff.protected_changes, [
    { rule: 'golden/**', files: ['golden/a.txt'] },
    { rule: 'AGENTS.md', files: ['AGENTS.md'] },
  ]);
  await s.director('POST', '/api/projects/HP/loop/start', { goal: 'g', participants: ['claude', 'gemini'] });
  const turn = (await agent('POST', '/api/projects/HP/loop/next', {}, 'gemini')).body;
  assert.deepEqual([turn.action, turn.task.key], ['review', key]);
  assert.match(turn.instructions, /It changed protected files \(golden\/a\.txt, AGENTS\.md\)/);
  assert.equal((await agent('POST', `/api/tasks/${key}/review`, { verdict: 'accept' }, 'gemini')).body.status, 'done');
});

test('scope still flags, and an agent can widen it', async () => {
  const { key } = await task({ scope: ['src/**'] });
  await agent('POST', `/api/tasks/${key}/claim`, {});
  const first = await agent('POST', `/api/tasks/${key}/submit`, { summary: 'done', commit: work });
  assert.deepEqual(first.body.handoff.violations.map((v) => v.kind), ['out_of_scope']);
  assert.equal((await agent('PATCH', `/api/tasks/${key}`, { scope: ['**'] })).status, 200);
  const again = await agent('POST', `/api/tasks/${key}/submit`, { summary: 'done', commit: work });
  assert.equal(again.body.handoff.violations, undefined);
});

test('switching hands-off back off locks them again', async () => {
  const t = await task();
  await s.director('PATCH', '/api/projects/HP', { hands_off: false });
  const detail = (await agent('GET', `/api/tasks/${t.key}`)).body;
  assert.deepEqual(detail.protected_paths.map((p) => p.unlocked), [false, false]);
  assert.equal((await agent('PATCH', `/api/tasks/${t.key}`, { labels: ['golden-change'] })).status, 403);
});
