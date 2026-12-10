// Strict project scope guard (npm 0.12.0). One predicate for every
// read:
//   - a project named (entity_id) → that project only;
//   - all_projects: true → every project (an explicit ask);
//   - nothing named, folder linked (ok) → the linked project only;
//   - nothing named, folder in a doubt state → nothing is read (a static notice);
//   - nothing named, folder unlinked → every project (unchanged).
// A server without ctx.sessionProject (a test that builds registerTools on its
// own) gets kind "off": today's code.
//
// Named and linked calls read through a SCOPED VIEW of the storage adapter, so
// lists, totals and patterns are scoped by construction.

import type { StorageAdapter, ToolContext } from "../storage/adapter.js";
import type { Pattern } from "../schemas/pattern.js";
import { doubtNotice, type DoubtStatus } from "../utils/scope-notices.js";

export type ProjectScope =
  | { kind: "off" }
  | { kind: "whole" }
  | { kind: "all"; linked?: string; notice?: string }
  | { kind: "named"; entityId: string; linked?: string }
  | { kind: "linked"; entityId: string }
  | { kind: "blocked"; status: DoubtStatus; notice: string; projects?: string[] };

export interface ScopeInput {
  entity_id?: string | null;
  all_projects?: boolean;
}

/** The static note on every answer narrowed to the folder's project. */
export const LINKED_SCOPE_NOTE = "Read for this folder's linked project only.";

/** The scope of one call. Never throws: a resolver failure fails narrow. */
export async function effectiveScope(ctx: Pick<ToolContext, "sessionProject">, input: ScopeInput = {}): Promise<ProjectScope> {
  if (!ctx.sessionProject) return { kind: "off" };
  let sp: { status: string; entityId?: string; projects?: string[] };
  try { sp = await ctx.sessionProject(); } catch { sp = { status: "roots_unavailable" }; }
  const linked = sp.status === "ok" && sp.entityId ? sp.entityId : undefined;
  if (input.entity_id) return { kind: "named", entityId: input.entity_id, ...(linked ? { linked } : {}) };
  const doubt = !linked && sp.status !== "unlinked" ? ((sp.status === "ok" ? "project_missing" : sp.status) as DoubtStatus) : null;
  // all_projects in a doubt state reads every project and still says the folder link is unconfirmed.
  if (input.all_projects === true) return { kind: "all", ...(linked ? { linked } : {}), ...(doubt ? { notice: doubtNotice(doubt) } : {}) };
  if (linked) return { kind: "linked", entityId: linked };
  if (!doubt) return { kind: "whole" };
  return { kind: "blocked", status: doubt, notice: doubtNotice(doubt), ...(sp.projects?.length ? { projects: sp.projects } : {}) };
}

/** The project a narrowed call reads (named or linked), else undefined. */
export function scopeProject(scope: ProjectScope): string | undefined {
  return scope.kind === "named" || scope.kind === "linked" ? scope.entityId : undefined;
}

/** `read_scope`: on a call narrowed to the folder's project, or a blocked one. Static notes; the id is data. */
export function scopeField(scope: ProjectScope): { read_scope?: { project: string; note: string } | { unconfirmed: true; note: string; projects?: string[] } } {
  if (scope.kind === "linked") return { read_scope: { project: scope.entityId, note: LINKED_SCOPE_NOTE } };
  if (scope.kind === "blocked") return { read_scope: { unconfirmed: true, note: scope.notice, ...(scope.projects ? { projects: scope.projects } : {}) } };
  if (scope.kind === "all" && scope.notice) return { read_scope: { unconfirmed: true, note: scope.notice } };
  return {};
}

/** A pattern is in scope only when every project it names is that one project. */
export function patternInScope(p: Pick<Pattern, "entities_affected">, entityId: string): boolean {
  const list = Array.isArray(p.entities_affected) ? p.entities_affected : [];
  return list.length > 0 && list.every((e) => e === entityId);
}

