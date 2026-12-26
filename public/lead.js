// The Lead view: what the project lead is doing, and the brief it works from. app.js hands over its helpers, as it does to team.js.
// The words of the brief can come from an agent or the web, so everything here is escaped or goes through markdown().
import { betsHtml } from './bets.js';
import { findingsHtml, placeOf } from './findings.js';
import { listWith, seatFrom, teamHtml } from './lead-team.js';
import { esc, markdown } from './markdown.js';
import { menuButton } from './menu.js';
import { addressOf, hereZone, updateHtml } from './updates.js';

const TURN_NAMES = { staff: 'Decided who works in the team', review_round: 'Reviewed the round', draft_brief: 'Drafted the brief', check_brief: 'Checked the brief', choose: 'Chose what to build', challenge: 'Challenged a bet', look: 'Looked for evidence', check_findings: 'Checked what was found', look_up: 'Looked up what users could use instead', check_result: 'Checked whether a bet helped', trial: 'Tried two versions as a user' };
const NOW_NAMES = { staff: 'Deciding who works in the team', review_round: 'Reviewing the round', draft_brief: 'Drafting the brief', check_brief: 'Checking the brief', choose: 'Choosing what to build', challenge: 'Challenging a bet', look: 'Looking for evidence', check_findings: 'Checking what was found', look_up: 'Looking up what users could use instead', check_result: 'Checking whether a bet helped', trial: 'Trying two versions as a user' };
const TURN_STATE = { running: ['chip-waiting', 'now'], done: ['chip-proven', 'done'], failed: ['chip-blocked', 'failed'], released: ['chip-pending', 'given back'] };
const IN_HANDS = [
  { value: 'merged', label: 'Merged', hint: 'They use the base branch' },
  { value: 'tagged', label: 'Tagged', hint: 'A version is tagged' },
  { value: 'delivered', label: 'Delivered', hint: 'Somebody says so' },
];

// What the lead can't do for its research as things are, and what would change that.
function researchHtml({ research, looks }) {
  if (!research || !looks) return '';
  const notes = [
    !research.ok && `<strong>No research on the web right now.</strong> ${esc(research.why)}`,
    research.ok && !research.sees_code && "Turns that read the web don't see your code, so what they find isn't compared with what the product does already until something is chosen. If the code is public anyway, allow it in the project's settings.",
  ].filter(Boolean);
  return notes.map((n) => `<p class="muted small">${n}</p>`).join('');
}

// Why an agent can't work, other than its usage.
const CANT = { signed_out: 'is signed out', offline: 'has no connection', missing: 'can’t be started', uncapped: 'may cost money with each use, and has no limit', asking: 'stopped at a question before it started', refused: 'isn’t started' };
// What kept it from being started is in the reason, and without that the fix says little.
const because = (o) => (o.why === 'refused' && o.reason ? `: ${esc(o.reason.replace(/\.$/, ''))}` : '');
// Which agents can't work, and what a person can do about it. The Loop view shows the same.
export const outHtml = (out, { fullDate }) =>
  (out ?? [])
    .map((o) => {
      const at = `<time datetime="${esc(o.until)}">${esc(fullDate(o.until))}</time>`;
      const state = (o.why ?? 'usage') === 'usage' ? `is out of usage until about ${at}` : (CANT[o.why] ?? `can’t work now${o.reason ? ` (${esc(o.reason)})` : ''}`);
      return `<p class="small"><strong>${esc(o.agent)} ${state}${because(o)}.</strong>${o.fix ? ` To put that right: ${esc(o.fix)}.` : ''}</p>`;
    })
    .join('');

