import {
  CLIENT_CORPORATE_GROUP_BY_ID,
  CLIENT_ENTITY_BY_ID,
  CLIENT_SHARED_ORACLE_FEEDS,
  getClientEntityLinksForCoin,
  getDirectCustodianLinksForCoin,
} from "@shared/lib/entities/client-registry";
import type { DependencyGraphResponse } from "@shared/types/dependency-graph";
import type {
  CanonicalOracleFeedEntry,
  EntityKind,
  EntityRole,
  RegulatoryPerimeter,
} from "@shared/types/entities";
import type { PortfolioHolding } from "@/lib/portfolio-codec";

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
  /** Sum of holdingUsd * sharePct / 100 across coins with measured sharePct. */
  knownShareUsd: number;
  /** Sum of full holdingUsd where single-named-provider wholeBookSingleProvider holds with null sharePct. */
  wholeBookSingleProviderUsd: number;
  /** Sum of full holdingUsd where sharePct is null and multi-provider (NEVER split 1/N). */
  unmeasuredShareUsd: number;
  /** Distinct positive holdings exposed to this legal entity. */
  coinIds: string[];
  contributions: EntityHoldingContribution[];
}

export interface PortfolioCorporateGroupRow {
  groupId: string;
  name: string;
  ringFencingNote: string;
  memberEntityIds: string[];
  memberDisplayNames: string[];
  knownShareUsd: number;
  wholeBookSingleProviderUsd: number;
  unmeasuredShareUsd: number;
  /** Distinct held coins touching any legal entity in this group. */
  coinIds: string[];
}

