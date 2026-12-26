// Shared harness for feature test files: an in-memory server plus HTTP and MCP callers.
import './quick-git.js';
import './temp-folders.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { duplexPair } from 'node:stream';
import { PASSWORD_COST } from '../src/accounts.js';
import { MIGRATIONS, openDb } from '../src/db.js';
import { createApp } from '../src/server.js';

// For a test file that signs people in and isn't about how passwords are kept: hashing one takes a quarter of a second otherwise.
export const cheapPasswords = () => Object.assign(PASSWORD_COST, { N: 1024, r: 8, p: 1 });

// A request to a server in this process, over HTTP but not over the network: the two ends are connected in memory. Over the network each one
// waits several times for the machine to get back to this process, which takes far longer than the answer when that is busy. What needs a
// real connection (live updates, one that is cut off, the clients in scripts/) uses fetch and the address in `base`.
async function ask(server, url, { method = 'GET', headers, body } = {}) {
  await new Promise(setImmediate); // As over the network, timers and everybody else get their turn in between.
  return new Promise((resolve, reject) => {
    const [client, socket] = duplexPair();
    socket.remoteAddress = '127.0.0.1';
    socket.on('close', () => socket.writableFinished || client.destroy(new Error('The server hung up')));
    server.emit('connection', socket);
    const req = http.request(url, { method, headers, createConnection: () => client }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (part) => (text += part)).on('error', reject).on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], text }));
    });
    req.on('error', reject).end(body);
  });
}

