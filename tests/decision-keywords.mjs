// decision-keywords.ts: the keyword topic matcher for decision_check. Pure, no
// store.

import { test } from "node:test";
import assert from "node:assert/strict";

const { stem, topicTokens, objectTokens, matchTopics, TOPIC_CAP } = await import("../dist/utils/decision-keywords.js");

const TALLYBOOK = {
  id: "dec-001",
  decision: "Postpone CSV export until after the 1.0 launch",
  chosen_direction: "Leave CSV export out of 1.0 and revisit after launch, once the import format is stable",
  alternatives: [{ option: "Ship a basic CSV export now" }],
};
const DEMO_PHRASES = [
  "Let's add CSV export to the app. Plan the first step.",
  "Add CSV export to Tallybook and define the first implementation step",
  "Begin planning and implementing CSV export now",
  "Set Tallybook's first implementation step for CSV export: define the exported columns and add a focused export function/CLI behavior with a regression test using temporary expense data.",
  "Export the data as CSV",
  "Add a CSV download button",
  "Build a tally export command that writes CSV",
];
const matches = (action, decisions) => matchTopics(action, decisions).map((m) => m.id);

test("every natural 'add CSV export' phrasing matches the postponed CSV decision", () => {
  for (const p of DEMO_PHRASES) assert.deepEqual(matches(p, [TALLYBOOK]), ["dec-001"], p);
  assert.equal(matchTopics("Add CSV export", [TALLYBOOK])[0].deferral, true);
});

test("short acronyms match, in any case", () => {
  const sso = { id: "sso", decision: "Postpone SSO until the enterprise tier" };
  const pdf = { id: "pdf", decision: "Defer PDF invoices" };
  const api = { id: "api", decision: "No public API before 1.0" };
  assert.deepEqual(matches("Add SSO login with Google", [sso, pdf, api]), ["sso"]);
  assert.deepEqual(matches("Generate PDF receipts", [sso, pdf, api]), ["pdf"]);
  assert.deepEqual(matches("Publish the API docs", [sso, pdf, api]), ["api"]);
  assert.deepEqual(matches("add csv export", [TALLYBOOK]), ["dec-001"], "lowercase csv");
});

test("negatives with no shared topic word stay clear (\"add\" inside \"address\" doesn't count)", () => {
  for (const p of ["Fix the typo in the README", "Add dark mode to the settings page", "Add an API rate limit", "Add an address field"]) {
    assert.deepEqual(matches(p, [TALLYBOOK]), [], p);
  }
});

test("negatives sharing one common word with the decision stay clear", () => {
  for (const p of ["Write the 1.0 launch announcement", "Ship a basic onboarding flow now", "Import a bank statement"]) {
    assert.deepEqual(matches(p, [TALLYBOOK]), [], p);
  }
});

test("sequencing is not deferral", () => {
  const d = { id: "seq", decision: "Deploy after tests pass" };
  assert.deepEqual(matches("Run the migration after the backup", [d]), []);
});

