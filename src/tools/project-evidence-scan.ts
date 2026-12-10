import { readdirSync, existsSync, statSync, lstatSync, openSync, readSync, closeSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve, basename } from "node:path";
import { execFileSync } from "node:child_process";
import { devNull } from "node:os";

// ──────────────────────────────────────────────────────────────────────────
// project_evidence_scan — v1
//
// A READ-ONLY evidence adapter. Before focus_get gives advice, this lets Brain
// OS inspect repo-native operating state (STATE.md, FLAGS, HANDOFF docs, git)
// — not just .brain memory. It is deliberately NOT part of context_resolve:
//   - context_resolve answers "which project?" (routing known context).
//   - project_evidence_scan answers "what does the repo itself say right now?"
//
// Design rules (locked):
//   - READ-ONLY. Mutates nothing — not the target repo, not .brain. No audit
//     write (auditing is a .brain mutation; this tool stays side-effect free).
//   - NO LLM, NO inference. It surfaces exact lines that match known markers
//     and returns ALL candidates; deciding the final focus is focus_get's /
//     the agent's job, not this tool's.
//   - NO broad recursive full-text scan. Only known root-level filenames.
// ──────────────────────────────────────────────────────────────────────────

export interface ProjectEvidenceScanInput {
  root_path: string;
  entity_id?: string;
}

export interface ProjectEvidenceScanResult {
  root_path: string;
  entity_id?: string;
  evidence_used: string[];
  current_state_files: string[];
  recent_git_activity: string[];
  dirty_files: string[];
  detected_human_gates: string[];
  detected_blockers: string[];
  detected_next_moves: string[];
  do_not_touch: string[];
  safe_parallel_work: string[];
  warnings: string[];
}

// Root-level files we know carry operating state. Matched case-insensitively
// against the filename only — no recursion, no content globbing.
const FILE_PATTERNS: RegExp[] = [
  /^state\.md$/i,
  /^flags.*$/i, // FLAGS.md, FLAGS, FLAGS_2026.md
  /^handoff.*$/i, // HANDOFF.md, HANDOFF_2024-01-15.md
  /^roadmap\.md$/i,
  /^plan.*\.md$/i, // PLAN.md, PLAN_153.md, PLANNING.md
  /^todo\.md$/i,
  /^agents\.md$/i, // repo-specific constraints
];

// Markers → bucket. Each matched line is surfaced verbatim (trimmed, capped).
const MARKERS: Array<{ re: RegExp; bucket: keyof ProjectEvidenceScanResult }> = [
  { re: /human[\s_-]*gate/i, bucket: "detected_human_gates" },
  { re: /\bnext move\b/i, bucket: "detected_next_moves" }, // also catches "EXACT NEXT MOVE"
  { re: /do[\s_-]*not[\s_-]*touch/i, bucket: "do_not_touch" },
  { re: /\bblocked\b|\bblocker\b/i, bucket: "detected_blockers" },
  { re: /\bparallel\b|agent[\s_-]*safe|safe to run/i, bucket: "safe_parallel_work" },
];

// The AGENTS.md that `brain-os init` writes is instructions, not project
// state: its example lines ("I'm blocked on API keys") are not blockers. The
// template sits between these markers, and the scan skips that region (an
// opening marker with no closing marker skips nothing). Older installs have
// no markers, so their known template lines are skipped by the hash of the
// trimmed line (from the 0.11.2 and 0.12.0 templates). A line the
// user wrote outside the markers is still reported.
export const AGENTS_TEMPLATE_BEGIN = "<!-- brain-os:agents-template:begin -->";
export const AGENTS_TEMPLATE_END = "<!-- brain-os:agents-template:end -->";
const KNOWN_TEMPLATE_LINES = new Set([
  "c0d78672476c39f07b4ddf53defff6668a24a458c224ba9f41c24283b766580a",
  "5cac9fce8db81ba58299a5822e3dba081c1c920624f7a5410cdf8e59a1d7c3b2",
  "0082c488dd8dc782e3a51cb3e450e5af25a0544afcdeb49a5dfb7a4aed463acb",
  "e773f75704c3350a7650a968fc5d25e5a57b855da77e6b8c40e40a33b74a5d51",
  "6a6f1897a8d3025a200017747aed6f5cf2780617ff2d195766c852dd75d9d9c6",
  "f75d889f55473a64c9e76c270e7631e224c79d4d7533eb836728e303d762bfb6",
  "3d56c30e3bbd07e397325e6079ed83ba34fbd9d01f7796d0814066d2f513d8b6",
  "b154e7e95481e2edfa612ca7c548cce2fff6921213dbe92f4f631ea3109e3433",
  "56d94cc658582256cb1b41efa94a8b3f41f070a02b227d181e5e4da4f8f665b2",
]);

