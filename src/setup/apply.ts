// `brain-os setup`: the apply engine. Writes happen only after "y", under one setup lock, as journalled
// steps with durable pre-images; every file replacement uses capture-by-rename
// and a no-overwrite publish, so no user bytes are lost and nothing we did not
// check is overwritten. Undo and remove act only on files still equal to what
// setup wrote.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, writeSync, lstatSync, writeFileSync } from "node:fs";
import { homedir, hostname, uptime } from "node:os";
import { basename, dirname, join } from "node:path";
import type { Plan, PlanItem, LaptopLedger, LaptopRecord, SetupEnv } from "./plan.js";
import { paths, realTarget, inGitFolder, readLaptopLedger, isOurGlobalEntry, routerTarget } from "./plan.js";
import type { Tool } from "../utils/start-pack.js";
import { linkCreateSync, recoverDeadLockSync } from "../utils/file-lock.js";

// ── Small durable-file helpers ──────────────────────────────────────────────

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
function hashOf(p: string): string | null { try { return sha(readFileSync(p)); } catch { return null; } }
function fsyncDir(d: string): void { try { const fd = openSync(d, "r"); try { fsyncSync(fd); } finally { closeSync(fd); } } catch { /* unsupported */ } }
export function writeDurable(p: string, data: string | Buffer, mode = 0o600): void {
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  const fd = openSync(tmp, "w", mode);
  try { writeSync(fd, typeof data === "string" ? Buffer.from(data) : data); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, p);
  fsyncDir(dirname(p));
}
function readJson<T>(p: string): T | null { try { return JSON.parse(readFileSync(p, "utf8")) as T; } catch { return null; } }

// ── Install identity and folders ────────────────────────────────────────────

export function installId(project: string): string {
  let real = project;
  try { real = realpathSync(project); } catch { /* not created yet */ }
  return sha(real).slice(0, 24);
}
export function installDir(cfg: string, id: string): string { return join(cfg, "installs", id); }

// ── Setup lock ───────────────────────────────────────────────────────

