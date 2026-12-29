import type {
  ExitRouteObservation,
  ExitRouteObservationCoverage,
} from "@shared/types/exit-route";

import type { FullScoreResult } from "../dex-liquidity/types";
import { summarizeRetainedPoolVolume } from "../dex-liquidity/scoring-helpers";
import { DEX_VOLUME_OBSERVATION_MAX_AGE_SEC } from "@shared/lib/dex-volume-availability";
import { DEX_ROUTE_CAPABILITY_MATRIX_VERSION } from "@shared/lib/p4-exit-route-capability-policy";
import { LIQUIDITY_METHODOLOGY_VERSION } from "@shared/lib/methodology-versions/liquidity-score.generated";

/** Reads through the returned database answer as if every earlier run was measured on the current TVL basis. */
export function onCurrentTvlBasis(db: D1Database): D1Database {
  const stamp = <T>(row: T): T => {
    if (row == null) return row;
    const { metadata } = row as { metadata?: unknown };
    let stamped = metadata;
    try {
      if (typeof metadata === "string") {
        stamped = JSON.stringify({ methodologyVersion: LIQUIDITY_METHODOLOGY_VERSION, ...JSON.parse(metadata) });
      }
    } catch { /* malformed metadata is the fixture's point */ }
    return { ...row, metadata: stamped, methodology_version: LIQUIDITY_METHODOLOGY_VERSION };
  };
  const wrap = (statement: D1PreparedStatement) => ({
    bind: (...values: unknown[]) => wrap(statement.bind(...values)),
    first: async () => stamp(await statement.first()),
    all: async () => {
      const read = await statement.all();
      return { ...read, results: read.results.map(stamp) };
    },
  }) as unknown as D1PreparedStatement;
  return { prepare: (sql: string) => wrap(db.prepare(sql)) } as unknown as D1Database;
}

/** Availability record of one retained pool whose 24h and 7d readings were observed at `asOfSec`. */
export function makeCompleteVolumeAvailability(volume24hUsd: number, volume7dUsd: number, asOfSec = 1_800_000_000) {
  return summarizeRetainedPoolVolume(
    [{ reading: { volume24hUsd, volume7dUsd, observedAtSec: asOfSec }, tvlUsd: 1 }],
    { asOfSec, maxObservationAgeSec: DEX_VOLUME_OBSERVATION_MAX_AGE_SEC },
  ).volumeAvailability;
}

type DexRouteObservationFixture = ExitRouteObservation & {
  capacityCurve: NonNullable<ExitRouteObservation["capacityCurve"]>;
};

export function makeFullScoreResult(overrides: Partial<FullScoreResult> = {}): FullScoreResult {
  return {
    tvl: 1, effectiveTvl: 1, vol24h: 1, score: 1, hhi: 0.1, durability: 50,
    volumeAvailability: summarizeRetainedPoolVolume(
      [{ reading: { volume24hUsd: 1, volume7dUsd: null, observedAtSec: 1_800_000_000 }, tvlUsd: 1 }],
      { asOfSec: 1_800_000_000, maxObservationAgeSec: DEX_VOLUME_OBSERVATION_MAX_AGE_SEC },
    ).volumeAvailability,
    components: { tvlDepth: 10, volumeActivity: 10, poolQuality: 10, durability: 50, pairDiversity: 5 },
    weightedBalanceRatio: null, organicFrac: null, avgStress: null, lockedLiqPct: null,
    coverageClass: "primary", coverageConfidence: 1,
    sourceMix: { dl: { poolCount: 1, tvlUsd: 1 } },
    balanceMeasuredTvlUsd: 0, organicMeasuredTvlUsd: 0,
    ...overrides,
  };
}

export function makeP4ScoreResult(): FullScoreResult {
  return makeFullScoreResult({
    tvl: 1_000_000,
    effectiveTvl: 900_000,
    vol24h: 100_000,
    score: 42,
    hhi: 1,
    components: {
      tvlDepth: 10,
      volumeActivity: 20,
      poolQuality: 30,
      durability: 40,
      pairDiversity: 50,
    },
    coverageConfidence: 0.8,
    sourceMix: { cg_tickers: { poolCount: 1, tvlUsd: 1_000_000 } },
  });
}

export function makeDexRouteObservation(
  routeId: string,
  executableUsd: number,
  observedAt: number,
  options: {
    chain?: string;
    commonModeKeys?: string[];
  } = {},
): DexRouteObservationFixture {
  return {
    routeId,
    routeFamily: "dex-amm",
    scope: {
      kind: "chain-contract",
      chain: options.chain ?? "Ethereum",
      contractOrPoolId: routeId,
      protocol: "curve",
    },
    requestedNotionalUsd: 25_000_000,
    settlementHorizonSec: 300,
    maxCostBps: 200,
    executableUsd,
    completionRatio: executableUsd / 25_000_000,
    output: { kind: "tracked-stablecoin", trackedAssetIds: ["usdc-circle"] },
    evidenceKind: "reserve-based-amm-simulation",
    confidence: "high",
    scoreEligible: true,
    observedAt,
    freshnessSeconds: 0,
    commonModeKeys: options.commonModeKeys ?? [
      `pool:${routeId}`,
      "chain:ethereum",
      "protocol:curve",
    ],
    capacityCurve: [{
      requestedNotionalUsd: 25_000_000,
      maxCostBps: 200,
      executableUsd,
      completionRatio: executableUsd / 25_000_000,
    }],
  };
}

export function makeDexRouteObservationCoverage(): ExitRouteObservationCoverage {
  return {
    status: "populated",
    capabilityMatrixVersion: DEX_ROUTE_CAPABILITY_MATRIX_VERSION,
    retainedPoolCount: 1,
    observationCount: 1,
    scoreEligibleObservationCount: 1,
    scoreEligiblePoolCount: 1,
    scoreEligibleCapabilityPoolCount: 1,
    unsupportedPoolCount: 0,
    evidenceCounts: { "reserve-based-amm-simulation": 1 },
    unsupportedReasons: {},
  };
}

export function makeDexRouteHoldFixture() {
  const coverage = makeDexRouteObservationCoverage();
  const nowSec = 1_800_000_000;
  const previousObservation = makeDexRouteObservation(
    "dex:usdt:curve:deep",
    24_600_000,
    nowSec - 1_800,
  );
  const candidate = Object.assign(makeFullScoreResult(), {
    exitRouteObservations: [
      makeDexRouteObservation("dex:usdt:sunswap:thin", 1_000, nowSec),
    ],
    exitRouteObservationCoverage: coverage,
  });
  const previousRaw = JSON.stringify({
    exitRouteObservations: [previousObservation],
    exitRouteObservationCoverage: coverage,
  });
  return {
    observation: makeDexRouteObservation,
    coverage,
    nowSec,
    previousObservation,
    candidate,
    previousRaw,
  };
}
