import { EXECUTION_SOURCES } from "../../lib/price-execution-sources";
import type { RejectedSevereQuote } from "./enrich-prices-shared";
import type { PriceObservationEffectiveness } from "./price-corroboration-observations";
import type { PriceValidationResult } from "./post-enrichment";
import type { OpenDepegContinuitySummary } from "../../lib/open-confirmed-depegs";
import type {
  DepegHoldReason,
  DepegObservationCensus,
  DepegObservationUnavailableReason,
} from "../depeg-detection/types";
import { HiveMarketDiagnosticSchema } from "@shared/types/hive-market-price";
import { WORKER_ACTIVE_IDS, WORKER_ACTIVE_STABLECOINS, WORKER_FROZEN_IDS } from "@shared/lib/stablecoins/worker-runtime-registry";
import {
  BINANCE_MARKETS,
  BITSTAMP_MARKETS,
  COINBASE_PRODUCTS,
  GLOBAL_CEX_MARKETS,
  KRAKEN_MARKETS,
  type GlobalCexVenueKey,
} from "@shared/lib/pricing-provider-config";
import { CHAINLINK_MARKET_FEEDS } from "@shared/lib/chainlink-market-feeds";
import { CURVE_POOL_CONFIGS } from "@shared/lib/curve-pool-configs";
import {
  computeNonNavSourceDepth,
  toCompactNonNavSourceDepth,
  type CompactNonNavSourceDepth,
} from "@shared/lib/price-source-depth";
import { pendingPriceChecks } from "../../lib/pegged-asset";
import { readRecord } from "@shared/lib/type-guards";
import { getCirculatingRawOrNull } from "@shared/lib/supply";
import { getOnchainSupplyHoldReason, prefersOnChainSupplyMcap } from "@shared/lib/onchain-supply-probe";
import { hasMissingPrice, type PeggedAsset } from "./enrich-prices";
import { buildSyncMetadata, createDegradedSyncResult, type CronResult, type PriceSourceHealth, type TrackedCoverageRestoreResult } from "./shared";
import type { CanonicalDeduplicationResult } from "./phase-helpers";
import type { SupplyGapReconciliationResult } from "./supply-gap-reconciliation";
import type { ChainDropoutStateMissingReason, SupplyChainGuardResult } from "./chain-dropout-guard";
import type { GtProbeStats } from "../../lib/geckoterminal-price-probe-stats";
import {
  createEmptyPriceSourceHealthDistribution,
  isPriceSourceHealthBucketKey,
  normalizePricingSourceKeys,
  splitCompositePriceSource,
} from "@shared/lib/pricing-sources";
import { getPricingSourceRegistryEntry } from "@shared/lib/pricing-source-registry";
import { isHardPricingTrustTier, isObservedPrice } from "@shared/lib/pricing-source-policy";
import type {
  PricingAssetAttemptRecord,
  PricingProviderAttemptDiagnostic,
} from "../../lib/pricing-provider-diagnostics";
import type { AuthoritativeLivePriceOverrideStats } from "../../lib/authoritative-price-sources";
import {
  STABLECOIN_ACTIVE_PRICE_COVERAGE_COLLAPSE,
  classifyStablecoinPublicationGap,
  compactStablecoinActivePriceCoverage,
  evaluateStablecoinActivePriceCoverage,
  evaluateStablecoinPublicationCoverage,
  resolveStablecoinPriceGapReviews,
  type PreviousStablecoinActivePriceCoverage,
  type StablecoinPriceCoverageAsset,
  type StablecoinPublicationCoverage,
  type StablecoinPublicationGapBand,
  type StablecoinActivePriceCoverage,
} from "../../lib/stablecoin-publication-coverage";
import { MAX_CRON_METADATA_BEFORE_SCHEDULER_ENRICHMENT_BYTES } from "../../lib/cron-metadata-persistence";

const MAX_DIAGNOSTIC_ARRAY_ITEMS = 20;
const MAX_DIAGNOSTIC_OBJECT_KEYS = 40;
const MAX_DIAGNOSTIC_STRING_CHARS = 500;
const MAX_DIAGNOSTIC_DEPTH = 4;
/** Headroom reserved for wrapper-appended `d1Cost`, `onchainPartition`, and Binance runtime state. */
const STABLECOINS_WRAPPER_METADATA_HEADROOM_BYTES = 1_280;
const MAX_STABLECOINS_CRON_METADATA_BYTES =
  MAX_CRON_METADATA_BEFORE_SCHEDULER_ENRICHMENT_BYTES - STABLECOINS_WRAPPER_METADATA_HEADROOM_BYTES;
const MAX_PRICE_SOURCE_ATTEMPT_LEDGER_RECORDS = 100;

const WORKER_ACTIVE_NAV_IDS: ReadonlySet<string> = new Set(
  WORKER_ACTIVE_STABLECOINS.filter((coin) => coin.flags.navToken).map((coin) => coin.id),
);

const CURVE_CONFIGURED_ASSET_COUNT = new Set(CURVE_POOL_CONFIGS.map((config) => config.stablecoinId)).size;

const EXECUTION_CHECK_PROTOCOLS = [...EXECUTION_SOURCES.values()];

export type CorePricingYieldProvider =
  | "binance"
  | "kraken"
  | "coinbase"
  | "bitstamp"
  | "curve-onchain"
  | "dexscreener-exact";

export type Tier2PricingYieldProvider = GlobalCexVenueKey | "chainlink-market";
export type PricingYieldProvider = CorePricingYieldProvider | Tier2PricingYieldProvider;

export interface PricingProviderYieldEntry {
  heartbeatChecks?: number;
  heartbeatExclusions?: Record<string, number>;
  configured: number;
  attempted: number | null;
  resolved: number;
  confirmedNoWork?: true;
  blocked?: boolean;
  blockedStatus?: number | null;
  /** Every distinct HTTP block status, sorted. Absent when any host's status is unknown. */
  blockedStatuses?: number[];
  /** Reviewed price gaps left out of configured and attempted. */
  acknowledgedCohort?: number;
  errorClasses?: string[];
  consecutiveBlocked?: number;
  blockedAgeSec?: number | null;
  status: "ok" | "degraded" | "blocked" | "zero" | "not-run";
}

export interface PricingYieldSummary {
  providers: Record<CorePricingYieldProvider, PricingProviderYieldEntry> &
    Partial<Record<Tier2PricingYieldProvider, PricingProviderYieldEntry>>;
  dex: {
    dexYieldVersion: 2;
    promotedAggregate: number;
    promotedByProtocol: Record<string, number>;
    priceChecksByProtocol: Record<string, number>;
    exclusionReasons: Record<string, number>;
    dexGenerationAt?: number | null;
    ammCandidateCount?: number;
    ammResolvedCount?: number;
  };
}

export interface PriceSourceAttemptLedger {
  version: 1;
  missingActiveIds: string[];
  recordCount: number;
  truncated: number;
  records: PricingAssetAttemptRecord[];
}

export type CompactPriceSourceAttempt = readonly [
  assetId: string,
  adapter: string,
  source: string,
  chain: string | null,
  target: string | null,
  outcome: string,
  rejectionClass: string | null,
  candidateAt: number | null,
  observedAt: number | null,
  replaySafe: boolean,
];

function buildPriceSourceAttemptLedger(input: {
  missingActiveIds: readonly string[];
  providerDiagnostics: readonly PricingProviderAttemptDiagnostic[];
  authoritativeOverrideStats?: AuthoritativeLivePriceOverrideStats;
}): PriceSourceAttemptLedger {
  const missingIds = new Set(input.missingActiveIds);
  const allAttempts = [
    ...(input.authoritativeOverrideStats?.assetAttempts ?? []),
    ...input.providerDiagnostics.flatMap((diagnostic) => diagnostic.assetAttempts ?? []),
  ].filter((attempt) => missingIds.has(attempt.assetId));
  const records = allAttempts.slice(0, MAX_PRICE_SOURCE_ATTEMPT_LEDGER_RECORDS);
  return {
    version: 1,
    missingActiveIds: [...input.missingActiveIds],
    recordCount: allAttempts.length,
    truncated: Math.max(0, allAttempts.length - records.length),
    records,
  };
}

function compactPriceSourceAttemptRecord(attempt: PricingAssetAttemptRecord): CompactPriceSourceAttempt {
  return [
    attempt.assetId,
    attempt.adapter,
    attempt.source,
    attempt.chain ?? null,
    attempt.target ?? null,
    attempt.state === "skipped"
      ? `skipped:${attempt.skipReason ?? "unknown"}`
      : attempt.result ?? "attempted",
    attempt.rejectionClass ?? null,
    attempt.candidateAt ?? null,
    attempt.observedAt ?? null,
    attempt.replaySafe,
  ];
}

function compactPriceSourceAttemptLedger(ledger: PriceSourceAttemptLedger): Omit<PriceSourceAttemptLedger, "records"> & {
  records: CompactPriceSourceAttempt[];
} {
  return {
    ...ledger,
    records: ledger.records.map(compactPriceSourceAttemptRecord),
  };
}

// The price-source attempt ledger is the persisted per-asset view, so run
// metadata drops the raw attempt arrays it was built from.
function withoutAssetAttempts<T extends { assetAttempts?: unknown }>(value: T): Omit<T, "assetAttempts"> {
  const { assetAttempts: _assetAttempts, ...rest } = value;
  return rest;
}

/** Enrichment stats embed the same provider diagnostics; strip that copy as well. */
function enrichmentWithoutAssetAttempts(value: unknown): unknown {
  const record = readRecord(value);
  if (!record || !Array.isArray(record.providerDiagnostics)) return value;
  return { ...record, providerDiagnostics: record.providerDiagnostics.map((diagnostic: unknown) => {
    const row = readRecord(diagnostic);
    return row ? withoutAssetAttempts(row) : diagnostic;
  }) };
}

