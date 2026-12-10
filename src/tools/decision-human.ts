// Human decisions, on the live path and in the wrap's net:
// a decision logged with origin "human" is recorded ACTIVE only when code
// finds the user's own message in this session's transcript; otherwise it is staged
// with the user's words and the reason (nothing is lost, nothing is faked).
// Local only: reached from src/local-tools.ts, the extractor, and
// decision_log in src/server.ts when the store is the local one.

import { getBrainDir } from "../utils/file-store.js";
import type { ToolContext } from "../storage/adapter.js";
/** This package never sets ctx.source; a caller that does is refused anyway. */
const isConnectorCall = (ctx: ToolContext): boolean => typeof ctx.source === "string" && ctx.source.length > 0;
import { assentBinds, fold, instructionClass, isBareAssent, isBareNo, quoteSha, sha256, type ProofTool, entryText, humanEntry, placeQuote } from "../utils/human-proof.js";
import { entryAt, findHumanQuote, previousAgentText, readEntries, sessionTranscripts, type SessionTranscript, type TEntry } from "../utils/transcript.js";
import { logDecision, type DecisionProvenance } from "./decision-log.js";
import { stageItems, stagedId, readItem, screenSpans, recordUndoable, undoBatchOf, linkBefore, STAGED_UNDO_TTL_MS, type NewStaged } from "./staged.js";
import type { Entity } from "../schemas/entity.js";
import { checkDecision } from "./decision-check.js";
import type { Decision } from "../schemas/decision.js";
import { clipText } from "../utils/pack-screens.js";

export interface HumanDecisionInput {
  entity_id: string;
  decision: string;
  why: string;
  alternatives?: Array<{ option: string; rejected_because: string }>;
  type?: Decision["type"];
  review_date: string;
  supersedes?: string[];
  applies_to?: "children";
  private?: boolean;
  chosen_direction?: string;
  assumptions?: string[];
  invalidate_if?: string[];
  proof_action?: string;
  origin: "human" | "agent";
  words?: string;
  why_words?: string;
  session_id?: string;
}

/** The fields only the local registration accepts (RegisterOpts.localSchemaExtensions). */
export const LOCAL_DECISION_FIELDS = ["origin", "words", "why_words", "session_id"] as const;

export type HumanDecisionResult =
  | {
    status: "recorded"; decision: Decision; receipt: string; why_words_kept: boolean; replace_questions: string[]; batch_id?: string; duplicate?: boolean;
    /** Older conflicting decisions whose "replace?" question could not be held (they stay active). */
    replace_questions_not_held?: string[];
    /** The decision is saved but its Undo could not be written; logging it again adds it. */
    undo_not_saved?: true;
    /** Steps after the save that did not happen (from decision_log). */
    warnings?: string[];
  }
  | { status: "staged"; item_id: string; reason: string; receipt: string };

/** Short words prove nothing on their own: like a bare assent they must bind to a proposal. */
const shortWords = (w: string) => fold(w).length < 24 || fold(w).split(" ").length < 4;

export interface Proof {
  tool: ProofTool;
  session_id: string;
  entry: TEntry;
  entryTextRaw: string;
  quote: string;
  path: string;
  assent: boolean;
}

/** Proof that `words` are the user's own, for `decision`. A reason when there is none. */
export function proveHuman(transcripts: SessionTranscript[], decision: string, words: string, opts: { allowAssent: boolean }): { ok: true; proof: Proof } | { ok: false; reason: string } {
  if (!transcripts.length) return { ok: false, reason: "no_transcript" };
  let first: string | null = null;
  for (const t of transcripts) {
    const r = findHumanQuote(t.tool, t.path, words);
    if (!r.found) { first ??= r.reason; continue; }
    const q = r.quote;
    // The ENTRY decides, never the words: "yes" found inside "yesterday …" is not an assent.
    const assent = q.assentOnly || isBareAssent(q.text);
    if (assent) {
      if (!opts.allowAssent) return { ok: false, reason: "bare_assent_in_recovery" };
      // a bare no refuses the proposal: it never records it
      if (isBareNo(q.text)) return { ok: false, reason: "bare_no" };
      // only to the agent's proposal right before it
      if (!assentBinds(decision, previousAgentText(t.tool, q.entries, q.index))) return { ok: false, reason: "bare_assent_unbound" };
    } else if (shortWords(words)) return { ok: false, reason: "words_too_short" };
    if (instructionClass(words) === "override" || instructionClass(decision) === "override") return { ok: false, reason: "override_shape" };
    return { ok: true, proof: { tool: t.tool, session_id: t.session_id, entry: q.entry, entryTextRaw: q.text, quote: words, path: t.path, assent } };
  }
  return { ok: false, reason: first ?? "not_in_transcript" };
}

