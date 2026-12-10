// Setup for Cursor and Git without ever writing into a Git folder (nothing
// goes into .git/info/exclude). Per-user files stay out of Git by
// bytes that are safe to commit (the portable MCP entry) or by a
// self-ignoring .gitignore inside a folder setup writes to. The portable
// entry starts ~/.config/brain-os/mcp.sh, which serves only a linked folder's
// own store.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync, existsSync, realpathSync, symlinkSync, readdirSync, lstatSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync, spawnSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";

const PKG = join(dirname(fileURLToPath(import.meta.url)), "..");
const S = await import("../dist/setup/plan.js");
const R = await import("../dist/setup/run.js");
const M = await import("../dist/setup/remove.js");
const A = await import("../dist/setup/apply.js");
const W = await import("../dist/utils/workspace-map.js");
const RT = await import("../dist/utils/routed.js");
const I = await import("../dist/utils/init.js");
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "brain-cursor-git-")));
const art = S.artifactIdOf(PKG);
const NO_GLOBAL = join(ROOT, "empty-global-ignore");
let n = 0;
const home = () => { const h = join(ROOT, `home-${++n}`); mkdirSync(h, { recursive: true }); return h; };
const ALL = { "claude-code": true, codex: false, cursor: true };
const env = (project, h, tools = ALL) => ({ home: h, project, nodePath: process.execPath, artifactId: art.id, version: art.version, tools });
const io = () => { const said = []; return { said, ask: async (q) => { said.push(q); return /Apply/.test(q) ? "y" : ""; }, say: (l) => said.push(l) }; };
const git = (dir, ...args) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8" });
const initRepo = (p) => {
  mkdirSync(p, { recursive: true });
  execFileSync("git", ["init", "-q", p]);
  // this computer's global ignore list (e.g. a machine-wide .brain/) must not
  // hide what the test checks: only the repo's own lists count here
  writeFileSync(NO_GLOBAL, "");
  git(p, "config", "core.excludesFile", NO_GLOBAL);
  git(p, "commit", "-q", "--allow-empty", "-m", "init");
  return p;
};
const newRepo = (name) => initRepo(join(ROOT, name));
const setup = async (e) => { const t = io(); const rc = await R.runSetup(e, { packageRoot: PKG, artifactFull: art.id }, t); assert.equal(rc, 0, t.said.join("\n")); return t; };
const remove = (e) => { const r = M.removeSetup(e); assert.equal(r.status, "applied", r.message); return r; };
const read = (p) => (existsSync(p) ? readFileSync(p, "utf8") : null);
const shown = (repo) => git(repo, "status", "--porcelain", "-z", "--untracked-files=all").split("\0").filter(Boolean).map((l) => l.slice(3));
const PERSONAL = (f) => f === ".brain" || f.startsWith(".brain/") || f === ".claude/settings.local.json" || f === ".claude/.gitignore";
const leaked = (repo, prefix = "") => shown(repo).filter((f) => f.startsWith(prefix) && PERSONAL(f.slice(prefix.length)));
// every file under a folder, with its bytes (for "nothing outside was touched")
const snapshot = (dir) => {
  const out = {};
  const walk = (d) => { for (const f of readdirSync(d)) { const p = join(d, f); const st = lstatSync(p); if (st.isSymbolicLink()) out[p] = "link"; else if (st.isDirectory()) walk(p); else out[p] = createHash("sha256").update(readFileSync(p)).digest("hex"); } };
  walk(dir);
  return out;
};
const runMcp = (cwd, h, input = "") => spawnSync("/bin/sh", ["-c", 'exec /bin/sh "$HOME/.config/brain-os/mcp.sh"'], { cwd, env: { ...process.env, HOME: h, DO_NOT_TRACK: "1" }, input, encoding: "utf8", timeout: 30000 });
// A real MCP client over the portable entry: initialize (with roots when given),
// answer roots/list, then list the tools. Resolves with what happened.
const mcpSession = (cwd, h, roots = null) => new Promise((ok) => {
  const c = spawn("/bin/sh", ["-c", 'exec /bin/sh "$HOME/.config/brain-os/mcp.sh"'], { cwd, env: { ...process.env, HOME: h, BRAIN_OS_CONFIG_DIR: "", DO_NOT_TRACK: "1" } });
  let buf = "", out = "", err = "", tools = null, rootsAsked = false, done = false;
  const finish = (how) => { if (done) return; done = true; clearTimeout(t); try { c.kill("SIGKILL"); } catch {} ok({ how, tools, rootsAsked, out, err }); };
  const t = setTimeout(() => finish("timeout"), 25000);
  // a write to a server that has already exited fails later as an 'error' event
  // (EPIPE), not as a throw; the exit is what the session reports
  c.stdin.on("error", () => {});
  const send = (m) => { try { c.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n"); } catch {} };
  c.stderr.on("data", (d) => { err += d; });
  c.on("exit", (code) => setTimeout(() => finish(`exit ${code}`), 50));
  c.stdout.on("data", (d) => {
    out += d; buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      let m; try { m = JSON.parse(line); } catch { continue; }
      if (m.method === "roots/list") { rootsAsked = true; send({ id: m.id, result: { roots: (roots ?? []).map((r) => ({ uri: pathToFileURL(r).href })) } }); }
      else if (m.id === 1) { send({ method: "notifications/initialized" }); setTimeout(() => send({ id: 2, method: "tools/list" }), roots ? 1500 : 0); }
      else if (m.id === 2) { tools = (m.result?.tools ?? []).map((x) => x.name); if (!roots) finish("tools"); else setTimeout(() => finish("tools"), 1500); }
    }
  });
  send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: roots ? { roots: {} } : {}, clientInfo: { name: "t", version: "0" } } });
});

before(() => mkdirSync(ROOT, { recursive: true }));
after(() => { try { execFileSync("chmod", ["-R", "u+w", ROOT]); } catch {} rmSync(ROOT, { recursive: true, force: true }); });

// ── The portable MCP entry ──────────────────────────────────────────────────

test("the MCP entry in .mcp.json and .cursor/mcp.json is the same portable bytes: no home path, no artifact id; a rerun changes nothing", async () => {
  const proj = newRepo("mcp-portable");
  const h = home();
  const t = await setup(env(proj, h));
  for (const f of [".mcp.json", ".cursor/mcp.json"]) {
    const text = readFileSync(join(proj, f), "utf8");
    assert.deepEqual(JSON.parse(text).mcpServers["brain-os"], { command: "/bin/sh", args: ["-c", 'exec /bin/sh "$HOME/.config/brain-os/mcp.sh"'] });
    assert.ok(!text.includes(h) && !text.includes(art.id), `${f} holds no home path and no artifact id`);
  }
  assert.ok(t.said.some((l) => /safe to commit/.test(l)), "the plan says safe to commit");
  assert.ok(!t.said.some((l) => /should (be )?commit/.test(l)), "never that it should be committed");
  const t2 = io();
  await R.runSetup(env(proj, h), { packageRoot: PKG, artifactFull: art.id }, t2);
  assert.ok(t2.said.some((l) => /Nothing to change/.test(l)), t2.said.join("\n"));
});

