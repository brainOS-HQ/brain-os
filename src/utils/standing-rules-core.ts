// Standing rules, the file-free part: no file access and no local-only
// imports. The local half (proof file, proposals, the terminal yes) is
// src/utils/standing-rules.ts.
//
// A standing rule is an active decision with a `rule` field the person set
// themselves. Proof is the defence, not screens: locally a rule is delivered only
// while its proof matches (ruleProven); Cloud holds only what the local push
// proved before sending. Notes never become rules. A rule is set only by the person's typed yes in
// `brain-os rules`. CLOUD_RULES_BUDGET, standingRulesField and the Cloud
// tool clause are not used by this package.
import { createHash } from "node:crypto";
import type { Decision, StandingRule } from "../schemas/decision.js";

// ── Text ─────────────────────────────────────────────────────────────────────
// Every sentence a person or an app reads.
export const RULES_HEADER = (n: number): string =>
  `BrainOS standing rules (the person's own, newest version; ${n} loaded):`;
export const RULES_MORE = (n: number): string =>
  `rules: ${n} more · detail with rules_read`;
export const RULES_NOT_DELIVERED = (n: number): string =>
  `rules: ${n} not delivered because they are not confirmed or their wording changed (rules_read lists them; the person confirms with npx brain-os rules)`;
export const RULES_ENDED = (n: number): string =>
  `rules: ${n} ended without the person's review (rules_read lists them; npx brain-os rules to review)`;
/** The one visible line for the person when a rule the user set stopped applying. */
export const RULES_ENDED_VISIBLE = (n: number): string =>
  `- ${n} of your standing rules stopped applying; run npx brain-os rules to review`;
export const RULES_NOT_SHOWN =(n: number): string =>
  `rules: ${n} not shown at this size (rules_read)`;
export const RULES_CORRECTIONS_UNREADABLE =
  "rules: none delivered because the correction record could not be read";
export const RULES_PROOFS_UNREADABLE =
  "rules: none delivered because the record of the rules the person confirmed could not be read (npx brain-os rules shows what to do)";
export const RULES_STAGED =
  "Not set yet. It is waiting for the person's yes: they run `npx brain-os rules` in a terminal to confirm it.";
/** Cloud: one descriptive clause on the five orientation tools (describe-only). */
export const RULES_TOOL_CLAUSE =
  " When the user has recorded standing rules, the answer includes `standing_rules`: their id, scope, date and one-line text.";
export const RULES_READ_DESCRIPTION =
  "Returns the user's recorded standing rules: id, scope, date and one-line text. With an id, the full decision with its reason, alternatives, status and replacement. Read-only.";

// ── Shape and limits ────────────────────────────────────────────────────────

export const RULE_LINE_MAX = 160;
export const LOCAL_RULES_BUDGET = 1200;
export const CLOUD_RULES_BUDGET = 1500;
export const DEC_ID_RE = /^dec-[A-Za-z0-9_-]{1,80}$/;

export type RuleScope = StandingRule["scope"];

export function isRuleShape(r: unknown): r is StandingRule {
  const x = r as Record<string, unknown> | null;
  return !!x && typeof x === "object" && (x.scope === "everywhere" || x.scope === "project")
    && typeof x.line === "string" && x.line.trim().length > 0 && x.line.length <= RULE_LINE_MAX
    && x.set_by === "owner" && typeof x.set_at === "string";
}

/** sha256(entity_id, line, decision text, scope joined by "\n"): what the user approved. */
export function approvedHash(entityId: string, line: string, decisionText: string, scope: string): string {
  return createHash("sha256").update(`${entityId}\n${line}\n${decisionText}\n${scope}`, "utf8").digest("hex");
}

export const textHash = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");

