// Setup over time: the launcher survives a Node upgrade, older program copies
// are pruned without touching a live one, and `setup --check` gives an exit code.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, realpathSync, utimesSync, symlinkSync, chmodSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawn, spawnSync } from "node:child_process";

const PKG = join(dirname(fileURLToPath(import.meta.url)), "..");
const S = await import("../dist/setup/plan.js");
const R = await import("../dist/setup/run.js");
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "brain-maint-")));
const HOME = join(ROOT, "home");
const DAY = 86_400_000;
const io = (answers) => { const said = []; return { said, ask: async (q) => { said.push(q); return answers.shift() ?? ""; }, say: (l) => said.push(l) }; };
const env = (project, artifactId) => ({ home: HOME, project, nodePath: process.execPath, artifactId, version: "0.12.0", tools: { "claude-code": true, codex: false, cursor: false } });
const newProject = (name) => {
  const p = join(ROOT, name);
  mkdirSync(p, { recursive: true });
  execFileSync("git", ["init", "-q", p]);
  execFileSync("git", ["-C", p, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "init"]);
  return p;
};

before(() => mkdirSync(HOME, { recursive: true }));
after(() => { try { execFileSync("chmod", ["-R", "u+w", ROOT]); } catch {} rmSync(ROOT, { recursive: true, force: true }); });

// ── Launcher fallback ───────────────────────────────────────────────────────

function fakeLauncher(name) {
  const home = join(ROOT, `lh-${name}`);
  const aid = "d".repeat(32);
  const e = { home, project: "/", nodePath: join(ROOT, "gone", "node"), artifactId: aid, version: "0.12.0" };
  const p = S.paths(e);
  mkdirSync(join(p.runtime, "bin"), { recursive: true });
  writeFileSync(join(p.runtime, "bin", "brain-os.js"), 'console.log("ran " + process.argv.slice(2).join(" "));\n');
  mkdirSync(dirname(p.launcher), { recursive: true });
  writeFileSync(p.launcher, S.launcherScript(e));
  return p;
}

test("the launcher falls back to node from an absolute PATH folder when its pinned Node is gone, never a relative one", () => {
  const p = fakeLauncher("ok");
  // a stand-in node in the working folder and in a relative PATH entry: never run
  const work = join(ROOT, "work");
  mkdirSync(join(work, "bin"), { recursive: true });
  for (const f of [join(work, "node"), join(work, "bin", "node")]) { writeFileSync(f, "#!/bin/sh\necho WRONG\n"); chmodSync(f, 0o755); }
  // an absolute folder that holds a folder named node is skipped
  const decoy = join(ROOT, "decoy");
  mkdirSync(join(decoy, "node"), { recursive: true });
  const real = join(ROOT, "realbin");
  mkdirSync(real, { recursive: true });
  symlinkSync(process.execPath, join(real, "node"));
  const r = spawnSync("/bin/sh", [p.launcher, "hook", "--tool", "claude-code"], { cwd: work, encoding: "utf8", env: { PATH: `bin:.::${decoy}:${real}:/usr/bin:/bin`, DO_NOT_TRACK: "1", HOME: ROOT } });
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), "ran hook --tool claude-code");
  // the self-test still reports the pinned Node missing
  const st = spawnSync("/bin/sh", [p.launcher, "--self-test"], { encoding: "utf8", env: { PATH: `${real}:/usr/bin:/bin`, DO_NOT_TRACK: "1", HOME: ROOT } });
  assert.equal(st.status, 1);
  assert.match(st.stdout, /node missing/);
});

test("with only relative PATH entries and no pinned Node, the launcher runs nothing, logs one line and exits 0", () => {
  const p = fakeLauncher("none");
  const work = join(ROOT, "work2");
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, "node"), "#!/bin/sh\necho WRONG\n"); chmodSync(join(work, "node"), 0o755);
  const r = spawnSync("/bin/sh", [p.launcher, "hook", "--tool", "claude-code"], { cwd: work, encoding: "utf8", env: { PATH: ".:bin", DO_NOT_TRACK: "1", HOME: ROOT } });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
  assert.match(readFileSync(join(p.cfg, "hook.log"), "utf8"), /runtime missing/);
});

test("a launcher written by the earlier template (no PATH fallback) is still recognised as BrainOS's own", () => {
  const e = { home: HOME, project: "/", nodePath: process.execPath, artifactId: "e".repeat(32), version: "0.12.0" };
  assert.ok(S.isBrainOsMachineFile("launcher", S.launcherScript(e)));
  assert.ok(S.isBrainOsMachineFile("launcher", S.launcherScript(e, { pathFallback: false })));
  assert.ok(!S.isBrainOsMachineFile("launcher", S.launcherScript(e) + "# edited\n"));
});

