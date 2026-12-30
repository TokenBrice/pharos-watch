/**
 * How hard the evidence failed. `OPERATOR_WATCHES` decides whether a section
 * tiers on it (ADR-32); an omitted severity always takes the louder tier.
 */
export type OperatorWatchSeverity = "error" | "degraded";

export interface OperatorWatchEvidenceCondition {
  id: string;
  label?: string;
  active: boolean;
  /** This condition's evidence could not be measured this run: keep its prior state. */
  unknown?: boolean;
  severity?: OperatorWatchSeverity;
}

/**
 * Operator conditions share the producer transition state. Producer keys are
 * bare job names; every other section prefixes its key with `<section>:` so a
 * condition that disappears (a recovered detail write, a released hold) is
 * reported as recovered instead of silently dropped.
 */
export interface OperatorWatchCondition {
  section: OperatorWatchSection;
  /** Stable identity within the section (job name, coin id, rule name). */
  id: string;
  /** Operator-facing detail; defaults to `id`. */
  label?: string;
  active: boolean;
  /** This condition's evidence could not be read this run: keep its prior state. */
  unknown?: boolean;
  /** Point-in-time generation events notify on raise only; disappearing is not a recovery. */
  entryOnly?: boolean;
  severity?: OperatorWatchSeverity;
}

export type OperatorWatchSection = "producer" | "detail-write" | "dependency" | "safety-publication" | "supply" | "canary" | "probe" | "fx-rates" | "daily-lane" | "producer-quality" | "psi-daily-coverage" | "blacklist-config" | "mint-burn-config" | "api-key-expiry";
