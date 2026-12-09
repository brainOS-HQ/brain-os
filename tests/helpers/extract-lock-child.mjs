// Child for tests/extract-state.mjs: one extractor process. Waits for the
// shared start time, runs extractSession, and inside the model call marks a
// critical section with an exclusive create; a second holder at once sees it.
import { closeSync, openSync, unlinkSync } from "node:fs";
import { join } from "node:path";

const [BRAIN, key, startAt] = process.argv.slice(2);
const EX = await import("../../dist/extract.js");
const { createLocalJsonAdapter } = await import("../../dist/storage/local-json.js");
const ctx = { storage: createLocalJsonAdapter() };
const cs = join(BRAIN, "critical-section");
let overlap = false;
while (Date.now() < Number(startAt)) { /* spin to the shared start */ }
const r = await EX.extractSession(BRAIN, key, {
  ctx,
  runModel: async () => {
    try { closeSync(openSync(cs, "wx")); } catch { overlap = true; }
    await new Promise((res) => setTimeout(res, 150));
    if (!overlap) unlinkSync(cs);
    throw new Error("model unavailable");
  },
});
process.stdout.write(overlap ? "OVERLAP" : r.status);
