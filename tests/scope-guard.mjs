// Strict project scope guard. One test per requirement;
// the walk over every tool and resource is tests/scope-guard-class.mjs.
// Includes a replay of a decision_check call made with no project named.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync, utimesSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { makeFixture, seed, connect, useStubEmbeddings, FOREIGN, BENCH_ACTION, cleanup } from "./helpers/scope-guard-fixture.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const P = makeFixture("brain-scope-guard-");
await seed(P);
const E = await useStubEmbeddings();
const { createSessionResolver } = await import("../dist/utils/session-project.js");
const scope = await import("../dist/tools/project-scope.js");
const { link } = await import("../dist/utils/link.js");
after(() => cleanup(P));

const inTide = () => connect({ roots: [P.TIDE] });
const clean = (label, text) => assert.ok(!FOREIGN.test(text), `${label} leaked: ${text.match(FOREIGN)?.[0]} in ${text.slice(0, 400)}`);
const linkedScope = (r) => assert.deepEqual(r.read_scope, { project: "tidewater", note: "Read for this folder's linked project only." });

// ── the session resolver ─────────────────────────────────────────────────────
const res = (status, entity_id, store = P.BRAIN) => ({ status, ...(entity_id ? { entry: { path: "/x", entity_id, store, kind: "plain", confirmed_at: "x" } } : {}) });
const resolver = (over = {}) => createSessionResolver({
  roots: over.rootsFn ?? (async () => over.roots ?? null),
  rootsCapability: () => over.cap ?? "roots",
  servedStore: () => P.BRAIN,
  projectExists: async (id) => (over.exists ?? ["tidewater", "kestrel"]).includes(id),
  resolve: (d) => { over.calls && over.calls.push(d); return (over.table ?? {})[d] ?? { status: "unlinked" }; },
  cwd: () => over.cwd ?? "/cwd",
  mapFile: () => over.mapFile ?? join(P.CONFIG, "workspaces.json"),
  routed: over.routed ?? false,
  now: over.now, ttlMs: over.ttlMs, rootsTimeoutMs: over.rootsTimeoutMs ?? 100,
});

test("session: roots win over cwd; no roots capability or an empty list = the working folder", async () => {
  const t = { "/a": res("ok", "tidewater"), "/b": res("ok", "kestrel") };
  assert.deepEqual(await resolver({ roots: ["/a"], cwd: "/b", table: t }).get(), { status: "ok", entityId: "tidewater" });
  assert.equal((await resolver({ cap: "none", cwd: "/b", table: t }).get()).entityId, "kestrel");
  assert.equal((await resolver({ roots: [], cwd: "/b", table: t }).get()).entityId, "kestrel");
});

test("session: multi-root rules", async () => {
  const t = { "/t": res("ok", "tidewater"), "/t2": res("ok", "tidewater"), "/k": res("ok", "kestrel"), "/w": res("worktree_unlinked", "tidewater") };
  const get = async (roots, extra = {}) => resolver({ roots, table: t, ...extra }).get();
  assert.deepEqual(await get(["/t", "/t2"]), { status: "ok", entityId: "tidewater" });
  assert.deepEqual(await get(["/t", "/k"]), { status: "roots_mixed", projects: ["kestrel", "tidewater"] });
  assert.deepEqual(await get(["/t", "/w"]), { status: "worktree_unlinked" });
  assert.deepEqual(await get(["/u", "/t"]), { status: "ok", entityId: "tidewater" });
  assert.deepEqual(await get(["/u"]), { status: "unlinked" });
  assert.deepEqual(await get(["/u"], { routed: true }), { status: "routed_unlinked" });
});

test("session: store_mismatch, store_nested, project_missing", async () => {
  assert.deepEqual(await resolver({ roots: ["/m"], table: { "/m": res("ok", "tidewater", P.OTHER) } }).get(), { status: "store_mismatch" });
  assert.deepEqual(await resolver({ roots: ["/g"], table: { "/g": res("ok", "ghost") } }).get(), { status: "project_missing" });
  const nested = { "/r": { status: "ok", entry: { path: P.ROOT, entity_id: "tidewater", store: P.OTHER, kind: "git", confirmed_at: "x" } } };
  assert.deepEqual(await resolver({ roots: ["/r"], table: nested, routed: true }).get(), { status: "store_nested" });
});

