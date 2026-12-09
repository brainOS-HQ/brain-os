import { semanticRecall, EmbeddingsNotConfiguredError, type RecallResult } from "../utils/embeddings.js";
import { findDecisions, type DecisionHit } from "../utils/decision-search.js";
import type { ToolContext } from "../storage/adapter.js";
import { listSourceIdsOfKind } from "../utils/embeddings.js";
import { sessionProjects } from "./project-scope.js";

/**
 * Scope guard: the source ids one project may be found by, read
 * through the scoped view (ctx): the project itself, its decisions, the
 * patterns wholly inside it, and session notes whose record names exactly this
 * project. Passed to the search as keepIds, so the filter runs before the cut.
 */
export async function scopedSemanticAllowList(ctx: ToolContext, entityId: string): Promise<Set<string>> {
  const allow = new Set<string>([entityId]);
  for (const d of await ctx.storage.getDecisions()) if (d.entity_id === entityId) allow.add(d.id);
  for (const p of await ctx.storage.getPatterns()) allow.add(p.id);
  if (ctx.storage.getSession) {
    let sessions: Set<string>;
    try { sessions = await listSourceIdsOfKind("session"); } catch { sessions = new Set(); }
    for (const id of sessions) {
      const list = sessionProjects(await ctx.storage.getSession(id));
      if (list.length === 1 && list[0] === entityId) allow.add(id);
    }
  }
  return allow;
}

interface SemanticRecallResult {
  query: string;
  results: RecallResult[];
  count: number;
  error?: "embeddings_not_configured";
  message?: string;
  degraded?: true;
  /** Present only on the no-key path: keyword matches over one project's decisions. */
  mode?: "keyword";
  decisions?: DecisionHit[];
  retrieval?: string;
  capped?: boolean;
}

export const NO_KEY_HINT = "pass entity_id for a keyword search of that project's decisions";

export async function recallByMeaning(
  query: string,
  sourceKind?: string,
  maxResults?: number,
  opts: { entityId?: string; ctx?: ToolContext; allow?: ReadonlySet<string> } = {},
): Promise<SemanticRecallResult> {
  try {
    const results = await semanticRecall(query, {
      k: maxResults ?? 5,
      threshold: 0.3,
      sourceKind,
      ...(opts.allow ? { keepIds: opts.allow } : {}),
    });

    return {
      query,
      results,
      count: results.length,
    };
  } catch (e) {
    if (e instanceof EmbeddingsNotConfiguredError) {
      const base: SemanticRecallResult = {
        query,
        results: [],
        count: 0,
        error: "embeddings_not_configured",
        message: e.message,
        degraded: true,
      };
      // keyword fallback only for decisions, only with an explicit project.
      if (sourceKind !== undefined && sourceKind !== "decision") return base;
      if (!opts.entityId || !opts.ctx) return { ...base, message: `${e.message} ${NO_KEY_HINT}.` };
      const found = await findDecisions(opts.entityId, query, { k: maxResults ?? 5 }, opts.ctx);
      return {
        ...base,
        mode: "keyword",
        decisions: found.hits,
        count: found.hits.length,
        retrieval: found.retrieval,
        ...(found.capped ? { capped: true } : {}),
      };
    }
    throw e;
  }
}
