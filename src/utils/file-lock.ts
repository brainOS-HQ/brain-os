// Cross-process file lock for the local state that is rewritten
// read→modify→write by more than one process (several MCP servers, sync
// pull/push scripts, audit compaction): the entity files and the automatic-wrap
// ledger (`entities`), memories.json, embeddings.json,
// audit.jsonl.
//
// Protocol:
//   acquire   write {token,pid,host,started} to a tmp file, then link() it to
//             <name>.lock. link() is atomic and fails with EEXIST, so a lock
//             that exists always carries complete owner data.
//   busy      live pid, another host, or unreadable owner → wait, then
//             LockBusyError. Age alone NEVER breaks a lock (a suspended
//             laptop is not a dead process).
//   recover   only for a same-host owner whose pid is provably dead: take
//             <name>.recover (same link() acquire, never auto-recovered),
//             re-read <name>.lock under it, unlink only if it still carries
//             the dead token. Normal acquirers never delete, so a stale
//             decision can never remove a newer, live lock.
//   release   unlink only if the lock still carries our token.
//
// Handles are explicit: helpers that need a held lock take the handle instead
// of inheriting ambient context, a handle refuses concurrent use, and it is
// dead after release. Locks are taken in a fixed order; acquiring against the
// order while holding a passed handle throws.

