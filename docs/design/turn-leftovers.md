# How can a turn's leftovers be recognised?

This is the first half of B-018 (KB-220). It was measured on 25 December 2026 on one Mac (macOS 26.6.2, Node 24.15), with the code at 7b84ca0. No agent CLI was used: stubs took the place of the CLI in `runCli`, and started the jobs that a turn could leave behind. What real CLIs leave behind is KB-221.

Why it is needed: [leftover-programs.md](leftover-programs.md) found that a background job of an agent CLI outlives its turn.

**With the stand-ins, neither way finds every job, and neither matched a stranger.**

- **The mark** (a variable in the turn's environment, read back with `ps -E`) found every Node job, however it was started. It found no `/bin/sleep` job: macOS shows no environment for that program, so the answer is unknown, which counts as not the turn's.
- **The tree** (every descendant written down while `runCli` runs, as pid and start time) found system and Node jobs alike, as long as their parents lived until a look. It found none whose parent had ended before one, and `nohup` through a shell that ends at once was such a case.
- **Both together** still miss a system program whose parent ends between two looks.

## The two ways

- **Mark:** `AIKANBAN_TURN=<value of its own for each turn>`, given to `runCli` in the command's `env`. The name must not begin with `KANBAN_`, which `apartEnv` and `childEnv` both drop. `ps -E` prints the environment after the arguments. Where it adds nothing to them, the probe says unknown.
- **Tree:** from the CLI's pid on, a `ps -A` again and again while `runCli` runs, with 100 ms between one look and the next, which made a look every 0.2 to 0.4 s. A program is written down when its parent is one that was written down before, with the same start time. Afterwards, a program is the turn's if its pid and start time are among those.

## The stand-ins

Each was run twice: as a system job (`/bin/sleep`) and as a Node job. Each job has a length or an argument of its own.

| Turn | Stand-in | How the stub started the job |
|---|---|---|
| A | detached | `spawn` with `detached` |
| A | nohup | a detached `/bin/sh` that runs `nohup <job> &` and ends |
| A | childEnv | `spawn` with `detached` and `childEnv(process.env)`, as the runner starts its checks |
| B | detached | as in A, while turn A ran, with a mark of its own |
| apart | apart | the turn has `apart: true`, so its environment is made by `apartEnv` |
| gap | gap | a `/bin/sh` that runs `<job> &` and ends. The first look comes only after that. |
| none | outside | started by the probe itself, not by any turn, and without a mark |

The four turns ran at the same time.

## Does the way know the job as its turn's?

| Stand-in | Mark: `/bin/sleep` | Mark: Node | Tree: `/bin/sleep` | Tree: Node |
|---|---|---|---|---|
| detached (turn A) | unknown | yes | yes | yes |
| nohup through an exiting `/bin/sh` | unknown | yes | **no** | **no** |
| job under `childEnv` | unknown | yes | yes | yes |
| detached (turn B, at the same time) | unknown | yes | yes | yes |
| `apart: true` turn | unknown | yes | yes | yes |
| parent ended before the first look | unknown | yes | **no** | **no** |

The same in five runs of the same script, and in the run below.

## Did it match a stranger?

No, with neither way.

| Stranger | Mark | Tree |
|---|---|---|
| Outside `/bin/sleep` | unknown (not matched) | no |
| Outside Node job | no | no |
| The other concurrent turns' jobs | 0 matched | 0 matched |
| The board (the program that listens on its port) | no | no |
| The probe itself | no | no |
| Every other program on the machine | 0 matched | 0 matched |

The board of this machine runs in a container, so its own processes are not programs of macOS, and neither way can reach them. The one asked about is Docker's program that listens on the board's port.

## Raw lines

The output of one run of the script below, taken from this file with the command under "Repeat it". Columns of the jobs: pid, parent, group, start (UTC), command.

```text
turn A: exit code 0, 20 looks, 5 programs written down
turn apart: exit code 0, 20 looks, 3 programs written down
turn B: exit code 0, 21 looks, 3 programs written down
turn gap: exit code 0, 20 looks, 1 programs written down

== Jobs after the turns returned (pid ppid pgid start command)
A     detached sleep 43938     1 43938 Sat Dec 26 01:17:23 2026     /bin/sleep 300.76140
A     detached node  43972     1 43972 Sat Dec 26 01:17:23 2026     node -e setTimeout(()=>{},300000) 300.78134
A     nohup    sleep 43988     1 43979 Sat Dec 26 01:17:23 2026     /bin/sleep 300.27882
A     nohup    node  44001     1 43991 Sat Dec 26 01:17:23 2026     node -e setTimeout(()=>{},300000) 300.44759
A     childEnv sleep 44002     1 44002 Sat Dec 26 01:17:23 2026     /bin/sleep 300.16389
A     childEnv node  44004     1 44004 Sat Dec 26 01:17:23 2026     node -e setTimeout(()=>{},300000) 300.53200
B     detached sleep 44027     1 44027 Sat Dec 26 01:17:23 2026     /bin/sleep 300.59125
B     detached node  44028     1 44028 Sat Dec 26 01:17:23 2026     node -e setTimeout(()=>{},300000) 300.71626
apart apart    sleep 44029     1 44029 Sat Dec 26 01:17:23 2026     /bin/sleep 300.83752
apart apart    node  44126     1 44126 Sat Dec 26 01:17:23 2026     node -e setTimeout(()=>{},300000) 300.98246
gap   gap      sleep 44147     1 44146 Sat Dec 26 01:17:23 2026     /bin/sleep 300.11364
gap   gap      node  44185     1 44171 Sat Dec 26 01:17:23 2026     node -e setTimeout(()=>{},300000) 300.74800
none  outside  sleep 43678 43294 43678 Sat Dec 26 01:17:23 2026     /bin/sleep 300.83498
none  outside  node  43680 43294 43680 Sat Dec 26 01:17:23 2026     node -e setTimeout(()=>{},300000) 300.66363

== Does the way know the job as its turn's? (turn how kind: mark, tree)
A     detached sleep pid 43938: mark unknown, tree yes
A     detached node  pid 43972: mark yes, tree yes
A     nohup    sleep pid 43988: mark unknown, tree no
A     nohup    node  pid 44001: mark yes, tree no
A     childEnv sleep pid 44002: mark unknown, tree yes
A     childEnv node  pid 44004: mark yes, tree yes
B     detached sleep pid 44027: mark unknown, tree yes
B     detached node  pid 44028: mark yes, tree yes
apart apart    sleep pid 44029: mark unknown, tree yes
apart apart    node  pid 44126: mark yes, tree yes
gap   gap      sleep pid 44147: mark unknown, tree no
gap   gap      node  pid 44185: mark yes, tree no

== Strangers asked about, for every turn
mark outside sleep, pid 43678: A unknown, B unknown, apart unknown, gap unknown
tree outside sleep, pid 43678: A no, B no, apart no, gap no
mark outside node, pid 43680: A no, B no, apart no, gap no
tree outside node, pid 43680: A no, B no, apart no, gap no
mark listener on port 8080 (com.docker.backe), pid 82505: A no, B no, apart no, gap no
tree listener on port 8080 (com.docker.backe), pid 82505: A no, B no, apart no, gap no
mark the probe itself, pid 43294: A no, B no, apart no, gap no
tree the probe itself, pid 43294: A no, B no, apart no, gap no
mark turn A against the 6 jobs of the other turns: 0 matched
mark turn B against the 10 jobs of the other turns: 0 matched
mark turn apart against the 10 jobs of the other turns: 0 matched
mark turn gap against the 10 jobs of the other turns: 0 matched
tree turn A against the 6 jobs of the other turns: 0 matched
tree turn B against the 10 jobs of the other turns: 0 matched
tree turn apart against the 10 jobs of the other turns: 0 matched
tree turn gap against the 10 jobs of the other turns: 0 matched

== Every program on the machine: what each way matches that is not a job of that turn
619 programs, environment unreadable for 456
mark turn A: 3 matched, 3 of them its 6 jobs, 0 strangers
mark turn B: 1 matched, 1 of them its 2 jobs, 0 strangers
mark turn apart: 1 matched, 1 of them its 2 jobs, 0 strangers
mark turn gap: 1 matched, 1 of them its 2 jobs, 0 strangers
tree turn A: 4 matched, 4 of them its 6 jobs, 0 strangers
tree turn B: 2 matched, 2 of them its 2 jobs, 0 strangers
tree turn apart: 2 matched, 2 of them its 2 jobs, 0 strangers
tree turn gap: 0 matched, 0 of them its 2 jobs, 0 strangers

strangers matched: 0

2026-12-26T01:17:44.901Z: 14 stand-ins noted, 0 still there
```

## Repeat it

This takes under a minute, needs a `ps` that works (not in a sandbox that refuses it) and uses no agent CLI. From the top of the repo:

```sh
T=$(mktemp -d)
sed -n '/^```js$/,/^```$/p' docs/design/turn-leftovers.md | sed '1d;$d' > "$T/probe.mjs"
node "$T/probe.mjs"        # or: node "$T/probe.mjs" <port of the board>
```

It should end with `strangers matched: 0`, and with the line that says none of its stand-ins is still there. If it is stopped halfway, the stand-ins end by themselves after 300 seconds.

## What this can't show

- **Real CLIs.** Whether a CLI's shell tool keeps the mark in the environment of what it starts, and how long its shells live, is for KB-221. A job that is started with a cleared environment (`env -i`) would have no mark; that was not tried.
- **Other system programs.** Of the programs of macOS, only `/bin/sleep` was a job here. The environment was unreadable for most programs on the machine, which includes those of other users.
- **Linux and Windows.** Neither was tried. The ways of reading an environment differ there.
- **Timing.** The gap turn holds the first look back on purpose. For `nohup`, nothing was held back, but whether a look falls into the few milliseconds of the shell is chance.
- **Whether a match is unwanted.** Whatever a turn starts inherits its mark, also what is meant to go on, such as a board that the turn restarts.

## The script

```js
// What did a turn leave behind? Tries two ways of telling, with stand-in jobs and no agent CLI. Run it from the top of the repo:
//   node <folder>/probe.mjs [port of the board, default 8080]
// It never prints or keeps the environment of a program: only whether the mark is in it. Takes about half a minute. Times are UTC.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const from = (file) => pathToFileURL(path.resolve('scripts', file)).href;
const { runCli } = await import(from('loop-worker.js'));

// Not KANBAN_*: apartEnv and childEnv both drop those.
const MARK = 'AIKANBAN_TURN';
delete process.env[MARK];

const here = path.dirname(fileURLToPath(import.meta.url));
const port = process.argv[2] ?? '8080';
const clean = (text) => String(text).replaceAll(process.execPath, 'node').replaceAll(os.homedir(), '~');
// A failure gives '' or what was printed, and never an error that carries the output along.
const run = (bin, args) => {
  try {
    return execFileSync(bin, args, { encoding: 'utf8', env: { PATH: process.env.PATH, LC_ALL: 'C', TZ: 'UTC0' }, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }).replace(/\n$/, '');
  } catch (err) {
    return String(err.stdout ?? '').replace(/\n$/, '');
  }
};
const LINE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\w{3} \w{3}\s+\d+ [\d:]+ \d{4})\s+(.*)$/;
const list = (...which) =>
  run('ps', [...which, '-ww', '-o', 'pid=,ppid=,pgid=,lstart=,args=']).split('\n').flatMap((line) => {
    const [, pid, ppid, pgid, start, args] = LINE.exec(line) ?? [];
    return pid ? [{ pid: +pid, ppid: +ppid, pgid: +pgid, start: start.replace(/\s+/g, ' '), args, line: line.trim() }] : [];
  });
const look = (pid) => list('-p', String(pid))[0];
const program = (pid) => path.basename(run('ps', ['-o', 'ucomm=', '-p', String(pid)]).trim()) || '(gone)';

// ---- Way 1: the mark. ps -E prints the environment after the arguments. Where it adds nothing, the environment can't be read.
function environment(pid) {
  const one = (...more) => run('ps', [...more, '-ww', '-o', 'command=', '-p', String(pid)]);
  const args = one();
  const all = one('-E');
  if (!args || !all.startsWith(args) || !all.slice(args.length).trim()) return null;
  return all.slice(args.length);
}
// 'yes', 'no' or 'unknown' for each value asked about. The environment goes no further than this.
function marked(pid, values) {
  const env = environment(pid);
  return values.map((value) => (env === null ? 'unknown' : ` ${env.trim()} `.includes(` ${MARK}=${value} `) ? 'yes' : 'no'));
}

// ---- Way 2: the tree. Looks while the turn runs and writes down every descendant as pid and start time.
function recorder(root, known) {
  const all = list('-A');
  const here = new Map(all.map((p) => [p.pid, p]));
  if (!known.size && here.has(root)) known.set(root, here.get(root).start);
  for (let more = true; more; ) {
    more = false;
    for (const p of all) {
      // The parent has to be the one that was written down, not a later program with its number.
      if (known.get(p.pid) === p.start || !known.has(p.ppid) || here.get(p.ppid)?.start !== known.get(p.ppid)) continue;
      known.set(p.pid, p.start);
      more = true;
    }
  }
}

// ---- The stand-in jobs. Each has a length of its own, so that ps can tell it from every other program.
const jobs = [];
function job(turn, how, kind) {
  let s;
  do s = `300.${Math.floor(Math.random() * 90000) + 10000}`;
  while (jobs.some((j) => j.s === s));
  const argv = kind === 'sleep' ? ['/bin/sleep', s] : [process.execPath, '-e', 'setTimeout(()=>{},300000)', s];
  const j = { turn, how, kind, s, argv, args: argv.join(' ') };
  jobs.push(j);
  return j;
}
const both = (turn, how) => ['sleep', 'node'].map((kind) => job(turn, how, kind));

// The stub in the place of the CLI: starts its jobs in the ways asked for, stays 4 seconds and ends.
const STUB = `
const { spawn } = await import('node:child_process');
const fs = await import('node:fs');
const { jobs, gone, childEnvFrom } = JSON.parse(process.argv[1]);
const { childEnv } = childEnvFrom ? await import(childEnvFrom) : {};
const quote = (a) => "'" + a + "'";
const viaShell = (argv, how) => new Promise((done) => spawn('/bin/sh', ['-c', how(argv.map(quote).join(' '))], { detached: true, stdio: 'ignore' }).on('exit', done));
for (const { how, argv } of jobs) {
  const detached = (env) => spawn(argv[0], argv.slice(1), { detached: true, stdio: 'ignore', env }).unref();
  if (how === 'detached' || how === 'apart') detached(process.env);
  if (how === 'childEnv') detached(childEnv(process.env));
  if (how === 'nohup') await viaShell(argv, (c) => 'nohup ' + c + ' >/dev/null 2>&1 &');
  if (how === 'gap') await viaShell(argv, (c) => c + ' >/dev/null 2>&1 &');
}
if (gone) fs.writeFileSync(gone, '');
setTimeout(() => {}, 4000);
`;

async function turn(name, { apart = false, gone = null } = {}) {
  const value = `${name}-${process.pid}-${Math.floor(Math.random() * 1e9)}`;
  const known = new Map();
  const given = JSON.stringify({ jobs: jobs.filter((j) => j.turn === name).map(({ how, argv }) => ({ how, argv })), gone, childEnvFrom: from('runner.js') });
  let root = null;
  let over = false;
  let looks = 0;
  let watching = null;
  const out = await runCli(
    { bin: process.execPath, args: ['--input-type=module', '-e', STUB, given], env: { [MARK]: value }, apart },
    {
      cwd: here,
      timeoutMs: 60_000,
      started: (pid) => {
        root = pid;
        watching = (async () => {
          while (!over) {
            // In the gap turn the first look comes only when the parent in between has ended.
            if (!gone || fs.existsSync(gone)) {
              recorder(root, known);
              looks++;
            }
            await wait(100);
          }
        })();
      },
    },
  );
  over = true;
  await watching;
  console.log(`turn ${name}: exit code ${out.code}, ${looks} looks, ${known.size} programs written down${out.left ? `. ${out.left}` : ''}`);
  if (out.code !== 0) console.log(out.stderr.slice(-500));
  return { name, value, known };
}

// Ends the stand-ins one by one, by pid, and only if the start time and the command still match.
async function end(noted) {
  for (const { pid, start, args } of noted) {
    const now = look(pid);
    if (now?.start !== start || now.args !== args) continue;
    process.kill(pid, 'SIGTERM');
  }
  await wait(1000);
}

// Every stand-in that is seen is noted, with its start time, the first time.
const seen = new Map();
const found = () => {
  const all = list('-A');
  return jobs.map((j) => {
    const mine = all.filter((p) => p.args === j.args);
    for (const p of mine) if (!seen.has(p.pid)) seen.set(p.pid, p);
    return { ...j, found: mine };
  });
};

if (!list('-p', String(process.pid)).length) {
  console.log('ps does not work here: nothing was tried.');
  process.exit(2);
}

const gone = path.join(here, `gone-${process.pid}`);
both('A', 'detached');
both('A', 'nohup');
both('A', 'childEnv');
both('B', 'detached');
both('apart', 'apart');
both('gap', 'gap');
const outside = both('none', 'outside');

try {
  // Strangers that no turn started.
  for (const { argv } of outside) spawn(argv[0], argv.slice(1), { detached: true, stdio: 'ignore' }).unref();
  const turns = await Promise.all([turn('A'), turn('B'), turn('apart', { apart: true }), turn('gap', { gone })]);
  await wait(2000);

  const after = found();
  const board = run('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fp']).split('\n').filter((l) => l.startsWith('p')).map((l) => +l.slice(1));

  console.log('\n== Jobs after the turns returned (pid ppid pgid start command)');
  for (const j of after) console.log(`${j.turn.padEnd(5)} ${j.how.padEnd(8)} ${j.kind.padEnd(5)} ${j.found.length === 1 ? clean(j.found[0].line) : `found ${j.found.length} times`}`);

  // What each way says of one program and one turn.
  const WAYS = {
    mark: (pid, t) => marked(pid, [t.value])[0],
    tree: (pid, t) => (t.known.has(pid) && t.known.get(pid) === look(pid)?.start ? 'yes' : 'no'),
  };

  console.log('\n== Does the way know the job as its turn\'s? (turn how kind: mark, tree)');
  for (const j of after.filter((j) => j.turn !== 'none')) {
    const t = turns.find((t) => t.name === j.turn);
    const p = j.found[0];
    console.log(`${j.turn.padEnd(5)} ${j.how.padEnd(8)} ${j.kind.padEnd(5)} pid ${p?.pid ?? '-'}: mark ${p ? WAYS.mark(p.pid, t) : 'unknown'}, tree ${p ? WAYS.tree(p.pid, t) : 'unknown'}`);
  }

  console.log('\n== Strangers asked about, for every turn');
  const named = [
    ...after.filter((j) => j.turn === 'none').map((j) => [`outside ${j.kind}`, j.found[0]?.pid]),
    ...board.map((pid) => [`listener on port ${port} (${program(pid)})`, pid]),
    ['the probe itself', process.pid],
  ];
  if (!board.length) named.push([`listener on port ${port}`, undefined]);
  for (const [who, pid] of named) {
    for (const way of Object.keys(WAYS)) console.log(`${way} ${who}, pid ${pid ?? '-'}: ${turns.map((t) => `${t.name} ${pid ? WAYS[way](pid, t) : 'unknown'}`).join(', ')}`);
  }
  for (const way of Object.keys(WAYS)) {
    for (const t of turns) {
      const others = after.filter((j) => j.turn !== t.name && j.turn !== 'none').flatMap((j) => j.found.map((p) => p.pid));
      const hits = others.filter((pid) => WAYS[way](pid, t) === 'yes');
      console.log(`${way} turn ${t.name} against the ${others.length} jobs of the other turns: ${hits.length} matched${hits.length ? ` (${hits.join(', ')})` : ''}`);
    }
  }

  console.log('\n== Every program on the machine: what each way matches that is not a job of that turn');
  const all = list('-A');
  const marks = new Map(all.map((p) => [p.pid, marked(p.pid, turns.map((t) => t.value))]));
  console.log(`${all.length} programs, environment unreadable for ${[...marks.values()].filter((v) => v[0] === 'unknown').length}`);
  let strangers = 0;
  for (const way of Object.keys(WAYS)) {
    for (const t of turns) {
      const own = new Set(after.filter((j) => j.turn === t.name).flatMap((j) => j.found.map((p) => p.pid)));
      const matched = all.filter((p) => (way === 'mark' ? marks.get(p.pid)[turns.indexOf(t)] : WAYS.tree(p.pid, t)) === 'yes');
      const wrong = matched.filter((p) => !own.has(p.pid));
      strangers += wrong.length;
      console.log(`${way} turn ${t.name}: ${matched.length} matched, ${matched.length - wrong.length} of them its ${own.size} jobs, ${wrong.length} strangers${wrong.map((p) => `\n  ${p.pid} ${program(p.pid)}`).join('')}`);
    }
  }
  console.log(`\nstrangers matched: ${strangers}`);
  process.exitCode = strangers || after.some((j) => j.found.length !== 1) ? 1 : 0;
} finally {
  found();
  await end(seen.values());
  console.log(`\n${new Date().toISOString()}: ${seen.size} stand-ins noted, ${found().flatMap((j) => j.found).length} still there`);
  fs.rmSync(gone, { force: true });
}
```
