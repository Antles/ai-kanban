// Who may use what on a team board: docs/design/teams.md, section 9, as code. Every route and tool has a row here or the server
// doesn't start, so a new one is closed until someone decides who it is for. A personal board doesn't look at any of this.
//
// Two checks use it. The door asks whether the caller may use the route at all, in any of their teams. The lookups of
// projects, tasks and so on in service.js ask again for the project they found (admits), because someone can be an admin in one
// team and a viewer in another.
import { currentRequest } from './caller.js';
import { ApiError } from './validate.js';

const LEVELS = ['anyone', 'signed in', 'viewer', 'member', 'admin'];

// The lowest role a person needs, whether agents may, whether runners may. "own" (the task's holder) and what depends on
// the fields sent is checked where it is done.
const row = (person, agent, runner) => ({ person, agent, runner });
export const ROUTES = {
  'GET /api/health': row('anyone', 'anyone', 'anyone'),
  'GET /api/guide': row('anyone', 'anyone', 'anyone'),
  'GET /api/openapi.json': row('anyone', 'anyone', 'anyone'),
  'GET /api/auth': row('anyone', 'anyone', 'anyone'),
  'GET /api/meta': row('viewer', 'yes', 'yes'),
  'GET /api/board': row('admin', 'no', 'no'),
  'POST /api/board/backup': row('admin', 'no', 'no'),
  'GET /api/events': row('viewer', 'yes', 'no'),
  'POST /mcp': row('no', 'yes', 'no'),
  'GET /api/projects': row('viewer', 'yes', 'yes'),
  'POST /api/projects': row('admin', 'no', 'no'),
  'GET /api/projects/:key': row('viewer', 'yes', 'yes'),
  'PATCH /api/projects/:key': row('admin', 'no', 'no'),
  'DELETE /api/projects/:key': row('admin', 'no', 'no'),
  'GET /api/projects/:key/board': row('viewer', 'yes', 'no'),
  'GET /api/projects/:key/repo': row('viewer', 'yes', 'no'),
  'POST /api/projects/:key/glossary/import': row('admin', 'no', 'no'),
  'GET /api/projects/:key/repo/file': row('viewer', 'yes', 'no'),
  'POST /api/projects/:key/claim-next': row('member', 'yes', 'no'),
  'POST /api/projects/:key/claim-review': row('member', 'hands-off', 'no'),
  'GET /api/projects/:key/review': row('viewer', 'yes', 'no'),
  'GET /api/projects/:key/inbox': row('viewer', 'yes', 'no'),
  'POST /api/projects/:key/import': row('member', 'yes', 'no'),
  'GET /api/projects/:key/export.md': row('viewer', 'yes', 'no'),
  'GET /api/projects/:key/loop': row('viewer', 'yes', 'yes'),
  'POST /api/projects/:key/loop/start': row('member', 'hands-off', 'no'),
  'PATCH /api/projects/:key/loop': row('member', 'hands-off', 'no'),
  'POST /api/projects/:key/loop/next': row('no', 'yes', 'no'),
  'POST /api/projects/:key/loop/release': row('no', 'yes', 'no'),
  'POST /api/projects/:key/loop/resting': row('no', 'yes', 'no'),
  'POST /api/projects/:key/loop/team': row('no', 'yes', 'no'),
  'POST /api/projects/:key/loop/swap': row('member', 'hands-off', 'no'),
  'POST /api/projects/:key/loop/complete': row('no', 'yes', 'no'),
  'POST /api/projects/:key/loop/verify': row('member', 'yes', 'no'),
  'GET /api/projects/:key/lead': row('viewer', 'yes', 'no'),
  'PATCH /api/projects/:key/brief': row('member', 'yes', 'no'),
  'GET /api/projects/:key/rounds': row('viewer', 'yes', 'no'),
  'GET /api/projects/:key/exams': row('viewer', 'yes', 'no'),
  'POST /api/projects/:key/exams': row('member', 'yes', 'no'),
  'GET /api/projects/:key/bets': row('viewer', 'yes', 'no'),
  'GET /api/projects/:key/bets/:id': row('viewer', 'yes', 'no'),
  'POST /api/projects/:key/bets/:id/stop': row('member', 'no', 'no'),
  'POST /api/projects/:key/bets/:id/delivered': row('member', 'yes', 'no'),
  'GET /api/projects/:key/findings': row('viewer', 'yes', 'no'),
  'POST /api/projects/:key/findings': row('member', 'yes', 'no'),
  'POST /api/projects/:key/findings/history': row('member', 'yes', 'no'),
  'GET /api/projects/:key/findings/:id': row('viewer', 'yes', 'no'),
  'PATCH /api/projects/:key/findings/:id': row('member', 'yes', 'no'),
  'GET /api/lead/turns/:id/files': row('no', 'own', 'no'),
  'POST /api/lead/turns/:id/answer': row('no', 'own', 'no'),
  'POST /api/lead/turns/:id/heartbeat': row('no', 'own', 'no'),
  'GET /api/projects/:key/loop/runs': row('viewer', 'yes', 'no'),
  'GET /api/projects/:key/loop/runs/:id': row('viewer', 'yes', 'no'),
  'GET /api/projects/:key/loop/runs/:id/report.html': row('viewer', 'yes', 'no'),
  'GET /api/projects/:key/updates': row('viewer', 'yes', 'no'),
  'GET /api/projects/:key/updates/:day': row('viewer', 'yes', 'no'),
  'GET /api/projects/:key/updates/:day/page.html': row('viewer', 'yes', 'no'),
  'POST /api/projects/:key/usage': row('no', 'yes', 'no'),
  'GET /api/projects/:key/scoreboard': row('viewer', 'yes', 'no'),
  'GET /api/projects/:key/lessons': row('viewer', 'yes', 'no'),
  'POST /api/projects/:key/lessons': row('member', 'yes', 'no'),
  'PATCH /api/projects/:key/lessons/:id': row('member', 'yes', 'no'),
  'GET /api/projects/:key/runner': row('viewer', 'yes', 'yes'),
  'POST /api/runner/claim': row('no', 'no', 'yes'),
  'POST /api/runner/reads/claim': row('no', 'no', 'yes'),
  'POST /api/runner/reads/:id/answer': row('no', 'no', 'own'),
  'POST /api/runner/pulls/claim': row('no', 'no', 'yes'),
  'POST /api/runner/pulls/:id/report': row('no', 'no', 'own'),
  'POST /api/runner/mails/claim': row('no', 'no', 'yes'),
  'POST /api/runner/mails/off': row('no', 'no', 'own'),
  'POST /api/runner/mails/:id/report': row('no', 'no', 'own'),
  'POST /api/runner/deliveries/claim': row('no', 'no', 'yes'),
  'POST /api/runner/deliveries/start': row('no', 'no', 'yes'),
  'POST /api/runner/deliveries/:id/report': row('no', 'no', 'own'),
  'POST /api/runner/jobs/:id/heartbeat': row('no', 'no', 'own'),
  'POST /api/runner/jobs/:id/finish': row('no', 'no', 'own'),
  'GET /api/projects/:key/milestones': row('viewer', 'yes', 'no'),
  'POST /api/projects/:key/milestones': row('member', 'yes', 'no'),
  'GET /api/milestones/:id': row('viewer', 'yes', 'no'),
  'PATCH /api/milestones/:id': row('member', 'yes', 'no'),
  'DELETE /api/milestones/:id': row('member', 'no', 'no'),
  'GET /api/projects/:key/epics': row('viewer', 'yes', 'no'),
  'POST /api/projects/:key/epics': row('member', 'yes', 'no'),
  'GET /api/projects/:key/plan': row('viewer', 'yes', 'no'),
  'GET /api/projects/:key/sprints': row('viewer', 'yes', 'no'),
  'POST /api/projects/:key/sprints': row('member', 'yes', 'no'),
  'GET /api/sprints/:id': row('viewer', 'yes', 'no'),
  'PATCH /api/sprints/:id': row('member', 'yes', 'no'),
  'DELETE /api/sprints/:id': row('member', 'no', 'no'),
  'GET /api/tasks': row('viewer', 'yes', 'no'),
  'POST /api/tasks': row('member', 'yes', 'no'),
  'POST /api/tasks/bulk': row('member', 'yes', 'no'),
  'GET /api/tasks/:ref': row('viewer', 'yes', 'no'),
  'GET /api/tasks/:ref/diff': row('viewer', 'yes', 'no'),
  'PATCH /api/tasks/:ref': row('member', 'yes', 'no'),
  'DELETE /api/tasks/:ref': row('member', 'own', 'no'),
  'POST /api/tasks/:ref/move': row('member', 'own', 'no'),
  'POST /api/tasks/:ref/claim': row('member', 'yes', 'no'),
  'POST /api/tasks/:ref/claim-review': row('member', 'hands-off', 'no'),
  'POST /api/tasks/:ref/release': row('member', 'own', 'no'),
  'POST /api/tasks/:ref/heartbeat': row('member', 'own', 'no'),
  'POST /api/tasks/:ref/criteria': row('member', 'own', 'no'),
  'POST /api/tasks/:ref/criteria/extract': row('member', 'yes', 'no'),
  'POST /api/tasks/:ref/context/recheck': row('member', 'own', 'no'),
  'POST /api/tasks/:ref/prerequisites': row('member', 'hands-off', 'no'),
  'POST /api/tasks/:ref/submit': row('member', 'own', 'no'),
  'POST /api/tasks/:ref/review': row('member', 'hands-off', 'no'),
  'POST /api/tasks/:ref/pull-request/retry': row('member', 'no', 'no'),
  'GET /api/tasks/:ref/comments': row('viewer', 'yes', 'no'),
  'POST /api/tasks/:ref/comments': row('member', 'yes', 'no'),
  'GET /api/tasks/:ref/questions': row('viewer', 'yes', 'no'),
  'POST /api/tasks/:ref/questions': row('member', 'own', 'no'),
  'GET /api/projects/:key/questions': row('viewer', 'yes', 'no'),
  'POST /api/questions/:id/answer': row('member', 'hands-off', 'no'),
  'GET /api/projects/:key/decisions': row('viewer', 'yes', 'no'),
  'POST /api/projects/:key/decisions': row('member', 'hands-off', 'no'),
  'GET /api/projects/:key/decisions/:id': row('viewer', 'yes', 'no'),
  'GET /api/tasks/:ref/attachments': row('viewer', 'yes', 'no'),
  'POST /api/tasks/:ref/attachments': row('member', 'yes', 'no'),
  'GET /api/attachments/:id': row('viewer', 'yes', 'no'),
  'DELETE /api/attachments/:id': row('member', 'own', 'no'),
  'GET /api/activity': row('viewer', 'yes', 'no'),
  'POST /api/session': row('anyone', 'no', 'no'),
  'DELETE /api/session': row('signed in', 'no', 'no'),
  'POST /api/team-mode': row('no', 'no', 'no'),
  'POST /api/links/look': row('anyone', 'no', 'no'),
  'POST /api/links/accept': row('anyone', 'no', 'no'),
  'PATCH /api/me': row('signed in', 'no', 'no'),
  'GET /api/teams': row('signed in', 'no', 'no'),
  'PATCH /api/teams/:id': row('admin', 'no', 'no'),
  'GET /api/teams/:id/members': row('viewer', 'no', 'no'),
  'PATCH /api/teams/:id/members/:user': row('admin', 'no', 'no'),
  'DELETE /api/teams/:id/members/:user': row('viewer', 'no', 'no'),
  'POST /api/teams/:id/members/:user/reset': row('admin', 'no', 'no'),
  'GET /api/teams/:id/invites': row('admin', 'no', 'no'),
  'POST /api/teams/:id/invites': row('admin', 'no', 'no'),
  'DELETE /api/teams/:id/invites/:invite': row('admin', 'no', 'no'),
  'GET /api/teams/:id/log': row('admin', 'no', 'no'),
  'GET /api/teams/:id/tokens': row('member', 'no', 'no'),
  'POST /api/teams/:id/tokens': row('member', 'no', 'no'),
  'POST /api/tokens/:id/replace': row('member', 'no', 'no'),
  'PATCH /api/tokens/:id': row('member', 'no', 'no'),
  'DELETE /api/tokens/:id': row('member', 'no', 'no'),
};

