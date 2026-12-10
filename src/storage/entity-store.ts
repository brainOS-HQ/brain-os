// Local entity files under one lock, with per-group revisions (automatic wrap
// for 0.12.0).
//
//  - One cross-process lock, `entities`, serializes every entity writer
//    (entity_update/create, plan writes, decision/technical-profile writes,
//    wrap_prepare/auto/undo, sync pull and the sync-push local write-back,
//    maintenance). Lock order: entities → memories → embeddings → audit.
//  - Before any entity read or write, an interrupted wrap commit is rolled
//    forward: recoverJournal(".brain/wrap") under the lock (read-path
//    recovery, so another process opening the store mid-recovery is covered).
//  - Every in-repo writer does its read→modify→write INSIDE the lock through
//    one helper, mutateEntity(id, fn): it always
//    modifies the current file, so it can never roll back anything.
//  - Each entity carries `revs: {routine, questions, status, other}` (numbers
//    only, local only: never synced). `other` covers every field outside the
//    three named groups (plan, last_decision, technical_profile, priority,
//    momentum, aliases, related_entities, …), so the whole entity is covered.
//    Every write advances the rev of each group whose fields changed. A
//    snapshot write (putEntity) whose base revs are older than the file's for
//    a group it would change is refused (EntityRevConflictError) instead of
//    overwriting newer state; A→B→A is caught because revs only increase.

import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import type { Entity } from "../schemas/entity.js";
import { getBrainDir, getEntitiesDir, readJsonFile } from "../utils/file-store.js";
import { withFileLock, type LockHandle } from "../utils/file-lock.js";
import { commitFiles, recoverJournal, writeFileDurable, type FileWrite } from "./local-lock.js";

export const REV_GROUPS = {
  routine: ["next_move", "evidence_of_progress"],
  questions: ["open_questions", "resolved_questions"],
  status: ["status", "mode", "mode_reason", "blocked"],
} as const;
export type NamedGroup = keyof typeof REV_GROUPS;
/** "other" = every field not in a named group (see otherFields). */
export type RevGroup = NamedGroup | "other";
export type Revs = Record<RevGroup, number>;
const GROUPS: RevGroup[] = ["routine", "questions", "status", "other"];
const NAMED = new Set<string>(Object.values(REV_GROUPS).flat());
/** Bookkeeping that every write touches: in no group, so disjoint writers never conflict on it. */
// provenance: stamps are recomputed under the lock from the
// current file by the one writer (utils/provenance.ts), so they never decide a
// conflict and are never lost to one.
const UNGROUPED = new Set(["revs", "last_updated", "provenance"]);

/** The fields of a group, across two versions (other = everything not named). */
function groupFields(g: RevGroup, a: Record<string, unknown>, b: Record<string, unknown>): string[] {
  if (g !== "other") return [...REV_GROUPS[g]];
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => !NAMED.has(k) && !UNGROUPED.has(k));
}

export class EntityRevConflictError extends Error {
  readonly code = "entity_rev_conflict";
  constructor(readonly entityId: string, readonly groups: RevGroup[]) {
    super(`entity_rev_conflict: "${entityId}" changed since it was read (${groups.join(", ")}); nothing was written. Read it again and retry.`);
    this.name = "EntityRevConflictError";
  }
}

export function revsOf(e: Partial<Entity> | null | undefined): Revs {
  const r = (e as { revs?: Partial<Revs> } | null | undefined)?.revs ?? {};
  const n = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : 0);
  return { routine: n(r.routine), questions: n(r.questions), status: n(r.status), other: n(r.other) };
}

const canon = (v: unknown) => JSON.stringify(v ?? null);

/** Groups whose fields differ between two versions of an entity. */
export function changedGroups(before: Partial<Entity> | null, after: Partial<Entity>): RevGroup[] {
  const b = (before ?? {}) as Record<string, unknown>;
  const a = after as Record<string, unknown>;
  return GROUPS.filter((g) => groupFields(g, a, b).some((f) => canon(b[f]) !== canon(a[f])));
}

/** The next revs after a write that changes `groups`. */
export function advance(current: Revs, groups: RevGroup[]): Revs {
  const next = { ...current };
  for (const g of groups) next[g] = current[g] + 1;
  return next;
}

// ── Paths ───────────────────────────────────────────────────────────────────

