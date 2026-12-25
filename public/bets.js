// The bets in the Lead view: what the lead builds because it expects it to help, why, and what it turned down. lead.js shows them and
// handles the buttons. The words are an agent's, so they are shown as plain text.
import { unquoted } from './findings.js';
import { esc } from './markdown.js';

const STATES = {
  proposed: ['chip-pending', 'proposed', 'Another agent has to accept it before anything is built'],
  accepted: ['chip-waiting', 'being built', 'Another agent challenged it and agreed'],
  built: ['chip-waiting', 'built', 'Whether it helped is checked once users have it'],
  helped: ['chip-proven', 'helped', 'Another agent repeated the check it was accepted with'],
  not_enough: ['chip-pending', 'not enough', 'It helped less than expected'],
  no_help: ['chip-blocked', "didn't help", 'It is taken back by a task that is reviewed like any other'],
  cant_tell: ['chip-pending', "can't tell", 'Many of these mean that bets are too vague'],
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

const RESULT = { helped: 'It helped', not_enough: 'Not enough', no_help: "It didn't help", cant_tell: "Can't tell" };
const STAGE = { smallest: ' (its smallest version)', follow_up: ' (after its follow-up)', rest: ' (the whole of it)' };
const WAY = {
  measure: 'The measure was repeated in both versions.',
  history: "Counted in the board's records.",
  trial: 'A trial by an agent, not real use: it shows whether something is easier to do, not whether people want it.',
  none: '',
};

function resultHtml(r, { taskLink }, b, last) {
  const point = (label, p) => (p ? `<div><dt>${label}</dt><dd>${esc(p.is)}${p.how ? ` <span class="muted">${esc(p.how)}</span>` : ''}</dd></div>` : '');
  const count = (label, c) => `<div><dt>${label}, counted by the board</dt><dd>${c.count} in ${c.days} days, with ${c.submitted} pieces of work submitted</dd></div>`;
  return `<div class="loop-banner"><p class="small"><strong>${RESULT[r.result]}${STAGE[r.stage] ?? ''}.</strong> ${esc(r.why)}</p>
    ${r.after || r.counted ? `<dl class="small bet-numbers">${r.counted ? '' : `${point(r.before?.at_the_start ? 'Before, not measured again' : 'Before', r.before)}${point('After', r.after)}`}${r.counted ? `${count('Before', r.counted.before)}${count('After', r.counted.after)}` : ''}</dl>` : ''}
    ${r.outcome ? line('What the experiment showed', `${r.outcome.if}. What follows: ${r.outcome.then}`) : ''}
    ${line('What else changed', r.what_else)}
    ${r.side_effects?.length ? `<p class="small"><strong>Side effects, as findings:</strong> ${r.side_effects.map(esc).join(', ')}</p>` : ''}
    ${r.gone?.length ? line('Was worse before', r.gone.join('; ')) : ''}
    ${last && b.undo ? `<p class="small"><strong>Taken back by</strong> ${taskLink(b.undo.key)}</p>` : ''}
    <p class="muted small">${r.by === 'system' ? 'Decided by the board.' : `Checked by ${esc(r.by)}${r.built_part ? ', who built part of it: weaker, and counted apart' : ''}.`} ${r.way === 'measure' && r.before?.at_the_start ? 'Only the version with it was measured. What it was before had been written down.' : WAY[r.way]}${r.blind ? ' It was not told which version is the newer one.' : ''}</p></div>`;
}

// Asks why a bet is stopped.
export const stopFormHtml = (ref, reason) => `<form data-form="stop-bet" data-bet="${ref}"><label class="field"><span>Why? The lead reads it when it chooses again</span><input name="reason" maxlength="1000" value="${esc(reason)}" /></label>
        <p class="muted small">Its unfinished tasks go back to the backlog, and nothing more of it is merged. What is merged stays.</p>
        <div class="actions"><button type="button" class="btn" data-lead-action="bet-keep">Cancel</button><button type="submit" class="btn btn-danger">Stop the bet</button></div></form>`;

function bodyHtml(b, view) {
  const start = b.starting_point;
  const stopping = view.stopping === b.ref && view.from !== 'update'; // There the form is at the line that it was asked for from.
  return `<div class="finding-body">
    ${(b.results ?? []).map((r, i, all) => resultHtml(r, view, b, i === all.length - 1)).join('')}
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
          ? stopFormHtml(b.ref, view.reason)
          : `<div class="actions">${b.state === 'built' && !b.in_hands ? '<button type="button" class="btn" data-lead-action="bet-delivered">Users have it now</button>' : ''}<button type="button" class="btn" data-lead-action="bet-stop">Stop this bet</button></div>`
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

// "Not now" of a choice, and when it is made again.
const laterText = (l) => l && `${l.why.replace(/([^.!?…])$/, '$1.')} It chooses again once ${l.at_most_unfinished ? `at most ${l.at_most_unfinished} ${l.at_most_unfinished === 1 ? 'task is' : 'tasks are'} unfinished` : 'every task is finished'}.`;

function choiceHtml(c, { ago, fullDate, taskLink }) {
  if (!c) return '';
  const picked = [c.bets.length && c.bets.join(', '), c.fixes.length && `${c.fixes.length === 1 ? 'the fix' : 'the fixes'} ${c.fixes.map(taskLink).join(', ')}`].filter(Boolean).join(' and ');
  return `<details class="small bet-choice"><summary>The last choice: ${picked || (c.later ? 'left for later' : 'nothing')} <span class="muted">${esc(c.by)} · <time title="${fullDate(c.at)}">${ago(c.at)}</time></span></summary>
    ${line('How much, and why', c.how_much)}${line('Why nothing', c.nothing)}${line('Why not now', laterText(c.later))}${line('What would help most', c.ranking)}${line('Why no research', c.no_research)}
    ${c.not_picked.length ? `<p class="small"><strong>Not picked:</strong></p>${items(c.not_picked.map(esc))}` : ''}</details>`;
}

// How the bets went so far, and by which kind of evidence. A few results prove little, so there is no percentage.
function trackHtml({ counts, results_by_evidence: kinds }) {
  const names = { helped: 'helped', not_enough: 'not enough', no_help: "didn't help", cant_tell: "can't tell" };
  if (!Object.keys(names).some((k) => counts[k])) return '';
  const say = (c) => Object.entries(names).map(([k, name]) => `${c[k]} ${name}`).join(', ');
  const from = { research: 'Research', use: 'Using the product', code: 'The code', history: 'The history', report: 'Reports' };
  return `<details class="small bet-choice"><summary>Results so far: ${say(counts)}</summary>
    <p class="muted small">By the evidence behind them. A bet that rests on two kinds counts for both.</p>
    ${items(kinds.map((k) => `<strong>${from[k.from]}:</strong> ${say(k)}. ${esc(k.says)}.${k.trials ? ` ${k.trials} of them ${k.trials === 1 ? 'was a trial' : 'were trials'} by an agent.` : ''}${k.checked_by_builder.results ? ` <span class="muted">Counted apart, because the agent that checked had built part of it: ${say(k.checked_by_builder)}.</span>` : ''}`))}</details>`;
}

// bets: lead.bets of GET lead. view: {open (a Set of refs), stopping, reason, ago, fullDate, taskLink}
export function betsHtml(bets, view) {
  const { open, built, past } = bets;
  const list = (some) => `<ul class="findings">${some.map((b) => betHtml(b, view)).join('')}</ul>`;
  const why = bets.last_choice?.nothing ?? laterText(bets.last_choice?.later);
  const none = why ? `None right now. ${esc(why)}` : 'None right now.';
  return `<div class="review-card"><h2>Bets</h2>
    <p class="muted small">What the lead builds because it expects it to help the users in the brief. The lead decides how many it takes on at once. Another agent challenges each one first. You can stop any of them.</p>
    ${open.length ? list(open) : `<p class="muted">${none}</p>`}
    ${choiceHtml(bets.last_choice, view)}
    ${built.length ? `<h3>Built, waiting for a result</h3>${list(built)}` : ''}
    ${past.length ? `<h3>Earlier bets</h3>${list(past)}` : ''}
    ${trackHtml(bets)}</div>`;
}
