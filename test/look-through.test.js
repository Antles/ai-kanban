// What scripts/look-through.js sees of what is about to reach somebody: also where nobody looks, and what was taken out again.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { lookThrough, newBetween, wordsToKeep } from '../scripts/look-through.js';
import { tempRepo } from './helpers.js';

const TOKEN = `ghp_${'a1'.repeat(18)}`;
const words = wordsToKeep({ projects: [{ key: 'GARDEN', name: 'Secret Garden', folder: 'geheimer-gärtner' }], home: '/Users/somebody' });
let repo;
let base;
before(() => {
  repo = tempRepo();
  base = repo.commit({ 'a.md': 'one\n', 'old.bin': Buffer.from([0, 1, 2]) }, 'First');
});
after(() => repo.remove());

// Each on a branch of its own from the first commit. commits: [[files, message]].
async function seen(name, ...commits) {
  repo.git('checkout', '-q', '-B', name, base);
  for (const [files, message = 'Work'] of commits) repo.commit(files, message);
  return newBetween(repo.dir, base, repo.git('rev-parse', 'HEAD'));
}
const what = async (texts) => (await lookThrough(texts.map((t) => ({ where: '', ...t })), words)).map((f) => f.what);

test('a token is found in every kind of file', async () => {
  for (const [name, file, bytes] of [
    ['text', 'x.md', `A line\n${TOKEN}\n`],
    ['binary', 'x.bin', Buffer.concat([Buffer.from([0, 1, 2, 10, 0, 255]), Buffer.from(TOKEN), Buffer.from([0, 0])])],
    ['utf-16', 'x.txt', Buffer.from(`\ufeffA line\n${TOKEN}\n`, 'utf16le')],
    ['utf-16, the other way round', 'x.txt', Buffer.from(`\ufeffA line\n${TOKEN}\n`, 'utf16le').swap16()],
  ]) {
    const { lines } = await seen('kind', [{ [file]: bytes }]);
    assert.deepEqual(await what(lines), ['a GitHub token'], name);
  }
  // Letters that aren't ASCII, in both.
  const { lines } = await seen('letters', [{ 'x.txt': Buffer.from('\ufeffim geheimer gärtner\n', 'utf16le'), 'y.txt': Buffer.from('\ufeffim geheimer gärtner\n', 'utf16le').swap16() }]);
  assert.equal((await what(lines.map((l, i) => ({ ...l, where: String(i) })))).length, 2);
  // Git is told not to show this one.
  const hidden = await seen('hidden', [{ '.gitattributes': '*.lock -diff\n', 'x.lock': `${TOKEN}\n` }]);
  assert.deepEqual(await what(hidden.lines), ['a GitHub token']);
});

test('what was taken out again is found where it was, and nowhere else', async () => {
  const out = await seen('again', [{ 'x.md': `one\n${TOKEN}\n` }], [{ 'x.md': 'one\ntwo\n' }]);
  assert.deepEqual(await what(out.lines), []);
  assert.deepEqual(await what(out.way), ['a GitHub token']);
  const [line] = out.way;
  assert.deepEqual([line.file, line.line, line.commit], ['x.md', 2, repo.git('rev-parse', '--short', 'HEAD~1')]);
  // It came in with a merge, and only there.
  repo.git('checkout', '-q', '-B', 'side', base);
  repo.commit({ 'b.md': 'b\n' }, 'Side');
  repo.git('checkout', '-q', 'again');
  repo.git('merge', '-q', '--no-ff', '--no-commit', 'side');
  fs.writeFileSync(path.join(repo.dir, 'c.md'), `${TOKEN}\n`);
  repo.git('add', '-A');
  repo.git('commit', '-q', '-m', 'Merge it');
  const from = repo.git('rev-parse', 'HEAD~1');
  const merge = repo.commit({ 'c.md': 'nothing\n' }, 'Take it out');
  assert.deepEqual(await what((await newBetween(repo.dir, from, merge)).way), ['a GitHub token']);
});

test('the name of a file, a message and an author count too, and a file that was only changed has no new name', async () => {
  const out = await seen('names', [{ 'docs/secret-garden-plan.md': 'plain\n', 'a.md': 'two\n' }, 'As GARDEN-12 did'], [{ 'docs/secret-garden-plan.md': null, 'docs/plan.md': 'plain\n' }]);
  assert.deepEqual(out.names.map((n) => n.file), ['docs/plan.md', 'docs/secret-garden-plan.md']);
  assert.deepEqual(await what(out.names.map((n) => ({ text: n.file }))), ['the name of another project of yours']);
  assert.deepEqual(await what(out.commits.map((c) => ({ text: c.message }))), ['a task of another project of yours']);
  assert.deepEqual(out.commits[0].people, ['t <t@t>']);
});

test('it says what nobody can see from here', async () => {
  const out = await seen('unseen', [{ 'shot.png': Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]), 'big.mov': 'version https://git-lfs.github.com/spec/v1\noid sha256:1\nsize 5\n', 'x.md': 'x\n' }]);
  assert.deepEqual([...out.unseen.keys()].sort(), ['big.mov', 'shot.png']);
  assert.match(out.unseen.get('shot.png'), /only the plain text in it was looked at/);
  assert.match(out.unseen.get('big.mov'), /kept outside of git/);
});

test('lines in a hunk that look like something else are read as what they are', async () => {
  const text = `++ b/other.md\ncommit of this round 123\nBinary files a and b differ\n@@ -1 +1 @@\n${TOKEN}\n`;
  const { lines, unseen } = await seen('looks-like', [{ 'x.md': text }]);
  assert.deepEqual(lines.map((l) => [l.file, l.line, l.text]), text.trimEnd().split('\n').map((t, i) => ['x.md', i + 1, t]));
  assert.equal(unseen.size, 0);
});
