// Finished work goes to users by itself, where the Director allowed it (KB-152): when it is time, what follows from how it went, and the runner's
// part, scripts/deliver.js. What AI Kanban's own command does is in test/update-board.test.js.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cameWith, followMain, runDelivery, startCommand } from '../scripts/deliver.js';
import { runnerClient } from '../scripts/runner.js';
import { leadHtml } from '../public/lead.js';
import { startServer, tempRepo } from './helpers.js';

let s;
let n = 0;
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'deliveries-test-')));
const repos = [];
const stops = []; // What a test that failed leaves running.
before(async () => {
  s = await startServer();
});
after(() => {
  for (const stop of stops) stop.abort();
  s.close();
  for (const r of repos) r.remove();
  fs.rmSync(tmp, { recursive: true, force: true });
});
const MINUTE = 60_000;
const kanban = () => s.app.kanban;
const sql = (q, ...args) => kanban().q(q).run(...args);
const idOf = (key) => kanban().projectRow(key).id;
const ok = async (promise) => {
  const { status, body } = await promise;
  assert.ok(status < 300, JSON.stringify(body));
  return body;
};
const runner = (at, body) => s.call('POST', `/api/runner/deliveries/${at}`, body, 'runner', { role: 'runner' });
const claim = async (key) => (await ok(runner('claim', { projects: [key] }))).deliveries[0];
const leadOf = async (key) => (await s.call('GET', `/api/projects/${key}/lead`)).body;
const hex = () => (++n).toString(16).padStart(40, 'a');

// A project with a lead that runs. Work is done as the runner leaves it: merged, with a commit.
async function led({ command = 'npm run deploy', repo, brief } = {}) {
  const key = `DE${String.fromCharCode(65 + (n % 26))}${n++}`;
  await ok(s.director('POST', '/api/projects', { key, name: key, hands_off: true, ...(repo && { repo_path: repo.dir }), ...(command && { deliver_command: command }) }));
  await ok(s.director('PATCH', `/api/projects/${key}/brief`, { users: 'Builders', value: 'Trust', ...brief }));
  await ok(s.director('POST', `/api/projects/${key}/loop/start`, { mode: 'lead', participants: [{ agent: 'ann' }, { agent: 'bob' }], config: { look_turns: 0 } }));
  return key;
}
async function done(key, sha, { epic } = {}) {
  const task = await ok(s.call('POST', '/api/tasks', { project: key, title: `Work ${n++}`, status: 'todo', ...(epic && { epic }) }, 'ann'));
  await ok(s.director('POST', `/api/tasks/${task.key}/move`, { status: 'done' }));
  sql('UPDATE tasks SET handoff = ? WHERE project_id = ? AND number = ?', JSON.stringify({ submitted_by: 'ann', merged: { sha, at: new Date().toISOString() } }), idOf(key), task.number);
  return task.key;
}

test('it is time once accepted work is on the main branch that users don\'t have, and what was there before starts nothing', async () => {
  const key = await led();
  const [old, one, two] = [hex(), hex(), hex()];
  await done(key, old);
  let it = await claim(key);
  assert.deepEqual(it, { project: key, command: 'npm run deploy', main: null, from: null, works: [old] });
  // The runner says where the main branch is. Nothing starts.
  assert.deepEqual(await ok(runner('start', { project: key, commit: old, covers: [old] })), { project: key, from: old });
  assert.equal(await claim(key), undefined, 'nothing is new');
  assert.deepEqual([(await leadOf(key)).delivers, (await leadOf(key)).delivery], [true, null]);

  await done(key, one);
  it = await claim(key);
  assert.deepEqual([it.from, it.works], [old, [one]]);
  assert.equal((await runner('start', { project: key, commit: one, covers: [hex()] })).status, 400, 'not for work that nobody accepted');
  const { id } = await ok(runner('start', { project: key, commit: one, covers: [one] }));
  assert.equal((await runner('start', { project: key, commit: one, covers: [one] })).status, 409, 'one at a time');
  assert.equal(await claim(key), undefined);
  assert.match((await leadOf(key)).now, /^(?!.*undefined)/);
  await done(key, two);
  await ok(runner(`${id}/report`, { said: '1/3 tests' }));
  assert.equal((await leadOf(key)).delivery.state, 'running');
  await ok(runner(`${id}/report`, { state: 'done', said: 'All there' }));
  const { delivery } = await leadOf(key);
  assert.deepEqual([delivery.state, delivery.tasks, delivery.commit, delivery.reason], ['done', 1, one, undefined]);
  assert.equal((await runner(`${id}/report`, { state: 'failed' })).status, 409, 'it is over');
  assert.deepEqual((await claim(key)).works, [two], 'what came meanwhile is next');
});

