// Staged items wait for the user's yes and never
// expire. Each item is one file, .brain/wrap/staged/<id>.json, written through
// the entities journal (entity-store journalTargetOk), so a crash replays or
// drops the whole write. Answered items move to wrap/staged/answered/ and are
// kept 90 days for Undo and audit; pending items are kept until answered.
// wrap/staged/index.json is rebuilt from the files when it is missing.
//
// Local only: never synced (sync never reads .brain/wrap/). src/server.ts
// calls it only when the store is the local one.

import { createHash, randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { getWrapDir, commitWrapFiles, withEntitiesLock, mutateEntity } from "../storage/entity-store.js";
import { mutateWithProvenance } from "../utils/provenance.js";
import type { FileWrite } from "../storage/local-lock.js";
import type { LockHandle } from "../utils/file-lock.js";
import type { ToolContext } from "../storage/adapter.js";
import { mutateDecisions } from "../storage/decision-mutate.js";
import type { Decision } from "../schemas/decision.js";
import type { Entity } from "../schemas/entity.js";
import { screenForPack, clipText } from "../utils/pack-screens.js";
import { fold } from "../utils/human-proof.js";

export const STAGED_ANSWERED_TTL_MS = 90 * 86_400_000;
export const STAGED_UNDO_TTL_MS = 30 * 86_400_000;
const ID = /^st-[0-9a-f]{24}$/;
const BATCH = /^sb-[0-9a-f]{24}$/;

export type StagedKind = "decision" | "replace" | "status" | "mode" | "blocked" | "next_move" | "resolve" | "plan_move" | "pattern" | "technical";
export type StagedStatus = "pending" | "asked" | "answering" | "applied" | "declined" | "settled_elsewhere" | "voided";

export interface StagedItem {
  v: 1;
  id: string;
  kind: StagedKind;
  entity_id: string;
  /** What the user sees (screened: a held span reads "[held: …]"). */
  text: string;
  why?: string;
  alternatives?: Array<{ option: string; rejected_because: string }>;
  /** Who said it, as code could prove it (a model label never makes it "human"). */
  origin: "agent" | "human" | "connector";
  confidence?: "stated" | "inferred";
  /** Why it waits (not provable, pasted, headless, bare assent, older session, …). */
  reason?: string;
  session_id?: string | null;
  tool?: string | null;
  said_at?: string | null;
  /** sha256 of the transcript path plus a byte offset and the quote's hash; never transcript text. */
  transcript_ref?: { path_hash: string; offset: number; quote_sha256: string } | null;
  /** Kind-specific values applied on yes. */
  payload?: Record<string, unknown>;
  status: StagedStatus;
  history: Array<{ at: string; event: string; session_id?: string | null; note?: string }>;
  created_at: string;
  answered_at?: string;
  answer?: { batch_id: string; answer: "yes" | "no" | "edit"; effects: Effect[]; undone_at?: string };
  /**
   * A decision item: the decision id reserved at the first yes. A yes that is
   * repeated (an error after the save, a crash before the answer was written)
   * finds that row and never records a second one. Dropped on undo unless a
   * decision still holds it.
   */
  decision_id?: string;
}

export interface NewStaged {
  kind: StagedKind;
  entity_id: string;
  text: string;
  why?: string;
  alternatives?: Array<{ option: string; rejected_because: string }>;
  origin: StagedItem["origin"];
  confidence?: StagedItem["confidence"];
  reason?: string;
  session_id?: string | null;
  tool?: string | null;
  said_at?: string | null;
  transcript_ref?: StagedItem["transcript_ref"];
  payload?: Record<string, unknown>;
}

// ── Plan steps as people read them ──────────────────────────────────────────

/** A plan step named by its description in quotes, never by its id; "(not on the plan)" when the id matches no step. */
export function planStepName(plan: unknown, stepId: unknown): string {
  const step = Array.isArray(plan) ? plan.find((s) => s && typeof s === "object" && (s as { id?: unknown }).id === stepId) as { description?: unknown } | undefined : undefined;
  return typeof step?.description === "string" && step.description.trim() ? `'${clipText(step.description, 120)}'` : "(not on the plan)";
}

/** The held question for a plan move. */
export const planMoveText = (plan: unknown, stepId: unknown, to: string, why: string): string => `Move plan step ${planStepName(plan, stepId)} to ${to}: ${why}`;

// ── Ids, screening ──────────────────────────────────────────────────────────

const h24 = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 24);

/** sha256(session_id + offset + quote_sha256) with a transcript source; else sha256(entity + kind + normalized text). */
export function stagedId(n: Pick<NewStaged, "kind" | "entity_id" | "text" | "session_id" | "transcript_ref" | "payload">): string {
  if (n.transcript_ref && n.session_id) return `st-${h24(`${n.session_id}\0${n.transcript_ref.offset}\0${n.transcript_ref.quote_sha256}\0${n.kind}`)}`;
  const extra = n.kind === "replace" ? String(n.payload?.replace_id ?? "") : "";
  return `st-${h24(`${n.entity_id}\0${n.kind}\0${fold(n.text).toLowerCase()}\0${extra}`)}`;
}

const HELD: Record<string, string> = { health: "health detail", secret: "secret", possible_secret: "secret", financial_identifier: "financial", contact: "contact", too_long: "long text", screen_error: "detail" };

