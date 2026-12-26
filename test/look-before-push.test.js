// Ways past the look-through before the push of a lead's round, and what looks like one and is harmless (KB-223).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { startServer, tempRepo } from './helpers.js';
import { KEY, roundKit } from './round-kit.js';
import { workDir } from './runner-helpers.js';
import { unpublishable } from '../scripts/runner.js';
import { buildTextPrompt, parseReply, unnamedWords } from '../scripts/text-protocol.js';
import { isSecret, namesAnother, OTHER_FOLDER, OTHER_PROJECT, privateFinder, withoutPrivate } from '../src/private.js';
import { roundBody, withoutSubjects } from '../src/pull-request.js';

let s;
const { run, get, commitOn, next, answer, round, build, prepare, fixesOf, publicRound, neighbour, everything, passed, fixText, byHand } = roundKit(() => s);
before(async () => {
  s = await startServer();
});
after(async () => {
  await s.close();
  fs.rmSync(workDir, { recursive: true, force: true });
});

const NAME = 'Quiet Harbour';
const about = { names: [NAME, 'Müller App'] };
const binary = (text) => Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(text), Buffer.from([0])]);

// A repo with a first commit, for one look: {repo, base, merge(files): merges branch "side" and puts these files in with it, look(opts)}.
function history(t, files = { 'a.txt': 'a\n' }) {
  const repo = tempRepo({ named: true });
  t.after(() => repo.remove());
  const base = repo.commit(files, 'Start');
  const side = (changed = { 'side.txt': 's\n' }) => {
    repo.git('checkout', '-q', '-b', 'side', base);
    repo.commit(changed, 'On the side');
    repo.git('checkout', '-q', 'main');
  };
  const merge = (put) => {
    try {
      repo.git('merge', '-q', '--no-ff', '--no-commit', 'side');
    } catch {
      // A conflict: `put` resolves it.
    }
    return repo.commit(put, 'Merge the side');
  };
  return { repo, base, side, merge, look: (opts, from = base, names = about) => unpublishable(repo.dir, from, repo.git('rev-parse', 'HEAD'), names, opts) };
}

// ---------------------------------------------------------------- what git doesn't show

test('a file that only a merge brought in and a later commit took out is read, whatever kind of file it is', async (t) => {
  for (const [what, file, content, more = {}] of [
    ['a binary file with a name', 'logo.bin', binary(`for ${NAME}`)],
    ['a binary file with a key', 'blob.bin', binary(KEY)],
    ['a file with -diff', 'my.lock', `for ${NAME}\n`, { '.gitattributes': '*.lock -diff\n' }],
    ['a plain file', 'n.txt', `one\nfor ${NAME}\n`],
  ]) {
    const { repo, side, merge, look } = history(t, { 'a.txt': 'a\n', ...more });
    side();
    repo.commit({ 'main.txt': 'm\n' }, 'Beside it');
    const sha = merge({ [file]: content });
    repo.commit({ [file]: null }, 'Take it out');
    const { files, history: found } = await look();
    assert.deepEqual(files, [], what);
    assert.equal(found.length, 1, what);
    assert.match(found[0], new RegExp(`^(the name of another project|a key or token) in ${file.replace('.', '\\.')}:\\d in commit ${sha.slice(0, 10)}$`), what);
  }
});

test('of a file that both sides of a merge changed, only what none of them has counts', async (t) => {
  // The key is on the main branch already, and nobody in this history put it there.
  const conf = (...ends) => binary(`${KEY}\n${ends.join('\n\n\n\n\n')}\n`);
  const { repo, side, merge, look } = history(t, { 'conf.bin': conf('a', 'b'), 'conf.txt': `${KEY}\na\n\n\n\n\nb\n` });
  side({ 'conf.bin': conf('a', 'B'), 'conf.txt': `${KEY}\na\n\n\n\n\nB\n` });
  repo.commit({ 'conf.bin': conf('A', 'b'), 'conf.txt': `${KEY}\nA\n\n\n\n\nb\n` }, 'Beside it');
  merge({ 'conf.bin': conf('A', 'B') });
  assert.deepEqual((await look()).history, []);
  repo.git('checkout', '-q', '-b', 'again', 'HEAD~1');
  merge({ 'conf.bin': conf('A', 'B', NAME) });
  repo.commit({ 'conf.bin': conf('A', 'B') }, 'Take it out');
  assert.match((await look()).history.join(), /^the name of another project in conf\.bin:\d+ in commit [0-9a-f]{10}$/);
});

