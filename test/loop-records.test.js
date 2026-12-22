// What a loop leaves behind: spend, a scoreboard, lessons that carry over, and a report of each run.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.js';
import { similarity } from '../src/lessons.js';

let s;
before(async () => {
  s = await startServer();
});
after(() => s.close());

const project = (key, extra = {}) => s.director('POST', '/api/projects', { key, name: key, hands_off: true, ...extra });
async function round(project, agent, reviewer, verdicts, extra = {}, input = {}) {
  const { key } = (await s.call('POST', '/api/tasks', { project, title: `T by ${agent}`, status: 'todo', ...input }, agent)).body;
  let last;
  for (const v of verdicts) {
    last = (await s.call('POST', `/api/tasks/${key}/claim`, {}, agent)).body;
    await s.call('POST', `/api/tasks/${key}/submit`, { summary: 'did it' }, agent);
    const res = await s.call('POST', `/api/tasks/${key}/review`, { verdict: v, feedback: 'because', ...extra }, reviewer);
    assert.equal(res.status, 200, JSON.stringify(res.body));
  }
  return { key, claimed: last };
}

test('the scoreboard counts what happened to each submission, and bugs that got past review', async () => {
  await project('SCORE');
  const { key } = await round('SCORE', 'claude', 'codex', ['accept']);
  await round('SCORE', 'claude', 'codex', ['changes', 'accept']);
  await round('SCORE', 'codex', 'claude', ['changes', 'changes', 'accept'], {}, { type: 'bug' });
  await s.call('POST', '/api/tasks', { project: 'SCORE', title: 'It broke', type: 'bug', caused_by: key }, 'claude');
  await s.call('POST', '/api/projects/SCORE/usage', { input_tokens: 100, output_tokens: 50, cached_tokens: 1000, cost_usd: 0.5 }, 'claude');

  const { agents } = (await s.call('GET', '/api/projects/SCORE/scoreboard')).body;
  const claude = agents.find((a) => a.agent === 'claude');
  const codex = agents.find((a) => a.agent === 'codex');
  assert.equal(claude.provider, 'anthropic');
  assert.equal(claude.submissions, 3);
  assert.equal(claude.accepted, 2);
  assert.equal(claude.first_pass_rate, 0.5);
  assert.equal(claude.escaped_bugs, 1);
  assert.equal(claude.tokens, 150);
  assert.equal(claude.cost_per_accepted, 0.25);
  assert.equal(codex.first_pass_rate, 0);
  assert.equal(codex.returned_by_review, 2);
  assert.equal(codex.reviews, 3);
  assert.equal(codex.missed_in_review, 1);
  assert.equal(codex.by_type.bug.accepted, 1);
  assert.equal((await s.call('GET', `/api/tasks/SCORE-4`)).body.caused_by, key);
});

test('usage reports are checked', async () => {
  await project('USE');
  assert.equal((await s.call('POST', '/api/projects/USE/usage', { input_tokens: -1 }, 'a')).status, 400);
  assert.equal((await s.call('POST', '/api/projects/USE/usage', { cost_usd: 'free' }, 'a')).status, 400);
  assert.equal((await s.call('POST', '/api/projects/USE/usage', { task: 'USE-99' }, 'a')).status, 404);
});

test('feedback that comes up twice becomes a rule in briefings; one task never counts twice', async () => {
  await project('LEARN');
  const lesson = 'Validate user input on the server, not only in the form';
  const { key } = await round('LEARN', 'ann', 'bob', ['changes', 'changes'], { lesson });
  let [l] = (await s.call('GET', '/api/projects/LEARN/lessons')).body;
  assert.equal(l.status, 'candidate');
  assert.equal(l.sightings, 1);
  assert.equal((await s.call('GET', `/api/tasks/${key}/briefing`)).body.lessons, undefined);

  await round('LEARN', 'bob', 'ann', ['changes'], { lesson: 'Always validate user input on the server and not only in the form.' });
  const all = (await s.call('GET', '/api/projects/LEARN/lessons')).body;
  assert.equal(all.length, 1, 'the same rule in other words is the same lesson');
  [l] = all;
  assert.equal(l.status, 'active');

  const { claimed } = await round('LEARN', 'ann', 'bob', ['accept']);
  assert.deepEqual(claimed.lessons, [{ id: 'L-1', text: lesson }]);
  assert.equal((await s.call('GET', '/api/projects/LEARN/lessons?status=active')).body[0].shown, 1);
});

