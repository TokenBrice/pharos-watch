import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { DATA_SURFACE_DESCRIPTORS } from "@shared/lib/data-surface-descriptors";
import { createLazySchema } from "@shared/lib/schema-like";
import type { DexLiquidityMap, DexLiquidityTableMap } from "@shared/types/dex-liquidity";
import type { DexLiquidityHistoryPoint } from "@shared/types/dex-liquidity-history-review";
import { defineApiQuery, defineParameterizedApiQuery } from "@/lib/api-query-contract";

const DEX_LIQUIDITY_PRODUCER_INTERVAL_MS = DATA_SURFACE_DESCRIPTORS.dexLiquidity.producerIntervalSec * 1000;

export const LIQUIDITY_API_QUERY_DESCRIPTORS = {
  dexLiquidity: defineApiQuery(
    {
      queryKey: DATA_SURFACE_DESCRIPTORS.dexLiquidity.queryKey,
      path: DATA_SURFACE_DESCRIPTORS.dexLiquidity.apiPath,
      producerIntervalMs: DEX_LIQUIDITY_PRODUCER_INTERVAL_MS,
    },
    "meta",
    createLazySchema<DexLiquidityMap>(async () => (await import("@shared/types/dex-liquidity")).DexLiquidityMapSchema),
  ),
  // Lazy schema boundaries keep executable cohort validators out of the eager shell.
  dexLiquidityCoin: defineParameterizedApiQuery(
    "meta",
    createLazySchema<DexLiquidityMap>(async () =>
      (await import("@shared/types/dex-liquidity")).DexLiquidityCoinResponseSchema.transform(({ coins }) => coins),
    ),
    (stablecoinId: string) => ({
      queryKey: ["dex-liquidity-coin", stablecoinId] as const,
      path: API_PATHS.dexLiquidityCoin(stablecoinId),
      producerIntervalMs: DEX_LIQUIDITY_PRODUCER_INTERVAL_MS,
    }),
  ),
  dexLiquidityTable: defineApiQuery(
    {
      queryKey: ["dex-liquidity-table"] as const,
      path: API_PATHS.dexLiquidityTable(),
      producerIntervalMs: DEX_LIQUIDITY_PRODUCER_INTERVAL_MS,
    },
    "meta",
    createLazySchema<DexLiquidityTableMap>(async () => (await import("@shared/types/dex-liquidity")).DexLiquidityTableMapSchema),
  ),
  dexLiquidityHistory: defineParameterizedApiQuery(
    "plain",
    createLazySchema<DexLiquidityHistoryPoint[]>(
      // Reuse the sibling `dex-liquidity` chunk; the composed module would duplicate the exit-route registry.
      async () => {
        const [{ DexLiquidityHistoryPointSchema }, { buildDexLiquidityHistoryResponseSchema }] = await Promise.all([
          import("@shared/types/dex-liquidity"),
          import("@shared/types/dex-liquidity-history-review"),
        ]);
        return buildDexLiquidityHistoryResponseSchema(DexLiquidityHistoryPointSchema);
      },
    ),
    (stablecoinId: string, days: number = 90) => ({
      queryKey: ["dex-liquidity-chart-history", stablecoinId, days] as const,
      path: API_PATHS.dexLiquidityChartHistory(stablecoinId, days),
      // Same producer as the `dexLiquidity` sibling: `sync-dex-liquidity` (1h)
      // delete-and-replaces today's `dex_liquidity_history` row every run, so the
      // chart's newest point changes every hour even though its granularity is daily.
      producerIntervalMs: DEX_LIQUIDITY_PRODUCER_INTERVAL_MS,
    }),
  ),
} as const;
