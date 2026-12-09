#!/usr/bin/env node
/**
 * BrainOS privacy / secret gate — deny-by-default.
 *
 * Blocks private data and secrets from reaching public surfaces (git push,
 * npm publish). Runs in CI (not just bypassable local hooks) and as
 * prepublishOnly.
 *
 * Checks, over either tracked files (`--git`) or the npm tarball (`--pack`):
 *   1. PRIVATE PATHS  — known-private file types must never be public.
 *   2. NPM ALLOWLIST  — the package may only ship dist/, bin/, templates/,
 *      README.md, LICENSE and package.json.
 *   3. SECRETS        — secret-shaped strings (keys, tokens, private keys).
 *   4. PROCESS WORDS  — deny by default: every tracked text file (--git) and
 *      every file of the tarball (--pack). Real decision ids, window and
 *      private-PR labels, review labels and verdicts, commit hashes in comments
 *      and test titles, private document paths and approval-placeholder names.
 *      Comments keep the reason, never the private reference. The scan's own
 *      patterns and its test fixture (which plants these words on purpose) are
 *      the only exceptions.
 *   5. NAME DENYLIST  — optional: real names (projects, people, reviewers).
 *      Loaded from a gitignored `.privacy-denylist` file or the
 *      PRIVACY_DENYLIST env var (e.g. a CI secret), so the names themselves
 *      never live in the public repo. One entry per line (or comma-separated in
 *      the env var): plain text matches anywhere in a line, in any case; an
 *      entry written as /pattern/flags is a regular expression (no commas in
 *      it). Findings name the entry by its number, never by its text. A
 *      /pattern/flags entry that is not a valid regular expression stops the
 *      scan before any file is read (exit 1), again named only by its number.
 *
 * Exit 0 = clean. Exit 1 = leak found (fails the build).
 *
 * Usage:
 *   node scripts/privacy-scan.mjs --git     # scan tracked files (CI / pre-push)
 *   node scripts/privacy-scan.mjs --pack    # scan npm tarball (prepublishOnly)
 */

import { execSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const MODE = process.argv.includes("--pack") ? "pack" : "git";

// 1. Private file paths — deny by default. These never belong on public.
const PRIVATE_PATHS = [
  /(^|\/)\.brain(\/|$)/,
  /(^|\/)\.env($|\.)/,           // .env, .env.local (allow .env.example)
  /(^|\/)drafts\//,
  /(^|\/)STATE\.md$/,
  /(^|\/)HANDOFF[^/]*\.md$/i,
  /(^|\/)STRATEGY\.md$/,
  /(^|\/)YC[_-][^/]*$/i,
  /(^|\/)codebase-map\.md$/,
  /(^|\/)\.codex\//,
  /(^|\/)__pycache__\//,
];

// 2. npm tarball allowlist — only these top-level entries may ship.
const NPM_ALLOWED_TOP = new Set(["dist", "bin", "templates", "README.md", "LICENSE", "package.json"]);

// 3. Secret-shaped strings (high-confidence). Env references are NOT secrets.
const SECRET_PATTERNS = [
  { name: "OpenAI/Anthropic key", re: /\b(sk|sk-ant)-[A-Za-z0-9_-]{20,}/ },
  { name: "Resend key", re: /\bre_[A-Za-z0-9_-]{16,}/ },
  { name: "GitHub token", re: /\bgh[pousr]_[A-Za-z0-9]{20,}/ },
  { name: "AWS access key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "Slack token", re: /\bxox[abpos]-[A-Za-z0-9-]{10,}/ },
  { name: "Private key block", re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/ },
  { name: "Brain OS API key", re: /\bbos_[A-Za-z0-9]{24,}/ },
  { name: "Hardcoded secret assignment", re: /(client_secret|api[_-]?key|password|secret_key)\s*[:=]\s*["'][^"'\s$]{12,}["']/i },
];

// 4. Private process references, checked in every tracked text file (deny by
// default: a new folder or root file is checked without being listed). Made-up
// test ids (dec-t2-0001) don't match the real 8+4 shape.
const PROCESS_PATTERNS = [
  { name: "decision id", re: /\bdec-[a-z0-9]{8}-[a-z0-9]{4}\b/ },
  { name: "window label", re: /\bWindow [A-C]\b|\bmain[- ]window\b/i },
  { name: "PR number", re: /\bPR #\d+\b|\b(?:on|in|see) #\d+\b|#\d+ (?:review|re-check|follow-up)\b/i },
  { name: "private PR or port", re: /\bprivate (?:PR )?#\d+|\bport(?:ed)? (?:of|from) (?:private\b|#\d+)|\bprivate [\w-]+\.ts\b|\bprivate (?:repo|repository)\b|\bported from\b/i },
  // review and finding labels: "review P1-A", "review P3", "review r3 P3", "Review N7", "0.9.0 review B2",
  // "review on abc1234", "Review of def5678", "review P3 at 1a2b3c4", "spot-check P3", "(P1-3)", "P2-10:",
  // and versioned spec finding labels: "v2 B6", "r5 R9", "v1.1 Q1", "r3 D3"
  { name: "review label", re: /\breview(?: r\d+)? \(?[A-Z]\d+(?:-[A-Z0-9]+)?\b|\breview (?:on|of|at) [0-9a-f]{7,}\b|\bspot-check [A-Z]\d|#\d+ P\d-\d+|\bspec \(b\)|\bP[1-3]-[A-Z0-9]{1,2}\b|\bruling on finding\b|\b(?:r|rev |v)\d+(?:\.\d+)? [A-Z]\d+'?(?![\w-])/i },
  // design-document citations: "§4.3", "widget-layout r4", "no-cache-writes rev 3", "plan v3", "rules rev 5"
  { name: "design document reference", re: /§\s?\d|\b[a-z]+(?:-[a-z]+)+ (?:r|rev )\d+\b|\b(?:plan|rules|spec|design|setup|session-continuity) (?:r|rev |v)\d+\b|\brev \d+\b/i },
  { name: "private document path", re: /\.brain\/(?:blueprints|reviews|handoffs|releases|drafts|marketing)\b/ },
  { name: "blueprint reference", re: /\bblueprint (?:R\d|\.brain|20\d\d-)/i },
  { name: "owner ruling", re: /\b[Oo]wner ruling\b/ },
  { name: "approval placeholder", re: /TEXT_NEEDS_OWNER_APPROVAL|not yet approved wording/ },
  { name: "owner approval", re: /\bowner[- ]approved\b/i },
  { name: "review verdict", re: /\bREADY WITH CHANGES\b|\bNOT READY\b/ },
  // what another build of the code has or does: "public port", "private build", "the public core"
  { name: "build reference", re: /\b(?:public|private) (?:port|build|core|subset|module|package|server|tool)s?\b|\bCloud half\b|\bworker-bundle\b|\brelease tests?\b|\bCloud connectors?\b/i },
  // a finding label or numbered design test id at the start of a test title: test("R3: …"), test("N2 …"),
  // test("12. …"), test("SEC-12: …"), also in it( and describe( titles; a version ("v2 …") and a
  // standard ("UTF-8", "SHA-256", "ISO-8601") are not labels
  { name: "test title label", re: /\b(?:test|it|describe)\(\s*["'`](?:(?![vV]\d)[A-Za-z]{1,2}-?\d+[a-z]?(?:-\d+)?|(?!(?:UTF|SHA|ISO|RFC|AES|CVE|ECMA)-)[A-Z]{3,4}-\d{1,3}[a-z]?(?:-\d+)?|T-[a-z]+(?:-\d+)?|\d+[a-z]?\.)[\s:/,(]/ },
];

// A commit hash (7-40 hex characters, with a digit and a letter) in a comment
// (a comment line or a trailing comment after code) or a test title (test(,
// it(, describe(). Code and data are not checked, so content hashes, ids and
// integrity strings in code don't count; a 64-character sha256 is not a commit.
const HASH_RE = /\b(?=[0-9a-f]{0,39}[a-f])(?=[0-9a-f]{0,39}\d)[0-9a-f]{7,40}\b/;
const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*(?:\s|\/|$)|#|<!--)/;
const TITLE = /\b(?:test|it|describe)\(\s*["'`]/;
// The comment after code on a line: " // …" or " /* …" (a URL's "://" is not one).
const TRAILING_COMMENT = /(?:^|[^:\/])(?:\/\/|\/\*)(.*)$/;
function hashInCommentOrTitle(line) {
  if (COMMENT_LINE.test(line) || TITLE.test(line)) return HASH_RE.test(line);
  const m = TRAILING_COMMENT.exec(line);
  return !!m && HASH_RE.test(m[1]);
}
// The only exemptions: the scan's own pattern definitions and the test that
// plants every pattern on purpose. Binary files are skipped by isTextFile.
const PROCESS_EXEMPT = new Set(["scripts/privacy-scan.mjs", "tests/privacy-template.mjs"]);

// 5. Optional name denylist (kept OUT of the public repo).
function loadNameDenylist() {
  const raw = process.env.PRIVACY_DENYLIST
    ? process.env.PRIVACY_DENYLIST
    : existsSync(".privacy-denylist")
      ? readFileSync(".privacy-denylist", "utf-8")
      : "";
  return raw
    .split("\n")
    .filter((l) => !l.trim().startsWith("#"))
    .flatMap((l) => l.split(","))
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s, k) => {
      const m = /^\/(.+)\/([a-z]*)$/.exec(s);
      if (m) {
        // built once, here: a bad pattern fails closed now, named by its number only
        let re;
        try { re = new RegExp(m[1], m[2]); } catch {
          console.error(`\n✗ privacy-scan: denylist entry ${k + 1} is not a valid /pattern/flags. Fix the list; nothing was scanned.\n`);
          process.exit(1);
        }
        return { test: (line) => { re.lastIndex = 0; return re.test(line); } };
      }
      const low = s.toLowerCase();
      return { test: (line) => line.toLowerCase().includes(low) };
    });
}

// Env-reference guard: skip lines that only READ a secret from the environment.
const ENV_REF = /(process\.env|c\.env\.|env\.[A-Z_]+|\$\{?[A-Z_]+\}?|import\.meta\.env)/;

function listFiles() {
  if (MODE === "pack") {
    const out = execSync("npm pack --dry-run --json", { encoding: "utf-8" });
    const files = JSON.parse(out)[0].files.map((f) => f.path);
    return { files, label: "npm tarball" };
  }
  const out = execSync("git ls-files", { encoding: "utf-8" });
  return { files: out.split("\n").filter(Boolean), label: "tracked files" };
}

function isTextFile(path) {
  return !/\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|tgz|woff2?|ttf|otf|mp4|mov)$/i.test(path);
}

const { files, label } = listFiles();
const names = loadNameDenylist();
const findings = [];

// 2. npm allowlist (pack mode only)
if (MODE === "pack") {
  for (const f of files) {
    const top = f.split("/")[0];
    if (!NPM_ALLOWED_TOP.has(top)) {
      findings.push({ kind: "NOT-ALLOWLISTED", path: f, detail: `top-level "${top}" not in npm allowlist` });
    }
  }
}

for (const path of files) {
  // 1. private paths
  for (const re of PRIVATE_PATHS) {
    if (re.test(path)) findings.push({ kind: "PRIVATE-PATH", path, detail: `matches ${re}` });
  }

  // 3 + 4. content scan (text files only; tarball paths may have a package/ prefix)
  if (!isTextFile(path)) continue;
  const fsPath = MODE === "pack" ? path.replace(/^package\//, "") : path;
  let content;
  try {
    content = readFileSync(fsPath, "utf-8");
  } catch {
    continue;
  }
  const lines = content.split("\n");
  lines.forEach((line, i) => {
    for (const { name, re } of SECRET_PATTERNS) {
      if (re.test(line) && !ENV_REF.test(line)) {
        findings.push({ kind: "SECRET", path, detail: `${name} @ line ${i + 1}` });
      }
    }
    // templates ship to every user: no hard-coded home folders (a path from this laptop would leak to every user)
    if (/^(package\/)?templates\//.test(path) && /(\/Users\/[A-Za-z0-9._-]+|\/home\/[A-Za-z0-9._-]+|C:\\Users\\)/.test(line)) {
      findings.push({ kind: "PRIVATE-PATH", path, detail: `home folder in a template @ line ${i + 1}` });
    }
    if (MODE === "pack" || !PROCESS_EXEMPT.has(path)) {
      for (const { name, re } of PROCESS_PATTERNS) {
        if (re.test(line)) findings.push({ kind: "PRIVATE-REFERENCE", path, detail: `${name} @ line ${i + 1}` });
      }
      if (hashInCommentOrTitle(line)) {
        findings.push({ kind: "PRIVATE-REFERENCE", path, detail: `commit hash @ line ${i + 1}` });
      }
    }
    names.forEach((n, k) => {
      if (n.test(line)) findings.push({ kind: "PRIVATE-NAME", path, detail: `denylist entry ${k + 1} @ line ${i + 1}` });
    });
  });
}

if (findings.length === 0) {
  console.log(`✓ privacy-scan (${label}): clean — no private paths, secrets, or denied names.`);
  if (names.length === 0) {
    console.log("  note: no name denylist loaded (.privacy-denylist / PRIVACY_DENYLIST). Path + secret checks ran.");
  }
  process.exit(0);
}

console.error(`\n✗ privacy-scan (${label}): ${findings.length} finding(s) — blocking public action.\n`);
for (const f of findings) {
  console.error(`  [${f.kind}] ${f.path}  — ${f.detail}`);
}
console.error("\nRemediation: remove/genericize the above, or add a deliberate exception. Do not push/publish until clean.\n");
process.exit(1);
