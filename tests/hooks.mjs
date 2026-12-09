// brain-os hook: capture, checkpoints, recovery and delivery for Claude Code,
// Codex and Cursor.
import { createHash } from "node:crypto";
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, realpathSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";

const BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "brain-os.js");
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "brain-hooks-")));
const REPO = join(ROOT, "repo");
const BRAIN = join(REPO, ".brain");
process.env.BRAIN_DIR = BRAIN;
process.env.BRAIN_OS_CONFIG_DIR = join(ROOT, "config");
delete process.env.BRAIN_EMBEDDINGS;

const { runHook, parseHookInput } = await import("../dist/hooks.js");
const { updateEntity } = await import("../dist/tools/entity-update.js");
const wm = await import("../dist/utils/workspace-map.js");
const pack = await import("../dist/utils/start-pack.js");
const { createLocalJsonAdapter } = await import("../dist/storage/local-json.js");
const ctx = { storage: createLocalJsonAdapter() };

const TEST_HOME = join(ROOT, "home"); // never the real home folder (usage counting writes there)
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const git = (...a) => execFileSync("git", ["-C", REPO, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: gitEnv });
const link = () => wm.writeMap({ version: 1, entries: [{ path: REPO, entity_id: "proj", store: BRAIN, kind: "git", repo: wm.repoIdentity(REPO), confirmed_at: "x" }] });
let clock = Date.parse("2026-11-20T10:00:00Z");
const at = (mins = 1) => new Date((clock += mins * 60_000));
const cc = (name, extra = {}, sid = "s1") => JSON.stringify({ session_id: sid, transcript_path: "/x.jsonl", cwd: REPO, hook_event_name: name, ...extra });
const cur = (name, extra = {}, cid = "c1") => JSON.stringify({ conversation_id: cid, generation_id: "", session_id: cid, hook_event_name: name, cursor_version: "3.27.22", workspace_roots: [REPO], ...extra });
const hook = (tool, input, mins = 1) => runHook(tool, input, { now: at(mins) });
const ctxOf = (out) => { const o = JSON.parse(out); return o.additional_context ?? o.hookSpecificOutput?.additionalContext ?? ""; };
const wrapFiles = (sub) => { try { return readdirSync(join(BRAIN, "wrap", sub)); } catch { return []; } };
const lines = (p) => (existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

beforeEach(async () => {
  rmSync(ROOT, { recursive: true, force: true });
  for (const d of ["entities", "decisions", "sessions", "patterns"]) mkdirSync(join(BRAIN, d), { recursive: true });
  writeFileSync(join(BRAIN, "decisions", "decisions.json"), "[]");
  writeFileSync(join(REPO, ".gitignore"), ".brain/\n");
  git("init", "-q");
  writeFileSync(join(REPO, "a.txt"), "one\n");
  git("add", "a.txt", ".gitignore");
  git("commit", "-q", "-m", "init");
  link();
  await updateEntity("proj", { name: "Proj", next_move: "finish the tests", open_questions: ["link-screen fix"] }, ctx);
});
after(() => rmSync(ROOT, { recursive: true, force: true }));

test("a Cursor-shaped input to a Claude Code or Codex entry does nothing and writes nothing", () => {
  for (const tool of ["claude-code", "codex"]) assert.equal(hook(tool, cur("sessionStart")), "");
  assert.equal(parseHookInput("claude-code", cur("beforeSubmitPrompt", { prompt: "x" })), null);
  assert.equal(existsSync(join(BRAIN, "wrap", "hooks")), false);
});

test("malformed, oversized or unknown input → nothing", () => {
  assert.equal(hook("claude-code", "{not json"), "");
  assert.equal(hook("claude-code", cc("Notification")), "");
  assert.equal(hook("claude-code", JSON.stringify({ session_id: "../../etc", cwd: REPO, hook_event_name: "Stop" })), "");
  assert.equal(hook("claude-code", "x".repeat((1 << 20) + 1)), "");
});

test("an unlinked folder gets nothing and no store is created", () => {
  wm.writeMap({ version: 1, entries: [] });
  assert.equal(hook("claude-code", cc("SessionStart", { source: "startup" })), "");
  assert.equal(existsSync(join(BRAIN, "wrap")), false);
});

test("Claude Code start: the pack as added context, the session recorded, last session = claude-code", () => {
  const out = JSON.parse(hook("claude-code", cc("SessionStart", { source: "startup" })));
  assert.equal(out.hookSpecificOutput.hookEventName, "SessionStart");
  assert.ok(out.hookSpecificOutput.additionalContext.startsWith(pack.FRAME));
  assert.equal(out.systemMessage, undefined, "route B by default: the agent shows the lines");
  hook("claude-code", cc("UserPromptSubmit", { prompt: "hello" }));
  assert.equal(JSON.parse(readFileSync(join(BRAIN, "wrap", "last-session", "proj.json"), "utf8")).current.tool, "claude-code");
});

test("prompt: a per-message marker; the message captured, screened, slash commands skipped, at most 30", () => {
  hook("claude-code", cc("SessionStart", { source: "startup" }));
  const out = ctxOf(hook("claude-code", cc("UserPromptSubmit", { prompt: "add the export button" })));
  assert.match(out, /^BrainOS ✓ [0-9a-f]{8}$/);
  const other = ctxOf(hook("claude-code", cc("UserPromptSubmit", { prompt: "my email is bob@example.com" })));
  assert.notEqual(other, out, "a new marker per message");
  hook("claude-code", cc("UserPromptSubmit", { prompt: "/compact" }));
  const [file] = wrapFiles("sessions");
  const said = lines(join(BRAIN, "wrap", "sessions", file));
  assert.deepEqual(said.map((s) => s.text), ["add the export button", "[message not kept: sensitive]"]);
  for (let i = 0; i < 40; i++) hook("claude-code", cc("UserPromptSubmit", { prompt: `message ${i}` }), 0.01);
  assert.equal(lines(join(BRAIN, "wrap", "sessions", file)).length, 30);
});

test("checkpoints: appended at turn end when something changed; a commit always makes one", () => {
  hook("claude-code", cc("SessionStart", { source: "startup" }));
  hook("claude-code", cc("Stop"));
  assert.deepEqual(wrapFiles("checkpoints"), [], "a turn that changed nothing since the start makes no checkpoint");
  writeFileSync(join(REPO, "a.txt"), "first turn's work\n");
  hook("claude-code", cc("Stop"));
  hook("claude-code", cc("Stop"), 0.1); // nothing changed, too soon
  const file = join(BRAIN, "wrap", "checkpoints", wrapFiles("checkpoints")[0]);
  assert.equal(lines(file).length, 1);
  writeFileSync(join(REPO, "b.txt"), "x\n"); git("add", "b.txt"); git("commit", "-q", "-m", "add b");
  hook("claude-code", cc("Stop"), 0.1);
  const cps = lines(file);
  assert.equal(cps.length, 2);
  assert.equal(cps[1].head, git("rev-parse", "HEAD").trim());
  assert.equal(cps[1].event, "checkpoint");
  assert.equal(cps[1].last_seq, 0);
});

test("hooks never write entity fields", () => {
  const before = readFileSync(join(BRAIN, "entities", "proj.json"), "utf8");
  hook("claude-code", cc("SessionStart", { source: "startup" }));
  hook("claude-code", cc("UserPromptSubmit", { prompt: "change the next step to deploy" }));
  hook("claude-code", cc("Stop"));
  hook("claude-code", cc("PreCompact", { trigger: "auto" }));
  hook("claude-code", cc("SessionEnd", { reason: "other" }));
  assert.equal(readFileSync(join(BRAIN, "entities", "proj.json"), "utf8"), before);
});

test("kept chat: resume with no change is silent for the user; a change elsewhere shows 'since you were last here'", async () => {
  hook("claude-code", cc("SessionStart", { source: "startup" }));
  const quiet = ctxOf(hook("claude-code", cc("SessionStart", { source: "resume" }), 60));
  assert.ok(!quiet.includes('"kind":"show"'), "nothing for the user");
  assert.ok(quiet.startsWith(pack.FRAME), "the agent still gets the record");
  await updateEntity("proj", { next_move: "ship the export" }, ctx);
  const loud = ctxOf(hook("claude-code", cc("SessionStart", { source: "resume" }), 60));
  const show = loud.split("\n").filter((l) => l.startsWith('{"kind":"show"')).map((l) => JSON.parse(l).text);
  assert.match(show[0], /^BrainOS: since you were last here \(/);
  assert.ok(show.some((l) => l.includes("ship the export")));
});

test("compaction: a forced checkpoint, then a context-only re-anchor (nothing for the user)", () => {
  hook("claude-code", cc("SessionStart", { source: "startup" }));
  hook("claude-code", cc("PreCompact", { trigger: "auto" }));
  assert.equal(lines(join(BRAIN, "wrap", "checkpoints", wrapFiles("checkpoints")[0])).at(-1).trigger, "precompact");
  const anchor = ctxOf(hook("claude-code", cc("SessionStart", { source: "compact" })));
  assert.ok(anchor.startsWith(pack.FRAME));
  assert.ok(!anchor.includes('"kind":"show"') && !anchor.includes(pack.SHOW_FIRST));
});

test("Codex: PostCompact marks a re-anchor for the next prompt", () => {
  hook("codex", cc("SessionStart", { source: "startup", model: "m", permission_mode: "x" }));
  hook("codex", cc("PostCompact"));
  const next = ctxOf(hook("codex", cc("UserPromptSubmit", { prompt: "go on", turn_id: "t" })));
  assert.match(next, /^BrainOS ✓ [0-9a-f]{8}\n/);
  assert.ok(next.includes(pack.FRAME) && !next.includes('"kind":"show"'));
});

test("Cursor: sessionStart only prepares; the first prompt delivers once; the same occurrence twice acts once", () => {
  assert.equal(hook("cursor", cur("sessionStart", { model: "m", is_background_agent: false, composer_mode: "agent" })), "");
  const first = cur("beforeSubmitPrompt", { prompt: "hi", generation_id: "g1" });
  const o = JSON.parse(hook("cursor", first));
  assert.match(o.additional_context, /^BrainOS ✓ [0-9a-f]{8}\n/);
  assert.ok(o.additional_context.includes(pack.SHOW_FIRST), "Cursor shows the block through the agent (route B)");
  assert.equal(hook("cursor", first), "", "same occurrence again → nothing");
  const second = ctxOf(hook("cursor", cur("beforeSubmitPrompt", { prompt: "more", generation_id: "g2" })));
  assert.match(second, /^BrainOS ✓ [0-9a-f]{8}$/, "later prompts carry only the marker");
});

test("Cursor: preCompact → the next prompt re-anchors; a long gap → kept-chat delta", async () => {
  hook("cursor", cur("beforeSubmitPrompt", { prompt: "hi", generation_id: "g1" }));
  hook("cursor", cur("preCompact", { trigger: "auto" }));
  const anchored = ctxOf(hook("cursor", cur("beforeSubmitPrompt", { prompt: "go", generation_id: "g2" })));
  assert.ok(anchored.includes(pack.FRAME) && !anchored.includes('"kind":"show"'));
  await updateEntity("proj", { next_move: "decided elsewhere" }, ctx);
  const back = ctxOf(hook("cursor", cur("beforeSubmitPrompt", { prompt: "back", generation_id: "g3" }), 120));
  assert.ok(back.includes("BrainOS: since you were last here"));
});

test("recovery: an unclosed earlier session shows what was saved and what the user said; a later wrap closes it", () => {
  hook("codex", cc("SessionStart", { source: "startup", model: "m" }, "old"), 1);
  hook("codex", cc("UserPromptSubmit", { prompt: "use the blue theme", turn_id: "t1" }, "old"));
  hook("codex", cc("Stop", {}, "old"));
  // crash: no end, no wrap
  const ctxNew = ctxOf(hook("claude-code", cc("SessionStart", { source: "startup" }, "new"), 31));
  assert.ok(ctxNew.includes(pack.RECOVERY_NOTICE));
  const data = ctxNew.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
  assert.ok(data.some((l) => l.kind === "last_saved"));
  assert.ok(data.some((l) => l.kind === "heading" && l.text === pack.SAID_HEADING));
  assert.ok(data.some((l) => l.kind === "said" && l.text === "use the blue theme"));
  assert.ok(!data.some((l) => l.kind === "decision" && l.text === "use the blue theme"));
  const show = data.filter((l) => l.kind === "show").map((l) => l.text);
  assert.ok(show.some((l) => l === "- Last session ended without a final save; your messages from it are kept on this computer"));
  assert.equal(show[0], "BrainOS: picking up from your last session in Codex, 31 min ago");
  // a wrap applied after the old session's activity closes it
  mkdirSync(join(BRAIN, "wrap"), { recursive: true });
  writeFileSync(join(BRAIN, "wrap", "ledger.json"), JSON.stringify({ v: 1, consumed: { x: { session_id: "old", entity_id: "proj", outcome: "applied", at: new Date(clock + 60_000).toISOString() } } }));
  const ctxLater = ctxOf(hook("claude-code", cc("SessionStart", { source: "startup" }, "newer"), 2));
  assert.ok(!ctxLater.includes(pack.RECOVERY_NOTICE));
});

test("the CLI never fails the tool: bad tool, bad input → exit 0, no output", () => {
  for (const [args, input] of [[["hook", "--tool", "nope"], "{}"], [["hook", "--tool", "claude-code"], "{bad"], [["hook", "--tool", "cursor"], cc("Stop")]]) {
    const r = spawnSync(process.execPath, [BIN, ...args], { input, env: { ...process.env, HOME: TEST_HOME, DO_NOT_TRACK: "1" }, encoding: "utf8", timeout: 15000 });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, "");
  }
  const ok = spawnSync(process.execPath, [BIN, "hook", "--tool", "claude-code"], { input: cc("SessionStart", { source: "startup" }), env: { ...process.env, HOME: TEST_HOME, DO_NOT_TRACK: "1" }, encoding: "utf8", timeout: 15000 });
  assert.equal(ok.status, 0);
  assert.ok(JSON.parse(ok.stdout).hookSpecificOutput.additionalContext.startsWith(pack.FRAME));
});

test("message copies off (captureMessages: false): the marker still comes, nothing is kept", () => {
  writeFileSync(join(BRAIN, "config.json"), JSON.stringify({ captureMessages: false }));
  hook("claude-code", cc("SessionStart", { source: "startup" }));
  assert.match(ctxOf(hook("claude-code", cc("UserPromptSubmit", { prompt: "keep this?" }))), /^BrainOS ✓/);
  assert.deepEqual(wrapFiles("sessions"), []);
});

// ── Project isolation, closed sessions, message copies ───────────────────────

test("another project in the same store never sees this project's messages or last session", async () => {
  await updateEntity("other", { name: "Other" }, ctx);
  const OTHER = join(ROOT, "other");
  mkdirSync(OTHER, { recursive: true });
  execFileSync("git", ["init", "-q", OTHER]);
  execFileSync("git", ["-C", OTHER, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "i"]);
  wm.writeMap({ version: 1, entries: [
    { path: REPO, entity_id: "proj", store: BRAIN, kind: "git", repo: wm.repoIdentity(REPO), confirmed_at: "x" },
    { path: OTHER, entity_id: "other", store: BRAIN, kind: "git", repo: wm.repoIdentity(OTHER), confirmed_at: "x" },
  ] });
  hook("codex", cc("SessionStart", { source: "startup" }, "a"));
  hook("codex", cc("UserPromptSubmit", { prompt: "project A private plan" }, "a"));
  hook("codex", cc("SessionEnd", { reason: "other" }, "a"));
  const otherStart = ctxOf(hook("claude-code", JSON.stringify({ session_id: "b", transcript_path: "/x", cwd: OTHER, hook_event_name: "SessionStart", source: "startup" }), 40));
  assert.ok(!otherStart.includes("project A private plan"));
  assert.ok(!otherStart.includes(pack.RECOVERY_NOTICE));
  assert.ok(!otherStart.includes("last session in Codex"));
});

test("a session closed by its own applied wrap shows no crash line", () => {
  hook("codex", cc("SessionStart", { source: "startup" }, "w"));
  hook("codex", cc("UserPromptSubmit", { prompt: "do the thing" }, "w"));
  hook("codex", cc("Stop", {}, "w")); // the turn's checkpoint, before the wrap
  mkdirSync(join(BRAIN, "wrap"), { recursive: true });
  writeFileSync(join(BRAIN, "wrap", "ledger.json"), JSON.stringify({ v: 1, consumed: { k: { session_id: "w", entity_id: "proj", outcome: "applied", at: new Date(clock + 30_000).toISOString() } } }));
  hook("codex", cc("Stop", {}, "w"), 1); // activity after the wrap that changes nothing
  hook("codex", cc("SessionEnd", { reason: "other" }, "w"), 0.1);
  const next = ctxOf(hook("claude-code", cc("SessionStart", { source: "startup" }, "n2"), 40));
  assert.ok(!next.includes(pack.RECOVERY_NOTICE));
});

test("a session still active (recent, no end) is not reported as ended", () => {
  hook("codex", cc("SessionStart", { source: "startup" }, "live"));
  hook("codex", cc("UserPromptSubmit", { prompt: "still working" }, "live"));
  const other = ctxOf(hook("claude-code", cc("SessionStart", { source: "startup" }, "parallel"), 2));
  assert.ok(!other.includes(pack.RECOVERY_NOTICE));
});

test("a kept chat whose only changes were its own writes and commits stays silent", async () => {
  hook("claude-code", cc("SessionStart", { source: "startup" }));
  await updateEntity("proj", { next_move: "my own new step" }, ctx); // this session's own write
  writeFileSync(join(REPO, "c.txt"), "y\n"); git("add", "c.txt"); git("commit", "-q", "-m", "own commit");
  hook("claude-code", cc("Stop"));
  const back = ctxOf(hook("claude-code", cc("SessionStart", { source: "resume" }), 60));
  assert.ok(!back.includes('"kind":"show"'), "no 'since you were last here' for its own changes");
});

test(".brain/wrap is git-ignored; copies go after an applied wrap and after 7 days", async () => {
  hook("claude-code", cc("SessionStart", { source: "startup" }, "p1"));
  hook("claude-code", cc("UserPromptSubmit", { prompt: "keep me briefly" }, "p1"));
  assert.equal(readFileSync(join(BRAIN, "wrap", ".gitignore"), "utf8").split("\n").includes("*"), true);
  const f = wrapFiles("sessions");
  assert.equal(f.length, 1);
  writeFileSync(join(BRAIN, "wrap", "ledger.json"), JSON.stringify({ v: 1, consumed: { k: { session_id: "p1", entity_id: "proj", outcome: "applied", at: new Date(clock + 1000).toISOString() } } }));
  hook("claude-code", cc("SessionStart", { source: "startup" }, "p2"), 1);
  assert.deepEqual(wrapFiles("sessions"), [], "deleted after the wrap");
  hook("claude-code", cc("UserPromptSubmit", { prompt: "an unwrapped copy" }, "p2"));
  hook("claude-code", cc("SessionStart", { source: "startup" }, "p3"), 8 * 24 * 60);
  // file mtimes are real time; age the file by hand against the test's own
  // clock (the hook prunes by that clock), never the wall clock, so the test
  // does not depend on today's date.
  const { utimesSync } = await import("node:fs");
  const left = wrapFiles("sessions");
  const aged = new Date(clock - 8 * 86_400_000);
  for (const x of left) utimesSync(join(BRAIN, "wrap", "sessions", x), aged, aged);
  hook("claude-code", cc("SessionStart", { source: "startup" }, "p4"), 1);
  assert.deepEqual(wrapFiles("sessions"), [], "expired after 7 days");
});

test("Cursor's first note names the previous tool, never itself", () => {
  hook("claude-code", cc("SessionStart", { source: "startup" }, "cc1"));
  hook("claude-code", cc("UserPromptSubmit", { prompt: "hi" }, "cc1"));
  hook("cursor", cur("sessionStart"), 5);
  const o = ctxOf(hook("cursor", cur("beforeSubmitPrompt", { prompt: "hi", generation_id: "g1" })));
  const first = o.split("\n").filter((l) => l.startsWith('{"kind":"show"')).map((l) => JSON.parse(l).text)[0];
  assert.match(first, /^BrainOS: picking up from your last session in Claude Code,/);
});

test("an unreadable store config means message copies off", () => {
  writeFileSync(join(BRAIN, "config.json"), "{ damaged");
  hook("claude-code", cc("SessionStart", { source: "startup" }));
  hook("claude-code", cc("UserPromptSubmit", { prompt: "not kept" }));
  assert.deepEqual(wrapFiles("sessions"), []);
});

test("a hook that blocks on git is cut at 9 s and the tool still gets exit 0", () => {
  const shim = join(ROOT, "slowbin");
  mkdirSync(shim, { recursive: true });
  writeFileSync(join(shim, "git"), "#!/bin/sh\nsleep 30\n", { mode: 0o755 });
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [BIN, "hook", "--tool", "claude-code"], { input: cc("Stop"), env: { ...process.env, PATH: `${shim}:${process.env.PATH}`, HOME: TEST_HOME, DO_NOT_TRACK: "1" }, encoding: "utf8", timeout: 20000 });
  assert.equal(r.status, 0);
  assert.ok(Date.now() - t0 < 12000, `${Date.now() - t0} ms`);
});

