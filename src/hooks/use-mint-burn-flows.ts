"use client";

import {
  createRegisteredApiPollingQueryOptions,
  useRegisteredApiQuery,
} from "./api-hooks";
import type { MintBurnFlowsResponse, MintBurnPerCoinResponse, MintBurnEventsResponse } from "@shared/types/mint-burn";
import {
  MINT_BURN_API_QUERY_DESCRIPTORS,
  type MintBurnEventsDescriptorOptions,
} from "@/lib/api-query-domains/mint-burn";

/** Aggregate flows — returns gauge, coins[], hourly[]. No stablecoin filter. */
export function useMintBurnFlows(hours = 24, opts?: { enabled?: boolean }) {
  return useRegisteredApiQuery<MintBurnFlowsResponse>(
    MINT_BURN_API_QUERY_DESCRIPTORS.mintBurnFlows(hours),
    { enabled: opts?.enabled },
  );
}

/** Per-coin flows — returns compact single-coin totals, chains[], and hourly[]. */
export function useMintBurnFlowsCoin(stablecoinId: string, hours = 24, opts?: { enabled?: boolean }) {
  return useRegisteredApiQuery<MintBurnPerCoinResponse>(
    MINT_BURN_API_QUERY_DESCRIPTORS.mintBurnFlowsCoin(stablecoinId, hours),
    { enabled: !!stablecoinId && (opts?.enabled ?? true) },
  );
}

export function mintBurnFlowsCoinQueryOptions(stablecoinId: string, hours = 24, opts?: { enabled?: boolean }) {
  return createRegisteredApiPollingQueryOptions<MintBurnPerCoinResponse>(
    MINT_BURN_API_QUERY_DESCRIPTORS.mintBurnFlowsCoin(stablecoinId, hours),
    { enabled: !!stablecoinId && (opts?.enabled ?? true) },
  );
}

export function useMintBurnEvents(
  stablecoinId: string,
  opts?: MintBurnEventsDescriptorOptions,
) {
  return useRegisteredApiQuery<MintBurnEventsResponse>(
    MINT_BURN_API_QUERY_DESCRIPTORS.mintBurnEvents(stablecoinId, opts),
  );
}