// ── Pruning older program copies ────────────────────────────────────────────

test("reruns keep the current, the previous and any launcher younger than 14 days; older ones go with their runtimes; a hand-edited one stays", async () => {
  const proj = newProject("p-prune");
  const ids = ["a", "b", "c", "d"].map((c) => c.repeat(32));
  const cfg = join(HOME, ".config", "brain-os");
  const launcher = (aid) => readdirSync(join(cfg, "launchers")).filter((f) => f.startsWith(`${aid}-`)).map((f) => join(cfg, "launchers", f))[0];
  for (const aid of ids.slice(0, 3)) {
    const t = io(["y", "y"]);
    assert.equal(await R.runSetup(env(proj, aid), { packageRoot: PKG, artifactFull: aid }, t), 0, t.said.join("\n"));
    assert.ok(!t.said.some((l) => /^Removed \d+ older/.test(l)), "nothing older than 14 days yet");
  }
  for (const aid of ids.slice(0, 3)) assert.ok(existsSync(join(cfg, "runtime", aid)), "all three kept while young");
  // A and B age past 14 days; B was edited by hand
  const old = (Date.now() - 15 * DAY) / 1000;
  writeFileSync(launcher(ids[1]), readFileSync(launcher(ids[1]), "utf8") + "# mine\n");
  for (const aid of ids.slice(0, 3)) utimesSync(launcher(aid), old, old);
  const t = io(["y", "y"]);
  assert.equal(await R.runSetup(env(proj, ids[3]), { packageRoot: PKG, artifactFull: ids[3] }, t), 0, t.said.join("\n"));
  assert.ok(t.said.includes(R.PRUNED(1)), t.said.join("\n"));
  assert.equal(existsSync(join(cfg, "runtime", ids[0])), false, "A: old, not previous → removed");
  assert.equal(launcher(ids[0]), undefined);
  assert.ok(existsSync(join(cfg, "runtime", ids[1])), "B: hand-edited launcher → kept");
  assert.ok(existsSync(join(cfg, "runtime", ids[2])), "C: the previous one → kept even when old");
  assert.ok(existsSync(join(cfg, "runtime", ids[3])), "D: current");
});

