// What an agent of the lead is working on, written down on this machine (KB-112). When the machine is restarted or the lead is killed, nobody
// gives that work back. The agent's next worker finds the note, and does it, so that nothing waits for a claim to run out.
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const startedUp = () => Date.now() - os.uptime() * 1000;
const commandOf = (pid) => new Promise((resolve) => execFile('ps', ['-o', 'command=', '-p', String(pid)], (err, stdout) => resolve(err ? '' : stdout.trim())));
const isThere = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
};

export class TurnNote {
  constructor({ url, project, agent, dir = path.join(os.homedir(), '.cache', 'ai-kanban', 'turns') }) {
    this.file = path.join(dir, `${createHash('sha256').update([url, project, agent.toLowerCase()].join('\n')).digest('hex').slice(0, 20)}.json`);
    this.note = null;
  }

  write(more) {
    this.note = { ...this.note, ...more };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.note), { mode: 0o600 });
  }

  // A turn begins. Only tasks: a turn of the lead's own is given to the agent again as soon as it asks.
  begin({ action, task }) {
    if (!task || !['implement', 'review'].includes(action)) return;
    this.note = null;
    this.write({ pid: process.pid, at: new Date().toISOString(), action, task: { key: task.key, ...(task.workspace && { workspace: { branch: task.workspace.branch } }) } });
  }

  // Where it works, or which process does.
  add(more) {
    if (this.note) this.write(more);
  }

  end() {
    if (this.note) fs.rmSync(this.file, { force: true });
    this.note = null;
  }

  // The turn that a worker before this one left, or null. Ends its CLI, which goes on by itself when only the worker was killed.
  async left(bin) {
    let note;
    try {
      note = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      return null;
    }
    const thisBoot = Date.parse(note.at) >= startedUp();
    if (thisBoot && note.pid !== process.pid && isThere(note.pid)) return null; // Another terminal's.
    if (thisBoot && note.cli && (await commandOf(note.cli)).includes(path.basename(bin))) {
      try {
        process.kill(-note.cli, 'SIGKILL');
      } catch {}
    }
    this.note = note;
    return note;
  }
}
