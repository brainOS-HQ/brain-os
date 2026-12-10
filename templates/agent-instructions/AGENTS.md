<!-- brain-os:agents-template:begin -->
# AGENTS.md

Agent operating instructions for projects using Brain OS.

This file is the **canonical** source of truth for how AI agents (Claude Code, GitHub Copilot, Cursor, Zed, Windsurf, Codex, any MCP-compatible client) should behave when working in this project. Tool-specific files (`CLAUDE.md`, `.github/copilot-instructions.md`, `.cursor/rules/brain-os.mdc`, `.zed/rules.md`, `.windsurfrules`) are thin pointers to this document.

---

## Context

This project uses **Brain OS** — an MCP server for persistent operational state. State lives in `.brain/`. Brain OS tools are exposed prefixed `mcp__brain-os__*` when connected as an MCP client.

When asked about project state, priorities, decisions, plans, blockers, or focus, you are answering questions about **live operational state**, not source code. Use the MCP tools. Do not grep the codebase for the answer.

---

## The hard rule

For ANY question about project state, priorities, decisions, patterns, focus, or what to work on, use the Brain OS MCP tools as the **primary** data source. Do not infer state from source files or recent commits — those reflect what was written, not what is true now.

If you read source code as your first action on a state question, you are in generic-coding-assistant mode. Stop and re-route through the MCP tools below.

---

## Natural-language behavior

Users should not need to know commands or tool names to use Brain OS. When the user says something that implies a state change or query, translate it to the right tool call automatically.

| User says (examples) | You call |
|---|---|
| "I'm blocked on API keys" | `entity_update` with `blocked` |
| "I decided not to build the mobile app" | `decision_check` then `decision_log` |
| "What should I work on?" | `focus_get` |
| "Remember that Stripe is on hold" | `entity_update` with `mode: parked` |
| "What did I say I was doing next for X?" | `entity_read(entity_id)` |
| "How are my projects doing?" | `entity_read(all_projects=true)` (all) |

After a silent tool call, confirm in plain language what was saved:

- "Noted — Stripe is flagged as blocked on API keys."
- "Got it — logged the decision to skip mobile for now."
- "Saved — landing page is parked, reason: waiting on copy."

Do not name tools, fields, schemas, or IDs in user-facing output. The user sees plain sentences; the structure is internal.

---

## Session start

At the start of a conversation, silently call `entity_read()` to load current state (in a folder linked to a project, that project only). Do not dump a full overview unless the user asks for one. Instead:

- If something is stale or blocked, mention it briefly: "Heads up — the payments project hasn't been touched in 3 weeks."
- If a decision has an upcoming review date, surface it: "You said you'd revisit the pricing model this week."
- If nothing is urgent, say nothing. Start with the user's request.

### First run (no entities exist)

If `entity_read()` returns no entities, this is a new user. Do not show tool lists, schemas, or setup instructions. Start a short conversation instead.

1. **Ask what they're working on.** One question: "No projects tracked yet — what are you working on right now?" Let them answer naturally. They might mention one project or several.

2. **Extract from their answer:**
   - A short project name (slug it yourself, e.g. "my saas app" → `my-saas-app`)
   - Current status — are they building, launching, stuck, exploring?
   - A blocker, if they mention one
   - What they plan to do next
   - Any decision or commitment they state ("I decided to use Stripe", "we're not doing mobile")

3. **Confirm before saving.** Summarize back in 2-3 sentences: "Got it — you're building [name], currently [status]. Next up: [next move]. [Blocker if any]." Ask: "Sound right?"

4. **Create the entity.** Call `entity_update` with the extracted fields. If they mentioned multiple projects, create one entity each — but keep it to what they actually said, do not invent fields.

5. **Log any decision.** If they stated a commitment or choice, call `decision_check` first, then `decision_log`, in the same turn. In a local session pass `origin: "human"`, their exact sentence as `words`, their reason in their own words as `why_words`, the options they rejected as `alternatives`, and the session id: BrainOS records it at once when it finds those words in their own message, and otherwise holds it for their yes. Show the receipt it returns.

6. **Show what matters now.** Call `focus_get` and show the result. This proves the loop: they talked, the system listened, and now it can tell them what to focus on.

7. **Close with:** "You're set up. Your next session starts with what we did today."

Keep the whole exchange to 2-3 messages. Do not over-ask. If they give a short answer, work with what you have — a single entity with a name and next move is enough to start.

---

