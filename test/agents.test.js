// The agent registry, the text protocol, and the worker that runs a CLI through a loop.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer, tempRepo } from './helpers.js';
import { runnerKit } from './runner-helpers.js';
import { BUILTIN_AGENTS, agentCommand, agentSpec, deniedIn, ensureMcp, ignoredRulesIn, loadAgents, parseAgentList, parseOutput, tokenVar } from '../scripts/agents.js';
import { parseBridgeArgs, runAgents } from '../scripts/loop-bridge.js';
import { launchGeminiLoop, parseLaunchArgs } from '../scripts/launch-gemini-loop.js';
import { boardClient } from '../scripts/loop-agent-runner.js';
import { boardApi, createWorker, putAt, runCli } from '../scripts/loop-worker.js';
import { applyPlan, buildTextPrompt, parseReply, repairPrompt } from '../scripts/text-protocol.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-agents-'));
let s;
const kit = runnerKit(() => s);
before(async () => {
  s = await startServer();
});
after(async () => {
  await s.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
const builtin = loadAgents({ env: {}, file: undefined });
const agentsFile = (content) => {
  const file = path.join(dir, `${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(file, JSON.stringify(content));
  return file;
};

// ------------------------------------------------------------ registry

test('every built-in agent starts without a person, with its prompt and model in the right place', () => {
  for (const name of Object.keys(BUILTIN_AGENTS)) {
    const spec = agentSpec(name, builtin);
    const plain = agentCommand(spec, 'headless', { prompt: 'do it', repo: '/r', board: 'http://b' });
    assert.equal(plain.bin, spec.bin);
    assert.ok(plain.args.includes('do it'), name);
    assert.ok(!plain.args.some((a) => /\{\w+\}/.test(a.replace(/^\{"mcpServers.*/, ''))), `${name} has an unfilled slot: ${plain.args}`);
    const modelled = agentCommand(spec, 'headless', { prompt: 'do it', model: 'm1', board: 'http://b' });
    assert.equal(modelled.args[modelled.args.indexOf('m1') - 1], '--model', name);
    assert.equal(modelled.args.length, plain.args.length + 2, 'only the model is added');
  }
  assert.deepEqual(agentCommand(agentSpec('codex', builtin), 'headless', { prompt: 'p', repo: '/r', model: 'x' }).args.filter((a, i, all) => a !== '-c' && all[i - 1] !== '-c'), ['exec', '--model', 'x', 'p', '--json', '--approve-for-me', '--add-dir', '/r']);
});

test("the API key stays in the environment, not in the command line everyone can list", () => {
  const { args, env } = agentCommand(agentSpec('claude', builtin), 'headless', { prompt: 'p', board: 'http://b', apiKey: 'top-secret' });
  assert.ok(!args.join(' ').includes('top-secret'));
  assert.equal(env.KANBAN_API_KEY, 'top-secret');
  const config = JSON.parse(args[args.indexOf('--mcp-config') + 1]);
  assert.equal(config.mcpServers.kanban.headers['X-Agent'], 'claude');
  assert.equal(config.mcpServers.kanban.headers.Authorization, 'Bearer ${KANBAN_API_KEY}');
});

test('each agent gets its own token, and never sees another one', async (t) => {
  assert.equal(tokenVar('ann-claude'), 'KANBAN_TOKEN_ANN_CLAUDE');
  process.env.KANBAN_TOKEN_ANN_CLAUDE = 'token-of-ann';
  process.env.KANBAN_TOKEN_BOB_CODEX = 'token-of-bob';
  t.after(() => {
    delete process.env.KANBAN_TOKEN_ANN_CLAUDE;
    delete process.env.KANBAN_TOKEN_BOB_CODEX;
  });
  const vars = { prompt: 'p', board: 'http://b', apiKey: 'shared' };
  const key = (kind, agent) => agentCommand({ ...agentSpec(kind, builtin), agent }, 'headless', vars).env.KANBAN_API_KEY;
  assert.equal(key('claude', 'ann-claude'), 'token-of-ann');
  assert.equal(key('codex', 'bob-codex'), 'token-of-bob');
  assert.equal(key('claude', 'someone-else'), 'shared', 'without a token: the API key, as before');

  // What a program started for Ann's agent really finds in its environment.
  const { env } = agentCommand({ ...agentSpec('claude', builtin), agent: 'ann-claude' }, 'headless', vars);
  const seen = await runCli({ bin: process.execPath, args: ['-e', 'console.log(JSON.stringify(process.env))'], env }, { cwd: os.tmpdir(), timeoutMs: 20_000 });
  assert.equal(JSON.parse(seen.stdout).KANBAN_API_KEY, 'token-of-ann');
  assert.equal(seen.stdout.includes('token-of-bob'), false);

  // The bridge's own calls for an agent carry that agent's token.
  const sent = [];
  const fetchFn = async (url, req) => (sent.push(req.headers.Authorization), { ok: true, json: async () => ({}) });
  await boardApi({ url: 'http://b', apiKey: 'shared' }, 'bob-codex', fetchFn)('GET', '/api/projects');
  await boardApi({ url: 'http://b', apiKey: '' }, 'nobody', fetchFn)('GET', '/api/projects');
  assert.deepEqual(sent, ['Bearer token-of-bob', undefined]);
});

test('the side window is told which token belongs to which agent, and a dry run never prints one', async () => {
  const env = { KANBAN_TOKEN_ANTIGRAVITY: 'token-of-gemini' };
  const plan = await launchGeminiLoop(parseLaunchArgs(['APP', '--dry-run'], {}), { env, fetchApi: async () => ({ status: 'running' }), exec: async () => ({ stdout: '' }) });
  assert.deepEqual(plan.runnerConfig.keys, { antigravity: '<redacted>' });
  assert.equal(JSON.stringify(plan).includes('token-of-gemini'), false);

  const sent = [];
  const fetchFn = async (url, req) => (sent.push(req.headers.Authorization), { ok: true, json: async () => ({ status: 'running' }) });
  await boardClient({ boardUrl: 'http://b', project: 'APP', apiKey: '', keys: { antigravity: 'token-of-gemini' } }, fetchFn).status();
  await boardClient({ boardUrl: 'http://b', project: 'APP', apiKey: 'shared' }, fetchFn).status();
  assert.deepEqual(sent, ['Bearer token-of-gemini', 'Bearer shared']);
});

test('agents.json adds agents, extends built-ins and says what is wrong with a bad entry', () => {
  const agents = loadAgents({
    file: agentsFile({
      agents: {
        qwen: { extends: 'opencode', provider: 'local', model: 'ollama/qwen3-coder', roles: ['implement'] },
        mine: { bin: 'my-agent', headless: ['--task', '{prompt}'], usage_limit: ['come back tomorrow'] },
        claude: { model: 'haiku' },
      },
    }),
  });
  assert.equal(agents.qwen.agent, 'qwen');
  assert.equal(agents.qwen.bin, 'opencode');
  assert.deepEqual(agentCommand(agents.qwen, 'headless', { prompt: 'p' }).args, ['run', '--auto', '--format', 'json', '--model', 'ollama/qwen3-coder', 'p']);
  assert.equal(agents.mine.protocol, 'text');
  assert.equal(agents.claude.agent, 'claude');
  assert.ok(agentCommand(agents.claude, 'headless', { prompt: 'p' }).args.includes('haiku'));
  for (const [bad, want] of [
    [{ x: { headless: ['{prompt}'] } }, /bin is required/],
    [{ x: { bin: 'a', headless: ['no prompt'] } }, /must contain \{prompt\}/],
    [{ x: { bin: 'a', headless: ['{prompt}'], colour: 'red' } }, /unknown fields: colour/],
    [{ x: { extends: 'nope' } }, /extends unknown agent/],
    [{ x: { bin: 'a', headless: ['{prompt}'], model: 'm' } }, /"model" has no effect/],
    [{ x: { bin: 'a', headless: ['{prompt}'], roles: ['boss'] } }, /unknown boss/],
  ]) {
    assert.throws(() => loadAgents({ file: agentsFile({ agents: bad }) }), want);
  }
  assert.throws(() => loadAgents({ file: '/nope.json' }), /not found/);
});

test('one CLI can hold two seats under two names, but never one name twice', () => {
  assert.deepEqual(parseAgentList('ann=claude, bob=agy', builtin).map((a) => [a.agent, a.bin]), [['ann', 'claude'], ['bob', 'agy']]);
  assert.throws(() => parseAgentList('claude,claude', builtin), /"claude" is there twice/);
  assert.throws(() => parseAgentList('clod', builtin), /Unknown agent CLI "clod"/);
});

test('output is read as each CLI really prints it, with cached tokens kept apart', () => {
  const read = (name, out) => parseOutput(builtin[name], out);
  // Trimmed from real runs of claude, codex-cli 0.177 and agy.
  const claude = read('claude', '{"total_cost_usd":0.179,"usage":{"input_tokens":2,"cache_creation_input_tokens":22078,"cache_read_input_tokens":12022,"output_tokens":4},"modelUsage":{"claude-opus-5-6":{"costUSD":0.179}},"is_error":false,"result":"OK","type":"result"}');
  assert.deepEqual(claude, { text: 'OK', error: false, usage: { input_tokens: 22080, output_tokens: 4, cached_tokens: 12022, cost_usd: 0.179, model: 'claude-opus-5-6' } });
  const codex = read('codex', '{"type":"thread.started","thread_id":"1"}\n{"type":"item.completed","item":{"type":"agent_message","text":"OK"}}\n{"type":"turn.completed","usage":{"input_tokens":17715,"cached_input_tokens":9472,"output_tokens":5}}\n');
  assert.deepEqual(codex, { text: 'OK', error: false, usage: { input_tokens: 8243, output_tokens: 5, cached_tokens: 9472 } });
  const agy = read('gemini', '{"status":"SUCCESS","response":"OK\\n","usage":{"input_tokens":12375,"output_tokens":23,"thinking_tokens":21,"cache_read_tokens":0}}');
  assert.deepEqual(agy, { text: 'OK\n', error: false, usage: { input_tokens: 12375, output_tokens: 23, cached_tokens: 0 } });
  // What it counts as input leaves the cache reads out already, so nothing is taken off.
  const cached = read('gemini', '{"status":"SUCCESS","response":"OK","usage":{"input_tokens":900,"output_tokens":5,"cache_read_tokens":40000}}');
  assert.deepEqual(cached.usage, { input_tokens: 900, output_tokens: 5, cached_tokens: 40000 });
  // Anything that isn't what we expect is still text, never a crash.
  for (const name of Object.keys(builtin)) assert.equal(read(name, 'Segmentation fault').text.includes('Segmentation fault'), true, name);
});

test('the MCP server is registered once, for CLIs that need it', async () => {
  const calls = [];
  const exec = async (bin, args) => (calls.push([bin, ...args]), { stdout: args[1] === 'list' ? 'github  https://x' : '' });
  assert.equal((await ensureMcp(builtin.gemini, { board: 'http://b', apiKey: 'k' }, exec)).status, 'configured');
  assert.deepEqual(calls.at(-1), ['agy', 'mcp', 'add', '--header', 'X-Agent: antigravity', '--header', 'Authorization: Bearer k', 'kanban', 'http://b/mcp']);
  const listed = async () => ({ stdout: 'NAME    TYPE  STATUS   COMMAND/URL\nkanban  http  enabled  http://localhost:8080/mcp\n' });
  assert.equal((await ensureMcp(builtin.gemini, { board: 'http://127.0.0.1:8080' }, listed)).status, 'already_configured');
  assert.deepEqual(await ensureMcp(builtin.gemini, { board: 'http://localhost:9090' }, listed), { status: 'other_board', url: 'http://localhost:8080' });
  // Codex is told on its command line, so its own config never decides which board it works on.
  assert.equal((await ensureMcp(builtin.codex, { board: 'http://b' }, exec)).status, 'not_needed');
  const codex = agentCommand({ ...builtin.codex, agent: 'ann' }, 'headless', { prompt: 'go', board: 'http://b', apiKey: 'k' });
  assert.deepEqual(codex.args.slice(1, 7), ['-c', 'mcp_servers.kanban.url="http://b/mcp"', '-c', 'mcp_servers.kanban.http_headers={"X-Agent"="ann"}', '-c', 'mcp_servers.kanban.bearer_token_env_var="KANBAN_API_KEY"']);
  assert.equal(codex.args.join(' ').includes('bearer_token_env_var="k"'), false, 'the key itself stays in the environment');
  assert.equal((await ensureMcp(builtin.opencode, { board: 'http://b' }, exec)).status, 'not_needed');
});

// ------------------------------------------------------- text protocol

test('closing lines are read whatever the markdown around them, and the last ones win', () => {
  const r = parseReply(`Let me think. VERDICT: maybe accept?
VERDICT: accept
Wait, no.

**VERDICT:** changes
**FEEDBACK:** The parser drops
the last line.

- Fix it
### LESSON: Test the last line of every file.`);
  assert.equal(r.verdict, 'changes');
  assert.match(r.feedback, /^The parser drops\nthe last line\.\n\n- Fix it$/);
  assert.equal(r.lesson, 'Test the last line of every file.');

  const done = parseReply('SUMMARY: Did it.\nCRITERION 1: test "a"\n- **CRITERION 2**: seen in the browser\nCRITERION 3: <how you know>\nCHECK unit tests: passed\nCHECK `lint`: failed (2 errors)\nNO_CODE');
  assert.equal(done.summary, 'Did it.');
  assert.deepEqual([...done.criteria], [[1, 'test "a"'], [2, 'seen in the browser']]);
  assert.deepEqual(done.checks, [{ name: 'unit tests', passed: true }, { name: 'lint', passed: false }]);
  assert.equal(done.no_code, true);
});

test("a CLI that prints its prompt back isn't taken at the examples' word", () => {
  const turn = { action: 'review', instructions: 'Review APP-1. Then call review_task (x).', task: { key: 'APP-1', title: 'T', handoff: { submitted_by: 'ann', commit: 'abc' }, repo: { path: '/r', base_branch: 'main' } } };
  const prompt = buildTextPrompt(turn, { project: 'APP', agent: 'bob' });
  assert.ok(!prompt.includes('review_task'));
  assert.equal(parseReply(prompt, prompt).verdict, null);
  assert.equal(parseReply(`${prompt}\n\nVERDICT: accept`, prompt).verdict, 'accept');
  assert.equal(parseReply(prompt.split('\n').map((l) => `> ${l}`).join('\n')).verdict, null, 'even quoted');
});

test('a plan becomes tasks in dependency order, and a refused one does not sink the rest', async () => {
  await s.director('POST', '/api/projects', { key: 'PLAN', name: 'x', hands_off: true });
  const board = async (method, at, body) => {
    const res = await s.call(method, at, body, 'ann');
    if (res.status >= 400) throw new Error(res.body.error);
    return res.body;
  };
  const old = (await board('POST', '/api/tasks', { project: 'PLAN', title: 'Old' })).key;
  const { plan } = parseReply(`Thinking…\n\`\`\`json\n${JSON.stringify({
    tasks: [
      { ref: 'b', title: 'Second', depends_on: ['a', old] },
      { ref: 'a', title: 'First', criteria: ['Works'] },
      { title: '' },
      { ref: 'x', title: 'Circle 1', depends_on: ['y'] },
      { ref: 'y', title: 'Circle 2', depends_on: ['x'] },
    ],
    update: [{ task: old, status: 'todo', priority: 'high' }, { task: 'PLAN-99', status: 'todo' }],
  })}\n\`\`\``);
  const out = await applyPlan(plan, { project: 'PLAN', board });
  assert.equal(out.created.length, 4);
  assert.equal(out.problems.length, 2, out.problems.join('; '));
  const second = (await board('GET', '/api/tasks?project=PLAN')).find((t) => t.title === 'Second');
  assert.equal(second.depends_on.length, 2);
  assert.equal((await board('GET', `/api/tasks/${old}`)).status, 'todo');
  assert.match(parseReply('```json\n{nope\n```').plan_error, /isn't valid JSON/);
});

// -------------------------------------------------------------- worker

const script = (name, body) => {
  const file = path.join(dir, `${name}.mjs`);
  fs.writeFileSync(file, `import fs from 'node:fs';\nconst prompt = process.argv[2];\n${body}\n`);
  const args = [file, '{prompt}'];
  return { [name]: { bin: process.execPath, headless: args, provider: name, limits: { web: args, read: args, run: args } } };
};
async function setup(key, bodies, extra = {}) {
  const repo = await kit.project(key, { merge_queue: true, ...extra });
  const agents = loadAgents({ file: agentsFile({ agents: Object.assign({}, ...Object.entries(bodies).map(([n, b]) => script(n, b))) }) });
  const log = [];
  const opts = { ...parseBridgeArgs([key, '--poll', '1', '--turn-timeout', '0.05'], {}), url: s.base, apiKey: '', waitSeconds: 0 };
  const worker = (name, deps = {}) => createWorker({ ...opts, ...deps.opts }, agents[name], { log: (m) => log.push(m), sleep: async () => {}, ...deps });
  await s.call('POST', `/api/projects/${key}/loop/start`, { goal: 'g', participants: Object.keys(bodies) });
  return { repo, agents, worker, log, opts };
}

test('unfinished work is committed on its branch and handed back with a note', async () => {
  const { worker, repo } = await setup('HALF', { ann: "fs.writeFileSync('half.txt', 'half'); console.log('I got this far');", bob: '' });
  const { key } = (await s.call('POST', '/api/tasks', { project: 'HALF', title: 'T', status: 'todo' })).body;
  await worker('ann', { opts: { once: true } }).work();
  // It changed files, so it's submitted: silence isn't refusal.
  assert.equal((await kit.get(key)).status, 'review');
  assert.equal(repo.git('show', `kanban/${key.toLowerCase()}:half.txt`), 'half');
  assert.equal(repo.git('status', '--porcelain'), '', 'the main checkout is untouched');
  assert.equal(fs.existsSync(path.join(repo.dir, 'half.txt')), false);
});

test('a reviewer reads the submitted commit, whatever lies in the task’s folder', async () => {
  const seen = path.join(dir, 'seen');
  const { worker, repo, log } = await setup('OLD', { ann: '', bob: `fs.writeFileSync(${JSON.stringify(seen)}, fs.readFileSync('a.txt', 'utf8')); console.log('VERDICT: accept\\nFEEDBACK: fine');` }, { verification: false });
  const { key } = await kit.work(repo, 'OLD', { 'a.txt': 'round 2\n' });
  const folder = path.join(repo.dir, '.kanban', 'worktrees', key);
  // The reviewer's folder is still at the round before, with a file that was never committed.
  repo.git('worktree', 'add', '-q', '--detach', folder, 'main');
  fs.writeFileSync(path.join(folder, 'a.txt'), 'round 1, not committed\n');
  await worker('bob', { opts: { once: true } }).work();
  assert.equal((await kit.get(key)).reviews.at(-1).event, 'accepted', log.join('\n'));
  assert.equal(fs.readFileSync(seen, 'utf8'), 'round 2\n');
  assert.equal(fs.readFileSync(path.join(folder, 'a.txt'), 'utf8'), 'round 1, not committed\n', 'and the folder is left as it was');
});

test('a planned task whose answer got lost is not made twice', async () => {
  const plan = JSON.stringify({ tasks: [{ title: 'Only once', criteria: ['C'] }, { title: 'And this', criteria: ['C'] }] });
  const { worker, repo, opts, log } = await setup('TWICE', { ann: `console.log('\\u0060\\u0060\\u0060json\\n' + ${JSON.stringify(plan)} + '\\n\\u0060\\u0060\\u0060');`, bob: '' });
  const real = boardApi(opts, 'ann');
  const lost = new Set();
  const api = async (method, at, body) => {
    if (at.endsWith('/loop/next')) return { action: 'plan', instructions: 'Plan', goal: 'g' };
    const out = await real(method, at, body);
    // The board has saved it, and the answer doesn't arrive.
    if (method === 'POST' && at === '/api/tasks' && !lost.has(body.title)) {
      lost.add(body.title);
      throw new TypeError('fetch failed');
    }
    return out;
  };
  await worker('ann', { opts: { once: true, repo: repo.dir }, api }).work();
  const titles = (await s.call('GET', '/api/tasks?project=TWICE')).body.map((t) => t.title).sort();
  assert.deepEqual(titles, ['And this', 'Only once'], log.join('\n'));
  assert.equal(lost.size, 2);
});

test('a turn that ends while the board is away is handed in when it is back, not done again', async () => {
  const { worker, log, opts, repo } = await setup('AWAY', { ann: "fs.appendFileSync('turns.txt', 'one\\n'); console.log('SUMMARY: done\\nCRITERION 1: seen');", bob: "console.log('VERDICT: accept\\nFEEDBACK: fine');" }, { verification: false });
  const { key } = (await s.call('POST', '/api/tasks', { project: 'AWAY', title: 'T', status: 'todo', criteria: ['C'] })).body;
  // Every request after the turn was given out fails twice: not reached, then a proxy that has no board behind it.
  const flaky = (name) => {
    const api = boardApi(opts, name);
    const failed = new Map();
    return async (method, at, body) => {
      const n = failed.get(method + at) ?? 0;
      if (!at.endsWith('/loop/next') && n < 2) {
        failed.set(method + at, n + 1);
        throw n ? Object.assign(new Error('HTTP 502'), { status: 502 }) : new TypeError('fetch failed');
      }
      return api(method, at, body);
    };
  };
  await worker('ann', { opts: { once: true }, api: flaky('ann') }).work();
  let task = await kit.get(key);
  assert.deepEqual([task.status, task.handoff.summary, task.criteria[0].done], ['review', 'done', true], log.join('\n'));
  assert.equal(repo.git('show', `${task.handoff.commit}:turns.txt`), 'one');
  assert.match(log.join('\n'), /Can't reach the board \(fetch failed\); keeping what this turn did/);
  await worker('bob', { opts: { once: true }, api: flaky('bob') }).work();
  task = await kit.get(key);
  assert.equal(task.reviews.at(-1).event, 'accepted', log.join('\n'));
});

test('a board that stays away is given up on after an hour, and a refusal at once', async () => {
  const { worker, repo } = await setup('LOST', { ann: "console.log('VERDICT: accept\\nFEEDBACK: fine');", bob: '' });
  for (const [status, want] of [[undefined, 3601], [403, 1]]) {
    let clock = 0;
    let asked = 0;
    let left = 0;
    const api = async (method, at) => {
      if (at.endsWith('/loop/next')) return { action: 'verify_completion', instructions: 'Look', proposal: {} };
      if (at.endsWith('/repo')) return { base: 'main' };
      if (at.endsWith('/loop/release')) left += 1;
      else asked += 1;
      throw Object.assign(new Error('no'), { status });
    };
    await worker('ann', { opts: { once: true, repo: repo.dir }, api, now: () => clock, sleep: async (ms) => (clock += ms) }).work();
    assert.equal(asked, want, `status ${status}`);
    assert.equal(left, 1, 'that it leaves is said once');
  }
});

test('a lead turn is asked and answered in text, in a throwaway checkout, by any agent', async () => {
  const say = (body) => `console.log(${JSON.stringify('```json\n')} + JSON.stringify(${body}) + ${JSON.stringify('\n```')});`;
  const parts = "Object.fromEntries(['users', 'value', 'different', 'signals', 'off_limits', 'in_hands_when'].map((p) => [p, p === 'in_hands_when' ? 'merged' : `The ${p}`]))";
  const { agents, opts, repo, log } = await setup('LEADS', {
    ann: `fs.writeFileSync('stray.txt', prompt); if (!fs.existsSync('ok.txt')) process.exit(1); if (!prompt.includes('Who is this product for')) process.exit(1); ${say(`{ parts: ${parts} }`)}`,
    bob: `if (prompt.includes('What the Director wants')) process.exit(1); ${say("{ parts: Object.fromEntries(['users', 'value', 'different', 'signals', 'off_limits', 'in_hands_when'].map((p) => [p, { verdict: 'holds' }])), none_found: 'Searched for it' }")}`,
  });
  await s.director('POST', '/api/projects/LEADS/loop/start', { mode: 'lead', goal: 'Work on a phone' });
  // One that could talk to the board itself answers in text, too.
  for (const name of ['ann', 'bob']) {
    const spec = { ...agents[name], protocol: name === 'bob' ? 'mcp' : 'text' };
    await createWorker({ ...opts, once: true }, spec, { log: (m) => log.push(m), sleep: async () => {}, buildMcpPrompt: () => assert.fail('not asked through MCP') }).work();
  }
  const lead = (await s.call('GET', '/api/projects/LEADS/lead')).body;
  assert.deepEqual(lead.turns.map((t) => [t.kind, t.agent, t.status]), [['check_brief', 'bob', 'done'], ['draft_brief', 'ann', 'done']], log.join('\n'));
  assert.equal(lead.brief.parts[0].text, 'The users');
  assert.equal(lead.brief.parts[0].checked_by, 'bob');
  assert.equal(repo.git('status', '--porcelain'), '', 'what it wrote is thrown away');
});

test('a lead turn without a usable answer fails with the reason, and running out of usage gives it back', async () => {
  const { worker } = await setup('LEADF', { ann: "console.log('I think it is for everyone');", bob: "console.error('You have hit your usage limit.'); process.exit(1);", cy: "console.log('```json\\n{\"parts\":{}}\\n```');" });
  const turns = async () => (await s.call('GET', '/api/projects/LEADF/lead')).body.turns.map((t) => [t.agent, t.status, t.note]);
  await s.director('POST', '/api/projects/LEADF/loop/start', { mode: 'lead' });
  await worker('ann', { opts: { once: true } }).work();
  assert.deepEqual(await turns(), [['ann', 'failed', 'it gave no JSON block']]);
  await worker('bob', { opts: { once: true } }).work();
  assert.deepEqual((await turns())[0], ['bob', 'released', 'it ran out of usage']);
  await worker('cy', { opts: { once: true } }).work();
  assert.match((await turns())[0][2], /^the board refused its answer: The answer isn't complete, so nothing was saved: parts\.users is required/);
});

test('an agent out of usage rests, and its task goes back without counting against it', async () => {
  const { worker, log } = await setup('LIMIT', { ann: "fs.writeFileSync('wip.txt', 'x'); console.error('You have hit your usage limit. Resets at 5pm.'); process.exit(1);", bob: '' });
  const { key } = (await s.call('POST', '/api/tasks', { project: 'LIMIT', title: 'T', status: 'todo' })).body;
  let slept = 0;
  let clock = new Date().setHours(12, 0);
  const state = {};
  const w = worker('ann', { now: () => clock, sleep: async (ms) => { slept += ms; clock += ms; if (slept >= 30 * 60_000) state.stopping = true; } });
  assert.equal((await w.work(state)).ended, 'asked');
  assert.ok(slept >= 30 * 60_000, `rested ${slept} ms`);
  assert.match(log.join('\n'), /out of usage \("You have hit your usage limit/);
  const task = await kit.get(key);
  assert.equal(task.status, 'todo');
  assert.match(task.checkpoint.body, /ran out of usage\. Its unfinished work is committed on kanban\/limit-1/);
  assert.equal(s.app.kanban.handedBack(s.app.kanban.taskRow(key), ''), 0);
});

test('unfinished work is still named when the agent runs out again without adding to it, and when it committed that itself', async () => {
  const run = "console.error('You have hit your usage limit. Resets at 5pm.'); process.exit(1);";
  // Until the test has seen that it runs.
  const wait = `fs.writeFileSync('../../runs-' + process.pid, ''); while (!fs.existsSync('../../go')) cp.execSync('sleep 0.05'); ${run}`;
  const { worker, repo } = await setup('AGAIN', { ann: `if (!fs.existsSync('wip.txt')) fs.writeFileSync('wip.txt', 'x'); ${run}`, bob: `fs.writeFileSync('own.txt', 'x'); cp.execSync('git add -A && git -c user.name=b -c user.email=b@example.com commit -qm own'); ${run}`, cy: run, dan: `fs.writeFileSync('wip.txt', 'x'); ${wait}`, eve: wait });
  const add = async () => (await s.call('POST', '/api/tasks', { project: 'AGAIN', title: 'T', status: 'todo' })).body.key;
  const said = async (key) => (await kit.get(key)).checkpoint.body.split('\n')[0];
  const once = (name) => worker(name, { opts: { once: true } }).work();
  const key = await add();
  for (let i = 0; i < 2; i++) {
    await once('ann');
    assert.match(await said(key), /ran out of usage\. Its unfinished work is committed on kanban\/again-1\.$/, `time ${i + 1}`);
    await s.director('POST', '/api/projects/AGAIN/loop/start', { goal: 'g', participants: ['ann', 'bob', 'cy', 'dan', 'eve'] });
  }
  assert.equal(repo.git('rev-list', '--count', 'main..kanban/again-1'), '1');
  await s.director('POST', `/api/tasks/${key}/move`, { status: 'backlog' });
  const own = await add();
  await once('bob');
  assert.match(await said(own), /Its unfinished work is committed on kanban\/again-2\.$/);
  await s.director('POST', `/api/tasks/${own}/move`, { status: 'backlog' });
  const none = await add();
  await once('cy');
  assert.match(await said(none), /ran out of usage\.$/, 'and nothing where there is nothing');
  await s.director('POST', `/api/tasks/${none}/move`, { status: 'backlog' });
  // Where nobody knows what the branch began from, what this turn left behind is all that counts.
  const more = [await add(), await add()];
  const both = Promise.all([once('dan'), once('eve')]);
  while (fs.readdirSync(path.join(repo.dir, '.kanban')).filter((f) => f.startsWith('runs-')).length < 2) await new Promise((r) => setTimeout(r, 20));
  repo.git('branch', '-m', 'main', 'trunk');
  fs.writeFileSync(path.join(repo.dir, '.kanban', 'go'), '');
  await both;
  const notes = (await Promise.all(more.map(said))).sort();
  assert.match(notes[0], /^dan .*Its unfinished work is committed on kanban\/again-[45]\.$/);
  assert.match(notes[1], /^eve .*ran out of usage\.$/);
});

test('work that was handed in is not called unfinished when the agent runs out before it has changed anything', async () => {
  const { worker } = await setup('REDO', { ann: "if (fs.existsSync('b.txt')) { console.error('You have hit your usage limit. Resets at 5pm.'); process.exit(1); } fs.writeFileSync('b.txt', 'b'); console.log('SUMMARY: b');", bob: "console.log('VERDICT: changes\\nFEEDBACK: more');" });
  const { key } = (await s.call('POST', '/api/tasks', { project: 'REDO', title: 'T', status: 'todo' })).body;
  const once = (name) => worker(name, { opts: { once: true } }).work();
  await once('ann');
  await kit.run('REDO');
  await once('bob');
  const { handoff, comments } = await kit.get(key);
  assert.ok(handoff.commit);
  assert.match(comments.at(-1).body, /more/);
  await once('ann');
  assert.match((await kit.get(key)).checkpoint.body.split('\n')[0], /ran out of usage\.$/);
});

test('a task that changed while an agent worked that only answers at the end: its work goes back with a note, and the next turn has the new wording', async () => {
  const { worker, repo, log } = await setup('MOVED', { ann: '', bob: '' });
  for (const [change, criteria, note] of [
    [{ criteria: ['Blue'] }, ['Red'], /criteria\[0\] now reads: "Blue" \(before: "Red"\)/],
    [{ description: 'Only on phones' }, ['Red'], /The description was edited\. New in it: "Only on phones"/],
    [{ description: 'Only on phones' }, [], /The description was edited\. New in it: "Only on phones"/],
    [{ scope: ['src/**'] }, ['Red'], /The scope is now: "src\/\*\*"/],
  ]) {
    const { key } = (await s.call('POST', '/api/tasks', { project: 'MOVED', title: 'T', status: 'todo', criteria })).body;
    const prompts = [];
    // Changed in the middle of the first turn. The bridge's heartbeats go on around that, and must not use up what the agent is to be told.
    const run = async ({ args }, { cwd }) => {
      prompts.push(args.find((x) => x.includes('# Do this task')));
      const beats = () => new Promise((resolve) => setTimeout(resolve, 60));
      if (prompts.length === 1) {
        await beats();
        await s.director('PATCH', `/api/tasks/${key}`, change);
        await beats();
      }
      fs.writeFileSync(path.join(cwd, `${key}.txt`), `turn ${prompts.length}\n`);
      return { code: 0, stdout: 'SUMMARY: done\nCRITERION 1: seen', stderr: '' };
    };
    const once = () => worker('ann', { opts: { once: true, beatMs: 10 }, run }).work();
    await once();
    let task = await kit.get(key);
    assert.deepEqual([task.status, task.assignee, task.handoff], ['todo', null, null], log.join('\n'));
    if (change.criteria) assert.equal(task.criteria[0].done, false, 'what it did is no proof of the new wording');
    assert.match(task.checkpoint.body, note);
    assert.match(task.checkpoint.body, new RegExp(`Its unfinished work is committed on kanban/${key.toLowerCase()}\\.\n`));
    await once();
    assert.match(prompts[1], note);
    task = await kit.get(key);
    assert.equal(task.status, 'review', log.join('\n'));
    assert.ok(task.criteria.every((c) => c.done));
    assert.equal(repo.git('show', `${task.handoff.commit}:${key}.txt`), 'turn 2');
  }
});

test('comments and ticks by others take no finished work from an agent that only answers at the end: they go to the reviewer with it', async () => {
  const { worker, log } = await setup('NICE', { ann: '', bob: '' });
  const comment = (key) => s.call('POST', `/api/tasks/${key}/comments`, { body: 'Nice,\ngo on' }, 'bob');
  const tick = (key) => s.director('POST', `/api/tasks/${key}/criteria`, { items: [1] });
  const human = { text: 'Feels right', owner: 'human' };
  for (const [name, criteria, change, news] of [
    // With a criterion to tick, its answer has the news. Without one, the first submit is refused with it.
    ['comment', ['A'], comment, ['- New comment by bob: "Nice,\n  go on"']],
    ['comment, nothing to tick', [], comment, ['- New comment by bob: "Nice,\n  go on"']],
    ['tick', ['A', human], tick, ['- criteria[1] was ticked: "Feels right" [by human]']],
    ['both', ['A', human], async (key) => [await comment(key), await tick(key)], ['- New comment by bob: "Nice,\n  go on"', '- criteria[1] was ticked: "Feels right" [by human]']],
    ['nothing', ['A'], async () => {}, []],
  ]) {
    const { key } = (await s.director('POST', '/api/tasks', { project: 'NICE', title: name, status: 'todo', criteria })).body;
    let turns = 0;
    const run = async (_, { cwd }) => {
      await change(key);
      fs.writeFileSync(path.join(cwd, `${key}.txt`), `turn ${++turns}\n`);
      return { code: 0, stdout: 'SUMMARY: done\nCRITERION 1: seen', stderr: '' };
    };
    await worker('ann', { opts: { once: true }, run }).work();
    const task = await kit.get(key);
    assert.deepEqual([task.status, turns], ['review', 1], `${name}: ${log.join('\n')}`);
    assert.ok(task.criteria.every((c) => c.done), name);
    const [summary, ...told] = task.handoff.summary.split('\n\n');
    assert.equal(summary, 'done');
    if (!news.length) assert.deepEqual(told, []);
    else assert.deepEqual([told.length, /^\*\*For the reviewer:\*\*/.test(told[0]), told[1]], [2, true, news.join('\n')], name);
  }
});

test('a comment that comes between the tick and the submit is passed on too, and a new wording still sends the work back', async () => {
  const { worker, opts, log } = await setup('LATE', { ann: '', bob: '' });
  for (const [change, status] of [
    [(key) => s.call('POST', `/api/tasks/${key}/comments`, { body: 'Late' }, 'bob'), 'review'],
    [(key) => s.director('PATCH', `/api/tasks/${key}`, { criteria: ['B'] }), 'todo'],
  ]) {
    const { key } = (await s.director('POST', '/api/tasks', { project: 'LATE', title: 'T', status: 'todo', criteria: ['A'] })).body;
    await s.director('PATCH', `/api/tasks/${key}`, { priority: 'urgent' });
    const real = boardApi(opts, 'ann');
    let submits = 0;
    const api = async (method, at, body, more) => {
      if (at.endsWith('/submit') && !submits++) {
        await s.call('POST', `/api/tasks/${key}/comments`, { body: 'First' }, 'bob');
        await change(key);
      }
      return real(method, at, body, more);
    };
    const run = async (_, { cwd }) => {
      fs.writeFileSync(path.join(cwd, `${key}.txt`), 'x');
      return { code: 0, stdout: 'SUMMARY: done\nCRITERION 1: seen', stderr: '' };
    };
    await worker('ann', { opts: { once: true }, api, run }).work();
    const task = await kit.get(key);
    assert.equal(task.status, status, log.join('\n'));
    if (status === 'review') assert.match(task.handoff.summary, /- New comment by bob: "First"\n- New comment by bob: "Late"$/);
    else assert.match(task.checkpoint.body, /criteria\[0\] now reads: "B" \(before: "A"\).*New comment by bob: "First"/);
  }
});

test('work that goes back because the task was reworded says nothing about the task or the agent, however often', async () => {
  const { worker, log } = await setup('WORDY', { ann: '', bob: '' });
  const { key } = (await s.director('POST', '/api/tasks', { project: 'WORDY', title: 'T', status: 'todo', criteria: ['Version 0'] })).body;
  const state = {};
  let turns = 0;
  // More often than either the board (3) or the worker (5) puts up with turns that come to nothing.
  const run = async (_, { cwd }) => {
    turns++;
    if (turns <= 6) await s.director('PATCH', `/api/tasks/${key}`, { criteria: [`Version ${turns}`] });
    else state.stopping = true;
    fs.writeFileSync(path.join(cwd, 'w.txt'), `turn ${turns}\n`);
    return { code: 0, stdout: 'SUMMARY: done\nCRITERION 1: seen', stderr: '' };
  };
  const { ended } = await worker('ann', { run }).work(state);
  const task = await kit.get(key);
  assert.deepEqual([ended, turns, task.status, task.escalation], ['asked', 7, 'review', undefined], log.join('\n'));
  assert.deepEqual(task.activity.filter((a) => a.action === 'released').map((a) => a.detail.interrupted), Array(6).fill('changed'));
});

test('mentioning a usage limit in work that succeeded is not one', async () => {
  const { worker, log } = await setup('WORDS', { ann: "fs.writeFileSync('limit.js', '// usage limit reached'); console.log('SUMMARY: shows \"usage limit reached\" when the rate limit is hit');", bob: '' });
  const { key } = (await s.call('POST', '/api/tasks', { project: 'WORDS', title: 'Rate limiter', status: 'todo' })).body;
  await worker('ann', { opts: { once: true } }).work();
  assert.equal((await kit.get(key)).status, 'review');
  assert.ok(!log.join('\n').includes('out of usage'));
});

test('an agent whose turns come to nothing leaves instead of burning through the loop', async () => {
  const { worker } = await setup('BROKEN', { ann: "console.error('config error'); process.exit(2);", bob: '' });
  for (let i = 0; i < 6; i++) await s.call('POST', '/api/tasks', { project: 'BROKEN', title: `T${i}`, status: 'todo' });
  const out = await worker('ann').work();
  assert.equal(out.ended, 'broken');
  assert.match(out.reason, /5 turns in a row came to nothing; the last: its CLI failed \(status 2\)/);
});

test('a turn that never ends is stopped, and a CLI that is not installed is named', async () => {
  const { worker, agents } = await setup('HANG', { ann: 'setInterval(() => {}, 1000);', bob: '' });
  const { key } = (await s.call('POST', '/api/tasks', { project: 'HANG', title: 'T', status: 'todo' })).body;
  await worker('ann', { opts: { once: true, turnTimeoutMinutes: 0.01 } }).work();
  assert.match((await kit.get(key)).checkpoint.body, /ran longer than 0\.01 minutes/);
  agents.bob.bin = 'no-such-cli';
  const out = await worker('bob').work();
  assert.equal(out.ended, 'missing');
  assert.match(out.reason, /no-such-cli isn't installed/);
  assert.equal((await kit.get(key)).status, 'todo');
});

test("a reviewer's stray edits never end up in the author's work", async () => {
  const { worker, repo } = await setup('STRAY', {
    ann: "fs.writeFileSync('b.txt', 'b\\n'); console.log('SUMMARY: b');",
    bob: "fs.writeFileSync('b.txt', 'edited by the reviewer'); fs.writeFileSync('junk.txt', 'x'); console.log('VERDICT: accept\\nFEEDBACK: fine');",
  });
  const { key } = (await s.call('POST', '/api/tasks', { project: 'STRAY', title: 'T', status: 'todo' })).body;
  await worker('ann', { opts: { once: true } }).work();
  await kit.run('STRAY');
  await worker('bob', { opts: { once: true } }).work();
  const wt = path.join(repo.dir, '.kanban', 'worktrees', key);
  assert.equal(fs.readFileSync(path.join(wt, 'b.txt'), 'utf8'), 'b\n');
  assert.equal(fs.existsSync(path.join(wt, 'junk.txt')), false);
  await kit.run('STRAY');
  assert.equal((await kit.get(key)).status, 'done');
});

test("a review counts even if the runner clears the task's folder before the reviewer's process ends", async () => {
  const { repo, worker, log, agents } = await setup('GONE', {
    ann: '',
    bob: "await fetch(prompt.split(' ')[0], { method: 'POST', headers: { 'content-type': 'application/json', 'x-agent': 'bob' }, body: JSON.stringify({ verdict: 'accept', feedback: 'good' }) }); fs.rmSync(process.cwd(), { recursive: true });",
  });
  const { key } = await kit.work(repo, 'GONE', { 'b.txt': 'b\n' });
  await kit.run('GONE');
  // One that talks to the board itself.
  agents.bob.protocol = 'mcp';
  await worker('bob', { opts: { once: true }, buildMcpPrompt: () => `${s.base}/api/tasks/${key}/review` }).work();
  assert.deepEqual(log.filter((l) => l.includes('nothing came of it')), []);
  assert.equal((await kit.get(key)).merge.state, 'queued');
});

test("an agent whose own config belongs to another board isn't sent there: the bridge does the talking", async () => {
  await kit.project('ELSE', { merge_queue: true });
  await s.call('POST', '/api/projects/ELSE/loop/start', { goal: 'g', participants: ['zed', 'yan'] });
  await s.call('PATCH', '/api/projects/ELSE/loop', { status: 'stopped' });
  const agents = loadAgents({ file: agentsFile({ agents: { zed: { bin: 'zed', protocol: 'mcp', headless: ['{prompt}'], mcp_list: ['list'], mcp_add: ['add'] } } }) });
  const log = [];
  const calls = [];
  const exec = async (_, args) => (calls.push(args[0]), { stdout: 'kanban  http  enabled  http://localhost:8080/mcp' });
  await runAgents({ ...parseBridgeArgs(['ELSE', '--agents', 'zed', '--no-runner'], {}), url: s.base }, { agents, exec, log: (tag, m) => log.push(`${tag}: ${m}`) });
  assert.deepEqual(calls, ['list'], 'its config is read, not changed');
  assert.match(log.join('\n'), /zed: its kanban MCP server points at http:\/\/localhost:8080, so the bridge talks to http:\/\/127\.0\.0\.1:\d+ for it/);
});

test('usage is reported per turn, against the task', async () => {
  const { worker, agents } = await setup('SPEND', { ann: "fs.writeFileSync('b.txt', 'b'); console.log(JSON.stringify({ type: 'result', result: 'SUMMARY: ok', total_cost_usd: 0.25, usage: { input_tokens: 10, output_tokens: 5 } }));", bob: '' });
  agents.ann.output = 'claude-json';
  const { key } = (await s.call('POST', '/api/tasks', { project: 'SPEND', title: 'T', status: 'todo' })).body;
  await worker('ann', { opts: { once: true } }).work();
  assert.equal((await s.call('GET', '/api/projects/SPEND/loop')).body.spent.cost_usd, 0.25);
  assert.equal(s.app.kanban.scores.spentOnTask(s.app.kanban.taskRow(key).id).tokens, 15);
});

test('headless Claude implement and review turns get a 30 minute command timeout, unless one is set by hand', async (t) => {
  const name = 'BASH_DEFAULT_TIMEOUT_MS';
  const before = process.env[name];
  t.after(() => (before === undefined ? delete process.env[name] : (process.env[name] = before)));
  delete process.env[name];
  const repo = tempRepo();
  t.after(() => repo.remove());
  repo.commit({ 'a.txt': 'a\n' });

  // The command a turn would start, and what a program started with it finds in its environment.
  const started = async (spec, action) => {
    let command;
    let seen;
    const run = async (cmd, o) => {
      command = cmd;
      const out = await runCli({ ...cmd, bin: process.execPath, args: ['-e', `console.log(process.env.${name} ?? '')`] }, o);
      seen = out.stdout.trim();
      return out;
    };
    const api = async (method, at) => {
      if (at.endsWith('/loop/next')) return { action, instructions: 'Do it', goal: 'g', task: { key: 'T-1', title: 'T' } };
      return { status: 'done' };
    };
    const opts = { ...parseBridgeArgs(['T', '--once'], {}), url: 'http://b', apiKey: '', repo: repo.dir };
    await createWorker(opts, spec, { run, api, log: () => {}, sleep: async () => {}, buildMcpPrompt: () => 'p' }).work();
    return { set: command.env[name], seen: seen || undefined };
  };
  const claude = agentSpec('claude', builtin);
  const custom = loadAgents({ file: agentsFile({ agents: { slow: { extends: 'claude' } } }) }).slow;
  const given = { ...claude, env: { [name]: '5000' } };

  for (const action of ['implement', 'review']) {
    assert.deepEqual(await started(claude, action), { set: '1800000', seen: '1800000' }, action);
    assert.deepEqual(await started(custom, action), { set: '1800000', seen: '1800000' }, `extends claude, ${action}`);
    assert.deepEqual(await started(given, action), { set: '5000', seen: '5000' }, `agents.json, ${action}`);
  }
  assert.deepEqual(given.env, { [name]: '5000' });
  assert.equal(claude.env?.[name], undefined, 'the spec is left as it was');
  assert.equal(BUILTIN_AGENTS.claude.env?.[name], undefined);
  assert.deepEqual(await started(claude, 'plan'), { set: undefined, seen: undefined });
  assert.deepEqual(await started({ ...agentSpec('codex', builtin), protocol: 'mcp' }, 'implement'), { set: undefined, seen: undefined });

  process.env[name] = '7000';
  assert.deepEqual(await started(claude, 'implement'), { set: undefined, seen: '7000' });
  assert.deepEqual(await started(given, 'review'), { set: '5000', seen: '5000' }, 'agents.json still comes first');
});

test('a lead turn does not get the command timeout of implement and review turns', async (t) => {
  const name = 'BASH_DEFAULT_TIMEOUT_MS';
  const before = process.env[name];
  t.after(() => before !== undefined && (process.env[name] = before));
  delete process.env[name];
  const { opts, log } = await setup('LEADT', { ann: '', bob: '' });
  await s.director('POST', '/api/projects/LEADT/loop/start', { mode: 'lead', goal: 'g' });
  const commands = [];
  const run = async (command) => (commands.push(command), { code: 0, stdout: '{}', stderr: '' });
  // Claude's own limited command line, around a program that is surely installed.
  const spec = { ...agentSpec('claude', builtin), agent: 'ann', bin: process.execPath };
  await createWorker({ ...opts, once: true }, spec, { run, log: (m) => log.push(m), sleep: async () => {} }).work();
  assert.ok(commands.length, log.join('\n'));
  for (const command of commands) assert.deepEqual([command.apart, command.env[name]], [true, undefined]);
});

test('text agents need the merge queue, and the bridge says how to get it', async () => {
  await s.director('POST', '/api/projects', { key: 'NOQ', name: 'x', hands_off: true });
  const agents = loadAgents({ file: agentsFile({ agents: script('zed', '') }) });
  await assert.rejects(runAgents({ ...parseBridgeArgs(['NOQ', '--agents', 'zed'], {}), url: s.base }, { agents, log: () => {} }), /needs the merge queue on NOQ\. Add --enable/);
});

test('the bridge takes budgets, and starts the loop with them', () => {
  const o = parseBridgeArgs(['app', '--agents', 'claude,codex', '--goal', 'G', '--max-cost', '5', '--max-minutes', '60', '--enable'], {});
  assert.deepEqual(o.budgets, { max_cost_usd: 5, max_minutes: 60 });
  assert.equal(o.start && o.enable, true);
  assert.equal(o.project, 'APP');
});

test('ending a CLI ends what it started', async () => {
  const mark = path.join(dir, 'late');
  const out = await runCli({ bin: '/bin/sh', args: ['-c', `(sleep 1; touch '${mark}') & sleep 30`], env: {} }, { cwd: dir, timeoutMs: 150 });
  assert.equal(out.timedOut, true);
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(fs.existsSync(mark), false);
});

test('a task’s folder goes to the submitted commit, but never over work that is only there', async () => {
  const repo = tempRepo();
  try {
    const start = repo.commit({ 'a.txt': 'start\n' });
    repo.git('checkout', '-q', '-b', 'kanban/app-1');
    const at = () => [repo.git('rev-parse', '--abbrev-ref', 'HEAD'), repo.git('rev-parse', 'HEAD')];
    const submitted = repo.commit({ 'a.txt': 'submitted\n' });
    const newer = repo.commit({ 'b.txt': 'newer\n' });
    await putAt(repo.dir, 'kanban/app-1', submitted);
    assert.deepEqual(at(), ['kanban/app-1', newer], 'commits on top of it are the author’s next round');

    repo.git('reset', '-q', '--hard', start);
    fs.writeFileSync(path.join(repo.dir, 'a.txt'), 'not committed\n');
    await putAt(repo.dir, 'kanban/app-1', submitted);
    assert.deepEqual([at()[1], fs.readFileSync(path.join(repo.dir, 'a.txt'), 'utf8')], [start, 'not committed\n']);

    repo.git('checkout', '-q', '.');
    await putAt(repo.dir, 'kanban/app-1', submitted);
    assert.deepEqual(at(), ['kanban/app-1', submitted]);
  } finally {
    repo.remove();
  }
});

test('Antigravity stream-json output, denied tool details, and ignored permission rules are read', () => {
  const agy = builtin.gemini;
  const okStream = [
    JSON.stringify({ event: 'init', conversation_id: 'c1', init: { cwd: '/tmp/d' } }),
    JSON.stringify({ event: 'step_update', step_update: { step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'read_file', tool_info: { name: 'read_file', parameters: { Path: '/tmp/d/ok.txt' } } } }),
    JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'hello\n', usage: { input_tokens: 100, output_tokens: 10, cache_read_tokens: 20 } } }),
  ].join('\n');
  assert.deepEqual(parseOutput(agy, okStream), { text: 'hello\n', error: false, usage: { input_tokens: 100, output_tokens: 10, cached_tokens: 20 } });
  assert.equal(deniedIn(agy, okStream, ''), null);
  assert.equal(ignoredRulesIn(agy, ''), null);

  // read_file denied with ERROR state
  const readDenied = [
    JSON.stringify({ event: 'step_update', step_update: { step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'read_file', tool_info: { name: 'read_file', parameters: { Path: '/tmp/d/ok.txt' } } } }),
    JSON.stringify({ event: 'step_update', step_update: { step_index: 4, state: 'ERROR', step_type: 'tool', tool_name: 'read_file', tool_info: { name: 'read_file', parameters: { Path: '/etc/hosts' }, error: { type: 'TOOL_ERROR', message: 'permission check failed for read_file "/private/etc/hosts": user denied permission' } } } }),
    JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '', usage: { input_tokens: 50, output_tokens: 5 }, denied_actions: [{ action: 'read_file', display_name: 'ReadFile' }] } }),
  ].join('\n');
  const readLog = 'I1225 05:26:23.500207 978 tool_confirmation_manager.go:222] Print mode: soft-denying tool confirmation "ReadFile" at step 4';
  assert.equal(deniedIn(agy, readDenied, readLog), 'it stopped because read_file (/etc/hosts) was refused');

  // run_command soft-denied with DONE state, matched by step index in log
  const cmdDenied = [
    JSON.stringify({ event: 'step_update', step_update: { step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'touch /tmp/outside.txt' } } } }),
    JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '', denied_actions: [{ action: 'command', display_name: 'Bash' }] } }),
  ].join('\n');
  const cmdLog = 'I1225 05:26:48.176054 956 tool_confirmation_manager.go:222] Print mode: soft-denying tool confirmation "Bash" at step 2';
  assert.equal(deniedIn(agy, cmdDenied, cmdLog), 'it stopped because run_command (touch /tmp/outside.txt) was refused');

  // Plain JSON fallback and log-only fallback
  assert.equal(deniedIn(agy, JSON.stringify({ status: 'SUCCESS', response: '', denied_actions: [{ action: 'read_file', display_name: 'ReadFile' }] }), ''), 'it stopped because ReadFile was refused');
  assert.equal(deniedIn(agy, JSON.stringify({ status: 'SUCCESS', response: '' }), readLog), 'it stopped because ReadFile was refused');
  assert.equal(deniedIn(builtin.claude, readDenied, readLog), null);

  // Ignored permission rules warning from agy 1.5.19 log format, deduplicated
  const warnLog = [
    'W1225 05:26:21.122481 244 permissions.go:216] Invalid "unsandboxed" permission rules found; they are ignored and grant nothing:',
    '  ~/.gemini/antigravity-cli/settings.json:',
    '    • unsandboxed(*)',
    '',
    'Fix: replace "unsandboxed" with "command" (e.g. command(git status)), or remove the rule.',
  ].join('\n');
  assert.equal(ignoredRulesIn(agy, warnLog, warnLog), 'Gemini (Antigravity) ignored invalid permission rule: unsandboxed(*)');
  assert.equal(ignoredRulesIn(agy, 'Invalid "foo" permission rules found; they are ignored.'), 'Gemini (Antigravity) ignored invalid permission rule: foo');
  assert.equal(ignoredRulesIn(builtin.claude, warnLog), null);
});

