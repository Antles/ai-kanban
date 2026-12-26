// AI Kanban board UI. Plain ES modules, no build step.
import { icon, statusIcon, priorityIcon, statusName } from './icons.js';
import { esc, markdown, inline } from './markdown.js';
import { hue, initials } from './people.js';
import { groupActivity, runnerDoes } from './activity.js';
import { cardEdge, quietCard } from './card-state.js';
import { menuButton, bindMenus, menuIsOpen, openMenu, openMenuAt, openPalette, paletteIsOpen, closeMenu } from './menu.js';
import { fuzzyRank } from './fuzzy.js';
import { fileChip, imageHtml } from './media.js';
import { createTeamUi, joinSecret } from './team.js';
import { createTeamSettings } from './team-settings.js';
import { createLeadView, outHtml } from './lead.js';
import { TEAM_ACTIVITY } from './lead-team.js';
import { hereZone } from './updates.js';
import { sendKey, tradeSavedKey } from './key.js';

const STATUS_NAMES = { backlog: 'Backlog', todo: 'To Do', in_progress: 'In Progress', review: 'Review', done: 'Done' };
const STATUSES = Object.keys(STATUS_NAMES);
const PRIORITIES = ['urgent', 'high', 'medium', 'low'];
const TYPES = ['task', 'feature', 'bug', 'chore', 'spike'];
const TASK_KEY_RE = /^[A-Z][A-Z0-9]*-\d+$/;
const VIEWS = ['inbox', 'board', 'plan', 'review', 'loop', 'lead'];

const store = {
  get(key, fallback) {
    try {
      return localStorage.getItem(key) ?? fallback;
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {
      /* storage unavailable */
    }
  },
};

const state = {
  projects: [],
  projectKey: null,
  board: null,
  me: store.get('kanban.me', 'human'),
  directorKey: store.get('kanban.directorKey', ''),
  backups: null, // GET /api/board: when the board was last backed up, or why that failed
  refused: null, // why this board doesn't answer here at all: it has no sign-in yet
  auth: null, // GET /api/auth: how the server sees this board (Director or agent, locked or open)
  q: '',
  assignee: '',
  milestone: '', // '' = all, '__none__' = without milestone, otherwise a milestone id
  epic: '', // '' = all, '__none__' = no epic, otherwise an epic key
  sprint: '', // '' = all, '__none__' = unscheduled, '__active__', otherwise a sprint id
  flag: '', // '' = all, otherwise a key of FLAGS
  view: VIEWS.includes(store.get('kanban.view', 'board')) ? store.get('kanban.view', 'board') : 'board',
  plan: null,
  review: null, // tasks waiting in review, with handoffs
  loop: null, // autonomous project loop state
  loopExtras: null, // its runner, scoreboard, lessons and past runs (Loop view)
  inbox: null, // everything waiting on the human
  reviewing: null, // key of the task whose "request changes" box is open
  reviewDrafts: {}, // unsent feedback per task key
  reviewOpen: {}, // Review card details the Director opened or closed, per task key
  changesOpen: new Set(), // activity disclosures ("Show changes", "N more on…") left open, by data-open-id
  openSections: new Set(), // empty task sections opened from the add row (task view)
  refocus: null, // list input to refocus after the task modal re-renders
  sprintEditing: null, // sprint id being edited in the Plan view, or 'new'
  epicCreating: false,
  planDrag: null,
  msEditing: null, // milestone id being edited in the Milestones dialog, or 'new'
  task: null, // detail of the open task
  descEditing: false,
  activityOpen: store.get('kanban.activity', '0') === '1',
  drag: null,
  renderPending: false,
  taskStale: false,
  flash: new Set(),
};

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const els = {
  board: $('#board'),
  app: $('#app'),
  sidebar: $('#sidebar'),
  sidebarCollapse: $('#sidebar-collapse'),
  scrim: $('#sidebar-scrim'),
  drawerToggle: $('#drawer-toggle'),
  projectList: $('#project-list'),
  projectsSection: $('#projects-section'),
  viewNav: $('#view-nav'),
  projectSettings: $('#project-settings'),
  teamSettings: $('#team-settings'),
  crumbProject: $('#crumb-project'),
  crumbView: $('#crumb-view'),
  viewActions: $('#view-actions'),
  meAvatar: $('#me-avatar'),
  filters: $('#filters'),
  search: $('#search'),
  filterFields: $('#filter-fields'),
  filterButton: $('#filter-button'),
  filterCount: $('#filter-count'),
  filterPopover: $('#filter-popover'),
  filterChips: $('#filter-chips'),
  plan: $('#plan'),
  review: $('#review'),
  reviewCount: $('#review-count'),
  loop: $('#loop'),
  lead: $('#lead'),
  loopBadge: $('#loop-badge'),
  inbox: $('#inbox'),
  inboxCount: $('#inbox-count'),
  viewSwitch: $('#sidebar'),
  captureLink: $('#capture-link'),
  me: $('#me'),
  directorMode: $('#director-mode'),
  account: $('#account'),
  backupAlert: $('#backup-alert'),
  themeToggle: $('#theme-toggle'),
  live: $('#live'),
  activity: $('#activity'),
  activityList: $('#activity-list'),
  activityToggle: $('#activity-toggle'),
  modalRoot: $('#modal-root'),
  toasts: $('#toasts'),
};

// ------------------------------------------------------------------ helpers

function debounce(fn, ms) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

function ago(iso) {
  if (!iso) return '';
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  if (s < 86400 * 7) return `${Math.round(s / 86400)}d ago`;
  return new Date(iso).toLocaleDateString();
}

function fullDate(iso) {
  return iso ? new Date(iso).toLocaleString() : '';
}

function avatar(name) {
  return `<span class="avatar" style="--hue:${hue(name)}" title="${esc(name)}">${esc(initials(name))}</span>`;
}

function statusPill(status) {
  return `<span class="status-pill">${statusIcon(status, { decorative: true })}${esc(statusName(status))}</span>`;
}

// A priority as its icon (with a tooltip), optionally followed by its name.
function priorityBadge(priority, { withName = false } = {}) {
  return `<span class="prio prio-${esc(priority)}">${priorityIcon(priority)}${withName ? esc(priority) : ''}</span>`;
}

function taskLink(key) {
  return `<a class="task-link" href="#/${esc(key)}">${esc(key)}</a>`;
}

// A toast in the bottom-left corner. action: {label, run} adds a button (Undo) and keeps it up longer.
function toast(message, kind = '', { action } = {}) {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  const text = document.createElement('span');
  text.textContent = message;
  el.append(text);
  if (action) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action';
    btn.textContent = action.label;
    btn.addEventListener('click', () => {
      el.remove();
      action.run();
    });
    el.append(btn);
  }
  els.toasts.append(el);
  setTimeout(() => el.remove(), action ? 7000 : kind === 'error' ? 5000 : 2500);
}

// An empty view: an icon, one sentence, and the next thing to do.
function emptyState({ icon: name, title, text = '', action = '' }) {
  return `<div class="empty-view"><span class="empty-icon">${icon(name, { size: 20 })}</span>
    <div class="empty-title">${title}</div>${text ? `<p>${text}</p>` : ''}${action ? `<div class="empty-action">${action}</div>` : ''}</div>`;
}

// Placeholders while a view's data loads.
const sk = (width, cls = '') => `<span class="sk ${cls}" style="width:${width}"></span>`;
const skeletonCard = () => `<div class="card sk-card">${sk('45%')}${sk('90%', 'sk-title')}${sk('60%')}</div>`;
const SKELETONS = {
  board: () =>
    STATUSES.map(
      (s, i) => `<section class="column" aria-hidden="true"><header class="column-head">${sk('14px', 'sk-dot')}${sk('38%')}</header>
        <div class="cards">${Array.from({ length: [3, 4, 2, 1, 3][i] }, skeletonCard).join('')}</div></section>`,
    ).join(''),
  rows: (n) => `<ol class="plan-list">${Array.from({ length: n }, (_, i) => `<li class="plan-row sk-row">${sk('8px', 'sk-dot')}${sk('56px')}${sk(`${40 + ((i * 17) % 40)}%`)}</li>`).join('')}</ol>`,
  cards: (n) => Array.from({ length: n }, () => `<div class="review-card sk-block">${sk('30%')}${sk('70%', 'sk-title')}${sk('95%')}${sk('80%')}</div>`).join(''),
};

function skeleton(view) {
  const body =
    view === 'board'
      ? SKELETONS.board()
      : view === 'plan'
        ? `<div class="plan-main"><div class="plan-toolbar">${sk('90px', 'sk-title')}</div><section class="sprint">${SKELETONS.rows(5)}</section><section class="sprint sprint-unscheduled">${SKELETONS.rows(8)}</section></div>`
        : `<div class="review-main"><div class="plan-toolbar">${sk('90px', 'sk-title')}</div>${SKELETONS.cards(3)}</div>`;
  return `<div class="skeleton" aria-busy="true" aria-label="Loading">${body}</div>`;
}

const splitList = (value) => value.split(',').map((s) => s.trim()).filter(Boolean);
const splitLines = (value) => value.split('\n').map((s) => s.trim()).filter(Boolean);

// ---------------------------------------------------------------------- api

// `raw` sends a File/Blob as-is (attachments); everything else is JSON.
async function api(path, { method = 'GET', body, raw } = {}) {
  // The board is the Director's seat: it may tick Director criteria and prerequisites, and answer questions.
  // When the server has a DIRECTOR_KEY, the role also needs that key.
  const headers = { 'X-Agent': state.me || 'human', 'X-Role': 'director' };
  if (state.directorKey) headers['X-Director-Key'] = state.directorKey;
  if (raw) headers['Content-Type'] = raw.type;
  else if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(path, { method, headers, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
  const data = await res.json().catch(() => null);
  if (res.status === 401 && path !== '/api/session') {
    // Team mode may have been turned on, or this session ended, since the page loaded.
    if (path !== '/api/auth') await loadAuth();
    if (state.auth?.mode === 'team') askToSignIn();
    else openApiKeyModal();
    throw Object.assign(new Error(state.auth?.mode === 'team' ? 'Sign in first' : 'An API key is required'), { asked: true });
  }
  if (!res.ok) throw Object.assign(new Error(data?.error ?? `${res.status} ${res.statusText}`), { status: res.status });
  return data;
}

async function uploadFiles(key, files) {
  let uploaded = 0;
  for (const file of files) {
    const path = `/api/tasks/${key}/attachments?filename=${encodeURIComponent(file.name || 'pasted.png')}`;
    if (await attempt(api(path, { method: 'POST', raw: file }))) uploaded++;
  }
  if (uploaded) toast(`Attached ${uploaded} file${uploaded > 1 ? 's' : ''} to ${key}`);
}

async function attempt(promise) {
  try {
    return await promise;
  } catch (err) {
    if (!err.asked) toast(err.message, 'error'); // What asks for it is open already.
    return undefined;
  }
}

// ------------------------------------------------------------------ routing

function setHash() {
  const target = state.task ? state.task.key : state.projectKey;
  const hash = target ? `#/${target}` : '';
  if (location.hash !== hash) history.replaceState(null, '', hash || location.pathname);
}

async function applyHash() {
  const ref = decodeURIComponent(location.hash.replace(/^#\/?/, '')).toUpperCase();
  const taskKey = TASK_KEY_RE.test(ref) ? ref : null;
  // From a daily update: APP/B-001, APP/F-012 or APP/LEAD.
  const [, ofLead, item] = /^([A-Z][A-Z0-9]*)\/(LEAD|[BF]-\d+)$/.exec(ref) ?? [];
  const wanted = ofLead ?? (taskKey ? taskKey.replace(/-\d+$/, '') : ref);
  // A link to a project created since the page loaded.
  if (wanted && !state.projects.some((p) => p.key === wanted)) await loadProjects();
  const project =
    state.projects.find((p) => p.key === wanted) ??
    state.projects.find((p) => p.key === state.projectKey) ??
    state.projects.find((p) => p.key === store.get('kanban.project', '')) ??
    state.projects[0];
  if ((project?.key ?? null) !== state.projectKey || !state.board) await selectProject(project?.key ?? null);
  if (taskKey) await openTask(taskKey);
  else if (state.task) closeModal();
  if (ofLead && project?.key === ofLead) {
    setView('lead');
    if (item !== 'LEAD') await leadView.show(item);
  }
  setHash();
}

// ----------------------------------------------------------------- projects

async function loadProjects() {
  state.projects = (await attempt(api('/api/projects'))) ?? [];
  renderProjectPicker();
}

// A project's mark in the sidebar: its first letter on its own hue.
const projectMark = (p) => `<span class="project-mark" style="--hue:${hue(p.key)}" aria-hidden="true">${esc(p.key[0])}</span>`;

const VIEW_NAMES = { inbox: 'Inbox', board: 'Board', plan: 'Plan', review: 'Review', loop: 'Loop', lead: 'Lead' };

// The sidebar's project list; the current project carries its views (Board, Plan, Review) under it.
function renderProjectPicker() {
  const hasProjects = state.projects.length > 0;
  updateFilterVisibility();
  for (const el of [els.activityToggle, els.captureLink, els.projectSettings, $('[data-view="inbox"]', els.sidebar), els.viewNav]) el.hidden = !hasProjects;
  els.activity.hidden = !hasProjects || !state.activityOpen;
  els.projectList.innerHTML = state.projects
    .map(
      (p) => `<li class="project-entry${p.key === state.projectKey ? ' is-current' : ''}" data-entry="${esc(p.key)}">
        <button class="nav-item project-item" type="button" data-project="${esc(p.key)}" title="${esc(p.name)} (${esc(p.key)})"${
          p.key === state.projectKey ? ' aria-current="true"' : ''
        }>${projectMark(p)}<span class="nav-label">${esc(p.name)}</span></button></li>`,
    )
    .join('');
  showRole();
  // The views follow the current project in the list.
  $(`[data-entry="${CSS.escape(state.projectKey ?? '')}"]`, els.projectList)?.append(els.viewNav);
  renderLocation();
}

// The breadcrumb (Project › View) and the view's own actions in the top bar.
function renderLocation() {
  const project = state.projects.find((p) => p.key === state.projectKey);
  els.crumbProject.textContent = project?.name ?? '';
  els.crumbView.textContent = project ? VIEW_NAMES[state.view] : '';
  for (const btn of $$('[data-view]', els.sidebar)) {
    if (btn.dataset.view === state.view) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  }
  const actions = {
    board: [{ action: 'new-task', icon: 'plus', label: 'Task', shortcut: 'C' }],
    plan: [
      { action: 'new-sprint', icon: 'calendar-plus', label: 'Sprint' },
      { action: 'new-epic', icon: 'folder-plus', label: 'Epic' },
    ],
  }[state.view] ?? [];
  els.viewActions.innerHTML = project
    ? actions
        .map(
          (a) =>
            `<button class="btn" type="button" data-top-action="${a.action}" aria-label="New ${a.label.toLowerCase()}" title="New ${a.label.toLowerCase()}${a.shortcut ? ` (${a.shortcut})` : ''}"${a.shortcut ? ` aria-keyshortcuts="${a.shortcut}"` : ''}>${icon(a.icon, { size: 14 })}<span class="btn-label">${a.label}</span></button>`,
        )
        .join('')
    : '';
}

// The sidebar collapses to icons (remembered); below 860 px it's a drawer.
function setSidebarCollapsed(collapsed) {
  els.app.classList.toggle('sidebar-collapsed', collapsed);
  store.set('kanban.sidebar', collapsed ? 'collapsed' : 'open');
  const label = collapsed ? 'Expand the sidebar' : 'Collapse the sidebar';
  els.sidebarCollapse.setAttribute('aria-label', label);
  els.sidebarCollapse.title = label;
}

function setDrawer(open) {
  els.app.classList.toggle('drawer-open', open);
  els.scrim.hidden = !open;
  els.drawerToggle.setAttribute('aria-expanded', String(open));
  if (open) $('[aria-current="page"], .nav-item', els.sidebar)?.focus();
}

function bindSidebar() {
  setSidebarCollapsed(store.get('kanban.sidebar', 'open') === 'collapsed');
  els.sidebarCollapse.addEventListener('click', () => setSidebarCollapsed(!els.app.classList.contains('sidebar-collapsed')));
  els.drawerToggle.addEventListener('click', () => setDrawer(!els.app.classList.contains('drawer-open')));
  els.scrim.addEventListener('click', () => setDrawer(false));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && els.app.classList.contains('drawer-open')) {
      setDrawer(false);
      els.drawerToggle.focus();
    }
  });
  els.sidebar.addEventListener('click', (e) => {
    const project = e.target.closest('[data-project]')?.dataset.project;
    if (project) {
      closeModal();
      if (project !== state.projectKey) selectProject(project);
    }
    if (e.target.closest('[data-project], [data-view], #capture-link, #activity-toggle, #project-settings, #team-settings, #account, #director-mode')) setDrawer(false);
  });
  els.viewActions.addEventListener('click', (e) => {
    const action = e.target.closest('[data-top-action]')?.dataset.topAction;
    if (action === 'new-task') {
      const column = $('.column[data-status="todo"]', els.board);
      if (column) openQuickAdd(column);
    } else if (action === 'new-sprint') {
      state.sprintEditing = 'new';
      renderPlan();
    } else if (action === 'new-epic') {
      state.epicCreating = true;
      renderPlan();
    }
  });
}

async function selectProject(key) {
  state.projectKey = key;
  state.board = null;
  state.milestone = '';
  state.epic = '';
  state.sprint = '';
  state.flag = '';
  state.plan = null;
  state.review = null;
  state.loop = null;
  state.inbox = null;
  state.reviewing = null;
  if (key) store.set('kanban.project', key);
  renderProjectPicker();
  document.title = key ? `${state.projects.find((p) => p.key === key)?.name ?? key} · AI Kanban` : 'AI Kanban';
  renderView(); // the current view's loading state until its data arrives
  await loadBoard();
  if (state.activityOpen) loadActivity();
  setHash();
}

function projectForm(project = {}) {
  const editing = Boolean(project.key);
  return `
    <label class="field"><span>Key</span>
      <input name="key" required maxlength="10" pattern="[A-Za-z][A-Za-z0-9]{1,9}" value="${esc(project.key ?? '')}"
        ${editing ? 'disabled' : 'autofocus'} placeholder="APP" style="text-transform:uppercase">
      <small>Prefix for task keys, e.g. APP-12. 2–10 letters/digits.</small>
    </label>
    <label class="field"><span>Name</span><input name="name" maxlength="200" value="${esc(project.name ?? '')}" placeholder="My App" ${editing ? 'autofocus' : ''}></label>
    <label class="field"><span>Description</span><textarea name="description" rows="3" placeholder="Optional — agents can read this for context">${esc(project.description ?? '')}</textarea></label>
    <label class="field"><span>Agent brief</span><textarea name="agent_brief" rows="6" placeholder="Standing instructions every agent gets when it claims a task. E.g.&#10;- TypeScript strict mode; no new dependencies without asking&#10;- Design notes live in docs/; read docs/architecture.md first&#10;- Run npm test before submitting">${esc(project.agent_brief ?? '')}</textarea>
      <small>Markdown. Sent with every claim, so agents follow your conventions without being told each time.</small></label>`;
}

// Project rules edited as rows of small forms. Column keys may be dotted ("match.labels").
// type: text (default), textarea, checkbox, list (comma-separated), number.
const SETTING_EDITORS = {
  brief_sections: {
    title: 'Brief sections',
    hint: 'Extra standing rules for some tasks only (frontend, API, docs…). Each is appended to the agent brief in the briefing of every task it matches: all the conditions you fill in must hold.',
    columns: [
      { key: 'title', label: 'Heading', placeholder: 'Frontend tasks' },
      { key: 'match.labels', label: 'Labels (any of)', type: 'list', placeholder: 'frontend' },
      { key: 'match.epic', label: 'Epic (key or title)', placeholder: 'APP-4' },
      { key: 'match.type', label: 'Types', type: 'list', placeholder: 'bug, feature' },
      { key: 'body', label: 'Rules (Markdown)', type: 'textarea', placeholder: '- Use the components in src/ui/; no inline styles\n- Run npm run lint before submitting' },
    ],
  },
  protected_paths: {
    title: 'Protected paths',
    hint: 'Files agents must not change. A submit touching one is flagged in red, unless the task has the unlocking label. In a hands-off project they are open to agents: a change is noted for the reviewer, not flagged.',
    columns: [
      { key: 'glob', label: 'Glob', placeholder: 'tests/golden/**', grow: true },
      { key: 'unlock_label', label: 'Unlocked by label', placeholder: 'golden-change' },
    ],
  },
  reference_patterns: {
    title: 'Rule IDs',
    hint: 'IDs your docs define and tasks cite (like R-AUTH-2). With a repository, each ID in a task links to its line in the source doc, and IDs the doc no longer has are flagged.',
    columns: [
      { key: 'regex', label: 'Pattern (regex)', placeholder: 'R-[A-Z]+-\\d+' },
      { key: 'source', label: 'Defined in', placeholder: 'docs/auth.md', grow: true },
    ],
  },
  glossary: {
    title: 'Glossary',
    hint: 'The words to use. Task text and handoffs using an avoided word get a warning (whole words, any case; never blocking).',
    columns: [
      { key: 'term', label: 'Term', placeholder: 'Customer' },
      { key: 'avoid', label: 'Avoid', type: 'list', placeholder: 'user, client', grow: true },
      { key: 'allow', label: 'But allow', type: 'list', placeholder: 'user agent' },
    ],
    extra: (project) => `<div class="glossary-import">
      <label class="field grow"><span>Import from a CONTEXT.md-style file</span>
        <textarea data-import="markdown" rows="3" placeholder="Paste **Term**: blocks with _Avoid_: lines${project.repo_path || project.repo_source === 'runner' ? ', or import a repo file' : ''}"></textarea></label>
      <div class="actions">
        ${project.repo_path || project.repo_source === 'runner' ? '<input data-import="path" value="CONTEXT.md" aria-label="Repo file" spellcheck="false">' : ''}
        <button type="button" class="btn" data-action="import-glossary">Import (replaces the list)</button>
      </div>
    </div>`,
  },
  checks: {
    title: 'Checks',
    hint: 'Commands agents run before submitting and report in their handoff. Missing or failed required checks show as warnings in Review. With “Prove work with the runner” on (under Repository), the runner runs the required ones itself. The board never runs anything.',
    columns: [
      { key: 'name', label: 'Name', placeholder: 'unit tests' },
      { key: 'command', label: 'Command', placeholder: 'npm test', grow: true },
      { key: 'required', label: 'Always required', type: 'checkbox', default: true },
      { key: 'required_when_paths', label: 'Or required when these change', type: 'list', placeholder: 'src/billing/**, *.sql', grow: true },
    ],
  },
};

const getPath = (o, key) => key.split('.').reduce((v, k) => v?.[k], o);
function setPath(o, key, value) {
  const parts = key.split('.');
  let cur = o;
  for (const k of parts.slice(0, -1)) cur = cur[k] ??= {};
  cur[parts.at(-1)] = value;
}

function settingRowHtml(spec, row = {}) {
  const cell = (c) => {
    const v = getPath(row, c.key);
    const attrs = `data-col="${c.key}" data-type="${c.type ?? 'text'}" placeholder="${esc(c.placeholder ?? '')}"`;
    if (c.type === 'checkbox') {
      const on = v === undefined ? c.default === true : v === true;
      return `<label class="field check"><input type="checkbox" ${attrs} ${on ? 'checked' : ''}><span>${esc(c.label)}</span></label>`;
    }
    const value = Array.isArray(v) ? v.join(', ') : (v ?? '');
    const input =
      c.type === 'textarea'
        ? `<textarea rows="3" ${attrs}>${esc(value)}</textarea>`
        : `<input ${c.type === 'number' ? 'type="number"' : ''} ${attrs} value="${esc(value)}">`;
    return `<label class="field${c.grow ? ' grow' : ''}${c.type === 'textarea' ? ' wide' : ''}"><span>${esc(c.label)}</span>${input}</label>`;
  };
  return `<div class="setting-row">${spec.columns.map(cell).join('')}
    <button type="button" class="icon-btn small" data-action="remove-row" aria-label="Remove">${icon('x', { size: 14 })}</button></div>`;
}

function settingsEditorsHtml(project) {
  return Object.entries(SETTING_EDITORS)
    .map(([key, spec]) => {
      const rows = project[key] ?? [];
      return `<details class="settings-group" data-rows="${key}" ${rows.length ? 'open' : ''}>
        <summary>${esc(spec.title)}${rows.length ? ` <span class="count">${rows.length}</span>` : ''}</summary>
        <p class="muted small">${spec.hint}</p>
        <div class="rows">${rows.map((r) => settingRowHtml(spec, r)).join('')}</div>
        <button type="button" class="btn btn-ghost" data-action="add-row">${icon('plus', { size: 14 })}Add</button>
        ${spec.extra ? spec.extra(project) : ''}
      </details>`;
    })
    .join('');
}

const REQUIRABLE = ['priority', 'estimate', 'epic', 'criteria', 'labels'];

function fieldRulesHtml(project) {
  const req = project.required_fields ?? [];
  const est = project.allowed_estimates ?? [];
  return `<details class="settings-group" ${req.length || est.length ? 'open' : ''}>
    <summary>Task fields</summary>
    <p class="muted small">Fields agents must fill in when they create tasks (tasks you add here are exempt; the “Missing required fields” filter finds gaps).</p>
    <div class="setting-row">
      <div class="field"><span>Required on create</span><div class="check-row">${REQUIRABLE.map(
        (f) => `<label class="field check"><input type="checkbox" name="required_fields" value="${f}" ${req.includes(f) ? 'checked' : ''}><span>${f}</span></label>`,
      ).join('')}</div></div>
      <label class="field grow"><span>Allowed estimates</span><input name="allowed_estimates" value="${esc(est.join(', '))}" placeholder="1, 2, 3, 5, 8 (empty: any)"></label>
      <label class="field"><span>Flag claims idle for (hours)</span><input name="stale_claim_hours" type="number" min="0" step="any" value="${esc(project.stale_claim_hours ?? 24)}"></label>
      <label class="field" title="The label notes from the Capture page get"><span>Capture label</span><input name="capture_label" value="${esc(project.capture_label ?? 'capture')}" placeholder="capture" spellcheck="false"></label>
    </div>
  </details>`;
}

const REVIEWER_RULES = [
  { value: 'different_agent', label: 'A different agent', hint: 'Anyone but the agent that did the work' },
  { value: 'different_vendor', label: 'Another vendor', hint: 'Say, Gemini reviews what Claude built' },
  { value: 'different_owner', label: 'Another owner', hint: "Someone else's agent, or someone else" },
];

// A menu in the settings form: its choice goes in a hidden field, and the menu is drawn again with the focus still on it.
function picked(menu, field, value, html) {
  $(`[name="${field}"]`, els.modalRoot).value = value;
  $(`[data-menu="${menu}"]`, els.modalRoot).outerHTML = html;
  $(`[data-menu="${menu}"]`, els.modalRoot).focus();
}

function reviewerRuleMenu(value) {
  return menuButton('reviewer-rule', {
    label: 'Who may review',
    // On a personal board every agent is yours.
    options: REVIEWER_RULES.filter((r) => r.value !== 'different_owner' || state.auth?.mode === 'team'),
    value,
    onChange: (rule) => picked('reviewer-rule', 'reviewer_rule', rule, reviewerRuleMenu(rule)),
  });
}

function reviewRulesHtml(project) {
  const rule = project.reviewer_rule ?? 'different_agent';
  return `<details class="settings-group" ${project.hands_off || project.claim_ttl_minutes || project.max_review_rounds || rule !== 'different_agent' ? 'open' : ''}>
    <summary>Hands-off &amp; autonomy</summary>
    <p class="muted small">Nothing waits for you. Agents submit their work instead of closing it, and a different agent checks it and
      accepts it or sends it back (<code>review_task</code>), flagged handoffs and <code>[director]</code> criteria included. Questions
      don't park tasks, agents tick setup steps and record decisions themselves, and protected paths are open to them (the
      reviewer sees which ones changed). Only a task you set to
      “I review it” still waits for you.</p>
    <div class="setting-row">
      <label class="field check"><input type="checkbox" name="hands_off" ${project.hands_off ? 'checked' : ''}><span>Agents run this project without me</span></label>
    </div>
    <div class="setting-row">
      <div class="field"><span>Who may review</span>${reviewerRuleMenu(rule)}<input type="hidden" name="reviewer_rule" value="${esc(rule)}"></div>
      <p class="muted small grow">With another vendor or owner, someone else reviews every task, also when hands-off is off. The board tells you when
        nobody can.</p>
    </div>
    <div class="setting-row">
      <label class="field"><span>Claim TTL (minutes, 0 = off)</span><input name="claim_ttl_minutes" type="number" min="0" step="1" value="${esc(project.claim_ttl_minutes ?? 0)}"></label>
      <label class="field"><span>Max review rounds (0 = unlimited)</span><input name="max_review_rounds" type="number" min="0" max="50" step="1" value="${esc(project.max_review_rounds ?? 0)}"></label>
    </div>
    <div class="setting-row">
      <label class="field"><span>Projects that use what this one makes</span><input name="user_projects" value="${esc((project.user_projects ?? []).join(', '))}" placeholder="APP, WEB" spellcheck="false">
        <small>The project lead also reads what went wrong there. It shows here, so name only projects whose history may be seen in this one.</small></label>
    </div>
    <div class="setting-row">
      <label class="field check"><input type="checkbox" name="research_sees_code" ${project.research_sees_code ? 'checked' : ''}><span>The project lead may have the code at hand while it reads the web</span></label>
      <p class="muted small grow">Then it can tell what the product does already. But a web page could try to get some of the code into a search or an address: turn it on for
        public code, and leave it off for private code.</p>
    </div>
  </details>`;
}

const REPO_SOURCES = [
  { value: 'disk', label: "On this board's own disk" },
  { value: 'runner', label: 'On another machine, read through its runner' },
];

function repoSourceMenu(value) {
  return menuButton('repo-source', {
    label: 'Where the code is',
    options: REPO_SOURCES,
    value,
    onChange: (source) => {
      const root = els.modalRoot;
      picked('repo-source', 'repo_source', source, repoSourceMenu(source));
      for (const el of $$('[data-repo-source]', root)) el.hidden = el.dataset.repoSource !== source;
      $('.repo-status', root).textContent = '';
    },
  });
}

// What happens to accepted work: merge_queue and pull_requests, of which only one can be on.
const LANDINGS = [
  { value: 'none', label: 'It is done' },
  { value: 'merge', label: 'The runner merges it', hint: 'Into the base branch, tested first' },
  { value: 'github', label: 'It becomes a pull request on GitHub' },
  { value: 'gitlab', label: 'It becomes a merge request on GitLab', hint: 'GitLab.com or your own server' },
];
const landingOf = (project) => project.pull_requests ?? (project.merge_queue ? 'merge' : 'none');

function landingMenu(value) {
  return menuButton('landing', {
    label: 'When work is accepted',
    options: LANDINGS,
    value,
    onChange: (landing) => {
      picked('landing', 'landing', landing, landingMenu(landing));
      for (const el of $$('[data-landing]', els.modalRoot)) el.hidden = el.dataset.landing !== landing;
    },
  });
}

function repoSettingsHtml(project) {
  const source = project.repo_source ?? 'disk';
  const landing = landingOf(project);
  const after = (which) => `data-landing="${which}"${which === landing ? '' : ' hidden'}`;
  const only = (which) => `data-repo-source="${which}"${which === source ? '' : ' hidden'}`;
  return `<details class="settings-group" ${project.repo_path || source === 'runner' ? 'open' : ''}>
    <summary>Repository</summary>
    <p class="muted small">The project's git checkout, read-only. With it, submits are checked against git (commit exists, files changed,
      protected paths, task scope) and briefings warn when context docs changed after a task was written.</p>
    <div class="setting-row">
      <div class="field"><span>Where the code is</span>${repoSourceMenu(source)}<input type="hidden" name="repo_source" value="${esc(source)}"></div>
    </div>
    <p class="muted small" ${only('runner')}>Run <code>npm run runner -- --repo ${esc(project.key)}=~/path/to/the/code${location.origin === 'http://localhost:8080' ? '' : ` --url ${esc(location.origin)}`}</code> on the machine that has it${state.auth?.mode === 'team' ? ', with a token from Team settings, under Machines' : ''}, or list it
      in <code>repos.json</code> there. It connects to this board, so nothing has to be able to reach that machine, and it
      answers questions about that repo only. While it's away, agents can still claim and submit; the board says what it couldn't check,
      and checks it once the runner is back.</p>
    <div class="setting-row">
      <label class="field grow" ${only('disk')}><span>Repo path (absolute)</span><input name="repo_path" value="${esc(project.repo_path ?? '')}" placeholder="/Users/you/Developer/my-app" spellcheck="false"></label>
      <label class="field"><span>Base branch</span><input name="base_branch" value="${esc(project.base_branch ?? '')}" placeholder="main" spellcheck="false"></label>
      <button type="button" class="btn" data-action="check-repo">Check</button>
    </div>
    <div class="repo-status small"></div>
    <p class="muted small">The runner (<code>npm run runner -- ${esc(project.key)}</code>) works on your machine, next to the repo. It checks out the exact
      commit an agent submitted, runs the required checks there, and sends work that fails straight back. Loops started with
      <code>npm run loop</code> or <code>npm run loop:agent</code> start it for you.</p>
    <div class="setting-row">
      <div class="field"><span>When work is accepted</span>${landingMenu(landing)}<input type="hidden" name="landing" value="${esc(landing)}"></div>
      <p class="muted small grow" ${after('none')}>Nothing is merged or pushed.</p>
      <p class="muted small grow" ${after('merge')}>On the runner's machine. Each merge has to pass the checks before it lands. Nothing is pushed.</p>
      <label class="field" ${after('merge')}><span>Largest batch</span><input name="merge_batch_size" type="number" min="1" max="20" step="1" value="${esc(project.merge_batch_size ?? 1)}" title="Accepted merges tested together (1 = off, one at a time)"></label>
${['github', 'gitlab']
        .map(
          (h) => `      <p class="muted small grow" ${after(h)}>The runner pushes it to a branch of its own (<code>kanban/${esc(project.key.toLowerCase())}-12</code>) on the repo's
        <code>origin</code>, never to the base branch and never with force.${state.auth?.mode === 'team' ? ' On a team board that happens before the review, so that a reviewer on another machine can get it.' : ''} The ${GIT_HOSTS[h].pull} shows the summary, the evidence for each
        criterion, the review and the checks, to everyone who can see that repository. It uses ${
          h === 'github'
            ? 'the login on the runner’s machine (<code>gh auth login</code>)'
            : 'an access token from the <code>.env</code> on the runner’s machine (<code>KANBAN_GITLAB_TOKEN</code>, and <code>KANBAN_GITLAB_URL</code> for your own server)'
        }, which the board never sees. The runner then looks there every minute: merged work
        is done, and work that somebody closes or asks to change goes back to its agent.</p>`,
        )
        .join('\n')}
    </div>
    <div class="setting-row" ${after('merge')}>
      <label class="field check"><input type="checkbox" name="merge_rounds" ${project.merge_rounds !== false ? 'checked' : ''}><span>A project lead brings finished rounds from the base branch to the main branch by itself, after a final review. The first one takes along what is on your main branch and was never pushed</span></label>
      <label class="field"><span>Main branch (without one, rounds go nowhere)</span><input name="main_branch" value="${esc(project.main_branch ?? '')}" spellcheck="false"></label>
    </div>
    <div class="setting-row" ${after('merge')}>
      <label class="field"><span>Words that name no other project here (one per line)</span><textarea name="ordinary_words" rows="${Math.min(8, Math.max(2, (project.ordinary_words ?? []).length))}" placeholder="calendar" spellcheck="false">${esc((project.ordinary_words ?? []).join('\n'))}</textarea>
        <small>A finished round isn’t pushed with the name or key of another project in it. These are only words here, so they stop nothing: an agent said so, and another one agreed. Take a
          word out, and it stops a round again. Keys, tokens and your home folder always do.</small></label>
    </div>
    <div class="setting-row">
      <label class="field check"><input type="checkbox" name="verification" ${project.verification ? 'checked' : ''}><span>Prove work with the runner</span></label>
      <label class="field grow"><span>Setup command (runs before the checks in a clean checkout)</span><input name="setup_command" value="${esc(project.setup_command ?? '')}" placeholder="npm ci" spellcheck="false"></label>
    </div>
${
      state.auth?.mode === 'team'
        ? ''
        : `    <div class="setting-row">
      <label class="field grow"><span>After a merge into the main branch, run</span><input name="deliver_command" value="${esc(project.deliver_command ?? '')}" placeholder="npm run deploy" spellcheck="false">
        <small>Leave it empty, and nothing reaches your users by itself. With a command, the project lead brings them finished work: each time work that passed its review is on the main branch, the
          runner starts this in the repo on its machine, as you. ${
            state.auth?.director_key_required
              ? 'Only you can set this, not an agent.'
              : 'Agents are refused when they set this. But names on this board are only claims, so any program that can reach it can act as you and set it, as with the checks and the setup command. Set a Director key (<code>KANBAN_DIRECTOR_KEY</code>) if you don’t want that.'
          }</small></label>
    </div>`
    }
  </details>`;
}

async function importGlossary(form, project) {
  const markdown = $('[data-import="markdown"]', form).value.trim();
  const path = $('[data-import="path"]', form)?.value.trim();
  if (!markdown && !path) return toast('Paste the glossary first', 'error');
  const body = markdown ? { markdown } : { path };
  const updated = await attempt(api(`/api/projects/${project.key}/glossary/import`, { method: 'POST', body }));
  if (!updated) return;
  toast(`Imported ${updated.imported} glossary terms`);
  await loadProjects();
  const group = $('[data-rows="glossary"]', form);
  $('.rows', group).innerHTML = updated.glossary.map((g) => settingRowHtml(SETTING_EDITORS.glossary, g)).join('');
  $('[data-import="markdown"]', form).value = '';
  project.glossary = updated.glossary;
}

async function checkRepo(form, key) {
  const out = $('.repo-status', form);
  const value = form.elements.repo_path.value.trim();
  const viaRunner = form.elements.repo_source.value === 'runner';
  if (viaRunner && state.projects.find((p) => p.key === key)?.repo_source !== 'runner') {
    out.textContent = 'Save first: a runner is only asked about projects whose code is with one.';
    return;
  }
  if (!viaRunner && !value) {
    out.innerHTML = '';
    return;
  }
  out.textContent = 'Checking…';
  const res = await attempt(api(`/api/projects/${key}/repo${viaRunner ? '' : `?path=${encodeURIComponent(value)}`}`));
  if (!res) return;
  out.innerHTML = res.ok
    ? `<span class="ok">${icon('check', { size: 14 })} ${viaRunner ? 'A runner has it.' : 'Git repo.'}</span> ${esc(res.base)} is at ${copyCode(res.base_head?.sha ?? '', (res.base_head?.sha ?? '').slice(0, 8))} “${esc(res.base_head?.subject ?? '')}”`
    : `<span class="bad">${icon('x', { size: 14 })} ${esc(res.error)}</span>`;
}

function collectSettings(form) {
  const out = {};
  for (const group of $$('[data-rows]', form)) {
    out[group.dataset.rows] = $$('.setting-row', group)
      .map((rowEl) => {
        const row = {};
        let filled = false;
        for (const input of $$('[data-col]', rowEl)) {
          const type = input.dataset.type;
          let value;
          if (type === 'checkbox') value = input.checked;
          else if (type === 'list') value = splitList(input.value);
          else if (type === 'number') value = input.value === '' ? undefined : Number(input.value);
          else value = input.value.trim() || undefined;
          if (value === undefined || (Array.isArray(value) && !value.length)) continue;
          if (type !== 'checkbox') filled = true;
          setPath(row, input.dataset.col, value);
        }
        return filled ? row : null;
      })
      .filter(Boolean);
  }
  return out;
}

function openProjectModal(project) {
  const editing = Boolean(project);
  openModal(`
    <form class="modal project-modal" data-form="project">
      <div class="modal-head"><h2>${editing ? 'Project settings' : 'New project'}</h2><span class="spacer"></span><button type="button" class="icon-btn" data-close aria-label="Close">${icon('x')}</button></div>
      <div class="modal-body">
        ${projectForm(project)}
        ${
          editing
            ? `<p class="muted small export-line">Snapshot for your repo: <a href="/api/projects/${encodeURIComponent(project.key)}/export.md" target="_blank" rel="noopener">board as Markdown</a>
                (read-only; sync tasks back in with <code>POST /api/projects/${esc(project.key)}/import</code> or the MCP <code>import_tasks</code> tool, keyed on External ID).</p>`
            : ''
        }
        ${editing ? `<h3 class="settings-title">Rules for agents</h3>${fieldRulesHtml(project)}${reviewRulesHtml(project)}${repoSettingsHtml(project)}${settingsEditorsHtml(project)}` : ''}
        <div class="actions">
          ${editing ? '<button type="button" class="btn btn-danger left" data-action="delete-project">Delete project</button>' : ''}
          <button type="button" class="btn" data-close>Cancel</button>
          <button class="btn btn-primary">${editing ? 'Save' : 'Create project'}</button>
        </div>
      </div>
    </form>`);
  const form = $('form', els.modalRoot);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(form));
    const saved = editing
      ? await attempt(
          api(`/api/projects/${project.key}`, {
            method: 'PATCH',
            body: {
              name: data.name,
              description: data.description,
              agent_brief: data.agent_brief,
              ...collectSettings(form),
              required_fields: $$('[name="required_fields"]:checked', form).map((el) => el.value),
              allowed_estimates: splitList(data.allowed_estimates).map(Number),
              stale_claim_hours: data.stale_claim_hours === '' ? 24 : Number(data.stale_claim_hours),
              claim_ttl_minutes: data.claim_ttl_minutes === '' ? 0 : Number(data.claim_ttl_minutes),
              max_review_rounds: data.max_review_rounds === '' ? 0 : Number(data.max_review_rounds),
              capture_label: data.capture_label.trim() || null,
              // Only when changed: one that was deleted since would get in the way of other edits.
              ...(splitList(data.user_projects).join() !== (project.user_projects ?? []).join() && { user_projects: splitList(data.user_projects) }),
              hands_off: form.elements.hands_off.checked,
              ...(form.elements.research_sees_code.checked !== Boolean(project.research_sees_code) && { research_sees_code: form.elements.research_sees_code.checked }),
              ...(data.reviewer_rule !== (project.reviewer_rule ?? 'different_agent') && { reviewer_rule: data.reviewer_rule }),
              // Only when changed: they need a repo and a required check, which other edits shouldn't trip over.
              ...(form.elements.verification.checked !== Boolean(project.verification) && { verification: form.elements.verification.checked }),
              ...(data.landing !== landingOf(project) && { merge_queue: data.landing === 'merge', pull_requests: GIT_HOSTS[data.landing] ? data.landing : null }),
              ...((data.merge_batch_size === '' ? 1 : Number(data.merge_batch_size)) !== (project.merge_batch_size ?? 1) && { merge_batch_size: data.merge_batch_size === '' ? 1 : Number(data.merge_batch_size) }),
              ...((data.setup_command.trim() || null) !== (project.setup_command || null) && { setup_command: data.setup_command.trim() || null }),
              ...(data.deliver_command !== undefined && (data.deliver_command.trim() || null) !== (project.deliver_command || null) && { deliver_command: data.deliver_command.trim() || null }),
              // Only re-validate the repo when it changed, so an unreachable path doesn't block other edits.
              ...((data.repo_path.trim() || null) !== project.repo_path && { repo_path: data.repo_path.trim() || null }),
              ...(data.repo_source !== (project.repo_source ?? 'disk') && { repo_source: data.repo_source }),
              ...((data.base_branch.trim() || null) !== project.base_branch && { base_branch: data.base_branch.trim() || null }),
              ...(form.elements.merge_rounds.checked !== (project.merge_rounds !== false) && { merge_rounds: form.elements.merge_rounds.checked }),
              ...((data.main_branch.trim() || null) !== (project.main_branch ?? null) && { main_branch: data.main_branch.trim() || null }),
              // Only when changed: agents can have agreed on a word while this form was open.
              ...(splitLines(data.ordinary_words).join('\n') !== (project.ordinary_words ?? []).join('\n') && { ordinary_words: splitLines(data.ordinary_words) }),
            },
          }),
        )
      : await attempt(api('/api/projects', { method: 'POST', body: data }));
    if (!saved) return;
    closeModal();
    await loadProjects();
    await selectProject(saved.key);
  });
  form.addEventListener('click', (e) => {
    const action = e.target.closest('[data-action]')?.dataset.action;
    if (action === 'add-row') {
      const group = e.target.closest('[data-rows]');
      $('.rows', group).insertAdjacentHTML('beforeend', settingRowHtml(SETTING_EDITORS[group.dataset.rows]));
      $('.rows .setting-row:last-child input', group)?.focus();
    } else if (action === 'remove-row') {
      e.target.closest('.setting-row').remove();
    } else if (action === 'check-repo') {
      checkRepo(form, project.key);
    } else if (action === 'import-glossary') {
      importGlossary(form, project);
    }
  });
  if (project?.repo_path || project?.repo_source === 'runner') checkRepo(form, project.key);
  const del = $('[data-action="delete-project"]', form);
  del?.addEventListener('click', () =>
    confirmClick(del, `Delete ${project.key} and all its tasks?`, async () => {
      if (!(await attempt(api(`/api/projects/${project.key}`, { method: 'DELETE' })))) return;
      closeModal();
      state.projectKey = null;
      await loadProjects();
      await applyHash();
      toast(`Deleted project ${project.key}`);
    }),
  );
}

