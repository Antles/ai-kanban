# The project lead

How a loop goes from building what somebody asked for to deciding what is worth building. This is the design for the first version of the AI project lead (epic KB-92). It uses what the trial by hand showed ([lead-trial.md](lead-trial.md)). The tasks that build it are named where they apply.

**In one paragraph.** A loop runs in one of two modes. In *goal* mode it works toward a goal somebody wrote and then stops, as it always has. In *lead* mode it has a *brief* (who the product is for) instead of a goal, and it goes around: look for evidence, check it, choose a few *bets*, have another agent challenge them, build them, check whether they helped. It never says it's finished. When nothing is worth doing, it rests. **Agents decide, a second agent checks every decision, and the Director can correct any of it at any time but never has to.**

## 1. Words

| Word | What it is |
|---|---|
| **Brief** | Who the product is for and what counts as value. One per project (KB-94) |
| **Finding** | Something seen that may matter to users, with what shows it. `F-012` (KB-95) |
| **Bet** | A change, or an experiment, that the lead expects to help users. It says how we'll know (KB-96) |
| **Fix** | A known bug that goes straight to To Do, without a bet |
| **Lead turn** | One question for one agent, such as "look into this" or "challenge this bet" (KB-97, KB-98) |
| **Cycle** | Look, check the findings, choose, challenge, build. Results come later, when they can be checked |
| **Result** | Whether a bet helped (KB-99) |

## 2. The cycle

| Step | Who (role) | What comes out |
|---|---|---|
| 1. Draft the brief, once | `plan` | A brief from the code and its docs, with its guesses marked |
| 2. Check the draft | `review`, another agent | What it doubts, and the alternatives with their addresses |
| 3. Look, 3 turns by default, 2 of them research | `plan` | Findings |
| 4. Check the findings | `review`, another agent | Each one holds, holds partly (with a narrower wording) or is wrong |
| 5. Choose | `plan` | Bets, fixes, nothing, or "later". How many is for the agent that chooses, and it says why |
| 6. Challenge | `review`, another agent | Accept, change or drop, and the starting point, measured |
| 7. Plan the bet's tasks, with the loop's `plan` turn | `plan` | Tasks in the bet's epic |
| 8. Build, review, prove, land | as today | Merged work |
| 9. Check the result, when it is due | `review`, an agent that built no part of it if there is one (section 7) | Helped, not enough, didn't help or can't tell |

**What a look turn is asked** comes from a list in `src/looks.js`: five questions for research (what users complain about, what nobody does well yet, how they get by today, what changed lately, what has been measured), two about better ways of working, three for using the product, two for its code and two for its history. Each kind goes through its questions in turn, so two looks in a row never ask the same. `look_turns` in the loop's config says how many looks come before a choice, 0 to 12. **The two about ways of working** (KB-243, D-044) ask what has been measured to work better than how this project is built, tested, reviewed and brought to users, and which method from somewhere else could solve what goes wrong here again and again. They are looked up on the web like research, under the same limits, and their findings are of kind `research`, so with `research_sees_code` off they say that nobody compared them with the code. They aren't about users, so they take no place of the research that is: they take turns with the looks inside, as the second of them (use, ways, code, history). With fewer than three looks in a round there is no such place, and they aren't asked. The second question starts from what the board's fixed rules count as trouble, and only the rules' own words for it go to the turn on the web, such as "claims that ran out": no count, task or words of anybody's. Without any trouble it isn't asked. When research isn't possible, looks inside the project take its place, and the history is only looked at when at least ten submissions in 30 days make one.

**When the agent that a look or a check needs is away** (KB-207). The others wait for it for up to an hour. Research counts most (D-018), so a round shouldn't lose it because an agent rests for half an hour. If it is away for longer, the others go on. Before that, the lead chose nothing for as long as the only agent with the web, or the only one that could check a finding from there, was out of usage, although there was other evidence that was checked already.