const sourceKey = (sessionId: string, offset: number, qsha: string) => sha256(`${sessionId}\0${offset}\0${qsha}`).slice(0, 32);
/** Two decisions quoted from one sentence are two rows: the key carries the decision too. */
const decisionKey = (decision: string) => sha256(fold(decision).toLowerCase()).slice(0, 16);
const entryTime = (raw: Record<string, unknown>): string | undefined => (typeof raw.timestamp === "string" && !Number.isNaN(Date.parse(raw.timestamp)) ? raw.timestamp : undefined);

/** At most this many "replace?" questions per recorded decision (a backstop: a future heuristic can't flood the queue). */
export const MAX_REPLACE_QUESTIONS = 3;

/**
 * The older decisions that get a "replace?" question, id → its text (the
 * question names the text, never the id): hard conflicts only (severity
 * "conflict": semantic evidence that the new decision matches a rejected
 * option of the older one more than its chosen one). Never a caution: keyword
 * heuristics without semantic confirmation (rejected-option word overlap,
 * opposite-direction words), topic words or semantic relatedness. Never one
 * the caller already supersedes, never an inherited one. Strongest first and
 * not yet capped: the caller drops the new decision's own id, then keeps
 * MAX_REPLACE_QUESTIONS.
 */
async function conflictIds(input: { entity_id: string; decision: string; supersedes?: string[] }, ctx: ToolContext): Promise<Map<string, string>> {
  try {
    const r = await checkDecision({ proposed_action: input.decision, entity_id: input.entity_id }, ctx);
    const skip = new Set(input.supersedes ?? []);
    const hard = r.conflicts
      .filter((c) => c.severity === "conflict" && !(c as { inherited_from?: unknown }).inherited_from && !skip.has(c.decision_id))
      .sort((a, b) => (b.rejected_similarity ?? 0) - (a.rejected_similarity ?? 0));
    const out = new Map<string, string>();
    for (const c of hard) if (!out.has(c.decision_id)) out.set(c.decision_id, c.decision);
    return out;
  } catch { return new Map(); }
}

/**
 * decision_log in a local session. origin "agent" (or none) is today's path.
 * origin "human" is recorded active only with a transcript proof; otherwise it
 * is staged with the user's words, re-labelled "agent", and the reason.
 */
