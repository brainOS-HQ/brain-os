// `brain-os setup --remove`: takes out
// exactly what setup added for this project and keeps everything else. Shared
// files (the folder links, ~/.codex/hooks.json, ~/.cursor/hooks.json) lose only
// this project's entries, and the machine-wide pieces are removed only when no
// other project still uses them. The store (.brain) is never removed. Runs
// through the same lock, journal and no-overwrite replacement as apply.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, readFileSync, readdirSync, realpathSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildPlan, entityIdFor, paths, mcpEntry, isOurLauncherCommand, isOurClaudeEntry, isBrainOsMachineFile, routerFor, INSTRUCTION_LINE, PRIOR_INSTRUCTION_LINES, legacyIgnoreNote, globalHooksFile, ourGlobalEntries, readLaptopLedger, offByChoice, perFolderClaudeRemovals, TOOL_LABEL, type Plan, type PlanItem, type SetupEnv } from "./plan.js";
import { acquireSetupLock, applyPlan, baselineDir, installDir, installId, ledgerFile, setupPath, usedByOtherInstall, stripOurGlobalEntries, setRemovedByUser, forgetLaptopTool, hooksFileTool, type ApplyResult, type InstallLedger, type LedgerEntry } from "./apply.js";
import type { Tool } from "../utils/start-pack.js";
import { gitToplevel } from "../utils/workspace-map.js";

const hashOf = (p: string): string | null => { try { return createHash("sha256").update(readFileSync(p)).digest("hex"); } catch { return null; } };
const canon = (v: unknown): string => JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x));
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Serialise like the original; null when a round trip would change bytes. */
function styleOf(text: string, value: unknown): ((v: unknown) => string) | null {
  const m = /\n([ \t]+)\S/.exec(text);
  const ind = m ? (m[1].startsWith("\t") ? "\t" : m[1].length) : /\n./.test(text.trimEnd()) ? 2 : undefined;
  const nl = text.endsWith("\n") ? "\n" : "";
  const ser = (v: unknown) => JSON.stringify(v, null, ind) + nl;
  return ser(value) === text ? ser : null;
}

function otherInstalls(cfg: string, mine: string): number {
  try {
    return readdirSync(join(cfg, "installs")).filter((d) => d !== mine && (() => {
      try { return ((JSON.parse(readFileSync(join(cfg, "installs", d, "ledger.json"), "utf8")) as { runs?: string[] }).runs ?? []).length > 0; } catch { return false; }
    })()).length;
  } catch { return 0; }
}

/**
 * The remove plan is driven by this project's install ledger:
 * what setup recorded, at the real paths it wrote, whatever version wrote it.
 *  - unchanged since setup and created by it → delete;
 *  - unchanged since setup and replaced by it → the exact baseline bytes back;
 *  - changed since → take out only BrainOS's own entries, keeping the file's style;
 *  - adopted (the user's own) → untouched; inside the store → never touched;
 *  - a machine-wide file another project still uses → kept.
 */
