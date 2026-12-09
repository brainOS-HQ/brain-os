// Project recognition: the folder map, matching and repository identity.
//
// A confirmed folder → project map that lives outside every repo
// (~/.config/brain-os/workspaces.json, 0600), so neither a repo nor its .brain
// can edit it. It is written only by `brain-os link`, run by the user in a
// terminal; no MCP tool writes it. Reading it never creates anything.
//
// Matching is by path components on realpaths (/work/app never matches
// /work/app-other); the deepest entry wins; two entries for the same path are
// ambiguous. A git-bound entry also requires the folder's Git toplevel to be
// the linked path (so an unlinked worktree nested inside it gets nothing) and
// the repo identity (root commits + common dir) to be unchanged. Any doubt =
// no project, with a reason code.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync, chmodSync, statSync, lstatSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep, dirname, resolve } from "node:path";
import { GIT_SAFE_CONFIG, sanitizedGitEnv, lazyFetchCannotBeStopped } from "../tools/project-evidence-scan.js";

export interface RepoIdentity {
  root_commits: string[];
  common_dir: string;
}

export interface MapEntry {
  path: string;
  entity_id: string;
  store: string;
  kind: "git" | "plain";
  repo?: RepoIdentity;
  confirmed_at: string;
}

export interface WorkspaceMap {
  version: 1;
  entries: MapEntry[];
}

export class MapUnreadableError extends Error {
  constructor(path: string, reason: string) {
    super(`workspace_map_unreadable: ${path} (${reason}). Nothing was linked or read from it; fix or remove it, then run brain-os link again.`);
    this.name = "MapUnreadableError";
  }
}

export function configDir(): string {
  return process.env.BRAIN_OS_CONFIG_DIR || join(homedir(), ".config", "brain-os");
}

export function mapPath(): string {
  return join(configDir(), "workspaces.json");
}

function isEntry(e: unknown): e is MapEntry {
  const x = e as MapEntry;
  return !!x && typeof x.path === "string" && typeof x.entity_id === "string" && typeof x.store === "string" &&
    (x.kind === "git" || x.kind === "plain") && typeof x.confirmed_at === "string" &&
    (x.kind === "plain" || (!!x.repo && Array.isArray(x.repo.root_commits) && typeof x.repo.common_dir === "string"));
}

/** Missing map = empty. Present but unreadable or malformed = throws (fail closed). */
export function readMap(path = mapPath()): WorkspaceMap {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, entries: [] };
    throw new MapUnreadableError(path, (e as NodeJS.ErrnoException).code ?? "read failed");
  }
  let data: unknown;
  try { data = JSON.parse(raw); } catch { throw new MapUnreadableError(path, "invalid JSON"); }
  const m = data as WorkspaceMap;
  if (!m || m.version !== 1 || !Array.isArray(m.entries) || !m.entries.every(isEntry)) {
    throw new MapUnreadableError(path, "unexpected shape");
  }
  return m;
}

