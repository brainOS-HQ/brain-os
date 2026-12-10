// Automatic wrap durability: what keeps the wrap state small, crash-safe and
// recoverable as it grows.
//  - a commit the journal could not replay after a crash is refused before
//    anything is written;
//  - the undo copy holds only what the wrap changed, and an undo rebuilds the
//    earlier record exactly or refuses;
//  - a record without revs starts from the clock, so an old undo never matches;
//  - a damaged ledger is set aside and saving goes on with a fresh one;
//  - the audit file is read incrementally, with a cursor saved only in wrap commits.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync, appendFileSync, renameSync, utimesSync, statSync, rmSync, openSync, writeSync, closeSync, ftruncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BRAIN = mkdtempSync(join(tmpdir(), "brainos-wrapdur-"));
process.env.BRAIN_DIR = BRAIN;
for (const d of ["entities", "decisions", "sessions"]) mkdirSync(join(BRAIN, d), { recursive: true });

const W = await import("../dist/tools/wrap-ledger.js");
const ES = await import("../dist/storage/entity-store.js");
const LL = await import("../dist/storage/local-lock.js");
const { LocalJsonAdapter } = await import("../dist/storage/local-json.js");
const { updateEntity } = await import("../dist/tools/entity-update.js");

const ctx = { storage: new LocalJsonAdapter() };
const DAY = 86_400_000;
let n = 0;

function entity(id, extra = {}) {
  return {
    id, name: id, type: "project", status: "Building", mode: "active", momentum: "high", priority: "high",
    blocked: null, next_move: "Write the tests", last_decision: null, evidence_of_progress: "Spec agreed",
    open_questions: ["Which port?"], related_entities: [], metadata: {},
    created_at: "2026-11-01T00:00:00.000Z", last_updated: "2026-11-01", ...extra,
  };
}
async function fresh(extra) {
  const id = `wd-${++n}`;
  assert.equal(await ES.createEntityFile(id, entity(id, extra)), true);
  return id;
}
const entPath = (id) => join(BRAIN, "entities", `${id}.json`);
const raw = (id) => JSON.parse(readFileSync(entPath(id), "utf-8"));
const ledger = () => JSON.parse(readFileSync(join(BRAIN, "wrap", "ledger.json"), "utf-8"));
const wrapFiles = () => (existsSync(join(BRAIN, "wrap")) ? readdirSync(join(BRAIN, "wrap")) : []);
const content = (e) => { const { revs, provenance, last_updated, ...rest } = e; return rest; };

async function wrap(id, fields = {}, session = "s-1") {
  const prep = await W.wrapPrepare(id, session);
  assert.equal(prep.status, "prepared");
  const out = await W.applyRoutineWrap({ prepare_id: prep.prepare_id, entity_id: id, session_id: session, trigger: "precompact", ...fields });
  assert.equal(out.status, "applied");
  return out;
}

// ── Journal caps on write ────────────────────────────────────────────────────

test("a commit over the journal's file cap or byte cap (32 MB) writes nothing and leaves no journal", async () => {
  assert.equal(LL.JOURNAL_MAX_BYTES, 32 * 1024 * 1024);
  assert.equal(LL.JOURNAL_MAX_FILES, 64);
  const dir = mkdtempSync(join(tmpdir(), "brainos-cap-"));
  const many = Array.from({ length: 65 }, (_, i) => ({ path: join(dir, `f${i}.json`), text: "{}" }));
  // the code stays in `code`; the sentence people read starts with plain words
  await assert.rejects(LL.commitFiles(dir, many), (e) => e.code === "commit_too_large" && /^This change would write 65 files/.test(e.message) && !e.message.includes("commit_too_large"));
  const big = [{ path: join(dir, "a.json"), text: "x".repeat(17 << 20) }, { path: join(dir, "b.json"), text: "y".repeat(17 << 20) }];
  await assert.rejects(LL.commitFiles(dir, big), (e) => e.code === "commit_too_large");
  assert.deepEqual(readdirSync(dir), [], "no file and no journal");
  // at the caps it still commits: 64 files, and a 10 MB commit (over the earlier 8 MB cap)
  await LL.commitFiles(dir, many.slice(0, 64));
  assert.equal(readdirSync(dir).length, 64);
  await LL.commitFiles(dir, [{ path: join(dir, "c.json"), text: "x".repeat(5 << 20) }, { path: join(dir, "d.json"), text: "y".repeat(5 << 20) }]);
  assert.equal(readFileSync(join(dir, "d.json"), "utf-8").length, 5 << 20);
});

