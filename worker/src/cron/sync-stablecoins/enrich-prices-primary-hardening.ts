import { DEX_FRESHNESS_SEC } from "@shared/lib/depeg-config";
import { logWorkerEventArgs } from "../../lib/structured-log";
import { getPricingSourceRegistryEntry } from "@shared/lib/pricing-source-registry";
import { DIVERGENCE_THRESHOLD_BPS } from "@shared/lib/pricing-pipeline-constants";
import {
  isHardPricingTrustTier,
  isListAggregatorOnlyPair,
  isPoolChallengeEligibleConsensus,
} from "@shared/lib/pricing-source-policy";
import type { PriceValidationContext, PriceValidationReferences } from "../../lib/price-validation";
import {
  buildPriceValidationContext,
  isSevereFixedPegDownside,
  validatePriceCandidate,
} from "../../lib/price-validation";
import { POOL_CHALLENGE_HIGH_TVL_USD, POOL_CHALLENGE_MIN_TVL, corroboratingProtocolGroupsOutvote, divergingProtocolGroupsOutvote } from "../../lib/price-depeg-voting-policy";
import { getDepegThresholdBps } from "../../lib/depeg-threshold-policy";
import { readDexPriceLineage, selectIndependentChallengerPools, type DexPriceLineage } from "../../lib/dex-liquidity-price-lineage";
import { isCanonicalPricePoolKey } from "@shared/lib/pricing-source-pool-provenance";
import { loadDexPoolChallengers } from "../../lib/depeg-helpers";
import { aggregateProtocolPrices, computeWeightedMedianPrice, type AggregatedProtocolPrice } from "../../lib/dex-price-estimators";
import { midDivergenceBps } from "../../lib/price-divergence";
import { haveDisjointPriceInputs } from "../../lib/price-consensus";
import { hasIndependentSevereCandidateCorroboration } from "../../lib/price-publish-policy";
import { isIndependentDexObservation, knownPrimaryUpstreamKeys, selectedKnownUpstreamKeys } from "../depeg-detection/reference-policy";
import type { PegAssetBase } from "@shared/types/price";
import type { ValidationContextResolver } from "./pricing";
import type { PeggedAsset, PriceValidationStats, PrimaryPriceResult } from "./enrich-prices-shared";

type ChallengerPool = DexPriceLineage & {
  price: number;
  tvlUsd: number;
  protocol: string;
  chain: string;
  observedAt?: number;
};

function eligiblePoolChallenges(pools: ChallengerPool[], primary: PegAssetBase): ChallengerPool[] {
  const independent = pools.filter((pool) => {
    if (pool.upstreamKeys === undefined && pool.pricePoolKeys === undefined) {
      return isIndependentDexObservation(primary, pool);
    }
    const lineage = readDexPriceLineage(pool);
    return !!lineage.upstreamKeys?.length && !!lineage.pricePoolKeys?.length &&
      isIndependentDexObservation(primary, pool);
  });
  return selectIndependentChallengerPools(independent);
}

/**
 * Downgrades 2-source clusters whose members are all list-style aggregators
 * (registry flag `isListAggregator`) from "high" to "single-source". Rationale:
 * list aggregators tend to re-export the same upstream list data, so two voices
 * from this family are not independent corroboration. Exported for unit testing.
 */
export function applyListAggregatorDowngrade(
  results: Map<string, PrimaryPriceResult>,
  stats: PriceValidationStats,
): void {
  for (const result of results.values()) {
    if (result.confidence !== "high") continue;
    if (!isListAggregatorOnlyPair(result.agreeSources)) continue;
    result.confidence = "single-source";
    stats.high--;
    stats.singleSource++;
  }
}

