import { SAFETY_SCORE_PUBLICATION_AGE_REASON, type ApiDependencyMeta } from "@pharos/contracts/api-meta";
import { API_FRESHNESS_MAX_AGE_SEC, STRESS_SIGNALS_DEGRADED_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { FRESHNESS_RATIOS } from "@shared/lib/status-thresholds";
import type { DdrResponse } from "@shared/types/depeg-resolver";
import { buildCronFreshnessMeta, buildFreshnessMeta, type CronTimestampLookupResult } from "../lib/api-freshness";
import type { DewsPublishedGenerationResult } from "../lib/dews-publication-pointer";
import type { PegAnalyticsCacheLoadResult } from "../lib/peg-analytics-cache-decode";
import type { ActiveSafetyScoreIndex } from "../lib/safety-score-index";
import { SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC } from "../lib/safety-score-v9/consumer-freshness";
import { hasUsableStablecoinsPayload, type StablecoinsCacheLoadResult } from "../lib/stablecoins-cache";
import { COMPLIANCE_REVIEW_BUDGET_SEC } from "./compliance";
import type { SafetyPublicationStatus } from "./risk-check-assembly";

/**
 * Each dependency is graded by its owning route's freshness policy: the same
 * endpoint budget and policy identity that route hands to the shared helpers.
 */
interface DependencyPolicy {
  maxAgeSec: number;
  cacheKey: string;
  freshBudgetSec?: number;
  degradedBudgetSec?: number;
}

const STABLECOINS_POLICY: DependencyPolicy = { maxAgeSec: API_FRESHNESS_MAX_AGE_SEC.stablecoins, cacheKey: "stablecoins" };
const PEG_SUMMARY_POLICY: DependencyPolicy = { maxAgeSec: API_FRESHNESS_MAX_AGE_SEC.pegSummary, cacheKey: "peg-summary" };
const DEPEG_RESOLVER_POLICY: DependencyPolicy = {
  maxAgeSec: API_FRESHNESS_MAX_AGE_SEC.depegResolver,
  cacheKey: "depeg-resolver",
};
const DEX_LIQUIDITY_POLICY: DependencyPolicy = { maxAgeSec: API_FRESHNESS_MAX_AGE_SEC.dexLiquidity, cacheKey: "dex-liquidity" };
const REDEMPTION_BACKSTOPS_POLICY: DependencyPolicy = {
  maxAgeSec: API_FRESHNESS_MAX_AGE_SEC.redemptionBackstops,
  cacheKey: "redemption-backstops",
};
const STRESS_SIGNALS_POLICY: DependencyPolicy = {
  maxAgeSec: API_FRESHNESS_MAX_AGE_SEC.stressSignals,
  cacheKey: "dews",
  freshBudgetSec: API_FRESHNESS_MAX_AGE_SEC.stressSignals,
  degradedBudgetSec: STRESS_SIGNALS_DEGRADED_MAX_AGE_SEC,
};
const SAFETY_SCORE_POLICY: DependencyPolicy = {
  maxAgeSec: API_FRESHNESS_MAX_AGE_SEC.reportCards,
  cacheKey: "report-cards",
  freshBudgetSec: SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC,
  degradedBudgetSec: SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC * 2,
};
const COMPLIANCE_POLICY: DependencyPolicy = {
  maxAgeSec: COMPLIANCE_REVIEW_BUDGET_SEC,
  cacheKey: "compliance",
  freshBudgetSec: COMPLIANCE_REVIEW_BUDGET_SEC,
  degradedBudgetSec: COMPLIANCE_REVIEW_BUDGET_SEC * 2,
};

export interface GradedDependency {
  meta: ApiDependencyMeta;
  /** Kept beside the public verdict: dependency metadata carries only the fresh budget. */
  degradedBudgetSec: number | null;
}

function gradeDependency(
  policy: DependencyPolicy,
  updatedAt: number,
  nowSec: number,
  options: {
    generationId?: string | null;
    /** A producer-declared degradation that age alone would grade fresh. */
    degradedReason?: string | null;
    forced?: { status: ApiDependencyMeta["status"]; reason: string | null };
  } = {},
): GradedDependency {
  const freshness = buildFreshnessMeta(updatedAt, policy.maxAgeSec, policy.cacheKey, {
    assessedAt: nowSec,
    freshBudgetSec: policy.freshBudgetSec,
    degradedBudgetSec: policy.degradedBudgetSec,
  });
  const producerDegraded = freshness.status === "fresh" && options.degradedReason != null;
  const status = options.forced?.status ?? (producerDegraded ? "degraded" : freshness.status);
  const reason = options.forced
    ? options.forced.reason
    : freshness.ageSeconds == null
      ? `${policy.cacheKey}-future-timestamp`
      : producerDegraded
        ? options.degradedReason ?? null
        : freshness.status === "fresh"
          ? null
          : freshness.status === "degraded" && options.degradedReason != null
            ? options.degradedReason
            : `${policy.cacheKey}-${freshness.status}`;
  return {
    meta: {
      updatedAt: freshness.updatedAt,
      ageSeconds: freshness.ageSeconds,
      freshBudgetSec: freshness.freshBudgetSec,
      generationId: options.generationId ?? null,
      status,
      reason,
    },
    degradedBudgetSec: freshness.degradedBudgetSec,
  };
}

function unavailableDependency(
  policy: DependencyPolicy,
  reason: string,
  nowSec: number,
  generationId: string | null = null,
): GradedDependency {
  // The budget is the owning policy's, independent of any producer clock.
  const budget = buildFreshnessMeta(nowSec, policy.maxAgeSec, policy.cacheKey, {
    assessedAt: nowSec,
    freshBudgetSec: policy.freshBudgetSec,
    degradedBudgetSec: policy.degradedBudgetSec,
  });
  return {
    meta: {
      updatedAt: null,
      ageSeconds: null,
      freshBudgetSec: budget.freshBudgetSec,
      generationId,
      status: "unavailable",
      reason,
    },
    degradedBudgetSec: budget.degradedBudgetSec,
  };
}

/** Dated by the producer's confirmed output, as /api/depeg-events is; never the request clock. */
function gradeActiveDepegsDependency(
  clock: CronTimestampLookupResult,
  unavailableReason: string | null,
): GradedDependency {
  const freshness = buildCronFreshnessMeta(clock, API_FRESHNESS_MAX_AGE_SEC.depegEvents);
  const status = unavailableReason != null || freshness.status === "unknown" ? "unavailable" : freshness.status;
  return {
    meta: {
      updatedAt: freshness.updatedAt,
      ageSeconds: freshness.ageSeconds,
      freshBudgetSec: freshness.freshBudgetSec,
      generationId: null,
      status,
      reason: unavailableReason != null
        ? unavailableReason
        : "reason" in freshness && freshness.reason != null
          ? freshness.reason
          : freshness.status === "fresh" ? null : `depeg-events-${freshness.status}`,
    },
    degradedBudgetSec: freshness.degradedBudgetSec,
  };
}

export interface RiskCheckDependencySources {
  nowSec: number;
  safetyIndex: ActiveSafetyScoreIndex;
  safetyPublicationStatus: SafetyPublicationStatus;
  dewsPointer: DewsPublishedGenerationResult;
  dewsRowsReadOk: boolean;
  stablecoinsCache: StablecoinsCacheLoadResult;
  pegAnalytics: PegAnalyticsCacheLoadResult | { kind: "miss"; reason: string };
  activeDepegsClock: CronTimestampLookupResult;
  /** Null when the active depeg rows and their projections were both read. */
  activeDepegsUnavailableReason: string | null;
  ddr: { reason: string | null; snapshot: DdrResponse | null; view: DdrResponse | null; expired: boolean };
  dex: { readOk: boolean; cohortUpdatedAt: number | null; generationId: string | null };
  redemption: { ok: false } | { ok: true; run: { run_id: string; max_updated_at: number | null } };
  complianceUpdatedAt: number | null;
}

/** Per-producer dependency metadata (R3 / R4): each graded against its own budget. */
export function gradeRiskCheckDependencies(sources: RiskCheckDependencySources): Record<string, GradedDependency> {
  const { nowSec, safetyIndex, safetyPublicationStatus, dewsPointer, stablecoinsCache, pegAnalytics, ddr, dex, redemption } = sources;
  const safetySnapshot = safetyIndex.snapshot;
  const safetyDep = safetySnapshot
    ? gradeDependency(SAFETY_SCORE_POLICY, safetySnapshot.updatedAt, nowSec, {
        generationId: safetySnapshot.safetyScoreIdentity.publicationGenerationId,
        forced: safetyPublicationStatus === "current"
          ? { status: "fresh", reason: null }
          : safetyPublicationStatus === "held"
            ? { status: "degraded", reason: "v9-publication-held" }
            : { status: "stale", reason: SAFETY_SCORE_PUBLICATION_AGE_REASON },
      })
    : unavailableDependency(
        SAFETY_SCORE_POLICY,
        safetyIndex.kind === "error" ? safetyIndex.reason : "safety-score-unavailable",
        nowSec,
      );

  const dewsDep = dewsPointer.status === "ok" && sources.dewsRowsReadOk
    ? gradeDependency(STRESS_SIGNALS_POLICY, dewsPointer.computedAt, nowSec, {
        generationId: `dews:${dewsPointer.computedAt}`,
      })
    : unavailableDependency(
        STRESS_SIGNALS_POLICY,
        !sources.dewsRowsReadOk
          ? "dews-read-failed"
          : dewsPointer.status === "no-pointer"
            ? "dews-pointer-missing"
            : "dews-pointer-unavailable",
        nowSec,
      );

  const stablecoinsDep = !hasUsableStablecoinsPayload(stablecoinsCache)
    ? unavailableDependency(STABLECOINS_POLICY, stablecoinsCache.reason, nowSec)
    : stablecoinsCache.updatedAt != null
      ? gradeDependency(STABLECOINS_POLICY, stablecoinsCache.updatedAt, nowSec, {
          degradedReason: stablecoinsCache.kind === "degraded" ? stablecoinsCache.reason : null,
        })
      : unavailableDependency(STABLECOINS_POLICY, "missing-timestamp", nowSec);

  const pegAnalyticsDep = pegAnalytics.kind === "ok"
    ? gradeDependency(PEG_SUMMARY_POLICY, pegAnalytics.payload.computedAtSec, nowSec)
    : unavailableDependency(PEG_SUMMARY_POLICY, pegAnalytics.reason, nowSec);

  const ddrExpiresBudgetSec = ddr.snapshot
    ? Math.max(0, ddr.snapshot._meta.expiresAt - ddr.snapshot._meta.computedAt)
    : undefined;
  const ddrPolicy: DependencyPolicy = ddrExpiresBudgetSec != null
    ? {
        ...DEPEG_RESOLVER_POLICY,
        freshBudgetSec: Math.min(DEPEG_RESOLVER_POLICY.maxAgeSec * FRESHNESS_RATIOS.FRESH, ddrExpiresBudgetSec),
      }
    : DEPEG_RESOLVER_POLICY;
  const ddrDep = ddr.snapshot && ddr.view && ddr.reason == null
    ? gradeDependency(ddrPolicy, ddr.snapshot._meta.computedAt, nowSec, {
        generationId: ddr.snapshot._meta.snapshotGeneration != null ? String(ddr.snapshot._meta.snapshotGeneration) : null,
        degradedReason: ddr.expired
          ? "stale-cache"
          : ddr.view._meta.degraded ? (ddr.view._meta.degradedReason ?? "ddr-degraded") : null,
      })
    : unavailableDependency(DEPEG_RESOLVER_POLICY, ddr.reason ?? "ddr-unavailable", nowSec);

  const dexDep = dex.readOk && dex.cohortUpdatedAt != null
    ? gradeDependency(DEX_LIQUIDITY_POLICY, dex.cohortUpdatedAt, nowSec, { generationId: dex.generationId })
    : unavailableDependency(
        DEX_LIQUIDITY_POLICY,
        !dex.readOk ? "dex-liquidity-read-failed" : "dex-liquidity-empty",
        nowSec,
      );

  const redemptionDep = redemption.ok && redemption.run.max_updated_at != null
    ? gradeDependency(REDEMPTION_BACKSTOPS_POLICY, redemption.run.max_updated_at, nowSec, {
        generationId: redemption.run.run_id,
      })
    : unavailableDependency(
        REDEMPTION_BACKSTOPS_POLICY,
        redemption.ok ? "missing-timestamp" : "redemption-snapshot-unavailable",
        nowSec,
        redemption.ok ? redemption.run.run_id : null,
      );

  return {
    safetyScore: safetyDep,
    dews: dewsDep,
    stablecoins: stablecoinsDep,
    pegAnalytics: pegAnalyticsDep,
    activeDepegs: gradeActiveDepegsDependency(sources.activeDepegsClock, sources.activeDepegsUnavailableReason),
    ddr: ddrDep,
    dexLiquidity: dexDep,
    redemptionBackstops: redemptionDep,
    compliance: sources.complianceUpdatedAt == null
      ? unavailableDependency(COMPLIANCE_POLICY, "missing-review-date", nowSec)
      : gradeDependency(COMPLIANCE_POLICY, sources.complianceUpdatedAt, nowSec),
  };
}

export interface RiskCheckFreshnessSummary {
  dependencies: Record<string, ApiDependencyMeta>;
  allD1Fresh: boolean;
  overallStatus: "fresh" | "degraded" | "stale";
  nonFreshReasons: string[];
  /** The D1 dependency whose fresh runway (updatedAt + its own budget) ends first. */
  binding: (GradedDependency & { updatedAt: number; freshBudgetSec: number; validUntilSec: number }) | null;
}

/**
 * Every dependency but the in-memory compliance index is D1-backed. The one
 * whose fresh runway ends first sets the response clock and budget; the
 * oldest clock alone says nothing.
 */
export function summarizeRiskCheckFreshness(
  graded: Record<string, GradedDependency>,
  safetyPublicationStatus: SafetyPublicationStatus,
): RiskCheckFreshnessSummary {
  const dependencies: Record<string, ApiDependencyMeta> = Object.fromEntries(
    Object.entries(graded).map(([name, dep]) => [name, dep.meta]),
  );
  const d1Dependencies = Object.entries(graded).filter(([name]) => name !== "compliance").map(([, dep]) => dep);
  const allD1Fresh = d1Dependencies.every((dep) => dep.meta.status === "fresh")
    && safetyPublicationStatus === "current";
  const nonFreshReasons = Object.entries(dependencies)
    .filter(([, dep]) => dep.status !== "fresh")
    .map(([name, dep]) => `${name}:${dep.reason ?? dep.status}`);
  const anyStaleOrUnavailable = d1Dependencies.some((dep) => dep.meta.status === "stale" || dep.meta.status === "unavailable");

  let binding: RiskCheckFreshnessSummary["binding"] = null;
  for (const dep of d1Dependencies) {
    const { updatedAt, freshBudgetSec } = dep.meta;
    if (updatedAt == null || freshBudgetSec == null) continue;
    const validUntilSec = updatedAt + freshBudgetSec;
    if (validUntilSec < (binding?.validUntilSec ?? Infinity)) {
      binding = { ...dep, updatedAt, freshBudgetSec, validUntilSec };
    }
  }
  return {
    dependencies,
    allD1Fresh,
    overallStatus: allD1Fresh ? "fresh" : anyStaleOrUnavailable ? "stale" : "degraded",
    nonFreshReasons,
    binding,
  };
}
