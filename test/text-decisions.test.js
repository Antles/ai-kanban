// What agent CLIs that can't talk to the board are told about the project's decisions, in prompts made from a real board's turns.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { buildTextPrompt } from '../scripts/text-protocol.js';
import { startServer } from './helpers.js';

let s;
before(async () => {
  s = await startServer();
});
after(() => s.close());

// The two prompts for one task of a new project with these decisions, and the turns they were made from.
async function prompts(key, decisions, fields = {}) {
  await s.director('POST', '/api/projects', { key, name: key, hands_off: true });
  for (const d of decisions) assert.equal((await s.director('POST', `/api/projects/${key}/decisions`, d)).status, 201);
  const { key: task } = await s.rpc('create_task', { project: key, title: 'Save the file', status: 'todo', ...fields });
  await s.rpc('loop_start', { project: key, goal: 'Build it', participants: ['ann', 'bob'] }, 'ann');
  const build = await s.rpc('loop_next_turn', { project: key, agent: 'ann' });
  assert.equal(build.action, 'implement', JSON.stringify(build));
  await s.rpc('submit_for_review', { task, summary: 'Did it', no_code: true }, 'ann');
  const review = await s.rpc('loop_next_turn', { project: key, agent: 'bob' });
  assert.equal(review.action, 'review', JSON.stringify(review));
  return [[build, 'ann'], [review, 'bob']].map(([turn, agent]) => ({ turn, text: buildTextPrompt(turn, { project: key, agent }) }));
}
// A section with its heading, up to the next one.
const sectionOf = (text, title) => text.match(new RegExp(`^## ${title}\\n[\\s\\S]*?(?=\\n\\n##? |$(?![\\s\\S]))`, 'm'))?.[0];

test('building and reviewing, the matching decisions are there in full, with the reasons', async () => {
  const decision = 'Write to a new file first.\n\nThen, in this order:\n- flush it\n- rename it over the old one\n\nNever write in place.';
  const rationale = 'A crash left half a file.\n\nIt happened twice.';
  const both = await prompts('FULL', [
    { title: 'Saves are atomic', decision, rationale, tags: ['files'] },
    { title: 'File names are lower case', decision: 'Always.', tags: ['files'] },
  ], { labels: ['files'] });
  for (const { text } of both) {
    assert.equal(
      sectionOf(text, 'Decisions that hold for this task'),
      `## Decisions that hold for this task\n### D-002: File names are lower case\nAlways.\n\n### D-001: Saves are atomic\n${decision}\n\nWhy: ${rationale}`,
    );
  }
});

test('without decisions, no prompt mentions them', async () => {
  for (const { text } of await prompts('NONE', [], { labels: ['files'] })) assert.doesNotMatch(text, /decision/i);
});

const OTHERS = 'Other decisions of the project, by title';
const listed = (field) => [...field.list.map((d) => `- ${d.id}: ${d.title}`), ...(field.not_listed ? [`- and ${field.not_listed} more`] : [])].join('\n');

test("the others are there by title, in the board's order, with the closing line to name one in", async () => {
  const [build, review] = await prompts('REST', [
    { title: 'Old and for everything', decision: 'Hidden text.' },
    { title: 'About colours', decision: 'Hidden text.', tags: ['ui'] },
    { title: 'Saves are atomic', decision: 'Shown text.', tags: ['files'] },
  ], { labels: ['files'] });
  for (const [{ text }, closing] of [[build, 'SUMMARY (or BLOCKED)'], [review, 'FEEDBACK']]) {
    assert.equal(
      sectionOf(text, OTHERS),
      `## ${OTHERS}\nYou can't open these here. If a title seems to matter for this work, name it in ${closing}.\n- D-001: Old and for everything\n- D-002: About colours`,
    );
    assert.match(text, /Shown text\./);
    assert.doesNotMatch(text, /Hidden text|get_decision/);
  }
});

test('the list stays within 1,500 characters, and says how many it leaves out', async () => {
  for (const [key, length] of [['LONG', 300], ['HALF', 60], ['TINY', 1]]) {
    for (const { turn, text } of await prompts(key, Array.from({ length: 60 }, () => ({ title: 'x'.repeat(length), decision: 'ok' })))) {
      const part = sectionOf(text, OTHERS);
      const field = turn.task.other_decisions;
      assert.ok(part.length <= 1500, `${key}, ${turn.action}: ${part.length}`);
      assert.ok(part.endsWith(`.\n${listed(field)}`), part);
      assert.equal(field.list.length + field.not_listed, 60);
      assert.doesNotMatch(text, /get_decision/);
    }
  }
});

test('no list when the briefing carries every decision', async () => {
  for (const { text } of await prompts('ALL', [{ title: 'Saves are atomic', decision: 'ok', tags: ['files'] }], { labels: ['files'] })) {
    assert.match(text, /### D-001: Saves are atomic/);
    assert.equal(sectionOf(text, OTHERS), undefined);
  }
});
