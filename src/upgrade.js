// Opens the board when the server starts, whatever version last used it. One from an older version is backed up,
// then upgraded. One from a newer version is refused, untouched: this version can't know what changed in it.
import fs from 'node:fs';
import path from 'node:path';
import { copyClosed, listBackups, writeBackup } from './backups.js';
import { MIGRATIONS, NewerDatabaseError, openDb, versionOf } from './db.js';
import { VERSION } from './version.js';

// The board can't be opened, and the message tells the operator what to do. No stack trace needed.
export class BoardError extends Error {}

const RESTORE = (name) => `  npm run admin -- restore ${name}\n  or with Docker: docker compose run --rm kanban node src/admin.js restore ${name}`;
// What the last failed upgrade left, so a server that keeps restarting doesn't fill the disk with equal backups.
const noteFile = (dir) => path.join(dir, 'failed-upgrade.json');

function fingerprint(dbPath) {
  const { size, mtimeMs } = fs.statSync(dbPath);
  const wal = fs.statSync(`${dbPath}-wal`, { throwIfNoEntry: false })?.size ?? 0;
  return `${size} ${mtimeMs} ${wal}`;
}

// Copies a board that isn't running, byte for byte, before another version opens it for the first time (scripts/update-board.js), and returns the
// copy's file. If that version upgrades the board, it takes this copy for its own and makes no second one, so the board is away for less long.
export function copyBeforeUpdate(dbPath, { dir, keep = null }) {
  const version = versionOf(dbPath);
  const { file } = copyClosed({ dbPath, dir, reason: 'before-upgrade', keep });
  fs.writeFileSync(noteFile(dir), JSON.stringify({ version, backup: path.basename(file), board: fingerprint(dbPath) }), { mode: 0o600 });
  return file;
}

// The backup a failed upgrade made, or whoever got the board ready for this one, if the board hasn't changed since.
function earlierCopy(board, dir, version) {
  try {
    const note = JSON.parse(fs.readFileSync(noteFile(dir), 'utf8'));
    const file = path.join(dir, path.basename(note.backup));
    return note.version === version && note.board === board && fs.existsSync(file) ? file : null;
  } catch {
    return null;
  }
}

export function openBoard(dbPath, { dir = path.join(path.dirname(dbPath), 'backups'), keep = 7, log = () => {}, migrations = MIGRATIONS } = {}) {
  if (dbPath === ':memory:' || !fs.existsSync(dbPath) || fs.statSync(dbPath).size === 0) return openDb(dbPath, { migrations });
  // Before anything opens the file for writing, which could change it.
  const board = fingerprint(dbPath);
  let version;
  try {
    version = versionOf(dbPath);
  } catch (err) {
    throw new BoardError(`The board's database, ${dbPath}, can't be read: ${err.message}. Nothing was changed.\nTo put the last backup back:\n${RESTORE('latest')}`);
  }
  if (version > migrations.length) {
    const copy = listBackups(dir).find((b) => b.reason === 'before-upgrade');
    throw new BoardError(
      `${new NewerDatabaseError(dbPath, version).message} This is AI Kanban ${VERSION}. Nothing was changed.\nRun the newer version again.` +
        (copy ? ` Or, to go back to this one, restore the copy from before the upgrade, which loses what was done since:\n${RESTORE(copy.name)}` : ''),
    );
  }
  if (version === migrations.length || version === 0) return openDb(dbPath, { migrations });

  let copy = earlierCopy(board, dir, version);
  if (!copy) {
    try {
      copy = writeBackup({ dbPath, dir, reason: 'before-upgrade', keep }).file;
    } catch (err) {
      throw new BoardError(
        `The board needs an upgrade, and it couldn't be backed up first: ${err.message}\nNothing was changed. Fix that, or set BACKUP_DIR (KANBAN_BACKUPS with Docker) to a folder with room, and start it again.`,
      );
    }
  }
  log(`Upgrading the board from database version ${version} to ${migrations.length}. A copy from before is in ${copy}`);
  try {
    const db = openDb(dbPath, { migrations });
    fs.rmSync(noteFile(dir), { force: true });
    return db;
  } catch (err) {
    try {
      fs.writeFileSync(noteFile(dir), JSON.stringify({ version, backup: path.basename(copy), board: fingerprint(dbPath) }), { mode: 0o600 });
    } catch {
      // Only costs another copy next time.
    }
    throw new BoardError(
      `Upgrading the board from database version ${version} to ${migrations.length} failed: ${err.message}\nNothing was changed. To go on working, start the version of AI Kanban you had before: it can use the board as it is.\nA copy from before the upgrade is also in ${copy}`,
    );
  }
}
