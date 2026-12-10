// A decision that is saved is never reported as failed and never written
// twice. logDecision used to write the decision and then let the audit line
// or the project link fail the call (lock_busy): staged_answer put the item
// back to pending and the next yes recorded a second decision; a plain
// decision_log retry did the same; the proven-human path lost its Undo when
// it could not be written, and a retry returned a duplicate with no batch_id;
// a failed hold of the "replace?" questions was only on stderr.

import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, realpathSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "brain-dec-once-")));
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
const wm = await import("../dist/utils/workspace-map.js");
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

const decisions = () => JSON.parse(readFileSync(join(BRAIN, "decisions", "decisions.json"), "utf8"));
const entity = () => JSON.parse(readFileSync(join(BRAIN, "entities", `${E}.json`), "utf8"));
const busy = () => Object.assign(new Error("lock_busy: audit is held by pid 41822 on my-laptop.local. If that process is no longer running, remove /home/alex/shop/.brain/.locks/audit.lock by hand and retry."), { code: "lock_busy" });
// A warning is plain words: never the raw error, a process id, a host name or a local path.
const plainWarnings = (r) => {
  for (const w of r.warnings ?? []) {
    assert.ok(!/lock_busy|pid|41822|my-laptop|\/home\/|\.brain|\.lock/.test(w), w);
    assert.ok(/another BrainOS process was busy\. Nothing else is affected\.$/.test(w), w);
  }
};

/** The real store, with some calls failing the way a busy lock or a disk hiccup does. */
function failing(over) {
  const s = Object.create(storage);
  for (const [k, fn] of Object.entries(over)) s[k] = fn;
  return { storage: s };
}
const auditBusy = () => failing({ appendAudit: async () => { throw busy(); } });
const linkBusy = () => failing({ mutateEntity: async () => { throw busy(); } });
// the decisions write lands, then the call errors (what any later step failing looked like to the caller)
const failAfterWrite = () => failing({ putDecisions: async (e, d) => { await storage.putDecisions(e, d); throw new Error("disk hiccup after the write"); } });
// the decisions write lands, then the process dies: nothing after it runs or reads
function diesAfterWrite() {
  let dead = false;
  return failing({
    putDecisions: async (e, d) => { await storage.putDecisions(e, d); dead = true; throw new Error("killed"); },
    getDecisions: async (...a) => { if (dead) throw new Error("killed"); return storage.getDecisions(...a); },
    getEntity: async (...a) => { if (dead) throw new Error("killed"); return storage.getEntity(...a); },
    mutateEntity: async (...a) => { if (dead) throw new Error("killed"); return storage.mutateEntity(...a); },
  });
}

// ── staged_answer ───────────────────────────────────────────────────────────

test("held yes: the audit line fails after the decision is saved → the answer is applied, and a second yes records nothing", async () => {
  const [id] = await ST.stageItems([{ kind: "decision", entity_id: E, text: "Ship the importer behind a flag", why: "safer", origin: "agent" }]);
  const r = await ST.answerStaged({ item_id: id, answer: "yes" }, auditBusy());
  assert.equal(r.status, "applied");
  assert.equal(decisions().length, 1);
  assert.equal(ST.readItem(id).status, "applied", "the item is answered, not back to pending");
  const again = await ST.answerStaged({ item_id: id, answer: "yes" }, ctx);
  assert.equal(again.status, "already_answered");
  assert.equal(decisions().length, 1, "one decision, never two");
});

test("held yes: the project link fails (lock_busy) after the decision is saved → applied once", async () => {
  const [id] = await ST.stageItems([{ kind: "decision", entity_id: E, text: "Keep the importer in one file", why: "simple", origin: "agent" }]);
  const r = await ST.answerStaged({ item_id: id, answer: "yes" }, linkBusy());
  assert.equal(r.status, "applied");
  assert.equal(ST.readItem(id).status, "applied");
  assert.equal((await ST.answerStaged({ item_id: id, answer: "yes" }, ctx)).status, "already_answered");
  assert.equal(decisions().length, 1);
});

