// `brain-os setup` interactive flow. The notice and the closing message are fixed text, kept
// as constants and compared byte for byte in tests.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { buildPlan, renderPlan, paths, TOOL_LABEL, detectTools, gitVisibility, isOurLauncherCommand, isOurClaudeEntry, isBrainOsMachineFile, isOurGlobalEntry, offByChoice, offByChoiceLine, ourGlobalEntries, readLaptopState, routerTarget, compareVersions, type Plan, type PlanOptions, type SetupEnv } from "./plan.js";
import { applyPlan, pendingRecovery, installId, installDir, forgetLegacyIgnore, acquireSetupLock, ledgerFile, writeDurable, setRemovedByUser, clearRemovedByUser, type InstallLedger } from "./apply.js";
import { installRuntime } from "./runtime.js";
import { NOT_YET, type Tool } from "../utils/start-pack.js";
import { newerCached, CHECK_VERSION } from "../utils/update-check.js";

const hasOurGlobal = (env: SetupEnv, t: Tool) => (ourGlobalEntries(env, t) ?? 0) > 0;
const SETUP_COMMAND = "npx brain-os setup";

/** Fixed text: a test pins its exact bytes. */
export const MESSAGE_COPIES_NOTICE = `**Local message copies: on**

BrainOS temporarily saves your messages on this computer to recover work after crashes. Copies aren't sent to BrainOS Cloud.

Sensitive messages are filtered where possible, but detection isn't perfect. Copies are removed after a successful save or expire after 7 days.

Turn this off now by choosing **n**, or later with \`npx brain-os setup --message-copies off\`.`;

/** Fixed text: a test pins its exact bytes. */
export const CLOSING_MESSAGE = `BrainOS is set up. ✓

Building something with BrainOS? We'd love to hear about it:
https://brainos-hq.com/feedback

If BrainOS helps your work, consider giving us a GitHub star. It helps more developers discover BrainOS:
https://github.com/brainOS-HQ/brain-os`;
export const CLOSING_MESSAGE_ID = "closing-2026-11-18";

export const STATUS_LINE: Record<Tool, string> = {
  "claude-code": "Claude Code: ready",
  codex: "Codex: ready after you approve the BrainOS hooks (Codex asks on its next start; choose Trust)",
  // Cursor loads a project's MCP server only after the user approves it; setup
  // never writes that approval (as for Codex trust).
  cursor: "Cursor: ready after you approve the BrainOS MCP server (Cursor asks in a new chat, or run `cursor-agent mcp enable brain-os`)",
};

/** Ask Git what it shows of the per-user files; name anything visible, and anything it couldn't check. */
function warnVisible(env: SetupEnv, plan: Plan, io: SetupIO): void {
  let r: { visible: string[]; unknown: string[] } = { visible: [], unknown: [] };
  try { r = gitVisibility(env, plan.tools); } catch { return; }
  if (r.visible.length) {
    const one = r.visible.length === 1;
    io.say("");
    io.say(`Warning: Git still shows ${r.visible.join(", ")} in this project (a rule in a .gitignore, a link, or a tracked file keeps ${one ? "it" : "them"} visible). Don't commit ${one ? "it: it belongs" : "them: they belong"} to this computer.`);
  }
  if (r.unknown.length) io.say(`Couldn't check what Git shows for ${r.unknown.join(", ")}.`);
}

/** Early pre-release builds' exclude block: name it once, then forget it. */
function noteLegacy(env: SetupEnv, plan: Plan, io: SetupIO): void {
  const legacy = plan.items.filter((i) => i.resource === "legacy-ignore");
  if (!legacy.length) return;
  // a no-op plan prints no items, so the note is said here
  if (plan.noop) for (const i of legacy) io.say(i.what);
  forgetLegacyIgnore(paths(env).cfg, env.project);
}

