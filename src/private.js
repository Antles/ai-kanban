// What must not be published when a lead pushes a round (rounds.js): names of other projects of the same person, paths in their home folder
// and things that look like keys. A public repository shows all of them to anybody, for good.

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const everywhere = (pattern) => new RegExp(pattern.source, `${pattern.flags}g`);

// Not what docs and examples put in place of one: XXXX, and a word that says so.
const REAL = '(?![xX*.]{4}|[A-Z0-9]*EXAMPLE)';
const SECRETS = [
  `(?:AKIA|ASIA)${REAL}[0-9A-Z]{16}`,
  'gh[pousr]_[A-Za-z0-9]{30,}',
  'github_pat_[A-Za-z0-9_]{40,}',
  'gl(?:pat|rt)-[A-Za-z0-9_-]{20,}',
  'sk-(?:ant-|proj-|svcacct-)?[A-Za-z0-9_-]{32,}',
  `[rs]k_live_${REAL}[A-Za-z0-9]{20,}`,
  `npm_${REAL}[A-Za-z0-9]{36}(?![A-Za-z0-9])`,
  `hf_${REAL}[A-Za-z0-9]{30,}`,
  'xox[abprs]-[A-Za-z0-9-]{10,}',
  'xapp-\\d-[A-Za-z0-9-]{20,}',
  `hooks\\.slack\\.com/(?:services|workflows|triggers)/[A-Za-z0-9]+/[A-Za-z0-9]+/${REAL}[A-Za-z0-9/]{16,}`,
  'AIza[A-Za-z0-9_-]{35}',
  `GOCSPX-${REAL}[A-Za-z0-9_-]{20,}`,
  `SG\\.${REAL}[A-Za-z0-9_-]{16,}\\.[A-Za-z0-9_-]{32,}`,
  // Three parts, as a JWT has. Not the one of jwt.io ("John Doe") nor the ones that every Supabase on one's own computer has.
  'eyJ[A-Za-z0-9_-]{10,}\\.(?!eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9l|eyJpc3MiOiJzdXBhYmFzZS1kZW1v)eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{20,}',
  'kb[ar]_[A-Za-z0-9_-]{40,}', // This board's own tokens.
  '-----BEGIN [A-Z ]*PRIVATE KEY-----(?:[\\s\\S]*?-----END [A-Z ]*PRIVATE KEY-----)?',
];
const SECRET = `(?<![A-Za-z0-9_])(?:${SECRETS.join('|')})`;
// A password in the address of a database: postgres://jo:…@db.a.dev. Not a stand-in for one (password, $DB_PASSWORD, <password>, ***), the user's name again,
// or one of a server that only this computer or this Docker network reaches.
const STAND_IN = String.raw`(?:(?:my|your|the|db|user|some|super|root)?[_-]?(?:pass(?:word|wd|phrase)?|pwd?|secret|change[_-]?(?:me|it|this)|example|x+|test|token)\d{0,3})@`;
const HERE = String.raw`(?:localhost|127\.|0\.0\.0\.0|\[::1\]|host\.docker\.internal|(?:[\w-]+\.)*example(?:\.(?:com|org|net))?(?![\w-]|\.\w)|[\w-]+(?![\w-]|\.\w))`;
const ADDRESS = String.raw`(?<![A-Za-z0-9])(?:postgres(?:ql)?|mysql2?|mariadb|mongodb|rediss?|amqps?|mssql|sqlserver|clickhouse|cockroachdb)(?:\+\w+)?://([^\s:/@"'\x60<>{}$]*):(?![$*[]|%(?![0-9A-Fa-f]{2})|${STAND_IN}|\1@)[^\s/@"'\x60<>{}]{3,}@(?!${HERE})[\w.-]+(?::\d+)?(?:/[\w.-]*)?`;
// Two, since names of servers and stand-ins come in any case and most keys don't.
const KEYS = [new RegExp(SECRET), new RegExp(ADDRESS, 'i')];