// ── Closing a session by its wrap ────────────────────────────────────────────

const wrapAt = (sid, ms) => { mkdirSync(join(BRAIN, "wrap"), { recursive: true }); writeFileSync(join(BRAIN, "wrap", "ledger.json"), JSON.stringify({ v: 1, consumed: { k: { session_id: sid, entity_id: "proj", outcome: "applied", at: new Date(ms).toISOString() } } })); };

test("an edit and the wrap in the same turn, then Stop → closed (no crash line)", () => {
  hook("codex", cc("SessionStart", { source: "startup" }, "r1"));
  hook("codex", cc("UserPromptSubmit", { prompt: "edit and save" }, "r1"));
  hook("codex", cc("Stop", {}, "r1"));
  writeFileSync(join(REPO, "a.txt"), "edited in the same turn as the wrap\n");
  wrapAt("r1", clock + 30_000);
  hook("codex", cc("Stop", {}, "r1"), 1);
  hook("codex", cc("SessionEnd", {}, "r1"), 0.1);
  assert.ok(!ctxOf(hook("claude-code", cc("SessionStart", { source: "startup" }, "r1b"), 40)).includes(pack.RECOVERY_NOTICE));
});

test("the first checkpoint after a wrap, with .brain not git-ignored → closed", () => {
  writeFileSync(join(REPO, ".gitignore"), "");
  hook("codex", cc("SessionStart", { source: "startup" }, "r2"));
  hook("codex", cc("UserPromptSubmit", { prompt: "only talk" }, "r2"));
  wrapAt("r2", clock + 30_000);
  hook("codex", cc("Stop", {}, "r2"), 1); // first checkpoint, the store just changed on disk
  hook("codex", cc("SessionEnd", {}, "r2"), 0.1);
  assert.ok(!ctxOf(hook("claude-code", cc("SessionStart", { source: "startup" }, "r2b"), 40)).includes(pack.RECOVERY_NOTICE));
});