/** The store, or every chosen tool's project files, left because of a link out of the project or a Git folder. */
export function notSetUpHere(plan: Plan): string | null {
  const refused = plan.items.filter((i) => i.refused);
  if (!refused.length) return null;
  const store = refused.find((i) => i.tool === "all");
  if (store) return store.what;
  const chosen = (["claude-code", "codex", "cursor"] as Tool[]).filter((t) => plan.tools[t]);
  const projectItems = (t: Tool) => plan.items.filter((i) => i.tool === t && ["mcp", "hooks", "instruction"].includes(i.resource) && (i.refused || !i.outside));
  const allLeft = chosen.length > 0 && chosen.every((t) => { const its = projectItems(t); return its.length > 0 && its.every((i) => i.refused); });
  return allLeft ? refused[0].what : null;
}
/** A tool whose project files were all left: its status line says so instead of "ready". */
function toolLeft(plan: Plan, t: Tool): string | null {
  const its = plan.items.filter((i) => i.tool === t && ["mcp", "hooks", "instruction"].includes(i.resource) && (i.refused || !i.outside));
  return its.length && its.every((i) => i.refused) ? its[0].what : null;
}

export interface SetupIO {
  ask(question: string): Promise<string>;
  say(line: string): void;
  bold?: boolean;
}

const bold = (text: string, on: boolean) => text.replace(/\*\*(.+?)\*\*/g, on ? "\u001b[1m$1\u001b[22m" : "$1");

export async function runSetup(env: SetupEnv, opts: PlanOptions & { packageRoot: string; artifactFull: string }, io: SetupIO): Promise<number> {
  const p = paths(env);
  if (pendingRecovery(p.cfg, env.project)) io.say("An earlier setup was interrupted; it will be rolled back first.");
  // entries the user took out by hand are recorded as off by their choice before anything is planned
  noteRemovedByUser(env);
  let plan: Plan = buildPlan(env, opts);
  io.say(renderPlan(plan));
  // Nothing of use can be set up here: never "set up ✓"
  const cant = notSetUpHere(plan);
  if (cant) { io.say(""); io.say(`BrainOS is not set up here: ${cant}. Nothing was changed.`); return 1; }
  if (plan.noop) {
    // --reinstall-hooks with the entries already there: the flag still goes
    for (const t of opts.reinstallHooks ?? []) if (hasOurGlobal(env, t)) clearRemovedByUser(env, t);
    warnVisible(env, plan, io); noteLegacy(env, plan, io); return 0;
  }
  if (plan.blocked) return 1;
  if (plan.captureMessages.askNotice) {
    io.say("");
    io.say(bold(MESSAGE_COPIES_NOTICE, !!io.bold));
    io.say("");
    const keep = (await io.ask("Keep local message copies on? [Y/n] ")).trim().toLowerCase();
    if (keep === "n" || keep === "no") {
      plan = buildPlan(env, { ...opts, messageCopies: "off" });
      io.say("");
      io.say(renderPlan(plan));
      if (plan.noop) return 0;
    }
  }
  const go = (await io.ask("Apply these changes? [y/N] ")).trim().toLowerCase();
  if (go !== "y" && go !== "yes") { io.say("Nothing was changed."); return 0; }

  if (plan.items.some((i) => i.resource === "runtime" && i.action === "create")) installRuntime(opts.packageRoot, p.runtime, opts.artifactFull);
  // the launchers in use before this run: kept, since open sessions may still use them
  const inUse = launchersInUse(env);
  const r = applyPlan(plan);
  if (r.status !== "applied") { io.say(r.message); return r.status === "noop" ? 0 : 1; }
  for (const t of opts.reinstallHooks ?? []) clearRemovedByUser(env, t);
  const pruned = pruneRuntimes(env, [p.launcher, ...inUse]);
  if (pruned.length) io.say(PRUNED(pruned.length));

  // Verify: commands verified now; client activation is confirmed by the first start
  const self = spawnSync("/bin/sh", [p.launcher, "--self-test"], { encoding: "utf8", timeout: 5000 });
  if (self.status !== 0) { io.say(`Setup wrote its files, but the BrainOS launcher check failed: ${self.stdout.trim() || "no answer"}. Run setup again.`); return 1; }
  io.say("");
  for (const t of ["claude-code", "codex", "cursor"] as Tool[]) {
    const left = plan.tools[t] ? toolLeft(plan, t) : null;
    const offLine = plan.tools[t] && plan.items.some((i) => i.tool === t && (i.resource === "hooks" || i.resource === "global-hooks") && i.action === "leave" && i.what === offByChoiceLine(t)) ? offByChoiceLine(t) : null;
    io.say(!plan.tools[t] ? `${TOOL_LABEL[t]}: not installed, skipped` : offLine ?? (left ? `${TOOL_LABEL[t]}: not set up here (${left})` : STATUS_LINE[t]));
  }
  warnVisible(env, plan, io);
  noteLegacy(env, plan, io);

  // Closing message: once per computer, only after a successful apply.
  const stateFile = join(p.cfg, "state.json");
  const state = readLaptopState(env);
  const shown = state.closing_message_shown ?? null;
  if (!shown) {
    const { writeFileSync, mkdirSync } = await import("node:fs");
    mkdirSync(p.cfg, { recursive: true });
    // the other keys (the "off by your choice" flags) are kept
    writeFileSync(stateFile, JSON.stringify({ ...state, closing_message_shown: CLOSING_MESSAGE_ID }), { mode: 0o600 });
    io.say("");
    io.say(CLOSING_MESSAGE);
  }
  return 0;
}


