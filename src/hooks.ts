// `brain-os hook --tool <claude-code|codex|cursor>`: one runner for every hook
// event of the three tools: capture, checkpoints, recovery and transport.
// State is kept per project; a session is closed with end evidence and a
// fact-set delta; copies are deleted after a wrap and after 7 days;
// .brain/wrap is git-ignored; the last session shown is never the asking one.
//
// Rules that hold for every path:
//  - never breaks the tool: any error, timeout or doubt → no output (the CLI
//    runs this in a child killed at 9 s);
//  - acts only when the input's shape matches --tool;
//  - the project comes only from the folder links; never creates a store;
//  - capture and checkpoints only append records; entity fields are never
//    written here.
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, utimesSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolveProject, realpathOrNull, configDir, type ResolveOptions } from "./utils/workspace-map.js";
import { bootstrap, relativeWhen, updateLineDelivered, type Recovery, type Tool, type PackResult, type Line } from "./utils/start-pack.js";
import { screenForPack, clipText } from "./utils/pack-screens.js";
import { gitOut, worktreeHash } from "./utils/provenance.js";
import { decisionCue, DECISION_CUE_LINE } from "./utils/human-proof.js";
import { offerUpdateLine, markUpdateShown, type UpdateOptions } from "./utils/update-check.js";

export type Canonical =
  | "start.new" | "start.resume" | "start.compact" | "start.fork"
  | "prompt" | "turn.stop" | "compact.pre" | "compact.post" | "end" | "tool.post";

export interface HookEvent {
  tool: Tool;
  event: Canonical;
  sessionId: string;
  cwds: string[];
  prompt?: string;
  raw: Record<string, unknown>;
}

const MAX_INPUT_BYTES = 1 << 20;
const CAPTURE_MAX_BYTES = 2048;
const CAPTURE_KEEP = 30;
const COPY_TTL_MS = 7 * 86_400_000;
const GAP_MS = 30 * 60_000;
const CHECKPOINT_MIN_MS = 30_000;
const SAFE_ID = /^[A-Za-z0-9._:-]{1,200}$/;
const ENTITY_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const SENSITIVE = "[message not kept: sensitive]";

// ── Input: shape must match the tool ──────────────────────────────────

const CC_EVENTS: Record<string, Canonical> = {
  UserPromptSubmit: "prompt", Stop: "turn.stop", PreCompact: "compact.pre", PostCompact: "compact.post", SessionEnd: "end", PostToolUse: "tool.post",
};
const CURSOR_EVENTS: Record<string, Canonical> = {
  sessionStart: "start.new", beforeSubmitPrompt: "prompt", stop: "turn.stop", preCompact: "compact.pre", sessionEnd: "end", postToolUse: "tool.post",
};

export function parseHookInput(tool: Tool, raw: string): HookEvent | null {
  if (Buffer.byteLength(raw, "utf8") > MAX_INPUT_BYTES) return null;
  let j: unknown;
  try { j = JSON.parse(raw); } catch { return null; }
  if (!j || typeof j !== "object" || Array.isArray(j)) return null;
  const x = j as Record<string, unknown>;
  const name = typeof x.hook_event_name === "string" ? x.hook_event_name : "";
  const cursorShaped = "cursor_version" in x || "workspace_roots" in x || "conversation_id" in x;
  if (tool === "cursor") {
    if (!cursorShaped) return null;
    const event = CURSOR_EVENTS[name];
    const sid = typeof x.conversation_id === "string" ? x.conversation_id : typeof x.session_id === "string" ? x.session_id : "";
    const roots = Array.isArray(x.workspace_roots) ? x.workspace_roots.filter((r): r is string => typeof r === "string") : [];
    if (!event || !SAFE_ID.test(sid) || roots.length === 0) return null;
    return { tool, event, sessionId: sid, cwds: roots, prompt: typeof x.prompt === "string" ? x.prompt : undefined, raw: x };
  }
  if (cursorShaped) return null;
  const sid = typeof x.session_id === "string" ? x.session_id : "";
  const cwd = typeof x.cwd === "string" ? x.cwd : "";
  if (!SAFE_ID.test(sid) || !cwd) return null;
  let event: Canonical | undefined;
  if (name === "SessionStart") {
    const src = x.source;
    event = src === "resume" ? "start.resume" : src === "compact" ? "start.compact" : src === "fork" ? "start.fork" : src === "startup" || src === "clear" ? "start.new" : undefined;
  } else event = CC_EVENTS[name];
  if (!event) return null;
  return { tool, event, sessionId: sid, cwds: [cwd], prompt: typeof x.prompt === "string" ? x.prompt : undefined, raw: x };
}

/** Canonical JSON with sorted keys at every depth. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v) ?? "null";
}

// ── Safe local folders ──────────────────────────────────────

/** <store>/wrap/<sub>: each component a real directory (never a symlink), 0700, and the wrap folder git-ignored. */
function wrapDir(store: string, sub?: string): string {
  const wrap = join(store, "wrap");
  for (const d of sub ? [wrap, join(wrap, sub)] : [wrap]) {
    if (existsSync(d)) { const st = lstatSync(d); if (st.isSymbolicLink() || !st.isDirectory()) throw new Error("unsafe wrap folder"); }
    else mkdirSync(d, { mode: 0o700 });
  }
  const ignore = join(wrap, ".gitignore");
  if (!existsSync(ignore)) writeAtomic(ignore, "# BrainOS local state: never commit\n*\n", 0o644);
  return sub ? join(wrap, sub) : wrap;
}

function writeAtomic(path: string, text: string, mode = 0o600): void {
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  const fd = openSync(tmp, "w", mode);
  try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, path);
}
function appendDurable(path: string, line: string): void {
  const fd = openSync(path, "a", 0o600);
  try { writeSync(fd, line); fsyncSync(fd); } finally { closeSync(fd); }
}
function clipBytes(text: string, max: number): string {
  if (Buffer.byteLength(text, "utf8") <= max) return text;
  let lo = 0, hi = text.length;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (Buffer.byteLength(clipText(text, mid), "utf8") <= max) lo = mid; else hi = mid - 1; }
  return clipText(text, lo);
}

// ── Session state ───────────────────────────────────────────────────────────

