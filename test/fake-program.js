// Puts pretend programs in a folder, to be found there on the PATH. Each runs `main`, a script of ours, with its own name as the first
// argument and the folder in FAKE_PROGRAM_DIR.
import fs from 'node:fs';
import path from 'node:path';

export function installPrograms(dir, names, main) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.program'), `${process.execPath}\n${main}\n`);
  for (const name of names) fs.symlinkSync(path.join(import.meta.dirname, 'fake-program.sh'), path.join(dir, name));
}
