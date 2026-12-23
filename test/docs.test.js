// Links between the documents people read, checked: the file is there, and so is the heading.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// GitHub's anchors: lower case, punctuation dropped, spaces to hyphens.
const anchor = (heading) => heading.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
const withoutCode = (text) => text.replace(/^```[\s\S]*?^```$/gm, '');
const anchors = (file) => [...withoutCode(fs.readFileSync(file, 'utf8')).matchAll(/^#{1,6} (.+)$/gm)].map((m) => anchor(m[1]));

test('links in the README, the guides and the design lead somewhere', () => {
  const setup = fs.readdirSync(path.join(ROOT, 'docs/setup')).map((f) => `docs/setup/${f}`);
  assert.deepEqual(setup.sort(), ['docs/setup/cloud.md', 'docs/setup/laptop.md', 'docs/setup/team-server.md']);
  // INSTALL.md is read at the top of the bundle, next to the README.
  const docs = ['README.md', 'CHANGELOG.md', 'CONTRIBUTING.md', 'docs/design/teams.md', ...setup, 'release/INSTALL.md'];
  const broken = [];
  let count = 0;
  for (const doc of docs) {
    const home = doc.startsWith('release/') ? ROOT : path.join(ROOT, path.dirname(doc));
    for (const [, target] of withoutCode(fs.readFileSync(path.join(ROOT, doc), 'utf8')).matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^[a-z]+:/.test(target)) continue;
      count += 1;
      const [file, heading] = target.split('#');
      const full = file ? path.resolve(home, file) : path.join(ROOT, doc);
      if (!fs.existsSync(full)) broken.push(`${doc}: ${target} (no such file)`);
      else if (heading && !anchors(full).includes(heading)) broken.push(`${doc}: ${target} (no such heading)`);
    }
  }
  assert.deepEqual(broken, []);
  assert.ok(count > 40, `only ${count} links found`);
});
