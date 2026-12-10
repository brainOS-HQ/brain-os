<p align="center">
  <img src="https://raw.githubusercontent.com/brainOS-HQ/brain-os/main/assets/hero.png" alt="BrainOS: Forget your decisions? BrainOS remembers." width="100%" />
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/brain-os"><img src="https://img.shields.io/npm/v/brain-os.svg?color=blue" alt="npm version" /></a>
  <a href="https://github.com/brainOS-HQ/brain-os/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-green.svg" alt="MIT License" /></a>
  <a href="https://modelcontextprotocol.io"><img src="https://img.shields.io/badge/MCP-compatible-purple.svg" alt="MCP Compatible" /></a>
  <a href="https://brainos-hq.com"><img src="https://img.shields.io/badge/site-brainos--hq.com-black.svg" alt="brainos-hq.com" /></a>
  <a href="https://glama.ai/mcp/servers/brainOS-HQ/brain-os"><img src="https://glama.ai/mcp/servers/brainOS-HQ/brain-os/badges/score.svg" alt="brainOS-HQ/brain-os MCP server" /></a>
</p>

<p align="center">
  <strong>One memory across your AI tools. Keep decisions, plans and next steps connected across ChatGPT, Claude, Cursor and other supported AI apps.</strong>
</p>

# BrainOS