test("held yes: any error after the save → the item is reconciled to answered (the saved decision), never pending", async () => {
  const [id] = await ST.stageItems([{ kind: "decision", entity_id: E, text: "Move the cron to Tuesdays", why: "quiet day", origin: "agent" }]);
  const r = await ST.answerStaged({ item_id: id, answer: "yes" }, failAfterWrite());
  assert.equal(r.status, "applied");
  const [d] = decisions();
  assert.equal(r.decision_id, d.id);
  assert.equal(ST.readItem(id).status, "applied");
  assert.equal((await ST.answerStaged({ item_id: id, answer: "yes" }, ctx)).status, "already_answered");
  assert.equal(decisions().length, 1);
  // its Undo still works: the decision goes, the item waits again
  assert.equal((await ST.undoStagedAnswer(r.batch_id, ctx)).status, "undone");
  assert.equal(decisions().length, 0);
});

/** The state a crash leaves: the first answer saved the decision under the reserved id, the item still "answering" 20 minutes ago. */
async function crashedAnswer(text, answer = { answer: "yes" }) {
  const n = decisions().length;
  const [id] = await ST.stageItems([{ kind: "decision", entity_id: E, text, why: "stability", origin: "agent" }]);
  const first = await ST.answerStaged({ item_id: id, ...answer }, diesAfterWrite()).catch((e) => e);
  assert.ok(first instanceof Error, "the crashed answer did not complete");
  const p = join(BRAIN, "wrap", "staged", `${id}.json`);
  const x = JSON.parse(readFileSync(p, "utf8"));
  x.status = "answering";
  x.history.push({ at: iso(20), event: "answering" });
  writeFileSync(p, JSON.stringify(x, null, 2));
  assert.ok(x.decision_id, "the decision id is reserved in the item");
  assert.equal(decisions().length, n + 1, "the crashed answer saved its decision");
  return { id, reserved: x.decision_id };
}
const later = () => new Date(NOW.getTime() + 11 * 60_000);

for (const [answer, extra] of [["no", {}], ["edit", { text: "Freeze the schema, but only for March" }]]) {
  test(`after a crash that saved the yes, "${answer}" returns the saved yes with its Undo and a receipt that matches the row`, async () => {
    const { id, reserved } = await crashedAnswer("Freeze the API until April");
    const r = await ST.answerStaged({ item_id: id, answer, ...extra }, ctx, later());
    assert.equal(r.status, "applied", JSON.stringify(r));
    assert.equal(r.decision_id, reserved);
    const [d] = decisions();
    assert.equal(decisions().length, 1);
    assert.equal(d.status, "active");
    assert.equal(d.decision, "Freeze the API until April");
    assert.match(r.receipt, /already recorded on \d{4}-\d{2}-\d{2}: 'Freeze the API until April' · Undo/);
    assert.doesNotMatch(r.receipt, /Declined|only for March/);
    assert.equal(ST.readItem(id).answer.answer, "yes");
    // its Undo removes the decision; a new yes then records one decision, never two
    assert.equal((await ST.undoStagedAnswer(r.batch_id, ctx)).status, "undone");
    assert.equal(decisions().length, 0);
    assert.equal((await ST.answerStaged({ item_id: id, answer: "yes" }, ctx)).status, "applied");
    assert.equal(decisions().length, 1);
  });
}

test("held yes: a crash after the save leaves 'answering'; the yes 10+ minutes later finds the saved decision and adds none", async () => {
  const { id, reserved } = await crashedAnswer("Freeze the schema until March");
  const r = await ST.answerStaged({ item_id: id, answer: "yes" }, ctx, later());
  assert.equal(r.status, "applied");
  assert.equal(r.decision_id, reserved);
  assert.equal(decisions().length, 1, "the saved decision is the answer; no second one");
});

test("held yes after an undo gets a new decision (the reserved id is dropped on undo)", async () => {
  const [id] = await ST.stageItems([{ kind: "decision", entity_id: E, text: "Use one queue for imports", why: "simple", origin: "agent" }]);
  const a = await ST.answerStaged({ item_id: id, answer: "yes" }, ctx);
  assert.equal((await ST.undoStagedAnswer(a.batch_id, ctx)).status, "undone");
  assert.equal(ST.readItem(id).decision_id, undefined);
  const b = await ST.answerStaged({ item_id: id, answer: "yes" }, ctx);
  assert.equal(b.status, "applied");
  assert.notEqual(b.decision_id, a.decision_id);
  assert.deepEqual(decisions().map((d) => d.id), [b.decision_id]);
});