// ── Delta undo copy ──────────────────────────────────────────────────────────

test("the undo copy holds only what the wrap changed, and undo gives back the exact earlier record", async () => {
  const long = Array.from({ length: 300 }, (_, i) => `Open item number ${i} with some words to make it long`);
  const resolved = Array.from({ length: 300 }, (_, i) => ({ question: `Old item ${i}`, resolved_at: "2026-10-01" }));
  const id = await fresh({ open_questions: long, resolved_questions: resolved, evidence_of_progress: "e".repeat(20_000) });
  const before = content(raw(id));
  const out = await wrap(id, { next_move: "Ship the delta copy", evidence_of_progress: "Delta copy works", add_questions: ["New one?"] });
  const batch = ledger().batches[out.batch_id];
  const batchText = JSON.stringify(batch);
  assert.ok(batchText.length < 2048, `batch is ${batchText.length} bytes`);
  assert.ok(!batchText.includes("Open item number 7 "), "no earlier item text in the undo copy");
  assert.ok(!batchText.includes("Old item 7"), "no resolved item text in the undo copy");
  assert.equal(batch.inverse, undefined);
  const u = await W.wrapUndo(out.batch_id);
  assert.equal(u.status, "undone");
  assert.deepEqual(content(raw(id)), before);
});

test("undo restores fields that were absent before the wrap", async () => {
  const id = await fresh();
  const r = raw(id);
  delete r.evidence_of_progress; delete r.open_questions;
  writeFileSync(entPath(id), JSON.stringify(r, null, 2));
  const before = content(raw(id));
  const out = await wrap(id, { evidence_of_progress: "First progress", add_questions: ["First item?"] });
  assert.equal((await W.wrapUndo(out.batch_id)).status, "undone");
  assert.deepEqual(content(raw(id)), before);
  assert.ok(!("open_questions" in raw(id)) && !("evidence_of_progress" in raw(id)));
});

test("a tampered undo copy is refused and the record is left as it is", async () => {
  for (const tamper of [
    (b) => { b.undo.evidence.prev_len = 99_999; },
    (b) => { b.undo.added = ["Not what was added?"]; },
    (b) => { delete b.undo; },
    (b) => { delete b.pre_hashes; },
    (b) => { b.undo.next_move.prev = "Something else"; },
  ]) {
    const id = await fresh();
    const out = await wrap(id, { next_move: "Changed", evidence_of_progress: "More", add_questions: ["Added?"] });
    const l = ledger();
    tamper(l.batches[out.batch_id]);
    writeFileSync(join(BRAIN, "wrap", "ledger.json"), JSON.stringify(l, null, 2));
    const bytes = readFileSync(entPath(id), "utf-8");
    const u = await W.wrapUndo(out.batch_id);
    assert.equal(u.status, "unavailable", JSON.stringify(u));
    assert.equal(readFileSync(entPath(id), "utf-8"), bytes, "entity bytes unchanged");
  }
});

test("a batch written in the older whole-group shape still undoes", async () => {
  const id = await fresh();
  const before = content(raw(id));
  const out = await wrap(id, { next_move: "Old shape", add_questions: ["Old shape item?"] });
  const l = ledger();
  const b = l.batches[out.batch_id];
  b.inverse = { routine: { next_move: before.next_move, evidence_of_progress: before.evidence_of_progress }, questions: { open_questions: before.open_questions, resolved_questions: null } };
  delete b.undo; delete b.pre_hashes;
  writeFileSync(join(BRAIN, "wrap", "ledger.json"), JSON.stringify(l, null, 2));
  assert.equal((await W.wrapUndo(out.batch_id)).status, "undone");
  assert.deepEqual(content(raw(id)), before);
});

