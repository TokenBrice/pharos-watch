import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { DATA_SURFACE_DESCRIPTORS, type YieldHistoryMode } from "@shared/lib/data-surface-descriptors";
import { createLazySchema } from "@shared/lib/schema-like";
import type {
  YieldAdapterManifestResponse,
  YieldHistoryResponse,
  YieldRanking,
  YieldRankingsCoinResponse,
  YieldRankingsResponse,
} from "@shared/types/yield";
import type { YieldRankingsSummaryResponse } from "@shared/types/yield-summary";
import {
  defineApiQuery,
  defineParameterizedApiQuery,
  defineParameterizedStaticApiQuery,
} from "@/lib/api-query-contract";

const YIELD_RANKINGS_PRODUCER_INTERVAL_MS = DATA_SURFACE_DESCRIPTORS.yieldRankings.producerIntervalSec * 1000;
const YIELD_HISTORY_PRODUCER_INTERVAL_MS = DATA_SURFACE_DESCRIPTORS.yieldHistory.producerIntervalSec * 1000;

/** Older Workers may still publish USD benchmark metrics for a native-unit yield. */
function qualifyYieldRankings<
  Row extends Pick<YieldRanking, "warningSignals" | "pharosYieldScore"> & { provenance?: { sourceKey?: string | null } | null },
  Response extends { rankings: Row[] },
>(response: Response, hasUnitMismatch: (row: Row) => boolean): Response {
  return {
    ...response,
    rankings: response.rankings.map((row) => {
      if (!hasUnitMismatch(row)) return row;
      return {
        ...row,
        pharosYieldScore: null,
        pysNullReason: "missing-inputs",
        ...("excessYield" in row ? { excessYield: null } : {}),
        ...("yieldToRisk" in row ? { yieldToRisk: null } : {}),
        benchmarkKey: undefined,
        benchmarkLabel: undefined,
        benchmarkRate: undefined,
      };
    }),
  };
}

export const YIELD_API_QUERY_DESCRIPTORS = {
  yieldRankingsCoin: defineParameterizedApiQuery(
    "meta",
    createLazySchema<YieldRankingsCoinResponse>(async () => {
      const [{ YieldRankingsCoinResponseSchema }, { hasYieldBenchmarkUnitMismatch }] = await Promise.all([
        import("@shared/types/yield"),
        import("@shared/lib/yield-benchmark-freshness"),
      ]);
      return YieldRankingsCoinResponseSchema.transform((response) => qualifyYieldRankings(response, hasYieldBenchmarkUnitMismatch));
    }),
    (stablecoinId: string) => ({
      queryKey: ["yield-rankings-coin", stablecoinId] as const,
      path: API_PATHS.yieldRankingsCoin(stablecoinId),
      producerIntervalMs: YIELD_RANKINGS_PRODUCER_INTERVAL_MS,
    }),
  ),
  yieldHistory: defineParameterizedApiQuery(
    "meta",
    createLazySchema<YieldHistoryResponse>(
      async () => (await import("@shared/types/yield")).YieldHistoryResponseSchema,
    ),
    (stablecoinId: string, days: number, mode: YieldHistoryMode, sourceKey?: string | null) => ({
      queryKey: DATA_SURFACE_DESCRIPTORS.yieldHistory.buildQueryKey(stablecoinId, days, mode, sourceKey),
      path: DATA_SURFACE_DESCRIPTORS.yieldHistory.buildApiPath(stablecoinId, days, mode, sourceKey),
      producerIntervalMs: YIELD_HISTORY_PRODUCER_INTERVAL_MS,
    }),
  ),
  yieldRankings: defineApiQuery(
    {
      queryKey: DATA_SURFACE_DESCRIPTORS.yieldRankings.queryKey,
      path: DATA_SURFACE_DESCRIPTORS.yieldRankings.apiPath,
      producerIntervalMs: YIELD_RANKINGS_PRODUCER_INTERVAL_MS,
    },
    "meta",
    createLazySchema<YieldRankingsResponse>(
      async () => {
        const [{ YieldRankingsResponseSchema }, { hasYieldBenchmarkUnitMismatch }] = await Promise.all([
          import("@shared/types/yield"),
          import("@shared/lib/yield-benchmark-freshness"),
        ]);
        return YieldRankingsResponseSchema.transform((response) => qualifyYieldRankings(response, hasYieldBenchmarkUnitMismatch));
      },
    ),
  ),
  yieldRankingsSummary: defineApiQuery(
    {
      queryKey: DATA_SURFACE_DESCRIPTORS.yieldRankings.summaryQueryKey,
      path: DATA_SURFACE_DESCRIPTORS.yieldRankings.summaryApiPath,
      producerIntervalMs: YIELD_RANKINGS_PRODUCER_INTERVAL_MS,
    },
    "meta",
    createLazySchema<YieldRankingsSummaryResponse>(
      async () => {
        const [{ YieldRankingsSummaryResponseSchema }, { hasYieldBenchmarkUnitMismatch }] = await Promise.all([
          import("@shared/types/yield-summary"),
          import("@shared/lib/yield-benchmark-freshness"),
        ]);
        return YieldRankingsSummaryResponseSchema.transform((response) => qualifyYieldRankings(response, hasYieldBenchmarkUnitMismatch));
      },
    ),
  ),
  yieldAdapterManifest: defineParameterizedStaticApiQuery(
    createLazySchema<YieldAdapterManifestResponse>(
      async () => (await import("@shared/types/yield")).YieldAdapterManifestResponseSchema,
    ),
    () => ({
      queryKey: ["yield-adapter-manifest"] as const,
      path: API_PATHS.yieldAdapterManifest(),
    }),
  )(),
} as const;
