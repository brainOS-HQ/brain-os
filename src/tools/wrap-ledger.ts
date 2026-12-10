// Automatic wrap for 0.12.0: prepare → apply → undo, local only.
//
// What is saved automatically: next_move, evidence_of_progress (appended),
// new open items (add only) and a session summary record. Status, mode,
// blocked, decisions and "done?" candidates are always staged for the user.
// Only the local stdio server registers these tools.
//
// State: `.brain/wrap/ledger.json` (local only; never synced, never read by a
// connector, not in search, embeddings or export). The entity file carries
// only revs. Every transaction is one journaled commit in `.brain/wrap`
// (commitFiles), under the `entities` lock, rolled forward before any entity
// read or write (entity-store.ts). Audit lines are derived: appended after the
// commit and re-appended from the ledger after a crash (keyed by batch_id).

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, appendFile, mkdir, readdir, rename, stat, unlink, utimes, open as openFile } from "node:fs/promises";
import { createReadStream, existsSync } from "node:fs";
import { join, sep } from "node:path";
import type { Entity } from "../schemas/entity.js";
import { stampForWrite, restoreProvenance, type Provenance } from "../utils/provenance.js";
import { getBrainDir, getSessionsDir } from "../utils/file-store.js";
import { MUTATING_TOOLS } from "./wrap-check.js";
import { withFileLock, type LockHandle } from "../utils/file-lock.js";
import { planStage, planStagedVoid, readItem, planStepName, planMoveText, type NewStaged } from "./staged.js";
import { writeFileDurable, type FileWrite } from "../storage/local-lock.js";
import {
  REV_GROUPS, asBaseOf, commitWrapFiles, entityPath, getWrapDir, nextEntity, onWrapRecovered, readEntityLocked, revsOf, setWrapVoidPlanner, type WrapVoid,
  withEntitiesLock, type RevGroup, type Revs,
} from "../storage/entity-store.js";

// ── Limits and retention ────────────────────────────────────────────────────

export const PREPARE_TTL_MS = 24 * 3600_000;
export const UNDO_TTL_MS = 30 * 86_400_000;
export const TOMBSTONE_TTL_MS = 90 * 86_400_000;
function groupHash(e: Entity, g: RevGroup): string {
  const fields = g === "other" ? [] : [...REV_GROUPS[g]];
  const o = e as unknown as Record<string, unknown>;
  return createHash("sha256").update(JSON.stringify(fields.map((f) => o[f] ?? null))).digest("hex");
}

const LEDGER_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export const WRAP_TOOLS = new Set(["wrap_prepare", "wrap_auto", "wrap_undo", "wrap_check"]);

// ── Ledger ──────────────────────────────────────────────────────────────────

type Outcome = "applied" | "undone";

interface Prepared {
  identity: string; entity_id: string; session_id: string; source_watermark: string;
  revs: Revs; created_at: string; expires_at: string;
}
interface OutcomeRecord {
  identity: string; payload_hash: string; outcome: Outcome | "nothing" | "stale";
  batch_id: string | null; receipt?: Receipt; at: string;
}
interface Was { prev: unknown; absent: boolean }
/**
 * The undo copy holds only what the wrap changed, never whole-group snapshots
 * (those held every open and resolved item again on each wrap, so the ledger
 * grew by the size of the record per wrap until a commit no longer fit the
 * journal). Undo rebuilds the earlier group from the file (equal to the
 * post-image, checked by post_hashes) and must reproduce pre_hashes exactly,
 * or it refuses.
 */
interface UndoDelta {
  next_move?: Was;
  /** Progress the wrap appended to: the old text's length; or, when there was none, what was there. */
  evidence?: { prev_len: number } | Was;
  /** Items the wrap added, at the end of open_questions. */
  added?: string[];
  /** open_questions was absent before the wrap. */
  open_absent?: boolean;
}
interface Batch {
  prepare_id: string; identity: string; entity_id: string; session_id: string;
  groups: RevGroup[]; revs_after: Revs;
  /** What the wrap changed (current shape). */
  undo?: UndoDelta;
  /** Older shape: whole-group snapshots; still undone as before while such a batch lives (30 days). */
  inverse?: Partial<Record<RevGroup, Record<string, unknown>>>;
  records: string[]; receipt: Receipt; created_at: string; expires_at: string;
  /** The field stamps before the wrap (item stamps come back from the file), so an undo restores text with its original date and source. */
  prov_before?: Provenance | null;
  /** Hash of each wrapped group's fields as the wrap left them. */
  post_hashes?: Partial<Record<RevGroup, string>>;
  /** Hash of each wrapped group's fields before the wrap: an undo must rebuild exactly this. */
  pre_hashes?: Partial<Record<RevGroup, string>>;
  /** Ids of the items held for a yes under this wrap (its own and the extractor's); batches written before this field read the autowrap record. */
  held?: string[];
}
interface Consumed {
  store_id: string; entity_id: string; session_id: string; source_watermark: string; outcome: Outcome | "nothing"; at: string;
  /** What started the wrap; "recovered" = saved for an earlier session by the next session's start (no model). */
  trigger?: string;
  /** The reviewed /wrap (wrap_close) closed it: an undo of an earlier automatic save never reopens it. */
  reviewed?: true;
}
interface PendingAudit { batch_id: string; action: "session_wrapped" | "wrap_undone"; entity_id: string; session_id: string; count: number; trigger?: string }

export interface Ledger {
  v: 1;
  store_id: string;
  prepared: Record<string, Prepared>;
  outcomes: Record<string, OutcomeRecord>;
  batches: Record<string, Batch>;
  /** Permanent and content-free: an identity that reached an outcome never wraps again. */
  consumed: Record<string, Consumed>;
  /** Content-free: prepare ids that expired unused, kept 90 days. */
  expired: Record<string, string>;
  audit_pending: PendingAudit[];
}

export interface Receipt {
  /** "BrainOS saved N things · Undo" */
  text: string;
  saved: string[];
  to_review: string[];
}

function ledgerPath(): string {
  return join(getWrapDir(), "ledger.json");
}

/** The ledger file can't be read as a ledger. */
export class LedgerDamagedError extends Error {
  readonly code = "wrap_ledger_damaged";
  constructor() {
    super("BrainOS's automatic-save record (.brain/wrap/ledger.json) is damaged, so earlier automatic saves can't be undone. The next automatic save starts it fresh.");
    this.name = "LedgerDamagedError";
  }
}
/** Said once by the wrap call that set a damaged ledger aside. */
export const LEDGER_RESET = "BrainOS's list of automatic saves was damaged. It was set aside and a fresh one started; earlier automatic saves can no longer be undone. Saving works as before.";
/** The answer to an undo whose batch was in a damaged ledger that was set aside. */
export const DAMAGED_UNDO = "This automatic save can't be undone: its record was damaged and set aside. Nothing was changed.";

/**
 * Added to the undo answer when items that wrap held for the user's yes still
 * wait: an undo keeps them (they are questions, not saved state).
 */
export const UNDO_HELD_WAITING = (n: number): string =>
  n === 1 ? "1 question from that save is still waiting for your answer." : `${n} questions from that save are still waiting for your answer.`;
