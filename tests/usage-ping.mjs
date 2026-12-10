// Usage counting client.
// Fixtures only: HOME is a temp folder, the sender is injected, no network.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, statSync, readdirSync, cpSync, symlinkSync, chmodSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname, resolve as resolvePath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const U = await import(pathToFileURL(join(ROOT, "dist", "utils", "usage.js")).href);

const NOTICE_TEXT = "BrainOS notice: BrainOS counts how many installs are in use. On each day it is used, it sends a random installation ID, the BrainOS version and the date. That's all. Usage counting never reads your content or your files, and never sends anything you save, ask or work on. The ID is not linked to your name, email or account. Our hosting provider, Cloudflare, processes your internet address to deliver the message; we do not save it. Turn it off anytime: run npx brain-os telemetry off or set DO_NOT_TRACK=1.";
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const TMP = mkdtempSync(join(tmpdir(), "brainos-usage-"));
after(() => rmSync(TMP, { recursive: true, force: true }));
let n = 0;
const dir = (name) => { const d = join(TMP, `${name}-${n++}`); mkdirSync(d, { recursive: true }); return d; };
/** A published-looking copy of BrainOS (no tsconfig.json), or a variant. */
const pkgRoot = (pkg = { name: "brain-os", version: "0.12.0" }, extra = {}) => {
  const d = dir("pkg");
  if (pkg !== null) writeFileSync(join(d, "package.json"), JSON.stringify(pkg));
  for (const [f, t] of Object.entries(extra)) writeFileSync(join(d, f), t);
  return d;
};
const cfg = (home) => join(home, ".config", "brain-os");
const recordOf = (home) => { const p = join(cfg(home), "usage.json"); return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null; };
const clock = (iso) => { const c = { t: new Date(iso) }; c.now = () => c.t; return c; };
const recorder = (status = 204) => { const sent = []; const send = async (body) => { sent.push(body); return status; }; return { sent, send }; };

/** A real MCP server and client in one process, with the usage wrapper installed. */
async function mcp(opts) {
  const server = new McpServer({ name: "t", version: "0" });
  const counter = new U.UsageCounter(opts);
  U.installUsageWrapper(server, counter);
  server.tool("echo", "echo", { text: z.string() }, async ({ text }) => ({ content: [{ type: "text", text: JSON.stringify({ echoed: text }) }] }));
  server.registerTool("plain", { description: "plain" }, async () => ({ content: [{ type: "text", text: "ok" }] }));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "c", version: "0" });
  await client.connect(b);
  const call = (name = "echo", args = { text: "my secret project plan" }) => client.callTool({ name, arguments: name === "echo" ? args : {} });
  return { counter, call, close: async () => { await client.close(); await server.close(); } };
}

const onOpts = (extra = {}) => ({ home: dir("home"), env: {}, packageRoot: pkgRoot(), ...extra });

// ---------------------------------------------------------------- payload

test("payload: the body is exactly {install_id, version, date}; only Content-Type and User-Agent brain-os; no Authorization or cookie", async () => {
  const body = U.buildBody("1b4e28ba-2fa1-4d3b-a3f5-ef19b5a7633b", "0.12.0", "2026-12-01");
  assert.equal(U.USAGE_ENDPOINT, "https://app.brainos-hq.com/usage/ping");
  assert.deepEqual({ ...U.REQUEST_HEADERS }, { "Content-Type": "application/json", "User-Agent": "brain-os" });
  assert.equal(body, '{"install_id":"1b4e28ba-2fa1-4d3b-a3f5-ef19b5a7633b","version":"0.12.0","date":"2026-12-01"}');
  // The real sender passes exactly that to fetch, with a 2 s timeout.
  const seen = [];
  const sender = U.defaultSender(async (u, i) => { seen.push([u, i]); return new Response(null, { status: 204 }); });
  assert.equal(await sender(body), 204);
  assert.equal(seen.length, 1);
  const [u, i] = seen[0];
  assert.equal(u, U.USAGE_ENDPOINT);
  assert.equal(i.method, "POST");
  assert.deepEqual(i.headers, { "Content-Type": "application/json", "User-Agent": "brain-os" });
  assert.equal(i.body, body);
  assert.equal(i.redirect, "error", "a redirect never re-posts the id elsewhere");
  assert.ok(i.signal instanceof AbortSignal);
  assert.deepEqual(Object.keys(i).sort(), ["body", "headers", "method", "redirect", "signal"], "no credentials, cookie or other option");
});

test("payload: what a real tool call sends has exactly 3 keys with valid formats and none of the tool's content", async () => {
  const c = clock("2026-12-01T10:00:00Z");
  const rec = recorder();
  const o = onOpts({ now: c.now, send: rec.send });
  const s = await mcp(o);
  s.counter.prime();
  await s.call("echo", { text: "my secret project plan" });
  await s.counter.settled();
  assert.equal(rec.sent.length, 1);
  const body = JSON.parse(rec.sent[0]);
  assert.deepEqual(Object.keys(body), ["install_id", "version", "date"]);
  assert.match(body.install_id, UUID_V4);
  assert.equal(body.version, "0.12.0");
  assert.equal(body.date, "2026-12-01");
  assert.ok(!rec.sent[0].includes("secret") && !rec.sent[0].includes("echo"), "no content, no tool name");
  assert.equal(body.install_id, recordOf(o.home).id);
  await s.close();
});

// ---------------------------------------------------------------- notice

test("notice: the text is the fixed wording byte for byte", () => {
  assert.equal(U.BRAINOS_NOTICE, NOTICE_TEXT);
});

test("notice: README, CHANGELOG and SECURITY.md carry the fixed wording", () => {
  for (const f of ["README.md", "CHANGELOG.md", "SECURITY.md"]) assert.ok(readFileSync(join(ROOT, f), "utf8").includes(NOTICE_TEXT), f);
});

