// What the oldest Node that package.json allows can't do, found on every Node. CI runs all tests on both, but only after a push.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

test('no SQL has numbered placeholders, which the SQLite module of Node 22.13 refuses', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const files = ['src', 'scripts', 'test'].flatMap((dir) => fs.readdirSync(path.join(root, dir)).filter((f) => f.endsWith('.js')).map((f) => `${dir}/${f}`));
  const found = files.flatMap((f) => fs.readFileSync(path.join(root, f), 'utf8').split('\n').flatMap((line, i) => (/[ '"`(=,]\?\d+\b/.test(line) ? [`${f}:${i + 1}`] : [])));
  assert.deepEqual(found, []);
});
