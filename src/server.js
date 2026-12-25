import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BoardError, openBoard } from './upgrade.js';
import { Accounts, sameSecret } from './accounts.js';
import { cookieName, readCookie, registerAccounts } from './accounts-api.js';
import { OpenRequests, withRequest } from './caller.js';
import { KeyLimit, LONG_KEY, SignInLimit, addressGroup, callerAddress, clientAddress, parseProxies } from './limits.js';
import { ROUTES, TOOLS, assertComplete } from './access.js';
import { actingAs } from './tokens.js';
import { Kanban, ApiError, MAX_ATTACHMENT_BYTES } from './service.js';
import { EventHub } from './events.js';
import { registerApi } from './api.js';
import { handleMcp, toolNames } from './mcp.js';
import { buildOpenApi } from './openapi.js';
import { verifySignature } from './runner-auth.js';
import { Backups } from './backups.js';
import { createHttps, readCertificate } from './tls.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const GUIDE_PATH = path.join(ROOT, 'docs', 'agent-guide.md');
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const PUBLIC_API_PATHS = new Set(['/api/health', '/api/guide', '/api/openapi.json']);
// A link's secret is a credential of its own. The operator's setup link has to work before the board has any other.
const LINK_PATHS = new Set(['/api/links/look', '/api/links/accept']);
const IN_ADDRESS = "This board doesn't take keys in web addresses, because those end up in logs and in the browser's history";
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
};
// Friendly URLs for static pages.
const PAGES = { '/': 'index.html', '/capture': 'capture.html' };

class Router {
  constructor() {
    this.routes = [];
    for (const method of ['get', 'post', 'patch', 'delete']) {
      this[method] = (pattern, handler, options) => this.add(method.toUpperCase(), pattern, handler, options);
    }
  }

  // options.raw: pass the request body through as a Buffer (ctx.raw) instead of parsing JSON. options.maxBody: its size limit.
  add(method, pattern, handler, { raw = false, maxBody = raw ? MAX_ATTACHMENT_BYTES : MAX_BODY_BYTES } = {}) {
    const keys = [];
    const source = pattern.replace(/:(\w+)/g, (_, key) => {
      keys.push(key);
      return '([^/]+)';
    });
    this.routes.push({ name: `${method} ${pattern}`, method, re: new RegExp(`^${source}/?$`), keys, handler, raw, maxBody });
  }

