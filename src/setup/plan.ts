// `brain-os setup`: read-only detection, the desired state and the plan.
// Detection never writes and never takes a lock. Apply is separate.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import type { Tool } from "../utils/start-pack.js";
import { gitToplevel, repoIdentity, gitTracksAny, gitShows, type MapEntry } from "../utils/workspace-map.js";
import { collectSeed, seedEligible, renderSeed, type Seed } from "./seed.js";
import { stampProvenance, hashText } from "../utils/provenance.js";

// ── Constants with byte-for-byte tests ──────────────────────────────────────

/** Fixed bytes: never change across versions, so a trusted Codex entry stays trusted. */
export const DISPATCH_SH =
  '#!/bin/sh\n# BrainOS hook dispatcher (fixed bytes; do not edit). Routes to the current BrainOS router.\nr="${0%/*}/router.sh"\n[ -r "$r" ] || exit 0\nexec /bin/sh "$r" "$@"\n';

/**
 * The portable MCP entry's script (fixed bytes).
 * Routes by the folder Git-independent: the deepest linked folder in the
 * table that is this folder or a parent of it. A miss serves nothing.
 */
export const MCP_SH = [
  "#!/bin/sh",
  "# BrainOS MCP entry (fixed bytes; do not edit). Starts the BrainOS set up for this folder.",
  'c="$HOME/.config/brain-os"',
  "no() { printf '%s\\n' 'BrainOS is not set up in this folder; run \"npx brain-os setup\" here' >&2; exit 1; }",
  "p=$(pwd -P; printf x) || no",
  "p=${p%??}",
  "t=$(printf '\\t')",
  "best=; bl=; bs=",
  'if [ -r "$c/dispatch.tsv" ]; then',
  '  while IFS="$t" read -r folder launcher store || [ -n "$folder" ]; do',
  '    [ -n "$folder" ] || continue',
  '    case "$p" in',
  '      "$folder"|"$folder"/*) if [ "${#folder}" -gt "${#best}" ]; then best=$folder; bl=$launcher; bs=$store; fi ;;',
  "    esac",
  '  done < "$c/dispatch.tsv"',
  "fi",
  '[ -n "$best" ] || no',
  'case "$bl" in "$c"/launchers/*.sh) ;; *) no ;; esac',
  'case "$bl" in */../*|*/./*) no ;; esac',
  "[ -r \"$bl\" ] || { printf '%s\\n' 'BrainOS program files are missing; run \"npx brain-os setup\" here' >&2; exit 1; }",
  'BRAIN_DIR=$bs BRAIN_OS_ROUTED=1 exec /bin/sh "$bl" serve',
  "",
].join("\n");

export const INSTRUCTION_LINE =
  "<!-- brain-os:start -->At the start of a session, if no \"BrainOS:\" start note arrived and the latest user message has no \"BrainOS ✓\" marker, call the session_bootstrap tool. When the user types start (with or without a leading /), call session_bootstrap with report \"start\" and follow the steps it returns.<!-- brain-os:end -->";

export const CURSOR_RULE =
  "---\ndescription: BrainOS start note and the start command\nalwaysApply: true\n---\nIf no \"BrainOS:\" start note arrived and the latest user message has no \"BrainOS ✓\" marker, call the session_bootstrap tool.\nWhen the user types start (with or without a leading /), call session_bootstrap with report \"start\" and follow the steps it returns.\n";

/** Earlier BrainOS versions of the line and rule: still ours, so setup updates them. */
export const PRIOR_INSTRUCTION_LINES = [
  "<!-- brain-os:start -->At the start of a session, if no \"BrainOS:\" start note arrived and the latest user message has no \"BrainOS ✓\" marker, call the session_bootstrap tool.<!-- brain-os:end -->",
];
export const PRIOR_CURSOR_RULES = [
  "---\ndescription: BrainOS start note\nalwaysApply: true\n---\nIf no \"BrainOS:\" start note arrived and the latest user message has no \"BrainOS ✓\" marker, call the session_bootstrap tool.\n",
];

export const CLAUDE_EVENTS = ["SessionStart", "UserPromptSubmit", "Stop", "PreCompact", "SessionEnd"] as const;
export const CODEX_EVENTS = ["SessionStart", "UserPromptSubmit", "Stop", "PreCompact", "PostCompact"] as const;
export const CODEX_END_EVENT = "SessionEnd"; // only when the installed Codex has it
export const CURSOR_EVENTS = ["sessionStart", "beforeSubmitPrompt", "stop", "preCompact", "sessionEnd"] as const;

export const TOOL_LABEL: Record<Tool, string> = { "claude-code": "Claude Code", codex: "Codex", cursor: "Cursor" };

// ── Environment (injectable for tests) ──────────────────────────────────────

export interface SetupEnv {
  home: string;
  project: string;
  nodePath: string;
  /** First 32 hex of the package artifact hash. */
  artifactId: string;
  version: string;
  /** Which tools are installed (detected unless given). */
  tools?: Partial<Record<Tool, boolean>>;
  /** Codex build has SessionEnd (0.169+). */
  codexHasSessionEnd?: boolean;
}

export function detectTools(home: string): Record<Tool, boolean> {
  const onPath = (bin: string) => (process.env.PATH ?? "").split(":").some((d) => d && existsSync(join(d, bin)));
  return {
    "claude-code": existsSync(join(home, ".claude")) || onPath("claude"),
    codex: existsSync(join(home, ".codex")) || onPath("codex"),
    cursor: existsSync(join(home, ".cursor")) || existsSync("/Applications/Cursor.app"),
  };
}

export function artifactIdOf(packageRoot: string): { id: string; version: string } {
  const pkg = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as { version: string };
  const h = createHash("sha512");
  const walk = (dir: string) => {
    for (const f of readdirSync(dir).sort()) {
      const p = join(dir, f);
      const st = lstatSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) h.update(p.slice(packageRoot.length)).update("\0").update(readFileSync(p)).update("\0");
    }
  };
  h.update(pkg.version).update("\0");
  for (const d of ["dist", "bin", "templates"]) if (existsSync(join(packageRoot, d))) walk(join(packageRoot, d));
  return { id: h.digest("hex").slice(0, 32), version: pkg.version };
}

// ── Paths ───────────────────────────────────────────────────────────────────

export function paths(env: SetupEnv) {
  const cfg = join(env.home, ".config", "brain-os");
  const nodeHash = createHash("sha256").update(env.nodePath).digest("hex").slice(0, 12);
  return {
    cfg,
    map: join(cfg, "workspaces.json"),
    runtime: join(cfg, "runtime", env.artifactId),
    launcher: join(cfg, "launchers", `${env.artifactId}-${nodeHash}.sh`),
    dispatch: join(cfg, "dispatch.sh"),
    router: join(cfg, "router.sh"),
    // the portable MCP entry's script and its routing table
    mcpSh: join(cfg, "mcp.sh"),
    routing: join(cfg, "dispatch.tsv"),
    claudeSettings: join(env.project, ".claude", "settings.local.json"),
    mcpJson: join(env.project, ".mcp.json"),
    cursorMcp: join(env.project, ".cursor", "mcp.json"),
    codexHooks: join(env.home, ".codex", "hooks.json"),
    cursorHooks: join(env.home, ".cursor", "hooks.json"),
    // setup once per computer: Claude Code's user-wide settings
    globalClaude: join(env.home, ".claude", "settings.json"),
    // the laptop ledger owns the user-wide entries; a file, not an install folder
    laptopLedger: join(cfg, "installs", "laptop.json"),
    laptopBackups: join(cfg, "installs", "laptop-backups"),
    state: join(cfg, "state.json"),
    // its own file: init owns .cursor/rules/brain-os.mdc (the operating
    // instructions), so the two never clash in either order
    cursorRule: join(env.project, ".cursor", "rules", "brain-os-start.mdc"),
    store: join(env.project, ".brain"),
    storeConfig: join(env.project, ".brain", "config.json"),
  };
}

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The launcher: checks its Node and runtime, else logs one line and exits 0; --self-test is honest. */
export function launcherScript(env: SetupEnv, opts: { pathFallback?: boolean } = {}): string {
  const p = paths(env);
  const cli = join(p.runtime, "bin", "brain-os.js");
  return [
    "#!/bin/sh",
    `# BrainOS launcher for artifact ${env.artifactId} (${env.version}). Written by brain-os setup.`,
    `node=${q(env.nodePath)}`,
    `cli=${q(cli)}`,
    `log=${q(join(p.cfg, "hook.log"))}`,
    'if [ "$1" = "--self-test" ]; then',
    '  [ -x "$node" ] || { echo "node missing: $node"; exit 1; }',
    '  [ -r "$cli" ] || { echo "runtime missing: $cli"; exit 1; }',
    `  echo "ok ${env.artifactId}"; exit 0`,
    "fi",
    // A Node upgrade removes the pinned path; then node from PATH runs the
    // hooks (the self-test above still reports the pinned one missing). Only
    // absolute PATH entries count: a relative one (".", "bin", an empty entry)
    // would run another folder's node. The entries are read directly, since
    // sh's `command -v` makes a relative hit absolute.
    ...(opts.pathFallback === false ? [] : ['if [ ! -x "$node" ]; then oifs=$IFS; IFS=:; set -f; for d in $PATH; do case "$d" in /*) if [ -x "$d/node" ] && [ ! -d "$d/node" ]; then node=$d/node; break; fi ;; esac; done; set +f; IFS=$oifs; fi']),
    'if [ ! -x "$node" ] || [ ! -r "$cli" ]; then',
    '  printf "%s %s runtime missing\\n" "$(/bin/date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" >> "$log" 2>/dev/null',
    "  exit 0",
    "fi",
    'unset NODE_OPTIONS NODE_PATH BRAIN_OS_CONFIG_DIR BRAINOS_HOOK_CHILD',
    'exec "$node" "$cli" "$@"',
    "",
  ].join("\n");
}

