import {
  STATUSES,
  STATUS_NAMES,
  PRIORITIES,
  TYPES,
  MILESTONE_STATUSES,
  SPRINT_STATUSES,
  REVIEW_VERDICTS,
  LOOP_STATUSES,
  LOOP_ROLES,
  CRITERION_OWNERS,
  REQUIRABLE_FIELDS,
  ATTACHMENT_TYPES,
  MAX_ATTACHMENT_BYTES,
  ApiError,
} from './service.js';
import { LOOP_MODES } from './lead.js';
import { MAX_ANSWER_BYTES } from './repo-reads.js';
import { interruption } from './validate.js';
import { pageHtml } from './update-page.js';
import { VERSION } from './version.js';

export function registerApi(router, kanban, { guide, openapi, directorLocked = false, backups = null }) {
  const created = (ctx, value) => {
    ctx.status = 201;
    return value;
  };
  // Who is acting: an "agent" in the body (subagents share one X-Agent), else the X-Agent header.
  const as = (ctx) => (typeof ctx.body.agent === 'string' && ctx.body.agent.trim().slice(0, 64)) || ctx.actor;

  router.get('/api/health', () => ({ ok: true, version: VERSION }));
  // How this request is seen: the board UI uses it to ask for the Director key, or to say the board runs open.
  router.get('/api/auth', (ctx) => ({
    mode: kanban.teams.mode(),
    ...(ctx.caller?.kind === 'person' && { user: { ...ctx.caller.user, teams: kanban.teams.of(ctx.caller.user.id) } }),
    ...(ctx.caller?.kind === 'runner' && { runner: { name: ctx.caller.name, owner: ctx.caller.user.username } }),
    ...(ctx.caller?.kind === 'agent' && { agent: { name: ctx.caller.name, vendor: ctx.caller.vendor, owner: ctx.caller.user.username } }),
    role: ctx.role,
    director_key_required: directorLocked,
    ...(directorLocked && ctx.headers['x-director-key'] && { director_key_accepted: ctx.role === 'director' }),
  }));
  router.get('/api/guide', (ctx) => {
    ctx.type = 'text/markdown; charset=utf-8';
    return guide(ctx.baseUrl);
  });
  router.get('/api/openapi.json', (ctx) => openapi(ctx.baseUrl));
  router.get('/api/meta', () => ({
    statuses: STATUSES,
    status_names: STATUS_NAMES,
    priorities: [...PRIORITIES].reverse(),
    types: TYPES,
    milestone_statuses: MILESTONE_STATUSES,
    sprint_statuses: SPRINT_STATUSES,
    review_verdicts: REVIEW_VERDICTS,
    loop_statuses: LOOP_STATUSES,
    loop_roles: LOOP_ROLES,
    loop_modes: LOOP_MODES,
    criterion_owners: CRITERION_OWNERS,
    requirable_fields: REQUIRABLE_FIELDS,
    attachment_types: ATTACHMENT_TYPES,
    max_attachment_bytes: MAX_ATTACHMENT_BYTES,
  }));

  // The board itself: its backups. The folder is a path on the server, so agents don't get to see it.
  const director = (ctx, what) => {
    if (ctx.role !== 'director') throw new ApiError(403, `Only the Director can ${what}`);
  };
  router.get('/api/board', (ctx) => {
    director(ctx, "see the board's backups");
    return { backups: backups?.status() ?? null };
  });
  router.post('/api/board/backup', async (ctx) => {
    director(ctx, 'back the board up');
    if (!backups) throw new ApiError(409, 'This board keeps nothing on disk, so there is nothing to back up');
    try {
      const { name, at, reason, bytes } = await backups.run('manual');
      return created(ctx, { name, at, reason, bytes });
    } catch (err) {
      throw new ApiError(500, `The backup failed: ${err.message}`);
    }
  });

  // Projects
  router.get('/api/projects', () => kanban.listProjects());
  router.post('/api/projects', (ctx) => created(ctx, kanban.createProject(ctx.body, ctx.actor, { role: ctx.role })));
  router.get('/api/projects/:key', (ctx) => kanban.getProject(ctx.params.key));
  router.patch('/api/projects/:key', (ctx) => kanban.updateProject(ctx.params.key, ctx.body, ctx.actor, { role: ctx.role }));
  router.delete('/api/projects/:key', (ctx) => kanban.deleteProject(ctx.params.key, ctx.actor, { role: ctx.role }));
  router.get('/api/projects/:key/board', (ctx) => kanban.getBoard(ctx.params.key));
  router.get('/api/projects/:key/repo', (ctx) => kanban.repoStatus(ctx.params.key, ctx.query, { role: ctx.role }));
  router.post('/api/projects/:key/glossary/import', (ctx) => kanban.importGlossary(ctx.params.key, ctx.body, ctx.actor, { role: ctx.role }));
  router.get('/api/projects/:key/repo/file', async (ctx) => {
    const content = await kanban.repoFile(ctx.params.key, ctx.query.path);
    ctx.type = 'text/plain; charset=utf-8';
    ctx.responseHeaders = { 'x-content-type-options': 'nosniff' };
    return content;
  });
  router.post('/api/projects/:key/claim-next', (ctx) => kanban.claimNextResponse(ctx.params.key, ctx.body.agent ?? ctx.actor, ctx.body));
  router.post('/api/projects/:key/claim-review', (ctx) =>
    kanban.claimNextReview(ctx.params.key, ctx.body.agent ?? ctx.actor, { role: ctx.role }),
  );
  router.get('/api/projects/:key/review', (ctx) => kanban.getReviewQueue(ctx.params.key));
  router.get('/api/projects/:key/inbox', (ctx) => kanban.getInbox(ctx.params.key, ctx.query));
  router.post('/api/projects/:key/import', (ctx) => kanban.importTasks(ctx.params.key, ctx.body.tasks, as(ctx), { role: ctx.role }));
  router.get('/api/projects/:key/export.md', (ctx) => {
    ctx.type = 'text/markdown; charset=utf-8';
    ctx.responseHeaders = { 'content-disposition': `inline; filename="${ctx.params.key.toUpperCase()}-board.md"` };
    return kanban.exportMarkdown(ctx.params.key);
  });

  // Autonomous project loop
  router.get('/api/projects/:key/loop', (ctx) => kanban.getLoop(ctx.params.key));
  router.post('/api/projects/:key/loop/start', (ctx) => kanban.startLoop(ctx.params.key, ctx.body, as(ctx), { role: ctx.role }));
  router.patch('/api/projects/:key/loop', (ctx) => kanban.updateLoop(ctx.params.key, ctx.body, as(ctx), { role: ctx.role }));
  router.post('/api/projects/:key/loop/next', (ctx) => kanban.nextLoopTurn(ctx.params.key, ctx.body.agent ?? ctx.actor, ctx.body, ctx.signal));
  router.post('/api/projects/:key/loop/release', (ctx) => kanban.releasePlan(ctx.params.key, ctx.body, ctx.actor));
  router.post('/api/projects/:key/loop/resting', (ctx) => kanban.rests.report(ctx.params.key, ctx.body, ctx.actor));
  router.post('/api/projects/:key/loop/team', (ctx) => kanban.leadTeam.sync(ctx.params.key, ctx.body));
  router.post('/api/projects/:key/loop/swap', (ctx) => kanban.swapLoopParticipant(ctx.params.key, ctx.body, as(ctx), { role: ctx.role }));
  router.post('/api/projects/:key/loop/complete', (ctx) => kanban.proposeLoopCompletion(ctx.params.key, ctx.body, as(ctx)));
  router.post('/api/projects/:key/loop/verify', (ctx) =>
    kanban.verifyLoopCompletion(ctx.params.key, ctx.body, as(ctx), { role: ctx.role }),
  );

  // The project lead: its brief, its turns and their answers
  router.get('/api/projects/:key/lead', (ctx) => kanban.lead.get(ctx.params.key));
  router.patch('/api/projects/:key/brief', (ctx) => kanban.lead.updateBrief(ctx.params.key, ctx.body, as(ctx), { role: ctx.role }));
  router.get('/api/projects/:key/rounds', (ctx) => kanban.rounds.list(ctx.params.key));
  router.get('/api/projects/:key/exams', (ctx) => kanban.exams.list(ctx.params.key));
  router.post('/api/projects/:key/exams', (ctx) => {
    const out = kanban.exams.add(ctx.params.key, ctx.body, as(ctx));
    return out.added ? created(ctx, out) : out;
  });
  router.get('/api/projects/:key/bets', (ctx) => kanban.bets.list(ctx.params.key, ctx.query));
  router.get('/api/projects/:key/bets/:id', (ctx) => kanban.bets.get(ctx.params.key, ctx.params.id));
  router.post('/api/projects/:key/bets/:id/delivered', (ctx) => kanban.results.delivered(ctx.params.key, ctx.params.id, ctx.body, as(ctx), { role: ctx.role }));
  router.post('/api/projects/:key/bets/:id/stop', (ctx) => kanban.bets.stop(ctx.params.key, ctx.params.id, ctx.body, as(ctx), { role: ctx.role }));
  router.get('/api/projects/:key/findings', (ctx) => kanban.findings.list(ctx.params.key, ctx.query));
  router.post('/api/projects/:key/findings', (ctx) => {
    const out = kanban.findings.add(ctx.params.key, ctx.body, as(ctx), { role: ctx.role });
    return out.added ? created(ctx, out) : out;
  });
  router.post('/api/projects/:key/findings/history', (ctx) => kanban.history.readNow(ctx.params.key, as(ctx)));
  router.get('/api/projects/:key/findings/:id', (ctx) => kanban.findings.get(ctx.params.key, ctx.params.id));
  router.patch('/api/projects/:key/findings/:id', (ctx) => kanban.findings.update(ctx.params.key, ctx.params.id, ctx.body, as(ctx), { role: ctx.role }));
  router.get('/api/lead/turns/:id/files', (ctx) => kanban.lead.files(ctx.params.id, as(ctx)));
  router.post('/api/lead/turns/:id/answer', (ctx) => kanban.lead.answer(ctx.params.id, ctx.body, as(ctx)));
  router.post('/api/lead/turns/:id/heartbeat', (ctx) => kanban.lead.heartbeat(ctx.params.id, as(ctx)));

  // Runs of the loop, each with a report: as data, or as one page that can be shared as a file. The page
  // shows text agents wrote, so it runs without this origin's privileges and can't make requests.
  router.get('/api/projects/:key/loop/runs', (ctx) => kanban.runs.list(ctx.params.key));
  router.get('/api/projects/:key/loop/runs/:id', (ctx) => kanban.runs.report(ctx.params.key, ctx.params.id));
  router.get('/api/projects/:key/loop/runs/:id/report.html', (ctx) => {
    ctx.type = 'text/html; charset=utf-8';
    ctx.responseHeaders = {
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; sandbox allow-scripts",
      'x-content-type-options': 'nosniff',
      'content-disposition': `${ctx.query.download ? 'attachment' : 'inline'}; filename="${ctx.params.key.toUpperCase()}-loop-report.html"`,
    };
    return kanban.runs.html(ctx.params.key, ctx.params.id);
  });

  // The daily update of a lead: as data, or as one page that makes no requests.
  router.get('/api/projects/:key/updates', (ctx) => kanban.updates.list(ctx.params.key));
  router.get('/api/projects/:key/updates/:day', (ctx) => kanban.updates.get(ctx.params.key, ctx.params.day, { from: ctx.query.from }));
  router.get('/api/projects/:key/updates/:day/page.html', (ctx) => {
    const update = kanban.updates.get(ctx.params.key, ctx.params.day, { from: ctx.query.from });
    ctx.type = 'text/html; charset=utf-8';
    ctx.responseHeaders = {
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox allow-popups allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation",
      'x-content-type-options': 'nosniff',
      'content-disposition': `${ctx.query.download ? 'attachment' : 'inline'}; filename="${update.project}-${update.day}.html"`,
    };
    return pageHtml(update, { base: ctx.baseUrl });
  });

  // Spend, the scoreboard worked out from the activity log, and lessons from reviews
  router.post('/api/projects/:key/usage', (ctx) => created(ctx, kanban.scores.report(ctx.params.key, ctx.body, ctx.actor)));
  router.get('/api/projects/:key/scoreboard', (ctx) => kanban.scores.scoreboard(ctx.params.key, ctx.query));
  router.get('/api/projects/:key/lessons', (ctx) => kanban.lessons.list(ctx.params.key, ctx.query));
  router.post('/api/projects/:key/lessons', (ctx) => created(ctx, kanban.lessons.create(ctx.params.key, ctx.body, as(ctx), { role: ctx.role })));
  router.patch('/api/projects/:key/lessons/:id', (ctx) => kanban.lessons.update(ctx.params.key, ctx.params.id, ctx.body, as(ctx), { role: ctx.role }));

  // The host runner (scripts/runner.js): takes jobs and reports what it saw. Agents can read the status only.
  const runner = (ctx) => {
    if (!ctx.runner) {
      throw new ApiError(403, 'Only the runner may do this: with a runner key (RUNNER_KEY), sign the request with it (see src/runner-auth.js); without one, send X-Role: runner');
    }
    return ctx.runner;
  };
  router.get('/api/projects/:key/runner', (ctx) => kanban.jobs.status(ctx.params.key));
  router.post('/api/runner/claim', async (ctx) => kanban.jobs.claimWithQueue(ctx.actor, ctx.body, { ...runner(ctx), signal: ctx.signal }));
  // The board's questions about code that is on the runner's machine, and the answers (src/runner-reads.js).
  // Two teams can have a runner of the same name, so here one is known by its token if it has one.
  const reader = (ctx) => (runner(ctx), ctx.caller?.key ?? ctx.actor);
  router.post('/api/runner/reads/claim', (ctx) => {
    if (ctx.body?.leaving !== true) kanban.jobs.meet(ctx.actor, ctx.body, runner(ctx));
    return kanban.reads.claim(reader(ctx), ctx.body, { signal: ctx.signal, name: ctx.actor, owner: ctx.caller?.user.username });
  });
  router.post('/api/runner/reads/:id/answer', (ctx) => kanban.reads.answer(ctx.params.id, reader(ctx), ctx.body), { maxBody: MAX_ANSWER_BYTES });
  // What became of pull requests on the git host (src/pull-follow.js). A look can bring a lot of comments.
  router.post('/api/runner/pulls/claim', (ctx) => kanban.pulls.claim(ctx.actor, ctx.body, runner(ctx)));
  router.post('/api/runner/pulls/:id/report', (ctx) => kanban.pulls.report(ctx.params.id, ctx.actor, ctx.body, runner(ctx)), { maxBody: MAX_ANSWER_BYTES });
  // The lead's daily update, for a runner that has a mail account to send it with (src/mails.js).
  router.post('/api/runner/mails/claim', (ctx) => kanban.mails.claim(ctx.actor, ctx.body, { ...runner(ctx), base: ctx.baseUrl }));
  router.post('/api/runner/mails/off', (ctx) => kanban.mails.off(ctx.actor, ctx.body));
  router.post('/api/runner/mails/:id/report', (ctx) => kanban.mails.report(ctx.params.id, ctx.actor, ctx.body, runner(ctx)));
  // What is on the main branch, on its way to the people who use it (src/deliveries.js)
  router.post('/api/runner/deliveries/claim', (ctx) => (runner(ctx), kanban.deliveries.claim(ctx.actor, ctx.body)));
  router.post('/api/runner/deliveries/start', (ctx) => (runner(ctx), kanban.deliveries.start(ctx.actor, ctx.body)));
  router.post('/api/runner/deliveries/:id/report', (ctx) => (runner(ctx), kanban.deliveries.report(ctx.params.id, ctx.actor, ctx.body)));
  router.post('/api/runner/jobs/:id/heartbeat', (ctx) => kanban.jobs.heartbeat(ctx.params.id, ctx.actor, ctx.body, runner(ctx)));
  router.post('/api/runner/jobs/:id/finish', (ctx) => kanban.jobs.finish(ctx.params.id, ctx.actor, ctx.body, runner(ctx)));

  // Milestones
  router.get('/api/projects/:key/milestones', (ctx) => kanban.listMilestones(ctx.params.key, ctx.query));
  router.post('/api/projects/:key/milestones', (ctx) =>
    created(ctx, kanban.createMilestone(ctx.params.key, ctx.body, as(ctx))),
  );
  router.get('/api/milestones/:id', (ctx) => kanban.getMilestone(ctx.params.id));
  router.patch('/api/milestones/:id', (ctx) => kanban.updateMilestone(ctx.params.id, ctx.body, as(ctx)));
  router.delete('/api/milestones/:id', (ctx) => kanban.deleteMilestone(ctx.params.id, as(ctx), { role: ctx.role }));

  // Epics (tasks of type "epic") and sprints
  router.get('/api/projects/:key/epics', (ctx) => kanban.listEpics(ctx.params.key));
  router.post('/api/projects/:key/epics', (ctx) => created(ctx, kanban.createEpic(ctx.params.key, ctx.body, as(ctx), { role: ctx.role })));
  router.get('/api/projects/:key/plan', (ctx) => kanban.getPlan(ctx.params.key));
  router.get('/api/projects/:key/sprints', (ctx) => kanban.listSprints(ctx.params.key, ctx.query));
  router.post('/api/projects/:key/sprints', (ctx) => created(ctx, kanban.createSprint(ctx.params.key, ctx.body, as(ctx))));
  router.get('/api/sprints/:id', (ctx) => kanban.getSprint(ctx.params.id));
  router.patch('/api/sprints/:id', (ctx) => kanban.updateSprint(ctx.params.id, ctx.body, as(ctx)));
  router.delete('/api/sprints/:id', (ctx) => kanban.deleteSprint(ctx.params.id, as(ctx), { role: ctx.role }));

  // Tasks
  router.get('/api/tasks', (ctx) => kanban.listTasks(ctx.query));
  router.post('/api/tasks', (ctx) => created(ctx, kanban.createTask(ctx.body, as(ctx), { role: ctx.role })));
  router.post('/api/tasks/bulk', (ctx) => {
    if (!Array.isArray(ctx.body.tasks)) throw new ApiError(400, 'Body must be {"tasks": [...]}');
    return created(ctx, kanban.createTasks(ctx.body.tasks, as(ctx), { role: ctx.role }));
  });
  router.get('/api/tasks/:ref', (ctx) => kanban.getTask(ctx.params.ref));
  router.get('/api/tasks/:ref/diff', (ctx) => kanban.taskDiff(ctx.params.ref));
  router.patch('/api/tasks/:ref', (ctx) => kanban.updateTask(ctx.params.ref, ctx.body, as(ctx), { role: ctx.role }));
  router.delete('/api/tasks/:ref', (ctx) => kanban.deleteTask(ctx.params.ref, as(ctx), { role: ctx.role }));
  router.post('/api/tasks/:ref/move', (ctx) => kanban.moveTask(ctx.params.ref, ctx.body, as(ctx), { role: ctx.role }));
  router.post('/api/tasks/:ref/claim', (ctx) =>
    kanban.claimTask(ctx.params.ref, ctx.body.agent ?? ctx.actor, { force: ctx.body.force === true, role: ctx.role }),
  );
  router.post('/api/tasks/:ref/claim-review', (ctx) =>
    kanban.claimReview(ctx.params.ref, ctx.body.agent ?? ctx.actor, { force: ctx.body.force === true, role: ctx.role }),
  );
  router.post('/api/tasks/:ref/release', (ctx) =>
    kanban.releaseTask(ctx.params.ref, ctx.body.agent ?? ctx.actor, {
      status: ctx.body.status,
      force: ctx.body.force === true,
      checkpoint: ctx.body.checkpoint,
      interrupted: interruption(ctx.body),
      role: ctx.role,
    }),
  );
  router.post('/api/tasks/:ref/heartbeat', (ctx) =>
    kanban.heartbeat(ctx.params.ref, ctx.body.agent ?? ctx.actor, { minutes: ctx.body.minutes, by_program: ctx.body.by_program }),
  );
  router.post('/api/tasks/:ref/criteria', (ctx) => kanban.checkCriteria(ctx.params.ref, ctx.body, as(ctx), { role: ctx.role }));
  router.post('/api/tasks/:ref/criteria/extract', (ctx) => kanban.extractCriteria(ctx.params.ref, as(ctx), { role: ctx.role }));
  router.post('/api/tasks/:ref/context/recheck', (ctx) => kanban.recheckContext(ctx.params.ref, ctx.body, as(ctx), { role: ctx.role }));
  router.post('/api/tasks/:ref/prerequisites', (ctx) =>
    kanban.checkPrerequisites(ctx.params.ref, ctx.body, as(ctx), { role: ctx.role }),
  );
  router.post('/api/tasks/:ref/submit', (ctx) => kanban.submitForReview(ctx.params.ref, ctx.body, as(ctx), { role: ctx.role }));
  router.post('/api/tasks/:ref/pull-request/retry', (ctx) => kanban.retryPullRequest(ctx.params.ref, as(ctx), { role: ctx.role }));
  router.post('/api/tasks/:ref/review', (ctx) => kanban.reviewTask(ctx.params.ref, ctx.body, as(ctx), { role: ctx.role }));
  router.get('/api/tasks/:ref/comments', (ctx) => kanban.listComments(ctx.params.ref));
  router.post('/api/tasks/:ref/comments', (ctx) => created(ctx, kanban.addComment(ctx.params.ref, ctx.body, as(ctx))));

  // Questions for the Director, and the Decisions that come out of them
  router.get('/api/tasks/:ref/questions', (ctx) => kanban.questionsFor(kanban.taskRow(ctx.params.ref).id));
  router.post('/api/tasks/:ref/questions', (ctx) => created(ctx, kanban.askDirector(ctx.params.ref, ctx.body, as(ctx))));
  router.get('/api/projects/:key/questions', (ctx) => kanban.listQuestions(ctx.params.key, ctx.query));
  router.post('/api/questions/:id/answer', (ctx) => kanban.answerQuestion(ctx.params.id, ctx.body, as(ctx), { role: ctx.role }));
  router.get('/api/projects/:key/decisions', (ctx) => kanban.listDecisions(ctx.params.key, ctx.query));
  router.post('/api/projects/:key/decisions', (ctx) =>
    created(ctx, kanban.createDecision(ctx.params.key, ctx.body, as(ctx), { role: ctx.role })),
  );
  router.get('/api/projects/:key/decisions/:id', (ctx) => kanban.getDecision(ctx.params.key, ctx.params.id));

  // Attachments: upload the raw file as the body, with its Content-Type and ?filename=
  router.get('/api/tasks/:ref/attachments', (ctx) => kanban.attachmentsFor(kanban.taskRow(ctx.params.ref).id));
  router.post(
    '/api/tasks/:ref/attachments',
    (ctx) =>
      created(
        ctx,
        kanban.addAttachment(
          ctx.params.ref,
          { filename: ctx.query.filename ?? ctx.headers['x-filename'], mime: ctx.headers['content-type'], data: ctx.raw },
          ctx.actor,
        ),
      ),
    { raw: true },
  );
  router.get('/api/attachments/:id', (ctx) => {
    const file = kanban.getAttachment(ctx.params.id);
    ctx.type = file.mime;
    ctx.responseHeaders = {
      'content-length': file.size,
      'content-disposition': `inline; filename="${encodeURIComponent(file.filename)}"`,
      'cache-control': 'private, max-age=31536000, immutable',
      // Whoever signs in next in this browser may not be allowed to see what it kept.
      vary: 'Cookie, Authorization',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; img-src 'self'; media-src 'self'; sandbox",
    };
    return file.data;
  });
  router.delete('/api/attachments/:id', (ctx) => kanban.deleteAttachment(ctx.params.id, as(ctx), { role: ctx.role }));

  // Activity
  router.get('/api/activity', (ctx) => kanban.listActivity(ctx.query));
}