test("entity reads do not parse the ledger again while nothing is pending", async () => {
  const id = await fresh();
  await wrap(id, { next_move: "Flush once" });
  await ES.readEntity(id);
  const start = W._flushStats.parses;
  for (let i = 0; i < 5; i++) await ES.readEntity(id);
  assert.equal(W._flushStats.parses, start);
});

// ── Clock-seeded revs ────────────────────────────────────────────────────────

test("a record without revs starts from the clock, so an undo never overwrites a value put back after an old writer dropped them", async () => {
  const id = await fresh();
  const r0 = raw(id); delete r0.revs; writeFileSync(entPath(id), JSON.stringify(r0, null, 2));
  const out = await wrap(id, { next_move: "A1" });
  // an old writer drops revs and writes B
  const r1 = raw(id); delete r1.revs; r1.next_move = "B"; writeFileSync(entPath(id), JSON.stringify(r1, null, 2));
  // the user puts A1 back through the guarded writer
  await updateEntity(id, { next_move: "A1" }, ctx);
  assert.ok(raw(id).revs.routine > 1_000_000_000_000, "seeded from the clock");
  const u = await W.wrapUndo(out.batch_id);
  assert.equal(u.status, "refused");
  assert.equal(raw(id).next_move, "A1");
});

test("a guarded write to a record without revs is not refused for its zero revs", async () => {
  const id = await fresh();
  const r0 = raw(id); delete r0.revs; writeFileSync(entPath(id), JSON.stringify(r0, null, 2));
  await updateEntity(id, { status: "Still writable" }, ctx);
  await ES.mutateEntity(id, (e) => ({ ...e, momentum: "low" }));
  assert.equal(raw(id).status, "Still writable");
  assert.equal(raw(id).momentum, "low");
  assert.ok(raw(id).revs.status > 1_000_000_000_000);
});

// ── Damaged ledger ───────────────────────────────────────────────────────────

test("a damaged ledger is set aside once, its undos answer plainly, and saving goes on", async () => {
  const id = await fresh();
  const old = await wrap(id, { next_move: "Before damage" });
  // damaged: the text is all there but no longer parses
  writeFileSync(join(BRAIN, "wrap", "ledger.json"), readFileSync(join(BRAIN, "wrap", "ledger.json"), "utf-8") + "\n} trailing");
  // reads keep working
  assert.equal((await ES.readEntity(id)).id, id);
  const u = await W.wrapUndo(old.batch_id);
  assert.equal(u.status, "unavailable");
  assert.equal(u.message, W.DAMAGED_UNDO);
  assert.equal(u.notice, W.LEDGER_RESET);
  assert.equal(wrapFiles().filter((f) => f.startsWith("ledger.damaged-")).length, 1);
  // asked again: same plain answer, no second notice, no second set-aside
  const again = await W.wrapUndo(old.batch_id);
  assert.equal(again.message, W.DAMAGED_UNDO);
  assert.equal(again.notice, undefined);
  // saving works on the fresh ledger
  const next = await wrap(id, { next_move: "After damage" }, "s-2");
  assert.equal(next.notice, undefined);
  assert.equal((await W.wrapUndo(next.batch_id)).status, "undone");
});

test("set-aside files are deleted after 30 days", async () => {
  const dir = join(BRAIN, "wrap");
  const oldName = "ledger.damaged-2026-01-01T00-00-00-000Z-0123abcd.json";
  const rejected = "commit-journal.rejected-1.json";
  writeFileSync(join(dir, oldName), "{}");
  writeFileSync(join(dir, rejected), "{}");
  const past = (Date.now() - 31 * DAY) / 1000;
  utimesSync(join(dir, oldName), past, past);
  utimesSync(join(dir, rejected), past, past);
  const keep = "ledger.damaged-2026-12-01T00-00-00-000Z-89abcdef.json";
  writeFileSync(join(dir, keep), "{}");
  await W.wrapPrepare(await fresh(), "s-exp");
  assert.equal(existsSync(join(dir, oldName)), false);
  assert.equal(existsSync(join(dir, rejected)), false);
  assert.equal(existsSync(join(dir, keep)), true);
});

