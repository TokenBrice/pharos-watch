import {
  CLIENT_ENTITIES,
  getClientCoinIdsForEntity,
} from "@shared/lib/entities/client-registry";
import { getLoanCollateralCoinIdsForProtocol } from "@shared/lib/loan-collateral-exposure";
import { CLIENT_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/client-registry";
import { isActiveStablecoinMeta } from "@shared/lib/stablecoins/status";

/**
 * Indexability floor matching `/chains/[chain]/`: entities with at least 2
 * active exposed stablecoins are indexed; single-coin legal entities remain
 * browsable with `noindex, follow`.
 */
export const MIN_INDEXABLE_ENTITY_ACTIVE_COINS = 2;

export function getActiveExposedCoinIdsForEntity(entityId: string): string[] {
  const combined = new Set<string>([
    ...getClientCoinIdsForEntity(entityId),
    ...getLoanCollateralCoinIdsForProtocol(entityId),
  ]);
  return [...combined]
    .filter((coinId) => {
      const meta = CLIENT_TRACKED_META_BY_ID.get(coinId);
      return meta ? isActiveStablecoinMeta(meta) : false;
    })
    .sort();
}

export function isEntityHubIndexable(entityId: string): boolean {
  return getActiveExposedCoinIdsForEntity(entityId).length >= MIN_INDEXABLE_ENTITY_ACTIVE_COINS;
}

export function getIndexableEntityIds(): string[] {
  return CLIENT_ENTITIES.filter((entity) => isEntityHubIndexable(entity.id))
    .map((entity) => entity.id)
    .sort();
}
