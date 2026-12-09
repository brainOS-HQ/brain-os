import { Decision } from "../schemas/decision.js";
import { assertSafeId } from "../utils/file-store.js";
import { today } from "../utils/staleness.js";
import { Entity } from "../schemas/entity.js";
import { embedDecision } from "../utils/embeddings.js";
import { audit } from "../utils/audit.js";
import type { ToolContext } from "../storage/adapter.js";
import { mutateWithProvenance } from "../utils/provenance.js";

interface DecisionInput {
  entity_id: string;
  decision: string;
  type?: Decision["type"];
  why: string;
  alternatives?: Array<{ option: string; rejected_because: string }>;
  chosen_direction?: string;
  assumptions?: string[];
  invalidate_if?: string[];
  proof_action?: string;
  review_date: string;
  supersedes?: string[];
}

/**
 * A warning after the decision is saved, in plain words. The raw error (it can
 * name a process id, the host name or a local path) goes only to this
 * server's own log on stderr, never into the answer.
 */
function savedButNot(what: string, e: unknown): string {
  const err = e as { code?: unknown; message?: unknown } | null;
  console.error(`[brain-os] decision_log: ${what}: ${String(err?.message ?? e)}`);
  // "Nothing else is affected" only when the cause is known to be a busy lock
  if (err?.code === "lock_busy") return `The decision is saved; ${what} because another BrainOS process was busy. Nothing else is affected.`;
  return `The decision is saved; ${what}.`;
}

const PLACEHOLDER_PROOF_RE = /review (in|next|later)\b|next session|^tbd$|^n\/?a$|^revisit$/i;

function validateProofAction(proof: string): void {
  const p = proof.trim();
  if (p.length === 0 || PLACEHOLDER_PROOF_RE.test(p)) {
    throw new Error(
      `proof_action "${proof}" is a placeholder. Provide a concrete, observable action — ` +
      `e.g. "Run npm test and confirm all 41 tests pass" or "Check src/prompts.ts on next session start to verify behavior X". ` +
      `Vague values like "Review in next session" create review debt without testable outcomes.`
    );
  }
}

// Generate a decision id that won't collide under concurrent decision_log
// calls from multiple MCP clients. Old `dec-NNN` sequential format is only
// used when no decisions exist yet (keeps the first few readable). Once
// any decision exists, switch to a timestamp+random suffix so two clients
// reading the same length(=5) array won't both emit `dec-006`.
function nextDecisionId(existing: Decision[]): string {
  if (existing.length === 0) return "dec-001";
  // Hex timestamp keeps the prefix short and roughly sortable. Random
  // suffix prevents same-ms collision. 36-bit timestamp + 16-bit random
  // → at one call per ms, P(collision) is ~1/65k per parallel pair.
  const ts = Date.now().toString(36);
  for (let attempt = 0; attempt < 8; attempt++) {
    const rand = Math.floor(Math.random() * 0x10000).toString(16).padStart(4, "0");
    const id = `dec-${ts}-${rand}`;
    if (!existing.some((d) => d.id === id)) return id;
  }
  // Pathological: 8 random suffixes all collided in the same ms. Fall back
  // to a longer random tail. Effectively unreachable but defensive.
  return `dec-${ts}-${Math.random().toString(36).slice(2, 10)}`;
}

/** A fresh id in the same format, reserved ahead of the write (a held answer keeps it across retries). */
export function newDecisionId(): string {
  return `dec-${Date.now().toString(36)}-${Math.floor(Math.random() * 0x10000).toString(16).padStart(4, "0")}`;
}

// whitespace runs folded, case ignored
const norm = (s: string | undefined) => (s ?? "").replace(/\s+/g, " ").trim().toLowerCase();
const sameText = (a: string | undefined, b: string | undefined) => norm(a) === norm(b);