export function buildRemovePlan(env: SetupEnv): { plan: Plan; shared: boolean; notes: string[]; leftAsIs: string[]; handOver: string[]; heir?: string | null } {
  const p = paths(env);
  const base = buildPlan(env, { noSeed: true });
  const mine = installId(env.project);
  const dir = installDir(p.cfg, mine);
  const shared = otherInstalls(p.cfg, mine) === 0;
  const items: PlanItem[] = [];
  const notes: string[] = [];
  const leftAsIs: string[] = [];
  const handOver: string[] = []; // files this project created that another project still uses
  const ledger = readLedger(dir);
  if (!ledger) return { plan: { ...base, items, noop: true, blocked: false }, shared, notes: ["No BrainOS setup record was found for this folder."], leftAsIs, handOver: [] };
  let storeReal = join(env.project, ".brain");
  try { storeReal = realpathSync.native(storeReal); } catch { /* none */ }
  const inStore = (path: string) => path === storeReal || path.startsWith(storeReal + "/");

  /** Drop BrainOS entries from a hooks JSON file, keeping its style; null when it can't be done safely. */
  const stripHooks = (path: string, ours: (x: unknown) => boolean): { next?: string; remove?: true } | null => {
    const text = readFileSync(path, "utf8");
    let doc: unknown;
    try { doc = JSON.parse(text); } catch { return null; }
    if (!isObj(doc) || !isObj(doc.hooks)) return {};
    const ser = styleOf(text, JSON.parse(text));
    if (!ser) return null;
    let changed = false;
    for (const ev of Object.keys(doc.hooks)) {
      const list = doc.hooks[ev];
      if (!Array.isArray(list)) continue;
      const kept = list.filter((x) => !ours(x));
      if (kept.length !== list.length) { changed = true; if (kept.length) doc.hooks[ev] = kept; else delete doc.hooks[ev]; }
    }
    if (!changed) return {};
    return { next: ser(doc), empty: Object.keys(doc.hooks).length === 0 && Object.keys(doc).every((k) => k === "hooks" || (k === "version" && doc.version === 1)) } as { next: string };
  };
  // any BrainOS Claude Code entry: launcher-named, this version's, or the guarded user-wide form
  const oursClaude = (x: unknown) => isOurClaudeEntry(x, env);
  const dispatchCmd = (c: unknown, tool: string) => typeof c === "string" && new RegExp(`^/bin/sh '[^']*/\\.config/brain-os/dispatch\\.sh' ${tool} [A-Za-z]+$`).test(c);
  const oursCodex = (x: unknown) => isObj(x) && Array.isArray(x.hooks) && x.hooks.length === 1 && isObj(x.hooks[0]) && dispatchCmd(x.hooks[0].command, "codex");
  const oursCursor = (x: unknown) => isObj(x) && dispatchCmd(x.command, "cursor");

  /** Surgical removal for a file that changed since setup wrote it. */
  const surgical = (e: LedgerEntry): Pick<PlanItem, "next" | "remove"> | null => {
    const path = e.path;
    if (e.resource === "hooks") {
      // the tool by where the file sits: a linked Codex/Cursor file's target can have any name
      const t = hooksFileTool(path, p.cfg);
      const ours = t === "codex" ? oursCodex : t === "cursor" ? oursCursor : oursClaude;
      return stripHooks(path, ours);
    }
    if (e.resource === "mcp") {
      const text = readFileSync(path, "utf8");
      try {
        const doc = JSON.parse(text);
        const have = isObj(doc) && isObj(doc.mcpServers) ? doc.mcpServers["brain-os"] : undefined;
        // the portable entry, or the earlier one naming our launcher
        const isOurs = isObj(have) && (canon(have) === canon(mcpEntry()) || (have.command === "/bin/sh" && Array.isArray(have.args) && have.args.length === 2 && have.args[1] === "serve" && isOurLauncherCommand(`/bin/sh '${String(have.args[0]).replace(/'/g, "'\\''")}' hook --tool claude-code`, env, "claude-code")));
        if (!isOurs) return {};
        const ser = styleOf(text, JSON.parse(text));
        if (!ser) return null;
        delete doc.mcpServers["brain-os"];
        return { next: ser(doc) };
      } catch { return null; }
    }
    if (e.resource === "routing") {
      // the routing table is shared by every linked folder: only this folder's line goes
      try {
        let real = env.project;
        try { real = realpathSync.native(env.project); } catch { /* gone */ }
        const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
        // only this project's own line: its folder and its store
        const kept = lines.filter((l) => { const [f, , s] = l.split("\t"); return !(f === real && (s === storeReal || s === join(real, ".brain"))); });
        if (kept.length === lines.length) return {};
        return kept.length ? { next: kept.map((l) => l + "\n").join("") } : { remove: true };
      } catch { return null; }
    }
    if (e.resource === "instruction" && path.endsWith(".md")) {
      const text = readFileSync(path, "utf8");
      for (const line of [INSTRUCTION_LINE, ...PRIOR_INSTRUCTION_LINES]) {
        const tail = `\n${line}\n`;
        if (text.endsWith(`\n${tail}`)) return { next: text.slice(0, -tail.length) };
        if (text.includes(line)) return null;
      }
      return {};
    }
    if (e.resource === "link") {
      try {
        const map = JSON.parse(readFileSync(path, "utf8")) as { version: number; entries: Array<{ path: string; store: string }> };
        let real = env.project;
        try { real = realpathSync(env.project); } catch { /* gone */ }
        const linkPath = gitToplevel(real) ?? real;
        const mine = (m: { path: string; store: string }) => m.path === linkPath && (m.store === join(real, ".brain") || m.store === join(linkPath, ".brain") || m.store === storeReal);
        const kept = map.entries.filter((m) => !mine(m));
        if (kept.length === map.entries.length) return {};
        // Another project in this repository is still set up (its routing line
        // is there): the repository's link goes to it, so it stays served.
        const gone = map.entries.find(mine) as { path: string; store: string; kind?: string; entity_id?: string } | undefined;
        const heir = gone?.kind === "git" ? routedHeir(linkPath, real) : null;
        if (gone && heir) {
          heirFolder = heir.folder;
          notes.push(`The link for this repository now goes to "${heir.entity}" (${heir.folder}), which is still set up.`);
          return { next: JSON.stringify({ ...map, entries: [...kept, { ...gone, entity_id: heir.entity, store: heir.store, confirmed_at: new Date().toISOString() }] }, null, 2) + "\n" };
        }
        return { next: JSON.stringify({ ...map, entries: kept }, null, 2) + "\n" };
      } catch { return null; }
    }
    return null; // launcher, router, dispatcher, rule: only an exact match is ours
  };

  let heirFolder: string | null = null;
  /**
   * Another set-up project in this repository: a routing line under the
   * repository top, in the SAME repository (never a repository cloned inside
   * it), with its own store and record id.
   */
  function routedHeir(top: string, self: string): { folder: string; store: string; entity: string } | null {
    let lines: string[] = [];
    try { lines = readFileSync(p.routing, "utf8").split("\n").filter(Boolean); } catch { return null; }
    for (const l of lines.sort()) {
      const [folder, , store] = l.split("\t");
      if (!folder || !store || folder === self || !(folder === top || folder.startsWith(top + "/"))) continue;
      if (store !== join(folder, ".brain") || !existsSync(join(store, "entities"))) continue;
      if (gitToplevel(folder) !== top) continue;
      // the heir must be set up on this computer (its own install record)
      const other = readLedger(installDir(p.cfg, installId(folder)));
      if (!other) continue;
      // the id the plan gives that folder, when its record is there; else the
      // record setup created (a record created once is never re-planned)
      const derived = entityIdFor(folder);
      const rec = Object.values(other.entries).find((x) => x.resource === "record" && x.path.startsWith(join(store, "entities") + "/"));
      const entity = existsSync(join(store, "entities", `${derived}.json`)) ? derived : rec ? rec.path.slice(join(store, "entities").length + 1).replace(/\.json$/, "") : null;
      if (!entity) continue;
      return { folder, store, entity };
    }
    return null;
  }

  for (const e of Object.values(ledger.entries)) {
    // The store is never removed, nor setup's .gitignore in it while the store
    // stays: the records stay on disk, so they stay out of Git.
    if (e.resource === "gitignore" && inStore(e.path) && existsSync(e.path)) { notes.push(STORE_IGNORE_KEPT); continue; }
    if (e.kind === "adopted" || inStore(e.path) || !existsSync(e.path)) continue;
    // a ledger is data on disk: only paths setup itself produces (as for journals)
    if (!setupPath(e.path, p.cfg, ledger.project ?? env.project)) { notes.push(`${e.path}: not a file setup writes; left as is`); continue; }
    const cur = hashOf(e.path);
    let change: Pick<PlanItem, "next" | "remove"> | null;
    if (e.resource === "runtime") continue; // program folders: removed after the plan, from the launchers
    // the folder links file is shared, but each project owns its own entry in it
    if (e.resource === "link") change = surgical(e);
    // An exclude block from an early pre-release is never touched; it is named once
    else if (e.resource === "ignore") { notes.push(legacyIgnoreNote(e.path)); continue; }
    // the routing table is shared: this folder's line only, whoever else uses it
    else if (e.resource === "routing") change = surgical(e);
    else if (usedByOtherInstall(p.cfg, mine, e.path)) {
      notes.push(`${e.path}: another project on this computer still uses it; kept`);
      if (e.kind === "created") handOver.push(e.path);
      continue;
    }
    // Machine-wide BrainOS files, last user: before BrainOS they did not exist,
    // whatever another project's run recorded as their "earlier" bytes. They are
    // recognised by their BrainOS shape too, so a file another version wrote is
    // still taken out.
    else if (MACHINE_FILES.has(e.resource)) {
      let text = ""; try { text = readFileSync(e.path, "utf8"); } catch { /* gone */ }
      change = cur === e.written || isBrainOsMachineFile(e.resource, text) ? { remove: true } : null;
    }
    // shared Codex/Cursor hook files: take out only our entries; a file BrainOS
    // created that now holds nothing else goes
    else if (e.resource === "hooks" && hooksFileTool(e.path, p.cfg) !== "claude-code") {
      const c = surgical(e) as (Pick<PlanItem, "next" | "remove"> & { empty?: boolean }) | null;
      // deleted only when BrainOS created the file (a shared entry also has pre null)
      change = c && c.empty && e.kind === "created" && e.pre === null && !e.mixed ? { remove: true } : c ? { next: c.next, remove: c.remove } : c;
    }
    // someone changed it between two setup runs: only BrainOS entries go
    else if (e.mixed) change = surgical(e);
    else if (e.kind !== "shared" && cur === e.written) {
      if (e.pre === null) change = { remove: true };
      else {
        const b = join(baselineDir(dir), createHash("sha256").update(e.path).digest("hex"));
        change = existsSync(b) ? { next: readFileSync(b, "utf8") } : surgical(e);
      }
    } else change = surgical(e);
    if (change === null) { leftAsIs.push(e.path); notes.push(`${e.path}: changed since setup wrote it; remove the BrainOS part by hand`); continue; }
    if (change.next === undefined && !change.remove) continue; // nothing of ours left in it (an empty file is a real result)
    items.push({ tool: "all", resource: e.resource, path: e.path, action: "update", what: change.remove ? "remove (setup created it)" : "take out what setup added", outside: true, ...change, prevHash: cur, mode: e.resource === "link" ? 0o600 : undefined });
  }
  // The router stays for the other projects; if it names a launcher this remove
  // takes out, it is pointed at a launcher another project still uses.
  if (!shared && existsSync(p.router)) {
    const ours = new Set(items.filter((i) => i.resource === "launcher" && i.remove).map((i) => i.path));
    const routerText = readFileSync(p.router, "utf8");
    const target = [...ours].find((l) => routerText.includes(l));
    const other = otherLaunchers(p.cfg, mine).find((l) => !ours.has(l) && existsSync(l));
    if (target && other && !items.some((i) => i.path === p.router)) {
      items.push({ tool: "all", resource: "router", path: p.router, action: "update", what: "point the BrainOS router at a version another project uses", outside: true, next: routerFor(other), prevHash: hashOf(p.router) });
    }
  }
  if (!shared) notes.push("Other projects on this computer still use BrainOS, so the shared Codex/Cursor entries and program files were kept.");

  const plan: Plan = { ...base, items, noop: items.length === 0, blocked: false };
  return { plan, shared, notes, leftAsIs, handOver, heir: heirFolder };
}