/**
 * The only files a wrap journal may name: this store's
 * entities/<id>.json, sessions/<id>.json and wrap/ledger.json, by real path.
 */
export function journalTargetOk(p: string): boolean {
  if (!isAbsolute(p)) return false;
  let brain: string;
  let parent: string;
  try { brain = realpathSync(getBrainDir()); parent = realpathSync(dirname(p)); } catch { return false; }
  const rel = relative(brain, join(parent, basename(p))).split(sep).join("/");
  return /^(?:entities|sessions)\/[A-Za-z0-9][A-Za-z0-9_-]{0,127}\.json$/.test(rel) || rel === "wrap/ledger.json"
    // Lossless wrap: held items, their index and the extraction offsets.
    || /^wrap\/staged\/(?:answered\/)?st-[0-9a-f]{24}\.json$/.test(rel) || rel === "wrap/staged/index.json" || rel === "wrap/extract-state.json"
    // the audit cursor, moved forward only inside a wrap ledger commit
    || rel === "wrap/audit-index.json";
}

export function getWrapDir(): string {
  return join(getBrainDir(), "wrap");
}
export function entityPath(id: string): string {
  return join(getEntitiesDir(), `${id}.json`);
}
const JOURNAL = "commit-journal.json";

// ── Lock ────────────────────────────────────────────────────────────────────

// Same-process chain, so this process's writers queue instead of polling
// their own lock file; the file lock serializes against other processes.
let chain: Promise<unknown> = Promise.resolve();
// The handle held by the CURRENT async context: a read
// inside a lock holder's work reads directly under that handle; any other read
// takes the lock itself. A process-wide counter is not enough: an unrelated
// read running while this process held the lock would skip it and could see a
// multi-file wrap commit half applied.
const held = new AsyncLocalStorage<LockHandle>();
function heldHandle(): LockHandle | undefined {
  const h = held.getStore();
  return h && !h.isReleased ? h : undefined;
}

/**
 * Run fn holding the `entities` lock, after rolling an interrupted wrap commit
 * forward. Pass `reuse` when the caller already holds it (no re-acquisition).
 */
export function withEntitiesLock<T>(fn: (h: LockHandle) => Promise<T>, reuse?: LockHandle): Promise<T> {
  const body = (h: LockHandle) =>
    held.run(h, async () => {
      await recoverWrap(h);
      return fn(h);
    });
  // Already inside this async context's lock (a tool's whole read→write run
  // in entityTransaction): nest under the same handle, never re-acquire.
  if (reuse) return withFileLock("entities", body, { reuse });
  const inherited = heldHandle();
  if (inherited) return body(inherited); // same async context already holds it: nest, never re-acquire
  const run = chain.then(() => withFileLock("entities", body), () => withFileLock("entities", body));
  chain = run.catch(() => undefined);
  return run;
}

/** Hooks run (with the held handle) on every recovery pass, replayed or not. */
const afterRecover: Array<(h: LockHandle) => Promise<void>> = [];
export function onWrapRecovered(fn: (h: LockHandle) => Promise<void>): void {
  afterRecover.push(fn);
}

/** Roll forward an interrupted wrap commit. Call only under the entities lock. */
export async function recoverWrap(h: LockHandle): Promise<boolean> {
  h.assertHolds("entities");
  const replayed = await recoverJournal(getWrapDir(), journalTargetOk);
  // A process that never loaded the wrap module (a sync script) still
  // completes derived audit lines: load it whenever a ledger exists.
  if (!afterRecover.length && existsSync(join(getWrapDir(), "ledger.json"))) await import("../tools/wrap-ledger.js");
  // A damaged ledger must not break every entity read and write:
  // the wrap tools still fail closed when they load it themselves.
  for (const fn of afterRecover) {
    try { await fn(h); } catch { /* reported by the wrap tools */ }
  }
  return replayed;
}

/** True when an interrupted wrap commit is waiting (cheap read-path check). */
export function wrapJournalPending(): boolean {
  return existsSync(join(getWrapDir(), JOURNAL));
}

// ── Reads ───────────────────────────────────────────────────────────────────

// The store's reader: missing → null; unreadable, truncated or literal null →
// BrainStoreCorruptError, so a damaged file is never rebuilt with defaults.
function readEntityFile(id: string): Promise<Entity | null> {
  return readJsonFile<Entity>(entityPath(id));
}