import { randomBytes } from "node:crypto";
import { hostname, uptime } from "node:os";
import { basename, dirname, join } from "node:path";
import { link, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { getBrainDir } from "./file-store.js";

export type LockName = "extract" | "decisions" | "entities" | "memories" | "embeddings" | "audit";

// Fixed order: extract → decisions → entities → memories → embeddings → audit
// (decisions: standing rules; the lossless
// wrap's decision writes take decisions, then entities). extract sorts first: the
// transcript reader holds it for its whole run while it takes the others.
const ORDER: Record<LockName, number> = { extract: -2, decisions: -1, entities: 0, memories: 1, embeddings: 2, audit: 3 };

const DEFAULT_WAIT_MS: Record<LockName, number> = {
  extract: 1000,
  decisions: 15_000,
  entities: 15_000,
  memories: 15_000,
  embeddings: 15_000,
  audit: 30_000,
};

const POLL_MS = 20;

interface Owner {
  token: string;
  pid: number;
  host: string;
  started: string;
}

export class LockBusyError extends Error {
  readonly code = "lock_busy";
  constructor(
    readonly lockName: string,
    readonly path: string,
    readonly owner: Partial<Owner> | null,
  ) {
    const who = owner?.pid ? `pid ${owner.pid} on ${owner.host ?? "unknown host"}` : "an unknown owner";
    super(
      `lock_busy: ${lockName} is held by ${who}. If that process is no longer running, ` +
        `remove ${path} by hand and retry.`,
    );
    this.name = "LockBusyError";
  }
}

export class LockOrderError extends Error {
  constructor(want: LockName, held: LockName) {
    super(`lock order violation: cannot take "${want}" while holding "${held}" (order: extract → decisions → entities → memories → embeddings → audit)`);
    this.name = "LockOrderError";
  }
}

export class LockHandle {
  private released = false;
  private busy = false;

  constructor(
    readonly name: LockName,
    readonly token: string,
    private readonly path: string,
  ) {}

  get isReleased(): boolean {
    return this.released;
  }

  /** Run fn as the single current user of this handle. */
  async use<T>(fn: () => Promise<T>): Promise<T> {
    if (this.released) throw new Error(`lock handle "${this.name}" used after release`);
    if (this.busy) throw new Error(`lock handle "${this.name}" used concurrently`);
    this.busy = true;
    try {
      return await fn();
    } finally {
      this.busy = false;
    }
  }

  /** Assert that this is a live handle for `name` (helpers call this). */
  assertHolds(name: LockName): void {
    if (this.released) throw new Error(`lock handle "${this.name}" used after release`);
    if (this.name !== name) throw new Error(`expected a "${name}" lock handle, got "${this.name}"`);
  }

  async release(): Promise<void> {
    if (this.released) return;
    this.released = true;
    await unlinkIfToken(this.path, this.token);
  }
}

export interface AcquireOptions {
  /** Handles already held by the caller; used for the order check. */
  held?: LockHandle[];
  waitMs?: number;
  /** Test seam: runs after a dead owner is observed, before recovery starts. */
  beforeRecover?: () => Promise<void>;
}

function lockDir(): string {
  return join(getBrainDir(), ".locks");
}

function newToken(): string {
  return randomBytes(12).toString("hex");
}

async function readOwner(path: string): Promise<Owner | null | "missing"> {
  let raw: string;
  try {
    raw = await readFile(path, "utf-8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    return null;
  }
  try {
    const o = JSON.parse(raw) as Owner;
    if (typeof o.token !== "string" || typeof o.pid !== "number" || typeof o.host !== "string") return null;
    return o;
  } catch {
    return null;
  }
}

function pidIsDead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false; // exists and is signalable
  } catch (e) {
    // ESRCH: no such process. EPERM: exists but owned by someone else → alive.
    return (e as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/**
 * A same-host owner is dead when its pid is gone, or when it started before
 * this machine last booted (its pid may now belong to another process).
 * Owners on another host are never judged dead.
 */
function ownerIsDead(o: Owner): boolean {
  if (o.host !== hostname()) return false;
  if (pidIsDead(o.pid)) return true;
  const started = Date.parse(o.started);
  const bootedAt = Date.now() - uptime() * 1000;
  return Number.isFinite(started) && started < bootedAt - 60_000;
}

async function unlinkIfToken(path: string, token: string): Promise<boolean> {
  const owner = await readOwner(path);
  if (owner === "missing" || owner === null || owner.token !== token) return false;
  try {
    await unlink(path);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
}

/** One link() attempt. Returns the token on success, null if the path exists. */
async function tryLink(path: string): Promise<string | null> {
  await mkdir(lockDir(), { recursive: true });
  const token = newToken();
  const owner: Owner = { token, pid: process.pid, host: hostname(), started: new Date().toISOString() };
  const tmp = `${path}.tmp-${process.pid}-${token}`;
  await writeFile(tmp, JSON.stringify(owner), "utf-8");
  try {
    await link(tmp, path);
    return token;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return null;
    throw e;
  } finally {
    await unlink(tmp).catch(() => undefined);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Try to remove a lock whose owner was observed dead. Serialized by the
 * <name>.recover mutex; the dead token is re-checked under it.
 */
async function recover(path: string, deadToken: string, deadline: number): Promise<void> {
  const recoverPath = `${path}.recover`;
  let token: string | null = null;
  while (token === null) {
    token = await tryLink(recoverPath);
    if (token !== null) break;
    // a recovery that crashed leaves its own mutex behind: same rule
    const r = await readOwner(recoverPath);
    if (r !== "missing" && r !== null && ownerIsDead(r)) { await unlinkIfToken(recoverPath, r.token); continue; }
    if (Date.now() >= deadline) throw new LockBusyError(basename(path).replace(/\.lock$/, "") + " (recovery)", recoverPath, r === "missing" ? null : r);
    await sleep(POLL_MS);
  }
  try {
    const now = await readOwner(path);
    if (now !== "missing" && now !== null && now.token === deadToken) {
      await unlink(path).catch((e) => {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      });
    }
  } finally {
    await unlinkIfToken(recoverPath, token);
  }
}

export async function acquireLock(name: LockName, opts: AcquireOptions = {}): Promise<LockHandle> {
  for (const h of opts.held ?? []) {
    if (h.isReleased) throw new Error(`lock handle "${h.name}" used after release`);
    if (ORDER[h.name] >= ORDER[name]) throw new LockOrderError(name, h.name);
  }
  const path = join(lockDir(), `${name}.lock`);
  const deadline = Date.now() + (opts.waitMs ?? DEFAULT_WAIT_MS[name]);
  let lastOwner: Owner | null = null;

  for (;;) {
    const token = await tryLink(path);
    if (token !== null) return new LockHandle(name, token, path);

    const owner = await readOwner(path);
    if (owner === "missing") continue; // released between our link and read
    lastOwner = owner;
    if (owner && ownerIsDead(owner)) {
      if (opts.beforeRecover) await opts.beforeRecover();
      await recover(path, owner.token, deadline);
      // A recovery that could not run (recover mutex held until the deadline)
      // must not loop forever: the deadline applies on every iteration.
      if (Date.now() >= deadline) throw new LockBusyError(name, path, lastOwner);
      continue;
    }
    if (Date.now() >= deadline) throw new LockBusyError(name, path, lastOwner);
    await sleep(POLL_MS);
  }
}

/**
 * Run fn holding `name`. If the caller already holds it, pass that handle as
 * `reuse` and fn runs under it without re-acquiring.
 */
export async function withFileLock<T>(
  name: LockName,
  fn: (handle: LockHandle) => Promise<T>,
  opts: AcquireOptions & { reuse?: LockHandle } = {},
): Promise<T> {
  if (opts.reuse) {
    opts.reuse.assertHolds(name);
    return opts.reuse.use(() => fn(opts.reuse!));
  }
  const handle = await acquireLock(name, opts);
  try {
    return await fn(handle);
  } finally {
    await handle.release();
  }
}

// ── Synchronous takeover for a lock file outside .brain (setup.lock) ────────
//
// The same rules as above for a caller that cannot await: the lock is created
// whole by link(), and a dead owner's lock is removed only under
// <path>.recover, after re-reading it and finding exactly the bytes that were
// judged dead. A waiter that judged an old lock can then never delete the lock
// a faster waiter has just created.

const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Create `path` holding `body`, whole, or return false when it already exists. */
export function linkCreateSync(path: string, body: string, mode = 0o600): boolean {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${newToken()}`;
  const fd = openSync(tmp, "wx", mode);
  try { writeSync(fd, body); fsyncSync(fd); } finally { closeSync(fd); }
  try {
    linkSync(tmp, path);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  } finally {
    try { unlinkSync(tmp); } catch { /* gone */ }
  }
}

function readOwnerSync(path: string): Owner | null | "missing" {
  let raw: string;
  try { raw = readFileSync(path, "utf-8"); } catch (e) { return (e as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : null; }
  try {
    const o = JSON.parse(raw) as Owner;
    return typeof o.token === "string" && typeof o.pid === "number" && typeof o.host === "string" ? o : null;
  } catch { return null; }
}

function unlinkIfTokenSync(path: string, token: string): void {
  const o = readOwnerSync(path);
  if (o === "missing" || o === null || o.token !== token) return;
  try { unlinkSync(path); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
}

/**
 * Remove the lock at `path` whose bytes `seen` were judged dead, only if it
 * still holds exactly those bytes (and `stillStale` agrees), under the
 * recover mutex. False when the mutex could not be had before `deadline`.
 */
export function recoverDeadLockSync(path: string, seen: string, deadline: number, stillStale: () => boolean = () => true): boolean {
  const recoverPath = `${path}.recover`;
  let token: string | null = null;
  for (;;) {
    const t = newToken();
    if (linkCreateSync(recoverPath, JSON.stringify({ token: t, pid: process.pid, host: hostname(), started: new Date().toISOString() }))) { token = t; break; }
    // a recovery that crashed leaves its own mutex behind: same rule
    const r = readOwnerSync(recoverPath);
    if (r !== "missing" && r !== null && ownerIsDead(r)) { unlinkIfTokenSync(recoverPath, r.token); continue; }
    if (Date.now() >= deadline) return false;
    sleepSync(POLL_MS);
  }
  try {
    let now: string;
    try { now = readFileSync(path, "utf-8"); } catch { return true; } // already gone
    if (now === seen && stillStale()) {
      try { unlinkSync(path); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    }
    return true;
  } finally {
    unlinkIfTokenSync(recoverPath, token);
  }
}
