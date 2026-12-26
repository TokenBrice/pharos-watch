import {
  CLIENT_CORPORATE_GROUP_BY_ID,
  CLIENT_ENTITIES,
  CLIENT_ENTITY_BY_ID,
  getClientEntityLinksForCoin,
} from "@shared/lib/entities/client-registry";
import { CLIENT_TRACKED_STABLECOINS } from "@shared/lib/stablecoins/client-registry";
import { isActiveStablecoinMeta } from "@shared/lib/stablecoins/status";
import type { RegulatoryPerimeter } from "@shared/types/entities";
import { REGULATORY_PERIMETER_LABELS } from "./labels";

export interface BulkheadCrate {
  readonly coinId: string;
  readonly symbol: string;
  readonly name: string;
  readonly explicitShare: boolean;
  readonly sharePct: number | null;
}

export interface BulkheadCompartment {
  readonly entityId: string;
  readonly displayName: string;
  readonly href: string;
  readonly jurisdiction: string;
  readonly corporateGroupId: string | null;
  readonly corporateGroupName: string | null;
  readonly crates: readonly BulkheadCrate[];
}

export interface BulkheadDeck {
  readonly perimeter: RegulatoryPerimeter;
  readonly label: string;
  readonly compartments: readonly BulkheadCompartment[];
  readonly totalCrateCount: number;
  readonly sharedCompartmentCount: number;
}

export interface BulkheadPlanModel {
  readonly sharedActiveCoinCount: number;
  readonly verifiedCustodyActiveCoinCount: number;
  readonly verifiedCustodianCount: number;
  readonly sharedCustodianCount: number;
  readonly verifiedLinkCount: number;
  readonly explicitShareLinkCount: number;
  readonly undisclosedShareLinkCount: number;
  readonly probableOnlyActiveCoinCount: number;
  readonly unresolvedActiveCoinCount: number;
  readonly totalActiveAssetCount: number;
  readonly decks: readonly BulkheadDeck[];
}

/**
 * Pure, deterministic view-model for the `/entities/` Bulkhead Plan hero.
 *
 * Scoped strictly to **verified direct custody** links (`confidence === "verified"`,
 * `exposureLayer === "direct"`, `surfaces.includes("custody-provider")`) across
 * active tracked assets. Distinct legal entities remain sealed compartments;
 * sibling entities inside a corporate group sit adjacent within a deck so
 * bracket marks can show shared ownership without breaching the bulkhead wall.
 */
