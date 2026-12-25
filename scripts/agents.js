// The agent CLIs a loop can run, as data: how each is started, how it takes a prompt, what it prints when
// it's done, and how it says it's out of usage. Add your own (or change these) in agents.json; see
// agents.example.json.
//
// protocol says who talks to the board:
//   mcp    the agent does, through the kanban MCP server
//   text   the bridge does. The agent only gets a prompt and answers in text, so any CLI that can edit
//          files works, with nothing to set up (see scripts/text-protocol.js)
//
// limits says how to hold the CLI to what a turn of the project lead may touch (docs/design/lead.md, section 9): the args for a turn that
//   web          searches and opens web pages. No commands, no writing, nothing outside its folder, no MCP servers
//   read         reads its folder, and nothing else
//   run          runs commands in its folder, without any network. It can't read where logins are kept
//   run_local    the same, with servers of its own on this machine (only used when the board refuses calls without a key)
//   files        what else belongs in the folder for that: {path: text}
// A CLI without limits gets no turns of a lead, and one without web none that read the web.
//
// trust says how the CLI remembers which folders the user trusts (scripts/folder-trust.js). It asks about any other before it starts in a window.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TRUST_CHECKS } from './folder-trust.js';
import { withoutKeys } from '../src/keys.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const ROLES = ['plan', 'implement', 'review'];
const LIMITS = ['web', 'read', 'run'];

// Claude Code: --restricted ignores the settings, hooks and allowed commands of the user and of the project, and keeps the file tools inside the folder.
const claudeLimits = (tools, ...more) => [
  '-p', '{prompt}', '{model_args}', '--output-format', 'json', '--restricted', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
  '--permission-mode', 'default', '--no-session-persistence', '--tools', tools, ...more,
];
const claudeSandbox = (network) => ({
  sandbox: { enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false, failIfUnavailable: true, network: { allowedDomains: [], strictAllowlist: true, ...network }, filesystem: { denyRead: '{closed}' } },
});
// Codex: a permission profile for this run. The user's own config is left out, since a sandbox_mode in it would win.
const codexLimits = (...settings) => [
  'exec', '{model_args}', '{prompt}', '--json', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check',
  ...['apps', 'plugins', 'hooks', 'memories', 'multi_agent', 'computer_use', 'browser_use', 'image_generation'].flatMap((f) => ['--disable', f]),
  ...['default_permissions="lead"', ...settings].flatMap((s) => ['-c', s]),
];
const CODEX_READS = 'permissions.lead.filesystem={":root"="read","~"="deny",":tmpdir"="deny",":slash_tmp"="deny",":workspace_roots"={"."="read"}{programs_toml}}';
// Antigravity: the agent file decides which tools there are, and the settings of this run what they may touch.
const AGY_READS = 'read_file, list_dir, find_by_name, grep_search';
const agyAgent = (name, tools) => `---\nname: ${name}\ndescription: Answers one question of the project lead.\ntools: [${tools}]\nexcludeDefaultComponents: true\nmcpServers: []\n---\nYou answer one question. Work in the folder you are in.\n`;
const agyLimits = (name, { allow, deny = [], ...settings }, ...more) => [
  '--print', '{prompt}', '{model_args}', '--output-format', 'stream-json', '--add-dir', '{dir}', '--agent', name, '{log_args}', ...more, '--settings',
  { agentMode: '', permissions: { allow, deny: ['mcp(*)', 'execute_url(*)', 'download_url(*)', 'read_url(*)', 'read_file({home})', ...deny] }, ...settings },
];

// In a window Codex stops at "Update available" before anything else, when there is a newer one. This leaves that out for the one run.
export const CODEX_NO_UPDATE = ['-c', 'check_for_update_on_startup=false'];

