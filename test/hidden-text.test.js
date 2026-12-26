// What a git host doesn't show of a text (src/hidden-text.js). What is hidden and what is shown here was compared with GitHub's own parser
// (cmark-gfm) and a browser's (parse5), and the odd ones with api.github.com/markdown.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withoutHidden } from '../src/hidden-text.js';

const gone = (cases) => {
  for (const text of cases) assert.doesNotMatch(withoutHidden(text), /hid/, JSON.stringify(text));
};
const stays = (cases) => {
  for (const text of cases) assert.equal(withoutHidden(text), text, JSON.stringify(text));
};

test('link definitions are removed, with and without a title, and what is around them stays', () => {
  assert.equal(withoutHidden('a\n\n[//]: # (hid)\n[x]: https://a.example\n[y]: <a b> "hid"\nb [the docs][x] [y]\n'), 'a\n\nb [the docs][x] [y]\n');
  assert.equal(withoutHidden('> [x]: /u "hid"\n> b\n\n- [y]: /u "hid"\n- c'), '>\n> b\n\n-\n- c');
  gone([
    "[x]: /u 'hid'", '[x]:/hid', '   [x]:   /u   "hid"  ', '[x]:\t/u\t(hid)', '[x]:\n/hid\n"hid\nhid"\nb', '[x]: <>\n  (hid)', '[a\nhid]: /u', '[a\\]hid]: /u', '[^a b]: /hid', '[^]: /hid', '[x]: a(b)hid', '[x]: a(b "hid"', '[x]: /u"hid"',
    '[x]: /u "a \\" hid"', '[x]: /u "a\\\\" hid"', '[x]: \u200b "hid"', '\ufeff[x]: /u "hid"',
    // After whatever isn't a paragraph.
    '# a\n[x]: /u "hid"', 'a\n===\n[x]: /u "hid"', 'a\n\n***\n[x]: /u "hid"', '```\na\n```\n[x]: /u "hid"', '    a\n[x]: /u "hid"', 'a\n<!-- b -->c\n[x]: /u "hid"', '<div>\n\n[x]: /u "hid"', '|a|\n|-|\n    b\n[x]: /u "hid"',
    // In quotes, lists and footnotes.
    '> > [x]: /u\n> > "hid"', '> [x]: /u "\nhid"', '- a\n\n  [x]: /u "hid"', '1. - a\n\n     [x]: /u "hid"', 'a\n- [x]: /u "hid"', '|a|\n|-|\n2. [x]: /u "hid"', 'a[^1]\n\n[^1]: [x]: /u "hid"', '-\t[x]: /u "hid"', '>\t[x]: /u "hid"',
    // Where it only looks like a block of code.
    '<div>\n```\n\n[x]: /u "hid"\n```', 'a\n2. ```\n\n[x]: /u "hid"', '- ```\n[x]: /u "hid"', '``` a`\n\n[x]: /u "hid"', '```\n    ```\n```\n[x]: /u "hid"',
  ]);
});

test('code and what a paragraph shows stay', () => {
  stays([
    'a[^1]\n\n[^1]: text', 'a[^note]\n\n[^note]: /u "text"', '> [^1]: one\n\n[^2]: two [^1] [^2]',
    // The lines before a table's header, and what comes after an empty line in a footnote in a quote.
    '[x]: /u "t"\n|a|\n|-|\n|b|', '> [^1]: a\n>\n>     [y]: /v "t"\n\nb[^1]',
    '```\n[x]: /u "t"\n```', '~~~md\n\n[x]: /u\n~~~', '    [x]: /u "t"', '\t[x]: /u', '> ```\n> [x]: /u\n> ```', '- a\n\n  ```\n  [x]: /u\n  ```', '1. a\n\n   - b\n\n     ```\n     [x]: /u\n     ```', '- a\n\n      [x]: /u', '```\n[x]: /u',
    '`[x]: /u "t"`', '<pre>\n\n[x]: /u\n</pre>',
    'a\n[x]: /u "t"', '> a\n[x]: /u "t"', '- a\n[x]: /u', '> [y] a\n> [x]: /u', '|a|\n|-|\n[x]: /u "t"', 'a|b\n|-|\n2. [x]: /u',
    '[x]: /u "t" b', '[x]: <a>"t"', '[x]: <a', '[x]: a)b', '[x]:', '[x] : /u', '[]: /u', '[ ]: /u', '[a[b]: /u', '[a\\]: /u', '\\[x]: /u', '[x]: some words here', '[x](/u): a', '- [ ] a: b', '',
  ]);
  assert.equal(withoutHidden('[x]: /u\n"t" b'), '"t" b', 'no title, so it is text');
  assert.equal(withoutHidden('[x]: /u\n===\n[y]: /v'), '===\n[y]: /v', 'no heading without text');
  assert.equal(withoutHidden('> [x]: /u\n  [y]: /v'), '>\n  [y]: /v', 'spaces before a line that goes on without the mark');
});

