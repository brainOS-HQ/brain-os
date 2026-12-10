// Telling the user about a newer BrainOS: one registry check per UTC day,
// cached; one line in the start note or session_bootstrap at most once a day;
// off with DO_NOT_TRACK, a CI marker or in a development checkout. Every case
// runs on a temp home folder with an injected registry (never the network).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "brainos-update-")));
after(() => rmSync(ROOT, { recursive: true, force: true }));

// The hook and session_bootstrap fixtures read the folder links from here.
const REPO = join(ROOT, "repo");
const BRAIN = join(REPO, ".brain");
process.env.BRAIN_DIR = BRAIN;
process.env.BRAIN_OS_CONFIG_DIR = join(ROOT, "config");
delete process.env.BRAIN_EMBEDDINGS;

const U = await import("../dist/utils/update-check.js");

let n = 0;
const fresh = () => { const d = join(ROOT, `case-${++n}`); mkdirSync(join(d, "home"), { recursive: true }); mkdirSync(join(d, "pkg"), { recursive: true }); writeFileSync(join(d, "pkg", "package.json"), JSON.stringify({ version: "0.12.0" })); return d; };
const day = (iso) => () => new Date(iso);
const D1 = day("2026-12-08T10:00:00Z");
const D1_LATE = day("2026-12-08T23:59:00Z");
const D2 = day("2026-12-09T00:01:00Z");

/** A fake registry: answers `body` (or throws), and counts the calls. */
function registry(body, status = 200) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    if (body instanceof Error) throw body;
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  };
  return { fetch, calls };
}
const opts = (d, extra = {}) => ({ home: join(d, "home"), packageRoot: join(d, "pkg"), env: {}, now: D1, ...extra });
const cache = (d) => JSON.parse(readFileSync(join(d, "home", ".config", "brain-os", "update-check.json"), "utf8"));
const seed = (d, c) => { mkdirSync(join(d, "home", ".config", "brain-os"), { recursive: true }); writeFileSync(join(d, "home", ".config", "brain-os", "update-check.json"), typeof c === "string" ? c : JSON.stringify({ v: 1, checked_day: null, latest: null, shown_day: null, ...c })); };

const SETUP_LINE = "BrainOS 0.12.1 is available. To update, run npx brain-os@latest setup in this project folder (and in each other folder you set up), then restart your AI tool.";
const SERVE_LINE = "BrainOS 0.12.1 is available. To update, run npx brain-os@latest serve, then restart your AI tool.";

test("a newer release: checked once, cached, then one line (setup wording when routed)", async () => {
  const d = fresh();
  const reg = registry({ name: "brain-os", version: "0.12.1" });
  assert.equal(await U.refreshUpdateCache(opts(d, { fetch: reg.fetch })), "checked");
  assert.equal(reg.calls.length, 1);
  assert.equal(reg.calls[0].url, "https://registry.npmjs.org/brain-os/latest");
  assert.equal(reg.calls[0].init.redirect, "error");
  assert.ok(reg.calls[0].init.signal, "the request has a timeout");
  assert.deepEqual(cache(d), { v: 1, checked_day: "2026-12-08", latest: "0.12.1", shown_day: null });
  assert.equal(U.newerCached(opts(d)), "0.12.1");
  assert.equal(U.takeUpdateLine({ ...opts(d), routed: true }), SETUP_LINE);
});

test("the wording: setup for an install made by setup, serve for a plain npx install", () => {
  assert.equal(U.UPDATE_LINE("0.12.1", true), SETUP_LINE);
  assert.equal(U.UPDATE_LINE("0.12.1", false), SERVE_LINE);
  const d = fresh();
  seed(d, { checked_day: "2026-12-08", latest: "0.12.1" });
  assert.equal(U.takeUpdateLine({ ...opts(d), routed: false }), SERVE_LINE);
});

