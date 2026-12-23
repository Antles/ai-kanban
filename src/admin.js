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
import { Accounts } from './accounts.js';
import { Kanban } from './service.js';
import { openBoard } from './upgrade.js';

const USAGE = `AI Kanban operator commands

  backup              Back the board up now. Ones made this way are never removed.
  backups             List the backups
  restore <which>     Put a backup back. The current board is backed up first.
                      <which> is "latest", a name from the list, a file, or - to read the file from stdin

  teams               List the teams and the people in them
  team-mode           Make a link that turns this into a team board and makes you its first admin
  add-team <name>     Add a team, and make a link for its first admin
  reset-link <user>   Make a link that sets a new password, for anyone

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
    if (out.saved) console.log(`The board as it was is in ${out.saved}\nTo go back to it${out.newer ? ', run the newer version of AI Kanban, then' : ''}:\n  npm run admin -- restore ${path.basename(out.saved)}\n  or with Docker: docker compose exec kanban node src/admin.js restore ${path.basename(out.saved)}`);
    if (out.moved) console.log(`The database that was there${out.damaged ? ' is damaged, so it' : ''} was moved to ${out.moved}`);
    if (out.returning.length) console.log(`Not on the board before this restore, and let in again by it: ${out.returning.map((r) => `${r.name} (${r.team})`).join(', ')}. Remove or revoke them if that's wrong`);
    if (out.restart) console.log('If the board is running, restart it now: it still has the old file open.');
  } finally {
    if (incoming) fs.rmSync(incoming, { force: true });
  }
}

// Opens the board the way the server does, runs fn on its accounts, and closes it.
function withAccounts({ dbPath, backups }, fn) {
  if (!fs.existsSync(dbPath)) throw new Error(`There is no board at ${dbPath}. Start it once first`);
  const db = openBoard(dbPath, { ...backups, log: console.log });
  try {
    return fn(new Accounts(new Kanban(db)));
  } finally {
    db.close();
  }
}

function showLink(what, { secret, expires_at: until }) {
  console.log(`${what} It works once, until ${new Date(until).toLocaleString()}.

  http://localhost:${process.env.PORT || 8080}/#/join/${secret}

If you open the board at another address, put that in place of http://localhost:${process.env.PORT || 8080}.`);
}

function needsTeamMode({ teams }) {
  if (teams.mode() !== 'team') throw new Error('This is a personal board. Turn on team mode first: team-mode');
}

const COMMANDS = {
  teams: (_, config) =>
    withAccounts(config, ({ teams }) => {
      console.log(teams.mode() === 'team' ? 'Team board' : 'Personal board');
      for (const team of teams.list()) {
        console.log(`\n${team.name}: ${team.project_count} projects`);
        for (const m of teams.members(team.id)) console.log(`  ${m.username}  ${m.role}`);
      }
    }),
  'team-mode': (_, config) =>
    withAccounts(config, (accounts) => showLink('Open this link to pick your username and password. That turns on team mode.', accounts.setupLink())),
  'add-team': (words, config) =>
    withAccounts(config, (accounts) => {
      needsTeamMode(accounts);
      const team = accounts.teams.create({ name: words.join(' ') });
      showLink(`Added "${team.name}". Send this link to its first admin.`, accounts.invite(team.id, { role: 'admin' }));
    }),
  'reset-link': ([username], config) =>
    withAccounts(config, (accounts) => {
      needsTeamMode(accounts);
      const user = accounts.teams.userByName(username ?? '');
      showLink(`Send this link to ${user.username} to set a new password.`, accounts.resetLink(null, user.id));
    }),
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
