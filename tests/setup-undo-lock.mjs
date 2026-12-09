// `setup --undo` at remove's level (a run that removed a file, a second
// project's own link and route, Codex/Cursor records), the ledger rolled back
// with the files after a crash before the commit, and setup.lock taken over
// safely after a crashed setup. Temp HOME only.
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, realpathSync, readdirSync } from "node:fs";
import { tmpdir, hostname } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const S = await import("../dist/setup/plan.js");
const A = await import("../dist/setup/apply.js");
const R = await import("../dist/setup/remove.js");
const RUN = await import("../dist/setup/run.js");
const FL = await import("../dist/utils/file-lock.js");

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "brain-undo-lock-")));
const HOME = join(ROOT, "home");
const realHome = process.env.HOME;
process.env.HOME = HOME;
const env = (project) => ({ home: HOME, project, nodePath: process.execPath, artifactId: "a".repeat(32), version: "9.9.9", commit: null, tools: { "claude-code": true, codex: true, cursor: true } });
const opts = { noSeed: true, messageCopies: "off" };
const rd = (p) => { try { return readFileSync(p, "utf8"); } catch { return null; } };
const mk = (name) => { const d = join(ROOT, name); mkdirSync(d, { recursive: true }); return d; };
const ledgerOf = (p, proj) => JSON.parse(readFileSync(A.ledgerFile(A.installDir(p.cfg, A.installId(proj))), "utf8"));

beforeEach(() => {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(HOME, { recursive: true });
  for (const k of Object.keys(A._crash)) delete A._crash[k];
});
after(() => { rmSync(ROOT, { recursive: true, force: true }); process.env.HOME = realHome; });

test("undo of a run that removed the old Cursor rule finishes, and puts every file back", () => {
  const proj = mk("proj");
  const p = S.paths(env(proj));
  mkdirSync(join(proj, ".cursor/rules"), { recursive: true });
  writeFileSync(join(proj, ".cursor/rules/brain-os.mdc"), S.PRIOR_CURSOR_RULES[0]);
  writeFileSync(join(proj, "CLAUDE.md"), "# mine\n");
  assert.equal(A.applyPlan(S.buildPlan(env(proj), opts)).status, "applied");
  assert.equal(existsSync(join(proj, ".cursor/rules/brain-os.mdc")), false, "setup took the earlier rule out");
  const r = A.undoLatest(p.cfg, proj);
  assert.equal(r.status, "applied", r.message);
  assert.equal(rd(join(proj, ".cursor/rules/brain-os.mdc")), S.PRIOR_CURSOR_RULES[0], "the earlier rule is back");
  assert.equal(rd(join(proj, "CLAUDE.md")), "# mine\n");
  assert.equal(existsSync(join(proj, ".mcp.json")), false);
  assert.equal((rd(p.globalClaude) ?? "").includes("dispatch.sh"), false, "the user-wide hooks went too");
  assert.equal(ledgerOf(p, proj).runs.length, 0);
  assert.equal(A.undoLatest(p.cfg, proj).status, "noop", "a second undo has nothing left to do");
});

test("undo in a second project takes its own link and route out; the first project keeps its own", () => {
  const a = mk("A"), b = mk("B");
  for (const pr of [a, b]) assert.equal(A.applyPlan(S.buildPlan(env(pr), opts)).status, "applied");
  const p = S.paths(env(b));
  const linked = (x) => JSON.parse(rd(p.map)).entries.some((e) => e.path === x);
  const routed = (x) => (rd(p.routing) ?? "").split("\n").some((l) => l.startsWith(x + "\t"));
  assert.ok(linked(b) && routed(b));
  const r = A.undoLatest(p.cfg, b);
  assert.equal(r.status, "applied", r.message);
  assert.equal(linked(b), false, "B is no longer in workspaces.json");
  assert.equal(routed(b), false, "B is no longer in dispatch.tsv");
  assert.ok(linked(a) && routed(a), "A's link and route are kept");
  // and remove in B has nothing of B's left to miss
  R.removeSetup(env(b));
  assert.equal(linked(b) || routed(b), false);
  assert.ok(linked(a) && routed(a));
});