test('a commit that `git replace` hides is seen as it is pushed', async (t) => {
  const { repo, look } = history(t);
  const bad = repo.commit({ 'b.txt': `for ${NAME}\n` }, 'Add b');
  repo.git('checkout', '-q', '-b', 'other', 'HEAD~1');
  const good = repo.commit({ 'b.txt': 'fine\n' }, 'Add b');
  repo.git('checkout', '-q', 'main');
  repo.commit({ 'b.txt': null }, 'Take it out');
  repo.git('replace', bad, good);
  assert.deepEqual((await look()).history, [`the name of another project in b.txt:1 in commit ${bad.slice(0, 10)}`]);
});

test('messages are read whatever the settings of git say, with those of signed tags, and none hides a part of itself', async (t) => {
  for (const [what, message, settings = {}] of [
    ['UTF-16', 'As in the Müller App', { 'i18n.logOutputEncoding': 'UTF-16' }],
    ['Latin-1', 'As in the Müller App', { 'i18n.logOutputEncoding': 'ISO-8859-1' }],
    ['shown signatures', `For ${NAME}`, { 'log.showSignature': 'true' }],
    ['a control character by itself', `Fine\n\n\x02\nfor ${NAME}`],
    ['another one', `Fine\n\n\x01for ${NAME}`],
  ]) {
    const { repo, look } = history(t);
    for (const [name, value] of Object.entries(settings)) repo.git('config', name, value);
    const sha = repo.commit({ 'b.txt': 'b\n' }, message);
    assert.deepEqual((await look()).history, [`the name of another project in the message of commit ${sha.slice(0, 10)}`], what);
  }

  // As git writes it for a signed tag, which needs no key here.
  const { repo, side, merge, look } = history(t);
  side();
  repo.commit({ 'main.txt': 'm\n' }, 'Beside it');
  merge({});
  const tagged = (message, by = 't') => {
    const tag = [`object ${repo.git('rev-parse', 'side')}`, 'type commit', 'tag v1', `tagger ${by} <t@t> 1 +0000`, '', message, '-----BEGIN PGP SIGNATURE-----', '', 'abc', '-----END PGP SIGNATURE-----'].join('\n ');
    const commit = repo.git('cat-file', 'commit', 'main').replace(/^committer .*$/m, `$&\nmergetag ${tag}`);
    const sha = execFileSync('git', ['-C', repo.dir, 'hash-object', '-t', 'commit', '-w', '--stdin'], { input: `${commit}\n`, encoding: 'utf8' }).trim();
    repo.git('checkout', '-q', '--detach', sha);
    return sha;
  };
  const sha = tagged(`First\n \n for ${NAME}`);
  assert.deepEqual((await look()).history, [`the name of another project in the message of a tag that commit ${sha.slice(0, 10)} merged`]);
  tagged('Fine', NAME);
  assert.deepEqual((await look()).history, [], 'who made it is no finding, as with commits');
});

test('a history that changes more files than fit into 64 MB of names is looked through to its end', async (t) => {
  const { repo, base, look } = history(t);
  const git = (input, ...args) => execFileSync('git', ['-C', repo.dir, ...args], { input, encoding: 'utf8', maxBuffer: 1 << 28 }).trim();
  const empty = git('', 'hash-object', '-w', '--stdin');
  // Few and empty files, whose path is long: each is named in full.
  let tree = git([...Array.from({ length: 17_000 }, (_, i) => `100644 blob ${empty}\tf${i}`), `100644 blob ${empty}\tz-quiet-harbour`].join('\n'), 'mktree');
  for (let i = 0; i < 16; i++) tree = git(`040000 tree ${tree}\t${'d'.repeat(250)}\n`, 'mktree');
  const many = git('', 'commit-tree', tree, '-p', base, '-m', 'Many');
  repo.git('update-ref', 'refs/heads/main', git('', 'commit-tree', `${base}^{tree}`, '-p', many, '-m', 'None'));
  const { files, history: found } = await look();
  assert.deepEqual(files, []);
  assert.deepEqual(found, [`the name of another project in the name of a file in commit ${many.slice(0, 10)}`]);
});

