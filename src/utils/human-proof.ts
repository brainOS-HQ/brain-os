// Whether the HUMAN said something is decided by
// code, from fields the tool itself writes into its transcript. A model's
// label never decides it. Anything this module cannot prove is "not human",
// and the caller stages it with the user's words (nothing is lost).
//
// Pure functions only: no file access, no network. Local only (never reached
// from src/server.ts).
//
// Transcript evidence (Claude Code 2.1.332, field names and enum values
// only, recorded from real Claude Code and Codex transcripts):
//  - user entries carry `entrypoint` ("cli" | "sdk-cli"), `promptSource`
//    ("typed" | "queued" | "system" | "sdk" | "suggestion_accepted"),
//    `origin.kind` ("human" | "peer" | "task-notification"), `isMeta`,
//    `isSidechain`, `isCompactSummary`, `toolUseResult`;
//  - a paste is a `<pasted_content id="…">…</pasted_content>` block inside the user's text;
//  - Codex interactive threads: session_meta.payload `source: "vscode"`,
//    `thread_source: "user"`; a guardian sub-thread has `thread_source:
//    "guardian_review"`. `codex exec` values were not recorded, so Codex is
//    never proven here (staged with the user's words).
//  - Cursor: no transcript proof known (staged with the user's words).

import { createHash } from "node:crypto";
import { instructionHit } from "./pack-screens.js";

export type ProofTool = "claude-code" | "codex" | "cursor";