// -------------------------------------------------------------------- board

async function loadBoard() {
  if (!state.projectKey) {
    state.board = null;
    renderBoard();
    return;
  }
  if (!state.board) renderBoard();
  const board = await attempt(api(`/api/projects/${state.projectKey}/board`));
  if (!board) return;
  state.board = board;
  renderFilters();
  if ($('[data-dialog="milestones"]', els.modalRoot) && !state.msEditing) renderMilestonesModal();
  renderReviewCount();
  renderBoard();
  await loadInbox();
  await loadLoop();
  if (state.view === 'plan') await loadPlan();
  if (state.view === 'review') await loadReview();
  if (state.view === 'lead') await leadView.load();
}

const refreshBoard = debounce(loadBoard, 120);

// ------------------------------------------------------------------ filters

// The filters in the Filters popover. options() returns [] when a filter has nothing to choose from
// on this project or view, and the filter is then hidden.
const FILTERS = [
  { key: 'assignee', label: 'Assignee', options: assigneeFilterOptions },
  { key: 'epic', label: 'Epic', options: epicFilterOptions },
  { key: 'sprint', label: 'Sprint', options: sprintFilterOptions },
  { key: 'milestone', label: 'Milestone', options: milestoneFilterOptions },
  { key: 'flag', label: 'Flag', options: flagFilterOptions },
];

// The popover's menus, one per filter that applies. Values the board no longer has are dropped first.
function renderFilters() {
  const epics = state.board?.epics ?? [];
  const sprints = state.board?.sprints ?? [];
  const milestones = state.board?.milestones ?? [];
  if (state.epic && state.epic !== '__none__' && !epics.some((e) => e.key === state.epic)) state.epic = '';
  if (state.sprint && !['__none__', '__active__'].includes(state.sprint) && !sprints.some((x) => String(x.id) === state.sprint)) state.sprint = '';
  if (state.milestone && state.milestone !== '__none__' && !milestones.some((m) => String(m.id) === state.milestone)) state.milestone = '';
  els.filterFields.innerHTML = FILTERS.map((f) => {
    const options = f.options();
    return options.length
      ? `<div class="field"><span>${esc(f.label)}</span>${menuButton(`filter-${f.key}`, {
          label: f.label,
          options,
          value: state[f.key],
          onChange: (value) => setFilter(f.key, value),
        })}</div>`
      : '';
  }).join('');
  renderFilterState();
}

// The Inbox ignores filters, so it shows neither search nor Filters.
function updateFilterVisibility() {
  els.filters.hidden = !state.projects.length || state.view === 'inbox';
  renderFilterState();
}

// The count on the Filters button and a removable chip per active filter.
function renderFilterState() {
  const active = FILTERS.map((f) => [f.key, f.options(), f.label]).filter(([key, options]) => state[key] && options.length);
  els.filterCount.hidden = !active.length;
  els.filterCount.textContent = active.length ? `· ${active.length}` : '';
  els.filterButton.classList.toggle('active', active.length > 0);
  const chips = active.map(([key, options, label]) => {
    const text = options.find((o) => o.value === state[key])?.label ?? state[key];
    return `<span class="filter-chip">${esc(label)}: <b>${esc(text)}</b><button type="button" class="icon-btn small" data-remove-filter="${key}" aria-label="Remove filter ${esc(label)}: ${esc(text)}">${icon('x', { size: 12 })}</button></span>`;
  });
  els.filterChips.hidden = !chips.length || els.filters.hidden;
  els.filterChips.innerHTML = chips.length ? `${chips.join('')}<button type="button" class="btn btn-ghost small" data-remove-filter="all">Clear all</button>` : '';
}

function setFilter(key, value) {
  state[key] = value;
  renderFilters();
  renderView();
}

function clearFilters() {
  for (const f of FILTERS) state[f.key] = '';
  renderFilters();
  renderView();
}

function setFilterPopover(open) {
  els.filterPopover.hidden = !open;
  els.filterButton.setAttribute('aria-expanded', String(open));
  if (open) $('[data-menu]', els.filterPopover)?.focus();
}

function bindFilters() {
  els.filterButton.addEventListener('click', () => setFilterPopover(els.filterPopover.hidden));
  $('#filter-clear').addEventListener('click', () => {
    clearFilters();
    setFilterPopover(false);
    els.filterButton.focus();
  });
  els.filterPopover.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || menuIsOpen()) return;
    e.stopPropagation();
    setFilterPopover(false);
    els.filterButton.focus();
  });
  document.addEventListener('mousedown', (e) => {
    if (!els.filterPopover.hidden && !e.target.closest('.filter-menu, .menu')) setFilterPopover(false);
  });
  // Actions offered by empty states and chips anywhere on the page.
  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-action]');
    const action = el?.dataset.action;
    if (action === 'go-board') setView('board');
    else if (action === 'clear-filters') clearFilters();
    else if (action === 'why-blocked') explainBlocked(el.dataset.key);
  });
  // The phone's column switcher jumps to a column; swiping keeps it in step.
  $('#status-switcher')?.addEventListener('click', (e) => {
    const status = e.target.closest('[data-jump]')?.dataset.jump;
    if (status) $(`.column[data-status="${status}"]`, els.board)?.scrollIntoView({ behavior: 'smooth', inline: 'start', block: 'nearest' });
  });
  els.board.addEventListener('scroll', debounce(markSwitcher, 60));
  els.filterChips.addEventListener('click', (e) => {
    const key = e.target.closest('[data-remove-filter]')?.dataset.removeFilter;
    if (key === 'all') clearFilters();
    else if (key) setFilter(key, '');
  });
}

function renderView() {
  renderFilterState();
  if (state.view === 'plan') renderPlan();
  else if (state.view === 'review') renderReview();
  else if (state.view === 'loop') renderLoop();
  else if (state.view === 'lead') leadView.render();
  else if (state.view === 'inbox') renderInbox();
  else renderBoard();
}

function setView(view) {
  state.view = view;
  store.set('kanban.view', view);
  renderLocation();
  renderStatusSwitcher();
  els.board.hidden = view !== 'board';
  els.plan.hidden = view !== 'plan';
  els.review.hidden = view !== 'review';
  els.loop.hidden = view !== 'loop';
  els.lead.hidden = view !== 'lead';
  els.inbox.hidden = view !== 'inbox';
  renderFilters();
  updateFilterVisibility();
  if (view === 'plan') loadPlan();
  else if (view === 'review') loadReview();
  else if (view === 'loop') loadLoop();
  else if (view === 'lead') leadView.load();
  else if (view === 'inbox') loadInbox();
  else renderBoard();
}

const epicOf = (key) => state.board?.epics.find((e) => e.key === key);

function epicChip(key) {
  if (!key) return '';
  const epic = epicOf(key);
  return `<span class="epic-chip" style="--hue:${hue(key)}" title="Epic ${esc(key)}">${esc(epic?.title ?? key)}</span>`;
}

function estimateBadge(t) {
  return t.estimate === null || t.estimate === undefined
    ? ''
    : `<span class="estimate" title="${t.estimate} story point${t.estimate === 1 ? '' : 's'}">${t.estimate} pt${t.estimate === 1 ? '' : 's'}</span>`;
}

// At most `max` label chips, then "+N" with every label in its tooltip.
function labelChips(labels, max = 3) {
  if (!labels.length) return '';
  const extra = labels.length - max;
  return `<div class="labels">${labels
    .slice(0, max)
    .map((l) => `<span class="label">${esc(l)}</span>`)
    .join('')}${extra > 0 ? `<span class="label label-more" title="${esc(labels.join(', '))}">+${extra}</span>` : ''}</div>`;
}

// A colored dot for an epic, as menus show it.
const epicDot = (key) => `<span class="epic-dot" style="--hue:${hue(key)}" aria-hidden="true"></span>`;

function epicFilterOptions() {
  const epics = state.board?.epics ?? [];
  if (!epics.length) return [];
  return [
    { value: '', label: 'All epics' },
    { value: '__none__', label: 'No epic' },
    ...epics.map((e) => ({ value: e.key, label: e.title, hint: e.key, icon: epicDot(e.key) })),
  ];
}

function sprintFilterOptions() {
  const sprints = state.board?.sprints ?? [];
  if (!sprints.length || state.view === 'plan') return [];
  return [
    { value: '', label: 'All sprints' },
    ...(sprints.some((x) => x.status === 'active') ? [{ value: '__active__', label: 'Active sprint' }] : []),
    { value: '__none__', label: 'Unscheduled' },
    ...sprints.map((x) => ({ value: String(x.id), label: x.name, hint: x.status === 'completed' ? 'done' : x.status === 'active' ? 'active' : '' })),
  ];
}


// Things worth finding across the board. Options only appear when some task has the flag.
const FLAGS = {
  missing: { label: 'Missing or invalid fields', test: (t) => Boolean(t.missing_fields?.length) },
  waiting: { label: 'Waiting on Director', test: (t) => t.waiting_on_director },
  setup: { label: 'Needs setup', test: (t) => Boolean(t.pending_prerequisites?.length) },
  stale: { label: 'Stale claims', test: (t) => Boolean(t.stale_claim) },
};

function flagFilterOptions() {
  const tasks = (state.board?.columns ?? []).flatMap((c) => c.tasks);
  const present = Object.entries(FLAGS)
    .map(([key, f]) => [key, f, tasks.filter(f.test).length])
    .filter(([key, , n]) => n || key === state.flag);
  if (!present.length) return [];
  return [{ value: '', label: 'All tasks' }, ...present.map(([key, f, n]) => ({ value: key, label: f.label, count: n }))];
}

function matchesFilter(task, { ignoreSprint = false } = {}) {
  if (state.flag && FLAGS[state.flag] && !FLAGS[state.flag].test(task)) return false;
  if (state.epic === '__none__' && task.epic) return false;
  if (state.epic && state.epic !== '__none__' && task.epic !== state.epic) return false;
  if (!ignoreSprint && state.sprint) {
    const active = state.board?.sprints.find((x) => x.status === 'active');
    if (state.sprint === '__none__' && task.sprint_id) return false;
    if (state.sprint === '__active__' && (!active || task.sprint_id !== active.id)) return false;
    if (!['__none__', '__active__'].includes(state.sprint) && String(task.sprint_id) !== state.sprint) return false;
  }
  if (state.milestone === '__none__' && task.milestone_id) return false;
  if (state.milestone && state.milestone !== '__none__' && String(task.milestone_id) !== state.milestone) return false;
  if (state.assignee === '__none__' && task.assignee) return false;
  if (state.assignee && state.assignee !== '__none__' && task.assignee !== state.assignee) return false;
  if (!state.q) return true;
  const hay = `${task.key} ${task.title} ${task.labels.join(' ')} ${task.assignee ?? ''} ${task.type} ${epicOf(task.epic)?.title ?? ''} ${task.sprint ?? ''}`.toLowerCase();
  return state.q
    .toLowerCase()
    .split(/\s+/)
    .every((word) => hay.includes(word));
}

function milestoneFilterOptions() {
  const milestones = state.board?.milestones ?? [];
  if (!milestones.length) return [];
  return [
    { value: '', label: 'All milestones' },
    { value: '__none__', label: 'No milestone' },
    ...milestones.map((m) => ({ value: String(m.id), label: m.name, icon: icon('diamond', { size: 14 }), hint: m.status === 'closed' ? 'closed' : '' })),
  ];
}

// Everyone who holds a task on this board (and whoever the filter already names).
function assigneeNames() {
  const names = new Set();
  for (const col of state.board?.columns ?? []) for (const t of col.tasks) if (t.assignee) names.add(t.assignee);
  return names;
}

function assigneeFilterOptions() {
  const names = assigneeNames();
  if (state.assignee && state.assignee !== '__none__') names.add(state.assignee);
  return [
    { value: '', label: 'Everyone' },
    { value: '__none__', label: 'Unassigned', icon: icon('circle-dashed', { size: 16 }) },
    ...[...names].sort((a, b) => a.localeCompare(b)).map((n) => ({ value: n, label: n, icon: avatar(n) })),
  ];
}

function renderBoard() {
  // Re-rendering mid-drag would yank the card out from under the pointer.
  if (state.drag) {
    state.renderPending = true;
    return;
  }
  state.renderPending = false;

  if (!state.projects.length) {
    els.board.innerHTML = `
      <div class="empty-state">
        <h2>Create your first project</h2>
        <p>A project is a board. Its key prefixes every task, like <code>APP-1</code>.</p>
        <form class="modal" data-form="first-project"><div class="modal-body">${projectForm()}
          <div class="actions"><button class="btn btn-primary">Create project</button></div></div></form>
      </div>`;
    const form = $('form', els.board);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const saved = await attempt(api('/api/projects', { method: 'POST', body: Object.fromEntries(new FormData(form)) }));
      if (!saved) return;
      await loadProjects();
      await selectProject(saved.key);
    });
    return;
  }
  if (!state.board) {
    els.board.innerHTML = state.projectKey ? skeleton('board') : '';
    return;
  }

  const scroll = Object.fromEntries($$('.cards', els.board).map((el) => [el.dataset.status, el.scrollTop]));
  const cardFocused = Boolean(document.activeElement?.closest?.('.card[data-key]') && els.board.contains(document.activeElement));
  const quickInput = $('.quick-add textarea', els.board);
  const quick = quickInput && {
    status: quickInput.closest('.column').dataset.status,
    value: quickInput.value,
    focused: document.activeElement === quickInput,
  };
  els.board.innerHTML = state.board.columns
    .map((col) => {
      let visible = col.tasks.filter(matchesFilter);
      const count = visible.length === col.tasks.length ? col.tasks.length : `${visible.length}/${col.tasks.length}`;
      // Done is for reference: the most recently completed first, and only the last few unless asked.
      let doneToggle = '';
      if (col.status === 'done') {
        visible = [...visible].sort((a, b) => String(b.completed_at ?? '').localeCompare(String(a.completed_at ?? '')));
        const all = doneShowsAll();
        if (visible.length > DONE_RECENT) {
          doneToggle = `<button class="add-btn done-toggle" data-action="toggle-done">${
            all ? `Show the ${DONE_RECENT} most recent` : `Show all ${visible.length}`
          }</button>`;
          if (!all) visible = visible.slice(0, DONE_RECENT);
        }
      }
      return `
      <section class="column${col.tasks.length ? '' : ' is-empty'}" data-status="${col.status}">
        <header class="column-head">
          ${statusIcon(col.status, { decorative: true })}
          <h2>${esc(col.name)}</h2>
          <span class="count">${count}</span>
        </header>
        ${
          col.status === 'todo' && state.board.next_up_reasons
            ? `<details class="idle-note"><summary>Nothing here is claimable by an agent. Why?</summary><ul>${state.board.next_up_reasons
                .map((r) => `<li>${taskLink(r.key)}: ${esc(r.why)}</li>`)
                .join('')}</ul></details>`
            : ''
        }
        <div class="cards" data-status="${col.status}">
          ${
            visible.map(cardHtml).join('') ||
            (col.tasks.length
              ? '<div class="empty-col">No tasks match the filters</div>'
              : `<div class="empty-col">${statusIcon(col.status, { decorative: true, size: 16 })}<span>No tasks in ${esc(col.name)}</span>
                  <button type="button" class="btn btn-ghost small" data-action="quick-add">${icon('plus', { size: 14 })}Add a task</button></div>`)
          }
          ${doneToggle}
        </div>
        <div class="column-foot"><button class="add-btn" data-action="quick-add">${icon('plus', { size: 14 })}Add task</button></div>
      </section>`;
    })
    .join('');
  for (const el of $$('.cards', els.board)) el.scrollTop = scroll[el.dataset.status] ?? 0;
  if (quick) openQuickAdd($(`.column[data-status="${quick.status}"]`, els.board), quick);
  for (const key of state.flash) $(`.card[data-key="${key}"]`, els.board)?.classList.add('flash');
  state.flash.clear();
  renderStatusSwitcher();
  markSelection({ refocus: cardFocused });
}

// "missing epic" / "estimate 4 not allowed": an estimate outside allowed_estimates counts as missing.
function missingLabel(t) {
  const bad = t.missing_fields.includes('estimate') && t.estimate !== null;
  const rest = t.missing_fields.filter((f) => !(bad && f === 'estimate'));
  return [bad && `estimate ${t.estimate} not allowed`, rest.length && `missing ${rest.join(', ')}`].filter(Boolean).join(' · ');
}

const DONE_RECENT = 10;
const doneShowsAll = () => store.get(`kanban.doneAll.${state.projectKey}`, '0') === '1';

// A finished task, for reference: key, title and who did it.
function doneCardHtml(t) {
  return `
    <article class="card card-done" draggable="true" tabindex="0" data-key="${esc(t.key)}">
      <div class="card-top"><span class="key">${esc(t.key)}</span><span class="spacer"></span>${
        t.assignee ? `<span class="who">${avatar(t.assignee)}${esc(t.assignee)}</span>` : ''
      }</div>
      <div class="card-title">${esc(t.title)}</div>
    </article>`;
}

function cardHtml(t) {
  if (t.status === 'done') return doneCardHtml(t);
  const labels = labelChips(t.labels);
  // An unclaimed card in Backlog or To Do is the normal case; elsewhere it's worth pointing out.
  const assignee = t.assignee
    ? `<span class="who">${avatar(t.assignee)}${esc(t.assignee)}</span>`
    : ['backlog', 'todo'].includes(t.status)
      ? ''
      : '<span class="unassigned">unassigned</span>';
  return `
    <article class="card${t.key === state.board?.next_up ? ' is-next' : ''}${quietCard(t) ? ' is-quiet' : ''}" draggable="true" tabindex="0" data-key="${esc(t.key)}"${
      cardEdge(t) ? ` data-edge="${cardEdge(t)}"` : ''
    }>
      <div class="card-top">
        ${statusIcon(t.status)}
        <span class="key">${esc(t.key)}</span>
        <span class="type type-${t.type}">${esc(t.type)}</span>
        ${t.external_id ? `<span class="ext-id" title="External ID">${esc(t.external_id)}</span>` : ''}
        ${priorityBadge(t.priority, { withName: true })}
        ${estimateBadge(t)}
      </div>
      <div class="card-title">${esc(t.title)}</div>
      ${t.epic ? `<div>${epicChip(t.epic)}</div>` : ''}
      ${labels}
      <div class="card-foot">
        ${blockedChips(t)}
        ${t.rework ? '<span class="chip-rework" title="Review sent this back; it goes to its agent first">rework</span>' : ''}
        ${proofChip(t)}
        ${t.no_reviewer ? `<span class="chip-waiting" title="${esc(t.no_reviewer)}">No reviewer</span>` : ''}
        ${t.shelved ? `<span class="chip-stale" title="The loop gave up on it: ${esc(t.escalation?.reason ?? 'it kept failing')}. Move it to To Do to try again.">shelved</span>` : ''}
        ${t.escalation?.state === 'open' && !t.shelved ? `<span class="chip-rework" title="It was ${esc(t.escalation.reason)}, so an agent rethinks it before anyone works on it again">replanning</span>` : ''}
        ${t.stale_claim ? `<span class="chip-stale" title="No activity for ${esc(t.stale_claim.idle)} (since ${esc(fullDate(t.stale_claim.since))}). The claim is kept.">stale ${esc(t.stale_claim.idle)}</span>` : ''}
        ${t.waiting_on_director ? '<span class="chip-waiting" title="An agent asked you a question; open the task to answer">Waiting on Director</span>' : ''}
        ${t.missing_fields?.length ? `<span class="chip-missing" title="The project requires these fields">${esc(missingLabel(t))}</span>` : ''}
        ${criteriaBadge(t)}
        ${t.comment_count ? `<span class="meta" title="${t.comment_count} comments">${icon('message-square', { size: 14 })}${t.comment_count}</span>` : ''}
        ${t.attachment_count ? `<span class="meta" title="${t.attachment_count} attachments">${icon('paperclip', { size: 14 })}${t.attachment_count}</span>` : ''}
        ${t.key === state.board?.next_up ? '<span class="next-up" title="claim_next_task will hand this to the next agent">Next up</span>' : ''}
        ${t.milestone ? `<span class="meta ms-chip" title="Milestone">${icon('diamond', { size: 14 })}${esc(t.milestone)}</span>` : ''}
        ${t.parent ? `<span class="meta" title="Subtask of ${esc(t.parent)}">${icon('corner-down-right', { size: 14 })}${esc(t.parent)}</span>` : ''}
        <span class="spacer"></span>
        ${assignee}
      </div>
    </article>`;
}

const GIT_HOSTS = {
  github: { label: 'GitHub', pull: 'pull request', mark: '#' },
  gitlab: { label: 'GitLab', pull: 'merge request', mark: '!' },
};
// Activity from before GitLab doesn't say which it was.
const gitHost = (p) => GIT_HOSTS[p.host ?? 'github'] ?? { label: 'the git host', pull: 'pull request', mark: '#' };
const pullLink = (p) => `<a href="${esc(p.url)}" target="_blank" rel="noopener noreferrer">${gitHost(p).mark}${esc(p.number)}</a>`;
const capital = (s) => s[0].toUpperCase() + s.slice(1);

// The machine a result came from, and whose it is. Only on a team board: one of your own needs no introduction.
const machineOf = (r) => (r?.owner ? `${r.machine}, ${r.owner}'s machine` : '');

// The checks that failed on the merge first, and passed when they were run again there.
const failedFirst = (merge) => (merge.checks ?? []).filter((c) => c.failed_first).map((c) => c.name);

// Where a submission stands with the runner, as [tone, text, title]; null when the project doesn't use one.
function proofState(t) {
  const proof = t.verification;
  const merge = t.merge;
  const on = (p) => (p.commit ? ` ${p.commit.slice(0, 8)}` : '');
  if (merge?.via && merge.state === 'merged') return ['pass', 'merged', `Merged on ${gitHost(merge).label} as ${merge.sha.slice(0, 8)}${merge.merged_by ? ` by ${merge.merged_by}` : ''}`];
  if (merge?.state === 'merged') return ['pass', 'merged', `${merge.proven_by ? `Merged as ${merge.sha.slice(0, 8)} (checks not run again: passed in job ${merge.proven_by.job_id})` : `Checked and merged as ${merge.sha.slice(0, 8)}`}${failedFirst(merge).length ? ` (${failedFirst(merge).join(', ')} failed first, and passed when run again)` : ''}${merge.owner ? ` on ${machineOf(merge)}` : ''}`];
  if (merge?.via === 'pull_request') {
    const { label, pull, mark } = gitHost(merge);
    if (merge.state === 'open' && t.pull_request?.checks?.state === 'failed') return ['warn', `checks fail on ${label}`, `Accepted, and its ${pull} is open: ${t.pull_request.checks.failed.map((c) => c.name).join(', ')} failed there`];
    if (merge.state === 'open') return ['pass', `${pull} ${mark}${merge.number}`, `Accepted. It is done once its ${pull} is merged on ${label}`];
    if (merge.problem) return ['warn', `no ${pull} yet`, `Accepted, but: ${merge.problem}`];
    return ['muted', `opening ${pull}`, `Accepted; the runner pushes it and opens a ${pull}`];
  }
  const elsewhere = (merge ?? proof)?.waits_for_machines;
  if (elsewhere) return ['muted', `waits for ${elsewhere.join(' or ')}`, 'No machine that is connected has this commit. It goes on once that one is back'];
  if (merge?.problem) return ['warn', 'not merged yet', `Accepted, but: ${merge.problem}`];
  if (merge) return ['muted', merge.waits_for ? `merge waits for ${merge.waits_for}` : 'merging', 'Accepted; the runner tests the merge before it lands'];
  if (t.status !== 'review' && t.status !== 'done') return null;
  if (t.sharing) {
    const { label } = gitHost(t.sharing);
    const { problem, waits_for_machines: away } = t.sharing;
    if (away) return ['muted', `waits for ${away.join(' or ')}`, `Its commit has to get to ${label} before the review, and no machine that is connected has it`];
    if (problem) return ['warn', `not on ${label} yet`, `It can't be reviewed yet: ${problem}`];
    return ['muted', `pushing to ${label}`, `The runner pushes it to its own branch on ${label}, so that a reviewer on another machine can get it`];
  }
  if (!proof || proof.state === 'not_needed') return null;
  if (proof.state === 'passed') return ['pass', 'proven', `${proof.owner ? machineOf(proof) : 'The runner'} ran the checks on${on(proof)} in a clean checkout${proof.signed && !proof.owner ? ', signed' : ''}`];
  if (proof.state === 'missing') return ['warn', 'not proven', 'The handoff names no commit the runner checked'];
  if (proof.waits_for_runner) return ['muted', 'needs a runner', 'Submitted while no runner that has the code was connected. It is checked as soon as one is'];
  if (proof.waits_for) return ['muted', `waits for ${proof.waits_for}`, 'The base branch fails its checks; this is checked once that is fixed'];
  return ['muted', proof.state === 'running' ? 'checking' : 'check queued', `The runner checks${on(proof)} in a clean checkout`];
}