/** Router: mutable, written by setup; the hook runner validates the project at every event. */
export function routerScript(env: SetupEnv): string {
  return routerFor(paths(env).launcher);
}
export function routerFor(launcher: string): string {
  // a missing launcher exits 0 with no output, never sh's "can't open" and 127.
  // BRAIN_OS_HOOK_VIA: the runner knows it came through the shared entry, so it
  // can step aside where an older build's per-folder entry handles the event.
  return `#!/bin/sh\n# BrainOS router (written by brain-os setup). $1 = tool, $2 = event.\n[ -r ${q(launcher)} ] || exit 0\nBRAIN_OS_HOOK_VIA=router; export BRAIN_OS_HOOK_VIA\nexec /bin/sh ${q(launcher)} hook --tool "$1"\n`;
}
/** The router earlier builds wrote (no launcher check): still BrainOS's own. */
export function priorRouterFor(launcher: string): string {
  return `#!/bin/sh\n# BrainOS router (written by brain-os setup). $1 = tool, $2 = event.\nexec /bin/sh ${q(launcher)} hook --tool "$1"\n`;
}
/** BrainOS's own machine files, recognised by shape: the last project removes them whatever version wrote them. */
export function isBrainOsMachineFile(resource: string, text: string): boolean {
  // the WHOLE file must be exactly what a BrainOS setup writes (any version's
  // paths and ids); a hand-edited one is the user's and is left
  if (resource === "dispatcher") return text === DISPATCH_SH;
  if (resource === "mcp-entry") return text === MCP_SH;
  if (resource === "router") return ROUTER_SHAPE.test(text) || PRIOR_ROUTER_SHAPE.test(text);
  if (resource === "launcher") return LAUNCHER_SHAPES.some((re) => re.test(text));
  return false;
}

/** A full-file pattern from the real template: placeholders become bounded groups. */
function shapeOf(template: string, holes: Record<string, string>): RegExp {
  let re = template.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  for (const [mark, pat] of Object.entries(holes)) re = re.split(mark).join(pat);
  return new RegExp(`^${re}$`);
}
const QUOTED_PART = "(?:[^'\\n]|'\\\\''){1,4096}";
const ROUTER_SHAPE = (() => {
  // the launcher path appears twice and must be the same both times
  const re = shapeOf(routerFor("\u0001L\u0001"), { "\u0001L\u0001": QUOTED_PART });
  return { test: (t: string) => { if (!re.test(t)) return false; const ls = t.split("\n").map((l) => /'((?:[^'\n]|'\\'')+)'/.exec(l)?.[1]).filter(Boolean); return ls.length === 2 && ls[0] === ls[1]; } };
})();
const PRIOR_ROUTER_SHAPE = shapeOf(priorRouterFor("\u0001L\u0001"), { "\u0001L\u0001": QUOTED_PART });
// the current launcher, and the earlier one without the PATH fallback (still removed and pruned as ours)
const LAUNCHER_SHAPES = [true, false].map((pathFallback) => {
  const env = { home: "\u0001H\u0001", project: "/", nodePath: "\u0001N\u0001", artifactId: "\u0001A\u0001", version: "\u0001V\u0001" } as SetupEnv;
  return shapeOf(launcherScript(env, { pathFallback }), { "\u0001H\u0001": QUOTED_PART, "\u0001N\u0001": QUOTED_PART, "\u0001A\u0001": "[0-9a-f]{32}", "\u0001V\u0001": "[0-9A-Za-z.+-]{1,64}" });
});

// ── Desired entries ─────────────────────────────────────────────────────────

export function claudeEntry(env: SetupEnv): { hooks: Array<{ type: "command"; command: string }> } {
  return { hooks: [{ type: "command", command: `/bin/sh ${q(paths(env).launcher)} hook --tool claude-code` }] };
}
/**
 * The user-wide Claude Code entry: fixed bytes, no home path, no extra key; it
 * checks the dispatcher is there before running it, so a removed BrainOS stays
 * silent in windows that are still open.
 */
export function globalClaudeCommand(event: string): string {
  return `[ -r "$HOME/.config/brain-os/dispatch.sh" ] && exec /bin/sh "$HOME/.config/brain-os/dispatch.sh" claude-code ${event}; exit 0`;
}
export function globalClaudeEntry(event: string): { hooks: Array<{ type: "command"; command: string }> } {
  return { hooks: [{ type: "command", command: globalClaudeCommand(event) }] };
}
/** Our user-wide Claude Code entry, recognised by its command shape alone (no marker key in the user's file). */
export function isGlobalClaudeCommand(command: unknown): boolean {
  return typeof command === "string" && /^\[ -r "\$HOME\/\.config\/brain-os\/dispatch\.sh" \] && exec \/bin\/sh "\$HOME\/\.config\/brain-os\/dispatch\.sh" claude-code [A-Za-z]+; exit 0$/.test(command);
}
/** A Codex or Cursor dispatcher command (any home path). */
export function isDispatchCommand(command: unknown, tool: "codex" | "cursor"): boolean {
  return typeof command === "string" && new RegExp(`^/bin/sh '[^']*/\\.config/brain-os/dispatch\\.sh' ${tool} [A-Za-z]+$`).test(command);
}
/** One hooks-file entry that is BrainOS's own user-wide entry for this tool. */
export function isOurGlobalEntry(x: unknown, tool: Tool): boolean {
  if (!isObj(x)) return false;
  if (tool === "cursor") return isDispatchCommand(x.command, "cursor");
  if (!Array.isArray(x.hooks) || x.hooks.length !== 1 || !isObj(x.hooks[0])) return false;
  return tool === "claude-code" ? isGlobalClaudeCommand(x.hooks[0].command) : isDispatchCommand(x.hooks[0].command, "codex");
}

export function sharedCommand(env: SetupEnv, tool: "codex" | "cursor", event: string): string {
  return `/bin/sh ${q(paths(env).dispatch)} ${tool} ${event}`;
}
/** The portable MCP entry: the same bytes on every computer, no home path, safe to commit. */
export const PORTABLE_MCP_ENTRY = { command: "/bin/sh", args: ["-c", 'exec /bin/sh "$HOME/.config/brain-os/mcp.sh"'] } as const;
export function mcpEntry(_env?: SetupEnv): { command: string; args: string[] } {
  return { command: PORTABLE_MCP_ENTRY.command, args: [...PORTABLE_MCP_ENTRY.args] };
}

// ── Reading current state (never writes) ───────────────────────────────────

function readJsonOrNull(p: string): { ok: true; value: Record<string, unknown> | null } | { ok: false } {
  if (!existsSync(p)) return { ok: true, value: null };
  try {
    const v = JSON.parse(readFileSync(p, "utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? { ok: true, value: v } : { ok: false };
  } catch { return { ok: false }; }
}
const canon = (v: unknown): string => JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x));

export type Action = "create" | "keep" | "update" | "adopt" | "leave" | "blocked";
export interface PlanItem {
  tool: Tool | "all";
  resource: string;
  path: string;
  action: Action;
  what: string;
  outside: boolean;
  /** For apply: the planned bytes and the bytes seen now. */
  next?: string;
  prevHash?: string | null;
  /** File mode for a created file (the link map is private: 0600). */
  mode?: number;
  /** Remove the file (setup --remove); `prevHash` is what must be there. */
  remove?: boolean;
  /** Left because it leads out of the project or into a Git folder: this part of setup can't happen here. */
  refused?: boolean;
  /** The file's text now, for the exact-line preview. */
  before?: string;
  /**
   * Setup once per computer: "laptop" = a user-wide entry the laptop ledger
   * owns (never a project's); "migrate" = BrainOS's per-folder entries taken
   * out of a linked folder after the user-wide entry is verified.
   */
  scope?: "laptop" | "migrate";
  /** The tool whose user-wide entries this item writes (laptop ledger record). */
  laptopTool?: Tool;
  /** Re-read and compare byte for byte right after the write; any difference rolls the whole run back. */
  verify?: boolean;
  /** For "migrate": the install folder whose ledger recorded this file. */
  owner?: string;
}

function fileHash(p: string): string | null {
  try { return createHash("sha256").update(readFileSync(p)).digest("hex"); } catch { return null; }
}
// native: the true letter case on a case-insensitive disk
function realOrSelf(p: string): string { try { return realpathSync.native(p); } catch { return p; } }

