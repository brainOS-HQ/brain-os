// Durable writes + journaled multi-file commit for local memory state.
// Mutual exclusion is NOT here: the
// one cross-process lock for memories.json is the file lock
// (src/utils/file-lock.ts, "memories"); callers hold it around these helpers.

import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { lstat, mkdir, open, readFile, rename, unlink, utimes } from "node:fs/promises";

const JOURNAL = "commit-journal.json";
/** A real commit names a few files; anything bigger is not ours. */
export const JOURNAL_MAX_FILES = 64;
export const JOURNAL_MAX_BYTES = 32 * 1024 * 1024;

async function fsyncPath(path: string): Promise<void> {
  const fh = await open(path, "r");
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
}

// Directory fsync is unsupported on some platforms/filesystems (e.g. Windows
// cannot open a directory; some filesystems reject fsync on one). Only those
// recognized "unsupported" errors are skipped; any other failure means the
// durability claim does not hold, so it propagates.
const DIR_FSYNC_UNSUPPORTED = new Set(["EISDIR", "EPERM", "EINVAL", "ENOTSUP", "EOPNOTSUPP"]);

export async function fsyncDir(dir: string): Promise<void> {
  try {
    await fsyncPath(dir);
  } catch (e) {
    if (!DIR_FSYNC_UNSUPPORTED.has((e as NodeJS.ErrnoException).code ?? "")) throw e;
  }
}

/** Write a file durably: temp → fsync → rename → fsync dir. */
export async function writeFileDurable(path: string, text: string): Promise<void> {
  const dir = dirname(path);
  const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`;
  const fh = await open(tmp, "w");
  try {
    await fh.writeFile(text, "utf-8");
    await fh.sync();
  } finally {
    await fh.close();
  }
  try {
    await rename(tmp, path);
  } catch (e) {
    await unlink(tmp).catch(() => undefined);
    throw e;
  }
  await fsyncDir(dir);
}

// ── Journaled multi-file commit ─────────────────────────────────────────────

/** A commit too big for the journal to replay after a crash; nothing was written. */
export class CommitTooLargeError extends Error {
  readonly code = "commit_too_large";
  constructor(readonly files: number, readonly bytes: number) {
    super(`This change would write ${files} files (${Math.ceil(bytes / 1024)} KB) in one step, more than BrainOS can safely recover after a crash; nothing was written.`);
    this.name = "CommitTooLargeError";
  }
}

export interface FileWrite {
  /** Absolute path. */
  path: string;
  text: string;
}

/**
 * Commit several files so that a crash at any point is recoverable: the
 * journal (complete outcome) is published atomically first, then each file is
 * written durably, then the journal is removed. One file needs no journal.
 * Call only while holding the lock.
 */
export async function commitFiles(dir: string, files: FileWrite[], hooks: { _afterJournal?: () => Promise<void>; _afterFile?: (i: number) => Promise<void> } = {}): Promise<void> {
  if (files.length === 1) {
    await writeFileDurable(files[0].path, files[0].text);
    return;
  }
  // Never write a journal that recovery would set aside (over
  // JOURNAL_MAX_FILES files or JOURNAL_MAX_BYTES): refused here, before
  // anything is written, so a crash can never leave half a commit.
  const journalText = JSON.stringify({ files });
  const bytes = Buffer.byteLength(journalText, "utf8");
  if (files.length > JOURNAL_MAX_FILES || bytes > JOURNAL_MAX_BYTES) throw new CommitTooLargeError(files.length, bytes);
  const journal = join(dir, JOURNAL);
  await mkdir(dir, { recursive: true });
  await writeFileDurable(journal, journalText);
  await hooks._afterJournal?.();
  for (let i = 0; i < files.length; i++) {
    await writeFileDurable(files[i].path, files[i].text);
    await hooks._afterFile?.(i);
  }
  await unlink(journal);
  await fsyncDir(dir);
}

/** Replay an interrupted commit. Idempotent: the journal holds full contents.
 *
 * A journal is data found on disk, so it is checked before
 * any write. `allowed(path)` must accept every target (the caller limits them
 * to its own files); a target that is a symlink, a malformed or unparseable
 * journal, or any refused path sets the whole journal aside as
 * commit-journal.rejected-<time>.json and nothing is written. Returns true
 * only when a valid journal was replayed.
 */
export async function recoverJournal(dir: string, allowed: (path: string) => boolean = () => false): Promise<boolean> {
  const journal = join(dir, JOURNAL);
  const setAside = async (): Promise<false> => {
    const aside = join(dir, `commit-journal.rejected-${Date.now()}.json`);
    // dated by when it was set aside (rename keeps the old time), so the 30-day clean-up counts from now
    await rename(journal, aside).then(() => utimes(aside, new Date(), new Date())).catch(() => undefined);
    return false;
  };
  let text: string;
  try {
    const st = await lstat(journal);
    if (!st.isFile() || st.size > JOURNAL_MAX_BYTES) return setAside(); // a directory, a link, or too large
    text = await readFile(journal, "utf-8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    return setAside();
  }
  let files: FileWrite[];
  try {
    const parsed = JSON.parse(text) as { files?: unknown };
    if (!Array.isArray(parsed.files) || parsed.files.length > JOURNAL_MAX_FILES) return setAside();
    files = parsed.files as FileWrite[];
  } catch {
    return setAside(); // torn or damaged journal (wrap/commit-journal.json): no file was written from it yet
  }
  for (const f of files) {
    if (!f || typeof f.path !== "string" || typeof f.text !== "string" || f.path.endsWith("/") || !allowed(f.path)) return setAside();
    // the target must be absent or a plain file (never a link, a directory or anything else)
    try { if (!(await lstat(f.path)).isFile()) return setAside(); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") return setAside(); }
  }
  for (const f of files) await writeFileDurable(f.path, f.text);
  await unlink(journal);
  await fsyncDir(dir);
  return true;
}