// Between two folders of a path: a slash, or how JSON ("\\", "\/") and an address (%2F) write one.
const SLASH = String.raw`(?:\\{0,4}/|\\{1,4}|%2[Ff]|%5[Cc])`;
// A folder name in the middle of a path may hold spaces, and so may all of a path in quotes. -Users-jo-work is how some programs name a folder after a path.
const HOME = String.raw`(?:~(?=[/\\])|\/(?:Users|home)\/[^/\\\s"'\x60<>()]+|\/root(?![\w-])|[A-Za-z]:\\{1,4}Users\\{1,4}[^\\\s"'\x60<>()]+|%2[Ff](?:Users|home)%2[Ff][^%/\\\s"'\x60<>()]+|(?<![\w-])-Users-[\w-]+)`;
const SEGMENT = String.raw`[^/\\\s"'\x60<>()[\]|,;:]`;
const pathsIn = (home) =>
  new RegExp(String.raw`(?<=(["'\x60]))${home}[/\\][^"'\x60\n]*(?=\1)|${home}(?:(?:[/\\]|%2[Ff]|%5[Cc])(?:${SEGMENT}+(?: ${SEGMENT}+)+(?=[/\\])|[^\s"'\x60<>()[\]|,;:]*))*`, 'g');
const HOME_PATH = pathsIn(HOME);
// The home folder of whoever runs this, wherever it is (/homes/jo), or null: {path, folder, last}. folder: as -homes-jo. last: whatever is found holds one of these. Not /homes/jo2 or /homes/jo.old, but also
// at the end of a sentence. One right at the top, such as /root, is only looked for as it is: "\root" and "non-root" are something else.
function ownHome(home = '') {
  const top = home.replace(/[/\\]+$/, '');
  if (top.length < 2) return null;
  const parts = top.normalize('NFC').split(/[/\\]+/);
  if (parts.filter(Boolean).length < 2) return { path: `${escape(top)}(?![\\w-]|\\.\\w)`, folder: null, last: [top] };
  const spellings = (part) => [...new Set([part, encodeURIComponent(part)])].map(escape);
  return {
    path: `${parts.map((part) => (spellings(part).length > 1 ? `(?:${spellings(part).join('|')})` : escape(part))).join(SLASH)}(?![\\w-]|\\.\\w)`,
    folder: `${parts[0] ? '(?<![A-Za-z0-9])' : ''}${parts.map((part) => part.replace(/[^A-Za-z0-9]/g, '-')).join('-')}(?![A-Za-z0-9])`,
    last: [parts.at(-1), encodeURIComponent(parts.at(-1)), parts.at(-1).replace(/[^A-Za-z0-9]/g, '-')],
  };
}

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

// Scripts that put no space between words, or add endings to a name (Korean): there a name has no letter's end around it, and next to one it ends.
const UNSPACED = '\\p{scx=Han}\\p{scx=Hiragana}\\p{scx=Katakana}\\p{scx=Hangul}\\p{scx=Thai}\\p{scx=Lao}\\p{scx=Khmer}\\p{scx=Myanmar}';
const LETTER = `(?![${UNSPACED}])[\\p{L}\\p{N}]`;
const unspaced = (letter) => new RegExp(`[${UNSPACED}]`, 'u').test(letter);
// inner by itself, and not as a part of a longer word. name: what it looks for.
const whole = (inner, name = '') => `${unspaced([...name].at(0) ?? '') ? '' : `(?<!${LETTER})`}${inner}${unspaced([...name].at(-1) ?? '') ? '' : `(?!${LETTER})`}`;

// Letters that can be written in two ways, such as "ü", in the one that is compared. Whatever has only letters of Latin-1 is in that already.
const composed = (text) => (/[^\0-\xff]/.test(text) ? text.normalize('NFC') : text);

