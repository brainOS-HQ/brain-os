// Automatic wrap for 0.12.0. Local only, on a plain file store (no Cloud):
//  - wrap_prepare → wrap_auto (exact schema) → wrap_undo (all or nothing);
//  - routine fields saved, status/mode/blocked/decisions/done-candidates staged;
//  - logical identity: precompact→sessionend wraps once; consumed records
//    outlive every retention window (undo + 90 days → still refused);
//  - guarded entity writers: stale writes and A→B→A refused, never overwritten;
//  - crash injection at every commit boundary, in-process and across two
//    processes wrapping two entities; recovery from any reader;
//  - the ledger never reaches sync, connectors or entity reads.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BRAIN = mkdtempSync(join(tmpdir(), "brainos-autowrap-"));
process.env.BRAIN_DIR = BRAIN;
for (const d of ["entities", "decisions", "sessions"]) mkdirSync(join(BRAIN, d), { recursive: true });

const W = await import("../dist/tools/wrap-ledger.js");
const ES = await import("../dist/storage/entity-store.js");
const { LocalJsonAdapter } = await import("../dist/storage/local-json.js");
const { updateEntity } = await import("../dist/tools/entity-update.js");
const { logDecision } = await import("../dist/tools/decision-log.js");
const { withFileLock, LockOrderError } = await import("../dist/utils/file-lock.js");
const { registerTools } = await import("../dist/server.js");
const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

const storage = new LocalJsonAdapter();
const ctx = { storage };
const DAY = 86_400_000;
let n = 0;

function entity(id) {
  return {
    id, name: id, type: "project", status: "Building the thing", mode: "active", momentum: "high", priority: "high",
    blocked: null, next_move: "Write the tests", last_decision: null, evidence_of_progress: "Spec agreed",
    open_questions: ["Which port?"], related_entities: [], metadata: {},
    created_at: "2026-11-01T00:00:00.000Z", last_updated: "2026-11-01",
  };
}
async function fresh() {
  const id = `proj-${++n}`;
  assert.equal(await ES.createEntityFile(id, entity(id)), true);
  return id;
}
const raw = (id) => JSON.parse(readFileSync(join(BRAIN, "entities", `${id}.json`), "utf-8"));
const ledgerText = () => (existsSync(join(BRAIN, "wrap", "ledger.json")) ? readFileSync(join(BRAIN, "wrap", "ledger.json"), "utf-8") : "");
const auditLines = (id, action) => (existsSync(join(BRAIN, "audit.jsonl")) ? readFileSync(join(BRAIN, "audit.jsonl"), "utf-8") : "")
  .split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.entity_id === id && (!action || e.action === action));

const PAYLOAD = (prep, id, extra = {}) => ({
  prepare_id: prep.prepare_id, entity_id: id, session_id: "s-1", trigger: "precompact",
  session_summary: "Wired the lock and the ledger",
  next_move: "Run the crash tests",
  evidence_of_progress: "Ledger commits",
  add_questions: ["Do we need a CLI undo?"],
  pending_review: { status: "Ledger done", mode: "parked", blocked: "waiting on review", decisions: [{ decision: "Use one lock", why: "simpler" }], resolve_candidates: ["Which port?"] },
  ...extra,
});

async function wrapOnce(id, session = "s-1", extra = {}) {
  const prep = await W.wrapPrepare(id, session);
  assert.equal(prep.status, "prepared");
  return { prep, out: await W.applyRoutineWrap({ ...PAYLOAD(prep, id), session_id: session, ...extra }) };
}

// ── Apply ───────────────────────────────────────────────────────────────────

test("routine fields are saved at once; status, mode, blocked, decisions and done-candidates are only staged", async () => {
  const id = await fresh();
  const { out } = await wrapOnce(id);
  assert.equal(out.status, "applied");
  assert.equal(out.receipt.text, "BrainOS saved 4 things · Undo");
  assert.deepEqual(out.receipt.saved, ["Next step: Run the crash tests", "Progress: Ledger commits", "Open item: Do we need a CLI undo?", "Session: Wired the lock and the ledger"]);
  assert.deepEqual(out.receipt.to_review, ["Status: Ledger done", "Mode: parked", "Blocked: waiting on review", "Decision: Use one lock", "Mark 1 done?"]);
  const e = raw(id);
  assert.equal(e.next_move, "Run the crash tests");
  assert.equal(e.evidence_of_progress, "Spec agreed | Ledger commits");
  assert.deepEqual(e.open_questions, ["Which port?", "Do we need a CLI undo?"], "add only; the done-candidate stays open");
  assert.equal(e.status, "Building the thing");
  assert.equal(e.mode, "active");
  assert.equal(e.blocked, null);
  assert.deepEqual(e.revs, { routine: 1, questions: 1, status: 0, other: 0 });
  const staged = JSON.parse(readFileSync(join(BRAIN, "sessions", `autowrap-${out.batch_id}.json`), "utf-8"));
  assert.equal(staged.confirmed, false);
  assert.equal(staged.pending_review.mode, "parked");
  const summary = JSON.parse(readFileSync(join(BRAIN, "sessions", `wrap-${out.batch_id}.json`), "utf-8"));
  assert.equal(summary.summary, "Wired the lock and the ledger");
  assert.equal(auditLines(id, "session_wrapped").length, 1);
});