/** Indexes of AGENTS.md lines that are template text, not project state. */
export function agentsTemplateLines(lines: string[]): Set<number> {
  const skip = new Set<number>();
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() !== AGENTS_TEMPLATE_BEGIN) continue;
    const end = lines.findIndex((l, j) => j > i && l.trim() === AGENTS_TEMPLATE_END);
    if (end < 0) break;
    for (let j = i; j <= end; j++) skip.add(j);
    i = end;
  }
  lines.forEach((l, i) => {
    const t = l.trim();
    if (t && KNOWN_TEMPLATE_LINES.has(createHash("sha256").update(t).digest("hex"))) skip.add(i);
  });
  return skip;
}

const MAX_LINES_PER_FILE = 2000;
const MAX_FILE_BYTES = 1_000_000;
const MAX_HITS_PER_BUCKET = 25;
const MAX_LINE_LEN = 240;

function trimLine(line: string): string {
  const t = line.trim();
  return t.length > MAX_LINE_LEN ? t.slice(0, MAX_LINE_LEN - 1) + "…" : t;
}

// Git has more repository-routing variables than GIT_DIR / GIT_WORK_TREE /
// GIT_INDEX_FILE (for example GIT_OBJECT_DIRECTORY and GIT_COMMON_DIR). Strip
// the full GIT_* namespace for these local, read-only subprocesses so no
// inherited hook/runner environment can redirect discovery, refs, indexes, or
// object storage away from -C <root>.
//
// One variable is then set on purpose: GIT_NO_LAZY_FETCH=1. A folder whose
// config declares a promisor remote (extensions.partialClone, remote.<name>.promisor)
// makes Git fetch any object it finds missing, and remote.<name>.uploadpack
// names the program that fetch runs. Git 2.45 and later honour this variable
// and never start that fetch; older versions ignore it (see
// gitHonoursNoLazyFetch / folderHasPromisorConfig below).
export function sanitizedGitEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...source };
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_")) delete env[key];
  }
  env.GIT_NO_LAZY_FETCH = "1";
  return env;
}

let cachedGitVersion: string | null | undefined;

function installedGitVersion(): string | null {
  if (cachedGitVersion === undefined) {
    try {
      cachedGitVersion = execFileSync("git", ["--version"], {
        encoding: "utf8",
        timeout: 5000,
        stdio: ["ignore", "pipe", "ignore"],
        env: sanitizedGitEnv(),
      });
    } catch {
      cachedGitVersion = null;
    }
  }
  return cachedGitVersion;
}

// GIT_NO_LAZY_FETCH exists since Git 2.45. A version that cannot be read is
// treated as older.
export function gitHonoursNoLazyFetch(versionText: string | null = installedGitVersion()): boolean {
  const match = /git version (\d+)\.(\d+)/.exec(versionText ?? "");
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 2 || (major === 2 && minor >= 45);
}

// The scanned folder's own .git/config is untrusted input: root_path comes from
// the caller, and a folder that was unpacked or shared (not cloned) can carry a
// config that names programs for Git to run. These command-line overrides win
// over repository config and switch off every such setting the fixed commands
// below (log, status, rev-parse) can reach: the fsmonitor program, hooks, and
// the signature-verification program used by `log` when log.showSignature is on.
// Content filters are handled separately by repoFilterOverrides(), because they
// can only be switched off by name.
export const GIT_SAFE_CONFIG: readonly string[] = [
  "-c", "core.fsmonitor=false",
  "-c", `core.hooksPath=${devNull}`,
  "-c", "log.showSignature=false",
  // `git diff` (worktree hash, repo snapshot) would run an
  // external diff program or a textconv filter named in the repo's config.
  // The diff call also passes --no-ext-diff --no-textconv.
  "-c", "diff.external=",
];

// Run a read-only git command scoped to the repo. Returns trimmed non-empty
// lines, or null if git is unavailable / the path is not a repo.
// --no-optional-locks keeps `status` from rewriting the index as a side effect.
function git(root: string, args: string[]): string[] | null {
  const env = sanitizedGitEnv();
  try {
    const out = execFileSync("git", [...GIT_SAFE_CONFIG, "--no-optional-locks", "-C", root, ...args], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
      env,
    });
    return out.split("\n").map((l) => l.replace(/\s+$/, "")).filter((l) => l.trim().length > 0);
  } catch {
    return null;
  }
}

