import { createCurrentPegReader } from "../lib/current-peg-observations";
import { hasFxReferenceEvidence } from "@shared/lib/current-peg-observations";
import { hasPublishedDeviation } from "@shared/lib/depeg-signals";
import { loadStablecoinsCache } from "../lib/stablecoins-cache";
import { aggregateChains } from "@shared/lib/chains/aggregator";
import { CHAIN_META } from "@shared/types/chain-identity";
import { WORKER_ACTIVE_IDS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { isCoreAggregateStablecoinId } from "@shared/lib/stablecoins/aggregate-universe";
import { API_FRESHNESS_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { errorResponse, jsonResponseWithHeaders } from "../lib/api-response";
import { API_CACHE_PROFILES as CACHE_PROFILES } from "@shared/lib/api-cache-profiles";
import type { SafetyScorePublicationIdentity } from "@shared/types/safety-score-publication";
import {
  loadActiveSafetyScoreIndex,
  type ActiveSafetyScoreIndex,
} from "../lib/safety-score-index";
import { SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC } from "../lib/safety-score-v9/consumer-freshness";
import { assessSafetyScoreAcceptedEvidence } from "@shared/lib/safety-score-publication";
import { addFreshnessHeaders, buildFreshnessMeta } from "../lib/api-freshness";
import type { ChainsFreshnessMeta } from "@shared/types/chains";
import type { ApiDependencyMeta as ChainsDependencyMeta } from "@pharos/contracts/api-meta";

const CHAINS_FRESHNESS_MAX_AGE_SEC = API_FRESHNESS_MAX_AGE_SEC.chains;
const CHAINS_STALE_THRESHOLD_SEC = CHAINS_FRESHNESS_MAX_AGE_SEC * 2;

function buildV9ExpectedDependencyMeta(
  activeSource: ActiveSafetyScoreIndex,
  nowSec: number,
): ChainsDependencyMeta {
  if (activeSource.kind === "error") {
    return {
      updatedAt: null,
      ageSeconds: null,
      freshBudgetSec: SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC,
      generationId: null,
      status: "unavailable",
      reason: activeSource.reason,
    };
  }
  const updatedAt = activeSource.snapshot.updatedAt;
  // The canonical consumer verdict: zero future-skew allowance, so a
  // future-dated accepted publication can never read as fresh. Its age is not
  // clamped to zero — a future clock publishes no age at all.
  const evidence = assessSafetyScoreAcceptedEvidence({
    acceptedAtSec: updatedAt,
    health: activeSource.snapshot.publicationHealth,
    nowSec,
    maxAgeSec: SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC,
  });
  const ageSeconds = evidence.reason === "accepted-evidence-future" ? null : evidence.ageSec;
  const base = {
    updatedAt,
    ageSeconds,
    freshBudgetSec: SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC,
    generationId: activeSource.snapshot.safetyScoreIdentity.publicationGenerationId,
  };
  if (activeSource.kind === "held") {
    return {
      ...base,
      status: "degraded",
      reason: "publication-held",
    };
  }
  if (evidence.reason === "accepted-evidence-future") {
    return {
      ...base,
      status: "stale",
      reason: "future-timestamp",
    };
  }
  if (!evidence.withinBudget) {
    return {
      ...base,
      status: "stale",
      reason: "stale-cache",
    };
  }
  return {
    ...base,
    status: "fresh",
  };
}

export function isActiveChainAggregateAsset(asset: {
  id: string;
  frozen?: boolean;
  isDefunct?: boolean;
  defunct?: boolean;
}): boolean {
  return (
    WORKER_ACTIVE_IDS.has(asset.id) && isCoreAggregateStablecoinId(asset.id) &&
    asset.frozen !== true &&
    asset.isDefunct !== true &&
    asset.defunct !== true
  );
}

function buildChainsFreshnessMeta(
  updatedAt: number,
  reportCards: ChainsDependencyMeta,
  safetyScoreIdentity: SafetyScorePublicationIdentity | null,
): { headers: Record<string, string>; meta: ChainsFreshnessMeta } {
  const freshness = buildFreshnessMeta(updatedAt, CHAINS_FRESHNESS_MAX_AGE_SEC, "chains", {
    freshBudgetSec: CHAINS_FRESHNESS_MAX_AGE_SEC,
    degradedBudgetSec: CHAINS_STALE_THRESHOLD_SEC,
  });
  const { ageSeconds } = freshness;
  let status = freshness.status;

  const futureSkewed = ageSeconds == null;
  const warnings: string[] = [];
  if (status !== "fresh" && !futureSkewed) {
    warnings.push(`110 - "Response is ${status} (${ageSeconds}s old, max ${CHAINS_FRESHNESS_MAX_AGE_SEC}s)"`);
  }

  if (reportCards.status !== "fresh") {
    if (status === "fresh") {
      status = "degraded";
    }
    const reportCardAgeSuffix = reportCards.ageSeconds != null ? ` (${reportCards.ageSeconds}s old)` : "";
    const reportCardReason = (reportCards.reason ?? reportCards.status).replace(/-/g, " ");
    warnings.push(`safety-score dependency ${reportCardReason}${reportCardAgeSuffix}`);
  }

  const dependencyWarning = warnings.length > 0 ? warnings.join("; ") : null;
  const headers = addFreshnessHeaders({
    "Cache-Control": status === "fresh" ? CACHE_PROFILES.producerBacked : "no-store",
    ...(dependencyWarning ? { Warning: dependencyWarning } : {}),
  }, updatedAt, CHAINS_FRESHNESS_MAX_AGE_SEC, freshness);
  const metaWarnings = futureSkewed && headers.Warning ? [headers.Warning, ...warnings] : warnings;
  const warning = metaWarnings.length > 0 ? metaWarnings.join("; ") : null;

  return {
    headers,
    meta: {
      ...freshness,
      status,
      dependencies: {
        reportCards,
      },
      safetyScoreIdentity,
      ...(warning ? { warning } : {}),
    },
  };
}

export const handleChains = async (db: D1Database, url?: URL): Promise<Response> => {
  const stablecoinsResult = await loadStablecoinsCache(db, {
    mode: "strict",
    contract: "published",
  });
  if (stablecoinsResult.kind !== "ok") {
    return errorResponse(503, "Data not yet available");
  }

  const { peggedAssets } = stablecoinsResult.payload;
  const activePeggedAssets = peggedAssets.filter(isActiveChainAggregateAsset);

  // Optional chain scope: publish the full per-chain coin rows the chain-detail
  // route renders. Unknown ids are rejected rather than silently dropping the
  // detail payload, so a stale client cannot mistake a filtered leaderboard for
  // a chain with no supply.
  const rawDetailChainId = url?.searchParams.get("chain") ?? null;
  const detailChainId = rawDetailChainId === "" ? null : rawDetailChainId;
  if (detailChainId != null && !(detailChainId in CHAIN_META)) {
    return errorResponse(400, "Unknown chain");
  }

  const activeSource = await loadActiveSafetyScoreIndex(db);
  const safetyScores: Record<string, number> = {};
  const now = Math.floor(Date.now() / 1000);
  const reportCards = buildV9ExpectedDependencyMeta(activeSource, now);
  const safetyScoreIdentity =
    activeSource.kind === "error" ? null : activeSource.snapshot.safetyScoreIdentity;
  if (activeSource.kind !== "error" && reportCards.status === "fresh") {
    for (const card of activeSource.snapshot.cards) {
      if (card.score !== null) safetyScores[card.id] = card.score;
    }
  }

  const hasFxEvidence = hasFxReferenceEvidence(stablecoinsResult.payload.fxReferenceObservations);
  const readPeg = createCurrentPegReader({
    ...stablecoinsResult.payload,
    peggedAssets: hasFxEvidence ? peggedAssets : activePeggedAssets,
    asOf: stablecoinsResult.updatedAt,
    now,
  });
  const response = aggregateChains({
    peggedAssets: activePeggedAssets.map((asset) => {
      const peg = asset.currentPeg;
      // A legacy list comparison uses the list's cohort. Explicit refusals still hold.
      const useChainReference = !hasFxEvidence && peg?.currentDeviationBps != null &&
        !peg.currentPriceUnavailable && !peg.pegReferenceUnavailable && !hasPublishedDeviation(peg);
      return { ...asset, currentPeg: readPeg(useChainReference ? { ...asset, currentPeg: undefined } : asset) };
    }),
    safetyScores,
    updatedAt: stablecoinsResult.updatedAt,
    ...(detailChainId != null ? { detailChainId } : {}),
  });

  const freshness = buildChainsFreshnessMeta(stablecoinsResult.updatedAt, reportCards, safetyScoreIdentity);

  return jsonResponseWithHeaders(
    {
      ...response,
      safetyScoreIdentity,
      _meta: freshness.meta,
    },
    freshness.headers,
  );
};
