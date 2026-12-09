// "start" in every local tool: the same report as Claude Code's /start, built
// from the 0.12.0 records, in the start-moment format.
//  - the command words match across the instruction files, and include start;
//  - every tool gets the report's text from one source (the tool, report "start");
//  - no template points at the retired checkpoint files;
//  - the examples and rules keep the format and the chosen defaults;
//  - the start record: right last session, crash with its session, closable,
//    own folders only, resumed sessions are not crashes, read-only;
//  - existing installs get start (setup line and rule, unedited 0.11 files).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, realpathSync, existsSync, statSync, symlinkSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const HERE = dirname(fileURLToPath(import.meta.url));
const T = join(HERE, "..", "templates");
const read = (...p) => readFileSync(join(T, ...p), "utf8");

const START = read("commands", "start.md");
const AGENTS = read("agent-instructions", "AGENTS.md");
const POINTERS = ["cursor-brain-os.mdc", "copilot-instructions.md", "windsurfrules", "zed-rules.md"];

const block = (s) => {
  const a = s.indexOf("<!-- start-report:begin -->");
  const b = s.indexOf("<!-- start-report:end -->");
  assert.ok(a >= 0 && b > a, "start-report markers present");
  return s.slice(a + "<!-- start-report:begin -->".length, b).trim();
};
const vocab = (s) => {
  const line = s.split("\n").find((l) => /Command vocabulary/.test(l));
  assert.ok(line, "a command vocabulary line");
  const head = line.split(/with or without|in chat/)[0];
  return [...head.matchAll(/`([a-z]+)`/g)].map((m) => m[1]).sort();
};

// ── Templates ────────────────────────────────────────────────────────────────

test("the 4 pointer files list the same command words, and start is one of them", () => {
  const lists = POINTERS.map((f) => vocab(read("agent-instructions", f)));
  for (const l of lists) assert.deepEqual(l, lists[0]);
  assert.ok(lists[0].includes("start"));
  for (const f of POINTERS) assert.match(read("agent-instructions", f), /The `start` report/, `${f} points at the start report`);
});

test("AGENTS.md has a command-table row for every command word; CLAUDE.md names /brain:start", () => {
  const rows = new Set([...AGENTS.matchAll(/^\| `([a-z]+)[ `]/gm)].map((m) => m[1]));
  for (const w of vocab(read("agent-instructions", POINTERS[0]))) assert.ok(rows.has(w), `row for ${w}`);
  const claude = read("agent-instructions", "CLAUDE.md");
  assert.match(claude, /AGENTS\.md/);
  assert.match(claude, /`\/brain:start`/);
  const repo = readFileSync(join(HERE, "..", "AGENTS.md"), "utf8");
  for (const t of [AGENTS, repo]) {
    const row = t.split("\n").find((l) => l.startsWith("| `start`"));
    assert.ok(row && row.includes("what needs your decision") && !/only you can do these/i.test(row), "the start row says what needs your decision");
  }
  assert.match(repo, /^\| `start` or `start <project>` \| `session_bootstrap\(cwd=<this folder>, report="start"\)`/m);
});

test("one source: AGENTS.md sends every tool to the tool with report start; the tool returns start.md's block", async () => {
  const sec = AGENTS.slice(AGENTS.indexOf("## The `start` report"));
  assert.match(sec, /session_bootstrap\(cwd=<this folder>, report="start"\)/);
  assert.match(sec, /Pass this folder only, never another path/);
  assert.ok(!AGENTS.includes("<!-- start-report:begin -->"), "no second copy to drift");
  const { startReportInstructions } = await import("../dist/local-tools.js");
  assert.equal(startReportInstructions(), block(START));
  assert.ok(!block(START).includes("$ARGUMENTS"), "no Claude-only argument syntax in the shared part");
});