test("setup --undo right after an update rerun: the folder runs the previous program copy again, which still exists", async () => {
  const A = await import("../dist/setup/apply.js");
  const proj = newProject("p-update-undo");
  // its own temp HOME: no other project's setup on this computer
  const home = join(ROOT, "update-undo-home");
  mkdirSync(home, { recursive: true });
  const envU = (aid) => ({ ...env(proj, aid), home });
  const [before, after] = ["5", "6"].map((c) => c.repeat(32));
  const cfg = join(home, ".config", "brain-os");
  const t1 = io(["y", "y"]);
  assert.equal(await R.runSetup(envU(before), { packageRoot: PKG, artifactFull: before }, t1), 0, t1.said.join("\n"));
  // the installed copy is an older release (what an update rerun replaces)
  const oldPkg = join(cfg, "runtime", before, "package.json");
  chmodSync(oldPkg, 0o644);
  writeFileSync(oldPkg, JSON.stringify({ ...JSON.parse(readFileSync(oldPkg, "utf8")), version: "0.11.2" }));
  chmodSync(oldPkg, 0o444);
  assert.equal(R.installedVersion(envU(before)).version, "0.11.2");
  // the update: setup again from the newer package
  const t2 = io(["y", "y"]);
  assert.equal(await R.runSetup(envU(after), { packageRoot: PKG, artifactFull: after }, t2), 0, t2.said.join("\n"));
  assert.ok(R.hookLauncher(envU(after)).includes(after), "the folder's hooks run the new copy");
  assert.equal(R.installedVersion(envU(after)).version, "0.12.0");
  // undo: back to the previous copy, still on disk and runnable
  const u = A.undoLatest(S.paths(envU(after)).cfg, proj);
  assert.equal(u.status, "applied", u.message);
  const launcher = R.hookLauncher(envU(after));
  assert.ok(launcher && launcher.includes(before), `the folder's hooks run the previous copy again: ${launcher}`);
  assert.equal(R.installedVersion(envU(after)).version, "0.11.2");
  assert.ok(existsSync(launcher), "its launcher exists");
  assert.ok(existsSync(join(cfg, "runtime", before, "dist", "index.js")), "its program copy exists");
  const st = spawnSync("/bin/sh", [launcher, "--self-test"], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", DO_NOT_TRACK: "1", HOME: home } });
  assert.equal(st.status, 0, st.stdout + st.stderr);
});

// ── setup --undo with more than one set-up project on the computer ─────────

// Two (or more) projects in their own temp HOME, set up from the previous copy.
async function twoProjects(tag, names = ["one", "two"]) {
  const home = join(ROOT, `${tag}-home`);
  mkdirSync(home, { recursive: true });
  const cfg = join(home, ".config", "brain-os");
  const envH = (proj, aid) => ({ ...env(proj, aid), home });
  const [prev, next] = ["5", "6"].map((c) => c.repeat(32));
  const setup = async (proj, aid) => {
    const t = io(["y", "y", "y", "y"]);
    assert.equal(await R.runSetup(envH(proj, aid), { packageRoot: PKG, artifactFull: aid }, t), 0, t.said.join("\n"));
  };
  const projects = names.map((n) => newProject(`${tag}-${n}`));
  for (const p of projects) await setup(p, prev);
  // the installed copy is an older release (what an update replaces)
  const oldPkg = join(cfg, "runtime", prev, "package.json");
  chmodSync(oldPkg, 0o644);
  writeFileSync(oldPkg, JSON.stringify({ ...JSON.parse(readFileSync(oldPkg, "utf8")), version: "0.11.2" }));
  chmodSync(oldPkg, 0o444);
  return { home, cfg, envH, prev, next, setup, projects };
}

// Every BrainOS hook goes through the shared router: its launcher is there and
// runs, and a real SessionStart in each folder prints that folder's start note.
let hookSession = 0;
function assertHooksRun(home, cfg, folders, label) {
  const target = S.routerTarget(join(cfg, "router.sh"));
  assert.ok(target, `${label}: router.sh names a launcher`);
  assert.ok(existsSync(target.launcher), `${label}: the launcher router.sh names exists: ${target.launcher}`);
  const st = spawnSync("/bin/sh", [target.launcher, "--self-test"], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", DO_NOT_TRACK: "1", HOME: home } });
  assert.equal(st.status, 0, `${label}: launcher --self-test: ${st.stdout}${st.stderr}`);
  for (const folder of folders) {
    // a new session each time: a start note is given once per session
    const input = JSON.stringify({ hook_event_name: "SessionStart", source: "startup", session_id: `undo-s${++hookSession}`, cwd: folder });
    const r = spawnSync("/bin/sh", [join(cfg, "dispatch.sh"), "claude-code"], { cwd: folder, input, encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: home, CI: "1", DO_NOT_TRACK: "1" } });
    assert.equal(r.status, 0, `${label}: hook in ${folder}: ${r.stderr}`);
    const out = JSON.parse(r.stdout || "{}");
    assert.equal(out.hookSpecificOutput?.hookEventName, "SessionStart", `${label}: a start note in ${folder}: ${r.stdout}${r.stderr}`);
    assert.match(out.hookSpecificOutput.additionalContext, /^BrainOS record for this folder\./, `${label}: start note in ${folder}`);
  }
}

test("setup --undo after an update rerun, with another set-up project: the router keeps its launcher and every folder's hooks still run, also after a second undo", async () => {
  const A = await import("../dist/setup/apply.js");
  const { home, cfg, envH, prev, next, setup, projects: [one, two] } = await twoProjects("undo-two");
  assertHooksRun(home, cfg, [one, two], "both on the previous copy");
  await setup(one, next); // the update, in one folder only
  assert.ok(S.routerTarget(join(cfg, "router.sh")).launcher.includes(next), "the shared router runs the newer copy");
  assertHooksRun(home, cfg, [one, two], "after the update");

  const u = A.undoLatest(cfg, one);
  assert.equal(u.status, "applied", u.message);
  const launcher = S.routerTarget(join(cfg, "router.sh")).launcher;
  assert.ok(launcher.includes(next), "the shared router stays on the newer copy (another project uses it)");
  assertHooksRun(home, cfg, [one, two], "after the undo");
  // this folder's MCP server runs the previous copy again, and --check says so
  assert.match(readFileSync(join(cfg, "dispatch.tsv"), "utf8").split("\n").find((l) => l.startsWith(one + "\t")), new RegExp(prev));
  assert.equal(R.installedVersion(envH(one, next)).version, "0.11.2");
  // the kept launcher now belongs to the project that still uses the router
  const ledgerOf = (p) => JSON.parse(readFileSync(join(cfg, "installs", A.installId(p), "ledger.json"), "utf8"));
  assert.ok(!(launcher in ledgerOf(one).entries), "the undone project no longer lists it");
  assert.equal(ledgerOf(two).entries[launcher]?.kind, "created", "handed over to the other project");

  const u2 = A.undoLatest(cfg, one);
  assert.equal(u2.status, "applied", u2.message);
  assertHooksRun(home, cfg, [two], "after a second undo");
  assert.ok(existsSync(launcher));
});

test("setup --undo of a project's first setup from a newer version, with other projects on the previous one: every other folder's hooks still run", async () => {
  const A = await import("../dist/setup/apply.js");
  const { home, cfg, next, setup, projects: [one, two] } = await twoProjects("undo-first");
  const three = newProject("undo-first-three");
  await setup(three, next); // first setup of a third project, from the newer copy
  assert.ok(S.routerTarget(join(cfg, "router.sh")).launcher.includes(next));
  const u = A.undoLatest(cfg, three);
  assert.equal(u.status, "applied", u.message);
  assertHooksRun(home, cfg, [one, two], "after the undo");
});

/** Start the folder's MCP entry (mcp.sh) in `cwd` and send initialize: the server's answer, or what it printed before exiting. */
const mcpInit = (cwd, home) => new Promise((ok) => {
  const c = spawn("/bin/sh", ["-c", 'exec /bin/sh "$HOME/.config/brain-os/mcp.sh"'], { cwd, env: { PATH: "/usr/bin:/bin", HOME: home, DO_NOT_TRACK: "1" } });
  let out = "", err = "", done = false;
  const finish = (code) => { if (done) return; done = true; clearTimeout(t); try { c.kill("SIGKILL"); } catch {} ok({ code, out, err }); };
  const t = setTimeout(() => finish("timeout"), 20000);
  c.stdout.on("data", (d) => { out += d; if (out.includes('"id":1')) finish("answered"); });
  c.stderr.on("data", (d) => { err += d; });
  c.on("exit", (code) => finish(code));
  c.on("error", (e) => { err += String(e); finish("error"); });
  c.stdin.on("error", () => {});
  c.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } }) + "\n");
});