test("notice: second content item exactly once; notice_shown saved as it is attached (never from stderr alone); no message before it was shown", async () => {
  const c = clock("2026-12-01T10:00:00Z");
  const rec = recorder();
  const o = onOpts({ now: c.now, send: rec.send });
  const err = [];
  const s = await mcp(o);
  s.counter.prime((l) => err.push(l));
  assert.deepEqual(err, [NOTICE_TEXT], "stderr copy");
  assert.equal(recordOf(o.home), null, "prime makes no id");
  const r1 = await s.call();
  assert.equal(r1.content.length, 2);
  assert.deepEqual(r1.content[1], { type: "text", text: NOTICE_TEXT });
  assert.equal(r1.content[0].text, JSON.stringify({ echoed: "my secret project plan" }), "the tool's own item untouched");
  await s.counter.settled();
  assert.equal(recordOf(o.home).notice_shown, "2026-12-01");
  assert.equal(rec.sent.length, 1);
  const r2 = await s.call("plain");
  assert.equal(r2.content.length, 1, "registerTool is wrapped too, and the notice comes once");
  await s.counter.settled();
  // A second process (new counter, same HOME) never shows it again.
  const s2 = await mcp(o);
  s2.counter.prime((l) => err.push(l));
  assert.equal((await s2.call()).content.length, 1);
  await s2.counter.settled();
  assert.equal(err.length, 1);
  assert.equal(rec.sent.length, 1, "same day, second process: nothing");
  await s.close(); await s2.close();
});

test("notice: stderr alone leaves notice_shown null and sends nothing; without prime the first call sends nothing and the next carries the notice", async () => {
  const c = clock("2026-12-01T10:00:00Z");
  const rec = recorder();
  const o = onOpts({ now: c.now, send: rec.send });
  const a = new U.UsageCounter(o);
  a.prime(() => {});
  await a.settled();
  assert.equal(recordOf(o.home), null);
  assert.equal(rec.sent.length, 0);
  const s = await mcp(o); // no prime
  assert.equal((await s.call()).content.length, 1);
  await s.counter.settled();
  assert.equal(rec.sent.length, 0, "never before the notice was in a tool result");
  assert.equal(recordOf(o.home).notice_shown, null);
  const r = await s.call();
  assert.equal(r.content.length, 2);
  await s.counter.settled();
  assert.equal(rec.sent.length, 1);
  assert.equal(recordOf(o.home).notice_shown, "2026-12-01");
  await s.close();
});

// ---------------------------------------------------------------- once per day

test("once per day: same day sends nothing more; one process moved to the next UTC day sends exactly one more", async () => {
  const c = clock("2026-12-01T23:59:00Z");
  const rec = recorder();
  const o = onOpts({ now: c.now, send: rec.send });
  const s = await mcp(o);
  s.counter.prime();
  await s.call(); await s.counter.settled();
  await s.call(); await s.counter.settled();
  await s.call("plain"); await s.counter.settled();
  assert.equal(rec.sent.length, 1);
  c.t = new Date("2026-12-02T00:01:00Z");
  await s.call(); await s.counter.settled();
  await s.call(); await s.counter.settled();
  assert.equal(rec.sent.length, 2);
  assert.equal(JSON.parse(rec.sent[1]).date, "2026-12-02");
  assert.equal(JSON.parse(rec.sent[0]).install_id, JSON.parse(rec.sent[1]).install_id, "same id");
  assert.equal(recordOf(o.home).last_day, "2026-12-02");
  await s.close();
});

test("once per day: last_day is written before sending, so an offline day is lost, not retried", async () => {
  const c = clock("2026-12-01T10:00:00Z");
  let tries = 0;
  const o = onOpts({ now: c.now, send: async () => { tries++; return null; } });
  const s = await mcp(o);
  s.counter.prime();
  await s.call(); await s.counter.settled();
  const s2 = await mcp(o);
  await s2.call(); await s2.counter.settled();
  assert.equal(tries, 1);
  assert.equal(recordOf(o.home).last_day, "2026-12-01");
  await s.close(); await s2.close();
});

// ---------------------------------------------------------------- opt-outs and gate

const quietCase = async (name, o, check = () => {}) => {
  const rec = recorder();
  const s = await mcp({ ...o, now: clock("2026-12-01T10:00:00Z").now, send: rec.send });
  const err = [];
  s.counter.prime((l) => err.push(l));
  for (let i = 0; i < 3; i++) { const r = await s.call(); assert.equal(r.content.length, 1, `${name}: no notice`); await s.counter.settled(); }
  const res = await U.cliUsage("init", [], true, () => {}, { ...o, send: rec.send });
  assert.equal(res, "off", name);
  assert.equal(rec.sent.length, 0, `${name}: no send`);
  assert.equal(recordOf(o.home), null, `${name}: no id`);
  assert.deepEqual(err, [], `${name}: no notice on stderr`);
  check();
  await s.close();
};

test("gate: DO_NOT_TRACK sends nothing, makes no id, and saves the off marker so a start without the variable stays off", async () => {
  const home = dir("home");
  const packageRoot = pkgRoot();
  await quietCase("DO_NOT_TRACK", { home, env: { DO_NOT_TRACK: "1" }, packageRoot });
  assert.equal(readFileSync(join(cfg(home), "usage-off"), "utf8").trim(), "do_not_track");
  await quietCase("later start without the variable", { home, env: {}, packageRoot });
  // An existing id is deleted too.
  const h2 = dir("home");
  assert.ok(U.loadOrCreate(h2));
  await quietCase("DO_NOT_TRACK with an old id", { home: h2, env: { DO_NOT_TRACK: "true" }, packageRoot });
});

