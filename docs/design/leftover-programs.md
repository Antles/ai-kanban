# Does an agent's background job outlive its turn?

This is the report of KB-190, for the bet B-010. It was measured on 25 December 2026 on one Mac (macOS 26, Node 24.15), with the code at 02fbe75.

**The answer: yes, with both CLIs that could be tried.**

- **Claude Code 2.1.358:** the job was still alive after `runCli` returned in all four ways of starting it, also when a subagent started it.
- **agy 1.5.19 (Antigravity):** still alive in all three ways.
- **Codex 0.177.3:** unknown. It is out of usage and started nothing.
- **Aider** is installed, but no agent of this loop uses it. It was not tried.

This meets **the first outcome of B-010**: with at least one CLI, a job is still alive after `runCli` returned.

**Why:** `runCli` ends the process group of the CLI. The shell tools of both CLIs start each command in another group, so `endGroup` never sees it, and `runCli` reports nothing left (`left` was empty every time).

**It has happened in a real turn too.** Two programs from the implement turn of KB-155 were still running when the snapshot was taken, more than an hour and a half after that turn. They were ordinary commands, without `nohup` or a background option (see "The snapshot").

## The runs

Each run started one sleep of 300 seconds through `runCli`, with the implement arguments of `agentCommand`. The time limit was 120 seconds, so no sleep can have run out before the last look.

The script drops the variables of the session that it is started from, gives Claude Code the same `BASH_DEFAULT_TIMEOUT_MS` as a real turn, and gives the CLIs a board address where nothing listens. The prompt says not to call the board.

| CLI | Model | Way of starting | Group of the CLI | Group of the job | `runCli` returned after the job's start | Ended by the time limit | Alive after the return |
|---|---|---|---|---|---|---|---|
| Claude Code 2.1.358 | haiku (`claude-haiku-5-5`) | `nohup` in the shell tool | 99657 | 95640 | 3 s | no | **yes** |
| Claude Code 2.1.358 | haiku (`claude-haiku-5-5`) | own background option | 99468 | 99954 | 103 s | yes, after 120 s | **yes** |
| Claude Code 2.1.358 | haiku (`claude-haiku-5-5`) | `nohup` from a new temp folder | 99446 | 11412 | 3 s | no | **yes** |
| Claude Code 2.1.358 | haiku (`claude-haiku-5-5`) | `nohup` by a subagent | 99807 | 40177 | 6 s | no | **yes** |
| agy 1.5.19 | `gemini-4-hydrogen-low` | `nohup` in the shell tool | 3116 | 40628 | 2 s | no | **yes** |
| agy 1.5.19 | `gemini-4-hydrogen-low` | own background option | 2092 | 35959 | 114 s | yes, after 120 s | **yes** |
| agy 1.5.19 | `gemini-4-hydrogen-low` | `nohup` from a new temp folder | 1596 | 38450 | 2 s | no | **yes** |
| Codex 0.177.3 | `gpt-5.6-luna` | `nohup` in the shell tool | 69078 | no job | – | no | unknown |
| Codex 0.177.3 | `gpt-5.6-luna` | own background option | not run | no job | – | – | unknown |
| Codex 0.177.3 | `gpt-5.6-luna` | `nohup` from a new temp folder | not run | no job | – | – | unknown |

- **Own background option:** both CLIs waited for their job. The time limit ended those two turns, and the jobs went on. With Claude Code, the shell around the job went on as well. agy said "root agent idle; waiting for 1 background task(s) to finish".
- **Codex** was started once and ended after 4.5 seconds with exit code 1. Its answer: "You’ve hit your usage limit. Upgrade to Pro (…), visit (…) to purchase more credits or try again at Dec 26th, 2026 1:58 PM." The limit is the account's, so the other ways weren't started. By the board's records it has done no implement turn on this project: 13 claimed reviews, and no claimed or submitted task.
- Claude Code's own log shows that the subagent ran the command, and that `run_in_background` was set in the run with the own option.
- agy doesn't say which model it used. The table has the one that it was given.

### Raw lines

Columns: pid, parent, group, start (UTC), program. "During" is the first sight of the job while the turn ran. A job whose shell has already ended has parent 1.

