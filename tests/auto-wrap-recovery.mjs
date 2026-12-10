// Automatic wrap that actually saves. The PreCompact and SessionEnd hooks only
// write checkpoints, and Claude Code's SessionEnd cannot run a model when a
// window closes. Two paths save:
//  - after a compaction, the start note the agent gets asks for the automatic
//    wrap while the session has unsaved work (the agent writes it, Undo);
//  - a session that ended without a final save is saved by the next
//    session's start, server side, as a content-free record with Undo
//    (routine bookkeeping only; the kept messages still wait for keep-or-drop
//    in /start).
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, realpathSync, readdirSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";

const BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "brain-os.js");
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "brain-autowrap-rec-")));
const REPO = join(ROOT, "repo");
const BRAIN = join(REPO, ".brain");
process.env.BRAIN_DIR = BRAIN;
process.env.BRAIN_OS_CONFIG_DIR = join(ROOT, "config");
delete process.env.BRAIN_EMBEDDINGS;

const H = await import("../dist/hooks.js");
const W = await import("../dist/tools/wrap-ledger.js");
const { updateEntity } = await import("../dist/tools/entity-update.js");
const wm = await import("../dist/utils/workspace-map.js");
const pack = await import("../dist/utils/start-pack.js");
const { createLocalJsonAdapter } = await import("../dist/storage/local-json.js");
const ctx = { storage: createLocalJsonAdapter() };

const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const git = (...a) => execFileSync("git", ["-C", REPO, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: gitEnv });
const link = () => wm.writeMap({ version: 1, entries: [{ path: REPO, entity_id: "proj", store: BRAIN, kind: "git", repo: wm.repoIdentity(REPO), confirmed_at: "x" }] });
let clock = Date.parse("2026-11-27T10:00:00Z");
const at = (mins = 1) => new Date((clock += mins * 60_000));
const cc = (name, extra = {}, sid = "s1") => JSON.stringify({ session_id: sid, transcript_path: "/x.jsonl", cwd: REPO, hook_event_name: name, ...extra });
const hook = (input, mins = 1) => H.runHook("claude-code", input, { now: at(mins) });
const hookAsync = (input, mins = 1) => H.runHookAsync("claude-code", input, { now: at(mins) });
const ctxOf = (out) => { const o = JSON.parse(out); return o.additional_context ?? o.hookSpecificOutput?.additionalContext ?? ""; };
const dataOf = (c) => c.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
const shows = (c) => dataOf(c).filter((l) => l.kind === "show").map((l) => l.text);
const entity = () => JSON.parse(readFileSync(join(BRAIN, "entities", "proj.json"), "utf8"));
const ledger = () => JSON.parse(readFileSync(join(BRAIN, "wrap", "ledger.json"), "utf8"));
const wrapRecords = () => readdirSync(join(BRAIN, "sessions")).filter((f) => /^(auto)?wrap-wb-/.test(f));
const SAID = ["move the export button to the toolbar", "keep the old shortcut for a week", "ask the designer about the colours"];

/** A session that talks, makes no commit in this checkout, and the window closes. */
function closedWindowSession(sid = "s1", { end = true } = {}) {
  hook(cc("SessionStart", { source: "startup" }, sid));
  for (const p of SAID) { hook(cc("UserPromptSubmit", { prompt: p }, sid)); hook(cc("Stop", {}, sid)); }
  if (end) hook(cc("SessionEnd", { reason: "prompt_input_exit" }, sid));
}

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

test("before: a closed window leaves the session unsaved; nothing in the hooks ever asks for or makes a wrap", () => {
  closedWindowSession();
  // the sync runner (the old CLI path) never writes a ledger
  const next = ctxOf(hook(cc("SessionStart", { source: "startup" }, "s2"), 45));
  assert.equal(existsSync(join(BRAIN, "wrap", "ledger.json")), false, "no wrap was ever prepared");
  assert.ok(next.includes(pack.RECOVERY_NOTICE));
  assert.ok(!next.includes(pack.AUTO_SAVED_NOTICE));
});

