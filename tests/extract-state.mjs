// The transcript reader's state and lock: a failed read never writes back a
// minutes-old copy of extract-state.json (a "skip it" given meanwhile stands),
// a new day's call counter replaces yesterday's, and extract.lock follows the
// store's lock protocol (never taken over by age or deleted by name).
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, realpathSync, utimesSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir, hostname } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "brain-extract-state-")));
const HOME = join(ROOT, "home");
const BRAIN = join(ROOT, "repo", ".brain");
process.env.HOME = HOME;
process.env.BRAIN_DIR = BRAIN;
process.env.BRAIN_OS_CONFIG_DIR = join(ROOT, "config");
delete process.env.BRAIN_EMBEDDINGS;
delete process.env.BRAINOS_EXTRACT;
delete process.env.BRAINOS_HOOK_CHILD;
process.env.CLAUDE_CODE_ENTRYPOINT = "cli";

const EX = await import("../dist/extract.js");
const FL = await import("../dist/utils/file-lock.js");
const { createLocalJsonAdapter } = await import("../dist/storage/local-json.js");
const ctx = { storage: createLocalJsonAdapter() };
const sk = (sid) => createHash("sha256").update(`claude-code\0${sid}`).digest("hex").slice(0, 32);
const iso = (m) => new Date(Date.now() - m * 60_000).toISOString();
const STATE = join(BRAIN, "wrap", "extract-state.json");
const readState = () => JSON.parse(readFileSync(STATE, "utf8"));

beforeEach(() => {
  rmSync(ROOT, { recursive: true, force: true });
  for (const d of ["entities", "decisions", "sessions", "patterns", "wrap/hooks"]) mkdirSync(join(BRAIN, d), { recursive: true });
  mkdirSync(join(HOME, ".claude", "projects", "p"), { recursive: true });
  writeFileSync(join(BRAIN, "decisions", "decisions.json"), "[]");
  writeFileSync(join(BRAIN, "patterns", "patterns.json"), "[]");
  const today = new Date().toISOString().slice(0, 10);
  writeFileSync(join(BRAIN, "entities", "proj.json"), JSON.stringify({ id: "proj", name: "Proj", type: "project", status: "active", mode: "active", momentum: "medium", priority: "medium", blocked: null, next_move: "start", last_decision: null, evidence_of_progress: null, open_questions: [], related_entities: [], metadata: {}, created_at: today, last_updated: today }));
});
after(() => rmSync(ROOT, { recursive: true, force: true }));

function session(sid) {
  const path = join(HOME, ".claude", "projects", "p", `${sid}.jsonl`);
  writeFileSync(path, JSON.stringify({ type: "user", origin: { kind: "human" }, entrypoint: "cli", promptSource: "typed", isSidechain: false, message: { role: "user", content: "Plan the week please" }, timestamp: iso(60) }) + "\n");
  writeFileSync(join(BRAIN, "wrap", "hooks", `${sk(sid)}.json`), JSON.stringify({ tool: "claude-code", entity_id: "proj", session_id: sid, transcript_path: path, last_activity: iso(50), ended: true, delivered_rev: null, delivered_facts: [], delivered_at: null, baseline_mtime: null, last_said_at: iso(60), last_change_at: null, started_at: iso(70), turns: 1 }));
  return sk(sid);
}

// ── the state is read once, before the model calls ──────────────────────────

test("a failed read keeps a 'skip it' given meanwhile for another session", async () => {
  const kA = session("sess-a"), kB = session("sess-b");
  const r = await EX.extractSession(BRAIN, kA, { ctx, runModel: async () => {
    assert.equal(await EX.skipSession(BRAIN, kB), true);
    throw new Error("model unavailable");
  } });
  assert.equal(r.status, "pending");
  const s = readState();
  assert.equal(s.sessions[kB]?.reason, "skipped_by_owner", "B's skip survives A's failed read");
  assert.equal(s.sessions[kB]?.status, "done");
  assert.equal(s.sessions[kA]?.status, "pending", "A's own entry is still written");
  assert.equal(s.calls, 1, "A's model call is still counted");
  assert.equal(EX.sessionsToExtract(BRAIN, Date.now() + 7 * 3600_000).includes(kB), false, "B is never due again");
});

test("a 'skip it' for the session being read stands when its read fails", async () => {
  const kA = session("sess-a");
  await EX.extractSession(BRAIN, kA, { ctx, runModel: async () => {
    assert.equal(await EX.skipSession(BRAIN, kA), true);
    throw new Error("model unavailable");
  } });
  assert.equal(readState().sessions[kA]?.reason, "skipped_by_owner");
  assert.equal(EX.sessionsToExtract(BRAIN, Date.now() + 7 * 3600_000).includes(kA), false);
});

