// brain-os setup: read-only detection, desired state, plan.
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, existsSync, chmodSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const S = await import("../dist/setup/plan.js");
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "brain-setup-")));
const HOME = join(ROOT, "home it's");
const PROJ = join(ROOT, "my project");
const env = (extra = {}) => ({ home: HOME, project: PROJ, nodePath: process.execPath, artifactId: "a".repeat(32), version: "0.12.0", tools: { "claude-code": true, codex: true, cursor: true }, ...extra });
const sha = (s) => createHash("sha256").update(s).digest("hex");
const tree = (dir) => (existsSync(dir) ? readdirSync(dir, { recursive: true }).sort().map((f) => { const p = join(dir, f); const st = statSync(p); return `${f}:${st.isFile() ? sha(readFileSync(p)) : "d"}:${st.mtimeMs}:${st.ino}`; }).join("\n") : "");

beforeEach(() => {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(HOME, { recursive: true });
  mkdirSync(PROJ, { recursive: true });
});
after(() => rmSync(ROOT, { recursive: true, force: true }));

test("fixed bytes: the dispatcher, the backstop line and the Cursor rule never change silently", () => {
  // pinned: any edit to the dispatcher bytes must update this hash on purpose (it would re-ask Codex trust)
  assert.equal(sha(S.DISPATCH_SH), "d4cfbca2a6e0c93367c588d90a849fc6ca2f1b746b35df9f5781f93a6e53b9b6");
  assert.equal(S.DISPATCH_SH.split("\n")[0], "#!/bin/sh");
  assert.ok(!/brain-os@|\d+\.\d+\.\d+/.test(S.DISPATCH_SH), "no version inside the fixed bytes");
  assert.equal(S.sharedCommand(env(), "codex", "Stop"), S.sharedCommand(env({ artifactId: "b".repeat(32), version: "0.13.0" }), "codex", "Stop"), "the Codex entry bytes do not depend on the version or artifact");
  assert.match(S.INSTRUCTION_LINE, /^<!-- brain-os:start -->.*<!-- brain-os:end -->$/);
});

test("detection and the plan write nothing (home and project unchanged byte, mtime and inode)", () => {
  writeFileSync(join(PROJ, "CLAUDE.md"), "# mine\n");
  const before = tree(ROOT);
  const plan = S.buildPlan(env());
  S.renderPlan(plan);
  assert.equal(tree(ROOT), before);
  assert.equal(plan.noop, false);
});

test("a fresh project: one block per tool, outside-project paths marked, the backstop added to an existing CLAUDE.md only", () => {
  writeFileSync(join(PROJ, "CLAUDE.md"), "# mine\n");
  const plan = S.buildPlan(env());
  const text = S.renderPlan(plan);
  for (const h of ["This project and this computer:", "Claude Code:", "Codex:", "Cursor:"]) assert.ok(text.includes(h), h);
  assert.ok(text.includes("(outside this project)"));
  const claudeMd = plan.items.find((i) => i.path.endsWith("CLAUDE.md"));
  assert.equal(claudeMd.next, "# mine\n\n" + S.INSTRUCTION_LINE + "\n");
  assert.equal(plan.items.find((i) => i.path.endsWith("AGENTS.md")), undefined, "no AGENTS.md is created by setup");
});

test("other people's hook entries are kept byte for byte; ours are added", () => {
  mkdirSync(join(HOME, ".codex"), { recursive: true });
  const theirs = { hooks: { Stop: [{ hooks: [{ type: "command", command: "/usr/local/bin/my-own-stop" }] }] }, other: { keep: true } };
  writeFileSync(join(HOME, ".codex", "hooks.json"), JSON.stringify(theirs));
  const item = S.buildPlan(env()).items.find((i) => i.tool === "codex" && i.resource === "hooks");
  const next = JSON.parse(item.next);
  assert.deepEqual(next.hooks.Stop[0], theirs.hooks.Stop[0]);
  assert.deepEqual(next.other, theirs.other);
  assert.equal(next.hooks.Stop[1].hooks[0].command, S.sharedCommand(env(), "codex", "Stop"));
  assert.equal(next.hooks.SessionEnd, undefined, "no SessionEnd for a Codex without it");
  assert.ok(JSON.parse(S.buildPlan(env({ codexHasSessionEnd: true })).items.find((i) => i.tool === "codex" && i.resource === "hooks").next).hooks.SessionEnd);
});

