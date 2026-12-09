// `brain-os link`: the only writer of
// the folder → project map. It prints exactly what it will bind and asks; a
// git worktree list is offered path by path. Questions go through an injected
// `ask` so tests can drive it; the CLI refuses to run without a terminal.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  readMap, writeMap, mapPath, realpathOrNull, gitToplevel, repoIdentity, findStoreUpwards,
  resolveProject, RESOLVE_NOTICE, storeLooksValid, type MapEntry, type WorkspaceMap,
} from "./workspace-map.js";
import { GIT_SAFE_CONFIG, sanitizedGitEnv } from "../tools/project-evidence-scan.js";

export type Ask = (question: string) => Promise<boolean>;
export type Say = (line: string) => void;

const SAFE_ID = /^[a-zA-Z0-9_-]+$/;

function entityExists(store: string, entityId: string): boolean {
  return SAFE_ID.test(entityId) && existsSync(join(store, "entities", `${entityId}.json`));
}

function listEntities(store: string): string[] {
  try {
    return readdirSync(join(store, "entities")).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort();
  } catch {
    return [];
  }
}

function otherWorktrees(top: string): string[] {
  try {
    const out = execFileSync("git", [...GIT_SAFE_CONFIG, "--no-optional-locks", "-C", top, "worktree", "list", "--porcelain"], {
      encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"], env: sanitizedGitEnv(),
    });
    return out.split("\n").filter((l) => l.startsWith("worktree ")).map((l) => realpathOrNull(l.slice(9)) ?? l.slice(9))
      .filter((p) => p !== top);
  } catch {
    return [];
  }
}

function describe(e: MapEntry): string {
  return e.kind === "git"
    ? `${e.path} → project "${e.entity_id}" (store ${e.store}; repo root commit ${e.repo!.root_commits[0].slice(0, 12)})`
    : `${e.path} → project "${e.entity_id}" (store ${e.store}; plain folder, no repo check possible)`;
}

function upsert(map: WorkspaceMap, entry: MapEntry): { map: WorkspaceMap; replaced?: MapEntry } {
  const i = map.entries.findIndex((e) => (realpathOrNull(e.path) ?? e.path) === entry.path);
  const entries = map.entries.slice();
  let replaced: MapEntry | undefined;
  if (i >= 0) { replaced = entries[i]; entries[i] = entry; } else entries.push(entry);
  return { map: { version: 1, entries }, replaced };
}

export interface LinkResult { ok: boolean; linked: MapEntry[]; message: string }

export interface LinkOptions {
  /**
   * The store the project lives in, instead of the nearest one above the
   * folder: for a project folder whose records are
   * kept in a store elsewhere, such as one global store for every project.
   */
  store?: string;
}

export async function link(entityId: string, folder: string, ask: Ask, say: Say, now = () => new Date().toISOString(), opts: LinkOptions = {}): Promise<LinkResult> {
  const fail = (message: string): LinkResult => { say(message); return { ok: false, linked: [], message }; };
  const real = realpathOrNull(folder);
  if (!real) return fail(`Folder not found: ${folder}`);
  let store: string | null;
  if (opts.store !== undefined) {
    store = realpathOrNull(opts.store);
    if (!store) return fail(`Store not found: ${opts.store}`);
    if (!storeLooksValid(store)) return fail(`Not a BrainOS store: ${store} (it has no entities folder). Link never creates a store.`);
  } else {
    store = findStoreUpwards(real);
    if (!store) return fail("No BrainOS store found here or above. Create one first with `npx brain-os init` (link never creates a store), or name the store with --store <path>.");
  }
  if (!entityExists(store, entityId)) {
    const known = listEntities(store);
    return fail(`No project "${entityId}" in ${store}.${known.length ? ` Projects there: ${known.join(", ")}.` : ""}`);
  }

  let map: WorkspaceMap;
  try { map = readMap(); } catch (e) { return fail((e as Error).message); }

  const top = gitToplevel(real);
  const planned: MapEntry[] = [];
  if (top) {
    if (top !== real) say(`This folder is inside the Git repository at ${top}; the link will be made there.`);
    const id = repoIdentity(top);
    if (!id) return fail("Git could not read this repository's identity safely, so nothing was linked.");
    planned.push({ path: top, entity_id: entityId, store, kind: "git", repo: id, confirmed_at: now() });
  } else {
    say("No Git repository here. A plain-folder link has no repository check: the project is matched by folder and store only.");
    if (!(await ask("Link it as a plain folder? [y/N] "))) return fail("Nothing linked.");
    planned.push({ path: real, entity_id: entityId, store, kind: "plain", confirmed_at: now() });
  }

  say(`This will write ${mapPath()} (outside every project, only you can change it):`);
  for (const e of planned) {
    const prev = map.entries.find((x) => (realpathOrNull(x.path) ?? x.path) === e.path);
    say(`  ${prev ? "replace" : "add"}: ${describe(e)}`);
  }
  if (!(await ask("Link? [y/N] "))) return fail("Nothing linked.");
  for (const e of planned) map = upsert(map, e).map;

  if (top) {
    for (const wt of otherWorktrees(top)) {
      const wid = repoIdentity(wt);
      if (!wid) { say(`Skipped worktree ${wt}: Git could not read it safely.`); continue; }
      if (await ask(`Also link the worktree ${wt} to "${entityId}"? [y/N] `)) {
        const e: MapEntry = { path: wt, entity_id: entityId, store, kind: "git", repo: wid, confirmed_at: now() };
        map = upsert(map, e).map;
        planned.push(e);
      }
    }
  }
  writeMap(map);
  const message = `Linked ${planned.length} folder${planned.length === 1 ? "" : "s"} to "${entityId}".`;
  say(message);
  return { ok: true, linked: planned, message };
}

export function listLinks(say: Say): void {
  let map: WorkspaceMap;
  try { map = readMap(); } catch (e) { say((e as Error).message); return; }
  if (map.entries.length === 0) { say("No linked folders."); return; }
  for (const e of map.entries) say(describe(e));
}

export function checkLinks(say: Say): boolean {
  let map: WorkspaceMap;
  try { map = readMap(); } catch (e) { say((e as Error).message); return false; }
  let ok = true;
  for (const e of map.entries) {
    const r = resolveProject(e.path);
    if (r.status !== "ok") { ok = false; say(`problem ${e.path}: ${RESOLVE_NOTICE[r.status as Exclude<typeof r.status, "ok">]}`); continue; }
    // The scope guard also needs the project to exist in the linked store.
    if (!entityExists(e.store, e.entity_id)) { ok = false; say(`problem ${e.path}: project "${e.entity_id}" is not in its linked store ${e.store}. Link the folder again to a project in that store (brain-os link <project> --store <path>).`); continue; }
    say(`ok      ${describe(e)}`);
  }
  if (map.entries.length === 0) say("No linked folders.");
  return ok;
}

export async function unlink(folder: string, ask: Ask, say: Say): Promise<boolean> {
  const real = realpathOrNull(folder) ?? folder;
  let map: WorkspaceMap;
  try { map = readMap(); } catch (e) { say((e as Error).message); return false; }
  const hit = map.entries.find((e) => (realpathOrNull(e.path) ?? e.path) === real);
  if (!hit) { say(`No link for ${real}.`); return false; }
  say(`This will remove: ${describe(hit)} (the store and its data are not touched).`);
  if (!(await ask("Remove this link? [y/N] "))) { say("Nothing changed."); return false; }
  writeMap({ version: 1, entries: map.entries.filter((e) => e !== hit) });
  say("Link removed.");
  return true;
}
