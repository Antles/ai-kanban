// The daily update as one page: a file of its own that makes no requests, is fine on a phone, and can be sent on. And the same as an email (KB-113).
import { asText, usedText } from './updates.js';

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

// ------------------------------------------------------------------ as an email

// A board on the person's own machine can't be reached from a phone. Then there are no links to it, and the email has to do without.
const isHere = (base) => !base || /^(localhost|127\.|\[?::1)/i.test(new URL(base).hostname);

// {subject, text, html}: the whole update, in both. Styles stand in each element, since some mail programs drop a <style>.
export function mailOf(update, { base = '' } = {}) {
  const at = addressOf(update.project, isHere(base) ? '' : base);
  const used = usedText(update.used);
  const how = `To stop a bet or change what the lead works from, open the Lead view of ${update.name} in AI Kanban${isHere(base) ? ', on the computer where it runs' : ''}. Nobody reads answers to this email. The lead waits for nobody. To end these emails, run npm run lead -- --email off there.`;
  const ref = (r) => (at(r) ? `<a href="${esc(at(r))}" style="color:#4a63d0">${esc(r.label)}</a>` : esc(r.label));
  const item = (i) => `<li style="margin:0;padding:9px 0 9px ${i.bad ? '10px' : '0'};${i.bad ? 'border-left:3px solid #c98a1b' : 'border-top:1px solid #8884'}">${esc(i.text)}<br><span style="font-size:13px;opacity:.7">${i.refs.filter((r) => !r.view || at(r)).map(ref).join(' &nbsp; ')}</span></li>`;
  const section = (s) => `<h2 style="font-size:16px;margin:26px 0 6px">${esc(s.title)}</h2><ul style="margin:0;padding:0;list-style:none">${s.items.map(item).join('')}${s.more ? `<li style="padding:9px 0;opacity:.7">And ${s.more} more, on the board</li>` : ''}</ul>`;
  const words = update.headline.split(/(?<=\.) /)[0].replace(` in ${update.name}`, '');
  return {
    subject: `${update.name}: ${words.length > 90 ? `${words.slice(0, 90).replace(/\s+\S*$/, '')}…` : words.replace(/\.$/, '')}`,
    text: `${update.name}, ${titleOf(update)}\n\n${asText(update, { link: at })}\n\n${how}\n`,
    html: `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"></head><body style="margin:0;padding:0"><div style="max-width:600px;margin:0 auto;padding:20px 16px;font:16px/1.5 -apple-system,'Segoe UI',Roboto,Arial,sans-serif;overflow-wrap:anywhere">
<p style="margin:0;font-size:14px;opacity:.7">${esc(update.name)}, ${esc(titleOf(update))}</p>
<h1 style="font-size:20px;line-height:1.35;margin:6px 0 0">${esc(update.headline)}</h1>
${update.sections.map(section).join('\n')}
${used ? `<p style="margin:26px 0 0;font-size:14px;opacity:.7">Used: ${esc(used)}.</p>` : ''}
<p style="margin:14px 0 0;font-size:14px;opacity:.7">${esc(how)}</p>
</div></body></html>`,
  };
}