/**
 * Every entity read runs under the entities lock: the
 * lock pass rolls an interrupted wrap commit forward, and holding it while
 * reading means a live multi-file commit is never seen half applied. Inside a
 * lock holder's work (same async context) the held handle is used directly.
 */
function underReadLock<T>(fn: () => Promise<T>): Promise<T> {
  if (heldHandle()) return fn();
  return withEntitiesLock(() => fn());
}

export function readEntity(id: string): Promise<Entity | null> {
  return underReadLock(() => readEntityFile(id));
}

/**
 * The one whole-store entity read (adapter listEntities, the status brief, the
 * sync-push snapshot): one lock pass, so the snapshot is one consistent state.
 * `ids` limits it to those entities (missing ones are skipped).
 */
export async function readAllEntities(ids?: string[]): Promise<Entity[]> {
  return (await readAllEntityFiles(ids)).map((f) => f.entity);
}

/** readAllEntities with each file's id (its file name), for callers that key by file. */
export function readAllEntityFiles(ids?: string[]): Promise<Array<{ id: string; entity: Entity }>> {
  return underReadLock(async () => {
    const dir = getEntitiesDir();
    let names: string[];
    try {
      names = (await readdir(dir)).filter((f) => f.endsWith(".json")).sort();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
    if (ids) {
      const want = new Set(ids);
      names = names.filter((f) => want.has(f.slice(0, -5)));
    }
    const out: Array<{ id: string; entity: Entity }> = [];
    for (const f of names) {
      const e = await readJsonFile<Entity>(join(dir, f));
      if (e) out.push({ id: f.slice(0, -5), entity: e });
    }
    return out;
  });
}

/** Read under a held lock (no recovery: the lock holder already ran it). */
export function readEntityLocked(id: string, h: LockHandle): Promise<Entity | null> {
  h.assertHolds("entities");
  return readEntityFile(id);
}

// ── Writes ──────────────────────────────────────────────────────────────────

export interface EntityWriteOptions {
  /**
   * "guarded" (default): the object's own revs are the caller's base; a group
   * it changes must not have moved since. "sync": incoming data from another
   * copy (sync pull, sync-push write-back): no base check, revs are recomputed
   * here and never taken from the incoming object.
   */
  mode?: "guarded" | "sync";
  reuse?: LockHandle;
}

/** True when the record carries a revs object at all. */
export function hasRevsObject(e: unknown): boolean {
  const r = (e as { revs?: unknown } | null | undefined)?.revs;
  return !!r && typeof r === "object";
}
function seedRevs(): Revs {
  const t = Date.now();
  return { routine: t, questions: t, status: t, other: t };
}
/**
 * The base a read→modify→write passes to nextEntity: the file's own revs, or
 * none when the file has none (then the clock seed is the base).
 */
export function asBaseOf(current: Entity | null, out: Entity): Entity {
  if (hasRevsObject(current)) return { ...out, revs: revsOf(current) } as Entity;
  const { revs: _r, ...rest } = out as unknown as Record<string, unknown>;
  return rest as unknown as Entity;
}

export function nextEntity(id: string, current: Entity | null, data: Entity, mode: "guarded" | "sync"): { entity: Entity; changed: RevGroup[] } {
  const changed = changedGroups(current, data);
  // A record with no revs object (written before revs existed, or by an old
  // writer that dropped them) starts from the clock, never from 0, so rev
  // numbers never repeat across a drop and an older undo can't match them.
  const legacy = !!current && !hasRevsObject(current);
  const cur = legacy ? seedRevs() : revsOf(current);
  if (mode === "guarded" && current) {
    const base = legacy && !hasRevsObject(data) ? cur : revsOf(data);
    const stale = changed.filter((g) => base[g] !== cur[g]);
    if (stale.length) throw new EntityRevConflictError(id, stale);
  }
  const entity = { ...data, revs: advance(cur, changed) } as Entity;
  return { entity, changed };
}

/** Guarded read–modify–write of one entity file under the entities lock. */
export async function writeEntity(id: string, data: Entity, opts: EntityWriteOptions = {}): Promise<Entity> {
  return withEntitiesLock(async (h) => {
    const current = await readEntityLocked(id, h);
    const { entity } = nextEntity(id, current, data, opts.mode ?? "guarded");
    const dir = getEntitiesDir();
    if (!existsSync(dir)) await mkdir(dir, { recursive: true });
    await writeFileDurable(entityPath(id), JSON.stringify(entity, null, 2));
    return entity;
  }, opts.reuse);
}

/**
 * How a write that removes text also clears it from the automatic-wrap ledger.
 * "removed" = the item itself is gone (entity_create undo); "text_deleted" =
 * text was deleted from it (resolve_questions with delete_now). Both drop the item's undo batches, preparations and receipts and
 * scrub its wrap session records.
 */
export type WrapVoid = "removed" | "text_deleted";
type VoidPlanner = (entityId: string, kind: WrapVoid, h: LockHandle) => Promise<FileWrite[]>;
let voidPlanner: VoidPlanner | null = null;
/** wrap-ledger.ts registers the planner that returns the ledger/record writes. */
export function setWrapVoidPlanner(fn: VoidPlanner): void {
  voidPlanner = fn;
}

/** Test seam: crash injection inside a mutate-with-void commit. */
export const _mutateCommitHooks: { _afterJournal?: () => Promise<void>; _afterFile?: (i: number) => Promise<void> } = {};

export interface MutateOptions {
  reuse?: LockHandle;
  /**
   * Clear the item's wrap ledger content in the SAME journaled commit as the
   * entity write. A function is asked after fn ran (fn decides, e.g. only when
   * text was really deleted).
   */
  voidWraps?: WrapVoid | (() => WrapVoid | undefined);
}

/**
 * The one entity read→modify→write: fn receives a private copy of the
 * CURRENT file, read under the lock, and returns the new entity (or null to
 * write nothing). It can never be stale, so it never conflicts, and writers
 * touching disjoint groups never interfere. fn must not call another entity
 * writer (the lock is held). With voidWraps, the entity file and the ledger
 * scrub commit together: a crash leaves both done or both undone.
 */
export async function mutateEntity(
  id: string,
  fn: (current: Entity | null) => Promise<Entity | null> | Entity | null,
  opts: MutateOptions = {},
): Promise<Entity | null> {
  return withEntitiesLock(async (h) => {
    const current = await readEntityLocked(id, h);
    const out = await fn(current ? (structuredClone(current) as Entity) : null);
    if (!out) return null;
    const { entity } = nextEntity(id, current, asBaseOf(current, out), "guarded");
    const dir = getEntitiesDir();
    if (!existsSync(dir)) await mkdir(dir, { recursive: true });
    const text = JSON.stringify(entity, null, 2);
    const kind = typeof opts.voidWraps === "function" ? opts.voidWraps() : opts.voidWraps;
    if (kind && existsSync(join(getWrapDir(), "ledger.json"))) {
      if (!voidPlanner) await import("../tools/wrap-ledger.js");
      if (!voidPlanner) throw new Error("wrap ledger present but its void planner did not load; nothing was written");
      const extra = await voidPlanner(id, kind, h);
      await commitWrapFiles([{ path: entityPath(id), text }, ...extra], h, _mutateCommitHooks);
    } else {
      await writeFileDurable(entityPath(id), text);
    }
    return entity;
  }, opts.reuse);
}

/** Exclusive create (false when it exists), under the entities lock. */
export async function createEntityFile(id: string, data: Entity, reuse?: LockHandle): Promise<boolean> {
  return withEntitiesLock(async () => {
    const dir = getEntitiesDir();
    if (!existsSync(dir)) await mkdir(dir, { recursive: true });
    const entity = { ...data, revs: { routine: 0, questions: 0, status: 0, other: 0 } } as Entity;
    try {
      await writeFile(entityPath(id), JSON.stringify(entity, null, 2), { encoding: "utf-8", flag: "wx" });
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw e;
    }
  }, reuse);
}

/** Commit several files as one journaled transaction in .brain/wrap (lock held). */
export async function commitWrapFiles(files: FileWrite[], h: LockHandle, hooks?: Parameters<typeof commitFiles>[2]): Promise<void> {
  h.assertHolds("entities");
  await mkdir(getWrapDir(), { recursive: true });
  for (const d of new Set(files.map((f) => dirname(f.path)))) await mkdir(d, { recursive: true });
  await commitFiles(getWrapDir(), files, hooks);
}
