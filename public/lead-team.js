// The team in the Lead view (KB-156): which agents a lead works with, what each one is doing, and why one isn't started. lead.js shows it and
// handles the buttons. What an agent CLI said about its trouble is in here, so all of it is escaped.
import { esc } from './markdown.js';

const ROLES = [
  ['plan', 'Leads: looks, chooses and plans'],
  ['implement', 'Builds'],
  ['review', 'Checks the others'],
  ['final', 'Checks finished rounds as a whole'],
];
const STATES = {
  working: ['chip-waiting', 'at work'],
  ready: ['chip-proven', 'ready'],
  starting: ['chip-pending', 'starting'],
  not_started: ['chip-pending', 'not started'],
  cant: ['chip-blocked', 'can’t work'],
  refused: ['chip-blocked', 'isn’t started'],
  away: ['chip-pending', 'not heard of'],
  leaving: ['chip-pending', 'leaves after its turn'],
};
const DOES = { plan: 'leads', implement: 'builds', review: 'checks', final: 'checks finished rounds as a whole' };

const sentence = (words) => words.charAt(0).toUpperCase() + words.slice(1).replace(/\.$/, '');

// The entry that a form asks for. No CLI: it isn't started by the lead's program.
export const seatFrom = ({ agent, cli, model, roles }) => ({ agent: agent.trim(), roles, cli: cli.trim() || null, ...(cli.trim() && model.trim() && { model: model.trim() }) });

// The whole list to send, as the board wants it. Only the one that is changed names its CLI: the others keep theirs, whatever it is by now.
export function listWith(participants, { was = null, seat = null }) {
  const list = participants.map((p) => (p.agent === was ? seat : { agent: p.agent, roles: p.roles, ...(p.provider && { provider: p.provider }) }));
  const isNew = was === null || !participants.some((p) => p.agent === was);
  return [...list, isNew && seat].filter(Boolean);
}

function formHtml({ was, seat }, clis) {
  return `<form data-form="team" class="finding-form">
    <div class="loop-grid">
      <label class="field"><span>Name</span><input name="agent" value="${esc(seat.agent)}" maxlength="64" required spellcheck="false" autocomplete="off" placeholder="reviewer" ${was === null ? '' : 'readonly'} /></label>
      <label class="field"><span>Agent CLI</span><input name="cli" value="${esc(seat.cli)}" maxlength="64" list="team-clis" spellcheck="false" autocomplete="off" placeholder="claude" />
        <small>Empty: a session that you open yourself</small></label>
      <label class="field"><span>Model</span><input name="model" value="${esc(seat.model)}" maxlength="120" spellcheck="false" autocomplete="off" />
        <small>Empty: the one its CLI uses by itself</small></label>
    </div>
    <datalist id="team-clis">${(clis ?? []).map((c) => `<option value="${esc(c)}"></option>`).join('')}</datalist>
    <div class="loop-checks">${ROLES.map(([role, label]) => `<label class="field check"><input type="checkbox" name="role" value="${role}" ${seat.roles.includes(role) ? 'checked' : ''} /><span>${label}</span></label>`).join('')}</div>
    <div class="actions"><button type="button" class="btn" data-lead-action="team-cancel">Cancel</button><button type="submit" class="btn btn-primary">${was === null ? 'Add it' : 'Save'}</button></div>
  </form>`;
}

