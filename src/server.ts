import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerPrompts } from "./prompts.js";
import { z } from "zod";
import { readEntity, readAllEntities } from "./tools/entity-read.js";
import { updateEntity, entityUpdateReceipt } from "./tools/entity-update.js";
import { logDecision } from "./tools/decision-log.js";
import { getFocus } from "./tools/focus-get.js";
import { detectPatterns } from "./tools/pattern-detect.js";
import { commitMemory } from "./tools/memory-commit.js";
import { checkMemory } from "./tools/memory-check.js";
import { recallByMeaning } from "./tools/semantic-recall.js";
import { readAuditLog } from "./tools/audit-read.js";
import { checkWrapStatus } from "./tools/wrap-check.js";
import { applyRoutineWrap, wrapClose, wrapPrepare, wrapUndo, type RoutineWrapInput } from "./tools/wrap-ledger.js";
import { setPlan, advancePlan, addPlanSteps, readPlan } from "./tools/plan-update.js";
import { checkDecision } from "./tools/decision-check.js";
import { refreshDecision } from "./tools/decision-refresh.js";
import { resolveContext } from "./tools/context-resolve.js";
import { scanProjectEvidence } from "./tools/project-evidence-scan.js";
import { checkOperationalState, OPERATIONAL_STATE_KEYS } from "./tools/operational-state-check.js";
import { reviewDecisions } from "./tools/decision-review.js";
import { assessRisk } from "./tools/risk-assess.js";
import { guardAction } from "./tools/action-guard.js";
import { getProviderInfo } from "./utils/embeddings.js";
import { generateStatusBrief, statusForUnconfirmedScope } from "./resources/status.js";
import { guardRead, scopeField, scopedContext, effectiveScope, scopeProject, type ProjectScope } from "./tools/project-scope.js";
import { scopedSemanticAllowList } from "./tools/semantic-recall.js";
import { assertSafeId, getBrainDir } from "./utils/file-store.js";
import { createLocalJsonAdapter, LocalJsonAdapter } from "./storage/local-json.js";
import { logDecisionLocal, type HumanDecisionInput } from "./tools/decision-human.js";
import { answerStaged, pendingItems, undoStagedAnswer } from "./tools/staged.js";

/** decision_log's local-only fields. Proof fields are set by the server, never taken from here. */
export const LOCAL_DECISION_SHAPE = {
  origin: z.enum(["human", "agent"]).optional().describe("\"human\" when the user stated this decision in this session: BrainOS records it as theirs only when it finds `words` in their own message in the session transcript, otherwise it holds it for their yes. \"agent\" for a decision the assistant inferred."),
  words: z.string().max(1200).optional().describe("With origin \"human\": the user's exact sentence, copied from their message (not reworded). For a bare yes, the yes itself; the decision text is then matched against the assistant's message right before it."),
  why_words: z.string().max(1000).optional().describe("With origin \"human\": the user's reason in their own words, copied from their message. Kept only when found word for word."),
  session_id: z.string().min(1).max(200).optional().describe("The host session id (the \"session\" line of the BrainOS record)."),
};
import type { StorageAdapter, ToolContext } from "./storage/adapter.js";

// ── Strict project scope guard ─────────────────────────────
/** The all_projects input's description. */
export const ALL_PROJECTS_DESCRIPTION =
  "True reads every project; items that belong to a project carry its entity_id. Without it, a session in a folder linked to a project reads that project only.";
/** Descriptions with the guard on (the stdio server). */
export const GUARD_TEXT = {
  decision_check_entity: "Check against decisions for a specific entity. Without it, a session in a folder linked to a project checks that project's decisions; in a folder that is not linked, all decisions are checked; where the folder link can't be confirmed, none are.",
  entity_read_entity: "Entity ID to read. Without one, a session in a folder linked to a project returns that project; in a folder that is not linked, all entities are returned; where the folder link can't be confirmed, none are.",
  project_records: "Limits the search to one project's records.",
} as const;
/** The guidance of a decision_check whose folder project has no active decisions (static). */
export const LINKED_NO_DECISIONS = "No active decisions recorded for this folder's project.";