**[brainos-hq.com](https://brainos-hq.com)**

Your AI remembers conversations. It still forgets project state.

BrainOS gives agents operational state: decisions, plans, blockers, and priorities that survive across sessions.

## What is this?

AI agents are powerful inside a session, but long-running work has more state than any one chat: what you decided, what's blocked, what's active, and what should not be reopened. BrainOS gives agents operational state, not conversation logs:

- **Entities** — track projects, deals, initiatives with status, momentum, blockers, and next moves
- **Decisions** — log what was decided, why, what alternatives were rejected, and when to revisit
- **Patterns** — detect recurring blockers, stale work, avoidance signals, and theme convergence
- **Focus** — prioritize what to work on based on urgency, momentum, leverage, and staleness
- **Verified operational state** — compare package/Git facts with claimed and desired state without changing anything
- **Semantic recall** — search memory by meaning, not just ID

BrainOS is an [MCP server](https://modelcontextprotocol.io) that works with any MCP-compatible client: Claude Code, Cursor, Zed, GitHub Copilot, OpenAI Codex, Windsurf, or any agent that speaks the protocol.

## What it looks like in use

Before the agent acts, it can check whether a proposed move conflicts with an existing decision:

```
> decision_check({ proposal: "switch to Postgres for the new service" })

{
  "verdict": "conflict",
  "conflicting_decision": {
    "id": "dec_2026_03_14_db_choice",
    "decision": "Use SQLite for all local-first projects",
    "reason": "Lower ops burden, no infra to run, fits single-user scope",
    "rejected_alternatives": ["Postgres", "DuckDB"],
    "logged_at": "2026-03-14"
  },
  "guidance": "Re-litigating a settled choice. Surface the prior reasoning to the user before proceeding."
}
```

That's the wedge: structured state with enforcement, so agents stop re-opening questions you already answered.

## Quick start

Requires Node.js 20 or newer.

**The quickest way (Claude Code, Codex and Cursor):** in your project, run

```bash
npx brain-os setup
```

It shows every change before making it and changes nothing until you say yes (the first time in a project, it also asks whether to keep local message copies on). Running it again is safe: what is already set up stays as it is. `npx brain-os setup --remove` takes BrainOS out of this project (your BrainOS records in `.brain` are kept). To turn its hooks off on this computer as well, run `npx brain-os setup --remove --everywhere` too; on its own that command does not take BrainOS out of any project.

### 1. Connect the server

**Claude Code:**

```bash
claude mcp add brain-os -- npx -y brain-os serve
```

**Cursor:** `npx brain-os setup` adds BrainOS to `.cursor/mcp.json` for you. Cursor then asks you to approve the BrainOS server once in a new chat (or run `cursor-agent mcp enable brain-os`).

**Codex:** `npx brain-os setup` adds BrainOS's hooks but not the server. Add the server once with `codex mcp add brain-os -- npx -y brain-os serve`.

**Other clients** (or Cursor by hand):

```json
{
  "mcpServers": {
    "brain-os": {
      "command": "npx",
      "args": ["-y", "brain-os", "serve"]
    }
  }
}
```

VS Code uses `.vscode/mcp.json` with a `"servers"` key and `"type": "stdio"` in place of `"mcpServers"`.

### 2. Set up the project, from chat or from the terminal

**From chat (no terminal):** open your project and ask the agent:

```
Set up BrainOS in this project.
```

The agent calls `brain_setup`. It shows the folder and the exact files it would create, and writes nothing until you say yes. Your existing `AGENTS.md` / `CLAUDE.md` are never overwritten. If you already have your own `AGENTS.md`, the BrainOS rules go to `.claude/brain-os/AGENTS.md`, and the setup lists any of your files that need a one-line pointer to it. Nothing is written outside the project.

**From the terminal:**

```bash
# In your project
npx brain-os init
```

Either way, setup does three things:

1. **Creates a `.brain/` directory** with your entity, decision, and pattern stores.
2. **Installs slash commands** into `.claude/commands/` so you can run `/brain`, `/brain:focus`, `/brain:decide`, etc. directly in Claude Code.
3. **Adds agent instructions** so every MCP-compatible client behaves the same way. `AGENTS.md` is the canonical file. Thin pointer files cover Claude Code (`CLAUDE.md`), GitHub Copilot (`.github/copilot-instructions.md`), Cursor (`.cursor/rules/brain-os.mdc`), Zed (`.zed/rules.md`), and Windsurf (`.windsurfrules`).

Flags (`brain_setup` takes the same options as `minimal` / `include_commands`):

- `npx brain-os init --minimal`: install only `AGENTS.md` + `CLAUDE.md` and skip the other client pointers (clean-repo mode)
- `npx brain-os init --no-commands`: skip the slash commands (MCP server only)
- `npx brain-os init --no-agent-instructions`: skip all agent-instructions pointer files

**Workspaces with several folders:** after `npx brain-os setup`, BrainOS serves one project per window. If your editor opens several folders in one window and they aren't all the same BrainOS project, BrainOS doesn't start in that window. Open each project in its own window.

**Updates:** once a day BrainOS checks npm for a newer version (not when `DO_NOT_TRACK` is set, or in CI). When there is one, your next session's start note says so in one line, with the one command to run: `npx brain-os@latest setup` in the project folder. Run it in each project you set up.

### Check live operational state

BrainOS can independently read a small, explicit set of repository facts and show drift without updating memory or project state:

```bash
npx brain-os reconcile --check .
```

The matching MCP tool, `operational_state_check`, observes only `package.name`, `package.version`, the current Git branch, and Git HEAD. Optional claimed state, desired state, and decision context are returned as separate layers: observations may be verified, stale, conflicting, unavailable, or different from a claim, but the checker never chooses a winner or applies a change.

The report is ephemeral JSON written to stdout. It creates no fact, evidence, issue, memory, entity, decision, plan, or audit record.

### Configure semantic search (optional)

The `semantic_recall` tool needs an embeddings provider. Everything else (`entity_update`, `decision_log`, `plan_*`, etc.) works without one.

BrainOS does **not** install an embeddings SDK by default. This keeps the core install small and avoids pulling native ONNX/Sharp dependencies into users who do not need semantic search. Install the optional OpenAI provider beside `brain-os`, then add `BRAIN_EMBEDDINGS` to your MCP server env:

```bash
npm install brain-os openai
```

Then configure the provider in your MCP server environment:

```json
{
  "brain-os": {
    "command": "npx",
    "args": ["-y", "brain-os", "serve"],
    "env": {
      "BRAIN_EMBEDDINGS": "openai",
      "OPENAI_API_KEY": "${OPENAI_API_KEY}"
    }
  }
}
```

| Mode | What it does | Setup |
|------|--------------|-------|
| `local` | Temporarily unavailable while the former provider carries unresolved High-severity transitive advisories. | Use keyword recall or the OpenAI provider until an audited local backend ships. |
| `openai` | Uses `text-embedding-3-small` via the OpenAI API. Faster than local. Costs ~$0.02 per million tokens. | Install `openai`, set `BRAIN_EMBEDDINGS=openai`, then reference `OPENAI_API_KEY` from your shell environment. |

If `BRAIN_EMBEDDINGS` is unset, the OpenAI provider is missing, or local mode is requested, `semantic_recall` returns a clear setup error. No silent provider install, model download, or API call occurs. Core tools continue working normally.

> **Never paste a raw `sk-...` key into your MCP config.** `~/.claude.json` and similar MCP config files are plaintext and easy to expose on screen or in backups. Instead, export the key once in your shell and reference it from the MCP process environment.

## Tools

| Tool | Description |
|------|-------------|
| `entity_read` | Read operational state of one or all tracked entities |
| `entity_update` | Update entity state — status, momentum, blockers, next moves |
| `decision_log` | Log a strategic decision with reasoning and alternatives |
| `decision_check` | Check a proposed action against active decisions — returns clear/caution/conflict |
| `decision_refresh` | Refresh an existing decision: bump review_date, append evidence, change status. Metadata only — does not mutate decision content. |
| `decision_review` | Review-debt inbox: buckets overdue decisions (still-true / changed / archive / needs-evidence) and recommends an action for each. Read-only — proposes, you confirm. Auto-detects duplicate-stub decisions. |
| `context_resolve` | Resolve which entity the current work belongs to, from explicit mention / alias / files / lexical signals. Deterministic and confidence-scored — routes known context, never guesses intent. |
| `focus_get` | Get prioritized recommendations on what to work on |
| `project_evidence_scan` | Read-only scan of a repo's native operating state (STATE.md, FLAGS, HANDOFF, ROADMAP/PLAN/TODO, git activity, dirty files) for human gates, next moves, and do-not-touch — grounds focus in repo reality. |
| `operational_state_check` | Ephemeral read-only comparison of allowlisted package/Git facts with optional claimed and desired state; reports evidence-backed drift/conflict without applying changes. |
| `brain_setup` | Set up BrainOS in the open project from chat. Previews the folder and exact file plan, then writes only after the user confirms (single-use preview token). Never overwrites existing instruction files. Local stdio server only. |
| `pattern_detect` | Analyze patterns across all entities |
| `memory_check` | Audit memory quality — flags stale data, contradictions, noise |
| `memory_commit` | End-of-session commit — save all state changes |
| `semantic_recall` | Search memory by meaning using natural language |
| `audit_log` | Read the full mutation history — what changed, when, by whom |
| `wrap_check` | Detect whether meaningful state changes have accumulated since the last wrap |
| `wrap_prepare` | Start an automatic wrap of one project for this session; returns the `prepare_id` that `wrap_auto` needs. Local only. |
| `wrap_auto` | Apply a prepared automatic wrap (needs `wrap_prepare` first; fixed fields only): saves routine fields as one batch with Undo and holds bigger changes for the user's yes. Local only. |
| `wrap_undo` | Undo one automatic wrap by `batch_id`, all or nothing, for 30 days; refused if a saved field was edited since. Local only. |
| `wrap_close` | Record that this session's work was saved through the reviewed wrap, so the next session doesn't report it as ended without a save. Local only. |
| `wrap_skip_unread` | Close the sessions of a project BrainOS can't read, with nothing saved from them. Local only. |
| `staged_list` | List the items BrainOS is holding for the user's decision in one project. Read-only. Local only. |
| `staged_answer` | Pass the user's yes, no or edited text for one held item; yes records it through the normal path. Local only. |
| `session_bootstrap` | Return the BrainOS start record for the folder the session works in (next step, blockers, decisions, unfinished items, repo compared with the record). Local only. |
| `rule_set` | Propose that a decision becomes a standing rule (or stops being one). It only stages; the user confirms with `npx brain-os rules`. Local only. |
| `rules_read` | List the delivered standing rules, or one decision in full. Read-only. Local only. |
| `plan_set` | Set an ordered plan for an entity — step 1 becomes active next_move |
| `plan_advance` | Complete or skip a step (requires evidence/reason) — auto-promotes next |
| `plan_add` | Add steps to an existing plan |
| `plan_read` | View plan progress and current step |
| `risk_assess` | Classify risky actions before execution, including public-release and destructive-operation risks |
| `action_guard` | Apply built-in guard templates to common high-risk actions before proceeding |

## Slash commands

`brain-os init` installs slash commands into `.claude/commands/` so the agent has a clear vocabulary for working with operational state. Each command installs as `/brain:*`; `/brain` is the namespace root. Other tools have no slash commands: there you type the bare word (`focus`, `decide`, …) and the agent instructions map it.

It also installs:

- **`BRAIN_OS_PROTOCOL.md`** at `.claude/brain-os/PROTOCOL.md` (project) and `~/.claude/brain-os/PROTOCOL.md` (user; written by `npx brain-os init`, or by `brain_setup` only with `include_user_protocol=true`). The protocol governs tool routing: when an agent runs a BrainOS slash command, it reads the protocol first, then calls `entity_read`/`plan_read`/`focus_get`/etc. as primary. Pulse files become fallback only.
- **`brain-os-mode` subagent** at `.claude/agents/brain-os-mode.md`. When the main agent delegates BrainOS work to a subagent (e.g. Claude Code's Task tool), it picks up under the same protocol — no risk of subagents falling back to generic file search.
- **Optional routing-guard hook** at `templates/hooks/brain-os-routing-guard.py`. Opt-in PreToolUse hook that warns if pulse files are read while a `.brain/` workspace exists. Install instructions are printed by `brain-os init`.

| Command | What it does |
|---------|-------------|
| `/brain` | Project scanner: overview of all entities, freshness, decisions, alerts |
| `/brain:start` | Start a work session: where the project is heading, what needs your decision, one place to start |
| `/brain:queue` | What's coming up: plan steps, backlog and decisions due for review |
| `/brain:reconcile` | Walk decisions due for review one by one; nothing changes without your yes |
| `/brain:focus` | "What should I work on today, and why?" with evidence |
| `/brain:decide` | Capture a strategic decision (with conflict check before logging) |
| `/brain:strategy` | Strategic thinking partner: think a decision through before building |
| `/brain:wrap` | Session wrap: update entity state, capture decisions, detect momentum shifts |
| `/brain:patterns` | Detect patterns across entities: recurring blockers, avoidance, themes |
| `/brain:retro` | Weekly or monthly retrospective: what shipped, what stalled, what's hidden |
| `/brain:graph` | Show how entities connect, leverage opportunities, shared decisions |

### Idempotent install

Re-running `init` is safe and repair-aware: existing BrainOS commands are preserved, and any missing one is installed. If a command path is taken by another tool, that path is skipped and reported — your file is never overwritten. You can install BrainOS into a project that already has its own `decide` or `focus` commands and the namespaced `/brain:*` forms will still land.

## How it works

BrainOS stores everything as local JSON files in a `.brain/` directory:

```
.brain/
  entities/     — one file per tracked entity
  decisions/    — decision log
  patterns/     — detected patterns
  config.json   — workspace settings
```

No cloud. No database. No account. Your data stays on your computer.

## Usage counting

> BrainOS notice: BrainOS counts how many installs are in use. On each day it is used, it sends a random installation ID, the BrainOS version and the date. That's all. Usage counting never reads your content or your files, and never sends anything you save, ask or work on. The ID is not linked to your name, email or account. Our hosting provider, Cloudflare, processes your internet address to deliver the message; we do not save it. Turn it off anytime: run npx brain-os telemetry off or set DO_NOT_TRACK=1.

```bash
npx brain-os telemetry status   # on or off, and why
npx brain-os telemetry off      # turn it off and delete the random ID
npx brain-os telemetry on       # turn it back on
```

The first message is sent on the day the notice first appears, right after that tool result or command; to send none at all, set `DO_NOT_TRACK=1` or run `npx brain-os telemetry off` before the first use.

An editor may start BrainOS without your shell variables; the saved setting is what counts. When BrainOS sees `DO_NOT_TRACK=1` (a server start, a tool call or any `brain-os` command), it saves the off setting.

## Why no UI?

The interface is the agent. BrainOS is read and written through MCP tool calls — `/brain`, `/brain:focus`, `/brain:decide`, `decision_check`, etc. — surfaced inline by whichever client you use (Claude Code, Cursor, etc.). There's no separate dashboard to keep open, no second tab to context-switch into, no UI state that can drift from the underlying files.

This is a design choice, not a missing feature. BrainOS state lives at the same level as your code; the agent is already there, already in the conversation, already the right surface to ask "what's the priority right now?" Adding a human dashboard would split attention between two interfaces for the same data.

If you want a visual at-a-glance view, `.brain/` is plain JSON — render it however you want. The public MCP server stays agent-native by design.

## Teams & sync

BrainOS is single-user by design today. But because `.brain/` is just local JSON files, teams can share a brain through any synced filesystem — no product changes needed:

| Approach | Pros | Cons |
|----------|------|------|
| **Git** — commit `.brain/` to the repo. Setup adds `.brain/.gitignore` so a new store stays on your computer; to share it, delete that file, commit `.brain/`, and run `npx brain-os setup` again (it then keeps only your own `config.json` and `seed/` out of Git) | Diff/merge tools, version history, intentional sync points | Manual `git pull`; merge conflicts on simultaneous edits |
| **Dropbox / Drive shared folder** | Real-time-ish, no manual steps | Concurrent writes can create conflict files; `embeddings.json` rewrites often |
| **NFS / SMB / S3 mount** | Truly real-time | Requires infrastructure setup |

This works without any built-in sync because **every BrainOS tool call reads fresh from disk** — there's no in-memory cache to invalidate. Whatever your filesystem syncs, the next tool call sees. Same applies cross-tool: log a decision from Claude Code on Monday, open Cursor on Tuesday — same brain, both agents.

Native encrypted team sync with proper merge semantics is on the roadmap. The local-first foundation today is what makes that federation additive, not a retrofit.

## Auto-loaded status

When an MCP client connects, BrainOS exposes a `brain://status` resource with an operational overview — active entities, alerts, top priority, and recent decisions. The agent starts every session with context, not amnesia.

## Testing

BrainOS ships a smoke test suite at [`tests/smoke.mjs`](./tests/smoke.mjs), wired to `npm test` and run on every push by [`.github/workflows/audit.yml`](./.github/workflows/audit.yml). Run locally:

```bash
npm test
```

Current coverage (regression + happy-path):

- `decision_log` — type-collision no-supersede, explicit `supersedes` works, cross-entity supersession rejected
- `decision_check` — keyword-only flag stays caution without embeddings (no false STOPs), asymmetric semantic comparison (rejected vs chosen facet)
- `decision_refresh` — clears dangling `superseded_by` when status transitions away from `superseded`
- `plan_advance` — no over-promotion when an active step already exists
- `entity_update` — apply diff and record changes, create missing entity, `mode_reason` required when parking, status-only updates apply, guarded ranking skips are visible
- `semantic_recall` — throws `EmbeddingsNotConfiguredError` (not generic Error) when `BRAIN_EMBEDDINGS` is unset
- Store resolution — fails closed in a storeless cwd instead of silently creating an empty `.brain/`

Known gaps (no direct coverage yet): `focus_get` scoring, `pattern_detect` heuristics, `memory_*`, `plan_set/add/read`, and the `brain://status` resource. Expanding the suite is on the roadmap.

If you hit a bug, please open an issue with the tool, input, and output — that's the fastest path to a fix.

## Community

- **Discord:** [discord.gg/MjAHMNJhcs](https://discord.gg/MjAHMNJhcs) — questions, feedback, what broke for you, what you're shipping with BrainOS
- **Site:** [brainos-hq.com](https://brainos-hq.com)
- **Issues:** [github.com/brainOS-HQ/brain-os/issues](https://github.com/brainOS-HQ/brain-os/issues)

## License

MIT