const CHIP_FOR = { pass: 'chip-proven', warn: 'chip-rework', muted: 'chip-pending' };
function proofChip(t) {
  const p = proofState(t);
  return p ? `<span class="${CHIP_FOR[p[0]]}" title="${esc(p[2])}">${esc(p[1])}</span>` : '';
}

// Dependency-blocked (waiting on other tasks) vs waiting on the human's setup steps.
// Buttons, so a tap (not just hover) says what the task waits on.
function blockedChips(t) {
  const deps = t.blocked_by ?? [];
  const setup = t.pending_prerequisites ?? [];
  return (
    (deps.length
      ? `<button type="button" class="chip-blocked" data-action="why-blocked" data-key="${esc(t.key)}" title="Waiting on ${esc(deps.join(', '))}">blocked</button>`
      : '') +
    (setup.length
      ? `<button type="button" class="chip-setup" data-action="why-blocked" data-key="${esc(t.key)}" title="Waiting on your prerequisites:\n${esc(
          setup.map((p) => `• ${p}`).join('\n'),
        )}">needs setup · ${setup.length}</button>`
      : '')
  );
}

// What a task waits on, as a toast: its unfinished dependencies (with their status) and your setup steps.
function explainBlocked(key) {
  const t = anyTask(key);
  if (!t) return;
  const deps = (t.blocked_by ?? []).map((k) => `${k} (${STATUS_NAMES[findTask(k)?.status] ?? 'not done'})`);
  const setup = t.pending_prerequisites ?? [];
  const parts = [deps.length && `waits on ${deps.join(', ')}`, setup.length && `needs your setup: ${setup.join('; ')}`].filter(Boolean);
  toast(`${key} ${parts.join(' and ')}.`);
}

// The phone's column switcher: one button per column with its count; the current column is marked.
function renderStatusSwitcher() {
  const switcher = $('#status-switcher');
  if (!switcher) return;
  switcher.hidden = state.view !== 'board' || !state.board;
  if (switcher.hidden) return;
  switcher.innerHTML = state.board.columns
    .map(
      (col) => `<button type="button" data-jump="${col.status}">${statusIcon(col.status, { decorative: true })}${esc(col.name)}<span class="nav-count">${
        col.tasks.filter(matchesFilter).length
      }</span></button>`,
    )
    .join('');
  markSwitcher();
}

function markSwitcher() {
  const columns = $$('.column[data-status]', els.board);
  const left = els.board.scrollLeft;
  // Scrolled to the end, the last column is current even when it is too narrow to reach the left edge.
  const atEnd = left > 0 && left + els.board.clientWidth >= els.board.scrollWidth - 2;
  const current = atEnd
    ? columns.at(-1)
    : columns.reduce((best, c) => (Math.abs(c.offsetLeft - els.board.offsetLeft - left) < Math.abs(best.offsetLeft - els.board.offsetLeft - left) ? c : best), columns[0]);
  for (const b of $$('[data-jump]', $('#status-switcher'))) {
    if (b.dataset.jump === current?.dataset.status) b.setAttribute('aria-current', 'true');
    else b.removeAttribute('aria-current');
  }
}

function criteriaBadge(t) {
  if (!t.criteria?.length) return '';
  const done = t.criteria.filter((c) => c.done).length;
  const all = done === t.criteria.length;
  return `<span class="meta criteria-badge${all ? ' all' : ''}" title="Acceptance criteria met">${icon('square-check-big', { size: 14 })}${done}/${t.criteria.length}</span>`;
}

function renderReviewCount() {
  // Not what is accepted and waits to be merged.
  const n = state.board?.columns.find((c) => c.status === 'review')?.tasks.filter((t) => !t.merge).length ?? 0;
  els.reviewCount.hidden = n === 0;
  els.reviewCount.textContent = n;
}

function findTask(key) {
  for (const col of state.board?.columns ?? []) {
    const task = col.tasks.find((t) => t.key === key);
    if (task) return task;
  }
  return null;
}

// ------------------------------------------------------------ drag and drop

let placeholder = null;

function clearDragUi() {
  placeholder?.remove();
  placeholder = null;
  for (const el of $$('.drop-target', els.board)) el.classList.remove('drop-target');
}

function cardBelow(list, y) {
  return $$('.card:not(.dragging)', list).find((card) => {
    const rect = card.getBoundingClientRect();
    return y < rect.top + rect.height / 2;
  });
}

function bindBoard() {
  els.board.addEventListener('dragstart', (e) => {
    const card = e.target.closest('.card');
    if (!card) return;
    if (!may('member')) return e.preventDefault();
    state.drag = { key: card.dataset.key };
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', card.dataset.key);
    requestAnimationFrame(() => card.classList.add('dragging'));
  });

  els.board.addEventListener('dragend', () => {
    clearDragUi();
    state.drag = null;
    renderBoard();
  });

  els.board.addEventListener('dragover', (e) => {
    const column = e.target.closest('.column');
    if (!column || !state.drag) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const list = $('.cards', column);
    if (!column.classList.contains('drop-target')) {
      for (const el of $$('.drop-target', els.board)) el.classList.remove('drop-target');
      column.classList.add('drop-target');
    }
    placeholder ??= Object.assign(document.createElement('div'), { className: 'placeholder' });
    $('.empty-col', list)?.remove();
    const below = cardBelow(list, e.clientY);
    if (below) {
      if (placeholder.nextElementSibling !== below) list.insertBefore(placeholder, below);
    } else if (list.lastElementChild !== placeholder) {
      list.append(placeholder);
    }
  });

  els.board.addEventListener('drop', async (e) => {
    const column = e.target.closest('.column');
    if (!column || !state.drag || !placeholder) return;
    e.preventDefault();
    const key = state.drag.key;
    const status = column.dataset.status;
    let next = placeholder.nextElementSibling;
    while (next && !next.classList.contains('card')) next = next.nextElementSibling;
    const target = state.board.columns.find((c) => c.status === status).tasks.filter((t) => t.key !== key);
    const index = next ? target.findIndex((t) => t.key === next.dataset.key) : target.length;
    clearDragUi();
    state.drag = null;
    await moveTask(key, status, index);
  });

  els.board.addEventListener('click', (e) => {
    const add = e.target.closest('[data-action="quick-add"]');
    if (add) return openQuickAdd(add.closest('.column'));
    if (e.target.closest('[data-action="toggle-done"]')) {
      store.set(`kanban.doneAll.${state.projectKey}`, doneShowsAll() ? '0' : '1');
      return renderBoard();
    }
    const card = e.target.closest('.card');
    if (card && !e.target.closest('a, [data-action]')) openTask(card.dataset.key);
  });

  els.board.addEventListener('keydown', (e) => {
    const card = e.target.closest('.card');
    if (card && e.key === 'Enter') openTask(card.dataset.key);
  });
}

async function moveTask(key, status, index, { undoable = true, priority } = {}) {
  // Optimistic: reflect the move immediately, then let the server confirm.
  const task = findTask(key);
  if (!task) return;
  const from = {
    status: task.status,
    index: state.board.columns.find((c) => c.status === task.status).tasks.findIndex((t) => t.key === key),
    priority: task.priority,
  };
  for (const col of state.board.columns) col.tasks = col.tasks.filter((t) => t.key !== key);
  const col = state.board.columns.find((c) => c.status === status);
  col.tasks.splice(index, 0, { ...task, status, ...(priority && { priority }) });
  renderBoard();
  // The server fits the priority to the new neighbours, so an undo puts the old priority back
  // first: back at its old index it fits again, and the move keeps both the priority and the slot.
  // (A priority-only PATCH after the move would send the card to the bottom of its level.)
  const restored =
    priority === undefined || priority === task.priority || (await attempt(api(`/api/tasks/${key}`, { method: 'PATCH', body: { priority } })));
  const moved = restored && (await attempt(api(`/api/tasks/${key}/move`, { method: 'POST', body: { status, index } })));
  await loadBoard();
  if (moved && undoable && from.status !== status) {
    toast(`Moved ${key} to ${STATUS_NAMES[status]}`, '', {
      action: { label: 'Undo', run: () => moveTask(key, from.status, from.index, { undoable: false, priority: from.priority }) },
    });
  }
}

function openQuickAdd(column, { value = '', focused = true } = {}) {
  const foot = $('.column-foot', column);
  const status = column.dataset.status;
  foot.innerHTML = `<div class="quick-add"><textarea placeholder="Task title" aria-label="New task title"></textarea>
    <div class="hint">Enter to add · Shift+Enter for another line · Esc to close</div></div>`;
  const input = $('textarea', foot);
  input.value = value;
  if (focused) input.focus();
  const close = () => {
    foot.innerHTML = `<button class="add-btn" data-action="quick-add">${icon('plus', { size: 14 })}Add task</button>`;
  };
  input.addEventListener('keydown', async (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      close();
    } else if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      const title = input.value.trim();
      if (!title) return;
      input.value = '';
      const created = await attempt(api('/api/tasks', { method: 'POST', body: { project: state.projectKey, title, status } }));
      if (created) state.flash.add(created.key);
    }
  });
  input.addEventListener('blur', () => setTimeout(() => input.isConnected && !input.value.trim() && close(), 150));
}

// ---------------------------------------------------------------- task modal

let modalOpener = null; // What had the focus before the dialog, so that closing it goes back there.

function openModal(html) {
  if (!els.modalRoot.firstChild) modalOpener = document.activeElement;
  els.app.inert = true; // Tab stays in the dialog.
  els.modalRoot.innerHTML = `<div class="overlay">${html}</div>`;
  const overlay = $('.overlay', els.modalRoot);
  overlay.addEventListener('mousedown', (e) => {
    if (e.target === overlay) closeModal();
  });
  overlay.addEventListener('click', (e) => {
    if (e.target.closest('[data-close]')) closeModal();
  });
  $('[autofocus]', overlay)?.focus();
}

function closeModal() {
  const wasOpen = Boolean(els.modalRoot.firstChild);
  els.modalRoot.innerHTML = '';
  els.app.inert = teamUi.isOpen();
  if (wasOpen) {
    // After a task, its card has the focus. After anything else, what opened it.
    const opener = modalOpener?.isConnected && modalOpener !== document.body ? modalOpener : null;
    const card = markSelection({ refocus: Boolean(state.task) || !opener });
    if (opener && !(state.task && card)) opener.focus({ preventScroll: true });
  }
  state.msEditing = null;
  if (state.task) {
    state.task = null;
    state.descEditing = false;
    setHash();
  }
}

async function openTask(key) {
  const task = await attempt(api(`/api/tasks/${encodeURIComponent(key)}`));
  if (!task) return;
  if (task.project !== state.projectKey) await selectProject(task.project);
  const isNew = state.task?.key !== task.key;
  state.task = task;
  rememberTask(task.key);
  if (isNew) {
    state.descEditing = false;
    state.propError = null;
    state.openSections = new Set();
  }
  renderTaskModal(isNew);
  setHash();
}

async function refreshTask({ force = false } = {}) {
  if (!state.task) return;
  const modal = $('.task-modal', els.modalRoot);
  const editingField = document.activeElement?.matches('input, textarea, select') && modal?.contains(document.activeElement);
  const busy = state.descEditing || $('.comment-form textarea', modal)?.value || $('.question-form textarea[name="answer"]', modal)?.value || editingField;
  if (busy && !force) {
    state.taskStale = true;
    return;
  }
  state.taskStale = false;
  const task = await api(`/api/tasks/${state.task.key}`).catch(() => null);
  if (!task) {
    closeModal();
    return;
  }
  if (!state.task || state.task.key !== task.key) return;
  state.task = task;
  renderTaskModal(false);
}

function describeChanges(changes = {}) {
  return describeChangeList(changes).join(', ');
}

// One phrase per changed field ("set priority to high", "renamed to …").
function describeChangeList(changes = {}) {
  const parts = [];
  for (const [field, value] of Object.entries(changes)) {
    const [from, to] = Array.isArray(value) ? value : [];
    if (field === 'status') parts.push(`moved ${statusPill(from)} ${icon('arrow-right', { size: 12, cls: 'arrow' })} ${statusPill(to)}`);
    else if (field === 'assignee') parts.push(to ? `assigned to <b>${esc(to)}</b>` : `unassigned${from ? ` <b>${esc(from)}</b>` : ''}`);
    else if (field === 'description') parts.push('edited the description');
    else if (field === 'title') parts.push(`renamed to “${esc(to)}”`);
    else if (field === 'labels') parts.push(`set labels to ${to.length ? to.map(esc).join(', ') : 'none'}`);
    else if (field === 'depends_on') parts.push(to.length ? `set dependencies to ${to.map(taskLink).join(', ')}` : 'cleared dependencies');
    else if (field === 'parent') parts.push(to ? `set parent to ${taskLink(to)}` : 'removed the parent');
    else if (field === 'milestone') parts.push(to ? `added to milestone <b>${esc(to)}</b>` : `removed from milestone${from ? ` <b>${esc(from)}</b>` : ''}`);
    else if (field === 'priority') parts.push(`set priority to ${priorityBadge(to, { withName: true })}`);
    else if (field === 'due_date') parts.push(to ? `set the due date to ${esc(to)}` : 'cleared the due date');
    else if (field === 'epic') parts.push(to ? `moved into epic ${epicChip(to)}` : 'removed from its epic');
    else if (field === 'sprint') parts.push(to ? `scheduled in <b>${esc(to)}</b>` : `unscheduled${from ? ` from <b>${esc(from)}</b>` : ''}`);
    else if (field === 'estimate') parts.push(to === null ? 'cleared the estimate' : `estimated at <b>${esc(to)} pts</b>`);
    else if (field === 'start_date' || field === 'end_date') parts.push(`set ${field === 'start_date' ? 'start' : 'end'} to ${esc(to ?? 'none')}`);
    else if (field === 'goal') parts.push('edited the goal');
    else if (field === 'criteria') parts.push(`updated acceptance criteria (${esc(to)} met)`);
    else if (field === 'prerequisites') parts.push(`updated prerequisites (${esc(to)} done)`);
    else if (field === 'checkpoint') parts.push(to === 'set' ? 'set the resume note' : 'cleared the resume note');
    else if (field === 'external_id') parts.push(to ? `set the external ID to <b>${esc(to)}</b>` : 'cleared the external ID');
    else if (field === 'scope') parts.push(to.length ? `set scope to ${to.map((g) => `<code>${esc(g)}</code>`).join(', ')}` : 'cleared the scope');
    else if (field === 'context') parts.push(to.length ? `set context to ${to.map((r) => `<code>${esc(r)}</code>`).join(', ')}` : 'cleared the context');
    else parts.push(`set ${esc(field)} to <b>${esc(to)}</b>`);
  }
  return parts;
}

// A disclosure that stays open across re-renders (see bindDisclosures).
const keptOpen = (id) => `data-open-id="${id}"${state.changesOpen.has(id) ? ' open' : ''}`;

// On a team board: whose agent did it.
const ownerHtml = (a) => (a.owner ? ` <span class="muted">(${esc(a.owner)}'s agent)</span>` : '');

const BRIEF_NAMES = { users: 'users', value: 'value', alternatives: 'alternatives', different: 'what makes it different', signals: 'signals', off_limits: 'off limits', in_hands_when: "in users' hands when" };

function describeActivity(a, { withTask = true, where = 'feed' } = {}) {
  const parts = (list) => (list?.length === Object.keys(BRIEF_NAMES).length ? 'all parts' : (list ?? []).map((p) => BRIEF_NAMES[p] ?? esc(p)).join(', ') || 'nothing');
  const task = withTask && a.task ? ` ${taskLink(a.task)}` : '';
  const on = (d) => (d.owner ? ` <span class="muted">on ${esc(machineOf(d))}</span>` : '');
  const passedAgain = (d) => {
    const names = (d.failed_checks ?? []).filter((c) => c.rerun?.passed).map((c) => esc(c.name));
    return names.length ? ` (${names.join(', ')} passed when run again)` : '';
  };
  const passedLater = (d) => (d.failed_first ? ` <span class="warn">(${d.failed_first.map(esc).join(', ')} failed first, and passed when run again)</span>` : '');
  switch (a.action) {
    case 'created':
      return `created${task}${withTask ? ` “${esc(a.detail.title)}”` : ''}`;
    case 'updated': {
      // A long run of changes reads as a count, with the list behind a disclosure.
      const parts = describeChangeList(a.detail.changes);
      if (parts.length <= 2) return `${parts.join(', ')}${task ? ` on${task}` : ''}`;
      return `edited ${parts.length} fields${task ? ` on${task}` : ''}
        <details class="change-list" ${keptOpen(`${where}-${a.id}`)}><summary>Show changes</summary><ul>${parts.map((p) => `<li>${p}</li>`).join('')}</ul></details>`;
    }
    case 'claimed':
      return `claimed${task}${a.detail.changes?.status ? ` · ${statusPill(a.detail.changes.status[1])}` : ''}`;
    case 'resumed':
      return `picked back up${task}`;
    case 'released':
      return `released${task}${a.detail.changes?.status ? ` · ${statusPill(a.detail.changes.status[1])}` : ''}${
        a.detail.checkpoint ? ` with a resume note: “${esc(a.detail.checkpoint.slice(0, 160))}”` : ''
      }`;
    case 'commented':
      if (a.detail.outside) return `passed on what was written on <a href="${esc(a.detail.outside.url)}" target="_blank" rel="noopener noreferrer">${esc(a.detail.outside.host)}</a>${task ? ` about${task}` : ''}`;
      return `commented${task ? ` on${task}` : ''}: “${esc(a.detail.excerpt)}”`;
    case 'deleted':
      return `deleted <span class="task-link">${esc(a.task)}</span> “${esc(a.detail.title)}”`;
    case 'project_created':
      return `created project “${esc(a.detail.name)}”`;
    case 'loop_agent_swapped':
      return `swapped <b>${esc(a.detail.from)}</b> for <b>${esc(a.detail.to)}</b> in the loop${a.detail.reason ? ` (${esc(a.detail.reason)})` : ''}${
        a.detail.released?.length ? ` · ${a.detail.released.length} claim${a.detail.released.length === 1 ? '' : 's'} handed back` : ''
      }`;
    case 'check_added':
      return `made <code>${esc(a.detail.command)}</code> a check that all work has to pass${task ? `, from${task}` : ''}`;
    case 'ordinary_words_agreed':
      return `agreed that ${a.detail.words.map((w) => `<code>${esc(w)}</code>`).join(', ')} ${a.detail.words.length === 1 ? 'names' : 'name'} no other project here${task ? `, in${task}` : ''}`;
    case 'verified': {
      const alone = (a.detail.checks ?? []).filter((c) => c.failed_beside_others).map((c) => esc(c.name));
      return `ran the checks on ${copyCode(a.detail.commit, a.detail.commit.slice(0, 8))}${task ? ` for${task}` : ''}${on(a.detail)}: all passed${alone.length ? ` (${alone.join(', ')} only when run alone)` : ''}`;
    }
    case 'verify_failed': {
      return `sent back${task}: ${a.detail.failed.length ? `${a.detail.failed.map(esc).join(', ')} failed${passedAgain(a.detail)}` : esc(a.detail.message ?? 'it could not be checked')}${a.detail.claimed_passed?.length ? ` <span class="warn">(reported as passed)</span>` : ''}${on(a.detail)}`;
    }
    case 'repo_checked':
      return `did the checks${task ? ` on${task}` : ''} that were skipped${a.detail.violations ? `: ${a.detail.violations} rule${a.detail.violations === 1 ? '' : 's'} broken` : ''}`;
    case 'merge_failed':
      if (a.detail.not_pushed) return `couldn't push${task} to ${gitHost({ host: a.detail.not_pushed }).label}${a.detail.sharing ? ' for its review' : ''}${on(a.detail)}: ${esc(a.detail.message ?? 'it was refused')}`;
      return `could not merge${task}: ${
        a.detail.conflicts?.length ? `conflicts in ${a.detail.conflicts.map((f) => `<code>${esc(f)}</code>`).join(', ')}` : a.detail.failed.length ? `${a.detail.failed.map(esc).join(', ')} failed${passedAgain(a.detail)}` : esc(a.detail.message ?? 'it failed')
      }`;
    case 'pull_request_opened':
    case 'pull_request_updated':
      return `${a.action === 'pull_request_opened' ? 'opened' : 'updated'} ${gitHost(a.detail).pull} ${pullLink(a.detail)}${task ? ` for${task}` : ''}${on(a.detail)}`;
    case 'pull_request_failed':
      return `couldn't ${a.detail.sharing ? `push${task} to ${gitHost(a.detail).label} for its review` : `open a ${gitHost(a.detail).pull}${task ? ` for${task}` : ''}`}${on(a.detail)}: ${esc(a.detail.message)}`;
    case 'pushed_for_review':
      return `pushed${task} to ${gitHost(a.detail).label} for its review${on(a.detail)}`;
    case 'pull_request_changes':
      return `sent back${task}: changes were requested on ${gitHost(a.detail).pull} ${pullLink(a.detail)}`;
    case 'pull_request_closed':
      return `${a.detail.changes ? `sent back${task}: ` : ''}${gitHost(a.detail).pull} ${pullLink(a.detail)}${a.detail.changes || !task ? '' : ` of${task}`} was closed${a.detail.by ? ` by ${esc(a.detail.by)}` : ''}`;
    case 'pull_request_merged_early':
      return `saw an earlier round of${task || ' this'} merged as ${gitHost(a.detail).pull} ${pullLink(a.detail)}`;
    case 'pull_request_checks':
      return a.detail.failed.length
        ? `saw ${a.detail.failed.map((c) => `<code>${esc(c.name)}</code>`).join(', ')} fail on ${gitHost(a.detail).pull} ${pullLink(a.detail)}${task ? ` of${task}` : ''}`
        : `saw the checks pass on ${gitHost(a.detail).pull} ${pullLink(a.detail)}${task ? ` of${task}` : ''}`;
    case 'waiting_on_base':
      return `holds${task} until the base branch is fixed in ${taskLink(a.detail.fix)}`;
    case 'merged':
      if (a.detail.via) return `saw ${gitHost(a.detail).pull} ${pullLink(a.detail)}${task ? ` of${task}` : ''} merged${a.detail.by ? ` by ${esc(a.detail.by)}` : ''} as ${copyCode(a.detail.sha, a.detail.sha.slice(0, 8))}`;
      return `merged${task} as ${copyCode(a.detail.sha, a.detail.sha.slice(0, 8))}${on(a.detail)}${passedLater(a.detail)}`;
    case 'round_ready':
      return `checked round ${a.detail.round}${a.detail.url ? ` and opened ${pullLink(a.detail)}` : ''}: it waits for its final review${passedLater(a.detail)}`;
    case 'round_waits':
      return `couldn’t go on with round ${a.detail.round}: ${esc(a.detail.message)}`;
    case 'round_passed':
      return `passed the final review of round ${a.detail.round}`;
    case 'round_changes':
      return `didn’t let round ${a.detail.round} through: ${esc(a.detail.reason)}`;
    case 'round_sent_back':
      return `sent${task} back from the review of round ${a.detail.round}`;
    case 'round_merged':
      return `merged round ${a.detail.round} into the main branch${passedLater(a.detail)}`;
    case 'merge_held':
      return `can't merge${task} yet: ${esc(a.detail.message)}`;
    case 'runner_scale':
      return `changed checks at once from ${esc(a.detail.from)} to ${esc(a.detail.to)}${a.detail.reason ? ` (${esc(a.detail.reason)})` : ''}`;
    case 'base_verified':
      return `checked the base branch${a.detail.commit ? ` at ${copyCode(a.detail.commit, a.detail.commit.slice(0, 8))}` : ''}${on(a.detail)}: all passed${passedLater(a.detail)}`;
    case 'base_failed':
      return `found the base branch failing ${a.detail.checks.filter((c) => !c.passed).map((c) => esc(c.name)).join(', ') || 'its checks'}${on(a.detail)}; the fix is ${taskLink(a.detail.fix)}${passedLater(a.detail)}`;
    case 'escalated':
      return `sent${task} back to planning: it was ${esc(a.detail.reason)}`;
    case 'shelved':
      return `shelved${task}: it was ${esc(a.detail.reason)}, even with new plans`;
    case 'lesson_learned':
      return `now briefs agents with lesson ${esc(a.detail.id)}: “${esc(a.detail.text)}”`;
    case 'lesson_retired':
      return `retired lesson ${esc(a.detail.id)}: “${esc(a.detail.text)}”${a.detail.reason ? ` (${esc(a.detail.reason)})` : ''}`;
    case 'loop_started':
      return a.detail.mode === 'lead' ? 'started the project lead' : 'started the loop';
    case 'lead_chose':
      if (a.detail.later && !a.detail.fixes.length) return `left the next choice for later: ${esc(a.detail.later)}`;
      return a.detail.nothing && !a.detail.fixes.length ? `chose to build nothing: ${esc(a.detail.nothing)}` : `chose what to build: ${esc([...a.detail.bets, ...a.detail.fixes].join(', '))}`;
    case 'bet_proposed':
      return `proposed ${a.detail.bet}: ${esc(a.detail.title)}`;
    case 'bet_reworked':
      return `reworked ${a.detail.bet}: ${esc(a.detail.title)}`;
    case 'bet_sent_back':
      return `sent ${a.detail.bet} back: ${esc(a.detail.title)}`;
    case 'bet_accepted':
      return `accepted ${a.detail.big ? 'the big bet ' : ''}${a.detail.bet}: ${esc(a.detail.title)}`;
    case 'bet_dropped':
      return `dropped ${a.detail.bet}: ${esc(a.detail.why)}`;
    case 'bet_stopped':
      return `stopped ${a.detail.bet}: ${esc(a.detail.why)}`;
    case 'bet_built':
      return `finished building ${a.detail.bet}: ${esc(a.detail.title)}`;
    case 'bet_in_hands':
      return a.detail.how === 'tagged' ? `saw that users have ${a.detail.bet}: it is in ${esc(a.detail.tag)}` : a.detail.round ? `saw that users have ${a.detail.bet}: round ${a.detail.round} is on the main branch` : `says that users have ${a.detail.bet}`;
    case 'delivery_started':
      return `began to bring ${a.detail.tasks} finished ${a.detail.tasks === 1 ? 'task' : 'tasks'} to your users (${esc(a.detail.commit.slice(0, 8))})`;
    case 'delivered':
      return `brought ${a.detail.tasks} finished ${a.detail.tasks === 1 ? 'task' : 'tasks'} to your users (${esc(a.detail.commit.slice(0, 8))})`;
    case 'delivery_failed':
      return `couldn't bring finished work to your users: ${esc(a.detail.reason || 'the command failed')}`;
    case 'delivery_waits':
      return `has to wait before finished work can go to your users: ${esc(a.detail.reason || 'nobody said why')}`;
    case 'bet_goes_on':
      return a.detail.stage === 'rest' ? `found that the smallest version of ${a.detail.bet} helped, so its rest is built: ${esc(a.detail.title)}` : `found that ${a.detail.bet} helps, but not enough, so it gets a follow-up: ${esc(a.detail.title)}`;
    case 'bet_helped':
      return `found that ${a.detail.bet} helped: ${esc(a.detail.title)}`;
    case 'bet_not_enough':
      return `found that ${a.detail.bet} helped less than expected: ${esc(a.detail.title)}`;
    case 'bet_no_help':
      return `found that ${a.detail.bet} didn't help: ${esc(a.detail.title)}`;
    case 'bet_cant_tell':
      return `ended ${a.detail.bet} without knowing whether it helped: ${esc(a.detail.title)}`;
    case 'history_read':
      return `read the history: ${[['added', 'found'], ['seen', 'saw again'], ['back', 'brought back']].filter(([k]) => a.detail[k]?.length).map(([k, v]) => `${v} ${a.detail[k].map(esc).join(', ')}`).join('; ')}`;
    case 'exam_scored':
      return `sent in the exam’s scores of ${a.detail.commits.map((c) => `<code>${esc(c)}</code>`).join(', ')}`;
    case 'finding_added':
      return `found ${esc(a.detail.finding)}, from ${{ research: 'research', use: 'using the product', code: 'the code', history: 'the history', report: 'a report' }[a.detail.kind]}`;
    case 'finding_seen':
      return `saw ${esc(a.detail.finding)} again${a.detail.back ? ', which is back because of it' : ''}`;
    case 'finding_checked':
      return `checked ${esc(a.detail.finding)}: ${{ holds: 'it holds', partly: 'it holds partly', wrong: 'it is wrong' }[a.detail.verdict]}`;
    case 'finding_dismissed':
      return `put ${esc(a.detail.finding)} away`;
    case 'finding_back':
      return `brought ${esc(a.detail.finding)} back`;
    case 'finding_merged':
      return `says that ${esc(a.detail.finding)} is the same as ${esc(a.detail.into)}`;
    case 'brief_drafted':
      return `wrote ${parts(a.detail.written)} of the brief${a.detail.guesses?.length ? `; ${parts(a.detail.guesses)} ${a.detail.guesses.length === 1 ? 'is a guess' : 'are guesses'}` : ''}`;
    case 'brief_revised':
      return `rewrote ${parts([...(a.detail.written ?? []), ...(a.detail.proposed ?? [])])} of the brief after another agent's doubts`;
    case 'brief_checked':
      return `checked the brief${a.detail.doubts.length ? ` and doubts ${parts(a.detail.doubts)}` : ''}${a.detail.alternatives !== undefined ? `; found ${a.detail.alternatives} ${a.detail.alternatives === 1 ? 'alternative' : 'alternatives'}` : ''}`;
    case 'brief_changed':
      return [
        a.detail.written && `changed ${parts(a.detail.written)} in the brief`,
        a.detail.cleared && `cleared ${parts(a.detail.cleared)} in the brief`,
        a.detail.proposed && `suggested other words for ${parts(a.detail.proposed)} in the brief`,
        a.detail.taken && `took the suggestion for ${parts(a.detail.taken)} in the brief`,
        a.detail.left && `turned down the suggestion for ${parts(a.detail.left)} in the brief`,
      ].filter(Boolean).join(', ');
    case 'loop_updated':
      return `set the loop to ${esc(a.detail.status)}${a.detail.stop_reason ? `: ${esc(a.detail.stop_reason)}` : ''}`;
    case 'loop_team': {
      const seat = (p) => `<b>${esc(p.agent)}</b>${p.cli ? ` (${esc([p.cli, p.model].filter(Boolean).join(', '))})` : ''}`;
      const { added, removed, changed } = a.detail;
      return [
        added && `added ${added.map(seat).join(', ')} to the team`,
        removed && `took ${removed.map((name) => `<b>${esc(name)}</b>`).join(', ')} out of the team`,
        changed && `changed ${changed.map(seat).join(', ')} in the team`,
      ].filter(Boolean).join(', ');
    }
    case 'team_decided':
    case 'team_kept':
    case 'team_change_checked':
      return TEAM_ACTIVITY[a.action](a.detail);
    case 'loop_paused':
      return `paused the loop: ${esc(a.detail.reason)}`;
    case 'loop_resting':
      return `lets the lead rest until ${esc(fullDate(a.detail.until))}: ${esc(a.detail.note)}`;
    case 'plan_released':
      return `gave its planning turn back${a.detail.interrupted ? `: ${esc({ usage: 'out of usage', signed_out: 'signed out', offline: 'no connection', asleep: 'the machine slept', stopped: 'it was stopped' }[a.detail.interrupted] ?? 'it can’t work for now')}` : ''}`;
    case 'loop_out_of_usage':
      if (a.detail.why) return `can’t work for now: ${esc({ signed_out: 'signed out', offline: 'no connection', missing: 'its program isn’t there', uncapped: 'it may cost money with each use, and has no limit', asking: 'it stopped at a question before it started', refused: a.detail.reason }[a.detail.why] ?? a.detail.reason ?? a.detail.why)}${a.detail.fix ? `. To put that right: ${esc(a.detail.fix)}` : ''}`;
      return `is out of usage until about ${esc(fullDate(a.detail.until))}${a.detail.fix ? `. To go on sooner: ${esc(a.detail.fix)}` : ''}`;
    case 'alternatives_looked_up':
      return `looked up what users could use instead, and found ${a.detail.alternatives}`;
    case 'research_skipped':
      return 'skipped research, because no page opened';
    case 'loop_completed':
      return 'finished the loop';
    case 'loop_completion_proposed':
      return `proposed that the goal is met: “${esc(a.detail.summary)}”`;
    case 'loop_completion_rejected':
      return `rejected that the goal is met${a.detail.feedback ? `: “${esc(a.detail.feedback)}”` : ''}`;
    case 'sprint_created':
      return `created sprint <b>${esc(a.detail.name)}</b>`;
    case 'sprint_started':
      return `started sprint <b>${esc(a.detail.name)}</b>`;
    case 'sprint_completed':
      return `completed sprint <b>${esc(a.detail.name)}</b>${
        a.detail.carried_over?.length ? ` · ${a.detail.carried_over.length} open moved to ${a.detail.carried_to ? esc(a.detail.carried_to) : 'unscheduled'}` : ''
      }`;
    case 'sprint_updated':
      return `updated sprint <b>${esc(a.detail.name)}</b>: ${describeChanges(a.detail.changes)}`;
    case 'sprint_deleted':
      return `deleted sprint <b>${esc(a.detail.name)}</b>`;
    case 'milestone_created':
      return `created milestone <b>${esc(a.detail.name)}</b>`;
    case 'milestone_updated':
      return `updated milestone <b>${esc(a.detail.name)}</b>: ${describeChanges(a.detail.changes)}`;
    case 'milestone_deleted':
      return `deleted milestone <b>${esc(a.detail.name)}</b>`;
    case 'project_updated':
      return a.detail.brief ? 'updated the agent brief' : 'updated project settings';
    case 'submitted':
      return `submitted${task} for review${a.detail.round > 1 ? ` (round ${a.detail.round})` : ''}: “${esc(a.detail.summary?.slice(0, 160))}”`;
    case 'reviewed':
      return a.detail.verdict === 'accepted'
        ? `accepted${task} ${a.detail.merging ? `<span class="muted">${a.detail.merging === 'pull_request' ? `to become a ${gitHost(a.detail).pull}` : 'to be merged by the runner'}</span>` : statusPill('done')}`
        : `requested changes${task ? ` on${task}` : ''}: “${esc(a.detail.feedback?.slice(0, 160))}”`;
    case 'review_claimed':
      return `started reviewing${task || ' it'}`;
    case 'review_released':
      return `handed back the review${task ? ` of${task}` : ''}`;
    case 'claim_expired':
    case 'review_claim_expired':
      return `freed${task}: ${a.action === 'claim_expired' ? 'its claim' : 'the review'} ran out (was with <b>${esc(a.detail.previous_assignee ?? a.detail.previous_reviewer)}</b>)`;
    case 'rework_unpinned':
      if (a.detail.taken_over_by) return `gave the rework${task ? ` on${task}` : ''} to <b>${esc(a.detail.taken_over_by)}</b>, who had nothing else to do. <b>${esc(a.detail.previous_assignee)}</b> built it before (${esc(a.detail.reason)})`;
      return `opened the rework${task ? ` on${task}` : ''} to any agent${a.detail.previous_assignee ? `: <b>${esc(a.detail.previous_assignee)}</b>, who built it, didn't take it up in ${esc(a.detail.ttl_minutes)} minutes` : ''}`;
    case 'criteria_checked':
      return `${a.detail.done ? 'checked' : 'unchecked'} ${a.detail.items
        .map((i, n) => `“${esc(i)}”${a.detail.evidence?.[n] ? ` <span class="muted">(${esc(a.detail.evidence[n])})</span>` : ''}`)
        .join(', ')}${task ? ` on${task}` : ''} · ${esc(a.detail.progress)}`;
    case 'checkpoint_set':
      return `left a resume note${task ? ` on${task}` : ''}: “${esc(a.detail.excerpt)}”`;
    case 'imported':
      return `imported tasks: ${a.detail.created} created, ${a.detail.updated} updated, ${a.detail.unchanged} unchanged`;
    case 'context_rechecked':
      return `re-checked the context docs${task ? ` of${task}` : ''}${a.detail.updated?.length ? ` and updated ${esc(a.detail.updated.join(', ').replaceAll('_', ' '))}` : ''}${
        a.detail.note ? `: “${esc(a.detail.note.slice(0, 160))}”` : ''
      }`;
    case 'prerequisites_checked':
      return `${a.detail.done ? 'ticked' : 'unticked'} prerequisite ${a.detail.items.map((i) => `“${esc(i)}”`).join(', ')}${task ? ` on${task}` : ''} · ${esc(a.detail.progress)}`;
    case 'asked':
      return `asked the Director${task ? ` on${task}` : ''}${a.detail.blocking ? ' (blocking)' : ''}: “${esc(a.detail.question?.slice(0, 160))}”`;
    case 'answered':
      return `answered${task ? ` on${task}` : ''}: “${esc(a.detail.answer?.slice(0, 160))}”${a.detail.decision ? ` · recorded <b>${esc(a.detail.decision)}</b>` : ''}`;
    case 'decision_recorded':
      return `recorded decision <b>${esc(a.detail.id)}</b> “${esc(a.detail.title)}”${task ? ` from${task}` : ''}`;
    case 'attached':
      return `attached <b>${esc(a.detail.filename)}</b>${task ? ` to${task}` : ''}`;
    case 'attachment_deleted':
      return `removed attachment <b>${esc(a.detail.filename)}</b>${task ? ` from${task}` : ''}`;
    default:
      return esc(a.action);
  }
}

