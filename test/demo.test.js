// The demo is the whole system end to end: board, bridge, runner and two scripted agents on a real repo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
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

test('two agents and a runner with tokens of their own do the same on a team board, far from any limit', { timeout: 60_000 }, async (t) => {
  // Every request, by the token it came with, and every answer that said to slow down.
  const asked = new Map();
  let refused = 0;
  const { emit } = http.Server.prototype;
  t.mock.method(http.Server.prototype, 'emit', function (event, req, res) {
    if (event === 'request') {
      const token = /^Bearer (kb[ar]_)/.exec(req.headers.authorization)?.[0];
      if (token) asked.set(req.headers.authorization, (asked.get(req.headers.authorization) ?? 0) + 1);
      res.on('finish', () => (refused += res.statusCode === 429 ? 1 : 0));
    }
    return emit.apply(this, arguments);
  });
  const lines = [];
  const out = await runDemo({ team: true, log: (tag, msg) => lines.push(`${tag}: ${msg}`) });
  try {
    assert.deepEqual(demoProblems(out), [], lines.join('\n'));
    assert.equal(refused, 0);
    assert.deepEqual(out.usage.map((u) => [u.name, u.requests_a_minute, u.over_limit_at]), [['ada', 600, null], ['bo', 600, null], ['machine', 6000, null]]);
    // All of it, at full speed, not even what one minute allows.
    assert.equal(asked.size, 3);
    for (const n of asked.values()) assert.ok(n > 10 && n < 200, String(n));
  } finally {
    await out.close();
  }
});
