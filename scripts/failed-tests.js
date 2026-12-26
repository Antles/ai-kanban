// Which tests a check says have failed, read from what it prints, so that the same check failing in two places can be told apart: is it the
// same test? Knows Node's own runner and TAP, Jest, Vitest, pytest, unittest, Go, Cargo and .NET. Of anything else it finds nothing, and then
// the check can only be compared as a whole.
import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { stripVTControlCharacters } from 'node:util';

const NAME_MAX = 300;
// A longer line is no test's name, but somebody's data.
const LINE_MAX = 2000;
// "(12.3 ms)", "[5 ms]" or "0.01s" at the end: different every time.
const TOOK = /\s+[([]?[<\d][\d.<\s]*m?s[)\]]?$/;
const NO_FAILURE = /(?:^|\s)# (?:TODO|SKIP)\b/i;

// Lines that name a failed test, other than Node's and TAP's. Several lines may name the same test, or the file or package it is in.
const LINES = [
  // Jest and Vitest: " FAIL  src/a.test.ts > suite > test". Go, for a package: "FAIL	example.com/pkg	0.01s".
  /^\s?FAIL\s+(\S.*)$/,
  // Jest: "  ● suite › test". Without a suite it could be a heading, such as "● Console".
  /^\s+● (.+ › .+)$/,
  // pytest: "FAILED tests/test_a.py::test_b - assert 1 == 2"
  /^(?:FAILED|ERROR) (\S+\.py(?:::[^[\s]+(?:\[.*?\](?= - |$))?)?)(?: - .*)?$/,
  // unittest: "FAIL: test_b (tests.test_a.Case)"
  /^(?:FAIL|ERROR): (\w+ \([\w.]+\))/,
  // Go: "    --- FAIL: TestA/case (0.00s)"
  /^\s*--- FAIL: (\S+)/,
  // Cargo: "test a::b ... FAILED"
  /^test (.+) \.\.\. FAILED$/,
  // .NET: "  Failed Some.Name(x: 1) [12 ms]"
  /^\s+Failed (\S.*) \[[^\]]*\]$/,
];

// dir: the checkout it runs in, which has another name each time.
export function failedTests(dir) {
  const [listed, seen, others] = [new Set(), new Set(), new Set()];
  const roots = [dir, realOf(dir)].map((d) => `${d}/`).sort((a, b) => b.length - a.length);
  const inRepo = (text) => roots.reduce((t, root) => t.replaceAll(root, ''), text);
  const add = (to, name, file) => {
    const said = inRepo(name).replace(TOOK, '').trim();
    if (said) to.add((file && inRepo(file) !== said ? `${inRepo(file)} > ${said}` : said).slice(0, NAME_MAX));
  };

  // Node's TAP says in a block after "not ok", from "---" to "...", which file it is in, and whether only something inside it failed.
  const endTap = (s) => {
    if (s.tap) add(others, s.tap.name, s.tap.file);
    s.tap = null;
  };
  // Whether the line belongs to such a block.
  const inBlock = (s, text) => {
    const { tap } = s;
    if (!tap) return false;
    if (tap.end === undefined) {
      const opens = /^(\s*)---$/.exec(text);
      if (opens) tap.end = `${opens[1]}...`;
      else endTap(s);
      return Boolean(opens);
    }
    if (text === tap.end) endTap(s);
    else if (/^\s*failureType: 'subtestsFailed'$/.test(text)) tap.name = '';
    else tap.file ??= /^\s*location: '(.+?)(?::\d+)*'$/.exec(text)?.[1];
    return true;
  };

  const line = (s, raw) => {
    if (raw.length > LINE_MAX) return;
    const text = stripVTControlCharacters(raw).trimEnd();
    if (inBlock(s, text)) return;
    const notOk = /^\s*not ok\b(?: \d+)?(?: -)?(.*)$/.exec(text)?.[1];
    if (notOk !== undefined) {
      // What follows an unescaped "#" is no part of the name.
      if (!NO_FAILURE.test(notOk)) s.tap = { name: notOk.split(/(?<!\\)#/)[0].replaceAll('\\#', '#') };
      return;
    }
    // Node lists what failed once more at the end, with the file each is in: "test at test/a.test.js:4:1", then "✖ name (1.2ms)".
    const { at } = s;
    s.at = /^(?:test|suite) at (.+?)(?::\d+)*$/.exec(text)?.[1];
    if (s.at) return;
    const cross = /^\s*✖ (.+ \([\d.]+ms\))(?: # (.*))?$/.exec(text);
    if (cross) {
      if (!NO_FAILURE.test(`# ${cross[2] ?? ''}`)) add(at ? listed : seen, cross[1], at);
      return;
    }
    for (const pattern of LINES) {
      const name = pattern.exec(text)?.[1];
      if (name) return add(others, name);
    }
  };

  const streams = new Map();
  return {
    // chunk: a part of what it prints, cut anywhere. stream: which of its outputs.
    read(chunk, stream = 'out') {
      const s = streams.get(stream) ?? { decoder: new StringDecoder('utf8'), rest: '' };
      streams.set(stream, s);
      const lines = (s.rest + s.decoder.write(chunk)).split('\n');
      // Of a line that is too long, just enough is kept to know that.
      s.rest = lines.pop().slice(0, LINE_MAX + 1);
      for (const l of lines) line(s, l);
    },
    names() {
      for (const s of streams.values()) {
        if (s.rest) line(s, s.rest);
        s.rest = '';
        endTap(s);
      }
      // Without the list, as when it was cut off, there is what it said while it ran.
      return [...new Set([...(listed.size ? listed : seen), ...others])];
    },
  };
}

function realOf(dir) {
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
}

const namesOf = (run) => run?.failed_tests ?? [];

// The tests a check failed on for good: in both of its runs, if there were two. Without one that failed both times, all that failed.
export function failedForGood(check) {
  const again = check.rerun ?? check.beside_others;
  const [first, second] = [namesOf(check), new Set(namesOf(again))];
  const both = first.filter((name) => second.has(name));
  return both.length ? both : [...new Set([...first, ...second])];
}

// Compares a check that failed with how the same check failed elsewhere, in one or two runs. same: at least one test that failed here failed there
// too, every time. Not all of them: work often brings tests of its own, and what breaks the other place breaks those as well. only_here: the
// tests that didn't fail there each time. What names no test is only the same as what names none either.
export function compareFailures(here, there) {
  const mine = failedForGood(here);
  const runs = [there, there.rerun].filter(Boolean).map((run) => ({ ...run, names: new Set(namesOf(run)) }));
  const onlyHere = mine.filter((name) => !runs.every((r) => r.names.has(name)));
  const same = runs.every((r) => {
    // It hangs only here.
    if (here.timed_out && !r.timed_out) return false;
    return mine.length ? onlyHere.length < mine.length : here.timed_out || !r.names.size;
  });
  return { same, only_here: onlyHere };
}
