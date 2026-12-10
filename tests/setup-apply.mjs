// brain-os setup: the apply engine.
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, existsSync, realpathSync } from "node:fs";
import { tmpdir, hostname } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

const S = await import("../dist/setup/plan.js");
const A = await import("../dist/setup/apply.js");
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "brain-apply-")));
const HOME = join(ROOT, "home");
const PROJ = join(ROOT, "proj");
const env = () => ({ home: HOME, project: PROJ, nodePath: process.execPath, artifactId: "c".repeat(32), version: "0.12.0", tools: { "claude-code": true, codex: true, cursor: true } });
const sha = (b) => createHash("sha256").update(b).digest("hex");
const tree = (dir) => (existsSync(dir) ? readdirSync(dir, { recursive: true }).sort().map((f) => { const p = join(dir, f); const st = statSync(p); return `${f}:${st.isFile() ? sha(readFileSync(p)) : "d"}:${st.mtimeMs}:${st.ino}`; }).join("\n") : "");
const userFiles = () => {
  mkdirSync(join(HOME, ".codex"), { recursive: true });
  writeFileSync(join(HOME, ".codex", "hooks.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "mine" }] }] } }));
  writeFileSync(join(PROJ, "CLAUDE.md"), "# my rules\n");
};
const snapshotUser = () => ({ codex: readFileSync(join(HOME, ".codex", "hooks.json"), "utf8"), claude: readFileSync(join(PROJ, "CLAUDE.md"), "utf8") });
const installDir = () => A.installDir(S.paths(env()).cfg, A.installId(PROJ));

beforeEach(() => {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(HOME, { recursive: true });
  mkdirSync(PROJ, { recursive: true });
  for (const k of Object.keys(A._crash)) delete A._crash[k];
});
after(() => rmSync(ROOT, { recursive: true, force: true }));

test("apply writes exactly the planned bytes, keeps other entries, records the ledger; the rerun is a literal no-op", () => {
  userFiles();
  const plan = S.buildPlan(env());
  const r = A.applyPlan(plan);
  assert.equal(r.status, "applied", r.message);
  for (const i of plan.items) if (i.next) assert.equal(readFileSync(i.path, "utf8"), i.next, i.path);
  assert.ok(existsSync(join(PROJ, ".brain", "entities")));
  const codex = JSON.parse(readFileSync(join(HOME, ".codex", "hooks.json"), "utf8"));
  assert.equal(codex.hooks.Stop[0].hooks[0].command, "mine");
  const ledger = JSON.parse(readFileSync(join(installDir(), "ledger.json"), "utf8"));
  assert.equal(ledger.entries[realpathSync(join(HOME, ".codex", "hooks.json"))].kind, "replaced");
  assert.equal(ledger.entries[join(PROJ, ".mcp.json")].kind, "created");
  // setup once per laptop: Claude Code's entries are user-wide, owned by the laptop ledger, never a project's
  assert.equal(existsSync(join(PROJ, ".claude", "settings.local.json")), false);
  assert.equal(ledger.entries[join(HOME, ".claude", "settings.json")], undefined);
  assert.equal(JSON.parse(readFileSync(S.paths(env()).laptopLedger, "utf8")).tools["claude-code"].path, join(HOME, ".claude", "settings.json"));
  // runtime and link are later steps; with them faked in place the rerun must write nothing
  const p = S.paths(env());
  mkdirSync(join(p.runtime, "bin"), { recursive: true }); writeFileSync(join(p.runtime, "bin", "brain-os.js"), "");
  writeFileSync(p.map, JSON.stringify({ version: 1, entries: [{ path: realpathSync(PROJ), entity_id: "proj" }] }));
  const before = tree(ROOT);
  const again = A.applyPlan(S.buildPlan(env()));
  assert.equal(again.status, "noop");
  assert.equal(tree(ROOT), before, "no lock, journal, receipt or log written on a no-op");
});

test("a target changed between the plan and 'y' aborts with nothing written", () => {
  userFiles();
  const plan = S.buildPlan(env());
  writeFileSync(join(PROJ, "CLAUDE.md"), "# my rules, edited after the plan\n");
  const r = A.applyPlan(plan);
  assert.equal(r.status, "conflict");
  assert.equal(readFileSync(join(PROJ, "CLAUDE.md"), "utf8"), "# my rules, edited after the plan\n");
  assert.equal(existsSync(join(PROJ, ".claude", "settings.local.json")), false);
});

for (const at of ["after-journal", "after-temp-6", "after-capture-6", "after-publish-6", "before-commit"]) {
  test(`crash ${at}: the next setup rolls everything back to the user's exact bytes first`, () => {
    userFiles();
    const before = snapshotUser();
    A._crash.at = at;
    assert.throws(() => A.applyPlan(S.buildPlan(env())), new RegExp(`crash at ${at}`));
    delete A._crash.at;
    assert.equal(A.pendingRecovery(S.paths(env()).cfg, PROJ), true);
    const release = A.acquireSetupLock(S.paths(env()).cfg, "recover-test");
    try { A.recover(installDir()); } finally { release(); }
    assert.deepEqual(snapshotUser(), before);
    assert.equal(existsSync(join(PROJ, ".claude", "settings.local.json")), false);
    assert.ok(!readdirSync(PROJ, { recursive: true }).some((f) => String(f).includes("brainos-capture") || String(f).includes("brainos-tmp")));
  });
}

test("a file created at the target between capture and publish is the user's: kept, setup stops and rolls back", () => {
  userFiles();
  const plan = S.buildPlan(env());
  const step = 5; // steps 0–4 are the five store directories
  const target = plan.items.filter((i) => i.next)[0].path;
  A._crash.run = { [`after-capture-${step}`]: () => writeFileSync(target, "USER WROTE THIS JUST NOW") };
  const r = A.applyPlan(plan);
  assert.equal(r.status, "conflict");
  assert.equal(readFileSync(target, "utf8"), "USER WROTE THIS JUST NOW");
});

test("an edit landing right before capture is detected; the user's version goes back in place", () => {
  userFiles();
  const plan = S.buildPlan(env());
  const claudeMdStep = plan.items.filter((i) => i.next).findIndex((i) => i.path.endsWith("CLAUDE.md")) + 5;
  A._crash.run = { [`after-temp-${claudeMdStep}`]: () => writeFileSync(join(PROJ, "CLAUDE.md"), "# edited mid-apply\n") };
  const r = A.applyPlan(plan);
  assert.equal(r.status, "conflict");
  assert.equal(readFileSync(join(PROJ, "CLAUDE.md"), "utf8"), "# edited mid-apply\n");
});

test("a live setup lock makes a second setup exit without touching anything", () => {
  userFiles();
  const cfg = S.paths(env()).cfg;
  mkdirSync(cfg, { recursive: true });
  writeFileSync(join(cfg, "setup.lock"), JSON.stringify({ pid: process.pid, started: new Date().toISOString(), host: hostname(), txn: "other" }));
  A._crash.lockWaitMs = 100;
  const before = snapshotUser();
  assert.equal(A.applyPlan(S.buildPlan(env())).status, "busy");
  assert.deepEqual(snapshotUser(), before);
});

test("undo reverts only files still equal to what setup wrote; the store is kept", () => {
  userFiles();
  const before = snapshotUser();
  A.applyPlan(S.buildPlan(env()));
  const settings = join(PROJ, ".mcp.json");
  writeFileSync(settings, readFileSync(settings, "utf8").replace("}", "} ")); // the user edits a file setup created
  const r = A.undoLatest(S.paths(env()).cfg, PROJ);
  assert.match(r.message, /except files you changed since/);
  assert.deepEqual(snapshotUser(), before, "user files restored exactly");
  assert.ok(existsSync(settings), "an edited file is the user's now");
  assert.ok(existsSync(join(PROJ, ".brain", "entities")), "the store is never removed");
});

// ── Crash recovery, shared machine files, file modes, locks ──────────────────

const PROJ_B = join(ROOT, "proj-b");
const envB = () => ({ ...env(), project: PROJ_B });
const fileSteps = (plan) => plan.items.filter((i) => typeof i.next === "string" || i.remove === true);
const stepOf = (plan, suffix) => {
  const dirs = plan.items.some((i) => i.resource === "store" && i.action === "create") ? 5 : 0;
  return dirs + fileSteps(plan).findIndex((i) => i.path.endsWith(suffix));
};
const { utimesSync, chmodSync } = await import("node:fs");

test("a crash in A between capture and publish, then setup in B: the user's shared hooks file is never lost", () => {
  userFiles();
  const userBytes = readFileSync(join(HOME, ".codex", "hooks.json"), "utf8");
  const planA = S.buildPlan(env());
  A._crash.at = `after-capture-${stepOf(planA, ".codex/hooks.json")}`;
  assert.throws(() => A.applyPlan(planA), /crash at/);
  delete A._crash.at;
  assert.equal(existsSync(join(HOME, ".codex", "hooks.json")), false, "A's crash left the target captured away");
  mkdirSync(PROJ_B, { recursive: true });
  const planB = S.buildPlan(envB()); // B's plan sees the file absent
  const r = A.applyPlan(planB);
  assert.equal(r.status, "conflict", "B must not write over what A's recovery put back");
  assert.equal(readFileSync(join(HOME, ".codex", "hooks.json"), "utf8"), userBytes);
  assert.equal(A.pendingRecovery(S.paths(env()).cfg), false);
  // run again: now B applies on top of the user's real bytes
  assert.equal(A.applyPlan(S.buildPlan(envB())).status, "applied");
  assert.equal(JSON.parse(readFileSync(join(HOME, ".codex", "hooks.json"), "utf8")).hooks.Stop[0].hooks[0].command, "mine");
});

test("recovery never drops a capture when the target holds someone else's bytes", () => {
  userFiles();
  const plan = S.buildPlan(env());
  const n = stepOf(plan, "CLAUDE.md");
  A._crash.at = `after-capture-${n}`;
  assert.throws(() => A.applyPlan(plan), /crash at/);
  delete A._crash.at;
  writeFileSync(join(PROJ, "CLAUDE.md"), "# a new file the user wrote meanwhile\n");
  const release = A.acquireSetupLock(S.paths(env()).cfg, "t");
  let res; try { res = A.recover(installDir()); } finally { release(); }
  assert.equal(readFileSync(join(PROJ, "CLAUDE.md"), "utf8"), "# a new file the user wrote meanwhile\n");
  const kept = readdirSync(join(installDir(), "conflicts"), { recursive: true }).map(String);
  assert.ok(kept.some((f) => f.endsWith(`${n}-CLAUDE.md`)), "the earlier bytes are kept, named by step");
  assert.ok(res.conflicts.length >= 1);
});

test("undo in A keeps the machine-wide files B still uses", () => {
  userFiles();
  mkdirSync(PROJ_B, { recursive: true });
  assert.equal(A.applyPlan(S.buildPlan(env())).status, "applied");
  assert.equal(A.applyPlan(S.buildPlan(envB())).status, "applied");
  const p = S.paths(env());
  const r = A.undoLatest(p.cfg, PROJ);
  assert.match(r.message, /Shared files other projects on this computer still use were kept/);
  assert.ok(existsSync(p.launcher) && existsSync(p.dispatch) && existsSync(p.router));
  assert.ok(readFileSync(join(HOME, ".codex", "hooks.json"), "utf8").includes("dispatch.sh"), "B's Codex entries still there");
});

test("a rewritten file keeps its mode", () => {
  userFiles();
  chmodSync(join(HOME, ".codex", "hooks.json"), 0o600);
  assert.equal(A.applyPlan(S.buildPlan(env())).status, "applied");
  assert.equal(statSync(join(HOME, ".codex", "hooks.json")).mode & 0o777, 0o600);
});

test("an empty setup.lock older than 30 s is broken; undo on a busy lock answers busy; the config folder is 0700", () => {
  userFiles();
  const cfg = S.paths(env()).cfg;
  mkdirSync(cfg, { recursive: true });
  writeFileSync(join(cfg, "setup.lock"), "");
  const old = (Date.now() - 60_000) / 1000;
  utimesSync(join(cfg, "setup.lock"), old, old);
  A._crash.lockWaitMs = 200;
  assert.equal(A.applyPlan(S.buildPlan(env())).status, "applied");
  assert.equal(statSync(cfg).mode & 0o777, 0o700);
  writeFileSync(join(cfg, "setup.lock"), JSON.stringify({ pid: process.pid, started: new Date().toISOString(), host: hostname(), txn: "live" }));
  assert.equal(A.undoLatest(cfg, PROJ).status, "busy");
});

// ── Remove ───────────────────────────────────────────────────────────────────

const M = await import("../dist/setup/remove.js");
const { symlinkSync: linkIt, lstatSync: lst } = await import("node:fs");

test("a crash while removing, then setup in another project: nothing is stuck and the file comes back", () => {
  userFiles();
  assert.equal(A.applyPlan(S.buildPlan(env())).status, "applied");
  const settings = join(PROJ, ".mcp.json");
  const before = readFileSync(settings, "utf8");
  A._crash.at = "before-commit";
  assert.throws(() => M.removeSetup(env()), /crash at before-commit/);
  delete A._crash.at;
  assert.equal(existsSync(settings), false, "the crash left a removed file behind it");
  mkdirSync(PROJ_B, { recursive: true });
  const r = A.applyPlan(S.buildPlan(envB()));
  assert.notEqual(r.status, "busy");
  assert.ok(r.status === "applied" || r.status === "conflict", r.message);
  assert.equal(readFileSync(settings, "utf8"), before, "the removed file is restored by A's recovery");
  assert.equal(A.pendingRecovery(S.paths(env()).cfg), false);
});

test("one damaged journal fails only its own project", () => {
  userFiles();
  mkdirSync(PROJ_B, { recursive: true });
  const cfg = S.paths(env()).cfg;
  const bad = join(cfg, "installs", "0000bad0000bad0000bad000");
  mkdirSync(bad, { recursive: true });
  writeFileSync(join(bad, "txn.json"), JSON.stringify({ txn: "x", install: "bad", state: "open", steps: [{ n: 0, path: join(ROOT, "nope", "x"), kind: "file", pre: "a".repeat(64), post: null, done: true }] }));
  const r = A.applyPlan(S.buildPlan(envB()));
  assert.equal(r.status, "applied", r.message);
});

test("remove gives back the exact earlier bytes (no trailing newline, an empty .mcp.json) and keeps the user's own folder link", () => {
  mkdirSync(join(HOME, ".codex"), { recursive: true });
  writeFileSync(join(PROJ, "CLAUDE.md"), "# my rules, no newline at the end");
  writeFileSync(join(PROJ, ".mcp.json"), JSON.stringify({ mcpServers: {} }, null, 2) + "\n");
  const p = S.paths(env());
  mkdirSync(p.cfg, { recursive: true });
  const userLink = { version: 1, entries: [{ path: realpathSync(PROJ), entity_id: "proj", store: join(realpathSync(PROJ), ".brain"), kind: "plain", confirmed_at: "x" }] };
  writeFileSync(p.map, JSON.stringify(userLink, null, 2) + "\n");
  const before = { md: readFileSync(join(PROJ, "CLAUDE.md"), "utf8"), mcp: readFileSync(join(PROJ, ".mcp.json"), "utf8"), map: readFileSync(p.map, "utf8") };
  assert.equal(A.applyPlan(S.buildPlan(env())).status, "applied");
  const r = M.removeSetup(env());
  assert.equal(r.status, "applied", r.message);
  assert.equal(readFileSync(join(PROJ, "CLAUDE.md"), "utf8"), before.md);
  assert.equal(readFileSync(join(PROJ, ".mcp.json"), "utf8"), before.mcp, "an empty .mcp.json the user had stays");
  assert.equal(readFileSync(p.map, "utf8"), before.map, "the user's own link is kept");
});

test("remove from a newer BrainOS version still takes out what an older one installed", () => {
  userFiles();
  assert.equal(A.applyPlan(S.buildPlan(env())).status, "applied");
  const old = S.paths(env());
  const newer = () => ({ ...env(), artifactId: "d".repeat(32), version: "0.12.1" });
  const r = M.removeSetup(newer());
  assert.equal(r.status, "applied", r.message);
  assert.equal(existsSync(old.launcher), false, "the older launcher is gone");
  assert.equal(existsSync(join(PROJ, ".mcp.json")), false);
  assert.equal(existsSync(join(PROJ, ".claude", "settings.local.json")), false);
  assert.ok(!readFileSync(join(HOME, ".codex", "hooks.json"), "utf8").includes("dispatch.sh"));
});

test("CLAUDE.md linked to AGENTS.md stays a link through setup and remove", () => {
  writeFileSync(join(PROJ, "AGENTS.md"), "# shared rules\n");
  linkIt("AGENTS.md", join(PROJ, "CLAUDE.md"));
  assert.equal(A.applyPlan(S.buildPlan(env())).status, "applied");
  assert.equal(M.removeSetup(env()).status, "applied");
  assert.ok(lst(join(PROJ, "CLAUDE.md")).isSymbolicLink());
  assert.equal(readFileSync(join(PROJ, "AGENTS.md"), "utf8"), "# shared rules\n");
});

test("remove keeps conflict copies and folders the user made; it removes the empty folders setup created", () => {
  userFiles();
  mkdirSync(join(PROJ, ".cursor"), { recursive: true }); // the user's own (empty) folder
  assert.equal(A.applyPlan(S.buildPlan(env())).status, "applied");
  const conflicts = join(installDir(), "conflicts", "t-earlier");
  mkdirSync(conflicts, { recursive: true });
  writeFileSync(join(conflicts, "3-hooks.json"), "the only copy of someone's bytes");
  const r = M.removeSetup(env());
  assert.equal(r.status, "applied", r.message);
  assert.equal(readFileSync(join(conflicts, "3-hooks.json"), "utf8"), "the only copy of someone's bytes");
  assert.ok(r.notes.some((n) => /set aside earlier are kept/.test(n)));
  assert.equal(existsSync(join(PROJ, ".claude")), false, "setup created .claude: gone when empty");
  assert.ok(existsSync(join(PROJ, ".cursor")), "the user's .cursor folder stays");
  assert.ok(existsSync(join(PROJ, ".brain", "entities")), "the store stays");
});

// ── what the user added, and two versions ─────────────────────────────────

test("what the user added between two setup runs survives remove", () => {
  userFiles();
  assert.equal(A.applyPlan(S.buildPlan(env())).status, "applied");
  // the user adds their own server to .mcp.json, then a newer BrainOS reruns setup
  const mcp = join(PROJ, ".mcp.json");
  const doc = JSON.parse(readFileSync(mcp, "utf8"));
  doc.mcpServers.mine = { command: "my-server" };
  writeFileSync(mcp, JSON.stringify(doc, null, 2) + "\n");
  const v2 = () => ({ ...env(), artifactId: "e".repeat(32), version: "0.12.1" });
  assert.equal(A.applyPlan(S.buildPlan(v2())).status, "applied");
  // the portable MCP entry is the same in every version,
  // so the newer run keeps .mcp.json as it is; remove still takes out only
  // BrainOS's entry, because the file changed since setup wrote it
  const ledger = JSON.parse(readFileSync(join(installDir(), "ledger.json"), "utf8"));
  assert.notEqual(ledger.entries[realpathSync(mcp)].written, null);
  assert.equal(M.removeSetup(v2()).status, "applied");
  const after = JSON.parse(readFileSync(mcp, "utf8"));
  assert.deepEqual(after.mcpServers.mine, { command: "my-server" }, "the user's own entry is kept");
  assert.equal(after.mcpServers["brain-os"], undefined);
});

test("two projects on different versions, removed in either order: nothing of BrainOS is left behind", () => {
  rmSync(join(HOME, ".codex"), { recursive: true, force: true });
  mkdirSync(join(HOME, ".codex"), { recursive: true }); // Codex installed, no hooks file yet
  mkdirSync(PROJ_B, { recursive: true });
  const v2B = () => ({ ...envB(), artifactId: "f".repeat(32), version: "0.12.1" });
  const p = S.paths(env());
  for (const dir of [S.paths(env()).runtime, S.paths(v2B()).runtime]) { mkdirSync(join(dir, "bin"), { recursive: true }); writeFileSync(join(dir, "bin", "brain-os.js"), ""); }
  assert.equal(A.applyPlan(S.buildPlan(env())).status, "applied");
  assert.equal(A.applyPlan(S.buildPlan(v2B())).status, "applied");
  // B first: the router must keep working for A
  assert.equal(M.removeSetup(v2B()).status, "applied");
  assert.ok(readFileSync(p.router, "utf8").includes(S.paths(env()).launcher), "router points at A's launcher");
  assert.equal(M.removeSetup(env()).status, "applied");
  for (const f of [p.router, p.dispatch, S.paths(env()).launcher, S.paths(v2B()).launcher, join(HOME, ".codex", "hooks.json")]) assert.equal(existsSync(f), false, f);
  assert.deepEqual(existsSync(join(p.cfg, "runtime")) ? readdirSync(join(p.cfg, "runtime")) : [], [], "no orphaned runtime");
});

test("a journal naming a path setup never writes is left alone, and only its own project is blocked", () => {
  userFiles();
  const cfg = S.paths(env()).cfg;
  const victim = join(ROOT, "victim.txt");
  writeFileSync(victim, "do not touch");
  const bad = A.installDir(cfg, A.installId(PROJ));
  mkdirSync(bad, { recursive: true });
  writeFileSync(join(bad, "txn.json"), JSON.stringify({ txn: "x", install: "x", state: "open", steps: [{ n: 0, path: victim, kind: "file", pre: null, post: "a".repeat(64), done: true }] }));
  const r = A.applyPlan(S.buildPlan(env()));
  assert.equal(r.status, "conflict");
  assert.equal(readFileSync(victim, "utf8"), "do not touch");
  mkdirSync(PROJ_B, { recursive: true });
  assert.equal(A.applyPlan(S.buildPlan(envB())).status, "applied", "another project is not blocked");
});

// ── links, partial removes, empty files ──────────────────────────

// CLAUDE.md and .claude are links inside the project here: a project link that
// leaves the project is never written through (tests/setup-cursor-git.mjs
// covers that), but ~/.codex is a machine file.
test("with ~/.codex a link (dotfiles) and CLAUDE.md and .claude linked within the project, crashes and concurrent edits recover", () => {
  const dots = join(ROOT, "dotfiles");
  const shared = join(PROJ, "docs");
  mkdirSync(join(dots, "codex"), { recursive: true });
  mkdirSync(join(shared, "claude-dir"), { recursive: true });
  writeFileSync(join(dots, "codex", "hooks.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "mine" }] }] } }));
  writeFileSync(join(shared, "CLAUDE.md"), "# rules from docs\n");
  linkIt(join(dots, "codex"), join(HOME, ".codex"));
  linkIt(join(shared, "CLAUDE.md"), join(PROJ, "CLAUDE.md"));
  linkIt(join(shared, "claude-dir"), join(PROJ, ".claude"));
  const before = { codex: readFileSync(join(dots, "codex", "hooks.json"), "utf8"), md: readFileSync(join(shared, "CLAUDE.md"), "utf8") };
  const plan = S.buildPlan(env());
  const steps = fileSteps(plan).length + 5;
  for (let n = 5; n < steps; n++) {
    A._crash.at = `after-capture-${n}`;
    assert.throws(() => A.applyPlan(S.buildPlan(env())), /crash at/, `step ${n}`);
    delete A._crash.at;
    const release = A.acquireSetupLock(S.paths(env()).cfg, "t");
    try { A.recover(installDir()); } finally { release(); }
    assert.equal(readFileSync(join(dots, "codex", "hooks.json"), "utf8"), before.codex, `step ${n}`);
    assert.equal(readFileSync(join(shared, "CLAUDE.md"), "utf8"), before.md, `step ${n}`);
  }
  // a concurrent edit is a clean conflict, not a throw that leaves setup half-applied
  const target = realpathSync(join(shared, "CLAUDE.md"));
  const n = stepOf(S.buildPlan(env()), "CLAUDE.md");
  A._crash.run = { [`after-temp-${n}`]: () => writeFileSync(target, "# edited meanwhile\n") };
  const r = A.applyPlan(S.buildPlan(env()));
  delete A._crash.run;
  assert.equal(r.status, "conflict");
  assert.equal(readFileSync(target, "utf8"), "# edited meanwhile\n");
  assert.equal(A.pendingRecovery(S.paths(env()).cfg), false);
  // the same through the link that leaves the project: ~/.codex/hooks.json
  const codexReal = realpathSync(join(dots, "codex", "hooks.json"));
  const edited = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "mine" }, { type: "command", command: "added meanwhile" }] }] } });
  const nc = stepOf(S.buildPlan(env()), join("codex", "hooks.json"));
  assert.ok(nc >= 0);
  A._crash.run = { [`after-temp-${nc}`]: () => writeFileSync(codexReal, edited) };
  const rc = A.applyPlan(S.buildPlan(env()));
  delete A._crash.run;
  assert.equal(rc.status, "conflict");
  assert.equal(readFileSync(codexReal, "utf8"), edited, "the edit through the outside link is kept");
  assert.equal(A.pendingRecovery(S.paths(env()).cfg), false);
  assert.equal(A.applyPlan(S.buildPlan(env())).status, "applied", "the next setup works");
  assert.equal(M.removeSetup(env()).status, "applied", "and remove finds its record");
});

