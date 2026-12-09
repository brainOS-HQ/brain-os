import { Decision } from "../schemas/decision.js";
import { audit } from "../utils/audit.js";
import { semanticRecall, EmbeddingsNotConfiguredError } from "../utils/embeddings.js";
import type { ToolContext } from "../storage/adapter.js";
import { findDecisions, type DecisionHit, RETRIEVAL_LABEL } from "../utils/decision-search.js";
import { matchTopics, TOPIC_CAP } from "../utils/decision-keywords.js";

interface CheckInput {
  proposed_action: string;
  entity_id?: string;
  /**
   * Scope guard: the similarity searches look only at the
   * decisions being checked, so other projects' vectors never take the top
   * slots. Set by the guard for named and linked calls.
   */
  guard_narrowed?: boolean;
  /** The project the audit line is filed under when entity_id is not set (scope guard: the all_projects check in a linked folder). */
  audit_entity?: string;
}

interface Conflict {
  decision_id: string;
  decision: string;
  why_it_was_decided: string;
  decided_on: string;
  review_date: string;
  conflict_reason: string;
  /**
   * "conflict": a hard conflict (semantic evidence that the action matches a
   * rejected option of the decision more than its chosen one). "caution":
   * everything else (keyword heuristics without semantic confirmation, topic
   * words, semantic relatedness). Read this, never the English reason text.
   */
  severity: "conflict" | "caution";
  /** Hard conflicts only: the rejected-facet similarity that made it one (ranks the strongest first). */
  rejected_similarity?: number;
}

// A proposed action that matches a decision's invalidate_if condition is NOT a
// conflict — it's a signal that the premise behind the decision may have changed
// and the decision should be reopened. The decision explicitly anticipated this.
interface ReviewTrigger {
  decision_id: string;
  decision: string;
  why_it_was_decided: string;
  assumptions: string[];     // the premises behind the decision — ingredients for the plain-language "we decided X assuming Y" line
  matched_condition: string; // which invalidate_if condition the action matched
  also_conflicts: boolean;   // true when this same decision is also a hard conflict
  reason: string;
}

