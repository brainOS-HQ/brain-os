// `brain-os rules`: the person's own terminal, the only writer of standing
// rules and their proofs in 0.12.0.
//
//   brain-os rules                 review, one item at a time: a damaged proof
//                                  file, proposals, rules that stopped
//                                  applying, rules with no proof
//   brain-os rules propose         one-time scan of the user's decisions; stages only
//   brain-os rules reject <id>     drops one proposal
//   brain-os rules reject --all    drops every proposal (typed yes)
//
// A yes is taken only from a terminal (stdin and stdout are TTYs) with no
// agent-harness variable set. Every value printed is cleaned of control,
// ANSI, bidi and invisible characters. Writes run under the decisions lock:
// proof first, then the decision row, so a crash fails closed.
// Each item is handled on its own: one bad row never stops the review.
import { readFileSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { Decision } from "./schemas/decision.js";
import { LocalJsonAdapter } from "./storage/local-json.js";
import { getBrainDir } from "./utils/file-store.js";
import { withFileLock } from "./utils/file-lock.js";
import {
  DEC_ID_RE, RULE_LINE_MAX, RULES_CLI_TEXT as T, addProposal, cleanLine, cliProof, endedReason, harnessVar,
  isRuleShape, overrideHit, readProofs, readProposals, ruleProven, setAsideProofs, textHash, writeProof, writeProposals,
  ProposalsFullError, type RuleProposal, type RuleScope,
} from "./utils/standing-rules.js";

export interface RulesIo {
  store: string;
  stdinTTY: boolean;
  stdoutTTY: boolean;
  env: NodeJS.ProcessEnv;
  out: (s: string) => void;
  ask: (q: string) => Promise<string>;
  now?: () => Date;
  /** Home folder for the one-time scan (memory notes and global CLAUDE.md). */
  home?: string;
}

const yes = (a: string) => a.trim().toLowerCase() === "yes";
const no = (a: string) => ["no", "n"].includes(a.trim().toLowerCase());
const str = (v: unknown): string => (typeof v === "string" ? v : v === undefined || v === null ? "" : JSON.stringify(v));

/** Why a yes can't be taken here, or null. */
export function cannotConfirm(io: RulesIo): string | null {
  if (!io.stdinTTY || !io.stdoutTTY) return T.notTty;
  const v = harnessVar(io.env);
  return v ? T.harness(v) : null;
}

export function storeForCli(): string {
  const d = getBrainDir();
  try { return realpathSync(d); } catch { return d; }
}

/** One labelled field per line, each value cleaned (what the hash covers is what the user sees). */
function show(io: RulesIo, fields: Array<[string, unknown]>): void {
  for (const [k, v] of fields) io.out(`  ${k}: ${cleanLine(str(v))}`);
}

/** What the person reads for a rule: its line, or the decision text, never the id. */
function ruleLabel(d: Decision | undefined, line?: string): string {
  if (typeof line === "string" && line.trim()) return cleanLine(line);
  if (d && isRuleShape(d.rule)) return cleanLine(d.rule.line);
  if (d && typeof d.decision === "string" && showable(d.decision)) return cleanLine(d.decision).slice(0, RULE_LINE_MAX);
  return "";
}

/** Text the user can be shown exactly: no hidden characters on any line (newlines are allowed). */
function showable(text: string): boolean {
  return text.split(/\r?\n/).every((l) => cleanLine(l) === l.trim());
}

/**
 * Writes one decision's rule (or none) and its proof (or none) under the
 * decisions lock. Proof first. The adapter has no locked read-modify-write
 * for decisions, so this reads and writes under the lock; decision_log does
 * not take the lock (a known limit of this package).
 */
async function commitRule(
  a: LocalJsonAdapter, store: string, decId: string,
  apply: (d: Decision) => { rule: Decision["rule"] | null; proof: Parameters<typeof writeProof>[2]; keepRule?: boolean } | null,
): Promise<boolean> {
  return withFileLock("decisions", async () => {
    const all = await a.getDecisions();
    const d = all.find((x) => x.id === decId);
    if (!d) return false;
    const r = apply(d);
    if (!r) return false;
    writeProof(store, decId, r.proof);
    if (r.keepRule) return true;
    const next: Decision = { ...d };
    if (r.rule) next.rule = r.rule; else delete next.rule;
    const mine = all.filter((x) => x.entity_id === d.entity_id).map((x) => (x.id === decId ? next : x));
    await a.putDecisions(d.entity_id, mine);
    return true;
  });
}

async function dropProposal(store: string, id: string): Promise<void> {
  await withFileLock("decisions", async () => writeProposals(store, readProposals(store).filter((x) => x.id !== id)));
}

/** A proposal that can't become a delivered rule as it stands. */
function invalidProposal(p: RuleProposal, d: Decision): boolean {
  if (p.remove) return !isRuleShape(d.rule);
  const line = typeof p.line === "string" ? p.line : "";
  if (!line || line.length > RULE_LINE_MAX || cleanLine(line) !== line) return true;
  if (p.scope === "everywhere" && d.private === true) return true;
  return false;
}

export async function runRulesCli(args: string[], io: RulesIo): Promise<number> {
  const now = () => (io.now ? io.now() : new Date());
  const store = io.store;
  const a = new LocalJsonAdapter();
  const sub = args[0];

  if (sub === "propose") {
    const n = await proposeFromScan(a, store, io, now());
    io.out(T.proposed(n));
    return 0;
  }

  if (sub === "reject") {
    const target = args[1];
    if (target === "--all") {
      const why = cannotConfirm(io);
      if (why) { io.out(why); return 1; }
      const count = readProposals(store).length;
      if (count === 0) { io.out(T.none); return 0; }
      if (!yes(await io.ask(T.rejectAll(count)))) { io.out(T.later); return 0; }
      await withFileLock("decisions", async () => writeProposals(store, []));
      io.out(T.dropped);
      return 0;
    }
    if (!target || !/^rp-[0-9a-f]{12}$/.test(target)) { io.out(T.usage); return 1; }
    const found = await withFileLock("decisions", async () => {
      const list = readProposals(store);
      const left = list.filter((p) => p.id !== target);
      if (left.length === list.length) return false;
      writeProposals(store, left);
      return true;
    });
    io.out(found ? T.dropped : T.notFound);
    return found ? 0 : 1;
  }

  if (sub !== undefined && sub !== "review") { io.out(T.usage); return 1; }

  const why = cannotConfirm(io);
  if (why) { io.out(why); return 1; }
  io.out(T.store(cleanLine(store))); // which store this is

  // 1. A damaged proof file: set aside only on the user's typed yes.
  if (!readProofs(store).ok) {
    if (!yes(await io.ask(T.damaged))) { io.out(T.later); return 1; }
    await withFileLock("decisions", async () => { setAsideProofs(store, now()); });
  }

  // 2. Proposals, one at a time. Confirming one never changes another rule's
  // proof: a rule it replaces is shown in step 3.
  const pending = readProposals(store);
  if (pending.length === 0) io.out(T.none);
  else io.out(T.intro(pending.length));
  for (const p of pending) {
    try {
      const all = await a.getDecisions();
      const d = all.find((x) => x.id === p.decision_id);
      const stale = !d || d.status !== "active" || typeof d.decision !== "string" || textHash(d.decision) !== p.decision_sha256;
      if (stale || invalidProposal(p, d)) { io.out(T.stale(ruleLabel(d, p.line))); await dropProposal(store, p.id); continue; }
      if (!showable(d.decision)) { io.out(T.unclean(ruleLabel(undefined, p.line))); continue; }
      io.out(p.remove ? T.headRemove : isRuleShape(d.rule) ? T.headChange : T.headSet);
      show(io, [
        ["proposal id", p.id], ["project", d.entity_id], ["scope", p.scope],
        ...(isRuleShape(d.rule) ? [["current rule line", d.rule.line] as [string, unknown]] : []),
        ["rule line", p.remove && isRuleShape(d.rule) ? d.rule.line : p.line],
        ["decision", d.decision], ["why (written when it was logged)", d.why],
        ...(d.private === true ? [["private", "yes (stays on this computer)"] as [string, unknown]] : []),
        ["proposed by", p.by],
      ]);
      const override = !p.remove && !!(overrideHit(p.line) || overrideHit(d.decision));
      if (override) io.out(T.override);
      const ans = await io.ask(T.ask);
      if (no(ans)) { await dropProposal(store, p.id); io.out(T.dropped); continue; }
      if (!yes(ans)) { io.out(T.later); continue; }
      const seen = { entity: d.entity_id, priv: d.private === true, hash: p.decision_sha256 };
      const ok = await commitRule(a, store, d.id, (cur) => {
        // What the user saw must still be what is bound.
        if (cur.status !== "active" || typeof cur.decision !== "string" || textHash(cur.decision) !== seen.hash) return null;
        if (cur.entity_id !== seen.entity || (cur.private === true) !== seen.priv) return null;
        if (p.remove) return { rule: null, proof: null };
        return {
          rule: { scope: p.scope, line: p.line, set_by: "owner", set_at: now().toISOString() },
          proof: cliProof(cur, p.line, p.scope, p.id, now(), override),
        };
      });
      await dropProposal(store, p.id);
      io.out(ok ? (p.remove ? T.removed : T.confirmed) : T.stale(ruleLabel(undefined, p.line)));
    } catch {
      io.out(T.itemFailed(ruleLabel(undefined, p.line)));
    }
  }

  // 3. Rules the user proved that no longer hold: the
  // shared helper; a yes clears the proof (and a changed rule's field).
  const proofs = readProofs(store);
  if (proofs.ok) {
    const all = await a.getDecisions();
    const byId = new Map(all.map((d) => [d.id, d]));
    for (const id of Object.keys(proofs.file.proofs).sort()) {
      try {
        const d = byId.get(id);
        const reason = endedReason(d, proofs.file);
        if (!reason) continue;
        io.out(T.endedIntro(ruleLabel(d), T.reasons[reason]));
        if (d) show(io, [["status", d.status], ["replaced by", d.superseded_by ? (ruleLabel(byId.get(d.superseded_by)) || "another decision") : "nothing"], ...(isRuleShape(d.rule) ? [["rule line now", d.rule.line] as [string, unknown]] : []), ["decision", d.decision]]);
        if (!yes(await io.ask(T.endedAsk))) { io.out(T.later); continue; }
        const dropField = reason === "wording_changed" || reason === "made_private" || (reason === "rule_removed" && d?.rule !== undefined);
        if (dropField) {
          // The rule as it stands was never approved: it stops being a rule; rule_set proposes it again.
          await commitRule(a, store, id, () => ({ rule: null, proof: null }));
          io.out(T.reviewedRemoved);
        } else {
          await withFileLock("decisions", async () => { writeProof(store, id, null); });
          io.out(T.reviewed);
        }
      } catch {
        io.out(T.itemFailed(ruleLabel(byId.get(id))));
      }
    }

    // 4. Rules with no proof (written into the file by hand or by another
    // tool): the user makes each a rule as it stands, or it is removed.
    const unproofed = all.filter((d) => d && d.status === "active" && d.rule !== undefined && !Object.prototype.hasOwnProperty.call(proofs.file.proofs, d.id));
    if (unproofed.length > 0) io.out(T.unproofedCount(unproofed.length));
    for (const d of unproofed.slice(0, 50)) {
      try {
        if (!isRuleShape(d.rule) || typeof d.decision !== "string" || !showable(d.decision) || cleanLine(d.rule.line) !== d.rule.line) {
          io.out(T.unproofedInvalid(cleanLine(String(d.entity_id ?? "")), (typeof d.decision === "string" ? cleanLine(d.decision).slice(0, RULE_LINE_MAX) : "")));
          if (no(await io.ask(T.askInvalid))) { await commitRule(a, store, d.id, () => ({ rule: null, proof: null })); io.out(T.removed); }
          continue;
        }
        if (d.rule.scope === "everywhere" && d.private === true) {
          io.out(T.unproofedInvalid(cleanLine(String(d.entity_id ?? "")), (typeof d.decision === "string" ? cleanLine(d.decision).slice(0, RULE_LINE_MAX) : "")));
          if (no(await io.ask(T.askInvalid))) { await commitRule(a, store, d.id, () => ({ rule: null, proof: null })); io.out(T.removed); }
          continue;
        }
        const rule = d.rule;
        io.out(T.headUnproofed);
        show(io, [["project", d.entity_id], ["scope", rule.scope], ["rule line", rule.line], ["decision", d.decision], ["why (written when it was logged)", d.why],
          ...(d.private === true ? [["private", "yes (stays on this computer)"] as [string, unknown]] : [])]);
        const override = !!(overrideHit(rule.line) || overrideHit(d.decision));
        if (override) io.out(T.override);
        const ans = await io.ask(T.askUnproofed);
        const seen = { entity: d.entity_id, priv: d.private === true, hash: textHash(d.decision), line: rule.line, scope: rule.scope as RuleScope };
        if (no(ans)) {
          await commitRule(a, store, d.id, () => ({ rule: null, proof: null }));
          io.out(T.removed);
        } else if (yes(ans)) {
          const ok = await commitRule(a, store, d.id, (cur) => {
            if (cur.status !== "active" || !isRuleShape(cur.rule) || cur.entity_id !== seen.entity || textHash(cur.decision) !== seen.hash
              || cur.rule.line !== seen.line || cur.rule.scope !== seen.scope
              || (cur.private === true) !== seen.priv || (cur.rule.scope === "everywhere" && cur.private === true)) return null;
            const proof = cliProof(cur, seen.line, seen.scope, "rp-unproofed0000", now(), override);
            return { rule: cur.rule, proof, keepRule: true };
          });
          io.out(ok ? T.confirmed : T.stale(rule.line));
        } else io.out(T.later);
      } catch {
        io.out(T.itemFailed(ruleLabel(d)));
      }
    }
  }
  return 0;
}

/** True when the proof the user just gave matches the stored rule (used by tests). */
export function provenNow(store: string, d: Decision): boolean {
  const p = readProofs(store);
  return p.ok && ruleProven(d, p.file);
}

// ── One-time scan: marking the user's existing rules (stages only) ──

const OPENS_AS_RULE = /^\s*(?:standing rule|standing policy|always|never|before any|from now on)\b/i;

/** The first sentence, cut at a word boundary to 160 characters. */
export function firstSentence(text: string): string {
  const one = cleanLine(text);
  const m = /^(.+?[.!?])(?:\s|$)/.exec(one);
  let s = (m ? m[1] : one).trim();
  if (s.length > RULE_LINE_MAX) {
    s = s.slice(0, RULE_LINE_MAX);
    const sp = s.lastIndexOf(" ");
    if (sp > 40) s = s.slice(0, sp);
  }
  return s;
}

function citedIds(home: string | undefined): Set<string> {
  const out = new Set<string>();
  if (!home) return out;
  const files: string[] = [join(home, ".claude", "CLAUDE.md")];
  try {
    for (const p of readdirSync(join(home, ".claude", "projects")).slice(0, 500)) {
      try { for (const f of readdirSync(join(home, ".claude", "projects", p, "memory")).slice(0, 500)) if (f.endsWith(".md")) files.push(join(home, ".claude", "projects", p, "memory", f)); } catch { /* none */ }
    }
  } catch { /* none */ }
  for (const f of files.slice(0, 5000)) {
    try { for (const m of readFileSync(f, "utf8").slice(0, 200_000).matchAll(/\bdec-[a-z0-9]+-[a-z0-9]+\b/g)) out.add(m[0]); } catch { /* unreadable */ }
  }
  return out;
}

export async function proposeFromScan(a: LocalJsonAdapter, store: string, io: Pick<RulesIo, "home">, now: Date): Promise<number> {
  const cited = citedIds(io.home);
  const all = await a.getDecisions();
  const waiting = new Set(readProposals(store).map((p) => p.decision_id));
  const cands = all.filter((d) => d.status === "active" && !d.rule && !waiting.has(d.id) && DEC_ID_RE.test(d.id)
    && typeof d.decision === "string" && (OPENS_AS_RULE.test(d.decision) || cited.has(d.id)));
  let n = 0;
  await withFileLock("decisions", async () => {
    for (const d of cands) {
      const line = firstSentence(d.decision);
      if (!line) continue;
      try {
        addProposal(store, { decision_id: d.id, scope: "project", line, by: "scan", decision_sha256: textHash(d.decision) }, d.decision, now);
        n++;
      } catch (err) {
        if (err instanceof ProposalsFullError) break;
        throw err;
      }
    }
  });
  return n;
}

export type { RuleProposal };