// Readers re-hydrate acknowledgedGap from registry review truth
// (parseMissingActivePriceDetail), so persisting it only costs bytes. Omit the
// optional key entirely: stripping only its fields would fail
// ActivePriceCoverageHealthSchema on read-back.
function omitPersistedAcknowledgedGaps<T extends { missingActiveAssets: readonly { acknowledgedGap?: unknown }[] }>(
  coverage: T,
): T {
  return {
    ...coverage,
    missingActiveAssets: coverage.missingActiveAssets.map(({ acknowledgedGap: _acknowledgedGap, ...detail }) => detail),
  };
}

function compactDiagnosticValue(value: unknown, depth = 0): unknown {
  if (value == null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") {
    return value.length <= MAX_DIAGNOSTIC_STRING_CHARS
      ? value
      : `${value.slice(0, MAX_DIAGNOSTIC_STRING_CHARS)}...`;
  }
  if (depth >= MAX_DIAGNOSTIC_DEPTH) return "[truncated-depth]";
  if (Array.isArray(value)) {
    const compacted = value
      .slice(0, MAX_DIAGNOSTIC_ARRAY_ITEMS)
      .map((entry) => compactDiagnosticValue(entry, depth + 1));
    if (value.length > MAX_DIAGNOSTIC_ARRAY_ITEMS) {
      compacted.push(`[${value.length - MAX_DIAGNOSTIC_ARRAY_ITEMS} more]`);
    }
    return compacted;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    const compacted: Record<string, unknown> = {};
    for (const [key, entry] of entries.slice(0, MAX_DIAGNOSTIC_OBJECT_KEYS)) {
      if (key === "nativeMarket") {
        const packet = HiveMarketDiagnosticSchema.safeParse(entry);
        compacted[key] = packet.success ? packet.data : { evidenceOmitted: true, reason: "invalid-native-market-packet" };
      } else {
        compacted[key] = compactDiagnosticValue(entry, depth + 1);
      }
    }
    if (entries.length > MAX_DIAGNOSTIC_OBJECT_KEYS) {
      compacted.truncatedKeys = entries.length - MAX_DIAGNOSTIC_OBJECT_KEYS;
    }
    return compacted;
  }
  return String(value).slice(0, MAX_DIAGNOSTIC_STRING_CHARS);
}

/** One-per-run stage rows that explain a missing or withheld quote; overflow never displaces them. */
const RESERVED_DIAGNOSTIC_SOURCES: ReadonlySet<string> = new Set([
  "curve-onchain", "uniswap-v4-onchain", "protocol-dex",
] satisfies PricingProviderAttemptDiagnostic["source"][]);

/**
 * Applies the display cap to provider rows. Overflow drops repeated healthy rows
 * first and failures last, keeps run order, and names what it omitted.
 */
function compactProviderDiagnostics(diagnostics: readonly PricingProviderAttemptDiagnostic[]): unknown {
  const rows = diagnostics.map(withoutAssetAttempts);
  if (rows.length <= MAX_DIAGNOSTIC_ARRAY_ITEMS) return compactDiagnosticValue(rows);
  const seen = new Set<string>();
  const ranked = rows.map((row, index) => {
    const outcome = row.ok && row.success ? "ok" : "failed";
    const repeat = seen.has(row.source) ? 1 : 0;
    seen.add(row.source);
    const rank = RESERVED_DIAGNOSTIC_SOURCES.has(row.source) ? 0 : (outcome === "failed" ? 1 : 3) + repeat;
    return { row, index, rank, label: `${row.source} ${outcome}` };
  }).sort((left, right) => left.rank - right.rank || left.index - right.index);
  const omitted = ranked.splice(MAX_DIAGNOSTIC_ARRAY_ITEMS);
  const omittedCounts: Record<string, number> = {};
  for (const { label } of omitted) omittedCounts[label] = (omittedCounts[label] ?? 0) + 1;
  const summary = Object.entries(omittedCounts).map(([label, count]) => `${label} x${count}`).join(", ");
  return [
    ...ranked.sort((left, right) => left.index - right.index).map(({ row }) => compactDiagnosticValue(row, 1)),
    compactDiagnosticValue(`[${omitted.length} more: ${summary}]`),
  ];
}

function boundedIds(ids: readonly string[]): { ids: string[]; total: number; truncated: number } {
  return {
    ids: ids.slice(0, MAX_DIAGNOSTIC_ARRAY_ITEMS),
    total: ids.length,
    truncated: Math.max(0, ids.length - MAX_DIAGNOSTIC_ARRAY_ITEMS),
  };
}

function trackedCoverageMetadata(trackedCoverage: TrackedCoverageRestoreResult | null | undefined) {
  if (!trackedCoverage || (trackedCoverage.restoredIds.length === 0 && trackedCoverage.droppedIds.length === 0)) return null;
  return {
    restoredIds: boundedIds(trackedCoverage.restoredIds),
    droppedIds: boundedIds(trackedCoverage.droppedIds),
  };
}

/** Rows the CoinGecko outage intake served this run; tracked-coverage rows were carried or withheld, not read. */
export function countFallbackCoingeckoAssets(
  assets: readonly Pick<PeggedAsset, "id">[],
  trackedCoverage: TrackedCoverageRestoreResult | null | undefined,
): number {
  const coverageIds = new Set((trackedCoverage?.assets ?? []).map((asset) => String(asset.id)));
  // Frozen snapshots are injected from the archive, never served by CoinGecko.
  return assets.filter((asset) =>
    !coverageIds.has(String(asset.id)) && !WORKER_FROZEN_IDS.has(String(asset.id))
  ).length;
}

function preferredNativeSupplyQuality(assets: readonly PeggedAsset[]) {
  const unavailableIds: string[] = [];
  const restoredIds: string[] = [];
  for (const asset of assets) {
    if (!prefersOnChainSupplyMcap(asset) || getOnchainSupplyHoldReason(asset.id)) continue;
    const supply = getCirculatingRawOrNull(asset);
    if (asset.supplySource === "onchain-supply-withheld" && supply === null) unavailableIds.push(asset.id);
    else if (
      (asset.supplySource === "onchain-total-supply" || asset.supplySource === "onchain-circulating-supply")
      && asset.supplyRestored === true
      && supply !== null
    ) {
      restoredIds.push(asset.id);
    }
  }
  if (unavailableIds.length === 0 && restoredIds.length === 0) return null;
  return {
    reason: "preferred-native-supply-unavailable",
    unavailableIds: boundedIds(unavailableIds),
    restoredIds: boundedIds(restoredIds),
  };
}

function serializedByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function mapSourceToBucket(source: string) {
  return isPriceSourceHealthBucketKey(source) ? source : null;
}

function buildPriceSourceHealth(assets: PeggedAsset[]): PriceSourceHealth {
  const sourceDistribution: PriceSourceHealth["sourceDistribution"] = createEmptyPriceSourceHealthDistribution();
  const confidenceDistribution: PriceSourceHealth["confidenceDistribution"] = {
    high: 0,
    "single-source": 0,
    low: 0,
    fallback: 0,
  };
  const confidenceMarketCapUsd: NonNullable<PriceSourceHealth["confidenceMarketCapUsd"]> = {
    high: 0,
    "single-source": 0,
    low: 0,
    fallback: 0,
  };
  let pricedMarketCapUsd = 0;
  let observedCount = 0;
  let unavailableCount = 0;

  for (const asset of assets) {
    if (hasMissingPrice(asset)) {
      sourceDistribution.missing++;
      continue;
    }

    if (asset.agreeSources && asset.agreeSources.length > 0) {
      const agreeSet = new Set(asset.agreeSources);
      if (agreeSet.has("coingecko") && agreeSet.has("defillama-list")) {
        sourceDistribution["coingecko+defillama-list"]++;
      }
      for (const src of asset.agreeSources) {
        const bucket = mapSourceToBucket(src);
        if (bucket) {
          sourceDistribution[bucket]++;
        }
      }
    } else {
      const source = asset.priceSource;
      if (source) {
        const exactBucket = mapSourceToBucket(source);
        if (exactBucket) {
          sourceDistribution[exactBucket]++;
        } else {
          for (const part of splitCompositePriceSource(source)) {
            const partBucket = mapSourceToBucket(part);
            if (partBucket) {
              sourceDistribution[partBucket]++;
            }
          }
        }
      }
    }

    // Every circulating peg bucket is already USD-valued. Missing prices do
    // not enter this denominator; unclassified priced rows still do.
    const circulatingUsd = getCirculatingRawOrNull(asset);
    if (circulatingUsd === null) unavailableCount++;
    else {
      observedCount++;
      pricedMarketCapUsd += circulatingUsd;
    }

    const confidence = asset.priceConfidence;
    if (confidence && confidence in confidenceDistribution) {
      confidenceDistribution[confidence as keyof typeof confidenceDistribution]++;
      if (circulatingUsd !== null) confidenceMarketCapUsd[confidence as keyof typeof confidenceMarketCapUsd] += circulatingUsd;
    }
  }

  return {
    sourceDistribution,
    confidenceDistribution,
    confidenceMarketCapUsd,
    pricedMarketCapUsd,
    supplyCoverage: { complete: unavailableCount === 0, observedCount, unavailableCount },
    totalAssets: assets.length,
    lastSync: Math.floor(Date.now() / 1000),
  };
}

interface PricingSourceAuditReport {
  missingPriceCount: number;
  fallbackOrCachedCount: number;
  lowConfidenceCount: number;
  assetsWithoutIndependentHardSource: string[];
  providerRejectionCounts: Record<string, number>;
  providerFailuresBySource: Record<string, number>;
}