// ---------------------------------------------------------------- history that stays here

test('a history that was held back is not read again, and neither is any where the files are stopped', async (t) => {
  const { repo, look } = history(t);
  repo.commit({ 'b.txt': 'some words of its own\n' }, 'Add b');
  const gone = repo.git('rev-parse', 'HEAD:b.txt');
  repo.commit({ 'b.txt': null }, 'Take it out');
  const head = repo.git('rev-parse', 'HEAD');
  // Whoever reads that commit now fails.
  fs.rmSync(path.join(repo.dir, '.git', 'objects', gone.slice(0, 2), gone.slice(2)));
  await assert.rejects(look(), /git/);
  assert.deepEqual(await look({ held: [head] }), { files: [], history: [`history that was held back before, up to ${head.slice(0, 10)}`] });
  repo.commit({ 'c.txt': `for ${NAME}\n` }, 'Add c');
  assert.deepEqual((await look()).files, ['the name of another project in c.txt:1']);
});

test('a round that was held back and squashed by the git host stays private, also on a board that lost its rounds', async (t) => {
  const { key, repo, host, other, opts } = await publicRound(t);
  await build(key, repo, { 'one.txt': `for ${NAME}\n` }, { opts });
  await build(key, repo, { 'one.txt': 'clean\n' }, { opts });
  assert.equal((await prepare(key, opts)).state, 'review');
  host.merge(host.pulls[0].number, 'jo', { squash: true });
  await passed(key, opts);
  host.git('update-ref', '-d', `refs/heads/${host.pulls[0].head.ref}`);
  s.app.kanban.q('DELETE FROM rounds WHERE project_id = ?').run(s.app.kanban.projectRow(key).id);
  // Nor is there anything to find any more.
  s.app.kanban.q("UPDATE projects SET name = 'Something Else' WHERE key = ?").run(other);
  s.app.kanban.q("DELETE FROM activity WHERE action IN ('project_created', 'project_updated')").run();
  for (const file of ['two.txt', 'three.txt']) {
    await build(key, repo, { [file]: 'x\n' }, { opts });
    assert.equal((await prepare(key, opts)).state, 'review');
    assert.doesNotMatch(everything(host), /Quiet Harbour/);
    await passed(key, opts);
    assert.equal(host.git('show', `main:${file}`), 'x');
  }
  const left = (await s.call('GET', `/api/activity?project=${key}`)).body.filter((e) => e.action === 'round_history_left_out').map((e) => e.detail.found);
  assert.match(left[0].join(), /^history that (was held back before|went to the main branch as one commit)/, 'and it was not read for that');
});

