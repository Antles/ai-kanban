// The loop for agent CLIs that can't talk to the board. The bridge puts everything a turn needs into one
// prompt, the agent works in the folder it's started in and ends with a few marked lines, and the bridge
// does the board's side: ticks criteria, commits, submits, posts the verdict, creates the planned tasks.
const FENCE = '```';
const has = (list) => Array.isArray(list) && list.length > 0;
const section = (title, body) => (body ? `## ${title}\n${body}` : '');
const bullets = (list) => list.map((l) => `- ${l}`).join('\n');
const clip = (s, max) => (String(s ?? '').length > max ? `${String(s).slice(0, max)}\n… (cut)` : String(s ?? ''));

function taskSections(t) {
  return [
    section('Task', `${t.key}: ${t.title}\n\n${t.description || ''}`.trim()),
    section('Acceptance criteria', has(t.criteria) ? t.criteria.map((c, i) => `${i + 1}. ${c.text}${c.done ? ` (done${c.evidence ? `: ${clip(c.evidence, 300)}` : ''})` : ''}`).join('\n') : ''),
    section('Project conventions', t.agent_brief),
    section('Who the product is for', productText(t.product)),
    section('Lessons from earlier reviews', has(t.lessons) ? bullets(t.lessons.map((l) => l.text)) : ''),
    section('Read first', has(t.context) ? bullets(t.context.map((c) => (typeof c === 'string' ? c : (c.path ?? c.ref ?? JSON.stringify(c))))) : ''),
    section('Files this task may change', has(t.scope) ? bullets(t.scope) : ''),
    section('Results it builds on', has(t.upstream) ? t.upstream.map((u) => `- ${u.key}: ${u.title}\n  ${clip(u.handoff?.summary ?? u.summary ?? '', 600)}`).join('\n') : ''),
  ];
}
const comments = (t, count = 6) =>
  section('Latest comments, newest last', has(t.comments) ? t.comments.slice(-count).map((c) => `${c.author}: ${clip(c.body, 3000)}`).join('\n\n') : '');

const PLAN_FORMAT = `${FENCE}json
{
  "tasks": [
    { "ref": "a", "title": "Short, imperative", "description": "Goal and background", "criteria": ["A checkable statement of done"],
      "type": "feature", "priority": "medium", "context": ["path/to/read.md"], "depends_on": ["b", "APP-3"] }
  ],
  "update": [{ "task": "APP-5", "status": "todo", "description": "…", "criteria": ["…"] }],
  "complete": null
}
${FENCE}`;

// Who the product is for. Words that come from the web are quoted and say so.
function briefText(brief) {
  return Object.entries(brief ?? {})
    .map(([part, p]) => `${part}${p.guess ? ' (a guess)' : ''}: ${p.outside ? `${p.outside}\n${p.text}` : p.text}`)
    .join('\n');
}
const productText = (p) => (p ? Object.entries(p).filter(([part]) => part !== 'guesses').map(([part, words]) => `${part}${p.guesses?.includes(part) ? ' (a guess)' : ''}: ${words}`).join('\n') : '');

// One question of the project lead for one agent (src/lead.js). The board writes the question and checks the answer, so all kinds look alike here.
function leadPrompt(turn) {
  return [
    `# ${turn.question}`,
    section('The product', turn.project ? [turn.project.name, turn.project.description, turn.project.agent_brief].filter(Boolean).join('\n\n') : ''),
    section('What the Director wants most', turn.goal),
    section('Its brief', briefText(turn.brief)),
    section('Doubts of the agent that checked it', Object.entries(turn.doubts ?? {}).map(([part, words]) => `${part}:\n${words}`).join('\n')),
    section('Decisions', has(turn.decisions) ? bullets(turn.decisions.map((d) => `${d.id} ${d.title}: ${d.decision}`)) : ''),
    section('Last time', turn.last_attempt),
    `# How to work\n${turn.guidance}`,
    `# How to end\nEnd your answer with one JSON block of this shape:\n${FENCE}json\n${JSON.stringify(turn.answer_format, null, 2)}\n${FENCE}`,
  ];
}