test("session: no answer or a failed roots request fails narrow; a known answer is reused; asked again", async () => {
  assert.deepEqual(await resolver({ rootsFn: () => new Promise(() => {}), rootsTimeoutMs: 30 }).get(), { status: "roots_unavailable" });
  let fail = true;
  const r = resolver({ cap: "roots_list_changed", rootsFn: async () => { if (fail) throw new Error("x"); return ["/t"]; }, table: { "/t": res("ok", "tidewater") } });
  assert.deepEqual(await r.get(), { status: "roots_unavailable" });
  fail = false;
  assert.equal((await r.get()).status, "ok");
  fail = true;
  r.rootsChanged();
  assert.equal((await r.get()).status, "roots_unavailable", "after a change notice the old roots are out of date");
});

test("session: cache picks up a new link and keeps the last ok over one slow git call", async () => {
  const mapFile = join(P.ROOT, "cache-map.json");
  writeFileSync(mapFile, "{}");
  let clock = 1_000;
  const calls = [];
  const table = { "/t": res("ok", "tidewater") };
  const r = resolver({ roots: ["/t"], table, mapFile, calls, now: () => clock, ttlMs: 5_000 });
  await r.get(); await r.get();
  assert.equal(calls.length, 1);
  table["/t"] = res("ok", "kestrel");
  writeFileSync(mapFile, '{"changed": true}');
  utimesSync(mapFile, new Date(), new Date(Date.now() + 10_000));
  assert.equal((await r.get()).entityId, "kestrel");
  clock += 6_000;
  table["/t"] = { status: "git_unavailable" };
  assert.equal((await r.get()).status, "ok");
  clock += 20_000;
  assert.equal((await r.get()).status, "git_unavailable");
});

test("session: no env value sets the session project; a tool's cwd never moves the scope", async () => {
  const src = readFileSync(join(ROOT, "src", "utils", "session-project.ts"), "utf8") + readFileSync(join(ROOT, "src", "tools", "project-scope.ts"), "utf8");
  assert.ok(!/process\.env/.test(src));
  assert.ok(!/input\.cwd/.test(src));
  const c = await inTide();
  try { assert.deepEqual((await c.json("entity_read", { cwd: P.KEST })).entities.map((e) => e.id), ["tidewater"]); } finally { await c.close(); }
});

