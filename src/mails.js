// The daily update by email (KB-113). The board never connects to anything, so a runner sends it, from the machine that has the login. This is
// the board's half: what is due for whom, what went out, and what went wrong. A receiver is a random id that their machine made up: the board
// never learns the address or the login.
import crypto from 'node:crypto';
import { mailOf } from './update-page.js';
import { ApiError, csv, now, oneOf, requireAgent, text } from './validate.js';

const MINUTE = 60_000;
const DAY_MS = 24 * 60 * MINUTE;
// Longer than a runner can need for one mail (scripts/smtp.js), so that nobody else sends the same one meanwhile.
const LEASE_MS = 20 * MINUTE;
const LONGEST = 30; // days in one email
// A machine that hasn't asked for this long doesn't send any more, for now. After the longer time it is forgotten.
const GONE_MS = 2 * DAY_MS;
const FORGOTTEN_MS = 60 * DAY_MS;
const MAX_RECEIVERS = 20;
const AGAIN_MIN = [5, 15, 30, 60];
// A refused login isn't tried every hour: the account could be locked for that.
const AGAIN_LOGIN_MIN = [240, 1440];
export const MAIL_TROUBLE = ['login', 'tls', 'refused', 'away', 'unsure'];
const FIX = 'run npm run lead -- --email';

const receiverOf = (value) => {
  const id = text(value, 'receiver', { max: 64, required: true });
  // Nobody can put an address here by mistake.
  if (!/^[A-Za-z0-9-]{16,64}$/.test(id)) throw new ApiError(400, 'receiver must be an id made up at random, of letters, digits and hyphens');
  return id;
};

export class Mails {
  constructor(kanban) {
    this.kanban = kanban;
  }

  q(sql) {
    return this.kanban.q(sql);
  }

  // {<receiver>: {at, since, account, seen_at, sent?, problem?, lease?}}. since: their first day.
  read(projectId) {
    return JSON.parse(this.q('SELECT mail FROM project_loops WHERE project_id = ?').get(projectId)?.mail ?? '{}');
  }

  save(projectId, all) {
    const kept = Object.entries(all).filter(([, m]) => Date.now() - Date.parse(m.seen_at) < FORGOTTEN_MS);
    this.q('UPDATE project_loops SET mail = ? WHERE project_id = ?').run(JSON.stringify(Object.fromEntries(kept)), projectId);
  }

  // Those whose machine sends this project's updates now.
  receivers(projectId) {
    return Object.values(this.read(projectId)).filter((m) => Date.now() - Date.parse(m.seen_at) < GONE_MS);
  }

  // What the page says about them.
  status(projectId) {
    return this.receivers(projectId).map(({ at, sent, problem }) => ({ at, sent: sent ?? null, problem: problem ? { said: problem.said, since: problem.since, ...(problem.why !== 'away' && { fix: FIX }), next: problem.next } : null }));
  }

