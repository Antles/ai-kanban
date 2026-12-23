// Reading a repository that is on someone's own machine. The runner there keeps a request open to the board
// (POST /api/runner/reads/claim), gets questions through it, and posts the answers, so nobody opens a port. Questions and
// answers live in this process's memory only. What is kept of them is what the board keeps of a repo on its own disk.
import crypto from 'node:crypto';
import { READS, RepoUnavailable, ReadRefused, cleanAnswer, fits } from './repo-reads.js';
import { ApiError, csv, num, obj, requireAgent, text } from './validate.js';

// git itself gets 5 seconds on the runner. A file to attach can take longer to cross the network.
const ANSWER_MS = { media: 60_000, other: 8_000 };
// A runner asks for more as soon as it has something to read, so one that was connected this recently still is.
const GRACE_MS = 3_000;
const MAX_AT_ONCE = 50;
// How often a runner that stays connected is taken to be worth another try with checks that were skipped.
const RETRY_MS = 20_000;

export class RunnerReads {
  constructor(kanban) {
    this.kanban = kanban;
    this.asked = new Map(); // id → {id, project, op, args, runner, resolve, reject, timer}
    this.polls = new Set(); // {projects: Set, wake}: the requests runners have open now
    this.recent = new Map(); // runner and its projects → {projects: Set, until}
    this.answerMs = { ...ANSWER_MS };
    this.told = new Map(); // project → when onRunner last heard of it
  }

  // Whether a runner that has this project's code is there right now.
  connected(projectKey) {
    if ([...this.polls].some((p) => p.projects.has(projectKey))) return true;
    for (const [key, r] of this.recent) if (r.until < Date.now()) this.recent.delete(key);
    return [...this.recent.values()].some((r) => r.projects.has(projectKey));
  }

  ask(project, op, args) {
    const nobody = () => new RepoUnavailable(`No runner that has ${project}'s code is connected`);
    if (!this.connected(project)) return Promise.reject(nobody());
    return new Promise((resolve, reject) => {
      const id = crypto.randomUUID();
      const done = (settle) => (value) => {
        clearTimeout(read.timer);
        clearTimeout(read.pickup);
        this.asked.delete(id);
        settle(value);
      };
      const read = { id, project, op, args, runner: null, resolve: done(resolve), reject: done(reject) };
      read.timer = setTimeout(
        () => read.reject(new RepoUnavailable(`The runner that has ${project}'s code didn't answer in time`)),
        this.answerMs[op] ?? this.answerMs.other,
      );
      // Still nobody's after this long: the runner that was between two requests isn't coming back.
      read.pickup = setTimeout(() => read.runner || read.reject(nobody()), GRACE_MS);
      read.nobody = nobody;
      this.asked.set(id, read);
      this.wake(project);
    });
  }

  wake(project) {
    for (const poll of this.polls) if (poll.projects.has(project)) poll.wake?.();
  }

  // A runner is stopping. What it was asked goes to another that has the code, or whoever asked hears at once that nobody has it.
  leave(key, runner, projects) {
    this.recent.delete(key);
    for (const poll of this.polls) {
      if (poll.key !== key) continue;
      this.polls.delete(poll);
      poll.left = true;
      poll.wake?.();
    }
    for (const read of [...this.asked.values()].filter((r) => projects.includes(r.project) && (r.runner === runner || !r.runner))) {
      read.runner = null;
      if (this.connected(read.project)) this.wake(read.project);
      else read.reject(read.nobody());
    }
  }