const MACHINE_FILES = new Set(["launcher", "dispatcher", "router", "mcp-entry"]);

/** Launchers other installs' ledgers list. */
function otherLaunchers(cfg: string, mine: string): string[] {
  const out: string[] = [];
  try {
    for (const d of readdirSync(join(cfg, "installs"))) {
      if (d === mine) continue;
      const l = readLedger(join(cfg, "installs", d));
      for (const e of Object.values(l?.entries ?? {})) if (e.resource === "launcher") out.push(e.path);
    }
  } catch { /* none */ }
  return out;
}

function readLedger(dir: string): InstallLedger | null {
  try { return JSON.parse(readFileSync(ledgerFile(dir), "utf8")) as InstallLedger; } catch { return null; }
}

/** Said on a project's remove while the user-wide Claude Code entries stay. */
export const GLOBAL_KEPT = "BrainOS's Claude Code hooks in ~/.claude/settings.json stay; in a folder that isn't set up they do nothing. `npx brain-os setup --remove --everywhere` takes them out everywhere.";
export const GLOBAL_KEPT_NOTE = GLOBAL_KEPT;
const realpathOr = (p: string): string => { try { return realpathSync(p); } catch { return p; } };

/** Said on remove when the store's own .gitignore stays with it. */
export const STORE_IGNORE_KEPT = ".brain/.gitignore is kept, so your BrainOS records stay out of Git while the .brain folder is here.";

