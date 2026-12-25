// What the board may ask about a repository that is on someone else's machine, and what an answer looks like. Both sides
// use this table: the board so that a runner can't hand it nonsense, the runner so that a board can't ask for more than this.
// They are the questions GitReader answers, plus one for the files agents attach (repo:<path>).
import fs from 'node:fs';
import path from 'node:path';
import { GitReader } from './git.js';
import { ApiError } from './validate.js';

// The code can't be reached right now: no runner has it, or the one that does didn't answer.
export class RepoUnavailable extends ApiError {
  constructor(message) {
    super(503, message);
  }
}
// The question itself is refused, and asking again won't help.
export class ReadRefused extends ApiError {
  constructor(message) {
    super(400, message);
  }
}

export const MAX_MEDIA_BYTES = 20 * 1024 * 1024;
export const MIME_BY_EXT = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  txt: 'text/plain',
  log: 'text/plain',
  json: 'application/json',
};

// An answer as it is sent: the largest file to attach, in base64.
export const MAX_ANSWER_BYTES = 28 * 1024 * 1024;
const MAX_TEXT = 4 * 1024 * 1024;
const MAX_COMMITS = 100;
const MAX_FILES = 20_000;

const string = (v, max) => typeof v === 'string' && v.length <= max;
const ARGS = {
  // A commit, branch or tag, also "abc^". Never an option, a range or a path.
  rev: (v) => string(v, 500) && /^[^\s:?*[\\\p{Cc}-][^\s:?*[\\\p{Cc}]*$/u.test(v) && !v.includes('..'),
  path: (v) => string(v, 1000) && /^[^/:\-\p{Cc}][^\p{Cc}]*$/u.test(v) && !v.split(/[\\/]/).includes('..'),
  date: (v) => string(v, 40) && /^\d{4}-\d\d-\d\dT[\d:.]+(Z|[+-]\d\d:\d\d)$/.test(v),
  bytes: (v) => Number.isInteger(v) && v > 0 && v <= 1_000_000,
};

// Runs fn on every item, a few at a time, and returns the results in order: each question is a git process, or a trip to a runner.
export async function inTurns(items, fn, atOnce = 6) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(atOnce, items.length) }, worker));
  return out;
}

const isSha = (v) => string(v, 64) && /^[0-9a-f]{40,64}$/.test(v);
const isCommit = (v) => Boolean(v) && isSha(v.sha) && string(v.subject, 5000) && string(v.date, 40);
const commit = ({ sha, subject, date }) => ({ sha, subject, date });
const isTag = (v) => Boolean(v) && isSha(v.sha) && ARGS.rev(v.name) && ARGS.date(v.date);
// Each takes what a runner sent and returns it with nothing extra, or undefined when it isn't an answer to the question.
const ANSWERS = {
  sha: (v) => (v === null || isSha(v) ? v : undefined),
  ref: (v) => (ARGS.rev(v) ? v : undefined),
  flag: (v) => (typeof v === 'boolean' ? v : undefined),
  text: (v) => (v === null || string(v, MAX_TEXT) ? v : undefined),
  files: (v) => (v === null || (Array.isArray(v) && v.length <= MAX_FILES && v.every((f) => string(f, 4096))) ? v : undefined),
  commit: (v) => (v === null ? null : isCommit(v) ? commit(v) : undefined),
  commits: (v) => (Array.isArray(v) && v.length <= MAX_COMMITS && v.every(isCommit) ? v.map(commit) : undefined),
  tags: (v) => (Array.isArray(v) && v.length <= MAX_COMMITS && v.every(isTag) ? v.map(({ name, sha, date }) => ({ name, sha, date })) : undefined),
  media: (v) => (v && string(v.data, Math.ceil(MAX_MEDIA_BYTES / 3) * 4 + 4) ? { data: v.data } : undefined),
};

