// The class test for the strict project scope guard: against
// the stdio tool set, walk every registered tool and resource; each tool has a
// call shape or a written exemption (a new tool in neither table fails). No
// answer may carry a foreign marker in the linked state or any doubt state.
// Control: with the guard off the same walk must find one.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { makeFixture, seed, connect, useStubEmbeddings, FOREIGN, BENCH_ACTION, cleanup } from "./helpers/scope-guard-fixture.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const P = makeFixture("brain-scope-class-");
await seed(P);
await useStubEmbeddings();
after(() => cleanup(P));

const CALLS = {
  entity_read: [{}],
  context_resolve: [{ user_message: "implement the late fee change" }, { user_message: "continue" }],
  decision_check: [{ proposed_action: BENCH_ACTION }],
  focus_get: [{}, { max_results: 3 }],
  pattern_detect: [{}, { scope: "deep" }],
  memory_check: [{}],
  semantic_recall: [{ query: "late fee monthly membership", max_results: 20 }, { query: "late fee", source_kind: "session" }],
  audit_log: [{}, { last_n: 200 }],
  wrap_check: [{}],
  decision_review: [{}],
  session_bootstrap: [{}],
  risk_assess: [{ proposed_action: "npm publish" }],
  rules_read: [{}],
};
const EXEMPT = {
  plan_read: "requires entity_id (named)",
  action_guard: "reads nothing (pure policy table)",
  operational_state_check: "reads a repo path the caller names (explicit target)",
  project_evidence_scan: "reads a repo path the caller names (explicit target)",
  entity_update: "write, explicit target", decision_log: "write, explicit target", decision_refresh: "write, explicit target",
  memory_commit: "write, explicit target", plan_set: "write, explicit target", plan_add: "write, explicit target", plan_advance: "write, explicit target",
  wrap_prepare: "write, explicit target", wrap_auto: "write, explicit target", wrap_close: "write, explicit target", wrap_undo: "write, explicit target",
  rule_set: "write (stages a proposal), explicit target",
  // lossless wrap
  staged_list: "requires entity_id (named), through guardRead",
  staged_answer: "write, explicit target (one held item by id)",
  wrap_skip_unread: "write, explicit target",
};

async function walk(c) {
  const texts = [];
  for (const t of (await c.client.listTools()).tools) {
    assert.ok(CALLS[t.name] || EXEMPT[t.name], `${t.name} is registered but has neither a call shape nor an exemption`);
    for (const args of CALLS[t.name] ?? []) texts.push([`${t.name} ${JSON.stringify(args)}`, await c.call(t.name, args)]);
  }
  for (const r of (await c.client.listResources()).resources) texts.push([r.uri, (await c.client.readResource({ uri: r.uri })).contents.map((x) => x.text).join("\n")]);
  let prompts = [];
  try { prompts = (await c.client.listPrompts()).prompts; } catch { prompts = []; }
  for (const p of prompts) texts.push([`prompt ${p.name}`, JSON.stringify(await c.client.getPrompt({ name: p.name, arguments: Object.fromEntries((p.arguments ?? []).map((a) => [a.name, "late fee"])) }))]);
  return texts;
}
// roots_mixed names the session's own open projects on purpose: ids only, in read_scope.projects.
const ownProjects = (t) => t.replace(/"projects": \[[^\]]*\]/g, "");
const leaks = (texts) => texts.map(([l, t]) => [l, ownProjects(t)]).filter(([, t]) => FOREIGN.test(t)).map(([label, t]) => `${label}: ${t.match(FOREIGN)[0]}`);

test("scope-guard class test: the linked folder, every tool, resource and prompt, no foreign marker", async () => {
  const c = await connect({ roots: [P.TIDE] });
  try {
    assert.deepEqual(leaks(await walk(c)), []);
    assert.match(await c.call("entity_read", { all_projects: true }), /Kestrel/, "the seed is reachable");
  } finally { await c.close(); }
});