/**
 * The same plain call made again (a retry after an error, a second window):
 * an active row of this project, logged today, with the same decision and the
 * same reason, that already replaced every decision this call replaces. Never
 * a private row, a standing rule or a row with transcript provenance (those
 * dedup by their key).
 */
function sameCallRow(existing: Decision[], input: DecisionInput): Decision | undefined {
  const sup = input.supersedes ?? [];
  return existing.filter((d) =>
    d.status === "active" && !d.source && !d.rule && d.private !== true && d.date === today() &&
    sameText(d.decision, input.decision) && sameText(d.why, input.why) &&
    sup.every((sid) => existing.find((e) => e.id === sid)?.superseded_by === d.id),
  ).at(-1);
}

/** Server-side provenance for a decision: never taken from a caller's input. */
export interface DecisionProvenance {
  origin?: "human" | "agent";
  words?: string;
  why_words?: string;
  verbatim?: "verified";
  source?: Decision["source"];
  recorded_by?: Decision["recorded_by"];
  said_at?: string;
  /** The held item this decision answers (audit only; not stored on the row). */
  staged_item?: string;
  /**
   * The id reserved for this decision before the write (a held answer). A row
   * with this id already there means the write happened before: the call
   * returns it as a duplicate and never writes a second one.
   */
  id?: string;
}

type LogResult = {
  logged: Decision; superseded: string[]; entity_updated: boolean;
  /** The same decision was already recorded (prov.source.key, prov.id or the same call); nothing new was written. */
  duplicate?: boolean;
  /** Steps after the save that did not happen; the decision itself is saved. */
  warnings?: string[];
};

/**
 * The whole write under the "decisions" lock: two
 * windows, or a live decision and the wrap's net, never lose one another's
 * rows. The entity link is written under its own lock after it (order:
 * decisions, then entities).
 */
export async function logDecision(input: DecisionInput, ctx: ToolContext, prov: DecisionProvenance = {}): Promise<LogResult> {
  const { withFileLock } = await import("../utils/file-lock.js");
  return withFileLock("decisions", () => logDecisionLocked(input, ctx, prov));
}