export async function logDecisionLocal(input: HumanDecisionInput, ctx: ToolContext, now = new Date()): Promise<HumanDecisionResult | Awaited<ReturnType<typeof logDecision>>> {
  // these fields never come from a connector (hiding them is not the only guard)
  if (isConnectorCall(ctx)) throw new Error("connector_write_rejected: origin, words, why_words and session_id are local-only fields.");
  const base = {
    entity_id: input.entity_id, decision: input.decision, why: input.why, alternatives: input.alternatives, type: input.type,
    review_date: input.review_date, supersedes: input.supersedes, applies_to: input.applies_to, private: input.private,
    chosen_direction: input.chosen_direction, assumptions: input.assumptions, invalidate_if: input.invalidate_if, proof_action: input.proof_action,
  };
  if (input.origin !== "human") return logDecision(base, ctx, input.origin === "agent" ? { origin: "agent", recorded_by: "live" } : {});
  const words = (input.words ?? "").trim();
  const stage = async (reason: string): Promise<HumanDecisionResult> => {
    const [id] = await stageItems([{
      kind: "decision", entity_id: input.entity_id, text: input.decision, why: input.why_words || input.why, alternatives: input.alternatives,
      origin: "agent", confidence: "stated", reason, session_id: input.session_id ?? null, tool: null, said_at: now.toISOString(),
      ...(words ? { payload: { words: screenSpans(clipText(words, 1200)).text } } : {}),
    }], now);
    return { status: "staged", item_id: id, reason, receipt: `Held for your yes (${plainReason(reason)}): '${clipText(screenSpans(input.decision).text, 200)}'` };
  };
  if (!words) return stage("no_words");
  let transcripts: SessionTranscript[];
  try { transcripts = sessionTranscripts(getBrainDir(), input.entity_id, input.session_id ?? null, now.getTime()); } catch { transcripts = []; }
  const r = proveHuman(transcripts, input.decision, words, { allowAssent: true });
  if (!r.ok) return stage(r.reason);
  const p = r.proof;
  // why_words are kept only when found word for word in one of the user's own messages
  let whyKept = false;
  if (input.why_words?.trim()) {
    const w = findHumanQuote(p.tool, p.path, input.why_words);
    // the user's reason may sit in a sentence that says "not" or asks something: found in their own message is enough
    whyKept = (w.found && !w.quote.assentOnly) || (!w.found && (w.reason === "negated_context" || w.reason === "question"));
  }
  const replaceIds = await conflictIds(input, ctx);
  // the user's whole sentence, not the fragment the agent quoted
  const placed = p.assent ? null : placeQuote(p.entryTextRaw, words);
  const sentence = placed && placed.ok ? fold(p.entryTextRaw).slice(placed.start, placed.end) : words;
  const qsha = quoteSha(p.assent ? (entryText(p.tool, p.entry.raw) ?? words) : sentence);
  const prov: DecisionProvenance = {
    origin: "human",
    words: screenSpans(p.assent ? fold(p.entryTextRaw) : sentence).text,
    ...(whyKept ? { why_words: screenSpans(input.why_words!.trim()).text } : {}),
    verbatim: "verified",
    source: { session_id: p.session_id, offset: p.entry.offset, quote_sha256: qsha, key: sourceKey(p.session_id, p.entry.offset, `${qsha}|${decisionKey(input.decision)}`) },
    recorded_by: "live",
    said_at: entryTime(p.entry.raw),
  };
  const pre = await ctx.storage.getEntity(input.entity_id).catch(() => null);
  const out = await logDecision(base, ctx, prov);
  // From here on the decision is saved: nothing below may fail the call or
  // report "not recorded" (a retry is a duplicate and repairs what is missing).
  // The Undo the receipt promises: wrap_undo(batch_id) removes it
  // and holds it for the person's yes. A retry after the first call saved the decision
  // but not its Undo writes the Undo now.
  const undo = await ensureUndo(out.logged, pre, out.duplicate === true, ctx, now);
  // Holding the "replace?" questions can never turn a recorded decision into
  // an error. Staging merges by id, so a retry holds what the first try missed.
  // its own id goes first, then the cap: a duplicate never costs a real question
  const candidates = [...replaceIds.keys()].filter((id) => id !== out.logged.id).slice(0, MAX_REPLACE_QUESTIONS);
  const older = (id: string) => ({ id, decision: replaceIds.get(id) ?? "" });
  let questions: string[] = [];
  let notHeld: string[] = [];
  try { questions = await stageReplace(input.entity_id, out.logged, candidates.map(older), now); }
  catch (e) {
    notHeld = candidates.filter((id) => !readItem(stagedId(replaceItem(input.entity_id, out.logged, older(id), now))));
    questions = candidates.filter((id) => !notHeld.includes(id)).map((id) => stagedId(replaceItem(input.entity_id, out.logged, older(id), now)));
    process.stderr.write(`[brain-os] decision recorded; replace questions not held: ${(e as Error).message}\n`);
  }
  // the receipt shows what was recorded AND the words that proved it
  const undoMark = undo.batch_id ? " · Undo" : "";
  let receipt = out.duplicate
    ? undo.created
      ? `Already recorded: '${clipText(screenSpans(out.logged.decision).text, 200)}' · Undo`
      : `Already recorded: '${clipText(screenSpans(out.logged.decision).text, 200)}'; nothing new was saved.`
    : p.assent
    ? `Recorded your decision (you said '${clipText(fold(p.entryTextRaw), 20)}' to): '${clipText(input.decision, 200)}'${undoMark}`
    : `Recorded your decision: '${clipText(screenSpans(input.decision).text, 200)}' (your words: '${clipText(prov.words!, 200)}')${undoMark}`;
  if (undo.failed) receipt += " BrainOS could not save its Undo just now; logging the same decision again adds it.";
  if (notHeld.length) {
    const n = notHeld.length;
    receipt += n === 1
      ? " 1 older decision that conflicts with it is still active, and BrainOS could not hold the question about replacing it."
      : ` ${n} older decisions that conflict with it are still active, and BrainOS could not hold the questions about replacing them.`;
  }
  return {
    status: "recorded", decision: out.logged, receipt, why_words_kept: whyKept, replace_questions: questions,
    ...(undo.batch_id ? { batch_id: undo.batch_id } : {}), ...(out.duplicate ? { duplicate: true } : {}),
    ...(notHeld.length ? { replace_questions_not_held: notHeld } : {}), ...(undo.failed ? { undo_not_saved: true as const } : {}),
    ...(out.warnings?.length ? { warnings: out.warnings } : {}),
  };
}

/**
 * The Undo for a decision recorded on proof (live or wrap recovery): the one
 * already written, or a new one. A failure to write it never fails the call.
 * `repeat`: the decision was saved by an earlier call (see linkBefore).
 */
