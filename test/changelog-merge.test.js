// Two branches adding entries to CHANGELOG.md merge cleanly with the repo's .gitattributes,
// and the test records what happens when a release heading is cut between branch and merge.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempRepo } from './helpers.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GITATTRIBUTES = fs.readFileSync(path.join(ROOT, '.gitattributes'), 'utf8');

const BASE_CHANGELOG = `# Changelog

## Not released yet

### New

- Existing new item.

### Fixed

- Existing fixed item.

### Upgrading

Nothing to do.

## 1.0.0

The first release.
`;

function withLineAfter(text, marker, line) {
  assert.ok(text.includes(marker), `missing marker: ${marker}`);
  return text.replace(marker, `${marker}\n\n${line}`);
}

function mergeTwo(attrs) {
  const repo = tempRepo();
  try {
    const initial = { 'CHANGELOG.md': BASE_CHANGELOG, ...(attrs !== null && { '.gitattributes': attrs }) };
    repo.commit(initial, 'initial');

    repo.git('checkout', '-q', '-b', 'branch-one');
    repo.commit({ 'CHANGELOG.md': withLineAfter(BASE_CHANGELOG, '### New', '- Entry from branch one.') }, 'add one');

    repo.git('checkout', '-q', 'main');
    repo.git('checkout', '-q', '-b', 'branch-two');
    repo.commit({ 'CHANGELOG.md': withLineAfter(BASE_CHANGELOG, '### New', '- Entry from branch two.') }, 'add two');

    repo.git('checkout', '-q', 'main');
    repo.git('merge', '--no-ff', '--no-edit', 'branch-one');

    // Also verify git merge-tree (used by runner pull-request conflict checks).
    if (attrs !== null) repo.git('merge-tree', '--write-tree', 'main', 'branch-two');
    repo.git('merge', '--no-ff', '--no-edit', 'branch-two');

    return { content: fs.readFileSync(path.join(repo.dir, 'CHANGELOG.md'), 'utf8') };
  } finally {
    repo.remove();
  }
}

test('repo .gitattributes sets merge=union for CHANGELOG.md', () => {
  assert.match(GITATTRIBUTES, /^CHANGELOG\.md\s+merge=union\s*$/m);
});

test('two branches adding lines at the top of CHANGELOG.md merge cleanly and keep both entries', () => {
  // Without .gitattributes, git reports a conflict in CHANGELOG.md.
  assert.throws(
    () => mergeTwo(null),
    (err) => /CONFLICT.*CHANGELOG\.md/.test(`${err.stdout ?? ''}${err.stderr ?? ''}`),
  );

  // With the repo's exact .gitattributes (in a temp repo without .git/info/attributes), both land cleanly.
  const { content } = mergeTwo(GITATTRIBUTES);
  assert.ok(!content.includes('<<<<<<<'), 'no conflict markers');
  assert.ok(!content.includes('>>>>>>>'), 'no conflict markers');
  const oneAt = content.indexOf('- Entry from branch one.');
  const twoAt = content.indexOf('- Entry from branch two.');
  const existingAt = content.indexOf('- Existing new item.');
  assert.ok(oneAt > content.indexOf('### New'), 'branch one entry is under ### New');
  assert.ok(twoAt > content.indexOf('### New'), 'branch two entry is under ### New');
  assert.ok(oneAt < existingAt && twoAt < existingAt, 'both new entries stay above existing items');
  assert.ok(oneAt < content.indexOf('### Fixed'), 'branch one entry is before ### Fixed');
  assert.ok(twoAt < content.indexOf('### Fixed'), 'branch two entry is before ### Fixed');
});

