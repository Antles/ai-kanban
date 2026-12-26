// Who may review whose work: the project setting reviewer_rule (docs/design/teams.md, section 3).
//   different_agent    anyone but the agent that submitted it (the default)
//   different_vendor   an agent from another vendor. For people nothing changes
//   different_owner    someone else's agent. A person can't accept their own agents' work either. Team boards only
import { ApiError, same } from './validate.js';
import { baseName } from './tokens.js';
import { guessProvider } from './scores.js';

export const REVIEWER_RULES = ['different_agent', 'different_vendor', 'different_owner'];

const some = (names) => (names.length > 3 ? `${names.slice(0, 3).join(', ')} and others` : names.join(' and '));

export class Reviewers {
  constructor(kanban, directors) {
    this.kanban = kanban;
    this.directors = directors; // Names that mean the human, on a personal board
  }

  q(sql) {
    return this.kanban.q(sql);
  }

  team() {
    return this.kanban.teams.mode() === 'team';
  }

  ruleOf(projectId) {
    return this.kanban.settingsFor(projectId).reviewer_rule;
  }

  // Who a name on the board is: {agent, vendor, owner}, or {person: true, owner} for a person. null is unknown. On a team board
  // it comes from the token, which only people can change, and never from what an agent reports about itself.
  // vendors: a Map of lower-case name to vendor or null, for a team that isn't saved yet (staffing.js). A token's vendor still comes first.
  who(projectId, name, vendors) {
    const given = vendors?.has(name.toLowerCase());
    if (!this.team()) {
      if (this.directors.includes(name.toLowerCase())) return { person: true, owner: null };
      return { agent: name, vendor: given ? vendors.get(name.toLowerCase()) : this.kanban.scores.providerOf(projectId, name), owner: null };
    }
    const base = baseName(name);
    const token = this.q(
      `SELECT t.name, t.vendor, u.username AS owner FROM tokens t LEFT JOIN users u ON u.id = t.owner_id
       WHERE t.kind = 'agent' AND t.name = ? AND t.team_id = (SELECT team_id FROM projects WHERE id = ?)`,
    ).get(base, projectId);
    if (token) return { agent: token.name, vendor: token.vendor ?? (given ? vendors.get(name.toLowerCase()) : guessProvider(token.name)), owner: token.owner };
    const person = this.q('SELECT username FROM users WHERE username = ? COLLATE NOCASE').get(base);
    if (person) return { person: true, owner: person.username };
    return { agent: base, vendor: given ? vendors.get(name.toLowerCase()) : guessProvider(base), owner: null }; // It worked here before team mode
  }

  // For the review record, as things are now: a token's vendor and owner can change later.
  record(projectId, name, role) {
    return role === 'director' ? { person: true } : this.who(projectId, name);
  }

  // Why an agent may not review `author`'s work, or null.
  refusal(projectId, author, name, rule = this.ruleOf(projectId), vendors = undefined) {
    if (!author) return null;
    if (this.kanban.oneAgent(author, name)) return 'its review is another agent\'s';
    if (rule === 'different_agent') return null;
    const [a, b] = [this.who(projectId, author, vendors), this.who(projectId, name, vendors)];
    if (rule === 'different_vendor') {
      if (a.person) return null;
      const unknown = [a, b].find((x) => !x.vendor);
      if (unknown) {
        const fix = this.team() ? "Its owner can set it on the token" : 'Set it as "provider" in the loop\'s participants';
        return `this project wants a reviewer from another vendor, and the board doesn't know the vendor of ${unknown.agent}. ${fix}`;
      }
      return same(a.vendor, b.vendor) ? `this project wants a reviewer from another vendor, and ${a.agent} and ${b.agent} are both ${a.vendor}` : null;
    }
    const unknown = [a, b].find((x) => !x.owner);
    if (unknown) return `this project wants a reviewer with another owner, and the board doesn't know whose agent ${unknown.agent} is`;
    return a.owner === b.owner ? `this project wants a reviewer with another owner, and both ${a.person ? 'the work' : a.agent} and ${b.agent} are ${a.owner}'s` : null;
  }

  may(projectId, author, name, vendors) {
    return this.refusal(projectId, author, name, undefined, vendors) === null;
  }

  assertAgent(key, projectId, author, name) {
    const why = this.refusal(projectId, author, name);
    if (!why) return;
    throw new ApiError(403, this.kanban.oneAgent(author, name) ? `${key} is your own work: ${why}.` : `You can't review ${key}: ${why}.`, { reviewer_rule: this.ruleOf(projectId) });
  }

