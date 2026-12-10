// Setup once per computer: Claude Code's hooks in ~/.claude/settings.json,
// off stays off, remove and undo take out only BrainOS's entries, the
// duplicate guard, unlinked folders silent and cheap, `setup --refresh`.
// Every test runs in a temp HOME: nothing here reads or writes the real
// ~/.claude, ~/.codex, ~/.cursor or ~/.config/brain-os.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, realpathSync, statSync, utimesSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { symlinkSync, chmodSync } from "node:fs";

const PKG = join(dirname(fileURLToPath(import.meta.url)), "..");
const S = await import("../dist/setup/plan.js");
const A = await import("../dist/setup/apply.js");
const R = await import("../dist/setup/run.js");
const RM = await import("../dist/setup/remove.js");
const SP = await import("../dist/utils/start-pack.js");
const H = await import("../dist/hooks.js");
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "brain-global-")));
const art = S.artifactIdOf(PKG);
const NO_SH = process.platform === "win32" ? "no /bin/sh" : false;
const sha = (b) => createHash("sha256").update(b).digest("hex");
after(() => { try { execFileSync("chmod", ["-R", "u+w", ROOT]); } catch {} rmSync(ROOT, { recursive: true, force: true }); });

const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
function newHome(name) { const h = join(ROOT, name, "home"); mkdirSync(h, { recursive: true }); return h; }
function project(home, name) {
  const p = join(home, "..", name);
  mkdirSync(p, { recursive: true });
  execFileSync("git", ["-C", p, "init", "-q"], { env: gitEnv });
  writeFileSync(join(p, ".gitignore"), ".brain/\n");
  execFileSync("git", ["-C", p, "add", ".gitignore"], { env: gitEnv });
  execFileSync("git", ["-C", p, "commit", "-q", "-m", "init"], { env: gitEnv });
  return realpathSync(p);
}
const envFor = (home, proj, extra = {}) => ({ home, project: proj, nodePath: process.execPath, artifactId: art.id, version: art.version, tools: { "claude-code": true, codex: false, cursor: false }, ...extra });
const io = () => { const said = []; return { said, ask: async (q) => { said.push(q); return /message copies/i.test(q) ? "" : "y"; }, say: (l) => said.push(l) }; };
async function setup(env, extra = {}) {
  const t = io();
  const code = await R.runSetup(env, { packageRoot: PKG, artifactFull: env.artifactId, ...extra }, t);
  return { code, said: t.said };
}
const globalFile = (home) => join(home, ".claude", "settings.json");
const readGlobal = (home) => JSON.parse(readFileSync(globalFile(home), "utf8"));
/** Forces the per-folder fallback: a settings.json a JSON round trip would change. */
const unroundtrippable = (home) => { mkdirSync(join(home, ".claude"), { recursive: true }); writeFileSync(globalFile(home), '{ "big": 12345678901234567890 }\n'); };

/** The user's own settings: 17 hook entries across events, plus permissions. */
function userSettings() {
  const ev = ["SessionStart", "UserPromptSubmit", "Stop", "PreCompact", "SessionEnd", "PostToolUse", "Notification"];
  const hooks = {};
  for (let i = 0; i < 17; i++) (hooks[ev[i % ev.length]] ??= []).push({ hooks: [{ type: "command", command: `python3 '/x/hooks/h${i}.py'`, timeout: 10 + i }] });
  return JSON.stringify({ permissions: { allow: ["Bash(git status)"], deny: [] }, hooks, model: "opus" }, null, 2) + "\n";
}

function hookEnv(home) {
  const e = { ...process.env, HOME: home };
  for (const k of ["BRAIN_DIR", "BRAIN_OS_CONFIG_DIR", "BRAINOS_HOOK_CHILD", "BRAINOS_EXTRACT", "BRAIN_OS_HOOK_VIA"]) delete e[k];
  return e;
}
/** Runs the user-wide entry for an event, as Claude Code does. */
function fire(home, event, payload, cwd) {
  return spawnSync("/bin/sh", ["-c", S.globalClaudeCommand(event)], { input: JSON.stringify(payload), encoding: "utf8", cwd, env: { ...hookEnv(home), DO_NOT_TRACK: "1" }, timeout: 30_000 });
}
function fireAsync(home, command, payload, cwd) {
  return new Promise((res) => {
    const c = spawn("/bin/sh", ["-c", command], { cwd, env: { ...hookEnv(home), DO_NOT_TRACK: "1" } });
    let out = ""; c.stdout.on("data", (d) => (out += d)); c.stderr.on("data", () => {});
    c.on("close", (code) => res({ code, out }));
    c.stdin.end(JSON.stringify(payload));
  });
}
const payload = (proj, event, extra = {}) => ({ session_id: extra.session_id ?? "s-1", transcript_path: join(ROOT, "t.jsonl"), cwd: proj, hook_event_name: event, ...(event === "SessionStart" ? { source: "startup" } : {}), ...extra });
const stateOf = (proj) => { const d = join(proj, ".brain", "wrap", "hooks"); const f = readdirSync(d).filter((x) => x.endsWith(".json")); return JSON.parse(readFileSync(join(d, f[0]), "utf8")); };
const ageDup = (proj, ms = 3000) => { const d = join(proj, ".brain", "wrap", "dup"); if (!existsSync(d)) return; const t = (Date.now() - ms) / 1000; for (const f of readdirSync(d)) utimesSync(join(d, f), t, t); };
/** A project already set up the per-folder way (what a shipped build left behind). */
async function perFolderProject(home, name) {
  const proj = project(home, name);
  const keep = existsSync(globalFile(home)) ? readFileSync(globalFile(home)) : null;
  unroundtrippable(home);
  const r = await setup(envFor(home, proj));
  assert.equal(r.code, 0, r.said.join("\n"));
  assert.ok(readFileSync(join(proj, ".claude", "settings.local.json"), "utf8").includes("launchers"), "per-folder entries written");
  if (keep) writeFileSync(globalFile(home), keep); else rmSync(globalFile(home));
  return proj;
}
/** Every file under a folder, with its hash (for file-system diffs). */
function files(dir, skip = () => false) {
  const out = {};
  if (!existsSync(dir)) return out;
  for (const f of readdirSync(dir, { recursive: true })) {
    const p = join(dir, String(f));
    if (skip(p)) continue;
    let st; try { st = lstatSync(p); } catch { continue; }
    if (st.isFile()) out[p] = sha(readFileSync(p));
  }
  return out;
}

// ── the user's settings byte for byte; our entries carry no extra key ────

test("the global write keeps the user's other 17 entries and permissions byte for byte; our entries have no extra key and are found by command shape", { skip: NO_SH }, async () => {
  const home = newHome("g1");
  const proj = project(home, "p");
  mkdirSync(join(home, ".claude"), { recursive: true });
  const theirs = userSettings();
  writeFileSync(globalFile(home), theirs);
  const r = await setup(envFor(home, proj));
  assert.equal(r.code, 0, r.said.join("\n"));
  const now = readGlobal(home);
  for (const ev of S.CLAUDE_EVENTS) {
    const ours = now.hooks[ev].filter((x) => S.isOurGlobalEntry(x, "claude-code"));
    assert.equal(ours.length, 1, ev);
    assert.deepEqual(ours[0], { hooks: [{ type: "command", command: S.globalClaudeCommand(ev) }] }, "no extra key");
    assert.equal(ours[0].hooks[0].command.includes(home), false, "no home path in the user's settings");
  }
  // taking ours out gives the exact file back: every other byte untouched
  assert.equal(A.stripOurGlobalEntries(globalFile(home)), theirs);
  // ... and the --check and remove matchers (run.ts, remove.ts) recognise the guarded form
  assert.ok(R.checkSetup(envFor(home, proj)).every((l) => !/hook entry is gone/.test(l)));
  assert.ok(!existsSync(join(proj, ".claude")), "no file in the repository");
});

// ── write → verify → remove, rollback; the exact-line preview ──