// In args, {prompt} {model} {repo} {project} {agent} {board} and {mcp_config} are filled in, and
// {model_args} becomes the model_args when a model is set, or nothing. {codex_mcp} points Codex at the board
// for this run, whatever its own config says. interactive is for the side window,
// and only for "mcp" agents: a "text" agent runs there through the bridge.
export const BUILTIN_AGENTS = {
  claude: {
    label: 'Claude Code',
    agent: 'claude',
    provider: 'anthropic',
    bin: 'claude',
    protocol: 'mcp',
    headless: ['-p', '{prompt}', '{model_args}', '--output-format', 'json', '--permission-mode', 'auto', '--mcp-config', '{mcp_config}', '--allowedTools', 'mcp__kanban'],
    interactive: ['{model_args}', '--permission-mode', 'auto', '--mcp-config', '{mcp_config}', '--allowedTools', 'mcp__kanban', '--', '{prompt}'],
    model_args: ['--model', '{model}'],
    output: 'claude-json',
    trust: 'claude',
    signed_out: { ask: ['auth', 'status'], says: '"loggedIn":\\s*false', fix: 'run claude and sign in' },
    // Claude Code takes another model by itself when a plan doesn't have one of these.
    models: ['opus', 'sonnet', 'haiku', 'fable'],
    // A key or a cloud account pays per use. claude.ai and the token of `claude setup-token` are a subscription.
    pays: { ask: ['auth', 'status'], plan: '"authMethod":\\s*"(claude\\.ai|oauth_token)"', use: '"authMethod":\\s*"(api_key|third_party)"' },
    limits: {
      web: claudeLimits('WebSearch,WebFetch,Read,Grep,Glob', '--allowedTools', 'WebSearch', 'WebFetch'),
      read: claudeLimits('Read,Grep,Glob'),
      run: claudeLimits('Bash,Read,Grep,Glob', '--settings', claudeSandbox()),
      run_local: claudeLimits('Bash,Read,Grep,Glob', '--settings', claudeSandbox({ allowLocalBinding: true })),
    },
  },
  gemini: {
    label: 'Gemini (Antigravity)',
    agent: 'antigravity',
    provider: 'google',
    bin: 'agy',
    protocol: 'mcp',
    headless: ['--print', '{prompt}', '{model_args}', '--output-format', 'json', '--mode', 'auto', '--add-dir', '{repo}'],
    interactive: ['--mode', 'auto', '{model_args}', '-i', '{prompt}'],
    model_args: ['--model', '{model}'],
    mcp_list: ['mcp', 'list'],
    mcp_add: ['mcp', 'add', '--header', 'X-Agent: {agent}', '{auth_header}', 'kanban', '{board}/mcp'],
    output: 'agy-json',
    trust: 'agy',
    signed_out: { ask: ['models'], says: 'sign in', fix: 'run agy and sign in' },
    models: { ask: ['models'], read: 'lines' },
    pays: 'plan', // It signs in with a Google account, and takes no key.
    // No web: without a window it can search, but has no tool that opens a page.
    limits: {
      read: agyLimits('lead-read', { allow: ['read_file({dir})'], deny: ['command(*)', 'write_file(*)'] }),
      run: agyLimits('lead-run', { allow: ['write_file({dir})'], enableTerminalSandbox: true, toolPermission: 'proceed-in-sandbox' }, '--sandbox'),
      files: { '.agents/agents/lead-read.md': agyAgent('lead-read', AGY_READS), '.agents/agents/lead-run.md': agyAgent('lead-run', `${AGY_READS}, run_command, write_file, edit_file`) },
    },
  },
  codex: {
    label: 'Codex',
    agent: 'codex',
    provider: 'openai',
    bin: 'codex',
    protocol: 'mcp',
    headless: ['exec', '{codex_mcp}', '{model_args}', '{prompt}', '--json', '--approve-for-me', '--add-dir', '{repo}'],
    interactive: ['--approve-for-me', ...CODEX_NO_UPDATE, '{codex_mcp}', '{model_args}', '{prompt}'],
    model_args: ['--model', '{model}'],
    output: 'codex-jsonl',
    trust: 'codex',
    signed_out: { ask: ['login', 'status'], says: 'not logged in', fix: 'run codex login' },
    models: { ask: ['debug', 'models'], read: 'json' },
    pays: { ask: ['login', 'status'], plan: 'using ChatGPT', use: 'API key' },
    limits: {
      web: codexLimits(CODEX_READS, 'web_search="live"'),
      read: codexLimits(CODEX_READS, 'web_search="disabled"'),
      run: codexLimits('permissions.lead={extends=":workspace",filesystem={{closed_toml}}}', 'web_search="disabled"'),
      run_local: codexLimits('permissions.lead={extends=":workspace",filesystem={{closed_toml}},network={enabled=true,allow_local_binding=true}}', 'features.network_proxy=true', 'web_search="disabled"'),
    },
  },
  'gemini-cli': {
    label: 'Gemini CLI',
    agent: 'gemini-cli',
    provider: 'google',
    bin: 'gemini',
    protocol: 'text',
    headless: ['-p', '{prompt}', '{model_args}', '--approval-mode', 'yolo', '--skip-trust', '--output-format', 'json'],
    interactive: ['--approval-mode', 'yolo', '{model_args}', '-i', '{prompt}'],
    model_args: ['--model', '{model}'],
    output: 'gemini-json',
  },
  opencode: {
    label: 'OpenCode',
    agent: 'opencode',
    provider: null,
    bin: 'opencode',
    protocol: 'text',
    headless: ['run', '--auto', '--format', 'json', '{model_args}', '{prompt}'],
    interactive: ['--auto', '{model_args}', '--prompt', '{prompt}'],
    model_args: ['--model', '{model}'],
    output: 'opencode-jsonl',
  },
  aider: {
    label: 'Aider',
    agent: 'aider',
    provider: null,
    bin: 'aider',
    protocol: 'text',
    // Aider answers one message and exits. It commits what it changes by itself.
    headless: ['{model_args}', '--yes-always', '--no-check-update', '--no-show-release-notes', '--no-detect-urls', '--no-pretty', '--message', '{prompt}'],
    interactive: null,
    model_args: ['--model', '{model}'],
    output: 'text',
  },
};
const ALIASES = { agy: 'gemini', antigravity: 'gemini', 'claude-code': 'claude' };

// What the agent CLIs print when the account or model is out of usage. The words alone never count as a
// limit: the turn must also have failed, or the window must have stopped moving.
export const USAGE_LIMIT_PATTERNS = [
  /usage limit/i,
  /\b(rate|quota|usage|session|weekly|daily|hourly|5-hour) limit (has been |was |is )?(reached|exceeded|hit)/i,
  /\blimit (reached|exceeded)\b/i,
  /(hit|reached|exceeded) (your|the) [\w\s-]{0,40}(limit|quota)/i,
  /quota[\w\s]{0,30}(exceeded|exhausted|reached|limit)/i,
  /exhausted your [\w\s-]{0,30}(capacity|quota|credits)/i,
  /resource[ _](has been )?exhausted/i,
  /out of (credits|quota|usage)/i,
  /insufficient (credits|quota)/i,
  /credit balance is too low/i,
  /429[\s:]*too many requests/i,
];

