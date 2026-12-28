import { sampleDepegDeadBandNotices } from "../../detect-depegs";
import { describe, expect, it, vi } from "vitest";
import { ACTIVE_STABLECOINS, ACTIVE_IDS } from "@shared/lib/stablecoins/registry";
import { PriceSourceHealthSchema } from "@shared/types/pricing-source-health";
import { ActivePriceCoverageHealthSchema } from "@shared/types/status";
import {
  buildFallbackStablecoinsSyncResult,
  buildSizeGuardedStablecoinsSyncMetadata,
  buildStablecoinsSyncResult as syncResult,
} from "../metadata";
import type { PricingAssetAttemptRecord } from "../../../lib/pricing-provider-diagnostics";
import { createEmptyGtProbeStats } from "../../../lib/geckoterminal-price-probe-stats";
import {
  evaluateStablecoinActivePriceCoverage,
  evaluateStablecoinPublicationCoverage,
  loadPreviousStablecoinActivePriceCoverage,
  STABLECOIN_PRICE_GAP_REVIEWS,
} from "../../../lib/stablecoin-publication-coverage";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import { createBinanceFetchSession, fetchBinancePricesForRun } from "../../../lib/cex-tickers";
import { PRICING_CANARY_CHECKS } from "../../../lib/canary-checks-pricing";
import type { PriceObservationEffectiveness } from "../price-corroboration-observations";
import type { PeggedAsset } from "../enrich-prices";
import { pendingPriceChecks } from "../../../lib/pegged-asset";
import { normalizeCronMetadataWithLease } from "../../../lib/cron-metadata";
import {
  compactCronMetadataForPersistence,
  MAX_CRON_METADATA_BEFORE_SCHEDULER_ENRICHMENT_BYTES,
} from "../../../lib/cron-metadata-persistence";
import { fetchHiveNativeHbdPrice } from "../../../lib/hive-market-price";
import { loadSupplyIntegrityReport } from "../../../lib/supply-integrity";

it.each([false, true])("preserves bounded native evidence for successful and unavailable attempts (success=%s)", async (success) => {
  const { diagnostic } = await fetchHiveNativeHbdPrice(undefined, { generation: 1_777_000_000 });
  if (success) {
    diagnostic.rejectionReason = null;
    diagnostic.price = 0.98662;
    diagnostic.parent = { id: "hive", source: "coingecko", price: 0.04872914, observedAt: 1_776_999_996, ageSec: 4 };
  }
  const result = syncResult({
    ...syncInput(ACTIVE_STABLECOINS.map((coin) => ({
      ...identity(coin), price: coin.id === "hbd-hive" ? diagnostic.price : 1,
    }))),
    providerDiagnostics: [{ source: "hive-native-cg", stage: "primary", endpoint: "api.hive.blog",
      status: null, ok: true, success, nativeMarket: diagnostic }],
  });
  const metadata = metadataOf(result);
  expect(metadata.providerDiagnostics[0].nativeMarket).toEqual(diagnostic);
  expect(metadata.nativeMarket).toEqual(diagnostic);
  expect(metadata.nativeMarket.bidDepthHbd).toBeNull();
  expect(metadata.nativeMarket.policy.parentMaxAgeSec).toBe(300);
  expect(metadata.nativeMarket.generation).toBe(1_777_000_000);
  expect(metadata.nativeMarket).not.toHaveProperty("bids");
  const { guard } = allMissingSizeGuardFixture();
  guard.metadata.nativeMarket = diagnostic;
  const compact = guardedMetadata(guard);
  expect(compact.nativeMarket).toEqual(diagnostic);
  const terminal = guardedMetadata(guard, 2000);
  expect(terminal.nativeMarket).toEqual({ evidenceOmitted: true, reason: "metadata-size-guard" });
});

const identity = ({ id, name, symbol }: Pick<PeggedAsset, "id" | "name" | "symbol">) => ({ id, name, symbol });
const metadataOf = (result: { metadata?: string | null }) => JSON.parse(result.metadata!);
const guardedMetadata = (...args: Parameters<typeof buildSizeGuardedStablecoinsSyncMetadata>) => JSON.parse(buildSizeGuardedStablecoinsSyncMetadata(...args));
const mainMetadata = (input: Parameters<typeof syncResult>[0]) => metadataOf(syncResult(input));
const byteLength = (text: string) => new TextEncoder().encode(text).byteLength;
const COLLAPSED = { reason: "stablecoin-price-coverage-collapse", quality: { reason: "stablecoin-price-coverage-collapse" } };
const pricedAssets = (): PeggedAsset[] => ACTIVE_STABLECOINS.map((asset) => ({
  ...identity(asset), price: 1, priceSource: "coingecko", circulating: { peggedUSD: 1 },
}));

function syncInput(assets: PeggedAsset[]): Parameters<typeof syncResult>[0] {
  return {
    assets, rawAssetCount: assets.length, droppedMalformedAssets: 0,
    canonicalDeduplication: { duplicateRows: 0, affectedIds: [] }, enrichStats: {}, priceValidationStats: {},
    providerDiagnostics: [], rejectedCount: 0, stalenessWarning: false, stalenessCheckFailed: false,
    gtProbe: { stats: {} as never }, depegErrorCount: 0, depegErrors: [], syncStartSec: 1_777_000_000,
  };
}

type PathInput = Parameters<typeof syncResult>[0] & Parameters<typeof buildFallbackStablecoinsSyncResult>[0];
/** Input accepted by both publication paths (the fallback path also needs its cache-write fields). */
const pathInput = (assets: PeggedAsset[], extra: Partial<PathInput> = {}): PathInput => ({
  ...syncInput(assets), providerDiagnostics: [], cacheKey: "stablecoins", syncStartSec: 1_777_000_000,
  authoritativeOverrideCount: 0, cachedFallbackCount: 0, activePriceCoverage: evaluateStablecoinActivePriceCoverage(assets), ...extra,
});
const buildPath = (path: "main" | "fallback", input: PathInput) =>
  path === "main" ? syncResult(input) : buildFallbackStablecoinsSyncResult(input);

const observationEffectiveness: PriceObservationEffectiveness = {
  stagingStatus: "missing", stagingSlotStartedAt: null, stagingAgeSec: null,
  loadedObservationCount: null, eligibleObservationCount: 0,
  discarded: { sourceIneligible: 0, unknownTime: 0, futureTime: 0, sourceExpired: 0, superseded: 0 },
  publication: { alreadyPriced: 0, assetAbsent: 0, policyRejected: 0, selected: 0, notNeededAfterSelection: 0 },
  minimumFreshnessHeadroomSec: null,
};

function allMissingSizeGuardFixture(): { assets: PeggedAsset[]; guard: Parameters<typeof buildSizeGuardedStablecoinsSyncMetadata>[0] } {
  const assets = ACTIVE_STABLECOINS.map((c) => ({ ...identity(c), price: null, priceSource: "coingecko", priceObservedAt: 1_776_999_900, circulating: { peggedUSD: 1 } })) as PeggedAsset[];
  const activePriceCoverage = evaluateStablecoinActivePriceCoverage(assets);
  const ledgerRecords: PricingAssetAttemptRecord[] = ACTIVE_STABLECOINS.slice(0, 6).map((c, i) => ({
    assetId: c.id, adapter: "coinmarketcap", source: "coinmarketcap", target: `slug:${c.id}`, state: "attempted",
    result: "rejected", rejectionClass: "stale", candidateAt: 1_777_000_000, observedAt: 1_776_900_000 + i, replaySafe: false,
  }));
  return {
    assets,
    guard: {
      metadata: {
        rowsRead: assets.length, rowsWritten: assets.length, rowsDropped: 0, assetCount: assets.length, missingPrices: assets.length,
        canonicalDeduplication: { duplicateRows: 0, affectedIds: [], affectedIdsTruncated: 0 }, rejectedPrices: 0, priceObservationEffectiveness: observationEffectiveness, depegErrorCount: 0, stalenessCheckFailed: false,
      },
      publicationCoverage: evaluateStablecoinPublicationCoverage(assets.map((a) => a.id), 1_777_000_000),
      activePriceCoverage,
      priceSourceAttemptLedger: { version: 1 as const, missingActiveIds: activePriceCoverage.missingActiveIds, recordCount: ledgerRecords.length, truncated: 0, records: ledgerRecords },
      capabilities: { stablecoinsCache: false, depegPipeline: true }, originalMetadataBytes: 500_000,
    },
  };
}

