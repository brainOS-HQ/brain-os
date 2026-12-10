// Local-only tools (stdio): they read the folder links in ~/.config/brain-os,
// so they are never part of registerTools.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { listFileRoots, getBrainDir } from "./utils/file-store.js";
import { createSessionResolver, type SessionResolverDeps } from "./utils/session-project.js";
import { isRouted } from "./utils/routed.js";
import { offerUpdateLine, markUpdateShown, type UpdateOptions } from "./utils/update-check.js";
import { RootsListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import type { StorageAdapter, ToolContext } from "./storage/adapter.js";

/**
 * The session's project for this server (strict project scope guard): the
 * client's roots (asked on the first guarded call and again after
 * roots/list_changed; per call with a limit for clients that don't announce
 * changes), else the working folder. Never a tool input or an env value.
 */
export function sessionProjectFor(server: McpServer, adapter: StorageAdapter, over: Partial<SessionResolverDeps> = {}): NonNullable<ToolContext["sessionProject"]> {
  const low = server.server;
  const resolver = createSessionResolver({
    // A failed request throws: the resolver treats it like no answer (last
    // known roots, else roots_unavailable), never the working folder. An empty
    // list or no file:// roots means the working folder.
    roots: async () => {
      const r = await low.listRoots();
      return (r.roots ?? []).filter((x) => x.uri.startsWith("file://")).map((x) => fileURLToPath(x.uri));
    },
    rootsCapability: () => {
      const caps = low.getClientCapabilities();
      if (!caps?.roots) return "none";
      return caps.roots.listChanged ? "roots_list_changed" : "roots";
    },
    servedStore: () => { try { return getBrainDir(); } catch { return null; } },
    projectExists: async (id) => { try { return (await adapter.getEntity(id)) !== null; } catch { return false; } },
    routed: isRouted(),
    ...over,
  });
  try {
    low.setNotificationHandler(RootsListChangedNotificationSchema, () => { resolver.rootsChanged(); });
  } catch { /* per-call roots only */ }
  return () => resolver.get();
}
import { bootstrap, toolPathLines, updateLineDelivered } from "./utils/start-pack.js";
import { recoveryForFolder } from "./hooks.js";
import { rulesBlockFor } from "./utils/start-pack.js";
import { RESOLVE_NOTICE } from "./utils/workspace-map.js";
import { LOCAL_RULES_BUDGET } from "./utils/standing-rules.js";
import { stageRule, readRules, storeDir } from "./tools/standing-rules-tools.js";
import { createLocalJsonAdapter } from "./storage/local-json.js";
import { guardRead, scopeField } from "./tools/project-scope.js";
import { ALL_PROJECTS_DESCRIPTION } from "./server.js";

// ── Standing rules tool text ──
export const RULE_SET_DESCRIPTION =
  "Proposes a standing rule (local only): marks an active decision's one-line rule for the person to confirm, or proposes to stop using it. It never sets a rule; the person confirms each proposal with `npx brain-os rules` in a terminal. Returns staged (with the proposal id) or refused (with the reason).";
export const RULES_READ_LOCAL_DESCRIPTION =
  "Returns the person's standing rules (local only): each delivered rule's id, scope, date and line, with counts of rules not delivered, rules that stopped applying and proposals waiting for the person's yes. With an id, that decision in full: text, reason, alternatives, status, replacement and whether it is delivered. Read-only.";
export const SESSION_BOOTSTRAP_RULES_CLAUSE =
  " The record ends with the person's standing rules (up to 1,200 more bytes when max_bytes is not given); in a folder that is not linked, the one line is followed by the rules that apply everywhere.";

const HERE = dirname(fileURLToPath(import.meta.url));
export const START_MARKERS = ["<!-- start-report:begin -->", "<!-- start-report:end -->"] as const;

/** The start report's steps, format and rules: one source, the shipped start command. */
export function startReportInstructions(file = join(HERE, "..", "templates", "commands", "start.md")): string | null {
  try {
    const s = readFileSync(file, "utf8");
    const a = s.indexOf(START_MARKERS[0]);
    const b = s.indexOf(START_MARKERS[1]);
    return a >= 0 && b > a ? s.slice(a + START_MARKERS[0].length, b).trim() : null;
  } catch { return null; }
}

const real = (p: string): string | null => { try { return realpathSync.native(p); } catch { return null; } };
/** True when `p` is `root` or inside it, by real path. */
function inside(p: string, root: string): boolean {
  const a = real(p);
  const b = real(root);
  if (!a || !b) return false;
  const rel = relative(b, a);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Hooked tools write the asking session as "current"; other clients never do. */
export function callerHooked(name: string | undefined | null): boolean | null {
  if (!name) return null;
  return /claude[-_ ]?code|codex|cursor/i.test(name);
}

export function registerLocalTools(server: McpServer, opts: { roots?: () => Promise<string[] | null>; sessionProject?: ToolContext["sessionProject"]; updateCheck?: UpdateOptions } = {}): void {
  const roots = opts.roots ?? listFileRoots;
  server.tool(
    "session_bootstrap",
    "Returns the BrainOS start record for the folder this session works in: the project's next step, blockers, recent decisions and unfinished items, the repo compared with the record, and up to 5 short lines for the user. With report \"start\", returns the record (with the last session, and any session that ended without a final save) followed by the steps, format and rules of the start report, and no lines for the user. Changes no project data. Returns one line instead when the folder is not linked or the link cannot be confirmed." + SESSION_BOOTSTRAP_RULES_CLAUSE,
    {
      cwd: z.string().max(4096).optional().describe("Absolute path of the folder the session works in. Defaults to the first workspace folder the client reports, else the server's working folder."),
      max_bytes: z.number().int().min(1200).max(9000).optional().describe("Size limit of the record in bytes (default 2400)."),
      report: z.enum(["start"]).optional().describe("\"start\": the record for the start report, followed by its steps, format and rules."),
    },
    // Not read-only: on the day a newer BrainOS is announced, it records in the
    // user's config folder that the line was shown (so a second call that day
    // answers without it). It changes no project data.
    { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    async (input) => {
      const reported = await roots();
      const cwd = input.cwd ?? reported?.[0] ?? process.cwd();
      // Kept messages only for this session's own folders: a
      // path chosen by the model gets the record, never another project's words.
      const own = (reported && reported.length ? reported : [process.cwd()]).some((r) => inside(cwd, r));
      const recovery = own ? recoveryForFolder(cwd) ?? undefined : undefined;
      let client: string | undefined;
      try { client = (server as unknown as { server?: { getClientVersion?: () => { name?: string } | undefined } }).server?.getClientVersion?.()?.name; } catch { client = undefined; }
      const start = input.report === "start";
      // a newer BrainOS: one line, at most once a day across the start note and
      // this tool; read from the cache only (the server refreshes it in the
      // background), and counted as shown only once it is in the answer
      const updateOpts = { ...opts.updateCheck, routed: isRouted() };
      const update = offerUpdateLine(updateOpts);
      const r = bootstrap(cwd, {
        ...(update ? { updateVisible: update } : {}),
        maxBytes: input.max_bytes,
        route: start ? "none" : "B",
        recovery,
        live: { now: new Date(), callerHooked: callerHooked(client) },
        lastSessionLine: start,
      });
      if (r.status === "notice") {
        // Unlinked folder: the one line, then the rules that
        // apply everywhere from this server's own store. Read-only.
        // Only for a folder that is not linked (or an unlinked worktree), never
        // for a linked folder whose link or store failed; within max_bytes
        // when given.
        let tail = "";
        const head = update ? `${r.context}\n${update}` : r.context;
        if (update) markUpdateShown(updateOpts);
        if (r.context === RESOLVE_NOTICE.unlinked || r.context === RESOLVE_NOTICE.worktree_unlinked) {
          const cap = input.max_bytes ?? Infinity;
          const budget = Math.min(LOCAL_RULES_BUDGET, cap - Buffer.byteLength(head, "utf8") - 1);
          try { tail = budget > 0 ? rulesBlockFor(storeDir(), null, budget).text : ""; } catch { tail = ""; }
        }
        return { content: [{ type: "text" as const, text: tail ? `${head}\n${tail}` : head }] };
      }
      if (update && updateLineDelivered(r, update)) markUpdateShown(updateOpts);
      // in a hooked tool: say when no hook ran in this window, and the tool's "not yet" (data lines after the record)
      const extra = toolPathLines(cwd, client, new Date());
      const context = extra.length ? `${r.context}\n${extra.join("\n")}` : r.context;
      if (!start) return { content: [{ type: "text" as const, text: context }] };
      const how = startReportInstructions();
      // Plain text: the record exactly as rendered, then the report's own text.
      return { content: [{ type: "text" as const, text: how ? `${context}\n\n${how}` : context }] };
    }
  );
  // ── Standing rules ──────────
  // rule_set stages; only the person's typed yes in `brain-os rules` sets a
  // rule. rules_read is read-only. The npm package has no connectors.
  // The scope guard's session project (the same one registerTools got) reaches rules_read.
  const ctx: ToolContext = { storage: createLocalJsonAdapter(), ...(opts.sessionProject ? { sessionProject: opts.sessionProject } : {}) };
  const optBool = () => z.boolean().optional();
  server.tool(
      "rule_set",
      RULE_SET_DESCRIPTION,
      {
        decision_id: z.string().max(100).describe("The active decision the rule belongs to."),
        line: z.string().max(400).optional().describe("The one-line rule, in the person's words (at most 160 characters)."),
        scope: z.enum(["everywhere", "project"]).optional().describe("everywhere: every project; project (default): this decision's project and its children."),
        remove: z.boolean().optional().describe("True proposes to stop using this decision as a rule."),
      },
      { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      async (input) => ({ content: [{ type: "text" as const, text: JSON.stringify(await stageRule(input, ctx), null, 2) }] }),
    );
  server.tool(
      "rules_read",
      RULES_READ_LOCAL_DESCRIPTION,
      {
        id: z.string().max(100).optional().describe("A decision id for its full detail."),
        ...(ctx.sessionProject ? { all_projects: optBool().describe(ALL_PROJECTS_DESCRIPTION) } : {}) as { all_projects: ReturnType<typeof optBool> },
      },
      { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      async (input) => {
        // Scope guard: the list and a decision by id follow the folder's project
        // (its rules, its parent's and the everywhere rules); all_projects reads all.
        const { all_projects, ...rest } = input;
        const g = await guardRead(ctx, { all_projects });
        // A folder link in doubt: no list and no decision by id.
        if (g.scope.kind === "blocked") {
          return { content: [{ type: "text" as const, text: JSON.stringify(rest.id ? { found: false, ...scopeField(g.scope) } : { rules: [], not_delivered: 0, ended_without_review: 0, waiting_for_you: 0, ended: [], not_delivered_ids: [], ...scopeField(g.scope) }, null, 2) }] };
        }
        const result = await readRules(rest, ctx, g.scope.kind === "linked" ? { entityId: g.scope.entityId } : {});
        return { content: [{ type: "text" as const, text: JSON.stringify({ ...result, ...(rest.id ? {} : scopeField(g.scope)) }, null, 2) }] };
      },
    );
}