test("the entity file carries only rev numbers; wrap text and receipts live in the ledger", async () => {
  const id = await fresh();
  const { out } = await wrapOnce(id);
  const e = raw(id);
  for (const k of ["_wrap", "receipt", "batch_id", "prepare_id", "inverse", "pending_review"]) assert.ok(!(k in e), k);
  assert.ok(!JSON.stringify(e).includes(out.batch_id));
  assert.ok(ledgerText().includes(out.batch_id));
});

test("nothing to save still consumes the identity (wraps never cause wraps)", async () => {
  const id = await fresh();
  const prep = await W.wrapPrepare(id, "s-empty");
  const out = await W.applyRoutineWrap({ prepare_id: prep.prepare_id, entity_id: id, session_id: "s-empty", trigger: "sessionend" });
  assert.equal(out.status, "nothing_to_save");
  assert.equal(out.receipt.text, "BrainOS saved 0 things · Undo");
  assert.equal((await W.wrapPrepare(id, "s-empty")).status, "already_wrapped");
});

// ── Identity and idempotency ────────────────────────────────────────────────

test("precompact → sessionend with no new activity: one wrap; the second gets the original receipt", async () => {
  const id = await fresh();
  const { out } = await wrapOnce(id);
  const again = await W.wrapPrepare(id, "s-1");
  assert.equal(again.status, "already_wrapped");
  assert.deepEqual(again.receipt, out.receipt);
  assert.equal(auditLines(id, "session_wrapped").length, 1);
});

test("two concurrent prepares are serialized and share one prepare_id", async () => {
  const id = await fresh();
  const [a, b] = await Promise.all([W.wrapPrepare(id, "s-2"), W.wrapPrepare(id, "s-2")]);
  assert.equal(a.status, "prepared");
  assert.equal(a.prepare_id, b.prepare_id);
});

test("retry: same prepare and payload → the original receipt, no second apply; a different payload → payload_mismatch", async () => {
  const id = await fresh();
  const prep = await W.wrapPrepare(id, "s-1");
  const first = await W.applyRoutineWrap(PAYLOAD(prep, id));
  const again = await W.applyRoutineWrap(PAYLOAD(prep, id));
  assert.equal(again.status, "applied");
  assert.equal(again.replayed, true);
  assert.equal(again.batch_id, first.batch_id);
  assert.equal(raw(id).evidence_of_progress, "Spec agreed | Ledger commits", "not appended twice");
  assert.equal((await W.applyRoutineWrap(PAYLOAD(prep, id, { next_move: "Something else" }))).status, "payload_mismatch");
});

test("a new eligible event after the wrap allows a new wrap; a wrap's own audit line does not", async () => {
  const id = await fresh();
  await wrapOnce(id);
  assert.equal((await W.wrapPrepare(id, "s-1")).status, "already_wrapped");
  await updateEntity(id, { priority: "medium" }, ctx);
  assert.equal((await W.wrapPrepare(id, "s-1")).status, "prepared");
});

// ── Stale ───────────────────────────────────────────────────────────────────

test("stale: an edit between prepare and wrap refuses the wrap; nothing is applied", async () => {
  const id = await fresh();
  const prep = await W.wrapPrepare(id, "s-1");
  await updateEntity(id, { next_move: "Edited by hand" }, ctx);
  const out = await W.applyRoutineWrap(PAYLOAD(prep, id));
  assert.equal(out.status, "stale");
  assert.equal(raw(id).next_move, "Edited by hand");
  assert.equal((await W.applyRoutineWrap(PAYLOAD(prep, id))).status, "stale", "a retry stays stale");
});

test("stale: a new eligible event that touches no group (a decision) also refuses", async () => {
  const id = await fresh();
  const prep = await W.wrapPrepare(id, "s-1");
  await logDecision({ entity_id: id, decision: "Ship it", why: "ready", review_date: "2027-01-01" }, ctx);
  assert.equal((await W.applyRoutineWrap(PAYLOAD(prep, id))).status, "stale");
});

test("stale: an eligible audit event that changes no entity field refuses on the watermark alone", async () => {
  const id = await fresh();
  const prep = await W.wrapPrepare(id, "s-1");
  const before = readFileSync(join(BRAIN, "entities", `${id}.json`), "utf-8");
  // an audit line appended directly: the entity file and its revs are untouched
  writeFileSync(join(BRAIN, "audit.jsonl"), (existsSync(join(BRAIN, "audit.jsonl")) ? readFileSync(join(BRAIN, "audit.jsonl"), "utf-8") : "") + JSON.stringify({ timestamp: new Date().toISOString(), tool: "entity_update", entity_id: id, action: "x", summary: "x", before: null, after: null }) + "\n");
  assert.equal(readFileSync(join(BRAIN, "entities", `${id}.json`), "utf-8"), before);
  assert.equal((await W.applyRoutineWrap(PAYLOAD(prep, id))).status, "stale");
});