test("no template reads the retired checkpoint files or old checkpoint fields", () => {
  const files = [];
  const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); e.isDirectory() ? walk(p) : files.push(p); } };
  walk(T);
  files.push(join(HERE, "..", "README.md"), join(HERE, "..", "AGENTS.md"));
  for (const f of files) {
    const s = readFileSync(f, "utf8");
    for (const stale of ["sessions/checkpoints", "last_user_goals", "last_assistant_summary"]) assert.ok(!s.includes(stale), `${f}: ${stale}`);
  }
  const wrap = read("commands", "wrap.md");
  assert.match(wrap, /session_bootstrap\(cwd=<this folder>\)` \(this folder only, never another path\)/);
  assert.match(wrap, /Don't print the record's "show" lines here/);
  assert.match(wrap, /wrap_close\(entity_id, session_id=<the id on the "crashed_session" line>\)/);
  assert.ok(!/Once this wrap is saved, the start record stops showing/.test(wrap), "no promise the code doesn't keep");
});

test("no template says \"left off\"; the fixed setup close and wrap prompt are used", () => {
  const files = [];
  const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); e.isDirectory() ? walk(p) : files.push(p); } };
  walk(T);
  for (const f of files) assert.ok(!/left off/i.test(readFileSync(f, "utf8")), `${f}: "left off"`);
  assert.ok(read("agent-instructions", "AGENTS.md").includes("You're set up. Your next session starts with what we did today."));
  const wrap = read("commands", "wrap.md");
  assert.ok(wrap.includes('"You made progress on [work]. Save it to BrainOS?"'));
  assert.ok(wrap.includes("You made progress on the landing page. Save it to BrainOS?"));
});

test("wrap.md says evidence_of_progress only appends, so only the new entry is sent", () => {
  assert.ok(read("commands", "wrap.md").includes("The field only appends: send ONLY this session's new entry, never the existing history plus the entry."));
});

test("the five steps and the five defaults are pinned", () => {
  const b = block(START);
  const steps = [...b.matchAll(/^\d\. `([a-z_]+)\(/gm)].map((m) => m[1]);
  assert.deepEqual(steps, ["session_bootstrap", "entity_read", "plan_read", "decision_review", "focus_get"]);
  assert.match(b, /`session_bootstrap\(cwd=<this folder>, report="start"\)`/);
  assert.match(b, /Pass this folder only, never another path/);
  assert.match(b, /the report opens the reply, with nothing printed above it/);
  // chosen defaults
  assert.match(b, /^Needs your decision$/m, "the heading");
  assert.ok(!/Only you can do these/.test(START), "the old heading is gone");
  assert.match(b, /\*\*Sizes\*\* \("about 2 minutes"\) only when the record or your own preparation makes them honest/, "honest sizes only");
  // safe work starts without "go"; risky work waits for a yes
  assert.match(b, /When that item is safe \(see below\), write "Meanwhile I'll <item>\." and start it right after the report\. When it's risky, write "Say go and I'll <item>\." and wait\./, "safe starts, risky waits");
  const lit = (t) => new RegExp(t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  // the safe sentence in full, so a widened safe list fails
  assert.match(b, lit(`Safe, so it may start without a separate "go": work inside this project folder that can be undone: reading, searching, editing files, drafting text for the person to approve, and running the project's usual test or check command when it only touches this folder.\n`), "the safe sentence, whole");
  for (const risky of ["deleting or overwriting data or files the agent didn't just write", "discarding changes", "push, tag, publish, deploy", "sending a message or email", "spends money", "writes to an outside service", "private material somewhere public", "credentials", "installing or upgrading dependencies", "running migrations, seed, deploy or any script whose effect you haven't read", "starting servers, containers or other long-running processes", "tests that reach live services", "changing file permissions or using sudo", "rewriting or removing Git history (amend, rebase, reset, deleting a branch or stash), merge and pull", "anything outside this project folder, including work on another project named after `start`"]) {
    assert.ok(b.includes(risky), `risky includes "${risky}"`);
  }
  assert.match(b, lit(`Don't commit as part of this work unless the project's instructions ask for commits; the person can say "commit it" after.`), "the commit line");
  assert.match(b, lit("BrainOS's risk check (`risk_assess`, `action_guard`) covers part of this list. A quiet check is not a yes."), "the risk check is not a yes");
  assert.ok(!/same actions BrainOS's risk check/.test(b), "no claim that the lists match");
  assert.match(b, /When unsure, treat it as risky and ask\./, "unsure means ask");
  assert.match(b, /The project's own instructions and the tool's permission settings always win over this rule\./, "the person's rules win");
  assert.match(b, /Start only the first item\. If the person says stop or wait, stop\./, "first item only; stop on stop");
  assert.match(b, /While kept messages from a session that ended without a final save are unanswered, or while held items from the last save touch the agent's first item, start nothing/, "crash and held items block");
  assert.match(b, lit(`Start here: <one action, verb first>[ (about <size>)]. <Meanwhile I'll <agent's first item>. | Say go and I'll <agent's first item>.>`), "the two-form format line");
  assert.match(b, /write "I'll start on it now\." when it's safe, or "Say go and I'll begin\." when it's risky/, "the agent's own step");
  assert.match(b, /The "Needs your decision" heading covers every item only the person can do, not only choices\./, "what the heading covers");
  assert.ok(!/Never start it from this report/.test(b), "the old wait-for-go rule is gone");
  assert.match(b, /Your session in <tool> stopped around <time>\. Saved up to the last saved point \(commit "<subject>"\)\./, "short crash form");
  assert.match(b, /offer once in that report: "Want me to prepare this so it's a single yes or no\?"/, "one help offer");
  assert.match(b, /\*\*At most 3 items per group\*\*/);
  assert.match(b, /call `wrap_close\(entity_id, session_id=<the id on the "crashed_session" line>\)`/);
  assert.match(b, /are one only-you item in the report/, "held items count once against the cap");
});

const examples = () => {
  const ex = START.slice(START.indexOf("## Examples"));
  return [...ex.matchAll(/```\n([\s\S]*?)```/g)].map((m) => m[1]);
};

test("the three examples keep the format: order, at most 3 per group, one Start here", () => {
  const ex = examples();
  assert.equal(ex.length, 3, "busy, clean, last session ended without a final save");
  const ORDER = ["BrainOS start · ", "Goal: ", "Progress: ", "Last session ended without a final save", "Needs your decision", "Nothing waits on you.", "The agent can do now", "Since last time", "Start here: "];
  for (const e of ex) {
    const lines = e.split("\n");
    const idx = ORDER.map((h) => lines.findIndex((l) => l.startsWith(h))).filter((i) => i >= 0);
    assert.deepEqual(idx, [...idx].sort((a, b) => a - b), "groups in the designed order");
    assert.equal(lines.filter((l) => l.startsWith("Start here: ")).length, 1, "exactly one Start here");
    for (const h of ["Needs your decision", "The agent can do now", "Since last time"]) {
      const i = lines.indexOf(h);
      if (i < 0) continue;
      let n = 0;
      for (let j = i + 1; j < lines.length && lines[j].trim(); j++) n++;
      assert.ok(n >= 1 && n <= 3, `${h}: ${n} items`);
    }
  }
  assert.ok(ex.some((e) => e.includes("Nothing waits on you.")), "a clean example");
  const crash = ex.find((e) => e.includes("Last session ended without a final save"));
  assert.match(crash, /^Start here: keep or drop the 2 kept messages\./m);
  assert.ok(!/Meanwhile I'll/.test(crash), "nothing starts while kept messages are unanswered");
  const busy = ex.find((e) => e.includes("Needs your decision") && e !== crash);
  const clean = ex.find((e) => e.includes("Nothing waits on you."));
  assert.match(busy, /^Start here: .*\. Meanwhile I'll /m, "safe agent work starts without go");
  assert.match(clean, /^Start here: .*\. I'll start on it now\.$/m, "no meanwhile when nothing waits on the person");
  assert.ok(!/Meanwhile/.test(clean));
  assert.ok(!/your commit/.test(START), "the saved point is not called the person's commit");
});

test("never pushy: no emoji, em dashes, exclamation marks or urgency words in the examples or the format", () => {
  const fmt = START.slice(START.indexOf("## Output format"), START.indexOf("## Rules"));
  for (const s of [...examples(), fmt]) {
    assert.ok(!/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(s), "no emoji");
    assert.ok(!s.includes("—"), "no em dash");
    assert.ok(!/!/.test(s), "no exclamation mark");
    assert.ok(!/\b(overdue|urgent|must|asap)\b/i.test(s), "no urgency words");
  }
  assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(START), "no emoji anywhere in the command");
});

// ── The start record ────────────────────────────────────────────────────────

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "brain-start-")));
after(() => rmSync(ROOT, { recursive: true, force: true }));
process.env.BRAIN_OS_CONFIG_DIR = join(ROOT, "config");
delete process.env.BRAIN_EMBEDDINGS;
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };

// One store for every test project (the store folder is cached per process), so
// every project here also shares its store with the others (the second-project case).
const STORE = join(ROOT, "store");
process.env.BRAIN_DIR = STORE;
let n = 0;
/** A fresh repo linked as `entity` to the shared store. */
async function project(entity) {
  const REPO = join(ROOT, `repo-${++n}`);
  const BRAIN = STORE;
  mkdirSync(REPO, { recursive: true });
  for (const d of ["entities", "decisions", "sessions", "patterns"]) mkdirSync(join(BRAIN, d), { recursive: true });
  if (!existsSync(join(BRAIN, "decisions", "decisions.json"))) writeFileSync(join(BRAIN, "decisions", "decisions.json"), "[]");
  writeFileSync(join(REPO, ".gitignore"), ".brain/\n");
  const git = (...a) => execFileSync("git", ["-C", REPO, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: gitEnv });
  git("init", "-q");
  writeFileSync(join(REPO, "a.txt"), "one\n");
  git("add", "a.txt", ".gitignore");
  git("commit", "-q", "-m", "fix refund rounding");
  const wm = await import("../dist/utils/workspace-map.js");
  let map = { version: 1, entries: [] };
  try { map = JSON.parse(readFileSync(join(ROOT, "config", "workspaces.json"), "utf8")); } catch { /* first */ }
  map.entries.push({ path: REPO, entity_id: entity, store: BRAIN, kind: "git", repo: wm.repoIdentity(REPO), confirmed_at: "x" });
  wm.writeMap(map);
  const { updateEntity } = await import("../dist/tools/entity-update.js");
  const { createLocalJsonAdapter } = await import("../dist/storage/local-json.js");
  await updateEntity(entity, { name: entity, next_move: "add partial refunds" }, { storage: createLocalJsonAdapter() });
  return { REPO, BRAIN, git, entity };
}

const { runHook, recoveryForFolder } = await import("../dist/hooks.js");
const pack = await import("../dist/utils/start-pack.js");
const { registerLocalTools } = await import("../dist/local-tools.js");
const ev = (repo, name, extra, sid) => JSON.stringify({ session_id: sid, transcript_path: "/x.jsonl", cwd: repo, hook_event_name: name, ...extra });
const H = Date.now();
const crash = (p, sid = `old-${p.entity}`, tool = "codex", t0 = H - 3 * 3600_000) => {
  runHook(tool, ev(p.REPO, "SessionStart", { source: "startup", model: "m" }, sid), { now: new Date(t0) });
  runHook(tool, ev(p.REPO, "UserPromptSubmit", { prompt: "let's also handle partial refunds", turn_id: "t1" }, sid), { now: new Date(t0 + 60_000) });
  runHook(tool, ev(p.REPO, "UserPromptSubmit", { prompt: "remember the 30-day refund limit", turn_id: "t2" }, sid), { now: new Date(t0 + 120_000) });
  runHook(tool, ev(p.REPO, "Stop", {}, sid), { now: new Date(t0 + 180_000) });
};
/** The registered session_bootstrap handler, with the given client roots and client name. */
function tool(roots, clientName) {
  let handler = null;
  const fake = { tool: (name, _d, _s, _a, h) => { if (name === "session_bootstrap") handler = h; }, server: { getClientVersion: () => (clientName ? { name: clientName } : undefined) } };
  registerLocalTools(fake, { roots: async () => roots });
  return async (input = {}) => (await handler(input)).content[0].text;
}
const dataOf = (text) => text.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));

