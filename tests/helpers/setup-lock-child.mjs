// Child for tests/setup-undo-lock.mjs: wait for the shared start time, take
// setup.lock, and mark a critical section with an exclusive create. Prints
// OVERLAP when another holder was inside at the same time.
import { closeSync, openSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const dist = process.argv[2];
const [cfg, id, startAt] = process.argv.slice(3);
const A = await import(pathToFileURL(join(dist, "setup", "apply.js")).href);
while (Date.now() < Number(startAt)) { /* spin so every waiter starts together */ }
const rel = A.acquireSetupLock(cfg, `t${id}`, 5000);
const cs = join(cfg, "critical-section");
let overlap = false;
try { closeSync(openSync(cs, "wx")); } catch { overlap = true; }
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
if (!overlap) unlinkSync(cs);
rel();
process.stdout.write(overlap ? "OVERLAP" : "ok");