test("read-only checks between prepare and wrap do not cancel it: context_resolve, decision_check, risk_assess, action_guard", async () => {
  const server = new McpServer({ name: "t", version: "0" });
  registerTools(server, undefined, { skipPrompts: true });
  const c = new Client({ name: "t", version: "0" });
  const [x, y] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(x), c.connect(y)]);
  const id = await fresh();
  // an active decision, so decision_check runs its full check and logs it
  await logDecision({ entity_id: id, decision: "Keep one lock", why: "simpler", proof_action: "npm test passes", review_date: "2027-01-01" }, ctx);
  const prep = await W.wrapPrepare(id, "s-1");
  assert.equal(prep.status, "prepared");
  const assessment = { risk_level: "low", boundary_crossed: "none", reversibility: "reversible", requires_confirmation: false, risk_reasons: [], pre_filter_skipped: false };
  const calls = [
    ["context_resolve", { explicit_entity_id: id }],
    ["decision_check", { proposed_action: "Rename the build script", entity_id: id }],
    ["risk_assess", { proposed_action: "npm publish demo@1.0.0", entity_id: id, target_visibility: "public" }],
    ["action_guard", { assessment, action_type: "edit README", entity_id: id }],
  ];
  for (const [name, args] of calls) {
    const before = auditLines(id).length;
    const r = await c.callTool({ name, arguments: args });
    assert.ok(!r.isError, `${name}: ${r.content?.[0]?.text}`);
    assert.ok(auditLines(id).some((e) => e.tool === name), `${name} wrote its audit line for the project (the case under test)`);
    assert.ok(auditLines(id).length > before, name);
  }
  const out = await W.applyRoutineWrap(PAYLOAD(prep, id));
  assert.equal(out.status, "applied", JSON.stringify(out));
  assert.equal(raw(id).next_move, "Run the crash tests");
  await c.close();
});

test("expired: a preparation older than 24 hours is never applied", async () => {
  const id = await fresh();
  const prep = await W.wrapPrepare(id, "s-1");
  const out = await W.applyRoutineWrap(PAYLOAD(prep, id), new Date(Date.now() + DAY + 60_000));
  assert.equal(out.status, "expired");
  assert.equal(raw(id).next_move, "Write the tests");
});

// ── Undo ────────────────────────────────────────────────────────────────────

test("undo restores the exact prior state (resolved/added items too) and marks the records undone", async () => {
  const id = await fresh();
  const before = raw(id);
  const { out } = await wrapOnce(id);
  const u = await W.wrapUndo(out.batch_id);
  assert.equal(u.status, "undone");
  const after = raw(id);
  const { revs: r1, ...a } = after;
  const { revs: r0, ...b } = before;
  assert.deepEqual(a, b, "byte-equal apart from revs");
  assert.deepEqual(r1, { routine: 2, questions: 2, status: 0, other: 0 }, "undo is a writer: revs only move forward");
  for (const f of [`autowrap-${out.batch_id}`, `wrap-${out.batch_id}`]) {
    assert.equal(JSON.parse(readFileSync(join(BRAIN, "sessions", `${f}.json`), "utf-8")).status, "undone");
  }
  const L = JSON.parse(ledgerText());
  assert.equal(L.batches[out.batch_id], undefined, "the inverse is gone from the ledger");
  const o = Object.values(L.outcomes).find((x) => x.batch_id === out.batch_id);
  assert.equal(o.outcome, "undone");
  assert.equal(o.receipt, undefined, "the receipt text is gone too");
  assert.equal(auditLines(id, "wrap_undone").length, 1);
  assert.equal((await W.wrapUndo(out.batch_id)).status, "unavailable");
});

test("undo is refused, naming what changed, when a field was edited since; nothing is undone", async () => {
  const id = await fresh();
  const { out } = await wrapOnce(id);
  await updateEntity(id, { next_move: "Edited after the wrap" }, ctx);
  const u = await W.wrapUndo(out.batch_id);
  assert.equal(u.status, "refused");
  assert.deepEqual(u.changed, ["next step or progress"]);
  assert.equal(raw(id).next_move, "Edited after the wrap");
  assert.deepEqual(raw(id).open_questions, ["Which port?", "Do we need a CLI undo?"], "all or nothing: open items untouched too");
});

test("A→B→A: an edit that puts the old value back still refuses the undo", async () => {
  const id = await fresh();
  const { out } = await wrapOnce(id);
  await updateEntity(id, { next_move: "Something else" }, ctx);
  await updateEntity(id, { next_move: "Run the crash tests" }, ctx);
  assert.equal((await W.wrapUndo(out.batch_id)).status, "refused");
});

test("wrap → undo → prepare again with no new evidence is refused, also after 90+ days", async () => {
  const id = await fresh();
  const { out } = await wrapOnce(id);
  await W.wrapUndo(out.batch_id);
  assert.equal((await W.wrapPrepare(id, "s-1")).status, "already_undone");
  const later = new Date(Date.now() + 91 * DAY);
  assert.equal((await W.wrapPrepare(id, "s-1", later)).status, "already_undone", "the consumed record never expires");
  assert.ok(!ledgerText().includes(`"${(await W.wrapPrepare(id, "s-1", later)).prepare_id}"`));
});

test("undo after 30 days: no longer available, and the inverse content is deleted", async () => {
  const id = await fresh();
  const { out } = await wrapOnce(id);
  const u = await W.wrapUndo(out.batch_id, new Date(Date.now() + 31 * DAY));
  assert.equal(u.status, "unavailable");
  const L = JSON.parse(ledgerText());
  assert.equal(L.batches[out.batch_id], undefined, "batch (and its inverse) removed");
  assert.equal(Object.values(L.outcomes).find((x) => x.batch_id === out.batch_id)?.receipt, undefined, "receipt text removed");
  assert.equal(raw(id).next_move, "Run the crash tests", "nothing reverted");
});

test("voiding an entity's wraps (its deletion) drops its batches, preparations and consumed records", async () => {
  const id = await fresh();
  const { out } = await wrapOnce(id);
  await W.voidWrapsForEntity(id);
  assert.ok(!ledgerText().includes(`"${id}"`));
  assert.equal((await W.wrapUndo(out.batch_id)).status, "unavailable");
});

