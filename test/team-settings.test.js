// What Team settings hands people to paste (public/team-settings.js), and what the page leaves out by role. The server's side of it is
// in accounts.test.js, tokens.test.js and machines.test.js.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { test } from 'node:test';
import { DEFAULT_LIMIT, VENDORS as SHOWN, claudeCommand, clientJson, limitOptions, loopLine, runnerCommand } from '../public/team-settings.js';
import { tokenVar } from '../scripts/agents.js';
import { parseRunnerArgs } from '../scripts/runner.js';
import { DEFAULT_REQUESTS } from '../src/limits.js';
import { VENDORS } from '../src/tokens.js';
import { cheapPasswords, startServer } from './helpers.js';

const PASSWORD = 'correct horse battery';
cheapPasswords();
const read = (file) => fs.readFileSync(new URL(`../public/${file}`, import.meta.url), 'utf8');
// What a shell makes of a command: its arguments, and the variables set in front of it.
const words = (command, program) => execFileSync('/bin/sh', ['-c', `${program}() { printf '%s\\n' "$KANBAN_RUNNER_TOKEN" "$@"; }; ${command}`], { encoding: 'utf8' }).trimEnd().split('\n');

async function team(t) {
  const s = await startServer();
  t.after(() => s.close());
  const as = (headers) => async (method, url, body) => {
    const res = await fetch(s.base + url, { method, headers: { 'content-type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
    return { status: res.status, cookie: res.headers.get('set-cookie')?.split(';')[0], body: await res.json().catch(() => null) };
  };
  const director = as({ 'x-role': 'director' });
  await director('POST', '/api/projects', { key: 'APP', name: 'App' });
  const personal = (await director('GET', '/api/projects')).body;
  const ann = as({ cookie: (await director('POST', '/api/team-mode', { username: 'ann', password: PASSWORD })).cookie });
  return { s, as, ann, personal };
}

test('the setup command and the JSON for a new agent connect as that agent', async (t) => {
  const { s, ann } = await team(t);
  const { token } = (await ann('POST', '/api/teams/1/tokens', { name: 'ann-claude' })).body;

  const [, ...args] = words(claudeCommand(s.base, token), 'claude');
  assert.deepEqual(args, ['mcp', 'add', '--transport', 'http', '--scope', 'user', 'kanban', `${s.base}/mcp`, '--header', `Authorization: Bearer ${token}`]);

  const { url, headers } = JSON.parse(clientJson(s.base, token)).mcpServers.kanban;
  const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'create_task', arguments: { project: 'APP', title: 'Made by the agent' } } };
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(call) });
  assert.equal(res.status, 200);
  assert.equal((await ann('GET', '/api/tasks/APP-1')).body.created_by, 'ann-claude');
  const [row] = (await ann('GET', '/api/teams/1/tokens')).body.tokens;
  assert.ok(row.last_used_at, 'the page can say that it has connected');
});

test('the lines for a loop and a machine are what the scripts read', () => {
  for (const name of ['ann-claude', 'Ann.Codex_2', 'x--y']) assert.equal(loopLine(name, 'kba_x'), `${tokenVar(name)}=kba_x`);

  const [token, ...args] = words(runnerCommand('https://board.example.com', 'kbr_x', ['APP', 'API']).replaceAll('~/', '/home/ann/'), 'npm');
  assert.equal(token, 'kbr_x');
  assert.deepEqual(args.slice(0, 3), ['run', 'runner', '--']);
  const options = parseRunnerArgs(args.slice(3), {});
  assert.equal(options.url, 'https://board.example.com');
  assert.deepEqual(Object.fromEntries(Object.entries(options.repos)), { APP: '/home/ann/code/app', API: '/home/ann/code/api' });
});

test('the page offers every vendor the board knows', () => {
  assert.deepEqual(SHOWN.map((v) => v.value), ['', ...VENDORS]);
});

test('on a team board a project says which team it is in, and on a personal one nothing changes', async (t) => {
  const { ann, personal } = await team(t);
  assert.equal('team' in personal[0], false);
  await ann('PATCH', '/api/teams/1', { name: 'Harbor crew' });
  assert.deepEqual((await ann('GET', '/api/projects')).body[0].team, { id: 1, name: 'Harbor crew' });
});

test('what the page hides from a role still exists under that name', () => {
  const css = read('styles.css');
  const rule = css.slice(css.indexOf("body:not([data-role='admin'])"), css.indexOf('{ display: none; }', css.indexOf("body[data-role='viewer'] button:is(")));
  const page = read('app.js') + read('lead.js') + read('index.html');
  const named = [...rule.matchAll(/\[data-action(\^|\$)?='([^']+)'\]/g)];
  assert.ok(named.length > 10);
  for (const [, how, name] of named) assert.match(page, new RegExp(`data-action="${{ '^': `${name}[\\w-]`, $: `[\\w-]+${name}"` }[how] ?? `${name}"`}`), name);
  for (const [, id] of rule.matchAll(/#([\w-]+)/g)) assert.ok(page.includes(`id="${id}"`), id);
  for (const [, name] of rule.matchAll(/[(\s]\.([\w-]+)/g)) assert.ok(new RegExp(`class="[^"]*\\b${name}\\b`).test(page), name);
});

test('the menu of request limits has the default, and whatever an admin set', () => {
  assert.deepEqual(DEFAULT_LIMIT, DEFAULT_REQUESTS);
  const values = (own, current, normal) => limitOptions({ request_limit: own, requests_a_minute: current }, normal).map((o) => o.value);
  assert.deepEqual(values(null, 600, 600), ['', 60, 300, 1200, 3000, 6000, 20_000]);
  assert.deepEqual(values(45, 45, 600), ['', 45, 60, 300, 1200, 3000, 6000, 20_000], 'set over the API');
  assert.deepEqual(values(600, 600, 600), ['', 60, 300, 600, 1200, 3000, 6000, 20_000], 'the default, but set');
  assert.deepEqual(limitOptions({ request_limit: null, requests_a_minute: 6000 }, 6000)[0], { value: '', label: '6,000 a minute', hint: 'The default' });
});
