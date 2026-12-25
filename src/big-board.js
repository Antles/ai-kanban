// A board that is too long to be read, in a short form (B-014): what getBoard returns, cut until its JSON is under a limit. Whatever is cut
// says how much is left out and which tool reads it. What is next and what is under way goes last.

const DONE_SHOWN = 5;
// list_tasks gives this many unless told otherwise, and never more than the second number.
const LISTED = 200;
const MOST_LISTED = 1000;
// How long a text and a list in the project, a milestone or a task may be: at first, when that is too long, and when it still is after the
// finished work, the backlog and To Do have given way.
const ROOMY = { text: 1000, list: 20 };
const TIGHTER = [{ text: 400, list: 10 }, { text: 200, list: 5 }, { text: 80, list: 3 }];
const TIGHTEST = [{ text: 40, list: 1 }, { text: 20, list: 0 }];
// No setting shorter than this is ever cut, and nothing in the task that is next gets shorter than the second.
const SHORT_SETTING = 100;
const NEXT_UP = { text: 80, list: 3 };
const WHOLE = new Set(['key', 'required_fields', 'allowed_estimates']);

const length = (value) => JSON.stringify(value).length;

function cutText(value, max) {
  if (value.length <= max) return value;
  const head = value.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');
  const cut = `${head}… [${value.length - head.length} characters left out]`;
  return length(cut) < length(value) ? cut : value;
}

// The first entries, then one that says how many more there are. The whole list where that would be no shorter.
function cutList(entries, max, read) {
  if (entries.length <= max) return entries;
  const cut = [...entries.slice(0, max), { left_out: entries.length - max, read }];
  return length(cut) < length(entries) ? cut : entries;
}

// A copy of the value with every long text and list in it cut.
function trim(value, max, read) {
  if (typeof value === 'string') return cutText(value, max.text);
  if (Array.isArray(value)) return cutList(value.map((v) => trim(v, max, read)), max.list, read);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, WHOLE.has(key) ? v : trim(v, max, read)]));
}

// board: what getBoard returns, which stays as it is. summary: makes one task short.
export function shortBoard(board, { summary, limit = 50_000 }) {
  const project = board.project.key;
  const whole = length(board);
  const read = (tool, args) => ({ tool, arguments: { project, ...args } });
  const full = read('get_board', { full: true });
  const readTask = (key) => ({ tool: 'get_task', arguments: { task: key } });
  const shortened = `This is the short form of the board: the whole one is ${whole} characters, and get_board with full: true gives it.`;

  const columns = board.columns.map((column) => {
    const latest = column.status === 'done' && [...column.tasks].sort((a, b) => String(b.completed_at ?? '').localeCompare(String(a.completed_at ?? ''))).slice(0, DONE_SHOWN);
    return { ...column, count: column.tasks.length, tasks: (latest || column.tasks).map(summary) };
  });
  const epics = board.epics.map((e) => ({ entry: { ...summary(e), tasks: e.progress.total, done: e.progress.done }, finished: e.status === 'done', at: e.completed_at ?? e.updated_at, read: readTask(e.key) }));
  const milestones = board.milestones.map((m) => ({ entry: m, finished: m.status === 'closed', at: m.updated_at, read: full }));
  const sprints = board.sprints.map((s) => ({ entry: s, finished: s.status === 'completed', at: s.completed_at ?? s.updated_at, read: full }));

  // What is shown: how long texts and lists may be, and how many entries each kind of list keeps.
  const show = { ...ROOMY, finished: Infinity, backlog: Infinity, todo: Infinity, open: Infinity, keysOnly: false, done: DONE_SHOWN, underWay: Infinity };

  // Epics, milestones or sprints: the open ones, and the finished ones that changed last, in the order they came in.
  const group = (items, tool) => {
    const newest = items.filter((i) => i.finished).sort((a, b) => String(b.at).localeCompare(String(a.at)));
    const kept = new Set([...newest.slice(0, show.finished), ...items.filter((i) => !i.finished).slice(0, show.open)]);
    const entries = items.filter((i) => kept.has(i)).map((i) => trim(i.entry, show, i.read));
    return kept.size < items.length ? [...entries, { left_out: items.length - kept.size, read: read(tool) }] : entries;
  };

  // list_tasks also lists the epics that have this status, so they count towards its limit.
  const readColumn = ({ status, count }) => {
    const listed = count + board.epics.filter((e) => e.status === status).length;
    if (listed > MOST_LISTED) return full;
    return read('list_tasks', { status, ...(listed > LISTED && { limit: listed }) });
  };

  const column = (c) => {
    const max = { backlog: show.backlog, todo: show.todo, done: show.done }[c.status] ?? show.underWay;
    let others = 0;
    const kept = c.tasks.filter((t) => t.key === board.next_up || others++ < max);
    const keysOnly = show.keysOnly && (c.status === 'in_progress' || c.status === 'review') && kept.length > 0;
    const tasks = kept.map((t) => {
      if (keysOnly) return { key: t.key };
      const atLeast = t.key === board.next_up ? { text: Math.max(show.text, NEXT_UP.text), list: Math.max(show.list, NEXT_UP.list) } : show;
      return trim(t, atLeast, readTask(t.key));
    });
    const leftOut = c.count - tasks.length;
    return {
      status: c.status,
      name: c.name,
      count: c.count,
      tasks,
      ...(leftOut > 0 && { left_out: leftOut }),
      ...(keysOnly && { keys_only: true }),
      ...((leftOut > 0 || keysOnly) && { read: readColumn(c) }),
    };
  };

  const build = () => ({
    project: { shortened, ...trim(board.project, { text: Math.max(show.text, SHORT_SETTING), list: show.list }, full) },
    milestones: group(milestones, 'list_milestones'),
    epics: group(epics, 'list_epics'),
    sprints: group(sprints, 'list_sprints'),
    next_up: board.next_up,
    ...(board.next_up_reasons && { next_up_reasons: trim(board.next_up_reasons, show, full) }),
    columns: columns.map(column),
  });

  const fits = () => length(build()) < limit;
  const tighten = (levels) => {
    for (const level of levels) {
      if (fits()) return;
      Object.assign(show, level);
    }
  };
  // Keeps as many entries of one kind as there is room for.
  const keep = (kind, most) => {
    if (fits()) return;
    let low = 0;
    let high = most;
    while (low < high) {
      show[kind] = Math.ceil((low + high) / 2);
      if (fits()) low = show[kind];
      else high = show[kind] - 1;
    }
    show[kind] = low;
  };
  const most = (status) => columns.find((c) => c.status === status)?.tasks.length ?? 0;
  const groups = [epics, milestones, sprints];

  // What gives way, in this order.
  tighten(TIGHTER);
  keep('finished', Math.max(...groups.map((g) => g.filter((i) => i.finished).length)));
  keep('backlog', most('backlog'));
  keep('todo', most('todo'));
  keep('open', Math.max(...groups.map((g) => g.filter((i) => !i.finished).length)));
  tighten(TIGHTEST);
  tighten([{ keysOnly: true }]);
  keep('done', DONE_SHOWN);
  // Only on a board with thousands of tasks under way: their keys alone don't fit.
  keep('underWay', Math.max(most('in_progress'), most('review')));
  return build();
}