// Why nothing is happening, until when, and what the lead has used of its budget.
function restHtml({ rest, spent, out_of_usage: out, now }, { fullDate }) {
  const time = (at) => `<time datetime="${esc(at)}">${esc(fullDate(at))}</time>`;
  const odd = (o) => o.why === 'broken' && !o.fix;
  const idle = (out ?? []).filter((o) => !o.fix && !odd(o));
  const used = [
    spent?.minutes > 0 && `${Math.round(spent.minutes)} minutes of turns`,
    spent?.tokens > 0 && `${Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(spent.tokens)} tokens`,
    spent?.cost_usd > 0 && `$${spent.cost_usd.toFixed(2)}, as the agents report it`,
  ].filter(Boolean);
  const next = {
    nothing: 'New evidence starts it again: add a finding, or put work in To Do.',
    budget: 'You can raise the budget in the Loop view. It goes on at once then.',
  }[rest?.why];
  return [
    rest ? `<p><strong>Resting until ${time(rest.until)}.</strong> ${esc(rest.note)}</p>` : `<p>${esc(now)}</p>`,
    next && `<p class="muted small">${next}</p>`,
    // What a person can put right stands out. The rest is only good to know.
    ...(out ?? []).filter((o) => o.fix).map((o) => `<p class="small"><strong>${esc(o.agent)} ${CANT[o.why] ?? 'can’t work now'}${because(o)}.</strong> To put that right: ${esc(o.fix)}. The others go on meanwhile.</p>`),
    ...(out ?? []).filter(odd).map((o) => `<p class="small"><strong>${esc(o.agent)} can’t work now.</strong> ${esc(o.reason)}. It tries again at about ${time(o.until)}, and the others go on meanwhile.</p>`),
    rest?.why !== 'usage' && idle.length && `<p class="muted small">${idle.map((o) => (['usage', undefined].includes(o.why) ? `${esc(o.agent)} is out of usage until about ${time(o.until)}` : `${esc(o.agent)} ${CANT[o.why] ?? `can’t work now${o.reason ? ` (${esc(o.reason)})` : ''}`}, and tries again at about ${time(o.until)}`)).join('. ')}.</p>`,
    used.length && `<p class="muted small">Used ${spent.period === 'day' ? 'today' : 'this week'}: ${used.join(', ')}.</p>`,
  ].filter(Boolean).join('');
}

// Finished work on its way to users, where the project does that by itself (deliver_command): the last time, and what it said.
const DELIVERY = { running: ['chip-waiting', 'under way'], done: ['chip-proven', 'done'], failed: ['chip-blocked', 'failed'], later: ['chip-pending', 'waits'] };
function deliveryHtml({ delivers, delivery: d, project }, { ago, fullDate, taskLink }) {
  if (!d) return delivers ? '<div class="review-card"><h3>To your users</h3><p class="muted small">The next work that is reviewed and merged into the main branch goes to them by itself. You can change that in the project’s settings, under Repository.</p></div>' : '';
  const [cls, label] = DELIVERY[d.state];
  const n = `${d.tasks} finished ${d.tasks === 1 ? 'task' : 'tasks'}`;
  const at = d.ended_at ?? d.started_at;
  const words = {
    running: `${n} on the way to your users.`,
    done: `${n} reached your users.`,
    failed: `${n} didn’t reach your users: ${esc(d.reason || 'the command failed')}`,
    later: `${n} can’t reach your users now: ${esc(d.reason || 'nobody said why.')} It is tried again ${d.again_at ? `at about <time datetime="${esc(d.again_at)}">${esc(fullDate(d.again_at))}</time>` : 'later'}.`,
  }[d.state];
  return `<div class="review-card" data-delivery><h3>To your users</h3>
    <p><span class="${cls}">${label}</span> ${words}</p>
    <p class="muted small">Version <code>${esc(d.commit.slice(0, 8))}</code> of the main branch · <time title="${fullDate(at)}">${ago(at)}</time>${d.task ? ` · ${taskLink(d.task)} puts it right` : ''}${delivers ? '' : ` · switched off since in the settings of ${esc(project)}`}</p>
    ${d.said ? `<details><summary class="small">What it said</summary><div class="copy-box"><pre>${esc(d.said)}</pre></div></details>` : ''}</div>`;
}