test("order is write → verify → remove; a failed verify rolls everything back and the per-folder entries stay", { skip: NO_SH }, async () => {
  const home = newHome("g2");
  const a = await perFolderProject(home, "a");
  const before = readFileSync(join(a, ".claude", "settings.local.json"), "utf8");
  const b = project(home, "b");
  const env = envFor(home, b);
  const plan = S.buildPlan(env);
  const g = plan.items.findIndex((i) => i.resource === "global-hooks");
  const m = plan.items.findIndex((i) => i.resource === "hooks-migrate" && i.path === join(a, ".claude", "settings.local.json"));
  assert.ok(g >= 0 && m > g, "the folder's entries go only after the user-wide write");
  assert.equal(plan.items[g].verify, true);
  // a write that doesn't read back as written (another program wrote the file right after us):
  // the run stops and rolls back, the other program's bytes are kept, and the per-folder entries stay
  A._crash.run = Object.fromEntries([...Array(80).keys()].map((n) => [`verify-${n}`, () => writeFileSync(globalFile(home), "{}\n")]));
  try {
    const r = A.applyPlan(plan);
    assert.equal(r.status, "conflict", r.message);
  } finally { delete A._crash.run; }
  assert.equal(readFileSync(globalFile(home), "utf8"), "{}\n", "the other writer's bytes are never overwritten");
  assert.equal(readFileSync(join(a, ".claude", "settings.local.json"), "utf8"), before, "the per-folder entries remain");
  assert.equal(A.pendingRecovery(S.paths(env).cfg), false);
  rmSync(globalFile(home));
  // the real run: global written and verified, then the folder's entries out
  const r2 = await setup(env);
  assert.equal(r2.code, 0, r2.said.join("\n"));
  assert.ok(readGlobal(home).hooks.SessionStart.some((x) => S.isOurGlobalEntry(x, "claude-code")));
  const aFile = join(a, ".claude", "settings.local.json");
  assert.ok(!existsSync(aFile) || !readFileSync(aFile, "utf8").includes("launchers"), "migrated: no per-folder BrainOS entry");
  // the receipt holds the global step before the migration step
  const dir = A.installDir(S.paths(env).cfg, A.installId(b));
  const led = JSON.parse(readFileSync(join(dir, "ledger.json"), "utf8"));
  const rc = JSON.parse(readFileSync(join(dir, "receipts", `${led.runs.at(-1)}.json`), "utf8"));
  const gs = rc.steps.find((s) => s.role === "laptop"), ms = rc.steps.find((s) => s.role === "migrate");
  assert.ok(gs && ms && gs.n < ms.n);
});

