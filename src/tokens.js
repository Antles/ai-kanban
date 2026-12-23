// The tokens of agents and runners (docs/design/teams.md, sections 3 and 4). On a team board an agent is whoever its token says, so
// it can't review its own work under a second name.
import crypto from 'node:crypto';
import { hashSecret } from './accounts.js';
import { DEFAULT_REQUESTS, REQUESTS_RANGE, RequestLimit } from './limits.js';
import { ApiError, now, num, oneOf, text } from './validate.js';
import { RESERVED_NAMES } from './teams.js';

// Who made the model, for the rule that a reviewer comes from another vendor. A local model has a maker too, so 'local' is for
// when that doesn't matter.
export const VENDORS = ['anthropic', 'openai', 'google', 'alibaba', 'deepseek', 'mistral', 'local', 'other'];
const PREFIX = { agent: 'kba_', runner: 'kbr_' };
export const TOKEN_KINDS = Object.keys(PREFIX);
const MAX_NAME = 40;
const MAX_ACTOR = 64; // As agentName() in validate.js
// How stale "last used" may get, so that an agent's every request doesn't write to the board.
const USED_EVERY_MS = 5 * 60_000;

// A subagent is recorded as token/name. This is the token's part.
export const baseName = (name) => String(name ?? '').split('/')[0];

// The name a request with this token acts under, whatever "agent" it sent.
export function actingAs(tokenName, sent) {
  let sub = typeof sent === 'string' ? sent.trim() : '';
  const own = tokenName.toLowerCase();
  if (sub.toLowerCase() === own) return tokenName;
  // A subagent may send back the full name the board showed it.
  if (sub.toLowerCase().startsWith(`${own}/`)) sub = sub.slice(own.length + 1).trim();
  if (!sub) return tokenName;
  const name = `${tokenName}/${sub}`;
  if (name.length > MAX_ACTOR) throw new ApiError(400, `"${name}" is too long: a token's name and a subagent's can have ${MAX_ACTOR - 1} characters together`);
  return name;
}

export class Tokens {
  constructor(kanban) {
    this.kanban = kanban;
    this.teams = kanban.teams;
    this.onEnd = () => {}; // (key) => ends what a token still has open. The server sets it.
    this.requests = new RequestLimit(); // The server gives it its log.
  }

  q(sql) {
    return this.kanban.q(sql);
  }

  row(id) {
    const row = this.q(
      `SELECT t.*, u.username AS owner, u.disabled_at, m.role AS owner_role FROM tokens t LEFT JOIN users u ON u.id = t.owner_id
       LEFT JOIN memberships m ON m.team_id = t.team_id AND m.user_id = t.owner_id WHERE t.id = ?`,
    ).get(Number(id));
    if (!row) throw new ApiError(404, `Token not found: ${id}`);
    return row;
  }

  // Why a token that wasn't revoked doesn't work right now, or null.
  paused(row) {
    if (row.owner_role && row.owner_role !== 'viewer' && !row.disabled_at) return null;
    return row.owner_role === 'viewer' ? `its owner, ${row.owner}, is a viewer now` : 'its owner is no longer in the team';
  }

  // Never includes the secret or its hash.
  format(row) {
    return {
      id: row.id,
      kind: row.kind,
      name: row.name,
      vendor: row.vendor,
      owner: row.owner,
      hint: row.hint,
      created_at: row.created_at,
      last_used_at: row.last_used_at,
      revoked_at: row.revoked_at,
      paused: row.revoked_at ? null : this.paused(row),
      request_limit: row.request_limit, // null: the default
      requests_a_minute: row.request_limit ?? DEFAULT_REQUESTS[row.kind],
      over_limit_at: this.requests.overAt(`token:${row.id}`),
      ...(row.kind === 'runner' && !row.revoked_at && this.kanban.jobs.presence(row.id)),
    };
  }

