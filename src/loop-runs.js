// A record of each loop run, from start to finish (pauses included), and the report made from it: what was
// built, the proof behind it, what it cost, where the agents disagreed, and a replay of the board.
import { gitHost } from './pull-request.js';
import { ApiError, now } from './validate.js';

const TIMELINE_MAX = 5000;
const COLUMNS = ['backlog', 'todo', 'in_progress', 'review', 'done'];
const COLUMN_NAMES = { backlog: 'Backlog', todo: 'To Do', in_progress: 'In Progress', review: 'Review', done: 'Done' };

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const clip = (s, max) => (String(s ?? '').length > max ? `${String(s).slice(0, max - 1)}…` : String(s ?? ''));
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function duration(ms) {
  const m = Math.round(ms / 60000);
  if (m < 1) return `${Math.max(0, Math.round(ms / 1000))} s`;
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

export class LoopRuns {
  constructor(kanban) {
    this.kanban = kanban;
  }

  q(sql) {
    return this.kanban.q(sql);
  }

  lastActivity(projectId) {
    return this.q('SELECT MAX(id) AS id FROM activity WHERE project_id = ?').get(projectId).id ?? 0;
  }

  // Keeps the clock and the run record in step with the loop's status. Call in the tx that changed it.
  // Time only counts while the loop is running, so a night spent paused doesn't use up max_minutes.
  sync(projectId, { restart = false } = {}) {
    const loop = this.q('SELECT * FROM project_loops WHERE project_id = ?').get(projectId);
    if (!loop) return;
    const ts = now();
    const running = loop.status === 'running';
    let activeMs = restart ? 0 : loop.active_ms;
    if (!restart && loop.resumed_at && !running) activeMs += Date.parse(ts) - Date.parse(loop.resumed_at);
    const resumedAt = running ? ((!restart && loop.resumed_at) || ts) : null;
    let runId = loop.run_id;
    if (running && (restart || !runId)) {
      if (runId) this.close(runId, projectId, 'stopped', 'Restarted.', loop.active_ms);
      const { lastInsertRowid } = this.q(
        'INSERT INTO loop_runs (project_id, goal, participants, first_activity_id, started_at) VALUES (?, ?, ?, ?, ?)',
      ).run(projectId, loop.goal, loop.participants, this.lastActivity(projectId), loop.started_at ?? ts);
      runId = Number(lastInsertRowid);
    }
    this.q('UPDATE project_loops SET active_ms = ?, resumed_at = ?, run_id = ? WHERE project_id = ?').run(activeMs, resumedAt, runId, projectId);
    if (!runId) return;
    this.q('UPDATE loop_runs SET goal = ?, participants = ?, status = ?, stop_reason = ?, iteration = ?, active_ms = ?, ended_at = NULL, last_activity_id = NULL WHERE id = ?').run(
      loop.goal,
      loop.participants,
      loop.status,
      loop.stop_reason,
      loop.iteration,
      activeMs,
      runId,
    );
    if (['completed', 'stopped', 'idle'].includes(loop.status)) this.close(runId, projectId, loop.status === 'idle' ? 'stopped' : loop.status, loop.stop_reason, activeMs);
  }

  close(runId, projectId, status, reason, activeMs) {
    this.q('UPDATE loop_runs SET status = ?, stop_reason = ?, active_ms = ?, ended_at = ?, last_activity_id = ? WHERE id = ? AND ended_at IS NULL').run(
      status,
      reason,
      activeMs,
      now(),
      this.lastActivity(projectId),
      runId,
    );
  }

  // How long the loop has been running, pauses left out.
  activeMs(loop) {
    return loop.active_ms + (loop.status === 'running' && loop.resumed_at ? Date.now() - Date.parse(loop.resumed_at) : 0);
  }

  format(row, projectKey) {
    return {
      id: row.id,
      project: projectKey,
      goal: row.goal,
      participants: JSON.parse(row.participants),
      status: row.status,
      stop_reason: row.stop_reason,
      iteration: row.iteration,
      active_ms: row.active_ms,
      started_at: row.started_at,
      ended_at: row.ended_at,
      report_url: `/api/projects/${projectKey}/loop/runs/${row.id}/report.html`,
    };
  }

  list(projectKey) {
    const project = this.kanban.projectRow(projectKey);
    return this.q('SELECT * FROM loop_runs WHERE project_id = ? ORDER BY id DESC LIMIT 50').all(project.id).map((r) => this.format(this.live(r), project.key));
  }

  // A run still going takes its numbers from the loop.
  live(row) {
    if (row.ended_at) return row;
    const loop = this.q('SELECT * FROM project_loops WHERE project_id = ? AND run_id = ?').get(row.project_id, row.id);
    return loop ? { ...row, status: loop.status, iteration: loop.iteration, active_ms: this.activeMs(loop), stop_reason: loop.stop_reason } : row;
  }

  // Everything the report shows, as data. id may be "latest".
  report(projectKey, id = 'latest') {
    const project = this.kanban.projectRow(projectKey);
    const found =
      id === 'latest'
        ? this.q('SELECT * FROM loop_runs WHERE project_id = ? ORDER BY id DESC LIMIT 1').get(project.id)
        : this.q('SELECT * FROM loop_runs WHERE project_id = ? AND id = ?').get(project.id, Number(id));
    if (!found) throw new ApiError(404, id === 'latest' ? `${project.key} has no loop runs yet` : `Loop run not found: ${id}`);
    const run = this.live(found);
    const last = run.last_activity_id ?? this.lastActivity(project.id);
    const events = this.q('SELECT * FROM activity WHERE project_id = ? AND id > ? AND id <= ? ORDER BY id LIMIT ?')
      .all(project.id, run.first_activity_id, last, TIMELINE_MAX)
      .map((e) => ({ ...e, detail: JSON.parse(e.detail) }));

    const touched = [...new Set(events.filter((e) => e.task_id).map((e) => e.task_id))];
    const tasks = touched.map((t) => this.kanban.taskRow(t)).filter((t) => t.type !== 'epic');
    const byTask = Map.groupBy ? Map.groupBy(events, (e) => e.task_id) : events.reduce((m, e) => m.set(e.task_id, [...(m.get(e.task_id) ?? []), e]), new Map());
    const describe = (t) => {
      const handoff = t.handoff ? JSON.parse(t.handoff) : null;
      const mine = byTask.get(t.id) ?? [];
      const spent = this.kanban.scores.spent('task_id = ? AND created_at >= ? AND created_at <= ?', t.id, run.started_at, run.ended_at ?? now());
      return {
        key: `${project.key}-${t.number}`,
        title: t.title,
        type: t.type,
        status: t.status,
        shelved: t.shelved === 1,
        built_by: handoff?.submitted_by ?? t.assignee ?? null,
        reviewed_by: mine.findLast?.((e) => e.action === 'reviewed' && e.detail.verdict === 'accepted')?.actor ?? handoff?.merged?.accepted_by ?? null,
        rounds: mine.filter((e) => e.action === 'submitted').length,
        summary: handoff?.summary ? clip(handoff.summary.split(/\n\s*\n/)[0], 400) : null,
        untested: handoff?.untested ? clip(handoff.untested, 400) : null,
        commit: handoff?.merged?.sha ?? handoff?.commit_sha ?? handoff?.commit ?? null,
        merged: Boolean(handoff?.merged),
        pull_request: this.kanban.jobs.pullOf(t.id),
        // Merged by a person on the git host proves nothing about the checks.
        proof: (handoff?.merged?.via ? null : handoff?.merged) ?? handoff?.proof ?? null,
        claimed_checks: (handoff?.checks ?? []).filter((c) => !c.verified).map(({ name, passed }) => ({ name, passed })),
        criteria: JSON.parse(t.criteria).map((c) => ({ text: c.text, done: c.done === true, evidence: c.evidence ?? null })),
        tokens: spent.tokens,
        cost_usd: spent.cost_usd,
      };
    };
    const done = tasks.filter((t) => t.status === 'done' && (byTask.get(t.id) ?? []).some((e) => ['reviewed', 'merged', 'moved', 'updated'].includes(e.action)));
    const doneIds = new Set(done.map((t) => t.id));
    const key = (e) => e.task_key;
    const disagreements = events.flatMap((e) => {
      const base = { task: key(e), at: e.created_at, by: e.actor };
      if (e.action === 'reviewed' && e.detail.verdict !== 'accepted') return [{ ...base, kind: 'review', text: clip(e.detail.feedback, 600), round: e.detail.round }];
      if (e.action === 'verify_failed') {
        return [{ ...base, kind: e.detail.claimed_passed?.length ? 'false_claim' : 'checks', text: `${(e.detail.failed ?? []).join(', ') || 'Checks'} failed${e.detail.claimed_passed?.length ? ', though the agent had reported them as passed' : ''}.` }];
      }
      if (e.action === 'merge_failed' && e.detail.not_pushed) return [{ ...base, kind: 'push', text: clip(e.detail.message, 600) }];
      if (e.action === 'merge_failed') {
        return [{ ...base, kind: 'merge', text: e.detail.conflicts?.length ? `Conflicts in ${e.detail.conflicts.join(', ')}.` : `${(e.detail.failed ?? []).join(', ') || 'The merge'} failed on top of the base branch.` }];
      }
      if (['pull_request_changes', 'pull_request_closed'].includes(e.action) && e.detail.changes) {
        const { label, pull } = gitHost(e.detail.host);
        return [{ ...base, kind: 'host', text: `${e.action === 'pull_request_closed' ? `${e.detail.by ?? 'Somebody'} closed` : 'Somebody asked for changes on'} ${pull} ${e.detail.number} on ${label}.` }];
      }
      if (e.action === 'loop_completion_rejected') return [{ ...base, kind: 'completion', text: clip(e.detail.feedback, 600) }];
      return [];
    });
    const spent = this.kanban.scores.spent('project_id = ? AND created_at >= ? AND created_at <= ?', project.id, run.started_at, run.ended_at ?? now());
    return {
      run: this.format(run, project.key),
      project: { key: project.key, name: project.name },
      totals: {
        done: done.length,
        proven: done.filter((t) => JSON.parse(t.handoff ?? '{}').proof || (({ merged }) => merged && !merged.via)(JSON.parse(t.handoff ?? '{}'))).length,
        open: tasks.filter((t) => !doneIds.has(t.id) && t.status !== 'done').length,
        shelved: tasks.filter((t) => t.shelved === 1).length,
        returned: disagreements.filter((d) => d.kind !== 'completion').length,
        false_claims: disagreements.filter((d) => d.kind === 'false_claim').length,
        ...spent,
      },
      built: done.map(describe),
      unfinished: tasks.filter((t) => t.status !== 'done').map(describe),
      disagreements,
      agents: this.kanban.scores.scoreboard(project.key, { since: run.started_at }).agents.map(({ by_type: _, ...a }) => a),
      lessons: events.filter((e) => e.action === 'lesson_learned').map((e) => ({ id: e.detail.id, text: e.detail.text })),
      timeline: this.timeline(events, touched),
    };
  }

  // The board's moves in order, for the replay: where each task started, then every change of column.
  timeline(events, touched) {
    const start = {};
    const moves = [];
    const titles = {};
    for (const id of touched) {
      const t = this.kanban.taskRow(id);
      if (t.type === 'epic') continue;
      titles[`${t.project_key}-${t.number}`] = clip(t.title, 90);
    }
    const at = {};
    for (const e of events) {
      const k = e.task_key;
      if (!k || !titles[k]) continue;
      let to = null;
      if (e.action === 'created') to = e.detail.status ?? 'backlog';
      else if (e.detail.changes?.status) {
        const [from, next] = e.detail.changes.status;
        if (!(k in at) && !(k in start)) start[k] = at[k] = from;
        to = next;
      }
      const note = { submitted: 'submitted', reviewed: e.detail.verdict === 'accepted' ? 'accepted' : 'sent back', verify_failed: 'failed the runner', verified: 'verified by the runner', merged: 'merged', merge_failed: e.detail.not_pushed ? 'couldn’t be pushed' : 'failed to merge', pull_request_changes: 'sent back', pull_request_closed: 'closed on the git host' }[e.action];
      if (to === null && !note) continue;
      if (to !== null) at[k] = to;
      moves.push({ at: e.created_at, task: k, by: e.actor, ...(to !== null && { to }), what: note ?? (e.action === 'created' ? 'created' : e.action) });
    }
    return { titles, start, moves };
  }

  // The report as one self-contained page: no requests, no links back to the board, safe to share as a file.
  html(projectKey, id) {
    const r = this.report(projectKey, id);
    const money = (n) => (n ? `$${n.toFixed(n < 1 ? 3 : 2)}` : '—');
    const count = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));
    const pct = (n) => (n === null || n === undefined ? '—' : `${Math.round(n * 100)}%`);
    const { run, totals } = r;
    const proofLine = (t) => {
      if (t.proof?.checks?.length) return `<span class="ok">Proven</span> ${t.proof.checks.map((c) => esc(c.name)).join(', ')} passed on <code>${esc(String(t.proof.commit ?? t.commit).slice(0, 10))}</code>${t.proof.owner ? ` on ${esc(t.proof.machine)}, ${esc(t.proof.owner)}'s machine` : t.proof.signed ? ' · signed' : ''}`;
      if (t.proof) return `<span class="ok">Merged</span> <code>${esc(String(t.commit).slice(0, 10))}</code>, no required checks`;
      if (t.claimed_checks.length) return `<span class="warn">Claimed</span> ${t.claimed_checks.map((c) => `${esc(c.name)} ${c.passed ? 'passed' : 'failed'}`).join(', ')}, reported by the agent`;
      return '<span class="warn">Unproven</span> no checks ran';
    };
    const pullLine = (p) => `<a href="${esc(p.url)}">${esc(gitHost(p.host).label)} ${esc(gitHost(p.host).pull)} ${p.number}</a>, ${p.state}${p.checks?.state === 'failed' ? ` · <span class="warn">${esc(p.checks.failed.map((c) => c.name).join(', '))} failed there</span>` : ''}`;
    const taskHtml = (t) => `<article><h3><code>${esc(t.key)}</code> ${esc(t.title)}</h3>
      ${t.summary ? `<p>${esc(t.summary)}</p>` : ''}
      ${t.untested ? `<p class="meta"><strong>Not tested:</strong> ${esc(t.untested)}</p>` : ''}
      <p class="meta">${proofLine(t)}</p>
      ${t.pull_request ? `<p class="meta">${pullLine(t.pull_request)}${t.merged ? ` as <code>${esc(String(t.commit).slice(0, 10))}</code>` : ''}</p>` : ''}
      <p class="meta">Built by ${esc(t.built_by ?? 'nobody yet')}${t.reviewed_by ? `, accepted by ${esc(t.reviewed_by)}` : ''} · ${plural(t.rounds, 'submission')}${t.tokens ? ` · ${count(t.tokens)} tokens` : ''}${t.cost_usd ? ` · ${money(t.cost_usd)}` : ''}</p>
      ${t.criteria.length ? `<details><summary>${t.criteria.filter((c) => c.done).length} of ${plural(t.criteria.length, 'criterion').replace('criterions', 'criteria')} met</summary><ul>${t.criteria.map((c) => `<li>${c.done ? '✓' : '○'} ${esc(c.text)}${c.evidence ? ` <span class="meta">${esc(clip(c.evidence, 200))}</span>` : ''}</li>`).join('')}</ul></details>` : ''}</article>`;
    const kinds = { review: 'Sent back in review', false_claim: 'Claimed a pass that failed', checks: 'Failed the runner', merge: 'Failed to merge', push: 'Couldn’t be pushed', host: 'Sent back on the git host', completion: 'Completion rejected' };
    const stat = (value, label) => `<div><b>${esc(value)}</b><span>${esc(label)}</span></div>`;
    // "<" is escaped so no title or name in the data can close the script element.
    const data = JSON.stringify(r.timeline).replace(/</g, '\\u003c').replace(/\u2028|\u2029/g, ' ');
    return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(r.project.name)}: loop run ${run.id}</title>
