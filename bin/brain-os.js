#!/usr/bin/env node


const args = process.argv.slice(2);
const command = args[0];

// The hook entry runs in every folder (setup once per computer), so a folder no
// BrainOS link covers is answered here, in the parent process, before anything
// else: no second node, no dist module loaded, no output, exit 0.
let hookInput = null;
if (command === "hook" && process.env.BRAINOS_HOOK_CHILD !== "1") {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const os = await import("node:os");
  const i = args.indexOf("--tool");
  const tool = i > 0 ? args[i + 1] : "";
  if (!["claude-code", "codex", "cursor"].includes(tool)) process.exit(0);
  try {
    const chunks = [];
    let size = 0;
    for await (const c of process.stdin) { size += c.length; if (size > 1 << 20) process.exit(0); chunks.push(c); }
    hookInput = Buffer.concat(chunks).toString("utf8");
    const x = JSON.parse(hookInput);
    const cwds = (Array.isArray(x?.workspace_roots) ? x.workspace_roots : [x?.cwd]).filter((c) => typeof c === "string" && c.startsWith("/"));
    const cfg = process.env.BRAIN_OS_CONFIG_DIR || path.join(os.homedir(), ".config", "brain-os");
    const map = JSON.parse(fs.readFileSync(path.join(cfg, "workspaces.json"), "utf8"));
    const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
    const roots = (Array.isArray(map?.entries) ? map.entries : []).flatMap((e) => (typeof e?.path === "string" ? [e.path, real(e.path)] : [])).filter(Boolean);
    const under = (p, r) => p === r || p.startsWith(r.endsWith("/") ? r : r + "/");
    const linked = cwds.some((c) => { const rc = real(c); return rc !== null && roots.some((r) => under(rc, r) || under(c, r)); });
    if (!linked) process.exit(0);
  } catch {
    process.exit(0); // no link map, unreadable input: nothing to do here
  }
}

// Usage counting after init, setup or link run by a person in a terminal
// (src/utils/usage.ts decides; no terminal means nothing at all). Waits at
// most 1 s for the message and never fails the command.
async function afterUse(cmd, rest) {
  try {
    const u = await import("../dist/utils/usage.js");
    await u.cliUsageBounded(cmd, rest, !!process.stdout.isTTY, (l) => console.log(l));
  } catch {
    // silent by design
  }
}

// DO_NOT_TRACK seen by any command saves the off setting, so an editor that
// starts BrainOS without shell variables stays off too.
// (`telemetry` handles it itself, so `status` can say it just saved it.)
if (command !== "telemetry" && process.env.DO_NOT_TRACK && !/^(0|false)?$/i.test(process.env.DO_NOT_TRACK.trim())) {
  try { (await import("../dist/utils/usage.js")).rememberDoNotTrack(); } catch { /* never blocks a command */ }
}