// What a CLI says when it ends because of its login or the connection, and not because of its work.
const SIGNED_OUT = new RegExp(
  [
    'not logged in',
    '(please|must|need to) (run|use)[^.\\n]{0,30}(/login|log ?in|sign ?in)',
    'please (log ?out and )?(log|sign) ?in',
    '(^|[.;:·!?]\\s*|, or )(log|sign) ?in again',
    '\\b(re-?)?run (/login|(claude|codex|agy|gemini|opencode|aider) (auth )?login)\\b',
    'sign-?in was (not accepted|refused)',
    'invalid (api key|authentication credentials|bearer token)',
    '(oauth|access|refresh|session) ?(token|session)?[^.\\n]{0,40}(has expired|expired|revoked|already used|no longer valid)',
    '\\b401\\b[^\\n]{0,40}unauthori[sz]ed|unauthori[sz]ed[^\\n]{0,20}\\b401\\b',
  ].join('|'),
  'im',
);
// The sign-in to a server that the agent uses is another one, and the CLI works without it.
const ABOUT_A_SERVER = /^.*\bmcp\b.*$/gim;
const NO_CONNECTION = /\b(ENOTFOUND|EAI_AGAIN|ENETUNREACH|ENETDOWN|EHOSTUNREACH)\b|getaddrinfo|network is (down|unreachable)|(internet|network) connection|connection error|fetch failed|(could ?n[o']t|cannot|can't|unable to|failed to) (connect|resolve|reach)|dns error|error sending request|no route to host|stream disconnected/i;

// What is quoted is about something else, except in an API's own answer: a page that says "Please log in", or an error in the product's log.
const API_REFUSED = /"type":\s*"authentication_error"/;
const QUOTED = /"[^"\n]*"|“[^”\n]*”|`[^`\n]*`|(?<![\w'])'[^'\n]+'(?!\w)/g;

// Why a CLI's session ended early although nothing was wrong with its work: "signed_out", "offline" or null. text: what the CLI itself said
// at the end (troubleIn), and not what its agent wrote about the product.
export const cutOffBy = (text) => {
  // A command is mostly quoted too, but a login command is about the CLI itself.
  const own = text.replace(/`([\w-]+ (?:auth )?login|\/login)`/g, '$1').replace(QUOTED, '');
  return SIGNED_OUT.test(own.replace(ABOUT_A_SERVER, '')) || API_REFUSED.test(text) ? 'signed_out' : NO_CONNECTION.test(own) ? 'offline' : null;
};

// "missing" | "signed_out" | "ready", from a command that asks about the login and costs no usage.
export async function askSignIn(spec, exec) {
  const { ask = ['--version'], says } = spec.signed_out ?? {};
  const said = await exec(spec.bin, ask, { env: spec.env, timeout: 30_000 }).then((r) => `${r.stdout}\n${r.stderr}`, (err) => (err.code === 'ENOENT' ? null : [err.message, err.stdout, err.stderr].join('\n')));
  return said === null ? 'missing' : says && new RegExp(says, 'i').test(said) ? 'signed_out' : 'ready';
}

// The latest line that says the agent is out of usage, or null.
export function findUsageLimit(screen, patterns = USAGE_LIMIT_PATTERNS) {
  const lines = String(screen ?? '').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (patterns.some((re) => re.test(lines[i]))) return lines[i].trim().slice(0, 160);
  }
  return null;
}

// What agent CLIs ask before they start, and what stands under such a menu ("enter to confirm", "enter continue").
const START_QUESTIONS = [/\b(?:do you )?trust (?:this|the) [^?\n]{0,60}\?/i, /\bupdate available\b[^\n]*/i, /\bhooks? needs? review\b/i, /\buntrusted folders stay disabled\b/i];
const MENU = /\benter\b.{0,12}\b(?:continue|confirm|select)\b/i;

// The question that a CLI's screen has stopped at, or null. The words alone aren't one: the menu has to be the last thing there.
export function findQuestion(screen) {
  const lines = String(screen ?? '').split('\n').filter((l) => l.trim());
  const menu = lines.findLastIndex((l) => MENU.test(l));
  if (menu < 0 || menu < lines.length - 4) return null;
  const above = lines.slice(Math.max(0, menu - 24), menu).join('\n');
  const asked = START_QUESTIONS.map((re) => re.exec(above)?.[0]).find(Boolean);
  return asked ? asked.trim().slice(0, 160) : null;
}

const UNITS = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

// When a usage limit ends, as the CLI said it, in ms; or null. They write "resets in 4h12m", "try again at 3:28 AM", "resets Dec 28 at
// 3pm" or a Unix time after a bar. A time of day is on this computer's clock, where the CLI ran too.
export function resetAt(screen, patterns = USAGE_LIMIT_PATTERNS, at = Date.now()) {
  const said = String(screen ?? '').split('\n').findLast((l) => patterns.some((re) => re.test(l)));
  if (!said) return null;
  let when = null;
  const epoch = said.match(/\|(\d{10})\b/);
  const after = said.match(/\b(?:resets?|again|available)\s+in\s+((?:\d+\s*(?:days?|hours?|hrs?|minutes?|mins?|seconds?|secs?|[dhms])[\s,]*(?:and\s+)?)+)/i);
  const clock = said.match(/\b(?:resets?|again)\s+(?:at\s+|on\s+)?(?:([A-Z][a-z]{2})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:(\d{4}),?\s+)?(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i);
  if (epoch) when = Number(epoch[1]) * 1000;
  else if (after) when = at + [...after[1].matchAll(/(\d+)\s*([dhms])/gi)].reduce((ms, [, n, unit]) => ms + Number(n) * UNITS[unit.toLowerCase()], 0);
  else if (clock && (clock[5] || clock[6])) {
    const [, month, day, year, hour, minute, half] = clock;
    const h = half ? (Number(hour) % 12) + (/pm/i.test(half) ? 12 : 0) : Number(hour);
    const d = new Date(at);
    if (month) d.setFullYear(year ? Number(year) : d.getFullYear(), MONTHS.indexOf(month.toLowerCase()), Number(day));
    d.setHours(h, Number(minute ?? 0), 0, 0);
    // It said 3:28 a moment after 3:28.
    if (!month && d.getTime() < at - 10 * 60_000) d.setDate(d.getDate() + 1);
    if (month && !year && d.getTime() < at - 86_400_000) d.setFullYear(d.getFullYear() + 1);
    when = d.getTime();
  }
  return when > at - 10 * 60_000 && when < at + 14 * 86_400_000 ? Math.max(when, at) : null;
}

const strings = (value, field, name) => {
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) throw new Error(`agents.${name}.${field} must be a list of strings`);
  return value;
};