test("a crash: the record names the session, its tool and last activity, the saved point and the kept messages", async () => {
  const A = await project("shop");
  crash(A);
  const rec = recoveryForFolder(A.REPO);
  assert.ok(rec, "the crash is found from the folder");
  assert.deepEqual(rec.said.map((s) => s.text), ["let's also handle partial refunds", "remember the 30-day refund limit"]);
  assert.equal(rec.session.id, "old-shop");
  assert.equal(rec.session.tool, "codex");
  const text = await tool([A.REPO], "claude-code")({ report: "start" });
  assert.ok(text.includes(pack.RECOVERY_NOTICE));
  assert.ok(!text.includes(pack.SHOW_FIRST), "nothing to print before the report");
  const data = dataOf(text);
  assert.ok(!data.some((l) => l.kind === "show"));
  const cs = data.find((l) => l.kind === "crashed_session");
  assert.ok(cs && cs.text === "session old-shop in Codex" && cs.date, "crashed session: id, tool, last activity");
  assert.ok(data.find((l) => l.kind === "last_saved")?.text.includes(A.git("rev-parse", "HEAD").trim().slice(0, 12)));
  assert.deepEqual(data.filter((l) => l.kind === "said").map((l) => l.text).sort(), ["let's also handle partial refunds", "remember the 30-day refund limit"]);
  const { startReportInstructions } = await import("../dist/local-tools.js");
  assert.ok(text.endsWith(startReportInstructions()), "the report's steps follow the record");
});

