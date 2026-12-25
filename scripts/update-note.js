// What the program that updates the board (update-board.js) writes down while it is at it: data/update.json. The lead reads it, since it has to
// be out of the way meanwhile, and the next update does, in case this one was killed in the middle.
//
// {pid, started, phase, asked: [pids of leads], from, to, old_image, image, backup, since, lost, ...}. phase:
//   "trying"    the board is as it was
//   "leads"     the same, and the leads finish their turns
//   "exchange"  the board is stopped. Its data, its folder and the name that Docker Compose starts it by are as they were
//   "open"      those three change now, and people and agents get to the new version, which is still being watched
//   "restored"  it is on its way back, and its data is the one from before again
// since: the last thing in the board's record when it was stopped. What comes after that is somebody's work. lost: what was set aside on the way back.
import fs from 'node:fs';
import path from 'node:path';
import { readJson, writeJson } from './files.js';
import { isStill } from './processes.js';

const fileIn = (files) => path.join(files.data, 'update.json');
const pause = (ms, signal) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true });
  });

export const readNote = (files) => readJson(fileIn(files));
export const writeNote = (files, note) => writeJson(fileIn(files), note, { mode: 0o600, flush: true });
export const endNote = (files) => fs.rmSync(fileIn(files), { force: true });

// Whether the board isn't as it was, so that this has to be brought to an end, one way or the other.
export const inExchange = (note) => ['exchange', 'open', 'restored'].includes(note?.phase);

// The update that is under way, or null.
export async function underWay(files) {
  const note = readNote(files);
  return note && (await isStill(note)) ? note : null;
}

// Whether a lead has to stay away now. Tests and tries take a while, and it can work meanwhile.
export const wantsLeadsAway = async (files) => Boolean(((await underWay(files))?.phase ?? 'trying') !== 'trying');
// Whether the one that is under way asked this process to finish.
export const askedToFinish = async (files, pid = process.pid) => Boolean((await underWay(files))?.asked?.includes(pid));

// Waits for the end of the update if there is one. said: called once in that case. Returns whether there was one.
export async function afterUpdate(files, { said = () => {}, signal, every = 1000 } = {}) {
  let was = false;
  while (!signal?.aborted && (await wantsLeadsAway(files))) {
    if (!was) said();
    was = true;
    await pause(every, signal);
  }
  return was;
}
