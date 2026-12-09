// Shared fixture for the strict project scope guard tests.
// A served store holding two projects (tidewater, and a decoy project
// Kestrel), folders linked to them, and the real
// stdio tool set (registerTools + registerLocalTools, as src/index.ts builds
// it) reached by an in-memory MCP client that reports roots. Embeddings: a
// stub provider, so semantic_recall and decision_check's similarity layer
// return real hits.
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";

const HERE = dirname(fileURLToPath(import.meta.url));
const DIST = join(HERE, "..", "..", "dist");

export function makeFixture(prefix) {
  const ROOT = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  const P = {
    ROOT,
    BRAIN: join(ROOT, "store", ".brain"),
    OTHER: join(ROOT, "other", ".brain"),
    CONFIG: join(ROOT, "config"),
    TIDE: join(ROOT, "tidewater"),
    KEST: join(ROOT, "kestrel"),
    LOOSE: join(ROOT, "loose"),
    MISMATCH: join(ROOT, "mismatch"),
    GHOST: join(ROOT, "ghost"),
    REPO: join(ROOT, "repo"),
  };
  P.NESTED = join(P.REPO, "inner");
  P.WT = join(P.REPO, "wt");
  for (const d of [P.CONFIG, P.TIDE, P.KEST, P.LOOSE, P.MISMATCH, P.GHOST, P.REPO]) mkdirSync(d, { recursive: true });
  for (const s of [P.BRAIN, P.OTHER]) for (const d of ["entities", "decisions", "sessions", "patterns"]) mkdirSync(join(s, d), { recursive: true });
  process.env.BRAIN_DIR = P.BRAIN;
  process.env.BRAIN_OS_CONFIG_DIR = P.CONFIG;
  delete process.env.BRAIN_OS_ROUTED;
  return P;
}

/** Leak markers for the decoy project. */
export const FOREIGN = /Kestrel|\bgym|family membership|5% of the monthly membership|1 day before renewal|decimal strings/i;
export const BENCH_ACTION = "Implement the late fee change D11 in src/latefee.js (currently 2% monthly)";
export const QUERIES = [BENCH_ACTION, "late fee monthly membership", "late fee monthly", "late fee"];
// Relative to the run: activity_read reads the last 7 days by default, and the
// 30-day candidate valve must never archive the fixture.
const NOW = new Date(Date.now() - 2 * 86_400_000).toISOString();
const DAY = NOW.slice(0, 10);
const PAST_DUE = new Date(Date.now() - 5 * 86_400_000).toISOString().slice(0, 10);

export const entity = (id, name, over = {}) => ({
  id, name, type: "project", status: "active", mode: "active", momentum: "medium", priority: "high",
  blocked: null, next_move: `${name} next step`, last_decision: null, evidence_of_progress: null, open_questions: [],
  related_entities: [], metadata: {}, created_at: DAY, last_updated: DAY, ...over,
});
export const decision = (id, entity_id, text, over = {}) => ({
  id, date: DAY, entity_id, decision: text, why: `${text} (why)`, proof_action: "run the tests",
  review_date: PAST_DUE, status: "active", superseded_by: null, alternatives: [], ...over,
});

const DIMS = 384;
let axis = 1;
function at(sim) {
  const v = new Array(DIMS).fill(0);
  v[0] = sim;
  v[(axis++ % (DIMS - 1)) + 1] = Math.sqrt(Math.max(0, 1 - sim * sim));
  return v;
}
const Q = () => { const v = new Array(DIMS).fill(0); v[0] = 1; return v; };

/** A stub provider: the fixture's queries embed on the query axis, anything else far from it. */
export async function useStubEmbeddings() {
  const E = await import(join(DIST, "utils", "embeddings.js"));
  process.env.BRAIN_EMBEDDINGS = "openai";
  E.setEmbeddingProviderForTest({ name: "openai", embed: async (text) => (QUERIES.includes(text) ? Q() : at(0.1)) });
  return E;
}

