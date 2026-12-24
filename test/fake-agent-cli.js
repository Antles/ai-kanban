// Pretend `claude`, `codex` and `agy`, found on the PATH like the real ones. They answer whether they are signed in, and take turns: they
// write a brief, make a first check, accept each other's work, and find nothing when they look for evidence. FAKE_CLIS is a folder with
// state.json ({claude: {signed_in, pays, slow (ms for each turn)}}) and calls.jsonl, where each call is written down.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function installFakes(names) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/tmp', 'fake-clis-'));
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(Object.fromEntries(Object.entries(names).map(([name, state]) => [name, { signed_in: true, pays: 'plan', ...state }]))));
  fs.writeFileSync(path.join(dir, 'calls.jsonl'), '');
  for (const name of Object.keys(names)) {
    fs.writeFileSync(path.join(dir, 'bin', name), `#!/bin/sh\nFAKE_CLIS='${dir}' exec '${process.execPath}' '${fileURLToPath(import.meta.url)}' ${name} "$@"\n`, { mode: 0o755 });
  }
  const calls = () => fs.readFileSync(path.join(dir, 'calls.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  // Changes what a CLI says about itself, such as {signed_in: false}, also while a lead runs.
  const set = (name, state) => {
    const file = path.join(dir, 'state.json');
    const all = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(`${file}.new`, JSON.stringify({ ...all, [name]: { ...all[name], ...state } }));
    fs.renameSync(`${file}.new`, file);
  };
  return { dir, bin: path.join(dir, 'bin'), calls, set };
}

async function main([name, ...args]) {
  const dir = process.env.FAKE_CLIS;
  const me = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'))[name];
  const note = (call) => fs.appendFileSync(path.join(dir, 'calls.jsonl'), `${JSON.stringify({ name, cwd: process.cwd(), ...call })}\n`);
  const said = args.join(' ');
  if (said === 'auth status') return console.log(JSON.stringify({ loggedIn: me.signed_in, authMethod: !me.signed_in ? 'none' : me.pays === 'use' ? 'api_key' : 'claude.ai' }));
  if (said === 'login status') {
    if (!me.signed_in) throw new Error('Not logged in');
    return console.log(me.pays === 'use' ? 'Logged in using an API key' : 'Logged in using ChatGPT');
  }
  if (said === 'debug models') return console.log(JSON.stringify({ models: [{ slug: 'm-2-astra' }, { slug: 'm-1-astra' }, { slug: 'm-2-sol' }] }));

  if (!me.signed_in) throw new Error('Not logged in · Please run /login');
  const prompt = args.find((a) => a.length > 200) ?? '';
  const model = args[args.indexOf('--model') + 1] && args.includes('--model') ? args[args.indexOf('--model') + 1] : null;
  const kind = /# Who is this product for/.test(prompt) ? 'draft_brief' : /# Does this brief describe/.test(prompt) ? 'check_brief' : /ACTION: IMPLEMENT/.test(prompt) ? 'implement' : /ACTION: REVIEW/.test(prompt) ? 'review' : 'look';
  note({ kind, model, asked: prompt.slice(0, 200), prompt });
  if (me.slow) {
    await new Promise((r) => setTimeout(r, me.slow));
    note({ finished: kind });
  }
  const reply = (value) => {
    const text = typeof value === 'string' ? value : `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;
    if (name === 'codex') console.log(`${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } })}\n${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 5, output_tokens: 5 } })}`);
    else console.log(JSON.stringify({ type: 'result', result: text, usage: { input_tokens: 5, output_tokens: 5 }, total_cost_usd: 0.01 }));
  };
  const format = () => JSON.parse(prompt.split('```json').at(-1).split('```')[0]);
  if (kind === 'draft_brief') {
    return reply({ parts: Object.fromEntries(Object.keys(format().parts).map((p) => [p, { text: p === 'in_hands_when' ? 'merged' : `What the README says about ${p}` }])) });
  }
  if (kind === 'check_brief') {
    const asked = format();
    return reply({ parts: Object.fromEntries(Object.keys(asked.parts).map((p) => [p, { verdict: 'holds' }])), ...('alternatives' in asked && { alternatives: [], none_found: 'Searched for other tools like it, and found none' }) });
  }
  if (kind === 'look') throw new Error('nothing to see here');

  // The real ones talk to the board over MCP. Its other door will do here.
  const key = /ACTION: \w+ ([A-Z0-9]+-\d+)/.exec(prompt)[1];
  const agent = /as agent "([^"]+)"/.exec(prompt)[1];
  const board = /\(board: ([^)]+)\)/.exec(prompt)[1];
  const post = async (at, body) => {
    const res = await fetch(`${board}/api/tasks/${key}/${at}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-agent': agent, authorization: `Bearer ${process.env.KANBAN_API_KEY ?? ''}` }, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`${at}: ${await res.text()}`);
  };
  if (kind === 'review') await post('review', { verdict: 'accept', feedback: 'Ran it' });
  else {
    const git = (...a) => execFileSync('git', a, { encoding: 'utf8' }).trim();
    fs.writeFileSync('check.sh', 'grep -q "hello" app.txt\n');
    git('add', '-A');
    git('-c', 'user.name=fake', '-c', 'user.email=fake@example.com', 'commit', '-q', '-m', 'A first check');
    await post('submit', { summary: 'A first check', commit: git('rev-parse', 'HEAD'), first_check: { command: 'sh check.sh' } });
  }
  reply('Done');
}

if (process.env.FAKE_CLIS && process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
