// Link definitions in Markdown: [name]: address "title". Git hosts don't show them, so they are used as hidden comments. The same words are
// plain text in a paragraph and code in a block of code, so this follows the blocks of a text the way GitHub's own parser does (cmark-gfm:
// blocks.c, inlines.c and table.c). Where that differs from the CommonMark specification, what GitHub does counts.

// Sticky, so each looks at one place in the text and nowhere else.
const at = (regex, text, index) => {
  regex.lastIndex = index;
  return regex.exec(text);
};
const TO_END = / *$/y;
const HEADING = /#{1,6}(?: |$)/y;
const FENCE = /`{3,}(?=[^`]*$)|~{3,}/y;
const UNDERLINE = /(?:=+|-+) *$/y;
const RULE = /(?:(?:\* *){3,}|(?:- *){3,}|(?:_ *){3,})$/y;
const FOOTNOTE = /\[\^[^\] ]+\]: */y;
const MARKER = /(?:[-+*]|(\d{1,9})[.)])(?= |$)/y;
const COLUMNS = /(?:\|[ \v\f]*)?:?-+:?[ \v\f]*(?:\|[ \v\f]*:?-+:?[ \v\f]*)*(?:\|[ \v\f]*)?$/y;
// HTML blocks: how one starts and what ends it. The last two end at an empty line, and the very last doesn't start inside a paragraph.
const TAGS =
  'address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|section|source|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul';
