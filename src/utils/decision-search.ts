// Key-free decision lookup.
//
// One deterministic function, no LLM, no network, no embeddings key:
//   1. one getDecisions(entity_id) snapshot; every later step reads only it
//   2. terms: lowercased letter/digit words >= 3 chars minus stopwords, plus
//      exact decision-id tokens; query capped at 4 KB and 32 distinct terms
//   3. candidates: every non-archived decision of that project
//   4. a row is a hit on an exact id, or on >= 2 distinct terms
//   5. each hit resolves to its current decision by following superseded_by
//      inside the snapshot; missing / other-project / archived / cycle / > 5
//      hops = no result; only an active terminal row is accepted
//   6-7. evidence carried to the resolved row; duplicates merged before limits
//   8. order: exact, terms, date (newest), id; then k
import type { Decision } from "../schemas/decision.js";
import type { ToolContext } from "../storage/adapter.js";

export const MAX_QUERY_BYTES = 4096;
export const MAX_TERMS = 32;
export const MAX_HOPS = 5;
export const RETRIEVAL_LABEL =
  "keyword match, bounded and relevance-ranked; may be incomplete; order does not mean one decision replaces another";

const STOPWORDS = new Set([
  "the", "and", "for", "are", "but", "not", "you", "all", "any", "can", "had", "her", "was", "one", "our",
  "out", "has", "have", "this", "that", "with", "from", "they", "them", "then", "than", "there", "their",
  "what", "when", "where", "which", "who", "why", "how", "about", "into", "over", "under", "again", "also",
  "just", "only", "some", "such", "very", "will", "would", "should", "could", "does", "did", "done", "been",
  "being", "were", "your", "yours", "its", "his", "she", "him", "these", "those", "here", "each", "both",
  "more", "most", "other", "same", "own", "too", "now", "use", "used", "using", "via", "per", "decided",
  "decision", "decisions", "we", "our", "ours", "let", "lets", "make", "made", "want", "need",
]);

const ID_RE = /\bdec-[a-z0-9]+(?:-[a-z0-9]+)*\b/gi;

export interface DecisionHit {
  id: string;
  entity_id: string;
  status: "active";
  date: string;
  decision: string;
  why: string;
  replaces?: string[];
}

export interface FindResult {
  hits: DecisionHit[];
  capped: boolean;
  retrieval: string;
}

export interface ParsedQuery {
  terms: string[];
  ids: string[];
  capped: boolean;
}

export function parseQuery(query: string): ParsedQuery {
  let q = String(query ?? "");
  let capped = false;
  if (Buffer.byteLength(q, "utf8") > MAX_QUERY_BYTES) {
    q = Buffer.from(q, "utf8").subarray(0, MAX_QUERY_BYTES).toString("utf8");
    capped = true;
  }
  const lower = q.toLowerCase();
  const ids = Array.from(new Set(lower.match(ID_RE) ?? []));
  const withoutIds = lower.replace(ID_RE, " ");
  const terms: string[] = [];
  for (const w of withoutIds.split(/[^\p{L}\p{N}]+/u)) {
    if (w.length < 3 || STOPWORDS.has(w) || terms.includes(w)) continue;
    if (terms.length >= MAX_TERMS) { capped = true; break; }
    terms.push(w);
  }
  return { terms, ids, capped };
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function searchableText(d: Decision): string {
  const alts = (d.alternatives ?? []).map((a) => `${a.option} ${a.rejected_because}`).join(" ");
  return `${d.decision} ${d.why ?? ""} ${d.chosen_direction ?? ""} ${alts}`;
}

/** Follow superseded_by inside one snapshot. Returns the active terminal row or null. */
export function resolveCurrent(start: Decision, byId: Map<string, Decision>): { row: Decision; replaced: string[] } | null {
  const seen = new Set<string>();
  const replaced: string[] = [];
  let cur: Decision | undefined = start;
  for (let hops = 0; cur; hops++) {
    if (seen.has(cur.id)) return null; // cycle
    seen.add(cur.id);
    if (cur.status === "archived") return null;
    if (cur.status === "active") return { row: cur, replaced };
    // superseded
    if (hops >= MAX_HOPS) return null;
    const next: string | null | undefined = cur.superseded_by;
    if (!next) return null;
    replaced.push(cur.id);
    cur = byId.get(next); // undefined when missing or in another project
  }
  return null;
}

export async function findDecisions(
  entityId: string | undefined,
  query: string,
  opts: { k?: number },
  ctx: ToolContext,
): Promise<FindResult> {
  const empty: FindResult = { hits: [], capped: false, retrieval: RETRIEVAL_LABEL };
  if (!entityId) return empty; // never a project-less read

  const parsed = parseQuery(query);
  if (parsed.terms.length === 0 && parsed.ids.length === 0) return { ...empty, capped: parsed.capped };

  const snapshot = (await ctx.storage.getDecisions(entityId)).filter((d) => d.entity_id === entityId);
  const byId = new Map(snapshot.map((d) => [d.id, d]));
  const termRes = parsed.terms.map((t) => new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegex(t)}(?![\\p{L}\\p{N}])`, "iu"));

  type Ev = { exact: boolean; terms: number; row: Decision; replaces: Set<string> };
  const merged = new Map<string, Ev>();

  for (const d of snapshot) {
    if (d.status === "archived") continue;
    const exact = parsed.ids.includes(d.id.toLowerCase());
    const text = searchableText(d);
    const terms = termRes.reduce((n, re) => n + (re.test(text) ? 1 : 0), 0);
    if (!exact && terms < 2) continue;
    const resolved = resolveCurrent(d, byId);
    if (!resolved) continue;
    const prev = merged.get(resolved.row.id);
    if (!prev) {
      merged.set(resolved.row.id, { exact, terms, row: resolved.row, replaces: new Set(resolved.replaced) });
    } else {
      // keep the strongest evidence: exact beats non-exact, then more terms
      if (Number(exact) > Number(prev.exact) || (exact === prev.exact && terms > prev.terms)) {
        prev.exact = exact;
        prev.terms = terms;
      }
      resolved.replaced.forEach((r) => prev.replaces.add(r));
    }
  }

  const ordered = Array.from(merged.values()).sort((a, b) =>
    Number(b.exact) - Number(a.exact) ||
    b.terms - a.terms ||
    String(b.row.date).localeCompare(String(a.row.date)) ||
    a.row.id.localeCompare(b.row.id),
  );

  const k = Math.max(1, Math.min(opts.k ?? 5, 20));
  const hits: DecisionHit[] = ordered.slice(0, k).map((e) => ({
    id: e.row.id,
    entity_id: e.row.entity_id,
    status: "active",
    date: e.row.date,
    decision: e.row.decision,
    why: e.row.why,
    ...(e.replaces.size ? { replaces: Array.from(e.replaces).sort() } : {}),
  }));
  return { hits, capped: parsed.capped, retrieval: RETRIEVAL_LABEL };
}