test("after everything is in place, setup is a no-op", () => {
  const plan = S.buildPlan(env());
  const p = S.paths(env());
  mkdirSync(join(p.store, "entities"), { recursive: true });
  for (const i of plan.items) if (i.next) { mkdirSync(dirname(i.path), { recursive: true }); writeFileSync(i.path, i.next); }
  mkdirSync(join(p.runtime, "bin"), { recursive: true });
  writeFileSync(join(p.runtime, "bin", "brain-os.js"), "");
  writeFileSync(p.map, JSON.stringify({ version: 1, entries: [{ path: realpathSync(PROJ), entity_id: "my-project" }] }));
  const again = S.buildPlan(env());
  assert.equal(again.noop, true, JSON.stringify(again.items.filter((i) => i.action !== "keep")));
  assert.match(S.renderPlan(again), /Nothing to change/);
});

test("a hand-edited BrainOS line is left as is; invalid JSON blocks; a user's own brain-os MCP entry is adopted", () => {
  writeFileSync(join(PROJ, "CLAUDE.md"), "x\n<!-- brain-os:start -->my own words<!-- brain-os:end -->\n");
  writeFileSync(join(PROJ, ".mcp.json"), JSON.stringify({ mcpServers: { "brain-os": { command: "npx", args: ["-y", "brain-os"] } } }));
  mkdirSync(join(HOME, ".cursor"), { recursive: true });
  writeFileSync(join(HOME, ".cursor", "hooks.json"), "{ not json");
  const plan = S.buildPlan(env());
  assert.equal(plan.items.find((i) => i.path.endsWith("CLAUDE.md")).action, "leave");
  assert.equal(plan.items.find((i) => i.resource === "mcp").action, "adopt");
  assert.equal(plan.items.find((i) => i.tool === "cursor" && i.resource === "hooks").action, "blocked");
  assert.equal(plan.blocked, true);
});

test("a tool that is not installed is skipped and named", () => {
  const plan = S.buildPlan(env({ tools: { "claude-code": true, codex: false, cursor: false } }));
  assert.ok(!plan.items.some((i) => i.tool === "codex" || i.tool === "cursor"));
  // setup once per laptop: Claude Code's user-wide entry runs the fixed dispatcher too
  assert.ok(plan.items.some((i) => i.resource === "dispatcher"));
  assert.match(S.renderPlan(plan), /Codex: not installed, skipped/);
});

test("message copies: default on with the notice; a stored off is kept silently; the flag turns it back on with the notice", () => {
  assert.deepEqual(S.buildPlan(env()).captureMessages, { value: true, stored: null, askNotice: true });
  mkdirSync(join(PROJ, ".brain"), { recursive: true });
  writeFileSync(join(PROJ, ".brain", "config.json"), JSON.stringify({ captureMessages: false, autoWrap: true }));
  assert.deepEqual(S.buildPlan(env()).captureMessages, { value: false, stored: false, askNotice: false });
  const on = S.buildPlan(env(), { messageCopies: "on" });
  assert.equal(on.captureMessages.askNotice, true);
  assert.deepEqual(JSON.parse(on.items.find((i) => i.resource === "preference").next), { captureMessages: true, autoWrap: true });
});

test("the launcher: quoted paths with spaces and quotes; hook mode exits 0 when Node or the runtime is missing; self-test exits 1 with the reason", () => {
  const e = env();
  const script = S.launcherScript(e);
  const p = S.paths(e);
  mkdirSync(dirname(p.launcher), { recursive: true });
  writeFileSync(p.launcher, script);
  chmodSync(p.launcher, 0o755);
  const hookRun = spawnSync("/bin/sh", [p.launcher, "hook", "--tool", "claude-code"], { input: "{}", encoding: "utf8", env: { ...process.env, HOME, DO_NOT_TRACK: "1" } });
  assert.equal(hookRun.status, 0);
  assert.equal(hookRun.stdout, "");
  assert.match(readFileSync(join(p.cfg, "hook.log"), "utf8"), /runtime missing/);
  const self = spawnSync("/bin/sh", [p.launcher, "--self-test"], { encoding: "utf8", env: { ...process.env, HOME, DO_NOT_TRACK: "1" } });
  assert.equal(self.status, 1);
  assert.match(self.stdout, /runtime missing/);
  // with the runtime present the self-test passes
  mkdirSync(join(p.runtime, "bin"), { recursive: true });
  writeFileSync(join(p.runtime, "bin", "brain-os.js"), "");
  const ok = spawnSync("/bin/sh", [p.launcher, "--self-test"], { encoding: "utf8", env: { ...process.env, HOME, DO_NOT_TRACK: "1" } });
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout.trim(), `ok ${e.artifactId}`);
});