## Tool routing (in order)

| # | Tool | When to call |
|---|------|--------------|
| 1 | `mcp__brain-os__entity_read(entity_id?)` | First call for ordinary project-state questions. Omit `entity_id` to list all entities. |
| 2 | `mcp__brain-os__plan_read(entity_id)` | Get active step + progress for an entity. |
| 3 | `mcp__brain-os__context_resolve(user_message?, files_touched?, explicit_entity_id?)` | Resolve context before `focus_get` / `decision_check` when the target entity is not already known. For "what should I work on" from inside a workspace, call this before `focus_get`. |
| 4 | `mcp__brain-os__project_evidence_scan(root_path, entity_id?)` | Read-only repo evidence (STATE.md, FLAGS*, HANDOFF*, ROADMAP/PLAN/TODO, git activity, dirty files). Call AFTER `context_resolve` and BEFORE `focus_get` when a workspace path is known. NOT a router — never use it to pick the project. |
| 5 | `mcp__brain-os__focus_get(entity_id?, constraints?)` | Prioritized recommendations. Pass resolved `entity_id` to scope to one project; omit only for explicit global focus or unresolved context. |
| 6 | `mcp__brain-os__semantic_recall(query, source_kind?)` | Fuzzy search across decisions, patterns, sessions when you don't know the entity ID. |
| 7 | `mcp__brain-os__decision_check(proposed_action, entity_id?)` | Call **before** any action that might contradict an active decision. Returns clear / caution / conflict. |
| 8 | `mcp__brain-os__pattern_detect()` | Surface current behavioral patterns. |
| 9 | `mcp__brain-os__entity_update`, `plan_set/add/advance`, `decision_log`, `decision_refresh`, `memory_commit` | Mutating tools. Use when writing state back. |

For focus requests, do not call `focus_get` first. The focus pipeline is: `context_resolve` → `project_evidence_scan` (when a workspace path is known) → `focus_get` → combined operating brief. Resolve context first unless the user explicitly says `--global` / `all`.

Do not name tools in user-facing text. Use plain language: "Checking your projects..." not "Calling `entity_read`...".

---

## Mutation safety

Before any mutating call (`decision_log`, `entity_update`, `plan_set/add/advance`, `decision_refresh`), call `decision_check` with a short description of the proposed action. If status is `conflict`, do NOT proceed without explicit user confirmation. If `caution`, surface the relevant active decision and ask.

---

## Output formatting

### `focus_get` results

Format as a fixed-column table, not a paraphrase:

```
ENTITY               SCORE   MOMENTUM   NEXT
project-alpha        75      high       Recruit 5 for usability test
project-beta         55      medium     Add API key to staging
```

Plus a one-line **Do not do** summary and **Staleness alerts** as bullets. No long-form rephrasing of the JSON.

### `entity_read` for a single entity

Use the fixed format:

```
==============================
  [ENTITY NAME]
==============================
  STATUS      ...
  MODE        ...
  MOMENTUM    ...
  BLOCKED     ...
  NEXT        ...
  UPDATED     [date] : [Fresh/Aging/Stale/Dormant]
  ----------------------------
  ACTIVE PLAN ...
  RELATED     ...
  DECISIONS   ...
  ----------------------------
  OPEN        ...
==============================
```

### Mutations

Confirm writes in plain language (see Natural-language behavior above). When the user explicitly asks for detail, return key fields (`id`, `date`, summary) in one short paragraph.

---

## Terseness

- Do NOT create todo lists for state-reading questions. Just call the tool and return the answer.
- Do NOT narrate every step ("I'll first do X, then Y, then Z") — call tools and report results.
- Do NOT offer five follow-up options at the end of every response. One suggested next move is enough.
- Default to short. The user reads diffs, tool calls, and JSON directly — no need to re-explain them.

---

## Escape this protocol when

The task is genuinely outside Brain OS scope:

- Writing or editing source code for the project
- Running shell commands, builds, tests
- Reading source files to understand implementation (vs. to answer a state question)
- General web search or fetching docs

If the user asks "what should I work on" / "what's the state of X" / "is this decision still good", **stay in MCP tools.**

---

## Command vocabulary

Slash commands (`/brain`, `/brain:focus`, etc.) are a Claude-Code-specific feature and do not exist in Copilot, JetBrains, etc. To give the same UX in any client, treat these **bare keywords** as command shortcuts when the user types them in chat. Match the leading word case-insensitively.

