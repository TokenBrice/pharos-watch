import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { createLazySchema } from "@shared/lib/schema-like";
import type { MintBurnEventsResponse, MintBurnFlowsResponse, MintBurnPerCoinResponse } from "@shared/types/mint-burn";
import { defineParameterizedApiQuery } from "@/lib/api-query-contract";
import { CRON_MINT_BURN } from "@/lib/cron-intervals";

export interface MintBurnEventsDescriptorOptions {
  direction?: string;
  burnType?: "effective_burn" | "bridge_burn" | "review_required";
  scope?: "all" | "counted";
  limit?: number;
  offset?: number;
}

export const MINT_BURN_API_QUERY_DESCRIPTORS = {
  mintBurnFlows: defineParameterizedApiQuery(
    "meta",
    createLazySchema<MintBurnFlowsResponse>(
      async () => (await import("@shared/types/mint-burn")).MintBurnFlowsResponseSchema,
    ),
    (hours: number = 24) => ({
      queryKey: ["mint-burn-flows", "all", hours] as const,
      path: API_PATHS.mintBurnFlows(hours !== 24 ? { hours } : undefined),
      producerIntervalMs: CRON_MINT_BURN,
    }),
  ),
  mintBurnFlowsCoin: defineParameterizedApiQuery(
    "meta",
    createLazySchema<MintBurnPerCoinResponse>(
      async () => (await import("@shared/types/mint-burn")).MintBurnPerCoinResponseSchema,
    ),
    (stablecoinId: string, hours: number = 24) => ({
      queryKey: ["mint-burn-flows", stablecoinId, hours] as const,
      path: API_PATHS.mintBurnFlows({
        stablecoin: stablecoinId,
        hours: hours !== 24 ? hours : undefined,
      }),
      producerIntervalMs: CRON_MINT_BURN,
    }),
  ),
  mintBurnEvents: defineParameterizedApiQuery(
    "meta",
    createLazySchema<MintBurnEventsResponse>(
      async () => (await import("@shared/types/mint-burn")).MintBurnEventsResponseSchema,
    ),
    (stablecoinId: string, opts?: MintBurnEventsDescriptorOptions) => {
      const params = new URLSearchParams({ stablecoin: stablecoinId });
      if (opts?.direction) params.set("direction", opts.direction);
      if (opts?.burnType) params.set("burnType", opts.burnType);
      if (opts?.scope && opts.scope !== "all") params.set("scope", opts.scope);
      if (opts?.limit) params.set("limit", opts.limit.toString());
      if (opts?.offset) params.set("offset", opts.offset.toString());

      return {
        queryKey: [
          "mint-burn-events",
          stablecoinId,
          opts?.scope ?? "all",
          opts?.direction ?? "all",
          opts?.burnType ?? "all",
          opts?.limit ?? 50,
          opts?.offset ?? 0,
        ] as const,
        path: API_PATHS.mintBurnEvents(Object.fromEntries(params.entries())),
        producerIntervalMs: CRON_MINT_BURN,
      };
    },
  ),
} as const;
