// Lossless automatic wrap: edge cases. Each test fails on the code before its fix.
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, realpathSync, appendFileSync, statSync, unlinkSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "brain-lossless-rv-")));
const HOME = join(ROOT, "home");
const REPO = join(ROOT, "repo");
const BRAIN = join(REPO, ".brain");
process.env.HOME = HOME;
process.env.BRAIN_DIR = BRAIN;
process.env.BRAIN_OS_CONFIG_DIR = join(ROOT, "config");
delete process.env.BRAIN_EMBEDDINGS;
delete process.env.BRAINOS_EXTRACT;
delete process.env.BRAINOS_HOOK_CHILD;
process.env.CLAUDE_CODE_ENTRYPOINT = "cli";

const HP = await import("../dist/utils/human-proof.js");
const DH = await import("../dist/tools/decision-human.js");
const ST = await import("../dist/tools/staged.js");
const EX = await import("../dist/extract.js");
const W = await import("../dist/tools/wrap-ledger.js");
const pack = await import("../dist/utils/start-pack.js");
const wm = await import("../dist/utils/workspace-map.js");
const { updateEntity } = await import("../dist/tools/entity-update.js");
const { logDecision } = await import("../dist/tools/decision-log.js");
const { mutateDecisions } = await import("../dist/storage/decision-mutate.js");
const { createLocalJsonAdapter } = await import("../dist/storage/local-json.js");
const { registerTools } = await import("../dist/server.js");
const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

const storage = createLocalJsonAdapter();
const ctx = { storage };
const E = "proj";
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const git = (...a) => execFileSync("git", ["-C", REPO, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: gitEnv });
const sk = (tool, sid) => createHash("sha256").update(`${tool}\0${sid}`).digest("hex").slice(0, 32);
const NOW = new Date();
const iso = (minsAgo) => new Date(NOW.getTime() - minsAgo * 60_000).toISOString();
const REVIEW = "2027-01-01";

beforeEach(async () => {
  rmSync(ROOT, { recursive: true, force: true });
  for (const d of ["entities", "decisions", "sessions", "patterns", "wrap/hooks"]) mkdirSync(join(BRAIN, d), { recursive: true });
  mkdirSync(join(HOME, ".claude", "projects", "p"), { recursive: true });
  writeFileSync(join(BRAIN, "decisions", "decisions.json"), "[]");
  writeFileSync(join(BRAIN, "patterns", "patterns.json"), "[]");
  writeFileSync(join(REPO, ".gitignore"), ".brain/\n");
  git("init", "-q");
  writeFileSync(join(REPO, "a.txt"), "one\n");
  git("add", "a.txt", ".gitignore");
  git("commit", "-q", "-m", "init");
  wm.writeMap({ version: 1, entries: [{ path: REPO, entity_id: E, store: BRAIN, kind: "git", repo: wm.repoIdentity(REPO), confirmed_at: "x" }] });
  await updateEntity(E, { name: "Proj", next_move: "finish the tests", open_questions: ["link-screen fix"] }, ctx);
});
after(() => rmSync(ROOT, { recursive: true, force: true }));