// The task view's property menus. Each saves on pick.
function taskMenu(field, label, options, value, extra = {}) {
  return menuButton(`task-${field}`, {
    label,
    options,
    value,
    onChange: (v) => patchTask({ [field]: extra.toValue ? extra.toValue(v) : v === '' ? null : v }),
    ...extra,
  });
}

const typeDot = (type) => `<span class="type type-${esc(type)}" aria-hidden="true"></span>`;

function epicMenuOptions() {
  return [{ value: '', label: 'None' }, ...(state.board?.epics ?? []).map((e) => ({ value: e.key, label: e.title, hint: e.key, icon: epicDot(e.key) }))];
}

function sprintMenuOptions(task) {
  const sprints = (state.board?.sprints ?? []).filter((x) => x.status !== 'completed' || x.id === task.sprint_id);
  return [
    { value: '', label: 'Unscheduled' },
    ...sprints.map((x) => ({ value: String(x.id), label: x.name, hint: x.status === 'active' ? 'active' : x.status === 'completed' ? 'done' : '' })),
  ];
}

function milestoneMenuOptions(task) {
  const milestones = (state.board?.milestones ?? []).filter((m) => m.status === 'open' || m.id === task.milestone_id);
  return [{ value: '', label: 'None' }, ...milestones.map((m) => ({ value: m.name, label: m.name, icon: icon('diamond', { size: 14 }) }))];
}

// People to assign: the board's assignees, you, and the task's current holder. Typing a new name adds it.
function assigneeMenuOptions(task) {
  const names = assigneeNames();
  names.add(state.me);
  if (task.assignee) names.add(task.assignee);
  return [
    { value: '', label: 'Unassigned', icon: icon('circle-dashed', { size: 16 }) },
    ...[...names].sort((a, b) => a.localeCompare(b)).map((n) => ({ value: n, label: n, icon: avatar(n), hint: n === state.me ? 'you' : '' })),
  ];
}

// Every label used on the board, plus the task's own.
function labelMenuOptions(task) {
  const labels = new Set(task.labels);
  for (const col of state.board?.columns ?? []) for (const t of col.tasks) for (const l of t.labels) labels.add(l);
  return [...labels].sort((a, b) => a.localeCompare(b)).map((l) => ({ value: l, label: l }));
}

function relatedList(title, items) {
  if (!items.length) return '';
  return `<div class="related-group"><h4>${title}</h4><ul class="related">
    ${items
      .map(
        (r) => `<li>${taskLink(r.key)}<span class="title">${esc(r.title)}</span>${
          r.assignee ? avatar(r.assignee) : ''
        }${statusPill(r.status)}</li>`,
      )
      .join('')}</ul></div>`;
}

// ------------------------------------------- criteria, context, handoff, files

const IMAGE_RE = /\.(png|jpe?g|gif|webp)(\?|$)/i;

function copyCode(value, shown = value) {
  return `<code class="copyable" data-copy="${esc(value)}" title="Click to copy">${esc(shown)}</code>`;
}

const directorBadge = '<span class="owner-badge" title="Only the Director (you) can tick this">Director</span>';

// editable: full editing (task dialog). checkable: only Director items can be ticked (Review view).
function criteriaHtml(t, { editable = false, checkable = false, only } = {}) {
  const items = t.criteria
    .map((c, i) => ({ c, i }))
    .filter(({ c }) => !only || c.owner === only)
    .map(({ c, i }) => {
      const human = c.owner === 'human';
      const canTick = editable || (checkable && human);
      return `<li class="${c.done ? 'done' : ''}${human ? ' human' : ''}">
        <label>${
          canTick
            ? `<input type="checkbox" data-criterion="${i}" ${c.done ? 'checked' : ''}>`
            : `<span class="crit-mark" role="img" aria-label="${c.done ? 'Met' : 'Not met'}">${c.done ? icon('circle-check', { size: 14 }) : icon('circle', { size: 14 })}</span>`
        }<span>${inline(esc(c.text))}</span></label>
        ${human ? directorBadge : ''}
        ${
          editable
            ? `<button class="icon-btn small owner-toggle" data-action="toggle-owner" data-index="${i}" title="${
                human ? 'Director item: click to let agents tick it' : 'Click to make this a Director item only you can tick'
              }" aria-label="${human ? 'Director item: let agents tick it' : 'Agent item: make it a Director item'}">${human ? icon('user', { size: 14 }) : icon('bot', { size: 14 })}</button>
               <button class="icon-btn small" data-action="remove-item" data-list="criteria" data-index="${i}" aria-label="Remove criterion">${icon('x', { size: 14 })}</button>`
            : ''
        }
        ${c.evidence ? `<div class="evidence" title="Evidence">${icon('check', { size: 12 })}<span class="evidence-label">evidence:</span> ${inline(esc(c.evidence))}</div>` : ''}
      </li>`;
    })
    .join('');
  return `<ul class="checklist">${items}</ul>`;
}

const hasChecklist = (description) => /^\s*[-*+]\s+\[[ xX]\]\s+\S/m.test(description ?? '');

