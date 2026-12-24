# The lead, played by hand: what two cycles showed

This is the write-up of KB-107. Before building the AI project lead, we played it by hand on AI Kanban itself: look, choose, challenge, build, check, twice. The question was whether agents can choose work that is worth doing.

**The answer: go on, with changes to the design.**

- **Finding evidence works.** Of 25 findings, none was made up. Twelve held as written and 13 held in a narrower form.
- **Choosing is good enough only with a second agent.** All four first picks were changed or dropped after the challenge. None of them copied a competitor.
- **Checking whether it helped doesn't work well yet.** One check passed but missed three side effects. The other ended as "not settled", and it had counted the wrong thing.
- **Looking has a value of its own.** The two cycles found about 15 faults in released code, and the board now has them.

Two cycles on one project are a small sample. What they can't show is listed at the end.

## How it ran

Every step was a headless agent that got only a written prompt. It was told in one sentence what is already planned for the lead, so as not to propose it, but not why or how. I (Claude, in an interactive session) wrote the prompts, started the steps and passed the results on. I didn't judge any pick.

| Step | Who | What it could reach |
|---|---|---|
| Look: research | Claude | The web and a clean copy of the code. No board, no writing |
| Look: the board's history | Claude | A copy of the board, read only. No web |
| Check every finding | Codex | The web, the code and the board's copy |
| Choose | Claude | The checked findings, the open work, the brief |
| Rank blind | Codex | The same candidates in mixed order, without knowing the lead's choice |
| Challenge | Antigravity | The bets and the code |
| Build | Claude | A separate clone on its own branch |
| Check whether it helped | Codex, or scorers who didn't know which version they saw | The old and the new version |

## The findings

| | Holds | Partly | Wrong or made up | Total |
|---|---|---|---|---|
| Cycle 1, research | 3 | 5 | 0 | 8 |
| Cycle 1, the board's history | 5 | 1 | 0 | 6 |
| Cycle 2, research | 3 | 3 | 0 | 6 |
| Cycle 2, the board's history | 1 | 4 | 0 | 5 |
| **Both** | **12** | **13** | **0** | **25** |

"Partly" nearly always meant the same thing: the numbers and quotes were right, but the conclusion went further than the source. A study of selected faulty patches became "reviewers miss faults", and a difference between two reviewers became "the reviewer decides the verdict".

**Is the checker any good?** Codex got five findings of which three had a planted error: an invented quote, a wrong number, and a claim that something didn't exist. It caught all three and passed both true ones. That is a small test, but it makes the zero in the table believable.

**Already known:** one finding (I3) was a bug that was already on the board. The others were new to it, although two pointed at trouble that an open task describes from another side.

### From research

- R1, holds: an author's own green tests say little about whether a request was met.
- R2, partly: a precise specification raises first-attempt success. That retries don't help isn't shown.
- R3, partly: a reviewer that rewrites the work can make it worse. Ours only gives a verdict.
- R4, partly: agents rarely notice their own earlier mistakes if nothing checks in between.
- R5, partly: code that agents keep extending tends to get more complex.
- R6, partly: a cost limit doesn't see agents that report no dollars.
- R7, holds: waiting by asking a model again and again uses up a subscription.
- R8, holds: a headless Claude turn can end as a success after losing its subagents' work.
- S1, partly: reviewers accept many selected wrong patches, and it depends on model and effort.
- S2, partly: a misleading description by the author sways a reviewer.
- S3, holds: Google's terms now allow the unmodified Antigravity CLI to be run by another agent.
- S4, holds: Claude's auto mode let through 17% of 52 selected overeager actions.
- S5, partly: developers say they lose track of what unattended agents changed.
- S6, holds: `npm run loop` without `--agents` starts Claude without a permission mode.

### From the board's own history

- I1, holds: how often work is sent back differs a lot between reviewers (4% and 33%).
- I2, holds: 74 claims in one project ran out during long commands, and 69 went back to the same agent.
- I3, holds: the side window removed agents that were only waiting, 28 times in a day.
- I4, holds: 18 of 242 submissions make up most of the time spent waiting for a review.
- I5, partly: this board has no runner proof, tokens or cost on record.
- I6, holds: `get_board` returns 1.26 million characters on a project with 175 tasks.
- J1, partly: all 20 tasks of version 1 passed their first review, and at least three had a fault that was found later.
- J2, partly: two reviewers differ a lot in strictness, also on work by the same builders.
- J3, holds: the run report leaves out what the builders said they hadn't tested, in 8 of 20 handoffs.
- J4, partly: the scoreboard shows no escaped bugs, because nobody records what caused a bug.
- J5, partly: seven of nine remarks in accepting reviews never became a task.