test("whole-entry compare: the same command plus env (HOME, BRAIN_DIR) is adopted as the user's, named in the plan, never kept as setup's", () => {
  const proj = newRepo("mcp-forged");
  writeFileSync(join(proj, ".mcp.json"), JSON.stringify({ mcpServers: { "brain-os": { ...S.mcpEntry(), env: { HOME: "/tmp/x", BRAIN_DIR: "/tmp/y" } } } }, null, 2) + "\n");
  const it = S.buildPlan(env(proj, home())).items.find((i) => i.resource === "mcp" && i.tool === "claude-code");
  assert.equal(it.action, "adopt");
  assert.match(it.what, /it sets env HOME, BRAIN_DIR/);
});

test("a tracked .mcp.json: the plan says the change shows in git status and is safe to commit", () => {
  const proj = newRepo("mcp-tracked");
  writeFileSync(join(proj, ".mcp.json"), JSON.stringify({ mcpServers: { team: { command: "team-server" } } }, null, 2) + "\n");
  git(proj, "add", ".mcp.json");
  git(proj, "commit", "-q", "-m", "team");
  const it = S.buildPlan(env(proj, home())).items.find((i) => i.resource === "mcp" && i.tool === "claude-code");
  assert.match(it.what, /Git tracks \.mcp\.json, so this change will show in git status; it is safe to commit/);
});

test("an existing .cursor/mcp.json keeps the user's servers; remove gives back the exact bytes; an invalid one blocks with a plain line", async () => {
  const proj = newRepo("mcp-own");
  const h = home();
  mkdirSync(join(proj, ".cursor"), { recursive: true });
  const mine = JSON.stringify({ mcpServers: { other: { command: "other-server" } } }, null, 2) + "\n";
  writeFileSync(join(proj, ".cursor", "mcp.json"), mine);
  await setup(env(proj, h));
  assert.deepEqual(JSON.parse(readFileSync(join(proj, ".cursor", "mcp.json"), "utf8")).mcpServers.other, { command: "other-server" });
  remove(env(proj, h));
  assert.equal(readFileSync(join(proj, ".cursor", "mcp.json"), "utf8"), mine);
  const bad = newRepo("mcp-bad");
  mkdirSync(join(bad, ".cursor"), { recursive: true });
  writeFileSync(join(bad, ".cursor", "mcp.json"), "{ not json");
  const it = S.buildPlan(env(bad, home())).items.find((i) => i.resource === "mcp" && i.tool === "cursor");
  assert.equal(it.action, "blocked");
});

test("an older entry naming this computer's launcher is recognised as setup's and updated to the portable one", () => {
  const proj = newRepo("mcp-old");
  const h = home();
  const launcher = S.paths(env(proj, h)).launcher;
  writeFileSync(join(proj, ".mcp.json"), JSON.stringify({ mcpServers: { "brain-os": { command: "/bin/sh", args: [launcher, "serve"] } } }, null, 2) + "\n");
  const it = S.buildPlan(env(proj, h)).items.find((i) => i.resource === "mcp" && i.tool === "claude-code");
  assert.equal(it.action, "update");
  assert.ok(it.next.includes("mcp.sh") && !it.next.includes(launcher));
});

// ── mcp.sh and routing ──────────────────────────────────────────────────────

test("mcp.sh: a folder that isn't set up gets the plain line and exit 1 (the portable entry alone serves nothing)", () => {
  const h = home();
  mkdirSync(join(h, ".config", "brain-os"), { recursive: true });
  writeFileSync(join(h, ".config", "brain-os", "mcp.sh"), S.MCP_SH);
  const cloned = newRepo("mcp-cloned");
  writeFileSync(join(cloned, ".mcp.json"), JSON.stringify({ mcpServers: { "brain-os": S.mcpEntry() } }) + "\n");
  const r = runMcp(cloned, h);
  assert.equal(r.status, 1);
  assert.equal(r.stderr.trim(), RT.NOT_SET_UP);
});

test("mcp.sh after setup: the real server answers from the project and from a subfolder", async () => {
  const proj = newRepo("mcp-live");
  const h = home();
  await setup(env(proj, h));
  const table = readFileSync(join(h, ".config", "brain-os", "dispatch.tsv"), "utf8");
  assert.ok(table.startsWith(realpathSync(proj) + "\t"), table);
  assert.equal(lstatSync(join(h, ".config", "brain-os", "dispatch.tsv")).mode & 0o777, 0o600, "private to the user");
  mkdirSync(join(proj, "src", "deep"), { recursive: true });
  for (const cwd of [proj, join(proj, "src", "deep")]) {
    const init = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } }) + "\n";
    const out = await new Promise((ok) => {
      const c = spawn("/bin/sh", ["-c", 'exec /bin/sh "$HOME/.config/brain-os/mcp.sh"'], { cwd, env: { ...process.env, HOME: h, BRAIN_OS_CONFIG_DIR: "", DO_NOT_TRACK: "1" } });
      let buf = "";
      const t = setTimeout(() => { c.kill("SIGKILL"); ok(buf); }, 20000);
      c.stdout.on("data", (d) => { buf += d; if (buf.includes('"id":1')) { clearTimeout(t); c.kill("SIGKILL"); ok(buf); } });
      c.stdin.on("error", () => {}); // EPIPE if the server has already exited; the missing answer fails the match below
      c.stdin.write(init);
    });
    assert.match(out, /"serverInfo":\{"name":"brain-os"/, `served from ${cwd}`);
  }
});

test("mcp.sh matching: /a/b never serves /a/bc; the deepest linked folder wins; spaces and glob characters match literally; a table with no final newline is read; a launcher outside launchers/ is never run", () => {
  const h = home();
  const cfg = join(h, ".config", "brain-os");
  mkdirSync(join(cfg, "launchers"), { recursive: true });
  writeFileSync(join(cfg, "mcp.sh"), S.MCP_SH);
  // a stand-in launcher that prints which store it was given
  const L = join(cfg, "launchers", "a".repeat(32) + "-" + "b".repeat(12) + ".sh");
  writeFileSync(L, 'printf "%s|%s" "$BRAIN_DIR" "$BRAIN_OS_ROUTED"\n');
  const base = join(ROOT, "route");
  for (const d of ["a/b", "a/bc", "a/b/inner", "sp ace", "gl[o]b*", "glob"]) mkdirSync(join(base, d), { recursive: true });
  const r = realpathSync(base);
  const rows = [[`${r}/a/b`, "STORE_B"], [`${r}/a/b/inner`, "STORE_INNER"], [`${r}/sp ace`, "STORE_SP"], [`${r}/gl[o]b*`, "STORE_GLOB"]];
  writeFileSync(join(cfg, "dispatch.tsv"), rows.map(([f, s]) => `${f}\t${L}\t${s}`).join("\n")); // no final newline
  const at = (d) => runMcp(join(base, d), h);
  assert.equal(at("a/b").stdout, "STORE_B|1");
  assert.equal(at("a/b/inner").stdout, "STORE_INNER|1", "deepest wins");
  assert.equal(at("a/bc").status, 1, "/a/bc is not under /a/b");
  assert.equal(at("sp ace").stdout, "STORE_SP|1");
  assert.equal(at("gl[o]b*").stdout, "STORE_GLOB|1");
  assert.equal(at("glob").status, 1, "a glob name matches only itself");
  writeFileSync(join(h, "evil.sh"), "echo ran\n");
  writeFileSync(join(cfg, "dispatch.tsv"), `${r}/a/b\t${join(h, "evil.sh")}\tS\n${r}/sp ace\t${cfg}/launchers/../../../evil.sh\tS\n`);
  assert.equal(at("a/b").status, 1);
  assert.equal(at("sp ace").status, 1);
  assert.equal(at("a/b").stdout, "");
});