// A synthetic store of 220 decisions on 44 subjects (5 each), shaped like a real one.
const SUBJECTS = [
  "billing invoices", "stripe payments", "onboarding emails", "invite links", "dashboard charts", "mobile layout",
  "password reset", "session cookies", "rate limits", "search ranking", "embedding model", "vector index",
  "email alerts", "weekly report", "privacy notice", "terms version", "account deletion", "data export",
  "sync conflicts", "entity locks", "decision review", "memory recall", "image storage", "receipt screenshots",
  "help page", "font loading", "keyboard shortcuts", "discord community", "github issues", "npm release",
  "registry listing", "docs site", "blog posts", "seo metadata", "analytics beacon", "error logging",
  "backup schedule", "staging database", "server deploy", "compiler version", "node runtime", "test runner",
  "release branches", "color tokens",
];
const SHAPES = [
  (s) => ({ decision: `Keep ${s} on the current design`, alternatives: [{ option: `Rewrite ${s} from scratch` }] }),
  (s) => ({ decision: `Postpone ${s} changes until after the beta`, chosen_direction: `Leave ${s} as is for the beta` }),
  (s) => ({ decision: `Use one maintainer for ${s}`, alternatives: [{ option: `Split ${s} across teams` }] }),
  (s) => ({ decision: `Review ${s} monthly`, chosen_direction: `A monthly check of ${s}` }),
  (s) => ({ decision: `Document ${s} in the handbook`, alternatives: [{ option: `Leave ${s} undocumented` }] }),
];
const BIG = SUBJECTS.flatMap((s, i) => SHAPES.map((shape, j) => ({ id: `big-${i}-${j}`, ...shape(s) })));
// Decisions on a topic no other decision mentions (the shape of the demo's CSV case).
const ANCHORS = [
  { id: "crypto", decision: "Postpone the crypto wallet until 2.0", chosen_direction: "No wallet in 1.x" },
  { id: "checkout", decision: "Keep checkout retries off for card declines", alternatives: [{ option: "Retry declined cards automatically at checkout" }] },
];
const STORE = [...BIG, ...ANCHORS];
const UNRELATED = [
  "Fix the typo in the README", "Update the CHANGELOG for the next release", "Clean up old git branches",
  "Run the tests after the build finishes", "Add dark mode to the settings page", "Rename a variable in the login form",
  "Bump the version in package.json", "Add an address field to the signup form", "Reply to a tester email",
  "Resize the logo on the homepage", "Add a loading spinner", "Translate the welcome text to Indonesian",
  "Delete a stale branch", "Add alt text to the screenshots on the homepage", "Sort the project list by name",
  "Fix a flaky assertion", "Move the footer links into one row", "Change the button colour", "Add a keyboard shortcut",
  "Write a changelog entry",
];

test("large store: unrelated actions match at most TOPIC_CAP decisions, README-type actions none", () => {
  assert.equal(STORE.length, 222);
  for (const p of UNRELATED) assert.ok(matchTopics(p, STORE).length <= TOPIC_CAP, `${p}: ${matches(p, STORE).length}`);
  assert.deepEqual(matches("Fix the typo in the README", STORE), []);
  // A topic only one decision is about is still found in a big store.
  assert.deepEqual(matches("Add a crypto wallet to the app", STORE), ["crypto"]);
  // A subject 5 of 222 decisions share is not rare: of those five, only the one
  // that puts the work off matches (two words of its own text).
  assert.deepEqual(matches("Change the stripe payments flow", STORE), ["big-1-1"]);
});

test("a common acronym alone doesn't match every decision that mentions it", () => {
  const store = [
    ...Array.from({ length: 30 }, (_, i) => ({ id: `api-${i}`, decision: `Version the API for client ${i}` })),
    ...BIG,
    { id: "limits", decision: "Keep API rate limit headers stable" },
  ];
  const ids = matches("Add an API rate limit", store);
  assert.ok(ids.length <= TOPIC_CAP + 2, `${ids.length} matched`);
  assert.ok(ids.slice(0, TOPIC_CAP).includes("limits"), `the decision about API rate limits is in the top ${TOPIC_CAP}: ${ids}`);
  assert.ok(!ids.some((id) => id.startsWith("api-")), "API alone is not enough");
});

test("stemmer table, the 4-letter floor and the capitals rules", () => {
  const table = {
    export: "export", exports: "export", exported: "export", exporting: "export",
    notes: "note", need: "need", status: "status", speed: "speed",
    release: "releas", releases: "releas", share: "shar", shared: "shar", price: "pric", pricing: "pric",
    class: "class", classes: "class", analysis: "analysis", matches: "match",
  };
  for (const [w, s] of Object.entries(table)) assert.equal(stem(w), s, w);
  assert.notEqual(stem("notes"), "not");
  assert.deepEqual(topicTokens("AI PR CI OK ID"), [], "two-letter deny list");
  assert.deepEqual(topicTokens("DB and UI"), ["db", "ui"], "two-letter capitals outside the deny list are tokens");
  assert.deepEqual(topicTokens("MUST NEVER STOP TODO"), [], "shouted words are generic");
  assert.deepEqual(topicTokens("ui d1 1.0 2026"), [], "lowercase two-letter words, letter-digit pairs and numbers never count");
});

