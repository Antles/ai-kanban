// Teams, the people in them and their roles, as designed in docs/design/teams.md. Every board has at least one team,
// and every project belongs to exactly one. On a personal board nobody sees it: one team owns everything
// and there are no people.
import { ApiError, now, oneOf, text } from './validate.js';

// Lowest first: each role may do everything the ones before it may.
export const TEAM_ROLES = ['viewer', 'member', 'admin'];
// Names the board itself uses, which would make its history ambiguous.
export const RESERVED_NAMES = ['system', 'runner', 'director', 'human', 'anonymous'];

export class Teams {
  constructor(kanban) {
    this.kanban = kanban;
  }

  q(sql) {
    return this.kanban.q(sql);
  }

  // 'personal' or 'team'. Stored, so a board can't fall back to running open because a flag was forgotten.
  mode() {
    return this.q("SELECT value FROM board_settings WHERE key = 'mode'").get().value;
  }

  // Random, made once. It names the board's cookie: browsers share cookies between ports, so two boards on one
  // machine would otherwise sign each other out.
  boardId() {
    return this.q("SELECT value FROM board_settings WHERE key = 'board_id'").get().value;
  }

  // Tells the team's open pages that its people or tokens changed. Who may see what is asked again when they fetch it.
  changed(teamId) {
    this.kanban.onChange({ type: 'team.changed', project: null, task: null }, teamId);
  }

  // What happened in a team outside its projects. userId is null for the operator. In a tx.
  log(teamId, userId, action, detail = {}) {
    this.changed(teamId);
    this.q('INSERT INTO team_log (team_id, user_id, action, detail, created_at) VALUES (?, ?, ?, ?, ?)').run(teamId, userId, action, JSON.stringify(detail), now());
  }

  // ----------------------------------------------------------------- teams

  row(id) {
    const row = this.q('SELECT * FROM teams WHERE id = ?').get(Number(id));
    if (!row) throw new ApiError(404, `Team not found: ${id}`);
    return row;
  }

  // The team a new project goes to. Only a board with a single team can leave it out.
  forNewProject(id) {
    if (id !== undefined && id !== null) return this.row(id).id;
    const teams = this.q('SELECT id FROM teams LIMIT 2').all();
    if (teams.length > 1) throw new ApiError(400, 'This board has several teams: say which one the project is for');
    return teams[0].id;
  }