test("a read that succeeds on a new day counts today's calls only, not the max with yesterday's", async () => {
  const kA = session("sess-a");
  writeFileSync(STATE, JSON.stringify({ v: 1, sessions: {}, day: "2000-01-01", calls: 15 }));
  const r = await EX.extractSession(BRAIN, kA, { ctx, runModel: async () => JSON.stringify({ v: 2 }) });
  assert.equal(r.status, "done");
  const s = readState();
  assert.equal(s.day, new Date().toISOString().slice(0, 10));
  assert.equal(s.calls, 2, "today's count is today's calls only (one extract + one verify)");
});

// ── extract.lock ────────────────────────────────────────────────────────────

function writeLocks(owner, ageMs = 0) {
  // the earlier place (wrap/extract.lock, judged by age) and the store's lock folder
  const old = join(BRAIN, "wrap", "extract.lock");
  writeFileSync(old, `${owner.pid} ${owner.started}`);
  mkdirSync(join(BRAIN, ".locks"), { recursive: true });
  const nu = join(BRAIN, ".locks", "extract.lock");
  writeFileSync(nu, JSON.stringify(owner));
  if (ageMs) { const t = (Date.now() - ageMs) / 1000; utimesSync(old, t, t); utimesSync(nu, t, t); }
}

test("an old extract lock whose owner is alive is never taken over by age", async () => {
  const kA = session("sess-a");
  writeLocks({ token: "live", pid: process.pid, host: hostname(), started: new Date().toISOString() }, 11 * 60_000);
  let called = false;
  const r = await EX.extractSession(BRAIN, kA, { ctx, runModel: async () => { called = true; throw new Error("x"); } });
  assert.equal(r.status, "busy");
  assert.equal(called, false, "a second extractor never runs beside a live one");
});

test("a dead owner's extract lock is taken over and released", async () => {
  const kA = session("sess-a");
  writeLocks({ token: "dead", pid: 99999999, host: hostname(), started: new Date().toISOString() }, 11 * 60_000);
  const r = await EX.extractSession(BRAIN, kA, { ctx, runModel: async () => { throw new Error("model unavailable"); } });
  assert.equal(r.status, "pending");
  const again = await EX.extractSession(BRAIN, kA, { ctx, runModel: async () => { throw new Error("model unavailable"); } });
  assert.equal(again.status, "pending", "the lock was released after the run");
});

test("waiters on a dead owner's extract lock never hold it two at a time", { timeout: 180_000 }, async () => {
  const kA = session("sess-a");
  const child = fileURLToPath(new URL("./helpers/extract-lock-child.mjs", import.meta.url));
  const TRIALS = 20, N = 8;
  let overlaps = 0;
  for (let t = 0; t < TRIALS; t++) {
    rmSync(join(BRAIN, ".locks"), { recursive: true, force: true });
    writeLocks({ token: `dead-${t}`, pid: 99999999, host: hostname(), started: new Date().toISOString() }, 11 * 60_000);
    const startAt = Date.now() + 700;
    const outs = await Promise.all(Array.from({ length: N }, () => new Promise((res) => {
      let o = "";
      const c = spawn(process.execPath, [child, BRAIN, kA, String(startAt)], { env: { ...process.env, DO_NOT_TRACK: "1" } });
      c.stdout.on("data", (d) => (o += d));
      c.on("close", () => res(o));
    })));
    for (const o of outs) assert.match(o, /^(?:OVERLAP|pending|busy)$/, `a child ended with "${o}"`);
    assert.ok(outs.some((o) => o !== "busy"), "one waiter took the dead owner's lock");
    if (outs.includes("OVERLAP")) overlaps++;
  }
  assert.equal(overlaps, 0, `${overlaps}/${TRIALS} trials had two extractors in the lock at once`);
});

test("extract sorts first in the lock order: asking for it while holding entities is refused", async () => {
  mkdirSync(join(BRAIN, ".locks"), { recursive: true });
  const h = await FL.acquireLock("entities");
  try {
    await assert.rejects(FL.acquireLock("extract", { held: [h] }), (e) => e instanceof FL.LockOrderError);
  } finally { await h.release(); }
  // and the other way round is allowed
  const x = await FL.acquireLock("extract");
  try { const d = await FL.acquireLock("decisions", { held: [x] }); await d.release(); } finally { await x.release(); }
});
