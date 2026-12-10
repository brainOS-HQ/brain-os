// One read-modify-write of the decisions store under the cross-process
// "decisions" lock. Another process can't write between the read and the write.
import type { Decision } from "../schemas/decision.js";
import type { StorageAdapter } from "./adapter.js";
import { withFileLock } from "../utils/file-lock.js";

export interface DecisionMutation<T> {
  write: { entityId: string; decisions: Decision[]; changed?: Decision[] } | null;
  result: T;
}

export async function mutateDecisions<T>(
  storage: StorageAdapter,
  fn: (all: Decision[]) => DecisionMutation<T> | Promise<DecisionMutation<T>>,
): Promise<T> {
  return withFileLock("decisions", async () => {
    const { write, result } = await fn(await storage.getDecisions());
    if (write) await storage.putDecisions(write.entityId, write.decisions);
    return result;
  });
}