interface SessionState {
  tool: Tool;
  entity_id: string;
  session_id: string;
  delivered_rev: string | null;
  delivered_facts: string[];
  delivered_at: string | null;
  baseline_mtime: number | null;
  last_activity: string | null;
  last_said_at: string | null;
  last_change_at: string | null;
  compact_pending: boolean;
  captured: number;
  cp_n: number;
  last_cp: { at: string; head: string | null; worktree: string | null; seq: number } | null;
  ended: boolean;
  started_at?: string | null;
  /** How the repo looked when this session began (not a saved checkpoint): the first turn's work is measured against it. */
  start_ref?: { at: string; head: string | null; worktree: string | null; seq: number; branch?: string | null } | null;
  /** Prompts seen (with or without message copies): the wrap ledger's mark of new work. */
  turns?: number;
  /** A turn is running: set on a prompt, cleared on its Stop or the end. */
  turn_open?: boolean;
  /** The tool's own transcript file for this session (checked against the tool's folder before any read). */
  transcript_path?: string | null;
}

const sk = (tool: Tool, sid: string) => createHash("sha256").update(`${tool}\0${sid}`).digest("hex").slice(0, 32);
const KEY = /^[0-9a-f]{32}$/;

function emptyState(tool: Tool, entityId: string, sid: string): SessionState {
  return { tool, entity_id: entityId, session_id: sid, delivered_rev: null, delivered_facts: [], delivered_at: null, baseline_mtime: null, last_activity: null, last_said_at: null, last_change_at: null, compact_pending: false, captured: 0, cp_n: 0, last_cp: null, ended: false };
}

/** Read and shape-check a state file; anything odd → null. */
function loadState(path: string): SessionState | null {
  try {
    const s = JSON.parse(readFileSync(path, "utf8")) as Partial<SessionState>;
    const str = (v: unknown) => v === null || v === undefined || typeof v === "string";
    if (!s || typeof s !== "object" || !["claude-code", "codex", "cursor"].includes(String(s.tool)) || typeof s.entity_id !== "string" || !ENTITY_ID.test(s.entity_id)
      || typeof s.session_id !== "string" || !Number.isInteger(s.captured) || !Number.isInteger(s.cp_n) || !Array.isArray(s.delivered_facts)
      || !str(s.last_activity) || !str(s.last_said_at) || !str(s.last_change_at) || !str(s.delivered_at)) return null;
    return { ...emptyState(s.tool as Tool, s.entity_id, s.session_id), ...s } as SessionState;
  } catch { return null; }
}

// ── Output per tool ─────────────────────────────────────────────────────────

function output(tool: Tool, nativeEvent: string, context: string | null, visible: string | null): string {
  if (!context && !visible) return "";
  if (tool === "cursor") return context ? JSON.stringify({ additional_context: context }) : "";
  const o: Record<string, unknown> = {};
  if (context) o.hookSpecificOutput = { hookEventName: nativeEvent, additionalContext: context };
  if (visible) o.systemMessage = visible;
  return JSON.stringify(o);
}

// ── Records ─────────────────────────────────────────────────────────────────

/** On only when the store's config says so or says nothing; an unreadable config means off. */
export function captureOn(store: string): boolean {
  const p = join(store, "config.json");
  if (!existsSync(p)) return true;
  try { return (JSON.parse(readFileSync(p, "utf8")) as { captureMessages?: unknown }).captureMessages !== false; } catch { return false; }
}

function captureMessage(store: string, key: string, st: SessionState, text: string, now: Date, kind: "said" | "agent_prompt" = "said"): void {
  const t = text.trim();
  if (!t || t.startsWith("/")) return;
  const kept = screenForPack(t).ok ? t : SENSITIVE;
  const over = Buffer.byteLength(kept, "utf8") > CAPTURE_MAX_BYTES - 16;
  const line = over ? clipBytes(kept, CAPTURE_MAX_BYTES - 16) + " [truncated]" : kept;
  const file = join(wrapDir(store, "sessions"), `${key}.jsonl`);
  st.captured++;
  appendDurable(file, JSON.stringify({ seq: st.captured, at: now.toISOString(), kind, text: line, hash: createHash("sha256").update(line).digest("hex") }) + "\n");
  if (kept !== SENSITIVE && kind === "said") st.last_said_at = now.toISOString();
  // keep the newest 30
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
  if (lines.length > CAPTURE_KEEP) writeAtomic(file, lines.slice(-CAPTURE_KEEP).join("\n") + "\n");
}

function checkpoint(store: string, key: string, st: SessionState, cwd: string, trigger: string, now: Date, force = false): boolean {
  const head = gitOut(cwd, ["rev-parse", "--verify", "--end-of-options", "HEAD"])?.toString("utf8").trim() || null;
  // a single-turn session that crashes must still count its work, so
  // before the first checkpoint the comparison is with the session's start
  const prev = st.last_cp ?? st.start_ref ?? null;
  const headMoved = !prev || prev.head !== head;
  const recent = prev && now.getTime() - Date.parse(prev.at) < CHECKPOINT_MIN_MS;
  if (!force && !headMoved && recent) return false;
  const wt = worktreeHash(cwd, store); // whole repo from its top; the store left out
  const worktree = typeof wt === "string" ? wt : null;
  // the first checkpoint is the baseline, not a change; and the state
  // right after this session's own wrap is the wrapped state, not new work
  const wrappedSince = !!prev && consumedFor(store, st).some((c) => (Date.parse(c.at ?? "") || 0) > Date.parse(prev.at));
  const changed = !!prev && !wrappedSince && (headMoved || prev.worktree !== worktree);
  if (!force && !changed && prev && prev.seq === st.captured) return false;
  const branch = gitOut(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])?.toString("utf8").trim() || null;
  st.cp_n++;
  const rec = { version: `cp-${key}-${st.cp_n}`, at: now.toISOString(), event: "checkpoint", trigger, tool: st.tool, entity_id: st.entity_id, head, branch, worktree, last_seq: st.captured };
  appendDurable(join(wrapDir(store, "checkpoints"), `${key}.jsonl`), JSON.stringify(rec) + "\n");
  st.last_cp = { at: rec.at, head, worktree, seq: st.captured };
  if (changed) st.last_change_at = rec.at;
  return headMoved;
}

/** Per-project last session, never naming the session asking. */
function writeLastSession(store: string, st: SessionState, key: string, now: Date): void {
  const file = join(wrapDir(store, "last-session"), `${st.entity_id}.json`);
  let cur: { current?: { session?: string }; previous?: unknown } = {};
  try { cur = JSON.parse(readFileSync(file, "utf8")); } catch { /* first */ }
  const current = { tool: st.tool, at: now.toISOString(), session: key };
  const previous = cur.current && cur.current.session !== key ? cur.current : cur.previous;
  writeAtomic(file, JSON.stringify({ current, previous: previous ?? null }));
}

// ── Closure and recovery ─────────────────────────────────────────────────────

