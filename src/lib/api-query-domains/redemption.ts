import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import { createLazySchema } from "@shared/lib/schema-like";
import type { RedemptionBackstopCoinResponse, RedemptionBackstopsResponse } from "@shared/types/redemption";
import { defineApiQuery, defineParameterizedApiQuery } from "@/lib/api-query-contract";

const REDEMPTION_PRODUCER_INTERVAL_MS = CRON_INTERVALS["sync-redemption-backstops"] * 1000;

export const REDEMPTION_API_QUERY_DESCRIPTORS = {
  redemptionBackstopCoin: defineParameterizedApiQuery(
    "meta",
    createLazySchema<RedemptionBackstopCoinResponse>(async () => (await import("@shared/types/redemption")).RedemptionBackstopCoinResponseSchema),
    (stablecoinId: string) => ({
      queryKey: ["redemption-backstop-coin", stablecoinId] as const,
      path: API_PATHS.redemptionBackstopCoin(stablecoinId),
      producerIntervalMs: REDEMPTION_PRODUCER_INTERVAL_MS,
    }),
  ),
  redemptionBackstops: defineApiQuery(
    {
      queryKey: ["redemption-backstops"] as const,
      path: API_PATHS.redemptionBackstops(),
      producerIntervalMs: REDEMPTION_PRODUCER_INTERVAL_MS,
    },
    "meta",
    createLazySchema<RedemptionBackstopsResponse>(
      async () => (await import("@shared/types/redemption")).RedemptionBackstopsResponseSchema,
    ),
  ),
} as const;