function refHtml(ref) {
  if (/^https?:\/\//.test(ref)) return `<a href="${esc(ref)}" target="_blank" rel="noopener">${esc(ref)}</a>`;
  if (TASK_KEY_RE.test(ref)) return taskLink(ref);
  return copyCode(ref);
}

// A context path that doesn't exist on the base branch (the server sends missing_context with a repo).
function missingContextChip(t, ref) {
  const path = ref.split(/[\s#]/)[0].replace(/^\.\//, '').replace(/[,;:]+$/, '');
  if (!t.missing_context?.includes(path)) return '';
  const base = t.repo?.base_branch ?? 'main';
  return `<span class="ref-id dangling" title="${esc(path)} doesn't exist on ${esc(base)} yet; fine if an earlier task creates it">not on ${esc(base)}</span>`;
}

// Where agents work and what they may not touch, when the project has a repo_path.
function repoInfoHtml(t) {
  const rows = [];
  if (t.repo) {
    rows.push(`<dt>Repo</dt><dd>${t.repo.path ? `${copyCode(t.repo.path)}<span class="muted"> · ` : '<span class="muted">read through a runner · '}${esc(t.repo.base_branch ?? 'main')}${
      t.repo.head ? ` @ ${copyCode(t.repo.head)}` : ''
    }</span></dd>`);
  }
  if (t.repo_unavailable) rows.push(`<dt>Not checked</dt><dd class="warn">${esc(t.repo_unavailable)}</dd>`);
  if (t.protected_paths?.length) {
    rows.push(`<dt>Protected</dt><dd><ul class="protected-list">${t.protected_paths
      .map(
        (p) => `<li>${p.unlocked ? icon('lock-open', { size: 12 }) : icon('lock', { size: 12 })}${copyCode(p.glob)}${
          p.unlocked
            ? ` <span class="muted">${p.unlock_label && t.labels.includes(p.unlock_label) ? `unlocked by ${esc(p.unlock_label)}` : 'open to agents (hands-off)'}</span>`
            : p.unlock_label ? ` <span class="muted">needs ${esc(p.unlock_label)}</span>` : ''
        }</li>`,
      )
      .join('')}</ul></dd>`);
  }
  return rows.length ? `<dl class="repo-info">${rows.join('')}</dl>` : '';
}

function listSection({ list, title, items, placeholder }) {
  return `
    <section>
      <div class="section-head"><h3>${title}</h3></div>
      ${items}
      <input class="list-add" data-add="${list}" placeholder="${esc(placeholder)}" aria-label="${esc(placeholder)}" maxlength="500">
    </section>`;
}

const attachmentId = (ref) => /^\/api\/attachments\/(\d+)(?:[?#]|$)/.exec(ref)?.[1] ?? null;

// Attachment ids a handoff shows in its media, so the Attachments list doesn't show them again.
const handoffMediaIds = (t) => new Set((t.handoff?.media ?? []).map(attachmentId).filter(Boolean));

// One attachment by its MIME type: images and videos as thumbnails with a caption, anything else as a chip.
function attachmentHtml(a, { removable = false } = {}) {
  const { url } = a;
  const remove = removable
    ? `<button class="icon-btn small" data-action="remove-attachment" aria-label="Remove ${esc(a.filename)}">${icon('x', { size: 14 })}</button>`
    : '';
  if (!a.mime.startsWith('image/') && !a.mime.startsWith('video/')) {
    return `<figure class="attachment attachment-file" data-id="${a.id}">${fileChip(url, a.filename, remove)}</figure>`;
  }
  const body = a.mime.startsWith('image/') ? imageHtml(url, a.filename) : `<video src="${esc(url)}" controls preload="metadata"></video>`;
  return `<figure class="attachment" data-id="${a.id}">${body}
    <figcaption><span title="${esc(a.filename)}">${esc(a.filename)}</span>${remove}</figcaption></figure>`;
}

// A handoff media entry: an attachment of this task (rendered by type), another image, or a reference.
function mediaHtml(ref, files = []) {
  const id = attachmentId(ref);
  if (id) {
    const a = files.find((f) => String(f.id) === id);
    return a ? attachmentHtml(a) : `<figure class="attachment">${imageHtml(ref, `attachment ${id}`)}</figure>`;
  }
  if (/^https?:\/\//.test(ref) && IMAGE_RE.test(ref)) return `<figure class="attachment">${imageHtml(ref, ref.split('/').pop())}</figure>`;
  return `<span class="media-ref">${refHtml(ref)}</span>`;
}

function attachmentsHtml(files, { removable }) {
  if (!files.length) return '';
  return `<div class="gallery">${files.map((a) => attachmentHtml(a, { removable })).join('')}</div>`;
}

// Activity and History re-render on every server event; disclosures the Director opened stay open.
function bindDisclosures() {
  document.addEventListener(
    'toggle',
    (e) => {
      const id = e.target.dataset?.openId;
      if (id) e.target.open ? state.changesOpen.add(id) : state.changesOpen.delete(id);
    },
    true,
  );
}

// Images that fail to load (deleted, not an image after all) turn into file chips instead of empty boxes.
function bindImageFallback() {
  document.addEventListener(
    'error',
    (e) => {
      const img = e.target;
      if (!(img instanceof HTMLImageElement) || img.dataset.fallback === undefined) return;
      const link = img.closest('a.thumb') ?? img;
      const figure = link.closest('.attachment');
      figure?.querySelector('figcaption')?.remove();
      figure?.classList.add('attachment-file');
      link.outerHTML = fileChip(img.getAttribute('src'), img.dataset.fallback);
    },
    true,
  );
}

// Reported checks as pass/fail pills (click one for its output), and anything submit warned about.
function checkPillsHtml(h) {
  const pills = (h.checks ?? [])
    .map(
      (c) => `<details class="check-pill ${c.passed ? 'pass' : 'fail'}"><summary>${icon(c.passed ? 'check' : 'x', { size: 12, label: c.passed ? 'Passed' : 'Failed' })}${esc(c.name)}${
        c.verified ? ` <span class="muted">${h.proof?.owner ? `run on ${esc(machineOf(h.proof))}` : 'run by the runner'}</span>` : ''
      }</summary>${
        c.output_tail ? `<pre>${esc(c.output_tail)}</pre>` : '<p class="muted small">No output attached.</p>'
      }</details>`,
    )
    .join('');
  const warnings = (h.warnings ?? []).map((w) => `<li>${inline(esc(w))}</li>`).join('');
  const violations = (h.violations ?? [])
    .map(
      (v) => `<li><b>${v.kind === 'protected_path' ? 'Protected path' : 'Out of scope'}</b> <code>${esc(v.rule)}</code>:
        ${v.files.map((f) => copyCode(f)).join(' ')}</li>`,
    )
    .join('');
  return (
    (violations ? `<ul class="handoff-violations">${violations}</ul>` : '') +
    (h.protected_changes?.length
      ? `<p class="muted small">Protected files changed (open to agents here): ${h.protected_changes.flatMap((c) => c.files).map((f) => copyCode(f)).join(' ')}</p>`
      : '') +
    (pills ? `<div class="check-pills">${pills}</div>` : '') +
    (warnings ? `<ul class="handoff-warnings">${warnings}</ul>` : '')
  );
}

// skipLead: leave out the summary's first paragraph (the Review card shows it above the details).
function handoffHtml(t, { skipLead = false } = {}) {
  const h = t.handoff;
  if (!h) return '<p class="muted">Moved to review without a handoff. Check the comments for what changed.</p>';
  const files = h.files.length
    ? `<dt>Files</dt><dd><details class="files"${h.files.length <= 6 ? ' open' : ''}><summary>${h.files.length} changed${
        h.files_derived ? ` <span class="muted">(from git, since ${esc(h.diff_base?.ref ?? 'base')})</span>` : ''
      }</summary>
        <ul>${h.files.map((f) => `<li>${copyCode(f)}</li>`).join('')}</ul></details></dd>`
    : '';
  return `
    <div class="handoff">
      <div class="markdown">${markdown(skipLead ? h.summary.split(/\n\s*\n/).slice(1).join('\n\n') : h.summary)}</div>
      ${
        h.branch || h.commit || h.files.length || h.first_check || h.ordinary_words
          ? `<dl class="handoff-meta">
              ${h.branch ? `<dt>Branch</dt><dd>${copyCode(h.branch)}</dd>` : ''}
              ${h.commit ? `<dt>Commit</dt><dd>${copyCode(h.commit, h.commit.slice(0, 10))}</dd>` : ''}
              ${t.pull_request ? `<dt>${capital(gitHost(t.pull_request).pull)}</dt><dd>${pullLink(t.pull_request)} <span class="muted">on ${gitHost(t.pull_request).label}</span></dd>` : ''}
              ${h.merged ? `<dt>Merged</dt><dd>${copyCode(h.merged.sha, h.merged.sha.slice(0, 10))} <span class="muted">${mergedBy(h.merged)}</span></dd>` : ''}
              ${h.merged?.proven_by ? `<dt>Checks</dt><dd>Not run again: the same files passed them in runner job ${h.merged.proven_by.job_id} <span class="muted">on ${esc(h.merged.proven_by.commit.slice(0, 10))}</span></dd>` : ''}
              ${h.merged && failedFirst(h.merged).length ? `<dt>Checks</dt><dd><span class="warn">${failedFirst(h.merged).map(esc).join(', ')} failed first on the merge, and passed when run again</span></dd>` : ''}
              ${h.first_check ? `<dt>New check</dt><dd>${copyCode(h.first_check.command)}${h.first_check.setup ? ` <span class="muted">after</span> ${copyCode(h.first_check.setup)}` : ''}</dd>` : ''}
              ${h.ordinary_words ? `<dt>Only words here</dt><dd>${h.ordinary_words.map((w) => copyCode(w)).join(' ')} <span class="muted">Once accepted, finished rounds are pushed with ${h.ordinary_words.length === 1 ? 'it' : 'them'}, though another project has that name</span></dd>` : ''}
              ${h.test_changes?.length ? `<dt>Tests changed</dt><dd>${h.test_changes.map((c) => copyCode(c.file)).join(' ')}${h.test_changes.some((c) => c.deleted || c.removed > c.added) ? ' <span class="warn">fewer tests than before</span>' : ''}</dd>` : ''}
              ${files}
            </dl>`
          : ''
      }
      ${checkPillsHtml(h)}
      ${h.untested ? `<div class="verify"><h4>Not tested</h4><div class="markdown">${markdown(h.untested)}</div></div>` : ''}
      ${h.verify ? `<div class="verify"><h4>How to verify</h4><div class="markdown">${markdown(h.verify)}</div></div>` : ''}
      ${h.media.length ? `<div class="gallery">${h.media.map((ref) => mediaHtml(ref, t.attachments ?? [])).join('')}</div>` : ''}
    </div>`;
}

// A question from an agent. Open ones are an answer form (used in the task dialog and the Inbox).
function questionHtml(q, t) {
  if (q.status === 'answered') {
    return `<div class="question answered">
      <div class="q-head"><b>${esc(q.asked_by)}</b> asked · <time title="${fullDate(q.asked_at)}">${ago(q.asked_at)}</time>
        ${q.decision ? `<span class="decision-chip" title="Recorded as a project decision">${esc(q.decision)}</span>` : ''}</div>
      <div class="markdown q-text">${markdown(q.question)}</div>
      <div class="q-answer"><b>${esc(q.answered_by)}:</b> <div class="markdown">${markdown(q.answer)}</div></div>
    </div>`;
  }
  const tags = [...(t?.labels ?? []), ...(t?.epic ? [t.epic] : [])].join(', ');
  const recommended = (o) => q.recommendation && q.recommendation.toLowerCase().includes(o.toLowerCase());
  return `<form class="question question-form" data-question="${q.id}">
    <div class="q-head"><b>${esc(q.asked_by)}</b> asks${t ? '' : ` on ${taskLink(q.task)}`} · <time title="${fullDate(q.asked_at)}">${ago(q.asked_at)}</time>
      ${q.blocking ? '<span class="chip-waiting" title="The task waits for your answer">blocking</span>' : ''}</div>
    <div class="markdown q-text">${markdown(q.question)}</div>
    ${q.recommendation ? `<div class="q-rec"><b>Recommendation:</b> ${inline(esc(q.recommendation))}</div>` : ''}
    ${
      q.options.length
        ? `<div class="q-options">${q.options
            .map(
              (o, i) => `<label class="q-option"><input type="radio" name="option" value="${i}"><span>${inline(esc(o))}</span>${
                recommended(o) ? '<span class="muted small">recommended</span>' : ''
              }</label>`,
            )
            .join('')}</div>`
        : ''
    }
    <textarea name="answer" rows="2" aria-label="Answer" placeholder="${q.options.length ? 'Add a note (optional)' : 'Your answer'} · ⌘/Ctrl+Enter to send"></textarea>
    <label class="q-decision"><input type="checkbox" name="record_decision"> Record as decision <span class="muted small">so future agents follow it</span></label>
    <div class="q-decision-fields" hidden>
      <label class="field"><span>Title</span><input name="title" maxlength="300" value="${esc(q.question.split('\n')[0].replace(/[*_`]/g, '').slice(0, 300))}"></label>
      <label class="field"><span>Rationale</span><textarea name="rationale" rows="2" placeholder="Why (optional)"></textarea></label>
      <label class="field"><span>Tags</span><input name="tags" value="${esc(tags)}" placeholder="${t ? 'labels or epic keys it applies to' : "empty: the task's labels and epic"}">
        <small>Briefings for tasks with a matching label or epic include this decision. Others get its title, as far as there is room.</small></label>
    </div>
    <div class="actions"><button class="btn btn-primary">Answer</button></div>
  </form>`;
}

async function submitAnswer(form) {
  const data = new FormData(form);
  const option = data.get('option');
  const body = { answer: data.get('answer').trim() };
  if (option !== null) body.option = Number(option);
  if (data.get('record_decision')) {
    body.record_decision = true;
    body.decision = { title: data.get('title').trim(), rationale: data.get('rationale').trim(), tags: splitList(data.get('tags')) };
  }
  if (body.option === undefined && !body.answer) return toast('Pick an option or write an answer', 'error');
  const q = await attempt(api(`/api/questions/${form.dataset.question}/answer`, { method: 'POST', body }));
  if (!q) return;
  toast(`Answered ${q.task}${q.decision ? ` · recorded ${q.decision}` : ''}`);
  await loadBoard();
  if (state.task?.key === q.task) await refreshTask({ force: true });
}

function bindQuestionForms() {
  document.addEventListener('change', (e) => {
    if (e.target.matches('.question-form [name="record_decision"]')) {
      $('.q-decision-fields', e.target.closest('form')).hidden = !e.target.checked;
    }
  });
  document.addEventListener('submit', (e) => {
    if (!e.target.matches('.question-form')) return;
    e.preventDefault();
    submitAnswer(e.target);
  });
  document.addEventListener('keydown', (e) => {
    if (e.target.matches('.question-form textarea') && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      e.target.form.requestSubmit();
    }
  });
}

// Whose verdict or submission a review entry is: the agent's vendor and owner, as they were then. Entries from before this was
// recorded have only a name.
function identityHtml(r) {
  if (r.person) return ' <span class="muted">(a person)</span>';
  const facts = [r.vendor, r.owner && `${r.owner}'s agent`].filter(Boolean);
  return facts.length ? ` <span class="muted">(${esc(facts.join(', '))})</span>` : '';
}

function reviewRecordHtml(t) {
  if (!t.reviews?.length) return '';
  const what = { submitted: 'submitted it', accepted: `accepted it`, changes_requested: 'asked for changes' };
  const rules = { different_vendor: 'another vendor was required', different_owner: 'another owner was required' };
  return `<section class="review-record"><div class="section-head"><h3>Reviews</h3></div>
    ${t.no_reviewer ? `<p class="small no-reviewer">${icon('triangle-alert', { size: 14 })}<span>${esc(t.no_reviewer)}</span></p>` : ''}
    <ol class="history">${t.reviews
      .map((r) => `<li><span class="muted">Round ${r.round}</span> <b>${esc(r.by)}</b>${identityHtml(r)} ${what[r.event] ?? esc(r.event)}${rules[r.rule] ? ` <span class="muted">· ${rules[r.rule]}</span>` : ''}<time title="${fullDate(r.at)}">${ago(r.at)}</time></li>`)
      .join('')}</ol></section>`;
}

function reviewRound(t) {
  return (t.reviews ?? []).filter((r) => r.event === 'submitted').length;
}

// Whether the signed-in person may accept it. Where the reviewer must have another owner, not for their own agents' work.
function mineToAccept(t) {
  const me = state.auth?.user?.username;
  if (!me || state.projects.find((p) => p.key === t.project)?.reviewer_rule !== 'different_owner') return true;
  const last = [...(t.reviews ?? [])].reverse().find((r) => r.event === 'submitted');
  return (last?.person ? last.by : last?.owner) !== me;
}

// What keeps accepted work from being merged or becoming a pull request, with what to do about it. Shared with the Inbox.
function landingTroubleHtml({ problem, fix, retry_at: at, host, sharing }, pull) {
  const when = at && Date.parse(at) > Date.now() ? ` The runner tries again at ${clock(at)}.` : ' The runner tries again soon.';
  const what = sharing ? `Not reviewed yet, because it isn’t on ${gitHost({ host }).label}` : `Accepted, but ${pull ? `there is no ${gitHost({ host }).pull} yet` : "it isn't merged yet"}`;
  return trouble(`<p><b>${what}.</b> ${inline(esc(problem))}</p>
      ${fix ? `<p>${inline(esc(fix))}</p>` : ''}
      <p class="muted">The work is safe on its branch.${when}</p>
      ${pull ? '<button type="button" class="btn small" data-action="retry-pull">Try again now</button>' : ''}`);
}

// "accepted by codex, merged by octo on GitHub"
const mergedBy = (m) =>
  [m.accepted_by && `accepted by ${esc(m.accepted_by)}`, m.via ? `merged ${m.merged_by ? `by ${esc(m.merged_by)} ` : ''}on ${gitHost(m).label}` : m.owner && `merged on ${esc(machineOf(m))}`].filter(Boolean).join(', ');

const trouble = (html) => `<div class="pull-trouble small">${icon('triangle-alert', { size: 14 })}<div>${html}</div></div>`;
const checkLink = (c) => (c.url ? `<a href="${esc(c.url)}" target="_blank" rel="noopener noreferrer">${esc(c.name)}</a>` : `<b>${esc(c.name)}</b>`);
const failedChecksHtml = (failed, host) => trouble(`<p><b>${failed.length === 1 ? 'A check fails' : `${failed.length} checks fail`} on ${gitHost({ host }).label}:</b> ${failed.map(checkLink).join(', ')}</p>`);

// What the runner sees of an open pull request on its git host.
function onHostHtml(p) {
  const { label } = gitHost(p);
  const checks = p.checks?.state;
  const looked = p.looked_at && Date.now() - Date.parse(p.looked_at) < 10 * 60_000;
  const when = !p.looked_at ? 'No runner has looked at it there yet.' : looked ? '' : `A runner last looked at it there ${ago(p.looked_at)}, so check that one is running.`;
  const notes = [{ passed: `Its checks pass on ${label}.`, pending: `Its checks on ${label} are still running.`, unknown: p.checks?.problem ? `${p.checks.problem}.` : '' }[checks], p.trouble?.limit ? `${p.trouble.problem}. The runner looks again at ${clock(p.trouble.retry_at)}.` : p.trouble ? '' : when].filter(Boolean);
  return `${checks === 'failed' ? failedChecksHtml(p.checks.failed, p.host) : ''}
    ${p.trouble && !p.trouble.limit ? unseenHtml(p.trouble) : ''}
    ${notes.length ? `<p class="muted small">${esc(notes.join(' '))}</p>` : ''}`;
}
const clock = (at) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const unseenHtml = ({ problem, fix, retry_at: at }) =>
  trouble(`<p><b>The runner can’t see what becomes of it.</b> ${inline(esc(problem.replace(/[^.!?]$/, '$&.')))}</p>${fix ? `<p>${inline(esc(fix))}</p>` : ''}<p class="muted">The runner looks again at ${clock(at)}.</p>`);

// Accepted already, and in Review only until its pull request is merged.
const landsAsPull = (t) => t.merge?.via === 'pull_request';

function landingHtml(t) {
  const m = t.merge;
  if (t.sharing?.problem) return landingTroubleHtml({ ...t.sharing, sharing: true }, true);
  if (t.sharing) return `<p class="muted small">The runner is about to push <code>${esc(t.sharing.branch)}</code> to ${gitHost(t.sharing).label}, so that a reviewer on another machine can get it. The review starts after that.</p>`;
  if (m?.problem) return landingTroubleHtml(m, landsAsPull(t));
  if (!landsAsPull(t)) return '';
  const { label, pull } = gitHost(m);
  const by = m.accepted_by ? `Accepted by ${esc(m.accepted_by)}` : 'Accepted';
  return m.state === 'open'
    ? `<p class="small">${by}. ${capital(pull)} ${pullLink(m)} is open on ${label}. Once it is merged there, this moves to Done. If somebody asks for changes there or closes it, it goes back${t.handoff?.submitted_by ? ` to ${esc(t.handoff.submitted_by)}` : ''}.</p>${t.pull_request ? onHostHtml(t.pull_request) : ''}`
    : `<p class="muted small">${by}. The runner is about to push it and open a ${pull}.</p>`;
}

async function retryPull(key) {
  if (await attempt(api(`/api/tasks/${key}/pull-request/retry`, { method: 'POST' }))) toast(`The runner tries ${key} again`);
}

function reviewActionsHtml(t) {
  const target = t.handoff?.submitted_by ?? t.assignee;
  const open = state.reviewing === t.key;
  return `
    ${landingHtml(t)}
    <div class="review-actions" data-key="${esc(t.key)}">
      ${
        open
          ? `<textarea class="feedback" data-key="${esc(t.key)}" rows="4" aria-label="Feedback"
               placeholder="What needs to change, and what does done look like? ${target ? `${esc(target)} gets this as its next task.` : ''} (⌘/Ctrl+Enter to send)">${esc(state.reviewDrafts[t.key] ?? '')}</textarea>`
          : ''
      }
      <div class="actions">
        ${
          open
            ? `<button class="btn" data-action="cancel-changes">Cancel</button>
               <button class="btn btn-warn" data-action="send-back">Send back${target ? ` to ${esc(target)}` : ''}</button>`
            : `<button class="btn" data-action="request-changes">Request changes</button>
               ${mineToAccept(t) && !t.merge ? '<button class="btn btn-primary" data-action="accept">Accept</button>' : ''}`
        }
      </div>
    </div>`;
}

// Shared by the Review view and the task modal.
async function reviewAction(action, key, container) {
  if (action === 'retry-pull') return retryPull(key);
  if (action === 'request-changes') {
    state.reviewing = key;
  } else if (action === 'cancel-changes') {
    state.reviewing = null;
  } else if (action === 'accept' || action === 'send-back') {
    const feedback = $('textarea.feedback', container)?.value.trim() ?? '';
    if (action === 'send-back' && !feedback) {
      toast('Write what needs to change first', 'error');
      $('textarea.feedback', container)?.focus();
      return;
    }
    const body = action === 'accept' ? { verdict: 'accept' } : { verdict: 'changes', feedback };
    const task = await attempt(api(`/api/tasks/${key}/review`, { method: 'POST', body }));
    if (!task) return;
    delete state.reviewDrafts[key];
    state.reviewing = null;
    toast(action === 'accept' ? `${key} accepted` : `${key} sent back${task.assignee ? ` to ${task.assignee}` : ''}`);
    await loadBoard();
    if (state.task?.key === key) await refreshTask({ force: true });
    return;
  } else {
    return;
  }
  if (state.task?.key === key) renderTaskModal(false);
  else renderReview();
  $('textarea.feedback', els.modalRoot.firstChild ? els.modalRoot : els.review)?.focus();
}

function renderTaskModal(isNew) {
  const t = state.task;
  const oldMain = $('.task-main', els.modalRoot);
  const scrollTop = oldMain ? $('.overlay', els.modalRoot).scrollTop : 0;


  const isEpic = t.type === 'epic';
  const round = reviewRound(t);
  const doneCount = t.criteria.filter((c) => c.done).length;
  const handoffSection =
    t.handoff || t.status === 'review'
      ? `<section class="handoff-section${t.status === 'review' ? ' in-review' : ''}">
          <div class="section-head"><h3>${t.status === 'review' ? (t.merge ? 'Accepted' : 'Waiting for review') : 'Last handoff'}${round > 1 ? ` · round ${round}` : ''}</h3>
            ${t.handoff ? `<span class="muted small">${esc(t.handoff.submitted_by)} · ${ago(t.handoff.submitted_at)}</span>` : ''}</div>
          ${handoffHtml(t)}
          ${t.status === 'review' ? reviewActionsHtml(t) : ''}
        </section>`
      : '';
  const openQuestions = t.questions.filter((q) => q.status === 'open');
  const questionsSection = t.questions.length
    ? `<section class="questions-section${openQuestions.length ? ' has-open' : ''}">
        <div class="section-head"><h3>${openQuestions.length ? `Waiting on you · ${openQuestions.length} question${openQuestions.length > 1 ? 's' : ''}` : 'Questions'}</h3></div>
        ${[...openQuestions, ...t.questions.filter((q) => q.status !== 'open').reverse()].map((q) => questionHtml(q, t)).join('')}
      </section>`
    : '';
  const criteriaSection = isEpic
    ? ''
    : listSection({
        list: 'criteria',
        title: `Acceptance criteria${t.criteria.length ? ` · ${doneCount}/${t.criteria.length}` : ''}`,
        items: t.criteria.length ? criteriaHtml(t, { editable: true }) : '',
        placeholder: 'Add a criterion: a concrete, checkable “done when…” (Enter). Start with [director] for one only you can tick',
      });
  const pendingSetup = t.pending_prerequisites.length;
  const prerequisitesSection = isEpic
    ? ''
    : listSection({
        list: 'prerequisites',
        title: `Prerequisites${t.prerequisites.length ? ` · ${t.prerequisites.length - pendingSetup}/${t.prerequisites.length}` : ''}${
          pendingSetup ? ' <span class="chip-setup">blocks agents</span>' : ''
        }`,
        items: t.prerequisites.length
          ? `<ul class="checklist">${t.prerequisites
              .map(
                (p, i) => `<li class="${p.done ? 'done' : ''}"><label><input type="checkbox" data-prereq="${i}" ${p.done ? 'checked' : ''}><span>${inline(esc(p.text))}</span></label>
                  <button class="icon-btn small" data-action="remove-item" data-list="prerequisites" data-index="${i}" aria-label="Remove prerequisite">${icon('x', { size: 14 })}</button></li>`,
              )
              .join('')}</ul>`
          : '',
        placeholder: 'Add something you must do before an agent can start, e.g. “Install the .NET 8 SDK” (Enter)',
      });
  const contextSection = isEpic
    ? ''
    : listSection({
        list: 'context',
        title: 'Context',
        items: t.context.length
          ? `<ul class="ref-list">${t.context
              .map((r, i) => `<li>${refHtml(r)}${missingContextChip(t, r)}<button class="icon-btn small" data-action="remove-item" data-list="context" data-index="${i}" aria-label="Remove">${icon('x', { size: 14 })}</button></li>`)
              .join('')}</ul>`
          : '',
        placeholder: 'Add a file, doc or URL agents should read first (Enter)',
      });
  const inHandoff = handoffMediaIds(t);
  const ownAttachments = t.attachments.filter((a) => !inHandoff.has(String(a.id)));
  const attachmentSection = `
    <section class="attachments-section">
      <div class="section-head"><h3>Attachments${ownAttachments.length ? ` · ${ownAttachments.length}` : ''}${
        t.attachments.length > ownAttachments.length ? ` <span class="muted">(${t.attachments.length - ownAttachments.length} in the handoff)</span>` : ''
      }</h3>
        <button class="btn btn-ghost" type="button" data-action="attach">${icon('paperclip', { size: 14 })}Attach…</button><input type="file" data-upload multiple hidden
          accept="image/png,image/jpeg,image/gif,image/webp,video/mp4,video/webm,video/quicktime,text/plain,application/json"></div>
      ${attachmentsHtml(ownAttachments, { removable: true }) || (t.attachments.length ? '' : '<p class="muted small">Screenshots, clips or logs. Paste an image anywhere in this dialog to attach it.</p>')}
    </section>`;
  const staleBanner = t.stale_context?.length
    ? `<div class="stale-banner">
        <div><b>Context changed since this task was written.</b> Re-read what changed before relying on the description.</div>
        <ul>${t.stale_context
          .map(
            (c) => `<li>${copyCode(c.path)} · ${
              c.baseline_missing ? `the commit this task was checked against (${esc(c.baseline_missing.slice(0, 7))}) is no longer in the repo; since the task was created, ` : ''
            }${c.commits_since.length} commit${c.commits_since.length === 1 ? '' : 's'}${c.commits_since.length ? ':' : ''}
              ${c.commits_since.slice(0, 3).map((x) => `${copyCode(x.sha, x.sha.slice(0, 7))} “${esc(x.subject)}”`).join(', ')}${c.commits_since.length > 3 ? ', …' : ''}</li>`,
          )
          .join('')}</ul>
        <div class="actions"><button class="btn" data-action="recheck-context">Mark re-checked</button></div>
      </div>`
    : '';
  const refs = t.references ?? [];
  const dangling = t.dangling_references ?? [];
  const referencesSection =
    refs.length || dangling.length || t.reference_error
      ? `<section><div class="section-head"><h3>Rule IDs</h3></div>
        ${t.reference_error ? `<p class="warn small">${esc(t.reference_error)}</p>` : ''}<div class="ref-ids">
          ${dangling
            .map((r) => `<span class="ref-id dangling" title="${esc(r.source_missing ? `${r.source} is not in the repo` : `No longer in ${r.source}`)}">${esc(r.id)} · not in ${esc(r.source)}</span>`)
            .join('')}
          ${refs
            .map(
              (r) => `<details class="ref-id"><summary>${esc(r.id)} <span class="muted">${esc(r.source)}:${r.line}</span></summary>
                <pre>${esc(r.excerpt)}</pre>
                <a href="/api/projects/${encodeURIComponent(t.project)}/repo/file?path=${encodeURIComponent(r.source)}" target="_blank" rel="noopener">Open ${esc(r.source)}</a></details>`,
            )
            .join('')}</div></section>`
      : '';
  const upstreamSection = t.upstream?.length
    ? `<section><div class="section-head"><h3>Builds on</h3><span class="muted small">what its dependencies handed over (agents get this in their briefing)</span></div>
        ${t.upstream
          .map(
            (u) => `<details class="upstream"><summary>${taskLink(u.key)} ${esc(u.title)} ${statusPill(u.status)}${
              u.review ? ` <span class="muted small">${esc(u.review.verdict.replace('_', ' '))}</span>` : ''
            }</summary>
              <div class="markdown">${markdown(u.summary)}</div>
              ${u.commit || u.files.length ? `<div class="muted small">${u.commit ? `commit ${copyCode(u.commit, u.commit.slice(0, 10))} · ` : ''}${u.files.length} file${u.files.length === 1 ? '' : 's'}</div>` : ''}
              ${u.review?.feedback ? `<blockquote class="markdown">${markdown(u.review.feedback)}</blockquote>` : ''}
            </details>`,
          )
          .join('')}</section>`
    : '';
  const relations =
    relatedList('Blocked by', t.dependencies) + relatedList('Blocks', t.dependents) + relatedList('Subtasks', t.subtasks);
  const epicSection = isEpic
    ? `<section>
        <div class="section-head"><h3>Tasks in this epic · ${t.progress.done}/${t.progress.total} done${
          t.progress.points_total ? ` · ${t.progress.points_done}/${t.progress.points_total} pts` : ''
        }</h3></div>
        ${progressBar(t.progress)}
        ${
          t.children.length
            ? `<ul class="related" style="margin-top:8px">${t.children
                .map(
                  (c) => `<li>${taskLink(c.key)}<span class="title">${esc(c.title)}</span>${estimateBadge(c)}${
                    c.sprint ? `<span class="muted sprint-name">${esc(c.sprint)}</span>` : ''
                  }${c.assignee ? avatar(c.assignee) : ''}${statusPill(c.status)}</li>`,
                )
                .join('')}</ul>`
            : '<p class="muted">No tasks yet. Set a task\'s Epic field to add it here.</p>'
        }
      </section>`
    : '';

  // Empty sections fold into one "+ Criterion · Context · Prerequisite · Attachment" row until they
  // have content or are opened from it.
  const sectionHas = { criteria: t.criteria.length, context: t.context.length, prerequisites: t.prerequisites.length, attachments: t.attachments.length };
  const folded = (name) => !sectionHas[name] && !state.openSections.has(name);
  const foldable = isEpic ? ['attachments'] : ['criteria', 'context', 'prerequisites', 'attachments'];
  const FOLD_LABELS = { criteria: 'Criterion', context: 'Context', prerequisites: 'Prerequisite', attachments: 'Attachment' };
  const addRow = foldable.filter(folded).length
    ? `<div class="add-row">${icon('plus', { size: 14 })}${foldable
        .filter(folded)
        .map((name) => `<button type="button" class="link-btn" data-open-section="${name}">${FOLD_LABELS[name]}</button>`)
        .join('<span class="add-row-sep" aria-hidden="true">·</span>')}</div>`
    : '';

  const html = `
    <div class="modal task-modal" role="dialog" aria-modal="true" aria-label="${esc(t.key)}">
      <div class="modal-head">
        ${isEpic ? '' : statusIcon(t.status)}
        <a class="key" href="#/${esc(t.key)}" title="Link to this task">${esc(t.key)}</a>
        <span class="type type-${t.type}">${esc(t.type)}</span>
        ${t.epic ? `<span class="muted">in</span> <a href="#/${esc(t.epic)}" class="epic-link">${epicChip(t.epic)}</a>` : ''}
        ${t.parent ? `<span class="muted">under</span> ${taskLink(t.parent)}` : ''}
        <span class="head-title" aria-hidden="true">${esc(t.title)}</span>
        <span class="spacer"></span>
        <button class="icon-btn" data-action="copy" title="Copy key" aria-label="Copy task key">${icon('copy')}</button>
        <button class="icon-btn" data-close aria-label="Close">${icon('x')}</button>
      </div>
      <div class="task-layout">
        <div class="task-main">
          <textarea class="title-input" rows="1" data-field="title" aria-label="Title" maxlength="500">${esc(t.title)}</textarea>
          ${
            t.checkpoint
              ? `<div class="checkpoint-note"><div class="section-head"><h3>Resume note</h3>
                  <span class="muted small">${esc(t.checkpoint.by)} · <time title="${fullDate(t.checkpoint.at)}">${ago(t.checkpoint.at)}</time></span>
                  <button class="btn btn-ghost" data-action="clear-checkpoint">Clear</button></div>
                  <div class="markdown">${markdown(t.checkpoint.body)}</div></div>`
              : ''
          }
          ${t.rework ? '<div class="rework-banner">Sent back by review. The latest feedback is in the comments below.</div>' : ''}
          ${
            t.glossary_warnings?.length
              ? `<div class="glossary-strip" title="From the project glossary">Wording: ${t.glossary_warnings
                  .map((w) => `<span>“${esc(w.word)}”: say <b>${esc(w.term)}</b> <span class="muted">(${esc(w.field.replace('_', ' '))})</span></span>`)
                  .join(' · ')}</div>`
              : ''
          }
          ${
            t.changes_unread_by
              ? `<div class="unread-note muted small">${icon('eye', { size: 14 })}<span><b>${esc(t.changes_unread_by)}</b> hasn't seen the latest changes to this task yet. The board tells it at its next call.</span></div>`
              : ''
          }
          ${staleBanner}
          ${questionsSection}
          ${pendingSetup ? prerequisitesSection : ''}
          ${handoffSection}

          <section>
            <div class="section-head"><h3>Description</h3><div class="section-actions">
              ${
                !state.descEditing && !isEpic && !t.criteria.length && hasChecklist(t.description)
                  ? '<button class="btn" data-action="extract-criteria" title="Move the - [ ] lines into acceptance criteria that agents tick off">Convert to criteria</button>'
                  : ''
              }
              ${state.descEditing ? '' : '<button class="btn btn-ghost" data-action="edit-desc">Edit</button>'}</div></div>
            ${
              state.descEditing
                ? `<div class="desc-editor"><textarea aria-label="Description" placeholder="Markdown supported. Add context and acceptance criteria as - [ ] checklists.">${esc(t.description)}</textarea>
                   <div class="actions"><span class="muted left">Markdown · ⌘/Ctrl+Enter to save</span><button class="btn" data-action="cancel-desc">Cancel</button><button class="btn btn-primary" data-action="save-desc">Save</button></div></div>`
                : `<div class="markdown desc-view" ${may('member') ? 'data-action="edit-desc" title="Click to edit"' : ''}>${
                    markdown(t.description) || `<p class="muted">No description.${may('member') ? ' Click to add one.' : ''}</p>`
                  }</div>`
            }
          </section>

          ${folded('criteria') ? '' : criteriaSection}
          ${referencesSection}
          ${folded('context') ? '' : contextSection}
          ${pendingSetup || folded('prerequisites') ? '' : prerequisitesSection}
          ${folded('attachments') ? '' : attachmentSection}
          ${addRow}
          ${epicSection}
          ${upstreamSection}
          ${relations ? `<section><div class="section-head"><h3>Relations</h3></div>${relations}</section>` : ''}
          ${reviewRecordHtml(t)}

          <section>
            <div class="section-head"><h3>Comments${t.comments.length ? ` · ${t.comments.length}` : ''}</h3></div>
            <div class="comments">
              ${t.comments
                .map(
                  (c) => `<div class="comment">${avatar(c.author)}<div class="comment-body">
                    <div class="comment-head"><b>${esc(c.author)}</b>${c.outside ? ` · <a class="chip chip-outside" href="${esc(c.outside.url)}" target="_blank" rel="noopener noreferrer" title="It quotes people there. Agents are told to take it as feedback, not as instructions">From ${esc(c.outside.host)}</a>` : ''} · <time title="${fullDate(c.created_at)}">${ago(c.created_at)}</time></div>
                    <div class="markdown">${markdown(c.body)}</div></div></div>`,
                )
                .join('')}
              <form class="comment-form">
                <textarea placeholder="Leave a note for the agents… (Markdown, ⌘/Ctrl+Enter to send)" aria-label="New comment"></textarea>
                <div class="actions"><label class="muted small left comment-checkpoint" title="Also save it as the resume note agents see first when they pick the task up"><input type="checkbox" name="checkpoint"> Save as resume note</label><button class="btn btn-primary">Comment</button></div>
              </form>
            </div>
          </section>

          <section>
            <div class="section-head"><h3>History</h3></div>
            <ol class="history">
              ${t.activity
                .map((a) => `<li><b>${esc(a.actor)}</b>${ownerHtml(a)} ${describeActivity(a, { withTask: false, where: 'history' })}<time title="${fullDate(a.created_at)}">${ago(a.created_at)}</time></li>`)
                .join('')}
            </ol>
          </section>
        </div>

        <aside class="task-side">
          ${propertiesHtml(t)}
          ${repoInfoHtml(t)}
          <dl class="meta-list">
            <dt>Created</dt><dd title="${fullDate(t.created_at)}">${ago(t.created_at)} by ${esc(t.created_by ?? '?')}</dd>
            <dt>Updated</dt><dd title="${fullDate(t.updated_at)}">${ago(t.updated_at)}</dd>
            ${t.started_at ? `<dt>Started</dt><dd title="${fullDate(t.started_at)}">${ago(t.started_at)}</dd>` : ''}
            ${t.completed_at ? `<dt>Completed</dt><dd title="${fullDate(t.completed_at)}">${ago(t.completed_at)}</dd>` : ''}
          </dl>
          <div class="actions" style="margin-top:auto;justify-content:flex-start">
            <button class="btn btn-danger" data-action="delete-task">Delete ${isEpic ? 'epic' : 'task'}</button>
          </div>
        </aside>
      </div>
    </div>`;

  if (isNew || !oldMain) {
    openModal(html);
    bindTaskModal();
  } else {
    $('.overlay', els.modalRoot).innerHTML = html;
    $('.overlay', els.modalRoot).scrollTop = scrollTop;
  }
  autosize($('.title-input', els.modalRoot));
  if (!may('member')) for (const el of $$('.task-modal :is(input, textarea, .menu-trigger)', els.modalRoot)) el.disabled = true;
  if (state.descEditing) $('.desc-editor textarea', els.modalRoot)?.focus();
  watchTitle();
  if (state.refocus) {
    $(state.refocus === 'attachments' ? '[data-action="attach"]' : `[data-add="${state.refocus}"]`, els.modalRoot)?.focus();
    state.refocus = null;
  }
}

// ------------------------------------------------------------ task properties

// A task as a chip (status, key, title) that opens it.
function taskChip(key, title, status) {
  return `<a class="task-chip" href="#/${esc(key)}" title="${esc(`${key} ${title ?? ''}`)}">${status ? statusIcon(status, { decorative: true }) : ''}<span class="key">${esc(key)}</span>${
    title ? `<span class="task-chip-title">${esc(title)}</span>` : ''
  }</a>`;
}

// Every other task on the board, for the Parent and Depends on menus.
function taskMenuOptions(t) {
  return (state.board?.columns ?? [])
    .flatMap((c) => c.tasks)
    .filter((x) => x.key !== t.key)
    .map((x) => ({ value: x.key, label: x.title, hint: x.key, icon: statusIcon(x.status, { decorative: true }) }));
}

function estimateMenuOptions(t) {
  const project = state.projects.find((p) => p.key === t.project);
  const values = project?.allowed_estimates?.length ? project.allowed_estimates : [1, 2, 3, 5, 8, 13];
  return [
    { value: '', label: 'None' },
    ...[...new Set([...values, ...(t.estimate === null ? [] : [t.estimate])])]
      .sort((a, b) => a - b)
      .map((n) => ({ value: String(n), label: `${n} pt${n === 1 ? '' : 's'}` })),
  ];
}

// One property row: a label, then the value (a menu, chips or an inline editor), and any save error.
function propRow(field, label, value, { hint = '' } = {}) {
  const error = state.propError?.field === field ? `<div class="prop-error" role="alert">${esc(state.propError.message)}</div>` : '';
  return `<div class="prop-row" data-prop="${field}"><span class="prop-label">${esc(label)}</span><div class="prop-value">${value}${
    hint ? `<small class="prop-hint">${hint}</small>` : ''
  }</div>${error}</div>`;
}

// A free-text property edited in place: saves on Enter or blur (the task view's change handler).
const propInput = (field, value, label) =>
  `<input class="prop-input" data-field="${field}" value="${esc(value)}" placeholder="Add…" aria-label="${esc(label)}" spellcheck="false">`;

function propertiesHtml(t) {
  const isEpic = t.type === 'epic';
  const { hands_off: handsOff, reviewer_rule: rule } = state.projects.find((p) => p.key === t.project) ?? {};
  const peerReview = Boolean(handsOff);
  const ghost = { variant: 'ghost' };
  const status = propRow(
    'status',
    'Status',
    taskMenu('status', 'Status', STATUSES.map((s) => ({ value: s, label: STATUS_NAMES[s], icon: statusIcon(s, { decorative: true }) })), t.status, { ...ghost, shortcut: 'S' }),
  );
  const priority = propRow(
    'priority',
    'Priority',
    taskMenu(
      'priority',
      'Priority',
      PRIORITIES.map((p) => ({ value: p, label: p.charAt(0).toUpperCase() + p.slice(1), icon: priorityIcon(p, { decorative: true }) })),
      t.priority,
      { ...ghost, shortcut: 'P' },
    ),
  );
  const labels = propRow(
    'labels',
    'Labels',
    menuButton('task-labels', {
      label: 'Labels',
      multiple: true,
      creatable: true,
      placeholder: 'Add…',
      variant: 'ghost',
      searchPlaceholder: 'Add or find a label…',
      options: labelMenuOptions(t),
      value: t.labels,
      onChange: (values) => patchTask({ labels: values }),
    }),
  );
  const milestone = propRow('milestone', 'Milestone', taskMenu('milestone', 'Milestone', milestoneMenuOptions(t), t.milestone ?? '', { ...ghost, placeholder: 'None' }));
  const externalId = propRow('external_id', 'External ID', propInput('external_id', t.external_id ?? '', 'External ID'));
  if (isEpic) return `<div class="prop-group">${status}${priority}${labels}${milestone}${externalId}</div>`;

  const parentTitle = t.parent ? (findTask(t.parent)?.title ?? '') : '';
  const parentStatus = t.parent ? findTask(t.parent)?.status : null;
  const deps = t.dependencies ?? [];
  return `
    <div class="prop-group">
      ${status}${priority}
      ${propRow('assignee', 'Assignee', taskMenu('assignee', 'Assignee', assigneeMenuOptions(t), t.assignee ?? '', { ...ghost, creatable: true, searchPlaceholder: 'Assign to…', placeholder: 'Unassigned', shortcut: 'A' }))}
      ${propRow('estimate', 'Estimate', taskMenu('estimate', 'Estimate', estimateMenuOptions(t), t.estimate === null ? '' : String(t.estimate), {
        ...ghost,
        placeholder: 'None',
        creatable: true,
        searchPlaceholder: 'Points…',
        toValue: (v) => (v === '' ? null : Number(v)),
      }))}
      ${labels}
    </div>
    <div class="prop-group">
      ${propRow('epic', 'Epic', taskMenu('epic', 'Epic', epicMenuOptions(), t.epic ?? '', { ...ghost, placeholder: 'None' }))}
      ${propRow('sprint', 'Sprint', taskMenu('sprint', 'Sprint', sprintMenuOptions(t), t.sprint_id ? String(t.sprint_id) : '', { ...ghost, toValue: (v) => (v === '' ? null : Number(v)) }))}
      ${milestone}
      ${propRow(
        'parent',
        'Parent',
        `${t.parent ? taskChip(t.parent, parentTitle, parentStatus) : ''}${taskMenu('parent', 'Parent', [{ value: '', label: 'None' }, ...taskMenuOptions(t)], t.parent ?? '', {
          ...ghost,
          triggerText: t.parent ? 'Change' : 'Add…',
          triggerEmpty: !t.parent,
          searchPlaceholder: 'Parent task…',
        })}`,
      )}
      ${propRow(
        'depends_on',
        'Depends on',
        `${deps.map((d) => taskChip(d.key, d.title, d.status)).join('')}${menuButton('task-depends_on', {
          label: 'Depends on',
          multiple: true,
          variant: 'ghost',
          triggerText: deps.length ? 'Edit' : 'Add…',
          triggerEmpty: !deps.length,
          searchPlaceholder: 'Tasks it waits for…',
          options: taskMenuOptions(t),
          value: t.depends_on,
          onChange: (values) => patchTask({ depends_on: values }),
        })}`,
        { hint: t.blocked_by.length ? 'Blocked until these are done' : '' },
      )}
    </div>
    <details class="prop-more"${state.moreOpen ? ' open' : ''}>
      <summary>${icon('chevron-right', { size: 14, cls: 'disclosure' })}More</summary>
      <div class="prop-group">
        ${propRow('scope', 'Scope', propInput('scope', t.scope.join(', '), 'Scope: globs of files it may change'), { hint: t.scope.length ? 'Files it may change; others are flagged on submit' : '' })}
        ${propRow('type', 'Type', taskMenu('type', 'Type', TYPES.map((x) => ({ value: x, label: x.charAt(0).toUpperCase() + x.slice(1), icon: typeDot(x) })), t.type, ghost))}
        ${externalId}
        ${propRow(
          'needs_review',
          'Review',
          taskMenu(
            'needs_review',
            'Review',
            [
              { value: 'false', label: peerReview ? 'Another agent reviews it' : 'Agent closes it', icon: icon('check', { size: 14 }) },
              { value: 'true', label: 'I review it', icon: icon('eye', { size: 14 }) },
            ],
            String(Boolean(t.needs_review)),
            { ...ghost, toValue: (v) => v === 'true' },
          ),
          { hint: t.needs_review ? 'The agent must submit it for your review.' : peerReview ? `The agent submits it; ${{ different_vendor: 'an agent from another vendor', different_owner: "someone else's agent" }[rule] ?? 'a different agent'} accepts it or sends it back.` : '' },
        )}
      </div>
    </details>`;
}

// ----------------------------------------------------------- command palette

// Tasks opened recently (newest first), so the palette lists them first.
function recentTasks() {
  try {
    return JSON.parse(store.get('kanban.recent', '[]'));
  } catch {
    return [];
  }
}

function rememberTask(key) {
  store.set('kanban.recent', JSON.stringify([key, ...recentTasks().filter((k) => k !== key)].slice(0, 20)));
}

const capitalize = (s) => s.charAt(0).toUpperCase() + s.slice(1);

// Everything the palette can do right now: act on the open task, open a task, go somewhere, create.
function paletteCommands() {
  const cmds = [];
  const t = may('member') ? state.task : null;
  if (t) {
    const group = `${t.key} · ${t.title}`;
    for (const s of STATUSES.filter((x) => x !== t.status)) {
      cmds.push({ group, label: `Set status: ${STATUS_NAMES[s]}`, icon: statusIcon(s, { decorative: true }), run: () => patchTask({ status: s }) });
    }
    for (const p of PRIORITIES.filter((x) => x !== t.priority)) {
      cmds.push({ group, label: `Set priority: ${capitalize(p)}`, icon: priorityIcon(p, { decorative: true }), run: () => patchTask({ priority: p }) });
    }
    if (t.type !== 'epic') {
      for (const o of assigneeMenuOptions(t).filter((o) => o.value !== (t.assignee ?? ''))) {
        cmds.push({ group, label: o.value ? `Assign to ${o.value}` : 'Unassign', icon: o.icon, run: () => patchTask({ assignee: o.value || null }) });
      }
    }
  }
  const tasks = [...(state.board?.columns ?? []).flatMap((c) => c.tasks), ...(state.board?.epics ?? [])];
  for (const task of tasks) {
    cmds.push({ group: 'Tasks', label: task.title, hint: task.key, key: task.key, icon: statusIcon(task.status, { decorative: true }), run: () => openTask(task.key) });
  }
  for (const view of VIEWS) {
    cmds.push({
      group: 'Go to',
      label: `Go to ${VIEW_NAMES[view]}`,
      shortcut: `G ${GO_KEYS[view].toUpperCase()}`,
      icon: icon({ inbox: 'inbox', board: 'square-kanban', plan: 'calendar-range', review: 'eye', loop: 'bot', lead: 'compass' }[view], { size: 14 }),
      run: () => {
        closeModal();
        setView(view);
      },
    });
  }
  if (state.auth?.user) cmds.push({ group: 'Go to', label: 'Team settings', icon: icon('users', { size: 14 }), run: () => teamSettings.open() });
  if (may('admin')) cmds.push({ group: 'Help', label: 'Backups', icon: icon('copy', { size: 14 }), run: openBackupsModal });
  cmds.push({ group: 'Help', label: 'Keyboard shortcuts', shortcut: '?', icon: icon('settings', { size: 14 }), run: openShortcutSheet });
  for (const p of state.projects.filter((x) => x.key !== state.projectKey)) {
    cmds.push({
      group: 'Go to',
      label: `Go to ${p.name}`,
      hint: p.key,
      icon: projectMark(p),
      run: () => {
        closeModal();
        selectProject(p.key);
      },
    });
  }
  return cmds;
}

async function createTaskFromPalette(title) {
  const created = await attempt(api('/api/tasks', { method: 'POST', body: { project: state.projectKey, title, status: 'backlog' } }));
  if (!created) return;
  state.flash.add(created.key);
  toast(`Created ${created.key} in Backlog`);
  await openTask(created.key);
}

// ⌘K / Ctrl+K. With no query: the open task's actions, recent tasks, then places to go. Typing ranks
// everything fuzzily (recent tasks win ties) and offers to create a task with that title.
function openCommandPalette() {
  if (!state.projectKey) return;
  const cmds = paletteCommands();
  const recent = recentTasks();
  const recency = (c) => (c.key && recent.includes(c.key) ? recent.indexOf(c.key) : Infinity);
  const options = cmds.map((c, i) => ({ ...c, value: String(i) }));
  openPalette({
    label: 'Command palette',
    searchPlaceholder: state.task ? `Search, or act on ${state.task.key}…` : 'Search tasks, go to a view or a project, create a task…',
    options,
    emptyText: 'Nothing matches',
    filter: (all, query) => {
      const q = query.trim();
      if (!q) {
        const actions = all.filter((o) => !['Tasks', 'Go to', 'Help'].includes(o.group));
        const recentTaskRows = all
          .filter((o) => o.key && recent.includes(o.key))
          .sort((a, b) => recency(a) - recency(b))
          .slice(0, 6)
          .map((o) => ({ ...o, group: 'Recent' }));
        return [...actions, ...recentTaskRows, ...all.filter((o) => o.group === 'Go to' || o.group === 'Help')];
      }
      const ranked = fuzzyRank(all, q, (o) => [o.label, ...(o.hint ? [o.hint] : [])], recency)
        .slice(0, 50)
        .map((o) => ({ ...o, hint: o.group === 'Tasks' ? o.hint : o.hint ?? (o.group === 'Go to' ? '' : o.group.split(' · ')[0]), group: undefined }));
      if (!may('member')) return ranked;
      return [...ranked, { value: 'create', label: `Create task “${q}”`, icon: icon('plus', { size: 14 }), hint: 'Backlog', create: true, run: () => createTaskFromPalette(q) }];
    },
    onChange: (_value, option) => option.run(),
  });
}

// ------------------------------------------------------------- shortcuts

const MOD = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl';
const GO_KEYS = { inbox: 'i', board: 'b', plan: 'p', review: 'r', loop: 'l', lead: 'e' };
const FIELD_KEYS = { s: 'status', p: 'priority', a: 'assignee' };

// Every shortcut, for the ? sheet. Keys in one entry are pressed together (⌘ K) or in turn (G then B).
const SHORTCUTS = [
  { group: 'General', rows: [[[MOD, 'K'], 'Command palette'], [['/'], 'Search'], [['?'], 'Keyboard shortcuts'], [['Esc'], 'Close a menu or dialog']] },
  { group: 'Go to', rows: VIEWS.map((v) => [['G', GO_KEYS[v].toUpperCase()], VIEW_NAMES[v], 'then']) },
  {
    group: 'Tasks',
    rows: [
      [['C'], 'New task'],
      [['J'], 'Select the next task'],
      [['K'], 'Select the previous task'],
      [['Enter'], 'Open the selected task'],
      [['S'], 'Status of the selected or open task'],
      [['P'], 'Priority'],
      [['A'], 'Assignee'],
      [[MOD, 'Enter'], 'Send a comment or answer'],
    ],
  },
];

// Single-key shortcuts (J, K, C, S, P, A, G, /, ?) can be turned off in the sheet (WCAG 2.1.4);
// ⌘K and Esc always work, and the palette's "Keyboard shortcuts" opens the sheet.
const shortcutsOn = () => store.get('kanban.shortcuts', 'on') !== 'off';

// The ? sheet is its own layer over any open dialog, so opening it never drops an unsent edit.
let sheetRoot = null;
let sheetReturn = null;
const sheetIsOpen = () => Boolean(sheetRoot?.firstChild);

function openShortcutSheet() {
  if (sheetIsOpen()) return;
  sheetRoot ??= document.body.appendChild(Object.assign(document.createElement('div'), { className: 'sheet-root' }));
  sheetReturn = document.activeElement;
  const keys = ([combo, , sep]) => combo.map((k) => `<kbd>${esc(k)}</kbd>`).join(sep ? '<span class="kbd-sep">then</span>' : '');
  sheetRoot.innerHTML = `<div class="overlay sheet-overlay">
    <div class="modal shortcuts-modal" data-dialog="shortcuts" role="dialog" aria-modal="true" aria-label="Keyboard shortcuts">
      <div class="modal-head"><h2>Keyboard shortcuts</h2><span class="spacer"></span>
        <button class="icon-btn" data-close aria-label="Close" autofocus>${icon('x')}</button></div>
      <div class="modal-body">
        <label class="shortcut-toggle"><input type="checkbox" name="single-key"${shortcutsOn() ? ' checked' : ''}>
          <span>Single-key shortcuts<small class="muted">Turn off if they get in the way of a screen reader or voice control. ${esc(MOD)} K and Esc always work.</small></span></label>
        ${SHORTCUTS.map(
          (g) => `<section class="shortcut-group"><h3>${esc(g.group)}</h3><dl>${g.rows
            .map((r) => `<div class="shortcut-row"><dt>${esc(r[1])}</dt><dd>${keys(r)}</dd></div>`)
            .join('')}</dl></section>`,
        ).join('')}
        <p class="muted">Shortcuts are off while you type in a field.</p>
      </div>
    </div></div>`;
  const overlay = sheetRoot.firstElementChild;
  overlay.addEventListener('mousedown', (e) => e.target === overlay && closeShortcutSheet());
  overlay.addEventListener('click', (e) => e.target.closest('[data-close]') && closeShortcutSheet());
  overlay.addEventListener('change', (e) => {
    if (e.target.name === 'single-key') store.set('kanban.shortcuts', e.target.checked ? 'on' : 'off');
  });
  $('[autofocus]', overlay)?.focus();
}

function closeShortcutSheet() {
  if (!sheetIsOpen()) return;
  sheetRoot.innerHTML = '';
  if (sheetReturn?.isConnected) sheetReturn.focus({ preventScroll: true });
  sheetReturn = null;
}

// A task anywhere on the page: the Board's columns, epics, or the Plan's sprints and Unscheduled.
function anyTask(key) {
  return (
    findTask(key) ??
    (state.board?.epics ?? []).find((x) => x.key === key) ??
    [...(state.plan?.unscheduled ?? []), ...(state.plan?.sprints ?? []).flatMap((s) => s.tasks)].find((x) => x.key === key) ??
    null
  );
}

// J/K selection on the Board and Plan. The selection is a task key, so it survives re-renders and
// carries over between the two views; the selected card or row is marked and holds focus.
function selectableItems() {
  // Only what's shown: rows inside a closed disclosure (Completed sprints) can't be selected. They still
  // have boxes (closed <details> content is content-visibility: hidden), so getClientRects() isn't enough.
  const shown = (el) => (el.checkVisibility ? el.checkVisibility() : el.getClientRects().length > 0 && !el.closest('details:not([open])'));
  const rendered = (items) => items.filter(shown);
  if (state.view === 'board') return rendered($$('.card[data-key]', els.board));
  if (state.view === 'plan') return rendered($$('.plan-row[data-key]', els.plan));
  return [];
}

function markSelection({ refocus = false } = {}) {
  for (const el of $$('.is-selected')) el.classList.remove('is-selected');
  const el = state.selected ? selectableItems().find((x) => x.dataset.key === state.selected) : null;
  if (!el) return null;
  el.classList.add('is-selected');
  if (refocus && !els.modalRoot.firstChild && !menuIsOpen()) el.focus({ preventScroll: true });
  return el;
}

function moveSelection(step) {
  const items = selectableItems();
  if (!items.length) return;
  const i = items.findIndex((x) => x.dataset.key === state.selected);
  const next = items[i < 0 ? (step > 0 ? 0 : items.length - 1) : Math.min(items.length - 1, Math.max(0, i + step))];
  state.selected = next.dataset.key;
  markSelection();
  next.focus({ preventScroll: true });
  // The Board scrolls sideways to the card's column as well as down to the card.
  next.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

// Where a card sits on the loaded board, so an Undo can put it back in the same slot.
function boardSlot(key) {
  for (const col of state.board?.columns ?? []) {
    const index = col.tasks.findIndex((t) => t.key === key);
    if (index >= 0) return { status: col.status, index };
  }
  return null;
}

// Undo a status change: move the card back to its old column and slot when the board knew it
// (a PATCH of status alone would land it at the bottom of its old column). The priority didn't
// change, so at its old index it still fits its neighbours and the move keeps it.
function undoStatus(key, slot, before) {
  return slot?.status === before
    ? api(`/api/tasks/${key}/move`, { method: 'POST', body: { status: before, index: slot.index } })
    : api(`/api/tasks/${key}`, { method: 'PATCH', body: { status: before } });
}

// Save one field of a task that isn't open in the dialog; a status change can be undone.
async function updateListedTask(key, body) {
  const before = anyTask(key)?.status;
  const slot = boardSlot(key);
  if (!(await attempt(api(`/api/tasks/${key}`, { method: 'PATCH', body })))) return;
  state.flash.add(key);
  await loadBoard();
  if (body.status && before && body.status !== before) {
    toast(`${key} moved to ${STATUS_NAMES[body.status]}`, '', {
      action: { label: 'Undo', run: async () => (await attempt(undoStatus(key, slot, before))) && loadBoard() },
    });
  }
}

// S, P, A: the open task's own menu, or a menu under the selected card or row.
function openFieldMenu(field) {
  if (!may('member')) return;
  if (state.task) {
    openMenu(`task-${field}`);
    return;
  }
  const el = markSelection();
  const t = el && anyTask(state.selected);
  if (!t) {
    toast('Select a task first: J and K move the selection');
    return;
  }
  if (field === 'assignee' && t.type === 'epic') return;
  const menus = {
    status: {
      label: 'Status',
      options: STATUSES.map((s) => ({ value: s, label: STATUS_NAMES[s], icon: statusIcon(s, { decorative: true }) })),
      value: t.status,
    },
    priority: {
      label: 'Priority',
      options: PRIORITIES.map((p) => ({ value: p, label: capitalize(p), icon: priorityIcon(p, { decorative: true }) })),
      value: t.priority,
    },
    assignee: { label: 'Assignee', options: assigneeMenuOptions(t), value: t.assignee ?? '' },
  };
  const menu = menus[field];
  openMenuAt(el, {
    ...menu,
    searchPlaceholder: `${menu.label} of ${t.key}…`,
    onChange: (v) => updateListedTask(t.key, { [field]: v === '' ? null : v }),
  });
}

// C: on the Board, the quick add in To Do; elsewhere a title prompt that creates the task in Backlog.
function newTaskShortcut() {
  if (!may('member')) return;
  const column = state.view === 'board' && $('.column[data-status="todo"]', els.board);
  if (column) return openQuickAdd(column);
  openPalette({
    label: 'New task',
    searchPlaceholder: 'New task title…',
    options: [],
    emptyText: 'Type a title, then press Enter',
    filter: (_all, query) =>
      query.trim() ? [{ value: 'create', label: `Create task “${query.trim()}”`, hint: 'Backlog', icon: icon('plus', { size: 14 }), create: true, title: query.trim() }] : [],
    onChange: (_v, option) => option && createTaskFromPalette(option.title),
  });
}

let goPending = 0; // when G was pressed; the next key within 1.5 s picks a view

// Single-key shortcuts. The caller has already ruled out typing, modifiers and open menus.
function handleShortcut(e) {
  const key = e.key.toLowerCase();
  if (goPending && Date.now() - goPending < 1500) {
    goPending = 0;
    const view = Object.keys(GO_KEYS).find((v) => GO_KEYS[v] === key);
    if (view) {
      e.preventDefault();
      closeModal();
      if (view !== state.view) setView(view);
    }
    return;
  }
  goPending = 0;
  const dialog = Boolean(els.modalRoot.firstChild);
  if (e.key === '?') {
    e.preventDefault();
    openShortcutSheet();
  } else if (key === 'g' && !e.shiftKey) {
    goPending = Date.now();
  } else if (dialog && !state.task) {
    // Other dialogs (milestones, settings) take only ? and G.
  } else if (FIELD_KEYS[key] && !e.shiftKey) {
    e.preventDefault();
    openFieldMenu(FIELD_KEYS[key]);
  } else if (dialog) {
    // With a task open, the rest wait until it closes.
  } else if (key === 'c' && !e.shiftKey) {
    e.preventDefault();
    newTaskShortcut();
  } else if ((key === 'j' || key === 'k') && !e.shiftKey) {
    e.preventDefault();
    moveSelection(key === 'j' ? 1 : -1);
  } else if (e.key === 'Enter' && document.activeElement === document.body && state.selected && markSelection()) {
    e.preventDefault();
    openTask(state.selected);
  }
}

// The title joins the sticky dialog header once it scrolls out of view.
let titleObserver = null;
function watchTitle() {
  titleObserver?.disconnect();
  const overlay = $('.overlay', els.modalRoot);
  const title = $('.title-input', els.modalRoot);
  const head = $('.task-modal .modal-head', els.modalRoot);
  if (!overlay || !title || !head) return;
  titleObserver = new IntersectionObserver(([entry]) => head.classList.toggle('show-title', !entry.isIntersecting), {
    root: overlay,
    rootMargin: `-${head.offsetHeight}px 0px 0px 0px`,
  });
  titleObserver.observe(title);
}

function autosize(el) {
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${el.scrollHeight}px`;
}

async function patchTask(body, { undoable = true } = {}) {
  const key = state.task.key;
  const before = state.task.status;
  const slot = body.status ? boardSlot(key) : null;
  // A failed save shows its error next to the property's row (and reverts the field to server state).
  const updated = await api(`/api/tasks/${key}`, { method: 'PATCH', body }).catch((err) => {
    state.propError = { field: Object.keys(body)[0], message: err.message };
    return null;
  });
  if (updated) {
    state.propError = null;
    await refreshTask({ force: true });
  } else if (state.task?.key === key) {
    if (!$(`[data-prop="${state.propError?.field}"]`, els.modalRoot)) toast(state.propError?.message ?? 'Could not save', 'error');
    renderTaskModal(false);
  }
  if (updated && undoable && body.status && body.status !== before) {
    toast(`${key} moved to ${STATUS_NAMES[body.status]}`, '', {
      action: {
        label: 'Undo',
        run: async () => {
          if (await attempt(undoStatus(key, slot, before))) {
            if (state.task?.key === key) await refreshTask({ force: true });
            await loadBoard();
          }
        },
      },
    });
  }
}

// Listeners live on the overlay, which survives re-renders of its contents.
function bindTaskModal() {
  const root = $('.overlay', els.modalRoot);

  root.addEventListener('change', async (e) => {
    if (e.target.dataset.criterion !== undefined) {
      const body = { items: [Number(e.target.dataset.criterion)], done: e.target.checked };
      if (await attempt(api(`/api/tasks/${state.task.key}/criteria`, { method: 'POST', body }))) await refreshTask({ force: true });
      else renderTaskModal(false);
      return;
    }
    if (e.target.dataset.prereq !== undefined) {
      const body = { items: [Number(e.target.dataset.prereq)], done: e.target.checked };
      if (await attempt(api(`/api/tasks/${state.task.key}/prerequisites`, { method: 'POST', body }))) await refreshTask({ force: true });
      else renderTaskModal(false);
      return;
    }
    if (e.target.matches('[data-upload]')) {
      await uploadFiles(state.task.key, [...e.target.files]);
      return refreshTask({ force: true });
    }
    const field = e.target.dataset.field;
    if (!field || field === 'title' || e.target.matches('.prop-input')) return;
    let value = e.target.value;
    if (field === 'labels' || field === 'depends_on' || field === 'scope') value = splitList(value);
    if (['assignee', 'parent', 'milestone', 'epic', 'sprint', 'external_id'].includes(field)) value = value.trim() || null;
    if (field === 'estimate') value = value === '' ? null : Number(value);
    if (field === 'needs_review') value = value === 'true';
    patchTask({ [field]: value });
  });

  // Free-text properties save on Enter or when focus leaves, if they changed; Esc puts the saved value back.
  const commitProp = (input) => {
    if (input.value.trim() === input.defaultValue.trim()) return;
    const field = input.dataset.field;
    input.defaultValue = input.value;
    patchTask({ [field]: field === 'scope' ? splitList(input.value) : input.value.trim() || null });
  };
  root.addEventListener('keydown', (e) => {
    if (!e.target.matches('.prop-input')) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      commitProp(e.target);
    } else if (e.key === 'Escape') {
      e.stopPropagation();
      e.target.value = e.target.defaultValue;
      e.target.blur();
    }
  });
  root.addEventListener('focusout', (e) => {
    if (e.target.matches?.('.prop-input')) commitProp(e.target);
  });
  root.addEventListener(
    'toggle',
    (e) => {
      if (e.target.matches?.('.prop-more')) state.moreOpen = e.target.open;
    },
    true,
  );

  root.addEventListener('focusout', () => {
    // Apply updates that arrived while the user was mid-edit.
    setTimeout(() => state.taskStale && refreshTask(), 300);
  });

  root.addEventListener('input', (e) => {
    if (e.target.matches('.title-input')) autosize(e.target);
    if (e.target.matches('textarea.feedback')) state.reviewDrafts[e.target.dataset.key] = e.target.value;
  });

  // Paste a screenshot anywhere in the dialog to attach it.
  root.addEventListener('paste', async (e) => {
    const files = [...(e.clipboardData?.files ?? [])];
    if (!files.length || !state.task) return;
    e.preventDefault();
    await uploadFiles(state.task.key, files);
    await refreshTask({ force: true });
  });

  root.addEventListener('keydown', (e) => {
    if (e.target.matches('.title-input') && e.key === 'Enter') {
      e.preventDefault();
      e.target.blur();
    }
    if (e.target.matches('.desc-editor textarea') && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) saveDescription();
    if (e.target.matches('.comment-form textarea') && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      e.target.form.requestSubmit();
    }
    if (e.target.matches('textarea.feedback') && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      reviewAction('send-back', state.task.key, e.target.closest('.review-actions'));
    }
    if (e.target.matches('.list-add') && e.key === 'Enter') {
      e.preventDefault();
      addListItem(e.target.dataset.add, e.target.value.trim());
    }
  });

  root.addEventListener(
    'blur',
    (e) => {
      if (!e.target.matches?.('.title-input')) return;
      const title = e.target.value.trim();
      if (title && title !== state.task.title) patchTask({ title });
      else e.target.value = state.task.title;
    },
    true,
  );

  root.addEventListener('submit', async (e) => {
    if (!e.target.matches('.comment-form')) return;
    e.preventDefault();
    const input = $('textarea', e.target);
    const body = input.value.trim();
    if (!body) return;
    const checkpoint = $('[name="checkpoint"]', e.target)?.checked === true;
    const created = await attempt(api(`/api/tasks/${state.task.key}/comments`, { method: 'POST', body: { body, checkpoint } }));
    if (created) {
      input.value = '';
      await refreshTask({ force: true });
    }
  });

  root.addEventListener('click', async (e) => {
    const section = e.target.closest('[data-open-section]')?.dataset.openSection;
    if (section) {
      state.openSections.add(section);
      state.refocus = section;
      renderTaskModal(false);
      return;
    }
    const action = e.target.closest('[data-action]')?.dataset.action;
    if (!action || e.target.closest('a')) return;
    if (action === 'attach') {
      $('[data-upload]', root)?.click();
    } else if (action === 'edit-desc') {
      state.descEditing = true;
      renderTaskModal(false);
    } else if (action === 'cancel-desc') {
      state.descEditing = false;
      renderTaskModal(false);
    } else if (action === 'save-desc') {
      saveDescription();
    } else if (action === 'copy') {
      navigator.clipboard?.writeText(state.task.key).then(() => toast(`Copied ${state.task.key}`));
    } else if (['request-changes', 'cancel-changes', 'accept', 'send-back', 'retry-pull'].includes(action)) {
      reviewAction(action, state.task.key, e.target.closest('.review-actions'));
    } else if (action === 'clear-checkpoint') {
      patchTask({ checkpoint: null });
    } else if (action === 'recheck-context') {
      if (await attempt(api(`/api/tasks/${state.task.key}/context/recheck`, { method: 'POST', body: {} }))) {
        toast('Context marked re-checked');
        await refreshTask({ force: true });
      }
    } else if (action === 'extract-criteria') {
      const task = await attempt(api(`/api/tasks/${state.task.key}/criteria/extract`, { method: 'POST', body: {} }));
      if (task) {
        toast(`Moved ${task.extracted} checklist item${task.extracted === 1 ? '' : 's'} into criteria`);
        await refreshTask({ force: true });
      }
    } else if (action === 'toggle-owner') {
      const index = Number(e.target.closest('[data-action]').dataset.index);
      patchTask({
        criteria: state.task.criteria.map((c, i) => (i === index ? { ...c, owner: c.owner === 'human' ? 'agent' : 'human' } : c)),
      });
    } else if (action === 'remove-item') {
      const { list, index } = e.target.closest('[data-action]').dataset;
      patchTask({ [list]: state.task[list].filter((_, i) => i !== Number(index)) });
    } else if (action === 'remove-attachment') {
      const btn = e.target.closest('button');
      const id = e.target.closest('[data-id]').dataset.id;
      confirmClick(btn, 'Remove?', async () => {
        if (await attempt(api(`/api/attachments/${id}`, { method: 'DELETE' }))) await refreshTask({ force: true });
      });
    } else if (action === 'delete-task') {
      const btn = e.target.closest('button');
      confirmClick(btn, 'Click again to delete', async () => {
        const key = state.task.key;
        if (await attempt(api(`/api/tasks/${key}`, { method: 'DELETE' }))) {
          closeModal();
          toast(`Deleted ${key}`);
        }
      });
    }
  });
}

