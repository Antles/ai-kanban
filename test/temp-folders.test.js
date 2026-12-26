import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import './helpers.js';

const at = (file) => JSON.stringify(new URL(file, import.meta.url).href);

for (const [name, end, status] of [['passes', '', 0], ['fails', "throw new Error('no');", 1]]) {
  test(`a test file that ${name} leaves nothing in the temp folder`, () => {
    const TMPDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-temp-'));
    const code = `
      import fs from 'node:fs';
      import os from 'node:os';
      import path from 'node:path';
      const { tempRepo } = await import(${at('./helpers.js')});
      await import(${at('./fake-git-host.js')});
      const repo = tempRepo();
      repo.commit({ 'a.txt': 'a' });
      const own = fs.mkdtempSync(path.join(os.tmpdir(), 'own-'));
      fs.writeFileSync(path.join(own, 'b.txt'), 'b');
      console.log(fs.readdirSync(os.tmpdir()).length);
      ${end}`;
    const ran = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', code], { encoding: 'utf8', cwd: path.dirname(fileURLToPath(import.meta.url)), env: { ...process.env, TMPDIR } });
    assert.equal(ran.status, status, ran.stderr);
    assert.ok(Number(ran.stdout) >= 3, `it made some: ${ran.stdout}`);
    assert.deepEqual(fs.readdirSync(TMPDIR), []);
  });
}