async function logDecisionLocked(input: DecisionInput, ctx: ToolContext, prov: DecisionProvenance): Promise<LogResult> {
  assertSafeId(input.entity_id, "entity_id");
  if (input.proof_action !== undefined) validateProofAction(input.proof_action);
  if (input.supersedes) {
    for (const sid of input.supersedes) assertSafeId(sid, "supersedes id");
  }
  // Load all decisions for collision-safe id generation, and the entity slice for mutation.
  const allDecisions = await ctx.storage.getDecisions();
  const existing = await ctx.storage.getDecisions(input.entity_id);
  const warnings: string[] = [];
  // A repeat of a call whose first try saved the row: never a second row. The
  // first try may have stopped before the link, so link it now while it is
  // still the project's newest decision and still active (a tie in text needs
  // no write; a retired row never becomes the project's latest decision again).
  const dupOf = async (dup: Decision): Promise<LogResult> => {
    const newest = dup.status === "active" && existing.filter((d) => d.entity_id === input.entity_id).at(-1)?.id === dup.id;
    const entity_updated = newest ? await linkEntity(ctx, input.entity_id, dup.decision, warnings, true) : false;
    return { logged: dup, superseded: [], entity_updated, duplicate: true, ...(warnings.length ? { warnings } : {}) };
  };
  // A held answer's reserved id: the row is there, so this yes was saved before.
  if (prov.id) {
    assertSafeId(prov.id, "decision id");
    const dup = allDecisions.find((d) => d.id === prov.id);
    if (dup && dup.entity_id !== input.entity_id) throw new Error("That decision belongs to another project; nothing was written.");
    if (dup) return dupOf(dup);
  }
  // The same sentence (session + offset + quote hash) is never recorded twice.
  if (prov.source?.key) {
    const dup = allDecisions.find((d) => d.source?.key === prov.source!.key);
    if (dup) return dupOf(dup);
  }
  // A plain call repeated (its first try saved the row, then failed or timed out): never a second row.
  if (!prov.source && !prov.id) {
    const dup = sameCallRow(existing, input);
    if (dup) return dupOf(dup);
  }

  const id = prov.id ?? nextDecisionId(allDecisions);

  const decision: Decision = {
    id,
    date: today(),
    entity_id: input.entity_id,
    type: input.type,
    decision: input.decision,
    why: input.why,
    alternatives: input.alternatives,
    chosen_direction: input.chosen_direction,
    assumptions: input.assumptions,
    invalidate_if: input.invalidate_if,
    proof_action: input.proof_action,
    review_date: input.review_date,
    ...(prov.origin ? { origin: prov.origin } : {}),
    ...(prov.words !== undefined ? { words: prov.words } : {}),
    ...(prov.why_words !== undefined ? { why_words: prov.why_words } : {}),
    ...(prov.verbatim ? { verbatim: prov.verbatim } : {}),
    ...(prov.source ? { source: prov.source } : {}),
    ...(prov.recorded_by ? { recorded_by: prov.recorded_by } : {}),
    ...(prov.said_at ? { said_at: prov.said_at } : {}),
    status: "active",
    superseded_by: null,
  };

  const superseded: string[] = [];
  if (input.supersedes && input.supersedes.length > 0) {
    for (const targetId of input.supersedes) {
      // Mutate the row in `existing`: that is the list written back below.
      // Changing the copy in `allDecisions` reported success but never saved.
      const target = existing.find((d) => d.id === targetId);
      if (!target) {
        const elsewhere = allDecisions.find((d) => d.id === targetId);
        if (!elsewhere) {
          throw new Error(`Cannot supersede ${targetId}: decision not found.`);
        }
        throw new Error(
          `Cannot supersede ${targetId}: belongs to entity "${elsewhere.entity_id}", not "${input.entity_id}". A decision can only supersede decisions of the same entity.`
        );
      }
      target.status = "superseded";
      target.superseded_by = id;
      superseded.push(target.id);
    }
  }

  existing.push(decision);
  await ctx.storage.putDecisions(input.entity_id, existing);
  // From here on the decision is saved. Nothing below may fail the call: an
  // error would read as "not recorded", and a retry (or a held item put back
  // to pending) would record it a second time.

  try {
    await audit("decision_log", "create", `Decision: ${input.decision}`, {
      entity_id: input.entity_id,
      before: null,
      after: decision,
      storage: ctx.storage,
    });
    if (superseded.length > 0) {
      await audit("decision_log", "supersede", `Superseded: ${superseded.join(", ")}`, {
        entity_id: input.entity_id,
        before: superseded,
        after: id,
        storage: ctx.storage,
      });
    }
  } catch (e) {
    warnings.push(savedButNot("its line in the activity log was not written", e));
  }

  const entity_updated = await linkEntity(ctx, input.entity_id, input.decision, warnings, false);

  embedDecision(id, decision as unknown as Record<string, unknown>).catch(() => {});

  return { logged: decision, superseded, entity_updated, ...(warnings.length ? { warnings } : {}) };
}

/**
 * Point the project's latest decision at this one (its text), read→write as
 * one unit under the store's lock. A repeat skips the write when the text is
 * already there. Any error is a warning, never a failed call: the decision is
 * already saved.
 */
async function linkEntity(ctx: ToolContext, entityId: string, text: string, warnings: string[], repeat: boolean): Promise<boolean> {
  let updated = false;
  try {
    await mutateWithProvenance(ctx, entityId, (entity) => {
      if (!entity || (repeat && entity.last_decision === text)) return null;
      entity.last_decision = text;
      entity.last_updated = today();
      updated = true;
      return entity;
    });
  } catch (e) {
    warnings.push(savedButNot("the project's latest decision was not updated", e));
    return false;
  }
  return updated;
}