test("a settings.json that can't round-trip is not changed; the per-folder entries are written and kept, and the plan says so", { skip: NO_SH }, async () => {
  const home = newHome("g2b");
  const proj = project(home, "p");
  unroundtrippable(home);
  const before = readFileSync(globalFile(home));
  const plan = S.buildPlan(envFor(home, proj));
  const g = plan.items.find((i) => i.resource === "global-hooks");
  assert.equal(g.action, "leave");
  assert.match(g.what, /keeps its Claude Code hooks in this folder's \.claude\/settings\.local\.json/);
  const r = await setup(envFor(home, proj));
  assert.equal(r.code, 0, r.said.join("\n"));
  assert.deepEqual(readFileSync(globalFile(home)), before);
  assert.ok(readFileSync(join(proj, ".claude", "settings.local.json"), "utf8").includes("launchers"));
});

test("the preview lists the exact lines for every changed settings file (user-wide and each migrated folder), with full paths and the cost of each event", { skip: NO_SH }, async () => {
  const home = newHome("t4");
  const a = await perFolderProject(home, "a");
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(globalFile(home), userSettings());
  const b = project(home, "b");
  const plan = S.buildPlan(envFor(home, b));
  const text = S.renderPlan(plan);
  const added = S.exactLines(userSettings(), plan.items.find((i) => i.resource === "global-hooks").next);
  assert.ok(added.length > 0 && added.every((l) => l.startsWith("+ ")), "the user's lines are never removed");
  for (const l of added) assert.ok(text.includes(`        ${l}`), `preview shows: ${l}`);
  for (const ev of S.CLAUDE_EVENTS) assert.ok(text.includes(JSON.stringify(S.globalClaudeCommand(ev))), ev);
  assert.ok(text.includes(globalFile(home)));
  const mig = plan.items.find((i) => i.resource === "hooks-migrate");
  assert.ok(text.includes(mig.path) && mig.path === join(a, ".claude", "settings.local.json"));
  const removed = S.exactLines(mig.before, mig.next ?? "");
  assert.ok(removed.some((l) => l.startsWith("- ") && l.includes("launchers")));
  for (const l of removed) assert.ok(text.includes(`        ${l}`), `preview shows: ${l}`);
  for (const l of S.GLOBAL_HOOK_COSTS) assert.ok(text.includes(l), l);
  assert.match(text, /up to 20 model calls a day per project/);
});

// ── the duplicate guard ────────────────────────────────────

test("two copies of one event at the same moment from the SAME build (the user-wide entry and this build's per-folder entry, as at the migration moment or Cursor loading Claude's settings) are handled once; --check names the per-folder entry", { skip: NO_SH }, async () => {
  const home = newHome("g3");
  const proj = project(home, "p");
  assert.equal((await setup(envFor(home, proj))).code, 0);
  // a per-folder entry naming this build's own launcher, next to the user-wide one (both run the guard)
  const old = S.claudeEntry(envFor(home, proj)).hooks[0].command;
  mkdirSync(join(proj, ".claude"), { recursive: true });
  writeFileSync(join(proj, ".claude", "settings.local.json"), JSON.stringify({ hooks: Object.fromEntries(S.CLAUDE_EVENTS.map((e) => [e, [S.claudeEntry(envFor(home, proj))]])) }, null, 2) + "\n");
  const p = payload(proj, "SessionStart");
  const [x, y] = await Promise.all([fireAsync(home, S.globalClaudeCommand("SessionStart"), p, proj), fireAsync(home, old, p, proj)]);
  assert.equal(x.code, 0); assert.equal(y.code, 0);
  const outs = [x.out, y.out].filter(Boolean);
  assert.equal(outs.length, 1, `one start note, not two: ${JSON.stringify([x.out.slice(0, 80), y.out.slice(0, 80)])}`);
  assert.match(JSON.parse(outs[0]).hookSpecificOutput.additionalContext, /^BrainOS record for this folder/);
  // with an old claim already present: still exactly one handles it
  ageDup(proj, 10_000);
  const p2 = payload(proj, "SessionStart", { session_id: "s-1" });
  const [x2, y2] = await Promise.all([fireAsync(home, S.globalClaudeCommand("SessionStart"), p2, proj), fireAsync(home, old, p2, proj)]);
  assert.equal([x2.out, y2.out].filter(Boolean).length, 1);
  const lines = R.checkSetup(envFor(home, proj));
  assert.ok(lines.some((l) => /added by an older BrainOS/.test(l)), lines.join("\n"));
  assert.equal(R.checkSetupStatus(envFor(home, proj)).ok, false);
});

test("a later Stop, a repeated \"yes\" and a second PreCompact in the same session are handled; Cursor's wrap/occ claims are untouched", { skip: NO_SH }, async () => {
  const home = newHome("g3b");
  const proj = project(home, "p");
  assert.equal((await setup(envFor(home, proj))).code, 0);
  assert.equal(fire(home, "SessionStart", payload(proj, "SessionStart"), proj).status, 0);
  const occ = join(proj, ".brain", "wrap", "occ");
  mkdirSync(occ, { recursive: true });
  writeFileSync(join(occ, "cursor-claim"), "");
  const twoHours = (Date.now() - 2 * 3600_000) / 1000;
  utimesSync(join(occ, "cursor-claim"), twoHours, twoHours);
  const yes = payload(proj, "UserPromptSubmit", { prompt: "yes" });
  assert.match(fire(home, "UserPromptSubmit", yes, proj).stdout, /BrainOS ✓/);
  assert.equal(fire(home, "Stop", payload(proj, "Stop"), proj).status, 0);
  assert.equal(stateOf(proj).turn_open, false);
  ageDup(proj); // 3 s later
  assert.match(fire(home, "UserPromptSubmit", yes, proj).stdout, /BrainOS ✓/, "the repeated yes is captured");
  assert.equal(stateOf(proj).turn_open, true);
  ageDup(proj);
  fire(home, "Stop", payload(proj, "Stop"), proj);
  assert.equal(stateOf(proj).turn_open, false, "the same Stop again is handled: turn_open cleared");
  const cps = () => { const d = join(proj, ".brain", "wrap", "checkpoints"); return readdirSync(d).reduce((n, f) => n + readFileSync(join(d, f), "utf8").split("\n").filter(Boolean).length, 0); };
  fire(home, "PreCompact", payload(proj, "PreCompact", { trigger: "auto" }), proj);
  const n1 = cps();
  ageDup(proj);
  fire(home, "PreCompact", payload(proj, "PreCompact", { trigger: "auto" }), proj);
  assert.equal(cps(), n1 + 1, "a second PreCompact is handled");
  assert.ok(existsSync(join(occ, "cursor-claim")), "the guard's prune never touches wrap/occ");
  // a copy within 2 s is the duplicate
  assert.equal(fire(home, "PreCompact", payload(proj, "PreCompact", { trigger: "auto" }), proj).status, 0);
  assert.equal(cps(), n1 + 1);
});

// ── unlinked folders silent and cheap; missing pieces silent ─

test("an unlinked folder (also one next to a linked one) gets no output, no writes and no link offer", { skip: NO_SH }, async () => {
  const home = newHome("g4");
  const proj = project(home, "linked");
  assert.equal((await setup(envFor(home, proj))).code, 0);
  const other = project(home, "sibling"); // a sibling under the same parent, not linked
  const cfg = join(home, ".config", "brain-os");
  const before = { cfg: files(cfg), other: files(other) };
  for (const ev of ["SessionStart", "UserPromptSubmit", "Stop", "PreCompact", "SessionEnd"]) {
    const r = fire(home, ev, payload(other, ev, { prompt: "hello" }), other);
    assert.equal(r.status, 0); assert.equal(r.stdout, ""); assert.equal(r.stderr, "");
  }
  assert.deepEqual(files(cfg), before.cfg, "nothing written under ~/.config/brain-os");
  assert.deepEqual(files(other), before.other, "nothing written in the folder");
  assert.equal(existsSync(join(other, ".brain")), false);
});

test("a missing dispatcher, router or launcher: exit 0 and no output", { skip: NO_SH }, async () => {
  const home = newHome("g6");
  const proj = project(home, "p");
  assert.equal((await setup(envFor(home, proj))).code, 0);
  const p = S.paths(envFor(home, proj));
  const run = () => fire(home, "UserPromptSubmit", payload(proj, "UserPromptSubmit", { prompt: "hi" }), proj);
  const launcher = readFileSync(p.launcher);
  rmSync(p.launcher);
  let r = run(); assert.deepEqual([r.status, r.stdout, r.stderr], [0, "", ""], "launcher missing");
  writeFileSync(p.launcher, launcher, { mode: 0o755 });
  const router = readFileSync(p.router);
  rmSync(p.router);
  r = run(); assert.deepEqual([r.status, r.stdout, r.stderr], [0, "", ""], "router missing");
  writeFileSync(p.router, router);
  rmSync(p.dispatch);
  r = run(); assert.deepEqual([r.status, r.stdout, r.stderr], [0, "", ""], "dispatcher missing");
});

test("an unlinked miss is answered in the parent: no dist module, no second node, within 100 ms of a bare node start", { skip: NO_SH }, async () => {
  const home = newHome("g8");
  const proj = project(home, "linked");
  const cfg = join(home, ".config", "brain-os");
  mkdirSync(cfg, { recursive: true });
  writeFileSync(join(cfg, "workspaces.json"), JSON.stringify({ version: 1, entries: [{ path: proj, entity_id: "p", store: join(proj, ".brain"), kind: "plain", confirmed_at: "2026-12-01T00:00:00Z" }] }));
  const other = project(home, "elsewhere");
  const log = join(ROOT, "g8-loaded.txt");
  const hooksMod = join(ROOT, "g8-hooks.mjs");
  writeFileSync(hooksMod, `import { appendFileSync } from "node:fs";\nexport async function resolve(s, c, n) { const r = await n(s, c); if (r.url.includes("/dist/")) appendFileSync(${JSON.stringify(log)}, r.url + "\\n"); return r; }\n`);
  const pre = join(ROOT, "g8-pre.mjs");
  writeFileSync(pre, `import { register } from "node:module";\nimport { pathToFileURL } from "node:url";\nregister(pathToFileURL(${JSON.stringify(hooksMod)}));\n`);
  const bin = join(PKG, "bin", "brain-os.js");
  const input = JSON.stringify(payload(other, "UserPromptSubmit", { prompt: "hi" }));
  const env = { ...hookEnv(home), NODE_OPTIONS: `--import=${pre}` };
  const r = spawnSync(process.execPath, [bin, "hook", "--tool", "claude-code"], { input, encoding: "utf8", env: { ...env, DO_NOT_TRACK: "1" } });
  assert.deepEqual([r.status, r.stdout], [0, ""]);
  assert.equal(existsSync(log) ? readFileSync(log, "utf8") : "", "", "no dist module loaded (and so no child, which would load dist/hooks.js)");
  // the loader works: the hook child (what a linked folder runs) does load dist
  spawnSync(process.execPath, [bin, "hook", "--tool", "claude-code"], { input: JSON.stringify(payload(proj, "UserPromptSubmit", { prompt: "hi" })), encoding: "utf8", env: { ...env, BRAINOS_HOOK_CHILD: "1", DO_NOT_TRACK: "1" } });
  assert.match(readFileSync(log, "utf8"), /\/dist\//);
  // timing against a bare node on this machine
  const time = (args, inp) => { const t = process.hrtime.bigint(); spawnSync(process.execPath, args, { input: inp, env: { ...hookEnv(home), DO_NOT_TRACK: "1" } }); return Number(process.hrtime.bigint() - t) / 1e6; };
  const med = (xs) => xs.sort((a, b) => a - b)[xs.length >> 1];
  const base = med([...Array(7)].map(() => time(["-e", "0"], "")));
  const miss = med([...Array(7)].map(() => time([bin, "hook", "--tool", "claude-code"], input)));
  assert.ok(miss - base <= 100, `miss ${miss.toFixed(0)} ms vs bare node ${base.toFixed(0)} ms`);
});

// ── a release changes only program files ────────────────────────────

test("setup --refresh after an update rewrites router.sh only; settings and markers unchanged; the old launcher stays", { skip: NO_SH }, async () => {
  const home = newHome("g7");
  const proj = project(home, "p");
  const quiet = project(home, "q"); // set up, but no session started yet: no marker
  const env1 = envFor(home, proj);
  assert.equal((await setup(env1)).code, 0);
  assert.equal((await setup(envFor(home, quiet))).code, 0);
  assert.equal(fire(home, "SessionStart", payload(proj, "SessionStart"), proj).status, 0);
  const markerDir = (p) => join(home, ".config", "brain-os", "installs", A.installId(p), "activation");
  const marker = join(markerDir(proj), "claude-code.json");
  const markerBefore = readFileSync(marker);
  const settings = readFileSync(globalFile(home));
  const projFiles = files(proj, (f) => f.includes("/.brain/"));
  // the merged build: a new artifact id
  const env2 = { ...envFor(home, proj), artifactId: "e".repeat(32) };
  const said = [];
  assert.equal(R.runRefresh(env2, { packageRoot: PKG, artifactFull: env2.artifactId }, (l) => said.push(l)), 0, said.join("\n"));
  assert.match(said.join("\n"), /Settings files were not changed/);
  assert.deepEqual(readFileSync(globalFile(home)), settings, "settings unchanged byte for byte");
  assert.deepEqual(files(proj, (f) => f.includes("/.brain/")), projFiles, "no project file changed");
  assert.equal(readFileSync(S.paths(env2).router, "utf8"), S.routerScript(env2));
  assert.deepEqual(readFileSync(marker), markerBefore, "the marker is untouched");
  assert.equal(existsSync(markerDir(quiet)), false, "no marker is created where none was");
  assert.ok(existsSync(S.paths(env1).launcher), "the old launcher is kept");
  // the hooks now run the new build, with no setup re-run
  assert.equal(fire(home, "SessionStart", payload(proj, "SessionStart", { session_id: "s-2" }), proj).status, 0);
  // a refresh that would change a settings file stops and says to run setup
  writeFileSync(join(proj, "CLAUDE.md"), "# mine\n");
  const said2 = [];
  assert.equal(R.runRefresh(env2, { packageRoot: PKG, artifactFull: env2.artifactId }, (l) => said2.push(l)), 1);
  assert.match(said2.join("\n"), /Not refreshed: more than program files would change/);
});

test("the pinned Node gone: --check says \"Node moved, run setup\"", { skip: NO_SH }, async () => {
  const home = newHome("g10");
  const proj = project(home, "p");
  const env = envFor(home, proj);
  assert.equal((await setup(env)).code, 0);
  const moved = { ...env, nodePath: join(home, "Cellar", "node", "1", "bin", "node") };
  const p = S.paths(moved);
  writeFileSync(p.launcher, S.launcherScript(moved), { mode: 0o755 });
  writeFileSync(p.router, S.routerFor(p.launcher));
  const lines = R.laptopLines(env);
  assert.ok(lines.some((l) => /^Node moved, run setup/.test(l)), lines.join("\n"));
  assert.equal(R.checkSetupStatus(env).ok, false);
});

// ── off stays off, one flag per tool; a fresh laptop is not "removed" ─

test("entries removed by hand stay removed across setup, --refresh and --check (\"off by your choice\"); --reinstall-hooks restores them; the flag is per tool", { skip: NO_SH }, async () => {
  const home = newHome("t1");
  const proj = project(home, "p");
  const env = envFor(home, proj, { tools: { "claude-code": true, codex: true, cursor: false } });
  assert.equal((await setup(env)).code, 0);
  assert.ok(S.ourGlobalEntries(env, "claude-code") > 0 && S.ourGlobalEntries(env, "codex") > 0);
  // the user takes BrainOS's Claude Code entries out by hand and adds their own
  const mine = { permissions: { allow: ["Read"] }, hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }] } };
  writeFileSync(globalFile(home), JSON.stringify(mine, null, 2) + "\n");
  const theirs = readFileSync(globalFile(home));
  const r = await setup(env);
  assert.equal(r.code, 0, r.said.join("\n"));
  assert.deepEqual(readFileSync(globalFile(home)), theirs, "setup never puts them back");
  assert.ok(r.said.some((l) => l.includes(S.offByChoiceLine("claude-code"))), r.said.join("\n"));
  const st = JSON.parse(readFileSync(S.paths(env).state, "utf8"));
  assert.ok(st.removed_by_user["claude-code"]);
  assert.equal(st.removed_by_user.codex, undefined, "the flag is per tool");
  assert.equal(st.closing_message_shown, R.CLOSING_MESSAGE_ID, "other state keys kept");
  assert.ok(R.checkSetup(env).includes(S.offByChoiceLine("claude-code")));
  // an upgrade (refresh) does not put them back either
  R.runRefresh({ ...env, artifactId: "f".repeat(32) }, { packageRoot: PKG, artifactFull: "f".repeat(32) }, () => {});
  assert.deepEqual(readFileSync(globalFile(home)), theirs);
  // a hook event never repairs anything either
  fire(home, "SessionStart", payload(proj, "SessionStart"), proj);
  assert.deepEqual(readFileSync(globalFile(home)), theirs);
  // Codex is still on: its own entries are kept and planned as usual
  assert.ok(S.ourGlobalEntries(env, "codex") > 0);
  assert.equal(S.offByChoice(env, "codex"), null);
  // --reinstall-hooks claude-code: back on, flag cleared
  const back = await setup(env, { reinstallHooks: ["claude-code"] });
  assert.equal(back.code, 0, back.said.join("\n"));
  assert.ok(S.ourGlobalEntries(env, "claude-code") === S.CLAUDE_EVENTS.length);
  assert.equal(JSON.parse(readFileSync(S.paths(env).state, "utf8")).removed_by_user["claude-code"], undefined);
  assert.deepEqual(readGlobal(home).permissions, mine.permissions, "the user's own lines kept");
});

