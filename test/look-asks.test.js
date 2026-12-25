import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer, tempRepo } from './helpers.js';

// Work that changed page files asks for a look and a picture: in the submit result, and in the loop's review turn.
let s;
let repo;
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const START = 'If this changes what people see';
before(async () => {
  s = await startServer();
  repo = tempRepo();
  repo.commit({ 'README.md': 'x' }, 'base');
  fs.mkdirSync(path.join(repo.dir, 'artifacts'));
  fs.writeFileSync(path.join(repo.dir, 'artifacts', 'shot.png'), PNG);
  await s.director('POST', '/api/projects', { key: 'LA', repo_path: repo.dir });
});
after(() => {
  repo.remove();
  return s.close();
});

const claimed = async (project = 'LA', agent = 'mcp-agent') => {
  const key = (await s.director('POST', '/api/tasks', { project, title: 't', status: 'todo' })).body.key;
  await s.call('POST', `/api/tasks/${key}/claim`, {}, agent);
  return key;
};
const attach = async (key, agent, type = 'image/png', filename = 'shot.png') => {
  const res = await fetch(`${s.base}/api/tasks/${key}/attachments?filename=${filename}`, {
    method: 'POST',
    headers: { 'content-type': type, 'x-agent': agent },
    body: type === 'image/png' ? PNG : 'log',
  });
  assert.equal(res.status, 201);
};
const submit = (key, extra = {}) => s.rpc('submit_for_review', { task: key, summary: 'done', files: ['public/app.js'], ...extra });
const stored = async (key) => (await s.call('GET', `/api/tasks/${key}`)).body.handoff.warnings ?? [];
const asks = (warnings) => (warnings ?? []).filter((w) => w.startsWith(START));

test('page files without a picture go through with a warning, over MCP and HTTP', async () => {
  const key = await claimed();
  const sub = await submit(key);
  assert.equal(sub.status, 'review');
  assert.equal(asks(sub.warnings).length, 1);
  assert.match(sub.warnings[0], new RegExp(`attach a picture.*POST /api/tasks/${key}/attachments\\?filename=NAME.*say in a comment why not`));
  assert.deepEqual(asks(await stored(key)), asks(sub.warnings));

  const other = await claimed();
  const http = await s.call('POST', `/api/tasks/${other}/submit`, { summary: 'x', files: ['src/page.html'] }, 'mcp-agent');
  assert.equal(http.status, 200);
  assert.equal(asks(http.body.warnings).length, 1);
});

test('no warning without page files', async () => {
  const key = await claimed();
  const sub = await submit(key, { files: ['src/service.js', 'README.md'] });
  assert.equal(asks(sub.warnings).length, 0);
});

test("no warning when the submitter's picture was uploaded before, or comes as repo: media", async () => {
  const uploaded = await claimed();
  await attach(uploaded, 'MCP-Agent');
  assert.equal(asks((await submit(uploaded)).warnings).length, 0);

  const media = await claimed();
  const sub = await submit(media, { media: ['repo:artifacts/shot.png'] });
  assert.equal(sub.status, 'review');
  assert.equal(asks(sub.warnings).length, 0);
  assert.equal(asks(await stored(media)).length, 0);
});

test("somebody else's picture, or a log of the submitter's, doesn't stop the warning", async () => {
  const key = await claimed();
  await attach(key, 'someone-else');
  await attach(key, 'mcp-agent', 'text/plain', 'run.log');
  assert.equal(asks((await submit(key)).warnings).length, 1);
});

test('a picture from the submitter afterwards takes the warning out of the stored handoff, and only that one', async () => {
  // A second warning to keep: a required check that wasn't reported.
  await s.director('POST', '/api/projects', { key: 'LC', checks: [{ name: 'tests', command: 'npm test', required: true }] });
  const two = await claimed('LC');
  const sub = await submit(two);
  assert.equal(sub.warnings.length, 2);
  await attach(two, 'someone-else');
  await attach(two, 'mcp-agent', 'text/plain', 'run.log');
  assert.equal(asks(await stored(two)).length, 1);
  await attach(two, 'mcp-agent');
  const left = await stored(two);
  assert.equal(left.length, 1);
  assert.match(left[0], /^Check "tests"/);

  // When it was the only one, the handoff has no warnings at all.
  const one = await claimed();
  await submit(one);
  await attach(one, 'mcp-agent');
  assert.equal((await s.call('GET', `/api/tasks/${one}`)).body.handoff.warnings, undefined);
});

test('the review turn asks the reviewer to judge the look when the handoff lists page files, with or without a picture', async () => {
  await s.director('POST', '/api/projects', { key: 'LL', hands_off: true });
  const started = await s.director('POST', '/api/projects/LL/loop/start', { goal: 'Ship it.', participants: ['ann', 'bob'] });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const review = async (files, picture) => {
    const key = await claimed('LL', 'ann');
    if (picture) await attach(key, 'ann');
    await s.rpc('submit_for_review', { task: key, agent: 'ann', summary: 'done', files });
    const turn = await s.rpc('loop_next_turn', { project: 'LL', agent: 'bob' });
    assert.deepEqual([turn.action, turn.task.key], ['review', key]);
    await s.rpc('review_task', { task: key, agent: 'bob', verdict: 'accept', feedback: 'ok' });
    return turn.instructions;
  };
  const asked = /If this changes what people see, open the submitter's images \(get_attachment\).*say in the feedback that there is none/;
  assert.match(await review(['public/app.js'], false), asked);
  assert.match(await review(['ui/view.tsx'], true), asked);
  assert.doesNotMatch(await review(['src/service.js'], true), new RegExp(START));
});
