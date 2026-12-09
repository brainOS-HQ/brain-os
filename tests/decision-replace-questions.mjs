// Recording a decision asks "Replace decision X with your new decision?" only
// for a real conflict. Before this fix every
// decision_check caution that was not worded "Shares topic words" / "This
// decision is semantically related" became a held question: keyword-only
// rejected-alternative and "Directional conflict" matches, and combined
// reasons, so one decision_log could hold dozens of questions about unrelated decisions.
// Now: only hard conflicts (severity "conflict", semantic evidence), never an
// id the caller supersedes, at most MAX_REPLACE_QUESTIONS, strongest first.

import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, realpathSync, appendFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "brain-replace-q-")));
const HOME = join(ROOT, "home");
const REPO = join(ROOT, "repo");
const BRAIN = join(REPO, ".brain");
process.env.HOME = HOME;
process.env.BRAIN_DIR = BRAIN;
process.env.BRAIN_OS_CONFIG_DIR = join(ROOT, "config");
delete process.env.BRAIN_EMBEDDINGS;
delete process.env.BRAINOS_EXTRACT;
delete process.env.BRAINOS_HOOK_CHILD;
process.env.CLAUDE_CODE_ENTRYPOINT = "cli";

const DH = await import("../dist/tools/decision-human.js");
const ST = await import("../dist/tools/staged.js");
const EMB = await import("../dist/utils/embeddings.js");
const wm = await import("../dist/utils/workspace-map.js");
const { checkDecision } = await import("../dist/tools/decision-check.js");
const { updateEntity } = await import("../dist/tools/entity-update.js");
const { logDecision } = await import("../dist/tools/decision-log.js");
const { createLocalJsonAdapter } = await import("../dist/storage/local-json.js");

const storage = createLocalJsonAdapter();
const ctx = { storage };
const E = "proj";
const REVIEW = "2027-01-01";
const NOW = new Date();
const iso = (minsAgo) => new Date(NOW.getTime() - minsAgo * 60_000).toISOString();
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const git = (...a) => execFileSync("git", ["-C", REPO, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: gitEnv });
const sk = (tool, sid) => createHash("sha256").update(`${tool}\0${sid}`).digest("hex").slice(0, 32);

beforeEach(async () => {
  delete process.env.BRAIN_EMBEDDINGS;
  EMB.setEmbeddingProviderForTest(null);
  rmSync(ROOT, { recursive: true, force: true });
  for (const d of ["entities", "decisions", "sessions", "patterns", "wrap/hooks"]) mkdirSync(join(BRAIN, d), { recursive: true });
  mkdirSync(join(HOME, ".claude", "projects", "p"), { recursive: true });
  writeFileSync(join(BRAIN, "decisions", "decisions.json"), "[]");
  writeFileSync(join(BRAIN, "patterns", "patterns.json"), "[]");
  writeFileSync(join(REPO, ".gitignore"), ".brain/\n");
  git("init", "-q");
  writeFileSync(join(REPO, "a.txt"), "one\n");
  git("add", "a.txt", ".gitignore");
  git("commit", "-q", "-m", "init");
  wm.writeMap({ version: 1, entries: [{ path: REPO, entity_id: E, store: BRAIN, kind: "git", repo: wm.repoIdentity(REPO), confirmed_at: "x" }] });
  await updateEntity(E, { name: "Proj", next_move: "finish the tests" }, ctx);
});
after(() => { delete process.env.BRAIN_EMBEDDINGS; EMB.setEmbeddingProviderForTest(null); rmSync(ROOT, { recursive: true, force: true }); });

const H = (text, ts = iso(5)) => ({ type: "user", origin: { kind: "human" }, entrypoint: "cli", promptSource: "typed", isSidechain: false, message: { role: "user", content: text }, timestamp: ts });
function session(sid, text) {
  const path = join(HOME, ".claude", "projects", "p", `${sid}.jsonl`);
  appendFileSync(path, JSON.stringify(H(text)) + "\n");
  writeFileSync(join(BRAIN, "wrap", "hooks", `${sk("claude-code", sid)}.json`), JSON.stringify({ tool: "claude-code", entity_id: E, session_id: sid, transcript_path: path, last_activity: iso(1), ended: false, delivered_rev: null, delivered_facts: [], delivered_at: null, baseline_mtime: null, last_said_at: null, last_change_at: null, compact_pending: false, captured: 0, cp_n: 0, last_cp: null }));
}
const human = (sid, decision, words, extra = {}) => ({ entity_id: E, why: "agent summary", review_date: REVIEW, origin: "human", decision, words, session_id: sid, ...extra });
const replaceItems = () => ST.pendingItems(E).filter((x) => x.kind === "replace");
const older = async (decision, alternatives = []) => (await logDecision({ entity_id: E, decision, why: "because", alternatives, review_date: REVIEW }, ctx)).logged.id;