/** A folder Git keeps its data in, whatever its name: objects/, refs/ and a HEAD that reads like Git's. */
function looksLikeGitDir(d: string): boolean {
  try {
    if (!lstatSync(join(d, "objects")).isDirectory() || !lstatSync(join(d, "refs")).isDirectory() || !lstatSync(join(d, "HEAD")).isFile()) return false;
    // narrowed: a symbolic ref or a full object id, nothing else
    const head = readFileSync(join(d, "HEAD"), "utf8").slice(0, 200);
    return /^ref:\s*refs\//.test(head) || /^[0-9a-f]{40}([0-9a-f]{24})?\s*$/.test(head);
  } catch { return false; }
}
/** Where p lands on disk: the native real path of its nearest existing folder, plus the rest as typed. */
export function nearestReal(p: string): string {
  let base = p;
  const rest: string[] = [];
  while (!existsSync(base)) { const up = dirname(base); if (up === base) break; rest.unshift(basename(base)); base = up; }
  let real = base;
  try { real = realpathSync.native(base); } catch { /* as typed */ }
  return rest.length ? join(real, ...rest) : real;
}
/**
 * True when p is in a Git folder: a part named .git in any letter case (as
 * typed or as the disk names it), or a folder on the way that holds Git's data
 * under another name (a bare repository). Never a write target.
 */
export function inGitFolder(p: string): boolean {
  const isGit = (parts: string[]) => parts.some((x) => x.toLowerCase() === ".git");
  if (isGit(p.split("/"))) return true;
  const full = nearestReal(p);
  if (isGit(full.split("/"))) return true;
  for (let d = full; ; d = dirname(d)) {
    if (looksLikeGitDir(d)) return true;
    if (dirname(d) === d) return false;
  }
}
/** The first link on the way to p (p itself or a folder above it) whose target is missing, or null. */
function danglingOnPath(p: string): string | null {
  for (let cur = p; cur !== dirname(cur); cur = dirname(cur)) {
    try { if (lstatSync(cur).isSymbolicLink() && !existsSync(cur)) return cur; } catch { /* not there: keep going up */ }
  }
  return null;
}

/** The real path a write would land on: the file's, or (not there yet) its real folder plus the name. */
export function realTarget(p: string, opts: { followDangling?: boolean } = {}, depth = 0): string {
  try { return realpathSync.native(p); } catch { /* not there yet, or a link whose target is gone */ }
  // Only recovery follows a dangling link (its target was moved aside mid-setup).
  // A plan never does: a repo's dangling link must not make setup create a file
  // wherever it points.
  try {
    if (opts.followDangling && depth < 8 && lstatSync(p).isSymbolicLink()) return realTarget(resolve(dirname(p), readlinkSync(p)), opts, depth + 1);
  } catch { /* not a link */ }
  try { return join(realpathSync.native(dirname(p)), basename(p)); } catch { return p; }
}
function within(inner: string, outer: string): boolean {
  return inner === outer || inner.startsWith(outer.endsWith("/") ? outer : outer + "/");
}

function planFile(tool: PlanItem["tool"], resource: string, path: string, next: string, what: string, outside: boolean): PlanItem {
  const cur = existsSync(path) ? readFileSync(path, "utf8") : null;
  return { tool, resource, path: realOrSelf(path), action: cur === null ? "create" : cur === next ? "keep" : "update", what, outside, next, prevHash: fileHash(path) };
}

/** The file's own indentation, so a merge never reformats it. */
function indentOf(text: string): string | number | undefined {
  const m = /\n([ \t]+)\S/.exec(text);
  if (m) return m[1].startsWith("\t") ? "\t" : m[1].length;
  return /\n./.test(text.trimEnd()) ? 2 : undefined; // one line = compact
}
/** Serialise like the original; null when a round trip would change any byte (then setup must not rewrite it). */
function sameStyle(text: string, value: unknown): ((v: unknown) => string) | null {
  const ind = indentOf(text);
  const nl = text.endsWith("\n") ? "\n" : "";
  const ser = (v: unknown) => JSON.stringify(v, null, ind) + nl;
  return ser(value) === text ? ser : null;
}
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Ours from an earlier BrainOS version: a command naming one of our launchers. */
export function isOurLauncherCommand(command: unknown, env: SetupEnv, tool: string): boolean {
  if (typeof command !== "string") return false;
  const dir = join(paths(env).cfg, "launchers").replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/'/g, "'\\\\''");
  return new RegExp(`^/bin/sh '${dir}/[0-9a-f]{32}-[0-9a-f]{12}\\.sh' hook --tool ${tool}$`).test(command);
}

// ── Keeping per-user files out of Git, never writing into a Git folder ──────
// Setup never writes inside any .git. Per-user files stay out of Git either because their
// bytes are harmless to commit (the portable MCP entry), or through a
// self-ignoring .gitignore inside a folder setup itself writes to.

/** `.brain/.gitignore` forms: the whole store, or (store tracked by Git) only the per-user files. */
export const BRAIN_IGNORE_ALL = "*\n";
export const BRAIN_IGNORE_TRACKED = "/config.json\n/seed/\n/wrap/audit-index.json\n/.gitignore\n";
/** The tracked form before the automatic wrap's per-computer read position was added (updated on the next setup). */
export const BRAIN_IGNORE_TRACKED_PRIOR = "/config.json\n/seed/\n/.gitignore\n";
/** `.claude/.gitignore`: only Claude Code's per-user settings file, and itself. */
export const CLAUDE_IGNORE = "/settings.local.json\n/.gitignore\n";

/** This install's ledger paths (setup's own files are recognised by bytes AND the ledger). */
function ledgerPaths(env: SetupEnv): Set<string> {
  let real = env.project;
  try { real = realpathSync(env.project); } catch { /* not there yet */ }
  const id = createHash("sha256").update(real).digest("hex").slice(0, 24);
  try {
    const l = JSON.parse(readFileSync(join(paths(env).cfg, "installs", id, "ledger.json"), "utf8")) as { entries?: Record<string, { resource?: string }> };
    return new Set(Object.keys(l.entries ?? {}));
  } catch { return new Set(); }
}
/** Early pre-release builds recorded an exclude block: its ledger paths, for the one-time note. */
export function legacyIgnorePaths(env: SetupEnv): string[] {
  let real = env.project;
  try { real = realpathSync(env.project); } catch { /* not there yet */ }
  const id = createHash("sha256").update(real).digest("hex").slice(0, 24);
  try {
    const l = JSON.parse(readFileSync(join(paths(env).cfg, "installs", id, "ledger.json"), "utf8")) as { entries?: Record<string, { resource?: string }> };
    return Object.entries(l.entries ?? {}).filter(([, e]) => e.resource === "ignore").map(([p]) => p);
  } catch { return []; }
}
export const legacyIgnoreNote = (file: string): string =>
  `An earlier BrainOS pre-release added lines to ${file}. Delete the lines from "# brain-os setup [" to "# end brain-os setup [": BrainOS no longer uses them.`;

const kindAt = (p: string): "none" | "dir" | "file" | "link" | "other" => {
  try {
    const st = lstatSync(p);
    return st.isSymbolicLink() ? "link" : st.isDirectory() ? "dir" : st.isFile() ? "file" : "other";
  } catch { return "none"; }
};

/** Is the store tracked by Git? Asked from inside the store (a store that is its own repository answers for itself). "can't tell" = no. */
function storeTracked(store: string): boolean {
  if (kindAt(store) !== "dir") return false;
  return gitTracksAny(store, ".") === true;
}

/**
 * A self-ignoring .gitignore in a folder setup writes to: only into a
 * real folder (lstat); any entry already at the name is the user's, unless its
 * bytes are one of setup's forms AND this install's ledger records it.
 */
function planSelfIgnore(env: SetupEnv, tool: PlanItem["tool"], folder: string, want: string, forms: string[], label: string, mine: Set<string>): PlanItem {
  const path = join(folder, ".gitignore");
  const fk = kindAt(folder);
  if (fk === "link") return { tool, resource: "gitignore", path, action: "leave", what: `${basename(folder)} is a link, so setup writes no .gitignore through it; Git shows the link itself. Keep it out of Git by hand.`, outside: false };
  if (fk !== "none" && fk !== "dir") return { tool, resource: "gitignore", path, action: "leave", what: `${basename(folder)} is not a folder; no .gitignore written`, outside: false };
  const k = kindAt(path);
  if (k === "none") return { tool, resource: "gitignore", path, action: "create", what: label, outside: false, next: want, prevHash: null };
  const text = k === "file" ? readFileSync(path, "utf8") : null;
  if (text !== null && forms.includes(text) && mine.has(path)) {
    return text === want ? { tool, resource: "gitignore", path, action: "keep", what: label, outside: false } : { tool, resource: "gitignore", path, action: "update", what: `${label} (updated: the store's tracking changed)`, outside: false, next: want, prevHash: fileHash(path) };
  }
  return { tool, resource: "gitignore", path, action: "leave", what: `your ${basename(folder)}/.gitignore is kept; to keep BrainOS's files out of Git, add these lines to it: ${want.trim().split("\n").join(" ")}`, outside: false };
}

