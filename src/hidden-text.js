// What a git host doesn't show of a text in Markdown, so that it can be used to hide words from people:
// - link definitions: [name]: address "title"
// - footnotes that nothing refers to, and what follows a line end or code in the brackets that refer to one: [^name
//   more]
// - cells of a table beyond the width of its header, and what follows the language on the line that opens a block of code
// - in HTML: comments, <? ?>, <! >, and all that a comment or a quoted value takes in because it was left open.
// The same words are plain text in one place and code or hidden in another, so this follows the blocks of a text, and what is in their lines,
// the way GitHub's own parser does (cmark-gfm: blocks.c, inlines.c, table.c and autolink.c), and then its HTML the way a browser does. Where
// that differs from the CommonMark specification, what GitHub does counts.
//
// Titles of links, alt texts and HTML tags stay: people can get at most of them by pointing, and <like this> is also how a placeholder is written.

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
const FOOTNOTE = /\[\^([^\] ]+)\]: */y;
const LANGUAGE = / *(?:[a-z0-9+#.-]{1,20}(?= |$))?/iy;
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
const TAG = /<(?:[a-z][a-z0-9-]*(?:[ \n\v\f]+[a-z_:][a-z0-9:._-]*(?:[ \n\v\f]*=[ \n\v\f]*(?:[^ \n\v\f"'=<>`]+|'[^']*'|"[^"]*"))?)*[ \n\v\f]*\/?|\/[a-z][a-z0-9-]*[ \n\v\f]*)>/iy;
const LONE_TAG = new RegExp(`${TAG.source}[ \\f]*$`, 'iy');
// How many containers one line can open, as there.
const MAX_OPENED = 100;

const LABEL = /\[((?:\\[!-/:-@[-`{-~]|\\(?![!-/:-@[-`{-~])|[^\\[\]]){0,1000})\]/y;
const GAP = /[ \t]*\n?[ \t]*/y;
const LINE_END = /[ \t]*\n/y;
const ANGLED = /<(?:\\[\s\S]|[^\\<>\n])*>/y;
const SPACES = /[ \t\n\v\f]*/y;
const after = (regex, text, index) => (index >= 0 && at(regex, text, index) ? regex.lastIndex : -1);

// Whether two names are the same. Two that the parser takes for one can count as two here, but never the other way round.
const named = (label) => label.replace(/[ \t\n\v\f]+/g, ' ').replace(/^ | $/g, '').toLowerCase();

// Ends at a space, or at a bracket that wasn't opened in it. One that is left open counts there, unlike in the specification.
function addressEnd(text, from) {
  if (text[from] === '<') return after(ANGLED, text, from);
  let open = 0;
  let i = from;
  for (; i < text.length && !/[ \t\n\v\f]/.test(text[i]); i++) {
    if (text[i] === '\\' && /[!-/:-@[-`{-~]/.test(text[i + 1] ?? '')) i += 1;
    else if (text[i] === '(' && ++open > 32) return -1;
    else if (text[i] === ')' && --open < 0) break;
  }
  return i < text.length && (i > from || open < 0) ? i : -1;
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
  const colon = LABEL.lastIndex;
  if (!label || text[colon] !== ':' || !/[^ \t\n]/.test(label[1])) return -1;
  const address = addressEnd(text, after(GAP, text, colon + 1));
  if (address < 0) return -1;
  const title = after(GAP, text, address);
  const all = title > address ? after(LINE_END, text, titleEnd(text, title)) : -1;
  return all < 0 ? after(LINE_END, text, address) : all;
}

// How many lines of a paragraph are definitions. They come first in it, or they aren't any. Adds their names to defined.
function definitionLines(lines, defined) {
  const text = `${lines.join('\n')}\n`;
  let end = 0;
  for (let next = definitionEnd(text, 0); next >= 0; next = definitionEnd(text, end)) {
    defined.add(named(at(LABEL, text, end)[1]).toUpperCase());
    end = next;
  }
  return text.slice(0, end).split('\n').length - 1;
}

// Tabs go to the next of every fourth column.
const spaced = (line) => {
  if (!line.includes('\t')) return line;
  let out = '';
  for (const part of line.split(/(\t)/)) out += part === '\t' ? ' '.repeat(4 - (out.length % 4)) : part;
  return out;
};
// Where the cells of a table's row start and end. A mark after a backslash doesn't divide it.
const CELL = /((?:[^|\\]|\\\|?)*)(?:\|[ \v\f]*)?/y;
function cells(row) {
  const out = [];
  for (let i = row.match(/^(?:\|[ \v\f]*)?/)[0].length; i < row.length; i = CELL.lastIndex) out.push([i, i + at(CELL, row, i)[1].length]);
  return out;
}

// ---------------------------------------------------------------- inside a paragraph, a heading or a cell

const TOKEN = /[`\\<[\]\n]|!\[(?!\^)|(?<![a-z])(?:https?|ftp):\/\/|(?<![^ \n\v\f*_~(])www\./gi;
const TICKS = /`+/g;
const AUTOLINK = /<(?:[a-z][a-z0-9.+-]{1,31}:[^\0- <>]*|[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*)>/iy;
// How a comment and its like start, and the whole of one. After one that doesn't end, no other of its kind is looked for. After a comment that
// doesn't end, none of those with <! is.
const MARKUP = [
  [/<!--/y, /<!--(?:-?>|(?:[^-]|-[^-]|--[^>])*-->)/y],
  [/<!\[CDATA\[/y, /<!\[CDATA\[(?:[^\]]|\][^\]]|\]\][^>])*\]\]>/y],
  [/<\?/y, /<\?(?:[^?]|\?[^>])*\?>/y],
  [/<![A-Z]+[ \n\v\f]/y, /<![A-Z]+[ \n\v\f][^>]*>/y],
];
const HOST = /(?:\\?(?:[._-]|[^\s!-/:-@[-`{-~\p{P}]))+/uy;
const URL_REST = /[^ \n\v\f<]*/y;

// A bare address becomes a link, with brackets and code marks as a part of it. Not with a low line in the last two parts of its host.
function bareEnd(text, from, start) {
  const web = /^www\./.test(start);
  const host = at(HOST, text, web ? from : from + start.length)?.[0];
  if (!host || /^[\\._-]/.test(host) || (/^www/i.test(start) && !web)) return -1;
  const parts = host.split('.');
  return parts.length < 12 && parts.slice(-2).join('').includes('_') ? -1 : after(URL_REST, text, from);
}

function linkEnd(text, from) {
  if (text[from] !== '(') return -1;
  const address = addressEnd(text, after(SPACES, text, from + 1));
  if (address < 0) return -1;
  const title = after(SPACES, text, address);
  const end = after(SPACES, text, title > address ? Math.max(title, titleEnd(text, title)) : title);
  return text[end] === ')' ? end + 1 : -1;
}

// Whatever isn't plain text, in its order: {at}, with {end} for HTML, and with {note, cut} for what refers to a footnote. All that follows
// the first thing in there that isn't plain text isn't shown: cut is where that starts and ends.
function inlines(text, defined) {
  const found = [];
  const open = []; // The brackets that are open: {from, image, first: what was found before it, inner: whether there was one in it}.
  const unclosed = new Set();
  let links = false; // Whether one that isn't an image can still be a link. After a link, those around it can't.
  let runs = null; // The runs of code marks: [start, length].
  let run = 0; // The first of them that is still ahead,
  const last = []; // where one of each length was seen last,
  let sought = false; // and whether all were looked through.
  let i = 0;
  // Gives up on a length once it was seen for the last time, or what the parser takes for that.
  const codeEnd = (length) => {
    if (length > 80 || (sought && !(last[length] > i))) return -1;
    runs ??= Array.from(text.matchAll(TICKS), (r) => [r.index, r[0].length]);
    while (runs[run]?.[0] < i) run += 1;
    for (let k = run; k < runs.length; k++) {
      last[runs[k][1]] = runs[k][0];
      if (runs[k][1] === length) return runs[k][0] + length;
    }
    sought = true;
    return -1;
  };
  const htmlEnd = (from) => {
    const kind = MARKUP.find(([begins]) => at(begins, text, from));
    if (!kind) return after(TAG, text, from);
    const end = unclosed.has(kind) || (unclosed.has(MARKUP[0]) && text[from + 1] === '!') ? -1 : after(kind[1], text, from);
    if (end < 0) unclosed.add(kind);
    return end;
  };

  for (let token = at(TOKEN, text, 0); token; token = at(TOKEN, text, i)) {
    const from = token.index;
    const mark = token[0];
    i = from + mark.length;
    if (mark === '\n') found.push({ at: from });
    else if (mark === '\\') {
      if (text[i] === '\n') found.push({ at: from });
      if (/[\n!-/:-@[-`{-~]/.test(text[i] ?? '')) i += 1;
    } else if (mark === '`') {
      while (text[i] === '`') i += 1;
      const end = codeEnd(i - from);
      if (end < 0) continue;
      found.push({ at: from });
      i = end;
    } else if (mark === '<') {
      const auto = after(AUTOLINK, text, from);
      const end = auto < 0 ? htmlEnd(from) : auto;
      if (end < 0) continue;
      found.push(auto < 0 ? { at: from, end } : { at: from });
      i = end;
    } else if (mark === '[' || mark === '![') {
      if (open.length) open.at(-1).inner = true;
      open.push({ from: i, image: mark === '![', first: found.length, inner: false });
      if (mark === '[') links = true;
    } else if (mark === ']') {
      const bracket = open.pop();
      if (!bracket || (!bracket.image && !links)) continue;
      const start = bracket.from - (bracket.image ? 2 : 1);
      let end = linkEnd(text, i);
      if (end < 0) {
        const label = at(LABEL, text, i);
        const next = label ? LABEL.lastIndex : i;
        const given = named(label?.[1] ?? '');
        const own = bracket.inner || from - bracket.from > 1000 ? '' : named(text.slice(bracket.from, from));
        if (defined.has((given || own).toUpperCase())) end = next;
      }
      if (end >= 0) {
        found.splice(bracket.first, 0, { at: start });
        if (!bracket.image) links = false;
        i = end;
        continue;
      }
      const cut = found[bracket.first]?.at ?? from;
      const name = text.slice(bracket.from, cut).replace(/\\([!-/:-@[-`{-~])/g, '$1');
      if (name[0] !== '^' || (name.length === 1 && cut === from)) continue;
      found.length = bracket.first;
      // One with &amp; or the like in it doesn't refer to a footnote that is called the same.
      found.push({ at: start, note: /&#?\w+;/.test(name) || name.length > 1000 ? '' : named(name.slice(1)), cut: [cut, from] });
    } else if (!open.length) {
      const end = bareEnd(text, from, mark);
      if (end < 0) continue;
      found.push({ at: from });
      i = end;
    }
  }
  return found;
}

// ---------------------------------------------------------------- HTML, as a browser takes it

const NO_TAG = /<(?:[!?]|\/[^a-z])/iy;
const TAG_NAME = /<\/?[a-z][^ \n\f/>]*/iy;
// GitHub shows these as text, but inside a line only if they come first in a piece of HTML. A script further on takes in all that follows.
const AS_TEXT = /<\/?(?:title|textarea|style|xmp|iframe|noembed|noframes|script|plaintext)(?:[ \n\v\f>]|\/>)/iy;
const ATTRIBUTE = /[ \n\f/]*(?:[^ \n\f/>][^ \n\f/>=]*(?:[ \n\f]*=[ \n\f]*("|'|[^ \n\f>"'][^ \n\f>]*)?)?)?/y;
const COMMENT_END = /--!?>/g;

// What isn't shown of a piece of HTML: [start, end] of each part, and what is left open at its end:
// - '-->', a comment: it goes on in the next piece, and what is between the two isn't shown either
// - '>' or 'tag', something else in <>: it ends with the next tag, also one that comes from Markdown
// - 'rest', a script or a quoted value of a tag. Much could end that value, also what Markdown makes of the text, so nothing after it counts as shown.
function unseen(html, left, inline) {
  const parts = [];
  let open = left;
  let from = 0;
  let i = 0;
  const cutOff = (state) => ({ parts: [...parts, [from, html.length]], open: state });
  while (open || i < html.length) {
    if (!open) {
      from = html.indexOf('<', i);
      if (from < 0) break;
      i = from + 1;
      if (html.startsWith('<!--', from)) {
        i = from + 4;
        const short = /^-?>/.exec(html.slice(i, i + 2));
        if (short) {
          i += short[0].length;
          parts.push([from, i]);
          continue;
        }
        open = '-->';
      } else if (at(NO_TAG, html, from)) open = '>';
      else if (!at(TAG_NAME, html, from)) continue;
      else if (at(AS_TEXT, html, from) && !(inline && from)) continue;
      else if (/^<script[ \n\f/>]/i.test(html.slice(from, from + 8))) return cutOff('rest');
      else {
        i = TAG_NAME.lastIndex;
        open = 'tag';
      }
    }
    if (open === 'rest') return cutOff(open);
    if (open === 'tag') {
      while (i < html.length && html[i] !== '>') {
        const value = at(ATTRIBUTE, html, i)[1];
        i = ATTRIBUTE.lastIndex;
        if (value !== '"' && value !== "'") continue;
        i = html.indexOf(value, i) + 1;
        if (!i) return cutOff('rest');
      }
      i += 1;
      // The tag itself stays, but not what it takes in of other pieces.
      if (left && !from && !parts.length) parts.push([0, Math.min(i, html.length)]);
      if (i > html.length) return { parts, open };
    } else {
      const end = open === '>' ? /[^>]*>/y : COMMENT_END;
      end.lastIndex = i;
      if (!end.exec(html)) return cutOff(open);
      i = end.lastIndex;
      parts.push([from, i]);
    }
    open = null;
  }
  return { parts, open };
}

// ---------------------------------------------------------------- the blocks

// The text without what isn't shown. Lines end with \n.
export function withoutHidden(markdown) {
  if (!/[<|]|\]:|\[\^|`{3}|~{3}/.test(markdown)) return markdown;
  const lines = markdown.replace(/^\ufeff/, '').split('\n');
  const rows = lines.map(spaced);
  const all = rows.join('\n');
  const starts = []; // Where each line starts in all.
  for (let row = 0, start = 0; row < rows.length; start += rows[row++].length + 1) starts.push(start);
  const hidden = new Uint8Array(all.length + 1); // Of each character.
  const hide = (row, from, to = rows[row].length + 1) => hidden.fill(1, starts[row] + from, starts[row] + to);

  // The text around the footnotes, and each footnote: the parts of lines in it ([start, end, where it starts after the marks of quotes and lists
  // that go on]), and its leaves, which are the paragraphs, headings, cells and blocks of HTML.
  const body = { parts: [], leaves: [], made: 0 };
  const notes = []; // In the order in which they end.
  const leaves = []; // All of them, in the order of the text.
  const defined = new Set(); // The names of the link definitions.
  const open = []; // The quotes, list items and footnotes around the current line.
  let leaf = null; // What the current line may go on with: {rows, words}, a paragraph; {fence}; {until, html}; {columns}, a table.
  const owner = () => open.at(-1)?.owner ?? body;
  const leave = (depth) => {
    while (open.length > depth) {
      const container = open.pop();
      if (container.name) notes.push(container);
    }
  };
  // Lines are [row, from, to].
  const add = (its, html = false) => {
    const one = { lines: its, html };
    owner().leaves.push(one);
    leaves.push(one);
    return one;
  };
  // Whether HTML is the last thing before the block that starts now, with no tag between the two. Footnotes are shown elsewhere, so they don't count.
  const joined = () => {
    const { made, html } = owner();
    return html?.made === made - 1 && html.inside === open.at(-1);
  };
  const words = (paragraph, from) => paragraph.rows.slice(from).map((row, i) => [row, rows[row].length - paragraph.words[from + i].length]);

  // Ends a paragraph. Whether there is more in it than definitions.
  const settle = (paragraph) => {
    const n = definitionLines(paragraph.words, defined);
    for (const [row, from] of words(paragraph, 0).slice(0, n)) hide(row, from);
    if (n < paragraph.rows.length) add(words(paragraph, n)).joined = paragraph.joined;
    return n < paragraph.rows.length;
  };
  const close = () => {
    // A paragraph of nothing but definitions isn't there any more, and a list item without anything in it ends at an empty line.
    if (leaf?.rows && !settle(leaf)) {
      owner().made -= 1;
      if (leaf.first && open.length) open.at(-1).filled = false;
    }
    leaf = null;
  };

  // Takes in a line. Tells where the footnotes start that are opened in it, after whose text the line starts with: [whose, start, after the marks].
  const follow = (line, row) => {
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
      const { quote, name, width, filled } = open[depth];
      const spaces = indent();
      if (quote) {
        if (spaces > 3 || line[word] !== '>') break;
        from = past(word + 1);
      } else if (spaces >= width) from += width;
      else if (word === line.length && (name ? !line : filled)) from = word;
      else break;
    }
    const split = [[null, 0, from]];
    const inside = depth === open.length;
    const spaces = indent();
    if (inside && leaf?.fence) {
      const marks = spaces < 4 && at(FENCE, line, word)?.[0];
      if (marks && marks[0] === leaf.fence[0] && marks.length >= leaf.fence.length && at(TO_END, line, word + marks.length)) leaf = null;
      return split;
    }
    if (inside && leaf?.until) {
      leaf.html.lines.push([row, from]);
      owner().html.row = row;
      if (leaf.until.test(line.slice(word))) leaf = null;
      return split;
    }
    const empty = word === line.length;
    const paragraph = inside && !empty && leaf?.rows ? leaf : null;
    let started = false;
    const start = () => {
      if (!started) {
        close();
        leave(depth);
        split[0][0] = owner();
      }
      started = true;
      const parent = open.at(-1);
      const first = !parent?.filled;
      if (parent) parent.filled = true;
      owner().made += 1;
      return first;
    };
    const into = (container, to) => {
      start();
      container.owner ??= owner();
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
        return split;
      }
      if (line[word] === '>') {
        into({ quote: true }, past(word + 1));
        continue;
      }
      if (at(HEADING, line, word)) {
        start();
        add([[row, word]]);
        return split;
      }
      const fence = at(FENCE, line, word)?.[0];
      if (fence) {
        start();
        hide(row, after(LANGUAGE, line, word + fence.length), line.length);
        leaf = { fence: fence.slice(0, 255) };
        return split;
      }
      const html = line[word] === '<' && (HTML.find(([begins]) => at(begins, line, word)) ?? (!within && at(LONE_TAG, line, word) && [null, null]));
      if (html) {
        start();
        const until = html[1] ?? /^$/;
        const block = add([[row, word]], true);
        block.joined = joined();
        owner().html = { made: owner().made, inside: open.at(-1), row };
        if (!html[1] || !until.test(line.slice(word))) leaf = { until, html: block };
        return split;
      }
      if (within && at(UNDERLINE, line, word)) {
        // Under nothing but definitions it is text itself.
        if (settle(within)) {
          leaf = null;
          return split;
        }
        Object.assign(within, { rows: [], words: [] });
        break;
      }
      if (at(RULE, line, word)) {
        start();
        return split;
      }
      const note = opened < MAX_OPENED ? at(FOOTNOTE, line, word) : null;
      if (note) {
        const footnote = { name: note[1], width: 4, parts: [], leaves: [], made: 0 };
        footnote.owner = footnote;
        split.push([footnote, word, word + note[0].length]);
        into(footnote, word + note[0].length);
        (open.at(-2)?.owner ?? body).made -= 1;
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
        const header = cells(within.words.at(-1));
        if (header.length === cells(line.slice(word)).length) {
          // What comes before the header is text, also when it looks like a definition.
          const above = words(within, 0);
          const [last, start] = above.pop();
          if (above.length) add(above).cell = true;
          for (const [a, b] of header) add([[last, start + a, start + b]]).cell = true;
          leaf = { columns: header.length };
          return split;
        }
        within.plain = true;
      }
      break;
    }

    if (word === line.length) {
      if (!started) {
        close();
        leave(depth);
      }
      return split;
    }
    if (!started && inside && leaf?.columns) {
      const its = cells(line.slice(word));
      if (its.length) {
        for (const [a, b] of its.slice(0, leaf.columns)) add([[row, word + a, word + b]]).cell = true;
        if (its.length > leaf.columns) hide(row, word + its[leaf.columns][0]);
        return split;
      }
    }
    // A paragraph goes on in the next line also without the marks of the quote or list it is in. The spaces before such a line count.
    const goesOn = !started && leaf?.rows;
    if (!goesOn) {
      const first = start();
      leaf = { rows: [], words: [], first };
      // Only a list without empty lines has its text without a tag around it.
      leaf.joined = joined() && owner().html.row === row - 1 && open.at(-1)?.width && !open.at(-1).name;
    }
    leaf.rows.push(row);
    leaf.words.push(line.slice(goesOn && !inside ? from : word));
    return split;
  };

  rows.forEach((line, row) => {
    const split = follow(line, row);
    split.forEach(([whose, from, inner], i) => {
      (whose ?? owner()).parts.push([starts[row] + from, starts[row] + (split[i + 1]?.[1] ?? line.length + 1), starts[row] + inner]);
    });
  });
  close();
  leave(0);

  // Hides what is between places in the text around the footnotes or in one of them. Both are in order. The marks at the start of a line stay if
  // anything after them does.
  const hideIn = ({ parts }, spans) => {
    let k = 0;
    for (const [from, to] of spans) {
      while (k < parts.length && parts[k][1] <= from) k += 1;
      for (let j = k; j < parts.length && parts[j][0] < to; j++) {
        const [start, end, inner] = parts[j];
        hidden.fill(1, from > start ? from : to >= end ? start : inner, Math.min(to, end));
      }
    }
  };

  // The text of each leaf, and where each character of it is.
  for (const one of leaves) {
    one.places = [];
    one.text = '';
    for (const [row, from, to = rows[row].length] of one.lines) {
      if (one.text || one.places.length) {
        one.text += '\n';
        one.places.push(starts[row] - 1);
      }
      for (let i = from; i < to; i++) {
        if (one.cell && rows[row][i] === '\\' && rows[row][i + 1] === '|') continue;
        one.text += rows[row][i];
        one.places.push(starts[row] + i);
      }
    }
    one.found = one.html ? [{ at: 0, end: one.text.length }] : inlines(one.text, defined);
  }

  // The first of two footnotes with one name counts. Git hosts show those that are referred to in that order, after all other text.
  const byName = new Map();
  for (const note of notes) if (!byName.has(named(note.name))) byName.set(named(note.name), note);
  const shown = new Set([body]);
  for (const { found } of leaves) for (const { note } of found) if (byName.has(note)) shown.add(byName.get(note));
  for (const note of notes) if (!shown.has(note)) for (const [start, end] of note.parts) hidden.fill(1, start, end);

  let left = null; // What HTML left open.
  for (const whole of shown) {
    const cuts = [];
    const spans = [];
    let since = 0; // Where that starts in here.
    for (const { text, places, found, html, joined: goesOn } of whole.leaves) {
      if (left === '>' || left === 'tag') {
        if (!goesOn) left = null;
        else if (!html) {
          // Up to the first thing in the text that makes a tag. The marks < > " of the text itself don't count there.
          const next = found.find(({ at: i }) => text[i] !== '\n')?.at ?? text.length;
          left = unseen(text.slice(0, next).replace(/[<>"]/g, ' '), left).open === 'rest' ? 'rest' : null;
          spans.push([places[0], places[next - 1] + 1]);
          since = places[0];
        }
      }
      for (const { at: from, end, cut } of found) {
        if (cut?.[0] < cut?.[1]) cuts.push([places[cut[0]], places[cut[1]]]);
        if (!end) continue;
        const carried = left === '-->' || left === 'rest';
        const { parts, open: more } = unseen(text.slice(from, end), left, !html);
        left = more;
        parts.forEach(([a, b], i) => {
          const start = carried && i === 0 ? since : places[from + a];
          if ((more === '-->' || more === 'rest') && i === parts.length - 1) since = start;
          else spans.push([start, places[from + b - 1] + 1]);
        });
      }
    }
    if (left === '-->' || left === 'rest') spans.push([since, Infinity]);
    else left = null;
    hideIn(whole, cuts);
    hideIn(whole, spans);
  }

  return lines
    .flatMap((line, row) => {
      const its = hidden.subarray(starts[row], starts[row] + rows[row].length + 1);
      if (!its.includes(1)) return [line];
      let rest = '';
      for (let i = 0; i < rows[row].length; i++) if (!its[i]) rest += rows[row][i];
      return rest.trimEnd() || [];
    })
    .join('\n');
}
