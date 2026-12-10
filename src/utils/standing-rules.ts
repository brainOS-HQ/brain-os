// Standing rules, the local half:
// the proof file, the proposals and the pack's rule selection. The shared,
// file-free part is ./standing-rules-core.ts.
//
// One way to set a rule in 0.12.0, the user's typed yes in their own terminal
// (`brain-os rules`, src/rules-cli.ts), recorded as a `cli_confirm` proof.
// Everything else (rule_set, the one-time scan) only stages a proposal.
// Delivery paths only read: nothing here writes unless the caller holds the
// decisions lock (proposals and proofs).
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { Decision } from "../schemas/decision.js";
import { packScreenHit } from "./pack-screens.js";
import {
  DEC_ID_RE, approvedHash, overrideHit, proofShape, selectRules,
  type ProofFile, type ProofRead, type RuleProof, type RuleScope, type Selection, type SelectOptions,
} from "./standing-rules-core.js";

export * from "./standing-rules-core.js";

export const MAX_PROPOSALS = 50;

export const proofsPath = (store: string) => join(store, "wrap", "rule-proofs.json");
export const proposalsPath = (store: string) => join(store, "wrap", "rule-proposals.json");

/** The local data screen for a rule line (the start pack's screens). */
export const localRuleScreen = (text: string): string | null => packScreenHit(text);

// ── Proof file ──────────────────────────────────────────────────────────────

/** The proof file; none yet = empty. A file that isn't a proof file is damaged (never reset here). */
export function readProofs(store: string): ProofRead {
  const p = proofsPath(store);
  let text: string;
  try {
    const st = lstatSync(p);
    if (st.isSymbolicLink() || !st.isFile()) return { ok: false };
    text = readFileSync(p, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, file: { v: 1, proofs: {} } };
    return { ok: false };
  }
  try {
    const j = JSON.parse(text) as { v?: unknown; proofs?: unknown };
    if (!j || j.v !== 1 || !j.proofs || typeof j.proofs !== "object" || Array.isArray(j.proofs)) return { ok: false };
    const proofs: Record<string, RuleProof> = Object.create(null);
    // One malformed entry makes the file damaged: it is never dropped silently.
    for (const [k, v] of Object.entries(j.proofs as Record<string, unknown>)) {
      if (!DEC_ID_RE.test(k) || !proofShape(v)) return { ok: false };
      proofs[k] = v;
    }
    return { ok: true, file: { v: 1, proofs } };
  } catch { return { ok: false }; }
}

function wrapDirFor(store: string): string {
  const wrap = join(store, "wrap");
  if (existsSync(wrap)) {
    const st = lstatSync(wrap);
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error("unsafe wrap folder");
  } else mkdirSync(wrap, { mode: 0o700 });
  const ignore = join(wrap, ".gitignore");
  if (!existsSync(ignore)) writeDurable(ignore, "# BrainOS local state: never commit\n*\n", 0o644);
  return wrap;
}

function writeDurable(path: string, text: string, mode = 0o600): void {
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  const fd = openSync(tmp, "w", mode);
  try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, path);
}

/** Writes one proof, or removes it with null. Caller holds the decisions lock. Throws on a damaged file: never resets it. */
export function writeProof(store: string, decId: string, proof: RuleProof | null): void {
  if (!DEC_ID_RE.test(decId)) throw new Error("invalid decision id");
  const r = readProofs(store);
  if (!r.ok) throw new Error("rule proof record damaged");
  wrapDirFor(store);
  const next: ProofFile = { v: 1, proofs: { ...r.file.proofs } };
  if (proof) next.proofs[decId] = proof; else delete next.proofs[decId];
  writeDurable(proofsPath(store), JSON.stringify(next, null, 2));
}

/** Sets a damaged proof file aside (the user's typed yes only; src/rules-cli.ts). */
export function setAsideProofs(store: string, now = new Date()): string {
  const to = join(store, "wrap", `rule-proofs.damaged-${now.toISOString().replace(/[:.]/g, "-")}.json`);
  renameSync(proofsPath(store), to);
  return to;
}