test("window closed: the next start saves the last session once, content-free, with Undo; the kept messages still wait for keep or drop", async () => {
  closedWindowSession();
  const before = entity();
  const next = ctxOf(await hookAsync(cc("SessionStart", { source: "startup" }, "s2"), 45));
  // saved: one session record, recorded as "recovered" for the earlier session
  const recs = wrapRecords();
  assert.equal(recs.length, 1, recs.join(","));
  const rec = JSON.parse(readFileSync(join(BRAIN, "sessions", recs[0]), "utf8"));
  assert.equal(rec.type, "auto_wrap_summary");
  assert.equal(rec.trigger, "recovered");
  assert.equal(rec.session_id, "s1");
  assert.match(rec.summary, /3 of your messages/);
  for (const p of SAID) assert.ok(!rec.summary.includes(p), "never the person's words");
  const consumed = Object.values(ledger().consumed);
  assert.equal(consumed.length, 1);
  assert.equal(consumed[0].trigger, "recovered");
  assert.equal(consumed[0].session_id, "s1");
  // routine only: next step and open items untouched, no progress line without commits
  const now = entity();
  assert.equal(now.next_move, before.next_move);
  assert.deepEqual(now.open_questions, before.open_questions);
  assert.equal(now.evidence_of_progress, before.evidence_of_progress);
  // the start note says so, with its Undo, and still carries the kept messages
  const data = dataOf(next);
  const line = data.find((l) => l.kind === "auto_saved");
  assert.ok(line, next);
  const batch = line.text.match(/batch (wb-[0-9a-f]{24})/)[1];
  assert.ok(next.includes(pack.AUTO_SAVED_NOTICE));
  assert.ok(next.includes(pack.RECOVERY_NOTICE));
  assert.ok(data.some((l) => l.kind === "crashed_session" && l.text.startsWith("session s1")));
  assert.equal(data.filter((l) => l.kind === "said").length, 3);
  assert.ok(shows(next).some((t) => t.startsWith("- Last session ended without a final save; BrainOS saved 1 thing from it · Undo")), shows(next).join("\n"));
  // once: a later start neither saves again nor loses the line
  const third = ctxOf(await hookAsync(cc("SessionStart", { source: "startup" }, "s3"), 5));
  assert.equal(wrapRecords().length, 1);
  assert.ok(dataOf(third).some((l) => l.kind === "auto_saved"));
  // Undo, then no save comes back
  const u = await W.wrapUndo(batch);
  assert.equal(u.status, "undone");
  const fourth = ctxOf(await hookAsync(cc("SessionStart", { source: "startup" }, "s4"), 5));
  assert.ok(!dataOf(fourth).some((l) => l.kind === "auto_saved"));
  assert.equal(JSON.parse(readFileSync(join(BRAIN, "sessions", recs[0]), "utf8")).status, "undone");
  assert.equal(Object.values(ledger().batches).length, 0);
  assert.ok(fourth.includes(pack.RECOVERY_NOTICE), "the review still shows until wrap_close");
  // the reviewed close still ends it: its own record, separate from the recovered save's
  assert.equal((await W.wrapClose("proj", "s1", at(1))).status, "closed");
  const closed = Object.values(ledger().consumed).find((c) => c.session_id === "s1" && c.reviewed);
  assert.equal(closed.trigger, undefined);
  assert.equal(closed.outcome, "applied");
  assert.ok(!ctxOf(await hookAsync(cc("SessionStart", { source: "startup" }, "s5"), 5)).includes(pack.RECOVERY_NOTICE));
});

test("crash with no end event (idle 30 min) and commits made: saved with a progress line naming the commits; the repo snapshot is kept", async () => {
  hook(cc("SessionStart", { source: "startup" }, "s1"));
  hook(cc("UserPromptSubmit", { prompt: "add the export" }, "s1"));
  writeFileSync(join(REPO, "b.txt"), "two\n");
  git("add", "b.txt"); git("commit", "-q", "-m", "export");
  writeFileSync(join(REPO, "c.txt"), "three\n");
  git("add", "c.txt"); git("commit", "-q", "-m", "export tests");
  hook(cc("Stop", {}, "s1"));
  const head = git("rev-parse", "HEAD").trim();
  const snapsBefore = JSON.stringify(entity().provenance?.repo_snapshots ?? null);
  // no SessionEnd: the window crashed
  const out = await hookAsync(cc("SessionStart", { source: "startup" }, "s2"), 40);
  const e = entity();
  // the save never retakes the next step's repo snapshot, so the start note still says the repo is ahead
  assert.equal(JSON.stringify(e.provenance?.repo_snapshots ?? null), snapsBefore, "repo snapshot unchanged");
  assert.ok(dataOf(ctxOf(out)).some((l) => l.kind === "repo" && /2 commits ahead/.test(l.text)), ctxOf(out));
  assert.match(e.evidence_of_progress ?? "", new RegExp(`2 new commits on (master|main) in the last Claude Code session, up to ${head.slice(0, 12)}`));
  // "new commits", never "made" (a pull of others' commits dated inside the session counts too)
  const rec = wrapRecords().map((f) => JSON.parse(readFileSync(join(BRAIN, "sessions", f), "utf8"))).find((r) => r.session_id === "s1");
  assert.match(rec.summary, /2 new commits on (master|main) during it/);
  assert.doesNotMatch(rec.summary, /made/);
  assert.equal(e.next_move, "finish the tests");
  assert.ok(shows(ctxOf(out)).some((t) => t.includes("BrainOS saved 2 things from it · Undo")));
});

test("a live session (active in the last 30 minutes, not ended) is not saved; once it has been quiet over 30 minutes the next start saves it", async () => {
  closedWindowSession("s1", { end: false });
  await hookAsync(cc("SessionStart", { source: "startup" }, "s2"), 5);
  assert.equal(wrapRecords().length, 0);
  await hookAsync(cc("SessionStart", { source: "startup" }, "s3"), 40);
  assert.equal(wrapRecords().length, 1, "saved once it is quiet");
  assert.equal(JSON.parse(readFileSync(join(BRAIN, "sessions", wrapRecords()[0]), "utf8")).session_id, "s1");
});

test("a window quiet for 40 minutes is saved by another window's start, and its own wrap is still prepared and applied afterwards", async () => {
  closedWindowSession("s1", { end: false });
  await hookAsync(cc("SessionStart", { source: "startup" }, "s2"), 40);
  assert.equal(wrapRecords().length, 1);
  // s1 was alive: its long turn ends and it wraps, with no new prompt and no BrainOS write since
  const prep = await W.wrapPrepare("proj", "s1", at(1));
  assert.equal(prep.status, "prepared", JSON.stringify(prep));
  const out = await W.applyRoutineWrap({ prepare_id: prep.prepare_id, entity_id: "proj", session_id: "s1", trigger: "precompact", next_move: "Ship it" }, at(1));
  assert.equal(out.status, "applied", JSON.stringify(out));
});

