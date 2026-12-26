// What the look-through before the push of a lead's round lets go, what it stops, and what the pull request says (KB-222).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { startServer } from './helpers.js';
import { KEY, roundKit } from './round-kit.js';
import { workDir } from './runner-helpers.js';
import { buildTextPrompt, parseReply } from '../scripts/text-protocol.js';
import { forHost, roundBody } from '../src/pull-request.js';
import { namesAnother, privateFinder } from '../src/private.js';

let s;
const { run, get, commitOn, review, next, answer, round, build, prepare, fixesOf, publicRound, neighbour, everything, passed, fixText, byHand } = roundKit(() => s);
before(async () => {
  s = await startServer();
});
after(async () => {
  await s.close();
  fs.rmSync(workDir, { recursive: true, force: true });
});

const textOf = (host) => host.pulls.map((p) => `${p.title}\n${p.body}`).join('\n');
const again = () => s.app.kanban.q("UPDATE runner_jobs SET not_before = NULL WHERE kind = 'round'").run();
const settings = async (key, patch, who = null) => (who ? s.call('PATCH', `/api/projects/${key}`, patch, who) : s.director('PATCH', `/api/projects/${key}`, patch));
const problemOf = async (key) => {
  const { problem = '', fix = '' } = await round(key);
  return `${problem}. ${fix}`;
};
// Puts files on the main branch, here and on the git host, and lets the lead's branch start from there.
function onMainFirst({ repo, host }, files) {
  repo.commit(files, 'On the main branch');
  host.git('fetch', '-q', repo.dir, 'main:main');
  repo.git('update-ref', 'refs/remotes/origin/main', 'main');
  repo.git('update-ref', 'refs/heads/lead', 'main');
}
// Hands in a task: {status, body}. files: what it changes, or null for nothing.
async function handIn(key, repo, task, files, extra = {}, agent = 'ann') {
  assert.equal((await s.call('POST', `/api/tasks/${task}/claim`, {}, agent)).status, 200);
  const work = files ? { commit: commitOn(repo, `kanban/${task.toLowerCase()}`, files, 'lead') } : { no_code: true };
  return s.call('POST', `/api/tasks/${task}/submit`, { summary: 'looked at it', checks: [{ name: 'test', passed: true }], ...work, ...extra }, agent);
}
const openFix = async (key) => (await fixesOf(key)).find((f) => f.status !== 'done');

// ---------------------------------------------------------------- what a commit says whose history stays here

test('with a history that was left behind by hand, and no rounds on the board, the pull request says only how many commits no task brought', async (t) => {
  const { key, repo, host, opts } = await publicRound(t);
  byHand(repo, { 'd.txt': 'plan\n' }, 'Secret plan of customer Blauwal');
  byHand(repo, { 'd.txt': 'clean\n' }, 'Take customer Blauwal out');
  const cut = repo.git('rev-parse', 'lead');
  const squash = repo.git('commit-tree', `${cut}^{tree}`, '-p', 'main', '-m', 'As one commit');
  repo.git('update-ref', 'refs/heads/main', squash);
  repo.git('reset', '-q', '--hard');
  host.git('fetch', '-q', repo.dir, 'main:main');
  repo.git('update-ref', 'refs/remotes/origin/main', squash);
  repo.git('update-ref', 'refs/heads/lead', repo.git('commit-tree', `${cut}^{tree}`, '-p', cut, '-p', squash, '-m', 'Take in what went to the main branch'));
  const task = await build(key, repo, { 'two.txt': '2\n' }, { opts });
  assert.equal((await prepare(key, opts)).state, 'review');
  assert.match(textOf(host), /Commits that belong to no task\n\n2 commits\. The history of this round stays on the machine/);
  assert.doesNotMatch(`${textOf(host)}\n${everything(host)}`, /Blauwal/);

  // The final review sees the whole list. What it quotes of that stays off the pull request too, before and after the merge.
  const turn = await next(key, 'bob');
  assert.equal(turn.history_stays_here, true);
  assert.deepEqual(turn.commits_without_a_task.map((c) => c.subject).sort(), ['Secret plan of customer Blauwal', 'Take customer Blauwal out']);
  await answer(turn, 'bob', { verdict: 'changes', reason: 'What is "Secret plan of\ncustomer Blauwal"?', tasks: [{ task, reason: 'See take customer Blauwal out.' }] });
  await run(key, s, opts);
  assert.match(textOf(host), /Final review: changes needed[\s\S]*what a commit says that stays here/);
  assert.doesNotMatch(textOf(host), /Blauwal/);
  await build(key, repo, { 'two.txt': '3\n' }, { task, opts });
  assert.equal((await prepare(key, opts)).state, 'review');
  await answer(await next(key, 'bob'), 'bob', { verdict: 'pass', reason: 'Fine, also "Secret plan of customer Blauwal".' });
  await run(key, s, opts);
  assert.equal((await round(key)).state, 'merged');
  assert.match(textOf(host), /Final review: passed/);
  assert.doesNotMatch(`${textOf(host)}\n${everything(host)}`, /Blauwal/);
});

