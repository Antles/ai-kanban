// The routes for signing in, teams and people. Thin, like api.js: the rules are in accounts.js and teams.js.
import { ApiError } from './validate.js';
import { SESSION_MAX_MS } from './accounts.js';

export const cookieName = (boardId) => `kanban_session_${boardId}`;

export function readCookie(header, name) {
  for (const part of String(header ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return null;
}

// backup(): makes one before team mode changes the board.
export function registerAccounts(router, accounts, { cookie, backup }) {
  const { teams } = accounts;
  const setCookie = (ctx, value) => {
    const parts = [`${cookie}=${value ?? ''}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${value ? Math.floor(SESSION_MAX_MS / 1000) : 0}`];
    if (ctx.secure) parts.push('Secure');
    ctx.responseHeaders['set-cookie'] = parts.join('; ');
  };
  const signedIn = (ctx, { user, secret }) => {
    if (secret) setCookie(ctx, secret);
    return { user: { ...user, teams: teams.of(user.id) } };
  };
  const person = (ctx) => {
    if (ctx.caller?.kind !== 'person') throw new ApiError(teams.mode() === 'team' ? 401 : 409, teams.mode() === 'team' ? 'Sign in first' : 'This is a personal board: it has no accounts');
    return ctx.caller;
  };
  // Another team's id gets the same answer as one that doesn't exist.
  const inTeam = (ctx, { admin = false } = {}) => {
    const me = person(ctx);
    const id = Number(ctx.params.id);
    const role = teams.roleOf(id, me.user.id);
    if (!role) throw new ApiError(404, `Team not found: ${ctx.params.id}`);
    if (admin && role !== 'admin') throw new ApiError(403, "Only the team's admins can do that");
    return { id, by: me.user.id, role };
  };
  // Links are put together by the page, which knows the address people reach the board at.
  const created = (ctx, value) => {
    ctx.status = 201;
    return value;
  };

  router.post('/api/session', async (ctx) => created(ctx, signedIn(ctx, await accounts.signIn(ctx.body))));
  router.delete('/api/session', (ctx) => {
    accounts.signOut(person(ctx).session);
    setCookie(ctx, null);
    return { signed_out: true };
  });
  router.post('/api/team-mode', async (ctx) => {
    if (teams.mode() === 'team') throw new ApiError(409, 'Team mode is already on');
    if (ctx.role !== 'director') throw new ApiError(403, 'Only the Director can turn on team mode');
    return created(ctx, signedIn(ctx, await accounts.turnOn(ctx.body, { backup })));
  });
  router.post('/api/links/look', (ctx) => accounts.look(ctx.body.secret));
  router.post('/api/links/accept', async (ctx) => created(ctx, signedIn(ctx, await accounts.accept(ctx.body, ctx.caller, { backup }))));
  router.patch('/api/me', (ctx) => accounts.updateMe(person(ctx), ctx.body));

  router.get('/api/teams', (ctx) => teams.of(person(ctx).user.id).map(({ id, role }) => ({ ...teams.get(id), role })));
  router.patch('/api/teams/:id', (ctx) => teams.rename(inTeam(ctx, { admin: true }).id, ctx.body));
  router.get('/api/teams/:id/members', (ctx) => teams.members(inTeam(ctx).id));
  router.patch('/api/teams/:id/members/:user', (ctx) => {
    const { id, by } = inTeam(ctx, { admin: true });
    return accounts.setRole(id, ctx.params.user, ctx.body.role, by);
  });
  router.delete('/api/teams/:id/members/:user', (ctx) => {
    const { id, by } = inTeam(ctx, { admin: Number(ctx.params.user) !== ctx.caller?.user.id });
    return accounts.removeMember(id, ctx.params.user, by);
  });
  router.post('/api/teams/:id/members/:user/reset', (ctx) => {
    const { id, by } = inTeam(ctx, { admin: true });
    return created(ctx, accounts.resetLink(id, ctx.params.user, by));
  });
  router.get('/api/teams/:id/invites', (ctx) => accounts.invites(inTeam(ctx, { admin: true }).id));
  router.post('/api/teams/:id/invites', (ctx) => {
    const { id, by } = inTeam(ctx, { admin: true });
    return created(ctx, accounts.invite(id, ctx.body, by));
  });
  router.delete('/api/teams/:id/invites/:invite', (ctx) => {
    const { id, by } = inTeam(ctx, { admin: true });
    return accounts.cancelInvite(id, ctx.params.invite, by);
  });
  router.get('/api/teams/:id/log', (ctx) => accounts.history(inTeam(ctx, { admin: true }).id));
}
