// Where each item came from (provenance and the repo snapshot).
//
// Every write of an entity goes through writeEntity(). It compares the stored
// entity with the one being written and stamps next_move, blocked and each
// open item with {content_hash, created_at, updated_at, source}. The source is
// the server's own ctx.source ("local" for a stdio session), never parsed from
// the text. Read rule: a stamp counts only when its content_hash equals the
// hash of the current text, so a hand edit of the file can never inherit the
// old date or source; it reads as unknown.
//
// When next_move changes (and when a wrap asks for it) the repo state of each
// folder linked to this project is recorded: branch, HEAD and a worktree hash
// over status, the diff against HEAD and the content of untracked files
// (bounded). The snapshot is valid only for the next_move text it names.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { closeSync, lstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import type { Entity } from "../schemas/entity.js";
import { mutateEntity, type ToolContext } from "../storage/adapter.js";
import { changedGroups, revsOf, EntityRevConflictError } from "../storage/entity-store.js";
import { GIT_SAFE_CONFIG, sanitizedGitEnv, lazyFetchCannotBeStopped, repoFilterOverrides } from "../tools/project-evidence-scan.js";
import { readMap, realpathOrNull, gitToplevel } from "./workspace-map.js";
import { getBrainDir } from "./file-store.js";

export interface Meta {
  content_hash: string;
  created_at: string;
  updated_at: string;
  source: string;
}

export interface RepoSnapshot {
  path: string;
  branch: string | null;
  head: string | null;
  worktree_hash: string | "untracked_unverified" | null;
  next_move_hash: string;
  at: string;
}

export interface Provenance {
  next_move?: Meta;
  blocked?: Meta;
  /** keyed by content_hash of the item text */
  items?: Record<string, Meta>;
  repo_snapshots?: RepoSnapshot[];
}

export const MAX_UNTRACKED_FILES = 500;
export const MAX_UNTRACKED_BYTES = 1024 * 1024;