interface Consumed { session_id?: string; entity_id?: string; outcome?: string; at?: string; trigger?: string }
interface LedgerView { consumed?: Record<string, Consumed>; outcomes?: Record<string, { identity?: string; batch_id?: string | null; receipt?: { saved?: unknown[] } }>; batches?: Record<string, unknown> }

/** The wrap ledger as read once per hook run ({} when missing or unreadable). */
function ledgerView(store: string): LedgerView {
  const c = cacheFor(store);
  if (c.ledger) return c.ledger;
  try { c.ledger = JSON.parse(readFileSync(join(store, "wrap", "ledger.json"), "utf8")) as LedgerView; } catch { c.ledger = {}; }
  if (!c.ledger || typeof c.ledger !== "object") c.ledger = {};
  return c.ledger;
}

/**
 * Wraps of this session and project. A wrap whose session id matches no hook
 * session (the agent had no id to give) counts for the session of this
 * project that was active when it happened. A save made for an
 * earlier session by the next start ("recovered") is not the person's final
 * save: it never closes the session, so the kept messages still wait for
 * keep-or-drop in /start.
 */
function allConsumed(store: string): Consumed[] {
  const c = cacheFor(store);
  if (c.consumed) return c.consumed;
  c.consumed = Object.values(ledgerView(store).consumed ?? {}).filter((x) => !!x && (x.outcome === "applied" || x.outcome === "nothing") && x.trigger !== "recovered");
  return c.consumed;
}

/** The session's last own activity: its last message or repo change (the clock isClosed uses). */
const lastWork = (st: SessionState) => Math.max(Date.parse(st.last_said_at ?? "") || 0, Date.parse(st.last_change_at ?? "") || 0);

/**
 * Recovered saves of this session that cover its end (made at or after its
 * last activity), newest first. An earlier one, made while the session was
 * only idle, does not count once it carried on.
 */
function recoveredCovering(store: string, entityId: string, st: SessionState): Array<[string, Consumed]> {
  const last = lastWork(st);
  return Object.entries(ledgerView(store).consumed ?? {})
    .filter(([, x]) => !!x && x.trigger === "recovered" && x.entity_id === entityId && x.session_id === st.session_id && (Date.parse(x.at ?? "") || 0) >= last)
    .sort((a, b) => (Date.parse(b[1].at ?? "") || 0) - (Date.parse(a[1].at ?? "") || 0));
}

/** The time of this session's newest recovered save, or null (its commits before then were already counted). */
function lastRecoveredAt(store: string, entityId: string, sessionId: string): string | null {
  let at: string | null = null;
  for (const x of Object.values(ledgerView(store).consumed ?? {})) {
    if (x && x.trigger === "recovered" && x.entity_id === entityId && x.session_id === sessionId && typeof x.at === "string" && (!at || x.at > at)) at = x.at;
  }
  return at;
}

/** The recovered save of this session that covers its end and can still be undone: its batch and how many things it saved. */
function recoveredSave(store: string, entityId: string, st: SessionState): { batch_id: string; count: number } | null {
  const l = ledgerView(store);
  for (const [identity, x] of recoveredCovering(store, entityId, st)) {
    if (x.outcome !== "applied") return null;
    const o = Object.values(l.outcomes ?? {}).find((y) => y && y.identity === identity && typeof y.batch_id === "string");
    if (!o || !o.batch_id || !/^wb-[0-9a-f]{24}$/.test(o.batch_id) || !l.batches?.[o.batch_id]) return null;
    return { batch_id: o.batch_id, count: Array.isArray(o.receipt?.saved) ? o.receipt!.saved!.length : 0 };
  }
  return null;
}

function consumedFor(store: string, st: SessionState): Consumed[] {
  const states = allStates(store);
  const known = new Set(states.map((x) => x.st.session_id));
  const sameEntity = states.filter((x) => x.st.entity_id === st.entity_id)
    .sort((a, b) => (Date.parse(b.st.last_activity ?? "") || 0) - (Date.parse(a.st.last_activity ?? "") || 0));
  const active = (c: Consumed) => {
    const at = Date.parse(c.at ?? "") || 0;
    const mine = sameEntity.find((x) => (Date.parse(x.st.started_at ?? "") || 0) <= at && at <= (Date.parse(x.st.last_activity ?? "") || 0) + GAP_MS);
    return !!mine && mine.st.session_id === st.session_id;
  };
  return allConsumed(store).filter((c) => c.entity_id === st.entity_id
    && (c.session_id === st.session_id || (!known.has(c.session_id ?? "") && active(c))));
}

/** Closed = a wrap of this session and project after its last message and its last changing checkpoint. */
export function isClosed(store: string, st: SessionState): boolean {
  const last = Math.max(Date.parse(st.last_said_at ?? "") || 0, Date.parse(st.last_change_at ?? "") || 0);
  if (last === 0) return true; // nothing said or changed: nothing to recover
  return consumedFor(store, st).some((c) => (Date.parse(c.at ?? "") || 0) >= last);
}

function saidLines(store: string, key: string): Recovery["said"] {
  const out: Recovery["said"] = [];
  try {
    for (const line of readFileSync(join(store, "wrap", "sessions", `${key}.jsonl`), "utf8").split("\n")) {
      if (!line) continue;
      try { const r = JSON.parse(line); if (typeof r.text === "string" && typeof r.at === "string" && r.text !== SENSITIVE && r.kind !== "agent_prompt") out.push({ at: r.at, text: r.text }); } catch { /* torn line */ }
    }
  } catch { /* none */ }
  return out;
}

// Read once per hook run (re-reading per wrap entry was quadratic and
// could push a start note past the 9 s cut). Cleared at the start of each run.
let runCache: { store: string; states?: Array<{ key: string; st: SessionState }>; consumed?: Consumed[]; ledger?: LedgerView } | null = null;
function cacheFor(store: string) { if (!runCache || runCache.store !== store) runCache = { store }; return runCache; }

/** State files older than this are pruned: nothing they hold is shown any more. */
const STATE_KEEP_MS = 30 * 86_400_000;

function allStates(store: string): Array<{ key: string; st: SessionState }> {
  const c = cacheFor(store);
  if (c.states) return c.states;
  c.states = readStates(store, true);
  return c.states;
}

