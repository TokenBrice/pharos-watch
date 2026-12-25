import complianceAsset from "@shared/data/stablecoins/coins.compliance.generated.json";
import {
  CLIENT_CORPORATE_GROUPS,
  CLIENT_CORPORATE_GROUP_BY_ID,
  CLIENT_ENTITIES,
  CLIENT_ENTITY_BY_ID,
  CLIENT_SHARED_ORACLE_FEEDS,
  getClientCoinIdsForEntity,
  getClientEntityLinksForCoin,
  getDirectCustodianCoinIdsForEntity,
} from "@shared/lib/entities/client-registry";
import {
  getLoanCollateralCoinIdsForProtocol,
  getLoanCollateralExposuresForCoin,
} from "@shared/lib/loan-collateral-exposure";
import { CLIENT_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/client-registry";
import { SITE_ORIGIN } from "@shared/lib/runtime-origins";
import { buildStablecoinUrl } from "@shared/lib/urls";
import type { GeniusAuthorizationStatus, MicaStatus } from "@shared/types/compliance-vocabulary";
import type {
  AliasSurface,
  CanonicalOracleFeedEntry,
  ClientCorporateGroupSummary,
  ClientEntitySummary,
  EntityKind,
  EntityRole,
  EntityShareBasis,
  ExposureLayer,
  RegulatoryPerimeter,
} from "@shared/types/entities";
import type {
  LoanCollateralSummaryRecord,
} from "@shared/types/loan-collateral-exposure";
import {
  ENTITY_KIND_LABELS,
  ENTITY_ROLE_LABELS,
  LOAN_COLLATERAL_CLASS_LABELS,
  LOAN_COLLATERAL_EXPOSURE_KIND_LABELS,
  LOAN_COLLATERAL_MEASUREMENT_BASIS_LABELS,
  REGULATORY_PERIMETER_LABELS,
  SURFACE_TO_GROUP_LABEL,
  formatEntityShareLabel,
} from "./labels";

export {
  ENTITY_KIND_LABELS,
  ENTITY_ROLE_LABELS,
  LOAN_COLLATERAL_CLASS_LABELS,
  LOAN_COLLATERAL_EXPOSURE_KIND_LABELS,
  LOAN_COLLATERAL_MEASUREMENT_BASIS_LABELS,
  REGULATORY_PERIMETER_LABELS,
  formatEntityShareLabel,
};

import {
  MIN_INDEXABLE_ENTITY_ACTIVE_COINS,
  getActiveExposedCoinIdsForEntity,
  getIndexableEntityIds,
  isEntityHubIndexable,
} from "./entity-indexing";

export {
  MIN_INDEXABLE_ENTITY_ACTIVE_COINS,
  getIndexableEntityIds,
  isEntityHubIndexable,
};

interface ComplianceProjectionRecord {
  id: string;
  mica?: { status: MicaStatus };
  genius?: { authorizationStatus: GeniusAuthorizationStatus };
}

const COMPLIANCE_BY_COIN_ID: ReadonlyMap<
  string,
  { micaStatus: MicaStatus | null; geniusStatus: GeniusAuthorizationStatus | null }
> = new Map(
  (complianceAsset as ComplianceProjectionRecord[]).map((entry) => [
    entry.id,
    {
      micaStatus: entry.mica?.status ?? null,
      geniusStatus: entry.genius?.authorizationStatus ?? null,
    },
  ]),
);

export function buildEntityUrl(entityId: string): string {
  return `/entities/${entityId}/`;
}

export interface EntityDirectoryEntry {
  id: string;
  href: string;
  displayName: string;
  legalName: string;
  kind: EntityKind;
  jurisdiction: string;
  regulatoryPerimeter: RegulatoryPerimeter;
  roles: readonly EntityRole[];
  corporateGroupId: string | null;
  corporateGroupName: string | null;
  activeCoinCount: number;
  totalCoinCount: number;
  directCustodianCoinCount: number;
  borrowMarketCoinCount: number;
  sharedOracleFeedCount: number;
  indexable: boolean;
}

export function getEntityDirectoryEntries(): EntityDirectoryEntry[] {
  const feedCountByEntity = new Map<string, number>();
  for (const feed of CLIENT_SHARED_ORACLE_FEEDS) {
    if (!feed.providerEntityId) continue;
    feedCountByEntity.set(feed.providerEntityId, (feedCountByEntity.get(feed.providerEntityId) ?? 0) + 1);
  }

  return CLIENT_ENTITIES.map((entity) => {
    const group = entity.corporateGroupId ? CLIENT_CORPORATE_GROUP_BY_ID.get(entity.corporateGroupId) : undefined;
    const allCoinIds = new Set<string>([
      ...getClientCoinIdsForEntity(entity.id),
      ...getLoanCollateralCoinIdsForProtocol(entity.id),
    ]);
    const activeCoinIds = getActiveExposedCoinIdsForEntity(entity.id);
    const directCustodianCoinCount = getDirectCustodianCoinIdsForEntity(entity.id).length;
    const borrowMarketCoinCount = getLoanCollateralCoinIdsForProtocol(entity.id).length;
    return {
      id: entity.id,
      href: buildEntityUrl(entity.id),
      displayName: entity.displayName,
      legalName: entity.legalName,
      kind: entity.kind,
      jurisdiction: entity.jurisdiction,
      regulatoryPerimeter: entity.regulatoryPerimeter,
      roles: entity.roles,
      corporateGroupId: entity.corporateGroupId ?? null,
      corporateGroupName: group?.name ?? null,
      activeCoinCount: activeCoinIds.length,
      totalCoinCount: allCoinIds.size,
      directCustodianCoinCount,
      borrowMarketCoinCount,
      sharedOracleFeedCount: feedCountByEntity.get(entity.id) ?? 0,
      indexable: activeCoinIds.length >= MIN_INDEXABLE_ENTITY_ACTIVE_COINS,
    };
  }).sort(
    (left, right) =>
      right.activeCoinCount - left.activeCoinCount ||
      right.totalCoinCount - left.totalCoinCount ||
      left.displayName.localeCompare(right.displayName),
  );
}

export interface EntityExposedCoinRow {
  coinId: string;
  symbol: string;
  name: string;
  href: string;
  status: string;
  surfaces: readonly AliasSurface[];
  roles: readonly EntityRole[];
  exposureLayer: ExposureLayer;
  confidence: "verified" | "probable";
  sharePct: number | null;
  shareBasis: EntityShareBasis;
  wholeBookSingleProvider: boolean;
  micaStatus: MicaStatus | null;
  geniusStatus: GeniusAuthorizationStatus | null;
}

export interface EntityRoleExposureGroup {
  surface: AliasSurface;
  label: string;
  rows: EntityExposedCoinRow[];
}

export interface EntitySiblingLink {
  id: string;
  displayName: string;
  legalName: string;
  jurisdiction: string;
  regulatoryPerimeter: RegulatoryPerimeter;
  href: string;
}

export interface EntityBorrowMarketRow {
  coinId: string;
  symbol: string;
  name: string;
  href: string;
  record: LoanCollateralSummaryRecord;
}

export interface EntityHubData {
  entity: ClientEntitySummary;
  corporateGroup: ClientCorporateGroupSummary | null;
  siblingEntities: EntitySiblingLink[];
  activeCoinCount: number;
  totalCoinCount: number;
  directCustodianCoinCount: number;
  /** Target Screener filter URL when at least one screenable coin matches; null when 0 matches. */
  screenerHref: string | null;
  roleGroups: EntityRoleExposureGroup[];
  sharedOracleFeeds: CanonicalOracleFeedEntry[];
  borrowMarketRows: EntityBorrowMarketRow[];
  indexable: boolean;
}

const SURFACE_DISPLAY_ORDER: readonly AliasSurface[] = [
  "custody-provider",
  "mica-issuer",
  "genius-issuer",
  "reserve-obligor",
  "reserve-intermediary",
  "attestor",
  "oracle-provider",
  "bridge-protocol",
  "infrastructure-tag",
];

export function buildEntityHubData(entityId: string): EntityHubData | null {
  const entity = CLIENT_ENTITY_BY_ID.get(entityId);
  if (!entity) return null;

  const corporateGroup = entity.corporateGroupId
    ? CLIENT_CORPORATE_GROUP_BY_ID.get(entity.corporateGroupId) ?? null
    : null;

  const siblingIdSet = new Set<string>([
    ...entity.distinctFromIds,
    ...(corporateGroup?.memberEntityIds ?? []),
  ]);
  siblingIdSet.delete(entity.id);

  const siblingEntities: EntitySiblingLink[] = [...siblingIdSet]
    .map((siblingId) => CLIENT_ENTITY_BY_ID.get(siblingId))
    .filter((sibling): sibling is ClientEntitySummary => Boolean(sibling))
    .sort((left, right) => left.displayName.localeCompare(right.displayName))
    .map((sibling) => ({
      id: sibling.id,
      displayName: sibling.displayName,
      legalName: sibling.legalName,
      jurisdiction: sibling.jurisdiction,
      regulatoryPerimeter: sibling.regulatoryPerimeter,
      href: buildEntityUrl(sibling.id),
    }));

  const coinIds = getClientCoinIdsForEntity(entity.id);
  const bySurface = new Map<AliasSurface, EntityExposedCoinRow[]>();

  for (const coinId of coinIds) {
    const meta = CLIENT_TRACKED_META_BY_ID.get(coinId);
    if (!meta) continue;
    const links = getClientEntityLinksForCoin(coinId).filter((link) => link.entityId === entity.id);
    const compliance = COMPLIANCE_BY_COIN_ID.get(coinId);
    for (const link of links) {
      const row: EntityExposedCoinRow = {
        coinId,
        symbol: meta.symbol,
        name: meta.name,
        href: buildStablecoinUrl(coinId),
        status: meta.status ?? "active",
        surfaces: link.surfaces,
        roles: link.roles,
        exposureLayer: link.exposureLayer,
        confidence: link.confidence,
        sharePct: link.sharePct,
        shareBasis: link.shareBasis,
        wholeBookSingleProvider: link.wholeBookSingleProvider,
        micaStatus: compliance?.micaStatus ?? null,
        geniusStatus: compliance?.geniusStatus ?? null,
      };
      for (const surface of link.surfaces) {
        const list = bySurface.get(surface);
        if (list) list.push(row);
        else bySurface.set(surface, [row]);
      }
    }
  }

  const roleGroups: EntityRoleExposureGroup[] = SURFACE_DISPLAY_ORDER.flatMap((surface) => {
    const rows = bySurface.get(surface);
    if (!rows || rows.length === 0) return [];
    const deduped = new Map<string, EntityExposedCoinRow>();
    for (const row of rows) {
      const key = `${row.coinId}:${row.exposureLayer}`;
      if (!deduped.has(key)) deduped.set(key, row);
    }
    const sorted = [...deduped.values()].sort((left, right) => {
      if (left.status === "active" && right.status !== "active") return -1;
      if (left.status !== "active" && right.status === "active") return 1;
      if (left.sharePct !== null && right.sharePct !== null && left.sharePct !== right.sharePct) {
        return right.sharePct - left.sharePct;
      }
      if (left.sharePct !== null && right.sharePct === null) return -1;
      if (left.sharePct === null && right.sharePct !== null) return 1;
      return left.symbol.localeCompare(right.symbol);
    });
    return [{ surface, label: SURFACE_TO_GROUP_LABEL[surface], rows: sorted }];
  });

  const sharedOracleFeeds = CLIENT_SHARED_ORACLE_FEEDS.filter(
    (feed) => feed.providerEntityId === entity.id,
  ).sort(
    (left, right) =>
      right.activeCoinIds.length - left.activeCoinIds.length || left.feedKey.localeCompare(right.feedKey),
  );

  const borrowCoinIds = getLoanCollateralCoinIdsForProtocol(entity.id);
  const borrowMarketRows: EntityBorrowMarketRow[] = borrowCoinIds.flatMap((coinId) => {
    const meta = CLIENT_TRACKED_META_BY_ID.get(coinId);
    if (!meta) return [];
    return getLoanCollateralExposuresForCoin(coinId)
      .filter((record) => record.protocolEntityId === entity.id)
      .map((record) => ({
        coinId,
        symbol: meta.symbol,
        name: meta.name,
        href: buildStablecoinUrl(coinId),
        record,
      }));
  }).sort((left, right) => left.symbol.localeCompare(right.symbol));

  const activeCoinIds = getActiveExposedCoinIdsForEntity(entity.id);
  const allCoinIds = new Set<string>([...coinIds, ...borrowCoinIds]);
  const directCustodianCoinIds = getDirectCustodianCoinIdsForEntity(entity.id);

  const isScreenable = (coinId: string) => {
    const meta = CLIENT_TRACKED_META_BY_ID.get(coinId);
    return meta !== undefined && meta.status !== "quarantined" && meta.status !== "delisted";
  };

  let screenerHref: string | null = null;
  if (entity.kind === "protocol-network") {
    if ([...allCoinIds].some(isScreenable)) {
      screenerHref = `/screener/?infra=${encodeURIComponent(entity.id)}`;
    }
  } else if (directCustodianCoinIds.some(isScreenable)) {
    screenerHref = `/screener/?custodians=${encodeURIComponent(entity.id)}`;
  } else if (
    coinIds.some(
      (coinId) =>
        isScreenable(coinId) &&
        getClientEntityLinksForCoin(coinId).some(
          (link) => link.entityId === entity.id && link.exposureLayer === "direct",
        ),
    )
  ) {
    screenerHref = `/screener/?entities=${encodeURIComponent(entity.id)}`;
  }

  return {
    entity,
    corporateGroup,
    siblingEntities,
    activeCoinCount: activeCoinIds.length,
    totalCoinCount: allCoinIds.size,
    directCustodianCoinCount: directCustodianCoinIds.length,
    screenerHref,
    roleGroups,
    sharedOracleFeeds,
    borrowMarketRows,
    indexable: activeCoinIds.length >= MIN_INDEXABLE_ENTITY_ACTIVE_COINS,
  };
}

export function getAllCorporateGroupFilterOptions(): readonly { groupId: string; name: string }[] {
  return [...CLIENT_CORPORATE_GROUPS]
    .sort((left, right) => left.name.localeCompare(right.name))
    .map((group) => ({ groupId: group.groupId, name: group.name }));
}

export function buildEntityDirectoryJsonLd(entries: readonly EntityDirectoryEntry[]): Record<string, unknown> {
  const indexableEntries = entries.filter((entry) => entry.indexable);
  return {
    "@context": "https://schema.org",
    "@type": "CollectionPage",
    name: "Stablecoin Entities & Infrastructure Directory",
    url: `${SITE_ORIGIN}/entities/`,
    description:
      "Ring-fenced legal entities, regulated custodians, issuers, attestors, and on-chain infrastructure networks exposed across tracked stablecoins.",
    mainEntity: {
      "@type": "ItemList",
      numberOfItems: indexableEntries.length,
      itemListElement: indexableEntries.slice(0, 100).map((entry, index) => ({
        "@type": "ListItem",
        position: index + 1,
        name: entry.displayName,
        url: `${SITE_ORIGIN}${entry.href}`,
      })),
    },
  };
}

export function buildEntityHubJsonLd(data: EntityHubData): Record<string, unknown> {
  const entityType = data.entity.kind === "protocol-network" ? "SoftwareApplication" : "Organization";
  return {
    "@context": "https://schema.org",
    "@type": "ProfilePage",
    name: `${data.entity.displayName} Stablecoin Exposure`,
    url: `${SITE_ORIGIN}${buildEntityUrl(data.entity.id)}`,
    mainEntity: {
      "@type": entityType,
      name: data.entity.legalName,
      alternateName: data.entity.displayName !== data.entity.legalName ? data.entity.displayName : undefined,
      ...(data.entity.website ? { url: data.entity.website } : {}),
      ...(data.entity.lei ? { leiCode: data.entity.lei } : {}),
    },
  };
}