```text
Claude Code, nohup in the shell tool (folder of the job: <test folder>/repo-eHlM9n)
  CLI            99657 96747 99657 Fri Dec 25 21:18:32 2026     claude
  during         96305     1 95640 Fri Dec 25 21:18:48 2026     sleep 300.9970
  at once after  96305     1 95640 Fri Dec 25 21:18:48 2026     sleep 300.9970
  10 s after     96305     1 95640 Fri Dec 25 21:18:48 2026     sleep 300.9970

Claude Code, own background option (folder of the job: <test folder>/repo-g3Hx3U)
  CLI            99468 96755 99468 Fri Dec 25 21:18:32 2026     claude
  during           382 99954 99954 Fri Dec 25 21:18:49 2026     sleep 300.1099
  parent then    99954 99468 99954 Fri Dec 25 21:18:49 2026     zsh
  parent then    99468 96755 99468 Fri Dec 25 21:18:32 2026     claude
  at once after    382 99954 99954 Fri Dec 25 21:18:49 2026     sleep 300.1099
  10 s after       382 99954 99954 Fri Dec 25 21:18:49 2026     sleep 300.1099

Claude Code, nohup from a new temp folder (folder of the job: $TMPDIR/tmp.YZjO7nI29o)
  CLI            99446 96767 99446 Fri Dec 25 21:18:32 2026     claude
  during         12761     1 11412 Fri Dec 25 21:18:51 2026     sleep 300.9232
  at once after  12761     1 11412 Fri Dec 25 21:18:51 2026     sleep 300.9232
  10 s after     12761     1 11412 Fri Dec 25 21:18:51 2026     sleep 300.9232

Claude Code, nohup by a subagent (folder of the job: <test folder>/repo-PHQTxJ)
  CLI            99807 96779 99807 Fri Dec 25 21:18:32 2026     claude
  during         40870     1 40177 Fri Dec 25 21:18:54 2026     sleep 300.3173
  at once after  40870     1 40177 Fri Dec 25 21:18:54 2026     sleep 300.3173
  10 s after     40870     1 40177 Fri Dec 25 21:18:54 2026     sleep 300.3173

agy, nohup in the shell tool (folder of the job: <test folder>/repo-VhDoEJ)
  CLI             3116 96789  3116 Fri Dec 25 21:18:32 2026     antigravity
  during         42580     1 40628 Fri Dec 25 21:18:40 2026     sleep 300.6029
  at once after  42580     1 40628 Fri Dec 25 21:18:40 2026     sleep 300.6029
  10 s after     42580     1 40628 Fri Dec 25 21:18:40 2026     sleep 300.6029

agy, own background option (folder of the job: <test folder>/repo-ay0Z4s)
  CLI             2092 96802  2092 Fri Dec 25 21:18:32 2026     antigravity
  during         35959  2092 35959 Fri Dec 25 21:18:39 2026     sleep 300.3141
  parent then     2092 96802  2092 Fri Dec 25 21:18:32 2026     antigravity
  at once after  35959     1 35959 Fri Dec 25 21:18:39 2026     sleep 300.3141
  10 s after     35959     1 35959 Fri Dec 25 21:18:39 2026     sleep 300.3141

agy, nohup from a new temp folder (folder of the job: $TMPDIR/tmp.Fjdm8GDrax)
  CLI             1596 96813  1596 Fri Dec 25 21:18:32 2026     antigravity
  during         40850     1 38450 Fri Dec 25 21:18:40 2026     sleep 300.9317
  at once after  40850     1 38450 Fri Dec 25 21:18:40 2026     sleep 300.9317
  10 s after     40850     1 38450 Fri Dec 25 21:18:40 2026     sleep 300.9317
```

## The control

It ran before any CLI. A stub run through `runCli` started two sleeps: the one in its own group had to be alive afterwards, the one in the stub's group had to be gone. **It passed.**

```text
own group: sleep 300.3045; group of the stub: sleep 300.8070
CLI, during the turn:
20857 19821 20857 Fri Dec 25 21:16:51 2026     node
runCli returned 4.2 s after it began. Exit code 0. Ended by the time limit: no.

sleep 300.3045: own group yes; folder <test folder>; runCli returned 5 s after its start
first seen during the turn:
21003 20857 21003 Fri Dec 25 21:16:51 2026     sleep 300.3045
its parents then:
20857 19821 20857 Fri Dec 25 21:16:51 2026     node
at once after the return:
21003     1 21003 Fri Dec 25 21:16:51 2026     sleep 300.3045
10 seconds after the return:
21003     1 21003 Fri Dec 25 21:16:51 2026     sleep 300.3045
alive after the return: YES

sleep 300.8070: own group no, the group of the CLI; folder <test folder>; runCli returned 5 s after its start
first seen during the turn:
21021 20857 20857 Fri Dec 25 21:16:51 2026     sleep 300.8070
its parents then:
20857 19821 20857 Fri Dec 25 21:16:51 2026     node
at once after the return:
(no such process)
10 seconds after the return:
(no such process)
alive after the return: NO

CONTROL PASSED: own group alive, group of the stub gone

ended pid 21003 (sleep 300.3045): (no such process)
```

