// One lock, one journal, guarded entity writes (fields change only through
// rev-guarded writes).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, symlinkSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BRAIN = mkdtempSync(join(tmpdir(), "brainos-estore-"));
process.env.BRAIN_DIR = BRAIN;
process.env.BRAIN_OS_CONFIG_DIR = join(BRAIN, "..", "cfg-" + process.pid);
for (const d of ["entities", "decisions", "sessions", "patterns"]) mkdirSync(join(BRAIN, d), { recursive: true });
writeFileSync(join(BRAIN, "decisions", "decisions.json"), "[]");

const ES = await import("../dist/storage/entity-store.js");
const { LocalJsonAdapter } = await import("../dist/storage/local-json.js");
const { updateEntity } = await import("../dist/tools/entity-update.js");
const { readEntity } = await import("../dist/tools/entity-read.js");
const { logDecision } = await import("../dist/tools/decision-log.js");
const { setPlan, addPlanSteps } = await import("../dist/tools/plan-update.js");
const { withFileLock, acquireLock, LockOrderError } = await import("../dist/utils/file-lock.js");
const prov = await import("../dist/utils/provenance.js");

const storage = new LocalJsonAdapter();
const ctx = { storage };
let n = 0;
const raw = (id) => JSON.parse(readFileSync(join(BRAIN, "entities", `${id}.json`), "utf-8"));
async function fresh() {
  const id = `proj-${++n}`;
  await updateEntity(id, { name: id, next_move: "Write the tests", open_questions: ["Which port?"] }, ctx);
  return id;
}
const dec = (id, text) => ({ entity_id: id, decision: text, why: "simpler", review_date: "2027-01-01" });

test("a stale whole-entity write is refused with a rev conflict; nothing is overwritten", async () => {
  const id = await fresh();
  const stale = await storage.getEntity(id);
  await updateEntity(id, { next_move: "Run the crash tests" }, ctx);
  await assert.rejects(storage.putEntity(id, { ...stale, next_move: "Stale writer" }), (e) => e instanceof ES.EntityRevConflictError && e.groups.includes("routine"));
  assert.equal(raw(id).next_move, "Run the crash tests");
  // a write changing no group that moved is fine
  await storage.putEntity(id, { ...(await storage.getEntity(id)), priority: "low" });
  assert.equal(raw(id).priority, "low");
});

test("A→B→A: putting the old value back still refuses a copy read before it (revs only increase)", async () => {
  const id = await fresh();
  const stale = await storage.getEntity(id);
  await updateEntity(id, { next_move: "B" }, ctx);
  await updateEntity(id, { next_move: "Write the tests" }, ctx);
  await assert.rejects(storage.putEntity(id, { ...stale, open_questions: ["Which port?"], next_move: "C" }), (e) => e instanceof ES.EntityRevConflictError);
  assert.equal(raw(id).next_move, "Write the tests");
});

test("the provenance writer refuses a stale copy too, and keeps stamps", async () => {
  const id = await fresh();
  const stale = await storage.getEntity(id);
  await updateEntity(id, { open_questions: ["A newer question entirely"] }, ctx);
  await assert.rejects(prov.writeEntity(ctx, id, { ...stale, open_questions: ["only the old one"] }), (e) => e instanceof ES.EntityRevConflictError);
  const e = raw(id);
  for (const q of e.open_questions) assert.ok(prov.readItemMeta(e, q).known, q);
});

test("writers touching different fields never conflict, also concurrently", async () => {
  const id = await fresh();
  await setPlan({ entity_id: id, steps: ["One", "Two"] }, ctx);
  await Promise.all([
    updateEntity(id, { status: "Halfway there" }, ctx),
    logDecision(dec(id, "Ship Friday"), ctx),
    addPlanSteps({ entity_id: id, steps: ["Three"] }, ctx),
    updateEntity(id, { open_questions: ["Kestrel zebra quartz harmonica"] }, ctx),
  ]);
  const e = raw(id);
  assert.equal(e.status, "Halfway there");
  assert.equal(e.last_decision, "Ship Friday");
  assert.deepEqual(e.plan.map((s) => s.description), ["One", "Two", "Three"]);
  assert.ok(e.open_questions.includes("Kestrel zebra quartz harmonica"));
  for (const q of e.open_questions) assert.ok(prov.readItemMeta(e, q).known, `stamp for ${q}`);
});