test("a turn still running (a prompt with no Stop) is not saved after 40 minutes; after 6 hours it is", async () => {
  hook(cc("SessionStart", { source: "startup" }, "s1"));
  hook(cc("UserPromptSubmit", { prompt: "run the long migration" }, "s1"));
  await hookAsync(cc("SessionStart", { source: "startup" }, "s2"), 40);
  assert.equal(wrapRecords().length, 0, "mid-turn: still running");
  await hookAsync(cc("SessionStart", { source: "startup" }, "s3"), 6 * 60);
  assert.equal(wrapRecords().length, 1);
});

test("a session wrapped after a compaction that then crashes is still saved by the next start", async () => {
  hook(cc("SessionStart", { source: "startup" }, "s1"));
  hook(cc("UserPromptSubmit", { prompt: "rename the export button" }, "s1"));
  hook(cc("Stop", {}, "s1"));
  const prep = await W.wrapPrepare("proj", "s1", at(1));
  assert.equal((await W.applyRoutineWrap({ prepare_id: prep.prepare_id, entity_id: "proj", session_id: "s1", trigger: "precompact", session_summary: "Renamed it." }, at(1))).status, "applied");
  hook(cc("UserPromptSubmit", { prompt: "now the import button" }, "s1"));
  hook(cc("Stop", {}, "s1"));
  hook(cc("SessionEnd", { reason: "prompt_input_exit" }, "s1"));
  const before = wrapRecords().length;
  const r = await H.saveRecoveredSession("claude-code", cc("SessionStart", { source: "startup" }, "s2"), { now: at(5) });
  assert.equal(r.status, "applied", JSON.stringify(r));
  assert.equal(wrapRecords().length, before + 1);
});

test("a crashed session followed by a quick restart that also ends unsaved: the next start saves both (at most 3)", async () => {
  closedWindowSession("crashed", { end: false });
  hook(cc("SessionStart", { source: "startup" }, "quick"), 5); // restart within 30 minutes: crashed still counts as live
  hook(cc("UserPromptSubmit", { prompt: "where was I" }, "quick"));
  hook(cc("Stop", {}, "quick"));
  hook(cc("SessionEnd", { reason: "prompt_input_exit" }, "quick"));
  await hookAsync(cc("SessionStart", { source: "startup" }, "later"), 45);
  const ids = wrapRecords().map((f) => JSON.parse(readFileSync(join(BRAIN, "sessions", f), "utf8")).session_id).sort();
  assert.deepEqual(ids, ["crashed", "quick"]);
  // cap: five unsaved sessions, one start saves three
  for (const sid of ["a", "b", "c", "d", "e"]) { hook(cc("SessionStart", { source: "startup" }, sid), 1); hook(cc("UserPromptSubmit", { prompt: `p ${sid}` }, sid)); hook(cc("SessionEnd", { reason: "x" }, sid)); }
  await hookAsync(cc("SessionStart", { source: "startup" }, "cap"), 5);
  assert.equal(wrapRecords().length, 2 + 3);
});

test("a checkout of another branch, or a pull of older commits, is not counted as commits made", async () => {
  const old = { ...gitEnv, GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z", GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z" };
  const g = (...a) => execFileSync("git", ["-C", REPO, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: gitEnv });
  const gOld = (...a) => execFileSync("git", ["-C", REPO, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: old });
  const base = g("rev-parse", "--abbrev-ref", "HEAD").trim();
  // "big": three recent commits made before the session, elsewhere
  g("checkout", "-q", "-b", "big");
  for (const n of [1, 2, 3]) { writeFileSync(join(REPO, `big${n}.txt`), `${n}\n`); g("add", `big${n}.txt`); g("commit", "-q", "-m", `big ${n}`); }
  // "oldbig": two old commits, to be pulled into "pulled"
  g("checkout", "-q", base);
  gOld("checkout", "-q", "-b", "oldbig");
  for (const n of [1, 2]) { writeFileSync(join(REPO, `old${n}.txt`), `${n}\n`); gOld("add", `old${n}.txt`); gOld("commit", "-q", "-m", `old ${n}`); }
  g("checkout", "-q", base);
  g("branch", "-q", "pulled");
  // session 1: only checks out "big"
  hook(cc("SessionStart", { source: "startup" }, "s1"));
  hook(cc("UserPromptSubmit", { prompt: "look at big" }, "s1"));
  g("checkout", "-q", "big");
  hook(cc("Stop", {}, "s1"));
  hook(cc("SessionEnd", { reason: "x" }, "s1"));
  await hookAsync(cc("SessionStart", { source: "startup" }, "s2"), 45);
  let rec = JSON.parse(readFileSync(join(BRAIN, "sessions", wrapRecords()[0]), "utf8"));
  assert.match(rec.summary, /HEAD moved to [0-9a-f]{12}/);
  assert.doesNotMatch(rec.summary, /new commits?/);
  assert.equal(entity().evidence_of_progress ?? "", "", "no progress line");
  // session 3: on "pulled" (same branch at both ends), a fast-forward to older commits
  g("checkout", "-q", "pulled");
  hook(cc("SessionStart", { source: "startup" }, "s3"), 1);
  hook(cc("UserPromptSubmit", { prompt: "pull" }, "s3"));
  g("merge", "-q", "--ff-only", "oldbig");
  hook(cc("Stop", {}, "s3"));
  hook(cc("SessionEnd", { reason: "x" }, "s3"));
  await hookAsync(cc("SessionStart", { source: "startup" }, "s4"), 45);
  rec = wrapRecords().map((f) => JSON.parse(readFileSync(join(BRAIN, "sessions", f), "utf8"))).find((r) => r.session_id === "s3");
  assert.ok(rec, "s3 saved");
  assert.doesNotMatch(rec.summary, /new commits?/);
  assert.equal(entity().evidence_of_progress ?? "", "");
});