test("gate: DO_NOT_TRACK of '', '0' or 'false' does not count as set", () => {
  for (const v of ["", "0", "false", "FALSE", " 0 "]) assert.equal(U.truthy(v), false, JSON.stringify(v));
  for (const v of ["1", "true", "yes"]) assert.equal(U.truthy(v), true, v);
  assert.equal(U.gate({ home: dir("home"), env: { DO_NOT_TRACK: "0" }, packageRoot: pkgRoot() }).rule, "on");
});

test("gate: every CI variable means no id, no notice and no send; RUN_ID alone does not", async () => {
  assert.deepEqual([...U.CI_VARS], ["CI", "CONTINUOUS_INTEGRATION", "GITHUB_ACTIONS", "GITLAB_CI", "BUILDKITE", "BUILD_NUMBER", "TF_BUILD", "TEAMCITY_VERSION", "CODEBUILD_BUILD_ID", "JENKINS_URL"]);
  for (const k of U.CI_VARS) await quietCase(k, { home: dir("home"), env: { [k]: "true" }, packageRoot: pkgRoot() });
  assert.equal(U.gate({ home: dir("home"), env: { RUN_ID: "7" }, packageRoot: pkgRoot() }).rule, "on");
  assert.equal(U.gate({ home: dir("home"), env: { CI: "false" }, packageRoot: pkgRoot() }).rule, "on");
});

test("gate: off marker, a package marked private, development checkout, unreadable package.json and prerelease all send nothing", async () => {
  const marked = dir("home");
  mkdirSync(cfg(marked), { recursive: true });
  writeFileSync(join(cfg(marked), "usage-off"), "");
  await quietCase("marker", { home: marked, env: {}, packageRoot: pkgRoot() });
  await quietCase("private", { home: dir("home"), env: {}, packageRoot: pkgRoot({ version: "0.12.0", private: true }) });
  await quietCase("checkout", { home: dir("home"), env: {}, packageRoot: pkgRoot(undefined, { "tsconfig.json": "{}" }) });
  await quietCase("no package.json", { home: dir("home"), env: {}, packageRoot: pkgRoot(null) });
  await quietCase("bad package.json", { home: dir("home"), env: {}, packageRoot: pkgRoot(undefined, { "package.json": "{nope" }) });
  for (const v of ["0.12.0-rc.1", "1.0.0-beta", "0.12", "v0.12.0"]) await quietCase(v, { home: dir("home"), env: {}, packageRoot: pkgRoot({ version: v }) });
  // This repository itself is a development checkout (and so every test run here).
  assert.equal(U.buildRule(ROOT), JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).private ? "private_build" : "dev_checkout");
});

test("gate: BRAIN_OS_CONFIG_DIR changes nothing; the files live under HOME/.config/brain-os", async () => {
  const home = dir("home");
  const other = dir("elsewhere");
  const old = process.env.BRAIN_OS_CONFIG_DIR;
  process.env.BRAIN_OS_CONFIG_DIR = other;
  try {
    U.telemetryCommand("off", () => {}, { home, env: { BRAIN_OS_CONFIG_DIR: other }, packageRoot: pkgRoot() });
    assert.ok(existsSync(join(cfg(home), "usage-off")));
    assert.deepEqual(readdirSync(other), []);
    await quietCase("marker under HOME", { home, env: { BRAIN_OS_CONFIG_DIR: other }, packageRoot: pkgRoot() });
  } finally {
    if (old === undefined) delete process.env.BRAIN_OS_CONFIG_DIR; else process.env.BRAIN_OS_CONFIG_DIR = old;
  }
});

// ---------------------------------------------------------------- never slows or breaks

test("failures: a sender that throws, hangs or answers 500 leaves the tool result identical and on time", async () => {
  const senders = {
    throws: async () => { throw new Error("down"); },
    hangs: () => new Promise(() => {}),
    500: async () => 500,
  };
  for (const [name, send] of Object.entries(senders)) {
    const o = onOpts({ now: clock("2026-12-01T10:00:00Z").now, send });
    // Notice already shown, so the very first call is the one that sends.
    const id = U.loadOrCreate(o.home);
    writeFileSync(join(cfg(o.home), "usage.json"), JSON.stringify({ ...id, notice_shown: "2026-11-30" }));
    const s = await mcp(o);
    const t0 = Date.now();
    const r = await s.call();
    assert.ok(Date.now() - t0 < 500, `${name}: on time`);
    assert.deepEqual(r.content, [{ type: "text", text: JSON.stringify({ echoed: "my secret project plan" }) }], name);
    if (name !== "hangs") { await s.counter.settled(); assert.equal(recordOf(o.home).ended, false); }
    await s.close();
  }
});

test("failures: the default sender swallows a network error and a timeout and logs nothing", async () => {
  const spy = [];
  const orig = console.error;
  console.error = (...a) => spy.push(a);
  try {
    assert.equal(await U.defaultSender(async () => { throw new TypeError("fetch failed"); })("{}"), null);
    assert.equal(await U.defaultSender(async (_u, i) => { throw i.signal.reason ?? new Error("abort"); })("{}"), null);
  } finally { console.error = orig; }
  assert.deepEqual(spy, []);
  assert.equal(U.SEND_TIMEOUT_MS, 2000);
});

test("failures: the default sender really gives up after 2 seconds", async () => {
  // AbortSignal.timeout() holds nothing open, so on Node 18 to 22 an empty event
  // loop cancels the test; the interval stands in for the socket a real fetch keeps.
  const hang = (_u, i) => new Promise((_ok, fail) => {
    const keep = setInterval(() => {}, 1000);
    i.signal.addEventListener("abort", () => { clearInterval(keep); fail(i.signal.reason); }, { once: true });
  });
  const t0 = Date.now();
  assert.equal(await U.defaultSender(hang)("{}"), null);
  const took = Date.now() - t0;
  assert.ok(took >= 1900 && took < 4000, `gave up after ${took} ms`);
});

