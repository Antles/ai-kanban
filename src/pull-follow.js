// What became of the pull requests: the runner looks on the git host every minute, and this is what the board makes of it. Merged work is
// done, closed work and work that somebody asked to change goes back to its agent, and failing checks show on the task. The board itself
// never talks to a git host, so nothing has to be able to reach it.
//
// A look is about one project and is handed to one machine at a time. It always asks how things are, never what is new, so whatever
// happened while a runner, the board or the host was away is seen at the next one. Only "known", the comments that were passed on, is
// remembered.
import crypto from 'node:crypto';
import { gitHost, outsideText } from './pull-request.js';
import { ApiError, csv, list, now, num, obj, oneOf, requireAgent, text } from './validate.js';

// How often a project's pull requests are looked at, and how many of them at once: a host's request limit is for everything that uses the
// login. Those that weren't looked at for longest go first.
const LOOK_MS = 60_000;
const AT_ONCE = 20;
// One that was closed can be opened again, by hand.
const CLOSED_MS = 10 * 60_000;
// A machine that was given a look and says nothing for this long has gone.
const LEASE_MS = 3 * 60_000;
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 5 * 60_000;
const LIMIT_MAX_MS = 65 * 60_000;
// Trouble that is over by itself after this long isn't worth a person's attention.
const PATIENCE_MS = 2 * 60_000;
const MAX_KNOWN = 5000;
const STATES = ['open', 'merged', 'closed'];
const CHECK_STATES = ['passed', 'failed', 'pending', 'none', 'unknown'];

