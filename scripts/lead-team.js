// The team of a lead while it runs (KB-156). The board holds the one that is wanted: the participants of the loop that name a CLI. This follows
// it: it starts an agent that is new there, lets one that is gone finish its turn, and tells the board which ones it can't start and why.
//
// The board can only choose among what this computer knows already. A CLI is one of scripts/agents.js or of the person's own agents.json, and
// how it is started is written there and nowhere else. A model has to be one that the CLI lists, or that the person named themselves.
import { createHash, randomUUID } from 'node:crypto';
import os from 'node:os';
import { agentSpec, askSignIn, howItPays, limitsOf, modelsOf } from './agents.js';
import { rest } from './board-fetch.js';
import { identityOf } from './runner.js';

const LOOK_MS = 10_000;
// One that can't be started is tried again after this long, or as soon as its entry on the board is another one.
const AGAIN_MS = 5 * 60_000;
// How a worker ends when starting it again at once would only give the same.
const FAILED = ['refused', 'missing', 'broken', 'limit'];

const lower = (name) => String(name).toLowerCase();
const same = (a, b) => lower(a) === lower(b);

// ------------------------------------------------------------------ the list

// What the board keeps of the agents that a program was started with.
export const seatsOf = (specs, agents) =>
  specs.map((s) => ({ agent: s.agent, cli: s.kind, ...(s.model && s.model !== agents[s.kind]?.model && { model: s.model }), ...(s.roles && { roles: s.roles }), ...(s.provider && { provider: s.provider }) }));

// A team in one line, so that two can be compared: ann=claude:opus, bob=codex(review).
export const inWords = (seats) =>
  seats.map((s) => `${s.agent}${s.cli ? `=${s.cli}` : ''}${s.model ? `:${s.model}` : ''}${s.roles && s.roles.length < 3 ? `(${[...s.roles].sort().join('+')})` : ''}`).sort().join(', ');

// The agents that a program brings by itself for the final review of a lead's rounds (finalReviewers in loop-bridge.js). Nobody names them when a
// lead starts, so a team that has them isn't a changed one.
const isBrought = (seat) => seat.roles?.join() === 'final' && /^final-review(-\d+)?$/i.test(seat.agent);
export const broughtSeats = (seats) => seats.filter(isBrought);
export const namedSeats = (seats) => seats.filter((s) => !isBrought(s));

// Whether somebody changed the team on the board since a program was started with a list.
export const changedOnBoard = (loop) => Boolean(loop.team?.started_with) && inWords(namedSeats(loop.participants)) !== loop.team.started_with;

// The team that a start goes on with. The same list as last time is only a restart, so what was changed on the board since then stands.
// Another list is what somebody wants now.
export function teamAtStart(loop, seats) {
  const had = loop.participants ?? [];
  const names = (list) => list.map((p) => lower(p.agent)).sort().join('\n');
  if (!had.length || loop.config?.mode !== 'lead') return seats;
  if (loop.team?.started_with) return loop.team.started_with === inWords(seats) ? had : seats;
  // From before the board knew the CLIs: the roles that somebody set there stay.
  return names(had) === names(seats) ? had.map((p) => ({ ...seats.find((s) => same(s.agent, p.agent)), ...p })) : seats;
}

export const isSeat = (a, b) => same(a.agent, b.agent) && a.cli === b.cli && (a.model ?? '') === (b.model ?? '');

// Which program this is, for the board: the same one after a restart on the same machine.
export function programId(opts) {
  const { machine } = identityOf(opts) ?? {};
  return machine ? createHash('sha256').update(`${machine}\n${opts.workDir}`).digest('hex').slice(0, 32) : randomUUID();
}

// ------------------------------------------------------------------ what may be started

// Neither can be taken for an option, or for the end of a string in a CLI's settings.
const NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._@-]{0,63}$/u;
const MODEL = /^[A-Za-z0-9][\w.:/@+[\]-]{0,119}$/;
const KNOWN = ['agent', 'cli', 'model', 'roles', 'provider'];