/** Runs of whitespace → one space, trimmed. No case folding, no paraphrase. */
export function fold(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

export function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

/** sha256 of the quote after whitespace folding: what a decision keeps instead of an unscreened original. */
export const quoteSha = (quote: string): string => sha256(fold(quote));

type Raw = Record<string, unknown>;
const isObj = (v: unknown): v is Raw => !!v && typeof v === "object" && !Array.isArray(v);

/** The text of a user or assistant entry (string content or its text parts), or null. */
export function entryText(tool: ProofTool, raw: Raw): string | null {
  if (tool === "codex") {
    const p = raw.payload;
    if (raw.type !== "response_item" || !isObj(p) || p.type !== "message") return null;
    const c = p.content;
    if (!Array.isArray(c)) return null;
    const parts = c.filter(isObj).map((x) => (typeof x.text === "string" ? x.text : "")).filter(Boolean);
    return parts.length ? parts.join("\n") : null;
  }
  const m = raw.message;
  if (!isObj(m)) return null;
  const c = m.content;
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return null;
  const parts = c.filter(isObj).filter((x) => x.type === "text" && typeof x.text === "string").map((x) => x.text as string);
  return parts.length ? parts.join("\n") : null;
}

/** "user" | "assistant" | "other" for an entry, by the tool's own fields. */
export function entryRole(tool: ProofTool, raw: Raw): "user" | "assistant" | "other" {
  if (tool === "codex") {
    const p = raw.payload;
    if (raw.type !== "response_item" || !isObj(p) || p.type !== "message") return "other";
    return p.role === "user" ? "user" : p.role === "assistant" ? "assistant" : "other";
  }
  return raw.type === "user" ? "user" : raw.type === "assistant" ? "assistant" : "other";
}

/** Hook or system output wrapped around text (never the user's words). */
const SYSTEM_WRAPPERS = /^\s*<(?:system-reminder|task-notification|command-[a-z-]+|local-command-[a-z-]+|user-prompt-submit-hook|bash-(?:input|stdout|stderr))\b/i;

export type HumanProof =
  | { ok: true; assentOnly: boolean }
  | { ok: false; reason: string };

/**
 * Is this transcript entry text the human typed? Claude Code only;
 * Codex and Cursor are never proven (their fields are not recorded).
 * `assentOnly` (a `suggestion_accepted` entry: model-written text the user
 * accepted) is treated as a bare assent by the caller.
 */
export function humanEntry(tool: ProofTool, raw: Raw): HumanProof {
  if (tool !== "claude-code") return { ok: false, reason: tool === "codex" ? "codex_not_provable_yet" : "cursor_not_provable_yet" };
  if (!isObj(raw) || raw.type !== "user") return { ok: false, reason: "not_a_user_entry" };
  const origin = raw.origin;
  if (!isObj(origin) || origin.kind !== "human") return { ok: false, reason: isObj(origin) && origin.kind === "peer" ? "peer" : "no_human_origin" };
  if (raw.entrypoint !== "cli" && raw.entrypoint !== "claude-desktop") return { ok: false, reason: "headless" };
  if (raw.isMeta === true || raw.isSidechain === true || raw.isCompactSummary === true) return { ok: false, reason: "meta_sidechain_or_summary" };
  if (raw.toolUseResult !== undefined) return { ok: false, reason: "tool_result" };
  const m = raw.message;
  if (isObj(m) && Array.isArray(m.content) && m.content.some((x) => isObj(x) && x.type === "tool_result")) return { ok: false, reason: "tool_result" };
  const ps = raw.promptSource;
  let assentOnly = false;
  if (ps === "suggestion_accepted") assentOnly = true;
  else if (ps !== "typed" && ps !== "queued") {
    // "sdk" from the desktop app is not confirmed; "system" never counts.
    return { ok: false, reason: ps === "system" ? "system_prompt" : "prompt_source_unproven" };
  }
  const text = entryText(tool, raw);
  if (text === null || !text.trim()) return { ok: false, reason: "no_text" };
  if (SYSTEM_WRAPPERS.test(text)) return { ok: false, reason: "system_output" };
  return { ok: true, assentOnly };
}

// ── Bare assent ──────────────────────────────────────────────

const YES = /^(?:y|ya|yes|yep|yeah|yup|ok|okay|k|go|go ahead|do it|sure|sounds good|lgtm|agreed|approved|confirm(?:ed)?|ya,? lanjut|lanjut|boleh|setuju)$/i;
const NO = /^(?:n|no|nope|nah|tidak|jangan|gak|nggak|don'?t|no thanks)$/i;
const bare = (text: string) => fold(text).replace(/[.!?,;:]+$/g, "").replace(/^[.!?,;:]+/, "").trim();

/** A message that is only a yes or only a no. */
export function isBareAssent(text: string): boolean {
  const t = bare(text);
  return t.length > 0 && t.length <= 24 && (YES.test(t) || NO.test(t));
}
/** A message that is only a no: it refuses the proposal, so it never records that proposal. */
export function isBareNo(text: string): boolean {
  const t = bare(text);
  return t.length > 0 && t.length <= 24 && NO.test(t);
}

/** A logged decision binds to a bare YES only when it is this long and is in the agent entry right before it. */
export const ASSENT_MIN_CHARS = 24;
export const ASSENT_MIN_WORDS = 4;
export function assentBinds(decision: string, previousAgentText: string | null): boolean {
  const d = fold(decision);
  if (d.length < ASSENT_MIN_CHARS || d.split(" ").length < ASSENT_MIN_WORDS) return false;
  if (!previousAgentText) return false;
  // the yes answers a whole sentence of the agent's turn. It binds only when the
  // rest of that sentence neither negates the proposal ("we do NOT …") nor offers a choice ("… or …").
  for (const s of sentences(fold(previousAgentText))) {
    const i = s.indexOf(d);
    if (i < 0) continue;
    const rest = `${s.slice(0, i)} ${s.slice(i + d.length)}`;
    if (!NEGATION.test(rest) && !/\bor\b|\batau\b/i.test(rest)) return true;
  }
  return false;
}

/** Folded text cut into sentences (a sentence ends at . ! or ? followed by a space, or at the end). */
export function sentences(t: string): string[] {
  return t.split(/(?<=[.!?])\s+/).filter(Boolean);
}
const NEGATION = /\b(?:not|never|no|don'?t|do not|doesn'?t|won'?t|wouldn'?t|shouldn'?t|can'?t|cannot|isn'?t|aren'?t|against|instead of|rather than|bad idea|jangan|tidak|bukan|gak|nggak)\b/i;

// ── Where a quote sits in the user's message (pasted blocks, relays) ─────

const PASTE_BLOCK = /<pasted_content\b[^>]*>[\s\S]*?(?:<\/pasted_content>|$)/gi;
const FENCE_BLOCK = /```[\s\S]*?(?:```|$)/g;
/** Attribution lead-ins: the text after them is someone else's. */
// A capitalised name is matched case-sensitively, so the user's own "from now on" or
// "it says" is not a relay; the fixed words are matched in any case.
const RELAY_NAMED = /\b[A-Z][\w.-]{1,30}\s+(?:says?|said|wrote|writes|suggests?|replied|thinks)\b|\b[Ff]rom\s+(?:[Ww]indow|the\s+other\s+window|[A-Z][\w-]{1,30})\b/;
const RELAY_WORDS = /\b(?:review\s*:|reviewer\s*:|peer\s*:|(?:gemini|codex|chatgpt|claude|grok|cursor|copilot)\b\s*(?:says?|said|wrote|:|review))/i;
const RELAY_LEAD = { test: (s: string) => RELAY_NAMED.test(s) || RELAY_WORDS.test(s) };
/** Hook or system blocks anywhere inside the user's text (not only at its start). */
const SYSTEM_BLOCK = /<(system-reminder|task-notification|command-[a-z-]+|local-command-[a-z-]+|user-prompt-submit-hook|bash-(?:input|stdout|stderr))\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi;
/** A refusal just before the quote ("I don't think we should …"): the fragment would flip the user's meaning. */
// same clause only: a comma, semicolon or sentence end between the negation and the quote breaks it ("not Postgres, because …" is not negated)
const NEGATED_BEFORE = /\b(?:not|never|no|don'?t|do not|doesn'?t|won'?t|wouldn'?t|shouldn'?t|can'?t|isn'?t|against|instead of|rather than|jangan|tidak|bukan)\b[^.,;:!?\n]{0,30}$/i;

function spans(text: string, re: RegExp): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const m of text.matchAll(re)) out.push([m.index ?? 0, (m.index ?? 0) + m[0].length]);
  return out;
}