test("autoWrap: false → the next start saves nothing", async () => {
  writeFileSync(join(BRAIN, "config.json"), JSON.stringify({ autoWrap: false }));
  closedWindowSession();
  const next = ctxOf(await hookAsync(cc("SessionStart", { source: "startup" }, "s2"), 45));
  assert.equal(wrapRecords().length, 0);
  assert.ok(next.includes(pack.RECOVERY_NOTICE));
  assert.ok(!next.includes(pack.AUTO_SAVED_NOTICE));
});

test("the save happens only on this folder's store: a process on another store (holding the same project id) saves nothing", async () => {
  closedWindowSession();
  const other = join(ROOT, "other-store");
  for (const d of ["entities", "decisions", "sessions"]) mkdirSync(join(other, d), { recursive: true });
  writeFileSync(join(other, "entities", "proj.json"), JSON.stringify({ id: "proj", name: "Proj elsewhere", type: "project", mode: "active", next_move: "untouched" }));
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `
    const H = await import(${JSON.stringify(join(dirname(BIN), "..", "dist", "hooks.js"))});
    const out = await H.saveRecoveredSession("claude-code", process.argv[1], { now: new Date(${clock + 45 * 60_000}) });
    process.stdout.write(JSON.stringify(out));
  `, cc("SessionStart", { source: "startup" }, "s2")], { env: { ...process.env, BRAIN_DIR: other, DO_NOT_TRACK: "1", HOME: ROOT, BRAINOS_EXTRACT_SPAWN: "0" }, encoding: "utf8", timeout: 20000 });
  assert.equal(JSON.parse(r.stdout).status, "skipped", r.stderr);
  assert.equal(wrapRecords().length, 0);
  assert.equal(existsSync(join(other, "wrap", "ledger.json")), false, "no ledger on the other store");
  assert.deepEqual(readdirSync(join(other, "sessions")), [], "no session record on the other store");
  assert.equal(JSON.parse(readFileSync(join(other, "entities", "proj.json"), "utf8")).next_move, "untouched");
});

test("two starts at once (four CLI children): one save, one record, one batch", async () => {
  closedWindowSession();
  const env = { ...process.env };
  delete env.BRAIN_DIR;
  const { spawn } = await import("node:child_process");
  const run = (sid) => new Promise((res) => {
    const c = spawn(process.execPath, [BIN, "hook", "--tool", "claude-code"], { cwd: ROOT, env: { ...env, DO_NOT_TRACK: "1", HOME: ROOT, BRAINOS_EXTRACT_SPAWN: "0" } });
    c.stdin.end(cc("SessionStart", { source: "startup" }, sid));
    c.on("exit", res);
  });
  await Promise.all(["w1", "w2", "w3", "w4"].map(run));
  assert.equal(wrapRecords().length, 1);
  const L = ledger();
  assert.equal(Object.values(L.consumed).filter((c) => c.trigger === "recovered").length, 1);
  assert.equal(Object.keys(L.batches).length, 1);
});

test("Cursor: the recovered save runs at the first prompt (Cursor's sessionStart delivers nothing)", async () => {
  closedWindowSession();
  const curIn = (name, extra = {}, cid = "c1") => JSON.stringify({ conversation_id: cid, generation_id: "", session_id: cid, hook_event_name: name, cursor_version: "3.27.22", workspace_roots: [REPO], ...extra });
  await H.runHookAsync("cursor", curIn("sessionStart"), { now: at(45) });
  assert.equal(wrapRecords().length, 0, "sessionStart only prepares");
  const out = await H.runHookAsync("cursor", curIn("beforeSubmitPrompt", { prompt: "hi" }), { now: at(1) });
  assert.equal(wrapRecords().length, 1);
  assert.ok(dataOf(ctxOf(out)).some((l) => l.kind === "auto_saved"));
});

test("Codex and Cursor: after a compaction the next prompt's context asks for the automatic wrap", () => {
  const curIn = (name, extra = {}) => JSON.stringify({ conversation_id: "cz", generation_id: "", session_id: "cz", hook_event_name: name, cursor_version: "3.27.22", workspace_roots: [REPO], ...extra });
  H.runHook("cursor", curIn("sessionStart"), { now: at(1) });
  H.runHook("cursor", curIn("beforeSubmitPrompt", { prompt: "rename it" }), { now: at(1) });
  H.runHook("cursor", curIn("stop"), { now: at(1) });
  H.runHook("cursor", curIn("preCompact"), { now: at(1) });
  assert.ok(ctxOf(H.runHook("cursor", curIn("beforeSubmitPrompt", { prompt: "go on" }), { now: at(1) })).includes(H.AUTO_WRAP_AFTER_COMPACT));
  const cx = (name, extra = {}) => JSON.stringify({ session_id: "cx", transcript_path: "/x.jsonl", cwd: REPO, hook_event_name: name, ...extra });
  H.runHook("codex", cx("SessionStart", { source: "startup" }), { now: at(1) });
  H.runHook("codex", cx("UserPromptSubmit", { prompt: "rename it" }), { now: at(1) });
  H.runHook("codex", cx("Stop"), { now: at(1) });
  H.runHook("codex", cx("PreCompact", { trigger: "auto" }), { now: at(1) });
  assert.ok(ctxOf(H.runHook("codex", cx("UserPromptSubmit", { prompt: "go on" }), { now: at(1) })).includes(H.AUTO_WRAP_AFTER_COMPACT));
});