  // For a person who accepts work or moves it to done. A task that was never submitted counts as the last one's who had it.
  assertPerson(row, key, actor) {
    if (!this.team() || this.ruleOf(row.project_id) !== 'different_owner') return;
    const author =
      this.kanban.latestSubmitter(row) ?? this.q("SELECT actor FROM activity WHERE task_id = ? AND action = 'claimed' ORDER BY id DESC LIMIT 1").get(row.id)?.actor;
    const by = author && this.who(row.project_id, author);
    if (!by?.owner || !same(by.owner, actor)) return;
    throw new ApiError(403, `${key} is ${by.person ? 'your own work' : `the work of your own agent (${author})`}, and this project wants someone else to accept it. You can still send it back`, {
      reviewer_rule: 'different_owner',
    });
  }

  // Which agents could review in a project: {names, where}. null when that can't be known: on a personal board any agent can
  // turn up and say its name.
  candidates(projectId, rule) {
    const loop = this.kanban.loopRow(projectId);
    const seats = loop?.status === 'running' ? JSON.parse(loop.participants || '[]') : [];
    const working = this.team()
      ? this.q('SELECT id FROM tokens WHERE kind = \'agent\' AND revoked_at IS NULL AND team_id = (SELECT team_id FROM projects WHERE id = ?)')
          .all(projectId)
          .map(({ id }) => this.kanban.tokens.row(id))
          .filter((t) => !this.kanban.tokens.paused(t))
          .map((t) => t.name)
      : null;
    if (seats.length) {
      const names = seats.filter((p) => p.roles.includes('review')).map((p) => p.agent);
      return { names: working ? names.filter((n) => working.some((w) => same(w, baseName(n)))) : names, where: 'the loop' };
    }
    if (working) return { names: working, where: 'the team' };
    if (rule === 'different_agent') return null;
    const seen = this.q('SELECT DISTINCT actor FROM activity WHERE project_id = ?').all(projectId).map((r) => r.actor);
    return { names: seen.filter((n) => !['system', 'runner', 'anonymous', ...this.directors].includes(n.toLowerCase())), where: 'this project' };
  }

  // Why no agent can review `author`'s work as things are, as a phrase that follows its name ("can only be ..."), or null.
  lacking(projectId, author, rule = this.ruleOf(projectId)) {
    const pool = author ? this.candidates(projectId, rule) : null;
    if (!pool || pool.names.some((n) => this.refusal(projectId, author, n, rule) === null)) return null;
    const by = this.who(projectId, author);
    if (rule === 'different_vendor' && !by.vendor) return `can't be reviewed by an agent: this project wants one from another vendor, and the board doesn't know the vendor of ${author}`;
    if (rule === 'different_owner' && !by.owner) return `can't be reviewed by an agent: this project wants one with another owner, and the board doesn't know whose agent ${author} is`;
    const wanted = {
      different_agent: `an agent other than ${author}`,
      different_vendor: `an agent from another vendor than ${author} (${by.vendor})`,
      different_owner: `an agent of someone other than ${by.owner}`,
    }[rule];
    const unknown = rule === 'different_vendor' ? pool.names.filter((n) => !this.who(projectId, n).vendor) : [];
    return `can only be reviewed by ${wanted}, and ${pool.where} has none${unknown.length ? ` (the board doesn't know the vendor of ${some(unknown)})` : ''}`;
  }

  // The same for a task in Review, for people to read: whether anyone at all can, and what to do. null when someone can.
  nobody(row, settings) {
    if (row.status !== 'review') return null;
    const author = this.kanban.latestSubmitter(row);
    if (!author) return null;
    const rule = settings.reviewer_rule;
    const agents = settings.hands_off && row.needs_review !== 1;
    const why = agents ? this.lacking(row.project_id, author, rule) : null;
    if (agents && !why) return null;
    if (!this.team()) return why && `It ${why}. The Director can review it, or add such an agent.`;
    const { owner } = this.who(row.project_id, author);
    const people = this.q(
      `SELECT u.username FROM memberships m JOIN users u ON u.id = m.user_id
       WHERE m.role <> 'viewer' AND u.disabled_at IS NULL AND m.team_id = (SELECT team_id FROM projects WHERE id = ?) ORDER BY u.username`,
    ).all(row.project_id).map((u) => u.username).filter((name) => rule !== 'different_owner' || !same(name, owner));
    if (people.length) return why && `It ${why}. ${rule === 'different_owner' ? some(people) : 'A person'} can review it, or add such an agent.`;
    return `${why ? `It ${why}. ` : ''}Only someone other than ${owner} can accept it, and the team has nobody else who may. Invite someone, or change who may review in the project's settings.`;
  }
}
