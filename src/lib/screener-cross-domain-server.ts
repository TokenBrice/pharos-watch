import complianceAsset from "@shared/data/stablecoins/coins.compliance.generated.json";
import {
  CLIENT_ENTITIES,
  CLIENT_ENTITY_BY_ID,
  getClientCoinIdsForEntity,
  getClientEntityLinksForCoin,
  getDirectCustodianCoinIdsForEntity,
  getDirectCustodianLinksForCoin,
} from "@shared/lib/entities/client-registry";
import { getLoanCollateralExposuresForCoin } from "@shared/lib/loan-collateral-exposure";
import { CLIENT_TRACKED_STABLECOINS } from "@shared/lib/stablecoins/client-registry";
import { CHAIN_META } from "@shared/types/chain-identity";
import type { GeniusAuthorizationStatus, MicaStatus } from "@shared/types/compliance-vocabulary";
import type {
  CompactCoinCrossDomainTuple,
  ScreenerCrossDomainPayload,
  ScreenerFacetOption,
} from "./screener-cross-domain";

interface ComplianceEntry {
  id: string;
  mica?: { status: MicaStatus };
  genius?: { authorizationStatus: GeniusAuthorizationStatus };
}

const COMPLIANCE_BY_ID: ReadonlyMap<
  string,
  { micaStatus: MicaStatus | null; geniusStatus: GeniusAuthorizationStatus | null }
> = new Map(
  (complianceAsset as ComplianceEntry[]).map((entry) => [
    entry.id,
    {
      micaStatus: entry.mica?.status ?? null,
      geniusStatus: entry.genius?.authorizationStatus ?? null,
    },
  ]),
);

const PRIORITY_INFRA_IDS = [
  "layerzero",
  "chainlink-ccip",
  "chainlink",
  "wormhole",
  "hyperlane",
  "axelar",
  "circle-cctp",
  "redstone",
  "pyth-network",
  "chronicle",
  "morpho",
  "aave",
  "euler",
  "pendle",
  "liquity",
  "m0-foundation",
] as const;

let cachedPayload: ScreenerCrossDomainPayload | null = null;

/**
 * Server-side projection for `/screener/` cross-domain facets.
 * Keeps raw entity, loan-collateral, and compliance JSON registries out of client JS chunks.
 */
export function buildScreenerCrossDomainPayload(): ScreenerCrossDomainPayload {
  if (cachedPayload) return cachedPayload;

  const screenableIds = new Set(
    CLIENT_TRACKED_STABLECOINS.filter(
      (coin) => coin.status !== "quarantined" && coin.status !== "delisted",
    ).map((coin) => coin.id),
  );

  const byCoinId: Record<string, CompactCoinCrossDomainTuple> = {};
  const chainCounts = new Map<string, number>();
  const infraCountMap = new Map<string, number>();
  const usedEntityIds = new Set<string>();

  for (const coin of CLIENT_TRACKED_STABLECOINS) {
    if (!screenableIds.has(coin.id)) continue;

    for (const chainId of coin.chainIds ?? []) {
      chainCounts.set(chainId, (chainCounts.get(chainId) ?? 0) + 1);
    }

    const links = getClientEntityLinksForCoin(coin.id);
    const directEntityIds = [
      ...new Set(links.filter((link) => link.exposureLayer === "direct").map((link) => link.entityId)),
    ].sort();
    const directCustodianIds = [
      ...new Set(getDirectCustodianLinksForCoin(coin.id).map((link) => link.entityId)),
    ].sort();
    const borrowProtocolIds = [
      ...new Set(getLoanCollateralExposuresForCoin(coin.id).map((record) => record.protocolEntityId)),
    ].sort();

    const infraSet = new Set<string>(borrowProtocolIds);
    for (const link of links) {
      const entity = CLIENT_ENTITY_BY_ID.get(link.entityId);
      if (entity?.kind === "protocol-network") {
        infraSet.add(entity.id);
      }
    }
    const infraEntityIds = [...infraSet].sort();
    for (const infraId of infraEntityIds) {
      infraCountMap.set(infraId, (infraCountMap.get(infraId) ?? 0) + 1);
      usedEntityIds.add(infraId);
    }
    for (const id of directEntityIds) usedEntityIds.add(id);
    for (const id of directCustodianIds) usedEntityIds.add(id);

    const compliance = COMPLIANCE_BY_ID.get(coin.id);
    const micaStatus = compliance?.micaStatus ?? null;
    const geniusStatus = compliance?.geniusStatus ?? null;

    if (
      directEntityIds.length > 0 ||
      directCustodianIds.length > 0 ||
      infraEntityIds.length > 0 ||
      borrowProtocolIds.length > 0 ||
      micaStatus !== null ||
      geniusStatus !== null
    ) {
      byCoinId[coin.id] = [
        directEntityIds,
        directCustodianIds,
        infraEntityIds,
        borrowProtocolIds,
        micaStatus,
        geniusStatus,
      ];
    }
  }

  const entityOptions: ScreenerFacetOption[] = CLIENT_ENTITIES.filter(
    (entity) => entity.kind !== "protocol-network",
  )
    .map((entity) => {
      const count = getClientCoinIdsForEntity(entity.id).filter(
        (id) => screenableIds.has(id) && (byCoinId[id]?.[0].includes(entity.id) ?? false),
      ).length;
      return { value: entity.id, label: entity.displayName, count };
    })
    .filter((option) => option.count > 0)
    .sort((left, right) => right.count - left.count || left.label.localeCompare(right.label));

  const custodianOptions: ScreenerFacetOption[] = CLIENT_ENTITIES.map((entity) => {
    const count = getDirectCustodianCoinIdsForEntity(entity.id).filter((id) =>
      screenableIds.has(id),
    ).length;
    return { value: entity.id, label: entity.displayName, count };
  })
    .filter((option) => option.count > 0)
    .sort((left, right) => right.count - left.count || left.label.localeCompare(right.label));

  const priorityOrder = new Map<string, number>(PRIORITY_INFRA_IDS.map((id, idx) => [id, idx]));
  const infraOptions: ScreenerFacetOption[] = [...infraCountMap.entries()]
    .map(([id, count]) => ({
      value: id,
      label: CLIENT_ENTITY_BY_ID.get(id)?.displayName ?? id,
      count,
    }))
    .sort((left, right) => {
      const lp = priorityOrder.get(left.value) ?? 999;
      const rp = priorityOrder.get(right.value) ?? 999;
      if (lp !== rp) return lp - rp;
      return right.count - left.count || left.label.localeCompare(right.label);
    });

  const chainOptions: ScreenerFacetOption[] = [...chainCounts.entries()]
    .map(([chainId, count]) => ({
      value: chainId,
      label: CHAIN_META[chainId]?.name ?? chainId,
      count,
    }))
    .sort((left, right) => right.count - left.count || left.label.localeCompare(right.label));

  const entityLabels: Record<string, string> = {};
  for (const entity of CLIENT_ENTITIES) {
    if (usedEntityIds.has(entity.id)) entityLabels[entity.id] = entity.displayName;
  }

  cachedPayload = {
    byCoinId,
    entityOptions,
    custodianOptions,
    infraOptions,
    chainOptions,
    entityLabels,
  };
  return cachedPayload;
}