test("after the person answers, wrap_close with the crashed session's id closes it for good", async () => {
  const A = await project("shop2");
  crash(A);
  assert.ok(recoveryForFolder(A.REPO));
  const { wrapClose } = await import("../dist/tools/wrap-ledger.js");
  const id = recoveryForFolder(A.REPO).session.id;
  await wrapClose("shop2", id);
  assert.equal(recoveryForFolder(A.REPO), null, "nothing to recover right after");
  assert.ok(!dataOf(await tool([A.REPO], "claude-code")({ report: "start" })).some((l) => l.kind === "crashed_session" || l.kind === "said"));
  assert.equal(recoveryForFolder(A.REPO, new Date(H + 86_400_000)), null, "nor the next day");
});

test("start as the first message after a Codex session yesterday names Codex, not the session asking", async () => {
  const A = await project("shop3");
  const y = H - 20 * 3600_000;
  runHook("codex", ev(A.REPO, "SessionStart", { source: "startup", model: "m" }, "yday"), { now: new Date(y) });
  runHook("codex", ev(A.REPO, "UserPromptSubmit", { prompt: "ship it", turn_id: "t1" }, "yday"), { now: new Date(y + 60_000) });
  runHook("codex", ev(A.REPO, "Stop", {}, "yday"), { now: new Date(y + 120_000) });
  // today: Claude Code, first prompt is "start" (the prompt hook runs before the tool)
  runHook("claude-code", ev(A.REPO, "SessionStart", { source: "startup" }, "today"), { now: new Date(H - 60_000) });
  runHook("claude-code", ev(A.REPO, "UserPromptSubmit", { prompt: "start" }, "today"), { now: new Date(H - 30_000) });
  const ls = dataOf(await tool([A.REPO], "claude-code")({ report: "start" })).find((l) => l.kind === "last_session");
  assert.ok(ls && ls.text === "last session in Codex", `got ${ls?.text}`);
  // the backstop route says the same
  assert.match(await tool([A.REPO], "claude-code")(), /picking up from your last session in Codex/);
});