// ── Guarded entity writers ──────────────────────────────────────────────────

test("a stale whole-entity write fails with a rev conflict instead of overwriting a wrap", async () => {
  const id = await fresh();
  const old = await storage.getEntity(id);
  await wrapOnce(id);
  await assert.rejects(storage.putEntity(id, { ...old, next_move: "Stale writer" }), (e) => e instanceof ES.EntityRevConflictError && e.groups.includes("routine"));
  assert.equal(raw(id).next_move, "Run the crash tests");
  // A write that changes no group the wrap moved is still fine.
  await storage.putEntity(id, { ...(await storage.getEntity(id)), priority: "low" });
});

test("sync mode never takes incoming revs; it advances the changed groups", async () => {
  const id = await fresh();
  const e = await storage.getEntity(id);
  await ES.writeEntity(id, { ...e, next_move: "From the cloud", revs: { routine: 99, questions: 99, status: 99, other: 99 } }, { mode: "sync" });
  assert.deepEqual(raw(id).revs, { routine: 1, questions: 0, status: 0, other: 0 });
});

test("opt-out: autoWrap false saves nothing", async () => {
  const id = await fresh();
  writeFileSync(join(BRAIN, "config.json"), JSON.stringify({ autoWrap: false }));
  try {
    assert.equal((await W.wrapPrepare(id, "s-off")).status, "off");
    assert.equal((await W.applyRoutineWrap({ prepare_id: "wp-x", entity_id: id, session_id: "s-off", trigger: "sessionend", next_move: "x" })).status, "off");
    assert.equal(raw(id).next_move, "Write the tests");
  } finally {
    writeFileSync(join(BRAIN, "config.json"), JSON.stringify({}));
  }
});

// ── Crash injection (one process) ───────────────────────────────────────────

for (const at of ["_afterJournal", "_afterFile:0", "_afterFile:1", "_afterFile:2", "_afterFile:3"]) {
  test(`crash at ${at}: the next read rolls the wrap forward exactly once`, async () => {
    const id = await fresh();
    const prep = await W.wrapPrepare(id, "s-1");
    const boom = new Error("crash");
    if (at === "_afterJournal") W._commitHooks._afterJournal = async () => { throw boom; };
    else W._commitHooks._afterFile = async (i) => { if (i === Number(at.split(":")[1])) throw boom; };
    try {
      await assert.rejects(W.applyRoutineWrap(PAYLOAD(prep, id)), boom);
    } finally {
      delete W._commitHooks._afterJournal;
      delete W._commitHooks._afterFile;
    }
    assert.ok(existsSync(join(BRAIN, "wrap", "commit-journal.json")), "the journal is left for recovery");
    const e = await storage.getEntity(id); // read-path recovery
    assert.equal(e.next_move, "Run the crash tests");
    assert.ok(!existsSync(join(BRAIN, "wrap", "commit-journal.json")));
    assert.equal(auditLines(id, "session_wrapped").length, 1, "the derived audit line is re-appended once");
    const again = await W.applyRoutineWrap(PAYLOAD(prep, id));
    assert.equal(again.replayed, true, "the retry returns the committed receipt");
    assert.equal(raw(id).evidence_of_progress, "Spec agreed | Ledger commits");
  });
}

// ── Crash injection (two processes, two entities) ───────────────────────────

const CHILD = `
const [entityId, crashAt] = process.argv.slice(1);
const W = await import(${JSON.stringify(join(ROOT, "dist", "tools", "wrap-ledger.js"))});
const prep = await W.wrapPrepare(entityId, "s-proc");
const kill = () => process.exit(9); // a hard stop: no finally, the lock file stays with a dead pid
if (crashAt === "journal") W._commitHooks._afterJournal = async () => kill();
else W._commitHooks._afterFile = async (i) => { if (i === Number(crashAt)) kill(); };
await W.applyRoutineWrap({ prepare_id: prep.prepare_id, entity_id: entityId, session_id: "s-proc", trigger: "sessionend", next_move: "Wrapped in " + entityId, add_questions: ["From " + entityId] });
`;
function child(entityId, crashAt) {
  return spawnSync(process.execPath, ["--input-type=module", "-e", CHILD, entityId, crashAt], { env: { ...process.env, BRAIN_DIR: BRAIN, DO_NOT_TRACK: "1" }, encoding: "utf-8" });
}

test("two processes wrap two entities and both crash mid-commit; recovery from either side finishes both", async () => {
  const a = await fresh();
  const b = await fresh();
  const ra = child(a, "journal");
  assert.equal(ra.status, 9, ra.stderr);
  assert.ok(existsSync(join(BRAIN, ".locks", "entities.lock")), "A died holding the lock");
  // B takes over the dead lock, rolls A forward first, then crashes in its own commit.
  const rb = child(b, "0");
  assert.equal(rb.status, 9, rb.stderr);
  assert.equal(raw(a).next_move, `Wrapped in ${a}`, "B's start finished A's commit");
  // A third reader (this process) finishes B's.
  assert.equal((await storage.getEntity(b)).next_move, `Wrapped in ${b}`);
  assert.deepEqual(raw(b).open_questions, ["Which port?", `From ${b}`]);
  assert.equal(auditLines(a, "session_wrapped").length, 1);
  assert.equal(auditLines(b, "session_wrapped").length, 1);
  assert.equal((await W.wrapPrepare(a, "s-proc")).status, "already_wrapped");
  assert.equal((await W.wrapPrepare(b, "s-proc")).status, "already_wrapped");
});

