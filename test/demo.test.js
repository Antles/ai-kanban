// The demo is the whole system end to end: board, bridge, runner and two scripted agents on a real repo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { demoProblems, runDemo } from '../scripts/demo.js';

test('a loop with nobody watching plans, builds, catches a false claim, reviews, merges and finishes', { timeout: 60_000 }, async () => {
  const lines = [];
  const out = await runDemo({ log: (tag, msg) => lines.push(`${tag}: ${msg}`) });
  try {
    assert.deepEqual(demoProblems(out), [], lines.join('\n'));
    const html = fs.readFileSync(out.reportFile, 'utf8');
    assert.match(html, /Claimed a pass that failed/);
    assert.match(html, /Sent back in review/);
    assert.equal(out.report.lessons.length, 0, 'one sighting is not a lesson yet');
  } finally {
    await out.close();
  }
});