// ── Incremental watermark and the audit cursor ───────────────────────────────

const audit = join(BRAIN, "audit.jsonl");
const line = (id, tool = "entity_update") => JSON.stringify({ timestamp: new Date().toISOString(), tool, entity_id: id, action: "x", summary: "x", before: null, after: null }) + "\n";

test("the watermark reads only what was appended, and starts over for a replaced file", async () => {
  const id = await fresh();
  for (let i = 0; i < 2000; i++) appendFileSync(audit, line(`other-${i % 7}`));
  const w0 = await W.sourceWatermark(id);
  appendFileSync(audit, line(id));
  const scans = W._auditIndexStats.fullScans;
  const w1 = await W.sourceWatermark(id);
  assert.notEqual(w1, w0);
  assert.ok(W._auditIndexStats.lastReadBytes < 1000, `read ${W._auditIndexStats.lastReadBytes} bytes`);
  assert.equal(W._auditIndexStats.fullScans, scans);
  // a read-only tool's line does not move it
  appendFileSync(audit, line(id, "context_resolve"));
  assert.equal(await W.sourceWatermark(id), w1);
  // replaced file (new inode, same content): read again from the start, same answer
  writeFileSync(`${audit}.new`, readFileSync(audit));
  renameSync(`${audit}.new`, audit);
  assert.equal(await W.sourceWatermark(id), w1);
  assert.equal(W._auditIndexStats.fullScans, scans + 1);
});

test("a read that fails part way drops the index; the next read counts every line once", async () => {
  const id = await fresh();
  for (let i = 0; i < 3; i++) appendFileSync(audit, line(id));
  const expected = await W.sourceWatermark(id);
  W._forgetAuditIndex();
  W._auditReadHook.afterChunk = () => { throw Object.assign(new Error("EIO"), { code: "EIO" }); };
  try { await assert.rejects(W.sourceWatermark(id)); } finally { W._auditReadHook.afterChunk = undefined; }
  assert.equal(await W.sourceWatermark(id), expected);
});

test("the audit cursor is saved only in wrap commits, and a new process resumes from it", async () => {
  const id = await fresh();
  const cursor = join(BRAIN, "wrap", "audit-index.json");
  await wrap(id, { next_move: "Cursor saved" });
  assert.ok(existsSync(cursor));
  const bytes = readFileSync(cursor, "utf-8");
  await updateEntity(id, { status: "Edited" }, ctx);
  await ES.readEntity(id);
  await W.sourceWatermark(id);
  assert.equal(readFileSync(cursor, "utf-8"), bytes, "reads and other writes leave it alone");
  W._forgetAuditIndex();
  const resumed = W._auditIndexStats.resumedFromDisk;
  const prep = await W.wrapPrepare(id, "s-cursor");
  assert.equal(prep.status, "prepared");
  assert.equal(W._auditIndexStats.resumedFromDisk, resumed + 1);
  assert.notEqual(readFileSync(cursor, "utf-8"), bytes, "moved forward in the prepare's commit");
});

test("a damaged cursor file is ignored and the file is read from the start", async () => {
  const id = await fresh();
  await wrap(id, { next_move: "Before cursor damage" });
  const expected = await W.sourceWatermark(id);
  writeFileSync(join(BRAIN, "wrap", "audit-index.json"), "{ not json");
  W._forgetAuditIndex();
  const scans = W._auditIndexStats.fullScans;
  assert.equal(await W.sourceWatermark(id), expected);
  assert.equal(W._auditIndexStats.fullScans, scans + 1);
  assert.ok(statSync(audit).size > 0);
});

// ── Chunked held-item commits, the reset notice, set-aside age, the cursor's guards ──

const ST = await import("../dist/tools/staged.js");