// /mcp takes agent tokens only.
const tool = (agent) => row('no', agent, 'no');
export const TOOLS = {
  list_projects: tool('yes'),
  create_project: tool('no'),
  import_tasks: tool('yes'),
  export_markdown: tool('yes'),
  get_board: tool('yes'),
  list_tasks: tool('yes'),
  get_task: tool('yes'),
  create_task: tool('yes'),
  create_tasks: tool('yes'),
  update_task: tool('yes'),
  move_task: tool('own'),
  claim_task: tool('yes'),
  claim_next_task: tool('yes'),
  release_task: tool('own'),
  heartbeat: tool('own'),
  recheck_context: tool('own'),
  check_criteria: tool('own'),
  submit_for_review: tool('own'),
  ask_director: tool('own'),
  list_decisions: tool('yes'),
  get_decision: tool('yes'),
  get_review_queue: tool('yes'),
  review_task: tool('hands-off'),
  claim_review: tool('hands-off'),
  check_prerequisites: tool('hands-off'),
  answer_question: tool('hands-off'),
  create_decision: tool('hands-off'),
  loop_status: tool('yes'),
  loop_start: tool('hands-off'),
  loop_update: tool('hands-off'),
  loop_swap_agent: tool('hands-off'),
  loop_next_turn: tool('yes'),
  loop_complete: tool('yes'),
  get_lead: tool('yes'),
  update_brief: tool('yes'),
  add_finding: tool('yes'),
  lead_answer: tool('own'),
  get_attachment: tool('yes'),
  list_epics: tool('yes'),
  create_epic: tool('yes'),
  get_plan: tool('yes'),
  list_sprints: tool('yes'),
  create_sprint: tool('yes'),
  update_sprint: tool('yes'),
  list_milestones: tool('yes'),
  get_milestone: tool('yes'),
  create_milestone: tool('yes'),
  update_milestone: tool('yes'),
  add_comment: tool('yes'),
  list_activity: tool('yes'),
};

