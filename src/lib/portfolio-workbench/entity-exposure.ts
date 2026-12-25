import type { DependencyGraphResponse } from "@shared/types/dependency-graph";
import type { EntityKind, EntityRole, RegulatoryPerimeter } from "@shared/types/entities";
import type { PortfolioHolding } from "@/lib/portfolio-codec";
import type { PortfolioWorkbenchStaticData } from "./static-data";

export interface EntityHoldingContribution {
  coinId: string;
  holdingUsd: number;
  sharePct: number | null;
  wholeBookSingleProvider: boolean;
  /** Exact attributed USD only when sharePct is measured; null when unmeasured (ADR-28). */
  knownAttributedUsd: number | null;
}

export interface PortfolioLegalEntityRow {
  entityId: string;
  displayName: string;
  legalName: string;
  kind: EntityKind;
  jurisdiction: string;
  regulatoryPerimeter: RegulatoryPerimeter;
  corporateGroupId: string | null;
  corporateGroupName: string | null;
  roles: readonly EntityRole[];
  knownShareUsd: number;
  wholeBookSingleProviderUsd: number;
  unmeasuredShareUsd: number;
  coinIds: string[];
  contributions: EntityHoldingContribution[];
}

export interface CorporateGroupMember {
  id: string;
  displayName: string;
}

export interface PortfolioCorporateGroupRow {
  groupId: string;
  name: string;
  ringFencingNote: string;
  members: CorporateGroupMember[];
  knownShareUsd: number;
  wholeBookSingleProviderUsd: number;
  unmeasuredShareUsd: number;
  coinIds: string[];
}

export interface PortfolioSharedOracleFeedRow {
  feed: {
    feedKey: string;
    chain: string;
    address: string;
    coinIds: readonly string[];
  };
  heldCoinIds: string[];
  heldUsd: number;
  sharedAcrossHoldings: boolean;
}

export interface PortfolioInfraRailRow {
  entityId: string;
  displayName: string;
  roles: readonly EntityRole[];
  heldCoinIds: string[];
  heldUsd: number;
  sharedAcrossHoldings: boolean;
}

export interface PortfolioCommonModeGroupRow {
  id: string;
  kind: string;
  key: string;
  heldCoinIds: string[];
  heldUsd: number;
}

export interface PortfolioEntityConcentrationSummary {
  totalUsd: number;
  custodyResolvedUsd: number;
  unavailableUsd: number;
  unavailableCoinIds: string[];
  legalEntities: PortfolioLegalEntityRow[];
  corporateGroups: PortfolioCorporateGroupRow[];
  sharedOracleFeeds: PortfolioSharedOracleFeedRow[];
  infraRails: PortfolioInfraRailRow[];
  liveCommonModeGroups: PortfolioCommonModeGroupRow[];
}

/**
 * Computes ring-fenced direct legal-entity custody concentration, optional
 * corporate-group informational rollups, shared oracle feeds, bridge/infra rails,
 * and live common-mode groups from `/api/dependency-graph/v1`.
 *
 * ADR-28: NEVER invents 1/N shares when `sharePct === null`.
 * Ring-fencing: Legal-entity view uses strictly `exposureLayer === "direct"`.
 */
