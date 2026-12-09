// Transcript reading for the lossless wrap: the session's own
// transcript, read in place on this computer. Only paths inside the tool's own
// transcript folder are ever opened (a hook state or a model can't point this
// at another file), never through a symlink, and only whole lines are parsed.
// Local only (never reached from src/server.ts).

import { closeSync, fstatSync, lstatSync, openSync, readSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { entryRole, entryText, fold, humanEntry, placeQuote, type ProofTool } from "./human-proof.js";

/** A transcript bigger than this is read only from its newest bytes (live search) or refused (extraction reads segments). */
export const TRANSCRIPT_MAX_BYTES = 512 * 1024 * 1024;
/** The live write check reads at most this much from the end. */
export const LIVE_WINDOW_BYTES = 16 * 1024 * 1024;

const ROOTS: Record<ProofTool, string[]> = {
  "claude-code": [".claude/projects"],
  codex: [".codex/sessions", ".codex/archived_sessions"],
  cursor: [".cursor/projects", ".cursor/chats"],
};

/** The real path of an allowed transcript for this tool, or null (outside the tool's folder, a link, not a file, too big). */
export function allowedTranscript(tool: ProofTool, path: unknown): string | null {
  if (typeof path !== "string" || !isAbsolute(path) || path.length > 4096 || !path.endsWith(".jsonl")) return null;
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink() || !st.isFile() || st.size > TRANSCRIPT_MAX_BYTES) return null;
    const real = realpathSync.native(path);
    for (const r of ROOTS[tool]) {
      let root: string;
      try { root = realpathSync.native(join(homedir(), r)); } catch { continue; }
      const rel = relative(root, real);
      if (rel && !rel.startsWith("..") && !isAbsolute(rel) && !rel.split(sep).includes("..")) return real;
    }
  } catch { /* missing or unreadable */ }
  return null;
}

export interface TEntry { offset: number; end: number; raw: Record<string, unknown> }

/** Whole lines in [from, to): parsed entries with their byte offsets, and where the next unread line starts. */
export function readEntries(path: string, from = 0, to?: number): { entries: TEntry[]; next: number; size: number } {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const stop = Math.min(to ?? size, size);
    if (from >= stop) return { entries: [], next: Math.min(from, size), size };
    const buf = Buffer.alloc(stop - from);
    let got = 0;
    while (got < buf.length) { const n = readSync(fd, buf, got, buf.length - got, from + got); if (n <= 0) break; got += n; }
    const entries: TEntry[] = [];
    let start = 0;
    let next = from;
    for (let nl = buf.indexOf(10, start); nl !== -1 && nl < got; nl = buf.indexOf(10, start)) {
      if (nl > start) {
        try {
          const raw = JSON.parse(buf.toString("utf8", start, nl));
          if (raw && typeof raw === "object" && !Array.isArray(raw)) entries.push({ offset: from + start, end: from + nl + 1, raw });
        } catch { /* a torn or odd line */ }
      }
      start = nl + 1;
      next = from + start;
    }
    return { entries, next, size };
  } finally { closeSync(fd); }
}

/** The first line start at or after `at` (so a window read never begins mid-line). */
function lineStartFrom(path: string, at: number): number {
  if (at <= 0) return 0;
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(64 * 1024);
    let pos = at - 1;
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, pos);
      if (n <= 0) return pos;
      const i = buf.subarray(0, n).indexOf(10);
      if (i !== -1) return pos + i + 1;
      pos += n;
    }
  } finally { closeSync(fd); }
}

/** The newest `window` bytes of whole lines. */
export function readTail(path: string, window = LIVE_WINDOW_BYTES): TEntry[] {
  const size = lstatSync(path).size;
  const from = size > window ? lineStartFrom(path, size - window) : 0;
  return readEntries(path, from).entries;
}

