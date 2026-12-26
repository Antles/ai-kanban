// Accepted work that came back only because it conflicts with the base branch. It was reviewed and passed, so what is left is to solve
// the conflict, and the next review only has to look at what changed since the accepted commit. All of it is read from the activity log.

// Whether this event is such a return: nothing else was wrong. action, detail: of an activity entry.
export const isConflictBounce = (action, detail) => action === 'merge_failed' && Boolean(detail.conflicts?.length) && !detail.failed?.length && !detail.message;

// Whether this commit has come back for conflicts alone before. Handing it in again can't solve them, so that return counts as a round.
export const conflictedBefore = (events, commit) => events.some(({ action, detail }) => isConflictBounce(action, detail) && detail.commit === commit);

// The acceptance stops saying anything once the work has landed, was given up on or planned anew, was rejected on the git host, or
// the task now asks for something else.
function endsAcceptance(action, detail) {
  if (['merged', 'escalated', 'shelved'].includes(action)) return true;
  if (['pull_request_changes', 'pull_request_closed'].includes(action)) return Boolean(detail.changes);
  if (action === 'reviewed') return detail.verdict === 'accepted';
  if (detail.changes?.status?.[1] === 'done') return true;
  return action === 'updated' && Boolean(detail.changes?.description || detail.changes?.criteria);
}

// events: a task's activity, oldest first, as {action, detail}. null, or {commit, files, latest}: latest while the conflict is still
// the reason it is being worked on, and nothing has been found wrong with it since.
export function acceptedBeforeConflict(events) {
  let found = null;
  for (const { action, detail } of events) {
    if (isConflictBounce(action, detail)) found = { commit: detail.commit, files: detail.conflicts, latest: true };
    else if (endsAcceptance(action, detail)) found = null;
    else if (found && ['reviewed', 'verify_failed', 'merge_failed'].includes(action)) found.latest = false;
  }
  return found;
}

const short = (sha) => String(sha).slice(0, 10);
const inFiles = (files) => files.map((f) => `\`${f}\``).join(', ');

// What the agent that solves it is told. merge: what to merge into its branch.
export const reworkNote = ({ commit, files }, merge) =>
  `\`${short(commit)}\` was reviewed and accepted. It only came back because of conflicts in ${inFiles(files)}. Only resolve the conflict: ${merge} (merge, don't rebase, so that the accepted commit stays in its history), ` +
  'keep what both sides meant, run the tests that cover those files, commit, and submit again. Don\'t change anything else, unless a comment made since it came back asks for more: that counts too.';

// What the next reviewer is told. head: the commit that is in review now. pulls, base: as for mergeStep.
// Along the author's own line alone (--first-parent), a commit that a merge brought in from somewhere else wouldn't show.
export function reviewNote({ commit, files, latest }, head, pulls, base) {
  const to = head ? short(head) : 'HEAD';
  const from = baseName(pulls, base);
  const log = `git log ${short(commit)}..${to}`;
  return (
    `\`${short(commit)}\` was accepted before, and came back only because of conflicts in ${inFiles(files)}. Don't review everything again: check what changed since then, ` +
    `${latest ? 'which should be the conflict resolution' : 'which is the conflict resolution and what was done about what was found after it'}. ` +
    `${from ? `\`${log} --not ${from}\` lists every commit since then that isn't on the base branch, wherever it came from` : `\`${log}\` lists every commit since then, wherever it came from, also those of the base branch (add \`--not\` and its name to leave them out)`}, and \`git show --remerge-diff <commit>\` shows each one ` +
    `(of a merge, only what was changed by hand, and nothing at all of one with more than two parents). ` +
    `See that the result keeps what both sides meant, and that what comments made since it came back ask for is done: that counts too. ` +
    `Ask for changes if nothing changed since ${short(commit)} or the base branch isn't merged in. ` +
    `Review the whole again if ${to} doesn't contain ${short(commit)}, if a merge brought in anything but the base branch or has more than two parents, or if more was changed than the conflict and those comments needed.`
  );
}

const plain = (base) => base?.replace(/^origin\//, '');
const baseName = (pulls, base) => (pulls && base ? `origin/${plain(base)}` : base);

// What to merge to solve it. pulls: the project lands through pull requests, so the base branch that counts is origin's.
export function mergeStep(pulls, base) {
  const name = plain(base);
  if (pulls) return `run \`git fetch origin\`, then merge ${name ? `\`origin/${name}\`` : "origin's base branch"} into your branch`;
  return `merge ${name ? `the base branch \`${name}\`` : 'the base branch'} into your branch`;
}