interface CachePublicationMetadataBase {
  rowsRead: number;
  rowsDropped: number;
  sourceCoverage: Record<string, unknown>;
  fallbackMode: string | null;
}

function hasIndependentHardSource(asset: PeggedAsset): boolean {
  const sources = asset.agreeSources && asset.agreeSources.length > 0
    ? asset.agreeSources
    : asset.priceSource
      ? normalizePricingSourceKeys(asset.priceSource)
      : [];
  return normalizePricingSourceKeys(sources).some((source) =>
    isHardPricingTrustTier(getPricingSourceRegistryEntry(source)?.trustTier),
  );
}

function buildPricingSourceAuditReport(
  assets: PeggedAsset[],
  providerDiagnostics: readonly PricingProviderAttemptDiagnostic[] = [],
): PricingSourceAuditReport {
  const providerRejectionCounts: Record<string, number> = {};
  const providerFailuresBySource: Record<string, number> = {};

  for (const diagnostic of providerDiagnostics) {
    if (!diagnostic.success) {
      providerFailuresBySource[diagnostic.source] = (providerFailuresBySource[diagnostic.source] ?? 0) + 1;
    }
    for (const [reason, count] of Object.entries(diagnostic.rejectionReasonCounts ?? {})) {
      providerRejectionCounts[reason] = (providerRejectionCounts[reason] ?? 0) + (typeof count === "number" ? count : 0);
    }
  }

  return {
    missingPriceCount: assets.filter(hasMissingPrice).length,
    fallbackOrCachedCount: assets.filter((asset) => {
      const source = asset.priceSource;
      if (source === "cached" || asset.priceConfidence === "fallback") return true;
      const entries = normalizePricingSourceKeys(source).map((sourceKey) => getPricingSourceRegistryEntry(sourceKey));
      return entries.length > 0 && entries.every((entry) =>
        entry?.trustTier === "fallback_search" || entry?.trustTier === "cached_replay"
      );
    }).length,
    lowConfidenceCount: assets.filter((asset) => asset.priceConfidence === "low").length,
    assetsWithoutIndependentHardSource: assets
      .filter((asset) => !hasMissingPrice(asset) && !hasIndependentHardSource(asset))
      .map((asset) => asset.id)
      .sort(),
    providerRejectionCounts,
    providerFailuresBySource,
  };
}

// The size guard must hold the pre-enrichment budget for any catalog size, so
// compaction walks an explicit degradation ladder instead of emitting one
// fixed compacted shape whose size still grows with the missing-asset count.
// Every rung keeps counts and truncation markers; only retained detail depth
// changes. Rungs shed, in order: the attempt ledger's duplicate of
// activePriceCoverage.missingActiveIds (the exact list stays one key up),
// verbose per-gap details (compact streak state always survives in full), and
// ledger attempt records (recordCount/truncated keep the totals). If no rung
// fits — a catalog so large that the exact ID sets and streak state alone
// exceed the budget — the guard fails closed with a bounded terminal envelope
// that retains the fixed-key priceSourceHealth block and marks dropped
// evidence before global 64 KiB persistence compaction.
const SIZE_GUARD_RUNGS: readonly {
  coverageDetailCount: number;
  ledgerRecordCount: number;
  omitLedgerMissingActiveIds: boolean;
}[] = [
  { coverageDetailCount: MAX_DIAGNOSTIC_ARRAY_ITEMS, ledgerRecordCount: MAX_PRICE_SOURCE_ATTEMPT_LEDGER_RECORDS, omitLedgerMissingActiveIds: false },
  { coverageDetailCount: MAX_DIAGNOSTIC_ARRAY_ITEMS, ledgerRecordCount: MAX_PRICE_SOURCE_ATTEMPT_LEDGER_RECORDS, omitLedgerMissingActiveIds: true },
  { coverageDetailCount: 10, ledgerRecordCount: MAX_PRICE_SOURCE_ATTEMPT_LEDGER_RECORDS, omitLedgerMissingActiveIds: true },
  { coverageDetailCount: 5, ledgerRecordCount: MAX_PRICE_SOURCE_ATTEMPT_LEDGER_RECORDS, omitLedgerMissingActiveIds: true },
  { coverageDetailCount: 0, ledgerRecordCount: MAX_PRICE_SOURCE_ATTEMPT_LEDGER_RECORDS, omitLedgerMissingActiveIds: true },
  { coverageDetailCount: 0, ledgerRecordCount: 40, omitLedgerMissingActiveIds: true },
  { coverageDetailCount: 0, ledgerRecordCount: 16, omitLedgerMissingActiveIds: true },
  { coverageDetailCount: 0, ledgerRecordCount: 4, omitLedgerMissingActiveIds: true },
  { coverageDetailCount: 0, ledgerRecordCount: 0, omitLedgerMissingActiveIds: true },
];

function buildActivePriceSourceHealth(
  assets: PeggedAsset[],
  activePriceCoverage: StablecoinActivePriceCoverage,
  nowSec: number,
): PriceSourceHealth {
  const priceSourceHealth = buildPriceSourceHealth(assets);
  const activeAssets = assets.filter((asset) => WORKER_ACTIVE_IDS.has(asset.id));
  const activeHealth = buildPriceSourceHealth(activeAssets);
  // Missing catalog rows are also missing prices, not a smaller denominator.
  const presentActiveIds = new Set(activeAssets.map((asset) => asset.id));
  const absentActiveCount = WORKER_ACTIVE_IDS.size - presentActiveIds.size;
  activeHealth.sourceDistribution.missing += absentActiveCount;
  // Acknowledged price gaps stay in the raw missing count but stop driving the
  // admin Missing tile: only valid, unexpired reviews count, so an expired
  // review automatically re-alerts on the next sync. Scheduled closures are
  // counted separately; they are never acknowledgements. Absent catalog rows are
  // missing prices too and acknowledge the same way.
  const resolvedGapReviews = resolveStablecoinPriceGapReviews([...WORKER_ACTIVE_IDS], nowSec);
  const scheduledClosures = new Set(activePriceCoverage.scheduledClosureGapIds);
  let acknowledgedMissingCount = 0;
  let scheduledClosureMissingCount = 0;
  for (const id of activePriceCoverage.missingActiveIds) {
    if (scheduledClosures.has(id)) scheduledClosureMissingCount++;
    else if (resolvedGapReviews.activeById.has(id)) acknowledgedMissingCount++;
  }
  priceSourceHealth.active = {
    sourceDistribution: activeHealth.sourceDistribution,
    confidenceDistribution: activeHealth.confidenceDistribution,
    confidenceMarketCapUsd: activeHealth.confidenceMarketCapUsd,
    pricedMarketCapUsd: activeHealth.pricedMarketCapUsd,
    supplyCoverage: activeHealth.supplyCoverage,
    acknowledgedMissingCount,
    scheduledClosureMissingCount,
    totalAssets: WORKER_ACTIVE_IDS.size,
  };
  return priceSourceHealth;
}

function buildNonNavSourceDepth(assets: readonly PeggedAsset[]): CompactNonNavSourceDepth {
  const summary = computeNonNavSourceDepth(
    assets.map((asset) => ({
      ...asset,
      priceChecks: asset[pendingPriceChecks]?.checks,
    })),
    { activeIds: WORKER_ACTIVE_IDS, navIds: WORKER_ACTIVE_NAV_IDS },
  );
  return toCompactNonNavSourceDepth(summary);
}

function addReasonCounts(
  target: Record<string, number>,
  source: Record<string, number | undefined> | undefined,
): void {
  if (!source) return;
  for (const [reason, count] of Object.entries(source)) {
    if (typeof count !== "number" || !Number.isFinite(count) || count <= 0) continue;
    target[reason] = (target[reason] ?? 0) + count;
  }
}