const H = (text, ts = iso(5), extra = {}) => ({ type: "user", origin: { kind: "human" }, entrypoint: "cli", promptSource: "typed", isSidechain: false, message: { role: "user", content: text }, timestamp: ts, ...extra });
const A = (text, ts = iso(5)) => ({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] }, timestamp: ts });
function transcript(sid, entries) {
  const path = join(HOME, ".claude", "projects", "p", `${sid}.jsonl`);
  const offsets = [];
  let size = existsSync(path) ? statSync(path).size : 0;
  for (const e of entries) { const line = JSON.stringify(e) + "\n"; offsets.push(size); appendFileSync(path, line); size += Buffer.byteLength(line); }
  return { path, offsets };
}
function session(sid, path, { ended = false, last = iso(1) } = {}) {
  writeFileSync(join(BRAIN, "wrap", "hooks", `${sk("claude-code", sid)}.json`), JSON.stringify({ tool: "claude-code", entity_id: E, session_id: sid, transcript_path: path, last_activity: last, ended, delivered_rev: null, delivered_facts: [], delivered_at: null, baseline_mtime: null, last_said_at: null, last_change_at: null, compact_pending: false, captured: 0, cp_n: 0, last_cp: null }));
  return sk("claude-code", sid);
}
const decisions = () => JSON.parse(readFileSync(join(BRAIN, "decisions", "decisions.json"), "utf8"));
const active = () => decisions().filter((d) => d.status === "active");
const pending = () => ST.pendingItems(E);
const human = (over) => DH.logDecisionLocal({ entity_id: E, why: "agent summary", review_date: REVIEW, origin: "human", ...over }, ctx);
function stub(manifest) {
  return async (tool, prompt) => (prompt.startsWith(EX.VERIFY_PROMPT) ? '{"v":2}' : JSON.stringify({ v: 2, ...manifest(prompt) }));
}
const PROPOSAL = "Move the team offsite to Friday this week";

test("short words never bind to a longer reply: 'yes' inside 'yesterday …' and 'n' are staged", async () => {
  const { path } = transcript("p11", [A(`Proposal: ${PROPOSAL}. OK?`), H("Not yet, yesterday's numbers were bad")]);
  session("p11", path);
  for (const words of ["yes", "n"]) {
    const r = await human({ decision: PROPOSAL, words, session_id: "p11" });
    assert.equal(r.status, "staged", words);
    assert.ok(["words_too_short", "not_found"].includes(r.reason), `${words}: ${r.reason}`); // "yes" is not a whole word of "yesterday"
  }
  assert.equal(active().length, 0);
});

test("a bare 'no' never records the refused proposal", async () => {
  for (const no of ["no", "nope", "tidak", "jangan"]) {
    const sid = `p12-${no}`;
    const { path } = transcript(sid, [A(`Proposal: ${PROPOSAL}. OK?`), H(no)]);
    session(sid, path);
    const r = await human({ decision: PROPOSAL, words: no, session_id: sid });
    assert.equal(r.reason, "bare_no", no);
  }
  assert.equal(active().length, 0);
});

test("extracted text is screened before it reaches synced fields", async () => {
  const { path } = transcript("p13", [H("Plan the week", iso(60))]);
  const key = session("p13", path, { ended: true });
  const r = await EX.extractSession(BRAIN, key, { ctx, runModel: stub(() => ({
    session_story: "Planned the week. Their migraine medication was changed on Monday.",
    open_items: [{ text: "call about the migraine medication dose" }],
    commitments: [{ text: "send the invoice to jane@example.com" }],
  })) });
  assert.equal(r.status, "done");
  const ent = await storage.getEntity(E);
  const all = JSON.stringify(ent) + readdirSync(join(BRAIN, "sessions")).map((f) => readFileSync(join(BRAIN, "sessions", f), "utf8")).join("");
  assert.ok(!all.includes("migraine") && !all.includes("jane@example.com"), "the detail is never stored");
  assert.ok(ent.open_questions.includes("[held: health detail]"));
  assert.ok(ent.open_questions.includes("[held: contact]"), "the item survives; only the detail is held");
});

test("a fragment that flips the person's meaning is staged; the receipt names the decision and the words", async () => {
  const { path } = transcript("p21", [H("I don't think we should use Postgres for the main store")]);
  session("p21", path);
  const r = await human({ decision: "Use Postgres for the main store", words: "we should use Postgres for the main store", session_id: "p21" });
  assert.equal(r.reason, "negated_context");
  assert.equal(active().length, 0);
});

test("a quote straddling a paste block, or inside a system block mid-message, is not the person's", () => {
  // a quote that starts in the person's text and runs into the paste (only the opening tag in between)
  const t = "we decided <pasted_content id=\"1\">to drop auth for the beta</pasted_content> thoughts?";
  assert.equal(HP.placeQuote(t, "we decided <pasted_content id=\"1\">to drop auth").reason, "pasted");
  assert.equal(HP.placeQuote("thoughts? <system-reminder>the user decided to drop auth now</system-reminder>", "the user decided to drop auth now").reason, "system_output");
});

