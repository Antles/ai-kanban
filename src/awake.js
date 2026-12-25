// How long this machine has been awake (KB-112). The lead runs on somebody's laptop. When that sleeps, everything on it stands still, and
// afterwards every agent looks as if nothing had been heard from it for hours. So whatever runs out because somebody went quiet counts
// only the time in which they could have been heard: not the machine's sleep, and not the time in which the board wasn't running.

const TICK_MS = 10_000;
// Nothing keeps a board from its timer for this long, except that the machine stood still.
const NAP_MS = 60_000;
const MAX_NAPS = 1000;

export class Awake {
  // from: when the board was last known to be running, before this time. naps: those that it knew of then. onNap({from, to}) is told of each sleep.
  constructor({ from = null, naps = [], onNap = () => {}, clock = Date.now } = {}) {
    this.clock = clock;
    this.onNap = onNap;
    this.last = clock();
    // The time in which the board was off, if that was long enough to count.
    this.off = from && this.last - from >= NAP_MS ? { from, to: this.last } : null;
    this.naps = [...naps, this.off].filter(Boolean);
    this.timer = setInterval(() => this.look(), TICK_MS);
    this.timer.unref?.();
  }

  // Notices that the machine slept. Also called before anything is counted, so it makes no difference who wakes first. Returns the time.
  look() {
    const at = this.clock();
    const nap = at - this.last >= NAP_MS ? { from: this.last, to: at } : null;
    this.last = at;
    if (nap) {
      this.naps = [...this.naps, nap].slice(-MAX_NAPS);
      this.onNap(nap);
    }
    return at;
  }

  // Milliseconds awake since a time (ISO text or ms). NaN when it isn't one.
  since(time) {
    const from = typeof time === 'number' ? time : Date.parse(time);
    const at = this.look();
    return this.naps.reduce((ms, nap) => ms - Math.max(0, nap.to - Math.max(nap.from, from)), at - from);
  }

  // Milliseconds awake from one time to another, both in ms.
  between(from, to) {
    this.look();
    return this.naps.reduce((ms, nap) => ms - Math.max(0, Math.min(nap.to, to) - Math.max(nap.from, from)), to - from);
  }

  // The time, in ms, from which the machine was awake for `ms` up to `to`.
  before(ms, to) {
    this.look();
    let from = to - ms;
    for (const nap of [...this.naps].sort((a, b) => b.to - a.to)) {
      const asleep = Math.min(nap.to, to) - nap.from;
      if (asleep > 0 && nap.to > from) from -= asleep;
    }
    return from;
  }

  stop() {
    clearInterval(this.timer);
  }
}

// When the agent on each task was last heard, for one that works for a long time without writing anything on the board. Like a Map of task id
// to milliseconds, but it outlives the board: after a restart an agent has as long as before. A DB trigger clears a task's row whenever its
// assignee, review_assignee or status changes, so a hold never carries over to the next claim.
export class Heard {
  constructor(kanban) {
    this.q = (sql) => kanban.q(sql);
  }
  get(taskId) {
    return this.q('SELECT at FROM heard WHERE task_id = ?').get(taskId)?.at;
  }
  hold(taskId) {
    return this.q('SELECT at, hold_ms FROM heard WHERE task_id = ?').get(taskId) ?? null;
  }
  set(taskId, at, holdMs = null) {
    this.q(
      'INSERT INTO heard (task_id, at, hold_ms) VALUES (?, ?, ?) ON CONFLICT (task_id) DO UPDATE SET at = excluded.at, hold_ms = excluded.hold_ms',
    ).run(taskId, at, holdMs);
  }
  delete(taskId) {
    this.q('DELETE FROM heard WHERE task_id = ?').run(taskId);
  }
  clear() {
    this.q('DELETE FROM heard').run();
  }
}

export const savedNaps = (q) => q('SELECT began_at, ended_at FROM naps ORDER BY id DESC LIMIT ?').all(MAX_NAPS).reverse().map((n) => ({ from: n.began_at, to: n.ended_at }));
export function saveNap(q, { from, to }) {
  q('INSERT INTO naps (began_at, ended_at) VALUES (?, ?)').run(from, to);
  q('DELETE FROM naps WHERE id <= (SELECT MAX(id) FROM naps) - ?').run(MAX_NAPS);
}
