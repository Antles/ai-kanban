// Team settings on a team board: the people, the agents and the machines that run checks. app.js hands over its helpers, as
// it does to team.js. What someone may do here is decided by the server (src/access.js); this only leaves out what it would refuse.
import { menuIsOpen } from './menu.js';
import { aRole } from './team.js';

const ROLE_HINTS = {
  viewer: 'Sees everything, changes nothing',
  member: 'Does the work and owns agents and machines',
  admin: 'Also manages people and project settings',
};
const capital = (s) => s[0].toUpperCase() + s.slice(1);
const ROLES = Object.entries(ROLE_HINTS).map(([value, hint]) => ({ value, label: capital(value), hint }));

// As VENDORS in src/tokens.js.
export const VENDORS = [
  { value: '', label: 'Go by the name', hint: 'ann-claude is Anthropic' },
  { value: 'anthropic', label: 'Anthropic', hint: 'Claude' },
  { value: 'openai', label: 'OpenAI', hint: 'Codex, GPT' },
  { value: 'google', label: 'Google', hint: 'Gemini' },
  { value: 'alibaba', label: 'Alibaba', hint: 'Qwen' },
  { value: 'deepseek', label: 'DeepSeek' },
  { value: 'mistral', label: 'Mistral' },
  { value: 'local', label: 'Local', hint: 'Who made the model doesn’t matter' },
  { value: 'other', label: 'Other' },
];

// Requests a minute. The board has the defaults (DEFAULT_REQUESTS in src/limits.js) and sends what holds now.
const amount = (n) => `${n.toLocaleString('en-US')} a minute`;
export function limitOptions({ request_limit: own, requests_a_minute: current }, defaults) {
  const steps = [...new Set([60, 300, 600, 1200, 3000, 6000, 20_000, own ?? current])].filter((n) => n !== defaults || own === n).sort((a, b) => a - b);
  return [{ value: '', label: amount(defaults), hint: 'The default' }, ...steps.map((n) => ({ value: n, label: amount(n) }))];
}
export const DEFAULT_LIMIT = { agent: 600, runner: 6000 };

// ---------------------------------------------------- what to paste, and where

export const claudeCommand = (board, token) => `claude mcp add --transport http --scope user kanban ${board}/mcp --header "Authorization: Bearer ${token}"`;
export const clientJson = (board, token) => JSON.stringify({ mcpServers: { kanban: { url: `${board}/mcp`, headers: { Authorization: `Bearer ${token}` } } } }, null, 2);
// Where a loop looks for its agents' tokens (tokenVar in scripts/agents.js).
export const loopLine = (name, token) => `KANBAN_TOKEN_${name.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}=${token}`;
// projects: those whose code is on that machine, by key.
export const runnerCommand = (board, token, projects = []) =>
  `KANBAN_RUNNER_TOKEN=${token} npm run runner -- --url ${board}${projects.map((key) => ` --repo ${key}=~/code/${key.toLowerCase()}`).join('')}`;

const LOCAL = ['localhost', '127.0.0.1', '[::1]'];
const TABS = { people: 'People', agents: 'Agents', machines: 'Machines' };
const REFRESH_MS = 30_000; // "Used 3 minutes ago", and machines that went away without saying so