/** Session states of a store; `prune` removes the ones older than STATE_KEEP_MS (the hook only). */
function readStates(store: string, prune: boolean): Array<{ key: string; st: SessionState }> {
  const dir = join(store, "wrap", "hooks");
  try {
    const now = Date.now();
    return readdirSync(dir).filter((f) => f.endsWith(".json") && KEY.test(f.slice(0, -5)))
      .map((f) => ({ key: f.slice(0, -5), st: loadState(join(dir, f)) }))
      .filter((x): x is { key: string; st: SessionState } => {
        if (!x.st) return false;
        if (now - (Date.parse(x.st.last_activity ?? "") || now) > STATE_KEEP_MS) {
          if (prune) { try { unlinkSync(join(dir, `${x.key}.json`)); } catch { /* best effort */ } }
          return false;
        }
        return true;
      });
  } catch { return []; }
}

/** Unclosed, finished (end event or idle 30 min) earlier sessions of this project with something kept, newest first. */
function recoveryCandidates(store: string, entityId: string, thisKey: string, now: Date): Array<{ key: string; st: SessionState; said: Recovery["said"] }> {
  const cands = allStates(store)
    .filter(({ key, st }) => key !== thisKey && st.entity_id === entityId)
    .filter(({ st }) => st.ended || now.getTime() - (Date.parse(st.last_activity ?? "") || 0) > GAP_MS)
    .filter(({ st }) => !isClosed(store, st))
    .sort((a, b) => (Date.parse(b.st.last_activity ?? "") || 0) - (Date.parse(a.st.last_activity ?? "") || 0));
  const out: Array<{ key: string; st: SessionState; said: Recovery["said"] }> = [];
  for (const { key, st } of cands) {
    const said = saidLines(store, key);
    if (!st.last_cp && !said.length) continue;
    out.push({ key, st, said });
  }
  return out;
}

/** The newest unclosed, finished (end event or idle 30 min) earlier session of this project. */
export function findRecovery(store: string, entityId: string, thisKey: string, now: Date): Recovery | null {
  const c = recoveryCandidates(store, entityId, thisKey, now)[0];
  if (!c) return null;
  const { st, said } = c;
  const auto = recoveredSave(store, entityId, st);
  return { lastSaved: st.last_cp ? { at: st.last_cp.at, head: st.last_cp.head, branch: null } : null, said, session: { id: st.session_id, tool: st.tool, lastActivity: st.last_activity }, ...(auto ? { autoSaved: auto } : {}) };
}

/**
 * The same recovery a new session's start note gets, for the folder's linked
 * project, read-only (session_bootstrap, used by "start"). Nothing is pruned or
 * written; the session asking is still active, so it is never its own recovery.
 */
export function recoveryForFolder(cwd: string, now: Date = new Date(), opts: ResolveOptions = {}): Recovery | null {
  const r = resolveProject(cwd, opts);
  if (r.status !== "ok" || !r.entry || !ENTITY_ID.test(r.entry.entity_id)) return null;
  let store = realpathOrNull(r.entry.store);
  if (!store) return null;
  try { store = realpathSync(store); } catch { return null; }
  const saved = runCache;
  runCache = { store, states: readStates(store, false) };
  try { return findRecovery(store, r.entry.entity_id, "", now); } catch { return null; } finally { runCache = saved; }
}

/** Copies go after an applied wrap and after 7 days (the notice promises both). */
export function pruneCopies(store: string, now: Date): void {
  const dir = join(store, "wrap", "sessions");
  let files: string[] = [];
  try { files = readdirSync(dir).filter((f) => f.endsWith(".jsonl")); } catch { return; }
  const states = new Map(allStates(store).map((x) => [x.key, x.st]));
  for (const f of files) {
    const p = join(dir, f);
    const st = states.get(f.slice(0, -6));
    const old = now.getTime() - statSync(p).mtimeMs > COPY_TTL_MS;
    const said = Date.parse(st?.last_said_at ?? "") || 0;
    const wrapped = !!st && said > 0 && consumedFor(store, st).some((c) => (Date.parse(c.at ?? "") || 0) >= said);
    if (old || wrapped) { try { unlinkSync(p); } catch { /* gone */ } }
  }
}

// ── Facts for the kept-chat delta ───────────────────────────────

const FACT_KINDS = new Set(["next", "decision", "item", "blocked", "repo"]);
function facts(r: PackResult): string[] {
  return r.selected.filter((l) => FACT_KINDS.has(l.kind)).map((l) => `${l.kind}\u0000${l.text}`).sort();
}
const PREFIX: Record<string, string> = { next: "- Next: ", decision: "- Decided: ", item: "- Unfinished: ", blocked: "- Blocked: ", repo: "- Repo: " };
function changeLines(r: PackResult, delivered: string[]): string[] {
  const seen = new Set(delivered);
  const fresh: Line[] = r.selected.filter((l) => FACT_KINDS.has(l.kind) && !seen.has(`${l.kind}\u0000${l.text}`));
  // visible text only from values a local session wrote, decisions, or repo state
  return fresh.filter((l) => l.kind === "decision" || l.kind === "repo" || l.source === "local").map((l) => PREFIX[l.kind] + l.text);
}

// ── Cursor: one action per occurrence ───────────────────────────────────────

function claimOccurrence(store: string, ev: HookEvent): boolean {
  if (ev.tool !== "cursor") return true;
  const occ = createHash("sha256").update(canonicalJson(ev.raw)).digest("hex");
  const dir = wrapDir(store, "occ");
  try { closeSync(openSync(join(dir, occ), "wx", 0o600)); } catch { return false; }
  try { for (const f of readdirSync(dir)) { const p = join(dir, f); if (Date.now() - statSync(p).mtimeMs > 2 * 86_400_000) unlinkSync(p); } } catch { /* best effort */ }
  return true;
}

// ── Duplicate guard (setup once per computer) ───────────────────────────────
// The user-wide entry and a per-folder entry (written by an earlier setup, or
// Cursor loading Claude Code's settings) can deliver one event twice at the
// same moment. The first copy claims it with an exclusive create in wrap/dup; a
// copy that finds a claim younger than 2 s steps aside. An older claim is a
// later, real event (the next Stop, a repeated "yes"): it is taken over.

export const DUP_WINDOW_MS = 2000;
const DUP_PRUNE_MS = 3600_000;
/** Test seam: make the claim's time update fail, as a file system that refuses it would. */
export const _dupFault: { utimes?: boolean } = {};

