import type { Entity } from "../schemas/entity.js";
import type { Decision } from "../schemas/decision.js";
import type { Pattern } from "../schemas/pattern.js";
import type { AuditEntry } from "../utils/audit.js";

/**
 * StorageAdapter — abstract interface for all Brain OS persistent state I/O.
 *
 * Tools depend on this interface rather than file-store.ts directly, allowing
 * the storage backend to be swapped (local JSON files, Cloudflare KV, D1, etc.)
 * without touching tool logic.
 */
export interface StorageAdapter {
  // --- Entities ---

  /** Read a single entity by id. Returns null if not found. */
  getEntity(id: string): Promise<Entity | null>;

  /** Persist an entity (create or overwrite). Local store: guarded by revs. */
  putEntity(id: string, data: Entity): Promise<void>;

  /**
   * Read→modify→write of one entity as a unit. The local store runs fn inside
   * the `entities` lock on the current file; adapters without it fall back to
   * get → fn → put (mutateEntity below).
   */
  mutateEntity?(id: string, fn: (current: Entity | null) => Promise<Entity | null> | Entity | null): Promise<Entity | null>;

  /** Run a tool's whole entity read→write as one unit (local store: under the `entities` lock). */
  entityTransaction?<T>(fn: () => Promise<T>): Promise<T>;

  /** List all stored entities. */
  listEntities(): Promise<Entity[]>;

  // --- Decisions ---

  /**
   * Read decisions, optionally filtered to a single entity.
   *
   * Decisions are stored in a single flat list (decisions.json). When
   * entityId is supplied, only decisions whose entity_id matches are returned.
   */
  getDecisions(entityId?: string): Promise<Decision[]>;

  /**
   * Persist the full decisions list for a given entity (replaces existing
   * decisions for that entity_id on write-through adapters).
   */
  putDecisions(entityId: string, data: Decision[]): Promise<void>;

  // --- Patterns ---

  /** Read all patterns (stored as a single array in patterns.json). */
  getPatterns(): Promise<Pattern[]>;

  /** Persist the full patterns array. */
  putPatterns(data: Pattern[]): Promise<void>;

  // --- Sessions ---

  /** Persist an arbitrary session record by session id. */
  putSession(id: string, data: unknown): Promise<void>;

  /** Optional (local file store): one session record by id, or null. Read by the scope guard's session rule. */
  getSession?(id: string): Promise<unknown | null>;

  // --- Audit log ---

  /** Append a single audit entry to the audit log. */
  appendAudit(entry: AuditEntry): Promise<void>;

  /**
   * Read the raw audit log content (newline-delimited JSON).
   * Returns null when the log does not exist yet.
   */
  readAuditLog(): Promise<string | null>;
}

/**
 * ToolContext — passed into every tool handler so it can reach storage without
 * importing file-store.ts directly.
 */
export interface ToolContext {
  storage: StorageAdapter;
  /** Set only when a connector (not a local session) is calling. The npm package never sets it. */
  source?: string;
  /**
   * Strict project scope guard: the session's folder state,
   * resolved from the client's roots (else the working folder) by
   * src/utils/session-project.ts. Set by the stdio entry (src/index.ts);
   * absent = no scope guard (today's behaviour).
   */
  sessionProject?: () => Promise<{ status: import("../utils/scope-notices.js").SessionStatus; entityId?: string; projects?: string[] }>;
}

/**
 * The one entity read→modify→write. fn gets the current entity (null when
 * missing) and returns the new one, or null to write nothing. Locally this is
 * atomic under the `entities` lock; elsewhere it is get → fn → put.
 */
export async function mutateEntity(
  storage: StorageAdapter,
  id: string,
  fn: (current: Entity | null) => Promise<Entity | null> | Entity | null,
): Promise<Entity | null> {
  if (storage.mutateEntity) return storage.mutateEntity(id, fn);
  const out = await fn(await storage.getEntity(id));
  if (out) await storage.putEntity(id, out);
  return out;
}

/** A tool's entity read→modify→write as one unit; stores without a lock just run fn. */
export function entityTransaction<T>(storage: StorageAdapter, fn: () => Promise<T>): Promise<T> {
  return storage.entityTransaction ? storage.entityTransaction(fn) : fn();
}
