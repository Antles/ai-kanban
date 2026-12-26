import { test } from 'node:test';
import assert from 'node:assert/strict';
import { globsOverlap, matchesGlob } from '../src/glob.js';

test('two globs overlap exactly when some path matches both', () => {
  // Every glob of up to three of these parts, against every path of up to six characters that they could tell apart.
  const upTo = (length, parts) => {
    const all = [];
    let last = [''];
    for (let n = 0; n < length; n++) all.push(...(last = last.flatMap((start) => parts.map((part) => start + part))));
    return all;
  };
  const globs = [...new Set(upTo(3, ['a', 'b', '/', '?', '*', '**']))];
  const paths = upTo(6, ['a', 'b', '/']);
  const matched = globs.map((glob) => BigInt(`0b${paths.map((path) => (matchesGlob(path, glob) ? 1 : 0)).join('')}`));
  const wrong = [];
  globs.forEach((a, i) => globs.forEach((b, j) => globsOverlap(a, b) !== ((matched[i] & matched[j]) !== 0n) && wrong.push(`${a} and ${b}`)));
  assert.deepEqual(wrong, []);
});
