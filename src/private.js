// What must not be published when a lead pushes a round (rounds.js): names of other projects of the same person, paths in their home folder
// and things that look like keys. A public repository shows all of them to anybody, for good.

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const SECRETS = [
  'AKIA[0-9A-Z]{16}',
  'gh[pousr]_[A-Za-z0-9]{30,}',
  'github_pat_[A-Za-z0-9_]{40,}',
  'glpat-[A-Za-z0-9_-]{20,}',
  'sk-(?:ant-|proj-|svcacct-)?[A-Za-z0-9_-]{32,}',
  'xox[abprs]-[A-Za-z0-9-]{10,}',
  'AIza[A-Za-z0-9_-]{35}',
  'kb[ar]_[A-Za-z0-9_-]{40,}', // This board's own tokens.
  '-----BEGIN [A-Z ]*PRIVATE KEY-----(?:[\\s\\S]*?-----END [A-Z ]*PRIVATE KEY-----)?',
];
const SECRET = `(?<![A-Za-z0-9_])(?:${SECRETS.join('|')})`;

// A folder name in the middle of a path may hold spaces, and so may all of a path in quotes.
const HOME = String.raw`(?:~(?=[/\\])|\/(?:Users|home)\/[^/\\\s"'\x60<>()]+|\/root(?![\w-])|[A-Za-z]:\\Users\\[^\\\s"'\x60<>()]+)`;
const SEGMENT = String.raw`[^/\\\s"'\x60<>()[\]|,;:]`;
const HOME_PATH = new RegExp(
  String.raw`(?<=(["'\x60]))${HOME}[/\\][^"'\x60\n]*(?=\1)|${HOME}(?:[/\\](?:${SEGMENT}+(?: ${SEGMENT}+)+(?=[/\\])|[^\s"'\x60<>()[\]|,;:]*))*`,
  'g',
);

const spaced = (name) => name.split(/[\s_-]+/).filter(Boolean).map(escape).join('[\\s_-]*');
const whole = (inner) => `(?<![\\p{L}\\p{N}])${inner}(?![\\p{L}\\p{N}])`;

// For the text of a pull request: what is private is taken out. names: keys, names and folder names of the other projects.
export function withoutPrivate(value, names) {
  let out = String(value ?? '').replace(new RegExp(SECRET, 'g'), '(a key)').replace(HOME_PATH, '(a local path)');
  for (const name of [...names].sort((a, b) => b.length - a.length)) {
    if (spaced(name)) out = out.replace(new RegExp(whole(`${spaced(name)}(?:-\\d+)?`), 'giu'), 'another project');
  }
  return out;
}

// For what is pushed as it is: a function that says what kind of private thing a line holds, or null. keys: of the other projects, found as
// they are written (APP-12, or APP alone when it is long enough not to be a word of code). names: their names and folders, in any case and
// spacing. home: the person's home folder on this machine; example paths of other people, as tests and docs hold them, are no finding.
export function privateFinder({ keys = [], names = [], home = '' } = {}) {
  const rules = [['a key or token', new RegExp(SECRET)]];
  if (home.length > 1) rules.push(['a path in your home folder', new RegExp(`${escape(home.replace(/[/\\]+$/, ''))}(?![\\w.-])`)]);
  for (const key of keys) rules.push(['the name of another project', new RegExp(whole(key.length >= 4 ? `${escape(key)}(?:-\\d+)?` : `${escape(key)}-\\d+`), 'u')]);
  for (const name of names) if (name.length >= 3 && spaced(name)) rules.push(['the name of another project', new RegExp(whole(spaced(name)), 'iu')]);
  return (line) => rules.find(([, pattern]) => pattern.test(line))?.[0] ?? null;
}

// Added lines of `git diff` or `git log -p --cc` with --unified=0, and commit messages that are set between \x01<sha> and \x02:
// [{what, at}], with what a finder says of each. The place never repeats the finding itself.
export function findInPatch(patch, find) {
  const found = new Map();
  const note = (what, at) => what && found.set(`${what} ${at}`, { what, at });
  let commit = null;
  let message = false;
  let file = '';
  let parents = 0;
  let number = 0;
  for (const line of patch.split('\n')) {
    if (line.startsWith('\x01')) {
      commit = line.slice(1, 11);
      message = true;
      parents = 0;
    } else if (message) {
      if (line.startsWith('\x02')) message = false;
      else note(find(line), `the message of commit ${commit}`);
    } else if (line.startsWith('diff ')) {
      parents = 0;
    } else if (line.startsWith('@@')) {
      parents = /^@+/.exec(line)[0].length - 1;
      number = Number(/\+(\d+)/.exec(line)?.[1] ?? 0);
    } else if (!parents) {
      if (line.startsWith('+++ ')) {
        file = line.slice(4).replace(/^b\//, '').replace(/\t$/, '');
        note(find(file), `the name of a file${commit ? ` in commit ${commit}` : ''}`);
      }
    } else {
      const marks = line.slice(0, parents);
      if (marks === '+'.repeat(parents)) note(find(line.slice(parents)), `${find(file) ? 'a file' : file}:${number}${commit ? ` in commit ${commit}` : ''}`);
      if (!marks.includes('-')) number++;
    }
  }
  return [...found.values()];
}
