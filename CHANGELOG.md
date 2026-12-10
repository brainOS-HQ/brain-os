# Changelog

All notable changes to BrainOS are documented here. This project uses [semantic versioning](https://semver.org/).

## [0.12.0] — 2026-12-10

> New coding sessions start with what was decided, what's unfinished and what's next. One command sets BrainOS up for Claude Code and Cursor and installs its hooks for Codex; Codex also needs the server added once (see Known limits).

### Added

- **`npx brain-os setup`.** Sets up BrainOS for Claude Code and Cursor in one step, and installs BrainOS's hooks for Codex (Codex also needs the server added once, see Known limits). It shows every change before making it, changes nothing until you say yes, and is safe to run again. `--dry-run` shows the plan, `--check` checks it, `--undo` reverses the last run, and `--remove` takes BrainOS out of the project (your `.brain` records are kept). `--remove --everywhere` turns BrainOS's hooks off on this computer; `--reinstall-hooks <tool>` turns them back on.
- **A start note in every new session.** In a set-up project, each new session in Claude Code, Codex or Cursor starts with what was decided, what's unfinished, what comes next and how the repository compares with the record. Proposed decisions are shown apart, marked as not decided.
- **`start`.** Type `start` (or `/brain:start` in Claude Code) for a one-screen report: where the project is heading, what needs your decision, what the agent can do meanwhile, and one place to start. The same report is wired up for Codex and Cursor by the instruction lines setup writes, and for Windsurf, Copilot and Zed by the instruction files `npx brain-os init` writes. Each needs the BrainOS server connected (in Codex you add it yourself, see Known limits). It hasn't been tested end to end in those five tools.
- **The project is recognised.** After a one-time `brain-os link` (setup does it for you), a session started in that folder is matched to its BrainOS project and checked against the repository it was linked to. If the match is unclear, you get nothing rather than the wrong project. In a linked folder, reads cover that project unless you name another one or ask for all.
- **Automatic saves with Undo.** When a session is about to compact or ends without a wrap, BrainOS saves the routine parts (next step, progress, new open items) as one batch you can undo for 30 days. Anything bigger (status, blockers, decisions, plan moves) is held as a question for your yes and stays until you answer it. New tools: `wrap_prepare`, `wrap_undo`, `wrap_close`, `staged_list`, `staged_answer`, `wrap_skip_unread`.
- **Undo keeps your questions.** Undoing an automatic save puts the project back as it was and keeps the questions that save held for you; the undo answer says how many still wait.
- **Progress survives a crash.** With local message copies on (setup asks once), your own messages are kept on your computer during a session, with checkpoints at commits and turn ends. After a crash, the next session shows what was saved and what may be missing.
- **Claude Code sessions are read for you.** After a Claude Code session, BrainOS asks Claude Code itself, run in the background with no tools, to list what was decided and what is still open, and saves it the same way (routine parts with Undo, the rest held for your yes). It uses your own Claude Code, at most 20 short runs a day per project by default. The session text is never stored.
- **Your decisions, in your words.** When you state a decision in a Claude Code session, BrainOS checks your exact words against that session's own record and saves it at once, with your reason and the options you turned down, and a receipt with Undo. If it can't confirm the words are yours, it holds the decision for your yes and says why.
- **Decision lookup without an embeddings key.** Asked about one project, `semantic_recall` finds that project's decisions by their words when no OpenAI key is set, and `decision_check` also lists up to 3 related decisions.
- **Update notices.** Once a day BrainOS checks npm for a newer version. If there is one, the next start note shows one line with the one command to run: `npx brain-os@latest setup` in the project folder, then restart your AI tool. BrainOS never downloads or installs anything by itself. `npx brain-os setup --check` shows the running version.
- **Usage counting.** On each day BrainOS is used, it sends one small message so we know how many installs are in use. The first tool result after upgrading, and the terminal output of `init`, `setup` and `link`, show this notice:

  > BrainOS notice: BrainOS counts how many installs are in use. On each day it is used, it sends a random installation ID, the BrainOS version and the date. That's all. Usage counting never reads your content or your files, and never sends anything you save, ask or work on. The ID is not linked to your name, email or account. Our hosting provider, Cloudflare, processes your internet address to deliver the message; we do not save it. Turn it off anytime: run npx brain-os telemetry off or set DO_NOT_TRACK=1.

  The message is a `POST` to `https://app.brainos-hq.com/usage/ping` with exactly `{"install_id", "version", "date"}`. The random ID lives in `~/.config/brain-os/usage.json`. It is never sent from CI, a development checkout, a package marked private or a prerelease version, and never by `npm install`. It runs after the tool result is returned, tries once with a 2 second timeout, and never slows or breaks a tool call.
- **`npx brain-os telemetry off | on | status`.** `off` saves the off setting and deletes the random ID. `DO_NOT_TRACK=1` seen by a server start, a tool call or any `brain-os` command saves the same setting, so an editor that starts BrainOS without your shell variables stays off too.
- **Standing rules.** An agent can propose that one of your decisions becomes a standing rule; you confirm each one yourself with `npx brain-os rules` in a terminal. Confirmed rules reach your AI tool at the start of every new session and again after the conversation is compacted: in Claude Code, Codex and Cursor through the start note once `npx brain-os setup` is done (Codex after you approve its hooks; Cursor with your first message), and in other tools when the agent loads the BrainOS start record, for example when you type `start`.
- **`/brain:strategy`** now installs with the other commands (it was listed before but never shipped).
- **Cursor:** setup adds BrainOS to the project's `.cursor/mcp.json` (Cursor asks you to approve it once). Its start rule has its own file, `.cursor/rules/brain-os-start.mdc`, so it never clashes with `brain-os init`'s `.cursor/rules/brain-os.mdc`.

### Changed

- **Updating:** for an install made by setup, the update command is now `npx brain-os@latest setup`, run in the project folder. The old line named `npx brain-os@latest serve`, which doesn't update a setup install. Installs started with plain `npx brain-os serve` keep the serve command.
- **The version check** runs at most once a day, gives up after 2 seconds, and is off when `DO_NOT_TRACK` is set or in CI.
- **`wrap_auto` now needs `wrap_prepare` first** and takes a fixed set of fields (any other field rejects the call). Older automatic-wrap records are still shown by `/brain:wrap` and `start`.
- **Commands are named `/brain:*` everywhere** in the instructions BrainOS writes (`/brain:focus`, `/brain:wrap`, …). The README no longer mentions bare `/focus`-style aliases, which were never installed.
- **Instruction files BrainOS wrote earlier and you never edited are refreshed** by `init`; a file you edited is never touched.

### Removed

- The opt-in PreCompact and SessionEnd Python hook templates. `npx brain-os setup` now installs BrainOS's own hooks for Claude Code, Codex and Cursor.

### Security and privacy

- **Setup never writes into a Git folder,** and never through a link that leads out of the project. Your own files stay out of Git through small `.gitignore` files inside `.brain/` and `.claude/`.
- **The BrainOS entry in `.mcp.json` and `.cursor/mcp.json` is the same on every computer and holds no personal data,** so it is safe to commit. It starts BrainOS only in a folder you set up, and only with that folder's own `.brain`.
- **Setup also writes in your home folder:** program files and settings in `~/.config/brain-os/`, and BrainOS's hook entries in `~/.claude/settings.json`, `~/.codex/hooks.json` and `~/.cursor/hooks.json`. The plan lists each one before you say yes. `--remove` keeps the shared entries while another project still uses them, and always leaves BrainOS's Claude Code entries in `~/.claude/settings.json` (they do nothing in a folder that isn't set up); `--remove --everywhere` turns the hooks off on this computer.
- Local message copies never leave your computer; they're deleted after a successful save, or after 7 days.

### Fixed

- The server reports its real version, and the update line appears only for a newer release.

### Known limits

- **Codex and Cursor: your decisions wait for your yes.** BrainOS reads finished Claude Code sessions on its own. It doesn't read Codex or Cursor sessions, so a decision you state in Codex or Cursor is recorded only after you confirm it (in Codex, once you've added the BrainOS server, see the next point). The BrainOS record your AI tool reads there, and `npx brain-os setup --check`, say so.
- **Codex: add the server yourself.** `npx brain-os setup` installs BrainOS's hooks for Codex: the start note, local message copies and the save after a session ends without a wrap. It does not connect the BrainOS server to Codex. Until you add it once (`codex mcp add brain-os -- npx -y brain-os serve`), `start`, the save after compaction and holding a decision for your yes don't work in Codex. Setup's last lines say Codex is ready once you approve its hooks, and `npx brain-os setup --check` can say Codex is working: both mean the hooks, not the server.
- **Questions you already answered.** When an agent checks a plan with `decision_check`, BrainOS flags a conflict with a decision you made, but it doesn't check an agent's questions to you against those decisions, so an agent may still ask something you settled before.
- **One project per window.** After `npx brain-os setup`, if your editor opens several folders in one window and they aren't all the same BrainOS project, BrainOS doesn't start in that window.
- **Each project updates on its own; the hooks move together.** BrainOS's hooks (the start note, checkpoints and automatic saves in Claude Code, Codex and Cursor) are shared by every project on this computer, so the first project where you run `npx brain-os@latest setup` moves them all to the new version. Each other project's BrainOS server keeps the version it was set up with until you run `npx brain-os@latest setup` there too, and the start note there no longer shows the update line, because the hooks already run the new version.
- With more than one project set up on this computer, `npx brain-os setup --undo` after an update takes this folder's BrainOS back to the previous version, but the shared hooks stay on the newer version, because other projects use them too.
- **Reading Claude Code sessions uses your own Claude Code,** at most 20 short background runs a day per project by default. Set `extractDailyCalls` in `.brain/config.json` to change it.

### Tested so far

- **Claude Code:** measured on this exact package on 10 Dec 2026, in Linux containers with Claude Code 2.1.325 and the model claude-sonnet-5-5: one small test project, 6 tasks, 5 new sessions per task, in 4 setups (30 sessions each). Sessions that got their task right, by the automatic scorer: BrainOS 0.12.0 29 of 30; hand-kept notes files in the repository and no BrainOS 25 of 30; BrainOS 0.11.2 22 of 30; no notes files and no BrainOS (only the code and a short CLAUDE.md) 17 of 30. Against the hand-kept notes, 0.12.0 was level on four of the five tasks the repository can answer (5 of 5 each) and ahead on the task about a decision saved in BrainOS and written nowhere in the repository (5 of 5 against 0 of 5). On the fifth repository task, noticing that a recorded next step was already done, the scorer counted 4 of 5 for 0.12.0 and 5 of 5 for the notes; a full read of those answers, done by a separate AI reviewer with one standard for every setup, counts 5 of 5 for both. A small test: one project, one model, Claude Code only.
- **macOS:** the automated tests run here. Setup uses the system shell (`/bin/sh`).
- **Linux:** the automated tests run on Linux (Ubuntu, Node 20 and 22), and the Claude Code test above, setup included, ran in Linux containers. Codex and Cursor haven't been tried on Linux.
- **Windows:** `npx brain-os setup` doesn't support Windows.
- **Codex:** not tested end to end in this release. Only setup was checked: the plan and files it writes for Codex, and that the connect command (`codex mcp add brain-os -- npx -y brain-os serve`, codex-cli 0.144.1) adds the BrainOS server to Codex's settings. The start note, the saves and `start` haven't been tried in a real Codex session yet.
- **Cursor:** not tested end to end in this release. Only setup's Cursor part was checked with the Cursor command-line agent: it finds the BrainOS server and asks you to approve it. The start note, the saves and `start` haven't been tried in a real Cursor session yet.

### Edge cases

- **Two windows on one project:** typing `start` in one window can call that window's own session "your last session" when the other window sent the newest message.
- **Tools that don't say which folders are open:** when such a tool runs BrainOS from your home folder or `/`, messages kept from a session that ended without a final save can show in any linked project you start in.
- **Windows line endings:** an instruction file an earlier BrainOS wrote with Windows line endings isn't refreshed by `init`. Delete it and run `npx brain-os init` again. A file you edited is never touched.

## [0.11.2] — 2026-11-17

> Data-safety fixes for the local store. No new features.

### Fixed

- **A damaged store file is no longer wiped by the next write.** Before, a truncated or merge-conflicted `decisions.json`, or a truncated entity file, read as empty, and the next `decision_log` or `entity_update` replaced it, losing everything in it. Now any file that exists but can't be read or parsed (including one that contains only `null`) stops the write with a `brain_store_unreadable` error, and the file keeps its bytes so it can be repaired or restored from `.brain/backups`. A missing file still reads as empty, so new stores work as before.
- **A store folder that can't be listed is no longer treated as empty.** A `decisions` folder that could be written but not listed (for example after a permissions change) read as having no decisions, and `decision_log` replaced the existing ones. It now stops with the same error. A missing folder still lists as empty.
- **`decision_log` with `supersedes` now saves the change.** The tool reported the old decision as superseded but saved it unchanged, so it stayed active and kept showing in `decision_check` and `entity_read`. The old decision is now saved as `superseded`, pointing to the new one. Superseding another project's decision is still refused.

## [0.11.1] — 2026-11-13

> Security hardening for the risk guard and the Git-reading tools. No new features.

### Security

- **`risk_assess` / `action_guard` no longer answer "low" and "allow" for actions they do not recognise.** An action no rule matches now returns `risk_level: "not_assessed"` (with `reversibility: "unknown"` and no forced confirmation), and `action_guard` returns `decision: "not_assessed"`, which states that it is not approval. Before, `rm -f`, `git clean -fdx`, `git checkout -- .`, `git branch -D`, `DELETE FROM`, `drop database`, `kubectl delete` and `terraform destroy` all came back as allowed.
- The destructive rules are wider:
  - `rm` followed by anything: flags with no target (`run rm -rf`), a target, or a target after `--`; also `xargs rm`, `find ... -delete`, `unlink`, `shred`, `rmdir` and `dd of=`.
  - Git: `git clean` (not `-n` / `--dry-run`), `git checkout -- <path>`, `git checkout <ref> -- <path>`, `git checkout .`, `git checkout -f`, `git switch -f` / `--discard-changes`, `git restore` (not `--staged` on its own), `git branch -D`, `git stash drop` / `clear`.
  - Data stores and infrastructure: `DELETE FROM`, `DROP TABLE` / `DATABASE` / `SCHEMA` / `COLUMN` / `INDEX` / `VIEW`, `TRUNCATE`, `FLUSHALL` / `FLUSHDB`, `kubectl delete`, `helm uninstall`, `docker ... prune`, destroy, wipe / erase / purge.
  - Plain language: deleting or removing files, branches or stored data (when that is the thing being deleted or emptied, not an edit inside a file), and overwrite.
  - Sending data with `curl`, `wget`, `scp` and similar tools is flagged. A credential word (key, token, secret, `.pem`, ...) counts only when the command sends data or uses a copy tool (`scp`, `sftp`, `rsync`, `nc`, `ftp`); a plain download whose URL contains such a word is not flagged.
- `project_evidence_scan` and `operational_state_check` are harder to abuse through the scanned folder's own Git config. A folder that was unpacked or shared (not cloned) could previously make a read-only scan run a program. Now blocked: `core.fsmonitor`, hooks, the signature-verification program, content filters from `.git/config` or `.git/config.worktree`, and fetching from a partial-clone (promisor) remote (`GIT_NO_LAZY_FETCH=1`; on Git older than 2.45 such a folder gets no Git commands from either tool, and the skip is listed in `warnings`). **This reduces the risk; it does not close it.** The protection is a list of blocked settings, and two more ways through were found after the first version of this fix. Do not point these tools at a folder you do not trust; the descriptions of `project_evidence_scan`, `operational_state_check` and `decision_review`, and `SECURITY.md`, now say that `root_path` must be a trusted folder.
- `project_evidence_scan` no longer follows symbolic links and reads at most 1 MB per state file. Skipped links are listed in `warnings`.
- CI workflows run with a read-only token (`permissions: contents: read`).
- Lockfile refreshed and override floors raised for moderate advisories in the MCP SDK's unused HTTP transport: `hono` 4.13.16+ and `@hono/node-server` 2.1.6+. `npm audit`: 0 vulnerabilities.
- `SECURITY.md` lists 0.11.x as the active line, says where to report BrainOS Cloud issues, and states the two outbound network calls the server makes.

### Changed

- **Callers that gate on `allow` must handle a new answer.** For an action no rule matches, `risk_assess` no longer returns `risk_level: "low"` and `action_guard` no longer returns `decision: "allow"`. They return `risk_level: "not_assessed"` (with `reversibility: "unknown"`, `requires_confirmation: false`) and `decision: "not_assessed"`. That answer is neither approval nor a request to confirm: a caller that proceeded only on `allow` will now stop on these actions unless it handles `not_assessed`.
- `project_evidence_scan`: `dirty_files` no longer lists dirty submodules (`git status` runs with `--ignore-submodules=all`), and is empty with a warning when the folder's content filters cannot be switched off safely. Git calls use `--no-optional-locks`, so a scan no longer refreshes the scanned folder's index.

### Tests

- 16 new regressions, 92 in total: Git config isolation (fsmonitor, content filters, worktree config, promisor remotes, the older-Git skip in both tools), symlink and size limits in the evidence scan, the guard's "not assessed" answer, the destructive rules and their exceptions (dry runs, unstaging, downloads), workflow permissions, the trusted-folder statement, and `SECURITY.md` staying on the current version.

## [0.11.0] — 2026-10-31

> Terminal-free project setup after connecting the server. One-click install (editor install buttons, registry listing) is separate, later work.

### Added

- **`brain_setup`**: an MCP tool that sets up Brain OS in the open project from chat. Ask the agent "Set up Brain OS in this project". It shows the folder and the exact files it would create, refresh, or keep, and writes only after you confirm. The store works right away, with no server restart. It is registered only by the local stdio server.
- **Relocated instructions for projects with their own `AGENTS.md`.** Brain OS rules are written to `.claude/brain-os/AGENTS.md`, generated pointer files link there, and setup lists any of your instruction files that need a one-line Brain OS pointer. This also applies to `npx brain-os init`.
- The "No Brain OS store found" error now mentions `brain_setup`, so agents can offer setup on their own.

### Security

- `brain_setup` writes only with a single-use preview token issued by the server. The token expires after 15 minutes and is bound to the folder, the options, and the file plan. Any change, or a server restart, forces a new preview and writes nothing.
- Every planned write is checked against real paths: a symlinked project folder or `.claude/` directory cannot redirect writes outside the project. The home folder, the filesystem root, and folders outside the open workspace are refused.
- `brain_setup` writes nothing outside the project unless `include_user_protocol=true`.
- Raised override floors to fix the advisories reported against the MCP SDK's dependency tree: `zod` 4.6.6+ and `body-parser` 2.4.0+ (high); `@hono/node-server` 2.1.3+, `fast-uri` 3.1.9+, `ip-address` 10.7.4+, and `qs` 6.16.1+ (moderate). `npm audit`: 0 vulnerabilities.

### Tests

- 13 new `brain_setup` regressions, 76 in total. They cover the preview and token flow (forged, reused, stale, and changed-plan tokens), symlink escapes, refused targets, relocated instructions, and preserved user files.
- Verified with real agents: Claude Code, and Cursor (Grok 4.6) in a project with its own `AGENTS.md` / `CLAUDE.md`. VS Code Copilot is untested.

## [0.10.0] — 2026-10-01

> Verified Operational State (read-only) plus public-action risk hardening. No private reconciliation, Vault, governor, cloud implementation, or automatic state mutation is included.

### Added

- **`operational_state_check`** — an ephemeral, read-only MCP tool that observes a closed canary set (`package.name`, `package.version`, Git branch, and Git HEAD), compares it with optional claimed and desired state, and reports verified, drift, stale, conflict, or unavailable results with evidence pointers. Decision context remains visibly classified as human judgment.
- **`brain-os reconcile --check [path]`** — CLI access to the same allowlisted verifier. It prints JSON to stdout and writes no repository or Brain OS state.
- Boundary tests for package-file symlink escapes, bounded inputs, repeated deterministic checks, and zero persistent writes.

### Security

- Hardened `risk_assess` so a declared public destination or clear natural-language branch, commit, tag, repository, remote, or GitHub push cannot bypass the confirmation gate merely because the caller omitted the literal `git push` command.
- Preserved the `0.9.2` dependency baseline: Node.js 20+, the patched MCP SDK and overrides, no default embedding provider, and local embeddings disabled while their former provider retains unresolved High-severity advisories.
- Refreshed the exact lockfile to patched `fast-uri@3.1.8`, `hono@4.13.11`, `ip-address@10.7.2`, and `qs@6.16.0` resolutions after new advisories appeared; the candidate dependency graph audits clean.

### Tests

- Added regressions proving both natural-language branch pushes and literal `git push` commands remain confirmation-gated.
- Added read-only operational-state coverage for verification, drift, stale claims, conflicting claims, unavailable sources, judgment separation, deterministic repeated checks, symlink containment, and no-write behavior.

## [0.9.2] — 2026-08-05

> Security maintenance release. No new product features.

### Security

- Removed `@huggingface/transformers` from package metadata and temporarily disabled `BRAIN_EMBEDDINGS=local`. The provider's current dependency tree includes unresolved High-severity advisories through native ONNX/Sharp dependencies; local mode now fails closed with a clear explanation instead of recommending an unsafe installation.
- Kept OpenAI embeddings as an explicit optional peer. Keyword recall and all non-semantic Brain OS tools continue to work without an embeddings provider.
- Reduced the default dependency installation and refreshed the MCP SDK, lockfile, and security overrides so default and packed-consumer installs do not inherit the removed native dependency tree.
- Hardened `project_evidence_scan` Git subprocesses by stripping inherited `GIT_*` routing and configuration variables before repository inspection, preventing ambient Git state from redirecting fixture or scan operations.

### Compatibility

- Node.js 20 or newer is now required. Under Node 18, the MCP SDK dependency range resolves an older `@hono/node-server` release affected by `GHSA-frvp-7c67-39w9`; the patched adapter requires Node 20.
- Users who previously selected `BRAIN_EMBEDDINGS=local` must temporarily use keyword recall or install the optional OpenAI provider until an audited local backend is available.

### Tests

- Added regressions for the reduced default dependency set, unavailable local-provider behavior, optional OpenAI setup errors, and complete `GIT_*` environment isolation.

## [0.9.1] — 2026-07-06

> Patch release: maintenance fixes only. No new private/cloud dogfooding features.

### Fixed

- `entity_update` no longer silently drops a status update just because the new status text is shorter than the old one. Different status values now apply; genuinely identical values remain no-ops.
- Guarded ranking downgrades (`mode`, `momentum`, `priority`, `type`) are now reported as kept/ignored instead of silently returning success with no signal.
- Store resolution now fails closed when no `.brain/` store can be found and `BRAIN_DIR` is not set. The server no longer silently creates an empty `.brain/` in an arbitrary launch directory; the error points users to `BRAIN_DIR`, starting from a Brain OS workspace, or `npx brain-os init`.

### Tests

- Added regression coverage for the status-only update, visible ranking downgrade, and storeless-cwd fail-closed behavior.

## [0.9.0] — 2026-06-07

> Minor release: **auto-wrap.** Brain OS now catches session state before it's lost — to context compaction or a closed terminal — instead of relying on you to remember to run `/wrap`. Plus alias-exclusivity enforcement and two new pipeline commands.

### Added

- **`wrap_check`** — read-only detection. Counts state-changing work accumulated since the last wrap (from the audit trail), grouped by tool and project, and returns `recommend_wrap`. Tier 1 of auto-wrap: an agent calls it when you signal you're stopping, or periodically in a long session, to offer a wrap before context is lost.
- **`wrap_auto`** — a non-interactive wrap for when you're not there to review. Applies **low-risk** fields (`next_move`, `open_questions`, `evidence_of_progress`) immediately, and **stages high-risk** changes (`status`, `mode`, `blocked`, decisions) as an unconfirmed record for `/start` to surface and you to confirm. Always logs a `session_wrapped` marker. Provenance model: nothing machine-made enters trusted state unseen, and nothing is lost.
- **SessionEnd hook** (`templates/hooks/brain-os-sessionend.py`) — opt-in. Saves a checkpoint when a session ends without a wrap (closed terminal, `/clear`) — the companion to the existing PreCompact hook. Self-contained (won't affect the precompact hook) and gated to skip empty sessions.
- **`/brain:start`** — session-start brief. Reconciles unconfirmed auto-wraps and checkpoints first, then surfaces what accumulated, what's blocking, and one concrete first action.
- **`/brain:queue`** — pipeline view: active step, blockers, overdue decisions, next moves across projects, and the release queue.
- **Alias exclusivity enforcement** — `entity_update` now rejects an alias already claimed by a different entity at write time, preventing cross-entity contamination.

### Changed

- **`/wrap`** now reconciles auto-wrap records (not just raw checkpoints) and documents auto-mode (`wrap_check` → `wrap_auto`) with per-client behavior: the full safety net on clients that lose context (compaction, terminal close), detect-and-suggest only on clients with a persistent session.

### Fixed

- `memory_commit` and `context_resolve` edge-case fixes surfaced during dogfooding.

### Tests

- 51 smoke tests (up from 49). New coverage: `wrap_check` unwrapped-count + boundary reset after a wrap marker; `wrap_auto` provenance (low-risk applied to the entity, high-risk staged as unconfirmed).

## [0.8.0] — 2026-06-04

> Minor release: **assumption-aware review triggers.** Brain OS now connects changed project evidence to decision assumptions — `/reconcile` surfaces scan-triggered invalidations as reopening signals, not violations. Plus proactive guard improvements, follow-through accountability, and the `/scorecard` weekly health check.

### Added

- **`decision_review` v2: scan-based invalidation** — pass `root_path` to run `project_evidence_scan` against the repo and auto-match each decision's `invalidate_if` conditions. Matched decisions move to the `changed` bucket with `triggered_invalidate_if` citing the exact scan evidence that fired. Keyword-based match — verify before applying.
- **`follow_through_alerts` on `focus_get`** — surfaces active entities that stated a `next_move` but haven't logged any update in 7+ days. First-class accountability signal, same tier as blockers.
- **`/scorecard`** — new weekly health check command. Scores Brain OS state out of 100 across six dimensions: memory hygiene, reasoning quality, reliability, actionability, onboarding, and self-propulsion.
- **`scripts/backfill-atlas-embeddings.mjs`** — one-off utility to re-embed decisions under a new provider without losing prior state.

### Changed

- **`decision_check`: conflict escalation for semantic-only hits** — a semantic-only rejected-facet hit now promotes to `conflict` when it clearly dominates the chosen-facet match (margin ≥ 0.08). Provider-agnostic relative comparison — works correctly at both local (MiniLM, caps ~0.49) and OpenAI embedding scales.
- **`/reconcile`** updated to supply `root_path` when available and surface scan-triggered items with matched evidence lines.
- **`wrap.md`**: Step 6b added — review debt check per entity before session close.

### Fixed

- **`decision_log`: rejects placeholder `proof_action`** — values like "Review in next session", "TBD", "Revisit" are now rejected at log time with a clear error. Placeholder proofs create review debt without testable outcomes.
- **`memory_check`: scope leak fixed** — scoped calls (`entity_id` provided) no longer bleed `overdue_reviews` from other entities.

### Tests

- 49 smoke tests (up from 39). New coverage: `memory_check` scope isolation, `decision_check` escalation contract, stub detection with legacy-data write pattern.

## [0.7.0] — 2026-06-01

> Minor release: **smarter decision review.** Decisions now carry the premises behind them and the conditions that should reopen them — so the system can reason about *when* a past decision is still valid, not just *that* it was made. Plus `/reconcile`, the user-facing loop that clears the review backlog.

### Added

- **`assumptions` + `invalidate_if` on decisions** — `decision_log` now captures the premises that make a decision true (`assumptions`) and the condition-based triggers that should reopen it (`invalidate_if`). This is a second review axis alongside `review_date`: a *time* trigger says "revisit on this date," a *condition* trigger says "revisit when this becomes true." Both fields are optional and backward-compatible.
- **`review_triggered` in `decision_check`** — a proposed action that matches a decision's `invalidate_if` condition is the opposite of a conflict: the decision named that situation as a reason to reopen it. `decision_check` now returns a `review_triggered` list (keyword + semantic, via a new `invalidate` embedding facet) carrying the decision, its assumptions, and the matched condition. A decision flagged as *both* a conflict and a review trigger is the revisit it anticipated — surfaced as a decision review, not a blind violation.
- **`/reconcile`** — the user-facing loop on top of `decision_review`. Walks the decisions due for review and, for each, decides together: reaffirm / update / archive / supersede. Plain language by default; `--details` (aliases `--debug`, `--system`) adds a system-detail block per item. Read-only until the user confirms each call (dec-051).
- **`review_debt` on `focus_get`** — `focus_get` now returns a one-line review-debt summary (`{ count, hint }`) that points at `/reconcile`, so every client can surface "N decisions due for review → run /reconcile" without re-counting.

### Changed

- **`decision_review`** surfaces each item's `assumptions` and `invalidate_if`, and notes when conditions should be tested — turning a timestamped "no" into a testable frame the reviewer can act on.
- **Output convention** (AGENTS.md): decision-review surfaces stay plain-language by default; the structured system-detail block renders only on request. Documented as a `/reconcile`-scoped convention, not a product-wide style shift.

### Fixed

- `src/index.ts` version constant drifted to `0.6.0` during the `0.6.1` bump (which was version-only, no CHANGELOG entry); realigned to the package version.

## [0.6.1] — 2026-06-01

> Version-only release (package metadata). No functional changes.

## [0.6.0] — 2026-05-31

> Minor release: **context-aware focus.** The first version where Brain OS doesn't just store state — it routes context, scans repo evidence, and clears review debt.

### Added

- **`context_resolve`** — deterministic, confidence-scored context router. Resolves which entity the current work belongs to from explicit mention / alias / files / lexical signals; confidence is derived from which signal tier fired, never an LLM guess. Routes known context only — it does not parse messages to classify intent. Adds an optional `aliases` field to entities.
- **`project_evidence_scan`** — read-only repo evidence adapter. Scans `STATE.md`, `FLAGS*`, `HANDOFF*`, `ROADMAP.md`, `PLAN*.md`, `TODO.md`, `AGENTS.md` plus recent git activity and dirty files, surfacing human gates, next moves, blockers, and do-not-touch as exact lines. Mutates nothing, no LLM.
- **`decision_review`** — read-only review-debt inbox. Buckets overdue decisions into still-true / changed / archive / needs-evidence with a recommended action for each; proposes only — you confirm and apply via `decision_refresh` / `decision_log`. Auto-detects duplicate-stub decisions (same text + placeholder proof action + self-dated review) and points at the canonical entry.
- **Context-aware `/focus`** — `/focus` now resolves context first (project mention or client workspace folder) and scopes to that project; `/focus --global` forces the cross-project portfolio view. The focus pipeline is `context_resolve` → `project_evidence_scan` → `focus_get` → operating brief.

### Changed

- Mention resolution uses a specificity tie-break: when multiple entities match, the one matched by a longer / more-specific form wins; equal specificity stays ambiguous and asks. Lets aliases disambiguate entities that share a display name.
- `entity_update` can now set `aliases`.
- Documented the focus pipeline across `AGENTS.md`, the protocol template, and the focus command template.

### Security

- Warns against pasting a raw `OPENAI_API_KEY` into plaintext MCP config; steers toward a shell env reference (`"${OPENAI_API_KEY}"`) or local embeddings. The reminder is emitted to stderr only — never the JSON-RPC stdout channel.

## [0.5.3] — 2026-05-27

> Patch: removes implicit CWD auto-scoping from focus_get, scopes unreviewed decisions, sanitizes checkpoint filenames, adds Glama badge.

### Fixed

- Removed implicit CWD auto-scoping from `focus_get` — behavior now depends only on the explicit `entity_id` parameter, not on where the MCP server process was launched.
- Unreviewed decisions are now filtered to the scoped entity set instead of leaking all entities when focus is scoped.
- `brain-os-precompact.py` now sanitizes `session_id` before using it in checkpoint filenames.

### Added

- Glama MCP server score badge in README (required for awesome-mcp-servers listing).

## [0.5.2] — 2026-05-26

> Minor release: focus entity scoping, compact checkpoint, plain-language UX.

### Added — Focus entity scoping

- `focus_get` now accepts an optional `entity_id` parameter and exposes a `scope` field in the result.
- When `entity_id` is passed, returns scoped priorities for that entity plus its related entities. Omit for global cross-project priorities.
- Unreviewed decisions are now scoped to the focused entity set instead of leaking all entities.

### Added — Compact Checkpoint (Claude Code)

- New `PreCompact` hook template (`templates/hooks/brain-os-precompact.py`) saves an unconfirmed checkpoint to `.brain/sessions/checkpoints/` before context compaction. Best-effort only — never blocks compaction.
- Checkpoint data model: `status: "captured"`, `confirmed: false`, `source: "precompact"`. Includes last user goals, files touched, entity mentions, open questions, and last assistant summary.
- `/wrap` now checks for unconfirmed checkpoints (Step 0) and asks the user to confirm, edit, or discard before folding into the normal wrap flow. Stale checkpoints are never auto-promoted to truth.
- Automatic in Claude Code via `PreCompact` hook. Other MCP clients can use Brain OS confirmed memory directly; cross-client checkpoint MCP tools are on the roadmap.

### Changed — Plain-language UX

- Agent instructions rewritten: agents speak in everyday sentences, not tool jargon or JSON field names. MCP tools are used internally but never named in user-facing output.
- Guided first-run flow: new users get a short conversation instead of a tool list. Agent extracts project name, status, blockers, and next move from natural answers.

### Changed — Distributed templates updated

- `BRAIN_OS_PROTOCOL.md`: `focus_get` signature updated to `(entity_id?, constraints?)`.
- `templates/agent-instructions/AGENTS.md`: focus command vocabulary updated, `focus_get` signature updated.
- `templates/commands/focus.md`: scoping instructions simplified — agent passes `entity_id` explicitly, no implicit CWD inference.
- `templates/commands/wrap.md`: checkpoint reconciliation step added.

### Fixed — Precompact hook filename sanitization

- `brain-os-precompact.py` now sanitizes `session_id` before using it in checkpoint filenames.

### Fixed — Version constant drift

- `CURRENT_VERSION` in `src/index.ts` was `0.5.0` while `package.json` was `0.5.1`. Now both are `0.5.2`.

## [0.5.0] — 2026-05-24

> Minor release: MCP Prompts, autowrap, and init cleanup.

### Added — MCP Prompts: 8 commands available without `brain-os init`

- Users who connect the MCP server without running init now get `/brain:wrap`, `/brain:focus`, `/brain:decide`, `/brain:retro`, `/brain:patterns`, `/brain:strategy`, `/brain:graph`, and `/brain` as MCP prompts — no skill file installation needed.
- Duplicate-skip logic: if skill files are already installed (e.g. from a prior `brain-os init`), MCP Prompts are suppressed to avoid duplicate entries in the command picker.
- Prompt handler loads the same `templates/commands/*.md` files used by skill-file installation, so behavior is identical either way.

### Added — Autowrap on context compression

- Wrap template now includes an autowrap section: when context compression fires during a long session, the agent proactively offers to wrap before session state is lost.

### Changed — `brain-os init` installs only namespaced commands

- Init now installs `/brain:focus`, `/brain:wrap`, etc. (namespaced under `brain/`). Previously it installed both flat (`/focus`) and namespaced (`/brain:focus`) forms, creating duplicates. Flat forms are no longer distributed — they're for developer use only.

### Added — CI: GitHub Actions test workflow

- `npm test` runs on every push and PR via `.github/workflows/test.yml`.

## [0.4.3] — 2026-05-23

> Patch release: security + correctness fixes from a four-round code audit, plus the step-008 cross-client init feature that was already committed (`9d75906`). v0.5.0 reserved for step-009 (MCP Prompts) — see ROADMAP.

### Added — `brain-os init` installs AGENTS.md + 5 client pointer templates

- Closes the cross-client UX consistency gap surfaced 2026-05-20: GitHub Copilot output was a verbose paraphrase until `AGENTS.md` + `.github/copilot-instructions.md` were manually scaffolded; after scaffolding, output became a clean fixed-format table matching Claude Code's slash-command UX.
- New `templates/agent-instructions/` ships 6 generic templates: `AGENTS.md` (canonical, cross-tool), `CLAUDE.md`, `copilot-instructions.md`, `cursor-brain-os.mdc`, `zed-rules.md`, `windsurfrules`.
- Per dec-023 (2026-05-22): install-all by default. New `--minimal` flag opts out down to just `AGENTS.md` + `CLAUDE.md`. New `--no-agent-instructions` flag skips all of them.
- `installAgentInstructions()` preserves existing files (no clobber) and reports installed / preserved / skipped_minimal in the output.
- This feature was committed in `9d75906` (titled "v0.5.0: …") but never version-bumped. It ships in 0.4.3 alongside this audit's bug fixes; v0.5.0 is reserved for the step-009 MCP Prompts feature still to come.

### Fixed — `decision_check` false-STOP on aligned proposals (HIGH)

- The directional semantic layer now compares rejected-facet vs chosen-facet similarity before promoting to `conflict`. A proposal 0.95-similar to chosen and 0.66-similar to rejected used to hard-STOP; now it correctly drops as alignment. Cleared an entire class of false STOPs that the v0.4.1 facet split introduced.

### Fixed — `decision_check` embedding-error fail-open (HIGH)

- Distinguished `EmbeddingsNotConfiguredError` (soft, no-op) from real provider crashes. A transient OpenAI 500 or local-model failure no longer reads as "embeddings unset" — it surfaces in the response as `embeddings_error` and appears in the guidance string so the caller knows conflicts may be under-reported.

### Fixed — embeddings store non-atomic write (HIGH)

- `saveEmbeddings` now writes to a per-process tmp file and renames into place. Prevents corruption from concurrent writers (multiple MCP clients sharing a `.brain/`) or mid-write crashes leaving partial JSON.

### Fixed — `focus_get` timezone bug (HIGH)

- Overdue-decision and unreviewed-decision checks now compare `YYYY-MM-DD` strings against the local date, not `new Date("YYYY-MM-DD")` which parses as UTC midnight. In non-UTC timezones the old code flagged decisions as overdue hours before (or after) the local review day arrived.

### Fixed — `focus_get` hardcoded English guidance lines (HIGH)

- The built-in `do_not_do` lines ("Do not reorganize files…", "Do not start new ideas…") are now opt-out via a new `suppress_default_guidance` tool parameter or the `BRAIN_FOCUS_OMIT_DEFAULT_GUIDANCE=1` env var. Default behavior unchanged for existing callers; embedded consumers can suppress.

### Fixed — `decision_check` substring false-positives (MEDIUM)

- Keyword and negation-pair matching no longer uses raw `.includes()`. Replaced with word-boundary regex via a new `containsWord()` helper, so `"add"` no longer matches inside `"address"`/`"padding"`, `"use"` inside `"reuse"`/`"because"`, `"api"` inside `"capability"`, etc. Fix applied across all 17 opposite pairs in `extractNegationConflicts`, the rejected-alternative word overlap (Layer 1), and the topic-overlap `why` field check (Layer 3).

### Fixed — embeddings silent provider switch (MEDIUM)

- `semanticRecall` now warns to stderr (once per session) when the active provider can't see vectors from a different provider stored earlier — e.g. switching `BRAIN_EMBEDDINGS=local` → `openai`. Message tells the user how to re-embed. Previously, `decision_check`'s rejected-facet hits would silently return empty after a provider switch, with no signal that anything was wrong.

### Fixed — staleness negative-day rendering (MEDIUM)

- `calculateStaleness` now clamps days at 0. A future-dated entity (timezone edge case, pasted-in placeholder) no longer renders as `"Fresh (-5d ago)"`.

### Fixed — `focus_get` priority/momentum score fallthrough (MEDIUM)

- Replaced `priorityScores[entity.priority] || 0` and the equivalent for momentum with `?? 0`. Defensive — current enums don't include `0` as a valid score, but `??` is the correct operator and prevents future-bug-via-rename.

### Fixed — `pattern_detect` dead code removed (MEDIUM)

- Stripped the `relatedGroups` and `decisionsByType` maps that were built but never read or returned. The "related entities that could share work" pattern claimed in the comment was never emitted; removed the dead branch entirely.

### Changed — `audit()` accepts per-call `session_id` (MEDIUM)

- New optional `session_id` field on `audit()` options. The module-level `currentSessionId` singleton stays as the default (no behavior change for stdio), but stateless contexts (e.g. a Worker port) can now pass a session per call.

### Docs — README, ROADMAP, SECURITY drift fixes

- README "Testing" section rewritten to reflect that `npm test` is wired and `tests/smoke.mjs` covers 24 tests across 9 tools — was previously claiming "no test suite yet." Listed gaps explicitly.
- README quick-start now documents AGENTS.md + 5 client pointer files, plus `--minimal` and `--no-agent-instructions` flags.
- ROADMAP smoke-suite line updated to the correct tool count.
- SECURITY.md "npm audit" claim corrected — runs on every push/PR/cron, not gated on release tags. Supported-versions table remains 0.4.x active (v0.5.0 is reserved for step-009).
- Post-install banner in `brain-os init` now lists `decision_refresh` (was missing since v0.4.0).

### Security — path traversal hardening via `assertSafeId` (HIGH)

- All user-supplied identifiers (`entity_id`, `decision_id`, `step_id`, `supersedes[]`) that get concatenated into filesystem paths are now validated against a strict whitelist (kebab-case + alphanumeric + underscore, 1–100 chars, no leading dot, no `/` `\` `..` null-byte). Previously a caller passing `entity_id: "../../etc/passwd"` could escape `.brain/` and clobber or exfiltrate arbitrary files (subject to OS perms). Wired into `entity_update`, `entity_read`, `plan_set/advance/add/read`, `decision_log`, `decision_refresh`, `memory_commit`, `pulse-sync`.

### Fixed — `audit_log` survives malformed JSONL lines (HIGH)

- `readAuditLog` previously did `lines.map(JSON.parse)` with no guard. A single corrupted line — from a hand-edit, a crash mid-write, or interleaved concurrent `appendFile` writes that exceed `PIPE_BUF` (~4 KB) — crashed `audit_log` permanently until manual repair. Now parses per-line in a try/catch, skips broken lines, and reports the skip count in a new `malformed_lines` field on the response.

### Fixed — `writeJsonFile` is atomic for all entity/decision/plan writes (MEDIUM)

- All write paths now go through a unique-tmp + `rename` pattern (same as `embeddings.ts` got in this release). Prevents corruption from mid-write crashes and from another process reading a half-written file. **Known limit:** does not prevent the load-modify-save race across multiple MCP client processes; tracked as v0.5.1 optimistic locking.
- Tmp filenames include `pid + ms + random` so concurrent in-process writes (e.g. `Promise.all`) can't collide on the same tmp path.

### Fixed — `decision_log` id collision under concurrent calls (MEDIUM)

- Decision IDs are now `dec-${timestamp}-${random}` for new decisions. The old `dec-${length+1}` scheme assigned the same ID to two callers who read `decisions.json` near-simultaneously, dropping one of the writes. First-time use still gets `dec-001`. Existing dec-NNN IDs are not migrated.

### Security — transitive `qs` DoS resolved (MODERATE)

- `qs` 6.11.1 – 6.15.1 (`GHSA-q8mj-m7cp-5q26`): `qs.stringify` crashes with `TypeError` on null/undefined entries in comma-format arrays when `encodeValuesOnly` is set. Pulled in transitively via `@modelcontextprotocol/sdk` → `express@5.2.1` → `qs@6.15.1`. Brain OS uses stdio transport, so the HTTP request-parsing path isn't exercised at runtime — but the dep still loads with the SDK. Pinned `qs >=6.15.2` in `package.json` `overrides`. `npm audit` now reports 0 vulnerabilities.

### Added — smoke test expansion

- `tests/smoke.mjs` adds 14 regression tests for this release's fixes: word-boundary regex (substring false-positive), `decision_check` `embeddings_error` field stability, staleness negative-day clamp, `today()` host-local date contract, `focus_get` overdue (today + tomorrow), `focus_get` `suppress_default_guidance`, `assertSafeId` rejection of `..` / `/` / `.` / null-byte across `entity_id`/`decision_id`/`step_id` and acceptance of valid kebab-case, `audit_log` survives malformed JSONL, `decision_log` 20-sequential unique-id + all-persisted assertion, and `writeJsonFile` atomic-write leaves no tmp leftovers. Total now 24 tests across 9 tools; each HIGH- and MEDIUM-severity bug from this release ships with a regression test.

## [0.4.2] — 2026-05-22

### Security — transitive vulns in MCP SDK HTTP layer resolved

First `npm audit` run on brain-os surfaced 5 vulnerabilities, all transitive through `@modelcontextprotocol/sdk@1.29.0`'s HTTP transport stack (`hono`, `fast-uri`, `express-rate-limit`, `protobufjs`). Brain OS uses stdio transport, so the vulnerable code paths aren't exercised at runtime — but the dependencies still load with the SDK and still show in `npm audit` output to every user.

Fixed in this release:

- **HIGH** — `fast-uri` path traversal via percent-encoded dot segments (GHSA-q3j6-qgpj-74h6) + host confusion via percent-encoded authority delimiters (GHSA-v39h-62p7-jpjc)
- **MODERATE** — `hono` 5 CVEs (CSS injection in JSX SSR, JWT NumericDate validation, cache leakage via missing Vary header, body limit bypass on chunked requests, unvalidated JSX tag names)
- **MODERATE** — `ip-address` XSS via `Address6` HTML-emitting methods (GHSA-v2v4-37r5-5v8g), reached through `express-rate-limit`
- **MODERATE** — `protobufjs` DoS via unbounded recursive JSON descriptor expansion (GHSA-jggg-4jg4-v7c6)

Applied `npm audit fix` plus a new `overrides` field in `package.json` pinning safe minimums (`fast-uri >=3.1.2`, `hono >=4.12.18`, `express-rate-limit >=8.5.1`, `ip-address >=10.1.1`, `protobufjs >=7.5.8`). The lockfile isn't shipped to npm consumers, so `overrides` is what protects downstream installs via fresh resolution. `npm audit` now reports 0 vulnerabilities.

## [0.4.1] — 2026-05-21

### Fixed — `decision_log` over-supersession on type collision

- `decision_log` no longer auto-supersedes prior decisions just because they share `(entity_id, type)`. Two unrelated `architecture` (or any-type) decisions on the same entity now coexist.
- New optional parameter `supersedes: string[]` — pass the explicit IDs you intend to supersede. Each target must belong to the same `entity_id` or the call throws.
- Behavior change: callers that relied on auto-supersession lose it silently. The auto behavior was buggy (it would cascade through sequential same-type logs, falsely marking each previous decision as superseded by the next).

### Fixed — `decision_check` keyword false-positives

- Keyword heuristics (rejected-alternative word overlap, hardcoded negation pairs like `simple`/`complex`, `monolith`/`microservice`, `start`/`stop`) no longer force a hard `conflict` status on substring coincidence alone. They now demote to `caution` unless the directional semantic layer also confirms.
- `embedDecision` now stores chosen direction and rejected alternatives as **two separate facets** (`chosen` and `rejected`). `decision_check` queries both with different thresholds, then:
  - keyword flag + semantic match against rejected → promote to `conflict` (STOP)
  - keyword flag + semantic match against chosen (alignment) → drop the false-positive caution
  - keyword flag with no semantic confirmation → stay `caution`
  - Without `BRAIN_EMBEDDINGS` configured: keyword flags stay as cautions, never returns `conflict`. Softer default, no false STOPs.
- Existing single-embedding entries are treated as `chosen` for back-compat; new entries gain the facet field. Old decisions re-embed organically on next `decision_log` or `decision_refresh`.

### Fixed — `plan_advance` over-promotion

- `plan_advance` no longer promotes the next pending step to `active` when an active step already exists. Completing a non-active step out of order (e.g. finishing step-003 while step-002 is still active) used to leave two steps in `active` state simultaneously.

### Fixed — `decision_refresh` dangling `superseded_by`

- Transitioning a decision's status away from `superseded` (e.g. back to `active`) now clears the `superseded_by` pointer. Prior behavior left a dangling reference to the now-irrelevant successor.

### Added — smoke test suite

- `tests/smoke.mjs` covers the four fixes above as regression tests, plus cross-entity supersession rejection. Runs against an isolated `BRAIN_DIR` via `node --test`. New `npm test` script.

## [0.4.0] — 2026-05-19

### Added — `decision_refresh` MCP tool (closes #3)

- New tool: `mcp__brain-os__decision_refresh({ decision_id, review_date?, add_evidence?, status? })`. Metadata-only mutation on existing decisions. Bumps `review_date` forward, appends evidence with a date stamp, or changes status (`active` / `superseded` / `archived`). Preserves audit-log fidelity — no more direct JSON edits to refresh a decision.
- New `evidence_appended` array on the Decision schema: each call to `decision_refresh` with `add_evidence` appends a `{date, note}` entry. Original decision content (`decision`, `why`, `alternatives`, `chosen_direction`, `proof_action`) stays append-only.

### Added — Brain OS Protocol (skill routing fix)

- New file `BRAIN_OS_PROTOCOL.md` shipped via `brain-os init` to both `.claude/brain-os/PROTOCOL.md` (project) and `~/.claude/brain-os/PROTOCOL.md` (user). Single source of truth for how Brain OS slash commands route tool calls. Skills now lead with MCP tools (`entity_read`, `plan_read`, `focus_get`, `semantic_recall`, `decision_check`); pulse files become fallback only.
- All 8 slash command templates (`brain`, `focus`, `decide`, `patterns`, `retro`, `graph`, `strategy`, `wrap`) rewritten as thin wrappers that load the protocol first, then add skill-specific intent.
- New `brain-os-mode` subagent definition at `.claude/agents/brain-os-mode.md`. When the main agent delegates Brain OS work via the Task tool, the subagent picks up under the same protocol — no risk of subagents falling back to generic file search.
- Optional `brain-os-routing-guard.py` PreToolUse hook (opt-in). Warns when pulse files are read while a `.brain/` workspace exists. Install instructions printed by `brain-os init`.

### Added — Pulse auto-sync

- `entity_update` now writes a human-readable pulse file to `.brain/pulses/<entity_id>-pulse.md` on every mutation. Pulse files are auto-generated mirrors of `.brain/entities/<id>.json` — they cannot drift. Useful for portable cross-machine reading, grep, or copying state into chat.

### Why this matters

Skill text alone is too soft — models ignore prompts under load. The protocol-plus-subagent-plus-hook layering gives Brain OS slash commands real teeth: an agent that runs `/brain` inside a `.brain/` workspace is now structurally pushed toward `entity_read` and away from stale pulse-file searches. This closes a credibility gap where Brain OS could look like generic file search to a user who didn't notice the difference.

## [0.3.1] — 2026-05-18

- Fix broken hero image on npm.
- Minor README cleanups.

## [0.3.0] — 2026-05-18

- Embeddings now opt-in. Set `BRAIN_EMBEDDINGS=local` or `BRAIN_EMBEDDINGS=openai` to enable `semantic_recall`. No silent downloads.
- Workspace-aware `.brain/` discovery: 4-tier path resolution (BRAIN_DIR env, MCP `listRoots()`, walk-up from CWD, fallback to `cwd/.brain`). Cross-tool support (Claude Code, Cursor, Zed) without per-client hardcoded paths.
- Semantic-similarity layer added to `decision_check` for paraphrased conflict detection.

## [0.2.1] — 2026-05-07

- README updated to reflect the slash-commands feature shipped in 0.2.0.

## [0.2.0] — 2026-05-07

- `brain-os init` now installs 8 slash commands into `.claude/commands/`. Auto-detects existing commands with the same names and installs uniformly under the `/brain:` namespace when conflicts exist.
- `--no-commands` flag opts out of slash command installation.