function buildPricingYieldSummary(input: {
  assets: readonly PeggedAsset[];
  providerDiagnostics: readonly PricingProviderAttemptDiagnostic[];
  singleSourceChecks?: PriceValidationResult["singleSourceChecks"];
  priceObservationEffectiveness?: PriceObservationEffectiveness;
  dexGenerationAt?: number | null;
  isFallback: boolean;
}): PricingYieldSummary {
  const activeSourceCounts = new Map<string, number>();
  const promotedByProtocol: Record<string, number> = {};
  const priceChecksByProtocol: Record<string, number> = Object.fromEntries(
    EXECUTION_CHECK_PROTOCOLS.map((protocol) => [protocol, 0]),
  );
  const overlappingCheckCountsByProtocol: Record<string, number> = {};
  let promotedAggregate = 0;
  let heartbeatChecks = 0;

  for (const asset of input.assets) {
    if (!WORKER_ACTIVE_IDS.has(asset.id)) continue;
    const promotedProtocolsForAsset = new Set<string>();
    if (!hasMissingPrice(asset) && isObservedPrice(asset)) {
      const seen = new Set<string>([
        ...(asset.consensusSources ?? []),
        ...(asset.priceSource ? splitCompositePriceSource(asset.priceSource) : []),
      ]);
      for (const source of seen) {
        const key = source.trim();
        if (!key) continue;
        activeSourceCounts.set(key, (activeSourceCounts.get(key) ?? 0) + 1);
        if (key === "dex-promoted") promotedAggregate += 1;
        else if (key.endsWith("-dex")) {
          promotedByProtocol[key] = (promotedByProtocol[key] ?? 0) + 1;
          promotedProtocolsForAsset.add(key);
        }
      }
    }
    const seenCheckProtocolsForAsset = new Set<string>();
    for (const check of asset[pendingPriceChecks]?.checks ?? []) {
      if (check.kind === "chainlink-heartbeat") { heartbeatChecks++; continue; }
      if (promotedProtocolsForAsset.has(check.source) || seenCheckProtocolsForAsset.has(check.source)) {
        overlappingCheckCountsByProtocol[check.source] = (overlappingCheckCountsByProtocol[check.source] ?? 0) + 1;
        continue;
      }
      seenCheckProtocolsForAsset.add(check.source);
      priceChecksByProtocol[check.source] = (priceChecksByProtocol[check.source] ?? 0) + 1;
    }
  }
  for (const [source, count] of Object.entries(input.singleSourceChecks?.sources ?? {})) {
    if (typeof count === "number" && Number.isFinite(count) && count >= 0) {
      if (source === "chainlink-market") heartbeatChecks = Math.max(heartbeatChecks, count);
      else {
        const dedupedCount = Math.max(0, count - (overlappingCheckCountsByProtocol[source] ?? 0));
        priceChecksByProtocol[source] = Math.max(priceChecksByProtocol[source] ?? 0, dedupedCount);
      }
    }
  }

  const diagsBySource = new Map<string, PricingProviderAttemptDiagnostic[]>();
  const exclusionReasons: Record<string, number> = {};
  for (const diag of input.providerDiagnostics) {
    const list = diagsBySource.get(diag.source) ?? [];
    list.push(diag);
    diagsBySource.set(diag.source, list);
    if (diag.source === "protocol-dex" || diag.source === "dex-promoted" || diag.source === "dexscreener-exact") {
      addReasonCounts(exclusionReasons, diag.rejectionReasonCounts);
    }
    if (diag.source === "protocol-dex" && !diag.ok) {
      addReasonCounts(exclusionReasons, { [diag.errorClass ?? "probe-error"]: 1 });
    }
  }
  const oracleRejects: Record<string, number> = {};
  for (const [key, count] of Object.entries(input.singleSourceChecks?.rejects ?? {})) {
    addReasonCounts(key.startsWith("chainlink-") ? oracleRejects : exclusionReasons, { [key]: count });
  }
  // Terminal compaction drops singleSourceChecks. Keep lane failures with the yield.
  const execution = input.singleSourceChecks?.execution;
  addReasonCounts(exclusionReasons, execution?.rejections);
  if (execution && !["ok", "not-needed", "partial"].includes(execution.status)) {
    addReasonCounts(exclusionReasons, { [execution.status]: 1 });
  }
  if (execution?.deferred) addReasonCounts(exclusionReasons, { "route-limit": execution.deferred });
  if (input.priceObservationEffectiveness?.discarded) {
    addReasonCounts(exclusionReasons, input.priceObservationEffectiveness.discarded);
  }

  const hasActiveAssets = input.assets.some((asset) => WORKER_ACTIVE_IDS.has(asset.id));
  const summarizePrimaryProvider = (
    source: Exclude<PricingYieldProvider, "dexscreener-exact">,
    configured: number,
  ): PricingProviderYieldEntry => {
    const diags = diagsBySource.get(source) ?? [];
    const isBlockedDiag = (d: PricingProviderAttemptDiagnostic): boolean =>
      d.errorClass === "environment-blocked" ||
      (d.rejectionReasonCounts?.blocked ?? 0) > 0 ||
      d.status === 403 ||
      d.status === 451;
    const knownCandidateDiags = diags.filter(
      (d) => typeof d.candidateCount === "number" && Number.isFinite(d.candidateCount) && d.candidateCount >= 0,
    );
    const diagAttempted: number | null = knownCandidateDiags.length > 0
      ? knownCandidateDiags.reduce((sum, d) => sum + d.candidateCount!, 0)
      : null;
    const diagResolvedSum = diags.reduce((sum, d) => sum + (d.resolvedCount ?? d.matchedCount ?? 0), 0);
    const resolved = Math.max(activeSourceCounts.get(source) ?? 0, diagResolvedSum);
    if (diags.length > 0 && resolved === 0 && diags.every(isBlockedDiag)) {
      const suppressed = diags.every((d) => d.endpoint === `${source}:environment-ttl`);
      const statuses = new Set(diags.map((d) => d.status));
      const unanimousStatus = statuses.size === 1 ? [...statuses][0] : null;
      const knownStatuses = [...statuses].filter((status) => status != null).sort((a, b) => a - b);
      return {
        configured,
        attempted: suppressed ? 0 : diagAttempted,
        resolved,
        blocked: true,
        ...(typeof unanimousStatus === "number" ? { blockedStatus: unanimousStatus } : {}),
        ...(knownStatuses.length === statuses.size ? { blockedStatuses: knownStatuses } : {}),
        status: "blocked",
      };
    }
    if (input.isFallback && diags.length === 0 && resolved === 0) {
      return { configured, attempted: 0, resolved: 0, status: "not-run" };
    }
    if (!hasActiveAssets && diags.length === 0 && resolved === 0) {
      return { configured, attempted: 0, resolved: 0, status: "not-run" };
    }
    const attempted = diagAttempted;
    const status: PricingProviderYieldEntry["status"] =
      resolved === 0
        ? "zero"
        : configured >= 4 && resolved < configured * 0.5
          ? "degraded"
          : "ok";
    return { configured, attempted, resolved, status };
  };

  const dsDiags = diagsBySource.get("dexscreener-exact") ?? [];
  const dsBlockedDiag = dsDiags.find(
    (d) =>
      d.errorClass === "environment-blocked" ||
      (d.rejectionReasonCounts?.blocked ?? 0) > 0 ||
      d.status === 403 ||
      d.status === 451,
  );
  const dsKnownCandidateDiags = dsDiags.filter(
    (d) => typeof d.candidateCount === "number" && Number.isFinite(d.candidateCount) && d.candidateCount >= 0,
  );
  const dsCandidateSum = dsKnownCandidateDiags.reduce((sum, d) => sum + d.candidateCount!, 0);
  const dsResolvedSum = dsDiags.reduce((sum, d) => sum + (d.resolvedCount ?? d.matchedCount ?? 0), 0);
  const dsResolved = Math.max(activeSourceCounts.get("dexscreener-exact") ?? 0, dsResolvedSum);
  const refresh = input.priceObservationEffectiveness?.dexScreenerSummary;
  // A reviewed gap explains a missing market, never a provider failure: failed refreshes stay zero.
  const refreshAcknowledged = refresh?.acknowledgedCohort ?? 0;
  const refreshCohort = (refresh?.cohortSize ?? 0) - refreshAcknowledged;
  const refreshAttempted = (refresh?.attemptedBatches ?? 0) - (refresh?.acknowledgedBatches ?? 0);
  const dsErrorClasses = [...new Set([
    ...dsDiags.filter((d) => !d.ok || !d.success).flatMap((d) => d.errorClass ?? []),
    ...(refresh?.errorClasses ?? []),
  ])].sort();
  let dsEntry: PricingProviderYieldEntry;
  if (dsDiags.length) {
    const dsZero = dsCandidateSum > 0 || refresh?.failed === true || dsDiags.some((d) => !d.ok || !d.success);
    dsEntry = {
      configured: Math.max(dsCandidateSum, dsResolved),
      attempted: dsKnownCandidateDiags.length > 0 ? dsCandidateSum : null,
      resolved: dsResolved,
      status: dsBlockedDiag
        ? "blocked"
        : dsResolved > 0
          ? "ok"
          : dsZero ? "zero" : "not-run",
      ...(dsBlockedDiag ? { blocked: true } : {}),
      ...(dsBlockedDiag?.status != null ? { blockedStatus: dsBlockedDiag.status } : {}),
    };
  } else if (refresh && (refreshCohort > 0 || refreshAttempted > 0 || refresh.failed)) {
    const resolved = Math.max(dsResolved, refresh.resolved);
    dsEntry = {
      configured: Math.max(refreshCohort, dsResolved),
      attempted: refreshAttempted,
      resolved,
      status: resolved > 0 ? "ok" : "zero",
    };
  } else if (dsResolved > 0) {
    dsEntry = { configured: dsResolved, attempted: null, resolved: dsResolved, status: "ok" };
  } else {
    dsEntry = {
      configured: 0, attempted: 0, resolved: 0, status: "not-run",
      ...(refresh ? { confirmedNoWork: true } : {}),
    };
  }
  if (!dsDiags.length && refreshAcknowledged > 0) dsEntry.acknowledgedCohort = refreshAcknowledged;
  if (dsErrorClasses.length > 0) dsEntry.errorClasses = dsErrorClasses;

  const protocolDexDiags = diagsBySource.get("protocol-dex") ?? [];
  const protocolDexCandidateDiags = protocolDexDiags.filter(
    (d) => typeof d.candidateCount === "number" && Number.isFinite(d.candidateCount) && d.candidateCount >= 0,
  );
  const ammCandidateCount = protocolDexCandidateDiags.length > 0
    ? protocolDexCandidateDiags.reduce((sum, d) => sum + d.candidateCount!, 0)
    : undefined;
  const protocolDexResolvedDiags = protocolDexDiags.filter(
    (d) => typeof d.resolvedCount === "number" && Number.isFinite(d.resolvedCount) && d.resolvedCount >= 0,
  );
  const ammResolvedCount = protocolDexResolvedDiags.length > 0
    ? protocolDexResolvedDiags.reduce((sum, d) => sum + d.resolvedCount!, 0)
    : undefined;

  const tier2Specs: ReadonlyArray<[Tier2PricingYieldProvider, number]> = [
    ["okx", GLOBAL_CEX_MARKETS.okx.length],
    ["bitget", GLOBAL_CEX_MARKETS.bitget.length],
    ["bitvavo", GLOBAL_CEX_MARKETS.bitvavo.length],
    ["gate", GLOBAL_CEX_MARKETS.gate.length],
    ["kucoin", GLOBAL_CEX_MARKETS.kucoin.length],
    ["chainlink-market", CHAINLINK_MARKET_FEEDS.length],
  ];
  const tier2Providers: Partial<Record<Tier2PricingYieldProvider, PricingProviderYieldEntry>> = {};
  for (const [source, configured] of tier2Specs) {
    const hasChecks = source === "chainlink-market" && (heartbeatChecks || Object.keys(oracleRejects).length);
    if (!hasChecks && !diagsBySource.has(source) && !activeSourceCounts.has(source)) continue;
    const entry = summarizePrimaryProvider(source, configured);
    if (source === "chainlink-market") {
      entry.heartbeatChecks = heartbeatChecks;
      entry.heartbeatExclusions = oracleRejects;
    }
    tier2Providers[source] = entry;
  }

  return {
    providers: {
      binance: summarizePrimaryProvider("binance", BINANCE_MARKETS.length),
      kraken: summarizePrimaryProvider("kraken", KRAKEN_MARKETS.length),
      coinbase: summarizePrimaryProvider("coinbase", COINBASE_PRODUCTS.length),
      bitstamp: summarizePrimaryProvider("bitstamp", BITSTAMP_MARKETS.length),
      "curve-onchain": summarizePrimaryProvider("curve-onchain", CURVE_CONFIGURED_ASSET_COUNT),
      "dexscreener-exact": dsEntry,
      ...tier2Providers,
    },
    dex: {
      dexYieldVersion: 2,
      promotedAggregate,
      promotedByProtocol: Object.fromEntries(
        Object.entries(promotedByProtocol).sort(([a], [b]) => a.localeCompare(b)),
      ),
      priceChecksByProtocol,
      exclusionReasons,
      dexGenerationAt: input.dexGenerationAt ?? null,
      ...(ammCandidateCount != null ? { ammCandidateCount } : {}),
      ...(ammResolvedCount != null ? { ammResolvedCount } : {}),
    },
  };
}

