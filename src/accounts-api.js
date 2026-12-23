// The routes for signing in, teams and people. Thin, like api.js: the rules are in accounts.js and teams.js.
import { ApiError } from './validate.js';
import { BROWSER_MAX_MS, SESSION_MAX_MS } from './accounts.js';
import { enough } from './access.js';

export const cookieName = (boardId) => `kanban_session_${boardId}`;
// Says whose browser this is, for the limit on wrong passwords. Only sent where people sign in.
const browserCookie = (cookie) => cookie.replace('_session_', '_browser_');
const BROWSER_PATH = '/api/session';

export function readCookie(header, name) {
  for (const part of String(header ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return null;
}

// backup(): makes one before team mode changes the board.
// apiKey: the personal board's, if it has one. isApiKey(ctx, sent): whether that is it.
export function registerAccounts(router, accounts, { cookie, backup, apiKey = '', isApiKey = () => false }) {
  const { teams, tokens } = accounts;
  const setCookie = (ctx, value, { name = cookie, path = '/', life = SESSION_MAX_MS } = {}) => {
    const parts = [`${name}=${value ?? ''}`, `Path=${path}`, 'HttpOnly', 'SameSite=Strict', `Max-Age=${value ? Math.floor(life / 1000) : 0}`];
    if (ctx.secure) parts.push('Secure');
    ctx.responseHeaders['set-cookie'] = [...(ctx.responseHeaders['set-cookie'] ?? []), parts.join('; ')];
  };
  const browser = browserCookie(cookie);
  const browserIn = (ctx) => readCookie(ctx.headers.cookie, browser);
  const signedIn = (ctx, { user, secret }) => {
    if (secret) {
      setCookie(ctx, secret);
      setCookie(ctx, accounts.browserValue(user.id, browserIn(ctx)), { name: browser, path: BROWSER_PATH, life: BROWSER_MAX_MS });
    }
    return { user: { ...user, teams: teams.of(user.id) } };
  };
  const person = (ctx) => {
    if (['agent', 'runner'].includes(ctx.caller?.kind)) throw new ApiError(403, `Only people can do that, not ${ctx.caller.kind}s`);
    if (ctx.caller?.kind !== 'person') throw new ApiError(teams.mode() === 'team' ? 401 : 409, teams.mode() === 'team' ? 'Sign in first' : 'This is a personal board: it has no accounts');
    return ctx.caller;
  };
  // The door let them in for their role in some team (access.js); this is about the team asked for. Another team's id gets the
  // same answer as one that doesn't exist.
  const inTeam = (ctx, needed = ctx.rule.person) => {
    const me = person(ctx);
    const id = Number(ctx.params.id);
    const role = teams.roleOf(id, me.user.id);
    if (!role) throw new ApiError(404, `Team not found: ${ctx.params.id}`);
    if (!enough(role, needed)) throw new ApiError(403, needed === 'admin' ? "Only the team's admins can do that" : "Viewers don't have agents or machines");
    return { id, by: me.user.id, role };
  };
  // Links are put together by the page, which knows the address people reach the board at.
  const created = (ctx, value) => {
    ctx.status = 201;
    return value;
  };

  router.post('/api/session', async (ctx) => {
    if (ctx.body.api_key === undefined) return created(ctx, signedIn(ctx, await accounts.signIn(ctx.body, { address: ctx.address, browser: browserIn(ctx) })));
    setCookie(ctx, accounts.openKeySession(() => isApiKey(ctx, ctx.body.api_key), apiKey));
    return created(ctx, { api_key: 'accepted' });
  });
  router.delete('/api/session', (ctx) => {
    const session = ctx.keySession ?? person(ctx).session;
    accounts.signOut(session);
    setCookie(ctx, null);
    return { signed_out: true };
  });
  router.post('/api/team-mode', async (ctx) => {
    if (teams.mode() === 'team') throw new ApiError(409, 'Team mode is already on');
    if (ctx.role !== 'director') throw new ApiError(403, 'Only the Director can turn on team mode');
    return created(ctx, signedIn(ctx, await accounts.turnOn(ctx.body, { backup })));
  });
  router.post('/api/links/look', (ctx) => accounts.look(ctx.body.secret));
  router.post('/api/links/accept', async (ctx) => created(ctx, signedIn(ctx, await accounts.accept(ctx.body, ctx.caller && person(ctx), { backup }))));
  router.patch('/api/me', (ctx) => accounts.updateMe(person(ctx), ctx.body));

  router.get('/api/teams', (ctx) => teams.of(person(ctx).user.id).map(({ id, role }) => ({ ...teams.get(id), role })));
  router.patch('/api/teams/:id', (ctx) => teams.rename(inTeam(ctx).id, ctx.body));
  router.get('/api/teams/:id/members', (ctx) => teams.members(inTeam(ctx).id));
  router.patch('/api/teams/:id/members/:user', (ctx) => {
    const { id, by } = inTeam(ctx);
    return accounts.setRole(id, ctx.params.user, ctx.body.role, by);
  });
  router.delete('/api/teams/:id/members/:user', (ctx) => {
    const { id, by } = inTeam(ctx, Number(ctx.params.user) === ctx.caller?.user.id ? 'viewer' : 'admin');
    return accounts.removeMember(id, ctx.params.user, by);
  });
  router.post('/api/teams/:id/members/:user/reset', (ctx) => {
    const { id, by } = inTeam(ctx);
    return created(ctx, accounts.resetLink(id, ctx.params.user, by));
  });
  router.get('/api/teams/:id/invites', (ctx) => accounts.invites(inTeam(ctx).id));
  router.post('/api/teams/:id/invites', (ctx) => {
    const { id, by } = inTeam(ctx);
    return created(ctx, accounts.invite(id, ctx.body, by));
  });
  router.delete('/api/teams/:id/invites/:invite', (ctx) => {
    const { id, by } = inTeam(ctx);
    return accounts.cancelInvite(id, ctx.params.invite, by);
  });

  // A member sees and manages their own agents' tokens, an admin everyone's. Replacing one is always its owner's: whoever
  // replaces a token gets the new secret, and could act as that agent.
  const ofToken = (ctx, { own = false } = {}) => {
    const row = tokens.row(ctx.params.id);
    const me = person(ctx);
    const role = teams.roleOf(row.team_id, me.user.id);
    if (!role) throw new ApiError(404, `Token not found: ${ctx.params.id}`);
    if (row.owner_id !== me.user.id && (own || role !== 'admin')) throw new ApiError(403, own ? `Only ${row.owner ?? 'its owner'} can replace this token. You can revoke it` : `This token is ${row.owner ?? 'someone else'}'s: only they or an admin can change it`);
    return { id: row.id, by: me.user.id, role };
  };
  router.get('/api/teams/:id/tokens', (ctx) => {
    const { id, by, role } = inTeam(ctx);
    return { tokens: tokens.list(id, { owner: role === 'admin' ? null : by }), ...(role === 'admin' && { names_without_token: tokens.namesWithoutToken(id) }) };
  });
  router.post('/api/teams/:id/tokens', (ctx) => {
    const { id, by } = inTeam(ctx);
    return created(ctx, tokens.create(id, ctx.body, by));
  });
  router.post('/api/tokens/:id/replace', (ctx) => {
    const { id, by } = ofToken(ctx, { own: true });
    return tokens.replace(id, by);
  });
  router.patch('/api/tokens/:id', (ctx) => {
    const { id, by, role } = ofToken(ctx);
    if (ctx.body.request_limit !== undefined && role !== 'admin') throw new ApiError(403, "Only the team's admins can change a token's request limit");
    return tokens.update(id, ctx.body, by);
  });
  router.delete('/api/tokens/:id', (ctx) => {
    const { id, by } = ofToken(ctx);
    return tokens.revoke(id, by);
  });
  router.get('/api/teams/:id/log', (ctx) => accounts.history(inTeam(ctx).id));
}
