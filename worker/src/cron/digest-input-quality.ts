/**
 * Unified digest input-quality registry.
 *
 * - `REGIME_CRITICAL_DEGRADED_SOURCES` invalidates an optimistic CALM regime
 *   or "nothing is wrong" risk-tape claim (ADR-28..35).
 * - `REGIME_CRITICAL_DIGEST_DEGRADED_SOURCES` escalates missing regime-critical
 *   collector families into operator watchdog conditions and weekly-recap
 *   degraded reasons.
 */
export const ACTIVE_DEPEGS_DEGRADED_SOURCE = "active-depegs-query";

export const REGIME_CRITICAL_DEGRADED_SOURCES: readonly string[] = [
  ACTIVE_DEPEGS_DEGRADED_SOURCE,
  "dews-published-generation",
  "dews-stress-query",
  "mint-burn-gauge-read",
  "mint-burn-gauge-unavailable",
  "mint-burn-gauge-missing",
  "mint-burn-gauge-malformed",
  "mint-burn-gauge-expired",
  "mint-burn-gauge-future-timestamp",
  "mint-burn-gauge-publication-scope-changed",
  "mint-burn-gauge-valuation-partial",
  "psi-unavailable",
];

export const REGIME_CRITICAL_DIGEST_DEGRADED_SOURCES = [
  ACTIVE_DEPEGS_DEGRADED_SOURCE,
  "psi-unavailable",
  "psi-contributors-query",
  "psi-contributors-stale",
  // Stablecoins supply. A non-ok cache fails the digest closed before an
  // edition is published, so a stale cache is the recorded supply failure.
  // `supply-current-unavailable` / `supply-prev-week-baseline` mark a partial
  // core cohort; they stay data-notes metadata rather than a standing alert.
  "stablecoins-cache-stale",
  "safety-canonical-snapshot",
  "source-load-failed",
] as const;

export function isWatchdogCriticalDigestDegradedSource(source: string): boolean {
  return (REGIME_CRITICAL_DIGEST_DEGRADED_SOURCES as readonly string[]).some(
    (key) => source === key || source.startsWith(`${key}:`),
  );
}
