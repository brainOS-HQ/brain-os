// Text does not survive an undone answer: undoStagedAnswer used to keep a full
// copy of the item, text included, in wrap/staged/answered/<id>.json while the
// index row said pending, and the 90-day expiry only looked at answered rows,
// so the copy stayed for good. Now the copy is a text-free stub (ids, the
// answer, times) that expires like any answer.

import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "brain-undone-copy-")));
const BRAIN = join(ROOT, "repo", ".brain");
process.env.HOME = join(ROOT, "home");
process.env.BRAIN_DIR = BRAIN;
process.env.BRAIN_OS_CONFIG_DIR = join(ROOT, "config");
delete process.env.BRAIN_EMBEDDINGS;
delete process.env.BRAINOS_EXTRACT;
delete process.env.BRAINOS_HOOK_CHILD;

const ST = await import("../dist/tools/staged.js");
const { createLocalJsonAdapter } = await import("../dist/storage/local-json.js");
const ctx = { storage: createLocalJsonAdapter() };
const E = "proj";
const SECRET = "Move payroll to the Tuesday run for Dana";
const STAGED = join(BRAIN, "wrap", "staged");

beforeEach(() => {
  rmSync(ROOT, { recursive: true, force: true });
  for (const d of ["entities", "decisions", "sessions", "patterns", "wrap/hooks"]) mkdirSync(join(BRAIN, d), { recursive: true });
  mkdirSync(process.env.HOME, { recursive: true });
  writeFileSync(join(BRAIN, "decisions", "decisions.json"), "[]");
  writeFileSync(join(BRAIN, "patterns", "patterns.json"), "[]");
  const today = new Date().toISOString().slice(0, 10);
  writeFileSync(join(BRAIN, "entities", `${E}.json`), JSON.stringify({ id: E, name: "Proj", type: "project", status: "active", mode: "active", momentum: "medium", priority: "medium", blocked: null, next_move: "start", last_decision: null, evidence_of_progress: null, open_questions: [], related_entities: [], metadata: {}, created_at: today, last_updated: today }, null, 2));
});
after(() => rmSync(ROOT, { recursive: true, force: true }));

/** Every file under wrap/staged that still holds the text. */
function holding(text) {
  const out = [];
  const walk = (d) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (readFileSync(p, "utf8").includes(text)) out.push(p.slice(STAGED.length + 1));
    }
  };
  if (existsSync(STAGED)) walk(STAGED);
  return out;
}

async function heldAnsweredUndone(answer = "no") {
  const [id] = await ST.stageItems([{ kind: "status", entity_id: E, text: SECRET, origin: "agent" }]);
  const a = await ST.answerStaged({ item_id: id, answer }, ctx);
  assert.equal((await ST.undoStagedAnswer(a.batch_id, ctx)).status, "undone");
  assert.equal(ST.readItem(id).status, "pending");
  return id;
}

test("the undone answer's copy holds no text (only the pending item does)", async () => {
  const id = await heldAnsweredUndone("yes");
  assert.deepEqual(holding(SECRET), [`${id}.json`]);
  // the pending item is still answerable
  assert.equal((await ST.answerStaged({ item_id: id, answer: "no" }, ctx)).status, "declined");
});

test("the 90-day expiry removes the undone answer's copy (the pending item stays)", async () => {
  const id = await heldAnsweredUndone();
  assert.ok(existsSync(join(STAGED, "answered", `${id}.json`)));
  await ST.expireAnswered(new Date(Date.now() + 120 * 86_400_000));
  assert.ok(!existsSync(join(STAGED, "answered", `${id}.json`)), "expired");
  assert.equal(ST.readItem(id).status, "pending", "pending items never expire");
});
