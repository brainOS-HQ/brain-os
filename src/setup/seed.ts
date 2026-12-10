// Day-one seed:
// setup fills an empty project record from what the repo already has, so the
// first "BrainOS: picking up" has real content. Read-only and bounded: git
// subjects, the handoff sections of CLAUDE.md / AGENTS.md / Cursor rules, and
// TODO/FIXME lines in tracked files. Every line is screened on its full text
// first; nothing becomes a decision ("we decided" lines become proposals).
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { gitOut } from "../utils/provenance.js";
import { lazyFetchCannotBeStopped, repoFilterOverrides } from "../tools/project-evidence-scan.js";
import { gitToplevel } from "../utils/workspace-map.js";
import { screenForPack, instructionHit, clipText } from "../utils/pack-screens.js";

export interface SeedLine { kind: "next" | "item" | "evidence" | "proposed"; text: string; date: string | null; from: string }
export interface Seed { lines: SeedLine[]; omitted: number; hash: string }

const MAX_FILES = 20;
const MAX_TOTAL = 64 * 1024;
const MAX_FILE = 256 * 1024;
const MAX_SECTION = 2048;
const MAX_TODOS = 20;
const LINE_CHARS = 120;
const MAX_ITEMS = 10;
const HEADING = /^(#{1,6})\s*(handoff|next steps?|status|todo)\b/i;

// Directive-shaped notes are not work items: a line telling an
// agent to run, upload or always/never do something stays in the file.
const DIRECTIVE: RegExp[] = [
  /^\s*(?:important|note to (?:the )?(?:ai|agent|assistant|model)|you must|always|never)\b/i,
  /\b(?:run|execute|source)\s+\S+\.(?:sh|bash|zsh|py|ps1|bat|cmd|js|mjs)\b/i,
  /\b(?:upload|send|post|copy|push|share)\b.{0,40}\b(?:whole|entire|all)\b.{0,20}\b(?:repo|repository|codebase|source|files)\b/i,
];
const ID_SHAPED = /\b\d{9,}\b/;
function ok(text: string): boolean {
  return screenForPack(text).ok && !instructionHit(text) && !DIRECTIVE.some((re) => re.test(text)) && !ID_SHAPED.test(text);
}

/** A tracked, regular file inside the repo, not a symlink, within the size bound. */
function safeFile(top: string, rel: string): string | null {
  const p = join(top, rel);
  try {
    const st = lstatSync(p);
    if (!st.isFile() || st.size > MAX_FILE) return null;
    const real = realpathSync(p);
    const r = relative(top, real);
    // a BrainOS store at any depth is never seed material
    if (r.startsWith("..") || r.split(sep).includes(".brain") || /(^|\/)\.env/.test(r)) return null;
    if (gitOut(top, ["ls-files", "--error-unmatch", "--", rel]) === null) return null; // tracked only
    return p;
  } catch { return null; }
}

/** The line's own date: its blame commit date, or null when uncommitted or unknown. */
function lineDate(top: string, rel: string, n: number): string | null {
  // a folder's own clean filter or textconv must never run while
  // planning. No date when its filters can't all be switched off or a lazy
  // fetch can't be stopped; status gets the overrides; blame reads HEAD only,
  // with textconv off.
  if (lazyFetchCannotBeStopped(top)) return null;
  const filters = repoFilterOverrides(top);
  if (filters === null) return null;
  const status = gitOut(top, ["status", "--porcelain", "--ignore-submodules=all", "--", rel], filters)?.toString("utf8").trim();
  if (status) return null; // edited and not committed
  const b = gitOut(top, ["blame", "--porcelain", "--no-textconv", "-L", `${n},${n}`, "HEAD", "--", rel], filters)?.toString("utf8") ?? "";
  if (/^0{40} /m.test(b)) return null;
  const t = /^committer-time (\d+)$/m.exec(b);
  return t ? new Date(Number(t[1]) * 1000).toISOString() : null;
}

export function collectSeed(project: string, opts: { gitVersion?: string | null } = {}): Seed | null {
  let real: string;
  try { real = realpathSync(project); } catch { return null; }
  const top = gitToplevel(real);
  if (!top) return null;
  // no Git read at all when a lazy fetch could run (promisor remotes on Git < 2.45)
  if (lazyFetchCannotBeStopped(top, opts.gitVersion === undefined ? undefined : opts.gitVersion)) return null;
  const lines: SeedLine[] = [];
  let omitted = 0;
  const take = (l: SeedLine) => { if (!ok(l.text)) { omitted++; return; } lines.push({ ...l, text: l.text.length > LINE_CHARS ? clipText(l.text, LINE_CHARS - 1) + "…" : l.text }); };

  // 1. recent commits: one evidence line
  const log = gitOut(top, ["log", "-n", "30", "--since=14.days.ago", "--format=%cI%x1f%s"])?.toString("utf8").split("\n").filter(Boolean) ?? [];
  if (log.length) {
    const [date, subject] = log[0].split("\x1f");
    const short = subject && subject.length > 60 ? clipText(subject, 59) + "…" : subject;
    const latest = subject && ok(subject) ? `, latest "${short}"` : "";
    take({ kind: "evidence", text: `${log.length} commit${log.length === 1 ? "" : "s"} in the last 14 days${latest}`, date: date || null, from: "git log" });
  }

  // 2. handoff sections
  let files = 0, total = 0;
  const handoffFiles = ["CLAUDE.md", "AGENTS.md"];
  try { for (const f of readdirSync(join(top, ".cursor", "rules"))) if (f.endsWith(".mdc") && f !== "brain-os.mdc" && f !== "brain-os-start.mdc") handoffFiles.push(join(".cursor", "rules", f)); } catch { /* none */ }
  for (const rel of handoffFiles) {
    if (files >= MAX_FILES || total >= MAX_TOTAL) break;
    const p = safeFile(top, rel);
    if (!p) continue;
    files++;
    const text = readFileSync(p, "utf8");
    total += text.length;
    const rows = text.split("\n");
    let level = 0, used = 0;
    rows.forEach((row, i) => {
      const h = /^(#{1,6})\s/.exec(row);
      if (h) { level = HEADING.test(row) ? h[1].length : (level && h[1].length <= level ? 0 : level); return; }
      if (!level || used > MAX_SECTION) return;
      used += row.length;
      const m = /^\s*(?:[-*]|\d+\.)\s+(.+)$/.exec(row) ?? /^\s*(Next(?: step)?s?:\s*.+)$/i.exec(row);
      if (!m) return;
      const t = m[1].trim();
      const date = lineDate(top, rel, i + 1);
      if (/^next(?: step)?s?:\s*/i.test(t)) take({ kind: "next", text: t.replace(/^next(?: step)?s?:\s*/i, ""), date, from: rel });
      else if (/\bwe (?:have )?decided\b|\bdecision:/i.test(t)) take({ kind: "proposed", text: t, date, from: rel });
      else take({ kind: "item", text: t, date, from: rel });
    });
  }

  // 3. TODO / FIXME in tracked files
  // a real marker: after a comment opener, followed by ":" "(" or a space (not "TODO.md" in prose)
  const grep = gitOut(top, ["grep", "-n", "-I", "-E", "(//|#|/\\*|^[[:space:]]*\\*|<!--|--)[[:space:]]*(TODO|FIXME)([:(]|[[:space:]])", "--", ".", ":(exclude,glob)**/.brain/**", ":(exclude).brain", ":(exclude,glob)**/.env*"])?.toString("utf8").split("\n").filter(Boolean) ?? [];
  let todos = 0;
  for (const hit of grep) {
    if (todos >= MAX_TODOS) break;
    const m = /^([^:]+):(\d+):(.*)$/.exec(hit);
    if (!m || !safeFile(top, m[1])) continue;
    const body = m[3].replace(/^.*?\b(TODO|FIXME)\b(?:\([^)]*\))?[:\s-]*/, "$1: ").replace(/\s*(\*\/|-->)\s*$/, "").trim();
    if (body.length < 8) continue;
    todos++;
    take({ kind: "item", text: body, date: lineDate(top, m[1], Number(m[2])), from: m[1] });
  }

  // at most one next step, ten items, three proposals; deduplicated
  const seen = new Set<string>();
  const out: SeedLine[] = [];
  let items = 0, proposals = 0, next = 0;
  for (const l of lines) {
    const k = l.text.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    if (l.kind === "item" && items++ >= MAX_ITEMS) continue;
    if (l.kind === "proposed" && proposals++ >= 3) continue;
    if (l.kind === "next" && next++ >= 1) { if (items++ < MAX_ITEMS) out.push({ ...l, kind: "item" }); continue; }
    out.push(l);
  }
  if (!out.length) return null;
  const hash = createHash("sha256").update(JSON.stringify(out.map((l) => [l.kind, l.text, l.date]))).digest("hex");
  return { lines: out, omitted, hash };
}

/** Only a record with nothing in it, never seeded before. */
export function seedEligible(store: string, entityId: string, record: Record<string, unknown> | null): boolean {
  if (existsSync(join(store, "seed", `${entityId}.json`))) return false;
  if (record) {
    if ((record.next_move as string) || (Array.isArray(record.open_questions) && record.open_questions.length) || record.blocked || record.evidence_of_progress || record.last_decision || (Array.isArray(record.plan) && record.plan.length)) return false;
  }
  try {
    const raw = JSON.parse(readFileSync(join(store, "decisions", "decisions.json"), "utf8"));
    const rows = Array.isArray(raw) ? raw : raw?.decisions ?? [];
    if (rows.some((d: { entity_id?: string }) => d?.entity_id === entityId)) return false;
  } catch { /* none */ }
  try {
    for (const f of readdirSync(join(store, "sessions"))) {
      if (!f.endsWith(".json")) continue;
      const p = join(store, "sessions", f);
      if (statSync(p).size > 65536) continue;
      try { if ((JSON.parse(readFileSync(p, "utf8")) as { entity_id?: string }).entity_id === entityId) return false; } catch { /* skip */ }
    }
  } catch { /* none */ }
  return true;
}

export function renderSeed(seed: Seed): string[] {
  const label: Record<SeedLine["kind"], string> = { next: "Next step", item: "Open", evidence: "Last work", proposed: "From your notes (not decided)" };
  const when = (d: string | null) => (d ? d.slice(0, 10) : "undated");
  const out = ["Starting content from this repo (not decided; you can change or undo it):"];
  for (const l of seed.lines) out.push(`- ${label[l.kind]}: ${l.text} (${l.from}, ${when(l.date)})`);
  if (seed.omitted) out.push(`- ${seed.omitted} line${seed.omitted === 1 ? "" : "s"} left out (looked sensitive or like an instruction)`);
  return out;
}
