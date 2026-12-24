// The findings in the Lead view: what was seen that may matter to users, and where. lead.js shows them and handles the buttons.
// Titles and quotes can be a stranger's words from a web page, so they are shown as plain text, never as Markdown.
import { esc, markdown } from './markdown.js';
import { menuButton } from './menu.js';

const KIND_NAMES = { research: 'research', use: 'using it', code: 'the code', history: 'the history', report: 'a report' };
const STATES = {
  new: ['chip-pending', 'not checked', 'No other agent has looked at it yet'],
  holds: ['chip-proven', 'holds', 'Another agent checked it'],
  partly: ['chip-waiting', 'holds partly', 'Another agent checked it, and it holds in a narrower form'],
  wrong: ['chip-blocked', 'wrong', 'It is kept so that nobody finds it again'],
  dismissed: ['chip-pending', 'put away', 'It comes back when something new is seen of it'],
};
export const FILTERS = [
  { value: 'open', label: 'Open' },
  { value: 'new', label: 'Not checked' },
  { value: 'holds', label: 'Holds' },
  { value: 'partly', label: 'Holds partly' },
  { value: 'wrong', label: 'Wrong' },
  { value: 'dismissed', label: 'Put away' },
  { value: 'all', label: 'All' },
];

// The board quotes outside text for agents. On the page a frame does that.
export const unquoted = (text) => String(text ?? '').replace(/^> ?/gm, '');
const words = (text, outside) => (outside ? `<blockquote class="outside-text">${esc(unquoted(text))}</blockquote>` : `<div class="markdown">${markdown(text)}</div>`);