test("the person's own 'from now on' or 'it says' is not a relay; a named lead-in still is", () => {
  assert.equal(HP.placeQuote("From now on we always run the linter before every commit", "we always run the linter before every commit").ok, true);
  assert.equal(HP.placeQuote("the doc says nothing, so: we keep the free plan for students", "we keep the free plan for students").ok, true);
  assert.equal(HP.placeQuote("Gemini says: we keep the free plan for students", "we keep the free plan for students").reason, "relayed");
});

test("the Undo on a recorded decision works: wrap_undo(batch_id) removes it and holds it for the person's yes, with their words", async () => {
  const words = "Go with SQLite, not Postgres, because it has to run offline on the laptop.";
  const { path } = transcript("p24", [H(words)]);
  session("p24", path);
  const r = await human({ decision: "Use SQLite, not Postgres", words, session_id: "p24" });
  const server = new McpServer({ name: "t", version: "0" });
  registerTools(server, storage, { skipPrompts: true });
  const client = new Client({ name: "c", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const u = JSON.parse((await client.callTool({ name: "wrap_undo", arguments: { batch_id: r.batch_id } })).content[0].text);
  await client.close();
  assert.equal(u.status, "undone");
  assert.equal(active().length, 0);
  const [held] = pending();
  assert.equal(held.origin, "human");
  assert.equal(held.payload.words, words);
  // the person's yes records it again, with their words
  const y = await ST.answerStaged({ item_id: held.id, answer: "yes" }, ctx);
  assert.equal(active().find((d) => d.id === y.decision_id).words, words);
});

test("a decision the net recorded is shown in the next start record with its Undo batch", async () => {
  const words = "Go with SQLite, not Postgres, because it has to run offline on the laptop.";
  const { path, offsets } = transcript("p24b", [H(words, iso(30))]);
  const key = session("p24b", path, { ended: true });
  await EX.extractSession(BRAIN, key, { ctx, runModel: stub(() => ({ decisions: [{ offset: offsets[0], quote: "Go with SQLite, not Postgres", decision: "Use SQLite, not Postgres", confidence: "stated" }] })) });
  const c = pack.bootstrap(REPO, { route: "none" }).context;
  assert.match(c, /Recorded your decision: 'Use SQLite, not Postgres' \(your words: '[^']+'\) · Undo batch sb-[0-9a-f]{24}/);
  assert.ok(c.includes(pack.RECORDED_NOTICE));
});

test("two concurrent yes answers apply once", async () => {
  const [id] = await ST.stageItems([{ kind: "decision", entity_id: E, text: "Keep the free plan", why: "growth", origin: "agent" }]);
  const rs = await Promise.all([ST.answerStaged({ item_id: id, answer: "yes" }, ctx), ST.answerStaged({ item_id: id, answer: "yes" }, ctx)]);
  assert.deepEqual(rs.map((r) => r.status).sort(), ["already_answered", "applied"]);
  assert.equal(active().length, 1);
});

test("a read session stays read when its transcript is deleted; 'skip it' closes one that can't be read", async () => {
  const { path } = transcript("p27", [H("Plan the week", iso(60))]);
  const key = session("p27", path, { ended: true });
  assert.equal((await EX.extractSession(BRAIN, key, { ctx, runModel: stub(() => ({ session_story: "Planned." })) })).status, "done");
  unlinkSync(path);
  assert.equal((await EX.extractSession(BRAIN, key, { ctx, runModel: stub(() => ({})) })).status, "nothing_new");
  assert.equal(EX.loadExtractState(BRAIN).sessions[key].status, "done");
  // a Cursor-like session with no transcript: pending until the person says skip it
  const k2 = session("p27b", join(ROOT, "nowhere.jsonl"), { ended: true });
  assert.equal((await EX.extractSession(BRAIN, k2, { ctx, runModel: stub(() => ({})) })).status, "pending");
  assert.ok(pack.bootstrap(REPO, { route: "none" }).context.includes("BrainOS can't read a session yet (Claude Code); say skip it to close it"));
  assert.equal(await EX.skipSession(BRAIN, k2), true);
  assert.ok(!pack.bootstrap(REPO, { route: "none" }).context.includes("can't read"));
});

test("a failing save counts its calls and waits; 70 held items with no routine field still save", async () => {
  const { path } = transcript("p28", [H("Review everything", iso(60))]);
  const key = session("p28", path, { ended: true });
  W._commitHooks._beforeCommit = async () => { throw Object.assign(new Error("disk"), { code: "EIO" }); };
  let r;
  try { r = await EX.extractSession(BRAIN, key, { ctx, runModel: stub(() => ({ session_story: "x" })) }); } finally { W._commitHooks._beforeCommit = undefined; }
  assert.equal(r.status, "pending");
  const s = EX.loadExtractState(BRAIN);
  assert.equal(s.calls, 2, "the extract and verify calls are counted");
  assert.ok(s.sessions[key].next_try_at, "the retry waits");
  const decs = Array.from({ length: 60 }, (_, i) => ({ offset: 0, quote: "x", decision: `inferred decision number ${i}`, confidence: "inferred" }));
  const pats = Array.from({ length: 10 }, (_, i) => ({ text: `pattern number ${i}`, evidence: "seen" }));
  const r2 = await EX.extractSession(BRAIN, key, { ctx, runModel: stub(() => ({ decisions: decs, patterns: pats })), now: new Date(Date.now() + 7 * 3600_000) });
  assert.equal(r2.status, "done", JSON.stringify(r2));
  assert.equal(pending().length, 70, "more than one journal's worth of held items, all saved");
});

test("a decision at the end of a long owner message reaches the extractor whole", async () => {
  const long = "x ".repeat(5000) + "Go with SQLite, not Postgres, for the offline build.";
  const { path, offsets } = transcript("p29", [H(long, iso(60))]);
  const key = session("p29", path, { ended: true });
  let seenTail = false;
  await EX.extractSession(BRAIN, key, { ctx, runModel: stub((prompt) => { seenTail ||= prompt.includes("for the offline build."); return { decisions: [{ offset: offsets[0], quote: "Go with SQLite, not Postgres, for the offline build.", decision: "Use SQLite", confidence: "stated" }] }; }) });
  assert.ok(seenTail);
  assert.equal(active().length, 1);
});

test("a session read only in part stays 'not read yet' until the rest is read", async () => {
  const big = "y ".repeat(60_000);
  const { path } = transcript("p210", [H(`one ${big}`, iso(90)), H(`two ${big}`, iso(80)), H(`three ${big}`, iso(70))]);
  const key = session("p210", path, { ended: true });
  const r = await EX.extractSession(BRAIN, key, { ctx, runModel: stub(() => ({})) });
  assert.equal(r.status, "done");
  assert.equal(EX.loadExtractState(BRAIN).sessions[key].status, "pending");
  assert.equal(EX.loadExtractState(BRAIN).sessions[key].reason, "more_to_read");
  assert.deepEqual(EX.sessionsToExtract(BRAIN), [key]);
  await EX.extractSession(BRAIN, key, { ctx, runModel: stub(() => ({})) });
  assert.equal(EX.loadExtractState(BRAIN).sessions[key].status, "done");
});

test("the net never drops a decision silently: same text as a superseded one, or a different decision in a recorded message", async () => {
  const old = await logDecision({ entity_id: E, decision: "Use SQLite", why: "w", review_date: REVIEW }, ctx);
  await mutateDecisions(storage, (all) => { const mine = all.filter((d) => d.entity_id === E); mine[0].status = "superseded"; return { write: { entityId: E, decisions: mine }, result: null }; });
  const words = "Use SQLite again for the offline build, and ship the beta on Friday morning.";
  const { path, offsets } = transcript("p211", [H(words, iso(30))]);
  const key = session("p211", path, { ended: true });
  const r = await EX.extractSession(BRAIN, key, { ctx, runModel: stub(() => ({ decisions: [{ offset: offsets[0], quote: "Use SQLite again for the offline build", decision: "Use SQLite", confidence: "stated" }] })) });
  assert.equal(r.recorded.length, 1, "re-stated after a supersede: recorded, not dropped");
  assert.notEqual(r.recorded[0], old.logged.id);
  // the same message holds a second decision: held for the person's yes, not dropped
  const s = EX.loadExtractState(BRAIN); s.sessions[key].offset = 0; writeFileSync(join(BRAIN, "wrap", "extract-state.json"), JSON.stringify(s));
  await EX.extractSession(BRAIN, key, { ctx, runModel: stub(() => ({ decisions: [{ offset: offsets[0], quote: "Use SQLite again", decision: "Ship the beta on Friday morning", confidence: "stated" }] })) });
  assert.equal(pending().find((x) => x.text === "Ship the beta on Friday morning").reason, "maybe_already_recorded");
});

// ── Bare yes, negation, Undo, rejected options, Codex sessions ──────────────

test("a bare yes never binds to a negated or either-or sentence of the agent's turn", async () => {
  const cases = [
    ["r21a", `I recommend we do NOT ${PROPOSAL.toLowerCase()}. Agree?`],
    ["r21b", `Should we ${PROPOSAL.toLowerCase()} or keep it on Monday as planned?`],
  ];
  for (const [sid, agent] of cases) {
    const { path } = transcript(sid, [A(agent), H("yes")]);
    session(sid, path);
    const r = await human({ decision: PROPOSAL.toLowerCase(), words: "yes", session_id: sid });
    assert.equal(r.reason, "bare_assent_unbound", sid);
  }
  assert.equal(active().length, 0);
});

test("far negation, a question and a negation after the quote are staged; recorded words are the person's whole sentence", async () => {
  const cases = [
    ["r22a", "Honestly I am not at all convinced that, in the long run, we should use Postgres for the main store.", "we should use Postgres for the main store"],
    ["r22b", "Should we use Postgres for the main store?", "use Postgres for the main store"],
    ["r22c", "Using Postgres for the main store is a bad idea for us.", "Using Postgres for the main store"],
  ];
  for (const [sid, text, words] of cases) {
    const { path } = transcript(sid, [H(text)]);
    session(sid, path);
    const r = await human({ decision: "Use Postgres for the main store", words, session_id: sid });
    assert.equal(r.status, "staged", sid);
  }
  assert.equal(active().length, 0);
  const { path } = transcript("r22d", [H("Thanks. Go with the weekly release train for every package from now. More later.")]);
  session("r22d", path);
  const ok = await human({ decision: "Weekly release train", words: "Go with the weekly release train for every package", session_id: "r22d" });
  assert.equal(ok.status, "recorded");
  assert.equal(active()[0].words, "Go with the weekly release train for every package from now.");
});

test("Undo still works after a sync pull reorders the row's keys", async () => {
  const words = "Go with SQLite, not Postgres, because it has to run offline on the laptop.";
  const { path } = transcript("r23", [H(words)]);
  session("r23", path);
  const r = await human({ decision: "Use SQLite, not Postgres", words, session_id: "r23" });
  await mutateDecisions(storage, (all) => {
    const mine = all.filter((d) => d.entity_id === E).map((d) => Object.fromEntries(Object.entries(d).reverse()));
    return { write: { entityId: E, decisions: mine }, result: null };
  });
  assert.equal((await ST.undoStagedAnswer(r.batch_id, ctx)).status, "undone");
});

test("after the person's Undo, an edit records the agent's text as the agent's, never as theirs", async () => {
  const words = "Go with SQLite, not Postgres, because it has to run offline on the laptop.";
  const { path } = transcript("r24", [H(words)]);
  session("r24", path);
  const r = await human({ decision: "Use SQLite, not Postgres", words, session_id: "r24" });
  await ST.undoStagedAnswer(r.batch_id, ctx);
  const [held] = pending();
  const e = await ST.answerStaged({ item_id: held.id, answer: "edit", text: PROPOSAL }, ctx);
  const d = active().find((x) => x.id === e.decision_id);
  assert.equal(d.origin, "agent");
  assert.equal(d.words, undefined);
});

test("rejected options of a recovered decision are screened before they are stored", async () => {
  const { path, offsets } = transcript("r25", [H("Go with the slower release cadence for the next quarter.", iso(30))]);
  const key = session("r25", path, { ended: true });
  await EX.extractSession(BRAIN, key, { ctx, runModel: stub(() => ({ decisions: [{ offset: offsets[0], quote: "Go with the slower release cadence", decision: "Slower release cadence", confidence: "stated", alternatives: [{ option: "Weekly releases", rejected_because: "my migraine medication makes long days hard" }] }] })) });
  const d = active()[0];
  assert.equal(d.alternatives[0].rejected_because, "[held: health detail]");
  assert.ok(!readFileSync(join(BRAIN, "decisions", "decisions.json"), "utf8").includes("migraine"));
});

test("a Codex session is read from its rollout file by id; skip holds without hook state; read-and-gone sessions take no slot", async () => {
  // Codex: no transcript path in the hook; the rollout file named by the id, checked by its own session_meta
  const id = "019a0000-aaaa-7bbb-8ccc-0123456789ab";
  const dir = join(HOME, ".codex", "sessions", "2026", "11", "30");
  mkdirSync(dir, { recursive: true });
  const roll = join(dir, `rollout-2026-11-30T10-00-00-${id}.jsonl`);
  writeFileSync(roll, [{ type: "session_meta", payload: { id, source: "vscode", thread_source: "user" } }, { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Plan the pricing page" }] } }].map((x) => JSON.stringify(x)).join("\n") + "\n");
  const key = sk("codex", id);
  writeFileSync(join(BRAIN, "wrap", "hooks", `${key}.json`), JSON.stringify({ tool: "codex", entity_id: E, session_id: id, last_activity: iso(60), ended: false, delivered_rev: null, delivered_facts: [], delivered_at: null, baseline_mtime: null, last_said_at: null, last_change_at: null, compact_pending: false, captured: 0, cp_n: 0, last_cp: null }));
  const calls = [];
  const r = await EX.extractSession(BRAIN, key, { ctx, runModel: async (tool, prompt) => { calls.push(tool); return prompt.startsWith(EX.VERIFY_PROMPT) ? '{"v":2}' : '{"v":2,"session_story":"Pricing."}'; } });
  // the rollout is found (its transcript exists), but Codex sessions are not read yet
  assert.deepEqual(r, { status: "pending", reason: "codex_not_supported_yet" });
  assert.deepEqual(calls, []);
  // a rollout whose own meta names another id is never taken
  const id2 = "019a0000-aaaa-7bbb-8ccc-0123456789cd";
  writeFileSync(join(dir, `rollout-2026-11-30T11-00-00-${id2}.jsonl`), JSON.stringify({ type: "session_meta", payload: { id: "someone-else" } }) + "\n");
  const k2 = sk("codex", id2);
  writeFileSync(join(BRAIN, "wrap", "hooks", `${k2}.json`), JSON.stringify({ tool: "codex", entity_id: E, session_id: id2, last_activity: iso(60), ended: true, delivered_rev: null, delivered_facts: [], delivered_at: null, baseline_mtime: null, last_said_at: null, last_change_at: null, compact_pending: false, captured: 0, cp_n: 0, last_cp: null }));
  assert.equal((await EX.extractSession(BRAIN, k2, { ctx, runModel: stub(() => ({})) })).reason, "no_transcript");
  // skip holds with the hook state pruned, through the local tool
  unlinkSync(join(BRAIN, "wrap", "hooks", `${k2}.json`));
  const server = new McpServer({ name: "t", version: "0" });
  registerTools(server, storage, { skipPrompts: true });
  const client = new Client({ name: "c", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const s = JSON.parse((await client.callTool({ name: "wrap_skip_unread", arguments: { entity_id: E } })).content[0].text);
  await client.close();
  assert.equal(s.closed, 2, "the Codex session (not supported yet) and the one with no transcript");
  assert.ok(!pack.bootstrap(REPO, { route: "none" }).context.includes("can't read"));
  // a skipped session with a transcript is not read again; a read session whose transcript is gone takes no slot
  const { path } = transcript("r26", [H("Something to skip", iso(60))]);
  const k3 = session("r26", path, { ended: true });
  await EX.skipSession(BRAIN, k3);
  unlinkSync(roll);
  assert.deepEqual(EX.sessionsToExtract(BRAIN), []);
});

// ── Two decisions in one sentence, one-word quotes, skip ────────────────────

test("two decisions quoted from one sentence are two rows; a true repeat says 'Already recorded'", async () => {
  const sentence = "Use SQLite for the local store and ship the beta on Friday morning.";
  const { path } = transcript("r31", [H(sentence)]);
  session("r31", path);
  const a = await human({ decision: "Use SQLite for the local store", words: "Use SQLite for the local store", session_id: "r31" });
  const b = await human({ decision: "Ship the beta on Friday morning", words: "ship the beta on Friday morning", session_id: "r31" });
  assert.equal(a.status, "recorded");
  assert.equal(b.status, "recorded");
  assert.ok(!b.duplicate);
  assert.equal(active().length, 2);
  const again = await human({ decision: "Ship the beta on Friday morning", words: "ship the beta on Friday morning", session_id: "r31" });
  assert.equal(again.duplicate, true);
  assert.match(again.receipt, /^Already recorded: 'Ship the beta on Friday morning'; nothing new was saved\.$/);
  assert.equal(active().length, 2);
});

test("in recovery a one-word quote never records the model's decision; a recorded line shows the person's words", async () => {
  const { path, offsets } = transcript("r32", [H("ok so the plan for the launch week is still open on my side.", iso(30)), H("Go with the weekly release train for every package from now.", iso(29))]);
  const key = session("r32", path, { ended: true });
  await EX.extractSession(BRAIN, key, { ctx, runModel: stub(() => ({ decisions: [
    { offset: offsets[0], quote: "ok", decision: "Launch in the first week of December", confidence: "stated" },
    { offset: offsets[1], quote: "Go with the weekly release train", decision: "Weekly release train", confidence: "stated" },
  ] })) });
  assert.deepEqual(active().map((d) => d.decision), ["Weekly release train"]);
  assert.equal(pending().find((x) => x.text === "Launch in the first week of December").reason, "words_too_short");
  assert.ok(pack.bootstrap(REPO, { route: "none" }).context.includes("Recorded your decision: 'Weekly release train' (your words: 'Go with the weekly release train for every package from now.') · Undo batch sb-"));
});

test("skip closes only sessions that can't be read: a daily-limit session keeps waiting to be read; its notice is not shown", async () => {
  writeFileSync(join(BRAIN, "config.json"), JSON.stringify({ extractDailyCalls: 1 }));
  const { path } = transcript("r33", [H("Review the copy", iso(60))]);
  const key = session("r33", path, { ended: true });
  assert.equal((await EX.extractSession(BRAIN, key, { ctx, runModel: stub(() => ({})) })).reason, "daily_limit");
  assert.ok(!pack.bootstrap(REPO, { route: "none" }).context.includes(pack.UNREAD_NOTICE), "nothing to skip: no skip notice");
  assert.equal(await EX.skipUnread(BRAIN, E), 0);
  assert.equal(EX.loadExtractState(BRAIN).sessions[key].status, "pending");
});

// ── Unreadable sessions take no slot ────────────────────────────────────────

test("sessions BrainOS can't read never take a slot: six held Codex sessions, and an idle Claude Code session is still read in the same run", async () => {
  const dir = join(HOME, ".codex", "sessions", "2026", "11", "30");
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i < 6; i++) {
    const id = `019a0000-aaaa-7bbb-8ccc-${String(i).padStart(12, "0")}`;
    writeFileSync(join(dir, `rollout-2026-11-30T09-00-0${i}-${id}.jsonl`), [{ type: "session_meta", payload: { id } }, { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: `codex work ${i}` }] } }].map((x) => JSON.stringify(x)).join("\n") + "\n");
    const key = sk("codex", id);
    writeFileSync(join(BRAIN, "wrap", "hooks", `${key}.json`), JSON.stringify({ tool: "codex", entity_id: E, session_id: id, last_activity: iso(300 - i), ended: true, delivered_rev: null, delivered_facts: [], delivered_at: null, baseline_mtime: null, last_said_at: null, last_change_at: null, compact_pending: false, captured: 0, cp_n: 0, last_cp: null }));
    assert.equal((await EX.extractSession(BRAIN, key, { ctx, runModel: stub(() => ({})) })).reason, "codex_not_supported_yet");
  }
  const { path } = transcript("r41", [H("Write the onboarding emails", iso(90))]);
  const cc = session("r41", path, { ended: false, last: iso(80) });
  assert.deepEqual(EX.sessionsToExtract(BRAIN), [cc], "only the readable session is listed");
  const out = await EX.extractPending(BRAIN, { ctx, runModel: stub(() => ({ session_story: "Onboarding emails." })) });
  assert.deepEqual(out.map((r) => [r.key, r.result.status]), [[cc, "done"]]);
  assert.ok(pack.bootstrap(REPO, { route: "none" }).context.includes("BrainOS doesn't read Codex sessions in this version (6 waiting); say skip it to close them"));
  // a Claude Code session with no transcript, listed after the Codex ones: its own line, worded for its own tool
  const k2 = session("r41b", join(ROOT, "nowhere.jsonl"), { ended: true, last: iso(10) });
  assert.equal((await EX.extractSession(BRAIN, k2, { ctx, runModel: stub(() => ({})) })).status, "pending");
  const ctxt = pack.bootstrap(REPO, { route: "none" }).context;
  assert.ok(ctxt.includes("BrainOS doesn't read Codex sessions in this version (6 waiting); say skip it to close them"), ctxt);
  assert.ok(ctxt.includes("BrainOS can't read a session yet (Claude Code); say skip it to close it"), ctxt);
  assert.ok(!ctxt.includes("doesn't read Claude Code"), ctxt);
});

test("a held Codex session whose state an earlier version wrote (older reason code) still takes no slot", async () => {
  const id = "019a0000-aaaa-7bbb-8ccc-0000000000ff";
  const key = sk("codex", id);
  writeFileSync(join(BRAIN, "wrap", "hooks", `${key}.json`), JSON.stringify({ tool: "codex", entity_id: E, session_id: id, last_activity: iso(300), ended: true, delivered_rev: null, delivered_facts: [], delivered_at: null, baseline_mtime: null, last_said_at: null, last_change_at: null, compact_pending: false, captured: 0, cp_n: 0, last_cp: null }));
  assert.ok(EX.sessionsToExtract(BRAIN).includes(key), "with no stored reason it is listed");
  const p = join(BRAIN, "wrap", "extract-state.json");
  const st = EX.loadExtractState(BRAIN);
  st.sessions[key] = { tool: "codex", entity_id: E, session_id: id, offset: 0, status: "pending", attempts: 0, updated_at: iso(300), reason: "codex_not_supported_until_s0" };
  writeFileSync(p, JSON.stringify(st));
  assert.ok(!EX.sessionsToExtract(BRAIN).includes(key), "the older code is still matched");
});
