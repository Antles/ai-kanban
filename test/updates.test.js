// The daily update of the lead (KB-103): what is in it, how long it gets, and that big bets are named in one before they grow.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { leadHtml } from '../public/lead.js';
import { dayOf, periodOf, startOf, inZone } from '../src/calendar.js';
import { MAX_WORDS, MAX_WORDS_LONG, wordsToRead } from '../src/updates.js';
import { buildTextPrompt, parseReply } from '../scripts/text-protocol.js';
import { mailOf, pageHtml } from '../src/update-page.js';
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
const TERMS = { kind: 'change', helps: 'People who mistype. More words.', expected: 'It takes one command', measure: 'Count the commands', measured_in: 'product', check_after_days: 0, gives_up_when: 'Nobody uses it', turns: 5 };
const GOOD = Object.fromEntries(['carried', 'smaller', 'exists', 'only_copies'].map((q) => [q, { answer: q === 'carried' ? 'yes' : 'no', why: 'I looked' }]));
// What is told about a time stays what it was, whatever comes after it. Returns what checks that later on.
async function remember(key, where) {
  await new Promise((r) => setTimeout(r, 2));
  const { updates } = s.app.kanban;
  const span = { from: startOf(TODAY()), until: new Date().toISOString() };
  await new Promise((r) => setTimeout(r, 2));
  const told = () => {
    const u = updates.build(s.app.kanban.projectRow(key), span);
    return [u.headline, section(u, 'changed'), section(u, 'results')];
  };
  const was = told();
  const { headline, ...u } = await update(key, TODAY());
  assert.deepEqual([headline, section(u, 'changed'), section(u, 'results')], was, where);
  return () => assert.deepEqual(told(), was, `${where}, seen later`);
}
// The next choice of bets, not yet challenged. Returns their refs.
async function proposed(key, ...bets) {
  const ref = await finding(key, `Why ${bets[0].title}`);
  const { bets: refs } = await answer(await next(key, 'ann'), 'ann', { ranking: 'Trust', how_much: 'What fits', not_picked: ['Speed: nobody asked'], no_research: 'None', bets: bets.map((b) => ({ ...TERMS, evidence: [{ finding: ref, here: 'Nothing' }], ...b })) });
  return refs;
}
const judge = async (key, verdict = 'accept') => answer(await next(key, 'bob'), 'bob', { verdict, reason: 'I looked', questions: GOOD, starting_point: { is: '26 commands', how: 'counted' } });
async function bet(key, title, extra = {}) {
  const ref = await finding(key, `Why ${title}`);
  const { bets } = await answer(await next(key, 'ann'), 'ann', { ranking: 'Trust', how_much: 'What fits', not_picked: ['Speed: nobody asked'], no_research: 'None', bets: [{ title, kind: 'change', helps: 'People who mistype. More words.', evidence: [{ finding: ref, here: 'Nothing' }], expected: 'It takes one command', measure: 'Count the commands', measured_in: 'product', check_after_days: 0, gives_up_when: 'Nobody uses it', turns: 5, ...extra }] });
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
  assert.deepEqual(u.sections.map((x) => x.id), ['changed', 'learned', 'next', 'untested', 'numbers']);

  // What comes of taking it back.
  const undo = not.refs.at(-1).task;
  const says = async () => section(await update(key), 'changed').map((i) => i.text);
  const move = (status) => ok(s.director('POST', `/api/tasks/${undo}/move`, { status }));
  await move('backlog');
  assert.match((await says())[0], /Taking it back waits in the backlog, so it is still in\.$/);
  await move('done');
  assert.match((await says())[0], /It was taken back\.$/);
  assert.ok((await says()).includes('Taken back: Remind them at noon.'), 'the name of the bet, once');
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
  // Until that is out, other work goes on.
  await finding(key, 'Something else that people miss');
  const choose = await next(key, 'ann');
  assert.equal(choose.action, 'choose');
  assert.deepEqual(choose.under_way.bets.map((x) => x.ref), [b.ref], 'and whoever chooses sees the bet');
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

const LOOKED = "INSERT INTO lead_turns (project_id, kind, question, about, agent, status, answer, started_at, seen_at, ended_at) VALUES (?, 'look', 'q', ?, 'ann', 'done', ?, ?, ?, ?)";
test('no internet at one look does not deny what another one found', async () => {
  const key = await lead();
  const [id, at] = [idOf(key), new Date().toISOString()];
  const says = async () => section(await update(key), 'wrong').map((i) => i.text);
  sql(LOOKED, id, '{"look":"research"}', '{"found":2}', at, at, at);
  sql(LOOKED, id, '{"look":"code"}', '{"found":1}', at, at, at);
  assert.deepEqual(await says(), []);
  sql(LOOKED, id, '{"look":"research"}', '{"offline":true}', at, at, at);
  assert.deepEqual(await says(), ['No page opened at 1 of its 2 looks on the web.']);
  sql("DELETE FROM lead_turns WHERE project_id = ? AND json_extract(answer, '$.found') = 2", id);
  sql(LOOKED, id, '{"look":"research"}', '{"offline":true}', at, at, at);
  assert.deepEqual(await says(), ['No page opened at any of its 2 looks on the web.']);
});

test('what went wrong is said: work given up, turns that came to nothing, no internet, and standing still', async () => {
  const key = await lead();
  const t = await ok(post('/api/tasks', { project: key, title: 'Sync with a watch', status: 'todo' }, 'ann'));
  const id = idOf(key);
  const at = new Date(Date.now() - 1000).toISOString();
  const day = new Date(`${TODAY()}T00:00:00`).toISOString();
  sql("UPDATE tasks SET status = 'backlog', shelved = 1 WHERE project_id = ? AND number = ?", id, t.number);
  sql("INSERT INTO activity (project_id, task_id, task_key, actor, action, detail, created_at) SELECT project_id, id, ?, 'system', 'shelved', '{}', ? FROM tasks WHERE project_id = ? AND number = ?", t.key, at, id, t.number);
  sql(LOOKED, id, '{"look":"research"}', '{"offline":true}', at, at, at);
  sql("INSERT INTO lead_turns (project_id, kind, question, about, agent, status, note, started_at, seen_at, ended_at) VALUES (?, 'look', 'q', '{}', 'ann', 'failed', 'it gave no JSON block', ?, ?, ?)", id, at, at, at);
  sql("INSERT INTO lead_rests (project_id, why, note, started_at, until, ended_at) VALUES (?, 'usage', 'Every agent is out of usage', ?, ?, ?)", id, new Date(Date.parse(day) - 5 * HOUR).toISOString(), at, new Date(Math.min(Date.parse(day) + 30 * 60_000, Date.now())).toISOString());
  const wrong = section(await update(key), 'wrong').map((i) => i.text).join(' | ');
  assert.match(wrong, /Given up after several tries: Sync with a watch\./);
  assert.match(wrong, /1 turn of the lead's own came to nothing\. The last: it gave no JSON block\./);
  assert.match(wrong, /No page opened at its look on the web\./);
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

// ------------------------------------------------------------------ what a skeptical reader found

test('days and weeks are those of the time zone that a project names, also where the clocks change', async () => {
  assert.equal(dayOf('2026-12-24T07:30:00Z', 'America/Los_Angeles'), '2026-12-23');
  assert.equal(dayOf('2026-12-24T15:30:00Z', 'Asia/Tokyo'), '2026-12-25');
  assert.equal(startOf('2026-12-24', 0, 'America/Los_Angeles'), '2026-12-24T08:00:00.000Z');
  assert.equal(startOf('2026-12-24', 0, 'Asia/Kolkata'), '2026-12-23T18:30:00.000Z');
  // 23 and 25 hours, and a day that starts at one because midnight is left out.
  const hours = (day, zone) => (Date.parse(startOf(day, 1, zone)) - Date.parse(startOf(day, 0, zone))) / HOUR;
  assert.deepEqual([hours('2026-03-29', 'Europe/Berlin'), hours('2026-10-25', 'Europe/Berlin'), hours('2026-03-08', 'America/New_York')], [23, 25, 23]);
  assert.equal(startOf('2026-09-06', 0, 'America/Santiago'), '2026-09-06T04:00:00.000Z');
  assert.equal(dayOf(startOf('2026-09-06', 0, 'America/Santiago'), 'America/Santiago'), '2026-09-06');
  assert.deepEqual(periodOf('week', '2026-12-27T23:30:00Z', 'Asia/Tokyo'), { from: '2026-12-27T15:00:00.000Z', until: '2027-01-03T15:00:00.000Z' });
  // Every day of a year begins where the one before ended.
  for (const zone of ['', 'UTC', 'America/Santiago', 'Africa/Cairo', 'Australia/Lord_Howe', 'Pacific/Apia']) {
    for (let d = 0; d < 366; d++) {
      const at = startOf('2026-01-01', d, zone);
      const day = new Date(Date.UTC(2026, 0, 1 + d)).toISOString().slice(0, 10);
      assert.equal(dayOf(at, zone), day, `${zone} ${day}`);
      assert.notEqual(dayOf(Date.parse(at) - 1, zone), day, `${zone} ${day}`);
    }
  }

  for (const [zone, at] of [['Pacific/Kiritimati', 14], ['Pacific/Pago_Pago', -11]]) {
    const key = await lead();
    const loop = (body) => s.director('PATCH', `/api/projects/${key}/loop`, body);
    assert.match((await loop({ time_zone: 'Mars/Olympus' })).body.error, /isn't a time zone/);
    await done(key, 'Late in the evening');
    sql('DELETE FROM lead_days WHERE project_id = ?', idOf(key));
    assert.equal((await ok(loop({ time_zone: zone }))).config.time_zone, zone);
    await next(key, 'bob');
    const { days } = await ok(s.call('GET', `/api/projects/${key}/updates`));
    const today = new Date(Date.now() + at * HOUR).toISOString().slice(0, 10);
    assert.ok(days.some((d) => d.day === today), zone);
    // What is in it, and what a budget has used, begin with that day too.
    const start = startOf(today, 0, zone);
    for (const [ms, says] of [[-1, /^Nothing changed/], [0, /^1 change in/]]) {
      sql('UPDATE tasks SET completed_at = ? WHERE project_id = ?', new Date(Date.parse(start) + ms).toISOString(), idOf(key));
      assert.match((await update(key, today)).headline, says, zone);
    }
    const { rests } = s.app.kanban;
    assert.equal(rests.spent(idOf(key), s.app.kanban.loopConfig(s.app.kanban.loopRow(idOf(key)))).from, start);
  }
});

test('three big bets on a busy day are all named, and only a bet that is decided counts as named', async () => {
  const key = await lead();
  const long = 'which is a story that goes on for quite a while and explains what people get';
  await proposed(key, ...['A calendar', 'A team mode', 'A phone app'].map((t) => ({ title: `${t} ${long}`, helps: `People who want it ${long}`, big: true, smallest: 'One part' })));
  const [first] = section(await update(key), 'next');
  assert.match(first.text, /It waits for another agent than ann to challenge it/);
  assert.equal(first.named, undefined);
  for (let i = 0; i < 3; i++) await judge(key);
  for (let i = 0; i < 12; i++) await done(key, `Change ${i} ${long}`, { handoff: { untested: `Not ${i}: ${long}` } });
  const u = await update(key);
  assert.ok(wordsToRead(u) <= MAX_WORDS, `${wordsToRead(u)}`);
  assert.deepEqual(section(u, 'next').filter((i) => i.big).map((i) => i.stop), ['B-001', 'B-002', 'B-003']);
  assert.deepEqual(u.announced, ['B-001', 'B-002', 'B-003'].map((b) => `${key}/${b}`));

  // Named before the challenge, and something else afterwards.
  const other = await lead();
  await proposed(other, { title: 'A calendar', big: true, smallest: 'One month' });
  midnight();
  assert.deepEqual((await update(other, TODAY())).announced, []);
  await judge(other, 'change');
  const turn = await next(other, 'ann');
  await answer(turn, 'ann', { no_research: 'None', bet: { ...TERMS, title: 'Share everything you drink with friends', evidence: turn.bets?.[0]?.evidence?.map((e) => ({ finding: e.ref ?? e.finding, here: 'Nothing' })) ?? [{ finding: 'F-001', here: 'Nothing' }], big: true, smallest: 'One friend' } });
  await judge(other);
  await done(other, 'One friend', { epic: (await ok(s.call('GET', `/api/projects/${other}/bets/B-001`))).epic });
  await next(other, 'ann');
  await check(other, 'helped');
  assert.match((await ok(s.call('GET', `/api/projects/${other}/bets/B-001`))).now, /The rest is planned once a daily update has named it/);
  assert.match((await post('/api/tasks', { project: other, title: 'More friends', epic: 'B-001', status: 'todo' }, 'ann')).body.error, /once a daily update has named it/);
});

test('on every way that a bet can go, each line names the part that it is about and says only what is so', async () => {
  const PART = { smallest: 'Its smallest version', rest: 'The rest of it' };
  const small = (words) => `${words[0].toLowerCase()}${words.slice(1)}`;
  const SAID = { helped: (it) => `${it} helped.`, not_enough: (it) => `${it} helped, but not enough.`, no_help: (it) => `${it} didn't help.`, cant_tell: (it) => `Nobody can tell whether ${small(it)} helped.` };
  // at: the part at hand, whether it is the follow-up of that, and whether there was no follow-up yet, since a bet gets only one.
  const goesTo = (at, r) => (r === 'helped' && at.part === 'smallest' ? { ...at, part: 'rest', follow: false } : r === 'not_enough' && at.left ? { ...at, follow: true, left: false } : null);
  const ways = (at) => Object.keys(SAID).flatMap((r) => (goesTo(at, r) ? ways(goesTo(at, r)).map((w) => [r, ...w]) : [[r]]));
  const follows = 'If that helps, the rest follows, unless you stop it.';
  const followed = 'If that helped, the rest follows, unless you stop it.';
  const NEXT = {
    smallest: { accepted: `Its smallest version comes first. ${follows}`, built: `Its smallest version is built. ${followed}` },
    'smallest+': { accepted: `Its smallest version helped, but not enough, and gets a follow-up. ${follows}`, built: `The follow-up of its smallest version is built. ${followed}` },
    rest: { accepted: 'Its smallest version helped. The rest is planned next.', done: 'Its smallest version helped. The rest is being built: 1 of 1 task done.' },
    'rest+': { accepted: 'The rest of it helped, but not enough, and gets a follow-up, unless you stop it.' },
    undefined: { accepted: 'Accepted. Its tasks are planned next.', done: 'Being built: 1 of 1 task done.' },
    'undefined+': { accepted: 'It helped, but not enough. Its follow-up is planned next.', done: 'It helped, but not enough. Its follow-up is being built: 1 of 1 task done.' },
  };
  let walked = 0;
  // stopAt: the step at which somebody stops it, as `<how many results it has> <state>`.
  const walk = async (start, way, inHands, stopAt = null) => {
    walked++;
    const key = await lead({}, { in_hands_when: inHands });
    const b = await bet(key, 'A calendar', start.part ? { big: true, smallest: 'One month' } : {});
    // An update has named it, so the rest goes on.
    sql("INSERT INTO lead_days (project_id, day, data, made_at) VALUES (?, '2026-01-01', ?, ?)", idOf(key), JSON.stringify({ sections: [], announced: [`${key}/${b.ref}`] }), new Date().toISOString());
    const plain = (words) => words.replace(/ Before: .*? commands\. After: .*? commands\.| I counted them again\./g, '').replace(' For: People who mistype.', '');
    let [at, said, name] = [start, '', ''];
    const later = [];
    const reads = async (state, changed, { needs } = {}) => {
      const where = `${start.part ?? 'plain'} ${inHands}: ${way.join(', ')} at ${name} ${state}${stopAt ? `, stopped at ${stopAt}` : ''}`;
      const u = await update(key, TODAY());
      const lines = (id) => section(u, id).map((i) => plain(i.text));
      assert.equal(lines('changed')[0], changed === undefined ? undefined : `A calendar. ${changed}`.trim(), where);
      const next = NEXT[name]?.[state] ?? (state === 'done' ? NEXT[name]?.accepted : undefined);
      assert.deepEqual(lines('next').filter((l) => l.includes('A calendar. ')), next ? [`${start.part ? 'Something big: ' : ''}A calendar. ${next}`] : [], where);
      if (!changed?.includes('backlog')) later.push(await remember(key, where));
      assert.deepEqual(lines('needs'), needs ? [`Built, and waiting for you to say that users have it: ${needs}.`] : [], where);
      return lines(state === 'stopped' ? 'results' : 'changed');
    };
    // What the update says once it was stopped here. named: what is stopped, and changed: what was done before that.
    const stops = async (step, i, changed, named) => {
      if (stopAt !== `${i} ${step}`) return false;
      await ok(s.director('POST', `/api/projects/${key}/bets/${b.ref}/stop`, { reason: 'Too much' }));
      name = 'over';
      const [line] = await reads('stopped', changed);
      assert.equal(line.replace(/ Stopped by \S+?: Too much\./, ''), `Stopped: ${named}.${i || step !== 'accepted' ? ' What was built before stays.' : ''}`, stopAt);
      later.forEach((same) => same());
      return true;
    };
    for (const [i, r] of way.entries()) {
      name = `${at.part}${at.follow ? '+' : ''}`;
      const it = PART[at.part] ?? 'It';
      const part = at.follow ? (at.part ? `The follow-up of ${small(it)}` : 'Its follow-up') : PART[at.part];
      if (i) await next(key, 'ann');
      // With its smallest version, the whole of a big bet is stopped.
      const named = `${at.follow ? 'the follow-up of ' : at.part === 'rest' ? 'the rest of ' : ''}A calendar`;
      const whole = at.part === 'smallest' ? 'A calendar' : named;
      await reads('accepted', said || undefined);
      if (await stops('accepted', i, said || undefined, whole)) return;
      await done(key, `Part ${i}`, { epic: b.epic });
      const some = said ? `${said} Since then 1 task of ${at.follow ? 'its follow-up' : 'the rest'} is done.` : `${part ? `${part}: ` : ''}1 task done`;
      await reads('done', said ? some : `${some} so far.`);
      if (await stops('done', i, said ? some : `${some}. Then it was stopped.`, whole)) return;
      await next(key, 'ann');
      const isBuilt = said ? `${said} Since then ${small(part)} was built.` : part ? `${part} is built.` : '';
      if (inHands === 'merged') await reads('built', isBuilt);
      else {
        const notYet = `${isBuilt} Users don't have it yet.`.trim();
        await reads('built', notYet, { needs: at.part === 'smallest' && !at.follow ? 'the smallest version of A calendar' : named });
        if (await stops('built', i, notYet, whole)) return;
        await ok(s.director('POST', `/api/projects/${key}/bets/${b.ref}/delivered`, {}));
        await reads('built', `${isBuilt} Users have it now.`.trim());
      }
      if (await stops('used', i, inHands === 'merged' ? isBuilt : `${isBuilt} Users have it now.`.trim(), whole)) return;
      await check(key, r, { ...(i && { before: undefined }), after: r === 'cant_tell' ? undefined : { is: `${20 - i} commands`, how: 'counted' }, ...(r === 'not_enough' && { follow_up: 'More' }) });
      said = SAID[r](it);
      at = goesTo(at, r) ?? { over: true, part: at.part };
    }
    name = 'over';
    if (way.at(-1) !== 'no_help') {
      await reads('over', said);
      return later.forEach((same) => same());
    }
    const rest = at.part === 'rest';
    const [that, stays] = rest ? ['That part', ', and its smallest version stays'] : ['It', ''];
    await reads('over', `${said} ${that} is being taken back${stays}.`);
    const undo = (await ok(s.call('GET', `/api/projects/${key}/bets/${b.ref}`))).undo.key;
    const move = (status) => ok(s.director('POST', `/api/tasks/${undo}/move`, { status }));
    await move('backlog');
    await reads('over', `${said} Taking ${small(that)} back waits in the backlog, so it is still in.`);
    await move('done');
    const lines = await reads('over', `${said} ${that} was taken back${stays}.`);
    assert.equal(lines[1], rest ? 'Taken back: the rest of A calendar. Its smallest version stays.' : 'Taken back: A calendar.');
    later.forEach((same) => same());
  };
  for (const start of [{ part: 'smallest', left: true }, { left: true }]) for (const way of ways(start)) for (const inHands of ['merged', 'delivered']) await walk(start, way, inHands);
  assert.equal(walked, 2 * (16 + 7));
  // And stopped at each step of each part: five that a big bet can come to, and two that another one can.
  for (const [start, parts] of [[{ part: 'smallest', left: true }, [[], ['helped'], ['not_enough'], ['helped', 'not_enough'], ['not_enough', 'helped']]], [{ left: true }, [[], ['not_enough']]]]) {
    for (const before of parts) for (const [inHands, steps] of [['merged', ['accepted', 'done', 'used']], ['delivered', ['accepted', 'done', 'built', 'used']]]) for (const step of steps) await walk(start, [...before, 'helped'], inHands, `${before.length} ${step}`);
  }
  assert.equal(walked, 2 * (16 + 7) + 7 * (3 + 4));
});

test('a bet that is stopped, or never built further, says which part that is and that the rest stays', async () => {
  const start = async (big) => {
    const key = await lead();
    const b = await bet(key, 'A calendar', big ? { big: true, smallest: 'One month' } : {});
    sql("INSERT INTO lead_days (project_id, day, data, made_at) VALUES (?, '2026-01-01', ?, ?)", idOf(key), JSON.stringify({ sections: [], announced: [`${key}/${b.ref}`] }), new Date().toISOString());
    const part = async (result, extra) => {
      await done(key, 'Part', { epic: b.epic });
      await next(key, 'ann');
      await check(key, result, extra);
    };
    const reads = async (...expected) => {
      const u = await update(key, TODAY());
      const lines = (id) => section(u, id).map((i) => i.text.replace(/ Before: .*? commands\. After: .*? commands\./, '').replace(/^A calendar\. ?/, ''));
      assert.deepEqual([lines('changed'), lines('results')], expected);
      assert.doesNotMatch(section(u, 'next').map((i) => i.text).join(), /A calendar/);
      later.forEach((same) => same());
    };
    const later = [];
    const stop = async () => {
      later.push(await remember(key, 'before it was stopped'));
      return ok(s.director('POST', `/api/projects/${key}/bets/${b.ref}/stop`, { reason: 'Too much' }));
    };
    const task = () => done(key, 'One more', { epic: b.epic });
    // Its planning turns come to nothing.
    const neverPlanned = async () => {
      await next(key, 'ann');
      later.push(await remember(key, 'before it was given up on'));
      sql('UPDATE bets SET planned = 9 WHERE project_id = ?', idOf(key));
      sql("UPDATE project_loops SET active_plan_agent = NULL, active_plan_at = NULL WHERE project_id = ?", idOf(key));
      await next(key, 'ann');
    };
    return { key, part, reads, stop, task, neverPlanned };
  };
  const by = /^(.*Stopped by )\S+?: Too much\./;
  const why = async (it) => by.exec(section(await update(it.key, TODAY()), 'results')[0].text)[0].replace(/^.*? Stopped by/, 'Stopped by');

  let it = await start(true);
  await it.stop();
  await it.reads([], [`Stopped: A calendar. ${await why(it)}`]);

  it = await start(true);
  await it.task();
  await it.stop();
  await it.reads(['Its smallest version: 1 task done. Then it was stopped.'], [`Stopped: A calendar. ${await why(it)} What was built before stays.`]);

  it = await start(true);
  await it.part('helped');
  await it.task();
  await it.stop();
  await it.reads(['Its smallest version helped. Since then 1 task of the rest is done.'], [`Stopped: the rest of A calendar. ${await why(it)} What was built before stays.`]);

  it = await start(true);
  await it.part('helped');
  await it.neverPlanned();
  await it.reads(['Its smallest version helped.'], ['Never built: the rest of A calendar. 2 planning turns made no task for it. What was built before stays.']);

  for (const [big, says] of [[true, 'Its smallest version'], [false, 'It']]) {
    it = await start(big);
    await it.part('not_enough', { after: { is: '14 commands', how: 'counted' }, follow_up: 'More' });
    await it.neverPlanned();
    await it.reads([`${says} helped, but not enough.`], [`Never built: the follow-up of A calendar. 2 planning turns made no task for it.${big ? " So its rest doesn't follow." : ''} What was built before stays.`]);
  }
});

test('an email or a page about days that are over tells what was so then, and not what the night brought', async () => {
  const key = await lead();
  const id = idOf(key);
  const b = await bet(key, 'A calendar', { big: true, smallest: 'One month' });
  const noon = (days) => new Date(Date.parse(startOf(TODAY())) - (days * 24 - 12) * HOUR).toISOString();
  const day = (days) => dayOf(noon(days));
  // Built yesterday, and checked after midnight.
  await done(key, 'One month', { epic: b.epic });
  await next(key, 'ann');
  sql("UPDATE tasks SET created_at = ?, completed_at = ? WHERE project_id = ? AND type <> 'epic'", noon(1), noon(1), id);
  sql("UPDATE bets SET accepted_at = ?, built_at = ?, in_hands = json_set(in_hands, '$.at', ?) WHERE project_id = ?", noon(2), noon(1), noon(1), id);
  await check(key, 'helped');
  sql('DELETE FROM lead_days WHERE project_id = ?', id);
  for (const d of [3, 2, 1]) sql('INSERT INTO lead_days (project_id, day, data) VALUES (?, ?, ?)', id, day(d), d === 3 ? JSON.stringify({ sections: [], announced: [`${key}/${b.ref}`] }) : null);
  sql('UPDATE project_loops SET mail = ? WHERE project_id = ?', JSON.stringify({ 'receiver-of-the-tests-1': { since: day(2), due: '2026-01-01T00:00:00.000Z', at: '08:00' } }), id);
  const says = async (d, query) => section(await update(key, day(d), query), 'changed').map((i) => i.text);
  const claimed = await fetch(`${s.base}/api/runner/mails/claim`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-agent': 'runner', 'x-role': 'runner' }, body: JSON.stringify({ projects: [key], receiver: 'receiver-of-the-tests-1', at: '08:00', due_at: new Date().toISOString() }) });
  const { mails } = await claimed.json();
  const changed = /WHAT CHANGED\n((?:- .*\n?)+)/.exec(mails[0].text)[1].trim();
  assert.match(changed, /^- A calendar\. Its smallest version is built\. \[[^\n]*$/, 'in the email about both days');
  assert.match(section(await update(key, day(1), `?from=${day(2)}`), 'next')[0].text, /The rest is/, 'what comes next is as it is now');
  assert.deepEqual(await says(1), ['A calendar. Its smallest version is built.'], 'and in the update that is kept, which is made after midnight');
  // The rest is built as well, and is no news of yesterday.
  await next(key, 'ann');
  await done(key, 'All months', { epic: b.epic });
  await next(key, 'ann');
  assert.deepEqual(await says(1, `?from=${day(2)}`), ['A calendar. Its smallest version is built.']);
  assert.deepEqual(section(await update(key, TODAY()), 'changed').map((i) => i.text.replace(/ Before.*commands\./, '')), ['A calendar. Its smallest version helped. Since then the rest of it was built.']);
});

test('a page about yesterday counts what was finished then, and what the board knew then', async () => {
  const key = await lead({}, { in_hands_when: 'delivered' });
  const id = idOf(key);
  const b = await bet(key, 'A calendar');
  const noon = new Date(Date.parse(startOf(TODAY())) - 12 * HOUR).toISOString();
  const [one, two] = [await done(key, 'One', { epic: b.epic }), await done(key, 'Two', { epic: b.epic })].map((t) => Number(t.split('-')[1]));
  sql('UPDATE bets SET accepted_at = ? WHERE project_id = ?', noon, id);
  sql('UPDATE tasks SET created_at = ? WHERE project_id = ? AND number IN (?, ?)', noon, id, one, two);
  sql('UPDATE tasks SET completed_at = ? WHERE project_id = ? AND number = ?', noon, id, one);
  await next(key, 'ann');
  const day = dayOf(noon);
  sql('INSERT INTO lead_days (project_id, day, data) VALUES (?, ?, ?)', id, dayOf(Date.parse(noon) - 24 * HOUR), '{"sections":[]}');
  const page = () => update(key, day, `?from=${dayOf(Date.parse(noon) - 24 * HOUR)}`);
  sql('INSERT INTO lead_days (project_id, day) VALUES (?, ?)', id, day);
  const says = async () => section(await page(), 'changed').map((i) => i.text);
  assert.deepEqual(await says(), ['A calendar. 1 task done so far.']);
  assert.deepEqual(section(await page(), 'needs').map((i) => i.text), ['Built, and waiting for you to say that users have it: A calendar.'], 'what needs a person is as it is now');
  // All of it was finished yesterday, and a tag of yesterday was noticed today.
  sql('UPDATE tasks SET completed_at = ? WHERE project_id = ? AND number = ?', noon, id, two);
  sql("UPDATE bets SET built_at = ?, in_hands = json_object('how', 'tagged', 'tag', 'v3', 'at', ?, 'seen', ?) WHERE project_id = ?", noon, noon, new Date().toISOString(), id);
  assert.deepEqual(await says(), ["A calendar. Users don't have it yet."]);
  assert.deepEqual(section(await update(key, TODAY()), 'changed').map((i) => i.text), ['A calendar. Users have it now (v3).']);
});

test('a time in an update is one of the clocks of whoever started the lead', async () => {
  const key = await lead();
  const until = new Date(Date.now() + 5 * HOUR).toISOString();
  sql("INSERT INTO lead_rests (project_id, why, note, started_at, until) VALUES (?, 'usage', 'Every agent is out of usage.', ?, ?)", idOf(key), new Date().toISOString(), until);
  const said = async () => JSON.stringify((await update(key, TODAY())).sections);
  assert.match(await said(), new RegExp(`Resting until ${until.slice(0, 16).replace('T', ' ')} UTC`));
  await ok(s.director('PATCH', `/api/projects/${key}/loop`, { time_zone: 'Asia/Tokyo' }));
  const u = (await ok(s.call('GET', `/api/projects/${key}/updates/latest`)));
  const there = new Date(Date.parse(until) + 9 * HOUR).toISOString().slice(0, 16).replace('T', ' ');
  assert.match(JSON.stringify(u.sections), new RegExp(`Resting until ${there} GMT\\+9`));
  assert.deepEqual(
    ['at 2026-07-01 06:41 UTC, or 2026-12-25 06:41 UTC.', '2026-99-99 10:00 UTC', '2026-12-25 06:41 UTCX'].map((w) => inZone(w, 'America/Los_Angeles')),
    ['at 2026-06-30 23:41 PDT, or 2026-12-24 22:41 PST.', '2026-99-99 10:00 UTC', '2026-12-25 06:41 UTCX'],
  );
});

test('also the time of the next try, after choosing or the brief came to nothing, is one of those clocks', async () => {
  const fail = async (key, times) => {
    for (let i = 0; i < times; i++) await ok(post(`/api/lead/turns/${(await next(key, 'ann')).lead_turn.id}/answer`, { failed: 'no JSON' }, 'ann'));
  };
  const choosing = await lead();
  await finding(choosing, 'Why a calendar');
  await fail(choosing, 2);
  const drafting = await lead({}, { users: '', value: '' });
  await fail(drafting, 2);
  for (const [key, says] of [[choosing, 'Choosing'], [drafting, 'Drafting the brief']]) {
    assert.match((await next(key, 'ann')).reason, new RegExp(`${says} came to nothing 2 times .*tried again at \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC\\.`));
    await ok(s.director('PATCH', `/api/projects/${key}/loop`, { time_zone: 'Asia/Tokyo' }));
    const said = JSON.stringify((await ok(s.call('GET', `/api/projects/${key}/updates/latest`))).sections);
    assert.match(said, new RegExp(`${says} came to nothing 2 times .*tried again at \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d GMT\\+9\\.`));
    assert.doesNotMatch(said, /UTC/);
  }
});

test('a task that is finished in the same millisecond as the result before it counts for the next part', async () => {
  const key = await lead();
  const b = await bet(key, 'A calendar');
  await done(key, 'One month', { epic: b.epic });
  await next(key, 'ann');
  await check(key, 'not_enough', { after: { is: '14 commands', how: 'counted' }, follow_up: 'More' });
  await done(key, 'The other months', { epic: b.epic });
  sql('UPDATE tasks SET completed_at = (SELECT stage_since FROM bets WHERE project_id = tasks.project_id) WHERE project_id = ? AND title = ?', idOf(key), 'The other months');
  sql("UPDATE bets SET results = json_set(results, '$[0].at', stage_since) WHERE project_id = ?", idOf(key));
  assert.match(section(await update(key, TODAY()), 'changed')[0].text, /Since then 1 task of its follow-up is done\.$/);
});

test('a task that was finished before it was put into a bet counts there too', async () => {
  const key = await lead();
  const b = await bet(key, 'A calendar');
  const early = await done(key, 'Early');
  sql('UPDATE tasks SET completed_at = ? WHERE project_id = ? AND number = ?', new Date(Math.max(Date.parse(startOf(TODAY())), Date.now() - HOUR)).toISOString(), idOf(key), Number(early.split('-')[1]));
  await ok(post('/api/tasks', { project: key, title: 'Another', epic: b.epic, status: 'todo' }, 'ann'));
  await ok(s.call('PATCH', `/api/tasks/${early}`, { epic: b.epic }, 'ann'));
  const u = await update(key);
  assert.deepEqual(section(u, 'changed').map((i) => i.text), ['A calendar. 1 task done so far.']);
  assert.match(section(u, 'next')[0].text, /Being built: 1 of 2 tasks done\.$/);
  // But not on a page about days on which that bet didn't exist yet.
  const noon = Date.parse(startOf(TODAY())) - 12 * HOUR;
  sql('UPDATE tasks SET completed_at = ? WHERE project_id = ? AND number = ?', new Date(noon).toISOString(), idOf(key), Number(early.split('-')[1]));
  const { updates } = s.app.kanban;
  const before = updates.build(s.app.kanban.projectRow(key), updates.span(idOf(key), dayOf(noon - 24 * HOUR), dayOf(noon)));
  assert.deepEqual(section(before, 'changed').map((i) => i.text), ['Early.']);
});

test('a bet that users got and that somebody stopped, on a day without work, is told without counting tasks', async () => {
  for (const big of [false, true]) {
    const key = await lead({}, { in_hands_when: 'delivered' });
    const b = await bet(key, 'A calendar', big ? { big: true, smallest: 'One month' } : {});
    await done(key, 'Part', { epic: b.epic });
    await next(key, 'ann');
    const old = new Date(Date.now() - 48 * HOUR).toISOString();
    sql('UPDATE tasks SET completed_at = ? WHERE project_id = ?', old, idOf(key));
    sql('UPDATE bets SET accepted_at = ?, built_at = ? WHERE project_id = ?', old, old, idOf(key));
    await ok(s.director('POST', `/api/projects/${key}/bets/${b.ref}/delivered`, {}));
    await ok(s.director('POST', `/api/projects/${key}/bets/${b.ref}/stop`, {}));
    const u = await update(key);
    assert.deepEqual(section(u, 'changed').map((i) => i.text), [`A calendar.${big ? ' Its smallest version is built.' : ''} Users have it now.`]);
    assert.match(section(u, 'results')[0].text, /^Stopped: A calendar\. Stopped by .* What was built before stays\.$/);
  }
});

test('a part that is built on a later day than the last result, and a result from before a later one, keep their names', async () => {
  const key = await lead();
  const b = await bet(key, 'A calendar', { big: true, smallest: 'One month' });
  sql("INSERT INTO lead_days (project_id, day, data, made_at) VALUES (?, '2026-01-01', ?, ?)", idOf(key), JSON.stringify({ sections: [], announced: [`${key}/${b.ref}`] }), new Date().toISOString());
  const { updates } = s.app.kanban;
  const row = () => s.app.kanban.q('SELECT * FROM bets WHERE project_id = ?').get(idOf(key));
  for (const [i, r] of ['not_enough', 'helped', 'no_help'].entries()) {
    if (i) await next(key, 'ann');
    await done(key, `Part ${i}`, { epic: b.epic });
    const was = row().results;
    const says = async () => {
      sql('UPDATE bets SET results = ? WHERE project_id = ?', JSON.stringify(JSON.parse(was).map((x) => ({ ...x, at: new Date(Date.now() - 48 * HOUR).toISOString() }))), idOf(key));
      const [{ text }] = section(await update(key, TODAY()), 'changed');
      sql('UPDATE bets SET results = ? WHERE project_id = ?', was, idOf(key));
      return text;
    };
    const part = ['Its smallest version', 'The follow-up of its smallest version', 'The rest of it'][i];
    assert.equal(await says(), `A calendar. ${part}: 1 task done so far.`);
    await next(key, 'ann');
    assert.equal(await says(), `A calendar. ${part} is built.`);
    await check(key, r, { ...(i && { before: undefined }), after: { is: `${20 - i} commands`, how: 'counted' }, ...(r === 'not_enough' && { follow_up: 'More' }) });
  }
  const at = { project: s.app.kanban.projectRow(key), until: new Date(Date.now() + HOUR).toISOString(), cut: (words) => words, first: (words) => words };
  assert.deepEqual(JSON.parse(row().results).map((r) => /^A calendar\. (.*?)\./.exec(updates.resultOf(at, { bet: row(), ...r }).text)[1]), ['Its smallest version helped, but not enough', 'Its smallest version helped', "The rest of it didn't help"]);
  // A page for the day on which users got it, which was before anybody checked it.
  await ok(s.director('PATCH', `/api/projects/${key}/brief`, { in_hands_when: 'delivered' }));
  const day = updates.span(idOf(key), TODAY());
  assert.deepEqual(updates.changed({ ...at, ...day }, [], [row()], [], new Set()).map((i) => i.text), ['A calendar. Users have the rest of it now.']);
});

test('a big bet says where it is, also in a follow-up, and is not held up for good by updates that cannot be made', async () => {
  const key = await lead();
  const b = await bet(key, 'A calendar', { big: true, smallest: 'One month' });
  const words = async () => section(await update(key), 'next')[0].text;
  assert.match(await words(), /Its smallest version comes first/);
  await done(key, 'One month', { epic: b.epic });
  await next(key, 'ann');
  assert.match(await words(), /Its smallest version is built\. If that helped, the rest follows, unless you stop it\.$/);
  await check(key, 'not_enough', { after: { is: '14 commands', how: 'counted' }, follow_up: 'Show the weeks too' });
  assert.match(await words(), /helped, but not enough, and gets a follow-up\. If that helps, the rest follows, unless you stop it\.$/);
  await done(key, 'The weeks', { epic: b.epic });
  await next(key, 'ann');
  await check(key, 'helped');
  const row = () => s.app.kanban.q('SELECT * FROM bets WHERE project_id = ?').get(idOf(key));
  assert.equal(s.app.kanban.updates.announced(row()), false);
  const later = new Date(Date.now() + 1000).toISOString();
  for (const day of ['2030-01-01', '2030-01-02', '2030-01-03']) {
    assert.equal(s.app.kanban.updates.announced(row()), false, day);
    sql("INSERT INTO lead_days (project_id, day, data, made_at) VALUES (?, ?, '{\"sections\":[],\"announced\":[]}', ?)", idOf(key), day, later);
  }
  assert.equal(s.app.kanban.updates.announced(row()), true);
});

test('a record that cannot be read costs its own project one update, and a busy database does not end the board', async () => {
  const [broken, healthy] = [await lead(), await lead()];
  await done(broken, 'Odd');
  await done(healthy, 'Fine');
  sql("UPDATE tasks SET handoff = 'null' WHERE project_id = ?", idOf(broken));
  assert.match((await update(broken)).headline, /^1 change in/, 'an empty record is no trouble');
  sql("UPDATE bets SET results = 'x' WHERE project_id = ?", idOf(broken));
  sql("UPDATE tasks SET handoff = '{' WHERE project_id = ?", idOf(broken));
  const logged = [];
  const { log } = s.app.kanban.updates;
  s.app.kanban.updates.log = (line) => logged.push(line);
  midnight();
  s.app.kanban.updates.log = log;
  assert.match((await update(broken, TODAY())).headline, /couldn't be made, because one of the board's records can't be read/);
  assert.match(logged.join(), new RegExp(`daily update of ${broken}`));
  assert.match((await update(healthy, TODAY())).headline, /^1 change in Water log is finished/);
  assert.equal((await ok(s.call('GET', `/api/projects/${broken}/updates`))).days.length, 1);
});

test('asking about one project closes only its own days, whoever asks', async () => {
  const [mine, theirs] = [await lead(), await lead()];
  for (const key of [mine, theirs]) sql('UPDATE lead_days SET day = ? WHERE project_id = ?', dayOf(Date.now() - 24 * HOUR), idOf(key));
  const real = s.app.kanban.projectRow;
  s.app.kanban.projectRow = function (key, ...more) {
    assert.notEqual(key, theirs, 'a project that the caller may not see');
    return real.call(this, key, ...more);
  };
  try {
    assert.ok((await ok(s.call('GET', `/api/projects/${mine}/updates`))).days[0].headline);
  } finally {
    s.app.kanban.projectRow = real;
  }
  const open = (key) => s.app.kanban.q('SELECT COUNT(*) AS n FROM lead_days WHERE project_id = ? AND data IS NULL').get(idOf(key)).n;
  assert.deepEqual([open(mine), open(theirs)], [0, 1]);
});

test('what users got on a day without other work is what changed, also when a tag is noticed late', async () => {
  const key = await lead({}, { in_hands_when: 'delivered' });
  const b = await bet(key, 'Take back a glass');
  await done(key, 'Add undo', { epic: b.epic });
  await next(key, 'ann');
  const old = new Date(Date.now() - 48 * HOUR).toISOString();
  sql('UPDATE tasks SET completed_at = ? WHERE project_id = ?', old, idOf(key));
  await ok(s.director('POST', `/api/projects/${key}/bets/${b.ref}/delivered`, {}));
  const u = await update(key);
  assert.equal(u.headline, 'Your users got 1 change in Water log that was built before.');
  assert.equal(section(u, 'changed')[0].text, 'Take back a glass. Users have it now.');
  assert.equal(mailOf(u).subject, 'Water log: Your users got 1 change that was built before');
  // A tag from two days ago, seen now.
  const { results } = s.app.kanban;
  const row = s.app.kanban.q('SELECT * FROM bets WHERE project_id = ?').get(idOf(key));
  results.reached(s.app.kanban.projectRow(key), row, { how: 'tagged', tag: 'v2', at: old }, 'system', new Date().toISOString());
  assert.equal(section(await update(key), 'changed')[0].text, 'Take back a glass. Users have it now (v2).');
  await done(key, 'Something else');
  assert.match((await update(key)).headline, /^1 change in Water log is finished\. Your users got 1 bet that was built\.$/);
});

test('one bet with two results counts once, and a change that could not be taken back is said to be still in', async () => {
  const key = await lead();
  const b = await bet(key, 'A calendar', { big: true, smallest: 'One month' });
  await done(key, 'One month', { epic: b.epic });
  await next(key, 'ann');
  await check(key, 'not_enough', { after: { is: '14 commands', how: 'counted' }, follow_up: 'Show the weeks too' });
  await done(key, 'The weeks', { epic: b.epic });
  await next(key, 'ann');
  await check(key, 'helped');
  assert.match((await update(key)).headline, /Of what was built, 1 bet helped\.$/);

  const other = await lead();
  const bad = await bet(other, 'Remind them at noon');
  await done(other, 'Add a reminder', { epic: bad.epic });
  await next(other, 'ann');
  await check(other, 'no_help');
  sql("UPDATE tasks SET shelved = 1, status = 'backlog' WHERE id = (SELECT undo_id FROM bets WHERE project_id = ?)", idOf(other));
  assert.match(section(await update(other), 'changed')[0].text, /Taking it back didn't work, so it is still in\.$/);
});

test('standing still counts until agents could work again, and one agent that is out makes no day of its own', async () => {
  const key = await lead();
  const start = Date.parse(startOf(TODAY()));
  if (Date.now() - start > 2 * HOUR) {
    sql("INSERT INTO lead_rests (project_id, why, note, started_at, until) VALUES (?, 'usage', 'Every agent is out of usage', ?, ?)", idOf(key), new Date(start + 10 * 60_000).toISOString(), new Date(start + 70 * 60_000).toISOString());
    assert.match(section(await update(key), 'wrong')[0].text, /^It stood still for 1 h( 0 min)?, because no agent could work/);
    sql('DELETE FROM lead_rests WHERE project_id = ?', idOf(key));
  }
  await ok(post(`/api/projects/${key}/loop/resting`, { agent: 'ann', until: new Date(Date.now() + 100 * HOUR).toISOString(), reason: 'usage limit' }, 'ann'));
  for (const d of [1, 2, 3]) s.app.kanban.updates.tick(Date.now() + d * 24 * HOUR);
  assert.equal((await ok(s.call('GET', `/api/projects/${key}/updates`))).days.length, 1);
  // Both are out for 30 hours, and then nobody starts them again.
  await ok(post(`/api/projects/${key}/loop/resting`, { agent: 'bob', until: new Date(Date.now() + 30 * HOUR).toISOString(), reason: 'usage limit' }, 'bob'));
  // Nor while somebody has paused it.
  await ok(s.director('PATCH', `/api/projects/${key}/loop`, { status: 'paused' }));
  for (const d of [1, 2, 3]) s.app.kanban.updates.tick(Date.now() + d * 24 * HOUR);
  assert.equal((await ok(s.call('GET', `/api/projects/${key}/updates`))).days.length, 1);
  await ok(s.director('PATCH', `/api/projects/${key}/loop`, { status: 'running' }));
  for (const d of [1, 2, 3]) s.app.kanban.updates.tick(Date.now() + d * 24 * HOUR);
  assert.equal((await ok(s.call('GET', `/api/projects/${key}/updates`))).days.length, 2);
});

test('a day starts where the one before ended, so another time zone loses no work and tells none twice', async () => {
  for (const [was, becomes, hours] of [['Europe/Berlin', 'America/Los_Angeles', 9], ['America/Los_Angeles', 'Europe/Berlin', -9]]) {
    const key = await lead();
    const id = idOf(key);
    const zone = (name) => ok(s.director('PATCH', `/api/projects/${key}/loop`, { time_zone: name }));
    const { updates } = s.app.kanban;
    await zone(was);
    sql('DELETE FROM lead_days WHERE project_id = ?', id);
    for (const day of ['2026-01-05', '2026-01-06', '2026-01-09']) sql('INSERT INTO lead_days (project_id, day) VALUES (?, ?)', id, day);
    updates.tick(Date.parse(startOf('2026-01-06', 0, was)), id);
    const ended = startOf('2026-01-06', 0, was);
    assert.equal(updates.span(id, '2026-01-05').until, ended);
    await zone(becomes);
    assert.equal((Date.parse(startOf('2026-01-06', 0, becomes)) - Date.parse(ended)) / HOUR, hours);
    assert.deepEqual(updates.span(id, '2026-01-06'), { from: ended, until: startOf('2026-01-07', 0, becomes) }, becomes);
    assert.deepEqual(updates.span(id, '2026-01-05'), { from: startOf('2026-01-05', 0, becomes), until: ended }, 'one that is kept still ends when it did');
    assert.equal(updates.span(id, '2026-01-09').from, startOf('2026-01-09', 0, becomes), 'after days off it starts at midnight');
    // Finished between the two midnights: in one of the two updates.
    await done(key, 'Late work');
    sql('UPDATE tasks SET completed_at = ? WHERE project_id = ?', new Date(Date.parse(ended) + (hours > 0 ? 1 : -1) * HOUR / 2).toISOString(), id);
    const changes = (day) => section(updates.build(s.app.kanban.projectRow(key), updates.span(id, day)), 'changed').length;
    assert.deepEqual([changes('2026-01-05'), changes('2026-01-06')], hours > 0 ? [0, 1] : [1, 0]);
  }
  const key = await lead();
  midnight();
  assert.equal('until' in (await update(key, TODAY())), false);
  // As far as it goes: the 6th was over there before the 5th was over here, so it is empty and not back to front.
  sql("UPDATE lead_days SET day = '2026-01-05', data = json_set(data, '$.until', ?) WHERE project_id = ?", startOf('2026-01-06', 0, 'Pacific/Pago_Pago'), idOf(key));
  await ok(s.director('PATCH', `/api/projects/${key}/loop`, { time_zone: 'Pacific/Kiritimati' }));
  assert.deepEqual(s.app.kanban.updates.span(idOf(key), '2026-01-06'), { from: '2026-01-06T11:00:00.000Z', until: '2026-01-06T11:00:00.000Z' });
});

test('what needs a person and what went wrong are never left out, and agents that need the same thing share a line', async (t) => {
  const key = await lead();
  const id = idOf(key);
  const long = 'which is a long story that goes on for as long as anybody lets it'.repeat(3);
  for (let i = 0; i < 15; i++) await done(key, `Change ${i} ${long}`.slice(0, 190), { handoff: { untested: `Not ${i}: ${long}` } });
  for (let i = 0; i < 5; i++) await finding(key, `Finding ${i} ${long}`.slice(0, 190));
  const reason = "Nothing can be built: APP has no check that has to pass, and APP-1, which makes the first one, failed too often. Add a required check in the project's settings (the command that runs its tests), or move APP-1 to To Do. Then resume.";
  const fix = 'Check that the project exists and that the login has at least the Developer role in it. Make a token with the scope "api" in GitLab under Preferences, Access tokens, and put it into the environment of the runner as KANBAN_GITLAB_TOKEN. The merge is tried again by itself.';
  const agents = ['ann', 'bob', 'cat', 'dan', 'eve', 'fay', 'gus', 'hal'];
  await ok(s.director('PATCH', `/api/projects/${key}/loop`, { participants: agents.map((agent) => ({ agent, roles: ['plan', 'implement', 'review'] })), status: 'paused', stop_reason: `Somebody stopped it. ${long}`.slice(0, 200) }));
  const out = (agent, body) => ok(post(`/api/projects/${key}/loop/resting`, { agent, until: new Date(Date.now() + 100 * HOUR).toISOString(), ...body }, agent));
  for (const agent of agents.slice(0, 5)) await out(agent, { why: 'signed_out', reason: 'x', fix: 'run ann and sign in' });
  await out('fay', { why: 'broken', reason: `The disk is full. ${long}` });
  const fixes = ['start the lead again with a limit, such as npm run lead -- . --budget-tokens 2000000, or sign in with a plan', 'switch it on with npm run loop -- APP --enable, and then start the lead once more'];
  await out('gus', { why: 'uncapped', reason: 'x', fix: fixes[0] });
  await out('hal', { why: 'missing', reason: 'x', fix: fixes[1] });
  const at = new Date(Date.now() - 1000).toISOString();
  sql(LOOKED, id, '{"look":"research"}', '{"offline":true}', at, at, at);
  sql("INSERT INTO lead_turns (project_id, kind, question, about, agent, status, note, started_at, seen_at, ended_at) VALUES (?, 'look', 'q', '{}', 'ann', 'failed', ?, ?, ?, ?)", id, long, at, at, at);
  const given = await ok(post('/api/tasks', { project: key, title: long.slice(0, 190), status: 'todo' }, 'ann'));
  sql("UPDATE tasks SET status = 'backlog', shelved = 1 WHERE project_id = ? AND number = ?", id, given.number);
  sql("INSERT INTO activity (project_id, task_id, task_key, actor, action, detail, created_at) SELECT project_id, id, ?, 'system', 'shelved', '{}', ? FROM tasks WHERE project_id = ? AND number = ?", given.key, at, id, given.number);
  const u = await update(key);
  assert.ok(wordsToRead(u) <= MAX_WORDS, `${wordsToRead(u)}`);
  const part = (name) => u.sections.find((x) => x.id === name);
  assert.deepEqual([part('needs').items.length, part('needs').more, part('wrong').items.length, part('wrong').more], [5, undefined, 3, undefined]);
  const [paused, signedOut, broken, ...others] = part('needs').items.map((i) => i.text);
  assert.match(paused, /^The lead is paused: Somebody stopped it\./);
  assert.equal(signedOut, "ann, bob, cat and 2 more can't work now, because they are signed out. To put that right: run ann and sign in.");
  assert.match(broken, /^fay can't work now, and only tries again now and then: The disk is full\./);
  assert.deepEqual(others.map((o) => o.split('To put that right: ')[1]), fixes.map((f) => `${f}.`), 'what to do is said in full');
  assert.ok(part('changed').items.length >= 3 && part('changed').more, 'other parts are shorter for it');

  // With the longest texts of the board itself, which end with what to do, only these can make it longer.
  t.mock.method(s.app.kanban.jobs, 'heldMerges', () => [{ number: 1, problem: `This login may not do that. ${long}`, fix }]);
  await ok(s.director('PATCH', `/api/projects/${key}/loop`, { stop_reason: reason }));
  const full = await update(key);
  const needs = section(full, 'needs').map((i) => i.text);
  assert.equal(needs.length, 6);
  assert.equal(needs[0], `The lead is paused: ${reason}`);
  assert.ok(needs[5].startsWith('One accepted task waits for you: This login may') && needs[5].endsWith(`… ${fix}`), needs[5]);
  assert.ok(wordsToRead({ ...full, sections: full.sections.filter((x) => x.id !== 'needs') }) <= MAX_WORDS / 2);
});

test('a merge that waits for a person has a short reason and the whole of what to do', async (t) => {
  const key = await lead();
  const fix = 'Commit it, or move it away. The merge is tried again by itself.';
  t.mock.method(s.app.kanban.jobs, 'heldMerges', () => [{ number: 7, problem: `There is work that isn't committed in ${'a/long/folder '.repeat(30)}`, fix }, { number: 8, problem: 'x' }]);
  const [held] = section(await update(key), 'needs');
  assert.match(held.text, /^2 accepted tasks wait for you: There is work that isn't committed in (a\/long\/folder ?)+… Commit it, or move it away\. The merge is tried again by itself\.$/);
  assert.ok(held.text.length < 280, `${held.text.length}`);
  assert.deepEqual(held.refs.map((r) => r.task), [`${key}-7`, `${key}-8`]);
});

test('a sentence ends at its end, and not at a short form in it', async () => {
  const key = await lead();
  const ends = [
    ['People who drink something else, e.g. Tea or juice. More.', 'People who drink something else, e.g. Tea or juice.'],
    ['Teams of approx. five people. More.', 'Teams of approx. five people.'],
    ['Cooks, bakers etc. and their guests! More.', 'Cooks, bakers etc. and their guests!'],
  ];
  await proposed(key, ...ends.map(([helps], i) => ({ title: `Idea ${i}`, helps })));
  assert.deepEqual(section(await update(key), 'next').map((i) => / For: (.*?) (?:Not |Waits |It waits )/.exec(i.text)?.[1] ?? i.text), ends.map(([, first]) => first));
});

test('a rest is over at the time it was for, also when nobody asks for work until the next morning', async () => {
  const key = await lead();
  const project = s.app.kanban.projectRow(key);
  const at = (day, time) => `2026-01-0${day}T${time}:00.000Z`;
  const says = (from, until) => s.app.kanban.updates.wrong({ project, from: at(from, '00:00'), until: at(until, '00:00'), cut: (words) => words }).map((i) => i.text);
  const rest = (why, note, from, until, ended) => sql('INSERT INTO lead_rests (project_id, why, note, started_at, until, ended_at) VALUES (?, ?, ?, ?, ?, ?)', project.id, why, note, from, until, ended);
  rest('budget', 'the 5th is used up', at(5, '20:00'), at(6, '00:00'), at(6, '08:00'));
  rest('usage', 'out until 14:00', at(5, '12:00'), at(5, '14:00'), at(6, '09:00'));
  const first = ['It stood still for 4 h 0 min, because its budget was used up. the 5th is used up.', 'It stood still for 2 h 0 min, because no agent could work. out until 14:00.'];
  assert.deepEqual(says(5, 6), first);
  assert.deepEqual(says(6, 7), []);
  assert.deepEqual(says(5, 7), first, 'and on one page about both days');
  // One that ended early, by a higher budget, and one of its own on the next day.
  rest('budget', 'the 6th is used up', at(6, '22:00'), at(7, '00:00'), at(6, '22:30'));
  assert.deepEqual(says(6, 7), ['It stood still for 30 min, because its budget was used up. the 6th is used up.']);
});

test('a rest that goes on counts up to now, and not up to its end', async () => {
  const key = await lead();
  const now = Date.now();
  const iso = (hours) => new Date(now + hours * HOUR).toISOString();
  sql("INSERT INTO lead_rests (project_id, why, note, started_at, until) VALUES (?, 'usage', 'x', ?, ?)", idOf(key), iso(-1), iso(120));
  const [said] = s.app.kanban.updates.wrong({ project: s.app.kanban.projectRow(key), from: iso(-9), until: iso(15), cut: (words) => words });
  assert.match(said.text, /^It stood still for 1 h 0 min,/);
});

test('a lead that somebody stopped while it rested did not stand still because of its budget after that', async () => {
  const key = await lead();
  const [from, until] = ['2026-01-05T00:00:00.000Z', '2026-01-06T00:00:00.000Z'];
  const at = (time) => `2026-01-05T${time}:00.000Z`;
  const project = s.app.kanban.projectRow(key);
  const says = () => s.app.kanban.updates.wrong({ project, from, until, cut: (words) => words }).map((i) => i.text);
  const log = (action, detail, time) => sql("INSERT INTO activity (project_id, actor, action, detail, created_at) VALUES (?, 'x', ?, ?, ?)", project.id, action, JSON.stringify(detail), at(time));
  sql("INSERT INTO lead_rests (project_id, why, note, started_at, until) VALUES (?, 'budget', '15 of 15 minutes', ?, ?)", project.id, at('10:00'), '2026-01-06T08:00:00.000Z');
  assert.deepEqual(says(), ['It stood still for 14 h 0 min, because its budget was used up. 15 of 15 minutes.']);
  // Stopped after half an hour, going on at noon, and paused by itself twenty minutes later.
  log('loop_updated', { status: 'paused' }, '10:30');
  log('loop_updated', { status: 'stopped' }, '11:00');
  log('loop_updated', { status: 'running' }, '12:00');
  log('loop_paused', { reason: 'Stuck' }, '12:20');
  assert.deepEqual(says(), ['It stood still for 50 min, because its budget was used up. 15 of 15 minutes.']);
  log('loop_updated', { status: 'paused' }, '09:00');
  log('loop_started', {}, '10:15');
  assert.deepEqual(says(), ['It stood still for 35 min, because its budget was used up. 15 of 15 minutes.']);
});

test('the length holds for any language, for long words and for very short ones', async () => {
  for (const [name, w] of [['words', 'please sign in again and then do the following thing '], ['letters', 'a b c d e f g h i j k l m n o p q r s t '], ['Chinese', '请重新登录然后按照下面的步骤操作直到它可以工作为止。'], ['Thai', 'กรุณาลงชื่อเข้าใช้อีกครั้งแล้วทำตามขั้นตอนต่อไปนี้'], ['one word', 'x'.repeat(60)]]) {
    const key = await lead({}, { in_hands_when: 'delivered' });
    for (const a of ['ann', 'bob']) await ok(post(`/api/projects/${key}/loop/resting`, { agent: a, until: new Date(Date.now() + 5 * HOUR).toISOString(), why: 'signed_out', reason: w.repeat(8).slice(0, 290), fix: w.repeat(12).slice(0, 290) }, a));
    for (let i = 0; i < 10; i++) await done(key, `${w.repeat(12).slice(0, 180)}${i}`, { handoff: { untested: w.repeat(12).slice(0, 400) } });
    const u = await update(key);
    const said = [u.headline, ...u.sections.flatMap((x) => x.items.map((i) => i.text))].join('');
    assert.ok(wordsToRead(u) <= MAX_WORDS, `${name}: ${wordsToRead(u)}`);
    assert.ok(section(u, 'changed').length >= 3 && section(u, 'needs').length, name);
    if (name === 'Chinese' || name === 'Thai') assert.ok(said.length < 1500, `${name}: ${said.length} letters are more than a minute`);
  }
  const words = (headline) => wordsToRead({ headline, sections: [], used: {} });
  assert.equal(words('one two three'), 3);
  assert.equal(words('x'.repeat(250)), 10);
  assert.ok(words('请重新登录然后按照下面的步骤操作') >= 7);
  // As much as fits in English, in a third of the letters, and none of them cut in half.
  const key = await lead();
  await done(key, `a${'𠮷'.repeat(60)}`);
  assert.equal(section(await update(key), 'changed')[0].text, `a${'𠮷'.repeat(36)}…`);
});

test('names keep their signs, and only the marks of Markdown go', async () => {
  const key = await lead({ name: 'customer_billing_service' });
  for (const title of ['**Read** `load_all_rows` in C# and _say so_', 'Fix #12: 2 * 3 * 4 is __24__', '*Both* sides of a_b_c']) await done(key, title);
  const u = await update(key);
  assert.match(u.headline, /^3 changes in customer_billing_service are finished/);
  assert.deepEqual(section(u, 'changed').map((i) => i.text), ['Read load_all_rows in C# and say so.', 'Fix #12: 2 * 3 * 4 is 24.', 'Both sides of a_b_c.']);
});

test('a long name of a project breaks neither the page nor the title of the email', async () => {
  const update = { project: 'APP', name: 'Acme Inc. Site', day: '2026-12-23', headline: '3 changes in Acme Inc. Site are finished. 1 bet helped.', short: '3 changes are finished', used: {}, sections: [] };
  assert.equal(mailOf(update).subject, 'Acme Inc. Site: 3 changes are finished');
  assert.match(pageHtml(update), /main\{overflow-wrap:anywhere/);
});