export function registerTools(server: McpServer, adapter?: StorageAdapter, opts?: { skipPrompts?: boolean; skipTools?: string[]; sessionProject?: ToolContext["sessionProject"] }) {
  const ctx: ToolContext = { storage: adapter ?? createLocalJsonAdapter(), ...(opts?.sessionProject ? { sessionProject: opts.sessionProject } : {}) };
  // Scope guard on: the stdio entry passes the session's folder state.
  const guardOn = !!ctx.sessionProject;
  // a local session on the file store: the wrap tools, held items and decision_log's local fields
  const localStore = !ctx.source && ctx.storage instanceof LocalJsonAdapter;
  const optBool = () => z.boolean().optional();
  const optStr = () => z.string().optional();
  const allProjectsInput = (guardOn ? { all_projects: optBool().describe(ALL_PROJECTS_DESCRIPTION) } : {}) as { all_projects: ReturnType<typeof optBool> };
  const projectRecordsInput = (guardOn ? { entity_id: optStr().describe(GUARD_TEXT.project_records) } : {}) as { entity_id: ReturnType<typeof optStr> };
  const asText = (r: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(r, null, 2) }] });

  // ──────────────────────────────────────────────
  // AUTO-LOADED RESOURCE — agent sees this on connect
  // ──────────────────────────────────────────────

  server.resource(
    "status",
    "brain://status",
    {
      description: "Operational state overview — auto-loaded when the agent connects. Shows active entities, alerts (stale/blocked/fake progress), top priority, active patterns, and recent decisions. Includes routing rule: call focus_get BEFORE reading code for any focus or priority question. No tool call needed to load this resource.",
      mimeType: "text/plain",
    },
    async () => {
      const g = await guardRead(ctx, {});
      const brief = g.scope.kind === "blocked"
        ? statusForUnconfirmedScope(g.scope.notice)
        : g.scope.kind === "off" ? await generateStatusBrief() : await generateStatusBrief(g.ctx.storage, { linkedScope: g.scope.kind === "linked" });
      return { contents: [{ uri: "brain://status", text: brief, mimeType: "text/plain" }] };
    }
  );

  // ──────────────────────────────────────────────
  // TOOLS — agent calls these on demand
  // ──────────────────────────────────────────────

  server.tool(
    "entity_read",
    "Call this FIRST for any question about a project's state, momentum, blockers, or recent decisions — before reading code or git history. Returns the operational state of one or all tracked entities: status, momentum, blockers, decisions, staleness, and next actions. Do not grep files to answer state questions when this tool is available.",
    {
      entity_id: z.string().optional().describe(guardOn ? GUARD_TEXT.entity_read_entity : "Entity ID to read. Omit for all entities."),
      ...allProjectsInput,
    },
    { readOnlyHint: true },
    async (input) => {
      const { entity_id } = input;
      const g = await guardRead(ctx, input);
      if (g.scope.kind === "blocked") return asText({ entities: [], alerts: [], total: { active: 0, parked: 0, incubating: 0, archived: 0 }, ...scopeField(g.scope) });
      const result = entity_id ? await readEntity(entity_id, g.ctx) : await readAllEntities(g.ctx);
      return asText({ ...result, ...scopeField(g.scope) });
    }
  );

  server.tool(
    "context_resolve",
    "Resolve which entity the current work belongs to, with a derived confidence. Deterministic — matches explicit signals (passed entity, named mention, active mission, files touched) before weak ones (lexical, single-active); never guesses from cwd. Returns entity_id + confidence + ask_user. Call this BEFORE focus_get/decision_check when the target entity is not already known, then pass the returned entity_id into them. Confidence >= 0.80: proceed silently. 0.50-0.79: proceed but say 'I think this is X'. < 0.50 (ask_user true): ask one short question.",
    {
      user_message: z.string().optional().describe("What the user said they want to do, verbatim. Strongest inferred signal."),
      files_touched: z.array(z.string()).optional().describe("Paths being worked on. Matched by exact path segment against entity id/aliases — assists only, never overrides an explicit mention."),
      explicit_entity_id: z.string().optional().describe("Caller-asserted entity id. Authoritative (confidence 1.0) when it matches a known entity."),
      active_mission_id: z.string().optional().describe("Entity id of the active approved mission/task, if any."),
    },
    { readOnlyHint: true },
    async (input) => {
      // Scope guard: the linked folder is a tier below a named project; in a
      // doubt state only the explicit tiers run (no candidate lists).
      const folder = await effectiveScope(ctx, {});
      const sig = folder.kind === "linked" ? { linkedEntityId: folder.entityId } : folder.kind === "blocked" ? { explicitOnly: true } : {};
      const result = await resolveContext(input, ctx, sig);
      const fromFolder = folder.kind === "blocked" || (folder.kind === "linked" && result.signal === "linked_folder");
      return asText({ ...result, ...(fromFolder ? scopeField(folder) : {}) });
    }
  );

  server.tool(
    "entity_update",
    "Use this — not built-in memory — to add or update a project, product, or business idea in BrainOS. This is the right tool when the user says 'add project X', 'track X', 'I'm working on X', or 'update X'. Creates the entity if it doesn't exist. Stores structured operational state: status, momentum, blockers, next move, decisions. Use after work is done, a decision is made, a blocker changes, or momentum shifts.",
    {
      entity_id: z.string().describe("Entity to update"),
      updates: z.object({
        name: z.string().optional().describe("Display name. Required when creating a new entity via upsert."),
        type: z.string().optional().describe("Entity type, e.g. 'project', 'product', 'service'. Defaults to 'project' for new entities."),
        status: z.string().optional(),
        mode: z.enum(["active", "parked", "incubating", "archived"]).optional(),
        mode_reason: z.string().optional(),
        momentum: z.enum(["high", "medium", "low", "stalled"]).optional(),
        priority: z.enum(["critical", "high", "medium", "low"]).optional(),
        blocked: z.string().nullable().optional(),
        next_move: z.string().optional(),
        last_decision: z.string().optional(),
        evidence_of_progress: z.string().optional(),
        open_questions: z.array(z.string()).optional(),
        related_entities: z.array(z.string()).optional(),
        aliases: z.array(z.string()).optional().describe("Alternate names/nicknames and folder slugs the user might type or work in (e.g. ['brain-os', 'brainos']). Read by context_resolve for entity matching; explicit mentions still outrank these."),
      }).describe("Fields to update"),
      context_hint: z.string().optional().describe("Pass the user's original message here. BrainOS will verify this message actually refers to entity_id before writing. If it detects the message is about a different project, it rejects the write and tells you which entity_id to use instead. Prevents cross-project contamination."),
    },
    { readOnlyHint: false, destructiveHint: false },
    async ({ entity_id, updates, context_hint }) => {
      const result = await updateEntity(entity_id, { ...updates, context_hint }, ctx);
      return { content: [{ type: "text" as const, text: JSON.stringify(entityUpdateReceipt(entity_id, result), null, 2) }] };
    }
  );

  server.tool(
    "decision_log",
    "Log a strategic decision so it persists across sessions. Every decision needs a reason, alternatives, and a proof action. Optionally capture the assumptions that make it true and the invalidate_if conditions that should reopen it — these turn a timestamped 'no' into a testable frame the system can reason about later.",
    {
      entity_id: z.string().describe("Entity this decision applies to"),
      decision: z.string().describe("What was decided"),
      type: z.enum(["product_direction", "architecture", "scope", "priority", "kill_park", "monetization", "brand"]).optional(),
      why: z.string().describe("The real reason"),
      alternatives: z.array(z.object({
        option: z.string(),
        rejected_because: z.string(),
      })).optional().describe("Options considered"),
      chosen_direction: z.string().optional(),
      assumptions: z.array(z.string()).optional().describe("The premises that make this decision true — e.g. ['users want human approval before sending', 'model reliability not yet sufficient for autonomous send']. If these still hold, the decision likely still holds."),
      invalidate_if: z.array(z.string()).optional().describe("Condition-based review triggers ('what would make this false') — e.g. ['users show sustained trust in autonomous drafts', 'target workflow shifts from external email to internal triage']. Distinct from review_date (a time trigger): decision_check matches proposed actions against these to flag the decision for review rather than enforcing it blindly."),
      proof_action: z.string().describe("One concrete, observable action that validates this decision — e.g. 'Run npm test and confirm all 41 tests pass'. Placeholders like 'Review in next session', 'TBD', or 'Revisit' are rejected."),
      review_date: z.string().describe("YYYY-MM-DD — when to revisit"),
      supersedes: z.array(z.string()).optional().describe("Decision IDs this new decision replaces (e.g. ['dec-007']). Only the IDs you explicitly pass will be marked superseded — there is no auto-deduction from type. Each target must belong to the same entity_id."),
      // Proof fields (verbatim, source, recorded_by) are set by the server, never taken from here.
      ...(localStore ? LOCAL_DECISION_SHAPE : {}),
    },
    { readOnlyHint: false, destructiveHint: false },
    async (args) => {
      const local = Object.keys(LOCAL_DECISION_SHAPE).filter((k) => (args as Record<string, unknown>)[k] !== undefined);
      if (local.length) {
        if (!localStore) throw new Error(`connector_write_rejected: ${local.join(", ")} ${local.length > 1 ? "are" : "is"} local-only.`);
        const result = await logDecisionLocal(args as unknown as HumanDecisionInput, ctx);
        return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
      }
      const result = await logDecision(args, ctx);
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "decision_check",
    "Check a proposed action against all active decisions. Returns 'clear', 'caution', or 'conflict', plus a `review_triggered` list. Call this BEFORE taking actions that might contradict prior decisions. If status is 'conflict', do NOT proceed without explicit user confirmation to revisit the decision. `review_triggered` is the opposite signal: the action matches an invalidate_if condition a decision named as a reason to reopen it — surface those decisions to the user for review rather than enforcing them. A decision can be both a conflict and a review trigger (the conflict it anticipated); when so, frame it as a decision review, not a blind violation.",
    {
      proposed_action: z.string().describe("What you're about to do — describe the action clearly"),
      entity_id: z.string().optional().describe(guardOn ? GUARD_TEXT.decision_check_entity : "Check against decisions for a specific entity. Omit to check all."),
      ...allProjectsInput,
    },
    { readOnlyHint: true },
    async (input) => {
      const { proposed_action, entity_id } = input;
      const g = await guardRead(ctx, input);
      // A folder link in doubt: never "clear".
      if (g.scope.kind === "blocked") {
        return asText({ status: "caution", conflicts: [], review_triggered: [], guidance: g.scope.notice, scope_unconfirmed: true, ...scopeField(g.scope) });
      }
      const projectOf = async () => new Map((await ctx.storage.getDecisions()).map((d) => [d.id, d.entity_id]));
      // all_projects in a linked folder: the linked project's check is the answer;
      // other projects' matches come back apart and never change status.
      if (g.scope.kind === "all" && g.scope.linked) {
        const linked = g.scope.linked;
        const linkedScope: ProjectScope = { kind: "linked", entityId: linked };
        const main = await checkDecision({ proposed_action, entity_id: linked, guard_narrowed: true }, scopedContext(ctx, linkedScope));
        const whole = await checkDecision({ proposed_action, audit_entity: linked }, ctx);
        const of = await projectOf();
        const mine = new Set(main.conflicts.map((c) => c.decision_id));
        const other_projects = whole.conflicts
          .filter((c) => !mine.has(c.decision_id) && of.get(c.decision_id) !== linked && of.get(c.decision_id) !== undefined)
          .map((c) => ({ decision_id: c.decision_id, entity_id: of.get(c.decision_id)!, decision: c.decision, reason: c.conflict_reason }));
        return asText({ ...main, ...(other_projects.length ? { other_projects } : {}) });
      }
      const result = await checkDecision({ proposed_action, entity_id: g.entityId ?? entity_id, ...(g.entityId ? { guard_narrowed: true } : {}) }, g.ctx);
      if (g.scope.kind === "all") {
        // Every row names its project.
        const of = await projectOf();
        const label = <T extends { decision_id: string }>(rows: T[] | undefined) => (rows ?? []).map((r) => ({ ...r, entity_id: of.get(r.decision_id) ?? null }));
        return asText({ ...result, conflicts: label(result.conflicts), review_triggered: label(result.review_triggered), ...scopeField(g.scope) });
      }
      if (g.scope.kind === "linked" && result.status === "clear" && result.conflicts.length === 0 && /^No active decisions to check against/.test(result.guidance)) {
        return asText({ ...result, guidance: LINKED_NO_DECISIONS, ...scopeField(g.scope) });
      }
      return asText({ ...result, ...scopeField(g.scope) });
    }
  );

  server.tool(
    "decision_refresh",
    "Refresh an existing decision's metadata: bump review_date forward, append evidence as the decision continues to hold, or change status (active/superseded/archived). Use INSTEAD of editing decisions.json directly. Does not mutate decision content — for content changes, log a new decision via decision_log.",
    {
      decision_id: z.string().describe("ID of the decision to refresh (e.g. 'dec-002')"),
      review_date: z.string().optional().describe("New review date YYYY-MM-DD"),
      add_evidence: z.string().optional().describe("Evidence note to append (e.g. 'shipped v1, onboarded first users'). Each call appends a dated entry, never overwrites."),
      status: z.enum(["active", "superseded", "archived"]).optional().describe("New status. Use 'superseded' only when a replacement decision exists — prefer logging the replacement via decision_log with its `supersedes` parameter instead. Transitioning away from 'superseded' automatically clears the dangling superseded_by pointer."),
    },
    { readOnlyHint: false, destructiveHint: false },
    async ({ decision_id, review_date, add_evidence, status }) => {
      const result = await refreshDecision({ decision_id, review_date, add_evidence, status }, ctx);
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "focus_get",
    "CALL THIS FIRST when the user asks what to focus on, what to work on, what their priorities are, or what matters most — before reading any code, files, or git history. BrainOS holds decisions, blockers, and momentum signals that cannot be inferred from the codebase. Returns prioritized recommendations based on urgency, momentum, leverage, staleness, and dependencies. `follow_through_alerts` surfaces active entities that stated a next_move but haven't logged any update in 7+ days — treat these as first-class accountability prompts, same tier as blockers. Pass entity_id to scope focus to a single project.",
    {
      entity_id: z.string().optional().describe("Scope focus to a single entity. When set, returns only that entity. Omit for global cross-project priorities." + (guardOn ? " In a folder linked to a project, a call without entity_id covers that project unless all_projects is true." : "")),
      ...allProjectsInput,
      constraints: z.string().optional().describe("Optional: 'only 2 hours', 'low energy', etc."),
      max_results: z.number().optional().describe("Max priorities to return (default 3)"),
      suppress_default_guidance: z
        .boolean()
        .optional()
        .describe(
          "Set true to omit the built-in 'Do not reorganize…' / 'Do not start new ideas…' lines from do_not_do. " +
          "Default false. Env override: BRAIN_FOCUS_OMIT_DEFAULT_GUIDANCE=1."
        ),
    },
    { readOnlyHint: true },
    async (input) => {
      const { entity_id, constraints, max_results, suppress_default_guidance } = input;
      const g = await guardRead(ctx, input);
      if (g.scope.kind === "blocked") {
        return asText({ scope: "unresolved", priorities: [], do_not_do: [], staleness_alerts: [], follow_through_alerts: [], unreviewed_decisions: [], review_debt: null, constraints_applied: constraints ?? null, scope_unconfirmed: true, ...scopeField(g.scope) });
      }
      const result = await getFocus(g.ctx, constraints, max_results, { suppress_default_guidance, entity_id: g.entityId ?? entity_id });
      return asText({ ...result, ...scopeField(g.scope) });
    }
  );

  server.tool(
    "pattern_detect",
    "Call this when the user asks about patterns, recurring blockers, what keeps coming up, theme convergence, or avoidance signals — instead of grepping git logs or reading files to find trends. Analyzes patterns across all tracked entities and returns detected signals with entity context.",
    {
      scope: z.string().optional().describe("'recent' for 7 days, 'deep' for full, or a specific theme"),
      ...projectRecordsInput,
      ...allProjectsInput,
    },
    { readOnlyHint: true },
    async (input) => {
      const g = await guardRead(ctx, input);
      if (g.scope.kind === "blocked") return asText({ detected: [], existing_patterns: [], summary: g.scope.notice, ...scopeField(g.scope) });
      const result = await detectPatterns(g.ctx, input.scope);
      return asText({ ...result, ...scopeField(g.scope) });
    }
  );

  server.tool(
    "memory_check",
    "Assess quality and reliability of current memory state. Flags stale data, contradictions, overdue decision reviews, unconfirmed patterns, fake-active entities, and noise. Returns signal classification (strong/weak/noise/dangerous) and recommended cleanup actions. Call this before acting on memory to know what to trust.",
    {
      entity_id: z.string().optional().describe("Check one entity, or omit for full memory audit"),
      ...allProjectsInput,
    },
    { readOnlyHint: true },
    async (input) => {
      const g = await guardRead(ctx, input);
      if (g.scope.kind === "blocked") {
        return asText({ signal_quality: { strong: [], weak: [], noise: [], dangerous: [] }, contradictions: [], overdue_reviews: [], stale_next_moves: [], recommended_cleanup: [], summary: g.scope.notice, ...scopeField(g.scope) });
      }
      const result = await checkMemory(g.ctx, g.entityId ?? input.entity_id);
      return asText({ ...result, ...scopeField(g.scope) });
    }
  );

  server.tool(
    "memory_commit",
    "End-of-session commit. Updates all touched entities, logs decisions, records patterns. Call before ending any work session.",
    {
      session_summary: z.string().describe("Brief summary of what happened"),
      entities_touched: z.array(z.string()).describe("Entity IDs worked on"),
      decisions_made: z.array(z.object({
        entity_id: z.string(),
        decision: z.string(),
        why: z.string(),
      })).optional(),
      patterns_noticed: z.array(z.string()).optional(),
      momentum_changes: z.array(z.object({
        entity_id: z.string(),
        direction: z.enum(["up", "same", "down", "stalled"]),
      })).optional(),
    },
    { readOnlyHint: false, destructiveHint: true },
    async (args) => {
      const result = await commitMemory(args, ctx);
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    }
  );

  if (!opts?.skipTools?.includes("semantic_recall")) {
    server.tool(
      "semantic_recall",
      "Call this when the user asks what changed last session, what happened recently, or needs to find a decision/entity by description rather than exact name. Searches memory by meaning using semantic similarity. Use BEFORE reading git log or commit history for session-level context questions.",
      {
        query: z.string().describe("Natural language query — e.g. 'that decision about pricing' or 'projects related to memory systems'"),
        source_kind: z.enum(["entity", "decision", "pattern", "session"]).optional().describe("Filter by type. Omit to search everything."),
        max_results: z.number().optional().describe("Max results to return (default 5)"),
        entity_id: z.string().optional().describe("Project to search. Without an embeddings key, decisions of this project are matched by keyword; without it, nothing is searched." + (guardOn ? " In a folder linked to a project, a search without it covers that project unless all_projects is true." : "")),
        ...allProjectsInput,
      },
      { readOnlyHint: true },
      async (input) => {
        const { query, source_kind, max_results } = input;
        const g = await guardRead(ctx, input);
        if (g.scope.kind === "blocked") return asText({ query, results: [], count: 0, ...scopeField(g.scope) });
        const providerInfo = await getProviderInfo();
        // Named or linked: the project's source ids, applied before the cut.
        const allow = g.entityId ? await scopedSemanticAllowList(g.ctx, g.entityId) : undefined;
        const result = { ...(await recallByMeaning(query, source_kind, max_results, { entityId: g.entityId ?? input.entity_id, ctx: g.ctx, ...(allow ? { allow } : {}) })), ...scopeField(g.scope) };
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({ ...result, provider: providerInfo.provider }, null, 2),
          }],
        };
      }
    );
  }

  server.tool(
    "audit_log",
    "Read the audit trail of all memory mutations. Use this — not semantic_recall — for recency questions: 'what's the latest update?', 'what changed recently?', 'what was the last thing written?', 'show me the most recent entry.' Pass last_n=1 for the single most recent mutation. semantic_recall is for topic-based search; audit_log is for time-ordered history, integrity checks, and debugging unexpected state.",
    {
      entity_id: z.string().optional().describe("Filter by entity ID"),
      tool: z.string().optional().describe("Filter by tool name (entity_update, decision_log, memory_commit, plan_update)"),
      last_n: z.number().optional().describe("Number of recent entries to return (default 20)"),
      ...allProjectsInput,
    },
    { readOnlyHint: true },
    async (input) => {
      const { entity_id, tool, last_n } = input;
      const g = await guardRead(ctx, input);
      if (g.scope.kind === "blocked") return asText({ entries: [], total: 0, showing: 0, malformed_lines: 0, ...scopeField(g.scope) });
      const result = await readAuditLog(g.ctx, { entity_id, tool, last_n });
      return asText({ ...result, ...scopeField(g.scope) });
    }
  );

  server.tool(
    "wrap_check",
    "Check how much state-changing work has accumulated since the last wrap. Read-only — never mutates. Call this when the user signals they are wrapping up or ending a session, or periodically during a long session, to decide whether to proactively offer a /wrap before context is lost to compaction or session end. Returns unwrapped_count, the projects touched, and recommend_wrap. When recommend_wrap is true, offer to wrap; do not auto-wrap silently from this tool.",
    {
      session_id: z.string().optional().describe("Scope the check to one session's activity. Omit to check the whole audit tail."),
      threshold: z.number().optional().describe("Unwrapped-mutation count at/above which a wrap is recommended. Default 5."),
      ...allProjectsInput,
    },
    { readOnlyHint: true },
    async (input) => {
      const { session_id, threshold } = input;
      const g = await guardRead(ctx, input);
      if (g.scope.kind === "blocked") {
        return asText({ unwrapped_count: 0, since: "session-start", last_wrap_at: null, by_tool: {}, entities_touched: [], recommend_wrap: false, reason: g.scope.notice, malformed_lines: 0, ...scopeField(g.scope) });
      }
      const result = await checkWrapStatus(g.ctx, { session_id, threshold });
      return asText({ ...result, ...scopeField(g.scope) });
    }
  );

  // Automatic wrap: local sessions
  // only. A connector (ctx.source set) or a non-file store never gets these.
  if (localStore) {
    server.tool(
      "wrap_prepare",
      "Starts an automatic wrap of one project for this session (local only). Returns a prepare_id for wrap_auto, valid 24 hours. A session that was already wrapped with no new activity since returns already_wrapped (with the original receipt) or already_undone, and nothing new is prepared. With autoWrap: false in .brain/config.json it returns off.",
      {
        entity_id: z.string().describe("Project being wrapped."),
        session_id: z.string().min(1).max(200).describe("Host session id."),
      },
      { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      async ({ entity_id, session_id }) => {
        assertSafeId(entity_id, "entity_id");
        const result = await wrapPrepare(entity_id, session_id);
        return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
      }
    );

    // Decisions keep their rejected options (up to 200 decisions, 8 options each); plan moves, patterns and technical changes are held too.
    const alt = z.object({ option: z.string().max(200), rejected_because: z.string().max(300) }).strict();
    const pendingReview = z.object({
      status: z.string().max(500).optional(),
      mode: z.enum(["active", "parked", "incubating", "archived"]).optional(),
      mode_reason: z.string().max(500).optional(),
      blocked: z.string().max(500).nullable().optional(),
      decisions: z.array(z.object({
        decision: z.string().max(500), why: z.string().max(1000),
        alternatives: z.array(alt).max(8).optional(),
        origin: z.string().max(80).optional(),
        said_at: z.string().max(40).optional(),
        confidence: z.enum(["stated", "inferred"]).optional(),
      }).strict()).max(200).optional(),
      resolve_candidates: z.array(z.string().max(300)).max(40).optional(),
      plan_moves: z.array(z.object({ step_id: z.string().max(40), to: z.enum(["pending", "in_progress", "done", "skipped"]), why: z.string().max(300) }).strict()).max(20).optional(),
      patterns: z.array(z.object({ text: z.string().max(300), evidence: z.string().max(300) }).strict()).max(10).optional(),
      technical_changes: z.array(z.object({ section: z.string().max(60), fact: z.string().max(300), verified_by: z.string().max(200) }).strict()).max(20).optional(),
    }).strict();
    server.registerTool(
      "wrap_auto",
      {
        description: "Saves an automatic wrap prepared by wrap_prepare (local only): next_move, evidence_of_progress (appended), new open items and commitments (add only) and a session story are saved at once as one undoable batch. Status, mode, blocked, decisions (with rejected options), items to mark done, plan moves, patterns and technical changes are held in pending_review for the user's yes (staged_answer) and are not applied; they are kept until answered. A decision the user stated goes to decision_log with origin \"human\", not here. An unknown field rejects the whole call. Returns status applied with batch_id and a receipt ('BrainOS saved N things · Undo' plus the saved lines), or nothing_to_save, stale, expired, undone, payload_mismatch or off. The same prepare_id with the same payload returns the original receipt.",
        inputSchema: z.object({
          prepare_id: z.string().max(64).describe("From wrap_prepare."),
          entity_id: z.string().describe("Project being wrapped (as prepared)."),
          session_id: z.string().min(1).max(200).describe("Host session id (as prepared)."),
          trigger: z.enum(["precompact", "sessionend", "manual-no-review"]).describe("What started the wrap."),
          session_summary: z.string().max(500).optional().describe("Older short form of session_story."),
          session_story: z.string().max(1200).optional().describe("What happened this session and why, saved as a session record (never as status)."),
          next_move: z.string().max(300).optional().describe("The next concrete step."),
          evidence_of_progress: z.string().max(500).optional().describe("What moved this session; appended to the project's progress."),
          add_questions: z.array(z.string().max(300)).max(40).optional().describe("New open items, one short line each, added to the project's open items; existing items are kept."),
          commitments: z.array(z.object({ text: z.string().max(300), tag: z.string().max(80).optional(), due: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }).strict()).max(40).optional().describe("Promises to people and dated commitments (\"measure this in 30 days\" → due date), saved as open items, each a plain sentence with its due date; a tag is accepted and not added to the text."),
          pending_review: pendingReview.optional().describe("Held for the user's yes, not applied: status, mode, mode_reason, blocked, decisions (with alternatives), resolve_candidates (open items' exact text), plan_moves, patterns, technical_changes."),
        }).strict(),
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      },
      async (input) => {
        assertSafeId(input.entity_id, "entity_id");
        const result = await applyRoutineWrap(input as RoutineWrapInput);
        return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
      }
    );

    server.tool(
      "wrap_close",
      "Records that this session's work for one project was saved through the reviewed wrap (local only). Content-free: stores the project id, the session id and the time. Returns closed, or already_closed with the time moved to now. A recorded save means the next session does not show this one as ended without a save, and this session's local message copies are removed.",
      {
        entity_id: z.string().describe("Project that was wrapped."),
        session_id: z.string().min(1).max(200).describe("Host session id (from the BrainOS start record), or \"unknown\"."),
      },
      { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      async ({ entity_id, session_id }) => {
        assertSafeId(entity_id, "entity_id");
        const result = await wrapClose(entity_id, session_id);
        return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
      }
    );

    server.tool(
      "wrap_undo",
      "Undoes one automatic wrap by batch_id (local only), all or nothing: the project's saved fields go back to how they were and the batch's session records are marked undone. Items the wrap held for the user's yes keep waiting. Refused, with nothing changed, when any of those fields was edited since; the result names what changed. Available for 30 days.",
      { batch_id: z.string().max(64).describe("The batch_id from wrap_auto, or from staged_answer or a recorded decision (sb-…).") },
      { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      async ({ batch_id }) => {
        // a held-item answer or a recorded decision: undone, and the item waits again
        const result = batch_id.startsWith("sb-") ? await undoStagedAnswer(batch_id, ctx) : await wrapUndo(batch_id);
        return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
      }
    );

    // ── Held items, answered in any local tool ──────────────
    server.tool(
      "staged_answer",
      "Answers one item BrainOS is holding for the user's decision (local only): \"yes\" records it through the normal path (a decision with its rejected options, a status, mode or blocker, items marked done, a plan move, a pattern or a technical note), \"no\" declines it, \"edit\" records the user's corrected text. Called only after the user answers. Returns a receipt and a batch_id; wrap_undo with that batch_id undoes the answer for 30 days and the item waits again.",
      {
        item_id: z.string().regex(/^st-[0-9a-f]{24}$/).describe("The held item's id (the \"staged\" line of the BrainOS record)."),
        answer: z.enum(["yes", "no", "edit"]).describe("The user's answer."),
        text: z.string().max(1200).optional().describe("With \"edit\": the user's corrected text."),
      },
      { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      async (input) => {
        const result = await answerStaged(input, ctx);
        return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
      }
    );

    server.tool(
      "wrap_skip_unread",
      "Closes every session of one project that BrainOS has not been able to read yet (local only), with nothing saved from them: the start record stops listing them. Text written in those sessions afterwards is still read. Returns how many were closed.",
      { entity_id: z.string().describe("Project.") },
      { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      async ({ entity_id }) => {
        assertSafeId(entity_id, "entity_id");
        const { skipUnread } = await import("./extract.js");
        const n = await skipUnread(getBrainDir(), entity_id);
        return { content: [{ type: "text" as const, text: JSON.stringify({ entity_id, closed: n }, null, 2) }] };
      }
    );

    server.tool(
      "staged_list",
      "Lists every item BrainOS is holding for the user's decision in one project (local only): id, kind, text, why, rejected options, who said it and why it is held. Read-only. Items are kept until answered.",
      { entity_id: z.string().describe("Project.") },
      { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      async ({ entity_id }) => {
        assertSafeId(entity_id, "entity_id");
        // Scope guard: a named read (the caller names the project, as plan_read);
        // the answer carries the read scope like every guarded read.
        const g = await guardRead(ctx, { entity_id });
        const items = pendingItems(entity_id).map((x) => ({ id: x.id, kind: x.kind, text: x.text, ...(x.why ? { why: x.why } : {}), ...(x.alternatives?.length ? { alternatives: x.alternatives } : {}), origin: x.origin, ...(x.reason ? { held_because: x.reason } : {}), said_at: x.said_at ?? null }));
        return { content: [{ type: "text" as const, text: JSON.stringify({ entity_id, count: items.length, items, ...scopeField(g.scope) }, null, 2) }] };
      }
    );
  }

  // ──────────────────────────────────────────────
  // PLAN — ordered work continuity
  // ──────────────────────────────────────────────

  server.tool(
    "plan_set",
    "Set an ordered plan for an entity. Replaces any existing plan. Step 1 becomes the active next_move. Use when committing to a sequence of work — not for brainstorming. Each step should be a concrete, completable action.",
    {
      entity_id: z.string().describe("Entity to set the plan for"),
      steps: z.array(z.string()).min(1).describe("Ordered list of concrete steps. First step becomes active immediately."),
    },
    { readOnlyHint: false, destructiveHint: true },
    async ({ entity_id, steps }) => {
      const result = await setPlan({ entity_id, steps }, ctx);
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "plan_advance",
    "Complete or skip the current plan step. Requires evidence (for complete) or reason (for skip). Automatically promotes the next pending step to active and updates next_move. Enforces continuity — you cannot skip without explaining why.",
    {
      entity_id: z.string().describe("Entity whose plan to advance"),
      step_id: z.string().describe("Step ID to complete or skip (e.g. 'step-001')"),
      action: z.enum(["complete", "skip"]).describe("Complete (with evidence) or skip (with reason)"),
      evidence: z.string().optional().describe("Required for complete — what proved this step is done"),
      reason: z.string().optional().describe("Required for skip — why this step is being skipped"),
    },
    { readOnlyHint: false, destructiveHint: false },
    async ({ entity_id, step_id, action, evidence, reason }) => {
      const result = await advancePlan({ entity_id, step_id, action, evidence, reason }, ctx);
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "plan_add",
    "Add steps to an existing plan. Use when new work is discovered mid-plan. Steps can be added at the end or immediately after the current active step.",
    {
      entity_id: z.string().describe("Entity to add steps to"),
      steps: z.array(z.string()).min(1).describe("Steps to add"),
      position: z.enum(["end", "after_current"]).optional().describe("Where to insert: 'end' (default) or 'after_current'"),
    },
    { readOnlyHint: false, destructiveHint: false },
    async ({ entity_id, steps, position }) => {
      const result = await addPlanSteps({ entity_id, steps, position }, ctx);
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "plan_read",
    "Read the current plan for an entity. Shows all steps, their status, the active step, and overall progress.",
    {
      entity_id: z.string().describe("Entity to read the plan for"),
    },
    { readOnlyHint: true },
    async ({ entity_id }) => {
      const result = await readPlan(entity_id, ctx);
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "project_evidence_scan",
    "Read-only scan of a repo's native operating state (STATE.md, FLAGS*, HANDOFF*, ROADMAP.md, PLAN*.md, TODO.md, AGENTS.md + recent git activity / dirty files). Returns evidence — human gates, blockers, next moves, do-not-touch, safe parallel work — surfaced as exact lines. Call AFTER context_resolve and BEFORE building a focus answer. Mutates nothing and does no inference: it returns ALL candidate signals; deciding the focus is the agent's job. This is NOT context_resolve — do not use it to pick which project you're in. TRUST: root_path must be a folder you trust (your own project, or a repository you cloned). Git runs inside it and reads that folder's own Git config; known ways for such a config to run a program are blocked, but that list is not guaranteed complete. Do not scan a folder that was unpacked from an archive or shared by someone you do not trust.",
    {
      root_path: z.string().describe("Absolute path to the repo/project root to scan. Must be a folder you trust: Git runs there and reads that folder's own Git config."),
      entity_id: z.string().optional().describe("Optional BrainOS entity this repo maps to (echoed back; does not affect the scan)."),
    },
    { readOnlyHint: true },
    async ({ root_path, entity_id }) => {
      const result = scanProjectEvidence({ root_path, entity_id });
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "operational_state_check",
    "Read-only Verified Operational State checker. Independently derives an allowlisted set of live repository facts (package name/version and Git branch/HEAD), compares them with optional claimed and desired state, and reports verified/drift/stale/conflict/unavailable results with evidence pointers. Decision context remains visibly separate human judgment. Ephemeral: writes no BrainOS, repository, issue, memory, decision, plan, evidence, version, or audit record. TRUST: root_path must be a folder you trust (your own project, or a repository you cloned). Git runs inside it and reads that folder's own Git config; known ways for such a config to run a program are blocked, but that list is not guaranteed complete.",
    {
      root_path: z.string().describe("Absolute path to the repository root. Must be a folder you trust: Git runs there and reads that folder's own Git config. Only package.json name/version and fixed read-only Git metadata commands are observed."),
      claims: z.array(z.object({
        key: z.enum(OPERATIONAL_STATE_KEYS),
        value: z.string().max(512),
        observed_at: z.string().optional().describe("ISO timestamp for the claim. Required when freshness_ttl_seconds is provided."),
        freshness_ttl_seconds: z.number().positive().optional(),
        evidence: z.string().max(500).optional().describe("Caller-supplied claim provenance. It is displayed as claim context, never treated as observed evidence."),
      })).max(12).optional(),
      desired_state: z.array(z.object({
        key: z.enum(OPERATIONAL_STATE_KEYS),
        value: z.string().max(512),
        why: z.string().max(500).optional(),
      })).max(12).optional(),
      decision_context: z.array(z.object({
        id: z.string().max(120).optional(),
        summary: z.string().max(500),
      })).max(12).optional().describe("Optional decisions to show beside the check. They remain human judgment and are never verified as facts."),
    },
    { readOnlyHint: true },
    async (input) => {
      const result = checkOperationalState(input);
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "decision_review",
    "Call this before making new decisions, at session end, or when the user asks if a decision is still valid or what's overdue. Review-debt inbox: buckets overdue decisions into still_true / changed / archive / needs_evidence with a recommended action for each. READ-ONLY — proposes and cites reasons but mutates nothing; confirm, then apply via decision_refresh / decision_log. Auto-detects duplicate stubs. When root_path is provided, matches each decision's invalidate_if conditions against repo scan output. TRUST: root_path, when given, must be a folder you trust (your own project, or a repository you cloned). Git runs inside it and reads that folder's own Git config; known ways for such a config to run a program are blocked, but that list is not guaranteed complete.",
    {
      entity_id: z.string().optional().describe("Scope to one entity. Omit to review all entities' overdue decisions."),
      limit: z.number().optional().describe("Max decisions to surface (default 5)."),
      include_parked: z.boolean().optional().describe("Include decisions on parked/archived entities (default false)."),
      root_path: z.string().optional().describe("Absolute path to a project repo. When provided, runs project_evidence_scan and matches invalidate_if conditions against git log and state files. Matched decisions are moved to the 'changed' bucket with the triggering evidence cited. Must be a folder you trust: Git runs there and reads that folder's own Git config."),
      ...allProjectsInput,
    },
    { readOnlyHint: true },
    async (input) => {
      const { entity_id, limit, include_parked, root_path } = input;
      const g = await guardRead(ctx, input);
      // Overdue decisions outside a narrowed review: a number only.
      let outside: number | undefined;
      if (g.scope.kind === "linked" || g.scope.kind === "blocked") {
        const day = new Date().toISOString().slice(0, 10);
        const mine = g.scope.kind === "linked" ? g.scope.entityId : null;
        outside = (await ctx.storage.getDecisions()).filter((d) => d.status === "active" && d.review_date <= day && d.entity_id !== mine).length;
      }
      if (g.scope.kind === "blocked") {
        return asText({ entity_id: null, overdue_count: 0, shown_count: 0, groups: { still_true: [], changed: [], archive: [], needs_evidence: [] }, notes: [g.scope.notice], outside_scope_count: outside, ...scopeField(g.scope) });
      }
      const result = await reviewDecisions({ entity_id: g.entityId ?? entity_id, limit, include_parked, root_path }, g.ctx);
      return asText({ ...result, ...(outside !== undefined ? { outside_scope_count: outside } : {}), ...scopeField(g.scope) });
    }
  );

  // ──────────────────────────────────────────────
  // GUARDIAN — risk_assess + action_guard
  // ──────────────────────────────────────────────

  server.tool(
    "risk_assess",
    "Assess the risk of a proposed action before executing it. Matches the action against a fixed list of risk rules: private→public boundary crossings, destructive operations (deleting files, branches, rows or resources; discarding changes), release/publish actions, external communication, and security-sensitive file access. Call this BEFORE any action in the trigger set: publish, push, force-push, git tag, deploy, delete or overwrite files or data, external API writes, roadmap/private state movement. Returns risk_level (low/medium/high/critical, or not_assessed), boundary_crossed, reversibility, and risk_reasons. risk_level 'not_assessed' means no rule matched: it is NOT a safety verdict, so do not treat it as approval. Pass the result to action_guard to get a policy decision (allow/ask/block/not_assessed).",
    {
      proposed_action: z.string().describe("The action about to be taken — describe it clearly, e.g. 'npm publish brain-os@0.9.0' or 'write ROADMAP.md to public repo'."),
      entity_id: z.string().optional().describe("BrainOS entity this action is associated with."),
      diff: z.string().optional().describe("Git diff or content diff of the proposed change."),
      files_touched: z.array(z.string()).optional().describe("File paths the action will read or write."),
      target_visibility: z.enum(["public", "private", "unknown"]).optional().describe("Whether the target destination is public-facing. Pass 'public' when writing to a public repo or publishing to a registry."),
      git_status: z.string().optional().describe("Output of git status, if relevant."),
      package_info: z.object({
        name: z.string(),
        version: z.string(),
        registry: z.string().optional(),
      }).optional().describe("package.json metadata for release actions."),
    },
    { readOnlyHint: true },
    async (input) => {
      // The audit line is filed under the folder's project when none is named.
      const result = await assessRisk({ ...input, entity_id: input.entity_id ?? scopeProject(await effectiveScope(ctx, {})) });
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "action_guard",
    "Apply the BrainOS policy table to a risk assessment. Takes the output of risk_assess plus the concrete action type and returns a policy decision: allow (proceed), ask (stop and get explicit user confirmation), block (do not proceed), or not_assessed (no rule covered the action: BrainOS has no opinion, which is not approval; fall back to your own judgment and your host's confirmation rules). Pure TypeScript — no LLM call. Policies in order: private_to_public → block; critical risk → block; force-push → ask; npm publish → ask; security boundary → ask; irreversible → ask; high risk → ask; hard-to-reverse external → ask; medium + requires_confirmation → ask; not assessed → not_assessed; else → allow. Always audit what was decided and why.",
    {
      assessment: z.object({
        risk_level: z.enum(["low", "medium", "high", "critical", "not_assessed"]),
        boundary_crossed: z.enum(["none", "private_to_public", "local_to_external", "destructive", "release", "security"]),
        reversibility: z.enum(["reversible", "hard_to_reverse", "irreversible", "unknown"]),
        requires_confirmation: z.boolean(),
        risk_reasons: z.array(z.string()),
        pre_filter_skipped: z.boolean(),
      }).describe("The full output of risk_assess."),
      action_type: z.string().describe("The concrete action being guarded, e.g. 'npm publish', 'git push origin main', 'force push', 'write ROADMAP.md'."),
      entity_id: z.string().optional().describe("BrainOS entity this action is associated with."),
    },
    { readOnlyHint: true },
    async ({ assessment, action_type, entity_id }) => {
      const result = await guardAction({ assessment, action_type, entity_id: entity_id ?? scopeProject(await effectiveScope(ctx, {})) });
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    }
  );

  // ──────────────────────────────────────────────
  // PROMPTS — guided workflows via prompts/list
  // ──────────────────────────────────────────────

  if (!opts?.skipPrompts) {
    registerPrompts(server);
  }
}