test('a footnote that nothing refers to is removed, and one that is referred to stays', () => {
  assert.equal(withoutHidden('a[^y]\n\n[^x]: hid\n    hid\n\n    - hid\n\n[^y]: note\n\n    more\n\nb'), 'a[^y]\n\n[^y]: note\n\n    more\n\nb');
  assert.equal(withoutHidden('> a\n> [^x]: hid\nhid\n\nb'), '> a\n>\n\nb', 'without the mark in its second line');
  assert.equal(withoutHidden('b[^y]\n\n[^x]: hid\n\n    [^y]: note'), 'b[^y]\n\n[^y]: note', 'one that is used in one that isn’t');
  gone([
    '[^x]: hid', '> [^x]: hid\n>     hid', '- [^x]: hid', 'a [^y]\n\n[^x]: hid', 'a[^x]\n\n[^x]: first\n\n[^X]: hid',
    // Where it only looks as if something refers to it.
    '`[^x]`\n\n[^x]: hid', '```\n[^x]\n```\n\n[^x]: hid', '    [^x]\n\n[^x]: hid', '\\[^x]\n\n[^x]: hid', '[^x](/u)\n\n[^x]: hid', '[^x][a]\n\n[a]: /u\n\n[^x]: hid', '[^x][ ]\n\n[^x ]: /u\n\n[^x]: hid', '<b title="[^x]">\n\n[^x]: hid',
    '<!-- [^x] -->\n\n[^x]: hid', 'a <!-- [^x] --> b\n\n[^x]: hid', 'https://a.example/[^x]\n\n[^x]: hid', 'www.a.example/[^x]\n\n[^x]: hid', '<http://a.example/[^x]>\n\n[^x]: hid', '[^a&amp;b]\n\n[^a&amp;b]: hid', '|a|\n|-|\n|b|[^x]|\n\n[^x]: hid', '[a\n[^x][x]](/u)\n\n[x]: /u\n\n[^x]: hid',
    // What follows a line end, code or HTML in the brackets.
    'a[^x\nhid] b', 'a[^x\nhid] b\n\n[^x]: note', '[^x `a` hid] b', '[^x <!-- a --> hid] b', '[^x <http://a.example> hid] b', '[^a [^b] hid] c', '> [^\n> hid] b',
  ]);
  stays([
    'a[^x]\n\n[^x]: note', '[^x]: note\n\na[^X]', '[^x]: note [^x]', '[^x]: a [^y]\n\n[^y]: b [^x]', '# a [^x]\n\n[^x]: note', '|a|\n|-|\n|b [^x]|\n\n[^x]: note', '|a|\n|-|\n|[^b\\|c]|\n\n[^b|c]: note', '![^x]\n\n[^x]: note', '[^x](/u "a" b)\n\n[^x]: note', '[^x][a]\n\n[^x]: note',
    '[^a\\_b]\n\n[^a_b]: note', '[^a*b*c]\n\n[^a*b*c]: note', 'http://a_b/[^x]\n\n[^x]: note', '` [^x] ``\n\n[^x]: note', '[^x](/u) [^x]\n\n[^x]: note', '> a[^x]\n\n- [^x]: note\n\n      code',
    'a [^x words are shown] b', 'a [^b [c](/u) d] e',
  ]);
});

test('cells beyond the width of a table’s header are removed', () => {
  assert.equal(withoutHidden('|a|\n|-|\n|b|hid|\n|c|\nd|hid'), '|a|\n|-|\n|b|\n|c|\nd|');
  gone(['a|b\n-|-\nc|d|hid', '> |a|\n> |-|\n> |b| hid', '- |a|\n  |-|\n  |b|hid|hid|', '|a|\n|-|\n||hid', '|a|\n|-|\n|`b|hid`|', '|a|\n|-|\n|b <!-- |hid -->|', 'x\n|a|\n|-|\n|b|hid', '|a|\n|-|\n|[^x|hid]|']);
  stays(['|a|b|\n|-|-|\n|c|d|', '|a|\n|-|\n|b\\|c|', '|a|b|\n|-|-|\n|c|', '|a|\n|-|-|\n|b|c|', '|a|\n|-|\n\n|b|c|', '|a|\n|-|\n# b|c', '```\n|a|\n|-|\n|b|c|\n```', '|a|\n|-|\n    b|c']);
});

