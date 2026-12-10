// Key-free decision lookup: matching, resolution and scope wiring.
import { test } from "node:test";
import assert from "node:assert/strict";

delete process.env.BRAIN_EMBEDDINGS;
delete process.env.OPENAI_API_KEY;

const { findDecisions, parseQuery, RETRIEVAL_LABEL, MAX_TERMS } = await import("../dist/utils/decision-search.js");
const { checkDecision } = await import("../dist/tools/decision-check.js");
const { recallByMeaning, NO_KEY_HINT } = await import("../dist/tools/semantic-recall.js");

const d = (id, entity, text, extra = {}) => ({
  id, entity_id: entity, date: "2026-10-01", type: "architecture", decision: text, why: "", review_date: "2027-01-01",
  status: "active", superseded_by: null, ...extra,
});

function ctxWith(rows, extra = {}) {
  const calls = [];
  return {
    calls,
    ctx: {
      ...extra,
      storage: {
        async getDecisions(entityId) {
          calls.push(entityId);
          return entityId ? rows.filter((r) => r.entity_id === entityId) : rows.slice();
        },
        async appendAudit() {},
      },
    },
  };
}

const LATE = [
  d("dec-d4", "tide", "Late fee is 2% of the open amount per month.", { status: "superseded", superseded_by: "dec-d11", date: "2026-09-10" }),
  d("dec-d2", "tide", "Late fee charged weekly as a flat amount.", { status: "superseded", superseded_by: "dec-d11", date: "2026-08-01" }),
  d("dec-d11", "tide", "Flat fee of 15.00 once when an invoice is 14 days overdue.", { date: "2026-10-28" }),
  d("dec-x", "tide", "Invoices are numbered per year.", { date: "2026-10-30" }),
  d("dec-k", "kestrel", "Late fee for memberships is waived in the first month.", { date: "2026-11-01" }),
];

// ── matching and resolution ──────────────────────────────────────────────────

test("B: 'late fee' finds the current decision through a superseded hit", async () => {
  const { ctx } = ctxWith(LATE);
  const r = await findDecisions("tide", "what is the late fee", {}, ctx);
  assert.equal(r.hits.length, 1);
  assert.equal(r.hits[0].id, "dec-d11");
  assert.deepEqual(r.hits[0].replaces, ["dec-d2", "dec-d4"], "two old hits converge on one replacement");
  assert.equal(r.retrieval, RETRIEVAL_LABEL);
});

test("B: exact id of a superseded decision resolves to its replacement, first", async () => {
  const { ctx } = ctxWith(LATE);
  const r = await findDecisions("tide", "check dec-d4 invoices numbered year", {}, ctx);
  assert.equal(r.hits[0].id, "dec-d11", "exact evidence carried through replacement ranks first");
  assert.ok(r.hits.some((h) => h.id === "dec-x"));
});

test("B: chain ending archived, dangling pointer, other-project pointer, cycle, > 5 hops → nothing", async () => {
  const rows = [
    d("dec-a1", "p", "alpha bravo one", { status: "superseded", superseded_by: "dec-a2" }),
    d("dec-a2", "p", "x", { status: "archived" }),
    d("dec-b1", "p", "alpha bravo two", { status: "superseded", superseded_by: "dec-missing" }),
    d("dec-c1", "p", "alpha bravo three", { status: "superseded", superseded_by: "dec-other" }),
    d("dec-other", "q", "other project", {}),
    d("dec-y1", "p", "alpha bravo four", { status: "superseded", superseded_by: "dec-y2" }),
    d("dec-y2", "p", "y", { status: "superseded", superseded_by: "dec-y1" }),
  ];
  for (let i = 1; i <= 6; i++) rows.push(d(`dec-h${i}`, "p", i === 1 ? "alpha bravo five" : "h", { status: "superseded", superseded_by: `dec-h${i + 1}` }));
  rows.push(d("dec-h7", "p", "end", {}));
  const { ctx } = ctxWith(rows);
  const r = await findDecisions("p", "alpha bravo", {}, ctx);
  assert.deepEqual(r.hits, []);
});

test("B: archived decisions are never returned", async () => {
  const { ctx } = ctxWith([d("dec-z", "p", "alpha bravo", { status: "archived" })]);
  assert.deepEqual((await findDecisions("p", "alpha bravo", {}, ctx)).hits, []);
});

test("B: equal score and date → id order; one term is not a hit", async () => {
  const { ctx } = ctxWith([d("dec-b", "p", "alpha bravo"), d("dec-a", "p", "alpha bravo"), d("dec-c", "p", "alpha only")]);
  const r = await findDecisions("p", "alpha bravo", {}, ctx);
  assert.deepEqual(r.hits.map((h) => h.id), ["dec-a", "dec-b"]);
});

