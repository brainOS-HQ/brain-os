// Usage counting: one small message per UTC day of use, so BrainOS knows how
// many installs are in use. The message is exactly {install_id, version, date}:
// a random id made on this machine, the BrainOS version and the day. Nothing
// else is read or sent: no content, no files, no project names, no paths.
//
// Rules:
// - On by default, with the notice below shown before the first message.
// - Off with `brain-os telemetry off` or DO_NOT_TRACK=1 (made sticky by a
//   marker file, because editors often start BrainOS without shell variables).
// - Never in CI, a development checkout, a package marked private or a prerelease.
// - Never slows or breaks a tool call: the work runs after the result is
//   returned, one try with a 2 s timeout, every error swallowed, nothing logged
//   and nothing ever written to stdout (stdout carries the MCP frames).
//
// Imported only by src/index.ts and bin/brain-os.js, never by src/server.ts
// (tests/usage-ping.mjs checks it).

import { closeSync, existsSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

/** Where the message goes. A constant: tests inject a sender, never an address. */
export const USAGE_ENDPOINT = "https://app.brainos-hq.com/usage/ping";

/** The notice, word for word. Never paraphrase. */
export const BRAINOS_NOTICE =
  "BrainOS notice: BrainOS counts how many installs are in use. On each day it is used, it sends a random installation ID, the BrainOS version and the date. That's all. Usage counting never reads your content or your files, and never sends anything you save, ask or work on. The ID is not linked to your name, email or account. Our hosting provider, Cloudflare, processes your internet address to deliver the message; we do not save it. Turn it off anytime: run npx brain-os telemetry off or set DO_NOT_TRACK=1.";

export const SEND_TIMEOUT_MS = 2000;

// CI markers and the "set" rule live in env-flags.ts, shared with the update check.
import { CI_VARS, truthy, isCi } from "./env-flags.js";
export { CI_VARS, truthy, isCi };

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const RELEASE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export interface UsageRecord {
  v: 1;
  id: string;
  notice_shown: string | null;
  last_day: string | null;
  ended: boolean;
}

/** Status of the answer, or null when there was none (timeout, offline). */
export type Sender = (body: string) => Promise<number | null>;

export interface UsageOptions {
  /** Home folder; the files always live under <home>/.config/brain-os (never BRAIN_OS_CONFIG_DIR). */
  home?: string;
  /** Variables to read (DO_NOT_TRACK, CI markers). Default process.env. */
  env?: Record<string, string | undefined>;
  /** Folder holding the package.json of this BrainOS copy. */
  packageRoot?: string;
  now?: () => Date;
  send?: Sender;
}

interface Resolved { home: string; env: Record<string, string | undefined>; packageRoot: string; now: () => Date; send: Sender }

const DEFAULT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

function resolve(o: UsageOptions = {}): Resolved {
  return { home: o.home ?? homedir(), env: o.env ?? process.env, packageRoot: o.packageRoot ?? DEFAULT_ROOT, now: o.now ?? (() => new Date()), send: o.send ?? defaultSender() };
}

export const usageDir = (home: string = homedir()): string => join(home, ".config", "brain-os");
const recordPath = (home: string) => join(usageDir(home), "usage.json");
const markerPath = (home: string) => join(usageDir(home), "usage-off");

export const utcDay = (d: Date): string => d.toISOString().slice(0, 10);


// ---------------------------------------------------------------- the request

/** The only headers sent. No Authorization, cookie, Origin or custom header. */
export const REQUEST_HEADERS: Readonly<Record<string, string>> = Object.freeze({ "Content-Type": "application/json", "User-Agent": "brain-os" });

/** The body, built from the three values only. Exported so a test can check it byte for byte. */
export function buildBody(id: string, version: string, date: string): string {
  return JSON.stringify({ install_id: id, version, date });
}

/** One fetch, 2 s timeout, no redirects, every error swallowed, nothing logged. */
export function defaultSender(fetchImpl: typeof fetch = fetch, timeoutMs: number = SEND_TIMEOUT_MS): Sender {
  return async (body) => {
    try {
      const res = await fetchImpl(USAGE_ENDPOINT, {
        method: "POST",
        headers: { ...REQUEST_HEADERS },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      try { await res.body?.cancel(); } catch { /* nothing to read */ }
      return res.status;
    } catch {
      return null;
    }
  };
}

// ---------------------------------------------------------------- files

function ensureDir(home: string): void {
  mkdirSync(usageDir(home), { recursive: true, mode: 0o700 });
}

function tmpName(home: string): string {
  return join(usageDir(home), `.usage-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
}

function writeTmp(home: string, text: string): string {
  const tmp = tmpName(home);
  const fd = openSync(tmp, "wx", 0o600);
  try { writeSync(fd, text); } finally { closeSync(fd); }
  return tmp;
}

/** Replace a file atomically (tmp + rename). */
function replaceFile(home: string, path: string, text: string): void {
  ensureDir(home);
  const tmp = writeTmp(home, text);
  try { renameSync(tmp, path); } catch (e) { try { unlinkSync(tmp); } catch { /* gone */ } throw e; }
}

function valid(r: unknown): r is UsageRecord {
  if (!r || typeof r !== "object" || Array.isArray(r)) return false;
  const x = r as Record<string, unknown>;
  return x.v === 1 && typeof x.id === "string" && UUID_V4.test(x.id)
    && (x.notice_shown === null || (typeof x.notice_shown === "string" && DAY.test(x.notice_shown)))
    && (x.last_day === null || (typeof x.last_day === "string" && DAY.test(x.last_day)))
    && typeof x.ended === "boolean";
}

type Read = { kind: "ok"; rec: UsageRecord } | { kind: "missing" } | { kind: "damaged" } | { kind: "error" };

function readRecord(home: string): Read {
  let text: string;
  try {
    text = readFileSync(recordPath(home), "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "missing" } : { kind: "error" };
  }
  try {
    const r = JSON.parse(text);
    // A record from a newer BrainOS is left alone: no message, no rewrite.
    if (r && typeof r === "object" && typeof r.v === "number" && r.v > 1) return { kind: "error" };
    return valid(r) ? { kind: "ok", rec: r } : { kind: "damaged" };
  } catch {
    return { kind: "damaged" };
  }
}

const fresh = (): UsageRecord => ({ v: 1, id: randomUUID(), notice_shown: null, last_day: null, ended: false });
const text = (r: UsageRecord) => JSON.stringify(r) + "\n";

/**
 * The record, made on first use. Two processes creating at once end up with
 * one id (exclusive link; the loser reads the winner). A damaged file is
 * replaced with a fresh id (safe: the opt-out lives in its own marker). Any
 * other read error: null, and nothing is rewritten.
 */
export function loadOrCreate(home: string = homedir()): UsageRecord | null {
  const r = readRecord(home);
  if (r.kind === "ok") return r.rec;
  if (r.kind === "error") return null;
  try {
    ensureDir(home);
    if (r.kind === "damaged") {
      const rec = fresh();
      replaceFile(home, recordPath(home), text(rec));
      return rec;
    }
    const rec = fresh();
    const tmp = writeTmp(home, text(rec));
    try {
      linkSync(tmp, recordPath(home));
      return rec;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") return null;
      const again = readRecord(home);
      return again.kind === "ok" ? again.rec : null;
    } finally {
      try { unlinkSync(tmp); } catch { /* gone */ }
    }
  } catch {
    return null;
  }
}

function save(home: string, rec: UsageRecord): boolean {
  try { replaceFile(home, recordPath(home), text(rec)); return true; } catch { return false; }
}

/** "absent", the saved reason ("" when none was saved), or "error" (an unreadable marker counts as off). */
function readMarker(home: string): "absent" | "error" | { reason: string } {
  try {
    lstatSync(markerPath(home));
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "error";
  }
  try { return { reason: readFileSync(markerPath(home), "utf8").trim() }; } catch { return { reason: "" }; }
}

export type OffReason = "user" | "do_not_track" | "dev_checkout";

/** Turn counting off on this computer: write the marker and delete the id. Sends nothing. */
export function turnOff(reason: OffReason, home: string = homedir()): boolean {
  let ok = true;
  try { replaceFile(home, markerPath(home), reason + "\n"); } catch { ok = false; }
  try { unlinkSync(recordPath(home)); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") ok = false; }
  return ok;
}

/** DO_NOT_TRACK was seen: save the off setting (keeping an earlier reason) and delete the id. */
export function rememberDoNotTrack(home: string = homedir()): void {
  try {
    if (readMarker(home) === "absent") turnOff("do_not_track", home);
    else try { unlinkSync(recordPath(home)); } catch { /* already gone */ }
  } catch { /* never breaks a command */ }
}

// ---------------------------------------------------------------- the gate

export type Rule = "do_not_track" | "ci" | "turned_off" | "ended" | "private_build" | "dev_checkout" | "no_package" | "prerelease" | "on";

/** Version of this copy, or null when package.json can't be read. */
function readPackage(root: string): { version: string; private: boolean } | null {
  try {
    const p = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    if (!p || typeof p.version !== "string") return null;
    return { version: p.version, private: p.private === true };
  } catch {
    return null;
  }
}

/** Is this copy one that may count at all (rules 4 to 6)? */
export function buildRule(packageRoot: string = DEFAULT_ROOT): Rule {
  const pkg = readPackage(packageRoot);
  if (!pkg) return "no_package";
  if (pkg.private) return "private_build";
  if (existsSync(join(packageRoot, "tsconfig.json"))) return "dev_checkout";
  if (!RELEASE.test(pkg.version)) return "prerelease";
  return "on";
}

/**
 * The gate, first match wins. Seeing DO_NOT_TRACK writes the
 * marker so later starts without the variable stay off.
 */
export function gate(o: UsageOptions = {}): { rule: Rule; version: string | null; reason?: string } {
  const r = resolve(o);
  if (truthy(r.env.DO_NOT_TRACK)) {
    rememberDoNotTrack(r.home);
    return { rule: "do_not_track", version: null };
  }
  if (isCi(r.env)) return { rule: "ci", version: null };
  const m = readMarker(r.home);
  if (m !== "absent") return { rule: "turned_off", version: null, reason: typeof m === "object" ? m.reason : "" };
  const rec = readRecord(r.home);
  if (rec.kind === "ok" && rec.rec.ended) return { rule: "ended", version: null };
  const b = buildRule(r.packageRoot);
  if (b !== "on") return { rule: b, version: null };
  return { rule: "on", version: readPackage(r.packageRoot)!.version };
}

// ---------------------------------------------------------------- one day's message

/**
 * Send today's message when it is due. last_day is written before sending,
 * so an offline day is simply lost (no retry). A 410 answer ends counting on
 * this install for good.
 */
async function sendIfDue(r: Resolved, rec: UsageRecord, version: string, today: string): Promise<"sent" | "not_due" | "failed"> {
  if (rec.ended || rec.last_day === today) return "not_due";
  rec.last_day = today;
  if (!save(r.home, rec)) return "failed";
  const status = await r.send(buildBody(rec.id, version, today)).catch(() => null);
  if (status === 410 && readMarker(r.home) === "absent") {
    // Re-read: `telemetry off` may have deleted the id while the message was out.
    const now = readRecord(r.home);
    if (now.kind === "ok" && now.rec.id === rec.id) save(r.home, { ...now.rec, ended: true });
  }
  return "sent";
}

// ---------------------------------------------------------------- the MCP server

type ToolResult = { content?: unknown[]; [k: string]: unknown };

/**
 * Per-process counter for the MCP server. Every tool call does one string
 * compare; once per UTC day the gate and the message run in setImmediate,
 * after the result was handed back. The one exception: while the notice is
 * still due, claimNotice checks and saves "shown" just before the notice is
 * put into that result (a few small file calls, once per install).
 */
export class UsageCounter {
  private r: Resolved;
  private checkedDay: string | null = null;
  private noticeDue = false;
  private gaveUp = false;
  private busy: Promise<void> = Promise.resolve();

  constructor(o: UsageOptions = {}) {
    this.r = resolve(o);
  }

  /** At server start: make DO_NOT_TRACK sticky and learn whether the notice may be due. Writes no id. */
  prime(stderr: (line: string) => void = () => {}): void {
    try {
      const g = gate(this.r);
      if (g.rule !== "on") return;
      const rec = readRecord(this.r.home);
      if (rec.kind === "missing" || rec.kind === "damaged" || (rec.kind === "ok" && rec.rec.notice_shown === null)) {
        this.noticeDue = true;
        stderr(BRAINOS_NOTICE);
      }
    } catch { /* never breaks the server */ }
  }

  /**
   * While the notice may be due: check again that counting is still on and
   * no other process showed it, and save "shown" first. The notice goes into
   * the result only when that save worked (so an unwritable folder never
   * repeats it). Runs only until the notice is shown, never on the daily path.
   */
  private claimNotice(today: string): boolean {
    this.noticeDue = false;
    const g = gate(this.r);
    if (g.rule !== "on") return false;
    const rec = loadOrCreate(this.r.home);
    if (!rec) { this.gaveUp = true; return false; }
    if (rec.notice_shown !== null) return false;
    rec.notice_shown = today;
    if (!save(this.r.home, rec)) { this.gaveUp = true; return false; }
    return true;
  }

  /** Called with each tool result. Returns the result, with the notice added as a second item when due. */
  afterTool<T>(result: T): T {
    try {
      let out = result;
      const res = result as unknown as ToolResult;
      const today = utcDay(this.r.now());
      if (this.noticeDue && !this.gaveUp && res && typeof res === "object" && Array.isArray(res.content) && this.claimNotice(today)) {
        out = { ...res, content: [...res.content, { type: "text", text: BRAINOS_NOTICE }] } as unknown as T;
      }
      if (this.checkedDay !== today) {
        setImmediate(() => { this.busy = this.busy.then(() => this.check(today)).catch(() => {}); });
      }
      return out;
    } catch {
      return result;
    }
  }

  /** For tests: wait until queued checks and sends are done. */
  async settled(): Promise<void> {
    await new Promise((ok) => setImmediate(ok));
    await this.busy;
  }

  private async check(today: string): Promise<void> {
    if (this.checkedDay === today) return;
    const g = gate(this.r);
    if (g.rule !== "on" || !g.version || this.gaveUp) { this.checkedDay = today; return; }
    const rec = loadOrCreate(this.r.home);
    if (!rec) { this.checkedDay = today; return; }
    if (rec.notice_shown === null) {
      // Never send before the notice was in a tool result: show it on the next call.
      this.noticeDue = true;
      return;
    }
    this.checkedDay = today;
    await sendIfDue(this.r, rec, g.version, today);
  }
}

/**
 * Wrap server.tool and server.registerTool so every tool registered after
 * this goes through the counter. Writes nothing to stdout.
 */
export function installUsageWrapper(server: { tool: (...a: any[]) => unknown; registerTool?: (...a: any[]) => unknown }, counter: UsageCounter): void {
  const wrapLast = (args: any[]): any[] => {
    const i = args.length - 1;
    if (i < 0 || typeof args[i] !== "function") return args;
    const handler = args[i];
    const wrapped = async (...a: any[]) => counter.afterTool(await handler(...a));
    return [...args.slice(0, i), wrapped];
  };
  const tool = server.tool.bind(server);
  server.tool = (...a: any[]) => tool(...wrapLast(a));
  if (typeof server.registerTool === "function") {
    const reg = server.registerTool.bind(server);
    server.registerTool = (...a: any[]) => reg(...wrapLast(a));
  }
}

// ---------------------------------------------------------------- the CLI

/** CLI commands that count as a day of use. Everything else never counts. */
export function countsAsUse(command: string | undefined, args: string[]): boolean {
  if (command === "init") return true;
  if (command === "setup") return !["--check", "--dry-run", "--undo", "--remove"].some((f) => args.includes(f));
  if (command === "link") return !["--list", "--check", "--remove"].some((f) => args.includes(f));
  return false;
}

/**
 * After init, setup or link in a terminal a person runs: print the notice the
 * first time, then send today's message if due. No terminal: nothing at all.
 */
export async function cliUsage(command: string | undefined, args: string[], isTTY: boolean, say: (line: string) => void, o: UsageOptions = {}): Promise<"skipped" | "off" | "sent" | "not_due" | "failed"> {
  try {
    if (!isTTY || !countsAsUse(command, args)) return "skipped";
    const r = resolve(o);
    const g = gate(r);
    if (g.rule !== "on" || !g.version) return "off";
    const rec = loadOrCreate(r.home);
    if (!rec) return "failed";
    const today = utcDay(r.now());
    if (rec.notice_shown === null) {
      say("");
      say(BRAINOS_NOTICE);
      rec.notice_shown = today;
      if (!save(r.home, rec)) return "failed";
    }
    return await sendIfDue(r, rec, g.version, today);
  } catch {
    return "failed";
  }
}

/** The CLI waits at most this long for the message; the command never waits longer. */
export const CLI_WAIT_MS = 1000;

/** cliUsage, but never waits more than `waitMs`. Returns "late" when it stopped waiting. */
export async function cliUsageBounded(command: string | undefined, args: string[], isTTY: boolean, say: (line: string) => void, o: UsageOptions = {}, waitMs: number = CLI_WAIT_MS): Promise<string> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<string>((ok) => { timer = setTimeout(() => ok("late"), waitMs); timer.unref(); });
  try {
    return await Promise.race([cliUsage(command, args, isTTY, say, o), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** `brain-os setup` from a development checkout turns counting off on this computer. */
export function markDevCheckout(packageRoot: string, home: string = homedir()): boolean {
  if (!existsSync(join(packageRoot, "tsconfig.json"))) return false;
  if (readMarker(home) !== "absent") return false;
  return turnOff("dev_checkout", home);
}

// ---------------------------------------------------------------- brain-os telemetry

const RULE_TEXT: Record<Rule, string> = {
  on: "on",
  do_not_track: "off (DO_NOT_TRACK is set)",
  ci: "off (this looks like a CI run)",
  turned_off: "off (turned off with npx brain-os telemetry off)",
  ended: "off (counting has ended for this install)",
  private_build: "off (a package marked private never counts)",
  dev_checkout: "off (a development checkout never counts)",
  no_package: "off (this copy's package.json can't be read)",
  prerelease: "off (a prerelease version never counts)",
};

/** `brain-os telemetry off|on|status`. Never sends anything and never prints the id. */
export function telemetryCommand(sub: string | undefined, say: (line: string) => void, o: UsageOptions = {}): number {
  const r = resolve(o);
  if (sub === "off") {
    const ok = turnOff("user", r.home);
    if (!ok) { say("BrainOS could not save the setting in ~/.config/brain-os; usage counting may still be on."); return 1; }
    say("Usage counting is off. The random installation ID on this computer is deleted, and nothing more will be sent.");
    return 0;
  }
  if (sub === "on") {
    if (truthy(r.env.DO_NOT_TRACK)) {
      rememberDoNotTrack(r.home);
      say("DO_NOT_TRACK is set in this shell, so usage counting stays off. Unset it, then run npx brain-os telemetry on again.");
      return 0;
    }
    const m = readMarker(r.home);
    try { unlinkSync(markerPath(r.home)); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") { say("BrainOS could not change the setting in ~/.config/brain-os."); return 1; } }
    if (typeof m === "object" && m.reason === "do_not_track") say("The off setting that DO_NOT_TRACK saved is cleared.");
    if (isCi(r.env)) { say("This shell looks like a CI run, where usage counting stays off."); return 0; }
    const b = buildRule(r.packageRoot);
    if (b !== "on") { say(`Usage counting stays off for this copy of BrainOS: ${RULE_TEXT[b].replace(/^off \((.*)\)$/, "$1")}.`); return 0; }
    say("Usage counting is on.");
    say(BRAINOS_NOTICE);
    return 0;
  }
  if (sub === "status") {
    const dntSaved = truthy(r.env.DO_NOT_TRACK) && readMarker(r.home) === "absent";
    const g = gate(r);
    const saved: Record<string, string> = { do_not_track: "off (saved because DO_NOT_TRACK was set)", dev_checkout: "off (saved by setup from a development checkout)" };
    say(`Usage counting: ${g.rule === "turned_off" && g.reason && saved[g.reason] ? saved[g.reason] : RULE_TEXT[g.rule]}`);
    if (dntSaved) say("DO_NOT_TRACK is set, so the off setting is now saved and the random installation ID on this computer is deleted.");
    say("An editor may start BrainOS without your shell variables; the saved setting is what counts.");
    return 0;
  }
  say("Usage: npx brain-os telemetry off | on | status");
  return 2;
}