/** The entry that starts exactly at `offset` (the byte before it must end a line). */
export function entryAt(path: string, offset: number): TEntry | null {
  if (!Number.isInteger(offset) || offset < 0) return null;
  try {
    if (offset > 0) {
      const fd = openSync(path, "r");
      const b = Buffer.alloc(1);
      try { if (readSync(fd, b, 0, 1, offset - 1) !== 1 || b[0] !== 10) return null; } finally { closeSync(fd); }
    }
    const fd = openSync(path, "r");
    let text = "";
    try {
      const buf = Buffer.alloc(1 << 20);
      let pos = offset;
      for (;;) {
        const n = readSync(fd, buf, 0, buf.length, pos);
        if (n <= 0) return null;
        const i = buf.subarray(0, n).indexOf(10);
        if (i !== -1) { text += buf.toString("utf8", 0, i); pos += i + 1; break; }
        text += buf.toString("utf8", 0, n);
        pos += n;
        if (text.length > 64 << 20) return null;
      }
      const raw = JSON.parse(text);
      return raw && typeof raw === "object" && !Array.isArray(raw) ? { offset, end: pos, raw } : null;
    } finally { closeSync(fd); }
  } catch { return null; }
}

/** A tool's output carried as a user entry (Claude Code), or a Codex tool output. */
export function isToolResult(raw: Record<string, unknown>): boolean {
  const m = raw.message as { content?: unknown } | undefined;
  return raw.toolUseResult !== undefined || (Array.isArray(m?.content) && (m!.content as Array<{ type?: unknown }>).some((x) => !!x && x.type === "tool_result"));
}

/** The agent's turn right before entry `i`: assistant text back to the previous non-tool user entry. */
export function previousAgentText(tool: ProofTool, entries: TEntry[], i: number): string | null {
  const parts: string[] = [];
  for (let k = i - 1; k >= 0; k--) {
    const raw = entries[k].raw;
    const role = entryRole(tool, raw);
    if (role === "assistant") { const t = entryText(tool, raw); if (t) parts.unshift(t); continue; }
    if (role === "user") {
      if (isToolResult(raw)) continue;
      break;
    }
  }
  return parts.length ? parts.join("\n") : null;
}

export interface HumanQuote {
  entry: TEntry;
  index: number;
  entries: TEntry[];
  text: string;
  assentOnly: boolean;
}

export type QuoteSearch =
  | { found: true; quote: HumanQuote }
  | { found: false; reason: string };

/**
 * The newest entry whose text contains `words` (whitespace
 * folded), searched newest to oldest. Found in a non-human entry, or inside a
 * paste or relay → not found, with the reason (the caller stages it).
 */
export function findHumanQuote(tool: ProofTool, path: string, words: string, window = LIVE_WINDOW_BYTES): QuoteSearch {
  const w = fold(words);
  if (!w) return { found: false, reason: "no_words" };
  let entries: TEntry[];
  try { entries = readTail(path, window); } catch { return { found: false, reason: "transcript_unreadable" }; }
  for (let i = entries.length - 1; i >= 0; i--) {
    const raw = entries[i].raw;
    const text = entryText(tool, raw);
    if (!text || !fold(text).includes(w)) continue;
    // An assistant echo or a tool result (decision_check echoes the words)
    // neither proves nor disproves: keep looking for the message itself. The
    // newest other user entry decides (the user's, a peer's, a system prompt's).
    if (entryRole(tool, raw) !== "user" || isToolResult(raw)) continue;
    const proof = humanEntry(tool, raw);
    if (!proof.ok) return { found: false, reason: proof.reason };
    const place = placeQuote(text, words);
    if (!place.ok) return { found: false, reason: place.reason };
    return { found: true, quote: { entry: entries[i], index: i, entries, text, assentOnly: proof.assentOnly } };
  }
  return { found: false, reason: "not_in_transcript" };
}