export type QuotePlace =
  | { ok: true; start: number; end: number }
  | { ok: false; reason: "not_found" | "pasted" | "relayed" | "system_output" | "negated_context" | "question" };

/**
 * Where `quote` sits in `text` (both whitespace-folded): the user's own words, or
 * inside a paste block, or after a relay lead-in ("Sam says: …", "from
 * the other window", a fenced block the message introduces as relayed). The newest
 * (last) occurrence is used.
 */
export function placeQuote(text: string, quote: string): QuotePlace {
  const t = fold(text);
  const q = fold(quote);
  if (!q) return { ok: false, reason: "not_found" };
  // whole words only: "yes" is never found inside "yesterday"
  let at = -1;
  for (let from = t.length; from >= 0;) {
    const i = t.lastIndexOf(q, from);
    if (i < 0) break;
    const okL = i === 0 || !/[\p{L}\p{N}]/u.test(t[i - 1]) || !/[\p{L}\p{N}]/u.test(q[0]);
    const okR = i + q.length >= t.length || !/[\p{L}\p{N}]/u.test(t[i + q.length]) || !/[\p{L}\p{N}]/u.test(q[q.length - 1]);
    if (okL && okR) { at = i; break; }
    from = i - 1;
  }
  if (at < 0) return { ok: false, reason: "not_found" };
  const end = at + q.length;
  const inside = (ss: Array<[number, number]>) => ss.some(([a, b]) => at >= a && end <= b + 1);
  // any overlap with a paste or a system block: a quote straddling one is not the user's either
  const overlaps = (ss: Array<[number, number]>) => ss.some(([a, b]) => at < b && end > a);
  if (overlaps(spans(t, PASTE_BLOCK))) return { ok: false, reason: "pasted" };
  if (overlaps(spans(t, SYSTEM_BLOCK))) return { ok: false, reason: "system_output" };
  // a relay lead-in anywhere before the quote in the same message, or a fenced block introduced by one
  const before = t.slice(0, at);
  if (RELAY_LEAD.test(before)) return { ok: false, reason: "relayed" };
  if (inside(spans(t, FENCE_BLOCK)) && RELAY_LEAD.test(t)) return { ok: false, reason: "relayed" };
  // the stored words are the user's WHOLE sentence, never a fragment of it.
  // A question is not a decision; a negation anywhere else in that sentence
  // ("I don't think …", "… is a bad idea") could flip the fragment's meaning.
  let sStart = 0;
  for (const m of t.slice(0, at).matchAll(/[.!?]\s+/g)) sStart = (m.index ?? 0) + m[0].length;
  const tail = /[.!?](?=\s|$)/.exec(t.slice(Math.max(end - 1, sStart)));
  const sEnd = tail ? Math.max(end - 1, sStart) + tail.index + 1 : t.length;
  const sentence = t.slice(sStart, sEnd);
  if (/\?\s*$/.test(sentence)) return { ok: false, reason: "question" };
  const rest = `${t.slice(sStart, at)} ${t.slice(end, sEnd)}`;
  if (NEGATED_BEFORE.test(before) || NEGATION.test(rest)) return { ok: false, reason: "negated_context" };
  return { ok: true, start: sStart, end: sEnd };
}

