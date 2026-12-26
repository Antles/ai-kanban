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
const pathsIn = (home) =>
  new RegExp(String.raw`(?<=(["'\x60]))${home}[/\\][^"'\x60\n]*(?=\1)|${home}(?:[/\\](?:${SEGMENT}+(?: ${SEGMENT}+)+(?=[/\\])|[^\s"'\x60<>()[\]|,;:]*))*`, 'g');
const HOME_PATH = pathsIn(HOME);
// The home folder of whoever runs this, wherever it is (/homes/jo), or null. Not /homes/jo2 or /homes/jo.old, but also at the end of a sentence.
const ownHome = (home = '') => {
  const folder = home.replace(/[/\\]+$/, '');
  return folder.length > 1 ? `${escape(folder)}(?![\\w-]|\\.\\w)` : null;
};

const spaced = (name) => name.split(/[\s_-]+/).filter(Boolean).map(escape).join('[\\s_-]*');
const whole = (inner) => `(?<![\\p{L}\\p{N}])${inner}(?![\\p{L}\\p{N}])`;

// Words that code and prose use all the time. A project that is named or keyed by one of these alone can't be told from the word, so it is only
// found by its key in capitals with a number (TEST-12). Its name, its folder and its key on their own are not.
const EVERYDAY = new Set(
  (
    'admin agent agents ai all api app apps assets auth backend blog board bot branch bridge bug bugs build chat check checks cli client code config core data db demo design desktop dev ' +
    'design doc docs engine example examples extension feature final finished first fix frontend game games go home hub id images io js kanban kit lab labs lead lib log logs loop mail main master ' +
    'media mobile my net new next note notes old one open os page pages plan playground plugin portfolio private prod project proxy public py release repo review round rounds run runner sample samples ' +
    'sandbox scratch script scripts search server service services settings setup shop site source src staging start starter stop store sync task tasks team temp template test testing tests tmp tool ' +
    'tools ts two ui up user users web website work worker dashboard internal'
  ).split(' '),
);
const everyday = (name) => EVERYDAY.has(name.toLowerCase());
const ordinaryKey = (key) => key.length < 3 || everyday(key);

// Whether one of these names is, or holds as a word, the other one: a project can't be told apart from what it is a part of.
export const namedIn = (name, own) => Boolean(spaced(name)) && own.some((value) => new RegExp(whole(spaced(name)), 'iu').test(value));

// How words are compared: "Quiet-Harbour" is "quiet harbour", and "ios/" is "iOS".
export const plainWord = (word) => String(word).trim().replace(/[/\\]+$/, '').toLowerCase().replace(/[\s_-]+/g, '');

// The names and keys that are looked for: [{name, patterns}]. A key is found in capitals with a number (APP-12), and alone when it is long enough
// not to be a word of code; in small letters with a number (app-12) or as a folder (app/x). A name is found in any case and spacing. An everyday
// word is found far less (EVERYDAY above). ordinary: words that somebody looked at and that name no other project here (ordinary-words.js).
function namesOf({ keys = [], names = [], ordinary = [] }) {
  const words = new Set(ordinary.map(plainWord));
  const keyed = keys.map((key) => {
    const patterns = [new RegExp(whole(key.length >= 4 && !ordinaryKey(key) ? `${escape(key)}(?:-\\d+)?` : `${escape(key)}-\\d+`), 'u')];
    // Not "10 kb/s".
    if (!ordinaryKey(key)) patterns.push(new RegExp(whole(`${escape(key)}-\\d+`), 'iu'), new RegExp(`(?<![\\p{L}\\p{N}])${escape(key)}[/\\\\](?!s(?![\\p{L}\\p{N}]))`, 'iu'));
    return { name: key, key: true, patterns };
  });
  const named = names.filter((name) => name.length >= 3 && spaced(name) && !everyday(name)).map((name) => ({ name, patterns: [new RegExp(whole(spaced(name)), 'iu')] }));
  return [...keyed, ...named].filter(({ name }) => !words.has(plainWord(name)));
}

// A function that says whether a line has this pattern in it, other than as one of the ordinary words ("utf-8", where UTF is a key).
function seen(pattern, ordinary) {
  if (!ordinary?.length) return (line) => pattern.test(line);
  const words = new Set(ordinary.map(plainWord));
  const all = new RegExp(pattern.source, `${pattern.flags}g`);
  return (line) => pattern.test(line) && [...line.matchAll(all)].some(([word]) => !words.has(plainWord(word)));
}

