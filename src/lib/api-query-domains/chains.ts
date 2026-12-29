import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { createLazySchema } from "@shared/lib/schema-like";
import type { ChainsResponse } from "@shared/types/chains";
import { defineApiQuery, defineParameterizedApiQuery } from "@/lib/api-query-contract";
import { CRON_15MIN } from "@/lib/cron-intervals";

export const CHAINS_API_QUERY_DESCRIPTORS = {
  chains: defineApiQuery(
    {
      queryKey: ["chains"] as const,
      path: API_PATHS.chains(),
      producerIntervalMs: CRON_15MIN,
    },
    "meta",
    createLazySchema<ChainsResponse>(async () => (await import("@shared/types/chains")).ChainsResponseSchema),
  ),
  chainsDetail: defineParameterizedApiQuery(
    "meta",
    createLazySchema<ChainsResponse>(async () => (await import("@shared/types/chains")).ChainsResponseSchema),
    (chainId: string) => ({
      queryKey: ["chains", "detail", chainId] as const,
      path: API_PATHS.chainsDetail(chainId),
      producerIntervalMs: CRON_15MIN,
    }),
  ),
} as const;