export function computePortfolioEntityConcentration(
  holdings: readonly PortfolioHolding[],
  staticData: Pick<
    PortfolioWorkbenchStaticData,
    "entitiesById" | "groupsById" | "directCustodyByCoinId" | "infraByCoinId" | "sharedOracleFeeds"
  >,
  dependencyGraph?: DependencyGraphResponse | null,
): PortfolioEntityConcentrationSummary | null {
  const positive = holdings.filter((h) => h.amount > 0);
  const totalUsd = positive.reduce((sum, h) => sum + h.amount, 0);
  if (totalUsd <= 0) return null;

  const holdingAmountById = new Map(positive.map((h) => [h.coinId, h.amount]));
  const legalMap = new Map<
    string,
    {
      knownShareUsd: number;
      wholeBookSingleProviderUsd: number;
      unmeasuredShareUsd: number;
      coinIds: Set<string>;
      contributions: EntityHoldingContribution[];
    }
  >();

  let custodyResolvedUsd = 0;
  let unavailableUsd = 0;
  const unavailableCoinIds: string[] = [];

  for (const holding of positive) {
    const directLinks = staticData.directCustodyByCoinId[holding.coinId] ?? [];
    if (directLinks.length === 0) {
      unavailableUsd += holding.amount;
      unavailableCoinIds.push(holding.coinId);
      continue;
    }
    custodyResolvedUsd += holding.amount;
    for (const [entityId, sharePct, wholeBookFlag] of directLinks) {
      const wholeBookSingleProvider = wholeBookFlag === 1;
      let bucket = legalMap.get(entityId);
      if (!bucket) {
        bucket = {
          knownShareUsd: 0,
          wholeBookSingleProviderUsd: 0,
          unmeasuredShareUsd: 0,
          coinIds: new Set(),
          contributions: [],
        };
        legalMap.set(entityId, bucket);
      }
      bucket.coinIds.add(holding.coinId);
      const knownAttributedUsd = sharePct !== null ? (holding.amount * sharePct) / 100 : null;
      if (knownAttributedUsd !== null) {
        bucket.knownShareUsd += knownAttributedUsd;
      } else if (wholeBookSingleProvider) {
        bucket.wholeBookSingleProviderUsd += holding.amount;
      } else {
        bucket.unmeasuredShareUsd += holding.amount;
      }
      bucket.contributions.push({
        coinId: holding.coinId,
        holdingUsd: holding.amount,
        sharePct,
        wholeBookSingleProvider,
        knownAttributedUsd,
      });
    }
  }

  const legalEntities: PortfolioLegalEntityRow[] = [...legalMap.entries()]
    .flatMap(([entityId, bucket]): PortfolioLegalEntityRow[] => {
      const tuple = staticData.entitiesById[entityId];
      if (!tuple) return [];
      const [displayName, legalName, kind, jurisdiction, regulatoryPerimeter, corporateGroupId, roles] = tuple;
      const group = corporateGroupId ? staticData.groupsById[corporateGroupId] : undefined;
      return [
        {
          entityId,
          displayName,
          legalName,
          kind,
          jurisdiction,
          regulatoryPerimeter,
          corporateGroupId,
          corporateGroupName: group?.[0] ?? null,
          roles,
          knownShareUsd: bucket.knownShareUsd,
          wholeBookSingleProviderUsd: bucket.wholeBookSingleProviderUsd,
          unmeasuredShareUsd: bucket.unmeasuredShareUsd,
          coinIds: [...bucket.coinIds].sort(),
          contributions: bucket.contributions.sort((a, b) => b.holdingUsd - a.holdingUsd),
        },
      ];
    })
    .sort((left, right) => {
      const leftTotal = left.knownShareUsd + left.wholeBookSingleProviderUsd + left.unmeasuredShareUsd;
      const rightTotal = right.knownShareUsd + right.wholeBookSingleProviderUsd + right.unmeasuredShareUsd;
      return rightTotal - leftTotal || right.coinIds.length - left.coinIds.length || left.displayName.localeCompare(right.displayName);
    });

  const groupAcc = new Map<
    string,
    {
      members: Map<string, CorporateGroupMember>;
      knownShareUsd: number;
      wholeBookCoins: Map<string, number>;
      unmeasuredCoins: Map<string, number>;
      coinIds: Set<string>;
    }
  >();

  for (const row of legalEntities) {
    if (!row.corporateGroupId) continue;
    let bucket = groupAcc.get(row.corporateGroupId);
    if (!bucket) {
      bucket = {
        members: new Map(),
        knownShareUsd: 0,
        wholeBookCoins: new Map(),
        unmeasuredCoins: new Map(),
        coinIds: new Set(),
      };
      groupAcc.set(row.corporateGroupId, bucket);
    }
    bucket.members.set(row.entityId, { id: row.entityId, displayName: row.displayName });
    // Measured shares are additive across sibling entities; undisclosed holding
    // books are deduplicated per unique coin so multi-vault groups (e.g. Brink's
    // HK + Singapore on XAUm) never double-count the same holding book.
    bucket.knownShareUsd += row.knownShareUsd;
    for (const contribution of row.contributions) {
      bucket.coinIds.add(contribution.coinId);
      if (contribution.knownAttributedUsd !== null) continue;
      if (contribution.wholeBookSingleProvider) {
        bucket.wholeBookCoins.set(contribution.coinId, contribution.holdingUsd);
      } else {
        bucket.unmeasuredCoins.set(contribution.coinId, contribution.holdingUsd);
      }
    }
  }

  const corporateGroups: PortfolioCorporateGroupRow[] = [...groupAcc.entries()]
    .flatMap(([groupId, bucket]): PortfolioCorporateGroupRow[] => {
      const group = staticData.groupsById[groupId];
      if (!group) return [];
      const wholeBookSingleProviderUsd = [...bucket.wholeBookCoins.values()].reduce((sum, v) => sum + v, 0);
      const unmeasuredShareUsd = [...bucket.unmeasuredCoins.values()].reduce((sum, v) => sum + v, 0);
      return [
        {
          groupId,
          name: group[0],
          ringFencingNote: group[1],
          members: [...bucket.members.values()].sort(
            (left, right) =>
              left.displayName.localeCompare(right.displayName) || left.id.localeCompare(right.id),
          ),
          knownShareUsd: bucket.knownShareUsd,
          wholeBookSingleProviderUsd,
          unmeasuredShareUsd,
          coinIds: [...bucket.coinIds].sort(),
        },
      ];
    })
    .sort((left, right) => {
      const leftTotal = left.knownShareUsd + left.wholeBookSingleProviderUsd + left.unmeasuredShareUsd;
      const rightTotal = right.knownShareUsd + right.wholeBookSingleProviderUsd + right.unmeasuredShareUsd;
      return rightTotal - leftTotal || left.name.localeCompare(right.name);
    });

  const sharedOracleFeeds: PortfolioSharedOracleFeedRow[] = staticData.sharedOracleFeeds
    .flatMap(([feedKey, chain, address, coinIds]) => {
      const heldCoinIds = coinIds.filter((coinId) => holdingAmountById.has(coinId));
      if (heldCoinIds.length === 0) return [];
      const heldUsd = heldCoinIds.reduce((sum, id) => sum + (holdingAmountById.get(id) ?? 0), 0);
      return [
        {
          feed: { feedKey, chain, address, coinIds },
          heldCoinIds: heldCoinIds.sort(),
          heldUsd,
          sharedAcrossHoldings: heldCoinIds.length >= 2,
        },
      ];
    })
    .sort(
      (left, right) =>
        Number(right.sharedAcrossHoldings) - Number(left.sharedAcrossHoldings) ||
        right.heldUsd - left.heldUsd ||
        right.heldCoinIds.length - left.heldCoinIds.length,
    );

  const infraAcc = new Map<string, Set<string>>();
  for (const holding of positive) {
    for (const entityId of staticData.infraByCoinId[holding.coinId] ?? []) {
      const set = infraAcc.get(entityId) ?? new Set<string>();
      set.add(holding.coinId);
      infraAcc.set(entityId, set);
    }
  }

  const infraRails: PortfolioInfraRailRow[] = [...infraAcc.entries()]
    .flatMap(([entityId, coinSet]): PortfolioInfraRailRow[] => {
      const tuple = staticData.entitiesById[entityId];
      if (!tuple) return [];
      const heldCoinIds = [...coinSet].sort();
      const heldUsd = heldCoinIds.reduce((sum, id) => sum + (holdingAmountById.get(id) ?? 0), 0);
      return [
        {
          entityId,
          displayName: tuple[0],
          roles: tuple[6],
          heldCoinIds,
          heldUsd,
          sharedAcrossHoldings: heldCoinIds.length >= 2,
        },
      ];
    })
    .sort(
      (left, right) =>
        Number(right.sharedAcrossHoldings) - Number(left.sharedAcrossHoldings) ||
        right.heldUsd - left.heldUsd ||
        left.displayName.localeCompare(right.displayName),
    );

  const liveCommonModeGroups: PortfolioCommonModeGroupRow[] = (
    dependencyGraph?.commonModeGroups ?? []
  )
    .flatMap((group) => {
      const heldCoinIds = group.memberAssetIds.filter((id) => holdingAmountById.has(id));
      if (heldCoinIds.length === 0) return [];
      const heldUsd = heldCoinIds.reduce((sum, id) => sum + (holdingAmountById.get(id) ?? 0), 0);
      return [
        {
          id: group.id,
          kind: group.kind,
          key: group.key,
          heldCoinIds: heldCoinIds.sort(),
          heldUsd,
        },
      ];
    })
    .sort(
      (left, right) =>
        right.heldCoinIds.length - left.heldCoinIds.length || right.heldUsd - left.heldUsd,
    );

  return {
    totalUsd,
    custodyResolvedUsd,
    unavailableUsd,
    unavailableCoinIds,
    legalEntities,
    corporateGroups,
    sharedOracleFeeds,
    infraRails,
    liveCommonModeGroups,
  };
}
