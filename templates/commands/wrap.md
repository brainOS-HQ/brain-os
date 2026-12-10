# Brain OS : Session Wrap

Close the session cleanly. Update entity state. Capture decisions. Detect momentum shifts.

Not just "what changed" : "what does the system need to remember?"

## REQUIRED FIRST READ

Before any tool call, read `~/.claude/brain-os/PROTOCOL.md`. The wrap writes state back via MCP mutating tools; it must read current state via MCP tools first.

## Step 0: Anything left from a session that ended without a final save

Before asking wrap questions, call `session_bootstrap(cwd=<this folder>)` (this folder only, never another path). BrainOS keeps its checkpoints and the messages it captured on this computer, and the start record reads them fresh. Never read those files by hand. Don't print the record's "show" lines here; this step replaces them.

If the record says the last session ended without a final save:

1. Show the user, in plain words: which tool and when it stopped (from the "crashed_session" line; never guess), the last saved point, and the messages kept from it.
   ```
   Your session in Codex stopped around 14:32 without a final save. Saved up to the last saved point (commit "fix refund rounding").
   2 of your messages from it are kept on this computer:
     "let's also handle partial refunds"
     "remember the 30-day refund limit"
   Keep them in today's wrap, or drop them?
   ```
2. Fold the kept ones into the wrap questions below as suggestions; dropped ones need nothing.
3. Never fill the gap after the last saved point by guessing.
4. Once the person has answered, call `wrap_close(entity_id, session_id=<the id on the "crashed_session" line>)`. The start record then stops showing that session.

### Auto-wraps from a previous session

Also check for unconfirmed auto-wrap records written by `wrap_auto`:

```
.brain/sessions/autowrap-*.json
```

Items held for the user's decision live in `.brain/wrap/staged/` and never expire: the start record's "staged" lines name them (`[st-…] kind: text`), and `staged_list(entity_id)` lists them all (with their rejected options and why each is held). For each, ask one short yes/no ("Last session I held this back for you to confirm: [item]. Apply it?") and pass the answer to `staged_answer(item_id, "yes" | "no" | "edit", text?)`; it records through the normal path and returns a receipt with Undo (`wrap_undo(batch_id)`). Items that look done: say once "These N look done" and list them.

Older records (`autowrap-*.json` with `"confirmed": false` and no `staged_ids`) still carry their proposals under `pending_review`. Skip records with `"status": "undone"` (the user undid that wrap). For each other one:

1. For each `pending_review` item (status, mode, blocked, decisions), ask one short yes/no: "Last session I held this back for you to confirm: [item]. Apply it?"
2. For `resolve_candidates`, say once: "These N look done" and list them.
3. Apply confirmed items via the normal tools (`entity_update`; `decision_check` then `decision_log` for decisions). Discard the rest.
4. Mark the record `"confirmed": true`.

If there is nothing to recover and no held items, skip this step silently.

## Input

Arguments: `$ARGUMENTS` (optional : entity name if wrapping a single entity). If no argument, wrap all entities touched this session.

## Primary tool sequence

