import type { DewsSourceState } from "../dews/contracts";
import type { DEWSInput } from "../dews/types";

export function makeDewsInput(overrides: Partial<DEWSInput> = {}): DEWSInput {
  return {
    stablecoinId: "usdt-tether",
    mcapUsd: 5e9,
    pegType: "peggedUSD",
    circulatingCurrent: 5e9,
    circulatingPrevDay: 5e9,
    circulatingPrevWeek: 5e9,
    weightedBalanceRatio: null,
    avgPoolStress: null,
    topPools: null,
    liquidityScore: null,
    liquidityScore7dAgo: null,
    tvlCurrent: null,
    tvl7dAgo: null,
    priceConfidence: "high",
    prevPriceConfidence: null,
    price: 1,
    pegRef: 1,
    dexPriceUsd: null,
    blacklistEvents24h: 0,
    blacklistEvents7d: 0,
    hasBlacklistTracking: false,
    blacklistSourceOk: true,
    burnVolume24hUsd: null,
    mintVolume24hUsd: null,
    burnBaseline30dUsd: null,
    flowEpochIssue: null,
    flowDataAgeDays: 0,
    flowValuation24h: "complete",
    flowBurnBaselineValuation: "complete",
    yieldWarnings: [],
    psiScore: null,
    ...overrides,
  };
}

export function emptyDewsDependencyDiagnostics(): DewsSourceState["dependencyDiagnostics"] {
  return {
    psi: { generationId: null, updatedAt: null, ageSeconds: null, freshnessBudgetSec: 3600, reason: "missing-sample" },
    dexLiquidity: {
      totalRows: 0, freshRows: 0, staleRows: 0,
      freshnessAgeSec: null,
      staleThresholdSec: 7200,
      latestGenerationId: null,
      latestGenerationState: null,
      latestGenerationStartedAt: null, latestGenerationPublishedAt: null,
      latestGenerationFailedAt: null,
      latestGenerationFailureReason: null,
      latestPublishedGenerationId: null, latestPublishedAt: null, latestPublishedAgeSec: null,
    },
    yieldRankings: { generationId: null, updatedAt: null, ageSeconds: null, freshnessBudgetSec: 10800, reason: "missing" },
  };
}

export function makeDewsSourceState({
  dependencyDiagnostics = emptyDewsDependencyDiagnostics(),
  blacklistCounts = new Map(),
  sourceCoverage = {},
}: {
  dependencyDiagnostics?: DewsSourceState["dependencyDiagnostics"];
  blacklistCounts?: DewsSourceState["blacklist"]["blacklistCounts"];
  sourceCoverage?: DewsSourceState["sourceCoverage"];
} = {}): DewsSourceState {
  return {
    dexLiquidity: {
      dexLiqRows: { results: [] }, dexLiqMap: new Map(), dexLiqAgeSecById: new Map(), dexLiqStaleIds: new Set(),
      freshCount: 0, staleCount: 0, totalRows: 0, freshnessAgeSec: null,
      dependencyDiagnostics: dependencyDiagnostics.dexLiquidity,
    },
    dexPrices: { dexPriceMap: new Map(), dexPriceAgeSecById: new Map(), dexPriceStaleIds: new Set(), trustedCount: 0, staleCount: 0 },
    liquidityHistory: { liqHist7dMap: new Map(), liqHistRowsRead: 0 },
    blacklist: { blacklistCounts, scanAgeSecById: new Map(), blacklistSourceOk: true, rowsRead: 0 },
    previousSignals: { prevSignals: new Map(), prevSignalStaleIds: new Set(), generationUnavailable: false, rowsRead: 0 },
    mintBurn: {
      mintBurnMap: new Map(), mintBurnAgeSecById: new Map(), mintBurnStaleIds: new Set(),
      freshCount: 0, staleCount: 0, freshnessAgeSec: null, rowsRead: 0,
    },
    yieldWarnings: { yieldWarnings: new Map(), rowsRead: 0 },
    yieldRankings: {
      yieldSourceRisk: new Map(), yieldRankChangeAttribution: new Map(), yieldRankingsAgeSec: null, yieldRankingsRetained: false,
      dependencyDiagnostics: dependencyDiagnostics.yieldRankings,
    },
    psi: { latestPsiScore: null, dependencyDiagnostics: dependencyDiagnostics.psi },
    sourceCoverage,
    dependencyDiagnostics,
  };
}
