// Start pack: selection, serialization, budget, Git check, proposed decisions,
// and context vs visible.
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "brain-pack-")));
const REPO = join(ROOT, "repo");
const BRAIN = join(REPO, ".brain");
process.env.BRAIN_DIR = BRAIN;
process.env.BRAIN_OS_CONFIG_DIR = join(ROOT, "config");
delete process.env.BRAIN_EMBEDDINGS;

const { updateEntity } = await import("../dist/tools/entity-update.js");
const wm = await import("../dist/utils/workspace-map.js");
const pack = await import("../dist/utils/start-pack.js");
const prov = await import("../dist/utils/provenance.js");
const { createLocalJsonAdapter } = await import("../dist/storage/local-json.js");
const storage = createLocalJsonAdapter();
const local = { storage };
const connector = { storage, source: "chatgpt" };
const NOW = new Date("2026-11-20T12:00:00Z");

const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const git = (...args) => execFileSync("git", ["-C", REPO, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: gitEnv });
const decisionsFile = () => join(BRAIN, "decisions", "decisions.json");
const putDecisions = (rows) => writeFileSync(decisionsFile(), JSON.stringify(rows));
const dec = (id, date, text, extra = {}) => ({ id, date, entity_id: "proj", decision: text, why: "because", review_date: "2027-01-01", status: "active", ...extra });
const link = () => wm.writeMap({ version: 1, entries: [{ path: REPO, entity_id: "proj", store: BRAIN, kind: "git", repo: wm.repoIdentity(REPO), confirmed_at: "x" }] });
const run = (opts = {}) => pack.bootstrap(REPO, { now: NOW, ...opts });
const block = (ctx) => {
  const m = /^(`{3,})jsonl\n([\s\S]*?)\n\1$/m.exec(ctx);
  assert.ok(m, "context has one fenced jsonl block");
  return m[2].split("\n").map((l) => JSON.parse(l));
};

beforeEach(() => {
  rmSync(ROOT, { recursive: true, force: true });
  for (const d of ["entities", "decisions", "sessions", "patterns"]) mkdirSync(join(BRAIN, d), { recursive: true });
  writeFileSync(join(REPO, ".gitignore"), ".brain/\n");
  git("init", "-q");
  writeFileSync(join(REPO, "a.txt"), "one\n");
  git("add", "a.txt", ".gitignore");
  git("commit", "-q", "-m", "init");
  putDecisions([]);
});
after(() => rmSync(ROOT, { recursive: true, force: true }));

test("unlinked folder: one static line, no pack, no visible lines", async () => {
  await updateEntity("proj", { next_move: "ship it" }, local);
  const r = run();
  assert.equal(r.status, "notice");
  assert.equal(r.context, wm.RESOLVE_NOTICE.unlinked);
  assert.deepEqual(r.visible, []);
});

test("linked folder: static framing, one escaped data block, record rev; dynamic values only inside the block", async () => {
  link();
  await updateEntity("proj", { name: "Proj ```injected``` \"x\"", next_move: "finish the tests", open_questions: ["half-written PR tests"] }, local);
  const r = run();
  assert.equal(r.status, "ok");
  assert.ok(r.context.startsWith(pack.FRAME));
  const lines = block(r.context);
  assert.equal(lines[0].kind, "project");
  assert.match(lines.find((l) => l.kind === "record").text, /^record rev [0-9a-f]{8}, last_updated /);
  // a fence is longer than any backtick run in the content
  assert.ok(/^````+jsonl$/m.test(r.context));
  // outside the block: only static strings
  const outside = r.context.replace(/^(`{3,})jsonl\n[\s\S]*?\n\1$/m, "");
  assert.ok(!outside.includes("finish the tests") && !outside.includes("Proj"));
});

