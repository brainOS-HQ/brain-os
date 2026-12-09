// A folder whose Git config makes a remote a promisor must get no Git
// evidence on a Git that cannot stop lazy fetches (< 2.45), including when
// only remote.<n>.partialclonefilter is set.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const { scanProjectEvidence, folderHasPromisorConfig, LAZY_FETCH_SKIP_WARNING } = await import("../dist/tools/project-evidence-scan.js");

for (const [label, keys] of [
  ["partialclonefilter alone", [["remote.origin.partialclonefilter", "blob:none"]]],
  ["promisor", [["remote.origin.promisor", "true"]]],
  ["extensions.partialclone", [["extensions.partialclone", "origin"]]],
]) {
  test(`${label}: skipped on git 2.44, with the warning and no git evidence`, () => {
    const dir = mkdtempSync(join(tmpdir(), "brain-promisor-"));
    try {
      execFileSync("git", ["init", "-q", dir]);
      execFileSync("git", ["-C", dir, "config", "remote.origin.url", "https://example.invalid/x"]);
      for (const [k, v] of keys) execFileSync("git", ["-C", dir, "config", k, v]);
      assert.equal(folderHasPromisorConfig(dir), true);
      const r = scanProjectEvidence({ root_path: dir }, { gitVersion: "git version 2.44.0" });
      assert.ok(r.warnings.includes(LAZY_FETCH_SKIP_WARNING));
      assert.ok(!r.evidence_used.some((e) => /git|commit/i.test(JSON.stringify(e))), JSON.stringify(r.evidence_used));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}
