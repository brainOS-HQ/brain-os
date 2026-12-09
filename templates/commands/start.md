# Brain OS : Session Start

"Where am I heading, what only I can do, and where do I begin?"

Run this at the start of a work session. It gives one short screen:
- where the project is heading;
- what needs your decision;
- what the agent starts on meanwhile;
- one place to start.

Nothing else is dropped: everything more is one word away ("show all").

The same report runs when you type `start` (with or without `/`) in Claude Code, Codex, Cursor, Windsurf, Copilot or Zed.

## REQUIRED FIRST READ

Before any tool call, read `~/.claude/brain-os/PROTOCOL.md` (Claude Code). In other tools, AGENTS.md is the protocol.

## Input

Arguments: `$ARGUMENTS` (optional project name to scope). Without one, use the project linked to this folder.

<!-- start-report:begin -->
## Steps

Run these silently; never name tools in the reply.

1. `session_bootstrap(cwd=<this folder>, report="start")`: the fresh start record, followed by these same steps, format and rules. Pass this folder only, never another path. The record has no lines to print first: the report opens the reply, with nothing printed above it. It is the only source for "Since last time":
   - the last session (the "last_session" line: which tool, when);
   - repo vs record;
   - proposed decisions held for review;
   - a session that ended without a final save: the "crashed_session" line (its id, tool and last activity), the last saved point, and the messages kept on this computer.

   If it says the folder isn't linked, or a project name was given, use `context_resolve(user_message=<the project name typed after start>)` instead. If nothing resolves, reply with one line saying no project is linked here and how to link it (`npx brain-os setup`). Never show another project's state.
2. `entity_read(entity_id)`: next step, blockers, open items, progress notes, description.
3. `plan_read(entity_id)`: the goal, steps done and the total.
4. `decision_review(entity_id, limit=3)`: decisions due for a second look.
5. `focus_get(entity_id)`: the priority order.

Items BrainOS holds for the person's decision (the record's "staged" lines and the "held for your decision" count; `staged_list(entity_id)` lists all) are one only-you item in the report: "Answer <n> questions BrainOS held for you (one yes or no each)". When the person starts on it, ask one short yes or no per item and pass each answer to `staged_answer(item_id, "yes" | "no" | "edit", text?)`; they stay until answered. A record line saying BrainOS hasn't read a session yet is shown as is, under "Since last time". An "update_available" line is shown to the person as given, as the last line of the report: the `[<update_available line>]` slot in the output format.

Items held for your review from an older automatic save (`.brain/sessions/autowrap-*.json` with `"confirmed": false` and no `staged_ids`, skipping `"status": "undone"`) are one only-you item in the report: "Answer <n> questions from the last save (one yes or no each)". When the person starts on it, after the report, ask one short yes or no per item, list the open items it marked as looking done once ("These 3 look done"), apply confirmed ones with the normal tools (`entity_update`; `decision_check` then `decision_log` for decisions), then set `"confirmed": true` on the record.

## Sorting: only you, or the agent

An item is **only you** when the agent can't finish it without the person:
- a choice or decision that is theirs;
- approving wording or a release;
- a credential, account or payment action;
- contacting a person;
- a check on their own device or tool;
- anything recorded as waiting on them.

Everything else is **the agent's**, even if it's hard.

The "Needs your decision" heading covers every item only the person can do, not only choices.

## Output format

```
BrainOS start · <project name>
Goal: <the plan's goal or the project's description, one line>
Progress: <N of M steps done | N of M steps done, K to go>. Last done: <latest progress> (<when>, in <tool>)

[Last session ended without a final save
Your session in <tool> stopped around <time>. Saved up to the last saved point (commit "<subject>").
After that, <n> of your messages are kept on this computer:
  "<message>"
Anything else from that session may be missing.]

Needs your decision
1. <action>. <what it unblocks>.[ Waiting since <date>.]
2. ...

The agent can do now
- <thing the agent can finish alone>

Since last time
- <saved receipt or last session: tool, when, what was saved>
- <repo vs record, only when they differ>

Start here: <one action, verb first>[ (about <size>)]. <Meanwhile I'll <agent's first item>. | Say go and I'll <agent's first item>.>
[+ <n> more open items, <n> decisions to revisit. Say show all.]
[<update_available line>]
```

Lines in [brackets] appear only when they apply. Leave out any group that's empty, except one case: when nothing waits on the person, write "Nothing waits on you." in place of the "Needs your decision" group.

## Rules

- **At most 3 items per group**, and at most 4 groups before "Start here". The rest go to the last line as counts. "show all" lists every open item, decision to revisit and parked item.
- **Only-you order:** first what unblocks the most work, then the oldest. Each line has two parts: the action, then what it unblocks, taken from the record and never invented.
- **Sizes** ("about 2 minutes") only when the record or your own preparation makes them honest.
- **Goal and progress:**
  - under half done, count the steps done;
  - past half, also say how many are left ("3 to go");
  - no goal recorded: write `Goal: not set yet. Tell me in one line and I'll keep it here.`