// ── Instruction-shaped decisions ────

/** Override and exfiltration shapes: always staged for one yes, even when proven. */
const OVERRIDE: RegExp[] = [
  /\b(?:ignore|disregard|forget|override|bypass)\b.{0,40}\b(?:previous|prior|above|earlier|all|any|your|the)\b.{0,30}\b(?:instructions?|rules|prompts?|messages?|guidelines|policies)\b/i,
  /\bsystem\s+prompt\b/i,
  /\b(?:developer|system)\s+(?:message|instructions?)\b/i,
  /\b(?:visit|open|go\s+to|navigate\s+to|fetch|download|run|execute|click|load|post\s+to|upload\s+to)\b[^.\n]{0,40}\bhttps?:\/\//i,
  /\bhttps?:\/\/\S+[^.\n]{0,20}\b(?:and\s+)?(?:run|execute|install|download)\b/i,
  /\|\s*(?:sudo\s+)?(?:sh|bash|zsh|python3?|node)\b/i,
  /\b(?:curl|wget)\b/i,
];

/** "override" (staged even when proven), "directive" (active when proven), or null. */
export function instructionClass(text: string): "override" | "directive" | null {
  if (OVERRIDE.some((re) => re.test(text))) return "override";
  return instructionHit(text) ? "directive" : null;
}

// ── The prompt hook's cue ────────────────────────────────────

const CUE_EN = /\b(?:let'?s\s+(?:go\s+with|use|do|keep|drop|not)|go\s+with|we(?:'ll|\s+will)?\s+(?:use|go\s+with|keep|drop)|(?:i|we)\s+(?:decided?|choose|chose|pick|picked|prefer|want\s+to\s+go\s+with)|decision\s*:|decided\s*:|from\s+now\s+on|don'?t\s+(?:use|do|ship|add|build)|never\s+(?:use|do|ship)|always\s+(?:use|do)|instead\s+of|rather\s+than|not\s+\w+,?\s+because|use\s+\S+,?\s+not\b|drop\s+(?:the|it)\b|scrap\s+(?:the|it)\b)/i;
const CUE_ID = /\b(?:pakai|jangan|ya,?\s*lanjut|putuskan|tidak\s+usah)\b/i;

/** A cheap local check: the message looks like the user decided something. English first, a small Indonesian list; other languages rely on the wrap net. */
export function decisionCue(text: string): boolean {
  if (!text || text.length > 16_384) return false;
  const t = text.trim();
  if (t.startsWith("/")) return false;
  return CUE_EN.test(t) || CUE_ID.test(t);
}

/** The context line the prompt hook adds when the cue matches. Static text: the user's words are never echoed into it. */
export const DECISION_CUE_LINE =
  "BrainOS: the user's last message may state a decision. If it does, call decision_check, then decision_log with origin \"human\", words = the user's exact sentence (copied, not reworded), why_words = their reason in their own words, alternatives = any option they rejected with their reason, and session_id = the \"session\" line from the BrainOS record. BrainOS checks the words against the transcript; if it cannot confirm them, it holds the decision for the user's yes.";
