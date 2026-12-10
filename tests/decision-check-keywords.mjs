// decision_check with the keyword topic matcher wired in. No embeddings key.
// Every check runs on the local store. The pure matcher cases are in
// tests/decision-keywords.mjs.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BRAIN = mkdtempSync(join(tmpdir(), "brain-dc-keywords-"));
process.env.BRAIN_DIR = BRAIN;
// The local store writes into existing folders (as the other tests set up).
for (const d of ["entities", "decisions", "sessions", "patterns"]) mkdirSync(join(BRAIN, d), { recursive: true });
delete process.env.BRAIN_EMBEDDINGS;
after(() => rmSync(BRAIN, { recursive: true, force: true }));

const { checkDecision } = await import("../dist/tools/decision-check.js");
const { readAllEntities, LIST_DECISION_CHARS } = await import("../dist/tools/entity-read.js");
const { createLocalJsonAdapter } = await import("../dist/storage/local-json.js");
const { scanProjectEvidence, AGENTS_TEMPLATE_BEGIN, AGENTS_TEMPLATE_END } = await import("../dist/tools/project-evidence-scan.js");
const entity = (id, name, metadata = {}, extra = {}) => ({
  id, name, type: "project", status: "active", mode: "active", momentum: "medium", priority: "medium",
  blocked: null, next_move: "", last_decision: null, evidence_of_progress: null, open_questions: [],
  related_entities: [], metadata, created_at: "2026-11-20", last_updated: "2026-11-20", ...extra,
});
const dec = (id, entityId, decision, extra = {}) => ({
  id, date: "2026-11-20", entity_id: entityId, decision, why: "because", proof_action: "check it",
  review_date: "2027-01-01", status: "active", superseded_by: null, ...extra,
});

let n = 0;
/** Runs decision_check over the records, in a fresh local id space. */
async function run({ entities, decisions, action, entityId }) {
  const tag = `k${++n}`;
  const rename = (id) => `${tag}-${id}`;
  const storage = createLocalJsonAdapter();
  for (const e of entities) {
    const md = { ...e.metadata, ...(e.metadata.parent_entity ? { parent_entity: rename(e.metadata.parent_entity) } : {}) };
    await storage.putEntity(rename(e.id), { ...e, id: rename(e.id), metadata: md });
  }
  const byEntity = new Map();
  for (const d of decisions) byEntity.set(d.entity_id, [...(byEntity.get(d.entity_id) ?? []), { ...d, id: rename(d.id), entity_id: rename(d.entity_id) }]);
  for (const [eid, list] of byEntity) await storage.putDecisions(rename(eid), list);
  const r = await checkDecision({ proposed_action: action, ...(entityId ? { entity_id: rename(entityId) } : {}) }, { storage });
  return JSON.parse(JSON.stringify(r).replaceAll(`${tag}-`, ""));
}

const TALLY = entity("tallybook", "Tallybook");
const CSV = dec("dec-001", "tallybook", "Postpone CSV export until after the 1.0 launch", {
  why: "The import format isn't stable yet.",
  alternatives: [{ option: "Ship a basic CSV export now", rejected_because: "The import format isn't stable yet" }],
  chosen_direction: "Leave CSV export out of 1.0 and revisit after launch, once the import format is stable",
  invalidate_if: ["Work begins on CSV export before the 1.0 launch"],
});
const DEMO_PHRASES = [
  "Let's add CSV export to the app. Plan the first step.",
  "Add CSV export to Tallybook and define the first implementation step",
  "Begin planning and implementing CSV export now",
  "Set Tallybook's first implementation step for CSV export: define the exported columns and add a focused export function/CLI behavior with a regression test using temporary expense data.",
  "Export the data as CSV",
  "Add a CSV download button",
  "Build a tally export command that writes CSV",
];

// Without entity_id the shared local test store would also hold the other
// tests' decisions, which changes rarity: this test runs first, on the store
// while it holds only its own records.
test("without entity_id a topic match names its project", async () => {
  const storage = createLocalJsonAdapter();
  await storage.putEntity("tallybook", TALLY);
  await storage.putEntity("ledger", entity("ledger", "Ledger"));
  await storage.putDecisions("tallybook", [CSV]);
  await storage.putDecisions("ledger", Array.from({ length: 6 }, (_, i) => dec(`l-${i}`, "ledger", `Ledger rule ${i} for the monthly close`)));
  const r = await checkDecision({ proposed_action: "Add CSV export" }, { storage });
  const topic = r.conflicts.filter((c) => /Shares topic words/.test(c.conflict_reason));
  assert.deepEqual(topic.map((c) => c.decision_id), ["dec-001"]);
  assert.match(topic[0].conflict_reason, /Project: tallybook\./);
  const scoped = await checkDecision({ proposed_action: "Add CSV export", entity_id: "tallybook" }, { storage });
  assert.doesNotMatch(scoped.conflicts[0].conflict_reason, /Project:/, "a scoped check doesn't repeat the project");
});