const MESSAGES = {
  admin: "Only the team's admins can do that",
  member: 'Viewers can look at everything and change nothing. An admin can make you a member',
};
export const enough = (role, needed) => LEVELS.indexOf(role) >= LEVELS.indexOf(needed);

// Throws when the code and the table don't have the same names.
export function assertComplete(what, table, names) {
  const missing = names.filter((n) => !Object.hasOwn(table, n));
  const extra = Object.keys(table).filter((n) => !names.includes(n));
  if (missing.length) throw new Error(`Say in src/access.js (and docs/design/teams.md) who may use the ${what} ${missing.join(', ')}`);
  if (extra.length) throw new Error(`src/access.js has rows for the ${what} ${extra.join(', ')}, which don't exist`);
}

export class Access {
  constructor(kanban) {
    this.kanban = kanban;
  }

  // Whether anything is off limits: not on a personal board, and not for what the board does by itself.
  get limited() {
    return Boolean(currentRequest()?.team);
  }

  // What someone is in a team: a role, 'agent', 'runner', or null when they aren't in it.
  roleIn(teamId, caller = currentRequest()?.caller) {
    if (!caller || teamId === null) return null;
    if (caller.kind !== 'person') return caller.team_id === teamId ? caller.kind : null;
    return this.kanban.teams.roleOf(teamId, caller.user.id);
  }