const HTML = [
  [/<(?:script|pre|style|textarea)(?:[ \v\f>]|$)/iy, /<\/(?:script|pre|style|textarea)>/i],
  [/<!--/y, /-->/],
  [/<\?/y, /\?>/],
  [/<!\[CDATA\[/y, /\]\]>/],
  [/<![A-Z]/y, />/],
  [new RegExp(`</?(?:${TAGS})(?:[ \\v\\f]|/?>|$)`, 'iy'), null],
];
const LONE_TAG = /<(?:[a-z][a-z0-9-]*(?:[ \v\f]+[a-z_:][a-z0-9:._-]*(?:[ \v\f]*=[ \v\f]*(?:[^ \v\f"'=<>`]+|'[^']*'|"[^"]*"))?)*[ \v\f]*\/?|\/[a-z][a-z0-9-]*[ \v\f]*)>[ \f]*$/iy;
// How many containers one line can open, as there.
const MAX_OPENED = 100;

const LABEL = /\[((?:\\[!-/:-@[-`{-~]|\\(?![!-/:-@[-`{-~])|[^\\[\]]){1,1000})\]:/y;
const GAP = /[ \t]*\n?[ \t]*/y;
const LINE_END = /[ \t]*\n/y;
const ANGLED = /<(?:\\[\s\S]|[^\\<>\n])*>/y;
const WORD = /[^ \t\n\v\f]+/y;
const after = (regex, text, index) => (index >= 0 && at(regex, text, index) ? regex.lastIndex : -1);

// One that is left open counts there, unlike in the specification.
function addressEnd(text, from) {
  if (text[from] === '<') return after(ANGLED, text, from);
  const word = at(WORD, text, from)?.[0];
  if (!word) return -1;
  let open = 0;
  for (const c of word.replace(/\\[!-/:-@[-`{-~]/g, '').replace(/[^()]+/g, '')) {
    open += c === '(' ? 1 : -1;
    if (open < 0 || open > 32) return -1;
  }
  return from + word.length;
}

// The longest title that starts here. A mark after a backslash can be part of it and can end it.
function titleEnd(text, from) {
  const mark = { '"': '"', "'": "'", '(': ')' }[text[from]];
  let end = -1;
  for (let i = from + 1; mark && i < text.length; i++) {
    if (text[i] !== mark && !(mark === ')' && text[i] === '(')) continue;
    if (text[i] === mark) end = i + 1;
    if (text[i - 1] !== '\\') break;
  }
  return end;
}

function definitionEnd(text, from) {
  const label = at(LABEL, text, from);
  if (!label || !/[^ \t\n]/.test(label[1])) return -1;
  const address = addressEnd(text, after(GAP, text, LABEL.lastIndex));
  if (address < 0) return -1;
  const title = after(GAP, text, address);
  const all = title > address ? after(LINE_END, text, titleEnd(text, title)) : -1;
  return all < 0 ? after(LINE_END, text, address) : all;
}

// How many lines of a paragraph are definitions. They come first in it, or they aren't any.
function definitionLines(lines) {
  const text = `${lines.join('\n')}\n`;
  let end = 0;
  for (let next = 0; next >= 0; next = definitionEnd(text, end)) end = next;
  return text.slice(0, end).split('\n').length - 1;
}

// Tabs go to the next of every fourth column.
const spaced = (line) => {
  if (!line.includes('\t')) return line;
  let out = '';
  for (const part of line.split(/(\t)/)) out += part === '\t' ? ' '.repeat(4 - (out.length % 4)) : part;
  return out;
};
// How many cells a row of a table has. A mark after a backslash doesn't divide it.
const cells = (row) => (/^\|[ \v\f]*$/.test(row) ? 0 : row.replace(/^\|/, '').replace(/(?<!\\)\|[ \v\f]*$/, '').split(/(?<!\\)\|/).length);

// The text without its link definitions. Lines end with \n.
export function withoutDefinitions(markdown) {
  if (!markdown.includes(']:')) return markdown;
  const lines = markdown.replace(/^\ufeff/, '').split('\n');
  const left = new Map(); // What stays of a line that is part of a definition: the marks of the quote or list it is in.
  const open = []; // The quotes, list items and footnotes around the current line.
  let leaf = null; // What the current line may go on with: {rows, words}, a paragraph; {fence}; {until}, HTML; {table}.

  // Ends a paragraph. Whether there is more in it than definitions.
  const settle = (paragraph) => {
    const n = definitionLines(paragraph.words);
    for (const [row, prefix] of paragraph.rows.slice(0, n)) left.set(row, prefix.trimEnd());
    return n < paragraph.rows.length;
  };
  const close = () => {
    // A paragraph of nothing but definitions isn't there any more, and a list item without anything in it ends at an empty line.
    if (leaf?.rows && !settle(leaf) && leaf.first && open.length) open.at(-1).filled = false;
    leaf = null;
  };

  lines.forEach((raw, row) => {
    const line = spaced(raw);
    let from = 0; // Where the rest of the line starts,
    let word = 0; // and the first thing in it that isn't a space.
    const indent = () => {
      word = Math.max(word, from);
      while (line[word] === ' ') word += 1;
      return word - from;
    };
    const past = (to) => (line[to] === ' ' ? to + 1 : to);

    let depth = 0;
    for (; depth < open.length; depth++) {
      const { quote, note, width, filled } = open[depth];
      const spaces = indent();
      if (quote) {
        if (spaces > 3 || line[word] !== '>') break;
        from = past(word + 1);
      } else if (spaces >= width) from += width;
      else if (word === line.length && (note ? !line : filled)) from = word;
      else break;
    }
    const inside = depth === open.length;
    const spaces = indent();
    if (inside && leaf?.fence) {
      const marks = spaces < 4 && at(FENCE, line, word)?.[0];
      if (marks && marks[0] === leaf.fence[0] && marks.length >= leaf.fence.length && at(TO_END, line, word + marks.length)) leaf = null;
      return;
    }
    if (inside && leaf?.until) {
      if (leaf.until.test(line.slice(word))) leaf = null;
      return;
    }
    const empty = word === line.length;
    const paragraph = inside && !empty && leaf?.rows ? leaf : null;
    let started = false;
    const start = () => {
      if (!started) {
        close();
        open.length = depth;
      }
      started = true;
      const parent = open.at(-1);
      const first = !parent?.filled;
      if (parent) parent.filled = true;
      return first;
    };
    const into = (container, to) => {
      start();
      open.push(container);
      from = to;
    };

    for (let opened = 1; ; opened++) {
      const by = indent();
      if (word === line.length) break;
      const within = started ? null : paragraph;
      if (by > 3) {
        if (!started && leaf?.rows) break;
        start();
        return;
      }
      if (line[word] === '>') {
        into({ quote: true }, past(word + 1));
        continue;
      }
      if (at(HEADING, line, word)) {
        start();
        return;
      }
      const fence = at(FENCE, line, word)?.[0];
      if (fence) {
        start();
        leaf = { fence: fence.slice(0, 255) };
        return;
      }
      const html = line[word] === '<' && (HTML.find(([begins]) => at(begins, line, word)) ?? (!within && at(LONE_TAG, line, word) && [null, null]));
      if (html) {
        start();
        const until = html[1] ?? /^$/;
        if (!html[1] || !until.test(line.slice(word))) leaf = { until };
        return;
      }
      if (within && at(UNDERLINE, line, word)) {
        // Under nothing but definitions it is text itself.
        if (settle(within)) {
          leaf = null;
          return;
        }
        Object.assign(within, { rows: [], words: [] });
        break;
      }
      if (at(RULE, line, word)) {
        start();
        return;
      }
      const note = opened < MAX_OPENED ? at(FOOTNOTE, line, word) : null;
      if (note) {
        into({ note: true, width: 4 }, word + note[0].length);
        continue;
      }
      const marker = opened < MAX_OPENED ? at(MARKER, line, word) : null;
      const next = word + (marker?.[0].length ?? 0);
      const bare = marker && at(TO_END, line, next);
      if (marker && !(within && (bare || Number(marker[1] ?? 1) !== 1))) {
        from = next;
        const gap = indent();
        const wide = bare || gap > 4 ? 1 : gap;
        into({ width: by + marker[0].length + wide, filled: false }, Math.min(next + wide, line.length));
        continue;
      }
      if (within && !within.plain && at(COLUMNS, line, word)) {
        if (cells(line.slice(word)) === cells(within.words.at(-1))) {
          leaf = { table: true };
          return;
        }
        within.plain = true;
      }
      break;
    }

    if (word === line.length) {
      if (!started) {
        close();
        open.length = depth;
      }
      return;
    }
    if (!started && inside && leaf?.table && cells(line.slice(word))) return;
    // A paragraph goes on in the next line also without the marks of the quote or list it is in. The spaces before such a line count.
    const goesOn = !started && leaf?.rows;
    if (!goesOn) {
      const first = start();
      leaf = { rows: [], words: [], first };
    }
    leaf.rows.push([row, line.slice(0, word)]);
    leaf.words.push(line.slice(goesOn && !inside ? from : word));
  });
  close();
  return lines.flatMap((line, row) => (left.has(row) ? left.get(row) || [] : [line])).join('\n');
}
