// Whether a bet helped (KB-99): when users have it, who checks it, what the check gets and says, and what follows from that. The design is
// section 7 of docs/design/lead.md. Without this, a lead only gets better at being busy.
import { randomInt } from 'node:crypto';
import { betRef } from './bets.js';
import { findingRef, line } from './findings.js';
import { Looks } from './looks.js';
import { ReadRefused, RepoUnavailable, inTurns } from './repo-reads.js';
import { clock } from './rests.js';
import { roundsOf } from './rounds.js';
import { ApiError, agentName, cutIn, noCause, now, prose, requireAgent, text } from './validate.js';

export const RESULTS = ['helped', 'not_enough', 'no_help', 'cant_tell'];
const DAY_MS = 24 * 60 * 60_000;
// A bet that users still don't have after this long ends without a result.
const MAX_WAIT_DAYS = 90;
// An agent that asked for a turn within this time counts as here. The check waits for one that built nothing for no longer.
const HERE_MS = DAY_MS;
const MAX_FAILURES = 3;
// How long after a try that failed the next one waits. What was missing, such as a git host that was away or a clone that is behind, may be there by then.
const TRY_AGAIN_MS = [10 * 60_000, 60 * 60_000];
// Against a broken answer only.
const MAX_SIDE_EFFECTS = 50;
const MAX_ALSO = 30;
const MAX_SENT = 100;
// Fewer results than this say nothing about a kind of evidence.
export const MIN_RESULTS = 5;
const TAGS_EVERY_MS = 10 * 60_000;
const HISTORY_DAYS = 30;