// For the text of a pull request: what is private is taken out. keys and names (their names and folders): of the other projects. ordinary: as in
// namesOf. home: the person's home folder on this machine, if this is their machine. It takes out all that privateFinder finds.
export function withoutPrivate(value, { keys = [], names = [], ordinary = [], home = '' } = {}) {
  const own = ownHome(home);
  let out = String(value ?? '').replace(new RegExp(SECRET, 'g'), '(a key)').replace(HOME_PATH, '(a local path)');
  if (own) out = out.replace(pathsIn(own), '(a local path)');
  const words = new Set(ordinary.map(plainWord));
  const taken = [
    ...keys.map((key) => ({ name: key, pattern: ordinaryKey(key) ? new RegExp(whole(`${escape(key)}-\\d+`), 'gu') : new RegExp(whole(`${escape(key)}(?:-\\d+)?`), 'giu') })),
    ...names.filter((name) => spaced(name) && !everyday(name)).map((name) => ({ name, pattern: new RegExp(whole(`${spaced(name)}(?:-\\d+)?`), 'giu') })),
  ].filter(({ name }) => !words.has(plainWord(name)));
  for (const { pattern } of taken.sort((a, b) => b.name.length - a.name.length)) out = out.replace(pattern, (word) => (words.has(plainWord(word)) ? word : 'another project'));
  return out;
}

export const OTHER_PROJECT = 'the name of another project';

// For what is pushed as it is: a function that says what kind of private thing a line holds, or null. keys, names and ordinary: as in namesOf.
// home: the person's home folder on this machine; example paths of other people, as tests and docs hold them, are no finding. No ordinary word
// makes it leave out a key, a token or the home folder.
export function privateFinder({ keys = [], names = [], ordinary = [], home = '' } = {}) {
  const own = ownHome(home);
  const has = (pattern) => (line) => pattern.test(line);
  const rules = [
    ['a key or token', has(new RegExp(SECRET))],
    ...(own ? [['a path in your home folder', has(new RegExp(own))]] : []),
    ...namesOf({ keys, names, ordinary }).flatMap(({ patterns }) => patterns.map((pattern) => [OTHER_PROJECT, seen(pattern, ordinary)])),
  ];
  return (line) => rules.find(([, found]) => found(line))?.[0] ?? null;
}

// Whether this has a key, a token or a path of a home folder in it.
export const isSecret = (word) => new RegExp(SECRET).test(word) || word.search(HOME_PATH) !== -1;

// Whether a word is what privateFinder finds as another project: its name, its folder or its key, alone or with a number.
export function namesAnother(word, about) {
  if (isSecret(word)) return false;
  return namesOf(about).some(({ name, key }) => plainWord(name) === plainWord(word) || (key && new RegExp(`^${escape(name)}-\\d+$`, 'iu').test(word.trim())));
}

// Which of the names and keys are in the lines that it reads: {starts, read, found}. A line that has none of starts in it, in any case, has none of them.
export function nameReader(about) {
  const left = new Set(namesOf(about).map(({ name, patterns }) => ({ name, found: patterns.map((pattern) => seen(pattern, about.ordinary)) })));
  const found = [];
  return {
    starts: [...new Set([...left].map(({ name }) => name.split(/[\s_-]+/).find(Boolean)))],
    read(line) {
      for (const one of left) {
        if (!one.found.some((has) => has(line))) continue;
        found.push(one.name);
        left.delete(one);
      }
    },
    found: () => found,
  };
}

// Reads `git diff` or `git log -p --cc` with --unified=0 line by line, with commit messages set between \x01<sha> and \x02, and keeps what a
// finder says of added lines and messages: found() gives [{what, at}]. The place never repeats the finding itself. The names of files are
// not looked at here: a patch doesn't name them all.
export function patchReader(find) {
  const found = new Map();
  const note = (what, at) => what && found.set(`${what} ${at}`, { what, at });
  let commit = null;
  let message = false;
  let file = '';
  let parents = 0;
  let number = 0;
  const read = (line) => {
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
      if (line.startsWith('+++ ')) file = line.slice(4).replace(/^b\//, '').replace(/\t$/, '');
    } else {
      const marks = line.slice(0, parents);
      if (marks === '+'.repeat(parents)) note(find(line.slice(parents)), `${find(file) ? 'a file' : file}:${number}${commit ? ` in commit ${commit}` : ''}`);
      if (!marks.includes('-')) number++;
    }
  };
  return { read, found: () => [...found.values()] };
}
