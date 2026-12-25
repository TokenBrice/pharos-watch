import type { GeniusAuthorizationStatus, MicaStatus } from "@shared/types/compliance-vocabulary";

export interface ScreenerFacetOption {
  value: string;
  label: string;
  count: number;
}

export type CompactCoinCrossDomainTuple = readonly [
  directEntityIds: readonly string[],
  directCustodianIds: readonly string[],
  infraEntityIds: readonly string[],
  borrowProtocolIds: readonly string[],
  micaStatus: MicaStatus | null,
  geniusStatus: GeniusAuthorizationStatus | null,
];

export interface ScreenerCrossDomainPayload {
  byCoinId: Readonly<Record<string, CompactCoinCrossDomainTuple>>;
  entityOptions: readonly ScreenerFacetOption[];
  custodianOptions: readonly ScreenerFacetOption[];
  infraOptions: readonly ScreenerFacetOption[];
  chainOptions: readonly ScreenerFacetOption[];
  entityLabels: Readonly<Record<string, string>>;
}

export interface CoinCrossDomainFacts {
  directEntityIds: readonly string[];
  directCustodianIds: readonly string[];
  directCustodianNames: readonly string[];
  infraEntityIds: readonly string[];
  infraNames: readonly string[];
  hasBorrowExposure: boolean;
  borrowProtocolIds: readonly string[];
  micaStatus: MicaStatus | null;
  geniusStatus: GeniusAuthorizationStatus | null;
}

export interface ScreenerCrossDomainIndex {
  byCoinId: ReadonlyMap<string, CoinCrossDomainFacts>;
  entityOptions: readonly ScreenerFacetOption[];
  custodianOptions: readonly ScreenerFacetOption[];
  infraOptions: readonly ScreenerFacetOption[];
  chainOptions: readonly ScreenerFacetOption[];
  entityLabelById: ReadonlyMap<string, string>;
}

export const EMPTY_SCREENER_CROSS_DOMAIN_PAYLOAD: ScreenerCrossDomainPayload = {
  byCoinId: {},
  entityOptions: [],
  custodianOptions: [],
  infraOptions: [],
  chainOptions: [],
  entityLabels: {},
};

export function hydrateScreenerCrossDomainIndex(
  payload: ScreenerCrossDomainPayload,
): ScreenerCrossDomainIndex {
  const entityLabelById = new Map(Object.entries(payload.entityLabels));
  const byCoinId = new Map<string, CoinCrossDomainFacts>();

  for (const [coinId, tuple] of Object.entries(payload.byCoinId)) {
    const [directEntityIds, directCustodianIds, infraEntityIds, borrowProtocolIds, micaStatus, geniusStatus] = tuple;
    byCoinId.set(coinId, {
      directEntityIds,
      directCustodianIds,
      directCustodianNames: directCustodianIds.map((id) => entityLabelById.get(id) ?? id),
      infraEntityIds,
      infraNames: infraEntityIds.map((id) => entityLabelById.get(id) ?? id),
      hasBorrowExposure: borrowProtocolIds.length > 0,
      borrowProtocolIds,
      micaStatus,
      geniusStatus,
    });
  }

  return {
    byCoinId,
    entityOptions: payload.entityOptions,
    custodianOptions: payload.custodianOptions,
    infraOptions: payload.infraOptions,
    chainOptions: payload.chainOptions,
    entityLabelById,
  };
}
