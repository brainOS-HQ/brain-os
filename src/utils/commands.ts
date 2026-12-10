// The one list of BrainOS slash commands, and the names they get.
//
// `brain-os init` copies each template into .claude/commands/<rel>. Claude Code
// names a file in a subfolder <folder>:<file>, so brain/reconcile.md is
// "/brain:reconcile", not "/reconcile". Any text that tells a person to run a
// command (templates, tool output) takes the name from here, so it always
// matches what the installer created. Other tools (Codex,
// Cursor, Copilot, ...) have no installed slash commands: there the person
// types the bare keyword, mapped in AGENTS.md's command vocabulary.

export interface CommandSpec {
  key: string;       // bare keyword (other tools) and lookup key
  template: string;  // file in templates/commands/
  rel: string;       // path relative to .claude/commands/
  name: string;      // the slash command Claude Code shows (e.g. "/brain:focus")
}

const spec = (key: string, rel: string): CommandSpec => ({
  key,
  template: `${key}.md`,
  rel,
  name: `/${rel.replace(/\.md$/, "").replace("/", ":")}`,
});

export const COMMANDS: readonly CommandSpec[] = [
  spec("brain", "brain.md"),
  spec("start", "brain/start.md"),
  spec("focus", "brain/focus.md"),
  spec("queue", "brain/queue.md"),
  spec("decide", "brain/decide.md"),
  spec("reconcile", "brain/reconcile.md"),
  spec("patterns", "brain/patterns.md"),
  spec("retro", "brain/retro.md"),
  spec("graph", "brain/graph.md"),
  spec("strategy", "brain/strategy.md"),
  spec("wrap", "brain/wrap.md"),
];

export type CommandKey =
  | "brain" | "start" | "focus" | "queue" | "decide" | "reconcile"
  | "patterns" | "retro" | "graph" | "strategy" | "wrap";

/**
 * For text every client reads (tool output also goes to Codex, Cursor and
 * other MCP clients): the keyword first, the Claude Code name second, e.g.
 * "the reconcile command (/brain:reconcile in Claude Code)".
 */
export function commandHint(key: CommandKey): string {
  return `the ${key} command (${slashCommand(key)} in Claude Code)`;
}

/** The installed slash command for a keyword, e.g. slashCommand("reconcile") → "/brain:reconcile". */
export function slashCommand(key: CommandKey): string {
  const found = COMMANDS.find((c) => c.key === key);
  if (!found) throw new Error(`unknown BrainOS command: ${key}`);
  return found.name;
}