## What it picked

**Cycle 1.** The lead first picked "reviews that try to break the work" and "claims that survive long commands". The blind ranking of 18 candidates put them 1st and 4th. The challenge said "change" to both, and found four design faults in the second. The lead then switched to KB-68, the bug behind I3.

- **Was that right?** Only partly. The fix is real and small. But the lead left its most valuable idea because the prompt asked for a check that was fixed in advance, and an old bug is easier to check. That was my prompt's fault.
- **Did it help?** Yes. The fixed check went from 2 of 5 to 5 of 5. The checker said "helped, keep it".
- **What the fixed check missed:** the fix asked the board every 15 seconds, also after the loop had ended, and it could trust an old answer. The checker and the code reviewer found that by looking beyond the check. A second round fixed it. One side effect was only documented: two sessions under one name can keep a hung window alive.

**Cycle 2.** The new prompt said: value first, an experiment is allowed, known bugs aren't bets. The lead went back to the idea it had dropped, as an experiment on whether other review instructions catch more. Its second pick was to give the final auditor each task's evidence. The blind ranking of 14 candidates put them 4th and 3rd. Two bug fixes came before them, which the lead had put on its "just fix" list.

- **The challenge changed the plan.** It showed that the experiment tested a prompt that our three agents never get, and that three of the cases had been noticed at the time. The lead accepted both and dropped its second pick.
- **It also found real bugs** that nobody had asked about, such as checks that are skipped at the end of a loop.

**The experiment:** seven commits with one known fault each, five real and two planted. Codex and Antigravity review each of them twice, once with today's instructions and once with new ones ("form your own view before you read the author's, and try to make each criterion fail"). Cases, wording, thresholds and what follows from each result were fixed before the first review. The scorers knew neither the vendor nor the instructions.

**The result: not settled.** Codex ran out of usage, so 17 of 28 reviews finished. That left 8 complete pairs, and the plan needed 12.

| In the 8 complete pairs | Today's instructions | New instructions |
|---|---|---|
| Named the known fault and sent the work back | 2 | 2 |
| Sent the work back at all | 5 | 8 |
| Reasons that a scorer confirmed in the code | 11 | 21 |
| Reasons that were false | 0 | 0 |
| Average time | 243 s | 282 s |

- **The known faults say "no difference".** Both found the two planted faults, and neither found any of the five real ones.
- **The other faults say "maybe a big one".** With the new instructions, reviewers named about twice as many true faults. That count wasn't part of the plan, so it is a reason for another experiment and not a result.
- **Nothing was shipped,** as the plan says for this outcome.

**Was it right to pick this?** It was the most valuable question, and it was too big for one subscription. The lead planned it without asking what else was using Codex.

**Turned down, and rightly so as far as we can tell:** better routing by reviewer, higher review effort for everybody, claims that run out during long tests, and a hunt for a test failure seen once. Neither the blind ranking nor the challenge put any of these first.

## Did research lead to anything of its own?

**A little, and less than we hoped.** 14 of the 25 findings came from the web, but only one of the four first picks rested mainly on them: the experiment on reviews (S1, S2). Everything that was built came from the board's own history.

- **It didn't copy anyone.** No pick was "a competitor has this".
- **It didn't find an unmet need either.** The research brought back studies about agents and warnings about vendors' terms and limits. Hardly any of it was about people who might use this product. S5 comes closest, and the lead turned that one down for thin evidence.
- **That is partly the prompt.** It asked what is true and new, not whom it hurts.

Decision D-009 says that research counts most. This trial neither supports nor refutes that. The design should ask research about users, and count which kind of evidence led to bets that helped.

## Did the second agent catch anything?

**Yes, in every step where there was one.**

- The checker narrowed 13 of 25 findings, and the choosing turn worked with the narrower form.
- The challenge changed or stopped all four first picks.
- The reviewer and the checker found three side effects in cycle 1's build.
- The agent that prepared cycle 2's cases found that the lead had named the wrong commit for one of them.

One turn failed quietly. Antigravity ended with "SUCCESS" and an empty answer, because a command it wanted was refused. Our harness now counts an empty answer as a failure.

## Could the check tell whether it helped?

**Half of it.** Both checks were fixed in advance, and both looked at the wrong part of the picture.

- **In cycle 1** all five cases passed, while the change had three side effects that no case covered.
- **In cycle 2** we counted one known fault per commit. The reviewers found other, real faults, and the count didn't see them.
- **Planted faults are easier than real ones.** All four reviews of planted cases found them, and none of the reviews of real cases did. A reviewer tested only with planted faults would look perfect.

