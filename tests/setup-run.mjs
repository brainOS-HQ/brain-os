// brain-os setup: runtime, link, interactive flow, notice and closing message.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, readFileSync, existsSync, realpathSync, chmodSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";

const PKG = join(dirname(fileURLToPath(import.meta.url)), "..");
const S = await import("../dist/setup/plan.js");
const R = await import("../dist/setup/run.js");
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "brain-run-")));
const HOME = join(ROOT, "home");
const sha = (s) => createHash("sha256").update(s).digest("hex");
const art = S.artifactIdOf(PKG);
const env = (project) => ({ home: HOME, project, nodePath: process.execPath, artifactId: art.id, version: art.version, tools: { "claude-code": true, codex: false, cursor: false } });
const io = (answers) => { const said = []; return { said, ask: async (q) => { said.push(q); return answers.shift() ?? ""; }, say: (l) => said.push(l) }; };
const newProject = (name) => {
  const p = join(ROOT, name);
  mkdirSync(p, { recursive: true });
  execFileSync("git", ["init", "-q", p]);
  execFileSync("git", ["-C", p, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "init"]);
  return p;
};

before(() => mkdirSync(HOME, { recursive: true }));
after(() => { try { execFileSync("chmod", ["-R", "u+w", ROOT]); } catch {} rmSync(ROOT, { recursive: true, force: true }); });

test("the notice and the closing message are the fixed text, byte for byte", () => {
  assert.equal(sha(R.MESSAGE_COPIES_NOTICE), "5bc3d140f380ec249e5e51fa213d038aaed636565ae78f6fab097682f8b74258");
  assert.equal(sha(R.CLOSING_MESSAGE), "b5ea5fa02f1874c5b12b2db79a6aa6cd562b21ccb46cfd323831b51dbd19cb4a");
});

test("answering N changes nothing and shows no closing message", async () => {
  const proj = newProject("p-no");
  const t = io(["", "n"]);
  assert.equal(await R.runSetup(env(proj), { packageRoot: PKG, artifactFull: art.id }, t), 0);
  assert.ok(t.said.includes("Nothing was changed."));
  assert.ok(!t.said.includes(R.CLOSING_MESSAGE));
  assert.equal(existsSync(join(proj, ".brain")), false);
  assert.equal(existsSync(join(HOME, ".config", "brain-os", "state.json")), false);
});

test("first setup: notice, apply, runtime, link, working hook; closing message once; rerun is a no-op", async () => {
  const proj = newProject("p-one");
  const t = io(["", "y"]);
  assert.equal(await R.runSetup(env(proj), { packageRoot: PKG, artifactFull: art.id }, t), 0, t.said.join("\n"));
  assert.ok(t.said.some((l) => l.includes("Local message copies: on")));
  assert.ok(t.said.includes(R.STATUS_LINE["claude-code"]));
  assert.ok(t.said.includes(R.CLOSING_MESSAGE));
  const p = S.paths(env(proj));
  assert.ok(existsSync(join(p.runtime, "bin", "brain-os.js")), "runtime installed");
  assert.equal(statSync(p.map).mode & 0o777, 0o600, "the link map is private");
  const map = JSON.parse(readFileSync(p.map, "utf8"));
  assert.ok(map.entries.some((e) => e.path === realpathSync(proj) && e.kind === "git"));
  assert.equal(JSON.parse(readFileSync(join(proj, ".brain", "config.json"), "utf8")).captureMessages, true);
  assert.ok(R.checkSetup(env(proj)).includes("Claude Code: commands verified; activation pending: start a new Claude Code session in this folder"));
  // the installed hook entry really runs and delivers the start note
  // setup once per computer: the entry is in ~/.claude/settings.json, and no per-folder file is written
  assert.equal(existsSync(join(proj, ".claude", "settings.local.json")), false);
  const settings = JSON.parse(readFileSync(join(HOME, ".claude", "settings.json"), "utf8"));
  const cmd = settings.hooks.SessionStart[0].hooks[0].command;
  const out = spawnSync("/bin/sh", ["-c", cmd], { input: JSON.stringify({ session_id: "s1", transcript_path: "/x", cwd: proj, hook_event_name: "SessionStart", source: "startup" }), encoding: "utf8", env: { ...process.env, HOME, BRAIN_OS_CONFIG_DIR: p.cfg, DO_NOT_TRACK: "1" } });
  assert.equal(out.status, 0);
  assert.match(JSON.parse(out.stdout).hookSpecificOutput.additionalContext, /^BrainOS record for this folder/);
  const check = R.checkSetup(env(proj));
  // the version the hooks run comes first, read from the installed program copy
  assert.equal(check[0], `Version: ${JSON.parse(readFileSync(join(PKG, "package.json"), "utf8")).version}`);
  assert.equal(check[1], "Commands: verified");
  // a newer release in today's cached check is named (the cache only, never the network)
  const ci = Object.fromEntries(["CI", "CONTINUOUS_INTEGRATION", "GITHUB_ACTIONS", "GITLAB_CI", "BUILDKITE", "BUILD_NUMBER", "TF_BUILD", "TEAMCITY_VERSION", "CODEBUILD_BUILD_ID", "JENKINS_URL", "DO_NOT_TRACK"].map((k) => [k, process.env[k]]));
  for (const k of Object.keys(ci)) delete process.env[k];
  // the hook above ran with DO_NOT_TRACK, which usage counting saved; that keeps the check off too
  const off = join(HOME, ".config", "brain-os", "usage-off");
  const saved = existsSync(off) ? readFileSync(off, "utf8") : null;
  rmSync(off, { force: true });
  try {
    writeFileSync(join(HOME, ".config", "brain-os", "update-check.json"), JSON.stringify({ v: 1, checked_day: "2026-12-08", latest: "99.0.0", shown_day: null }));
    assert.match(R.versionLine(env(proj)), /^Version: \d+\.\d+\.\d+ \(99\.0\.0 is available; run npx brain-os@latest setup in this project folder\)$/);
  } finally {
    for (const [k, v] of Object.entries(ci)) if (v !== undefined) process.env[k] = v;
    rmSync(join(HOME, ".config", "brain-os", "update-check.json"), { force: true });
    if (saved !== null) writeFileSync(off, saved);
  }
  assert.equal(R.versionLine(env(proj)), check[0], "with DO_NOT_TRACK saved: the version only");
  assert.ok(check.includes("Claude Code: working (confirmed)"), check.join("\n"));
  // rerun: nothing to change, no closing message
  const t2 = io([]);
  assert.equal(await R.runSetup(env(proj), { packageRoot: PKG, artifactFull: art.id }, t2), 0);
  assert.ok(t2.said.some((l) => /Nothing to change/.test(l)));
  assert.ok(!t2.said.includes(R.CLOSING_MESSAGE));
});