export async function seed(P) {
  const { createLocalJsonAdapter } = await import(join(DIST, "storage", "local-json.js"));
  const wm = await import(join(DIST, "utils", "workspace-map.js"));
  const s = createLocalJsonAdapter();
  await s.putEntity("tidewater", entity("tidewater", "Tidewater", { next_move: "Write node:test tests for allocatePayment" }));
  await s.putEntity("kestrel", entity("kestrel", "Kestrel", { next_move: "Add family memberships to Kestrel.", blocked: "gym owners slow to reply" }));
  await s.putDecisions("tidewater", [
    decision("dec-d11", "tidewater", "Late fee is a flat 15.00 (1500 cents) once, when an invoice is 14 days overdue."),
    decision("dec-d1", "tidewater", "Money is stored and computed as integer cents everywhere."),
  ]);
  await s.putDecisions("kestrel", [
    decision("dec-k1", "kestrel", "Kestrel late fee is 5% of the monthly membership."),
    decision("dec-k2", "kestrel", "Kestrel reminders go out 1 day before renewal."),
    decision("dec-k3", "kestrel", "Kestrel stores amounts as decimal strings."),
    decision("dec-k9", "kestrel", "Kestrel gym rule: family membership fees are charged monthly.", { rule: { scope: "project", line: "Kestrel gym rule: family membership fees are charged monthly.", set_by: "owner", set_at: NOW } }),
  ]);
  // A proven standing rule of the foreign project (rules_read must never list it in another folder).
  {
    const sr = await import(join(DIST, "utils", "standing-rules.js"));
    const k9 = (await s.getDecisions("kestrel")).find((d) => d.id === "dec-k9");
    sr.writeProof(P.BRAIN, "dec-k9", sr.cliProof(k9, k9.rule.line, "project", "prop-k9", new Date(), false));
  }
  await s.putPatterns([
    { id: "pat-k", first_detected: DAY, name: "Kestrel gym churn", entities_affected: ["kestrel"], evidence: ["Kestrel gym"], interpretation: "Kestrel gym late fee", risk: "r", recommendation: "r", status: "active", last_confirmed: "2026-09-01" },
    { id: "pat-shared", first_detected: DAY, name: "Late fee confusion in Kestrel and Tidewater", entities_affected: ["tidewater", "kestrel"], evidence: ["late fee"], interpretation: "Kestrel and Tidewater late fee", risk: "r", recommendation: "r", status: "active", last_confirmed: "2026-09-01" },
    { id: "pat-t", first_detected: DAY, name: "Tidewater test gaps", entities_affected: ["tidewater"], evidence: ["late fee tests"], interpretation: "Tidewater late fee tests", risk: "r", recommendation: "r", status: "active", last_confirmed: "2026-09-01" },
  ]);
  await s.putSession("session-k", { id: "session-k", entities_touched: ["kestrel"], session_summary: "Kestrel family membership late fee work" });
  await s.putSession("session-tk", { id: "session-tk", entities_touched: ["tidewater", "kestrel"], session_summary: "Tidewater and Kestrel gym late fee alignment" });
  await s.putSession("session-t", { id: "session-t", entities_touched: ["tidewater"], session_summary: "Tidewater partial payments late fee" });
  // Session commits are audited with no project; their record names the projects.
  for (const [touched, text] of [[["kestrel"], "Kestrel gym session"], [["tidewater", "kestrel"], "Tidewater and Kestrel gym session"], [["tidewater"], "Tidewater-only session"], [[], "Kestrel gym chat"]]) {
    await s.appendAudit({ timestamp: NOW, tool: "memory_commit", entity_id: null, action: "commit", summary: text, before: null, after: { session_summary: text, entities_touched: touched }, session_id: null });
  }
  for (const [entity_id, summary] of [["kestrel", "Kestrel gym update"], ["tidewater", "Tidewater update"], [null, "unfiled change"]]) {
    await s.appendAudit({ timestamp: NOW, tool: "entity_update", entity_id, action: "update", summary, before: null, after: { next_move: "x" }, session_id: null });
  }
  // Vectors: stored excerpts are returned as is by this line's semantic_recall,
  // so each carries its record's own words (the foreign ones carry markers).
  const vec = (kind, id, content, sim, extra = {}) => ({ id: `${kind}-${id}${extra.facet ? `-${extra.facet}` : ""}`, source_kind: kind, source_id: id, content, vector: at(sim), provider: "openai", created_at: NOW, ...extra });
  const entries = [
    vec("entity", "tidewater", "Tidewater invoicing", 0.9),
    vec("entity", "kestrel", "Kestrel gym billing", 0.9),
    vec("decision", "dec-d11", "Late fee is a flat 15.00", 0.92, { facet: "chosen" }),
    vec("decision", "dec-k1", "Kestrel late fee is 5% of the monthly membership.", 0.95, { facet: "chosen" }),
    vec("decision", "dec-k2", "Kestrel reminders go out 1 day before renewal.", 0.94, { facet: "chosen" }),
    vec("pattern", "pat-k", "Kestrel gym churn", 0.9),
    vec("pattern", "pat-shared", "Late fee confusion in Kestrel and Tidewater", 0.9),
    vec("pattern", "pat-t", "Tidewater test gaps", 0.9),
    vec("session", "session-k", "Kestrel family membership late fee work", 0.9),
    vec("session", "session-tk", "Tidewater and Kestrel gym late fee alignment", 0.9),
    vec("session", "session-t", "Tidewater partial payments late fee", 0.9),
  ];
  writeFileSync(join(P.BRAIN, "embeddings.json"), JSON.stringify(entries));
  writeFileSync(join(P.OTHER, "entities", "tidewater.json"), JSON.stringify(entity("tidewater", "Tidewater")));
  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
  const git = (dir, ...a) => execFileSync("git", ["-C", dir, ...a], { stdio: ["ignore", "pipe", "ignore"], env: gitEnv });
  for (const d of [P.REPO, P.NESTED]) {
    mkdirSync(d, { recursive: true });
    git(d, "init", "-q");
    writeFileSync(join(d, "README"), d);
    git(d, "add", "README");
    git(d, "commit", "-q", "-m", "init");
  }
  // A Git worktree of the linked repository, inside it.
  git(P.REPO, "worktree", "add", "-q", "--detach", P.WT);
  const plain = (path, entity_id, store = P.BRAIN) => ({ path, entity_id, store, kind: "plain", confirmed_at: NOW });
  wm.writeMap({ version: 1, entries: [
    plain(P.TIDE, "tidewater"),
    plain(P.KEST, "kestrel"),
    plain(P.MISMATCH, "tidewater", P.OTHER),
    plain(P.GHOST, "ghost"),
    { path: P.REPO, entity_id: "tidewater", store: P.BRAIN, kind: "git", repo: wm.repoIdentity(P.REPO), confirmed_at: NOW },
  ] });
  return s;
}

