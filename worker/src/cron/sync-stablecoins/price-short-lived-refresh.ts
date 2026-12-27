import type { ChainRpcConfig } from "../../lib/chain-registry";
import { normalizePricingSourceKeys, splitCompositePriceSource } from "@shared/lib/pricing-sources";
import { WORKER_ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { CRON_SCHEDULE_CADENCES } from "@shared/lib/cron-cadences";
import { createTimeoutSignal } from "@shared/lib/timeout-signal";
import { rethrowIfAborted, throwIfAborted } from "../../lib/abort";
import { hasPublishableCurrentPrice } from "../../lib/price-publication-state";
import { validatePricingSourceFreshness } from "../../lib/pricing-source-freshness";
import { getDexCoLegBudgetSec } from "../../lib/primary-price-collector";
import { runDlContractPasses } from "./enrich-prices-defillama-pass";
import { runJupiterPass, type JupiterCheckBatch } from "./enrich-prices-jupiter-pass";
import { SOLANA_MINT_BY_ID, type EnrichPassResult } from "./enrich-prices-pass-common";
import type { PeggedAsset } from "./enrich-prices-shared";
import { applyTrackedAssetOverrides } from "./phase-helpers";
import { jupiterCheckDeployment, STAGING_TO_NEXT_PUBLICATION_SEC, type JupiterPriceCheck, type PriceCorroborationObservation } from "./price-corroboration-observations";
import { canRecoverUndatedListPrice, clearPriceMetadata } from "./shared";

// Each existing fallback pass is serial and gets a bounded slot envelope.
// Quote admission, source clocks, request caps and circuit ownership stay in the passes.
const PASS_BUDGET_MS = 25_000;

export interface ShortLivedRefreshSummary {
  cohortSize: number;
  resolved: number;
  failedPasses: string[];
  timedOut: boolean;
  completedIds?: string[];
  checks?: JupiterCheckBatch["summary"];
}

function planJupiterChecks(assets: PeggedAsset[], slot: number, gaps?: ReadonlySet<string>): JupiterCheckBatch {
  const targets: JupiterCheckBatch["targets"] = [];
  for (const asset of assets) {
    if (asset.priceSource !== "coingecko" || asset.priceConfidence !== "single-source" ||
        asset.priceObservedAtMode !== "upstream" || !Number.isSafeInteger(asset.priceObservedAt) ||
        !hasPublishableCurrentPrice(asset) || asset.frozen || asset.navToken || gaps?.has(asset.id) ||
        asset.supplySource === "onchain-supply-withheld" || asset.pricePublicationReason || asset.priceDerivation ||
        (asset.priceSelectedSource != null && asset.priceSelectedSource !== "coingecko") ||
        asset.consensusSources?.length !== 1 || asset.consensusSources[0] !== "coingecko" ||
        asset.agreeSources?.length !== 1 || asset.agreeSources[0] !== "coingecko") continue;
    const deployment = jupiterCheckDeployment(asset.id);
    if (!deployment || !validatePricingSourceFreshness({ source: "coingecko", observedAt: asset.priceObservedAt,
      nowSec: slot, requireObservedAt: true, maxFutureSkewSec: 0 }).accepted) continue;
    targets.push({ asset: { ...asset }, ...deployment });
  }
  targets.sort((a, b) => a.asset.id.localeCompare(b.asset.id));
  const eligible = targets.length;
  const ordinal = Math.floor(slot / CRON_SCHEDULE_CADENCES.statusSelfCheckOffset.intervalSec);
  applyTrackedAssetOverrides(targets.map(target => target.asset));
  const minObservedAt = slot + STAGING_TO_NEXT_PUBLICATION_SEC - getDexCoLegBudgetSec([{ source: "coingecko" }]);
  return { ordinal, minObservedAt, targets, rows: [], summary: { eligible, selected: 0, admitted: 0, rejected: 0, unknown: eligible, reasons: {} } };
}

function isShortLivedLaneActiveForAsset(
  asset: Pick<
    PeggedAsset,
    "price" | "priceSource" | "priceConfidence" | "priceObservedAt" | "priceUpdatedAt" | "priceSyncedAt" | "agreeSources" | "consensusSources"
  >,
  source: string,
): boolean {
  if (splitCompositePriceSource(asset.priceSource ?? "").includes(source)) return true;
  if (!hasPublishableCurrentPrice(asset)) return false;
  if (asset.priceConfidence !== "fallback" && asset.priceConfidence !== "low") return false;
  return normalizePricingSourceKeys([
    ...(asset.agreeSources ?? []),
    ...(asset.consensusSources ?? []),
  ]).includes(source);
}

export async function runShortLivedPriceRefresh(params: {
  assets: PeggedAsset[];
  db?: D1Database;
  fxRates?: Record<string, number>;
  signal?: AbortSignal;
  jupiterApiKey?: string | null;
  chainRpcs?: Map<string, ChainRpcConfig>;
  reviewedGapIds?: ReadonlySet<string>;
  syncStartSec?: number;
}): Promise<{
  contractRefresh: ShortLivedRefreshSummary;
  jupiterRefresh: ShortLivedRefreshSummary;
  observations: PriceCorroborationObservation[];
  jupiterChecks?: JupiterPriceCheck[];
}> {
  const observations: PriceCorroborationObservation[] = [];
  const checks = params.syncStartSec != null && params.jupiterApiKey?.trim()
    ? planJupiterChecks(params.assets, params.syncStartSec, params.reviewedGapIds) : undefined;
  const runPass = async (
    source: string,
    run: (assets: PeggedAsset[], signal: AbortSignal) => Promise<EnrichPassResult>,
  ): Promise<ShortLivedRefreshSummary> => {
    const assets: PeggedAsset[] = [];
    const undated: PeggedAsset[] = [];
    for (const asset of params.assets) {
      if (!WORKER_ACTIVE_META_BY_ID.has(asset.id)) continue;
      const hasCurrentPrice = hasPublishableCurrentPrice(asset);
      const sourceOwned = splitCompositePriceSource(asset.priceSource ?? "").includes(source);
      // Reviewed price gaps keep only the lane-owned exception; corroboration
      // alone must not sustain a price the review keeps missing.
      if (params.reviewedGapIds?.has(asset.id) && !(hasCurrentPrice && sourceOwned)) continue;
      if (source === "defillama-contract" && canRecoverUndatedListPrice(asset)) {
        // Use tracked deployments, never an address supplied by the list.
        undated.push({ ...asset, address: undefined });
      } else if (!hasCurrentPrice || isShortLivedLaneActiveForAsset(asset, source)) {
        assets.push({ ...asset });
      }
    }
    // Keep existing recovery and refresh targets first under the shared batch cap.
    assets.push(...undated);
    applyTrackedAssetOverrides(assets);
    for (const asset of assets) clearPriceMetadata(asset);
    const summary: ShortLivedRefreshSummary = {
      cohortSize: assets.length, resolved: 0, failedPasses: [], timedOut: false,
    };
    const comparisons = source === "jupiter" ? checks : undefined;
    if (comparisons) summary.checks = comparisons.summary;
    if (assets.length === 0 && !comparisons?.targets.length) return summary;
    const timeout = createTimeoutSignal({ timeoutMs: PASS_BUDGET_MS,
      timeoutReason: new DOMException(`${source} refresh deadline`, "TimeoutError"), parentSignal: params.signal });
    try {
      const result = await run(assets, timeout.signal);
      summary.failedPasses = result.failures;
      if (result.completedIds && result.completedIds.length > 0) summary.completedIds = result.completedIds;
      for (const asset of assets) {
        if (!hasPublishableCurrentPrice(asset) || asset.priceSource !== source || asset.priceObservedAt == null) continue;
        observations.push({ id: asset.id, source, price: asset.price!,
          observedAt: asset.priceObservedAt, observedAtMode: asset.priceObservedAtMode ?? null });
        summary.resolved++;
      }
    } catch (error) {
      rethrowIfAborted(error, params.signal);
      if (comparisons?.targets.length && !assets.some(asset => SOLANA_MINT_BY_ID.has(asset.id))) {
        const { eligible, admitted, reasons } = comparisons.summary;
        const remaining = eligible - admitted - Object.values(reasons).reduce((sum, n) => sum + n, 0);
        const reason = timeout.isTimedOut() ? "timeout" : "read-error";
        if (remaining > 0) reasons[reason] = (reasons[reason] ?? 0) + remaining;
        return summary;
      }
      if (!timeout.isTimedOut()) throw error;
      summary.timedOut = true;
      summary.failedPasses.push(`${source}-timeout`);
    } finally { timeout.dispose(); }
    throwIfAborted(params.signal);
    return summary;
  };

  const contractRefresh = await runPass("defillama-contract", (assets, signal) =>
    runDlContractPasses(assets, params.fxRates, signal, params.db));
  const jupiterRefresh = await runPass("jupiter", (assets, signal) =>
    runJupiterPass(assets, params.fxRates, params.db, signal, params.jupiterApiKey, params.chainRpcs, checks));
  return { contractRefresh, jupiterRefresh, observations, jupiterChecks: checks?.rows };
}