export function createTeamSettings({ $, $$, api, menuButton, icon, esc, avatar, ago, fullDate, toast, attempt, confirmClick, openModal, modalRoot, auth, projects, openAccount }) {
  let view = null; // {team, tab, members, invites, tokens, names, made, inviteRole, vendor}
  const root = () => $('.team-settings', modalRoot);
  const base = () => `/api/teams/${view.team.id}`;
  const isAdmin = () => view.team.role === 'admin';
  const tabs = () => (view.team.role === 'viewer' ? ['people'] : Object.keys(TABS));
  const mine = () => auth().user;

  async function load({ id, role }) {
    const [members, invites, tokens] = await Promise.all([
      api(`/api/teams/${id}/members`),
      role === 'admin' ? api(`/api/teams/${id}/invites`) : [],
      role === 'viewer' ? { tokens: [] } : api(`/api/teams/${id}/tokens`),
    ]);
    return { members, invites, tokens: tokens.tokens, names: tokens.names_without_token ?? [] };
  }

  async function open(tab = 'people', teamId = null) {
    const team = mine().teams.find((t) => t.id === teamId) ?? mine().teams[0];
    if (!team) return openAccount();
    const data = await attempt(load(team));
    if (!data) return undefined;
    view = { team, tab, inviteRole: 'member', vendor: '', made: null, ...data };
    if (!tabs().includes(tab)) view.tab = 'people';
    openModal(`<div class="modal team-settings" role="dialog" aria-modal="true" aria-label="Team settings">
      <div class="modal-head"><h2>Team settings</h2><span class="spacer"></span>
        ${mine().teams.length > 1 ? menuButton('settings-team', { label: 'Team', options: mine().teams.map((t) => ({ value: t.id, label: t.name })), value: team.id, onChange: (id) => open(view.tab, Number(id)) }) : `<span class="muted team-name">${esc(team.name)}</span>`}
        <button type="button" class="icon-btn" data-close aria-label="Close">${icon('x')}</button></div>
      <div class="tabs" role="tablist" aria-label="Team settings">${tabs()
        .map((t) => `<button type="button" class="tab" role="tab" id="team-tab-${t}" data-tab="${t}" aria-controls="team-panel">${TABS[t]} <span class="count" data-count="${t}"></span></button>`)
        .join('')}</div>
      <div class="modal-body" role="tabpanel" id="team-panel"><div data-part="made"></div><div data-part="form"></div><div data-part="list"></div><div data-part="foot"></div></div></div>`);
    root().addEventListener('submit', onSubmit);
    root().addEventListener('click', onClick);
    $('.tabs', root()).addEventListener('keydown', onTabKey);
    show(view.tab);
    $('[aria-selected="true"]', root()).focus();
    return undefined;
  }

  // ------------------------------------------------------------------- drawing

  function show(tab) {
    Object.assign(view, { tab, made: null });
    for (const el of $$('[role="tab"]', root())) {
      el.setAttribute('aria-selected', String(el.dataset.tab === tab));
      el.tabIndex = el.dataset.tab === tab ? 0 : -1;
    }
    $('#team-panel', root()).setAttribute('aria-labelledby', `team-tab-${tab}`);
    part('made').innerHTML = '';
    part('form').innerHTML = { people: inviteForm, agents: agentForm, machines: machineForm }[tab]();
    part('foot').innerHTML = tab === 'people' && isAdmin() ? renameForm() : '';
    drawList();
  }
  const part = (name) => $(`[data-part="${name}"]`, root());

  function drawList() {
    const live = (kind) => view.tokens.filter((t) => t.kind === kind && !t.revoked_at);
    const counts = { people: view.members.length, agents: live('agent').length, machines: live('runner').length };
    for (const el of $$('[data-count]', root())) el.textContent = counts[el.dataset.count];
    // Drawn again whenever something changes, so the control in use keeps the focus.
    const active = document.activeElement?.closest?.('[data-part="list"] [data-act], [data-part="list"] [data-menu]');
    const again = active && (active.dataset.menu ? `[data-menu="${CSS.escape(active.dataset.menu)}"]` : `[data-row="${CSS.escape(active.closest('[data-row]').dataset.row)}"] [data-act="${active.dataset.act}"]`);
    part('list').innerHTML = { people: peopleList, agents: () => tokenList('agent'), machines: () => tokenList('runner') }[view.tab]();
    if (again) $(again, part('list'))?.focus();
    const name = $('.team-name', root());
    if (name) name.textContent = view.team.name;
    const state = $('[data-made-state]', root());
    if (state) state.innerHTML = madeState();
  }

  // Someone else changed something, or time went by. Leaves what is being typed, picked or confirmed alone.
  async function refresh() {
    if (!view || !root() || !mine()) return;
    const team = mine().teams.find((t) => t.id === view.team.id);
    if (!team || team.role !== view.team.role) return void open(view.tab, team?.id);
    view.team = team;
    const { id } = team;
    const data = await load(team).catch(() => null); // Offline: the page says so elsewhere.
    if (!data || !root() || view.team.id !== id) return;
    if (menuIsOpen() || $('.confirming', root())) return void setTimeout(refresh, 3000);
    Object.assign(view, data);
    drawList();
  }
  setInterval(refresh, REFRESH_MS);

  const act = (name, label, { danger = false, title = '' } = {}) =>
    `<button type="button" class="btn ${danger ? 'btn-danger' : 'btn-ghost'} small" data-act="${name}"${title ? ` title="${title}"` : ''}>${label}</button>`;

  // Shows what was picked. The new button has the focus at once, for whoever is already pressing Tab.
  function redrawMenu(key, html) {
    $(`[data-menu="${key}"]`, root()).outerHTML = html;
    $(`[data-menu="${key}"]`, root()).focus();
  }

  // -------------------------------------------------------------------- people

  const inviteRoleMenu = () =>
    menuButton('invite-role', {
      label: 'Invite someone as',
      options: ROLES,
      value: view.inviteRole,
      onChange: (role) => {
        view.inviteRole = role;
        redrawMenu('invite-role', inviteRoleMenu());
      },
    });
  const inviteForm = () =>
    isAdmin()
      ? `<form class="setting-row" data-form="invite"><div class="field grow"><span>Invite someone as</span>${inviteRoleMenu()}</div><button class="btn btn-primary">Make an invite link</button></form>`
      : '<p class="muted small">Your team’s admins invite people and change roles.</p>';

  function person(m) {
    const me = m.id === mine().id;
    const last = m.role === 'admin' && view.members.filter((x) => x.role === 'admin').length === 1;
    const name = `<span class="person-name">${esc(m.display_name)}${m.display_name === m.username ? '' : ` <span class="muted small">${esc(m.username)}</span>`}${me ? ' <span class="muted small">you</span>' : ''}</span>`;
    const role =
      isAdmin() && !last
        ? menuButton(`role-${m.id}`, { label: `Role of ${m.username}`, options: ROLES, value: m.role, variant: 'compact', onChange: (to) => setRole(m, to) })
        : `<span class="muted small">${isAdmin() && last ? 'The only admin, so that can’t change until there is another' : capital(m.role)}</span>`;
    return `<li class="person" data-row="user-${m.id}" data-id="${m.id}">${avatar(m.username)}${name}<span class="person-actions">${role}
      ${isAdmin() && !me ? act('reset', 'Reset password', { title: 'Make a link that sets a new password' }) : ''}
      ${last || !(isAdmin() || me) ? '' : act('remove', me ? 'Leave' : 'Remove', { danger: true })}</span></li>`;
  }
  const invite = (i) => `<li class="person" data-row="invite-${i.id}" data-id="${i.id}"><span class="person-name">${capital(i.role)}
      <span class="muted small">made ${ago(i.created_at)}${i.created_by ? ` by ${esc(i.created_by)}` : ''}, works until ${fullDate(i.expires_at)}</span></span>
      <span class="person-actions">${act('cancel-invite', 'Cancel invite')}</span></li>`;
  const peopleList = () => `<ul class="person-list" aria-label="People">${view.members.map(person).join('')}</ul>
    ${view.invites.length ? `<h3 class="settings-title">Open invites</h3><ul class="person-list" aria-label="Open invites">${view.invites.map(invite).join('')}</ul>` : ''}`;
  const renameForm = () => `<form class="setting-row" data-form="rename"><label class="field grow"><span>Team name</span><input name="name" required maxlength="100" value="${esc(view.team.name)}"></label><button class="btn">Rename</button></form>`;

  async function setRole({ id }, role) {
    const saved = await attempt(api(`${base()}/members/${id}`, { method: 'PATCH', body: { role } }));
    if (saved) toast(`${saved.username} is now ${aRole(saved.role)}`);
    return saved && id === mine().id ? location.reload() : refresh();
  }

  // -------------------------------------------------------- agents and machines

  const nameField = (example, hint) => `<label class="field grow"><span>Name</span><input name="name" required maxlength="40" placeholder="${esc(example)}" autocomplete="off" autocapitalize="none" spellcheck="false">
      <small>${hint}</small></label>`;
  const vendorMenu = (key, value, onChange, variant = '') => menuButton(key, { label: 'Who made the model', options: VENDORS, value, variant, onChange });
  const newVendorMenu = () =>
    vendorMenu('new-vendor', view.vendor, (vendor) => {
      view.vendor = vendor;
      redrawMenu('new-vendor', newVendorMenu());
    });
  const agentForm = () => `<p class="muted small">Each agent has a token of its own, and the board goes by that. So nobody’s agent can pass as another, or review its own work.</p>
    <form class="setting-row" data-form="agent">${nameField(`${mine().username}-claude`, 'Shown on everything it does. It can’t be changed later.')}
      <div class="field grow"><span>Who made the model</span>${newVendorMenu()}<small>For projects that want another vendor’s review.</small></div>
      <button class="btn btn-primary">Make a token</button></form>`;
  const machineForm = () => `<p class="muted small">A machine runs a project’s checks on submitted work, merges what was accepted, and lets the board read code that is only there. It connects to the board by itself, so nothing has to reach it.</p>
    <form class="setting-row" data-form="runner">${nameField(`${mine().username}-laptop`, 'So that the team can tell your machines apart.')}<button class="btn btn-primary">Make a token</button></form>`;

  const seen = (t) => {
    if (t.paused) return `<span class="warn">Paused: ${esc(t.paused)}</span>`;
    if (t.kind === 'runner' && t.connected) return `<span class="connected">Connected</span> · ${
      t.projects.length ? esc(t.projects.join(', ')) : t.every_project ? 'all projects' : 'has none of the projects here'
    }`;
    return t.last_used_at ? `${t.kind === 'runner' ? 'last seen' : 'used'} <time title="${fullDate(t.last_used_at)}">${ago(t.last_used_at)}</time>` : 'not used yet';
  };
  const limitMenu = (t) =>
    menuButton(`limit-${t.id}`, { label: `Requests a minute for ${t.name}`, options: limitOptions(t, DEFAULT_LIMIT[t.kind]), value: t.request_limit ?? '', variant: 'compact', onChange: (to) => setLimit(t, to) });
  const wentOver = (t) => (t.over_limit_at && Date.now() - Date.parse(t.over_limit_at) < 24 * 3600_000 ? ` · <span class="warn" title="It asked more than ${amount(t.requests_a_minute)}, so the board told it to wait">over its limit ${ago(t.over_limit_at)}</span>` : '');
  function token(t) {
    const own = t.owner === mine().username;
    return `<li class="person" data-row="token-${t.id}" data-id="${t.id}">${t.kind === 'runner' ? `<span class="machine-mark">${icon('monitor', { size: 14 })}</span>` : avatar(t.name)}
      <span class="person-name">${esc(t.name)} <span class="muted small">${own ? 'yours' : `${esc(t.owner ?? 'nobody')}’s`} · <code>${esc(t.hint)}</code> · ${seen(t)}${!isAdmin() && t.request_limit ? ` · ${amount(t.request_limit)}` : ''}${wentOver(t)}</span></span>
      <span class="person-actions">${t.kind === 'agent' ? vendorMenu(`vendor-${t.id}`, t.vendor ?? '', (vendor) => setVendor(t, vendor), 'compact') : ''}${isAdmin() ? limitMenu(t) : ''}
      ${own ? act('replace', 'New token', { title: 'Its old token stops working. Everything it did stays its own' }) : ''}${act('revoke', 'Revoke', { danger: true })}</span></li>`;
  }
  function tokenList(kind) {
    const all = view.tokens.filter((t) => t.kind === kind);
    const live = all.filter((t) => !t.revoked_at);
    const gone = all.filter((t) => t.revoked_at);
    const what = TABS[view.tab];
    const about = isAdmin() && live.length ? `<p class="muted small">The number is how many requests ${kind === 'agent' ? 'an agent' : 'a machine'} may make. Over it, the board tells it to wait.</p>` : '';
    return `${about}${live.length ? `<ul class="person-list" aria-label="${what}">${live.map(token).join('')}</ul>` : `<p class="muted">No ${what.toLowerCase()} yet.</p>`}
      ${kind === 'agent' && view.names.length ? `<h3 class="settings-title">Worked here before team mode</h3>
        <p class="muted small">With a token of the same name, an agent finds its tasks and history where it left them.</p>
        <ul class="person-list" aria-label="Agents without a token">${view.names.map((n) => `<li class="person" data-row="name-${esc(n)}" data-name="${esc(n)}">${avatar(n)}<span class="person-name">${esc(n)}</span><span class="person-actions">${act('adopt', 'Make a token')}</span></li>`).join('')}</ul>` : ''}
      ${gone.length ? `<details class="settings-group"><summary>Revoked <span class="count">${gone.length}</span></summary><ul class="person-list">${gone.map((t) => `<li class="person"><span class="person-name">${esc(t.name)} <span class="muted small">${esc(t.owner ?? '')} · revoked ${ago(t.revoked_at)}</span></span></li>`).join('')}</ul></details>` : ''}`;
  }

  async function setVendor(t, vendor) {
    if (await attempt(api(`/api/tokens/${t.id}`, { method: 'PATCH', body: { vendor: vendor || null } }))) toast(`Saved for ${t.name}`);
    return refresh();
  }

  async function setLimit(t, to) {
    const saved = await attempt(api(`/api/tokens/${t.id}`, { method: 'PATCH', body: { request_limit: to === '' ? null : Number(to) } }));
    if (saved) toast(`${t.name} may make ${saved.requests_a_minute.toLocaleString('en-US')} requests a minute`);
    return refresh();
  }

  // ------------------------------------------------- what was just made, shown once

  const copyBox = (label, text, what, { hint = '' } = {}) => `<div class="copy-box"><div class="copy-head"><span>${label}</span><button type="button" class="btn small" data-copy-box="${what}">${icon('copy', { size: 14 })}Copy</button></div>
      <pre tabindex="0" aria-label="${what}">${esc(text)}</pre>${hint ? `<p class="muted small">${hint}</p>` : ''}</div>`;

  function showMade(made) {
    view.made = made;
    part('made').innerHTML = `<div class="link-box"><p>${made.html}</p>${made.boxes}</div>`;
    drawList();
    const button = $('[data-copy-box]', part('made'));
    button.focus({ preventScroll: true });
    part('made').scrollIntoView({ block: 'nearest' });
  }
  const link = (what, { secret, expires_at: until }) =>
    showMade({ html: `${what} It works once, until ${fullDate(until)}.`, boxes: copyBox('Link', `${location.origin}/#/join/${secret}`, 'Link') });

  function showToken(t) {
    const local = LOCAL.includes(location.hostname) ? `On another machine, put the address that reaches this board there in place of <code>${esc(location.origin)}</code>.` : '';
    const html = `<b>${esc(t.name)}</b> has a token. You see it only now: the board doesn’t keep it. <span data-made-state></span>`;
    const boxes =
      t.kind === 'agent'
        ? `${copyBox('Claude Code: run this once', claudeCommand(location.origin, t.token), 'Setup command', { hint: `If it says that kanban already exists, run <code>claude mcp remove --scope user kanban</code> first. ${local}` })}
           ${copyBox('Other MCP clients: in their settings file', clientJson(location.origin, t.token), 'JSON')}
           <details><summary>For a loop that starts this agent</summary>${copyBox('In the environment, or that loop’s .env', loopLine(t.name, t.token), 'Line', { hint: `The loop knows it as <code>${esc(t.name)}</code>, so name it that in <code>--agents ${esc(t.name)}=claude</code>.` })}</details>`
        : copyBox('In a copy of the AI Kanban repo on that machine', runnerCommand(location.origin, t.token, elsewhere()), 'Command', {
            hint: `${elsewhere().length ? 'Fill in where each project’s code is, and leave out what that machine doesn’t have. ' : ''}To keep the token out of the shell’s history, put its line (<code>KANBAN_RUNNER_TOKEN=…</code>) in that repo’s <code>.env</code>. ${local}`,
          });
    showMade({ html, boxes, id: t.id });
  }
  // The team's projects whose code the board doesn't have.
  const elsewhere = () => projects().filter((p) => (p.team?.id ?? view.team.id) === view.team.id && (p.repo_source === 'runner' || !p.repo_path)).map((p) => p.key);
  function madeState() {
    const t = view.tokens.find((x) => x.id === view.made?.id);
    if (!t) return '';
    return t.last_used_at ? `<b class="connected" role="status">${esc(t.name)} is connected.</b>` : '<span class="muted">Waiting for it to connect.</span>';
  }

  // Needs https or localhost for the clipboard; selecting it works everywhere.
  async function copy(button) {
    const what = button.dataset.copyBox;
    const pre = $('pre', button.closest('.copy-box'));
    const copied = await (navigator.clipboard?.writeText(pre.textContent) ?? Promise.reject(new Error('no clipboard'))).then(
      () => true,
      () => {
        getSelection().selectAllChildren(pre);
        return document.execCommand('copy');
      },
    );
    toast(copied ? `${what} copied` : 'It’s selected: press ⌘C or Ctrl+C to copy it');
  }

  // ------------------------------------------------------------------- doing it

  async function make(kind, name, vendor = '') {
    const made = await attempt(api(`${base()}/tokens`, { method: 'POST', body: { kind, name, ...(vendor && { vendor }) } }));
    if (!made) return;
    view.vendor = '';
    part('form').innerHTML = kind === 'agent' ? agentForm() : machineForm();
    await refresh();
    showToken(made);
  }

  async function onSubmit(e) {
    e.preventDefault();
    const { form } = e.target.dataset;
    const button = $('button:not([type])', e.target);
    if (button.disabled) return;
    button.disabled = true;
    const name = new FormData(e.target).get('name')?.trim();
    if (form === 'rename') {
      const saved = await attempt(api(base(), { method: 'PATCH', body: { name } }));
      if (saved) toast(`The team is called ${saved.name} now`);
    } else if (form === 'invite') {
      const made = await attempt(api(`${base()}/invites`, { method: 'POST', body: { role: view.inviteRole } }));
      if (made) {
        await refresh();
        link(`Send this link to one person. They join as ${aRole(made.role)}.`, made);
      }
    } else await make(form, name, view.vendor);
    button.disabled = false;
  }

  // Ends something, then says what happened. The row is gone, so the focus goes to the tab.
  async function end(route, message) {
    const done = await attempt(api(route, { method: 'DELETE' }));
    if (done) toast(message(done));
    $('.confirming', root())?.classList.remove('confirming');
    await refresh();
    if (done && !root()?.contains(document.activeElement)) $('[aria-selected="true"]', root())?.focus();
    return done;
  }

  async function onClick(e) {
    const tab = e.target.closest('[data-tab]')?.dataset.tab;
    if (tab) return void (tab !== view.tab && show(tab));
    const copier = e.target.closest('[data-copy-box]');
    if (copier) return void copy(copier);
    const button = e.target.closest('[data-act]');
    if (!button) return;
    const { id, name } = button.closest('[data-row]').dataset;
    const me = Number(id) === mine().id;
    const actions = {
      reset: async () => {
        const made = await attempt(api(`${base()}/members/${id}/reset`, { method: 'POST' }));
        if (made) link(`Send this link to ${esc(made.username)} to set a new password.`, made);
      },
      remove: () =>
        confirmClick(button, me ? 'Leave the team?' : 'Remove and sign out?', async () => {
          const gone = await end(`${base()}/members/${id}`, (r) => `${r.removed} is out of ${r.team}`);
          if (gone && me) location.reload();
        }),
      'cancel-invite': () => confirmClick(button, 'Cancel it?', () => end(`${base()}/invites/${id}`, () => 'Invite cancelled')),
      adopt: () => make('agent', name),
      replace: () =>
        confirmClick(button, 'Stop the old token?', async () => {
          const made = await attempt(api(`/api/tokens/${id}/replace`, { method: 'POST' }));
          button.classList.remove('confirming');
          await refresh();
          if (made) showToken(made);
        }),
      revoke: () =>
        confirmClick(button, 'Stop it for good?', () =>
          end(`/api/tokens/${id}`, (t) => `${t.name} is revoked${t.released.length ? `. Back on the board: ${t.released.join(', ')}` : ''}`),
        ),
    };
    actions[button.dataset.act]();
  }

  function onTabKey(e) {
    const all = $$('[role="tab"]', root());
    const at = all.indexOf(document.activeElement);
    const to = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: all.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    const next = all[(to + all.length) % all.length];
    next.focus();
    show(next.dataset.tab);
  }

  return { open, refresh };
}