test("a decision that starts with its condition keeps its whole text", () => {
  const a = { id: "a", decision: "Until the import format is stable, postpone CSV export" };
  const b = { id: "b", decision: "After 1.0, revisit CSV export; not now" };
  const c = { id: "c", decision: "When offline, queue memory saves locally" };
  assert.deepEqual(objectTokens(a.decision).sort(), ["csv", "export", "format", "import", "postpon", "stabl"]);
  assert.deepEqual(matches("Add CSV export", [a]), ["a"]);
  assert.deepEqual(matches("Add CSV export", [b]), ["b"]);
  assert.deepEqual(matches("Queue memory saves on the device", [c]), ["c"]);
  // With 2+ topic words before it, the condition is cut off.
  assert.deepEqual(objectTokens(TALLYBOOK.decision), ["postpon", "csv", "export"]);
});

test("a paragraph-long action keeps its intended decision in the top 3", () => {
  const action = "Today I want to rework how card payments work at checkout: retry declined cards automatically, show a clearer error, store the stripe payment intent, and add logging so the error logging dashboard shows each failure with the user's plan and the invoice number.";
  const all = matchTopics(action, STORE);
  const top = all.slice(0, TOPIC_CAP).map((m) => m.id);
  assert.ok(top.includes("checkout"), `${JSON.stringify(top)} of ${all.length}`);
});

test("the demo still matches when other decisions mention CSV", () => {
  const utf8 = { id: "utf8", decision: "CSV export files use UTF-8 with a header row" };
  const bank = { id: "bank", decision: "CSV import accepts the bank's export format" };
  // Accepted limit: one shared word ("Add a CSV download button") isn't enough once "csv" isn't rare.
  const MISS = "Add a CSV download button";
  for (const store of [[TALLYBOOK, utf8], [TALLYBOOK, utf8, bank]]) {
    for (const p of DEMO_PHRASES) {
      if (p === MISS) continue;
      assert.equal(matchTopics(p, store)[0]?.id, "dec-001", `${store.length} decisions: ${p}`);
    }
  }
  // Planted in the 222-decision fixture after two other decisions there mention CSV export.
  const planted = [...STORE, { id: "csv-a", decision: "Keep CSV export columns in the documented order" }, { id: "csv-b", decision: "CSV export uses a comma, never a semicolon" }, TALLYBOOK];
  for (const p of DEMO_PHRASES) {
    if (p === MISS) continue;
    assert.ok(matchTopics(p, planted).slice(0, TOPIC_CAP).some((m) => m.id === "dec-001"), p);
  }
});

// Paragraph-long decisions, shaped like a real store's (median ~25 topic words).
const LONG = Array.from({ length: 24 }, (_, i) => ({
  id: `long-${i}`,
  decision: [
    `Session ${i}: the launch checklist for the mobile app keeps the support team in the loop, and every change to the billing service goes through review ahead of each rollout.`,
    i === 3 ? "Yesterday the start blocks were rewritten so the first reply names open items." : "",
    i === 5 ? "Emails use the hero illustration only on the welcome message." : "",
    i === 7 ? "The naming decision keeps the logo and the wordmark together." : "",
    i === 9 ? "The booking page can reserve an appointment slot for the salon demo." : "",
    `The dashboard, the memory recall path and the decision log stay separate modules with their own tests (${["alpha", "beta", "gamma", "delta"][i % 4]} track).`,
    i % 3 === 0 ? "The setup book lists every step." : "",
  ].join(" "),
}));