/** Set-aside files (damaged ledgers, refused journals) are kept this long, like undo batches. */
export const SET_ASIDE_TTL_MS = 30 * 86_400_000;
const DAMAGED_RE = /^ledger\.damaged-[0-9TZ-]+-[0-9a-f]{8}\.json$/;
const REJECTED_RE = /^commit-journal\.rejected-.*\.json$/;
async function setAsideFiles(): Promise<{ damaged: string[]; rejected: string[] }> {
  let names: string[] = [];
  try { names = await readdir(getWrapDir()); } catch { /* no wrap folder yet */ }
  return { damaged: names.filter((f) => DAMAGED_RE.test(f)), rejected: names.filter((f) => REJECTED_RE.test(f)) };
}
/** Delete set-aside files older than SET_ASIDE_TTL_MS (they hold earlier record text). Lock held. */
async function expireSetAside(now: number): Promise<void> {
  const { damaged, rejected } = await setAsideFiles();
  for (const f of [...damaged, ...rejected]) {
    const p = join(getWrapDir(), f);
    try { if (now - (await stat(p)).mtimeMs > SET_ASIDE_TTL_MS) await unlink(p); } catch { /* gone already */ }
  }
}

const freshLedger = (): Ledger => ({ v: 1, store_id: randomUUID(), prepared: {}, outcomes: {}, batches: {}, consumed: {}, expired: {}, audit_pending: [] });
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** The ledger, a fresh one when there is none; LedgerDamagedError when the file is not a ledger. */
async function loadLedger(): Promise<Ledger> {
  let text: string;
  try {
    text = await readFile(ledgerPath(), "utf-8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    return freshLedger();
  }
  let l: Partial<Ledger>;
  try { l = JSON.parse(text) as Partial<Ledger>; } catch { throw new LedgerDamagedError(); }
  if (!isObj(l)) throw new LedgerDamagedError();
  for (const k of ["prepared", "outcomes", "batches", "consumed", "expired"] as const) if (l[k] !== undefined && !isObj(l[k])) throw new LedgerDamagedError();
  if (l.audit_pending !== undefined && !Array.isArray(l.audit_pending)) throw new LedgerDamagedError();
  return {
    v: 1, store_id: typeof l.store_id === "string" ? l.store_id : randomUUID(),
    prepared: l.prepared ?? {}, outcomes: l.outcomes ?? {}, batches: l.batches ?? {},
    consumed: l.consumed ?? {}, expired: l.expired ?? {}, audit_pending: l.audit_pending ?? [],
  };
}

/**
 * For a writer: a damaged ledger can never serve an undo, so it is moved
 * aside to a dated name next to it (deleted after SET_ASIDE_TTL_MS) and a
 * fresh ledger is written in the writer's own commit. `reset` tells the
 * caller to say so once. Lock held.
 */
async function loadLedgerForWrite(now = Date.now()): Promise<{ l: Ledger; reset: boolean }> {
  await expireSetAside(now);
  try { return { l: await loadLedger(), reset: false }; } catch (e) {
    if (!(e instanceof LedgerDamagedError)) throw e;
    const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
    const aside = join(getWrapDir(), `ledger.damaged-${stamp}-${randomBytes(4).toString("hex")}.json`);
    await rename(ledgerPath(), aside);
    // dated by when it was set aside (rename keeps the last write time), so it is kept the full 30 days
    await utimes(aside, new Date(now), new Date(now)).catch(() => undefined);
    return { l: freshLedger(), reset: true };
  }
}

/** True when a set-aside damaged ledger names this batch (its undo is gone with it). */
async function inDamagedLedger(batchId: string): Promise<boolean> {
  for (const f of (await setAsideFiles()).damaged) {
    try { if ((await readFile(join(getWrapDir(), f), "utf-8")).includes(batchId)) return true; } catch { /* gone */ }
  }
  return false;
}

const ledgerWrite = (l: Ledger): FileWrite => ({ path: ledgerPath(), text: JSON.stringify(l, null, 2) });

/**
 * "own": the session's own wrap; "recovered": saved for an earlier session by
 * the next session's start (no model); "extracted": saved by `brain-os
 * extract` from one transcript segment. The kinds never
 * consume or supersede each other.
 */
export type WrapKind = "own" | "recovered" | "extracted";
/**
 * A wrap's identity. The audit watermark moves only on BrainOS writes, so a
 * session that only talks and codes would be "already wrapped" from its
 * second compaction on: the hook's own content-free mark for the session
 * (prompts seen, last repo change) is part of the identity too, so the hook
 * and the ledger agree on "new work". The watermark alone still decides stale.
 */
function identityOf(storeId: string, entityId: string, sessionId: string, watermark: string, mark = "", kind: WrapKind = "own"): string {
  return JSON.stringify([storeId, entityId, sessionId, watermark, mark, kind]);
}
const identityKind = (identity: string): WrapKind => { try { const a = JSON.parse(identity); return Array.isArray(a) && (a[5] === "recovered" || a[5] === "extracted") ? a[5] : "own"; } catch { return "own"; } };

/** The hook's content-free mark for this session: prompts seen and the last repo change. "" without hook state. */
async function sessionMark(entityId: string, sessionId: string): Promise<string> {
  const dir = join(getWrapDir(), "hooks");
  let files: string[] = [];
  try { files = (await readdir(dir)).filter((f) => /^[0-9a-f]{32}\.json$/.test(f)); } catch { return ""; }
  const marks: string[] = [];
  for (const f of files) {
    try {
      const st = JSON.parse(await readFile(join(dir, f), "utf-8")) as { entity_id?: unknown; session_id?: unknown; turns?: unknown; captured?: unknown; last_change_at?: unknown };
      if (st.entity_id !== entityId || st.session_id !== sessionId) continue;
      const turns = Number.isInteger(st.turns) ? st.turns : Number.isInteger(st.captured) ? st.captured : 0;
      marks.push(`${turns}@${typeof st.last_change_at === "string" ? st.last_change_at : ""}`);
    } catch { /* a torn or odd file: no mark from it */ }
  }
  return marks.sort().join(",");
}

/** Expiry: runs after recovery, under the lock; removes inverse content in one write. */
function expire(l: Ledger, now: number): boolean {
  let changed = false;
  for (const [id, p] of Object.entries(l.prepared)) {
    if (Date.parse(p.expires_at) <= now) { delete l.prepared[id]; l.expired[id] = new Date(now).toISOString(); changed = true; }
  }
  for (const [id, b] of Object.entries(l.batches)) {
    if (Date.parse(b.expires_at) <= now) {
      delete l.batches[id];
      const o = l.outcomes[b.prepare_id];
      if (o) delete o.receipt; // the receipt shows saved text: gone with the inverse
      changed = true;
    }
  }
  for (const [id, o] of Object.entries(l.outcomes)) {
    if (now - Date.parse(o.at) > TOMBSTONE_TTL_MS) { delete l.outcomes[id]; changed = true; }
  }
  for (const [id, at] of Object.entries(l.expired)) {
    if (now - Date.parse(at) > TOMBSTONE_TTL_MS) { delete l.expired[id]; changed = true; }
  }
  return changed;
}

// ── Watermark ───────────────────────────────────────────────────────────────

/**
 * The entity's eligible activity: audit lines from state-changing tools
 * (wrap_check's MUTATING_TOOLS). Check lines from read-only tools
 * (context_resolve, decision_check, risk_assess, action_guard) and the wrap
 * tools' own lines do not move it, so a check never cancels a prepared wrap.
 * `${count}@${last timestamp}`; a new eligible event always moves it.
 */
export async function sourceWatermark(entityId: string): Promise<string> {
  const ix = await refreshAuditIndex();
  const w = ix.per.get(entityId);
  return `${w?.count ?? 0}@${w?.last ?? "none"}`;
}

// The audit file grows without bound, and the wrap reads it under the
// entities lock. One index is kept per process: the file's identity and how
// far it was read, each entity's eligible count and last time, and the wrap
// audit keys seen. Each call stats the file and reads only what was appended
// since (streamed, never one big string). A new file (rotation, compaction)
// or a shorter one is read again from the start. Only a missing file means
// "no activity"; any other read error fails the call (the wrap tools fail
// closed) and drops the index, so a partial read is never counted twice.
//
// Two known limits: (a) a line edited in place earlier in the file, with the
// last 4 KB before the offset unchanged, is not seen; BrainOS only appends,
// so this needs a hand edit. (b) The saved counts depend on MUTATING_TOOLS:
// the cursor carries a hash of that set and is not trusted when it changed.
interface AuditIndex { path: string; dev: number; ino: number; offset: number; tail: string; per: Map<string, { count: number; last: string }>; keys: Set<string> }
/** Which tools the saved counts were made with (a changed set means a full read). */
const COUNTED_TOOLS = createHash("sha256").update([...MUTATING_TOOLS].sort().join("\n")).digest("hex").slice(0, 16);
let auditIndex: AuditIndex | null = null;
let auditChain: Promise<unknown> = Promise.resolve();
/** Test seam: how much the last refresh read, and how often it started over. */
export const _auditIndexStats = { lastReadBytes: 0, fullScans: 0, resumedFromDisk: 0, cursorSaves: 0 };
/** Wrap audit keys kept in the index (two per wrap; old ones are never flushed again). */
const MAX_KEYS = 5000;
const TAIL = 4096;
const indexPath = () => join(getWrapDir(), "audit-index.json");

/** sha256 of the TAIL bytes just before `offset` (a replaced or rewritten file no longer matches). */
async function tailHash(path: string, offset: number): Promise<string> {
  const start = Math.max(0, offset - TAIL);
  const fh = await openFile(path, "r");
  try {
    const buf = Buffer.alloc(offset - start);
    if (buf.length) await fh.read(buf, 0, buf.length, start);
    return createHash("sha256").update(buf).digest("hex");
  } finally {
    await fh.close();
  }
}

/** The cursor saved by an earlier process, when it still describes this file. */
async function loadPersisted(path: string, st: { dev: number; ino: number; size: number }): Promise<AuditIndex | null> {
  let raw: { v?: unknown; dev?: unknown; ino?: unknown; offset?: unknown; tail?: unknown; per?: unknown; keys?: unknown };
  try { raw = JSON.parse(await readFile(indexPath(), "utf-8")); } catch { return null; }
  if (raw?.v !== 1 || (raw as { tools?: unknown }).tools !== COUNTED_TOOLS || raw.dev !== st.dev || raw.ino !== st.ino || typeof raw.offset !== "number" || raw.offset > st.size || typeof raw.tail !== "string" || !isObj(raw.per) || !Array.isArray(raw.keys)) return null;
  if ((await tailHash(path, raw.offset)) !== raw.tail) return null;
  const per = new Map<string, { count: number; last: string }>();
  for (const [k, v] of Object.entries(raw.per)) if (isObj(v) && typeof v.count === "number" && typeof v.last === "string") per.set(k, { count: v.count, last: v.last });
  return { path, dev: st.dev, ino: st.ino, offset: raw.offset, tail: raw.tail, per, keys: new Set(raw.keys.filter((k): k is string => typeof k === "string")) };
}

/**
 * The saved cursor as a file write. It moves forward inside a wrap ledger
 * commit (the same journaled commit as the wrap state it was read for, so a
 * crash before that commit leaves the old cursor on disk), and once after a
 * completed full read (doRefresh). No activity is skipped either way.
 */
function cursorWrite(): FileWrite | null {
  const ix = auditIndex;
  if (!ix || !ix.dev) return null;
  return { path: indexPath(), text: JSON.stringify({ v: 1, tools: COUNTED_TOOLS, dev: ix.dev, ino: ix.ino, offset: ix.offset, tail: ix.tail, per: Object.fromEntries(ix.per), keys: [...ix.keys].slice(-MAX_KEYS) }) };
}

function indexLine(ix: AuditIndex, line: string): void {
  if (!line.includes("\"tool\"")) return;
  let e: { entity_id?: string | null; tool?: string; timestamp?: string; after?: { batch_id?: unknown } | null };
  try { e = JSON.parse(line); } catch { return; }
  if (!e || typeof e !== "object" || !e.tool) return;
  if (WRAP_TOOLS.has(e.tool)) {
    if (e.after && typeof e.after.batch_id === "string") ix.keys.add(e.after.batch_id);
    return;
  }
  if (typeof e.entity_id !== "string" || !MUTATING_TOOLS.has(e.tool)) return;
  const w = ix.per.get(e.entity_id) ?? { count: 0, last: "none" };
  w.count++;
  w.last = e.timestamp ?? w.last;
  ix.per.set(e.entity_id, w);
}

/** Bring the index up to date with the file (appended bytes only). */
export function refreshAuditIndex(): Promise<AuditIndex> {
  const run = auditChain.then(doRefresh, doRefresh);
  auditChain = run.catch(() => undefined);
  return run;
}
async function doRefresh(): Promise<AuditIndex> {
  const path = join(getBrainDir(), "audit.jsonl");
  const empty = (dev = 0, ino = 0): AuditIndex => ({ path, dev, ino, offset: 0, tail: createHash("sha256").digest("hex"), per: new Map(), keys: new Set() });
  let st;
  try { st = await stat(path); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    auditIndex = empty();
    _auditIndexStats.lastReadBytes = 0;
    return auditIndex;
  }
  let ix = auditIndex;
  // In memory or saved by an earlier process: trusted only for the same file
  // (dev + inode), not shorter than the offset, with the same bytes just
  // before it. Otherwise (rotated, truncated, replaced or rewritten) it is
  // read from 0.
  if (ix && (ix.path !== path || ix.dev !== st.dev || ix.ino !== st.ino || st.size < ix.offset || (await tailHash(path, ix.offset)) !== ix.tail)) ix = null;
  if (!ix) {
    ix = await loadPersisted(path, st);
    if (ix) _auditIndexStats.resumedFromDisk++;
  }
  const fullRead = !ix;
  if (!ix) { ix = empty(st.dev, st.ino); _auditIndexStats.fullScans++; }
  const startOffset = ix.offset;
  _auditIndexStats.lastReadBytes = 0;
  if (st.size > ix.offset) {
    try {
      let carry = Buffer.alloc(0);
      let consumed = ix.offset;
      const stream = createReadStream(path, { start: ix.offset, end: st.size - 1 });
      for await (const chunk of stream as AsyncIterable<Buffer>) {
        _auditIndexStats.lastReadBytes += chunk.length;
        const buf = carry.length ? Buffer.concat([carry, chunk]) : chunk;
        let from = 0;
        for (let nl = buf.indexOf(10, from); nl !== -1; nl = buf.indexOf(10, from)) {
          if (nl > from) indexLine(ix, buf.toString("utf8", from, nl));
          consumed += nl + 1 - from;
          from = nl + 1;
        }
        carry = from < buf.length ? Buffer.from(buf.subarray(from)) : Buffer.alloc(0);
        if (_auditReadHook.afterChunk) _auditReadHook.afterChunk();
      }
      // an unfinished last line is read again next time
      ix.offset = consumed;
    } catch (e) {
      // lines were counted into this index as they were read: drop it
      auditIndex = null;
      throw e;
    }
  }
  if (ix.offset !== startOffset) {
    ix.tail = await tailHash(path, ix.offset);
    if (ix.keys.size > MAX_KEYS) ix.keys = new Set([...ix.keys].slice(-MAX_KEYS));
  }
  auditIndex = ix;
  // A completed full read is saved at once, not only in the next wrap commit,
  // so a process that cannot finish a wrap (a hook with a 4 s budget) does not
  // read the whole file again every time. Its counts are those of the bytes up
  // to the offset and a load checks device, inode, tool set and tail, so
  // nothing is skipped. Only into an existing wrap folder (a read never creates one).
  if (fullRead && ix.offset > 0) {
    const c = cursorWrite();
    if (c && existsSync(getWrapDir())) { try { await writeFileDurable(c.path, c.text); _auditIndexStats.cursorSaves++; } catch { /* the next wrap commit saves it */ } }
  }
  return ix;
}

/** Test seam: fault injection while the audit file is read. */
export const _auditReadHook: { afterChunk?: () => void } = {};

/** Test seam: forget the in-memory index (as a restart does). */
export function _forgetAuditIndex(): void { auditIndex = null; }

// ── Config ──────────────────────────────────────────────────────────────────

/** Opt-out: .brain/config.json `autoWrap: false`. */
export async function autoWrapEnabled(): Promise<boolean> {
  try {
    const c = JSON.parse(await readFile(join(getBrainDir(), "config.json"), "utf-8")) as { autoWrap?: unknown };
    return c.autoWrap !== false;
  } catch {
    return true;
  }
}

// ── Audit (derived from the ledger) ─────────────────────────────────────────

async function auditHas(key: string): Promise<boolean> {
  return (await refreshAuditIndex()).keys.has(key);
}

// Every entity lock pass runs flushAudit: the ledger is parsed only when it
// changed since a pass found nothing pending.
let noPendingAt: string | null = null;
async function ledgerStamp(): Promise<string | null> {
  try { const st = await stat(ledgerPath()); return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`; } catch { return null; }
}
/** Test seam: how many times flushAudit parsed the ledger. */
export const _flushStats = { parses: 0 };

/** Append pending audit lines (once each, keyed by batch_id), then clear them. Lock held. */
async function flushAudit(h: LockHandle): Promise<void> {
  h.assertHolds("entities");
  const stamp = await ledgerStamp();
  if (stamp === null || stamp === noPendingAt) return;
  _flushStats.parses++;
  let l: Ledger;
  try { l = await loadLedger(); } catch (e) {
    if (e instanceof LedgerDamagedError) return; // the next wrap call replaces it
    throw e;
  }
  if (!l.audit_pending.length) { noPendingAt = stamp; return; }
  for (const a of l.audit_pending) {
    const key = `${a.batch_id}:${a.action}`;
    if (await auditHas(key)) continue;
    const entry = {
      timestamp: new Date().toISOString(),
      tool: a.action === "session_wrapped" ? "wrap_auto" : "wrap_undo",
      entity_id: a.entity_id,
      action: a.action,
      summary: a.action === "session_wrapped" ? `Automatic save: ${a.count} saved` : "Automatic save undone",
      before: null,
      after: { batch_id: key, trigger: a.trigger ?? null },
      session_id: a.session_id,
      source: null,
    };
    const dir = getBrainDir();
    if (!existsSync(dir)) await mkdir(dir, { recursive: true });
    await withFileLock("audit", () => appendFile(join(dir, "audit.jsonl"), JSON.stringify(entry) + "\n", "utf-8"));
  }
  l.audit_pending = [];
  await writeFileDurable(ledgerPath(), JSON.stringify(l, null, 2));
  noPendingAt = await ledgerStamp();
}

// After a rolled-forward commit, the derived audit lines are completed
// (under the same held lock; never re-acquired).
onWrapRecovered((h) => flushAudit(h));

async function underLock<T>(fn: (h: LockHandle) => Promise<T>): Promise<T> {
  // The first full read of the audit file happens before the lock is taken;
  // under the lock only the appended bytes are read.
  await refreshAuditIndex();
  return withEntitiesLock(async (h) => {
    await flushAudit(h);
    return fn(h);
  });
}

/** Test seam: crash injection at each commit boundary. */
export const _commitHooks: { _beforeCommit?: () => Promise<void>; _afterJournal?: () => Promise<void>; _afterFile?: (i: number) => Promise<void> } = {};

/** A wrap ledger commit, with the audit cursor moving forward in it. */
async function commitWithCursor(files: FileWrite[], h: LockHandle, hooks?: { _afterJournal?: () => Promise<void>; _afterFile?: (i: number) => Promise<void> }): Promise<void> {
  const c = cursorWrite();
  await commitWrapFiles(c ? [...files, c] : files, h, hooks);
}

// ── wrap_prepare ────────────────────────────────────────────────────────────

export type PrepareResult =
  | { status: "prepared"; prepare_id: string; expires_at: string; notice?: string }
  | { status: "already_wrapped"; receipt: Receipt | null; message: string }
  | { status: "already_undone"; message: string }
  | { status: "off"; message: string };

export async function wrapPrepare(entityId: string, sessionId: string, now = new Date(), opts: { kind?: WrapKind; segment?: number } = {}): Promise<PrepareResult> {
  const kind = opts.kind ?? "own";
  if (!(await autoWrapEnabled())) return { status: "off", message: "Automatic save is off (autoWrap: false in .brain/config.json). Nothing was saved." };
  return underLock(async (h) => {
    // Under the lock, after the pending audit lines are flushed.
    const watermark = await sourceWatermark(entityId);
    const entity = await readEntityLocked(entityId, h);
    if (!entity) throw new Error(`Entity "${entityId}" not found.`);
    const { l, reset } = await loadLedgerForWrite(now.getTime());
    const t = now.getTime();
    let dirty = expire(l, t) || reset;
    // an extracted save is per transcript segment: its end offset is part of the identity and the mark
    const mark = `${await sessionMark(entityId, sessionId)}${kind === "extracted" ? `|seg:${opts.segment ?? 0}` : ""}`;
    const identity = identityOf(l.store_id, entityId, sessionId, watermark, mark, kind);
    const used = l.consumed[identity];
    if (used) {
      if (dirty) await commitWithCursor([ledgerWrite(l)], h);
      if (used.outcome === "undone") return { status: "already_undone", message: "Already wrapped and undone; nothing new to save." };
      const o = Object.values(l.outcomes).find((x) => x.identity === identity);
      return { status: "already_wrapped", receipt: o?.receipt ?? null, message: "Already wrapped; nothing new since." };
    }
    // Reuse an open preparation only when the project is exactly as it was
    // then (same identity and revs); otherwise every open preparation for this
    // entity and session is superseded.
    const curRevs = revsOf(entity);
    const sameRevs = (r: Revs) => (["routine", "questions", "status", "other"] as RevGroup[]).every((g) => revsOf({ revs: r } as never)[g] === curRevs[g]);
    const open = Object.entries(l.prepared).find(([, p]) => p.identity === identity && sameRevs(p.revs));
    if (open) {
      if (dirty) await commitWithCursor([ledgerWrite(l)], h);
      return { status: "prepared", prepare_id: open[0], expires_at: open[1].expires_at };
    }
    for (const [id, p] of Object.entries(l.prepared)) {
      if (p.entity_id === entityId && p.session_id === sessionId && identityKind(p.identity) === kind) { delete l.prepared[id]; l.expired[id] = now.toISOString(); }
    }
    const prepareId = `wp-${randomBytes(12).toString("hex")}`;
    const expires = new Date(t + PREPARE_TTL_MS).toISOString();
    l.prepared[prepareId] = { identity, entity_id: entityId, session_id: sessionId, source_watermark: watermark, revs: revsOf(entity), created_at: now.toISOString(), expires_at: expires };
    dirty = true;
    await commitWithCursor([ledgerWrite(l)], h);
    return { status: "prepared", prepare_id: prepareId, expires_at: expires, ...(reset ? { notice: LEDGER_RESET } : {}) };
  });
}

// ── wrap_close (the reviewed /wrap) ─────────────────────────────────────────

/**
 * The reviewed /wrap saves through the normal
 * tools, so it records here that this session's work was saved. The next
 * session then does not show it as "ended without a final save", and its local
 * message copies are removed as the notice promises. Content-free:
 * only ids and the time go into the ledger.
 */
export async function wrapClose(entityId: string, sessionId: string, now = new Date()): Promise<{ status: "closed" | "already_closed"; message: string; notice?: string }> {
  return underLock(async (h) => {
    const watermark = await sourceWatermark(entityId);
    const entity = await readEntityLocked(entityId, h);
    if (!entity) throw new Error(`Entity "${entityId}" not found.`);
    const { l, reset } = await loadLedgerForWrite(now.getTime());
    expire(l, now.getTime());
    const identity = identityOf(l.store_id, entityId, sessionId, watermark, await sessionMark(entityId, sessionId));
    if (l.consumed[identity]) {
      // a later /wrap of the same state still marks the newer time;
      // the reviewed close is a close whatever the earlier record said: an
      // automatic wrap that was undone, or a save the next start made
      const c: Consumed = { ...l.consumed[identity], at: now.toISOString(), reviewed: true, outcome: "applied" };
      delete c.trigger;
      l.consumed[identity] = c;
      await commitWithCursor([ledgerWrite(l)], h);
      return { status: "already_closed", message: "This session's save was already recorded; its time was updated." };
    }
    l.consumed[identity] = { store_id: l.store_id, entity_id: entityId, session_id: sessionId, source_watermark: watermark, outcome: "applied", at: now.toISOString(), reviewed: true };
    await commitWithCursor([ledgerWrite(l)], h);
    return { status: "closed", message: "Recorded: this session's work was saved.", ...(reset ? { notice: LEDGER_RESET } : {}) };
  });
}

// ── wrap_auto ───────────────────────────────────────────────────────────────

export interface RoutineWrapInput {
  prepare_id: string;
  entity_id: string;
  session_id: string;
  /** "extracted": `brain-os extract` read it from the transcript. */
  trigger: "precompact" | "sessionend" | "manual-no-review" | "extracted" | "recovered";
  /** v1 (≤500). */
  session_summary?: string;
  /** What happened and why; wins over session_summary. */
  session_story?: string;
  next_move?: string;
  evidence_of_progress?: string;
  add_questions?: string[];
  /** Promises and dated commitments, saved as open items (add only): the text and its due date. */
  commitments?: Array<{ text: string; tag?: string; due?: string }>;
  pending_review?: {
    status?: string;
    mode?: "active" | "parked" | "maintained" | "incubating" | "archived";
    mode_reason?: string;
    blocked?: string | null;
    decisions?: Array<StagedDecision>;
    resolve_candidates?: string[];
    plan_moves?: Array<{ step_id: string; to: "pending" | "in_progress" | "done" | "skipped"; why: string }>;
    patterns?: Array<{ text: string; evidence: string }>;
    technical_changes?: Array<{ section: string; fact: string; verified_by: string }>;
  };
}

/** A staged decision keeps its rejected options; v1 rows (decision + why) read as alternatives: []. */
export interface StagedDecision {
  decision: string;
  why: string;
  alternatives?: Array<{ option: string; rejected_because: string }>;
  origin?: string;
  said_at?: string;
  confidence?: "stated" | "inferred";
}

/** pending_review as held items: one file per item, never expiring. */
export function stagedFromReview(entityId: string, sessionId: string, trigger: string, pr: RoutineWrapInput["pending_review"], now: Date, plan?: unknown): NewStaged[] {
  const out: NewStaged[] = [];
  if (!pr) return out;
  const base = { entity_id: entityId, origin: "agent" as const, session_id: sessionId, said_at: now.toISOString(), reason: `automatic wrap (${trigger})` };
  if (pr.status !== undefined) out.push({ ...base, kind: "status", text: pr.status });
  if (pr.mode !== undefined) out.push({ ...base, kind: "mode", text: `Mode: ${pr.mode}${pr.mode_reason ? ` (${pr.mode_reason})` : ""}`, payload: { mode: pr.mode, ...(pr.mode_reason ? { mode_reason: pr.mode_reason } : {}) } });
  if (pr.blocked !== undefined) out.push({ ...base, kind: "blocked", text: pr.blocked ?? "Clear the blocker", payload: { blocked: pr.blocked } });
  // held decisions are only ever inferred: one the user stated goes through decision_log's proof
  for (const d of pr.decisions ?? []) out.push({ ...base, kind: "decision", text: d.decision, why: d.why, alternatives: d.alternatives ?? [], confidence: "inferred", said_at: d.said_at ?? base.said_at, ...(d.origin ? { reason: `${base.reason}; origin tag ${d.origin}` } : {}) });
  for (const r of pr.resolve_candidates ?? []) out.push({ ...base, kind: "resolve", text: r, payload: { items: [r] } });
  for (const p of pr.plan_moves ?? []) out.push({ ...base, kind: "plan_move", text: planMoveText(plan, p.step_id, p.to, p.why), payload: { step_id: p.step_id, to: p.to, why: p.why } });
  for (const p of pr.patterns ?? []) out.push({ ...base, kind: "pattern", text: p.text, payload: { evidence: p.evidence } });
  for (const t of pr.technical_changes ?? []) out.push({ ...base, kind: "technical", text: t.fact, payload: { section: t.section, verified_by: t.verified_by } });
  return out;
}

/** True when the session's own wrap was saved at or after `iso`: the extractor then adds no second story. */
export async function ownWrapAfter(entityId: string, sessionId: string, iso: string): Promise<boolean> {
  let l: Ledger;
  try { l = await loadLedger(); } catch { return false; }
  const t = Date.parse(iso);
  return Object.entries(l.consumed).some(([identity, c]) => c.entity_id === entityId && c.session_id === sessionId && c.outcome === "applied" && identityKind(identity) === "own" && Date.parse(c.at) >= t);
}

export type ApplyResult =
  | { status: "applied"; batch_id: string; receipt: Receipt; replayed?: boolean; notice?: string }
  | { status: "nothing_to_save"; receipt: Receipt }
  | { status: "undone"; message: string }
  | { status: "stale"; message: string }
  | { status: "expired"; message: string }
  | { status: "payload_mismatch"; message: string }
  | { status: "unknown_prepare"; message: string; notice?: string }
  | { status: "off"; message: string };

/** Server-computed hash of the validated payload (never accepted from the caller). */
export function payloadHash(input: RoutineWrapInput): string {
  const sort = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(sort) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, sort((v as Record<string, unknown>)[k])])) : v;
  return createHash("sha256").update(JSON.stringify(sort(input))).digest("hex");
}

const things = (n: number) => `BrainOS saved ${n} ${n === 1 ? "thing" : "things"} · Undo`;

function stagedLines(pr: RoutineWrapInput["pending_review"], plan?: unknown): string[] {
  const out: string[] = [];
  if (!pr) return out;
  if (pr.status !== undefined) out.push(`Status: ${pr.status}`);
  if (pr.mode !== undefined) out.push(`Mode: ${pr.mode}${pr.mode_reason ? ` (${pr.mode_reason})` : ""}`);
  if (pr.blocked !== undefined) out.push(pr.blocked ? `Blocked: ${pr.blocked}` : "Clear the blocker");
  for (const d of pr.decisions ?? []) out.push(`Decision: ${d.decision}`);
  if (pr.resolve_candidates?.length) out.push(`Mark ${pr.resolve_candidates.length} done?`);
  for (const p of pr.plan_moves ?? []) out.push(`Plan step ${planStepName(plan, p.step_id)}: ${p.to}`);
  for (const p of pr.patterns ?? []) out.push(`Pattern: ${p.text}`);
  for (const t of pr.technical_changes ?? []) out.push(`Technical: ${t.fact}`);
  return out;
}

const norm = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();

/**
 * The dedicated routine writer: only next_move, evidence_of_progress,
 * new open items and a session summary record; everything else is staged.
 * One journaled commit of the entity, the ledger and the session records.
 */
export async function applyRoutineWrap(input: RoutineWrapInput, now = new Date(), opts: { extraFiles?: (h: LockHandle) => { files: FileWrite[]; held?: string[] }; held?: string[] } = {}): Promise<ApplyResult> {
  if (!(await autoWrapEnabled())) return { status: "off", message: "Automatic save is off (autoWrap: false in .brain/config.json). Nothing was saved." };
  const hash = payloadHash(input);
  return underLock(async (h) => {
    // Under the lock, after the pending audit lines are flushed.
    const watermark = await sourceWatermark(input.entity_id);
    const { l, reset } = await loadLedgerForWrite(now.getTime());
    const t = now.getTime();
    const dirty = expire(l, t) || reset;
    const flush = async () => { if (dirty) await commitWithCursor([ledgerWrite(l)], h); };

    const prior = l.outcomes[input.prepare_id];
    if (prior) {
      await flush();
      if (prior.payload_hash !== hash) return { status: "payload_mismatch", message: "This preparation was already used with a different wrap; nothing changed." };
      if (prior.outcome === "undone") return { status: "undone", message: "Already wrapped and undone; nothing new to save." };
      if (prior.outcome === "stale") return { status: "stale", message: "Nothing saved: the project changed since this wrap was prepared." };
      if (prior.receipt && prior.batch_id) return { status: "applied", batch_id: prior.batch_id, receipt: prior.receipt, replayed: true };
      if (prior.outcome === "nothing") return { status: "nothing_to_save", receipt: { text: things(0), saved: [], to_review: [] } };
      return { status: "expired", message: "This wrap is no longer available." };
    }
    const p = l.prepared[input.prepare_id];
    if (!p) {
      await flush();
      return l.expired[input.prepare_id]
        ? { status: "expired", message: "This preparation expired; nothing was saved." }
        : { status: "unknown_prepare", message: "No such preparation; nothing was saved.", ...(reset ? { notice: LEDGER_RESET } : {}) };
    }
    if (p.entity_id !== input.entity_id || p.session_id !== input.session_id) {
      await flush();
      return { status: "unknown_prepare", message: "This preparation belongs to another project or session; nothing was saved." };
    }

    const entity = await readEntityLocked(input.entity_id, h);
    const cur = revsOf(entity);
    const staleBy = (["routine", "questions", "status", "other"] as RevGroup[]).filter((g) => cur[g] !== revsOf({ revs: p.revs } as never)[g]);
    if (!entity || staleBy.length || watermark !== p.source_watermark) {
      delete l.prepared[input.prepare_id];
      l.outcomes[input.prepare_id] = { identity: p.identity, payload_hash: hash, outcome: "stale", batch_id: null, at: now.toISOString() };
      await commitWithCursor([ledgerWrite(l)], h);
      return { status: "stale", message: "Nothing saved: the project changed since this wrap was prepared." };
    }

    // ── The patch: routine fields only ──
    const next: Entity = asBaseOf(entity, { ...entity } as Entity);
    const saved: string[] = [];
    if (input.next_move !== undefined && input.next_move.trim() && input.next_move !== entity.next_move) {
      next.next_move = input.next_move;
      saved.push(`Next step: ${input.next_move}`);
    }
    if (input.evidence_of_progress !== undefined && input.evidence_of_progress.trim() && input.evidence_of_progress !== entity.evidence_of_progress) {
      next.evidence_of_progress = entity.evidence_of_progress ? `${entity.evidence_of_progress} | ${input.evidence_of_progress}` : input.evidence_of_progress;
      saved.push(`Progress: ${input.evidence_of_progress}`);
    }
    const open = [...(entity.open_questions ?? [])];
    const have = new Set(open.map(norm));
    // commitments are open items with their due date (the text keeps the user's words)
    // a plain sentence: the tag (if any) is not added to the text people read
    const commitmentItems = (input.commitments ?? []).map((c) => `${c.text}${c.due ? ` (due ${c.due})` : ""}`);
    for (const q of [...(input.add_questions ?? []), ...commitmentItems]) {
      if (!q.trim() || have.has(norm(q))) continue;
      have.add(norm(q));
      open.push(q);
      saved.push(`Open item: ${q}`);
    }
    if (open.length !== (entity.open_questions ?? []).length) next.open_questions = open;

    const batchId = `wb-${randomBytes(12).toString("hex")}`;
    const files: FileWrite[] = [];
    const records: string[] = [];
    const story = input.session_story?.trim() ? input.session_story : input.session_summary;
    if (story?.trim()) {
      const id = `wrap-${batchId}`;
      records.push(id);
      files.push({ path: join(getSessionsDir(), `${id}.json`), text: JSON.stringify({ id, type: "auto_wrap_summary", status: "saved", entity_id: input.entity_id, session_id: input.session_id, trigger: input.trigger, batch_id: batchId, created_at: now.toISOString(), summary: story, v: 2 }, null, 2) });
      saved.push(`Session: ${story}`);
    }
    const toReview = stagedLines(input.pending_review, entity?.plan);
    // Held items are files in wrap/staged/ (never expire), written in this same commit.
    const stagedPlan = toReview.length ? planStage(stagedFromReview(input.entity_id, input.session_id, input.trigger, input.pending_review, now, entity?.plan), now, h) : { files: [] as FileWrite[], ids: [] as string[] };
    if (toReview.length) {
      const id = `autowrap-${batchId}`;
      records.push(id);
      // The existing staged-record shape /start surfaces (confirmed:false); `staged_ids`: the items live in the staged store.
      files.push({ path: join(getSessionsDir(), `${id}.json`), text: JSON.stringify({ id, type: "auto_wrap", v: 2, status: "captured", confirmed: false, source: "auto", trigger: input.trigger, entity_id: input.entity_id, session_id: input.session_id, batch_id: batchId, created_at: now.toISOString(), summary: story ?? "", pending_review: input.pending_review, staged_ids: stagedPlan.ids }, null, 2) });
    }

    const receipt: Receipt = { text: things(saved.length), saved, to_review: toReview };
    delete l.prepared[input.prepare_id];
    // The extractor's held items and offset (and this wrap's own held items) commit with the wrap;
    // too many for one journal: the held items go first in their own commits (merged by id on a rerun).
    const ext = opts.extraFiles ? opts.extraFiles(h) : { files: [] as FileWrite[], held: [] as string[] };
    const extra = [...stagedPlan.files, ...ext.files];
    const held = [...new Set([...stagedPlan.ids, ...(ext.held ?? []), ...(opts.held ?? [])])];
    const withExtra = async (main: FileWrite[], hooks?: typeof _commitHooks) => {
      if (main.length + extra.length + 1 <= 60) return commitWithCursor([...main, ...extra], h, hooks);
      const staged = extra.filter((f) => f.path.includes(`${sep}staged${sep}`));
      const rest = extra.filter((f) => !staged.includes(f));
      for (let i = 0; i < staged.length; i += 40) await commitWithCursor(staged.slice(i, i + 40), h);
      return commitWithCursor([...main, ...rest], h, hooks);
    };
    if (saved.length === 0 && toReview.length === 0) {
      l.outcomes[input.prepare_id] = { identity: p.identity, payload_hash: hash, outcome: "nothing", batch_id: null, at: now.toISOString() };
      l.consumed[p.identity] = { store_id: l.store_id, entity_id: p.entity_id, session_id: p.session_id, source_watermark: p.source_watermark, outcome: "nothing", at: now.toISOString(), trigger: input.trigger };
      await withExtra([ledgerWrite(l)]);
      return { status: "nothing_to_save", receipt };
    }

    // The wrap stamps what it saves and records the repo state for its next step.
    // A save the next start makes for an earlier session (no model, nobody
    // reviewing) never retakes the next step's repo snapshot: "repo is N
    // commits ahead of the record" must survive to the start note it runs before.
    stampForWrite(input.entity_id, entity, next, "local", now.toISOString(), input.trigger !== "recovered");
    const { entity: post, changed } = nextEntity(input.entity_id, entity, next, "guarded");
    // The undo copy holds only what the wrap changed.
    const was = (f: "next_move" | "evidence_of_progress"): Was => ({ prev: (entity as unknown as Record<string, unknown>)[f] ?? null, absent: !(f in (entity as object)) });
    const undo: UndoDelta = {};
    if (next.next_move !== entity.next_move) undo.next_move = was("next_move");
    if (next.evidence_of_progress !== entity.evidence_of_progress) undo.evidence = entity.evidence_of_progress ? { prev_len: entity.evidence_of_progress.length } : was("evidence_of_progress");
    const added = open.slice((entity.open_questions ?? []).length);
    if (added.length) { undo.added = added; if (!("open_questions" in (entity as object))) undo.open_absent = true; }
    const wrapped = changed.filter((g) => g !== "other");
    if (changed.length) files.unshift({ path: entityPath(input.entity_id), text: JSON.stringify(post, null, 2) });
    const pb = (entity as unknown as { provenance?: Provenance }).provenance;
    l.batches[batchId] = {
      prepare_id: input.prepare_id, identity: p.identity, entity_id: input.entity_id, session_id: input.session_id,
      groups: changed, revs_after: revsOf(post), undo, records, receipt,
      post_hashes: Object.fromEntries(wrapped.map((g) => [g, groupHash(post, g)])),
      pre_hashes: Object.fromEntries(wrapped.map((g) => [g, groupHash(entity, g)])),
      // item stamps come back from the file; only the field stamps are kept
      prov_before: pb ? structuredClone({ next_move: pb.next_move, blocked: pb.blocked, repo_snapshots: pb.repo_snapshots }) : null,
      created_at: now.toISOString(), expires_at: new Date(t + UNDO_TTL_MS).toISOString(),
      held,
    };
    l.outcomes[input.prepare_id] = { identity: p.identity, payload_hash: hash, outcome: "applied", batch_id: batchId, receipt, at: now.toISOString() };
    l.consumed[p.identity] = { store_id: l.store_id, entity_id: p.entity_id, session_id: p.session_id, source_watermark: p.source_watermark, outcome: "applied", at: now.toISOString(), trigger: input.trigger };
    l.audit_pending.push({ batch_id: batchId, action: "session_wrapped", entity_id: input.entity_id, session_id: input.session_id, count: saved.length, trigger: input.trigger });
    files.push(ledgerWrite(l));
    if (_commitHooks._beforeCommit) await _commitHooks._beforeCommit();
    await withExtra(files, _commitHooks);
    await flushAudit(h);
    return { status: "applied", batch_id: batchId, receipt, ...(reset ? { notice: LEDGER_RESET } : {}) };
  });
}

// ── Recovered session (the next start saves it; no model) ──────────────────

export type RecoverResult =
  | { status: "applied"; batch_id: string; receipt: Receipt }
  | { status: "already" | "closed" | "off" | "nothing" | "skipped"; reason?: string };

/**
 * A session that ended without a final save (window closed, crash: Claude
 * Code's SessionEnd cannot run a model) is saved by the next session's start
 * as routine bookkeeping with one Undo: only a content-free session record
 * and, when commits were made, a progress line. Never next_move, open items,
 * status, mode, blocked or decisions. Its consumed record carries trigger
 * "recovered", so the kept messages still wait for the person's keep-or-drop
 * (wrap_close ends that). Once per stretch of work: an earlier recovered save,
 * even an undone one, stops it only when it was made at or after the
 * session's last activity (`lastActivity`); a session saved while idle that
 * then carries on and ends unsaved again is saved again.
 */
export async function recoverSession(entityId: string, sessionId: string, content: { session_summary: string; evidence_of_progress?: string }, now = new Date(), lastActivity: string | null = null): Promise<RecoverResult> {
  if (!(await autoWrapEnabled())) return { status: "off" };
  let l: Ledger;
  try { l = await loadLedger(); } catch { return { status: "skipped", reason: "ledger unreadable" }; }
  const last = Date.parse(lastActivity ?? "") || 0;
  if (Object.values(l.consumed).some((c) => c.entity_id === entityId && c.session_id === sessionId && c.trigger === "recovered" && (Date.parse(c.at) || 0) >= last)) return { status: "already" };
  const p = await wrapPrepare(entityId, sessionId, now, { kind: "recovered" });
  if (p.status !== "prepared") return { status: p.status === "off" ? "off" : "closed" };
  const r = await applyRoutineWrap({ prepare_id: p.prepare_id, entity_id: entityId, session_id: sessionId, trigger: "recovered", session_summary: content.session_summary, ...(content.evidence_of_progress ? { evidence_of_progress: content.evidence_of_progress } : {}) }, now);
  if (r.status === "applied") return { status: "applied", batch_id: r.batch_id, receipt: r.receipt };
  return { status: r.status === "nothing_to_save" ? "nothing" : "skipped", reason: r.status };
}

// ── wrap_undo ───────────────────────────────────────────────────────────────

const GROUP_WORDS: Record<RevGroup, string> = { routine: "next step or progress", questions: "open items", status: "status", other: "other project details" };

export type UndoResult =
  | { status: "undone"; batch_id: string; message: string }
  | { status: "refused"; changed: string[]; message: string }
  | { status: "unavailable"; message: string; notice?: string };

/** The earlier record rebuilt from the file (= the wrap's post-image) and the batch's delta. */
function rebuildBefore(entity: Entity, b: Batch): Record<string, unknown> | null {
  const r = { ...entity } as unknown as Record<string, unknown>;
  if (!b.undo) {
    // older batches: whole-group snapshots
    if (!b.inverse || typeof b.inverse !== "object") return null;
    for (const g of b.groups) {
      for (const [f, v] of Object.entries(b.inverse[g] ?? {})) {
        if (v === null && (f === "resolved_questions" || f === "mode_reason")) delete r[f];
        else r[f] = v;
      }
    }
    return r;
  }
  const u = b.undo;
  if (typeof u !== "object") return null;
  const put = (f: string, w: Was) => { if (w.absent) delete r[f]; else r[f] = w.prev; };
  if (u.next_move) put("next_move", u.next_move);
  if (u.evidence) {
    if ("prev_len" in u.evidence) {
      const cur = typeof r.evidence_of_progress === "string" ? r.evidence_of_progress : "";
      if (!Number.isInteger(u.evidence.prev_len) || u.evidence.prev_len < 0 || u.evidence.prev_len > cur.length) return null;
      r.evidence_of_progress = cur.slice(0, u.evidence.prev_len);
    } else put("evidence_of_progress", u.evidence);
  }
  if (u.added?.length) {
    const open = Array.isArray(r.open_questions) ? (r.open_questions as string[]) : [];
    if (open.length < u.added.length || u.added.some((q, i) => open[open.length - u.added!.length + i] !== q)) return null;
    const left = open.slice(0, open.length - u.added.length);
    if (u.open_absent && !left.length) delete r.open_questions; else r.open_questions = left;
  }
  return r;
}

/**
 * How many items this wrap held for a yes are still unanswered: the ids stored
 * on the batch; a batch written before that field reads its autowrap record's staged_ids.
 */
async function heldStillWaiting(b: Batch): Promise<number> {
  const ids = new Set<string>();
  if (Array.isArray(b.held)) { for (const s of b.held) if (typeof s === "string") ids.add(s); }
  else for (const id of b.records) {
    if (!id.startsWith("autowrap-")) continue;
    try {
      const rec = JSON.parse(await readFile(join(getSessionsDir(), `${id}.json`), "utf-8")) as { staged_ids?: unknown };
      if (Array.isArray(rec.staged_ids)) for (const s of rec.staged_ids) if (typeof s === "string") ids.add(s);
    } catch { /* no record: nothing to count */ }
  }
  let n = 0;
  for (const id of ids) {
    const x = readItem(id);
    if (x && (x.status === "pending" || x.status === "asked" || x.status === "answering")) n++;
  }
  return n;
}

/** All-or-nothing undo of one automatic wrap (batch_id only: no values, no field names). */
export async function wrapUndo(batchId: string, now = new Date()): Promise<UndoResult> {
  return underLock(async (h) => {
    const { l, reset } = await loadLedgerForWrite(now.getTime());
    const t = now.getTime();
    const dirty = expire(l, t) || reset;
    const b = l.batches[batchId];
    if (!b) {
      if (dirty) await commitWithCursor([ledgerWrite(l)], h);
      if (reset || (LEDGER_ID.test(batchId) && await inDamagedLedger(batchId))) return { status: "unavailable", message: DAMAGED_UNDO, ...(reset ? { notice: LEDGER_RESET } : {}) };
      const o = Object.values(l.outcomes).find((x) => x.batch_id === batchId);
      return { status: "unavailable", message: o?.outcome === "undone" ? "Already undone." : "This wrap can no longer be undone." };
    }
    // ids from the ledger file are data: checked before they name any path
    if (!LEDGER_ID.test(b.entity_id) || !Array.isArray(b.records) || b.records.some((r) => typeof r !== "string" || !LEDGER_ID.test(r))) {
      return { status: "unavailable", message: "This wrap's record is damaged; nothing was undone." };
    }
    const entity = await readEntityLocked(b.entity_id, h);
    if (!entity) return { status: "unavailable", message: "This wrap can no longer be undone." };
    const cur = revsOf(entity);
    // revs catch BrainOS writers; the content hash also catches a hand edit, a
    // git pull or a file sync that left revs alone
    const moved = b.groups.filter((g) => cur[g] !== b.revs_after[g] || (b.post_hashes?.[g] !== undefined && groupHash(entity, g) !== b.post_hashes[g]));
    if (moved.length) {
      const words = moved.map((g) => GROUP_WORDS[g]);
      if (dirty) await commitWithCursor([ledgerWrite(l)], h);
      return { status: "refused", changed: words, message: `You edited ${words.join(" and ")} since; nothing was undone.` };
    }
    const restored = rebuildBefore(entity, b);
    // the rebuilt groups must be exactly what the wrap found (batches with the delta copy)
    if (!restored || (b.undo && b.groups.some((g) => g !== "other" && (!b.pre_hashes?.[g] || groupHash(restored as unknown as Entity, g) !== b.pre_hashes[g])))) {
      if (dirty) await commitWithCursor([ledgerWrite(l)], h);
      return { status: "unavailable", message: "This wrap's record does not match the project any more; nothing was undone, and your saved work is unchanged." };
    }
    const p = restoreProvenance(restored as unknown as Entity, b.prov_before, (entity as unknown as { provenance?: Provenance }).provenance, b.created_at);
    if (p) restored.provenance = p; else delete restored.provenance;
    const { entity: post } = nextEntity(b.entity_id, entity, asBaseOf(entity, restored as unknown as Entity), "guarded");
    // held items are kept; read which ones this wrap held before its record is marked undone
    const waiting = await heldStillWaiting(b);
    const files: FileWrite[] = [];
    if (b.groups.length) files.push({ path: entityPath(b.entity_id), text: JSON.stringify(post, null, 2) });
    for (const id of b.records) {
      files.push({ path: join(getSessionsDir(), `${id}.json`), text: JSON.stringify({ id, type: id.startsWith("autowrap-") ? "auto_wrap" : "auto_wrap_summary", status: "undone", confirmed: false, entity_id: b.entity_id, batch_id: batchId, undone_at: now.toISOString() }, null, 2) });
    }
    delete l.batches[batchId];
    const o = l.outcomes[b.prepare_id];
    if (o) { o.outcome = "undone"; delete o.receipt; }
    if (l.consumed[b.identity] && !l.consumed[b.identity].reviewed) l.consumed[b.identity].outcome = "undone";
    l.audit_pending.push({ batch_id: batchId, action: "wrap_undone", entity_id: b.entity_id, session_id: b.session_id, count: 0 });
    files.push(ledgerWrite(l));
    await commitWithCursor(files, h, _commitHooks);
    await flushAudit(h);
    const done = "Undone: the project is back to how it was before the automatic save.";
    return { status: "undone", batch_id: batchId, message: waiting ? `${done} ${UNDO_HELD_WAITING(waiting)}` : done };
  });
}

// ── Void (entity removed or text deleted) ───────────────

/**
 * The ledger and record writes that clear an item's wrap content: drop its
 * preparations, undo batches (whose inverse holds old field values) and
 * receipts, and scrub the batches' session records (summary and staged items).
 * "removed" (the item is gone) also drops its content-free consumed records;
 * "text_deleted" keeps them, so a session already wrapped never wraps again.
 * Returns [] when there is nothing to clear. The caller commits the writes in
 * the same journaled commit as the entity write (entity-store mutateEntity).
 */
async function planVoid(entityId: string, kind: WrapVoid, h: LockHandle): Promise<FileWrite[]> {
  h.assertHolds("entities");
  if (!existsSync(ledgerPath())) return [];
  const l = await loadLedger();
  const files: FileWrite[] = [];
  const at = new Date().toISOString();
  let changed = false;
  for (const [id, p] of Object.entries(l.prepared)) if (p.entity_id === entityId) { delete l.prepared[id]; changed = true; }
  for (const [id, b] of Object.entries(l.batches)) {
    if (b.entity_id !== entityId) continue;
    for (const rec of Array.isArray(b.records) ? b.records : []) {
      if (typeof rec !== "string" || !LEDGER_ID.test(rec)) continue; // never a path from a damaged ledger
      files.push({ path: join(getSessionsDir(), `${rec}.json`), text: JSON.stringify({ id: rec, type: rec.startsWith("autowrap-") ? "auto_wrap" : "auto_wrap_summary", status: "voided", confirmed: false, entity_id: entityId, batch_id: id, voided_at: at }, null, 2) });
    }
    delete l.batches[id];
    const o = l.outcomes[b.prepare_id];
    if (o) delete o.receipt;
    changed = true;
  }
  if (kind === "removed") {
    for (const [k, c] of Object.entries(l.consumed)) if (c.entity_id === entityId) { delete l.consumed[k]; changed = true; }
    // a removed item's held items are voided (their text dropped)
    files.push(...planStagedVoid(entityId, null, h));
  }
  if (!changed) return files;
  files.push(ledgerWrite(l));
  return files;
}
setWrapVoidPlanner(planVoid);

/** Clear an item's wrap content on its own (no entity write), in one commit. */
export async function voidWrapsForEntity(entityId: string, kind: WrapVoid = "removed", reuse?: LockHandle): Promise<void> {
  await withEntitiesLock(async (h) => {
    const files = await planVoid(entityId, kind, h);
    if (files.length) await commitWrapFiles(files, h);
  }, reuse);
}