/** True when this copy handles the event; false when another copy already is. Any doubt: handle it. */
export function claimEvent(tool: Tool, rawInput: string, opts: ResolveOptions, nowMs = Date.now()): boolean {
  try {
    const ev = parseHookInput(tool, rawInput);
    if (!ev) return true; // nothing will be done with it anyway
    const r = resolveEvent(ev, opts);
    if (!r) return true; // unlinked: runHook stays silent
    const prompt = createHash("sha256").update(ev.prompt ?? "").digest("hex");
    const id = createHash("sha256").update([ev.tool, ev.sessionId, ev.event, prompt].join("\u0000")).digest("hex");
    // two copies can race to create the folder: the loser's mkdir fails with EEXIST, so it looks once more
    let dir: string;
    try { dir = wrapDir(r.store, "dup"); } catch { dir = wrapDir(r.store, "dup"); }
    const path = join(dir, id);
    try { closeSync(openSync(path, "wx", 0o600)); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") return true;
      let mtime: number;
      try { mtime = statSync(path).mtimeMs; } catch { return true; }
      if (nowMs - mtime < DUP_WINDOW_MS) return false;
      // Takeover of an old claim, decided by an exclusive create keyed to that
      // claim's time: two copies that both see the same old claim race for one
      // name, so only one wins (unlink-then-create would let both win).
      try { closeSync(openSync(`${path}.${Math.floor(mtime)}`, "wx", 0o600)); } catch { return false; }
      // The winner renews the claim. If its time can't be set, the claim is
      // rewritten (which sets the time too), so later copies of this event see
      // a fresh claim and never take it over again with the old name.
      try { if (_dupFault.utimes) throw new Error("utimes refused"); const t = nowMs / 1000; utimesSync(path, t, t); }
      catch { try { closeSync(openSync(path, "w", 0o600)); } catch { /* the takeover name still decided this event */ } }
    }
    try { for (const f of readdirSync(dir)) { const p = join(dir, f); if (nowMs - statSync(p).mtimeMs > DUP_PRUNE_MS) unlinkSync(p); } } catch { /* best effort */ }
    return true;
  } catch { return true; }
}

/** A BrainOS launcher under this computer's own config folder (never a path a repository could point at). */
function ownLauncher(path: string): boolean {
  const dir = join(configDir(), "launchers") + "/";
  return path.startsWith(dir) && !path.includes("/../") && /^[0-9a-f]{32}-[0-9a-f]{12}\.sh$/.test(path.slice(dir.length));
}

/**
 * True when the event's folder (the folder Claude Code was asked from) has a
 * .claude/settings.local.json that still runs BrainOS through another
 * launcher, one an earlier setup wrote before the user-wide entry existed, and
 * that copy can still run: it handles the event (it has no duplicate guard),
 * so the user-wide copy steps aside until setup moves the folder over.
 * Only the event's own folder counts: a window started in a subfolder does not
 * load the project root's file, so stepping aside for it would lose the event.
 * Known limit: a session whose folder changed after it started may run both
 * copies once each; that is two start notes, never a lost event.
 */
export function olderEntryHandles(tool: Tool, rawInput: string, opts: ResolveOptions): boolean {
  try {
    const ev = parseHookInput(tool, rawInput);
    if (!ev) return false;
    const r = resolveEvent(ev, opts);
    if (!r) return false;
    // the launcher this copy runs: the one router.sh names
    const router = (() => { try { return readFileSync(join(configDir(), "router.sh"), "utf8"); } catch { return ""; } })();
    const self = /^exec \/bin\/sh '((?:[^'\n]|'\\'')+)' hook --tool "\$1"$/m.exec(router)?.[1]?.replace(/'\\''/g, "'") ?? "";
    const LAUNCHER = /^\/bin\/sh '((?:[^'\n]|'\\'')+)' hook --tool claude-code$/;
    let doc: { hooks?: Record<string, unknown> };
    try { doc = JSON.parse(readFileSync(join(r.cwd, ".claude", "settings.local.json"), "utf8")); } catch { return false; }
    const list = doc?.hooks?.[typeof ev.raw.hook_event_name === "string" ? ev.raw.hook_event_name : ""];
    if (!Array.isArray(list)) return false;
    for (const x of list) {
      const hs = x && typeof x === "object" && Array.isArray((x as { hooks?: unknown }).hooks) ? (x as { hooks: Array<{ command?: unknown }> }).hooks : [];
      for (const h of hs) {
        const m = typeof h?.command === "string" ? LAUNCHER.exec(h.command) : null;
        if (!m) continue;
        const launcher = m[1].replace(/'\\''/g, "'");
        if (launcher === self || !ownLauncher(launcher)) continue;
        // only when that copy can really run: its launcher and its runtime are there
        let text = "";
        try { text = readFileSync(launcher, "utf8"); } catch { continue; }
        const cli = /^cli='((?:[^'\n]|'\\'')+)'$/m.exec(text)?.[1]?.replace(/'\\''/g, "'");
        if (cli && existsSync(cli)) return true;
      }
    }
  } catch { /* any doubt: handle it here */ }
  return false;
}

// ── Activation evidence for `setup --check` ───────────

/** The first start in a tool leaves a content-free marker: tool, time, nothing else. */
function markActive(tool: Tool, cwd: string, now: Date): void {
  try {
    const top = gitOut(cwd, ["rev-parse", "--show-toplevel"])?.toString("utf8").trim() || cwd;
    const install = createHash("sha256").update(realpathSync(top)).digest("hex").slice(0, 24);
    const dir = join(configDir(), "installs", install, "activation");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeAtomic(join(dir, `${tool}.json`), JSON.stringify({ install, tool, at: now.toISOString() }));
  } catch { /* evidence only; never breaks the hook */ }
}

// ── Lossless wrap: the extractor (detached) ─────────────────────────────────

/** True inside the extractor's own headless run (BRAINOS_EXTRACT=1): the hook does nothing at all. */
export function insideExtract(): boolean {
  return process.env.BRAINOS_EXTRACT === "1";
}

/** A prompt no person typed: Claude Code run headless (`claude -p` is entrypoint "sdk-cli"). Codex and Cursor give no such field yet. */
export function headlessPrompt(tool: Tool): boolean {
  if (tool !== "claude-code") return false;
  const ep = process.env.CLAUDE_CODE_ENTRYPOINT;
  return typeof ep === "string" && ep !== "" && ep !== "cli" && ep !== "claude-desktop";
}

/** Automatic wrap is on unless the store's config says autoWrap: false (same rule as the wrap tools). */
function autoWrapOn(store: string): boolean {
  const p = join(store, "config.json");
  if (!existsSync(p)) return true;
  try { return (JSON.parse(readFileSync(p, "utf8")) as { autoWrap?: unknown }).autoWrap !== false; } catch { return true; }
}

/** Test seam: what spawnExtract would have started. */
export const _extractSpawns: string[] = [];

