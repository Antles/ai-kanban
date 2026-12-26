// Small files that several programs on this machine read and write.
import fs from 'node:fs';
import path from 'node:path';

// "" when there is none.
export const readText = (file) => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
};

// null when there is none, or none that can be read.
export const readJson = (file) => {
  try {
    return JSON.parse(readText(file)) ?? null;
  } catch {
    return null;
  }
};

// All of it or nothing, also when the machine goes off meanwhile: half a file would look like none.
// flush: it is on the disk before this returns, for what has to be known after a power cut.
export function writeWhole(file, text, { mode, flush = false } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fresh = `${file}.${process.pid}`;
  try {
    fs.writeFileSync(fresh, text, { mode, flush });
    fs.renameSync(fresh, file);
  } catch (err) {
    fs.rmSync(fresh, { force: true }); // On a full disk a part of it is there.
    throw err;
  }
}
export const writeJson = (file, value, options) => writeWhole(file, `${JSON.stringify(value, null, 2)}\n`, options);
