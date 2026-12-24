// The daily update of the lead (KB-103): what is in it, how long it gets, and that big bets are named in one before they grow.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { leadHtml } from '../public/lead.js';
import { MAX_WORDS, MAX_WORDS_LONG, dayOf, wordsToRead } from '../src/updates.js';
import { buildTextPrompt, parseReply } from '../scripts/text-protocol.js';
import { pageHtml } from '../src/update-page.js';
import { startServer } from './helpers.js';

let s;
let n = 0;
before(async () => {
  s = await startServer();
});
after(() => s.close());

const HOUR = 3_600_000;
const TODAY = () => dayOf(Date.now());
const sql = (q, ...args) => s.app.kanban.q(q).run(...args);
const idOf = (key) => s.app.kanban.projectRow(key).id;
const post = (at, body, agent) => s.call('POST', at, body, agent);
const ok = async (promise) => {
  const res = await promise;
  assert.ok(res.status < 300, `${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
};
const next = async (key, agent) => ok(post(`/api/projects/${key}/loop/next`, { agent, isolated: true }, agent));
const answer = (turn, agent, body) => ok(post(`/api/lead/turns/${turn.lead_turn.id}/answer`, { answer: body }, agent));
const update = async (key, day = 'latest', query = '') => ok(s.call('GET', `/api/projects/${key}/updates/${day}${query}`));
const section = (u, id) => u.sections.find((x) => x.id === id)?.items ?? [];
const midnight = () => s.app.kanban.updates.tick(Date.now() + 24 * HOUR);

async function lead(settings = {}, brief = {}) {
  const key = `UP${++n}`;
  await ok(s.director('POST', '/api/projects', { key, name: 'Water log', hands_off: true, checks: [{ name: 'test', command: 'true', required: true }], ...settings }));
  await ok(s.director('PATCH', `/api/projects/${key}/brief`, { users: 'People who drink too little', value: 'Logging takes a second', ...brief }));
  await ok(s.director('POST', `/api/projects/${key}/loop/start`, { mode: 'lead', participants: [{ agent: 'ann', roles: ['plan', 'implement'] }, { agent: 'bob', roles: ['review'] }], config: { look_turns: 0 } }));
  await next(key, 'bob');
  return key;
}
async function finding(key, title, { kind = 'research', state = 'holds', where = { url: 'https://example.com/a?b=1' }, claim = 'They say so' } = {}) {
  const { finding: f } = await ok(s.director('POST', `/api/projects/${key}/findings`, { kind, title, claim, quote: `Words ${n++}`, ...where }));
  await ok(s.director('PATCH', `/api/projects/${key}/findings/${f.ref}`, { state, reason: 'Looked', ...(state === 'partly' && { narrower: `Only in part: ${title}` }) }));
  return f.ref;
}
const GOOD = Object.fromEntries(['carried', 'smaller', 'exists', 'only_copies'].map((q) => [q, { answer: q === 'carried' ? 'yes' : 'no', why: 'I looked' }]));
async function bet(key, title, extra = {}) {
  const ref = await finding(key, `Why ${title}`);
  const { bets } = await answer(await next(key, 'ann'), 'ann', { ranking: 'Trust', not_picked: ['Speed: nobody asked'], no_research: 'None', bets: [{ title, kind: 'change', helps: 'People who mistype. More words.', evidence: [{ finding: ref, here: 'Nothing' }], expected: 'It takes one command', measure: 'Count the commands', measured_in: 'product', check_after_days: 0, gives_up_when: 'Nobody uses it', turns: 5, ...extra }] });
  await answer(await next(key, 'bob'), 'bob', { verdict: 'accept', reason: 'It carries', questions: GOOD, starting_point: { is: '26 commands', how: 'counted' } });
  return { ref: bets[0], epic: (await ok(s.call('GET', `/api/projects/${key}/bets/${bets[0]}`))).epic, finding: ref };
}
async function done(key, title, { epic, handoff = {}, agent = 'ann' } = {}) {
  const t = await ok(post('/api/tasks', { project: key, title, epic, status: 'todo' }, agent));
  await ok(s.director('POST', `/api/tasks/${t.key}/move`, { status: 'done' }));
  sql('UPDATE tasks SET handoff = ? WHERE project_id = ? AND number = ?', JSON.stringify({ submitted_by: agent, commit: 'abc', ...handoff }), idOf(key), t.number);
  return t.key;
}
const check = async (key, result, extra = {}) => answer(await next(key, 'bob'), 'bob', { before: { is: '26 commands', how: 'counted' }, after: { is: result === 'helped' ? '2 commands' : '26 commands', how: 'counted' }, result, why: 'I counted them again', what_else: 'Looked at the start', side_effects: [], ...extra });

test('a day opens with what changed, and shows what did not help as plainly as what did, each with where it comes from', async () => {
  const key = await lead();
  const good = await bet(key, 'Take back a glass');
  const one = await done(key, 'Add undo', { epic: good.epic, handoff: { untested: 'An empty file.' } });
  await next(key, 'ann');
  await check(key, 'helped');
  const bad = await bet(key, 'Remind them at noon');
  await done(key, 'Add a reminder', { epic: bad.epic });
  await next(key, 'ann');
  await check(key, 'no_help');
  const plain = await done(key, 'Read the docs', { handoff: { no_code: true } });

  const u = await update(key);
  assert.equal(u.so_far, true);
  assert.equal(u.day, TODAY());
  assert.equal(u.headline, "2 changes in Water log are finished, and your users have them. Of what was built, 1 bet helped, 1 bet didn't help.");
  const [not, helped] = section(u, 'changed');
  assert.equal(helped.text, 'Take back a glass. It helped. Before: 26 commands. After: 2 commands.');
  assert.deepEqual(helped.refs, [{ label: 'B-001', bet: 'B-001' }, { label: one, task: one }]);
  assert.ok(section(u, 'changed').some((i) => i.text === 'Read the docs. It changed no code.' && i.refs[0].task === plain));
  assert.equal(not.text, "Remind them at noon. It didn't help. Before: 26 commands. After: 26 commands. It is being taken back.");
  assert.deepEqual([not.bad, helped.bad], [true, undefined]);
  assert.deepEqual(section(u, 'untested'), [{ text: 'An empty file.', refs: [{ label: one, task: one }] }]);
  const [learned] = section(u, 'learned');
  assert.equal(learned.text, '“Why Take back a glass” (checked, and it holds)', 'words from the web are shown as somebody else’s');
  assert.deepEqual(learned.refs.at(-1), { label: 'example.com', url: 'https://example.com/a?b=1' });
  for (const x of u.sections) for (const i of x.items) assert.ok(i.refs.length, `${x.id}: ${i.text}`);
  assert.deepEqual(u.sections.map((x) => x.id), ['changed', 'learned', 'next', 'untested']);
});

test('a day on which nothing changed says so, and why, and does not pad', async () => {
  const key = await lead();
  s.app.kanban.rests.rest(s.app.kanban.projectRow(key), { note: 'Nothing was worth building: all is well', cycle: 1 }, new Date().toISOString());
  const u = await update(key);
  assert.equal(u.headline, 'Nothing changed in Water log on this day.');
  assert.deepEqual(u.sections.map((x) => x.id), ['next']);
  assert.match(section(u, 'next')[0].text, /Resting until .* Nothing was worth building: all is well/);
  assert.ok(wordsToRead(u) < 50);
});

test('it takes about a minute to read, however much there is, and never hides a big bet or what needs a person', async () => {
  const key = await lead({}, { in_hands_when: 'delivered' });
  const long = 'which is a long story that goes on and on for as long as anybody lets it, with every detail that nobody asked for'.repeat(2);
  const big = await bet(key, `A calendar of everything ${long}`.slice(0, 190), { big: true, smallest: 'One month' });
  for (let i = 0; i < 25; i++) await done(key, `Change ${i} ${long}`.slice(0, 190), { handoff: { untested: `Not ${i}: ${long}` } });
  for (let i = 0; i < 8; i++) await finding(key, `Finding ${i} ${long}`.slice(0, 190), { state: i % 2 ? 'holds' : 'wrong' });
  for (let i = 0; i < 6; i++) await ok(post('/api/tasks', { project: key, title: `Later ${i} ${long}`.slice(0, 190), status: 'todo' }, 'ann'));
  await ok(post(`/api/projects/${key}/loop/resting`, { until: new Date(Date.now() + HOUR).toISOString(), why: 'signed_out', reason: 'x', fix: 'run ann and sign in' }, 'ann'));
  const u = await update(key);
  const words = wordsToRead(u);
  assert.ok(words <= MAX_WORDS && words > 100, `${words} words`);
  assert.match(section(u, 'needs')[0].text, /ann can't work now, because it is signed out\. To put that right: run ann and sign in\./);
  assert.equal(u.sections[0].id, 'needs', 'it comes before everything else');
  assert.equal(section(u, 'next')[0].stop, big.ref);
  assert.match(section(u, 'next')[0].text, /^Something big: A calendar.*unless you stop it/);
  const changed = u.sections.find((x) => x.id === 'changed');
  assert.equal(changed.items.length + changed.more, 25, 'and says how much more there is');
  const learned = u.sections.find((x) => x.id === 'learned');
  assert.equal(learned.items.length + learned.more, 9);
  const week = await update(key, TODAY(), `?from=${dayOf(Date.now() - 6 * 24 * HOUR)}`);
  assert.ok(wordsToRead(week) <= MAX_WORDS_LONG);
  assert.ok(week.sections.find((x) => x.id === 'changed').items.length >= changed.items.length);
});

test('a result of work from an earlier day has its own place, and a trial says why instead of numbers', async () => {
  const key = await lead();
  const b = await bet(key, 'Take back a glass');
  const t = await done(key, 'Add undo', { epic: b.epic });
  await next(key, 'ann');
  sql("UPDATE tasks SET completed_at = ? WHERE project_id = ? AND number = ?", new Date(Date.now() - 48 * HOUR).toISOString(), idOf(key), Number(t.split('-')[1]));
  await check(key, 'cant_tell', { after: undefined, why: 'The script is gone. It was deleted in the spring' });
  const u = await update(key);
  assert.equal(u.headline, 'Nothing changed in Water log on this day. Of what was built, for 1 bet nobody can tell.');
  assert.deepEqual(section(u, 'results'), [{ text: 'Take back a glass. Nobody can tell whether it helped. The script is gone.', refs: [{ label: 'B-001', bet: 'B-001' }], bad: true }]);
});

test('an ordinary day is told in whole sentences, and a big bet says who it is for and what happens next', async () => {
  const key = await lead();
  const a = await bet(key, 'Take back the last glass with one command, also when it was logged yesterday');
  await done(key, 'Add an undo command', { epic: a.epic, handoff: { untested: 'Two people who log into the same file at once.' } });
  await next(key, 'ann');
  await check(key, 'helped');
  const b = await bet(key, 'A calendar that shows which days were too dry, and which hours', { big: true, smallest: 'One month' });
  for (const title of ['Read how other tools store dates', 'Say in the help that undo exists', 'Speed up the start']) await done(key, title);
  assert.doesNotMatch(JSON.stringify(await update(key)), /…/);
  assert.equal(section(await update(key), 'next')[0].text, 'Something big: A calendar that shows which days were too dry, and which hours. For: People who mistype. Its smallest version comes first. If that helps, the rest follows, unless you stop it.');
  await done(key, 'One month', { epic: b.epic });
  await next(key, 'ann');
  await check(key, 'helped');
  assert.match(section(await update(key), 'next')[0].text, /Its smallest version helped\. The rest is built next, unless you stop it\.$/);
  // Until that is out, other work goes on, and the bet keeps its place among the three.
  await finding(key, 'Something else that people miss');
  const choose = await next(key, 'ann');
  assert.equal(choose.action, 'choose');
  assert.match(choose.guidance, /There is room for 2 bets/);
  await answer(choose, 'ann', { ranking: 'Nothing now', bets: [], nothing: 'Too little shows it', not_picked: ['Something else: too little shows it'], no_research: 'None' });
  midnight();
  assert.equal((await next(key, 'ann')).why, 'bet', 'one update has said so');
});

test('a day on which no agent could work has an update too, though nobody asked for work', async () => {
  const key = await lead();
  for (const agent of ['ann', 'bob']) await ok(post(`/api/projects/${key}/loop/resting`, { agent, until: new Date(Date.now() + 100 * HOUR).toISOString(), reason: 'usage limit' }, agent));
  midnight();
  const { days } = await ok(s.call('GET', `/api/projects/${key}/updates`));
  assert.equal(days.length, 2);
});

test('there is one update for each day on which the lead ran, and one that is over stays as it was', async () => {
  const key = await lead();
  await done(key, 'First');
  midnight();
  const was = await update(key, TODAY());
  assert.ok(was.made_at && !was.so_far);
  await done(key, 'Too late for that day');
  assert.deepEqual(await update(key, TODAY()), was);
  const { days } = await ok(s.call('GET', `/api/projects/${key}/updates`));
  assert.deepEqual(days, [{ day: TODAY(), headline: was.headline }]);
  midnight();
  await next(key, 'bob');
  assert.equal((await ok(s.call('GET', `/api/projects/${key}/updates`))).days.length, 1, 'and never two for one day');

  // Nobody has an agent running for some days: no update for those, and none is made up.
  for (const d of [2, 3, 4]) s.app.kanban.updates.tick(Date.now() + d * 24 * HOUR);
  assert.equal((await ok(s.call('GET', `/api/projects/${key}/updates`))).days.length, 1);
  assert.match((await s.call('GET', `/api/projects/${key}/updates/2020-01-01`)).body.error, /didn't run on 2020-01-01/);
  for (const bad of ['yesterday', '2026-02-31', '2026-1-1']) assert.equal((await s.call('GET', `/api/projects/${key}/updates/${bad}`)).status, 400, bad);
  assert.equal((await s.call('GET', `/api/projects/${key}/updates/${TODAY()}?from=2099-01-01`)).status, 400);

  await ok(s.director('POST', '/api/projects', { key: 'NOLEAD', name: 'x', hands_off: true }));
  assert.match((await s.call('GET', '/api/projects/NOLEAD/updates/latest')).body.error, /has no update yet/);
});

test('what went wrong is said: work given up, turns that came to nothing, no internet, and standing still', async () => {
  const key = await lead();
  const t = await ok(post('/api/tasks', { project: key, title: 'Sync with a watch', status: 'todo' }, 'ann'));
  const id = idOf(key);
  const at = new Date(Date.now() - 1000).toISOString();
  const day = new Date(`${TODAY()}T00:00:00`).toISOString();
  sql("UPDATE tasks SET status = 'backlog', shelved = 1 WHERE project_id = ? AND number = ?", id, t.number);
  sql("INSERT INTO activity (project_id, task_id, task_key, actor, action, detail, created_at) SELECT project_id, id, ?, 'system', 'shelved', '{}', ? FROM tasks WHERE project_id = ? AND number = ?", t.key, at, id, t.number);
  sql("INSERT INTO activity (project_id, actor, action, detail, created_at) VALUES (?, 'ann', 'research_skipped', '{}', ?)", id, at);
  sql("INSERT INTO lead_turns (project_id, kind, question, about, agent, status, note, started_at, seen_at, ended_at) VALUES (?, 'look', 'q', '{}', 'ann', 'failed', 'it gave no JSON block', ?, ?, ?)", id, at, at, at);
  sql("INSERT INTO lead_rests (project_id, why, note, started_at, until, ended_at) VALUES (?, 'usage', 'Every agent is out of usage', ?, ?, ?)", id, new Date(Date.parse(day) - 5 * HOUR).toISOString(), at, new Date(Math.min(Date.parse(day) + 30 * 60_000, Date.now())).toISOString());
  const wrong = section(await update(key), 'wrong').map((i) => i.text).join(' | ');
  assert.match(wrong, /Given up after several tries: Sync with a watch\./);
  assert.match(wrong, /1 turn of the lead's own came to nothing\. The last: it gave no JSON block\./);
  assert.match(wrong, /No page opened when it wanted to look on the web/);
  assert.match(wrong, /It stood still for (30|[12]?\d) min, because no agent could work/, 'only the part of it that was on this day');
});

test('the page is one file without requests, holds words from outside as words, and links to the board and to web pages only', async () => {
  const key = await lead();
  await finding(key, '<img src=x onerror=alert(1)> is "bad"', { where: { url: 'https://example.com/x"><script>' } });
  await done(key, '<script>alert(2)</script>');
  const res = await fetch(`${s.base}/api/projects/${key}/updates/latest/page.html?download=1`);
  const html = await res.text();
  assert.match(res.headers.get('content-security-policy'), /default-src 'none'.*sandbox/);
  assert.match(res.headers.get('content-disposition'), new RegExp(`attachment; filename="${key}-${TODAY()}\\.html"`));
  assert.doesNotMatch(html, /<(script|img|link|iframe)/i);
  assert.match(html, /&lt;script&gt;alert\(2\)/);
  for (const [, href] of html.matchAll(/href="([^"]*)"/g)) assert.ok(href.startsWith(`${s.base}/#/`) || href.startsWith('https://example.com/'), href);
  assert.match(html, /name="viewport"/);

  const bad = { project: key, name: 'x', day: TODAY(), headline: 'x', used: {}, sections: [{ id: 'learned', title: 'x', items: [{ text: 'x', refs: [{ label: 'here', url: 'javascript:alert(1)' }] }] }] };
  assert.doesNotMatch(pageHtml(bad), /href="javascript/);
  const view = { updates: { shown: bad, days: [] }, bets: { open: new Set() }, participants: '', ago: () => '', fullDate: (d) => d, taskLink: (k) => k };
  assert.doesNotMatch(leadHtml(await ok(s.call('GET', `/api/projects/${key}/lead`)), view), /href="javascript/);
});

test('the Lead view shows the update first, and a bet can be stopped from it, which takes its unstarted work out of To Do', async () => {
  const key = await lead();
  const b = await bet(key, 'Remind them at noon');
  const t = await ok(post('/api/tasks', { project: key, title: 'Add a reminder', epic: b.epic, status: 'todo' }, 'ann'));
  const data = await ok(s.call('GET', `/api/projects/${key}/lead`));
  const view = { participants: '', ago: () => 'now', fullDate: (d) => d, taskLink: (k) => k, updates: { shown: await update(key), days: (await ok(s.call('GET', `/api/projects/${key}/updates`))).days }, bets: { open: new Set(), stopping: null, reason: '' } };
  const html = leadHtml(data, view);
  assert.ok(html.indexOf('Nothing changed in Water log') < html.indexOf('<h2>Bets</h2>'));
  assert.match(html, /<li[^>]*data-bet="B-001"[^>]*>[\s\S]*?data-lead-action="bet-stop"/);
  const stopping = leadHtml(data, { ...view, bets: { ...view.bets, open: new Set(['B-001']), stopping: 'B-001', from: 'update' } });
  assert.equal((stopping.match(/data-form="stop-bet"/g) ?? []).length, 1);
  assert.ok(stopping.indexOf('data-form="stop-bet"') < stopping.indexOf('<h2>Bets</h2>'), 'where it was asked for');
  await ok(s.director('POST', `/api/projects/${key}/bets/${b.ref}/stop`, { reason: 'They mute it' }));
  assert.equal((await ok(s.call('GET', `/api/tasks/${t.key}`))).status, 'backlog');
  assert.match(section(await update(key), 'results')[0].text, /^Stopped: Remind them at noon\. Stopped by .*: They mute it\.$/);
});

test('a builder says what it did not test, and the reviewer, the report and the update show it', async () => {
  const reply = parseReply('SUMMARY: Added undo\nUNTESTED: The file on Windows\nCHECK test: passed');
  assert.equal(reply.untested, 'The file on Windows');
  assert.equal(reply.summary, 'Added undo');
  const key = await lead();
  const t = await ok(post('/api/tasks', { project: key, title: 'Undo', status: 'todo' }, 'ann'));
  assert.equal((await next(key, 'ann')).task.key, t.key);
  await ok(post(`/api/tasks/${t.key}/submit`, { summary: 'Added undo', untested: reply.untested }, 'ann'));
  const review = await next(key, 'bob');
  assert.match(buildTextPrompt(review, { project: key, agent: 'bob' }), /What the builder says was not tested[\s\S]*The file on Windows/);
  await ok(post(`/api/tasks/${t.key}/review`, { verdict: 'accept', feedback: 'Ran it' }, 'bob'));
  assert.equal(section(await update(key), 'untested')[0].text, 'The file on Windows.');
  assert.match(await (await fetch(`${s.base}/api/projects/${key}/loop/runs/latest/report.html`)).text(), /Not tested:<\/strong> The file on Windows/);

  const other = await ok(post('/api/tasks', { project: key, title: 'Redo', status: 'todo' }, 'ann'));
  await next(key, 'ann');
  await ok(post(`/api/tasks/${other.key}/submit`, { summary: 'Added redo', untested: 'Nothing.' }, 'ann'));
  assert.equal((await ok(s.call('GET', `/api/tasks/${other.key}`))).handoff.untested, undefined);
});