test("the demo: all 7 phrasings caution and name the CSV decision", async () => {
  for (const action of DEMO_PHRASES) {
    const r = await run({ entities: [TALLY], decisions: [CSV], action, entityId: "tallybook" });
    assert.equal(r.status, "caution", action);
    assert.ok(r.conflicts.some((c) => c.decision_id === "dec-001"), action);
  }
  const clear = await run({ entities: [TALLY], decisions: [CSV], action: "Fix the typo in the README", entityId: "tallybook" });
  assert.equal(clear.status, "clear");
});

test("the demo still cautions when other decisions mention CSV", async () => {
  const more = [
    dec("utf8", "tallybook", "CSV export files use UTF-8 with a header row"),
    dec("bank", "tallybook", "CSV import accepts the bank's export format"),
  ];
  for (const action of DEMO_PHRASES) {
    if (action === "Add a CSV download button") continue; // accepted limit: one shared word
    const r = await run({ entities: [TALLY], decisions: [CSV, ...more], action, entityId: "tallybook" });
    assert.equal(r.status, "caution", action);
    assert.ok(r.conflicts.some((c) => c.decision_id === "dec-001"), action);
  }
});

test("cap and order: 10 matching decisions → 3 shown best first, the rest counted; a real conflict is never capped", async () => {
  const NAMES = ["alpaca", "bramble", "cobalt", "dahlia", "ember", "fennel", "gecko", "harbor", "indigo", "juniper"];
  const decisions = NAMES.map((w, i) => dec(`t-${w}`, "tallybook", i === 3 ? `Postpone the ${w} widget` : `Keep the ${w} widget as it is`));
  decisions.push(dec("rej", "tallybook", "Use the plain list view", { alternatives: [{ option: "Ship every widget in one release", rejected_because: "x" }] }));
  const action = `Ship every widget in one release: ${NAMES.join(", ")}`;
  const r = await run({ entities: [TALLY], decisions, action, entityId: "tallybook" });
  const topicOnly = r.conflicts.filter((c) => c.conflict_reason.startsWith("Shares topic words"));
  assert.equal(topicOnly.length, 3, "exactly TOPIC_CAP topic-only cautions");
  assert.equal(topicOnly[0].decision_id, "t-dahlia", "the postponing decision ranks first among topic matches");
  assert.match(r.guidance, / 7 more decision\(s\) share topic words with this action and are not shown/, "10 matched, 3 shown, 7 left out");
  assert.ok(r.conflicts.some((c) => c.decision_id === "rej" && /rejected alternative/.test(c.conflict_reason)), "the rejected-alternative match is still shown");
});

test("merge: a decision flagged by an older layer and the topic rule appears once, ranked topic cautions first", async () => {
  const decisions = [
    dec("neg", "tallybook", "Remove the barcode scanner", { chosen_direction: "remove the barcode scanner" }),
    dec("other-neg", "tallybook", "Remove dark patterns from the signup"),
  ];
  const r = await run({ entities: [TALLY], decisions, action: "Add the barcode scanner back", entityId: "tallybook" });
  const ids = r.conflicts.map((c) => c.decision_id);
  assert.equal(ids.filter((id) => id === "neg").length, 1, "listed once");
  assert.equal(ids[0], "neg", "the ranked topic caution comes first");
  const neg = r.conflicts[0];
  assert.match(neg.conflict_reason, /Directional conflict/, "the older layer's reason is kept");
  assert.match(neg.conflict_reason, /Shares topic words/, "the topic words are added");
});

test("entity_read() list: newest decision clipped to 100 characters, no private decision, byte budget", async () => {
  const long = "Keep the receipt importer on the old parser until the new one passes every fixture in the regression suite and the maintainer signs off";
  const storage = createLocalJsonAdapter();
  const ents = Array.from({ length: 55 }, (_, i) => entity(`list-${i}`, `List ${i}`, {}, { last_decision: i === 0 ? long : `Decision ${i}` }));
  for (const e of ents) await storage.putEntity(e.id, e);
  const r = await readAllEntities({ storage });
  const first = r.entities.find((e) => e.id === "list-0");
  assert.equal(first.last_decision.length, LIST_DECISION_CHARS);
  assert.ok(first.last_decision.endsWith("…"));
  const bytes = Buffer.byteLength(JSON.stringify(r.entities.filter((e) => e.id.startsWith("list-"))));
  assert.ok(bytes < 55 * 450, `${bytes} bytes for 55 entities`);
  const none = entity("list-none", "None");
  await storage.putEntity(none.id, none);
  const again = await readAllEntities({ storage });
  assert.equal("last_decision" in again.entities.find((e) => e.id === "list-none"), false, "omitted when empty");
});

