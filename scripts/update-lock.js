// One update of the board at a time (update-board.js). The lock is the operating system's, on data/update.lock, and it ends with the process that
// has it, however that ends. So a killed update leaves none behind, and nobody has to guess whether one that is there still counts.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// A function that gives it back, or null when another process has it.
export function takeLock(files) {
  fs.mkdirSync(files.data, { recursive: true });
  const db = new DatabaseSync(path.join(files.data, 'update.lock'));
  try {
    db.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE');
  } catch (err) {
    db.close();
    if (/locked|busy/i.test(err.message)) return null;
    throw err;
  }
  return () => db.close();
}
