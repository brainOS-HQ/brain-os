// Telling the user about a newer BrainOS (the update path for setup installs).
//
// After `npx brain-os setup` the hooks and the MCP entry run an installed copy,
// so a newer npm release changes nothing until the user reruns setup. BrainOS
// only tells: it never downloads or installs anything by itself.
//
// - One registry check per UTC day: GET the `latest` dist-tag of brain-os,
//   2 s timeout, no redirects, every error swallowed, nothing logged. It runs
//   only in the MCP server, after the server is connected (never in a hook,
//   never in the user's wait). The result is cached in
//   ~/.config/brain-os/update-check.json.
// - The start note and session_bootstrap read only that cache: one line, at
//   most once per UTC day on this computer, only when the cached release is
//   newer than the copy that is running (x.y.z only; equal, older, a
//   pre-release or garbage gives nothing).
// - Off, with no request and no line: DO_NOT_TRACK (also when it was saved
//   earlier by usage counting), a CI marker, or a development checkout (the
//   test suite runs from one).
//
// No content, path, id or version of this copy is sent: the request is a
// plain GET of a public document.

import { closeSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { isNewerVersion } from "./version.js";
import { truthy, isCi } from "./env-flags.js";

export const UPDATE_CHECK_URL = "https://registry.npmjs.org/brain-os/latest";
export const UPDATE_TIMEOUT_MS = 2000;

/**
 * The update line. `routed`: the
 * install made by setup, whose update command is setup again. A plain
 * `npx brain-os` install keeps the serve command.
 */
export const UPDATE_LINE = (latest: string, routed: boolean): string =>
  routed
    ? `BrainOS ${latest} is available. To update, run npx brain-os@latest setup in this project folder (and in each other folder you set up), then restart your AI tool.`
    : `BrainOS ${latest} is available. To update, run npx brain-os@latest serve, then restart your AI tool.`;

/** `setup --check` version line. */
export const CHECK_VERSION = (current: string, latest: string | null): string =>
  latest ? `Version: ${current} (${latest} is available; run npx brain-os@latest setup in this project folder)` : `Version: ${current}`;

// x.y.z only, each part at most 9 digits (a broken or hostile answer never makes a long line)
const RELEASE = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
const RELEASE_MAX_CHARS = 32;
/** The registry document is small (about 2 KB); a larger answer is not read past this. */
export const UPDATE_MAX_BODY_BYTES = 64 * 1024;
const isRelease = (v: unknown): v is string => typeof v === "string" && v.length <= RELEASE_MAX_CHARS && RELEASE.test(v);
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export interface UpdateCache {
  v: 1;
  /** UTC day of the last registry check (written before the request, so an offline day is not retried). */
  checked_day: string | null;
  /** The registry's latest release at that check, or null. */
  latest: string | null;
  /** UTC day the line was last put into a start note or session_bootstrap. */
  shown_day: string | null;
}

/** Fetches the registry document; tests inject one. */
export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

export interface UpdateOptions {
  /** Home folder; the cache lives under <home>/.config/brain-os. */
  home?: string;
  env?: Record<string, string | undefined>;
  /** Folder holding this copy's package.json. */
  packageRoot?: string;
  /** The running version (default: packageRoot's package.json). */
  version?: string;
  now?: () => Date;
  fetch?: Fetcher;
  timeoutMs?: number;
}

const DEFAULT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

interface Resolved { home: string; env: Record<string, string | undefined>; packageRoot: string; now: () => Date }
function resolve(o: UpdateOptions): Resolved {
  return { home: o.home ?? homedir(), env: o.env ?? process.env, packageRoot: o.packageRoot ?? DEFAULT_ROOT, now: o.now ?? (() => new Date()) };
}

const configDir = (home: string) => join(home, ".config", "brain-os");
export const updateCachePath = (home: string = homedir()): string => join(configDir(home), "update-check.json");
const utcDay = (d: Date) => d.toISOString().slice(0, 10);

/** The running version, or null when package.json can't be read. */
export function runningVersion(o: UpdateOptions = {}): string | null {
  if (o.version !== undefined) return o.version;
  try {
    const v = (JSON.parse(readFileSync(join(resolve(o).packageRoot, "package.json"), "utf8")) as { version?: unknown }).version;
    return typeof v === "string" ? v : null;
  } catch { return null; }
}

/** True when no check runs and no line is shown. */
export function updateCheckOff(o: UpdateOptions = {}): boolean {
  const r = resolve(o);
  if (truthy(r.env.DO_NOT_TRACK) || isCi(r.env)) return true;
  // DO_NOT_TRACK seen once by usage counting is remembered there (editors often start BrainOS without shell variables)
  try { if (readFileSync(join(configDir(r.home), "usage-off"), "utf8").trim() === "do_not_track") return true; } catch { /* no saved setting */ }
  // a development checkout (and the test suite, which runs from one) never asks npm
  return existsSync(join(r.packageRoot, "tsconfig.json"));
}

/** The cache, or null when missing, unreadable or malformed (then it is simply rebuilt). */
export function readUpdateCache(home: string = homedir()): UpdateCache | null {
  try {
    const x = JSON.parse(readFileSync(updateCachePath(home), "utf8")) as Record<string, unknown>;
    if (!x || typeof x !== "object" || Array.isArray(x) || x.v !== 1) return null;
    const day = (v: unknown) => v === null || (typeof v === "string" && DAY.test(v));
    if (!day(x.checked_day) || !day(x.shown_day)) return null;
    if (!(x.latest === null || isRelease(x.latest))) return null;
    return { v: 1, checked_day: x.checked_day as string | null, latest: x.latest as string | null, shown_day: x.shown_day as string | null };
  } catch { return null; }
}

/** Merge `patch` into the cache (re-read just before, tmp + rename). False when it could not be written. */
function writeCache(home: string, patch: Partial<UpdateCache>): boolean {
  const base = readUpdateCache(home) ?? { v: 1, checked_day: null, latest: null, shown_day: null };
  const next: UpdateCache = { ...base, ...patch, v: 1 };
  const dir = configDir(home);
  const tmp = join(dir, `.update-check-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const fd = openSync(tmp, "wx", 0o600);
    try { writeSync(fd, JSON.stringify(next) + "\n"); } finally { closeSync(fd); }
    renameSync(tmp, updateCachePath(home));
    return true;
  } catch {
    try { unlinkSync(tmp); } catch { /* never made */ }
    return false;
  }
}

/**
 * Once per UTC day: ask the registry for the latest release and cache it.
 * Never throws; "off", "fresh" (already checked today), "checked" or "failed".
 */
export async function refreshUpdateCache(o: UpdateOptions = {}): Promise<"off" | "fresh" | "checked" | "failed"> {
  try {
    const r = resolve(o);
    if (updateCheckOff(o)) return "off";
    const today = utcDay(r.now());
    if (readUpdateCache(r.home)?.checked_day === today) return "fresh";
    // the day is marked first: several servers starting together ask once, and an offline day is not retried
    if (!writeCache(r.home, { checked_day: today })) return "failed";
    const f: Fetcher = o.fetch ?? ((url, init) => fetch(url, init));
    const res = await f(UPDATE_CHECK_URL, { headers: { Accept: "application/json", "User-Agent": "brain-os" }, redirect: "error", signal: AbortSignal.timeout(o.timeoutMs ?? UPDATE_TIMEOUT_MS) });
    if (!res.ok) { try { await res.body?.cancel(); } catch { /* nothing to read */ } return "failed"; }
    const text = await readCapped(res, UPDATE_MAX_BODY_BYTES);
    if (text === null) return "failed";
    const v = (JSON.parse(text) as { version?: unknown })?.version;
    if (!isRelease(v)) return "failed";
    return writeCache(r.home, { latest: v }) ? "checked" : "failed";
  } catch {
    return "failed";
  }
}

/** The body as text, or null when it is (or says it is) larger than `max` bytes; reading stops at the cap. */
async function readCapped(res: Response, max: number): Promise<string | null> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) { try { await res.body?.cancel(); } catch { /* nothing to read */ } return null; }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) { try { await reader.cancel(); } catch { /* already closed */ } return null; }
    parts.push(value);
  }
  return Buffer.concat(parts).toString("utf8");
}

/** The cached release when it is newer than the running one; never marks anything (stderr, `setup --check`). */
export function newerCached(o: UpdateOptions = {}): string | null {
  if (updateCheckOff(o)) return null;
  const latest = readUpdateCache(resolve(o).home)?.latest;
  const current = runningVersion(o);
  return latest && current && isNewerVersion(latest, current) ? latest : null;
}

/** The line for today's start note, or null (off, nothing newer, or already shown today). Marks nothing. */
export function pendingUpdateLine(o: UpdateOptions & { routed: boolean }): string | null {
  const latest = newerCached(o);
  if (!latest) return null;
  const r = resolve(o);
  if (readUpdateCache(r.home)?.shown_day === utcDay(r.now())) return null;
  return UPDATE_LINE(latest, o.routed);
}

/**
 * The line to offer now, not yet marked, or null: also null when the cache
 * can't be written, so a broken config folder never repeats the line at every
 * start. Call markUpdateShown only once the line is in the output.
 */
export function offerUpdateLine(o: UpdateOptions & { routed: boolean }): string | null {
  const line = pendingUpdateLine(o);
  return line && writeCache(resolve(o).home, {}) ? line : null;
}

/** Record that today's line went out. False when it could not be saved. */
export function markUpdateShown(o: UpdateOptions = {}): boolean {
  const r = resolve(o);
  return writeCache(r.home, { shown_day: utcDay(r.now()) });
}

/**
 * The line to add now, already marked as shown, or null. When the mark can't
 * be saved nothing is shown, so a broken config folder never repeats the line
 * at every start. Callers that may drop the line (the start pack's size
 * limit) use offerUpdateLine + markUpdateShown instead.
 */
export function takeUpdateLine(o: UpdateOptions & { routed: boolean }): string | null {
  const line = pendingUpdateLine(o);
  return line && markUpdateShown(o) ? line : null;
}