/** Fire and forget: `brain-os extract --store <store> [--session <key>]` detached, only from the CLI's hook child. */
export function spawnExtract(store: string, key?: string): boolean {
  if (insideExtract()) return false;
  if (process.env.BRAINOS_HOOK_CHILD !== "1") { _extractSpawns.push(key ? `${store}#${key}` : store); return false; }
  // the test runner turns the real child off: it would write into temp stores the tests are deleting
  if (process.env.BRAINOS_EXTRACT_SPAWN === "0") return false;
  try {
    const bin = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "brain-os.js");
    if (!existsSync(bin)) return false;
    const env: NodeJS.ProcessEnv = { ...process.env, BRAIN_DIR: store };
    delete env.BRAINOS_HOOK_CHILD;
    const child = spawn(process.execPath, [bin, "extract", "--store", store, ...(key && /^[0-9a-f]{32}$/.test(key) ? ["--session", key] : [])], { cwd: store, detached: true, stdio: "ignore", env });
    child.on("error", () => { /* best effort */ });
    child.unref();
    return true;
  } catch { return false; }
}

// ── The runner ──────────────────────────────────────────────────────────────

export interface RunOptions extends ResolveOptions {
  now?: Date;
  route?: "A" | "B";
  /** The CLI's hook child only: use this folder's store for the recovered save when none is set. */
  bindStore?: boolean;
  /** Where the update check's cache and switches are read (tests). */
  updateCheck?: UpdateOptions;
}

/** Project: every root resolves to at most one store + entity; two different → nothing. */
function resolveEvent(ev: HookEvent, opts: ResolveOptions): { cwd: string; store: string; entityId: string } | null {
  let cwd: string | null = null;
  let store: string | null = null;
  let entityId: string | null = null;
  for (const c of ev.cwds) {
    const r = resolveProject(c, opts);
    if (r.status !== "ok" || !r.entry) continue;
    const s = realpathOrNull(r.entry.store);
    if (!s || !ENTITY_ID.test(r.entry.entity_id)) continue;
    if (store && (s !== store || r.entry.entity_id !== entityId)) return null;
    cwd = c; store = s; entityId = r.entry.entity_id;
  }
  if (!cwd || !store || !entityId || !existsSync(join(store, "entities"))) return null;
  try { store = realpathSync(store); } catch { return null; }
  return { cwd, store, entityId };
}

/** The event delivers a new session's start note (and its recovery). */
function isFirstDelivery(ev: HookEvent, st: SessionState | null): boolean {
  if ((ev.event === "start.new" || ev.event === "start.fork") && ev.tool !== "cursor") return true;
  return ev.event === "prompt" && !st?.delivered_at;
}

/**
 * Static text (no interpolation) added to the context the agent gets right
 * after a compaction, while the session has work no wrap has saved yet. The
 * PreCompact and SessionEnd hooks cannot ask the model for anything; the
 * first moment the agent can act on a compaction is here.
 */
export const AUTO_WRAP_AFTER_COMPACT =
  "BrainOS automatic wrap: the conversation was just compacted and this session has work not yet saved to BrainOS. Save it now, before other BrainOS calls: wrap_prepare(entity_id, session_id = the \"session\" line above), then straight away wrap_auto with the same ids, trigger \"precompact\", and only what this session shows: next_move, evidence_of_progress, new open items (add_questions) and a short session_story; status, mode, blocked, decisions and items that look done go only in pending_review. Show the receipt as returned (\"BrainOS saved N things · Undo\") in one line, then carry on.";

// ── The recovered save at the next start (no model) ────────────────────────

function utcMinute(iso: string | null | undefined): string | null {
  const t = Date.parse(iso ?? "");
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 16).replace("T", " ") : null;
}

/** What the recovered save holds: counts, times, the branch and commit ids only, never message text. */
export function recoveredContent(cwd: string, store: string, key: string, st: SessionState, keptMessages: number, countFrom: string | null = null): { session_summary: string; evidence_of_progress?: string } {
  const toolName = st.tool === "claude-code" ? "Claude Code" : st.tool === "codex" ? "Codex" : "Cursor";
  const from = utcMinute(st.started_at ?? st.start_ref?.at), to = utcMinute(st.last_activity);
  const when = from && to ? ` (${from} to ${to} UTC)` : "";
  const parts = [`The last session in ${toolName}${when} ended without a final save, so the next session's start saved this record.`];
  parts.push(keptMessages === 1 ? "1 of your messages from it was kept on this computer for you to keep or drop." : keptMessages ? `${keptMessages} of your messages from it were kept on this computer for you to keep or drop.` : "No messages from it were kept.");
  let evidence: string | undefined;
  const a = st.start_ref?.head, b = st.last_cp?.head;
  const SHA = /^[0-9a-f]{40,64}$/;
  if (a && b && a !== b && SHA.test(a) && SHA.test(b)) {
    // Commits count only when the branch is the same at the session's start
    // and its last checkpoint, the old HEAD is an ancestor of the new one, and
    // each commit is dated inside the session (a checkout or a pull of older
    // commits is not work done here). Otherwise the record says only that
    // HEAD moved, and no progress line is written.
    const branchOf = (r: unknown) => { const x = r as { branch?: unknown } | null; return x && typeof x.branch === "string" && /^[A-Za-z0-9._\/-]{1,100}$/.test(x.branch) && x.branch !== "HEAD" ? x.branch : null; };
    let first: string | null = null, last: string | null = null;
    try {
      const recs = readFileSync(join(store, "wrap", "checkpoints", `${key}.jsonl`), "utf8").split("\n").filter(Boolean);
      first = branchOf(JSON.parse(recs[0] ?? "null"));
      last = branchOf(JSON.parse(recs[recs.length - 1] ?? "null"));
    } catch { /* no checkpoints */ }
    // the branch the session started on, when known (a checkout before the first checkpoint)
    if (st.start_ref && "branch" in st.start_ref) first = branchOf(st.start_ref);
    // commits already counted by an earlier recovered save of this session are not counted again
    const started = st.started_at ?? st.start_ref?.at;
    const since = countFrom && (!started || countFrom > started) ? countFrom : started;
    const ancestor = gitOut(cwd, ["merge-base", "--is-ancestor", a, b]) !== null;
    const n = first && first === last && ancestor && since
      ? Number.parseInt(gitOut(cwd, ["rev-list", "--count", `--since=${since}`, `${a}..${b}`])?.toString("utf8").trim() ?? "", 10)
      : 0;
    if (Number.isInteger(n) && n > 0) {
      // "new", not "made": a pull of others' commits dated inside the session also counts
      const commits = `${n} new ${n === 1 ? "commit" : "commits"} on ${first}`;
      evidence = `${commits} in the last ${toolName} session, up to ${b.slice(0, 12)}`;
      parts.push(`${commits[0].toUpperCase()}${commits.slice(1)} during it, up to ${b.slice(0, 12)}.`);
    } else {
      parts.push(`The repo's HEAD moved to ${b.slice(0, 12)} during it.`);
    }
  }
  return { session_summary: clipText(parts.join(" "), 500), ...(evidence ? { evidence_of_progress: clipText(evidence, 500) } : {}) };
}

