import { hasCurrentPendingClosureVerdict, sustainedSingleSourcePendingSince, type PendingDepegRow } from "./depeg-pending";
import { CANARY_METADATA_BUDGET, degradedResult, errorResult, failedResult, okResult, unavailableResult } from "./canary-check-results";
import {
  DEX_FRESHNESS_SEC,
  DEX_PROTOCOL_SOURCE_FRESHNESS_SEC,
  DEX_PRICE_CHECK_DEPEG_MIN_TVL_USD,
} from "@shared/lib/depeg-operational-config";
import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import { PSI_ELIGIBLE_META_BY_ID, PSI_HISTORICAL_IDS } from "@shared/lib/psi-eligible";
import { WORKER_ACTIVE_IDS, WORKER_FROZEN_IDS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { DEPEG_BLIND_EVENT_STRUCTURAL_REVIEW_MAX_AGE_SEC, STATUS_DEPEG_DETECTION_THRESHOLDS } from "@shared/lib/status-thresholds";
import { OperationalReviewDurabilitySchema } from "@shared/types/live-reserves";
import { getReferenceMarket, getReferenceMarketClosureStart, isMetalMarketClosed, type ReferenceMarket } from "@shared/lib/reference-market-hours";
import { z } from "zod";
import {
  getDepegRecoveryThresholdBps,
  getDepegThresholdBps,
} from "./depeg-threshold-policy";
import {
  collectDexProtocolCorroborations,
  isExtremeMovePending,
  type DexPoolSource,
} from "./depeg-helpers";
import {
  DDR_REPAIR_TASK_ACTIVE_STATE_SQL,
  DDR_REPAIR_TASK_KIND,
} from "./repair-tasks";
import {
  freshDepegDeadBandNotices,
  DEPEG_CENSUS_PRODUCER_JOB,
  loadDepegCensusRuns,
} from "./depeg-ledger-clock";
import { runWithOverloadRetry } from "./d1-overload-retry";
import { getDexPriceSourceEntries } from "./depeg-trust-policy";
import type { DepegObservationCensus } from "./depeg-detection-types";
import { resolveStablecoinMarketHours, resolveStablecoinPriceGapReviews } from "./stablecoin-publication-coverage";
import { PSI_HISTORICAL_PRICE_GAP_REVIEWS, STABLECOIN_PRICE_GAP_REVIEWS, type StablecoinPriceGapReview } from "./stablecoin-publication-reviews";

/** Closure start per asset a closed reference market holds at `observedAt`, or held until less than `graceSec` before it. */
function referenceMarketHeld(observedAt: number, graceSec: number): Map<string, number> {
  const since = (market: ReferenceMarket) =>
    getReferenceMarketClosureStart(market, observedAt) ?? getReferenceMarketClosureStart(market, observedAt - graceSec);
  const byMarket = { metal: since("metal"), fx: since("fx") };
  const held = new Map<string, number>();
  for (const meta of PSI_ELIGIBLE_META_BY_ID.values()) {
    const market = getReferenceMarket(meta.flags.pegCurrency);
    const start = market == null ? null : byMarket[market];
    if (start != null) held.set(meta.id, start);
  }
  return held;
}

function unavailableShare(census: { eligibleCount: number; unavailableCount: number }): number | null {
  return census.eligibleCount > 0 ? census.unavailableCount / census.eligibleCount : null;
}

const NO_PARITY_QUOTE_REVIEW_MAX_AGE_SEC = 7 * 86_400;
export const DEPEG_NO_PARITY_QUOTE_REVIEWS: readonly StablecoinPriceGapReview[] = [
  {
    stablecoinId: "susd-solayer",
    owner: "ops",
    reason: "Re-reviewed 2026-12-24 10:43 UTC. The published sUSD mark comes from protocol-redeem alone (upstream clock 09:16:36 UTC). The four sync-stablecoins censuses from 09:47 to 10:31 UTC list susd-solayer as primary-unusable with observedNonParityProtocolRedeem: true. That mark was the token's interest multiplier (1.1814). From this release it is the fixed payout in the program's sunset account, 1.147624 USDC per raw token (Solana slot 485368360, two operators). Both are values per raw token, not market quotes against $1, and no comparable market quote is admitted. Self-serve withdrawals end 2026-12-31. Solayer announced manual processing thereafter. Ops retains the separate holder-exit and freeze decision under #2340 due 2027-01-02.",
    sources: [
      "https://api.pharos.watch/api/stablecoins",
      "https://solscan.io/account/EtKFLi9f8HnUpDbc9y8KeaA1dbYeYgUq34ruAJ9P2cZh",
      "https://x.com/solayer_labs/status/2080010441087222114",
      "https://github.com/TokenBrice/pharos-watch/issues/2340",
    ],
    reviewedAt: Date.UTC(2026, 11, 24, 10, 43) / 1000,
    expiresAt: Date.UTC(2026, 11, 31, 10, 43) / 1000,
  },
];

/** Operator completeness only: source facts never acknowledge detection or event blindness. */
export function assessDepegObservationGaps(census: DepegObservationCensus, observedAt: number) {
  const acknowledgedUnavailableIds = {
    reviewedNominalReference: [] as string[],
    scheduledMarketClosure: [] as string[],
    reviewedPriceGap: [] as string[],
    noParityQuoteByDesign: [] as string[],
  };
  // A reference-market closure holds FX and metal pegs by schedule (metal hours contain FX hours):
  // acknowledged by count, and only
  // when the census clock is inside a closure, so an off-schedule hold stays actionable.
  const marketClosedCount = isMetalMarketClosed(census.evaluatedAt)
    ? census.reasonCounts["reference-market-closed"] ?? 0
    : 0;
  const reasonCounts: DepegObservationCensus["reasonCounts"] = { ...census.reasonCounts };
  if (marketClosedCount > 0) delete reasonCounts["reference-market-closed"];
  // Only primary-unusable gaps can be acknowledged by identity; a census without any has nothing to acknowledge.
  // The producer names every gap class but lists primary-unusable first, so a cap that truncates only other
  // classes leaves acknowledgement complete; legacy censuses carry primary-unusable identities only.
  const primaryUnusableCount = census.reasonCounts["primary-unusable"] ?? 0;
  const assets = census.unavailableAssets ?? (primaryUnusableCount === 0 ? [] : undefined);
  const primaryAssets = assets?.filter((asset) => asset.reason === "primary-unusable");
  const listedByReason = new Map<string, number>();
  for (const asset of assets ?? []) listedByReason.set(asset.reason, (listedByReason.get(asset.reason) ?? 0) + 1);
  const unavailableIdsComplete = !census.unavailableIdsDropped
    && [...listedByReason].every(([reason, listed]) =>
      listed <= (census.reasonCounts[reason as keyof DepegObservationCensus["reasonCounts"]] ?? 0))
    && assets != null && primaryAssets != null && primaryAssets.length === primaryUnusableCount
    && (census.unavailableIdsTruncated !== true || assets.length > primaryAssets.length)
    && new Set(assets.map((asset) => asset.id)).size === assets.length;
  if (!unavailableIdsComplete) {
    return { unavailableIdsComplete: false, acknowledgedUnavailableCount: marketClosedCount,
      actionableUnavailableCount: census.unavailableCount - marketClosedCount, acknowledgedUnavailableIds,
      actionableUnavailableIds: null, actionableReasonCounts: reasonCounts };
  }
  const ids = primaryAssets!.map((asset) => asset.id);
  const marketHours = resolveStablecoinMarketHours(ids, census.evaluatedAt);
  const reviews = resolveStablecoinPriceGapReviews(ids, observedAt, [
    ...STABLECOIN_PRICE_GAP_REVIEWS.filter((review) => WORKER_ACTIVE_IDS.has(review.stablecoinId)),
    ...PSI_HISTORICAL_PRICE_GAP_REVIEWS.filter((review) => PSI_HISTORICAL_IDS.has(review.stablecoinId)),
  ]);
  const noParityQuoteReviews = resolveStablecoinPriceGapReviews(ids, observedAt, DEPEG_NO_PARITY_QUOTE_REVIEWS.filter(
    (review) => review.expiresAt - review.reviewedAt <= NO_PARITY_QUOTE_REVIEW_MAX_AGE_SEC,
  ));
  const actionableUnavailableIds: string[] = [];
  for (const asset of assets) {
    // Market-closed gaps are acknowledged by count above, never re-listed as actionable.
    if (asset.reason === "reference-market-closed" && marketClosedCount > 0) continue;
    if (asset.reason === "primary-unusable") {
      if (asset.reviewedNominalReference) {
        acknowledgedUnavailableIds.reviewedNominalReference.push(asset.id);
        continue;
      }
      if (marketHours.alertSuppressedIds.has(asset.id)) {
        acknowledgedUnavailableIds.scheduledMarketClosure.push(asset.id);
        continue;
      }
      if (reviews.activeById.has(asset.id)) {
        acknowledgedUnavailableIds.reviewedPriceGap.push(asset.id);
        continue;
      }
      if (asset.observedNonParityProtocolRedeem === true && noParityQuoteReviews.activeById.has(asset.id)) {
        acknowledgedUnavailableIds.noParityQuoteByDesign.push(asset.id);
        continue;
      }
    }
    actionableUnavailableIds.push(asset.id);
  }
  const acknowledgedIdCount = Object.values(acknowledgedUnavailableIds).reduce((sum, list) => sum + list.length, 0);
  const actionableReasonCounts = reasonCounts;
  if (primaryUnusableCount > acknowledgedIdCount) {
    actionableReasonCounts["primary-unusable"] = primaryUnusableCount - acknowledgedIdCount;
  } else {
    delete actionableReasonCounts["primary-unusable"];
  }
  const acknowledgedUnavailableCount = acknowledgedIdCount + marketClosedCount;
  return { unavailableIdsComplete, acknowledgedUnavailableIds, actionableUnavailableIds, actionableReasonCounts,
    acknowledgedUnavailableCount, actionableUnavailableCount: census.unavailableCount - acknowledgedUnavailableCount };
}

/**
 * The detection census is computed per run and stamped with
 * `capabilities.depegPipeline`; a run that evaluates almost no assets is
 * otherwise indistinguishable from a healthy one. Two consecutive censuses
 * above the unavailable share degrade, so one noisy run is not a finding.
 */
export async function checkDepegDetectionCensus(db: D1Database, observedAt: number) {
  try {
    const runs = await loadDepegCensusRuns(db);
    const maxAgeSec = CRON_INTERVALS[DEPEG_CENSUS_PRODUCER_JOB] * STATUS_DEPEG_DETECTION_THRESHOLDS.ledgerMaxAgeIntervals;
    if (runs.length === 0) {
      return failedResult("depeg-census-source-missing", { producerJob: DEPEG_CENSUS_PRODUCER_JOB, maxAgeSec });
    }
    const latest = runs.find((run) => run.pipelineSucceeded);
    if (latest?.census == null) {
      const run = latest ?? runs[0];
      const metadata = {
        producerJob: DEPEG_CENSUS_PRODUCER_JOB,
        latestRunAt: run.runStartedAt,
        unavailableReason: run.unavailableReason,
        maxAgeSec,
      };
      return latest ? failedResult("depeg-census-invalid", metadata) : degradedResult("depeg-census-missing", metadata);
    }
    const prior = runs.find((run) => run.pipelineSucceeded && run.runStartedAt < latest.runStartedAt);
    const census = latest.census;
    const ageSec = Math.max(0, observedAt - latest.runStartedAt);
    const share = unavailableShare(census);
    const priorShare = prior?.census == null ? null : unavailableShare(prior.census);
    const gaps = assessDepegObservationGaps(census, observedAt);
    const priorGaps = prior?.census == null ? null : assessDepegObservationGaps(prior.census, observedAt);
    const actionableShare = unavailableShare({ eligibleCount: census.eligibleCount, unavailableCount: gaps.actionableUnavailableCount });
    const priorActionableShare = prior?.census == null || priorGaps == null ? null
      : unavailableShare({ eligibleCount: prior.census.eligibleCount, unavailableCount: priorGaps.actionableUnavailableCount });
    const metadata = {
      producerJob: DEPEG_CENSUS_PRODUCER_JOB,
      runStartedAt: latest.runStartedAt,
      censusEvaluatedAt: census.evaluatedAt,
      ageSec,
      maxAgeSec,
      eligibleCount: census.eligibleCount,
      observedCount: census.observedCount,
      unavailableCount: census.unavailableCount,
      belowFloorCount: census.belowFloorCount,
      reasonCounts: census.reasonCounts,
      unavailableShare: share,
      priorUnavailableShare: priorShare,
      ...gaps,
      actionableUnavailableShare: actionableShare,
      priorActionableUnavailableShare: priorActionableShare,
      priorRunStartedAt: prior?.runStartedAt ?? null,
    };
    if (ageSec > maxAgeSec) {
      return degradedResult(`depeg detection census is ${ageSec}s old`, metadata);
    }
    if (
      actionableShare != null && priorActionableShare != null
      && actionableShare > STATUS_DEPEG_DETECTION_THRESHOLDS.unavailableShareMax
      && priorActionableShare > STATUS_DEPEG_DETECTION_THRESHOLDS.unavailableShareMax
    ) {
      return degradedResult(
        `depeg observation actionable unavailable for ${gaps.actionableUnavailableCount}/${census.eligibleCount} eligible assets in two consecutive runs`,
        metadata,
      );
    }
    return okResult(metadata);
  } catch (error) {
    return unavailableResult(error);
  }
}

interface PendingConfirmationSummaryRow {
  severe_recent: number | null;
}

/**
 * Pending candidates are deleted with an outcome and never create a
 * `depeg_events` row, so an expired extreme move or a row that outlives the
 * dynamic expiry limit for its reason is the only evidence that the
 * confirmation stage stopped promoting. Base-window counts stay metadata: a
 * candidate may legitimately wait for the extended or severe limit.
 */
export async function checkDepegPendingConfirmation(db: D1Database, observedAt: number) {
  try {
    const baseExpirySec = STATUS_DEPEG_DETECTION_THRESHOLDS.pendingBaseMaxAgeSec;
    const extendedExpirySec = STATUS_DEPEG_DETECTION_THRESHOLDS.pendingExtendedMaxAgeSec;
    const severeExpirySec = STATUS_DEPEG_DETECTION_THRESHOLDS.pendingSevereMaxAgeSec;
    const sustainedSingleSourceExpirySec = STATUS_DEPEG_DETECTION_THRESHOLDS.pendingSustainedSingleSourceMaxAgeSec;
    const stalledGraceSec =
      CRON_INTERVALS["sync-stablecoins"] * STATUS_DEPEG_DETECTION_THRESHOLDS.pendingStalledGraceIntervals;
    const summary = await runWithOverloadRetry(() =>
      db
        .prepare(
          `SELECT /* pharos:depeg-pending-confirmation-canary */
             (SELECT COUNT(*) FROM depeg_pending_outcomes
               WHERE outcome = 'unconfirmed-severe' AND outcome_at >= ?) AS severe_recent`,
        )
        .bind(observedAt - STATUS_DEPEG_DETECTION_THRESHOLDS.unconfirmedSevereLookbackSec)
        .first<PendingConfirmationSummaryRow>(),
    );
    if (!summary || !Number.isInteger(summary.severe_recent)) {
      return failedResult("depeg-pending-aggregate-unavailable");
    }
    const pending = await loadPendingCandidates(db);
    const olderThanBase = pending.filter((row) => row.first_seen_at <= observedAt - baseExpirySec);
    const held = referenceMarketHeld(observedAt, 0);
    const heldByConfirmation = (row: PendingDepegRow) => {
      const since = held.get(row.stablecoin_id);
      const at = row.reference_market_held_at;
      return since != null && hasCurrentPendingClosureVerdict(row) && !isExtremeMovePending(row.reason) && at != null && Number.isSafeInteger(at) &&
        at >= Math.max(since, row.first_seen_at, observedAt - stalledGraceSec) && at <= observedAt &&
        row.first_seen_at >= since - extendedExpirySec - stalledGraceSec;
    };
    const stalled = pending.filter((row) => {
      const sustainedSince = sustainedSingleSourcePendingSince(row, observedAt, stalledGraceSec);
      const limitSec = sustainedSince !== null
        ? sustainedSingleSourceExpirySec
        : isExtremeMovePending(row.reason)
          ? severeExpirySec
          : extendedExpirySec;
      return !heldByConfirmation(row) && (sustainedSince ?? row.first_seen_at) < observedAt - limitSec - stalledGraceSec;
    });
    const oldestFirstSeen = pending[0]?.first_seen_at ?? null;
    const metadata = {
      pendingCount: pending.length,
      oldestPendingAgeSec: oldestFirstSeen == null ? null : Math.max(0, observedAt - oldestFirstSeen),
      olderThanBaseExpiryCount: olderThanBase.length,
      stalledExpiredCount: stalled.length,
      ...(held.size > 0 && { referenceMarketHeldCount: pending.filter(heldByConfirmation).length }),
      unconfirmedSevereRecent: Number(summary.severe_recent),
      unconfirmedSevereLookbackSec: STATUS_DEPEG_DETECTION_THRESHOLDS.unconfirmedSevereLookbackSec,
      baseExpirySec,
      extendedExpirySec,
      severeExpirySec,
      sustainedSingleSourceExpirySec,
      stalledGraceSec,
      pending: olderThanBase.slice(0, 10).map((row) => ({
        stablecoinId: row.stablecoin_id,
        ageSec: Math.max(0, observedAt - row.first_seen_at),
      })),
    };
    if (Number(summary.severe_recent) > 0) {
      return errorResult(
        `${summary.severe_recent} extreme-move candidate(s) expired unconfirmed in the last ` +
          `${Math.round(STATUS_DEPEG_DETECTION_THRESHOLDS.unconfirmedSevereLookbackSec / 3600)}h without a public depeg event`,
        metadata,
      );
    }
    if (stalled.length > 0) {
      return errorResult(
        `${stalled.length} depeg candidate(s) outlived every dynamic expiry limit`,
        metadata,
      );
    }
    return okResult(metadata);
  } catch (error) {
    return unavailableResult(error);
  }
}

async function loadPendingCandidates(db: D1Database): Promise<PendingDepegRow[]> {
  const rows = await runWithOverloadRetry(() =>
    db
      .prepare(
        `SELECT /* pharos:depeg-pending-aged-candidates */ *
         FROM depeg_pending
         ORDER BY first_seen_at ASC`,
      )
      .all<PendingDepegRow>(),
  );
  return rows.results ?? [];
}

interface DdrUnsealedRow {
  incident_key: string;
  eligible_at: number;
  total_count: number | null;
}

/**
 * A sealed prediction is the only public DDR output for an eligible incident.
 * Reading lock state (not run metadata) catches every cause of a missed seal —
 * a failed promotion-clock read, a crash between seal and publication, or a
 * future regression — and the grace window keeps one transient run quiet.
 * Health deferrals and quarantined events are excluded: each is an intentional
 * non-seal owned by the run's own degraded/quarantine alert.
 */
export async function checkDdrEligibleUnsealed(db: D1Database, observedAt: number) {
  try {
    const graceSec = CRON_INTERVALS["compute-depeg-resolver"] * STATUS_DEPEG_DETECTION_THRESHOLDS.ddrUnsealedGraceIntervals;
    const rows = await runWithOverloadRetry(() =>
      db
        .prepare(
          `SELECT /* pharos:ddr-eligible-unsealed-canary */
             ls.incident_key, ls.eligible_at, COUNT(*) OVER () AS total_count
           FROM depeg_resolver_prediction_lock_state ls
           JOIN depeg_resolver_incidents i ON i.incident_key = ls.incident_key
           JOIN depeg_resolver_incident_policy_membership m ON m.incident_key = i.incident_key
           JOIN depeg_events e ON e.id = i.current_event_id
           LEFT JOIN depeg_resolver_public_predictions p ON p.incident_key = ls.incident_key
           WHERE i.incident_state = 'active'
             AND m.policy_universe_included = 1
             AND e.ended_at IS NULL
             AND ls.last_state != 'lock_deferred'
             AND ls.eligible_at <= ?
             AND p.id IS NULL
             AND NOT EXISTS (
               SELECT 1 FROM worker_repair_tasks
               WHERE kind = ?
                 AND subject_id = CAST(e.id AS TEXT)
                 AND ${DDR_REPAIR_TASK_ACTIVE_STATE_SQL}
             )
           ORDER BY ls.eligible_at ASC
           LIMIT 50`,
        )
        .bind(observedAt - graceSec, DDR_REPAIR_TASK_KIND)
        .all<DdrUnsealedRow>(),
    );
    const unsealed = rows.results ?? [];
    const unsealedCount = unsealed.length === 0 ? 0 : unsealed[0].total_count;
    if (unsealedCount == null || !Number.isInteger(unsealedCount)) {
      return failedResult("ddr-unsealed-aggregate-unavailable");
    }
    const oldestEligibleAt = unsealed[0]?.eligible_at ?? null;
    const oldestAgeSec = oldestEligibleAt == null ? null : Math.max(0, observedAt - oldestEligibleAt);
    const metadata = {
      unsealedCount,
      oldestEligibleAt,
      oldestAgeSec,
      graceSec,
      maxAgeSec: STATUS_DEPEG_DETECTION_THRESHOLDS.ddrUnsealedMaxAgeSec,
      incidents: unsealed.slice(0, 10).map((row) => ({
        incidentKey: row.incident_key,
        ageSec: Math.max(0, observedAt - row.eligible_at),
      })),
    };
    if (unsealedCount === 0) return okResult(metadata);
    if (oldestAgeSec != null && oldestAgeSec > STATUS_DEPEG_DETECTION_THRESHOLDS.ddrUnsealedMaxAgeSec) {
      return errorResult(
        `${unsealedCount} eligible DDR incident(s) unsealed; oldest ${oldestAgeSec}s past eligibility`,
        metadata,
      );
    }
    return degradedResult(`${unsealedCount} eligible DDR incident(s) have no sealed prediction`, metadata);
  } catch (error) {
    return unavailableResult(error);
  }
}

const DEPEG_BLIND_EVENT_REVIEW_MAX_AGE_SEC = 14 * 86_400;
const reviewClockSchema = z.number().int().positive().max(8_640_000_000_000);
export const DepegBlindEventReviewSchema = z.object({
  eventId: z.number().int().positive(),
  stablecoinId: z.string().refine((id) => WORKER_ACTIVE_IDS.has(id)),
  owner: z.literal("ops"),
  reason: z.string().trim().min(1),
  durability: OperationalReviewDurabilitySchema.optional(),
  sources: z.array(z.string().url().startsWith("https://")).min(1),
  reviewedAt: reviewClockSchema,
  expiresAt: reviewClockSchema,
}).refine((review) => review.expiresAt > review.reviewedAt
  && review.expiresAt - review.reviewedAt <= (review.durability === "structural"
    ? DEPEG_BLIND_EVENT_STRUCTURAL_REVIEW_MAX_AGE_SEC
    : DEPEG_BLIND_EVENT_REVIEW_MAX_AGE_SEC));

/** O2: acknowledge only operator blind-coverage findings, never depeg evidence or lifecycle. */
export const DEPEG_BLIND_EVENT_REVIEWS: readonly z.infer<typeof DepegBlindEventReviewSchema>[] = [
  {
    eventId: 91042, stablecoinId: "pathusd-bridge", owner: "ops",
    reason: "Re-reviewed 2026-12-19 13:03 UTC. Event 91042 remained open and blind at 12:54:07 UTC (blindAge 2,690,501s). CoinGecko single-source $0.999929 (-1 bp) requires confirmation. Seven Tempo contributors ($27,275,270, aggregate $0.99979) share one cg_onchain family observed at 00:10:52 UTC, outside the 2,100-second budget and short of two families.",
    sources: ["https://api.pharos.watch/api/stablecoins", "https://api.pharos.watch/api/peg-summary", "https://api.pharos.watch/api/dex-liquidity", "https://api.pharos.watch/api/depeg-events?active=true"],
    reviewedAt: Date.UTC(2026, 11, 19, 13, 3) / 1000, expiresAt: Date.UTC(2027, 0, 2, 13, 3) / 1000,
  },
  {
    eventId: 90793, stablecoinId: "xagm-matrixdock", owner: "ops",
    reason: "Re-reviewed 2026-12-19 13:03 UTC. Event 90793 remained open and blind at 12:54:07 UTC (blindAge 6,644,212s). CoinGecko single-source $44.521149 (+36 bps displayed) requires confirmation. Ethereum Uniswap v3 ($43.845227 at 12:09:36 UTC) contributes $77,989 in one cg_onchain family, below the $1M/two-family floor and outside the 2,100-second budget.",
    sources: ["https://api.pharos.watch/api/stablecoins", "https://api.pharos.watch/api/peg-summary", "https://api.pharos.watch/api/dex-liquidity", "https://api.pharos.watch/api/depeg-events?active=true"],
    reviewedAt: Date.UTC(2026, 11, 19, 13, 3) / 1000, expiresAt: Date.UTC(2027, 0, 2, 13, 3) / 1000,
  },
  {
    eventId: 90804, stablecoinId: "wars-argentine-peso", owner: "ops",
    reason: "Re-reviewed 2026-12-19 13:03 UTC. Event 90804 remained open and blind at 12:54:07 UTC (blindAge 5,738,831s). CoinGecko single-source $0.000573779 (-654 bps) requires confirmation. Three Uniswap v4 contributors ($342,825, aggregate $0.000574477) share one cg_onchain family at 00:06:56 UTC, below the $1M/two-family floor and outside the 2,100-second budget.",
    sources: ["https://api.pharos.watch/api/stablecoins", "https://api.pharos.watch/api/peg-summary", "https://api.pharos.watch/api/dex-liquidity", "https://api.pharos.watch/api/depeg-events?active=true"],
    reviewedAt: Date.UTC(2026, 11, 19, 13, 3) / 1000, expiresAt: Date.UTC(2027, 0, 2, 13, 3) / 1000,
  },
  {
    eventId: 91037, stablecoinId: "usdr-rise", owner: "ops",
    reason: "Re-reviewed 2026-12-24 18:58 UTC. Owner ruling DEC-20261224-6 keeps event 91037 and marks it as caused by the Pharos price source, not by the market. It remained open and blind at 18:45:13 UTC (blindAge 4,105,716s). The DefiLlama contract fallback $1.012435 (+124 bps) requires confirmation; it equals M held per USDR and includes yield owed to the RISE operational Safe. DEX reports missing-price; one family (cg_onchain, $3,312) is below the $1M/two-family floor. USDR now inherits M's single-source quote ($0.999424 at 18:45:42 UTC), so the event can close after 24 hours of continuous in-band observations.",
    sources: ["https://api.pharos.watch/api/stablecoins", "https://api.pharos.watch/api/peg-summary", "https://api.pharos.watch/api/dex-liquidity", "https://api.pharos.watch/api/depeg-events?active=true"],
    reviewedAt: Date.UTC(2026, 11, 24, 18, 58) / 1000, expiresAt: Date.UTC(2027, 0, 7, 18, 58) / 1000,
  },
  {
    eventId: 90807, stablecoinId: "xaum-matrixdock", owner: "ops",
    reason: "Re-reviewed 2026-12-19 13:03 UTC. Event 90807 remained open and blind at 12:54:07 UTC (blindAge 2,637,365s). CoinGecko single-source $3,653.72 (+2 bps displayed) requires confirmation. Only cg_onchain supplies priced TVL ($655,508), below $1M. BSC PancakeSwap $3,607.17, BSC Uniswap v4 $4,723.88 and Ethereum Uniswap v3 $3,669.42 diverge at 00:06:56 UTC. Three cg_tickers observations at 02:34-06:11 UTC add no depth. Both families exceed the 2,100-second budget.",
    sources: ["https://api.pharos.watch/api/stablecoins", "https://api.pharos.watch/api/peg-summary", "https://api.pharos.watch/api/dex-liquidity", "https://api.pharos.watch/api/depeg-events?active=true"],
    reviewedAt: Date.UTC(2026, 11, 19, 13, 3) / 1000, expiresAt: Date.UTC(2027, 0, 2, 13, 3) / 1000,
  },
  {
    eventId: 90773, stablecoinId: "usda-alpha-partner", owner: "ops",
    reason: "Re-reviewed 2026-12-19 13:03 UTC. Event 90773 remained open and blind at 12:54:07 UTC (blindAge 2,632,955s). CoinGecko single-source $0.849959 (-1,500 bps) requires confirmation. BSC PancakeSwap ($0.851996, $7,839,612) supplies one direct_api family at 12:00:45 UTC, outside the 2,100-second budget and short of two families.",
    sources: ["https://api.pharos.watch/api/stablecoins", "https://api.pharos.watch/api/peg-summary", "https://api.pharos.watch/api/dex-liquidity", "https://api.pharos.watch/api/depeg-events?active=true"],
    reviewedAt: Date.UTC(2026, 11, 19, 13, 3) / 1000, expiresAt: Date.UTC(2027, 0, 2, 13, 3) / 1000,
  },
  {
    eventId: 90738, stablecoinId: "cngn-compliant-naira", owner: "ops",
    reason: "Re-reviewed 2026-12-19 13:03 UTC. Event 90738 remained open and blind at 12:54:07 UTC (blindAge 2,632,955s). CoinGecko single-source $0.000664253 (-748 bps) requires confirmation. Base Uniswap v4 ($0.000685584) and Aerodrome ($0.000710829) contribute $160,409 in one cg_onchain family at 06:13:16 UTC, below the $1M/two-family floor and outside the 2,100-second budget.",
    sources: ["https://api.pharos.watch/api/stablecoins", "https://api.pharos.watch/api/peg-summary", "https://api.pharos.watch/api/dex-liquidity", "https://api.pharos.watch/api/depeg-events?active=true"],
    reviewedAt: Date.UTC(2026, 11, 19, 13, 3) / 1000, expiresAt: Date.UTC(2027, 0, 2, 13, 3) / 1000,
  },
  {
    eventId: 91062, stablecoinId: "xmd-metal-dollar", owner: "ops",
    reason: "Reviewed 2026-12-27 11:15 UTC (DEC-20261227-3). Event 91062 (started 2026-12-25 23:02:56 UTC, $0.9609, peak -685 bps) remained open and blind (blindAge 130,021s). CoinGecko single-source ~$0.955 (-453 bps, 13 Metal X volatile cross-pairs with null trust score) requires confirmation. Pharos dex_liquidity reports $0 TVL and Ethereum DexScreener shows $285.68 across two Uniswap pools, far below the $1M/two-family corroboration floor.",
    sources: ["https://api.pharos.watch/api/stablecoins", "https://api.pharos.watch/api/peg-summary", "https://api.pharos.watch/api/dex-liquidity", "https://api.pharos.watch/api/depeg-events?active=true", "https://api.dexscreener.com/token-pairs/v1/ethereum/0xa6707a8a00e94d1834ccda2856c9cf948941078d"],
    reviewedAt: Date.UTC(2026, 11, 27, 11, 15) / 1000, expiresAt: Date.UTC(2027, 0, 10, 11, 15) / 1000,
  },
  {
    eventId: 91061, stablecoinId: "lusd-liquity", owner: "ops",
    reason: "Reviewed 2026-12-28 19:32 UTC (DEC-20261228-25). Event 91061 (started 2026-12-17 22:01:49 UTC, peak +331 bps) remained open and blind at 19:31:15 UTC (blindAge 15,159s; last trusted price 15:04:43 UTC). Low-confidence curve-onchain $1.023132 (+231 bps, observed 19:17:41 UTC) requires confirmation because CoinGecko no longer agrees with it. No DEX aggregate was admitted at 19:10:34 UTC: the $12.92M Curve LUSD-3CRV pool carries no price, and the largest priced pool, Curve BOLD-LUSD ($575,017), is one family below the $1M/two-family floor.",
    sources: ["https://api.pharos.watch/api/stablecoins", "https://api.pharos.watch/api/peg-summary", "https://api.pharos.watch/api/dex-liquidity", "https://api.pharos.watch/api/depeg-events?active=true"],
    reviewedAt: Date.UTC(2026, 11, 28, 19, 32) / 1000, expiresAt: Date.UTC(2027, 0, 11, 19, 32) / 1000,
  },
  {
    eventId: 91067, stablecoinId: "cgusd-cygnus-finance", owner: "ops",
    reason: "Reviewed 2026-12-30 17:25 UTC (DEC-20261230-1, #2949). Event 91067 (started 2026-12-28 01:34:57 UTC, $0.9732, peak -291 bps) remained open and blind (blindAge 227,092s). CoinGecko single-source $0.970244 (-298 bps, observed 17:17:43 UTC) requires confirmation. Only two Base Curve pools carry priced TVL ($34,609 total across USDC/cgUSD $20,374 at $0.9717 and wcgUSD/cgUSD $14,235 at $0.9770, one cg_onchain family observed 00:06:54-06:06:55 UTC), far below the $1M/two-family floor and outside the 2,100-second budget; no DEX aggregate was admitted.",
    sources: ["https://api.pharos.watch/api/stablecoins", "https://api.pharos.watch/api/peg-summary", "https://api.pharos.watch/api/dex-liquidity", "https://api.pharos.watch/api/depeg-events?active=true", "https://github.com/TokenBrice/pharos-watch/pull/2949"],
    reviewedAt: Date.UTC(2026, 11, 30, 17, 25) / 1000, expiresAt: Date.UTC(2027, 0, 13, 17, 25) / 1000,
  },
  {
    eventId: 91068, stablecoinId: "hyusd-hylo", owner: "ops",
    reason: "Reviewed 2026-12-30 17:25 UTC (DEC-20261230-1, #2949). Event 91068 (started 2026-12-29 00:17:54 UTC, $0.9883, peak -821 bps) remained open and blind (blindAge 145,315s). CoinGecko single-source $0.942024 (-580 bps, observed 17:17:43 UTC) requires confirmation. Total DEX TVL is $511,151 across 12 Solana pools, where the largest direct_api Orca/Meteora pools ($382,166 / $36,101 / $29,630) carry no measured price and seven cg_onchain pools contribute $59,679 in one family observed at 12:10:14 UTC ($0.9276-$1.0198), below the $1M/two-family floor and outside the 2,100-second budget; no DEX aggregate was admitted.",
    sources: ["https://api.pharos.watch/api/stablecoins", "https://api.pharos.watch/api/peg-summary", "https://api.pharos.watch/api/dex-liquidity", "https://api.pharos.watch/api/depeg-events?active=true", "https://github.com/TokenBrice/pharos-watch/pull/2949"],
    reviewedAt: Date.UTC(2026, 11, 30, 17, 25) / 1000, expiresAt: Date.UTC(2027, 0, 13, 17, 25) / 1000,
  },
  {
    eventId: 91069, stablecoinId: "lvusd-leverup", owner: "ops",
    reason: "Reviewed 2026-12-30 17:25 UTC (DEC-20261230-1, #2949). Event 91069 (started 2026-12-29 10:45:57 UTC, $0.9899, peak -299 bps) remained open and blind (blindAge 107,632s). CoinGecko single-source $0.974688 (-253 bps, observed 17:17:43 UTC) requires confirmation. Only one Monad PancakeSwap pool (USDC/LVUSD, $97,431 TVL, $0.974692) contributes in one cg_onchain family observed at 12:11:18 UTC, far below the $1M/two-family floor and outside the 2,100-second budget.",
    sources: ["https://api.pharos.watch/api/stablecoins", "https://api.pharos.watch/api/peg-summary", "https://api.pharos.watch/api/dex-liquidity", "https://api.pharos.watch/api/depeg-events?active=true", "https://github.com/TokenBrice/pharos-watch/pull/2949"],
    reviewedAt: Date.UTC(2026, 11, 30, 17, 25) / 1000, expiresAt: Date.UTC(2027, 0, 13, 17, 25) / 1000,
  },
];

export function resolveDepegBlindEventReviews(nowSec: number, reviews: readonly unknown[] = DEPEG_BLIND_EVENT_REVIEWS) {
  const activeById = new Map<number, z.infer<typeof DepegBlindEventReviewSchema>>();
  if (!reviewClockSchema.safeParse(nowSec).success) return activeById;
  const seen = new Set<number>();
  for (const entry of reviews) {
    const id = typeof entry === "object" && entry !== null && "eventId" in entry ? entry.eventId : null;
    if (typeof id === "number") {
      if (seen.has(id)) {
        activeById.delete(id);
        continue;
      }
      seen.add(id);
    }
    const parsed = DepegBlindEventReviewSchema.safeParse(entry);
    if (!parsed.success) continue;
    const review = parsed.data;
    if (review.reviewedAt <= nowSec && nowSec < review.expiresAt) activeById.set(review.eventId, review);
  }
  return activeById;
}

interface BlindOpenEventRow {
  id: number;
  stablecoin_id: string;
  symbol: string;
  last_trusted_price_at: number | null;
  price_coverage_gap_started_at: number | null;
  blind_since?: number;
  total_count: number | null;
  acknowledged_count: number | null;
  acknowledged_ids_json: string | null;
  notice_ids_json?: string | null;
}

/**
 * An open event whose trusted price stopped advancing stays open with a frozen
 * clock and is only labelled "unconfirmed" on the coin page. The persisted
 * coverage clock names the stuck leg inline, without waiting for a whole-run
 * census loss. `gapStartedAt` breaks off-peg continuity and is preserved by a
 * later at-par observation, so the effective blind clock is the newer of the
 * two columns rather than the gap alone. Frozen coins are exempt: their open
 * rows are preserved history that is never observed or force-closed again.
 */
export async function checkDepegOpenCoverage(db: D1Database, observedAt: number) {
  try {
    const reviews = resolveDepegBlindEventReviews(observedAt);
    const [run] = await loadDepegCensusRuns(db, 1);
    const notices = run?.pipelineSucceeded && run.runStartedAt <= observedAt &&
      run.census && run.census.evaluatedAt >= run.runStartedAt
      ? freshDepegDeadBandNotices(run.census.deadBandNotices, observedAt)
        .filter((notice) => notice.evaluatedAt === run.census!.evaluatedAt) : [];
    const blindBefore = observedAt - STATUS_DEPEG_DETECTION_THRESHOLDS.openEventBlindMaxAgeSec;
    // Detection holds FX and metal events blind while their reference market is shut; a gap
    // that was already blind when the closure began stays actionable.
    const held = referenceMarketHeld(observedAt, STATUS_DEPEG_DETECTION_THRESHOLDS.openEventBlindMaxAgeSec);
    const rows = await runWithOverloadRetry(() =>
      db
        .prepare(
          `WITH blind AS (SELECT /* pharos:depeg-open-coverage-canary */
             id, stablecoin_id, symbol, last_trusted_price_at, price_coverage_gap_started_at,
             CASE WHEN EXISTS (SELECT 1 FROM json_each(?) AS review
               WHERE depeg_events.id = json_extract(review.value, '$.eventId')
                 AND depeg_events.stablecoin_id = json_extract(review.value, '$.stablecoinId')) THEN 1 ELSE 0 END AS acknowledged,
             CASE WHEN EXISTS (SELECT 1 FROM json_each(?) AS notice
               WHERE depeg_events.id = json_extract(notice.value, '$.eventId')
                 AND depeg_events.stablecoin_id = json_extract(notice.value, '$.stablecoinId')) THEN 1 ELSE 0 END AS unresolved
           FROM depeg_events
           WHERE ended_at IS NULL
             AND stablecoin_id NOT IN (SELECT value FROM json_each(?))
             AND (last_trusted_price_at IS NOT NULL OR price_coverage_gap_started_at IS NOT NULL)
           ),
           closure AS (SELECT json_extract(value, '$.id') AS asset_id,
             json_extract(value, '$.since') AS closure_start,
             json_extract(value, '$.after') AS pre_close_cutoff FROM json_each(?)),
           clocked AS (
             SELECT blind.*, closure.pre_close_cutoff, CASE
               WHEN price_coverage_gap_started_at >= closure.closure_start
                 AND last_trusted_price_at < closure.pre_close_cutoff THEN last_trusted_price_at
               ELSE MAX(COALESCE(last_trusted_price_at, 0), COALESCE(price_coverage_gap_started_at, 0))
             END AS blind_since
             FROM blind LEFT JOIN closure ON closure.asset_id = blind.stablecoin_id
           ),
           actionable AS (
             SELECT * FROM clocked WHERE blind_since < ?
               AND (pre_close_cutoff IS NULL OR blind_since < pre_close_cutoff)
           )
           SELECT *, COUNT(*) OVER () AS total_count, SUM(acknowledged) OVER () AS acknowledged_count,
             (SELECT JSON_GROUP_ARRAY(DISTINCT id) FROM actionable WHERE acknowledged = 1) AS acknowledged_ids_json,
             (SELECT JSON_GROUP_ARRAY(DISTINCT id) FROM actionable WHERE acknowledged = 0 AND unresolved = 1) AS notice_ids_json
           FROM actionable
           ORDER BY acknowledged ASC, blind_since ASC
           LIMIT 25`,
        )
        .bind(JSON.stringify([...reviews.values()].map(({ eventId, stablecoinId }) => ({ eventId, stablecoinId }))),
          JSON.stringify(notices), JSON.stringify([...WORKER_FROZEN_IDS]), JSON.stringify([...held].map(([id, since]) =>
            ({ id, since, after: since - STATUS_DEPEG_DETECTION_THRESHOLDS.openEventBlindMaxAgeSec }))), blindBefore)
        .all<BlindOpenEventRow>(),
    );
    const blind = rows.results ?? [];
    const blindEventCount = blind.length === 0 ? 0 : blind[0].total_count;
    const acknowledgedBlindEventCount = blind.length === 0 ? 0 : blind[0].acknowledged_count;
    const acknowledgedBlindReviewIds = blind.length === 0 ? []
      : z.array(z.number().int().positive()).parse(JSON.parse(blind[0].acknowledged_ids_json ?? "null"));
    if (blindEventCount == null || !Number.isSafeInteger(blindEventCount) || blindEventCount < blind.length
      || acknowledgedBlindEventCount == null || !Number.isSafeInteger(acknowledgedBlindEventCount)
      || acknowledgedBlindEventCount < 0 || acknowledgedBlindEventCount > blindEventCount
      || acknowledgedBlindReviewIds.length !== acknowledgedBlindEventCount
      || new Set(acknowledgedBlindReviewIds).size !== acknowledgedBlindReviewIds.length
      || (acknowledgedBlindEventCount > 0 && acknowledgedBlindReviewIds.length === 0)
      || !acknowledgedBlindReviewIds.every((id) => reviews.has(id))) {
      return failedResult("depeg-open-coverage-aggregate-unavailable");
    }
    const noticeIds = blind.length === 0 ? [] : z.array(z.number().int().positive()).parse(
      JSON.parse(blind[0].notice_ids_json ?? "[]"));
    const unresolvedBlindEvents = notices.filter((notice) => noticeIds.includes(notice.eventId));
    if (unresolvedBlindEvents.length !== noticeIds.length || new Set(noticeIds).size !== noticeIds.length ||
      unresolvedBlindEvents.length + acknowledgedBlindEventCount > blindEventCount) {
      return failedResult("depeg-open-coverage-aggregate-unavailable");
    }
    const unresolvedBlindEventCount = unresolvedBlindEvents.length;
    const actionableBlindEventCount = blindEventCount - acknowledgedBlindEventCount - unresolvedBlindEventCount;
    // Partition the existing detail sample so counts/review IDs survive the canary metadata cap.
    const events = blind.slice(0, 10).map((row) => ({
      eventId: row.id, stablecoinId: row.stablecoin_id, symbol: row.symbol,
      blindAgeSec: Math.max(0, observedAt - (row.blind_since ?? Math.max(row.last_trusted_price_at ?? 0, row.price_coverage_gap_started_at ?? 0))),
    }));
    const acknowledgedBlindEvents = events.filter((event) => reviews.get(event.eventId)?.stablecoinId === event.stablecoinId);
    const actionableBlindEvents = events.filter((event) => reviews.get(event.eventId)?.stablecoinId !== event.stablecoinId && !noticeIds.includes(event.eventId));
    const metadata = {
      blindEventCount,
      unresolvedBlindEventCount,
      unresolvedBlindEvents,
      deadBandNoticesShownCount: run?.census?.deadBandNoticesShownCount ?? null,
      deadBandNoticesOmittedCount: run?.census?.deadBandNoticesOmittedCount ?? null,
      evidenceBudgets: { aggregateMaxAgeSec: DEX_FRESHNESS_SEC, familyMaxAgeSec: DEX_PROTOCOL_SOURCE_FRESHNESS_SEC,
        minTvlUsd: DEX_PRICE_CHECK_DEPEG_MIN_TVL_USD },
      acknowledgedBlindEventCount,
      actionableBlindEventCount,
      acknowledgedBlindReviewIds,
      acknowledgedBlindEvents,
      actionableBlindEvents,
      acknowledgedBlindEventsTruncated: acknowledgedBlindEventCount > acknowledgedBlindEvents.length,
      actionableBlindEventsTruncated: actionableBlindEventCount > actionableBlindEvents.length,
      blindMaxAgeSec: STATUS_DEPEG_DETECTION_THRESHOLDS.openEventBlindMaxAgeSec,
      ...(held.size > 0 && { referenceMarketHeldAssetCount: held.size }),
      events,
    };
    // The persistence envelope truncates oversized metadata as a whole. Do not
    // suppress blindness if the complete contributor receipt cannot survive it.
    if (unresolvedBlindEventCount > 0 && JSON.stringify(metadata).length > CANARY_METADATA_BUDGET) {
      return degradedResult("depeg-open-coverage-receipt-over-budget", { ...metadata,
        unresolvedBlindEventCount: 0, unresolvedBlindEvents: [],
        actionableBlindEventCount: blindEventCount - acknowledgedBlindEventCount,
        actionableBlindEvents: events.filter((event) => reviews.get(event.eventId)?.stablecoinId !== event.stablecoinId),
        actionableBlindEventsTruncated: blindEventCount - acknowledgedBlindEventCount > events.length - acknowledgedBlindEvents.length });
    }
    if (actionableBlindEventCount === 0) return okResult(metadata);
    return degradedResult(
      `${actionableBlindEventCount} unreviewed open depeg event(s) have no trusted price observation within ${STATUS_DEPEG_DETECTION_THRESHOLDS.openEventBlindMaxAgeSec}s: ` +
        actionableBlindEvents.slice(0, 5).map((event) => `${event.symbol}(${event.stablecoinId})`).join(", "),
      metadata,
    );
  } catch (error) {
    return unavailableResult(error);
  }
}

interface DexSuppressionCandidateRow {
  stablecoin_id: string;
  dex_price_usd: number;
  primary_price_at_calc: number;
  deviation_from_primary_bps: number | null;
  source_total_tvl: number;
  price_sources_json: string | null;
  candidate_count: number | null;
}

const DEX_SUPPRESSION_CANDIDATE_LIMIT = 50;

/**
 * Mirrors the onset-suppression predicate for USD pegs: the primary is beyond
 * the trigger, the aggregate DEX price is inside the recovery band with at
 * least two corroborating protocol groups, and neither an open event nor a
 * pending candidate exists. Suppression is deliberate but silent, so a
 * persistent disagreement between the two price authorities is operator news.
 */
export async function checkDepegDexSuppression(db: D1Database, observedAt: number) {
  try {
    const thresholdBps = getDepegThresholdBps("peggedUSD");
    const recoveryBps = getDepegRecoveryThresholdBps("peggedUSD");
    const rows = await runWithOverloadRetry(() =>
      db
        .prepare(
          `SELECT /* pharos:depeg-dex-suppression-canary */
             stablecoin_id, dex_price_usd, primary_price_at_calc,
             deviation_from_primary_bps, source_total_tvl, price_sources_json,
             COUNT(*) OVER () AS candidate_count
           FROM dex_prices
           WHERE updated_at >= ?
             AND source_total_tvl >= ?
             AND dex_price_usd > 0
             AND primary_price_at_calc > 0
             AND ABS(dex_price_usd - 1) * 10000 <= ?
             AND ABS(primary_price_at_calc - 1) * 10000 >= ?
             AND NOT EXISTS (
               SELECT 1 FROM depeg_events e
               WHERE e.stablecoin_id = dex_prices.stablecoin_id AND e.ended_at IS NULL
             )
             AND NOT EXISTS (
               SELECT 1 FROM depeg_pending p
               WHERE p.stablecoin_id = dex_prices.stablecoin_id
             )
           ORDER BY ABS(primary_price_at_calc - 1) DESC
           LIMIT ${DEX_SUPPRESSION_CANDIDATE_LIMIT}`,
        )
        .bind(observedAt - DEX_FRESHNESS_SEC, DEX_PRICE_CHECK_DEPEG_MIN_TVL_USD, recoveryBps, thresholdBps)
        .all<DexSuppressionCandidateRow>(),
    );
    const candidates = rows.results ?? [];
    const candidateCount = candidates.length === 0 ? 0 : candidates[0].candidate_count;
    if (candidateCount == null || !Number.isInteger(candidateCount)) {
      return failedResult("depeg-dex-suppression-aggregate-unavailable");
    }
    // The protocol-group predicate is JS policy; a saturated candidate scan
    // makes the published suppressed count a lower bound, which the finding
    // names instead of reporting it as a full population (ADR-34).
    const suppressedCountIsLowerBound = candidateCount > candidates.length;
    const suppressed = candidates.flatMap((row) => {
      const meta = PSI_ELIGIBLE_META_BY_ID.get(row.stablecoin_id);
      // USD pegs anchor at 1, so the suppression predicate is computable here;
      // non-USD references need the run's FX-annotated peg table.
      if (meta?.flags.pegCurrency !== "USD") return [];
      const sources = parseDexSources(row.price_sources_json, observedAt);
      const direction = row.primary_price_at_calc < 1 ? "below" : "above";
      const groups = collectDexProtocolCorroborations(sources, 1, recoveryBps, direction, "recover").length;
      if (groups < 2) return [];
      return [{
        stablecoinId: row.stablecoin_id,
        primaryBps: Math.round((Math.abs(row.primary_price_at_calc - 1) * 10_000)),
        dexBps: Math.round(Math.abs(row.dex_price_usd - 1) * 10_000),
        protocolGroups: groups,
        sourceTotalTvlUsd: Math.round(row.source_total_tvl),
      }];
    });
    const suppressedLabel = suppressedCountIsLowerBound
      ? `at least ${suppressed.length}`
      : `${suppressed.length}`;
    const metadata = {
      suppressedCount: suppressed.length,
      suppressedCountIsLowerBound,
      candidateCount,
      candidateLimit: DEX_SUPPRESSION_CANDIDATE_LIMIT,
      thresholdBps,
      recoveryBps,
      minTvlUsd: DEX_PRICE_CHECK_DEPEG_MIN_TVL_USD,
      maxDexAgeSec: DEX_FRESHNESS_SEC,
      suppressed: suppressed.slice(0, 10),
    };
    if (suppressed.length === 0) return okResult(metadata);
    if (suppressed.length >= STATUS_DEPEG_DETECTION_THRESHOLDS.dexSuppressionErrorCount) {
      return errorResult(
        `${suppressedLabel} USD-pegged assets have a DEX-recovery onset suppression with no pending candidate or open event`,
        metadata,
      );
    }
    return degradedResult(
      `DEX price recovery band suppressed a new depeg onset for ${suppressed.map((row) => row.stablecoinId).join(", ")}` +
        (suppressedCountIsLowerBound ? " (candidate scan capped)" : ""),
      metadata,
    );
  } catch (error) {
    return unavailableResult(error);
  }
}

/** Only fresh, individually clocked protocol observations count as corroboration. */
function parseDexSources(value: string | null, observedAt: number): DexPoolSource[] {
  if (value == null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return [];
  }
  return (getDexPriceSourceEntries(parsed) ?? []).filter((entry): entry is DexPoolSource => {
    if (entry == null || typeof entry !== "object" || Array.isArray(entry)) return false;
    const source = entry as Partial<DexPoolSource>;
    if (typeof source.protocol !== "string" || typeof source.price !== "number" || !Number.isFinite(source.price)) return false;
    if (typeof source.observedAt !== "number" || typeof source.aggregateObservedAt !== "number") return false;
    const sourceAgeSec = observedAt - source.observedAt;
    const aggregateAgeSec = observedAt - source.aggregateObservedAt;
    return sourceAgeSec >= 0 && sourceAgeSec <= DEX_PROTOCOL_SOURCE_FRESHNESS_SEC
      && aggregateAgeSec >= 0 && aggregateAgeSec <= DEX_FRESHNESS_SEC;
  });
}