  // Who a request with this token is: {kind: 'agent' or 'runner', key, name, vendor, token_id, team_id, requests: how many a minute, user: the owner}.
  callerFor(secret) {
    const found = this.q('SELECT id FROM tokens WHERE token_hash = ?').get(hashSecret(secret));
    if (!found) throw new ApiError(401, "This token isn't valid. Check that you have all of it, or ask its owner for a new one");
    const row = this.row(found.id);
    if (row.revoked_at) throw new ApiError(401, `The token "${row.name}" was revoked. Ask your team for a new one`);
    const paused = this.paused(row);
    if (paused) throw new ApiError(403, `The token "${row.name}" is paused: ${paused}`);
    if (!row.last_used_at || Date.now() - Date.parse(row.last_used_at) > USED_EVERY_MS) this.q('UPDATE tokens SET last_used_at = ? WHERE id = ?').run(now(), row.id);
    if (!row.last_used_at) this.teams.changed(row.team_id); // Whoever is setting it up sees that it works.
    return { kind: row.kind, key: `token:${row.id}`, name: row.name, vendor: row.vendor, token_id: row.id, team_id: row.team_id, requests: row.request_limit ?? DEFAULT_REQUESTS[row.kind], user: { id: row.owner_id, username: row.owner } };
  }

  // Counts a request, or the calls in it. Over the token's limit it throws 429, with when to try again.
  count(caller, calls = 1) {
    this.requests.count({ id: caller.key, name: caller.name }, caller.requests, calls);
  }

  // owner: only theirs.
  list(teamId, { owner = null } = {}) {
    return this.q(`SELECT id FROM tokens WHERE team_id = ? ${owner === null ? '' : 'AND owner_id = ?'} ORDER BY revoked_at IS NOT NULL, name`)
      .all(...[this.teams.row(teamId).id, owner].filter((v) => v !== null))
      .map(({ id }) => this.format(this.row(id)));
  }

  // Agents this team's projects know by name and that have no token: those from before team mode.
  namesWithoutToken(teamId) {
    const names = this.q(
      `SELECT DISTINCT seen.name FROM (
         SELECT a.actor AS name, a.project_id FROM activity a
         UNION SELECT t.assignee, t.project_id FROM tasks t
         UNION SELECT t.review_assignee, t.project_id FROM tasks t
         UNION SELECT json_extract(s.value, '$.agent'), l.project_id FROM project_loops l, json_each(l.participants) s
       ) seen JOIN projects p ON p.id = seen.project_id WHERE p.team_id = ? AND seen.name IS NOT NULL`,
    ).all(teamId);
    const taken = new Set([
      ...RESERVED_NAMES,
      ...this.q('SELECT username AS name FROM users UNION SELECT name FROM tokens WHERE team_id = ?').all(teamId).map((r) => r.name.toLowerCase()),
    ]);
    const out = new Map();
    for (const { name } of names) {
      const base = baseName(name).trim();
      if (base && !taken.has(base.toLowerCase())) out.set(base.toLowerCase(), base);
    }
    return [...out.values()].sort((a, b) => a.localeCompare(b));
  }

