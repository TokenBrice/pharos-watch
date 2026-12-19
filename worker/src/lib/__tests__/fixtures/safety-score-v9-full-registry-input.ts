import { chainSplitRowsSha256, ECONOMIC_PARTITION_V1 } from "@shared/lib/safety-score-v9/economic-partition";
import { SAFETY_SCORE_METHODOLOGY_VERSION } from "@shared/lib/methodology-versions/safety-score";
import { ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/registry";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { v9TestClockSec } from "../../../test-helpers/v9-fixed-input";
import { createReportCardsFixedInput } from "../../../test-helpers/report-cards-fixed-input";
import {
  computeNativeDexLiquidityPayloadFingerprint,
  normalizeNativeV9Input,
  type NativeDexLiquidityRow,
  type NativeSafetyScoreV9Input,
} from "../../safety-score-v9/native-input";

/**
 * Deterministic V9 calibration snapshot clock.
 *
 * The clock must not predate the newest curated review date in the registry:
 * `researchReviewObservationState` rejects a `reviewedAt` later than the scoring
 * clock, so authoring a review used to force a manual re-pin here (three of them
 * are recorded in this file's history). `v9TestClockSec()` derives the value from
 * the imported coin registry itself — newest reviewed date + 24 h — so the
 * snapshot advances with curation instead of going stale behind it.
 *
 * Exported because `safety-score-v9-supply-attribution-generation.test.ts`
 * re-clocks this input and must not drift behind the fixture's own DEX
 * observation (that would re-derive a negative
 * `inputFreshness.dexLiquidity.ageSeconds`).
 */
export const FULL_REGISTRY_CLOCK_SEC = v9TestClockSec();
const ALL_ACTIVE_ASSET_IDS = ACTIVE_STABLECOINS.map((coin) => coin.id);
const FIXTURE_SUPPLY_USD = 10_000_000;

function requiresPartition({ id }: Pick<StablecoinMeta, "id">) {
  return Object.hasOwn(ECONOMIC_PARTITION_V1.inventoryByAsset, id);
}

/** Keep the synthetic total while exercising every required deployment, even after observer expiry. */
function registryChainSupply(coin: Pick<StablecoinMeta, "id" | "bridgeRouteRisk">) {
  const chains = requiresPartition(coin) ? coin.bridgeRouteRisk?.routes?.map(route => route.destinationChain) : ["ethereum"];
  if (!chains?.length) throw new Error(`Missing fixture deployment inventory for ${coin.id}`);
  const current = FIXTURE_SUPPLY_USD / chains.length;
  return Object.fromEntries(chains.map(chain => [chain, {
    current, circulatingPrevDay: current, circulatingPrevWeek: current, circulatingPrevMonth: current,
  }]));
}

/** Bind each complete synthetic deployment split to this fixture's source generation. */
export function fixtureChainSupply(coins: readonly Pick<StablecoinMeta, "id" | "bridgeRouteRisk">[], clockSec: number) {
  const partitioned = coins.filter(requiresPartition);
  const chainCirculatingById = Object.fromEntries(coins.map(coin => [coin.id, registryChainSupply(coin)]));
  return {
    chainCirculatingById,
    aggregateCirculatingById: Object.fromEntries(partitioned.map(({ id }) =>
      [id, { circulating: { peggedUSD: FIXTURE_SUPPLY_USD }, observedAtSec: clockSec }])),
    ...(partitioned.length ? { chainSplitProvenanceById: Object.fromEntries(partitioned.map(({ id }) => [id, {
      basis: "onchain-native" as const, admission: "entered" as const, originalSplitSec: clockSec,
      sourceUpdatedAtSec: clockSec, chainRowsSha256: chainSplitRowsSha256(chainCirculatingById[id]!),
    }])) } : {}),
  };
}

function resourceRoute(assetId: string, clockSec: number) {
  const dexUpdatedAtSec = clockSec - 100;
  const requestedNotionalUsd = 100_000;
  return {
    routeId: `dex:resource:${assetId}`,
    routeFamily: "dex-amm" as const,
    scope: {
      kind: "chain-contract" as const,
      chain: "ethereum",
      contractOrPoolId: `${assetId}:resource-pool`,
      protocol: "resource-fixture",
    },
    requestedNotionalUsd,
    settlementHorizonSec: 300,
    maxCostBps: 200,
    executableUsd: requestedNotionalUsd * 0.8,
    completionRatio: 0.8,
    output: { kind: "fiat" as const, currency: "USD", assetKeys: ["fiat:USD"] },
    evidenceKind: "reserve-based-amm-simulation" as const,
    confidence: "high" as const,
    scoreEligible: true,
    observedAt: dexUpdatedAtSec,
    freshnessSeconds: clockSec - dexUpdatedAtSec,
    commonModeKeys: ["chain:ethereum", "protocol:resource-fixture"],
    capacityCurve: [100_000, 1_000_000, 10_000_000, 100_000_000].map((notional) => ({
      requestedNotionalUsd: notional,
      maxCostBps: 200,
      executableUsd: notional * 0.8,
      completionRatio: 0.8,
    })),
  };
}

/**
 * Production-scale exact input for resource tests. It combines every active
 * registry overlay with deterministic peg, reserve, supply, and route rows
 * without coupling the gate to a production read. `assetIds` narrows the same
 * shape to a cohort for cases that need the production clock/freshness fields
 * without paying for the full ~386-asset registry.
 */
export function createSafetyScoreV9FullRegistryInput(
  clockSec = FULL_REGISTRY_CLOCK_SEC,
  assetIds: readonly string[] = ALL_ACTIVE_ASSET_IDS,
) {
  const dexUpdatedAtSec = clockSec - 100;
  const coins = ACTIVE_STABLECOINS.filter((coin) => assetIds.includes(coin.id));
  const unknownIds = assetIds.filter((assetId) => !coins.some((coin) => coin.id === assetId));
  if (unknownIds.length > 0) {
    throw new Error(`Unknown stablecoin ids in V9 cohort fixture: ${unknownIds.join(", ")}`);
  }
  return createReportCardsFixedInput({
    captureKind: "exact-publication-inputs",
    activeAssetIds: coins.map((coin) => coin.id),
    capturedAt: new Date(clockSec * 1_000).toISOString(),
    sourceGeneration: `report-cards:${SAFETY_SCORE_METHODOLOGY_VERSION}:${clockSec}`,
    dexGenerationId: `dex-liquidity-${dexUpdatedAtSec}`,
    redemptionGenerationId: "redemption-backstops-unavailable",
    registryRevision: "safety-score-v9-resource-fixture",
    methodologyVersion: SAFETY_SCORE_METHODOLOGY_VERSION,
    clockSec,
    updatedAt: clockSec,
    liquidityStale: false,
    redemptionStale: true,
    inputFreshness: {
      dexLiquidity: { updatedAt: dexUpdatedAtSec, ageSeconds: 100, stale: false },
      redemptionBackstops: { updatedAt: null, ageSeconds: null, stale: true },
    },
    pegDataById: Object.fromEntries(
      coins.map((coin) => [
        coin.id,
        {
          id: coin.id,
          symbol: coin.symbol,
          name: coin.name,
          pegType: "peggedUSD",
          pegCurrency: "USD",
          governance: coin.flags.governance,
          currentDeviationBps: 1,
          pegScore: 100,
          priceSource: "resource-fixture",
          priceObservedAt: dexUpdatedAtSec,
          pegPct: 100,
          severityScore: 100,
          spreadPenalty: 0,
          eventCount: 0,
          worstDeviationBps: null,
          activeDepeg: false,
          lastEventAt: null,
          trackingSpanDays: 365,
          historyCoverage: {
            startedAt: clockSec - 365 * 24 * 60 * 60,
            source: "asset-age",
            status: "assumed",
          },
          methodologyVersion: "resource-fixture",
        },
      ]),
    ),
    activeDepegPeakBpsById: {},
    dexLiqMap: Object.fromEntries(
      coins.map((coin) => [
        coin.id,
        {
          liquidityScore: 80,
          concentrationHhi: 0.5,
          poolCount: 1,
          chainCount: 1,
          coverageClass: "primary",
          coverageConfidence: 1,
          liquidityEvidenceClass: "measured",
          hasMeasuredLiquidityEvidence: true,
          effectiveTvlUsd: 10_000_000,
          balanceMeasuredTvlUsd: 10_000_000,
          organicMeasuredTvlUsd: 10_000_000,
          exitRouteObservations: [resourceRoute(coin.id, clockSec)],
          exitRouteObservationCoverage: {
            status: "populated",
            capabilityMatrixVersion: "p4a.4",
            retainedPoolCount: 1,
            observationCount: 1,
            scoreEligibleObservationCount: 1,
            scoreEligiblePoolCount: 1,
            scoreEligibleCapabilityPoolCount: 1,
            unsupportedPoolCount: 0,
            evidenceCounts: { "reserve-based-amm-simulation": 1 },
            unsupportedReasons: {},
          },
          methodologyVersion: "resource-fixture",
          updatedAt: dexUpdatedAtSec,
        },
      ]),
    ),
    redemptionBackstopMap: {},
    bluechipMap: {},
    resolvedBlacklistStatuses: Object.fromEntries(
      coins.map((coin) => [coin.id, false]),
    ),
    liveReserveMap: Object.fromEntries(
      coins.map((coin) => [
        coin.id,
        [
          {
            name: "Resource fixture reserves",
            pct: 100,
            risk: "very-low",
            assetClass: "cash",
            issuerOrObligor: `issuer:${coin.id}`,
            riskFactors: ["custody", "counterparty"],
            liquidityHorizon: "immediate",
            maturityDaysMax: 0,
          },
        ],
      ]),
    ),
    liveReserveProvenanceMap: Object.fromEntries(
      coins.map((coin) => [
        coin.id,
        { source: "resource-fixture", fetchedAt: dexUpdatedAtSec },
      ]),
    ),
    ...fixtureChainSupply(coins, clockSec),
    dexDeploymentSupplyCoverageById: {},
    collateralDriftCoins: [],
    liveToFallbackCoins: [],
  });
}

/**
 * The same production-scale capture in the native v4 shape. It is projected
 * from the v3 fixture rather than duplicated so both stay in lockstep while the
 * retained v3 lane still has V8-bound consumers.
 */
export function createNativeSafetyScoreV9FullRegistryInput(
  clockSec = FULL_REGISTRY_CLOCK_SEC,
  assetIds: readonly string[] = ALL_ACTIVE_ASSET_IDS,
): NativeSafetyScoreV9Input {
  const legacy = createSafetyScoreV9FullRegistryInput(clockSec, assetIds);
  const {
    schemaVersion: _schemaVersion,
    captureKind: _captureKind,
    baseInputGenerationId: _baseInputGenerationId,
    bluechipMap: _bluechipMap,
    resolvedBlacklistStatuses: _resolvedBlacklistStatuses,
    collateralDriftCoins: _collateralDriftCoins,
    dexLiqMap: legacyDexLiqMap,
    chainCirculatingById: legacyChainCirculatingById,
    dexPayloadFingerprint: _dexPayloadFingerprint,
    ...rest
  } = legacy;
  const dexLiqMap: Record<string, NativeDexLiquidityRow> = Object.fromEntries(
    Object.entries(legacyDexLiqMap).map(([assetId, row]) => [
      assetId,
      {
        updatedAt: row.updatedAt,
        ...(row.exitRouteObservations !== undefined
          ? { exitRouteObservations: row.exitRouteObservations }
          : {}),
        ...(row.exitRouteObservationCoverage !== undefined
          ? { exitRouteObservationCoverage: row.exitRouteObservationCoverage }
          : {}),
      },
    ]),
  );
  return normalizeNativeV9Input({
    ...rest,
    schemaVersion: 4,
    captureKind: "native-v9-inputs",
    dexLiqMap,
    chainCirculatingById: Object.fromEntries(
      Object.entries(legacyChainCirculatingById).map(([assetId, chains]) => [
        assetId,
        Object.fromEntries(Object.entries(chains).map(([chain, bucket]) => [chain, { current: bucket.current }])),
      ]),
    ),
    dexPayloadFingerprint: computeNativeDexLiquidityPayloadFingerprint(dexLiqMap, legacy.dexGenerationId),
  });
}

/**
 * Native v4 capture over a small asset cohort. Cases that only need the
 * production clock/freshness shape should use this instead of compiling the
 * full ~386-asset registry.
 */
export function createNativeSafetyScoreV9CohortInput(
  assetIds: readonly string[],
  clockSec = FULL_REGISTRY_CLOCK_SEC,
): NativeSafetyScoreV9Input {
  return createNativeSafetyScoreV9FullRegistryInput(clockSec, assetIds);
}
