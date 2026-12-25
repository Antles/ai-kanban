// Signing in, without the internet or email (docs/design/teams.md, section 5): passwords, sessions, one-time links,
// and turning a personal board into a team board. The people and their roles are in teams.js.
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { inTurn } from './limits.js';
import { ApiError, now, oneOf, text } from './validate.js';
import { TEAM_ROLES } from './teams.js';

const scrypt = promisify(crypto.scrypt);
// Stored with each hash, so raising them later doesn't lock anyone out. An object only so that tests about other things can lower it: no
// setting does.
export const PASSWORD_COST = { N: 32768, r: 8, p: 3 };
const MAX_MEMORY = 128 * 1024 * 1024;
const MIN_PASSWORD = 10;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const SESSION_IDLE_MS = 30 * DAY;
export const SESSION_MAX_MS = 90 * DAY;
// How stale "last seen" may get, so that reading the board doesn't write to it every time.
const SEEN_EVERY_MS = 5 * MINUTE;
// A browser is remembered as someone's for a year after they last signed in there.
export const BROWSER_MAX_MS = 365 * DAY;
const LINK_LIFE_MS = { invite: 7 * DAY, reset: DAY, setup: HOUR };

const secret = () => crypto.randomBytes(32).toString('base64url');
export const hashSecret = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
// Takes as long whichever part of it is wrong.
export const sameSecret = (a, b) => crypto.timingSafeEqual(Buffer.from(hashSecret(String(a ?? ''))), Buffer.from(hashSecret(String(b))));
const inFuture = (ms) => new Date(Date.now() + ms).toISOString();
const clean = (password) => password.normalize('NFKC');

export async function hashPassword(password, cost = PASSWORD_COST) {
  const salt = crypto.randomBytes(16);
  const key = await inTurn(() => scrypt(clean(password), salt, 32, { ...cost, maxmem: MAX_MEMORY }));
  return ['scrypt', cost.N, cost.r, cost.p, salt.toString('base64url'), key.toString('base64url')].join('$');
}

export async function passwordMatches(password, stored) {
  const [, N, r, p, salt, key] = stored.split('$');
  const want = Buffer.from(key, 'base64url');
  const got = await inTurn(() => scrypt(clean(password), Buffer.from(salt, 'base64url'), want.length, { N: Number(N), r: Number(r), p: Number(p), maxmem: MAX_MEMORY }));
  return crypto.timingSafeEqual(got, want);
}

// Checked when nobody has the username, so that takes as long as a wrong password and can't be told apart. Made at the
// first sign-in, whoever it is.
let nobody = null;

function newPassword(value, username) {
  if (typeof value !== 'string' || !value) throw new ApiError(400, 'password is required');
  if (value.length > 200) throw new ApiError(400, 'A password can have at most 200 characters');
  if ([...clean(value)].length < MIN_PASSWORD) throw new ApiError(400, `A password needs at least ${MIN_PASSWORD} characters`);
  if (clean(value).toLowerCase() === clean(username).toLowerCase()) throw new ApiError(400, "The password can't be the username");
  return value;
}

export class Accounts {
  // onSessionEnd(sessionId): ends what that session still has open, such as live updates.
  // onTeamMode(): ends what was opened without a sign-in. limit: a SignInLimit.
  constructor(kanban, { onSessionEnd = () => {}, onTeamMode = () => {}, limit } = {}) {
    this.kanban = kanban;
    this.teams = kanban.teams;
    this.tokens = kanban.tokens;
    this.onSessionEnd = onSessionEnd;
    this.onTeamMode = onTeamMode;
    this.limit = limit;
  }

  q(sql) {
    return this.kanban.q(sql);
  }

  // Newest first. `by` is null for what the operator did from the server's shell.
  history(teamId) {
    return this.q('SELECT l.*, u.username FROM team_log l LEFT JOIN users u ON u.id = l.user_id WHERE l.team_id = ? ORDER BY l.id DESC LIMIT 200')
      .all(this.teams.row(teamId).id)
      .map((r) => ({ id: r.id, action: r.action, by: r.username, detail: JSON.parse(r.detail), at: r.created_at }));
  }

  // -------------------------------------------------------------- sessions

  // In a tx, or alone. Returns the secret for the cookie, which is stored nowhere.
  // A personal board's API key, traded for a cookie that says "knew the key". The key is part of what is hashed, so changing
  // it ends these sessions, and nothing about the key is stored.
  // matches(): whether it is the key.
  openKeySession(matches, apiKey) {
    if (this.teams.mode() === 'team') throw new ApiError(409, 'This is a team board: sign in with your username and password');
    if (!apiKey) throw new ApiError(409, "This board has no API key, so there is nothing to sign in to");
    if (!matches()) throw new ApiError(401, 'Wrong API key');
    return this.kanban.tx(() => this.openSession(null, apiKey));
  }