// What to start for an entry of the board: {spec}, or {why, reason, fix} when it can't be. given: the entries that the person started this
// program with, which need no check. find(cli) gives the CLIs that are known here.
export async function specFor(entry, { find, given = [], exec }) {
  const no = (reason, fix) => ({ why: 'refused', reason, fix });
  const odd = Object.keys(entry).filter((k) => !KNOWN.includes(k));
  if (odd.length) return no(`its entry has something that isn't known here: ${odd.join(', ')}`, 'give it only a name, a CLI, a model and roles');
  const { agent, cli, model } = entry;
  const mine = given.some((g) => isSeat(g, entry));
  if (!mine && !NAME.test(agent)) return no('its name has characters in it that a name can’t have here', 'use letters, digits, spaces, dots and dashes');
  const agents = find(cli);
  let spec;
  try {
    spec = agentSpec(cli, agents);
  } catch {
    return no(`no agent CLI "${cli}" is known here. Known: ${Object.keys(agents).join(', ')}`, 'choose one of those, or add it to agents.json on the computer that runs the lead');
  }
  if (!spec.headless) return no(`${spec.label} can't run without a window`, 'choose another CLI');
  if (model && model !== spec.model && !mine) {
    if (!MODEL.test(model)) return no(`"${model.slice(0, 60)}" isn't the name of a model`, 'choose a model by its name');
    if (!spec.headless.some((a) => /\{model(_args)?\}/.test(a))) return no(`${spec.label} is started without a model here, so one can't be chosen`, 'leave out the model');
    if (!given.some((g) => g.cli === spec.kind && g.model === model)) {
      const is = await askSignIn(spec, exec);
      if (is !== 'ready') return { why: is, reason: is === 'missing' ? `${spec.bin} isn't installed or isn't on the PATH` : 'its CLI is signed out', fix: is === 'missing' ? `install ${spec.label}, or put ${spec.bin} on the PATH` : (spec.signed_out?.fix ?? 'sign in') };
      const names = await modelsOf(spec, (bin, args) => exec(bin, args, { env: spec.env, timeout: 30_000 }));
      if (!names) return no(`nobody can tell which models ${spec.label} has`, `list them as "models" for ${spec.kind} in agents.json, or leave out the model`);
      if (!names.length) return no(`${spec.label} didn't say which models it has`, 'leave out the model, or wait: it is asked again');
      if (!names.includes(model)) return no(`${spec.label} has no model "${model}". It has: ${names.slice(0, 20).join(', ')}${names.length > 20 ? ' and others' : ''}`, 'choose one of those');
    }
  }
  return { spec: { ...spec, agent, ...(model && { model }) } };
}

// ------------------------------------------------------------------ what this computer has

// How long the list of CLIs is good for. Asking costs no usage, and somebody may install or sign in one while the lead runs.
const LIST_MS = 10 * 60_000;

async function listed(agents, exec) {
  const ask = (spec) => (bin, args) => exec(bin, args, { env: spec.env, timeout: 30_000 });
  return Promise.all(
    Object.values(agents)
      .filter((spec) => spec.headless)
      .map(async (spec) => {
        const state = await askSignIn(spec, exec).catch(() => 'missing');
        const models = state === 'ready' ? await modelsOf(spec, ask(spec)).catch(() => null) : null;
        const pays = state === 'ready' ? await howItPays(spec, ask(spec)).catch(() => 'unknown') : 'unknown';
        return { cli: spec.kind, label: spec.label, ...(spec.provider && { provider: spec.provider }), state, ...(models?.length && { models }), pays, limits: limitsOf(spec) };
      }),
  );
}

// The load of this computer and the CLIs that it has, for the lead to decide on its team with. agents() gives the CLIs that are known now.
// It never waits: the list is asked for on the side, and goes along once it is there.
export function hostFacts({ agents, exec, now = Date.now, cpus = os.cpus().length || 1, load = () => os.loadavg()[0] }) {
  let clis = null;
  let at = -Infinity;
  let asking = false;
  return () => {
    if (!asking && now() - at >= LIST_MS) {
      asking = true;
      at = now();
      listed(agents(), exec)
        .then((list) => (clis = list), () => {})
        .finally(() => (asking = false));
    }
    // Windows reports no load at all.
    const busy = load();
    return { cpus, ...(busy > 0 && { load_per_cpu: busy / cpus }), ...(clis && { clis }) };
  };
}

// ------------------------------------------------------------------ following it

// The state of one worker: it stops when all do, or when it alone is to.
const ownState = (all) => {
  let own = false;
  return {
    get stopping() {
      return own || all.stopping === true;
    },
    set stopping(value) {
      own = value;
    },
  };
};