// ── the project's latest decision (named by its text) ───────────────────────

test("an edit that crashed after the save, then a plain yes: the project points at the saved (edited) text, and Undo puts the earlier text back", async () => {
  await logDecision({ entity_id: E, decision: "Keep the old importer", why: "known", review_date: REVIEW }, ctx);
  assert.equal(entity().last_decision, "Keep the old importer");
  const { id } = await crashedAnswer("Rewrite the importer", { answer: "edit", text: "Rewrite the importer in Go" });
  assert.equal(entity().last_decision, "Keep the old importer", "the crash came before the link");
  const r = await ST.answerStaged({ item_id: id, answer: "yes" }, ctx, later());
  assert.equal(r.status, "applied");
  assert.match(r.receipt, /'Rewrite the importer in Go'/, "the saved text, not the item's or what is typed now");
  assert.equal(entity().last_decision, "Rewrite the importer in Go", "the late answer links the saved decision");
  assert.equal((await ST.undoStagedAnswer(r.batch_id, ctx)).status, "undone");
  assert.equal(entity().last_decision, "Keep the old importer", "Undo puts the earlier decision back");
});

test("a yes that crashed before the link: the late answer points the project at the saved decision", async () => {
  const { id } = await crashedAnswer("Use a nightly import");
  assert.notEqual(entity().last_decision, "Use a nightly import");
  const r = await ST.answerStaged({ item_id: id, answer: "yes" }, ctx, later());
  assert.equal(r.status, "applied");
  assert.equal(entity().last_decision, "Use a nightly import");
});

test("two decisions with the same text, Undo of the newer: the project still reads that text", async () => {
  await logDecision({ entity_id: E, decision: "Use SQLite", why: "first reason", review_date: REVIEW }, ctx);
  const [id] = await ST.stageItems([{ kind: "decision", entity_id: E, text: "Use SQLite", why: "second reason", origin: "agent" }]);
  const r = await ST.answerStaged({ item_id: id, answer: "yes" }, ctx);
  assert.equal(decisions().length, 2);
  assert.equal((await ST.undoStagedAnswer(r.batch_id, ctx)).status, "undone");
  assert.equal(decisions().length, 1);
  assert.equal(entity().last_decision, "Use SQLite", "the older decision with the same text is still the latest");
});

test("a retried save, then Undo: the project's latest decision is the earlier decision's text again", async () => {
  await logDecision({ entity_id: E, decision: "Keep weekly releases", why: "known", review_date: REVIEW }, ctx);
  const words = "Go with monthly releases for every package from now on";
  session("retry", transcript("retry", [H(words)]));
  const input = human("retry", "Monthly releases for every package", words);
  // the first try saves the decision and links it, then can't write its Undo
  mkdirSync(join(BRAIN, "wrap", "staged"), { recursive: true });
  writeFileSync(join(BRAIN, "wrap", "staged", "answered"), "blocked");
  const first = await DH.logDecisionLocal(input, ctx);
  assert.equal(first.undo_not_saved, true);
  assert.equal(entity().last_decision, "Monthly releases for every package");
  rmSync(join(BRAIN, "wrap", "staged", "answered"), { force: true });
  rmSync(join(BRAIN, "wrap", "commit-journal.json"), { force: true });
  const again = await DH.logDecisionLocal(input, ctx);
  assert.ok(again.batch_id);
  assert.equal((await ST.undoStagedAnswer(again.batch_id, ctx)).status, "undone");
  assert.equal(entity().last_decision, "Keep weekly releases", "the link before is the decision listed before it, not the retried one");
});

