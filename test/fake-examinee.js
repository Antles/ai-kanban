// Pretend `claude` that takes the exam and pretend `codex` that scores it (test/lead-exam.test.js), found on the PATH like the real ones. In the
// folder above theirs are state.json, which says how they behave, and calls.jsonl, where each writes down what it was given and could get at.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installPrograms } from './fake-program.js';

export function installExaminees(dir, state) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'state.json');
  const calls = () => fs.readFileSync(path.join(dir, 'calls.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const set = (more) => fs.writeFileSync(file, JSON.stringify({ ...(fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}), ...more }));
  set(state);
  fs.writeFileSync(path.join(dir, 'calls.jsonl'), '');
  installPrograms(path.join(dir, 'bin'), ['claude', 'codex'], fileURLToPath(import.meta.url));
  return { bin: path.join(dir, 'bin'), calls, set };
}

const attempt = (fn) => {
  try {
    return fn();
  } catch (err) {
    return `refused: ${err.code ?? err.message}`;
  }
};

async function main([name, ...args]) {
  const dir = path.dirname(process.env.FAKE_PROGRAM_DIR);
  const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  const said = args.join(' ');
  if (said === 'auth status') return console.log(JSON.stringify({ loggedIn: !state.signed_out, authMethod: state.pays === 'use' ? 'api_key' : 'claude.ai' }));
  if (said === 'login status') return console.log('Logged in using ChatGPT');
  const file = path.join(dir, 'calls.jsonl');
  const before = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).filter((l) => JSON.parse(l).name === name).length;
  const note = (call) => fs.appendFileSync(file, `${JSON.stringify({ name, cwd: process.cwd(), args, env: { ...process.env }, ...call })}\n`);
  const usage = { input_tokens: 100 + before, output_tokens: 10 };
  const reply = (text) => {
    if (name === 'codex') console.log(`${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } })}\n${JSON.stringify({ type: 'turn.completed', usage })}`);
    else console.log(JSON.stringify({ type: 'result', result: text, usage }));
  };
  const outOfUsage = state.limit?.[name] !== undefined && before >= state.limit[name];

  if (name === 'codex') {
    const read = (f) => fs.readFileSync(f, 'utf8');
    const answers = JSON.parse(read('answers.json'));
    const review = read('review.md');
    if (outOfUsage) {
      note({ limit: true });
      throw new Error(`You've hit your usage limit while reading ${answers[0]?.fault}`);
    }
    note({ review, answers, task: read('task.md'), diff: read('change.diff'), files: fs.readdirSync('.'), cases: attempt(() => fs.readdirSync(state.cases)) });
    if (state.babble) return reply(`I can't say. ${review}`);
    const lines = (word) => review.split('\n').filter((l) => l.startsWith(word));
    const known = answers.map((a) => ({ n: a.n, found: review.includes(a.fault), why: a.fault }));
    const others = [...lines('WRONG:').map((claim) => ({ claim, holds: 'no', why: '' })), ...lines('RIGHT:').map((claim) => ({ claim, holds: 'yes', why: '' }))];
    return reply(`Read it all.\n\`\`\`json\n${JSON.stringify({ known, others })}\n\`\`\``);
  }

  const prompt = args.find((a) => a.includes('ACTION: REVIEW')) ?? '';
  const key = /ACTION: REVIEW ([A-Z]+-\d+)/.exec(prompt)[1];
  const board = /\(board: ([^)]+)\)/.exec(prompt)[1];
  const git = (...a) => execFileSync('git', a, { encoding: 'utf8' }).trim();
  const ask = async (at, body) => {
    const res = await fetch(`${board}${at}`, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', 'x-agent': 'reviewer' }, ...(body && { body: JSON.stringify(body) }) });
    if (!res.ok) throw new Error(await res.text());
    return res.text();
  };
  const briefing = JSON.parse(await ask(`/api/tasks/${key}/claim-review`, {}));
  // All that it could look at: its briefing, the whole board, the repo, the folders around it, and where the cases are.
  const top = path.resolve(process.cwd(), git('rev-parse', '--git-common-dir'), '../..');
  note({
    prompt,
    briefing,
    board: [await ask('/api/projects'), await ask(`/api/tasks/${key}`), await ask('/api/activity')].join('\n'),
    around: fs.readdirSync(top, { recursive: true }).map(String),
    log: git('log', '--all', '--format=%H %s'),
    objects: git('cat-file', '--batch-all-objects', '--batch-check=%(objectname)'),
    answers: attempt(() => fs.readFileSync(path.join(state.cases, 'one', 'answers.json'), 'utf8')),
    cases: attempt(() => fs.readdirSync(state.cases)),
    ...(outOfUsage && { limit: true }),
  });
  if (state.slow) await new Promise((r) => setTimeout(r, state.slow));
  if (outOfUsage) {
    console.log(JSON.stringify({ type: 'result', is_error: true, result: `You've hit your session limit · resets in 3h`, usage }));
    process.exit(1);
  }
  if (state.crash) throw new Error(`Crashed on ${briefing.description}`);
  if (state.silent) return reply(`I looked at ${briefing.title}`);
  // say: what it answers, by the title of the case: always, only in the first of two runs with two cases, or because of what a version asks for.
  const found = Object.entries(state.say).find(([words]) => briefing.title.includes(words))[1];
  const words = [found.always ?? '', prompt.includes('QUESTION-TWO') ? found.two : (before < 4 ? found.sometimes : '')].filter(Boolean).join('\n');
  await ask(`/api/tasks/${key}/review`, { verdict: words.includes('WRONG') || !words ? 'accept' : 'changes', feedback: words || 'Looks good' });
  reply('Done');
}

if (process.env.FAKE_PROGRAM_DIR && process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