test("once a day: the registry is asked once per UTC day, the line shown once per UTC day", async () => {
  const d = fresh();
  const reg = registry({ version: "0.12.1" });
  await U.refreshUpdateCache(opts(d, { fetch: reg.fetch }));
  assert.equal(await U.refreshUpdateCache(opts(d, { fetch: reg.fetch, now: D1_LATE })), "fresh");
  assert.equal(reg.calls.length, 1, "no second request the same day");
  assert.ok(U.takeUpdateLine({ ...opts(d), routed: true }));
  assert.equal(U.takeUpdateLine({ ...opts(d, { now: D1_LATE }), routed: true }), null, "shown already today");
  assert.equal(U.pendingUpdateLine({ ...opts(d, { now: D1_LATE }), routed: true }), null);
  assert.equal(U.newerCached(opts(d, { now: D1_LATE })), "0.12.1", "stderr and setup --check still know");
  // the next UTC day: one new request, and the line once more
  assert.equal(await U.refreshUpdateCache(opts(d, { fetch: reg.fetch, now: D2 })), "checked");
  assert.equal(reg.calls.length, 2);
  assert.equal(U.takeUpdateLine({ ...opts(d, { now: D2 }), routed: true }), SETUP_LINE);
});

test("equal, older, pre-release or garbage versions give no line", async () => {
  for (const v of ["0.12.0", "0.11.2", "0.13.0-rc.1", "garbage", "1.0.0; rm -rf /", "", 12]) {
    const d = fresh();
    const r = await U.refreshUpdateCache(opts(d, { fetch: registry({ version: v }).fetch }));
    assert.equal(U.takeUpdateLine({ ...opts(d), routed: true }), null, String(v));
    assert.equal(U.newerCached(opts(d)), null, String(v));
    if (v === "0.12.0" || v === "0.11.2") assert.equal(r, "checked");
    else assert.equal(r, "failed", `${v}: a malformed answer is never cached`);
  }
});

test("offline, an error status, a bad body or a timeout: silent, nothing cached, no retry the same day", async () => {
  for (const reg of [registry(new TypeError("fetch failed")), registry({ version: "0.12.1" }, 503), registry("{not json")]) {
    const d = fresh();
    assert.equal(await U.refreshUpdateCache(opts(d, { fetch: reg.fetch })), "failed");
    assert.equal(cache(d).latest, null);
    assert.equal(cache(d).checked_day, "2026-12-08");
    assert.equal(await U.refreshUpdateCache(opts(d, { fetch: reg.fetch })), "fresh");
    assert.equal(reg.calls.length, 1);
    assert.equal(U.takeUpdateLine({ ...opts(d), routed: true }), null);
  }
  // a registry that never answers: given up at the timeout
  const d = fresh();
  // AbortSignal.timeout() holds nothing open, so on Node 18 to 22 an empty event
  // loop cancels the test; the interval stands in for the socket a real fetch keeps.
  const hang = (url, init) => new Promise((_, fail) => {
    const keep = setInterval(() => {}, 1000);
    init.signal.addEventListener("abort", () => { clearInterval(keep); fail(init.signal.reason); }, { once: true });
  });
  const t0 = Date.now();
  assert.equal(await U.refreshUpdateCache(opts(d, { fetch: hang, timeoutMs: 50 })), "failed");
  assert.ok(Date.now() - t0 < 2000);
  assert.equal(U.UPDATE_TIMEOUT_MS, 2000);
});

test("DO_NOT_TRACK, a saved DO_NOT_TRACK, a CI marker or a development checkout: no request and no line", async () => {
  const cases = [
    { env: { DO_NOT_TRACK: "1" } },
    { env: { CI: "true" } },
    { env: { GITHUB_ACTIONS: "true" } },
    { saved: true },
    { checkout: true },
  ];
  for (const c of cases) {
    const d = fresh();
    seed(d, { checked_day: "2026-12-07", latest: "0.12.1" }); // an older cache would show a line if the switch were ignored
    if (c.saved) writeFileSync(join(d, "home", ".config", "brain-os", "usage-off"), "do_not_track\n");
    if (c.checkout) writeFileSync(join(d, "pkg", "tsconfig.json"), "{}");
    const reg = registry({ version: "0.12.1" });
    const o = opts(d, { fetch: reg.fetch, ...(c.env ? { env: c.env } : {}) });
    assert.equal(await U.refreshUpdateCache(o), "off", JSON.stringify(c));
    assert.equal(reg.calls.length, 0, JSON.stringify(c));
    assert.equal(U.takeUpdateLine({ ...o, routed: true }), null, JSON.stringify(c));
    assert.equal(U.newerCached(o), null, JSON.stringify(c));
  }
  // DO_NOT_TRACK=0 and an unrelated usage-off reason do not switch it off
  const d = fresh();
  seed(d, {});
  writeFileSync(join(d, "home", ".config", "brain-os", "usage-off"), "user\n");
  assert.equal(await U.refreshUpdateCache(opts(d, { env: { DO_NOT_TRACK: "0" }, fetch: registry({ version: "0.12.1" }).fetch })), "checked");
});