test("a latest decision set by hand to the same text, then a first save of that decision, then Undo: the project still reads that text", async () => {
  await logDecision({ entity_id: E, decision: "Keep weekly releases", why: "known", review_date: REVIEW }, ctx);
  await updateEntity(E, { last_decision: "Ship on Fridays" }, ctx);
  assert.equal(entity().last_decision, "Ship on Fridays");
  const [id] = await ST.stageItems([{ kind: "decision", entity_id: E, text: "Ship on Fridays", why: "quiet day", origin: "agent" }]);
  const r = await ST.answerStaged({ item_id: id, answer: "yes" }, ctx);
  assert.equal(r.status, "applied");
  assert.equal(decisions().length, 2);
  assert.equal((await ST.undoStagedAnswer(r.batch_id, ctx)).status, "undone");
  assert.equal(entity().last_decision, "Ship on Fridays", "the text as read before the first save, not the decision listed before it");
});

const retire = (id) => {
  const all = decisions();
  all.find((d) => d.id === id).status = "archived";
  writeFileSync(join(BRAIN, "decisions", "decisions.json"), JSON.stringify(all, null, 2));
};

test("a late yes whose saved decision was retired meanwhile leaves the project's latest decision alone", async () => {
  const { id, reserved } = await crashedAnswer("Use a nightly import");
  retire(reserved);
  await updateEntity(E, { last_decision: "Import by hand for now" }, ctx);
  const r = await ST.answerStaged({ item_id: id, answer: "yes" }, ctx, later());
  assert.equal(r.status, "applied");
  assert.equal(r.decision_id, reserved);
  assert.equal(entity().last_decision, "Import by hand for now");
});

// ── plain decision_log ──────────────────────────────────────────────────────

test("plain decision_log: a failure that is not a busy lock (disk full) warns without claiming nothing else is affected, and never shows the raw error", async () => {
  const diskFull = failing({ appendAudit: async () => { throw Object.assign(new Error("ENOSPC: no space left on device, write '/home/alex/shop/.brain/audit.jsonl'"), { code: "ENOSPC" }); } });
  const r = await logDecision({ entity_id: E, decision: "Use DuckDB", why: "fast", review_date: REVIEW }, diskFull);
  assert.equal(r.logged.decision, "Use DuckDB");
  assert.deepEqual(r.warnings, ["The decision is saved; its line in the activity log was not written."]);
});

test("plain decision_log: the audit line fails after the save → the call returns the decision with a warning; a retry adds nothing", async () => {
  const r = await logDecision({ entity_id: E, decision: "Use SQLite", why: "simple", review_date: REVIEW }, auditBusy());
  assert.equal(r.logged.decision, "Use SQLite");
  assert.ok(r.warnings?.some((w) => /activity log was not written/.test(w)), JSON.stringify(r.warnings));
  plainWarnings(r);
  assert.equal(entity().last_decision, "Use SQLite", "the project link still moved");
  const again = await logDecision({ entity_id: E, decision: "Use SQLite", why: "simple", review_date: REVIEW }, ctx);
  assert.equal(again.duplicate, true);
  assert.equal(again.logged.id, r.logged.id);
  assert.equal(decisions().length, 1);
});

test("plain decision_log: the project link fails (lock_busy) → saved, said so; the retry is a duplicate that links it", async () => {
  const r = await logDecision({ entity_id: E, decision: "Use Postgres for billing", why: "joins", review_date: REVIEW }, linkBusy());
  assert.equal(r.entity_updated, false);
  assert.ok(r.warnings?.some((w) => /latest decision was not updated/.test(w)), JSON.stringify(r.warnings));
  plainWarnings(r);
  assert.notEqual(entity().last_decision, "Use Postgres for billing");
  const again = await logDecision({ entity_id: E, decision: "Use Postgres for billing", why: "joins", review_date: REVIEW }, ctx);
  assert.equal(again.duplicate, true);
  assert.equal(again.entity_updated, true);
  assert.equal(entity().last_decision, "Use Postgres for billing");
  assert.equal(decisions().length, 1);
});