// Checks one entry of agents.json, on top of the built-in it extends (or shares its name with).
function normAgent(name, raw, base = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`agents.${name} must be an object`);
  const known = ['label', 'agent', 'provider', 'bin', 'protocol', 'headless', 'interactive', 'model', 'model_args', 'mcp_list', 'mcp_add', 'output', 'usage_limit', 'roles', 'env', 'limits', 'pays', 'signed_out', 'models', 'trust', 'extends'];
  const unknown = Object.keys(raw).filter((k) => !known.includes(k) && !k.startsWith('_'));
  if (unknown.length) throw new Error(`agents.${name} has unknown fields: ${unknown.join(', ')} (known: ${known.join(', ')})`);
  const spec = { protocol: 'text', output: 'text', model_args: [], ...base, label: raw.label ?? (base.label && raw.extends ? `${base.label} (${name})` : (base.label ?? name)), ...(raw.extends && { agent: name }) };
  for (const [key, value] of Object.entries(raw)) if (key !== 'extends' && !key.startsWith('_')) spec[key] = value;
  spec.agent = String(spec.agent ?? name);
  if (!spec.bin || typeof spec.bin !== 'string') throw new Error(`agents.${name}.bin is required: the command that starts it`);
  if (!['mcp', 'text'].includes(spec.protocol)) throw new Error(`agents.${name}.protocol must be "mcp" or "text"`);
  if (!OUTPUT_PARSERS[spec.output]) throw new Error(`agents.${name}.output must be one of: ${Object.keys(OUTPUT_PARSERS).join(', ')}`);
  if (!spec.headless && !spec.interactive) throw new Error(`agents.${name} needs headless or interactive args`);
  for (const field of ['headless', 'interactive']) {
    if (!spec[field]) continue;
    strings(spec[field], field, name);
    if (!spec[field].some((a) => a.includes('{prompt}'))) throw new Error(`agents.${name}.${field} must contain {prompt}`);
    if (spec.model && !spec[field].some((a) => /\{model(_args)?\}/.test(a))) throw new Error(`agents.${name}.${field} must contain {model} or {model_args}, or "model" has no effect`);
  }
  strings(spec.model_args, 'model_args', name);
  if (spec.roles) {
    strings(spec.roles, 'roles', name);
    const bad = spec.roles.filter((r) => !ROLES.includes(r));
    if (bad.length) throw new Error(`agents.${name}.roles: unknown ${bad.join(', ')} (known: ${ROLES.join(', ')})`);
  }
  if (spec.limits) {
    if (typeof spec.limits !== 'object' || Array.isArray(spec.limits)) throw new Error(`agents.${name}.limits must be an object`);
    for (const [kind, args] of Object.entries(spec.limits)) {
      if (kind === 'files') continue;
      if (![...LIMITS, 'run_local'].includes(kind)) throw new Error(`agents.${name}.limits has an unknown field: ${kind} (known: ${LIMITS.join(', ')}, run_local, files)`);
      if (!Array.isArray(args) || !args.includes('{prompt}')) throw new Error(`agents.${name}.limits.${kind} must be a list of args with {prompt} in it`);
    }
  }
  if (spec.pays !== undefined && !['plan', 'use'].includes(spec.pays)) {
    const { ask, plan, use } = spec.pays ?? {};
    if (!Array.isArray(ask) || typeof plan !== 'string' || typeof use !== 'string') throw new Error(`agents.${name}.pays must be "plan" (a subscription, or a model of your own), "use" (a key that costs money per use), or {ask, plan, use}`);
  }
  if (spec.signed_out && (!Array.isArray(spec.signed_out.ask) || typeof spec.signed_out.says !== 'string')) throw new Error(`agents.${name}.signed_out must be {ask: [args], says: "pattern", fix: "what to do"}`);
  if (spec.models && !(Array.isArray(spec.models) ? spec.models.every((m) => typeof m === 'string') : Array.isArray(spec.models.ask))) throw new Error(`agents.${name}.models must be a list of names, or {ask: [args], read: "lines" or "json"}`);
  if (spec.trust !== undefined && !TRUST_CHECKS.includes(spec.trust)) throw new Error(`agents.${name}.trust must be one of: ${TRUST_CHECKS.join(', ')}`);
  // Your own patterns come on top of the shared ones.
  if (spec.usage_limit) strings(spec.usage_limit, 'usage_limit', name).forEach((p) => new RegExp(p, 'i'));
  return { kind: name, ...spec };
}

// Every agent available here: the built-ins, then agents.json over them. The file decides what runs on this
// machine, so it's only read from a path you give, $KANBAN_AGENTS, or this repo: never from a project's repo,
// which the agents themselves can edit.
export function loadAgents({ file, env = process.env } = {}) {
  const out = Object.fromEntries(Object.entries(BUILTIN_AGENTS).map(([name, spec]) => [name, normAgent(name, spec)]));
  const given = file || env.KANBAN_AGENTS;
  const source = given ? path.resolve(given) : path.join(REPO_ROOT, 'agents.json');
  if (!fs.existsSync(source)) {
    if (given) throw new Error(`Agents file not found: ${source}`);
    return out;
  }
  let data;
  try {
    data = JSON.parse(fs.readFileSync(source, 'utf8'));
  } catch (err) {
    throw new Error(`${source} isn't valid JSON: ${err.message}`);
  }
  for (const [name, raw] of Object.entries(data.agents ?? data)) {
    if (name.startsWith('_') || name.startsWith('$')) continue;
    const parent = raw?.extends ?? (out[name] ? name : null);
    if (raw?.extends && !out[raw.extends]) throw new Error(`agents.${name} extends unknown agent "${raw.extends}"`);
    const { kind: _, ...base } = parent ? out[parent] : {};
    out[name] = normAgent(name, raw, base);
  }
  return out;
}