test("client names: Claude Code in any spelling, Codex and Cursor are hooked; others are not; none is unknown", async () => {
  const { callerHooked } = await import("../dist/local-tools.js");
  for (const n of ["claude-code", "Claude Code", "claude_code", "ClaudeCode", "codex-mcp-client", "Codex", "cursor-vscode", "Cursor"]) assert.equal(callerHooked(n), true, n);
  for (const n of ["windsurf-client", "Zed", "Visual Studio Code", "claude-ai"]) assert.equal(callerHooked(n), false, n);
  assert.equal(callerHooked(undefined), null);
  assert.equal(callerHooked(""), null);
});

test("a client with no hooks (Windsurf) keeps a recent Codex session as the last one", async () => {
  const A = await project("shop4");
  runHook("codex", ev(A.REPO, "SessionStart", { source: "startup", model: "m" }, "recent"), { now: new Date(H - 10 * 60_000) });
  runHook("codex", ev(A.REPO, "UserPromptSubmit", { prompt: "go", turn_id: "t1" }, "recent"), { now: new Date(H - 9 * 60_000) });
  const ls = dataOf(await tool([A.REPO], "windsurf-client")({ report: "start" })).find((l) => l.kind === "last_session");
  assert.ok(ls && ls.text === "last session in Codex");
});