1. `mcp__brain-os__entity_read(entity_id)` : current state of the entity being wrapped
2. `mcp__brain-os__plan_read(entity_id)` : current active step (so the wrap can advance it if relevant)
3. Ask the user the questions in Step 2 (propose options for open-ended fields)
4. `mcp__brain-os__decision_check(...)` if a decision was made (conflict gate)
5. `mcp__brain-os__entity_update(...)` : write the new state back
6. `mcp__brain-os__plan_update(...)` : advance / complete plan steps if changed
7. `mcp__brain-os__decision_log(...)` : if a strategic decision was made
8. `mcp__brain-os__memory_commit(...)` : optional, writes a session-level audit entry
9. `mcp__brain-os__wrap_close(entity_id, session_id)` : last, once per wrapped project (local sessions; skip when the tool isn't available). Records that this session's work was saved, so the next session doesn't show it as ended without a save and its local message copies are removed. Use the session id from the BrainOS start record, or "unknown".

## Step 1: Identify what was worked on

Look back at this conversation. Identify which entities were touched : anywhere a decision was made, code was written, or direction changed.

If an entity name was given as argument, wrap that one only.

## Step 2: Ask what to remember

Show the user a short memory checklist in everyday language. Ask one yes/no question per thing worth saving. Do not ask about fields, entities, momentum, mode, plans, commits, logs, or schemas.

Group by project if more than one project changed, but keep each item as a plain sentence the user could say to a coworker.

Use this shape:

```
Here is what seems worth remembering:

[Project name]
- You decided to drop the auth rewrite. Remember that?
- You're blocked on the API key. Flag that for next time?
- You made progress on the landing page. Save it to BrainOS?
- Next time, start by testing the checkout flow. Keep that as the next step?

Reply yes/no for each one, or edit the wording.
```

Good question patterns:

- "You decided [decision]. Remember that?"
- "You're blocked on [blocker]. Flag that for next time?"
- "You made progress on [work]. Save it to BrainOS?"
- "Next time, start with [specific action]. Keep that as the next step?"
- "[Project] is paused for now. Remember that?"
- "This keeps coming up: [pattern]. Save that as a pattern?"

If there are more than 5 items, show only the highest-value memories first. A wrap should feel like checking off notes, not filling out a form.

Internally map confirmed items like this:

- decision remembered -> `decision_check`, then `decision_log`, and usually `last_decision`
- blocker flagged -> `blocked`
- progress saved -> `evidence_of_progress` and, if useful, `status`
- next step kept -> `next_move` or plan step update
- pause/archive/incubate remembered -> `mode` and `mode_reason`
- recurring behavior saved -> pattern note or session pattern

If the user says no to an item, do not write it.

## Step 3: Update the entity

For each entity with changes, call `entity_update` with the relevant fields:

- `status` if changed
- `mode` if changed (active/parked/incubating/archived)
- `mode_reason` if parked or incubating
- `momentum` (high/medium/low/stalled)
- `last_decision` if a decision was made this session
- `blocked` (update or clear if resolved)
- `next_move` (the concrete next action)
- `evidence_of_progress` (what actually shipped or moved). The field only appends: send ONLY this session's new entry, never the existing history plus the entry.
- `open_questions` (any unresolved questions)

`last_updated` is set automatically by the tool.

## Step 4: Capture decisions

If a strategic decision was made and it was not already confirmed in Step 2, ask: "You decided [decision]. Remember that for next time?"

If yes:
- Call `decision_check` to surface any conflicts with existing active decisions
- Call `decision_log` to persist. When the user stated it themselves (local sessions): `origin: "human"`, `words` = their exact sentence copied from their message, `why_words` = their reason in their own words, `alternatives` = the options they rejected with their reason, `session_id` = the start record's session line. BrainOS checks the words against this session's transcript: found, it is recorded at once; not found, it is held for their yes (the receipt says which).
- If the new decision supersedes an existing one, the tool will mark the old one `superseded`

## Step 5: Advance the plan if needed

If a plan step shipped this session, call `plan_update` to mark it complete and surface the next active step.

## Step 6: Log patterns

If a recurring theme, blocker, or avoidance behavior was noticed and it was not already confirmed in Step 2, ask: "This keeps coming up: [pattern]. Save that as a pattern?"

If yes, call `pattern_detect` to confirm it (or update existing).

## Step 6b: Review debt check

Before writing the final summary, check each entity touched this session for overdue review debt:

- Call `mcp__brain-os__decision_review(entity_id=<entity>, limit=3)` for each entity wrapped.
- If `overdue_count > 0` for any entity, add a single line to the summary output:

  ```
  ⚠ [N] overdue decisions in [entity] — run /brain:reconcile [entity] to clear them.
  ```

- Do not block the wrap on this. Surface it once, then close.

## Step 7: Summary

```
==============================
  SESSION WRAPPED
==============================
  Remembered:
  - [Plain-language thing saved]
  - [Plain-language thing saved]
  ----------------------------
  Skipped:
  - [Plain-language thing the user declined, or "Nothing"]
==============================
```

## Auto-mode (no-review wrap)

Manual wrap needs the user present. When state is about to be lost and the user is not reviewing, capture it anyway — a flagged auto-wrap beats losing the session.

**Detect.** Call `wrap_check` when the user signals they are stopping, or periodically in a long session. If `recommend_wrap` is true, offer: "You've got [N] unwrapped changes — want me to wrap?"

**If they decline, can't review, or context compression / session end is imminent:** run the automatic wrap instead of the interactive flow (local sessions only; BrainOS Cloud apps don't have these tools):