test('release cut in between: renaming Not released yet to a version puts the late entry under the released version', () => {
  const repo = tempRepo();
  try {
    repo.commit({ '.gitattributes': GITATTRIBUTES, 'CHANGELOG.md': BASE_CHANGELOG }, 'initial');

    // Task branch adds an entry under "Not released yet" -> "### New".
    repo.git('checkout', '-q', '-b', 'late-task');
    repo.commit({ 'CHANGELOG.md': withLineAfter(BASE_CHANGELOG, '### New', '- Late entry from task.') }, 'task entry');

    // Release 1.1.0 is cut on main: "Not released yet" becomes "## 1.1.0", and a fresh empty section starts above it.
    repo.git('checkout', '-q', 'main');
    const released = BASE_CHANGELOG.replace(
      '## Not released yet\n',
      '## Not released yet\n\n### New\n\n### Fixed\n\n### Upgrading\n\nNothing to do.\n\n## 1.1.0\n',
    );
    repo.commit({ 'CHANGELOG.md': released }, 'release 1.1.0');

    repo.git('merge', '--no-ff', '--no-edit', 'late-task');
    const merged = fs.readFileSync(path.join(repo.dir, 'CHANGELOG.md'), 'utf8');
    assert.ok(!merged.includes('<<<<<<<'), 'union merge reports no conflict');
    const entryAt = merged.indexOf('- Late entry from task.');
    const v110At = merged.indexOf('## 1.1.0');
    assert.ok(entryAt !== -1, 'entry is preserved');
    assert.ok(v110At !== -1 && entryAt > v110At, 'late entry silently lands under ## 1.1.0 instead of ## Not released yet');
  } finally {
    repo.remove();
  }
});

test('release cut in between: inserting ## 1.1.0 heading directly above ### New puts the late entry under 1.1.0', () => {
  const repo = tempRepo();
  try {
    repo.commit({ '.gitattributes': GITATTRIBUTES, 'CHANGELOG.md': BASE_CHANGELOG }, 'initial');

    repo.git('checkout', '-q', '-b', 'late-task');
    repo.commit({ 'CHANGELOG.md': withLineAfter(BASE_CHANGELOG, '### New', '- Late entry from task.') }, 'task entry');

    repo.git('checkout', '-q', 'main');
    const released = BASE_CHANGELOG.replace('## Not released yet\n', '## Not released yet\n\n## 1.1.0\n');
    repo.commit({ 'CHANGELOG.md': released }, 'release 1.1.0');

    repo.git('merge', '--no-ff', '--no-edit', 'late-task');
    const merged = fs.readFileSync(path.join(repo.dir, 'CHANGELOG.md'), 'utf8');
    assert.ok(!merged.includes('<<<<<<<'), 'union merge reports no conflict');
    const entryAt = merged.indexOf('- Late entry from task.');
    const v110At = merged.indexOf('## 1.1.0');
    assert.ok(entryAt !== -1, 'entry is preserved');
    assert.ok(v110At !== -1 && entryAt > v110At, 'late entry silently lands under ## 1.1.0 instead of ## Not released yet');
  } finally {
    repo.remove();
  }
});

test('release cut in between: renaming only ## Not released yet in place keeps the line under the released heading', () => {
  const repo = tempRepo();
  try {
    repo.commit({ '.gitattributes': GITATTRIBUTES, 'CHANGELOG.md': BASE_CHANGELOG }, 'initial');

    repo.git('checkout', '-q', '-b', 'late-task');
    repo.commit({ 'CHANGELOG.md': withLineAfter(BASE_CHANGELOG, '### New', '- Late entry from task.') }, 'task entry');

    repo.git('checkout', '-q', 'main');
    const released = BASE_CHANGELOG.replace('## Not released yet', '## 1.1.0');
    repo.commit({ 'CHANGELOG.md': released }, 'release 1.1.0');

    repo.git('merge', '--no-ff', '--no-edit', 'late-task');
    const merged = fs.readFileSync(path.join(repo.dir, 'CHANGELOG.md'), 'utf8');
    assert.ok(!merged.includes('<<<<<<<'), 'union merge reports no conflict');
    assert.ok(merged.includes('- Late entry from task.'), 'entry is preserved');
    assert.ok(merged.indexOf('- Late entry from task.') > merged.indexOf('## 1.1.0'), 'late entry lands under ## 1.1.0');
  } finally {
    repo.remove();
  }
});