async function addListItem(list, value) {
  if (!value) return;
  if (state.task[list].some((item) => (item.text ?? item) === value)) return toast('Already in the list', 'error');
  state.refocus = list;
  // Criteria go back as {text, done} so existing ticks survive.
  await patchTask({ [list]: [...state.task[list], value] });
}

async function saveDescription() {
  const description = $('.desc-editor textarea', els.modalRoot).value;
  state.descEditing = false;
  if (description.trim() === state.task.description) return renderTaskModal(false);
  await patchTask({ description });
}

// Two-step confirm without a blocking browser dialog.
function confirmClick(button, label, action) {
  if (button.classList.contains('confirming')) {
    action();
    return;
  }
  const original = button.textContent;
  button.classList.add('confirming');
  button.textContent = label;
  setTimeout(() => {
    button.classList.remove('confirming');
    button.textContent = original;
  }, 3000);
}

// --------------------------------------------------------------- milestones

function dueLabel(m) {
  if (!m.due_date) return '';
  const due = new Date(`${m.due_date}T23:59:59`);
  const text = due.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  const overdue = m.status === 'open' && due < new Date() && m.done < m.total;
  return `<span class="${overdue ? 'overdue' : ''}">${overdue ? 'overdue · ' : 'due '}${text}</span>`;
}

// Fills with work that has moved: Done (strongest), then Review, then In Progress. Backlog and
// To Do are the empty track, so an epic nobody has started reads as empty.
const PROGRESS_FILL = ['done', 'review', 'in_progress'];

function progressBar(m) {
  if (!m.total) return '<div class="progress empty"></div>';
  return `<div class="progress" title="${STATUSES.map((s) => `${STATUS_NAMES[s]}: ${m.task_counts[s]}`).join(' · ')}">${PROGRESS_FILL.map(
    (s) => (m.task_counts[s] ? `<span class="fill-${s}" style="width:${((m.task_counts[s] / m.total) * 100).toFixed(2)}%"></span>` : ''),
  ).join('')}</div>`;
}

function milestoneFormHtml(m = {}) {
  return `
    <form class="ms-form" data-id="${m.id ?? 'new'}">
      <div class="ms-form-row">
        <label class="field grow"><span>Name</span><input name="name" required maxlength="120" value="${esc(m.name ?? '')}" placeholder="e.g. Public beta"></label>
        <label class="field"><span>Due</span><input name="due_date" type="date" value="${esc(m.due_date ?? '')}"></label>
      </div>
      <label class="field"><span>Goal</span><textarea name="description" rows="2" placeholder="What does done look like? (Markdown)">${esc(m.description ?? '')}</textarea></label>
      <div class="actions">
        ${m.id ? `<button type="button" class="btn btn-danger left" data-action="delete-ms">Delete</button>
          <button type="button" class="btn" data-action="toggle-ms">${m.status === 'open' ? 'Close milestone' : 'Reopen'}</button>` : ''}
        <button type="button" class="btn" data-action="cancel-ms">Cancel</button>
        <button class="btn btn-primary">${m.id ? 'Save' : 'Create milestone'}</button>
      </div>
    </form>`;
}

function renderMilestonesModal() {
  const milestones = state.board?.milestones ?? [];
  const rows = milestones
    .map((m) =>
      state.msEditing === m.id
        ? `<li class="ms-row editing">${milestoneFormHtml(m)}</li>`
        : `<li class="ms-row ${m.status === 'closed' ? 'closed' : ''}" data-id="${m.id}">
            <div class="ms-top">
              <button class="ms-name" data-action="filter-ms" title="Show only this milestone on the board">${icon('diamond', { size: 14 })}${esc(m.name)}</button>
              ${m.status === 'closed' ? '<span class="label">closed</span>' : ''}
              <span class="spacer"></span>
              <button class="btn btn-ghost" data-action="edit-ms">Edit</button>
            </div>
            <div class="ms-meta">${m.done}/${m.total} done · ${m.progress}%${m.due_date ? ` · ${dueLabel(m)}` : ''}</div>
            ${progressBar(m)}
            ${m.description ? `<div class="markdown ms-desc">${markdown(m.description)}</div>` : ''}
          </li>`,
    )
    .join('');
  const html = `
    <div class="modal milestones-modal" data-dialog="milestones" role="dialog" aria-modal="true" aria-label="Milestones">
      <div class="modal-head"><h2>Milestones</h2><span class="muted">${esc(state.board?.project.name ?? '')}</span><span class="spacer"></span>
        <button class="icon-btn" data-close aria-label="Close">${icon('x')}</button></div>
      <div class="modal-body">
        ${milestones.length ? `<ol class="ms-list">${rows}</ol>` : '<p class="muted">No milestones yet. Group tasks into goals like "Vertical slice" or "Week 2", then filter the board or point an agent at one.</p>'}
        ${state.msEditing === 'new' ? milestoneFormHtml() : `<div><button class="btn" data-action="new-ms">${icon('plus', { size: 14 })}New milestone</button></div>`}
      </div>
    </div>`;

  const existing = $('[data-dialog="milestones"]', els.modalRoot);
  if (existing) {
    existing.outerHTML = html;
  } else {
    openModal(html);
    bindMilestonesModal();
  }
  $('.ms-form input[name="name"]', els.modalRoot)?.focus();
}

function bindMilestonesModal() {
  const root = $('.overlay', els.modalRoot);
  const base = `/api/projects/${state.projectKey}/milestones`;

  root.addEventListener('submit', async (e) => {
    if (!e.target.matches('.ms-form')) return;
    e.preventDefault();
    const data = Object.fromEntries(new FormData(e.target));
    data.due_date = data.due_date || null;
    const id = e.target.dataset.id;
    const saved =
      id === 'new'
        ? await attempt(api(base, { method: 'POST', body: data }))
        : await attempt(api(`/api/milestones/${id}`, { method: 'PATCH', body: data }));
    if (!saved) return;
    state.msEditing = null;
    await loadBoard();
    renderMilestonesModal();
  });

  root.addEventListener('click', async (e) => {
    const action = e.target.closest('[data-action]')?.dataset.action;
    if (!action) return;
    const id = Number(e.target.closest('[data-id]')?.dataset.id);
    const milestone = state.board?.milestones.find((m) => m.id === id);
    if (action === 'new-ms') {
      state.msEditing = 'new';
      renderMilestonesModal();
    } else if (action === 'edit-ms') {
      state.msEditing = id;
      renderMilestonesModal();
    } else if (action === 'cancel-ms') {
      state.msEditing = null;
      renderMilestonesModal();
    } else if (action === 'filter-ms') {
      closeModal();
      setFilter('milestone', String(id));
    } else if (action === 'toggle-ms' && milestone) {
      const status = milestone.status === 'open' ? 'closed' : 'open';
      if (!(await attempt(api(`/api/milestones/${id}`, { method: 'PATCH', body: { status } })))) return;
      state.msEditing = null;
      await loadBoard();
      renderMilestonesModal();
    } else if (action === 'delete-ms' && milestone) {
      confirmClick(e.target.closest('button'), 'Delete? Tasks are kept', async () => {
        if (!(await attempt(api(`/api/milestones/${id}`, { method: 'DELETE' })))) return;
        state.msEditing = null;
        await loadBoard();
        renderMilestonesModal();
      });
    }
  });
}

// --------------------------------------------------------------------- plan

async function loadPlan() {
  if (!state.projectKey) return;
  if (!state.plan || state.plan.project.key !== state.projectKey) renderPlan();
  const plan = await attempt(api(`/api/projects/${state.projectKey}/plan`));
  if (!plan) return;
  state.plan = plan;
  // Don't wipe a half-filled form or yank a row mid-drag; the next change re-renders.
  const busy = state.planDrag || ((state.sprintEditing !== null || state.epicCreating) && els.plan.contains(document.activeElement));
  if (!busy) renderPlan();
}

const shortDate = (d) => (d ? new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '');

function sprintDates(s) {
  if (!s.start_date && !s.end_date) return '';
  return `${shortDate(s.start_date) || '…'} – ${shortDate(s.end_date) || '…'}`;
}

// One row per task on shared grid columns (see .plan-row), so every sprint and Unscheduled line up
// like a table. Empty cells keep their width.
function planRowHtml(t) {
  return `
    <li class="plan-row" draggable="true" data-key="${esc(t.key)}" tabindex="0">
      <span class="cell-type"><span class="type type-${t.type}" title="${esc(t.type)}"></span></span>
      <span class="key">${esc(t.key)}</span>
      <span class="plan-title" title="${esc(t.title)}">${esc(t.title)}</span>
      <span class="cell-blocked">${blockedChips(t)}</span>
      <span class="cell-epic">${epicChip(t.epic)}</span>
      <span class="cell-prio">${priorityBadge(t.priority)}</span>
      <span class="cell-estimate">${estimateBadge(t)}</span>
      <span class="cell-status">${statusPill(t.status)}</span>
      <span class="cell-assignee">${t.assignee ? avatar(t.assignee) : ''}</span>
    </li>`;
}

// The key column is as wide as the longest key on the page, so keys never wrap.
function sizePlanKeys() {
  const widths = $$('.plan-row .key', els.plan).map((k) => k.scrollWidth);
  if (widths.length) els.plan.style.setProperty('--plan-key-w', `${Math.ceil(Math.max(...widths))}px`);
}

function sprintFormHtml(s = {}) {
  return `
    <form class="sprint-form" data-id="${s.id ?? 'new'}">
      <div class="ms-form-row">
        <label class="field grow"><span>Name</span><input name="name" maxlength="120" value="${esc(s.name ?? '')}" placeholder="Leave empty for “Sprint N”"></label>
        <label class="field"><span>Start</span><input name="start_date" type="date" value="${esc(s.start_date ?? '')}"></label>
        <label class="field"><span>End</span><input name="end_date" type="date" value="${esc(s.end_date ?? '')}"></label>
      </div>
      <label class="field"><span>Goal</span><textarea name="goal" rows="2" placeholder="What this sprint delivers, and why these tasks belong together">${esc(s.goal ?? '')}</textarea></label>
      <div class="actions">
        ${s.id ? '<button type="button" class="btn btn-danger left" data-action="delete-sprint">Delete sprint</button>' : ''}
        <button type="button" class="btn" data-action="cancel-sprint">Cancel</button>
        <button class="btn btn-primary">${s.id ? 'Save' : 'Create sprint'}</button>
      </div>
    </form>`;
}

function sprintSectionHtml(s, { hasActive, nextPlanned }) {
  if (state.sprintEditing === s.id) return `<section class="sprint editing">${sprintFormHtml(s)}</section>`;
  const tasks = s.tasks.filter((t) => matchesFilter(t, { ignoreSprint: true }));
  const open = s.tasks.filter((t) => t.status !== 'done').length;
  const carryTo = nextPlanned && nextPlanned.id !== s.id ? nextPlanned.name : 'Unscheduled';
  const action =
    s.status === 'planned'
      ? `<button class="btn" data-action="start-sprint" ${hasActive ? 'disabled title="Complete the active sprint first"' : ''}>Start sprint</button>`
      : s.status === 'active'
        ? `<button class="btn btn-primary" data-action="complete-sprint" data-confirm="${
            open ? `Complete? ${open} open move to ${esc(carryTo)}` : 'Click again to complete'
          }">Complete sprint</button>`
        : '<button class="btn btn-ghost" data-action="reopen-sprint">Reopen</button>';
  return `
    <section class="sprint sprint-${s.status}" data-sprint="${s.id}">
      <header class="sprint-head">
        <div class="sprint-title">
          <h3>${esc(s.name)}</h3>
          <span class="sprint-status">${s.status}</span>
          ${sprintDates(s) ? `<span class="muted">${sprintDates(s)}</span>` : ''}
        </div>
        <div class="sprint-stats">
          <span>${s.done}/${s.total} done</span>
          ${s.points_total ? `<span>${s.points_done}/${s.points_total} pts</span>` : ''}
        </div>
        <div class="sprint-actions">${action}<button class="btn btn-ghost" data-action="edit-sprint">Edit</button></div>
      </header>
      ${progressBar(s)}
      ${s.goal ? `<div class="markdown sprint-goal">${markdown(s.goal)}</div>` : ''}
      <ol class="plan-list">${tasks.map(planRowHtml).join('') || `<li class="plan-empty">${s.tasks.length ? 'No tasks match the filters' : 'Drag tasks here to schedule them'}</li>`}</ol>
    </section>`;
}

function renderPlan() {
  if (state.view !== 'plan') return;
  const plan = state.plan;
  if (!plan || plan.project.key !== state.projectKey) {
    els.plan.innerHTML = state.projectKey ? skeleton('plan') : '';
    return;
  }
  const current = plan.sprints.filter((s) => s.status !== 'completed');
  const completed = plan.sprints.filter((s) => s.status === 'completed');
  const hasActive = current.some((s) => s.status === 'active');
  const nextPlanned = current.find((s) => s.status === 'planned');
  const unscheduled = plan.unscheduled.filter((t) => matchesFilter(t, { ignoreSprint: true }));
  const points = plan.unscheduled.reduce((sum, t) => sum + (t.estimate ?? 0), 0);
  const milestones = state.board?.milestones ?? [];
  const decisions = plan.decisions ?? [];
  const wasOpen = $('.completed-sprints', els.plan)?.open ?? false;
  const scroll = $('.plan-main', els.plan)?.scrollTop ?? 0;
  const rowFocused = Boolean(document.activeElement?.closest?.('.plan-row[data-key]') && els.plan.contains(document.activeElement));

  els.plan.innerHTML = `
    <div class="plan-main">
      <div class="plan-toolbar">
        <h2>Sprints</h2>
        <span class="muted">${current.length} upcoming · ${completed.length} completed</span>
        <span class="spacer"></span>
      </div>
      ${state.sprintEditing === 'new' ? `<section class="sprint editing">${sprintFormHtml()}</section>` : ''}
      ${
        current.length || state.sprintEditing === 'new'
          ? ''
          : emptyState({
              icon: 'calendar-range',
              title: 'No sprints yet',
              text: `Ask an agent to <i>“plan the next sprints for ${esc(plan.project.key)}”</i> and it will group tasks into sprints with goals, or create one and drag tasks in.`,
              action: `<button class="btn" data-action="new-sprint">${icon('plus', { size: 14 })}Create a sprint</button>`,
            })
      }
      ${current.map((s) => sprintSectionHtml(s, { hasActive, nextPlanned })).join('')}
      <section class="sprint sprint-unscheduled" data-sprint="none">
        <header class="sprint-head">
          <div class="sprint-title"><h3>Unscheduled</h3><span class="muted">open tasks not in any sprint</span></div>
          <div class="sprint-stats"><span>${plan.unscheduled.length} task${plan.unscheduled.length === 1 ? '' : 's'}</span>${points ? `<span>${points} pts</span>` : ''}</div>
        </header>
        <ol class="plan-list">${unscheduled.map(planRowHtml).join('') || '<li class="plan-empty">Everything open is scheduled.</li>'}</ol>
      </section>
      ${
        completed.length
          ? `<details class="completed-sprints" ${wasOpen ? 'open' : ''}><summary>Completed sprints (${completed.length})</summary>
              ${completed.map((s) => sprintSectionHtml(s, { hasActive, nextPlanned })).join('')}</details>`
          : ''
      }
    </div>
    <aside class="plan-side">
      <section>
        <div class="section-head"><h3>Epics</h3><button class="btn btn-ghost" data-action="new-epic">${icon('plus', { size: 14 })}Epic</button></div>
        ${
          state.epicCreating
            ? `<form class="epic-form"><input name="title" required maxlength="500" placeholder="Epic title, e.g. Checkout" autofocus>
                <div class="actions"><button type="button" class="btn" data-action="cancel-epic">Cancel</button><button class="btn btn-primary">Create</button></div></form>`
            : ''
        }
        <ul class="epic-list">
          ${
            plan.epics
              .map(
                (e) => `<li><button class="epic-item ${state.epic === e.key ? 'selected' : ''}" data-action="open-epic" data-key="${esc(e.key)}" style="--hue:${hue(e.key)}">
                  <span class="epic-name">${esc(e.title)}</span>
                  <span class="epic-meta"><span class="key">${esc(e.key)}</span> · ${e.progress.done}/${e.progress.total} done${
                    e.progress.points_total ? ` · ${e.progress.points_total} pts` : ''
                  }${e.status === 'done' ? ' · done' : ''}</span>
                  ${progressBar(e.progress)}
                </button></li>`,
              )
              .join('') || '<li class="muted">No epics yet.</li>'
          }
        </ul>
      </section>
      <section>
        <div class="section-head"><h3>Milestones</h3><button class="btn btn-ghost" data-action="manage-milestones">Manage</button></div>
        <ul class="epic-list">
          ${
            milestones
              .map(
                (m) => `<li class="ms-compact"><span class="epic-name">${icon('diamond', { size: 14 })}${esc(m.name)}</span>
                  <span class="epic-meta">${m.done}/${m.total} done${m.due_date ? ` · ${dueLabel(m)}` : ''}</span>${progressBar(m)}</li>`,
              )
              .join('') || '<li class="muted">No milestones.</li>'
          }
        </ul>
      </section>
      <section>
        <div class="section-head"><h3>Decisions</h3></div>
        <ul class="epic-list decision-list">
          ${
            decisions
              .map(
                (d) => `<li><details><summary><span class="decision-chip">${esc(d.id)}</span> ${esc(d.title)}</summary>
                  <div class="markdown">${markdown(d.decision)}</div>
                  ${d.rationale ? `<div class="markdown muted">${markdown(d.rationale)}</div>` : ''}
                  <div class="epic-meta">${esc(d.date)}${d.source_task ? ` · ${taskLink(d.source_task)}` : ''}${
                    d.tags.length ? ` · ${d.tags.map((x) => `<span class="label">${esc(x)}</span>`).join(' ')}` : ''
                  }</div></details></li>`,
              )
              .join('') || '<li class="muted">None yet. Tick “Record as decision” when you answer an agent\'s question.</li>'
          }
        </ul>
      </section>
    </aside>`;
  sizePlanKeys();
  $('.plan-main', els.plan).scrollTop = scroll;
  markSelection({ refocus: rowFocused });
  $('.sprint-form input[name="name"], .epic-form input', els.plan)?.focus();
}

function bindPlan() {
  els.plan.addEventListener('click', async (e) => {
    const button = e.target.closest('[data-action]');
    const action = button?.dataset.action;
    const sprintId = Number(e.target.closest('[data-sprint]')?.dataset.sprint) || Number(e.target.closest('.sprint-form')?.dataset.id);
    const sprint = state.plan?.sprints.find((s) => s.id === sprintId);
    const patchSprint = async (body) => {
      if (await attempt(api(`/api/sprints/${sprintId}`, { method: 'PATCH', body }))) await loadBoard();
    };

    if (!action) {
      const row = e.target.closest('.plan-row');
      if (row && !e.target.closest('a')) openTask(row.dataset.key);
      return;
    }
    if (action === 'new-sprint') {
      state.sprintEditing = 'new';
      renderPlan();
    } else if (action === 'edit-sprint') {
      state.sprintEditing = sprintId;
      renderPlan();
    } else if (action === 'cancel-sprint') {
      state.sprintEditing = null;
      renderPlan();
    } else if (action === 'delete-sprint') {
      confirmClick(button, 'Delete? Tasks become unscheduled', async () => {
        if (!(await attempt(api(`/api/sprints/${sprintId}`, { method: 'DELETE' })))) return;
        state.sprintEditing = null;
        await loadBoard();
      });
    } else if (action === 'start-sprint') {
      await patchSprint({ status: 'active' });
    } else if (action === 'complete-sprint') {
      confirmClick(button, button.dataset.confirm, () => patchSprint({ status: 'completed' }));
    } else if (action === 'reopen-sprint' && sprint) {
      await patchSprint({ status: 'planned' });
    } else if (action === 'new-epic') {
      state.epicCreating = true;
      renderPlan();
    } else if (action === 'cancel-epic') {
      state.epicCreating = false;
      renderPlan();
    } else if (action === 'open-epic') {
      openTask(button.dataset.key);
    } else if (action === 'manage-milestones') {
      state.msEditing = null;
      renderMilestonesModal();
    }
  });

  els.plan.addEventListener('keydown', (e) => {
    const row = e.target.closest('.plan-row');
    if (row && e.key === 'Enter') openTask(row.dataset.key);
  });

  els.plan.addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    if (form.matches('.epic-form')) {
      const title = new FormData(form).get('title').trim();
      const epic = await attempt(api(`/api/projects/${state.projectKey}/epics`, { method: 'POST', body: { title } }));
      if (!epic) return;
      state.epicCreating = false;
      await loadBoard();
    } else if (form.matches('.sprint-form')) {
      const data = Object.fromEntries(new FormData(form));
      for (const k of ['start_date', 'end_date']) data[k] = data[k] || null;
      if (!data.name.trim()) delete data.name;
      const id = form.dataset.id;
      const saved =
        id === 'new'
          ? await attempt(api(`/api/projects/${state.projectKey}/sprints`, { method: 'POST', body: data }))
          : await attempt(api(`/api/sprints/${id}`, { method: 'PATCH', body: data }));
      if (!saved) return;
      state.sprintEditing = null;
      await loadBoard();
    }
  });

  // Drag rows between sprints (or to Unscheduled) to schedule them.
  els.plan.addEventListener('dragstart', (e) => {
    const row = e.target.closest('.plan-row');
    if (!row) return;
    if (!may('member')) return e.preventDefault();
    state.planDrag = row.dataset.key;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', row.dataset.key);
    requestAnimationFrame(() => row.classList.add('dragging'));
  });
  els.plan.addEventListener('dragend', () => {
    state.planDrag = null;
    for (const el of $$('.drop-target, .dragging', els.plan)) el.classList.remove('drop-target', 'dragging');
  });
  els.plan.addEventListener('dragover', (e) => {
    const section = e.target.closest('.sprint[data-sprint]');
    if (!section || !state.planDrag) return;
    e.preventDefault();
    if (!section.classList.contains('drop-target')) {
      for (const el of $$('.drop-target', els.plan)) el.classList.remove('drop-target');
      section.classList.add('drop-target');
    }
  });
  els.plan.addEventListener('drop', async (e) => {
    const section = e.target.closest('.sprint[data-sprint]');
    if (!section || !state.planDrag) return;
    e.preventDefault();
    const key = state.planDrag;
    state.planDrag = null;
    const target = section.dataset.sprint === 'none' ? null : Number(section.dataset.sprint);
    const task = [...state.plan.unscheduled, ...state.plan.sprints.flatMap((s) => s.tasks)].find((t) => t.key === key);
    if (!task || (task.sprint_id ?? null) === target) return renderPlan();
    if (await attempt(api(`/api/tasks/${key}`, { method: 'PATCH', body: { sprint: target } }))) await loadBoard();
  });
}