test("setup --undo after an update rerun keeps the shared files listed while an earlier run is left: removing the other project later leaves this one working", async () => {
  const A = await import("../dist/setup/apply.js");
  const RM = await import("../dist/setup/remove.js");
  const { home, cfg, envH, prev, next, setup, projects: [one, two] } = await twoProjects("undo-remove-other");
  await setup(one, next); // the update, in one folder only
  const u = A.undoLatest(cfg, one);
  assert.equal(u.status, "applied", u.message);
  const ledgerOf = (p) => JSON.parse(readFileSync(join(cfg, "installs", A.installId(p), "ledger.json"), "utf8"));
  assert.equal(ledgerOf(one).runs.length, 1, "one is still set up (its first run is left)");
  for (const f of ["dispatch.sh", "router.sh", "mcp.sh"]) assert.ok(join(cfg, f) in ledgerOf(one).entries, `one still lists ${f}`);

  // later, BrainOS is removed from the other project
  const rm = RM.removeSetup(envH(two, prev));
  assert.equal(rm.status, "applied", rm.message);
  for (const f of ["dispatch.sh", "router.sh", "mcp.sh"]) assert.ok(existsSync(join(cfg, f)), `${f} is still there for one`);
  assertHooksRun(home, cfg, [one], "after removing the other project");
  // one's MCP entry still starts its BrainOS server, and its launcher passes the self-test
  const route = readFileSync(join(cfg, "dispatch.tsv"), "utf8").split("\n").find((l) => l.startsWith(one + "\t"));
  assert.ok(route, "one keeps its routing line");
  const st = spawnSync("/bin/sh", [route.split("\t")[1], "--self-test"], { cwd: one, encoding: "utf8", env: { PATH: "/usr/bin:/bin", DO_NOT_TRACK: "1", HOME: home } });
  assert.equal(st.status, 0, `route launcher --self-test: ${st.stdout}${st.stderr}`);
  const m = await mcpInit(one, home);
  assert.equal(m.code, "answered", `mcp.sh in one: ${m.err}`);
  assert.match(m.out, /"serverInfo":\{"name":"brain-os"/);
  // and --check tells the truth
  const c = R.checkSetupStatus(envH(one, prev));
  assert.equal(c.ok, true, c.lines.join("\n"));
  assert.ok(c.lines.includes("Commands: verified"), c.lines.join("\n"));

  // the last remove still takes every machine-wide file out
  assert.equal(RM.removeSetup(envH(one, prev)).status, "applied");
  for (const f of ["dispatch.sh", "router.sh", "mcp.sh"]) assert.equal(existsSync(join(cfg, f)), false, `${f} goes with the last project`);
});

test("setup --check does not say the commands are verified when a file they go through is missing", async () => {
  const { cfg, envH, prev, projects: [one] } = await twoProjects("check-missing", ["one"]);
  const ok = R.checkSetupStatus(envH(one, prev));
  assert.ok(ok.lines.includes("Commands: verified"), ok.lines.join("\n"));
  for (const f of ["dispatch.sh", "mcp.sh"]) {
    const path = join(cfg, f);
    const keep = readFileSync(path);
    rmSync(path);
    const c = R.checkSetupStatus(envH(one, prev));
    assert.equal(c.ok, false, c.lines.join("\n"));
    assert.ok(!c.lines.some((l) => /verified/.test(l)), `nothing says verified with ${f} missing:\n${c.lines.join("\n")}`);
    assert.ok(c.lines.includes(`Commands: not working (missing: ${path}); run setup again`), c.lines.join("\n"));
    assert.ok(c.lines.includes("Claude Code: commands not working; run setup again"), c.lines.join("\n"));
    writeFileSync(path, keep, { mode: 0o755 });
  }
});

test("the installed version falls back to the hooks' program copy when the one this folder's route names can't be read", async () => {
  const A = await import("../dist/setup/apply.js");
  const { cfg, envH, prev, next, setup, projects: [one] } = await twoProjects("version-fallback");
  await setup(one, next);
  assert.equal(A.undoLatest(cfg, one).status, "applied");
  // the route runs the previous copy, the hooks (shared router) the newer one
  const e = { ...envH(one, next), version: "9.9.9" };
  assert.equal(R.installedVersion(e).version, "0.11.2");
  const pkg = join(cfg, "runtime", prev, "package.json");
  chmodSync(join(cfg, "runtime", prev), 0o755);
  rmSync(pkg);
  const v = R.installedVersion(e);
  assert.equal(v.version, "0.12.0", "the hooks' copy, not the version running setup");
  assert.equal(v.root, join(cfg, "runtime", next));
});

test("a runtime another project still uses is never pruned", async () => {
  const one = newProject("p-share-1");
  const two = newProject("p-share-2");
  const cfg = join(HOME, ".config", "brain-os");
  const ids = ["1", "2", "3"].map((c) => c.repeat(32));
  for (const aid of ids) { const t = io(["y", "y"]); assert.equal(await R.runSetup(env(one, aid), { packageRoot: PKG, artifactFull: aid }, t), 0, t.said.join("\n")); }
  // the second project still runs the first artifact
  const t2 = io(["y", "y"]);
  assert.equal(await R.runSetup(env(two, ids[0]), { packageRoot: PKG, artifactFull: ids[0] }, t2), 0, t2.said.join("\n"));
  const old = (Date.now() - 15 * DAY) / 1000;
  for (const f of readdirSync(join(cfg, "launchers"))) utimesSync(join(cfg, "launchers", f), old, old);
  const kept = R.pruneRuntimes(env(one, ids[2]), [S.paths(env(one, ids[2])).launcher]);
  assert.deepEqual(kept, [ids[1]], "only the copy no other project uses");
  assert.ok(existsSync(join(cfg, "runtime", ids[0])));
});

// ── setup --check exit code ─────────────────────────────────────────────────

test("setup --check exits 1 when BrainOS is not set up or broken, 0 when it works", async () => {
  const proj = newProject("p-check");
  const home = join(ROOT, "check-home");
  mkdirSync(home, { recursive: true });
  const bin = join(PKG, "bin", "brain-os.js");
  const run = () => spawnSync(process.execPath, [bin, "setup", proj, "--check"], { encoding: "utf8", env: { ...process.env, HOME: home, DO_NOT_TRACK: "1" } });
  const none = run();
  assert.equal(none.status, 1, none.stdout);
  assert.match(none.stdout, /not set up/);
  // set up in process with the same artifact the command computes, then check again
  const art = S.artifactIdOf(PKG);
  const e = { home, project: proj, nodePath: process.execPath, artifactId: art.id, version: art.version, tools: { "claude-code": true, codex: false, cursor: false } };
  assert.equal(await R.runSetup(e, { packageRoot: PKG, artifactFull: art.id }, io(["y", "y"])), 0);
  assert.equal(R.checkSetupStatus(e).ok, true, R.checkSetup(e).join("\n"));
  // the runtime goes missing: broken
  execFileSync("chmod", ["-R", "u+w", join(home, ".config", "brain-os", "runtime")]);
  rmSync(join(home, ".config", "brain-os", "runtime"), { recursive: true, force: true });
  const st = R.checkSetupStatus(e);
  assert.equal(st.ok, false, st.lines.join("\n"));
});

// ── The previous copy per project, the --check verdict ──────────────────────

for (const [label, tools] of [["Codex only", { "claude-code": false, codex: true, cursor: false }], ["Cursor only", { "claude-code": false, codex: false, cursor: true }]]) {
  test(`${label}: a project's previous program copy is kept when another project set up in between`, async () => {
    const home = join(ROOT, `home-${label.replace(/ /g, "-")}`);
    mkdirSync(home, { recursive: true });
    const e = (project, artifactId) => ({ home, project, nodePath: process.execPath, artifactId, version: "0.12.0", tools });
    const cfg = join(home, ".config", "brain-os");
    const A = newProject(`A-${label.replace(/ /g, "-")}`), B = newProject(`B-${label.replace(/ /g, "-")}`);
    const [v1, v2, v3] = ["7", "8", "9"].map((c) => c.repeat(32));
    const run = async (proj, aid) => { const t = io(["y", "y", "y", "y"]); assert.equal(await R.runSetup(e(proj, aid), { packageRoot: PKG, artifactFull: aid }, t), 0, t.said.join("\n")); return t.said; };
    await run(A, v1);
    await run(B, v2); // the router now names B's launcher
    const old = (Date.now() - 20 * DAY) / 1000;
    for (const f of readdirSync(join(cfg, "launchers"))) utimesSync(join(cfg, "launchers", f), old, old);
    assert.ok(R.launchersInUse(e(A, v3)).some((l) => l.includes(`/launchers/${v1}-`)), "A's own previous launcher is in use");
    const said = await run(A, v3);
    assert.ok(existsSync(join(cfg, "runtime", v1)), "A's previous copy kept");
    assert.ok(existsSync(join(cfg, "runtime", v2)), "B's copy kept");
    assert.ok(!said.some((l) => /^Removed/.test(l)), said.join("\n"));
  });
}

test("setup --check exits 0 when everything works, and 1 when BrainOS files differ from what setup writes", async () => {
  const proj = newProject("p-check-ok");
  const home = join(ROOT, "check-ok-home");
  // Claude Code counts as installed (a ~/.claude folder) even where no `claude` is on PATH, such as CI
  mkdirSync(join(home, ".claude"), { recursive: true });
  const art = S.artifactIdOf(PKG);
  // the same tools the command finds on this computer (no override), so both see the same plan
  const e = { home, project: proj, nodePath: process.execPath, artifactId: art.id, version: art.version };
  assert.equal(await R.runSetup(e, { packageRoot: PKG, artifactFull: art.id }, io(["y", "y", "y", "y"])), 0);
  const run = () => spawnSync(process.execPath, [join(PKG, "bin", "brain-os.js"), "setup", proj, "--check"], { encoding: "utf8", env: { ...process.env, HOME: home, DO_NOT_TRACK: "1" } });
  const ok = run();
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  // a BrainOS file changed by hand: the check names it and exits 1
  // the user-wide Claude Code entries (setup once per computer)
  const settings = S.paths(e).globalClaude;
  const doc = JSON.parse(readFileSync(settings, "utf8"));
  delete doc.hooks.SessionStart;
  writeFileSync(settings, JSON.stringify(doc, null, 2));
  const differ = run();
  assert.equal(differ.status, 1, differ.stdout);
  assert.match(differ.stdout, /differ from what setup would write/);
  assert.equal(R.checkSetupStatus(e).ok, false);
});

test("the tracked store's .gitignore keeps the wrap read position out of Git, and the earlier form is still updated", () => {
  assert.ok(S.BRAIN_IGNORE_TRACKED.split("\n").includes("/wrap/audit-index.json"));
  assert.notEqual(S.BRAIN_IGNORE_TRACKED_PRIOR, S.BRAIN_IGNORE_TRACKED);
});