export function agentSpec(name, agents) {
  const wanted = String(name).trim();
  const spec = [wanted, ALIASES[wanted.toLowerCase()], wanted.toLowerCase()].filter((name) => name && Object.hasOwn(agents, name)).map((name) => agents[name])[0];
  if (!spec) throw new Error(`Unknown agent CLI "${name}". Expected one of: ${Object.keys(agents).join(', ')} (add your own in agents.json)`);
  return spec;
}

// "claude,codex" or "ann=claude,bob=codex": the board name before "=", so one CLI can hold two seats.
export function parseAgentList(value, agents) {
  const out = String(value ?? '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean)
    .map((item) => {
      const [, name, cli, model] = /^(?:([^=]*)=)?([^:]*)(?::(.+))?$/.exec(item);
      const spec = agentSpec(cli, agents);
      return { ...spec, ...(name && { agent: name.trim() }), ...(model && { model: model.trim() }) };
    });
  const names = out.map((a) => a.agent.toLowerCase());
  const twice = names.find((n, i) => names.indexOf(n) !== i);
  if (twice) throw new Error(`Agent names must differ so reviews stay independent: "${twice}" is there twice. Name them, like ann=claude,bob=claude`);
  return out;
}

// On a team board each agent has a token of its own: KANBAN_TOKEN_ANN_CLAUDE is for the agent "ann-claude". Without one
// it uses the board's API key. The agent itself always finds what it got in KANBAN_API_KEY.
export const tokenVar = (agent) => `KANBAN_TOKEN_${String(agent).toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
export const keyFor = (agent, apiKey = '', env = process.env) => env[tokenVar(agent)] || apiKey || '';

// What is only for the runner: what proves that a result is its own, its login on a git host, and where the login for the daily email is.
const FOR_RUNNER = ['KANBAN_RUNNER_KEY', 'RUNNER_KEY', 'KANBAN_RUNNER_TOKEN', 'KANBAN_GITHUB_TOKEN', 'KANBAN_GITLAB_TOKEN', 'KANBAN_MAIL_FILE'];
// What a program we start may see of our environment: none of that, not the Director key, and never another agent's token, or it could act as
// that agent. API_KEY is the board's key under its other name: an agent gets the key it is to use in KANBAN_API_KEY.
export const agentEnv = (env = {}, from = process.env) => ({ ...Object.fromEntries(Object.entries(withoutKeys(from)).filter(([name]) => !name.startsWith('KANBAN_TOKEN_') && !FOR_RUNNER.includes(name) && name !== 'API_KEY')), ...env });
// And what a runner may see that we start.
export const runnerEnv = (env = {}, from = process.env) => ({ ...agentEnv({}, from), ...Object.fromEntries(FOR_RUNNER.filter((name) => from[name]).map((name) => [name, from[name]])), ...env });

// The board's MCP server for CLIs that take it on the command line. The key stays in the environment.
export const mcpConfig = ({ board, agent, apiKey }) =>
  JSON.stringify({
    mcpServers: { kanban: { type: 'http', url: `${board}/mcp`, headers: { 'X-Agent': agent, ...(apiKey && { Authorization: 'Bearer ${KANBAN_API_KEY}' }) } } },
  });

const codexMcp = (apiKey) =>
  [
    'mcp_servers.kanban.url="{board}/mcp"',
    'mcp_servers.kanban.http_headers={"X-Agent"="{agent}"}',
    ...(apiKey ? ['mcp_servers.kanban.bearer_token_env_var="KANBAN_API_KEY"'] : []),
  ].flatMap((setting) => ['-c', setting]);

// The board a CLI's own kanban server points at, when `mcp list` shows it's a different one than ours.
export function otherBoard(listed, board) {
  const url = /^\W*kanban\b.*?(https?:\/\/[^\s"']+?)\/mcp\b/im.exec(listed)?.[1];
  const plain = (u) => u.replace(/\/+$/, '').replace(/\/\/(127\.0\.0\.1|\[::1\])(?=[:/]|$)/, '//localhost').toLowerCase();
  return url && plain(url) !== plain(board) ? url : null;
}

// The command that starts an agent, with everything filled in. mode is "headless" or "interactive".
export function agentCommand(spec, mode, vars = {}) {
  const template = spec[mode];
  const apiKey = keyFor(spec.agent, vars.apiKey);
  if (!template) throw new Error(`${spec.label} has no ${mode} mode`);
  const model = vars.model || spec.model || '';
  const values = {
    prompt: '',
    repo: '',
    project: '',
    ...vars,
    model,
    agent: spec.agent,
    board: vars.board ?? '',
    mcp_config: mcpConfig({ board: vars.board ?? '', agent: spec.agent, apiKey }),
  };
  const fill = (arg) => arg.replace(/\{(prompt|model|repo|project|agent|board|mcp_config)\}/g, (_, key) => values[key]);
  const slots = { '{model_args}': model ? spec.model_args : [], '{codex_mcp}': codexMcp(apiKey) };
  const args = template.flatMap((arg) => slots[arg] ?? [arg]);
  return { bin: spec.bin, args: args.map(fill), env: { ...(apiKey && { KANBAN_API_KEY: apiKey }), ...spec.env } };
}

// ------------------------------------------------------------------ turns that are held to limits

// What this CLI can be held to, as the board wants to know it.
export const limitsOf = (spec) => LIMITS.filter((l) => spec.limits?.[l]);

// Where logins and other agents' words are kept, in the home folder.
const PRIVATE = [
  '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.netrc', '.npmrc', '.pypirc', '.git-credentials', '.gitconfig', '.cargo/credentials.toml', '.config/gh', '.config/glab-cli', '.config/gcloud', '.config/git',
  '.claude', '.claude.json', '.codex', '.gemini', '.antigravity', '.config/opencode', '.local/share/opencode', '.zsh_history', '.bash_history', 'Library/Keychains', 'Library/Cookies', 'Library/Application Support/Google/Chrome',
];
const real = (file) => {
  try {
    return fs.realpathSync(file);
  } catch {
    return null;
  }
};
const within = (inner, outer) => inner === outer || inner.startsWith(`${outer}${path.sep}`);
const found = (bin, env) => (bin.includes(path.sep) ? [bin] : (env.PATH ?? '').split(path.delimiter).map((d) => path.join(d, bin))).map(real).find(Boolean);

// The command for a turn of the lead: {bin, args, env}. dir is the folder it works in, closed what it can't read even with commands: on
// top of where logins are, the board's own folder (its data, its .env) and the project's real one.
export function limitedCommand(spec, limits, { prompt, dir, model, local = false, closed = [], logFile = null, home = os.homedir(), env = process.env }) {
  const template = spec.limits?.[limits === 'run' && local && spec.limits.run_local ? 'run_local' : limits];
  if (!template) throw new Error(`${spec.label} can't be held to the limits of this turn (${limits})`);
  const chosen = model || spec.model || '';
  const shut = [...PRIVATE.map((p) => path.join(home, p)), REPO_ROOT, ...closed].map(real).filter((p) => p && !within(dir, p));
  // A CLI that is installed in the home folder has to stay readable where the rest of it isn't, or it can't start its own helpers.
  const program = found(spec.bin, env);
  const programs = program && within(program, home) ? [path.dirname(program)] : [];
  const toml = (paths, access) => paths.map((p) => `${JSON.stringify(p)}="${access}"`).join(',');
  const values = { prompt, dir, home, agent: spec.agent, model: chosen, closed_toml: toml(shut, 'deny'), programs_toml: programs.length ? `,${toml(programs, 'read')}` : '' };
  const fill = (arg) => {
    if (arg === '{closed}') return shut;
    if (typeof arg === 'string') return arg.replace(/\{(prompt|dir|home|agent|model|closed_toml|programs_toml)\}/g, (_, key) => values[key]);
    if (Array.isArray(arg)) return arg.map(fill);
    return arg !== null && typeof arg === 'object' ? Object.fromEntries(Object.entries(arg).map(([k, v]) => [k, fill(v)])) : arg;
  };
  const args = template.flatMap((arg) => (arg === '{model_args}' ? (chosen ? spec.model_args : []) : arg === '{log_args}' ? (logFile ? ['--log-file', logFile] : []) : [arg])).map(fill);
  return { bin: spec.bin, args: args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))), env: { ...spec.env }, apart: true };
}