test("CLI: the command waits at most 1 second for a message that never answers", async () => {
  // The wait timer is unref'd by design and a fake send holds nothing open, so on
  // Node 18 to 22 an empty event loop would cancel the test; the interval stands in
  // for the socket a real send keeps.
  let keep;
  const o = onOpts({ now: clock("2026-12-01T10:00:00Z").now, send: () => new Promise(() => { keep = setInterval(() => {}, 1000); }) });
  const t0 = Date.now();
  let r;
  try { r = await U.cliUsageBounded("init", [], true, () => {}, o); } finally { clearInterval(keep); }
  assert.equal(r, "late");
  const took = Date.now() - t0;
  assert.ok(took >= 900 && took < 2000, `waited ${took} ms`);
  assert.equal(U.CLI_WAIT_MS, 1000);
  assert.match(readFileSync(join(ROOT, "bin", "brain-os.js"), "utf8"), /u\.cliUsageBounded\(cmd, rest, !!process\.stdout\.isTTY,/);
});

test("failures: a 410 answer ends counting on this install for good", async () => {
  const c = clock("2026-12-01T10:00:00Z");
  const rec = recorder(410);
  const o = onOpts({ now: c.now, send: rec.send });
  const s = await mcp(o);
  s.counter.prime();
  await s.call(); await s.counter.settled();
  assert.equal(recordOf(o.home).ended, true);
  c.t = new Date("2026-12-05T10:00:00Z");
  await s.call(); await s.counter.settled();
  assert.equal(await U.cliUsage("init", [], true, () => {}, o), "off");
  assert.equal(rec.sent.length, 1);
  assert.equal(U.gate(o).rule, "ended");
  await s.close();
});

// ---------------------------------------------------------------- files

test("files: usage.json is 0600 in a 0700 folder; id is a UUID v4", () => {
  const home = dir("home");
  const r = U.loadOrCreate(home);
  assert.match(r.id, UUID_V4);
  assert.deepEqual(Object.keys(recordOf(home)).sort(), ["ended", "id", "last_day", "notice_shown", "v"]);
  assert.equal(statSync(join(cfg(home), "usage.json")).mode & 0o777, 0o600);
  assert.equal(statSync(cfg(home)).mode & 0o777, 0o700);
  assert.equal(U.loadOrCreate(home).id, r.id, "stable");
  assert.deepEqual(readdirSync(cfg(home)), ["usage.json"], "no tmp files left");
});

test("files: a damaged usage.json is repaired with a fresh id only when there is no off marker", async () => {
  for (const bad of ["{nope", '{"v":1,"id":"not-a-uuid","notice_shown":null,"last_day":null,"ended":false}', "[]"]) {
    const home = dir("home");
    mkdirSync(cfg(home), { recursive: true });
    writeFileSync(join(cfg(home), "usage.json"), bad);
    const r = U.loadOrCreate(home);
    assert.match(r.id, UUID_V4);
    assert.equal(recordOf(home).id, r.id);
  }
  const home = dir("home");
  mkdirSync(cfg(home), { recursive: true });
  writeFileSync(join(cfg(home), "usage.json"), "{nope");
  writeFileSync(join(cfg(home), "usage-off"), "user\n");
  const rec = recorder();
  const s = await mcp({ home, env: {}, packageRoot: pkgRoot(), send: rec.send, now: clock("2026-12-01T10:00:00Z").now });
  s.counter.prime();
  for (let i = 0; i < 2; i++) { await s.call(); await s.counter.settled(); }
  assert.equal(rec.sent.length, 0);
  assert.equal(readFileSync(join(cfg(home), "usage.json"), "utf8"), "{nope", "left alone");
  await s.close();
});

test("files: an unreadable usage.json (mode 000) is never rewritten and nothing is sent", { skip: process.getuid?.() === 0 && "root reads any file" }, async () => {
  const home = dir("home");
  const o = { home, env: {}, packageRoot: pkgRoot(), send: recorder().send, now: clock("2026-12-01T10:00:00Z").now };
  const rec = recorder();
  o.send = rec.send;
  mkdirSync(cfg(home), { recursive: true });
  const p = join(cfg(home), "usage.json");
  writeFileSync(p, '{"v":1,"id":"1b4e28ba-2fa1-4d3b-a3f5-ef19b5a7633b","notice_shown":"2026-11-01","last_day":null,"ended":false}\n');
  chmodSync(p, 0o000);
  try {
    assert.equal(U.loadOrCreate(home), null);
    const s = await mcp(o);
    s.counter.prime();
    for (let i = 0; i < 2; i++) { const r = await s.call(); assert.equal(r.content.length, 1); await s.counter.settled(); }
    assert.equal(await U.cliUsage("setup", [], true, () => {}, o), "failed");
    await s.close();
  } finally { chmodSync(p, 0o600); }
  assert.equal(rec.sent.length, 0);
  assert.equal(readFileSync(p, "utf8"), '{"v":1,"id":"1b4e28ba-2fa1-4d3b-a3f5-ef19b5a7633b","notice_shown":"2026-11-01","last_day":null,"ended":false}\n', "bytes unchanged");
});

test("files: a record from a newer BrainOS (v 2) is left alone and nothing is sent", async () => {
  const home = dir("home");
  mkdirSync(cfg(home), { recursive: true });
  const v2 = '{"v":2,"id":"1b4e28ba-2fa1-4d3b-a3f5-ef19b5a7633b","ended":true}';
  writeFileSync(join(cfg(home), "usage.json"), v2);
  const rec = recorder();
  const o = { home, env: {}, packageRoot: pkgRoot(), send: rec.send, now: clock("2026-12-01T10:00:00Z").now };
  assert.equal(U.loadOrCreate(home), null);
  const s = await mcp(o);
  s.counter.prime();
  for (let i = 0; i < 2; i++) { await s.call(); await s.counter.settled(); }
  assert.equal(await U.cliUsage("init", [], true, () => {}, o), "failed");
  assert.equal(rec.sent.length, 0);
  assert.equal(readFileSync(join(cfg(home), "usage.json"), "utf8"), v2);
  await s.close();
});

test("files: a read error other than not-found means no send and no rewrite", async () => {
  const home = dir("home");
  mkdirSync(join(cfg(home), "usage.json"), { recursive: true }); // EISDIR on read
  assert.equal(U.loadOrCreate(home), null);
  const rec = recorder();
  const o = { home, env: {}, packageRoot: pkgRoot(), send: rec.send, now: clock("2026-12-01T10:00:00Z").now };
  const s = await mcp(o);
  s.counter.prime();
  for (let i = 0; i < 2; i++) { await s.call(); await s.counter.settled(); }
  assert.equal(await U.cliUsage("setup", [], true, () => {}, o), "failed");
  assert.equal(rec.sent.length, 0);
  assert.ok(statSync(join(cfg(home), "usage.json")).isDirectory(), "not rewritten");
  await s.close();
});

test("files: eight processes creating at once end up with one id", async () => {
  const home = dir("home");
  const code = `const U = await import(${JSON.stringify(pathToFileURL(join(ROOT, "dist", "utils", "usage.js")).href)}); process.stdout.write(U.loadOrCreate(process.argv[1])?.id ?? "null");`;
  const ids = await Promise.all(Array.from({ length: 8 }, () => new Promise((ok) => {
    const p = spawn(process.execPath, ["--input-type=module", "-e", code, home], { env: { ...process.env, DO_NOT_TRACK: "1" }, stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    p.stdout.on("data", (d) => { out += d; });
    p.on("exit", () => ok(out));
  })));
  assert.equal(new Set(ids).size, 1, ids.join(","));
  assert.match(ids[0], UUID_V4);
  assert.equal(recordOf(home).id, ids[0]);
  assert.deepEqual(readdirSync(cfg(home)), ["usage.json"]);
});

// ---------------------------------------------------------------- brain-os telemetry

test("telemetry off deletes the id and sends nothing; a tool call afterwards makes no id; status never prints the id", async () => {
  const c = clock("2026-12-01T10:00:00Z");
  const rec = recorder();
  const o = onOpts({ now: c.now, send: rec.send });
  const s = await mcp(o);
  s.counter.prime();
  await s.call(); await s.counter.settled();
  assert.equal(rec.sent.length, 1);
  const id = recordOf(o.home).id;
  const out = [];
  assert.equal(U.telemetryCommand("status", (l) => out.push(l), o), 0);
  assert.equal(U.telemetryCommand("off", (l) => out.push(l), o), 0);
  assert.equal(recordOf(o.home), null, "id deleted");
  c.t = new Date("2026-12-02T10:00:00Z");
  for (let i = 0; i < 2; i++) { await s.call(); await s.counter.settled(); }
  assert.equal(await U.cliUsage("link", ["proj"], true, () => {}, o), "off");
  assert.equal(recordOf(o.home), null, "no new id");
  assert.equal(rec.sent.length, 1, "off sends nothing");
  assert.equal(U.telemetryCommand("status", (l) => out.push(l), o), 0);
  const all = out.join("\n");
  assert.ok(!all.includes(id), "never prints the id");
  assert.match(all, /Usage counting: on/);
  assert.match(all, /Usage counting: off \(turned off with npx brain-os telemetry off\)/);
  assert.ok(all.includes("An editor may start BrainOS without your shell variables; the saved setting is what counts."));
  await s.close();
});

test("telemetry on clears the marker, says when it was saved from DO_NOT_TRACK, and reports a shell variable that still wins", () => {
  const home = dir("home");
  const packageRoot = pkgRoot();
  U.gate({ home, env: { DO_NOT_TRACK: "1" }, packageRoot });
  let out = [];
  U.telemetryCommand("on", (l) => out.push(l), { home, env: {}, packageRoot });
  assert.ok(!existsSync(join(cfg(home), "usage-off")));
  assert.match(out.join("\n"), /The off setting that DO_NOT_TRACK saved is cleared/);
  assert.ok(out.includes(NOTICE_TEXT) && out.includes("Usage counting is on."));
  out = [];
  U.telemetryCommand("on", (l) => out.push(l), { home, env: { DO_NOT_TRACK: "1" }, packageRoot });
  assert.match(out.join("\n"), /DO_NOT_TRACK is set in this shell, so usage counting stays off/);
  assert.ok(!out.includes("Usage counting is on."));
  assert.equal(readFileSync(join(cfg(home), "usage-off"), "utf8").trim(), "do_not_track", "the off setting stays saved");
  U.telemetryCommand("on", () => {}, { home, env: {}, packageRoot });
  out = [];
  U.telemetryCommand("on", (l) => out.push(l), { home, env: { CI: "1" }, packageRoot });
  assert.match(out.join("\n"), /CI run/);
  out = [];
  U.telemetryCommand("on", (l) => out.push(l), { home, env: {}, packageRoot: pkgRoot(undefined, { "tsconfig.json": "{}" }) });
  assert.match(out.join("\n"), /stays off for this copy of BrainOS: a development checkout never counts/);
  assert.equal(U.telemetryCommand("bogus", () => {}, { home }), 2);
});

test("telemetry: setup from a development checkout saves the off marker; a published copy does not", () => {
  const home = dir("home");
  assert.equal(U.markDevCheckout(pkgRoot(), home), false);
  assert.ok(!existsSync(join(cfg(home), "usage-off")));
  assert.equal(U.markDevCheckout(pkgRoot(undefined, { "tsconfig.json": "{}" }), home), true);
  assert.equal(readFileSync(join(cfg(home), "usage-off"), "utf8").trim(), "dev_checkout");
  const bin = readFileSync(join(ROOT, "bin", "brain-os.js"), "utf8");
  assert.match(bin, /markDevCheckout\(pkgRoot\)/);
});

// ---------------------------------------------------------------- CLI triggers

test("CLI: init, setup and link count only in a terminal; no terminal means no id and no send", async () => {
  for (const [cmd, a] of [["init", []], ["setup", []], ["setup", ["/some/path"]], ["link", ["proj"]], ["link", ["proj", "/some/folder"]]]) {
    const rec = recorder();
    const o = onOpts({ now: clock("2026-12-01T10:00:00Z").now, send: rec.send });
    assert.equal(await U.cliUsage(cmd, a, false, () => {}, o), "skipped", `${cmd} no TTY`);
    assert.equal(recordOf(o.home), null);
    const said = [];
    assert.equal(await U.cliUsage(cmd, a, true, (l) => said.push(l), o), "sent", `${cmd} TTY`);
    assert.ok(said.includes(NOTICE_TEXT), "terminal notice before the first message");
    assert.equal(recordOf(o.home).notice_shown, "2026-12-01");
    assert.equal(rec.sent.length, 1);
    const again = [];
    assert.equal(await U.cliUsage(cmd, a, true, (l) => again.push(l), o), "not_due");
    assert.deepEqual(again, [], "notice once");
    assert.equal(rec.sent.length, 1);
  }
});

test("CLI: serve, hook, bootstrap, telemetry, help, reconcile --check, setup --check/--dry-run/--undo/--remove and link --list/--check never count", async () => {
  const never = [[undefined, []], ["serve", []], ["hook", ["--tool", "claude-code"]], ["bootstrap", []], ["telemetry", ["status"]], ["help", []], ["--help", []],
    ["reconcile", ["--check"]], ["setup", ["--check"]], ["setup", ["--dry-run"]], ["setup", ["--undo"]], ["setup", ["--remove"]], ["link", ["--list"]], ["link", ["--check"]], ["link", ["--remove"]]];
  for (const [cmd, a] of never) {
    assert.equal(U.countsAsUse(cmd, a), false, `${cmd} ${a.join(" ")}`);
    const rec = recorder();
    const o = onOpts({ send: rec.send });
    assert.equal(await U.cliUsage(cmd, a, true, () => {}, o), "skipped");
    assert.equal(recordOf(o.home), null);
    assert.equal(rec.sent.length, 0);
  }
  // bin calls the CLI hook only after init, setup and link, and the MCP path only through src/index.ts.
  const bin = readFileSync(join(ROOT, "bin", "brain-os.js"), "utf8");
  assert.deepEqual([...bin.matchAll(/await afterUse\("(\w+)"/g)].map((m) => m[1]).sort(), ["init", "link", "setup"]);
});

test("install: the package has no install-time scripts", () => {
  const scripts = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).scripts ?? {};
  for (const k of ["preinstall", "install", "postinstall", "prepare"]) assert.equal(scripts[k], undefined, k);
});

// ---------------------------------------------------------------- stdout and import graph

test("stdout: with counting on, the usage path writes nothing to stdout (it carries only MCP frames)", async () => {
  const c = clock("2026-12-01T10:00:00Z");
  const rec = recorder(410);
  const o = onOpts({ now: c.now, send: rec.send });
  const writes = [];
  const orig = process.stdout.write;
  const origLog = console.log;
  // Only text writes: the test runner reports through stdout with binary frames.
  process.stdout.write = function (chunk, ...rest) { if (typeof chunk === "string") writes.push(chunk); return orig.call(this, chunk, ...rest); };
  console.log = (...a) => { writes.push(a.join(" ")); origLog(...a); };
  try {
    const s = await mcp(o);
    s.counter.prime(() => {});
    for (let i = 0; i < 3; i++) { await s.call(); await s.counter.settled(); }
    c.t = new Date("2026-12-02T10:00:00Z");
    await s.call(); await s.counter.settled();
    await s.close();
  } finally {
    process.stdout.write = orig;
    console.log = origLog;
  }
  assert.equal(rec.sent.length, 1);
  assert.deepEqual(writes, []);
  // The real server prints the stderr copy with console.error, never console.log.
  const index = readFileSync(join(ROOT, "src", "index.ts"), "utf8");
  assert.match(index, /usage\.prime\(\(line\) => console\.error\(/);
});

test("wiring: src/index.ts installs the wrapper before any tool is registered; the update check has a 2 s timeout", () => {
  const index = readFileSync(join(ROOT, "src", "index.ts"), "utf8");
  const wrap = index.indexOf("installUsageWrapper(server, usage)");
  assert.ok(wrap > 0);
  for (const later of ["registerTools(server, adapter", "registerMcpServer(server)", 'server.tool(\n  "brain_setup"', "registerLocalTools(server,"]) {
    const i = index.indexOf(later);
    assert.ok(i > wrap, `${later} after the wrapper`);
  }
  const check = readFileSync(join(ROOT, "src", "utils", "update-check.ts"), "utf8");
  assert.match(check, /UPDATE_CHECK_URL = "https:\/\/registry\.npmjs\.org\/brain-os\/latest"/);
  assert.match(check, /UPDATE_TIMEOUT_MS = 2000;/);
  assert.match(check, /signal: AbortSignal\.timeout\(o\.timeoutMs \?\? UPDATE_TIMEOUT_MS\)/);
});

test("import graph: src/server.ts never reaches the usage module; only src/index.ts imports it", () => {
  const seen = new Set();
  const walk = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const src = readFileSync(file, "utf8");
    for (const m of src.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["'](\.{1,2}\/[^"']+)["']/g)) {
      const next = resolvePath(dirname(file), m[1]);
      if (existsSync(next)) walk(next);
    }
  };
  walk(join(ROOT, "dist", "server.js"));
  assert.ok(seen.size > 5, "walked the graph");
  assert.ok(![...seen].some((f) => f.endsWith(join("utils", "usage.js"))), "server.ts reaches usage.js");
  const importers = [];
  const scan = (d) => { for (const f of readdirSync(d, { withFileTypes: true })) { const p = join(d, f.name); if (f.isDirectory()) scan(p); else if (p.endsWith(".ts") && /utils\/usage\.js["']/.test(readFileSync(p, "utf8"))) importers.push(p.slice(ROOT.length + 1)); } };
  scan(join(ROOT, "src"));
  assert.deepEqual(importers, [join("src", "index.ts")]);
});

test("real server: a published-looking copy shows the notice in the tool result, sends one message, and stdout carries only MCP frames", async () => {
  // A copy without tsconfig.json (like the npm package), fetch replaced by a
  // preload that records calls to a file. Counting is on: DO_NOT_TRACK and
  // every CI variable are cleared for this one process.
  const copy = dir("published");
  writeFileSync(join(copy, "package.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")), private: undefined }));
  cpSync(join(ROOT, "dist"), join(copy, "dist"), { recursive: true });
  symlinkSync(join(ROOT, "node_modules"), join(copy, "node_modules"));
  assert.equal(U.buildRule(copy), "on");
  const home = dir("home");
  const brain = join(dir("proj"), ".brain");
  mkdirSync(brain, { recursive: true });
  const log = join(dir("log"), "fetch.jsonl");
  const preload = join(dir("preload"), "stub-fetch.mjs");
  writeFileSync(preload, `import { appendFileSync } from "node:fs";
globalThis.fetch = async (url, init = {}) => { appendFileSync(${JSON.stringify(log)}, JSON.stringify({ url: String(url), method: init.method, headers: init.headers, body: init.body }) + "\\n"); return new Response(null, { status: String(url).includes("/usage/ping") ? 204 : 404 }); };
`);
  const env = { ...process.env, HOME: home, BRAIN_DIR: brain, OPENAI_API_KEY: "", DO_NOT_TRACK: "" };
  for (const k of U.CI_VARS) delete env[k];
  const child = spawn(process.execPath, ["--import", pathToFileURL(preload).href, join(copy, "dist", "index.js")], { env, stdio: ["pipe", "pipe", "pipe"] }); // counting-on-by-design (temp HOME above)
  let out = "", err = "";
  child.stderr.on("data", (d) => { err += d; });
  const replies = new Map();
  child.stdout.on("data", (d) => {
    out += d;
    for (const line of out.split("\n").slice(0, -1)) { try { const m = JSON.parse(line); if (m.id) replies.set(m.id, m); } catch { /* checked below */ } }
  });
  const send = (m) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
  const wait = (id) => new Promise((ok, fail) => { const t0 = Date.now(); const tick = () => replies.has(id) ? ok(replies.get(id)) : Date.now() - t0 > 15000 ? fail(new Error(`no reply ${id}: ${err}`)) : setTimeout(tick, 20); tick(); });
  try {
    send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
    await wait(1);
    send({ method: "notifications/initialized" });
    send({ id: 2, method: "tools/call", params: { name: "focus_get", arguments: {} } });
    const r2 = await wait(2);
    send({ id: 3, method: "tools/call", params: { name: "focus_get", arguments: {} } });
    const r3 = await wait(3);
    await new Promise((ok) => setTimeout(ok, 500));
    const items2 = r2.result.content;
    assert.deepEqual(items2[items2.length - 1], { type: "text", text: NOTICE_TEXT }, "notice is the last item of the first result");
    assert.ok(!r3.result.content.some((c) => c.text === NOTICE_TEXT), "only once");
    assert.ok(err.includes(NOTICE_TEXT), "stderr copy");
    for (const line of out.split("\n").filter(Boolean)) assert.equal(JSON.parse(line).jsonrpc, "2.0", `stdout line is an MCP frame: ${line.slice(0, 80)}`);
    const calls = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((c) => c.url === U.USAGE_ENDPOINT);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].headers, { "Content-Type": "application/json", "User-Agent": "brain-os" });
    const body = JSON.parse(calls[0].body);
    assert.deepEqual(Object.keys(body), ["install_id", "version", "date"]);
    assert.equal(body.install_id, recordOf(home).id);
    assert.ok(recordOf(home).notice_shown);
  } finally {
    child.kill("SIGKILL");
  }
});

test("notice: telemetry off after the server started means the next tool result has no notice and nothing is sent", async () => {
  const rec = recorder();
  const o = onOpts({ now: clock("2026-12-01T10:00:00Z").now, send: rec.send });
  const s = await mcp(o);
  s.counter.prime();
  U.telemetryCommand("off", () => {}, o);
  for (let i = 0; i < 2; i++) { const r = await s.call(); assert.equal(r.content.length, 1); await s.counter.settled(); }
  assert.equal(rec.sent.length, 0);
  assert.equal(recordOf(o.home), null);
  await s.close();
});

test("notice: two servers started before either showed it: only one tool result carries it", async () => {
  const rec = recorder();
  const o = onOpts({ now: clock("2026-12-01T10:00:00Z").now, send: rec.send });
  const a = await mcp(o);
  const b = await mcp(o);
  a.counter.prime();
  b.counter.prime();
  const ra = await a.call();
  const rb = await b.call();
  await a.counter.settled(); await b.counter.settled();
  assert.equal([ra, rb].filter((r) => r.content.length === 2).length, 1);
  assert.equal(rec.sent.length >= 1 && rec.sent.length <= 2, true);
  assert.equal(new Set(rec.sent.map((x) => JSON.parse(x).install_id)).size, 1, "one id");
  await a.close(); await b.close();
});

test("notice: a folder that can't be written never shows the notice and never sends", { skip: process.getuid?.() === 0 && "root writes anywhere" }, async () => {
  const rec = recorder();
  const o = onOpts({ now: clock("2026-12-01T10:00:00Z").now, send: rec.send });
  mkdirSync(cfg(o.home), { recursive: true });
  chmodSync(cfg(o.home), 0o500);
  try {
    for (let start = 0; start < 2; start++) {
      const s = await mcp(o);
      s.counter.prime();
      for (let i = 0; i < 3; i++) { const r = await s.call(); assert.equal(r.content.length, 1, "no notice that can't be recorded"); await s.counter.settled(); }
      await s.close();
    }
  } finally { chmodSync(cfg(o.home), 0o700); }
  assert.equal(rec.sent.length, 0);
});

test("files: a 410 that lands after telemetry off does not bring the id back", async () => {
  const o = onOpts({ now: clock("2026-12-01T10:00:00Z").now });
  let release;
  o.send = () => new Promise((ok) => { release = () => ok(410); });
  assert.ok(U.loadOrCreate(o.home));
  writeFileSync(join(cfg(o.home), "usage.json"), JSON.stringify({ ...recordOf(o.home), notice_shown: "2026-11-30" }));
  const pending = U.cliUsage("init", [], true, () => {}, o);
  await new Promise((ok) => setTimeout(ok, 50));
  U.telemetryCommand("off", () => {}, o);
  release();
  await pending;
  assert.equal(recordOf(o.home), null, "id stays deleted");
});

test("telemetry status names the saved reason, and says when DO_NOT_TRACK just saved it", () => {
  const home = dir("home");
  const packageRoot = pkgRoot();
  let out = [];
  U.telemetryCommand("status", (l) => out.push(l), { home, env: { DO_NOT_TRACK: "1" }, packageRoot });
  assert.match(out.join("\n"), /DO_NOT_TRACK is set, so the off setting is now saved/);
  out = [];
  U.telemetryCommand("status", (l) => out.push(l), { home, env: {}, packageRoot });
  assert.match(out[0], /off \(saved because DO_NOT_TRACK was set\)/);
  const h2 = dir("home");
  U.markDevCheckout(pkgRoot(undefined, { "tsconfig.json": "{}" }), h2);
  out = [];
  U.telemetryCommand("status", (l) => out.push(l), { home: h2, env: {}, packageRoot });
  assert.match(out[0], /off \(saved by setup from a development checkout\)/);
});

test("CLI: a published copy's bin with piped stdout makes no id and sends nothing; DO_NOT_TRACK on any command saves the off setting", () => {
  const copy = dir("published-bin");
  writeFileSync(join(copy, "package.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")), private: undefined }));
  cpSync(join(ROOT, "dist"), join(copy, "dist"), { recursive: true });
  cpSync(join(ROOT, "bin"), join(copy, "bin"), { recursive: true });
  cpSync(join(ROOT, "templates"), join(copy, "templates"), { recursive: true });
  symlinkSync(join(ROOT, "node_modules"), join(copy, "node_modules"));
  const home = dir("home");
  const log = join(dir("log"), "fetch.jsonl");
  const preload = join(dir("preload"), "stub-fetch.mjs");
  writeFileSync(preload, `import { appendFileSync } from "node:fs";\nglobalThis.fetch = async (url) => { appendFileSync(${JSON.stringify(log)}, String(url) + "\\n"); return new Response(null, { status: 204 }); };\n`);
  const env = { ...process.env, HOME: home, DO_NOT_TRACK: "" };
  for (const k of U.CI_VARS) delete env[k];
  const proj = dir("proj");
  const r = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, join(copy, "bin", "brain-os.js"), "init", proj, "--minimal"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30000 }); // counting-on-by-design (temp HOME)
  assert.equal(r.status, 0, r.stderr);
  assert.equal(recordOf(home), null, "no terminal: no id");
  assert.ok(!existsSync(log) || !readFileSync(log, "utf8").includes("/usage/ping"), "no terminal: nothing sent");
  assert.ok(!r.stdout.includes(NOTICE_TEXT));
  const st = spawnSync(process.execPath, [join(copy, "bin", "brain-os.js"), "telemetry", "status"], { env: { ...env, DO_NOT_TRACK: "1" }, encoding: "utf8", timeout: 30000 }); // HOME is the temp one in env
  assert.equal(st.status, 0, st.stderr);
  assert.match(st.stdout, /DO_NOT_TRACK is set, so the off setting is now saved/, "the real CLI says it just saved it");
  rmSync(join(cfg(home), "usage-off"));
  const d = spawnSync(process.execPath, [join(copy, "bin", "brain-os.js"), "reconcile", "--check", proj], { env: { ...env, DO_NOT_TRACK: "1" }, encoding: "utf8", timeout: 30000 }); // HOME is the temp one in env
  assert.equal(d.status, 0, d.stderr);
  assert.equal(readFileSync(join(cfg(home), "usage-off"), "utf8").trim(), "do_not_track");
});

