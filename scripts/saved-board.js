#!/usr/bin/env node
// Makes a small board with a version's own code and saves it for test/safe-upgrade.test.js, which opens every one of
// them with the current code. Each release adds its own (see "Releasing" in CONTRIBUTING.md):
//
//   node scripts/saved-board.js                       this version → test/boards/v<version>.db.gz
//   node scripts/saved-board.js <repo folder> <file>  another version, from a checkout of it
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repo = path.resolve(process.argv[2] ?? HERE);
const { version } = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
const target = path.resolve(process.argv[3] ?? path.join(HERE, 'test', 'boards', `v${version}.db.gz`));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-saved-'));
const dbPath = path.join(dir, 'kanban.db');
const { createApp } = await import(pathToFileURL(path.join(repo, 'src', 'server.js')).href);
const app = createApp({ dbPath });
await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${app.server.address().port}`;

async function call(method, route, body, { as = 'ann', director = false } = {}) {
  const res = await fetch(base + route, {
    method,
    headers: { 'content-type': 'application/json', 'x-agent': as, ...(director && { 'x-role': 'director' }) },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${route}: ${res.status} ${text}`);
  return text ? JSON.parse(text) : null;
}
// What the oldest versions didn't have yet.
const ifKnown = (promise) => promise.catch((err) => console.log(`left out, this version doesn't have it: ${err.message.slice(0, 120)}`));
const human = { as: 'human', director: true };

for (const key of ['APP', 'WEB']) {
  await call('POST', '/api/projects', { key, name: `Project ${key}`, agent_brief: 'Keep it small.' }, human);
  await ifKnown(call('PATCH', `/api/projects/${key}`, { checks: [{ name: 'unit', command: 'true', required: true }], hands_off: key === 'WEB' }, human));
  await call('POST', `/api/projects/${key}/milestones`, { name: 'First', due_date: '2027-01-31' });
  await call('POST', `/api/projects/${key}/sprints`, { name: 'Week 1' });
  await call('POST', `/api/projects/${key}/epics`, { title: 'Saving' });
  for (let i = 1; i <= 5; i++) {
    await call('POST', '/api/tasks', { project: key, title: `Task ${i}`, description: `What to do, ${i}`, status: 'todo', labels: ['a', 'b'], criteria: ['It works'], milestone: 'First', epic: 'Saving', estimate: i });
  }
  const claimed = await call('POST', `/api/projects/${key}/claim-next`, {});
  const task = (claimed.task ?? claimed).key;
  await call('POST', `/api/tasks/${task}/comments`, { body: 'Started. **Half** done.' });
  await call('POST', `/api/tasks/${task}/questions`, { question: 'Red or blue?', options: ['red', 'blue'], blocking: false });
  await call('POST', `/api/projects/${key}/decisions`, { title: 'Blue', decision: 'Buttons are blue.' }, human);
  await fetch(`${base}/api/tasks/${task}/attachments?filename=shot.png`, { method: 'POST', headers: { 'content-type': 'image/png', 'x-agent': 'ann' }, body: Buffer.from('a small picture') });
  await call('POST', `/api/tasks/${task}/submit`, { summary: 'Did it', checks: [{ name: 'unit', passed: true }] });
}
await ifKnown(call('POST', '/api/projects/WEB/loop/start', { goal: 'Finish', participants: ['ann', 'bob'] }, human));
await app.close();

const small = path.join(dir, 'small.db');
const db = new DatabaseSync(dbPath);
db.prepare('VACUUM INTO ?').run(small);
db.close();
fs.mkdirSync(path.dirname(target), { recursive: true });
fs.writeFileSync(target, gzipSync(fs.readFileSync(small), { level: 9 }));
fs.rmSync(dir, { recursive: true, force: true });
console.log(`${target} (${Math.round(fs.statSync(target).size / 1000)} kB)`);
process.exit(0);
