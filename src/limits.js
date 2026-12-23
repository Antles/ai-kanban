// Keeps one caller from taking the board down for everyone (docs/design/teams.md, sections 4 and 5): wrong passwords and keys slow down
// and then pause, and each token has a number of requests a minute. All of it is in memory: a restart forgets it.
import crypto from 'node:crypto';
import net from 'node:net';
import { ApiError } from './validate.js';

const MINUTE = 60_000;
export const PAUSE_MS = 15 * MINUTE;
const FORGET_MS = 60 * MINUTE;
// Enough that filling it takes hundreds of addresses, each of which is paused long before.
const MAX_REMEMBERED = 20_000;

// How many wrong ones are free, how many then double the wait (2 s after the last free one, then 4 s, ...), and the longest wait, which all
// after that get.
export const RULES = {
  // Someone at one address, or in one browser that has signed in before, for one username.
  person: { free: 5, slow: 5, longest: PAUSE_MS },
  // One address, for any number of usernames. An office can share one.
  address: { free: 30, slow: 5, longest: PAUSE_MS },
  // One username, from anywhere. Never more than a slowdown: this one is in a stranger's hands.
  username: { free: 50, slow: 4, longest: 30_000 },
  // One address, different API or Director keys.
  key: { free: 20, slow: 5, longest: PAUSE_MS },
};

export const waitAfter = ({ free, slow, longest }, wrong) => {
  if (wrong < free) return 0;
  return wrong >= free + slow ? longest : Math.min(longest, 2000 * 2 ** (wrong - free));
};

export function inWords(ms) {
  const seconds = Math.max(1, Math.ceil(ms / 1000));
  const [n, unit] = seconds < 90 ? [seconds, 'second'] : [Math.ceil(seconds / 60), 'minute'];
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
}
const tooMany = (message, ms) => new ApiError(429, message, { retry_after_seconds: Math.max(1, Math.ceil(ms / 1000)) });

// ------------------------------------------------------------------ wrong ones

// Wrong tries by who or what they are counted for: [[id, rule], ...].
export class WrongTries {
  #seen = new Map(); // id → {wrong, last, until}, the one that changed last at the end

  constructor({ now = Date.now } = {}) {
    this.now = now;
  }

  get size() {
    return this.#seen.size;
  }