test("the dispatcher exits 0 without a router, and passes tool and event through", () => {
  const p = S.paths(env());
  mkdirSync(p.cfg, { recursive: true });
  writeFileSync(p.dispatch, S.DISPATCH_SH);
  const none = spawnSync("/bin/sh", [p.dispatch, "codex", "Stop"], { input: "{}", encoding: "utf8", env: { ...process.env, HOME, DO_NOT_TRACK: "1" } });
  assert.equal(none.status, 0);
  writeFileSync(p.router, '#!/bin/sh\necho "router $1 $2"\n');
  const via = spawnSync("/bin/sh", [p.dispatch, "codex", "Stop"], { input: "{}", encoding: "utf8", env: { ...process.env, HOME, DO_NOT_TRACK: "1" } });
  assert.equal(via.stdout.trim(), "router codex Stop");
});

// ── Flags, unreadable or unexpected files, formatting, earlier entries ──────

test("--message-copies off is a flag, not the project path", () => {
  const bin = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "brain-os.js");
  const r = spawnSync(process.execPath, [bin, "setup", "--dry-run", "--message-copies", "off", PROJ], { encoding: "utf8", env: { ...process.env, HOME, DO_NOT_TRACK: "1" } });
  assert.match(r.stdout, new RegExp(`BrainOS setup for ${PROJ.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(r.stdout, /local message copies: off/);
});

test("an unreadable .brain/config.json blocks the plan and is never rewritten", () => {
  mkdirSync(join(PROJ, ".brain"), { recursive: true });
  writeFileSync(join(PROJ, ".brain", "config.json"), "{ autoWrap: true,");
  const plan = S.buildPlan(env());
  const pref = plan.items.filter((i) => i.resource === "preference");
  assert.equal(pref.length, 1);
  assert.equal(pref[0].action, "blocked");
  assert.equal(pref[0].next, undefined);
  assert.equal(plan.blocked, true);
});

test("unexpected hooks or mcpServers shapes block instead of being replaced", () => {
  mkdirSync(join(PROJ, ".claude"), { recursive: true });
  writeFileSync(join(PROJ, ".claude", "settings.local.json"), JSON.stringify({ hooks: [] }));
  // ~/.claude/settings.json with an unexpected shape: left as is, and setup falls back to the folder's own file
  mkdirSync(join(HOME, ".claude"), { recursive: true });
  writeFileSync(join(HOME, ".claude", "settings.json"), JSON.stringify({ hooks: [] }));
  writeFileSync(join(PROJ, ".mcp.json"), JSON.stringify({ mcpServers: "x" }));
  mkdirSync(join(HOME, ".codex"), { recursive: true });
  writeFileSync(join(HOME, ".codex", "hooks.json"), JSON.stringify({ hooks: { Stop: { not: "a list" } } }));
  const plan = S.buildPlan(env());
  for (const [tool, res] of [["claude-code", "hooks"], ["claude-code", "mcp"], ["codex", "hooks"]]) assert.equal(plan.items.find((i) => i.tool === tool && i.resource === res).action, "blocked", `${tool} ${res}`);
  assert.equal(plan.items.find((i) => i.resource === "global-hooks").action, "leave");
});

test("the user's formatting is kept; a file a round trip would change is blocked, not rewritten", () => {
  mkdirSync(join(HOME, ".codex"), { recursive: true });
  const four = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "mine" }] }] } }, null, 4) + "\n";
  writeFileSync(join(HOME, ".codex", "hooks.json"), four);
  const next = S.buildPlan(env()).items.find((i) => i.tool === "codex" && i.resource === "hooks").next;
  assert.ok(next.startsWith("{\n    \"hooks\""), "four-space indent kept");
  writeFileSync(join(HOME, ".codex", "hooks.json"), '{ "hooks": {}, "big": 12345678901234567890 }\n');
  assert.equal(S.buildPlan(env()).items.find((i) => i.tool === "codex" && i.resource === "hooks").action, "blocked");
});

test("an entry from an earlier BrainOS version is replaced, never duplicated", () => {
  const old = env({ artifactId: "d".repeat(32) });
  const p = S.paths(old);
  mkdirSync(join(PROJ, ".claude"), { recursive: true });
  const prev = { hooks: Object.fromEntries(S.CLAUDE_EVENTS.map((e) => [e, [S.claudeEntry(old)]])) };
  writeFileSync(join(PROJ, ".claude", "settings.local.json"), JSON.stringify(prev, null, 2) + "\n");
  // setup once per laptop: the earlier per-folder entries are taken out (they move to ~/.claude/settings.json)
  const mig = S.buildPlan(env()).items.find((i) => i.resource === "hooks-migrate");
  assert.equal(JSON.stringify(JSON.parse(mig.next)), "{}");
  // where ~/.claude/settings.json can't be changed, the per-folder entry is still replaced, never duplicated
  mkdirSync(join(HOME, ".claude"), { recursive: true });
  writeFileSync(join(HOME, ".claude", "settings.json"), '{ "big": 12345678901234567890 }\n');
  const next = JSON.parse(S.buildPlan(env()).items.find((i) => i.tool === "claude-code" && i.resource === "hooks").next);
  for (const e of S.CLAUDE_EVENTS) {
    assert.equal(next.hooks[e].length, 1, e);
    assert.equal(next.hooks[e][0].hooks[0].command, S.claudeEntry(env()).hooks[0].command);
  }
  assert.ok(p.launcher.includes("d".repeat(32)));
});

test("an edited Cursor rule is left as is, like an edited CLAUDE.md line", () => {
  mkdirSync(join(PROJ, ".cursor", "rules"), { recursive: true });
  writeFileSync(join(PROJ, ".cursor", "rules", "brain-os-start.mdc"), "my own rule\n");
  const item = S.buildPlan(env()).items.find((i) => i.tool === "cursor" && i.resource === "instruction");
  assert.equal(item.action, "leave");
  assert.equal(item.next, undefined);
});

test("the dispatcher finds the router next to itself; the launcher uses /bin/date and clears NODE_OPTIONS", () => {
  assert.ok(S.DISPATCH_SH.includes('r="${0%/*}/router.sh"') && !S.DISPATCH_SH.includes("$HOME"));
  const l = S.launcherScript(env());
  assert.ok(l.includes("/bin/date -u") && l.includes("unset NODE_OPTIONS NODE_PATH"));
});

// ── Symlinks and smaller cases ───────────────────────────────────────────────

const { symlinkSync, lstatSync } = await import("node:fs");

test("CLAUDE.md linked to AGENTS.md is one item on the real file, and the link stays a link", async () => {
  writeFileSync(join(PROJ, "AGENTS.md"), "# shared rules\n");
  symlinkSync("AGENTS.md", join(PROJ, "CLAUDE.md"));
  const plan = S.buildPlan(env());
  const lines = plan.items.filter((i) => i.resource === "instruction" && i.next && i.path.endsWith(".md"));
  assert.equal(lines.length, 1, "two names for one file → one write");
  assert.equal(lines[0].path, realpathSync(join(PROJ, "AGENTS.md")));
  const A = await import("../dist/setup/apply.js");
  assert.equal(A.applyPlan(plan).status, "applied");
  assert.ok(lstatSync(join(PROJ, "CLAUDE.md")).isSymbolicLink(), "the link is kept");
  assert.ok(readFileSync(join(PROJ, "CLAUDE.md"), "utf8").includes(S.INSTRUCTION_LINE));
});

test("a .mcp.json or settings file linked to a home file is shown as outside the project", () => {
  mkdirSync(join(HOME, "dotfiles"), { recursive: true });
  writeFileSync(join(HOME, "dotfiles", "mcp.json"), JSON.stringify({ mcpServers: {} }, null, 2) + "\n");
  symlinkSync(join(HOME, "dotfiles", "mcp.json"), join(PROJ, ".mcp.json"));
  const item = S.buildPlan(env()).items.find((i) => i.resource === "mcp");
  assert.equal(item.path, realpathSync(join(HOME, "dotfiles", "mcp.json")));
  assert.equal(item.outside, true);
});

test("a .brain that links outside the project blocks setup", () => {
  mkdirSync(join(ROOT, "elsewhere", "entities"), { recursive: true });
  symlinkSync(join(ROOT, "elsewhere"), join(PROJ, ".brain"));
  const plan = S.buildPlan(env());
  assert.equal(plan.blocked, true);
  assert.ok(plan.items.some((i) => i.resource === "store" && i.action === "blocked"));
});

test("the launcher clears BrainOS test and config variables; an existing MCP entry names what it runs", () => {
  assert.match(S.launcherScript(env()), /unset NODE_OPTIONS NODE_PATH BRAIN_OS_CONFIG_DIR BRAINOS_HOOK_CHILD/);
  writeFileSync(join(PROJ, ".mcp.json"), JSON.stringify({ mcpServers: { "brain-os": { command: "npx", args: ["-y", "brain-os@9.9.9"] } } }, null, 2) + "\n");
  assert.match(S.buildPlan(env()).items.find((i) => i.resource === "mcp").what, /it runs: npx -y brain-os@9\.9\.9/);
});