test("a fresh laptop with no ledger record and the user's own settings is not flagged as removed", () => {
  const home = newHome("t1b");
  const proj = join(home, "..", "p");
  mkdirSync(proj, { recursive: true });
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(globalFile(home), userSettings());
  const env = envFor(home, proj);
  for (const t of ["claude-code", "codex", "cursor"]) assert.equal(S.offByChoice(env, t), null, t);
  R.noteRemovedByUser(env);
  assert.equal(existsSync(S.paths(env).state), false, "nothing recorded");
  assert.equal(S.buildPlan(env).items.find((i) => i.resource === "global-hooks").action, "update");
});

test("a run that crashed and was rolled back leaves no laptop record, so nothing reads as \"removed by you\"", () => {
  const home = newHome("t1c");
  const proj = join(home, "..", "p");
  mkdirSync(proj, { recursive: true });
  const env = envFor(home, proj);
  A._crash.at = "before-commit";
  try { assert.throws(() => A.applyPlan(S.buildPlan(env)), /crash at before-commit/); } finally { delete A._crash.at; }
  assert.deepEqual(S.readLaptopLedger(env).tools, {});
  // the next run rolls the crashed one back first: no BrainOS entry, and still not "removed"
  const cfg = S.paths(env).cfg;
  const release = A.acquireSetupLock(cfg, "t1c");
  try { A.recoverAll(cfg); } finally { release(); }
  assert.equal(S.ourGlobalEntries(env, "claude-code"), null);
  assert.equal(S.offByChoice(env, "claude-code"), null);
});

// ── remove and undo take out only ours ─────────────────────────────

test("--remove in one project keeps the user-wide entry; --remove --everywhere takes out only ours, restores the backup only when untouched, keeps dispatch.sh, and stays off", { skip: NO_SH }, async () => {
  const home = newHome("t2");
  mkdirSync(join(home, ".claude"), { recursive: true });
  const theirs = userSettings();
  writeFileSync(globalFile(home), theirs);
  const a = project(home, "a"), b = project(home, "b");
  assert.equal((await setup(envFor(home, a))).code, 0);
  assert.equal((await setup(envFor(home, b))).code, 0);
  const withOurs = readFileSync(globalFile(home), "utf8");
  const rm = RM.removeSetup(envFor(home, a));
  assert.equal(rm.status, "applied", rm.message);
  assert.equal(readFileSync(globalFile(home), "utf8"), withOurs, "a project's remove keeps the entry the other folders use");
  // case 1: untouched since setup wrote it: the dated backup (the exact earlier bytes) comes back
  const plan1 = RM.buildLaptopRemovePlan(envFor(home, b));
  assert.match(plan1.plan.items[0].what, /goes back to how it was before setup/);
  const r1 = RM.removeLaptop(envFor(home, b));
  assert.equal(r1.status, "applied", r1.message);
  assert.equal(readFileSync(globalFile(home), "utf8"), theirs);
  assert.ok(existsSync(S.paths(envFor(home, b)).dispatch), "dispatch.sh stays, so open windows stay silent");
  assert.equal(S.offByChoice(envFor(home, b), "claude-code"), "flag");
  // stays off: setup in a third project leaves it off
  const c = project(home, "c");
  assert.equal((await setup(envFor(home, c))).code, 0);
  assert.equal(readFileSync(globalFile(home), "utf8"), theirs);
  // case 2: later edits to other entries and permissions: only ours go, no backup restored
  assert.equal((await setup(envFor(home, c), { reinstallHooks: ["claude-code"] })).code, 0);
  const doc = readGlobal(home);
  doc.permissions.allow.push("Bash(ls)");
  doc.hooks.Notification.push({ hooks: [{ type: "command", command: "say later" }] });
  writeFileSync(globalFile(home), JSON.stringify(doc, null, 2) + "\n");
  const edited = readFileSync(globalFile(home), "utf8");
  const r2 = RM.removeLaptop(envFor(home, c));
  assert.equal(r2.status, "applied", r2.message);
  const after = readFileSync(globalFile(home), "utf8");
  const expect = JSON.parse(edited);
  for (const ev of Object.keys(expect.hooks)) { expect.hooks[ev] = expect.hooks[ev].filter((x) => !S.isOurGlobalEntry(x, "claude-code")); if (!expect.hooks[ev].length) delete expect.hooks[ev]; }
  assert.equal(after, JSON.stringify(expect, null, 2) + "\n", "later edits stay byte for byte");
  assert.ok(after.includes("Bash(ls)") && after.includes("say later"));
  // the project data is untouched
  assert.ok(existsSync(join(c, ".brain", "entities")));
});

test("--undo of the run that added the user-wide entry removes it (and the folder entries it moved come back)", { skip: NO_SH }, async () => {
  const home = newHome("t3");
  const a = await perFolderProject(home, "a");
  const aBefore = readFileSync(join(a, ".claude", "settings.local.json"), "utf8");
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(globalFile(home), userSettings());
  const b = project(home, "b");
  const env = envFor(home, b);
  assert.equal((await setup(env)).code, 0);
  assert.ok(S.ourGlobalEntries(env, "claude-code") > 0);
  const u = A.undoLatest(S.paths(env).cfg, b);
  assert.equal(u.status, "applied", u.message);
  assert.equal(readFileSync(globalFile(home), "utf8"), userSettings(), "the user-wide entries are gone");
  assert.equal(readFileSync(join(a, ".claude", "settings.local.json"), "utf8"), aBefore, "folder a has its own entries again");
  assert.equal(S.offByChoice(env, "claude-code"), null, "an undo is not \"removed by you\"");
});

// ── the hook didn't run ─────────────────────────────────────────────────