/** The proof the user gives with their typed yes. */
export function cliProof(d: Pick<Decision, "entity_id" | "decision">, line: string, scope: RuleScope, proposalId: string, now: Date, overrideAck: boolean): RuleProof {
  return {
    kind: "cli_confirm",
    at: now.toISOString(),
    proposal_id: proposalId,
    approved_sha256: approvedHash(d.entity_id, line, d.decision, scope),
    ...(overrideAck ? { override_ack: true } : {}),
  };
}

// ── Proposals (staged; never applied without the user's yes) ───────────────────────

export interface RuleProposal {
  id: string;
  decision_id: string;
  scope: RuleScope;
  line: string;
  remove?: boolean;
  /** Who or what proposed it. */
  by: "agent" | "scan" | "cloud_diff";
  /** sha256 of the decision text it was made for: a later change makes it stale. */
  decision_sha256: string;
  override: boolean;
  at: string;
}

export function readProposals(store: string): RuleProposal[] {
  try {
    const j = JSON.parse(readFileSync(proposalsPath(store), "utf8")) as { v?: number; proposals?: unknown };
    if (!j || j.v !== 1 || !Array.isArray(j.proposals)) return [];
    return (j.proposals as RuleProposal[]).filter((p) => p && typeof p.id === "string" && /^rp-[0-9a-f]{12}$/.test(p.id)
      && DEC_ID_RE.test(String(p.decision_id)) && (p.scope === "everywhere" || p.scope === "project") && typeof p.line === "string");
  } catch { return []; }
}

/** Caller holds the decisions lock. */
export function writeProposals(store: string, list: RuleProposal[]): void {
  wrapDirFor(store);
  writeDurable(proposalsPath(store), JSON.stringify({ v: 1, proposals: list }, null, 2));
}

export class ProposalsFullError extends Error {
  readonly code = "rule_proposals_full";
  constructor() { super(`${MAX_PROPOSALS} standing rule proposals are already waiting for the person's yes; no new one was added.`); }
}

/**
 * Adds one proposal (one per decision: a newer one replaces the
 * older). At the cap a new one is refused, never the oldest dropped.
 * Caller holds the decisions lock.
 */
export function addProposal(store: string, p: Omit<RuleProposal, "id" | "at" | "override">, decisionText: string, now = new Date()): RuleProposal {
  // At most one pending proposal per decision: a new one replaces the older.
  const list = readProposals(store).filter((x) => x.decision_id !== p.decision_id);
  if (list.length >= MAX_PROPOSALS) throw new ProposalsFullError();
  const full: RuleProposal = { ...p, id: `rp-${randomBytes(6).toString("hex")}`, at: now.toISOString(), override: !!(overrideHit(p.line) || overrideHit(decisionText)) };
  list.push(full);
  writeProposals(store, list);
  return full;
}

// ── Local selection ─────────────────────────────────────────────────────────

/** The parent id of an entity in the store (one level; a private parent is no parent). */
export function parentIdOf(store: string, entityId: string): string | null {
  try {
    const e = JSON.parse(readFileSync(join(store, "entities", `${entityId}.json`), "utf8")) as { metadata?: { parent_entity?: unknown } };
    const p = e?.metadata?.parent_entity;
    if (typeof p !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(p) || p === entityId) return null;
    const parent = JSON.parse(readFileSync(join(store, "entities", `${p}.json`), "utf8")) as { metadata?: { private?: unknown } };
    return parent?.metadata?.private === true ? null : p;
  } catch { return null; }
}

/** The proven rules of a local store for one project (null = everywhere only). Read-only. */
export function localSelection(store: string, decisions: Decision[], entityId: string | null, extra: Partial<SelectOptions> = {}): Selection {
  return selectRules(decisions, {
    entityId,
    parentId: entityId ? parentIdOf(store, entityId) : null,
    proofs: readProofs(store),
    screen: localRuleScreen,
    ...extra,
  });
}

// ── Who is at the terminal ────────────────────────

/**
 * Environment variables an agent harness sets; the CLI refuses to take a yes
 * while any is set. CURSOR_TRACE_ID is left out: Cursor may
 * set it in a terminal a person types in. Not yet recorded per tool.
 */
