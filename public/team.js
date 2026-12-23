// Accounts and teams in the page: signing in, opening a one-time link, your account, the people in a team, and turning
// team mode on. app.js hands over its helpers, so this file knows nothing about the board itself.

const ROLE_HINTS = {
  viewer: 'Sees everything, changes nothing',
  member: 'Does the work and owns agents',
  admin: 'Also manages people and project settings',
};
const ROLES = Object.entries(ROLE_HINTS).map(([value, hint]) => ({ value, label: value[0].toUpperCase() + value.slice(1), hint }));

const aRole = (role) => (role === 'admin' ? 'an admin' : `a ${role}`);

// The secret in a one-time link's address: the part after #/join/, which browsers never send anywhere.
export const joinSecret = (hash) => /^#\/join\/([\w-]+)$/.exec(hash)?.[1] ?? null;
// Whether what's typed here could be read on the way to the board.
export const isExposed = ({ protocol, hostname }) => protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(hostname);

const passwordField = (label, name, { hint = '', isNew = false } = {}) =>
  `<label class="field"><span>${label}</span><input name="${name}" type="password" required ${isNew ? 'minlength="10" maxlength="200"' : ''} autocomplete="${isNew ? 'new-password' : 'current-password'}">${hint ? `<small>${hint}</small>` : ''}</label>`;
const usernameField = (hint = '') =>
  `<label class="field"><span>Username</span><input name="username" required maxlength="40" autocomplete="username" autocapitalize="none" spellcheck="false" autofocus>${hint ? `<small>${hint}</small>` : ''}</label>`;
const NEW_ACCOUNT = `${usernameField('Shown on everything you do here. It can’t be changed later.')}
  <label class="field"><span>Your name <span class="muted">(optional)</span></span><input name="display_name" maxlength="100" autocomplete="name"></label>
  ${passwordField('Password', 'password', { isNew: true, hint: 'At least 10 characters. A few unrelated words work well.' })}`;