// What somebody typed as the place where they saw it: an address, a task, a file or a command.
export function placeOf(text) {
  const s = text.trim();
  if (/^https?:\/\//i.test(s)) return { url: s };
  if (/^[A-Z][A-Z0-9]{1,9}-\d+$/i.test(s)) return { task: s.toUpperCase() };
  return /^[^\s]*[^\s/][./][^\s]*$/.test(s) ? { file: s } : { command: s };
}

// The board counts some findings itself, by a fixed rule.
const who = (name) => (name === 'system' ? 'the board' : esc(name));

function placeHtml(s, taskLink) {
  if (s.url) return `<a href="${esc(s.url)}" target="_blank" rel="noopener noreferrer nofollow">${esc(s.url.replace(/^https?:\/\//, ''))}</a>`;
  if (s.task) return taskLink(s.task);
  if (s.run) return `the loop of ${esc(s.run)}`;
  return `<code>${esc(s.file ?? s.command)}</code>${s.commit ? ` at <code>${esc(s.commit.slice(0, 7))}</code>` : ''}`;
}

function sightingHtml(s, { ago, fullDate, taskLink }) {
  return `<li><div class="small sighting-place">${placeHtml(s, taskLink)}<span class="muted">${s.event ? '' : `${esc(s.by)} · `}<time title="${fullDate(s.at)}">${ago(s.at)}</time></span></div>
    ${s.outside ? words(s.quote, true) : `<pre class="sighting-quote">${esc(s.quote)}</pre>`}</li>`;
}

function findingHtml(f, view) {
  const [cls, label, title] = STATES[f.state];
  const open = view.open.has(f.ref);
  const { checked: c, dismissed: d } = f;
  const outside = Boolean(f.outside);
  const putAway = view.dismissing === f.ref;
  return `<li class="finding" data-finding="${f.ref}">
    <button type="button" class="finding-head" data-finding-toggle aria-expanded="${open}">
      <span class="muted small">${f.ref}</span><span class="lesson-text">${esc(unquoted(f.title))}</span>
      ${outside ? '<span class="chip-outside" title="These words come from web pages or users">from outside</span>' : ''}<span class="${cls}" title="${title}">${label}</span>
      <span class="muted small">${f.seen > 1 ? `seen ${f.seen} times · ` : ''}<time title="${fullDateOf(f, view)}">${view.ago(f.last_seen)}</time></span></button>
    ${
      !open
        ? ''
        : `<div class="finding-body">
      ${words(f.claim, outside)}
      ${f.affects ? `<p class="small"><strong>Matters to:</strong> ${esc(unquoted(f.affects))}</p>` : ''}
      ${c?.narrower ? `<p class="small"><strong>Holds only as:</strong> ${esc(unquoted(c.narrower))}</p>` : ''}
      ${c ? `<p class="small"><strong>${who(c.by)} checked it${c.back_at ? ' before it came back' : ''}: ${STATES[c.verdict][1]}.</strong> ${esc(unquoted(c.found))}</p>` : ''}
      ${c?.here || f.here_today ? `<p class="small"><strong>In the product today:</strong> ${esc(unquoted(c?.here ?? f.here_today))}</p>` : ''}
      ${f.not_compared ? '<p class="muted small">Nobody has compared this with the code yet. Whoever chooses it has to.</p>' : ''}
      ${d ? `<p class="small"><strong>${esc(d.by)} put it away${d.back_at ? ' before it came back' : ''}:</strong> ${esc(unquoted(d.reason))}</p>` : ''}
      ${f.task ? `<p class="small">On the board as ${view.taskLink(f.task.key)}</p>` : ''}
      <p class="muted small">Found by ${who(f.by)} from ${KIND_NAMES[f.kind]}</p>
      <ul class="sightings">${f.sightings.map((s) => sightingHtml(s, view)).join('')}</ul>
      ${f.seen > f.sightings.length ? `<p class="muted small">and ${f.seen - f.sightings.length} more</p>` : ''}
      ${
        putAway
          ? `<form data-form="dismiss" data-finding="${f.ref}"><label class="field"><span>Why does it lead to nothing?</span><input name="reason" maxlength="1000" required value="${esc(view.reason)}" /></label>
        <div class="actions"><button type="button" class="btn" data-lead-action="keep">Cancel</button><button type="submit" class="btn btn-primary">Put away</button></div></form>`
          : `<div class="actions">${
              f.same_as ? '' : ['dismissed', 'wrong'].includes(f.state) ? '<button type="button" class="btn" data-lead-action="bring-back">Bring back</button>' : '<button type="button" class="btn" data-lead-action="dismiss">Put away</button>'
            }</div>`
      }</div>`
    }</li>`;
}
const fullDateOf = (f, { fullDate }) => (f.last_seen ? fullDate(f.last_seen) : '');

function addHtml({ adding }) {
  if (!adding) return '';
  const value = (name) => esc(adding[name] ?? '');
  return `<form data-form="finding" class="finding-form">
    <label class="field"><span>What did you see?</span><input name="title" maxlength="200" required value="${value('title')}" /></label>
    <label class="field"><span>Tell more</span><textarea name="claim" rows="3" maxlength="2000" required>${value('claim')}</textarea></label>
    <label class="field"><span>Where?</span><input name="where" maxlength="500" required value="${value('where')}" placeholder="An address, a task, a file or a command" spellcheck="false" /></label>
    <label class="field"><span>What is there that shows it?</span><textarea name="quote" rows="2" maxlength="2000" required>${value('quote')}</textarea></label>
    <div class="actions"><button type="button" class="btn" data-lead-action="add-cancel">Cancel</button><button type="submit" class="btn btn-primary">Add</button></div></form>`;
}

// data: the answer of GET findings. view: {filter, onFilter, open (a Set of refs), dismissing, reason, adding, ago, fullDate, taskLink}
export function findingsHtml(data, view) {
  const label = FILTERS.find((o) => o.value === view.filter).label.toLowerCase();
  const { counts } = data;
  const any = Object.values(counts).some(Boolean);
  const options = FILTERS.map((o) => ({ ...o, count: { open: counts.new + counts.holds + counts.partly, all: Object.values(counts).reduce((a, b) => a + b, 0) }[o.value] ?? counts[o.value] }));
  const none = any ? `None that are ${label}.` : 'Nothing yet.';
  return `<div class="review-card"><div class="loop-head-row"><h2>What was found</h2><span class="spacer"></span>
      ${any ? menuButton('findings-filter', { label: 'Show', options, value: view.filter, variant: 'compact', onChange: view.onFilter }) : ''}
      <button type="button" class="btn" data-lead-action="history" title="Look for trouble that keeps coming back in what the board has recorded">Read the history</button>
      ${view.adding ? '' : '<button type="button" class="btn" data-lead-action="add">Add</button>'}</div>
    <p class="muted small">Things seen that may matter to users, each with where it was seen. Another agent checks them before anything is built on them. Most lead to nothing.</p>
    ${addHtml(view)}
    ${data.findings.length ? `<ul class="findings">${data.findings.map((f) => findingHtml(f, view)).join('')}</ul>` : `<p class="muted">${none}</p>`}
    ${data.total > data.findings.length ? `<p class="muted small">The ${data.findings.length} seen last, of ${data.total}.</p>` : ''}</div>`;
}