/**
 * The item is kept and only the matching span is replaced. A span here is
 * a sentence (or a line): the sentence that hits a screen becomes
 * "[held: <kind>]"; every other sentence stays the user's exact words.
 */
export function screenSpans(text: string): { text: string; held: string[] } {
  const held: string[] = [];
  const whole = screenForPack(text);
  if (whole.ok) return { text, held };
  const parts = text.split(/(?<=[.!?;\n])\s+/);
  const out = parts.map((p) => {
    const r = screenForPack(p);
    if (r.ok) return p;
    const k = HELD[r.reason] ?? "detail";
    held.push(k);
    return `[held: ${k}]`;
  });
  const joined = out.join(" ");
  // a hit that spans sentences: hold the whole text, never store it
  if (!screenForPack(joined).ok) { const k = HELD[whole.reason] ?? "detail"; return { text: `[held: ${k}]`, held: [k] }; }
  return { text: joined, held };
}

// ── Files ───────────────────────────────────────────────────────────────────

const stagedDir = () => join(getWrapDir(), "staged");
const itemPath = (id: string, answered = false) => join(stagedDir(), ...(answered ? ["answered"] : []), `${id}.json`);
const indexPath = () => join(stagedDir(), "index.json");

interface IndexRow { id: string; entity_id: string; kind: StagedKind; status: StagedStatus; said_at: string | null; created_at: string; answered: boolean; batch?: string }

function readItemFile(p: string): StagedItem | null {
  try {
    if (statSync(p).size > 256 * 1024) return null;
    const x = JSON.parse(readFileSync(p, "utf8")) as StagedItem;
    // a "moved" stub (no status) is never an item
    return x && x.v === 1 && typeof x.id === "string" && ID.test(x.id) && typeof x.entity_id === "string" && typeof x.status === "string" ? x : null;
  } catch { return null; }
}

/** The item by id (pending or answered), straight from its file. */
export function readItem(id: string): StagedItem | null {
  if (!ID.test(id)) return null;
  return readItemFile(itemPath(id)) ?? readItemFile(itemPath(id, true));
}

function scanIndex(): IndexRow[] {
  const rows: IndexRow[] = [];
  for (const [dir, answered] of [[stagedDir(), false], [join(stagedDir(), "answered"), true]] as const) {
    let names: string[] = [];
    try { names = readdirSync(dir).filter((f) => /^st-[0-9a-f]{24}\.json$/.test(f)); } catch { continue; }
    for (const f of names) {
      const x = readItemFile(join(dir, f));
      if (!x) continue;
      rows.push({ id: x.id, entity_id: x.entity_id, kind: x.kind, status: x.status, said_at: x.said_at ?? null, created_at: x.created_at, answered, ...(x.answer?.batch_id ? { batch: x.answer.batch_id } : {}) });
    }
  }
  return rows;
}

/** The index, rebuilt from the files when missing or damaged (so the start pack never scans thousands of files twice). */
export function loadIndex(): IndexRow[] {
  try {
    const x = JSON.parse(readFileSync(indexPath(), "utf8")) as { v?: number; rows?: IndexRow[] };
    if (x && x.v === 1 && Array.isArray(x.rows)) {
      const rows = x.rows.filter((r) => r && typeof r.id === "string" && ID.test(r.id));
      // a pending item file the index doesn't list (a split commit cut short) is added back, never lost
      const known = new Set(rows.map((r) => r.id));
      let names: string[] = [];
      try { names = readdirSync(stagedDir()).filter((f) => /^st-[0-9a-f]{24}\.json$/.test(f) && !known.has(f.slice(0, -5))); } catch { /* none */ }
      for (const f of names) { const it = readItemFile(join(stagedDir(), f)); if (it) rows.push(rowOf(it, false)); }
      return rows;
    }
  } catch { /* rebuild */ }
  return scanIndex();
}
const indexWrite = (rows: IndexRow[]): FileWrite => ({ path: indexPath(), text: JSON.stringify({ v: 1, rows }) });
const itemWrite = (x: StagedItem, answered: boolean): FileWrite => ({ path: itemPath(x.id, answered), text: JSON.stringify(x, null, 2) });
const rowOf = (x: StagedItem, answered: boolean): IndexRow => ({ id: x.id, entity_id: x.entity_id, kind: x.kind, status: x.status, said_at: x.said_at ?? null, created_at: x.created_at, answered, ...(x.answer?.batch_id ? { batch: x.answer.batch_id } : {}) });

/** Pending items of an entity (or all), newest said first. Read-only. */
export function pendingItems(entityId?: string): StagedItem[] {
  if (!existsSync(stagedDir())) return [];
  const rows = loadIndex().filter((r) => !r.answered && (r.status === "pending" || r.status === "asked") && (!entityId || r.entity_id === entityId));
  const out: StagedItem[] = [];
  for (const r of rows) { const x = readItemFile(itemPath(r.id)); if (x && (x.status === "pending" || x.status === "asked" || x.status === "answering")) out.push(x); }
  return out.sort((a, b) => String(b.said_at ?? b.created_at).localeCompare(String(a.said_at ?? a.created_at)) || a.id.localeCompare(b.id));
}

/**
 * The writes that stage these items: a new item is written pending; the same
 * item found again (a rerun, a second window) is merged into its history,
 * never duplicated; an answered item stays answered. Caller holds `entities`.
 */