// Known limits: (a) a wrap asked with a session id that matches no hook state
// has no session mark, so after a second compaction it can be answered
// "already wrapped"; (b) a ledger in an older identity shape lets a session
// wrapped before be wrapped once more, and an older extracted record reads
// as the session's own.
const RECOVER_MAX = 3;
const RUNNING_TURN_MS = 6 * 3600_000;

/**
 * At a new session's first delivery: earlier sessions of this project that
 * ended without a final save are saved, by the hook, before the start note
 * is built, so the note can say so with its Undo. Up to RECOVER_MAX of them
 * (a crash followed by a quick restart leaves the crashed one behind a newer
 * one), oldest first so the newest one's save is the last write and its Undo
 * is not refused by an older save. A turn still running (a prompt with no
 * Stop) is not taken as ended until it has been quiet for RUNNING_TURN_MS.
 * Any error or doubt: nothing is saved and the start goes on as before.
 */
export async function saveRecoveredSession(tool: Tool, rawInput: string, opts: RunOptions = {}): Promise<{ status: string; batch_id?: string }> {
  if (insideExtract()) return { status: "skipped" };
  runCache = null;
  const ev = parseHookInput(tool, rawInput);
  if (!ev) return { status: "skipped" };
  const r = resolveEvent(ev, opts);
  if (!r) return { status: "skipped" };
  const { cwd, store, entityId } = r;
  const key = sk(tool, ev.sessionId);
  const own = loadState(join(store, "wrap", "hooks", `${key}.json`));
  if (own && own.entity_id !== entityId) return { status: "skipped" };
  if (!isFirstDelivery(ev, own) || !autoWrapOn(store)) return { status: "skipped" };
  // The wrap code works on the process's store. The CLI's hook child is its
  // own process with no store chosen yet: it binds this folder's store. Any
  // other caller must already be on this store, or nothing is saved.
  if (opts.bindStore && !process.env.BRAIN_DIR) process.env.BRAIN_DIR = store;
  const { getBrainDir } = await import("./utils/file-store.js");
  let brain: string;
  try { brain = realpathSync(getBrainDir()); } catch { return { status: "skipped" }; }
  if (brain !== store) return { status: "skipped" };
  const now = opts.now ?? new Date();
  const cands = recoveryCandidates(store, entityId, key, now)
    .filter(({ st }) => st.ended || !st.turn_open || now.getTime() - (Date.parse(st.last_activity ?? "") || 0) > RUNNING_TURN_MS)
    .filter(({ st }) => recoveredCovering(store, entityId, st).length === 0)
    .slice(0, RECOVER_MAX);
  if (!cands.length) return { status: "none" };
  const { recoverSession } = await import("./tools/wrap-ledger.js");
  // Sessions the extractor will read (lossless wrap): it saves their story,
  // next step and progress from the transcript, so the recovered save writes
  // only its session record there. A batch that changes no project field
  // stays undoable after the extracted save lands.
  let extracted = new Set<string>();
  try { const { sessionsWithReadableTranscript } = await import("./extract.js"); extracted = new Set(sessionsWithReadableTranscript(store, now.getTime())); } catch { /* none */ }
  let newest: { status: string; batch_id?: string } | null = null;
  for (const c of [...cands].reverse()) {
    const since = lastRecoveredAt(store, entityId, c.st.session_id);
    const content = recoveredContent(cwd, store, c.key, c.st, c.said.length, since);
    if (extracted.has(c.key)) delete content.evidence_of_progress;
    const out = await recoverSession(entityId, c.st.session_id, content, now, new Date(lastWork(c.st)).toISOString());
    newest = out.status === "applied" ? { status: "applied", batch_id: out.batch_id } : { status: out.status };
    runCache = null; // the next candidate reads the ledger as it is now
  }
  runCache = null;
  return newest ?? { status: "none" };
}

/** The hook as the CLI runs it: the recovered save (bounded), then the event. */
export async function runHookAsync(tool: Tool, rawInput: string, opts: RunOptions & { recoverBudgetMs?: number } = {}): Promise<string> {
  if (insideExtract()) return "";
  // the user-wide copy steps aside where an older per-folder entry handles the event (that copy has no duplicate guard)
  if (tool === "claude-code" && process.env.BRAIN_OS_HOOK_VIA === "router" && olderEntryHandles(tool, rawInput, opts)) return "";
  if (!claimEvent(tool, rawInput, opts)) return ""; // a copy of an event already being handled
  try {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      saveRecoveredSession(tool, rawInput, opts).catch(() => undefined),
      new Promise((res) => { timer = setTimeout(res, opts.recoverBudgetMs ?? 4000); }),
    ]);
    if (timer) clearTimeout(timer);
  } catch { /* never breaks the start */ }
  return runHook(tool, rawInput, opts);
}