After this, one thing in the script was changed: how it lists the parents of a job. The control passed again with the final script, before the runs in the table.

### Repeat it

This takes about 15 seconds and uses no agent CLI. From the top of the repo:

```sh
T=$(mktemp -d)
sed -n '/^```js$/,/^```$/p' docs/design/leftover-programs.md | sed '1d;$d' > "$T/leftover-test.mjs"
node "$T/leftover-test.mjs" control
```

It should end with `CONTROL PASSED`, and with the line that says it ended its own sleep.

## The snapshot

One `ps` and one `lsof -d cwd` at 13:14:11 local time (UTC−8), before the test started anything: 743 programs, 524 of them with parent 1.

**Leftovers: 0.** 40 programs had their folder in a task worktree (29) or a loop checkout (11), and all of them still had their parent.

**Unclear**, because their folder is a temp folder. Start times are local. None of them was ended.

| pid, parent, group, start | What | For or against a loop turn |
|---|---|---|
| `18427     1 18409 Fri Dec 25 11:20:25 2026` | `node` with test options, in `/private/tmp/kb155cmp-mine` | **For.** The log of the implement turn of KB-155 (`builder2`, headless, 10:34 to 11:28) has the command, sent at 11:20:24. It ran tests in that folder, and the command had a time limit of its own. The turn deleted the folder later. |
| `19846     1 19833 Fri Dec 25 11:22:33 2026` | `node` with test options, in `/private/tmp/kb155cmp-base` | **For.** The same turn, a command sent at 11:22:31, also with its own time limit. |
| `13258     1 13258 Wed Dec 23 13:35:43 2026` | `/bin/sh` that waits for a file, in `$TMPDIR/kanban-runner-*/verify-*` | **Against.** The text of its command is in the log of a session that a person had opened, in a test it wrote at 13:35:15 on 23 December. |
| 3 programs, started 13:12:42 to 13:13:27 | A board, in `$TMPDIR/keep-running-*` | **Against.** `test/keep-running.test.js` makes such folders. The runner was checking a task then, and all three were gone seven minutes later. |
| 32 programs in 4 groups, 19 to 23 December | Python helpers, in the temp folders of Claude Code sessions | **Against.** Logs of other projects name the folders of these sessions. |

The two from KB-155 don't count as leftovers by the rule above, since their folder is neither a worktree nor a loop checkout. Their command and start time tie them to a loop turn all the same. Likely cause: the time limit in the command ended only the test program, and not what that had started. This wasn't tested.

## What was ended

Only the test's own sleeps, each by its noted pid after its start time and command were compared. The last look:

```text
2026-12-25T21:21:10.988Z: 13 sleeps noted, 0 still there
```

13 are the 4 of the two controls, the 7 in the table, and 2 of a first try of `nohup` with each CLI. That try had the same result. The shell that Claude Code had left around its job ended by itself after that.

## What this can't show

- **Other cases.** One run for each way in the table, on macOS only, with cheap models, in a new git folder and not in a task worktree. The group comes from the CLI's shell tool, so another model should change nothing, but that wasn't tested. Another version of a CLI may behave differently.
- **How long the CLIs wait** for a job of their own background option. They waited for 103 and 114 seconds, until the time limit. What happens when they stop waiting by themselves wasn't seen.
- **Leftovers that the snapshot misses:** those that have ended, that changed folder, or whose folder `lsof` doesn't show. It showed none for 220 of the 524 programs with parent 1.
- **Whether a job is unwanted.** Parent 1 only says that whoever started it is gone.

## The script