test("after setup and undo, the next setup does not read Codex and Cursor as off by your choice", () => {
  const proj = mk("proj");
  const e = env(proj);
  const p = S.paths(e);
  assert.equal(A.applyPlan(S.buildPlan(e, opts)).status, "applied");
  assert.equal(A.undoLatest(p.cfg, proj).status, "applied");
  const tools = Object.keys(JSON.parse(rd(p.laptopLedger) ?? '{"tools":{}}').tools ?? {});
  assert.deepEqual(tools, [], "the laptop record forgets every tool undo took out");
  RUN.noteRemovedByUser(e);
  for (const t of ["claude-code", "codex", "cursor"]) assert.equal(S.offByChoice(e, t), null, t);
  assert.doesNotMatch(rd(p.state) ?? "", /removed_by_user"\s*:\s*\{[^}]*(codex|cursor)/);
});

test("undo after the user edited the project's .mcp.json: the file is kept as theirs and its ledger entry stays, so remove can still take BrainOS's entry out", () => {
  const proj = mk("proj");
  const e = env(proj);
  const p = S.paths(e);
  assert.equal(A.applyPlan(S.buildPlan(e, opts)).status, "applied");
  const f = join(proj, ".mcp.json");
  assert.ok(ledgerOf(p, proj).entries[f], "setup wrote .mcp.json");
  const doc = JSON.parse(rd(f));
  doc.mcpServers.mine = { command: "my-server" };
  writeFileSync(f, JSON.stringify(doc, null, 2) + "\n");
  const r = A.undoLatest(p.cfg, proj);
  assert.equal(r.status, "applied", r.message);
  assert.ok(r.message.includes(f), `listed as kept: ${r.message}`);
  assert.ok(JSON.parse(rd(f)).mcpServers.mine, "the user's edit stays");
  assert.ok(ledgerOf(p, proj).entries[f], "the ledger entry for .mcp.json is still there");
  const rm = R.removeSetup(e);
  assert.equal(rm.status, "applied", rm.message);
  assert.deepEqual(Object.keys(JSON.parse(rd(f)).mcpServers), ["mine"], "remove takes BrainOS's entry out, the user's stays");
});

test("a crash just before the commit rolls the ledger and receipt back with the files", () => {
  const proj = mk("proj");
  const e = env(proj);
  const p = S.paths(e);
  const dir = A.installDir(p.cfg, A.installId(proj));
  A._crash.at = "before-commit";
  assert.throws(() => A.applyPlan(S.buildPlan(e, opts)), /crash at before-commit/);
  delete A._crash.at;
  // the next setup command recovers under the lock first
  assert.equal(A.undoLatest(p.cfg, proj).status, "noop", "no run recorded for files that were rolled back");
  assert.equal(existsSync(join(dir, "txn.json")), false);
  assert.equal((JSON.parse(rd(A.ledgerFile(dir)) ?? '{"runs":[]}').runs ?? []).length, 0);
  assert.equal(A.applyPlan(S.buildPlan(e, opts)).status, "applied");
  const led = ledgerOf(p, proj);
  assert.equal(Object.values(led.entries).filter((x) => x.mixed).length, 0, "nothing marked mixed");
  const r = R.removeSetup(e);
  assert.equal(r.status, "applied", r.message);
  assert.equal(existsSync(join(proj, ".cursor/rules/brain-os-start.mdc")), false, "remove takes the rule out");
  assert.equal(r.notes.some((n) => /by hand/.test(n)), false, r.notes.join("\n"));
});

test("a crash before the commit of a second run puts the first run's ledger back", () => {
  const proj = mk("proj");
  const e = env(proj);
  const p = S.paths(e);
  const dir = A.installDir(p.cfg, A.installId(proj));
  assert.equal(A.applyPlan(S.buildPlan(e, opts)).status, "applied");
  const first = rd(A.ledgerFile(dir));
  writeFileSync(join(proj, "AGENTS.md"), "# agents\n"); // something for a second run to do
  const plan = S.buildPlan(e, opts);
  assert.equal(plan.noop, false, "the second run has something to write");
  A._crash.at = "before-commit";
  assert.throws(() => A.applyPlan(plan), /crash at before-commit/);
  delete A._crash.at;
  A.recoverAll(p.cfg);
  assert.equal(rd(A.ledgerFile(dir)), first);
});

test("a planted journal whose run id climbs out of receipts/ makes recovery delete nothing outside the install's receipts", () => {
  const a = mk("A"), b = mk("B");
  for (const pr of [a, b]) assert.equal(A.applyPlan(S.buildPlan(env(pr), opts)).status, "applied");
  const p = S.paths(env(a));
  const dir = A.installDir(p.cfg, A.installId(a));
  const other = A.ledgerFile(A.installDir(p.cfg, A.installId(b)));
  const sentinel = join(p.cfg, "installs", "keep-me");
  writeFileSync(sentinel, "x");
  for (const txn of ["../..", "..", "x/../../..", "/tmp"]) {
    writeFileSync(join(dir, "txn.json"), JSON.stringify({ txn, install: A.installId(a), steps: [], state: "open", ledger: "saved" }));
    const r = A.recoverAll(p.cfg);
    assert.ok(existsSync(join(dir, "txn.json")), `${txn}: the journal is left for a person to look at`);
    assert.deepEqual(r.failed, [dir], `${txn}: the install is reported failed`);
    assert.ok(existsSync(sentinel), `${txn}: a file beside the installs is still there`);
    assert.ok(existsSync(other), `${txn}: the other project's ledger is still there`);
    assert.ok(existsSync(A.ledgerFile(dir)), `${txn}: this install's ledger is still there`);
    rmSync(join(dir, "txn.json"));
  }
  assert.equal(A.undoLatest(p.cfg, a).status, "applied", "this install's own run can still be undone");
});

test("a planted journal with a bad run id or step number moves nothing into installs/ and deletes nothing", () => {
  const a = mk("A");
  assert.equal(A.applyPlan(S.buildPlan(env(a), opts)).status, "applied");
  const p = S.paths(env(a));
  const dir = A.installDir(p.cfg, A.installId(a));
  const installs = join(p.cfg, "installs");
  const target = join(a, "CLAUDE.md");
  const cap = `${target}.brainos-capture-x-0`;
  writeFileSync(target, "# mine\n"); // the target is there and is neither the step's before nor its after
  const before = readdirSync(installs).sort();
  const targetBytes = rd(target);
  const bad = "f".repeat(64), other = "e".repeat(64);
  for (const [txn, n] of [["../..", 0], ["..", 0], ["a/../..", 0], [5, 0], [null, 0], ["good", "../../../x"], ["good", -1], ["good", 1.5], ["good", "0"], ["good", undefined]]) {
    const label = `${JSON.stringify(txn)} / ${JSON.stringify(n)}`;
    writeFileSync(cap, "captured bytes\n");
    // a conflicting step: the capture would be moved to conflicts/<txn>/<n>-CLAUDE.md
    writeFileSync(join(dir, "txn.json"), JSON.stringify({ txn, install: A.installId(a), state: "open", ledger: "saved", steps: [{ n, path: target, kind: "file", pre: bad, post: other, capture: cap }] }));
    const r = A.recoverAll(p.cfg);
    assert.deepEqual(readdirSync(installs).sort(), before, `${label}: nothing new in installs/`);
    assert.equal(rd(cap), "captured bytes\n", `${label}: the capture stays where it is`);
    assert.equal(rd(target), targetBytes, `${label}: the file is untouched`);
    assert.ok(existsSync(A.ledgerFile(dir)), `${label}: the ledger is still there`);
    assert.equal(existsSync(join(dir, "conflicts")), false, `${label}: no conflicts folder`);
    assert.deepEqual(r.failed, [dir], `${label}: the install is reported failed`);
    assert.ok(existsSync(join(dir, "txn.json")), `${label}: the journal is left`);
    rmSync(join(dir, "txn.json"));
  }
  rmSync(cap);
  assert.equal(A.undoLatest(p.cfg, a).status, "applied", "this install's own run can still be undone");
});

// ── recoverDeadLockSync ─────────────────────────────────────────────────────

test("recoverDeadLockSync keeps a lock whose bytes changed, removes the dead bytes, and gives up while a live owner holds the mutex", () => {
  const d = mk("locks");
  const lock = join(d, "x.lock");
  const dead = JSON.stringify({ token: "dead", pid: 999999, host: hostname(), started: new Date().toISOString() });
  const live = JSON.stringify({ token: "live", pid: process.pid, host: hostname(), started: new Date().toISOString() });
  // judged dead, then taken by a live owner before the mutex: kept
  writeFileSync(lock, live);
  assert.equal(FL.recoverDeadLockSync(lock, dead, Date.now() + 1000), true);
  assert.equal(rd(lock), live, "a lock whose bytes changed is kept");
  // still the dead bytes: removed, and the mutex is gone
  writeFileSync(lock, dead);
  assert.equal(FL.recoverDeadLockSync(lock, dead, Date.now() + 1000), true);
  assert.equal(existsSync(lock), false, "the dead lock is removed");
  assert.equal(existsSync(`${lock}.recover`), false, "the mutex is released");
  // the mutex held by a live owner: false at the deadline, lock kept
  writeFileSync(lock, dead);
  writeFileSync(`${lock}.recover`, live);
  assert.equal(FL.recoverDeadLockSync(lock, dead, Date.now() + 200), false);
  assert.equal(rd(lock), dead, "the lock is kept while the mutex is held");
  assert.equal(rd(`${lock}.recover`), live, "the live owner's mutex is kept");
});

// ── several waiters on a crashed setup's lock ───────────────────────────────

const CHILD = fileURLToPath(new URL("./helpers/setup-lock-child.mjs", import.meta.url));
const DIST = fileURLToPath(new URL("../dist/", import.meta.url));

test("a crashed setup's lock is taken over by one waiter at a time", async () => {
  const TRIALS = 20, N = 6;
  let overlaps = 0;
  for (let t = 0; t < TRIALS; t++) {
    const cfg = mk(`cfg${t}`);
    writeFileSync(join(cfg, "setup.lock"), JSON.stringify({ pid: 999999, started: new Date().toISOString(), host: hostname(), txn: "dead" }));
    const startAt = Date.now() + 600;
    const outs = await Promise.all(Array.from({ length: N }, (_, i) => new Promise((res) => {
      let o = "";
      const c = spawn(process.execPath, [CHILD, DIST, cfg, String(i), String(startAt)], { env: { ...process.env, HOME, DO_NOT_TRACK: "1" } });
      c.stdout.on("data", (d) => (o += d));
      c.on("close", () => res(o));
    })));
    assert.equal(outs.filter((o) => o === "ok" || o === "OVERLAP").length, N, `every waiter got the lock: ${outs.join(",")}`);
    if (outs.includes("OVERLAP")) overlaps++;
  }
  assert.equal(overlaps, 0, `${overlaps}/${TRIALS} trials had two setups inside setup.lock at once`);
});