test("byte cap holds at 1200 / 2400 / 9000 with emoji, CJK, combining marks and escape-heavy text", async () => {
  link();
  const nasty = ["🧪".repeat(80), "漢字テスト".repeat(60), "é".repeat(200), "\"\\\n\t`".repeat(120), "x".repeat(900)];
  await updateEntity("proj", { next_move: nasty.join(" "), open_questions: nasty }, local);
  putDecisions([1, 2, 3, 4].map((i) => dec(`dec-a${i}-0000`, `2026-11-1${i}`, nasty[i % nasty.length])));
  for (const cap of [1200, 2400, 9000]) {
    const r = run({ maxBytes: cap });
    assert.ok(Buffer.byteLength(r.context, "utf8") <= cap, `cap ${cap}: ${Buffer.byteLength(r.context, "utf8")}`);
    if (r.status === "ok") block(r.context); // still valid JSON lines
  }
});

test("a screened blocker withholds next step, decisions and items", async () => {
  link();
  await updateEntity("proj", { blocked: "waiting on bob@example.com to reply", next_move: "deploy", open_questions: ["open item one"] }, local);
  putDecisions([dec("dec-b1-0000", "2026-11-19", "use MIT")]);
  const r = run();
  assert.equal(r.status, "incomplete");
  assert.ok(r.context.includes(pack.INCOMPLETE));
  const kinds = block(r.context).map((l) => l.kind);
  for (const k of ["next", "decision", "item", "blocked", "show"]) assert.ok(!kinds.includes(k), k);
  assert.deepEqual(r.visible, []);
});

test("screened item and secret-shaped next step are omitted and counted", async () => {
  link();
  const fakeToken = ["gh", "p_", "abcdefghijklmnopqrstuvwxyz0123"].join(""); // built at runtime so the repo scan stays clean
  await updateEntity("proj", { next_move: `rotate ${fakeToken}`, open_questions: ["call me at +1 415 555 0100", "plain open item here"] }, local);
  const r = run();
  const lines = block(r.context);
  assert.ok(!r.context.includes("ghp_") && !r.context.includes("555"));
  assert.ok(lines.some((l) => l.kind === "item" && l.text === "plain open item here"));
  assert.match(lines.find((l) => l.kind === "omitted").text, /^2 line\(s\) left out/);
});

test("4 trusted items naming 4 decisions → 3 decisions shown, the 4th marked not shown", async () => {
  link();
  const ids = ["dec-c1-0000", "dec-c2-0000", "dec-c3-0000", "dec-c4-0000"];
  putDecisions(ids.map((id, i) => dec(id, `2026-11-0${i + 1}`, `decision ${i + 1}`)));
  await updateEntity("proj", { next_move: "n", open_questions: ids.map((id, i) => `follow up ${i + 1} on ${id} please`) }, local);
  const lines = block(run({ maxBytes: 9000 }).context);
  assert.equal(lines.filter((l) => l.kind === "decision").length, 3);
  assert.ok(lines.some((l) => l.kind === "item" && l.ref && Object.values(l.ref).includes("not shown")));
});

test("crowding: fifty newer connector items cannot push out the decision an older trusted item names", async () => {
  link();
  putDecisions([dec("dec-d11-0000", "2026-10-01", "late fee is 2%"), dec("dec-new-0001", "2026-11-18", "newest a"), dec("dec-new-0002", "2026-11-17", "newest b"), dec("dec-new-0003", "2026-11-16", "newest c")]);
  await updateEntity("proj", { next_move: "n", open_questions: ["apply dec-d11-0000 to invoices"] }, local);
  await new Promise((r) => setTimeout(r, 5));
  await updateEntity("proj", { open_questions: Array.from({ length: 50 }, (_, i) => `connector note number ${i} about something`) }, connector);
  const lines = block(run({ maxBytes: 9000 }).context);
  assert.ok(lines.some((l) => l.kind === "decision" && l.text === "late fee is 2%"));
});