interface CheckResult {
  status: "clear" | "conflict" | "caution";
  conflicts: Conflict[];
  review_triggered: ReviewTrigger[];
  guidance: string;
  embeddings_error?: string;
  /** Up to 3 active decisions related by keyword; only when entity_id was given and status is clear. */
  related_active?: DecisionHit[];
  retrieval?: string;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Word-boundary match — "add" no longer matches inside "address" or "padding".
// Falls back to substring for tokens that don't start/end with a word char (rare
// in our keyword lists, but keeps the function total).
function containsWord(text: string, token: string): boolean {
  if (!token) return false;
  const trimmed = token.trim();
  if (!trimmed) return false;
  const startsWord = /^\w/.test(trimmed);
  const endsWord = /\w$/.test(trimmed);
  const left = startsWord ? "\\b" : "";
  const right = endsWord ? "\\b" : "";
  return new RegExp(`${left}${escapeRegex(trimmed)}${right}`, "i").test(text);
}

export async function checkDecision(input: CheckInput, ctx: ToolContext): Promise<CheckResult> {
  const result = await checkDecisionCore(input, ctx);
  // related_active only with an explicit project, only on "clear", never for connectors.
  if (result.status === "clear" && input.entity_id && !ctx.source) {
    const found = await findDecisions(input.entity_id, input.proposed_action, { k: 3 }, ctx);
    if (found.hits.length > 0) {
      result.related_active = found.hits;
      result.retrieval = RETRIEVAL_LABEL;
    }
  }
  return result;
}

async function checkDecisionCore(input: CheckInput, ctx: ToolContext): Promise<CheckResult> {
  const allDecisions = await ctx.storage.getDecisions(input.entity_id);

  const active = allDecisions.filter((d) => d.status === "active");

  if (active.length === 0) {
    return {
      status: "clear",
      conflicts: [],
      review_triggered: [],
      guidance: "No active decisions to check against. Proceed.",
    };
  }

  const proposedLower = input.proposed_action.toLowerCase();

  // Keyword heuristics collect suspicions; the directional semantic layer below
  // decides whether to promote them to a hard `conflict` (STOP) or drop them
  // when the proposed action actually aligns with the chosen direction.
  type KeywordFlag = { decision: Decision; reason: string };
  const keywordFlags = new Map<string, KeywordFlag>();
  // Topic matches (decision-keywords.ts): caution only. They never enter
  // keywordFlags, so nothing can promote them to a conflict; with embeddings
  // on they still stand (the keyword path is the floor, not a fallback).
  const topicMatches = matchTopics(input.proposed_action, active);

  // Invalidation-condition keyword hits, collected independently of the conflict
  // layers below. A decision can be both a conflict AND a review trigger.
  type InvalidateFlag = { decision: Decision; condition: string };
  const invalidateKeywordFlags = new Map<string, InvalidateFlag>();

  for (const decision of active) {
    const decisionLower = decision.decision.toLowerCase();

    // Invalidation conditions ("what would make this false"). If the proposed
    // action resembles a condition the decision said should reopen it, flag it —
    // independent of the conflict detection below (and before any `continue`).
    for (const condition of decision.invalidate_if || []) {
      const condWords = condition.toLowerCase().split(/\s+/).filter((w) => w.length > 3);
      const overlap = condWords.filter((w) => containsWord(proposedLower, w));
      const overlapRatio = condWords.length > 0 ? overlap.length / condWords.length : 0;
      if (overlapRatio >= 0.5) {
        invalidateKeywordFlags.set(decision.id, { decision, condition });
        break;
      }
    }

    // Layer 1: rejected-alternative word overlap (eligible for conflict promotion)
    let layer1Hit = false;
    for (const alt of decision.alternatives || []) {
      const altLower = alt.option.toLowerCase();
      const altWords = altLower.split(/\s+/).filter((w) => w.length > 3);
      const overlap = altWords.filter((w) => containsWord(proposedLower, w));
      const overlapRatio = altWords.length > 0 ? overlap.length / altWords.length : 0;

      if (overlapRatio >= 0.5) {
        keywordFlags.set(decision.id, {
          decision,
          reason: `Proposed action resembles rejected alternative: "${alt.option}" (rejected because: ${alt.rejected_because}).`,
        });
        layer1Hit = true;
        break;
      }
    }
    if (layer1Hit) continue;

    // Layer 2: negation pairs (eligible for conflict promotion)
    const negationConflict = extractNegationConflicts(proposedLower, decisionLower);
    if (negationConflict) {
      keywordFlags.set(decision.id, { decision, reason: negationConflict });
      continue;
    }

    // Topic overlap is matched once for all decisions (topicMatches above).
  }

  // Directional semantic layer — separates "matches rejected" from "matches chosen".
  // We distinguish three states:
  //   - available + healthy        : both rejected/chosen lookups completed
  //   - unavailable (not configured): BRAIN_EMBEDDINGS unset → soft, no warning
  //   - degraded (provider crashed) : real error → surface in response so the caller
  //                                    knows conflicts may be under-reported
  let embeddingsAvailable = true;
  let embeddingsError: string | null = null;
  const rejectedHits = new Map<string, number>();
  const chosenHits = new Map<string, number>();
  const invalidateHits = new Map<string, number>();
  // Independent full-content scan: no facet filter → searches chosen + rejected +
  // invalidate embeddings in one pass, deduped to max similarity per decision.
  // This is the semantic-first safety net: catches decisions about the same topic
  // that share no keywords with the proposed action (the primary gap in prior logic).
  const contentHits = new Map<string, number>();
  const scopeIds = input.guard_narrowed ? { keepIds: new Set(active.map((d) => d.id)) } : {};

  try {
    const rejectedMatches = await semanticRecall(input.proposed_action, {
      ...scopeIds,
      sourceKind: "decision",
      facet: "rejected",
      k: 10,
      threshold: 0.65,
    });
    for (const m of rejectedMatches) rejectedHits.set(m.source_id, m.similarity);

    const chosenMatches = await semanticRecall(input.proposed_action, {
      ...scopeIds,
      sourceKind: "decision",
      facet: "chosen",
      k: 10,
      threshold: 0.5,
    });
    for (const m of chosenMatches) chosenHits.set(m.source_id, m.similarity);

    const invalidateMatches = await semanticRecall(input.proposed_action, {
      ...scopeIds,
      sourceKind: "decision",
      facet: "invalidate",
      k: 10,
      threshold: 0.6,
    });
    for (const m of invalidateMatches) invalidateHits.set(m.source_id, m.similarity);

    const contentMatches = await semanticRecall(input.proposed_action, {
      ...scopeIds,
      sourceKind: "decision",
      // No facet filter — searches all facets; dedup to max per decision below
      k: 12,
      threshold: 0.5,
    });
    for (const m of contentMatches) {
      const prev = contentHits.get(m.source_id);
      if (prev === undefined || m.similarity > prev) contentHits.set(m.source_id, m.similarity);
    }
  } catch (e) {
    embeddingsAvailable = false;
    if (!(e instanceof EmbeddingsNotConfiguredError)) {
      embeddingsError = e instanceof Error ? e.message : String(e);
    }
  }

  const conflicts: Conflict[] = [];
  let cautions: Conflict[] = [];

  // Apply promotion / drop / hold to keyword-flagged decisions
  for (const [decisionId, flag] of keywordFlags) {
    const rejectedSim = rejectedHits.get(decisionId);
    const chosenSim = chosenHits.get(decisionId);
    const base = {
      decision_id: decisionId,
      decision: flag.decision.decision,
      why_it_was_decided: flag.decision.why,
      decided_on: flag.decision.date,
      review_date: flag.decision.review_date,
    };

    // Promote to conflict only when rejected-facet similarity beats chosen-facet
    // similarity. A proposal that's 0.95-similar to chosen and 0.66-similar to
    // rejected aligns with the decision — don't hard-STOP on it.
    const alignsRejected =
      embeddingsAvailable &&
      rejectedSim !== undefined &&
      (chosenSim === undefined || rejectedSim > chosenSim);
    const alignsChosen =
      embeddingsAvailable &&
      chosenSim !== undefined &&
      (rejectedSim === undefined || chosenSim >= rejectedSim);

    if (alignsRejected) {
      const sims =
        chosenSim !== undefined
          ? `rejected ${(rejectedSim! * 100).toFixed(0)}% > chosen ${(chosenSim * 100).toFixed(0)}%`
          : `rejected ${(rejectedSim! * 100).toFixed(0)}%`;
      conflicts.push({
        ...base,
        conflict_reason: `${flag.reason} Semantic similarity: ${sims}.`,
        severity: "conflict",
        rejected_similarity: rejectedSim,
      });
    } else if (alignsChosen) {
      // Action aligns with chosen direction more than rejected — drop false positive
      continue;
    } else {
      // No semantic confirmation either way — stay a caution, not a hard stop
      let reasonSuffix: string;
      if (embeddingsError) {
        reasonSuffix = `(Embeddings provider error during check — treating as caution. Error: ${embeddingsError})`;
      } else if (embeddingsAvailable) {
        reasonSuffix = "(Keyword heuristic only; no semantic confirmation.)";
      } else {
        reasonSuffix = "(Embeddings not configured; cannot verify semantic conflict — treating as caution.)";
      }
      cautions.push({
        ...base,
        conflict_reason: `${flag.reason} ${reasonSuffix}`,
        severity: "caution",
      });
    }
  }

  // Semantic-only suspicion: rejected-facet hit without keyword flag.
  // Promote to conflict when the rejected-facet clearly dominates chosen-facet.
  // Margin-based comparison is provider-agnostic: local embedders (MiniLM) cap
  // lower than OpenAI, but a clear directional edge is meaningful regardless.
  const SEMANTIC_CONFLICT_MARGIN = 0.08;
  for (const [decisionId, sim] of rejectedHits) {
    if (keywordFlags.has(decisionId)) continue;
    const decision = active.find((d) => d.id === decisionId);
    if (!decision) continue;
    const chosenSim = chosenHits.get(decisionId);
    const dominatesChosen = chosenSim === undefined || sim > chosenSim + SEMANTIC_CONFLICT_MARGIN;
    if (dominatesChosen) {
      const sims =
        chosenSim !== undefined
          ? `rejected ${(sim * 100).toFixed(0)}% vs chosen ${(chosenSim * 100).toFixed(0)}%`
          : `rejected ${(sim * 100).toFixed(0)}%, no chosen-direction match`;
      conflicts.push({
        decision_id: decision.id,
        decision: decision.decision,
        why_it_was_decided: decision.why,
        decided_on: decision.date,
        review_date: decision.review_date,
        conflict_reason: `Proposed action semantically resembles a rejected alternative for this decision (${sims}). Verify intent before proceeding.`,
        severity: "conflict",
        rejected_similarity: sim,
      });
    } else {
      cautions.push({
        decision_id: decision.id,
        decision: decision.decision,
        why_it_was_decided: decision.why,
        decided_on: decision.date,
        review_date: decision.review_date,
        conflict_reason: `Proposed action semantically resembles a rejected alternative for this decision (${(sim * 100).toFixed(0)}% similarity, chosen similarity close — verify intent).`,
        severity: "caution",
      });
    }
  }

  // Independent content-similarity hits: decisions about the same topic not
  // caught by any prior layer. These are cautions, not hard conflicts — high
  // similarity to a decision's chosen direction could mean alignment OR violation;
  // the human/agent reviewing must judge. The point is to ensure relevant
  // decisions are never invisible just because they use different vocabulary.
  if (embeddingsAvailable) {
    const alreadySurfaced = new Set([
      ...conflicts.map((c) => c.decision_id),
      ...cautions.map((c) => c.decision_id),
    ]);
    for (const [decisionId, sim] of contentHits) {
      if (alreadySurfaced.has(decisionId)) continue;
      if (keywordFlags.has(decisionId)) continue;
      const decision = active.find((d) => d.id === decisionId);
      if (!decision) continue;
      cautions.push({
        decision_id: decision.id,
        decision: decision.decision,
        why_it_was_decided: decision.why,
        decided_on: decision.date,
        review_date: decision.review_date,
        conflict_reason: `This decision is semantically related to the proposed action (${(sim * 100).toFixed(0)}% content similarity). Verify the action is compatible before proceeding.`,
        severity: "caution",
      });
    }
  }

  // Topic cautions, merged by decision id with the other layers: a decision
  // already a conflict stays a conflict; one already a caution appears once,
  // keeping its reason, and moves up with the ranked topic cautions (it was
  // shown before this layer existed, so it is never capped). Ranked topic
  // cautions come first; topic-only ones are capped at TOPIC_CAP.
  const conflictIdsSoFar = new Set(conflicts.map((c) => c.decision_id));
  const ranked: Conflict[] = [];
  let topicLeftOut = 0;
  let topicOnly = 0;
  for (const m of topicMatches) {
    if (conflictIdsSoFar.has(m.id)) continue;
    const project = input.entity_id ? "" : ` Project: ${active.find((d) => d.id === m.id)!.entity_id}.`;
    const words = `Shares topic words with this decision: ${m.shared.join(", ")} (keyword match${m.deferral ? "; this decision puts the work off" : ""}).${project}`;
    const existing = cautions.findIndex((c) => c.decision_id === m.id);
    if (existing >= 0) {
      const [c] = cautions.splice(existing, 1);
      ranked.push({ ...c, conflict_reason: `${c.conflict_reason} ${words}` });
      continue;
    }
    if (topicOnly >= TOPIC_CAP) { topicLeftOut++; continue; }
    topicOnly++;
    const decision = active.find((d) => d.id === m.id)!;
    ranked.push({
      decision_id: decision.id,
      decision: decision.decision,
      why_it_was_decided: decision.why,
      decided_on: decision.date,
      review_date: decision.review_date,
      conflict_reason: words,
      severity: "caution",
    });
  }
  cautions = [...ranked, ...cautions];

  // ── Review triggers ────────────────────────────────────────────────────────
  // A proposed action that matches a decision's invalidate_if condition is the
  // opposite of a conflict: the decision named this exact situation as a reason
  // to reopen it. Union the keyword-matched and semantic-matched decisions.
  const conflictIds = new Set(conflicts.map((c) => c.decision_id));
  const triggerIds = new Set<string>([...invalidateKeywordFlags.keys(), ...invalidateHits.keys()]);
  const review_triggered: ReviewTrigger[] = [];
  for (const decisionId of triggerIds) {
    const decision = active.find((d) => d.id === decisionId);
    if (!decision) continue;
    const keywordFlag = invalidateKeywordFlags.get(decisionId);
    const sim = invalidateHits.get(decisionId);
    const also_conflicts = conflictIds.has(decisionId);

    // Prefer the specific keyword-matched condition; semantic-only matches are
    // decision-level, so show the whole invalidate_if list.
    const matched_condition =
      keywordFlag?.condition ?? (decision.invalidate_if || []).join("; ");

    const signal =
      keywordFlag && sim !== undefined
        ? `keyword + semantic (${(sim * 100).toFixed(0)}%)`
        : sim !== undefined
          ? `semantic (${(sim * 100).toFixed(0)}%)`
          : "keyword";

    review_triggered.push({
      decision_id: decision.id,
      decision: decision.decision,
      why_it_was_decided: decision.why,
      assumptions: decision.assumptions ?? [],
      matched_condition,
      also_conflicts,
      reason: also_conflicts
        ? `This action contradicts the decision, but the decision listed this as an invalidation condition (${signal} match). Treat as a possible decision review, not a blind violation — surface to the user.`
        : `This action matches an invalidation condition the decision named as a reason to reopen it (${signal} match). The decision's premise may have changed; flag it for review before relying on it.`,
    });
  }

  let status: CheckResult["status"];
  let guidance: string;

  if (conflicts.length > 0) {
    status = "conflict";
    const anticipated = review_triggered.some((r) => r.also_conflicts);
    guidance = `STOP. This action conflicts with ${conflicts.length} active decision(s). Do not proceed unless the user explicitly asks to revisit the decision. Show them the conflict and ask for confirmation.`;
    if (anticipated) {
      guidance += ` Note: ${review_triggered.filter((r) => r.also_conflicts).length} of these decision(s) explicitly listed this situation as an invalidation condition — so this may be a legitimate revisit the decision anticipated, not a blind violation. Frame it to the user as a decision review.`;
    }
  } else if (review_triggered.length > 0) {
    status = "caution";
    guidance = `Proceed with awareness. This action matches an invalidation condition on ${review_triggered.length} active decision(s) — the premise behind them may have changed. Surface the decision(s) to the user for review before relying on them.`;
    if (cautions.length > 0) {
      guidance += ` ${cautions.length} other decision(s) also touch the same topic.`;
    }
  } else if (cautions.length > 0) {
    status = "caution";
    guidance = `Proceed with awareness. ${cautions.length} active decision(s) touch the same topic. Verify your action is compatible before continuing.`;
  } else {
    status = "clear";
    guidance = "No conflicts found with active decisions. Proceed.";
  }

  if (topicLeftOut > 0) {
    guidance += ` ${topicLeftOut} more decision(s) share topic words with this action and are not shown.`;
  }

  if (embeddingsError) {
    guidance += ` Warning: embeddings provider failed during check (${embeddingsError}); semantic conflicts may be under-reported.`;
  }

  await audit("decision_check", "check", `${status}: "${input.proposed_action.slice(0, 100)}"`, {
    entity_id: input.entity_id ?? input.audit_entity,
    before: null,
    after: {
      status,
      conflicts_found: conflicts.length,
      cautions_found: cautions.length,
      review_triggers_found: review_triggered.length,
      embeddings_error: embeddingsError,
    },
    storage: ctx.storage,
  });

  return {
    status,
    conflicts: [...conflicts, ...cautions],
    review_triggered,
    guidance,
    ...(embeddingsError ? { embeddings_error: embeddingsError } : {}),
  };
}

function extractNegationConflicts(proposed: string, decided: string): string | null {
  const opposites: Array<[string, string]> = [
    ["add", "remove"],
    ["add", "not use"],
    ["add", "avoid"],
    ["use", "not use"],
    ["use", "avoid"],
    ["build", "not build"],
    ["build", "avoid building"],
    ["include", "exclude"],
    ["include", "not include"],
    ["enable", "disable"],
    ["start", "stop"],
    ["keep", "remove"],
    ["keep", "drop"],
    ["local", "cloud"],
    ["free", "paid"],
    ["simple", "complex"],
    ["monolith", "microservice"],
    ["single", "multiple"],
  ];

  for (const [a, b] of opposites) {
    const proposedA = containsWord(proposed, a);
    const proposedB = containsWord(proposed, b);
    const decidedA = containsWord(decided, a);
    const decidedB = containsWord(decided, b);
    if ((proposedA && decidedB) || (proposedB && decidedA)) {
      return `Directional conflict: proposed action uses "${proposedA ? a : b}" but decision chose "${decidedA ? a : b}"`;
    }
  }

  return null;
}