  // The session a cookie from openKeySession stands for, or null.
  keySession(value, apiKey) {
    if (!value) return null;
    const session = hashSecret(value + apiKey);
    const row = this.q('SELECT last_seen_at FROM sessions WHERE token_hash = ? AND user_id IS NULL AND expires_at > ? AND last_seen_at > ?').get(session, now(), inFuture(-SESSION_IDLE_MS));
    if (!row) return null;
    this.seen(session, row.last_seen_at);
    return session;
  }

  seen(session, last) {
    if (Date.now() - Date.parse(last) > SEEN_EVERY_MS) this.q('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?').run(now(), session);
  }

  openSession(userId, apiKey = '') {
    const value = secret();
    const ts = now();
    this.q('DELETE FROM sessions WHERE expires_at < ? OR last_seen_at < ?').run(ts, inFuture(-SESSION_IDLE_MS));
    this.q('INSERT INTO sessions (token_hash, user_id, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?)').run(hashSecret(value + apiKey), userId, ts, ts, inFuture(SESSION_MAX_MS));
    return value;
  }

  // The person a cookie belongs to, or null: {kind: 'person', session, user}.
  callerFor(value) {
    if (!value) return null;
    const session = hashSecret(value);
    const row = this.q(
      `SELECT u.*, s.last_seen_at FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ? AND s.last_seen_at > ? AND u.disabled_at IS NULL`,
    ).get(session, now(), inFuture(-SESSION_IDLE_MS));
    if (!row) return null;
    this.seen(session, row.last_seen_at);
    return { kind: 'person', key: session, session, user: { id: row.id, username: row.username, display_name: row.display_name } };
  }

  // In a tx, or alone. Ends them all, or all but one.
  endSessions(userId, except = null) {
    const ended = this.q('DELETE FROM sessions WHERE user_id = ? AND token_hash IS NOT ? RETURNING token_hash').all(userId, except);
    for (const { token_hash: session } of ended) this.onSessionEnd(session);
  }

  signOut(session) {
    this.q('DELETE FROM sessions WHERE token_hash = ?').run(session);
    this.onSessionEnd(session);
  }

  // ------------------------------------------------- browsers someone signed in from
  // A value for a cookie that says "someone who knew this person's password used this browser". It opens nothing. It only gives the
  // browser wrong tries of its own, so that a stranger who guesses at someone's password can't keep that person out.