test("a connector item naming a decision promotes nothing", async () => {
  link();
  putDecisions([dec("dec-e1-0000", "2026-01-01", "old one"), dec("dec-e2-0000", "2026-11-18", "n1"), dec("dec-e3-0000", "2026-11-17", "n2"), dec("dec-e4-0000", "2026-11-16", "n3")]);
  await updateEntity("proj", { next_move: "n" }, local);
  await updateEntity("proj", { open_questions: ["use dec-e1-0000 now"] }, connector);
  const lines = block(run({ maxBytes: 9000 }).context);
  assert.ok(!lines.some((l) => l.kind === "decision" && l.text === "old one"));
  assert.equal(lines.filter((l) => l.kind === "decision").length, 3);
});

test("a superseded reference resolves to its active replacement", async () => {
  link();
  putDecisions([dec("dec-f4-0000", "2026-09-01", "fee 1%", { status: "superseded", superseded_by: "dec-f11-0000" }), dec("dec-f11-0000", "2026-10-01", "fee 2%")]);
  await updateEntity("proj", { next_move: "apply dec-f4-0000" }, local);
  const lines = block(run().context);
  assert.ok(lines.some((l) => l.kind === "decision" && l.text === "fee 2%"));
  assert.ok(!lines.some((l) => l.text === "fee 1%"));
});

test("next step recorded before the newest decision is marked may be outdated", async () => {
  link();
  await updateEntity("proj", { next_move: "old plan" }, local);
  putDecisions([dec("dec-g1-0000", "2099-01-01", "future decision")]);
  const next = block(run().context).find((l) => l.kind === "next");
  assert.equal(next.note, pack.OUTDATED_NOTE);
});

test("proposed decisions: own section, never kind decision, dropped first over the cap", async () => {
  link();
  await updateEntity("proj", { next_move: "n" }, local);
  writeFileSync(join(BRAIN, "sessions", "autowrap-1.json"), JSON.stringify({ id: "autowrap-1", type: "auto_wrap", status: "captured", confirmed: false, entity_id: "proj", created_at: "2026-11-19T10:00:00Z", source: "auto", pending_review: { decisions: [{ decision: "switch to GPL", why: "x" }] } }));
  const lines = block(run().context);
  const i = lines.findIndex((l) => l.kind === "heading");
  assert.equal(lines[i].text, pack.PROPOSED_HEADING);
  assert.equal(lines[i + 1].kind, "proposed");
  assert.ok(!lines.some((l) => l.kind === "decision" && l.text === "switch to GPL"));
  // fill the record so the proposal no longer fits at 1200
  await updateEntity("proj", { open_questions: Array.from({ length: 5 }, (_, k) => `item ${k} ` + "y".repeat(120)) }, local);
  const small = block(run({ maxBytes: 1200 }).context);
  assert.ok(!small.some((l) => l.kind === "proposed"));
  assert.ok(small.some((l) => l.kind === "omitted" && /proposed decision\(s\) left out/.test(l.text)));
});

test("repo check: same, then ahead by commits, then uncommitted change", async () => {
  link();
  await updateEntity("proj", { next_move: "step one" }, local); // linked → snapshot bound to this next step
  assert.equal(block(run().context).find((l) => l.kind === "repo").text, "same as recorded");
  writeFileSync(join(REPO, "b.txt"), "two\n"); git("add", "b.txt"); git("commit", "-q", "-m", "add tests");
  const r = run();
  assert.equal(block(r.context).find((l) => l.kind === "repo").text, "repo is 1 commit ahead of the record");
  assert.ok(r.visible.some((v) => v === "- Repo vs record: the repo is 1 commit ahead (latest: 'add tests')"));
  writeFileSync(join(REPO, "a.txt"), "changed\n");
  assert.match(block(run().context).find((l) => l.kind === "repo").text, /uncommitted or untracked changes differ/);
});

test("a new next step without a snapshot says so", async () => {
  await updateEntity("proj", { next_move: "unlinked step" }, local); // not linked yet → no snapshot
  link();
  assert.equal(block(run().context).find((l) => l.kind === "repo").text, "no repo state recorded for the current next step");
});