1. `wrap_prepare(entity_id, session_id)` (use the `session` line of the BrainOS start record as `session_id`; without one, any stable id for this chat) returns a `prepare_id` (valid 24 h). `already_wrapped` or `already_undone` means this session has nothing new since its last automatic wrap: stop there. `off` means the user turned it off (`autoWrap: false` in `.brain/config.json`).
2. `wrap_auto` with exactly these fields (any other field rejects the whole call): `prepare_id`, `entity_id`, `session_id`, `trigger` (`precompact` | `sessionend` | `manual-no-review`), `session_story` (≤1,200, what happened and why), `next_move` (≤300), `evidence_of_progress` (≤500), `add_questions` (≤40, one short line each), `commitments` (promises and dated commitments: `{text, due?}`), `pending_review` { `status`, `mode`, `mode_reason`, `blocked`, `decisions` (each with `why` and the rejected `alternatives` `{option, rejected_because}`; no count limit), `resolve_candidates` (the exact text of open items that look done), `plan_moves`, `patterns`, `technical_changes` }.
   - Saved at once, as one undoable batch: `next_move`, `evidence_of_progress` (appended), new open items and commitments, and the session story.
   - Always held for the user's yes, never applied, kept until answered: everything in `pending_review`.
   - A decision the **user** stated is not a `pending_review` item: record it at once with `decision_log` (origin `"human"`, below).
3. Show the receipt as returned: **"BrainOS saved N things · Undo"** with the saved lines. Undo is `wrap_undo(batch_id)`, all or nothing, for 30 days; it is refused (and says what changed) if the user edited those fields since.

A second trigger in the same session (precompact, then sessionend) with no new activity is a no-op that returns the first receipt.

**Per client.** This safety net matters where sessions are actually lost — Claude Code, Codex and Cursor (compaction, a closed window). The hooks cannot ask the model anything at PreCompact or SessionEnd, so: right after a compaction the BrainOS start note asks for this automatic wrap while the session has unsaved work (trigger `precompact`); a session that ended without a final save is saved by the next session's start as a short record with Undo, and any messages kept from it wait for keep or drop in `/brain:start`. BrainOS reads finished Claude Code sessions on its own. It doesn't read Codex or Cursor sessions in this version, so a decision the user states there is held until they say yes. Clients with a persistent chat room (e.g. ChatGPT) do not lose context the same way: there, use `wrap_check` to *suggest* a wrap, but do not auto-wrap silently. If compression fires mid-session and the user is around, still prefer the interactive wrap — only fall back to the automatic wrap when they are not.

## Rules

- Never guess what changed. Always ask.
- For open-ended fields, propose 2 to 3 candidate answers. Picking is the reflection.
- If the user says "nothing changed" for an entity, do not update. Just confirm.
- If a blocker was resolved, clear it.
- Keep questions short. This is a close, not a review.
- If this session touched the user's Brain OS entity itself, update it too.
- Every wrap should take under 2 minutes.
- Write in plain language. No JSON in the output. No field names like entity_id or staleness.level.
- MCP tools are used internally but never named in user-facing output.
- When the user asks about a specific project: that project gets the full report first. Any alerts, staleness, decisions, or patterns from OTHER projects go under "Elsewhere in your workspace worth checking:" at the very end. If nothing from other projects is relevant, omit that section entirely.
- When no specific project is named: show everything without separation.
