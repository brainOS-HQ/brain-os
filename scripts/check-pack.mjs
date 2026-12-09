#!/usr/bin/env node
// Release gate: every compiled file in the package
// must come from a source file that still exists, so a stale dist/ (a deleted
// tool left behind by an earlier build) can never be published. Covers .js,
// .mjs, .cjs, their .d.ts / .map companions, and .json copied from src/.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

const out = execFileSync("npm", ["pack", "--dry-run", "--json"], { encoding: "utf8" });
const files = JSON.parse(out)[0].files.map((f) => f.path);
const hasSource = (f) => {
  const rel = f.replace(/^dist\//, "src/");
  if (/\.json$/.test(f)) return existsSync(rel);
  const stem = rel.replace(/(\.d)?\.(?:js|mjs|cjs|ts|mts|cts)(\.map)?$/, "");
  return [".ts", ".mts", ".cts", ".tsx"].some((ext) => existsSync(stem + ext));
};
const orphans = files.filter((f) => f.startsWith("dist/") && !hasSource(f));
if (orphans.length) {
  console.error(`check-pack: ${orphans.length} compiled file(s) with no source:\n  ${orphans.join("\n  ")}\nRun npm run build (it cleans dist first).`);
  process.exit(1);
}
console.log(`check-pack: OK (${files.length} files, every dist file has its source)`);
