import { reconcileStablecoinLiveSummary } from "@/lib/stablecoin-live-summary-query";
import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { PER_COIN_CACHE_TTL_SECONDS } from "@shared/lib/api-cache-profiles";
import type { SupplyHistoryWindow } from "@shared/lib/api-query-history";
import { DATA_SURFACE_DESCRIPTORS } from "@shared/lib/data-surface-descriptors";
import { createLazySchema } from "@shared/lib/schema-like";
import type { StablecoinLiveSummary } from "@shared/types/stablecoin-live-summary";
import type {
  NonUsdSharePoint,
  StablecoinChartPoint,
  StablecoinListResponse,
  StablecoinMcapsResponse,
  SupplyHistoryPoint,
} from "@shared/types/supply";
import { defineApiQuery, defineParameterizedApiQuery } from "@/lib/api-query-contract";
import { CRON_CHARTS, CRON_SUPPLY_SNAPSHOT } from "@/lib/cron-intervals";

/** First-paint window selected by the stablecoin detail market charts. */
export const STABLECOIN_DETAIL_SUPPLY_HISTORY_DAYS = 90;

const STABLECOINS_PRODUCER_INTERVAL_MS = DATA_SURFACE_DESCRIPTORS.stablecoins.producerIntervalSec * 1000;

export const SUPPLY_API_QUERY_DESCRIPTORS = {
  stablecoinLiveSummary: defineParameterizedApiQuery(
    "meta",
    // Schema loading stays outside the shared shell's eager module graph.
    createLazySchema<StablecoinLiveSummary>(async () => (await import("@shared/types/stablecoin-live-summary")).StablecoinLiveSummarySchema),
    (stablecoinId: string) => ({
      queryKey: ["stablecoin-live-summary", stablecoinId] as const,
      reconcileMeta: reconcileStablecoinLiveSummary<StablecoinLiveSummary>,
      path: API_PATHS.stablecoinLiveSummary(stablecoinId),
      producerIntervalMs: PER_COIN_CACHE_TTL_SECONDS * 1000,
    }),
  ),
  stablecoins: defineApiQuery(
    {
      queryKey: DATA_SURFACE_DESCRIPTORS.stablecoins.queryKey,
      path: DATA_SURFACE_DESCRIPTORS.stablecoins.apiPath,
      producerIntervalMs: STABLECOINS_PRODUCER_INTERVAL_MS,
    },
    "meta",
    createLazySchema<StablecoinListResponse>(async () => (await import("@shared/types/supply")).StablecoinListResponseSchema),
  ),
  stablecoinMcaps: defineApiQuery(
    {
      queryKey: ["stablecoin-mcaps"] as const,
      path: API_PATHS.stablecoinMcaps(),
      producerIntervalMs: STABLECOINS_PRODUCER_INTERVAL_MS,
    },
    "meta",
    createLazySchema<StablecoinMcapsResponse>(async () => (await import("@shared/types/supply")).StablecoinMcapsResponseSchema),
  ),
  homepageHistory: defineApiQuery(
    { queryKey: ["homepage-history"] as const, path: API_PATHS.homepageHistory(), producerIntervalMs: CRON_CHARTS },
    "plain",
    createLazySchema(async () => (await import("@shared/types/homepage")).HomepageHistorySchema),
  ),
  stablecoinCharts: defineApiQuery(
    {
      queryKey: ["stablecoin-charts"] as const,
      path: API_PATHS.stablecoinCharts(),
      producerIntervalMs: CRON_CHARTS,
    },
    "meta",
    createLazySchema<StablecoinChartPoint[]>(
      async () => (await import("@shared/types/supply")).StablecoinChartResponseSchema,
    ),
  ),
  nonUsdShare: defineApiQuery(
    {
      queryKey: ["non-usd-share"] as const,
      path: API_PATHS.nonUsdShare(),
      producerIntervalMs: CRON_SUPPLY_SNAPSHOT,
    },
    "meta",
    createLazySchema<NonUsdSharePoint[]>(
      async () => (await import("@shared/types/supply")).NonUsdShareResponseSchema,
    ),
  ),
  supplyHistory: defineParameterizedApiQuery(
    "meta",
    createLazySchema<SupplyHistoryPoint[]>(
      async () => (await import("@shared/types/supply")).SupplyHistoryResponseSchema,
    ),
    (stablecoinId: string, window: SupplyHistoryWindow = 1825) => ({
      queryKey: ["supply-history", stablecoinId, window] as const,
      path: API_PATHS.supplyHistory(stablecoinId, window),
      producerIntervalMs: CRON_SUPPLY_SNAPSHOT,
    }),
  ),
} as const;
