// Every slash command BrainOS tells a person to run must be one the installer
// actually creates. 0.11.2 said "/reconcile" (focus_get, /wrap) while
// `brain-os init` installs brain/reconcile.md, which Claude Code names
// "/brain:reconcile", so people got "unknown command". scorecard.md shipped in
// templates/commands but was never installed, and /brain:strategy was listed
// with no template behind it.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync, readFileSync, statSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const TMP = realpathSync(mkdtempSync(join(tmpdir(), "brain-cmd-names-")));
after(() => rmSync(TMP, { recursive: true, force: true }));
// init also writes ~/.claude/brain-os/PROTOCOL.md: keep it in the temp folder.
process.env.HOME = join(TMP, "home");

const { COMMANDS, commandHint } = await import("../dist/utils/commands.js");
const { initBrain } = await import("../dist/utils/init.js");

function walk(dir) {
  const out = [];
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

/** The names Claude Code gives the files init really wrote: sub/file.md → /sub:file. */
async function installedNames() {
  const project = join(TMP, "project");
  await initBrain(project, { withAgentInstructions: false });
  const root = join(project, ".claude", "commands");
  return walk(root)
    .filter((p) => p.endsWith(".md"))
    .map((p) => "/" + relative(root, p).replace(/\.md$/, "").split(/[\\/]/).join(":"))
    .sort();
}

test("COMMANDS names match the files init installs", async () => {
  const installed = await installedNames();
  assert.deepEqual(installed, COMMANDS.map((c) => c.name).sort());
});

test("every template in templates/commands is installed (none ship unused)", () => {
  const templates = readdirSync(join(REPO, "templates", "commands")).filter((f) => f.endsWith(".md")).sort();
  assert.deepEqual(templates, COMMANDS.map((c) => c.template).sort());
});

// A "/word" or "/word:word" not glued to a path, URL, key ref or placeholder.
const MENTION = /(?<![\w./:<>@~$-])\/([a-z][a-z-]*(?::[a-z][a-z-]*)?)\b(?![/\w]|\.\w)/g;
const KEYWORDS = new Set([...COMMANDS.map((c) => c.key), "scorecard"]);

/** Slash-command mentions in `text` that are not installed command names. */
function badMentions(text, installed) {
  const bad = [];
  for (const m of text.matchAll(MENTION)) {
    const word = m[1];
    const base = word.split(":")[0];
    const isCommand = base === "brain" || KEYWORDS.has(word);
    if (isCommand && !installed.has(`/${word}`)) bad.push(`/${word}`);
  }
  return bad;
}

/**
 * The text of every string and template literal in a TypeScript file (what
 * tools print), not comments. A small scanner: the TypeScript 7 package has no
 * JavaScript API to parse with.
 */
// an escape as the text it stands for: \n, \t and \r are whitespace, so a
// "/command" right after one is still seen as a mention
const unescape1 = (c) => (c === "n" || c === "r" ? "\n" : c === "t" ? "\t" : c);

function stringLiterals(code) {
  const out = [];
  let i = 0;
  let prev = ""; // last significant code character, to tell a regex from a division
  const scanString = (q) => {
    let text = "";
    i++;
    while (i < code.length && code[i] !== q) {
      if (code[i] === "\\") { text += unescape1(code[i + 1] ?? ""); i += 2; continue; }
      text += code[i++];
    }
    i++;
    out.push(text);
  };
  const scanRegex = () => {
    let inClass = false;
    i++;
    while (i < code.length) {
      const c = code[i];
      if (c === "\\") { i += 2; continue; }
      if (c === "[") inClass = true;
      else if (c === "]") inClass = false;
      else if (c === "/" && !inClass) { i++; break; }
      else if (c === "\n") break;
      i++;
    }
    while (/[a-z]/i.test(code[i] ?? "")) i++;
  };
  const scanTemplate = () => {
    let text = "";
    i++;
    while (i < code.length && code[i] !== "`") {
      if (code[i] === "\\") { text += unescape1(code[i + 1] ?? ""); i += 2; continue; }
      if (code[i] === "$" && code[i + 1] === "{") {
        out.push(text);
        text = "";
        i += 2;
        scanCode(true);
        continue;
      }
      text += code[i++];
    }
    i++;
    out.push(text);
  };
  const scanCode = (untilBrace) => {
    let depth = 0;
    while (i < code.length) {
      const c = code[i];
      if (c === "/" && code[i + 1] === "/") { while (i < code.length && code[i] !== "\n") i++; continue; }
      if (c === "/" && code[i + 1] === "*") { const e = code.indexOf("*/", i + 2); i = e < 0 ? code.length : e + 2; continue; }
      if (c === "'" || c === '"') { scanString(c); prev = "a"; continue; }
      if (c === "`") { scanTemplate(); prev = "a"; continue; }
      if (c === "/") {
        if (prev === "" || "(,=:[!&|?{};+-*%<>~^".includes(prev) || /\b(return|typeof|case|in|of)\s*$/.test(code.slice(Math.max(0, i - 8), i))) {
          scanRegex(); prev = "a"; continue;
        }
      }
      if (c === "{") depth++;
      if (c === "}") {
        if (untilBrace && depth === 0) { i++; prev = "a"; return; }
        depth--;
      }
      if (!/\s/.test(c)) prev = c;
      i++;
    }
  };
  scanCode(false);
  return out;
}

// Left as it is on purpose: wrap_check's tool description, which every MCP
// client is served. It names the wrap step for the model, so it keeps /wrap.
const KEPT_DESCRIPTIONS = new Map([["src/server.ts", ["/wrap"]]]);

test("every /command in templates and tool output text is one the installer creates", async () => {
  const installed = new Set(COMMANDS.map((c) => c.name));
  const problems = [];
  for (const file of [...walk(join(REPO, "templates")), join(REPO, "README.md"), join(REPO, "AGENTS.md"), join(REPO, "CLAUDE.md")]) {
    for (const b of badMentions(readFileSync(file, "utf-8"), installed)) problems.push(`${relative(REPO, file)}: ${b}`);
  }
  for (const file of walk(join(REPO, "src")).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))) {
    const rel = relative(REPO, file);
    const bad = stringLiterals(readFileSync(file, "utf-8")).flatMap((text) => badMentions(text, installed));
    const allowed = KEPT_DESCRIPTIONS.get(rel);
    if (allowed && JSON.stringify(bad) === JSON.stringify(allowed)) continue;
    for (const b of bad) problems.push(`${rel}: ${b}`);
  }
  assert.deepEqual(problems, [], `mentions of commands the installer does not create:\n${problems.join("\n")}`);
});