interface StablecoinsMetadataSizeGuardInput {
  metadata: Record<string, unknown>;
  priceSourceHealth?: PriceSourceHealth;
  pricingYield?: PricingYieldSummary;
  nonNavSourceDepth?: CompactNonNavSourceDepth;
  publicationCoverage: StablecoinPublicationCoverage;
  activePriceCoverage: StablecoinActivePriceCoverage;
  priceSourceAttemptLedger: PriceSourceAttemptLedger;
  capabilities: { stablecoinsCache: boolean; depegPipeline: boolean };
  originalMetadataBytes: number;
}

function sizeGuardLedgerForRung(
  ledger: PriceSourceAttemptLedger,
  rung: { ledgerRecordCount: number; omitLedgerMissingActiveIds: boolean },
): Record<string, unknown> {
  const records = ledger.records.slice(0, rung.ledgerRecordCount);
  return {
    version: ledger.version,
    ...(rung.omitLedgerMissingActiveIds
      ? { missingActiveIdCount: ledger.missingActiveIds.length }
      : { missingActiveIds: ledger.missingActiveIds }),
    recordCount: ledger.recordCount,
    truncated: ledger.truncated + ledger.records.length - records.length,
    records: records.map(compactPriceSourceAttemptRecord),
  };
}

function sizeGuardMetadataForRung(
  guard: StablecoinsMetadataSizeGuardInput,
  rung: (typeof SIZE_GUARD_RUNGS)[number],
): Record<string, unknown> {
  const pricingYield = guard.pricingYield ?? guard.metadata.pricingYield;
  const nonNavSourceDepth = guard.nonNavSourceDepth ?? guard.metadata.nonNavSourceDepth;
  return {
    rowsRead: guard.metadata.rowsRead,
    rowsWritten: guard.metadata.rowsWritten,
    rowsDropped: guard.metadata.rowsDropped,
    assetCount: guard.metadata.assetCount,
    missingPrices: guard.metadata.missingPrices,
    ...(guard.metadata.fallbackMode !== undefined ? { fallbackMode: guard.metadata.fallbackMode } : {}),
    ...(guard.metadata.cacheWriteSucceeded !== undefined ? { cacheWriteSucceeded: guard.metadata.cacheWriteSucceeded } : {}),
    ...(guard.metadata.depegPipelineSucceeded !== undefined ? { depegPipelineSucceeded: guard.metadata.depegPipelineSucceeded } : {}),
    ...(guard.metadata.upstreamFetchOk !== undefined ? { upstreamFetchOk: guard.metadata.upstreamFetchOk } : {}),
    ...(guard.metadata.payloadAccepted !== undefined ? { payloadAccepted: guard.metadata.payloadAccepted } : {}),
    ...(guard.metadata.fallbackMode !== undefined && Array.isArray(guard.metadata.providerDiagnostics) && guard.metadata.providerDiagnostics.length === 0 ? { providerDiagnostics: [] } : {}),
    canonicalDeduplication: guard.metadata.canonicalDeduplication,
    rejectedPrices: guard.metadata.rejectedPrices,
    priceObservationEffectiveness: guard.metadata.priceObservationEffectiveness,
    singleSourceChecks: guard.metadata.singleSourceChecks,
    openDepegContinuity: guard.metadata.openDepegContinuity,
    depegErrorCount: guard.metadata.depegErrorCount,
    depegHeldReason: guard.metadata.depegHeldReason,
    stalenessCheckFailed: guard.metadata.stalenessCheckFailed,
    reason: guard.metadata.reason,
    supplyChainGuard: guard.metadata.supplyChainGuard,
    quality: guard.metadata.quality,
    priceSourceHealth: guard.priceSourceHealth,
    ...(pricingYield !== undefined ? { pricingYield } : {}),
    ...(nonNavSourceDepth !== undefined ? { nonNavSourceDepth } : {}),
    activePublicationCoverage: guard.publicationCoverage,
    activePriceCoverage: compactStablecoinActivePriceCoverage(
      guard.activePriceCoverage,
      rung.coverageDetailCount,
    ),
    priceSourceAttemptLedger: sizeGuardLedgerForRung(guard.priceSourceAttemptLedger, rung),
    rejectedSevereQuotes: guard.metadata.rejectedSevereQuotes,
    nativeMarket: guard.metadata.nativeMarket,
    metadataCompactedBySizeGuard: true,
    originalMetadataBytes: guard.originalMetadataBytes,
  };
}

// The terminal fail-closed envelope retains bounded summaries and the
// fixed-key priceSourceHealth, pricingYield, and nonNavSourceDepth blocks.
// With the coverage ID arrays absent, health readers and pricing canaries fail
// closed to `unknown` (`sizeGuardEvidenceDropped: true`), which degrades
// public health (`active-price-coverage-unknown` in public-health-assessment),
// and the next run's continuity loader reports the previous coverage as
// malformed rather than as a healthy empty missing set — strictly better than
// an oversized payload whose global persistence compaction would silently
// drop the same evidence without any marker.
function sizeGuardTerminalMetadata(guard: StablecoinsMetadataSizeGuardInput): Record<string, unknown> {
  const quality = guard.metadata.quality as Record<string, unknown> | undefined;
  const census = quality?.depegObservation as DepegObservationCensus | null | undefined;
  const continuity = guard.metadata.openDepegContinuity as OpenDepegContinuitySummary | undefined;
  const pricingYield = guard.pricingYield ?? guard.metadata.pricingYield;
  const nonNavSourceDepth = guard.nonNavSourceDepth ?? guard.metadata.nonNavSourceDepth;
  return {
    reason: "stablecoins-metadata-over-budget",
    metadataCompactedBySizeGuard: true,
    sizeGuardEvidenceDropped: true,
    ...(guard.metadata.fallbackMode !== undefined ? { fallbackMode: guard.metadata.fallbackMode } : {}),
    nativeMarket: guard.metadata.nativeMarket ? { evidenceOmitted: true, reason: "metadata-size-guard" } : undefined,
    openDepegContinuity: continuity ? {
      status: continuity.status,
      ...(continuity.unavailableReason ? { unavailableReason: continuity.unavailableReason } : {}),
      openEventCount: continuity.openEventCount,
      publishedCount: continuity.publishedCount,
    } : undefined,
    originalMetadataBytes: guard.originalMetadataBytes,
    rowsRead: guard.metadata.rowsRead,
    rowsWritten: guard.metadata.rowsWritten,
    rowsDropped: guard.metadata.rowsDropped,
    assetCount: guard.metadata.assetCount,
    missingPrices: guard.metadata.missingPrices,
    rejectedPrices: guard.metadata.rejectedPrices,
    depegErrorCount: guard.metadata.depegErrorCount,
    depegHeldReason: guard.metadata.depegHeldReason,
    stalenessCheckFailed: guard.metadata.stalenessCheckFailed,
    supplyChainGuard: guard.metadata.supplyChainGuard,
    quality: census?.unavailableAssets ? { ...quality,
      depegObservation: { ...census, unavailableAssets: undefined, unavailableIdsDropped: true },
    } : quality,
    // Fixed-key consumer blocks survive terminal compaction.
    priceSourceHealth: guard.priceSourceHealth,
    ...(pricingYield !== undefined ? { pricingYield } : {}),
    ...(nonNavSourceDepth !== undefined ? { nonNavSourceDepth } : {}),
    activePublicationCoverage: {
      complete: guard.publicationCoverage.complete,
      expectedActiveCount: guard.publicationCoverage.expectedActiveCount,
      presentActiveCount: guard.publicationCoverage.presentActiveCount,
      waivedActiveCount: guard.publicationCoverage.waivedActiveCount,
      missingActiveCount: guard.publicationCoverage.missingActiveIds.length,
    },
    activePriceCoverage: {
      complete: guard.activePriceCoverage.complete,
      expectedActiveCount: guard.activePriceCoverage.expectedActiveCount,
      presentActiveCount: guard.activePriceCoverage.presentActiveCount,
      pricedActiveCount: guard.activePriceCoverage.pricedActiveCount,
      missingPriceCount: guard.activePriceCoverage.missingPriceCount,
      nominalReferenceCount: guard.activePriceCoverage.nominalReferenceCount,
      alertEligibleCount: guard.activePriceCoverage.alertEligibleCount,
      maxConsecutiveMissingGenerations: guard.activePriceCoverage.maxConsecutiveMissingGenerations,
    },
  };
}