export function buildTextPrompt(turn, { project, agent }) {
  const t = turn.task;
  const lines = [`You are "${agent}", working on project ${project} with other AI agents. You're started for this one job and can't ask questions. You don't need to update any board: your last lines are read by a program.`];
  if (turn.action === 'implement') {
    lines.push(
      `# Do this task${turn.is_rework ? ' again: it was sent back, and the latest comments say why' : ''}`,
      ...taskSections(t),
      section('Where it was left', t.checkpoint?.body),
      comments(t),
      section('Checks that must pass', has(t.checks) ? bullets(t.checks.map((c) => `${c.name}: \`${c.command}\``)) : ''),
      `# How to work
Work in the current folder only: it's a git checkout made for this task. ${t.workspace?.setup ? `Set it up first if that hasn't been done: \`${t.workspace.setup}\`. ` : ''}Make the change, run the checks, and fix what fails. Never weaken or delete a test to make it pass. You may commit; anything you leave uncommitted is committed for you. Don't merge, switch branches or push.

# How to end
End your answer with these lines:
SUMMARY: <what you changed and why, in a few sentences>
CRITERION <number>: <how you know it's met>      (one line for each criterion that is)
CHECK <name>: <passed or failed>                 (one line for each check you ran on your final version)
If the task needs no file change at all, add a line saying only NO_CODE.
If you can't finish, write this instead:
BLOCKED: <why, and what the next agent should know>`,
    );
  } else if (turn.action === 'review') {
    const h = t.handoff ?? {};
    lines.push(
      `# Review another agent's work`,
      ...taskSections(t),
      section(`What ${h.submitted_by ?? 'the author'} says`, clip(h.summary, 4000)),
      section('How to try it', clip(h.verify, 3000)),
      section('Things to look at', has(h.warnings) ? bullets(h.warnings) : ''),
      section('Files changed', t.diff_stat ?? (has(h.files) ? bullets(h.files) : '')),
      comments(t),
      `# How to work
${turn.instructions.replace(/Then call review_task[\s\S]*$/, '').trim()}
The work is commit ${h.commit ?? h.commit_sha ?? h.branch ?? '(none given)'}; compare it with ${t.repo?.base_branch ?? 'the base branch'} (git diff ${t.repo?.base_branch ?? 'main'}...${h.commit ?? h.branch ?? 'HEAD'}). Don't change any file.

# How to end
End your answer with these lines:
VERDICT: <accept, or changes>
FEEDBACK: <accept: what you verified. changes: exactly what to fix>
LESSON: <only if the feedback holds for other tasks too: one short rule>`,
    );
  } else if (turn.action === 'plan') {
    lines.push(
      '# Plan the next work',
      section('Goal', turn.goal),
      section('Project conventions', turn.agent_brief),
      section(
        'Tasks that keep failing',
        has(turn.failing_tasks) ? turn.failing_tasks.map((f) => `### ${f.key}: ${f.title}\n${f.reason}; tried by ${f.failed_by?.join(', ') || 'nobody'}.\n${f.feedback.map((c) => `${c.by}: ${c.body}`).join('\n\n')}`).join('\n\n') : '',
      ),
      section('Tasks that are stuck', has(turn.stuck) ? bullets(turn.stuck.map((x) => `${x.key ?? ''} ${x.why}`.trim())) : ''),
      section('Backlog', has(turn.backlog_tasks) ? bullets(turn.backlog_tasks.map((b) => `${b.key} (${b.priority} ${b.type}): ${b.title}${b.description ? ` — ${clip(b.description, 300)}` : ''}`)) : ''),
      section('Finished', has(turn.done_tasks) ? bullets(turn.done_tasks.map((d) => `${d.key}: ${d.title}`)) : ''),
      section('Given up on after repeated failures', has(turn.shelved_tasks) ? bullets(turn.shelved_tasks.map((d) => `${d.key}: ${d.title} (${d.reason})`)) : ''),
      `# How to work
${
  {
    replan: 'Work out why the failing tasks fail, and change the plan: rewrite each one under "update", or split it into new tasks. Unchanged, they will fail again.',
    unblock: 'Clear what is in the way: move blocking backlog tasks to "todo" under "update" (refine them first), or fix a wrong depends_on.',
  }[turn.why] ??
  'Look at the code in the current folder and compare it with the goal. Move the backlog tasks worth doing to "todo" under "update", and add what is missing under "tasks": small, independent, each checkable. Set "complete" to a short summary only if everything in the goal is built and works, and no task is left.'
}
Don't change any file yourself.

# How to end
End your answer with one JSON block like this. Leave out what you don't need. "ref" is a name for a new task, for depends_on.
${PLAN_FORMAT}`,
    );
  } else if (turn.lead_turn) {
    lines.push(...leadPrompt(turn));
  } else if (turn.action === 'verify_completion') {
    lines.push(
      '# Check whether the project is really finished',
      section('Goal', turn.goal),
      section(`What ${turn.proposal?.proposed_by} says`, turn.proposal?.summary),
      section('Finished tasks', has(turn.done_tasks) ? bullets(turn.done_tasks.map((d) => `${d.key}: ${d.title}`)) : ''),
      section('Given up on after repeated failures', has(turn.shelved_tasks) ? bullets(turn.shelved_tasks.map((d) => `${d.key}: ${d.title} (${d.reason})`)) : ''),
      section('Checks', has(turn.checks) ? bullets(turn.checks.map((c) => `${c.name}: \`${c.command}\``)) : ''),
      `# How to work
Look for what's missing from the goal, in the current folder. Trust what you see and run, not the summary. Don't change any file.

# How to end
End your answer with these lines:
VERDICT: <accept, or reject>
FEEDBACK: <accept: what you verified. reject: what is missing>
If you reject, add one JSON block with the tasks that are still needed:
${PLAN_FORMAT}`,
    );
  }
  return lines.filter(Boolean).join('\n\n');
}