/** Session records name their projects in entities_touched (memory_commit) or entity_id (wraps). */
export function sessionProjects(record: unknown): string[] {
  const r = (record ?? {}) as { entities_touched?: unknown; entity_id?: unknown };
  if (Array.isArray(r.entities_touched)) return r.entities_touched.filter((x): x is string => typeof x === "string");
  if (typeof r.entity_id === "string") return [r.entity_id];
  return [];
}

/** Tools whose audit line quotes the caller's typed action (risk_assess, action_guard, decision_check). */
const TYPED_ACTION_TOOLS = new Set(["risk_assess", "action_guard", "decision_check"]);

/** The scoped view: reads return the project's rows (audit lines with no project too); writes pass through. */
export function scopedStorage(storage: StorageAdapter, entityId: string): StorageAdapter {
  const override: Partial<Record<keyof StorageAdapter, unknown>> = {
    listEntities: async () => (await storage.listEntities()).filter((e) => e.id === entityId),
    getEntity: async (id: string) => (id === entityId ? storage.getEntity(id) : null),
    getDecisions: async (id?: string) => {
      if (id !== undefined && id !== entityId) return [];
      return (await storage.getDecisions(entityId)).filter((d) => d.entity_id === entityId);
    },
    getPatterns: async () => (await storage.getPatterns()).filter((p) => patternInScope(p, entityId)),
    readAuditLog: async () => {
      const raw = await storage.readAuditLog();
      if (!raw) return raw;
      const out: string[] = [];
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        let e: { entity_id?: unknown; tool?: unknown; action?: unknown; timestamp?: unknown; session_id?: unknown; before?: unknown; after?: unknown } | null;
        try { e = JSON.parse(line); } catch { out.push(line); continue; } // malformed: counted, never shown
        if (!e || typeof e !== "object") { out.push(line); continue; } // not an entry: counted, never shown
        if (e.entity_id) { if (e.entity_id === entityId) out.push(line); continue; }
        // A line with no project can still carry projects in its record (a
        // session commit's entities_touched):
        //  - names only this project: kept;
        //  - names this project and others: kept without its text, so a wrap
        //    that touched both still marks the boundary for wrap_check;
        //  - names only others, or is a session line that names none: dropped;
        //  - any other project-less line (no record of projects): kept.
        // The check tools audit the caller's own typed words; with no project on
        // the line they can't be placed, so a narrowed view leaves them out.
        if (typeof e.tool === "string" && TYPED_ACTION_TOOLS.has(e.tool)) continue;
        const named = [...sessionProjects(e.after), ...sessionProjects(e.before)];
        const after = e.after as { entities_touched?: unknown } | null | undefined;
        const session = e.tool === "memory_commit" || (!!after && typeof after === "object" && Array.isArray(after.entities_touched));
        if (named.length === 0) { if (!session) out.push(line); continue; }
        if (named.every((p) => p === entityId)) { out.push(line); continue; }
        if (named.includes(entityId)) {
          out.push(JSON.stringify({ timestamp: e.timestamp, tool: e.tool, entity_id: null, action: e.action, summary: "", before: null, after: null, session_id: e.session_id ?? null }));
        }
      }
      return out.join("\n");
    },
  };
  return new Proxy(storage, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && Object.prototype.hasOwnProperty.call(override, prop)) return override[prop as keyof StorageAdapter];
      const v = Reflect.get(target, prop, receiver);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

/** A ToolContext reading through the scoped view (named and linked kinds); the same ctx otherwise. */
export function scopedContext<C extends ToolContext>(ctx: C, scope: ProjectScope): C {
  const id = scopeProject(scope);
  return id ? { ...ctx, storage: scopedStorage(ctx.storage, id) } : ctx;
}

export interface GuardedRead {
  scope: ProjectScope;
  ctx: ToolContext;
  entityId?: string;
}

/** One helper for every guarded read handler (the source test checks handlers call it). */
export async function guardRead(ctx: ToolContext, input: ScopeInput): Promise<GuardedRead> {
  const scope = await effectiveScope(ctx, input);
  return { scope, ctx: scopedContext(ctx, scope), entityId: scopeProject(scope) };
}