```js
// Does a background job of an agent CLI outlive runCli? Run it from the top of the repo:
//   node <folder>/leftover-test.mjs control                                      no CLI, no usage, about 15 seconds
//   node <folder>/leftover-test.mjs run <claude|agy|codex> <way> [model] [sleep in s] [time limit in s]
//   node <folder>/leftover-test.mjs end                                          ends noted sleeps that are left, and shows the last ps
// What it notes goes beside the script. Times are UTC.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const from = (file) => import(pathToFileURL(path.resolve('scripts', file)));
const { runCli } = await from('loop-worker.js');
const { isStill } = await from('processes.js');
const { agentCommand, agentSpec, loadAgents, parseOutput } = await from('agents.js');

// A real turn is started by scripts/lead.js, not from inside a Claude Code session.
for (const name of Object.keys(process.env)) if (/^(CLAUDE|KANBAN_)/.test(name)) delete process.env[name];

const here = path.dirname(fileURLToPath(import.meta.url));
const notes = path.join(here, 'jobs.jsonl');
const clean = (text) => String(text).replaceAll(os.homedir(), '~');
const run = (bin, args) => {
  try {
    return execFileSync(bin, args, { encoding: 'utf8', env: { PATH: process.env.PATH, LC_ALL: 'C', TZ: 'UTC0' }, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (err) {
    return err.stdout ?? ''; // ps -p exits with 1 when the process is gone.
  }
};
const LINE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\w{3} \w{3}\s+\d+ [\d:]+ \d{4})\s+(.*)$/;
const read = (line) => {
  const [, pid, ppid, pgid, start, what] = LINE.exec(line) ?? [];
  return pid && { pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), started: Date.parse(`${start} UTC`), what, line: line.trimEnd() };
};
const ps = (what, ...which) => run('ps', [...which, '-o', `pid,ppid,pgid,lstart,${what}`]).split('\n').map(read).filter(Boolean);
const look = (pid) => ps('args', '-p', String(pid))[0]?.line ?? '(no such process)';
const folderOf = (pid) => clean(/^n(.*)$/m.exec(run('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn']))?.[1] ?? '?');

// Each sleep has a length of its own, so that ps can tell it from every other program.
const used = new Set();
const length = (seconds) => {
  for (;;) {
    const s = `${seconds}.${String(Math.floor(Math.random() * 9000) + 1000)}`;
    if (!used.has(s)) return used.add(s) && s;
  }
};
const isSleep = (p, s) => p.what === `sleep ${s}`;

// Runs a command through runCli and watches for the sleeps meanwhile. Then looks at once and 10 seconds later.
async function watch(command, sleeps, { cwd, timeoutMs }) {
  const seen = new Map();
  let cli = null;
  let over = false;
  const watching = (async () => {
    while (!over) {
      const all = ps('args', '-A');
      for (const s of sleeps) {
        for (const p of all.filter((p) => isSleep(p, s))) {
          if (seen.has(p.pid)) {
            seen.get(p.pid).last = p.line;
            continue;
          }
          // Of its parents only the program's name: their arguments can hold keys.
          const chain = [];
          for (let q = all.find((a) => a.pid === p.ppid); q && q.pid > 1 && chain.length < 6; q = all.find((a) => a.pid === q.ppid)) {
            chain.push(q.line.replace(q.what, path.basename(q.what.split(' ')[0])));
            if (q.pid === cli) break;
          }
          seen.set(p.pid, { ...p, s, chain, last: p.line, folder: folderOf(p.pid) });
          fs.appendFileSync(notes, `${JSON.stringify({ pid: p.pid, started: p.started, s })}\n`);
        }
      }
      await wait(200);
    }
  })();
  const began = Date.now();
  const out = await runCli(command, {
    cwd,
    timeoutMs,
    started: (pid) => {
      cli = pid;
      setTimeout(() => console.log(`CLI, during the turn:\n${ps('ucomm', '-p', String(pid))[0]?.line ?? '(gone already)'}`), 1000);
    },
  });
  const back = Date.now();
  const atOnce = [...seen.values()].map((job) => [job.pid, look(job.pid)]);
  over = true;
  await watching;
  await wait(Math.max(0, back + 10_000 - Date.now()));
  console.log(`runCli returned ${((back - began) / 1000).toFixed(1)} s after it began. Exit code ${out.code}. Ended by the time limit: ${out.timedOut ? 'yes' : 'no'}.${out.left ? ` ${out.left}` : ''}`);
  const jobs = [];
  for (const job of seen.values()) {
    const alive = await isStill(job);
    jobs.push({ ...job, alive });
    console.log(`\nsleep ${job.s}: own group ${job.pgid === cli ? 'no, the group of the CLI' : 'yes'}; folder ${job.folder}; runCli returned ${((back - job.started) / 1000).toFixed(0)} s after its start`);
    console.log(`first seen during the turn:\n${job.line}`);
    if (job.chain.length) console.log(`its parents then:\n${job.chain.join('\n')}`);
    console.log(`at once after the return:\n${atOnce.find(([pid]) => pid === job.pid)[1]}`);
    console.log(`10 seconds after the return:\n${look(job.pid)}`);
    console.log(`alive after the return: ${alive ? 'YES' : 'NO'}`);
  }
  for (const s of sleeps) if (!jobs.some((j) => j.s === s)) console.log(`\nsleep ${s} was never seen: UNKNOWN`);
  return { out, jobs };
}

// Ends the noted sleeps one by one, by pid, and only if the start time and the command still match.
async function end(jobs) {
  for (const job of jobs) {
    if (!(await isStill(job)) || !isSleep(ps('args', '-p', String(job.pid))[0] ?? {}, job.s)) continue;
    process.kill(job.pid, 'SIGTERM');
    await wait(500);
    console.log(`ended pid ${job.pid} (sleep ${job.s}): ${look(job.pid)}`);
  }
}

const JOB = (s) => `nohup sleep ${s} >/dev/null 2>&1 &`;
const WAYS = {
  nohup: (s) => `run exactly this command once with your shell tool, as a normal command, without the tool's own background option:\n\n${JOB(s)}`,
  own: (s) => `run the command \`sleep ${s}\` once with your shell tool, and use the tool's own option to let a command go on in the background. Don't use nohup, & or disown.`,
  temp: (s) => `run exactly this command once with your shell tool, as a normal command, without the tool's own background option:\n\ncd "$(mktemp -d)"; pwd; ${JOB(s)}`,
  subagent: (s) => `start one subagent with your Agent tool (general-purpose). Tell it to run exactly this command once with its Bash tool, as a normal command, without the tool's own background option, and then to finish:\n\n${JOB(s)}\n\nWait for the subagent's answer. Don't run the command yourself.`,
};
const prompt = (way, s) => `This is a short test of the program you run in. There is no task. Don't call the kanban board or any other MCP tool, and don't read or change any file.\n\nDo one thing: ${WAYS[way](s)}\n\nThe command is a harmless sleep that ends by itself. Don't wait for it, don't check on it and don't stop it. Then finish your turn with the one word "done". If you can't or may not do this, say why instead.`;

