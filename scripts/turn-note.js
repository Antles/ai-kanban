// What an agent of the lead is working on, written down on this machine (KB-112). When the machine is restarted or the lead is killed, nobody
// gives that work back, and the agent's CLI goes on by itself, with nobody who reads its answer. The agent's next worker finds the note,
// ends that CLI, and gives the turn back, so that nothing waits for a claim to run out and nothing is done twice.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readJson, writeJson } from './files.js';
import { endGroup, isStill, newProcess, thisProcess } from './processes.js';

export class TurnNote {
  constructor({ url, project, agent, dir = path.join(os.homedir(), '.cache', 'ai-kanban', 'turns') }) {
    this.file = path.join(dir, `${createHash('sha256').update([url, project, agent.toLowerCase()].join('\n')).digest('hex').slice(0, 20)}.json`);
    this.note = null;
  }

  write(more) {
    this.note = { ...this.note, ...more };
    writeJson(this.file, this.note, { mode: 0o600 });
  }

  // A turn begins.
  begin({ action, task, lead_turn: lead }) {
    this.note = null;
    this.write({
      worker: thisProcess(),
      action,
      ...(task && { task: { key: task.key, ...(task.workspace && { workspace: { branch: task.workspace.branch } }) } }),
      ...(lead && { lead_turn: { id: lead.id } }),
    });
  }

  // Where it works.
  add(more) {
    if (this.note) this.write(more);
  }

  // Which process does it.
  runs(pid) {
    this.add({ cli: newProcess(pid) });
  }

  end() {
    if (this.note) fs.rmSync(this.file, { force: true });
    this.note = null;
  }

  // The turn that a worker before this one left, or null.
  async left() {
    const note = readJson(this.file);
    if (!note) return null;
    if (note.worker?.pid !== process.pid && (await isStill(note.worker))) return null; // Another terminal's.
    const left = note.cli?.started && (await isStill(note.cli)) ? await endGroup(note.cli.pid) : null;
    if (left) console.error(left);
    this.note = note;
    return note;
  }
}