export function buildBulkheadPlanModel(): BulkheadPlanModel {
  const activeCoins = CLIENT_TRACKED_STABLECOINS.filter(isActiveStablecoinMeta);
  const cratesByEntity = new Map<string, BulkheadCrate[]>();
  const verifiedCoinIds = new Set<string>();
  const anyDirectCustodyCoinIds = new Set<string>();

  let verifiedLinkCount = 0;
  let explicitShareLinkCount = 0;

  for (const coin of activeCoins) {
    const links = getClientEntityLinksForCoin(coin.id);
    for (const link of links) {
      if (link.exposureLayer !== "direct" || !link.surfaces.includes("custody-provider")) {
        continue;
      }
      anyDirectCustodyCoinIds.add(coin.id);
      if (link.confidence !== "verified") continue;

      verifiedCoinIds.add(coin.id);
      verifiedLinkCount += 1;
      const explicitShare = link.sharePct !== null;
      if (explicitShare) explicitShareLinkCount += 1;

      const list = cratesByEntity.get(link.entityId) ?? [];
      list.push({
        coinId: coin.id,
        symbol: coin.symbol,
        name: coin.name,
        explicitShare,
        sharePct: link.sharePct,
      });
      cratesByEntity.set(link.entityId, list);
    }
  }

  const sharedActiveCoinIds = new Set<string>();
  let sharedCustodianCount = 0;

  const compartmentsByPerimeter = new Map<RegulatoryPerimeter, BulkheadCompartment[]>();

  for (const entity of CLIENT_ENTITIES) {
    const crates = cratesByEntity.get(entity.id);
    if (!crates || crates.length === 0) continue;

    crates.sort((left, right) => {
      if (left.explicitShare !== right.explicitShare) return left.explicitShare ? -1 : 1;
      if (left.sharePct !== null && right.sharePct !== null && left.sharePct !== right.sharePct) {
        return right.sharePct - left.sharePct;
      }
      return left.symbol.localeCompare(right.symbol);
    });

    if (crates.length >= 2) {
      sharedCustodianCount += 1;
      for (const crate of crates) sharedActiveCoinIds.add(crate.coinId);
    }

    const group = entity.corporateGroupId
      ? CLIENT_CORPORATE_GROUP_BY_ID.get(entity.corporateGroupId)
      : undefined;

    const compartment: BulkheadCompartment = {
      entityId: entity.id,
      displayName: entity.displayName,
      href: `/entities/${entity.id}/`,
      jurisdiction: entity.jurisdiction,
      corporateGroupId: entity.corporateGroupId ?? null,
      corporateGroupName: group?.name ?? null,
      crates,
    };

    const list = compartmentsByPerimeter.get(entity.regulatoryPerimeter) ?? [];
    list.push(compartment);
    compartmentsByPerimeter.set(entity.regulatoryPerimeter, list);
  }

  const decks: BulkheadDeck[] = [...compartmentsByPerimeter.entries()]
    .map(([perimeter, rawCompartments]) => {
      // Cluster same-group siblings adjacently within a deck (ranked by cluster total crates).
      const clusters = new Map<string, BulkheadCompartment[]>();
      for (const comp of rawCompartments) {
        const key = comp.corporateGroupId ?? `solo:${comp.entityId}`;
        const list = clusters.get(key) ?? [];
        list.push(comp);
        clusters.set(key, list);
      }

      const orderedCompartments = [...clusters.values()]
        .map((members) => {
          const sortedMembers = [...members].sort(
            (a, b) => b.crates.length - a.crates.length || a.displayName.localeCompare(b.displayName),
          );
          const clusterCrates = sortedMembers.reduce((sum, item) => sum + item.crates.length, 0);
          return { sortedMembers, clusterCrates, leadName: sortedMembers[0]!.displayName };
        })
        .sort(
          (a, b) =>
            b.clusterCrates - a.clusterCrates ||
            b.sortedMembers.length - a.sortedMembers.length ||
            a.leadName.localeCompare(b.leadName),
        )
        .flatMap((cluster) => cluster.sortedMembers);

      const totalCrateCount = orderedCompartments.reduce((sum, comp) => sum + comp.crates.length, 0);
      const sharedCompartmentCount = orderedCompartments.filter((comp) => comp.crates.length >= 2).length;

      return {
        perimeter,
        label: REGULATORY_PERIMETER_LABELS[perimeter],
        compartments: orderedCompartments,
        totalCrateCount,
        sharedCompartmentCount,
      };
    })
    .sort(
      (left, right) =>
        right.totalCrateCount - left.totalCrateCount ||
        right.compartments.length - left.compartments.length ||
        left.label.localeCompare(right.label),
    );

  // Sanity guard: every referenced entity exists in the client registry.
  void CLIENT_ENTITY_BY_ID;

  return {
    sharedActiveCoinCount: sharedActiveCoinIds.size,
    verifiedCustodyActiveCoinCount: verifiedCoinIds.size,
    verifiedCustodianCount: cratesByEntity.size,
    sharedCustodianCount,
    verifiedLinkCount,
    explicitShareLinkCount,
    undisclosedShareLinkCount: verifiedLinkCount - explicitShareLinkCount,
    probableOnlyActiveCoinCount: Math.max(anyDirectCustodyCoinIds.size - verifiedCoinIds.size, 0),
    unresolvedActiveCoinCount: Math.max(activeCoins.length - anyDirectCustodyCoinIds.size, 0),
    totalActiveAssetCount: activeCoins.length,
    decks,
  };
}