export function removeSetup(env: SetupEnv): ApplyResult & { notes: string[] } {
  const { plan, shared, notes, leftAsIs, handOver, heir } = buildRemovePlan(env);
  // the ledger as it was before this remove: applying it drops removed entries
  const before = readLedger(installDir(paths(env).cfg, installId(env.project)));
  const r = plan.noop ? { status: "noop" as const, message: notes.length ? notes[0] : "Nothing of BrainOS setup was found for this folder." } : applyPlan(plan);
  if (r.status === "applied" || r.status === "noop") {
    const p = paths(env);
    const dir = installDir(p.cfg, installId(env.project));
    // the heir now owns the repository's link: its own remove takes it out
    if (r.status === "applied" && heir) {
      const hdir = installDir(p.cfg, installId(heir));
      const hl = readLedger(hdir);
      if (hl && !hl.entries[p.map]) {
        hl.entries[p.map] = { path: p.map, resource: "link", kind: "replaced", written: hashOf(p.map), pre: null };
        try { writeFileSync(ledgerFile(hdir), JSON.stringify(hl, null, 2)); } catch { /* best effort */ }
      }
    }
    // The setup record goes only when nothing of ours is left behind;
    // otherwise it stays, so a later remove can finish the job.
    const ledger = readLedger(dir);
    // copies setup set aside to protect someone's bytes are never deleted by remove
    const conflicts = join(dir, "conflicts");
    let keptConflicts = false;
    try { keptConflicts = readdirSync(conflicts).length > 0; } catch { /* none */ }
    if (ledger && leftAsIs.length === 0 && !keptConflicts) {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    } else if (ledger && leftAsIs.length === 0) {
      for (const f of readdirSync(dir)) if (f !== "conflicts") { try { rmSync(join(dir, f), { recursive: true, force: true }); } catch { /* best effort */ } }
      notes.push(`Copies of files setup set aside earlier are kept in ${conflicts}`);
    } else if (ledger) {
      // the baseline copies of entries that are gone go too, so a later setup starts a fresh one
      for (const k of Object.keys(ledger.entries)) {
        if (leftAsIs.includes(k)) continue;
        try { rmSync(join(baselineDir(dir), createHash("sha256").update(k).digest("hex")), { force: true }); } catch { /* none */ }
      }
      ledger.entries = Object.fromEntries(Object.entries(ledger.entries).filter(([k]) => leftAsIs.includes(k)));
      try { writeFileSync(ledgerFile(dir), JSON.stringify(ledger, null, 2)); } catch { /* best effort */ }
    }
    // Program folders: an artifact no remaining project's launcher
    // uses is removed; the last project also clears any orphan left by older runs.
    const aidOf = (path: string) => /\/launchers\/([0-9a-f]{32})-[0-9a-f]{12}\.sh$/.exec(path)?.[1] ?? null;
    const stillUsed = new Set(otherLaunchers(p.cfg, installId(env.project)).map(aidOf).filter((x): x is string => !!x));
    let runtimes: string[] = [];
    try { runtimes = readdirSync(join(p.cfg, "runtime")).filter((d) => /^[0-9a-f]{32}$/.test(d)); } catch { /* none */ }
    const mineAids = new Set(Object.values(before?.entries ?? {}).filter((e) => e.resource === "launcher").map((e) => aidOf(e.path)).filter((x): x is string => !!x));
    for (const aid of runtimes) {
      if (stillUsed.has(aid) || (!shared && !mineAids.has(aid))) continue;
      const rt = join(p.cfg, "runtime", aid);
      try { chmodSync(rt, 0o755); for (const f of readdirSync(rt, { recursive: true })) { try { chmodSync(join(rt, String(f)), 0o755); } catch { /* file */ } } rmSync(rt, { recursive: true, force: true }); } catch { notes.push(`${rt}: could not be removed`); }
    }
    // only folders setup itself created, and only when empty, deepest first
    for (const d of [...(before?.dirs ?? [])].sort((x, y) => y.length - x.length)) {
      try { if (readdirSync(d).length === 0) rmdirSync(d); } catch { /* gone or not empty */ }
    }
    // A file this project created and another still uses: the other becomes its
    // creator, so the last project's remove can take it out.
    if (handOver.length) {
      let release: (() => void) | null = null;
      try {
        release = acquireSetupLock(p.cfg, `handover-${Date.now()}`);
        for (const path of handOver) {
          for (const d of readdirSync(join(p.cfg, "installs"))) {
            if (d === installId(env.project)) continue;
            const other = readLedger(join(p.cfg, "installs", d));
            const e = other?.entries[path];
            if (!other || !e || e.kind !== "shared") continue;
            other.entries[path] = { ...e, kind: "created", pre: null };
            writeFileSync(ledgerFile(join(p.cfg, "installs", d)), JSON.stringify(other, null, 2));
            break;
          }
        }
      } catch { /* best effort: the file then simply stays */ } finally { release?.(); }
    }
    // BrainOS took these user-wide entries out itself (the last project went), so the
    // laptop record goes too; otherwise the next setup would read it as "off by your choice"
    if (r.status === "applied") for (const i of plan.items) {
      if (i.path === p.codexHooks || i.path === p.cursorHooks || i.path === realpathOr(p.codexHooks) || i.path === realpathOr(p.cursorHooks)) {
        if (ourGlobalEntries(env, hooksFileTool(i.path, p.cfg)) === 0 || !existsSync(i.path)) forgetLaptopTool(p.cfg, i.path);
      }
    }
    // the user-wide Claude Code entries stay for other folders: say so, and how to remove them
    if ((ourGlobalEntries(env, "claude-code") ?? 0) > 0) notes.push(GLOBAL_KEPT_NOTE);
    notes.push("Your BrainOS data in .brain was kept.");
  }
  return { ...r, notes };
}