test('a refused Antigravity lead turn names the tool and target, and ignored rules reach the lead and daily update', async () => {
  const { opts, log } = await setup('AGYDENY', { ann: '', bob: '' });
  await s.director('POST', '/api/projects/AGYDENY/loop/start', { mode: 'lead' });
  const parts = Object.fromEntries(['users', 'value', 'different', 'signals', 'off_limits', 'in_hands_when'].map((p) => [p, p === 'in_hands_when' ? 'merged' : `The ${p}`]));
  const answerStream = JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: `\`\`\`json\n${JSON.stringify({ parts })}\n\`\`\`` } });
  const deniedStream = [
    JSON.stringify({ event: 'step_update', step_update: { step_index: 2, state: 'ERROR', step_type: 'tool', tool_name: 'read_file', tool_info: { name: 'read_file', parameters: { Path: '/etc/hosts' }, error: { type: 'TOOL_ERROR', message: 'permission check failed' } } } }),
    JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '', denied_actions: [{ action: 'read_file', display_name: 'ReadFile' }] } }),
  ].join('\n');
  const warn = 'W1225 05:26:21 1 permissions.go:216] Invalid "future_rule" permission rules found; they are ignored and grant nothing:\n    • future_rule(*)';
  const deniedLog = 'I1225 05:26:23 1 tool_confirmation_manager.go:222] Print mode: soft-denying tool confirmation "ReadFile" at step 2';

  let logPathSeen = null;
  let turnNum = 0;
  const run = async (command) => {
    turnNum++;
    const logIdx = command.args.indexOf('--log-file');
    assert.ok(logIdx >= 0, 'passes --log-file to agy');
    logPathSeen = command.args[logIdx + 1];
    assert.ok(!command.args[command.args.indexOf('--settings') + 1].includes('unsandboxed(*)'), 'no unsandboxed(*)');
    if (turnNum === 1) {
      fs.writeFileSync(logPathSeen, `${warn}\n${deniedLog}\n`);
      return { code: 0, stdout: deniedStream, stderr: '' };
    }
    fs.writeFileSync(logPathSeen, `${warn}\n`);
    return { code: 0, stdout: answerStream, stderr: '' };
  };
  const spec = { ...builtin.gemini, agent: 'ann', bin: process.execPath };
  await createWorker({ ...opts, once: true }, spec, { run, log: (m) => log.push(m), sleep: async () => {} }).work();
  assert.equal(fs.existsSync(logPathSeen), false, 'temp log dir is cleaned up');
  let lead = (await s.call('GET', '/api/projects/AGYDENY/lead')).body;
  assert.deepEqual([lead.turns[0].status, lead.turns[0].note], ['failed', 'it stopped because read_file (/etc/hosts) was refused; Gemini (Antigravity) ignored invalid permission rule: future_rule(*)']);
  assert.match(log.join('\n'), /ignored invalid permission rule: future_rule\(\*\)/);

  // Second turn succeeds, but still records the ignored permission rule warning on the turn and in the daily update.
  await createWorker({ ...opts, once: true }, spec, { run, log: (m) => log.push(m), sleep: async () => {} }).work();
  lead = (await s.call('GET', '/api/projects/AGYDENY/lead')).body;
  assert.deepEqual([lead.turns[0].status, lead.turns[0].note], ['done', 'Gemini (Antigravity) ignored invalid permission rule: future_rule(*)']);
  const update = (await s.call('GET', '/api/projects/AGYDENY/updates/latest')).body;
  const wrong = update.sections.find((sec) => sec.id === 'wrong').items.map((i) => i.text).join(' | ');
  assert.match(wrong, /ann reported a problem with its limits: Gemini \(Antigravity\) ignored invalid permission rule: future_rule\(\*\)/);
});

test('confined turn prompts and repair prompts name the folder that may be read', () => {
  const folder = '/tmp/ai-kanban-lead-abc123';
  const base = { question: 'Q?', guidance: 'G.', answer_format: { ok: true }, lead_turn: { limits: 'read', folder: ['code'] } };
  const prompt = buildTextPrompt(base, { project: 'KB', agent: 'antigravity', dir: folder });
  assert.match(prompt, new RegExp(`read files inside ${folder} only`));
  assert.match(prompt, new RegExp(`Don't ask for files outside ${folder}`));
  const repair = repairPrompt(base, { problems: ['missing ok'], reply: '{}' }, { dir: folder });
  assert.match(repair, new RegExp(`Work only in ${folder}`));
  assert.match(repair, new RegExp(`read files inside ${folder} only`));
});