function headHtml(lead, { participants, fullDate }) {
  const on = lead.mode === 'lead' && ['running', 'paused'].includes(lead.status);
  const button = (action, label, kind = '') => `<button type="button" class="btn${kind}" data-lead-action="${action}">${label}</button>`;
  if (on) {
    const running = lead.status === 'running';
    return `<div class="review-card">
      <div class="loop-head-row"><h2>Project lead</h2><span class="loop-status loop-status-${esc(lead.status)}">${esc(lead.status)}</span><span class="spacer"></span>
        ${running && lead.rest?.why === 'nothing' ? button('wake', 'Look again now') : ''}${running ? button('pause', 'Pause') : button('resume', 'Resume', ' btn-primary')}${button('stop', 'Stop', ' btn-danger')}</div>
      ${running ? restHtml(lead, { fullDate }) : `<p>${esc(lead.stop_reason ?? 'Paused.')}</p>`}
      ${running ? researchHtml(lead) : ''}
    </div>`;
  }
  const busy = lead.mode === 'goal' && ['running', 'paused'].includes(lead.status);
  return `<form class="review-card" data-form="lead">
    <h2>Project lead</h2>
    <p>A lead works without a goal. It works out who this project is for, and goes on until you stop it. One agent plans and builds, and another
      checks what it writes and does. You can change the brief below at any time.</p>
    <p class="muted small">It writes the brief, looks for evidence on the web and in the product, has another agent check it, chooses, and builds. The turns for that run in a copy
      that is thrown away, with no way to the board. For research it needs agents that the bridge starts: <code>npm run loop -- ${esc(lead.project)} --agents claude,codex --lead</code>. Without a limit from you, it
      works until those agents are out of usage, and goes on when they are back. You can set one per day or week in the Loop view.</p>
    <div class="loop-grid" data-needs-admin>
      <label class="field"><span>Agents, at least two</span>
        <input name="participants" value="${esc(participants)}" placeholder="claude, codex" spellcheck="false" />
        <small>Optional roles, e.g. claude:plan+implement, codex:review</small></label>
    </div>
    ${busy ? '<p class="small">This project has a loop with a goal. Starting the lead ends it.</p>' : ''}
    <div class="actions" data-needs-admin><button type="submit" class="btn btn-primary">Start the lead</button></div>
  </form>`;
}

// Who wrote a part, and how sure it is.
function originHtml(p, { ago, fullDate }) {
  if (!p.text) return '';
  const chips = [
    p.guess && '<span class="chip-rework" title="The agent that wrote it named no source for this">a guess</span>',
    p.outside && '<span class="chip-outside" title="These words come from web pages">from the web</span>',
  ].filter(Boolean);
  const by = p.by_person ? `Written by ${esc(p.written_by)}` : `${esc(p.written_by)}${p.source ? `, from ${esc(p.source)}` : ''}`;
  const checked = p.by_person || p.outside ? '' : p.checked_by ? ` · checked by ${esc(p.checked_by)}` : ' · not checked by another agent yet';
  return `<p class="muted small brief-origin">${chips.join(' ')}<span>${by}${checked} · <time title="${fullDate(p.updated_at)}">${ago(p.updated_at)}</time></span></p>`;
}

function editHtml(p, draft) {
  return `<form data-form="brief" data-part="${p.part}"><textarea name="text" rows="4" maxlength="1500" aria-label="${esc(p.title)}">${esc(draft)}</textarea>
    <div class="actions"><button type="button" class="btn" data-lead-action="cancel">Cancel</button><button type="submit" class="btn btn-primary">Save</button></div></form>`;
}