test("70 held items staged at once are written in commits the journal can replay", async () => {
  const id = await fresh();
  const ids = await ST.stageItems(Array.from({ length: 70 }, (_, k) => ({ kind: "status", entity_id: id, text: `held ${id} ${k}`, origin: "agent", reason: "test" })));
  assert.equal(new Set(ids).size, 70);
  const ix = JSON.parse(readFileSync(join(BRAIN, "wrap", "staged", "index.json"), "utf-8"));
  for (const x of ids) assert.ok(ix.rows.some((r) => r.id === x), x);
  assert.equal(existsSync(join(BRAIN, "wrap", "commit-journal.json")), false);
});

test("70 answered held items due together are all removed after 90 days", async () => {
  const id = await fresh();
  const old = new Date(Date.now() - 100 * DAY);
  const ids = await ST.stageItems(Array.from({ length: 70 }, (_, k) => ({ kind: "status", entity_id: id, text: `answered ${id} ${k}`, origin: "agent", said_at: old.toISOString(), reason: "test" })), old);
  const dir = join(BRAIN, "wrap", "staged");
  mkdirSync(join(dir, "answered"), { recursive: true });
  for (const x of ids) {
    const item = JSON.parse(readFileSync(join(dir, `${x}.json`), "utf-8"));
    item.status = "declined"; item.answered_at = old.toISOString();
    writeFileSync(join(dir, "answered", `${x}.json`), JSON.stringify(item));
    rmSync(join(dir, `${x}.json`));
  }
  const ix = JSON.parse(readFileSync(join(dir, "index.json"), "utf-8"));
  for (const r of ix.rows) if (ids.includes(r.id)) { r.answered = true; r.status = "declined"; }
  writeFileSync(join(dir, "index.json"), JSON.stringify(ix));
  assert.equal(await ST.expireAnswered(new Date()), 70);
  for (const x of ids) assert.equal(existsSync(join(dir, "answered", `${x}.json`)), false);
  const after = JSON.parse(readFileSync(join(dir, "index.json"), "utf-8"));
  assert.ok(!after.rows.some((r) => ids.includes(r.id)));
});

test("a wrap holding 150 decisions for review is saved in commits the journal can replay", async () => {
  const id = await fresh();
  const decisions = Array.from({ length: 150 }, (_, k) => ({ decision: `Decision ${id} ${k}`, why: "because" }));
  const out = await wrap(id, { next_move: "Many held", pending_review: { decisions } });
  assert.equal(out.receipt.to_review.length, 150);
  assert.equal(existsSync(join(BRAIN, "wrap", "commit-journal.json")), false);
});

test("the reset notice also comes with wrap_auto's unknown-preparation answer", async () => {
  const id = await fresh();
  const prep = await W.wrapPrepare(id, "s-ap");
  writeFileSync(join(BRAIN, "wrap", "ledger.json"), "{ damaged");
  const out = await W.applyRoutineWrap({ prepare_id: prep.prepare_id, entity_id: id, session_id: "s-ap", trigger: "precompact", next_move: "x" });
  assert.equal(out.status, "unknown_prepare");
  assert.equal(out.notice, W.LEDGER_RESET);
});

test("a ledger last written long ago is kept 30 days from when it was set aside", async () => {
  const id = await fresh();
  await wrap(id, { next_move: "Old ledger" });
  const L = join(BRAIN, "wrap", "ledger.json");
  writeFileSync(L, readFileSync(L, "utf-8") + "} damaged");
  const past = (Date.now() - 40 * DAY) / 1000;
  utimesSync(L, past, past);
  const before = new Set(wrapFiles().filter((f) => f.startsWith("ledger.damaged-")));
  await W.wrapPrepare(id, "s-old");
  const aside = wrapFiles().filter((f) => f.startsWith("ledger.damaged-") && !before.has(f));
  assert.equal(aside.length, 1);
  await W.wrapPrepare(await fresh(), "s-old-2");
  assert.ok(existsSync(join(BRAIN, "wrap", aside[0])), "still there on the next call");
});

