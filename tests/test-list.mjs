// Every test file in tests/ is in npm test (package.json lists test files by
// name, so a new file could otherwise never run, locally or in CI).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

test("npm test runs every top-level tests/*.mjs file", () => {
  const script = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).scripts.test;
  const listed = new Set(script.split(/\s+/).filter((w) => w.startsWith("tests/")).map((w) => w.slice("tests/".length)));
  const files = readdirSync(join(ROOT, "tests")).filter((f) => f.endsWith(".mjs"));
  assert.deepEqual(files.filter((f) => !listed.has(f)), [], "add these to package.json's test script");
  assert.deepEqual([...listed].filter((f) => !files.includes(f)), [], "listed but missing");
});