export async function applyPrimaryPostConsensusHardening(params: {
  db: D1Database;
  candidates: PeggedAsset[];
  results: Map<string, PrimaryPriceResult>;
  stats: PriceValidationStats;
  nowSec: number;
  references?: PriceValidationReferences;
  validationContexts?: ValidationContextResolver;
}): Promise<void> {
  applyListAggregatorDowngrade(params.results, params.stats);

  const poolChallengers = await loadDexPoolChallengers(
    params.db,
    POOL_CHALLENGE_MIN_TVL,
    DEX_FRESHNESS_SEC,
    params.nowSec,
  );
  // Recovery can still use publication-fresh legacy pools as a veto.
  for (const [assetId, pools] of poolChallengers) {
    poolChallengers.set(assetId, pools.filter(({ legacyAggregateObservedAt }) =>
      legacyAggregateObservedAt === undefined ||
      (legacyAggregateObservedAt !== null && params.nowSec - legacyAggregateObservedAt < DEX_FRESHNESS_SEC)));
  }
  const assetPegTypes = new Map(params.candidates.map((asset) => [asset.id, asset.pegType]));
  const navTokenAssetIds = new Set(
    params.candidates.filter((asset) => asset.navToken).map((asset) => asset.id),
  );
  const challengeValidationContexts = params.validationContexts
    ? new Map(
        params.candidates.map((asset) => [asset.id, params.validationContexts!.get(asset)]),
      )
    : undefined;
  const poolChallengeDowngrades = applyPoolChallenge(
    params.results,
    poolChallengers,
    assetPegTypes,
    params.stats,
    params.references,
    navTokenAssetIds,
    challengeValidationContexts,
    params.nowSec,
  );
  if (poolChallengeDowngrades > 0) {
    logWorkerEventArgs("handler", "info", `[primary-prices] Pool challenge hardened ${poolChallengeDowngrades} soft-only result(s)`);
  }
}

/**
 * Post-consensus pool challenge: downgrade soft-only results when
 * large DEX pools diverge from the consensus price.
 */