// the count the index must equal: every eligible line, read whole
const MUT = new Set(["entity_update", "decision_log", "decision_refresh", "plan_update", "pattern_detect", "memory_commit"]);
function countByHand(id) {
  let count = 0, last = "none";
  const text = existsSync(audit) ? readFileSync(audit, "utf-8") : "";
  for (const l of text.split("\n")) {
    if (!l) continue;
    let e; try { e = JSON.parse(l); } catch { continue; }
    if (e.entity_id !== id || !MUT.has(e.tool)) continue;
    count++; last = e.timestamp ?? last;
  }
  return `${count}@${last}`;
}
const lines = (id, n, t0) => Array.from({ length: n }, (_, i) => JSON.stringify({ timestamp: new Date(t0 + i * 1000).toISOString(), tool: "entity_update", entity_id: id, action: "x", summary: "x".repeat(200), before: null, after: null }) + "\n").join("");
const inPlace = (text) => { const fd = openSync(audit, "r+"); ftruncateSync(fd, 0); writeSync(fd, text, 0); closeSync(fd); };

test("the cursor is not trusted after the same file is rewritten in place, in memory or from the saved cursor", async () => {
  const a = await fresh(), b = await fresh();
  writeFileSync(audit, lines(a, 50, 0));
  const ino = statSync(audit).ino;
  assert.equal(await W.sourceWatermark(a), countByHand(a));
  inPlace(lines(b, 60, 5e9));
  assert.equal(statSync(audit).ino, ino, "same file");
  assert.equal(await W.sourceWatermark(a), countByHand(a), "in memory");
  assert.equal(await W.sourceWatermark(b), countByHand(b));
  // a saved cursor, the same rewrite, then a new process
  inPlace(lines(a, 50, 0));
  assert.equal((await W.wrapPrepare(a, "s-rw")).status, "prepared");
  inPlace(lines(b, 60, 5e9));
  W._forgetAuditIndex();
  assert.equal(await W.sourceWatermark(a), countByHand(a), "from the saved cursor");
  assert.equal(await W.sourceWatermark(b), countByHand(b));
});

test("the incremental count equals a whole-file count after appends, a half line, truncation, replacement and a restart", async () => {
  const ids = [await fresh(), await fresh(), await fresh()];
  const check = async (why) => { for (const id of ids) assert.equal(await W.sourceWatermark(id), countByHand(id), `${why}: ${id}`); };
  writeFileSync(audit, "");
  for (let step = 0; step < 6; step++) {
    appendFileSync(audit, lines(ids[step % 3], 5 + step, step * 1e6) + "not json\n" + JSON.stringify({ tool: "context_resolve", entity_id: ids[0], timestamp: "t" }) + "\n");
    await check(`append ${step}`);
  }
  appendFileSync(audit, JSON.stringify({ timestamp: "2026-12-01T00:00:00.000Z", tool: "decision_log", entity_id: ids[1] }).slice(0, 30));
  await check("half a line");
  appendFileSync(audit, JSON.stringify({ timestamp: "2026-12-01T00:00:00.000Z", tool: "decision_log", entity_id: ids[1] }).slice(30) + "\n");
  await check("line finished");
  inPlace(readFileSync(audit, "utf-8").slice(0, 2000).replace(/[^\n]*$/, ""));
  await check("truncated");
  writeFileSync(`${audit}.new`, lines(ids[2], 9, 7e9)); renameSync(`${audit}.new`, audit);
  await check("replaced");
  await wrap(ids[2], { next_move: "Saves the cursor" });
  appendFileSync(audit, lines(ids[0], 4, 8e9));
  W._forgetAuditIndex();
  await check("restart from the saved cursor");
});

test("a saved cursor made with another set of counted tools is not trusted", async () => {
  const id = await fresh();
  await wrap(id, { next_move: "Cursor with tools" });
  const C = join(BRAIN, "wrap", "audit-index.json");
  const c = JSON.parse(readFileSync(C, "utf-8"));
  assert.equal(typeof c.tools, "string");
  c.tools = "another-set";
  c.per[id] = { count: 999, last: "x" };
  writeFileSync(C, JSON.stringify(c));
  W._forgetAuditIndex();
  assert.equal(await W.sourceWatermark(id), countByHand(id));
});
