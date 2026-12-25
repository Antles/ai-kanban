// Looks through what is about to reach somebody for what should have stayed here: keys and passwords, names of the person's other projects, and
// paths of their home folder. It says where something is, never what it is, since whatever it says ends up on a board and in a log.
import os from 'node:os';

// Things that look like a key, whoever they belong to.
const KEYS = [
  ['a private key', /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----/],
  ['a GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})\b/],
  ['a GitLab token', /\bglpat-(?=[\w-]*\d)[A-Za-z0-9_-]{20,}/],
  ['an Anthropic key', /\bsk-ant-(?=[\w-]*\d)[A-Za-z0-9_-]{24,}/],
  ['an OpenAI key', /\bsk-(?:proj-|svcacct-)?(?!ant-)(?=[\w-]*\d)[A-Za-z0-9_-]{40,}/],
  ['a Google key', /\bAIza[A-Za-z0-9_-]{35}\b/],
  ['an AWS key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ['a Slack token', /\bxox[abeoprs]-[A-Za-z0-9-]{20,}/],
  ['a Stripe key', /\b[rs]k_live_[A-Za-z0-9]{20,}\b/],
  ['an npm token', /\bnpm_[A-Za-z0-9]{36}\b/],
  ['a login in an address', /\bhttps?:\/\/[^\s/:@'"`<>${}]+:(?!\/)[^\s/@'"`<>${}*]{6,}@(?!example\.|localhost|127\.)[\w.-]+/],
];

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Short names are words of the language too, and would be found everywhere.
const SHORTEST = 4;

// What to look for: [{what, test(line) → the words that were found, or null}].
//   projects: the other projects on the board, [{key, name, folder}]
//   secrets: values that are really in use on this machine
//   allow: words that somebody has looked at and that are fine
export function wordsToKeep({ projects = [], secrets = [], home = os.homedir(), allow = [] } = {}) {
  const fine = new Set(allow.map((w) => w.toLowerCase()));
  const by = (what, regex) => ({ what, test: (line) => regex.exec(line)?.[0] ?? null });
  const names = [...new Set(projects.flatMap((p) => [p.name, p.folder]).filter((n) => n && n.trim().length >= SHORTEST).map((n) => n.trim()))];
  return [
    ...KEYS.map(([what, regex]) => by(what, regex)),
    ...secrets.filter((s) => s.length >= 8).map((s) => ({ what: 'a key or password that this machine uses', test: (line) => (line.includes(s) ? s : null) })),
    ...(home.length > 5 ? [by('a path in your home folder', new RegExp(`${escape(home)}(?![\\w-])`))] : []),
    // "My App", "my-app" and "myapp" are one name.
    ...names.map((name) => by('the name of another project of yours', new RegExp(`(?<![\\p{L}\\p{N}])${name.split(/[\s_-]+/).filter(Boolean).map(escape).join('[\\s_-]*')}(?![\\p{L}\\p{N}])`, 'iu'))),
    ...projects.map((p) => by('a task of another project of yours', new RegExp(`(?<![\\w-])${escape(p.key)}-\\d+(?![\\w-])`))),
  ].map(({ what, test }) => ({ what, test: (line) => ((found) => (found && !fine.has(found.toLowerCase()) ? found : null))(test(line)) }));
}

// The added lines of a diff that was made with -U0: [{file, line, text}].
export function addedLines(diff) {
  const out = [];
  let file = '';
  let at = 0;
  // In a hunk, a line that begins with "+++" is an added one that begins with "++".
  let left = 0;
  for (const row of diff.split('\n')) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(row);
    if (hunk) [at, left] = [Number(hunk[1]), Number(hunk[2] ?? 1)];
    else if (left > 0 && row.startsWith('+')) {
      out.push({ file, line: at++, text: row.slice(1) });
      left -= 1;
    } else if (row.startsWith('+++ ')) file = row.slice(4).replace(/^b\//, '').replace(/\t$/, '');
  }
  return out;
}

// texts: [{where, text}]. known(word): whether the version before had it already, which makes it no news. Returns [{where, what, word}]; the word
// is for the caller to compare, not to show.
export async function lookThrough(texts, words, known = async () => false) {
  const found = [];
  const asked = new Map();
  for (const { where, text } of texts) {
    for (const { what, test } of words) {
      const word = test(text);
      if (!word) continue;
      if (!asked.has(word)) asked.set(word, await known(word));
      if (!asked.get(word) && !found.some((f) => f.where === where && f.what === what)) found.push({ where, what, word });
    }
  }
  return found;
}