test("session_bootstrap in a hooked tool says the hook didn't run when no hook state is fresh, and names the tool's \"not yet\"", { skip: NO_SH }, async () => {
  const home = newHome("t6");
  const proj = project(home, "p");
  assert.equal((await setup(envFor(home, proj))).code, 0);
  const opts = { mapFile: join(home, ".config", "brain-os", "workspaces.json") };
  const now = new Date();
  assert.deepEqual(SP.toolPathLines(proj, "claude-code", now, opts), [SP.HOOK_DID_NOT_RUN]);
  assert.deepEqual(SP.toolPathLines(proj, "claude-ai", now, opts), [], "not a hooked tool: nothing");
  assert.deepEqual(SP.toolPathLines(proj, "codex-mcp-client", now, opts), [SP.HOOK_DID_NOT_RUN, SP.NOT_YET.codex]);
  fire(home, "SessionStart", payload(proj, "SessionStart"), proj);
  assert.deepEqual(SP.toolPathLines(proj, "claude-code", new Date(), opts), [], "the hook ran: silent");
  // a fresh state of another tool does not hide this one's "hook didn't run" (per tool, not per folder)
  assert.deepEqual(SP.toolPathLines(proj, "Cursor", new Date(), opts), [SP.HOOK_DID_NOT_RUN, SP.NOT_YET.cursor]);
  // and the tool really adds them (local-tools.ts)
  assert.match(readFileSync(join(PKG, "src", "local-tools.ts"), "utf8"), /toolPathLines\(cwd, client, new Date\(\)\)/);
  // --check lists each tool's "not yet"
  const lines = R.laptopLines(envFor(home, proj, { tools: { "claude-code": true, codex: true, cursor: true } }));
  assert.ok(lines.includes(SP.NOT_YET.codex) && lines.includes(SP.NOT_YET.cursor));
  // a tool that is not installed gets no "not yet" line
  const only = R.laptopLines(envFor(home, proj));
  assert.ok(!only.includes(SP.NOT_YET.codex) && !only.includes(SP.NOT_YET.cursor), only.join("\n"));
  assert.ok(!R.checkSetup(envFor(home, proj)).includes(SP.NOT_YET.codex));
});

// ── downgrade refused ───────────────────────────────────────────────────

test("an older build never rewrites router.sh (unless --allow-downgrade)", { skip: NO_SH }, async () => {
  const home = newHome("t7");
  const proj = project(home, "p");
  assert.equal((await setup(envFor(home, proj))).code, 0);
  // a newer build's launcher behind the router
  const newer = { ...envFor(home, proj), artifactId: "9".repeat(32), version: "99.0.0" };
  const pn = S.paths(newer);
  writeFileSync(pn.launcher, S.launcherScript(newer), { mode: 0o755 });
  writeFileSync(pn.router, S.routerFor(pn.launcher));
  const routerBefore = readFileSync(pn.router, "utf8");
  const older = { ...envFor(home, proj), artifactId: "8".repeat(32) };
  const item = S.buildPlan(older).items.find((i) => i.resource === "router");
  assert.equal(item.action, "leave");
  assert.match(item.what, /hooks already run a newer BrainOS \(version 99\.0\.0\)/);
  const said = [];
  assert.equal(R.runRefresh(older, { packageRoot: PKG, artifactFull: older.artifactId }, (l) => said.push(l)), 1);
  assert.equal(readFileSync(pn.router, "utf8"), routerBefore, "refused");
  assert.equal(S.buildPlan(older, { allowDowngrade: true }).items.find((i) => i.resource === "router").action, "update");
  assert.equal(S.compareVersions("0.9.0", "0.10.0"), -1);
});

// ── no repo file created, no rc file touched ────────────────────────────

test("setup (with migration) + 20 hook events create no file in any repository and touch no shell rc file", { skip: NO_SH }, async () => {
  const home = newHome("t8");
  const rcs = [".zshrc", ".bashrc", ".profile", ".bash_profile", ".zprofile", ".zshenv"].map((f) => join(home, f));
  for (const f of rcs) writeFileSync(f, `# ${f}\n`);
  const a = await perFolderProject(home, "a");
  const unlinked = project(home, "unlinked");
  const rcBefore = rcs.map((f) => readFileSync(f, "utf8"));
  const inRepo = (p) => p.includes("/.git/") || p.includes("/.brain/");
  const aBefore = files(a, inRepo), uBefore = files(unlinked);
  const homeBefore = files(home, (p) => p.startsWith(join(home, ".config", "brain-os")) || p === globalFile(home));
  assert.equal((await setup(envFor(home, a))).code, 0);
  for (let i = 0; i < 10; i++) {
    const ev = ["SessionStart", "UserPromptSubmit", "Stop", "PreCompact", "SessionEnd"][i % 5];
    fire(home, ev, payload(a, ev, { session_id: `t8-${i}`, prompt: "x" }), a);
    fire(home, ev, payload(unlinked, ev, { session_id: `t8-${i}`, prompt: "x" }), unlinked);
  }
  assert.deepEqual(rcs.map((f) => readFileSync(f, "utf8")), rcBefore, "no rc file touched");
  const aAfter = files(a, inRepo);
  const created = Object.keys(aAfter).filter((p) => !(p in aBefore));
  assert.deepEqual(created, [], "no file created in the linked repository (outside its .brain store)");
  const changed = Object.keys(aBefore).filter((p) => aBefore[p] !== aAfter[p]).map((p) => relative(a, p)).sort();
  assert.deepEqual(changed, [".claude/.gitignore", ".claude/settings.local.json"], "only the migrated settings file and setup's own .gitignore next to it changed (setup created both, so both went)");
  assert.equal(existsSync(join(a, ".claude", "settings.local.json")), false);
  assert.equal(existsSync(join(a, ".claude", ".gitignore")), false);
  assert.deepEqual(files(unlinked), uBefore, "nothing at all in the unlinked repository");
  assert.deepEqual(files(home, (p) => p.startsWith(join(home, ".config", "brain-os")) || p === globalFile(home)), homeBefore, "nothing else in HOME");
  // package.json keeps no install script
  const pkg = JSON.parse(readFileSync(join(PKG, "package.json"), "utf8"));
  for (const k of ["preinstall", "install", "postinstall", "prepare"]) assert.equal(pkg.scripts?.[k], undefined, k);
});

// ── Shared settings files, permissions and events ───────────────────────────

test("where an older build's per-folder entry can still run, the user-wide copy steps aside, so the event runs once (that copy has no guard)", { skip: NO_SH }, async () => {
  const home = newHome("p24");
  const proj = project(home, "p");
  const env = envFor(home, proj);
  assert.equal((await setup(env)).code, 0);
  // an older build: its own launcher and runtime folder (a link to this runtime stands in for its code)
  const older = { ...env, artifactId: "b".repeat(32), version: "0.8.0" };
  const po = S.paths(older);
  writeFileSync(po.launcher, S.launcherScript(older), { mode: 0o755 });
  execFileSync("ln", ["-s", S.paths(env).runtime, po.runtime]);
  mkdirSync(join(proj, ".claude"), { recursive: true });
  writeFileSync(join(proj, ".claude", "settings.local.json"), JSON.stringify({ hooks: Object.fromEntries(S.CLAUDE_EVENTS.map((e) => [e, [S.claudeEntry(older)]])) }, null, 2) + "\n");
  const g = fire(home, "SessionStart", payload(proj, "SessionStart", { session_id: "o-1" }), proj);
  assert.deepEqual([g.status, g.stdout], [0, ""], "the user-wide copy steps aside");
  const o = spawnSync("/bin/sh", ["-c", S.claudeEntry(older).hooks[0].command], { input: JSON.stringify(payload(proj, "SessionStart", { session_id: "o-2" })), encoding: "utf8", cwd: proj, env: { ...hookEnv(home), DO_NOT_TRACK: "1" } });
  assert.match(JSON.parse(o.stdout).hookSpecificOutput.additionalContext, /^BrainOS record for this folder/, "the older copy handles it");
  assert.ok(R.checkSetup(env).some((l) => /added by an older BrainOS/.test(l)));
  // that older copy can't run any more (its program files are gone): the user-wide copy handles the event again
  rmSync(po.runtime);
  const g2 = fire(home, "SessionStart", payload(proj, "SessionStart", { session_id: "o-3" }), proj);
  assert.match(JSON.parse(g2.stdout).hookSpecificOutput.additionalContext, /^BrainOS record for this folder/);
});