test("a malformed cache is ignored and rebuilt, never trusted", async () => {
  const bad = ["{not json", "[]", "null", JSON.stringify({ v: 2, checked_day: "2026-12-08", latest: "9.9.9", shown_day: null }), JSON.stringify({ v: 1, checked_day: "today", latest: "0.12.1", shown_day: null }), JSON.stringify({ v: 1, checked_day: "2026-12-08", latest: "0.12.1 now", shown_day: null })];
  for (const b of bad) {
    const d = fresh();
    seed(d, b);
    assert.equal(U.readUpdateCache(join(d, "home")), null, b);
    assert.equal(U.takeUpdateLine({ ...opts(d), routed: true }), null, b);
    const reg = registry({ version: "0.12.1" });
    assert.equal(await U.refreshUpdateCache(opts(d, { fetch: reg.fetch })), "checked", b);
    assert.equal(U.takeUpdateLine({ ...opts(d), routed: true }), SETUP_LINE, b);
  }
});

test("setup --check names the version, and a newer one from the cache", () => {
  assert.equal(U.CHECK_VERSION("0.12.0", null), "Version: 0.12.0");
  assert.equal(U.CHECK_VERSION("0.12.0", "0.12.1"), "Version: 0.12.0 (0.12.1 is available; run npx brain-os@latest setup in this project folder)");
});

// ── The start note (hook) and session_bootstrap ─────────────────────────────

const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const { runHook } = await import("../dist/hooks.js");
const wm = await import("../dist/utils/workspace-map.js");
const { updateEntity } = await import("../dist/tools/entity-update.js");
const { createLocalJsonAdapter } = await import("../dist/storage/local-json.js");

async function linkedRepo() {
  rmSync(REPO, { recursive: true, force: true });
  rmSync(join(ROOT, "config"), { recursive: true, force: true });
  for (const sub of ["entities", "decisions", "sessions", "patterns"]) mkdirSync(join(BRAIN, sub), { recursive: true });
  writeFileSync(join(BRAIN, "decisions", "decisions.json"), "[]");
  writeFileSync(join(REPO, ".gitignore"), ".brain/\n");
  const git = (...a) => execFileSync("git", ["-C", REPO, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: gitEnv });
  git("init", "-q"); git("add", ".gitignore"); git("commit", "-q", "-m", "init");
  wm.writeMap({ version: 1, entries: [{ path: REPO, entity_id: "proj", store: BRAIN, kind: "git", repo: wm.repoIdentity(REPO), confirmed_at: "x" }] });
  await updateEntity("proj", { name: "Proj", next_move: "finish the tests" }, { storage: createLocalJsonAdapter() });
}
const start = (sid) => JSON.stringify({ session_id: sid, transcript_path: "/x.jsonl", cwd: REPO, hook_event_name: "SessionStart", source: "startup" });