test("plain decision_log: the same decision with a different reason is a new decision, not a duplicate", async () => {
  const a = await logDecision({ entity_id: E, decision: "Use Redis", why: "speed", review_date: REVIEW }, ctx);
  const b = await logDecision({ entity_id: E, decision: "Use Redis", why: "the queue needs it", review_date: REVIEW }, ctx);
  assert.notEqual(a.logged.id, b.logged.id);
  assert.ok(!b.duplicate);
  assert.equal(decisions().length, 2);
});

test("plain decision_log: a repeat of a retired decision leaves the project's latest decision alone", async () => {
  const input = { entity_id: E, decision: "Use a message queue", why: "decoupling", review_date: REVIEW };
  const first = await logDecision(input, ctx, { id: "dec-held-0001" });
  assert.equal(entity().last_decision, "Use a message queue");
  retire(first.logged.id);
  await updateEntity(E, { last_decision: "Call the services directly" }, ctx);
  const again = await logDecision(input, ctx, { id: "dec-held-0001" });
  assert.equal(again.duplicate, true);
  assert.equal(again.entity_updated, false);
  assert.equal(entity().last_decision, "Call the services directly");
  assert.equal(decisions().length, 1);
});

// ── proven-human path: the Undo and the replace questions ───────────────────

function H(text, ts = iso(5)) { return { type: "user", origin: { kind: "human" }, entrypoint: "cli", promptSource: "typed", isSidechain: false, message: { role: "user", content: text }, timestamp: ts }; }
function transcript(sid, entries) {
  const path = join(HOME, ".claude", "projects", "p", `${sid}.jsonl`);
  for (const e of entries) appendFileSync(path, JSON.stringify(e) + "\n");
  return path;
}
function session(sid, path) {
  writeFileSync(join(BRAIN, "wrap", "hooks", `${sk("claude-code", sid)}.json`), JSON.stringify({ tool: "claude-code", entity_id: E, session_id: sid, transcript_path: path, last_activity: iso(1), ended: false, delivered_rev: null, delivered_facts: [], delivered_at: null, baseline_mtime: null, last_said_at: null, last_change_at: null, compact_pending: false, captured: 0, cp_n: 0, last_cp: null }));
}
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
function human(sid, decision, words) { return { entity_id: E, why: "agent summary", review_date: REVIEW, origin: "human", decision, words, session_id: sid }; }

test("the Undo can't be written after the decision is saved → recorded, said so; the retry writes the Undo and it works", async () => {
  const words = "Go with SQLite storage, offline on the laptop, from today";
  session("undo", transcript("undo", [H(words)]));
  // answered/ is a file: the Undo record can't be written there
  mkdirSync(join(BRAIN, "wrap", "staged"), { recursive: true });
  writeFileSync(join(BRAIN, "wrap", "staged", "answered"), "blocked");
  const first = await DH.logDecisionLocal(human("undo", "SQLite storage offline on the laptop", words), ctx);
  assert.equal(first.status, "recorded");
  assert.equal(first.undo_not_saved, true);
  assert.equal(first.batch_id, undefined);
  assert.match(first.receipt, /could not save its Undo/);
  assert.doesNotMatch(first.receipt, /· Undo/);
  assert.equal(decisions().length, 1);
  rmSync(join(BRAIN, "wrap", "staged", "answered"), { force: true });
  rmSync(join(BRAIN, "wrap", "commit-journal.json"), { force: true });
  const again = await DH.logDecisionLocal(human("undo", "SQLite storage offline on the laptop", words), ctx);
  assert.equal(again.status, "recorded");
  assert.equal(again.duplicate, true);
  assert.ok(again.batch_id, "the retry wrote the Undo the first call could not");
  assert.equal(again.receipt, "Already recorded: 'SQLite storage offline on the laptop' · Undo", "the retry that wrote the Undo offers it");
  assert.equal(decisions().length, 1);
  // a third call finds the same Undo, never a second one
  assert.equal((await DH.logDecisionLocal(human("undo", "SQLite storage offline on the laptop", words), ctx)).batch_id, again.batch_id);
  assert.equal((await ST.undoStagedAnswer(again.batch_id, ctx)).status, "undone");
  assert.equal(decisions().length, 0);
});