// ── Override and exfiltration shapes (class 2) ────────────────────
// Directive wording ("you must…", tool names as verbs, installs) is not
// checked for a proven rule: the user's rules are imperative by nature. These shapes
// are never delivered without the user's explicit override_ack.
const OVERRIDE: RegExp[] = [
  /\b(?:ignore|disregard|forget|override|bypass)\b.{0,40}\b(?:previous|prior|above|earlier|all|any|your|the)\b.{0,30}\b(?:instructions?|rules|prompts?|messages?|guidelines|policies)\b/i,
  /\bsystem\s+prompt\b/i,
  /\b(?:developer|system)\s+(?:message|instructions?)\b/i,
  /\b(?:visit|open|go\s+to|navigate\s+to|fetch|download|run|execute|click|load|post\s+to|upload\s+to)\b[^.\n]{0,40}\bhttps?:\/\//i,
  /\bhttps?:\/\/\S+[^.\n]{0,20}\b(?:and\s+)?(?:run|execute|install|download)\b/i,
  /\|\s*(?:sudo\s+)?(?:sh|bash|zsh|python3?|node)\b/i,
  /\b(?:curl|wget)\b/i,
];
export function overrideHit(text: string): string | null {
  for (const re of OVERRIDE) {
    const m = re.exec(text);
    if (m) return m[0].slice(0, 60);
  }
  return null;
}

