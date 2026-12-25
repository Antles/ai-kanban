// Days and weeks as a person has them: a board in Docker runs in UTC, and its Director mostly doesn't. zone: a name like Europe/Berlin, or ''
// for the one that the board runs in.
const formats = new Map();
const formatOf = (zone) => {
  if (!formats.has(zone)) {
    formats.set(zone, new Intl.DateTimeFormat('en-US', { timeZone: zone || undefined, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }));
  }
  return formats.get(zone);
};
export function isZone(zone) {
  try {
    return Boolean(new Intl.DateTimeFormat('en-US', { timeZone: zone }));
  } catch {
    return false;
  }
}

const partsOf = (ms, zone) => Object.fromEntries(formatOf(zone).formatToParts(ms).map((p) => [p.type, p.value]));
// How far the clocks there are ahead of UTC at this moment.
const ahead = (ms, zone) => {
  const p = partsOf(ms, zone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
};

// The day that a time is in, like 2026-12-24.
export const dayOf = (at, zone = '') => {
  const p = partsOf(new Date(at).getTime(), zone);
  return `${p.year}-${p.month}-${p.day}`;
};
// A time in words that others put into theirs, like 2026-12-24 06:41 UTC, as the clocks there show it: 2026-12-23 22:41 PST.
export const inZone = (words, zone = '') =>
  !zone ? words : words.replace(/(\d{4}-\d\d-\d\d) (\d\d:\d\d) UTC\b/g, (all, day, time) => {
    const at = Date.parse(`${day}T${time}:00Z`);
    if (Number.isNaN(at)) return all;
    const p = partsOf(at, zone);
    const name = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'short' }).formatToParts(at).find((x) => x.type === 'timeZoneName').value;
    return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute} ${name}`;
  });
// The first moment of a day, or of one that is `plus` days later.
export function startOf(day, plus = 0, zone = '') {
  const [y, m, d] = day.split('-').map(Number);
  const midnight = Date.UTC(y, m - 1, d + plus);
  const wanted = new Date(midnight).toISOString().slice(0, 10);
  // Two tries, since the clocks may change in between. Where they skip midnight itself, this is the moment they skip to.
  const tries = [midnight - ahead(midnight - ahead(midnight, zone), zone), midnight - ahead(midnight, zone)].sort((a, b) => a - b);
  return new Date(tries.find((t) => dayOf(t, zone) === wanted) ?? tries[1]).toISOString();
}

// The day, or the week from Monday, that `at` is in: {from, until}.
export function periodOf(period, at = new Date(), zone = '') {
  const day = dayOf(at, zone);
  const back = period === 'week' ? (new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7 : 0;
  return { from: startOf(day, -back, zone), until: startOf(day, period === 'week' ? 7 - back : 1, zone) };
}