test("after a partial remove, a later setup and remove keep what the user added in between", () => {
  userFiles();
  assert.equal(A.applyPlan(S.buildPlan(env())).status, "applied");
  // the user moves the BrainOS line, so that file can't be taken apart automatically: a partial remove
  const md = join(PROJ, "CLAUDE.md");
  writeFileSync(md, S.INSTRUCTION_LINE + "\n# my rules\n");
  const r1 = M.removeSetup(env());
  assert.ok(r1.notes.some((x) => /remove the BrainOS part by hand/.test(x)));
  const mcp = join(PROJ, ".mcp.json");
  writeFileSync(mcp, JSON.stringify({ mcpServers: { later: { command: "added-after" } } }, null, 2) + "\n");
  const userLater = readFileSync(mcp, "utf8");
  assert.equal(A.applyPlan(S.buildPlan(env())).status, "applied");
  M.removeSetup(env());
  assert.equal(readFileSync(mcp, "utf8"), userLater, "restored to the user's later bytes, not a stale baseline");
});

test("the user's own empty Codex hooks file is kept by remove", () => {
  mkdirSync(join(HOME, ".codex"), { recursive: true });
  writeFileSync(join(HOME, ".codex", "hooks.json"), "{}\n");
  writeFileSync(join(PROJ, "CLAUDE.md"), "# my rules\n");
  mkdirSync(PROJ_B, { recursive: true });
  assert.equal(A.applyPlan(S.buildPlan(envB())).status, "applied"); // B writes the shared entries first
  assert.equal(A.applyPlan(S.buildPlan(env())).status, "applied"); // A only references them (shared, pre null)
  assert.equal(M.removeSetup(envB()).status, "applied");
  assert.equal(M.removeSetup(env()).status, "applied");
  assert.ok(existsSync(join(HOME, ".codex", "hooks.json")), "never BrainOS's to delete");
});

