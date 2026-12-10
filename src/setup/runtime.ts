// The runtime payload: an immutable copy of the exact
// BrainOS package that runs setup, with its production dependencies, keyed by
// artifact id. Built in a temp folder and moved into place in one rename, so a
// half-copied runtime never exists under its final name.
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";

/** Find a dependency's folder the way Node does: node_modules up from `from`. */
function resolveDep(name: string, from: string): string | null {
  let dir = from;
  for (;;) {
    const cand = join(dir, "node_modules", name);
    if (existsSync(join(cand, "package.json"))) return cand;
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

/** Copy the production dependency closure of `root` into `dest/node_modules`. */
function copyDeps(root: string, dest: string): void {
  const seen = new Map<string, string>(); // name → version placed at the top level
  const queue: Array<{ name: string; from: string; into: string }> = [];
  const depsOf = (dir: string) => Object.keys((JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { dependencies?: Record<string, string> }).dependencies ?? {});
  for (const n of depsOf(root)) queue.push({ name: n, from: root, into: dest });
  while (queue.length) {
    const { name, from, into } = queue.shift()!;
    const src = resolveDep(name, from);
    if (!src) throw new Error(`BrainOS setup could not find the dependency ${name}; reinstall BrainOS and run setup again.`);
    const version = (JSON.parse(readFileSync(join(src, "package.json"), "utf8")) as { version: string }).version;
    const top = seen.get(name);
    if (top === version) continue;
    const target = top === undefined ? join(dest, "node_modules", name) : join(into, "node_modules", name);
    if (top === undefined) seen.set(name, version);
    if (existsSync(target)) continue;
    mkdirSync(dirname(target), { recursive: true });
    cpSync(src, target, { recursive: true, dereference: true, filter: (p) => !p.includes(`${join(src, "node_modules")}`) });
    for (const n of depsOf(src)) queue.push({ name: n, from: src, into: target });
  }
}

function makeReadOnly(dir: string): void {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    const st = statSync(p);
    if (st.isDirectory()) { makeReadOnly(p); chmodSync(p, 0o555); } else chmodSync(p, st.mode & 0o555);
  }
}

/** Test seam: runs just before the finished copy is moved into place (another setup can win the race there). */
export const _installSeam: { beforeRename?: () => void } = {};

/** Folders made writable again (never through a link), so a copy that was not moved into place can be deleted. */
function openForDelete(dir: string): void {
  const open = (d: string) => { try { const st = lstatSync(d); if (!st.isSymbolicLink() && st.isDirectory()) chmodSync(d, 0o755); } catch { /* gone */ } };
  open(dir);
  try { for (const f of readdirSync(dir, { recursive: true })) open(join(dir, String(f))); } catch { /* gone */ }
}

/** Install the runtime for this artifact if it is not there yet. Returns true when it was installed now. */
export function installRuntime(packageRoot: string, runtimeDir: string, artifactFull: string): boolean {
  if (existsSync(join(runtimeDir, "bin", "brain-os.js"))) return false;
  const tmp = `${runtimeDir}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  mkdirSync(tmp, { recursive: true });
  try {
    for (const f of ["package.json", "dist", "bin", "templates"]) {
      const src = join(packageRoot, f);
      if (existsSync(src)) cpSync(src, join(tmp, f), { recursive: true, dereference: true });
    }
    copyDeps(packageRoot, tmp);
    writeFileSync(join(tmp, "ARTIFACT"), artifactFull + "\n");
    makeReadOnly(tmp);
    chmodSync(tmp, 0o555);
    mkdirSync(dirname(runtimeDir), { recursive: true });
    _installSeam.beforeRename?.();
    renameSync(tmp, runtimeDir);
    return true;
  } catch (e) {
    try { openForDelete(tmp); rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
    // another setup installed the same copy at the same moment: it is there, which is what was wanted
    if (existsSync(join(runtimeDir, "bin", "brain-os.js")) && existsSync(join(runtimeDir, "ARTIFACT"))) return false;
    throw e;
  }
}