export const HARNESS_VARS = ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CODEX_SANDBOX", "CODEX_MANAGED_BY_NPM", "CURSOR_AGENT", "BRAINOS_HOOK_CHILD"] as const;
export function harnessVar(env: NodeJS.ProcessEnv): string | null {
  for (const k of HARNESS_VARS) if (env[k] !== undefined && env[k] !== "") return k;
  return null;
}

// ── `brain-os rules` text ────────────────────────────────────────────────────
/** A rule as the person reads it: its line in quotes, never a decision id. */
const ruleName = (rule: string): string => (rule.trim() ? `the rule '${rule.trim()}'` : "one rule");

export const RULES_CLI_TEXT = {
  usage: "Usage: npx brain-os rules [review] | npx brain-os rules propose | npx brain-os rules reject <proposal id> | npx brain-os rules reject --all",
  none: "No standing rule proposals are waiting for your yes.",
  intro: (n: number) => `${n} standing rule ${n === 1 ? "proposal is" : "proposals are"} waiting for your yes. Each is shown on its own.`,
  headSet: "Make this decision a standing rule?",
  headRemove: "Stop using this decision as a standing rule?",
  override: "This rule fetches, runs or overrides something. Keep it only if you wrote it.",
  ask: "Type yes to confirm, no to drop it, or press Enter to decide later: ",
  confirmed: "Confirmed. It reaches every new session from now on.",
  removed: "Removed. It no longer reaches new sessions.",
  dropped: "Dropped.",
  later: "Left for later.",
  notFound: "No proposal with that id.",
  notTty: "brain-os rules asks for your yes, so it runs only in a terminal you type in.",
  harness: (v: string) => `brain-os rules does not take a yes while ${v} is set (it looks like an agent is running this). Run it in your own terminal, where ${v} is not set.`,
  damaged: "The record of the rules you confirmed could not be read, so no rules are delivered. Type yes to set it aside and start a fresh one (each rule then needs your yes again): ",
  stale: (rule: string) => `The proposal for ${ruleName(rule)} no longer matches its decision (it changed or was replaced). Dropped.`,
  unclean: (rule: string) => `The decision behind ${ruleName(rule)} contains hidden or control characters, so it can't be shown exactly. Log it again in plain text, then confirm. Left for later.`,
  endedIntro: (rule: string, reason: string) => `${rule.trim() ? `Your standing rule '${rule.trim()}'` : "One of your standing rules"} stopped applying (${reason}):`,
  reasons: { row_gone: "the decision is no longer in BrainOS", not_active: "the decision was replaced or archived", rule_removed: "its rule was removed or damaged without your yes", wording_changed: "its wording, project, scope or decision changed without your yes", made_private: "the decision was made private, so it can't reach every project" } as Record<"row_gone" | "not_active" | "rule_removed" | "wording_changed" | "made_private", string>,
  reviewedRemoved: "Noted. It is no longer a rule; to restore it, ask your AI tool to make it a rule again.",
  unproofedCount: (n: number) => `${n} ${n === 1 ? "decision carries" : "decisions carry"} a standing rule you have not confirmed.`,
  askInvalid: "Type no to remove this rule, or press Enter to leave it undelivered: ",
  store: (path: string) => `BrainOS store: ${path}`,
  headChange: "Change this standing rule?",
  headUnproofed: "This decision carries a standing rule you have not confirmed. Make it a rule as shown?",
  askUnproofed: "Type yes to make it a rule, no to remove it, or press Enter to decide later: ",
  unproofedInvalid: (project: string, decision = "") => `${decision.trim() ? `The decision '${decision.trim()}'` : "A decision"} in ${project ? `"${project}"` : "this store"} carries a rule that can't be shown exactly or can't be delivered; it stays undelivered. Ask your AI tool to make it a rule again.`,
  itemFailed: (rule: string) => `Could not review ${ruleName(rule)} (its record is unreadable). Moving on.`,
  endedAsk: "Type yes once you have seen this, or press Enter to keep it listed: ",
  reviewed: "Noted.",
  rejectAll: (n: number) => `Type yes to drop all ${n} waiting proposals: `,
  proposed: (n: number) => `${n} ${n === 1 ? "proposal" : "proposals"} added. Run npx brain-os rules to confirm ${n === 1 ? "it" : "them one by one"}.`,
};
