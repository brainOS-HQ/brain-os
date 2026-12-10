// The routed start. The portable MCP
// entry runs ~/.config/brain-os/mcp.sh, which starts the server with
// BRAIN_OS_ROUTED=1 and BRAIN_DIR = the store its routing line names. A
// repository can commit that entry, so the server trusts nothing the folder
// says: it serves only a store that is
//  - an absolute path with no link anywhere on the way (realpath equals it),
//  - a real BrainOS store,
//  - in a folder that holds the working folder and every MCP root,
//  - where the folder links resolve (resolveProject "ok", the same check the
//    hooks run) to this store, or to a Git repository that holds this
//    project's folder (two projects in one repository each serve their own
//    store). A repository cloned or initialised
//    inside a linked folder resolves to no link of its own and is refused.
// Anything else: one plain line and exit 1. Never a walk-up, never another store.
import { realpathSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { resolveProject, storeLooksValid, realpathOrNull } from "./workspace-map.js";

export const NOT_SET_UP = 'BrainOS is not set up in this folder; run "npx brain-os setup" here';

export const isRouted = (): boolean => process.env.BRAIN_OS_ROUTED === "1";

/** null when `dir` may be served from `store`; else the reason (for tests; users see NOT_SET_UP). */
export function routedRefusal(store: string | undefined, dirs: string[]): string | null {
  if (!store || !isAbsolute(store)) return "BRAIN_DIR is not an absolute path";
  let real: string;
  try { real = realpathSync.native(store); } catch { return "BRAIN_DIR does not exist"; }
  if (real !== store) return "BRAIN_DIR is, or passes through, a link";
  if (!storeLooksValid(real)) return "BRAIN_DIR is not a BrainOS store";
  const folder = dirname(real);
  const within = (inner: string, outer: string) => inner === outer || inner.startsWith(outer === "/" ? "/" : outer + "/");
  for (const d of dirs) {
    let dr: string;
    try { dr = realpathSync.native(d); } catch { return `${d}: does not exist`; }
    if (!within(dr, folder)) return `${d}: not in this store's project folder`;
    const r = resolveProject(d);
    if (r.status !== "ok" || !r.entry) return `${d}: ${r.status}`;
    if (realpathOrNull(r.entry.store) === real) continue;
    const linked = r.entry.kind === "git" ? realpathOrNull(r.entry.path) : null;
    if (!linked || !within(folder, linked)) return `${d}: linked to another store`;
  }
  return null;
}

/** Check and leave with the plain line when the routed start isn't allowed. */
export function enforceRouted(dirs: string[]): void {
  const why = routedRefusal(process.env.BRAIN_DIR, dirs);
  if (why === null) return;
  process.stderr.write(NOT_SET_UP + "\n");
  process.exit(1);
}