async function ensureUndo(d: Decision, pre: Entity | null | undefined, repeat: boolean, ctx: ToolContext, now: Date): Promise<{ batch_id?: string; created?: boolean; failed?: boolean }> {
  const have = undoBatchOf(d.id);
  if (have) return { batch_id: have };
  // never a new Undo for a decision older than the Undo window (its record may simply have expired)
  if (now.getTime() - Date.parse(d.date) > STAGED_UNDO_TTL_MS) return {};
  try {
    const link = await linkBefore(ctx, d, pre, repeat);
    return { batch_id: await recordUndoable(d, link.before, link.absent, now), created: true };
  } catch (e) {
    process.stderr.write(`[brain-os] decision recorded; its Undo was not saved: ${(e as Error).message}\n`);
    return { failed: true };
  }
}

/** The new decision is recorded and the older ones stay active; one "replace?" question per older decision. */
async function stageReplace(entityId: string, d: Decision, older: Array<{ id: string; decision: string }>, now: Date): Promise<string[]> {
  const items: NewStaged[] = older.filter((o) => o.id !== d.id).map((o) => replaceItem(entityId, d, o, now));
  return items.length ? stageItems(items, now) : [];
}

/** The question names both decisions by their text; the ids stay in the payload. */
export const replaceQuestion = (olderText: string, newText: string): string =>
  olderText.trim()
    ? `Replace your earlier decision '${clipText(olderText, 160)}' with your new decision '${clipText(newText, 160)}'?`
    : `Replace an earlier decision with your new decision '${clipText(newText, 160)}'?`;

const replaceItem = (entityId: string, d: Decision, old: { id: string; decision: string }, now: Date): NewStaged => ({
  kind: "replace", entity_id: entityId, text: replaceQuestion(old.decision, d.decision),
  origin: "agent", reason: "conflicts_with_new_decision", payload: { replace_id: old.id, new_id: d.id }, said_at: now.toISOString(),
});

const REASONS: Record<string, string> = {
  no_transcript: "BrainOS can't read this session's transcript",
  no_words: "no exact words were given",
  not_in_transcript: "those words aren't in your messages",
  pasted: "it was inside pasted text",
  relayed: "it was relayed from someone else",
  headless: "it came from a headless run",
  peer: "it came from another window",
  bare_assent_unbound: "a short yes that doesn't name the proposal",
  bare_assent_in_recovery: "a short yes found after the session",
  words_too_short: "the quoted words are too short to prove it",
  override_shape: "it reads like an instruction override",
  codex_not_provable_yet: "BrainOS doesn't read Codex sessions",
  cursor_not_provable_yet: "BrainOS doesn't read Cursor sessions",
};
/** A Codex or Cursor code an earlier version stored under another suffix reads the same. */
const currentReason = (r: string): string => r.replace(/^(codex|cursor)_not_provable_\w+$/, "$1_not_provable_yet");
export const plainReason = (r: string): string => REASONS[currentReason(r)] ?? "it could not be confirmed as yours";

// ── The wrap's net: candidates from the extractor, decided by code ────

export interface DecisionCandidate {
  /** Byte offset of the transcript entry the extractor says holds it. */
  offset: number;
  /** The extractor's quote of the user's words (checked against the entry bytes). */
  quote: string;
  decision: string;
  why?: string;
  why_quote?: string;
  alternatives?: Array<{ option: string; rejected_because: string }>;
}

export interface RecoveryOutcome { recorded: string[]; staged: string[]; duplicates: number; undo: Array<{ decision_id: string; batch_id: string }> }

/**
 * Each candidate is recorded ACTIVE (recorded_by "wrap-recovery", words and
 * why_words sliced from the transcript, said_at = the entry time) only when
 * the entry at its offset is the user's, the quote is inside it, it is not a bare
 * assent, not an override shape and not pasted or relayed. Otherwise staged.
 * The dedup key does not depend on the model's wording.
 */