/**
 * `setup --check`, with a verdict for the exit code. "working (confirmed)"
 * only with a start seen after the last apply. ok is false when something is broken (not set up, the commands fail, or files differ from
 * what setup writes). "activation pending" is not broken: it waits for the
 * first start in that tool.
 */
export function checkSetupStatus(env: SetupEnv): { lines: string[]; ok: boolean } {
  const out: string[] = [];
  let broken = false;
  checkInto(env, out, () => { broken = true; });
  return { lines: out, ok: !broken };
}

export function checkSetup(env: SetupEnv): string[] {
  return checkSetupStatus(env).lines;
}

/**
 * The BrainOS this folder's MCP server runs (the program copy its routing line
 * names), else the one its hooks run, else the one running setup. With the
 * folder of that copy, for the update check. After an undo on a computer with
 * another set-up project the shared hooks may run a newer copy than the MCP
 * server, so the routing line comes first.
 */
export function installedVersion(env: SetupEnv): { version: string; root?: string } {
  for (const launcher of [mcpRouteLauncher(env), hookLauncher(env)]) {
    const aid = aidOf(launcher ?? "");
    if (!aid) continue;
    const root = join(paths(env).cfg, "runtime", aid);
    try {
      const v = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version?: unknown }).version;
      if (typeof v === "string") return { version: v, root };
    } catch { /* gone or unreadable: try the next */ }
  }
  return { version: env.version };
}

/** The launcher this folder's line in the routing table names, or null. */
function mcpRouteLauncher(env: SetupEnv): string | null {
  let folder = env.project;
  try { folder = realpathSync(env.project); } catch { /* missing right now */ }
  try {
    for (const line of readFileSync(paths(env).routing, "utf8").split("\n")) { const [f, l] = line.split("\t"); if (l && (f === folder || f === env.project)) return l; }
  } catch { /* none */ }
  return null;
}

/** `--check`'s version line: the running version, and a newer one from today's cached check (never the network). */
export function versionLine(env: SetupEnv): string {
  const { version, root } = installedVersion(env);
  return CHECK_VERSION(version, newerCached({ home: env.home, version, ...(root ? { packageRoot: root } : {}) }));
}