export function applyPoolChallenge(
  results: Map<string, PrimaryPriceResult>,
  poolChallengers: Map<string, ChallengerPool[]>,
  assetPegTypes: Map<string, string | undefined>,
  stats: PriceValidationStats,
  references?: PriceValidationReferences,
  navTokenAssetIds?: Set<string>,
  validationContexts?: Map<string, PriceValidationContext>,
  now = Math.floor(Date.now() / 1000),
): number {
  let downgrades = 0;
  for (const [assetId, result] of results) {
    if (result.confidence !== "high" && result.confidence !== "single-source" && result.confidence !== "low") continue;
    if (navTokenAssetIds?.has(assetId)) continue;
    const challengeSources = result.agreeSources.length > 0 ? result.agreeSources : [result.source];
    const challengeable = isPoolChallengeEligibleConsensus(challengeSources);

    const offeredPools = poolChallengers.get(assetId);
    if (!offeredPools?.length) continue;
    const knownInputs = selectedKnownUpstreamKeys(result);
    const primary = {
      id: assetId, symbol: assetId, pegType: assetPegTypes.get(assetId),
      priceSource: result.selectedSource ?? result.source, agreeSources: challengeSources,
      ...(result.pricePoolKeys !== undefined && { pricePoolKeys: result.pricePoolKeys }),
      ...(result.upstreamKeys !== undefined && { upstreamKeys: result.upstreamKeys }),
      ...(knownInputs.length > 0 && { [knownPrimaryUpstreamKeys]: knownInputs }),
    };
    const pools = eligiblePoolChallenges(offeredPools, primary);
    const protocolGroups = aggregateProtocolPrices(
      pools.map((pool) => ({
        protocol: pool.protocol,
        price: pool.price,
        tvl: pool.tvlUsd,
        chain: pool.chain,
        observedAt: pool.observedAt,
      })),
    );
    if (protocolGroups.length === 0) continue;

    const validationContext = validationContexts?.get(assetId);
    const pegType = assetPegTypes.get(assetId);
    const challengeContext =
      validationContext ??
      buildPriceValidationContext({ stablecoinId: assetId, pegType });
    const challengeableProtocolGroups = filterChallengeableProtocolGroups(
      protocolGroups,
      challengeContext,
      references,
    );
    if (challengeableProtocolGroups.length === 0) continue;

    // A severe quote may have missed the primary DEX intake. Preserve the
    // independent pools as corroborators, never as additional primary votes.
    if (isSevereFixedPegDownside(result.price, challengeContext, references)) {
      const agreeing = pools.filter((pool) => pool.observedAt != null && Number.isSafeInteger(pool.observedAt) &&
        pool.observedAt <= now && now - pool.observedAt <= DEX_FRESHNESS_SEC &&
        pool.tvlUsd >= POOL_CHALLENGE_MIN_TVL && readDexPriceLineage(pool).upstreamKeys?.length &&
        midDivergenceBps(pool.price, result.price) <= DIVERGENCE_THRESHOLD_BPS &&
        isSevereFixedPegDownside(pool.price, challengeContext, references));
      if (new Set(agreeing.map((pool) => pool.protocol)).size >= 2 ||
          agreeing.some((pool) => pool.tvlUsd >= POOL_CHALLENGE_HIGH_TVL_USD)) {
        const support = "pool-tvl-weighted";
        result.allPrices = { ...(result.allPrices ?? { [result.selectedSource ?? result.source]: result.price }),
          [support]: computeWeightedMedianPrice(agreeing.map((pool) => ({ price: pool.price, weight: pool.tvlUsd })))! };
        result.upstreamKeysBySource = { ...result.upstreamKeysBySource,
          [support]: [...new Set(agreeing.flatMap((pool) => pool.upstreamKeys!))] };
        result.observedAtBySource = { ...result.observedAtBySource, [support]: Math.min(...agreeing.map((pool) => pool.observedAt!)) };
        result.observedAtModeBySource = { ...result.observedAtModeBySource, [support]: "upstream" };
        continue;
      }
    }
    if (!challengeable) continue;

    const poolChallengeBps = pegType === "peggedUSD"
      ? 500
      : Math.min(getDepegThresholdBps(pegType) * 2, 500);
    const preserveCorroboratedSevereDownside = hasCorroboratedSevereDownsideCandidate(
      assetId,
      result,
      pegType,
      references,
      challengeContext,
    );

    // Evaluate divergence from one protocol-level price, not from any single pool.
    // A rogue pool inside an otherwise agreeing protocol should not count as
    // independent corroboration for replacing the published price.
    const divergingProtocolGroups = challengeableProtocolGroups.filter((group) => {
      return midDivergenceBps(result.price, group.price) >= poolChallengeBps;
    });
    const peg = getCurrentPegReference(challengeContext, references);
    if (peg != null && result.confidence === "single-source" && result.source === "coingecko" &&
        Math.abs(priceDeviationBps(result.price, peg)) >= getDepegThresholdBps(pegType) &&
        divergingProtocolGroups.length > 0 && divergingProtocolGroups.every((group) =>
          (group.price - result.price) * (result.price - peg) > 0)) continue;
    const replacementProtocolGroups = selectReplacementProtocolGroups({
      result,
      protocolGroups: challengeableProtocolGroups,
      divergingProtocolGroups,
      pools,
      pegType,
      poolChallengeBps,
      references,
      validationContext: challengeContext,
    });

    // 2026-09-24 (vchf-vnx): a consensus that a strictly larger set of at least
    // POOL_CHALLENGE_CONFIRM_MIN independent protocols corroborates is not a
    // downgraded consensus — only a losing diverging minority disagrees with it,
    // and the confidence tier is what the depeg recovery gate consumes. The
    // replacement decision itself is unchanged, and any replacement still
    // downgrades because DEX evidence displaced the consensus.
    const corroboratedMajority = corroboratingProtocolGroupsOutvote({
      divergingCount: divergingProtocolGroups.length,
      corroboratingCount: challengeableProtocolGroups.length - divergingProtocolGroups.length,
    });
    if (
      (divergingProtocolGroups.length > 0 && !corroboratedMajority) ||
      replacementProtocolGroups.length > 0
    ) {
      if (result.confidence === "high") {
        result.confidence = "low";
        stats.high--;
        stats.low++;
      } else if (result.confidence === "single-source") {
        result.confidence = "low";
        stats.singleSource--;
        stats.low++;
      }
      downgrades++;

      if (replacementProtocolGroups.length > 0 && !preserveCorroboratedSevereDownside) {
        const replacementPrice = computeWeightedMedianPrice(
          replacementProtocolGroups.map((group) => ({
            price: group.price,
            weight: group.tvl,
          })),
        );
        if (replacementPrice != null) {
          // `candidateSources` also keeps co-leg-held lanes for source-depth
          // provenance; they never voted, so only priced candidates disagree.
          const preReplacementVotingSources = result.allPrices
            ? Object.keys(result.allPrices)
            : result.candidateSources;
          result.price = replacementPrice;
          result.source = "pool-tvl-weighted";
          result.selectedSource = "pool-tvl-weighted";
          result.priceEstimator = "selected_source";
          const selectedProtocols = new Set(replacementProtocolGroups.map((group) => group.protocol));
          const selectedPools = pools.filter((pool) => selectedProtocols.has(pool.protocol) && pool.tvlUsd > 0 && pool.price > 0);
          const clocks = selectedPools.flatMap((pool) => Number.isSafeInteger(pool.observedAt) && pool.observedAt! > 0 ? [pool.observedAt!] : []);
          result.observedAt = clocks.length > 0 && clocks.length === selectedPools.length ? Math.min(...clocks) : null;
          delete result.priceQuoteBasis;
          delete result.pricePoolKeys;
          delete result.upstreamKeys;
          const sources = selectedPools.map((pool) => readDexPriceLineage(pool).upstreamKeys);
          if (result.observedAt != null && sources.every((keys) => keys?.length)) {
            result.upstreamKeys = [...new Set(sources.flatMap((keys) => keys!))].sort();
            result.pricePoolKeys = result.upstreamKeys.filter(isCanonicalPricePoolKey);
          }
          result.observedAtMode = result.observedAt != null ? "upstream" : "unknown";
          result.candidateSources = [...new Set([...result.candidateSources, "pool-tvl-weighted"])];
          result.agreeSources = ["pool-tvl-weighted"];
          result.disagreeSources = preReplacementVotingSources.filter((source) => source !== "pool-tvl-weighted");
          result.allPrices = { "pool-tvl-weighted": replacementPrice };
          result.upstreamKeysBySource = result.upstreamKeys ? { "pool-tvl-weighted": result.upstreamKeys } : undefined;
          delete result.fiatPremiumEvidence;
          result.observedAtBySource = {
            "pool-tvl-weighted": result.observedAt,
          };
          result.observedAtModeBySource = { "pool-tvl-weighted": result.observedAtMode };
        }
      }
    }
  }
  return downgrades;
}

