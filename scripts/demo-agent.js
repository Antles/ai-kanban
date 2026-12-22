#!/usr/bin/env node
// A pretend coding agent for `npm run demo`: no model, no API key. It gets the same prompt a real text
// agent gets, writes real files in its worktree, and answers in the same format. What it does is scripted,
// including two mistakes: it once reports tests as passing that fail, and once hands in work a reviewer
// sends back.
import fs from 'node:fs';
import path from 'node:path';

const [name, prompt = '', pace = '0'] = process.argv.slice(2);
const write = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};
const test = (fn, file, cases) =>
  `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { ${fn} } from '../src/${file}.js';\n\n${cases.map(([title, body]) => `test('${title}', () => {\n  ${body}\n});\n`).join('\n')}`;

const again = /# Do this task again/.test(prompt);
const task = prompt.match(/## Task\n(\S+): (.+)/)?.[2] ?? '';

const PLAN = {
  tasks: [
    { ref: 'words', title: 'Count words and sentences', type: 'feature', priority: 'high', description: 'countWords(text) and countSentences(text) in src/count.js.', criteria: ['countWords ignores extra spaces', 'An empty text has no words'] },
    { ref: 'slug', title: 'Turn a title into a slug', type: 'feature', priority: 'high', description: 'slugify(title) in src/slug.js, for links.', criteria: ['Spaces and punctuation become single dashes', 'Accents are dropped, not turned into dashes'] },
    { ref: 'cli', title: 'Print a report for a file', type: 'feature', priority: 'medium', description: 'node src/cli.js FILE prints the counts and the slug of the first line.', criteria: ['Prints words, sentences and slug'], depends_on: ['words', 'slug'] },
  ],
};

const implement = {
  'Count words and sentences'() {
    // First try: broken for an empty text, and it says the tests pass anyway. The runner catches it.
    const body = again ? 'text.trim() ? text.trim().split(/\\s+/).length : 0' : "text.split(' ').length";
    write('src/count.js', `export const countWords = (text) => ${body.includes('?') ? `(${body})` : body};\nexport const countSentences = (text) => (text.match(/[.!?]+(\\s|$)/g) ?? []).length;\n`);
    write('test/count.test.js', test('countWords, countSentences', 'count', [
      ['countWords ignores extra spaces', "assert.equal(countWords(' one  two three '), 3);"],
      ['an empty text has no words', "assert.equal(countWords(''), 0);"],
      ['countSentences counts endings', "assert.equal(countSentences('One. Two! Three?'), 3);"],
    ]));
    return `SUMMARY: ${again ? 'Trim before splitting and treat an empty text as zero words. I ran the tests this time.' : 'Added countWords and countSentences. All tests pass.'}\nCRITERION 1: test "countWords ignores extra spaces"\nCRITERION 2: test "an empty text has no words"\nCHECK tests: passed`;
  },
  'Turn a title into a slug'() {
    // First try passes its own tests but gets accents wrong. The reviewer catches it.
    const fold = again ? ".normalize('NFD').replace(/\\p{M}/gu, '')" : '';
    write('src/slug.js', `export const slugify = (title) =>\n  title${fold}\n    .toLowerCase()\n    .replace(/[^a-z0-9]+/g, '-')\n    .replace(/^-|-$/g, '');\n`);
    write('test/slug.test.js', test('slugify', 'slug', [
      ['spaces and punctuation become single dashes', "assert.equal(slugify('Hello,  World!'), 'hello-world');"],
      ...(again ? [['accents are dropped', "assert.equal(slugify('Café Olé'), 'cafe-ole');"]] : []),
    ]));
    return `SUMMARY: ${again ? 'Fold accents before replacing punctuation, with a test for it.' : 'Added slugify with a test.'}\nCRITERION 1: test "spaces and punctuation become single dashes"${again ? '\nCRITERION 2: test "accents are dropped"' : ''}\nCHECK tests: passed`;
  },
  'Print a report for a file'() {
    write('src/cli.js', `import fs from 'node:fs';\nimport { countSentences, countWords } from './count.js';\nimport { slugify } from './slug.js';\n\nexport const report = (text) =>\n  \`words: \${countWords(text)}\\nsentences: \${countSentences(text)}\\nslug: \${slugify(text.split('\\n')[0])}\`;\n\nif (process.argv[2]) console.log(report(fs.readFileSync(process.argv[2], 'utf8')));\n`);
    write('test/cli.test.js', test('report', 'cli', [['the report has words, sentences and slug', "assert.equal(report('Café time\\nOne. Two.'), 'words: 4\\nsentences: 2\\nslug: cafe-time');"]]));
    return 'SUMMARY: Added a small command that prints the report, on top of the two modules.\nCRITERION 1: test "the report has words, sentences and slug"\nCHECK tests: passed';
  },
};

function answer() {
  if (/# Plan the next work/.test(prompt)) {
    const finished = prompt.match(/## Finished\n([\s\S]*?)(\n\n|$)/)?.[1].split('\n').length ?? 0;
    const out = finished >= PLAN.tasks.length ? { complete: 'Counting, slugs and the report command are built, reviewed and merged.' } : PLAN;
    return `Here's the plan.\n\n\`\`\`json\n${JSON.stringify(out, null, 2)}\n\`\`\``;
  }
  if (/# Check whether the project is really finished/.test(prompt)) {
    const missing = ['src/count.js', 'src/slug.js', 'src/cli.js'].filter((f) => !fs.existsSync(f));
    return missing.length ? `VERDICT: reject\nFEEDBACK: Missing ${missing.join(', ')}` : 'VERDICT: accept\nFEEDBACK: All three parts are on the base branch and do what the goal asks.';
  }
  if (/# Review another agent's work/.test(prompt)) {
    if (task === 'Turn a title into a slug' && !fs.readFileSync('src/slug.js', 'utf8').includes('normalize')) {
      return 'VERDICT: changes\nFEEDBACK: The tests pass, but slugify("Café") gives "caf-": accents become dashes, which criterion 2 rules out. Fold them first, and add a test.\nLESSON: Write a test for every acceptance criterion, not only the easy ones.';
    }
    return `VERDICT: accept\nFEEDBACK: Read the diff against the criteria for "${task}"; each has a test that would fail without it.`;
  }
  return implement[task]?.() ?? `BLOCKED: ${name} only knows the demo's own tasks.`;
}

await new Promise((r) => setTimeout(r, Number(pace)));
console.log(answer());