  // How long until the next try, in ms.
  wait(counted) {
    return Math.max(0, ...counted.map(([id]) => (this.#seen.get(id)?.until ?? 0) - this.now()));
  }

  // Counts a try as wrong before it is known, so that many at once don't all get in while the first is being checked. Returns
  // what to do when it was right. A try that has to wait isn't one: call wait() first.
  begin(counted) {
    const ids = [...new Map(counted)];
    for (const [id, rule] of ids) this.#set(id, this.#wrong(id) + 1, rule);
    return {
      // forget: the ids that start again from nothing. The others only lose this try: whoever has an account of their own could
      // otherwise wipe out what their address did wrong.
      right: (forget = []) => {
        for (const [id] of ids) this.#set(id, forget.includes(id) ? 0 : this.#wrong(id) - 1);
      },
    };
  }

  #wrong(id) {
    const known = this.#seen.get(id);
    return known && this.now() - known.last < FORGET_MS ? known.wrong : 0;
  }

  // rule: for one more. Without it, one less: what there was to wait is over.
  #set(id, wrong, rule = null) {
    this.#seen.delete(id);
    if (wrong > 0) this.#seen.set(id, { wrong, last: this.now(), until: rule ? this.now() + waitAfter(rule, wrong) : 0 });
    if (this.#seen.size <= MAX_REMEMBERED) return;
    for (const [old, { last }] of this.#seen) {
      if (this.#seen.size <= MAX_REMEMBERED && this.now() - last < FORGET_MS) break;
      this.#seen.delete(old);
    }
  }
}

// ------------------------------------------------------------------ passwords

const nameOf = (username) => String(username ?? '').trim().toLowerCase().slice(0, 100);

export class SignInLimit {
  constructor({ now, log = () => {} } = {}) {
    this.tries = new WrongTries({ now });
    this.log = log;
  }

  // browser: the id of one in which this person signed in before. Its tries are its own, so nothing a stranger does can keep that
  // person out. Throws 429 when it has to wait. Returns what to call when the password was right.
  begin({ username, address, browser = null }) {
    const name = nameOf(username);
    const own = browser ? `browser ${browser}` : `name ${name} at ${address}`;
    const counted = browser ? [[own, RULES.person]] : [[own, RULES.person], [`address ${address}`, RULES.address], [`name ${name}`, RULES.username]];
    this.#check(counted, 'Too many wrong passwords', "ask your team's admin for a link that sets a new password");
    const { right } = this.tries.begin(counted);
    const wait = this.tries.wait(counted);
    // Not the name: people type their password there by mistake.
    if (wait >= PAUSE_MS) this.log(`Sign-in paused for ${inWords(wait)} for ${browser ? 'one browser' : address}, after too many wrong passwords`);
    return { right: () => right([own]) };
  }

  // Changing your password asks for the current one. For whoever finds a browser signed in.
  beginOwn(session) {
    const counted = [[`session ${session}`, RULES.person]];
    this.#check(counted, 'Too many wrong passwords');
    const { right } = this.tries.begin(counted);
    return { right: () => right([counted[0][0]]) };
  }

  #check(counted, why, otherwise = null) {
    const wait = this.tries.wait(counted);
    if (wait > 0) throw tooMany(`${why}. Try again in ${inWords(wait)}${otherwise && wait > 10_000 ? `, or ${otherwise}` : ''}`, wait);
  }
}

// Checking a password takes a tenth of a second and 32 MB on purpose. Two at a time leaves the rest of the machine to the board.
const AT_ONCE = 2;
const MAX_IN_LINE = 50;
let busy = 0;
const line = [];
export async function inTurn(work) {
  if (busy < AT_ONCE) busy += 1;
  else if (line.length >= MAX_IN_LINE) throw tooMany('Too many people are signing in right now. Try again in 5 seconds', 5000);
  else await new Promise((resolve) => line.push(resolve));
  try {
    return await work();
  } finally {
    const next = line.shift();
    if (next) next();
    else busy -= 1;
  }
}

// ----------------------------------------------------- a personal board's keys

// Nobody guesses a key of this length, at any speed.
export const LONG_KEY = 20;

// Different wrong keys from one address. The same one again is a client with an old key, not someone guessing. With a long key it
// does nothing: there, a pause would only keep out agents with the right key that share the address.
export class KeyLimit {
  #tried = new Map(); // `kind address` → hashes

  constructor({ now, log = () => {} } = {}) {
    this.tries = new WrongTries({ now });
    this.log = log;
  }

  // Whether `sent` is the key, by matches(). Throws 429 while this address has to wait.
  check(kind, key, sent, address, matches) {
    if (key.length >= LONG_KEY) return matches();
    const id = `${kind} ${address}`;
    const counted = [[id, RULES.key]];
    const wait = this.tries.wait(counted);
    if (wait > 0) throw tooMany(`Too many wrong ${kind}s from your address. Try again in ${inWords(wait)}`, wait);
    if (matches()) return true;
    const hash = crypto.createHash('sha256').update(String(sent)).digest('base64url').slice(0, 16);
    const before = this.#tried.get(id) ?? [];
    if (before.includes(hash)) return false;
    this.#tried.delete(id);
    this.#tried.set(id, [...before, hash].slice(-RULES.key.free));
    if (this.#tried.size > 1000) this.#tried.delete(this.#tried.keys().next().value);
    this.tries.begin(counted);
    const next = this.tries.wait(counted);
    if (next >= PAUSE_MS) this.log(`${address} is paused for ${inWords(next)}, after too many different wrong ${kind}s`);
    return false;
  }
}

// ----------------------------------------------------------- requests of a token

// Requests a minute. An agent in a loop makes a few dozen. A machine answers whatever the board asks it about the code: about 4,000 in the
// busiest minute of a project with 400 tasks.
export const DEFAULT_REQUESTS = { agent: 600, runner: 6000 };
export const REQUESTS_RANGE = { min: 10, max: 100_000 };

export class RequestLimit {
  #used = new Map(); // id → {left, at, over_at, said}

  constructor({ now = Date.now, log = () => {} } = {}) {
    this.now = now;
    this.log = log;
  }

  // Counts `calls` for a token that may make `limit` a minute: all of them at once, or spread out. Over it, throws 429.
  count({ id, name }, limit, calls = 1) {
    if (calls > limit) throw new ApiError(400, `That is ${calls} calls in one request, and "${name}" may make ${limit} a minute. Send fewer at a time`);
    const t = this.now();
    const perMs = limit / MINUTE;
    const known = this.#used.get(id) ?? { left: limit, at: t, over_at: null, said: 0 };
    known.left = Math.min(limit, known.left + Math.max(0, t - known.at) * perMs);
    known.at = t;
    this.#used.set(id, known);
    if (known.left >= calls) return void (known.left -= calls);
    // A tenth of the limit is a pause worth taking. One request at a time would only come back at once.
    const wait = (Math.max(calls, limit / 10) - known.left) / perMs;
    known.over_at = t;
    if (t - known.said > FORGET_MS) this.log(`"${name}" made more than ${limit} requests in a minute, and gets 429 until it slows down`);
    if (t - known.said > FORGET_MS) known.said = t;
    throw tooMany(`"${name}" made more than ${limit} requests in a minute. Wait ${inWords(wait)}, then go on. If it needs that many, an admin can raise its limit in Team settings`, wait);
  }

  // When it was last over its limit, or null.
  overAt(id) {
    const at = this.#used.get(id)?.over_at;
    return at ? new Date(at).toISOString() : null;
  }

  // Starts again from nothing, for a limit that changed.
  forget(id) {
    this.#used.delete(id);
  }
}

// ------------------------------------------------------------------- addresses

const bare = (value) => {
  let ip = String(value ?? '').trim();
  ip = /^\[([^\]]+)\](?::\d+)?$/.exec(ip)?.[1] ?? /^(\d+\.\d+\.\d+\.\d+):\d+$/.exec(ip)?.[1] ?? ip;
  ip = ip.replace(/%.*$/, '');
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1];
  return net.isIP(v4 ?? ip) ? (v4 ?? ip) : null;
};
const kindOf = (ip) => (net.isIPv6(ip) ? 'ipv6' : 'ipv4');

// "10.0.0.5, 172.20.0.0/16, ::1" → whether an address is one of them. Throws on anything else: a proxy that is misspelled here would
// go unnoticed until everyone behind it is paused.
export function parseProxies(value) {
  const list = new net.BlockList();
  const entries = String(value ?? '').split(/[\s,]+/).filter(Boolean);
  for (const entry of entries) {
    const [address, bits, more] = entry.split('/');
    const ip = net.isIP(address) ? address : null;
    const most = ip && net.isIPv6(ip) ? 128 : 32;
    if (!ip || more !== undefined || (bits !== undefined && !(/^\d{1,3}$/.test(bits) && Number(bits) <= most))) {
      throw new Error(`"${entry}" isn't an address like 10.0.0.5 or a range like 10.0.0.0/24`);
    }
    if (Number(bits) === 0) throw new Error(`"${entry}" is every address there is, so anyone could make up theirs. Name your proxy`);
    list.addSubnet(ip, bits === undefined ? most : Number(bits), kindOf(ip));
  }
  return { any: entries.length > 0, has: (ip) => list.check(ip, kindOf(ip)) };
}

// Who is at the other end of the connection: a proxy, if there is one.
export const callerAddress = (req) => bare(req.socket.remoteAddress) ?? 'unknown';

// Where a request comes from. A proxy adds the address it was called from at the end of X-Forwarded-For; everything before that is
// what the caller sent, and can be made up. So this reads from the end, only as long as the last one is a proxy we were told of.
export function clientAddress(req, proxies) {
  let ip = callerAddress(req);
  const hops = String(req.headers['x-forwarded-for'] ?? '').split(',');
  while (ip !== 'unknown' && hops.length && proxies.has(ip)) {
    const before = bare(hops.pop());
    if (!before) break;
    ip = before;
  }
  return ip;
}

// What to count an address as. Whoever has an IPv6 address has billions of them, all with the same first half.
export function addressGroup(ip) {
  if (!net.isIPv6(ip)) return ip;
  const [head, tail] = ip.toLowerCase().split('::');
  const left = head.split(':').filter(Boolean);
  const right = tail === undefined ? [] : tail.split(':').filter(Boolean);
  const all = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return `${all.slice(0, 4).map((part) => parseInt(part, 16).toString(16)).join(':')}::/64`;
}