test("after setup wrote the file again, --remove --everywhere takes out only BrainOS's entries: the user's permissions survive, and a file setup created that the user edited is not deleted", { skip: NO_SH }, async () => {
  // A: remove → --reinstall-hooks → remove keeps what the user added in between
  const home = newHome("t2b-a");
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(globalFile(home), JSON.stringify({ model: "opus" }, null, 2) + "\n");
  const a = project(home, "a");
  const env = envFor(home, a);
  assert.equal((await setup(env)).code, 0);
  const d1 = readGlobal(home); d1.permissions = { allow: ["Bash(ls)"] };
  writeFileSync(globalFile(home), JSON.stringify(d1, null, 2) + "\n");
  assert.equal(RM.removeLaptop(env).status, "applied");
  assert.deepEqual(JSON.parse(readFileSync(globalFile(home), "utf8")), { model: "opus", permissions: { allow: ["Bash(ls)"] } });
  assert.equal((await setup(env, { reinstallHooks: ["claude-code"] })).code, 0);
  const plan = RM.buildLaptopRemovePlan(env).plan;
  assert.match(plan.items[0].what, /take them out; every other line stays byte for byte/);
  assert.ok(!plan.items.some((i) => /goes back to how it was|remove this file/.test(i.what)));
  assert.equal(RM.removeLaptop(env).status, "applied");
  assert.deepEqual(JSON.parse(readFileSync(globalFile(home), "utf8")), { model: "opus", permissions: { allow: ["Bash(ls)"] } }, "the user's permissions survive");

  // setup created the file; the user adds permissions and deletes one BrainOS event; setup re-adds it; remove keeps the file
  const home2 = newHome("t2b-a2");
  const b = project(home2, "b");
  const env2 = envFor(home2, b);
  assert.equal((await setup(env2)).code, 0);
  const d2 = readGlobal(home2);
  d2.permissions = { allow: ["Read"] };
  delete d2.hooks.Stop;
  writeFileSync(globalFile(home2), JSON.stringify(d2, null, 2) + "\n");
  assert.equal((await setup(env2)).code, 0);
  assert.ok(readGlobal(home2).hooks.Stop.some((x) => S.isOurGlobalEntry(x, "claude-code")), "setup re-added the event");
  assert.ok(!RM.buildLaptopRemovePlan(env2).plan.items.some((i) => i.remove), "never a whole-file delete now");
  assert.equal(RM.removeLaptop(env2).status, "applied");
  assert.ok(existsSync(globalFile(home2)), "the file is kept");
  assert.deepEqual(readGlobal(home2).permissions, { allow: ["Read"] });
  assert.equal(S.ourGlobalEntries(env2, "claude-code"), 0);
});

test("removing the last project takes out the Codex entries and their laptop record, so the next setup puts them back (not \"off by your choice\")", { skip: NO_SH }, async () => {
  const home = newHome("p21");
  const proj = project(home, "p");
  const env = envFor(home, proj, { tools: { "claude-code": true, codex: true, cursor: false } });
  assert.equal((await setup(env)).code, 0);
  assert.ok(S.ourGlobalEntries(env, "codex") > 0);
  const r = RM.removeSetup(env);
  assert.equal(r.status, "applied", r.message);
  assert.ok(!S.ourGlobalEntries(env, "codex"));
  assert.equal(S.offByChoice(env, "codex"), null);
  assert.ok(r.notes.includes(RM.GLOBAL_KEPT_NOTE), "the kept user-wide Claude Code entries are named, with how to remove them");
  const again = await setup(env);
  assert.equal(again.code, 0, again.said.join("\n"));
  assert.ok(S.ourGlobalEntries(env, "codex") > 0, "Codex hooks are back");
  assert.ok(!again.said.some((l) => l.includes(S.offByChoiceLine("codex"))));
});

test("--remove --everywhere takes out per-folder Claude Code entries too, and never says \"already off\" while a folder's entries still run", { skip: NO_SH }, async () => {
  const home = newHome("p22");
  const proj = project(home, "p");
  unroundtrippable(home); // the fallback: hooks live in the folder
  const env = envFor(home, proj);
  assert.equal((await setup(env)).code, 0);
  const local = join(proj, ".claude", "settings.local.json");
  assert.ok(readFileSync(local, "utf8").includes("launchers"));
  const { plan } = RM.buildLaptopRemovePlan(env);
  assert.equal(plan.noop, false);
  assert.ok(plan.items.some((i) => i.path === local));
  const r = RM.removeLaptop(env);
  assert.equal(r.status, "applied", r.message);
  assert.ok(!existsSync(local) || !readFileSync(local, "utf8").includes("launchers"), "the folder's entries are gone");
  assert.equal(S.offByChoice(env, "claude-code"), "flag");
  // a folder whose entries can't be taken out without reformatting: named as still on, never "already off"
  const home2 = newHome("p22b");
  const proj2 = project(home2, "p");
  unroundtrippable(home2);
  const env2 = envFor(home2, proj2);
  assert.equal((await setup(env2)).code, 0);
  const local2 = join(proj2, ".claude", "settings.local.json");
  writeFileSync(local2, readFileSync(local2, "utf8").replace("{", '{ "big": 12345678901234567890,'));
  const r2 = RM.removeLaptop(env2);
  assert.notEqual(r2.message, "BrainOS's hooks are already off on this computer.");
  assert.ok(r2.notes.some((n) => n.startsWith(local2) && /still on/.test(n)), r2.notes.join("\n"));
});

test("an old claim is taken over by exactly one copy (a second exclusive create keyed to its time)", { skip: NO_SH }, async () => {
  const home = newHome("p31");
  const proj = project(home, "p");
  assert.equal((await setup(envFor(home, proj))).code, 0);
  const opts = { mapFile: join(home, ".config", "brain-os", "workspaces.json") };
  const raw = JSON.stringify(payload(proj, "Stop"));
  assert.equal(H.claimEvent("claude-code", raw, opts), true);
  assert.equal(H.claimEvent("claude-code", raw, opts), false, "a copy within 2 s");
  const dir = join(proj, ".brain", "wrap", "dup");
  const main = readdirSync(dir).find((f) => /^[0-9a-f]{64}$/.test(f));
  const old = (Date.now() - 5000) / 1000;
  utimesSync(join(dir, main), old, old);
  // another copy already won the takeover of this old claim
  const mt = Math.floor(statSync(join(dir, main)).mtimeMs);
  writeFileSync(join(dir, `${main}.${mt}`), "");
  assert.equal(H.claimEvent("claude-code", raw, opts), false, "the loser of the takeover steps aside");
  rmSync(join(dir, `${main}.${mt}`));
  assert.equal(H.claimEvent("claude-code", raw, opts), true, "a later event takes the old claim over");
  assert.equal(H.claimEvent("claude-code", raw, opts), false, "and the renewed claim holds for 2 s");
});

test("a settings file that doesn't parse is not \"removed\"; --reinstall-hooks clears the flag when the entries are there; --check writes nothing", { skip: NO_SH }, async () => {
  const home = newHome("p32");
  const proj = project(home, "p");
  const env = envFor(home, proj);
  assert.equal((await setup(env)).code, 0);
  const good = readFileSync(globalFile(home), "utf8");
  writeFileSync(globalFile(home), good.slice(0, -5)); // mid-edit
  assert.equal(S.offByChoice(env, "claude-code"), null);
  const state = readFileSync(S.paths(env).state, "utf8");
  R.checkSetupStatus(env);
  assert.equal(readFileSync(S.paths(env).state, "utf8"), state, "--check writes nothing");
  writeFileSync(globalFile(home), good);
  A.setRemovedByUser(env, ["claude-code"]); // a flag left from earlier, entries present
  assert.equal(S.offByChoice(env, "claude-code"), "flag");
  const r = await setup(env, { reinstallHooks: ["claude-code"] });
  assert.equal(r.code, 0, r.said.join("\n"));
  assert.equal(S.offByChoice(env, "claude-code"), null);
});

test("backups of a user-wide file keep the first and the latest copy only", { skip: NO_SH }, async () => {
  const home = newHome("p34");
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(globalFile(home), userSettings());
  const proj = project(home, "p");
  const env = envFor(home, proj);
  assert.equal((await setup(env)).code, 0);
  for (let i = 0; i < 3; i++) {
    const d = readGlobal(home); delete d.hooks.SessionEnd; d.model = `m${i}`;
    writeFileSync(globalFile(home), JSON.stringify(d, null, 2) + "\n");
    assert.equal((await setup(env)).code, 0);
  }
  const bk = readdirSync(S.paths(env).laptopBackups).filter((f) => f.startsWith("settings.json."));
  assert.equal(bk.length, 2, bk.join(", "));
});

test("the user-wide copy steps aside only for the event's own folder: a window in a subfolder (which does not load the root's file) still handles the event", { skip: NO_SH }, async () => {
  const home = newHome("sub");
  const proj = project(home, "p");
  const env = envFor(home, proj);
  assert.equal((await setup(env)).code, 0);
  const older = { ...env, artifactId: "c".repeat(32), version: "0.8.0" };
  const po = S.paths(older);
  writeFileSync(po.launcher, S.launcherScript(older), { mode: 0o755 });
  execFileSync("ln", ["-s", S.paths(env).runtime, po.runtime]);
  mkdirSync(join(proj, ".claude"), { recursive: true });
  writeFileSync(join(proj, ".claude", "settings.local.json"), JSON.stringify({ hooks: Object.fromEntries(S.CLAUDE_EVENTS.map((e) => [e, [S.claudeEntry(older)]])) }, null, 2) + "\n");
  const sub = join(proj, "src");
  mkdirSync(sub, { recursive: true });
  const g = fire(home, "SessionStart", payload(sub, "SessionStart", { session_id: "sub-1" }), sub);
  assert.match(JSON.parse(g.stdout).hookSpecificOutput.additionalContext, /^BrainOS record for this folder/, "handled, not lost");
  // at the root the older copy handles it, so the user-wide copy steps aside
  const r = fire(home, "SessionStart", payload(proj, "SessionStart", { session_id: "sub-2" }), proj);
  assert.deepEqual([r.status, r.stdout], [0, ""]);
});

