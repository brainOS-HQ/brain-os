import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { registerTools } from "./server.js";
import { registerMcpServer, initBrainDir, listFileRoots, findExistingBrainDir, setBrainDir } from "./utils/file-store.js";
import { setupBrain } from "./tools/brain-setup.js";
import { createRequire } from "node:module";
import { refreshUpdateCache, newerCached, UPDATE_LINE } from "./utils/update-check.js";
import { isRouted, enforceRouted } from "./utils/routed.js";
import { registerLocalTools, sessionProjectFor } from "./local-tools.js";
import { createLocalJsonAdapter } from "./storage/local-json.js";
import { UsageCounter, installUsageWrapper } from "./utils/usage.js";

// The one version source is package.json (setup reads it too), so the server's
// serverInfo and the update check can't drift from what was installed.
const CURRENT_VERSION: string = (createRequire(import.meta.url)("../package.json") as { version: string }).version;


// Started through the portable MCP entry: serve only the routed store, and
// only for a folder linked to it.
if (isRouted()) enforceRouted([process.cwd()]);

const server = new McpServer({
  name: "brain-os",
  version: CURRENT_VERSION,
});

// Usage counting (src/utils/usage.ts): wraps every tool registered below, so
// each new UTC day of use sends one message after the result is returned.
const usage = new UsageCounter();
installUsageWrapper(server, usage);

// Strict project scope guard: reads in a linked folder cover that
// folder's project unless another project is named or all are asked for.
const adapter = createLocalJsonAdapter();
// One session project for both tool sets (rules_read is guarded too).
const sessionProject = sessionProjectFor(server, adapter);
registerTools(server, adapter, { sessionProject });
registerMcpServer(server);

// Local-only: writes project files, so it is registered here (stdio) and not in
// registerTools. Not in a routed start: there the
// store is fixed, and setup is `npx brain-os setup`.
if (!isRouted()) server.tool(
  "brain_setup",
  "Set up BrainOS in a project folder when no store exists yet (tools return 'No BrainOS store found'). Two steps, never skip the first: (1) call with no confirm — returns the proposed folder, a question for the user, and the exact files that would be created, refreshed, or preserved; nothing is written. It also returns a single-use preview_token. (2) Only after the user explicitly says yes, call again with confirm=true, the same target_dir and options, and that preview_token; writes without a matching token are refused. Existing instruction files are never overwritten; any that need a BrainOS line are listed in plan.needsIntegration — tell the user. Writes nothing outside the project unless include_user_protocol=true. If a store already exists, it reports that and does nothing.",
  {
    target_dir: z.string().optional().describe("Absolute path of the project folder. Required with confirm=true. Must be inside an open workspace folder when the client reports them."),
    confirm: z.boolean().optional().describe("true only after the user approved the folder and plan from the preview call."),
    preview_token: z.string().optional().describe("Token from the preview call. Required with confirm=true; single-use, expires after 15 minutes."),
    minimal: z.boolean().optional().describe("Install only AGENTS.md + CLAUDE.md instruction files, skip Copilot/Cursor/Zed/Windsurf pointers."),
    include_commands: z.boolean().optional().describe("Install Claude Code slash commands into .claude/commands. Default true."),
    include_user_protocol: z.boolean().optional().describe("Also write ~/.claude/brain-os/PROTOCOL.md in the home folder. Default false."),
  },
  { destructiveHint: false, idempotentHint: true },
  async (input) => {
    const result = await setupBrain(input, {
      roots: await listFileRoots(),
      existingBrainDir: await findExistingBrainDir(),
      onCreated: setBrainDir,
    });
    return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
  }
);

registerLocalTools(server, { sessionProject });

// The check before connect (the working folder, above) is the real gate: a
// refused folder ends before any output. The roots check only adds refusals,
// best effort: a client without roots, or one that never answers, is served
// from the working folder alone, and a later roots change is not re-checked.
// It is asked after `initialized`, as MCP expects.
if (isRouted()) {
  server.server.oninitialized = () => {
    listFileRoots().then((roots) => { if (roots) enforceRouted(roots); }).catch(() => {});
  };
}

const transport = new StdioServerTransport();
await server.connect(transport);


// Async resolution of workspace via MCP roots; getBrainDir() has sync fallback for tools that fire before this completes.
initBrainDir().catch(() => {});

// Make DO_NOT_TRACK sticky and learn whether the usage notice is still due
// (stderr copy here; the notice itself goes into the next tool result).
setImmediate(() => usage.prime((line) => console.error(`[brain-os] ${line}`)));

// A newer BrainOS on npm (src/utils/update-check.ts): once per UTC day, after
// the server is connected, never in a tool call's or a hook's wait. The cache
// it writes is what the start note and session_bootstrap read. The stderr line
// names the command that updates this install: setup again for an install made
// by setup, serve for a plain npx one.
setImmediate(() => {
  refreshUpdateCache({ version: CURRENT_VERSION })
    .then(() => {
      const latest = newerCached({ version: CURRENT_VERSION });
      if (latest) console.error(`[brain-os] ${UPDATE_LINE(latest, isRouted())}`);
    })
    .catch(() => { /* silent: never blocks or breaks the server */ });
});