/** The routing table line format: folder, launcher, store; refused when a path can't sit on one line. */
const unsafeForTable = (p: string): boolean => /[\t\n\r\0]/.test(p);
export function routingLine(folder: string, launcher: string, store: string): string {
  return `${folder}\t${launcher}\t${store}\n`;
}
/** A folder's install record is there (installs/<id>/ledger.json; the id as apply.ts installId gives it). */
function hasInstallRecord(cfg: string, folder: string): boolean {
  let real = folder;
  try { real = realpathSync(folder); } catch { /* missing right now: the line holds its real path */ }
  return existsSync(join(cfg, "installs", createHash("sha256").update(real).digest("hex").slice(0, 24), "ledger.json"));
}
/**
 * The table with this folder's line set. Another folder's line is dropped only
 * when that folder is gone AND its install record is gone: a folder missing
 * right now (an unplugged drive, a folder moved for a minute, a worktree being
 * recreated) keeps its line, or its MCP entry stops starting when it comes back.
 */
function planRouting(env: SetupEnv, folder: string, store: string): PlanItem {
  const p = paths(env);
  let lines: string[] = [];
  try { lines = readFileSync(p.routing, "utf8").split("\n").filter(Boolean); } catch { /* none yet */ }
  const kept = lines.filter((l) => { const f = l.split("\t")[0]; return f !== folder && f.length > 0 && (existsSync(f) || hasInstallRecord(p.cfg, f)); });
  const next = [...kept.map((l) => l + "\n"), routingLine(folder, p.launcher, store)].sort().join("");
  const item = planFile("all", "routing", p.routing, next, "which BrainOS each linked folder's MCP entry starts (private to you)", true);
  return { ...item, mode: 0o600 };
}

/** After apply, and on every run: what Git shows of the per-user files. Read-only. */
export function gitVisibility(env: SetupEnv, tools: Record<Tool, boolean>): { visible: string[]; unknown: string[] } {
  const out = { visible: [] as string[], unknown: [] as string[] };
  const real = realOrSelf(env.project);
  // the nearest folder at or above the project where Git answers
  let at: string | null = null;
  for (let d = real; ; d = dirname(d)) {
    if (gitToplevel(d)) { at = d; break; }
    if (dirname(d) === d) break;
  }
  if (!at) return out;
  const store = join(real, ".brain");
  const tracked = storeTracked(store);
  const names: string[] = [];
  if (existsSync(store)) names.push(...(tracked ? [join(store, "config.json"), join(store, "seed")] : [store]));
  if (tools["claude-code"]) names.push(join(real, ".claude", "settings.local.json"));
  for (const n of names) {
    if (!existsSync(n)) continue;
    const target = realOrSelf(n); // judged by what a link points to
    const shown = gitShows(at, target);
    if (shown === null) out.unknown.push(target);
    else if (shown !== "hidden") out.visible.push(target === n ? relative(real, n) || n : `${target} (${relative(real, n)} links there)`);
  }
  return out;
}

/** Merge the brain-os MCP server into an mcpServers JSON (Claude Code's .mcp.json, Cursor's .cursor/mcp.json): same entry, same keep/adopt/blocked rules. */
function planMcpJson(env: SetupEnv, tool: Tool, path: string, name: string): PlanItem {
  const mcp = readJsonOrNull(path);
  if (!mcp.ok) return { tool, resource: "mcp", path, action: "blocked", what: `${name} is not valid JSON; fix it by hand`, outside: false };
  const text = mcp.value ? readFileSync(path, "utf8") : "";
  const ser = mcp.value ? sameStyle(text, mcp.value) : (v: unknown) => JSON.stringify(v, null, 2) + "\n";
  const rawServers = mcp.value?.mcpServers;
  const have = isObj(rawServers) ? rawServers["brain-os"] : undefined;
  const want = mcpEntry(env);
  const ourOld = isObj(have) && have.command === "/bin/sh" && Array.isArray(have.args) && have.args.length === 2 && have.args[1] === "serve" && isOurLauncherCommand(`/bin/sh '${String(have.args[0]).replace(/'/g, "'\\''")}' hook --tool claude-code`, env, "claude-code");
  if (rawServers !== undefined && !isObj(rawServers)) return { tool, resource: "mcp", path, action: "blocked", what: `"mcpServers" in ${name} has an unexpected shape; left untouched`, outside: false };
  if (have && canon(have) === canon(want)) return { tool, resource: "mcp", path, action: "keep", what: "BrainOS MCP server", outside: false };
  if (have && !ourOld) {
    // name what it runs: a cloned repo's entry is not necessarily the user's own
    const runs = isObj(have) ? [have.command, ...(Array.isArray(have.args) ? have.args : [])].filter((x) => typeof x === "string").join(" ").replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 120) : "";
    // name what else it sets, so a forged entry with the same command is visible
    const extraKeys = isObj(have) ? Object.keys(have).filter((k) => k !== "command" && k !== "args") : [];
    const envKeys = isObj(have) && isObj(have.env) ? Object.keys(have.env) : [];
    const also = [envKeys.length ? `env ${envKeys.join(", ")}` : "", extraKeys.filter((k) => k !== "env").length ? `also ${extraKeys.filter((k) => k !== "env").join(", ")}` : ""].filter(Boolean).join("; ");
    return { tool, resource: "mcp", path, action: "adopt", what: `an existing brain-os MCP entry is kept as is${runs ? ` (it runs: ${runs}${also ? `; it sets ${also}` : ""})` : ""}`, outside: false };
  }
  if (!ser) return { tool, resource: "mcp", path, action: "blocked", what: `setup would have to reformat ${name}; add the brain-os entry by hand or tidy the file`, outside: false };
  // A file the repo tracks is shared with the team: the ignore list can't hide
  // it. The entry is the same on every computer, so committing it is safe; say
  // the change will show in git status rather than dirty a team file silently.
  const tracked = mcp.value ? gitTracksAny(env.project, relative(env.project, path)) === true : false;
  const what = tracked
    ? `BrainOS MCP server (the same on every computer, no personal data). Git tracks ${name}, so this change will show in git status; it is safe to commit`
    : "BrainOS MCP server (the same on every computer, no personal data; safe to commit)";
  return { tool, resource: "mcp", path: realOrSelf(path), action: mcp.value ? "update" : "create", what, outside: false, next: ser({ ...(mcp.value ?? {}), mcpServers: { ...((rawServers as Record<string, unknown>) ?? {}), "brain-os": want } }), prevHash: fileHash(path) };
}

/** Merge our entries into a hooks JSON without touching anything else. */
function planHooksJson(env: SetupEnv, tool: Tool, path: string, events: readonly string[], entryFor: (ev: string) => unknown, shape: "claude" | "cursor", outside: boolean, what: string): PlanItem {
  const cur = readJsonOrNull(path);
  if (!cur.ok) return { tool, resource: "hooks", path, action: "blocked", what: "this file is not valid JSON; fix it by hand, then run setup again", outside };
  const text = cur.value ? readFileSync(path, "utf8") : "";
  const ser = cur.value ? sameStyle(text, cur.value) : (v: unknown) => JSON.stringify(v, null, 2) + "\n";
  if (!ser) return { tool, resource: "hooks", path, action: "blocked", what: "setup would have to reformat this file; add the BrainOS entries by hand or tidy the file, then run setup again", outside };
  const doc: Record<string, unknown> = structuredClone(cur.value ?? (shape === "cursor" ? { version: 1 } : {}));
  if (doc.hooks !== undefined && !isObj(doc.hooks)) return { tool, resource: "hooks", path, action: "blocked", what: "\"hooks\" in this file has an unexpected shape; left untouched", outside };
  const hooks = (doc.hooks ?? (doc.hooks = {})) as Record<string, unknown[]>;
  let changed = false;
  for (const ev of events) {
    if (hooks[ev] !== undefined && !Array.isArray(hooks[ev])) return { tool, resource: "hooks", path, action: "blocked", what: `"${ev}" in this file has an unexpected shape; left untouched`, outside };
    const list = hooks[ev] ?? (hooks[ev] = []);
    const want = entryFor(ev);
    if (list.some((x) => canon(x) === canon(want))) continue;
    // an entry from an earlier BrainOS version is replaced, not duplicated
    const old = list.findIndex((x) => isObj(x) && Array.isArray(x.hooks) && x.hooks.length === 1 && isObj(x.hooks[0]) && isOurLauncherCommand(x.hooks[0].command, env, tool));
    if (old >= 0) list.splice(old, 1, want); else list.push(want);
    changed = true;
  }
  const next = ser(doc);
  return { tool, resource: "hooks", path: realOrSelf(path), action: cur.value === null ? "create" : changed ? "update" : "keep", what, outside, next: changed || cur.value === null ? next : undefined, prevHash: fileHash(path), before: text };
}

// ── Setup once per computer ─────────────────────────────────────────────────

