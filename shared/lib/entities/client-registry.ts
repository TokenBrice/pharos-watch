import type {
  CanonicalOracleFeedEntry,
  ClientCoinEntityLink,
  ClientCorporateGroupSummary,
  ClientEntityRegistry,
  ClientEntitySummary,
} from "../../types/entities";
import clientRegistryAsset from "../../data/entities/entities.client.generated.json";

const CLIENT_ENTITY_REGISTRY = clientRegistryAsset as unknown as ClientEntityRegistry;

export const CLIENT_ENTITIES: readonly ClientEntitySummary[] = CLIENT_ENTITY_REGISTRY.entities;

export const CLIENT_ENTITY_BY_ID: ReadonlyMap<string, ClientEntitySummary> = new Map(
  CLIENT_ENTITIES.map((entity) => [entity.id, entity]),
);

export const CLIENT_CORPORATE_GROUPS: readonly ClientCorporateGroupSummary[] =
  CLIENT_ENTITY_REGISTRY.corporateGroups;

export const CLIENT_CORPORATE_GROUP_BY_ID: ReadonlyMap<string, ClientCorporateGroupSummary> = new Map(
  CLIENT_CORPORATE_GROUPS.map((group) => [group.groupId, group]),
);

export const CLIENT_SHARED_ORACLE_FEEDS: readonly CanonicalOracleFeedEntry[] =
  CLIENT_ENTITY_REGISTRY.sharedOracleFeeds;

export function getClientEntityLinksForCoin(coinId: string): readonly ClientCoinEntityLink[] {
  return CLIENT_ENTITY_REGISTRY.entityLinksByCoinId[coinId] ?? [];
}

/**
 * Direct custody links for a coin only (`exposureLayer === "direct"` on `custody-provider`).
 * Never returns `borrower-collateral` or `look-through-issuer` links.
 */
export function getDirectCustodianLinksForCoin(coinId: string): readonly ClientCoinEntityLink[] {
  return getClientEntityLinksForCoin(coinId).filter(
    (link) => link.exposureLayer === "direct" && link.surfaces.includes("custody-provider"),
  );
}

export function getClientCoinIdsForEntity(entityId: string): readonly string[] {
  return CLIENT_ENTITY_REGISTRY.coinIdsByEntityId[entityId] ?? [];
}

/**
 * Coins where this entity is a direct custodian (`exposureLayer === "direct"` on `custody-provider`).
 */
export function getDirectCustodianCoinIdsForEntity(entityId: string): readonly string[] {
  return CLIENT_ENTITY_REGISTRY.directCustodianCoinIdsByEntityId[entityId] ?? [];
}

/**
 * Coins where this entity appears only in indirect layers (`look-through-issuer` or `borrower-collateral`).
 * Never included in direct custodian maps or Safety Score inputs.
 */
export function getIndirectCoinIdsForEntity(entityId: string): readonly string[] {
  return CLIENT_ENTITY_REGISTRY.indirectCoinIdsByEntityId[entityId] ?? [];
}
