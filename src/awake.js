// How long this machine has been awake (KB-112). The lead runs on somebody's laptop. When that sleeps, everything on it stands still, and
// afterwards every agent looks as if nothing had been heard from it for hours. So whatever runs out because somebody went quiet counts
// only the time in which they could have been heard: not the machine's sleep, and not the time in which the board wasn't running.

const TICK_MS = 10_000;
// Nothing keeps a board from its timer for this long, except that the machine stood still.
const NAP_MS = 60_000;
const MAX_NAPS = 1000;

export class Awake {
  // from: when the board was last known to be running, before this time. onNap({from, to}) is told of each sleep.
  constructor({ from = null, onNap = () => {}, clock = Date.now } = {}) {
    this.clock = clock;
    this.onNap = onNap;
    this.naps = [];
    this.last = clock();
    if (from && this.last - from >= NAP_MS) this.naps.push({ from, to: this.last });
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

  stop() {
    clearInterval(this.timer);
  }
}