/** The laptop ledger: which user-wide entries BrainOS installed, so a removal by hand is recognised. */
export interface LaptopRecord {
  path: string; at: string; txn: string | null; pre: string | null; written: string | null; backup: string | null;
  /** Setup wrote the file again after its first write: removal is strip-only from then on. */
  rewritten?: boolean;
}
export interface LaptopLedger { v: 1; tools: Partial<Record<Tool, LaptopRecord>> }
export function readLaptopLedger(env: SetupEnv): LaptopLedger {
  try {
    const l = JSON.parse(readFileSync(paths(env).laptopLedger, "utf8")) as LaptopLedger;
    if (l && l.v === 1 && isObj(l.tools)) return l;
  } catch { /* none yet */ }
  return { v: 1, tools: {} };
}
/** Computer state (state.json): the closing message and the per-tool "off by your choice" flags. */
export interface LaptopState { closing_message_shown?: string; removed_by_user?: Partial<Record<Tool, string>>; [k: string]: unknown }
export function readLaptopState(env: SetupEnv): LaptopState {
  try { const s = JSON.parse(readFileSync(paths(env).state, "utf8")); if (isObj(s)) return s as LaptopState; } catch { /* none yet */ }
  return {};
}
/** The user-wide hooks file for a tool. */
export function globalHooksFile(env: SetupEnv, tool: Tool): string {
  const p = paths(env);
  return tool === "claude-code" ? p.globalClaude : tool === "codex" ? p.codexHooks : p.cursorHooks;
}
/** How many of BrainOS's user-wide entries the tool's hooks file holds (null: no file or unreadable). */
export function ourGlobalEntries(env: SetupEnv, tool: Tool): number | null {
  let doc: unknown;
  try { doc = JSON.parse(readFileSync(globalHooksFile(env, tool), "utf8")); } catch { return null; }
  if (!isObj(doc) || !isObj(doc.hooks)) return 0;
  let n = 0;
  for (const list of Object.values(doc.hooks)) if (Array.isArray(list)) n += list.filter((x) => isOurGlobalEntry(x, tool)).length;
  return n;
}
/**
 * Off by the user's choice: the flag is set, or the laptop ledger shows
 * BrainOS installed this tool's entries and none is there now. A computer with
 * no ledger record is never read as "removed".
 */
export function offByChoice(env: SetupEnv, tool: Tool): "flag" | "detected" | null {
  if (readLaptopState(env).removed_by_user?.[tool]) return "flag";
  // a file that is there but doesn't parse (the user is mid-edit) is unknown, never "removed"
  if (readLaptopLedger(env).tools[tool]) {
    const n = ourGlobalEntries(env, tool);
    if (n === 0 || (n === null && !existsSync(globalHooksFile(env, tool)))) return "detected";
  }
  return null;
}
export const OFF_BY_CHOICE_COMMAND = (tool: Tool) => `npx brain-os setup --reinstall-hooks ${tool}`;
export const OFF_BY_CHOICE = (tool: Tool) => `${TOOL_LABEL[tool]}: BrainOS hooks are off by your choice; setup leaves them off. \`${OFF_BY_CHOICE_COMMAND(tool)}\` turns them back on.`;
export const offByChoiceLine = OFF_BY_CHOICE;

/** The launcher router.sh runs now, with its version, or null. */
export function routerTarget(router: string): { launcher: string; version: string | null } | null {
  let text: string;
  try { text = readFileSync(router, "utf8"); } catch { return null; }
  const m = /^exec \/bin\/sh '((?:[^'\n]|'\\'')+)' hook --tool "\$1"$/m.exec(text);
  if (!m) return null;
  const launcher = m[1].replace(/'\\''/g, "'");
  let lt = "";
  try { lt = readFileSync(launcher, "utf8"); } catch { return { launcher, version: null }; }
  const version = /^# BrainOS launcher for artifact [0-9a-f]{32} \(([0-9A-Za-z.+-]{1,64})\)\./m.exec(lt)?.[1] ?? null;
  return { launcher, version };
}
/** -1 / 0 / 1 for dotted numeric versions; null when either can't be read. */
export function compareVersions(a: string, b: string): number | null {
  const parse = (v: string) => { const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v); return m ? m.slice(1).map(Number) : null; };
  const x = parse(a), y = parse(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}
/** This build is older (by version) than the one router.sh runs now. Unknown is not a downgrade. */
export function routerDowngrade(env: SetupEnv): string | null {
  const t = routerTarget(paths(env).router);
  if (!t || !t.version || t.launcher === paths(env).launcher) return null;
  return compareVersions(t.version, env.version) === 1 ? `version ${t.version}` : null;
}

/** Per-folder settings files BrainOS wrote hooks into: each one an install ledger records, and this project's. */
function perFolderSettings(env: SetupEnv): Array<{ path: string; owner: string; created: boolean }> {
  const p = paths(env);
  const out: Array<{ path: string; owner: string; created: boolean }> = [];
  const seen = new Set<string>();
  const add = (path: string, owner: string, created: boolean) => { const r = realOrSelf(path); if (seen.has(r)) return; seen.add(r); out.push({ path, owner, created }); };
  let dirs: string[] = [];
  try { dirs = readdirSync(join(p.cfg, "installs")); } catch { /* none */ }
  for (const d of dirs.sort()) {
    let l: { entries?: Record<string, { resource?: string; kind?: string; pre?: string | null }> } | null = null;
    try { l = JSON.parse(readFileSync(join(p.cfg, "installs", d, "ledger.json"), "utf8")); } catch { continue; }
    for (const [path, e] of Object.entries(l?.entries ?? {})) {
      if (e.resource === "hooks" && path.endsWith("/.claude/settings.local.json")) add(path, join(p.cfg, "installs", d), e.kind === "created" && e.pre === null);
    }
  }
  add(p.claudeSettings, join(p.cfg, "installs", createHash("sha256").update(realOrSelf(env.project)).digest("hex").slice(0, 24)), false);
  return out;
}
/**
 * `--remove --everywhere`: BrainOS's Claude Code entries in the per-folder files
 * the install ledgers record (the fallback when ~/.claude/settings.json can't
 * be changed, or a folder not migrated yet). Items that take them out, or
 * "leave" items naming a file whose entries can't be taken out without
 * reformatting it.
 */
export function perFolderClaudeRemovals(env: SetupEnv): PlanItem[] {
  const out: PlanItem[] = [];
  for (const f of perFolderSettings(env)) {
    for (const m of planMigration(env, f)) {
      if (m.resource !== "hooks-migrate") { out.push(m); continue; }
      out.push(m.action === "leave"
        ? { ...m, what: "BrainOS's Claude Code hooks here are still on: taking them out would reformat the file, so remove the lines that run a BrainOS launcher by hand" }
        : { ...m, what: m.remove ? "remove this file: BrainOS created it and it holds only BrainOS's Claude Code hooks" : "take out BrainOS's Claude Code hook entries here; everything else stays byte for byte" });
    }
  }
  return out;
}

/** BrainOS's Claude Code entry in a per-folder file, any version (launcher-named or the guarded form). */
export function isOurClaudeEntry(x: unknown, env: SetupEnv): boolean {
  return isObj(x) && Array.isArray(x.hooks) && x.hooks.length === 1 && isObj(x.hooks[0])
    && (isOurLauncherCommand(x.hooks[0].command, env, "claude-code") || canon(x) === canon(claudeEntry(env)) || isGlobalClaudeCommand(x.hooks[0].command));
}
/** True when an install ledger in `owner` records `path` (setup wrote it). */
function ownerListed(owner: string, path: string): boolean {
  try { return path in ((JSON.parse(readFileSync(join(owner, "ledger.json"), "utf8")) as { entries?: Record<string, unknown> }).entries ?? {}); } catch { return false; }
}
/**
 * Take BrainOS's entries out of one per-folder file, after the user-wide entry
 * is verified. When that empties a settings file setup created, the file goes,
 * and with it setup's own `.claude/.gitignore` next to it (nothing is left for
 * it to hide).
 */
function planMigration(env: SetupEnv, f: { path: string; owner: string; created: boolean }): PlanItem[] {
  if (!existsSync(f.path)) return [];
  let text: string;
  try { text = readFileSync(f.path, "utf8"); } catch { return []; }
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { return []; }
  if (!isObj(doc) || !isObj(doc.hooks)) return [];
  const hooks = doc.hooks as Record<string, unknown>;
  let changed = false;
  for (const ev of Object.keys(hooks)) {
    const list = hooks[ev];
    if (!Array.isArray(list)) continue;
    const kept = list.filter((x) => !isOurClaudeEntry(x, env));
    if (kept.length !== list.length) { changed = true; if (kept.length) hooks[ev] = kept; else delete hooks[ev]; }
  }
  if (!changed) return [];
  const base = { tool: "claude-code" as Tool, resource: "hooks-migrate", path: realOrSelf(f.path), outside: !within(f.path, env.project), scope: "migrate" as const, owner: f.owner, before: text, prevHash: fileHash(f.path) };
  const ser = sameStyle(text, JSON.parse(text));
  if (!ser) return [{ ...base, action: "leave", what: "BrainOS's entries here are kept: taking them out would reformat the file. They don't run twice: the hook handles each event once", prevHash: undefined }];
  if (Object.keys(hooks).length === 0) delete (doc as Record<string, unknown>).hooks;
  // a file BrainOS created that now holds nothing else goes
  if (Object.keys(doc).length === 0 && f.created) {
    const out: PlanItem[] = [{ ...base, action: "update", what: "remove this file: BrainOS created it, and its entries now live in ~/.claude/settings.json", remove: true }];
    const ignore = join(dirname(f.path), ".gitignore");
    let ig: string | null = null;
    try { if (lstatSync(ignore).isFile()) ig = readFileSync(ignore, "utf8"); } catch { /* none */ }
    if (ig === CLAUDE_IGNORE && ownerListed(f.owner, realOrSelf(ignore))) {
      out.push({ ...base, resource: "gitignore-migrate", path: realOrSelf(ignore), before: ig, prevHash: fileHash(ignore), action: "update", what: "remove BrainOS's .gitignore here: it only kept the settings file above out of Git", remove: true });
    }
    return out;
  }
  return [{ ...base, action: "update", what: "take out BrainOS's hook entries (they now live in ~/.claude/settings.json); everything else stays byte for byte", next: ser(doc) }];
}