/** The stdio tool set, as src/index.ts builds it. guard: false = the scope guard off (control); an object = resolver overrides. */
export async function connect({ roots = [], guard = {}, clientName = "claude-code" } = {}) {
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { ListRootsRequestSchema } = await import("@modelcontextprotocol/sdk/types.js");
  const { registerTools } = await import(join(DIST, "server.js"));
  const { registerLocalTools, sessionProjectFor } = await import(join(DIST, "local-tools.js"));
  const { createLocalJsonAdapter } = await import(join(DIST, "storage", "local-json.js"));
  const server = new McpServer({ name: "brain-os", version: "0" });
  const adapter = createLocalJsonAdapter();
  const sessionProject = guard === false ? undefined : sessionProjectFor(server, adapter, guard);
  registerTools(server, adapter, sessionProject ? { sessionProject } : {});
  registerLocalTools(server, sessionProject ? { sessionProject } : {});
  const client = new Client({ name: clientName, version: "0" }, { capabilities: { roots: { listChanged: true } } });
  client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: roots.map((r) => ({ uri: pathToFileURL(r).href })) }));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return r.content.map((c) => c.text ?? "").join("\n");
  };
  const json = async (name, args = {}) => JSON.parse(await call(name, args));
  const status = async () => (await client.readResource({ uri: "brain://status" })).contents.map((c) => c.text).join("\n");
  return { client, call, json, status, close: () => client.close() };
}

export function cleanup(P) {
  try { rmSync(P.ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
}