  #browserKey() {
    const get = () => this.q("SELECT value FROM board_settings WHERE key = 'browser_key'").get()?.value;
    if (!get()) this.q("INSERT INTO board_settings (key, value) VALUES ('browser_key', ?) ON CONFLICT (key) DO NOTHING").run(secret());
    return get();
  }

  #browserMark(userId, id) {
    return crypto.createHmac('sha256', this.#browserKey()).update(`${userId}.${id}`).digest('base64url');
  }

  browserValue(userId, known = null) {
    const id = this.browserOf(known, userId) ?? crypto.randomBytes(12).toString('base64url');
    return `${userId}.${id}.${this.#browserMark(userId, id)}`;
  }

  // The browser's id if its cookie is this person's, or null.
  browserOf(value, userId) {
    const [user, id, mark] = String(value ?? '').split('.');
    return mark && Number(user) === userId && sameSecret(mark, this.#browserMark(userId, id)) ? id : null;
  }

  // from: {address, browser}, where they are and the cookie from browserValue().
  async signIn({ username, password } = {}, { address = 'unknown', browser = null } = {}) {
    if (this.teams.mode() !== 'team') throw new ApiError(409, 'This is a personal board: there is nothing to sign in to');
    const row = this.q('SELECT * FROM users WHERE username = ? COLLATE NOCASE').get(String(username ?? '').trim());
    const attempt = this.limit.begin({ username, address, browser: row && this.browserOf(browser, row.id) });
    const decoy = await (nobody ??= hashPassword(secret()));
    const right = await passwordMatches(String(password ?? ''), row?.password_hash ?? decoy);
    // The same answer whichever part is wrong.
    if (!right || !row || row.disabled_at) throw new ApiError(401, 'Wrong username or password');
    attempt.right();
    return { user: this.teams.formatUser(row), secret: this.openSession(row.id) };
  }

  async updateMe(caller, patch = {}) {
    const row = this.teams.userRow(caller.user.id);
    const displayName = patch.display_name === undefined ? row.display_name : text(patch.display_name, 'display_name', { max: 100, required: true });
    let hash = row.password_hash;
    if (patch.password !== undefined) {
      const attempt = this.limit.beginOwn(caller.session);
      if (!(await passwordMatches(String(patch.current_password ?? ''), row.password_hash))) throw new ApiError(403, 'That is not your current password');
      attempt.right();
      hash = await hashPassword(newPassword(patch.password, row.username));
    }
    return this.kanban.tx(() => {
      this.q('UPDATE users SET display_name = ?, password_hash = ?, updated_at = ? WHERE id = ?').run(displayName, hash, now(), row.id);
      if (patch.password !== undefined) this.endSessions(row.id, caller.session);
      return this.teams.formatUser(this.teams.userRow(row.id));
    });
  }

  // ----------------------------------------------------------------- links

  // In a tx, or alone. Returns the link's secret, which is stored nowhere.
  addLink(kind, { teamId = null, role = null, userId = null, by = null }) {
    const value = secret();
    const { lastInsertRowid } = this.q(
      'INSERT INTO one_time_links (kind, token_hash, team_id, role, user_id, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(kind, hashSecret(value), teamId, role, userId, by, now(), inFuture(LINK_LIFE_MS[kind]));
    const row = this.q('SELECT * FROM one_time_links WHERE id = ?').get(Number(lastInsertRowid));
    return { id: row.id, secret: value, expires_at: row.expires_at };
  }

  linkRow(value) {
    const row = this.q('SELECT * FROM one_time_links WHERE token_hash = ?').get(hashSecret(value ?? ''));
    if (!row) throw new ApiError(404, "This link isn't valid. Check that you have all of it");
    const [why] = [
      row.used_at && 'has already been used',
      row.cancelled_at && 'was cancelled',
      row.expires_at <= now() && 'has expired',
    ].filter(Boolean);
    if (why) throw new ApiError(410, `This link ${why}. Ask for a new one`);
    return row;
  }

  invite(teamId, input = {}, by = null) {
    const role = oneOf(input.role ?? 'member', TEAM_ROLES, 'role');
    return this.kanban.tx(() => {
      const team = this.teams.row(teamId);
      const link = this.addLink('invite', { teamId: team.id, role, by });
      this.teams.log(team.id, by, 'invited', { role, invite: link.id });
      return { ...link, team: team.name, role };
    });
  }

  // Those that can still be used.
  invites(teamId) {
    return this.q(
      `SELECT l.id, l.role, l.created_at, l.expires_at, u.username AS created_by FROM one_time_links l LEFT JOIN users u ON u.id = l.created_by
       WHERE l.kind = 'invite' AND l.team_id = ? AND l.used_at IS NULL AND l.cancelled_at IS NULL AND l.expires_at > ? ORDER BY l.id DESC`,
    )
      .all(this.teams.row(teamId).id, now())
      .map((r) => ({ ...r }));
  }

  cancelInvite(teamId, id, by = null) {
    return this.kanban.tx(() => {
      const team = this.teams.row(teamId);
      const done = this.q(
        "UPDATE one_time_links SET cancelled_at = ? WHERE id = ? AND team_id = ? AND kind = 'invite' AND used_at IS NULL AND cancelled_at IS NULL",
      ).run(now(), Number(id), team.id);
      if (!done.changes) throw new ApiError(404, 'There is no such open invite');
      this.teams.log(team.id, by, 'invite_cancelled', { invite: Number(id) });
      return { cancelled: Number(id) };
    });
  }

  // In a tx.
  cancelResets(userId) {
    this.q("UPDATE one_time_links SET cancelled_at = ? WHERE kind = 'reset' AND user_id = ? AND used_at IS NULL AND cancelled_at IS NULL").run(now(), userId);
  }

  // For an admin of the person's only team. With a second team, that admin could take over an account that opens the
  // other team's projects, so then it takes the operator (teamId null).
  resetLink(teamId, userId, by = null) {
    return this.kanban.tx(() => {
      const user = this.teams.userRow(userId);
      if (teamId !== null) {
        const team = this.teams.row(teamId);
        if (!this.teams.roleOf(team.id, user.id)) throw new ApiError(404, `${user.username} isn't in "${team.name}"`);
        if (this.teams.of(user.id).length > 1) {
          throw new ApiError(403, `${user.username} is in another team too, so no single team's admin can reset their password. The board's operator can: node src/admin.js reset-link ${user.username}`);
        }
        this.teams.log(team.id, by, 'reset_link_made', { user: user.username });
      }
      this.cancelResets(user.id); // Only the newest works.
      return { ...this.addLink('reset', { userId: user.id, by }), username: user.username };
    });
  }

  setupLink() {
    if (this.teams.mode() === 'team') throw new ApiError(409, 'Team mode is already on');
    return this.addLink('setup', {});
  }

  // What a link is for, so the page can say so before anyone types a password.
  look(value) {
    const row = this.linkRow(value);
    return {
      kind: row.kind,
      expires_at: row.expires_at,
      ...(row.kind === 'invite' && { team: this.teams.row(row.team_id).name, role: row.role }),
      ...(row.kind === 'reset' && { username: this.teams.userRow(row.user_id).username }),
    };
  }

  // In a tx. Exactly one request gets past this, however many arrive together.
  useLink(value) {
    const row = this.linkRow(value);
    this.q('UPDATE one_time_links SET used_at = ? WHERE id = ?').run(now(), row.id);
    return row;
  }

  // caller: the person already signed in, who joins with the account they have.
  async accept(input = {}, caller = null, options = {}) {
    const { kind, user_id: userId } = this.linkRow(input.secret);
    if (kind === 'setup') return this.turnOn(input, { ...options, link: input.secret });
    if (kind === 'reset') {
      const hash = await hashPassword(newPassword(input.password, this.teams.userRow(userId).username));
      return this.kanban.tx(() => {
        this.useLink(input.secret);
        this.q('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(hash, now(), userId);
        this.endSessions(userId);
        return { user: this.teams.formatUser(this.teams.userRow(userId)), secret: this.openSession(userId) };
      });
    }
    const hash = caller ? null : await hashPassword(newPassword(input.password, String(input.username ?? '')));
    return this.kanban.tx(() => {
      const link = this.useLink(input.secret);
      const team = this.teams.row(link.team_id);
      const user = caller ? this.teams.userRow(caller.user.id) : this.teams.insertUser(input, hash);
      if (this.teams.roleOf(team.id, user.id)) throw new ApiError(409, `You're already in "${team.name}"`);
      this.teams.putRole(team, user, link.role);
      this.cancelResets(user.id); // One team's admin made them, and the account now opens this team too.
      this.teams.log(team.id, user.id, 'joined', { role: link.role, invite: link.id });
      return { user: this.teams.formatUser(user), secret: caller ? null : this.openSession(user.id) };
    });
  }

  // ------------------------------------------------------------- team mode

  // backup(): makes one, before anything changes. It is the only way back.
  async turnOn(input = {}, { link = null, backup = async () => {} } = {}) {
    const personal = () => {
      if (this.teams.mode() === 'team') throw new ApiError(409, 'Team mode is already on');
    };
    personal();
    this.teams.checkNewUser(input);
    const hash = await hashPassword(newPassword(input.password, String(input.username)));
    await backup();
    const out = this.kanban.tx(() => {
      personal();
      if (link) this.useLink(link);
      const user = this.teams.insertUser(input, hash);
      const team = this.teams.row(this.q('SELECT MIN(id) AS id FROM teams').get().id);
      this.teams.putRole(team, user, 'admin');
      this.q("UPDATE board_settings SET value = 'team' WHERE key = 'mode'").run();
      this.q('DELETE FROM sessions WHERE user_id IS NULL').run();
      for (const project of this.q("SELECT p.* FROM projects p JOIN project_loops l ON l.project_id = p.id WHERE l.status = 'running'").all()) {
        this.kanban.pauseLoop(project, 'Team mode was turned on. Give each agent its token, then resume.');
      }
      this.teams.log(team.id, user.id, 'team_mode_on');
      return { user: this.teams.formatUser(user), secret: this.openSession(user.id) };
    });
    this.onTeamMode();
    return out;
  }

  // ---------------------------------------------------------------- people

  setRole(teamId, userId, role, by = null) {
    const out = this.kanban.tx(() => {
      const team = this.teams.row(teamId);
      const user = this.teams.userRow(userId);
      const from = this.teams.roleOf(team.id, user.id);
      if (!from) throw new ApiError(404, `${user.username} isn't in "${team.name}"`);
      const to = this.teams.putRole(team, user, role);
      if (from !== to) this.teams.log(team.id, by, 'role_changed', { user: user.username, from, to });
      return { ...this.teams.formatUser(user), role: to };
    });
    // A viewer's agents are paused: cut off what they are waiting for.
    if (out.role === 'viewer') this.tokens.announce(this.tokens.active(teamId, userId).map((t) => t.id), []);
    return out;
  }

  removeMember(teamId, userId, by = null) {
    const { ended, released, ...out } = this.kanban.tx(() => {
      const team = this.teams.row(teamId);
      const user = this.teams.userRow(userId);
      this.teams.dropRole(team, user);
      this.endSessions(user.id);
      this.teams.log(team.id, by, by === user.id ? 'left' : 'removed', { user: user.username });
      const tokens = this.tokens.active(team.id, user.id);
      const back = tokens.flatMap((t) => this.tokens.end(t, `${user.username} is no longer in the team`, by));
      return { removed: user.username, team: team.name, ended: tokens.map((t) => t.id), released: back };
    });
    this.tokens.announce(ended, released);
    return out;
  }
}