function omitDepegNoticeSample(metadata: Record<string, unknown>): Record<string, unknown> {
  const quality = metadata.quality as Record<string, unknown> | undefined;
  const census = quality?.depegObservation as DepegObservationCensus | undefined;
  if (!census?.deadBandNotices?.length) return metadata;
  return { ...metadata, quality: { ...quality, depegObservation: { ...census,
    deadBandNotices: [], deadBandNoticesShownCount: 0,
    deadBandNoticesOmittedCount: (census.deadBandNoticesOmittedCount ?? 0) + census.deadBandNotices.length } } };
}

/** @internal Exported for the metadata size-guard ladder test. */
export function buildSizeGuardedStablecoinsSyncMetadata(
  guard: StablecoinsMetadataSizeGuardInput,
  budgetBytes: number = MAX_STABLECOINS_CRON_METADATA_BYTES,
): string {
  guard = { ...guard, metadata: omitDepegNoticeSample(guard.metadata) };
  for (const rung of SIZE_GUARD_RUNGS) {
    const candidate = buildSyncMetadata(sizeGuardMetadataForRung(guard, rung), {
      cacheWriteMode: "published",
      capabilities: guard.capabilities,
    });
    if (serializedByteLength(candidate) < budgetBytes) return candidate;
  }
  return buildSyncMetadata(sizeGuardTerminalMetadata(guard), {
    cacheWriteMode: "published",
    capabilities: guard.capabilities,
  });
}

export function buildStablecoinsSyncResult(input: {
  assets: PeggedAsset[];
  rawAssetCount: number;
  droppedMalformedAssets: number;
  canonicalDeduplication: Pick<CanonicalDeduplicationResult, "duplicateRows" | "affectedIds">;
  rejectedSevereQuotes?: RejectedSevereQuote[];
  enrichStats: unknown;
  priceValidationStats: unknown;
  providerDiagnostics?: PricingProviderAttemptDiagnostic[];
  authoritativeOverrideCount?: number;
  authoritativeOverrideStats?: AuthoritativeLivePriceOverrideStats;
  rejectedCount: number;
  priceObservationEffectiveness?: PriceObservationEffectiveness;
  singleSourceChecks?: PriceValidationResult["singleSourceChecks"];
  openDepegContinuity?: OpenDepegContinuitySummary;
  stalenessWarning: boolean;
  stalenessSummary?: { compared: number; identical: number; identicalRatio: number } | null;
  stalenessCheckFailed: boolean;
  stalenessCheckFailureReason?: string;
  supplyGapReconciliation?: SupplyGapReconciliationResult | null;
  supplyChainGuard?: Omit<SupplyChainGuardResult, "state">;
  /** Why the guard state row does not carry this supply generation. */
  supplyChainGuardStateMissing?: ChainDropoutStateMissingReason;
  missingLegsNotStarted?: string[];
  trackedCoverage?: TrackedCoverageRestoreResult | null;
  gtProbe: { stats: GtProbeStats };
  depegErrorCount: number;
  depegErrors: string[];
  upstreamFetchOk?: boolean;
  payloadAccepted?: boolean;
  cacheWriteSucceeded?: boolean;
  cacheKey?: string;
  syncStartSec?: number;
  responseReadyCacheError?: string | null;
  depegPipelineSucceeded?: boolean;
  depegHeldReason?: DepegHoldReason;
  depegObservation?: DepegObservationCensus | null;
  depegObservationUnavailableReason?: DepegObservationUnavailableReason;
  previousActivePriceCoverage?: PreviousStablecoinActivePriceCoverage | null;
  previousAcceptedAssetsById?: ReadonlyMap<string, StablecoinPriceCoverageAsset>;
  activePriceCoverage?: StablecoinActivePriceCoverage;
}): CronResult {
  const finalMissing = input.assets.filter(hasMissingPrice).length;
  const nowSec = input.syncStartSec ?? Math.floor(Date.now() / 1000);
  const activePriceCoverage = input.activePriceCoverage
    ?? evaluateStablecoinActivePriceCoverage(input.assets, undefined, {
      nowSec,
      previousCoverage: input.previousActivePriceCoverage,
      previousAcceptedAssetsById: input.previousAcceptedAssetsById,
    });
  const priceSourceHealth = buildActivePriceSourceHealth(input.assets, activePriceCoverage, nowSec);
  const dexGenerationAt = input.priceValidationStats && typeof input.priceValidationStats === "object" && "dexGenerationAt" in input.priceValidationStats
    ? (input.priceValidationStats as { dexGenerationAt?: number | null }).dexGenerationAt
    : undefined;
  const pricingYield = buildPricingYieldSummary({
    assets: input.assets,
    providerDiagnostics: input.providerDiagnostics ?? [],
    singleSourceChecks: input.singleSourceChecks,
    priceObservationEffectiveness: input.priceObservationEffectiveness,
    dexGenerationAt,
    isFallback: false,
  });
  const nonNavSourceDepth = buildNonNavSourceDepth(input.assets);
  const pricingSourceAuditReport = buildPricingSourceAuditReport(input.assets, input.providerDiagnostics ?? []);
  const publicationCoverage = evaluateStablecoinPublicationCoverage(
    input.assets.map((asset) => String(asset.id)),
    input.syncStartSec,
  );
  const publicationGap = classifyStablecoinPublicationGap(publicationCoverage);
  const priceSourceAttemptLedger = buildPriceSourceAttemptLedger({
    missingActiveIds: activePriceCoverage.missingActiveIds,
    providerDiagnostics: input.providerDiagnostics ?? [],
    authoritativeOverrideStats: input.authoritativeOverrideStats,
  });
  const persistedActivePriceCoverage = omitPersistedAcknowledgedGaps(activePriceCoverage);
  const supplyQuarantined = (input.supplyChainGuard?.quarantinedAssetIds.length ?? 0) > 0
    || (input.supplyChainGuard?.unavailableAssetIds.length ?? 0) > 0;
  const degradedReason = resolveSyncDegradedReason({
    ...input,
    activePriceCoverage,
    previousPricedActiveCount: input.previousActivePriceCoverage?.pricedActiveCount ?? null,
  }, publicationGap);
  const status: CronResult["status"] = degradedReason ? "degraded" : "ok";

  const metadata: Record<string, unknown> = {
    rowsRead: input.rawAssetCount,
    rowsWritten: input.assets.length,
    rowsDropped: input.droppedMalformedAssets,
    sourceCoverage: { defillama: true },
    fallbackMode: null,
    validationFailures: 0,
    canonicalDeduplication: {
      duplicateRows: input.canonicalDeduplication.duplicateRows,
      affectedIds: input.canonicalDeduplication.affectedIds.slice(0, MAX_DIAGNOSTIC_ARRAY_ITEMS),
      affectedIdsTruncated: Math.max(
        0,
        input.canonicalDeduplication.affectedIds.length - MAX_DIAGNOSTIC_ARRAY_ITEMS,
      ),
    },
    assetCount: input.assets.length,
    enrichment: compactDiagnosticValue(enrichmentWithoutAssetAttempts(input.enrichStats)),
    enrichmentDisabled: input.enrichStats == null,
    authoritativeOverrides: input.authoritativeOverrideCount ?? 0,
    authoritativeOverrideStats: compactDiagnosticValue(
      input.authoritativeOverrideStats && withoutAssetAttempts(input.authoritativeOverrideStats),
    ),
    gtProbe: compactDiagnosticValue(input.gtProbe.stats),
    rejectedSevereQuotes: input.rejectedSevereQuotes,
    priceValidation: compactDiagnosticValue(input.priceValidationStats),
    providerDiagnostics: compactProviderDiagnostics(input.providerDiagnostics ?? []),
    nativeMarket: input.providerDiagnostics?.find((diagnostic) => diagnostic.nativeMarket)?.nativeMarket,
    rejectedPrices: input.rejectedCount,
    priceObservationEffectiveness: input.priceObservationEffectiveness,
    singleSourceChecks: input.singleSourceChecks,
    ...(input.openDepegContinuity ? { openDepegContinuity: input.openDepegContinuity } : {}),
    missingPrices: finalMissing,
    priceSourceHealth,
    pricingYield,
    nonNavSourceDepth,
    pricingSourceAuditReport: {
      ...pricingSourceAuditReport,
      assetsWithoutIndependentHardSource: boundedIds(
        pricingSourceAuditReport.assetsWithoutIndependentHardSource,
      ),
    },
    activePublicationCoverage: publicationCoverage,
    ...(degradedReason ? { reason: degradedReason } : {}),
    ...(input.depegHeldReason ? { depegHeldReason: input.depegHeldReason } : {}),
    activePriceCoverage: persistedActivePriceCoverage,
    priceSourceAttemptLedger,
    upstreamFetchOk: input.upstreamFetchOk ?? true,
    payloadAccepted: input.payloadAccepted ?? true,
    cacheWriteSucceeded: input.cacheWriteSucceeded ?? true,
    cacheKey: input.cacheKey ?? "stablecoins",
    syncStartSec: input.syncStartSec,
    depegPipelineSucceeded: !input.depegHeldReason && (input.depegPipelineSucceeded ?? input.depegErrorCount === 0),
    stalenessCheckFailed: input.stalenessCheckFailed,
  };
  if (input.supplyChainGuard) {
    const guard = input.supplyChainGuard;
    metadata.supplyChainGuard = {
      reason: supplyQuarantined ? "supply-chain-dropout-quarantine" : "supply-chain-dropout",
      flagged: guard.flagged,
      repaired: guard.repaired,
      quarantinedAssetIds: guard.quarantinedAssetIds.slice(0, MAX_DIAGNOSTIC_ARRAY_ITEMS),
      quarantinedAssetCount: guard.quarantinedAssetIds.length,
      unavailableAssetIds: guard.unavailableAssetIds.slice(0, MAX_DIAGNOSTIC_ARRAY_ITEMS),
      unavailableAssetCount: guard.unavailableAssetIds.length,
      historyFetches: guard.historyFetches,
      stateReadFailed: guard.stateReadFailed,
      stateGeneration: input.supplyChainGuardStateMissing ? null : input.syncStartSec,
      ...(input.supplyChainGuardStateMissing ? { stateMissingReason: input.supplyChainGuardStateMissing } : {}),
    };
  }
  // R4: the status driver leads the findings; quarantine stays an
  // informational finding that never degrades a completed publication (ADR-35).
  const depegObservation = depegObservationQuality(input);
  const preferredNativeSupply = preferredNativeSupplyQuality(input.assets);
  const openDepegContinuityUnavailable = input.openDepegContinuity?.status === "unavailable"
    ? input.openDepegContinuity.unavailableReason ?? "open-depeg-read-failed"
    : null;
  const qualityReasons = [
    ...(degradedReason ? [degradedReason] : []),
    ...(supplyQuarantined ? ["supply-chain-dropout-quarantine"] : []),
    ...(input.supplyChainGuardStateMissing ? ["supply-chain-guard-state-missing"] : []),
    ...depegObservation.reasons,
    ...(preferredNativeSupply ? [preferredNativeSupply.reason] : []),
    ...(input.missingLegsNotStarted?.length ? ["supply-missing-leg-not-started"] : []),
    ...(openDepegContinuityUnavailable ? ["open-depeg-continuity-unavailable"] : []),
  ];
  if (qualityReasons.length > 0 || depegObservation.fields) {
    metadata.quality = {
      ...(qualityReasons.length > 0 ? { reason: qualityReasons[0] } : {}),
      ...(qualityReasons.length > 1 ? { reasons: qualityReasons } : {}),
      ...(supplyQuarantined ? {
        quarantinedAssetCount: input.supplyChainGuard!.quarantinedAssetIds.length,
        unavailableAssetCount: input.supplyChainGuard!.unavailableAssetIds.length,
      } : {}),
      ...depegObservation.fields,
      ...(preferredNativeSupply ? { preferredNativeSupply } : {}),
      ...(input.missingLegsNotStarted?.length ? { missingLegsNotStarted: boundedIds(input.missingLegsNotStarted) } : {}),
      ...(openDepegContinuityUnavailable ? { openDepegContinuityUnavailableReason: openDepegContinuityUnavailable } : {}),
    };
  }
  if (input.stalenessWarning) metadata.stalenessWarning = true;
  if (input.stalenessCheckFailureReason) {
    metadata.stalenessCheckFailureReason = input.stalenessCheckFailureReason;
  }
  if (input.responseReadyCacheError) {
    metadata.responseReadyCacheError = input.responseReadyCacheError;
  }
  if (input.stalenessSummary) metadata.priceStaleness = input.stalenessSummary;
  if (
    input.supplyGapReconciliation &&
    (input.supplyGapReconciliation.totalReconciled > 0
      || input.supplyGapReconciliation.baselineMismatches.length > 0
      || input.supplyGapReconciliation.gapFillRejections.length > 0)
  ) {
    metadata.supplyGapReconciliation = {
      totalReconciled: input.supplyGapReconciliation.totalReconciled,
      byReason: input.supplyGapReconciliation.byReason,
      assets: compactDiagnosticValue(input.supplyGapReconciliation.assets),
      baselineMismatches: compactDiagnosticValue(input.supplyGapReconciliation.baselineMismatches),
      gapFillRejections: compactDiagnosticValue(input.supplyGapReconciliation.gapFillRejections),
    };
  }
  const trackedCoverage = trackedCoverageMetadata(input.trackedCoverage);
  if (trackedCoverage) metadata.trackedCoverage = trackedCoverage;
  if (input.depegErrorCount > 0) {
    metadata.depegErrorCount = input.depegErrorCount;
    metadata.depegErrors = compactDiagnosticValue(input.depegErrors);
  }

  // Downstream jobs treat absent assets as unavailable; only a systemic gap
  // withholds the cache from them.
  const capabilities = {
    stablecoinsCache: publicationGap !== "systemic",
    depegPipeline: !input.depegHeldReason && (input.depegPipelineSucceeded ?? input.depegErrorCount === 0),
  };
  let serializedMetadata = buildSyncMetadata(metadata, {
    cacheWriteMode: "published",
    capabilities,
  });
  if (serializedByteLength(serializedMetadata) >= MAX_STABLECOINS_CRON_METADATA_BYTES) {
    Object.assign(metadata, omitDepegNoticeSample(metadata));
    serializedMetadata = buildSyncMetadata(metadata, { cacheWriteMode: "published", capabilities });
  }
  if (serializedByteLength(serializedMetadata) >= MAX_STABLECOINS_CRON_METADATA_BYTES) {
    serializedMetadata = buildSizeGuardedStablecoinsSyncMetadata({
      metadata,
      priceSourceHealth,
      pricingYield,
      nonNavSourceDepth,
      publicationCoverage,
      activePriceCoverage: persistedActivePriceCoverage,
      priceSourceAttemptLedger,
      capabilities,
      originalMetadataBytes: serializedByteLength(serializedMetadata),
    });
  }

  return {
    itemCount: input.assets.length,
    status,
    metadata: serializedMetadata,
  };
}

