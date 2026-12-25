// Looks through what is about to reach somebody for what should have stayed here: keys and passwords, names of the person's other projects, and
// paths of their home folder. It says where something is, never what it is, since whatever it says ends up on a board and in a log.
import { spawn } from 'node:child_process';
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

// What the bytes of a line can say. Text in two bytes a letter (UTF-16) has a zero in each letter of a name or key, and so do many programs' files.
function readings(bytes) {
  const plain = bytes.toString('utf8');
  if (!bytes.includes(0)) return [plain];
  const wide = [0, 1].flatMap((from) => {
    const even = Buffer.from(bytes.subarray(from, bytes.length - ((bytes.length - from) % 2)));
    return [even.toString('utf16le'), Buffer.from(even).swap16().toString('utf16le')];
  });
  return [plain, plain.replaceAll('\0', ''), ...wide];
}

// Reads the added lines out of what "git diff" or "git log -p" prints with -U0, piece by piece: feed(Buffer), then end().
//   lines: [{commit, file, line, text, more?}]. more: other readings of a line that isn't plain text. commit: null in a diff.
//   unseen: Map of file → why nobody can see from here what is in it
const COMMIT = 'commit of this round ';
class AddedLines {
  constructor() {
    Object.assign(this, { lines: [], unseen: new Map(), rest: [], commit: null, file: '', at: 0, left: 0 });
  }

  feed(bytes) {
    let from = 0;
    for (let end; (end = bytes.indexOf(10, from)) !== -1; from = end + 1) {
      this.row(Buffer.concat([...this.rest, bytes.subarray(from, end)]));
      this.rest = [];
    }
    if (from < bytes.length) this.rest.push(bytes.subarray(from));
  }

  end() {
    if (this.rest.length) this.row(Buffer.concat(this.rest));
    this.rest = [];
    return this;
  }

  row(bytes) {
    // In a hunk, a line that begins with "+++" is an added one that begins with "++".
    if (this.left > 0) {
      if (bytes[0] !== 43) return;
      const [text, ...more] = readings(bytes.subarray(1));
      this.lines.push({ commit: this.commit, file: this.file, line: this.at++, text, ...(more.length && { more }) });
      this.left -= 1;
      if (/^version https:\/\/git-lfs\.github\.com\/spec\//.test(text)) this.unseen.set(this.file, 'it is kept outside of git');
      if (/^Subproject commit [0-9a-f]{40}/.test(text)) this.unseen.set(this.file, 'it is a repo of its own');
      return;
    }
    const row = bytes.toString('utf8');
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(row);
    if (hunk) [this.at, this.left] = [Number(hunk[1]), Number(hunk[2] ?? 1)];
    else if (row.startsWith('+++ ')) this.file = row.slice(4).replace(/^b\//, '').replace(/\t$/, '');
    else if (row.startsWith(COMMIT)) this.commit = row.slice(COMMIT.length);
    // Git doesn't show one this big at all.
    else if (row.startsWith('Binary files ')) this.unseen.set(/ and (?:b\/)?(.*) differ$/.exec(row)?.[1] ?? row, 'it is too big');
  }
}

// Everything that came between two commits, also what was taken out again on the way, since that can be read in the history by anybody:
//   lines: what the later one has and the earlier hadn't    way: what only the commits between them have, each against the one before it
//   names: files that are new, [{commit, file}]             commits: [{sha, message, people}]
//   unseen: Map of file → why nobody can see from here what is in it
export async function newBetween(repo, was, to) {
  // -a: a file that isn't text too, whatever .gitattributes says. A merge against its first parent: with all that it brought, and what was changed in it.
  const how = ['-a', '-U0', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--submodule=short', '--src-prefix=a/', '--dst-prefix=b/'];
  const git = (args, onData) =>
    new Promise((resolve, reject) => {
      const child = spawn('git', ['-C', repo, '-c', 'core.quotePath=false', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
      let said = '';
      const out = [];
      child.stdout.on('data', onData ?? ((d) => out.push(d)));
      child.stderr.on('data', (d) => (said += d));
      child.on('error', reject);
      child.on('close', (code) => (code === 0 ? resolve(Buffer.concat(out).toString('utf8')) : reject(new Error(`git ${args[0]} failed: ${said.trim()}`))));
    });
  const added = async (args) => {
    const out = new AddedLines();
    await git(args, (d) => out.feed(d));
    return out.end();
  };
  const range = `${was}..${to}`;
  const log = ['--diff-merges=first-parent', '--no-renames', range];
  const [last, way, names, packed, commits] = await Promise.all([
    added(['diff', ...how, was, to]),
    added(['log', '-p', ...how, `--format=${COMMIT}%h`, ...log]),
    git(['log', '-z', '--name-only', '--diff-filter=A', '--format=%x01%h', ...log]),
    git(['log', '-z', '--numstat', '--diff-filter=d', '--format=', ...log]),
    git(['log', '-z', '--format=%h%x01%an <%ae>%x01%cn <%ce>%x01%B', range]),
  ]);
  const there = new Set(last.lines.map((l) => `${l.file}\0${l.text}`));
  const unseen = new Map([...way.unseen, ...last.unseen]);
  for (const [, file] of packed.matchAll(/(?:^|[\0\n])-\t-\t([^\0]+)/g)) if (!unseen.has(file)) unseen.set(file, 'only the plain text in it was looked at, and no picture and nothing packed');
  const files = [];
  let commit = null;
  for (const part of names.split('\0').map((p) => p.replace(/^\n/, '')).filter(Boolean)) {
    if (part.startsWith('\x01')) commit = part.slice(1).trim();
    else files.push({ commit, file: part });
  }
  return {
    lines: last.lines,
    way: way.lines.filter((l) => !there.has(`${l.file}\0${l.text}`)),
    names: files,
    commits: commits.split('\0').filter(Boolean).map((c) => c.split('\x01')).map(([sha, author, committer, message]) => ({ sha, message, people: [...new Set([author, committer])] })),
    unseen,
  };
}

// texts: [{where, text, more?: other readings of it}]. known(word): whether the version before had it already, which makes it no news. Returns
// [{where, what, word}]; the word is for the caller to compare, not to show.
export async function lookThrough(texts, words, known = async () => false) {
  const found = [];
  const asked = new Map();
  for (const { where, text, more = [] } of texts) {
    for (const { what, test } of words) {
      const word = [text, ...more].map(test).find(Boolean);
      if (!word) continue;
      if (!asked.has(word)) asked.set(word, await known(word));
      if (!asked.get(word) && !found.some((f) => f.where === where && f.what === what)) found.push({ where, what, word });
    }
  }
  return found;
}
