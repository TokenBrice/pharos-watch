import {
  CLIENT_ENTITIES,
  getClientCoinIdsForEntity,
  getDirectCustodianCoinIdsForEntity,
  getIndirectCoinIdsForEntity,
} from "@shared/lib/entities/client-registry";
import { getLoanCollateralCoinIdsForProtocol } from "@shared/lib/loan-collateral-exposure";
import { CLIENT_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/client-registry";
import { isActiveStablecoinMeta } from "@shared/lib/stablecoins/status";

/**
 * Entities with at least 2 active exposed stablecoins are indexed (representing
 * genuine shared counterparty or protocol exposure); single-coin and registry-only
 * entities remain browsable with `noindex, follow`.
 */
export const MIN_INDEXABLE_ENTITY_ACTIVE_COINS = 2;

function filterActiveCoinIds(coinIds: Iterable<string>): string[] {
  return [...new Set(coinIds)]
    .filter((coinId) => {
      const meta = CLIENT_TRACKED_META_BY_ID.get(coinId);
      return meta ? isActiveStablecoinMeta(meta) : false;
    })
    .sort();
}

/** Active coins with direct registry bindings (excludes non-scoring borrow-market records). */
export function getActiveDirectCoinIdsForEntity(entityId: string): string[] {
  return filterActiveCoinIds(getClientCoinIdsForEntity(entityId));
}

/** Active coins where this entity is a direct custodian (`exposureLayer === "direct"` on `custody-provider`). */
export function getActiveDirectCustodianCoinIdsForEntity(entityId: string): string[] {
  return filterActiveCoinIds(getDirectCustodianCoinIdsForEntity(entityId));
}

/** Active coins appearing in non-scoring borrow-market collateral records for this protocol. */
export function getActiveBorrowMarketCoinIdsForEntity(entityId: string): string[] {
  return filterActiveCoinIds(getLoanCollateralCoinIdsForProtocol(entityId));
}

/** Active coins where this entity appears only in indirect layers (`look-through-issuer` or `borrower-collateral`). */
export function getActiveIndirectCoinIdsForEntity(entityId: string): string[] {
  return filterActiveCoinIds(getIndirectCoinIdsForEntity(entityId));
}

/**
 * Union of active direct and active borrow-market exposed coins — used solely
 * for hub indexability (`isEntityHubIndexable`) so lending-protocol hubs like
 * Morpho, Aave, Pendle, and Euler remain indexed without mixing borrow records
 * into direct counterparty counts.
 */
export function getActiveExposedCoinIdsForEntity(entityId: string): string[] {
  return filterActiveCoinIds([
    ...getClientCoinIdsForEntity(entityId),
    ...getLoanCollateralCoinIdsForProtocol(entityId),
  ]);
}

export function isEntityHubIndexable(entityId: string): boolean {
  return getActiveExposedCoinIdsForEntity(entityId).length >= MIN_INDEXABLE_ENTITY_ACTIVE_COINS;
}

export function getIndexableEntityIds(): string[] {
  return CLIENT_ENTITIES.filter((entity) => isEntityHubIndexable(entity.id))
    .map((entity) => entity.id)
    .sort();
}