test("a path the model picks outside this session's folders gets no kept messages", async () => {
  const A = await project("alpha");
  const B = await project("beta");
  crash(A);
  const spoof = dataOf(await tool([B.REPO], "claude-code")({ cwd: A.REPO, report: "start" }));
  assert.ok(!spoof.some((l) => l.kind === "said" || l.kind === "crashed_session"), "no other project's words");
  const own = dataOf(await tool([A.REPO], "claude-code")({ cwd: join(A.REPO), report: "start" }));
  assert.ok(own.some((l) => l.kind === "said"), "its own folder still gets them");
});

test("an ended session that is resumed is not its own crash", async () => {
  const A = await project("shop5");
  const t0 = H - 2 * 3600_000;
  runHook("claude-code", ev(A.REPO, "SessionStart", { source: "startup" }, "s"), { now: new Date(t0) });
  runHook("claude-code", ev(A.REPO, "UserPromptSubmit", { prompt: "first thing" }, "s"), { now: new Date(t0 + 60_000) });
  runHook("claude-code", ev(A.REPO, "SessionEnd", { reason: "exit" }, "s"), { now: new Date(t0 + 120_000) });
  runHook("claude-code", ev(A.REPO, "SessionStart", { source: "resume" }, "s"), { now: new Date(H - 60_000) });
  runHook("claude-code", ev(A.REPO, "UserPromptSubmit", { prompt: "start" }, "s"), { now: new Date(H - 30_000) });
  assert.equal(recoveryForFolder(A.REPO), null);
});

test("a second project in the same store, an unlinked folder, an unreadable map: nothing; old state files stay; fresh reads", async () => {
  const C = await project("gamma");
  const D = await project("delta"); // same store as C
  crash(C);
  assert.ok(recoveryForFolder(C.REPO));
  assert.equal(recoveryForFolder(D.REPO), null, "D shares the store, never C's crash");
  const other = join(ROOT, "elsewhere");
  mkdirSync(other, { recursive: true });
  assert.equal(recoveryForFolder(other), null);
  // a separate repo nested inside the linked project is not that project (the status check is load-bearing)
  const nested = join(C.REPO, "vendor", "lib");
  mkdirSync(nested, { recursive: true });
  execFileSync("git", ["-C", nested, "init", "-q"], { env: gitEnv });
  assert.equal(recoveryForFolder(nested), null, "never the outer project's kept words");
  // a 40-day-old state file stays (the tool path never prunes or writes)
  const hooksDir = join(C.BRAIN, "wrap", "hooks");
  const oldFile = join(hooksDir, "f".repeat(32) + ".json");
  // a valid state (copied from a real one), only older: the kind the hook prunes
  const real = JSON.parse(readFileSync(join(hooksDir, readdirSync(hooksDir).find((f) => f.endsWith(".json"))), "utf8"));
  writeFileSync(oldFile, JSON.stringify({ ...real, entity_id: "gamma", session_id: "ancient", last_activity: new Date(H - 40 * 86_400_000).toISOString() }));
  const snap = () => readdirSync(hooksDir).sort().map((f) => `${f}:${statSync(join(hooksDir, f)).mtimeMs}`);
  const before = snap();
  recoveryForFolder(C.REPO);
  await tool([C.REPO], "codex")({ report: "start" });
  assert.deepEqual(snap(), before, "nothing pruned or written");
  // the hook itself still prunes it (so the file above was a real prune candidate)
  runHook("codex", ev(C.REPO, "SessionStart", { source: "startup", model: "m" }, "prune-check"), { now: new Date(H) });
  assert.ok(!existsSync(oldFile), "the hook prunes the 40-day-old state");
  // fresh reads: a close between two reads is seen (the cache is not kept)
  const { wrapClose } = await import("../dist/tools/wrap-ledger.js");
  await wrapClose("gamma", "old-gamma");
  assert.equal(recoveryForFolder(C.REPO), null);
  // an unreadable folder map: nothing, no throw
  const mapFile = join(ROOT, "config", "workspaces.json");
  const saved = readFileSync(mapFile, "utf8");
  writeFileSync(mapFile, "{ not json");
  try { assert.equal(recoveryForFolder(C.REPO), null); } finally { writeFileSync(mapFile, saved); }
});