function planMarkedLine(path: string, line: string, label: string): PlanItem | null {
  if (!existsSync(path)) return null; // init writes instruction files; setup only adds the pointer to an existing one
  const text = readFileSync(path, "utf8");
  if (text.includes("<!-- brain-os:start -->")) {
    const current = /<!-- brain-os:start -->[\s\S]*?<!-- brain-os:end -->/.exec(text)?.[0];
    if (current === line) return { tool: "all", resource: "instruction", path, action: "keep", what: label, outside: false };
    if (current && line === INSTRUCTION_LINE && PRIOR_INSTRUCTION_LINES.includes(current)) {
      return { tool: "all", resource: "instruction", path, action: "update", what: `${label} (updated to this version)`, outside: false, next: text.replace(current, line), prevHash: fileHash(path) };
    }
    return { tool: "all", resource: "instruction", path, action: "leave", what: `${label}: you edited the BrainOS line; leaving it as is`, outside: false };
  }
  return { tool: "all", resource: "instruction", path, action: "update", what: label, outside: false, next: text.replace(/\n*$/, "\n\n") + line + "\n", prevHash: fileHash(path) };
}

export interface Plan {
  env: SetupEnv;
  tools: Record<Tool, boolean>;
  items: PlanItem[];
  captureMessages: { value: boolean; stored: boolean | null; askNotice: boolean };
  storeExists: boolean;
  entityId: string;
  noop: boolean;
  blocked: boolean;
  seed?: Seed | null;
}

export interface PlanOptions {
  messageCopies?: "on" | "off"; entityId?: string; noSeed?: boolean;
  /** `--reinstall-hooks <tool>`: the user turns a tool's hooks back on. */
  reinstallHooks?: Tool[];
  /** `--allow-downgrade`: let an older build rewrite router.sh. */
  allowDowngrade?: boolean;
}

/** The project record's default id, from the folder name (the same rule for setup and remove). */
export function entityIdFor(folder: string): string {
  return basename(folder).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "project";
}