export interface PortfolioSharedOracleFeedRow {
  feed: CanonicalOracleFeedEntry;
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
  /** Held USD in coins with at least one resolved direct custody entity. */
  custodyResolvedUsd: number;
  /** Held USD in coins with zero resolved direct custody entities (undisclosed / on-chain / missing). */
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
    // Strictly direct custody layer (`exposureLayer === "direct"` on `custody-provider`).
    const directLinks = getDirectCustodianLinksForCoin(holding.coinId);
    if (directLinks.length === 0) {
      unavailableUsd += holding.amount;
      unavailableCoinIds.push(holding.coinId);
      continue;
    }
    custodyResolvedUsd += holding.amount;
    for (const link of directLinks) {
      let bucket = legalMap.get(link.entityId);
      if (!bucket) {
        bucket = {
          knownShareUsd: 0,
          wholeBookSingleProviderUsd: 0,
          unmeasuredShareUsd: 0,
          coinIds: new Set(),
          contributions: [],
        };
        legalMap.set(link.entityId, bucket);
      }
      bucket.coinIds.add(holding.coinId);
      const knownAttributedUsd =
        link.sharePct !== null ? (holding.amount * link.sharePct) / 100 : null;
      if (knownAttributedUsd !== null) {
        bucket.knownShareUsd += knownAttributedUsd;
      } else if (link.wholeBookSingleProvider) {
        bucket.wholeBookSingleProviderUsd += holding.amount;
      } else {
        bucket.unmeasuredShareUsd += holding.amount;
      }
      bucket.contributions.push({
        coinId: holding.coinId,
        holdingUsd: holding.amount,
        sharePct: link.sharePct,
        wholeBookSingleProvider: link.wholeBookSingleProvider,
        knownAttributedUsd,
      });
    }
  }

  const legalEntities: PortfolioLegalEntityRow[] = [...legalMap.entries()]
    .flatMap(([entityId, bucket]): PortfolioLegalEntityRow[] => {
      const entity = CLIENT_ENTITY_BY_ID.get(entityId);
      if (!entity) return [];
      const group = entity.corporateGroupId
        ? CLIENT_CORPORATE_GROUP_BY_ID.get(entity.corporateGroupId)
        : undefined;
      return [
        {
          entityId,
          displayName: entity.displayName,
          legalName: entity.legalName,
          kind: entity.kind,
          jurisdiction: entity.jurisdiction,
          regulatoryPerimeter: entity.regulatoryPerimeter,
          corporateGroupId: entity.corporateGroupId ?? null,
          corporateGroupName: group?.name ?? null,
          roles: entity.roles,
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

  // Informational corporate group rollup (strictly UI-only; never merged in scoring)
  const groupAcc = new Map<
    string,
    {
      memberEntityIds: Set<string>;
      memberDisplayNames: Set<string>;
      knownShareUsd: number;
      wholeBookSingleProviderUsd: number;
      unmeasuredShareUsd: number;
      coinIds: Set<string>;
    }
  >();

  for (const row of legalEntities) {
    if (!row.corporateGroupId) continue;
    let bucket = groupAcc.get(row.corporateGroupId);
    if (!bucket) {
      bucket = {
        memberEntityIds: new Set(),
        memberDisplayNames: new Set(),
        knownShareUsd: 0,
        wholeBookSingleProviderUsd: 0,
        unmeasuredShareUsd: 0,
        coinIds: new Set(),
      };
      groupAcc.set(row.corporateGroupId, bucket);
    }
    bucket.memberEntityIds.add(row.entityId);
    bucket.memberDisplayNames.add(row.displayName);
    bucket.knownShareUsd += row.knownShareUsd;
    bucket.wholeBookSingleProviderUsd += row.wholeBookSingleProviderUsd;
    bucket.unmeasuredShareUsd += row.unmeasuredShareUsd;
    for (const coinId of row.coinIds) bucket.coinIds.add(coinId);
  }

  const corporateGroups: PortfolioCorporateGroupRow[] = [...groupAcc.entries()]
    .flatMap(([groupId, bucket]): PortfolioCorporateGroupRow[] => {
      const group = CLIENT_CORPORATE_GROUP_BY_ID.get(groupId);
      if (!group) return [];
      return [
        {
          groupId,
          name: group.name,
          ringFencingNote: group.ringFencingNote,
          memberEntityIds: [...bucket.memberEntityIds].sort(),
          memberDisplayNames: [...bucket.memberDisplayNames].sort(),
          knownShareUsd: bucket.knownShareUsd,
          wholeBookSingleProviderUsd: bucket.wholeBookSingleProviderUsd,
          unmeasuredShareUsd: bucket.unmeasuredShareUsd,
          coinIds: [...bucket.coinIds].sort(),
        },
      ];
    })
    .sort((left, right) => {
      const leftTotal = left.knownShareUsd + left.wholeBookSingleProviderUsd + left.unmeasuredShareUsd;
      const rightTotal = right.knownShareUsd + right.wholeBookSingleProviderUsd + right.unmeasuredShareUsd;
      return rightTotal - leftTotal || left.name.localeCompare(right.name);
    });

  // Shared oracle feeds touching held coins
  const sharedOracleFeeds: PortfolioSharedOracleFeedRow[] = CLIENT_SHARED_ORACLE_FEEDS.flatMap((feed) => {
    const heldCoinIds = feed.coinIds.filter((coinId) => holdingAmountById.has(coinId));
    if (heldCoinIds.length === 0) return [];
    const heldUsd = heldCoinIds.reduce((sum, id) => sum + (holdingAmountById.get(id) ?? 0), 0);
    return [
      {
        feed,
        heldCoinIds: heldCoinIds.sort(),
        heldUsd,
        sharedAcrossHoldings: heldCoinIds.length >= 2,
      },
    ];
  }).sort(
    (left, right) =>
      Number(right.sharedAcrossHoldings) - Number(left.sharedAcrossHoldings) ||
      right.heldUsd - left.heldUsd ||
      right.heldCoinIds.length - left.heldCoinIds.length,
  );

  // Bridge & protocol infrastructure rails across held coins
  const infraAcc = new Map<string, Set<string>>();
  for (const holding of positive) {
    for (const link of getClientEntityLinksForCoin(holding.coinId)) {
      const entity = CLIENT_ENTITY_BY_ID.get(link.entityId);
      if (!entity || entity.kind !== "protocol-network") continue;
      if (
        !link.surfaces.includes("bridge-protocol") &&
        !link.surfaces.includes("oracle-provider") &&
        !link.surfaces.includes("infrastructure-tag")
      ) {
        continue;
      }
      const set = infraAcc.get(entity.id) ?? new Set<string>();
      set.add(holding.coinId);
      infraAcc.set(entity.id, set);
    }
  }

  const infraRails: PortfolioInfraRailRow[] = [...infraAcc.entries()]
    .flatMap(([entityId, coinSet]): PortfolioInfraRailRow[] => {
      const entity = CLIENT_ENTITY_BY_ID.get(entityId);
      if (!entity) return [];
      const heldCoinIds = [...coinSet].sort();
      const heldUsd = heldCoinIds.reduce((sum, id) => sum + (holdingAmountById.get(id) ?? 0), 0);
      return [
        {
          entityId,
          displayName: entity.displayName,
          roles: entity.roles,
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

  // Live common-mode groups from /api/dependency-graph/v1 affecting >=2 held coins (or >=1)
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