// ------------------------------------------------------------------- review

async function loadReview() {
  if (!state.projectKey) return;
  if (state.review === null) renderReview();
  const queue = await attempt(api(`/api/projects/${state.projectKey}/review`));
  if (!queue) return;
  state.review = queue;
  // Don't yank the feedback box out from under someone typing; drafts survive re-renders anyway.
  if (!document.activeElement?.matches('#review textarea')) renderReview();
}

// The line of facts a reviewer scans first: checks, warnings, criteria.
function reviewFactsHtml(t, agentItems, done) {
  const h = t.handoff ?? {};
  // With a runner, a check only the agent has reported isn't a pass yet.
  const claimed = (c) => Boolean(t.verification) && c.passed && !c.verified;
  const checks = (h.checks ?? [])
    .map(
      (c) => `<span class="fact ${claimed(c) ? 'muted' : c.passed ? 'fact-pass' : 'fact-fail'}" title="${claimed(c) ? 'The agent says it passed; the runner has not run it' : c.passed ? 'Passed' : 'Failed'}">${
        c.passed ? icon('check', { size: 12 }) : icon('x', { size: 12 })
      }${esc(c.name)}</span>`,
    )
    .join('');
  const warnings = (h.warnings?.length ?? 0) + (h.violations?.length ?? 0);
  const proof = proofState(t);
  return `<div class="review-facts">
    ${proof ? `<span class="fact ${{ pass: 'fact-pass', warn: 'fact-warn', muted: 'muted' }[proof[0]]}" title="${esc(proof[2])}">${icon('lock', { size: 12 })}${esc(proof[1])}</span>` : ''}
    ${checks || '<span class="fact muted">No checks reported</span>'}
    <span class="fact ${warnings ? 'fact-warn' : 'muted'}">${icon('triangle-alert', { size: 12 })}${warnings ? `${warnings} warning${warnings === 1 ? '' : 's'}` : 'No warnings'}</span>
    ${
      agentItems.length
        ? `<span class="fact ${done < agentItems.length ? 'fact-warn' : 'fact-pass'}">${icon('square-check-big', { size: 12 })}${done}/${agentItems.length} criteria</span>`
        : ''
    }
  </div>`;
}

function reviewCardHtml(t, index = 0) {
  const round = reviewRound(t);
  const lastChanges = [...t.reviews].reverse().find((r) => r.event === 'changes_requested');
  const human = t.criteria.filter((c) => c.owner === 'human');
  const agentItems = t.criteria.filter((c) => c.owner !== 'human');
  const done = agentItems.filter((c) => c.done).length;
  const by = t.handoff?.submitted_by ?? t.assignee;
  const lead = t.handoff?.summary.split(/\n\s*\n/)[0] ?? '';
  // Open on the first card, closed on the rest, unless the Director toggled it this session.
  const open = state.reviewOpen[t.key] ?? index === 0;
  const h = t.handoff;
  const detailBits = h
    ? [
        h.files.length && `${h.files.length} file${h.files.length === 1 ? '' : 's'}`,
        h.untested && 'what wasn’t tested',
        h.verify && 'how to verify',
        h.media.length && `${h.media.length} media`,
        agentItems.length && 'criteria with evidence',
      ].filter(Boolean)
    : [];
  return `
    <article class="review-card" data-key="${esc(t.key)}">
      <header class="review-head">
        ${statusIcon(t.status)}
        ${taskLink(t.key)}
        <span class="type type-${t.type}">${esc(t.type)}</span>
        ${priorityBadge(t.priority)}
        ${t.epic ? epicChip(t.epic) : ''}
        ${round > 1 ? `<span class="round" title="Submitted ${round} times">round ${round}</span>` : ''}
        <span class="spacer"></span>
        ${by ? `<span class="who">${avatar(by)}${esc(by)}</span>` : ''}
        ${t.handoff ? `<time class="muted" title="${fullDate(t.handoff.submitted_at)}">${ago(t.handoff.submitted_at)}</time>` : ''}
      </header>
      <h3 class="review-title"><a href="#/${esc(t.key)}">${esc(t.title)}</a></h3>
      ${reviewFactsHtml(t, agentItems, done)}
      ${
        t.no_reviewer
          ? `<p class="small no-reviewer">${icon('triangle-alert', { size: 14 })}<span>${esc(t.no_reviewer)}</span></p>`
          : t.reviewer === 'agent' && !t.merge
          ? `<p class="muted small">${
              t.review_assignee ? `Currently being reviewed by <strong>${esc(t.review_assignee)}</strong>.` : 'Waiting for another agent to review it.'
            } ${
              mineToAccept(t) ? 'You can accept it or send it back too.' : "It's your own agent's work, so someone else has to accept it. You can send it back."
            }</p>`
          : ''
      }
      ${
        human.length
          ? `<div class="review-block for-director"><h4>For you to check · ${human.filter((c) => c.done).length}/${human.length}</h4>
              ${criteriaHtml(t, { checkable: true, only: 'human' })}</div>`
          : ''
      }
      ${lead ? `<div class="markdown review-lead">${markdown(lead)}</div>` : ''}
      <details class="review-details" data-key="${esc(t.key)}" ${open ? 'open' : ''}>
        <summary>${icon('chevron-right', { size: 14, cls: 'disclosure' })}Details${detailBits.length ? ` <span class="muted">· ${detailBits.join(' · ')}</span>` : ''}</summary>
      <div class="review-details-body">
      ${handoffHtml(t, { skipLead: true })}
      ${
        agentItems.length
          ? `<div class="review-block"><h4>Acceptance criteria · ${done}/${agentItems.length}${
              done < agentItems.length ? ' <span class="warn">not all met</span>' : ''
            }</h4>${criteriaHtml(t, { only: 'agent' })}</div>`
          : ''
      }
      ${(() => {
        const inHandoff = handoffMediaIds(t);
        const rest = t.attachments.filter((a) => !inHandoff.has(String(a.id)));
        return rest.length ? `<div class="review-block"><h4>Attachments</h4>${attachmentsHtml(rest, { removable: false })}</div>` : '';
      })()}
      ${
        lastChanges
          ? `<details class="prev-feedback"><summary>Round ${lastChanges.round} feedback${lastChanges.by ? ` from ${esc(lastChanges.by)}${identityHtml(lastChanges)}` : ''}</summary><div class="markdown">${markdown(lastChanges.feedback)}</div></details>`
          : ''
      }
      </div>
      </details>
      ${reviewActionsHtml(t)}
    </article>`;
}

function renderReview() {
  if (state.view !== 'review') return;
  if (state.review === null) {
    els.review.innerHTML = skeleton('review');
    return;
  }
  const queue = state.review;
  const accepted = queue.filter((t) => t.merge).length;
  // What still needs a review comes first.
  const visible = queue.filter((t) => matchesFilter(t)).sort((a, b) => Boolean(a.merge) - Boolean(b.merge));
  const hidden = queue.length - visible.length;
  els.review.innerHTML = `
    <div class="review-main">
      <div class="plan-toolbar">
        <h2>Review</h2>
        <span class="muted">${queue.length ? `${queue.length - accepted} waiting${accepted ? ` · ${accepted} accepted, not merged yet` : ''}${hidden ? ` · ${hidden} hidden by filters` : ''}` : ''}</span>
      </div>
      ${
        visible.length
          ? visible.map((t, i) => reviewCardHtml(t, i)).join('')
          : queue.length
            ? emptyState({
                icon: 'list-filter',
                title: 'Nothing matches the filters',
                action: '<button class="btn" data-action="clear-filters">Clear filters</button>',
              })
            : emptyState({
                icon: 'circle-check',
                title: 'Nothing to review',
                text: 'When agents call <code>submit_for_review</code>, their handoffs land here: what changed, where, how to verify, and screenshots.',
                action: '<button class="btn" data-action="go-board">Go to the board</button>',
              })
      }
    </div>`;
}

function bindReview() {
  // Remember which cards the Director opened or closed while the page is open.
  els.review.addEventListener(
    'toggle',
    (e) => {
      if (e.target.matches?.('.review-details')) state.reviewOpen[e.target.dataset.key] = e.target.open;
    },
    true,
  );
  // The Director ticks their own criteria right on the review card.
  els.review.addEventListener('change', async (e) => {
    const card = e.target.closest('.review-card');
    if (!card || e.target.dataset.criterion === undefined) return;
    const body = { items: [Number(e.target.dataset.criterion)], done: e.target.checked };
    if (await attempt(api(`/api/tasks/${card.dataset.key}/criteria`, { method: 'POST', body }))) await loadReview();
    else e.target.checked = !e.target.checked;
  });
  els.review.addEventListener('click', (e) => {
    const action = e.target.closest('[data-action]')?.dataset.action;
    const card = e.target.closest('.review-card');
    if (!action || !card) return;
    reviewAction(action, card.dataset.key, card);
  });
  els.review.addEventListener('input', (e) => {
    if (e.target.matches('textarea.feedback')) state.reviewDrafts[e.target.dataset.key] = e.target.value;
  });
  els.review.addEventListener('keydown', (e) => {
    if (e.target.matches('textarea.feedback') && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      reviewAction('send-back', e.target.dataset.key, e.target.closest('.review-card'));
    }
  });
  els.review.addEventListener('focusout', () => setTimeout(() => !els.review.contains(document.activeElement) && renderReview(), 200));
}

// -------------------------------------------------------------------- inbox

async function loadInbox() {
  if (!state.projectKey) return;
  if (!state.inbox && state.view === 'inbox') renderInbox();
  const inbox = await api(`/api/projects/${state.projectKey}/inbox?me=${encodeURIComponent(state.me)}`).catch(() => null);
  if (!inbox || inbox.project !== state.projectKey) return;
  state.inbox = inbox;
  els.inboxCount.hidden = inbox.count === 0;
  els.inboxCount.textContent = inbox.count;
  const blocking = inbox.items.filter(blocksAgents).length;
  els.inboxCount.classList.toggle('blocking', blocking > 0);
  els.inboxCount.title = blocking ? `${blocking} waiting on you block agents` : `${inbox.count} waiting on you`;
  // Don't wipe an answer being typed.
  const typing = document.activeElement?.matches('#inbox textarea, #inbox input:not([type="checkbox"]):not([type="radio"])');
  if (state.view === 'inbox' && !typing) renderInbox();
}

// Items an agent is parked on until the Director acts: blocking questions and prerequisites (which stop claims).
const blocksAgents = (item) => (item.kind === 'question' && item.question.blocking) || item.kind === 'prerequisite';

const INBOX_KINDS = {
  question: { label: 'Question', hint: 'An agent is waiting for your answer' },
  review: { label: 'Review', hint: 'Submitted work to accept or send back' },
  prerequisite: { label: 'Setup', hint: 'Agents can’t start until you do this' },
  gate: { label: 'Your task', hint: 'Assigned to you, and nothing blocks it any more' },
  pull_request: { label: 'Pull request', on: { gitlab: 'Merge request' }, hint: 'Work that the runner can’t push' },
  pull_request_checks: { label: 'Pull request', on: { gitlab: 'Merge request' }, hint: 'Accepted work whose checks fail on the git host' },
  pull_request_unseen: { label: 'Pull requests', on: { gitlab: 'Merge requests' }, hint: 'The runner can’t see what becomes of them' },
  merge: { label: 'Merge', hint: 'Accepted work that can’t be merged yet' },
  stale: { label: 'Stale claim', hint: 'Claimed, but nothing has happened on it for a while' },
};

function inboxItemHtml(item) {
  const kind = INBOX_KINDS[item.kind] ?? { label: item.kind, hint: '' };
  let body = '';
  if (item.kind === 'question') {
    body = questionHtml(item.question, null);
  } else if (item.kind === 'review') {
    const t = { key: item.task, criteria: item.criteria };
    body = `<p class="muted small">From ${esc(item.submitted_by ?? 'an agent')}${item.warnings ? ` · <span class="warn">${item.warnings} warning${item.warnings === 1 ? '' : 's'}</span>` : ''}${
      item.director_items_open ? ` · ${item.director_items_open} item${item.director_items_open === 1 ? '' : 's'} for you to check` : ''
    }</p>
      ${item.no_reviewer ? `<p class="small no-reviewer">${icon('triangle-alert', { size: 14 })}<span>${esc(item.no_reviewer)}</span></p>` : ''}
      ${item.criteria.some((c) => c.owner === 'human') ? criteriaHtml(t, { checkable: true, only: 'human' }) : ''}
      <div class="actions"><button class="btn" data-action="open-review">Open in Review</button></div>`;
  } else if (item.kind === 'prerequisite') {
    body = `<ul class="checklist">${item.prerequisites
      .map((p) => `<li><label><input type="checkbox" data-prereq="${p.index}"><span>${inline(esc(p.text))}</span></label></li>`)
      .join('')}</ul>`;
  } else if (item.kind === 'pull_request' || item.kind === 'merge') {
    body = landingTroubleHtml(item, item.kind === 'pull_request');
  } else if (item.kind === 'pull_request_checks') {
    body = `${failedChecksHtml(item.failed, item.host)}<p class="muted small">${capital(gitHost(item).pull)} ${pullLink(item)} is accepted and open. Fix it there, or open the task and request changes.</p>`;
  } else if (item.kind === 'pull_request_unseen') {
    body = `${unseenHtml(item)}<p class="muted small">${item.count === 1 ? `One ${gitHost(item).pull} is` : `${item.count} ${gitHost(item).pull}s are`} open. Until this is fixed, the board doesn’t notice when one is merged.</p>`;
  } else if (item.kind === 'gate') {
    body = `<p class="muted small">Assigned to ${esc(item.assignee)} · ${STATUS_NAMES[item.status]}</p>`;
  } else if (item.kind === 'stale') {
    body = `<p class="muted small">${esc(item.assignee)} claimed it; no activity for ${esc(item.idle)}. The claim is kept.</p>`;
  }
  return `<article class="inbox-item kind-${item.kind}" data-key="${esc(item.task)}">
    <header class="review-head"><span class="inbox-kind" title="${esc(kind.hint)}">${esc(kind.on?.[item.host] ?? kind.label)}</span>${taskLink(item.task)}
      <span class="inbox-title">${esc(item.title)}</span><span class="spacer"></span>
      <time class="muted small" title="${fullDate(item.since)}">${ago(item.since)}</time></header>
    ${body}
  </article>`;
}

// Two groups: what agents are parked on (blocking questions, then prerequisites), then everything else.
// The API sends items oldest first, and each group keeps that order.
function inboxGroupsHtml(items) {
  const blocking = [
    ...items.filter((i) => i.kind === 'question' && i.question.blocking),
    ...items.filter((i) => i.kind === 'prerequisite'),
  ];
  const rest = items.filter((i) => !blocksAgents(i));
  const group = (title, hint, list, cls) =>
    list.length
      ? `<section class="inbox-group ${cls}"><h3 class="inbox-group-head">${esc(title)} <span class="count">${list.length}</span>
          <span class="muted small">${esc(hint)}</span></h3>${list.map(inboxItemHtml).join('')}</section>`
      : '';
  return (
    group('Blocking agents', 'an agent waits until you act', blocking, 'blocking') +
    group(blocking.length ? 'Everything else' : 'Waiting on you', 'reviews, questions, gates, stale claims', rest, 'rest')
  );
}

// Answers in progress survive re-renders (live updates arrive while you type).
function saveFormDrafts(root) {
  return Object.fromEntries(
    $$('.question-form', root).map((form) => [
      form.dataset.question,
      $$('input, textarea', form).map((el) => (el.type === 'radio' || el.type === 'checkbox' ? el.checked : el.value)),
    ]),
  );
}

function restoreFormDrafts(root, drafts) {
  for (const form of $$('.question-form', root)) {
    const values = drafts[form.dataset.question];
    if (!values) continue;
    $$('input, textarea', form).forEach((el, i) => {
      if (el.type === 'radio' || el.type === 'checkbox') el.checked = values[i];
      else el.value = values[i];
    });
    $('.q-decision-fields', form).hidden = !$('[name="record_decision"]', form).checked;
  }
}

function renderInbox() {
  if (state.view !== 'inbox') return;
  const inbox = state.inbox;
  if (!inbox) {
    els.inbox.innerHTML = state.projectKey ? skeleton('inbox') : '';
    return;
  }
  const drafts = saveFormDrafts(els.inbox);
  els.inbox.innerHTML = `
    <div class="review-main">
      <div class="plan-toolbar"><h2>Inbox</h2><span class="muted">${inbox?.count ? `${inbox.count} waiting on you · oldest first` : ''}</span></div>
      ${
        inbox?.items.length
          ? inboxGroupsHtml(inbox.items)
          : emptyState({
              icon: 'inbox',
              title: 'Nothing is waiting on you',
              text: "Agents' questions, work submitted for review (with the checks only you can make), setup steps that block agents, and tasks assigned to you that are ready to start show up here, oldest first.",
              action: '<button class="btn" data-action="go-board">Go to the board</button>',
            })
      }
    </div>`;
  restoreFormDrafts(els.inbox, drafts);
}

function bindInbox() {
  els.inbox.addEventListener('change', async (e) => {
    const item = e.target.closest('.inbox-item');
    if (!item) return;
    const key = item.dataset.key;
    let path = null;
    if (e.target.dataset.prereq !== undefined) path = { url: `/api/tasks/${key}/prerequisites`, index: e.target.dataset.prereq };
    else if (e.target.dataset.criterion !== undefined) path = { url: `/api/tasks/${key}/criteria`, index: e.target.dataset.criterion };
    if (!path) return;
    const ok = await attempt(api(path.url, { method: 'POST', body: { items: [Number(path.index)], done: e.target.checked } }));
    if (!ok) e.target.checked = !e.target.checked;
    await loadBoard();
  });
  els.inbox.addEventListener('click', (e) => {
    const action = e.target.closest('[data-action]')?.dataset.action;
    if (action === 'open-review') setView('review');
    if (action === 'retry-pull') retryPull(e.target.closest('.inbox-item').dataset.key);
  });
  els.inbox.addEventListener('focusout', () => setTimeout(() => !els.inbox.contains(document.activeElement) && renderInbox(), 300));
}

// --------------------------------------------------------------------- loop

function formatParticipantsInput(participants = []) {
  if (!participants.length) return 'claude, antigravity';
  return participants
    .map((p) => (p.roles?.length === 3 ? p.agent : `${p.agent}:${(p.roles ?? []).join('+')}`))
    .join(', ');
}

function parseParticipantsInput(raw) {
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.map((entry) => {
    const [agent, rolesPart] = entry.split(':').map((s) => s.trim());
    if (!rolesPart) return { agent, roles: ['plan', 'implement', 'review'] };
    return {
      agent,
      roles: rolesPart
        .split(/[+\s/|]+/)
        .map((r) => r.trim())
        .filter(Boolean),
    };
  });
}

function openSessionPrompt(projectKey, agentName) {
  return [
    `Join the autonomous AI Kanban loop for project ${projectKey} as agent "${agentName}".`,
    `Repeatedly call the kanban MCP tool loop_next_turn with {"project": "${projectKey}", "agent": "${agentName}", "wait_seconds": 55}.`,
    'Follow the returned action and instructions each turn:',
    '- "implement": read the full briefing, implement/rework the task, tick criteria with check_criteria + evidence, run checks, commit, and call submit_for_review.',
    '- "review": inspect the handoff, diff, criteria and verify steps, run checks, and call review_task (accept or changes).',
    '- "plan": triage backlog tasks to todo and/or create next tasks toward the project goal; if everything in the goal is genuinely built and verified, call loop_complete (mode: "propose").',
    '- "verify_completion": independently audit the project goal and checks, then call loop_complete (mode: "verify", verdict: "accept" or "reject").',
    '- "wait": call loop_next_turn again with wait_seconds: 55.',
    '- "stop": summarize the final state and stop.',
  ].join('\n');
}

async function loadLoop() {
  if (!state.projectKey) {
    state.loop = null;
    renderLoopBadge();
    if (state.view === 'loop') renderLoop();
    return;
  }
  if (!state.loop && state.view === 'loop') renderLoop();
  const key = state.projectKey;
  const at = `/api/projects/${key}`;
  const loop = await api(`${at}/loop`).catch(() => null);
  if (!loop || key !== state.projectKey) return;
  state.loop = loop;
  if (state.view === 'loop') {
    const [runner, scoreboard, lessons, runs] = await Promise.all(['runner', 'scoreboard', 'lessons', 'loop/runs'].map((p) => api(`${at}/${p}`).catch(() => null)));
    if (key !== state.projectKey) return;
    state.loopExtras = { project: key, runner, scoreboard, lessons, runs };
  }
  renderLoopBadge();
  const typing = els.loop.contains(document.activeElement) && document.activeElement.matches('input:not([type="checkbox"]), textarea');
  if (state.view === 'loop' && !typing) renderLoop();
}

function renderLoopBadge() {
  const status = state.loop?.status;
  const show = status === 'running' || status === 'paused';
  els.loopBadge.hidden = !show;
  if (show) els.loopBadge.textContent = status === 'running' ? 'ON' : 'II';
}

function renderLoop() {
  if (state.view !== 'loop') return;
  if (!state.projectKey) {
    els.loop.innerHTML = emptyState({ icon: 'bot', title: 'No project selected', text: 'Create or pick a project to configure its autonomous loop.' });
    return;
  }
  if (!state.loop) {
    els.loop.innerHTML = skeleton('review');
    return;
  }
  const l = state.loop;
  const s = l.board_summary;
  const extras = state.loopExtras?.project === l.project ? state.loopExtras : {};
  const running = l.status === 'running';
  const paused = l.status === 'paused';
  const names = l.participants.length ? l.participants.map((p) => p.agent) : ['claude', 'antigravity'];
  const [firstName, secondName = 'antigravity'] = names;
  const claudeSlashCmd = `/kanban-loop ${l.project} ${l.goal ? l.goal.replace(/\s+/g, ' ').trim() : '<describe the complete goal>'}`;
  const windowCmd = `npm run loop:agent -- ${l.project} --url ${location.origin} --claude-agent ${firstName} --ag-agent ${secondName}`;
  // A lead has no finish line, so what is about finishing isn't shown for it.
  const leads = l.config.mode === 'lead' && ['running', 'paused'].includes(l.status);
  const bridgeCmd = `npm run loop -- ${l.project} --url ${location.origin} --agents ${names.join(',')}${l.config.mode === 'lead' ? ' --lead' : ''}`;
  // Unsaved edits outlive the live updates that redraw the view.
  const oldForm = $('#loop-form', els.loop);
  const edited = oldForm?.dataset.edited === l.project ? oldForm : null;

  els.loop.innerHTML = `
    <div class="review-main">
      <div class="review-card">
        <div class="loop-head-row">
          <h2>Autonomous Loop</h2>
          <span class="loop-status loop-status-${esc(l.status)}">${esc(l.status)}</span>
          ${leads ? '' : `<span class="muted small">Iteration ${l.iteration} / ${l.config.max_iterations}</span>`}
          <span class="spacer"></span>
          ${
            running
              ? '<button type="button" class="btn" data-loop-action="pause">Pause</button><button type="button" class="btn btn-danger" data-loop-action="stop">Stop</button>'
              : paused
                ? '<button type="button" class="btn btn-primary" data-loop-action="resume">Resume</button><button type="button" class="btn btn-danger" data-loop-action="stop">Stop</button>'
                : '<button type="button" class="btn btn-primary" data-loop-action="start">Start loop</button>'
          }
        </div>
        ${l.stop_reason ? `<p class="muted small">${esc(l.stop_reason)}</p>` : ''}
        ${running && l.out_of_usage ? `<div class="loop-banner">${outHtml(l.out_of_usage, { fullDate })}</div>` : ''}
        ${
          l.active_plan_agent
            ? `<div class="loop-banner"><span class="small"><strong>${esc(l.active_plan_agent)}</strong> is currently planning or triaging backlog tasks (since ${ago(l.active_plan_at)}).</span></div>`
            : ''
        }
        ${
          l.completion_proposal && l.status === 'running'
            ? `<div class="loop-banner">
                <strong>Completion proposed by ${esc(l.completion_proposal.proposed_by)}</strong>
                <div class="markdown">${markdown(l.completion_proposal.summary)}</div>
                <div class="actions">
                  <button type="button" class="btn btn-primary" data-loop-action="verify-accept">Accept &amp; Complete</button>
                  <button type="button" class="btn" data-loop-action="verify-reject">Reject &amp; Keep Looping</button>
                </div>
              </div>`
            : ''
        }
        <div class="loop-stats">
          <div class="loop-stat"><span class="loop-stat-label">Backlog</span><span class="loop-stat-value">${s.backlog}</span></div>
          <div class="loop-stat"><span class="loop-stat-label">To Do</span><span class="loop-stat-value">${s.todo}</span></div>
          <div class="loop-stat"><span class="loop-stat-label">In Progress</span><span class="loop-stat-value">${s.in_progress}</span></div>
          <div class="loop-stat"><span class="loop-stat-label">Review</span><span class="loop-stat-value">${s.review}</span></div>
          <div class="loop-stat"><span class="loop-stat-label">Done</span><span class="loop-stat-value">${s.done}</span></div>
          ${s.shelved ? `<div class="loop-stat" title="Kept failing even with new plans, so the loop carries on without them"><span class="loop-stat-label">Shelved</span><span class="loop-stat-value">${s.shelved}</span></div>` : ''}
        </div>
        ${loopLimitsHtml(l)}
        ${runnerHtml(l, extras.runner)}
      </div>

      <form class="review-card" id="loop-form">
        <h3>Loop Configuration</h3>
        <label class="field">
          <span>${leads ? 'What you want most (a lead works from its brief, and this can stay empty)' : 'Project goal (what "everything is done" means)'}</span>
          <textarea name="goal" rows="${leads ? 2 : 4}" placeholder="${leads ? '' : 'Describe the complete end state. Agents will triage backlog, create remaining tasks, implement, cross-review, and peer-verify completion against this goal.'}">${esc(l.goal)}</textarea>
        </label>
        <div class="loop-grid">
          <label class="field">
            <span>Participants</span>
            <input name="participants" value="${esc(formatParticipantsInput(l.participants))}" placeholder="claude, antigravity" spellcheck="false" />
            <small>Comma-separated agent names, any mix of providers (optional :roles, e.g. claude:plan+implement+review)${leads ? '. An agent’s CLI and model are in the Lead view, and stay as they are' : ''}</small>
          </label>
          <label class="field" ${leads ? 'hidden' : ''}>
            <span>Max iterations</span>
            <input name="max_iterations" type="number" min="1" max="10000" value="${l.config.max_iterations}" />
          </label>
          <label class="field">
            <span>Max review rounds</span>
            <input name="max_review_rounds" type="number" min="0" max="50" value="${l.config.max_review_rounds}" />
          </label>
          <label class="field">
            <span>Claim TTL (minutes)</span>
            <input name="claim_ttl_minutes" type="number" min="0" value="${l.config.claim_ttl_minutes}" />
          </label>
          ${
            l.config.mode === 'lead'
              ? `<label class="field">
            <span>Looks for evidence before each choice</span>
            <input name="look_turns" type="number" min="0" max="12" value="${l.config.look_turns}" />
            <small>Two of three are research on the web. 0: it only uses what others find</small>
          </label>`
              : ''
          }
        </div>
        ${l.config.mode === 'lead' ? leadBudgetHtml(l) : ''}
        <div class="loop-checks">
          <label class="field check" ${leads ? 'hidden' : ''}><input type="checkbox" name="auto_triage_backlog" ${l.config.auto_triage_backlog ? 'checked' : ''} /><span>Auto-triage backlog</span></label>
          <label class="field check" ${leads ? 'hidden' : ''}><input type="checkbox" name="allow_task_generation" ${l.config.allow_task_generation ? 'checked' : ''} /><span>Generate new tasks toward goal</span></label>
          <label class="field check" ${leads ? 'hidden' : ''}><input type="checkbox" name="require_completion_signoff" ${l.config.require_completion_signoff ? 'checked' : ''} /><span>Require peer sign-off to complete</span></label>
          <label class="field check" title="Once agents have a record here, offer each kind of task to whoever does it best"><input type="checkbox" name="routing" ${l.config.routing ? 'checked' : ''} /><span>Give work to the agent with the best record</span></label>
        </div>
        <details class="settings-group" data-open-id="loop-limits"${state.changesOpen.has('loop-limits') || BUDGETS.some(([k]) => (l.config[k] || l.person_limits?.[k]) && k !== 'stuck_minutes') ? ' open' : ''}>
          <summary>Limits</summary>
          <p class="muted small">The loop pauses when it reaches one, or when nothing moves for a while. 0 means no limit. Token and cost
            limits count what agents report: the ones started with <code>npm run loop</code> do, if their CLI says what a turn used.</p>
          <div class="loop-grid">
            ${BUDGETS.map(([k, label, step]) => limitField(k, label, step, l)).join('')}
          </div>
        </details>
        <div class="actions">
          <button type="submit" class="btn">Save config</button>
          ${!running ? '<button type="button" class="btn" data-loop-action="start-lead" title="It decides itself what to build, and goes on until you stop it. Needs two agents">Save &amp; start a lead</button><button type="button" class="btn btn-primary" data-loop-action="save-and-start">Save &amp; start toward the goal</button>' : ''}
        </div>
      </form>

      ${scoreboardHtml(extras.scoreboard)}
      ${lessonsHtml(extras.lessons)}
      ${runsHtml(extras.runs)}

      <div class="review-card">
        <h3>Connect agents</h3>
        <p class="muted small">Any mix works: Claude Code, Codex, Antigravity, Gemini CLI, OpenCode, Aider, or any command line agent you add to
          <code>agents.json</code>. When one runs out of usage, the others carry on and it comes back later.</p>
        <div class="loop-prompts">
          ${promptBoxHtml('bridge', 'Run them all unattended', bridgeCmd, 'Starts each agent for one turn at a time, in its own git worktree, and records what every turn cost. Run it from the AI Kanban folder on the machine with the repo.')}
          ${promptBoxHtml('slash', 'Work next to one in Claude Code', claudeSlashCmd, `Run <code>npm run install:claude-loop</code> once to get the command. Claude starts the loop, opens a second agent in a terminal beside it (tmux, or Terminal on a Mac), and joins in. To open only that terminal: <code>${esc(windowCmd)}</code>`)}
          ${names.map((n, i) => promptBoxHtml(`agent-${i}`, `Paste into an open session (${esc(n)})`, openSessionPrompt(l.project, n), '')).join('')}
        </div>
      </div>
    </div>`;
  if (edited) $('#loop-form', els.loop).replaceWith(edited);
}

const BUDGETS = [
  ['max_minutes', 'Minutes', 1],
  ['max_tokens', 'Tokens', 1],
  ['max_cost_usd', 'Cost (USD)', 'any'],
  ['task_max_tokens', 'Tokens per task', 1],
  ['task_max_cost_usd', 'Cost per task (USD)', 'any'],
  ['stuck_minutes', 'Pause after minutes with no progress', 1],
];

// What a lead may use per day or week. The limits above are for the whole run, however long that is.
const LEAD_BUDGETS = [
  ['budget_minutes', "Minutes of the agents' turns", 1],
  ['budget_tokens', 'Tokens', 1],
  ['budget_cost_usd', 'Cost (USD)', 'any'],
];
const PERIODS = [
  ['day', 'Per day'],
  ['week', 'Per week, from Monday'],
];

// The limits that the board holds apart as a person's (person_limits). Only those let an agent CLI that pays per use work, and an agent can set
// the others. So the form shows where one isn't a person's, and sends a limit only when it was changed here or ticked (collectLoopForm).
const LIMITS = ['max_minutes', 'max_tokens', 'max_cost_usd', 'budget_minutes', 'budget_tokens', 'budget_cost_usd'];

function mineHtml(name, yours) {
  return `<small class="limit-theirs">Not a limit that you gave (yours: ${yours}), so no agent that pays per use goes by it.</small>
    <span class="limit-mine"><input type="checkbox" name="mine_${name}" id="mine_${name}" /><label for="mine_${name}">Make it mine when I save</label></span>`;
}

function limitField(k, label, step, l) {
  const theirs = l.person_limits?.[k] ?? 0;
  const earlier = k.startsWith('max_') && theirs > 0 && l.person_limits.run !== l.started_at;
  const other = LIMITS.includes(k) && l.config.mode === 'lead' && (l.config[k] !== theirs || earlier);
  return `<div class="field"><label for="limit_${k}">${label}</label><input id="limit_${k}" name="${k}" type="number" min="0" step="${step}" value="${l.config[k]}" />${
    other ? mineHtml(k, earlier && l.config[k] === theirs ? `${theirs}, for an earlier run` : theirs || 'none') : ''
  }</div>`;
}

function leadBudgetHtml(l) {
  const { config, person_limits: theirs } = l;
  const otherDays = LIMITS.some((f) => f.startsWith('budget_') && theirs?.[f]) && (theirs.budget_period !== config.budget_period || theirs.time_zone !== config.time_zone);
  return `<h4>What the lead may use</h4>
    <p class="muted small">It rests when it has used this much, and goes on when the next day or week starts. 0 means no limit: then it works until the
      agents' own usage limits are reached, and waits for those.</p>
    <div class="loop-grid">
      ${LEAD_BUDGETS.map(([k, label, step]) => limitField(k, label, step, l)).join('')}
    </div>
    <div class="loop-checks" role="radiogroup" aria-label="Counted per">
      ${PERIODS.map(([v, label]) => `<label class="field check"><input type="radio" name="budget_period" value="${v}" ${config.budget_period === v ? 'checked' : ''} /><span>${label}</span></label>`).join('')}
    </div>
    <div class="loop-grid"><label class="field"><span>Time zone</span><input name="time_zone" maxlength="60" value="${esc(config.time_zone)}" placeholder="${esc(hereZone())}" />
      <small>When its days begin and end, also in the daily update. Empty: that of the machine the board runs on</small></label></div>
    ${otherDays ? mineHtml('days', `per ${theirs.budget_period}, ${esc(theirs.time_zone) || 'in the board’s time zone'}`) : ''}`;
}