function checkInto(env: SetupEnv, out: string[], markBroken: () => void): void {
  const p = paths(env);
  out.push(versionLine(env));
  const id = installId(env.project);
  const dir = installDir(p.cfg, id);
  let ledger: { runs?: string[] } | null = null;
  try { ledger = JSON.parse(readFileSync(join(dir, "ledger.json"), "utf8")); } catch { /* not set up */ }
  if (!ledger?.runs?.length) { out.push("BrainOS is not set up for this folder. Run `npx brain-os setup`."); markBroken(); return; }
  let appliedAt = 0;
  try { appliedAt = statSync(join(dir, "receipts", `${ledger.runs.at(-1)}.json`)).mtimeMs; } catch { /* unknown */ }
  const plan = buildPlan(env);
  const self = spawnSync("/bin/sh", [p.launcher, "--self-test"], { encoding: "utf8", timeout: 5000 });
  // the files this folder's hooks and MCP server go through: the shared scripts
  // setup writes, the launcher the router names and the one this folder's route names
  const via = plan.items.filter((i) => i.resource === "dispatcher" || i.resource === "router" || i.resource === "mcp-entry").map((i) => i.path);
  const routed = [routerTarget(p.router)?.launcher, mcpRouteLauncher(env)].filter((x): x is string => !!x);
  const missing = [...new Set([...via, ...routed])].filter((f) => !existsSync(f));
  const commandsOk = self.status === 0 && missing.length === 0;
  if (commandsOk) out.push("Commands: verified");
  else if (self.status !== 0) { out.push(`Commands: not working (${self.stdout.trim() || "launcher missing"}); run setup again`); markBroken(); }
  else { out.push(`Commands: not working (missing: ${missing.join(", ")}); run setup again`); markBroken(); }
  const pending: Record<Tool, string> = {
    "claude-code": "start a new Claude Code session in this folder",
    codex: "start Codex in this folder and approve the BrainOS hooks (choose Trust)",
    cursor: "open a new Cursor chat in this folder",
  };
  for (const t of ["claude-code", "codex", "cursor"] as Tool[]) {
    if (!plan.tools[t]) { out.push(`${TOOL_LABEL[t]}: not installed`); continue; }
    let at = 0;
    try { at = Date.parse((JSON.parse(readFileSync(join(dir, "activation", `${t}.json`), "utf8")) as { at?: string }).at ?? ""); } catch { /* none yet */ }
    if (!commandsOk) { out.push(`${TOOL_LABEL[t]}: commands not working; run setup again`); continue; }
    out.push(at && at >= appliedAt - 1000 ? `${TOOL_LABEL[t]}: working (confirmed)` : `${TOOL_LABEL[t]}: commands verified; activation pending: ${pending[t]}`);
  }
  // setup once per computer: off by choice, entries an older BrainOS added, an older router, Node moved, each tool's "not yet"
  const laptop = laptopLines(env);
  out.push(...laptop);
  if (laptop.some((l) => /added by an older BrainOS|^Node moved/.test(l))) markBroken();
  if (!plan.noop) { out.push("Some BrainOS files differ from what setup would write; run `npx brain-os setup` to see them."); markBroken(); }
}

/** True when a hooks file's event list holds an entry `ours` accepts. */
function entryIn(file: string, ours: (x: unknown) => boolean, event: string): boolean {
  try {
    const doc = JSON.parse(readFileSync(file, "utf8")) as { hooks?: Record<string, unknown> };
    const list = doc?.hooks?.[event];
    return Array.isArray(list) && list.some(ours);
  } catch { return false; }
}

/**
 * For each tool whose user-wide entries BrainOS installed (laptop ledger) and
 * that are gone now, record "off by your choice". Run by setup and
 * `--refresh`; never on a fresh computer. `--check` only reports it (read-only).
 */
export function noteRemovedByUser(env: SetupEnv): void {
  const gone = (["claude-code", "codex", "cursor"] as Tool[]).filter((t) => offByChoice(env, t) === "detected");
  try { setRemovedByUser(env, gone); } catch { /* recorded next time */ }
}