// ── Through the MCP tools, on a plain local install ─────────────────────────

test("plain local install: wrap_prepare → wrap_auto → wrap_undo through the tools; unknown keys reject the whole call", async () => {
  const id = await fresh();
  const server = new McpServer({ name: "t", version: "0" });
  registerTools(server, undefined, { skipPrompts: true }); // the default local file store, no Cloud
  const c = new Client({ name: "t", version: "0" });
  const [x, y] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(x), c.connect(y)]);
  const call = async (name, args) => c.callTool({ name, arguments: args });
  const prep = JSON.parse((await call("wrap_prepare", { entity_id: id, session_id: "s-tool" })).content[0].text);
  assert.equal(prep.status, "prepared");
  for (const bad of [{ mode: "archived" }, { payload_hash: "x" }, { delete_now: true }, { pending_review: { priority: "low" } }]) {
    const r = await call("wrap_auto", { prepare_id: prep.prepare_id, entity_id: id, session_id: "s-tool", trigger: "precompact", next_move: "x", ...bad });
    assert.equal(r.isError, true, JSON.stringify(bad));
    assert.match(r.content[0].text, /[Uu]nrecognized key/, JSON.stringify(bad));
  }
  assert.equal(raw(id).next_move, "Write the tests", "a rejected call changes nothing");
  const done = JSON.parse((await call("wrap_auto", { prepare_id: prep.prepare_id, entity_id: id, session_id: "s-tool", trigger: "precompact", next_move: "Tool path works" })).content[0].text);
  assert.equal(done.status, "applied");
  assert.equal(done.receipt.text, "BrainOS saved 1 thing · Undo");
  const undo = JSON.parse((await call("wrap_undo", { batch_id: done.batch_id })).content[0].text);
  assert.equal(undo.status, "undone");
  assert.equal(raw(id).next_move, "Write the tests");
});

// ── Plan writers and concurrency ────────────────────────────────────────────

const { addPlanSteps, setPlan } = await import("../dist/tools/plan-update.js");

test("writers touching disjoint groups never conflict, also concurrently", async () => {
  const id = await fresh();
  await setPlan({ entity_id: id, steps: ["One", "Two"] }, ctx);
  await Promise.all([
    updateEntity(id, { status: "Halfway there" }, ctx),
    logDecision({ entity_id: id, decision: "Ship Friday", why: "ready", review_date: "2027-01-01" }, ctx),
    addPlanSteps({ entity_id: id, steps: ["Three"] }, ctx),
    updateEntity(id, { open_questions: ["Who reviews?"] }, ctx),
  ]);
  const e = raw(id);
  assert.equal(e.status, "Halfway there");
  assert.equal(e.last_decision, "Ship Friday");
  assert.deepEqual(e.plan.map((s) => s.description), ["One", "Two", "Three"]);
  assert.ok(e.open_questions.includes("Who reviews?"));
  // A wrap in the middle of that is fine too: it touches routine/questions only.
  const prep = await W.wrapPrepare(id, "s-mix");
  await logDecision({ entity_id: id, decision: "Another", why: "x", review_date: "2027-01-01" }, ctx);
  assert.equal((await W.applyRoutineWrap({ ...PAYLOAD(prep, id), session_id: "s-mix" })).status, "stale", "but a wrap prepared before new activity is stale");
});