// ── controlled embeddings: a stub provider and stored vectors at chosen cosines ──
const DIMS = 768;
let axis = 1;
function at(sim) {
  const v = new Array(DIMS).fill(0);
  v[0] = sim;
  v[axis++ % (DIMS - 1) + 1] = Math.sqrt(Math.max(0, 1 - sim * sim));
  return v;
}
const Q = () => { const v = new Array(DIMS).fill(0); v[0] = 1; return v; };
/** embeddings on (a stub provider), with the listed texts embedding as the query axis; `sims` = [{ id, rejected?, chosen? }] stored at those cosines. */
function useEmbeddings(queryText, sims) {
  const entries = [];
  for (const s of sims) {
    for (const facet of ["rejected", "chosen"]) {
      if (s[facet] === undefined) continue;
      entries.push({ id: `decision-${s.id}-${facet}`, source_kind: "decision", source_id: s.id, facet, content: `stored ${s.id}`, vector: at(s[facet]), provider: "openai", created_at: "2026-11-01T00:00:00.000Z" });
    }
  }
  writeFileSync(join(BRAIN, "embeddings.json"), JSON.stringify(entries));
  EMB.setEmbeddingProviderForTest({ name: "openai", embed: async (text) => (text === queryText ? Q() : at(0.1)) });
}

// ── cautions never ask ──

test("keyword-only rejected-alternative matches (no embeddings) hold zero replace questions", async () => {
  for (let i = 0; i < 5; i++) await older(`Use Postgres for storage in service ${i}`, [{ option: "SQLite storage offline laptop", rejected_because: "scale" }]);
  const words = "Go with SQLite storage, offline on the laptop, from today";
  const decision = "SQLite storage offline on the laptop";
  session("kw", words);
  // decision_check still shows them, as cautions
  const chk = await checkDecision({ proposed_action: decision, entity_id: E }, ctx);
  assert.ok(chk.conflicts.length >= 5 && chk.conflicts.every((c) => c.severity === "caution"), JSON.stringify(chk.conflicts.map((c) => c.severity)));
  const r = await DH.logDecisionLocal(human("kw", decision, words), ctx);
  assert.equal(r.status, "recorded", JSON.stringify(r).slice(0, 400));
  assert.deepEqual(r.replace_questions, []);
  assert.deepEqual(replaceItems(), []);
});

test("a keyword-heuristic \"Directional conflict\" and topic-word matches hold zero replace questions", async () => {
  await older("Do not build a public status page this quarter");
  await older("Release notes use short plain sentences");
  await older("The feedback page form keeps three fields for the first release");
  await older("Admin settings stay behind the login page");
  const words = "Let's build a feedback page for testers from this week";
  const decision = "build a feedback page for testers";
  session("dir", words);
  const chk = await checkDecision({ proposed_action: decision, entity_id: E }, ctx);
  assert.ok(chk.conflicts.some((c) => /^Directional conflict/.test(c.conflict_reason)), "the directional heuristic fired");
  assert.ok(chk.conflicts.every((c) => c.severity === "caution"));
  const r = await DH.logDecisionLocal(human("dir", decision, words), ctx);
  assert.equal(r.status, "recorded", JSON.stringify(r).slice(0, 400));
  assert.deepEqual(r.replace_questions, []);
  assert.deepEqual(replaceItems(), []);
});

test("with embeddings on, \"Keyword heuristic only; no semantic confirmation\" cautions hold zero replace questions", async () => {
  const id = await older("Use Postgres for storage", [{ option: "SQLite storage offline laptop", rejected_because: "scale" }]);
  const words = "Go with SQLite storage, offline on the laptop, from today";
  const decision = "SQLite storage offline on the laptop";
  session("kwsem", words);
  useEmbeddings(decision, [{ id, rejected: 0.2 }]); // under the rejected floor: no semantic confirmation
  const chk = await checkDecision({ proposed_action: decision, entity_id: E }, ctx);
  const c = chk.conflicts.find((x) => x.decision_id === id);
  assert.match(c.conflict_reason, /Keyword heuristic only; no semantic confirmation/);
  assert.equal(c.severity, "caution");
  const r = await DH.logDecisionLocal(human("kwsem", decision, words), ctx);
  assert.equal(r.status, "recorded", JSON.stringify(r).slice(0, 400));
  assert.deepEqual(r.replace_questions, []);
  assert.deepEqual(replaceItems(), []);
});

// ── a real conflict still asks ──