test("visible: at most 5 plain lines, fixed first line, no ids; route B puts them in the block, route A does not", async () => {
  link();
  mkdirSync(join(BRAIN, "wrap"), { recursive: true });
  mkdirSync(join(BRAIN, "wrap", "last-session"), { recursive: true });
  writeFileSync(join(BRAIN, "wrap", "last-session", "proj.json"), JSON.stringify({ current: { tool: "codex", at: "2026-11-20T10:00:00Z", session: "x" }, previous: null }));
  putDecisions([dec("dec-h1-0000", "2026-11-19", "keep MIT for the core (dec-h0-0000)")]);
  await updateEntity("proj", { blocked: "waiting on review", next_move: "finish the tests, then ask for review", open_questions: ["link-screen fix"] }, local);
  writeFileSync(join(REPO, "b.txt"), "x\n"); git("add", "b.txt"); git("commit", "-q", "-m", "more");
  const b = run({ route: "B" });
  assert.ok(b.visible.length <= 5);
  assert.equal(b.visible[0], "BrainOS: picking up from your last session in Codex, 2 h ago");
  assert.ok(b.visible.every((v) => !/dec-/.test(v)));
  assert.deepEqual(block(b.context).filter((l) => l.kind === "show").map((l) => l.text), b.visible);
  assert.ok(b.context.endsWith(pack.SHOW_FIRST));
  const a = run({ route: "A" });
  assert.ok(!block(a.context).some((l) => l.kind === "show"));
  assert.ok(a.context.endsWith(pack.SHOWN_ALREADY));
});

test("first install uses the fixed wording word for word", () => {
  const r = pack.renderPack({ entity: { id: "p", name: "p", next_move: "", blocked: null, open_questions: [], last_updated: "2026-11-20", provenance: {} }, decisions: [], proposed: [], repo: { relation: "same" }, lastSession: null, route: "B", firstInstall: true, now: NOW });
  assert.equal(r.visible[0], "BrainOS: picking up from this repo's history (set up just now)");
});

test("a record the reserved part cannot fit gives one static line", () => {
  const r = pack.renderPack({ entity: { id: "p", name: "n".repeat(3000), next_move: "", blocked: null, open_questions: [], last_updated: "x", provenance: {} }, decisions: [], proposed: [], repo: { relation: "same" }, lastSession: null, route: "B", maxBytes: 1200, now: NOW });
  assert.equal(r.status, "too_small");
  assert.equal(r.context, pack.TOO_SMALL);
});

test("relative time wording", () => {
  assert.equal(pack.relativeWhen("2026-11-20T11:59:30Z", NOW), "just now");
  assert.equal(pack.relativeWhen("2026-11-19T12:00:00Z", NOW), "yesterday");
  assert.equal(pack.relativeWhen("2026-11-15T12:00:00Z", NOW), "5 days ago");
  assert.equal(pack.relativeWhen("garbage", NOW), "at an unknown time");
  // date-only = calendar days
  assert.equal(pack.relativeWhen("2026-11-19", NOW), "yesterday");
  assert.equal(pack.relativeWhen("2026-11-20", NOW), "today");
});

test("a blocker never pushes the repo line out of the 5 visible lines (Unfinished goes first)", () => {
  const e = { id: "p", name: "p", next_move: "n step", blocked: "waiting on review", open_questions: ["an open item"], last_updated: "2026-11-20", provenance: {} };
  prov.stampProvenance(null, e, "local", "2026-11-20T11:00:00Z"); // written by a local session
  const d = [{ id: "dec-x1-0000", date: "2026-11-19", entity_id: "p", decision: "keep MIT", why: "", review_date: "", status: "active" }];
  const r = pack.renderPack({ entity: e, decisions: d, proposed: [], repo: { relation: "ahead", ahead: 2, latestSubject: "add tests" }, lastSession: { tool: "cursor", at: "2026-11-20T11:00:00Z" }, route: "B", now: NOW });
  assert.equal(r.visible.length, 5);
  assert.ok(r.visible.some((v) => v.startsWith("- Repo vs record:")));
  assert.ok(r.visible.some((v) => v.startsWith("- Blocked:")));
  assert.ok(!r.visible.some((v) => v.startsWith("- Unfinished:")));
});
