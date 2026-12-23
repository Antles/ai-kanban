#!/usr/bin/env node
// What the board's operator does from the server's shell. It works on the database directly, so it needs no
// key, and it works whether the board is running or not.
//
//   npm run admin -- backup
//   docker compose exec kanban node src/admin.js backup
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { readConfig } from './config.js';
import { listBackups, restoreBackup, writeBackup } from './backups.js';

const USAGE = `AI Kanban operator commands

  backup              Back the board up now. Ones made this way are never removed.
  backups             List the backups
  restore <which>     Put a backup back. The current board is backed up first.
                      <which> is "latest", a name from the list, a file, or - to read the file from stdin

With npm:     npm run admin -- <command>
With Docker:  docker compose exec kanban node src/admin.js <command>

It uses the board's own settings: DB_PATH, BACKUP_DIR and BACKUP_KEEP.`;

const megabytes = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
const contents = (b) => `${b.projects} projects, ${b.tasks} tasks, ${b.attachments} attachments`;

async function restore(which, { dbPath, backups }) {
  if (!which) throw new Error('Say which backup to restore: "latest", or a name from: backups');
  let incoming = null;
  try {
    if (which === '-') {
      fs.mkdirSync(backups.dir, { recursive: true, mode: 0o700 });
      incoming = path.join(backups.dir, `incoming-${process.pid}.partial`);
      await pipeline(process.stdin, fs.createWriteStream(incoming, { mode: 0o600 }));
    }
    const out = restoreBackup({ dbPath, dir: backups.dir, keep: backups.keep, which: incoming ?? which });
    console.log(`Restored ${incoming ? 'the file you sent' : out.from}: ${contents(out)}.`);
    if (out.saved) console.log(`The board as it was is in ${out.saved}\nTo go back to it${out.newer ? ', run the newer version of AI Kanban, then' : ''}: restore ${path.basename(out.saved)}`);
    if (out.moved) console.log(`The database that was there${out.damaged ? ' is damaged, so it' : ''} was moved to ${out.moved}`);
    if (out.restart) console.log('If the board is running, restart it now: it still has the old file open.');
  } finally {
    if (incoming) fs.rmSync(incoming, { force: true });
  }
}

const COMMANDS = {
  backup(_, { dbPath, backups }) {
    const made = writeBackup({ dbPath, dir: backups.dir, reason: 'manual' });
    console.log(`${made.file}\n${megabytes(made.bytes)}, checked: ${contents(made)}.`);
  },
  backups(_, { backups }) {
    const all = listBackups(backups.dir);
    if (!all.length) return console.log(`No backups in ${backups.dir} yet.`);
    for (const b of all) console.log(`${b.name}  ${megabytes(b.bytes).padStart(10)}`);
    console.log(`\n${all.length} in ${backups.dir}`);
  },
  restore: ([which], config) => restore(which, config),
};

const [command, ...args] = process.argv.slice(2);
const run = Object.hasOwn(COMMANDS, command ?? '') ? COMMANDS[command] : null;
if (!run) {
  console.log(USAGE);
  process.exit(!command || ['help', '-h', '--help'].includes(command) ? 0 : 1);
}
try {
  await run(args, readConfig());
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
