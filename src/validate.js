// Input validation shared by the board's modules. Every function either returns a clean value or
// throws an ApiError, which the REST and MCP layers turn into a readable message.

export class ApiError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export const now = () => new Date().toISOString();

// While an answer of a lead turn is read, its prose that is over a limit is cut at a word and not refused: the agent can't count
// characters, and the answer is worth more than the end of a long sentence. What has to be exact doesn't go through prose().
let cuts = null;

export function cutting(into, read) {
  cuts = into;
  try {
    return read();
  } finally {
    cuts = null;
  }
}

export function prose(value, field, max) {
  if (!cuts || typeof value !== 'string') return value;
  const words = value.trim();
  if (words.length <= max) return value;
  cuts.push({ field, max, was: words.length });
  let kept = words.slice(0, max - 1);
  // Back to the last whole word, unless that would give up much of the text.
  const space = /\s/.test(words[max - 1]) ? -1 : kept.search(/\s\S*$/);
  if (space > max * 0.8) kept = kept.slice(0, space);
  return `${kept.replace(/[\uD800-\uDBFF]$/, '').trimEnd()}…`;
}

// Says of which part of the answer the fields are that read() cuts. When read() throws, that part isn't saved, so nothing of it was cut.
export function cutIn(part, read) {
  const from = cuts?.length;
  try {
    const result = read();
    for (const c of cuts?.slice(from) ?? []) c.field = `${part}.${c.field}`;
    return result;
  } catch (err) {
    if (cuts) cuts.length = from;
    throw err;
  }
}

export function text(value, field, { max = 10000, required = false } = {}) {
  if (value === undefined || value === null) {
    if (required) throw new ApiError(400, `${field} is required`);
    return value;
  }
  if (typeof value !== 'string') throw new ApiError(400, `${field} must be a string`);
  const v = value.trim();
  if (required && !v) throw new ApiError(400, `${field} is required`);
  if (v.length > max) throw new ApiError(400, `${field} must be at most ${max} characters (it has ${v.length})`);
  return v;
}

export function oneOf(value, allowed, field) {
  const v = String(value).trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!allowed.includes(v)) {
    throw new ApiError(400, `Invalid ${field} "${value}". Expected one of: ${allowed.join(', ')}`);
  }
  return v;
}

// Why an agent stopped before its work was over, when that says nothing about the work: it goes back without counting as a failure.
// changed: somebody changed what the task asks for meanwhile, and the agent couldn't be told.
export const INTERRUPTED = ['usage', 'signed_out', 'offline', 'asleep', 'stopped', 'missing', 'uncapped', 'asking', 'broken', 'changed'];
// Why an agent can't work now, as the board shows it. refused: the program that runs the agents won't start it as it was asked to.
export const CANT_WORK = [...INTERRUPTED, 'refused'];
// out_of_usage: true is how the first agents said it.
export const interruption = (input) => (input?.interrupted ? oneOf(input.interrupted, INTERRUPTED, 'interrupted') : input?.out_of_usage === true ? 'usage' : null);

// Accepts an array or a comma-separated string.
export function csv(value) {
  if (value === undefined || value === null || value === '') return [];
  const list = Array.isArray(value) ? value : String(value).split(',');
  return list.map((v) => String(v).trim()).filter(Boolean);
}

export function agentName(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const v = String(value).trim();
  if (v.length > 64) throw new ApiError(400, 'agent/assignee names must be at most 64 characters');
  return v || null;
}

export function requireAgent(value) {
  const name = agentName(value);
  if (!name || name === 'anonymous') {
    throw new ApiError(400, 'Identify yourself: send an X-Agent header or pass "agent" in the request body');
  }
  return name;
}

export const obj = (value, field) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new ApiError(400, `${field} must be an object`);
  return value;
};

export const list = (value, field, max) => {
  if (value === null || value === undefined || value === '') return [];
  if (!Array.isArray(value)) throw new ApiError(400, `${field} must be an array`);
  if (value.length > max) throw new ApiError(400, `${field}: at most ${max} entries`);
  return value;
};

// A number within bounds. Missing or null gives `fallback`.
export function num(value, field, { min = 0, max = Number.MAX_SAFE_INTEGER, integer = false, fallback } = {}) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) {
    throw new ApiError(400, `${field} must be a ${integer ? 'whole ' : ''}number (${min}-${max === Number.MAX_SAFE_INTEGER ? '…' : max})`);
  }
  return n;
}

export function flag(value, field, fallback) {
  if (value === undefined || value === null) return fallback;
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  throw new ApiError(400, `${field} must be true or false`);
}

// What caused_by can say instead of a task. older: no finished task brought it in, as it was there before them or came from elsewhere.
const NO_CAUSE = ['older', 'unknown'];
export const noCause = (value) => NO_CAUSE.find((word) => word === String(value ?? '').trim().toLowerCase()) ?? null;

export const same = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