  match(method, pathname) {
    const allowed = [];
    for (const route of this.routes) {
      const m = route.re.exec(pathname);
      if (!m) continue;
      if (route.method !== method) {
        allowed.push(route.method);
        continue;
      }
      const params = Object.fromEntries(route.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
      return { name: route.name, handler: route.handler, params, raw: route.raw, maxBody: route.maxBody };
    }
    return { allowed };
  }
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

// Another process held the database for longer than its busy_timeout.
const SQLITE_BUSY = 5;

function sendError(res, err) {
  if (res.headersSent) return res.end();
  if (err.extra?.retry_after_seconds) res.setHeader('retry-after', String(err.extra.retry_after_seconds));
  if (err instanceof ApiError) return sendJson(res, err.status, { error: err.message, ...err.extra });
  if (err.errcode === SQLITE_BUSY) {
    res.setHeader('retry-after', '5');
    return sendJson(res, 503, { error: 'The board is busy, likely because a backup is being restored. Nothing was saved; try again in a few seconds.' });
  }
  console.error(err);
  sendJson(res, 500, { error: 'Internal server error' });
}

const OPEN_TO_NETWORK = "This board has no sign-in yet, so it answers only on the machine it runs on. Turn on team mode there with: docker compose exec kanban node src/admin.js team-mode (without Docker: npm run admin -- team-mode). Then open the link it prints.";
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const hostname = (host) => String(host ?? '').replace(/:\d+$/, '').toLowerCase();

// Web pages on other sites must not drive the board from a visitor's browser: the API sends no CORS
// headers, a request whose Origin isn't this host is refused, and without an API key only loopback
// Host names are served, so a DNS-rebinding page (Host: evil.example) can't reach an open board.
// Agents and MCP clients send no Origin and are unaffected. `closed`: every request needs a credential anyway (an
// API key, or a team board's), so the board may be reached by any name.
function checkCaller(req, closed) {
  const hosts = [req.headers.host, req.headers['x-forwarded-host']].filter(Boolean);
  const { origin } = req.headers;
  if (origin !== undefined) {
    let host = null;
    try {
      host = new URL(origin).host;
    } catch {
      /* "null" or garbage: refused below */
    }
    if (!host || !hosts.includes(host)) throw new ApiError(403, `Cross-origin requests are refused (Origin ${origin})`);
  }
  if (!closed && !LOOPBACK.has(hostname(req.headers.host))) {
    throw new ApiError(
      403,
      `This board has no API key, so it only answers on localhost. Turn on team mode, or set API_KEY (KANBAN_API_KEY with Docker), to reach it as ${hostname(req.headers.host) || 'this host'}.`,
    );
  }
}

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new ApiError(413, 'Request body too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readText(req, limit = MAX_BODY_BYTES) {
  return (await readBody(req, limit)).toString('utf8');
}

function parseJson(raw) {
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new ApiError(400, 'Request body must be valid JSON');
  }
}

const readJson = async (req) => parseJson(await readText(req));

function baseUrl(req) {
  const proto = req.headers['x-forwarded-proto'] ?? (req.socket.encrypted ? 'https' : 'http');
  return `${proto}://${req.headers['x-forwarded-host'] ?? req.headers.host ?? 'localhost'}`;
}

// Whether the person's browser reached the board over HTTPS: its own, or that of a proxy in front of it.
const isHttps = (req) => Boolean(req.socket.encrypted) || String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim() === 'https';

function resolveActor(req, body, url) {
  const raw = req.headers['x-agent'] ?? body?.actor ?? url.searchParams.get('actor') ?? 'anonymous';
  return String(raw).trim().slice(0, 64) || 'anonymous';
}

// Only the human may tick Director-owned items, answer questions and tick prerequisites.
// With a Director key configured, the role takes that key (X-Director-Key, sent by the board UI);
// without one the board runs open and "X-Role: director" is enough. Agents (and every MCP call)
// act as "agent". isKey(sent): whether that is the Director key.
function resolveRole(req, directorKey, isKey) {
  if (directorKey) {
    const sent = req.headers['x-director-key'];
    return typeof sent === 'string' && sent && isKey(sent) ? 'director' : 'agent';
  }
  return String(req.headers['x-role'] ?? '').trim().toLowerCase() === 'director' ? 'director' : 'agent';
}


const AGENTS_NEED_TOKENS = 'This is a team board: /mcp takes agent tokens only. Send "Authorization: Bearer kba_...", from the person who runs you';

// A key that worked before team mode deserves a better answer than "sign in".
function signInMessage(req, url) {
  const key = req.headers.authorization || req.headers['x-api-key'] || url.searchParams.has('api_key') || req.headers['x-director-key'];
  return key ? 'This is a team board now, so API keys and Director keys no longer work. People sign in; agents send their token' : 'Sign in first';
}

// Aborts when the client hangs up before its answer, so a long poll never hands work to someone who left.
function clientGone(res) {
  const gone = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) gone.abort();
  });
  return gone.signal;
}

// Only the host runner may take jobs and report results: they are the proof everything else trusts. With a
// runner key each request must be signed with it; without one the board runs open and X-Role: runner is
// enough, so its results are marked unsigned.
function resolveRunner(req, runnerKey, pathname, body) {
  if (!runnerKey) {
    return String(req.headers['x-role'] ?? '').trim().toLowerCase() === 'runner' ? { signed: false, signature: null } : null;
  }
  const signature = req.headers['x-runner-signature'];
  const ok = verifySignature(runnerKey, { method: req.method, path: pathname, timestamp: req.headers['x-runner-timestamp'], signature, body });
  return ok ? { signed: true, signature } : null;
}

