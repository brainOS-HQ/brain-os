export interface PlanStep {
  id: string;
  description: string;
  status: "pending" | "active" | "done" | "skipped";
  evidence?: string | null;
  skipped_reason?: string | null;
  completed_at?: string | null;
}

export interface Entity {
  id: string;
  name: string;
  // Alternate names/nicknames the user might type for this entity. Used by
  // context_resolve to match an explicit mention to an entity when the spoken
  // name differs from `name` or the slugified `id`. Optional — absent on
  // entities created before context awareness shipped.
  aliases?: string[];
  type: string;
  status: string;
  mode: "active" | "parked" | "incubating" | "archived";
  mode_reason?: string | null;
  momentum: "high" | "medium" | "low" | "stalled";
  priority: "critical" | "high" | "medium" | "low";
  blocked: string | null;
  next_move: string;
  last_decision: string | null;
  evidence_of_progress: string | null;
  open_questions: string[];
  related_entities: string[];
  plan?: PlanStep[];
  metadata: Record<string, unknown>;
  created_at: string;
  last_updated: string;
  /** Server-written stamps: where and when each tracked text came from. */
  provenance?: import("../utils/provenance.js").Provenance;
}

export interface EntitySummary {
  id: string;
  name: string;
  type: string;
  mode: string;
  momentum: string;
  priority: string;
  blocked: string | null;
  next_move: string;
  staleness: string;
  last_updated: string;
  /** The newest decision's text at its current value, clipped; absent when none. */
  last_decision?: string;
}