test("a hand-edited router is left and reported, not deleted", () => {
  userFiles();
  assert.equal(A.applyPlan(S.buildPlan(env())).status, "applied");
  const p = S.paths(env());
  writeFileSync(p.router, readFileSync(p.router, "utf8") + "# my own tweak\n");
  const r = M.removeSetup(env());
  assert.ok(existsSync(p.router));
  assert.ok(r.notes.some((x) => x.includes(p.router)));
});

// ── Hand edits, dangling links and the last remove ──────────────────────────

test("a repo's dangling links (.mcp.json, the Cursor rule) block setup; nothing is created where they point", () => {
  userFiles();
  const victim = join(ROOT, "victim");
  mkdirSync(victim, { recursive: true });
  linkIt(join("..", "victim", "mcp.json"), join(PROJ, ".mcp.json"));
  mkdirSync(join(PROJ, ".cursor", "rules"), { recursive: true });
  linkIt(join("..", "..", "..", "victim", "rule.mdc"), join(PROJ, ".cursor", "rules", "brain-os-start.mdc"));
  const plan = S.buildPlan(env());
  assert.equal(plan.blocked, true);
  assert.ok(plan.items.some((i) => i.action === "blocked" && /link to something that doesn't exist/.test(i.what)));
  assert.ok(plan.items.filter((i) => i.action === "blocked" && /\.mcp\.json/.test(i.what)).every((i) => i.outside === false), "a project file is not tagged outside");
  assert.equal(A.applyPlan(plan).status, "blocked");
  assert.deepEqual(readdirSync(victim), [], "nothing created through the links");
});

test("the project that created ~/.codex/hooks.json is removed first; the last remove still takes the file out", () => {
  rmSync(join(HOME, ".codex"), { recursive: true, force: true });
  mkdirSync(join(HOME, ".codex"), { recursive: true });
  mkdirSync(PROJ_B, { recursive: true });
  assert.equal(A.applyPlan(S.buildPlan(env())).status, "applied"); // A creates the hooks file
  assert.equal(A.applyPlan(S.buildPlan(envB())).status, "applied"); // B only references it
  assert.equal(M.removeSetup(env()).status, "applied");
  assert.ok(existsSync(join(HOME, ".codex", "hooks.json")), "kept while B uses it");
  assert.equal(M.removeSetup(envB()).status, "applied");
  assert.equal(existsSync(join(HOME, ".codex", "hooks.json")), false, "gone with the last project");
});

test("a dangling FOLDER link (.claude → a missing folder) blocks with the plain line, no raw error", () => {
  userFiles();
  // the per-folder fallback (~/.claude/settings.json can't be rewritten without reformatting it)
  mkdirSync(join(HOME, ".claude"), { recursive: true });
  writeFileSync(join(HOME, ".claude", "settings.json"), '{ "big": 12345678901234567890 }\n');
  linkIt(join(ROOT, "no-such-folder"), join(PROJ, ".claude"));
  const plan = S.buildPlan(env());
  assert.equal(plan.blocked, true);
  const item = plan.items.find((i) => i.action === "blocked" && /link to something that doesn't exist/.test(i.what));
  assert.ok(item && item.what.includes(join(PROJ, ".claude")));
  assert.equal(A.applyPlan(plan).status, "blocked");
  assert.equal(existsSync(join(ROOT, "no-such-folder")), false);
});

test("mixed: the user rewrites .mcp.json between two setup runs; remove then keeps their server and takes only BrainOS's entry", () => {
  assert.equal(A.applyPlan(S.buildPlan(env())).status, "applied");
  const f = join(PROJ, ".mcp.json");
  writeFileSync(f, JSON.stringify({ mcpServers: { mine: { command: "my-server" } } }, null, 2) + "\n");
  assert.equal(A.applyPlan(S.buildPlan(env())).status, "applied");
  const dir = installDir();
  const led = JSON.parse(readFileSync(join(dir, "ledger.json"), "utf8"));
  assert.equal(Object.values(led.entries).find((e) => e.path.endsWith("/.mcp.json")).mixed, true);
  assert.equal(M.removeSetup(env()).status, "applied");
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(f, "utf8")).mcpServers), ["mine"]);
});