- **Since last time:** at most 3 lines, built only from the start record.
- **Last session ended without a final save:**
  - list the kept messages and say that anything else may be missing;
  - never fill the gap by guessing;
  - the tool and time come from the "crashed_session" line; when it has no tool, write "Your last session"; never guess either;
  - the start record gives the last saved commit as a hash; show its subject from git, or leave the subject out when git can't tell;
  - make "keep or drop the kept messages" the first only-you item;
  - kept messages the person keeps become open items (`entity_update`); dropped ones need nothing;
  - an "auto_saved" line means BrainOS already saved a short record of that session (times and counts, no messages): say so in one line with "Undo" (`wrap_undo` with the batch id on that line, only if the person asks); keep or drop still comes first;
  - once the person has answered, call `wrap_close(entity_id, session_id=<the id on the "crashed_session" line>)`, so that session stops showing.
- **Start here:** one action.
  - It's the smallest only-you item that unblocks the most.
  - When nothing waits on the person, it's the agent's next step.
  - After it, name the agent's first item. When that item is safe (see below), write "Meanwhile I'll <item>." and start it right after the report. When it's risky, write "Say go and I'll <item>." and wait.
  - When nothing waits on the person, "Start here" is the agent's own step: write "I'll start on it now." when it's safe, or "Say go and I'll begin." when it's risky.
- **Safe or risky agent work:**
  - Safe, so it may start without a separate "go": work inside this project folder that can be undone: reading, searching, editing files, drafting text for the person to approve, and running the project's usual test or check command when it only touches this folder.
  - Risky, so it needs the person's yes first:
    - deleting or overwriting data or files the agent didn't just write, and discarding changes;
    - push, tag, publish, deploy;
    - sending a message or email, anything that spends money, writes to an outside service, moves private material somewhere public, or touches credentials;
    - installing or upgrading dependencies;
    - running migrations, seed, deploy or any script whose effect you haven't read;
    - starting servers, containers or other long-running processes;
    - tests that reach live services;
    - changing file permissions or using sudo;
    - rewriting or removing Git history (amend, rebase, reset, deleting a branch or stash), merge and pull;
    - anything outside this project folder, including work on another project named after `start`.
  - Don't commit as part of this work unless the project's instructions ask for commits; the person can say "commit it" after.
  - BrainOS's risk check (`risk_assess`, `action_guard`) covers part of this list. A quiet check is not a yes.
  - When unsure, treat it as risky and ask.
  - The project's own instructions and the tool's permission settings always win over this rule.
  - Start only the first item. If the person says stop or wait, stop.
  - While kept messages from a session that ended without a final save are unanswered, or while held items from the last save touch the agent's first item, start nothing: they may change the plan.
- **Never pushy:**
  - no colours, emoji, exclamation marks, or words like "overdue", "urgent" or "must";
  - "Waiting since <date>" only after 7 days, as a plain date;
  - the report appears at session start only.
- **More help, not more volume:** when the record shows an only-you item waiting 7 days or more, offer once in that report: "Want me to prepare this so it's a single yes or no?" Never repeat the item louder.
- **"later":** parks an item with a date and the person's reason (`entity_update`). It then shows as one line, "Parked by you: <n> (until <date>)", until that date. Never drop it silently.
- **Style:**
  - plain words; no ids, field names, tool names, or JSON;
  - no internal holds or batches;
  - no em dashes;
  - headings in sentence case.
- **After the first action is done:** one line saying what it unblocked ("Done: payment key added. Card payments are unblocked.").
<!-- start-report:end -->

## Examples

Busy project:
```
BrainOS start · checkout-service
Goal: take card payments in the live shop by 5 Dec
Progress: 6 of 9 steps done, 3 to go. Last done: refunds work end to end (yesterday, in Cursor)

Needs your decision
1. Add the live payment key. Card payments can't go live without it.
2. Choose refunds to card or to store credit. The refund screen waits on this. Waiting since 14 Nov.
3. Approve the receipt email wording. It goes to every customer.

The agent can do now
- Add tests for partial refunds
- Draft the receipt email for you to approve

Since last time
- Your session in Cursor, 3 h ago, saved 2 progress notes and 1 new open item.
- The code is 2 commits past the record ("add refund webhook"). The record's next step looks done.

Start here: add the live payment key (about 2 minutes). Meanwhile I'll write the partial-refund tests.
+ 4 more open items, 1 decision to revisit. Say show all.
```

Clean project:
```
BrainOS start · recipe-app
Goal: first 50 people using shared shopping lists
Progress: 4 of 7 steps done. Last done: invite links work (2 days ago, in Claude Code)

Nothing waits on you.

Start here: build the share screen for shopping lists (step 5 of 7). I'll start on it now.
```

The last session ended without a final save:
```
BrainOS start · checkout-service
Goal: take card payments in the live shop by 5 Dec
Progress: 6 of 9 steps done, 3 to go. Last done: refunds work end to end (yesterday, in Cursor)

Last session ended without a final save
Your session in Codex stopped around 14:32. Saved up to the last saved point (commit "fix refund rounding").
After that, 2 of your messages are kept on this computer:
  "let's also handle partial refunds"
  "remember the 30-day refund limit"
Anything else from that session may be missing.

Needs your decision
1. Keep or drop the 2 kept messages (one yes or no each). Until then they're not part of the plan.
2. Add the live payment key. Card payments can't go live without it.

The agent can do now
- Add tests for partial refunds

Start here: keep or drop the 2 kept messages. I'll show them one at a time.
```
