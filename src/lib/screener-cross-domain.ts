import complianceAsset from "@shared/data/stablecoins/coins.compliance.generated.json";
import {
  CLIENT_ENTITIES,
  CLIENT_ENTITY_BY_ID,
  getClientCoinIdsForEntity,
  getClientEntityLinksForCoin,
  getDirectCustodianCoinIdsForEntity,
  getDirectCustodianLinksForCoin,
} from "@shared/lib/entities/client-registry";
import {
  getLoanCollateralExposuresForCoin,
  hasLoanCollateralExposure,
} from "@shared/lib/loan-collateral-exposure";
import { CLIENT_TRACKED_STABLECOINS } from "@shared/lib/stablecoins/client-registry";
import { CHAIN_META } from "@shared/types/chain-identity";
import type { GeniusAuthorizationStatus, MicaStatus } from "@shared/types/compliance-vocabulary";

export interface ScreenerFacetOption {
  value: string;
  label: string;
  count: number;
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

let cachedIndex: ScreenerCrossDomainIndex | null = null;

export function getScreenerCrossDomainIndex(): ScreenerCrossDomainIndex {
  if (cachedIndex) return cachedIndex;

  const screenableIds = new Set(
    CLIENT_TRACKED_STABLECOINS.filter(
      (coin) => coin.status !== "quarantined" && coin.status !== "delisted",
    ).map((coin) => coin.id),
  );

  const byCoinId = new Map<string, CoinCrossDomainFacts>();
  const chainCounts = new Map<string, number>();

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

    const directCustodianNames = directCustodianIds.map(
      (id) => CLIENT_ENTITY_BY_ID.get(id)?.displayName ?? id,
    );

    const borrowRecords = getLoanCollateralExposuresForCoin(coin.id);
    const borrowProtocolIds = [
      ...new Set(borrowRecords.map((record) => record.protocolEntityId)),
    ].sort();

    const infraSet = new Set<string>(borrowProtocolIds);
    for (const link of links) {
      const entity = CLIENT_ENTITY_BY_ID.get(link.entityId);
      if (entity?.kind === "protocol-network") {
        infraSet.add(entity.id);
      }
    }
    const infraEntityIds = [...infraSet].sort();
    const infraNames = infraEntityIds.map(
      (id) => CLIENT_ENTITY_BY_ID.get(id)?.displayName ?? id,
    );

    const compliance = COMPLIANCE_BY_ID.get(coin.id);

    byCoinId.set(coin.id, {
      directEntityIds,
      directCustodianIds,
      directCustodianNames,
      infraEntityIds,
      infraNames,
      hasBorrowExposure: hasLoanCollateralExposure(coin.id),
      borrowProtocolIds,
      micaStatus: compliance?.micaStatus ?? null,
      geniusStatus: compliance?.geniusStatus ?? null,
    });
  }

  const entityLabelById = new Map(CLIENT_ENTITIES.map((entity) => [entity.id, entity.displayName]));

  const entityOptions: ScreenerFacetOption[] = CLIENT_ENTITIES.filter(
    (entity) => entity.kind !== "protocol-network",
  )
    .map((entity) => {
      const count = getClientCoinIdsForEntity(entity.id).filter((id) => {
        if (!screenableIds.has(id)) return false;
        return byCoinId.get(id)?.directEntityIds.includes(entity.id) ?? false;
      }).length;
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

  const infraCountMap = new Map<string, number>();
  for (const facts of byCoinId.values()) {
    for (const infraId of facts.infraEntityIds) {
      infraCountMap.set(infraId, (infraCountMap.get(infraId) ?? 0) + 1);
    }
  }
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

  cachedIndex = {
    byCoinId,
    entityOptions,
    custodianOptions,
    infraOptions,
    chainOptions,
    entityLabelById,
  };
  return cachedIndex;
}