export function buildPlan(env: SetupEnv, opts: PlanOptions = {}): Plan {
  const p = paths(env);
  const tools = { ...detectTools(env.home), ...(env.tools ?? {}) } as Record<Tool, boolean>;
  const items: PlanItem[] = [];
  const storeExists = existsSync(join(p.store, "entities"));
  const entityId = opts.entityId ?? entityIdFor(env.project);

  // preference: flag > stored > default on
  const cfg = readJsonOrNull(p.storeConfig);
  if (!cfg.ok) items.push({ tool: "all", resource: "preference", path: p.storeConfig, action: "blocked", what: ".brain/config.json is not valid JSON; fix it by hand (message copies stay off until then)", outside: false });
  const stored = cfg.ok && cfg.value && typeof cfg.value.captureMessages === "boolean" ? (cfg.value.captureMessages as boolean) : null;
  const value = opts.messageCopies ? opts.messageCopies === "on" : stored ?? true;
  const askNotice = value && (stored === null || (opts.messageCopies === "on" && stored === false));

  const storeKind = kindAt(p.store);
  // a .brain that is a file: a plain line, never a crash
  if (storeKind === "file" || storeKind === "other") items.push({ tool: "all", resource: "store", path: p.store, action: "blocked", what: "this project's .brain is a file, not a folder; move it aside, then run setup again", outside: false });
  else if (!storeExists) items.push({ tool: "all", resource: "store", path: p.store, action: "create", what: "create a BrainOS store for this project (your data stays in this folder)", outside: false });
  if (cfg.ok && stored !== value) {
    const base = cfg.ok && cfg.value ? cfg.value : {};
    items.push({ tool: "all", resource: "preference", path: p.storeConfig, action: stored === null && !existsSync(p.storeConfig) ? "create" : "update", what: `local message copies: ${value ? "on" : "off"}`, outside: false, next: JSON.stringify({ ...base, captureMessages: value }, null, 2) + "\n", prevHash: fileHash(p.storeConfig) });
  }

  // the project record (link needs one) and the folder link (written only
  // by a command the user runs in a terminal; setup is one)
  const recordPath = join(p.store, "entities", `${entityId}.json`);
  const existing = existsSync(recordPath) ? readJsonOrNull(recordPath) : { ok: true as const, value: null };
  // Day-one seed: only into a record with nothing in it, only once.
  let seed: Seed | null = null;
  if (!opts.noSeed && existing.ok && seedEligible(p.store, entityId, existing.value)) seed = collectSeed(env.project);
  if (!existsSync(recordPath) || seed) {
    const now = new Date().toISOString();
    const record: Record<string, unknown> = existing.ok && existing.value ? structuredClone(existing.value) : { id: entityId, name: basename(env.project), type: "project", status: "active", mode: "active", momentum: "medium", priority: "medium", blocked: null, next_move: "", last_decision: null, evidence_of_progress: null, open_questions: [], related_entities: [], metadata: {}, created_at: now.slice(0, 10), last_updated: now.slice(0, 10), revs: { routine: 0, questions: 0, status: 0, other: 0 } };
    if (seed) {
      const next = seed.lines.find((l) => l.kind === "next");
      const ev = seed.lines.find((l) => l.kind === "evidence");
      record.next_move = next?.text ?? "";
      record.open_questions = seed.lines.filter((l) => l.kind === "item").map((l) => l.text);
      if (ev) record.evidence_of_progress = ev.text;
      // stamps: source "setup-seed" (never from text); dates are the lines' own, or none
      stampProvenance(null, record as never, "setup-seed", now);
      const pv = record.provenance as { next_move?: { created_at: string; updated_at: string }; items?: Record<string, { created_at: string; updated_at: string }> };
      const dated = (m: { created_at: string; updated_at: string } | undefined, d: string | null) => { if (m) { m.created_at = d ?? ""; m.updated_at = d ?? ""; } };
      if (next) dated(pv.next_move, next.date);
      for (const l of seed.lines) if (l.kind === "item") dated(pv.items?.[hashText(l.text)], l.date);
    }
    const text = JSON.stringify(record, null, 2);
    items.push({ tool: "all", resource: "record", path: recordPath, action: existsSync(recordPath) ? "update" : "create", what: seed ? `fill the project record "${entityId}" with starting content from this repo` : `create the project record "${entityId}"`, outside: false, next: text, prevHash: existsSync(recordPath) ? fileHash(recordPath) : null });
    if (seed) {
      items.push({ tool: "all", resource: "seed-marker", path: join(p.store, "seed", `${entityId}.json`), action: "create", what: "remember that this record was seeded once", outside: false, next: JSON.stringify({ at: now, seed_hash: seed.hash }) + "\n", prevHash: null });
      const proposed = seed.lines.filter((l) => l.kind === "proposed");
      if (proposed.length) {
        const id = `autowrap-seed-${seed.hash.slice(0, 16)}`;
        items.push({ tool: "all", resource: "seed-proposals", path: join(p.store, "sessions", `${id}.json`), action: "create", what: "notes that read like decisions, kept as proposals to confirm", outside: false, next: JSON.stringify({ id, type: "auto_wrap", status: "captured", confirmed: false, source: "setup-seed", entity_id: entityId, created_at: now, summary: "from your notes, not confirmed", pending_review: { decisions: proposed.map((l) => ({ decision: l.text, why: "from your notes, not confirmed" })) } }, null, 2), prevHash: null });
      }
    }
  }
  const real = realOrSelf(env.project);
  const top = gitToplevel(real);
  const linkPath = top ?? real;
  let map: { version: number; entries: MapEntry[] } = { version: 1, entries: [] };
  let mapOk = true;
  if (existsSync(p.map)) {
    try { map = JSON.parse(readFileSync(p.map, "utf8")); if (!Array.isArray(map.entries)) mapOk = false; } catch { mapOk = false; }
  }
  if (!mapOk) items.push({ tool: "all", resource: "link", path: p.map, action: "blocked", what: "the folder links file is damaged; run `npx brain-os link --check`", outside: true });
  else {
    const have = map.entries.find((e) => e.path === linkPath);
    const storeReal = join(real, ".brain");
    if (have && have.entity_id === entityId) items.push({ tool: "all", resource: "link", path: p.map, action: "keep", what: "this folder is linked", outside: true });
    else if (have) items.push({ tool: "all", resource: "link", path: p.map, action: "leave", what: `this folder is linked to "${have.entity_id}"; kept as is`, outside: true });
    else {
      const id = top ? repoIdentity(top) : null;
      if (top && !id) items.push({ tool: "all", resource: "link", path: p.map, action: "blocked", what: "Git could not read this repository's identity safely", outside: true });
      else {
        const entry: MapEntry = top ? { path: top, entity_id: entityId, store: storeReal, kind: "git", repo: id!, confirmed_at: new Date().toISOString() } : { path: real, entity_id: entityId, store: storeReal, kind: "plain", confirmed_at: new Date().toISOString() };
        items.push({ tool: "all", resource: "link", path: p.map, action: existsSync(p.map) ? "update" : "create", what: top ? `link this repository (${top}) to the BrainOS project "${entityId}"` : `link this folder to "${entityId}" as a plain folder (no Git check possible)`, outside: true, next: JSON.stringify({ version: 1, entries: [...map.entries, entry] }, null, 2) + "\n", prevHash: fileHash(p.map), mode: 0o600 });
      }
    }
  }

  // shared machine pieces
  items.push({ tool: "all", resource: "runtime", path: p.runtime, action: existsSync(join(p.runtime, "bin", "brain-os.js")) ? "keep" : "create", what: `BrainOS ${env.version} program files (read-only copy)`, outside: true });
  items.push(planFile("all", "launcher", p.launcher, launcherScript(env), `starts BrainOS ${env.version} for hooks and the MCP server`, true));

  // Setup once per computer: Claude Code's hooks go in ~/.claude/settings.json
  // as one guarded entry per event, so every window of every linked folder has
  // them; a tool the user turned off stays off.
  const reinstall = new Set(opts.reinstallHooks ?? []);
  const off = (t: Tool) => !reinstall.has(t) && offByChoice(env, t) !== null;
  let globalOk = false;
  const claudeItems: PlanItem[] = [];
  let perFolder = false;
  if (tools["claude-code"]) {
    if (off("claude-code")) claudeItems.push({ tool: "claude-code", resource: "global-hooks", path: p.globalClaude, action: "leave", what: offByChoiceLine("claude-code"), outside: true });
    else {
      const g = planHooksJson(env, "claude-code", p.globalClaude, CLAUDE_EVENTS, (ev) => globalClaudeEntry(ev), "claude", true, GLOBAL_HOOKS_WHAT);
      if (g.action === "blocked") {
        // the user's file can't be changed safely, so nothing in it changes and the per-folder entries stay
        claudeItems.push({ tool: "claude-code", resource: "global-hooks", path: g.path, action: "leave", what: GLOBAL_FALLBACK(g.what.replace(/; .*$/, "")), outside: true });
        perFolder = true;
      } else {
        globalOk = true;
        // ~/.claude can itself be a Git repository (a settings backup): the change shows there; it names no home path
        // (asked of the file setup writes: a link's target, in the target's own repository)
        const tracked = (g.action === "update" || g.action === "create") && existsSync(g.path) && gitTracksAny(dirname(g.path), basename(g.path)) === true;
        claudeItems.push({ ...g, resource: "global-hooks", scope: "laptop", laptopTool: "claude-code", verify: true, ...(tracked ? { what: `${g.what}. ${GLOBAL_TRACKED}` } : {}) });
        // only after the user-wide entries are written and verified (apply order), each folder's own entries go
        for (const f of perFolderSettings(env)) claudeItems.push(...planMigration(env, f));
      }
    }
  }
  if (tools.codex || tools.cursor || globalOk) {
    items.push(planFile("all", "dispatcher", p.dispatch, DISPATCH_SH, "fixed hook entry point for Claude Code, Codex and Cursor (never changes)", true));
    // an older build never points the hooks back at itself
    const down = routerDowngrade(env);
    if (down && !opts.allowDowngrade) items.push({ tool: "all", resource: "router", path: p.router, action: "leave", what: ROUTER_NEWER(down), outside: true });
    else items.push(planFile("all", "router", p.router, routerScript(env), "points the hooks at this BrainOS version (the only file a new version changes)", true));
  }

  if (tools["claude-code"]) {
    items.push(...claudeItems);
    if (perFolder) {
      const hooksItem = planHooksJson(env, "claude-code", p.claudeSettings, CLAUDE_EVENTS, () => claudeEntry(env), "claude", false, "start note, message marker, checkpoints, save before compaction and at the end (per-user file, not committed)");
      // a settings.local.json the repo tracks can't be hidden: say so
      const settingsTracked = existsSync(p.claudeSettings) && (hooksItem.action === "update" || hooksItem.action === "create") && gitTracksAny(env.project, relative(env.project, p.claudeSettings)) === true;
      items.push(settingsTracked ? { ...hooksItem, what: `${hooksItem.what}. Warning: Git tracks .claude/settings.local.json, so this change (it holds this computer's home path) will show in git status; don't commit it` } : hooksItem);
    }
    items.push(planMcpJson(env, "claude-code", p.mcpJson, ".mcp.json"));
    const claudeMd = planMarkedLine(join(env.project, "CLAUDE.md"), INSTRUCTION_LINE, "backstop line in CLAUDE.md");
    if (claudeMd) items.push({ ...claudeMd, tool: "claude-code" });
  }
  if (tools.codex) {
    const evs = env.codexHasSessionEnd ? [...CODEX_EVENTS, CODEX_END_EVENT] : [...CODEX_EVENTS];
    if (off("codex")) items.push({ tool: "codex", resource: "hooks", path: p.codexHooks, action: "leave", what: offByChoiceLine("codex"), outside: true });
    else items.push({ ...planHooksJson(env, "codex", p.codexHooks, evs, (ev) => ({ hooks: [{ type: "command", command: sharedCommand(env, "codex", ev) }] }), "claude", true, "shared BrainOS entries (fixed bytes; Codex asks you to approve them once)"), laptopTool: "codex" });
    const agents = planMarkedLine(join(env.project, "AGENTS.md"), INSTRUCTION_LINE, "backstop line in AGENTS.md");
    if (agents) items.push({ ...agents, tool: "codex" });
  }
  if (tools.cursor) {
    if (off("cursor")) items.push({ tool: "cursor", resource: "hooks", path: p.cursorHooks, action: "leave", what: offByChoiceLine("cursor"), outside: true });
    else items.push({ ...planHooksJson(env, "cursor", p.cursorHooks, CURSOR_EVENTS, (ev) => ({ command: sharedCommand(env, "cursor", ev) }), "cursor", true, "shared BrainOS entries (fixed bytes)"), laptopTool: "cursor" });
    // Cursor reads MCP servers only from .cursor/mcp.json or ~/.cursor/mcp.json,
    // not .mcp.json. Project scope, like Claude Code's .mcp.json: the portable
    // entry runs the launcher in ~/.config/brain-os, which serves only a folder
    // that is set up, with that folder's own store.
    items.push(planMcpJson(env, "cursor", p.cursorMcp, ".cursor/mcp.json"));
    const rule = planFile("cursor", "instruction", p.cursorRule, CURSOR_RULE, "backstop rule (no paths or personal data; may be committed)", false);
    // an edited rule is the user's now, like an edited line in CLAUDE.md
    const priorRule = rule.action === "update" && PRIOR_CURSOR_RULES.includes(readFileSync(p.cursorRule, "utf8"));
    items.push(rule.action === "update" && !priorRule ? { ...rule, action: "leave", what: "you edited the BrainOS rule; leaving it as is", next: undefined } : rule);
    // Setup's rule used to live in .cursor/rules/brain-os.mdc, the file init
    // owns. A copy there that is exactly one of setup's own texts is setup's:
    // it goes, so init can write its pointer (anything else is left alone).
    const oldRule = join(env.project, ".cursor", "rules", "brain-os.mdc");
    let oldText: string | null = null;
    try { if (lstatSync(oldRule).isFile()) oldText = readFileSync(oldRule, "utf8"); } catch { /* none */ }
    if (oldText !== null && [CURSOR_RULE, ...PRIOR_CURSOR_RULES].includes(oldText)) {
      items.push({ tool: "cursor", resource: "instruction", path: oldRule, action: "update", what: "remove BrainOS's earlier rule here (it is now .cursor/rules/brain-os-start.mdc; this name is init's)", outside: false, remove: true, prevHash: fileHash(oldRule) });
    }
  }

  // Per-user files out of Git, never by writing into a Git folder
  const mine = ledgerPaths(env);
  const store = join(real, ".brain");
  const tracked = storeTracked(store);
  items.push(planSelfIgnore(env, "all", store, tracked ? BRAIN_IGNORE_TRACKED : BRAIN_IGNORE_ALL, [BRAIN_IGNORE_ALL, BRAIN_IGNORE_TRACKED, BRAIN_IGNORE_TRACKED_PRIOR],
    tracked ? "keep your per-user BrainOS files (config.json, seed/) out of Git; the shared .brain records stay tracked" : "keep the .brain folder out of Git (it holds your own records); to share it with a team, commit it on purpose",
    mine));
  // only where BrainOS still writes a per-folder settings file (the fallback when ~/.claude/settings.json can't be changed)
  if (tools["claude-code"] && perFolder) items.push(planSelfIgnore(env, "claude-code", join(real, ".claude"), CLAUDE_IGNORE, [CLAUDE_IGNORE], "keep .claude/settings.local.json (it holds this computer's paths) out of Git", mine));
  // The portable MCP entry needs this folder's routing line and the fixed script
  if (tools["claude-code"] || tools.cursor) {
    // one line per project folder, so two projects in one repository each get their own store
    if (unsafeForTable(real) || unsafeForTable(store)) {
      for (let k = 0; k < items.length; k++) if (items[k].resource === "mcp") items[k] = { ...items[k], action: "leave", what: "no MCP entry: this folder's path has a tab or newline, which the BrainOS MCP entry can't route", next: undefined };
    } else {
      items.push(planFile("all", "mcp-entry", p.mcpSh, MCP_SH, "starts the BrainOS set up for each linked folder (fixed; used by the MCP entries)", true));
      items.push(planRouting(env, real, store));
    }
    if (process.env.BRAIN_OS_CONFIG_DIR) items.push({ tool: "all", resource: "note", path: p.mcpSh, action: "leave", what: "the MCP entry uses ~/.config/brain-os; BRAIN_OS_CONFIG_DIR is not used for it", outside: true });
  }
  // early pre-release builds: never touched, named once
  for (const f of legacyIgnorePaths(env)) items.push({ tool: "all", resource: "legacy-ignore", path: f, action: "leave", what: legacyIgnoreNote(f), outside: true });

  // Symlinks: act on the real path and keep the link; a real path
  // outside the project is shown as outside; two names for one file are one item;
  // a .brain that resolves outside the project is never written through.
  const projectReal = realOrSelf(env.project);
  const seen = new Set<string>();
  for (let k = 0; k < items.length; k++) {
    const it = items[k];
    if (it.resource === "runtime" || it.resource === "store") continue;
    // a link to a missing file or folder anywhere on the way: setup won't create anything through it
    const dangling = danglingOnPath(it.path);
    if (dangling && (it.next !== undefined || it.remove)) {
      items[k] = { ...it, action: "blocked", what: `${dangling} is a link to something that doesn't exist; setup won't create files through it. Remove or fix the link, then run setup again.`, next: undefined, remove: undefined };
      continue;
    }
    const real = realTarget(it.path);
    const writes = it.next !== undefined || it.remove === true;
    // A project file whose real path leaves the project is someone else's file
    // (another repository's Git config, ~/.gitconfig): never written through.
    // Machine files are outside by design.
    const projectFile = within(it.path, env.project) || within(it.path, projectReal);
    // judged where the file lands, even when its folders don't exist yet (a linked .cursor, a new rules/)
    const lands = nearestReal(real);
    const name = relative(env.project, it.path) || it.path;
    if (writes && projectFile && !within(lands, projectReal)) {
      items[k] = { ...it, path: lands, action: "leave", what: `${name} is a link to ${lands}, outside this project; setup won't write through it`, outside: true, next: undefined, remove: undefined, refused: true };
      continue;
    }
    if (writes && inGitFolder(real)) {
      items[k] = { ...it, path: lands, action: "leave", what: `${name} leads into a Git folder (${lands}); setup never writes there`, outside: !within(lands, projectReal), next: undefined, remove: undefined, refused: true };
      continue;
    }
    if (writes) {
      if (seen.has(real)) { items.splice(k--, 1); continue; }
      seen.add(real);
    }
    items[k] = { ...it, path: real, outside: it.outside || !within(real, projectReal) };
  }
  if (existsSync(p.store) && !within(realOrSelf(p.store), projectReal)) {
    items.push({ tool: "all", resource: "store", path: realOrSelf(p.store), action: "blocked", what: "this project's .brain is a link to a folder outside the project; setup won't write through it", outside: true });
  }

  const blocked = items.some((i) => i.action === "blocked");
  const noop = !blocked && items.every((i) => i.action === "keep" || i.action === "adopt" || i.action === "leave");
  return { env, tools, items, captureMessages: { value, stored, askNotice }, storeExists, entityId, noop, blocked, seed };
}