const readJson = (value, fallback) => (value ? JSON.parse(value) : fallback);
const webAddress = (value) => (/^https?:\/\/[^\s<>"'`]+$/.test(String(value ?? '')) ? String(value).slice(0, 1000) : null);
const line = (value, max) => String(value ?? '').replace(/[\s`]+/g, ' ').trim().slice(0, max);
const login = (value) => line(value, 100).replace(/[^\w.@-]/g, '') || null;
const sha = (value) => (/^[0-9a-f]{40,64}$/.test(String(value ?? '')) ? value : null);

export function normSeen(value, at) {
  const s = obj(value, at);
  const checks = s.checks ? obj(s.checks, `${at}.checks`) : null;
  return {
    task: text(s.task, `${at}.task`, { max: 40, required: true }).toUpperCase(),
    number: Number(s.number),
    url: webAddress(s.url),
    state: oneOf(s.state, STATES, `${at}.state`),
    by: login(s.by),
    at: Number.isNaN(Date.parse(s.at ?? '')) ? null : new Date(s.at).toISOString(),
    merged_sha: sha(s.merged_sha),
    requests: list(s.requests, `${at}.requests`, 200).map((r) => ({ id: line(r?.id, 80), by: login(r?.by) })),
    comments: list(s.comments, `${at}.comments`, 2000).map((c) => ({ id: line(c?.id, 80), by: login(c?.by), body: String(c?.body ?? '').slice(0, 70_000), path: line(c?.path, 300) || null, line: Number.isInteger(c?.line) ? c.line : null, url: webAddress(c?.url) })),
    left_out: Math.max(0, Number(s.left_out) || 0),
    checks: checks && {
      state: oneOf(checks.state, CHECK_STATES, `${at}.checks.state`),
      total: Math.max(0, Number(checks.total) || 0),
      failed: list(checks.failed, `${at}.checks.failed`, 1000).slice(0, 50).map((c) => ({ name: line(c?.name, 200) || 'a check', url: webAddress(c?.url) })),
      ...(checks.problem && { problem: line(checks.problem, 300) }),
    },
  };
}

export class PullFollower {
  constructor(kanban) {
    this.kanban = kanban;
    // project id → {next, look: {id, by, until, pulls: Set}, machines: Map(machine → {tries, until}), trouble}. Only in memory: after a
    // restart, the first look says it all again.
    this.projects = new Map();
  }

  q(sql) {
    return this.kanban.q(sql);
  }

  of(projectId) {
    if (!this.projects.has(projectId)) this.projects.set(projectId, { next: 0, look: null, machines: new Map(), trouble: null });
    return this.projects.get(projectId);
  }

  // The pull requests that something can still come of: not of a task that is done.
  open(projectId, host) {
    return this.q(
      `SELECT p.*, t.number AS task_number FROM pull_requests p JOIN tasks t ON t.id = p.task_id
       WHERE t.project_id = ? AND p.host = ? AND p.number IS NOT NULL AND t.status <> 'done'
         AND (p.state = 'open' OR (p.state = 'closed' AND COALESCE(p.looked_at, '') < ?))
       ORDER BY COALESCE(p.looked_at, ''), p.task_id LIMIT ${AT_ONCE}`,
    ).all(projectId, host, new Date(Date.now() - CLOSED_MS).toISOString());
  }

  // What a runner should look at now. fresh: it has just been started, maybe because somebody fixed what was wrong.
  claim(runnerName, input = {}, { token = null } = {}) {
    const me = this.kanban.jobs.identity(requireAgent(runnerName), token);
    const named = csv(input?.projects).map((p) => this.kanban.projectRow(p).key);
    const repos = csv(input?.repos).map((p) => p.toUpperCase()).filter((p) => (!named.length || named.includes(p)) && this.kanban.hasProject(p));
    const looks = [];
    for (const key of repos) {
      const project = this.kanban.projectRow(key);
      const settings = this.kanban.settingsFor(project.id);
      const host = settings.pull_requests;
      if (!host) continue;
      const at = this.of(project.id);
      const mine = at.machines.get(me.key);
      if (at.look && at.look.until > Date.now() && at.look.by !== me.key) continue;
      if (input?.fresh !== true && (at.next > Date.now() || mine?.until > Date.now() || at.look?.until > Date.now())) continue;
      const pulls = this.open(project.id, host);
      if (!pulls.length) {
        at.trouble = null;
        continue;
      }
      at.look = { id: crypto.randomUUID(), by: me.key, until: Date.now() + LEASE_MS, pulls: new Set(pulls.map((p) => p.number)) };
      looks.push({
        look: at.look.id,
        project: key,
        host,
        repo_path: settings.repo_source === 'runner' ? null : settings.repo_path,
        base_branch: settings.base_branch?.replace(/^origin\//, '') ?? null,
        pulls: pulls.map((p) => ({ task: `${key}-${p.task_number}`, number: p.number, branch: p.branch, head_sha: p.head_sha, known: JSON.parse(p.known) })),
      });
    }
    return { looks, wait_seconds: Math.round(LOOK_MS / 2000) };
  }

  // What it saw: {pulls: [...], problem?, fix?, wait_seconds?, limit?}. Trouble says nothing about the work; what was seen before it counts.
  // Returns what is on the base branch now: [{task, sha, head_sha}], for the runner to clean up after.
  report(id, runnerName, input, { token = null } = {}) {
    const me = this.kanban.jobs.identity(requireAgent(runnerName), token);
    const [projectId, at] = [...this.projects].find(([, p]) => p.look?.id === id) ?? [];
    if (!at || at.look.by !== me.key || !this.kanban.access.admits(projectId)) throw new ApiError(404, `Look not found: ${id}. It is over, or was handed out again since`);
    const seen = list(input?.pulls, 'pulls', AT_ONCE).map((s, i) => normSeen(s, `pulls[${i}]`));
    const problem = text(input?.problem, 'problem', { max: 2000 }) || null;
    const fix = text(input?.fix, 'fix', { max: 2000 }) || null;
    const wait = Math.min(num(input?.wait_seconds, 'wait_seconds', { max: 86_400, fallback: 0 }) * 1000, LIMIT_MAX_MS);
    const { pulls: asked } = at.look;
    at.look = null;
    const host = this.kanban.settingsFor(projectId).pull_requests;
    const { key: project } = this.q('SELECT key FROM projects WHERE id = ?').get(projectId);
    const { landed, events } = this.kanban.tx(() => {
      const all = { landed: [], events: [] };
      for (const s of seen) {
        const row = this.kanban.taskRow(s.task);
        const pull = this.q('SELECT * FROM pull_requests WHERE task_id = ?').get(row.id);
        // Switched off, or another one since.
        if (row.project_id !== projectId || !host || pull?.host !== host || pull.number !== s.number || !asked.has(s.number)) continue;
        const out = this.see(row, pull, s, me);
        if (out.landed) all.landed.push({ task: s.task, sha: s.merged_sha, head_sha: pull.head_sha });
        if (out.event) all.events.push([out.event, s.task]);
      }
      return all;
    });
    if (problem || wait) {
      const tries = (at.machines.get(me.key)?.tries ?? 0) + 1;
      const until = Date.now() + (wait || Math.min(RETRY_BASE_MS * 2 ** (tries - 1), RETRY_MAX_MS));
      at.machines.set(me.key, { tries, until });
      // Another machine may do better, right now.
      at.next = 0;
      const { label } = gitHost(host);
      at.trouble = {
        problem: problem ?? `Most of the login's request limit on ${label} is used up, and the rest is left for others`,
        ...(fix && { fix }),
        since: at.trouble?.since ?? now(),
        retry_at: new Date(until).toISOString(),
        ...(input?.limit === true && { limit: true }),
        ...(me.owner && { machine: me.name, owner: me.owner }),
      };
      events.push(['runner.finished', null]);
    } else {
      if (at.trouble) events.push(['runner.finished', null]);
      at.machines.delete(me.key);
      at.trouble = null;
      at.next = Date.now() + LOOK_MS;
    }
    for (const [event, task] of events) this.kanban.emit(event, project, task, { actor: me.name });
    return { project, landed };
  }

  // One pull request as it is now. In a tx. Returns {event: what to tell the pages that are open, landed: it is on the base branch}.
  see(row, pull, s, me) {
    const ts = now();
    const key = `${row.project_key}-${row.number}`;
    const host = gitHost(pull.host);
    const known = new Set(JSON.parse(pull.known));
    const comments = s.comments.filter((c) => c.id && !known.has(c.id));
    const requests = s.requests.filter((r) => r.id && !known.has(r.id));
    for (const c of [...comments, ...requests]) known.add(c.id);
    const before = readJson(pull.checks, null);
    const checks = s.checks ?? before;
    this.q('UPDATE pull_requests SET state = ?, known = ?, checks = ?, looked_at = ? WHERE task_id = ?').run(s.state, JSON.stringify([...known].slice(-MAX_KNOWN)), checks && JSON.stringify(checks), ts, row.id);
    if (row.status === 'done') return {};

    const handoff = readJson(row.handoff, {});
    // Accepted, and in this pull request. Otherwise the work has moved on: it is being changed, or a newer round is on its way.
    const current = row.status === 'review' && handoff.pull_request?.number === pull.number;
    const detail = { host: pull.host, number: pull.number, url: pull.url, ...(s.by && { by: s.by }) };
    const link = `[${host.pull} ${pull.number}](${pull.url})`;
    const say = (heading, opening, { failed = checks?.failed ?? [], close = '' } = {}) => ({ heading, feedback: outsideText({ host: host.label, opening, comments, left_out: s.left_out, failed, close }), outside: { host: host.label, url: pull.url } });
    const comment = ({ heading, feedback, outside }) => this.kanban.insertComment(row, `**${heading}**\n\n${feedback}`, 'runner', ts, outside);
    const back = (action, what) => {
      const { changes } = this.kanban.sendBack(row, { actor: 'runner', ...what, ts });
      this.kanban.log(row.project_id, row.id, key, 'runner', action, { ...detail, changes });
      return { event: 'task.moved' };
    };

    if (s.state === 'merged') {
      // A newer round is in review or about to be pushed. What was merged is the one before it.
      if (row.status === 'review' && !current) {
        this.early(row, pull, s, `Once this round is accepted, it gets a ${host.pull} of its own.`, ts);
        return { event: 'task.updated' };
      }
      this.kanban.jobs.cancel(row.id);
      if (row.status !== 'review') this.kanban.insertComment(row, `**Merged on ${host.label}**\n\nThe ${link} was merged${s.by ? ` by ${s.by}` : ''} as it was last pushed, so this is done. Changes made since then aren't in it.`, 'runner', ts);
      const machine = me.owner ? { machine: me.name, owner: me.owner } : {};
      this.kanban.finishMerged(row, { ...handoff, merged: { sha: s.merged_sha ?? pull.head_sha, at: s.at ?? ts, accepted_by: handoff.pull_request?.accepted_by ?? null, via: 'pull_request', base_sha: pull.base_sha, based_at: pull.based_at, host: pull.host, number: pull.number, url: pull.url, merged_by: s.by, ...machine } }, ts);
      return { event: 'task.moved', landed: Boolean(s.merged_sha) };
    }

    if (s.state === 'closed' && pull.state !== 'closed') {
      const who = s.by ?? 'somebody';
      const reason = comments.length
        ? `${who} closed the ${link} without merging it. What was written there is quoted below.`
        : `${who} closed the ${link} without merging it, and wrote no reason since the last time the board looked. Read the earlier comments. If they don't say what is wrong either, ask before you submit it again.`;
      const what = say(`Closed on ${host.label}`, reason, { close: current ? `Once the changed work is accepted, the same ${host.pull} is opened again.` : '' });
      if (current) return back('pull_request_closed', what);
      comment(what);
      this.kanban.log(row.project_id, row.id, key, 'runner', 'pull_request_closed', detail);
      return { event: 'task.updated' };
    }

    if (requests.length) {
      const who = [...new Set(requests.map((r) => r.by ?? 'somebody'))].join(' and ');
      const wrote = comments.length ? 'What was written there is quoted below.' : `They wrote nothing with it: look at the ${host.pull}, or ask.`;
      const what = say(`Changes requested on ${host.label}`, `${who} asked for changes on the ${link}. ${wrote}`);
      if (current) return back('pull_request_changes', what);
      comment(what);
      return { event: 'task.updated' };
    }

    if (comments.length) comment(say(`Comments on ${host.label}`, `On the ${link}. Nobody has asked for changes there${current ? '' : ' since'}, so this is for whoever works on it next.`, { failed: [] }));
    const names = (c) => (c?.failed ?? []).map((f) => f.name).sort().join('\n');
    const turned = s.checks && !['pending', 'unknown'].includes(s.checks.state) && names(before) !== names(s.checks);
    if (turned) this.kanban.log(row.project_id, row.id, key, 'runner', 'pull_request_checks', { ...detail, failed: s.checks.failed.slice(0, 10) });
    return comments.length || JSON.stringify(before) !== JSON.stringify(checks) || !pull.looked_at ? { event: 'task.updated' } : {};
  }

  // The numbers of a task's pull requests that the board knows to be merged.
  settled(taskId, host) {
    const said = this.q("SELECT detail FROM activity WHERE task_id = ? AND action IN ('merged', 'pull_request_merged_early')").all(taskId).map((a) => readJson(a.detail, {}));
    const pull = this.q("SELECT number, host FROM pull_requests WHERE task_id = ? AND state = 'merged'").get(taskId);
    return [...new Set([...said, ...(pull ? [pull] : [])].filter((p) => p.number && p.host === host).map((p) => p.number))];
  }

  // The runner found a pull request of a task merged that the board didn't know to be, when it came to push the next round. now: what becomes of
  // that round: it has one of its own ("replaced"), it was on the base branch already ("there"), or it goes "back". In a tx.
  overtaken(row, seen, { now: next }, ts) {
    const host = this.kanban.settingsFor(row.project_id).pull_requests;
    if (!host || seen.state !== 'merged' || this.settled(row.id, host).includes(seen.number)) return;
    const pull = this.q('SELECT * FROM pull_requests WHERE task_id = ?').get(row.id);
    const followed = pull?.host === host && pull.number === seen.number;
    if (followed) this.q("UPDATE pull_requests SET state = 'merged', looked_at = ? WHERE task_id = ?").run(ts, row.id);
    // For one that the board never heard of, nobody knows what the base branch was.
    this.early(row, followed ? pull : { host, number: seen.number, url: seen.url }, seen, { replaced: `This round has a ${gitHost(host).pull} of its own.`, there: 'This round is on the base branch already.', back: "This round isn't in it." }[next], ts);
  }

  // A round of the work was merged while a newer one is on its way.
  early(row, pull, s, next, ts) {
    const host = gitHost(pull.host);
    const by = s.by && { by: s.by };
    this.kanban.log(row.project_id, row.id, `${row.project_key}-${row.number}`, 'runner', 'pull_request_merged_early', { host: pull.host, number: pull.number, url: pull.url, ...by });
    this.kanban.results.landedEarly(row, { sha: s.merged_sha ?? pull.head_sha, at: s.at ?? ts, base_sha: pull.base_sha, based_at: pull.based_at, work: pull.head_sha }, ts);
    const name = `${host.pull} ${pull.number}`;
    this.kanban.insertComment(row, `**Merged on ${host.label}**\n\nThe ${pull.url ? `[${name}](${pull.url})` : name} was merged${s.by ? ` by ${s.by}` : ''} with the round before this one. ${next}`, 'runner', ts);
  }

  // Why the board doesn't know what becomes of a project's pull requests, or null.
  trouble(projectId) {
    return this.projects.get(projectId)?.trouble ?? null;
  }

  // The same when a person has to do something about it.
  stuck(projectId) {
    const trouble = this.trouble(projectId);
    return trouble && !trouble.limit && Date.parse(trouble.since) < Date.now() - PATIENCE_MS ? trouble : null;
  }
}