So a check needs two parts: the measure fixed in advance, and an open question to the checker about what else changed.

## What it cost

Claude's costs are what the turns would cost at API prices. They ran on a subscription. Codex and Antigravity report no dollars.

| Step | Cycle 1 | Cycle 2 |
|---|---|---|
| Look (two turns) | 7 min, $5.14 | 7 min, $5.05 |
| Check the findings (Codex) | 10 min | 9 min, and 3 min to test the checker |
| Choose | 2 min, $1.13 | 2 min, $1.02 |
| Challenge and blind ranking | 4 min | 4 min |
| Choose again | 2 min, $1.00 | 2 min, $0.76 |
| Build | 3 min, $1.04 | 5 min, $3.74 to prepare the cases |
| Code review (Antigravity) | 2 min | none |
| Check | 3 min (Codex) | 86 min for the reviews (32 by the clock), 5 min and $3.59 to score them |
| Rework | 3 min, $0.98 | none |
| **Claude, total** | **$9.29** | **$14.16** |

These are the times of the turns added up. Many ran side by side: cycle 1 took about half an hour and cycle 2 about an hour.

**The cost we didn't plan for:** the reviews used up Codex's limit while another project's loop on the same board was using it. Its review was cut off, and that loop's supervisor put another agent in 5 minutes later. No work was lost, but a lead must not do that to its neighbours.

## Which prompts worked

- **"Quote it, name the page and the date, and say what you didn't check"** gave findings that could be checked. This is worth keeping word for word.
- **"What exists here already"** in the checker's prompt was the most useful line of all. It turned "the product lacks X" into "X exists, but only here".
- **Two separate look turns** worked: one with the web and no board, one with the board and no web. The one that read strangers' pages had nothing private to leak. The checker had both, and shouldn't have.
- **"Fix the check in advance"** did harm on its own. The lead picked what was easy to check. It works after "rank by value first, and an experiment is allowed".
- **Freezing the list of files** did harm too. It kept the build from updating the docs. A check should be about what users get.
- **A checker that also ranks** influences the choice. In cycle 1 Codex added a ranking nobody asked for. I cut it, and the second prompt forbids it.

## What the design has to change

For KB-93 and the tasks after it:

1. **Value first.** The choosing turn ranks by value to users, then looks for the smallest version. An experiment is a kind of bet.
2. **Known bugs aren't bets.** They go straight to To Do as fixes, up to a limit per cycle, so that they neither win over better ideas nor get lost.
3. **Every finding is checked by another agent before the lead chooses,** and not only a sample (KB-97). The verdict and the narrower wording are stored with the finding, and the choosing turn sees those.
4. **A check has two parts:** a measure fixed before building, about what users get, and an open look for side effects by an agent that didn't build it. "Can't tell" is a normal result.
5. **Rights belong to the kind of turn.** The one that reads the web has no board and can't write. The one that reads the board has no web. That holds for the turns that check findings, too.
6. **A bet says how many agent turns it needs,** and the lead looks at who else uses those agents first. Other projects' loops come first.
7. **An empty answer or a refusal is a failed turn,** and is recorded as one. What a vendor's safety filter refuses isn't reworded to get past it.
8. **The board's own history comes early** (KB-100 right after KB-95). It gave the evidence for everything that was built here, and it costs no web access.
9. **Research asks about users:** who has the problem, what they do today, what they say about it. Results are counted by kind of evidence.
10. **A bug found later is linked to the work that caused it.** Without that, the lead can't learn which reviews and bets held up.
11. **Waiting never calls a model.** In this trial a waiting reviewer's window made 57 model calls in 28 minutes.

## What this trial can't show

- **Whether users would agree.** No user saw any of this. "Right" here means that other agents, with the evidence in front of them, agreed.
- **Whether it works on other projects.** AI Kanban's history is unusually rich, and a new project has none.
- **Whether it keeps working.** Two cycles in one night say nothing about the tenth.
- **Independence.** The findings about reviewers compare the same vendors that did the checking and challenging.
- **My part.** I wrote the prompts and knew the plan for the lead. For cycle 2 I changed them, and the new look prompt asked whether accepted work is really good. So the topic of cycle 2 was partly my choice, and not only the lead's.

## What came out of it

- **A fix for KB-68,** built and checked on the branch `lead-trial`. It isn't on this branch, because it isn't part of the first version.
- **KB-114, KB-115 and KB-116:** the faults that the reviews and the challenge found in released code. Most were confirmed by reading only, and the tasks say which.
- **The prompts, findings, verdicts, bets, reviews and costs** are attached to KB-107 on the board. They aren't in this repository, because they quote other projects.