test("the start note: one line for the user, once a day, from the cache only", async () => {
  await linkedRepo();
  const d = fresh();
  seed(d, { checked_day: "2026-12-08", latest: "0.12.1" });
  const now = new Date("2026-12-08T10:00:00Z");
  // route A: the tool shows it
  const a = JSON.parse(runHook("claude-code", start("s1"), { now, route: "A", updateCheck: opts(d) }));
  assert.ok(a.systemMessage.split("\n").includes(SETUP_LINE), a.systemMessage);
  assert.ok(!a.hookSpecificOutput.additionalContext.includes(SETUP_LINE), "route A: not repeated in the agent text");
  assert.equal(cache(d).shown_day, "2026-12-08");
  // a second session the same day: no line
  const again = JSON.parse(runHook("claude-code", start("s2"), { now: new Date("2026-12-08T11:00:00Z"), route: "A", updateCheck: opts(d) }));
  assert.ok(!(again.systemMessage ?? "").includes("is available"));
  // the next day, route B: a "show" line in the agent text
  const b = JSON.parse(runHook("claude-code", start("s3"), { now: new Date("2026-12-09T09:00:00Z"), updateCheck: opts(d, { now: D2 }) }));
  assert.ok(b.hookSpecificOutput.additionalContext.includes(JSON.stringify({ kind: "show", text: SETUP_LINE })), b.hookSpecificOutput.additionalContext);
  // nothing newer: nothing
  const d2 = fresh();
  seed(d2, { checked_day: "2026-12-08", latest: "0.12.0" });
  const c = JSON.parse(runHook("claude-code", start("s4"), { now, route: "A", updateCheck: opts(d2) }));
  assert.ok(!(c.systemMessage ?? "").includes("is available"));
});

test("session_bootstrap: the line in the record (setup wording when routed), or after the one line for an unlinked folder", async () => {
  await linkedRepo();
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { registerLocalTools } = await import("../dist/local-tools.js");
  const call = async (d, cwd, routed) => {
    const server = new McpServer({ name: "t", version: "0" });
    registerLocalTools(server, { roots: async () => [cwd], updateCheck: opts(d) });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: "t", version: "0" });
    await client.connect(ct);
    const was = process.env.BRAIN_OS_ROUTED;
    if (routed) process.env.BRAIN_OS_ROUTED = "1"; else delete process.env.BRAIN_OS_ROUTED;
    try {
      const r = await client.callTool({ name: "session_bootstrap", arguments: { cwd } });
      return r.content[0].text;
    } finally {
      if (was === undefined) delete process.env.BRAIN_OS_ROUTED; else process.env.BRAIN_OS_ROUTED = was;
      await client.close();
    }
  };
  const d = fresh();
  seed(d, { checked_day: "2026-12-08", latest: "0.12.1" });
  const linked = await call(d, REPO, true);
  assert.ok(linked.includes(JSON.stringify({ kind: "show", text: SETUP_LINE })), linked);
  assert.ok(!(await call(d, REPO, true)).includes("is available"), "once a day");
  const plain = fresh();
  seed(plain, { checked_day: "2026-12-08", latest: "0.12.1" });
  const away = join(ROOT, "unlinked");
  mkdirSync(away, { recursive: true });
  const text = await call(plain, away, false);
  assert.ok(text.split("\n").includes(SERVE_LINE), text);
});

test("the cache file lives in the BrainOS config folder and holds no id or path", async () => {
  const d = fresh();
  await U.refreshUpdateCache(opts(d, { fetch: registry({ version: "0.12.1" }).fetch }));
  assert.ok(existsSync(join(d, "home", ".config", "brain-os", "update-check.json")));
  assert.deepEqual(Object.keys(cache(d)).sort(), ["checked_day", "latest", "shown_day", "v"]);
});

// ── Marked only when shown, the start report, what is sent, size limits ──

/** session_bootstrap through a real MCP client; `args` beyond cwd (report: "start"). */
async function callBootstrap(d, cwd, args = {}) {
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { registerLocalTools } = await import("../dist/local-tools.js");
  const server = new McpServer({ name: "t", version: "0" });
  registerLocalTools(server, { roots: async () => [cwd], updateCheck: opts(d) });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "t", version: "0" });
  await client.connect(ct);
  const was = process.env.BRAIN_OS_ROUTED;
  process.env.BRAIN_OS_ROUTED = "1";
  try {
    return (await client.callTool({ name: "session_bootstrap", arguments: { cwd, ...args } })).content[0].text;
  } finally {
    if (was === undefined) delete process.env.BRAIN_OS_ROUTED; else process.env.BRAIN_OS_ROUTED = was;
    await client.close();
  }
}
const LONG_BLOCKER = `Waiting on the vendor ${"and the contract review ".repeat(140)}`;

