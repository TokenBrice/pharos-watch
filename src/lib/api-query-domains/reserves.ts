import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { createLazySchema } from "@shared/lib/schema-like";
import type { StablecoinReservesResponse } from "@shared/types/live-reserves";
import { defineParameterizedApiQuery } from "@/lib/api-query-contract";
import { CRON_RESERVE_SYNC } from "@/lib/cron-intervals";

export const RESERVES_API_QUERY_DESCRIPTORS = {
  stablecoinReserves: defineParameterizedApiQuery(
    "plain",
    createLazySchema<StablecoinReservesResponse>(
      async () => (await import("@shared/types/live-reserves")).StablecoinReservesResponseSchema,
    ),
    (stablecoinId: string) => ({
      queryKey: ["stablecoin-reserves", stablecoinId] as const,
      path: API_PATHS.stablecoinReserves(stablecoinId),
      producerIntervalMs: CRON_RESERVE_SYNC,
    }),
  ),
} as const;