test("the watermark is read under the lock, after pending audit lines are flushed", () => {
  const src = readFileSync(join(ROOT, "src", "tools", "wrap-ledger.ts"), "utf-8");
  assert.match(src, /return underLock\(async \(h\) => \{\n\s*\/\/[^\n]*\n\s*const watermark = await sourceWatermark\(entityId\);/);
  assert.match(src, /return underLock\(async \(h\) => \{\n\s*\/\/[^\n]*\n\s*const watermark = await sourceWatermark\(input\.entity_id\);/);
  // wrap_close reads it under the lock too, as the first line of its locked body
  assert.match(src, /export async function wrapClose[\s\S]*?return underLock\(async \(h\) => \{\n\s*const watermark = await sourceWatermark\(entityId\);/);
  assert.equal((src.match(/sourceWatermark\(/g) ?? []).length, 4, "the definition and the three calls under the lock");
});

test("pending audit lines are flushed on any lock pass, not only after a replay", async () => {
  const id = await fresh();
  const L = JSON.parse(ledgerText());
  L.audit_pending.push({ batch_id: "wb-flushcheck", action: "session_wrapped", entity_id: id, session_id: "s-flush", count: 2 });
  writeFileSync(join(BRAIN, "wrap", "ledger.json"), JSON.stringify(L));
  assert.ok(!existsSync(join(BRAIN, "wrap", "commit-journal.json")), "no journal: nothing to replay");
  await updateEntity(id, { priority: "low" }, ctx); // any entity write takes the lock
  assert.equal(auditLines(id, "session_wrapped").length, 1);
  assert.deepEqual(JSON.parse(ledgerText()).audit_pending, []);
});

test("reads (getEntity, listEntities, status brief) wait for a live commit and see its result", async () => {
  const id = await fresh();
  const { generateStatusBrief } = await import("../dist/resources/status.js");
  let reads;
  await withFileLock("entities", async () => {
    // Another process mid-commit: the file lock is held and the entity is half written.
    writeFileSync(join(BRAIN, "entities", `${id}.json`), JSON.stringify({ ...raw(id), next_move: "Half written" }));
    reads = Promise.all([storage.getEntity(id), storage.listEntities(), generateStatusBrief()]);
    await new Promise((r) => setTimeout(r, 120));
    writeFileSync(join(BRAIN, "entities", `${id}.json`), JSON.stringify({ ...raw(id), next_move: "Committed" }));
  });
  const [one, all, brief] = await reads;
  assert.equal(one.next_move, "Committed");
  assert.equal(all.find((e) => e.id === id).next_move, "Committed");
  assert.ok(!brief.includes("Half written"));
});

test("a read in the same process while another task holds the lock waits (no process-wide skip)", async () => {
  const id = await fresh();
  let entered;
  const inside = new Promise((r) => { entered = r; });
  const holder = ES.withEntitiesLock(async () => {
    writeFileSync(join(BRAIN, "entities", `${id}.json`), JSON.stringify({ ...raw(id), next_move: "Half written" }));
    entered();
    await new Promise((r) => setTimeout(r, 60));
    writeFileSync(join(BRAIN, "entities", `${id}.json`), JSON.stringify({ ...raw(id), next_move: "Committed" }));
  });
  await inside;
  // An unrelated request in this process (its own async context) while the lock is held.
  const read = await storage.getEntity(id);
  await holder;
  assert.equal(read.next_move, "Committed");
  // Inside the holder's own work a read uses the held handle (no self-deadlock).
  assert.equal((await ES.mutateEntity(id, async (e) => ({ ...e, priority: (await storage.getEntity(id)).priority }))).id, id);
});


// ── Provenance, start pack, connectors ──────────────────────────────────────

const prov = await import("../dist/utils/provenance.js");
const pack = await import("../dist/utils/start-pack.js");

test("a wrap stamps what it saves; undo brings back the earlier stamp, not a new one", async () => {
  const id = await fresh();
  await updateEntity(id, { next_move: "Stamped before the wrap" }, ctx);
  const firstStamp = prov.readFieldMeta(raw(id), "next_move");
  assert.equal(firstStamp.known, true);
  await new Promise((r) => setTimeout(r, 5));
  const { out } = await wrapOnce(id);
  const wrapped = prov.readFieldMeta(raw(id), "next_move");
  assert.equal(wrapped.known, true);
  assert.notEqual(wrapped.date, firstStamp.date);
  assert.equal((await W.wrapUndo(out.batch_id)).status, "undone");
  assert.deepEqual(prov.readFieldMeta(raw(id), "next_move"), firstStamp);
});

// Lossless wrap: a wrap's held decisions are items in
// wrap/staged/, shown under "Needs your decision" until answered, never as
// decided; the v2 record points at them, so they are not shown twice.
test("held decisions from a wrap reach the start pack under \"Needs your decision\", never as decided; they stay until answered", async () => {
  const id = await fresh();
  const { out } = await wrapOnce(id);
  assert.deepEqual(pack.loadProposed(BRAIN, id), [], "the v2 record's items live in the staged store");
  const staged = pack.loadStaged(BRAIN, id);
  assert.deepEqual(staged.filter((p) => p.kind === "decision").map((p) => p.text), ["Use one lock"]);
  const r = pack.renderPack({ entity: raw(id), decisions: [], proposed: [], staged, repo: { relation: "plain" }, lastSession: null, route: "B", now: new Date() });
  const lines = r.context.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
  assert.ok(lines.some((l) => l.kind === "heading" && l.text === pack.STAGED_HEADING));
  assert.ok(lines.some((l) => l.kind === "staged" && l.text.endsWith("decision: Use one lock")));
  assert.ok(!lines.some((l) => l.kind === "decision"));
  await W.wrapUndo(out.batch_id);
  assert.deepEqual(pack.loadStaged(BRAIN, id).filter((p) => p.kind === "decision").map((p) => p.text), ["Use one lock"], "an Undo of the save never drops a held question");
});

test("a connector context never gets the wrap tools", async () => {
  const listed = async (adapterCtx) => {
    const server = new McpServer({ name: "t", version: "0" });
    registerTools(server, adapterCtx, { skipPrompts: true });
    const c = new Client({ name: "t", version: "0" });
    const [x, y] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(x), c.connect(y)]);
    return (await c.listTools()).tools.map((t) => t.name);
  };
  const local = await listed(undefined);
  for (const t of ["wrap_prepare", "wrap_auto", "wrap_undo"]) assert.ok(local.includes(t), t);
  // a non-file store (any other adapter) gets none of them
  const other = { ...new LocalJsonAdapter(), getEntity: async () => null };
  const remote = await listed(other);
  for (const t of ["wrap_prepare", "wrap_auto", "wrap_undo"]) assert.ok(!remote.includes(t), t);
});

test("tool text: no private working tags in any local tool's description or field help; wrap_undo says held items keep waiting", async () => {
  const server = new McpServer({ name: "t", version: "0" });
  registerTools(server, undefined, { skipPrompts: true });
  const c = new Client({ name: "t", version: "0" });
  const [x, y] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(x), c.connect(y)]);
  const tools = (await c.listTools()).tools;
  for (const t of tools) {
    const text = JSON.stringify([t.description, t.inputSchema]);
    assert.ok(!/\[owner (asked|decided)\]|\[reviewer\]|\[found by|\[promised to/.test(text), `${t.name} carries a private tag`);
  }
  const undo = tools.find((t) => t.name === "wrap_undo");
  assert.ok(undo.description.includes("Items the wrap held for the user's yes keep waiting."));
});

test("a hand edit of a wrapped field (revs untouched) refuses the undo; nothing is overwritten", async () => {
  const id = await fresh();
  const { out } = await wrapOnce(id);
  const e = raw(id);
  writeFileSync(join(BRAIN, "entities", `${id}.json`), JSON.stringify({ ...e, next_move: "edited by hand or a git pull" }, null, 2));
  const u = await W.wrapUndo(out.batch_id);
  assert.equal(u.status, "refused");
  assert.equal(raw(id).next_move, "edited by hand or a git pull");
});

test("ledger record ids are checked before they name a path", async () => {
  const id = await fresh();
  const { out } = await wrapOnce(id);
  const L = JSON.parse(ledgerText());
  L.batches[out.batch_id].records = ["../../outside"];
  writeFileSync(join(BRAIN, "wrap", "ledger.json"), JSON.stringify(L));
  assert.equal((await W.wrapUndo(out.batch_id)).status, "unavailable");
  assert.equal(existsSync(join(BRAIN, "..", "outside.json")), false);
});

// ── Undo keeps held items and says they still wait ────────────────────────────

const ST = await import("../dist/tools/staged.js");
const UNDONE = "Undone: the project is back to how it was before the automatic save.";
const heldIds = (batchId) => JSON.parse(readFileSync(join(BRAIN, "sessions", `autowrap-${batchId}.json`), "utf-8")).staged_ids;

test("undo keeps a held item and says one question still waits", async () => {
  const id = await fresh();
  const { out } = await wrapOnce(id, "s-1", { pending_review: { status: "Held status one" } });
  const [held] = heldIds(out.batch_id);
  const u = await W.wrapUndo(out.batch_id);
  assert.equal(u.status, "undone");
  assert.equal(u.message, `${UNDONE} 1 question from that save is still waiting for your answer.`);
  assert.equal(W.UNDO_HELD_WAITING(1), "1 question from that save is still waiting for your answer.");
  assert.ok(ST.pendingItems(id).some((x) => x.id === held), "the held item is still in the staged list");
});

test("undo with two held items still waiting uses the plural", async () => {
  const id = await fresh();
  const { out } = await wrapOnce(id, "s-1", { pending_review: { status: "Held status two", mode: "parked" } });
  const u = await W.wrapUndo(out.batch_id);
  assert.equal(u.message, `${UNDONE} 2 questions from that save are still waiting for your answer.`);
  assert.equal(ST.pendingItems(id).length, 2);
});

test("undo after the held item was answered: no extra sentence", async () => {
  const id = await fresh();
  const { out } = await wrapOnce(id, "s-1", { pending_review: { status: "Held status three" } });
  const [held] = heldIds(out.batch_id);
  const a = await ST.answerStaged({ item_id: held, answer: "no" }, ctx);
  assert.notEqual(a.status, "error");
  const u = await W.wrapUndo(out.batch_id);
  assert.equal(u.status, "undone");
  assert.equal(u.message, UNDONE);
});

test("undo of a wrap that held nothing: the answer is unchanged", async () => {
  const id = await fresh();
  const { out } = await wrapOnce(id, "s-1", { pending_review: undefined });
  const u = await W.wrapUndo(out.batch_id);
  assert.equal(u.status, "undone");
  assert.equal(u.message, UNDONE);
});

// The held ids live on the ledger batch itself; the session record is only read for batches written before that.
const batchOf = (batchId) => JSON.parse(ledgerText()).batches[batchId];
const itemFile = (itemId) => join(BRAIN, "wrap", "staged", `${itemId}.json`);

test("the held ids are on the batch: a missing or damaged session record still gives the count", async () => {
  for (const damage of ["missing", "damaged"]) {
    const id = await fresh();
    const { out } = await wrapOnce(id, "s-1", { pending_review: { status: `Held status ${damage}` } });
    const [held] = heldIds(out.batch_id);
    assert.deepEqual(batchOf(out.batch_id).held, [held]);
    const rec = join(BRAIN, "sessions", `autowrap-${out.batch_id}.json`);
    if (damage === "missing") rmSync(rec); else writeFileSync(rec, "{not json");
    const u = await W.wrapUndo(out.batch_id);
    assert.equal(u.message, `${UNDONE} 1 question from that save is still waiting for your answer.`, damage);
  }
});

test("a batch written before the held field: the count comes from its session record", async () => {
  const id = await fresh();
  const { out } = await wrapOnce(id, "s-1", { pending_review: { status: "Held status old batch" } });
  const L = JSON.parse(ledgerText());
  delete L.batches[out.batch_id].held;
  writeFileSync(join(BRAIN, "wrap", "ledger.json"), JSON.stringify(L));
  const u = await W.wrapUndo(out.batch_id);
  assert.equal(u.message, `${UNDONE} 1 question from that save is still waiting for your answer.`);
});

test("undo after the held item was answered yes (applied): no extra sentence", async () => {
  const id = await fresh();
  const { out } = await wrapOnce(id, "s-1", { pending_review: { mode: "parked" } });
  const [held] = heldIds(out.batch_id);
  const a = await ST.answerStaged({ item_id: held, answer: "yes" }, ctx);
  assert.equal(ST.readItem(held).status, "applied", JSON.stringify(a));
  // the yes changed the mode after the wrap, so the wrap's own fields are untouched: undo goes ahead
  const u = await W.wrapUndo(out.batch_id);
  assert.equal(u.status, "undone", u.message);
  assert.equal(u.message, UNDONE);
});

test("an answer undone before the wrap undo: the item waits again and is counted", async () => {
  const id = await fresh();
  const { out } = await wrapOnce(id, "s-1", { pending_review: { mode: "parked" } });
  const [held] = heldIds(out.batch_id);
  const a = await ST.answerStaged({ item_id: held, answer: "yes" }, ctx);
  assert.equal((await ST.undoStagedAnswer(a.batch_id, ctx)).status, "undone");
  assert.equal(ST.readItem(held).status, "pending");
  const u = await W.wrapUndo(out.batch_id);
  assert.equal(u.message, `${UNDONE} 1 question from that save is still waiting for your answer.`);
});

test("an item mid-answer (answering) is still counted as waiting", async () => {
  const id = await fresh();
  const { out } = await wrapOnce(id, "s-1", { pending_review: { status: "Held status answering" } });
  const [held] = heldIds(out.batch_id);
  const x = JSON.parse(readFileSync(itemFile(held), "utf-8"));
  writeFileSync(itemFile(held), JSON.stringify({ ...x, status: "answering", history: [...x.history, { at: new Date().toISOString(), event: "answering" }] }, null, 2));
  assert.equal(ST.readItem(held).status, "answering");
  const u = await W.wrapUndo(out.batch_id);
  assert.equal(u.message, `${UNDONE} 1 question from that save is still waiting for your answer.`);
});

// ── Text people read: plain words, never raw ids ────────────────────────────

test("plan moves are named by the step's description in the receipt and in the answer, never by id", async () => {
  const id = await fresh();
  await setPlan({ entity_id: id, steps: ["Write the refund webhook"] }, ctx);
  const stepId = raw(id).plan[0].id;
  const { out } = await wrapOnce(id, "s-plan", { pending_review: { plan_moves: [{ step_id: stepId, to: "done", why: "merged" }] } });
  assert.ok(out.receipt.to_review.includes("Plan step 'Write the refund webhook': done"), JSON.stringify(out.receipt));
  assert.ok(!JSON.stringify(out.receipt.to_review).includes(stepId));
  const held = heldIds(out.batch_id).find((h) => ST.readItem(h).kind === "plan_move");
  assert.equal(ST.readItem(held).text, "Move plan step 'Write the refund webhook' to done: merged", "the held question names the step, never its id");
  const a = await ST.answerStaged({ item_id: held, answer: "yes" }, ctx);
  assert.equal(a.receipt, "Plan step 'Write the refund webhook': done · Undo");
});

test("a replace question and its answer name both decisions by their text, never by id", async () => {
  const id = await fresh();
  const older = (await logDecision({ entity_id: id, decision: "Use bank transfers for payments", why: "known", review_date: "2027-01-01" }, ctx)).logged;
  const newer = (await logDecision({ entity_id: id, decision: "Use Stripe for card payments", why: "fees", review_date: "2027-01-01" }, ctx)).logged;
  const DH = await import("../dist/tools/decision-human.js");
  const text = DH.replaceQuestion(older.decision, newer.decision);
  assert.equal(text, "Replace your earlier decision 'Use bank transfers for payments' with your new decision 'Use Stripe for card payments'?");
  const [held] = await ST.stageItems([{ kind: "replace", entity_id: id, text, origin: "agent", reason: "conflicts_with_new_decision", payload: { replace_id: older.id, new_id: newer.id }, said_at: new Date().toISOString() }], new Date());
  const a = await ST.answerStaged({ item_id: held, answer: "yes" }, ctx);
  assert.equal(a.receipt, "Replaced your earlier decision 'Use bank transfers for payments' with 'Use Stripe for card payments' · Undo");
  assert.ok(!/dec-/.test(a.receipt));
});

test("Codex and Cursor are described openly: no proof step, no pending fix", async () => {
  const DH = await import("../dist/tools/decision-human.js");
  assert.equal(pack.NOT_YET.codex, "Codex: BrainOS doesn't read Codex sessions in this version. Decisions you state in Codex are held until you say yes.");
  assert.equal(pack.NOT_YET.cursor, "Cursor: BrainOS doesn't read Cursor sessions in this version. Decisions you state in Cursor are held until you say yes.");
  assert.equal(DH.plainReason("codex_not_provable_yet"), "BrainOS doesn't read Codex sessions");
  assert.equal(DH.plainReason("cursor_not_provable_yet"), "BrainOS doesn't read Cursor sessions");
  for (const t of [pack.NOT_YET.codex, pack.NOT_YET.cursor, DH.plainReason("codex_not_provable_yet"), DH.plainReason("cursor_not_provable_yet")]) {
    assert.ok(!/proven|prove|yet|recorded .* session to check/.test(t), t);
  }
});

test("a reason code stored by an earlier version reads the same as the current one", async () => {
  const DH = await import("../dist/tools/decision-human.js");
  // earlier versions stored these codes with a different suffix
  assert.equal(DH.plainReason("codex_not_provable_until_s0"), DH.plainReason("codex_not_provable_yet"));
  assert.equal(DH.plainReason("cursor_not_provable_until_s0"), DH.plainReason("cursor_not_provable_yet"));
  assert.equal(DH.plainReason("codex_not_provable_until_s0"), "BrainOS doesn't read Codex sessions");
  for (const code of ["codex_not_supported_until_s0", "cursor_not_supported_until_s0", "codex_not_supported_yet", "cursor_not_supported_yet"]) assert.ok(pack.SKIPPABLE.test(code), code);
});