// ── `setup --remove --everywhere` ───────────────────────────────────────────────

const ALL_TOOLS: Tool[] = ["claude-code", "codex", "cursor"];

/** True when `setup` was asked for `--remove --everywhere` (`--laptop` is a silent alias). */
export function wantsEverywhere(args: readonly string[]): boolean {
  return args.includes("--remove") && (args.includes("--everywhere") || args.includes("--laptop"));
}

/** Plan and result text for `--remove --everywhere`. */
export const LAPTOP_REMOVE = {
  restore: (label: string) => `${label}: the file goes back to how it was before setup (unchanged since)`,
  deleteFile: (label: string) => `${label}: remove this file (setup created it and nothing else was added since)`,
  strip: (label: string) => `${label}: take them out; every other line stays byte for byte`,
  reformat: (file: string) => `${file}: BrainOS's entries are still there; taking them out would reformat the file, so remove the lines that run dispatch.sh by hand`,
  dispatchStays: "A small BrainOS file stays so that AI tool windows still open don't show errors. Your projects and their .brain data are not touched.",
  stillOnNoop: "Nothing BrainOS can take out safely is left; the files named below still run BrainOS hooks.",
  alreadyOff: "BrainOS's hooks are already off on this computer.",
};

/**
 * Turn BrainOS's hooks off everywhere on this computer: only BrainOS's own
 * user-wide entries go, found by command shape. The dated backup comes back
 * only when the file is byte for byte what setup's first write left (the
 * user's later edits to other entries and permissions stay). dispatch.sh
 * stays, so open windows stay silent. Project files and the .brain stores are
 * not touched; per-folder Claude Code entries the install ledgers record go
 * too, or are named as still on.
 */
