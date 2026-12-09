// `setup --refresh` in project B must not drop project A's routing line
// (~/.config/brain-os/dispatch.tsv) while A's folder is missing for a moment
// (an unplugged drive, a folder moved for a minute, a worktree being
// recreated): when A came back, its MCP entry (mcp.sh) said "BrainOS is not
// set up in this folder". Another folder's line is dropped only when its
// install record is gone too. Temp HOME only.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, realpathSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawn } from "node:child_process";

const PKG = join(dirname(fileURLToPath(import.meta.url)), "..");
const S = await import("../dist/setup/plan.js");
const A = await import("../dist/setup/apply.js");
const R = await import("../dist/setup/run.js");
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "brain-routing-absent-")));
const art = S.artifactIdOf(PKG);
const NO_SH = process.platform === "win32" ? "no /bin/sh" : false;
after(() => { try { execFileSync("chmod", ["-R", "u+w", ROOT]); } catch {} rmSync(ROOT, { recursive: true, force: true }); });

const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
function newHome(name) { const h = join(ROOT, name, "home"); mkdirSync(h, { recursive: true }); return h; }
function project(dir) {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["-C", dir, "init", "-q"], { env: gitEnv });
  writeFileSync(join(dir, ".gitignore"), ".brain/\n");
  execFileSync("git", ["-C", dir, "add", ".gitignore"], { env: gitEnv });
  execFileSync("git", ["-C", dir, "commit", "-q", "-m", "init"], { env: gitEnv });
  return realpathSync(dir);
}
const envFor = (home, proj, extra = {}) => ({ home, project: proj, nodePath: process.execPath, artifactId: art.id, version: art.version, tools: { "claude-code": true, codex: false, cursor: false }, ...extra });
// Each setup installs its own program copy under the temp HOME (there is no
// shared test copy); a refresh with a new artifact id stands for a new build.
async function setup(env) {
  const said = [];
  const code = await R.runSetup(env, { packageRoot: PKG, artifactFull: env.artifactId }, { ask: async (q) => (/message copies/i.test(q) ? "" : "y"), say: (l) => said.push(l) });
  return { code, said };
}
function refresh(env) {
  const said = [];
  const code = R.runRefresh(env, { packageRoot: PKG, artifactFull: env.artifactId }, (l) => said.push(l));
  return { code, said };
}
const routed = (home, folder) => readFileSync(join(home, ".config", "brain-os", "dispatch.tsv"), "utf8").split("\n").some((l) => l.startsWith(folder + "\t"));
/** Start mcp.sh in `cwd` and send initialize: the server's answer, or what it printed before exiting. */
const mcpInit = (cwd, home) => new Promise((ok) => {
  const c = spawn("/bin/sh", ["-c", 'exec /bin/sh "$HOME/.config/brain-os/mcp.sh"'], { cwd, env: { ...process.env, HOME: home, BRAIN_OS_CONFIG_DIR: "", DO_NOT_TRACK: "1" } });
  let out = "", err = "", done = false;
  const finish = (code) => { if (done) return; done = true; clearTimeout(t); try { c.kill("SIGKILL"); } catch {} ok({ code, out, err }); };
  const t = setTimeout(() => finish("timeout"), 20000);
  c.stdout.on("data", (d) => { out += d; if (out.includes('"id":1')) finish("answered"); });
  c.stderr.on("data", (d) => { err += d; });
  c.on("exit", (code) => finish(code));
  c.stdin.on("error", () => {});
  c.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } }) + "\n");
});

test("setup --refresh in B keeps A's routing line while A's folder is missing; A's MCP entry still starts the server when it is back", { skip: NO_SH }, async () => {
  const home = newHome("absent");
  const a = project(join(ROOT, "absent", "drive", "A"));
  const b = project(join(ROOT, "absent", "B"));
  assert.equal((await setup(envFor(home, a))).code, 0);
  assert.equal((await setup(envFor(home, b))).code, 0);
  assert.ok(routed(home, a) && routed(home, b));
  // the drive is unplugged for a moment
  const drive = join(ROOT, "absent", "drive");
  renameSync(drive, drive + "-away");
  // a new build, refreshed from B
  const r = refresh(envFor(home, b, { artifactId: "e".repeat(32) }));
  assert.equal(r.code, 0, r.said.join("\n"));
  assert.ok(routed(home, a), "A's line is kept while its folder is missing");
  assert.ok(routed(home, b), "B's own line is there");
  // the drive is back: A's MCP entry starts the server
  renameSync(drive + "-away", drive);
  const m = await mcpInit(a, home);
  assert.equal(m.code, "answered", `mcp.sh in A: ${m.err}`);
  assert.match(m.out, /"serverInfo":\{"name":"brain-os"/);
});

test("a folder that is gone AND whose install record is gone loses its routing line on the next refresh", { skip: NO_SH }, async () => {
  const home = newHome("gone");
  const a = project(join(ROOT, "gone", "A"));
  const b = project(join(ROOT, "gone", "B"));
  assert.equal((await setup(envFor(home, a))).code, 0);
  assert.equal((await setup(envFor(home, b))).code, 0);
  const cfg = join(home, ".config", "brain-os");
  rmSync(A.installDir(cfg, A.installId(a)), { recursive: true, force: true });
  rmSync(a, { recursive: true, force: true });
  const r = refresh(envFor(home, b, { artifactId: "f".repeat(32) }));
  assert.equal(r.code, 0, r.said.join("\n"));
  assert.equal(routed(home, a), false, "A's line is dropped: no folder and no install record");
  assert.ok(routed(home, b));
});