test('work that was not accepted starts nothing, also when it was on the main branch once', async () => {
  const key = await led();
  const [base, one, two] = [hex(), hex(), hex()];
  await ok(runner('start', { project: key, commit: base }));
  const task = await done(key, one);
  assert.deepEqual((await claim(key)).works, [one]);
  // Opened again: its handoff still has the merge. Nothing is there for users until somebody accepts it.
  for (const status of ['review', 'todo', 'backlog']) {
    await ok(s.director('POST', `/api/tasks/${task}/move`, { status }));
    assert.equal((await ok(s.call('GET', `/api/tasks/${task}`))).handoff.merged.sha, one);
    assert.equal(await claim(key), undefined, status);
    assert.equal((await runner('start', { project: key, commit: one, covers: [one] })).status, 400, status);
  }
  // Beside accepted work it isn't counted as part of what goes out.
  await done(key, two);
  assert.deepEqual((await claim(key)).works, [two]);
  await ok(runner('start', { project: key, commit: two, covers: [one, two] }));
  assert.deepEqual(JSON.parse(kanban().deliveries.last(idOf(key)).covers), [two]);
});

test('only the Director allows it, only on a personal board, and only a lead that runs does it', async () => {
  const key = await led({ command: null });
  await done(key, hex());
  assert.equal(await claim(key), undefined);
  assert.equal((await leadOf(key)).delivers, false);
  assert.equal((await runner('start', { project: key, commit: hex() })).status, 409);
  const on = { deliver_command: 'rm -rf /' };
  assert.equal((await s.call('PATCH', `/api/projects/${key}`, on, 'ann')).status, 403);
  const made = await s.call('POST', '/api/projects', { key: 'SNEAK', name: 'x', ...on }, 'ann');
  assert.equal(made.status, 403);
  assert.match(made.body.error, /Only the Director can let a project bring its work to users by itself/);
  assert.match((await s.rpc('create_project', { key: 'SNEAK', name: 'x', ...on })).error, /Only the Director|[Uu]nknown/);
  assert.equal((await s.call('GET', '/api/projects/SNEAK')).status, 404);
  assert.equal((await s.call('POST', '/api/runner/deliveries/claim', { projects: [key] }, 'ann')).status, 403, 'agents are no runners');

  await ok(s.director('PATCH', `/api/projects/${key}`, { deliver_command: 'npm run deploy' }));
  assert.ok(await claim(key));
  await ok(s.director('PATCH', `/api/projects/${key}/loop`, { status: 'paused' }));
  assert.equal(await claim(key), undefined, 'a lead that is paused brings nothing');
  await ok(s.director('PATCH', `/api/projects/${key}/loop`, { status: 'running' }));
  assert.ok(await claim(key));
  await ok(s.director('PATCH', `/api/projects/${key}`, { deliver_command: '' }));
  assert.equal(await claim(key), undefined);

  const goal = await led();
  await ok(s.director('POST', `/api/projects/${goal}/loop/start`, { mode: 'goal', goal: 'Finish', participants: [{ agent: 'ann' }, { agent: 'bob' }] }));
  await done(goal, hex());
  assert.equal(await claim(goal), undefined, 'a loop with a goal has no lead');

  const team = await startServer();
  try {
    team.app.kanban.teams.mode = () => 'team';
    await assert.rejects(team.app.kanban.createProject({ key: 'TEAM', name: 'x', ...on }, 'human', { role: 'director' }), /deliver_command is for personal boards|team/);
  } finally {
    team.close();
  }
});