test('a held-back round that is checked again after the other project got another name says nothing of its commits', async (t) => {
  const { key, repo, host, other, opts } = await publicRound(t);
  byHand(repo, { 'd.txt': 'd\n' }, 'Draft for Quiet Harbour, do not show');
  const task = await build(key, repo, { 'one.txt': '1\n' }, { opts });
  assert.equal((await prepare(key, opts)).state, 'review');
  assert.match(textOf(host), /\n\nOne commit\. The history of this round stays/);
  await answer(await next(key, 'bob'), 'bob', { verdict: 'changes', reason: 'More.', tasks: [{ task, reason: 'Two.' }] });
  assert.equal((await settings(other, { name: 'Something Else' })).status, 200);
  await build(key, repo, { 'one.txt': '2\n' }, { task, opts });
  assert.equal((await prepare(key, opts)).state, 'review');
  assert.doesNotMatch(`${textOf(host)}\n${everything(host)}`, /Quiet Harbour|do not show/);
  await passed(key, opts);
  assert.doesNotMatch(`${textOf(host)}\n${everything(host)}`, /Quiet Harbour|do not show/);
});

// ---------------------------------------------------------------- words that aren't another project

test('a name or key that the main branch shows already stops nothing, and a key or token that it shows does', async (t) => {
  const kit = await publicRound(t);
  const { key, repo, host, opts } = kit;
  await neighbour('GLYPH', 'Glyphs');
  await neighbour('KILN', 'Kiln thing');
  await neighbour('PLUME', 'Plume thing');
  onMainFirst(kit, { 'README.md': 'Works with Quiet Harbour.\nSaved as glyph-8.\n', 'kiln/a.txt': 'a\n', 'token.txt': `${KEY}\n` });
  await build(key, repo, { 'README.md': 'Works well with quiet-harbour.\nGLYPH-8 and glyph-9 too.\n', 'kiln/b.txt': 'see kiln/a.txt\n' }, { opts });
  assert.equal((await prepare(key, opts)).state, 'review', JSON.stringify(await fixesOf(key)));
  assert.equal(host.git('rev-list', '--count', `main..${host.pulls[0].head.ref}`), repo.git('rev-list', '--count', 'main..lead'), 'the history goes along');
  await passed(key, opts);

  await build(key, repo, { 'plume.txt': 'plume/x\n' }, { opts });
  await build(key, repo, { 'other.txt': `${KEY}\n` }, { opts });
  assert.equal((await prepare(key, opts)).state, 'changes');
  const told = await fixText(key);
  assert.match(told, /name of another project in plume\.txt:1/, 'one that the main branch does not show');
  assert.match(told, /key or token in other\.txt:1/);
  // Whoever fixes it is asked who brought it in: the runner says where it is, and not since when.
  const fix = await get((await openFix(key)).key);
  assert.equal(fix.caused_by, undefined);
  assert.match(fix.description, /The runner can't tell which task brought this in\. Once you know, say it in `caused_by`/);
  assert.deepEqual(fix.criteria.map((c) => c.text).slice(1), ['caused_by names the finished task that brought this in, or says older']);
});

test('a word that one agent calls ordinary, and another one accepts as such, stops no round any more, and before that it does', async (t) => {
  const { key, repo, host, opts } = await publicRound(t);
  await neighbour('CALX', 'Calendar');
  await neighbour('UTF', 'Under the fig');
  await build(key, repo, { 'a.js': 'const calendar = open(calendar);\n', 'b.txt': 'in utf-8, or UTF-8\n' }, { opts });
  assert.equal((await prepare(key, opts)).state, 'changes');
  const fix = await openFix(key);
  assert.match(await fixText(key), /ordinary_words/);
  assert.doesNotMatch(await fixText(key), /Under the fig|CALX/, 'not which project it is');

  // Only what stops a round can be one. The answer doesn't repeat what it was given.
  for (const word of [KEY, '/Users/ann/x', `${process.env.HOME}/x`, 'const calendar', 'nonsense']) {
    const res = await handIn(key, repo, fix.key, null, { ordinary_words: [word] });
    assert.equal(res.status, 400, word);
    assert.ok(!JSON.stringify(res.body).includes(word));
    assert.equal((await s.call('POST', `/api/tasks/${fix.key}/release`, {}, 'ann')).status, 200);
  }
  assert.equal((await handIn(key, repo, fix.key, null, { ordinary_words: ['calendar', 'utf-8'] })).status, 200);
  assert.deepEqual((await get(fix.key)).handoff.ordinary_words, ['calendar', 'utf-8']);

  // Neither the agent itself nor a setting makes it so, and whoever accepts it has to say why.
  assert.equal((await settings(key, { ordinary_words: ['calendar'] }, 'ann')).status, 403);
  assert.equal((await review(fix.key, 'accept', 'ann')).status, 403);
  const silent = await s.call('POST', `/api/tasks/${fix.key}/review`, { verdict: 'accept' }, 'bob');
  assert.equal(silent.status, 400);
  assert.match(silent.body.error, /"calendar", "utf-8" are only words in this project/);
  assert.equal((await s.call('POST', `/api/tasks/${fix.key}/review`, { verdict: 'changes', feedback: 'Look again.' }, 'bob')).status, 200);
  assert.deepEqual((await s.call('GET', `/api/projects/${key}`)).body.ordinary_words, []);
  const find = () => privateFinder(s.app.kanban.rounds.others(s.app.kanban.projectRow(key).id));
  assert.ok(find()('const calendar'));

  assert.equal((await handIn(key, repo, fix.key, null, { ordinary_words: ['calendar', 'utf-8'] })).status, 200);
  assert.equal((await s.call('POST', `/api/tasks/${fix.key}/review`, { verdict: 'accept', feedback: 'Looked at both: only words.' }, 'bob')).status, 200);
  assert.deepEqual((await s.call('GET', `/api/projects/${key}`)).body.ordinary_words, ['calendar', 'utf-8']);
  const events = (await s.call('GET', `/api/activity?project=${key}`)).body;
  assert.deepEqual(events.find((e) => e.action === 'ordinary_words_agreed').detail, { words: ['calendar', 'utf-8'], said_by: 'ann' });
  assert.equal((await prepare(key, opts)).state, 'review');
  assert.equal(host.pushes().length, 1);
  await passed(key, opts);
  assert.equal(host.git('show', 'main:a.js'), 'const calendar = open(calendar);');

  // Other places of the same words go too, in the text as well; another number of the key doesn't.
  assert.equal(find()('the Calendar'), null);
  assert.ok(find()('utf-16'));
});

test('a person takes a word back in the settings, and then it stops a round again', async (t) => {
  const { key, repo, opts } = await publicRound(t);
  await neighbour('RCPT', 'Recipes');
  assert.equal((await settings(key, { ordinary_words: [KEY] })).status, 400);
  assert.equal((await settings(key, { ordinary_words: ['/home/ann/x'] })).status, 400);
  assert.deepEqual((await settings(key, { ordinary_words: ['Recipes', 'recipes', ' other  word '] })).body.ordinary_words, ['Recipes', 'other word']);
  await build(key, repo, { 'a.txt': 'recipes\n' }, { title: 'List the recipes', opts });
  assert.equal((await prepare(key, opts)).state, 'review');
  await answer(await next(key, 'bob'), 'bob', { verdict: 'changes', reason: 'More.', fixes: [{ title: 'Two', description: 'Two.', criteria: ['two'], caused_by: 'older' }] });
  assert.deepEqual((await settings(key, { ordinary_words: [] })).body.ordinary_words, []);
  const list = (await s.call('GET', `/api/tasks?project=${key}&status=todo`)).body;
  await build(key, repo, { 'b.txt': 'b\n' }, { task: list[0].key, opts });
  assert.equal((await prepare(key, opts)).state, 'changes');
  assert.match(await fixText(key), /name of another project in a\.txt:1/);
});

// ---------------------------------------------------------------- the same finding twice

test('what is found twice in a row holds the round, without the same task and without the checks, until it is gone', async (t) => {
  const { key, repo, host, opts } = await publicRound(t);
  await build(key, repo, { 'a.txt': 'for Quiet Harbour\n', 'b.txt': 'for Quiet Harbour\n' }, { opts });
  assert.equal((await prepare(key, opts)).state, 'changes');

  // A part of it is gone: that is progress, so what is left becomes a task.
  await build(key, repo, { 'b.txt': 'clean\n' }, { task: (await openFix(key)).key, opts });
  assert.equal((await prepare(key, opts)).state, 'changes');
  assert.equal((await fixesOf(key)).length, 2);

  // Nothing is gone, although the line has moved.
  await build(key, repo, { 'a.txt': 'x\nfor Quiet Harbour\n' }, { task: (await openFix(key)).key, opts });
  const held = await prepare(key, opts);
  assert.equal(held.state, 'preparing');
  assert.match(held.problem, /would still publish what must not be: the name of another project in a\.txt:2\. .* the same task isn't made again/);
  assert.match(held.fix, /takes it out of the files\..*ordinary_words/);
  assert.match((await s.call('GET', `/api/projects/${key}/lead`)).body.rounds.latest.fix, /project settings/);
  for (let i = 0; i < 2; i++) {
    again();
    await run(key, s, opts);
    assert.equal((await round(key)).state, 'preparing');
  }
  assert.equal((await fixesOf(key)).length, 2);
  assert.equal(host.pushes().length, 0);
  const waits = (await s.call('GET', `/api/activity?project=${key}`)).body.filter((e) => e.action === 'round_waits');
  assert.equal(waits.length, 1, 'said once');

  await build(key, repo, { 'a.txt': 'clean\n' }, { opts });
  again();
  assert.equal((await prepare(key, opts)).state, 'review');
  assert.doesNotMatch(everything(host), /Quiet Harbour/);
});

test('while a round is held for what was found, its checks do not run, and a person can let it go with a word in the settings', async (t) => {
  const { key, repo, opts } = await publicRound(t);
  await neighbour('TIMR', 'Timer');
  await build(key, repo, { 'a.js': 'const timer = 1\n' }, { opts });
  assert.equal((await prepare(key, opts)).state, 'changes');
  assert.equal((await handIn(key, repo, (await openFix(key)).key, null)).status, 200);
  assert.equal((await s.call('POST', `/api/tasks/${(await openFix(key)).key}/review`, { verdict: 'accept', feedback: 'Nothing to do.' }, 'bob')).status, 200);
  await prepare(key, opts);
  assert.match(await problemOf(key), /would still publish/);
  const { id } = s.app.kanban.q("SELECT id FROM runner_jobs WHERE kind = 'round' AND status = 'queued' ORDER BY id DESC LIMIT 1").get();
  assert.deepEqual(JSON.parse(s.app.kanban.q('SELECT result FROM runner_jobs WHERE id = ?').get(id).result).checks, [], 'the checks did not run');
  assert.equal((await settings(key, { ordinary_words: ['timer'] })).status, 200);
  again();
  await run(key, s, opts);
  assert.equal((await round(key)).state, 'review');
});

// ---------------------------------------------------------------- the text

test('a home folder anywhere, and names with # or @ or after "Fixes", never get into the pull request, at any step', async (t) => {
  const { key, repo, host, opts } = await publicRound(t);
  await neighbour('QZ', 'Zebra Game #2');
  await neighbour('PQX', '@lantern/ui');
  const was = process.env.HOME;
  process.env.HOME = '/homes/jo';
  t.after(() => {
    process.env.HOME = was;
  });
  const named = 'Fixes QZ-12 as in Zebra Game #2, taken from @lantern/ui in /homes/jo/work/app, see /homes/jo.';
  const none = /QZ|Zebra|lantern|homes/i;
  const task = await build(key, repo, { 'one.txt': '1\n' }, { title: named, summary: named, opts });
  assert.equal((await prepare(key, opts)).state, 'review', JSON.stringify(await fixesOf(key)));
  assert.match(textOf(host), /Fixes another project as in another project, taken from another project in \(a local path\)/);
  assert.doesNotMatch(textOf(host), none);

  await answer(await next(key, 'bob'), 'bob', { verdict: 'changes', reason: named, tasks: [{ task, reason: named }] });
  await run(key, s, opts);
  assert.match(textOf(host), /Final review: changes needed[\s\S]*a local path/);
  assert.doesNotMatch(textOf(host), none, 'the note');

  await build(key, repo, { 'one.txt': '2\n' }, { task, title: named, summary: named, opts });
  assert.equal((await prepare(key, opts)).state, 'review');
  await answer(await next(key, 'bob'), 'bob', { verdict: 'pass', reason: named });
  await run(key, s, opts);
  assert.equal((await round(key)).state, 'merged');
  assert.match(textOf(host), /Final review: passed[\s\S]*a local path/);
  assert.doesNotMatch(textOf(host), none, 'the merge');
});

test('the task that takes a finding out, and why the round went back for it, say nothing of it in public', async (t) => {
  const { key, repo, host, opts } = await publicRound(t);
  const task = await build(key, repo, { 'one.txt': '1\n' }, { opts });
  assert.equal((await prepare(key, opts)).state, 'review');
  await answer(await next(key, 'bob'), 'bob', { verdict: 'changes', reason: 'More.', tasks: [{ task, reason: 'Two.' }] });
  await build(key, repo, { 'one.txt': 'for Quiet Harbour\n' }, { task, opts });
  assert.equal((await prepare(key, opts)).state, 'changes');
  await run(key, s, opts);
  assert.match(textOf(host), /Final review: changes needed\n\nSomething in it has to change before it can go on\./);
  const quiet = /another project|one\.txt|must not be|look-through/;
  assert.doesNotMatch(textOf(host), quiet);
  const fix = await openFix(key);
  assert.doesNotMatch(fix.title, /another project|one\.txt/, 'the title is in the message of the merge commit');

  await build(key, repo, { 'one.txt': 'clean\n' }, { task: fix.key, summary: 'Took the name of another project out of one.txt', opts });
  assert.equal((await prepare(key, opts)).state, 'review');
  assert.match(textOf(host), new RegExp(`- \\*\\*${fix.key}: Get the round ready for the main branch\\*\\*`));
  assert.doesNotMatch(textOf(host), quiet);
  await answer(await next(key, 'bob'), 'bob', { verdict: 'changes', reason: 'No.', tasks: [{ task: fix.key, reason: 'It is still in one.txt.' }] });
  await run(key, s, opts);
  assert.match(textOf(host), new RegExp(`- \\*\\*${fix.key}\\*\\*: it is not done yet`));
  assert.doesNotMatch(textOf(host), quiet);
});

test('a task that the final review sent back and that is deleted then does not stop the round, and what it was about stays as public as it was', async (t) => {
  const { key, repo, host, opts } = await publicRound(t);
  const [plain, old] = [await build(key, repo, { 'one.txt': '1\n' }, { opts }), await build(key, repo, { 'two.txt': '2\n' }, { opts })];
  const secret = await build(key, repo, { 'three.txt': 'for Quiet Harbour\n' }, { opts });
  assert.equal((await prepare(key, opts)).state, 'changes');
  const fix = await openFix(key);
  await build(key, repo, { 'three.txt': 'clean\n' }, { task: fix.key, opts });
  assert.equal((await prepare(key, opts)).state, 'review');
  const tasks = [[plain, 'The one is wrong.'], [old, 'The two is wrong.'], [fix.key, 'It is still in three.txt.']].map(([task, reason]) => ({ task, reason }));
  await answer(await next(key, 'bob'), 'bob', { verdict: 'changes', reason: 'No.', tasks });
  await run(key, s, opts);
  assert.match(textOf(host), new RegExp(`- \\*\\*${fix.key}\\*\\*: it is not done yet`));

  // A review from before KB-222 doesn't say of a task whether its reason is for the public.
  const { id, reviews } = s.app.kanban.q('SELECT id, reviews FROM rounds WHERE number = 1 AND project_id = ?').get(s.app.kanban.projectRow(key).id);
  const said = JSON.parse(reviews);
  delete said.at(-1).tasks[1].look_through;
  s.app.kanban.q('UPDATE rounds SET reviews = ? WHERE id = ?').run(JSON.stringify(said), id);
  for (const { task } of tasks) assert.equal((await s.director('DELETE', `/api/tasks/${task}`)).status, 200);

  await build(key, repo, { 'four.txt': '4\n' }, { opts });
  const now = await prepare(key, opts);
  assert.equal(now.state, 'review', JSON.stringify(now));
  assert.ok(now.tasks.includes(secret));
  const text = textOf(host);
  assert.match(text, new RegExp(`Earlier review: changes needed\\n\\nNo\\.\\n- \\*\\*${plain}\\*\\*: The one is wrong\\.\\n- \\*\\*${old}\\*\\*: it is not done yet\\n- \\*\\*${fix.key}\\*\\*: it is not done yet`));
  assert.doesNotMatch(text, /three\.txt|The two/);
  await passed(key, opts);
});

// ---------------------------------------------------------------- the parts by themselves

test('names are found whatever makes text harmless on a git host does to them, and text can go through it twice', () => {
  const about = { keys: ['QZ', 'OTHER'], names: ['Zebra Game #2', '@lantern/ui', 'Quiet Harbour'], home: '/homes/jo' };
  const cases = {
    'Fixes QZ-12, closes OTHER-3': 'Fixes another project, closes another project',
    'see Zebra Game #2 and @lantern/ui': 'see another project and another project',
    'Quiet<!-- so --> Harbour': 'another project',
    'in /homes/jo/a b/c.txt or /homes/jo2': 'in (a local path) or /homes/jo2',
    'thanks @ann for #12': 'thanks @<!-- -->ann for #<!-- -->12',
  };
  for (const [text, out] of Object.entries(cases)) {
    assert.equal(forHost(text, about), out);
    assert.equal(forHost(forHost(text, about), about), out);
  }
});

test('each harmless line is left alone once its word is agreed to, and the project itself is still found by its number', () => {
  const harmless = [
    ['CALX', 'Calendar', 'const calendar = openCalendar(calendar);', 'calendar'],
    ['IOS', 'Pocket thing', 'cd ios/App && pod install', 'ios'],
    ['TODO', 'Errands', '// TODO: later, see TODO/list', 'TODO'],
    ['UTF', 'Under the fig', 'encoding utf-8', 'utf-8'],
    ['SHA', 'Shanty', 'uses SHA-256', 'sha'],
    ['COL', 'Collage', '<div class="col-6">', 'col'],
    ['REACTX', 'React', '"react": "19"', 'react'],
    ['BIN', 'Bin packer', '#!/usr/bin/env node', 'bin'],
  ];
  for (const [key, name, text, word] of harmless) {
    const about = { keys: [key], names: [name] };
    assert.ok(privateFinder(about)(text), text);
    assert.ok(namesAnother(word, about), word);
    const agreed = { ...about, ordinary: [word], home: '/homes/jo' };
    assert.equal(privateFinder(agreed)(text), null, text);
    assert.equal(privateFinder(agreed)(`${text} ${KEY}`), 'a key or token');
    assert.equal(privateFinder(agreed)(`${text} /homes/jo/x`), 'a path in your home folder');
  }
  assert.ok(privateFinder({ keys: ['REACTX'], names: ['React'], ordinary: ['react'] })('as REACTX-12 says'));
  assert.ok(privateFinder({ keys: ['UTF'], names: [], ordinary: ['utf-8'] })('as UTF-12 says'));
  // Not even as the name of a project.
  assert.ok(privateFinder({ keys: [], names: [KEY], ordinary: [KEY] })(KEY));
  assert.equal(namesAnother(KEY, { names: [KEY] }), false);
});

test('how many commits there are is said in full, also past the ones that are listed', () => {
  const loose = [...Array.from({ length: 20 }, (_, i) => ({ sha: `${i}`.padStart(10, '0'), subject: `Draft number ${i}` })), { sha: '', subject: 'and 5 more' }];
  assert.match(roundBody({ intro: 'x', loose, held: true }, []), /\n\n25 commits\. /);
  assert.match(roundBody({ intro: 'x', loose }, []), /Draft number 19\n- and 5 more/);
});

test('an agent that only answers in text can say it too', () => {
  assert.deepEqual(parseReply('SUMMARY: Looked.\nORDINARY_WORDS: `calendar`, "utf-8"\nNO_CODE').ordinary_words, ['calendar', 'utf-8']);
  for (const nothing of ['ORDINARY_WORDS: none', 'ORDINARY_WORDS: <only for words>', '']) assert.equal(parseReply(`SUMMARY: Looked.\n${nothing}`).ordinary_words, undefined);
  const at = { project: 'AB', agent: 'ann' };
  const task = { key: 'AB-1', title: 'x', criteria: [], external_id: 'lead:look-through:1.1' };
  assert.match(buildTextPrompt({ action: 'implement', task }, at), /^ORDINARY_WORDS: /m);
  assert.doesNotMatch(buildTextPrompt({ action: 'implement', task: { ...task, external_id: null } }, at), /ORDINARY_WORDS/);
});
