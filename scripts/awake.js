// Time limits for programs on a laptop. While it sleeps, everything stands still, but the clock goes on. So a turn or a check that the
// machine slept through is not over its limit: only the time awake counts.
const LOOK_MS = 5000;
// A timer that comes this much too late was held up by sleep, and not by a busy machine.
const LATE_MS = 30_000;

// Calls fn after ms of being awake. Returns {clear(), slept()}: slept is how long the machine slept meanwhile, in ms.
export function afterAwake(ms, fn, { clock = Date.now } = {}) {
  let left = ms;
  let slept = 0;
  let from = clock();
  let timer = null;
  const wait = () => {
    const step = Math.min(left, LOOK_MS);
    timer = setTimeout(() => {
      count(step);
      if (left > 0) return wait();
      timer = null;
      fn();
    }, step);
  };
  const count = (step) => {
    const passed = clock() - from;
    from += passed;
    const late = passed - step;
    if (late > LATE_MS) slept += late;
    left -= late > LATE_MS ? step : Math.max(passed, step);
  };
  wait();
  return {
    clear: () => clearTimeout(timer),
    // Also right after waking, before the timer had its turn.
    slept: () => slept + (clock() - from > LATE_MS + LOOK_MS ? clock() - from : 0),
  };
}
