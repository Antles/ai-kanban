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

export function text(value, field, { max = 10000, required = false } = {}) {
  if (value === undefined || value === null) {
    if (required) throw new ApiError(400, `${field} is required`);
    return value;
  }
  if (typeof value !== 'string') throw new ApiError(400, `${field} must be a string`);
  const v = value.trim();
  if (required && !v) throw new ApiError(400, `${field} is required`);
  if (v.length > max) throw new ApiError(400, `${field} must be at most ${max} characters`);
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

export const same = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