  door(rule, caller) {
    if (caller?.kind === 'runner') {
      if (rule.runner !== 'no') return;
      throw new ApiError(403, "A runner's token is only for taking jobs and reading code");
    }
    if (caller?.kind === 'agent') {
      if (rule.agent !== 'no') return;
    } else {
      if (rule.person === 'anyone') return;
      if (!caller) throw new ApiError(401, 'Sign in first');
      if (rule.person === 'signed in') return;
      if (rule.person !== 'no') {
        const roles = this.kanban.teams.of(caller.user.id).map((t) => t.role);
        if (!roles.length) throw new ApiError(403, "You're not in a team. Ask an admin for an invite");
        if (roles.some((role) => enough(role, rule.person))) return;
        throw new ApiError(403, MESSAGES[rule.person]);
      }
    }
    if (rule.person !== 'no') throw new ApiError(403, 'Only people can do that, not agents');
    if (rule.agent !== 'no') throw new ApiError(403, 'Only agents can do that');
    if (rule.runner !== 'no') throw new ApiError(403, 'Only runners can do that. Make a token for one in Team settings, under Machines');
    throw new ApiError(409, 'This is a team board already'); // Only turning on team mode is for nobody.
  }

  // Whether the caller is in the team this project belongs to.
  sees(projectId) {
    return !this.limited || this.roleIn(this.teamOf(projectId).team_id) !== null;
  }

