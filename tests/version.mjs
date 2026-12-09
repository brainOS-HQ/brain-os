// One version everywhere (setup once said 0.12.0 while the MCP server and
// package still reported 0.11.2). package.json is the source;
// the server reads it, and the registry/lock files must match it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const { isNewerVersion } = await import("../dist/utils/version.js");

test("package-lock.json and both server.json versions match package.json", () => {
  const lock = JSON.parse(readFileSync(join(ROOT, "package-lock.json"), "utf8"));
  const srv = JSON.parse(readFileSync(join(ROOT, "server.json"), "utf8"));
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[""].version, pkg.version);
  assert.equal(srv.version, pkg.version);
  for (const p of srv.packages ?? []) assert.equal(p.version, pkg.version);
});

test("the source holds no hard-coded server version", () => {
  assert.doesNotMatch(readFileSync(join(ROOT, "src", "index.ts"), "utf8"), /CURRENT_VERSION\s*=\s*"\d/);
});

test("the update check compares with isNewerVersion, never a plain inequality", () => {
  const src = readFileSync(join(ROOT, "src", "utils", "update-check.ts"), "utf8");
  assert.match(src, /latest && current && isNewerVersion\(latest, current\)/);
  assert.doesNotMatch(src, /latest\s*!==\s*current/);
  assert.doesNotMatch(readFileSync(join(ROOT, "src", "index.ts"), "utf8"), /registry\.npmjs\.org/, "the server asks npm only through the daily cached check");
});

test("the update line names setup for an install made by setup, serve for a plain npx install (stderr and start note)", async () => {
  const { UPDATE_LINE: line } = await import("../dist/utils/update-check.js");
  assert.equal(line("9.9.9", true), "BrainOS 9.9.9 is available. To update, run npx brain-os@latest setup in this project folder (and in each other folder you set up), then restart your AI tool.");
  assert.equal(line("9.9.9", false), "BrainOS 9.9.9 is available. To update, run npx brain-os@latest serve, then restart your AI tool.");
  // the server's stderr line uses the same text, chosen by isRouted()
  const index = readFileSync(join(ROOT, "src", "index.ts"), "utf8");
  assert.ok(index.includes("UPDATE_LINE(latest, isRouted())"));
  assert.ok(!/Update available|clear-npx-cache/.test(index));
});

test("the MCP server reports package.json's version in its handshake", async () => {
  const home = mkdtempSync(join(tmpdir(), "brainos-version-home-")); // never the real home folder
  const child = spawn(process.execPath, [join(ROOT, "dist", "index.js")], { stdio: ["pipe", "pipe", "ignore"], env: { ...process.env, HOME: home, OPENAI_API_KEY: "", DO_NOT_TRACK: "1" } });
  try {
    const info = await new Promise((ok, fail) => {
      let buf = "";
      const t = setTimeout(() => fail(new Error("no initialize reply")), 15000);
      child.stdout.on("data", (d) => {
        buf += d;
        for (const line of buf.split("\n")) {
          try { const m = JSON.parse(line); if (m.id === 1 && m.result) { clearTimeout(t); ok(m.result.serverInfo); } } catch { /* partial */ }
        }
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "version-test", version: "0" } } }) + "\n");
    });
    assert.deepEqual([info.name, info.version], ["brain-os", pkg.version]);
  } finally { child.kill("SIGKILL"); rmSync(home, { recursive: true, force: true }); }
});

test("an update is offered only for a newer release (a local build ahead of npm never goes backwards)", () => {
  assert.equal(isNewerVersion("0.12.1", "0.12.0"), true);
  assert.equal(isNewerVersion("1.0.0", "0.12.0"), true);
  assert.equal(isNewerVersion("0.11.2", "0.12.0"), false);
  assert.equal(isNewerVersion("0.12.0", "0.12.0"), false);
  assert.equal(isNewerVersion("0.10.10", "0.10.9"), true);
  assert.equal(isNewerVersion("0.13.0-rc.1", "0.12.0"), false, "a pre-release is not offered");
  assert.equal(isNewerVersion("garbage", "0.12.0"), false);
});