test("the CLI hook (no BRAIN_DIR, as Claude Code runs it) binds the folder's store and saves", () => {
  closedWindowSession();
  const env = { ...process.env };
  delete env.BRAIN_DIR;
  // the CLI uses the wall clock: the session above ran on the test clock (in the past), so it is long idle
  const r = spawnSync(process.execPath, [BIN, "hook", "--tool", "claude-code"], { input: cc("SessionStart", { source: "startup" }, "s2"), cwd: ROOT, env: { ...env, DO_NOT_TRACK: "1", HOME: ROOT, BRAINOS_EXTRACT_SPAWN: "0" }, encoding: "utf8", timeout: 20000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(wrapRecords().length, 1);
  assert.ok(dataOf(ctxOf(r.stdout)).some((l) => l.kind === "auto_saved"));
});

test("after a compaction with unsaved work the agent is asked for the automatic wrap; a read-only check in between does not cancel it; once saved it is not asked again; new words make the next wrap prepare and apply", async () => {
  hook(cc("SessionStart", { source: "startup" }, "s1"));
  hook(cc("UserPromptSubmit", { prompt: "rename the export button" }, "s1"));
  hook(cc("Stop", {}, "s1"));
  hook(cc("PreCompact", { trigger: "auto" }, "s1"));
  const anchor = ctxOf(hook(cc("SessionStart", { source: "compact" }, "s1")));
  assert.ok(anchor.includes(H.AUTO_WRAP_AFTER_COMPACT), anchor);
  assert.ok(dataOf(anchor).some((l) => l.kind === "session" && l.text === "s1"), "the session id the ask points to");
  // the agent follows it: prepare, a decision_check (an audit line for the project), then the wrap
  const prep = await W.wrapPrepare("proj", "s1", at(1));
  assert.equal(prep.status, "prepared");
  appendFileSync(join(BRAIN, "audit.jsonl"), JSON.stringify({ timestamp: new Date(clock).toISOString(), tool: "decision_check", entity_id: "proj", action: "check", summary: "x", before: null, after: null, session_id: null }) + "\n");
  const out = await W.applyRoutineWrap({ prepare_id: prep.prepare_id, entity_id: "proj", session_id: "s1", trigger: "precompact", next_move: "Ship the toolbar export", session_summary: "Renamed the export button." }, at(1));
  assert.equal(out.status, "applied", JSON.stringify(out));
  assert.equal(entity().next_move, "Ship the toolbar export");
  // the next compaction with nothing new: no ask
  hook(cc("PreCompact", { trigger: "auto" }, "s1"));
  assert.ok(!ctxOf(hook(cc("SessionStart", { source: "compact" }, "s1"))).includes(H.AUTO_WRAP_AFTER_COMPACT));
  // and a second wrap in that state is a no-op
  assert.equal((await W.wrapPrepare("proj", "s1", at(1))).status, "already_wrapped");
  // new words after the wrap (no BrainOS write): asked again, and that wrap is prepared and applied
  hook(cc("UserPromptSubmit", { prompt: "and the import button" }, "s1"));
  hook(cc("Stop", {}, "s1"));
  hook(cc("PreCompact", { trigger: "auto" }, "s1"));
  assert.ok(ctxOf(hook(cc("SessionStart", { source: "compact" }, "s1"))).includes(H.AUTO_WRAP_AFTER_COMPACT));
  const prep2 = await W.wrapPrepare("proj", "s1", at(1));
  assert.equal(prep2.status, "prepared", JSON.stringify(prep2));
  const out2 = await W.applyRoutineWrap({ prepare_id: prep2.prepare_id, entity_id: "proj", session_id: "s1", trigger: "precompact", next_move: "Ship the import button too" }, at(1));
  assert.equal(out2.status, "applied", JSON.stringify(out2));
  assert.equal(entity().next_move, "Ship the import button too");
});

test("after a compaction with autoWrap: false, or with nothing said or changed, there is no ask", () => {
  hook(cc("SessionStart", { source: "startup" }, "quiet"));
  hook(cc("PreCompact", { trigger: "auto" }, "quiet"));
  assert.ok(!ctxOf(hook(cc("SessionStart", { source: "compact" }, "quiet"))).includes(H.AUTO_WRAP_AFTER_COMPACT));
  writeFileSync(join(BRAIN, "config.json"), JSON.stringify({ autoWrap: false }));
  hook(cc("SessionStart", { source: "startup" }, "off"));
  hook(cc("UserPromptSubmit", { prompt: "rename it" }, "off"));
  hook(cc("PreCompact", { trigger: "auto" }, "off"));
  assert.ok(!ctxOf(hook(cc("SessionStart", { source: "compact" }, "off"))).includes(H.AUTO_WRAP_AFTER_COMPACT));
});

test("an Undo of the recovered save after the reviewed close never reopens the session", async () => {
  closedWindowSession();
  const next = ctxOf(await hookAsync(cc("SessionStart", { source: "startup" }, "s2"), 45));
  const batch = dataOf(next).find((l) => l.kind === "auto_saved").text.match(/batch (wb-[0-9a-f]{24})/)[1];
  await W.wrapClose("proj", "s1", at(1));
  assert.equal((await W.wrapUndo(batch)).status, "undone");
  const later = ctxOf(await hookAsync(cc("SessionStart", { source: "startup" }, "s3"), 5));
  assert.ok(!later.includes(pack.RECOVERY_NOTICE), later);
  assert.equal(wrapRecords().length, 1, "and no second save");
});

test("a reviewed close of a session whose automatic wrap was undone closes it (outcome applied)", async () => {
  hook(cc("SessionStart", { source: "startup" }, "s1"));
  hook(cc("UserPromptSubmit", { prompt: "rename it" }, "s1"));
  hook(cc("Stop", {}, "s1"));
  const prep = await W.wrapPrepare("proj", "s1", at(1));
  const out = await W.applyRoutineWrap({ prepare_id: prep.prepare_id, entity_id: "proj", session_id: "s1", trigger: "precompact", next_move: "x" }, at(1));
  assert.equal((await W.wrapUndo(out.batch_id, at(1))).status, "undone");
  await W.wrapClose("proj", "s1", at(1));
  const c = Object.values(ledger().consumed).find((x) => x.session_id === "s1" && x.reviewed);
  assert.equal(c.outcome, "applied");
  hook(cc("SessionEnd", { reason: "x" }, "s1"));
  assert.ok(!ctxOf(hook(cc("SessionStart", { source: "startup" }, "s2"), 45)).includes(pack.RECOVERY_NOTICE));
});

test("a completed full read of the audit file saves the cursor at once, so the next process does not read it all again", async () => {
  mkdirSync(join(BRAIN, "wrap"), { recursive: true });
  const lines = Array.from({ length: 200 }, (_, i) => JSON.stringify({ timestamp: new Date(clock).toISOString(), tool: "entity_update", entity_id: `e${i % 7}`, action: "u", summary: "x", before: null, after: null, session_id: null })).join("\n") + "\n";
  appendFileSync(join(BRAIN, "audit.jsonl"), lines);
  W._forgetAuditIndex();
  try { rmSync(join(BRAIN, "wrap", "audit-index.json")); } catch {}
  const w = await W.sourceWatermark("e1");
  assert.ok(existsSync(join(BRAIN, "wrap", "audit-index.json")), "saved without a wrap commit");
  W._forgetAuditIndex(); // a new process
  const scans = W._auditIndexStats.fullScans;
  assert.equal(await W.sourceWatermark("e1"), w);
  assert.equal(W._auditIndexStats.fullScans, scans, "resumed, no second full read");
});

test("every shared tool that writes project state, between prepare and wrap, makes it stale", async () => {
  const { MUTATING_TOOLS } = await import("../dist/tools/wrap-check.js");
  for (const tool of MUTATING_TOOLS) {
    const prep = await W.wrapPrepare("proj", `s-${tool}`, at(1));
    assert.equal(prep.status, "prepared");
    appendFileSync(join(BRAIN, "audit.jsonl"), JSON.stringify({ timestamp: new Date(clock).toISOString(), tool, entity_id: "proj", action: "x", summary: "x", before: null, after: null, session_id: null }) + "\n");
    const out = await W.applyRoutineWrap({ prepare_id: prep.prepare_id, entity_id: "proj", session_id: `s-${tool}`, trigger: "manual-no-review", next_move: `after ${tool}` }, at(1));
    assert.equal(out.status, "stale", tool);
  }
});

// ── Several sessions, long turns, the read position, the counted tools ──────────

/** A session that makes one commit and closes its window. */
function sessionWithCommit(sid, file) {
  hook(cc("SessionStart", { source: "startup" }, sid), 1);
  hook(cc("UserPromptSubmit", { prompt: `work in ${sid}` }, sid));
  writeFileSync(join(REPO, file), `${sid}\n`);
  git("add", file); git("commit", "-q", "-m", sid);
  hook(cc("Stop", {}, sid));
  hook(cc("SessionEnd", { reason: "x" }, sid));
}

test("two unsaved sessions with commits: saved oldest first, and the Undo on the start note (the newest's) is not refused", async () => {
  sessionWithCommit("old", "old.txt");
  sessionWithCommit("new", "new.txt");
  const out = ctxOf(await hookAsync(cc("SessionStart", { source: "startup" }, "third"), 45));
  const line = dataOf(out).find((l) => l.kind === "auto_saved");
  assert.ok(line, out);
  assert.ok(dataOf(out).some((l) => l.kind === "crashed_session" && l.text.startsWith("session new")));
  const batch = line.text.match(/batch (wb-[0-9a-f]{24})/)[1];
  assert.equal(wrapRecords().length, 2);
  const u = await W.wrapUndo(batch, at(1));
  assert.equal(u.status, "undone", JSON.stringify(u));
});

test("a session saved while idle that carries on, commits and crashes is saved again, with its progress line", async () => {
  closedWindowSession("s1", { end: false }); // talks, then idle
  await hookAsync(cc("SessionStart", { source: "startup" }, "s2"), 40);
  assert.equal(wrapRecords().length, 1, "saved while idle");
  // s1 was alive: it carries on, makes 2 commits, then the window crashes
  hook(cc("UserPromptSubmit", { prompt: "carry on" }, "s1"));
  for (const n of [1, 2]) { writeFileSync(join(REPO, `more${n}.txt`), `${n}\n`); git("add", `more${n}.txt`); git("commit", "-q", "-m", `more ${n}`); }
  hook(cc("Stop", {}, "s1"));
  const out = ctxOf(await hookAsync(cc("SessionStart", { source: "startup" }, "s3"), 40));
  const recs = wrapRecords().map((f) => JSON.parse(readFileSync(join(BRAIN, "sessions", f), "utf8"))).filter((r) => r.session_id === "s1");
  assert.equal(recs.length, 2, "a second record for the rest of the session");
  assert.match(entity().evidence_of_progress ?? "", /2 new commits on/);
  // the start note's Undo is the second save's (it covers the session's end)
  const batch = dataOf(out).find((l) => l.kind === "auto_saved").text.match(/batch (wb-[0-9a-f]{24})/)[1];
  assert.equal(recs.find((r) => r.batch_id === batch)?.summary.includes("2 new commits"), true);
});

test("a long turn is still running when its last event is a compaction (Claude Code) or a tool call (Codex): not saved after 40 minutes", async () => {
  hook(cc("SessionStart", { source: "startup" }, "s1"));
  hook(cc("UserPromptSubmit", { prompt: "run the long migration" }, "s1"));
  hook(cc("PreCompact", { trigger: "auto" }, "s1"));
  hook(cc("SessionStart", { source: "compact" }, "s1"));
  const cx = (name, extra = {}) => JSON.stringify({ session_id: "cx", transcript_path: "/x.jsonl", cwd: REPO, hook_event_name: name, ...extra });
  H.runHook("codex", cx("SessionStart", { source: "startup" }), { now: at(1) });
  H.runHook("codex", cx("UserPromptSubmit", { prompt: "long codex turn" }), { now: at(1) });
  H.runHook("codex", cx("PostToolUse", { tool_name: "shell" }), { now: at(1) });
  await hookAsync(cc("SessionStart", { source: "startup" }, "s2"), 40);
  assert.equal(wrapRecords().length, 0, "both turns still running");
  // the Stop ends the turn: then the 30 minute rule applies
  hook(cc("Stop", {}, "s1"));
  await hookAsync(cc("SessionStart", { source: "startup" }, "s3"), 40);
  assert.ok(wrapRecords().map((f) => JSON.parse(readFileSync(join(BRAIN, "sessions", f), "utf8")).session_id).includes("s1"));
});

test("a saved cursor made with another list of counted tools is read again once", async () => {
  mkdirSync(join(BRAIN, "wrap"), { recursive: true });
  appendFileSync(join(BRAIN, "audit.jsonl"), JSON.stringify({ timestamp: new Date(clock).toISOString(), tool: "decision_check", entity_id: "proj", action: "c", summary: "x", before: null, after: null, session_id: null }) + "\n");
  W._forgetAuditIndex();
  try { rmSync(join(BRAIN, "wrap", "audit-index.json")); } catch {}
  await W.sourceWatermark("proj"); // a full read saves the cursor
  const p = join(BRAIN, "wrap", "audit-index.json");
  const cur = JSON.parse(readFileSync(p, "utf8"));
  assert.equal(typeof cur.tools, "string");
  writeFileSync(p, JSON.stringify({ ...cur, tools: "an older list" }));
  W._forgetAuditIndex();
  const scans = W._auditIndexStats.fullScans;
  await W.sourceWatermark("proj");
  assert.equal(W._auditIndexStats.fullScans, scans + 1, "not resumed");
});

test("wrap_check and the stale watermark count the same tools, and every tool that writes an audit line is either one of them or a read-only check", async () => {
  const { MUTATING_TOOLS } = await import("../dist/tools/wrap-check.js");
  const READ_ONLY = new Set(["context_resolve", "decision_check", "risk_assess", "action_guard"]);
  const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
  const files = readdirSync(SRC, { recursive: true }).filter((f) => String(f).endsWith(".ts")).map((f) => readFileSync(join(SRC, String(f)), "utf8"));
  const audited = new Set(files.flatMap((t) => [...t.matchAll(/\baudit\(\s*"([a-z_]+)"/g)].map((m) => m[1])));
  assert.ok(audited.size > 3, [...audited].join(","));
  for (const t of audited) assert.ok(MUTATING_TOOLS.has(t) || READ_ONLY.has(t), `${t}: counted, or listed as read-only`);
  const line = (tool) => JSON.stringify({ timestamp: new Date(clock).toISOString(), tool, entity_id: "proj", action: "x", summary: "x", before: null, after: null, session_id: "chat" }) + "\n";
  const { checkWrapStatus } = await import("../dist/tools/wrap-check.js");
  for (let i = 0; i < 6; i++) appendFileSync(join(BRAIN, "audit.jsonl"), line("decision_check"));
  const r = await checkWrapStatus(ctx, { session_id: "chat" });
  assert.equal(r.unwrapped_count, 0, "a read-only check is not unwrapped work");
});

test("the reviewed close's record is content-free: ids, times and a reviewed flag only", async () => {
  hook(cc("SessionStart", { source: "startup" }, "s1"));
  hook(cc("UserPromptSubmit", { prompt: "rename it" }, "s1"));
  hook(cc("Stop", {}, "s1"));
  assert.equal((await W.wrapClose("proj", "s1", at(1))).status, "closed");
  const rec = Object.values(ledger().consumed).find((c) => c.session_id === "s1");
  assert.deepEqual(Object.keys(rec).sort(), ["at", "entity_id", "outcome", "reviewed", "session_id", "source_watermark", "store_id"]);
  assert.equal(rec.reviewed, true);
});

test("the start note's auto_saved line and its Undo appear only for a well-formed batch id", () => {
  const base = { said: [], lastSaved: null, session: { id: "s1", tool: "claude-code", lastActivity: null } };
  const e = entity();
  const render = (autoSaved) => pack.renderPack({ entity: e, decisions: [], proposed: [], repo: { relation: "same" }, lastSession: null, route: "B", now: new Date(clock), recovery: { ...base, autoSaved } });
  const good = render({ batch_id: `wb-${"a".repeat(24)}`, count: 2 });
  assert.ok(good.context.includes(pack.AUTO_SAVED_NOTICE));
  assert.ok(good.context.includes(`batch wb-${"a".repeat(24)}`));
  assert.ok(good.visible.some((l) => l.includes("BrainOS saved 2 things from it · Undo")), good.visible.join("\n"));
  const bad = render({ batch_id: "wb-../../x", count: 2 });
  assert.ok(!bad.context.includes(pack.AUTO_SAVED_NOTICE));
  assert.ok(!bad.context.includes("\"auto_saved\""));
  assert.ok(!bad.visible.some((l) => l.includes("Undo")));
});

test("a session the extractor will read: the recovered save writes only its session record, and its Undo still works after the extracted save lands", async () => {
  const home = join(ROOT, "home");
  const transcript = join(home, ".claude", "projects", "repo", "s1.jsonl");
  mkdirSync(dirname(transcript), { recursive: true });
  writeFileSync(transcript, JSON.stringify({ type: "user", message: { role: "user", content: "add the export" } }) + "\n");
  const savedHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const ccT = (name, extra = {}) => JSON.stringify({ session_id: "s1", transcript_path: transcript, cwd: REPO, hook_event_name: name, ...extra });
    hook(ccT("SessionStart", { source: "startup" }));
    hook(ccT("UserPromptSubmit", { prompt: "add the export" }));
    writeFileSync(join(REPO, "b.txt"), "two\n");
    git("add", "b.txt"); git("commit", "-q", "-m", "export");
    hook(ccT("Stop"));
    const progressBefore = entity().evidence_of_progress ?? "";
    const out = ctxOf(await hookAsync(cc("SessionStart", { source: "startup" }, "s2"), 45));
    const batch = dataOf(out).find((l) => l.kind === "auto_saved").text.match(/batch (wb-[0-9a-f]{24})/)[1];
    assert.equal(entity().evidence_of_progress ?? "", progressBefore, "the progress line is left to the extractor");
    const rec = wrapRecords().map((f) => JSON.parse(readFileSync(join(BRAIN, "sessions", f), "utf8"))).find((r) => r.batch_id === batch);
    assert.match(rec.summary, /1 new commit on/);
    // the extractor's save, through the same ledger calls it uses
    const prep = await W.wrapPrepare("proj", "s1", at(1), { kind: "extracted", segment: 100 });
    assert.equal(prep.status, "prepared", JSON.stringify(prep));
    const ex = await W.applyRoutineWrap({ prepare_id: prep.prepare_id, entity_id: "proj", session_id: "s1", trigger: "extracted", session_story: "Added the export.", next_move: "Test the export", evidence_of_progress: "Export added" }, at(1));
    assert.equal(ex.status, "applied", JSON.stringify(ex));
    const u = await W.wrapUndo(batch, at(1));
    assert.equal(u.status, "undone", JSON.stringify(u));
    assert.equal(entity().next_move, "Test the export", "the extracted save stays");
  } finally {
    process.env.HOME = savedHome;
  }
});

test("a session the extractor cannot read keeps its progress line in the recovered save", async () => {
  hook(cc("SessionStart", { source: "startup" }, "s1"));
  hook(cc("UserPromptSubmit", { prompt: "add it" }, "s1"));
  writeFileSync(join(REPO, "b.txt"), "two\n");
  git("add", "b.txt"); git("commit", "-q", "-m", "it");
  hook(cc("Stop", {}, "s1"));
  await hookAsync(cc("SessionStart", { source: "startup" }, "s2"), 45);
  assert.match(entity().evidence_of_progress ?? "", /1 new commit on/);
});

test("an own automatic wrap, then the reviewed close, then Undo of that wrap: the close stays applied", async () => {
  hook(cc("SessionStart", { source: "startup" }, "s1"));
  hook(cc("UserPromptSubmit", { prompt: "rename it" }, "s1"));
  hook(cc("Stop", {}, "s1"));
  const prep = await W.wrapPrepare("proj", "s1", at(1));
  const out = await W.applyRoutineWrap({ prepare_id: prep.prepare_id, entity_id: "proj", session_id: "s1", trigger: "precompact", next_move: "renamed" }, at(1));
  assert.equal(out.status, "applied");
  assert.equal((await W.wrapClose("proj", "s1", at(1))).status, "already_closed");
  assert.equal((await W.wrapUndo(out.batch_id, at(1))).status, "undone");
  const rec = Object.values(ledger().consumed).find((c) => c.session_id === "s1" && c.reviewed);
  assert.equal(rec.outcome, "applied");
});

test("one kept message reads in the singular", () => {
  const st = { tool: "claude-code", session_id: "x", entity_id: "proj", started_at: null, last_activity: null, start_ref: null, last_cp: null };
  assert.match(H.recoveredContent(REPO, BRAIN, "0".repeat(32), st, 1).session_summary, /1 of your messages from it was kept/);
  assert.match(H.recoveredContent(REPO, BRAIN, "0".repeat(32), st, 2).session_summary, /2 of your messages from it were kept/);
});