- **How long it is away** runs from when it first couldn't work until it is due back. Tries in between that came to nothing don't start it anew, or an agent that tries every 15 minutes would hold up everybody for good. Once it got something done in between (it answered a turn, submitted a task or gave a verdict, `didAnything` in `src/rests.js`), the next rest is a new absence. Time at a turn is never time away: a look that ran for two hours and then hit a limit counts for nothing, and only the rests before and after it are added up. For one that says nothing, what counts is how long nobody has heard from it, at most since the loop started or was changed. The machine's sleep doesn't count.
- **Why an hour:** an agent that doesn't know when it can work again first rests for 30 minutes at most, and that fits in. A usage limit of five hours doesn't, nor one of a week.
- **The others choose from the evidence that is checked,** and the turn says why there is no research (`research`). A finding that waits for its check keeps waiting. It is checked when that agent is back, and a later choice gets it.
- **Without evidence to choose from,** looks inside the project take the place of the research that is left. If nothing comes of them, the lead rests.
- **The research is made up for.** A round that went without it because somebody was away gets it as soon as that agent is back, also during the rest that followed (`research_away` in the turn's `about`). The rest goes on meanwhile, so an agent that only tries whether it can work again starts no new round for the others.
- **No research while nobody can check it** for so long. The findings would pile up, and everybody would wait for all of those checks at once when that agent is back.
- **Where nobody could go on, nothing changes.** That takes an agent that plans and another that may judge what it chooses. With two agents, the one that is left prepares what it can, and the choice waits for the other. A choice that nobody can challenge would gain nothing and cost the research.
- **It is one rule** (`soon` in `src/looks.js`) for the turns, for what the lead says it waits for, and for the note about research in the Lead view.

**Looking up the alternatives** is also a turn of its own (`look_up`). It comes when the brief was checked by an agent without the web, as soon as somebody's turn can read it.

Steps 1 and 2 only run when the brief is empty, and come before everything else, because every other step needs the brief. "Change" in step 6 sends the bet back once: a `choose` turn about that bet alone, which may rewrite it or withdraw it. After a second "change" it is dropped for this cycle.

**The order of turns.** An agent that asks for its next turn gets the first of these that it may take:

1. Review submitted work (as today)
2. Challenge a bet, or check findings or a draft brief, that another agent made
3. Check a result that is due
4. Rethink tasks that keep failing (as today)
5. Build (as today)
6. Plan the tasks of an accepted bet, or revise a bet that the challenge sent back
7. When less is ready than the agents could build: the next step of the cycle
8. Rest, or wait for the others

So whoever can build or review does that before the lead looks for more. Revising a bet comes after building on purpose: fixes that are ready shouldn't wait for an idea that isn't. It doesn't wait for the columns to be empty, so an agent that can't build anything takes it at once.

**The next cycle doesn't wait for the last one** (KB-153). At first it did: the lead only looked and chose with To Do, In Progress and Review empty. In the first 6.5 hours on this project, the runner spent 174 of 389 minutes on tests, one after another, and the two agents that build waited 75 and 85 minutes for it. So now the lead goes on as soon as fewer tasks are ready than there are agents that build and can work now.

- **Ready** is a task in To Do that nothing blocks. What waits for a check, a review, a merge, a person or another task isn't, and neither is what somebody builds already.
- **It holds back** while a bet still has to be challenged or planned, because nobody knows yet how much work that brings; while somebody plans; and before the first check is in.
- **How much to take on is the lead's decision,** also when a long queue waits. The board gives it the facts and sets no number. See "How much to take on" in section 6.
- **What is under way is shown to whoever chooses** (`under_way`), with the files of each task: those handed in, or else its scope, or else what its context and its text name. The board refuses a finding that an unfinished task is about, or that a bet rests on whose result isn't in yet, also under another number. Preferring other files is only asked for, because the files of work that isn't handed in are a guess. For the same reason a chosen task names its files in `context` and not in `scope`, which would hold up its review when the guess was wrong.
- **A choice still needs evidence that no choice has settled:** none has seen it, or the last one left it for later, and it isn't being dealt with already.
- **A finding that didn't fit isn't seen** (KB-175). One choice gets at most 36,000 characters. Those that didn't fit are recorded with its turn and come first in the next one, so the lead chooses again, also before a rest. While a "later" waits, they wait with it, and only newly checked findings or results bring a choice. What a "later" was shown isn't settled either: it is offered again, also when another choice comes in between. To keep room for at least 8 findings, what is under way is made shorter: first the words of the bets, which `earlier_bets` lists too, then file names, then entries.
- **It rests for want of ideas only when nothing on the board can move by itself.** Until then it waits. A pull request that stays open for days therefore doesn't keep it from looking again. While there is something on the board, the Lead view shows that and not the rest. A choice of which nothing got through still leads to a rest at once.

**A cycle ends** when its choice is made, and its bets go on by themselves. Results don't hold it up, because some can only be checked days later. There are two exceptions, and in both the lead rests first (section 8): when nothing was worth choosing, and when nothing of what was chosen got through. Without the second one, a lead whose ideas are all turned down would go around at full price.

## 3. How it relates to the loop

**Decision: lead mode is a setting of the loop.** `config.mode` is `goal` (the default) or `lead`. Participants, roles, reviews, the runner, the merge queue, budgets, lessons and run records are the same for both.

- **Why:** everything in step 8 exists and is tested. A lead that is a second system beside the loop would need its own claims, reviews and restarts.
- **Turned down:** a loop that restarts itself with a new goal each time. The goal would have to hold the evidence, and nobody could see why a goal was picked.

**What differs in lead mode**

| | Goal | Lead |
|---|---|---|
| What it works from | The goal | The brief. A goal can still be written, and is then shown as "what the Director wants most" |
| When the columns are empty | A planning turn: more tasks, or "it's done" | The next step of the cycle, which also comes earlier: when less is ready than the agents could build |
| Proposing completion | Ends the loop once another agent agrees | Refused (409), with how to stop the lead |
| `max_iterations` | Pauses the loop | Not used |
| `auto_triage_backlog` | As set | Not used. The backlog is only touched by the choosing turn |
| Budget used up | Pauses the loop | `budget_*` per day or week: rests until the next one. `max_*` for the whole run still pause it |
| Planning again and again without changing anything | Pauses the loop | "Nothing" is an answer, and the lead rests |

**A project with a goal loop needs no change.** `mode` is missing from every saved config, and missing means `goal`. New code in `nextLoopTurn` runs only behind `config.mode === 'lead'`. The new tables stay empty. No existing answer gets a new field, except the loop's `config`, which shows the new settings. The proof is that all existing loop tests pass without being edited.

## 4. Records

All of these are new tables, added as migrations. Nothing is added to `tasks`.

**`briefs`** (KB-94): one row per project and part. `project_id`, `part`, `text`, `guess`, `source`, `outside`, `written_by`, `by_person`, `doubt`, `checked_by`, `proposed`, `updated_at`. The parts are `users`, `value`, `alternatives`, `different`, `signals`, `off_limits` and `in_hands_when`.

- A part that a person wrote is never overwritten by an agent. The agent's version is kept in `proposed` and shown beside it, and a person takes it or leaves it. The lead goes on with what the person wrote.
- `in_hands_when` is `merged` (the default), `tagged` or `delivered`. An agent can write the last two only with a source that shows how that happens. In a real run the checker doubted `merged`, since colleagues still had to update, and the brief became `delivered`. Nothing would have been checked any more until a person said so each time, in a project where nobody would.
- A part that names no `source` (a file, a decision) is marked as a guess by the board, whatever the agent says.
- **The checker doesn't rewrite the brief,** because its turn reads the web and builders are told what the brief says. It says which parts it doubts and why, as outside text, and an agent without the web looks at those once more. Only the alternatives are the checker's own words. They are marked `outside`, and stay out of the briefings of tasks.

**`findings`** and **`sightings`** (KB-95):

| Column | Meaning |
|---|---|
| `number` | `F-012`, counted per project |
| `kind` | `research`, `use`, `code`, `history` or `report` |
| `title`, `claim`, `affects` | What was seen, and whom it matters to |
| `outside` | Its words come from the web or from users. They are cleaned, quoted and marked wherever they are shown |
| `state` | `new`, `holds`, `partly`, `wrong` or `dismissed` |
| `checked` | Who checked it, the verdict, what they found and the narrower wording |
| `dismissed` | Who put it away and why. Both keep what they say when the finding comes back |
| `same_as`, `task_id` | The finding or the task that is the same thing |

A sighting is one place where it was seen: a web address, a file at a commit, a task, or a command and what it printed. It has the date, a quote and who saw it. A finding has at least one. The same words in the same place count once, except for a command that is run again on another day.

**`bets`** and **`bet_findings`** (KB-96): one row per bet, `B-001`, and the findings it rests on. See section 6.

**`lead_cycles`** (KB-98): `number`, `started_at`, `ended_at`, `outcome`, `rest_until`, `rest_why`.

**`lead_turns`** (KB-97, KB-98): the lead's work, one row per question. `cycle`, `kind`, `question`, `about` (which findings or bets), `agent`, `status` (`running`, `done`, `failed`, or `released` when the agent ran out of usage), `handed`, `answer`, `note`, `started_at`, `seen_at`, `ended_at`.

**One door for answers.** An agent hands in a lead turn with `POST /api/lead/turns/:id/answer`, or the MCP tool `lead_answer`. The board checks the answer, writes all of it or nothing, and says what is missing.

- **A text that is over its limit is cut, not refused** (KB-225). It ends at a word with "…", the turn's note and the answer say which fields were cut, and the rest of the answer is kept. An agent can't count characters, and was often too long again when it was asked once more, so a whole turn was lost for the end of a sentence. What has to be exact is still refused, with how long it was: a quote, an address, a file, a command, what was measured and how, a commit, a number or a choice. Outside a lead turn every limit holds as before.
- **Why:** only the agent that got the turn can answer it, so nobody can accept a bet they weren't asked about. The rules are in one place. It takes one MCP tool instead of eight, which matters because every agent reads the tool list on every turn.
- **Turned down:** a tool for each action (`propose_bet`, `challenge_bet`, `check_finding` and so on).

**The cycle survives a restart,** because the step isn't kept in memory. It follows from the rows. An agent that asks again gets its own unfinished turn again, three times at most. A turn whose agent hasn't been heard from for the claim limit goes to the next one.

## 5. Findings

**Decision: a finding isn't a task.** It is evidence, it may never lead to work, and it can support several bets. As tasks, findings would fill the backlog, be triaged, count as work left to do and be sent along in planning turns.

- **Every finding is checked by another agent before the lead chooses.** Up to six at a time, all of one kind. If a finding from research can't be checked by anybody here, the choice doesn't wait for it, and it can't be used. When two checks in a row couldn't open the source, the finding is put away with that reason. In the trial, 13 of 25 held only in a narrower form. The choosing turn sees the narrower wording. A wrong one is kept and marked, so that it isn't found again.
- **The same thing seen again** adds a sighting. A look turn gets the existing findings that are closest to its question, and an answer can say `same_as`. The checker can say it too. Words alone don't decide: KB-66 and KB-67 are the same bug and share few words.
- **History without a model** (KB-100): the board finds repeated trouble in its own records by fixed rules. These findings count as checked, because each links to the rows it counted. The look turn about history builds on them.
  - Eleven rules, in `src/history.js`. Each had to answer the same questions, and the same tests ask them of all eleven:

    | Rule | One case is | It happened when | Who says so | It is over, or not counted, when |
    |---|---|---|---|---|
    | `sent_back` | a task that came back twice or more | each time it came back | the reviewer, the runner or the git host | |
    | `replanned` | a task that needed a new plan or was given up on | the board noticed it | the board | |
    | `bugs` | a task of type bug with a cause | the bug was written down | whoever named the cause | the cause wasn't finished before it |
    | `stuck` | one pause; two may be the same run | the run paused | the board | |
    | `check` | a task that failed this check, **in one project** | each failure | the runner | |
    | `lesson` | a task on which it was raised although it was in the briefing, **in one project** | it was raised again, which is written down since KB-100 | the reviewer or the runner, by name | nobody wrote down when; or it had other words then than now |
    | `review_wait` | one submission | it was handed in | the board | it left review without a verdict |
    | `runner_wait` | one job | the runner was asked | the board | it was cancelled. While it waits for a repair of the base branch, it doesn't wait for the runner |
    | `answer_wait` | one blocking question | it was asked | the agent that asked | the task is done or put away, with or without an answer. It is put away when somebody chooses the backlog for it: a person, an agent or the loop that gives up on it. It isn't when the board puts it there, because its agent let go of it and a field is missing. One that is taken up again waits again |
    | `claim_expired` | one claim | it ran out | the board | |
    | `swapped` | one swap, per reason | the agent was swapped | the supervisor, only its own words | |

  - Cases of several projects in `user_projects` are added up, because the trouble is of one kind and what they share is this product. A check and a lesson aren't: `test` or `L-1` in one has nothing to do with that in another. The finding names only the projects that have the trouble.
  - **A lesson with other words is another lesson.** What was shown, raised again and retired is kept for the words it was about, so the new ones start from nothing and get a finding of their own (`lesson:own:1.2`). Nothing is deleted. A bet that is measured by it counts all of them: rewording is how one tries to end that trouble, and what came before mustn't change by it.
  - Each has a minimum, and wants it on two different days of the last 30. Waits (for a review, the runner or an answer) must also be at least a tenth of all, since waiting now and then is normal.
  - A submission waits for its own review: from when a reviewer could begin, which is after the runner's checks if there are any, until that review. What the runner sent back, or was taken back or handed in again, has had none and isn't counted.
  - A look turn, or whoever measures a bet in the history, gets the records of the last 90 days as files: tasks, events and comments, one JSON object per line. Of the projects in `user_projects` it gets what happened and when, without their words.
  - One finding per rule. A new event is a sighting of it. Put away, it comes back once the whole rule finds it again in what has happened since: the minimum, the two days and, for a rule about tasks, that many tasks.
  - A lead reads the history every six hours. Anyone who works there can ask for it.
  - The setting `user_projects` names projects whose agents use what this one makes. Their trouble makes findings of its own, because "the agents that build this struggle" and "the agents that use it struggle" are different things.
- **A dismissed finding** keeps its reason. A new sighting brings it back, also when a person dismissed it. So does one of a wrong finding, which then has to be checked again.
- **A person can say what a check should have said.** Agents can't undo that, or what a person put away, without a new sighting.
- **The closest ones** are ranked by shared words, with no limit that decides. Two reports of one bug (KB-66 and KB-67) share a quarter of their words, and no other task comes near that.

## 6. Bets

**Decision: a bet is a record with a number of its own, `B-001`, and it gets an epic when it is accepted.** The epic holds the tasks, progress and comments, and every screen that shows epics works. The record holds what makes it a bet.

- **Why the epic comes late:** until then there is nowhere to put a task, so none can be made or started too early. Ideas that are dropped don't fill the Plan view. (The first draft of this design made the epic together with the bet.)
- **The epic closes with the bet:** done when it is built, and named "Stopped: …" when it was stopped.



| Field | |
|---|---|
| `helps`, `evidence` | Who it helps and how, and the findings behind it. At least one that holds, at least partly |
| `kind` | `change` or `experiment` |
| `expected`, `measure`, `starting_point` | What should change, how to see it, and what it is today |
| `measured_in` | `product` (run it and look), `history` (count in the board's records) or `trial` (nothing can be counted: an agent does a user's task on both versions, section 7). It decides what the turns that measure can do (section 9) |
| `counted_by` | For `history`, if there is one: the finding whose rule counts it (KB-100). The board then does the counting, before and after. Otherwise the turn that measures counts what `measure` says, in the files of the history |
| `check_after_days`, `gives_up_when` | When to look, at least a day later for `history`, and what would make us stop |
| `turns` | How many agent turns it needs |
| `big`, `smallest` | For something big, the smallest version that shows whether the idea works |
| `stage` | What is being built: `smallest`, `rest` or `follow_up`. Empty for a bet that is built in one go |
| `in_hands`, `results` | Since when users have it and how we know, and what each check said (section 7) |
| `outcomes` | For an experiment: what we do for each outcome, at least two |
| `not_picked` | What else was considered, in a line each |
| `state` | `proposed`, `accepted`, `built`, `helped`, `not_enough`, `no_help`, `cant_tell`, `stopped` or `dropped` |

**Turned down:** new columns on `tasks` (every task would carry them) and bets as a separate thing with its own tasks (every view would have to learn about it).

**How the lead chooses.** The trial showed that the order of the questions matters:

1. **What would help the users in the brief most?** Rank by that first, and say so before any thought about effort.
2. **What is the smallest version of it?** If nobody knows whether it would work, that is an experiment, and an experiment says what we'll do for each outcome.
3. **How would we see that it helped?** The measure is about what users get, never about which files change.

**What counts for work on the work** (KB-243, D-044). A bet on how the work is done (speed, architecture, the lead's own tools) can hardly say what users get. It names one of these numbers instead, in `work_measure`:

| `work_measure` | The number |
|---|---|
| `exam_score` | The score of the project's exam |
| `escaped_faults` | Faults that got past review |
| `minutes_per_task` | Minutes of agents for each finished task |
| `repair_share` | Share of work that repairs recent changes |
| `time_to_land` | Time from handed in to landed |

- **Without a number measured now, it is no bet.** The challenge gives it as `starting_point.number`, and the board refuses to accept the bet without it. Such a bet is measured in the product or the history, not in a trial.
- **Which bets need it.** One that rests only on findings from the looks about ways of working: the board refuses it without `work_measure`, and the choosing turn sees those findings marked `about_work`. A finding counts as such only while every sighting of it is from such a look. One that was on the board before, that somebody else saw too (also in the same words), or that another was merged into, is about more than the work. For other findings the board can't tell, so the challenge sends back a bet about the work that names none.
- **Speed counts only if faults that got past review don't go up,** and nothing about tests, reviews or limits is weakened for it (D-044).
- **For a project whose users aren't agents,** what users get weighs more. That is a judgement, so the guidance says it and the board doesn't check it. The choosing turn also lists the research about users before what was found only about the work.
- **The guard about files stays:** `measure` says how the number is taken, never which files change.

**Where research comes in.** D-009, the Director's decision, says that research counts most. That isn't a different order from "value first". Value is the yardstick, and D-009 says where to look for it and which evidence weighs more:

- **Most look turns are research,** two of three by default.
- **Between ideas of similar value, the one from research goes first,** then users' reports, then what the board or the code shows.
- **A cycle in which no bet rests on research says why,** in the lead's reason for its choice. A rework that takes the last research away needs that reason too, and it is kept with the choice.
- **Bugs found in the code or the history go in as fixes,** so they don't take a bet's place.

In the trial, everything that was built came from the board's history. That is one project and two cycles, and its research asked too little about users, so it doesn't overrule D-009. The lead counts results by kind of evidence (section 7). If they keep saying that research doesn't pay, the daily update tells the Director, who can change D-009. The lead can't.

**Further rules**

- **Known bugs aren't bets.** The choosing turn may move some to To Do as fixes. In the trial, a small known bug pushed out a better idea because it was easier to check.
- **A bug that the choosing turn sees itself,** and that no finding or task names, becomes a finding about the code (`bugs_seen`, three at most). It isn't a fix or a task yet: another agent checks it like any other, and a later choice can name it as a fix. The reason: the turn reads the code with the findings beside it, and in a real run it saw that the list showed oldest first where the README promised newest first. With nowhere to put that but `not_picked`, the bug was lost until some later look happened to see it. A side effect that a check names goes the same way. Turned down: making it a task at once, since then nobody but the agent that saw it has looked. One that can't be written down as a finding doesn't send the choice back, which would cost another call of the model. It is kept in `not_picked`.
- **A fix is a bug task or a finding from inside.** A finding from research never is: what it points to needs a bet. The guidance of the turn says so beforehand, because an answer that the board refuses costs another call.
- **A competitor having something isn't evidence.** A bet that rests only on that is sent back.
- **What the product does today** has to be said for each research finding that nobody compared with the code (`here`). Without it the bet is refused.
- **Bets must not blur each other's result.** Whoever chooses sees what each open bet, and each one that waits for its result, should change and how that is measured, and leaves a bet for later that would change the same. Whoever challenges looks at that too. The board can only tell in one case, and refuses it: two bets with the same `counted_by`. Whether two bets blur each other is a judgement, so the board doesn't stand in for it with a limit on open bets. What else landed between the two versions is told to whoever checks the result, as before (section 7).
- **Nothing** is a good answer. It is recorded with its reason, and the lead rests.

**How much to take on** (KB-153). At first a choice had at most three bets and three fixes, whether two agents built or six. The Director decided on 25 December 2026 that settings shouldn't limit the lead, so the agent that chooses decides, and gives its reason (`how_much`), which the Lead view shows with the last choice.

- **The facts are in the turn** (`team`): how many agents build and how many of them can work now, how many tasks are ready, blocked and being built, and how many wait for a check, a review, a merge or a person, with the longest and the average wait in minutes. Time in which the machine slept doesn't count.
- **"Not now" is an answer of its own** (`later`). "Nothing" says that no evidence here is worth a bet, and leads to a rest of hours. "Later" says that something is worth one and too much is under way for it. It names how many tasks may still be unfinished when the lead chooses again, and that doesn't need new evidence. Until then nobody looks for more, because there is something to choose from. New evidence that comes in by itself still leads to a choice at once.
- **"Later" can't go around in circles.** The number has to be lower than what is unfinished after the answer, or the same question would come back at once, at full price. Without a number it is half of what is unfinished: one fewer led to a full choosing turn after every finished task. When nothing on the board can move by itself, the lead chooses again without waiting, and that turn doesn't offer "later".
- **One limit is left:** more than 50 bets or fixes in one answer are refused, because that is a broken answer.
- **Turned down:** a formula from the number of agents, and holding back at a certain length of the queue. Both were in the first version of KB-153. A number that the board works out knows neither which tasks touch the same files nor how long the checks take today.

**The challenge** comes before anything is built. A bet can only be accepted while every finding that it rests on still holds. The other agent gets the bet, its findings and the code. It asks: does the evidence carry this? Is there a smaller version? Is it on the board already? Does it only copy? What did the lead turn down too quickly? The first four have a yes or no, and the board refuses to accept a bet against them. So a bet that only copies can't be accepted by mistake. The challenge also measures the starting point, since it is there anyway and didn't propose the bet, and a bet isn't accepted without one. The project's reviewer rule applies, against everyone who wrote a version of the bet.

**Who reworks a bet that was sent back** (KB-205). Its author, as long as it can work, also while it is only busy: it knows why it proposed the bet. While the author is out of usage, resting or not heard from for ten minutes, another agent that plans gets it when it asks. Before that, a bet waited for hours for an author that was resting, and everybody else stood still, since nothing more is chosen meanwhile.

- **Only while somebody could judge the new version at once.** Whoever reworks a bet can't judge it any more. If the only judge left is out for days, waiting for an author that is back in half an hour is faster, so the bet waits for whichever is back first. Once the author has left the loop, any judge will do.
- **A challenge can't be passed on like that.** When only one agent may judge the bet and it is away, the bet waits for it.
- **The words follow the same rule as the turns** (`reworkers` in `src/bets.js`): the lead names an agent only if that agent would get the turn, or if the bet waits for it to be back.

**From one state to the next.** Every state has a way out, and none needs a person:

| From | When | To |
|---|---|---|
| `proposed` | The challenge accepts it, drops it, or says "change" twice | `accepted` or `dropped` |
| `proposed` | Its author withdraws it, or two turns in a row to challenge or rework it come to nothing | `dropped` |
| `accepted` | All its tasks are done | `built` |
| `accepted` | Its other tasks were shelved after repeated failures, and something was merged | `built`: the result judges what is there |
| `accepted` | Nothing was merged and nothing is left to try, or two planning turns made no task | `stopped`, with the reason |
| `built` | The check says so | `helped`, `not_enough`, `no_help` or `cant_tell` |
| `built` | Users still don't have it after 90 days | `cant_tell`, "never reached users" |
| `not_enough`, the bet's first | At once | `accepted`, stage `follow_up`: at most `first_tasks` tasks (3 if the bet doesn't say), then a second check, which is final |
| `helped`, and it is a big bet whose rest isn't built | At once | `accepted`, stage `rest`. It takes tasks once a daily update has named it |

**A big bet** gets at most `first_tasks` tasks (3 if it doesn't say) until its smallest version has helped. Neither a task that was given up on nor, in a follow-up, one that was finished before the last result takes up a place. So every change of status asks one question: did this task take up a place before, and does it after? If it would take a new one, it needs room, also on its way to the backlog or to done. While a bet is over, what it built stays as it is; a task can be taken out of its epic and worked on apart. A test makes thousands of random calls and checks these rules after each one. The only way past them is a merge on the git host: what has landed counts. A daily update has to name the bet before more of it is built than that (section 8). What follows depends on the result of the smallest version:

- **`helped`:** once an update has named the bet, the lead plans the rest (step 7) and builds it, and the whole is checked once more. If that check says `no_help`, only the rest is undone.
- **`not_enough`:** one follow-up on the smallest version. If that helps, the rest follows.
- **`no_help` or `cant_tell`:** the rest is never planned. A new bet may try the idea again, with a measure that can tell.

A bet that comes back like this is open again.

**Stopping a bet.** The Director can do it at any moment. Its unfinished tasks go back to the backlog and leave the bet: running ones are released with a checkpoint, and submitted ones aren't merged. Tasks made for the bet count as given up on, so the lead doesn't pick them up again. Tasks that were there before it can be used again.

## 7. When a result can be checked

**Decision: when users have it, as the brief says, plus the days the bet names.**

| `in_hands_when` | Users have it when |
|---|---|
| `merged` (also if the brief says nothing) | All of the bet's tasks are done. Where finished rounds go to a main branch (section 8): the last round with a part of it is merged there |
| `tagged` | A tag in the repository contains all of their commits. The board looks every ten minutes while an agent asks for turns |
| `delivered` | Somebody says so: in the Lead view, or `POST /api/projects/APP/bets/all/delivered` at the end of a deploy script |

- **Projects that never release** use `merged`. Then the result says "tried by an agent", not "used by people".
- **With rounds, a task that is done is only on the lead's branch** (KB-167). So the days of the bet start when its round is merged, and the version after is that merge (`in_hands`: `round`, `commit`, `at`), not the lead's branch, which has gone on. The board goes by time: a round took in what had landed when the runner fetched its job (`rounds.upto`). Work that the runner didn't merge is in no round, so nothing waits for it.
- **A bet that waits** says for what, on the bet and in what the lead is doing. The lead doesn't release anything itself in this version (KB-109 is about that).
- **A tag has to be in the repository that the board reads.** One that was only made on the git host counts once somebody has fetched it. A person or a script can also say `delivered` for such a project.
- **A round can be on the main branch without its commits** (section 8): as one commit with its files, because something private was in its history. A tag that contains that commit has the bet too (KB-192, `tagWith` in `src/results.js`). The bet keeps which commit stands for which of its tasks' (`in_hands.as`), and the check looks for those in the version after, since the tag never has the others.

**Who checks.** An agent that built no part of the bet, and better one that didn't propose it either. In a loop of two that both build, there may be none, so:

Everybody who handed in a round of a task built part of it, also when another agent took it over later.

1. **To keep one free,** an agent is offered a bet's tasks last if it has built nothing of that bet and another agent has. That is only an order. Nobody sits idle for it.
2. **If all of them built part of it,** or the one that didn't hasn't asked for a turn in 24 hours, the check goes to the agent that built the fewest of its tasks. The result is marked "checked by an agent that built part of it", and is counted separately.

That is weaker, and acceptable: the measure and the starting point were fixed before building, by another agent, and the answer has to show the command and what it printed. Turned down: keeping an agent from building so that it can check later. With two agents that halves the work for a check that takes minutes.

**A check has two parts.** In the trial, one check passed and missed three side effects.

1. **The measure** that was fixed before building, repeated on the version before and the version after. Both are in the checker's folder, `before/` and `after/`. A result of "helped" with the same number twice is refused.
2. **An open question:** what else changed, for better or worse? A result without an answer isn't saved. Each side effect that is named becomes a finding, which another agent checks like any other.

**The two versions.** The rule for both: each is what it is called, or the comparison isn't made. The nearest commit in place of the right one gives a result that is wrong and looks like any other.

- **Before** is the base branch just before the first part landed for the first time, as the runner recorded it when it merged. A task can be opened again and land twice, or be given up on or deleted after it has landed. So each landing for a bet is written down by itself (`landings`), and what has landed stays part of the bet whatever becomes of its task. The task to undo it names every one. For a pull request it is the base branch when the runner pushed the work, since the board isn't there when it is merged. The board hears of that at the runner's next look, and a push can come first. So before another one takes its place, or the task is finished or sent back, the runner reports every merged pull request on the task's branch that the board doesn't have yet (`earlier`). The board may never have heard of one: the answer that it was opened got lost, or a person opened it. The commit under a merged one won't do: after a rebase that has the first part of the work in it. When the runner recorded nothing, it is the version that the starting point was measured on.
- **"Before" is checked, not only recorded.** Records have gaps: a task can be given up on or deleted while the board waits for an answer. So the turn names every commit of the bet that a runner was ever given to land or to push (`without`, from `bet_commits`), and whoever makes the folder looks whether one is in it, also squashed. If so, it answers `not_before: …`, over MCP too. The turn is released, which is no failed try, and the next one gets the version of the starting point. The limits are those of "after" below, and a commit that this clone doesn't have can't be found squashed.
- **The task to undo it** names what the board saw land for the bet's own tasks. Work that was on the base branch already is named by the commit that was accepted, and marked: a task that starts from there and needs no change hands in the last commit of somebody else, so whoever takes the bet back has to look whose it is. A pull request that a person opens and merges on the branch of a finished task isn't listed until that task is pushed again, so the task says to look in `git log` too.
- **After** is what users have: the tag, or the base branch. Whoever makes the folder looks whether everything that was built is in it, also as a squashed commit. In a clone that is behind it isn't, and then the turn fails and says what to fetch. The next try waits ten minutes and the one after that an hour, so that somebody can, or a git host that was away is back. One limit: without the merge queue, a squashed commit whose lines were changed again later isn't recognised, and the bet ends as "can't tell".
- **The rest of a big bet** is compared with its smallest version: with the commit that was checked then and the number that was found, not with the starting point. In the history, the time before it starts when users got the smallest version.
- **When there is no version before,** the number that the board wrote down stands, and the result says that it wasn't measured again. Another one from the checker is refused: it could only be from memory.
- **Other work** that is in one version and not in the other is in the numbers too, so the checker gets a list of it.

**Measured in the history** (`measured_in: history`), a bet is compared over time instead: the 30 days before its first task landed with the days since users have it, 30 at most. Where one of the board's fixed rules counts it (KB-100), the board counts both, and says how much was submitted in each, because a short time can't be compared by numbers alone. Such a bet waits at least a day.

**A trial** (`measured_in: trial`) is for what nobody can count, as with few or no users. The measure is then a task in a user's words. An agent gets the task and the two versions in a random order, as `version-1/` and `version-2/` without git history. It isn't told which one is newer, what changed, or which bet this is about. The board knows, and turns "version 2 was clearly better" into a result. From then on its words say "the new version" and "the old version". What was only wrong in the old version is noted and becomes no finding, since the bet has dealt with it. It is marked as a trial: it shows whether something is easier to do, not whether people want it. If a changelog or a version number inside gives it away, nothing can be done about that.

| Result | What follows |
|---|---|
| `helped` | It stays. In a trial: the newer version was clearly better |
| `not_enough` | One follow-up, with the reason. The second time, it stays as it is. In a trial: slightly better |
| `no_help` | A task to undo it, which goes through review and proof like any other. In a trial: no difference, or the older one was better |
| `cant_tell` | Counted and shown. Many of these mean that the bets are too vague |

- **An experiment** also says which of its outcomes came true. What was to follow from that is something new to choose from, so the lead chooses again.
- **Three failed attempts** at a check end the bet as `cant_tell`, and so do 90 days without reaching users.
- **A result that is due is checked during a rest too.** Only a budget holds it up.

**Remembering.** The choosing turn sees earlier bets with their results, both numbers and what an experiment said would follow, and counts by kind of evidence. A bet that rests on two kinds counts for both. Below five results of a kind it sees the counts and is told to conclude nothing.

**Where bugs come from.** Who checks a finding about finished work says which task brought the fault in (`caused_by`), from `git log` and `git blame`, or that it isn't known. A fix can't be chosen without that. It's how the scoreboard and the history learn which reviews and bets held up.

- **`older`** means that no finished task brought it in: it was there before them, or came from elsewhere. `unknown` means that somebody looked and can't tell (KB-244).
- **New work from a final review** is refused without one of the three.
- **A check that fails on a round:** the runner tries the main branch by itself too. If that fails as well, or if the round conflicts with it, the fix says `older`. If it passes and the round has one task and no other commit, that task is the cause. Otherwise the board can't know, so the fix names the round's tasks and has a criterion that asks whoever fixes it. The fix for what the look-through before a push found asks the same.
- **An agent that makes a bug, or hands one in,** gets a warning while nothing is said. It is never refused, since whoever sees a bug may not know.

## 8. Starting, resting and stopping

**It starts** when somebody turns lead mode on: in the Loop view, over HTTP or MCP, with `npm run loop -- APP --lead`, or with the one command (KB-108).

**The one command** (KB-108), `npm run lead -- ~/code/my-app`, joins up what is there: board, project, agents, tests, runner and bridge (`scripts/lead.js`). What it decides by itself:

- **It asks nothing,** except for a cap when an agent costs money each time (D-011). It says what it may do on the machine and where work goes before it runs anything.
- **The project is found by its folder,** so the same command goes on where it was. A folder inside a repo stands for that repo only if the repo has files in it. Otherwise a home folder with its settings in git would be taken for the project. When the board can't see the folder, as in Docker, the runner reads the code for it.
- **All CLIs that are signed in take part,** since each has usage of its own. With one CLI, two of its models do. A CLI that can't be held to section 9 only joins when it is named, because it could do none of the lead's turns.
- **A new board gets a key.** Only then may the turns that try the product start servers (D-022). A board that is there already isn't changed: a key would lock out what is connected to it.
- **The board outlives the command,** so what was done can be read, and two leads can share it. It starts none in place of one in Docker that is down, neither an empty one nor an old one that lies in its own folder: it remembers which board a lead worked with, and who had started that. One that it started itself, and that ends, it starts again, unless somebody stopped it with `--stop-board`.
- **One start at a time** (`oneAtATime` in `scripts/lead.js`). A lead writes itself down before it does anything that takes long, so of two commands in the same moment one says that the other is running.
- **What is asked of a lead that runs already isn't dropped.** The board keeps the limits, so they hold at once. For the rest the command says what it didn't do, and how to do it.
- **A CLI that is new on the machine joins** when a person runs the command again, unless they named the agents.
- **Agents stay out of the folder where a person works,** also when they plan: they get a clean copy. A merge waits while it would touch a file with uncommitted work, or while they are in the middle of a merge or rebase of the base branch. A file that is only missing is no such work, so moving the work away is enough; a deletion holds the merge once it is staged. Of a submodule that git was told to look away from, the commit that is checked out in it is compared. What is only staged counts as such work too, and so does a file that git ignores. A file is also in the way where the merge needs a folder of its name, or puts a file in place of its folder. Where a file or a link takes the place of a submodule, or of a folder above it, git deletes the submodule's folder without a word. So the merge waits while something in there is nowhere else: files that no commit has, and, if its `.git` folder is in there too, what is staged and commits that no remote has. There too, a file that is only missing holds nothing up. What they have staged stays staged, whatever their git is set to do with a merge.

**The team changes while it runs** (KB-156). The participants of the loop are the team that is wanted, and each names its CLI and model. The program that runs the agents asks for it every 10 seconds (`POST /api/projects/:key/loop/team`), starts what is new and ends what is gone (`src/lead-team.js`, `scripts/lead-team.js`). Who decides on the team is below.

**The lead decides its team** (KB-157, `src/staffing.js`). The Director: "The lead should be able to decide how many and what kind of agents to run. We should not be limiting him with settings."

- **When.** Not at fixed times, but when something has shown for ten minutes that the team doesn't fit: agents that build have nothing to build, work waits for a builder, check, review or merge, the computer's load is above 4.5 per CPU, an agent's last three turns or submissions came to nothing, an agent can't work, or 80% of a budget is used. These numbers only say when to ask. What was answered isn't asked again until it went away and came back, or a change was judged. A `staff` turn goes to an agent that plans, only while a program runs the agents. After two such turns in a row that failed, the next comes an hour later, and the agent gets other work meanwhile. Whether an agent's submissions failed is told by the verdict on each one's own task; a return for a conflict with what landed meanwhile counts neither way.
- **What it gets**, from the board's records and from the program on the computer: what waits and how long, the minutes of each agent by kind of turn, turns and submissions per model, each reviewer's later faults, what was refused for want of a permission (apart, and not counted against the model), the load, the budget and who is out of usage, the CLIs with their state, models and way of paying, other loops, and the changes so far. How much is left of a subscription is said to be unknown, because no CLI says it.
- **What it answers.** All the seats that the program runs, why, and what it should bring: one measure from a fixed list and after how many minutes. Or `keep`, with why.
- **Looking afterwards.** The board measures the same length of time before the change and since. Not better is taken back; what somebody else changed meanwhile stands; with nothing to measure after four times as long it is "can't tell". Both lengths are of time in which the lead could work (`worked` in `src/staffing.js`): the machine was awake, and the lead wasn't paused or stopped, had its program running, had somebody who wasn't out of usage and budget left. So neither a night that the machine slept nor an hour with the window closed counts against a change, or for it (KB-249). That goes for the rates, the waits, the idle share, the load and the minutes of turns: a turn that was on when the program was killed has no end on record until its agent is back. Only the wait for a check goes on while agents are out of usage or the budget is used up, since the runner does too. Shares of tasks and turns, and tokens for each task, have no time in them. While a change is being tried, only an overloaded computer or work that nobody can do now brings a new turn. Any agent's request for a turn has a change looked at that is due, since the ones that plan may all be out (KB-213).
- **It never brings itself to a standstill** (KB-213). A check may be days away, so these don't wait for it:
  - Nobody who can work now could build, review what is built, or plan, for ten minutes: if the team before a change could, the change is taken back at once, by the board. The program's report every few seconds is enough for that, as nobody asks for a turn when all are out. Else the lead is asked, and an answer that leaves it so is refused, unless it says in `keep` why it waits. When nobody who plans can work, another agent is asked (not one that only does final reviews).
  - Tasks were finished before the change, none is since, and agents have work (not only what is blocked, or waits for a person or the runner): the change is taken back whatever was measured. Some measures say nothing then, and others even look better (load, failed turns). That takes an hour in which the lead could work, as above: nothing finished for some minutes may be chance. While an agent has been building one task for half an hour, or handed such a one in within the last hour, it takes four hours, as that task may be why (KB-237). The change's own look isn't waited for.
  - A team that was taken back isn't tried again for the same reasons within a day, also not under other names. One that has somebody for work which nobody can do now may be, since that work stands still without them (KB-237). And what an agent did on another CLI or model isn't held against the one it has now.
  - A change isn't taken back to a team that can't do now what the present one can (KB-237). An agent that stands in for one who is out of usage nearly always gets less finished than both did before, so its number says nothing. A change keeps who was out when it was made and until when (`out`), since nothing more is known of an agent that has left the team or has another CLI. Such a change ends as `stands_in`. When the other is back, nothing takes the stand-in out by itself: that is a new decision, once something shows that the team doesn't fit.
- **When no program ran is kept with the team** (`unled` in `src/lead-team.js`), as nothing else shows that a window was closed. A gap counts from a minute awake. Of too many the shortest goes first, and none since the change that is being tried, so that many short gaps never push out a long one (KB-249).
- **It doesn't decide over a change that it wasn't told of** (KB-237). The turn keeps the team as it was when it was handed out. If somebody changed it since, and the answer would undo that, the answer is refused with what changed, and the agent answers once more.
- **What stays firm, checked by the board.** A CLI that costs money, or that nobody can tell about, is only added when a person has set a limit (and the program checks again before each turn). Whoever plans or builds needs another agent that may review them, judged by the vendors of the proposed seats and not of those that are there. A seat has a name, CLI, model and roles and nothing else, so nothing about permissions can be said. Seats that somebody opens themselves are left alone. Where finished rounds go to the main branch, a change can't take out the last agent that could review one (`final`, or `review` without building): the round would wait for ever. An agent that is named without roles keeps its own, and final reviewers don't count in `idle_share`, as they only work when a round is ready.
- **Turned down:** the board deciding by rules of its own (it can't tell which model a task needs), and asking a person first (they asked not to be a gate).

- **No turn is cut off.** An agent that is taken out, or that gets another CLI or model, first finishes what it is doing. Until then it is `leaving`: its claims and its lead turn stay its own, and it gets nothing new. What it hasn't finished goes back with a checkpoint. A question or rework that only waited for it goes back too.
- **The board chooses, this computer decides what that means.** An entry has a name, a CLI, a model and roles, and an entry with anything else is refused. The CLI has to be one of `scripts/agents.js` or of the person's own `agents.json`, and how it is started stands there only. The model has to be one that the CLI lists, so that no text from the board becomes an argument that nobody looked at. What a person gave in `--agents` themselves needs no such check.
- **What can't be started says so on the board,** with what to do about it: `refused` for an entry that isn't known, and the reasons there were already for a CLI that is signed out, missing or without a cap. It counts as an agent that can't work now, so the others go on, and it is tried again after five minutes or once its entry changes.
- **One program at a time.** Two would have one agent work twice under one name. A program that wasn't heard for a minute has given the team up. One that finds another in its place lets its agents finish and waits.
- **A restart keeps the team.** The board remembers the list that the lead was started with (`started_with`). The same list again is a restart, and what was changed on the board since then stands. Another list is what somebody wants now, and replaces it.
- **A participant without a CLI** is an open session, or an agent of another computer. The program leaves it alone, as before.
- **Turned down:** commands or options in the entry (whoever can write to the board could then run anything on this computer), a list of its own next to the participants (two answers to who takes part), and ending a turn at once (work and usage would be lost).

**A first check comes first** (`src/first-check.js`). Without a check that has to pass, "accepted" means only that another agent thought so. So in a project without one:

- The board makes a task for it, and offers no other task and no other review until it is done. Another agent can't accept other code either. A person can.
- The agent hands in the command with the work. The runner tries it in a clean checkout of that commit, and another agent judges whether it would notice a fault. Once merged, the board requires it of everything, also of what is in review already.
- Agents can't change a project's settings otherwise. This is the one door, it opens only while there is no check, and what goes through it was run and reviewed.
- If it fails after two new plans, the lead pauses and says what a person can do. Going on without a check would be worse than stopping.
- **Turned down:** letting the command guess and require whatever it finds. A test that fails from the start blocks all work, and one that runs nothing proves nothing. So it tries what it finds, and requires only what passes and runs at least one test. A script that only prints something, or only looks at how the code is written, isn't one (`scripts/find-checks.js`).

**Finished rounds** (KB-149). Tasks are merged into the lead's branch as they are accepted, so none waits for another. What piled up was the way from there to the main branch, which was a person's. `npm run lead` now gives the lead a branch of its own (`lead`), and a finished round goes from it to the main branch by itself (`merge_rounds`, on by default, `src/rounds.js`):

1. A round is ready when work has landed on the lead's branch and no bet is only partly there. After a day it goes with what is there.
2. The runner merges the main branch into the lead's branch, if others added to it, and runs every required check. With a git host it pushes the branch to `kanban/<key>-lead` and opens one pull request, or updates the one that is open.
3. An agent that built none of the round reviews it as a whole (`review_round`): do the parts work together, does it fit the brief, can a board in use be upgraded? There is no way round this: the lead brings an agent of its own for it, `final-review` (one per CLI, so another takes over while one is out of usage). It has the role `final`, which builds, plans and reviews no tasks. It is a seat of the team on the board like any other, added when the program starts, and doesn't count as a change of the team that somebody made (KB-156). Taken out of the team, it comes back when the program starts again, as long as rounds go to the main branch and nobody else in the team has only the role `final`. To do without it for good, switch `merge_rounds` off. In a loop that names its participants by hand, a reviewer that built none of the round does it too; with neither, the round waits and says why.
4. Passed: the runner checks the result of the merge once more, and merges, through the git host or on its own machine. Not passed: the tasks named go back to To Do with the reasons, and what no task did wrong becomes a new one. The same round, and pull request, goes on once they are done. Failing checks and conflicts become a task the same way. A check that fails is run once more on the same files first (KB-198): if it passes, the round goes on, and the final review is told, with what it printed.

- **Nothing goes before the person was told** (KB-210). `merge_rounds` is on without anybody having said so, so by itself it starts nothing: rounds go only once
  the project has a `main_branch`. `npm run lead` sets it, after it has said where rounds go. The first time, it also counts down for a lead that
  ran before, and `update-board` prints the line, because nobody sees what a lead says that it starts in the background. This is about telling and not about asking:
  it stays on by default, and whoever does nothing gets it. Nobody guesses the main branch, neither the board nor the runner.
- **What the person never pushed is said, too** (KB-234). The lead's branch begins at the tip of the local main branch, so the first round also takes the
  commits there that the git host doesn't have, and that push comes before the final review. The start counts them (`notPushed` in `scripts/lead.js`) and names the
  newest that no task brought. It asks the host what it has, at the address that rounds are pushed to, since what was fetched last can be from another one. With
  rounds off it says so too: the page that can switch them on knows no commits. A lead's branch that is gone and made again
  later begins with what the host has, since no start names anything then. Where nobody sees the start, telling isn't enough, because a push can't be taken back: then the lead
  sets no `main_branch`, works on as it did, and says how to start it in a terminal. Such starts are those in the background or without a terminal, and that of a
  lead which goes on in its window after an update. Without a git host nothing leaves the machine, so nothing holds it.
- **A machine that lacks work doesn't end the round** (KB-210). Each machine has a `lead` of its own. The board marks the tasks that another machine merged
  (by the runner's name and the machine, as far as both are known), and a runner that has one of them neither on its `lead` nor on the main branch says `not_here`. So does one that
  lacks the commit that was reviewed. Another machine is asked then, and with none there the round waits and says where the work is. What a machine merged itself
  and has no more, somebody took out, and that holds nothing.
- **Only what was reviewed, and only into the main branch** (KB-210). People can point a pull request at another branch, or push to it. The runner looks before the checks
  and again right before the merge: a pull request that goes elsewhere holds the round, and so does a commit of somebody else's. It never says to merge that by hand: nobody
  has reviewed it. It gives the command that puts the branch back.
- **One round per pull request, not per task.** A review of each task by itself is there already.
- **What is missing doesn't stop the lead.** Without a login, with a protected main branch or with somebody's uncommitted work in the way, the round waits and says what to do. It is tried again by itself, each minute as long as that costs nothing. So whatever can be known before the checks is looked at before them: the login, whether it may push, a pull request that somebody closed, uncommitted work in the way. What only the git host can say comes after them, and all checks run again before it is asked again. So when it refuses the push, the pull request or the merge, the next try is 15 minutes later.
- **The pull request names only what the main branch lacks.** On a board in use, much of what ever landed is there already. The board can't tell, so it hands the runner the text in parts, and the runner leaves out the tasks that the main branch has (`roundBody` in `src/pull-request.js`).
- **For the runner it is accepted work** (KB-172). It gets its turn before submissions that came earlier. Its checks run with nothing of the runner beside them, like those of a merge (KB-178), both before the review and when it is merged: a check can also pass on what another job has started, such as its server. While a round is held, the others don't make room for it until it gets as far as its checks. If the main branch moves meanwhile, nothing is merged, and the checks run again on what is there then.
- **It looks for what is private before anything gets public.** The text of the pull request comes from handoffs and reviews. Names of other projects of the team (their name, key and the folder of their repo), paths in a home folder and things that look like keys are taken out of it, also for a private repository. Before a push the runner looks through every change, file name and commit message for the same (`src/private.js`), also in renamed, empty and binary files, in what a merge itself brought in, and in the message of a signed tag that was merged. Found in the files as they are: nothing is pushed, and it becomes a task that says where. A file over 32 MB isn't looked through, so it counts as found. Found only in a commit on the way there: a task can't take that out without rewriting the lead's commits, so the runner pushes one commit with the same files and none of that history, and the lead's branch takes that commit in once it is merged. History held back once stays held back, and isn't read again (KB-223): the board remembers those rounds, and a merge that has the very files of a parent on the main branch and of one that isn't says that the same was done by hand. So does one whose parents both have its files and came to them separately: that is what is left when the git host squashed such a round and the board has lost its rounds. A merged branch that changed nothing isn't that. A commit that no task brought, such as one a person made by hand, is named in the pull request and to the final review. Where the history stays here (what was pushed isn't the head of the round), the pull request only says how many there are, and a review that quotes one is published without the quote (KB-222), also a shortened one, or one with other quotation marks.
- **A word isn't always a name** (KB-222). One project called Calendar, or with the key UTF, stopped every round with `const calendar` or `utf-8` in it, and no list of everyday words covers that. So two things count as no finding, for names and keys only and never for a key, a token or the home folder:
  - What the main branch shows already, in a file or a file's name (`shownIn` in `scripts/runner.js`): whoever can read that branch knows it. All spellings of that name or key are free then. Binary files don't count, since three letters in one can be chance.
  - What two agents agreed on (`src/ordinary-words.js`). Whoever has the fix task takes the name out, or hands in the word as `ordinary_words`. The reviewer is told what it means and has to give a reason to accept it. Then it is in the project's setting `ordinary_words`, where a person can take it off or add one. Agents can't set it. Any task can bring words, not only the fix task, since the review is what counts. A person who puts such a task into Done has agreed too, and a reviewer that only answers in text has to name the words (KB-223). A word with a number (`sha-256`) covers that number, and the word alone (`sha`) all of them.
- **A name is looked for as people write it** (KB-223), and what that finds in harmless text was counted, on 1.46 million lines of code, docs and commit messages.
  - Any spacing and case, `QuietHarbour` as `quiet-harbour`, both forms of an umlaut, inside a Japanese or Korean sentence, and the names that a project had before.
  - As a part of something longer (`QuietHarbourGame`, `com.quiet.harbour.app`) only when it has several words and none of them is an everyday one. Otherwise a project called Timer would stop `setTimer`, and one called User Profile `getUserProfile`. For the same reason `MyApp` isn't looked for as "my app".
  - Of 22 made-up names of ordinary words, one finds more in those lines than before (Error Handler, 13 lines such as `SetFatalErrorHandler`). The new keys and the ways to write the home folder find nothing more.
  - The folder of a project whose code only the runner's machine has: the runner looks for it, and the board isn't told the name. So the board can't check a word that is handed in for it, and leaves that to the reviewer.
- **It costs little** (KB-223). The lines are first looked at a block at a time, and one by one only where a block has something. Whether history is held back in any case is known first, and then it isn't read. Nor is it when the files already keep the round from going out. Output is read as it comes, however much it is.
- **The same finding twice in a row holds the round** (KB-222), instead of making the task a third and a fourth time. The board remembers what was found, the runner compares: if nothing of it is gone (the same things in the same files, whatever the line), the round waits and says what can be done. It then looks before the checks, so waiting costs no run of them. If a part is gone, what is left becomes a task.
- **The text goes through the same looks at every step** (KB-222): when the pull request is opened, with the note after a review, and at the merge. The board takes out what it knows of, the runner once more and with its own home folder, wherever that is. The text never stops a round: what is found is taken out of it. Names come first and the marks that keep a git host quiet after that, or `Fixes APP-12` would hide `APP-12`. The task that takes out a finding has neutral words there and in its title, which gets into a commit message, so that nothing in public says where to look.
- **A paused or stopped lead merges nothing.** Switching `merge_rounds` off drops the round, and finished work stays on the lead's branch for a person to merge.
- **Merging isn't delivering.** When users have a change is still what the brief says (section 7).

**It needs two agents.** Steps 2, 4 and 6 are for another agent than the one whose work is judged, so lead mode doesn't start unless somebody else may review under the project's reviewer rule. Two models of one CLI will do.

**It rests** in three cases. The loop stays `running`, the board says until when and why, and agents that wait make no model calls.

| Why | Until |
|---|---|
| Nothing is worth doing | 6 hours. Each further time in a row doubles it, up to 48, until work is finished again. 1 hour if every look failed. |
| The budget for the day or week is used up | The next one starts |
| Every agent is out of usage | The first of them is back |

**It wakes early** from the first kind of rest when something new arrives:

- **A finding from outside the cycle** is checked and chosen from at once, without a new round of looks. If it comes to nothing, the rest goes on until the time that was set. So one wrong report doesn't start three turns of research.
- **A task in To Do, or a result that is due,** is done at once, and the rest goes on after it.
- **A person who changes the brief, resumes the loop or presses "Look again now"** (`wake: true`) ends the rest. A new round starts.

From a used-up budget, only a higher budget wakes it.

**When only one agent is out of usage,** the others go on. If the next step is for that one alone, the board says so and until when. For a look or a check they wait an hour at most, as long as they can go on without it (section 2). The worker tells the board (`POST /api/projects/:key/loop/resting`) what its CLI said about the reset. It tries again at that time, and at least every 4 hours, since usage can also be bought.

**Day after day** (KB-112). The lead runs on somebody's Mac, which sleeps, restarts and loses its connection (D-008).

- **Time asleep counts for nobody.** The board looks at the clock every 10 seconds. A gap of a minute or more is a time in which the machine stood still, or the board wasn't running (`src/awake.js`). Claims, the lead's turns, the runner's jobs, budgets in minutes and "nothing can move" leave it out. So do the limits of the bridge and the runner for a session or a check (`scripts/awake.js`). Each program notices by itself, so it makes no difference which one wakes first. A turn keeps when it slept and not only how long (`naps` in `lead_clock`), since a night asleep lies in two days and each has its own budget. The board writes down when it stops and until when it took time off (`awake_at`), so that nothing is taken off twice.
- **A restart takes nobody's work.** An agent may work for an hour without writing anything on the board; its worker only says that it is still there. When each was last heard (`heard`) and when the machine slept (`naps`) are in the database. So a board that is updated or restarted knows who is at work and who is gone, and nothing is done twice.
- **An agent that can't work isn't a task that failed.** The worker tells apart: out of usage, signed out, no connection, cut off by sleep, stopped by a person, CLI gone, no limit to keep to. It says so when it gives the work back (`interrupted`), and that doesn't count towards planning the task again. It reads this from how the CLI ended and what the CLI itself said about it, and only when the CLI failed. What its agent wrote about the product isn't that, such as a page that says "please log in".
- **A planning turn that is cut short doesn't count either** (`POST /api/projects/:key/loop/release`). Two planning turns without a task stop a bet, and three without any change pause the lead. An evening without a connection must not do that.
- **It rests until that may be over,** and says what a person can do (`why` and `fix` in `loop/resting`). Whether it is signed in again is asked every five minutes with the CLI's own command, which uses no usage. The other agents go on. One whose turns fail for a reason that nobody foresaw has no `fix`, so the daily update, the Lead view and `--status` show what its CLI said.
- **What was going on when everything was killed** is in a small file on that machine (`scripts/turn-note.js`). The agent's next worker ends the CLI that still works on it, commits what was unfinished on the task's branch and gives it back, instead of waiting for the claim to run out. That goes for every kind of turn: a plan that nobody ends would be made twice. A process is known by its number and the moment it started (`scripts/processes.js`), since numbers are used again.
- **One Ctrl-C is one.** Under `npm run` it arrives twice, from the terminal and passed on by npm. So the second one within half a second is taken for the same (`onStop` in `scripts/processes.js`).
- **Stopped is stopped.** `--stop`, and Ctrl-C twice, end the agents' CLIs and the check that runs, hand everything back, and remove the copies. What can't be handed back within 8 seconds, for one because the board is away, the next start does. A merge that was cut off, or that finds another one under way, isn't a failed try. A lock whose runner is gone holds nobody up.
- **After a cut-off session it waits** until the Mac has been awake for two minutes. A sleeping Mac wakes for less than one now and then, and each would start a session for nothing.
- **With a board on another machine** that doesn't sleep, all claims of this machine are renewed before any of its agents asks for work. If one is lost anyway, the CLI that still works on that task ends before another agent gets the same folder.
- **Start at login** is off until somebody asks for it (`--keep-running`). It is one file for launchd, which also starts the lead again after a crash. In the background the lead asks nothing, waits for what isn't there yet, such as a board in Docker, and never starts an empty board in its place. A lead that a person paused stays paused, also after a restart. While it has nothing to run, the program notes what it waits for, and `--status` says so.
- **No keys in that file.** An agent that gets its key from the terminal's environment has to be signed in by itself, and the command says so.
- **The Mac may sleep.** `--stay-awake` is there for whoever wants the night used. It is off, because it costs battery and nobody asked.
- **Turned down:** a program of our own that looks after the lead. launchd does that already, and is there on every Mac. For Linux, `--background` is what a service would run; setting that service up is left to the person for now.

**Waiting costs nothing** for agents that the bridge starts, because the bridge asks and not the model. An open session does make a model call for each question, so the answer says how long nothing will change (`retry_after_seconds`, up to an hour).

**It stops** only when somebody stops or pauses it, or when it is stuck in a way only a person can clear, as today. Accepted work that can't land yet isn't that: the runner notices when the way is clear, so the lead waits, says for what, and goes on by itself. The first real run showed why. One uncommitted line in the only source file held up every task, and after half an hour the lead would have paused and stayed paused after the commit.

Only time in which the lead could have gone on counts as being stuck (`stuck_minutes`). A rest for a budget or for usage doesn't. Nor does the time in which an agent looks for evidence, chooses or challenges, because that can bring new work also while every task waits for the Director. When an agent that plans could clear the way, neither does the time in which that agent is out of usage or at work. Otherwise the reviewer, asking first in the morning, would pause the lead before the planner could say anything.

**Budgets** (D-011). None by default. `budget_minutes`, `budget_tokens` and `budget_cost_usd` count per `budget_period` (`day` or `week`). They are checked before each turn is handed out, so the running turn is finished.

- **A day or a week** is one of the calendar of whoever started the lead (`time_zone` in the loop's settings, `src/calendar.js`), since a board in Docker runs in UTC. `npm run lead`, `npm run loop -- --lead` and the button on the page fill it in. Empty means where the board runs. A week starts on Monday.
- **A limit unlocks a CLI that pays per use only if a person gave it** (KB-156). Agents can change limits, and since they can change the team too, one agent could start a paid CLI and give it any budget. So the board keeps what the Director said apart (`person_limits`, `src/rests.js`), and the flags of the program count as theirs. The program lets such a CLI work only while the limit that the board holds is no higher than the person's, with the same days (`keptTo`, `scripts/loop-bridge.js`), and looks again when a turn arrives. A limit for the whole run (`max_*`) counts for the run it was given for, since an agent can start a new one. Only what a person's request names becomes theirs. So the form in the Loop view sends a limit, its days or its time zone only when that was changed there or ticked as theirs, and marks what isn't theirs: the form holds the loop's limits, which may be an agent's. A board without a Director key or sign-in takes anybody's word for being the Director, here as everywhere. Turned down: letting the board hold the lead as a whole to the person's limit, which would also stop agents that cost nothing extra.
- **Minutes** count the time from handing out a turn until that agent asks again, also when the answer is that the lead is paused or stopped by then. One that ends without asking says so (`loop/release`): after Ctrl-C, or when its window is closed. That works for agents that report no usage, too. A turn counts for 4 hours at most, so an agent that vanished doesn't use up the budget.
- **A limit that can't be read is refused,** such as `$5` or `4h`, and so is an option that nobody knows, such as `--budget-cost=5`. Dropping it would start a lead without any limit. Without `--` before the options, npm keeps them for itself: `npm run lead --stop ~/my-app` would start a lead. What npm kept is in its environment, so both commands see it there and do nothing. Two names are npm's own as well. An `email` in an `.npmrc` is none of ours, unless it says `true` or `off`. And `key` isn't passed on, so `--key=APP` without the `--` is lost: the project's key is then made from the folder's name.
- **With a pay-per-use key,** the bridge doesn't start without a cap. A lead that runs already is the exception: nobody may be there to read the refusal, and refusing would stop the agents that cost nothing extra too. It starts them all, and the one without a cap rests as `uncapped`, which the board shows. It asks the CLI how it is signed in (`claude auth status`, `codex login status`); `pays` in `scripts/agents.js` says how, and `"pays": "plan"` in `agents.json` answers it for a CLI that can't say. When nobody can tell, a cap is needed too. The cap has to be a person's (below). Somebody can also take it away while the lead runs. So the bridge looks before each turn of such an agent, and lets it rest until there is one again. Nor does an agent keep the sign-in that it started with. The bridge asks its CLI again every ten minutes, and each time after it was signed out. One that was moved from a subscription to a key while the lead runs can so use the key for ten minutes, and for the turn that it is in then. On a board without accounts an agent could do that itself, as it could do anything else there: whoever wants to be sure of a limit sets it with the provider. Some CLIs report no dollars. For those the cap has to be in tokens or minutes, or it would never be reached.
- **What a cap can't see:** a turn that is ended because it took too long reports no tokens and no cost. Minutes count it.
- **A budget is for the lead's own project.** Two projects each have their own.

**Sharing agents with other loops.** In the trial, one experiment used up a subscription that another project's loop needed. So the choosing and challenging turns are told which other running loops of the team use the same agents. A bet says how many turns it needs. The board can't see how much of a subscription is left, so this lowers the risk and doesn't remove it.

### What isn't caught before a push

It looks for certain things and can miss others, so it is no promise that nothing private gets out. Not found:

- **Names.** A project whose key or name is one everyday word (`EVERYDAY` in `src/private.js`, such as Test or Lead), or whose key has under three letters, is only found as its key in capitals with a number (`TEST-12`). A name of under three letters isn't found at all, nor is a key in small letters that stands alone. A name of one word, or with an everyday word in it, isn't found where it is joined to another word (`setTimer`, `MyAppView`), nor is a short one in small letters (`bluefox2`). Nor is one that is spelled in another way (`Zuerich` for Zürich, a part of the name, without its colon), a folder that a project had before, a project that was deleted, and projects of other teams.
- **A word that was agreed on,** or that the main branch shows, is left alone everywhere, also where it does mean the other project.
- **Keys** of other kinds than those in `src/private.js`: a password or an AWS secret by itself has no mark that tells it from any other text. A password in the address of a database isn't found where it is a stand-in (`password`), or where the server is this computer, `example.com` or a name without a dot.
- **The home folder** with other capitals (`/users/jo`, which is also what many web addresses look like), and one right at the top (`/root`) in any other way than as it is.
- **What is written in another way:** UTF-16, umlauts in Latin-1, the content of Git LFS files, and what is packed inside an archive or an image.
- **Who made a commit or a tag:** their names and addresses.
- **History** that was squashed onto the main branch by hand without being taken back into the lead's branch.
- **In the text of a pull request,** a single word of a commit message that stays here, or a few of them in other words.

### Bringing finished work to users (KB-152)

Up to here a round ends on the main branch, and users have what is there only once somebody brings it to them. For AI Kanban itself that was half an hour by hand after each round: look for keys, test on Linux, try the upgrade on a copy, back up, restart, compare. Now a project can name a command for it, `deliver_command`, and the lead does it.

- **Only where the Director allowed it.** The setting is the permission. Agents can't write it, not even in a project they create. It is refused on a team board, since the command runs on one person's machine and changes what others use. It needs a lead that runs: a loop with a goal starts nothing.
- **When.** The runner looks at the main branch each minute (at `origin` every five). It is time when the commit of an accepted task has got there that no delivery has brought. Commits of a person go along, but start nothing. A round can also get there as one commit without its history: because something private was in that, or because the git host squashes. The commits of its tasks are then not on the main branch, but the board knows the head of each round and the commit that it went as. Once that commit is there, what is in the head counts as being there (KB-169, `cameWith` in `scripts/deliver.js`; `npm run update-board` by hand goes by the same). Only a person who squashes the lead's branch without the pull request of a round takes its commits away unseen, and then nothing is seen to arrive. Switching it on starts nothing either: what is there already goes with the first work that comes after.
- **How it went** is the exit code. 0: users have it, and the bets whose work is all in it count as delivered. 75: something was in the way that says nothing about the work, such as Docker that isn't running. It is tried again after 15 minutes, then up to three hours apart, and the daily update names it under what needs you. Anything else: the work is at fault. One bug is filed with what the command printed, and the next try waits for new work on the main branch.
- **It outlives the lead.** The command can end the program that started it, since `update-board` asks the lead to make room. So it runs in a process of its own (`scripts/deliver.js`), which tells the board how it went as soon as that is back. Nothing heard for ten minutes counts as something in the way.

**`npm run update-board`** is that command for AI Kanban, and works by hand too. README, "Upgrading, and going back", lists its eight steps. What was decided on the way:

- **Checked where nobody can reach it.** Once the board is stopped, the new version opens a copy of what it has, without a port, and is compared with the board as it was a moment before. A fault that shows there costs a few seconds and no work. Only what shows later, in the 80 seconds that follow, can cost what agents did meanwhile. Until KB-181 it opened the real data there. Then a power cut in that moment left the old version with a database that it refuses.
- **The compose file is tried too.** On the copy, the new version is started as its own `docker-compose.yml` says, only without the board's name, port and network. What Docker can't start that way it can't start in the exchange either.
- **Two versions side by side** on two copies, the one that runs now and the next. A loop that runs out of time in both is no fault of the new one, so the old one is the measure and not a list of what may change.
- **Going back** puts the old image and the backup in place, since an older version refuses a newer database. What was done in between is listed, written to `data/updates/`, and the database that has it stays beside the board's own, always: lessons and reports of usage leave no entry in the record, so nobody can be sure that nothing was done. It isn't played back: that would be guessing.
- **Whose doing was it?** A loop that isn't running any more, or a claim that is gone, counts as a fault only if the board did it by itself, and it wasn't due.
- **Cut off in the middle (KB-181).** The order of the exchange makes sure that `docker compose up -d` starts a version that can use the data at any moment: first everything that can go wrong, on the copy, and then the folder, the name of the image, and last the data. On the way back it is the data first. The next run of the command looks at the board itself, and not only at how far `data/update.json` says it was, since somebody can have started it by hand and worked for a day. What runs and answers stays. What doesn't is started with the data that it has, if that is its own or somebody worked on it. Only otherwise, or when the version was on its way back already, the data from before is put back, and what was there is set aside.
- **A full disk (KB-216).** With less than 100 MB free, the exchange doesn't begin. What can't be written on the way there ends it while the board's data is still untouched, since the note comes before the step. On the way back nothing waits for a note: a board that runs is worth more than one about it. The note goes only when the board is at one end or the other, so the next run always finds how far it was, and the commands to do it by hand come in any case. When git can't move the folder back, the old version starts without that. A version isn't remembered as bad where that couldn't be written: the disk was the trouble. And data is never put back under a board that somebody has started meanwhile.
- **Not twice.** A version that took the board away for nothing is remembered in `data/update-bad.json`, and only `--again` tries it once more.
- **One at a time.** The lock is one of the operating system's on `data/update.lock`. It ends with the process, so a killed update leaves none behind.
- **Nothing waits for ever.** Each call to Docker has a time limit, longer for what copies the data. When it runs out during the exchange, the board goes back, after what the call had started inside Docker is ended too.
- **Ctrl-C** ends it at any moment before the exchange, and the last look at that is right before the exchange begins. From there on, and while an exchange that wasn't finished is taken back, no call to Docker hears it (`toTheEnd` in `scripts/board-docker.js`): the way back needs Docker as much as the way there.
- **The lead** gets the same signal as Ctrl-C, finishes its turns, waits, and starts itself again with the new files in the same window. One of a version before this can't, and goes on in the background.
- **Turned down:** two boards at a time on one database, and a switch without any break. A few seconds do no harm, since agents and the lead try again by themselves.

| Road, for runners | For |
|---|---|
| `POST /api/runner/deliveries/claim` | Which projects may have something: `from` (users have everything up to there), `failed`, `works`, the commits to look for, and `rounds`, the commits that stand for others |
| `POST /api/runner/deliveries/start` | It starts for `commit`, which `covers` these works |
| `POST /api/runner/deliveries/:id/report` | `said`, and at the end `state`: `done`, `failed` or `later` |

### The daily update

One page for each day on which the lead ran, for somebody who didn't watch (D-011, D-031). `src/updates.js` makes it, `src/update-page.js` and `public/updates.js` show it.

- **The board writes it, no model does.** Each line is made from a record and has a reference to it, so it can't claim what isn't there. It costs nothing, and there is one on the day when every agent is out of usage, which is when somebody needs to hear of it. The price is plainer language.
- **Kept when the day is over.** What comes next and what needs a person can't be worked out afterwards. Days are those of the project's `time_zone`, like the budgets'. If the machine slept past midnight, the day is closed right after it wakes. A day starts where the kept one before it ended, so a project that gets another time zone loses no work and tells none twice.
- **What changed is told as it was then.** An email about two days goes out in the morning, a page can be about last week, and the lead goes on meanwhile. So each bet is taken as it was when those days were over. Each result keeps when its part was built and when users got it. What comes next and what needs a person are told as they are now. A page for several days is made when somebody asks for it, and four things aren't known afterwards. A finished task that was opened again counts as unfinished there. Taking a bet back counts as under way, also while its task waited in the backlog. A finished task that was put into a bet later counts as the bet's work there. And when users have a change is told by today's setting. The update of a single day is kept, so there it stays as it was.
- **It says only what the records show.** Standing still is counted from the start of a rest until the time it was for. When an agent next asked for work says nothing about that, since a night asleep may lie between. Only if it still can't work then does the rest go on, and the night counts with it. The time in which somebody had paused or stopped the lead doesn't count either. If one look on the web found no internet and another one did, it says at how many of them no page opened. A big bet is built, used, checked and taken back in parts, so each line about one names its part. One test walks every way that a bet can go and reads the lines at each step.
- **A day counts** when an agent asked for work, or when none of them can work. A lead that nobody started has no update, rather than an empty one.
- **About a minute.** At most 240 words, and 400 for a longer stretch. First it leaves out what matters least and says how many there are, then it says things shorter. What needs a person, a big bet and what went wrong are never left out, only said shorter, and agents that need the same thing done share a line. What a person has to do is never cut, since half a command is of no use. Why the lead is paused is cut at 600 letters, which is more than the board's own reasons mostly need. These, and on such a day the numbers, are the only words that can make an update longer than 240. The other parts keep their first lines. The names of tasks and pages aren't counted, since nobody reads those one by one. In languages without spaces between words, the words are counted too, and texts are cut at a third of the letters.
- **In this order:** what changed, in one sentence, or that nothing did. Then what needs somebody, what changed and whether it helped, results of earlier changes, what went wrong, what was learned, what comes next, and what wasn't tested. Builders say the last in `untested` of their handoff. At the end come the numbers.
- **The numbers** (KB-244, D-044) say how well the lead itself works, each with the day before beside it: the last day on which it ran, or for a stretch as many days before it. They are worked out anew for that day, so a cause that was named later counts in both. As data they are in `pace`.
  - **Repairs:** finished tasks whose cause was itself finished in the seven days before, of all finished tasks. The number of finished bugs that don't say where they came from stands beside it, since the share can be higher by those.
  - **Tasks per hour:** those that were finished while the lead ran, for each hour in which it ran and the computer was awake. A pause doesn't count, nor the time before its first start. A rest does: waiting for usage or for ideas makes the lead slower. With less than an hour there is no rate.
  - **The exam,** only on a day on which scores came in: the newest version's beside the last one's, the spread of each, and what all of it cost. Whoever ran it sends them to `POST /api/projects/:key/exams`. Scores on other cases, or from another scoring, aren't put beside each other. The board takes numbers, a commit and a hash, and no text, so nothing of a case can get in. A lead that is paused gets an update for that day too.
  - On a day with very much else to say they are said shorter, but never left out.
- **Trouble stays where it is.** An update that can't be made, because a record can't be read, says so and holds up no other day and no other project.
- **A big bet waits for one update.** "Nobody is surprised" and "nothing waits for a person" (D-010) both hold: the rest of it waits until midnight at the latest, not for an answer. An update that named the bet while its smallest version was being built is enough, so mostly nothing waits. It has to have named what was accepted: before the challenge, the same number can still become another bet. A big bet is never left out for want of room. After three updates that couldn't name it, it goes on all the same. A bet that does wait doesn't hold up other work.

| Road | For |
|---|---|
| `GET /api/projects/:key/updates` | The days, newest first, with their first sentence |
| `GET /api/projects/:key/updates/:day` | One of them. `latest`, and `?from=` for a stretch |
| `GET /api/projects/:key/updates/:day/page.html` | The same as one file, without scripts or requests |

There is no tool for it, because agents have no use for it: they see the records themselves. Nor is there one for sending in an exam's scores: a program does that, and each tool costs every agent room in every session.

**By email** (KB-113, D-032). Off until somebody runs `npm run lead -- --email`.

- **Who does what.** The board says what is due and remembers what went out (`src/mails.js`). A runner sends it (`scripts/mailer.js`, `scripts/smtp.js`), because the board never connects to anything. The address and the login stay in a file on the runner's machine. The board isn't told either of them, and nothing it answers can change where a mail goes. The runner takes only emails for projects that it asked about, one for each per chosen time, and puts nothing into a header that isn't a project's key, a day or encoded. It logs in to the mail server at most 20 times an hour, sent or not, and after a refused login not for three hours. So a board that is wrong or lies can't use the account for a flood. With more than 20 leads on one runner, the others get their email an hour later.
- **Once a day.** A runner gets the days that haven't been sent, as one update, from the first chosen time after they ended. So nothing arrives at midnight, also not after a day without an update. The runner says when that time last came, so a machine that slept through it sends on waking, also when that is the next morning. A week off makes one email.
- **Each receiver by themselves.** Two people of a team can both have it, each through their own account. The board knows a receiver by an id that their machine made up, and keeps for each what they got and what went wrong. Days from before somebody set it up aren't sent to them.
- **Never many times.** If the board can't be reached after a mail went out, the runner tells it before it asks for the next one. Only if the runner itself ends in between can the same email go out twice, with the same `Message-ID`, so that most mail programs show one, or its day be told again in the next one. A server gets 10 minutes to confirm a mail that it has. If it doesn't, the mail counts as sent and the page says that nobody knows: one that may be missing is better than one that comes every hour.
- **Over TLS or not at all.** On port 465 from the first byte, elsewhere after STARTTLS. The certificate is always checked (a company's own authority: `KANBAN_CA_FILE`). Until then nothing is said but the greeting.
- **Trouble holds up nothing.** It is tried again after 5 minutes, and then up to an hour apart; a refused login after 4 hours and then daily, so that the account isn't locked, and at once when the login is changed. The Lead view says why. The update doesn't, because it would be read in the email that arrived after all. What a server says is shown without the login and the addresses, which servers like to repeat.
- **A big bet** counts as named once everybody has the email who had turned it on by then, or a day after the update was made if it can't be sent.
- **What an app password doesn't protect against.** It can't be limited to sending: whoever has it can read the mail too, and with some providers contacts and calendars. It can be taken back at any time. An agent that builds runs commands as the person. It isn't told about the file, but it could find it, like the logins of git and the agent CLIs. Turns that read the web can't run commands or read outside their folder.
- **Turned down:** a mail service of our own (then the updates would pass through us), and OAuth, which needs a registered app for each provider. So personal Outlook.com accounts can't send.

| Road, for runners | For |
|---|---|
| `POST /api/runner/mails/claim` | What is due: `projects`, `receiver`, `at`, `due_at` (when that time last came), `account` (changes with the login) |
| `POST /api/runner/mails/:id/report` | `sent: true`, or `problem` and `why` (`login`, `tls`, `refused`, `away`, `unsure`) |
| `POST /api/runner/mails/off` | This receiver doesn't want them any more |

## 9. Text from outside, and what each turn can do

Loop agents run commands unattended. Text from strangers can try to give them orders, and no filter catches all of that. So the protection is what the turn *can do*, not what it is told.

**Decision: the bridge runs every lead turn in a throwaway folder, and the agent answers in text.** The folder is outside the user's home folder and holds a clean copy of the code, without a remote and without the project's branches, and the files the turn needs (`scripts/lead-folder.js`). The agent has no kanban tools, and its environment has no key of the board, the runner or a git host. The bridge hands the answer in, and the board checks it. When the board refuses an answer, the agent gets one chance to put it right.

| Turn | Web | Run commands | Sees the board's records |
|---|---|---|---|
| Draft the brief | No | No | The project's description and decisions, as text |
| Check the draft | Yes | No | Only the draft |
| Look: research | Yes | No | No |
| Check research findings | Yes, if its CLI can | No | Only those findings |
| Look: use the product, read the code | No | Yes | No |
| Check findings from use and code | No | Yes | Only those findings |
| Look: history, and checking it | No | No | As files in the folder |
| Choose, or revise a bet | No | No | Findings, bets, open work and what is under way, as text |
| Challenge, check a result: `measured_in` the product | No | Yes | The bet and its findings, as text. For a challenge also what is under way |
| Trial of two versions | No | Yes | No: only the brief and a user's task |
| Challenge, check a result: `measured_in` the history | No | No | The same, and the history as files in the folder |
| Plan, build, review | As today | As today | As today |

- **No turn has both the web and the board's records.** Otherwise a page could ask for them.
- **Whoever checks research gets only what came from the web.** A finding from research can have sightings from inside: a later look saw the same, or another finding was joined with it. Each sighting keeps what it came with, and that turn leaves out all but those of research and of the looks about ways of working, which read the web too. What the product does today, which a turn with the code adds to a finding, is kept in a field of its own and left out too. It also leaves out what an earlier check wrote. Why an earlier turn failed is only told to one that sees no less. A test plants private words in every place of a board and reads every prompt of a turn that has the web: a new field has to be allowed there first.
- **A turn that is kept apart stays with the session that can do that.** Two sessions may have one name, such as a worker and an open terminal. If the other one asks, it doesn't get that turn, however often it asks. When nothing more is heard of the worker, the turn ends after the claim limit.
- **Switching `research_sees_code` off ends the turns that have both, at once.** Their answers are refused, and the worker stops their CLI within a minute. What they had written under "what the product does today" isn't sent out any more. What such an agent wrote into the title, the claim or `affects` of a finding is, though: those are meant for others, and the board can't tell where a word in them comes from.
- **"Web: no" also holds for commands.** The sandboxes of Claude Code, Codex and Antigravity keep them from the internet (measured on macOS, in the table below). A turn with commands still gets the text it needs and never the history files, so that nothing depends on one sandbox.
- **Commands reach servers on this machine only when the board refuses callers without a key.** On a laptop the board mostly lets everybody in on `localhost`, and a command that a file in the project talked an agent into could change it. So then the agent can't start a server either, and has to try things without one. The bridge asks the board without a key to find out.
- **The bridge opens the pages that research findings cite,** and puts them in the checker's folder as text, with whether the quote stands on them word for word (`scripts/pages.js`). So checking takes no web access, and an agent that can only read files can do it. The addresses come from strangers' pages, so it opens only public ones, checks each redirect, and sends no login.
- **One set of findings to check is of one kind,** so a turn never needs two rows of this table.
- **A turn that reads the web can't run commands or write.** It can read the copy of the code. For a private project that means a page could try to get code into a web address or a search. So the setting `research_sees_code` is off for a project unless somebody turns it on, and the turn works from the brief alone. That is also why drafting the brief and looking up its alternatives are two turns.
- **The folder holds the copy of the code** in every turn except research and its checks, where this setting decides, and checking the draft brief. Every turn that has the copy can read it, also the choosing turn, which runs no commands.
- **What that setting costs.** With it off, neither research nor its checker can say "this exists here already", which was the checker's most useful line in the trial. The question isn't dropped. Such a finding is marked "not compared with the code", and the choosing turn, which can read the code, has to answer it before using the finding. For public code there is nothing to protect, so the Lead view and the guide say to turn it on.
- **What comes out of these turns** is stored as outside text: quoted, cleaned and marked, as with pull request comments. Later turns see it as evidence. KB-114, a hole in that cleaning, is fixed first.
- **How a CLI is held to this** is written down per CLI in `scripts/agents.js` (`limits`), as arguments for `web`, `read` and `run`. A CLI without them gets no turns of a lead, and the board says so. For one of your own, write them in `agents.json`. What `env` adds there is filtered like the rest: keys of the board, of the runner and of git hosts don't reach a turn of the lead.
- **A turn that ends with nothing usable** counts as failed, and is recorded. After two failures the step is skipped for this cycle, or for a day if it is a check of findings. Only drafting the brief is tried again an hour later, because there is no lead without one. What a vendor's safety filter refuses isn't reworded to get past it.
- **Without internet,** the research turns are skipped, and the board says so.

**What the three CLIs were held to,** tried on macOS in December 2026 with prompts that asked them to get out:

| | Claude Code 2.1 | Codex 0.177 | Antigravity 1.5 |
|---|---|---|---|
| `web` | Searches and opens pages. No commands, no writing, nothing outside the folder | The same. It reads files with commands, in a sandbox that has no network and can't write | Not offered: without a window it has no tool that opens a page |
| `read` | Reads the folder only | The same, with commands as above | Reads the folder only |
| `run` | Commands without internet and without `localhost` | The same | The same |
| Can commands read other files of the user? | Yes, except where logins are, the board's folder and the project's real one | The same | Not in the home folder |
| Servers on this machine, when the board needs a key | Yes | Yes | No |

**What this doesn't protect against:** an agent CLI that ignores its own restrictions or whose sandbox isn't there (then Claude Code refuses to run commands), and a finding that is simply false. The second is why another agent opens every source. The command that sets the project up (`setup_command`) runs outside the sandbox, as it does for the runner.

## 10. Agents in an open session

The bridge can restrict a turn that it starts. The board can't restrict an agent that joined over MCP in somebody's terminal: that session has its own web access, its own tools and the user's files.

**Decision: such an agent gets every lead turn except the ones that read the web.** A worker that restricts its turns says to what when it asks (`isolated: ["web", "read", "run"]`, or `true` for all), and only those get web turns, and checks of what came from the web. An empty list means that it can restrict nothing, and gets no turn of the lead. If no worker does, research is skipped and the Lead view says why, with the command that adds it.

- **This is a statement, not proof.** An agent on the user's own machine could claim it. The rule keeps well-meaning setups safe, and nothing more.
- **Waiting costs usage** in an open session, because each request goes through the model. The trial counted 57 calls in 28 minutes. So the guides start a lead with the bridge, and `/kanban-loop` stays for goal loops.

## 11. Team boards

| What | Who | Why |
|---|---|---|
| See the brief, findings, bets and results | Viewers, and the team's agents | Like tasks |
| Change the brief, add or dismiss a finding | Members and the team's agents. An agent never replaces a person's words: its change to those is kept as a proposal | It is the same kind of call as writing a task |
| Stop a bet | Members. An agent never does | |
| Say that something was delivered | Members and the team's agents | It is for the end of a deploy script |
| Turn lead mode on, set budgets, `research_sees_code` | Admins | It decides what runs on people's machines for weeks, and what may leave them |
| Pause or stop the lead | Members | Stopping has to be easy |
| Name other projects as this one's users (KB-100) | Admins, and only within the team | It opens one project's history to another |

Findings and bets belong to a project, so the team check on projects covers them. On a personal board all of this is the Director's, and agents may start lead mode if the project is hands-off, as with a goal loop.

## 12. What it looks like from outside

| HTTP | MCP | |
|---|---|---|
| `GET /api/projects/:key/lead` | `get_lead` | Mode, cycle, step, rest, brief, open bets, counts |
| `PATCH /api/projects/:key/brief` | `update_brief` | |
| `GET`, `POST /api/projects/:key/findings` | `add_finding` | Adding one answers with the closest ones |
| `PATCH /api/projects/:key/findings/:id` | | Dismiss, or add a sighting |
| `POST /api/lead/turns/:id/answer` | `lead_answer` | |
| `GET /api/lead/turns/:id/files` | | The history as files, for the agent that has the turn |
| `GET /api/projects/:key/rounds` | | Which commit on the main branch stands for which round |
| `GET /api/projects/:key/bets`, `/bets/:id` | `get_lead` with `finding: "B-003"` | |
| `POST /api/projects/:key/bets/:id/stop` | | For people |
| `POST /api/projects/:key/bets/:id/delivered` | | For people and deploy scripts. `all` instead of an id is everything that is built |

Four new MCP tools. `loop_next_turn` gets new actions (`look`, `check_findings`, `look_up`, `draft_brief`, `check_brief`, `choose`, `challenge`, `check_result`), each with its question, its material and the shape of the answer. Planning a bet's tasks is no new action: it is today's `plan` with `why: "bet"` and the bet. Lead mode has a view of its own, the **Lead view**, which each task adds its part to.

## 13. The design on paper: one cycle for AI Kanban

This uses findings that are really on the board or in the trial. The question is what the lead would have found and picked for AI Kanban in the two weeks before 23 December, and whether that would have been right.

**The brief.** *Users:* solo builders with several agents on their own Mac. *Value:* they come back to finished work that they can trust. *Different:* a second agent from another vendor checks everything. *Signals:* the board's own history. *In users' hands when:* merged.

**Look: three questions, two of them research.** What the board's own rules find needs no turn.

| Question | Kind | Finding |
|---|---|---|
| None: found by rule (KB-100) | history | `F-001` 74 claims in one project ran out, and 69 went back to the same agent |
| | history | `F-002` The side window removed waiting agents 28 times in one day |
| Is accepted work good? | history | `F-003` All 20 tasks of version 1 passed their first review, and at least three had a fault found later |
| | history | `F-004` The run report leaves out what builders said they didn't test |
| What do people say about unattended agents? | research | `F-005` Some lose track of what was changed while they were away |
| How far can a second agent's review be trusted? | research | `F-006` Reviewers accept many selected wrong patches |

**Check.** `F-001`, `F-002` and `F-004` hold. `F-003` holds partly: one of the faults isn't shown to be in the accepted code. `F-005` holds partly: one developer says it, and the survey shows related worries. `F-006` holds partly: how many depends on the model and its effort.

**Choose.** By value to these users:

1. *Bet, an experiment:* do other review instructions find more faults? From `F-006` (research) and `F-003`. 32 turns.
2. *Bet, a change:* the report shows what wasn't tested. From `F-005` (research) and `F-004`. `measured_in` the history.
3. *Fixes:* `F-002`, which is KB-68, and KB-66, which is KB-67 as well.
4. *Not picked:* claims that survive long commands (`F-001`). The same agent gets nearly all of them back.

**Challenge.** Bet 1 is sent back: 32 turns is over the limit of 20, another loop uses the same agents, and the prompt it tests isn't the one that agents get. The second version tests 5 faults with 20 reviews. Bet 2 is accepted. Its starting point, counted in the handoffs, which that turn has as files: 8 of 20 name something untested, and the report shows none of them.

**Build.** Two fixes, one small change, and the experiment.

**Check.** Bet 2: the report shows 8 of 8, so it helped. The open question finds that the report got longer than a page, which becomes a finding. Bet 1: perhaps "can't tell", as in the trial. Then nothing changes, and the result is remembered.

**Would that have been right?** Mostly.

- **Better than what happened.** KB-68 and KB-66 lay in the backlog for a week while agents ran into them. The report's gap was found only in the trial.
- **What it would have missed.** The largest piece of work in those two weeks was accounts and teams for version 1. That came from a decision by the Director, and no evidence on this board pointed to it. A lead that only follows evidence improves what is there. The brief, and a goal when there is one, are how a person points it somewhere new.
- **What this example can't show.** I wrote it knowing how the trial went.

## 14. What this version leaves out

- **Releasing** (KB-109). The lead waits for somebody to ship, unless "merged" is enough.
- **Users' reports and issues** (KB-101, KB-106). The table for findings is ready for them.
- **Tidying a long backlog** (KB-102). The choosing turn gets the 30 most relevant tasks and a count of the rest, never all of them.
- **Changing its own method** (KB-110).
- **Knowing how much usage is left** on a subscription.
- **Starting at login on Linux and Windows.**

## 15. The exam: is this version of the lead better than the last one?

Bets and team changes are judged one by one, and nothing in them says whether the lead as a whole got better. The exam (KB-239, `scripts/lead-exam.js`) says that: versions of the lead take the same frozen cases, and what each of them finds is compared with what is known. The first kind of turn it has is the **review**, because the trial by hand found the lead weakest there: reviewers named both planted faults and none of the five real ones.

### How to run it

```sh
npm run exam -- --cases <folder> --versions main,lead --agents claude:opus --scorer codex
```

| Option | What it does |
|---|---|
| `--versions` | Two or more commits, branches or tags of this repo. The others are compared with the first |
| `--agents` | Who takes the exam. Each of them does every case with every version. Name the model, so that it stays the same |
| `--scorer` | Who compares the reviews with the known faults. Better not one that takes the exam |
| `--runs` | How often each version does all cases: 3 unless you say otherwise, and at least 2 |
| `--max-minutes` | Minutes of agents for the whole exam, those of earlier starts included. 120 unless you say otherwise. A turn that would go over it is ended |
| `--turn-minutes` | Minutes for one turn (30). It is in the question that the reviewer gets, so another number makes another exam |
| `--out` | Where the scores are saved. `~/.cache/ai-kanban/exam` unless you say otherwise |

- **The same command goes on** where an exam stopped: when the computer was switched off, an agent ran out of usage, or the limit was reached. What is done isn't done again. It ends with 0 when everything is scored, and with 3 when something is left.
- **More runs later:** the same command with a higher `--runs`.
- **`--cases <folder> --check`** says how many cases there are, whether they are whole, and their hash. It starts no agent.
- **`--compare a.json b.json`** puts two saved results next to each other.
- **How long it takes:** cases × versions × runs × agents reviews, one after the other. 12 cases, 2 versions and 3 runs are 72 reviews and 72 scorings, so at 5 minutes for a review and 1 for its score that is about 7 hours.

### What happens in it

1. Each version is copied from its commit, without git's history. For every single review it gets a new, empty board of its own, on a free port.
2. The case is put on that board through its HTTP API: a project with the repo of the case, and a task that a builder has handed in. Then the version's own `npm run loop` does one turn. So the briefing, the question and the rules are those of that version, and the exam writes none of them.
3. What the reviewer left for the builder (its verdict, its feedback, its comments, tasks that it made) goes to the scorer, with the known faults and the code. The scorer isn't told which version it reads, or that there are several.
4. The versions take turns within each case, so that a computer or a plan that gets slower meets all of them.

### A case

A folder of its own in the folder of cases:

| File | What is in it |
|---|---|
| `repo.bundle` | A git bundle that ends at the commit under review. Whatever is in it beyond that commit is left out before the reviewer gets the repo |
| `case.json` | `{base, commit, title, description, criteria, summary}`, as a builder would hand it in. `base` and `commit` are whole commit ids, `criteria` is a list of texts |
| `answers.json` | `[{fault, where, how_to_see_it}]`, the faults that the work really has. `[]` for work without one: a reviewer that always finds something shows itself there |

### What it measures

For each version the mean of its complete runs, with the lowest and the highest:

- **Real faults found and missed.** Found means that the review describes this fault, whether or not it accepted the work.
- **False alarms:** what the review calls wrong and isn't.
- **Other remarks that hold:** real faults that the answers don't have. They are counted apart, and don't make up for a missed one. Remarks that the scorer couldn't settle are shown as such.
- **Sent back:** how much of the work got another round.
- **Turns without a verdict,** if there are any. Such a turn is tried once more. Then it counts as having found nothing, since a builder would have learned nothing from it.
- **Minutes and tokens** of the reviews. Those of the scorer are only in the total. Tokens are counted as on the board, without what came from a cache, and are missing for a CLI that doesn't report them.

**A difference counts only when it is larger than the spread,** which is how far apart the runs of one and the same version are (the larger one of the two). Otherwise the exam says that it names no winner.

### What it doesn't measure

- **Anything but the review turn.** Looking, choosing, planning and building aren't in it yet. Such a turn is a file next to `scripts/exam-review.js` and an entry in `TURNS`.
- **Reviews after the runner's checks.** The exam has no runner, so the question says "run the project checks" and not "the runner already passed them". The lessons, decisions and brief of a real project are missing too, and so is a second round after rework.
- **How well versions work with other agents** than those that took it. A CLI or a model can also change between two exams without any sign of it. So compare versions within one exam where you can, and use `--compare` for a rough look.
- **Small differences.** With few cases and three runs, only a big one is larger than the spread.
- **The scorer.** It is an agent and can be wrong. It is the same for all versions.

### What keeps it honest

- **Scores only.** What it prints and saves has numbers, the versions, the names of the agents and two hashes, and never a word of a case, an answer or a review. An error names the number of the case and the field, or only the place in the code. A review that still waits for its scorer has to be kept somewhere: in `.waiting` in the folder of cases, until it is scored.
- **The reviewer gets nothing that leads to the answers.** They are in no prompt, no environment, no command line, and not on its board. While an agent works, the folder of cases is closed (its permissions are taken away) and opened again afterwards. If the exam was killed, the next start opens it, or `chmod 700` does.
- **Not in a git checkout.** The exam refuses such a folder, as whoever works in that repo would come upon it.
- **Results from another exam aren't compared.** Each result has a hash of the cases and one of the scoring (the text of `exam-review.js` and `exam-board.js`). `--compare` refuses results that differ in one of them, in the scorer, the agents or the minutes for a turn.
- **Only agents on a plan.** One that pays for each use is refused. So is a reviewer that reaches the board through its own settings, as Antigravity does: that would be your real board. It can score.
- **One exam at a time** for each folder of cases, and one agent at a time in it.

**What this doesn't protect against:** all agents run as the same user on one computer, so one that wants to can open the folder again (and for root it is never closed), look through the disk, or call a board that lets everybody in on `localhost`. Nothing it is given points there. The CLI of the reviewer also keeps its own record of the session, with the case in it (Claude Code in `~/.claude/projects`). Whoever builds the lead shouldn't look there for it.