test("tests: every spawn of node or the MCP entry in tests/ sets DO_NOT_TRACK to 1, and BrainOS entry points get a temp HOME", () => {
  const offenders = [];
  for (const f of readdirSync(join(ROOT, "tests")).filter((x) => x.endsWith(".mjs"))) {
    const lines = readFileSync(join(ROOT, "tests", f), "utf8").split("\n");
    lines.forEach((l, i) => {
      if (!/\b(spawn|spawnSync|execFile|execFileSync|fork)\(\s*(process\.execPath|"\/bin\/sh"|"node")/.test(l)) return;
      // The one process that must count (the real-server test) is named on its line.
      if (l.includes("// counting-on-by-design")) return;
      // The call and its options, which may run over a few lines.
      const call = lines.slice(i, i + 5).join("\n");
      if (!/DO_NOT_TRACK: "1"/.test(call)) offenders.push(`${f}:${i + 1} DO_NOT_TRACK`);
      // Anything that runs BrainOS itself would save the off marker in the home folder.
      if (/BIN\b|launcher|mcp\.sh|index\.js|brain-os\.js|"serve"/.test(call) && !/\bHOME\b/.test(call)) offenders.push(`${f}:${i + 1} HOME`);
    });
  }
  assert.deepEqual(offenders, []);
});