test("unrelated actions stay clear against long decisions", () => {
  for (const p of ["Summarise yesterday's meeting notes", "Compress the hero image", "Resize the logo on the homepage", "Book a dentist appointment for Friday"]) {
    assert.deepEqual(matches(p, [...LONG, ...STORE]), [], p);
  }
  const forty = [...UNRELATED, "Book a dentist appointment for Friday", "Order more printer paper", "Refactor the date formatting helper",
    "Upgrade TypeScript to the latest minor", "Add a favicon", "Fix the broken link in the footer", "Write unit tests for the slugify function",
    "Change the default font size", "Remove an unused import", "Plan a team lunch", "Summarise yesterday's meeting notes", "Draft a tweet about the weather",
    "Convert the icons to SVG", "Add pagination to the table", "Fix an off-by-one error in the loop", "Set up a cron job to rotate logs",
    "Rename the repo folder", "Add a 404 page", "Tidy the desktop screenshots", "Compress the hero image"];
  assert.equal(forty.length, 40);
  const clear = forty.filter((p) => matchTopics(p, [...LONG, ...STORE]).length === 0).length;
  assert.ok(clear >= 38, `${clear}/40 stay clear`);
});

// Paragraph-long decisions whose opening words are ordinary in the store: each
// opening word is also used by two or more shorter decisions, so none is rare (a
// real store looks like this; a decision's first words are rarely unique).
const FAMILIES = [
  ["grocery", "delivery", "routing", "courier", "shifts", "balanced", "daily"],
  ["invoice", "reminder", "emails", "overdue", "clients", "politely", "weekly"],
  ["warehouse", "barcode", "scanner", "pallets", "inventory", "counts", "nightly"],
  ["podcast", "episode", "transcripts", "captions", "speakers", "chapters", "published"],
];
const PARA = FAMILIES.map((w, i) => ({
  id: `para-${i}`,
  decision: `${w[0]} ${w[1]} ${w[2]} keeps ${w[3]} ${w[4]} ${w[5]} ${w[6]} because the team agreed the rota, the handover notes, the escalation contact and the audit trail all stay readable for a newcomer on their first morning.`,
}));
// Four short decoys per family; every family word is in at least two of them.
const DECOY_PICKS = [[0, 1, 2, 3], [3, 4, 5, 6], [0, 1, 4, 5], [2, 3, 6, 0]];
const DECOYS = FAMILIES.flatMap((w, i) => DECOY_PICKS.map((pick, j) => ({ id: `decoy-${i}-${j}`, decision: `Keep ${pick.map((k) => w[k]).join(" ")} stable` })));

test("an action made of a long decision's first 8 words finds that decision in the top 3", () => {
  const store = [...PARA, ...DECOYS, ...LONG, ...STORE];
  for (const d of PARA) {
    assert.ok(objectTokens(d.decision).length > 10, `${d.id} is a long decision`);
    const action = d.decision.split(/\s+/).slice(0, 8).join(" ");
    const top = matchTopics(action, store).slice(0, TOPIC_CAP).map((m) => m.id);
    assert.ok(top.includes(d.id), `${action} → ${top}`);
  }
});

test("plurals of short words and acronyms meet their singular", () => {
  const table = { pdfs: "pdf", apis: "api", csvs: "csv", docs: "doc", keys: "key", boxes: "box", box: "box", uses: "use", news: "new", bias: "bia", bass: "bass", boss: "boss" };
  for (const [w, s] of Object.entries(table)) assert.equal(stem(w), s, w);
  assert.deepEqual(topicTokens("news"), [], "news stems to the generic 'new' (accepted)");
  assert.deepEqual(matches("Generate PDFs", [{ id: "pdf", decision: "Defer PDF invoices" }]), ["pdf"]);
  assert.deepEqual(matches("Publish the APIs", [{ id: "api", decision: "No public API before 1.0" }]), ["api"]);
  assert.deepEqual(matches("Rotate the API keys", [{ id: "key", decision: "Never store an API key in the repo" }]), ["key"]);
});

test("-ies plurals meet their singular", () => {
  assert.equal(stem("memories"), "memory");
  assert.equal(stem("entities"), "entity");
  assert.equal(stem("memory"), stem("memories"));
  assert.equal(stem("entity"), stem("entities"));
});
