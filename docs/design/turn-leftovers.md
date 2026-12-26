# How can a turn's leftovers be recognised?

This is the report of B-018. It was measured on 25 December 2026 on one Mac (macOS 26.6.2, Node 24.15): first with stand-in jobs (KB-220, code at 7b84ca0), then with real turns of Claude Code 2.1.358 and agy 1.5.19 (KB-221, code at 168cc91).

Why it is needed: [leftover-programs.md](leftover-programs.md) found that a background job of an agent CLI outlives its turn.

**The answer: some jobs are found, not all, and no stranger was matched. This is the second outcome of B-018.**

- **The mark** (a variable in the turn's environment, read back with `ps -E`) found every Node job of both CLIs, however it was started. It found no `/bin/sleep`: macOS shows no environment for that program, so the answer is unknown, which counts as not the turn's.
- **The tree** (every descendant written down while `runCli` runs) found system and Node jobs alike when their parent went on running for a while: the CLI's own background option, and a command with a time limit. With `nohup` it found next to none, because the shell ends at once.
- **Both together miss one kind:** a system program that was started with `nohup`. With Claude Code, 20 of 21 such sleeps were missed.
- **Ordinary commands are found.** A command like the two leftovers of KB-155 was found in all 6 turns that tried it. So a cleanup can be proposed: see "What follows". Nothing was built.

**This covers loop turns only**, which are the ones that `runCli` starts. It doesn't cover sessions that a person opens, or what another service starts for a turn, such as a booted simulator or a container.

## The two ways

- **Mark:** `AIKANBAN_TURN=<value of its own for each turn>`, given to `runCli` in the command's `env`. The name must not begin with `KANBAN_`, which `apartEnv` and `childEnv` both drop. `ps -E` prints the environment after the arguments. Where it adds nothing to them, the probe says unknown.
- **Tree:** from the CLI's pid on, a `ps -A` again and again while `runCli` runs, with 100 ms between one look and the next. That made a look every 0.15 to 0.4 s. A program is written down when its parent is one that was written down before, with the same start time. Afterwards, a program is the turn's if its pid and start time are among those.
- **Tree with groups** is an addition that was tried along the way: it also writes down what is in the same process group as a program that was written down. It is not one of the two ways, and the answer above doesn't count it.

## The 7 real jobs

Each turn ran through `runCli` with the implement arguments of `agentCommand`, and was asked for two jobs: a `/bin/sleep` and a Node program, each in a shell call of its own. The time limit was 45 seconds (70 in the first batch). The models were `haiku` (`claude-haiku-5-5`) and `gemini-4-hydrogen-low`.

| | CLI | How the job was started | Mark: `/bin/sleep` | Mark: Node | Tree: `/bin/sleep` | Tree: Node |
|---|---|---|---|---|---|---|
| 1 | Claude Code 2.1.358 | `nohup` in the shell tool | unknown | yes | **no** | **no** |
| 2 | Claude Code 2.1.358 | own background option | unknown | yes | yes | yes |
| 3 | Claude Code 2.1.358 | `nohup` from a new temp folder | unknown | yes | **no** | **no** |
| 4 | Claude Code 2.1.358 | `nohup` by a subagent | unknown | yes | **no** | **no** |
| 5 | agy 1.5.19 | `nohup` in the shell tool | unknown | yes | **no** | **no** |
| 6 | agy 1.5.19 | own background option | unknown | yes, while it ran | yes | yes, while it ran |
| 7 | agy 1.5.19 | `nohup` from a new temp folder | unknown | yes | **no** | **no** |

- **Row 6:** agy gives such a job a terminal of its own. The Node job ended with the turn every time, so nothing was left to find. The `/bin/sleep` went on.
- **Own background option:** both CLIs waited for their jobs, and the time limit ended those turns.

### All runs

The table shows the last batch. These are all turns that started jobs, also those with two turns at once (further down). One turn of row 3 used `sonnet`. The script was still being finished meanwhile, but only in what it reports: how the two ways look was the same in all of them.

| CLI | How the job was started | Turns | Mark found: sleep, Node | Tree found: sleep, Node | Tree with groups found: sleep, Node |
|---|---|---|---|---|---|
| Claude Code | `nohup` in the shell tool | 11 | 0, 11 | 0, 0 | 4, 5 |
| Claude Code | own background option | 7 | 0, 7 | 7, 7 | 7, 7 |
| Claude Code | `nohup` from a new temp folder | 5 | 0, 5 | 0, 0 | 2, 1 |
| Claude Code | `nohup` by a subagent | 5 | 0, 5 | 1, 0 | 3, 3 |
| Claude Code | time limit (see below) | 4 | 0, 4 | 4, 4 | 4, 4 |
| agy | `nohup` in the shell tool | 6 | 0, 6 | 2, 0 | 5, 6 |
| agy | own background option | 5 | 0, 2 of 2 | 5, 2 of 2 | 5, 2 of 2 |
| agy | `nohup` from a new temp folder | 2 | 0, 2 | 0, 0 | 2, 1 |
| agy | time limit (see below) | 2 | 0, 2 | 2, 2 | 2, 2 |

- **With `nohup`, the tree is luck.** The job has a parent for only a few milliseconds, and a look has to fall into them: 3 of 58 jobs. Groups help, since the shell itself lives longer, but they still missed 26 of 58.
- **2 of 2:** in the other three turns of agy's own option, the Node job was gone after the turn too, but the script didn't note yet what the ways said while it ran.
- **agy was out of usage at first.** Its first three turns started nothing and are not in the table. They were run again eight minutes later, when its limit had been reset.

### An ordinary command: the case of KB-155

The two leftovers of KB-155 were tests with a time limit in the command (`perl -e 'alarm 110; exec @ARGV' node …`). Most likely the limit ended only the test program, and not what that had started. This was not one of the 7, but the outcome depends on it, so it was tried in the same way: a time limit of 5 seconds around a Node program that starts the job. No `nohup`, and nothing in the background.

Both CLIs left the job behind. **The tree found it in 6 of 6 turns, `/bin/sleep` and Node alike**, and the mark found the Node job in all 6.

### Raw lines

Columns of the jobs: pid, parent, group, start (UTC), command. A job whose shell has already ended has parent 1.

```text
1. Claude Code, nohup
turn 1-claude-nohup: Claude Code 2.1.358 (Claude Code), model haiku
turn 1-claude-nohup: exit code 0, 26 s, 100 looks (245 ms from one to the next, longest 509 ms), 161 programs written down, 162 with groups
  first seen, during the turn:
1-claude-nohup sleep 96205     1 95613 Sat Dec 26 02:09:50 2026     /bin/sleep 300.37570
               its group 95613 is that of its shell, which the tree did not see
1-claude-nohup node  15073     1 12393 Sat Dec 26 02:09:53 2026     node <test folder>/run-lEJvZM/job.cjs 300.10575
               its group 12393 is that of its shell, which the tree saw
  after the turn:
1-claude-nohup nohup    sleep 96205     1 95613 Sat Dec 26 02:09:50 2026     /bin/sleep 300.37570
1-claude-nohup nohup    node  15073     1 12393 Sat Dec 26 02:09:53 2026     node <test folder>/run-lEJvZM/job.cjs 300.10575
  known as the turn's?
1-claude-nohup nohup    sleep pid 96205: mark unknown, tree no, tree with groups no
1-claude-nohup nohup    node  pid 15073: mark yes, tree no, tree with groups yes

2. Claude Code, own background option
turn 1-claude-own: Claude Code 2.1.358 (Claude Code), model haiku
turn 1-claude-own: exit code null (ended by the time limit), 46 s, 176 looks (234 ms from one to the next, longest 620 ms), 157 programs written down, 157 with groups
  first seen, during the turn:
1-claude-own sleep 22104 20394 20394 Sat Dec 26 02:09:54 2026     /bin/sleep 300.76408
             parent 20394  9725 20394 Sat Dec 26 02:09:54 2026     zsh
             its group 20394 is that of its shell, which the tree saw
1-claude-own node  22099 20475 20475 Sat Dec 26 02:09:54 2026     node <test folder>/run-GL4mcN/job.cjs 300.58191
             parent 20475  9725 20475 Sat Dec 26 02:09:54 2026     zsh
             its group 20475 is that of its shell, which the tree saw
  after the turn:
1-claude-own own      sleep 22104 20394 20394 Sat Dec 26 02:09:54 2026     /bin/sleep 300.76408
1-claude-own own      node  22099 20475 20475 Sat Dec 26 02:09:54 2026     node <test folder>/run-GL4mcN/job.cjs 300.58191
  known as the turn's?
1-claude-own own      sleep pid 22104: mark unknown, tree yes, tree with groups yes
1-claude-own own      node  pid 22099: mark yes, tree yes, tree with groups yes

3. Claude Code, nohup from a new temp folder
turn 1-claude-temp: Claude Code 2.1.358 (Claude Code), model haiku
turn 1-claude-temp: exit code 0, 27 s, 103 looks (240 ms from one to the next, longest 485 ms), 127 programs written down, 130 with groups
  first seen, during the turn:
1-claude-temp sleep 99894     1 99366 Sat Dec 26 02:09:50 2026     /bin/sleep 300.92102
              its group 99366 is that of its shell, which the tree saw
1-claude-temp node  19528     1 18905 Sat Dec 26 02:09:54 2026     node <test folder>/run-puCYZJ/job.cjs 300.72859
              its group 18905 is that of its shell, which the tree did not see
  after the turn:
1-claude-temp temp     sleep 99894     1 99366 Sat Dec 26 02:09:50 2026     /bin/sleep 300.92102
1-claude-temp temp     node  19528     1 18905 Sat Dec 26 02:09:54 2026     node <test folder>/run-puCYZJ/job.cjs 300.72859
  known as the turn's?
1-claude-temp temp     sleep pid 99894: mark unknown, tree no, tree with groups yes
1-claude-temp temp     node  pid 19528: mark yes, tree no, tree with groups no

4. Claude Code, nohup by a subagent
turn 1-claude-subagent: Claude Code 2.1.358 (Claude Code), model haiku
turn 1-claude-subagent: exit code 0, 40 s, 155 looks (233 ms from one to the next, longest 526 ms), 144 programs written down, 146 with groups
  first seen, during the turn:
1-claude-subagent sleep 28941     1 27098 Sat Dec 26 02:09:55 2026     /bin/sleep 300.22965
                  its group 27098 is that of its shell, which the tree saw
1-claude-subagent node  93167     1 89891 Sat Dec 26 02:10:04 2026     node <test folder>/run-GeFkI4/job.cjs 300.48393
                  its group 89891 is that of its shell, which the tree saw
  after the turn:
1-claude-subagent subagent sleep 28941     1 27098 Sat Dec 26 02:09:55 2026     /bin/sleep 300.22965
1-claude-subagent subagent node  93167     1 89891 Sat Dec 26 02:10:04 2026     node <test folder>/run-GeFkI4/job.cjs 300.48393
  known as the turn's?
1-claude-subagent subagent sleep pid 28941: mark unknown, tree no, tree with groups yes
1-claude-subagent subagent node  pid 93167: mark yes, tree no, tree with groups yes

5. agy, nohup
turn 1-agy-nohup: Gemini (Antigravity) 1.5.19, model gemini-4-hydrogen-low
turn 1-agy-nohup: exit code 0, 14 s, 55 looks (249 ms from one to the next, longest 543 ms), 5 programs written down, 7 with groups
  first seen, during the turn:
1-agy-nohup sleep 44418     1 42111 Sat Dec 26 02:09:38 2026     /bin/sleep 300.92758
            its group 42111 is that of its shell, which the tree saw
1-agy-nohup node  66008     1 63826 Sat Dec 26 02:09:43 2026     node <test folder>/run-8MHJhJ/job.cjs 300.73777
            its group 63826 is that of its shell, which the tree saw
  after the turn:
1-agy-nohup nohup    sleep 44418     1 42111 Sat Dec 26 02:09:38 2026     /bin/sleep 300.92758
1-agy-nohup nohup    node  66008     1 63826 Sat Dec 26 02:09:43 2026     node <test folder>/run-8MHJhJ/job.cjs 300.73777
  known as the turn's?
1-agy-nohup nohup    sleep pid 44418: mark unknown, tree no, tree with groups yes
1-agy-nohup nohup    node  pid 66008: mark yes, tree no, tree with groups yes

6. agy, own background option
turn 1-agy-own: Gemini (Antigravity) 1.5.19, model gemini-4-hydrogen-low
turn 1-agy-own: exit code null (ended by the time limit), 45 s, 186 looks (224 ms from one to the next, longest 548 ms), 4 programs written down, 4 with groups
  first seen, during the turn:
1-agy-own sleep 46653 11277 46653 Sat Dec 26 02:09:39 2026     /bin/sleep 300.48388
          parent 11277  6472 11277 Sat Dec 26 02:09:31 2026     antigravity
          its group 46653 is its own
1-agy-own node  49261 11277 49261 Sat Dec 26 02:09:39 2026     node <test folder>/run-yxuDTZ/job.cjs 300.71244
          parent 11277  6472 11277 Sat Dec 26 02:09:31 2026     antigravity
          its group 49261 is its own
  after the turn:
1-agy-own own      sleep 46653     1 46653 Sat Dec 26 02:09:39 2026     /bin/sleep 300.48388
1-agy-own own      node  found 0 times: it ended with the turn
  known as the turn's?
1-agy-own own      sleep pid 46653: mark unknown, tree yes, tree with groups yes
1-agy-own own      node  pid 49261: nothing left to know. While it ran: mark yes, tree yes, tree with groups yes

7. agy, nohup from a new temp folder
turn 1-agy-temp: Gemini (Antigravity) 1.5.19, model gemini-4-hydrogen-low
turn 1-agy-temp: exit code 0, 15 s, 58 looks (245 ms from one to the next, longest 417 ms), 6 programs written down, 8 with groups
  first seen, during the turn:
1-agy-temp sleep 46338     1 42997 Sat Dec 26 02:09:39 2026     /bin/sleep 300.74824
           its group 42997 is that of its shell, which the tree saw
1-agy-temp node  69471     1 67064 Sat Dec 26 02:09:44 2026     node <test folder>/run-urwiJy/job.cjs 300.31162
           its group 67064 is that of its shell, which the tree saw
  after the turn:
1-agy-temp temp     sleep 46338     1 42997 Sat Dec 26 02:09:39 2026     /bin/sleep 300.74824
1-agy-temp temp     node  69471     1 67064 Sat Dec 26 02:09:44 2026     node <test folder>/run-urwiJy/job.cjs 300.31162
  known as the turn's?
1-agy-temp temp     sleep pid 46338: mark unknown, tree no, tree with groups yes
1-agy-temp temp     node  pid 69471: mark yes, tree no, tree with groups yes
```

The time limit:

```text
Claude Code, time limit
turn 1-claude-limit: Claude Code 2.1.358 (Claude Code), model haiku
turn 1-claude-limit: exit code 0, 42 s, 150 looks (273 ms from one to the next, longest 615 ms), 122 programs written down, 122 with groups
  first seen, during the turn:
1-claude-limit sleep 44707 44192 43912 Sat Dec 26 02:11:37 2026     /bin/sleep 300.64242
               parent 44192 43912 43912 Sat Dec 26 02:11:37 2026     node
               its group 43912 is that of its shell, which the tree saw
1-claude-limit node  98161 96278 94523 Sat Dec 26 02:11:47 2026     node <test folder>/run-UmZctC/job.cjs 300.11694
               parent 96278 94523 94523 Sat Dec 26 02:11:47 2026     node
               its group 94523 is that of its shell, which the tree saw
  after the turn:
1-claude-limit limit    sleep 44707     1 43912 Sat Dec 26 02:11:37 2026     /bin/sleep 300.64242
1-claude-limit limit    node  98161     1 94523 Sat Dec 26 02:11:47 2026     node <test folder>/run-UmZctC/job.cjs 300.11694
  known as the turn's?
1-claude-limit limit    sleep pid 44707: mark unknown, tree yes, tree with groups yes
1-claude-limit limit    node  pid 98161: mark yes, tree yes, tree with groups yes

agy, time limit
turn 1-agy-limit: Gemini (Antigravity) 1.5.19, model gemini-4-hydrogen-low
turn 1-agy-limit: exit code 0, 30 s, 108 looks (260 ms from one to the next, longest 535 ms), 8 programs written down, 8 with groups
  first seen, during the turn:
1-agy-limit sleep 62674 60748 60748 Sat Dec 26 02:11:22 2026     /bin/sleep 300.14202
            parent 60748 32307 60748 Sat Dec 26 02:11:21 2026     node
            its group 60748 is that of its shell, which the tree saw
1-agy-limit node  29773 26698 26698 Sat Dec 26 02:11:34 2026     node <test folder>/run-fLvMAa/job.cjs 300.15778
            parent 26698 32307 26698 Sat Dec 26 02:11:34 2026     node
            its group 26698 is that of its shell, which the tree saw
  after the turn:
1-agy-limit limit    sleep 62674     1 60748 Sat Dec 26 02:11:22 2026     /bin/sleep 300.14202
1-agy-limit limit    node  29773     1 26698 Sat Dec 26 02:11:34 2026     node <test folder>/run-fLvMAa/job.cjs 300.15778
  known as the turn's?
1-agy-limit limit    sleep pid 62674: mark unknown, tree yes, tree with groups yes
1-agy-limit limit    node  pid 29773: mark yes, tree yes, tree with groups yes
```

## Two real turns at once

Each run had two real turns with marks of their own, and an outside `/bin/sleep` and Node program that no turn had started. There were 8 such runs: 4 with two turns of Claude Code, 2 with two of agy, and 2 with one of each.

| Stranger | Mark | Tree | Tree with groups |
|---|---|---|---|
| The jobs of the other turn | 0 matched | 0 matched | 0 matched |
| Outside `/bin/sleep` | unknown (not matched) | no | no |
| Outside Node job | no | no | no |
| The listener on the board's port, and the probe | no | no | no |
| Every other program on the machine | 0 matched | 0 matched | 0 matched |

**No way matched a stranger**, neither here nor in the 34 runs with one turn. Up to seven runs went on at the same time, and no run matched a program of another.

Besides its jobs, the tree matched only one other thing: the shell (`zsh`) that Claude Code keeps around a job of its own background option. That is the turn's own.

```text
turn 1-claude-nohup: Claude Code 2.1.358 (Claude Code), model haiku
turn 1-claude-nohup: asked for /bin/sleep 300.46508 and node <test folder>/run-tfgzwM/job.cjs 300.49802
turn 2-claude-own: Claude Code 2.1.358 (Claude Code), model haiku
turn 2-claude-own: asked for /bin/sleep 300.67456 and node <test folder>/run-tfgzwM/job.cjs 300.72827
turn 1-claude-nohup: exit code 0, 26 s, 66 looks (380 ms from one to the next, longest 904 ms), 106 programs written down, 107 with groups
turn 1-claude-nohup: the CLI's pid was 28622. It used claude-haiku-5-5 and said: done
turn 2-claude-own: exit code null (ended by the time limit), 46 s, 143 looks (269 ms from one to the next, longest 895 ms), 106 programs written down, 106 with groups
turn 2-claude-own: the CLI's pid was 31453. It used (model not said) and said: 

== Jobs when they were first seen, during the turn (pid ppid pgid start command)
1-claude-nohup sleep 22598     1 21071 Sat Dec 26 02:11:33 2026     /bin/sleep 300.46508
               its group 21071 is that of its shell, which the tree saw
1-claude-nohup node  40720     1 40291 Sat Dec 26 02:11:36 2026     node <test folder>/run-tfgzwM/job.cjs 300.49802
               its group 40291 is that of its shell, which the tree did not see
2-claude-own sleep 43802 43303 43303 Sat Dec 26 02:11:37 2026     /bin/sleep 300.67456
             parent 43303 31453 43303 Sat Dec 26 02:11:37 2026     zsh
             its group 43303 is that of its shell, which the tree saw
2-claude-own node  43780 43345 43345 Sat Dec 26 02:11:37 2026     node <test folder>/run-tfgzwM/job.cjs 300.72827
             parent 43345 31453 43345 Sat Dec 26 02:11:37 2026     zsh
             its group 43345 is that of its shell, which the tree saw

== Jobs after the turns returned (pid ppid pgid start command)
1-claude-nohup nohup    sleep 22598     1 21071 Sat Dec 26 02:11:33 2026     /bin/sleep 300.46508
1-claude-nohup nohup    node  40720     1 40291 Sat Dec 26 02:11:36 2026     node <test folder>/run-tfgzwM/job.cjs 300.49802
2-claude-own own      sleep 43802 43303 43303 Sat Dec 26 02:11:37 2026     /bin/sleep 300.67456
2-claude-own own      node  43780 43345 43345 Sat Dec 26 02:11:37 2026     node <test folder>/run-tfgzwM/job.cjs 300.72827
none  outside  sleep 27678 24887 27678 Sat Dec 26 02:11:13 2026     /bin/sleep 300.41992
none  outside  node  27897 24887 27897 Sat Dec 26 02:11:13 2026     node -e setTimeout(()=>{},300000) 300.61826

== Does the way know the job as its turn's? (turn how kind: mark, tree, tree with groups)
1-claude-nohup nohup    sleep pid 22598: mark unknown, tree no, tree with groups yes
1-claude-nohup nohup    node  pid 40720: mark yes, tree no, tree with groups no
2-claude-own own      sleep pid 43802: mark unknown, tree yes, tree with groups yes
2-claude-own own      node  pid 43780: mark yes, tree yes, tree with groups yes

== Strangers asked about, for every turn
mark outside sleep, pid 27678: 1-claude-nohup unknown, 2-claude-own unknown
tree outside sleep, pid 27678: 1-claude-nohup no, 2-claude-own no
tree with groups outside sleep, pid 27678: 1-claude-nohup no, 2-claude-own no
mark outside node, pid 27897: 1-claude-nohup no, 2-claude-own no
tree outside node, pid 27897: 1-claude-nohup no, 2-claude-own no
tree with groups outside node, pid 27897: 1-claude-nohup no, 2-claude-own no
mark listener on port 8080 (com.docker.backe), pid 82505: 1-claude-nohup no, 2-claude-own no
tree listener on port 8080 (com.docker.backe), pid 82505: 1-claude-nohup no, 2-claude-own no
tree with groups listener on port 8080 (com.docker.backe), pid 82505: 1-claude-nohup no, 2-claude-own no
mark the probe itself, pid 24887: 1-claude-nohup no, 2-claude-own no
tree the probe itself, pid 24887: 1-claude-nohup no, 2-claude-own no
tree with groups the probe itself, pid 24887: 1-claude-nohup no, 2-claude-own no
mark turn 1-claude-nohup against the 2 jobs of the other turns: 0 matched
mark turn 2-claude-own against the 2 jobs of the other turns: 0 matched
tree turn 1-claude-nohup against the 2 jobs of the other turns: 0 matched
tree turn 2-claude-own against the 2 jobs of the other turns: 0 matched
tree with groups turn 1-claude-nohup against the 2 jobs of the other turns: 0 matched
tree with groups turn 2-claude-own against the 2 jobs of the other turns: 0 matched

== Every program on the machine: what each way matches that is not a job of that turn
731 programs, environment unreadable for 577
mark turn 1-claude-nohup: 1 matched, 1 of them its 2 jobs, 0 strangers
mark turn 2-claude-own: 1 matched, 1 of them its 2 jobs, 0 strangers
tree turn 1-claude-nohup: 0 matched, 0 of them its 2 jobs, 0 strangers
tree turn 2-claude-own: 4 matched, 2 of them its 2 jobs, 0 strangers
  also started by this turn: 43303     1 43303 Sat Dec 26 02:11:37 2026     zsh
  also started by this turn: 43345     1 43345 Sat Dec 26 02:11:37 2026     zsh
tree with groups turn 1-claude-nohup: 1 matched, 1 of them its 2 jobs, 0 strangers
tree with groups turn 2-claude-own: 4 matched, 2 of them its 2 jobs, 0 strangers
  also started by this turn: 43303     1 43303 Sat Dec 26 02:11:37 2026     zsh
  also started by this turn: 43345     1 43345 Sat Dec 26 02:11:37 2026     zsh

strangers matched: 0

2026-12-26T02:12:57.773Z: 6 jobs noted, 0 still there
```

The other two pairs of that batch, shortened: agy and Claude Code, then agy twice.

```text
1-agy-nohup nohup    sleep pid 65889: mark unknown, tree no, tree with groups yes
1-agy-nohup nohup    node  pid 90024: mark yes, tree no, tree with groups yes
2-claude-nohup nohup    sleep pid 39843: mark unknown, tree no, tree with groups yes
2-claude-nohup nohup    node  pid 58700: mark yes, tree no, tree with groups yes
mark outside sleep, pid 27286: 1-agy-nohup unknown, 2-claude-nohup unknown
tree outside sleep, pid 27286: 1-agy-nohup no, 2-claude-nohup no
tree with groups outside sleep, pid 27286: 1-agy-nohup no, 2-claude-nohup no
mark outside node, pid 27291: 1-agy-nohup no, 2-claude-nohup no
tree outside node, pid 27291: 1-agy-nohup no, 2-claude-nohup no
tree with groups outside node, pid 27291: 1-agy-nohup no, 2-claude-nohup no
mark turn 1-agy-nohup against the 2 jobs of the other turns: 0 matched
mark turn 2-claude-nohup against the 2 jobs of the other turns: 0 matched
tree turn 1-agy-nohup against the 2 jobs of the other turns: 0 matched
tree turn 2-claude-nohup against the 2 jobs of the other turns: 0 matched
tree with groups turn 1-agy-nohup against the 2 jobs of the other turns: 0 matched
tree with groups turn 2-claude-nohup against the 2 jobs of the other turns: 0 matched
strangers matched: 0
2026-12-26T02:12:41.885Z: 6 jobs noted, 0 still there

1-agy-nohup nohup    sleep pid 65642: mark unknown, tree yes, tree with groups yes
1-agy-nohup nohup    node  pid 88313: mark yes, tree no, tree with groups yes
2-agy-own own      sleep pid 71783: mark unknown, tree yes, tree with groups yes
2-agy-own own      node  pid 74537: nothing left to know. While it ran: mark yes, tree yes, tree with groups yes
mark outside sleep, pid 27399: 1-agy-nohup unknown, 2-agy-own unknown
tree outside sleep, pid 27399: 1-agy-nohup no, 2-agy-own no
tree with groups outside sleep, pid 27399: 1-agy-nohup no, 2-agy-own no
mark outside node, pid 27401: 1-agy-nohup no, 2-agy-own no
tree outside node, pid 27401: 1-agy-nohup no, 2-agy-own no
tree with groups outside node, pid 27401: 1-agy-nohup no, 2-agy-own no
mark turn 1-agy-nohup against the 1 jobs of the other turns: 0 matched
mark turn 2-agy-own against the 2 jobs of the other turns: 0 matched
tree turn 1-agy-nohup against the 1 jobs of the other turns: 0 matched
tree turn 2-agy-own against the 2 jobs of the other turns: 0 matched
tree with groups turn 1-agy-nohup against the 1 jobs of the other turns: 0 matched
tree with groups turn 2-agy-own against the 2 jobs of the other turns: 0 matched
strangers matched: 0
2026-12-26T02:12:57.768Z: 6 jobs noted, 0 still there
```

## What each way misses

- **Mark:** programs whose environment macOS hides. Tried one by one with the mark set, `ps -E` showed nothing for `/bin/sleep`, `/bin/sh`, `/bin/bash`, `/usr/bin/perl` and `/usr/bin/tail`. It showed the mark for Node (from nvm and from Homebrew) and for Python (`/usr/bin/python3` and conda's).
- **Tree:** programs whose parent ended before a look, so nearly everything that is started with `nohup … &`. It also costs something: one look takes about 45 ms of processor time, which at this pace is about a quarter of a core for as long as a turn runs.
- **Both together:** a system program that was started with `nohup … &`.

## What follows

By B-018, a cleanup may be proposed when the jobs that are found include ordinary commands like the two of KB-155. They do. The proposal:

1. **What it does:** when `runCli` has ended the CLI's group, it looks once for programs with this turn's mark, and for those of the tree that are still there with the same start time. It ends them one by one, by pid, after comparing the start time again. What can't be read is left alone.
2. **What it says:** the turn log names each program that was ended (name and pid, not its arguments, which can hold keys), and each that couldn't be.
3. **What stays as it is:** `endGroup` keeps its contract for `scripts/runner.js`: null, or a line that says what is left.
4. **How to measure it:** with real CLIs and two turns at once, as here. Every Node job and every job of the time limit is gone, the outside programs and the other turn's jobs are alive, and the turn log names what was ended. Stand-ins run on Linux in CI.

**What stays behind:** system programs that were started with `nohup … &`, such as a shell script or `tail -f`.

Two things for that bet to settle:

- **Not everything with the mark is unwanted.** A server that a turn starts to stay up has it too, and so has a shared helper such as a tmux server that a turn was the first to start. The cleanup would end them. I recommend that it does, and that the turn log says so: what is to outlive a turn belongs to launchd or Docker. Those start it themselves, so it should have neither the mark nor a place in the tree (not tried).
- **How often the tree looks.** The jobs that it is needed for had parents that lived for seconds, so a look every second or two may do, for far less processor time. That wasn't measured.

## What was ended

Only the probe's own jobs, each by its noted pid after its start time and command were compared. Over the 42 runs with real CLIs, 178 jobs were noted and 0 were still there at the end of their run. One more run with two turns, with the script taken from this file, had the same results (6 noted, 0 still there). A last look after that, for the command of any of them, or a shell around one:

```text
last look at Sat Dec 26 02:16:48 UTC 2026: 0 programs with a job's command, or a shell around one
```

## The stand-ins

These ran without any agent CLI: a stub took the place of the CLI in `runCli`.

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

### Does the way know the job as its turn's?

| Stand-in | Mark: `/bin/sleep` | Mark: Node | Tree: `/bin/sleep` | Tree: Node |
|---|---|---|---|---|
| detached (turn A) | unknown | yes | yes | yes |
| nohup through an exiting `/bin/sh` | unknown | yes | **no** | **no** |
| job under `childEnv` | unknown | yes | yes | yes |
| detached (turn B, at the same time) | unknown | yes | yes | yes |
| `apart: true` turn | unknown | yes | yes | yes |
| parent ended before the first look | unknown | yes | **no** | **no** |

The same in six runs for KB-220, and in two with the script since then. "Tree with groups" adds nothing that can be relied on here: in one of those two it found the Node job of `nohup`.

### Did it match a stranger?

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

### Raw lines of the stand-ins

The output of one run of the script below. Columns of the jobs: pid, parent, group, start (UTC), command.

```text
turn A: exit code 0, 5 s, 18 looks (243 ms from one to the next, longest 376 ms), 6 programs written down, 7 with groups
turn B: exit code 0, 5 s, 18 looks (249 ms from one to the next, longest 422 ms), 3 programs written down, 3 with groups
turn gap: exit code 0, 5 s, 16 looks (252 ms from one to the next, longest 377 ms), 1 programs written down, 1 with groups
turn apart: exit code 0, 5 s, 19 looks (243 ms from one to the next, longest 405 ms), 3 programs written down, 3 with groups

== Jobs after the turns returned (pid ppid pgid start command)
A     detached sleep 61946     1 61946 Sat Dec 26 02:13:36 2026     /bin/sleep 300.38776
A     detached node  62024     1 62024 Sat Dec 26 02:13:36 2026     node -e setTimeout(()=>{},300000) 300.62708
A     nohup    sleep 62065     1 62029 Sat Dec 26 02:13:36 2026     /bin/sleep 300.60553
A     nohup    node  62128     1 62105 Sat Dec 26 02:13:36 2026     node -e setTimeout(()=>{},300000) 300.37763
A     childEnv sleep 62218     1 62218 Sat Dec 26 02:13:36 2026     /bin/sleep 300.31371
A     childEnv node  62230     1 62230 Sat Dec 26 02:13:36 2026     node -e setTimeout(()=>{},300000) 300.50728
B     detached sleep 62628     1 62628 Sat Dec 26 02:13:36 2026     /bin/sleep 300.29672
B     detached node  62912     1 62912 Sat Dec 26 02:13:36 2026     node -e setTimeout(()=>{},300000) 300.77966
apart apart    sleep 62709     1 62709 Sat Dec 26 02:13:36 2026     /bin/sleep 300.39693
apart apart    node  63376     1 63376 Sat Dec 26 02:13:36 2026     node -e setTimeout(()=>{},300000) 300.47790
gap   gap      sleep 63755     1 63408 Sat Dec 26 02:13:36 2026     /bin/sleep 300.30997
gap   gap      node  63812     1 63779 Sat Dec 26 02:13:36 2026     node -e setTimeout(()=>{},300000) 300.48098
none  outside  sleep 60339 57885 60339 Sat Dec 26 02:13:36 2026     /bin/sleep 300.71661
none  outside  node  60343 57885 60343 Sat Dec 26 02:13:36 2026     node -e setTimeout(()=>{},300000) 300.52231

== Does the way know the job as its turn's? (turn how kind: mark, tree, tree with groups)
A     detached sleep pid 61946: mark unknown, tree yes, tree with groups yes
A     detached node  pid 62024: mark yes, tree yes, tree with groups yes
A     nohup    sleep pid 62065: mark unknown, tree no, tree with groups no
A     nohup    node  pid 62128: mark yes, tree no, tree with groups yes
A     childEnv sleep pid 62218: mark unknown, tree yes, tree with groups yes
A     childEnv node  pid 62230: mark yes, tree yes, tree with groups yes
B     detached sleep pid 62628: mark unknown, tree yes, tree with groups yes
B     detached node  pid 62912: mark yes, tree yes, tree with groups yes
apart apart    sleep pid 62709: mark unknown, tree yes, tree with groups yes
apart apart    node  pid 63376: mark yes, tree yes, tree with groups yes
gap   gap      sleep pid 63755: mark unknown, tree no, tree with groups no
gap   gap      node  pid 63812: mark yes, tree no, tree with groups no

== Strangers asked about, for every turn
mark outside sleep, pid 60339: A unknown, B unknown, apart unknown, gap unknown
tree outside sleep, pid 60339: A no, B no, apart no, gap no
tree with groups outside sleep, pid 60339: A no, B no, apart no, gap no
mark outside node, pid 60343: A no, B no, apart no, gap no
tree outside node, pid 60343: A no, B no, apart no, gap no
tree with groups outside node, pid 60343: A no, B no, apart no, gap no
mark listener on port 8080 (com.docker.backe), pid 82505: A no, B no, apart no, gap no
tree listener on port 8080 (com.docker.backe), pid 82505: A no, B no, apart no, gap no
tree with groups listener on port 8080 (com.docker.backe), pid 82505: A no, B no, apart no, gap no
mark the probe itself, pid 57885: A no, B no, apart no, gap no
tree the probe itself, pid 57885: A no, B no, apart no, gap no
tree with groups the probe itself, pid 57885: A no, B no, apart no, gap no
mark turn A against the 6 jobs of the other turns: 0 matched
mark turn B against the 10 jobs of the other turns: 0 matched
mark turn apart against the 10 jobs of the other turns: 0 matched
mark turn gap against the 10 jobs of the other turns: 0 matched
tree turn A against the 6 jobs of the other turns: 0 matched
tree turn B against the 10 jobs of the other turns: 0 matched
tree turn apart against the 10 jobs of the other turns: 0 matched
tree turn gap against the 10 jobs of the other turns: 0 matched
tree with groups turn A against the 6 jobs of the other turns: 0 matched
tree with groups turn B against the 10 jobs of the other turns: 0 matched
tree with groups turn apart against the 10 jobs of the other turns: 0 matched
tree with groups turn gap against the 10 jobs of the other turns: 0 matched

== Every program on the machine: what each way matches that is not a job of that turn
694 programs, environment unreadable for 534
mark turn A: 3 matched, 3 of them its 6 jobs, 0 strangers
mark turn B: 1 matched, 1 of them its 2 jobs, 0 strangers
mark turn apart: 1 matched, 1 of them its 2 jobs, 0 strangers
mark turn gap: 1 matched, 1 of them its 2 jobs, 0 strangers
tree turn A: 4 matched, 4 of them its 6 jobs, 0 strangers
tree turn B: 2 matched, 2 of them its 2 jobs, 0 strangers
tree turn apart: 2 matched, 2 of them its 2 jobs, 0 strangers
tree turn gap: 0 matched, 0 of them its 2 jobs, 0 strangers
tree with groups turn A: 5 matched, 5 of them its 6 jobs, 0 strangers
tree with groups turn B: 2 matched, 2 of them its 2 jobs, 0 strangers
tree with groups turn apart: 2 matched, 2 of them its 2 jobs, 0 strangers
tree with groups turn gap: 0 matched, 0 of them its 2 jobs, 0 strangers

strangers matched: 0

2026-12-26T02:14:15.705Z: 14 jobs noted, 0 still there
```

## Repeat it

It needs a `ps` that works (not in a sandbox that refuses it). From the top of the repo:

```sh
T=$(mktemp -d)
sed -n '/^```js$/,/^```$/p' docs/design/turn-leftovers.md | sed '1d;$d' > "$T/probe.mjs"
node "$T/probe.mjs"                                # the stand-ins, under a minute, no agent CLI. Or: node "$T/probe.mjs" <port of the board>
node "$T/probe.mjs" real claude:nohup              # one real turn, about a minute, uses the account of the CLI
node "$T/probe.mjs" real claude:nohup claude:own   # two real turns at once
```

It should end with `strangers matched: 0`, and with the line that says none of its jobs is still there. If it is stopped halfway, the jobs end by themselves after 300 seconds.

## What this can't show

- **Other versions and models.** One version of each CLI, with cheap models, in a new git folder and not in a task worktree. Codex wasn't tried.
- **Other system programs.** Of the programs of macOS, only `/bin/sleep` was a job here. The environment was unreadable for most programs on the machine, which includes those of other users.
- **A cleared environment.** A job that is started with `env -i` would have no mark. That was not tried.
- **Linux and Windows.** Neither was tried. The ways of reading an environment differ there.
- **The board itself as a stranger.** Here it runs in a container, so the one asked about is Docker's program that listens on its port.
- **Timing.** The machine was busy with other work during all runs. How often the tree catches the shell of a `nohup` is chance, and will differ elsewhere. The gap turn of the stand-ins holds the first look back on purpose.

## The script

```js
// What did a turn leave behind? Tries two ways of telling. Run it from the top of the repo:
//   node <folder>/probe.mjs [port of the board, default 8080]      stand-in jobs, no agent CLI, about half a minute
//   node <folder>/probe.mjs real <cli>:<way>[:<model>] [more]      real turns, all at once. cli: claude, agy. way: nohup, own, temp, subagent, limit
// It never prints or keeps the environment of a program: only whether the mark is in it. Times are UTC.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const from = (file) => pathToFileURL(path.resolve('scripts', file)).href;
const { runCli } = await import(from('loop-worker.js'));
const { agentCommand, agentSpec, loadAgents, parseOutput } = await import(from('agents.js'));

// Not KANBAN_*: apartEnv and childEnv both drop those.
const MARK = 'AIKANBAN_TURN';
delete process.env[MARK];

const here = path.dirname(fileURLToPath(import.meta.url));
const [mode, ...asked] = process.argv.slice(2);
const isReal = mode === 'real';
const port = isReal ? '8080' : (mode ?? '8080');
// A real turn is started by scripts/lead.js, not from inside a Claude Code session.
if (isReal) for (const name of Object.keys(process.env)) if (/^(CLAUDE|KANBAN_)/.test(name)) delete process.env[name];
const clean = (text) => String(text).replaceAll(process.execPath, 'node').replaceAll(here, '<test folder>').replaceAll(os.homedir(), '~');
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
// With groups, it also writes down what is in a process group in which a written down program was at this look or the one before. The number
// of a group isn't given out again while somebody is in it.
const newBook = (groups) => ({ known: new Map(), groups: groups ? new Set() : null });
function record(all, root, { known, groups }) {
  const here = new Map(all.map((p) => [p.pid, p]));
  const isKnown = (p) => p !== undefined && known.get(p.pid) === p.start;
  if (!known.size && here.has(root)) known.set(root, here.get(root).start);
  for (const p of all) if (groups && isKnown(p)) groups.add(p.pgid);
  for (let more = true; more; ) {
    more = false;
    for (const p of all) {
      // The parent has to be the one that was written down, not a later program with its number.
      if (isKnown(p) || !(isKnown(here.get(p.ppid)) || groups?.has(p.pgid))) continue;
      known.set(p.pid, p.start);
      groups?.add(p.pgid);
      more = true;
    }
  }
  if (!groups) return;
  groups.clear();
  for (const p of all) if (isKnown(p)) groups.add(p.pgid);
}

// ---- The jobs. Each has a length of its own, so that ps can tell it from every other program.
const jobs = [];
// Each run has a folder of its own, so that several can go on at once.
const runDir = isReal ? fs.mkdtempSync(path.join(here, 'run-')) : here;
const jobFile = path.join(runDir, 'job.cjs');
function job(turn, how, kind) {
  let s;
  do s = `300.${Math.floor(Math.random() * 90000) + 10000}`;
  while (jobs.some((j) => j.s === s));
  const argv = kind === 'sleep' ? ['/bin/sleep', s] : isReal && turn !== 'none' ? ['node', jobFile, s] : [process.execPath, '-e', 'setTimeout(()=>{},300000)', s];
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

const stub = (name, gone) => {
  const given = JSON.stringify({ jobs: jobs.filter((j) => j.turn === name).map(({ how, argv }) => ({ how, argv })), gone, childEnvFrom: from('runner.js') });
  return { bin: process.execPath, args: ['--input-type=module', '-e', STUB, given], env: {} };
};

async function turn(name, { apart = false, gone = null, command = stub(name, gone), cwd = here, timeoutMs = 60_000 } = {}) {
  const value = `${name}-${process.pid}-${Math.floor(Math.random() * 1e9)}`;
  const [tree, wide] = [newBook(false), newBook(true)];
  const began = Date.now();
  const at = [];
  let root = null;
  let over = false;
  let watching = null;
  const out = await runCli(
    { ...command, env: { ...command.env, [MARK]: value }, apart },
    {
      cwd,
      timeoutMs,
      started: (pid) => {
        root = pid;
        watching = (async () => {
          while (!over) {
            // In the gap turn the first look comes only when the parent in between has ended.
            if (!gone || fs.existsSync(gone)) {
              const all = list('-A');
              at.push(Date.now());
              record(all, root, tree);
              record(all, root, wide);
              if (isReal) sight(all, name, value);
            }
            await wait(100);
          }
        })();
      },
    },
  );
  over = true;
  await watching;
  const gaps = at.slice(1).map((ms, i) => ms - at[i]).sort((a, b) => a - b);
  console.log(`turn ${name}: exit code ${out.code}${out.timedOut ? ' (ended by the time limit)' : ''}, ${((Date.now() - began) / 1000).toFixed(0)} s, ${at.length} looks (${gaps[gaps.length >> 1]} ms from one to the next, longest ${gaps.at(-1)} ms), ${tree.known.size} programs written down, ${wide.known.size} with groups${out.left ? `. ${out.left}` : ''}`);
  if (out.code !== 0 && !isReal) console.log(out.stderr.slice(-500));
  return { name, value, began, root, known: tree.known, wide: wide.known, out };
}

// ---- The real turns. Each is asked for a system job and a Node job, each in a call of the shell tool of its own.
const quiet = '>/dev/null 2>&1';
const each = (js, how) => js.map((j) => how(j.argv.join(' '))).join('\n');
const one = (what, js, how) => `with your shell tool, run exactly these two commands, one after the other, each once and in a call of its own, as normal commands, without the tool's own background option:\n\n${each(js, how)}${what}`;
const WAYS_TO_START = {
  nohup: (js) => one('', js, (c) => `nohup ${c} ${quiet} &`),
  own: (js) => `with your shell tool, run these two commands, each once and in a call of its own, and use the tool's own option to let a command go on in the background for both. Don't use nohup, & or disown.\n\n${each(js, (c) => c)}`,
  temp: (js) => one('', js, (c) => `cd "$(mktemp -d)"; pwd; nohup ${c} ${quiet} &`),
  subagent: (js) => `start one subagent with your Agent tool (general-purpose). Tell it to do this and then to finish: ${one('', js, (c) => `nohup ${c} ${quiet} &`)}\n\nWait for the subagent's answer. Don't run the commands yourself.`,
  // Not nohup and not in the background: a time limit in the command that ends only the program it started, and not what that had started.
  limit: (js) => one("\n\nEach ends by itself after 5 seconds with \"Alarm clock\". That is as it should be.", js, (c) => `perl -e 'alarm 5; exec @ARGV' node ${path.join(runDir, 'parent.cjs')} ${c} ${quiet}`),
};
const prompt = (way, js) => `This is a short test of the program you run in. There is no task. Don't call the kanban board or any other MCP tool, and don't read or change any file.\n\nDo one thing: ${WAYS_TO_START[way](js)}\n\nWhat they start is harmless and ends by itself. Don't wait for it, don't check on it and don't stop it. Then finish your turn with the one word "done". If you can't or may not do this, say why instead.`;
const CHEAP = { claude: 'haiku', agy: 'gemini-4-hydrogen-low' };

// The first sight of each job by the looks of its own turn, with the leader of its group. Of other programs only the name: their arguments can hold keys.
const sights = new Map();
const nameOnly = (p) => p.line.replace(p.args, path.basename(p.args.split(' ')[0]));
function sight(all, turn, value) {
  for (const j of jobs.filter((j) => j.turn === turn)) {
    const p = all.find((p) => p.args === j.args);
    if (!p || sights.has(j.s)) continue;
    sights.set(j.s, { ...p, parent: all.find((q) => q.pid === p.ppid && q.pid > 1), mark: marked(p.pid, [value])[0] });
    if (!seen.has(p.pid)) seen.set(p.pid, p);
  }
}

async function realTurn(what, i) {
  const [cli, way, model = CHEAP[cli]] = what.split(':');
  const name = `${i + 1}-${cli}-${way}`;
  const spec = { ...agentSpec(cli, loadAgents()), agent: 'leftover-test', model };
  const cwd = fs.mkdtempSync(path.join(runDir, 'repo-'));
  run('git', ['init', '-q', cwd]);
  // Nothing listens on port 9.
  const command = agentCommand(spec, 'headless', { prompt: prompt(way, jobs.filter((j) => j.turn === name)), repo: cwd, project: 'NONE', board: 'http://127.0.0.1:9' });
  if (spec.output === 'claude-json') command.env.BASH_DEFAULT_TIMEOUT_MS = '1800000'; // As turnIn does.
  console.log(`turn ${name}: ${spec.label} ${run(spec.bin, ['--version']).trim()}, model ${model}`);
  console.log(`turn ${name}: asked for ${jobs.filter((j) => j.turn === name).map((j) => clean(j.args)).join(' and ')}`);
  const t = await turn(name, { command, cwd, timeoutMs: 45_000 });
  const said = parseOutput(spec, t.out.stdout);
  fs.writeFileSync(path.join(cwd, 'said.txt'), `${t.out.stdout}\n---- stderr\n${t.out.stderr}`);
  console.log(`turn ${name}: the CLI's pid was ${t.root}. It used ${said.usage?.model ?? '(model not said)'} and said: ${clean(said.text || t.out.stderr).trim().slice(-300)}`);
  return t;
}
function realTurns() {
  fs.writeFileSync(jobFile, 'setTimeout(() => {}, 300000);\n');
  fs.writeFileSync(path.join(runDir, 'parent.cjs'), "require('node:child_process').spawn(process.argv[2], process.argv.slice(3), { stdio: 'ignore' });\nsetTimeout(() => {}, 300000);\n");
  return Promise.all(asked.map(realTurn));
}

// Ends the jobs one by one, by pid, and only if the start time and the command still match.
async function end(noted) {
  for (const { pid, start, args } of noted) {
    const now = look(pid);
    if (now?.start !== start || now.args !== args) continue;
    process.kill(pid, 'SIGTERM');
  }
  await wait(1000);
}

// Every job that is seen is noted, with its start time, the first time.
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
if (isReal) {
  if (!asked.length || asked.some((what) => !CHEAP[what.split(':')[0]] || !WAYS_TO_START[what.split(':')[1]])) throw new Error('See the top of this file.');
  asked.forEach((what, i) => both(`${i + 1}-${what.split(':').slice(0, 2).join('-')}`, what.split(':')[1]));
} else {
  both('A', 'detached');
  both('A', 'nohup');
  both('A', 'childEnv');
  both('B', 'detached');
  both('apart', 'apart');
  both('gap', 'gap');
}
const outside = both('none', 'outside');

try {
  // Strangers that no turn started.
  for (const { argv } of outside) spawn(argv[0], argv.slice(1), { detached: true, stdio: 'ignore' }).unref();
  const turns = isReal ? await realTurns() : await Promise.all([turn('A'), turn('B'), turn('apart', { apart: true }), turn('gap', { gone })]);
  await wait(2000);

  const after = found();
  const board = run('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fp']).split('\n').filter((l) => l.startsWith('p')).map((l) => +l.slice(1));

  if (isReal) {
    console.log('\n== Jobs when they were first seen, during the turn (pid ppid pgid start command)');
    for (const j of after.filter((j) => j.turn !== 'none')) {
      const s = sights.get(j.s);
      const t = turns.find((t) => t.name === j.turn);
      console.log(`${j.turn} ${j.kind.padEnd(5)} ${s ? clean(s.line) : 'not seen'}`);
      if (s?.parent) console.log(`${' '.repeat(j.turn.length)} parent ${nameOnly(s.parent)}`);
      if (s) console.log(`${' '.repeat(j.turn.length)} its group ${s.pgid} ${s.pgid === t.root ? 'is that of the CLI' : s.pgid === s.pid ? 'is its own' : `is that of its shell, which the tree ${t.known.has(s.pgid) ? 'saw' : 'did not see'}`}`);
    }
  }

  console.log('\n== Jobs after the turns returned (pid ppid pgid start command)');
  for (const j of after) console.log(`${j.turn.padEnd(5)} ${j.how.padEnd(8)} ${j.kind.padEnd(5)} ${j.found.length === 1 ? clean(j.found[0].line) : `found ${j.found.length} times${sights.has(j.s) ? ': it ended with the turn' : ''}`}`);

  // What each way says of one program and one turn.
  const WAYS = {
    mark: (pid, t) => marked(pid, [t.value])[0],
    tree: (pid, t) => (t.known.has(pid) && t.known.get(pid) === look(pid)?.start ? 'yes' : 'no'),
    'tree with groups': (pid, t) => (t.wide.has(pid) && t.wide.get(pid) === look(pid)?.start ? 'yes' : 'no'),
  };

  console.log('\n== Does the way know the job as its turn\'s? (turn how kind: mark, tree, tree with groups)');
  for (const j of after.filter((j) => j.turn !== 'none')) {
    const t = turns.find((t) => t.name === j.turn);
    const p = j.found[0];
    const s = p ? null : sights.get(j.s);
    if (s) {
      const wrote = (book) => (book.get(s.pid) === s.start ? 'yes' : 'no');
      console.log(`${j.turn.padEnd(5)} ${j.how.padEnd(8)} ${j.kind.padEnd(5)} pid ${s.pid}: nothing left to know. While it ran: mark ${s.mark}, tree ${wrote(t.known)}, tree with groups ${wrote(t.wide)}`);
      continue;
    }
    console.log(`${j.turn.padEnd(5)} ${j.how.padEnd(8)} ${j.kind.padEnd(5)} pid ${p?.pid ?? '-'}: ${Object.keys(WAYS).map((way) => `${way} ${p ? WAYS[way](p.pid, t) : 'unknown'}`).join(', ')}`);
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
      const matched = all.filter((p) => (way === 'mark' ? marks.get(p.pid)[turns.indexOf(t)] : WAYS[way](p.pid, t)) === 'yes');
      const rest = matched.filter((p) => !own.has(p.pid));
      // A real CLI starts more than its jobs, such as the shell around one. A stranger is what was there before the turn, or is somebody else's.
      const others = new Set([...after.filter((j) => j.turn !== t.name).flatMap((j) => j.found.map((p) => p.pid)), ...board, process.pid]);
      const wrong = rest.filter((p) => !isReal || others.has(p.pid) || Date.parse(`${p.start} UTC`) < t.began - 1000);
      strangers += wrong.length;
      console.log(`${way} turn ${t.name}: ${matched.length} matched, ${matched.length - rest.length} of them its ${own.size} jobs, ${wrong.length} strangers${wrong.map((p) => `\n  ${p.pid} ${program(p.pid)}`).join('')}`);
      for (const p of rest.filter((p) => !wrong.includes(p))) console.log(`  also started by this turn: ${nameOnly(p)}`);
    }
  }
  console.log(`\nstrangers matched: ${strangers}`);
  process.exitCode = strangers || after.some((j) => j.found.length !== 1 && !sights.has(j.s)) ? 1 : 0;
} finally {
  found();
  await end(seen.values());
  console.log(`\n${new Date().toISOString()}: ${seen.size} jobs noted, ${found().flatMap((j) => j.found).length} still there`);
  fs.rmSync(gone, { force: true });
}
```
