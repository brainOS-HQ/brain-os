// Child harness for a tests/decision-check-keywords.mjs test (needs
// --experimental-test-module-mocks). The embeddings module is replaced so the
// semantic step "works" and says the action matches the CSV decision's CHOSEN
// direction (which drops keyword flags). The topic caution must still stand.
import { mock } from "node:test";
import { join, dirname } from "node:path";
import { mkdirSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
// The local store writes into existing folders.
for (const d of ["entities", "decisions", "sessions", "patterns"]) mkdirSync(join(process.env.BRAIN_DIR, d), { recursive: true });
const EMB = pathToFileURL(join(ROOT, "dist", "utils", "embeddings.js")).href;
const real = await import(EMB);
let semanticCalls = 0;
mock.module(EMB, {
  namedExports: {
    ...real,
    semanticRecall: async (_q, opts) => {
      semanticCalls++;
      return opts?.facet === "chosen" ? [{ source_id: "dec-001", similarity: 0.95 }] : [];
    },
  },
});
const { checkDecision } = await import(pathToFileURL(join(ROOT, "dist", "tools", "decision-check.js")).href);
const { createLocalJsonAdapter } = await import(pathToFileURL(join(ROOT, "dist", "storage", "local-json.js")).href);
const storage = createLocalJsonAdapter();
await storage.putEntity("tallybook", {
  id: "tallybook", name: "Tallybook", type: "project", status: "active", mode: "active", momentum: "medium", priority: "medium",
  blocked: null, next_move: "", last_decision: null, evidence_of_progress: null, open_questions: [], related_entities: [], metadata: {},
  created_at: "2026-11-20", last_updated: "2026-11-20",
});
await storage.putDecisions("tallybook", [{
  id: "dec-001", date: "2026-11-20", entity_id: "tallybook", decision: "Postpone CSV export until after the 1.0 launch",
  why: "The import format isn't stable yet.", proof_action: "x", review_date: "2027-01-01", status: "active", superseded_by: null,
  alternatives: [{ option: "Ship a basic CSV export now", rejected_because: "unstable format" }],
}]);
const r = await checkDecision({ proposed_action: "Ship a basic CSV export now", entity_id: "tallybook" }, { storage });
console.log("DC_EMB_REPORT " + JSON.stringify({ status: r.status, ids: r.conflicts.map((c) => c.decision_id), semanticCalls }));
