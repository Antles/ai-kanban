// The daily update as one page: a file of its own that makes no requests, is fine on a phone, and can be sent on. Also the email's (KB-113).
import { usedText } from './updates.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const isPage = (url) => /^https?:\/\//i.test(url);

// Where a ref leads: a web page, or a place on the board at `base`. Null without a base.
export const addressOf = (project, base) => (r) => (r.url ? (isPage(r.url) ? r.url : null) : base ? `${base}/#/${r.task ?? `${project}/${r.bet ?? r.finding ?? 'lead'}`}` : null);
export const dayText = (day) => new Date(`${day}T12:00:00Z`).toLocaleDateString('en', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
export const titleOf = (u) => (u.from ? `${dayText(u.from)} to ${dayText(u.day)}` : dayText(u.day));

export function pageHtml(update, { base = '' } = {}) {
  const at = addressOf(update.project, base);
  const refs = (item) => item.refs.map((r) => (at(r) ? `<a href="${esc(at(r))}">${esc(r.label)}</a>` : `<span>${esc(r.label)}</span>`)).join(' ');
  const itemHtml = (i) => `<li${i.bad ? ' class="bad"' : ''}>${esc(i.text)} <span class="refs">${refs(i)}</span></li>`;
  const used = usedText(update.used);
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(update.name)}: ${esc(titleOf(update))}</title>
<style>
:root{color-scheme:light dark;--bg:#fbfbfa;--ink:#1d1f23;--soft:#5e636e;--line:#dfe1e6;--link:#2f4fb8;--bad:#9a5b00}
@media (prefers-color-scheme:dark){:root{--bg:#141517;--ink:#e8e9ec;--soft:#a0a5b0;--line:#33363c;--link:#9db1ff;--bad:#e0a54a}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:17px/1.55 system-ui,sans-serif}
main{max-width:38rem;margin:0 auto;padding:2rem 1.1rem 3rem}h1{font-size:1.35rem;line-height:1.35;margin:.2rem 0 0;text-wrap:balance}
h2{font-size:1rem;margin:1.7rem 0 .4rem}p{margin:.3rem 0}ul{margin:0;padding:0;list-style:none}li{padding:.45rem 0;border-top:1px solid var(--line);overflow-wrap:anywhere}
.soft,.refs{color:var(--soft);font-size:.9rem}.bad{box-shadow:inset 3px 0 var(--bad);padding-left:.7rem}a{color:var(--link);display:inline-block;padding:.1rem .15rem}
</style></head><body><main>
<p class="soft">${esc(update.name)} · ${esc(titleOf(update))}${update.so_far ? ', so far' : ''}</p>
<h1>${esc(update.headline)}</h1>
${update.sections.map((s) => `<h2>${esc(s.title)}</h2><ul>${s.items.map(itemHtml).join('')}${s.more ? `<li class="soft">And ${s.more} more, on the board</li>` : ''}</ul>`).join('\n')}
${used ? `<p class="soft" style="margin-top:1.7rem">Used: ${esc(used)}.</p>` : ''}
<p class="soft">To stop a bet or change what the lead works from, open the Lead view on your board${base ? `: <a href="${esc(`${base}/#/${update.project}/lead`)}">${esc(update.project)}</a>` : ''}. The lead waits for nobody.</p>
</main></body></html>`;
}