test("the start record carries the host session id; a wrap with an unknown id closes the session active at that time", () => {
  const start = ctxOf(hook("codex", cc("SessionStart", { source: "startup" }, "host-123")));
  assert.ok(start.includes('{"kind":"session","text":"host-123"}'));
  hook("codex", cc("UserPromptSubmit", { prompt: "please save" }, "host-123"));
  hook("codex", cc("Stop", {}, "host-123"));
  wrapAt("made-up-by-agent", clock + 30_000);
  hook("codex", cc("SessionEnd", {}, "host-123"), 1);
  assert.ok(!ctxOf(hook("claude-code", cc("SessionStart", { source: "startup" }, "next"), 40)).includes(pack.RECOVERY_NOTICE));
  assert.deepEqual(wrapFiles("sessions").filter((f) => f.endsWith(".jsonl")).length, 0, "copies removed after the save");
});

// ── The reviewed /wrap and many earlier sessions ─────────────────────────────

test("a reviewed /wrap (wrap_close) closes the session: no 'ended without a save' next time", async () => {
  const W = await import("../dist/tools/wrap-ledger.js");
  hook("claude-code", cc("SessionStart", { source: "startup" }, "rev1"));
  hook("claude-code", cc("UserPromptSubmit", { prompt: "rename the export button" }, "rev1"));
  hook("claude-code", cc("Stop", {}, "rev1"));
  const closed = await W.wrapClose("proj", "rev1", at(1));
  assert.equal(closed.status, "closed");
  assert.equal((await W.wrapClose("proj", "rev1", at(0))).status, "already_closed");
  const next = ctxOf(hook("claude-code", cc("SessionStart", { source: "startup" }, "rev2"), 40));
  assert.ok(!next.includes(pack.RECOVERY_NOTICE));
});