test("two processes adding items at the same time lose nothing", async () => {
  const id = await fresh();
  const child = (tag) => new Promise((resolve, reject) => {
    const code = `
      const { updateEntity } = await import(${JSON.stringify(join(ROOT, "dist/tools/entity-update.js"))});
      const { LocalJsonAdapter } = await import(${JSON.stringify(join(ROOT, "dist/storage/local-json.js"))});
      const ctx = { storage: new LocalJsonAdapter() };
      const W = ${JSON.stringify(tag)} === "a"
        ? ["amber","birch","cobalt","dune","ember","fjord","garnet","heron","indigo","juniper","krill","lagoon","maple","nectar","onyx","pebble"]
        : ["quill","raven","saffron","thistle","umber","violet","walnut","xenon","yarrow","zinnia","acorn","basalt","cedar","delta","egret","flint"];
      for (let i = 0; i < 8; i++) await updateEntity(${JSON.stringify(id)}, { open_questions: [W[i * 2] + " " + W[i * 2 + 1] + " zq${tag}" + i] }, ctx);
    `;
    const p = spawn(process.execPath, ["--input-type=module", "-e", code], { env: { ...process.env, DO_NOT_TRACK: "1" }, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (d) => (err += d));
    p.on("exit", (c) => (c === 0 ? resolve() : reject(new Error(err))));
  });
  await Promise.all([child("a"), child("b")]);
  const qs = raw(id).open_questions;
  for (const tag of ["a", "b"]) for (let i = 0; i < 8; i++) assert.ok(qs.some((q) => q.includes(`zq${tag}${i}`)), `${tag}${i}`);
});

test("reads wait for a live commit by another holder and see its result", async () => {
  const id = await fresh();
  let reads;
  await withFileLock("entities", async () => {
    writeFileSync(join(BRAIN, "entities", `${id}.json`), JSON.stringify({ ...raw(id), next_move: "Half written" }));
    reads = Promise.all([storage.getEntity(id), storage.listEntities()]);
    await new Promise((r) => setTimeout(r, 120));
    writeFileSync(join(BRAIN, "entities", `${id}.json`), JSON.stringify({ ...raw(id), next_move: "Committed" }));
  });
  const [one, all] = await reads;
  assert.equal(one.next_move, "Committed");
  assert.equal(all.find((e) => e.id === id).next_move, "Committed");
});

test("a crash after the journal is written is rolled forward by the next read", async () => {
  const id = await fresh();
  const next = { ...raw(id), next_move: "Rolled forward" };
  await assert.rejects(ES.withEntitiesLock(async (h) => {
    // two files: a one-file commit needs no journal
    await ES.commitWrapFiles([{ path: join(BRAIN, "entities", `${id}.json`), text: JSON.stringify(next, null, 2) }, { path: join(BRAIN, "sessions", "marker.json"), text: "{}" }], h, { _afterJournal: async () => { throw new Error("crash"); } });
  }), /crash/);
  assert.notEqual(raw(id).next_move, "Rolled forward", "the file itself was not written yet");
  assert.equal((await storage.getEntity(id)).next_move, "Rolled forward");
});

test("lock order is fixed: entities before audit", async () => {
  await withFileLock("audit", async (h) => {
    await assert.rejects(acquireLock("entities", { held: [h] }), (e) => e instanceof LockOrderError);
  });
});

test("entity_read shows neither revs nor provenance", async () => {
  const id = await fresh();
  const r = await readEntity(id, ctx);
  assert.equal(r.entity.revs, undefined);
  assert.equal(r.entity.provenance, undefined);
  assert.ok(raw(id).revs);
});

// ── Journals, stale locks and a damaged ledger ───────────────────────────────

const plantJournal = (files) => { mkdirSync(join(BRAIN, "wrap"), { recursive: true }); writeFileSync(join(BRAIN, "wrap", "commit-journal.json"), JSON.stringify({ files })); };

test("a planted journal naming a path outside the store, a '..' path or a symlink writes nothing", async () => {
  const id = await fresh();
  const outside = join(BRAIN, "..", "..", `outside-${process.pid}.txt`);
  const link = join(BRAIN, "entities", "linked.json");
  symlinkSync(join(BRAIN, "..", `target-${process.pid}.txt`), link);
  for (const path of [outside, join(BRAIN, "entities", "..", "..", `dotdot-${process.pid}.json`), link, join(BRAIN, "entities", "ok.txt")]) {
    plantJournal([{ path: join(BRAIN, "entities", `${id}.json`), text: "{}" }, { path, text: "PWNED" }]);
    const e = await storage.getEntity(id);
    assert.ok(e && e.id === id, "reads keep working and the entity was not overwritten");
    assert.equal(existsSync(join(BRAIN, "wrap", "commit-journal.json")), false, "the journal was set aside");
  }
  assert.equal(existsSync(outside), false);
  assert.equal(existsSync(join(BRAIN, "..", `target-${process.pid}.txt`)), false);
  assert.ok(readdirSync(join(BRAIN, "wrap")).some((f) => f.startsWith("commit-journal.rejected-")));
});

test("a valid journal for the store's own files is still replayed", async () => {
  const id = await fresh();
  plantJournal([{ path: join(BRAIN, "entities", `${id}.json`), text: JSON.stringify({ ...raw(id), next_move: "Replayed" }) }, { path: join(BRAIN, "sessions", "s.json"), text: "{}" }]);
  assert.equal((await storage.getEntity(id)).next_move, "Replayed");
});

test("an unparseable journal is set aside with no write and reads go on", async () => {
  const id = await fresh();
  mkdirSync(join(BRAIN, "wrap"), { recursive: true });
  writeFileSync(join(BRAIN, "wrap", "commit-journal.json"), "{ torn");
  assert.equal((await storage.getEntity(id)).id, id);
});

test("a lock left by a process from before the last boot, and a crashed recovery lock, never block", async () => {
  const { hostname } = await import("node:os");
  const id = await fresh();
  mkdirSync(join(BRAIN, ".locks"), { recursive: true });
  const old = { token: "t-old", pid: process.pid, host: hostname(), started: "2001-01-01T00:00:00.000Z" }; // live pid, but older than this boot
  writeFileSync(join(BRAIN, ".locks", "entities.lock"), JSON.stringify(old));
  writeFileSync(join(BRAIN, ".locks", "entities.lock.recover"), JSON.stringify({ ...old, token: "t-rec" }));
  const t0 = Date.now();
  await updateEntity(id, { status: "after a reboot" }, ctx);
  assert.ok(Date.now() - t0 < 5000);
  assert.equal(raw(id).status, "after a reboot");
});

test("a damaged ledger does not break entity reads and writes", async () => {
  const id = await fresh();
  mkdirSync(join(BRAIN, "wrap"), { recursive: true });
  writeFileSync(join(BRAIN, "wrap", "ledger.json"), "{ damaged");
  assert.equal((await storage.getEntity(id)).id, id);
  await updateEntity(id, { status: "still writable" }, ctx);
  assert.equal(raw(id).status, "still writable");
  // the next wrap call sets the damaged file aside, starts a fresh ledger and says so once
  const W = await import("../dist/tools/wrap-ledger.js");
  const p = await W.wrapPrepare(id, "s");
  assert.equal(p.status, "prepared");
  assert.equal(p.notice, W.LEDGER_RESET);
  assert.ok(readdirSync(join(BRAIN, "wrap")).some((f) => /^ledger\.damaged-.*\.json$/.test(f)), "set aside next to it");
  assert.equal(JSON.parse(readFileSync(join(BRAIN, "wrap", "ledger.json"), "utf8")).prepared[p.prepare_id].entity_id, id);
  writeFileSync(join(BRAIN, "wrap", "ledger.json"), "{}");
});

test("a journal naming a directory, a journal that is a directory, or an oversized journal is set aside; reads go on", async () => {
  const id = await fresh();
  plantJournal([{ path: join(BRAIN, "entities"), text: "x" }]);
  assert.equal((await storage.getEntity(id)).id, id);
  plantJournal(Array.from({ length: 100 }, (_, i) => ({ path: join(BRAIN, "sessions", `s${i}.json`), text: "{}" })));
  assert.equal((await storage.getEntity(id)).id, id);
  assert.equal(existsSync(join(BRAIN, "sessions", "s0.json")), false);
  mkdirSync(join(BRAIN, "wrap", "commit-journal.json"), { recursive: true });
  assert.equal((await storage.getEntity(id)).id, id);
});