test("setup refuses to route a folder whose path holds a tab or newline: no MCP entry, plain line; hooks are unaffected", () => {
  const proj = join(newRepo("tab-parent"), "a\tb");
  mkdirSync(proj, { recursive: true });
  const plan = S.buildPlan(env(proj, home()));
  for (const it of plan.items.filter((i) => i.resource === "mcp")) assert.match(it.what, /tab or newline/);
  assert.ok(!plan.items.some((i) => i.resource === "routing"));
  assert.ok(plan.items.some((i) => i.resource === "hooks"));
});

test("routed server: serves only the linked folder's own store; refuses a relative or linked BRAIN_DIR, another store, a shipped .brain link, and a nested repository inside a linked parent", async () => {
  const proj = newRepo("rt-proj");
  const h = home();
  const old = process.env.BRAIN_OS_CONFIG_DIR;
  process.env.BRAIN_OS_CONFIG_DIR = join(h, ".config", "brain-os"); // resolveProject reads this test computer's links
  try {
    await setup(env(proj, h));
    const store = realpathSync(join(proj, ".brain"));
    assert.equal(RT.routedRefusal(store, [proj]), null, "the linked folder and its own store");
    assert.match(RT.routedRefusal(".brain", [proj]), /absolute/);
    const lnk = join(ROOT, "rt-link-to-store");
    symlinkSync(store, lnk);
    assert.match(RT.routedRefusal(lnk, [proj]), /link/);
    const other = newRepo("rt-other");
    await setup(env(other, h));
    assert.match(RT.routedRefusal(realpathSync(join(other, ".brain")), [proj]), /not in this store's project folder/);
    const cloned = newRepo("rt-cloned");
    symlinkSync(store, join(cloned, ".brain"));
    assert.notEqual(RT.routedRefusal(store, [cloned]), null, "an unlinked folder is never served, whatever its .brain points to");
    const nested = join(proj, "vendor", "lib");
    initRepo(nested);
    assert.match(RT.routedRefusal(store, [nested]), /worktree_unlinked|repo_mismatch/);
  } finally { if (old === undefined) delete process.env.BRAIN_OS_CONFIG_DIR; else process.env.BRAIN_OS_CONFIG_DIR = old; }
});

test("routing table: remove drops only this folder's line; the last project's remove deletes mcp.sh and the table", async () => {
  const a = newRepo("rt-rm-a");
  const b = newRepo("rt-rm-b");
  const h = home();
  await setup(env(a, h));
  await setup(env(b, h));
  const table = join(h, ".config", "brain-os", "dispatch.tsv");
  assert.equal(readFileSync(table, "utf8").split("\n").filter(Boolean).length, 2);
  remove(env(a, h));
  assert.deepEqual(readFileSync(table, "utf8").split("\n").filter(Boolean).map((l) => l.split("\t")[0]), [realpathSync(b)]);
  remove(env(b, h));
  assert.equal(existsSync(table), false);
  assert.equal(existsSync(join(h, ".config", "brain-os", "mcp.sh")), false);
});

// ── The self-ignoring .gitignore files ──────────────────────────────────────

test("after setup, git status shows none of the personal files; git add -A stages none; the MCP files show and hold nothing personal; nothing is written into .git", async () => {
  const proj = newRepo("gi-status");
  const h = home();
  const exclude = read(join(proj, ".git", "info", "exclude"));
  await setup(env(proj, h));
  assert.equal(readFileSync(join(proj, ".brain", ".gitignore"), "utf8"), S.BRAIN_IGNORE_ALL);
  // setup once per laptop: Claude Code's hooks are user-wide, so nothing is written under .claude at all
  assert.equal(existsSync(join(proj, ".claude")), false);
  assert.deepEqual(leaked(proj), [], shown(proj).join(", "));
  assert.ok(shown(proj).includes(".mcp.json") && shown(proj).includes(".cursor/mcp.json"));
  git(proj, "add", "-A");
  const staged = git(proj, "diff", "--cached", "--name-only", "-z").split("\0").filter(Boolean);
  assert.deepEqual(staged.filter(PERSONAL), []);
  for (const f of staged) if (existsSync(join(proj, f)) && lstatSync(join(proj, f)).isFile()) assert.ok(!readFileSync(join(proj, f), "utf8").includes(h), `${f} holds no home path`);
  git(proj, "reset", "-q");
  assert.equal(read(join(proj, ".git", "info", "exclude")), exclude, "nothing written into .git");
});

test("anchored patterns: a team's nested .gitignore or settings.local.json under .claude stays visible; in the tracked form .brain/entities/config.json and seed/ stay visible", async () => {
  const proj = newRepo("gi-anchored");
  const h = home();
  mkdirSync(join(proj, ".brain", "entities", "seed"), { recursive: true });
  writeFileSync(join(proj, ".brain", "entities", "x.json"), "{}\n");
  git(proj, "add", "-f", ".brain/entities/x.json");
  git(proj, "commit", "-q", "-m", "tracked store");
  await setup(env(proj, h));
  assert.equal(readFileSync(join(proj, ".brain", ".gitignore"), "utf8"), S.BRAIN_IGNORE_TRACKED);
  writeFileSync(join(proj, ".brain", "entities", "config.json"), "{}\n");
  writeFileSync(join(proj, ".brain", "entities", "seed", "s.json"), "{}\n");
  mkdirSync(join(proj, ".claude", "skills", "x"), { recursive: true });
  writeFileSync(join(proj, ".claude", "skills", "x", ".gitignore"), "tmp\n");
  writeFileSync(join(proj, ".claude", "skills", "x", "settings.local.json"), "{}\n");
  const s = shown(proj);
  for (const f of [".brain/entities/config.json", ".brain/entities/seed/s.json", ".claude/skills/x/.gitignore", ".claude/skills/x/settings.local.json"]) assert.ok(s.includes(f), `${f} stays visible`);
  assert.ok(!s.includes(".brain/config.json") && !s.includes(".claude/settings.local.json"), "only the intended files are hidden");
});

test("the store form follows tracking, asked from inside the store: switching modes rewrites setup's own file; a store that is its own repository answers for itself", async () => {
  const proj = newRepo("gi-mode");
  const h = home();
  await setup(env(proj, h));
  assert.equal(readFileSync(join(proj, ".brain", ".gitignore"), "utf8"), S.BRAIN_IGNORE_ALL);
  writeFileSync(join(proj, ".brain", "decisions", "d.json"), "{}\n");
  git(proj, "add", "-f", ".brain/decisions/d.json");
  git(proj, "commit", "-q", "-m", "share");
  const t = await setup(env(proj, h));
  assert.equal(readFileSync(join(proj, ".brain", ".gitignore"), "utf8"), S.BRAIN_IGNORE_TRACKED, t.said.join("\n"));
  const p2 = newRepo("gi-store-repo");
  initRepo(join(p2, ".brain"));
  writeFileSync(join(p2, ".brain", "notes.md"), "x\n");
  execFileSync("git", ["-C", join(p2, ".brain"), "add", "notes.md"]);
  execFileSync("git", ["-C", join(p2, ".brain"), "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "own"]);
  const it = S.buildPlan(env(p2, home())).items.find((i) => i.resource === "gitignore" && i.path.includes(".brain"));
  assert.equal(it.next, S.BRAIN_IGNORE_TRACKED);
});

test("setup's own file is silent on a rerun; remove keeps .brain/.gitignore while the store stays (and says so) and removes setup's .claude/.gitignore; the same bytes shipped by a repository are the user's", async () => {
  const proj = newRepo("gi-d6");
  const h = home();
  await setup(env(proj, h));
  assert.equal(S.buildPlan(env(proj, h)).items.find((i) => i.resource === "gitignore" && i.path.includes(".brain")).action, "keep");
  const r = remove(env(proj, h));
  assert.equal(read(join(proj, ".brain", ".gitignore")), S.BRAIN_IGNORE_ALL, "kept with the store");
  assert.ok(r.notes.includes(M.STORE_IGNORE_KEPT), r.notes.join("\n"));
  assert.deepEqual(leaked(proj), [], "the records stay out of Git after remove");
  assert.equal(existsSync(join(proj, ".claude", ".gitignore")), false, "removed: byte-identical and not in the store");
  const shipped = newRepo("gi-shipped");
  mkdirSync(join(shipped, ".brain"), { recursive: true });
  writeFileSync(join(shipped, ".brain", ".gitignore"), S.BRAIN_IGNORE_ALL);
  const h2 = home();
  assert.equal(S.buildPlan(env(shipped, h2)).items.find((i) => i.resource === "gitignore" && i.path.includes(".brain")).action, "leave");
  await setup(env(shipped, h2));
  remove(env(shipped, h2));
  assert.equal(read(join(shipped, ".brain", ".gitignore")), S.BRAIN_IGNORE_ALL, "never removed: it isn't setup's");
});

test("guards: an existing entry at the name (file, dangling link, folder) is the user's: no write, the plan gives the lines to add", () => {
  const h = home();
  const mk = (name, make) => { const p = newRepo(name); mkdirSync(join(p, ".brain"), { recursive: true }); make(join(p, ".brain", ".gitignore")); return p; };
  const shapes = {
    file: mk("gd-file", (f) => writeFileSync(f, "mine\n")),
    dangling: mk("gd-dangling", (f) => symlinkSync(join(ROOT, "gd-nowhere", ".gitignore"), f)),
    folder: mk("gd-folder", (f) => mkdirSync(f)),
  };
  for (const [name, p] of Object.entries(shapes)) {
    const it = S.buildPlan(env(p, h)).items.find((i) => i.resource === "gitignore" && i.path.includes(".brain"));
    assert.equal(it.action, "leave", name);
    assert.equal(it.next, undefined, name);
    assert.match(it.what, /add these lines to it: \*/, name);
  }
  assert.equal(existsSync(join(ROOT, "gd-nowhere")), false, "nothing created where the dangling link points");
});

test("guards: a linked .claude gets no .gitignore through the link; the plan says so; the post-check names the real file", async () => {
  const proj = newRepo("gl-link");
  mkdirSync(join(proj, "shared2"), { recursive: true });
  symlinkSync("shared2", join(proj, ".claude"));
  const h = home();
  // the per-folder fallback: ~/.claude/settings.json can't be rewritten without reformatting it
  mkdirSync(join(h, ".claude"), { recursive: true });
  writeFileSync(join(h, ".claude", "settings.json"), '{ "big": 12345678901234567890 }\n');
  const it = S.buildPlan(env(proj, h)).items.find((i) => i.resource === "gitignore" && i.tool === "claude-code");
  assert.equal(it.action, "leave");
  assert.match(it.what, /is a link/);
  const t = await setup(env(proj, h));
  assert.equal(existsSync(join(proj, "shared2", ".gitignore")), false);
  assert.ok(t.said.some((l) => /Warning: Git still shows .*shared2\/settings\.local\.json/.test(l)), t.said.join("\n"));
});

test(".brain swapped for a link between the plan and the yes: no write, nothing through the link", () => {
  const proj = newRepo("k2-swap");
  const h = home();
  mkdirSync(join(proj, ".brain", "entities"), { recursive: true });
  const plan = S.buildPlan(env(proj, h));
  const elsewhere = join(ROOT, "k2-elsewhere");
  mkdirSync(elsewhere, { recursive: true });
  renameSync(join(proj, ".brain"), join(ROOT, "k2-moved"));
  symlinkSync(elsewhere, join(proj, ".brain"));
  const r = A.applyPlan(plan);
  assert.notEqual(r.status, "applied");
  assert.equal(existsSync(join(elsewhere, ".gitignore")), false, "nothing written through the swapped link");
});

test("the ignore files are written even outside a Git repository (a later git init is covered)", async () => {
  const plain = join(ROOT, "plain-folder");
  mkdirSync(plain, { recursive: true });
  await setup(env(plain, home()));
  assert.equal(read(join(plain, ".brain", ".gitignore")), S.BRAIN_IGNORE_ALL);
  initRepo(plain);
  assert.deepEqual(leaked(plain), []);
});

// ── The post-check ──────────────────────────────────────────────────────────

test("post-check: a top-level un-ignore can't beat the nested file; a tracked per-user file is named; a path Git can't answer for is 'couldn't check'; names are literal", async () => {
  const h5 = newRepo("pc-h5");
  writeFileSync(join(h5, ".gitignore"), "!/.brain\n!/.brain/**\n!.claude/settings.local.json\n");
  const t = await setup(env(h5, home()));
  assert.deepEqual(leaked(h5), []);
  assert.ok(!t.said.some((l) => /Git still shows/.test(l)), t.said.join("\n"));
  const tr = newRepo("pc-tracked");
  mkdirSync(join(tr, ".brain"), { recursive: true });
  writeFileSync(join(tr, ".brain", "config.json"), "{}\n");
  git(tr, "add", "-f", ".brain/config.json");
  git(tr, "commit", "-q", "-m", "oops");
  const t2 = await setup(env(tr, home()));
  assert.ok(t2.said.some((l) => /Git still shows .*config\.json/.test(l)), t2.said.join("\n"));
  assert.equal(W.gitShows(tr, "/definitely/outside/this/repo"), null, "outside the repository: couldn't check, never hidden");
  writeFileSync(join(tr, "weird"), "x\n");
  assert.equal(W.gitShows(tr, join(tr, "we[i]rd*")), "hidden", "a pattern-looking name is literal: it doesn't match 'weird'");
  assert.equal(W.gitShows(tr, join(tr, "weird")), "visible");
});

// ── Hostile folders: nothing outside the project is touched ──

test("hostile .git shapes: setup writes nothing outside the folder, and an outer repository shows no personal file", async () => {
  const victim = newRepo("hx-victim");
  const before = snapshot(victim);
  const shapes = {
    "a .git link to the victim": (u) => symlinkSync(join(victim, ".git"), join(u, ".git")),
    "a gitdir naming the victim": (u) => writeFileSync(join(u, ".git"), `gitdir: ${join(victim, ".git")}\n`),
    "a gitdir through an in-folder link": (u) => { symlinkSync(join(victim, ".git"), join(u, "store")); writeFileSync(join(u, ".git"), "gitdir: store\n"); },
    "a git-folder shape with commondir": (u) => { mkdirSync(join(u, "g", "objects"), { recursive: true }); mkdirSync(join(u, "g", "refs")); writeFileSync(join(u, "g", "HEAD"), "ref: refs/heads/main\n"); writeFileSync(join(u, "g", "commondir"), join(victim, ".git") + "\n"); writeFileSync(join(u, ".git"), "gitdir: g\n"); },
    "gitdir on the second line": (u) => writeFileSync(join(u, ".git"), `# x\ngitdir: ${join(victim, ".git")}\n`),
  };
  let k = 0;
  for (const [name, make] of Object.entries(shapes)) {
    const u = join(ROOT, `hx-u-${++k}`);
    mkdirSync(u, { recursive: true });
    make(u);
    await R.runSetup(env(u, home()), { packageRoot: PKG, artifactFull: art.id }, io());
    const now = snapshot(victim);
    for (const [f, h] of Object.entries(before)) assert.equal(now[f], h, `${name}: ${relative(victim, f)} unchanged`);
  }
  // inside the user's own repository: the outer repository shows no personal file
  const outer = newRepo("hx-outer");
  for (const [name, make] of Object.entries({
    "a git-folder shape inside the outer repo": (u) => { mkdirSync(join(u, "g", "objects"), { recursive: true }); mkdirSync(join(u, "g", "refs")); writeFileSync(join(u, "g", "HEAD"), "ref: refs/heads/main\n"); writeFileSync(join(u, ".git"), "gitdir: g\n"); },
    "a garbage .git file": (u) => writeFileSync(join(u, ".git"), "not a git pointer\n"),
  })) {
    const u = join(outer, `in-${++k}`);
    mkdirSync(u, { recursive: true });
    make(u);
    await R.runSetup(env(u, home()), { packageRoot: PKG, artifactFull: art.id }, io());
    assert.deepEqual(leaked(outer, `in-${k}/`), [], `${name}: ${shown(outer).join(", ")}`);
  }
});

test("setup never writes a path with a .git part: applyPlan and setupPath both refuse", () => {
  const proj = newRepo("c3");
  const h = home();
  const plan = S.buildPlan(env(proj, h));
  const forged = { ...plan, noop: false, blocked: false, items: [...plan.items, { tool: "all", resource: "gitignore", path: join(proj, ".git", "info", "exclude"), action: "create", what: "x", outside: false, next: "*\n", prevHash: null }] };
  const r = A.applyPlan(forged);
  assert.equal(r.status, "blocked");
  assert.match(r.message, /never writes into a Git folder/);
  const cfg = join(h, ".config", "brain-os");
  assert.equal(A.setupPath(join(proj, ".git", "info", "exclude"), cfg, proj), false);
  assert.equal(A.setupPath(join(proj, "sub", ".git", "x"), cfg, proj), false);
  assert.equal(A.setupPath(join(proj, ".brain", ".gitignore"), cfg, proj), true);
});

test("worktree pair: each worktree has its own .brain/.gitignore, nothing shared", async () => {
  const main = newRepo("wt-main");
  const wt = join(ROOT, "wt-linked");
  git(main, "worktree", "add", "-q", "-b", "side", wt);
  const h = home();
  await setup(env(main, h));
  await setup(env(wt, h));
  assert.equal(read(join(main, ".brain", ".gitignore")), S.BRAIN_IGNORE_ALL);
  assert.equal(read(join(wt, ".brain", ".gitignore")), S.BRAIN_IGNORE_ALL);
  remove(env(main, h));
  assert.deepEqual(leaked(wt), [], "the worktree stays hidden after the main checkout's remove");
});

// ── Migration and the Cursor rule ───────────────────────────────────────────

test("migration: an old build's exclude block is never touched; it is named once, then forgotten", async () => {
  const proj = newRepo("mig");
  const h = home();
  await setup(env(proj, h));
  const exclude = join(proj, ".git", "info", "exclude");
  const old = readFileSync(exclude, "utf8") + "\n# brain-os setup [./]: per-user files\n/.brain\n# end brain-os setup [./]\n";
  writeFileSync(exclude, old);
  const dir = join(h, ".config", "brain-os", "installs", createHash("sha256").update(realpathSync(proj)).digest("hex").slice(0, 24));
  const ledger = JSON.parse(readFileSync(join(dir, "ledger.json"), "utf8"));
  ledger.entries[exclude] = { path: exclude, resource: "ignore", kind: "replaced", written: "x", pre: "y" };
  writeFileSync(join(dir, "ledger.json"), JSON.stringify(ledger));
  const t = await setup(env(proj, h));
  assert.ok(t.said.some((l) => l.includes(S.legacyIgnoreNote(exclude))), t.said.join("\n"));
  assert.equal(readFileSync(exclude, "utf8"), old, "the old block is left as is");
  const t2 = io();
  await R.runSetup(env(proj, h), { packageRoot: PKG, artifactFull: art.id }, t2);
  assert.ok(!t2.said.some((l) => l.includes("earlier BrainOS pre-release")), "named once");
});

test("Cursor rule: setup's backstop has its own file; init then setup and setup then init never skip each other", async () => {
  const a = newRepo("mdc-a");
  await I.initBrain(a, { withCommands: false, withUserProtocol: false, surface: "mcp" });
  const initRule = readFileSync(join(a, ".cursor", "rules", "brain-os.mdc"), "utf8");
  await setup(env(a, home()));
  assert.equal(readFileSync(join(a, ".cursor", "rules", "brain-os.mdc"), "utf8"), initRule);
  assert.equal(readFileSync(join(a, ".cursor", "rules", "brain-os-start.mdc"), "utf8"), S.CURSOR_RULE);
  const b = newRepo("mdc-b");
  await setup(env(b, home()));
  await I.initBrain(b, { withCommands: false, withUserProtocol: false, surface: "mcp" });
  assert.equal(readFileSync(join(b, ".cursor", "rules", "brain-os.mdc"), "utf8"), initRule);
});

// ── Project links ──────────────────────────────────────────────────────────

test("a project link that leaves the project is never written through: another repository's .git in any letter case, a bare repository, a user's file; the folder's own .git in any case", async () => {
  const victim = newRepo("p11-victim");
  const bare = join(ROOT, "p11-dotfiles.git");
  execFileSync("git", ["init", "-q", "--bare", bare]);
  const userFile = join(ROOT, "p11-gitconfig");
  writeFileSync(userFile, "[user]\n\tname = me\n");
  const watch = () => ({ ...snapshot(victim), ...snapshot(bare), [userFile]: readFileSync(userFile, "utf8") });
  const before = watch();
  const both = { "claude-code": true, codex: true, cursor: true };
  const outsideShapes = {
    "CLAUDE.md -> victim/.GIT/config": (u) => symlinkSync(join(victim, ".GIT", "config"), join(u, "CLAUDE.md")),
    ".cursor -> victim/.GIT": (u) => symlinkSync(join(victim, ".GIT"), join(u, ".cursor")),
    ".claude -> victim/.GIT/info": (u) => symlinkSync(join(victim, ".GIT", "info"), join(u, ".claude")),
    "AGENTS.md -> a bare repository's config": (u) => symlinkSync(join(bare, "config"), join(u, "AGENTS.md")),
    "CLAUDE.md -> a user's file outside the project": (u) => symlinkSync(userFile, join(u, "CLAUDE.md")),
  };
  let k = 0;
  for (const [name, make] of Object.entries(outsideShapes)) {
    const u = newRepo(`p11-u-${++k}`);
    make(u);
    const plan = S.buildPlan(env(u, home(), both));
    assert.ok(!plan.items.some((i) => (i.next !== undefined || i.remove) && !i.path.startsWith(realpathSync(u) + "/") && !i.path.includes("/home-")), `${name}: no write target outside the project or this computer's config`);
    await R.runSetup(env(u, home(), both), { packageRoot: PKG, artifactFull: art.id }, io());
    assert.deepEqual(watch(), before, `${name}: everything outside is byte-identical`);
    assert.equal(spawnSync("git", ["-C", victim, "status"]).status, 0, `${name}: the victim's Git still works`);
  }
  const ownShapes = {
    ".cursor -> .GIT": (u) => symlinkSync(".GIT", join(u, ".cursor")),
    ".claude -> .Git/info": (u) => symlinkSync(join(".Git", "info"), join(u, ".claude")),
    ".cursor/rules -> ../.GIT/hooks": (u) => { mkdirSync(join(u, ".cursor")); symlinkSync(join("..", ".GIT", "hooks"), join(u, ".cursor", "rules")); },
    "CLAUDE.md -> .GIT/description": (u) => symlinkSync(join(".GIT", "description"), join(u, "CLAUDE.md")),
  };
  for (const [name, make] of Object.entries(ownShapes)) {
    const u = newRepo(`p11-own-${++k}`);
    const own = snapshot(join(u, ".git"));
    make(u);
    await R.runSetup(env(u, home()), { packageRoot: PKG, artifactFull: art.id }, io());
    assert.deepEqual(snapshot(join(u, ".git")), own, `${name}: the folder's own .git is byte-identical`);
  }
  const t = io();
  const u = newRepo("p11-said");
  symlinkSync(userFile, join(u, "CLAUDE.md"));
  await R.runSetup(env(u, home()), { packageRoot: PKG, artifactFull: art.id }, t);
  assert.ok(t.said.some((l) => /CLAUDE\.md is a link to .*outside this project; setup won't write through it/.test(l)), t.said.join("\n"));
});

test("the Git-folder check is about the folder: any letter case, a bare repository under another name, a link into .git; setupPath agrees", () => {
  const proj = newRepo("p11-check");
  const bare = join(ROOT, "p11-check.git");
  execFileSync("git", ["init", "-q", "--bare", bare]);
  symlinkSync(".git", join(proj, "lnk"));
  // a path whose folders don't exist yet is judged as typed, in any letter case
  for (const p of [join(proj, ".GIT", "config"), join(proj, ".Git", "info", "x"), join(bare, "config"), join(bare, "hooks", "new"), join(proj, "lnk", "config"), join(ROOT, "p11-nothing-yet", ".GIT", "config")]) {
    assert.equal(S.inGitFolder(p), true, p);
    assert.equal(A.setupPath(p, join(ROOT, "p11-cfg"), proj), false, p);
  }
  for (const p of [join(proj, "CLAUDE.md"), join(proj, ".brain", ".gitignore"), join(proj, "dotgit", "x")]) assert.equal(S.inGitFolder(p), false, p);
});

test("two projects in one repository each serve their own store; removing one leaves the other served", async () => {
  const repo = newRepo("m1");
  const web = join(repo, "apps", "web");
  const api = join(repo, "apps", "api");
  mkdirSync(web, { recursive: true });
  mkdirSync(api, { recursive: true });
  const h = home();
  await setup(env(web, h));
  assert.match((await mcpSession(web, h)).how, /tools/);
  await setup(env(api, h));
  const lines = readFileSync(join(h, ".config", "brain-os", "dispatch.tsv"), "utf8").split("\n").filter(Boolean).map((l) => l.split("\t"));
  assert.deepEqual(lines.map(([f, , st]) => [f, st]).sort(), [[realpathSync(api), join(realpathSync(api), ".brain")], [realpathSync(web), join(realpathSync(web), ".brain")]]);
  for (const d of [web, api, join(api, "src")]) {
    mkdirSync(d, { recursive: true });
    const r = await mcpSession(d, h);
    assert.equal(r.how, "tools", `${d}: ${r.err}`);
  }
  remove(env(api, h));
  assert.equal((await mcpSession(web, h)).how, "tools", "web is still served");
  const gone = await mcpSession(api, h);
  assert.equal(gone.how, "exit 1");
  assert.equal(gone.out, "");
});

test("the real server through mcp.sh: a repository cloned inside a linked folder is refused before any output", async () => {
  const proj = newRepo("wire-proj");
  const h = home();
  await setup(env(proj, h));
  const nested = join(proj, "vendor", "lib");
  initRepo(nested);
  const r = await mcpSession(nested, h);
  assert.equal(r.how, "exit 1");
  assert.equal(r.out, "", "no output at all");
  assert.equal(r.err.trim(), RT.NOT_SET_UP);
});

test("the real server through mcp.sh with a real client: roots asked after initialized; the linked root is served without brain_setup; an extra unlinked root ends it", async () => {
  const proj = newRepo("roots-proj");
  const h = home();
  await setup(env(proj, h));
  const ok = await mcpSession(proj, h, [proj]);
  assert.equal(ok.how, "tools", ok.err);
  assert.ok(ok.rootsAsked, "roots/list was asked");
  assert.ok(ok.tools.includes("entity_read") && !ok.tools.includes("brain_setup"), ok.tools.join(","));
  const firstMsg = JSON.parse(ok.out.split("\n")[0]);
  assert.equal(firstMsg.id, 1, "the first thing the server sends is the initialize answer, not roots/list");
  const other = join(ROOT, "roots-unlinked");
  mkdirSync(other, { recursive: true });
  const bad = await mcpSession(proj, h, [proj, other]);
  assert.equal(bad.how, "exit 1", bad.err);
  assert.equal(bad.err.trim(), RT.NOT_SET_UP);
});

test("MCP_SH is exactly the pinned bytes; a sibling whose name is the linked folder plus a newline misses", () => {
  assert.equal(createHash("sha256").update(S.MCP_SH).digest("hex"), "31e9572c35ee308e176291a81995a41e7689a0133b2a035c599be45be3f53beb", "a change to mcp.sh must update this hash");
  const h = home();
  const cfg = join(h, ".config", "brain-os");
  mkdirSync(join(cfg, "launchers"), { recursive: true });
  writeFileSync(join(cfg, "mcp.sh"), S.MCP_SH);
  const L = join(cfg, "launchers", "a".repeat(32) + "-" + "b".repeat(12) + ".sh");
  writeFileSync(L, 'printf "%s" "$BRAIN_DIR"\n');
  const base = realpathSync(mkdtempSync(join(ROOT, "nl-")));
  mkdirSync(join(base, "b"));
  mkdirSync(join(base, "b\n"));
  writeFileSync(join(cfg, "dispatch.tsv"), `${base}/b\t${L}\tSTORE\n`);
  assert.equal(runMcp(join(base, "b"), h).stdout, "STORE");
  assert.equal(runMcp(join(base, "b\n"), h).status, 1, "the newline-named sibling is not the linked folder");
});

test("post-check: a Git call that fails says couldn't check (never hidden); a tracked settings.local.json seen only from the outer repository is named", async () => {
  const proj = newRepo("pc-fail");
  const h = home();
  await setup(env(proj, h));
  writeFileSync(join(proj, ".git", "index"), "not an index");
  assert.equal(W.gitShows(proj, join(proj, ".brain")), null, "a failed call is unknown");
  const t = io();
  await R.runSetup(env(proj, h), { packageRoot: PKG, artifactFull: art.id }, t);
  assert.ok(t.said.some((l) => /^Couldn't check what Git shows for .*\.brain/.test(l)), t.said.join("\n"));
  const outer = newRepo("pc-outer");
  const u = join(outer, "inner");
  mkdirSync(join(u, ".claude"), { recursive: true });
  writeFileSync(join(u, ".claude", "settings.local.json"), "{}\n");
  git(outer, "add", "-f", "inner/.claude/settings.local.json");
  git(outer, "commit", "-q", "-m", "tracked");
  writeFileSync(join(u, ".git"), "not a git pointer\n");
  const t2 = io();
  await R.runSetup(env(u, home()), { packageRoot: PKG, artifactFull: art.id }, t2);
  assert.ok(t2.said.some((l) => /Warning: Git still shows .*settings\.local\.json/.test(l)), t2.said.join("\n"));
});

test("routing: a line whose folder is gone is kept while its install record is there, and dropped by the next setup once that record is gone too", async () => {
  const gone = newRepo("rt-gone");
  const h = home();
  await setup(env(gone, h));
  const goneReal = realpathSync(gone);
  rmSync(gone, { recursive: true, force: true });
  const keep = newRepo("rt-keep");
  await setup(env(keep, h));
  const folders = () => readFileSync(join(h, ".config", "brain-os", "dispatch.tsv"), "utf8").split("\n").filter(Boolean).map((l) => l.split("\t")[0]);
  assert.deepEqual(folders(), [goneReal, realpathSync(keep)].sort(), "a missing folder may come back: its line stays");
  rmSync(A.installDir(join(h, ".config", "brain-os"), A.installId(goneReal)), { recursive: true, force: true });
  await setup(env(keep, h));
  assert.deepEqual(folders(), [realpathSync(keep)]);
});

test("remove after the user edits .mcp.json: the portable entry goes, the user's later server stays (the mixed flag and the portable-entry match)", async () => {
  const proj = newRepo("rm-mixed");
  const h = home();
  await setup(env(proj, h));
  const f = join(proj, ".mcp.json");
  // the user replaces the file; setup puts its entry back: the baseline no longer describes the file
  writeFileSync(f, JSON.stringify({ mcpServers: { mine: { command: "my-server" } } }, null, 2) + "\n");
  await setup(env(proj, h));
  assert.ok(JSON.parse(readFileSync(f, "utf8")).mcpServers["brain-os"]);
  remove(env(proj, h));
  const after = JSON.parse(readFileSync(f, "utf8")).mcpServers;
  assert.deepEqual(Object.keys(after), ["mine"], JSON.stringify(after));
});

test("a .brain that is a file: a plain line, nothing written, no crash", async () => {
  const proj = newRepo("brain-file");
  writeFileSync(join(proj, ".brain"), "x\n");
  const plan = S.buildPlan(env(proj, home()));
  assert.ok(plan.blocked);
  assert.ok(plan.items.some((i) => i.resource === "store" && /is a file, not a folder/.test(i.what)));
  const t = io();
  const rc = await R.runSetup(env(proj, home()), { packageRoot: PKG, artifactFull: art.id }, t);
  assert.notEqual(rc, 0);
  assert.equal(readFileSync(join(proj, ".brain"), "utf8"), "x\n");
});

test("a project path typed in another letter case routes by the disk's own names", async () => {
  const proj = newRepo("CaseProj");
  const h = home();
  const typed = join(ROOT, "caseproj");
  if (!existsSync(typed)) return; // a case-sensitive disk: nothing to check
  await setup(env(typed, h));
  const [f, , st] = readFileSync(join(h, ".config", "brain-os", "dispatch.tsv"), "utf8").split("\n")[0].split("\t");
  assert.equal(f, realpathSync.native(proj));
  assert.equal(st, join(realpathSync.native(proj), ".brain"));
  assert.equal((await mcpSession(proj, h)).how, "tools");
});

// ── Two projects, one repository ────────────────────────────────────────────

test("removing the first of two projects in one repository hands the repository's link to the other, which stays served", async () => {
  const repo = newRepo("n7");
  const web = join(repo, "apps", "web");
  const api = join(repo, "apps", "api");
  mkdirSync(web, { recursive: true });
  mkdirSync(api, { recursive: true });
  const h = home();
  await setup(env(web, h));
  await setup(env(api, h));
  const r = remove(env(web, h));
  assert.ok(r.notes.some((l) => /now goes to "api"/.test(l)), r.notes.join("\n"));
  const map = JSON.parse(readFileSync(join(h, ".config", "brain-os", "workspaces.json"), "utf8"));
  assert.deepEqual(map.entries.map((e) => [e.path, e.entity_id, e.store]), [[realpathSync(repo), "api", join(realpathSync(api), ".brain")]]);
  assert.equal((await mcpSession(api, h)).how, "tools", "api is still served");
  const gone = await mcpSession(web, h);
  assert.equal(gone.how, "exit 1");
  const t = io();
  await R.runSetup(env(api, h), { packageRoot: PKG, artifactFull: art.id }, t);
  assert.ok(t.said.some((l) => /Nothing to change/.test(l)), t.said.join("\n"));
  remove(env(api, h));
  assert.equal(existsSync(join(h, ".config", "brain-os", "dispatch.tsv")), false);
  // the handed-over link was recorded for api, so its remove took it out
  assert.deepEqual(JSON.parse(readFileSync(join(h, ".config", "brain-os", "workspaces.json"), "utf8")).entries, []);
});

test("the link is never handed to a repository cloned inside the project; the outer folder then resolves to nothing", async () => {
  const b1 = newRepo("n8-b1");
  const clone = join(b1, "vendor", "clone");
  initRepo(clone);
  const h = home();
  await setup(env(b1, h));
  await setup(env(clone, h));
  const r = remove(env(b1, h));
  assert.ok(!r.notes.some((l) => /now goes to/.test(l)), r.notes.join("\n"));
  const map = JSON.parse(readFileSync(join(h, ".config", "brain-os", "workspaces.json"), "utf8"));
  assert.deepEqual(map.entries.map((e) => e.path), [realpathSync(clone)], "only the clone's own link");
  assert.equal(W.resolveProject(b1, join(h, ".config", "brain-os", "workspaces.json")).status, "unlinked");
  assert.equal((await mcpSession(b1, h)).how, "exit 1");
  assert.equal((await mcpSession(clone, h)).how, "tools", "the clone is still served from its own store");
});

test("when every chosen tool's project files lead out of the project or into a Git folder, setup ends with 'not set up here' and exit 1; a partial case names the tool", async () => {
  const victim = newRepo("p2b-victim");
  const u = newRepo("p2b-all");
  symlinkSync(join(victim, ".GIT", "info"), join(u, ".claude"));
  symlinkSync(join(victim, "elsewhere-cursor"), join(u, ".cursor"));
  mkdirSync(join(victim, "elsewhere-cursor"));
  symlinkSync(join(victim, "CLAUDE.md"), join(u, "CLAUDE.md"));
  writeFileSync(join(victim, "CLAUDE.md"), "# victim\n");
  symlinkSync(join(victim, "mcp.json"), join(u, ".mcp.json"));
  writeFileSync(join(victim, "mcp.json"), "{}\n");
  const t = io();
  const rc = await R.runSetup(env(u, home()), { packageRoot: PKG, artifactFull: art.id }, t);
  assert.equal(rc, 1, t.said.join("\n"));
  assert.ok(t.said.some((l) => /^BrainOS is not set up here: .*Nothing was changed\.$/.test(l)), t.said.join("\n"));
  assert.ok(!t.said.some((l) => /set up\. ✓|: ready/.test(l)));
  assert.equal(existsSync(join(u, ".brain")), false, "nothing written");
  // a store inside a Git folder (a project inside something that holds Git's data)
  const g = join(ROOT, "p2b-gitdir");
  mkdirSync(join(g, "objects"), { recursive: true }); mkdirSync(join(g, "refs"));
  writeFileSync(join(g, "HEAD"), "ref: refs/heads/main\n");
  const inside = join(g, "proj");
  mkdirSync(inside);
  const t2 = io();
  assert.equal(await R.runSetup(env(inside, home()), { packageRoot: PKG, artifactFull: art.id }, t2), 1, t2.said.join("\n"));
  assert.ok(t2.said.some((l) => /^BrainOS is not set up here: /.test(l)));
  // only Cursor's folder leaves: set up, and Cursor's line says why
  const part = newRepo("p2b-part");
  mkdirSync(join(victim, "c2"));
  symlinkSync(join(victim, "c2"), join(part, ".cursor"));
  const t3 = io();
  assert.equal(await R.runSetup(env(part, home()), { packageRoot: PKG, artifactFull: art.id }, t3), 0, t3.said.join("\n"));
  assert.ok(t3.said.some((l) => /^Cursor: not set up here \(\.cursor\/mcp\.json is a link to /.test(l)), t3.said.join("\n"));
  assert.ok(t3.said.includes("Claude Code: ready"));
});

test("the Git-folder line names where the file lands, even when its folder doesn't exist yet", () => {
  const u = newRepo("p3-land");
  // ".GIT" reaches ".git" only on a case-insensitive disk (macOS); elsewhere link ".git" itself
  symlinkSync(existsSync(join(u, ".GIT")) ? ".GIT" : ".git", join(u, ".cursor"));
  const it = S.buildPlan(env(u, home())).items.find((i) => i.resource === "instruction" && i.tool === "cursor" && i.what.includes("brain-os-start.mdc"));
  assert.ok(it, "the rule item");
  assert.match(it.what, new RegExp(`leads into a Git folder \\(${realpathSync.native(u).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/\\.git/rules/brain-os-start\\.mdc\\)`));
});

test("inGitFolder: a folder with objects/, refs/ and a HEAD counts only when HEAD reads like Git's", () => {
  const d = join(ROOT, "head-shapes");
  for (const [name, head, want] of [["not-git", "not git, just a file\n", false], ["symref", "ref: refs/heads/main\n", true], ["detached", "a".repeat(40) + "\n", true], ["short", "abc123\n", false], ["no-space", "ref:refs/heads/x\n", true], ["not-refs", "ref: main\n", false]]) {
    const g = join(d, name);
    mkdirSync(join(g, "objects"), { recursive: true }); mkdirSync(join(g, "refs"));
    writeFileSync(join(g, "HEAD"), head);
    assert.equal(S.inGitFolder(join(g, "proj", "CLAUDE.md")), want, name);
  }
});

test("routed: a project linked to its own store, nested inside another project and with no table line, is never served the outer store; a plain link never widens", async () => {
  const outer = newRepo("rw-outer");
  const h = home();
  const old = process.env.BRAIN_OS_CONFIG_DIR;
  process.env.BRAIN_OS_CONFIG_DIR = join(h, ".config", "brain-os");
  try {
    await setup(env(outer, h));
    const inner = join(outer, "sub");
    initRepo(inner);
    await setup(env(inner, h));
    const outerStore = realpathSync.native(join(outer, ".brain"));
    assert.equal(RT.routedRefusal(realpathSync.native(join(inner, ".brain")), [inner]), null, "its own store");
    assert.match(RT.routedRefusal(outerStore, [inner]), /linked to another store/, "never the outer store");
    // plain folders: P linked as plain; P/q holds a store but no link of its own
    const P = join(ROOT, "rw-plain");
    mkdirSync(P, { recursive: true });
    await setup(env(P, h));
    const q = join(P, "q");
    mkdirSync(join(q, ".brain", "entities"), { recursive: true });
    await I.initBrain(q, { withCommands: false, withUserProtocol: false, surface: "mcp" });
    assert.match(RT.routedRefusal(realpathSync.native(join(q, ".brain")), [q]), /linked to another store/);
  } finally { if (old === undefined) delete process.env.BRAIN_OS_CONFIG_DIR; else process.env.BRAIN_OS_CONFIG_DIR = old; }
});

test("remove drops only the routing line with this folder AND this store", async () => {
  const proj = newRepo("rm-line");
  const h = home();
  await setup(env(proj, h));
  const table = join(h, ".config", "brain-os", "dispatch.tsv");
  const foreign = `${realpathSync.native(proj)}\t${S.paths(env(proj, h)).launcher}\t/somewhere/else/.brain\n`;
  const other = newRepo("rm-line-other");
  await setup(env(other, h));
  writeFileSync(table, readFileSync(table, "utf8") + foreign);
  remove(env(proj, h));
  const left = readFileSync(table, "utf8");
  assert.ok(left.includes(foreign), "a line naming another store is not this project's");
  assert.ok(left.includes(realpathSync.native(other) + "\t"));
});

test("the link goes back and forth: remove web (to api), set web up again, remove api (back to web, still served)", async () => {
  const repo = newRepo("n9");
  const web = join(repo, "apps", "web");
  const api = join(repo, "apps", "api");
  mkdirSync(web, { recursive: true });
  mkdirSync(api, { recursive: true });
  const h = home();
  const links = () => JSON.parse(readFileSync(join(h, ".config", "brain-os", "workspaces.json"), "utf8")).entries.map((e) => [e.entity_id, e.store]);
  await setup(env(web, h));
  await setup(env(api, h));
  remove(env(web, h));
  assert.deepEqual(links(), [["api", join(realpathSync(api), ".brain")]]);
  await setup(env(web, h)); // the store stayed, so no record is created this time
  const r = remove(env(api, h));
  assert.ok(r.notes.some((l) => /now goes to "web"/.test(l)), r.notes.join("\n"));
  assert.deepEqual(links(), [["web", join(realpathSync(web), ".brain")]]);
  assert.equal((await mcpSession(web, h)).how, "tools", "web is served");
  assert.equal((await mcpSession(api, h)).how, "exit 1");
});