/** Atomic write, directory 0700, file 0600. Used by `brain-os link` and setup. */
export function writeMap(map: WorkspaceMap, path = mapPath()): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(map, null, 2) + "\n", { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

export function realpathOrNull(p: string): string | null {
  try { return realpathSync(p); } catch { return null; }
}

function components(p: string): string[] {
  return p.split(sep).filter(Boolean);
}

/** true when `inner` equals `outer` or lies inside it, compared component by component. */
export function isWithin(inner: string, outer: string): boolean {
  const a = components(inner);
  const b = components(outer);
  if (b.length > a.length) return false;
  return b.every((c, i) => a[i] === c);
}

export type MatchResult =
  | { status: "none" }
  | { status: "ambiguous"; candidates: MapEntry[] }
  | { status: "match"; entry: MapEntry };

export function matchFolder(cwd: string, map: WorkspaceMap): MatchResult {
  const real = realpathOrNull(cwd);
  if (!real) return { status: "none" };
  const hits = map.entries
    .map((e) => ({ e, p: realpathOrNull(e.path) ?? e.path }))
    .filter(({ p }) => isWithin(real, p));
  if (hits.length === 0) return { status: "none" };
  const depth = (p: string) => components(p).length;
  const deepest = Math.max(...hits.map((h) => depth(h.p)));
  const top = hits.filter((h) => depth(h.p) === deepest);
  if (top.length > 1) return { status: "ambiguous", candidates: top.map((h) => h.e) };
  return { status: "match", entry: top[0].e };
}

// ── Git identity (hardened runner from 0.11.1) ──────────────────────────────

function gitLines(dir: string, args: string[]): string[] | null {
  try {
    const out = execFileSync("git", [...GIT_SAFE_CONFIG, "--no-optional-locks", "-C", dir, ...args], {
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
      env: sanitizedGitEnv(),
    });
    // Only the line end is dropped, never spaces: a path may end in one.
    return out.split("\n").map((l) => l.replace(/\r$/, "")).filter((l) => l.length > 0);
  } catch {
    return null;
  }
}

/** Toplevel of the Git work tree containing dir, or null (not a repo / git missing / unsafe). */
export function gitToplevel(dir: string): string | null {
  const out = gitLines(dir, ["rev-parse", "--show-toplevel"]);
  return out && out[0] ? realpathOrNull(out[0]) : null;
}

/**
 * What Git shows for one path: asked
 * per path, with literal pathspecs (a name is data, never a pattern), from
 * `dir` (a folder where Git answers). "visible" = untracked and not ignored,
 * "tracked" = in the index, "hidden" = neither, null = Git couldn't say (a
 * failed call is never "hidden").
 */
export function gitShows(dir: string, path: string): "visible" | "tracked" | "hidden" | null {
  const run = (args: string[]) => spawnSync("git", [...GIT_SAFE_CONFIG, "--no-optional-locks", "--literal-pathspecs", "-C", dir, ...args, "--", path], { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"], env: sanitizedGitEnv() });
  const others = run(["ls-files", "--others", "--exclude-standard", "-z"]);
  if (others.status !== 0) return null;
  if (others.stdout.length > 0) return "visible";
  const tracked = run(["ls-files", "-z"]);
  if (tracked.status !== 0) return null;
  return tracked.stdout.length > 0 ? "tracked" : "hidden";
}

/** Whether Git tracks anything at or under `rel` (relative to dir); null when Git can't say. */
export function gitTracksAny(dir: string, rel: string): boolean | null {
  const out = gitLines(dir, ["--literal-pathspecs", "ls-files", "--", rel]);
  return out === null ? null : out.length > 0;
}

/** Identity of the repo at dir: sorted root commits + realpath of the common dir. */
export function repoIdentity(dir: string): RepoIdentity | null {
  if (lazyFetchCannotBeStopped(dir)) return null;
  const common = gitLines(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const roots = gitLines(dir, ["rev-list", "--max-parents=0", "HEAD"]);
  if (!common || !common[0] || !roots || roots.length === 0) return null;
  const commonReal = realpathOrNull(common[0]);
  if (!commonReal) return null;
  return { root_commits: [...roots].sort(), common_dir: commonReal };
}

export function sameIdentity(a: RepoIdentity, b: RepoIdentity): boolean {
  return a.common_dir === b.common_dir &&
    a.root_commits.length === b.root_commits.length &&
    a.root_commits.every((c, i) => c === b.root_commits[i]);
}

// ── Resolution used by the start pack (one line, no pack, on any doubt) ─────

// Moved to scope-notices.ts (no node imports); re-exported unchanged.
export type { ResolveStatus } from "./scope-notices.js";
import type { ResolveStatus } from "./scope-notices.js";
export { RESOLVE_NOTICE } from "./scope-notices.js";

export interface Resolution {
  status: ResolveStatus;
  entry?: MapEntry;
  candidates?: string[];
}


export function storeLooksValid(store: string): boolean {
  try {
    return statSync(join(store, "entities")).isDirectory();
  } catch {
    return false;
  }
}

export interface ResolveOptions {
  /** Where the map lives (default ~/.config/brain-os/workspaces.json). */
  mapFile?: string;
  /**
   * How to confirm the linked store exists. Default: a local directory check.
   * A test harness can pass a check that asks a store in another container
   * over MCP, when the store is not on the agent's filesystem.
   */
  storeCheck?: (store: string) => boolean;
}

export function resolveProject(cwd: string, opts: ResolveOptions | string = {}): Resolution {
  const o: ResolveOptions = typeof opts === "string" ? { mapFile: opts } : opts;
  const path = o.mapFile ?? mapPath();
  const storeOk = o.storeCheck ?? ((store: string) => {
    const real = realpathOrNull(store);
    return !!real && storeLooksValid(real);
  });
  let map: WorkspaceMap;
  try { map = readMap(path); } catch { return { status: "map_unreadable" }; }
  const m = matchFolder(cwd, map);
  if (m.status === "none") return { status: "unlinked" };
  if (m.status === "ambiguous") return { status: "ambiguous", candidates: m.candidates.map((c) => c.entity_id) };
  const entry = m.entry;
  if (!storeOk(entry.store)) return { status: "store_missing", entry };
  if (entry.kind === "plain") return { status: "ok", entry };
  // git-bound: never downgraded to plain
  const top = gitToplevel(cwd);
  if (!top) return { status: "git_unavailable", entry };
  const linked = realpathOrNull(entry.path);
  if (!linked) return { status: "repo_mismatch", entry };
  if (top !== linked) {
    return { status: isWithin(top, linked) ? "worktree_unlinked" : "repo_mismatch", entry };
  }
  const id = repoIdentity(linked);
  if (!id) return { status: "git_unavailable", entry };
  if (!entry.repo || !sameIdentity(id, entry.repo)) return { status: "repo_mismatch", entry };
  return { status: "ok", entry };
}

/** Walk up from dir to the nearest existing BrainOS store; never creates one. */
export function findStoreUpwards(dir: string): string | null {
  let cur = realpathOrNull(dir);
  while (cur) {
    const candidate = join(cur, ".brain");
    if (existsSync(join(candidate, "entities"))) return realpathOrNull(candidate);
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
  return null;
}