const BETWEEN = '(?:[\\s_-]|%20)*';
// The words of a name. "QuietHarbour" has two, as "quiet-harbour" has. "MyApp" and "ToDo" have one: "my app" and "to do" are in any other text.
function wordsOf(name) {
  const words = composed(name).split(/[\s_-]+/).filter(Boolean);
  const all = words.flatMap((word) => (/^[\p{L}\p{N}]+$/u.test(word) ? word.split(/(?<=[\p{Ll}\p{N}])(?=\p{Lu})|(?<=\p{Lu})(?=\p{Lu}\p{Ll})/u) : [word]));
  return all.length > words.length && all.some((word) => word.length > 3 && !everyday(word)) ? all : words;
}
const spaced = (name) => wordsOf(name).map(escape).join(BETWEEN);
const byItself = (name) => new RegExp(whole(spaced(name), composed(name).replace(/^[\s_-]+|[\s_-]+$/g, '')), 'iu');

// The same name as a part of something longer: QuietHarbourGame, com.quiet.harbour.app, quietharbour2. Only a name of several words of which none is an
// everyday one. "Timer" is in setTimer and "User Profile" in getUserProfile, whatever other projects are called.
function joined(name) {
  const words = wordsOf(name).map((word) => word.toLowerCase());
  if (words.length < 2 || !words.every((word) => /^[\p{L}\p{N}]+$/u.test(word) && !everyday(word))) return [];
  if (words.join('').length >= 10) return [new RegExp(words.join('[_.-]?'), 'iu')];
  const [first, ...rest] = words.map((word) => word.replace(/^./u, (c) => c.toUpperCase()));
  return [new RegExp(`(?:${first}|(?<!${LETTER})${words[0]})${rest.join('')}(?!\\p{Ll})`, 'u'), new RegExp(whole(words.join('\\.')), 'iu')];
}

// Whether one of these names is, or holds as a word, the other one: a project can't be told apart from what it is a part of.
export const namedIn = (name, own) => Boolean(spaced(name)) && own.some((value) => byItself(name).test(composed(value)));

// How words are compared: "Quiet-Harbour" is "quiet harbour", and "ios/" is "iOS".
export const plainWord = (word) => composed(String(word)).trim().replace(/[/\\]+$/, '').toLowerCase().replace(/(?:[\s_.-]|%20)+/g, '');

// The names and keys that are looked for: [{name, patterns, first}]. A key is found in capitals with a number (APP-12), and alone when it is long enough
// not to be a word of code; in small letters with a number (app-12) or as a folder (app/x). A name is found in any case and spacing. An everyday
// word is found far less (EVERYDAY above). ordinary: words that somebody looked at and that name no other project here (ordinary-words.js). own: names of
// this project, which can hold another one's (Quiet Harbour, in the project QuietHarbourGame). first: whatever is found holds it, in any case.
function namesOf({ keys = [], names = [], ordinary = [], own = [] }) {
  const words = new Set(ordinary.map(plainWord));
  const keyed = keys.map((key) => {
    const patterns = [new RegExp(whole(key.length >= 4 && !ordinaryKey(key) ? `${escape(key)}(?:-\\d+)?` : `${escape(key)}-\\d+`), 'u')];
    // Not "10 kb/s".
    if (!ordinaryKey(key)) patterns.push(new RegExp(whole(`${escape(key)}-\\d+`), 'iu'), new RegExp(`(?<!${LETTER})${escape(key)}[/\\\\](?!s(?!${LETTER}))`, 'iu'));
    return { name: key, key: true, patterns, first: key };
  });
  const named = names
    .filter((name) => name.length >= 3 && spaced(name) && !everyday(name))
    .map((name) => ({ name, patterns: [byItself(name), ...joined(name).filter((pattern) => !own.some((value) => pattern.test(composed(value))))], first: wordsOf(name)[0] }));
  return [...keyed, ...named].filter(({ name }) => !words.has(plainWord(name)));
}

// A function that says whether a line has this pattern in it, other than as one of the ordinary words ("utf-8", where UTF is a key).
function seen(pattern, ordinary) {
  if (!ordinary?.length) return (line) => pattern.test(line);
  const words = new Set(ordinary.map(plainWord));
  const all = everywhere(pattern);
  return (line) => pattern.test(line) && [...line.matchAll(all)].some(([word]) => !words.has(plainWord(word)));
}

