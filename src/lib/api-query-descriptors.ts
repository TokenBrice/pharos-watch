import { CHAINS_API_QUERY_DESCRIPTORS } from "@/lib/api-query-domains/chains";
import { DIGEST_API_QUERY_DESCRIPTORS } from "@/lib/api-query-domains/digest";
import { EVENTS_API_QUERY_DESCRIPTORS, TAPE_EVENTS_RESPONSE_BODY_SCHEMA } from "@/lib/api-query-domains/events";
import { HEALTH_API_QUERY_DESCRIPTORS } from "@/lib/api-query-domains/health";
import { HOMEPAGE_SNAPSHOT_QUERY_DESCRIPTOR } from "@/lib/api-query-domains/homepage-snapshot";
import { LIQUIDITY_API_QUERY_DESCRIPTORS } from "@/lib/api-query-domains/liquidity";
import {
  MINT_BURN_API_QUERY_DESCRIPTORS,
  type MintBurnEventsDescriptorOptions,
} from "@/lib/api-query-domains/mint-burn";
import { REDEMPTION_API_QUERY_DESCRIPTORS } from "@/lib/api-query-domains/redemption";
import { RESERVES_API_QUERY_DESCRIPTORS } from "@/lib/api-query-domains/reserves";
import { SAFETY_API_QUERY_DESCRIPTORS } from "@/lib/api-query-domains/safety";
import {
  STABILITY_INDEX_DETAIL_QUERY_DESCRIPTOR,
  STABILITY_INDEX_FULL_HISTORY_QUERY_DESCRIPTOR,
} from "@/lib/api-query-domains/stability-detail";
import { STABILITY_INDEX_QUERY_DESCRIPTOR } from "@/lib/api-query-domains/stability-light";
import {
  STABLECOIN_DETAIL_SUPPLY_HISTORY_DAYS,
  SUPPLY_API_QUERY_DESCRIPTORS,
} from "@/lib/api-query-domains/supply";
import { YIELD_API_QUERY_DESCRIPTORS } from "@/lib/api-query-domains/yield";

export type { NonUsdSharePoint } from "@shared/types/supply";
export type { MintBurnEventsDescriptorOptions };
export { STABLECOIN_DETAIL_SUPPLY_HISTORY_DAYS, TAPE_EVENTS_RESPONSE_BODY_SCHEMA };

/**
 * Aggregate frontend API query descriptor registry assembled from
 * `src/lib/api-query-domains/*`. Domain hooks should import their narrow domain
 * module directly to keep consumer test closures small; this aggregate serves
 * contract tests and cross-domain readers while preserving shell isolation
 * (`homepage-snapshot.ts`, `stability-light.ts`).
 */
export const FRONTEND_API_QUERY_DESCRIPTORS = {
  ...SUPPLY_API_QUERY_DESCRIPTORS,
  homepageSnapshot: HOMEPAGE_SNAPSHOT_QUERY_DESCRIPTOR,
  ...CHAINS_API_QUERY_DESCRIPTORS,
  ...DIGEST_API_QUERY_DESCRIPTORS,
  ...LIQUIDITY_API_QUERY_DESCRIPTORS,
  ...REDEMPTION_API_QUERY_DESCRIPTORS,
  ...YIELD_API_QUERY_DESCRIPTORS,
  ...HEALTH_API_QUERY_DESCRIPTORS,
  ...EVENTS_API_QUERY_DESCRIPTORS,
  ...MINT_BURN_API_QUERY_DESCRIPTORS,
  ...SAFETY_API_QUERY_DESCRIPTORS,
  ...RESERVES_API_QUERY_DESCRIPTORS,
  stabilityIndex: STABILITY_INDEX_QUERY_DESCRIPTOR,
  stabilityIndexDetail: STABILITY_INDEX_DETAIL_QUERY_DESCRIPTOR,
  stabilityIndexFullHistory: STABILITY_INDEX_FULL_HISTORY_QUERY_DESCRIPTOR,
} as const;