test("B: stopword-only query reads nothing; 40-term query is bounded, not an error", async () => {
  const { ctx, calls } = ctxWith(LATE);
  assert.deepEqual((await findDecisions("tide", "what is the and of", {}, ctx)).hits, []);
  assert.equal(calls.length, 0);
  const many = Array.from({ length: 40 }, (_, i) => `word${i}`).join(" ");
  const p = parseQuery(many);
  assert.equal(p.terms.length, MAX_TERMS);
  assert.equal(p.capped, true);
  const big = parseQuery("late ".repeat(2000));
  assert.equal(big.capped, true);
});

// ── scope wiring ───────────────────────────────────────────────────────────

test("A: findDecisions without a project reads nothing", async () => {
  const { ctx, calls } = ctxWith(LATE);
  assert.deepEqual((await findDecisions(undefined, "late fee", {}, ctx)).hits, []);
  assert.equal(calls.length, 0);
});

test("A: a project-A query never returns project B's better match", async () => {
  const { ctx } = ctxWith(LATE);
  const r = await findDecisions("tide", "late fee memberships waived first month", {}, ctx);
  assert.ok(r.hits.every((h) => h.entity_id === "tide"));
  assert.ok(!r.hits.some((h) => h.id === "dec-k"));
});

test("A: decision_check with entity_id and status clear adds related_active (≤ 3) and the label", async () => {
  const { ctx } = ctxWith(LATE);
  // No topic word shared with an active decision (so clear); the lookup reaches
  // dec-d11 through superseded dec-d4 ("open amount").
  const r = await checkDecision({ proposed_action: "implement late charges for the open amount", entity_id: "tide" }, ctx);
  assert.equal(r.status, "clear");
  assert.equal(r.related_active?.[0]?.id, "dec-d11");
  assert.ok(r.related_active.length <= 3);
  assert.equal(r.retrieval, RETRIEVAL_LABEL);
});

test("A: with the keyword fix 'implement the late fee' is a caution naming the current decision, so no related_active", async () => {
  const { ctx } = ctxWith(LATE);
  const r = await checkDecision({ proposed_action: "implement the late fee", entity_id: "tide" }, ctx);
  assert.equal(r.status, "caution");
  assert.ok(r.conflicts.some((c) => c.decision_id === "dec-d11" && /Shares topic words/.test(c.conflict_reason)));
  assert.equal(r.related_active, undefined);
});

test("A: decision_check without entity_id behaves as 0.11.2 (one unscoped read, no related_active)", async () => {
  const { ctx, calls } = ctxWith(LATE);
  const r = await checkDecision({ proposed_action: "implement the late fee" }, ctx);
  assert.equal(r.related_active, undefined);
  assert.deepEqual(calls, [undefined], "exactly the existing conflict-check read, nothing added");
});

test("A: decision_check on the early 'no active decisions' return, unknown project, connector source", async () => {
  const none = ctxWith([d("dec-o", "p", "alpha bravo", { status: "archived" })]);
  assert.equal((await checkDecision({ proposed_action: "alpha bravo", entity_id: "p" }, none.ctx)).related_active, undefined);
  const unknown = ctxWith(LATE);
  assert.equal((await checkDecision({ proposed_action: "late fee", entity_id: "nope" }, unknown.ctx)).related_active, undefined);
  const conn = ctxWith(LATE, { source: "chatgpt" });
  assert.equal((await checkDecision({ proposed_action: "implement the late fee", entity_id: "tide" }, conn.ctx)).related_active, undefined);
});

test("A: semantic_recall with no key and no entity_id: degraded, hint, no store read", async () => {
  const { ctx, calls } = ctxWith(LATE);
  const r = await recallByMeaning("late fee", undefined, 5, { ctx });
  assert.equal(r.error, "embeddings_not_configured");
  assert.equal(r.degraded, true);
  assert.equal(r.mode, undefined);
  assert.ok(r.message.includes(NO_KEY_HINT));
  assert.equal(calls.length, 0);
});

test("A: semantic_recall with no key and entity_id: keyword decisions for that project only", async () => {
  const { ctx, calls } = ctxWith(LATE);
  const r = await recallByMeaning("late fee", undefined, 5, { entityId: "tide", ctx });
  assert.equal(r.mode, "keyword");
  assert.equal(r.decisions[0].id, "dec-d11");
  assert.deepEqual(calls, ["tide"]);
  const other = await recallByMeaning("late fee", "entity", 5, { entityId: "tide", ctx });
  assert.equal(other.mode, undefined, "non-decision source_kind gets no keyword fallback");
});