test("a real hard conflict (rejected option confirmed by meaning) holds exactly one replace question; its topic neighbours none", async () => {
  const hard = await older("Use Postgres for storage", [{ option: "SQLite storage offline laptop", rejected_because: "scale" }]);
  // keyword-only neighbours (the old code asked about these too)
  await older("Storage backups run nightly", [{ option: "SQLite storage offline laptop", rejected_because: "disk" }]);
  await older("Offline mode ships after the sync work", [{ option: "SQLite storage offline laptop", rejected_because: "later" }]);
  const words = "Go with SQLite storage, offline on the laptop, from today";
  const decision = "SQLite storage offline on the laptop";
  session("hard", words);
  useEmbeddings(decision, [{ id: hard, rejected: 0.9, chosen: 0.3 }]);
  const chk = await checkDecision({ proposed_action: decision, entity_id: E }, ctx);
  assert.equal(chk.status, "conflict");
  assert.deepEqual(chk.conflicts.filter((c) => c.severity === "conflict").map((c) => c.decision_id), [hard]);
  assert.equal(chk.conflicts.filter((c) => c.severity === "caution").length, 2, "the neighbours are cautions");
  const r = await DH.logDecisionLocal(human("hard", decision, words), ctx);
  assert.equal(r.status, "recorded", JSON.stringify(r).slice(0, 400));
  assert.equal(r.replace_questions.length, 1);
  assert.deepEqual(replaceItems().map((q) => q.payload.replace_id), [hard]);
});

test(`the cap: 8 hard conflicts hold at most ${DH.MAX_REPLACE_QUESTIONS} replace questions, strongest first`, async () => {
  const ids = [];
  for (let i = 0; i < 8; i++) ids.push(await older(`Use Postgres for storage in service ${i}`, [{ option: "SQLite storage offline laptop", rejected_because: "scale" }]));
  const words = "Go with SQLite storage, offline on the laptop, from today";
  const decision = "SQLite storage offline on the laptop";
  session("cap", words);
  // service i has rejected similarity 0.80 + 0.02 i: the last three are the strongest
  useEmbeddings(decision, ids.map((id, i) => ({ id, rejected: 0.8 + 0.02 * i })));
  const chk = await checkDecision({ proposed_action: decision, entity_id: E }, ctx);
  assert.equal(chk.conflicts.filter((c) => c.severity === "conflict").length, 8);
  const r = await DH.logDecisionLocal(human("cap", decision, words), ctx);
  assert.equal(r.status, "recorded", JSON.stringify(r).slice(0, 400));
  assert.equal(DH.MAX_REPLACE_QUESTIONS, 3);
  assert.equal(r.replace_questions.length, 3);
  const asked = replaceItems().map((q) => q.payload.replace_id);
  assert.deepEqual(new Set(asked), new Set(ids.slice(-3).reverse()));
});

test("ids the caller already supersedes are not asked about", async () => {
  const a = await older("Use Postgres for storage", [{ option: "SQLite storage offline laptop", rejected_because: "scale" }]);
  const b = await older("Use MySQL for the reports store", [{ option: "SQLite storage offline laptop", rejected_because: "ops" }]);
  const words = "Go with SQLite storage, offline on the laptop, from today";
  const decision = "SQLite storage offline on the laptop";
  session("sup", words);
  useEmbeddings(decision, [{ id: a, rejected: 0.95 }, { id: b, rejected: 0.9 }]);
  const r = await DH.logDecisionLocal(human("sup", decision, words, { supersedes: [a] }), ctx);
  assert.equal(r.status, "recorded", JSON.stringify(r).slice(0, 400));
  assert.deepEqual(replaceItems().map((q) => q.payload.replace_id), [b]);
  assert.ok(!existsSync(join(BRAIN, "wrap", "commit-journal.json")), "no commit journal left behind");
  assert.equal(JSON.parse(readFileSync(join(BRAIN, "decisions", "decisions.json"), "utf8")).find((d) => d.id === a).status, "superseded");
});

test("the new decision's own id is dropped before the cap: a retry still asks about the 3 strongest others", async () => {
  const words = "Go with SQLite storage, offline on the laptop, from today";
  const decision = "SQLite storage offline on the laptop";
  session("own", words);
  // first save, embeddings off: no questions
  const first = await DH.logDecisionLocal(human("own", decision, words, { alternatives: [{ option: "SQLite storage offline laptop", rejected_because: "a test of its own id" }] }), ctx);
  assert.equal(first.status, "recorded", JSON.stringify(first).slice(0, 400));
  const own = first.decision.id;
  const ids = [];
  for (let i = 0; i < 4; i++) ids.push(await older(`Use Postgres for storage in service ${i}`, [{ option: "SQLite storage offline laptop", rejected_because: "scale" }]));
  // its own rejected option is the strongest match of all
  useEmbeddings(decision, [{ id: own, rejected: 0.99 }, ...ids.map((id, i) => ({ id, rejected: 0.8 + 0.02 * i }))]);
  const chk = await checkDecision({ proposed_action: decision, entity_id: E }, ctx);
  assert.ok(chk.conflicts.some((c) => c.decision_id === own && c.severity === "conflict"), "its own id is a hard conflict");
  const again = await DH.logDecisionLocal(human("own", decision, words, { alternatives: [{ option: "SQLite storage offline laptop", rejected_because: "a test of its own id" }] }), ctx);
  assert.equal(again.duplicate, true);
  assert.equal(again.replace_questions.length, DH.MAX_REPLACE_QUESTIONS);
  const asked = replaceItems().map((q) => q.payload.replace_id);
  assert.ok(!asked.includes(own));
  assert.deepEqual(new Set(asked), new Set(ids.slice(-3)));
});