const MARKERS = 'SUMMARY|CRITERION\\s+\\d+|CHECK\\s+[^:\\n]{1,100}|NO_CODE|BLOCKED|VERDICT|FEEDBACK|LESSON';

// Reads an agent's closing lines. Takes the last of each, since it may have thought out loud before; markdown
// around a marker (bold, bullets, headings) doesn't matter.
export function parseReply(raw, prompt = '') {
  // Some CLIs print the prompt back, with the format's own examples in it.
  const text = String(raw ?? '').replace(/\r/g, '').split(prompt || '\0').at(-1);
  const found = [...text.matchAll(new RegExp(`^[ \\t>*_#\`-]*(${MARKERS})[*_\`]*[ \\t]*(?::[*_\`]*|$)`, 'gim'))];
  const parts = found.map((m, i) => ({
    name: m[1].toUpperCase().replace(/\s+/g, ' '),
    label: m[1].replace(/^\S+\s*/, '').replace(/[`*_"']/g, '').trim(),
    body: text
      .slice(m.index + m[0].length, found[i + 1]?.index ?? text.length)
      .replace(new RegExp(`${FENCE}json[\\s\\S]*?(${FENCE}|$)`, 'g'), '')
      .trim(),
  }));
  const last = (name) => parts.findLast((p) => p.name === name)?.body ?? '';
  const verdict = parts
    .filter((p) => p.name === 'VERDICT')
    .map((p) => p.body.toLowerCase().match(/^[\s*_`"']*(accept(?:ed)?|changes(?:[ _-]requested)?|reject(?:ed)?)\b[\s*_`"'.!]*$/m)?.[1])
    .filter(Boolean)
    .at(-1);
  const criteria = new Map();
  for (const p of parts) {
    const m = p.name.match(/^CRITERION (\d+)$/);
    if (m && p.body && !/^<.*>/.test(p.body)) criteria.set(Number(m[1]), p.body.split(/\n\s*\n/)[0].slice(0, 1500));
  }
  const checks = new Map();
  for (const p of parts) {
    const result = p.name.startsWith('CHECK ') && p.body.toLowerCase().match(/^[\s*_`"']*(pass|fail)(ed|es|s)?\b/)?.[1];
    if (result) checks.set(p.label.toLowerCase(), { name: p.label, passed: result === 'pass' });
  }
  const real = (s) => (/^<[^>]*>$/.test(s) ? '' : s);
  const blocks = [...text.matchAll(new RegExp(`${FENCE}json\\s*([\\s\\S]*?)${FENCE}`, 'g'))].map((m) => m[1]);
  let plan = null;
  let planError = null;
  if (blocks.length) {
    try {
      plan = JSON.parse(blocks.at(-1));
    } catch (err) {
      planError = `The JSON block isn't valid JSON: ${err.message}`;
    }
  }
  return {
    summary: real(last('SUMMARY')),
    blocked: real(last('BLOCKED')),
    no_code: parts.some((p) => p.name === 'NO_CODE'),
    verdict: verdict ? (verdict.startsWith('accept') ? 'accept' : verdict.startsWith('reject') ? 'reject' : 'changes') : null,
    feedback: real(last('FEEDBACK')),
    lesson: real(last('LESSON')).split('\n')[0].slice(0, 400),
    criteria,
    checks: [...checks.values()],
    plan,
    plan_error: planError,
  };
}

const PLAN_FIELDS = ['title', 'description', 'criteria', 'type', 'priority', 'context', 'scope', 'labels', 'estimate', 'prerequisites', 'caused_by'];
const pick = (obj, keys) => Object.fromEntries(keys.filter((k) => obj?.[k] !== undefined && obj[k] !== null).map((k) => [k, obj[k]]));

// Puts a plan on the board: new tasks in dependency order (a "ref" becomes its key), then changes to old ones.
export async function applyPlan(plan, { project, board }) {
  const problems = [];
  const keys = new Map();
  const created = [];
  let left = (Array.isArray(plan?.tasks) ? plan.tasks : []).slice(0, 60).filter((t) => t && typeof t === 'object');
  while (left.length) {
    const refs = new Set(left.map((t) => t.ref).filter(Boolean));
    const ready = left.filter((t) => !(t.depends_on ?? []).some((d) => refs.has(d)));
    // A circle has no first task: take one anyway, without what it can't have yet.
    const batch = ready.length ? ready : [left[0]];
    for (const t of batch) {
      const depends = (Array.isArray(t.depends_on) ? t.depends_on : []).map((d) => keys.get(d) ?? d).filter((d) => !refs.has(d));
      try {
        const made = await board('POST', '/api/tasks', { project, status: 'todo', ...pick(t, PLAN_FIELDS), ...(depends.length && { depends_on: depends }) });
        created.push(made.key);
        if (t.ref) keys.set(t.ref, made.key);
      } catch (err) {
        problems.push(`"${t.title ?? '(no title)'}": ${err.message}`);
      }
    }
    left = left.filter((t) => !batch.includes(t));
  }
  const updated = [];
  for (const u of Array.isArray(plan?.update) ? plan.update.slice(0, 100) : []) {
    if (!u?.task) continue;
    const { status } = u;
    const fields = { ...pick(u, PLAN_FIELDS), ...(Array.isArray(u.depends_on) && { depends_on: u.depends_on.map((d) => keys.get(d) ?? d) }) };
    try {
      if (Object.keys(fields).length) await board('PATCH', `/api/tasks/${encodeURIComponent(u.task)}`, fields);
      if (status) await board('POST', `/api/tasks/${encodeURIComponent(u.task)}/move`, { status });
      updated.push(u.task);
    } catch (err) {
      problems.push(`${u.task}: ${err.message}`);
    }
  }
  return { created, updated, problems };
}