test('a rule that keeps being broken by those who were told is retired', async () => {
  await project('RETIRE');
  await s.call('POST', '/api/projects/RETIRE/lessons', { text: 'Name every migration after its ticket' }, 'ann');
  for (let i = 0; i < 6; i++) await round('RETIRE', 'ann', 'bob', [i % 2 ? 'accept' : 'changes'], i % 2 ? {} : { lesson: 'Name every migration after its ticket' });
  const [l] = (await s.call('GET', '/api/projects/RETIRE/lessons')).body;
  const { shown, recurred } = l;
  assert.equal(l.status, 'active', `not yet: ${recurred}/${shown}`);
  await round('RETIRE', 'ann', 'bob', ['changes'], { lesson: 'Name every migration after its ticket' });
  const [after] = (await s.call('GET', '/api/projects/RETIRE/lessons')).body;
  assert.equal(after.status, 'retired');
  assert.match(after.retired_reason, /Came up again on 4 of the 7 tasks/);
});

test('lessons can be limited to labels or types, retired by hand and brought back', async () => {
  await project('MATCH');
  await s.call('POST', '/api/projects/MATCH/lessons', { text: 'Use the design tokens', labels: 'ui' }, 'ann');
  const ui = await round('MATCH', 'ann', 'bob', ['accept'], {}, { labels: ['ui'] });
  const api = await round('MATCH', 'ann', 'bob', ['accept'], {}, { labels: ['api'] });
  assert.equal(ui.claimed.lessons.length, 1);
  assert.equal(api.claimed.lessons, undefined);
  assert.equal((await s.call('PATCH', '/api/projects/MATCH/lessons/L-1', { status: 'retired' })).body.status, 'retired');
  assert.equal((await round('MATCH', 'ann', 'bob', ['accept'], {}, { labels: ['ui'] })).claimed.lessons, undefined);
  assert.equal((await s.call('PATCH', '/api/projects/MATCH/lessons/1', { status: 'active' })).body.status, 'active');
  assert.equal((await s.call('PATCH', '/api/projects/MATCH/lessons/9', { status: 'active' })).status, 404);
});

test('similarity looks at the words that carry the rule', () => {
  assert.ok(similarity('Run the linter before you commit', 'Always run the linter before a commit') >= 0.6);
  assert.ok(similarity('Run the linter before you commit', 'Write a test for every bug fix') < 0.2);
});

test('each run gets a record and a page that shows what agents wrote as text, never as HTML', async () => {
  await project('REP');
  assert.equal((await s.call('GET', '/api/projects/REP/loop/runs/latest')).status, 404);
  const evil = '</script><script>alert(1)</script><img src=x onerror=alert(2)>';
  await s.call('POST', '/api/projects/REP/loop/start', { goal: `Ship it ${evil}`, participants: ['ann', 'bob'], reset_iterations: true });
  await round('REP', 'ann', 'bob', ['changes', 'accept'], {}, { title: `Feature ${evil}` });
  await s.call('POST', '/api/projects/REP/usage', { task: 'REP-1', input_tokens: 1200, cost_usd: 0.12 }, 'ann');
  await s.call('POST', '/api/projects/REP/loop/complete', { mode: 'propose', summary: 'Done' }, 'ann');
  await s.call('POST', '/api/projects/REP/loop/verify', { verdict: 'accept', feedback: 'Yes' }, 'bob');

  const runs = (await s.call('GET', '/api/projects/REP/loop/runs')).body;
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'completed');
  const report = (await s.call('GET', '/api/projects/REP/loop/runs/latest')).body;
  assert.equal(report.built[0].rounds, 2);
  const res = await fetch(`${s.base}${runs[0].report_url}`);
  const html = await res.text();
  assert.match(res.headers.get('content-security-policy'), /default-src 'none'.*sandbox allow-scripts/);
  assert.ok(!html.includes('<script>alert(1)'), 'no script from a title or goal');
  assert.ok(!html.includes('<img src=x'), 'no markup from a title or goal');
  assert.match(html, /\$0\.12/);

  // Restarting makes a new run; the old one keeps its numbers.
  await s.call('POST', '/api/projects/REP/loop/start', { goal: 'More', participants: ['ann', 'bob'], reset_iterations: true });
  const again = (await s.call('GET', '/api/projects/REP/loop/runs')).body;
  assert.equal(again.length, 2);
  assert.equal(again[1].status, 'completed');
});
