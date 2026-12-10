// Project recognition: map, matching, repo identity and proofs.
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, statSync, existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "brain-recog-")));
process.env.BRAIN_OS_CONFIG_DIR = join(ROOT, "config");

const wm = await import("../dist/utils/workspace-map.js");
const { link, unlink, checkLinks } = await import("../dist/utils/link.js");

const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" } });

function repo(name, { store = true, entity = "proj" } = {}) {
  const dir = join(ROOT, name);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q");
  writeFileSync(join(dir, "README"), name);
  git(dir, "add", "README");
  git(dir, "commit", "-q", "-m", `init ${name}`);
  if (store) {
    mkdirSync(join(dir, ".brain", "entities"), { recursive: true });
    writeFileSync(join(dir, ".brain", "entities", `${entity}.json`), JSON.stringify({ id: entity }));
  }
  return realpathSync(dir);
}

const yes = async () => true;
const no = async () => false;
const quiet = () => {};

beforeEach(() => {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(ROOT, { recursive: true });
});
after(() => rmSync(ROOT, { recursive: true, force: true }));

test("link writes a 0600 map outside the repo; the folder and its subfolders resolve", async () => {
  const app = repo("app");
  mkdirSync(join(app, "src", "deep"), { recursive: true });
  const r = await link("proj", app, yes, quiet);
  assert.equal(r.ok, true);
  const mode = statSync(wm.mapPath()).mode & 0o777;
  assert.equal(mode, 0o600);
  assert.ok(!wm.mapPath().startsWith(app));
  assert.equal(wm.resolveProject(app).status, "ok");
  assert.equal(wm.resolveProject(join(app, "src", "deep")).status, "ok");
});

test("answering N writes nothing; link never creates a store; unknown project is refused", async () => {
  const app = repo("app");
  assert.equal((await link("proj", app, no, quiet)).ok, false);
  assert.equal(existsSync(wm.mapPath()), false);
  const bare = repo("bare", { store: false });
  assert.equal((await link("proj", bare, yes, quiet)).ok, false);
  assert.equal(existsSync(join(bare, ".brain")), false, "no store created");
  assert.equal((await link("nope", app, yes, quiet)).ok, false);
});

test("sibling prefix: /app does not match /app-other", async () => {
  const app = repo("app");
  const other = repo("app-other");
  await link("proj", app, yes, quiet);
  assert.equal(wm.resolveProject(other).status, "unlinked");
});

test("symlinked path resolves to the same link", async () => {
  const app = repo("app");
  await link("proj", app, yes, quiet);
  const ln = join(ROOT, "ln");
  symlinkSync(app, ln);
  assert.equal(wm.resolveProject(ln).status, "ok");
});

test("a different repository now at the linked path → repo_mismatch (never downgraded)", async () => {
  const app = repo("app");
  await link("proj", app, yes, quiet);
  rmSync(join(app, ".git"), { recursive: true, force: true });
  git(app, "init", "-q");
  git(app, "add", "README");
  git(app, "commit", "-q", "-m", "a different history");
  assert.equal(wm.resolveProject(app).status, "repo_mismatch");
});

test("git-bound entry with git unavailable → git_unavailable, no pack", async () => {
  const app = repo("app");
  await link("proj", app, yes, quiet);
  const saved = process.env.PATH;
  process.env.PATH = join(ROOT, "no-bin");
  try {
    assert.equal(wm.resolveProject(app).status, "git_unavailable");
  } finally {
    process.env.PATH = saved;
  }
});