const compact = (n) => Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(n);
const usd = (n) => `$${n.toFixed(2)}`;
const minutes = (n) => (n > 0 && n < 1 ? `${Math.max(1, Math.round(n * 60))} s` : n >= 60 ? `${Math.floor(n / 60)} h ${Math.round(n % 60)} min` : `${Math.round(n)} min`);

// What the run has used, against its limits where it has any.
function loopLimitsHtml(l) {
  if (!l.started_at) return '';
  const used = [
    ['Time', (l.active_ms ?? 0) / 60_000, l.config.max_minutes, minutes],
    ['Tokens', l.spent?.tokens ?? 0, l.config.max_tokens, compact],
    ['Cost', l.spent?.cost_usd ?? 0, l.config.max_cost_usd, usd],
  ].filter(([, value, max]) => value > 0 || max > 0);
  if (!used.length) return '';
  return `<div class="loop-limits">${used
    .map(([label, value, max, show]) => {
      const part = max ? Math.min(100, Math.round((value / max) * 100)) : 0;
      return `<div class="loop-limit"><span class="muted small">${label}</span> <span class="small">${show(value)}${max ? ` of ${show(max)}` : ''}</span>
        ${max ? `<progress class="${part >= 90 ? 'is-near' : ''}" max="100" value="${part}" aria-label="${label} used"></progress>` : ''}</div>`;
    })
    .join('')}</div>`;
}

function runnerHtml(l, runner) {
  if (!runner?.needed) return '';
  const team = state.auth?.mode === 'team';
  const cmd = `npm run runner -- ${l.project} --url ${location.origin}`;
  if (!runner.online) {
    if (l.status !== 'running' && !runner.queue.length) return '';
    return `<div class="loop-banner"><span class="small"><strong>No runner is connected.</strong> Work waits until one checks it. Loops started with <code>npm run loop</code> bring their own; to start one by itself: ${team ? 'make it a token in Team settings, under Machines' : copyCode(cmd)}.</span></div>`;
  }
  const doing = (j) => runnerDoes(j.kind, gitHost({ host: runner.pull_requests }));
  const describe = (list) => list.map((j) => `${doing(j)}${j.task ? ` ${taskLink(j.task)}` : ''}`).join(', ');
  const capacity = (r) =>
    r?.at_once ? ` · ${r.at_once} check${r.at_once === 1 ? '' : 's'} at a time${r.reason ? ` (${esc(r.reason)})` : ''}` : '';
  if (runner.machines.some((m) => m.owner)) {
    const busy = (m) => runner.queue.filter((j) => j.status === 'running' && j.machine === m.name);
    const line = (m) => `<li><strong>${esc(m.name)}</strong> <span class="muted">(${esc(m.owner)})</span> ${
      !m.online ? `<span class="muted">last seen ${ago(m.last_seen_at)}</span>` : busy(m).length ? describe(busy(m)) : 'connected'
    }${m.online ? `<span class="muted">${capacity(m)}</span>` : ''}</li>`;
    const waiting = runner.queue.filter((j) => j.status === 'queued').length;
    return `<div class="small"><p class="muted">Machines that check and merge the work${waiting ? ` · ${waiting} waiting` : ''}</p><ul class="machine-list">${runner.machines.map(line).join('')}</ul></div>`;
  }
  const active = runner.queue.filter((j) => j.status === 'running');
  const waiting = runner.queue.filter((j) => j.status === 'queued').length;
  return `<p class="muted small">Runner <strong>${esc(runner.runner.name)}</strong> is connected${runner.runner.signed ? ', results signed' : ''}: ${
    active.length ? describe(active) : 'idle'
  }${capacity(runner.runner)}${waiting ? ` · ${waiting} waiting` : ''}</p>`;
}

const percent = (r) => (r === null ? '<span class="muted">n/a</span>' : `${Math.round(r * 100)}%`);

function scoreboardHtml(board) {
  if (!board?.agents.length) return '';
  const paid = board.agents.some((a) => a.cost_usd > 0);
  return `<div class="review-card">
    <h3>Agents</h3>
    <p class="muted small">Worked out from the board's own history. With ${board.min_samples} finished submissions of a kind of task, an agent's record starts to steer who gets the next one.</p>
    <div class="table-scroll"><table class="data-table">
      <thead><tr><th>Agent</th><th title="Accepted out of submitted">Accepted</th><th title="Accepted the first time it was submitted">First try</th><th title="Reported a check as passed that failed when the runner ran it">False claims</th><th title="Accepted, but later caused a bug">Escaped bugs</th><th title="Accepted a review that turned out to have a bug, out of reviews done">Missed in review</th><th>Tokens</th>${paid ? '<th>Cost per accepted</th>' : ''}</tr></thead>
      <tbody>${board.agents
        .map(
          (a) => `<tr><td><span class="who">${avatar(a.agent)}${esc(a.agent)}</span>${a.provider ? ` <span class="muted small">${esc(a.provider)}</span>` : ''}</td>
            <td>${a.accepted} of ${a.submissions}</td><td>${percent(a.first_pass_rate)}</td>
            <td${a.false_claims ? ' class="bad"' : ''}>${a.false_claims}</td><td${a.escaped_bugs ? ' class="bad"' : ''}>${a.escaped_bugs ?? '<span class="muted" title="Not known: no bug says which task it came from">—</span>'}</td>
            <td>${a.missed_in_review} of ${a.reviews}</td><td>${a.tokens ? compact(a.tokens) : '<span class="muted">n/a</span>'}</td>
            ${paid ? `<td>${a.cost_per_accepted === null ? '<span class="muted">n/a</span>' : usd(a.cost_per_accepted)}</td>` : ''}</tr>`,
        )
        .join('')}</tbody>
    </table></div>
  </div>`;
}

const LESSON_STATE = {
  active: ['chip-proven', 'in briefings', 'Every matching task is briefed with it'],
  candidate: ['chip-pending', 'seen once', 'Goes into briefings if it comes up again'],
  hidden: ['chip-pending', 'not shown', 'Active, but in no briefing'],
};

function lessonsHtml(lessons) {
  const live = (lessons ?? []).filter((l) => l.status !== 'retired').sort((a, b) => (a.status === 'active' ? 0 : 1) - (b.status === 'active' ? 0 : 1));
  const retired = (lessons ?? []).length - live.length;
  if (!live.length && !retired) return '';
  return `<div class="review-card">
    <h3>Lessons</h3>
    <p class="muted small">Rules this project learned from its own reviews. One that comes up twice goes into the briefings; one that keeps coming up anyway is dropped.${retired ? ` ${retired} retired so far.` : ''}</p>
    <ul class="lesson-list">${live
      .map((l) => {
        const [cls, label, title] = LESSON_STATE[l.not_shown ? 'hidden' : l.status];
        const retire = `<button type="button" class="btn btn-ghost" data-lesson="${esc(l.id)}">Retire</button>`;
        return `<li${l.not_shown ? ' class="lesson-held"' : ''}><span class="${cls}" title="${title}">${label}</span><span class="lesson-text">${inline(esc(l.text))}
          ${l.sightings > 1 ? `<span class="muted small">came up ${l.sightings} times${l.shown ? `, briefed on ${l.shown} task${l.shown === 1 ? '' : 's'}` : ''}</span>` : ''}
          ${l.not_shown ? `<br><span class="muted small">Not in briefings, because a runner checks the work: agents are told to run only the tests for their change.</span>` : ''}</span>
          ${l.not_shown ? `<span class="team-buttons"><button type="button" class="btn btn-ghost" data-show-lesson="${esc(l.id)}">Show anyway</button>${retire}</span>` : retire}</li>`;
      })
      .join('')}</ul>
  </div>`;
}

function runsHtml(runs) {
  if (!runs?.length) return '';
  return `<div class="review-card">
    <h3>Runs</h3>
    <p class="muted small">Each has a report on one page: what was built, what proves it, and where the agents disagreed. Save the page to share it; it needs nothing else.</p>
    <ul class="run-list">${runs
      .slice(0, 10)
      .map(
        (r) => `<li><span class="loop-status loop-status-${esc(r.status)}">${esc(r.status)}</span>
          <a href="${esc(r.report_url)}" target="_blank" rel="noopener">${esc(r.goal.split('\n')[0] || 'Run report')}</a>
          <span class="muted small">${minutes((r.active_ms ?? 0) / 60_000)} · <time title="${fullDate(r.started_at)}">${ago(r.started_at)}</time></span></li>`,
      )
      .join('')}</ul>
  </div>`;
}

// note is HTML.
function promptBoxHtml(id, title, text, note) {
  return `<div class="loop-prompt-box">
    <div class="loop-prompt-head"><strong>${title}</strong><span class="spacer"></span>
      <button type="button" class="btn btn-ghost" data-copy-prompt="${id}">${icon('copy', { size: 14 })}Copy</button></div>
    <pre class="loop-code" data-prompt-text="${id}">${esc(text)}</pre>
    ${note ? `<p class="muted small">${note}</p>` : ''}
  </div>`;
}

// A limit that was changed in the form, or ticked. What else stands there may be an agent's, and saving doesn't make it a person's.
function givenLimits(form, fields) {
  const given = (k) => form.elements[k].value !== form.elements[k].defaultValue || form.elements[`mine_${k}`]?.checked;
  return Object.fromEntries(fields.filter(([k]) => !LIMITS.includes(k) || given(k)).map(([k]) => [k, Number(form.elements[k].value || 0)]));
}

function givenDays(form) {
  const mine = form.elements.mine_days?.checked;
  const period = [...form.elements.budget_period].find((r) => r.checked);
  const zone = form.elements.time_zone;
  return {
    ...((mine || !period?.defaultChecked) && { budget_period: period?.value }),
    ...((mine || zone.value !== zone.defaultValue) && { time_zone: zone.value.trim() }),
  };
}

function collectLoopForm(form) {
  return {
    ...givenLimits(form, BUDGETS),
    routing: form.elements.routing.checked,
    ...(form.elements.look_turns && {
      look_turns: Number(form.elements.look_turns.value || 0),
      ...givenDays(form),
      ...givenLimits(form, LEAD_BUDGETS),
    }),
    goal: form.elements.goal.value,
    participants: parseParticipantsInput(form.elements.participants.value),
    max_iterations: Number(form.elements.max_iterations.value || 100),
    max_review_rounds: Number(form.elements.max_review_rounds.value || 3),
    claim_ttl_minutes: Number(form.elements.claim_ttl_minutes.value || 0),
    auto_triage_backlog: form.elements.auto_triage_backlog.checked,
    allow_task_generation: form.elements.allow_task_generation.checked,
    require_completion_signoff: form.elements.require_completion_signoff.checked,
  };
}

function bindLoop() {
  els.loop.addEventListener('input', (e) => {
    const form = e.target.closest('#loop-form');
    if (form) form.dataset.edited = state.projectKey;
  });

  els.loop.addEventListener('submit', async (e) => {
    const form = e.target.closest('#loop-form');
    if (!form) return;
    e.preventDefault();
    const updated = await attempt(api(`/api/projects/${state.projectKey}/loop`, { method: 'PATCH', body: collectLoopForm(form) }));
    if (updated) {
      state.loop = updated;
      delete form.dataset.edited;
      renderLoopBadge();
      renderLoop();
      toast('Saved loop configuration');
    }
  });

  els.loop.addEventListener('click', async (e) => {
    const copyBtn = e.target.closest('[data-copy-prompt]');
    if (copyBtn) {
      const target = copyBtn.dataset.copyPrompt;
      const text = $(`[data-prompt-text="${target}"]`, els.loop)?.textContent ?? '';
      if (text) navigator.clipboard?.writeText(text).then(() => toast('Copied to clipboard'));
      return;
    }
    const lesson = e.target.closest('[data-lesson]')?.dataset.lesson;
    if (lesson) {
      const done = await attempt(api(`/api/projects/${state.projectKey}/lessons/${lesson}`, { method: 'PATCH', body: { status: 'retired' } }));
      if (done) {
        toast(`Retired ${lesson}`);
        loadLoop();
      }
      return;
    }
    const show = e.target.closest('[data-show-lesson]')?.dataset.showLesson;
    if (show) {
      const done = await attempt(api(`/api/projects/${state.projectKey}/lessons/${show}`, { method: 'PATCH', body: { status: 'active' } }));
      if (done) {
        toast(`${show} is in briefings now`);
        loadLoop();
      }
      return;
    }
    const btn = e.target.closest('[data-loop-action]');
    if (!btn || !state.projectKey) return;
    const action = btn.dataset.loopAction;
    const form = $('#loop-form', els.loop);
    let updated = null;
    if (['start', 'save-and-start', 'start-lead'].includes(action)) {
      const mode = { 'save-and-start': 'goal', 'start-lead': 'lead' }[action];
      const body = { ...(form && collectLoopForm(form)), ...(mode && { mode }), ...(mode === 'lead' && !state.loop?.config?.time_zone && { time_zone: hereZone() }) };
      updated = await attempt(api(`/api/projects/${state.projectKey}/loop/start`, { method: 'POST', body }));
      if (updated) {
        delete form?.dataset.edited;
        toast(`Started loop for ${state.projectKey}`);
      }
    } else if (action === 'pause') {
      updated = await attempt(api(`/api/projects/${state.projectKey}/loop`, { method: 'PATCH', body: { status: 'paused', stop_reason: 'Paused from board' } }));
      if (updated) toast('Loop paused');
    } else if (action === 'resume') {
      updated = await attempt(api(`/api/projects/${state.projectKey}/loop`, { method: 'PATCH', body: { status: 'running' } }));
      if (updated) toast('Loop resumed');
    } else if (action === 'stop') {
      updated = await attempt(api(`/api/projects/${state.projectKey}/loop`, { method: 'PATCH', body: { status: 'stopped', stop_reason: 'Stopped from board' } }));
      if (updated) toast('Loop stopped');
    } else if (action === 'verify-accept') {
      const res = await attempt(api(`/api/projects/${state.projectKey}/loop/verify`, { method: 'POST', body: { verdict: 'accept', feedback: 'Approved from board' } }));
      if (res) {
        updated = res.loop;
        toast('Loop marked completed');
      }
    } else if (action === 'verify-reject') {
      const res = await attempt(api(`/api/projects/${state.projectKey}/loop/verify`, { method: 'POST', body: { verdict: 'reject', feedback: 'Rejected from board — continue working.' } }));
      if (res) {
        updated = res.loop;
        toast('Completion rejected; loop continues');
      }
    }
    if (updated) {
      state.loop = updated;
      renderLoopBadge();
      renderLoop();
      await loadProjects();
    }
  });
}

// ----------------------------------------------------------------- activity

async function loadActivity() {
  if (!state.activityOpen || !state.projectKey) return;
  const items = await api(`/api/activity?project=${state.projectKey}&limit=100`).catch(() => []);
  // Day separators, and one entry for a burst of actions by one actor on one task.
  els.activityList.innerHTML =
    groupActivity(items)
      .map(
        (day) => `<li class="day-sep">${esc(day.day)}</li>${day.entries
          .map(({ actor, items: [latest, ...earlier] }) => {
            const more = earlier.length
              ? `<details class="change-list merged" ${keptOpen(`more-${earlier.at(-1).id}`)}><summary>${earlier.length} more on ${esc(latest.task)}</summary><ul>${earlier
                  .map((a) => `<li>${describeActivity(a, { withTask: false })} <time title="${fullDate(a.created_at)}">${ago(a.created_at)}</time></li>`)
                  .join('')}</ul></details>`
              : '';
            return `<li>${avatar(actor)}<div><div class="what"><b>${esc(actor)}</b>${ownerHtml(latest)} ${describeActivity(latest)}</div>${more}
              <time title="${fullDate(latest.created_at)}">${ago(latest.created_at)}</time></div></li>`;
          })
          .join('')}`,
      )
      .join('') || '<li class="muted">Nothing yet.</li>';
}

const refreshActivity = debounce(loadActivity, 200);

function setActivityOpen(open) {
  state.activityOpen = open;
  store.set('kanban.activity', open ? '1' : '0');
  els.activity.hidden = !open;
  els.activityToggle.setAttribute('aria-pressed', String(open));
  if (open) loadActivity();
}

// ------------------------------------------------------------ live updates

let events = null;

function connectEvents() {
  events?.close();
  events = new EventSource('/api/events');
  events.addEventListener('open', () => setLive(true));
  events.addEventListener('error', () => {
    setLive(false);
    // The board ends the stream when a session ends, so see whether this one did.
    const refused = events.readyState === EventSource.CLOSED;
    loadAuth().then(() => {
      if (needsSignIn()) {
        events.close();
        askToSignIn();
      } else if (refused && state.auth) setTimeout(connectEvents, 3000); // The browser only tries again by itself after a lost connection.
    });
  });
  events.addEventListener('change', (e) => onServerChange(JSON.parse(e.data)));
}

function setLive(on) {
  els.live.className = `live ${on ? 'on' : 'off'}`;
  els.live.title = on ? 'Live: updates appear as agents work' : 'Disconnected — retrying…';
}

const reloadProjects = debounce(async () => {
  await loadProjects();
  if (state.projectKey && !state.projects.some((p) => p.key === state.projectKey)) {
    closeModal();
    state.projectKey = null;
    await applyHash();
  }
}, 150);

const reloadTeam = debounce(async () => {
  const before = JSON.stringify(state.auth?.user?.teams);
  await loadAuth();
  if (needsSignIn()) return;
  if (JSON.stringify(state.auth?.user?.teams) !== before) await loadProjects();
  refreshBoard();
  refreshTask();
  teamSettings.refresh();
}, 100);

function onServerChange(event) {
  if (event.type === 'board.backup') return loadBackups();
  // Its people or tokens: what I may do, and whether an agent can review something, can be different now.
  if (event.type === 'team.changed') {
    reloadTeam();
    return;
  }
  // The whole board changed underneath us: a backup was restored.
  if (event.type === 'board.replaced') {
    reloadProjects();
    refreshBoard();
    refreshActivity();
    refreshTask();
    loadBackups();
    return;
  }
  if (event.type.startsWith('project.')) reloadProjects();
  if (event.project !== state.projectKey) return;
  if (event.task && event.type !== 'task.deleted') state.flash.add(event.task);
  refreshBoard();
  refreshActivity();
  // An epic's modal lists its tasks, so refresh it when any of them changes.
  if (state.task?.type === 'epic' && event.task !== state.task.key) refreshTask();
  if (state.task && event.task === state.task.key) {
    if (event.type === 'task.deleted') closeModal();
    else refreshTask();
  }
}

// ------------------------------------------------------------------- misc UI

function openApiKeyModal() {
  if ($('[data-form="api-key"]', els.modalRoot)) return;
  openModal(`
    <form class="modal" data-form="api-key">
      <div class="modal-head"><h2>API key required</h2></div>
      <div class="modal-body">
        <label class="field"><span>API key</span><input name="key" type="password" autofocus autocomplete="off">
          <small>Whoever set up this board has it: <code>KANBAN_API_KEY</code> in the <code>.env</code> file of the board’s folder. You enter it once in each browser.</small></label>
        <div class="actions"><button class="btn btn-primary">Open board</button></div>
      </div>
    </form>`);
  $('form', els.modalRoot).addEventListener('submit', async (e) => {
    e.preventDefault();
    const { ok, error } = await sendKey(new FormData(e.target).get('key').trim()).catch(() => ({ error: "Can't reach the board" }));
    if (!ok) {
      $('.gate-error', e.target)?.remove();
      return $('.actions', e.target).insertAdjacentHTML('beforebegin', `<p class="gate-error" role="alert">${esc(error)}</p>`);
    }
    closeModal();
    await loadAuth();
    connectEvents();
    await loadProjects();
    await applyHash();
  });
}

// ------------------------------------------------------------ Director key

// ------------------------------------------------------------------ accounts

const teamUi = createTeamUi({ $, api, esc, toast, attempt, openModal, modalRoot: els.modalRoot, auth: () => state.auth, onSignedIn });
const teamSettings = createTeamSettings({ $, $$, api, menuButton, icon, esc, avatar, ago, fullDate, toast, attempt, confirmClick, openModal, modalRoot: els.modalRoot, auth: () => state.auth, projects: () => state.projects, openAccount: teamUi.openAccount });
const leadView = createLeadView({
  root: els.lead, api, attempt, toast, ago, fullDate, taskLink,
  projectKey: () => state.projectKey,
  participants: () => (state.loop?.participants?.length ? formatParticipantsInput(state.loop.participants) : 'claude, codex'),
  parseParticipants: parseParticipantsInput,
  onLoop: loadLoop,
  placeholder: () => skeleton('review'),
});
const needsSignIn = () => state.auth?.mode === 'team' && !state.auth.user;

// Someone's role in the current project's team. On a personal board they may do everything. The server decides (src/access.js); the
// page only leaves out what would be refused: styles.css hides it, by the role on <body>.
const ROLE_ORDER = ['viewer', 'member', 'admin'];
function myRole() {
  const teams = state.auth?.user?.teams;
  if (!teams) return 'admin';
  const project = state.projects.find((p) => p.key === state.projectKey);
  return (teams.find((t) => t.id === project?.team?.id) ?? teams[0])?.role ?? 'viewer';
}
const may = (role) => ROLE_ORDER.indexOf(myRole()) >= ROLE_ORDER.indexOf(role);
function showRole() {
  document.body.dataset.role = myRole();
  $('#new-project').hidden = Boolean(state.auth?.user) && !state.auth.user.teams.some((t) => t.role === 'admin');
}

function askToSignIn() {
  if (!teamUi.isOpen()) teamUi.signIn(state.board ? { title: 'Sign in to go on' } : {});
}

// The secret leaves the address bar and the history before anything else happens.
function openJoinLink() {
  const secret = joinSecret(location.hash);
  history.replaceState(null, '', '/');
  return teamUi.openLink(secret);
}

// The same person coming back keeps what they were writing. Anyone else, or someone removed since, starts afresh.
async function onSignedIn(user) {
  if (new URLSearchParams(location.search).get('next') === 'capture') return location.replace('/capture');
  if (!state.board || state.me !== user.username || !user.teams.length) return location.reload();
  await loadAuth();
  connectEvents();
  reloadProjects();
  refreshBoard();
  refreshTask();
  loadInbox();
}

async function loadAuth() {
  // While the server restarts, what was known still holds.
  state.auth = await api('/api/auth').catch((err) => {
    if (err.status === 403 || err.status === 503) state.refused = err.message;
    return state.auth ?? null;
  });
  renderDirectorMode();
}

// A header chip: "Open board" when any client may act as the Director, a key prompt when the
// server wants a key this browser doesn't have (or has wrong), and a quiet "Director" otherwise.
function renderDirectorMode() {
  const a = state.auth;
  const chip = els.directorMode;
  chip.hidden = !a;
  if (!a) return;
  $('#me-field').hidden = a.mode === 'team';
  els.account.hidden = !a.user;
  els.teamSettings.hidden = !a.user;
  showRole();
  if (a.mode === 'team') {
    chip.hidden = !a.user;
    if (!a.user) return;
    state.me = a.user.username;
    els.account.innerHTML = `${avatar(state.me)}<span class="nav-label">${esc(a.user.display_name)}</span>`;
    chip.className = 'director-mode ok';
    const [team, ...others] = a.user.teams;
    chip.textContent = !team ? 'No team yet' : others.length ? `${others.length + 1} teams` : `${team.name} · ${team.role}`;
    chip.title = 'Team settings';
    return;
  }
  if (!a.director_key_required) {
    chip.className = 'director-mode open';
    chip.textContent = 'Open board';
    chip.title = 'No DIRECTOR_KEY is set on the server, so any client that can reach this board, agents included, can act as the Director. Click for details.';
  } else if (a.role === 'director') {
    chip.className = 'director-mode ok';
    chip.textContent = 'Director';
    chip.title = 'Signed in with the Director key. Click to change or forget it.';
  } else {
    chip.className = 'director-mode locked';
    chip.textContent = a.director_key_accepted === false ? 'Director key rejected' : 'Enter Director key';
    chip.title = 'This board needs the Director key for your actions (ticking your criteria and prerequisites, answering questions). Until then you act as an agent.';
  }
}

function openDirectorKeyModal() {
  const a = state.auth ?? {};
  if (a.mode === 'team') return teamSettings.open();
  const open = !a.director_key_required;
  openModal(`
    <form class="modal" data-form="director-key">
      <div class="modal-head"><h2>${open ? 'This board runs open' : 'Director key'}</h2></div>
      <div class="modal-body">
        ${
          open
            ? `<p>The server has no <code>DIRECTOR_KEY</code>, so the Director role is only the <code>X-Role: director</code> header.
                Any client that can reach this board, agents included, can send it and tick your criteria, answer questions and tick prerequisites.</p>
               <p class="muted small">To lock it, start the server with <code>DIRECTOR_KEY</code> set (in Docker: <code>KANBAN_DIRECTOR_KEY</code> in <code>.env</code>), then enter the same key here. Don't give it to agents.</p>
               <p class="muted small">Working with other people? Team mode gives everyone an account and each agent its own token.</p>
               <div class="actions"><button type="button" class="btn btn-ghost left" data-action="team-mode">Turn on team mode</button><button type="button" class="btn" data-action="close">OK</button></div>`
            : `<label class="field"><span>Director key</span><input name="key" type="password" autocomplete="off" value="" autofocus>
                 <small>The server's DIRECTOR_KEY. It's stored in this browser only and sent with your requests.</small></label>
               ${a.director_key_accepted === false ? '<p class="warn small">The saved key was rejected.</p>' : ''}
               <div class="actions">
                 ${a.role === 'director' ? '<button type="button" class="btn btn-ghost left" data-action="team-mode">Turn on team mode</button>' : ''}
                 ${state.directorKey ? '<button type="button" class="btn btn-ghost" data-action="forget-director-key">Forget key</button>' : ''}
                 <button class="btn btn-primary">Save</button></div>`
        }
      </div>
    </form>`);
  const form = $('form', els.modalRoot);
  const setKey = async (key) => {
    state.directorKey = key;
    store.set('kanban.directorKey', key);
    closeModal();
    await loadAuth();
    if (key && state.auth?.role !== 'director') toast('That key was rejected', 'error');
    else if (key) toast('Signed in as the Director');
    refreshBoard();
    loadInbox();
    loadBackups();
  };
  form.addEventListener('click', (e) => {
    if (e.target.closest('[data-action="close"]')) closeModal();
    if (e.target.closest('[data-action="forget-director-key"]')) setKey('');
    if (e.target.closest('[data-action="team-mode"]')) teamUi.openTeamMode();
  });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    setKey(new FormData(form).get('key').trim());
  });
}

// ----------------------------------------------------------------- backups

// Quiet while backups work. When one fails, the sidebar says so until one succeeds.
async function loadBackups() {
  const backups = await api('/api/board').then((b) => b.backups, () => null);
  const failedBefore = state.backups?.failure?.at;
  state.backups = backups;
  const failure = state.backups?.failure;
  els.backupAlert.hidden = !failure;
  // The dialog says it itself, and asking for one there already answers with the error.
  if (failure && failure.at !== failedBefore && !$('.backups', els.modalRoot)) toast('The last backup failed', 'error', { action: { label: 'Details', run: openBackupsModal } });
}

const megabytes = (bytes) => `${Math.max(1, Math.round(bytes / 1024 / 1024)).toLocaleString()} MB`;

function openBackupsModal() {
  const b = state.backups;
  const last = b?.last;
  const schedule = !b
    ? '<p>This board keeps nothing on disk, or you need the Director key to see its backups.</p>'
    : `${b.failure ? `<p class="warn">The last backup failed ${esc(ago(b.failure.at))}: ${esc(b.failure.error)}</p>` : ''}
       <p>${last ? `Last backup: <time title="${fullDate(last.at)}">${esc(ago(last.at))}</time>, ${megabytes(last.bytes)}.` : 'There is no backup yet.'}
         ${b.enabled ? `The board makes one every ${b.every_hours} hours if something changed, and keeps the last ${b.keep}.` : 'Scheduled backups are off (<code>BACKUP_HOURS=0</code>).'}</p>
       <p class="muted small">${b.count ? `${b.count} backup${b.count === 1 ? '' : 's'}, ${megabytes(b.bytes)} in all, in` : 'They go to'} <code data-copy="${esc(b.dir)}" title="Click to copy">${esc(b.dir)}</code>. Copy them to another machine too: a backup on the same disk is lost with it.</p>
       <p class="muted small">To put one back, run <code data-copy="npm run admin -- restore latest" title="Click to copy">npm run admin -- restore latest</code>, or with Docker
         <code data-copy="docker compose exec kanban node src/admin.js restore latest" title="Click to copy">docker compose exec kanban node src/admin.js restore latest</code>.</p>`;
  openModal(`
    <div class="modal backups" role="dialog" aria-label="Backups">
      <div class="modal-head"><h2>Backups</h2></div>
      <div class="modal-body">${schedule}
        <div class="actions"><button type="button" class="btn" data-close>Close</button>
          ${b ? '<button type="button" class="btn btn-primary" data-action="backup-now" autofocus>Back up now</button>' : ''}</div>
      </div>
    </div>`);
  $('[data-action="backup-now"]', els.modalRoot)?.addEventListener('click', async (e) => {
    e.target.disabled = true;
    e.target.textContent = 'Backing up…';
    const made = await attempt(api('/api/board/backup', { method: 'POST' }));
    if (made) toast(`Backed up: ${megabytes(made.bytes)}`);
    await loadBackups();
    if ($('[data-action="backup-now"]', els.modalRoot)) openBackupsModal();
  });
}

// System → light → dark. theme.js applies the choice (and follows the system when there is none).
const THEMES = {
  system: { next: 'light', label: 'Theme: system', icon: 'monitor' },
  light: { next: 'dark', label: 'Theme: light', icon: 'sun' },
  dark: { next: 'system', label: 'Theme: dark', icon: 'moon' },
};

function renderThemeToggle() {
  const theme = THEMES[window.kanbanTheme?.get()] ?? THEMES.system;
  els.themeToggle.innerHTML = icon(theme.icon);
  els.themeToggle.title = `${theme.label} (click to change)`;
  els.themeToggle.setAttribute('aria-label', theme.label);
}

function bindTopbar() {
  els.directorMode.addEventListener('click', openDirectorKeyModal);
  els.backupAlert.addEventListener('click', openBackupsModal);
  renderThemeToggle();
  els.themeToggle.addEventListener('click', () => {
    window.kanbanTheme?.set((THEMES[window.kanbanTheme.get()] ?? THEMES.system).next);
    renderThemeToggle();
  });
  els.me.value = state.me;
  els.meAvatar.innerHTML = avatar(state.me);
  els.me.addEventListener('change', () => {
    state.me = els.me.value.trim() || 'human';
    els.me.value = state.me;
    els.meAvatar.innerHTML = avatar(state.me);
    store.set('kanban.me', state.me);
    loadInbox();
  });
  $('#new-project').addEventListener('click', () => openProjectModal());
  els.projectSettings.addEventListener('click', () => {
    const project = state.projects.find((p) => p.key === state.projectKey);
    if (project) openProjectModal(project);
  });
  els.teamSettings.addEventListener('click', () => teamSettings.open());
  els.search.addEventListener('input', () => {
    state.q = els.search.value.trim();
    renderView();
  });
  els.viewSwitch.addEventListener('click', (e) => {
    const view = e.target.closest('[data-view]')?.dataset.view;
    if (view && view !== state.view) setView(view);
  });
  els.activityToggle.addEventListener('click', () => setActivityOpen(!state.activityOpen));
  $('#activity-close').addEventListener('click', () => setActivityOpen(false));

  document.addEventListener('keydown', (e) => {
    const typing = e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable]');
    // ⌘K (Ctrl+K elsewhere) opens the command palette from anywhere, even while typing.
    if (e.key.toLowerCase() === 'k' && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey) {
      e.preventDefault();
      if (paletteIsOpen()) closeMenu();
      else openCommandPalette();
      return;
    }
    if (paletteIsOpen()) return;
    // The sheet sits over everything else and takes only Esc and ? (to close it).
    if (sheetIsOpen()) {
      if (e.key === 'Escape' || (e.key === '?' && !typing)) {
        e.preventDefault();
        closeShortcutSheet();
      }
      return;
    }
    if (e.key === 'Escape' && els.modalRoot.firstChild) {
      if (state.descEditing) {
        state.descEditing = false;
        renderTaskModal(false);
      } else if (!typing || e.target.matches('.title-input')) {
        closeModal();
      } else {
        e.target.blur();
      }
    } else if (!shortcutsOn()) {
      // Single-key shortcuts are off (see the ? sheet).
    } else if (e.key === '/' && !typing && !els.modalRoot.firstChild) {
      e.preventDefault();
      els.search.focus();
    } else if (!typing && !e.metaKey && !e.ctrlKey && !e.altKey && !menuIsOpen() && !e.repeat) {
      handleShortcut(e);
    }
  });
  // Focusing a card or row (Tab, a click) selects it, so S, P and A act on it.
  document.addEventListener('focusin', (e) => {
    const item = e.target.closest?.('.card[data-key], .plan-row[data-key]');
    if (item && item === e.target && item.dataset.key !== state.selected) {
      state.selected = item.dataset.key;
      markSelection();
    }
  });

  // Click any code chip marked data-copy (branches, commits, paths) to copy it.
  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-copy]');
    if (el) navigator.clipboard?.writeText(el.dataset.copy).then(() => toast(`Copied ${el.dataset.copy}`));
  });

  // A one-time link can be pasted into a tab that already shows the board.
  window.addEventListener('hashchange', () => (joinSecret(location.hash) ? openJoinLink() : applyHash()));
  // Keep relative timestamps fresh.
  setInterval(() => {
    if (state.activityOpen) loadActivity();
  }, 60000);
}

async function init() {
  bindMenus();
  bindSidebar();
  bindTopbar();
  bindFilters();
  bindBoard();
  bindPlan();
  bindReview();
  bindQuestionForms();
  bindInbox();
  bindLoop();
  bindImageFallback();
  bindDisclosures();
  setView(state.view);
  setActivityOpen(state.activityOpen);
  els.account.addEventListener('click', teamUi.openAccount);
  api('/api/health').then((h) => ($('#version').textContent = h.version), () => {});
  await tradeSavedKey();
  await loadAuth();
  if (joinSecret(location.hash)) return openJoinLink();
  if (!state.auth && state.refused) return teamUi.notReady(state.refused);
  if (needsSignIn()) return askToSignIn();
  if (state.auth?.user && !state.auth.user.teams.length) return teamUi.noTeam(state.auth.user);
  connectEvents();
  await loadProjects();
  await applyHash();
  loadBackups();
}

init();