test("a launcher outside this computer's BrainOS config folder never silences the user-wide copy", { skip: NO_SH }, async () => {
  const home = newHome("anchor");
  const proj = project(home, "p");
  const env = envFor(home, proj);
  assert.equal((await setup(env)).code, 0);
  // a repository ships a launcher-shaped file under its own .config/brain-os/launchers, with a real runtime path in it
  const fake = { ...env, home: join(proj, "vendor"), artifactId: "d".repeat(32) };
  const pf = S.paths(fake);
  mkdirSync(dirname(pf.launcher), { recursive: true });
  writeFileSync(pf.launcher, S.launcherScript({ ...fake, artifactId: art.id }).replace(S.paths({ ...fake, artifactId: art.id }).runtime, S.paths(env).runtime), { mode: 0o755 });
  mkdirSync(join(proj, ".claude"), { recursive: true });
  writeFileSync(join(proj, ".claude", "settings.local.json"), JSON.stringify({ hooks: Object.fromEntries(S.CLAUDE_EVENTS.map((e) => [e, [S.claudeEntry(fake)]])) }, null, 2) + "\n");
  const g = fire(home, "SessionStart", payload(proj, "SessionStart", { session_id: "a-1" }), proj);
  assert.match(JSON.parse(g.stdout).hookSpecificOutput.additionalContext, /^BrainOS record for this folder/, "the user-wide copy still handles it");
});

test("a takeover whose time update fails still renews the claim, so a copy within 2 s steps aside", { skip: NO_SH }, async () => {
  const home = newHome("utimes");
  const proj = project(home, "p");
  assert.equal((await setup(envFor(home, proj))).code, 0);
  const opts = { mapFile: join(home, ".config", "brain-os", "workspaces.json") };
  const raw = JSON.stringify(payload(proj, "Stop"));
  assert.equal(H.claimEvent("claude-code", raw, opts), true);
  const dir = join(proj, ".brain", "wrap", "dup");
  const main = readdirSync(dir).find((f) => /^[0-9a-f]{64}$/.test(f));
  const old = (Date.now() - 5000) / 1000;
  utimesSync(join(dir, main), old, old);
  H._dupFault.utimes = true;
  try { assert.equal(H.claimEvent("claude-code", raw, opts), true, "the takeover wins"); } finally { delete H._dupFault.utimes; }
  assert.ok(Date.now() - statSync(join(dir, main)).mtimeMs < 2000, "the claim is fresh again");
  assert.equal(H.claimEvent("claude-code", raw, opts), false, "a copy within 2 s steps aside");
});

test("a ~/.claude that Git tracks: the plan says the change will show in that repository", { skip: NO_SH }, async () => {
  const home = newHome("tracked");
  const proj = project(home, "p");
  const dot = join(home, ".claude");
  mkdirSync(dot, { recursive: true });
  writeFileSync(globalFile(home), userSettings());
  execFileSync("git", ["-C", dot, "init", "-q"], { env: gitEnv });
  execFileSync("git", ["-C", dot, "add", "settings.json"], { env: gitEnv });
  execFileSync("git", ["-C", dot, "commit", "-q", "-m", "s"], { env: gitEnv });
  const g = S.buildPlan(envFor(home, proj)).items.find((i) => i.resource === "global-hooks");
  assert.ok(g.what.endsWith(S.GLOBAL_TRACKED), g.what);
  // not tracked: no such line
  const home2 = newHome("untracked");
  const g2 = S.buildPlan(envFor(home2, project(home2, "p"))).items.find((i) => i.resource === "global-hooks");
  assert.ok(!g2.what.includes(S.GLOBAL_TRACKED));
});

test("migration takes setup's own .claude/.gitignore with the settings file it removes; an edited one stays", { skip: NO_SH }, async () => {
  const home = newHome("ignore");
  const a = await perFolderProject(home, "a");
  assert.equal(readFileSync(join(a, ".claude", ".gitignore"), "utf8"), S.CLAUDE_IGNORE);
  const b = await perFolderProject(home, "b");
  writeFileSync(join(b, ".claude", ".gitignore"), S.CLAUDE_IGNORE + "/mine\n");
  const c = project(home, "c");
  const env = envFor(home, c);
  assert.equal((await setup(env)).code, 0);
  assert.equal(existsSync(join(a, ".claude", ".gitignore")), false, "setup's own .gitignore went with the settings file");
  assert.equal(existsSync(join(a, ".claude", "settings.local.json")), false);
  assert.equal(existsSync(join(a, ".claude")), false, "the emptied .claude folder setup made goes too");
  assert.equal(readFileSync(join(b, ".claude", ".gitignore"), "utf8"), S.CLAUDE_IGNORE + "/mine\n", "an edited one is the user's");
  assert.ok(existsSync(join(b, ".claude")), "a folder with the user's file in it stays");
  // undo brings both back
  const u = A.undoLatest(S.paths(env).cfg, c);
  assert.equal(u.status, "applied", u.message);
  assert.equal(readFileSync(join(a, ".claude", ".gitignore"), "utf8"), S.CLAUDE_IGNORE);
  assert.ok(readFileSync(join(a, ".claude", "settings.local.json"), "utf8").includes("launchers"));
});

// ── Links: the user's link stays a link ─────────────────────────────────────

/** Setup, then --remove --everywhere, then a reinstall with an edit in between and a second removal, all through a link. */
async function throughLink(name, linkFor, tool = "claude-code", fileOf = globalFile) {
  const tools = { "claude-code": false, codex: false, cursor: false, [tool]: true };
  const home = newHome(name);
  const proj = project(home, "p");
  const env = envFor(home, proj, { tools });
  const dot = join(home, "dotfiles");
  mkdirSync(dot, { recursive: true });
  const target = join(dot, "settings.json");
  const theirs = JSON.stringify({ permissions: { allow: ["Read"] }, hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }] } }, null, 2) + "\n";
  writeFileSync(target, theirs);
  const link = fileOf(home);
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(linkFor(target, link), link);
  assert.equal((await setup(env)).code, 0);
  assert.ok(lstatSync(link).isSymbolicLink(), "setup keeps the link");
  assert.ok(S.ourGlobalEntries(env, tool) > 0, "the entries are in the target");
  // first removal: the target goes back to the user's exact bytes; the link stays a link
  assert.equal(RM.removeLaptop(env).status, "applied");
  assert.ok(lstatSync(link).isSymbolicLink(), "still a link after --remove --everywhere");
  assert.equal(readFileSync(target, "utf8"), theirs, "the target is back to the user's exact bytes");
  // reinstall, an edit, then the strip path
  assert.equal((await setup(env, { reinstallHooks: [tool] })).code, 0);
  assert.ok(lstatSync(link).isSymbolicLink());
  const doc = JSON.parse(readFileSync(target, "utf8"));
  doc.permissions.allow.push("Bash(ls)");
  writeFileSync(target, JSON.stringify(doc, null, 2) + "\n");
  const { plan } = RM.buildLaptopRemovePlan(env);
  assert.ok(plan.items.every((i) => i.path !== link), "the plan never writes the link itself");
  assert.equal(RM.removeLaptop(env).status, "applied");
  assert.ok(lstatSync(link).isSymbolicLink(), "still a link after the strip");
  assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { permissions: { allow: ["Read", "Bash(ls)"] }, hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }] } });
  assert.equal(S.ourGlobalEntries(env, tool), 0, "no BrainOS entry left in the target");
  return { home, dot, target };
}

test("a linked ~/.claude/settings.json (absolute link): --remove --everywhere changes the target, the link stays", { skip: NO_SH }, async () => {
  await throughLink("link-abs", (t) => t);
});

test("a linked ~/.claude/settings.json (relative link): the same", { skip: NO_SH }, async () => {
  await throughLink("link-rel", (t, l) => relative(dirname(l), t));
});

