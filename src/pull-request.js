// Pull requests for accepted work: which git hosts there are, and what a pull request says. The board only writes the text. The
// runner pushes and talks to the git host (scripts/git-hosts.js), with a login that stays on its machine.
export const GIT_HOSTS = { github: 'GitHub' };

// Whether accepted work still has to reach the base branch before it is done: merged by the runner, or through a pull request.
export const landsLater = (settings) => Boolean(settings.merge_queue || settings.pull_requests);

// The one branch a task's work is pushed to. The runner refuses any other (TASK_BRANCH in scripts/runner.js).
export const taskBranch = (key) => `kanban/${key.toLowerCase()}`;

// GitHub takes 65,536 characters.
const MAX_BODY = 60_000;
// Around what the board wrote, so that a new round replaces that and leaves what people added.
export const BODY_START = '<!-- ai-kanban -->';
export const BODY_END = '<!-- /ai-kanban -->';

const CODE = /(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]+`)/;

// Text that agents and reviewers wrote, made harmless on a git host: it notifies nobody (@name) and closes no issue (fixes #12).
// Code is left as it is, since neither works in there.
export function quiet(markdown) {
  return String(markdown ?? '')
    .split(CODE)
    .map((part, i) =>
      i % 2
        ? part.replaceAll('<!--', '<! --')
        : part
            .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
            .replace(/https?:\/\/[^\s<>()]+\/(?:issues|pull|merge_requests)\/\d+[^\s<>()]*/g, '`$&`')
            .replace(/(^|[^\w`])@(?=\w)/g, '$1@<!-- -->')
            .replace(/([#!])(?=\d)/g, '$1<!-- -->')
            .replace(/\bGH-(?=\d)/gi, '$&<!-- -->'),
    )
    .join('')
    .trim();
}

// At most max characters, without leaving a code block open.
function cut(value, max) {
  const s = String(value ?? '');
  if (s.length <= max) return s;
  const part = s.slice(0, max);
  const open = (part.match(/^\s*```/gm) ?? []).length % 2 ? '\n```' : '';
  return `${part.trimEnd()}${open}\n\n*Shortened: the rest is on the board.*`;
}
const oneLine = (value, max) => {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
};
const cell = (value) => oneLine(value, 200).replaceAll('|', '\\|');
const indent = (value) => value.replace(/\n/g, '\n  ');

const VENDOR_NAMES = { anthropic: 'Anthropic', openai: 'OpenAI', google: 'Google', alibaba: 'Alibaba', deepseek: 'DeepSeek', mistral: 'Mistral', local: 'a local model' };
function who({ by, person, vendor, owner }) {
  const facts = person ? ['a person'] : [VENDOR_NAMES[vendor] ?? vendor, owner && `${owner}'s agent`].filter(Boolean);
  return `**${quiet(by)}**${facts.length ? ` (${facts.join(', ')})` : ''}`;
}

// {title, body} for a task as getTask gives it.
export function pullRequestText(task) {
  const h = task.handoff ?? {};
  const submitted = task.reviews.findLast((r) => r.event === 'submitted');
  const accepted = task.reviews.findLast((r) => r.event === 'accepted');
  const parts = [cut(quiet(h.summary), 20_000)];
  if (task.criteria.length) {
    const criteria = task.criteria.map((c) => {
      const evidence = c.done && c.evidence ? `\n  ${indent(cut(quiet(c.evidence), 1500))}` : '';
      return `- [${c.done ? 'x' : ' '}] ${quiet(oneLine(c.text, 1000))}${c.done ? '' : ' *(not met)*'}${evidence}`;
    });
    parts.push(`### Criteria and evidence\n\n${criteria.join('\n')}`);
  }
  const people = [];
  if (submitted) people.push(`- Built by ${who(submitted)}`);
  if (accepted) people.push(`- Reviewed by ${who(accepted)}, who accepted it${accepted.round > 1 ? ` in round ${accepted.round}` : ''}${accepted.feedback ? `:\n\n  ${indent(cut(quiet(accepted.feedback), 4000))}` : ''}`);
  if (people.length) parts.push(`### Who\n\n${people.join('\n')}`);
  const proven = Object.fromEntries((h.proof?.checks ?? []).map((c) => [c.name, c.duration_ms]));
  const checks = (h.checks ?? []).map((c) => {
    const took = c.verified && proven[c.name] !== undefined ? ` in ${(proven[c.name] / 1000).toFixed(1)} s` : '';
    return `| ${quiet(cell(c.name))} | ${c.passed ? 'Passed' : '**Failed**'}${took} | ${c.verified ? `${h.proof?.owner ? `${quiet(cell(h.proof.machine))}, ${h.proof.owner}'s machine` : 'The runner'}, on a clean checkout of ${String(h.commit_sha).slice(0, 10)}` : 'Reported by the agent, not run again'} |`;
  });
  parts.push(`### Checks\n\n${checks.length ? `| Check | Result | Seen by |\n|---|---|---|\n${checks.join('\n')}` : 'None were reported.'}`);
  if (h.verify) parts.push(`### How to verify\n\n${cut(quiet(h.verify), 10_000)}`);
  const foot = `*Opened by AI Kanban for ${task.key}.*`;
  const body = cut(parts.filter(Boolean).join('\n\n'), MAX_BODY - 200);
  return { title: `${task.key}: ${oneLine(task.title, 200)}`, body: `${BODY_START}\n${body}\n\n${foot}\n${BODY_END}` };
}