test('comments and their like are removed where a browser hides them, and stay in code', () => {
  assert.equal(withoutHidden('a <!-- hid --> b <?hid?> c <!A hid> d <![CDATA[hid]]> e'), 'a  b  c  d  e');
  assert.equal(withoutHidden('> a <!-- hid\n> hid --> b\n\n<!--\nhid\n\nhid\n-->\nc'), '> a\n>  b\n\nc');
  gone([
    '<?hid?>', '<!A hid>', '<![CDATA[hid]]>', '<!-- hid', 'a\n<!-- hid\n\nhid', '# a <!-- hid -->', '|a <!-- hid -->|\n|-|\n|b <?hid?>|', '- <!-- hid -->', 'a <?\nhid\n?> b', '<div><!-- hid --></div>', '<div>\n<? hid > a', '<pre>\n<!-- hid -->\n</pre>', 'a <!-- hid ---> b --> c', '\\\\<!-- hid -->',
    // Where it only looks like code.
    '<div>\n```\n\n<!-- hid -->', '<div>\n```\n\n<!-- hid -->\n```', '\\`<!-- hid -->`', '`a\n\n<!-- hid -->`', '`` a ` <!-- hid -->', 'https://a.example/` <!-- hid -->`', '- ```\n<!-- hid -->', '```a`b\n``c `d`<!-- hid -->\\`e',
    // What was left open in a block of HTML takes in what follows, up to an end that is HTML itself.
    '<div><!--\n\nhid\n\n```\nhid\n```\n\n- hid -->\n\n<!-- hid -->', '<div><!--\n\nhid[^x]\n\n[^x]: hid', 'a[^x]\n\n[^x]: <div><!--\n\n    hid', '<div><a title="hid\n\nhid">', "<div><a title='\n\nit's hid", '- <!-->a<?\n  hid', '- <!-->a<b\n  hid\n  hid', '<div><script/x>hid</div>\n\nhid', 'a <? > <script> ?> hid\n\nhid', 'a <? > <!-- ?> hid\n\nhid',
  ]);
  stays([
    '`<!-- a -->` and `` <?b?> ``', '`a\n<b> <!-- c -->`', '```html\n<!-- a -->\n<?b?>\n```', '> ~~~\n> <!-- a -->\n> ~~~', '- a\n\n  ```\n  <!-- b -->\n  ```', '    <!-- a -->', '- a\n\n      <!A b>', '```\n<!-- a',
    // Shown as they are, since they aren't HTML.
    'a <!-- b', 'a <!-- b\n\nc --> d', 'a <!-- b <!A c>', '\\<!-- a -->', 'a <? b', '<!a b', 'a <!A> b', '</ a>', '[a](/u "<!-- b -->")', '<b title="<!-- a -->">c</b>', '<path to file>', '<div>\na < b\n\nc',
  ]);
  assert.equal(withoutHidden('a <?b > c?> d'), 'a  c?> d', 'a browser ends it at the first >');
  assert.equal(withoutHidden('<!-- a --!> b -->\nc'), ' b -->\nc');
  assert.equal(withoutHidden('<div><? hid\n\na'), '<div>\n\na', 'the tag around the next paragraph ends it');
  assert.equal(withoutHidden('<div><!--\n\nhid\n\n<!-- --> a\n\nb'), '<div>\n a\n\nb');
  assert.equal(withoutHidden('b[^x]\n\n[^x]: <div><!--\n\na'), 'b[^x]\n\n[^x]: <div>\na', 'footnotes come after all other text');
});

test('of the line that opens a block of code, only the language stays', () => {
  assert.equal(withoutHidden('> ```js hid\n> a\n> ```\n\n- ~~~ hid hid\n  b'), '> ```js\n> a\n> ```\n\n- ~~~ hid\n  b');
  gone(['```a <!-- hid -->\n```', '- ```js title="hid"', '~~~a`hid`', '``` a:hid']);
  stays(['<div>\n``` a b c', '```a b`', '    ``` a b']);
});

test('no text makes it fail or takes it long', () => {
  const shapes = ['`', '` `` ', '[^x]', '[^x\n', '[^x]: a\n', '[^x]: ', '[a](b "\\"', '[a](', '![', '![a](/u)', '<? ', '<!A ', '<![CDATA[ ', '<a b="', '<!-->', '<div><!--\n\n', '<b x\n\n', 'www.', 'https://a.b/ ', '|a|b|c|\n', '- <!-->a<?\n  b\n', '- ', '1. ', '> ', '* * a ', '[', '[a]: ', '[a]: /u "\n', '[a]: /u (\n', '\\', '[a]: ((((', '|', '|a|\n|-|\n', 'a |     ', '<a b ', '<a b=c d=', '<!-- ', '- \n', '```\n', ' ', '\t'];
  // The processor time it takes and not the time that passes: beside the whole suite on a busy machine this waits several times as long as it works.
  const started = process.cpuUsage();
  for (const shape of shapes) {
    const text = shape.repeat(65_536 / shape.length);
    for (const all of [`[x]: /u\n\n${text}`, `[x]: /u "${text}`, `[x]: <${text}`]) assert.equal(typeof withoutHidden(all), 'string');
  }
  const { user, system } = process.cpuUsage(started);
  const took = (user + system) / 1000;
  assert.ok(took < 15_000, `${Math.round(took)} ms of processor time`);
});
