// The tests start git tens of thousands of times, so what each start costs is most of what they take. This changes how git is found and
// what new repos begin with, never what git does. helpers.js loads it, and with it nearly every test file.
import fs from 'node:fs';
import path from 'node:path';

// On a Mac, /usr/bin/git isn't git: it looks up where Xcode has it and starts that, which takes longer than most of what we ask git for.
// This is the same git, found once. Someone who has another git before that one keeps it.
if (process.platform === 'darwin') {
  const dirs = process.env.PATH.split(':');
  const first = dirs.findIndex((dir) => fs.existsSync(path.join(dir, 'git')));
  const real = [process.env.DEVELOPER_DIR, '/var/db/xcode_select_link', '/Applications/Xcode.app/Contents/Developer', '/Library/Developer/CommandLineTools']
    .filter(Boolean)
    .map((dir) => path.join(dir, 'usr/libexec/git-core'))
    .find((dir) => fs.existsSync(path.join(dir, 'git')));
  if (dirs[first] === '/usr/bin' && real) process.env.PATH = dirs.toSpliced(first, 0, real).join(':');
}

// No sample hooks to copy, and no second process after each commit, merge and fetch that looks whether the repo needs tidying up.
process.env.GIT_TEMPLATE_DIR = path.join(import.meta.dirname, 'git-template');
