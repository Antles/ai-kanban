// The daily update by email (KB-113). The board never connects to anything, so a runner sends it, from the machine that has the login. This is
// the board's half: what is due, what went out, and what went wrong. It never learns the address or the login.
import crypto from 'node:crypto';
import { mailOf } from './update-page.js';
import { ApiError, csv, now, oneOf, requireAgent, text } from './validate.js';

const MINUTE = 60_000;
const DAY_MS = 24 * 60 * MINUTE;
const LEASE_MS = 10 * MINUTE;
const LONGEST = 30; // days in one email
// A machine that hasn't asked for this long doesn't send any more.
const GONE_MS = 2 * DAY_MS;
const AGAIN_MIN = [5, 15, 30, 60];
// A refused login isn't tried every hour: the account could be locked for that.
const AGAIN_LOGIN_MIN = [240, 1440];
export const MAIL_TROUBLE = ['login', 'tls', 'refused', 'away'];
const FIX = 'run npm run lead -- --email';

export class Mails {
  constructor(kanban) {
    this.kanban = kanban;
  }

  q(sql) {
    return this.kanban.q(sql);
  }

  read(projectId) {
    return JSON.parse(this.q('SELECT mail FROM project_loops WHERE project_id = ?').get(projectId)?.mail ?? 'null');
  }

  save(projectId, mail) {
    this.q('UPDATE project_loops SET mail = ? WHERE project_id = ?').run(JSON.stringify(mail), projectId);
  }

  // Whether some machine sends this project's updates now.
  isOn(projectId) {
    const mail = this.read(projectId);
    return Boolean(mail && Date.now() - Date.parse(mail.seen_at) < GONE_MS);
  }

  // What the page says about it, or null if nobody set it up.
  status(projectId) {
    if (!this.isOn(projectId)) return null;
    const { at, sent, problem } = this.read(projectId);
    return { at, sent: sent ?? null, problem: problem ? { said: problem.said, since: problem.since, ...(problem.why !== 'away' && { fix: FIX }), next: problem.next } : null };
  }

  // body: {projects, at: "08:00" where the runner is, due: whether that time has come today, account: changes when the login does}.
  // Returns {mails: [{id, project, day, subject, text, html}]}: one for each project at most, about every day since the last one.
  claim(runnerName, input = {}, { token = null, base = '' } = {}) {
    const me = this.kanban.jobs.identity(requireAgent(runnerName), token).key;
    const at = text(input?.at, 'at', { max: 5, required: true });
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(at)) throw new ApiError(400, 'at must be a time of day, like 08:00');
    const account = text(input?.account, 'account', { max: 100 }) || '';
    this.kanban.updates.tick();
    const mails = [];
    for (const key of csv(input?.projects).map((p) => p.toUpperCase()).filter((p) => this.kanban.hasProject(p))) {
      const project = this.kanban.projectRow(key);
      const loop = this.kanban.loopRow(project.id);
      if (!loop || this.kanban.loopConfig(loop).mode !== 'lead') continue;
      const was = this.read(project.id);
      // Days from before it was set up stay on the board.
      const mail = { since: this.kanban.updates.today(), ...was, at, seen_at: now(), account };
      if (was && was.account !== account && mail.problem) mail.problem = { ...mail.problem, next: now() };
      const taken = mail.lease && Date.parse(mail.lease.until) > Date.now();
      const waits = mail.problem && Date.parse(mail.problem.next) > Date.now();
      const days = this.q('SELECT day FROM lead_days WHERE project_id = ? AND data IS NOT NULL AND mailed_at IS NULL AND day >= ? ORDER BY day DESC LIMIT ?').all(project.id, mail.since, LONGEST).map((r) => r.day);
      if (input?.due === true && days.length && !taken && !waits) {
        const [day] = days;
        const from = days.at(-1);
        const update = this.kanban.updates.get(key, day, from < day ? { from } : {});
        mail.lease = { id: crypto.randomUUID(), by: me, day, until: new Date(Date.now() + LEASE_MS).toISOString() };
        mails.push({ id: mail.lease.id, project: key, day, ...mailOf(update, { base }) });
      }
      this.save(project.id, mail);
    }
    return { mails };
  }

  // {sent: true}, or {problem, why}. Trouble holds up nothing: it is tried again, and the page says why.
  report(id, runnerName, input = {}, { token = null } = {}) {
    const me = this.kanban.jobs.identity(requireAgent(runnerName), token).key;
    const row = this.q("SELECT project_id, mail FROM project_loops WHERE json_extract(mail, '$.lease.id') = ?").get(String(id));
    const mail = row && JSON.parse(row.mail);
    if (!mail || mail.lease.by !== me || !this.kanban.access.admits(row.project_id)) throw new ApiError(404, `No email of yours has the id ${id}. It was handed out again since, or is done`);
    const { day } = mail.lease;
    mail.lease = null;
    if (input?.sent === true) {
      Object.assign(mail, { sent: { day, at: now() }, problem: null });
      this.kanban.tx(() => {
        this.q('UPDATE lead_days SET mailed_at = ? WHERE project_id = ? AND day <= ? AND data IS NOT NULL AND mailed_at IS NULL').run(now(), row.project_id, day);
        this.save(row.project_id, mail);
      });
    } else {
      const why = oneOf(input?.why ?? 'away', MAIL_TROUBLE, 'why');
      const said = text(input?.problem, 'problem', { max: 500, required: true });
      const tries = (mail.problem?.tries ?? 0) + 1;
      const again = why === 'login' ? AGAIN_LOGIN_MIN : AGAIN_MIN;
      mail.problem = { why, said, tries, since: mail.problem?.since ?? now(), next: new Date(Date.now() + again[Math.min(tries, again.length) - 1] * MINUTE).toISOString() };
      this.save(row.project_id, mail);
    }
    const { key } = this.q('SELECT key FROM projects WHERE id = ?').get(row.project_id);
    this.kanban.emit('lead.updated', key, null, { actor: runnerName });
    return { project: key, day, ...(mail.problem && { next: mail.problem.next }) };
  }

  // What a person has to do about it: not when the next try may well work.
  needs(projectId) {
    const problem = this.isOn(projectId) && this.read(projectId).problem;
    if (!problem || (problem.why === 'away' && problem.tries < 5)) return null;
    return `The email with this update can't be sent. ${problem.said}. ${problem.why === 'away' ? 'It is tried again every hour' : `To put that right: ${FIX}`}`;
  }
}