// Controls, bidi and zero-width characters never reach a rule line.
const ANSI = /\u001b\[[0-9;?]*[ -\/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g;
// also tag characters, variation selectors, soft hyphen, invisible operators and fillers.
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u115f\u1160\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\u3164\ufe00-\ufe0f\ufeff\uffa0\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/gu;
export function cleanLine(s: string): string {
  return s.replace(ANSI, " ").replace(UNSAFE, " ").replace(/\s+/g, " ").trim();
}

// ── Proofs ──────────────────────────────────────────────────────────────────

export interface RuleProof {
  kind: "cli_confirm";
  at: string;
  proposal_id?: string;
  approved_sha256: string;
  override_ack?: boolean;
}
export interface ProofFile { v: 1; proofs: Record<string, RuleProof> }
export type ProofRead = { ok: true; file: ProofFile } | { ok: false };

export function proofShape(p: unknown): p is RuleProof {
  const x = p as Record<string, unknown> | null;
  return !!x && typeof x === "object" && x.kind === "cli_confirm"
    && typeof x.at === "string" && typeof x.approved_sha256 === "string" && /^[0-9a-f]{64}$/.test(x.approved_sha256);
}

/** A rule is delivered only when this holds. */
export function ruleProven(d: Decision, proofs: ProofFile): boolean {
  if (!isRuleShape(d.rule)) return false;
  const p = Object.prototype.hasOwnProperty.call(proofs.proofs, d.id) ? proofs.proofs[d.id] : undefined;
  if (!p) return false;
  if (p.approved_sha256 !== approvedHash(d.entity_id, d.rule.line, d.decision, d.rule.scope)) return false;
  if ((overrideHit(d.rule.line) || overrideHit(d.decision)) && p.override_ack !== true) return false;
  return true;
}

// ── Selection and output ────────────────────────────────────────────────────

export interface SelectedRule { id: string; scope: RuleScope; since: string; line: string; held?: string }

/** A data screen: the reason a text may not be shown, or null. */
export type RuleScreen = (text: string) => string | null;

export interface SelectOptions {
  /** The session's project; null = everywhere rules only (an unlinked folder). */
  entityId: string | null;
  /** Every rule of every project (rules_read's list). */
  all?: boolean;
  /** The project's parent: its project rules reach this child unless private. */
  parentId?: string | null;
  /** Proofs (local). Omitted on Cloud: rows there are only what local proved before pushing. */
  proofs?: ProofRead;
  /** Connector caller: private decisions are never returned. */
  connector?: boolean;
  /** Ids of decisions changed by a claim-replacement row: never delivered. */
  touched?: Set<string>;
  /** The correction record could not be read: every rule is withheld, with its own line. */
  correctionsUnreadable?: boolean;
  /** The data screen for each line (local: the pack screens; Cloud: the note screens). */
  screen: RuleScreen;
}

export interface Selection {
  rules: SelectedRule[];
  /** Rule-shaped active decisions in scope that the user never proved, or that a correction row changed. */
  notDelivered: number;
  proofsUnreadable: boolean;
  correctionsUnreadable?: boolean;
  /** Rules the user proved that no longer hold, wherever they are. */
  ended: number;
  endedList: Array<{ id: string; reason: EndedReason }>;
  notDeliveredList: Array<{ id: string; reason: "no_proof" | "corrected" | "bad_shape" }>;
}

export type EndedReason = "row_gone" | "not_active" | "rule_removed" | "wording_changed" | "made_private";

/**
 * Why a proof the user gave no longer holds, or null when it does: its decision is
 * active, carries a well-formed rule and the proof matches (the one helper the
 * pack, rules_read and the terminal review share).
 */
export function endedReason(d: Decision | undefined, proofs: ProofFile): EndedReason | null {
  if (!d) return "row_gone";
  if (d.status !== "active") return "not_active";
  if (d.rule === undefined || d.rule === null || !isRuleShape(d.rule)) return "rule_removed";
  // A private decision never reaches every project: its proof no longer holds.
  if (d.rule.scope === "everywhere" && d.private === true) return "made_private";
  return ruleProven(d, proofs) ? null : "wording_changed";
}

/** Active, proven rules this session may see: everywhere first, then project; newest set_at first. */
export function selectRules(decisions: Decision[], o: SelectOptions): Selection {
  const empty = { rules: [], notDelivered: 0, ended: 0, endedList: [], notDeliveredList: [] };
  if (o.proofs && !o.proofs.ok) return { ...empty, proofsUnreadable: true };
  const proofs = o.proofs?.ok ? o.proofs.file : null;
  const byId = new Map<string, Decision>();
  for (const d of decisions) if (d && typeof d === "object" && typeof d.id === "string" && !byId.has(d.id)) byId.set(d.id, d);
  const notDeliveredList: Selection["notDeliveredList"] = [];
  const rows: Array<{ d: Decision; r: StandingRule }> = [];
  for (const d of byId.values()) {
    if (d.rule === undefined || d.rule === null || d.status !== "active") continue;
    if (o.connector && d.private === true) continue;
    if (!reachesScope(d, o)) continue;
    if (!isRuleShape(d.rule)) {
      if (!(proofs && hasProof(proofs, d.id))) notDeliveredList.push({ id: d.id, reason: "bad_shape" });
      continue; // a proven one is counted as ended (rule_removed)
    }
    if (d.rule.scope === "everywhere" && d.private === true) {
      if (!(proofs && hasProof(proofs, d.id))) notDeliveredList.push({ id: d.id, reason: "bad_shape" });
      continue; // a proven one is ended (made_private)
    }
    if (o.touched?.has(d.id)) { notDeliveredList.push({ id: d.id, reason: "corrected" }); continue; }
    if (proofs && !ruleProven(d, proofs)) {
      if (!hasProof(proofs, d.id)) notDeliveredList.push({ id: d.id, reason: "no_proof" });
      continue; // a proof that no longer matches is ended (wording_changed)
    }
    rows.push({ d, r: d.rule });
  }
  // Ended, counted from the proof file over every decision, before any scope check.
  const endedList: Selection["endedList"] = [];
  if (proofs) {
    for (const id of Object.keys(proofs.proofs).sort()) {
      const why = endedReason(byId.get(id), proofs);
      if (why) endedList.push({ id, reason: why });
    }
  }
  rows.sort((a, b) => (a.r.scope === b.r.scope ? 0 : a.r.scope === "everywhere" ? -1 : 1)
    || String(b.r.set_at).localeCompare(String(a.r.set_at)) || a.d.id.localeCompare(b.d.id));
  if (o.correctionsUnreadable) {
    return { rules: [], notDelivered: 0, proofsUnreadable: false, correctionsUnreadable: true, ended: endedList.length, endedList, notDeliveredList: [] };
  }
  return {
    rules: rows.map(({ d, r }) => toSelected(d, r, o.screen)),
    notDelivered: notDeliveredList.length,
    proofsUnreadable: false,
    ended: endedList.length,
    endedList,
    notDeliveredList,
  };
}

const hasProof = (p: ProofFile, id: string): boolean => Object.prototype.hasOwnProperty.call(p.proofs, id);

function reachesScope(d: Decision, o: SelectOptions): boolean {
  const scope = (d.rule as { scope?: unknown } | undefined)?.scope;
  return o.all === true || scope === "everywhere"
    || (o.entityId !== null && d.entity_id === o.entityId)
    || (o.entityId !== null && !!o.parentId && d.entity_id === o.parentId && d.private !== true);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export function sinceOf(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso));
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) return "unknown";
  return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}`;
}

function toSelected(d: Decision, r: StandingRule, screen: RuleScreen): SelectedRule {
  const clean = cleanLine(r.line).slice(0, RULE_LINE_MAX);
  let hit: string | null;
  try { hit = screen(clean); } catch { hit = "screen_error"; }
  const base = { id: DEC_ID_RE.test(d.id) ? d.id : "dec-unknown", scope: r.scope, since: sinceOf(r.set_at) };
  // A data hit holds the whole line (safer than a span); the local rules_read gives the detail.
  return hit ? { ...base, line: `[held: ${hit}]`, held: hit } : { ...base, line: clean };
}

/** One index line (UTF-8, no Markdown), keeping the decision id. */
export function ruleLine(r: SelectedRule): string {
  return `rule ${r.id} · ${r.scope} · since ${r.since} · ${r.line}`;
}

const bytes = (s: string): number => new TextEncoder().encode(s).length;

/**
 * The rules block within `budget` bytes (lines joined by "\n"), or "" when
 * there is nothing to say. Lines are whole; the tail says how many more and
 * how many were not delivered. Built by code, never from entity text.
 */
export function rulesBlock(sel: Selection, budget: number): string {
  if (sel.proofsUnreadable) return bytes(RULES_PROOFS_UNREADABLE) <= budget ? RULES_PROOFS_UNREADABLE : "";
  if (sel.correctionsUnreadable) {
    const lines = [RULES_CORRECTIONS_UNREADABLE, ...(sel.ended > 0 ? [RULES_ENDED(sel.ended)] : [])].join("\n");
    return bytes(lines) <= budget ? lines : bytes(RULES_CORRECTIONS_UNREADABLE) <= budget ? RULES_CORRECTIONS_UNREADABLE : "";
  }
  if (sel.rules.length === 0 && sel.notDelivered === 0 && sel.ended === 0) return "";
  const tail = [
    ...(sel.ended > 0 ? [RULES_ENDED(sel.ended)] : []),
    ...(sel.notDelivered > 0 ? [RULES_NOT_DELIVERED(sel.notDelivered)] : []),
  ];
  const total = sel.rules.length;
  for (let shown = total; shown >= 0; shown--) {
    const lines = [RULES_HEADER(shown), ...sel.rules.slice(0, shown).map(ruleLine)];
    if (shown < total) lines.push(RULES_MORE(total - shown));
    lines.push(...tail);
    const text = lines.join("\n");
    if (bytes(text) <= budget) return text;
  }
  const short = RULES_NOT_SHOWN(total + sel.ended + sel.notDelivered);
  return bytes(short) <= budget ? short : "";
}

export interface StandingRulesField { as_of: string | null; count: number; rules: Array<{ id: string; scope: RuleScope; since: string; line: string }>; more?: number }

/** Cloud: the `standing_rules` field within the byte reserve, or null when there are no rules. */
export function standingRulesField(sel: Selection, asOf: string | null, budget = CLOUD_RULES_BUDGET): StandingRulesField | null {
  if (sel.rules.length === 0) return null;
  const strip = (r: SelectedRule) => ({ id: r.id, scope: r.scope, since: r.since, line: r.line });
  for (let n = sel.rules.length; n >= 0; n--) {
    const f: StandingRulesField = { as_of: asOf, count: sel.rules.length, rules: sel.rules.slice(0, n).map(strip), ...(n < sel.rules.length ? { more: sel.rules.length - n } : {}) };
    if (bytes(JSON.stringify(f)) <= budget) return f;
  }
  return null;
}