// none: the answer to a question that makes no sense (a branch called "--help"), as GitReader gives it. A "?" argument may be null.
export const READS = {
  validate: { args: [], answer: 'flag' },
  resolve: { args: ['rev'], answer: 'sha', none: null },
  hasBranch: { args: ['rev'], answer: 'flag', none: false },
  baseRef: { args: ['rev?'], answer: 'ref', none: 'HEAD' },
  mergeBase: { args: ['rev', 'rev'], answer: 'sha', none: null },
  changedFiles: { args: ['rev', 'rev'], answer: 'files', none: null },
  diffStat: { args: ['rev', 'rev'], answer: 'text', none: null },
  diffPatch: { args: ['rev', 'rev', 'bytes?'], answer: 'text', none: null },
  head: { args: ['rev?'], answer: 'commit', none: null },
  lastCommit: { args: ['path', 'rev?'], answer: 'sha', none: null },
  commitsSince: { args: ['rev', 'path', 'rev?'], answer: 'commits', none: [] },
  commitsAfter: { args: ['date', 'path', 'rev?'], answer: 'commits', none: [] },
  tagsWith: { args: ['rev'], answer: 'tags', none: [] },
  exists: { args: ['rev', 'path'], answer: 'flag', none: false },
  showFile: { args: ['rev', 'path'], answer: 'text', none: null },
  media: { args: ['path'], answer: 'media' },
};

export function fits(op, args) {
  if (!Object.hasOwn(READS, op) || !Array.isArray(args) || args.length > READS[op].args.length) return false;
  return READS[op].args.every((kind, i) => {
    const optional = kind.endsWith('?');
    return (optional && (args[i] === undefined || args[i] === null)) || ARGS[optional ? kind.slice(0, -1) : kind](args[i]);
  });
}

export const cleanAnswer = (op, value) => ANSWERS[READS[op].answer](value);

// A file in the checkout itself, committed or not, that an agent wants to attach: {file, type}. root is the repo's real path.
export function findMedia(root, rel, entry = `repo:${rel}`) {
  if (!rel || path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) {
    throw new ReadRefused(`${entry}: use a path inside the repo, relative to its top (no leading "/", no "..")`);
  }
  let file;
  try {
    file = fs.realpathSync(path.join(root, rel));
  } catch {
    throw new ReadRefused(`${entry}: no such file in the repo`);
  }
  if (!file.startsWith(root + path.sep)) throw new ReadRefused(`${entry}: resolves outside the repo (a symlink?)`);
  if (!fs.statSync(file).isFile()) throw new ReadRefused(`${entry}: not a file`);
  return { file, type: MIME_BY_EXT[path.extname(file).slice(1).toLowerCase()] ?? '', size: fs.statSync(file).size };
}

// The runner's side: answers one question about the repo in dir, or throws. ReadRefused's message is for whoever asked; any other
// error may name folders on this machine, so it stays here.
export async function answerRead(dir, { op, args }) {
  if (!fits(op, args)) throw new ReadRefused(`This runner doesn't answer ${JSON.stringify(op)} with those arguments`);
  if (op === 'media') {
    if (/^\.git([\\/]|$)/i.test(args[0])) throw new ReadRefused(`repo:${args[0]}: git's own files can't be attached`);
    const { file, type, size } = findMedia(fs.realpathSync(dir), args[0]);
    // The board checks this too, but it has no business with other files here.
    if (!type) throw new ReadRefused(`repo:${args[0]}: only images, video and .txt, .log or .json files can be attached`);
    if (size > MAX_MEDIA_BYTES) throw new ReadRefused(`repo:${args[0]}: larger than ${MAX_MEDIA_BYTES / 1024 / 1024} MB`);
    return { data: (await fs.promises.readFile(file)).toString('base64') };
  }
  const git = new GitReader(dir);
  if (op === 'validate') {
    await git.validate();
    return true;
  }
  const out = await git[op](...args.map((a) => a ?? undefined));
  // "No" would read as "there is no such commit". When git couldn't say, neither can this machine.
  if ((op === 'resolve' || op === 'hasBranch') && !out && git.troubleWith(args[0])) throw new Error(git.troubleWith(args[0]));
  if (READS[op].answer === 'commits') return out.slice(0, MAX_COMMITS).map((c) => ({ ...c, subject: c.subject.slice(0, 500) }));
  if (READS[op].answer === 'tags') return out.slice(0, MAX_COMMITS);
  if (op === 'head') return out && { ...out, subject: out.subject.slice(0, 500) };
  if (READS[op].answer === 'text' && out?.length > MAX_TEXT) throw new ReadRefused(`${args[1]} is too large to read through a runner`);
  return out;
}