export function planStage(items: NewStaged[], now: Date, h: LockHandle, rows = loadIndex()): { files: FileWrite[]; ids: string[]; rows: IndexRow[] } {
  h.assertHolds("entities");
  const files: FileWrite[] = [];
  const ids: string[] = [];
  const at = now.toISOString();
  const byId = new Map(rows.map((r) => [r.id, r]));
  const touched = new Map<string, StagedItem>();
  for (const n of items) {
    const sText = screenSpans(clipText(n.text, 1200)).text;
    const id = stagedId(n);
    ids.push(id);
    const prior = touched.get(id) ?? (byId.has(id) ? readItem(id) : null);
    if (prior) {
      if (n.session_id && !prior.history.some((e) => e.session_id === n.session_id)) {
        prior.history.push({ at, event: "found_again", session_id: n.session_id ?? null });
        touched.set(id, prior);
      }
      continue;
    }
    const x: StagedItem = {
      v: 1, id, kind: n.kind, entity_id: n.entity_id, text: sText,
      ...(n.why ? { why: screenSpans(clipText(n.why, 1000)).text } : {}),
      ...(n.alternatives?.length ? { alternatives: n.alternatives.map((a) => ({ option: screenSpans(clipText(a.option, 200)).text, rejected_because: screenSpans(clipText(a.rejected_because, 300)).text })) } : {}),
      origin: n.origin, ...(n.confidence ? { confidence: n.confidence } : {}), ...(n.reason ? { reason: n.reason } : {}),
      session_id: n.session_id ?? null, tool: n.tool ?? null, said_at: n.said_at ?? null, transcript_ref: n.transcript_ref ?? null,
      ...(n.payload ? { payload: n.payload } : {}),
      status: "pending", history: [{ at, event: "staged", session_id: n.session_id ?? null }], created_at: at,
    };
    touched.set(id, x);
  }
  for (const x of touched.values()) {
    const answered = byId.get(x.id)?.answered ?? false;
    files.push(itemWrite(x, answered));
    byId.set(x.id, rowOf(x, answered));
  }
  const next = [...byId.values()];
  if (files.length) files.push(indexWrite(next));
  return { files, ids, rows: next };
}

/** Files per commit when many held items are written or removed at once (the journal takes 64). */
export const STAGED_CHUNK = 40;

/** Stage items in one journaled commit (its own lock pass, or the caller's). */
export async function stageItems(items: NewStaged[], now = new Date(), reuse?: LockHandle): Promise<string[]> {
  if (!items.length) return [];
  return withEntitiesLock(async (h) => {
    const { files, ids } = planStage(items, now, h);
    // the item files first, in commits the journal can replay (each is
    // idempotent by id), then the index; a crash between leaves items the
    // next stage merges by id
    const items_ = files.slice(0, -1);
    if (files.length > STAGED_CHUNK + 1) {
      for (let i = 0; i < items_.length; i += STAGED_CHUNK) await commitWrapFiles(items_.slice(i, i + STAGED_CHUNK), h);
      await commitWrapFiles(files.slice(-1), h);
    } else if (files.length) await commitWrapFiles(files, h);
    return ids;
  }, reuse);
}

// ── Answering ───────────────────────────────────────────────────────────────

type Was = { prev: unknown; absent: boolean };
export type Effect =
  | { type: "decision_added"; decision_id: string; entity_id: string; row_sha: string; link_before: string | null; link_absent: boolean; decision_text?: string }
  | { type: "decision_status"; decision_id: string; before: { status: string; superseded_by: string | null }; row_sha: string }
  | { type: "entity_fields"; entity_id: string; before: Record<string, Was>; after_sha: Record<string, string> }
  | { type: "pattern_added"; pattern_id: string; row_sha: string };