// Puts `by` in place of what the pattern finds, with the rest of the word that it is in ("QuietHarbourGame").
function without(text, pattern, by, spare = () => false) {
  const part = /[\p{L}\p{N}_]/u;
  let [out, at] = ['', 0];
  for (const { 0: found, index } of text.matchAll(everywhere(pattern))) {
    if (index < at || spare(found)) continue;
    let [from, to] = [index, index + found.length];
    while (from > at && part.test(text[from - 1])) from--;
    while (to < text.length && part.test(text[to])) to++;
    out += text.slice(at, from) + by;
    at = to;
  }
  return out + text.slice(at);
}

// For the text of a pull request: what is private is taken out. keys and names (their names and folders): of the other projects. ordinary: as in
// namesOf. home: the person's home folder on this machine, if this is their machine. It takes out all that privateFinder finds.
export function withoutPrivate(value, { keys = [], names: known = [], folders = [], ordinary = [], own: mine = [], home = '' } = {}) {
  const own = ownHome(home);
  const names = [...known, ...folders];
  let out = composed(String(value ?? ''));
  for (const key of KEYS) out = out.replace(everywhere(key), '(a key)');
  out = out.replace(HOME_PATH, '(a local path)');
  if (own) out = out.replace(pathsIn(own.path), '(a local path)');
  if (own?.folder) out = out.replace(new RegExp(`${own.folder}[^\\s"'\\x60<>()[\\]|,;:]*`, 'g'), '(a local path)');
  const words = new Set(ordinary.map(plainWord));
  const taken = [
    ...keys.map((key) => ({ name: key, pattern: ordinaryKey(key) ? new RegExp(whole(`${escape(key)}-\\d+`), 'gu') : new RegExp(whole(`${escape(key)}(?:-\\d+)?`), 'giu') })),
    ...names.filter((name) => spaced(name) && !everyday(name)).map((name) => ({ name, pattern: new RegExp(whole(`${spaced(name)}(?:-\\d+)?`, name), 'giu') })),
  ].filter(({ name }) => !words.has(plainWord(name)));
  const spare = (word) => words.has(plainWord(word));
  for (const { pattern } of taken.sort((a, b) => b.name.length - a.name.length)) out = out.replace(pattern, (word) => (spare(word) ? word : 'another project'));
  for (const { key, patterns } of namesOf({ names, ordinary, own: mine })) if (!key) for (const pattern of patterns.slice(1)) out = without(out, pattern, 'another project', spare);
  return out;
}

export const OTHER_PROJECT = 'the name of another project';
// The board doesn't know that name, so it can't tell whether a word is it.
export const OTHER_FOLDER = `${OTHER_PROJECT}, as its folder on the runner's machine is called,`;

// For what is pushed as it is: a function that says what kind of private thing a line holds, or null. keys, names, ordinary and own: as in namesOf.
// folders: of other projects, that only this machine knows. home: the person's home folder on this machine; example paths of other people, as tests and docs hold
// them, are no finding. No ordinary word makes it leave out a key, a token or the home folder.
// Its `maybe` says of any number of lines at once whether one of them can hold something, in a fraction of the time.
export function privateFinder({ keys = [], names = [], folders = [], ordinary = [], own: mine = [], home = '' } = {}) {
  const own = ownHome(home);
  // hints: whatever the pattern finds holds one of them, for a name in any case. Looking for them first is a lot faster.
  const has = (pattern, hints = null) => ({ pattern, hints, found: (line) => pattern.test(line) });
  const named = (about, what) =>
    namesOf({ ordinary, own: mine, ...about }).flatMap(({ patterns, first }) => patterns.map((pattern) => [what, { pattern, first: /^[\0-\x7f]+$/.test(first) ? first.toLowerCase() : null, found: seen(pattern, ordinary) }]));
  const rules = [
    ['a key or token', has(KEYS[0])],
    ['a key or token', has(KEYS[1], ['://'])],
    ...(own ? [own.path, own.folder].filter(Boolean).map((path) => ['a path in your home folder', has(new RegExp(path), own.last)]) : []),
    ...named({ keys, names }, OTHER_PROJECT),
    ...named({ names: folders }, OTHER_FOLDER),
  ];
  const find = (line) => {
    const text = composed(line);
    return rules.find(([, { found }]) => found(text))?.[0] ?? null;
  };
  // Names often begin alike, and then one look does for all of them.
  const plain = rules.filter(([, { first }]) => !first).map(([, rule]) => rule);
  const byFirst = Map.groupBy(rules.filter(([, { first }]) => first).map(([, rule]) => rule), ({ first }) => first);
  find.maybe = (lines) => {
    const text = composed(lines);
    if (plain.some(({ pattern, hints }) => (!hints || hints.some((hint) => text.includes(hint))) && pattern.test(text))) return true;
    // The one letter that a pattern takes for an "s" in any case and that has no small form.
    const small = byFirst.size ? text.toLowerCase().replaceAll('\u017f', 's') : '';
    for (const [first, all] of byFirst) if (small.includes(first) && all.some(({ pattern }) => pattern.test(text))) return true;
    return false;
  };
  return find;
}

