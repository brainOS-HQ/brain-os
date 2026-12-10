// Standing rules tools, local only: registered by
// src/local-tools.ts for a local session on the file store, never by
// src/server.ts, so no connector reaches them.
//   rule_set   stages a proposal; it never sets a rule (only the user's typed
//              yes in `brain-os rules` does).
//   rules_read lists the delivered rules, or one decision in full. Read-only.
import { realpathSync } from "node:fs";
import type { ToolContext } from "../storage/adapter.js";
import type { Decision } from "../schemas/decision.js";
import { getBrainDir } from "../utils/file-store.js";
import { withFileLock } from "../utils/file-lock.js";
import { resolveCurrent } from "../utils/decision-search.js";
import {
  DEC_ID_RE, RULE_LINE_MAX, RULES_STAGED, addProposal, cleanLine, isRuleShape, localSelection, parentIdOf,
  endedReason, readProofs, readProposals, textHash, type EndedReason, type RuleScope, type SelectedRule,
} from "../utils/standing-rules.js";

export function storeDir(): string {
  const d = getBrainDir();
  try { return realpathSync(d); } catch { return d; }
}

function localOnly(ctx: ToolContext): void {
  if (ctx.source) throw new Error("Standing rules are changed only in the person's own local BrainOS.");
}

export interface RuleSetInput { decision_id: string; line?: string; scope?: RuleScope; remove?: boolean }
export type RuleSetResult =
  | { status: "staged"; proposal_id: string; decision_id: string; scope: RuleScope; line?: string; remove: boolean; say: string }
  | { status: "refused"; reason: string };

/** Stages a rule proposal for the user's terminal yes (never sets one). */
export async function stageRule(input: RuleSetInput, ctx: ToolContext, now = new Date()): Promise<RuleSetResult> {
  localOnly(ctx);
  if (!DEC_ID_RE.test(input.decision_id)) return { status: "refused", reason: "decision_id is not a decision id." };
  const store = storeDir();
  return withFileLock("decisions", async () => {
    const d = (await ctx.storage.getDecisions()).find((x) => x.id === input.decision_id);
    if (!d) return { status: "refused", reason: "No decision with that id." };
    if (d.status !== "active") return { status: "refused", reason: "That decision is not active." };
    let line: string;
    let scope: RuleScope;
    const remove = input.remove === true;
    if (remove) {
      if (!isRuleShape(d.rule)) return { status: "refused", reason: "That decision is not a standing rule." };
      line = d.rule.line;
      scope = d.rule.scope;
    } else {
      line = cleanLine(String(input.line ?? ""));
      scope = input.scope ?? "project";
      if (!line) return { status: "refused", reason: "The rule line is empty." };
      if (line.length > RULE_LINE_MAX) return { status: "refused", reason: `The rule line is over ${RULE_LINE_MAX} characters.` };
      if (scope !== "everywhere" && scope !== "project") return { status: "refused", reason: "scope is everywhere or project." };
      if (scope === "everywhere" && d.private === true) return { status: "refused", reason: "A private decision can't be a rule everywhere." };
    }
    const p = addProposal(store, { decision_id: d.id, scope, line, ...(remove ? { remove: true } : {}), by: "agent", decision_sha256: textHash(d.decision) }, d.decision, now);
    // A removal never echoes the stored line: the caller named only the id.
    return { status: "staged", proposal_id: p.id, decision_id: d.id, scope, ...(remove ? {} : { line }), remove, say: RULES_STAGED };
  });
}

export interface RulesList {
  rules: SelectedRule[];
  not_delivered: number;
  ended_without_review: number;
  waiting_for_you: number;
  /** Ids only, no text. */
  ended: Array<{ id: string; reason: EndedReason }>;
  not_delivered_ids: Array<{ id: string; reason: "no_proof" | "corrected" | "bad_shape" }>;
  proofs_unreadable?: true;
}
export interface RuleDetail {
  id: string;
  entity_id: string;
  decision: string;
  why: string;
  alternatives?: Decision["alternatives"];
  date: string;
  status: Decision["status"];
  superseded_by: string | null;
  current_id: string | null;
  rule: { scope: RuleScope; line: string; set_at: string } | null;
  delivered: boolean;
  /** Why the rule the user proved no longer holds, or null (the pack's own helper). */
  ended_reason: EndedReason | null;
  ended_without_review: boolean;
}

/** rules_read: every delivered rule, or one decision in full. Read-only; the same selection as the start pack. */
export async function readRules(input: { id?: string }, ctx: ToolContext, scope: { entityId?: string } = {}): Promise<RulesList | RuleDetail> {
  localOnly(ctx);
  const store = storeDir();
  const all = await ctx.storage.getDecisions();
  // Scope guard: in a linked folder the list is that project's rules (with its
  // parent's and the everywhere rules), the same selection as its start pack.
  const sel = scope.entityId ? localSelection(store, all, scope.entityId) : localSelection(store, all, null, { all: true });
  if (!input.id) {
    return {
      rules: sel.rules,
      not_delivered: sel.notDelivered,
      ended_without_review: sel.ended,
      waiting_for_you: readProposals(store).length,
      ended: sel.endedList,
      not_delivered_ids: sel.notDeliveredList,
      ...(sel.proofsUnreadable ? { proofs_unreadable: true as const } : {}),
    };
  }
  if (!DEC_ID_RE.test(input.id)) throw new Error("id is not a decision id.");
  const d = all.find((x) => x.id === input.id);
  if (!d) throw new Error("No decision with that id.");
  // Scope guard: in a linked folder one decision by id is
  // answered only when it is a rule within the folder's reach (its project, a
  // non-private parent, or an everywhere rule); otherwise the same not-found.
  if (scope.entityId) {
    const parent = parentIdOf(store, scope.entityId);
    const everywhere = isRuleShape(d.rule) && d.rule.scope === "everywhere";
    const inReach = d.entity_id === scope.entityId || (!!parent && d.entity_id === parent && d.private !== true) || everywhere;
    if (d.rule === undefined || d.rule === null || !inReach) throw new Error("No decision with that id.");
  }
  const byId = new Map(all.map((x) => [x.id, x]));
  const proofs = readProofs(store);
  const proven = proofs.ok && Object.prototype.hasOwnProperty.call(proofs.file.proofs, d.id);
  const endedWhy = proven && proofs.ok ? endedReason(d, proofs.file) : null;
  return {
    id: d.id,
    entity_id: d.entity_id,
    decision: d.decision,
    why: d.why,
    ...(d.alternatives ? { alternatives: d.alternatives } : {}),
    date: d.date,
    status: d.status,
    superseded_by: d.superseded_by ?? null,
    current_id: resolveCurrent(d, byId)?.row.id ?? null,
    rule: isRuleShape(d.rule) ? { scope: d.rule.scope, line: d.rule.line, set_at: d.rule.set_at } : null,
    delivered: sel.rules.some((r) => r.id === d.id),
    ended_reason: endedWhy,
    ended_without_review: endedWhy !== null,
  };
}