// On a team board a runner is its token, which only the runner has, so what it reports counts as signed.
const tokenRunner = (caller) => (caller?.kind === 'runner' ? { signed: true, signature: null, token: caller.token_id } : null);

function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new ApiError(405, 'Method not allowed');
  const rel = PAGES[pathname] ?? decodeURIComponent(pathname).replace(/^\/+/, '');
  const file = path.resolve(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    throw new ApiError(404, 'Not found');
  }
  res.writeHead(200, {
    'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
    'cache-control': 'no-cache',
  });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}

// How often to look for changes made to the database from outside this process (a restore, by src/admin.js).
const OUTSIDE_CHANGE_MS = 1000;

function readProxies(value) {
  try {
    return parseProxies(value);
  } catch (err) {
    throw new BoardError(`KANBAN_TRUSTED_PROXIES (TRUSTED_PROXIES without Docker) is not right: ${err.message}. The board doesn't start with it, because limits on wrong passwords depend on it.`);
  }
}

// backups: {dir, everyHours, keep} (see src/backups.js); without it, or in memory, none are made.
// trustedProxies: the addresses of the proxies in front of the board, whose X-Forwarded-For is believed (src/limits.js).
// tls: {cert, key}, two files. With them, app.secureServer answers the same requests over HTTPS (src/tls.js).
export function createApp({ dbPath = ':memory:', apiKey = '', directorKey = '', runnerKey = '', trustedProxies = '', tls = null, backups: backupOptions = null, log = () => {} } = {}) {
  const proxies = readProxies(trustedProxies);
  const secure = Boolean(tls?.cert || tls?.key);
  if (secure) readCertificate(tls); // a wrong one stops the start before the database is touched
  const closing = new AbortController();
  const goneSignal = (res) => AbortSignal.any([closing.signal, clientGone(res)]);
  const db = openBoard(dbPath, { dir: backupOptions?.dir, keep: backupOptions?.keep, log });
  const hub = new EventHub();
  const kanban = new Kanban(db, {
    onChange: (event, team) => hub.publish(event, team),
    waitForChange: (project, timeoutMs, signal) => hub.waitForChange(project, timeoutMs, signal),
  });
  kanban.begin();
  kanban.updates.log = log;
  // Another program can hold the database for a while. That is no reason for the board to stop.
  const closeDays = () => {
    try {
      kanban.updates.tick();
    } catch (err) {
      log(`The daily updates can't be made now, and are tried again in a minute: ${err.message}`);
    }
  };
  closeDays();
  const updates = setInterval(closeDays, 60_000).unref();
  const unjoined = setInterval(() => {
    try {
      kanban.pauseUnjoined();
    } catch (err) {
      log(`Loops that no agent joined can't be paused now, and are looked at again in a minute: ${err.message}`);
    }
  }, 60_000).unref();
  const onFile = dbPath !== ':memory:';
  const backups =
    onFile && backupOptions ? new Backups({ ...backupOptions, dbPath, log, onChange: () => hub.publish({ type: 'board.backup', project: null }) }) : null;
  // SQLite's own counter of commits by other connections. The board's pages reload when it moves.
  const dataVersion = db.prepare('PRAGMA data_version');
  let seenVersion = dataVersion.get().data_version;
  const outside =
    onFile &&
    setInterval(() => {
      const { data_version: version } = dataVersion.get();
      if (version === seenVersion) return;
      seenVersion = version;
      hub.publish({ type: 'board.replaced', project: null });
      // A restore can bring back another mode, and it ends every session. Pages connect again if they still may.
      hub.closeAll();
      open.endStale();
    }, OUTSIDE_CHANGE_MS).unref();
  const guideTemplate = fs.readFileSync(GUIDE_PATH, 'utf8');
  const guide = (base) => guideTemplate.replaceAll('{{BASE_URL}}', base);
  const router = new Router();
  registerApi(router, kanban, { guide, openapi: buildOpenApi, directorLocked: Boolean(directorKey), backups });
  const open = new OpenRequests();
  const signIns = new SignInLimit({ log });
  const keys = new KeyLimit({ log });
  kanban.tokens.requests.log = log;
  const accounts = new Accounts(kanban, { limit: signIns, onSessionEnd: (session) => open.end((key) => key === session), onTeamMode: () => open.end(() => true) });
  kanban.tokens.onEnd = (token) => open.end((key) => key === token);
  const cookie = cookieName(kanban.teams.boardId());
  registerAccounts(router, accounts, {
    cookie,
    apiKey,
    isApiKey: (ctx, sent) => isKey('API key', apiKey, sent, ctx.address),
    backup: async () => {
      try {
        await backups?.run('before-team-mode');
      } catch (err) {
        throw new ApiError(500, `Team mode needs a backup first, and it failed: ${err.message}. Nothing was changed`);
      }
    },
  });
  // Restoring a backup can change the mode, so it is asked each time.
  const isTeam = () => kanban.teams.mode() === 'team';

  // The address wrong passwords and keys are counted for.
  let toldProxy = false;
  // HTTPS and a proxy are for other machines. A program there can say it is calling "localhost", so the name it gives doesn't count.
  const fromNetwork = (req) => {
    const caller = callerAddress(req);
    return Boolean(req.socket.encrypted) || (caller !== 'unknown' && proxies.has(caller));
  };
  const addressOf = (req) => {
    if (!proxies.any && !toldProxy && req.headers['x-forwarded-for'] !== undefined) {
      toldProxy = true;
      log(`A request came with an X-Forwarded-For header from ${req.socket.remoteAddress}. If that is your own proxy, put its address in KANBAN_TRUSTED_PROXIES (README, "Behind a proxy"). Until then everyone behind it counts as one address for the limit on wrong passwords.`);
    }
    return addressGroup(clientAddress(req, proxies));
  };
  const isKey = (kind, key, sent, address) => keys.check(kind, key, sent, address, () => sameSecret(sent, key));
  for (const [name, key] of [['KANBAN_API_KEY', apiKey], ['KANBAN_DIRECTOR_KEY', directorKey], ['KANBAN_RUNNER_KEY', runnerKey]]) {
    if (key && key.length < LONG_KEY && !isTeam()) log(`Warning: ${name} has fewer than ${LONG_KEY} characters, so it can be guessed. A long random one can't: openssl rand -hex 32`);
  }

  // Whether a request to a personal board knows its API key: {} when it does, with the session if a cookie says so. Null when not.
  let warned = false;
  // is: how a key is compared. The door counts wrong ones; asking again later doesn't.
  const authorized = (req, url, is = (sent) => sameSecret(sent, apiKey)) => {
    if (!apiKey) return {};
    const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1];
    // The cookie first: no wrong key, of whoever shares the address, keeps out a browser that has traded the right one.
    const session = accounts.keySession(readCookie(req.headers.cookie, cookie), apiKey);
    if (session) return { session };
    if ([bearer, req.headers['x-api-key']].some((key) => key !== undefined && is(key))) return {};
    // As before 1.0, for the scripts and bookmarks that still do it.
    if (!url.searchParams.has('api_key') || !is(url.searchParams.get('api_key'))) return null;
    if (!warned) log(`Warning: a request to ${url.pathname} had the API key in its address (?api_key=), where logs and browsers keep it. Send "Authorization: Bearer <key>" instead: a later version will stop accepting this.`);
    warned = true;
    return {};
  };

  // Who is asking on a team board: an agent by its token, or a person by their sign-in. A token that doesn't work is an
  // error, never a reason to try something else the request carries.
  const callerOf = (req) => {
    const token = /^Bearer\s+(kb[ar]_\S+)\s*$/i.exec(req.headers.authorization ?? '')?.[1];
    return token ? kanban.tokens.callerFor(token) : accounts.callerFor(readCookie(req.headers.cookie, cookie));
  };

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const { pathname } = url;
    const isApi = pathname.startsWith('/api/') || pathname === '/mcp';

    const team = isApi && isTeam();
    if (isApi) {
      // Before anybody can sign in, whoever sets up a server can still try its name (the health check tells nothing but the version) and
      // open the link that turns team mode on.
      const closed = apiKey || team || LINK_PATHS.has(pathname) || pathname === '/api/health';
      // Not a refusal: a runner waits for this to pass, as it does when a backup is about to be put into a new board.
      if (!closed && fromNetwork(req)) throw new ApiError(503, OPEN_TO_NETWORK, { retry_after_seconds: 10 });
      checkCaller(req, closed);
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }
    if (pathname === '/llms.txt') {
      res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8' });
      return res.end(guide(baseUrl(req)));
    }
    if (!isApi) return serveStatic(req, res, pathname);

    const match = pathname === '/mcp' ? { name: 'POST /mcp' } : pathname === '/api/events' ? { name: 'GET /api/events' } : router.match(req.method, pathname);
    const rule = ROUTES[match.name];
    // On a team board the only names that count are the ones its credentials say.
    const caller = team && !PUBLIC_API_PATHS.has(pathname) ? callerOf(req) : null;
    const known = team ? null : authorized(req, url, PUBLIC_API_PATHS.has(pathname) ? undefined : (sent) => isKey('API key', apiKey, sent, addressOf(req)));
    if (caller?.token_id) kanban.tokens.count(caller);
    if (team) {
      if (url.searchParams.has('api_key')) throw new ApiError(401, `${IN_ADDRESS}. ${signInMessage(req, url)}`);
      if (pathname === '/mcp' && caller?.kind !== 'agent') throw new ApiError(401, AGENTS_NEED_TOKENS);
      if (!caller && rule?.person !== 'anyone') throw new ApiError(401, signInMessage(req, url));
      if (rule) kanban.access.door(rule, caller);
    } else if (!PUBLIC_API_PATHS.has(pathname) && !LINK_PATHS.has(pathname) && !known && !(pathname === '/api/session' && req.method === 'POST')) {
      throw new ApiError(401, 'Missing or invalid API key (send "Authorization: Bearer <key>")');
    }
    const alive = () => {
      try {
        return isTeam() === team && (!caller || callerOf(req)?.key === caller.key) && (!known || authorized(req, url)?.session === known.session);
      } catch {
        return false;
      }
    };
    const ticket = open.begin(caller?.key ?? known?.session ?? null, res, alive);
    const signal = AbortSignal.any([goneSignal(res), ticket.signal]);
    return withRequest({ team, caller, ticket, rule }, () => answer(req, res, url, { match, rule, team, caller, keySession: known?.session, ticket, signal }));
  }

  async function answer(req, res, url, { match, rule, team, caller, keySession, ticket, signal }) {
    const { pathname } = url;
    // Its credential ended while it waited.
    const assertOpen = () => {
      if (ticket.signal.aborted) throw new ApiError(401, caller && caller.kind !== 'person' ? `The token "${caller.name}" stopped working while this request waited` : 'This request was cut off: sign in, or send it again');
    };

    if (pathname === '/mcp') {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' });
        return res.end();
      }
      const body = await readJson(req);
      assertOpen();
      // The first call was counted at the door.
      if (team && Array.isArray(body) && body.length > 1) kanban.tokens.count(caller, body.length - 1);
      const [status, payload] = await handleMcp(body, kanban, team ? caller.name : resolveActor(req, null, url), {
        signal,
        ...(team && { nameFor: (sent) => actingAs(caller.name, sent) }),
      });
      assertOpen();
      if (payload === null) {
        res.writeHead(status);
        return res.end();
      }
      return sendJson(res, status, payload);
    }

    if (pathname === '/api/events') {
      const project = url.searchParams.get('project');
      if (team && project) kanban.projectRow(project);
      return hub.subscribe(req, res, project, { signal, alive: ticket.alive, ...(team && { sees: (id) => kanban.access.roleIn(id, caller) !== null }) });
    }

    if (!match.handler) {
      if (match.allowed.length) throw new ApiError(405, `Method not allowed. Use: ${match.allowed.join(', ')}`);
      throw new ApiError(404, `No route for ${req.method} ${pathname}. See ${baseUrl(req)}/api/guide`);
    }
    const raw = match.raw ? await readBody(req, match.maxBody) : undefined;
    const bodyText = !match.raw && ['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method) ? await readText(req, match.maxBody) : '';
    const body = parseJson(bodyText);
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw new ApiError(400, 'Request body must be a JSON object');
    }
    assertOpen();
    // On a team board a person is always themselves, whatever name the body gives, and an agent can only add a subagent's.
    if (caller?.kind === 'agent' && body.agent !== undefined) body.agent = actingAs(caller.name, body.agent);
    else if (team) delete body.agent;
    const ctx = {
      params: match.params,
      query: Object.fromEntries(url.searchParams),
      headers: req.headers,
      body,
      raw,
      rule,
      caller,
      keySession,
      actor: team ? (caller?.name ?? caller?.user.username ?? 'anonymous') : resolveActor(req, body, url),
      role: team ? personRole(caller) : resolveRole(req, directorKey, (sent) => isKey('Director key', directorKey, sent, addressOf(req))),
      runner: !pathname.startsWith('/api/runner/') ? null : team ? tokenRunner(caller) : resolveRunner(req, runnerKey, pathname, bodyText),
      secure: isHttps(req),
      address: addressOf(req),
      signal,
      baseUrl: baseUrl(req),
      status: 200,
      type: null,
      responseHeaders: {},
    };
    const result = await match.handler(ctx);
    assertOpen();
    if (ctx.type) {
      res.writeHead(ctx.status, { 'content-type': ctx.type, ...ctx.responseHeaders });
      return res.end(result);
    }
    for (const [name, value] of Object.entries(ctx.responseHeaders)) res.setHeader(name, value);
    return sendJson(res, ctx.status, result);
  }

  // A new route or tool is closed until access.js says who it is for.
  assertComplete('route', ROUTES, ['GET /api/events', 'POST /mcp', ...router.routes.map((r) => r.name)]);
  assertComplete('tool', TOOLS, toolNames());

  // Members and admins have the Director's powers, in the teams where they are that (access.js).
  const personRole = (caller) => (caller?.kind === 'person' && kanban.teams.of(caller.user.id).some((t) => t.role !== 'viewer') ? 'director' : 'agent');

  const onRequest = (req, res) => {
    handle(req, res).catch((err) => sendError(res, err));
  };
  const server = http.createServer(onRequest);
  const secureServer = secure && createHttps(tls, onRequest, { log });

  return {
    server,
    secureServer,
    kanban,
    backups,
    limits: { signIns, keys },
    close: async () => {
      clearInterval(outside);
      closing.abort();
      kanban.reads.stop();
      try {
        kanban.end();
      } catch (err) {
        // A full disk, or a database that is busy: the next start then goes by the last thing that was written.
        log(`Could not note when the board stopped: ${err.message}`);
      }
      clearInterval(updates);
      clearInterval(unjoined);
      hub.closeAll();
      await Promise.all([
        backups?.stop(),
        ...[server, secureServer].filter(Boolean).map((s) => new Promise((resolve) => {
          s.close(resolve);
          s.closeAllConnections();
        })),
      ]);
      db.close();
    },
  };
}