test("a second project on the same computer: no closing message again; message copies off when answered n", async () => {
  const proj = newProject("p-two");
  const t = io(["n", "y"]);
  assert.equal(await R.runSetup(env(proj), { packageRoot: PKG, artifactFull: art.id }, t), 0, t.said.join("\n"));
  assert.ok(!t.said.includes(R.CLOSING_MESSAGE));
  assert.equal(JSON.parse(readFileSync(join(proj, ".brain", "config.json"), "utf8")).captureMessages, false);
});

test("remove: this project's entries go, the user's bytes come back exactly, the store stays; another project keeps the shared pieces", async () => {
  const M = await import("../dist/setup/remove.js");
  const { writeFileSync } = await import("node:fs");
  const a = newProject("p-rem-a");
  const b = newProject("p-rem-b");
  writeFileSync(join(a, "CLAUDE.md"), "# my rules\n");
  const H2 = join(ROOT, "home-remove"); // its own computer: earlier tests' installs must not count
  const codexEnv = (p) => ({ ...env(p), home: H2, tools: { "claude-code": true, codex: true, cursor: false } });
  mkdirSync(join(H2, ".codex"), { recursive: true });
  writeFileSync(join(H2, ".codex", "hooks.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "mine" }] }] } }, null, 2) + "\n");
  const codexBefore = readFileSync(join(H2, ".codex", "hooks.json"), "utf8");
  for (const p of [a, b]) assert.equal(await R.runSetup(codexEnv(p), { packageRoot: PKG, artifactFull: art.id }, io(["", "y"])), 0);
  // remove A: B still uses the shared pieces
  const ra = M.removeSetup(codexEnv(a));
  assert.equal(ra.status, "applied", ra.message);
  assert.equal(readFileSync(join(a, "CLAUDE.md"), "utf8"), "# my rules\n");
  assert.equal(existsSync(join(a, ".claude", "settings.local.json")), false);
  assert.equal(existsSync(join(a, ".mcp.json")), false);
  assert.ok(existsSync(join(a, ".brain", "entities")), "store kept");
  const p = S.paths(codexEnv(a));
  assert.ok(!JSON.parse(readFileSync(p.map, "utf8")).entries.some((e) => e.path === realpathSync(a)));
  assert.ok(JSON.parse(readFileSync(p.map, "utf8")).entries.some((e) => e.path === realpathSync(b)));
  assert.ok(existsSync(p.launcher) && existsSync(p.dispatch), "shared pieces kept for B");
  assert.ok(ra.notes.some((n) => /Other projects/.test(n)));
  // remove B: the last one takes the shared pieces too; the user's own Codex entry comes back byte for byte
  const rb = M.removeSetup(codexEnv(b));
  assert.equal(rb.status, "applied", rb.message);
  assert.equal(readFileSync(join(H2, ".codex", "hooks.json"), "utf8"), codexBefore);
  assert.equal(existsSync(p.launcher), false);
  assert.equal(existsSync(p.runtime), false);
  assert.ok(existsSync(join(b, ".brain", "entities")));
});