  // body: {projects, receiver, at: "08:00" where the runner is, due_at: when that time last came, account: changes when the login does}.
  // Returns {mails: [{id, project, day, subject, text, html}]}: one for each project at most, about every day since the last one. A day is told
  // from the first chosen time after it ended: never at midnight, and on waking by a machine that slept through that time. full: the projects
  // that send theirs to as many people as they can, without this one.
  claim(runnerName, input = {}, { token = null, base = '' } = {}) {
    const me = this.kanban.jobs.identity(requireAgent(runnerName), token).key;
    const receiver = receiverOf(input?.receiver);
    const at = text(input?.at, 'at', { max: 5, required: true });
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(at)) throw new ApiError(400, 'at must be a time of day, like 08:00');
    const came = Date.parse(text(input?.due_at, 'due_at', { max: 40, required: true }));
    if (Number.isNaN(came)) throw new ApiError(400, 'due_at must be a time, like 2026-12-24T08:00:00Z');
    const dueAt = new Date(came).toISOString();
    const account = text(input?.account, 'account', { max: 100 }) || '';
    const mails = [];
    const full = [];
    const saves = [];
    for (const key of csv(input?.projects).map((p) => p.toUpperCase()).filter((p) => this.kanban.hasProject(p))) {
      const project = this.kanban.projectRow(key);
      const loop = this.kanban.loopRow(project.id);
      if (!loop || this.kanban.loopConfig(loop).mode !== 'lead') continue;
      this.kanban.updates.tick(Date.now(), project.id);
      const all = this.read(project.id);
      const was = all[receiver];
      if (!was && Object.keys(all).length >= MAX_RECEIVERS) {
        full.push(key);
        continue;
      }
      // Days from before it was set up stay on the board, and the first email comes when the chosen time comes next.
      const mail = { since: this.kanban.updates.today(project.id), ...was, at, seen_at: now(), account };
      if (was && was.account !== account && mail.problem) mail.problem = { ...mail.problem, next: now() };
      const taken = mail.lease && Date.parse(mail.lease.until) > Date.now();
      const waits = mail.problem && Date.parse(mail.problem.next) > Date.now();
      const days = this.q('SELECT day FROM lead_days WHERE project_id = ? AND data IS NOT NULL AND day >= ? AND day > ? ORDER BY day DESC LIMIT ?').all(project.id, mail.since, mail.sent?.day ?? '', LONGEST).map((r) => r.day).filter((d) => this.kanban.updates.span(project.id, d).until <= dueAt);
      if (days.length && !taken && !waits) {
        const [day] = days;
        const from = days.at(-1);
        const update = this.kanban.updates.get(key, day, from < day ? { from } : {});
        mail.lease = { id: crypto.randomUUID(), by: me, day, until: new Date(Date.now() + LEASE_MS).toISOString() };
        mails.push({ id: mail.lease.id, project: key, day, ...mailOf(update, { base }) });
      }
      saves.push([project.id, { ...all, [receiver]: mail }]);
    }
    this.kanban.tx(() => saves.forEach(([id, all]) => this.save(id, all)));
    return { mails, ...(full.length && { full }) };
  }

  // {sent: true}, or {problem, why}. Trouble holds up nothing: it is tried again, and the page says why. "unsure" (the mail server took it and
  // then said nothing) counts as sent, since the same mail again and again would be worse than one that is missing.
  report(id, runnerName, input = {}, { token = null } = {}) {
    const me = this.kanban.jobs.identity(requireAgent(runnerName), token).key;
    const row = this.q("SELECT l.project_id, r.key AS receiver FROM project_loops l, json_each(l.mail) r WHERE json_extract(r.value, '$.lease.id') = ?").get(String(id));
    const all = row && this.read(row.project_id);
    const mail = all?.[row.receiver];
    if (!mail || mail.lease.by !== me || !this.kanban.access.admits(row.project_id)) throw new ApiError(404, `No email of yours has the id ${id}. It was handed out again since, or is done`);
    const { day } = mail.lease;
    mail.lease = null;
    const why = input?.sent === true ? null : oneOf(input?.why ?? 'away', MAIL_TROUBLE, 'why');
    const said = why && text(input?.problem, 'problem', { max: 500, required: true });
    if (!why || why === 'unsure') Object.assign(mail, { sent: { day, at: now(), ...(why && { unsure: said }) }, problem: null });
    else {
      const tries = (mail.problem?.tries ?? 0) + 1;
      const again = why === 'login' ? AGAIN_LOGIN_MIN : AGAIN_MIN;
      mail.problem = { why, said, tries, since: mail.problem?.since ?? now(), next: new Date(Date.now() + again[Math.min(tries, again.length) - 1] * MINUTE).toISOString() };
    }
    this.save(row.project_id, all);
    const { key } = this.q('SELECT key FROM projects WHERE id = ?').get(row.project_id);
    this.kanban.emit('lead.updated', key, null, { actor: runnerName });
    return { project: key, day, ...(mail.problem && { next: mail.problem.next }) };
  }

  // Somebody turned their emails off. Whoever knows the receiver's id is the machine that made it up.
  off(runnerName, input = {}) {
    requireAgent(runnerName);
    const receiver = receiverOf(input?.receiver);
    const rows = this.q('SELECT l.project_id, p.key FROM project_loops l JOIN projects p ON p.id = l.project_id, json_each(l.mail) r WHERE r.key = ?').all(receiver).filter((r) => this.kanban.access.admits(r.project_id));
    for (const { project_id: id, key } of rows) {
      const { [receiver]: _, ...others } = this.read(id);
      this.save(id, others);
      this.kanban.emit('lead.updated', key, null, { actor: runnerName });
    }
    return { projects: rows.map((r) => r.key) };
  }
}