/** The newest human entry of a transcript (for a bare assent and for staged_answer's receipt). */
export function newestHumanEntry(tool: ProofTool, path: string, window = LIVE_WINDOW_BYTES): HumanQuote | null {
  let entries: TEntry[];
  try { entries = readTail(path, window); } catch { return null; }
  for (let i = entries.length - 1; i >= 0; i--) {
    const raw = entries[i].raw;
    if (entryRole(tool, raw) !== "user") continue;
    const proof = humanEntry(tool, raw);
    if (!proof.ok) continue;
    const text = entryText(tool, raw) ?? "";
    return { entry: entries[i], index: i, entries, text, assentOnly: proof.assentOnly };
  }
  return null;
}

/**
 * Codex hooks pass no transcript path. The rollout file is found
 * by the session id in its name under ~/.codex/sessions/YYYY/MM/DD (the newest
 * 45 day folders), and accepted only when its own session_meta names the same
 * id. The name-to-id mapping is checked here, never assumed.
 */
export function codexTranscriptFor(sessionId: string): string | null {
  if (!/^[A-Za-z0-9-]{8,80}$/.test(sessionId)) return null;
  const root = join(homedir(), ".codex", "sessions");
  const days: string[] = [];
  try {
    for (const y of readdirSync(root).filter((d) => /^\d{4}$/.test(d)).sort().reverse())
      for (const m of readdirSync(join(root, y)).filter((d) => /^\d{2}$/.test(d)).sort().reverse())
        for (const d of readdirSync(join(root, y, m)).filter((x) => /^\d{2}$/.test(x)).sort().reverse()) { days.push(join(root, y, m, d)); if (days.length >= 45) throw 0; }
  } catch { /* enough folders, or none */ }
  for (const dir of days) {
    let names: string[] = [];
    try { names = readdirSync(dir).filter((f) => f.endsWith(`${sessionId}.jsonl`)); } catch { continue; }
    for (const f of names) {
      const p = allowedTranscript("codex", join(dir, f));
      if (!p) continue;
      try {
        const { entries } = readEntries(p, 0, 256 * 1024);
        const meta = entries.find((e) => e.raw.type === "session_meta")?.raw.payload as { id?: unknown; session_id?: unknown } | undefined;
        if (meta && (meta.id === sessionId || meta.session_id === sessionId)) return p;
      } catch { /* unreadable */ }
    }
  }
  return null;
}

// ── Sessions → transcripts (hook state) ─────────────────────────────────────

export interface SessionTranscript { tool: ProofTool; session_id: string; path: string; last_activity: string | null; ended: boolean }

const KEY = /^[0-9a-f]{32}\.json$/;
const ENTITY_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/**
 * Transcripts of this project's sessions, newest first, from the hook's
 * session states (each path re-checked against the tool's own folder). With a
 * session id, only that session; without, sessions active in the last
 * `recentMs`.
 */
export function sessionTranscripts(store: string, entityId: string, sessionId?: string | null, now = Date.now(), recentMs = 30 * 60_000): SessionTranscript[] {
  if (!ENTITY_ID.test(entityId)) return [];
  const dir = join(store, "wrap", "hooks");
  let files: string[] = [];
  try { files = readdirSync(dir).filter((f) => KEY.test(f)); } catch { return []; }
  const out: SessionTranscript[] = [];
  for (const f of files) {
    let st: Record<string, unknown>;
    try { st = JSON.parse(readFileSync(join(dir, f), "utf8")); } catch { continue; }
    if (!st || st.entity_id !== entityId || typeof st.session_id !== "string") continue;
    const tool = st.tool === "claude-code" || st.tool === "codex" || st.tool === "cursor" ? st.tool : null;
    if (!tool) continue;
    if (sessionId ? st.session_id !== sessionId : now - (Date.parse(String(st.last_activity ?? "")) || 0) > recentMs) continue;
    const path = allowedTranscript(tool, st.transcript_path);
    if (!path) continue;
    out.push({ tool, session_id: st.session_id, path, last_activity: typeof st.last_activity === "string" ? st.last_activity : null, ended: st.ended === true });
  }
  return out.sort((a, b) => (Date.parse(b.last_activity ?? "") || 0) - (Date.parse(a.last_activity ?? "") || 0));
}