function filterChallengeableProtocolGroups(
  protocolGroups: AggregatedProtocolPrice[],
  validationContext: PriceValidationContext,
  references?: PriceValidationReferences,
): AggregatedProtocolPrice[] {
  return protocolGroups.filter((group) => (
    validatePriceCandidate(group.price, validationContext, "dex_observation", references).accepted
  ));
}

function selectReplacementProtocolGroups(params: {
  result: PrimaryPriceResult;
  protocolGroups: AggregatedProtocolPrice[];
  divergingProtocolGroups: AggregatedProtocolPrice[];
  pools: ChallengerPool[];
  pegType: string | undefined;
  poolChallengeBps: number;
  references?: PriceValidationReferences;
  validationContext: PriceValidationContext;
}): AggregatedProtocolPrice[] {
  // 2026-09-24 (vchf-vnx): the diverging-vs-corroborating majority rule lives in
  // `divergingProtocolGroupsOutvote` (worker/src/lib/constants.ts), shared with the
  // depeg recovery veto and pool confirmation, which carry the full rationale.
  // `protocolGroups` is the post-validation challengeable set, so peg-rejected
  // medians can never count as corroboration. Downgrade is unaffected, and the
  // high-TVL directional / hard-corroborated paths below still replace.
  const divergentCount = params.divergingProtocolGroups.length;
  const corroboratingCount = params.protocolGroups.length - divergentCount;
  const pegRef = getCurrentPegReference(params.validationContext, params.references);
  if (pegRef == null) return [];
  for (const direction of [-1, 0, 1]) {
    const coherent = selectLargestCoherentProtocolGroup(params.divergingProtocolGroups.filter((group) =>
      (Math.abs(priceDeviationBps(group.price, pegRef)) < getDepegThresholdBps(params.pegType)
        ? 0 : Math.sign(group.price - pegRef)) === direction), params.poolChallengeBps);
    if (coherent.length > divergentCount - coherent.length &&
        divergingProtocolGroupsOutvote({ divergingCount: coherent.length, corroboratingCount })) return coherent;
  }

  const depegThresholdBps = getDepegThresholdBps(params.pegType);
  const resultAbsBps = Math.abs(priceDeviationBps(params.result.price, pegRef));
  if (resultAbsBps < depegThresholdBps) {
    const directionalHighTvlGroups = selectHighTvlDirectionalReplacementGroups({
      protocolGroups: params.protocolGroups,
      pegRef,
      depegThresholdBps,
      poolChallengeBps: params.poolChallengeBps,
      resultPrice: params.result.price,
    });
    if (directionalHighTvlGroups.length >= 2) {
      return directionalHighTvlGroups;
    }
  }

  return params.protocolGroups.filter((group) => (
    group.tvl >= POOL_CHALLENGE_HIGH_TVL_USD &&
    Math.abs(priceDeviationBps(group.price, pegRef)) >= depegThresholdBps &&
    midDivergenceBps(params.result.price, group.price) >= depegThresholdBps &&
    hasHardCandidateAgreement(params.result, group.price, params.pools.filter((pool) => pool.protocol === group.protocol))
  ));
}