export function buildLaptopRemovePlan(env: SetupEnv): { plan: Plan; notes: string[]; tools: Tool[] } {
  const T = LAPTOP_REMOVE;
  const base = buildPlan(env, { noSeed: true });
  const ledger = readLaptopLedger(env);
  const items: PlanItem[] = [];
  const notes: string[] = [];
  const tools: Tool[] = [];
  for (const t of ALL_TOOLS) {
    // the file setup wrote: a link's target, never the link itself (the user's link stays a link)
    const file = (() => { try { return realpathSync.native(globalHooksFile(env, t)); } catch { return globalHooksFile(env, t); } })();
    const n = ourGlobalEntries(env, t);
    if (!n) { if (ledger.tools[t] || offByChoice(env, t)) tools.push(t); continue; }
    tools.push(t);
    const rec = ledger.tools[t];
    const cur = hashOf(file);
    const before = readFileSync(file, "utf8");
    const label = `${TOOL_LABEL[t]}: BrainOS's hook entries`;
    // whole-file restore or delete only for the first write, untouched since
    if (rec && cur !== null && cur === rec.written && rec.txn !== null && !rec.rewritten) {
      if (rec.pre === null) { items.push({ tool: t, resource: "global-hooks", path: file, action: "update", what: T.deleteFile(label), outside: true, remove: true, prevHash: cur, before, scope: "laptop" }); continue; }
      if (rec.backup && hashOf(rec.backup) === rec.pre) { const next = readFileSync(rec.backup, "utf8"); items.push({ tool: t, resource: "global-hooks", path: file, action: "update", what: T.restore(label), outside: true, next, prevHash: cur, before, scope: "laptop" }); continue; }
    }
    const next = stripOurGlobalEntries(file, t);
    if (next === null) { notes.push(T.reformat(file)); continue; }
    if (next === false) continue;
    items.push({ tool: t, resource: "global-hooks", path: file, action: "update", what: T.strip(label), outside: true, next, prevHash: cur, before, scope: "laptop" });
  }
  // "off everywhere" must be true: per-folder Claude Code entries go too, or are named as still on
  for (const m of perFolderClaudeRemovals(env)) {
    if (!tools.includes("claude-code")) tools.push("claude-code");
    if (m.action === "leave") notes.push(`${m.path}: ${m.what}`);
    else items.push(m);
  }
  notes.push(T.dispatchStays);
  return { plan: { ...base, items, noop: items.length === 0, blocked: false }, notes, tools };
}

export function removeLaptop(env: SetupEnv): ApplyResult & { notes: string[] } {
  const T = LAPTOP_REMOVE;
  const { plan, notes, tools } = buildLaptopRemovePlan(env);
  const stillOn = notes.some((n) => /still on/.test(n));
  const r = plan.noop ? { status: "noop" as const, message: stillOn ? T.stillOnNoop : T.alreadyOff } : applyPlan(plan, { laptopOnly: true });
  // off stays off: setup and an upgrade never put them back without --reinstall-hooks
  if (r.status === "applied" || r.status === "noop") setRemovedByUser(env, tools);
  return { ...r, notes };
}