// Whether this has a key, a token or a path of a home folder in it.
export const isSecret = (word) => KEYS.some((key) => key.test(word)) || word.search(HOME_PATH) !== -1;

// Whether a word is what privateFinder finds as another project: its name, its folder or its key, alone or with a number.
export function namesAnother(word, about) {
  if (isSecret(word)) return false;
  return namesOf(about).some(({ name, key }) => plainWord(name) === plainWord(word) || (key && new RegExp(`^${escape(name)}-\\d+$`, 'iu').test(word.trim())));
}

// Which of the names and keys are in the lines that it reads: {starts, read, found}. A line that has none of starts in it, in any case, has none of them.
export function nameReader(about) {
  const left = new Set(namesOf(about).map(({ name, patterns, first }) => ({ name, first, found: patterns.map((pattern) => seen(pattern, about.ordinary)) })));
  const found = [];
  return {
    starts: [...new Set([...left].flatMap(({ first }) => [first.normalize('NFC'), first.normalize('NFD')]))],
    read(line) {
      const text = composed(line);
      for (const one of left) {
        if (!one.found.some((has) => has(text))) continue;
        found.push(one.name);
        left.delete(one);
      }
    },
    found: () => found,
  };
}

// Reads `git diff` or `git log -p` with --unified=0, a block of whole lines at a time, with each commit set before its patch as \x01<sha>, and keeps what a
// finder says of added lines: found() gives [{what, at}]. The place never repeats the finding itself. The names of files are not looked at here: a patch
// doesn't name them all.
export function patchReader(find) {
  const found = new Map();
  let commit = null;
  let file = '';
  let inside = false;
  let number = 0;
  const added = (line) => {
    const what = find(line);
    if (!what) return;
    const at = placeOf(find, file, number, commit);
    found.set(`${what} ${at}`, { what, at });
  };
  const read = (block) => {
    const maybe = find.maybe(block);
    for (const line of block.split('\n')) {
      if (inside && line.startsWith('+')) {
        if (maybe) added(line.slice(1));
        number++;
      } else if (inside && line.startsWith(' ')) {
        number++;
      } else if (line.startsWith('\x01')) {
        commit = line.slice(1, 11);
        inside = false;
      } else if (line.startsWith('diff ')) {
        inside = false;
      } else if (line.startsWith('@@')) {
        inside = true;
        number = Number(/\+(\d+)/.exec(line)?.[1] ?? 0);
      } else if (!inside && line.startsWith('+++ ')) file = line.slice(4).replace(/^b\//, '').replace(/\t$/, '');
    }
  };
  return { read, found: () => [...found.values()] };
}

// Where something was found, without repeating it: the name of the file can be a finding too.
export const placeOf = (find, file, number, commit) => `${find(file) ? 'a file' : file}:${number}${commit ? ` in commit ${commit.slice(0, 10)}` : ''}`;
