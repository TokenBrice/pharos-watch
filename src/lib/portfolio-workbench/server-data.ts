import complianceAsset from "@shared/data/stablecoins/coins.compliance.generated.json";
import {
  CLIENT_CORPORATE_GROUPS,
  CLIENT_ENTITIES,
  CLIENT_ENTITY_BY_ID,
  CLIENT_SHARED_ORACLE_FEEDS,
  getClientEntityLinksForCoin,
  getDirectCustodianLinksForCoin,
} from "@shared/lib/entities/client-registry";
import {
  LOAN_COLLATERAL_DISCLAIMER,
  getAllLoanCollateralExposedCoinIds,
  getLoanCollateralExposuresForCoin,
} from "@shared/lib/loan-collateral-exposure";
import { CLIENT_ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/client-registry";
import type { GeniusAuthorizationStatus, MicaStatus } from "@shared/types/compliance-vocabulary";
import type {
  CompactComplianceTuple,
  CompactDirectCustodyLink,
  CompactEntityTuple,
  CompactLoanCollateralTuple,
  CompactOracleFeedTuple,
  PortfolioWorkbenchStaticData,
} from "./static-data";

interface ComplianceEntry {
  id: string;
  mica?: { status: MicaStatus };
  genius?: { authorizationStatus: GeniusAuthorizationStatus };
}

let cachedData: PortfolioWorkbenchStaticData | null = null;

/**
 * Server-side compact projection for `/portfolio/` v2 workbench.
 * Keeps full entity, loan-collateral, and compliance JSON registries out of client JS chunks.
 */
export function buildPortfolioWorkbenchStaticData(): PortfolioWorkbenchStaticData {
  if (cachedData) return cachedData;

  const activeIds = new Set(CLIENT_ACTIVE_STABLECOINS.map((coin) => coin.id));
  const usedEntityIds = new Set<string>();

  const complianceByCoinId: Record<string, CompactComplianceTuple> = {};
  for (const entry of complianceAsset as ComplianceEntry[]) {
    if (!activeIds.has(entry.id)) continue;
    const mica = entry.mica?.status ?? null;
    const genius = entry.genius?.authorizationStatus ?? null;
    if (mica || genius) complianceByCoinId[entry.id] = [mica, genius];
  }

  const directCustodyByCoinId: Record<string, CompactDirectCustodyLink[]> = {};
  const infraByCoinId: Record<string, string[]> = {};

  for (const coinId of activeIds) {
    const directCust = getDirectCustodianLinksForCoin(coinId).map<CompactDirectCustodyLink>(
      (link) => [link.entityId, link.sharePct, link.wholeBookSingleProvider ? 1 : 0],
    );
    if (directCust.length > 0) {
      directCustodyByCoinId[coinId] = directCust;
      for (const [entityId] of directCust) usedEntityIds.add(entityId);
    }

    const infraSet = new Set<string>();
    for (const link of getClientEntityLinksForCoin(coinId)) {
      const entity = CLIENT_ENTITY_BY_ID.get(link.entityId);
      if (!entity || entity.kind !== "protocol-network") continue;
      if (
        link.surfaces.includes("bridge-protocol") ||
        link.surfaces.includes("oracle-provider") ||
        link.surfaces.includes("infrastructure-tag")
      ) {
        infraSet.add(entity.id);
        usedEntityIds.add(entity.id);
      }
    }
    if (infraSet.size > 0) {
      infraByCoinId[coinId] = [...infraSet].sort();
    }
  }

  const loanCollateralByCoinId: Record<string, CompactLoanCollateralTuple[]> = {};
  for (const coinId of getAllLoanCollateralExposedCoinIds()) {
    if (!activeIds.has(coinId)) continue;
    const records = getLoanCollateralExposuresForCoin(coinId);
    if (records.length === 0) continue;
    loanCollateralByCoinId[coinId] = records.map((rec) => {
      usedEntityIds.add(rec.protocolEntityId);
      return [
        rec.protocolEntityId,
        rec.exposureKind,
        rec.chain,
        rec.measurementBasis,
        rec.asOf,
        rec.collateralClasses,
      ];
    });
  }

  const entitiesById: Record<string, CompactEntityTuple> = {};
  const usedGroupIds = new Set<string>();
  for (const entity of CLIENT_ENTITIES) {
    if (!usedEntityIds.has(entity.id)) continue;
    entitiesById[entity.id] = [
      entity.displayName,
      entity.legalName,
      entity.kind,
      entity.jurisdiction,
      entity.regulatoryPerimeter,
      entity.corporateGroupId ?? null,
      entity.roles,
    ];
    if (entity.corporateGroupId) usedGroupIds.add(entity.corporateGroupId);
  }

  const groupsById: Record<string, readonly [string, string]> = {};
  for (const group of CLIENT_CORPORATE_GROUPS) {
    if (!usedGroupIds.has(group.groupId)) continue;
    groupsById[group.groupId] = [group.name, group.ringFencingNote];
  }

  const sharedOracleFeeds: CompactOracleFeedTuple[] = CLIENT_SHARED_ORACLE_FEEDS.flatMap((feed) => {
    const activeFeedCoins = feed.coinIds.filter((id) => activeIds.has(id));
    if (activeFeedCoins.length === 0) return [];
    return [[feed.feedKey, feed.chain, feed.address, activeFeedCoins] as CompactOracleFeedTuple];
  });

  cachedData = {
    complianceByCoinId,
    entitiesById,
    groupsById,
    directCustodyByCoinId,
    infraByCoinId,
    sharedOracleFeeds,
    loanCollateralByCoinId,
    loanCollateralDisclaimer: LOAN_COLLATERAL_DISCLAIMER,
  };
  return cachedData;
}