test("a start note whose pack leaves the line out does not count it as shown; the next session shows it", async () => {
  await linkedRepo();
  await updateEntity("proj", { blocked: LONG_BLOCKER }, { storage: createLocalJsonAdapter() });
  const d = fresh();
  seed(d, { checked_day: "2026-12-08", latest: "0.12.1" });
  const now = new Date("2026-12-08T10:00:00Z");
  const a = JSON.parse(runHook("claude-code", start("drop-1"), { now, route: "A", updateCheck: opts(d) }));
  assert.ok(!JSON.stringify(a).includes("is available"), "the pack had no room: no line");
  assert.equal(cache(d).shown_day, null, "not counted as shown");
  // the blocker is shorter now: the next session the same day shows the line, and only then counts it
  await updateEntity("proj", { blocked: "Waiting on the vendor" }, { storage: createLocalJsonAdapter() });
  const b = JSON.parse(runHook("claude-code", start("drop-2"), { now: new Date("2026-12-08T11:00:00Z"), route: "A", updateCheck: opts(d) }));
  assert.ok(b.systemMessage.split("\n").includes(SETUP_LINE), b.systemMessage);
  assert.equal(cache(d).shown_day, "2026-12-08");
});

test("session_bootstrap whose pack leaves the line out does not count it as shown", async () => {
  await linkedRepo();
  await updateEntity("proj", { blocked: LONG_BLOCKER }, { storage: createLocalJsonAdapter() });
  const d = fresh();
  seed(d, { checked_day: "2026-12-08", latest: "0.12.1" });
  assert.ok(!(await callBootstrap(d, REPO)).includes("is available"));
  assert.equal(cache(d).shown_day, null);
  await updateEntity("proj", { blocked: "Waiting on the vendor" }, { storage: createLocalJsonAdapter() });
  assert.ok((await callBootstrap(d, REPO)).includes(JSON.stringify({ kind: "show", text: SETUP_LINE })));
  assert.equal(cache(d).shown_day, "2026-12-08");
});