function agentHtml(a, { ago, fullDate, seat: open }, clis) {
  if (open && open.was === a.agent && a.state !== 'leaving') return `<li>${formHtml(open, clis)}</li>`;
  const [cls, label] = STATES[a.why === 'refused' ? 'refused' : a.state] ?? STATES.away;
  const runs = a.cli ? [a.cli, a.model].filter(Boolean).join(', ') : 'opened by somebody';
  const does = a.roles && a.roles.length < 3 ? a.roles.map((r) => DOES[r] ?? r).join(', ') : a.roles ? 'does everything' : '';
  const why =
    a.state === 'cant'
      ? [
          a.why === 'usage' && `Out of usage until about <time datetime="${esc(a.until)}">${esc(fullDate(a.until))}</time>.`,
          a.reason && a.why !== 'usage' && `${esc(sentence(a.reason))}.`,
          a.fix && `<strong>To put that right:</strong> ${esc(a.fix)}.`,
        ].filter(Boolean).join(' ')
      : '';
  return `<li data-seat="${esc(a.agent)}"><span class="${cls}">${label}</span>
    <span class="lesson-text"><strong>${esc(a.agent)}</strong> <span class="muted small">${esc(runs)}${does ? ` · ${does}` : ''}${a.state === 'working' && a.since ? ` · since ${esc(ago(a.since))}` : ''}</span>
      ${why ? `<br><span class="small">${why}</span>` : ''}</span>
    ${a.state === 'leaving' ? '' : `<span class="team-buttons"><button type="button" class="btn btn-ghost" data-lead-action="team-edit" aria-label="Change ${esc(a.agent)}">Change</button><button type="button" class="btn btn-ghost" data-lead-action="team-out" aria-label="Take ${esc(a.agent)} out of the team">Take out</button></span>`}</li>`;
}

const RESULTS = {
  being_tried: 'being tried',
  helped: 'helped',
  taken_back: 'didn’t help, taken back',
  no_help_kept: 'didn’t help, kept: the team before it would break a rule now',
  stands_in: 'didn’t help, kept: the team before it can’t do the work now',
  cant_tell: 'can’t tell',
  overtaken: 'changed again before it could be judged',
};
// How a change ended, and what showed it where no number does. Escaped.
const resultHtml = ({ result, because }) => `${RESULTS[result] ?? esc(result)}${because ? `: ${esc(because)}` : ''}`;

// The same in the activity list: what an entry of that kind says after the name of whoever did it.
export const TEAM_ACTIVITY = {
  team_decided: (d) => `changed the team to ${esc(d.team.join(', '))}: ${esc(d.why)}`,
  team_kept: (d) => `left the team as it is: ${esc(d.why)}`,
  team_change_checked: (d) => `looked whether the lead’s last change of the team helped: ${resultHtml(d)}`,
};

// What the lead decided about its team, and why. An agent wrote the words, so all of it is escaped.
function decidedHtml({ changes = [], kept }, { ago }) {
  const keeps = kept ? `<p class="small"><strong>Left as it is</strong> <span class="muted">by ${esc(kept.by)}, ${esc(ago(kept.at))}</span>: ${esc(kept.why)}</p>` : '';
  if (!changes.length) return keeps;
  const item = (c) => `<li><span class="lesson-text"><strong>${esc(c.to.join(', '))}</strong> <span class="muted small">by ${esc(c.by)}, ${esc(ago(c.at))}, before: ${esc(c.from.join(', '))}</span>
    <br><span class="small">${esc(c.why)}</span>
    <br><span class="muted small">Expected: ${esc(c.expects.measure.replaceAll('_', ' '))} better than ${esc(c.expects.before)} after ${esc(c.expects.check_after_minutes)} minutes. ${sentence(resultHtml(c))}${c.measured === undefined ? '' : ` (${esc(c.measured)})`}.</span></span></li>`;
  return `<h3>What the lead changed</h3>${keeps}<ul class="run-list">${changes.map(item).join('')}</ul>`;
}

// team: as GET /api/projects/:key/lead has it. seat: what is being changed, {was, seat}, with was null for a new one.
export function teamHtml(team, view) {
  const { seat = null } = view;
  const waits = !team.followed && team.agents.some((a) => a.cli);
  return `<div class="review-card"><div class="loop-head-row"><h2>Team</h2><span class="spacer"></span>${seat ? '' : '<button type="button" class="btn" data-lead-action="team-add">Add an agent</button>'}</div>
    <p class="muted small">The agents that the lead works with. The lead changes them itself when the team doesn’t fit the work, and you can too. A change counts at once: a new one starts within seconds, and one that you take out finishes its turn first. Nobody accepts their own work, so it needs two.</p>
    ${waits ? '<p class="small"><strong>No program runs these agents now.</strong> Start it on the computer that has them, in the folder of the project: <code>npm run lead</code></p>' : ''}
    <ul class="run-list">${team.agents.map((a) => agentHtml(a, view, team.clis)).join('')}</ul>
    ${seat && seat.was === null ? formHtml(seat, team.clis) : ''}
    ${decidedHtml(team, view)}</div>`;
}