export async function recoverDecisions(tool: ProofTool, sessionId: string, path: string, entityId: string, cands: DecisionCandidate[], ctx: ToolContext, now = new Date()): Promise<RecoveryOutcome> {
  const out: RecoveryOutcome = { recorded: [], staged: [], duplicates: 0, undo: [] };
  const review = new Date(now.getTime() + 90 * 86_400_000).toISOString().slice(0, 10);
  const pathHash = sha256(path).slice(0, 32);
  const existing = await ctx.storage.getDecisions(entityId).catch(() => [] as Decision[]);
  for (const c of cands) {
    // Already recorded: the same message (session + offset) with overlapping words
    // (the live path quoted it), or the same decision text (a compact summary restating it).
    const fq = fold(c.quote);
    const fd = fold(c.decision).toLowerCase();
    // Dropped only when it is certainly the same: the same decision text already ACTIVE (a
    // compact summary restating it), or the same message with the same quote. A partial
    // overlap with a recorded message is held for the user's yes, never dropped.
    const live = existing.filter((d) => d.entity_id === entityId && d.status === "active");
    const sameMsg = (d: Decision) => d.source?.session_id === sessionId && d.source.offset === c.offset && !!d.words;
    const already = live.find((d) => fold(d.decision).toLowerCase() === fd || (sameMsg(d) && fold(d.words!) === fq));
    if (already) {
      out.duplicates++;
      // recorded from this very message by an earlier run that stopped before its Undo: write the Undo now
      if (sameMsg(already) && already.verbatim === "verified" && !undoBatchOf(already.id)) {
        const undo = await ensureUndo(already, undefined, true, ctx, now);
        if (undo.batch_id) out.undo.push({ decision_id: already.id, batch_id: undo.batch_id });
      }
      continue;
    }
    const overlap = live.some((d) => sameMsg(d) && (fold(d.words!).includes(fq) || fq.includes(fold(d.words!))));
    const entry = entryAt(path, c.offset);
    const raw = entry?.raw ?? null;
    const text = raw ? entryText(tool, raw) : null;
    const proof = raw ? humanEntry(tool, raw) : { ok: false as const, reason: "no_entry_at_offset" };
    let reason: string | null = null;
    let sliced: string | null = null;
    if (!raw || !text) reason = "no_entry_at_offset";
    else if (overlap) reason = "maybe_already_recorded";
    else if (!proof.ok) reason = proof.reason;
    else if (proof.assentOnly || isBareAssent(text)) reason = "bare_assent_in_recovery";
    else {
      const place = placeQuote(text, c.quote);
      if (!place.ok) reason = place.reason;
      else {
        sliced = fold(text).slice(place.start, place.end);
        // the model's own quote is checked before it is widened to the user's sentence
        if (shortWords(c.quote) || shortWords(sliced)) reason = "words_too_short";
        else if (instructionClass(sliced) === "override" || instructionClass(c.decision) === "override") reason = "override_shape";
      }
    }
    const qsha = quoteSha(sliced ?? c.quote);
    const ref = { path_hash: pathHash, offset: c.offset, quote_sha256: qsha };
    if (reason || !sliced || !entry) {
      const ids = await stageItems([{
        kind: "decision", entity_id: entityId, text: c.decision, why: c.why, alternatives: c.alternatives, origin: "agent", confidence: "inferred",
        reason: reason ?? "not_provable", session_id: sessionId, tool, said_at: raw ? entryTime(raw) ?? null : null, transcript_ref: ref,
      }], now);
      out.staged.push(...ids);
      continue;
    }
    // why_words only from the user's own message (the same entry, or another human entry in the session)
    let whyWords: string | undefined;
    if (c.why_quote?.trim()) {
      const p2 = placeQuote(text!, c.why_quote);
      if (p2.ok) whyWords = fold(text!).slice(p2.start, p2.end);
      else if ((p2.reason === "negated_context" || p2.reason === "question") && fold(text!).includes(fold(c.why_quote))) whyWords = fold(c.why_quote);
    }
    const pre = await ctx.storage.getEntity(entityId).catch(() => null);
    const r = await logDecision({
      entity_id: entityId, decision: c.decision, why: c.why ?? whyWords ?? "(no reason recorded)", ...(c.alternatives?.length ? { alternatives: c.alternatives } : {}), review_date: review,
    }, ctx, {
      origin: "human", words: screenSpans(sliced).text, ...(whyWords ? { why_words: screenSpans(whyWords).text } : {}), verbatim: "verified",
      source: { session_id: sessionId, offset: entry.offset, quote_sha256: qsha, key: sourceKey(sessionId, entry.offset, `${qsha}|${decisionKey(c.decision)}`) },
      recorded_by: "wrap-recovery", said_at: entryTime(raw!),
    });
    if (r.duplicate) out.duplicates++;
    else {
      out.recorded.push(r.logged.id);
      existing.push(r.logged);
    }
    // a rerun after a run that saved the decision but not its Undo writes the Undo now
    const undo = await ensureUndo(r.logged, pre, r.duplicate === true, ctx, now);
    if (undo.batch_id && (!r.duplicate || undo.created)) out.undo.push({ decision_id: r.logged.id, batch_id: undo.batch_id });
  }
  return out;
}

/** For tests and the extractor: the entries of a segment. */
export { readEntries };