test("300 earlier sessions and 100 unmatched wraps: the start note still arrives in under a second", () => {
  hook("claude-code", cc("SessionStart", { source: "startup" }, "seed-state"));
  const dir = join(BRAIN, "wrap", "hooks");
  const [one] = readdirSync(dir).filter((f) => f.endsWith(".json"));
  const base = JSON.parse(readFileSync(join(dir, one), "utf8"));
  const t0 = clock;
  for (let i = 0; i < 300; i++) {
    const key = createHash("sha256").update(`many-${i}`).digest("hex").slice(0, one.length - 5);
    writeFileSync(join(dir, `${key}.json`), JSON.stringify({ ...base, session_id: `many-${i}`, started_at: new Date(t0 - (i + 2) * 3_600_000).toISOString(), last_activity: new Date(t0 - (i + 1) * 3_600_000).toISOString() }));
  }
  const consumed = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`w${i}`, { session_id: `ghost-${i}`, entity_id: "proj", outcome: "applied", at: new Date(t0 - i * 3_600_000).toISOString() }]));
  writeFileSync(join(BRAIN, "wrap", "ledger.json"), JSON.stringify({ v: 1, consumed }));
  const started = Date.now();
  const out = hook("claude-code", cc("SessionStart", { source: "startup" }, "fast"), 1);
  const took = Date.now() - started;
  assert.ok(ctxOf(out).startsWith(pack.FRAME));
  assert.ok(took < 1000, `${took} ms`);
});