/** `--check` lines. */
export const CHECK_TEXT = {
  olderEntry: (file: string) => `Claude Code: ${file} still has BrainOS hook entries (added by an older BrainOS); the entry in ~/.claude/settings.json already covers this folder. Run \`${SETUP_COMMAND}\` to take them out.`,
  olderRouter: (version: string) => `BrainOS's hooks run an older BrainOS (${version}; added by an older BrainOS). Run \`${SETUP_COMMAND}\` with this version.`,
  nodeMoved: (node: string) => `Node moved, run setup: the Node the hooks were set up with (${node}) is gone, so they run with the first node on your PATH, or not at all when there is none. Run \`${SETUP_COMMAND}\`.`,
};

/**
 * `--check` lines for setup once per computer: off by your choice, entries an
 * older BrainOS added, an older router, Node moved, and each tool's "not yet".
 */
export function laptopLines(env: SetupEnv): string[] {
  const T = CHECK_TEXT;
  const p = paths(env);
  const out: string[] = [];
  const tools: Tool[] = ["claude-code", "codex", "cursor"];
  for (const t of tools) if (offByChoice(env, t)) out.push(offByChoiceLine(t));
  // an older build still writes per-folder entries: name them
  const global = entryIn(p.globalClaude, (x) => isOurGlobalEntry(x, "claude-code"), "SessionStart");
  if (global && entryIn(p.claudeSettings, (x) => isOurClaudeEntry(x, env), "SessionStart")) out.push(T.olderEntry(p.claudeSettings));
  const rt = routerTarget(p.router);
  if (rt?.version && compareVersions(rt.version, env.version) === -1) out.push(T.olderRouter(rt.version));
  // the pinned Node is gone; the launcher runs the first absolute-path node instead
  if (rt) {
    let node: string | null = null;
    try { node = /^node='((?:[^'\n]|'\\'')+)'$/m.exec(readFileSync(rt.launcher, "utf8"))?.[1]?.replace(/'\\''/g, "'") ?? null; } catch { /* none */ }
    let ok = false;
    try { ok = !!node && (statSync(node).mode & 0o111) !== 0; } catch { ok = false; }
    if (node && !ok) out.push(T.nodeMoved(node));
  }
  // a tool's "not yet" only where that tool is installed
  const installed = { ...detectTools(env.home), ...(env.tools ?? {}) } as Record<Tool, boolean>;
  for (const t of tools) if (installed[t] && NOT_YET[t]) out.push(NOT_YET[t]!);
  return out;
}

/**
 * `setup --refresh`: after an update, program files only: this build's
 * runtime copy, its launcher and router.sh. Never a settings file: when
 * anything else would change, it changes nothing and says to run setup (which
 * asks first).
 */
export function refreshPlanOk(plan: Plan): { ok: boolean; other: string[] } {
  const PROGRAM = new Set(["runtime", "launcher", "router", "dispatcher", "mcp-entry", "routing"]);
  const other = plan.items.filter((i) => (i.action === "create" || i.action === "update" || i.action === "blocked") && !PROGRAM.has(i.resource)).map((i) => i.path);
  return { ok: other.length === 0, other };
}
/** `--refresh` lines. */
export const REFRESH_TEXT = {
  notSetUp: `BrainOS is not set up for this folder. Run \`${SETUP_COMMAND}\` first.`,
  notRefreshed: (other: string[]) => `Not refreshed: more than program files would change (${other.join(", ")}). Run \`${SETUP_COMMAND}\`, which shows the changes and asks first.`,
  already: "The hooks already run this BrainOS.",
  done: (version: string) => `The hooks now run BrainOS ${version}. Settings files were not changed.`,
};
export function runRefresh(env: SetupEnv, opts: PlanOptions & { packageRoot: string; artifactFull: string }, say: (l: string) => void): number {
  const T = REFRESH_TEXT;
  const p = paths(env);
  noteRemovedByUser(env);
  if (!existsSync(join(installDir(p.cfg, installId(env.project)), "ledger.json"))) { say(T.notSetUp); return 1; }
  const plan = buildPlan(env, { ...opts, noSeed: true });
  const check = refreshPlanOk(plan);
  if (!check.ok) { say(T.notRefreshed(check.other)); return 1; }
  const down = plan.items.find((i) => i.resource === "router" && i.action === "leave");
  if (down) { say(down.what); return 1; }
  if (plan.noop) { say(T.already); return 0; }
  if (plan.items.some((i) => i.resource === "runtime" && i.action === "create")) installRuntime(opts.packageRoot, p.runtime, opts.artifactFull);
  const inUse = launchersInUse(env);
  const r = applyPlan(plan);
  if (r.status !== "applied") { say(r.message); return 1; }
  const pruned = pruneRuntimes(env, [p.launcher, ...inUse]);
  if (pruned.length) say(PRUNED(pruned.length));
  say(T.done(env.version));
  return 0;
}

// ── Older program copies ────────────────────────────────────────────────────

export const PRUNED = (n: number) => `Removed ${n} older BrainOS program ${n === 1 ? "copy" : "copies"}: not the current or the previous one, and none written in the last 14 days.`;

/** Launchers younger than this are never pruned: a session open across two reruns may still name one. */
export const KEEP_LAUNCHER_MS = 14 * 86_400_000;
const aidOf = (launcher: string): string | null => /\/launchers\/([0-9a-f]{32})-[0-9a-f]{12}\.sh$/.exec(launcher)?.[1] ?? null;

function launcherOf(command: unknown): string | null {
  const m = typeof command === "string" ? /^(?:exec )?\/bin\/sh '((?:[^'\n]|'\\'')+)' hook --tool (?:[a-z-]+|"\$1")$/.exec(command) : null;
  return m ? m[1].replace(/'\\''/g, "'") : null;
}

/** The launcher this project's hooks run: the Claude Code entry's, else the router's (Codex and Cursor). */
export function hookLauncher(env: SetupEnv, opts: { router?: boolean } = {}): string | null {
  const p = paths(env);
  try {
    const doc = JSON.parse(readFileSync(p.claudeSettings, "utf8")) as { hooks?: Record<string, Array<{ hooks?: Array<{ command?: unknown }> }>> };
    for (const e of doc.hooks?.SessionStart ?? []) for (const h of e.hooks ?? []) if (isOurLauncherCommand(h.command, env, "claude-code")) return launcherOf(h.command);
  } catch { /* none */ }
  if (opts.router === false) return null;
  try {
    for (const line of readFileSync(p.router, "utf8").split("\n")) { const l = launcherOf(line); if (l) return l; }
  } catch { /* none */ }
  return null;
}

/**
 * Every launcher something may still run, read before a rerun: this
 * project's own previous one (the newest other launcher in its install
 * ledger), its Claude Code hook entry, the machine-wide router (Codex and
 * Cursor hooks of every project) and every folder's MCP route.
 */
export function launchersInUse(env: SetupEnv): string[] {
  const p = paths(env);
  const out = new Set<string>();
  // this project's own previous launcher: its Claude Code hook entry, else its
  // MCP route, else the newest other launcher in its install ledger
  let own = hookLauncher(env, { router: false });
  const folder = (() => { try { return realpathSync(env.project); } catch { return env.project; } })();
  const routes: Array<[string, string]> = [];
  try {
    for (const line of readFileSync(p.routing, "utf8").split("\n")) { const [f, l] = line.split("\t"); if (f && l) routes.push([f, l]); }
  } catch { /* none */ }
  if (!own) own = routes.find(([f]) => f === folder || f === env.project)?.[1] ?? null;
  if (!own) {
    try {
      const ledger = JSON.parse(readFileSync(ledgerFile(installDir(p.cfg, installId(env.project))), "utf8")) as InstallLedger;
      let newest: { path: string; at: number } | null = null;
      for (const [path, e] of Object.entries(ledger.entries ?? {})) {
        if (e.resource !== "launcher" || path === p.launcher) continue;
        let at = 0;
        try { at = statSync(path).mtimeMs; } catch { continue; }
        if (!newest || at >= newest.at) newest = { path, at };
      }
      if (newest) own = newest.path;
    } catch { /* not set up yet */ }
  }
  if (own) out.add(own);
  // and everything other projects may run: the router (Codex and Cursor hooks) and every folder's MCP route
  try { for (const line of readFileSync(p.router, "utf8").split("\n")) { const l = launcherOf(line); if (l) out.add(l); } } catch { /* none */ }
  for (const [, l] of routes) out.add(l);
  return [...out];
}

/**
 * Each setup rerun after a program change installs a new program copy. After
 * a rerun this project keeps the launchers (and runtimes) in `keep`: the
 * current one and the one the hooks used before, plus any written in the last
 * 14 days. Older launchers in this project's ledger go, with their runtimes,
 * unless another project on this computer still uses that artifact. A launcher
 * whose bytes are not BrainOS's own is left. Returns the artifact ids whose
 * runtime was removed.
 */
export function pruneRuntimes(env: SetupEnv, keep: string[]): string[] {
  const p = paths(env);
  const dir = installDir(p.cfg, installId(env.project));
  const keepAids = new Set(keep.map(aidOf).filter((x): x is string => !!x));
  const removed: string[] = [];
  let release: (() => void) | null = null;
  try {
    release = acquireSetupLock(p.cfg, `prune-${process.pid}-${Date.now()}`);
    const ledger = JSON.parse(readFileSync(ledgerFile(dir), "utf8")) as InstallLedger;
    // artifacts another install's ledger still names
    const others = new Set<string>();
    try {
      for (const d of readdirSync(join(p.cfg, "installs"))) {
        if (d === installId(env.project)) continue;
        try {
          const l = JSON.parse(readFileSync(ledgerFile(join(p.cfg, "installs", d)), "utf8")) as InstallLedger;
          for (const e of Object.values(l.entries ?? {})) if (e.resource === "launcher") { const a = aidOf(e.path); if (a) others.add(a); }
        } catch { /* not a ledger */ }
      }
    } catch { /* none */ }
    let changed = false;
    for (const [path, e] of Object.entries(ledger.entries)) {
      if (e.resource !== "launcher") continue;
      const aid = aidOf(path);
      if (!aid || keepAids.has(aid) || others.has(aid)) continue;
      if (!path.startsWith(join(p.cfg, "launchers") + "/")) continue;
      try { if (Date.now() - statSync(path).mtimeMs < KEEP_LAUNCHER_MS) continue; } catch { /* gone: its entry goes */ }
      let text: string | null = null;
      try { text = readFileSync(path, "utf8"); } catch { /* already gone */ }
      if (text !== null && !isBrainOsMachineFile("launcher", text)) continue; // hand-edited: the user's
      try { if (text !== null) rmSync(path, { force: true }); } catch { continue; }
      delete ledger.entries[path];
      changed = true;
      // the runtime goes unless some launcher still on disk uses it
      let stillUsed = false;
      try { stillUsed = readdirSync(join(p.cfg, "launchers")).some((f) => f.startsWith(`${aid}-`)); } catch { /* none */ }
      const rt = join(p.cfg, "runtime", aid);
      if (!stillUsed && existsSync(rt)) {
        try {
          // folders only, never through a link: rmSync needs write access to each folder, not to the files
          const open = (d: string) => { try { if (!lstatSync(d).isSymbolicLink() && lstatSync(d).isDirectory()) chmodSync(d, 0o755); } catch { /* gone */ } };
          open(rt);
          for (const f of readdirSync(rt, { recursive: true })) open(join(rt, String(f)));
          rmSync(rt, { recursive: true, force: true });
          removed.push(aid);
        } catch { /* left; --remove takes it later */ }
      }
    }
    if (changed) writeDurable(ledgerFile(dir), JSON.stringify(ledger, null, 2));
  } catch { /* busy or no ledger: nothing pruned this time */ } finally { release?.(); }
  return removed;
}