const object = (value) => (value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {});
const array = (value) => (Array.isArray(value) ? value : []);
const plural = (n, one) => `${n} ${n === 1 ? one : `${one}s`}`;
const word = (value) => String(value ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
const day = (at) => String(at).slice(0, 10);
const stop = (words) => (/[.!?…]$/.test(words) ? words : `${words}.`);
const SAYS = { helped: 'It helped', not_enough: "It helped, but not enough", no_help: "It didn't help", cant_tell: "Nobody can tell whether it helped" };

const SIDE_EFFECTS = (place) => [{ title: 'One sentence that somebody could prove wrong', claim: 'What you saw', affects: 'Which users, in what situation', ...place, quote: 'What it printed, or what stands there' }];
const ELSE =
  'Then the open question: what else changed for users, better or worse? A measure only sees what it was made to see, so look beyond it: other commands and screens, wrong input, speed, the docs. ' +
  'Say in what_else what you looked at and what you found, also if that is nothing. Name each side effect that users would notice under side_effects; it becomes a finding, and another agent checks it. ';

const hasBefore = ({ versions }) => Boolean(versions?.some((v) => v.folder === 'before'));
const isSha = (value) => /^[0-9a-f]{7,64}$/i.test(value ?? '');
const same = (a, b) => line(a, 1000).toLowerCase() === line(b, 1000).toLowerCase();

const byTime = (a, b) => Date.parse(a.at) - Date.parse(b.at);
// Where the work of a finished task is, from its handoff: {commit, work, there, at, by, proven, onHost, before, before_at}. work: the commit that was
// accepted. there: it was on the base branch already when the runner came to merge it. What the runner names then is the tip of that branch, which
// can be anybody's. Only the runner's word counts for before. The commit under a merged one won't do: after a rebase it has the first part of the work.
function landing({ handoff, done_at: done }) {
  const { merged, pull_request: pull, commit_sha: sha, commit, submitted_by: by } = JSON.parse(handoff ?? '{}');
  const at = merged?.at ?? done;
  const work = sha ?? commit ?? null;
  const onHost = merged?.via === 'pull_request';
  const there = Boolean(merged) && !onHost && merged.base_sha === merged.sha;
  // What was there already: nobody knows since when.
  const known = onHost ? { sha: merged.base_sha ?? pull?.base_sha, at: merged.based_at ?? pull?.at } : there ? null : { sha: merged?.base_sha, at };
  return { commit: (there ? null : merged?.sha) ?? work, work, there, at, by, proven: Boolean(merged), onHost, ...(known?.sha && { before: known.sha, before_at: known.at ?? at }) };
}

// The lead turns that check a bet, as KINDS in lead.js has them.
export const RESULT_TURNS = {
  check_result: {
    role: 'review',
    doing: () => 'checking whether a bet helped',
    needs: ({ measured_in: where }) => (where === 'history' ? 'read' : 'run'),
    folder: ({ measured_in: where }) => (where === 'history' ? ['code', 'history'] : ['versions']),
    versions: ({ versions }) => versions,
    question: ({ ref }) => `Did ${ref} help the people it was built for?`,
    guidance: ({ measured_in: where, versions, experiment, counted }) => {
      const both = hasBefore({ versions });
      return (
        'What was to be measured, and what it was before, was written down before anything was built. Repeat exactly that, and don\'t replace it with a measure that gives a nicer answer. ' +
        (where === 'history'
          ? `${counted ? 'The board counted it by the same rule before and after: see "counted". It writes both numbers down itself, so leave "before" and "after" out. ' : 'Do what "measure" says in the folder board-history/ (read board-history/README.md first), once for the time in "periods.before" and once for the time in "periods.after". '}The two periods can differ in length and in how much was done, so compare shares, not only numbers. `
          : `${both ? 'The folder before/ has the version without it, and after/ the version that users have now. Do what "measure" says in both, in the same way' : 'The version without it is not there, so compare with "starting_point". Nobody can measure that again, so it stands: leave "before" out. The version that users have now is in after/. Do what "measure" says there'}. "also_changed" lists what else was finished in between: don't count its effect as this bet's. ${where === 'trial' ? 'The measure is a task of a user: do it as they would, and say where it was slow or confusing. ' : ''}`) +
        'helped: what was expected happened, at least for the most part. not_enough: it moved the right way, but by less than expected, and one small follow-up could change that; say which in follow_up. no_help: nothing changed for users, or it got worse. cant_tell: the measure could not be repeated, or shows too little to say. An honest cant_tell is worth more than a guess. ' +
        `${experiment ? 'It was an experiment: say in outcome which of its outcomes came true, by number. ' : ''}${ELSE}You change no files that matter: the folder is thrown away.`
      );
    },
    format: ({ measured_in: where, experiment, versions, counted }) => ({
      ...((where === 'history' ? !counted : hasBefore({ versions })) && { before: { is: 'A number, or what you saw', how: 'The command, or what you counted', printed: 'What it printed' } }),
      ...(!counted && { after: { is: 'A number, or what you saw', how: 'The command, or what you counted', printed: 'What it printed' } }),
      result: 'helped, not_enough, no_help or cant_tell',
      why: 'In a few sentences, from the two above',
      ...(experiment && { outcome: 1 }),
      follow_up: 'Only with not_enough: what one small follow-up should change',
      what_else: 'What else changed for users, and what you looked at to see that',
      side_effects: SIDE_EFFECTS(where === 'history' ? { task: 'APP-12' } : { command: 'npm start' }),
    }),
  },
  // An agent that doesn't know what changed, nor which version is the newer one.
  trial: {
    role: 'review',
    doing: () => 'trying two versions as a user would',
    needs: () => 'run',
    apart: () => true, // In an open session the agent could see which version is newer.
    folder: () => ['versions'],
    versions: ({ versions }) => versions.map((v) => ({ ...v, blind: true })),
    question: () => 'Which of these two versions serves this user better?',
    guidance: () =>
      'The folders version-1/ and version-2/ have the same product in two versions. The order says nothing, and nobody tells you what differs, so that what you expect doesn\'t decide. ' +
      'Take the user in the brief and the task under "user_task". Do it in one version from beginning to end, as that user would, starting from the README, and then again in the other. Use only what the product shows and says. Don\'t compare the files of the two, and don\'t guess which one is newer. ' +
      'Write down for each how it went: what you did, where it was slow, confusing or wrong, and whether you got there. Then say which one served the user better, and whether clearly or slightly. same: you noticed no difference that matters to this user. cant_tell: you could not do the task in one of them for a reason that has nothing to do with the product. ' +
      'Then use both a little further, beyond the task. What else is different for users, better or worse? Say in what_else what you tried and what you found, also if that is nothing. Name what users would notice under side_effects, not what decided the task again: with the version it is in, and whether users are better or worse off with it there. Another agent checks it. You change no files that matter: the folder is thrown away.',
    format: () => ({
      versions: [
        { version: 1, went: 'What you did, where it was slow or confusing, whether you got there' },
        { version: 2, went: '…' },
      ],
      better: '1, 2, same or cant_tell',
      how_much: 'clearly or slightly',
      why: 'What decided it',
      what_else: 'What else is different for users, and what you tried to see that',
      side_effects: [{ version: 1, for_users: 'better or worse than in the other version', ...SIDE_EFFECTS({ command: 'npm start' })[0] }],
    }),
  },
};

export class Results {
  constructor(kanban) {
    this.kanban = kanban;
    this.tagsLookedAt = new Map(); // Project id -> {at, trouble}. After a restart it looks once more.
  }

  q(sql) {
    return this.kanban.q(sql);
  }

  // ------------------------------------------------------------- the record

  of(bet) {
    return JSON.parse(bet.results);
  }

  // The stage that a result is about: a follow-up belongs to what it follows.
  about(bet) {
    const last = bet.stage === 'follow_up' ? this.of(bet).findLast((r) => r.stage !== 'follow_up') : null;
    return last ? { stage: last.stage ?? null, since: last.since } : { stage: bet.stage ?? null, since: bet.stage_since ?? bet.accepted_at };
  }

  // What was finished for a bet since a moment, in the order it was first finished: [{key, by, commit, commits, there, at, first, merged_at}]. by: everybody who
  // handed in a round of it. commit: where it is on the base branch, as far as the board knows. A task that was opened again has several
  // (commits). there: those that were on the base branch already when they were accepted. A task that starts from there and needs no change hands in
  // the last commit of somebody else, so nobody knows whose they are. first: the first landing that names one. A task that was given up on or deleted after it had landed still counts: what it
  // brought is there. merged_at: when the board last heard that the runner had merged it, or null.
  landed(bet, since = bet.accepted_at) {
    if (!bet.epic_id) return [];
    const { key: project } = this.q('SELECT key FROM projects WHERE id = ?').get(bet.project_id);
    const done = this.q("SELECT id AS task_id, number, handoff, completed_at AS done_at FROM tasks WHERE epic_id = ? AND status = 'done' AND completed_at >= ?").all(bet.epic_id, since);
    const ever = this.q('SELECT task_id, number, handoff, done_at FROM landings WHERE epic_id = ?').all(bet.epic_id);
    const known = ever.map((row) => ({ number: row.number, ...landing(row) }));
    // The same commit accepted once more, after it had landed, brought nothing in.
    const again = (l) => l.there && known.some((k) => k.number === l.number && !k.there && k.work && k.work === l.work);
    const parts = new Map(); // number → its landings
    for (const row of [...ever.filter((l) => l.done_at >= since), ...done]) {
      const one = { ...row, ...landing(row) };
      // Without the runner's word nobody knows whether what is open again had landed.
      if (one.proven || done.some((t) => t.number === row.number)) parts.set(row.number, [...(parts.get(row.number) ?? []), one]);
    }
    return [...parts.values()]
      .map((all) => {
        all.sort(byTime);
        const named = all.filter((l) => l.commit && !again(l));
        const commits = [...new Set(named.filter((l) => !l.there).map((l) => l.commit))];
        return {
          key: `${project}-${all[0].number}`,
          by: this.submitters(all.at(-1).task_id, all.map((l) => l.by)),
          commit: named.at(-1)?.commit ?? null,
          commits,
          there: [...new Set(named.filter((l) => l.there && !commits.includes(l.commit)).map((l) => l.commit))],
          at: all[0].at,
          first: named[0] ?? null,
          merged_at: all.filter((l) => l.proven && !l.onHost).map((l) => l.done_at).sort().at(-1) ?? null,
        };
      })
      .sort(byTime);
  }

  // A round of a task was merged on its git host while the next one was on its way: that one gets a landing of its own. In a tx.
  landedEarly(task, { sha, at, base_sha, based_at, work = null }, ts) {
    if (!task.epic_id || !this.kanban.bets.ofEpic(task.epic_id)) return;
    const handoff = { submitted_by: this.kanban.latestSubmitter(task), commit_sha: work, merged: { sha, at, via: 'pull_request', base_sha, based_at } };
    this.q('INSERT INTO landings (project_id, epic_id, task_id, number, handoff, done_at) VALUES (?, ?, ?, ?, ?, ?)').run(task.project_id, task.epic_id, task.id, task.number, JSON.stringify(handoff), ts);
  }

  // The commits of a bet's work that a runner was given to land or to push since a moment. Any of them can be on the base branch without the
  // board knowing: an answer got lost, or the task was given up on before anybody looked.
  sent(bet, since) {
    return this.q(
      `SELECT commit_sha, MAX(at) AS last FROM (
         SELECT commit_sha, at FROM bet_commits WHERE epic_id = ? AND at >= ?
         UNION ALL SELECT j.commit_sha, j.created_at FROM runner_jobs j JOIN tasks t ON t.id = j.task_id WHERE t.epic_id = ? AND j.kind IN ('merge', 'pull_request', 'share') AND j.created_at >= ?)
       WHERE commit_sha IS NOT NULL GROUP BY commit_sha ORDER BY last DESC LIMIT ${MAX_SENT}`,
    ).all(bet.epic_id, since, bet.epic_id, since).map((r) => r.commit_sha);
  }

  // Whoever made the folder found work of the bet in this version, so it isn't one from before.
  isNotBefore(bet, commit) {
    return this.q("SELECT answer FROM lead_turns WHERE project_id = ? AND kind IN ('check_result', 'trial') AND status = 'released' AND answer IS NOT NULL AND json_extract(about, '$.bet') = ?").all(bet.project_id, bet.id)
      .some((t) => JSON.parse(t.answer).not_before === commit);
  }

  // Everybody who handed in a round of a task: whoever took it over after a review didn't build all of it. names: who is known to have, also for
  // a task that is deleted.
  submitters(taskId, names) {
    const task = taskId && this.q('SELECT * FROM tasks WHERE id = ?').get(taskId);
    const rounds = task ? this.q("SELECT DISTINCT actor FROM activity WHERE task_id = ? AND action = 'submitted'").all(taskId).map((r) => r.actor) : [];
    return [...new Set([...rounds, ...names, task && this.kanban.latestSubmitter(task)])].filter(Boolean);
  }

  // What was known before anything of the stage that is judged now was built: {is, how, commit, at, had_it}. For the rest of a big bet that is
  // what was found about its smallest version, or the rest would get the credit for that. had_it: since when users had that version.
  start(bet) {
    if (this.about(bet).stage !== 'rest') return { ...JSON.parse(bet.starting_point), at: bet.accepted_at };
    const all = this.of(bet);
    const rest = all.findIndex((r) => r.stage === 'rest');
    const last = all.slice(0, rest < 0 ? all.length : rest).at(-1);
    return { ...last.after, at: last.at, had_it: last.had_it ?? last.at };
  }

  builders(bet) {
    return [...new Set(this.landed(bet).flatMap((t) => t.by))];
  }

  // How many tasks of a bet `name` had a part in.
  builtBy(bet, name) {
    return this.landed(bet).filter((t) => t.by.some((by) => this.kanban.oneAgent(by, name))).length;
  }

  // ------------------------------------------------------------- when users have it

  inHandsWhen(projectId) {
    return this.q("SELECT text FROM briefs WHERE project_id = ? AND part = 'in_hands_when'").get(projectId)?.text ?? 'merged';
  }

  // Whether users have all work as soon as it is finished. A lead's finished work can still have to go from its branch to the main branch (rounds.js).
  atOnce(projectId) {
    return this.inHandsWhen(projectId) === 'merged' && !roundsOf(this.kanban.settingsFor(projectId));
  }

  // Since when users have a built bet where they have what is merged, or null while they don't. In a project with rounds that is when the last round
  // with a part of it was merged, and they have that merge. What the runner didn't merge is in no round, so nothing waits for it.
  merged(bet) {
    const parts = this.landed(bet).filter((t) => t.merged_at);
    if (!parts.length || this.atOnce(bet.project_id)) return { how: 'merged', at: bet.built_at };
    const round = this.kanban.rounds.tookIn(bet.project_id, parts.map((t) => t.merged_at).sort().at(-1));
    if (!round) return null;
    const { number, merged_sha: commit, at } = round;
    // The main branch can have the work of a round without its commits (Rounds.commits), so the merge stands for them.
    const as = Object.fromEntries(parts.filter((t) => t.commit).map((t) => [t.commit, commit]));
    return { how: 'merged', round: number, ...(commit && { commit, as }), at: [at, bet.built_at].sort().at(-1) };
  }

  dueAt(bet) {
    const { at } = JSON.parse(bet.in_hands);
    return new Date(Date.parse(at) + (JSON.parse(bet.terms).check_after_days ?? 0) * DAY_MS).toISOString();
  }

  // {note, at}: the last try to check it failed, and the next one is at that time. Or null.
  again(bet) {
    const failed = this.kanban.bets.failures(bet);
    const wait = TRY_AGAIN_MS[failed.length - 1];
    return wait ? { note: failed[0].note, at: new Date(Date.parse(failed[0].ended_at) + wait).toISOString() } : null;
  }

  due(bet) {
    if (bet.state !== 'built' || !bet.in_hands) return false;
    return [this.dueAt(bet), this.again(bet)?.at ?? ''].sort().at(-1) <= now();
  }

  waitingForUsers(projectId) {
    return this.q("SELECT * FROM bets WHERE project_id = ? AND state = 'built' AND in_hands IS NULL ORDER BY number").all(projectId);
  }

  reached(project, bet, hands, by, ts) {
    // "merged" follows from the tasks, so it is no news, except where a round brought them.
    const news = hands.how !== 'merged' || Boolean(hands.round);
    // seen: when the board learned of it. A tag can be days old by then, and the daily update of that day is out.
    this.q('UPDATE bets SET in_hands = ?, updated_at = ? WHERE id = ?').run(JSON.stringify({ ...hands, ...(hands.at !== ts && news && { seen: ts }) }), ts, bet.id);
    if (news) this.kanban.log(project.id, null, null, by, 'bet_in_hands', { bet: betRef(bet.number), how: hands.how, ...(hands.tag && { tag: hands.tag }), ...(hands.round && { round: hands.round }) });
  }

  // What follows for built bets from the time that passed and the turns that failed. In a tx. Whether something changed.
  settle(project, ts) {
    let changed = false;
    const merged = this.inHandsWhen(project.id) === 'merged';
    for (const bet of this.waitingForUsers(project.id)) {
      const hands = merged && this.merged(bet);
      if (hands) this.reached(project, bet, hands, 'system', ts);
      else if (Date.parse(ts) - Date.parse(bet.built_at) >= MAX_WAIT_DAYS * DAY_MS) this.save(project, bet, { result: 'cant_tell', way: 'none', why: `It never reached users: ${MAX_WAIT_DAYS} days after it was built they still didn't have it.`, by: 'system' }, ts);
      else continue;
      changed = true;
    }
    for (const bet of this.q("SELECT * FROM bets WHERE project_id = ? AND state = 'built' AND in_hands IS NOT NULL ORDER BY number").all(project.id)) {
      const failed = this.kanban.bets.failures(bet);
      if (failed.length < MAX_FAILURES) continue;
      this.save(project, bet, { result: 'cant_tell', way: 'none', why: `Nobody managed to check it. The last try: ${failed[0].note}`, by: 'system' }, ts);
      changed = true;
    }
    return changed;
  }

  // For a project whose users have what is tagged: asks the repository now and then which tags contain the bets that wait for one. Reading
  // it takes time, so this runs before a turn is picked and not in its tx.
  async lookForTags(projectKey) {
    const project = this.kanban.projectRow(projectKey);
    const known = this.tagsLookedAt.get(project.id);
    if (this.inHandsWhen(project.id) !== 'tagged' || (known && Date.now() - known.at < TAGS_EVERY_MS)) return;
    const bets = this.waitingForUsers(project.id);
    if (!bets.length || this.kanban.loopConfig(this.kanban.loopRow(project.id)).mode !== 'lead') return;
    this.tagsLookedAt.set(project.id, { ...known, at: Date.now() });
    let trouble = null;
    try {
      const git = this.kanban.repoFor(project.id);
      if (!git) trouble = "The board doesn't know the project's repository, so it can't see tags.";
      const rounds = this.kanban.rounds.stands(project.id);
      for (const bet of git ? bets : []) {
        const commits = [...new Set(this.landed(bet).map((t) => t.commit).filter(Boolean))];
        const tag = commits.length && (await this.tagWith(git, commits, rounds));
        if (!tag) continue;
        const ts = now();
        this.kanban.tx(() => {
          const fresh = this.q('SELECT * FROM bets WHERE id = ?').get(bet.id);
          if (fresh?.state !== 'built' || fresh.in_hands) return;
          this.reached(project, fresh, { how: 'tagged', tag: tag.name, commit: tag.sha, ...(tag.as && { as: tag.as }), at: [tag.date, fresh.built_at].sort().at(-1) }, 'system', ts);
        });
        this.kanban.emit('lead.updated', project.key, null, { actor: 'system' });
      }
    } catch (err) {
      if (!(err instanceof RepoUnavailable) && !(err instanceof ReadRefused)) throw err;
      trouble = `The board can't look for tags right now: ${err.message}.`;
    }
    this.tagsLookedAt.set(project.id, { at: Date.now(), trouble });
  }

  // The oldest tag that has the work of all these commits: {name, sha, date, as?}, or null. It contains them, or the commit that a round with them went
  // to the main branch as (rounds: Rounds.stands). as: {commit: the one that the tag contains in its place}, for those that it doesn't contain itself.
  async tagWith(git, commits, rounds = []) {
    const found = [];
    for (const commit of commits) {
      // Asked first: where several machines have the code, the one that has this commit answers what follows.
      const sha = rounds.length ? await git.resolve(commit) : null;
      const tags = new Map(((await git.tagsWith(commit)) ?? []).map((t) => [t.name, t]));
      for (const t of sha ? await this.tagsOfRounds(git, sha, rounds) : []) if (!tags.has(t.name)) tags.set(t.name, t);
      if (!tags.size) return null;
      found.push(tags);
    }
    const older = (a, b) => Date.parse(a.date) - Date.parse(b.date) || (a.name < b.name ? -1 : 1);
    const [tag] = [...found[0].values()].filter((t) => found.every((tags) => tags.has(t.name))).sort(older);
    if (!tag) return null;
    const as = commits.map((commit, i) => [commit, found[i].get(tag.name).as]).filter(([, stands]) => stands);
    return { name: tag.name, sha: tag.sha, date: tag.date, ...(as.length && { as: Object.fromEntries(as) }) };
  }

  // The tags that contain a round with this commit in its history: [{name, sha, date, as}].
  async tagsOfRounds(git, sha, rounds) {
    const tags = await inTurns(rounds, async ({ head, commit }) => {
      const its = (await git.tagsWith(commit)) ?? [];
      return its.length && (await git.mergeBase(sha, head)) === sha ? its.map((t) => ({ ...t, as: commit })) : [];
    });
    return tags.flat();
  }

  // Somebody says that users have a bet now, or with "all", everything that is built: the end of a deploy script, or a person.
  delivered(projectKey, ref, input = {}, actor, { role = 'agent' } = {}) {
    const by = role === 'director' ? actor : requireAgent(agentName(input.agent) ?? actor);
    const all = word(ref) === 'all';
    const { project, refs } = this.kanban.tx(() => {
      const project = this.kanban.projectRow(projectKey);
      const bets = all ? this.waitingForUsers(project.id) : [this.kanban.bets.row(project.id, ref)];
      const [one] = bets;
      if (!all && one.state !== 'built') throw new ApiError(409, `${betRef(one.number)} isn't waiting for users to have it (${one.state})`);
      if (!all && one.in_hands) throw new ApiError(409, `Users have ${betRef(one.number)} already, since ${day(JSON.parse(one.in_hands).at)}`);
      const ts = now();
      for (const bet of bets) this.reached(project, bet, { how: 'delivered', by, at: ts }, by, ts);
      return { project, refs: bets.map((b) => betRef(b.number)) };
    });
    this.kanban.emit('lead.updated', project.key, null, { actor: by });
    return { project: project.key, delivered: refs };
  }

  // The project brought its work to users by itself (deliveries.js): they have the bets that wait for them and whose work is all in it. commits:
  // the accepted work that users have now. In a tx. Returns the bets.
  broughtBy(project, commits, by, ts) {
    if (this.inHandsWhen(project.id) !== 'delivered') return [];
    const bets = this.waitingForUsers(project.id).filter((bet) => {
      // What was on the base branch already when it was accepted has the commit that the runner found there, and not one of its own.
      const merged = (key) => JSON.parse(this.kanban.taskRow(key).handoff ?? '{}').merged?.sha;
      const parts = this.landed(bet);
      return parts.length && parts.every((p) => [merged(p.key), ...p.commits].some((c) => commits.has(c)));
    });
    for (const bet of bets) this.reached(project, bet, { how: 'delivered', by, at: ts }, by, ts);
    return bets.map((b) => betRef(b.number));
  }

  // What a built bet waits for, in words.
  nowOf(bet) {
    if (!bet.in_hands) {
      const how = this.inHandsWhen(bet.project_id);
      if (how === 'merged' && this.merged(bet)) return 'Built. Whether it helped is checked next.';
      if (how === 'merged') return "Built, but users don't have it yet. It waits for the round with its work to be merged into the main branch.";
      if (how === 'delivered') return "Built, but users don't have it yet. It waits for somebody to say that they do.";
      const trouble = this.tagsLookedAt.get(bet.project_id)?.trouble;
      const none = !this.landed(bet).some((t) => t.commit) && ' None of its tasks names a commit, so no tag can show it: say here when users have it.';
      return `Built, but users don't have it yet. It waits for a tag that contains it.${none || (trouble ? ` ${trouble}` : '')}`;
    }
    const { at, tag, round } = JSON.parse(bet.in_hands);
    const from = tag ?? (round && `round ${round}`);
    const has = `Users have it since ${day(at)}${from ? ` (${from})` : ''}.`;
    if (this.dueAt(bet) > now()) return `${has} Whether it helped is checked from ${day(this.dueAt(bet))} on.`;
    const running = this.kanban.bets.running(bet.project_id, bet.id);
    if (running) return `${has} ${running.agent} is checking whether it helped.`;
    const again = this.again(bet);
    if (again?.at > now()) return `${has} It could not be checked: ${stop(line(again.note, 300))} The next try is at about ${clock(again.at)}.`;
    const loop = this.kanban.loopRow(bet.project_id);
    const names = this.kanban.whoCan({ id: bet.project_id }, loop, this.checkers({ id: bet.project_id }, bet, loop).map((c) => c.agent));
    return `${has} ${names.length ? `It waits for ${names.join(' or ')} to check whether it helped.` : 'It waits for an agent that reviews to check whether it helped.'}`;
  }

  // The built bets and what each waits for, to say after what the lead is doing.
  say(projectId) {
    const built = this.q("SELECT * FROM bets WHERE project_id = ? AND state = 'built' ORDER BY number LIMIT 3").all(projectId);
    return built.map((b) => ` ${betRef(b.number)}: ${this.nowOf(b)}`).join('');
  }

  // ------------------------------------------------------------- who checks

  // The participants that review, have been here lately, and can do what the check of this bet needs.
  here(project, bet, loop) {
    const seen = JSON.parse(loop?.seen ?? '{}');
    const needs = RESULT_TURNS.check_result.needs(JSON.parse(bet.terms));
    return JSON.parse(loop?.participants ?? '[]')
      .filter((p) => p.roles.includes('review') && Date.now() - Date.parse(seen[p.agent.toLowerCase()] ?? 0) < HERE_MS && Looks.may(this.kanban.looks.known(project.id, p.agent), needs))
      .map((p) => p.agent);
  }

  // The participants that may check a bet now. One that built no part of it, if there is one here. Otherwise the one that built least, and
  // the result says so (D-019).
  checkers(project, bet, loop) {
    const builders = this.builders(bet);
    const authors = JSON.parse(bet.authors);
    const here = this.here(project, bet, loop).map((agent) => ({ agent, built: this.builtBy(bet, agent), proposed: authors.some((a) => this.kanban.oneAgent(a, agent)) }));
    const free = here.filter((p) => !p.built && builders.every((b) => this.kanban.reviewers.may(project.id, b, p.agent)));
    if (free.length) return free.some((p) => !p.proposed) ? free.filter((p) => !p.proposed) : free;
    const least = Math.min(...here.map((p) => p.built));
    return here.filter((p) => p.built === least);
  }

  // The bet that `name` checks now, as a lead turn, or null.
  checkFor(project, { name, limits }) {
    const loop = this.kanban.loopRow(project.id);
    for (const bet of this.q("SELECT * FROM bets WHERE project_id = ? AND state = 'built' ORDER BY number").all(project.id)) {
      if (!this.due(bet) || this.kanban.bets.running(project.id, bet.id) || !this.checkers(project, bet, loop).some((c) => this.kanban.oneAgent(c.agent, name))) continue;
      return this.turnFor(bet, limits);
    }
    return null;
  }

  turnFor(bet, limits) {
    const { measured_in: where, counted_by: rule } = JSON.parse(bet.terms);
    const about = { bet: bet.id, ref: betRef(bet.number), measured_in: where, ...(bet.kind === 'experiment' && { experiment: true }), ...(where === 'history' && rule && { counted: true }) };
    if (where === 'history') return { kind: 'check_result', about };
    // The base branch just before the first part landed for the first time, or else the version that was measured then. A part without a commit
    // changed no code. If the first one that did has no "before", a later one won't do: that has the first in it.
    const { since } = this.about(bet);
    const [first] = this.landed(bet, since).map((t) => t.first).filter(Boolean).sort(byTime);
    const start = this.start(bet);
    const before = first?.before && !this.isNotBefore(bet, first.before) ? { commit: first.before, at: first.before_at } : { commit: start.commit, at: start.at };
    // without: what must not be in it. The version that was measured then is from before anything was built.
    const without = before.commit && before.commit !== start.commit ? this.sent(bet, since) : [];
    const older = { commit: before.commit, ...(without.length && { without }) };
    about.since = before.at;
    // commit null: the base branch as it is. has: what must be in it. Whoever makes the folder looks, since a clone can be behind.
    // as: the tag (tagWith) or the main branch (merged) has the commit of a round in place of some of them, and one round can stand for many.
    const { commit = null, as } = JSON.parse(bet.in_hands);
    const parts = this.landed(bet).map((t) => t.commit).filter(isSha);
    const after = { commit, has: as ? [...new Set(parts.map((c) => as[c] ?? c))] : parts };
    // Only a worker can keep from its agent which version is which.
    if (where === 'trial' && before.commit && limits) {
      const newer = randomInt(1, 3);
      return { kind: 'trial', about: { ...about, newer, versions: [1, 2].map((n) => ({ folder: `version-${n}`, ...(n === newer ? after : older) })) } };
    }
    return { kind: 'check_result', about: { ...about, versions: [...(before.commit ? [{ folder: 'before', ...older }] : []), { folder: 'after', ...after }] } };
  }

  // Whether to offer a bet's tasks to `name` last: it has built nothing of that bet and somebody else has, so it could check it later.
  keepFree(task, name) {
    const bet = task.epic_id ? this.kanban.bets.ofEpic(task.epic_id) : null;
    if (!bet) return false;
    const on = this.q("SELECT assignee FROM tasks WHERE epic_id = ? AND status = 'in_progress' AND assignee IS NOT NULL").all(bet.epic_id).map((t) => t.assignee);
    const builders = [...this.builders(bet), ...on];
    return builders.length > 0 && !builders.some((b) => this.kanban.oneAgent(b, name));
  }

  // The bet of a task (B-001) when `name` is the last agent here that could check what came of it without having built a part, or null.
  // A part counts from when somebody took it on or submitted it, not only once it has landed.
  lastToCheck(task, name) {
    const bet = task.epic_id ? this.kanban.bets.ofEpic(task.epic_id) : null;
    if (!bet) return null;
    const project = { id: bet.project_id };
    const parts = this.q(
      `SELECT assignee AS agent FROM tasks WHERE epic_id = ? AND status = 'in_progress' AND assignee IS NOT NULL
       UNION SELECT a.actor FROM activity a JOIN tasks t ON t.id = a.task_id WHERE t.epic_id = ? AND a.action = 'submitted'`,
    ).all(bet.epic_id, bet.epic_id);
    const builders = [...new Set([...this.builders(bet), ...parts.map((p) => p.agent)])];
    const free = this.here(project, bet, this.kanban.loopRow(bet.project_id)).filter((agent) => this.kanban.bets.mayJudge(project, builders, agent));
    const others = free.filter((agent) => !this.kanban.oneAgent(agent, name));
    if (others.length === free.length) return null; // It couldn't check it anyway.
    return others.some((agent) => this.kanban.reviewers.may(project.id, name, agent)) ? null : betRef(bet.number);
  }

  // ------------------------------------------------------------- what the turns get

  // Two periods of the same kind to count in: before the first part of the bet landed, and since users have it. Before the rest of a big bet
  // is the time in which users had its smallest version.
  periods(bet, ts = now()) {
    const to = this.landed(bet, this.about(bet).since)[0]?.at ?? bet.built_at;
    const most = (from, until) => new Date(Math.max(Date.parse(from), Date.parse(until) - HISTORY_DAYS * DAY_MS)).toISOString();
    return { before: { from: most(this.start(bet).had_it ?? 0, to), to }, after: { from: most(JSON.parse(bet.in_hands).at, ts), to: ts } };
  }

  material(row, about, project) {
    const bet = this.q('SELECT * FROM bets WHERE id = ?').get(about.bet);
    const terms = JSON.parse(bet.terms);
    if (row.kind === 'trial') return { user_task: terms.measure };
    const { id } = this.kanban.projectRow(project.key);
    const { now: _, created_at: __, tasks: ___, epic: ____, challenge: _____, not_picked: ______, in_hands: hands, ...words } = this.kanban.bets.format(bet);
    const { stage, since } = this.about(bet);
    const parts = this.landed(bet, since);
    const all = this.landed(bet).map((t) => t.key);
    // What is in one of the two and not in the other.
    const also = this.q("SELECT p.key || '-' || t.number AS key, t.title FROM tasks t JOIN projects p ON p.id = t.project_id WHERE t.project_id = ? AND t.status = 'done' AND t.type <> 'epic' AND t.completed_at >= ? ORDER BY t.completed_at DESC")
      .all(id, about.since ?? parts[0]?.at ?? since)
      .filter((t) => !all.includes(t.key));
    const history = about.measured_in === 'history';
    const periods = history && this.periods(bet);
    const start = this.start(bet);
    return {
      bet: stage === 'rest' ? { ...words, starting_point: { is: start.is, how: start.how, from: 'when its smallest version was checked' } } : words,
      built: parts.map((t) => t.key),
      users_have_it_since: day(hands.at),
      ...(also.length && { also_changed: also.slice(0, MAX_ALSO).map((t) => `${t.key}: ${line(t.title, 160)}`), ...(also.length > MAX_ALSO && { left_out: { also_changed: also.length - MAX_ALSO } }) }),
      ...(history && { periods }),
      ...(about.counted && { counted: this.kanban.history.compare(this.kanban.projectRow(project.key), this.kanban.findings.row(id, terms.counted_by).rule, periods) }),
    };
  }

  // ------------------------------------------------------------- answers. All in a tx

  point(problems, value, at, needed) {
    const p = object(value);
    const say = (field, max, what, how) => this.kanban.bets.say(problems, typeof p[field] === 'number' ? String(p[field]) : p[field], `${at}.${field}`, max, what, how);
    const is = say('is', 1000, needed && 'the number, or what you saw', { exact: true });
    const how = say('how', 1000, needed && 'the command, or what you counted, so that somebody can repeat it', { exact: true });
    const printed = say('printed', 4000);
    return is ? { is, how, ...(printed && { printed }) } : null;
  }

  // What else changed. Every named side effect becomes a finding: something that is there to be checked, not a remark.
  // version(effect, at) reads what a trial says beside it: {plain (turns its words into ones that make sense outside the trial), where, gone (it was
  // only wrong in the old version)}.
  sideEffects(project, turn, bet, answer, problems, places, ts, version = null) {
    const said = this.kanban.bets.say(problems, answer.what_else, 'what_else', 2000, 'what else changed for users, better or worse, and what you looked at to see that. A result without it is not saved');
    const given = array(answer.side_effects);
    if (given.length > MAX_SIDE_EFFECTS) problems.push(`side_effects: at most ${MAX_SIDE_EFFECTS}, the ones that users notice most`);
    const refs = [];
    const gone = [];
    for (const [i, raw] of given.slice(0, MAX_SIDE_EFFECTS).entries()) {
      const { title, claim, affects, quote, same_as, ...f } = object(raw);
      const at = `side_effects[${i}]`;
      const place = places.filter((p) => f[p] !== undefined && f[p] !== null && f[p] !== '');
      if (place.length !== 1) {
        problems.push(`${at}: ${places.join(' or ')} says where you saw it`);
        continue;
      }
      const { plain = (words) => words, where = '', gone: over } = version?.(f, at) ?? {};
      if (over) {
        gone.push(line(plain(title), 200));
        continue;
      }
      const kind = { file: 'code', command: 'use', task: 'history' }[place[0]];
      try {
        // Cut here, so that the line about where it was seen stays on.
        const seenWhen = `\n\nSeen when ${betRef(bet.number)} was checked${where}.`;
        const made = cutIn(at, () => {
          const seenIn = claim ? `${prose(plain(claim), 'claim', 2000 - seenWhen.length)}${seenWhen}` : '';
          return this.kanban.findings.insert(project, { kind: places.includes('task') ? 'history' : kind, title: plain(title), claim: seenIn, affects: plain(affects), quote, same_as, [place[0]]: f[place[0]] }, turn.agent, { ts });
        });
        refs.push(findingRef(made.number));
      } catch (err) {
        if (!(err instanceof ApiError)) throw err;
        problems.push(...(err.extra.missing ?? [err.message]).map((m) => `${at}.${m}`));
      }
    }
    return { what_else: said, side_effects: refs, ...(gone.length && { gone }) };
  }

  // The bet of a turn, if it still waits for this result.
  betOf(turn, about) {
    const bet = this.q('SELECT * FROM bets WHERE id = ?').get(about.bet);
    if (bet?.state !== 'built') throw new ApiError(409, `${about.ref} isn't waiting for a result any more (${bet?.state ?? 'deleted'})`);
    return bet;
  }

  // The two numbers of a check. twice: the checker could measure both. Otherwise the one from before stands as it was written down then: nobody
  // may put another in its place, from memory or from a guess.
  points(problems, bet, answer, { tell, twice, commits }) {
    const start = this.start(bet);
    const given = this.point(problems, answer.before, 'before', tell && twice);
    if (!twice && given && !same(given.is, start.is)) problems.push(`before: nobody can measure that again, so what was found then stands: "${line(start.is, 200)}". Compare with that, and leave "before" out`);
    const after = this.point(problems, answer.after, 'after', tell);
    return {
      before: twice && given ? { ...given, ...(commits.before && { commit: commits.before }) } : { is: start.is, how: start.how, ...(start.commit && { commit: start.commit }), at_the_start: true },
      after: after && { ...after, ...(commits.after && { commit: commits.after }) },
    };
  }

  countedPoints(counted) {
    const point = ({ count, days, submitted }) => ({ is: `${count} in ${days} days, with ${plural(submitted, 'piece')} of work submitted`, how: 'Counted by the board' });
    return { before: point(counted.before), after: point(counted.after) };
  }

  check_result(turn, about, answer, problems, ts, { commits = {} } = {}) {
    const project = this.kanban.projectRow(turn.project_key);
    const bet = this.betOf(turn, about);
    const terms = JSON.parse(bet.terms);
    const result = word(answer.result);
    if (!RESULTS.includes(result)) problems.push(`result must be one of ${RESULTS.join(', ')}`);
    const tell = result !== 'cant_tell';
    const history = terms.measured_in === 'history';
    const counted = about.counted && this.kanban.history.compare(project, this.kanban.findings.row(project.id, terms.counted_by).rule, this.periods(bet, ts));
    const { before, after } = counted ? this.countedPoints(counted) : this.points(problems, bet, answer, { tell, twice: history || hasBefore(about), commits });
    const why = this.kanban.bets.say(problems, answer.why, 'why', 3000, 'what the two say, in a few sentences');
    if (after && ['helped', 'not_enough'].includes(result) && same(before.is, after.is)) problems.push(`result: before and after are the same ("${line(after.is, 80)}"), so nothing moved. Then it is no_help or cant_tell`);
    const followUp = this.kanban.bets.say(problems, answer.follow_up, 'follow_up', 1000, result === 'not_enough' && this.mayFollow(bet) && 'what one small follow-up should change');
    let outcome = null;
    if (about.experiment) {
      outcome = terms.outcomes[Number(answer.outcome) - 1] ?? null;
      if (!outcome && tell) problems.push(`outcome: the number of the outcome that came true, 1 to ${terms.outcomes.length}: ${terms.outcomes.map((o, i) => `${i + 1}. ${line(o.if, 120)}`).join(' ')}`);
    }
    const beyond = this.sideEffects(project, turn, bet, answer, problems, history ? ['task', 'file'] : ['command', 'file'], ts);
    if (problems.length) return {};
    return this.save(
      project,
      bet,
      {
        result,
        way: terms.measured_in === 'history' ? 'history' : terms.measured_in === 'trial' ? 'trial' : 'measure',
        before,
        ...(after && { after }),
        ...(counted && { counted }),
        why,
        ...(followUp && result === 'not_enough' && { follow_up: followUp }),
        ...(outcome && { outcome }),
        ...beyond,
        by: turn.agent,
      },
      ts,
    );
  }

  trial(turn, about, answer, problems, ts, { commits = {} } = {}) {
    const project = this.kanban.projectRow(turn.project_key);
    const bet = this.betOf(turn, about);
    const went = [1, 2].map((n) => {
      const v = array(answer.versions).map(object).find((x) => Number(x.version) === n);
      return this.kanban.bets.say(problems, v?.went, `versions[${n - 1}].went`, 2000, `how the task went in version ${n}`);
    });
    const better = word(answer.better).replace(/^version_/, '');
    if (!['1', '2', 'same', 'cant_tell'].includes(better)) problems.push('better must be 1, 2, same or cant_tell');
    const much = word(answer.how_much);
    if (['1', '2'].includes(better) && !['clearly', 'slightly'].includes(much)) problems.push('how_much must be clearly or slightly');
    const why = this.kanban.bets.say(problems, answer.why, 'why', 3000, 'what decided it');
    // Only here does it become known which one is newer, and the words say it from here on.
    const name = (n) => (Number(n) === about.newer ? 'new' : 'old');
    const plain = (words) =>
      typeof words !== 'string'
        ? words
        : words
            .replace(/\bversions 1 and 2\b/gi, 'both versions')
            .replace(/\bversion-([12])\/(?=\w)/gi, (_, n) => `the ${name(n)} version's `)
            .replace(/([.!?]\s+|\n)?(?:\bthe )?\bversion[ -]?([12])\b\/?/gi, (_, start, n, at) => `${start ?? ''}${start || !at ? 'The' : 'the'} ${name(n)} version`);
    const beyond = this.sideEffects(project, turn, bet, answer, problems, ['command', 'file'], ts, (f, at) => {
      const n = Number(f.version);
      const users = word(f.for_users).split('_')[0];
      if (![1, 2].includes(n)) problems.push(`${at}.version: 1 or 2, the one you saw it in`);
      if (!['better', 'worse'].includes(users)) problems.push(`${at}.for_users: better or worse, for users of that version than for those of the other`);
      const newer = n === about.newer;
      return { plain, gone: !newer && users === 'worse', where: newer ? '' : ', in the old version. The new one is worse there' };
    });
    if (problems.length) return {};
    const older = 3 - about.newer;
    const result = better === 'cant_tell' ? 'cant_tell' : better === String(about.newer) ? (much === 'clearly' ? 'helped' : 'not_enough') : 'no_help';
    const commit = (n) => commits[`version-${n}`] && { commit: commits[`version-${n}`] };
    return this.save(
      project,
      bet,
      {
        result,
        way: 'trial',
        blind: true,
        ...(better === String(older) && { worse: true }),
        before: { is: plain(went[older - 1]), ...commit(older) },
        after: { is: plain(went[about.newer - 1]), ...commit(about.newer) },
        why: plain(why),
        what_else: plain(beyond.what_else),
        side_effects: beyond.side_effects,
        ...(beyond.gone && { gone: beyond.gone }),
        by: turn.agent,
      },
      ts,
    );
  }

  // ------------------------------------------------------------- what follows

  // One follow-up per bet.
  mayFollow(bet) {
    return bet.stage !== 'follow_up' && !this.of(bet).some((r) => r.stage === 'follow_up');
  }

  // Writes a result down, and does what follows from it. In a tx. {bet, state, events}
  save(project, bet, result, ts) {
    const ref = betRef(bet.number);
    const { stage, since } = this.about(bet);
    const built = this.builtBy(bet, result.by);
    const one = { stage: bet.stage ?? null, since, built_at: bet.built_at, ...(bet.in_hands && { had_it: JSON.parse(bet.in_hands).at, in_hands: JSON.parse(bet.in_hands) }), ...result, ...(built && { built_part: built }), at: ts };
    const all = [...this.of(bet), one];
    this.q('UPDATE bets SET results = ? WHERE id = ?').run(JSON.stringify(all), bet.id);
    const fresh = { ...bet, results: JSON.stringify(all) };
    const numbers = one.after && one.way !== 'trial' ? ` Before: ${line(one.before.is, 200)}. After: ${line(one.after.is, 200)}.` : '';
    const how = `${one.blind ? ' An agent that was not told which version is newer tried both.' : one.way === 'trial' ? ' An agent tried it as a user would.' : ''}${built ? ` ${one.by} checked it, who built part of it.` : ''}`;
    const say = `${SAYS[one.result]}.${numbers} ${one.why}${how}`;
    const events = [];
    const again = one.result === 'not_enough' && this.mayFollow(bet) ? 'follow_up' : one.result === 'helped' && bet.big && stage === 'smallest' ? 'rest' : null;
    if (again) {
      this.kanban.bets.goOn(project, fresh, again, `**${ref}: ${again === 'rest' ? 'its smallest version helped, so the rest is planned.' : 'it gets one follow-up.'}** ${say}`, one.by, ts);
      this.kanban.log(project.id, null, null, one.by, 'bet_goes_on', { bet: ref, title: bet.title, stage: again });
    } else {
      const undo = one.result === 'no_help' ? this.undo(project, bet, one, { stage, since }, ts) : null;
      const kept = one.result === 'no_help' && stage === 'rest' ? ' Its smallest version helped and stays.' : '';
      this.kanban.bets.finish(project, fresh, one.result, `${say}${kept}${undo ? ` ${undo} takes it back.` : ''}`, one.by, ts);
      if (undo) events.push(['task.created', undo]);
    }
    return { bet: ref, result: one.result, state: this.kanban.bets.row(project.id, ref).state, ...(one.side_effects?.length && { side_effects: one.side_effects }), events };
  }

  // A task like any other, so it is reviewed and proven. Nothing is changed on the base branch directly.
  undo(project, bet, result, { stage, since }, ts) {
    const ref = betRef(bet.number);
    const parts = this.landed(bet, since);
    if (!parts.length) return null;
    const names = (commits) => commits.map((c) => c.slice(0, 10)).join(', ');
    const where = ({ commits, there }) => {
      const said = [names(commits), there.length && `${names(there)} was on the base branch already when it was accepted: look whose work it is`].filter(Boolean);
      return said.length ? ` (${said.join('; ')})` : '';
    };
    const what = stage === 'rest' ? `the rest of ${ref}` : ref;
    const description = [
      `Users are not better off with ${what}${result.worse ? ', they are worse off' : ''}, so it goes again: what doesn't help only makes the product harder to use and to change.`,
      `**What the check said:** ${result.why}`,
      `**What it brought in:**\n${parts.map((p) => `- ${p.key}${where(p)}`).join('\n')}`,
      ...(stage === 'rest' ? ['Its smallest version, which was built before that, helped. It stays.'] : []),
      'That is what the board saw land. Look in `git log` for more of these tasks. Use `git revert` where it fits. Keep what was built on top of it since, and fixes in it that stand by themselves.',
      ...(result.side_effects?.length ? [`Side effects that the check saw: ${result.side_effects.join(', ')}. They may go away with this.`] : []),
    ].join('\n\n');
    const id = this.kanban.insertTask(
      {
        project: project.key,
        title: `Take back ${what}: ${bet.title}`.slice(0, 300),
        type: 'chore',
        status: 'todo',
        priority: result.worse ? 'high' : 'medium',
        description,
        criteria: [`What ${what} changed for users is gone, in the product and in the docs`, 'What was built since then still works, and the tests pass'],
      },
      'system',
    );
    this.q('UPDATE bets SET undo_id = ? WHERE id = ?').run(id, bet.id);
    return this.kanban.formatTask(this.kanban.taskRow(String(id))).key;
  }

  // A follow-up or a rest of which nothing was built: what was found before stands. In a tx.
  asItWas(project, bet, why, ts) {
    const last = this.of(bet).at(-1);
    this.kanban.bets.finish(project, bet, last.result, `${SAYS[last.result]}. ${bet.stage === 'rest' ? 'Its rest' : 'Its follow-up'} was never built: ${why}`, 'system', ts, { neverBuilt: why });
  }

  // ------------------------------------------------------------- what the lead learns

  // How bets went, by the kind of evidence behind them. A result by an agent that built part of the bet is weaker, so it is counted apart.
  track(projectId) {
    const bets = this.q(`SELECT * FROM bets WHERE project_id = ? AND state IN (${RESULTS.map(() => '?')})`).all(projectId, ...RESULTS);
    const kinds = new Map();
    const none = () => Object.fromEntries(RESULTS.map((r) => [r, 0]));
    for (const bet of bets) {
      const last = this.of(bet).at(-1);
      for (const kind of new Set(this.kanban.bets.evidenceOf(bet).map((f) => f.kind))) {
        const k = kinds.get(kind) ?? { from: kind, results: 0, ...none(), trials: 0, checked_by_builder: { results: 0, ...none() } };
        const into = last?.built_part ? k.checked_by_builder : k;
        into.results += 1;
        into[bet.state] += 1;
        if (last?.way === 'trial' && !last.built_part) k.trials += 1;
        kinds.set(kind, k);
      }
    }
    return [...kinds.values()]
      .sort((a, b) => b.results - a.results)
      .map((k) => ({ ...k, says: k.results < MIN_RESULTS ? `Too few to conclude anything (${k.results} of ${MIN_RESULTS})` : `${k.helped} of ${k.results} helped` }));
  }

  // How a bet went, for a turn that chooses.
  short(bet) {
    const last = this.of(bet).at(-1);
    if (!last) return {};
    return {
      result: last.result,
      ...(last.after && { before: line(last.before.is, 160), after: line(last.after.is, 160) }),
      ...(last.way === 'trial' && { trial: true }),
      ...(last.built_part && { checked_by_builder: true }),
      ...(last.outcome && { outcome: line(last.outcome.if, 200), then: line(last.outcome.then, 300) }),
    };
  }

  // Who brought a fault in, as somebody says it: {cause: a task's key, older or unknown, no: why it can't be that}.
  readCause(project, given) {
    const name = line(given, 40);
    const none = noCause(name);
    return none ? { cause: none, no: null } : { cause: name.toUpperCase(), no: this.notACause(project, name) };
  }

  // Why `name` can't be the task that brought a bug in, or null.
  notACause(project, name) {
    const task = this.q("SELECT t.status, t.type FROM tasks t JOIN projects p ON p.id = t.project_id WHERE t.project_id = ? AND p.key || '-' || t.number = ?").get(project.id, String(name).toUpperCase());
    if (!task) return `there is no task ${line(name, 40)} in ${project.key}`;
    return task.type === 'epic' ? `${name} is an epic. Name the task` : task.status !== 'done' ? `${name} isn't finished, so it can't have brought a bug in` : null;
  }

  // Whether an experiment said something since then that no choice has seen: it named beforehand what follows.
  news(projectId, since) {
    return Boolean(this.q("SELECT 1 FROM bets WHERE project_id = ? AND kind = 'experiment' AND state IN ('helped', 'not_enough', 'no_help') AND json_extract(ended, '$.at') > ? LIMIT 1").get(projectId, since));
  }
}

// The commits that a worker had in the folders of a turn: {code: sha} or {before: sha, after: sha}.
export function readCommits(value) {
  return Object.fromEntries(Object.entries(object(value)).filter(([folder, sha]) => /^[a-z0-9-]{1,40}$/.test(folder) && /^[0-9a-f]{40,64}$/.test(text(sha, 'commit', { max: 64 }) || '')));
}