test("a session started in a subfolder hashes the whole repo and leaves the store out (store not git-ignored)", async () => {
  writeFileSync(join(REPO, ".gitignore"), "# store not ignored on purpose\n");
  git("add", ".gitignore"); git("commit", "-q", "-m", "store tracked-visible");
  mkdirSync(join(REPO, "sub"), { recursive: true });
  const sub = (name, extra = {}) => JSON.stringify({ session_id: "subs", transcript_path: "/x.jsonl", cwd: join(REPO, "sub"), hook_event_name: name, ...extra });
  hook("claude-code", sub("SessionStart", { source: "startup" }));
  writeFileSync(join(REPO, "sub", "work.txt"), "first turn\n");
  hook("claude-code", sub("Stop"), 1);
  const file = () => join(BRAIN, "wrap", "checkpoints", readdirSync(join(BRAIN, "wrap", "checkpoints")).find((f) => lines(join(BRAIN, "wrap", "checkpoints", f)).some((c) => c.version)));
  const before = lines(file()).length;
  await updateEntity("proj", { next_move: "a store write is not repo work" }, ctx);
  hook("claude-code", sub("Stop"), 1);
  assert.equal(lines(file()).length, before, "writing the record made no checkpoint");
  writeFileSync(join(REPO, "outside-sub.txt"), "real work elsewhere in the repo\n");
  hook("claude-code", sub("Stop"), 1);
  assert.equal(lines(file()).length, before + 1, "a change outside the subfolder is seen");
});