test("the start report: the line is an update_available data line, counted as shown once emitted, and start.md says to show it", async () => {
  await linkedRepo();
  const d = fresh();
  seed(d, { checked_day: "2026-12-08", latest: "0.12.1" });
  const text = await callBootstrap(d, REPO, { report: "start" });
  assert.ok(text.includes(JSON.stringify({ kind: "update_available", text: SETUP_LINE })), text);
  assert.equal(cache(d).shown_day, "2026-12-08");
  assert.ok(!(await callBootstrap(d, REPO, { report: "start" })).includes('{"kind":"update_available"'), "once a day");
  // the report's own steps (returned with the record) tell the agent what to do with it
  const startMd = readFileSync(new URL("../templates/commands/start.md", import.meta.url), "utf8");
  const block = startMd.slice(startMd.indexOf("<!-- start-report:begin -->"));
  assert.match(block, /An "update_available" line is shown to the person as given, as the last line of the report: the `\[<update_available line>\]` slot in the output format\./);
  // the format block has that slot, after the counts line
  const fmt = block.slice(block.indexOf("## Output format"), block.indexOf("## Rules"));
  assert.match(fmt, /\[\+ <n> more open items, <n> decisions to revisit\. Say show all\.\]\n\[<update_available line>\]\n```/);
  assert.ok(text.includes('An "update_available" line is shown to the person as given'), "the instructions came back with the record");
});

test("the request sends nothing about this copy: a plain GET, exactly two headers, no body", async () => {
  const d = fresh();
  const reg = registry({ version: "0.12.1" });
  await U.refreshUpdateCache(opts(d, { fetch: reg.fetch }));
  const { init } = reg.calls[0];
  assert.ok(init.method === undefined || init.method === "GET", String(init.method));
  assert.equal(init.body, undefined);
  assert.deepEqual(init.headers, { Accept: "application/json", "User-Agent": "brain-os" });
  assert.deepEqual(Object.keys(init).sort(), ["headers", "redirect", "signal"]);
  assert.ok(!reg.calls[0].url.includes("?"), "no query string");
});

test("hooks never make the request: no refresh in the hook code, and a stale cache with a live fetch stays untouched", async () => {
  const src = readFileSync(new URL("../src/hooks.ts", import.meta.url), "utf8");
  assert.ok(!/refreshUpdateCache|\bfetch\s*\(/.test(src), "hooks.ts neither refreshes nor fetches");
  await linkedRepo();
  const d = fresh();
  seed(d, { checked_day: "2026-12-01", latest: "0.12.1" });
  const real = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error("no network in a hook"); };
  try {
    runHook("claude-code", start("nofetch"), { now: new Date("2026-12-08T10:00:00Z"), route: "A", updateCheck: opts(d) });
  } finally { globalThis.fetch = real; }
  assert.equal(calls, 0);
  assert.equal(cache(d).checked_day, "2026-12-01", "the hook never marks a check");
});

test("the cache is written 0600 in a 0700 folder, by a temp file and rename: no temp left, a failed write keeps the old file", async () => {
  const { statSync, readdirSync, chmodSync } = await import("node:fs");
  const d = fresh();
  await U.refreshUpdateCache(opts(d, { fetch: registry({ version: "0.12.1" }).fetch }));
  const dir = join(d, "home", ".config", "brain-os");
  assert.equal(statSync(join(dir, "update-check.json")).mode & 0o777, 0o600);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith(".tmp")), []);
  const before = readFileSync(join(dir, "update-check.json"), "utf8");
  chmodSync(dir, 0o500); // no new file can be made: the temp file fails, the rename never happens
  try {
    assert.equal(U.markUpdateShown(opts(d)), false);
    assert.equal(U.offerUpdateLine({ ...opts(d), routed: true }), null, "an unwritable cache offers no line (it could never be marked)");
  } finally { chmodSync(dir, 0o700); }
  assert.equal(readFileSync(join(dir, "update-check.json"), "utf8"), before, "the old file is whole");
  assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith(".tmp")), []);
});

test("size limits: a large answer is not read past 64 KB, and an over-long version is refused", async () => {
  assert.equal(U.UPDATE_MAX_BODY_BYTES, 64 * 1024);
  // declared too large: refused before reading
  const d1 = fresh();
  const big = { fetch: async () => new Response("{}", { headers: { "content-length": String(10 * 1024 * 1024) } }) };
  assert.equal(await U.refreshUpdateCache(opts(d1, big)), "failed");
  // no length given, the stream keeps coming: reading stops at the cap. It ends
  // after 1 MB, so a read without the cap fails here instead of never returning.
  const d2 = fresh();
  let pulled = 0;
  const endless = new ReadableStream({ pull(c) { if (pulled >= 1024 * 1024) return c.close(); pulled += 16 * 1024; c.enqueue(new Uint8Array(16 * 1024).fill(32)); } });
  assert.equal(await U.refreshUpdateCache(opts(d2, { fetch: async () => new Response(endless) })), "failed");
  assert.ok(pulled <= 96 * 1024, `stopped near the cap (${pulled} bytes pulled)`);
  // a version with too many digits is never cached, and a cached one is ignored
  for (const v of [`1.0.${"9".repeat(5000)}`, "1234567890.0.0", "0.0.1234567890"]) {
    const d = fresh();
    assert.equal(await U.refreshUpdateCache(opts(d, { fetch: registry({ version: v }).fetch })), "failed", v.slice(0, 20));
    assert.equal(cache(d).latest, null);
    seed(d, { checked_day: "2026-12-08", latest: v });
    assert.equal(U.readUpdateCache(join(d, "home")), null);
    assert.equal(U.offerUpdateLine({ ...opts(d), routed: true }), null);
  }
  // nine digits a part is still fine
  const ok = fresh();
  assert.equal(await U.refreshUpdateCache(opts(ok, { fetch: registry({ version: "123456789.0.0" }).fetch })), "checked");
});

test("session_bootstrap's hints say it may write (it records the day the update line was shown)", async () => {
  await linkedRepo();
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { registerLocalTools } = await import("../dist/local-tools.js");
  const server = new McpServer({ name: "t", version: "0" });
  registerLocalTools(server, { roots: async () => [REPO] });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "t", version: "0" });
  await client.connect(ct);
  try {
    const t = (await client.listTools()).tools.find((x) => x.name === "session_bootstrap");
    assert.equal(t.annotations.readOnlyHint, false);
    assert.equal(t.annotations.idempotentHint, false);
    assert.equal(t.annotations.destructiveHint, false);
    assert.ok(!t.description.includes("Read-only"), t.description);
  } finally { await client.close(); }
});