// The environment of such a turn, with what agents.json adds for its CLI: nothing in it opens the board, a git host, a machine or the session that started the bridge, and git finds no
// login of the user.
const KEYS = /^(KANBAN_|(API|DIRECTOR|RUNNER)_KEY$|GH_|GITHUB_|GITLAB_|GLAB_|BITBUCKET_|HOMEBREW_GITHUB_|CI_JOB_TOKEN$|SSH_|GIT_|NPM_TOKEN$|NODE_AUTH_TOKEN$|CLAUDECODE$|CLAUDE_CODE_(MESSAGING|SESSION|BRIDGE|CHILD)_)/;
export const apartEnv = (env = {}, from = process.env) => ({
  ...Object.fromEntries(Object.entries({ ...from, ...env }).filter(([name]) => !KEYS.test(name))),
  GIT_CONFIG_GLOBAL: os.devNull,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
});

// Registers the kanban MCP server in the agent's own config, for CLIs that need that (mcp_add) and don't
// have it yet.
export async function ensureMcp(spec, { board, apiKey = '' }, exec) {
  if (spec.protocol !== 'mcp' || !spec.mcp_add) return { status: 'not_needed' };
  let listed = '';
  try {
    listed = spec.mcp_list ? (await exec(spec.bin, spec.mcp_list)).stdout : '';
  } catch (err) {
    return { status: 'warning', message: `Could not inspect ${spec.label}'s MCP config (${err.message}); continuing.` };
  }
  const other = otherBoard(listed, board);
  if (other) return { status: 'other_board', url: other };
  if (/^\W*kanban\b|"kanban"\s*:|\bkanban\b.*\/mcp/im.test(listed)) return { status: 'already_configured' };
  const key = keyFor(spec.agent, apiKey);
  const args = spec.mcp_add.flatMap((a) => {
    if (a === '{auth_header}') return key ? ['--header', `Authorization: Bearer ${key}`] : [];
    return [a.replaceAll('{agent}', spec.agent).replaceAll('{board}', board)];
  });
  await exec(spec.bin, args);
  return { status: 'configured' };
}

// ------------------------------------------------------------------ output

const tryJson = (line) => {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
};
const jsonLines = (out) => out.split('\n').map((l) => (l.trim().startsWith('{') ? tryJson(l) : null)).filter(Boolean);
// The one JSON object a CLI prints, which may come after warnings.
const lastJson = (out) => {
  const whole = tryJson(out.trim());
  if (whole) return whole;
  const lines = jsonLines(out);
  if (lines.length) return lines.at(-1);
  const at = out.indexOf('{');
  return at < 0 ? null : tryJson(out.slice(at, out.lastIndexOf('}') + 1));
};
const agyResult = (out) => {
  const events = jsonLines(out);
  const done = events.findLast((e) => e.event === 'result' && e.result && typeof e.result === 'object');
  return done ? { result: done.result, events } : { result: lastJson(out), events };
};
const ASK_KEYS = ['Path', 'AbsolutePath', 'TargetFile', 'DirectoryPath', 'SearchPath', 'CommandLine', 'Command', 'Url', 'URL', 'Query'];
const shortArg = (params) => {
  if (!params || typeof params !== 'object') return '';
  const key = ASK_KEYS.find((k) => typeof params[k] === 'string' && params[k].trim());
  const val = key ? params[key].trim() : Object.values(params).find((v) => typeof v === 'string' && v.trim()) ?? '';
  const one = String(val).replace(/\s+/g, ' ').trim();
  return one.length > 200 ? `${one.slice(0, 199)}…` : one;
};
const softDenied = (logText) => [...String(logText ?? '').matchAll(/soft-denying tool confirmation "([^"]+)"(?:\s+at step\s+(\d+))?/gi)].map((m) => ({ name: m[1], step: m[2] === undefined ? null : Number(m[2]) }));
const isSameTool = (toolName, action, displayName) => {
  const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const t = norm(toolName);
  if (!t) return false;
  return Boolean((action && t.includes(norm(action))) || (displayName && t.includes(norm(displayName))));
};