// ── Plan text ────────────────────────────────────────────────────

/** Hook settings files: their preview lists the exact lines. */
const SHOWS_LINES = new Set(["global-hooks", "hooks-migrate", "hooks"]);

/** Plan text for the user-wide Claude Code entries. */
export const GLOBAL_HOOKS_WHAT = "BrainOS's Claude Code hooks for every folder on this computer: start note, message marker, checkpoints, save before compaction and at the end. In a folder not linked to BrainOS they stop at once and print nothing";
export const GLOBAL_FALLBACK = (why: string) => `not changed (${why}); BrainOS keeps its Claude Code hooks in this folder's .claude/settings.local.json instead`;
export const GLOBAL_TRACKED = "Git tracks this file, so the change will show in that repository; the lines hold no personal paths";
export const ROUTER_NEWER = (down: string) => `BrainOS's hooks already run a newer BrainOS (${down}); this older version leaves them on it. Run setup with the newer version, or pass --allow-downgrade`;

/** What the user-wide hook costs, said before the user agrees. */
export const GLOBAL_HOOK_COSTS = [
  "What the Claude Code hook does in each folder:",
  "  - in a folder linked to BrainOS: a start note of up to about 3.6 KB when a session starts, and one short marker line (\"BrainOS ✓\" and 8 letters) on each message you send;",
  "  - in any other folder: it stops at once, writes nothing and prints nothing;",
  "  - reading a finished session uses up to 20 model calls a day per project (you can change the limit), on your own Claude Code plan.",
  "The hook adds nothing to your shell files and creates no file in any repository. To turn it off everywhere: npx brain-os setup --remove --everywhere",
];

/** A line diff ("+ added", "- removed"; unchanged lines left out), for the preview. */
export function exactLines(before: string, after: string, context = 0): string[] {
  const a = before === "" ? [] : before.replace(/\n$/, "").split("\n");
  const b = after === "" ? [] : after.replace(/\n$/, "").split("\n");
  if (a.length * b.length > 4_000_000) return [...a.map((l) => `- ${l}`), ...b.map((l) => `+ ${l}`)];
  if (context > 0) {
    // unchanged lines near a change are shown ("  "), so each change reads in place; "…" marks a gap
    const all = diffAll(a, b);
    const near = all.map((_, k) => all.slice(Math.max(0, k - context), k + context + 1).some((x) => x[0] !== " "));
    const out: string[] = [];
    all.forEach((l, k) => { if (near[k]) out.push(l); else if (out.length && out[out.length - 1] !== "…") out.push("…"); });
    if (out[out.length - 1] === "…") out.pop();
    return out;
  }
  return diffAll(a, b).filter((l) => l[0] !== " ");
}
function diffAll(a: string[], b: string[]): string[] {
  // longest common subsequence, then walk it
  const n = a.length, m = b.length;
  const L: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out: string[] = [];
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) { out.push(`  ${a[i]}`); i++; j++; }
    else if (j < m && (i >= n || L[i][j + 1] >= L[i + 1][j])) out.push(`+ ${b[j++]}`);
    else out.push(`- ${a[i++]}`);
  }
  return out;
}

const VERB: Record<Action, string> = { create: "create", keep: "unchanged", update: "change", adopt: "keep yours", leave: "leave as is", blocked: "BLOCKED" };

export function renderPlan(plan: Plan): string {
  const out: string[] = [];
  out.push(`BrainOS setup for ${plan.env.project}`);
  if (plan.noop) {
    out.push("Everything is already set up. Nothing to change.");
    // a tool the user turned off is named, so "nothing to change" never hides it
    for (const i of plan.items) if (i.action === "leave" && (["claude-code", "codex", "cursor"] as Tool[]).some((t) => i.what === offByChoiceLine(t))) out.push(i.what);
    return out.join("\n");
  }
  const blocks: Array<[string, (i: PlanItem) => boolean]> = [
    ["This project and this computer", (i) => i.tool === "all"],
    ...(["claude-code", "codex", "cursor"] as Tool[]).map((t) => [TOOL_LABEL[t], (i: PlanItem) => i.tool === t] as [string, (i: PlanItem) => boolean]),
  ];
  for (const [title, pick] of blocks) {
    const rows = plan.items.filter(pick);
    if (!rows.length) continue;
    out.push("", `${title}:`);
    for (const i of rows) {
      out.push(`  - ${VERB[i.action]}: ${i.path}${i.outside ? " (outside this project)" : ""}\n      ${i.what}`);
      // settings files show the exact lines that change, not a summary
      if (i.before !== undefined && (i.next !== undefined || i.remove) && SHOWS_LINES.has(i.resource)) out.push(...exactLines(i.before, i.remove ? "" : i.next ?? "", 2).map((l) => `        ${l}`));
    }
  }
  if (plan.items.some((i) => i.resource === "global-hooks" && (i.action === "create" || i.action === "update"))) out.push("", ...GLOBAL_HOOK_COSTS);
  for (const t of ["claude-code", "codex", "cursor"] as Tool[]) if (!plan.tools[t]) out.push(`${TOOL_LABEL[t]}: not installed, skipped`);
  if (plan.seed) out.push("", ...renderSeed(plan.seed));
  return out.join("\n");
}
