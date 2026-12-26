// What a test file makes in the temp folder is gone when its process ends, whether it passed or not, and no test has to remember it. A run of
// all tests makes thousands of repos there, which filled a disk within days.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const made = new Set();
const make = fs.mkdtempSync;

fs.mkdtempSync = (prefix, ...rest) => {
  const dir = make(prefix, ...rest);
  if (path.dirname(path.resolve(String(dir))) === path.resolve(os.tmpdir())) made.add(path.resolve(String(dir)));
  return dir;
};

process.on('exit', () => {
  for (const dir of made) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 2 });
    } catch {
      // A program that a test started may still write there. That says nothing about the test.
    }
  }
});
