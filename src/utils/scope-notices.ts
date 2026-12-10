// Folder-link states and their static notices (strict project scope guard).
// No node imports: shared tool files (src/tools/project-scope.ts)
// import the notices from here without pulling in workspace-map.ts, which
// runs git.
// Static one-line notices: no interpolated values.

export type ResolveStatus =
  | "ok" | "unlinked" | "ambiguous" | "map_unreadable" | "store_missing" | "repo_mismatch" | "worktree_unlinked" | "git_unavailable";

/** Start pack / hook notices (unchanged; re-exported by workspace-map.ts). */
export const RESOLVE_NOTICE: Record<Exclude<ResolveStatus, "ok">, string> = {
  unlinked: "This folder is not linked to a BrainOS project. To set it up, run `npx brain-os setup` in a terminal.",
  ambiguous: "This folder matches more than one linked BrainOS project, so nothing was loaded. Run `npx brain-os link --list` to see and fix the links.",
  map_unreadable: "The BrainOS folder links could not be read, so nothing was loaded. Run `npx brain-os link --check`.",
  store_missing: "The BrainOS store this folder is linked to is missing, so nothing was loaded. Run `npx brain-os link --check`.",
  repo_mismatch: "This folder's repository is not the one that was linked, so nothing was loaded. Run `npx brain-os link <project>` to link it again.",
  worktree_unlinked: "This folder is a separate Git checkout (a worktree or nested repository) inside a linked one, and it is not linked on its own, so nothing was loaded. Run `npx brain-os link <project>` here to link it.",
  git_unavailable: "Git could not confirm this repository, so nothing was loaded. Run `npx brain-os link --check`.",
};

/** States only the session guard has (the session's folder set vs the served store). */
export type SessionOnlyStatus = "store_mismatch" | "store_nested" | "project_missing" | "roots_mixed" | "roots_unavailable" | "routed_unlinked";

/** Every state a session's folder set can be in. */
export type SessionStatus = ResolveStatus | SessionOnlyStatus;

/** A doubt state: the folder belongs to a project, and which one can't be proven (fail narrow). */
export type DoubtStatus = Exclude<SessionStatus, "ok" | "unlinked">;

/**
 * With folders linked to more than
 * one project, nothing is read without a project named, and the answer asks
 * which one to use. The project ids are returned beside it (read_scope.projects),
 * never inside the sentence.
 */
export const ROOTS_MIXED =
  "This session works in folders linked to more than one BrainOS project (listed in projects), so nothing was read. Which project should be used? Name it with entity_id, or use all_projects to read all of them.";

export const SESSION_NOTICE: Record<SessionOnlyStatus, string> = {
  store_mismatch: "This folder is linked to a project in a different BrainOS store than the one this server uses, so nothing was read. Run `npx brain-os link --list` to see the link, and `npx brain-os link <project> --store <path>` to link it to the store this server uses.",
  store_nested: "This folder's link names a different BrainOS store from the one this server started with, so nothing was read without a project named.",
  project_missing: "The project this folder is linked to is not in this BrainOS store, so nothing was read. Run `npx brain-os link --check`, then link the folder again to a project in this store.",
  roots_mixed: ROOTS_MIXED,
  roots_unavailable: "This session's folders could not be read from the app, so nothing was read without a project named.",
  routed_unlinked: "This folder is no longer linked to the BrainOS store this server started with, so nothing was read. Run `npx brain-os link --check`.",
};

/** The static notice for a doubt state. */
export function doubtNotice(status: DoubtStatus): string {
  return (SESSION_NOTICE as Record<string, string>)[status] ?? (RESOLVE_NOTICE as Record<string, string>)[status];
}
