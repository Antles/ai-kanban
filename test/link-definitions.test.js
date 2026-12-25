// Link definitions, which Markdown doesn't show (src/link-definitions.js). What is hidden and what is shown here was compared with GitHub's own
// parser (cmark-gfm).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withoutDefinitions } from '../src/link-definitions.js';

const gone = (cases) => {
  for (const text of cases) assert.doesNotMatch(withoutDefinitions(text), /hid/, JSON.stringify(text));
};
const stays = (cases) => {
  for (const text of cases) assert.equal(withoutDefinitions(text), text, JSON.stringify(text));
};

test('link definitions are removed, with and without a title, and what is around them stays', () => {
  assert.equal(withoutDefinitions('a\n\n[//]: # (hid)\n[x]: https://a.example\n[y]: <a b> "hid"\nb [the docs][x] [y]\n'), 'a\n\nb [the docs][x] [y]\n');
  assert.equal(withoutDefinitions('> [x]: /u "hid"\n> b\n\n- [y]: /u "hid"\n- c'), '>\n> b\n\n-\n- c');
  gone([
    "[x]: /u 'hid'", '[x]:/u', '   [x]:   /u   "hid"  ', '[x]:\t/u\t(hid)', '[x]:\n/hid\n"hid\nhid"\nb', '[x]: <>\n  (hid)', '[a\nhid]: /u', '[a\\]hid]: /u', '[^a b]: /hid', '[^]: /hid', '[x]: a(b)hid', '[x]: a(b "hid"', '[x]: /u"hid"',
    '[x]: /u "a \\" hid"', '[x]: /u "a\\\\" hid"', '[x]: \u200b "hid"', '\ufeff[x]: /u "hid"',
    // After whatever isn't a paragraph.
    '# a\n[x]: /u "hid"', 'a\n===\n[x]: /u "hid"', 'a\n\n***\n[x]: /u "hid"', '```\na\n```\n[x]: /u "hid"', '    a\n[x]: /u "hid"', 'a\n<!-- b -->c\n[x]: /u "hid"', '<div>\n\n[x]: /u "hid"', '|a|\n|-|\n    b\n[x]: /u "hid"',
    // In quotes, lists and footnotes.
    '> > [x]: /u\n> > "hid"', '> [x]: /u "\nhid"', '- a\n\n  [x]: /u "hid"', '1. - a\n\n     [x]: /u "hid"', 'a\n- [x]: /u "hid"', '|a|\n|-|\n2. [x]: /u "hid"', 'a[^1]\n\n[^1]: [x]: /u "hid"', '-\t[x]: /u "hid"', '>\t[x]: /u "hid"',
    // Where it only looks like a block of code.
    '<div>\n```\n\n[x]: /u "hid"\n```', 'a\n2. ```\n\n[x]: /u "hid"', '- ```\n[x]: /u "hid"', '``` a`\n\n[x]: /u "hid"', '```\n    ```\n```\n[x]: /u "hid"',
  ]);
});

test('footnotes, code and what a paragraph shows stay', () => {
  stays([
    'a[^1]\n\n[^1]: text', '[^note]: /u "text"', '> [^1]: one\n\n[^2]: two',
    '```\n[x]: /u "t"\n```', '~~~md\n\n[x]: /u\n~~~', '    [x]: /u "t"', '\t[x]: /u', '> ```\n> [x]: /u\n> ```', '- a\n\n  ```\n  [x]: /u\n  ```', '1. a\n\n   - b\n\n     ```\n     [x]: /u\n     ```', '- a\n\n      [x]: /u', '```\n[x]: /u',
    '`[x]: /u "t"`', '<pre>\n\n[x]: /u\n</pre>', '<!-- a\n\n[x]: /u\n-->',
    'a\n[x]: /u "t"', '> a\n[x]: /u "t"', '- a\n[x]: /u', '> [y] a\n> [x]: /u', '|a|\n|-|\n[x]: /u "t"', 'a|b\n|-|\n2. [x]: /u',
    '[x]: /u "t" b', '[x]: <a>"t"', '[x]: <a', '[x]: a)b', '[x]:', '[x] : /u', '[]: /u', '[ ]: /u', '[a[b]: /u', '[a\\]: /u', '\\[x]: /u', '[x]: some words here', '[x](/u): a', '- [ ] a: b', '',
  ]);
  assert.equal(withoutDefinitions('[x]: /u\n"t" b'), '"t" b', 'no title, so it is text');
  assert.equal(withoutDefinitions('[x]: /u\n===\n[y]: /v'), '===\n[y]: /v', 'no heading without text');
  assert.equal(withoutDefinitions('> [x]: /u\n  [y]: /v'), '>\n  [y]: /v', 'spaces before a line that goes on without the mark');
});

test('no text makes it fail or takes it long', () => {
  const shapes = ['- ', '1. ', '> ', '* * a ', '[', '[a]: ', '[a]: /u "\n', '[a]: /u (\n', '\\', '[a]: ((((', '|', '|a|\n|-|\n', 'a |     ', '<a b ', '<a b=c d=', '<!-- ', '- \n', '```\n', ' ', '\t'];
  const started = performance.now();
  for (const shape of shapes) {
    const text = shape.repeat(65_536 / shape.length);
    for (const all of [`[x]: /u\n\n${text}`, `[x]: /u "${text}`, `[x]: <${text}`]) assert.equal(typeof withoutDefinitions(all), 'string');
  }
  const took = performance.now() - started;
  assert.ok(took < 15_000, `${Math.round(took)} ms`);
});