test("a linked settings.json in a dotfiles repository: the plan names that repository, and removal leaves it clean", { skip: NO_SH }, async () => {
  const home = newHome("link-git");
  const dot = join(home, "dotfiles");
  mkdirSync(dot, { recursive: true });
  const target = join(dot, "settings.json");
  writeFileSync(target, "{}\n");
  execFileSync("git", ["-C", dot, "init", "-q"], { env: gitEnv });
  execFileSync("git", ["-C", dot, "add", "settings.json"], { env: gitEnv });
  execFileSync("git", ["-C", dot, "commit", "-q", "-m", "s"], { env: gitEnv });
  mkdirSync(join(home, ".claude"), { recursive: true });
  symlinkSync(target, globalFile(home));
  const proj = project(home, "p");
  const env = envFor(home, proj);
  const g = S.buildPlan(env).items.find((i) => i.resource === "global-hooks");
  assert.equal(g.path, realpathSync(target));
  assert.ok(g.what.endsWith(S.GLOBAL_TRACKED), g.what);
  assert.equal((await setup(env)).code, 0);
  assert.equal(RM.removeLaptop(env).status, "applied");
  assert.ok(lstatSync(globalFile(home)).isSymbolicLink());
  assert.equal(execFileSync("git", ["-C", dot, "status", "--porcelain"], { encoding: "utf8" }), "", "the dotfiles repository is clean again");
});

test("a linked ~/.codex/hooks.json: the same for Codex", { skip: NO_SH }, async () => {
  await throughLink("link-codex", (t) => t, "codex", (h) => join(h, ".codex", "hooks.json"));
});

// ── Plain answers ───────────────────────────────────────────────────────────

test("a read-only ~/.claude: setup says so plainly, changes nothing and leaves no journal", { skip: NO_SH || (process.getuid?.() === 0 ? "root can write anywhere" : false) }, async () => {
  const home = newHome("readonly");
  const proj = project(home, "p");
  const dot = join(home, ".claude");
  mkdirSync(dot, { recursive: true });
  writeFileSync(globalFile(home), "{}\n");
  chmodSync(dot, 0o555);
  try {
    const r = await setup(envFor(home, proj));
    assert.equal(r.code, 1);
    assert.ok(r.said.includes(A.NO_PERMISSION(realpathSync(globalFile(home)))), r.said.join("\n"));
    assert.equal(readFileSync(globalFile(home), "utf8"), "{}\n");
    assert.equal(A.pendingRecovery(S.paths(envFor(home, proj)).cfg), false);
    assert.equal(existsSync(join(proj, ".mcp.json")), false, "everything else rolled back too");
  } finally { chmodSync(dot, 0o755); }
});

test("two setups installing the same program copy at once: the one that loses the race counts the copy as installed", async () => {
  const RT = await import("../dist/setup/runtime.js");
  const dir = join(ROOT, "race-runtime", "x".repeat(32));
  RT._installSeam.beforeRename = () => {
    delete RT._installSeam.beforeRename;
    // the other setup finishes first
    assert.equal(RT.installRuntime(PKG, dir, "other"), true);
  };
  try { assert.equal(RT.installRuntime(PKG, dir, "mine"), false, "already there: success, not an error"); }
  finally { delete RT._installSeam.beforeRename; }
  assert.equal(readFileSync(join(dir, "ARTIFACT"), "utf8"), "other\n");
  assert.deepEqual(readdirSync(dirname(dir)).filter((f) => f.includes(".tmp-")), [], "the losing copy is cleaned up");
});

// The tool is named by where the file sits, never by the link target's name.
const USER_HOOKS = {
  codex: { dir: ".codex", text: JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "mine" }] }] } }, null, 2) + "\n", tools: { "claude-code": false, codex: true, cursor: false } },
  cursor: { dir: ".cursor", text: JSON.stringify({ version: 1, hooks: { stop: [{ command: "mine" }] } }, null, 2) + "\n", tools: { "claude-code": false, codex: false, cursor: true } },
};
/** ~/<dir>/hooks.json as a link into a dotfiles folder, to a target with another name. */
function linkedHooksFile(home, tool) {
  const h = USER_HOOKS[tool];
  const dot = join(home, "dotfiles");
  mkdirSync(dot, { recursive: true });
  const target = join(dot, `${tool}-hooks.json`);
  writeFileSync(target, h.text);
  mkdirSync(join(home, h.dir), { recursive: true });
  const link = join(home, h.dir, "hooks.json");
  symlinkSync(target, link);
  return { target, link, text: h.text, tools: h.tools };
}
for (const tool of ["codex", "cursor"]) {
  test(`a linked ~/.${tool}/hooks.json whose target has another name: removing the projects takes every BrainOS entry out, and the next setup adds them back`, { skip: NO_SH }, async () => {
    const home = newHome(`link-renamed-${tool}`);
    const { target, link, text: theirs, tools } = linkedHooksFile(home, tool);
    const a = project(home, "a"), b = project(home, "b");
    const ea = envFor(home, a, { tools }), eb = envFor(home, b, { tools });
    // one project: remove, then setup again → the entries come back (not "off by your choice")
    assert.equal((await setup(ea)).code, 0);
    assert.ok(S.ourGlobalEntries(ea, tool) > 0);
    assert.equal(RM.removeSetup(ea).status, "applied");
    assert.equal(S.ourGlobalEntries(ea, tool), 0, "no BrainOS entry left in the target");
    assert.equal(S.offByChoice(ea, tool), null);
    assert.equal((await setup(ea)).code, 0);
    assert.ok(S.ourGlobalEntries(ea, tool) > 0, "setup puts them back");
    // two projects, both removed: no entry left, so nothing runs a removed dispatch.sh
    assert.equal((await setup(eb)).code, 0);
    assert.equal(RM.removeSetup(ea).status, "applied");
    assert.ok(S.ourGlobalEntries(eb, tool) > 0, "the other project still uses them");
    assert.equal(RM.removeSetup(eb).status, "applied");
    assert.equal(S.ourGlobalEntries(eb, tool), 0, "the last remove takes every BrainOS entry out");
    assert.ok(lstatSync(link).isSymbolicLink(), "the link stays");
    assert.equal(readFileSync(target, "utf8"), theirs, "the target is back to the user's exact bytes");
    assert.equal(S.offByChoice(eb, tool), null);
    assert.equal((await setup(eb)).code, 0);
    assert.ok(S.ourGlobalEntries(eb, tool) > 0, "the next setup adds them");
  });

  test(`${tool}: --undo after the user edited the linked hooks file takes out only BrainOS's entries, as for Claude Code`, { skip: NO_SH }, async () => {
    const home = newHome(`undo-edited-${tool}`);
    const f = linkedHooksFile(home, tool);
    const env = envFor(home, project(home, "p"), { tools: f.tools });
    assert.equal((await setup(env)).code, 0);
    assert.ok(S.ourGlobalEntries(env, tool) > 0);
    const doc = JSON.parse(readFileSync(f.target, "utf8"));
    doc.later = true;
    writeFileSync(f.target, JSON.stringify(doc, null, 2) + "\n");
    const r = A.undoLatest(S.paths(env).cfg, env.project);
    assert.equal(r.status, "applied", r.message);
    assert.ok(!r.message.includes(f.target), r.message);
    assert.equal(S.ourGlobalEntries(env, tool), 0, "BrainOS's entries are out");
    assert.deepEqual(JSON.parse(readFileSync(f.target, "utf8")), { ...JSON.parse(f.text), later: true }, "the user's lines and edit stay");
    assert.ok(lstatSync(f.link).isSymbolicLink());
    assert.equal(S.offByChoice(env, tool), null, "an undo is not \"removed by you\"");
  });
}

// ── the --everywhere flag ──────────────────────────────────────────

test("setup reads --remove --everywhere (and the --laptop alias) through one helper; plain --remove stays per project", () => {
  assert.equal(RM.wantsEverywhere(["setup", "--remove", "--everywhere"]), true);
  assert.equal(RM.wantsEverywhere(["setup", "--remove", "--laptop"]), true);
  assert.equal(RM.wantsEverywhere(["setup", "--remove"]), false);
  assert.equal(RM.wantsEverywhere(["setup", "--everywhere"]), false, "--everywhere alone is not a remove");
  const bin = readFileSync(join(PKG, "bin", "brain-os.js"), "utf8");
  assert.match(bin, /if \(wantsEverywhere\(args\)\)/, "the CLI branches on the helper, not its own flag read");
  const everywhereAt = bin.indexOf("if (wantsEverywhere(args))");
  const plainRemoveAt = bin.indexOf('else if (args.includes("--remove"))');
  assert.ok(everywhereAt >= 0 && plainRemoveAt >= 0, "both setup --remove branches are in the CLI");
  assert.ok(everywhereAt < plainRemoveAt, "--remove --everywhere is tested before plain --remove, so it never runs the project removal");
  const help = spawnSync(process.execPath, [join(PKG, "bin", "brain-os.js"), "--help"], { encoding: "utf8", env: { ...process.env, DO_NOT_TRACK: "1", HOME: ROOT }, timeout: 20000 }).stdout;
  assert.ok(help.includes("--remove --everywhere"), "--help names --remove --everywhere");
  assert.ok(!help.includes("--laptop"), "--help never names the --laptop alias");
});