<style>
:root{color-scheme:light dark;--bg:#fbfbfa;--panel:#fff;--ink:#1d1f23;--soft:#5e636e;--line:#dfe1e6;--ok:#1a7f4b;--warn:#9a5b00;--mark:#3557c9}
@media (prefers-color-scheme:dark){:root{--bg:#141517;--panel:#1c1e21;--ink:#e8e9ec;--soft:#a0a5b0;--line:#33363c;--ok:#5cc98d;--warn:#e0a54a;--mark:#8ea6ff}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.55 system-ui,sans-serif}
main{max-width:60rem;margin:0 auto;padding:2.5rem 1.25rem 4rem}h1{font-size:1.9rem;line-height:1.2;margin:0 0 .5rem;text-wrap:balance}
h2{font-size:1.2rem;margin:2.75rem 0 .75rem}h3{font-size:1rem;margin:0 0 .3rem}p{margin:.3rem 0;overflow-wrap:anywhere}
code{font:.88em ui-monospace,monospace}.meta{color:var(--soft);font-size:.9rem}.ok{color:var(--ok);font-weight:600}.warn{color:var(--warn);font-weight:600}
.goal{max-width:46rem;white-space:pre-wrap}.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(8rem,1fr));gap:1px;background:var(--line);border:1px solid var(--line);margin-top:1.5rem}
.stats div{background:var(--panel);padding:.8rem 1rem}.stats b{display:block;font-size:1.35rem;font-variant-numeric:tabular-nums}.stats span{color:var(--soft);font-size:.85rem}
article{border-top:1px solid var(--line);padding:1rem 0}details ul{padding-left:1.1rem;margin:.4rem 0}summary{cursor:pointer;color:var(--soft);font-size:.9rem}
.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums;font-size:.92rem}th,td{text-align:right;padding:.45rem .7rem;border-bottom:1px solid var(--line);white-space:nowrap}th:first-child,td:first-child{text-align:left}th{color:var(--soft);font-weight:500}
.board{display:grid;grid-template-columns:repeat(5,minmax(8.5rem,1fr));gap:.6rem;min-width:46rem}.col{background:var(--panel);border:1px solid var(--line);padding:.6rem;min-height:9rem}.col h4{margin:0 0 .5rem;font-size:.85rem;color:var(--soft);font-weight:500}
.chip{border:1px solid var(--line);padding:.35rem .5rem;margin-bottom:.35rem;font-size:.8rem;line-height:1.35;overflow-wrap:anywhere}.chip.now{border-color:var(--mark);outline:1px solid var(--mark)}
.controls{display:flex;gap:.75rem;align-items:center;margin-bottom:.75rem}input[type=range]{flex:1;min-width:0;accent-color:var(--mark)}button{font:inherit;color:inherit;background:var(--panel);border:1px solid var(--line);padding:.35rem .9rem;cursor:pointer}button:focus-visible,input:focus-visible,summary:focus-visible{outline:2px solid var(--mark);outline-offset:2px}
</style></head><body><main>
<h1>${esc(r.project.name)}: ${run.status === 'completed' ? 'finished' : esc(run.status)} after ${esc(duration(run.active_ms))}</h1>
<p class="meta">Loop run ${run.id} · started ${esc(run.started_at.slice(0, 16).replace('T', ' '))} UTC · ${plural(run.iteration, 'turn')} · ${esc(run.participants.map((p) => p.agent).join(', ') || 'any agent')}</p>
${run.goal ? `<p class="goal">${esc(clip(run.goal, 3000))}</p>` : ''}
${run.stop_reason ? `<p class="meta">Ended with: ${esc(clip(run.stop_reason, 600))}</p>` : ''}
<div class="stats">${stat(totals.done, 'tasks done')}${stat(`${totals.proven} of ${totals.done}`, 'proven by the runner')}${stat(totals.returned, 'sent back')}${stat(totals.false_claims, 'false claims caught')}${totals.shelved ? stat(totals.shelved, 'shelved') : ''}${stat(totals.tokens ? count(totals.tokens) : '—', 'tokens reported')}${stat(money(totals.cost_usd), 'cost reported')}</div>
<h2>Replay</h2>
${r.timeline.moves.length ? '<div class="controls"><button type="button" id="play">Play</button><input type="range" id="at" min="0" value="0" aria-label="Position in the run"></div><p class="meta" id="now" aria-live="polite"></p><div class="scroll"><div class="board" id="board"></div></div>' : '<p class="meta">Nothing moved during this run.</p>'}
<h2>What was built</h2>
${r.built.map(taskHtml).join('') || '<p class="meta">No task was finished in this run.</p>'}
${r.unfinished.length ? `<h2>Not finished</h2>${r.unfinished.map((t) => `<article><h3><code>${esc(t.key)}</code> ${esc(t.title)}</h3><p class="meta">${t.shelved ? 'Shelved after repeated failures' : esc(COLUMN_NAMES[t.status])}</p></article>`).join('')}` : ''}
<h2>Where they disagreed</h2>
${r.disagreements.map((d) => `<article><h3>${esc(kinds[d.kind])}${d.task ? ` · <code>${esc(d.task)}</code>` : ''}</h3><p>${esc(d.text)}</p><p class="meta">${esc(d.by)} · ${esc(d.at.slice(0, 16).replace('T', ' '))} UTC</p></article>`).join('') || '<p class="meta">Every submission was accepted the first time.</p>'}
${r.agents.length ? `<h2>How each agent did</h2><div class="scroll"><table><thead><tr><th>Agent</th><th>Accepted</th><th>First try</th><th>Runner returns</th><th>Review returns</th><th>Reviews</th><th>Tokens</th><th>Cost</th></tr></thead><tbody>${r.agents
      .map((a) => `<tr><td>${esc(a.agent)}${a.provider ? ` <span class="meta">${esc(a.provider)}</span>` : ''}</td><td>${a.accepted}</td><td>${pct(a.first_pass_rate)}</td><td>${a.returned_by_runner}</td><td>${a.returned_by_review}</td><td>${a.reviews}</td><td>${a.tokens ? count(a.tokens) : '—'}</td><td>${money(a.cost_usd)}</td></tr>`)
      .join('')}</tbody></table></div>` : ''}