function partHtml(p, view) {
  const open = view.editing === p.part;
  const picked = p.part === 'in_hands_when';
  const words = picked ? esc(IN_HANDS.find((o) => o.value === p.text)?.label ?? p.text) : markdown(p.text);
  const change = picked
    ? `<span class="brief-pick">${menuButton('in-hands-when', { label: p.title, options: IN_HANDS, value: p.text, placeholder: 'Choose', variant: 'compact', onChange: view.onPick })}</span>`
    : `<button type="button" class="btn btn-ghost" data-lead-action="edit" aria-label="Edit ${esc(p.title)}">Edit</button>`;
  return `<section class="brief-part" data-part="${p.part}">
    <div class="loop-head-row"><h3>${esc(p.title)}</h3><span class="spacer"></span>
      ${open ? '' : change}</div>
    <p class="muted small">${esc(p.about)}</p>
    ${open ? editHtml(p, view.draft) : p.text ? `<div class="markdown">${words}</div>` : '<p class="muted">Nothing yet.</p>'}
    ${open ? '' : originHtml(p, view)}
    ${p.doubt ? `<p class="small"><strong>${esc(p.checked_by)} doubts this:</strong> ${esc(p.doubt)}</p>` : ''}
    ${
      p.proposed
        ? `<div class="loop-banner"><span class="small"><strong>${esc(p.proposed.by)} suggests:</strong></span><div class="markdown">${markdown(p.proposed.text)}</div>
          <div class="actions"><button type="button" class="btn" data-lead-action="leave">Keep mine</button><button type="button" class="btn btn-primary" data-lead-action="take">Use this</button></div></div>`
        : ''
    }
  </section>`;
}

const ROUND_STATES = { preparing: 'the runner is checking it', review: 'waits for its final review', changes: 'didn’t pass, and waits for the fixes', merging: 'passed, and is being merged', merged: 'merged', nothing: 'there was nothing to merge', dropped: 'dropped' };

// The finished work on its way to the main branch.
function roundHtml(rounds) {
  const r = rounds?.latest;
  if (!rounds?.on && !rounds?.needs_main_branch && !r) return '';
  const pull = r?.pull_request;
  return `<div class="review-card round-card"><h3>Finished rounds</h3>
    ${rounds.on ? `<p class="muted small">From <code>${esc(rounds.from)}</code> to <code>${esc(rounds.to)}</code>, after a final review. You can switch this off in the project’s settings.</p>` : rounds.needs_main_branch ? '<p class="muted small">They stay on this project’s own machine until it is said where they go: stop the lead (<code>npm run lead -- --stop</code>) and start it again in a terminal (<code>npm run lead -- &lt;folder&gt;</code>), which also says what goes along.</p>' : '<p class="muted small">Switched off.</p>'}
    ${r ? `<p><strong>Round ${r.number}</strong>: ${esc(ROUND_STATES[r.state] ?? r.state)}${pull ? ` · <a href="${esc(pull.url)}" target="_blank" rel="noopener">#${pull.number}</a>` : ''}${r.tasks.length ? ` · ${esc(r.tasks.join(', '))}` : ''}</p>` : ''}
    ${r?.failed_first ? `<p class="small">${esc(r.failed_first.join(', '))} failed first on this round, and passed when run again.</p>` : ''}
    ${r?.review ? `<p class="small"><strong>${esc(r.review.by)}:</strong> ${esc(r.review.reason)}</p>` : ''}
    ${r?.problem ? `<div class="loop-banner"><p class="small"><strong>It waits:</strong> ${esc(r.problem.replace(/(?<![.!?])$/, '.'))}${r.fix ? ` ${esc(r.fix)}` : ''}</p></div>` : ''}
  </div>`;
}

function turnsHtml(turns, { ago, fullDate }) {
  if (!turns.length) return '';
  return `<div class="review-card"><h3>What the lead did</h3>
    <ul class="run-list">${turns
      .map((t) => {
        const [cls, label] = TURN_STATE[t.status];
        const name = (t.status === 'running' ? NOW_NAMES : TURN_NAMES)[t.kind] ?? t.kind;
        const at = t.ended_at ?? t.started_at;
        return `<li><span class="${cls}">${label}</span><span class="lesson-text">${esc(name)}${t.kind === 'look' ? `: ${esc(t.question)}` : ''}${t.note ? ` <span class="muted small">${esc(t.note)}</span>` : ''}</span>
          <span class="muted small">${esc(t.agent)} · <time title="${fullDate(at)}">${ago(at)}</time></span></li>`;
      })
      .join('')}</ul></div>`;
}