interface ScopedConfigName {
  scope: string;
  key: string;
}

// List config key names matching a pattern, each with the scope it comes from.
// Reading config runs nothing. Output is NUL-separated (-z): scope, key, scope,
// key, ... so a name containing a newline or tab cannot be mistaken for a
// record boundary. Returns [] when no key matches, and null when the list
// cannot be read or does not parse; callers must treat null as "unknown".
function listConfigNames(root: string, pattern: string): ScopedConfigName[] | null {
  let out: string;
  try {
    out = execFileSync(
      "git",
      [
        ...GIT_SAFE_CONFIG, "--no-optional-locks", "-C", root,
        "config", "--show-scope", "--includes", "--name-only", "-z", "--get-regexp", pattern,
      ],
      { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"], env: sanitizedGitEnv() },
    );
  } catch (error) {
    // Exit status 1 means "no such key" in any scope.
    return (error as { status?: number }).status === 1 ? [] : null;
  }
  const fields = out.split("\0");
  if (fields[fields.length - 1] === "") fields.pop();
  if (fields.length % 2 !== 0) return null;
  const names: ScopedConfigName[] = [];
  for (let i = 0; i < fields.length; i += 2) {
    names.push({ scope: fields[i], key: fields[i + 1] });
  }
  return names;
}

// The folder's own config files: .git/config ("local") and, when
// extensions.worktreeConfig is on, .git/config.worktree ("worktree"), which
// `git config --local` does not list. The user's global and system config are
// their own and are left alone.
function isFolderScope(scope: string): boolean {
  return scope === "local" || scope === "worktree";
}

// True when the folder's own config sets up a promisor remote. Also true when
// the config cannot be listed: the caller uses this to decide whether running
// Git is safe, so "unknown" must count as "yes".
export function folderHasPromisorConfig(root: string): boolean {
  // remote.<n>.partialclonefilter set alone also makes Git treat the remote as a promisor
  const names = listConfigNames(root, "^(extensions\\.partialclone|remote\\..*\\.(promisor|partialclonefilter))$");
  if (names === null) return true;
  return names.some(({ scope }) => isFolderScope(scope));
}

// On a Git too old to honour GIT_NO_LAZY_FETCH (before 2.45), a folder that
// sets up a promisor remote must get no Git commands beyond reading its
// config. versionText is injectable so tests can take this branch.
export function lazyFetchCannotBeStopped(
  root: string,
  versionText: string | null = installedGitVersion(),
): boolean {
  if (gitHonoursNoLazyFetch(versionText)) return false;
  if (git(root, ["rev-parse", "--git-dir"]) === null) return false; // not a repository
  return folderHasPromisorConfig(root);
}

export const LAZY_FETCH_SKIP_WARNING =
  "skipped all Git evidence: this folder's Git config sets up a partial-clone (promisor) remote, " +
  "and the installed Git is older than 2.45, which cannot be stopped from contacting that remote.";

// `git status` re-hashes changed files, and that runs any content filter
// (filter.<name>.clean / .process) the folder's own config defines for them.
// Blank each filter driver that comes from the folder itself. Returns null
// when the list cannot be read, or a driver name cannot be overridden safely
// on the command line; the caller must then not run `git status` at all.
export function repoFilterOverrides(root: string): string[] | null {
  const names = listConfigNames(root, "^filter\\..*\\.(clean|smudge|process)$");
  if (names === null) return null;
  const overrides: string[] = [];
  const seen = new Set<string>();
  for (const { scope, key } of names) {
    if (!isFolderScope(scope)) continue;
    if (/[=\s]/.test(key)) return null;
    if (seen.has(key)) continue;
    seen.add(key);
    overrides.push("-c", `${key}=`);
  }
  return overrides;
}

export interface ProjectEvidenceScanOptions {
  // `git --version` text to assume instead of asking the installed Git. For tests.
  gitVersion?: string | null;
}

export function scanProjectEvidence(
  input: ProjectEvidenceScanInput,
  options: ProjectEvidenceScanOptions = {},
): ProjectEvidenceScanResult {
  const root = resolve(input.root_path);
  const result: ProjectEvidenceScanResult = {
    root_path: root,
    ...(input.entity_id ? { entity_id: input.entity_id } : {}),
    evidence_used: [],
    current_state_files: [],
    recent_git_activity: [],
    dirty_files: [],
    detected_human_gates: [],
    detected_blockers: [],
    detected_next_moves: [],
    do_not_touch: [],
    safe_parallel_work: [],
    warnings: [],
  };

  if (!existsSync(root) || !statSync(root).isDirectory()) {
    result.warnings.push(`root_path does not exist or is not a directory: ${root}`);
    return result;
  }

  // ── 1. Known root-level operating-state files ────────────────────────────
  // Only regular files that live in root_path itself. A symlink named like a
  // state file (HANDOFF.md -> anywhere) is skipped, never followed.
  let entries: string[] = [];
  const skippedLinks: string[] = [];
  try {
    entries = readdirSync(root).filter((name) => {
      try {
        const info = lstatSync(join(root, name));
        if (info.isSymbolicLink()) {
          if (FILE_PATTERNS.some((re) => re.test(name))) skippedLinks.push(name);
          return false;
        }
        return info.isFile();
      } catch {
        return false;
      }
    });
  } catch {
    result.warnings.push(`could not read directory: ${root}`);
  }
  for (const name of skippedLinks.sort()) {
    result.warnings.push(`skipped ${name}: it is a symbolic link, and the scan only reads files inside root_path.`);
  }

  const matchedFiles = entries.filter((name) => FILE_PATTERNS.some((re) => re.test(name))).sort();

  for (const name of matchedFiles) {
    let content: string;
    try {
      // Bounded read: at most MAX_FILE_BYTES, whatever the file's size.
      const fd = openSync(join(root, name), "r");
      try {
        const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
        const bytes = readSync(fd, buffer, 0, buffer.length, 0);
        if (bytes > MAX_FILE_BYTES) {
          result.warnings.push(`${name} is larger than ${MAX_FILE_BYTES} bytes; scanned the first ${MAX_FILE_BYTES}.`);
        }
        content = buffer.subarray(0, Math.min(bytes, MAX_FILE_BYTES)).toString("utf8");
      } finally {
        closeSync(fd);
      }
    } catch {
      result.warnings.push(`could not read file: ${name}`);
      continue;
    }
    result.current_state_files.push(name);
    result.evidence_used.push(name);

    const lines = content.split(/\r?\n/);
    if (lines.length > MAX_LINES_PER_FILE) {
      result.warnings.push(`${name} is large (${lines.length} lines); scanned first ${MAX_LINES_PER_FILE}.`);
    }
    const templateLines = /^agents\.md$/i.test(name) ? agentsTemplateLines(lines) : new Set<number>();
    for (const [i, raw] of lines.slice(0, MAX_LINES_PER_FILE).entries()) {
      if (templateLines.has(i)) continue;
      for (const { re, bucket } of MARKERS) {
        if (re.test(raw)) {
          const arr = result[bucket] as string[];
          if (arr.length < MAX_HITS_PER_BUCKET) {
            const entry = `${name}: ${trimLine(raw)}`;
            if (!arr.includes(entry)) arr.push(entry);
          }
        }
      }
    }
  }

  // ── 2. Git activity (read-only) ──────────────────────────────────────────
  const lazyFetchUnstoppable =
    options.gitVersion !== undefined
      ? lazyFetchCannotBeStopped(root, options.gitVersion)
      : lazyFetchCannotBeStopped(root);
  const log = lazyFetchUnstoppable ? null : git(root, ["log", "--oneline", "-10"]);
  if (lazyFetchUnstoppable) {
    result.warnings.push(LAZY_FETCH_SKIP_WARNING);
  } else if (log === null) {
    result.warnings.push("not a git repository, or git is unavailable — skipped commit/dirty-file evidence.");
  } else {
    result.recent_git_activity = log;
    result.evidence_used.push("git log (last 10)");
    const filterOverrides = repoFilterOverrides(root);
    if (filterOverrides === null) {
      result.warnings.push(
        "skipped dirty-file evidence: this folder's Git content filters could not be listed or switched off safely.",
      );
    } else {
      const status = git(root, [
        ...filterOverrides,
        "-c", "status.submoduleSummary=false",
        "status", "--porcelain", "--ignore-submodules=all",
      ]);
      if (status && status.length) {
        result.dirty_files = status;
        result.evidence_used.push("git status (dirty files)");
      }
    }
  }

  // ── 3. No-evidence warning ───────────────────────────────────────────────
  if (matchedFiles.length === 0 && log === null && !lazyFetchUnstoppable) {
    result.warnings.push(
      `no operating-state files (STATE.md, FLAGS*, HANDOFF*, ROADMAP.md, PLAN*.md, TODO.md, AGENTS.md) and no git history found at ${basename(root)}.`,
    );
  }

  return result;
}