// Canonical (sorted keys at every depth): a pull that reorders a row's keys is not an edit.
const canon = (v: unknown): string => Array.isArray(v) ? `[${v.map(canon).join(",")}]` : v && typeof v === "object" ? `{${Object.keys(v as object).sort().filter((k) => (v as Record<string, unknown>)[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canon((v as Record<string, unknown>)[k])}`).join(",")}}` : JSON.stringify(v ?? null);
const rowSha = (v: unknown) => createHash("sha256").update(canon(v)).digest("hex");

export type AnswerResult =
  | { status: "applied" | "declined"; item_id: string; batch_id: string; receipt: string; decision_id?: string }
  | { status: "already_answered"; item_id: string; answer: string; batch_id: string | null }
  | { status: "not_found" | "refused"; message: string };

export interface AnswerInput { item_id: string; answer: "yes" | "no" | "edit"; text?: string }

/** An answer that crashed mid-way leaves "answering"; after this long it can be answered again. */
const ANSWERING_STALE_MS = 10 * 60_000;
function claimable(x: StagedItem, now: Date): boolean {
  if (x.status === "pending" || x.status === "asked") return true;
  if (x.status !== "answering") return false;
  const at = [...x.history].reverse().find((e) => e.event === "answering")?.at;
  return now.getTime() - (Date.parse(at ?? "") || 0) > ANSWERING_STALE_MS;
}

/**
 * A decision recorded at once (live
 * or by the wrap's net) gets the same Undo as an answer. Its record is an
 * answered item; wrap_undo(batch_id) removes the decision and the item then
 * waits for the user's yes, with their words.
 */
export async function recordUndoable(d: Decision, linkBefore: string | null, linkAbsent: boolean, now = new Date()): Promise<string> {
  const batch = `sb-${randomBytes(12).toString("hex")}`;
  const id = recordedItemId(d.id);
  const x: StagedItem = {
    v: 1, id, kind: "decision", entity_id: d.entity_id, text: d.decision, ...(d.why ? { why: d.why } : {}),
    ...(d.alternatives?.length ? { alternatives: d.alternatives } : {}), origin: d.origin === "human" ? "human" : "agent",
    reason: `recorded ${d.recorded_by ?? "live"}; held again if undone`, session_id: d.source?.session_id ?? null, said_at: d.said_at ?? null,
    ...(d.words ? { payload: { words: d.words, ...(d.why_words ? { why_words: d.why_words } : {}) } } : {}),
    status: "applied", history: [{ at: now.toISOString(), event: `recorded_${d.recorded_by ?? "live"}` }], created_at: now.toISOString(), answered_at: now.toISOString(),
    answer: { batch_id: batch, answer: "yes", effects: [{ type: "decision_added", decision_id: d.id, entity_id: d.entity_id, row_sha: rowSha(d), decision_text: d.decision, link_before: linkBefore, link_absent: linkAbsent }] },
  };
  await withEntitiesLock(async (h) => {
    const rows = loadIndex().filter((r) => r.id !== id);
    rows.push(rowOf(x, true));
    await commitWrapFiles([itemWrite(x, true), indexWrite(rows)], h);
  });
  return batch;
}

const recordedItemId = (decisionId: string) => `st-${h24(`recorded\0${decisionId}`)}`;

/**
 * The Undo (batch id) recordUndoable wrote for this decision, when there is
 * one that is not undone. A repeated call uses it to tell whether the first
 * call got as far as the Undo.
 */
export function undoBatchOf(decisionId: string): string | null {
  const x = readItem(recordedItemId(decisionId));
  return x && x.answer && !x.answer.undone_at && x.answer.effects.some((e) => e.type === "decision_added" && e.decision_id === decisionId) ? x.answer.batch_id : null;
}

/**
 * The project's latest-decision text before `d` was recorded, for its Undo.
 * The entity names its latest decision by text, so a first save takes the
 * text as read before the write, whatever it is (`repeat` false). On a repeat
 * (the first try saved the row and may have linked it) and only when the
 * project's latest decision already reads as `d`'s text, the link before is
 * the text of this project's decision listed just before `d`. Known limit:
 * when the latest decision was set by hand to the same text, an Undo after a
 * retried save restores the earlier decision's text.
 */
export async function linkBefore(ctx: ToolContext, d: Decision, entity: Entity | null | undefined, repeat: boolean): Promise<{ before: string | null; absent: boolean }> {
  const e = entity !== undefined ? entity : await ctx.storage.getEntity(d.entity_id).catch(() => null);
  const before = e?.last_decision ?? null;
  const absent = !e || !("last_decision" in (e as object));
  if (!repeat || before !== d.decision) return { before, absent };
  const mine = (await ctx.storage.getDecisions(d.entity_id).catch(() => [] as Decision[])).filter((x) => x.entity_id === d.entity_id);
  const i = mine.findIndex((x) => x.id === d.id);
  return { before: i > 0 ? mine[i - 1].decision : null, absent: false };
}

/** The answer's effect and receipt for a decision that is saved; its text is the saved row's. Never throws. */
async function decisionAnswered(x: StagedItem, saved: Decision, link: { before: string | null; absent: boolean }, ctx: ToolContext): Promise<{ effects: Effect[]; receipt: string; decision_id: string }> {
  const row = (await ctx.storage.getDecisions(x.entity_id).catch(() => [] as Decision[])).find((d) => d.id === saved.id) ?? saved;
  return {
    effects: [{ type: "decision_added", decision_id: saved.id, entity_id: x.entity_id, row_sha: rowSha(row), decision_text: row.decision, link_before: link.before, link_absent: link.absent }],
    receipt: `Recorded your decision: '${clipText(row.decision, 200)}' · Undo`, decision_id: saved.id,
  };
}

/**
 * A yes found saved after the fact (a crash, an error after the save): the
 * project's latest decision may never have been pointed at it. Point it now
 * when it is still the project's newest decision and still active. Never throws.
 */
async function linkIfNewest(ctx: ToolContext, d: Decision): Promise<void> {
  try {
    const mine = (await ctx.storage.getDecisions(d.entity_id)).filter((x) => x.entity_id === d.entity_id);
    const row = mine.at(-1);
    if (row?.id !== d.id || row.status !== "active") return; // a retired row is never linked again
    await mutateWithProvenance(ctx, d.entity_id, (e) => {
      if (!e || e.last_decision === d.decision) return null;
      e.last_decision = d.decision;
      e.last_updated = new Date().toISOString().slice(0, 10);
      return e;
    });
  } catch { /* the decision is saved; the link waits for the next write */ }
}

/** The saved row for a decision item's reserved id, if a yes already wrote it. */
async function savedUnderReservedId(x: StagedItem, ctx: ToolContext): Promise<Decision | undefined> {
  if (x.kind !== "decision" || !x.decision_id) return undefined;
  return (await ctx.storage.getDecisions(x.entity_id).catch(() => [] as Decision[])).find((d) => d.id === x.decision_id && d.entity_id === x.entity_id);
}

/** What `yes` writes, per kind, through the normal tools; returns the effects for Undo. */
async function applyYes(x: StagedItem, editText: string | undefined, ctx: ToolContext): Promise<{ effects: Effect[]; receipt: string; decision_id?: string }> {
  const text = editText ?? x.text;
  const p = x.payload ?? {};
  if (x.kind === "decision") {
    const { logDecision } = await import("./decision-log.js");
    const before = await ctx.storage.getEntity(x.entity_id).catch(() => null);
    if (!x.decision_id) throw new Error("This held decision can't be recorded (its saved copy is incomplete); nothing changed.");
    const review = new Date(Date.now() + 90 * 86_400_000).toISOString().slice(0, 10);
    const r = await logDecision({
      entity_id: x.entity_id, decision: text, why: x.why ?? "(no reason recorded)",
      ...(x.alternatives?.length ? { alternatives: x.alternatives } : {}),
      review_date: review,
    }, ctx, {
      // an edited text is not the user's proven words: only a plain yes keeps "human"
      recorded_by: "staged-answer", origin: x.origin === "human" && !editText ? "human" : "agent", staged_item: x.id, id: x.decision_id,
      // the user's words travel with their yes; they were not proven against the transcript, so no "verified"
      ...(typeof p.words === "string" && !editText ? { words: p.words } : {}),
      ...(typeof p.why_words === "string" && !editText ? { why_words: p.why_words } : {}),
    });
    // the decision is saved: nothing after this line may throw (a throw would put the item back to pending)
    return decisionAnswered(x, r.logged, await linkBefore(ctx, r.logged, before as Entity | null, r.duplicate === true).catch(() => ({ before: null, absent: false })), ctx);
  }
  if (x.kind === "replace") {
    const oldId = String(p.replace_id ?? "");
    const newId = String(p.new_id ?? "");
    let eff: Effect | null = null;
    let texts = { older: "", newer: "" };
    await mutateDecisions(ctx.storage, (all: Decision[]) => {
      const mine = all.filter((d) => d.entity_id === x.entity_id);
      const t = mine.find((d) => d.id === oldId);
      const n = mine.find((d) => d.id === newId);
      if (!t || t.status !== "active" || !n) return { write: null, result: null };
      texts = { older: t.decision, newer: n.decision };
      const before = { status: t.status, superseded_by: t.superseded_by ?? null };
      t.status = "superseded"; t.superseded_by = newId;
      eff = { type: "decision_status", decision_id: oldId, before, row_sha: rowSha(t) };
      return { write: { entityId: x.entity_id, decisions: mine, changed: [t] }, result: null };
    });
    if (!eff) throw new Error("That older decision is no longer active, or the new one is gone; nothing changed.");
    // the receipt names both decisions by their text, never by id
    return { effects: [eff], receipt: `Replaced your earlier decision '${clipText(texts.older, 120)}' with '${clipText(texts.newer, 120)}' · Undo` };
  }
  if (x.kind === "pattern") {
    const all = await ctx.storage.getPatterns();
    const id = `pat-${x.id.slice(3)}`;
    if (all.some((q) => q.id === id)) return { effects: [], receipt: "That pattern was already saved." };
    const row = { id, first_detected: new Date().toISOString().slice(0, 10), name: clipText(text, 120), entities_affected: [x.entity_id], evidence: typeof p.evidence === "string" ? [p.evidence] : [], interpretation: text, risk: "", recommendation: "", status: "active" as const, last_confirmed: null };
    await ctx.storage.putPatterns([...all, row]);
    return { effects: [{ type: "pattern_added", pattern_id: id, row_sha: rowSha(row) }], receipt: `Saved the pattern: '${clipText(text, 120)}' · Undo` };
  }
  // Entity fields: through mutateEntity (the entities lock, revs, digests), the pre-image kept for Undo.
  const fields: string[] = [];
  let receipt = "";
  const before: Record<string, Was> = {};
  const after_sha: Record<string, string> = {};
  const out = await mutateEntity(x.entity_id, (e) => {
    if (!e) return null;
    const rec = e as unknown as Record<string, unknown>;
    const take = (f: string) => { if (!(f in before)) before[f] = { prev: structuredClone(rec[f] ?? null), absent: !(f in rec) }; fields.push(f); };
    if (x.kind === "status") { take("status"); rec.status = text; receipt = `Status: ${clipText(text, 160)}`; }
    else if (x.kind === "next_move") { take("next_move"); rec.next_move = text; receipt = `Next step: ${clipText(text, 160)}`; }
    else if (x.kind === "mode") { take("mode"); take("mode_reason"); rec.mode = p.mode ?? rec.mode; if (typeof p.mode_reason === "string") rec.mode_reason = p.mode_reason; receipt = `Mode: ${String(p.mode)}`; }
    else if (x.kind === "blocked") { take("blocked"); rec.blocked = p.blocked === null ? null : text; receipt = p.blocked === null ? "Blocker cleared" : `Blocked: ${clipText(text, 160)}`; }
    else if (x.kind === "resolve") {
      take("open_questions");
      const want = new Set((Array.isArray(p.items) ? p.items : [x.text]).map((s) => fold(String(s))));
      const open = (Array.isArray(rec.open_questions) ? rec.open_questions : []) as string[];
      const left = open.filter((q) => !want.has(fold(q)));
      if (left.length === open.length) throw new Error("Those open items are not on the project any more; nothing changed.");
      rec.open_questions = left;
      receipt = `Marked ${open.length - left.length} done`;
    } else if (x.kind === "plan_move") {
      take("plan");
      const plan = (Array.isArray(rec.plan) ? rec.plan : []) as Array<Record<string, unknown>>;
      const step = plan.find((s) => s && s.id === p.step_id);
      const to = String(p.to ?? "");
      if (!step || !["pending", "in_progress", "done", "skipped"].includes(to)) throw new Error("That plan step is not on the project, or the move is not one BrainOS knows; nothing changed.");
      step.status = to;
      if (to === "done") { step.completed_at = new Date().toISOString(); if (typeof p.why === "string") step.evidence = p.why; }
      receipt = `Plan step ${planStepName(plan, p.step_id)}: ${to}`;
    } else if (x.kind === "technical") {
      take("technical_profile");
      const tp = (rec.technical_profile && typeof rec.technical_profile === "object" ? rec.technical_profile : {}) as Record<string, unknown>;
      const notes = Array.isArray(tp.wrap_notes) ? tp.wrap_notes as unknown[] : [];
      tp.wrap_notes = [...notes, { section: String(p.section ?? "notes"), fact: text, verified_by: String(p.verified_by ?? ""), at: new Date().toISOString() }];
      rec.technical_profile = tp;
      receipt = `Technical note (${String(p.section ?? "notes")}): ${clipText(text, 120)}`;
    } else throw new Error(`Unknown staged kind ${x.kind}; nothing changed.`);
    e.last_updated = new Date().toISOString().slice(0, 10);
    return e;
  });
  if (!out) throw new Error(`Project "${x.entity_id}" not found; nothing changed.`);
  for (const f of new Set(fields)) after_sha[f] = rowSha((out as unknown as Record<string, unknown>)[f]);
  return { effects: [{ type: "entity_fields", entity_id: x.entity_id, before, after_sha }], receipt: `${receipt} · Undo` };
}

/**
 * staged_answer: yes applies through the normal path, no declines, edit
 * applies the edited text. One batch per answer (sb-…), undoable 30 days.
 */
export async function answerStaged(input: AnswerInput, ctx: ToolContext, now = new Date()): Promise<AnswerResult> {
  if (!ID.test(input.item_id)) return { status: "not_found", message: "No such held item." };
  const x = readItem(input.item_id);
  if (!x || x.status === "voided") return { status: "not_found", message: "No such held item." };
  if (!claimable(x, now)) return { status: "already_answered", item_id: x.id, answer: x.answer?.answer ?? x.status, batch_id: x.answer?.batch_id ?? null };
  if (input.answer === "edit" && !(input.text && input.text.trim())) return { status: "refused", message: "An edit needs the new text; nothing changed." };
  const batch = `sb-${randomBytes(12).toString("hex")}`;
  // Claim the item under the lock first, so two answers never both apply it.
  // A decision item gets its decision id here, kept in the item: a repeated yes
  // (an error after the save, a crash before the answer is written) finds that
  // row and never records a second one.
  const { newDecisionId } = await import("./decision-log.js");
  const claimed = await withEntitiesLock(async (h): Promise<{ item?: StagedItem; busy?: StagedItem | null }> => {
    const cur = readItem(x.id);
    if (!cur || !claimable(cur, now)) return { busy: cur };
    cur.status = "answering";
    if (cur.kind === "decision" && !cur.decision_id) cur.decision_id = newDecisionId();
    cur.history.push({ at: now.toISOString(), event: "answering" });
    await commitWrapFiles([itemWrite(cur, false)], h);
    return { item: cur };
  });
  if (!claimed.item) { const c = claimed.busy; return c ? { status: "already_answered", item_id: x.id, answer: c.answer?.answer ?? c.status, batch_id: c.answer?.batch_id ?? null } : { status: "not_found", message: "No such held item." }; }
  const item = claimed.item;
  let effects: Effect[] = [];
  let receipt = "Declined; nothing was recorded.";
  let decision_id: string | undefined;
  // An earlier yes saved its decision under the reserved id and stopped before
  // the answer was written (a crash, a closed window): that saved yes is the
  // answer, whatever is typed now. A "no" or an edit would otherwise report
  // something that is not what is saved.
  const earlier = await savedUnderReservedId(item, ctx);
  const answer: AnswerInput["answer"] = earlier ? "yes" : input.answer;
  if (earlier) {
    const link = await linkBefore(ctx, earlier, undefined, true).catch(() => ({ before: null, absent: false }));
    await linkIfNewest(ctx, earlier);
    const r = await decisionAnswered(item, earlier, link, ctx);
    effects = r.effects; decision_id = r.decision_id;
    receipt = `This was already recorded on ${earlier.date}: '${clipText(earlier.decision, 200)}' · Undo`;
  } else if (input.answer !== "no") {
    try {
      const r = await applyYes(item, input.answer === "edit" ? input.text!.trim() : undefined, ctx);
      effects = r.effects; receipt = r.receipt; decision_id = r.decision_id;
    } catch (e) {
      // A decision saved under the reserved id is an answer, never "nothing was applied".
      const saved = await savedUnderReservedId(item, ctx);
      if (!saved) {
        // nothing was applied: the item waits again (it keeps its reserved id)
        await withEntitiesLock(async (h) => { const cur = readItem(x.id); if (cur && cur.status === "answering") { cur.status = "pending"; await commitWrapFiles([itemWrite(cur, false)], h); } });
        throw e;
      }
      const link = await linkBefore(ctx, saved, undefined, true).catch(() => ({ before: null, absent: false }));
      await linkIfNewest(ctx, saved);
      const r = await decisionAnswered(item, saved, link, ctx);
      effects = r.effects; receipt = r.receipt; decision_id = r.decision_id;
    }
  }
  await withEntitiesLock(async (h) => {
    const cur = readItem(x.id) ?? item;
    cur.status = answer === "no" ? "declined" : "applied";
    cur.answered_at = now.toISOString();
    cur.answer = { batch_id: batch, answer, effects };
    cur.history.push({ at: now.toISOString(), event: `answered_${answer}`, ...(earlier && input.answer !== "yes" ? { note: `${input.answer} given after the yes was already recorded` } : {}) });
    const rows = loadIndex().filter((r) => r.id !== cur.id);
    rows.push(rowOf(cur, true));
    // the answered copy first, then the pending file emptied: one journaled commit
    await commitWrapFiles([itemWrite(cur, true), { path: itemPath(cur.id), text: JSON.stringify({ v: 1, id: cur.id, entity_id: cur.entity_id, moved: "answered" }) }, indexWrite(rows)], h);
    // the stub is only there so a crash mid-commit replays cleanly; it holds no text
    const { unlink } = await import("node:fs/promises");
    await unlink(itemPath(cur.id)).catch(() => undefined);
  });
  return { status: answer === "no" ? "declined" : "applied", item_id: x.id, batch_id: batch, receipt, ...(decision_id ? { decision_id } : {}) };
}

export type StagedUndoResult = { status: "undone"; batch_id: string; item_id: string; message: string } | { status: "refused" | "unavailable"; message: string };

/** Undo one answer (all or nothing): the item goes back to pending. Refused when anything it wrote changed since. */
export async function undoStagedAnswer(batchId: string, ctx: ToolContext, now = new Date()): Promise<StagedUndoResult> {
  if (!BATCH.test(batchId)) return { status: "unavailable", message: "No such answer." };
  const row = loadIndex().find((r) => r.batch === batchId);
  const x = row ? readItem(row.id) : null;
  if (!x || !x.answer || x.answer.batch_id !== batchId) return { status: "unavailable", message: "No such answer." };
  if (x.answer.undone_at) return { status: "unavailable", message: "Already undone." };
  if (now.getTime() - Date.parse(x.answered_at ?? "") > STAGED_UNDO_TTL_MS) return { status: "unavailable", message: "This answer can no longer be undone (30 days)." };
  // check every effect first; refuse before writing anything
  for (const e of x.answer.effects) {
    if (e.type === "decision_added" || e.type === "decision_status") {
      const d = (await ctx.storage.getDecisions(x.entity_id)).find((r) => r.id === e.decision_id);
      if (!d || rowSha(d) !== e.row_sha) return { status: "refused", message: "That decision was changed since; nothing was undone." };
    } else if (e.type === "entity_fields") {
      const ent = (await ctx.storage.getEntity(e.entity_id)) as unknown as Record<string, unknown> | null;
      if (!ent || Object.entries(e.after_sha).some(([f, s]) => rowSha(ent[f]) !== s)) return { status: "refused", message: "The project was edited since; nothing was undone." };
    } else if (e.type === "pattern_added") {
      const p = (await ctx.storage.getPatterns()).find((q) => q.id === e.pattern_id);
      if (!p || rowSha(p) !== e.row_sha) return { status: "refused", message: "That pattern was changed since; nothing was undone." };
    }
  }
  for (const e of x.answer.effects) {
    if (e.type === "decision_added") {
      await mutateDecisions(ctx.storage, (all: Decision[]) => {
        const mine = all.filter((d) => d.entity_id === x.entity_id);
        const i = mine.findIndex((d) => d.id === e.decision_id);
        if (i < 0 || rowSha(mine[i]) !== e.row_sha) throw new Error("That decision was changed since; nothing was undone.");
        mine.splice(i, 1);
        return { write: { entityId: x.entity_id, decisions: mine }, result: null };
      });
      await mutateEntity(e.entity_id, (ent) => {
        // last_decision holds the decision's text; restored only while it still names this one
        const d = (ent as unknown as { last_decision?: unknown } | null)?.last_decision;
        if (!ent || typeof d !== "string" || d !== e.decision_text) return null;
        if (e.link_absent) delete (ent as unknown as Record<string, unknown>).last_decision; else ent.last_decision = e.link_before;
        return ent;
      });
    } else if (e.type === "decision_status") {
      await mutateDecisions(ctx.storage, (all: Decision[]) => {
        const mine = all.filter((d) => d.entity_id === x.entity_id);
        const t = mine.find((d) => d.id === e.decision_id);
        if (!t || rowSha(t) !== e.row_sha) throw new Error("That decision was changed since; nothing was undone.");
        t.status = e.before.status as Decision["status"]; t.superseded_by = e.before.superseded_by;
        return { write: { entityId: x.entity_id, decisions: mine, changed: [t] }, result: null };
      });
    } else if (e.type === "entity_fields") {
      await mutateEntity(e.entity_id, (ent) => {
        if (!ent) return null;
        const rec = ent as unknown as Record<string, unknown>;
        if (Object.entries(e.after_sha).some(([f, s]) => rowSha(rec[f]) !== s)) throw new Error("The project was edited since; nothing was undone.");
        for (const [f, w] of Object.entries(e.before)) { if (w.absent) delete rec[f]; else rec[f] = w.prev; }
        return ent;
      });
    } else if (e.type === "pattern_added") {
      const all = await ctx.storage.getPatterns();
      await ctx.storage.putPatterns(all.filter((q) => q.id !== e.pattern_id));
    }
  }
  // the reserved id goes only when no decision holds it any more (a new yes then gets a new id)
  const keepId = !!x.decision_id && (await ctx.storage.getDecisions(x.entity_id).catch(() => [] as Decision[])).some((d) => d.id === x.decision_id);
  await withEntitiesLock(async (h) => {
    const cur = readItem(x.id) ?? x;
    cur.status = "pending";
    cur.answer = { ...cur.answer!, undone_at: now.toISOString() };
    delete cur.answered_at;
    cur.history.push({ at: now.toISOString(), event: "answer_undone" });
    const rows = loadIndex().filter((r) => r.id !== cur.id);
    // back to pending: the item file returns to staged/ (a new yes gets a new decision id)
    const pending: StagedItem = { ...cur };
    delete pending.answer;
    if (!keepId) delete pending.decision_id;
    rows.push(rowOf(pending, false));
    // The answered copy keeps only that an answer was undone: ids, the answer
    // and times, never the item's text or the values its answer wrote.
    await commitWrapFiles([itemWrite(pending, false), { path: itemPath(cur.id, true), text: undoneStub(cur, now) }, indexWrite(rows)], h);
  });
  return { status: "undone", batch_id: batchId, item_id: x.id, message: "Undone: the held item is waiting for your answer again." };
}

/** What stays in answered/ after an undo: ids and times, never text. Not an item (no status), so no reader lists it. */
const undoneStub = (x: StagedItem, now: Date) => JSON.stringify({ v: 1, id: x.id, entity_id: x.entity_id, undone: { batch_id: x.answer?.batch_id ?? null, answer: x.answer?.answer ?? null, at: now.toISOString() } });

/** When the undone-answer stub in answered/ of an item the index lists as pending was written, if there is one. */
function undoneStubAt(r: IndexRow): number | null {
  if (r.answered) return null;
  const p = itemPath(r.id, true);
  if (!existsSync(p)) return null;
  try {
    const j = JSON.parse(readFileSync(p, "utf8")) as { undone?: { at?: string } };
    if (!j || !j.undone) return null;
    const at = Date.parse(j.undone.at ?? "");
    return Number.isNaN(at) ? 0 : at;
  } catch { return null; }
}

/** Answered items older than 90 days are dropped from the answered folder and the index (pending items never expire). */
export async function expireAnswered(now = new Date()): Promise<number> {
  if (!existsSync(join(stagedDir(), "answered"))) return 0;
  return withEntitiesLock(async (h) => {
    const rows = loadIndex();
    const gone: string[] = [];
    const { unlink } = await import("node:fs/promises");
    for (const r of rows) {
      if (r.answered) {
        const x = readItem(r.id);
        if (x && x.status !== "pending" && now.getTime() - Date.parse(x.answered_at ?? x.created_at) > STAGED_ANSWERED_TTL_MS) { gone.push(r.id); continue; }
      } else {
        // an undone answer's stub expires like any answer (the pending item stays)
        const at = undoneStubAt(r);
        if (at !== null && now.getTime() - at > STAGED_ANSWERED_TTL_MS) {
          await commitWrapFiles([{ path: itemPath(r.id, true), text: JSON.stringify({ v: 1, id: r.id, expired: now.toISOString() }) }], h);
          await unlink(itemPath(r.id, true)).catch(() => undefined);
        }
      }
    }
    if (!gone.length) return 0;
    // in commits the journal can replay: each drops a chunk of items and writes the index without them
    const goneSet = new Set(gone);
    for (let i = 0; i < gone.length; i += STAGED_CHUNK) {
      const part = gone.slice(i, i + STAGED_CHUNK);
      const left = new Set(gone.slice(i + STAGED_CHUNK));
      const files: FileWrite[] = part.map((id) => ({ path: itemPath(id, true), text: JSON.stringify({ v: 1, id, expired: now.toISOString() }) }));
      await commitWrapFiles([...files, indexWrite(rows.filter((r) => !goneSet.has(r.id) || left.has(r.id)))], h);
      for (const id of part) await unlink(itemPath(id, true)).catch(() => undefined);
    }
    return gone.length;
  });
}

/** Item texts and ids of an entity's staged items that hold one of `texts` (delete_now) or all (entity removed). Lock held. */
export function planStagedVoid(entityId: string, texts: string[] | null, h: LockHandle): FileWrite[] {
  h.assertHolds("entities");
  if (!existsSync(stagedDir())) return [];
  const rows = loadIndex();
  const out: FileWrite[] = [];
  let changed = false;
  for (const r of rows) {
    if (r.entity_id !== entityId || r.status === "voided") continue;
    const x = readItem(r.id);
    if (!x) continue;
    const blob = JSON.stringify(x);
    if (texts && !texts.some((t) => t && blob.includes(JSON.stringify(t).slice(1, -1)))) continue;
    const voided = { v: 1 as const, id: x.id, entity_id: x.entity_id, kind: x.kind, text: "", origin: x.origin, status: "voided" as const, history: [{ at: new Date().toISOString(), event: "voided" }], created_at: x.created_at };
    out.push({ path: itemPath(x.id, r.answered), text: JSON.stringify(voided) });
    r.status = "voided";
    changed = true;
  }
  if (changed) out.push(indexWrite(rows));
  return out;
}
