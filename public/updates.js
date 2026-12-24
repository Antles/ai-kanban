// The daily update at the top of the Lead view: a day, or all the days up to it. The same words as on its page (src/update-page.js).
import { stopFormHtml } from './bets.js';
import { esc } from './markdown.js';
import { menuButton } from './menu.js';

const dayText = (day, options = { weekday: 'long', day: 'numeric', month: 'long' }) => new Date(`${day}T12:00:00Z`).toLocaleDateString([], { ...options, timeZone: 'UTC' });
// The time zone of whoever is looking.
export const hereZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || '';
const back = (day, days) => new Date(Date.parse(`${day}T12:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
const count = (n) => Intl.NumberFormat([], { notation: 'compact', maximumFractionDigits: 1 }).format(n);

// What can be picked: {value, label}. "2026-12-18..2026-12-24" is a stretch.
export function periods(days) {
  if (!days.length) return [];
  const [{ day: last }] = days;
  const first = days.at(-1).day;
  const stretch = [7, 30].map((n) => ({ from: back(last, n - 1), label: `The last ${n} days` })).filter((s, i) => first < last && (i === 0 || first < back(last, 6)));
  return [...stretch.map((s) => ({ value: `${s.from}..${last}`, label: s.label, hint: 'On one page' })), ...days.map((d) => ({ value: d.day, label: dayText(d.day), hint: d.so_far ? 'So far' : d.headline.split(' in ')[0] }))];
}

export const addressOf = (picked) => {
  const [from, to] = picked.split('..');
  return to ? `${to}?from=${from}` : from;
};

const refHtml = (r, { taskLink }) => {
  if (r.task) return taskLink(r.task);
  if (r.url) return /^https?:\/\//i.test(r.url) ? `<a href="${esc(r.url)}" target="_blank" rel="noopener noreferrer">${esc(r.label)}</a>` : esc(r.label);
  const ref = r.bet ?? r.finding;
  return ref ? `<button type="button" class="link-btn" data-update-ref="${esc(ref)}">${esc(ref)}</button>` : '';
};

function itemHtml(item, view) {
  const bet = item.stop;
  const stopping = bet && view.bets?.stopping === bet && view.bets.from === 'update';
  return `<li class="${item.bad ? 'update-bad' : ''}"${bet ? ` data-bet="${esc(bet)}"` : ''}><span>${esc(item.text)}</span>
    <span class="update-refs small">${item.refs.map((r) => refHtml(r, view)).filter(Boolean).join(' ')}${bet && !stopping ? ` <button type="button" class="btn btn-ghost" data-lead-action="bet-stop" data-from="update">Stop this bet</button>` : ''}</span>
    ${stopping ? stopFormHtml(bet, view.bets.reason) : ''}</li>`;
}

// Whether it goes out by email, and if that fails, why.
function mailHtml(mail, view) {
  const sent = mail.sent && `The last one, about ${esc(dayText(mail.sent.day))}, went out <span title="${esc(view.fullDate(mail.sent.at))}">${esc(view.ago(mail.sent.at))}</span>`;
  if (!mail.problem) return `<p class="muted small">Sent by email each day at ${esc(mail.at)}.${sent ? ` ${sent}.` : ''}${mail.sent?.unsure ? ` ${esc(mail.sent.unsure)}, so it may not have arrived.` : ''}</p>`;
  return `<p class="small"><strong>The email couldn’t be sent.</strong> ${esc(mail.problem.said)}. It is tried again.${mail.problem.fix ? ` To put it right: ${esc(mail.problem.fix)}.` : ''}</p>`;
}

// updates: {shown, days, picked, emails}, or nothing when the lead never ran.
export function updateHtml({ shown, days, picked, emails = [] }, view) {
  if (!shown) return '';
  const options = periods(days);
  const value = picked ?? shown.day;
  const { minutes, tokens, cost_usd: cost } = shown.used;
  const used = [minutes && `${minutes} minutes of agents' work`, tokens && `${count(tokens)} tokens`, cost && `$${cost.toFixed(2)}, as the agents report it`].filter(Boolean);
  const [path, query] = addressOf(value).split('?');
  return `<div class="review-card update">
    <div class="loop-head-row"><p class="muted small">${shown.from ? `${esc(dayText(shown.from))} to ${esc(dayText(shown.day))}` : `${esc(dayText(shown.day))}${shown.so_far ? ', so far' : ''}`}</p><span class="spacer"></span>
      ${options.length > 1 ? menuButton('update-day', { label: 'Day', options, value, variant: 'compact', onChange: view.onUpdate }) : ''}
      <a class="small" href="/api/projects/${esc(shown.project)}/updates/${esc(path)}/page.html?download=1${query ? `&amp;${esc(query)}` : ''}" download>Save</a></div>
    <h2>${esc(shown.headline)}</h2>
    ${shown.sections.map((s) => `<h3>${esc(s.title)}</h3><ul class="update-list">${s.items.map((i) => itemHtml(i, view)).join('')}${s.more ? `<li class="muted small">And ${s.more} more, on the board</li>` : ''}</ul>`).join('')}
    ${used.length ? `<p class="muted small">Used: ${used.join(', ')}.</p>` : ''}
    ${emails.map((mail) => mailHtml(mail, view)).join('')}</div>`;
}
