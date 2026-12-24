// The bets in the Lead view: what the lead builds because it expects it to help, why, and what it turned down. lead.js shows them and
// handles the buttons. The words are an agent's, so they are shown as plain text.
import { unquoted } from './findings.js';
import { esc } from './markdown.js';

const STATES = {
  proposed: ['chip-pending', 'proposed', 'Another agent has to accept it before anything is built'],
  accepted: ['chip-waiting', 'being built', 'Another agent challenged it and agreed'],
  built: ['chip-waiting', 'built', 'Whether it helped is checked once users have it'],
  helped: ['chip-proven', 'helped', 'The check after building said so'],
  not_enough: ['chip-pending', 'not enough', 'It helped less than expected'],
  no_help: ['chip-blocked', "didn't help", 'The check after building said so'],
  cant_tell: ['chip-pending', "can't tell", 'The check after building could not say'],
  stopped: ['chip-blocked', 'stopped', 'Work on it ended before it was built'],
  dropped: ['chip-pending', 'dropped', 'It was given up before anything was built'],
};
const ANSWERS = { carried: 'Does the evidence carry it?', smaller: 'Would a smaller version do?', exists: 'Is it there already?', only_copies: 'Does it only copy a competitor?' };
const line = (label, words) => (words ? `<p class="small"><strong>${label}:</strong> ${esc(unquoted(words))}</p>` : '');
const items = (list) => `<ul>${list.map((x) => `<li>${x}</li>`).join('')}</ul>`;

function challengeHtml(c) {
  if (!c) return '';
  const verdict = { accept: 'accepted it', change: 'sent it back', drop: 'dropped it' }[c.verdict];
  return `<div class="loop-banner"><p class="small"><strong>${esc(c.by)} challenged it and ${verdict}:</strong> ${esc(c.reason)}</p>
    <ul class="small bet-list">${Object.entries(ANSWERS)
      .filter(([key]) => c.questions?.[key])
      .map(([key, ask]) => `<li>${ask} ${c.questions[key].answer === 'yes' ? 'Yes' : 'No'}. <span class="muted">${esc(c.questions[key].why)}</span></li>`)
      .join('')}</ul>
    ${line('Turned down too quickly', c.overlooked)}</div>`;
}

function bodyHtml(b, view) {
  const start = b.starting_point;
  const stopping = view.stopping === b.ref;
  return `<div class="finding-body">
    ${line('Helps', b.helps)}
    ${line('Should change', b.expected)}
    ${b.evidence.length ? `<div class="small"><strong>Rests on:</strong>${items(b.evidence.map((e) => `${e.finding}: ${esc(unquoted(e.title))}${e.here ? ` <span class="muted">In this product today: ${esc(e.here)}</span>` : ''}`))}</div>` : ''}
    ${line('How we see it', b.measure)}
    ${start ? line('Today', start.is) : ''}
    ${line('Smallest version, built first', b.smallest)}
    ${b.outcomes ? `<div class="small"><strong>What follows:</strong>${items(b.outcomes.map((o) => `${esc(o.if)}: ${esc(o.then)}`))}</div>` : ''}
    ${line('We stop when', b.gives_up_when)}
    ${line('A competitor has it, and', b.competitor)}
    ${challengeHtml(b.challenge)}
    ${b.not_picked?.length ? `<details class="small"><summary>Considered and not picked</summary>${items(b.not_picked.map(esc))}</details>` : ''}
    ${
      !['proposed', 'accepted', 'built'].includes(b.state)
        ? ''
        : stopping
          ? `<form data-form="stop-bet" data-bet="${b.ref}"><label class="field"><span>Why? The lead reads it when it chooses again</span><input name="reason" maxlength="1000" value="${esc(view.reason)}" /></label>
        <p class="muted small">Its unfinished tasks go back to the backlog, and nothing more of it is merged. What is merged stays.</p>
        <div class="actions"><button type="button" class="btn" data-lead-action="bet-keep">Cancel</button><button type="submit" class="btn btn-danger">Stop the bet</button></div></form>`
          : '<div class="actions"><button type="button" class="btn" data-lead-action="bet-stop">Stop this bet</button></div>'
    }</div>`;
}

function betHtml(b, view) {
  const [cls, label, title] = STATES[b.state];
  const open = view.open.has(b.ref);
  return `<li class="finding" data-bet="${b.ref}">
    <button type="button" class="finding-head" data-bet-toggle aria-expanded="${open}">
      <span class="muted small">${b.ref}</span><span class="lesson-text">${esc(b.title)}</span>
      ${b.kind === 'experiment' ? '<span class="chip-pending" title="Nobody knows yet whether it works">experiment</span>' : ''}${b.big ? '<span class="chip-rework" title="Only its smallest version is built until that has helped">big</span>' : ''}<span class="${cls}" title="${title}">${label}</span></button>
    ${b.now ? `<p class="muted small">${esc(b.now)}${b.epic ? ` ${view.taskLink(b.epic)}` : ''}</p>` : ''}
    ${open ? bodyHtml(b, view) : ''}</li>`;
}

function choiceHtml(c, { ago, fullDate, taskLink }) {
  if (!c) return '';
  const picked = [c.bets.length && c.bets.join(', '), c.fixes.length && `${c.fixes.length === 1 ? 'the fix' : 'the fixes'} ${c.fixes.map(taskLink).join(', ')}`].filter(Boolean).join(' and ');
  return `<details class="small bet-choice"><summary>The last choice: ${picked || 'nothing'} <span class="muted">${esc(c.by)} · <time title="${fullDate(c.at)}">${ago(c.at)}</time></span></summary>
    ${line('Why nothing', c.nothing)}${line('What would help most', c.ranking)}${line('Why no research', c.no_research)}
    ${c.not_picked.length ? `<p class="small"><strong>Not picked:</strong></p>${items(c.not_picked.map(esc))}` : ''}</details>`;
}

// bets: lead.bets of GET lead. view: {open (a Set of refs), stopping, reason, ago, fullDate, taskLink}
export function betsHtml(bets, view) {
  const { open, past } = bets;
  const none = bets.last_choice?.nothing ? `None right now. ${esc(bets.last_choice.nothing)}` : 'None right now.';
  return `<div class="review-card"><h2>Bets</h2>
    <p class="muted small">What the lead builds because it expects it to help the users in the brief. Another agent challenges each one first. At most ${bets.most_open} are open at a time. You can stop any of them.</p>
    ${open.length ? `<ul class="findings">${open.map((b) => betHtml(b, view)).join('')}</ul>` : `<p class="muted">${none}</p>`}
    ${choiceHtml(bets.last_choice, view)}
    ${past.length ? `<h3>Earlier bets</h3><ul class="findings">${past.map((b) => betHtml(b, view)).join('')}</ul>` : ''}</div>`;
}