// ── every surface in a linked folder ─────────────────────────────────────────
test("status: linked folder shows only its project", async () => {
  const c = await inTide();
  try {
    const s = await c.status();
    clean("brain://status", s);
    assert.match(s, /Scope: this folder's linked project only\./);
  } finally { await c.close(); }
});

test("scope-guard: every read surface in a linked folder never returns another project", async () => {
  const c = await inTide();
  try {
    for (const [name, args] of [
      ["entity_read", {}], ["decision_check", { proposed_action: BENCH_ACTION }], ["focus_get", {}], ["pattern_detect", {}], ["memory_check", {}],
      ["semantic_recall", { query: "late fee monthly membership", max_results: 20 }], ["semantic_recall", { query: "late fee", source_kind: "session" }],
      ["audit_log", {}], ["wrap_check", {}], ["decision_review", {}], ["context_resolve", { user_message: "implement the late fee change" }],
    ]) {
      const text = await c.call(name, args);
      clean(`${name} ${JSON.stringify(args)}`, text);
      if (name !== "context_resolve") assert.match(text, /"read_scope"/, name);
    }
  } finally { await c.close(); }
});

test("decision_check: a call with no project named has no Kestrel; all_projects keeps K1 apart, status unchanged; keywords only too", async () => {
  const c = await inTide();
  try {
    const plain = await c.json("decision_check", { proposed_action: BENCH_ACTION });
    clean("decision_check", JSON.stringify(plain));
    linkedScope(plain);
    const all = await c.json("decision_check", { proposed_action: BENCH_ACTION, all_projects: true });
    assert.equal(all.status, plain.status);
    assert.ok(all.other_projects?.some((x) => x.decision_id === "dec-k1" && x.entity_id === "kestrel"), JSON.stringify(all).slice(0, 500));
    assert.ok(!all.conflicts.some((x) => x.decision_id === "dec-k1"));
  } finally { await c.close(); }
  E.setEmbeddingProviderForTest(null);
  delete process.env.BRAIN_EMBEDDINGS;
  const k = await inTide();
  try { clean("decision_check keywords", await k.call("decision_check", { proposed_action: BENCH_ACTION })); } finally { await k.close(); await useStubEmbeddings(); }
});

test("decision_check blocked is caution, never clear; naming a project still works", async () => {
  const c = await connect({ roots: [P.MISMATCH] });
  try {
    const r = await c.json("decision_check", { proposed_action: BENCH_ACTION });
    assert.equal(r.status, "caution");
    assert.equal(r.scope_unconfirmed, true);
    assert.deepEqual(r.conflicts, []);
    assert.ok((await c.json("decision_check", { proposed_action: BENCH_ACTION, entity_id: "tidewater" })).conflicts.some((x) => x.decision_id === "dec-d11"));
  } finally { await c.close(); }
});

test("all_projects in a doubt state reads every project, says the link is unconfirmed, names each decision's project", async () => {
  const c = await connect({ roots: [P.NESTED] });
  try {
    const d = await c.json("decision_check", { proposed_action: BENCH_ACTION, all_projects: true });
    for (const row of [...d.conflicts, ...d.review_triggered]) assert.ok(row.entity_id, JSON.stringify(row));
    assert.equal(d.read_scope.unconfirmed, true);
    const e = await c.json("entity_read", { all_projects: true });
    assert.ok(e.entities.some((x) => x.id === "kestrel"));
    assert.equal(e.read_scope.unconfirmed, true);
  } finally { await c.close(); }
});

test("entity_read total, audit total and patterns are scoped", async () => {
  const c = await inTide();
  try {
    const e = await c.json("entity_read");
    assert.deepEqual(e.entities.map((x) => x.id), ["tidewater"]);
    linkedScope(e);
    const a = await c.json("audit_log");
    assert.ok(a.entries.every((x) => x.entity_id !== "kestrel"));
    const p = await c.json("pattern_detect");
    assert.deepEqual(p.existing_patterns.map((x) => x.name), ["Tidewater test gaps"]);
  } finally { await c.close(); }
});

test("semantic: foreign hits above the linked one never push it out of the page; a two-project session is left out", async () => {
  const c = await inTide();
  try {
    const r = await c.json("semantic_recall", { query: "late fee monthly membership", source_kind: "decision", max_results: 1 });
    assert.deepEqual(r.results.map((h) => h.source_id), ["dec-d11"]);
    const s = await c.json("semantic_recall", { query: "late fee", source_kind: "session" });
    assert.deepEqual(s.results.map((h) => h.source_id), ["session-t"]);
  } finally { await c.close(); }
});

test("focus_get and context_resolve in a linked folder; a project the user names wins", async () => {
  const c = await inTide();
  try {
    const f = await c.json("focus_get");
    assert.deepEqual(f.priorities.map((p) => p.entity_id), ["tidewater"]);
    const g = await c.json("focus_get", { all_projects: true });
    assert.ok(g.priorities.some((p) => p.entity_id === "kestrel"));
    assert.equal((await c.json("context_resolve", { user_message: "log this on Kestrel" })).entity_id, "kestrel");
    const plain = await c.json("context_resolve", { user_message: "continue the work" });
    assert.equal(plain.signal, "linked_folder");
    assert.deepEqual(plain.candidates, []);
    const upd = await c.call("entity_update", { entity_id: "kestrel", updates: { evidence_of_progress: "checked" }, context_hint: "record progress" });
    assert.ok(!/mismatch/i.test(upd), upd.slice(0, 300));
  } finally { await c.close(); }
});

test("review: outside count, no names", async () => {
  const c = await inTide();
  try {
    const d = await c.json("decision_review");
    assert.ok(d.outside_scope_count >= 3);
    clean("decision_review", JSON.stringify(d));
  } finally { await c.close(); }
});

test("view: writes pass through; reads are the project's", async () => {
  const writes = [];
  const view = scope.scopedStorage({ putDecisions: async (id) => { writes.push(id); }, getDecisions: async () => [{ id: "a", entity_id: "tidewater" }, { id: "b", entity_id: "kestrel" }] }, "tidewater");
  await view.putDecisions("kestrel", []);
  assert.deepEqual(writes, ["kestrel"]);
  assert.deepEqual((await view.getDecisions()).map((d) => d.id), ["a"]);
  assert.deepEqual(await view.getDecisions("kestrel"), []);
});

test("audit_log: a session line of another project is never returned in a linked folder", async () => {
  const c = await inTide();
  try {
    const r = await c.json("audit_log", { last_n: 200 });
    clean("audit_log", JSON.stringify(r));
    const sums = r.entries.map((e) => JSON.stringify(e));
    assert.ok(sums.some((t) => t.includes("Tidewater-only session")), "the project's own session line is kept");
    assert.ok(sums.some((t) => t.includes("unfiled change")), "a line with no project at all is kept");
  } finally { await c.close(); }
});

test("templates: portfolio commands pass all_projects; per-project ones name the project", () => {
  const agents = readFileSync(join(ROOT, "templates", "agent-instructions", "AGENTS.md"), "utf8");
  for (const row of ["`brain` (no arg)", "`retro`", "`patterns`", "`graph`", "How are my projects doing?"]) {
    const line = agents.split("\n").find((l) => l.includes(row));
    assert.ok(line && /all_projects=true/.test(line), `AGENTS.md row ${row} passes all_projects`);
  }
  for (const f of ["brain.md", "graph.md", "patterns.md", "retro.md"]) {
    const t = readFileSync(join(ROOT, "templates", "commands", f), "utf8");
    assert.ok(!/(entity_read|pattern_detect|memory_check)\(\)/.test(t), f);
    assert.match(t, /all_projects/, f);
  }
  assert.match(readFileSync(join(ROOT, "templates", "commands", "queue.md"), "utf8"), /entity_read\(all_projects=true\)/);
  assert.match(readFileSync(join(ROOT, "templates", "commands", "reconcile.md"), "utf8"), /all_projects=true/);
  assert.match(readFileSync(join(ROOT, "templates", "commands", "strategy.md"), "utf8"), /semantic_recall\(query=<the question>, entity_id\)/);
});

test("tool list: all_projects only with the guard", async () => {
  const on = await inTide();
  const off = await connect({ roots: [P.TIDE], guard: false });
  try {
    const lOn = (await on.client.listTools()).tools;
    const lOff = (await off.client.listTools()).tools;
    for (const n of ["entity_read", "decision_check", "focus_get", "pattern_detect", "memory_check", "semantic_recall", "audit_log", "wrap_check", "decision_review"]) {
      assert.ok(lOn.find((x) => x.name === n).inputSchema.properties.all_projects, n);
      assert.ok(!lOff.find((x) => x.name === n).inputSchema.properties.all_projects, n);
    }
  } finally { await on.close(); await off.close(); }
});

test("link --store: links to a project in another store; refuses a non-store and an unknown project; the guard resolves it ok", async () => {
  const folder = join(P.ROOT, "studio");
  mkdirSync(folder, { recursive: true });
  const said = [];
  const yes = async () => true;
  assert.match((await link("tidewater", folder, yes, (l) => said.push(l), undefined, { store: P.TIDE })).message, /Not a BrainOS store/);
  assert.match((await link("nope", folder, yes, (l) => said.push(l), undefined, { store: P.BRAIN })).message, /No project "nope"/);
  const ok = await link("tidewater", folder, yes, (l) => said.push(l), undefined, { store: P.BRAIN });
  assert.equal(ok.ok, true, said.join("\n"));
  const c = await connect({ roots: [folder] });
  try { linkedScope(await c.json("entity_read")); } finally { await c.close(); }
});

test("unlinked folder: the whole view, no read_scope", async () => {
  const c = await connect({ roots: [P.LOOSE] });
  try {
    const e = await c.json("entity_read");
    assert.ok(e.entities.some((x) => x.id === "kestrel") && e.entities.some((x) => x.id === "tidewater"));
    assert.equal(e.read_scope, undefined);
    const d = await c.json("decision_check", { proposed_action: BENCH_ACTION });
    assert.ok(d.conflicts.some((x) => x.decision_id === "dec-k1"), "unchanged: every decision is checked");
  } finally { await c.close(); }
});

test("wrap_check: a wrap that touched this project and another still marks the boundary, without its text", async () => {
  const { createLocalJsonAdapter } = await import("../dist/storage/local-json.js");
  const s = createLocalJsonAdapter();
  const at = (ms) => new Date(Date.now() - ms).toISOString();
  await s.appendAudit({ timestamp: at(60_000), tool: "entity_update", entity_id: "tidewater", action: "update", summary: "Tidewater step", before: null, after: { next_move: "y" }, session_id: null });
  await s.appendAudit({ timestamp: at(30_000), tool: "memory_commit", entity_id: null, action: "commit", summary: "Tidewater and Kestrel gym wrap", before: null, after: { session_summary: "Tidewater and Kestrel gym wrap", entities_touched: ["tidewater", "kestrel"] }, session_id: null });
  const c = await inTide();
  try {
    const w = await c.json("wrap_check");
    assert.equal(w.unwrapped_count, 0, JSON.stringify(w));
    assert.ok(w.last_wrap_at);
    clean("audit_log", await c.call("audit_log", { last_n: 200 }));
  } finally { await c.close(); }
});

test("audit_log: checks typed in another folder never reach a linked folder's log", async () => {
  const k = await connect({ roots: [P.KEST] });
  try {
    await k.call("risk_assess", { proposed_action: "delete the Kestrel family membership table" });
    await k.call("action_guard", { assessment: { risk_level: "high", boundary_crossed: "destructive", reversibility: "irreversible", requires_confirmation: true, risk_reasons: ["x"], pre_filter_skipped: false }, action_type: "drop the Kestrel gym table" });
  } finally { await k.close(); }
  const u = await connect({ roots: [P.LOOSE] });
  try { await u.call("decision_check", { proposed_action: "Kestrel gym pricing change" }); } finally { await u.close(); }
  const t = await inTide();
  try {
    await t.call("decision_check", { proposed_action: BENCH_ACTION, all_projects: true });
    await t.call("risk_assess", { proposed_action: "npm publish the tidewater package" });
    const r = await t.call("audit_log", { last_n: 200 });
    clean("audit_log", r);
    assert.match(r, /npm publish the tidewater package/, "the folder's own check is kept");
  } finally { await t.close(); }
});

test("view: a JSON null line is counted, never a crash", async () => {
  const view = scope.scopedStorage({ readAuditLog: async () => 'null\n{"entity_id":"tidewater","tool":"x"}\n' }, "tidewater");
  assert.equal((await view.readAuditLog()).split("\n").length, 2);
});

// ── worktrees and mixed roots ────────────────────────────────────────────────

test("worktree: a worktree of the linked repo reads that project only; a nested repo with its own common dir reads nothing", async () => {
  const wt = await connect({ roots: [P.WT] });
  try {
    assert.deepEqual((await wt.json("entity_read")).entities.map((e) => e.id), ["tidewater"]);
    const d = await wt.json("decision_check", { proposed_action: BENCH_ACTION });
    assert.ok(d.conflicts.some((x) => x.decision_id === "dec-d11"), "the linked project's decisions are read");
    clean("worktree decision_check", JSON.stringify(d));
  } finally { await wt.close(); }
  const nested = await connect({ roots: [P.NESTED] });
  try {
    const d = await nested.json("decision_check", { proposed_action: BENCH_ACTION });
    assert.equal(d.status, "caution");
    assert.deepEqual(d.conflicts, []);
    assert.deepEqual((await nested.json("entity_read")).entities, []);
  } finally { await nested.close(); }
});

test("roots_mixed: reads nothing and asks which project; naming one reads it; all_projects reads both", async () => {
  const { ROOTS_MIXED } = await import("../dist/utils/scope-notices.js");
  const c = await connect({ roots: [P.TIDE, P.KEST] });
  try {
    const e = await c.json("entity_read");
    assert.deepEqual(e.entities, []);
    assert.equal(e.read_scope.note, ROOTS_MIXED);
    assert.deepEqual(e.read_scope.projects, ["kestrel", "tidewater"]);
    const d = await c.json("decision_check", { proposed_action: BENCH_ACTION });
    assert.equal(d.status, "caution");
    assert.equal(d.guidance, ROOTS_MIXED);
    const named = await c.json("decision_check", { proposed_action: BENCH_ACTION, entity_id: "kestrel" });
    assert.ok(named.conflicts.some((x) => x.decision_id === "dec-k1"));
    assert.ok(!named.conflicts.some((x) => x.decision_id === "dec-d11"), "only the named project");
    const all = await c.json("entity_read", { all_projects: true });
    for (const id of ["kestrel", "tidewater"]) assert.ok(all.entities.some((x) => x.id === id), id);
  } finally { await c.close(); }
});

test("rules_read: a linked folder lists its project's and everywhere rules, never another project's; a doubt state lists none; all_projects lists all", async () => {
  const sr = await import("../dist/utils/standing-rules.js");
  const { createLocalJsonAdapter } = await import("../dist/storage/local-json.js");
  const s = createLocalJsonAdapter();
  const at = new Date().toISOString();
  const rules = [
    ["dec-rt-0001", "tidewater", "Tidewater invoices stay in cents.", "project"],
    ["dec-rk-0001", "kestrel", "Kestrel gym fees are monthly.", "project"],
    ["dec-re-0001", "kestrel", "Always ask before deleting data.", "everywhere"],
  ];
  for (const [id, entity_id, text, scope] of rules) {
    const d = { id, date: "2026-11-30", entity_id, decision: text, why: "w", proof_action: "p", review_date: "2027-01-01", status: "active", superseded_by: null, rule: { scope, line: text, set_by: "owner", set_at: at } };
    await s.putDecisions(entity_id, [...(await s.getDecisions(entity_id)), d]);
    sr.writeProof(P.BRAIN, id, sr.cliProof(d, text, scope, `prop-${id}`, new Date(), false));
  }
  const ids = (r) => r.rules.map((x) => x.id).sort();
  const t = await inTide();
  try {
    const r = await t.json("rules_read");
    assert.deepEqual(ids(r), ["dec-re-0001", "dec-rt-0001"]);
    assert.ok(!JSON.stringify(r.rules).includes("gym"));
    const all = await t.json("rules_read", { all_projects: true });
    for (const id of ["dec-re-0001", "dec-rk-0001", "dec-rt-0001", "dec-k9"]) assert.ok(ids(all).includes(id), id);
  } finally { await t.close(); }
  const d = await connect({ roots: [P.MISMATCH] });
  try {
    const r = await d.json("rules_read");
    assert.deepEqual(r.rules, []);
    assert.equal(r.read_scope.unconfirmed, true);
  } finally { await d.close(); }
});

test("rules_read by id follows the folder's reach; rule_set remove never echoes a line", async () => {
  // A foreign plain decision (dec-k1) and a foreign rule (dec-k9).
  const t = await inTide();
  try {
    for (const id of ["dec-k1", "dec-k9"]) {
      const text = await t.call("rules_read", { id });
      clean(`rules_read ${id} in the linked folder`, text);
    }
    const own = await t.json("rules_read", { id: "dec-rt-0001" });
    assert.equal(own.id, "dec-rt-0001", "the folder's own rule is answered");
    const wide = await t.json("rules_read", { id: "dec-k1", all_projects: true });
    assert.equal(wide.entity_id, "kestrel", "all_projects reads any decision by id");
    const staged = await t.json("rule_set", { decision_id: "dec-k9", remove: true });
    assert.equal(staged.status, "staged");
    assert.equal(staged.line, undefined, "a removal names no line");
    clean("rule_set remove", JSON.stringify(staged));
  } finally { await t.close(); }
  const d = await connect({ roots: [P.MISMATCH] });
  try {
    const r = await d.call("rules_read", { id: "dec-k1" });
    clean("rules_read by id in a doubt folder", r);
    assert.equal(JSON.parse(r).found, false);
  } finally { await d.close(); }
});