function sizeGuardRungBudget(guard: Parameters<typeof buildSizeGuardedStablecoinsSyncMetadata>[0], detailCount: number, recordCount: number): number {
  const metadata = guardedMetadata(guard, Infinity) as {
    activePriceCoverage: { missingActiveAssets: unknown[]; missingActiveAssetsTruncated: number };
    priceSourceAttemptLedger: { missingActiveIds?: string[]; missingActiveIdCount?: number; records: unknown[]; truncated: number };
  };
  metadata.activePriceCoverage.missingActiveAssets = metadata.activePriceCoverage.missingActiveAssets.slice(0, detailCount);
  metadata.activePriceCoverage.missingActiveAssetsTruncated = guard.activePriceCoverage.missingActiveAssets.length - detailCount;
  const ledger = metadata.priceSourceAttemptLedger;
  delete ledger.missingActiveIds;
  ledger.missingActiveIdCount = guard.priceSourceAttemptLedger.missingActiveIds.length;
  ledger.truncated += ledger.records.length - recordCount;
  ledger.records = ledger.records.slice(0, recordCount);
  return byteLength(JSON.stringify(metadata)) + 1;
}

describe("stablecoins pricing metadata", () => {
  it.each(["main", "fallback"] as const)("keeps preferred native supply findings as bounded quality on the %s path", (path) => {
    const assets: PeggedAsset[] = ACTIVE_STABLECOINS.map((coin): PeggedAsset => ({
      ...identity(coin), price: 1,
      circulating: coin.id === "usyc-hashnote" || coin.id === "sfrax-frax" ? {} : { peggedUSD: coin.id === "myrc-blox" ? 0 : 1 },
      supplySource: coin.id === "usyc-hashnote" || coin.id === "sfrax-frax" ? "onchain-supply-withheld" : coin.id === "eurc-circle" ? "onchain-circulating-supply" : "onchain-total-supply",
      ...(coin.id === "myrc-blox" || coin.id === "eurc-circle" ? { supplyRestored: true } : {}),
    }));
    const build = (stalenessCheckFailed: boolean) => buildPath(path, pathInput(assets, { stalenessCheckFailed }));
    const result = build(false);
    const metadata = metadataOf(result);
    const expectedRestoredIds = ACTIVE_STABLECOINS.filter((c) => c.id === "myrc-blox" || c.id === "eurc-circle").map((c) => c.id);
    const finding = { reason: "preferred-native-supply-unavailable", unavailableIds: { ids: ["usyc-hashnote"], total: 1, truncated: 0 }, restoredIds: { ids: expectedRestoredIds, total: 2, truncated: 0 } };
    expect(result.status).toBe("ok");
    expect(metadata.reason).toBeUndefined();
    expect(metadata.capabilities).toMatchObject({ stablecoinsCache: true, depegPipeline: true });
    expect(metadata.quality).toEqual({ reason: finding.reason, preferredNativeSupply: finding });
    const degraded = build(true);
    expect(degraded.status).toBe("degraded");
    expect(metadataOf(degraded).quality).toEqual({ reason: "price-staleness-check-failed", reasons: ["price-staleness-check-failed", finding.reason], preferredNativeSupply: finding });
    const { guard } = allMissingSizeGuardFixture();
    guard.metadata.quality = metadata.quality;
    for (const budget of [Infinity, 2000]) expect(guardedMetadata(guard, budget).quality).toEqual(metadata.quality);
    const persisted = compactCronMetadataForPersistence(JSON.stringify({ ...metadata, fullAssets: "x".repeat(100_000) }), undefined, "sync-stablecoins");
    expect(persisted.compacted).toBe(true);
    expect(metadataOf(persisted)).toMatchObject({ quality: metadata.quality, pricingYield: metadata.pricingYield, nonNavSourceDepth: metadata.nonNavSourceDepth });
  });

  it.each(["main", "fallback"] as const)("does not report healthy, observed-zero or reviewed-held preferred supply on the %s path", (path) => {
    const assets: PeggedAsset[] = ACTIVE_STABLECOINS.map((coin): PeggedAsset => ({
      ...identity(coin), price: 1,
      circulating: coin.id === "sfrax-frax" ? {} : { peggedUSD: coin.id === "usyc-hashnote" ? 0 : 1 },
      supplySource: coin.id === "sfrax-frax" ? "onchain-supply-withheld" : coin.id === "eurc-circle" ? "onchain-circulating-supply" : "onchain-total-supply",
    }));
    const result = buildPath(path, pathInput(assets));
    expect(result.status).toBe("ok");
    expect(metadataOf(result).quality).toBeUndefined();
  });

  it.each(["main", "fallback"] as const)("reports capacity holds as degraded with no depeg capability on the %s path", (path) => {
    const assets: PeggedAsset[] = ACTIVE_STABLECOINS.map((coin) => ({ ...identity(coin), price: 1, circulating: { peggedUSD: 1 } }));
    const input = { depegHeldReason: "depeg-open-event-limit-reached" as const };
    const result = buildPath(path, pathInput(assets, input));
    expect(result.status).toBe("degraded");
    expect(metadataOf(result)).toMatchObject({ reason: "depeg-open-event-limit-reached", depegHeldReason: "depeg-open-event-limit-reached", depegPipelineSucceeded: false, capabilities: { stablecoinsCache: true, depegPipeline: false } });
    const { guard } = allMissingSizeGuardFixture();
    guard.metadata.depegHeldReason = input.depegHeldReason;
    guard.metadata.reason = input.depegHeldReason;
    guard.capabilities.depegPipeline = false;
    for (const budget of [100_000, 2000]) expect(guardedMetadata(guard, budget)).toMatchObject({ depegHeldReason: input.depegHeldReason, capabilities: { depegPipeline: false } });
  });

  it("retains disabled inline GeckoTerminal provenance in final publication metadata", () => {
    const result = syncResult({ ...syncInput(pricedAssets()), gtProbe: { stats: { ...createEmptyGtProbeStats(), inlineDisabled: true, isolationReason: "worker-memory-boundary" } } });
    expect(result.status).toBe("ok");
    expect(metadataOf(result)).toMatchObject({ cacheWriteMode: "published", capabilities: { stablecoinsCache: true }, gtProbe: { inlineDisabled: true, isolationReason: "worker-memory-boundary" } });
  });

  it.each([false, true])("reports completed supply publication with bounded quality findings (quarantined=%s)", (quarantined) => {
    const result = syncResult({
      ...syncInput(pricedAssets()),
      supplyChainGuard: { flagged: 25, repaired: quarantined ? 0 : 25, quarantinedAssetIds: quarantined ? Array.from({ length: 25 }, (_, i) => `asset-${i}`) : [], unavailableAssetIds: quarantined ? ["asset-0"] : [], historyFetches: 8, stateReadFailed: false },
      supplyChainGuardStateMissing: quarantined ? "state-oversized" : undefined, syncStartSec: 9,
      missingLegsNotStarted: quarantined ? ["cusd-celo:polygon"] : [],
    });
    expect(result.status).toBe("ok");
    const metadata = metadataOf(result);
    expect(metadata.supplyChainGuard).toMatchObject({ flagged: 25, repaired: quarantined ? 0 : 25, historyFetches: 8, stateGeneration: quarantined ? null : 9, quarantinedAssetCount: quarantined ? 25 : 0, unavailableAssetCount: quarantined ? 1 : 0 });
    expect(metadata.supplyChainGuard.quarantinedAssetIds).toHaveLength(quarantined ? 20 : 0);
    expect(metadata.supplyChainGuard.state).toBeUndefined();
    expect(metadata.reason).toBeUndefined();
    expect(metadata.quality).toEqual(quarantined ? { reason: "supply-chain-dropout-quarantine", reasons: ["supply-chain-dropout-quarantine", "supply-chain-guard-state-missing", "supply-missing-leg-not-started"],
      quarantinedAssetCount: 25, unavailableAssetCount: 1, missingLegsNotStarted: { ids: ["cusd-celo:polygon"], total: 1, truncated: 0 } } : undefined);
  });

  it("names the degrading publication gap as the quality driver ahead of an informational quarantine", () => {
    const assets: PeggedAsset[] = ACTIVE_STABLECOINS.slice(Math.ceil(ACTIVE_STABLECOINS.length * 0.01)).map((a) => ({ ...identity(a), price: 1, priceSource: "coingecko", circulating: { peggedUSD: 1 } }));
    const result = syncResult({ ...syncInput(assets), supplyChainGuard: { flagged: 1, repaired: 0, quarantinedAssetIds: ["asset-0"], unavailableAssetIds: [], historyFetches: 1, stateReadFailed: false } });
    expect(result.status).toBe("degraded");
    const metadata = metadataOf(result);
    expect(metadata.reason).toBe("stablecoin-publication-gap-elevated");
    expect(metadata.quality).toEqual({ reason: "stablecoin-publication-gap-elevated", reasons: ["stablecoin-publication-gap-elevated", "supply-chain-dropout-quarantine"], quarantinedAssetCount: 1, unavailableAssetCount: 0 });
  });

  it.each([[{ depegErrorCount: 1 }, "depeg-pipeline-errors"], [{ stalenessCheckFailed: true }, "price-staleness-check-failed"]] as const)(
    "names every degraded driver in reason and quality (%o)",
    (override, reason) => {
      const result = syncResult({ ...syncInput(pricedAssets()), ...override });
      expect(result.status).toBe("degraded");
      expect(metadataOf(result)).toMatchObject({ reason, quality: { reason } });
    },
  );

  describe("depeg observation census", () => {
    const census = {
      scope: "psi-non-nav-before-supply-floor" as const, evaluatedAt: 1_777_000_000, eligibleCount: 4, observedCount: 2,
      unavailableCount: 1, belowFloorCount: 1, reasonCounts: { "supply-unavailable": 1 },
      unavailableAssets: [{ id: "gap", reason: "supply-unavailable" as const, reviewedNominalReference: false }], unavailableIdsTruncated: false,
    };
    const build = (path: "main" | "fallback", extra: Partial<PathInput>) =>
      buildPath(path, pathInput(pricedAssets(), { syncStartSec: 1_777_000_100, ...extra }));

    it.each(["main", "fallback"] as const)("handles complete, incomplete, and unavailable census on the %s path", (path) => {
      const incomplete = build(path, { depegObservation: census });
      expect(incomplete.status).toBe("ok");
      const meta = metadataOf(incomplete);
      expect(meta.reason).toBeUndefined();
      expect(meta).toMatchObject({ depegPipelineSucceeded: true, capabilities: { depegPipeline: true } });
      expect(meta.quality).toEqual({ reason: "depeg-observation-incomplete", depegObservation: { ...census, syncStartSec: 1_777_000_100 } });

      const complete = { ...census, observedCount: 3, unavailableCount: 0, reasonCounts: {} };
      expect(metadataOf(build(path, { depegObservation: complete })).quality).toEqual({ depegObservation: { ...complete, syncStartSec: 1_777_000_100 } });
      const degraded = build(path, { depegObservation: census, depegErrorCount: 1 });
      expect(degraded.status).toBe("degraded");
      expect(metadataOf(degraded).quality).toMatchObject({ reason: "depeg-pipeline-errors", reasons: ["depeg-pipeline-errors", "depeg-observation-incomplete"] });

      expect(metadataOf(build(path, { depegObservation: null, depegObservationUnavailableReason: "depeg-detection-error", depegErrorCount: 1 })).quality).toEqual({
        reason: "depeg-pipeline-errors", depegObservation: null, depegObservationUnavailableReason: "depeg-detection-error",
      });
    });

    it.each([1, 100])("bounds notice samples before coverage compaction (%i receipts)", (count) => {
      const notices = Array.from({ length: count }, (_, i) => ({ eventId: i + 1, stablecoinId: "coin", evidenceKind: "dex-aggregate" as const, evaluatedAt: 1, price: .992, deviationBps: -80, publishedAt: 1, aggregateObservedAt: 1, pricedTvlUsd: 1e6, contributorCount: 4, contributors: Array(4).fill({ family: "direct_api", protocol: "orca", chain: "solana", price: .992, deviationBps: -80, tvlUsd: 1e6, observedAt: 1, aggregateObservedAt: 1 }) }));
      const sample = sampleDepegDeadBandNotices(notices);
      expect(sample.deadBandNoticesShownCount + sample.deadBandNoticesOmittedCount).toBe(count);
      expect(sample.deadBandNoticesShownCount).toBe(Math.min(count, 2));
      const expected = mainMetadata(syncInput(pricedAssets())).activePriceCoverage;
      expect(mainMetadata({ ...syncInput(pricedAssets()), depegObservation: { ...census, ...sample } }).activePriceCoverage).toEqual(expected);
      const { guard } = allMissingSizeGuardFixture();
      const baseline = guardedMetadata(guard, Infinity).activePriceCoverage;
      guard.metadata.quality = { depegObservation: { ...census, deadBandNotices: notices } };
      const result = guardedMetadata(guard);
      expect(result.activePriceCoverage).toEqual(baseline);
      expect(result.quality.depegObservation).toMatchObject({ deadBandNoticesShownCount: 0, deadBandNoticesOmittedCount: count });
    });

    it.each([Infinity, 100_000, 2_000])("retains the census through metadata compaction (budget=%s)", (budget) => {
      const { guard } = allMissingSizeGuardFixture();
      const quality = { reason: "depeg-observation-incomplete", depegObservation: { ...census, syncStartSec: 1 } };
      guard.metadata.quality = quality;
      const metadata = guardedMetadata(guard, budget);
      expect(metadata.quality).toEqual(budget === 2_000 ? { ...quality, depegObservation: { ...quality.depegObservation, unavailableAssets: undefined, unavailableIdsDropped: true } } : quality);
    });
  });

  it("retains kava-pricefeed fallback observations and observation effectiveness across paths", () => {
    const assets: PeggedAsset[] = ACTIVE_STABLECOINS.map((a) => ({ ...identity(a), price: 1, priceSource: a.id === "usdc-circle" ? "kava-pricefeed" : "coingecko", priceConfidence: "high" }));
    const health = mainMetadata(syncInput(assets)).priceSourceHealth;
    expect(health.sourceDistribution["kava-pricefeed"]).toBe(1);
    expect(health.sourceDistribution.missing).toBe(0);
    expect(Object.values(health.sourceDistribution).reduce<number>((sum, n) => sum + Number(n), 0)).toBe(assets.length);
    const main = syncResult({ ...syncInput([]), priceObservationEffectiveness: observationEffectiveness });
    const metadata = metadataOf(main);
    const fallback = buildFallbackStablecoinsSyncResult(pathInput([], { activePriceCoverage: metadata.activePriceCoverage, priceObservationEffectiveness: observationEffectiveness }));
    for (const r of [main, fallback]) expect(metadataOf(r).priceObservationEffectiveness).toEqual(observationEffectiveness);
    expect(mainMetadata(syncInput([])).priceObservationEffectiveness).toBeUndefined();
  });

  it("separates active catalog health, value weighting, gap reviews, and calendar closures", () => {
    const activeSubset: PeggedAsset[] = ACTIVE_STABLECOINS.filter((a) => a.id !== "usdc-circle").map((a) => ({ ...identity(a), price: a.id === "usdt-tether" ? null : 1, priceSource: a.id === "usdt-tether" ? "missing" : "coingecko", priceConfidence: "high" }));
    activeSubset.push(...["upstream-only-a", "upstream-only-b"].map((id) => ({ id, name: id, symbol: "OTHER", price: null, priceSource: "missing" })));
    expect(mainMetadata(syncInput(activeSubset)).priceSourceHealth).toMatchObject({
      totalAssets: ACTIVE_IDS.size + 1, sourceDistribution: { missing: 3 }, confidenceDistribution: { high: ACTIVE_IDS.size - 2 },
      active: { totalAssets: ACTIVE_IDS.size, sourceDistribution: { missing: 2 }, confidenceDistribution: { high: ACTIVE_IDS.size - 2 } },
    });

    const review = STABLECOIN_PRICE_GAP_REVIEWS.find((e) => e.stablecoinId === "dllr-sovryn")!;
    expect(review).toBeDefined();
    const weighted = ACTIVE_STABLECOINS.map((a): PeggedAsset => {
      const circulating: Record<string, number> = a.id === "usdt-tether" ? { peggedUSD: 300e9 } : a.id === "eurc-circle" ? { peggedEUR: 3e9 } : a.id === "usyc-hashnote" ? { peggedUSD: 2e9 } : { peggedUSD: 0 };
      if (a.id === "dllr-sovryn") return { ...identity(a), price: null, priceSource: "missing", priceConfidence: null, circulating };
      if (a.id === "usyc-hashnote") return { ...identity(a), price: 1, priceSource: "chainlink-nav", priceConfidence: "single-source", circulating };
      return { ...identity(a), price: 1, priceSource: "coingecko", priceConfidence: "high", circulating };
    });
    const active = mainMetadata({ ...syncInput(weighted), syncStartSec: review.reviewedAt + Math.floor((review.expiresAt - review.reviewedAt) / 2) }).priceSourceHealth.active;
    expect(active).toMatchObject({ totalAssets: ACTIVE_IDS.size, confidenceDistribution: { high: ACTIVE_IDS.size - 2, "single-source": 1, low: 0, fallback: 0 }, confidenceMarketCapUsd: { high: 303e9, "single-source": 2e9, low: 0, fallback: 0 }, pricedMarketCapUsd: 305e9, acknowledgedMissingCount: 1 });
    expect(active.sourceDistribution.missing).toBe(1);
    expect(mainMetadata({ ...syncInput(weighted), syncStartSec: review.expiresAt + 1 }).priceSourceHealth.active.acknowledgedMissingCount).toBe(0);

    const rows = (missing: string[]) => ACTIVE_STABLECOINS.map((a) => ({ ...identity(a), price: missing.includes(a.id) ? null : 1, priceSource: missing.includes(a.id) ? "missing" : "coingecko" }));
    const mento = rows(["cadm-mento", "audm-mento", "chfm-mento", "copm-mento", "jpym-mento"]);
    for (const [syncStartSec, expected] of [[Date.UTC(2026, 9, 30, 21) / 1000, 5], [Date.UTC(2026, 10, 1, 23) / 1000, 0]]) {
      const m = mainMetadata({ ...syncInput(mento), syncStartSec });
      expect(m.priceSourceHealth.active).toMatchObject({ sourceDistribution: { missing: 5 }, acknowledgedMissingCount: 0, scheduledClosureMissingCount: expected });
      expect(m.activePriceCoverage.scheduledClosureGapIds).toHaveLength(expected);
    }
    const close = Date.UTC(2026, 9, 30, 21) / 1000;
    const prev = evaluateStablecoinActivePriceCoverage(rows(["chfm-mento"]), undefined, { nowSec: close - 900 });
    const m = mainMetadata({ ...syncInput(rows(["chfm-mento", "cadm-mento"])), syncStartSec: close + 900, previousActivePriceCoverage: prev });
    expect(m.activePriceCoverage.scheduledClosureGapIds).toEqual(["cadm-mento"]);
    expect(m.activePriceCoverage.alertEligibleIds).toContain("chfm-mento");
    expect(m.priceSourceHealth.active).toMatchObject({ sourceDistribution: { missing: 2 }, acknowledgedMissingCount: 0, scheduledClosureMissingCount: 1 });

    const supplyRows = ACTIVE_STABLECOINS.map((a): PeggedAsset => ({
      ...identity(a), price: 1, priceSource: "coingecko", priceConfidence: a.id === "usdc-circle" ? "low" : "high",
      circulating: a.id === "usdt-tether" ? { peggedUSD: 100 } : a.id === "usdc-circle" ? {} : a.id === "dai-makerdao" ? { peggedUSD: 0 } : { peggedUSD: 1 },
    }));
    const knownSubtotal = 100 + ACTIVE_STABLECOINS.length - 3;
    const sh = mainMetadata(syncInput(supplyRows)).priceSourceHealth;
    expect(sh.supplyCoverage).toEqual({ complete: false, observedCount: ACTIVE_STABLECOINS.length - 1, unavailableCount: 1 });
    expect(sh.pricedMarketCapUsd).toBe(knownSubtotal);
    expect(sh.confidenceDistribution).toMatchObject({ high: ACTIVE_STABLECOINS.length - 1, low: 1 });
    expect(sh.confidenceMarketCapUsd).toMatchObject({ high: knownSubtotal, low: 0 });
    expect(sh.active.supplyCoverage).toEqual(sh.supplyCoverage);
  });

  it("separates oracle checks and environment blocks from DEX yield", () => {
    const assets = pricedAssets(), [a0, a1] = assets;
    const source = "uniswap-v3-dex", ds = "dexscreener-exact";
    Object.assign(a0!, { priceSource: "coingecko+" + source, consensusSources: ["coingecko", source] });
    for (const asset of [a0!, a1!]) Object.assign(asset, { [pendingPriceChecks]: {
      syncedAt: 1, price: 1, source: asset.priceSource, observedAt: 1, checks: [{ kind: "dex-execution", source }],
    } });
    const { providers, dex } = mainMetadata({ ...syncInput(assets), providerDiagnostics: [
      { source: "gate", endpoint: "gate:environment-ttl", stage: "health-probe", ok: false, success: false, status: 403 },
      { source: "protocol-dex", endpoint: "multicall3-price-probes", stage: "primary", ok: true, success: true, status: null, candidateCount: 34, resolvedCount: 28 },
    ], priceObservationEffectiveness: { ...observationEffectiveness, stagingStatus: "ok", loadedObservationCount: 44, eligibleObservationCount: 38 },
    singleSourceChecks: { sources: { "chainlink-market": 2, "uniswap-v3-dex": 2 }, rejects: { "chainlink-suspect-frozen": 1 },
      eligibleAssets: 2, checkedAt: 1, checkedAssets: 2, agreeingAssets: 2, execution: { status: "not-needed" }, jupiterObservations: null },
    }).pricingYield;
    expect(providers).toMatchObject({ gate: { attempted: 0, status: "blocked" }, "chainlink-market": { heartbeatChecks: 2 }, "dexscreener-exact": { configured: 0, attempted: 0, resolved: 0, status: "not-run" } });
    expect(dex).toMatchObject({ dexYieldVersion: 2, promotedByProtocol: { "uniswap-v3-dex": 1 }, priceChecksByProtocol: { "uniswap-v3-dex": 1, "aero-dex": 0 }, ammCandidateCount: 34, ammResolvedCount: 28 });
    expect(dex.priceChecksByProtocol).not.toHaveProperty("chainlink-market");
    expect(dex.exclusionReasons).not.toHaveProperty("chainlink-suspect-frozen");
    expect(providers[ds].confirmedNoWork).toBeUndefined();
    const refresh = (cohortSize: number, attemptedBatches: number, resolved = 0, failed = false, extra = {}) =>
      mainMetadata({ ...syncInput(assets), priceObservationEffectiveness: { ...observationEffectiveness,
        dexScreenerSummary: { cohortSize, attemptedBatches, resolved, failed, ...extra } } }).pricingYield.providers[ds];
    expect(refresh(0, 0).confirmedNoWork).toBe(true);
    expect(refresh(0, 0, 0, true).status).toBe("zero");
    expect(refresh(3, 1)).toMatchObject({ configured: 3, attempted: 1, resolved: 0, status: "zero" });
    expect(refresh(3, 1, 2)).toMatchObject({ resolved: 2, status: "ok" });
    const reviewed = { acknowledgedCohort: 1, acknowledgedBatches: 1 };
    expect(refresh(1, 1, 0, false, reviewed)).toEqual({ configured: 0, attempted: 0, resolved: 0, status: "not-run", confirmedNoWork: true, acknowledgedCohort: 1 });
    expect(refresh(3, 2, 0, false, reviewed)).toMatchObject({ configured: 2, attempted: 1, resolved: 0, status: "zero" });
    const failedRefresh = refresh(1, 1, 0, true, { ...reviewed, errorClasses: ["rate-limited"] });
    expect(failedRefresh).toMatchObject({ status: "zero", errorClasses: ["rate-limited"] });
    expect(failedRefresh.confirmedNoWork).toBeUndefined();
    const dsDiag = (d: Record<string, unknown>, fail = false) =>
      mainMetadata({ ...syncInput(assets), ...(fail ? { priceObservationEffectiveness: { ...observationEffectiveness, dexScreenerSummary: { cohortSize: 0, attemptedBatches: 0, resolved: 0, failed: true } } } : {}), providerDiagnostics: [{ source: ds, stage: "fallback", endpoint: ds, status: null, ok: true, success: true, resolvedCount: 0, ...d }] }).pricingYield.providers[ds];
    expect(dsDiag({ status: 200, candidateCount: 5 })).toMatchObject({ configured: 5, attempted: 5, resolved: 0, status: "zero" });
    expect(dsDiag({ stage: "no-candidates", candidateCount: 0 }, true).status).toBe("zero");
    expect(dsDiag({ status: 500, ok: false, success: false, candidateCount: 3 })).toMatchObject({ configured: 3, attempted: 3, resolved: 0, status: "zero" });
    a1!.priceSource = ds;
    expect(mainMetadata(syncInput(assets)).pricingYield.providers[ds]).toMatchObject({ configured: 1, resolved: 1, status: "ok" });
    const binanceFor = (...statuses: (number | null)[]) => mainMetadata({
      ...syncInput(assets),
      providerDiagnostics: statuses.map((status, i) => ({ source: "binance" as const, stage: "primary" as const, endpoint: `h${i}`, status, ok: false, success: false, ...(status == null ? { errorClass: "environment-blocked" } : {}) })),
    }).pricingYield.providers.binance;
    expect(binanceFor(403, 403)).toMatchObject({ blocked: true, blockedStatus: 403, blockedStatuses: [403], status: "blocked" });
    expect(binanceFor(451, 403)).toMatchObject({ blocked: true, blockedStatuses: [403, 451], status: "blocked" });
    for (const statuses of [[null], [403, null]]) {
      expect(binanceFor(...statuses).blocked).toBe(true);
      expect(binanceFor(...statuses)).not.toHaveProperty("blockedStatuses");
    }
    expect(binanceFor(403, 451).blockedStatus).toBeUndefined();
    expect(binanceFor(403, 503)).toMatchObject({ status: "zero" });
    expect(binanceFor(403, 503).blocked).toBeUndefined();
  });

  it.each([
    ["a missing set", 403, null, null, null],
    ["a missing mixed set", null, null, null, null],
    ["a malformed set", 403, "{", null, null],
    ["a contradictory set", 403, "[403,451]", null, null],
    ["an unsupported status", 200, "[200]", null, null],
    ["a partly unsupported set", null, "[200,403]", null, null],
    ["a set with a server error", null, "[403,500]", null, null],
    ["an unsupported set", null, "[-2,700]", null, null],
    ["a proven 403 set", 403, "[403]", null, [403]],
    ["a proven 451 set", 451, "[451]", null, [451]],
    ["a proven mixed set", null, "[403,451]", null, [403, 451]],
    ["a missing set that a live 403 probe proves", 403, null, [403, 403], [403]],
    ["a missing set that a live mixed probe proves", null, null, [403, 451], [403, 451]],
  ] as const)("carries %s from D1 through to the Binance outage review", async (_label, blockedStatus, blockedStatuses, probe, proven) => {
    const fixtures = createLatestSchemaFixtureTracker(), now = 1_777_000_000;
    try {
      const { db } = fixtures.open();
      await db.prepare(`INSERT INTO pricing_provider_runtime_state
        (provider_id, availability, blocked_status, blocked_statuses, blocked_at, next_probe_at, updated_at)
        VALUES ('binance', 'blocked', ?, ?, ?, ?, ?)`).bind(blockedStatus, blockedStatuses, now - 3_600, probe ? now : now + 3_600, now - 3_600).run();
      const fetchMock = mockFetch([
        { match: "data-api.binance.vision", body: "blocked", status: probe?.[0] ?? 403 },
        { match: () => true, body: "blocked", status: probe?.[1] ?? 403 },
      ]);
      const outcome = await fetchBinancePricesForRun(db, createBinanceFetchSession(), undefined, now);
      expect(fetchMock.mock.calls).toHaveLength(probe ? 2 : 0);
      // The fallback path reports untouched providers as not-run, so the canary grades Binance alone.
      const metadata = buildPath("fallback", pathInput(pricedAssets(), { providerDiagnostics: outcome.value.diagnostics })).metadata!;
      const binance = JSON.parse(metadata).pricingYield.providers.binance;
      expect(binance).toMatchObject({ blocked: true, resolved: 0, status: "blocked" });
      expect([binance.blockedStatus, binance.blockedStatuses]).toEqual(proven ? [proven.length === 1 ? proven[0] : undefined, proven] : [undefined, undefined]);
      for (const startedAt of [now - 60, now - 960]) {
        await db.prepare("INSERT INTO cron_runs (job, started_at, duration_ms, status, metadata) VALUES ('sync-stablecoins', ?, 1, 'ok', ?)").bind(startedAt, metadata).run();
      }
      const canary = await PRICING_CANARY_CHECKS.find((check) => check.checkId === "pricing-provider-zero-yield")!.run(db, now, {
        pricingProviderKnownOutages: [{ provider: "binance", blockedStatuses: [403, 451], owner: "ops", reason: "fixture",
          sources: ["https://example.org"], reviewedAt: now - 60, expiresAt: now + 60 }],
      });
      expect(canary.status).toBe(proven ? "ok" : "degraded");
      expect(canary.metadata?.acknowledgedProviders).toEqual(proven ? ["binance"] : undefined);
      if (!proven) expect(canary.error).toMatch(/^binance blocked \(0\/\d+, statuses=unknown/);
    } finally {
      fixtures.closeAll();
      vi.unstubAllGlobals();
    }
  });

  it("keeps health evidence intact after scheduler metadata enrichment and terminal compaction", async () => {
    const sentinel = "full-asset-payload-must-not-be-persisted";
    const diag = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`diagnostic${i}`, "x".repeat(500)]));
    const assets = ACTIVE_STABLECOINS.map((c, index) => ({ ...identity(c), price: 1, priceSource: "defillama-list", priceConfidence: "single-source" as const, circulating: index === 0 ? {} : { peggedUSD: 1 }, diagnosticSentinel: sentinel })) as PeggedAsset[];
    const result = syncResult({
      ...syncInput(assets),
      canonicalDeduplication: { duplicateRows: 1, affectedIds: assets.map((a) => a.id) },
      enrichStats: diag(36), priceValidationStats: { rejected: [] },
      providerDiagnostics: [
        { source: "binance" as const, stage: "primary" as const, endpoint: "binance.example.com", status: 200, ok: true, success: true, ...diag(40) },
        { source: "kraken" as const, stage: "primary" as const, endpoint: "kraken.example.com", status: 200, ok: true, success: true, candidateCount: 3, resolvedCount: 2, ...diag(40) },
      ],
    });
    expect(byteLength(result.metadata!)).toBeLessThan(MAX_CRON_METADATA_BEFORE_SCHEDULER_ENRICHMENT_BYTES);
    expect(result.metadata).not.toContain(sentinel);
    const enriched = normalizeCronMetadataWithLease(result, {
      leaseOwner: "sync-stablecoins:scheduled:00000000-0000-4000-8000-000000000000", renewFailures: 0, leaseLost: false,
      leaseTtlSec: 600, leaseHeartbeatSec: 30, leaseMaxRenewFailures: 3, leaseRenewAttempts: 4, leaseRenewSuccesses: 4,
      leaseRenewFailuresTotal: 0, leaseLastRenewedAt: 1_777_000_120, slotStartedAt: 1_777_000_000, scheduleKey: "*/15 * * * *",
      producerPath: "worker/src/cron/sync-stablecoins/index.ts", invocationId: "00000000-0000-4000-8000-000000000001",
      workerVersion: "test-version", attemptNo: 1, producerKind: "scheduled",
    });
    const persisted = compactCronMetadataForPersistence(enriched, undefined, "sync-stablecoins");
    expect(persisted.compacted).toBe(false);
    const metadata = metadataOf(persisted) as Record<string, unknown>;
    expect(metadata.metadataCompactedBySizeGuard).toBe(true);
    expect(metadata.canonicalDeduplication).not.toHaveProperty("dedupedAssets");
    expect(metadata.activePublicationCoverage).toMatchObject({ complete: true });
    expect(metadata.activePriceCoverage).toMatchObject({ complete: true, pricedActiveCount: ACTIVE_STABLECOINS.length, missingPriceCount: 0 });
    const health = PriceSourceHealthSchema.parse(metadata.priceSourceHealth);
    const coverage = { complete: false, observedCount: ACTIVE_STABLECOINS.length - 1, unavailableCount: 1 };
    expect(health.active?.supplyCoverage).toEqual(coverage);

    const { guard } = allMissingSizeGuardFixture();
    Object.assign(guard, { priceSourceHealth: health, pricingYield: metadata.pricingYield, nonNavSourceDepth: metadata.nonNavSourceDepth });
    guard.activePriceCoverage.nominalReferenceCount = 2;
    guard.publicationCoverage.missingActiveIds = Array.from({ length: 5_000 }, (_, index) => `synthetic-active-id-${index}`);
    const terminal = buildSizeGuardedStablecoinsSyncMetadata(guard);
    expect(byteLength(terminal)).toBeLessThan(MAX_CRON_METADATA_BEFORE_SCHEDULER_ENRICHMENT_BYTES);
    const terminalMeta = JSON.parse(terminal);
    expect(terminalMeta).toMatchObject({ sizeGuardEvidenceDropped: true, pricingYield: metadata.pricingYield, nonNavSourceDepth: metadata.nonNavSourceDepth, activePriceCoverage: { nominalReferenceCount: 2 } });
    expect(metadata.pricingYield).toMatchObject({ providers: { binance: { attempted: null }, kraken: { attempted: 3, resolved: 2 } } });
    expect(byteLength(JSON.stringify(metadata.pricingYield))).toBeLessThan(1_536);
    expect(PriceSourceHealthSchema.parse(terminalMeta.priceSourceHealth).active?.supplyCoverage).toEqual(coverage);
    const fb = buildFallbackStablecoinsSyncResult(pathInput(assets, { enrichStats: diag(36), providerDiagnostics: [{ source: "binance", stage: "health-probe", endpoint: "binance:environment-ttl", status: 451, ok: false, success: false, errorClass: "environment-blocked", rejectionReasonCounts: { blocked: 1 }, ...diag(40) } as never] }));
    expect(byteLength(fb.metadata!)).toBeLessThan(MAX_CRON_METADATA_BEFORE_SCHEDULER_ENRICHMENT_BYTES);
    expect(metadataOf(fb)).toMatchObject({ priceSourceHealth: { totalAssets: assets.length }, pricingYield: { providers: { binance: { blocked: true, status: "blocked" } }, dex: { dexGenerationAt: null } }, nonNavSourceDepth: expect.any(Object) });

    for (const runMetadata of [persisted.metadata, terminal]) {
      // The runner stamps the generation clock that the served cache must match.
      const recorded = JSON.stringify({ ...JSON.parse(runMetadata!), outputPublishedAt: 1_777_000_000 });
      const report = await loadSupplyIntegrityReport(mockD1([{ match: "WHERE job = 'sync-stablecoins'", rows: [
        { started_at: 1_777_000_000, status: "ok", metadata: recorded, served_generation: 1_777_000_000, served_run_in_flight: 0 }] }]), 1_777_000_000);
      expect(report.availability).toMatchObject({ status: "ok", reason: null, observedCount: coverage.observedCount, unavailableCount: coverage.unavailableCount });
    }
  });

  it("reports missing active prices without downgrading a complete row publication", () => {
    const first = ACTIVE_STABLECOINS[0]!;
    const assets = ACTIVE_STABLECOINS.map((c) => ({
      ...identity(c), price: c.id === first.id ? null : 1, priceSource: c.id === first.id ? "coingecko" : "defillama-list",
      priceConfidence: "single-source" as const, priceObservedAt: 1_776_999_900, circulating: { peggedUSD: c.id === first.id ? 125_500 : 1 },
    })) as PeggedAsset[];
    const result = syncResult({
      ...syncInput(assets),
      previousActivePriceCoverage: {
        missingActiveIds: [first.id],
        missingActiveAssets: [{ stablecoinId: first.id, symbol: first.symbol, marketCapUsd: 125_500, currentPrice: null, currentSource: null, currentObservedAt: null, currentConfidence: null, consecutiveMissingGenerations: 1, lastAcceptedPrice: 1.002, lastAcceptedSource: "pyth", lastAcceptedObservedAt: 1_776_999_000, rejectionReason: "no-accepted-price", alertEligible: false }],
      },
      previousAcceptedAssetsById: new Map([[first.id, { id: first.id, symbol: first.symbol, price: null }]]),
    });
    const metadata = metadataOf(result);
    expect(result.status).toBe("ok");
    expect(metadata.activePublicationCoverage.complete).toBe(true);
    expect(metadata.capabilities.stablecoinsCache).toBe(true);
    expect(metadata.activePriceCoverage).toMatchObject({ complete: false, missingActiveIds: [first.id], affectedMarketCapUsd: 125_500, alertEligibleIds: [first.id] });
    expect(metadata.activePriceCoverage.missingActiveAssets[0]).toMatchObject({ symbol: first.symbol, consecutiveMissingGenerations: 2, lastAcceptedPrice: 1.002, lastAcceptedSource: "pyth", lastAcceptedObservedAt: 1_776_999_000, rejectionReason: "no-accepted-price", alertEligible: true });
  });

  it.each([
    ["routine", 1, "ok", true, undefined],
    ["elevated", Math.ceil(ACTIVE_STABLECOINS.length * 0.01), "degraded", true, "stablecoin-publication-gap-elevated"],
    ["systemic", Math.floor(ACTIVE_STABLECOINS.length * 0.1) + 1, "degraded", false, "stablecoin-publication-gap-systemic"],
  ] as const)("bands a %s publication gap", (_band, missingCount, status, cacheSafe, reason) => {
    const assets = ACTIVE_STABLECOINS.slice(missingCount).map((c) => ({ ...identity(c), price: 1, priceSource: "defillama-list", priceConfidence: "single-source" as const, priceObservedAt: 1_776_999_900, circulating: { peggedUSD: 1 } })) as PeggedAsset[];
    const result = syncResult(syncInput(assets));
    const metadata = metadataOf(result);
    expect(result.status).toBe(status);
    expect(metadata.reason).toBe(reason);
    expect(metadata.capabilities.stablecoinsCache).toBe(cacheSafe);
    expect(metadata.activePublicationCoverage).toMatchObject({ complete: false });
    expect(metadata.activePublicationCoverage.missingActiveIds).toHaveLength(missingCount);
  });

  it("compacts all-asset gap state below the cron metadata limit without losing streak state", () => {
    const assets = ACTIVE_STABLECOINS.map((c) => ({ ...identity(c), price: null, circulating: { peggedUSD: 1 } })) as PeggedAsset[];
    const result = syncResult({
      ...syncInput(assets),
      previousAcceptedAssetsById: new Map(assets.map((a) => [a.id, { id: a.id, symbol: a.symbol, price: 1, priceSource: "coingecko", priceObservedAt: 1_776_999_000 }])),
    });
    expect(byteLength(result.metadata!)).toBeLessThan(MAX_CRON_METADATA_BEFORE_SCHEDULER_ENRICHMENT_BYTES);
    const metadata = metadataOf(result);
    expect(metadata.activePriceCoverage.missingActiveAssets).toHaveLength(20);
    expect(metadata.activePriceCoverage.missingActiveAssetsTruncated).toBe(ACTIVE_STABLECOINS.length - 20);
    expect(metadata.activePriceCoverage.missingActiveState).toHaveLength(ACTIVE_STABLECOINS.length);
  });

  it("retains missing-asset source attempts when the metadata size guard compacts diagnostics", () => {
    const missingId = ACTIVE_STABLECOINS[0]!.id;
    const assets = ACTIVE_STABLECOINS.map((c) => ({ ...identity(c), price: null, circulating: { peggedUSD: 1 } })) as PeggedAsset[];
    const result = syncResult({
      ...syncInput(assets),
      priceObservationEffectiveness: observationEffectiveness,
      providerDiagnostics: [{
        source: "coinmarketcap", stage: "fallback", endpoint: "pro-api.coinmarketcap.com/v3/cryptocurrency/quotes/latest",
        status: 200, ok: true, success: false,
        assetAttempts: [{ assetId: missingId, adapter: "coinmarketcap", source: "coinmarketcap", target: "slug:missing", state: "attempted", result: "rejected", rejectionClass: "stale", candidateAt: 1_777_000_000, observedAt: 1_776_900_000, replaySafe: false }],
      }],
      previousAcceptedAssetsById: new Map(assets.map((a) => [a.id, { id: a.id, symbol: a.symbol, price: 1, priceSource: "intentionally-overlong-source-".repeat(20), priceObservedAt: 1_776_999_000 }])),
    });
    expect(byteLength(result.metadata!)).toBeLessThan(MAX_CRON_METADATA_BEFORE_SCHEDULER_ENRICHMENT_BYTES);
    const metadata = metadataOf(result);
    expect(metadata.metadataCompactedBySizeGuard).toBe(true);
    expect(metadata.priceObservationEffectiveness).toEqual(observationEffectiveness);
    expect(metadata.activePriceCoverage.missingActiveIds).toContain(missingId);
    expect(metadata.priceSourceAttemptLedger.missingActiveIdCount).toBe(ACTIVE_STABLECOINS.length);
    expect(metadata.priceSourceAttemptLedger.records).toContainEqual([missingId, "coinmarketcap", "coinmarketcap", null, "slug:missing", "rejected", "stale", 1_777_000_000, 1_776_900_000, false]);
  });

  it.each(["main", "fallback"] as const)("drops raw attempts and persisted acknowledgedGap keys on the %s path", (path) => {
    const review = STABLECOIN_PRICE_GAP_REVIEWS.find((e) => e.stablecoinId === "dllr-sovryn")!;
    const assets = ACTIVE_STABLECOINS.map((a): PeggedAsset => ({ ...identity(a), price: a.id === review.stablecoinId ? null : 1, priceSource: a.id === review.stablecoinId ? "missing" : "coingecko", circulating: { peggedUSD: 1 } }));
    const syncStartSec = review.reviewedAt + Math.floor((review.expiresAt - review.reviewedAt) / 2);
    const attempt: PricingAssetAttemptRecord = { assetId: review.stablecoinId, adapter: "coinmarketcap", source: "coinmarketcap", target: "slug:x", state: "attempted", result: "rejected", rejectionClass: "stale", candidateAt: syncStartSec, observedAt: syncStartSec, replaySafe: false };
    const activePriceCoverage = evaluateStablecoinActivePriceCoverage(assets, undefined, { nowSec: syncStartSec });
    expect(activePriceCoverage.missingActiveAssets[0]!.acknowledgedGap).toBeTruthy();
    const providerDiagnostics = [{ source: "coinmarketcap" as const, stage: "fallback" as const, endpoint: "cmc", status: 200, ok: true, success: false, assetAttempts: [attempt] }];
    const input = pathInput(assets, { syncStartSec, activePriceCoverage, providerDiagnostics,
      enrichStats: { providerDiagnostics }, authoritativeOverrideStats: { assetAttempts: [attempt] } as never });
    const serialized = buildPath(path, input).metadata!, metadata = JSON.parse(serialized);
    expect(serialized).not.toContain("assetAttempts");
    expect(metadata.providerDiagnostics[0]).toHaveProperty("endpoint", "cmc");
    expect(metadata.priceSourceAttemptLedger.records).toHaveLength(2);
    expect(metadata.activePriceCoverage.pricedActiveIds).toHaveLength(ACTIVE_IDS.size - 1);
    expect(metadata.activePriceCoverage.missingActiveAssets[0]).not.toHaveProperty("acknowledgedGap");
    expect(ActivePriceCoverageHealthSchema.safeParse({ ...metadata.activePriceCoverage, status: "incomplete", observedAt: null }).success).toBe(true);
  });

  it.each(["main", "fallback"] as const)("keeps on-chain stages and failures through the diagnostic cap on the %s path", (path) => {
    const row = (source: string, success = true) => ({ source, stage: "primary", endpoint: source, status: null, ok: success, success, candidateCount: 1, resolvedCount: Number(success) });
    const persisted = (rows: object[]) => metadataOf(buildPath(path, pathInput(pricedAssets(), { providerDiagnostics: rows as never })));
    // Production order: on-chain stages and fallback passes land after the books.
    const head = [row("kraken"), row("coinbase", false), ...Array.from({ length: 12 }, () => row("coinbase")), row("curve-onchain"),
      ...["okx", "bitget", "bitvavo", "gate", "kucoin"].map((source) => row(source, false))];
    const tail = [row("protocol-dex", false), row("hive-native-cg", false), row("jupiter")], v4 = { ...row("uniswap-v4-onchain"), elapsedMs: 12 };
    for (const rows of [[...head, ...tail], [...head, v4, ...tail]]) {
      const omitted = rows.length - 20, metadata = persisted(rows);
      expect(metadata.providerDiagnostics).toEqual([...rows.slice(0, 14 - omitted), ...rows.slice(14), `[${omitted} more: coinbase ok x${omitted}]`]);
      expect(metadata.pricingYield.providers.coinbase).toMatchObject({ attempted: 13, resolved: 12 });
    }
    const outage = [...Array.from({ length: 20 }, () => row("okx", false)), v4];
    expect(persisted(outage).providerDiagnostics).toEqual([...outage.slice(0, 19), v4, "[1 more: okx failed x1]"]);
    expect(persisted(head).providerDiagnostics).toEqual(head);
  });

  it("degrades size-guarded metadata through bounded rungs and fails closed when no rung fits", () => {
    const { guard } = allMissingSizeGuardFixture(), midBytes = sizeGuardRungBudget(guard, 10, 6);
    const midBudget = buildSizeGuardedStablecoinsSyncMetadata(guard, midBytes);
    expect(byteLength(midBudget)).toBeLessThan(midBytes);
    const mid = JSON.parse(midBudget);
    expect(mid.metadataCompactedBySizeGuard).toBe(true);
    expect(mid.activePriceCoverage.missingActiveIds).toHaveLength(ACTIVE_STABLECOINS.length);
    expect(mid.activePriceCoverage.missingActiveState).toHaveLength(ACTIVE_STABLECOINS.length);
    expect(mid.activePriceCoverage.missingActiveAssets).toHaveLength(10);
    expect(mid.priceSourceAttemptLedger.records).toHaveLength(6);
    const termBudget = buildSizeGuardedStablecoinsSyncMetadata(guard, 2_000);
    expect(byteLength(termBudget)).toBeLessThan(2_000);
    const term = JSON.parse(termBudget);
    expect(term).toMatchObject({ metadataCompactedBySizeGuard: true, sizeGuardEvidenceDropped: true });
    expect(term).not.toHaveProperty("priceSourceAttemptLedger");
    expect(term.activePriceCoverage).not.toHaveProperty("missingActiveIds");
  });

  it("treats terminal size-guard payloads as unavailable continuity and preserves streaks across late rungs", async () => {
    const { assets, guard } = allMissingSizeGuardFixture();
    const terminalMetadata = buildSizeGuardedStablecoinsSyncMetadata(guard, 2_000);
    expect(await loadPreviousStablecoinActivePriceCoverage(mockD1([{ match: "activePriceCoverage", rows: [], first: { metadata: terminalMetadata } }]), 1_777_000_000)).toMatchObject({ status: "read-error", reason: "previous-coverage-malformed" });

    const lateRungMetadata = buildSizeGuardedStablecoinsSyncMetadata(guard, sizeGuardRungBudget(guard, 0, 0));
    const lateRung = JSON.parse(lateRungMetadata);
    expect(lateRung.activePriceCoverage.missingActiveAssets).toHaveLength(0);
    expect(lateRung.activePriceCoverage.missingActiveAssetsTruncated).toBe(ACTIVE_STABLECOINS.length);
    const prior = await loadPreviousStablecoinActivePriceCoverage(mockD1([{ match: "activePriceCoverage", rows: [], first: { metadata: lateRungMetadata } }]), 1_777_000_000);
    expect(prior.status).toBe("ok");
    if (prior.status !== "ok") throw new Error("Expected readable late-rung continuity");
    expect(prior.coverage.missingActiveIds).toHaveLength(ACTIVE_STABLECOINS.length);
    expect(prior.coverage.missingActiveAssets).toHaveLength(ACTIVE_STABLECOINS.length);
    const nextGeneration = evaluateStablecoinActivePriceCoverage(assets, undefined, { previousCoverage: prior.coverage });
    expect(nextGeneration.maxConsecutiveMissingGenerations).toBe(2);
    expect(nextGeneration.missingActiveAssets.every((d) => d.consecutiveMissingGenerations === 2)).toBe(true);
  });
});