test('what fails becomes the next thing to fix, once, and is tried again when something new is there', async () => {
  const key = await led();
  const [base, one, two] = [hex(), hex(), hex()];
  await claim(key);
  await ok(runner('start', { project: key, commit: base }));
  await done(key, one);
  let { id } = await ok(runner('start', { project: key, commit: one, covers: [one] }));
  await ok(runner(`${id}/report`, { state: 'failed', said: 'line\nStopped at step 4 of 8. The new version loses comments.\n' }));
  let lead = await leadOf(key);
  assert.equal(lead.delivery.state, 'failed');
  assert.equal(lead.delivery.reason, 'Stopped at step 4 of 8. The new version loses comments.');
  const task = await ok(s.call('GET', `/api/tasks/${lead.delivery.task}`));
  assert.deepEqual([task.type, task.priority, task.status, task.title], ['bug', 'high', 'todo', 'Fix what keeps finished work from users']);
  assert.match(task.description, /`npm run deploy` failed for a+[0-9a-f]+ on the main branch[\s\S]*1 finished task waits for this[\s\S]*Stopped at step 4 of 8/);
  assert.equal(task.criteria.length, 1);

  // The same commit isn't tried again. The runner is told of it, and looks whether something came after it.
  const it = await claim(key);
  assert.deepEqual([it.from, it.failed, it.works], [base, one, [one]]);
  await done(key, two);
  ({ id } = await ok(runner('start', { project: key, commit: two, covers: [one, two] })));
  await ok(runner(`${id}/report`, { state: 'failed', said: 'Still' }));
  lead = await leadOf(key);
  assert.equal(lead.delivery.task, task.key, 'no second task');
  assert.match((await ok(s.call('GET', `/api/tasks/${task.key}`))).comments.at(-1).body, /Tried again with .*still fails:\n\n```\nStill/);

  kanban().updates.ran(idOf(key));
  const update = await ok(s.call('GET', `/api/projects/${key}/updates/latest`));
  const wrong = update.sections.find((x) => x.id === 'wrong');
  assert.match(wrong.items.map((i) => i.text).join('\n'), /Finished work didn't reach your users \(2 tries\): Still\. That gets fixed first\./);

  // Once it works, all of it is there.
  const three = hex();
  await done(key, three);
  ({ id } = await ok(runner('start', { project: key, commit: three, covers: [one, two, three] })));
  await ok(runner(`${id}/report`, { state: 'done' }));
  assert.equal(await claim(key), undefined);
});

test('what was in the way is tried again later, said where a person looks, and a program that is gone counts as that', async () => {
  const key = await led();
  const [base, one] = [hex(), hex()];
  await ok(runner('start', { project: key, commit: base }));
  await done(key, one);
  let { id } = await ok(runner('start', { project: key, commit: one, covers: [one] }));
  await ok(runner(`${id}/report`, { state: 'later', said: "Docker isn't running." }));
  let { delivery } = await leadOf(key);
  assert.equal(delivery.state, 'later');
  assert.ok(Date.parse(delivery.again_at) > Date.now() + 14 * MINUTE);
  assert.equal(await claim(key), undefined, 'not at once');
  kanban().updates.ran(idOf(key));
  const needs = (await ok(s.call('GET', `/api/projects/${key}/updates/latest`))).sections.find((x) => x.id === 'needs');
  assert.match(needs.items.map((i) => i.text).join('\n'), /Finished work can't reach your users now: Docker isn't running\. It is tried again by itself\./);
  assert.match(leadHtml({ ...(await leadOf(key)), findings: undefined }, { ago: () => 'now', fullDate: (d) => d, taskLink: (k) => k }), /1 finished task can’t reach your users now: Docker isn&#39;t running\. It is tried again at about/);

  sql('UPDATE deliveries SET again_at = ? WHERE id = ?', new Date(Date.now() - 1).toISOString(), id);
  assert.deepEqual((await claim(key)).from, base);
  ({ id } = await ok(runner('start', { project: key, commit: one, covers: [one] })));
  // Nothing was heard for a while.
  sql('UPDATE deliveries SET heard_at = ? WHERE id = ?', new Date(Date.now() - 11 * MINUTE).toISOString(), id);
  assert.equal(await claim(key), undefined);
  ({ delivery } = await leadOf(key));
  assert.equal(delivery.state, 'later');
  assert.match(delivery.reason, /Nothing was heard of it for 10 minutes/);
  assert.ok(Date.parse(delivery.again_at) > Date.now() + 29 * MINUTE, 'longer each time');
  // It was only asleep.
  await ok(runner(`${id}/report`, { state: 'done', said: 'Here I am' }));
  assert.equal((await leadOf(key)).delivery.state, 'done');
});

test('users have the bets whose work is all there, and nobody has to say so', async () => {
  const key = await led({ brief: { in_hands_when: 'delivered' } });
  const [base, one, two, three] = [hex(), hex(), hex(), hex()];
  await ok(runner('start', { project: key, commit: base }));
  const at = new Date(Date.now() - MINUTE).toISOString();
  const bet = async (number) => {
    const epic = await ok(s.director('POST', `/api/projects/${key}/epics`, { title: `Bet ${number}` }));
    const { id } = kanban().taskRow(epic.key);
    sql("INSERT INTO bets (project_id, number, epic_id, kind, title, terms, state, authors, created_at, updated_at, accepted_at) VALUES (?, ?, ?, 'change', ?, '{\"helps\":\"Builders\",\"check_after_days\":0}', 'accepted', '[\"ann\"]', ?, ?, ?)", idOf(key), number, id, `Bet ${number}`, at, at, at);
    return epic.key;
  };
  const [a, b] = [await bet(1), await bet(2)];
  await done(key, one, { epic: a });
  await done(key, two, { epic: b });
  await done(key, three, { epic: b });
  sql("UPDATE bets SET state = 'built', built_at = ? WHERE project_id = ?", at, idOf(key));
  const { id } = await ok(runner('start', { project: key, commit: one, covers: [one, two] }));
  await ok(runner(`${id}/report`, { state: 'done' }));
  const bets = (await ok(s.call('GET', `/api/projects/${key}/bets`))).bets;
  const hands = Object.fromEntries(bets.map((x) => [x.ref, x.in_hands?.how]));
  assert.deepEqual(hands, { 'B-001': 'delivered', 'B-002': undefined }, 'one part of the second is still missing');
});

// ------------------------------------------------------------- the runner's part

const until = async (what, fn) => {
  for (const end = Date.now() + 20_000; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) {
    const it = await fn();
    if (it) return it;
  }
  assert.fail(`Waited too long for ${what}`);
};

test('the runner starts the command after a merge into the main branch, and it lives on when the runner ends', { timeout: 60_000 }, async () => {
  const repo = tempRepo();
  repos.push(repo);
  const first = repo.commit({ 'a.txt': '1' }, 'Start');
  repo.git('checkout', '-q', '-b', 'lead');
  // What it gets, and that it isn't in a hurry.
  const out = path.join(tmp, 'ran.txt');
  const key = await led({ repo, command: `echo "$KANBAN_PROJECT $KANBAN_COMMIT $KANBAN_URL $KANBAN_RUNNER_KEY." >> '${out}'; sleep 1; echo "All there"` });
  const stop = new AbortController();
  stops.push(stop);
  const opts = { url: s.base, name: 'runner', runnerKey: '', projects: [key], repos: {}, dataDir: path.join(tmp, 'data'), signal: stop.signal };
  const lines = [];
  const starts = [];
  const following = followMain(opts, runnerClient(opts), (l) => lines.push(l), { every: 50, start: async (what, o) => starts.push(await startCommand(what, o)) });
  await until('where it begins', () => kanban().deliveries.last(idOf(key))?.sha === first);

  const work = repo.commit({ 'b.txt': '1' }, 'Work');
  await done(key, work);
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(starts.length, 0, "it is accepted, but only on the lead's branch");
  repo.git('checkout', '-q', 'main');
  repo.git('merge', '-q', '--no-ff', '-m', 'Round 1', 'lead');
  const merged = repo.git('rev-parse', 'HEAD');
  await until('the command', () => starts.length === 1);
  stop.abort();
  await following;
  await until('the end of it', async () => (await leadOf(key)).delivery?.state === 'done');
  assert.equal(fs.readFileSync(out, 'utf8'), `${key} ${merged} ${s.base} .\n`, 'once, and without a key');
  assert.match((await leadOf(key)).delivery.said, /All there/);
  assert.match(lines.join('\n'), new RegExp(`${merged.slice(0, 10)} is on main, and goes to users now`));
});

test('where the repo has "origin", what counts is what is there, and a failure waits for something new', { timeout: 60_000 }, async () => {
  const repo = tempRepo();
  repos.push(repo);
  const origin = path.join(tmp, 'origin.git');
  repo.commit({ 'a.txt': '1' }, 'Start');
  repo.git('init', '-q', '--bare', '-b', 'main', origin);
  repo.git('remote', 'add', 'origin', origin);
  repo.git('push', '-q', 'origin', 'main');
  const key = await led({ repo, command: 'true' });
  const stop = new AbortController();
  stops.push(stop);
  const opts = { url: s.base, name: 'runner', projects: [], repos: { [key]: repo.dir }, signal: stop.signal };
  const starts = [];
  const following = followMain(opts, { ...runnerClient(opts), look: async () => ({ keys: [key] }) }, () => {}, { every: 50, start: async (what) => starts.push(what) });
  await until('where it begins', () => kanban().deliveries.last(idOf(key))?.sha);
  const work = repo.commit({ 'b.txt': '1' }, 'Work');
  await done(key, work);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(starts.length, 0, 'merged here, and not pushed');
  repo.git('push', '-q', 'origin', 'main');
  await until('the first', () => starts.length === 1);
  await ok(runner(`${starts[0].id}/report`, { state: 'failed', said: 'No' }));
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(starts.length, 1, 'the same again would fail again');
  const fix = repo.commit({ 'c.txt': '1' }, 'Fix');
  await done(key, fix);
  repo.git('push', '-q', 'origin', 'main');
  await until('the second', () => starts.length === 2);
  assert.equal(starts[1].commit, fix);
  assert.deepEqual(JSON.parse(kanban().deliveries.last(idOf(key)).covers).sort(), [work, fix].sort());
  stop.abort();
  await following;
});

test('a round that got to the main branch as one commit without its history counts, and one that failed waits for the next', { timeout: 60_000 }, async () => {
  const repo = tempRepo();
  repos.push(repo);
  const base = repo.commit({ 'a.txt': '1' }, 'Start');
  const key = await led({ repo, command: 'true' });
  // The files of `head` as one commit on the main branch, and what the board knows of that.
  const goes = (number, head, { state = 'merged' } = {}) => {
    const commit = repo.git('commit-tree', `${head}^{tree}`, '-p', 'main', '-m', `Lead round ${number}`);
    sql('INSERT INTO rounds (project_id, number, state, head_sha, pushed_sha, merged_sha, upto, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', idOf(key), number, state, head, commit, state === 'merged' ? commit : null, '2026', '2026', '2026');
    return commit;
  };
  const arrives = (commit) => repo.git('update-ref', 'refs/heads/main', commit);
  const stop = new AbortController();
  stops.push(stop);
  const opts = { url: s.base, name: 'runner', projects: [key], repos: {}, signal: stop.signal };
  const starts = [];
  const following = followMain(opts, runnerClient(opts), () => {}, { every: 50, start: async (what) => starts.push(what) });
  await until('where it begins', () => kanban().deliveries.last(idOf(key))?.sha === base);
  const covers = () => JSON.parse(kanban().deliveries.last(idOf(key)).covers).sort();
  const settles = () => new Promise((r) => setTimeout(r, 400));

  repo.git('checkout', '-q', '-b', 'lead');
  const one = repo.commit({ 'b.txt': '1' }, 'One');
  const head = repo.commit({ 'b.txt': '2' }, 'By nobody on the board');
  await done(key, one);
  // The board can hear of the merge later than the runner sees it.
  const first = goes(1, head, { state: 'merging' });
  await settles();
  assert.equal(starts.length, 0, 'the round is ready, and not on the main branch');
  arrives(first);
  await until('the first', () => starts.length === 1);
  assert.deepEqual([starts[0].commit, covers()], [first, [one]]);
  await ok(runner(`${starts[0].id}/report`, { state: 'failed', said: 'No' }));

  // Something of a person's comes to the main branch, and accepted work to the lead's.
  const theirs = repo.git('commit-tree', 'main^{tree}', '-p', 'main', '-m', 'By a person');
  arrives(theirs);
  const two = repo.commit({ 'c.txt': '1' }, 'Two');
  await done(key, two);
  await settles();
  assert.equal(starts.length, 1, 'the same work would fail again');
  const second = goes(2, two);
  arrives(second);
  await until('the second', () => starts.length === 2);
  assert.deepEqual([starts[1].commit, covers()], [second, [one, two].sort()]);
  stop.abort();
  await following;

  const rounds = [{ head: two, commit: second }, { head, commit: first }];
  const came = async (commit, more) => [...(await cameWith(repo.dir, commit, { rounds, ...more }))].sort();
  assert.deepEqual(await came(first, { from: base }), [one, head, first].sort());
  assert.deepEqual(await came(base), [base]);
  assert.deepEqual(await came(second, { from: base, rounds: [{ head: hex(), commit: second }] }), [first, theirs, second].sort(), 'a head that is not in this clone');
  assert.equal(await cameWith(repo.dir, second, { from: hex(), rounds }), null, 'somebody rewrote the branch');
});

test('what a command ends with says how it went, also when the board is away at that moment', async () => {
  const run = async (command, tells) => {
    const said = [];
    let i = 0;
    const client = {
      reportDelivery: async (id, body) => {
        said.push(body);
        const answer = tells?.[i++];
        if (answer) throw answer;
      },
    };
    const result = await runDelivery({ id: ++n, project: 'APP', commit: 'abc', command, repo: tmp, url: s.base, dataDir: path.join(tmp, 'data') }, { client, pause: 10 });
    return { ...result, tries: said.length, last: said.at(-1) };
  };
  assert.equal((await run('echo "\u001b[1mfine\u001b[0m"')).last.said, 'fine');
  assert.equal((await run('exit 0')).state, 'done');
  assert.deepEqual((await run('echo no; exit 3')).last, { state: 'failed', said: 'no' });
  assert.equal((await run('exit 75')).last.state, 'later');
  assert.equal((await run('kill -9 $$')).last.state, 'failed');
  const away = await run('true', [new Error('fetch failed'), Object.assign(new Error('x'), { status: 502 }), null]);
  assert.deepEqual([away.state, away.tries, away.untold], ['done', 3, undefined]);
  const gone = await run('true', [Object.assign(new Error('No delivery 5'), { status: 404 })]);
  assert.deepEqual([gone.tries, gone.untold], [1, 'No delivery 5']);
});