export function createTeamUi({ $, api, menuButton, esc, avatar, ago, fullDate, toast, attempt, openModal, modalRoot, auth, onSignedIn }) {
  const gate = $('#gate');
  const app = $('#app');

  // ------------------------------------------------- the page in front of the board

  function showGate(html, onSubmit) {
    gate.innerHTML = `<form class="gate-card"><img src="/favicon.svg" alt="" width="32" height="32">${html}
      ${isExposed(location) ? '<p class="warn small">This connection isn’t encrypted (http). Others on the network could read what you type. Ask your admin for an https address.</p>' : ''}</form>`;
    gate.hidden = false;
    app.inert = true;
    $('[autofocus]', gate)?.focus();
    const form = $('form', gate);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const button = $('.btn-primary', form);
      if (button.disabled) return;
      button.disabled = true;
      $('.gate-error', form)?.remove();
      try {
        await onSubmit(Object.fromEntries(new FormData(form)));
      } catch (err) {
        button.closest('.actions').insertAdjacentHTML('beforebegin', `<p class="gate-error" role="alert">${esc(err.message)}</p>`);
      }
      button.disabled = false;
    });
    return form;
  }
  function closeGate() {
    gate.hidden = true;
    gate.innerHTML = '';
    app.inert = false;
  }

  // title: why it is asked now, when it isn't the first time.
  function signIn({ title = 'Sign in', then = onSignedIn } = {}) {
    if (!gate.hidden && $('[name="current"]', gate)) return;
    showGate(
      `<h1>${esc(title)}</h1><input type="hidden" name="current">${usernameField()}${passwordField('Password', 'password')}
       <div class="actions"><button class="btn btn-primary">Sign in</button></div>
       <p class="muted small">No account yet, or forgot your password? Ask your team’s admin for a link.</p>`,
      async ({ username, password }) => {
        const { user } = await api('/api/session', { method: 'POST', body: { username, password } });
        closeGate();
        await then(user);
      },
    );
  }

  // Removed, or never invited: the account works, but there is no board to show.
  function noTeam({ username }) {
    showGate(`<h1>You’re not in a team</h1><p>You’re signed in as <b>${esc(username)}</b>. Ask an admin for an invite, then open the link here.</p>
      <div class="actions"><button class="btn btn-primary">Sign out</button></div>`, signOut);
  }

  async function openLink(secret) {
    const link = await api('/api/links/look', { method: 'POST', body: { secret } }).catch((err) => ({ error: err.message }));
    const accept = async (body = {}) => {
      const { user } = await api('/api/links/accept', { method: 'POST', body: { ...body, secret } });
      closeGate();
      await onSignedIn(user);
    };
    if (link.error) {
      return showGate(`<h1>This link doesn’t work</h1><p>${esc(link.error)}</p><div class="actions"><button class="btn btn-primary">Go to the board</button></div>`, () => location.reload());
    }
    if (link.kind === 'setup') {
      return showGate(
        `<h1>Turn this into a team board</h1>${TEAM_MODE}${NEW_ACCOUNT}<div class="actions"><button class="btn btn-primary">Turn on team mode</button></div>`,
        accept,
      );
    }
    if (link.kind === 'reset') {
      return showGate(
        `<h1>Set a new password</h1><p>For <b>${esc(link.username)}</b>. It signs you out everywhere else.</p>
         <input name="username" value="${esc(link.username)}" autocomplete="username" hidden>
         ${passwordField('New password', 'password', { isNew: true, hint: 'At least 10 characters.' })}<div class="actions"><button class="btn btn-primary">Save and sign in</button></div>`,
        ({ password }) => accept({ password }),
      );
    }
    const intro = `<h1>Join ${esc(link.team)}</h1><p>You’re invited as ${aRole(link.role)}: ${link.role === 'viewer' ? 'you see everything and change nothing' : link.role === 'member' ? 'you do the work and own agents' : 'you also manage people and project settings'}.</p>`;
    const user = auth()?.user;
    if (user) {
      return showGate(`${intro}<p>You’ll join as <b>${esc(user.username)}</b>.</p><div class="actions"><button class="btn btn-primary">Join</button></div>`, () => accept());
    }
    const form = showGate(
      `${intro}${NEW_ACCOUNT}<div class="actions"><button type="button" class="btn btn-ghost left" data-have-account>I have an account</button><button class="btn btn-primary">Create account and join</button></div>`,
      accept,
    );
    $('[data-have-account]', form).addEventListener('click', () => signIn({ title: `Sign in to join ${link.team}`, then: () => accept() }));
    return form;
  }

  // ------------------------------------------------------------------ team mode

  const TEAM_MODE = `<p>Everyone signs in, each agent gets its own token, and other machines can reach the board. You become the first admin. Your projects and
      everything in them stay as they are.</p>
    <p class="muted small">Running loops pause and agents stop working until they have a token. Keys in <code>.env</code> are no longer used. A backup is made first; restoring it is the only way back.</p>`;

  function openTeamMode() {
    openModal(`<form class="modal team-mode" role="dialog" aria-label="Turn on team mode"><div class="modal-head"><h2>Turn on team mode</h2></div>
      <div class="modal-body">${TEAM_MODE}${NEW_ACCOUNT}
        <div class="actions"><button type="button" class="btn" data-close>Cancel</button><button class="btn btn-primary">Turn on team mode</button></div></div></form>`);
    const form = $('form', modalRoot);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const button = $('.btn-primary', form);
      button.disabled = true;
      const made = await attempt(api('/api/team-mode', { method: 'POST', body: Object.fromEntries(new FormData(form)) }));
      button.disabled = false;
      if (made) onSignedIn(made.user);
    });
  }

  // -------------------------------------------------------------- your account

  async function signOut() {
    await attempt(api('/api/session', { method: 'DELETE' }));
    location.reload();
  }

  function openAccount() {
    const { user } = auth();
    openModal(`<div class="modal" role="dialog" aria-label="Your account"><div class="modal-head"><h2>${esc(user.username)}</h2></div>
      <div class="modal-body">
        <p class="muted small">${user.teams.map((t) => `${esc(t.name)}: ${t.role}`).join(' · ') || 'You’re not in a team. Ask an admin for an invite.'}</p>
        <form class="stack" data-form="name"><label class="field"><span>Your name</span><input name="display_name" required maxlength="100" value="${esc(user.display_name)}"></label>
          <div class="actions"><button class="btn">Save name</button></div></form>
        <form class="stack" data-form="password"><input name="username" value="${esc(user.username)}" autocomplete="username" hidden>
          ${passwordField('Current password', 'current_password')}${passwordField('New password', 'password', { isNew: true, hint: 'At least 10 characters. Your other devices are signed out.' })}
          <div class="actions"><button class="btn">Change password</button></div></form>
        <div class="actions"><button type="button" class="btn btn-ghost left" data-sign-out>Sign out</button><button type="button" class="btn" data-close>Close</button></div>
      </div></div>`);
    $('[data-sign-out]', modalRoot).addEventListener('click', signOut);
    for (const form of modalRoot.querySelectorAll('form')) {
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const { username: _, ...body } = Object.fromEntries(new FormData(form));
        const saved = await attempt(api('/api/me', { method: 'PATCH', body }));
        if (!saved) return;
        user.display_name = saved.display_name;
        toast(form.dataset.form === 'name' ? 'Name saved' : 'Password changed');
        if (form.dataset.form === 'password') form.reset();
      });
    }
  }

  // ------------------------------------------------------------------- people

  const linkBox = (what, { secret, expires_at: until }) => `<div class="link-box" role="status"><p>${what} It works once, until ${fullDate(until)}.</p>
      <div class="field-row"><label class="field"><input readonly aria-label="Link" value="${esc(`${location.origin}/#/join/${secret}`)}"></label><button type="button" class="btn btn-primary" data-copy-link>Copy</button></div></div>`;

  // Needs https or localhost for the clipboard; selecting it works everywhere.
  async function copyLink(box) {
    const input = $('input', box);
    input.select();
    const copied = await (navigator.clipboard?.writeText(input.value) ?? Promise.reject(new Error('no clipboard'))).then(() => true, () => document.execCommand('copy'));
    toast(copied ? 'Link copied' : 'Press ⌘C or Ctrl+C to copy it');
  }

  async function openPeople(teamId = auth().user.teams[0]?.id, notice = '') {
    const mine = auth().user;
    const team = mine.teams.find((t) => t.id === teamId);
    if (!team) return openAccount();
    const admin = team.role === 'admin';
    const [members, invites] = (await attempt(Promise.all([api(`/api/teams/${team.id}/members`), admin ? api(`/api/teams/${team.id}/invites`) : []]))) ?? [];
    if (!members) return undefined;
    let inviteRole = 'member';
    const inviteMenu = () =>
      menuButton('invite-role', {
        label: 'Invite someone as',
        options: ROLES,
        value: inviteRole,
        onChange: (role) => {
          inviteRole = role;
          $('[data-menu="invite-role"]', modalRoot).outerHTML = inviteMenu();
        },
      });
    const base = `/api/teams/${team.id}`;
    const again = (html) => openPeople(team.id, html);
    async function setRole({ id, role: had }, role) {
      if (role === had) return undefined;
      const saved = await attempt(api(`${base}/members/${id}`, { method: 'PATCH', body: { role } }));
      if (saved) toast(`${saved.username} is now ${aRole(saved.role)}`);
      return saved && id === mine.id ? location.reload() : again();
    }
    const row = (m) => `<li class="person" data-user="${m.id}">${avatar(m.username)}
        <span class="person-name">${esc(m.display_name)}${m.display_name === m.username ? '' : ` <span class="muted small">${esc(m.username)}</span>`}${m.id === mine.id ? ' <span class="muted small">you</span>' : ''}</span>
        ${admin ? `${menuButton(`role-${m.id}`, { label: `Role of ${m.username}`, options: ROLES, value: m.role, variant: 'compact', onChange: (role) => setRole(m, role) })}` : `<span class="muted small">${m.role}</span>`}
        ${admin && m.id !== mine.id ? '<button type="button" class="btn btn-ghost small" data-reset title="Make a link that sets a new password">Reset password</button>' : ''}
        ${admin || m.id === mine.id ? `<button type="button" class="btn btn-danger small" data-remove>${m.id === mine.id ? 'Leave' : 'Remove'}</button>` : ''}</li>`;
    openModal(`<div class="modal people" role="dialog" aria-label="People"><div class="modal-head"><h2>People</h2><span class="spacer"></span>
        ${mine.teams.length > 1 ? `${menuButton('people-team', { label: 'Team', options: mine.teams.map((t) => ({ value: t.id, label: t.name })), value: team.id, onChange: (id) => openPeople(Number(id)) })}` : ''}</div>
      <div class="modal-body">${notice}
        ${admin ? `<form class="field-row" data-form="rename"><label class="field"><span>Team name</span><input name="name" required maxlength="100" value="${esc(team.name)}"></label><button class="btn">Rename</button></form>` : `<p>${esc(team.name)}</p>`}
        <ul class="person-list">${members.map(row).join('')}</ul>
        ${
          admin
            ? `<form class="field-row" data-form="invite"><div class="field"><span>Invite someone as</span>${inviteMenu()}</div><button class="btn btn-primary">Make a link</button></form>
               ${invites.length ? `<div><p class="muted small">Open invites</p><ul class="person-list">${invites.map((i) => `<li class="person" data-invite="${i.id}"><span class="person-name">${i.role} <span class="muted small">made ${ago(i.created_at)}${i.created_by ? ` by ${esc(i.created_by)}` : ''}, until ${fullDate(i.expires_at)}</span></span><button type="button" class="btn btn-ghost small" data-cancel>Cancel</button></li>`).join('')}</ul></div>` : ''}`
            : '<p class="muted small">Your team’s admins invite people and change roles.</p>'
        }
        <div class="actions"><button type="button" class="btn" data-close>Close</button></div>
      </div></div>`);
    const root = $('.people', modalRoot);
    root.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (e.target.dataset.form === 'rename') {
        const saved = await attempt(api(base, { method: 'PATCH', body: Object.fromEntries(new FormData(e.target)) }));
        if (!saved) return;
        team.name = saved.name;
        toast('Team renamed');
        onRenamed();
      } else {
        const link = await attempt(api(`${base}/invites`, { method: 'POST', body: { role: inviteRole } }));
        if (link) again(linkBox(`Send this link to one person. They join as ${aRole(link.role)}.`, link));
      }
    });
    root.addEventListener('click', async (e) => {
      const id = Number(e.target.closest('[data-user]')?.dataset.user);
      if (e.target.closest('[data-copy-link]')) return copyLink(e.target.closest('.link-box'));
      if (e.target.closest('[data-cancel]')) {
        await attempt(api(`${base}/invites/${e.target.closest('[data-invite]').dataset.invite}`, { method: 'DELETE' }));
        return again();
      }
      if (e.target.closest('[data-reset]')) {
        const link = await attempt(api(`${base}/members/${id}/reset`, { method: 'POST' }));
        return link && again(linkBox(`Send this link to ${esc(link.username)} to set a new password.`, link));
      }
      const remove = e.target.closest('[data-remove]');
      if (!remove) return undefined;
      if (!remove.classList.contains('confirming')) {
        remove.classList.add('confirming');
        remove.textContent = id === mine.id ? 'Leave the team?' : 'Remove and sign out?';
        return undefined;
      }
      const gone = await attempt(api(`${base}/members/${id}`, { method: 'DELETE' }));
      if (gone && id === mine.id) return location.reload();
      if (gone) toast(`${gone.removed} is out of ${gone.team}`);
      return again();
    });
    return undefined;
  }
  let onRenamed = () => {};

  return { signIn, noTeam, openLink, openTeamMode, openAccount, openPeople, signOut, isOpen: () => !gate.hidden, onRename: (fn) => (onRenamed = fn) };
}