test("the replace questions can't be held → recorded with its Undo, replace_questions_not_held and a receipt sentence; a retry holds them", async () => {
  const older = [];
  const olderText = new Map();
  for (let i = 0; i < 2; i++) {
    const r = await logDecision({ entity_id: E, decision: `Use Postgres for storage in service ${i}`, why: "scale", alternatives: [{ option: "SQLite storage offline laptop", rejected_because: "scale" }], review_date: REVIEW }, ctx);
    older.push(r.logged.id);
    olderText.set(r.logged.id, r.logged.decision);
  }
  const words = "Go with SQLite storage, offline on the laptop, from today";
  const decision = "SQLite storage offline on the laptop";
  session("hold", transcript("hold", [H(words)]));
  // the decision id is not known before the call: block each question file (a folder in its place)
  // from the audit line that follows the decision's write
  const blocked = [];
  const ctxBlock = failing({
    appendAudit: async (e) => {
      await storage.appendAudit(e);
      const d = e.after;
      if (d && d.decision === decision) {
        for (const id of older) {
          const sid = ST.stagedId({ kind: "replace", entity_id: E, text: DH.replaceQuestion(olderText.get(id), d.decision), payload: { replace_id: id } });
          const p = join(BRAIN, "wrap", "staged", `${sid}.json`);
          mkdirSync(p, { recursive: true });
          blocked.push(p);
        }
      }
    },
  });
  useHardEmbeddings(decision, older);
  try {
    const r = await DH.logDecisionLocal(human("hold", decision, words), ctxBlock);
    assert.equal(r.status, "recorded", JSON.stringify(r).slice(0, 400));
    assert.ok(r.batch_id, "the Undo was recorded");
    assert.deepEqual(new Set(r.replace_questions_not_held), new Set(older));
    assert.deepEqual(r.replace_questions, []);
    assert.match(r.receipt, /2 older decisions that conflict with it are still active, and BrainOS could not hold the questions about replacing them\./);
    assert.ok(decisions().some((d) => d.id === r.decision.id && d.status === "active"));
    for (const p of blocked) rmSync(p, { recursive: true, force: true });
    rmSync(join(BRAIN, "wrap", "commit-journal.json"), { force: true });
    const again = await DH.logDecisionLocal(human("hold", decision, words), ctx);
    assert.equal(again.duplicate, true);
    assert.equal(again.batch_id, r.batch_id, "the same Undo");
    assert.equal(again.replace_questions_not_held, undefined);
    assert.deepEqual(new Set(ST.pendingItems(E).filter((x) => x.kind === "replace").map((x) => x.payload.replace_id)), new Set(older));
  } finally { embeddingsOff(); }
});

test("wrap recovery: a run that saved the decision but not its Undo no longer fails; the next run writes the Undo", async () => {
  const words = "Adopt the weekly release train for all packages from now on";
  const path = transcript("rec", [H(words)]);
  const cand = [{ offset: 0, quote: words, decision: "Weekly release train for all packages" }];
  mkdirSync(join(BRAIN, "wrap", "staged"), { recursive: true });
  writeFileSync(join(BRAIN, "wrap", "staged", "answered"), "blocked");
  const first = await DH.recoverDecisions("claude-code", "rec", path, E, cand, ctx);
  assert.equal(first.recorded.length, 1, JSON.stringify(first));
  assert.deepEqual(first.undo, []);
  rmSync(join(BRAIN, "wrap", "staged", "answered"), { force: true });
  rmSync(join(BRAIN, "wrap", "commit-journal.json"), { force: true });
  const again = await DH.recoverDecisions("claude-code", "rec", path, E, cand, ctx);
  assert.equal(again.duplicates, 1);
  assert.equal(again.undo.length, 1, "the Undo the first run could not write");
  assert.equal(again.undo[0].decision_id, first.recorded[0]);
  assert.equal(decisions().length, 1);
  // a third run adds nothing
  assert.deepEqual((await DH.recoverDecisions("claude-code", "rec", path, E, cand, ctx)).undo, []);
  assert.equal((await ST.undoStagedAnswer(again.undo[0].batch_id, ctx)).status, "undone");
  assert.equal(decisions().length, 0);
});