export function hashText(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function prov(e: Entity): Provenance {
  return ((e as unknown as { provenance?: Provenance }).provenance ??= {});
}

function stampOne(prev: Meta | undefined, text: string | null | undefined, source: string, now: string): Meta | undefined {
  if (text === null || text === undefined || text === "") return undefined;
  const h = hashText(text);
  if (prev && prev.content_hash === h) return prev;
  return { content_hash: h, created_at: now, updated_at: now, source };
}

/** Pure: stamps `after` from `before` (null when new). Returns true when next_move text changed. */
export function stampProvenance(before: Entity | null, after: Entity, source: string, now: string): boolean {
  const pb = before ? ((before as unknown as { provenance?: Provenance }).provenance ?? {}) : {};
  const pa = prov(after);
  // fields
  const nm = stampOne(pb.next_move, after.next_move, source, now);
  if (nm) pa.next_move = nm; else delete pa.next_move;
  const bl = stampOne(pb.blocked, after.blocked, source, now);
  if (bl) pa.blocked = bl; else delete pa.blocked;
  // items: keep stamps of unchanged items, new stamps for new texts, drop the rest
  const items: Record<string, Meta> = {};
  for (const text of after.open_questions ?? []) {
    const h = hashText(text);
    items[h] = pb.items?.[h] ?? { content_hash: h, created_at: now, updated_at: now, source };
  }
  pa.items = items;
  // snapshots only stay valid for the next_move they were taken for
  const nmHash = after.next_move ? hashText(after.next_move) : "";
  pa.repo_snapshots = (pb.repo_snapshots ?? []).filter((s) => s.next_move_hash === nmHash);
  return (before?.next_move ?? "") !== (after.next_move ?? "");
}

export interface ReadMeta { date: string | null; source: string | null; known: boolean }

const UNKNOWN: ReadMeta = { date: null, source: null, known: false };

export function readFieldMeta(e: Entity, field: "next_move" | "blocked"): ReadMeta {
  const text = field === "next_move" ? e.next_move : e.blocked;
  const m = (e as unknown as { provenance?: Provenance }).provenance?.[field];
  if (!text || !m || m.content_hash !== hashText(text)) return UNKNOWN;
  return { date: m.updated_at, source: m.source, known: true };
}

export function readItemMeta(e: Entity, text: string): ReadMeta {
  const m = (e as unknown as { provenance?: Provenance }).provenance?.items?.[hashText(text)];
  if (!m || m.content_hash !== hashText(text)) return UNKNOWN;
  return { date: m.updated_at, source: m.source, known: true };
}

// ── Repo snapshot ───────────────────────────────────────────────────────────

export function gitOut(dir: string, args: string[], extra: string[] = []): Buffer | null {
  try {
    return execFileSync("git", [...GIT_SAFE_CONFIG, ...extra, "--no-optional-locks", "-C", dir, ...args], {
      timeout: 5000, stdio: ["ignore", "pipe", "ignore"], env: sanitizedGitEnv(), maxBuffer: 64 << 20,
    });
  } catch {
    return null;
  }
}

function hashFileBounded(path: string): string | null {
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.size > MAX_UNTRACKED_BYTES) return null;
    const fd = openSync(path, "r");
    try {
      const buf = Buffer.alloc(st.size);
      readSync(fd, buf, 0, st.size, 0);
      return createHash("sha256").update(buf).digest("hex");
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** Worktree hash for the repo snapshot; "untracked_unverified" over the bounds; null if Git can't be run safely. */
export function worktreeHash(from: string, store?: string): string | "untracked_unverified" | null {
  // Always the whole repository from its top, whatever subfolder the session
  // started in (pathspecs were relative to the subfolder).
  const dir = gitOut(from, ["rev-parse", "--show-toplevel"])?.toString("utf8").trim() || from;
  if (lazyFetchCannotBeStopped(dir)) return null;
  const filters = repoFilterOverrides(dir);
  if (filters === null) return null; // status would run a filter we cannot switch off
  // the BrainOS store inside the repo is left out: its own writes are not repo work
  let rel = "";
  if (store) { try { const r = relative(realpathSync(dir), realpathSync(store)); if (r && !r.startsWith("..") && !isAbsolute(r)) rel = r.split(sep).join("/"); } catch { /* no store */ } }
  const spec = rel ? ["--", ":(top)", `:(top,exclude)${rel}`] : [];
  // a submodule's own filters must not run either
  const status = gitOut(dir, ["status", "--porcelain=v2", "-z", "--ignore-submodules=all", ...spec], filters);
  const diff = gitOut(dir, ["diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "HEAD", "--binary", ...spec], filters);
  const untracked = gitOut(dir, ["ls-files", "--others", "--exclude-standard", "-z", ...spec]);
  if (status === null || diff === null || untracked === null) return null;
  const files = untracked.toString("utf8").split("\0").filter(Boolean).sort();
  if (files.length > MAX_UNTRACKED_FILES) return "untracked_unverified";
  const h = createHash("sha256");
  h.update(status).update("\0diff\0").update(diff).update("\0untracked\0");
  for (const f of files) {
    const fh = hashFileBounded(join(dir, f));
    if (fh === null) return "untracked_unverified";
    h.update(f).update("\0").update(fh).update("\0");
  }
  return h.digest("hex");
}

export function takeSnapshot(dir: string, nextMove: string, now: string, store?: string): RepoSnapshot {
  const branch = gitOut(dir, ["rev-parse", "--abbrev-ref", "HEAD"])?.toString("utf8").trim() || null;
  const head = gitOut(dir, ["rev-parse", "HEAD"])?.toString("utf8").trim() || null;
  return { path: dir, branch, head, worktree_hash: worktreeHash(dir, store), next_move_hash: hashText(nextMove), at: now };
}

/** Folders linked to this project and this store, from the user's map. Unreadable map = none. */
export function linkedFolders(entityId: string): string[] {
  let store: string | null;
  try { store = realpathOrNull(getBrainDir()); } catch { return []; }
  if (!store) return [];
  try {
    return readMap().entries
      .filter((e) => e.entity_id === entityId && e.kind === "git" && (realpathOrNull(e.store) ?? e.store) === store)
      .map((e) => realpathOrNull(e.path))
      .filter((p): p is string => !!p && gitToplevel(p) === p);
  } catch {
    return [];
  }
}

export interface WriteOptions { snapshot?: boolean; now?: string }

/**
 * The one entity writer. Stamps provenance against what is stored now, takes
 * repo snapshots when next_move changed (or when asked, e.g. at wrap), then
 * writes through the storage adapter.
 */
export async function writeEntity(ctx: ToolContext, entityId: string, entity: Entity, opts: WriteOptions = {}): Promise<void> {
  const now = opts.now ?? new Date().toISOString();
  // Inside the store's lock on the CURRENT file: a group this write changes must not have moved since the caller
  // read it (revs only increase, so A→B→A is caught); stamps are computed
  // against what is stored now.
  await mutateEntity(ctx.storage, entityId, (current) => {
    if (current) {
      const base = revsOf(entity);
      const cur = revsOf(current);
      const stale = changedGroups(current, entity).filter((g) => base[g] !== cur[g]);
      if (stale.length) throw new EntityRevConflictError(entityId, stale);
    }
    const out = structuredClone(entity) as Entity;
    stampForWrite(entityId, current, out, ctx.source ?? "local", now, !!opts.snapshot);
    return out;
  });
}

/**
 * The one entity read→modify→write with provenance: build() gets a private
 * copy of the CURRENT entity (null when missing), read under the store's lock,
 * and returns the new one (or null to write nothing). It can never be stale,
 * so writers touching different fields never conflict. Stamps and repo
 * snapshots are computed against that same current file.
 */
export async function mutateWithProvenance(
  ctx: ToolContext,
  entityId: string,
  build: (current: Entity | null) => Promise<Entity | null> | Entity | null,
  opts: WriteOptions = {},
): Promise<Entity | null> {
  const now = opts.now ?? new Date().toISOString();
  return mutateEntity(ctx.storage, entityId, async (current) => {
    const out = await build(current ? (structuredClone(current) as Entity) : null);
    if (!out) return null;
    stampForWrite(entityId, current, out, ctx.source ?? "local", now, !!opts.snapshot);
    return out;
  });
}

/**
 * Stamps `out` against `before` (the file as it is now, or a reconstructed
 * earlier state for an undo) and records repo snapshots when next_move changed
 * or when asked (a wrap). Every entity write path calls this, in the lock.
 */
export function stampForWrite(entityId: string, before: Entity | null, out: Entity, source: string, now: string, snapshot: boolean): void {
  (out as unknown as { provenance?: Provenance }).provenance = structuredClone((before as unknown as { provenance?: Provenance } | null)?.provenance ?? {});
  const nextMoveChanged = stampProvenance(before, out, source, now);
  if ((nextMoveChanged || snapshot) && out.next_move) {
    const p = prov(out);
    let store: string | undefined;
    try { store = getBrainDir(); } catch { /* none */ }
    const fresh = linkedFolders(entityId).map((dir) => takeSnapshot(dir, out.next_move, now, store));
    const keep = (p.repo_snapshots ?? []).filter((s) => !fresh.some((f) => f.path === s.path));
    p.repo_snapshots = [...keep, ...fresh];
  }
}

/**
 * Undo (wrap ledger): the stamps for restored text come back exactly as they
 * were before the wrap (or from the current file for fields the undo does not
 * touch); nothing new is minted, so a legacy item stays "unknown". Returns
 * undefined when nothing is stamped and there were no stamps before.
 */
export function restoreProvenance(restored: Entity, before: Provenance | null | undefined, current: Provenance | undefined, mintedAt?: string): Provenance | undefined {
  // stamps the wrap itself minted (created at the wrap's time) never survive its undo
  const own = (m: Meta | undefined) => !!m && mintedAt !== undefined && m.created_at === mintedAt;
  const match = (text: string | null | undefined, ...ms: Array<Meta | undefined>) =>
    text ? ms.find((m) => m && !own(m) && m.content_hash === hashText(text)) : undefined;
  const out: Provenance = {};
  const nm = match(restored.next_move, before?.next_move, current?.next_move);
  if (nm) out.next_move = nm;
  const bl = match(restored.blocked, current?.blocked, before?.blocked);
  if (bl) out.blocked = bl;
  const items: Record<string, Meta> = {};
  for (const text of restored.open_questions ?? []) {
    const h = hashText(text);
    // a stamp the wrap did not mint is the newest truth for that text
    const c = current?.items?.[h];
    const m = c && !own(c) ? c : before?.items?.[h];
    if (m) items[h] = m;
  }
  const nmHash = restored.next_move ? hashText(restored.next_move) : "";
  const snaps = [...(before?.repo_snapshots ?? []), ...(current?.repo_snapshots ?? [])].filter((x) => x.next_move_hash === nmHash);
  const seen = new Set<string>();
  const uniq = snaps.filter((x) => (seen.has(x.path) ? false : (seen.add(x.path), true)));
  if (before) { out.items = items; out.repo_snapshots = uniq; return out; }
  if (Object.keys(items).length) out.items = items;
  if (uniq.length) out.repo_snapshots = uniq;
  return Object.keys(out).length ? out : undefined;
}