test("scope-guard class test: every doubt state reads nothing, never a clear decision_check", async () => {
  const states = [
    ["store_mismatch", { roots: [P.MISMATCH] }],
    ["project_missing", { roots: [P.GHOST] }],
    ["roots_mixed", { roots: [P.TIDE, P.KEST] }],
    ["worktree_unlinked", { roots: [P.NESTED] }],
    ["routed_unlinked", { roots: [P.LOOSE], guard: { routed: true } }],
    ...["ambiguous", "store_missing", "repo_mismatch", "git_unavailable"].map((s) => [s, { roots: [P.TIDE], guard: { resolve: () => ({ status: s }) } }]),
    ["roots_unavailable", { roots: [P.TIDE], guard: { rootsCapability: () => "roots", roots: () => new Promise(() => {}), rootsTimeoutMs: 30 } }],
    ["store_nested", { roots: [P.TIDE], guard: { routed: true, resolve: () => ({ status: "ok", entry: { path: P.ROOT, entity_id: "tidewater", store: P.OTHER, kind: "git", confirmed_at: "x" } }) } }],
  ];
  for (const [status, opts] of states) {
    const c = await connect(opts);
    try {
      assert.deepEqual(leaks(await walk(c)), [], status);
      const d = await c.json("decision_check", { proposed_action: BENCH_ACTION });
      assert.equal(d.status, "caution", status);
      assert.equal(d.scope_unconfirmed, true, status);
      const r = await c.json("context_resolve", { user_message: "implement the late fee change" });
      assert.equal(r.entity_id, null, status);
      assert.deepEqual(r.candidates, [], status);
      assert.equal(r.read_scope?.unconfirmed, true, status);
    } finally { await c.close(); }
  }
  const mapFile = join(P.CONFIG, "workspaces.json");
  const good = readFileSync(mapFile, "utf8");
  writeFileSync(mapFile, "{ not json");
  const c = await connect({ roots: [P.TIDE] });
  try {
    assert.deepEqual(leaks(await walk(c)), [], "map_unreadable");
    assert.equal((await c.json("decision_check", { proposed_action: BENCH_ACTION })).status, "caution");
  } finally { await c.close(); writeFileSync(mapFile, good); }
});

const MUST_LEAK_OFF = ["entity_read", "decision_check", "focus_get", "pattern_detect", "memory_check", "semantic_recall", "audit_log", "wrap_check", "decision_review", "rules_read", "brain://status"];

test("scope-guard class test control: with the guard off every read tool finds the foreign project", async () => {
  const c = await connect({ roots: [P.TIDE], guard: false });
  try {
    const leaked = new Set(leaks(await walk(c)).map((l) => l.split(" ")[0].replace(/:$/, "")));
    assert.deepEqual(MUST_LEAK_OFF.filter((t) => !leaked.has(t)), [], "these call shapes return nothing foreign even without the guard");
  } finally { await c.close(); }
});

test("source: every whole-store read is in a guarded or allow-listed file; guarded handlers go through guardRead", () => {
  const ALLOW = new Set(["project-scope.ts", "context-resolve.ts", "decision-log.ts", "decision-refresh.ts", "entity-update.ts", "memory-commit.ts", "plan-update.ts", "wrap-ledger.ts", "risk-assess.ts", "action-guard.ts", "brain-setup.ts", "project-evidence-scan.ts", "operational-state-check.ts",
    // stageRule reads one decision by explicit id; readRules is reached only through rules_read's guardRead (local-tools.ts).
    "standing-rules-tools.ts",
    // lossless wrap: writers by explicit target (one project, one held item or decision by id).
    "staged.ts", "decision-human.ts"]);
  const GUARDED = new Set(["entity-read.ts", "decision-check.ts", "focus-get.ts", "pattern-detect.ts", "memory-check.ts", "semantic-recall.ts", "audit-read.ts", "wrap-check.ts", "decision-review.ts", "status.ts"]);
  const READS = /\b(listEntities\(\)|getDecisions\(|getPatterns\(\)|readAuditLog\(\)|semanticRecall\(|listJsonFiles\()/;
  const offenders = [];
  for (const dir of ["tools", "resources"]) for (const f of readdirSync(join(ROOT, "src", dir)).filter((x) => x.endsWith(".ts"))) {
    if (ALLOW.has(f) || GUARDED.has(f)) continue;
    if (READS.test(readFileSync(join(ROOT, "src", dir, f), "utf8"))) offenders.push(`src/${dir}/${f}`);
  }
  assert.deepEqual(offenders, []);
  const server = readFileSync(join(ROOT, "src", "server.ts"), "utf8");
  for (const fn of ["readAllEntities(", "checkDecision(", "getFocus(", "detectPatterns(", "checkMemory(", "recallByMeaning(", "readAuditLog(", "checkWrapStatus(", "reviewDecisions(", "generateStatusBrief("]) {
    const at = server.indexOf(fn, server.indexOf("export function registerTools"));
    assert.ok(at > 0, fn);
    assert.ok(/guardRead\(|scopedContext\(/.test(server.slice(Math.max(0, at - 2500), at)), `${fn} is not reached through guardRead`);
  }
  const local = readFileSync(join(ROOT, "src", "local-tools.ts"), "utf8");
  const rr = local.indexOf("readRules(", local.indexOf('"rules_read"'));
  assert.ok(rr > 0 && /guardRead\(/.test(local.slice(rr - 1200, rr)), "rules_read goes through guardRead");
  const index = readFileSync(join(ROOT, "src", "index.ts"), "utf8");
  assert.match(index, /const sessionProject = sessionProjectFor\(server, adapter\)/);
  assert.match(index, /registerTools\(server, adapter, \{ sessionProject \}\)/);
  assert.match(index, /registerLocalTools\(server, \{ sessionProject \}\)/);
});