test('a merged branch that changed nothing holds no history back', async (t) => {
  const { repo, base, look } = history(t);
  const merged = (name, from) => {
    repo.git('checkout', '-q', '-b', name, from);
    repo.commit({ 'b.txt': 'b\n' }, 'Add b');
    repo.commit({ 'b.txt': null }, 'And not');
    repo.git('checkout', '-q', 'main');
    repo.git('merge', '-q', '--no-ff', '-m', `Merge ${name}`, name);
  };
  repo.commit({ 'c.txt': 'c\n' }, 'Add c');
  merged('at-the-tip', 'main');
  merged('once-more', 'main');
  assert.deepEqual(await look(), { files: [], history: [] });
  // The same files on separate ways: one of the two stands for the other.
  const one = execFileSync('git', ['-C', repo.dir, 'commit-tree', 'main^{tree}', '-p', base, '-m', 'As one commit'], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();
  repo.git('merge', '-q', '--no-ff', '-m', 'Take in what went to the main branch', one);
  assert.match((await look()).history.join(), /^history that went to the main branch as one commit, before [0-9a-f]{10}$/);
});

// ---------------------------------------------------------------- names, keys and paths

const finds = (line, about) => {
  const find = privateFinder(about);
  const what = find(line);
  // What reads whole blocks first must not miss what the line has.
  assert.equal(find.maybe(`x\n${line}\ny`) || !what, true, line);
  return what;
};

test('a name is found however it is written, and it is taken out of the text', () => {
  const cases = [
    ['静かな港', 'これは静かな港のゲームです'],
    ['조용한항구', '조용한항구에서 가져온 코드'],
    [NAME, 'これはQuiet Harbourのゲームです'],
    ['QuietHarbour', 'from quiet-harbour'],
    ['QuietHarbour', 'from Quiet Harbour'],
    ['quiet_harbour', 'class QuietHarbour {'],
    [NAME, 'class QuietHarbourGame {'],
    [NAME, 'const quietHarbourUrl = 1'],
    [NAME, 'package com.quiet.harbour.app'],
    [NAME, 'open quietharbour2'],
    [NAME, 'see Quiet%20Harbour/plan'],
    ['Blue Fox', 'new BlueFoxGame()'],
    ['Blue Fox', 'id: dev.blue.fox.app'],
    ['Fahrplan Zürich'.normalize('NFC'), 'im fahrplan-zürich'.normalize('NFD')],
    ['Fahrplan Zürich'.normalize('NFD'), 'im fahrplan-zürich'.normalize('NFC')],
  ];
  for (const [name, line] of cases) {
    assert.equal(finds(line, { names: [name] }), OTHER_PROJECT, `${name}: ${line}`);
    const text = withoutPrivate(line, { names: [name] });
    assert.match(text, /another project/, line);
    assert.equal(finds(text, { names: [name] }), null, text);
  }
});

test('what only looks like such a name stops nothing', () => {
  for (const [name, line] of [
    // One word is in many others.
    ['Timer', 'setTimer(1); class TimerThread {}'],
    ['Weather', 'const myweather2 = 1'],
    // Words that every other text has.
    ['MyApp', 'in my app, or my-app'],
    ['ToDo', 'a lot to do'],
    ['User Profile', 'getUserProfile(user.profile)'],
    ['Task Board', 'task.board.id, TaskBoardView'],
    ['Blue Fox', 'a bluefoxy thing, blue foxes, It is blue. Fox!'],
    [NAME, 'It was quiet. Harbour lights went on.'],
    [NAME, 'an unquiet harbour, quiet harbours'],
    ['静かな港', '静かな 港'.replace(' ', 'で')],
  ]) {
    assert.equal(finds(line, { names: [name] }), null, `${name}: ${line}`);
  }
  // This project's own name holds the other's. By itself that is still found.
  const own = { names: [NAME], own: ['QuietHarbourGame'] };
  assert.equal(finds('class QuietHarbourGame', own), null);
  assert.equal(finds('from Quiet Harbour', own), OTHER_PROJECT);
});

// Put together here, so that this file holds nothing that looks like a key.
const some = (n, of = 'a1B2c3D4') => of.repeat(Math.ceil(n / of.length)).slice(0, n);
const at = (scheme, login, host) => `${scheme}://${login}@${host}/db`;

test('more kinds of keys are found, and taken out of the text', () => {
  const keys = {
    Stripe: `sk_live_${some(24)}`,
    'Stripe, restricted': `rk_live_${some(24)}`,
    npm: `npm_${some(36)}`,
    'Hugging Face': `hf_${some(34, 'aBcDeFgH')}`,
    'a Slack webhook': `https://hooks.slack.com/services/T0${some(8, 'A1')}/B0${some(8, 'B2')}/${some(24)}`,
    'a Slack app': `xapp-1-A0${some(9, 'A1')}-${some(13, '123')}-${some(64, 'ab12')}`,
    'AWS, for a while': `ASIA${some(16, 'A1B2')}`,
    SendGrid: `SG.${some(22)}.${some(43)}`,
    Google: `GOCSPX-${some(28)}`,
    'a GitLab runner': `glrt-${some(20)}`,
    'a JWT': `eyJ${some(20)}.eyJ${some(40)}.${some(43)}`,
    Postgres: at('postgres', 'admin:Tr0ub4dor', 'db.harbour.dev'),
    'Postgres, with a driver': at('postgresql+psycopg2', 'admin:p$w0rd9', '10.1.2.3:5432'),
    MongoDB: at('mongodb+srv', 'app:x9%40Kq', 'cluster0.ab1cd.mongodb.net'),
    'Redis without a user': at('rediss', ':Tr0ub4dor', 'cache.harbour.dev:6380'),
  };
  for (const [what, key] of Object.entries(keys)) {
    assert.equal(finds(`set it to ${key} now`, {}), 'a key or token', what);
    assert.equal(isSecret(key), true, what);
    assert.equal(withoutPrivate(`set it to ${key} now`), `set it to ${what === 'a Slack webhook' ? 'https://' : ''}(a key) now`, what);
  }
});

test('what docs and local set-ups have in place of a key stops nothing', () => {
  for (const line of [
    `sk_live_${'x'.repeat(24)} or sk_test_${some(24)}`,
    'npm_config_registry, npm_lifecycle_event_that_is_a_very_long_name_of_one',
    'hf_hub_download(repo_id)',
    `https://hooks.slack.com/services/T00000000/B00000000/${'X'.repeat(24)}`,
    'ASIAIOSFODNN7EXAMPLE',
    'SG.xxxxxxxx.yyyyyyyy',
    // The one of jwt.io.
    `eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ.${some(43)}`,
    at('postgres', 'postgres:postgres', 'db.harbour.dev'),
    at('postgres', 'user:password', 'db.harbour.dev'),
    at('postgresql', 'app:hunter22', 'localhost:5432'),
    at('mysql', 'admin:hunter22', '127.0.0.1'),
    at('postgres', 'app:hunter22', 'db:5432'),
    at('postgres', 'app:hunter22', 'db.example.org'),
    at('postgres', 'app:$DB_PASSWORD', 'db.harbour.dev'),
    at('postgres', 'app:${DB_PASSWORD}', 'db.harbour.dev'),
    at('postgres', 'app:<password>', 'db.harbour.dev'),
    at('postgres', '%s:%s', 'db.harbour.dev'),
    at('redis', 'app:***', 'cache.harbour.dev'),
    'postgres://db.harbour.dev:5432/app?user=jo@harbour.dev',
  ]) {
    assert.equal(finds(line, {}), null, line);
    assert.equal(withoutPrivate(line), line);
  }
});

test('the home folder is found as JSON, addresses and names of folders write it, and other folders are not', () => {
  const mac = '/Users/jo';
  const windows = 'C:\\Users\\jo';
  for (const [home, line, text] of [
    [windows, '{"path":"C:\\\\Users\\\\jo\\\\x"}', '{"path":"(a local path)"}'],
    [windows, 'C--Users-jo-work/memory', '(a local path)'],
    [mac, 'in projects/-Users-jo-Developer-x/memory now', 'in projects/(a local path) now'],
    [mac, 'open?file=%2FUsers%2Fjo%2Fx&y', 'open?file=(a local path)'],
    [mac, '"\\/Users\\/jo\\/x"', '"(a local path)"'],
    ['/homes/jo.doe', 'a -homes-jo-doe-x b', 'a (a local path) b'],
    ['/homes/jo.doe', 'a %2fhomes%2fjo.doe b', 'a (a local path) b'],
    ['/homes/jö', 'file:///homes/j%C3%B6/x', 'file://(a local path)'],
  ]) {
    assert.equal(finds(line, { home }), 'a path in your home folder', line);
    assert.equal(withoutPrivate(line, { home }), text);
  }
  for (const [home, line] of [
    [mac, 'GET /users/jo, /Users/john/x, -Users-john-x, %2FUsers%2Fjohn, /Users/ann/x'],
    [mac, 'the users-jo-list'],
    ['/root', 'as non-root, git ls -root, \\root and %2Froot'],
  ]) {
    assert.equal(finds(line, { home }), null, line);
  }
});

// ---------------------------------------------------------------- what the board and the runner know

test('the name that another project had before is looked for too, and one that this project had is not', async (t) => {
  const { key, repo, host, other, opts } = await publicRound(t);
  const names = () => s.app.kanban.rounds.others(s.app.kanban.projectRow(key).id).names;
  const called = async (project, name) => assert.equal((await s.director('PATCH', `/api/projects/${project}`, { name })).status, 200);
  await called(other, 'Loud Bay');
  await called(other, 'Busy Bay');
  assert.deepEqual(names().filter((n) => / (Harbour|Bay)$/.test(n)).sort(), ['Busy Bay', 'Loud Bay', NAME].sort());
  await build(key, repo, { 'one.txt': 'as in the Loud Bay\n' }, { opts });
  assert.equal((await prepare(key, opts)).state, 'changes');
  assert.equal(host.pushes().length, 0);
  assert.match(await fixText(key), /name of another project in one\.txt:1/);
  await called(key, 'Loud Bay');
  await called(key, 'Own Name');
  assert.ok(!names().includes('Loud Bay') && names().includes('Busy Bay'));
});

test("the folder of a project whose code only the runner's machine has is looked for, and can be called an ordinary word", async (t) => {
  const { key, repo, host, opts } = await publicRound(t);
  const away = await neighbour('AWAY', 'Something of its own');
  const folder = path.join(fs.mkdtempSync(path.join(workDir, 'away-')), 'silent-lagoon');
  fs.mkdirSync(folder);
  const here = { ...opts, repos: { [key]: repo.dir, [away]: folder } };
  await build(key, repo, { 'one.txt': 'taken from SilentLagoon\n' }, { title: 'Take it from the Silent Lagoon', opts: here });
  assert.equal((await prepare(key, here)).state, 'changes');
  assert.equal(host.pushes().length, 0);
  const [fix] = await fixesOf(key);
  const told = await fixText(key);
  assert.match(told, /the name of another project, as its folder on the runner's machine is called, in one\.txt:1/);
  assert.match(told, /ordinary_words/);
  assert.doesNotMatch(told, /lagoon/i, 'the board is not told the name');

  const handIn = async (word) => {
    assert.equal((await s.call('POST', `/api/tasks/${fix.key}/claim`, {}, 'ann')).status, 200);
    return s.call('POST', `/api/tasks/${fix.key}/submit`, { summary: 'Only a word', no_code: true, checks: [{ name: 'test', passed: true }], ordinary_words: [word] }, 'ann');
  };
  assert.equal((await handIn(KEY)).status, 400, 'never a key');
  assert.equal((await s.call('POST', `/api/tasks/${fix.key}/release`, {}, 'ann')).status, 200);
  assert.equal((await handIn('silent lagoon')).status, 200);
  assert.equal((await s.call('POST', `/api/tasks/${fix.key}/review`, { verdict: 'accept', feedback: 'Only words.' }, 'bob')).status, 200);
  assert.equal((await prepare(key, here)).state, 'review');
  await passed(key, here);
});

test("the text of a pull request doesn't name such a folder either", async (t) => {
  const { key, repo, host, opts } = await publicRound(t);
  const folder = path.join(fs.mkdtempSync(path.join(workDir, 'away-')), 'silent-lagoon');
  fs.mkdirSync(folder);
  const here = { ...opts, repos: { [key]: repo.dir, FAR: folder } };
  await build(key, repo, { 'one.txt': '1\n' }, { title: 'As in the Silent Lagoon', opts: here });
  assert.equal((await prepare(key, here)).state, 'review');
  assert.match(host.pulls[0].body, /As in the another project/);
  assert.doesNotMatch(host.pulls[0].body, /lagoon/i);
});

// ---------------------------------------------------------------- who agrees to a word

for (const how of ['move', 'update']) {
  test(`a person who puts such a task into Done agrees to its words (${how}), and an agent that finishes its own doesn't`, async (t) => {
    const { key, repo, opts } = await publicRound(t);
    await neighbour(`${how === 'move' ? 'MV' : 'UP'}CAL`, how === 'move' ? 'Almanac' : 'Diary');
    const word = how === 'move' ? 'almanac' : 'diary';
    await build(key, repo, { 'a.js': `const ${word} = 1;\n` }, { opts });
    assert.equal((await prepare(key, opts)).state, 'changes');
    const [fix] = await fixesOf(key);
    const words = async () => (await s.call('GET', `/api/projects/${key}`)).body.ordinary_words;
    assert.equal((await s.call('POST', `/api/tasks/${fix.key}/claim`, {}, 'ann')).status, 200);
    assert.equal((await s.call('POST', `/api/tasks/${fix.key}/submit`, { summary: 'Only a word', no_code: true, checks: [{ name: 'test', passed: true }], ordinary_words: [word] }, 'ann')).status, 200);
    const done = (who, role) => (how === 'move' ? s.call('POST', `/api/tasks/${fix.key}/move`, { status: 'done' }, who, role) : s.call('PATCH', `/api/tasks/${fix.key}`, { status: 'done' }, who, role));
    assert.ok((await done('ann')).status >= 400);
    assert.deepEqual(await words(), []);
    const moved = how === 'move' ? await s.director('POST', `/api/tasks/${fix.key}/move`, { status: 'done' }) : await s.director('PATCH', `/api/tasks/${fix.key}`, { status: 'done' });
    assert.equal(moved.status, 200);
    assert.deepEqual(await words(), [word]);
    const agreed = (await s.call('GET', `/api/activity?project=${key}`)).body.filter((e) => e.action === 'ordinary_words_agreed');
    assert.deepEqual(agreed.map((e) => e.detail), [{ words: [word], said_by: 'ann' }]);
    assert.equal((await prepare(key, opts)).state, 'review');
  });
}

test('a reviewer that answers in text has to name the words that it agrees to', () => {
  const task = { key: 'T-1', title: 'x', criteria: [], repo: { base_branch: 'main' }, handoff: { summary: 'Only words', commit: 'abc', ordinary_words: ['calendar', 'utf-8'] } };
  const ask = (handoff) => buildTextPrompt({ action: 'review', instructions: 'Judge it.', task: { ...task, handoff } }, { project: 'T', agent: 'bob' });
  assert.match(ask(task.handoff), /^ORDINARY_WORDS: <.*: calendar, utf-8\. Without all of them your verdict doesn't count>$/m);
  assert.doesNotMatch(ask({ summary: 'x', commit: 'abc' }), /ORDINARY_WORDS/);
  const left = (text) => unnamedWords(task.handoff.ordinary_words, parseReply(`VERDICT: accept\n${text}`));
  assert.deepEqual(left('FEEDBACK: Looks good.'), ['calendar', 'utf-8']);
  assert.deepEqual(left('ORDINARY_WORDS: <to accept, name each of these words: calendar, utf-8>'), ['calendar', 'utf-8'], 'the form itself');
  assert.deepEqual(left('FEEDBACK: The calendars are fine.\nORDINARY_WORDS: utf-8'), ['calendar']);
  assert.deepEqual(left('ORDINARY_WORDS: `Calendar`, "utf-8"'), []);
  assert.deepEqual(left('FEEDBACK: Both "calendar" and utf-8 are only words here.'), []);
  assert.deepEqual(unnamedWords(undefined, parseReply('VERDICT: accept')), []);
});

test('a word with a number covers that number, and the word alone covers every one', () => {
  const about = { keys: ['SHA'] };
  assert.ok(namesAnother('sha-256', about) && namesAnother('sha', about));
  assert.equal(finds('uses SHA-256', { ...about, ordinary: ['sha-256'] }), null);
  assert.equal(finds('uses SHA-512', { ...about, ordinary: ['sha-256'] }), OTHER_PROJECT);
  assert.equal(finds('uses SHA-512', { ...about, ordinary: ['sha'] }), null);
  // As the file has it, with dots.
  assert.ok(namesAnother('quiet.harbour', { names: [NAME] }));
  assert.equal(finds('com.quiet.harbour.app', { names: [NAME], ordinary: ['quiet.harbour'] }), null);
  assert.equal(finds('x silent-lagoon y', { folders: ['silent-lagoon'] }), OTHER_FOLDER);
});

// ---------------------------------------------------------------- what a review quotes

test('a review that quotes a held-back commit in another way, or shortened, is published without that', () => {
  const said = 'what a commit says that stays here';
  const subjects = ['Secret plan of customer Blauwal', 'Don\'t show: the "Blauwal" draft'];
  for (const text of [
    'See “secret plan of\ncustomer Blauwal”.',
    'See "Secret plan of…" there.',
    'See "Secret plan..." there.',
    'See "…customer Blauwal" there.',
    'What is `Secret plan of customer`?',
    'What is *Secret* plan - of customer Blauwal?',
    'Don’t show: the “Blauwal” draft',
    'the ‘Blauwal’ draft is there',
  ]) {
    const out = withoutSubjects(text, subjects);
    assert.ok(out.includes(said), text);
    assert.doesNotMatch(out, /Blauwal|secret plan/i, text);
  }
  for (const text of ['The plan is fine, and secret.', 'It is of one customer.', 'A draft.\n\nThe show is on.', 'Don’t show this button.']) assert.equal(withoutSubjects(text, subjects), text);
  const body = roundBody({ intro: 'x', review: 'Fine: “Secret plan of…”', held: true, loose: [{ sha: '0123456789', subject: subjects[0] }] }, []);
  assert.doesNotMatch(body, /Secret plan/);
});
