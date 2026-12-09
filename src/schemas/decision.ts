/**
 * Decision fields set only by the local server, never
 * by a caller as proof.
 */
export const DECISION_LOCAL_ONLY_FIELDS = ["origin", "words", "why_words", "verbatim", "source", "recorded_by", "said_at"] as const;

/**
 * A standing rule. Set only by the person's typed yes in `brain-os rules` (rule_set only stages);
 * delivered only while its proof in wrap/rule-proofs.json matches. Local-owned
 * in sync: a pull never creates, changes or erases it.
 */
export interface StandingRule {
  scope: "everywhere" | "project";
  /** The one line shown in the index: the user's words, at most 160 characters. */
  line: string;
  set_by: "owner";
  set_at: string;
}

export interface Decision {
  id: string;
  date: string;
  entity_id: string;
  type?: "product_direction" | "architecture" | "scope" | "priority" | "kill_park" | "monetization" | "brand";
  decision: string;
  why: string;
  alternatives?: Array<{
    option: string;
    rejected_because: string;
  }>;
  chosen_direction?: string;
  // The conditions that made this decision true. A decision is only usable over
  // time if the system knows the premises behind it — if the assumptions still
  // hold, the decision likely still holds.
  assumptions?: string[];
  // Condition-based review triggers ("what would make this false"). Distinct from
  // review_date (a time trigger): these are the situations that should reopen the
  // decision. decision_check matches proposed actions against these to nominate a
  // decision for review rather than blindly enforcing it.
  invalidate_if?: string[];
  proof_action?: string;
  /** A standing rule (see StandingRule). */
  rule?: StandingRule;
  /**
   * Never set by this package. Read only, so a decision marked private by
   * another tool on a shared store stays out of `everywhere` rules.
   */
  private?: boolean;
  review_date: string;
  /** Who said it (set by the server, never accepted from a caller as proof), as code proved it: "human" only with a transcript proof (or the user's yes to a held item). */
  origin?: "human" | "agent";
  /** The user's sentence, exact except screened spans ("[held: …]"). */
  words?: string;
  /** The user's reason in their own words, when found in their message. */
  why_words?: string;
  /** "verified": the words were found in the user's own message in the transcript. */
  verbatim?: "verified";
  /** Where: session, byte offset, sha256 of the folded quote (never transcript text). */
  source?: { session_id: string; offset: number; quote_sha256: string; key: string };
  /** "live", "wrap-recovery" or "staged-answer". */
  recorded_by?: "live" | "wrap-recovery" | "staged-answer";
  /** When the user said it (the transcript entry's time). */
  said_at?: string;
  status: "active" | "superseded" | "archived";
  superseded_by?: string | null;
  evidence_appended?: Array<{
    date: string;
    note: string;
  }>;
}