  format(row) {
    return {
      id: row.id,
      name: row.name,
      project_count: this.q('SELECT COUNT(*) AS n FROM projects WHERE team_id = ?').get(row.id).n,
      member_count: this.q('SELECT COUNT(*) AS n FROM memberships WHERE team_id = ?').get(row.id).n,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  list() {
    return this.q('SELECT * FROM teams ORDER BY id').all().map((r) => this.format(r));
  }

  get(id) {
    return this.format(this.row(id));
  }

  assertNameFree(name, exceptId = null) {
    const other = this.q('SELECT id FROM teams WHERE name = ? COLLATE NOCASE').get(name);
    if (other && other.id !== exceptId) throw new ApiError(409, `There is already a team called "${name}"`);
  }

  create(input = {}) {
    const name = text(input.name, 'name', { max: 100, required: true });
    return this.kanban.tx(() => {
      this.assertNameFree(name);
      const ts = now();
      const { lastInsertRowid } = this.q('INSERT INTO teams (name, created_at, updated_at) VALUES (?, ?, ?)').run(name, ts, ts);
      return this.get(Number(lastInsertRowid));
    });
  }

  rename(id, input = {}) {
    const name = text(input.name, 'name', { max: 100, required: true });
    return this.kanban.tx(() => {
      const row = this.row(id);
      this.assertNameFree(name, row.id);
      this.q('UPDATE teams SET name = ?, updated_at = ? WHERE id = ?').run(name, now(), row.id);
      this.changed(row.id);
      return this.get(row.id);
    });
  }

  // Only an empty team can go, so deleting one never takes work with it.
  remove(id) {
    return this.kanban.tx(() => {
      const team = this.get(id);
      if (team.project_count) throw new ApiError(409, `"${team.name}" still has ${team.project_count} project${team.project_count === 1 ? '' : 's'}: delete them first`);
      if (this.q('SELECT COUNT(*) AS n FROM teams').get().n === 1) throw new ApiError(409, 'A board needs at least one team');
      this.q('DELETE FROM teams WHERE id = ?').run(team.id);
      return { deleted: team.name };
    });
  }

  // ---------------------------------------------------------------- people

  userRow(id) {
    const row = this.q('SELECT * FROM users WHERE id = ?').get(Number(id));
    if (!row) throw new ApiError(404, `Person not found: ${id}`);
    return row;
  }

  userByName(username) {
    const row = this.q('SELECT * FROM users WHERE username = ? COLLATE NOCASE').get(String(username).trim());
    if (!row) throw new ApiError(404, `There is nobody called "${username}"`);
    return row;
  }

  // Never includes the password hash.
  formatUser(row) {
    return { id: row.id, username: row.username, display_name: row.display_name, disabled: Boolean(row.disabled_at), created_at: row.created_at };
  }

  checkNewUser(input = {}) {
    const username = text(input.username, 'username', { max: 40, required: true });
    // No slash: a subagent is recorded as token/name. No spaces: names stand in for people in text.
    if (!/^[\p{L}\p{N}][\p{L}\p{N}._-]*$/u.test(username)) {
      throw new ApiError(400, 'A username starts with a letter or digit and has only letters, digits, dots, dashes and underscores');
    }
    if (RESERVED_NAMES.includes(username.toLowerCase())) throw new ApiError(400, `"${username}" is a name the board uses itself. Pick another`);
    if (this.q('SELECT 1 FROM users WHERE username = ? COLLATE NOCASE').get(username) || this.q('SELECT 1 FROM tokens WHERE name = ?').get(username)) throw new ApiError(409, `The username "${username}" is taken`);
    return { username, displayName: text(input.display_name, 'display_name', { max: 100 }) || username };
  }

  // In a tx.
  insertUser(input, passwordHash = null) {
    const { username, displayName } = this.checkNewUser(input);
    const ts = now();
    const { lastInsertRowid } = this.q('INSERT INTO users (username, display_name, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(username, displayName, passwordHash, ts, ts);
    return this.userRow(Number(lastInsertRowid));
  }

  createUser(input = {}) {
    return this.kanban.tx(() => this.formatUser(this.insertUser(input)));
  }

  // ----------------------------------------------------------- memberships

  // null when the person isn't in the team.
  roleOf(teamId, userId) {
    return this.q('SELECT role FROM memberships WHERE team_id = ? AND user_id = ?').get(teamId, userId)?.role ?? null;
  }

  members(teamId) {
    const team = this.row(teamId);
    return this.q('SELECT u.*, m.role FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.team_id = ? ORDER BY u.username COLLATE NOCASE')
      .all(team.id)
      .map((row) => ({ ...this.formatUser(row), role: row.role }));
  }

  // A team without an admin could never change its people or settings again.
  assertAnotherAdmin(team, userId) {
    if (this.roleOf(team.id, userId) !== 'admin') return;
    const other = this.q(
      `SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id
       WHERE m.team_id = ? AND m.role = 'admin' AND m.user_id != ? AND u.disabled_at IS NULL`,
    ).get(team.id, userId);
    if (!other) throw new ApiError(409, `That is the last admin of "${team.name}". Make someone else an admin first`);
  }

  // The teams someone is in, with their role in each.
  of(userId) {
    return this.q('SELECT t.id, t.name, m.role FROM memberships m JOIN teams t ON t.id = m.team_id WHERE m.user_id = ? ORDER BY t.id').all(userId).map((r) => ({ ...r }));
  }

  // Adds the person to the team, or changes the role they have in it. In a tx.
  putRole(team, user, value) {
    const role = oneOf(value, TEAM_ROLES, 'role');
    if (role !== 'admin') this.assertAnotherAdmin(team, user.id);
    const ts = now();
    this.q(
      `INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (team_id, user_id) DO UPDATE SET role = excluded.role, updated_at = excluded.updated_at`,
    ).run(team.id, user.id, role, ts, ts);
    return role;
  }

  // In a tx.
  dropRole(team, user) {
    if (!this.roleOf(team.id, user.id)) throw new ApiError(404, `${user.username} isn't in "${team.name}"`);
    this.assertAnotherAdmin(team, user.id);
    this.q('DELETE FROM memberships WHERE team_id = ? AND user_id = ?').run(team.id, user.id);
  }

  setRole(teamId, userId, value) {
    return this.kanban.tx(() => {
      const user = this.userRow(userId);
      return { ...this.formatUser(user), role: this.putRole(this.row(teamId), user, value) };
    });
  }

  removeMember(teamId, userId) {
    return this.kanban.tx(() => {
      const team = this.row(teamId);
      const user = this.userRow(userId);
      this.dropRole(team, user);
      return { removed: user.username, team: team.name };
    });
  }
}