// opts go to createApp (e.g. {directorKey}).
export async function startServer(opts = {}) {
  const app = createApp({ dbPath: ':memory:', ...opts });
  // A connection for each request. With Node 26.7, fetch sends the next one on a connection that was quiet only once something else wakes this
  // process, up to half a second later.
  app.server.prependListener('request', (req, res) => res.setHeader('connection', 'close'));
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;

  // agent: the X-Agent name. role: "director" sends X-Role like the board UI does; directorKey sends X-Director-Key.
  async function call(method, urlPath, body, agent = 'tester', { role, directorKey } = {}) {
    const headers = { 'content-type': 'application/json', 'x-agent': agent };
    if (role) headers['x-role'] = role;
    if (directorKey) headers['x-director-key'] = directorKey;
    const { status, type, text } = await ask(app.server, base + urlPath, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const json = type?.includes('json');
    // Nothing that an agent is told may have a gap where a word should be.
    if (urlPath.endsWith('/loop/next')) assert.doesNotMatch(text, /\$\{|\[object |\bNaN\b/, 'left unfilled');
    return { status, body: text && json ? JSON.parse(text) : text || null };
  }
  const director = (method, urlPath, body) => call(method, urlPath, body, 'human', { role: 'director', directorKey: opts.directorKey });

  async function mcp(method, params = {}, agent = 'mcp-agent') {
    const { text } = await ask(app.server, `${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-agent': agent },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    return JSON.parse(text).result;
  }

  // Calls an MCP tool; returns the parsed JSON result, or {error} for tool errors.
  async function rpc(name, args, agent) {
    const result = await mcp('tools/call', { name, arguments: args }, agent);
    const text = result.content[0].text;
    return result.isError ? { error: text } : JSON.parse(text);
  }

  return { app, base, call, director, rpc, mcp, close: () => app.close() };
}

// What `git init` makes, made once by each test file and copied from then on.
let empty = null;
function emptyRepo(dir) {
  if (empty) return fs.cpSync(empty, path.join(dir, '.git'), { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  empty = fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-empty-'));
  fs.cpSync(path.join(dir, '.git'), empty, { recursive: true });
  process.on('exit', () => fs.rmSync(empty, { recursive: true, force: true }));
}

// A throwaway git repo. commit({path: content}, message) writes files and commits them, returning the SHA. Only git() has a name to commit
// with. named: whoever commits there has one, as in most people's repos.
export function tempRepo({ named = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-repo-'));
  const git = (...args) =>
    execFileSync('git', ['-C', dir, ...args], {
      encoding: 'utf8',
      env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
    }).trim();
  emptyRepo(dir);
  if (named) fs.appendFileSync(path.join(dir, '.git', 'config'), '[user]\n\tname = t\n\temail = t@t\n');
  const commit = (files, message = 'change') => {
    for (const [file, content] of Object.entries(files)) {
      const full = path.join(dir, file);
      if (content === null) {
        fs.rmSync(full);
        continue;
      }
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    git('add', '-A');
    git('commit', '-q', '-m', message);
    return headOf(dir);
  };
  return { dir, git, commit, remove: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

// The commit that is checked out, right after it was made: then git has it in a file of its own.
function headOf(dir) {
  const read = (file) => fs.readFileSync(path.join(dir, '.git', file), 'utf8').trim();
  const head = read('HEAD');
  return head.startsWith('ref: ') ? read(head.slice(5)) : head;
}

// Commits files on a branch and returns the SHA, without a checkout: one git process does it all. A file is its text, null (gone) or {link}.
// The branch goes on from `from`: itself, where it is there already. No filter or .gitignore has a say.
export function commitOnBranch(dir, branch, files, from) {
  const data = (text) => `data ${Buffer.byteLength(text)}\n${text}\n`;
  const all = Object.entries(files).map(([file, content]) => [JSON.stringify(file), content]);
  const gone = all.filter(([, content]) => content === null).map(([name]) => `D ${name}\n`);
  const kept = all.filter(([, content]) => content !== null).map(([name, content]) => {
    const text = typeof content === 'string';
    return `M ${text ? '100644' : '120000'} inline ${name}\n${data(text ? content : content.link)}`;
  });
  const input = `commit refs/heads/${branch}\nmark :1\ncommitter t <t@t> now\n${data('work\n')}from ${from}^0\n${[...gone, ...kept].join('')}\nget-mark :1\ndone\n`;
  return execFileSync('git', ['-C', dir, 'fast-import', '--quiet', '--done', '--force', '--date-format=now'], { encoding: 'utf8', input }).trim();
}

// Puts what is in a board file into the version from before a migration, named by words in it: every row, with the columns there were.
export function asBefore(file, words) {
  const at = MIGRATIONS.findIndex((m) => m.includes(words));
  if (at < 0) throw new Error(`No migration says ${words}`);
  const before = `${file}.before`;
  const db = openDb(before, { migrations: MIGRATIONS.slice(0, at) });
  db.exec('PRAGMA foreign_keys = OFF');
  db.prepare('ATTACH ? AS later').run(file);
  const tables = (of) => db.prepare(`SELECT name FROM ${of}.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all().map((t) => t.name);
  const columns = (of, table) => db.prepare(`SELECT name FROM pragma_table_info(?, ?)`).all(table, of).map((c) => c.name);
  for (const table of tables('main').filter((t) => tables('later').includes(t))) {
    const shared = columns('main', table).filter((c) => columns('later', table).includes(c)).map((c) => `"${c}"`).join(', ');
    db.exec(`DELETE FROM main."${table}"; INSERT INTO main."${table}" (${shared}) SELECT ${shared} FROM later."${table}"`);
  }
  db.exec('DETACH later');
  db.close();
  for (const end of ['', '-wal', '-shm']) fs.rmSync(file + end, { force: true });
  fs.renameSync(before, file);
}

// The texts, numbers and yes or no in what a turn has under these fields that its prompt lacks. For the prompts of the lead's text agents.
export function lacking(prompt, turn, fields) {
  const leaves = (v) => (v !== null && typeof v === 'object' ? Object.values(v).flatMap(leaves) : v === null ? [] : [v]);
  return fields.flatMap((f) => {
    if (turn[f] === undefined) return [`${f}: the turn itself has none`];
    return [...(prompt.includes(`## ${f}\n`) ? [] : [f]), ...leaves(turn[f]).filter((v) => !prompt.includes(typeof v === 'string' ? JSON.stringify(v).slice(1, -1) : String(v))).map((v) => `${f}: ${v}`)];
  });
}