export function buildFallbackStablecoinsSyncResult(input: {
  assets: PeggedAsset[];
  rejectedSevereQuotes?: RejectedSevereQuote[];
  enrichStats: unknown;
  providerDiagnostics: PricingProviderAttemptDiagnostic[];
  authoritativeOverrideCount: number;
  authoritativeOverrideStats?: AuthoritativeLivePriceOverrideStats;
  rejectedCount: number;
  cachedFallbackCount: number;
  priceObservationEffectiveness?: PriceObservationEffectiveness;
  singleSourceChecks?: PriceValidationResult["singleSourceChecks"];
  openDepegContinuity?: OpenDepegContinuitySummary;
  stalenessWarning: boolean;
  stalenessSummary?: { compared: number; identical: number; identicalRatio: number } | null;
  stalenessCheckFailed: boolean;
  stalenessCheckFailureReason?: string;
  depegErrorCount: number;
  depegHeldReason?: DepegHoldReason;
  depegObservation?: DepegObservationCensus | null;
  depegObservationUnavailableReason?: DepegObservationUnavailableReason;
  cacheKey: string;
  syncStartSec: number;
  activePriceCoverage: StablecoinActivePriceCoverage;
  previousActivePriceCoverage?: PreviousStablecoinActivePriceCoverage | null;
  trackedCoverage?: TrackedCoverageRestoreResult | null;
}): CronResult {
  const finalMissing = input.assets.filter(hasMissingPrice).length;
  const priceSourceHealth = buildActivePriceSourceHealth(
    input.assets,
    input.activePriceCoverage,
    input.syncStartSec,
  );
  const pricingYield = buildPricingYieldSummary({
    assets: input.assets,
    providerDiagnostics: input.providerDiagnostics,
    singleSourceChecks: input.singleSourceChecks,
    priceObservationEffectiveness: input.priceObservationEffectiveness,
    dexGenerationAt: null,
    isFallback: true,
  });
  const nonNavSourceDepth = buildNonNavSourceDepth(input.assets);
  const publicationCoverage = evaluateStablecoinPublicationCoverage(
    input.assets.map((asset) => String(asset.id)),
    input.syncStartSec,
  );
  const coingeckoFallbackAssets = countFallbackCoingeckoAssets(input.assets, input.trackedCoverage);
  const trackedCoverage = trackedCoverageMetadata(input.trackedCoverage);
  // Restores keep the published payload complete, but they are carries, not this run's reads: the
  // run's verdict and downstream capability are graded on the observed rows only (ADR-31, R2).
  const restoredIds = new Set(input.trackedCoverage?.restoredIds ?? []);
  const publicationGap = classifyStablecoinPublicationGap(restoredIds.size === 0
    ? publicationCoverage
    : evaluateStablecoinPublicationCoverage(
      input.assets.map((asset) => String(asset.id)).filter((id) => !restoredIds.has(id)),
      input.syncStartSec,
    ));
  const persistedActivePriceCoverage = omitPersistedAcknowledgedGaps(input.activePriceCoverage.missingActiveAssets.length > 20
    ? compactStablecoinActivePriceCoverage(input.activePriceCoverage, 20)
    : input.activePriceCoverage);
  const rawPriceSourceAttemptLedger = buildPriceSourceAttemptLedger({
    missingActiveIds: input.activePriceCoverage.missingActiveIds,
    providerDiagnostics: input.providerDiagnostics,
    authoritativeOverrideStats: input.authoritativeOverrideStats,
  });
  const priceSourceAttemptLedger = compactPriceSourceAttemptLedger(rawPriceSourceAttemptLedger);

  const degradedReason = resolveSyncDegradedReason({
    ...input,
    previousPricedActiveCount: input.previousActivePriceCoverage?.pricedActiveCount ?? null,
  }, publicationGap);
  const depegObservation = depegObservationQuality(input);
  const preferredNativeSupply = preferredNativeSupplyQuality(input.assets);
  const openDepegContinuityUnavailable = input.openDepegContinuity?.status === "unavailable"
    ? input.openDepegContinuity.unavailableReason ?? "open-depeg-read-failed"
    : null;
  const qualityReasons = [...(degradedReason ? [degradedReason] : []), ...depegObservation.reasons,
    ...(preferredNativeSupply ? [preferredNativeSupply.reason] : []),
    ...(openDepegContinuityUnavailable ? ["open-depeg-continuity-unavailable"] : [])];

  const capabilities = {
    stablecoinsCache: publicationGap !== "systemic",
    depegPipeline: !input.depegHeldReason && input.depegErrorCount === 0,
  };
  const metadata: Record<string, unknown> = {
    rowsRead: coingeckoFallbackAssets,
    rowsWritten: input.assets.length,
    rowsDropped: 0,
    assetCount: input.assets.length,
    missingPrices: finalMissing,
    sourceCoverage: { defillama: false, coingeckoFallbackAssets },
    ...(trackedCoverage ? { trackedCoverage } : {}),
    rejectedSevereQuotes: input.rejectedSevereQuotes,
    fallbackMode: "coingecko-supply-fallback",
    validationFailures: 0,
    enrichment: compactDiagnosticValue(enrichmentWithoutAssetAttempts(input.enrichStats)),
    providerDiagnostics: compactProviderDiagnostics(input.providerDiagnostics),
    nativeMarket: input.providerDiagnostics.find((diagnostic) => diagnostic.nativeMarket)?.nativeMarket,
    rejectedPrices: input.rejectedCount,
    priceObservationEffectiveness: input.priceObservationEffectiveness,
    singleSourceChecks: input.singleSourceChecks,
    ...(input.openDepegContinuity ? { openDepegContinuity: input.openDepegContinuity } : {}),
    cachedFallbackPrices: input.cachedFallbackCount,
    authoritativeOverrides: input.authoritativeOverrideCount,
    authoritativeOverrideStats: compactDiagnosticValue(
      input.authoritativeOverrideStats && withoutAssetAttempts(input.authoritativeOverrideStats),
    ),
    stalenessWarning: input.stalenessWarning,
    priceStaleness: input.stalenessSummary,
    stalenessCheckFailed: input.stalenessCheckFailed,
    stalenessCheckFailureReason: input.stalenessCheckFailureReason,
    ...(degradedReason ? { reason: degradedReason } : {}),
    ...(qualityReasons.length > 0 || depegObservation.fields ? {
      quality: {
        ...(qualityReasons.length > 0 ? { reason: qualityReasons[0] } : {}),
        ...(qualityReasons.length > 1 ? { reasons: qualityReasons } : {}),
        ...depegObservation.fields,
        ...(preferredNativeSupply ? { preferredNativeSupply } : {}),
        ...(openDepegContinuityUnavailable ? { openDepegContinuityUnavailableReason: openDepegContinuityUnavailable } : {}),
      },
    } : {}),
    ...(input.depegHeldReason ? { depegHeldReason: input.depegHeldReason } : {}),
    priceSourceHealth,
    pricingYield,
    nonNavSourceDepth,
    upstreamFetchOk: false,
    payloadAccepted: true,
    cacheWriteSucceeded: true,
    cacheKey: input.cacheKey,
    syncStartSec: input.syncStartSec,
    depegPipelineSucceeded: !input.depegHeldReason && input.depegErrorCount === 0,
    activePublicationCoverage: publicationCoverage,
    activePriceCoverage: persistedActivePriceCoverage,
    priceSourceAttemptLedger,
  };
  let serializedMetadata = buildSyncMetadata(metadata, {
    cacheWriteMode: "published",
    capabilities,
  });
  if (serializedByteLength(serializedMetadata) >= MAX_STABLECOINS_CRON_METADATA_BYTES) {
    Object.assign(metadata, omitDepegNoticeSample(metadata));
    serializedMetadata = buildSyncMetadata(metadata, { cacheWriteMode: "published", capabilities });
  }
  if (serializedByteLength(serializedMetadata) >= MAX_STABLECOINS_CRON_METADATA_BYTES) {
    serializedMetadata = buildSizeGuardedStablecoinsSyncMetadata({
      metadata,
      priceSourceHealth,
      pricingYield,
      nonNavSourceDepth,
      publicationCoverage,
      activePriceCoverage: persistedActivePriceCoverage,
      priceSourceAttemptLedger: rawPriceSourceAttemptLedger,
      capabilities,
      originalMetadataBytes: serializedByteLength(serializedMetadata),
    });
  }

  return {
    status: degradedReason ? "degraded" : "ok",
    itemCount: input.assets.length,
    metadata: serializedMetadata,
  };
}