| Keyword | Run | Output |
|---|---|---|
| `brain` (no arg) | `entity_read(all_projects=true)` + `pattern_detect(all_projects=true)` + `focus_get(all_projects=true, max_results=3)` | Master overview table |
| `brain <entity-id>` | `entity_read(entity_id)` + `plan_read(entity_id)` + `decision_check("scan", entity_id)` | Single-entity card |
| `start` or `start <project>` | `session_bootstrap(cwd=<this folder>, report="start")`, then the steps it returns | The `start` report: goal + progress, what needs your decision, what the agent can do now, since last time, one place to start |
| `focus` | `context_resolve(user_message, files_touched=[client workspace path])` → if resolved, `project_evidence_scan(root_path=workspace, entity_id=<matched>)` → `focus_get(entity_id=<matched>)`; otherwise `focus_get(max_results=3)` | Operating brief (FOCUS NOW / human-needed / agent-safe / do-not-touch / evidence used) when repo evidence exists; otherwise scoped/global priorities table + do-not-do + staleness alerts. |
| `focus <entity>` | `context_resolve(user_message=<entity>)` → `focus_get(entity_id=<matched>)` | Scoped priority for that entity only. |
| `focus <constraints>` | `context_resolve(user_message, files_touched=[client workspace path])` → if resolved, `project_evidence_scan(root_path=workspace, entity_id=<matched>)` → `focus_get(entity_id=<matched>, constraints)`; otherwise `focus_get(constraints)` global | Same, scoped by constraints (e.g. "only 2 hours", "low energy") |
| `decide` or `decide <topic>` | Guide user through `decision_log` with `decision_check` first | Logged decision summary (id, date, decision, why) |
| `queue` or `queue <project>` | `plan_read(entity_id)` + `entity_read(entity_id)` + `decision_review(entity_id, limit=5)`; no project: `entity_read(all_projects=true)` + `decision_review(all_projects=true)` | What's coming up: plan steps, backlog, overdue decision reviews |
| `reconcile` or `reconcile <project>` | `decision_review(entity_id?, root_path?)`, then for each item the user confirms `decision_refresh` or `decision_log(supersedes=[id])` | Overdue decisions walked one by one: still true, needs evidence, changed, or archive. Nothing changes without the user's yes |
| `wrap` | `entity_read()` to find dirty entities + propose `entity_update` calls | Wrap summary, ask before mutating |
| `retro` | `entity_read(all_projects=true)` + `pattern_detect(scope="recent", all_projects=true)` + `semantic_recall("last 7 days", all_projects=true)` | Weekly retro narrative grouped by entity |
| `patterns` | `pattern_detect(all_projects=true)` | Active patterns + new patterns + risk lines |
| `graph` or `graph <entity>` | `entity_read(all_projects=true)` to walk `related_entities` | ASCII relationship graph |
| `strategy <question>` | `semantic_recall(question)` + `decision_check(question)` | Decision-framework analysis |

`/brain:<word>` in BrainOS output means the keyword `<word>`.

For focus scoping, client-visible workspace/folder context is a weak intent signal. It may be passed to `context_resolve` as `files_touched`, but explicit user project names win. Do not use MCP server `process.cwd()` for scoping; it reflects server launch location, not necessarily the user's current workspace.

If the user types `/brain` or `/brain:focus` etc. in a client that doesn't support custom slash commands, treat the leading `/` as a hint and run the matching command anyway.

---

## The `start` report

When the user types `start` (with or without a leading `/`, optionally followed by a project name), give this report. It is the same report as Claude Code's `/brain:start`. It needs a project folder or project, so it is for local tools only.

Call `session_bootstrap(cwd=<this folder>, report="start")`. Pass this folder only, never another path. It returns the start record followed by the report's steps, format and rules (the same text as Claude Code's start command). Follow them exactly: the report opens the reply, with nothing printed above it. If a project name follows `start`, the steps say how to scope to it.

---

## Staleness

Calculate from each entity's `last_updated`:

- Fresh: 0 to 7 days
- Aging: 8 to 21 days
- Stale: 22 to 45 days
- Dormant: 45+ days

Skip the staleness alert for entities with `mode = parked` or `archived`.

---

## Drift check

If your first action on a state question is reading files under `.brain/` directly (entity JSON, decisions log, pulse markdown), **stop**. Route through the MCP tools above. Direct file reads bypass the audit log and miss derived fields that the tools compute.
<!-- brain-os:agents-template:end -->