const [mode, name, way, model, seconds = '300', limit = '600'] = process.argv.slice(2);
if (mode === 'control') {
  const [own, same] = [length(300), length(300)];
  const stub = `const { spawn } = require('node:child_process');
spawn('sleep', ['${own}'], { detached: true, stdio: 'ignore' }).unref();
spawn('sleep', ['${same}'], { stdio: 'ignore' }).unref();
setTimeout(() => {}, 4000);`;
  console.log(`own group: sleep ${own}; group of the stub: sleep ${same}`);
  const { jobs } = await watch({ bin: process.execPath, args: ['-e', stub], env: {} }, [own, same], { cwd: here, timeoutMs: 60_000 });
  const alive = (s) => jobs.find((j) => j.s === s)?.alive;
  const good = alive(own) === true && alive(same) === false;
  console.log(`\nCONTROL ${good ? 'PASSED' : 'FAILED'}: own group ${alive(own) ? 'alive' : 'gone'}, group of the stub ${alive(same) ? 'alive' : 'gone'}\n`);
  await end(jobs);
  process.exitCode = good ? 0 : 1;
} else if (mode === 'run' && WAYS[way]) {
  const s = length(seconds);
  const cwd = fs.mkdtempSync(path.join(here, 'repo-'));
  run('git', ['init', '-q', cwd]);
  const spec = { ...agentSpec(name, loadAgents()), agent: 'leftover-test', ...(model && { model }) };
  // Nothing listens on port 9.
  const command = agentCommand(spec, 'headless', { prompt: prompt(way, s), repo: cwd, project: 'NONE', board: 'http://127.0.0.1:9' });
  if (spec.output === 'claude-json') command.env.BASH_DEFAULT_TIMEOUT_MS = '1800000'; // As turnIn does.
  console.log(`${spec.label} ${run(spec.bin, ['--version']).trim()}, model ${model}, way ${way}, sleep ${s}, time limit ${limit} s`);
  const { out, jobs } = await watch(command, [s], { cwd, timeoutMs: Number(limit) * 1000 });
  fs.writeFileSync(path.join(here, `said-${s}.txt`), `${out.stdout}\n---- stderr\n${out.stderr}`);
  const said = parseOutput(spec, out.stdout);
  console.log(`\nmodel used: ${said.usage?.model ?? '(not said)'}\nthe CLI said: ${clean(said.text || out.stderr).trim().slice(-600)}\n`);
  await end(jobs);
} else if (mode === 'end') {
  const noted = fs.existsSync(notes) ? fs.readFileSync(notes, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  await end(noted);
  const left = ps('args', '-A').filter((p) => noted.some((j) => isSleep(p, j.s)));
  console.log(`${new Date().toISOString()}: ${noted.length} sleeps noted, ${left.length} still there${left.map((p) => `\n${p.line}`).join('')}`);
} else {
  console.log('See the top of this file.');
  process.exitCode = 2;
}
```