${r.lessons.length ? `<h2>What it learned</h2><ul>${r.lessons.map((l) => `<li>${esc(l.text)}</li>`).join('')}</ul>` : ''}
</main>
<script>
const T=${data};const C=${JSON.stringify(COLUMNS)};const N=${JSON.stringify(COLUMN_NAMES)};
const board=document.getElementById('board');if(board){const range=document.getElementById('at'),label=document.getElementById('now'),play=document.getElementById('play');
range.max=T.moves.length;let timer=null;
const draw=()=>{const n=Number(range.value),where={...T.start};for(const m of T.moves.slice(0,n))if(m.to)where[m.task]=m.to;const last=T.moves[n-1];
board.replaceChildren(...C.map(c=>{const col=document.createElement('div');col.className='col';const keys=Object.keys(where).filter(k=>where[k]===c);const h=document.createElement('h4');h.textContent=N[c]+' '+keys.length;col.append(h,...keys.map(k=>{const d=document.createElement('div');d.className='chip'+(last&&last.task===k?' now':'');d.textContent=k+' '+(T.titles[k]||'');return d}));return col}));
label.textContent=last?new Date(last.at).toLocaleString()+' · '+last.by+' · '+last.task+' '+last.what.replaceAll('_',' '):'Before the run'};
const stop=()=>{clearInterval(timer);timer=null;play.textContent='Play'};
play.onclick=()=>{if(timer)return stop();if(range.value===range.max)range.value=0;play.textContent='Pause';const step=Math.max(60,Math.min(700,20000/T.moves.length));timer=setInterval(()=>{range.value=Number(range.value)+1;draw();if(range.value===range.max)stop()},step)};
range.oninput=()=>{stop();draw()};range.value=range.max;draw()}
</script></body></html>`;
  }
}