// The whole view as HTML. view: {participants, editing, draft, onPick, ago, fullDate, taskLink, seat (of the team, as lead-team.js has it)}, findings: {data, ...} as findings.js
// wants it, bets: {open, stopping, reason, from} as bets.js does, and updates: {shown, days, picked} as updates.js does
export function leadHtml(lead, view) {
  return `<div class="review-main">${headHtml(lead, view)}
    ${lead.team && ['running', 'paused'].includes(lead.status) ? teamHtml(lead.team, view) : ''}
    ${view.updates ? updateHtml(view.updates, view) : ''}
    ${roundHtml(lead.rounds)}
    ${lead.mode === 'lead' ? deliveryHtml(lead, view) : ''}
    ${lead.bets && view.bets ? betsHtml(lead.bets, { ...view, ...view.bets }) : ''}
    <div class="review-card"><h2>The brief</h2>
      <p class="muted small">Who the product is for and what counts as better for them. The lead judges every idea by this. What you write here stays: agents can suggest
        something else, but not replace it.</p>
      ${lead.brief.parts.map((p) => partHtml(p, view)).join('')}</div>
    ${view.findings?.data ? findingsHtml(view.findings.data, { ...view, ...view.findings }) : ''}
    ${turnsHtml(lead.turns, view)}</div>`;
}