  // The secret is in the answer, once, and stored nowhere.
  create(teamId, input = {}, ownerId) {
    const name = text(input.name, 'name', { max: MAX_NAME, required: true });
    const kind = oneOf(input.kind ?? 'agent', TOKEN_KINDS, 'kind');
    const vendor = input.vendor === undefined || input.vendor === null || input.vendor === '' ? null : oneOf(input.vendor, VENDORS, 'vendor');
    if (kind === 'runner' && vendor) throw new ApiError(400, 'Only an agent has a vendor');
    return this.kanban.tx(() => {
      const team = this.teams.row(teamId);
      const role = this.teams.roleOf(team.id, ownerId);
      if (!role || role === 'viewer') throw new ApiError(403, "Viewers can't own agents or machines. An admin can make you a member");
      const known = this.namesWithoutToken(team.id).some((n) => n.toLowerCase() === name.toLowerCase());
      if (name.includes('/') || (!known && !/^[\p{L}\p{N}][\p{L}\p{N}._-]*$/u.test(name))) {
        throw new ApiError(400, 'A token name starts with a letter or digit and has only letters, digits, dots, dashes and underscores');
      }
      if (RESERVED_NAMES.includes(name.toLowerCase())) throw new ApiError(400, `"${name}" is a name the board uses itself. Pick another`);
      if (this.q('SELECT 1 FROM users WHERE username = ? COLLATE NOCASE').get(name)) throw new ApiError(409, `"${name}" is a person's username. Pick another, like ${name}-claude`);
      const twin = this.q('SELECT revoked_at FROM tokens WHERE team_id = ? AND name = ?').get(team.id, name);
      if (twin) throw new ApiError(409, twin.revoked_at ? `"${name}" was revoked, and its name stays with what it did. Pick another` : `There is already a token called "${name}"`);
      if (known && role !== 'admin') throw new ApiError(403, `"${name}" already did work here before it had a token, so only an admin can make one with that name`);
      const secret = PREFIX[kind] + crypto.randomBytes(32).toString('base64url');
      const ts = now();
      const { lastInsertRowid } = this.q(
        'INSERT INTO tokens (kind, team_id, owner_id, name, vendor, token_hash, hint, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(kind, team.id, ownerId, name, vendor, hashSecret(secret), this.hint(secret), ts, ts);
      this.teams.log(team.id, ownerId, 'token_made', { token: name, ...(kind === 'agent' ? { vendor } : { kind }) });
      return { ...this.format(this.row(Number(lastInsertRowid))), token: secret };
    });
  }

  hint(secret) {
    return `${secret.slice(0, 4)}…${secret.slice(-4)}`;
  }

  // A new secret for the same agent or runner: its name, claims and history stay, and the old secret stops at once.
  replace(id, by = null) {
    const out = this.kanban.tx(() => {
      const row = this.row(id);
      if (row.revoked_at) throw new ApiError(409, `"${row.name}" was revoked. Make a new token`);
      const secret = PREFIX[row.kind] + crypto.randomBytes(32).toString('base64url');
      this.q('UPDATE tokens SET token_hash = ?, hint = ?, last_used_at = NULL, updated_at = ? WHERE id = ?').run(hashSecret(secret), this.hint(secret), now(), row.id);
      this.teams.log(row.team_id, by, 'token_replaced', { token: row.name });
      const released = row.kind === 'runner' ? this.kanban.jobs.dropToken(row.id) : [];
      return { ...this.format(this.row(row.id)), token: secret, released };
    });
    const { released, ...made } = out;
    this.announce([made.id], released);
    return made;
  }

  update(id, patch = {}, by = null) {
    const limit = num(patch.request_limit, 'request_limit', { ...REQUESTS_RANGE, integer: true, fallback: null });
    return this.kanban.tx(() => {
      const row = this.row(id);
      if (patch.name !== undefined && patch.name !== row.name) throw new ApiError(400, "A token's name can't change: it is on everything the agent did. Make a new token instead");
      if (patch.vendor !== undefined) {
        if (row.kind === 'runner') throw new ApiError(400, 'Only an agent has a vendor');
        const vendor = patch.vendor === null || patch.vendor === '' ? null : oneOf(patch.vendor, VENDORS, 'vendor');
        this.q('UPDATE tokens SET vendor = ?, updated_at = ? WHERE id = ?').run(vendor, now(), row.id);
        if (vendor !== row.vendor) this.teams.log(row.team_id, by, 'token_vendor_changed', { token: row.name, from: row.vendor, to: vendor });
      }
      if (patch.request_limit !== undefined && limit !== row.request_limit) {
        this.q('UPDATE tokens SET request_limit = ?, updated_at = ? WHERE id = ?').run(limit, now(), row.id);
        this.teams.log(row.team_id, by, 'token_limit_changed', { token: row.name, from: row.request_limit, to: limit });
        this.requests.forget(`token:${row.id}`);
      }
      return this.format(this.row(row.id));
    });
  }

  // In a tx. What the agent held goes back to the board. Returns that, for announce().
  end(row, why, by) {
    this.q('UPDATE tokens SET revoked_at = ?, updated_at = ? WHERE id = ?').run(now(), now(), row.id);
    this.teams.log(row.team_id, by, 'token_revoked', { token: row.name, ...(why && { why }) });
    if (row.kind === 'runner') return this.kanban.jobs.dropToken(row.id);
    return this.kanban.releaseAgent(row.team_id, row.name, `The token of ${row.name} was revoked while it was on this task. Check git status, branches and the comments here before redoing any work.`);
  }

  // After the tx: cut off what the tokens still have open, and tell open pages what changed.
  announce(ids, released) {
    for (const id of ids) this.onEnd(`token:${id}`);
    for (const { project, key } of released) this.kanban.emit('task.released', project, key);
  }

  revoke(id, by = null) {
    const { released, ...out } = this.kanban.tx(() => {
      const row = this.row(id);
      if (row.revoked_at) throw new ApiError(409, `"${row.name}" was already revoked`);
      const back = this.end(row, null, by);
      return { ...this.format(this.row(row.id)), released: back };
    });
    this.announce([out.id], released);
    return { ...out, released: released.map((r) => r.key) };
  }

  active(teamId, ownerId) {
    return this.q('SELECT id FROM tokens WHERE team_id = ? AND owner_id = ? AND revoked_at IS NULL').all(teamId, ownerId).map(({ id }) => this.row(id));
  }
}