test("worktrees: unregistered nested worktree gets nothing; registered one resolves", async () => {
  const app = repo("app");
  const nested = join(app, "wt-nested");
  git(app, "worktree", "add", "-q", nested);
  const outside = join(ROOT, "wt-outside");
  git(app, "worktree", "add", "-q", outside);
  // decline both worktree offers
  let n = 0;
  await link("proj", app, async () => (n++ === 0), quiet);
  assert.equal(wm.resolveProject(nested).status, "worktree_unlinked");
  assert.equal(wm.resolveProject(outside).status, "unlinked");
  // accept them
  await link("proj", app, yes, quiet);
  assert.equal(wm.resolveProject(realpathSync(nested)).status, "ok");
  assert.equal(wm.resolveProject(realpathSync(outside)).status, "ok");
});

test("two entries for the same folder → ambiguous; deeper entry wins over a parent", async () => {
  const parent = repo("mono");
  await link("proj", parent, yes, quiet);
  const map = wm.readMap();
  wm.writeMap({ version: 1, entries: [...map.entries, { ...map.entries[0], entity_id: "other" }] });
  assert.equal(wm.resolveProject(parent).status, "ambiguous");
  // deeper wins: a plain-folder link nested in a plain-folder link
  rmSync(wm.mapPath());
  const outer = join(ROOT, "plain");
  const inner = join(outer, "sub");
  mkdirSync(join(outer, ".brain", "entities"), { recursive: true });
  writeFileSync(join(outer, ".brain", "entities", "a.json"), "{}");
  mkdirSync(join(inner, ".brain", "entities"), { recursive: true });
  writeFileSync(join(inner, ".brain", "entities", "b.json"), "{}");
  await link("a", outer, yes, quiet);
  await link("b", inner, yes, quiet);
  assert.equal(wm.resolveProject(inner).entry.entity_id, "b");
  assert.equal(wm.resolveProject(outer).entry.entity_id, "a");
});

test("store removed after linking → store_missing; unreadable map → map_unreadable", async () => {
  const app = repo("app");
  await link("proj", app, yes, quiet);
  rmSync(join(app, ".brain"), { recursive: true, force: true });
  assert.equal(wm.resolveProject(app).status, "store_missing");
  writeFileSync(wm.mapPath(), "{ not json");
  assert.equal(wm.resolveProject(app).status, "map_unreadable");
  assert.throws(() => wm.readMap(), wm.MapUnreadableError);
});

test("a repo cannot link itself: files inside the repo or its .brain have no effect", async () => {
  const app = repo("app");
  writeFileSync(join(app, ".brain", "workspaces.json"), JSON.stringify({ version: 1, entries: [{ path: app, entity_id: "proj", store: join(app, ".brain"), kind: "plain", confirmed_at: "x" }] }));
  writeFileSync(join(app, "workspaces.json"), "{}");
  assert.equal(wm.resolveProject(app).status, "unlinked");
});

test("plain folder link needs an explicit yes and resolves without a repo check", async () => {
  const dir = join(ROOT, "notes");
  mkdirSync(join(dir, ".brain", "entities"), { recursive: true });
  writeFileSync(join(dir, ".brain", "entities", "proj.json"), "{}");
  assert.equal((await link("proj", dir, no, quiet)).ok, false);
  assert.equal((await link("proj", dir, yes, quiet)).ok, true);
  const r = wm.resolveProject(dir);
  assert.equal(r.status, "ok");
  assert.equal(r.entry.kind, "plain");
});

test("--check reports problems; --remove asks and keeps the store", async () => {
  const app = repo("app");
  await link("proj", app, yes, quiet);
  const lines = [];
  assert.equal(checkLinks((l) => lines.push(l)), true);
  assert.equal(await unlink(app, no, quiet), false);
  assert.equal(await unlink(app, yes, quiet), true);
  assert.equal(wm.resolveProject(app).status, "unlinked");
  assert.ok(existsSync(join(app, ".brain", "entities", "proj.json")), "store untouched");
});

test("notices are static text (no interpolated values)", () => {
  for (const line of Object.values(wm.RESOLVE_NOTICE)) {
    assert.ok(!/\$\{|undefined|null/.test(line));
    assert.ok(!line.includes(ROOT));
  }
});