// Runs agents until the lead stops, and has those run that the board wants. Returns how each one ended.
//   specs    the agents to begin with, checked already
//   team     what the board said first
//   open     entry → {spec} or {why, reason, fix}
//   work     (spec, state) → runs one agent until it ends, and says how
//   sync     tells the board who runs and who can't be started, and gets the team that is wanted
export async function followTeam({ specs, seats: entries, team, open, work, sync, state, signal, log, host = () => null, every = LOOK_MS, again = AGAIN_MS, now = Date.now }) {
  const seats = new Map(); // agent → {agent, entry, spec, its, done, out?, at?}
  const cant = new Map(); // agent → {agent, entry, why, reason, fix, at}
  const ended = new Map(); // agent → how it ended, in the order in which they began
  let bell = new AbortController();
  const ring = () => bell.abort();
  signal?.addEventListener('abort', ring);

  const begin = (entry, spec) => {
    const seat = { agent: spec.agent, entry, spec, its: ownState(state) };
    seats.set(lower(spec.agent), seat);
    if (!ended.has(lower(spec.agent))) ended.set(lower(spec.agent), null);
    seat.done = work(spec, seat.its).then((out) => {
      Object.assign(seat, { out, at: now() });
      ended.set(lower(spec.agent), { agent: spec.agent, ...out });
      ring();
    });
  };

  // Ends those that aren't wanted any more, each after its turn, and starts those that are new.
  async function look({ participants }) {
    const wanted = new Map(participants.filter((p) => p.cli).map((p) => [lower(p.agent), p]));
    for (const [name, seat] of seats) {
      const want = wanted.get(name);
      const stays = Boolean(want) && isSeat(want, seat.entry);
      if (seat.out) {
        if (!stays || !FAILED.includes(seat.out.ended) || now() - seat.at >= again) seats.delete(name);
      } else if (!stays && !seat.its.stopping) {
        seat.its.stopping = true;
        log(seat.agent, want ? `is to be ${want.cli}${want.model ? ` (${want.model})` : ''} from now on, and changes after its turn` : 'was taken out of the team, and leaves after its turn');
      } else if (stays && !state.stopping) seat.its.stopping = false; // Wanted again before its turn was over.
    }
    for (const [name, no] of cant) if (!wanted.has(name) || !isSeat(wanted.get(name), no.entry)) cant.delete(name);
    for (const [name, entry] of wanted) {
      if (seats.has(name) || state.stopping || signal?.aborted) continue;
      const known = cant.get(name);
      if (known && now() - known.at < again) continue;
      const got = await open(entry).catch((err) => ({ why: 'broken', reason: err.message, fix: '' }));
      if (got.spec) {
        cant.delete(name);
        log(entry.agent, `joins the team (${got.spec.label}${got.spec.model ? `, ${got.spec.model}` : ''})`);
        begin(entry, got.spec);
      } else {
        if (known?.reason !== got.reason) log(entry.agent, `isn't started: ${got.reason}${got.fix ? `. To put that right: ${got.fix}` : ''}`);
        cant.set(name, { agent: entry.agent, entry, ...got, at: now() });
      }
    }
  }

  const report = () => ({
    running: [...seats.values()].filter((s) => !s.out).map((s) => ({ agent: s.agent, cli: s.spec.kind, ...(s.spec.provider && { provider: s.spec.provider }) })),
    cant: [
      ...[...cant.values()].map(({ agent, why, reason, fix }) => ({ agent, why, reason: reason.slice(0, 600), ...(fix && { fix: fix.slice(0, 300) }) })),
      ...[...seats.values()].filter((s) => FAILED.includes(s.out?.ended)).map((s) => ({ agent: s.agent, why: s.out.ended === 'limit' ? 'usage' : s.out.ended, reason: String(s.out.reason ?? '').slice(0, 600) })),
    ],
  });
  const tell = async (more = {}) => {
    try {
      const facts = host();
      const said = await sync({ ...report(), ...(facts && { host: facts }), ...more });
      trouble = '';
      return said;
    } catch (err) {
      // Agents that work go on, and wait for the board by themselves.
      if (err.message !== trouble) log('bridge', `can't ask the board for the team (${err.message}); trying again`);
      trouble = err.message;
      return null;
    }
  };
  let trouble = '';

  for (const spec of specs) begin(entries.find((e) => same(e.agent, spec.agent)), spec);
  let lost = false;
  while (!state.stopping && !signal?.aborted) {
    if (team && team.status !== 'running') break; // Its agents hear of that themselves.
    if (team && !team.follows) {
      // This machine slept, say, and another one took over. Two programs would have an agent work twice under one name.
      if (!lost) log('bridge', 'another program runs the agents of this lead now, so those of this one leave after their turns');
      for (const [name, seat] of seats) seat.out ? seats.delete(name) : (seat.its.stopping = true);
      cant.clear();
    } else if (team) await look(team);
    lost = Boolean(team) && !team.follows;
    if (seats.size && !cant.size && [...seats.values()].every((s) => FAILED.includes(s.out?.ended))) break;
    if (bell.signal.aborted) bell = new AbortController();
    if (team && [...seats.values()].some((s) => s.out && !FAILED.includes(s.out.ended))) ring(); // One ended meanwhile.
    // In short steps: nothing rings when somebody presses Ctrl-C.
    for (let left = every; left > 0 && !state.stopping && !bell.signal.aborted; left -= 1000) await rest(Math.min(left, 1000), bell.signal);
    if (state.stopping || signal?.aborted) break;
    team = await tell();
  }
  await Promise.all([...seats.values()].map((s) => s.done));
  signal?.removeEventListener('abort', ring);
  await tell({ ends: true });
  return ended.size ? [...ended.values()] : [{ agent: null, ended: state.stopping || signal?.aborted ? 'asked' : (team?.status ?? 'asked') }];
}