export function createLeadView({ root, api, attempt, toast, ago, fullDate, taskLink, projectKey, participants, parseParticipants, onLoop, placeholder }) {
  let lead = null;
  let editing = null;
  let draft = '';
  let agents = null; // What is typed in the start form, so that a live update doesn't undo it.
  let seat = null; // The agent of the team that is being changed: {was, seat}.
  const noFindings = () => ({ data: null, filter: 'open', open: new Set(), dismissing: null, reason: '', adding: null });
  let found = noFindings();
  const noBets = () => ({ open: new Set(), stopping: null, reason: '' });
  let bets = noBets();
  const noUpdates = () => ({ shown: null, days: [], picked: null });
  let updates = noUpdates();
  const url = (path) => `/api/projects/${projectKey()}/${path}`;

  function render() {
    if (!projectKey()) return;
    if (lead?.project !== projectKey()) {
      root.innerHTML = placeholder();
      return;
    }
    root.innerHTML = leadHtml(lead, { participants: agents ?? participants(), editing, draft, seat, onPick: (value) => patchBrief({ in_hands_when: value }, 'Saved'), ago, fullDate, taskLink, bets, updates, onUpdate, findings: { ...found, onFilter } });
  }

  async function onFilter(filter) {
    found.filter = filter;
    await load({ force: true });
  }

  async function onUpdate(value) {
    updates.picked = value === updates.days[0]?.day ? null : value;
    await load({ force: true });
  }

  async function load({ force = false } = {}) {
    const key = projectKey();
    if (!key) return;
    if (lead?.project !== key) {
      [lead, editing, draft, agents, seat, found, bets, updates] = [null, null, '', null, null, noFindings(), noBets(), noUpdates()];
      render();
    }
    const { filter } = found;
    const { picked } = updates;
    const [fresh, findings, listed] = await Promise.all([api(url('lead')).catch(() => null), api(url(`findings?state=${filter}`)).catch(() => null), api(url('updates')).catch(() => null)]);
    const shown = listed?.days.length ? await api(url(`updates/${addressOf(picked ?? 'latest')}`)).catch(() => null) : null;
    if (!fresh || key !== projectKey() || filter !== found.filter || picked !== updates.picked) return;
    updates = { shown, days: listed?.days ?? [], emails: listed?.emails ?? [], picked };
    lead = fresh;
    found.data = findings ?? found.data;
    const typing = root.contains(document.activeElement) && document.activeElement.matches('input, textarea');
    if (!typing || force) render();
  }

  async function change(request, done) {
    const res = await attempt(request);
    if (!res) return false;
    toast(done);
    await load({ force: true });
    return true;
  }
  const patchFinding = (ref, body, done) => change(api(url(`findings/${ref}`), { method: 'PATCH', body }).then((r) => {
    found.dismissing = null;
    return r;
  }), done);
  const patchBrief = (body, done) => change(api(url('brief'), { method: 'PATCH', body }), done);

  // was: the agent that the list has now under that name, null for one that is new. to: what it is to be, null to take it out.
  const patchTeam = (was, to, done) => change(api(url('loop'), { method: 'PATCH', body: { participants: listWith(lead.team.agents.filter((a) => a.state !== 'leaving'), { was, seat: to }) } }).then((r) => {
    seat = null;
    return r;
  }), done);

  root.addEventListener('input', (e) => {
    if (e.target.closest('[data-form="team"]')) {
      const { elements } = e.target.form;
      seat.seat = { agent: elements.agent.value, cli: elements.cli.value, model: elements.model.value, roles: [...elements.role].filter((r) => r.checked).map((r) => r.value) };
    } else if (e.target.closest('[data-form="brief"]')) draft = e.target.value;
    else if (e.target.name === 'participants') agents = e.target.value;
    else if (e.target.closest('[data-form="finding"]')) found.adding[e.target.name] = e.target.value;
    else if (e.target.closest('[data-form="dismiss"]')) found.reason = e.target.value;
    else if (e.target.closest('[data-form="stop-bet"]')) bets.reason = e.target.value;
  });

  root.addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    if (form.dataset.form === 'lead') {
      const body = { mode: 'lead', time_zone: hereZone(), participants: parseParticipants(form.elements.participants.value) };
      if (await change(api(url('loop/start'), { method: 'POST', body }), 'Started the lead')) onLoop();
      return;
    }
    if (form.dataset.form === 'team') {
      const { was } = seat;
      if (!seat.seat.roles.length) return void toast('Choose at least one thing that it does');
      if (await patchTeam(was, seatFrom(seat.seat), was === null ? 'Added. It starts within seconds' : 'Saved')) onLoop();
      return;
    }
    if (form.dataset.form === 'finding') {
      const { where, ...words } = found.adding;
      await change(api(url('findings'), { method: 'POST', body: { ...words, ...placeOf(where ?? '') } }).then((r) => {
        found.adding = null;
        return r;
      }), 'Added');
      return;
    }
    if (form.dataset.form === 'dismiss') {
      await patchFinding(form.dataset.finding, { state: 'dismissed', reason: found.reason }, 'Put away');
      return;
    }
    if (form.dataset.form === 'stop-bet') {
      const request = api(url(`bets/${form.dataset.bet}/stop`), { method: 'POST', body: { reason: bets.reason } }).then((r) => {
        bets.stopping = null;
        return r;
      });
      await change(request, 'Stopped the bet');
      return;
    }
    const { part } = form.dataset;
    const text = form.elements.text.value;
    const was = editing;
    editing = null;
    if (!(await patchBrief({ [part]: text }, 'Saved'))) {
      editing = was;
      draft = text;
      render();
    }
  });

  // Opens a bet or a finding, and goes there.
  async function show(ref) {
    const isBet = /^B-/.test(ref);
    if (isBet) bets.open.add(ref);
    else {
      found.open.add(ref);
      if (!found.data?.findings.some((f) => f.ref === ref)) found.filter = 'all';
    }
    await load({ force: true });
    const head = root.querySelector(isBet ? `[data-bet="${CSS.escape(ref)}"] [data-bet-toggle]` : `[data-finding="${CSS.escape(ref)}"] [data-finding-toggle]`);
    head?.scrollIntoView({ block: 'center' });
    head?.focus({ preventScroll: true });
  }

  root.addEventListener('click', async (e) => {
    const wanted = e.target.closest('[data-update-ref]')?.dataset.updateRef;
    if (wanted) return void (await show(wanted));
    const ref = e.target.closest('[data-finding]')?.dataset.finding;
    if (e.target.closest('[data-finding-toggle]')) {
      if (!found.open.delete(ref)) found.open.add(ref);
      render();
      root.querySelector(`[data-finding="${ref}"] [data-finding-toggle]`)?.focus();
      return;
    }
    const bet = e.target.closest('[data-bet]')?.dataset.bet;
    if (e.target.closest('[data-bet-toggle]')) {
      if (!bets.open.delete(bet)) bets.open.add(bet);
      render();
      root.querySelector(`[data-bet="${bet}"] [data-bet-toggle]`)?.focus();
      return;
    }
    const action = e.target.closest('[data-lead-action]')?.dataset.leadAction;
    if (!action) return;
    const part = e.target.closest('[data-part]')?.dataset.part;
    if (action === 'edit') {
      editing = part;
      draft = lead.brief.parts.find((p) => p.part === part).text;
      render();
      root.querySelector('[data-form="brief"] [name="text"]')?.focus();
    } else if (action === 'cancel') {
      editing = null;
      render();
    } else if (['team-add', 'team-edit', 'team-cancel'].includes(action)) {
      const was = e.target.closest('[data-seat]')?.dataset.seat ?? null;
      const { cli = '', model = '', roles = ['plan', 'implement', 'review'] } = lead.team.agents.find((a) => a.agent === was) ?? {};
      seat = action === 'team-cancel' ? null : { was, seat: { agent: was ?? '', cli, model, roles } };
      render();
      root.querySelector(`[data-form="team"] [name="${was === null ? 'agent' : 'cli'}"]`)?.focus();
    } else if (action === 'team-out') {
      const { seat: name } = e.target.closest('[data-seat]').dataset;
      const busy = lead.team.agents.find((a) => a.agent === name)?.state === 'working';
      if (await patchTeam(name, null, busy ? `${name} leaves after its turn` : `${name} is out of the team`)) onLoop();
    } else if (action === 'add' || action === 'add-cancel') {
      found.adding = action === 'add' ? {} : null;
      render();
      root.querySelector('[data-form="finding"] [name="title"]')?.focus();
    } else if (action === 'dismiss' || action === 'keep') {
      Object.assign(found, { dismissing: action === 'dismiss' ? ref : null, reason: '' });
      render();
      root.querySelector('[data-form="dismiss"] [name="reason"]')?.focus();
    } else if (action === 'bet-delivered') {
      await change(api(url(`bets/${bet}/delivered`), { method: 'POST', body: {} }), 'Noted. Whether it helped is checked next, or after the days it names');
    } else if (action === 'bet-stop' || action === 'bet-keep') {
      Object.assign(bets, { stopping: action === 'bet-stop' ? bet : null, reason: '', from: e.target.closest('[data-from]')?.dataset.from });
      render();
      root.querySelector('[data-form="stop-bet"] [name="reason"]')?.focus();
    } else if (action === 'history') {
      const res = await attempt(api(url('findings/history'), { method: 'POST' }));
      if (!res) return;
      const say = [res.added.length && `${res.added.length} found`, res.seen.length && `${res.seen.length} seen again`, res.back.length && `${res.back.length} back`].filter(Boolean);
      toast(say.length ? `Read the history: ${say.join(', ')}` : 'Nothing new in the history');
      await load({ force: true });
    } else if (action === 'bring-back') {
      await patchFinding(ref, { state: 'new' }, 'It is back');
    } else if (action === 'take' || action === 'leave') {
      await patchBrief({ [action]: [part] }, action === 'take' ? 'Using the suggestion' : 'Kept yours');
    } else {
      const status = { pause: 'paused', resume: 'running', stop: 'stopped' }[action];
      const body = action === 'wake' ? { wake: true } : { status, ...(status !== 'running' && { stop_reason: `${status === 'paused' ? 'Paused' : 'Stopped'} from the board` }) };
      if (await change(api(url('loop'), { method: 'PATCH', body }), { pause: 'Lead paused', resume: 'Lead resumed', stop: 'Lead stopped', wake: 'It looks again' }[action])) onLoop();
    }
  });

  return { load, render, show };
}