export function runHook(tool: Tool, rawInput: string, opts: RunOptions = {}): string {
  if (insideExtract()) return ""; // no capture, checkpoint, wrap or spawn inside the extractor's run
  runCache = null; // a fresh read of states and the ledger for every event
  const ev = parseHookInput(tool, rawInput);
  if (!ev) return "";
  const now = opts.now ?? new Date();
  const resolved = resolveEvent(ev, opts);
  if (!resolved) return "";
  const { cwd, store, entityId } = resolved;
  if (!claimOccurrence(store, ev)) return "";
  const key = sk(tool, ev.sessionId);
  const statePath = join(wrapDir(store, "hooks"), `${key}.json`);
  const st = loadState(statePath) ?? emptyState(tool, entityId, ev.sessionId);
  if (st.entity_id !== entityId) return ""; // the folder now points elsewhere: never mix projects
  const native = typeof ev.raw.hook_event_name === "string" ? ev.raw.hook_event_name : "";
  const route = tool === "cursor" ? "B" : opts.route ?? "B";
  const entityMtime = () => { try { return statSync(join(store!, "entities", `${entityId}.json`)).mtimeMs; } catch { return null; } };
  let out = "";
  let spawnAfterWrite = false;
  const firstDelivery = isFirstDelivery(ev, st);

  const deliver = (kind: "new" | "delta" | "anchor"): string => {
    const base = { ...opts, now, session: key, hostSession: ev.sessionId };
    const recovery = kind === "new" ? findRecovery(store!, entityId!, key, now) : null;
    // a newer BrainOS: once a day, in a new session's start note only. The cache
    // is read, never the network. Hooks exist only in setup installs, so the
    // line names setup. Counted as shown only when the pack kept it.
    const updateOpts = { now: () => now, ...opts.updateCheck, routed: true };
    const update = kind === "new" ? offerUpdateLine(updateOpts) : null;
    let r: PackResult = bootstrap(cwd!, { ...base, route: kind === "anchor" ? "none" : route, recovery: recovery ?? undefined, ...(update ? { updateVisible: update } : {}) });
    if (kind === "delta" && r.status === "ok") {
      const lines = changeLines(r, st.delivered_facts);
      if (lines.length === 0) r = bootstrap(cwd!, { ...base, route: "none" }); // nothing changed elsewhere: silent for the user
      else r = bootstrap(cwd!, { ...base, route, visibleOverride: [`BrainOS: since you were last here (${relativeWhen(st.delivered_at ?? st.last_activity ?? now.toISOString(), now)})`, ...lines.slice(0, 4)] });
    }
    if (update && updateLineDelivered(r, update)) markUpdateShown(updateOpts);
    if (r.status === "ok" || r.status === "incomplete") {
      st.delivered_rev = r.record_rev;
      st.delivered_facts = facts(r);
      st.baseline_mtime = entityMtime();
      if (kind !== "anchor") st.delivered_at = now.toISOString();
    }
    const visibleText = route === "A" && kind !== "anchor" && r.visible.length ? r.visible.join("\n") : null;
    // after a compaction, while this session has unsaved work: ask for the automatic wrap
    const context = kind === "anchor" && r.context && autoWrapOn(store) && !isClosed(store, st) ? `${r.context}\n\n${AUTO_WRAP_AFTER_COMPACT}` : r.context;
    return output(tool, native || "SessionStart", context, visibleText);
  };
  const contextOf = (json: string): string => {
    if (!json) return "";
    const o = JSON.parse(json) as { additional_context?: string; hookSpecificOutput?: { additionalContext?: string } };
    return o.additional_context ?? o.hookSpecificOutput?.additionalContext ?? "";
  };

  const gap = st.last_activity ? now.getTime() - Date.parse(st.last_activity) : Infinity;
  // the repo as this session found it, once, at its first event
  if (!st.last_cp && !st.start_ref) {
    const wt = worktreeHash(cwd, store);
    st.start_ref = { at: now.toISOString(), head: gitOut(cwd, ["rev-parse", "--verify", "--end-of-options", "HEAD"])?.toString("utf8").trim() || null, worktree: typeof wt === "string" ? wt : null, seq: st.captured, branch: gitOut(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])?.toString("utf8").trim() || null };
  }
  // a later event of an ended session means it was resumed: it is live again
  if (ev.event !== "end") st.ended = false;
  // Where this session's transcript is (Claude Code and Cursor pass it in every hook input)
  if (typeof ev.raw.transcript_path === "string" && ev.raw.transcript_path.length <= 4096) st.transcript_path = ev.raw.transcript_path;
  switch (ev.event) {
    case "start.new":
    case "start.fork":
      markActive(tool, cwd, now);
      pruneCopies(store, now);
      if (tool === "cursor") break; // Cursor: sessionStart only prepares; the first prompt delivers
      out = deliver("new");
      break;
    case "start.resume":
      pruneCopies(store, now);
      out = deliver("delta");
      break;
    case "start.compact":
      st.compact_pending = false;
      out = deliver("anchor");
      break;
    case "compact.pre":
      checkpoint(store, key, st, cwd, "precompact", now, true);
      st.compact_pending = true;
      spawnAfterWrite = true;
      break;
    case "compact.post":
      st.compact_pending = true;
      break;
    case "prompt": {
      st.turns = (st.turns ?? 0) + 1;
      st.turn_open = true;
      // a headless or agent-driven prompt is never "said"
      const headless = headlessPrompt(tool);
      if (ev.prompt && captureOn(store)) captureMessage(store, key, st, ev.prompt, now, headless ? "agent_prompt" : "said");
      const marker = `BrainOS ✓ ${randomBytes(4).toString("hex")}`;
      let body = "";
      if (!st.delivered_at) { markActive(tool, cwd, now); if (tool === "cursor") pruneCopies(store, now); body = contextOf(deliver("new")); }
      else if (st.compact_pending) { st.compact_pending = false; body = contextOf(deliver("anchor")); }
      else if (gap > GAP_MS) body = contextOf(deliver("delta"));
      // a decision-shaped message gets one static context line (the user's words are never echoed)
      const cue = !headless && ev.prompt && decisionCue(ev.prompt) ? `\n${DECISION_CUE_LINE}` : "";
      out = output(tool, native || "UserPromptSubmit", body ? `${marker}${cue}\n${body}` : `${marker}${cue}`, null);
      break;
    }
    case "turn.stop":
    case "tool.post": {
      if (ev.event === "turn.stop") st.turn_open = false;
      const headMoved = checkpoint(store, key, st, cwd, ev.event === "turn.stop" ? "turn_end" : "commit", now, false);
      // this session's own record writes and commits become the delta baseline
      if (ev.event === "turn.stop" && st.delivered_at && (headMoved || entityMtime() !== st.baseline_mtime)) {
        const r = bootstrap(cwd, { ...opts, now, session: key, route: "none" });
        if (r.status === "ok") { st.delivered_facts = facts(r); st.delivered_rev = r.record_rev; st.baseline_mtime = entityMtime(); }
      }
      break;
    }
    case "end":
      st.turn_open = false;
      checkpoint(store, key, st, cwd, "end", now, true);
      st.ended = true;
      spawnAfterWrite = true;
      break;
  }
  st.started_at ??= now.toISOString();
  st.last_activity = now.toISOString();
  writeAtomic(statePath, JSON.stringify(st));
  // Read the transcript now (SessionEnd, PreCompact: this session first) and at a new
  // session's first delivery (any session that ended without a save), in a detached child.
  if ((spawnAfterWrite || firstDelivery) && autoWrapOn(store)) spawnExtract(store, spawnAfterWrite ? key : undefined);
  if (ev.event === "prompt" || ev.event === "turn.stop" || ev.event === "end" || ev.event === "tool.post") writeLastSession(store, st, key, now);
  return out;
}
