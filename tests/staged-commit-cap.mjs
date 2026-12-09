// Held ("staged") items never exceed the entity journal's file cap
// (JOURNAL_MAX_FILES). A human decision_log that conflicts with more older
// decisions than one commit holds is recorded with its Undo first, then every
// "replace?" question is held; a crash between the item commits and the index
// loses nothing.
// decision_log holds at most MAX_REPLACE_QUESTIONS
// "replace?" questions, and only for hard conflicts: its worst case is now 70
// hard conflicts holding that many.

import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, realpathSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "brain-staged-cap-")));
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
const ES = await import("../dist/storage/entity-store.js");
const LL = await import("../dist/storage/local-lock.js");
const wm = await import("../dist/utils/workspace-map.js");
const { updateEntity } = await import("../dist/tools/entity-update.js");
const { logDecision } = await import("../dist/tools/decision-log.js");
const { createLocalJsonAdapter } = await import("../dist/storage/local-json.js");

const ctx = { storage: createLocalJsonAdapter() };
const E = "proj";
const REVIEW = "2027-01-01";
const NOW = new Date();
const iso = (minsAgo) => new Date(NOW.getTime() - minsAgo * 60_000).toISOString();
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const git = (...a) => execFileSync("git", ["-C", REPO, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: gitEnv });
const sk = (tool, sid) => createHash("sha256").update(`${tool}\0${sid}`).digest("hex").slice(0, 32);

beforeEach(async () => {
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
after(() => rmSync(ROOT, { recursive: true, force: true }));

const H = (text, ts = iso(5)) => ({ type: "user", origin: { kind: "human" }, entrypoint: "cli", promptSource: "typed", isSidechain: false, message: { role: "user", content: text }, timestamp: ts });
function transcript(sid, entries) {
  const path = join(HOME, ".claude", "projects", "p", `${sid}.jsonl`);
  for (const e of entries) appendFileSync(path, JSON.stringify(e) + "\n");
  return path;
}
function session(sid, path) {
  writeFileSync(join(BRAIN, "wrap", "hooks", `${sk("claude-code", sid)}.json`), JSON.stringify({ tool: "claude-code", entity_id: E, session_id: sid, transcript_path: path, last_activity: iso(1), ended: false, delivered_rev: null, delivered_facts: [], delivered_at: null, baseline_mtime: null, last_said_at: null, last_change_at: null, compact_pending: false, captured: 0, cp_n: 0, last_cp: null }));
}
const decisions = () => JSON.parse(readFileSync(join(BRAIN, "decisions", "decisions.json"), "utf8"));
const indexRows = () => JSON.parse(readFileSync(join(BRAIN, "wrap", "staged", "index.json"), "utf8")).rows;
const noJournalLeft = () => assert.ok(!existsSync(join(BRAIN, "wrap", "commit-journal.json")), "no commit journal left behind");
// Hard conflicts need meaning (keyword-only matches do not
// ask "replace?"): embeddings on with a stub provider, `queryText` embedding
// as the query axis and each listed decision's rejected option at `sim` from it.
const EMB = await import("../dist/utils/embeddings.js");
function useHardEmbeddings(queryText, ids, sim = 0.9) {
  const DIMS = 768;
  const vec = (s, ax) => { const v = new Array(DIMS).fill(0); v[0] = s; v[ax % (DIMS - 1) + 1] = Math.sqrt(1 - s * s); return v; };
  const entries = ids.map((id, i) => ({ id: `decision-${id}-rejected`, source_kind: "decision", source_id: id, facet: "rejected", content: `stored ${id}`, vector: vec(sim, i + 1), provider: "openai", created_at: "2026-11-01T00:00:00.000Z" }));
  writeFileSync(join(BRAIN, "embeddings.json"), JSON.stringify(entries));
  EMB.setEmbeddingProviderForTest({ name: "openai", embed: async (text) => (text === queryText ? vec(1, 0) : vec(0.1, 500)) });
}
function embeddingsOff() { EMB.setEmbeddingProviderForTest(null); }
const items = (n, tag) => Array.from({ length: n }, (_, i) => ({ kind: "status", entity_id: E, text: `${tag} status line number ${i}`, origin: "agent" }));

test("decision_log (origin human) with 70 older hard-conflicting decisions: the decision is recorded with its Undo and at most MAX_REPLACE_QUESTIONS replace? questions are held", async () => {
  const N = 70;
  for (let i = 0; i < N; i++) {
    await logDecision({ entity_id: E, decision: `Use Postgres for storage in service ${i}`, why: "scale", alternatives: [{ option: "SQLite storage offline laptop", rejected_because: "scale" }], review_date: REVIEW }, ctx);
  }
  const older = decisions().map((d) => d.id);
  assert.equal(older.length, N);
  const words = "Go with SQLite storage, offline on the laptop, from today";
  const decision = "SQLite storage offline on the laptop";
  session("cap", transcript("cap", [H(words)]));
  useHardEmbeddings(decision, older);
  try {
    const r = await DH.logDecisionLocal({ entity_id: E, why: "agent summary", review_date: REVIEW, origin: "human", decision, words, session_id: "cap" }, ctx);
    assert.equal(r.status, "recorded", JSON.stringify(r).slice(0, 400));
    assert.ok(r.batch_id, "the Undo was recorded");
    assert.ok(decisions().some((d) => d.id === r.decision.id && d.status === "active"));
    assert.equal(r.replace_questions.length, DH.MAX_REPLACE_QUESTIONS);
    const qs = ST.pendingItems(E).filter((x) => x.kind === "replace");
    assert.equal(qs.length, r.replace_questions.length);
    for (const q of qs) assert.ok(older.includes(q.payload.replace_id));
    noJournalLeft();
  } finally { embeddingsOff(); }
});

test("stageItems crash between the item commits and the index: the unlisted items come back, nothing is lost", async () => {
  await ST.stageItems(items(3, "before"));
  // what a crash after the item chunks and before the index commit leaves on disk
  await ES.withEntitiesLock(async (h) => {
    const { files } = ST.planStage(items(90, "cut"), new Date(), h);
    const itemFiles = files.slice(0, -1);
    for (let i = 0; i < itemFiles.length; i += ST.STAGED_CHUNK) await ES.commitWrapFiles(itemFiles.slice(i, i + ST.STAGED_CHUNK), h);
  });
  assert.equal(indexRows().length, 3, "the index on disk was not written");
  assert.equal(ST.pendingItems(E).length, 93, "the unlisted pending items are read back");
  // staging them again merges by id (no duplicates); the next index write lists them all
  await ST.stageItems(items(90, "cut"));
  assert.equal(ST.pendingItems(E).length, 93);
  await ST.stageItems(items(1, "after"));
  assert.equal(indexRows().length, 94);
  assert.equal(ST.pendingItems(E).length, 94);
});