  teamOf(projectId) {
    return this.kanban.q('SELECT key, team_id FROM projects WHERE id = ?').get(projectId);
  }

  // Every lookup of something in a project asks this before it hands it out. False when the project is another team's: the
  // lookup then answers as if it didn't exist. Throws when the caller is in the team and still may not do this there.
  admits(projectId) {
    if (!this.limited) return true;
    const { rule } = currentRequest();
    if (!rule) throw new Error('A request reached a project without a rule from src/access.js');
    const project = this.teamOf(projectId);
    const role = this.roleIn(project.team_id);
    if (role === null) return false;
    if (role === 'runner') {
      if (rule.runner === 'no') throw new ApiError(403, "A runner's token is only for taking jobs and reading code");
    } else if (role === 'agent') {
      if (rule.agent === 'no') throw new ApiError(403, 'Only people can do that, not agents');
      if (rule.agent === 'hands-off' && !this.kanban.settingsFor(projectId).hands_off) {
        throw new ApiError(403, `Only people can do that in ${project.key}. Agents may in hands-off projects, and ${project.key} isn't one`);
      }
    } else if (!enough(role, rule.person)) throw new ApiError(403, MESSAGES[rule.person] ?? 'Only agents can do that');
    return true;
  }

  // For rules that depend on what is sent rather than on the route.
  isAdmin(teamId) {
    return !this.limited || this.roleIn(teamId) === 'admin';
  }

  // Limits a list to the caller's teams, in SQL. column holds a team's id.
  within(column) {
    if (!this.limited) return '1 = 1';
    const { caller } = currentRequest();
    const ids = !caller ? [] : caller.kind !== 'person' ? [caller.team_id] : this.kanban.teams.of(caller.user.id).map((t) => t.id);
    return `${column} IN (${ids.map(Number).join(', ')})`;
  }

  // The team someone's new project goes to: the one asked for, or the only one it can be.
  teamForNewProject(asked) {
    const mine = this.kanban.teams.of(currentRequest().caller.user.id);
    if (asked !== undefined && asked !== null && asked !== '') {
      const team = mine.find((t) => t.id === Number(asked));
      if (!team) throw new ApiError(404, `Team not found: ${asked}`);
      if (team.role !== 'admin') throw new ApiError(403, MESSAGES.admin);
      return team.id;
    }
    const admin = mine.filter((t) => t.role === 'admin');
    if (admin.length > 1) throw new ApiError(400, `Say which team the project is for (team): ${admin.map((t) => `${t.id} is ${t.name}`).join(', ')}`, { field: 'team' });
    return admin[0].id;
  }
}