describe("priced-cohort collapse", () => {
  const pricedAssets = (n: number) => ACTIVE_STABLECOINS.map((c, i): PeggedAsset => ({
    ...identity(c), price: i < n ? null : 1, priceSource: i < n ? "missing" : "defillama-list",
    priceConfidence: "single-source", circulating: { peggedUSD: 1 },
  }));
  const previousFullCohort = { missingActiveIds: [], missingActiveAssets: [], pricedActiveCount: ACTIVE_STABLECOINS.length, expectedActiveCount: ACTIVE_STABLECOINS.length };

  it("degrades a run whose priced cohort drops materially against the previous generation", () => {
    const run = (n: number, previousActivePriceCoverage = previousFullCohort) =>
      syncResult({ ...syncInput(pricedAssets(n)), previousActivePriceCoverage });
    const result = run(40);
    expect(result.status).toBe("degraded");
    expect(metadataOf(result)).toMatchObject(COLLAPSED);
    expect(run(4).status).toBe("ok");
    expect(run(4, { ...previousFullCohort, pricedActiveCount: 8 }).status).toBe("ok");
    const zero = syncResult(syncInput(pricedAssets(ACTIVE_STABLECOINS.length)));
    expect(zero.status).toBe("degraded");
    expect(metadataOf(zero)).toMatchObject({ reason: COLLAPSED.reason });
    const single = run(1);
    expect(single.status).toBe("ok");
    expect(metadataOf(single).reason).toBeUndefined();
  });

  it("degrades a CoinGecko-supply-fallback publication whose priced cohort collapses", () => {
    const assets = pricedAssets(40);
    const result = buildFallbackStablecoinsSyncResult(pathInput(assets, { previousActivePriceCoverage: previousFullCohort }));
    expect(result.status).toBe("degraded");
    expect(metadataOf(result)).toMatchObject(COLLAPSED);
  });

  it("records unavailable open-depeg continuity in quality without degrading sync status", () => {
    const run = (openDepegContinuity: PathInput["openDepegContinuity"]) => {
      const result = syncResult({ ...syncInput(pricedAssets(0)), openDepegContinuity });
      expect(result.status).toBe("ok");
      expect(metadataOf(result).openDepegContinuity).toMatchObject(openDepegContinuity!);
      return metadataOf(result).quality;
    };
    expect(run({ status: "ok", openEventCount: 1, publishedCount: 1, publishedAssetIds: ["pmusd-raac"] })).toBeUndefined();
    const unavailableReason = "open-depeg-read-failed";
    expect(run({ status: "unavailable", unavailableReason, openEventCount: null, publishedCount: 0 }))
      .toMatchObject({ reason: "open-depeg-continuity-unavailable", openDepegContinuityUnavailableReason: unavailableReason });
  });
});
