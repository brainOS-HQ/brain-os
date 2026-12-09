// The privacy scan refuses a hard-coded home folder in a shipped template, and
// private process references in shipped text, tests and scripts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

test("a home-folder path in templates/ fails the scan; the old Python hooks are gone", () => {
  assert.equal(existsSync(join(ROOT, "templates", "hooks", "brain-os-precompact.py")), false);
  assert.equal(existsSync(join(ROOT, "templates", "hooks", "brain-os-sessionend.py")), false);
  const dir = mkdtempSync(join(tmpdir(), "brain-scan-"));
  try {
    execFileSync("git", ["init", "-q", dir]);
    mkdirSync(join(dir, "templates"), { recursive: true });
    mkdirSync(join(dir, "scripts"), { recursive: true });
    copyFileSync(join(ROOT, "scripts", "privacy-scan.mjs"), join(dir, "scripts", "privacy-scan.mjs"));
    writeFileSync(join(dir, "templates", "hook.py"), 'STORE = "/Users/someone/projects/.brain"\n');
    execFileSync("git", ["-C", dir, "add", "templates/hook.py"]);
    const r = spawnSync(process.execPath, ["scripts/privacy-scan.mjs", "--git"], { cwd: dir, encoding: "utf8", env: { ...process.env, PRIVACY_DENYLIST: "", DO_NOT_TRACK: "1" } });
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /home folder in a template/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("private process references in shipped text, tests/ and scripts/ fail the scan; only the scan's own two files are exempt", () => {
  // Invented plants, each in the shape of one rule.
  const plant = [
    ["decision id", "// see dec-mx1a2b3c-4d5e\n"],
    ["window label", "// Window B said so\n"],
    ["private PR or port", "// from private #4821\n"],
    ["private PR or port", "// ported from private PR #4810\n"],
    ["private PR or port", "// ported from #4810\n"],
    ["private PR or port", "// port of private main\n"],
    ["private PR or port", "// (private widget-cache.ts INJECTION)\n"],
    ["private PR or port", "// Screens. Ported from the private repo, functions only\n"],
    ["private PR or port", "// same as in the private repository\n"],
    ["private PR or port", "// ported from the old checkout: token-rules.ts\n"],
    ["review label", "// (start review P1-1)\n"],
    ["review label", "// (0.9.0 review P2-3 and its ruling)\n"],
    ["review label", "// (spec (b), #4810 P1-1)\n"],
    ["review label", "// (review P1-A)\n"],
    ["review label", "// review P3: a single-turn session\n"],
    ["review label", "// (review r3 P3)\n"],
    ["review label", "/** Review N7: the reviewed save */\n"],
    ["review label", "// (0.9.0 review B2)\n"],
    ["review label", "// IBAN (review on abc1234)\n"],
    ["review label", "// Review of def5678 applied\n"],
    ["review label", "// (review P3 at 1a2b3c4)\n"],
    ["review label", "// (spot-check P3)\n"],
    ["review label", "// flushed (P1-3)\n"],
    ["review label", "// P2-10: text left\n"],
    ["review label", "// (ruling on finding 3)\n"],
    ["review label", "// (review F13)\n"],
    ["review label", "// (cache notes v2 B6, v4 E3 durability)\n"],
    ["review label", "// (r5 R9 framing rule)\n"],
    ["review label", "// widget-consent v1.1 Q1\n"],
    ["window label", "// (main-window ruling)\n"],
    ["design document reference", "// (widget-layout r4 §4.3)\n"],
    ["design document reference", "// (no-cache-writes rev 3)\n"],
    ["design document reference", "// Cache flush §2b.2: proof\n"],
    ["design document reference", "// (strict scope guard, plan v3 §5)\n"],
    ["design document reference", "// (rules rev 5 §1.8)\n"],
    ["design document reference", "// (widget-sync r3 §4 Selection)\n"],
    ["design document reference", "// (setup r2 §1.5)\n"],
    ["design document reference", "// §4.4, approved word for word\n"],
    ["private document path", "// design: .brain/blueprints/x.md\n"],
    ["owner ruling", "// Owner ruling, 3 Mar\n"],
    ["approval placeholder", "export const TEXT_NEEDS_OWNER_APPROVAL_X = 1;\n"],
    ["PR number", "// (on #4821)\n"],
    ["PR number", "// see PR #4799\n"],
    ["PR number", "// (#4799 review)\n"],
    ["owner approval", "// the owner-approved text\n"],
    ["owner approval", "test(\"keeps the owner approved copy\", () => {});\n"],
    ["review verdict", "// ── Round 2 (READY WITH CHANGES) ──\n"],
    ["review verdict", "// verdict: NOT READY\n"],
    ["build reference", "// (public port)\n"],
    ["build reference", "// the private build also strips them\n"],
    ["build reference", "// the public core has no profile\n"],
    ["build reference", "// Public subset (no sync)\n"],
    ["build reference", "// same interface as the private module\n"],
    ["build reference", "// unused while the Cloud half is held\n"],
    ["build reference", "// (tests/worker-bundle.mjs)\n"],
    ["build reference", "/** The public package never sets it. */\n"],
    ["build reference", "// the private server keeps a copy\n"],
    ["build reference", "test(\"every public tool that writes is listed\", () => {});\n"],
    ["build reference", "// a replay of the release test's call\n"],
    ["build reference", "// output also reaches the Cloud connector\n"],
    ["test title label", "test(\"R3: recovery keeps the capture\", () => {});\n"],
    ["test title label", "test(\"N2 pasted text is staged\", () => {});\n"],
    ["test title label", "test('F1/F3: a truncated file blocks', () => {});\n"],
    ["test title label", "test(`T-rule-4: forty rules fit`, () => {});\n"],
    ["test title label", "test(\"12. without an id a match names its project\", () => {});\n"],
    ["test title label", "test(\"S-1: the link stays\", () => {});\n"],
    ["test title label", "test(\"QRS-12: the link stays\", () => {});\n"],
    ["test title label", "test(\"ABCD-7 the cache is read\", () => {});\n"],
    ["test title label", "it(\"N2 pasted text is staged\", () => {});\n"],
    ["test title label", "describe(\"R3: recovery\", () => {});\n"],
    ["commit hash", "// ── Checks on abc1234 ──\n"],
    ["commit hash", "// builds 1a2b3c4–5d6e7f8 wrote an exclude block\n"],
    ["commit hash", " * fixed in 0f9e8d7c\n"],
    ["commit hash", "test(\"the cache from 7c0ffee is read\", () => {});\n"],
    ["commit hash", "// fixed in 9d8c7b6a5f4e3d2c1b0a9f8e7d6c5b4a3f2e1d0c\n"],
    ["commit hash", "// fixed in 1a2b3c4d5e6f7\n"],
    ["commit hash", "const LIMIT = 3; // raised in 1a2b3c4d\n"],
    ["commit hash", "if (x) y(); /* since 0f9e8d7c6b */\n"],
    ["commit hash", "it(\"the cache from 7c0ffee is read\", () => {});\n"],
    ["commit hash", "describe(\"after 0f9e8d7c\", () => {});\n"],
  ];
  for (const [name, line] of plant) {
    const dir = mkdtempSync(join(tmpdir(), "brain-scan-"));
    try {
      execFileSync("git", ["init", "-q", dir]);
      mkdirSync(join(dir, "src"), { recursive: true });
      mkdirSync(join(dir, "tests"), { recursive: true });
      mkdirSync(join(dir, "scripts"), { recursive: true });
      copyFileSync(join(ROOT, "scripts", "privacy-scan.mjs"), join(dir, "scripts", "privacy-scan.mjs"));
      const scan = () => spawnSync(process.execPath, ["scripts/privacy-scan.mjs", "--git"], { cwd: dir, encoding: "utf8", env: { ...process.env, PRIVACY_DENYLIST: "", DO_NOT_TRACK: "1" } });
      // the scan's own two files are the only exemption: its patterns and this fixture
      execFileSync("git", ["-C", dir, "add", "scripts/privacy-scan.mjs"]);
      writeFileSync(join(dir, "tests", "privacy-template.mjs"), line);
      execFileSync("git", ["-C", dir, "add", "tests/privacy-template.mjs"]);
      assert.equal(scan().status, 0, `${name}: the scan's own files are exempt`);
      // any other test file is in the public repo and is checked
      writeFileSync(join(dir, "tests", "t.mjs"), line);
      execFileSync("git", ["-C", dir, "add", "tests/t.mjs"]);
      let r = scan();
      assert.equal(r.status, 1, `${name}: tests/`);
      assert.match(r.stdout + r.stderr, new RegExp(`PRIVATE-REFERENCE\\] tests/t\\.mjs  — ${name}`), `${name}: tests/`);
      execFileSync("git", ["-C", dir, "rm", "-q", "--cached", "tests/t.mjs"]);
      // so is a script
      writeFileSync(join(dir, "scripts", "s.mjs"), line);
      execFileSync("git", ["-C", dir, "add", "scripts/s.mjs"]);
      r = scan();
      assert.equal(r.status, 1, `${name}: scripts/`);
      assert.match(r.stdout + r.stderr, new RegExp(`PRIVATE-REFERENCE\\] scripts/s\\.mjs  — ${name}`), `${name}: scripts/`);
      execFileSync("git", ["-C", dir, "rm", "-q", "--cached", "scripts/s.mjs"]);
      writeFileSync(join(dir, "src", "a.ts"), line);
      execFileSync("git", ["-C", dir, "add", "src/a.ts"]);
      r = scan();
      assert.equal(r.status, 1, name);
      assert.match(r.stdout + r.stderr, new RegExp(`PRIVATE-REFERENCE\\] src/a\\.ts  — ${name}`), name);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test("a real decision id, a denylisted name and a private design path in a test file fail the scan", () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-scan-"));
  try {
    execFileSync("git", ["init", "-q", dir]);
    mkdirSync(join(dir, "tests", "helpers"), { recursive: true });
    mkdirSync(join(dir, "scripts"), { recursive: true });
    copyFileSync(join(ROOT, "scripts", "privacy-scan.mjs"), join(dir, "scripts", "privacy-scan.mjs"));
    writeFileSync(join(dir, "tests", "helpers", "fixture.mjs"), [
      "// keyword fix (dec-mx1a2b3c-4d5e)",
      'test("cancels it (as quill asked)", () => {});',
      "// design: .brain/blueprints/2026-01-01-x.md",
      "",
    ].join("\n"));
    execFileSync("git", ["-C", dir, "add", "scripts/privacy-scan.mjs", "tests/helpers/fixture.mjs"]);
    const r = spawnSync(process.execPath, ["scripts/privacy-scan.mjs", "--git"], { cwd: dir, encoding: "utf8", env: { ...process.env, PRIVACY_DENYLIST: "# a comment, with a comma\nzzz-project\n/\\bquill\\b/i", DO_NOT_TRACK: "1" } });
    assert.equal(r.status, 1);
    const out = r.stdout + r.stderr;
    assert.match(out, /PRIVATE-REFERENCE\] tests\/helpers\/fixture\.mjs  — decision id @ line 1/);
    assert.match(out, /PRIVATE-NAME\] tests\/helpers\/fixture\.mjs  — denylist entry 2 @ line 2/, "a comment line is not an entry, even with a comma");
    assert.match(out, /PRIVATE-REFERENCE\] tests\/helpers\/fixture\.mjs  — private document path @ line 3/);
    assert.ok(!/quill/i.test(out), "a finding never prints the denylisted text");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("deny by default: any tracked text file outside the two exempt files is checked, wherever it is", () => {
  // none of these paths was on the old checked-folder list
  const paths = ["docs/notes.md", ".github/workflows/ci.yml", "NOTES.md", "examples/demo/config.json", "a/new/folder/x.txt", "tests/privacy-template.mjs.bak"];
  const body = ["see dec-mx1a2b3c-4d5e", "as Window B asked", "design: .brain/blueprints/2026-01-01-x.md", ""].join("\n");
  for (const path of paths) {
    const dir = mkdtempSync(join(tmpdir(), "brain-scan-"));
    try {
      execFileSync("git", ["init", "-q", dir]);
      mkdirSync(join(dir, "scripts"), { recursive: true });
      copyFileSync(join(ROOT, "scripts", "privacy-scan.mjs"), join(dir, "scripts", "privacy-scan.mjs"));
      mkdirSync(join(dir, dirname(path)), { recursive: true });
      writeFileSync(join(dir, path), body);
      execFileSync("git", ["-C", dir, "add", "scripts/privacy-scan.mjs", path]);
      const r = spawnSync(process.execPath, ["scripts/privacy-scan.mjs", "--git"], { cwd: dir, encoding: "utf8", env: { ...process.env, PRIVACY_DENYLIST: "", DO_NOT_TRACK: "1" } });
      assert.equal(r.status, 1, path);
      const out = r.stdout + r.stderr;
      const at = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      assert.match(out, new RegExp(`PRIVATE-REFERENCE\\] ${at}  — decision id @ line 1`), path);
      assert.match(out, new RegExp(`PRIVATE-REFERENCE\\] ${at}  — window label @ line 2`), path);
      assert.match(out, new RegExp(`PRIVATE-REFERENCE\\] ${at}  — private document path @ line 3`), path);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test("a /pattern/flags denylist entry is a regular expression: it catches the word on its own, not the allowed phrase", () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-scan-"));
  try {
    execFileSync("git", ["init", "-q", dir]);
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "scripts"), { recursive: true });
    copyFileSync(join(ROOT, "scripts", "privacy-scan.mjs"), join(dir, "scripts", "privacy-scan.mjs"));
    const scan = (list) => spawnSync(process.execPath, ["scripts/privacy-scan.mjs", "--git"], { cwd: dir, encoding: "utf8", env: { ...process.env, PRIVACY_DENYLIST: list, DO_NOT_TRACK: "1" } });
    const LIST = "/(?<!\\bOpen )\\bLab\\b/";
    writeFileSync(join(dir, "src", "a.ts"), 'const CLIENT = "Open Lab Editor";\n');
    execFileSync("git", ["-C", dir, "add", "src/a.ts"]);
    assert.equal(scan(LIST).status, 0);
    writeFileSync(join(dir, "src", "a.ts"), 'const CLIENT = "Open Lab Editor"; // Lab measured it\n');
    execFileSync("git", ["-C", dir, "add", "src/a.ts"]);
    const r = scan(LIST);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /PRIVATE-NAME\] src\/a\.ts  — denylist entry 1 @ line 1/);
    // with no denylist the same file passes: the names live only in the list
    assert.equal(scan("").status, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a /pattern/flags denylist entry that is not a valid pattern stops the scan before any file, named by number only", () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-scan-"));
  try {
    execFileSync("git", ["init", "-q", dir]);
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "scripts"), { recursive: true });
    copyFileSync(join(ROOT, "scripts", "privacy-scan.mjs"), join(dir, "scripts", "privacy-scan.mjs"));
    writeFileSync(join(dir, "src", "a.ts"), "// see dec-mx1a2b3c-4d5e\n");
    execFileSync("git", ["-C", dir, "add", "scripts/privacy-scan.mjs", "src/a.ts"]);
    const r = spawnSync(process.execPath, ["scripts/privacy-scan.mjs", "--git"], { cwd: dir, encoding: "utf8", env: { ...process.env, PRIVACY_DENYLIST: "zzz-project\n/quill(ward/i", DO_NOT_TRACK: "1" } });
    assert.equal(r.status, 1);
    const out = r.stdout + r.stderr;
    assert.match(out, /denylist entry 2 is not a valid \/pattern\/flags/);
    assert.ok(!/quill/i.test(out), "the bad entry's text is never printed");
    assert.ok(!/PRIVATE-/.test(out), "nothing was scanned");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the commit-hash and title-label rules leave code, data and ordinary titles alone", () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-scan-"));
  try {
    execFileSync("git", ["init", "-q", dir]);
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "scripts"), { recursive: true });
    copyFileSync(join(ROOT, "scripts", "privacy-scan.mjs"), join(dir, "scripts", "privacy-scan.mjs"));
    writeFileSync(join(dir, "src", "a.ts"), [
      'const SHA = "c0c2e584f6d71997e2d3b7f3a3a41714fda875311cb54a00633699de75cd158a";',
      'const ID = "abc1234"; const UUID = "019a0000-aaaa-7bbb-8ccc-000000000001";',
      "// integrity sha512-KlQXBTQBnC3KIkzRg4Pv/EZWnK1Yi6+mblhypivMEg1vsnCO9x8qyC==",
      "// version 0.12.0 and 1.10.2; the date 2026-12-09; a full sha256 c0c2e584f6d71997e2d3b7f3a3a41714fda875311cb54a00633699de75cd158a",
      "// a word made of hex letters only: deadbeef, facade",
      'test("a 90-day clock jump keeps items", () => {});',
      'test("utf8 text is cut on whole characters", () => {});',
      'test("v2 records still read", () => {});',
      'test("Undo restores the field", () => {});',
      'test("UTF-8 text is cut on whole characters", () => {});',
      'test("SHA-256 of the file is pinned", () => {});',
      'it("ISO-8601 dates sort", () => {});',
      'describe("utf8 text", () => {});',
      'const ID = "abc1234"; // an id in code, not a commit',
      'const URL = "https://example.com/1a2b3c4d"; const H = "9d8c7b6a5f4e3d2c1b0a9f8e7d6c5b4a3f2e1d0c";',
      "// a public MCP server, the package is public, release notes and tests",
      "**Migration.** a line of prose in a doc (abc1234) is not a comment",
      "",
    ].join("\n"));
    execFileSync("git", ["-C", dir, "add", "scripts/privacy-scan.mjs", "src/a.ts"]);
    const r = spawnSync(process.execPath, ["scripts/privacy-scan.mjs", "--git"], { cwd: dir, encoding: "utf8", env: { ...process.env, PRIVACY_DENYLIST: "", DO_NOT_TRACK: "1" } });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