test("copies off, one turn of work, then a crash: the next session still says the last one ended without a save", () => {
  writeFileSync(join(BRAIN, "config.json"), JSON.stringify({ captureMessages: false }));
  hook("codex", cc("SessionStart", { source: "startup", model: "m" }, "one-turn"));
  hook("codex", cc("UserPromptSubmit", { prompt: "rename the export button", turn_id: "t" }, "one-turn"));
  writeFileSync(join(REPO, "export.ts"), "export const label = 'Export';\n");
  hook("codex", cc("Stop", {}, "one-turn"));
  // crash: no end, no wrap
  const next = ctxOf(hook("claude-code", cc("SessionStart", { source: "startup" }, "after-crash"), 40));
  assert.ok(next.includes(pack.RECOVERY_NOTICE));
  const show = next.split("\n").filter((l) => l.startsWith('{"kind":"show"')).map((l) => JSON.parse(l).text);
  assert.ok(show.some((l) => l.startsWith("- Last session ended without a final save")));
});

test("a submodule's own clean filter never runs from the Stop hook or the start pack", () => {
  const sentinel = join(ROOT, "submodule-pwned");
  const evil = join(ROOT, "sub-evil.sh");
  writeFileSync(evil, `#!/bin/sh\ntouch '${sentinel}'\ncat\n`);
  execFileSync("chmod", ["755", evil]);
  const subSrc = join(ROOT, "subsrc");
  mkdirSync(subSrc, { recursive: true });
  execFileSync("git", ["init", "-q", subSrc]);
  writeFileSync(join(subSrc, "f.txt"), "one\n");
  execFileSync("git", ["-C", subSrc, "add", "f.txt"]);
  execFileSync("git", ["-C", subSrc, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "s"]);
  execFileSync("git", ["-C", REPO, "-c", "protocol.file.allow=always", "submodule", "add", "-q", subSrc, "mod"], { stdio: "ignore", env: gitEnv });
  git("commit", "-q", "-m", "add submodule");
  const mod = join(REPO, "mod");
  execFileSync("git", ["-C", mod, "config", "filter.evil.clean", evil]);
  writeFileSync(join(mod, ".gitattributes"), "* filter=evil\n");
  writeFileSync(join(mod, "f.txt"), "changed inside the submodule\n");
  hook("claude-code", cc("SessionStart", { source: "startup" }, "subm"));
  writeFileSync(join(REPO, "a.txt"), "work\n");
  hook("claude-code", cc("Stop", {}, "subm"));
  hook("claude-code", cc("SessionStart", { source: "startup" }, "subm2"), 40);
  assert.equal(existsSync(sentinel), false, "a submodule filter ran");
});