// What tool a CLI refused, and what it asked for, or null.
export function deniedIn(spec, out, logText = '') {
  if (spec.output !== 'agy-json') return null;
  const { result, events } = agyResult(out);
  const denied = Array.isArray(result?.denied_actions) ? result.denied_actions : [];
  const logged = softDenied(logText);
  if (!denied.length && !logged.length) return null;
  const tools = events.filter((e) => e.event === 'step_update' && e.step_update?.step_type === 'tool').map((e) => e.step_update);
  const lastTool = (d, logEntry) => {
    if (logEntry?.step !== null && logEntry?.step !== undefined) {
      const byStep = tools.findLast((t) => t.step_index === logEntry.step);
      if (byStep) return byStep;
    }
    const byError = tools.findLast((t) => t.state === 'ERROR' && /denied|permission check failed/i.test(t.tool_info?.error?.message ?? ''));
    if (byError && (!d || isSameTool(byError.tool_name ?? byError.tool_info?.name, d.action, d.display_name))) return byError;
    if (d) {
      const byName = tools.findLast((t) => isSameTool(t.tool_name ?? t.tool_info?.name, d.action, d.display_name));
      if (byName) return byName;
    }
    return tools.at(-1) ?? null;
  };
  const items = denied.length ? denied : logged.map((l) => ({ display_name: l.name }));
  const parts = items.map((d, i) => {
    const step = lastTool(d, logged[i] ?? logged.at(-1));
    const tool = step?.tool_name ?? step?.tool_info?.name ?? d.display_name ?? d.action ?? 'a tool';
    const asked = shortArg(step?.tool_info?.parameters);
    return asked ? `${tool} (${asked})` : tool;
  });
  return `it stopped because ${parts.join(', ')} ${parts.length === 1 ? 'was' : 'were'} refused`;
}

// Permission rules that the CLI reported as invalid and ignored, or null.
export function ignoredRulesIn(spec, ...texts) {
  if (spec.output !== 'agy-json') return null;
  const rules = [];
  const seen = new Set();
  for (const text of texts) {
    const lines = String(text ?? '').split('\n');
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/Invalid\s+(?:"([^"]+)"\s+)?permission rules?\s+found;[^\n]*ignored[^\n]*/i);
      if (!m) continue;
      const listed = [];
      for (let j = i + 1; j < lines.length; j++) {
        const b = lines[j].match(/^\s*[•*-]\s*(.+?)\s*$/);
        if (b) listed.push(b[1]);
        else if (!/^\s+\S.*:\s*$/.test(lines[j])) break;
      }
      const found = listed.length ? listed : m[1] ? [m[1]] : [lines[i].trim().slice(0, 160)];
      for (const r of found) {
        if (!seen.has(r)) {
          seen.add(r);
          rules.push(r);
        }
      }
    }
  }
  return rules.length ? `${spec.label} ignored invalid permission rule${rules.length === 1 ? '' : 's'}: ${rules.join(', ')}` : null;
}

const n = (v) => (Number.isFinite(v) && v > 0 ? Math.round(v) : 0);