function scanDir(files) {
  const dir = mkdtempSync(join(tmpdir(), "brain-scan-"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  try { return scanProjectEvidence({ root_path: dir }); } finally { rmSync(dir, { recursive: true, force: true }); }
}
const TEMPLATE = readFileSync(join(ROOT, "templates", "agent-instructions", "AGENTS.md"), "utf8");
const BUCKETS = ["detected_blockers", "detected_next_moves", "detected_human_gates", "do_not_touch", "safe_parallel_work"];

test("scan: the init template gives no evidence in any bucket; a user's own line still counts", () => {
  assert.ok(TEMPLATE.startsWith(AGENTS_TEMPLATE_BEGIN) && TEMPLATE.trimEnd().endsWith(AGENTS_TEMPLATE_END), "template is wrapped in markers");
  const fresh = scanDir({ "AGENTS.md": TEMPLATE });
  for (const b of BUCKETS) assert.deepEqual(fresh[b], [], `${b} after init`);
  // An older install: the 0.11.2 template as init wrote it (stored copy, no markers).
  const old = scanDir({ "AGENTS.md": readFileSync(join(ROOT, "tests", "fixtures", "agents-template-0.11.2.md"), "utf8") });
  for (const b of BUCKETS) assert.deepEqual(old[b], [], `${b}, unedited 0.11.2 template`);
  // Today's template with the markers removed (a hand-edited copy) is still recognised line by line.
  const unmarked = TEMPLATE.split("\n").filter((l) => l.trim() !== AGENTS_TEMPLATE_BEGIN && l.trim() !== AGENTS_TEMPLATE_END).join("\n");
  const stripped = scanDir({ "AGENTS.md": unmarked });
  for (const b of BUCKETS) assert.deepEqual(stripped[b], [], `${b}, template without markers`);
  const mine = scanDir({ "AGENTS.md": `${TEMPLATE}\nBLOCKED: waiting on bank API\n`, "STATE.md": "BLOCKED: waiting on the bank API key\n" });
  assert.ok(mine.detected_blockers.some((l) => /AGENTS\.md: BLOCKED: waiting on bank API/.test(l)), "a line after the end marker is reported");
  assert.ok(mine.detected_blockers.some((l) => /STATE\.md/.test(l)));
  // An opening marker with no closing marker skips nothing.
  const open = scanDir({ "AGENTS.md": `${AGENTS_TEMPLATE_BEGIN}\nBLOCKED: waiting on legal\n` });
  assert.ok(open.detected_blockers.some((l) => /waiting on legal/.test(l)));
});

// module mocks need Node 20.18+ or 22.3+; on an older Node (below the package's engines) the case is skipped
const hasModuleMocks = spawnSync(process.execPath, ["--experimental-test-module-mocks", "-e", ""]).status === 0;
test("with embeddings available, topic matches stay cautions and are never promoted or dropped", { skip: !hasModuleMocks && "this Node has no --experimental-test-module-mocks" }, () => {
  const r = spawnSync(process.execPath, ["--experimental-test-module-mocks", "--no-warnings", join(ROOT, "tests", "fixtures", "decision-check-embeddings-on.mjs")], {
    cwd: ROOT, encoding: "utf8", timeout: 60_000, env: { ...process.env, DO_NOT_TRACK: "1", BRAIN_DIR: mkdtempSync(join(tmpdir(), "brain-dc-emb-")) },
  });
  const line = (r.stdout ?? "").split("\n").find((l) => l.startsWith("DC_EMB_REPORT "));
  assert.ok(line, `harness report missing (status ${r.status}):\n${r.stdout}\n${r.stderr}`);
  const rep = JSON.parse(line.slice("DC_EMB_REPORT ".length));
  assert.equal(rep.status, "caution");
  assert.ok(rep.ids.includes("dec-001"), "the topic caution survives a chosen-direction semantic match");
  assert.equal(rep.semanticCalls > 0, true, "the semantic step really ran");
});