if (command === "init") {
  const { initBrain } = await import("../dist/utils/init.js");
  const positional = args.slice(1).filter((a) => !a.startsWith("--"));
  const flags = args.slice(1).filter((a) => a.startsWith("--"));
  const targetDir = positional[0] || process.cwd();
  const withCommands = !flags.includes("--no-commands");
  const withAgentInstructions = !flags.includes("--no-agent-instructions");
  const minimal = flags.includes("--minimal");
  const result = await initBrain(targetDir, { withCommands, withAgentInstructions, minimal });
  console.log(result);
  await afterUse("init", args.slice(1));
  process.exit(0);
} else if (command === "link") {
  // The folder → project map is written only by a person in a terminal.
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error("brain-os link asks you to confirm each change, so it only runs in an interactive terminal.");
    process.exit(2);
  }
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ask = async (q) => /^y(es)?$/i.test((await rl.question(q)).trim());
  const say = (l) => console.log(l);
  const linkMod = await import("../dist/utils/link.js");
  const rest = args.slice(1);
  let code = 0;
  try {
    if (rest.includes("--list")) linkMod.listLinks(say);
    else if (rest.includes("--check")) code = linkMod.checkLinks(say) ? 0 : 1;
    else if (rest.includes("--remove")) {
      const folder = rest.find((a) => !a.startsWith("--")) || process.cwd();
      code = (await linkMod.unlink(folder, ask, say)) ? 0 : 1;
    } else {
      // --store <path>: the store the project lives in, instead of the nearest one above the folder.
      const eq = rest.find((a) => a.startsWith("--store="));
      const si = rest.indexOf("--store");
      const store = eq !== undefined ? eq.slice("--store=".length) : si >= 0 ? rest[si + 1] : undefined;
      const positional = rest.filter((a, i) => !a.startsWith("--") && !(si >= 0 && i === si + 1));
      const [entityId, folder] = positional;
      if (!entityId || (si >= 0 && (!store || store.startsWith("--")))) { say("Usage: brain-os link <project> [folder] [--store <path>]"); code = 2; }
      else code = (await linkMod.link(entityId, folder || process.cwd(), ask, say, undefined, store !== undefined ? { store } : {})).ok ? 0 : 1;
    }
  } finally {
    rl.close();
  }
  if (code === 0) await afterUse("link", rest);
  process.exit(code);
} else if (command === "hook") {
  // Hook runner for Claude Code, Codex and Cursor. Never breaks the tool: the
  // work runs in a child process that is killed at 9 s (git can block a
  // synchronous run); any error, timeout or odd input prints
  // nothing and exits 0.
  const i = args.indexOf("--tool");
  const tool = i > 0 ? args[i + 1] : "";
  if (!["claude-code", "codex", "cursor"].includes(tool)) process.exit(0);
  try {
    let input = hookInput;
    if (input === null) {
      const chunks = [];
      let size = 0;
      for await (const c of process.stdin) { size += c.length; if (size > 1 << 20) process.exit(0); chunks.push(c); }
      input = Buffer.concat(chunks).toString("utf8");
    }
    if (process.env.BRAINOS_HOOK_CHILD === "1") {
      // the recovered save of an earlier session (bounded), then the event
      const { runHookAsync } = await import("../dist/hooks.js");
      const out = await runHookAsync(tool, input, { bindStore: true });
      if (out) process.stdout.write(out);
    } else {
      const { spawnSync } = await import("node:child_process");
      const { fileURLToPath } = await import("node:url");
      const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "hook", "--tool", tool], {
        input, encoding: "utf8", timeout: 9000, killSignal: "SIGKILL", maxBuffer: 4 << 20,
        env: { ...process.env, BRAINOS_HOOK_CHILD: "1", NODE_OPTIONS: "" },
      });
      if (r.status === 0 && !r.error && r.stdout) process.stdout.write(r.stdout);
    }
  } catch {
    // silent by design
  }
  process.exit(0);
} else if (command === "extract") {
  // Lossless automatic wrap: read every session's unread transcript with
  // its own tool, headless, and save what it holds. Started detached by the
  // hook runner at SessionEnd, PreCompact and a new session's start; safe to
  // run by hand. Never runs inside its own headless run (BRAINOS_EXTRACT=1).
  //   brain-os extract [--store <path to .brain>]
  if (process.env.BRAINOS_EXTRACT === "1") process.exit(0);
  const i = args.indexOf("--store");
  const { realpathSync, existsSync } = await import("node:fs");
  const { join } = await import("node:path");
  let store = i > 0 ? args[i + 1] : process.env.BRAIN_DIR;
  try { store = store ? realpathSync(store) : undefined; } catch { store = undefined; }
  if (!store || !existsSync(join(store, "entities")) || !existsSync(join(store, "wrap"))) {
    console.error("brain-os extract: no BrainOS store with automatic-wrap state here (use --store <path to .brain>).");
    process.exit(2);
  }
  process.env.BRAIN_DIR = store;
  const { extractPending, skipSession } = await import("../dist/extract.js");
  // brain-os extract --skip <session key>: the user closes a session that can't be read (content-free)
  const k = args.indexOf("--skip");
  if (k > 0) {
    const ok = /^[0-9a-f]{32}$/.test(args[k + 1] ?? "") && await skipSession(store, args[k + 1]);
    console.log(ok ? "Skipped: that session is marked read, with nothing saved from it." : "No such session.");
    process.exit(ok ? 0 : 1);
  }
  const { createLocalJsonAdapter } = await import("../dist/storage/local-json.js");
  try {
    const s = args.indexOf("--session");
    const first = s > 0 && /^[0-9a-f]{32}$/.test(args[s + 1] ?? "") ? args[s + 1] : undefined;
    const out = await extractPending(store, { ctx: { storage: createLocalJsonAdapter() }, first });
    if (process.stdout.isTTY) for (const r of out) console.log(`${r.key.slice(0, 8)}… ${r.result.status}${r.result.reason ? ` (${r.result.reason})` : ""}`);
  } catch (e) {
    if (process.stdout.isTTY) console.error(`brain-os extract: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
  process.exit(0);
} else if (command === "setup") {
  // One-step setup for Claude Code, Codex and Cursor.
  //   brain-os setup [path] [--dry-run] [--check] [--message-copies on|off] [--undo] [--remove [--everywhere]]
  //                  [--reinstall-hooks <tool>] [--allow-downgrade] [--refresh]
  const { buildPlan, renderPlan, artifactIdOf, paths } = await import("../dist/setup/plan.js");
  const { fileURLToPath } = await import("node:url");
  const { dirname, join } = await import("node:path");
  const { homedir } = await import("node:os");
  const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
  const a = artifactIdOf(pkgRoot);
  const pathArg = args.slice(1).find((x, i, all) => !x.startsWith("--") && all[i - 1] !== "--message-copies" && all[i - 1] !== "--reinstall-hooks");
  const mc = args.includes("--message-copies") ? args[args.indexOf("--message-copies") + 1] : undefined;
  const env = { home: homedir(), project: pathArg || process.cwd(), nodePath: process.execPath, artifactId: a.id, version: a.version };
  // --reinstall-hooks <claude-code|codex|cursor>: turn a tool's hooks back on after you turned them off
  const ri = args.includes("--reinstall-hooks") ? args[args.indexOf("--reinstall-hooks") + 1] : undefined;
  if (args.includes("--reinstall-hooks") && !["claude-code", "codex", "cursor"].includes(ri)) {
    console.error("Usage: brain-os setup --reinstall-hooks claude-code|codex|cursor");
    process.exit(2);
  }
  const opts = { messageCopies: mc === "on" || mc === "off" ? mc : undefined, reinstallHooks: ri ? [ri] : undefined, allowDowngrade: args.includes("--allow-downgrade") };
  if (args.includes("--refresh")) {
    // after an update: point the hooks at this version. Program files only, no
    // question: settings files never change here (when they would, it stops and says to run setup).
    const { runRefresh } = await import("../dist/setup/run.js");
    process.exit(runRefresh(env, { ...opts, packageRoot: pkgRoot, artifactFull: a.id }, (l) => console.log(l)));
  }
  if (args.includes("--check")) {
    // read-only; exit 1 when anything is broken, so a script can gate on it
    const { checkSetupStatus } = await import("../dist/setup/run.js");
    const { lines, ok } = checkSetupStatus(env);
    for (const l of lines) console.log(l);
    process.exit(ok ? 0 : 1);
  }
  if (args.includes("--dry-run")) {
    const plan = buildPlan(env, opts);
    console.log(renderPlan(plan));
    process.exit(plan.blocked ? 1 : 0);
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error("brain-os setup asks before it changes anything, so it only runs in an interactive terminal. Use --dry-run to see the plan.");
    process.exit(2);
  }
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const { wantsEverywhere } = await import("../dist/setup/remove.js");
  let code = 0;
  try {
    if (wantsEverywhere(args)) {
      // BrainOS's hooks off everywhere on this computer; only its own entries go
      const { buildLaptopRemovePlan, removeLaptop, LAPTOP_REMOVE: T } = await import("../dist/setup/remove.js");
      const { exactLines } = await import("../dist/setup/plan.js");
      const { plan, notes } = buildLaptopRemovePlan(env);
      if (plan.noop) console.log(T.alreadyOff);
      else {
        console.log("BrainOS will turn its hooks off on this computer:");
        for (const i of plan.items) {
          console.log(`  - ${i.path}\n      ${i.what}`);
          for (const l of exactLines(i.before ?? "", i.remove ? "" : i.next ?? "", 2)) console.log(`        ${l}`);
        }
      }
      for (const n of notes) console.log(`  note: ${n}`);
      if (/^y(es)?$/i.test((await rl.question(plan.noop ? "Keep them off (setup won't add them again)? [y/N] " : "Turn them off? [y/N] ")).trim())) {
        const r = removeLaptop(env);
        console.log(r.status === "applied" || r.status === "noop" ? "Off. Setup and updates leave them off until you run npx brain-os setup --reinstall-hooks <tool>." : r.message);
      } else console.log("Nothing was changed.");
    } else if (args.includes("--remove")) {
      const { buildRemovePlan, removeSetup } = await import("../dist/setup/remove.js");
      const { plan, notes } = buildRemovePlan(env);
      if (plan.noop) console.log("Nothing of BrainOS setup was found for this folder.");
      else {
        console.log("BrainOS setup will remove:");
        for (const i of plan.items) console.log(`  - ${i.path}\n      ${i.what}`);
        for (const n of notes) console.log(`  note: ${n}`);
        console.log("Your BrainOS data in .brain is kept.");
        if (/^y(es)?$/i.test((await rl.question("Remove? [y/N] ")).trim())) {
          const r = removeSetup(env);
          console.log(r.status === "applied" ? "Removed." : r.message);
          for (const n of r.notes) console.log(n);
        } else console.log("Nothing was changed.");
      }
    } else if (args.includes("--undo")) {
      const { undoLatest } = await import("../dist/setup/apply.js");
      console.log(undoLatest(paths(env).cfg, env.project).message);
    } else {
      // A development checkout never counts, and the runtime copy setup
      // installs no longer looks like one: save the off setting.
      try {
        const { markDevCheckout } = await import("../dist/utils/usage.js");
        if (markDevCheckout(pkgRoot)) console.log("This is a development checkout of BrainOS, so usage counting is turned off on this computer. Run npx brain-os telemetry on to turn it back on.");
      } catch { /* never blocks setup */ }
      const { runSetup } = await import("../dist/setup/run.js");
      code = await runSetup(env, { ...opts, packageRoot: pkgRoot, artifactFull: a.id }, { ask: (q) => rl.question(q), say: (l) => console.log(l), bold: true });
    }
  } finally {
    rl.close();
  }
  if (code === 0) await afterUse("setup", args.slice(1));
  process.exit(code);
} else if (command === "telemetry") {
  // Usage counting switch. Sends nothing and never prints the id.
  const { telemetryCommand } = await import("../dist/utils/usage.js");
  process.exit(telemetryCommand(args[1], (l) => console.log(l)));
} else if (command === "bootstrap") {
  // Start pack for a folder. Read-only.
  //   brain-os bootstrap [--cwd <dir>] [--max-bytes N] [--route A|B] [--format text|json|claude-hook]
  // Never fails a session: any error prints nothing (hook formats) or one line.
  const opt = (name) => { const i = args.indexOf(name); return i > 0 ? args[i + 1] : undefined; };
  const format = opt("--format") || "text";
  try {
    const { bootstrap } = await import("../dist/utils/start-pack.js");
    const r = bootstrap(opt("--cwd") || process.cwd(), {
      maxBytes: opt("--max-bytes") ? Number(opt("--max-bytes")) : undefined,
      route: opt("--route") === "A" ? "A" : "B",
    });
    if (format === "claude-hook") {
      const out = { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: r.context } };
      if (opt("--route") === "A" && r.visible.length) out.systemMessage = r.visible.join("\n");
      process.stdout.write(JSON.stringify(out));
    } else if (format === "json") {
      process.stdout.write(JSON.stringify({ status: r.status, context: r.context, visible: r.visible, record_rev: r.record_rev, omitted: r.omitted }, null, 2) + "\n");
    } else {
      process.stdout.write(r.context + "\n");
    }
  } catch {
    if (format === "text") console.log("BrainOS could not load the record for this folder.");
  }
  process.exit(0);
} else if (command === "rules") {
  // Standing rules: the person's
  // own terminal is the only place a rule is set, changed or removed.
  try {
    const { runRulesCli, storeForCli } = await import("../dist/rules-cli.js");
    const { createInterface } = await import("node:readline/promises");
    const { homedir } = await import("node:os");
    const rl = process.stdin.isTTY ? createInterface({ input: process.stdin, output: process.stdout }) : null;
    try {
      process.exitCode = await runRulesCli(args.slice(1), {
        store: storeForCli(),
        stdinTTY: !!process.stdin.isTTY,
        stdoutTTY: !!process.stdout.isTTY,
        env: process.env,
        out: (s) => console.log(s),
        ask: async (q) => (rl ? await rl.question(q) : ""),
        home: homedir(),
      });
    } finally { rl?.close(); }
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  }
} else if (command === "serve") {
  await import("../dist/index.js");
} else if (command === "reconcile" && args.includes("--check")) {
  const pathArg = args.slice(1).find((arg) => arg !== "--check" && !arg.startsWith("--"));
  const rootPath = pathArg || process.cwd();
  const { checkOperationalState } = await import("../dist/tools/operational-state-check.js");
  const result = checkOperationalState({ root_path: rootPath });
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log(`
Brain OS : Operational state for AI agents

Usage:
  brain-os init [path] [flags]   Initialize .brain/ and install agent instructions + slash commands
  brain-os serve                 Start MCP server (stdio)
  brain-os link <project> [path] Link a folder to a BrainOS project (asks before writing)
                                 --store <path>: the project's store, when it is not above the folder
  brain-os link --list | --check | --remove [path]
  brain-os setup [path] [--dry-run] [--check] [--message-copies on|off] [--undo] [--remove]
                                 Set up BrainOS for Claude Code, Codex and Cursor (asks first)
  brain-os setup --remove --everywhere
                                 Turn BrainOS's hooks off on this computer (they stay off)
  brain-os setup --reinstall-hooks claude-code|codex|cursor
                                 Turn a tool's hooks back on
  brain-os setup --refresh       After an update: point the hooks at this version (program files only)
  brain-os bootstrap [--cwd dir] [--max-bytes N] [--format text|json|claude-hook]
                                 Print the start pack for a linked folder (read-only)
  brain-os reconcile --check [path]
                                 Read-only check of package and Git operational state
  brain-os telemetry off | on | status
                                 Turn usage counting off or on, or see whether it is on
  brain-os rules [review] | propose | reject <proposal id> | reject --all
                                 Confirm standing rules one by one (only in your own terminal)

Options:
  --no-commands              Skip installing slash commands into .claude/commands/
  --no-agent-instructions    Skip installing AGENTS.md and per-client pointer files
  --minimal                  Install only AGENTS.md + CLAUDE.md (skip Copilot, Cursor, Zed, Windsurf pointers)

Learn more: https://brainos-hq.com
`);
}