test("the checker itself catches the 0.11.2 wording", () => {
  const installed = new Set(COMMANDS.map((c) => c.name));
  assert.deepEqual(badMentions("3 decision(s) due for review → run /reconcile", installed), ["/reconcile"]);
  assert.deepEqual(badMentions("run `/scorecard` weekly", installed), ["/scorecard"]);
  assert.deepEqual(badMentions("run `/brain:reconcile`, see brain://status, ~/.claude/commands/brain/wrap.md", installed), []);
  // The scanner reads strings, not comments or regexes, and sees inside templates.
  const code = [
    "// run /reconcile in a comment",
    "const re = /\\/focus\"'`/g; // a regex with quotes in it",
    "const a = 'run /reconcile';",
    "const b = `run ${n > 1 ? \"/focus\" : x} now /wrap`;",
  ].join("\n");
  assert.deepEqual(stringLiterals(code), ["run /reconcile", "run ", "/focus", " now /wrap"]);
});

// Tool output reaches Codex, Cursor, other MCP clients
// and flat Claude Code installs, where /brain:x does not exist.
// So tool output names the keyword first, via commandHint(); only init's
// Claude Code install report (src/utils/init.ts) prints the bare slash name.
test("tool output names commands with commandHint, never a bare /brain:x", () => {
  assert.equal(commandHint("reconcile"), "the reconcile command (/brain:reconcile in Claude Code)");
  const SLASH_NAME_OK = new Set(["src/utils/commands.ts", "src/utils/init.ts"]);
  const problems = [];
  for (const file of walk(join(REPO, "src")).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))) {
    const rel = relative(REPO, file);
    if (SLASH_NAME_OK.has(rel)) continue;
    if (/\bslashCommand\(/.test(readFileSync(file, "utf-8"))) problems.push(`${rel}: slashCommand() in tool output (use commandHint)`);
    for (const text of stringLiterals(readFileSync(file, "utf-8"))) if (/\/brain:[a-z]/.test(text)) problems.push(`${rel}: ${text.slice(0, 80)}`);
  }
  assert.deepEqual(problems, []);
});

test("other tools: every command has a bare keyword in AGENTS.md's command vocabulary", () => {
  const agents = readFileSync(join(REPO, "templates", "agent-instructions", "AGENTS.md"), "utf-8");
  const missing = COMMANDS.map((c) => c.key).filter((k) => !new RegExp("^\\| `" + k + "[` ]", "m").test(agents));
  assert.deepEqual(missing, []);
});

// A root-only ignore line can also match a command template on a
// case-insensitive disk and leave it out of Git and the package.
test("no command template is ignored by Git (so each one is committed and packed)", (t) => {
  const inGit = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: REPO, encoding: "utf-8" });
  if (inGit.status !== 0) return t.skip("not a Git checkout");
  const paths = COMMANDS.map((c) => `templates/commands/${c.template}`);
  const r = spawnSync("git", ["-c", "core.ignorecase=true", "check-ignore", "--no-index", ...paths], { cwd: REPO, encoding: "utf-8" });
  assert.equal(r.stdout.trim(), "", `ignored: ${r.stdout}`);
});

test("the scanner sees a /command right after an escape, in strings and template literals", () => {
  const installed = new Set(COMMANDS.map((c) => c.name));
  for (const code of ['const a = "x\\n/reconcile";', "const b = 'x\\t/focus';", "const c = `x\\n/wrap ${1}`;"]) {
    const bad = stringLiterals(code).flatMap((text) => badMentions(text, installed));
    assert.ok(bad.length > 0, `missed in: ${code}`);
  }
});