function selectHighTvlDirectionalReplacementGroups(params: {
  protocolGroups: AggregatedProtocolPrice[];
  pegRef: number;
  depegThresholdBps: number;
  poolChallengeBps: number;
  resultPrice: number;
}): AggregatedProtocolPrice[] {
  const eligibleGroups = params.protocolGroups.filter((group) => (
    group.tvl >= POOL_CHALLENGE_HIGH_TVL_USD &&
    Math.abs(priceDeviationBps(group.price, params.pegRef)) >= params.depegThresholdBps &&
    midDivergenceBps(params.resultPrice, group.price) >= params.depegThresholdBps
  ));
  if (eligibleGroups.length < 2) return [];

  const byDirection = new Map<-1 | 1, AggregatedProtocolPrice[]>();
  for (const group of eligibleGroups) {
    const direction = priceDeviationBps(group.price, params.pegRef) < 0 ? -1 : 1;
    const groups = byDirection.get(direction) ?? [];
    groups.push(group);
    byDirection.set(direction, groups);
  }

  let selected: AggregatedProtocolPrice[] = [];
  for (const groups of byDirection.values()) {
    if (groups.length < 2) continue;
    const coherentGroups = selectLargestCoherentProtocolGroup(groups, params.poolChallengeBps);
    const selectedTvl = selected.reduce((sum, group) => sum + group.tvl, 0);
    const candidateTvl = coherentGroups.reduce((sum, group) => sum + group.tvl, 0);
    if (
      coherentGroups.length > selected.length ||
      (coherentGroups.length === selected.length && candidateTvl > selectedTvl)
    ) {
      selected = coherentGroups;
    }
  }

  return selected;
}

function selectLargestCoherentProtocolGroup<T extends { price: number; tvl: number }>(
  groups: T[],
  thresholdBps: number,
): T[] {
  // For positive prices the two endpoints maximize pairwise divergence.
  const ordered = [...groups].sort((a, b) => a.price - b.price);
  let start = 0, tvl = 0, bestTvl = 0;
  let selected: T[] = [];
  for (const [end, group] of ordered.entries()) {
    tvl += group.tvl;
    while (start < end && midDivergenceBps(ordered[start].price, group.price) > thresholdBps) {
      tvl -= ordered[start++].tvl;
    }
    const count = end - start + 1;
    if (count >= 2 && (count > selected.length || (count === selected.length && tvl > bestTvl))) {
      selected = ordered.slice(start, end + 1);
      bestTvl = tvl;
    }
  }
  return selected;
}

function hasHardCandidateAgreement(result: PrimaryPriceResult, price: number, pools: ChallengerPool[]): boolean {
  const candidatePrices = result.allPrices ?? {};
  return Object.entries(candidatePrices).some(([source, candidatePrice]) => {
    const isHard = isHardPricingTrustTier(getPricingSourceRegistryEntry(source)?.trustTier);
    const upstreamKeys = result.upstreamKeysBySource?.[source];
    return isHard && midDivergenceBps(price, candidatePrice) <= DIVERGENCE_THRESHOLD_BPS &&
      upstreamKeys?.length !== 0 && pools.every((pool) => haveDisjointPriceInputs(pool, { upstreamKeys }));
  });
}

function getCurrentPegReference(
  context: PriceValidationContext,
  references?: PriceValidationReferences,
): number | null {
  if (context.pegClass === "usd") return 1;
  const pegType = context.pegType;
  if (!pegType) return null;
  const reference = references?.rates[pegType];
  if (typeof reference !== "number" || !Number.isFinite(reference) || reference <= 0) {
    return null;
  }
  const scale =
    typeof context.commodityOunces === "number" &&
    Number.isFinite(context.commodityOunces) &&
    context.commodityOunces > 0
      ? context.commodityOunces
      : 1;
  return reference * scale;
}

function priceDeviationBps(price: number, pegRef: number): number {
  return ((price / pegRef) - 1) * 10_000;
}

function hasCorroboratedSevereDownsideCandidate(
  assetId: string,
  result: PrimaryPriceResult,
  pegType: string | undefined,
  references?: PriceValidationReferences,
  cachedContext?: PriceValidationContext,
): boolean {
  const context = cachedContext ?? buildPriceValidationContext({ stablecoinId: assetId, pegType });
  if (!isSevereFixedPegDownside(result.price, context, references)) {
    return false;
  }

  if (result.upstreamKeysBySource) {
    return hasIndependentSevereCandidateCorroboration({
      candidatePrices: result.allPrices,
      upstreamKeysBySource: result.upstreamKeysBySource,
      validationContext: context,
      validationReferences: references,
    }, true);
  }

  const candidatePrices = result.allPrices ?? {};
  const severeSources = Object.entries(candidatePrices)
    .filter(([, price]) => isSevereFixedPegDownside(price, context, references))
    .map(([source]) => source);
  if (severeSources.length < 2) {
    return false;
  }

  return severeSources.some((source) => getPricingSourceRegistryEntry(source)?.canBeDepegAuthoritative ?? false);
}