// ── Existing installs get start ─────────────────────────────────────────────

test("setup updates its own earlier line and Cursor rule; an edited one stays", async () => {
  const S = await import("../dist/setup/plan.js");
  assert.match(S.INSTRUCTION_LINE, /When the user types start \(with or without a leading \/\), call session_bootstrap with report "start"/);
  assert.match(S.CURSOR_RULE, /When the user types start \(with or without a leading \/\), call session_bootstrap with report "start"/);
  const HOME = join(ROOT, "home");
  const PROJ = join(ROOT, "proj-upgrade");
  mkdirSync(join(PROJ, ".cursor", "rules"), { recursive: true });
  mkdirSync(HOME, { recursive: true });
  writeFileSync(join(PROJ, "CLAUDE.md"), `# mine\n\n${S.PRIOR_INSTRUCTION_LINES[0]}\n`);
  writeFileSync(join(PROJ, "AGENTS.md"), `# ours\n\n${S.PRIOR_INSTRUCTION_LINES[0]} and my own words\n`.replace("<!-- brain-os:end --> and my own words", " my edit<!-- brain-os:end -->"));
  const env = { home: HOME, project: PROJ, nodePath: process.execPath, artifactId: "a".repeat(32), version: "0.12.0", tools: { "claude-code": true, codex: true, cursor: true } };
  writeFileSync(S.paths(env).cursorRule, S.PRIOR_CURSOR_RULES[0]);
  const plan = S.buildPlan(env);
  const claude = plan.items.find((i) => i.path.endsWith("CLAUDE.md"));
  assert.equal(claude.action, "update");
  assert.equal(claude.next, `# mine\n\n${S.INSTRUCTION_LINE}\n`);
  assert.equal(plan.items.find((i) => i.path.endsWith("AGENTS.md")).action, "leave", "an edited line is the user's");
  const rule = plan.items.find((i) => i.resource === "instruction" && i.tool === "cursor");
  assert.equal(rule.action, "update");
  assert.equal(rule.next, S.CURSOR_RULE);
});

