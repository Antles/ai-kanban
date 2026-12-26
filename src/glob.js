// Minimal path globs for project rules (checks, protected paths, task scope):
//   **  any number of path segments      *  anything within one segment      ?  one character
// A glob without "/" matches the file name in any folder ("*.cs"); a trailing "/" means everything under it.
const cache = new Map();

function fromRoot(glob) {
  let g = String(glob).trim().replace(/^\.\//, '');
  if (g.endsWith('/')) g += '**';
  return g.includes('/') ? g : `**/${g}`;
}

export function globToRegExp(glob) {
  const g = fromRoot(glob);
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*' && g[i + 1] === '*') {
      i++;
      if (g[i + 1] === '/') {
        i++;
        re += '(?:.*/)?';
      } else {
        re += '.*';
      }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

export function matchesGlob(file, glob) {
  let re = cache.get(glob);
  if (!re) {
    re = globToRegExp(glob);
    cache.set(glob, re);
  }
  return re.test(String(file).replace(/^\.\//, ''));
}

export const matchesAny = (file, globs) => globs.some((g) => matchesGlob(file, g));

// A glob as steps, for globsOverlap: at each position, which characters may come next and the position that leads to.
// A step without characters (null) goes on for free. It has to accept what globToRegExp does.
const ANY = 'any character';
const IN_NAME = 'any character but /';

function steps(glob) {
  const g = fromRoot(glob);
  const out = [];
  for (let i = 0; i < g.length; i++) {
    const at = out.length;
    if (g.startsWith('**/', i)) {
      out.push([[null, at + 1], [null, at + 2]], [[ANY, at + 1], ['/', at + 2]]);
      i += 2;
    } else if (g.startsWith('**', i)) {
      out.push([[ANY, at], [null, at + 1]]);
      i++;
    } else if (g[i] === '*') out.push([[IN_NAME, at], [null, at + 1]]);
    else out.push([[g[i] === '?' ? IN_NAME : g[i], at + 1]]);
  }
  return out;
}

const allows = (chars, c) => chars === ANY || (chars === IN_NAME ? c !== '/' : chars === c);
const shareOne = (a, b) => (a.length === 1 ? allows(b, a) : b.length === 1 ? allows(a, b) : true);

// Whether some path matches both globs: walks the two at once, over every pair of positions that one path can reach.
// "docs/**" and "docs/review/phase1-*.md" overlap; "*.py" and "tools/rubric-*.json" don't.
export function globsOverlap(a, b) {
  const [x, y] = [steps(a), steps(b)];
  const width = y.length + 1;
  const seen = new Uint8Array((x.length + 1) * width);
  const todo = [];
  const reach = (i, j) => {
    if (seen[i * width + j]) return;
    seen[i * width + j] = 1;
    todo.push([i, j]);
  };
  reach(0, 0);
  while (todo.length) {
    const [i, j] = todo.pop();
    if (i === x.length && j === y.length) return true;
    const [nextX, nextY] = [x[i] ?? [], y[j] ?? []];
    for (const [chars, to] of nextX) if (chars === null) reach(to, j);
    for (const [chars, to] of nextY) if (chars === null) reach(i, to);
    for (const [charsX, toX] of nextX) {
      for (const [charsY, toY] of nextY) if (charsX !== null && charsY !== null && shareOne(charsX, charsY)) reach(toX, toY);
    }
  }
  return false;
}