// Each turns a CLI's output into {text, usage, error, trouble?}. usage counts fresh tokens in input_tokens and cache reads in cached_tokens,
// whichever way the CLI adds them up. trouble: what the CLI says went wrong, where its output keeps that apart from what the agent wrote.
export const OUTPUT_PARSERS = {
  text: (out) => ({ text: out }),
  'claude-json': (out) => {
    const r = lastJson(out);
    if (!r || r.type !== 'result') return { text: out };
    const u = r.usage ?? {};
    const models = Object.entries(r.modelUsage ?? {}).sort((a, b) => (b[1].costUSD ?? 0) - (a[1].costUSD ?? 0));
    return {
      text: String(r.result ?? ''),
      error: r.is_error === true,
      trouble: r.is_error === true ? String(r.result ?? '') : '',
      usage: {
        input_tokens: n(u.input_tokens) + n(u.cache_creation_input_tokens),
        output_tokens: n(u.output_tokens),
        cached_tokens: n(u.cache_read_input_tokens),
        cost_usd: Number(r.total_cost_usd) || 0,
        ...(models[0] && { model: models[0][0] }),
      },
    };
  },
  'codex-jsonl': (out) => {
    const events = jsonLines(out);
    if (!events.length) return { text: out };
    const usage = { input_tokens: 0, output_tokens: 0, cached_tokens: 0 };
    const said = [];
    const errors = [];
    for (const e of events) {
      if (e.type === 'item.completed' && e.item?.type === 'agent_message') said.push(e.item.text);
      if (e.type === 'turn.completed' && e.usage) {
        usage.input_tokens += Math.max(0, n(e.usage.input_tokens) - n(e.usage.cached_input_tokens));
        usage.cached_tokens += n(e.usage.cached_input_tokens);
        usage.output_tokens += n(e.usage.output_tokens);
      }
      if (e.type === 'turn.failed' || e.type === 'error') errors.push(e.error?.message ?? e.message ?? 'failed');
    }
    return { text: [...said, ...errors].join('\n\n'), error: events.some((e) => e.type === 'turn.failed'), trouble: errors.join('\n'), usage };
  },
  'agy-json': (out) => {
    const { result: r } = agyResult(out);
    if (!r || !('response' in r || 'usage' in r)) return { text: out };
    const u = r.usage ?? {};
    return {
      text: String(r.response ?? r.error ?? ''),
      error: Boolean(r.status) && r.status !== 'SUCCESS',
      trouble: String(r.error ?? (r.status && r.status !== 'SUCCESS' ? (r.response ?? '') : '')),
      // Its input_tokens leave the cache reads out already.
      usage: { input_tokens: n(u.input_tokens), output_tokens: n(u.output_tokens), cached_tokens: n(u.cache_read_tokens) },
    };
  },
  'gemini-json': (out) => {
    const r = lastJson(out);
    if (!r || !('response' in r || 'error' in r)) return { text: out };
    const usage = { input_tokens: 0, output_tokens: 0, cached_tokens: 0 };
    for (const [model, m] of Object.entries(r.stats?.models ?? {})) {
      const t = m.tokens ?? {};
      usage.input_tokens += Math.max(0, n(t.prompt) - n(t.cached));
      usage.cached_tokens += n(t.cached);
      usage.output_tokens += n(t.candidates) + n(t.thoughts);
      usage.model ??= model;
    }
    return { text: String(r.response ?? r.error?.message ?? ''), error: Boolean(r.error), trouble: String(r.error?.message ?? ''), usage };
  },
  'opencode-jsonl': (out) => {
    const events = jsonLines(out);
    if (!events.length) return { text: out };
    const usage = { input_tokens: 0, output_tokens: 0, cached_tokens: 0, cost_usd: 0 };
    const said = [];
    const errors = [];
    for (const e of events) {
      const part = e.part ?? {};
      if (e.type === 'text' && part.text) said.push(part.text);
      if (part.tokens) {
        usage.input_tokens += n(part.tokens.input) + n(part.tokens.cache?.write);
        usage.output_tokens += n(part.tokens.output) + n(part.tokens.reasoning);
        usage.cached_tokens += n(part.tokens.cache?.read);
        usage.cost_usd += Number(part.cost) || 0;
      }
      if (e.type === 'error') {
        errors.push(e.error?.data?.message ?? e.error?.message ?? 'error');
        said.push(errors.at(-1));
      }
    }
    return { text: said.join('\n\n'), error: errors.length > 0, trouble: errors.join('\n'), usage };
  },
};

export function parseOutput(spec, out) {
  const parsed = OUTPUT_PARSERS[spec.output](out);
  const used = parsed.usage && (parsed.usage.input_tokens || parsed.usage.output_tokens || parsed.usage.cost_usd);
  return { text: parsed.text, error: parsed.error === true, usage: used ? parsed.usage : null };
}

// What a CLI that failed says about it. One that doesn't keep that apart from what its agent wrote says it at the very end.
export function troubleIn(spec, out) {
  const { trouble, text } = OUTPUT_PARSERS[spec.output](out);
  return trouble || text.trimEnd().split('\n').slice(-6).join('\n');
}

// What a CLI reports about its turns, and so what a cap for it can be in. Minutes are counted by the board.
const REPORTS_COST = ['claude-json', 'opencode-jsonl'];
export const capsFor = (spec) => ['minutes', ...(spec.output === 'text' ? [] : ['tokens']), ...(REPORTS_COST.includes(spec.output) ? ['cost_usd'] : [])];

// Whether using this CLI costs money each time (use), comes with a subscription or a model of your own (plan), or can't be told
// (unknown). ask runs the CLI. What it says is only matched, never logged: it can hold an account or a part of a key.
export async function howItPays(spec, ask) {
  if (['plan', 'use'].includes(spec.pays)) return spec.pays;
  if (!spec.pays) return 'unknown';
  const said = await ask(spec.bin, spec.pays.ask).then((r) => `${r.stdout}\n${r.stderr}`, (err) => [err.message, err.stdout, err.stderr].join('\n'));
  if (new RegExp(spec.pays.use, 'i').test(said)) return 'use';
  return new RegExp(spec.pays.plan, 'i').test(said) ? 'plan' : 'unknown';
}

// The models of a CLI: [{name, old}], or null when nobody can tell. old: there is a newer one in its place.
async function listModels(spec, ask) {
  if (Array.isArray(spec.models)) return spec.models.map((name) => ({ name }));
  if (!spec.models) return null;
  const said = await ask(spec.bin, spec.models.ask).then((r) => r.stdout, () => '');
  if (spec.models.read !== 'json') return [...said.matchAll(/^([\w.-]+)\t/gm)].map((m) => ({ name: m[1] }));
  try {
    return JSON.parse(said).models.filter((m) => m.visibility !== 'hide').map((m) => ({ name: m.slug, old: Boolean(m.upgrade) }));
  } catch {
    return [];
  }
}
export const modelsOf = async (spec, ask) => (await listModels(spec, ask))?.map((m) => m.name) ?? null;

// Two different models of one CLI, so that one can check the other: [names], or [] when it can't be told. Of a list, the first is what the
// CLI prefers, and the second the first one of another kind: not the same model with less effort, nor an older version of it.
export async function twoModels(spec, ask) {
  if (Array.isArray(spec.models)) return spec.models.slice(0, 2);
  const names = ((await listModels(spec, ask)) ?? []).filter((m) => !m.old).map((m) => m.name).filter((m, i, all) => spec.models.read === 'json' || m.endsWith('-high') || !all.some((o) => o.endsWith('-high')));
  const kind = (name) => name.replace(/-(low|medium|high|xhigh)$/, '').split('-').at(-1);
  const other = names.find((m) => kind(m) !== kind(names[0]));
  return names.length > 1 ? [names[0], other ?? names[1]] : [];
}

export const limitPatterns = (spec) => [...USAGE_LIMIT_PATTERNS, ...(spec.usage_limit ?? []).map((p) => new RegExp(p, 'i'))];