test("init refreshes unedited 0.11 instruction files and keeps edited ones", async () => {
  const PROJ = join(ROOT, "proj-011");
  const F = join(HERE, "fixtures", "templates-0.11");
  const dest = { "AGENTS.md": "AGENTS.md", "copilot-instructions.md": ".github/copilot-instructions.md", "cursor-brain-os.mdc": ".cursor/rules/brain-os.mdc", "windsurfrules": ".windsurfrules", "zed-rules.md": ".zed/rules.md" };
  for (const [t, d] of Object.entries(dest)) { mkdirSync(dirname(join(PROJ, d)), { recursive: true }); writeFileSync(join(PROJ, d), readFileSync(join(F, t))); }
  writeFileSync(join(PROJ, ".zed/rules.md"), readFileSync(join(F, "zed-rules.md"), "utf8") + "\nMy own Zed note.\n");
  const { initBrain } = await import("../dist/utils/init.js");
  await initBrain(PROJ, { withCommands: false, withUserProtocol: false, surface: "mcp" });
  for (const d of ["AGENTS.md", ".github/copilot-instructions.md", ".cursor/rules/brain-os.mdc", ".windsurfrules"]) {
    assert.match(readFileSync(join(PROJ, d), "utf8"), /`start`/, `${d} refreshed`);
  }
  const zed = readFileSync(join(PROJ, ".zed/rules.md"), "utf8");
  assert.ok(zed.includes("My own Zed note.") && !/`start`/.test(zed), "an edited file is left as it is");
  // never refresh through a link (it may point outside the project)
  const P2 = join(ROOT, "proj-011-link");
  const outside = join(ROOT, "outside-AGENTS.md");
  mkdirSync(P2, { recursive: true });
  writeFileSync(outside, readFileSync(join(F, "AGENTS.md")));
  symlinkSync(outside, join(P2, "AGENTS.md"));
  await initBrain(P2, { withCommands: false, withUserProtocol: false, surface: "mcp" });
  assert.deepEqual(readFileSync(outside), readFileSync(join(F, "AGENTS.md")), "the file behind the link is untouched");
  assert.ok(lstatSync(join(P2, "AGENTS.md")).isSymbolicLink(), "the link stays");
  // a linked FOLDER on the way (.zed → a folder outside the project) is not written through either
  const P3 = join(ROOT, "proj-011-dirlink");
  const outsideDir = join(ROOT, "outside-zed");
  mkdirSync(P3, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(outsideDir, "rules.md"), readFileSync(join(F, "zed-rules.md")));
  symlinkSync(outsideDir, join(P3, ".zed"));
  await initBrain(P3, { withCommands: false, withUserProtocol: false, surface: "mcp" });
  assert.deepEqual(readFileSync(join(outsideDir, "rules.md")), readFileSync(join(F, "zed-rules.md")), "the file in the linked folder is untouched");
});

test("the safe-or-risky block, the summary lines and the auto_saved rule are pinned word for word", () => {
  // the whole block, so relabelling the risky list or adding a safe bullet fails
  assert.ok(START.includes("- **Safe or risky agent work:**\n  - Safe, so it may start without a separate \"go\": work inside this project folder that can be undone: reading, searching, editing files, drafting text for the person to approve, and running the project's usual test or check command when it only touches this folder.\n  - Risky, so it needs the person's yes first:\n    - deleting or overwriting data or files the agent didn't just write, and discarding changes;\n    - push, tag, publish, deploy;\n    - sending a message or email, anything that spends money, writes to an outside service, moves private material somewhere public, or touches credentials;\n    - installing or upgrading dependencies;\n    - running migrations, seed, deploy or any script whose effect you haven't read;\n    - starting servers, containers or other long-running processes;\n    - tests that reach live services;\n    - changing file permissions or using sudo;\n    - rewriting or removing Git history (amend, rebase, reset, deleting a branch or stash), merge and pull;\n    - anything outside this project folder, including work on another project named after `start`.\n  - Don't commit as part of this work unless the project's instructions ask for commits; the person can say \"commit it\" after.\n  - BrainOS's risk check (`risk_assess`, `action_guard`) covers part of this list. A quiet check is not a yes.\n  - When unsure, treat it as risky and ask.\n  - The project's own instructions and the tool's permission settings always win over this rule.\n  - Start only the first item. If the person says stop or wait, stop.\n  - While kept messages from a session that ended without a final save are unanswered, or while held items from the last save touch the agent's first item, start nothing: they may change the plan.\n"), "safe-or-risky block, whole");
  assert.ok(START.includes("- what needs your decision;\n- what the agent starts on meanwhile;\n"), "summary lines");
  assert.ok(START.includes("- an \"auto_saved\" line means BrainOS already saved a short record of that session (times and counts, no messages): say so in one line with \"Undo\" (`wrap_undo` with the batch id on that line, only if the person asks); keep or drop still comes first;"), "auto_saved rule");
  assert.ok(AGENTS.includes("Follow them exactly: the report opens the reply, with nothing printed above it."), "AGENTS.md template: the report opens the reply");
});