// The census is a quality finding only: it never changes execution status or
// capabilities. `undefined` means the depeg pipeline did not run on this path.
function depegObservationQuality(input: {
  depegObservation?: DepegObservationCensus | null;
  depegObservationUnavailableReason?: DepegObservationUnavailableReason;
  syncStartSec?: number;
}): { reasons: string[]; fields: Record<string, unknown> | null } {
  if (input.depegObservation === undefined) return { reasons: [], fields: null };
  const census = input.depegObservation;
  return {
    reasons: census && census.unavailableCount > 0 ? ["depeg-observation-incomplete"] : [],
    fields: {
      depegObservation: census ? { ...census, syncStartSec: input.syncStartSec } : null,
      ...(census == null && input.depegObservationUnavailableReason
        ? { depegObservationUnavailableReason: input.depegObservationUnavailableReason }
        : {}),
    },
  };
}

function publicationGapDegradesRun(gap: StablecoinPublicationGapBand): boolean {
  return gap === "elevated" || gap === "systemic";
}

/**
 * A zero priced active cohort, or a material relative drop against the last
 * published priced cohort, is a producer failure even when publication and
 * breadth grading stay healthy. Absent baseline evidence (first run, unreadable
 * prior metadata) leaves only the zero-cohort verdict.
 */
function pricedCohortCollapsed(
  coverage: Pick<StablecoinActivePriceCoverage, "pricedActiveCount" | "expectedActiveCount">,
  previousPricedActiveCount: number | null | undefined,
): boolean {
  if (coverage.expectedActiveCount <= 0) return false;
  if (coverage.pricedActiveCount <= 0) return true;
  return previousPricedActiveCount != null
    && previousPricedActiveCount >= STABLECOIN_ACTIVE_PRICE_COVERAGE_COLLAPSE.minBaselinePricedCount
    && coverage.pricedActiveCount
      <= previousPricedActiveCount * (1 - STABLECOIN_ACTIVE_PRICE_COVERAGE_COLLAPSE.relativeDrop);
}

// One machine-readable driver per degraded run, in the precedence the run's
// top-level `reason` has always used (a depeg hold outranks a publication gap).
function resolveSyncDegradedReason(
  input: {
    depegHeldReason?: DepegHoldReason;
    depegErrorCount: number;
    stalenessCheckFailed: boolean;
    activePriceCoverage?: Pick<StablecoinActivePriceCoverage, "pricedActiveCount" | "expectedActiveCount"> | null;
    previousPricedActiveCount?: number | null;
  },
  publicationGap: StablecoinPublicationGapBand,
): string | null {
  if (input.depegHeldReason) return input.depegHeldReason;
  if (publicationGapDegradesRun(publicationGap)) return `stablecoin-publication-gap-${publicationGap}`;
  if (input.activePriceCoverage
    && pricedCohortCollapsed(input.activePriceCoverage, input.previousPricedActiveCount)) {
    return "stablecoin-price-coverage-collapse";
  }
  if (input.depegErrorCount > 0) return "depeg-pipeline-errors";
  if (input.stalenessCheckFailed) return "price-staleness-check-failed";
  return null;
}

export function buildBlockedInvalidPayloadResult(input: CachePublicationMetadataBase & {
  itemCount: number;
  validationContext: "main" | "fallback";
  stablecoinsCacheAgeSec: number | null;
  observedAdmittedCount?: number;
}): CronResult {
  return createDegradedSyncResult(input.itemCount, {
    reason: input.observedAdmittedCount == null ? "stablecoins-payload-invalid" : "observed-floor-not-met",
    observedAdmittedCount: input.observedAdmittedCount,
    rowsRead: input.rowsRead,
    rowsWritten: 0,
    rowsDropped: input.rowsDropped,
    sourceCoverage: input.sourceCoverage,
    fallbackMode: input.fallbackMode,
    validationFailures: 1,
    validationContext: input.validationContext,
    stablecoinsCacheAgeSec: input.stablecoinsCacheAgeSec,
  }, { cacheWriteMode: "blocked-invalid-payload" });
}

export function buildSkippedNewerCacheResult(input: CachePublicationMetadataBase & {
  cacheKey: string;
  syncStartSec: number;
  upstreamFetchOk?: boolean;
}): CronResult {
  return {
    itemCount: 0,
    metadata: buildSyncMetadata({
      rowsRead: input.rowsRead,
      rowsWritten: 0,
      rowsDropped: input.rowsDropped,
      sourceCoverage: input.sourceCoverage,
      fallbackMode: input.fallbackMode,
      validationFailures: 0,
      upstreamFetchOk: input.upstreamFetchOk ?? false,
      payloadAccepted: true,
      cacheWriteSucceeded: false,
      depegPipelineSucceeded: false,
      cacheKey: input.cacheKey,
      syncStartSec: input.syncStartSec,
    }, {
      cacheWriteMode: "skipped-newer",
      capabilities: {
        stablecoinsCache: true,
        depegPipeline: false,
      },
    }),
  };
}