interface LockOwner { pid: number; started: string; host: string; txn: string }
export class SetupBusyError extends Error {
  constructor() { super("Another BrainOS setup is running. Try again in a moment."); this.name = "SetupBusyError"; }
}
function ownerDead(o: LockOwner): boolean {
  if (o.host !== hostname()) return false;
  try { process.kill(o.pid, 0); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ESRCH") return true; }
  const started = Date.parse(o.started);
  return Number.isFinite(started) && started < Date.now() - uptime() * 1000 - 60_000;
}
export function acquireSetupLock(cfg: string, txn: string, waitMs = _crash.lockWaitMs ?? 10_000): () => void {
  mkdirSync(cfg, { recursive: true, mode: 0o700 });
  try { chmodSync(cfg, 0o700); } catch { /* not ours to change */ }
  const path = join(cfg, "setup.lock");
  const deadline = Date.now() + waitMs;
  for (;;) {
    // created whole by link(), never a half-written lock (file-lock.ts)
    if (linkCreateSync(path, JSON.stringify({ pid: process.pid, started: new Date().toISOString(), host: hostname(), txn }))) {
      return () => { const o = readJson<LockOwner>(path); if (o?.txn === txn) unlinkSync(path); };
    }
    let raw: string;
    try { raw = readFileSync(path, "utf8"); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") continue; throw e; }
    let o: LockOwner | null = null;
    try { o = JSON.parse(raw) as LockOwner; } catch { /* unreadable */ }
    if (!o || typeof o !== "object") o = null;
    // an empty or unreadable lock (an earlier build's crash between create and write) is abandoned after 30 s
    const old = () => { try { return Date.now() - statSync(path).mtimeMs > 30_000; } catch { return false; } };
    if ((o && ownerDead(o)) || (!o && old())) {
      // taken over only under the recover mutex, and only while it still holds the
      // bytes judged dead: never the lock a faster waiter has just created
      if (!recoverDeadLockSync(path, raw, deadline, o ? undefined : old)) throw new SetupBusyError();
      continue;
    }
    if (Date.now() >= deadline) throw new SetupBusyError();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
}

// ── Journal ─────────────────────────────────────────────────────────────────

export interface Step {
  n: number;
  path: string;
  kind: "file" | "dir";
  pre: string | null;      // hash before (null = absent)
  post: string | null;     // hash we write (null = remove)
  temp?: string;
  capture?: string;
  /** The file's mode before this step (restored with it). */
  mode?: number;
  /** Setup once per computer: a user-wide entry, or a per-folder migration. */
  role?: "laptop" | "migrate";
  done: boolean;
}
export interface Journal {
  txn: string; install: string; steps: Step[]; state: "open" | "committed"; project?: string;
  /** Set just before the ledger and receipt are written: the ledger before this run was saved, or there was none. */
  ledger?: "saved" | "absent";
}

const journalPath = (dir: string) => join(dir, "txn.json");
const preImage = (dir: string, n: number) => join(dir, "txn", `${n}.pre`);
const ledgerPreImage = (dir: string) => join(dir, "txn", "ledger.pre");
/** A run id from a journal is data on disk: only this shape is ever joined into a path to delete. */
const SAFE_TXN = /^[A-Za-z0-9_-]+$/;

/** Test seams: throw at a named point to simulate a crash, or run a concurrent edit there. */
export const _crash: { at?: string; run?: Record<string, () => void>; lockWaitMs?: number } = {};
function point(name: string): void {
  _crash.run?.[name]?.();
  if (_crash.at === name) throw new Error(`crash at ${name}`);
}

export class SetupConflictError extends Error {
  constructor(readonly file: string, readonly where: string) {
    super(`${file} changed while setup was writing it; your version is kept${where ? ` (setup's copy of the earlier version is in ${where})` : ""}. Nothing else was changed.`);
    this.name = "SetupConflictError";
  }
}

/**
 * Replace (or create, or remove) one file without ever overwriting bytes we did
 * not check. `pre` is the hash the plan saw (null = absent).
 */
function replaceFile(dir: string, j: Journal, s: Step, next: Buffer | null, mode = 0o644): void {
  const conflicts = join(dir, "conflicts", j.txn);
  s.temp = `${s.path}.brainos-tmp-${j.txn}-${s.n}`;
  s.capture = `${s.path}.brainos-capture-${j.txn}-${s.n}`;
  // 1. write the new bytes to a temp file
  if (next) {
    mkdirSync(dirname(s.path), { recursive: true });
    const fd = openSync(s.temp, "w", mode);
    try { writeSync(fd, next); fsyncSync(fd); } finally { closeSync(fd); }
  }
  writeDurable(journalPath(dir), JSON.stringify(j)); // temp and capture paths journalled before step 2
  point(`after-temp-${s.n}`);
  // 2. capture whatever is at the target now
  let captured = false;
  if (s.pre !== null) {
    try { renameSync(s.path, s.capture); captured = true; } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  }
  point(`after-capture-${s.n}`);
  // 3. the captured bytes must be the planned ones
  const got = captured ? hashOf(s.capture) : existsSync(s.path) ? hashOf(s.path) : null;
  if (got !== s.pre) {
    if (captured) {
      try { linkSync(s.capture, s.path); unlinkSync(s.capture); }
      catch { mkdirSync(conflicts, { recursive: true, mode: 0o700 }); renameSync(s.capture, join(conflicts, `${s.n}-${basename(s.path)}`)); }
    }
    if (next) try { unlinkSync(s.temp); } catch { /* gone */ }
    throw new SetupConflictError(s.path, "");
  }
  // 4. publish with no overwrite
  if (next) {
    try { linkSync(s.temp, s.path); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      mkdirSync(conflicts, { recursive: true, mode: 0o700 });
      if (captured) renameSync(s.capture, join(conflicts, `${s.n}-${basename(s.path)}`));
      unlinkSync(s.temp);
      throw new SetupConflictError(s.path, conflicts);
    }
    unlinkSync(s.temp);
  }
  point(`after-publish-${s.n}`);
  if (captured) unlinkSync(s.capture);
  fsyncDir(dirname(s.path));
  s.done = true;
  writeDurable(journalPath(dir), JSON.stringify(j));
}

/** Roll an interrupted transaction back; only under the setup lock. */
export function recover(dir: string): { recovered: boolean; conflicts: string[] } {
  const j = readJson<Journal>(journalPath(dir));
  if (!j || j.state !== "open") return { recovered: false, conflicts: [] };
  // a journal is data on disk: only paths setup itself could have written
  const cfg = dirname(dirname(dir));
  // the project comes from the ledger, or from the journal when it names this very install
  const jp = typeof j.project === "string" && installId(j.project) === basename(dir) ? j.project : null;
  const project = readJson<InstallLedger>(ledgerFile(dir))?.project ?? jp;
  if (!Array.isArray(j.steps) || !j.steps.every((s) => setupPath(String(s?.path ?? ""), cfg, project) && (!s.temp || s.temp.startsWith(s.path + ".brainos-tmp-")) && (!s.capture || s.capture.startsWith(s.path + ".brainos-capture-")))) {
    throw new Error(`setup journal ${journalPath(dir)} names a path setup never writes, so it was left alone. Look at it, then run setup again.`);
  }
  // the run id and step numbers are joined into conflicts/<txn> and txn/<n>.pre below
  if (typeof j.txn !== "string" || !SAFE_TXN.test(j.txn) || !j.steps.every((s) => Number.isSafeInteger(s?.n) && s.n >= 0)) {
    throw new Error(`setup journal ${journalPath(dir)} has a run id or step number setup never writes, so it was left alone. Look at it, then run setup again.`);
  }
  const conflicts: string[] = [];
  const cdir = join(dir, "conflicts", j.txn);
  for (const s of [...j.steps].reverse()) {
    if (s.kind === "dir") {
      if (s.pre === null && existsSync(s.path)) { try { rmdirSync(s.path); } catch { /* not empty: keep */ } }
      continue;
    }
    if (s.temp) try { unlinkSync(s.temp); } catch { /* none */ }
    const cur = existsSync(s.path) ? hashOf(s.path) : null;
    const capPresent = !!s.capture && existsSync(s.capture);
    if (capPresent && cur === null) { // target taken, never published: put it back without overwriting
      try { linkSync(s.capture!, s.path); unlinkSync(s.capture!); } catch { mkdirSync(cdir, { recursive: true }); renameSync(s.capture!, join(cdir, `${s.n}-${basename(s.path)}`)); conflicts.push(s.path); }
      continue;
    }
    if (capPresent) {
      // Both present. The capture may be dropped only when the target is still
      // what this transaction expected (its pre or its post); otherwise someone
      // else wrote the target meanwhile and the capture is the user's only copy
      // of the earlier bytes: keep it in conflicts/.
      if ((cur === s.pre || cur === s.post) && hashOf(s.capture!) === s.pre) unlinkSync(s.capture!);
      else { mkdirSync(cdir, { recursive: true }); renameSync(s.capture!, join(cdir, `${s.n}-${basename(s.path)}`)); conflicts.push(s.path); }
    }
    if (cur === s.pre) continue;
    if (cur === s.post) {
      // Ours: put the pre-image back. For a removal (post null) the file being
      // gone means we removed it; the mode comes from the journal, never from a
      // file that may not exist.
      if (s.pre === null) { if (cur !== null) unlinkSync(s.path); }
      else writeDurable(s.path, readFileSync(preImage(dir, s.n)), ((s.mode ?? (cur !== null ? statSync(s.path).mode : 0o644)) & 0o777) | 0o600);
      continue;
    }
    mkdirSync(cdir, { recursive: true });
    conflicts.push(s.path); // someone else's newer bytes: kept
  }
  // the run's metadata goes with its files: the earlier ledger back, its receipt gone
  // (a crash between the ledger write and the commit)
  if (j.ledger === "saved" && existsSync(ledgerPreImage(dir))) writeDurable(ledgerFile(dir), readFileSync(ledgerPreImage(dir)));
  else if (j.ledger === "absent") try { unlinkSync(ledgerFile(dir)); } catch { /* none */ }
  if (j.ledger === "saved" || j.ledger === "absent") {
    try { unlinkSync(receiptFile(dir, j.txn)); } catch { /* none */ }
    try { rmSync(join(dir, "receipts", j.txn), { recursive: true, force: true }); } catch { /* none */ }
  }
  try { unlinkSync(ledgerPreImage(dir)); } catch { /* none */ }
  unlinkSync(journalPath(dir));
  return { recovered: true, conflicts };
}


/** A path setup can produce: inside the project, under BrainOS's config folder, or a Codex/Cursor hooks file. */
export function setupPath(p: string, cfg: string, project: string | null): boolean {
  if (!p || !p.startsWith("/") || p.includes("\0") || p.split("/").includes("..")) return false;
  // setup never writes into a Git folder
  if (inGitFolder(p)) return false;
  const under = (root: string) => p === root || p.startsWith(root.endsWith("/") ? root : root + "/");
  // Built with the plan's own resolution (real folder + name), so a linked
  // ~/.codex, ~/.config or project file is recognised even when the file
  // itself is absent at recovery time.
  const follow = { followDangling: true }; // recovery: a link's target may be moved aside right now
  const roots = [cfg, realTarget(cfg, follow)];
  const home = dirname(dirname(cfg));
  const files = [join(home, ".codex", "hooks.json"), join(home, ".cursor", "hooks.json"), join(home, ".claude", "settings.json")];
  // a linked folder's per-user settings file (or setup's .gitignore next to it) that an install ledger records
  if (p.endsWith("/.claude/settings.local.json") && ledgerListed(cfg, p, "hooks")) return true;
  if (p.endsWith("/.claude/.gitignore") && ledgerListed(cfg, p, "gitignore")) return true;
  if (project) {
    roots.push(project, realTarget(project, follow));
    for (const f of [".mcp.json", ".cursor/mcp.json", "CLAUDE.md", "AGENTS.md", ".claude/settings.local.json", ".cursor/rules/brain-os.mdc", ".cursor/rules/brain-os-start.mdc"]) files.push(join(project, f));
    for (const f of [".brain/.gitignore", ".claude/.gitignore"]) files.push(join(project, f));
  }
  if (roots.some(under)) return true;
  return files.some((f) => p === f || p === realTarget(f, follow));
}

/** True when an install ledger under cfg records this path as a file of this kind setup wrote. */
function ledgerListed(cfg: string, p: string, resource: string): boolean {
  let dirs: string[] = [];
  try { dirs = readdirSync(join(cfg, "installs")); } catch { return false; }
  return dirs.some((d) => {
    const l = readJson<InstallLedger>(ledgerFile(join(cfg, "installs", d)));
    return !!l && Object.entries(l.entries ?? {}).some(([k, e]) => e.resource === resource && (k === p || realTarget(k, { followDangling: true }) === p));
  });
}

// ── Laptop ledger ────────────────────────────────────────────────────

export function writeLaptopLedger(env: SetupEnv, l: LaptopLedger): void {
  writeDurable(paths(env).laptopLedger, JSON.stringify(l, null, 2) + "\n");
}

/** The journal folder of a laptop-only change (`--remove --everywhere`); it never holds a ledger. */
export const LAPTOP_TXN = "laptop-txn";

/** Record "off by your choice" for these tools in state.json; other keys are kept. */
export function setRemovedByUser(env: SetupEnv, tools: Tool[], at = new Date().toISOString()): void {
  if (!tools.length) return;
  const st = readJson<Record<string, unknown>>(paths(env).state) ?? {};
  const r = (st.removed_by_user && typeof st.removed_by_user === "object" ? st.removed_by_user : {}) as Record<string, string>;
  let changed = false;
  for (const t of tools) if (!r[t]) { r[t] = at; changed = true; }
  if (changed) writeDurable(paths(env).state, JSON.stringify({ ...st, removed_by_user: r }));
}
/** `--reinstall-hooks <tool>`: the user turns it back on; the flag and the old record go. */
export function clearRemovedByUser(env: SetupEnv, tool: Tool): void {
  const st = readJson<Record<string, unknown>>(paths(env).state);
  const r = st?.removed_by_user as Record<string, string> | undefined;
  if (st && r && r[tool]) { delete r[tool]; writeDurable(paths(env).state, JSON.stringify(st)); }
}

/** Said when setup may not write a file or its folder. */
export const NO_PERMISSION = (file: string) => `Setup can't write ${file}: you don't have permission to change it or its folder. Nothing was changed. Make it writable, then run setup again.`;

/** Machine-wide resources several projects can share. */
const SHARED = new Set(["launcher", "dispatcher", "router", "hooks", "runtime"]);

/** Recover every open transaction under installs/ (caller holds the setup lock). */
export function recoverAll(cfg: string): { conflicts: string[]; failed: string[] } {
  const conflicts: string[] = [];
  const failed: string[] = [];
  let dirs: string[] = [];
  try { dirs = readdirSync(join(cfg, "installs")); } catch { return { conflicts, failed }; }
  for (const d of dirs) {
    const dir = join(cfg, "installs", d);
    if (!existsSync(journalPath(dir))) continue;
    // one damaged journal fails only its own install
    try { conflicts.push(...recover(dir).conflicts); } catch { failed.push(dir); }
  }
  return { conflicts, failed };
}

// ── Ledger, baseline, receipts ─────────────────────────────────

export interface LedgerEntry {
  path: string; resource: string; kind: "created" | "replaced" | "adopted" | "shared"; written: string | null; pre: string | null;

  /** Someone changed the file between two setup runs; remove then only takes out BrainOS entries */
  mixed?: boolean;
}
export interface InstallLedger { install: string; project: string; entries: Record<string, LedgerEntry>; runs: string[]; /** folders setup created (removed by --remove only when empty) */ dirs?: string[] }

export const ledgerFile = (dir: string) => join(dir, "ledger.json");
export const baselineDir = (dir: string) => join(dir, "baseline");
const receiptFile = (dir: string, txn: string) => join(dir, "receipts", `${txn}.json`);

export interface ApplyResult { status: "applied" | "noop" | "blocked" | "conflict" | "busy"; txn?: string; message: string; conflicts?: string[] }

/**
 * Apply a plan. `items` with `next` bytes are written; a store directory is
 * created when planned. Revalidates every target first.
 */
export function applyPlan(plan: Plan, extra: { beforeCommit?: (dir: string) => void; laptopOnly?: boolean } = {}): ApplyResult {
  if (plan.blocked) return { status: "blocked", message: "Setup cannot continue until the files marked BLOCKED are fixed." };
  if (plan.noop) return { status: "noop", message: "Nothing to change." };
  // never a write into a Git folder, whatever the plan says
  const intoGit = plan.items.find((i) => (typeof i.next === "string" || i.remove === true) && inGitFolder(i.path));
  if (intoGit) return { status: "blocked", message: `Setup never writes into a Git folder (${intoGit.path}); nothing was changed.` };
  const p = paths(plan.env);
  // `--remove --everywhere`: user-wide files only, journalled on their own, no project record
  const id = extra.laptopOnly ? LAPTOP_TXN : installId(plan.env.project);
  const dir = installDir(p.cfg, id);
  const txn = `t${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
  let release: () => void;
  try { release = acquireSetupLock(p.cfg, txn); } catch (e) { if (e instanceof SetupBusyError) return { status: "busy", message: e.message }; throw e; }
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // every interrupted run on this computer (any project) is rolled back first,
    // under this lock; the revalidation below then sees the restored bytes
    if (recoverAll(p.cfg).failed.includes(dir)) {
      return { status: "conflict", message: `An earlier setup of this project was interrupted and could not be rolled back automatically. Its record is in ${journalPath(dir)}; nothing was changed.` };
    }
    // revalidate: every file target must still hash as planned
    const files = plan.items.filter((i): i is PlanItem & { next: string } => typeof i.next === "string" || i.remove === true);
    for (const i of files) if ((existsSync(i.path) ? hashOf(i.path) : null) !== (i.prevHash ?? null)) {
      return { status: "conflict", message: `${i.path} changed since the plan; run setup again.` };
    }
    // a new self-ignoring .gitignore: under the lock, its folder must still
    // be a real folder (or not there yet) and nothing may sit at its name, not
    // even a dangling link; otherwise nothing is written
    for (const i of files) if (i.resource === "gitignore" && i.prevHash == null) {
      const kind = (x: string): string => { try { const st = lstatSync(x); return st.isSymbolicLink() ? "link" : st.isDirectory() ? "dir" : "other"; } catch { return "none"; } };
      const parent = kind(dirname(i.path));
      if ((parent !== "dir" && parent !== "none") || kind(i.path) !== "none") {
        return { status: "conflict", message: `${dirname(i.path)} changed since the plan; run setup again. Nothing was changed.` };
      }
    }
    const j: Journal = { txn, install: id, steps: [], state: "open", ...(extra.laptopOnly ? {} : { project: plan.env.project }) };
    const backups: Record<string, string> = {};
    let n = 0;
    // directories first (the store), then files
    if (plan.items.some((i) => i.resource === "store" && i.action === "create")) {
      for (const d of ["", "entities", "decisions", "sessions", "patterns"]) {
        const path = join(p.store, d);
        if (!existsSync(path)) j.steps.push({ n: n++, path, kind: "dir", pre: null, post: "dir", done: false });
      }
    }
    for (const i of files) j.steps.push({ n: n++, path: i.path, kind: "file", pre: i.prevHash ?? null, post: i.remove ? null : sha(i.next), mode: existsSync(i.path) ? statSync(i.path).mode & 0o777 : undefined, ...(i.scope ? { role: i.scope } : {}), done: false });
    // folders this run will create for new files (so --remove can take out only those)
    const newDirs: string[] = [];
    for (const s of j.steps) {
      if (s.kind !== "file" || s.pre !== null) continue;
      for (let d = dirname(s.path); d !== dirname(d) && !existsSync(d) && !newDirs.includes(d); d = dirname(d)) newDirs.push(d);
    }
    // never the store or anything in it; only inside the project or BrainOS's own config folder
    const under = (x: string, root: string) => x === root || x.startsWith(root.endsWith("/") ? root : root + "/");
    let projReal = plan.env.project;
    try { projReal = realpathSync(plan.env.project); } catch { /* new */ }
    for (let k = newDirs.length - 1; k >= 0; k--) {
      const d = newDirs[k];
      const inProject = under(d, projReal) && !under(d, join(projReal, ".brain"));
      const inCfg = under(d, p.cfg) && d !== p.cfg;
      if (!inProject || d === projReal) { if (!inCfg) newDirs.splice(k, 1); }
    }
    // durable pre-images, then the journal
    for (const s of j.steps) if (s.kind === "file" && s.pre !== null) writeDurable(preImage(dir, s.n), readFileSync(s.path));
    writeDurable(journalPath(dir), JSON.stringify(j));
    point("after-journal");
    try {
      for (const s of j.steps) {
        if (s.kind === "dir") { mkdirSync(s.path); s.done = true; writeDurable(journalPath(dir), JSON.stringify(j)); point(`after-dir-${s.n}`); continue; }
        const item = files.find((f) => f.path === s.path)!;
        // a rewritten file keeps its mode (0600 stays 0600)
        const mode = item.mode ?? (existsSync(s.path) ? statSync(s.path).mode & 0o777 : 0o644);
        // a dated backup of a user-wide file before it is changed
        if (item.scope === "laptop" && s.pre !== null) backups[s.path] = backupLaptopFile(plan.env, s.path, readFileSync(preImage(dir, s.n)));
        replaceFile(dir, j, s, item.remove ? null : Buffer.from(item.next), mode);
        // re-read and compare byte for byte before any per-folder entry goes; a miss rolls everything back
        if (item.verify) {
          point(`verify-${s.n}`);
          if (hashOf(s.path) !== s.post) throw new SetupConflictError(s.path, "");
        }
      }
      extra.beforeCommit?.(dir);
      if (extra.laptopOnly) {
        point("before-commit");
        unlinkSync(journalPath(dir));
        for (const s of j.steps) try { unlinkSync(preImage(dir, s.n)); } catch { /* none */ }
        tidyMigratedDirs(p.cfg, j);
        return { status: "applied", txn, message: "Applied." };
      }
      // metadata last: ledger, baseline (first run only), receipt
      const ledger = readJson<InstallLedger>(ledgerFile(dir)) ?? { install: id, project: plan.env.project, entries: {}, runs: [] };
      for (const s of j.steps) {
        if (s.kind !== "file") continue;
        const item = files.find((f) => f.path === s.path)!;
        // user-wide entries belong to the laptop ledger, migrated files to their own install
        if (item.scope) continue;
        if (item.remove) { delete ledger.entries[s.path]; continue; }
        const prev = ledger.entries[s.path];
        // a rerun that finds bytes setup did not write keeps the first baseline but marks the entry
        // mixed: the baseline no longer describes everything in the file
        const mixed = !!prev && (prev.mixed === true || (prev.written !== null && s.pre !== prev.written));
        ledger.entries[s.path] = { path: s.path, resource: item.resource, kind: prev?.kind ?? (s.pre === null ? "created" : "replaced"), written: s.post, pre: prev ? prev.pre : s.pre, ...(mixed ? { mixed: true } : {}) };
        const base = join(baselineDir(dir), sha(s.path));
        // the baseline belongs to the first run that touched this file; with no ledger
        // entry left (removed earlier) any old copy is stale and is replaced
        if (!prev && existsSync(base)) unlinkSync(base);
        if (!existsSync(base) && s.pre !== null) writeDurable(base, readFileSync(preImage(dir, s.n)));
      }
      for (const i of plan.items) if (i.action === "adopt") ledger.entries[i.path] = { path: i.path, resource: i.resource, kind: "adopted", written: null, pre: hashOf(i.path) };
      // machine-wide files this project uses but another setup already wrote: a
      // reference, so another project's undo keeps them
      for (const i of plan.items) {
        if (i.action === "keep" && i.outside && SHARED.has(i.resource) && !ledger.entries[i.path]) {
          ledger.entries[i.path] = { path: i.path, resource: i.resource, kind: "shared", written: hashOf(i.path), pre: null };
        }
      }
      // this project's own migrated entry is marked in memory, before its ledger is written
      for (const i of plan.items) if (i.scope === "migrate" && i.owner === dir && ledger.entries[i.path]) ledger.entries[i.path] = { ...ledger.entries[i.path], mixed: true };
      ledger.runs.push(txn);
      ledger.dirs = [...new Set([...(ledger.dirs ?? []), ...newDirs])];
      // the ledger as it was before this run, journalled first: a crash before the commit
      // rolls the ledger and the receipt back with the files
      const ledgerBefore = existsSync(ledgerFile(dir)) ? readFileSync(ledgerFile(dir)) : null;
      if (ledgerBefore) writeDurable(ledgerPreImage(dir), ledgerBefore);
      j.ledger = ledgerBefore ? "saved" : "absent";
      writeDurable(journalPath(dir), JSON.stringify(j));
      writeDurable(receiptFile(dir, txn), JSON.stringify({ txn, steps: j.steps.map((s) => ({ n: s.n, path: s.path, kind: s.kind, pre: s.pre, post: s.post, ...(s.mode !== undefined ? { mode: s.mode } : {}), ...(s.role ? { role: s.role } : {}) })) }));
      for (const s of j.steps) if (s.kind === "file" && s.pre !== null) writeDurable(join(dir, "receipts", txn, `${s.n}.pre`), readFileSync(preImage(dir, s.n)));
      writeDurable(ledgerFile(dir), JSON.stringify(ledger, null, 2));
      point("before-commit");
      j.state = "committed";
      unlinkSync(journalPath(dir));
      for (const s of j.steps) try { unlinkSync(preImage(dir, s.n)); } catch { /* none */ }
      try { unlinkSync(ledgerPreImage(dir)); } catch { /* none */ }
      // only now: a rolled-back run must never leave a record that reads as "removed by you"
      try { recordLaptop(plan, j, backups, dir); } catch { /* recorded at the next run (a keep records it) */ }
      tidyMigratedDirs(p.cfg, j);
      return { status: "applied", txn, message: "Applied." };
    } catch (e) {
      if (e instanceof Error && e.message.startsWith("crash at ")) throw e; // simulated crash: leave the journal for recovery
      const r = recover(dir);
      if (e instanceof SetupConflictError) return { status: "conflict", message: e.message, conflicts: r.conflicts };
      // a folder or file the user can't write (a read-only ~/.claude): a plain line, everything rolled back
      const code = (e as NodeJS.ErrnoException)?.code;
      if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
        const at = (e as NodeJS.ErrnoException).path;
        const file = at ? at.replace(/\.brainos-(?:tmp|capture)-[^/]*$/, "") : "a file";
        return { status: "blocked", message: NO_PERMISSION(file), conflicts: r.conflicts };
      }
      throw e;
    }
  } finally {
    release!();
  }
}

/**
 * A folder a migration emptied (a linked project's .claude after its settings
 * file and .gitignore went) is removed when setup created it: an install
 * ledger lists it among the folders it made. Undo recreates it with the files.
 */
function tidyMigratedDirs(cfg: string, j: Journal): void {
  const emptied = new Set(j.steps.filter((s) => s.role === "migrate" && s.post === null).map((s) => dirname(s.path)));
  if (!emptied.size) return;
  let dirs: string[] = [];
  try { dirs = readdirSync(join(cfg, "installs")); } catch { return; }
  const made = new Set(dirs.flatMap((d) => readJson<InstallLedger>(ledgerFile(join(cfg, "installs", d)))?.dirs ?? []));
  for (const d of emptied) {
    if (!made.has(d)) continue;
    try { if (lstatSync(d).isDirectory() && readdirSync(d).length === 0) rmdirSync(d); } catch { /* gone, or not empty */ }
  }
}

/** A dated copy of a user-wide file's earlier bytes. */
function backupLaptopFile(env: SetupEnv, path: string, bytes: Buffer): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dir = paths(env).laptopBackups;
  const b = join(dir, `${basename(path)}.${stamp}`);
  writeDurable(b, bytes);
  // keep the first and the latest copy of each file, not one per write
  try {
    const mine = readdirSync(dir).filter((f) => f.startsWith(`${basename(path)}.`) && !f.includes(".tmp-")).sort();
    for (const f of mine.slice(1, -1)) unlinkSync(join(dir, f));
  } catch { /* best effort */ }
  return b;
}

/**
 * After the writes: the laptop ledger records each tool's user-wide
 * entries (written, earlier bytes, backup); each migrated per-folder file's own
 * install ledger marks it mixed, so that install's remove takes out only
 * BrainOS entries and never restores an old copy over it.
 */
function recordLaptop(plan: Plan, j: Journal, backups: Record<string, string>, ownDir: string): void {
  const env = plan.env;
  const l = readLaptopLedger(env);
  let changed = false;
  const now = new Date().toISOString();
  for (const i of plan.items) {
    if (!i.laptopTool) continue;
    const s = j.steps.find((x) => x.path === i.path && x.kind === "file");
    const prev = l.tools[i.laptopTool];
    if (s) {
      // Only the first write can be undone as a whole file. Any later write (a
      // reinstall, a re-added event) may sit on top of the user's own edits, so from
      // then on removal takes out BrainOS's entries only (never the first backup, never a delete).
      l.tools[i.laptopTool] = prev
        ? { path: i.path, at: now, txn: j.txn, pre: prev.pre, written: s.post, backup: null, rewritten: true }
        : { path: i.path, at: now, txn: j.txn, pre: s.pre, written: s.post, backup: backups[i.path] ?? null };
      changed = true;
    } else if (i.action === "keep" && !prev) {
      // entries already there from an earlier build: recorded now, so a later removal by hand is recognised
      l.tools[i.laptopTool] = { path: i.path, at: now, txn: null, pre: null, written: hashOf(i.path), backup: null };
      changed = true;
    }
  }
  if (changed) writeLaptopLedger(env, l);
  for (const i of plan.items) {
    if (i.scope !== "migrate" || !i.owner || !j.steps.some((x) => x.path === i.path)) continue;
    if (i.owner === ownDir) continue; // marked before the journal closed
    const ol = readJson<InstallLedger>(ledgerFile(i.owner));
    const e = ol?.entries[i.path];
    if (!ol || !e) continue;
    ol.entries[i.path] = { ...e, mixed: true };
    writeDurable(ledgerFile(i.owner), JSON.stringify(ol, null, 2));
  }
}

/**
 * Give a file this install leaves behind to another install, as its creator,
 * so the last project's remove takes it out: preferably one that uses the
 * router. False when there is no other install (the file then stays listed
 * here). Called under the setup lock.
 */
function handOverTo(cfg: string, mine: string, path: string, resource: string): boolean {
  let dirs: string[] = [];
  try { dirs = readdirSync(join(cfg, "installs")).filter((d) => d !== mine).sort(); } catch { return false; }
  const ledgers = dirs.map((d) => ({ d, l: readJson<InstallLedger>(ledgerFile(join(cfg, "installs", d))) })).filter((x) => !!x.l?.entries);
  const router = join(cfg, "router.sh");
  const heir = ledgers.find((x) => router in x.l!.entries) ?? ledgers[0];
  if (!heir) return false;
  const l = heir.l!;
  if (!(path in l.entries)) l.entries[path] = { path, resource, kind: "created", written: hashOf(path), pre: null };
  writeDurable(ledgerFile(join(cfg, "installs", heir.d)), JSON.stringify(l, null, 2));
  return true;
}

/** True when another install's ledger lists `path` (a shared, reference-counted file). */
export function usedByOtherInstall(cfg: string, mine: string, path: string): boolean {
  let dirs: string[] = [];
  try { dirs = readdirSync(join(cfg, "installs")); } catch { return false; }
  return dirs.some((d) => d !== mine && !!readJson<InstallLedger>(ledgerFile(join(cfg, "installs", d))) && path in (readJson<InstallLedger>(ledgerFile(join(cfg, "installs", d)))!.entries ?? {}));
}

/**
 * Undo one run's change to a shared per-folder file (the folder links file or
 * the routing table): this folder's entries go back to what they were before
 * the run; every other folder's entry stays byte for byte. Null when the file
 * can't be read safely (then nothing is changed); `left` says whether an
 * entry for this folder is still in it.
 */
function undoOwnEntry(resource: "link" | "routing", path: string, before: string | null, project: string): { left: boolean } | null {
  let real = project;
  try { real = realpathSync(project); } catch { /* gone */ }
  const store = join(real, ".brain");
  let now: string | null = null;
  try { now = readFileSync(path, "utf8"); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") return null; }
  let next: string | null;
  let left: boolean;
  if (resource === "link") {
    type Entry = { path: string; store?: string };
    const parse = (t: string | null): { version: number; entries: Entry[] } | null => {
      if (t === null) return { version: 1, entries: [] };
      try { const m = JSON.parse(t); return m && Array.isArray(m.entries) ? m : null; } catch { return null; }
    };
    const cur = parse(now), pre = parse(before);
    if (!cur || !pre) return null;
    const preKeys = new Set(pre.entries.map((x) => JSON.stringify(x)));
    // this folder's entries the run added go; one that was there before stays
    const entries = cur.entries.filter((x) => x.store !== store || preKeys.has(JSON.stringify(x)));
    left = entries.some((x) => x.store === store);
    next = entries.length === 0 && before === null ? null : JSON.stringify({ ...cur, entries }, null, 2) + "\n";
    if (entries.length === cur.entries.length) return { left };
  } else {
    const lines = (t: string | null) => (t ?? "").split("\n").filter(Boolean);
    const mine = (l: string) => l.split("\t")[0] === real;
    const preMine = lines(before).filter(mine);
    const kept = [...lines(now).filter((l) => !mine(l)), ...preMine].sort();
    left = preMine.length > 0;
    next = kept.length === 0 && before === null ? null : kept.map((l) => l + "\n").join("");
    if (next === now) return { left };
  }
  if (next === null) { if (now !== null) unlinkSync(path); }
  else writeDurable(path, next, 0o600);
  return { left };
}

/**
 * Undo the latest run: only files still equal to what that run wrote.
 *
 * Updates: BrainOS never updates itself; it tells the user to run setup again
 * with the newer version. That rerun (or `--refresh`) is a run like any other,
 * so `--undo` right after an update takes the update back. This folder's MCP
 * route returns to the previous BrainOS, whose program copy the rerun kept
 * (pruneRuntimes keeps the one the hooks used before). With this the only
 * set-up project, router.sh and so every hook return to it too. With another
 * set-up project on the computer, router.sh is shared and stays on the newer
 * version, and so does the launcher it names: that launcher is handed over to
 * a project that still uses the router, as remove does, so the hooks of every
 * project keep running. A second `--undo` then undoes the run before it.
 * Nothing adds runs on its own.
 */
export function undoLatest(cfg: string, project: string): ApplyResult {
  const id = installId(project);
  const dir = installDir(cfg, id);
  type Receipt = { steps: Array<{ n: number; path: string; kind: string; pre: string | null; post: string | null; mode?: number; role?: "laptop" | "migrate" }> };
  const first = readJson<InstallLedger>(ledgerFile(dir))?.runs.at(-1);
  if (!first || !readJson<Receipt>(receiptFile(dir, first))) return { status: "noop", message: "Nothing to undo." };
  let release: () => void;
  try { release = acquireSetupLock(cfg, `undo-${first}`); } catch (e) { if (e instanceof SetupBusyError) return { status: "busy", message: e.message }; throw e; }
  const kept: string[] = [];
  const shared: string[] = [];
  try {
    if (recoverAll(cfg).failed.includes(dir)) return { status: "conflict", message: `An earlier setup of this project was interrupted and could not be rolled back automatically. Its record is in ${journalPath(dir)}; nothing was changed.` };
    // read under the lock, after recovery: a rolled-back run is no longer in the ledger
    const ledger = readJson<InstallLedger>(ledgerFile(dir));
    const txn = ledger?.runs.at(-1);
    const receipt = txn ? readJson<Receipt>(receiptFile(dir, txn)) : null;
    if (!ledger || !txn || !receipt) return { status: "noop", message: "Nothing to undo." };
    for (const s of [...receipt.steps].reverse()) {
      if (s.kind !== "file") continue; // the store is never removed
      // the run that added the user-wide entries takes them out again;
      // a migrated folder gets its own entries back (else it would have none)
      if (s.role === "migrate" || s.role === "laptop") {
        const cur = hashOf(s.path);
        if (cur === s.post) {
          if (s.pre === null) { if (cur !== null) unlinkSync(s.path); }
          else writeDurable(s.path, readFileSync(join(dir, "receipts", txn, `${s.n}.pre`)), existsSync(s.path) ? statSync(s.path).mode & 0o777 : 0o644);
        } else if (s.role === "laptop") {
          // edited since: only BrainOS's own entries go, the user's other lines stay byte for byte
          const stripped = stripOurGlobalEntries(s.path, hooksFileTool(s.path, cfg)); // a linked file: its tool from where the link sits
          if (stripped === null) kept.push(s.path);
          else if (stripped !== false) writeDurable(s.path, stripped, statSync(s.path).mode & 0o777);
        } else kept.push(s.path);
        if (s.role === "laptop") forgetLaptopTool(cfg, s.path);
        continue;
      }
      // The folder links file and the routing table are shared, but each project
      // owns its own entry in them: this run's entry for this folder is taken out
      // (or its earlier one put back), every other project's entry stays, as
      // remove does.
      const resource = ledger.entries[s.path]?.resource ?? (s.path === join(cfg, "workspaces.json") ? "link" : s.path === join(cfg, "dispatch.tsv") ? "routing" : null);
      if (resource === "link" || resource === "routing") {
        const before = s.pre === null ? null : readFileSync(join(dir, "receipts", txn, `${s.n}.pre`), "utf8");
        const r = undoOwnEntry(resource, s.path, before, ledger.project ?? project);
        if (r === null) { kept.push(s.path); continue; }
        const e = ledger.entries[s.path];
        if (!r.left) delete ledger.entries[s.path]; // nothing of this folder's is left in it
        else if (e) e.written = hashOf(s.path);
        continue;
      }
      // A machine-wide file another project still uses stays as it is. When it
      // was there before this run and an earlier run of this project is left,
      // this project keeps it listed (its hooks and MCP server still use it),
      // so removing the other project later does not take it away from here.
      if (usedByOtherInstall(cfg, id, s.path)) {
        shared.push(s.path);
        if (s.pre === null || ledger.runs.length <= 1) delete ledger.entries[s.path];
        continue;
      }
      // The launcher the router names stays with the router: the router exits
      // quietly when its launcher is missing, so deleting it would stop every
      // BrainOS hook on this computer. The router step comes after the launcher
      // step in a run, so here (in reverse) the router is already as it stays.
      if (s.pre === null && routerTarget(join(cfg, "router.sh"))?.launcher === s.path && existsSync(s.path)) {
        if (handOverTo(cfg, id, s.path, "launcher")) { shared.push(s.path); delete ledger.entries[s.path]; }
        continue;
      }
      if (/[\\/]\.brain[\\/]seed[\\/]/.test(s.path)) continue; // the seed-once marker stays
      const cur = hashOf(s.path);
      // already as it was before the run (an undo that stopped half way, run again)
      if (cur !== s.pre) {
        if (cur !== s.post) {
          // a user-wide Codex or Cursor hooks file edited since: as for Claude Code, only
          // BrainOS's own entries go and the user's other lines stay byte for byte. Any
          // other file (CLAUDE.md, a per-folder settings file) is theirs now and keeps
          // its ledger entry, so remove can still take BrainOS's part out.
          const t = laptopToolOf(cfg, s.path);
          const stripped = t === "codex" || t === "cursor" ? stripOurGlobalEntries(s.path, t) : null;
          if (stripped === null) { kept.push(s.path); continue; } // edited since: theirs now
          if (stripped !== false) writeDurable(s.path, stripped, statSync(s.path).mode & 0o777);
          delete ledger.entries[s.path];
          forgetLaptopTool(cfg, s.path);
          continue;
        }
        if (s.pre === null) unlinkSync(s.path);
        // a file the run removed is not there to take a mode from
        else writeDurable(s.path, readFileSync(join(dir, "receipts", txn, `${s.n}.pre`)), (s.mode ?? (cur !== null ? statSync(s.path).mode : 0o644)) & 0o777);
      }
      const e = ledger.entries[s.path];
      if (e && s.pre === null) delete ledger.entries[s.path];
      else if (e) e.written = s.pre;
      // BrainOS took its own Codex/Cursor entries out: the laptop record goes too, or the
      // next setup reads their absence as "off by your choice" (as remove does)
      const tool = laptopToolOf(cfg, s.path);
      if (tool && (!existsSync(s.path) || stripOurGlobalEntries(s.path, tool) === false)) forgetLaptopTool(cfg, s.path);
    }
    ledger.runs.pop();
    writeDurable(ledgerFile(dir), JSON.stringify(ledger, null, 2));
  } finally { release!(); }
  const notes = [kept.length ? `Undone, except files you changed since: ${kept.join(", ")}` : "Undone. Your BrainOS data in .brain was kept."];
  if (shared.length) notes.push("Shared files other projects on this computer still use were kept.");
  return { status: "applied", message: notes.join(" ") };
}

/** The tool whose user-wide hooks file this is (by its place under the home folder). */
function laptopToolOf(cfg: string, path: string): Tool | null {
  const home = dirname(dirname(cfg));
  const is = (f: string) => path === f || path === realTarget(f);
  return is(join(home, ".claude", "settings.json")) ? "claude-code" : is(join(home, ".codex", "hooks.json")) ? "codex" : is(join(home, ".cursor", "hooks.json")) ? "cursor" : null;
}
/**
 * The tool a user-wide hooks file belongs to, named by where it sits (a link's
 * target can have any name), else by its own name. `cfg` is BrainOS's config
 * folder; without it the user's home folder is assumed.
 */
export function hooksFileTool(path: string, cfg: string = join(homedir(), ".config", "brain-os")): Tool {
  return laptopToolOf(cfg, path) ?? (path.endsWith("/.codex/hooks.json") ? "codex" : path.endsWith("/.cursor/hooks.json") ? "cursor" : "claude-code");
}
/** Drop the laptop ledger's record for that file's tool (an undo: nothing to detect as "removed by you"). */
export function forgetLaptopTool(cfg: string, path: string): void {
  const t = laptopToolOf(cfg, path);
  const file = join(cfg, "installs", "laptop.json");
  const l = readJson<LaptopLedger>(file);
  if (!t || !l || !l.tools?.[t]) return;
  delete l.tools[t];
  writeDurable(file, JSON.stringify(l, null, 2) + "\n");
}
/**
 * BrainOS's own user-wide entries taken out of a hooks file, every other byte
 * kept. New text; false when there is nothing of ours; null when that can't
 * be done without reformatting the file (then nothing is changed).
 */
export function stripOurGlobalEntries(path: string, tool?: Tool): string | false | null {
  const t = tool ?? hooksFileTool(path);
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch { return false; }
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { return null; }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return null;
  const d = doc as Record<string, unknown>;
  if (!d.hooks || typeof d.hooks !== "object" || Array.isArray(d.hooks)) return false;
  const hooks = d.hooks as Record<string, unknown>;
  let changed = false;
  for (const ev of Object.keys(hooks)) {
    const list = hooks[ev];
    if (!Array.isArray(list)) continue;
    const keep = list.filter((x) => !isOurGlobalEntry(x, t));
    if (keep.length !== list.length) { changed = true; if (keep.length) hooks[ev] = keep; else delete hooks[ev]; }
  }
  if (!changed) return false;
  // a "hooks" object left empty held only BrainOS's entries: it goes with them
  if (Object.keys(hooks).length === 0) delete d.hooks;
  const m = /\n([ \t]+)\S/.exec(text);
  const ind = m ? (m[1].startsWith("\t") ? "\t" : m[1].length) : /\n./.test(text.trimEnd()) ? 2 : undefined;
  const nl = text.endsWith("\n") ? "\n" : "";
  if (JSON.stringify(JSON.parse(text), null, ind) + nl !== text) return null;
  return JSON.stringify(d, null, ind) + nl;
}

export function pendingRecovery(cfg: string, _project?: string): boolean {
  try { return readdirSync(join(cfg, "installs")).some((d) => existsSync(journalPath(join(cfg, "installs", d)))); } catch { return false; }
}

/** Early pre-release builds recorded an exclude block: once its note is shown, forget it (never touch the file). */
export function forgetLegacyIgnore(cfg: string, project: string): void {
  const dir = installDir(cfg, installId(project));
  const file = ledgerFile(dir);
  let release: () => void;
  try { release = acquireSetupLock(cfg, `legacy${Date.now().toString(36)}`); } catch { return; }
  try {
    const l = readJson<InstallLedger>(file);
    if (!l) return;
    let changed = false;
    for (const [k, e] of Object.entries(l.entries)) if (e.resource === "ignore") { delete l.entries[k]; changed = true; }
    if (changed) writeFileSync(file, JSON.stringify(l, null, 2) + "\n", { mode: 0o600 });
  } finally { release(); }
}
