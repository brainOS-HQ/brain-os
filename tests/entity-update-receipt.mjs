// entity_update replies with a short receipt, not the whole entity (0.12.0).
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = mkdtempSync(join(tmpdir(), "brain-receipt-"));
const BRAIN = join(ROOT, ".brain");
process.env.BRAIN_DIR = BRAIN;
process.env.BRAIN_OS_CONFIG_DIR = join(ROOT, "config");
delete process.env.BRAIN_EMBEDDINGS;

const { updateEntity, entityUpdateReceipt, RECEIPT_MAX_ITEM_LINES } = await import("../dist/tools/entity-update.js");
const { createLocalJsonAdapter } = await import("../dist/storage/local-json.js");
const ctx = { storage: createLocalJsonAdapter() };

// The reply exactly as the server sends it.
const reply = async (updates) => JSON.stringify(entityUpdateReceipt("proj", await updateEntity("proj", updates, ctx)), null, 2);

// Distinct item texts that never overlap each other by words.
const item = (i) => `topic${i}alpha topic${i}bravo topic${i}charlie ${"x".repeat(200)}${i}`;

beforeEach(() => {
  rmSync(BRAIN, { recursive: true, force: true });
  for (const d of ["entities", "decisions", "sessions", "patterns"]) mkdirSync(join(BRAIN, d), { recursive: true });
});
after(() => rmSync(ROOT, { recursive: true, force: true }));

test("reply stays under 4 KB for an entity with 300 open items, and carries no record or arrays", async () => {
  const items = Array.from({ length: 300 }, (_, i) => item(i));
  await updateEntity("proj", { name: "proj", open_questions: items, evidence_of_progress: "y".repeat(50_000) }, ctx);
  const text = await reply({ next_move: "ship the receipt", open_questions: [item(300)], status: "z".repeat(5000) });
  assert.ok(Buffer.byteLength(text) < 4096, `reply is ${Buffer.byteLength(text)} bytes`);
  const r = JSON.parse(text);
  assert.equal(r.entity_id, "proj");
  assert.equal(r.entity, undefined);
  assert.equal(r.totals.open_items, 301);
  assert.ok(r.changes.includes('next_move updated: "ship the receipt"'));
  assert.ok(!text.includes("topic5alpha"), "no stored items echoed");
});

test("a large first write (300 new items) is still a short reply", async () => {
  const text = await reply({ name: "proj", open_questions: Array.from({ length: 300 }, (_, i) => item(i)) });
  assert.ok(Buffer.byteLength(text) < 4096, `reply is ${Buffer.byteLength(text)} bytes`);
  const r = JSON.parse(text);
  assert.equal(r.created, true);
  assert.ok(r.changes.includes("open_questions set (300 items)"));
});

test("a duplicate add says already open, with the matched stored text, not added", async () => {
  await updateEntity("proj", { name: "proj", open_questions: ["Decide whether the pricing page shows annual billing"] }, ctx);
  const r = JSON.parse(await reply({ open_questions: ["decide whether pricing page shows annual billing too"] }));
  assert.ok(r.changes.some((c) => c === 'open item already open, matches "Decide whether the pricing page shows annual billing", not added'), r.changes.join("\n"));
  assert.ok(r.changes.some((c) => c.startsWith("open items: 0 added, 1 already open")));
  assert.equal(r.totals.open_items, 1);
});

test("an added item is named; long matched text is cut to 80 characters", async () => {
  const long = "Find out " + "w".repeat(300);
  await updateEntity("proj", { name: "proj", open_questions: [long] }, ctx);
  const r = JSON.parse(await reply({ open_questions: [long, "A brand new question about release notes"] }));
  const dup = r.changes.find((c) => c.startsWith("open item already open"));
  assert.ok(dup.length < 140, dup);
  assert.ok(r.changes.includes('open item added: "A brand new question about release notes"'));
});

test("per-item lines are capped; the rest are counted", async () => {
  await updateEntity("proj", { name: "proj", open_questions: ["seed question about things"] }, ctx);
  const r = JSON.parse(await reply({ open_questions: Array.from({ length: 60 }, (_, i) => item(i)) }));
  const itemLines = r.changes.filter((c) => c.startsWith("open item "));
  assert.equal(itemLines.length, RECEIPT_MAX_ITEM_LINES);
  assert.ok(r.changes.includes(`…and ${60 - RECEIPT_MAX_ITEM_LINES} more open item line(s) not listed`));
});

test("nothing new says so plainly", async () => {
  await updateEntity("proj", { name: "proj", status: "building" }, ctx);
  const r = JSON.parse(await reply({ status: "building" }));
  assert.deepEqual(r.changes, ["no changes: everything sent was already recorded"]);
});

test("updateEntity still returns the entity to in-process callers (wrap_auto)", async () => {
  const res = await updateEntity("proj", { name: "proj", next_move: "x" }, ctx);
  assert.equal(res.entity.next_move, "x");
});
