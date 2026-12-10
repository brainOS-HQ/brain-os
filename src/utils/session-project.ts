// The session's project for the strict project scope guard.
// LOCAL ONLY: reads the folder links (git, ~/.config/brain-os), so only
// src/local-tools.ts imports it.
//
// Folder set: every file:// root the client reports, else the server's working
// folder. Never a tool input, never an env value (BRAIN_OS_CONFIG_DIR picks the
// map file and BRAIN_DIR the served store; neither names a project).
// A link counts ("ok") only when it names the store this server serves and the
// project exists in it. Several roots: all ok with one project = that project;
// ok roots with different projects = roots_mixed; any doubt = that doubt; ok +
// unlinked = the linked project; all unlinked = unlinked (a routed start:
// routed_unlinked). Every doubt fails narrow in the tools.
import { statSync } from "node:fs";
import { dirname } from "node:path";
import { resolveProject, realpathOrNull, mapPath, isWithin, gitToplevel, repoIdentity, type Resolution, type MapEntry } from "./workspace-map.js";
import type { SessionStatus } from "./scope-notices.js";

/** Rejects when the promise has not settled within ms (the roots/list limit). */
function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} did not answer within ${ms} ms`)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export interface SessionProject {
  status: SessionStatus;
  /** Set only when status is "ok": the one linked project. */
  entityId?: string;
  /** Set only when status is "roots_mixed": the linked projects of the session's folders (ids only). */
  projects?: string[];
}

/**
 * A Git worktree inside a linked
 * repository counts as that repository's project only when Git confirms it
 * shares the linked repository's Git common dir (and the same root commits).
 * A nested repository has its own common dir and stays a doubt.
 */
export function sharesLinkedRepo(dir: string, entry: MapEntry): boolean {
  if (entry.kind !== "git" || !entry.repo) return false;
  const top = gitToplevel(dir);
  const id = top ? repoIdentity(top) : null;
  return !!id && id.common_dir === entry.repo.common_dir &&
    id.root_commits.length === entry.repo.root_commits.length &&
    id.root_commits.every((c, i) => c === entry.repo!.root_commits[i]);
}

export interface SessionResolverDeps {
  /** The client's file:// roots as paths; null when it reports none or can't answer. */
  roots: () => Promise<string[] | null>;
  /** What the client declared: no roots capability, roots without change notices, or roots with them. */
  rootsCapability: () => "none" | "roots" | "roots_list_changed";
  /** The store this server serves (realpath compared), or null when there is none. */
  servedStore: () => string | null;
  /** Whether the served store holds this project. */
  projectExists: (entityId: string) => Promise<boolean>;
  /** True for a routed start (BRAIN_OS_ROUTED=1): a later unlinked resolve is a doubt. */
  routed?: boolean;
  cwd?: () => string;
  resolve?: (dir: string) => Resolution;
  /** Whether a worktree folder shares the linked repository (default: Git's common dir, sharesLinkedRepo). */
  sharesRepo?: (dir: string, entry: MapEntry) => boolean;
  mapFile?: () => string;
  now?: () => number;
  /** How long a resolve result is reused (default 5 s). */
  ttlMs?: number;
  /** Per-call roots limit for clients that don't announce changes (default 1.5 s). */
  rootsTimeoutMs?: number;
}

export interface SessionResolver {
  get(): Promise<SessionProject>;
  /** The client sent notifications/roots/list_changed. */
  rootsChanged(): void;
}

export const SESSION_CACHE_MS = 5_000;
export const ROOTS_TIMEOUT_MS = 1_500;

function mapStamp(path: string): string {
  try {
    const s = statSync(path);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return "none";
  }
}

export function createSessionResolver(deps: SessionResolverDeps): SessionResolver {
  const cwd = deps.cwd ?? (() => process.cwd());
  const resolve = deps.resolve ?? ((d: string) => resolveProject(d));
  const sharesRepo = deps.sharesRepo ?? sharesLinkedRepo;
  const mapFile = deps.mapFile ?? mapPath;
  const now = deps.now ?? Date.now;
  const ttl = deps.ttlMs ?? SESSION_CACHE_MS;
  const rootsLimit = deps.rootsTimeoutMs ?? ROOTS_TIMEOUT_MS;

  // undefined = never answered; null = answered "none".
  let known: string[] | null | undefined;
  let stale = true;
  let cache: { key: string; at: number; value: SessionProject } | null = null;
  // The last ok answer: one slow git call at a cache expiry does not flip a
  // healthy folder to git_unavailable for a whole window.
  let lastOk: { key: string; at: number; value: SessionProject } | null = null;

  async function folders(): Promise<string[] | "unavailable"> {
    const cap = deps.rootsCapability();
    if (cap === "none") return [cwd()];
    // A client that announces changes is asked once, then again after each notice.
    if (cap === "roots" || stale || known === undefined) {
      const afterNotice = cap === "roots_list_changed" && stale && known !== undefined;
      try {
        const r = await withTimeout(deps.roots(), rootsLimit, "roots/list");
        known = r;
        stale = false;
      } catch {
        // No answer in time, or the request failed: the
        // last known answer, else fail narrow; asked again on the next call.
        // After a roots/list_changed notice the old roots are known to be out of date.
        if (known === undefined || afterNotice) return "unavailable";
      }
    }
    return known && known.length > 0 ? known : [cwd()];
  }

  async function compute(dirs: string[]): Promise<SessionProject> {
    const served = (() => { const s = deps.servedStore(); return s ? realpathOrNull(s) : null; })();
    let firstDoubt: SessionStatus | null = null;
    const linked = new Set<string>();
    for (const d of dirs) {
      const r = resolve(d);
      if (r.status === "unlinked") continue;
      // A worktree of the linked repository (same Git common dir) counts as
      // the link; the store check below still applies.
      const worktreeOfLink = r.status === "worktree_unlinked" && !!r.entry && sharesRepo(d, r.entry);
      if ((r.status !== "ok" && !worktreeOfLink) || !r.entry) { firstDoubt ??= r.status; continue; }
      const store = realpathOrNull(r.entry.store);
      // A link counts only when it names the store this server serves. A routed start serving a store nested in the linked
      // repository (two projects in one repository, routed.ts) gets its own
      // notice, with no relink advice: relinking would move the problem.
      if (!served || !store || store !== served) {
        const linkedRepo = r.entry.kind === "git" ? realpathOrNull(r.entry.path) : null;
        const nested = !!deps.routed && !!served && !!linkedRepo && isWithin(dirname(served), linkedRepo);
        firstDoubt ??= nested ? "store_nested" : "store_mismatch";
        continue;
      }
      linked.add(r.entry.entity_id);
    }
    if (firstDoubt) return { status: firstDoubt };
    if (linked.size > 1) return { status: "roots_mixed", projects: [...linked].sort() };
    if (linked.size === 1) {
      const [id] = [...linked];
      let exists = false;
      try { exists = await deps.projectExists(id); } catch { exists = false; }
      return exists ? { status: "ok", entityId: id } : { status: "project_missing" };
    }
    return { status: deps.routed ? "routed_unlinked" : "unlinked" };
  }

  return {
    rootsChanged() { stale = true; },
    async get() {
      const f = await folders();
      if (f === "unavailable") return { status: "roots_unavailable" };
      const key = JSON.stringify([[...f].sort(), mapStamp(mapFile()), deps.servedStore() ?? ""]);
      const t = now();
      if (cache && cache.key === key && t - cache.at < ttl) return cache.value;
      let value = await compute(f);
      if (value.status === "git_unavailable" && lastOk && lastOk.key === key && t - lastOk.at < 2 * ttl) value = lastOk.value;
      else if (value.status === "ok") lastOk = { key, at: t, value };
      cache = { key, at: t, value };
      return value;
    },
  };
}