  // A runner's open request: returns as soon as there is something to read. With leaving, it says that it is stopping.
  async claim(runnerName, input = {}, { signal } = {}) {
    const runner = requireAgent(runnerName);
    const wanted = [...new Set(csv(input.projects).map((p) => p.toUpperCase()))].sort();
    if (!wanted.length) throw new ApiError(400, 'projects: name the projects whose code you have');
    // A machine can have projects of other boards on its list: those are named, not refused.
    const projects = wanted.filter((p) => this.kanban.hasProject(p));
    const unknown = wanted.filter((p) => !projects.includes(p));
    const key = `${runner} ${projects.join()}`;
    if (input.leaving === true) {
      this.leave(key, runner, projects);
      return { reads: [] };
    }
    const deadline = Date.now() + num(input.wait_seconds, 'wait_seconds', { max: 60, fallback: 0 }) * 1000;
    const news = projects.filter((p) => !this.connected(p) || Date.now() - (this.told.get(p) ?? 0) > RETRY_MS);
    const poll = { key, projects: new Set(projects), wake: null, left: false };
    this.polls.add(poll);
    for (const p of news) this.told.set(p, Date.now());
    if (news.length) this.onRunner(news);
    const answer = (reads) => ({ reads: reads.map(({ id, project, op, args }) => ({ id, project, op, args })), ...(unknown.length && { unknown }) });
    try {
      while (true) {
        if (signal?.aborted || poll.left) return answer([]);
        const reads = [...this.asked.values()].filter((r) => !r.runner && poll.projects.has(r.project)).slice(0, MAX_AT_ONCE);
        for (const r of reads) r.runner = runner;
        const left = deadline - Date.now();
        if (reads.length || left <= 0) return answer(reads);
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, left);
          poll.wake = () => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', poll.wake);
            resolve();
          };
          signal?.addEventListener('abort', poll.wake, { once: true });
        });
        poll.wake = null;
      }
    } finally {
      this.polls.delete(poll);
      if (signal?.aborted || poll.left) this.recent.delete(key);
      else this.recent.set(key, { projects: poll.projects, until: Date.now() + GRACE_MS });
    }
  }

  // {result}, or {error} when it couldn't: with refused, the question was at fault, and the error is for whoever asked it.
  answer(id, runnerName, input = {}) {
    const read = this.asked.get(String(id));
    if (!read || read.runner !== requireAgent(runnerName)) throw new ApiError(404, 'Nobody is waiting for this answer any more');
    const { result, error, refused } = obj(input, 'answer');
    if (error !== undefined) {
      const why = text(error, 'error', { max: 1000 }) || 'no reason given';
      read.reject(refused === true ? new ReadRefused(why) : new RepoUnavailable(`The runner couldn't read ${read.project}'s code: ${why}`));
      return { ok: true };
    }
    const clean = cleanAnswer(read.op, result);
    if (clean === undefined) {
      read.reject(new RepoUnavailable(`The runner's answer about ${read.project}'s code made no sense`));
      throw new ApiError(400, `That isn't an answer to ${read.op}`);
    }
    read.resolve(clean);
    return { ok: true };
  }

  // Called with projects that a runner can be asked about: when it connects, and now and then while it stays. The board sets it.
  onRunner() {}

  stop() {
    for (const read of [...this.asked.values()]) read.reject(new RepoUnavailable('The board is stopping'));
  }
}

// GitReader's questions, asked of a runner. One per request, like GitReader: it remembers the answers, and once the runner is gone
// it stays gone, so a request waits for it at most once.
export class RunnerRepo {
  constructor(reads, project) {
    this.reads = reads;
    this.project = project;
    this.memo = new Map();
    this.gone = null;
  }

  async ask(op, args) {
    if (!fits(op, args)) {
      if (!Object.hasOwn(READS[op], 'none')) throw new ReadRefused(`Not something a runner can read: ${args[0]}`);
      return READS[op].none;
    }
    if (this.gone) throw this.gone;
    const key = JSON.stringify([op, args]);
    if (!this.memo.has(key)) this.memo.set(key, this.reads.ask(this.project, op, args));
    try {
      return await this.memo.get(key);
    } catch (err) {
      if (err instanceof RepoUnavailable) this.gone ??= err;
      throw err;
    }
  }
}
for (const op of Object.keys(READS)) {
  RunnerRepo.prototype[op] = function ask(...args) {
    return this.ask(op, args);
  };
}
