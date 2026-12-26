import aliasesFile from "@shared/data/entities/aliases.json";
import entitiesFile from "@shared/data/entities/entities.json";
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
  getIndirectCoinIdsForEntity,
} from "@shared/lib/entities/client-registry";
import {
  getLoanCollateralCoinIdsForProtocol,
  getLoanCollateralExposuresForCoin,
} from "@shared/lib/loan-collateral-exposure";
import { isTokenizedFundListingClass } from "@shared/lib/stablecoins/listing-class";
import { CLIENT_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/client-registry";
import { SITE_ORIGIN } from "@shared/lib/runtime-origins";
import { buildStablecoinUrl } from "@shared/lib/urls";
import type { GeniusAuthorizationStatus, MicaStatus } from "@shared/types/compliance-vocabulary";
import type {
  AliasConfidence,
  AliasSurface,
  CanonicalOracleFeedEntry,
  ClientCorporateGroupSummary,
  ClientEntitySummary,
  EntityAliasBinding,
  CanonicalEntity,
  EntityKind,
  EntityRole,
  EntityShareBasis,
  ExposureLayer,
  RegulatoryPerimeter,
} from "@shared/types/entities";
import type { LoanCollateralSummaryRecord } from "@shared/types/loan-collateral-exposure";
import { buildBulkheadPlanModel, type BulkheadPlanModel } from "./bulkhead-model";
import {
  MIN_INDEXABLE_ENTITY_ACTIVE_COINS,
  getActiveBorrowMarketCoinIdsForEntity,
  getActiveDirectCoinIdsForEntity,
  getActiveDirectCustodianCoinIdsForEntity,
  getActiveExposedCoinIdsForEntity,
  isEntityHubIndexable,
} from "./entity-indexing";
import {
  ENTITY_KIND_LABELS,
  ENTITY_ROLE_LABELS,
  EXPOSURE_LAYER_LABELS,
  LOAN_COLLATERAL_CLASS_LABELS,
  LOAN_COLLATERAL_EXPOSURE_KIND_LABELS,
  LOAN_COLLATERAL_MEASUREMENT_BASIS_LABELS,
  REGULATORY_PERIMETER_LABELS,
  SURFACE_SHORT_LABELS,
  SURFACE_TO_GROUP_LABEL,
  formatJurisdictionLabel,
  formatJurisdictionName,
} from "./labels";

export {
  ENTITY_KIND_LABELS,
  ENTITY_ROLE_LABELS,
  EXPOSURE_LAYER_LABELS,
  LOAN_COLLATERAL_CLASS_LABELS,
  LOAN_COLLATERAL_EXPOSURE_KIND_LABELS,
  LOAN_COLLATERAL_MEASUREMENT_BASIS_LABELS,
  REGULATORY_PERIMETER_LABELS,
  SURFACE_SHORT_LABELS,
  SURFACE_TO_GROUP_LABEL,
  formatJurisdictionLabel,
  formatJurisdictionName,
  isEntityHubIndexable,
};

export type { BulkheadPlanModel };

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

const GENIUS_SIGNAL_STATUSES = new Set<GeniusAuthorizationStatus>([
  "ppsi-approved",
  "state-qualified",
  "official-application-pending",
  "issuer-announced-intent",
]);

const REGISTERED_ALIASES_BY_ENTITY_ID: ReadonlyMap<string, readonly string[]> = (() => {
  const map = new Map<string, readonly string[]>();
  const entities = (entitiesFile as { entities?: readonly CanonicalEntity[] }).entities ?? [];
  for (const entity of entities) {
    if (entity.registeredNameAliases?.length) {
      map.set(entity.id, entity.registeredNameAliases);
    }
  }
  return map;
})();

const ALIAS_RAW_TERMS_BY_ENTITY_ID: ReadonlyMap<string, readonly string[]> = (() => {
  const map = new Map<string, Set<string>>();
  const bindings = (aliasesFile as { aliases?: readonly EntityAliasBinding[] }).aliases ?? [];
  for (const binding of bindings) {
    if (binding.exposureLayer !== "direct") continue;
    const set = map.get(binding.entityId) ?? new Set<string>();
    const raw = binding.raw.trim();
    if (raw.length > 0 && raw.length <= 80) set.add(raw);
    map.set(binding.entityId, set);
  }
  return new Map([...map.entries()].map(([entityId, set]) => [entityId, [...set].sort()]));
})();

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
  jurisdictionName: string;
  regulatoryPerimeter: RegulatoryPerimeter;
  roles: readonly EntityRole[];
  corporateGroupId: string | null;
  corporateGroupName: string | null;
  /** Active directly bound coin IDs (excludes non-scoring borrow-market records). */
  activeDirectCoinIds: readonly string[];
  activeDirectCoinCount: number;
  totalDirectCoinCount: number;
  /** Active coins where this entity is a direct custodian. */
  activeDirectCustodianCoinCount: number;
  /** Active coins where this entity is a verified direct custodian (matches Bulkhead Plan census). */
  activeVerifiedDirectCustodianCoinCount: number;
  /** Active direct custody links with an explicit published share percentage. */
  activeDirectCustodianExplicitShareCount: number;
  /** Active coins appearing in non-scoring borrow-market records for this protocol. */
  activeBorrowMarketCoinCount: number;
  /** Distinct coins where this entity appears only in indirect layers (look-through / borrower-collateral). */
  indirectCoinCount: number;
  sharedOracleFeedCount: number;
  micaAuthorizedCoinCount: number;
  geniusSignalCoinCount: number;
  /** Compact lowercase search index covering names, aliases, labels, country, group, and exposed coins. */
  searchTerms: string;
}

export interface EntityCorporateGroupOption {
  groupId: string;
  name: string;
  ringFencingNote: string;
  memberCount: number;
}

export interface EntityDirectoryPayload {
  entries: readonly EntityDirectoryEntry[];
  coinMetaById: Readonly<Record<string, readonly [symbol: string, name: string]>>;
  corporateGroups: readonly EntityCorporateGroupOption[];
  jurisdictions: readonly { code: string; name: string }[];
  latestReviewedAt: string;
  bulkhead: BulkheadPlanModel;
}

function buildDirectorySearchTerms(
  entity: ClientEntitySummary,
  jurisdictionName: string,
  corporateGroupName: string | null,
  directCoinIds: readonly string[],
  borrowCoinIds: readonly string[],
): string {
  const parts = new Set<string>();
  const add = (value: string | null | undefined) => {
    const trimmed = value?.trim().toLowerCase();
    if (trimmed) parts.add(trimmed);
  };

  add(entity.displayName);
  add(entity.legalName);
  add(entity.id);
  add(entity.jurisdiction);
  add(jurisdictionName);
  add(corporateGroupName);
  add(ENTITY_KIND_LABELS[entity.kind]);
  add(REGULATORY_PERIMETER_LABELS[entity.regulatoryPerimeter]);
  for (const role of entity.roles) {
    add(role);
    add(ENTITY_ROLE_LABELS[role]);
  }
  for (const alias of ALIAS_RAW_TERMS_BY_ENTITY_ID.get(entity.id) ?? []) {
    add(alias);
  }
  for (const registeredAlias of REGISTERED_ALIASES_BY_ENTITY_ID.get(entity.id) ?? []) {
    add(registeredAlias);
  }
  for (const coinId of new Set([...directCoinIds, ...borrowCoinIds])) {
    const meta = CLIENT_TRACKED_META_BY_ID.get(coinId);
    if (!meta) continue;
    add(meta.symbol);
    add(meta.name);
  }
  return [...parts].join(" ");
}

export function getEntityDirectoryEntries(): EntityDirectoryEntry[] {
  const feedCountByEntity = new Map<string, number>();
  for (const feed of CLIENT_SHARED_ORACLE_FEEDS) {
    if (!feed.providerEntityId) continue;
    feedCountByEntity.set(feed.providerEntityId, (feedCountByEntity.get(feed.providerEntityId) ?? 0) + 1);
  }

  return CLIENT_ENTITIES.map((entity) => {
    const group = entity.corporateGroupId ? CLIENT_CORPORATE_GROUP_BY_ID.get(entity.corporateGroupId) : undefined;
    const directCoinIds = getClientCoinIdsForEntity(entity.id);
    const activeDirectCoinIds = getActiveDirectCoinIdsForEntity(entity.id);
    const activeDirectCustodianCoinIds = getActiveDirectCustodianCoinIdsForEntity(entity.id);
    const activeBorrowMarketCoinIds = getActiveBorrowMarketCoinIdsForEntity(entity.id);
    const indirectCoinIds = getIndirectCoinIdsForEntity(entity.id);

    let activeDirectCustodianExplicitShareCount = 0;
    let activeVerifiedDirectCustodianCoinCount = 0;
    for (const coinId of activeDirectCustodianCoinIds) {
      const links = getClientEntityLinksForCoin(coinId);
      const matchingCustodyLinks = links.filter(
        (link) =>
          link.entityId === entity.id &&
          link.exposureLayer === "direct" &&
          link.surfaces.includes("custody-provider"),
      );
      if (matchingCustodyLinks.some((link) => link.confidence === "verified")) {
        activeVerifiedDirectCustodianCoinCount += 1;
      }
      if (matchingCustodyLinks.some((link) => link.sharePct !== null)) {
        activeDirectCustodianExplicitShareCount += 1;
      }
    }

    let micaAuthorizedCoinCount = 0;
    let geniusSignalCoinCount = 0;
    for (const coinId of activeDirectCoinIds) {
      const compliance = COMPLIANCE_BY_COIN_ID.get(coinId);
      if (compliance?.micaStatus === "authorized") micaAuthorizedCoinCount += 1;
      if (compliance?.geniusStatus && GENIUS_SIGNAL_STATUSES.has(compliance.geniusStatus)) {
        geniusSignalCoinCount += 1;
      }
    }

    const jurisdictionName = formatJurisdictionName(entity.jurisdiction);
    const searchTerms = buildDirectorySearchTerms(
      entity,
      jurisdictionName,
      group?.name ?? null,
      activeDirectCoinIds,
      activeBorrowMarketCoinIds,
    );

    return {
      id: entity.id,
      href: buildEntityUrl(entity.id),
      displayName: entity.displayName,
      legalName: entity.legalName,
      kind: entity.kind,
      jurisdiction: entity.jurisdiction,
      jurisdictionName,
      regulatoryPerimeter: entity.regulatoryPerimeter,
      roles: entity.roles,
      corporateGroupId: entity.corporateGroupId ?? null,
      corporateGroupName: group?.name ?? null,
      activeDirectCoinIds,
      activeDirectCoinCount: activeDirectCoinIds.length,
      totalDirectCoinCount: directCoinIds.length,
      activeDirectCustodianCoinCount: activeDirectCustodianCoinIds.length,
      activeVerifiedDirectCustodianCoinCount,
      activeDirectCustodianExplicitShareCount,
      activeBorrowMarketCoinCount: activeBorrowMarketCoinIds.length,
      indirectCoinCount: indirectCoinIds.length,
      sharedOracleFeedCount: feedCountByEntity.get(entity.id) ?? 0,
      micaAuthorizedCoinCount,
      geniusSignalCoinCount,
      searchTerms,
    };
  }).sort(
    (left, right) =>
      right.activeDirectCoinCount - left.activeDirectCoinCount ||
      right.totalDirectCoinCount - left.totalDirectCoinCount ||
      left.displayName.localeCompare(right.displayName),
  );
}

export function getEntityDirectoryPayload(): EntityDirectoryPayload {
  const entries = getEntityDirectoryEntries();
  const coinMetaEntries: [string, readonly [string, string]][] = [];
  const seenCoinIds = new Set<string>();
  for (const entry of entries) {
    for (const coinId of entry.activeDirectCoinIds) {
      if (seenCoinIds.has(coinId)) continue;
      seenCoinIds.add(coinId);
      const meta = CLIENT_TRACKED_META_BY_ID.get(coinId);
      if (meta) coinMetaEntries.push([coinId, [meta.symbol, meta.name]]);
    }
  }
  coinMetaEntries.sort(([a], [b]) => a.localeCompare(b));

  const corporateGroups = getAllCorporateGroupFilterOptions();
  const jurisdictionCodes = [...new Set(entries.map((entry) => entry.jurisdiction))];
  const jurisdictions = jurisdictionCodes
    .map((code) => ({ code, name: formatJurisdictionName(code) }))
    .sort((left, right) => {
      if (left.code === "multi-chain") return 1;
      if (right.code === "multi-chain") return -1;
      if (left.code === "unknown") return 1;
      if (right.code === "unknown") return -1;
      return left.name.localeCompare(right.name);
    });

  const latestReviewedAt = CLIENT_ENTITIES.reduce(
    (latest, entity) => (entity.reviewedAt > latest ? entity.reviewedAt : latest),
    "",
  );

  return {
    entries,
    coinMetaById: Object.fromEntries(coinMetaEntries),
    corporateGroups,
    jurisdictions,
    latestReviewedAt,
    bulkhead: buildBulkheadPlanModel(),
  };
}

export interface EntityExposedCoinRow {
  coinId: string;
  symbol: string;
  name: string;
  href: string;
  status: string;
  isTokenizedFund: boolean;
  surfaces: readonly AliasSurface[];
  roles: readonly EntityRole[];
  exposureLayer: ExposureLayer;
  confidence: AliasConfidence;
  sharePct: number | null;
  shareBasis: EntityShareBasis;
  wholeBookSingleProvider: boolean;
  micaStatus: MicaStatus | null;
  geniusStatus: GeniusAuthorizationStatus | null;
}

export interface EntityUnifiedCoinRow {
  coinId: string;
  symbol: string;
  name: string;
  href: string;
  status: string;
  isTokenizedFund: boolean;
  surfaces: readonly AliasSurface[];
  confidence: AliasConfidence;
  hasCustodySurface: boolean;
  custodySharePct: number | null;
  custodyShareBasis: EntityShareBasis;
  custodyWholeBookSingleProvider: boolean;
  micaStatus: MicaStatus | null;
  geniusStatus: GeniusAuthorizationStatus | null;
}

export interface EntityRoleExposureGroup {
  surface: AliasSurface;
  label: string;
  rows: EntityExposedCoinRow[];
}

export interface EntityRelatedLink {
  id: string;
  displayName: string;
  legalName: string;
  jurisdiction: string;
  jurisdictionName: string;
  regulatoryPerimeter: RegulatoryPerimeter;
  activeDirectCoinCount: number;
  href: string;
}

export interface EntityBorrowMarketRow {
  coinId: string;
  symbol: string;
  name: string;
  href: string;
  status: string;
  record: LoanCollateralSummaryRecord;
}

export type EntityHubPrimarySection = "exposures" | "borrow-markets" | "oracle-feeds";

export interface EntityHubData {
  entity: ClientEntitySummary;
  corporateGroup: ClientCorporateGroupSummary | null;
  /** Ring-fenced sibling legal entities sharing the same corporateGroupId. */
  groupMembers: EntityRelatedLink[];
  /** Unrelated entities explicitly disambiguated in distinctFromIds (e.g. Banking Circle vs Circle). */
  notToBeConfusedWith: EntityRelatedLink[];
  /** Active directly bound coin IDs (excludes non-scoring borrow-market records). */
  activeDirectCoinIds: readonly string[];
  activeDirectCoinCount: number;
  totalDirectCoinCount: number;
  activeDirectCustodianCoinCount: number;
  activeBorrowMarketCoinCount: number;
  totalBorrowMarketRecordCount: number;
  indirectCoinCount: number;
  sharedOracleFeedCount: number;
  /** Primary Screener filter URL (`?entities=` for legal entities, `?infra=` for protocols), with `includeFunds=true` when needed. */
  screenerHref: string | null;
  /** Separate custody-only Screener URL (`?custodians=`) when a legal entity has custody links that are a strict subset of its direct coins. */
  screenerCustodyHref: string | null;
  primarySection: EntityHubPrimarySection;
  roleGroups: EntityRoleExposureGroup[];
  unifiedDirectRows: EntityUnifiedCoinRow[];
  indirectRows: EntityExposedCoinRow[];
  sharedOracleFeeds: CanonicalOracleFeedEntry[];
  borrowMarketRows: EntityBorrowMarketRow[];
  indexable: boolean;
  reviewedAt: string;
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

function toRelatedLink(target: ClientEntitySummary): EntityRelatedLink {
  return {
    id: target.id,
    displayName: target.displayName,
    legalName: target.legalName,
    jurisdiction: target.jurisdiction,
    jurisdictionName: formatJurisdictionName(target.jurisdiction),
    regulatoryPerimeter: target.regulatoryPerimeter,
    activeDirectCoinCount: getActiveDirectCoinIdsForEntity(target.id).length,
    href: buildEntityUrl(target.id),
  };
}

function buildScreenerUrl(
  paramKey: "infra" | "custodians" | "entities",
  entityId: string,
  screenableCoinIds: readonly string[],
): string | null {
  if (screenableCoinIds.length === 0) return null;
  const hasFund = screenableCoinIds.some((coinId) =>
    isTokenizedFundListingClass(CLIENT_TRACKED_META_BY_ID.get(coinId)?.listingClass),
  );
  const base = `/screener/?${paramKey}=${encodeURIComponent(entityId)}`;
  return hasFund ? `${base}&includeFunds=true` : base;
}

export function buildEntityHubData(entityId: string): EntityHubData | null {
  const entity = CLIENT_ENTITY_BY_ID.get(entityId);
  if (!entity) return null;

  const corporateGroup = entity.corporateGroupId
    ? CLIENT_CORPORATE_GROUP_BY_ID.get(entity.corporateGroupId) ?? null
    : null;

  const groupMemberIdSet = new Set<string>(corporateGroup?.memberEntityIds ?? []);
  groupMemberIdSet.delete(entity.id);

  const disambiguationIdSet = new Set<string>(entity.distinctFromIds);
  disambiguationIdSet.delete(entity.id);
  for (const memberId of groupMemberIdSet) disambiguationIdSet.delete(memberId);

  const groupMembers: EntityRelatedLink[] = [...groupMemberIdSet]
    .map((memberId) => CLIENT_ENTITY_BY_ID.get(memberId))
    .filter((member): member is ClientEntitySummary => Boolean(member))
    .sort((left, right) => left.displayName.localeCompare(right.displayName))
    .map(toRelatedLink);

  const notToBeConfusedWith: EntityRelatedLink[] = [...disambiguationIdSet]
    .map((otherId) => CLIENT_ENTITY_BY_ID.get(otherId))
    .filter((other): other is ClientEntitySummary => Boolean(other))
    .sort((left, right) => left.displayName.localeCompare(right.displayName))
    .map(toRelatedLink);

  const directCoinIds = getClientCoinIdsForEntity(entity.id);
  const indirectCoinIds = getIndirectCoinIdsForEntity(entity.id);
  const bySurface = new Map<AliasSurface, EntityExposedCoinRow[]>();
  const unifiedDirectRows: EntityUnifiedCoinRow[] = [];

  for (const coinId of directCoinIds) {
    const meta = CLIENT_TRACKED_META_BY_ID.get(coinId);
    if (!meta) continue;
    const directLinks = getClientEntityLinksForCoin(coinId).filter(
      (link) => link.entityId === entity.id && link.exposureLayer === "direct",
    );
    if (directLinks.length === 0) continue;

    const compliance = COMPLIANCE_BY_COIN_ID.get(coinId);
    const isTokenizedFund = isTokenizedFundListingClass(meta.listingClass);
    const status = meta.status ?? "active";

    const mergedSurfaces = new Set<AliasSurface>();
    let bestConfidence: AliasConfidence = "probable";
    let hasCustodySurface = false;
    let custodySharePct: number | null = null;
    let custodyShareBasis: EntityShareBasis = "unmeasured";
    let custodyWholeBookSingleProvider = false;

    for (const link of directLinks) {
      if (link.confidence === "verified") bestConfidence = "verified";
      const linkHasCustody = link.surfaces.includes("custody-provider");
      if (linkHasCustody) {
        hasCustodySurface = true;
        custodySharePct = link.sharePct;
        custodyShareBasis = link.shareBasis;
        custodyWholeBookSingleProvider = link.wholeBookSingleProvider;
      }

      for (const surface of link.surfaces) {
        mergedSurfaces.add(surface);
        const row: EntityExposedCoinRow = {
          coinId,
          symbol: meta.symbol,
          name: meta.name,
          href: buildStablecoinUrl(coinId),
          status,
          isTokenizedFund,
          surfaces: link.surfaces,
          roles: link.roles,
          exposureLayer: link.exposureLayer,
          confidence: link.confidence,
          sharePct: surface === "custody-provider" ? link.sharePct : null,
          shareBasis: surface === "custody-provider" ? link.shareBasis : "unmeasured",
          wholeBookSingleProvider: surface === "custody-provider" ? link.wholeBookSingleProvider : false,
          micaStatus: compliance?.micaStatus ?? null,
          geniusStatus: compliance?.geniusStatus ?? null,
        };
        const list = bySurface.get(surface);
        if (list) list.push(row);
        else bySurface.set(surface, [row]);
      }
    }

    const orderedSurfaces = SURFACE_DISPLAY_ORDER.filter((surface) => mergedSurfaces.has(surface));
    unifiedDirectRows.push({
      coinId,
      symbol: meta.symbol,
      name: meta.name,
      href: buildStablecoinUrl(coinId),
      status,
      isTokenizedFund,
      surfaces: orderedSurfaces,
      confidence: bestConfidence,
      hasCustodySurface,
      custodySharePct,
      custodyShareBasis,
      custodyWholeBookSingleProvider,
      micaStatus: compliance?.micaStatus ?? null,
      geniusStatus: compliance?.geniusStatus ?? null,
    });
  }

  unifiedDirectRows.sort((left, right) => {
    if (left.status === "active" && right.status !== "active") return -1;
    if (left.status !== "active" && right.status === "active") return 1;
    if (left.custodySharePct !== null && right.custodySharePct !== null && left.custodySharePct !== right.custodySharePct) {
      return right.custodySharePct - left.custodySharePct;
    }
    if (left.custodySharePct !== null && right.custodySharePct === null) return -1;
    if (left.custodySharePct === null && right.custodySharePct !== null) return 1;
    return left.symbol.localeCompare(right.symbol);
  });

  const roleGroups: EntityRoleExposureGroup[] = SURFACE_DISPLAY_ORDER.flatMap((surface) => {
    const rows = bySurface.get(surface);
    if (!rows || rows.length === 0) return [];
    const deduped = new Map<string, EntityExposedCoinRow>();
    for (const row of rows) {
      if (!deduped.has(row.coinId)) deduped.set(row.coinId, row);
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

  const indirectRows: EntityExposedCoinRow[] = [];
  for (const coinId of indirectCoinIds) {
    const meta = CLIENT_TRACKED_META_BY_ID.get(coinId);
    if (!meta) continue;
    const indirectLinks = getClientEntityLinksForCoin(coinId).filter(
      (link) => link.entityId === entity.id && link.exposureLayer !== "direct",
    );
    const compliance = COMPLIANCE_BY_COIN_ID.get(coinId);
    const isTokenizedFund = isTokenizedFundListingClass(meta.listingClass);
    for (const link of indirectLinks) {
      indirectRows.push({
        coinId,
        symbol: meta.symbol,
        name: meta.name,
        href: buildStablecoinUrl(coinId),
        status: meta.status ?? "active",
        isTokenizedFund,
        surfaces: link.surfaces,
        roles: link.roles,
        exposureLayer: link.exposureLayer,
        confidence: link.confidence,
        sharePct: link.sharePct,
        shareBasis: link.shareBasis,
        wholeBookSingleProvider: link.wholeBookSingleProvider,
        micaStatus: compliance?.micaStatus ?? null,
        geniusStatus: compliance?.geniusStatus ?? null,
      });
    }
  }
  indirectRows.sort((left, right) => {
    if (left.status === "active" && right.status !== "active") return -1;
    if (left.status !== "active" && right.status === "active") return 1;
    return left.exposureLayer.localeCompare(right.exposureLayer) || left.symbol.localeCompare(right.symbol);
  });

  const sharedOracleFeeds = CLIENT_SHARED_ORACLE_FEEDS.filter(
    (feed) => feed.providerEntityId === entity.id,
  ).sort(
    (left, right) =>
      right.activeCoinIds.length - left.activeCoinIds.length || left.feedKey.localeCompare(right.feedKey),
  );

  const borrowCoinIds = getLoanCollateralCoinIdsForProtocol(entity.id);
  const borrowMarketRows: EntityBorrowMarketRow[] = borrowCoinIds
    .flatMap((coinId) => {
      const meta = CLIENT_TRACKED_META_BY_ID.get(coinId);
      if (!meta) return [];
      return getLoanCollateralExposuresForCoin(coinId)
        .filter((record) => record.protocolEntityId === entity.id)
        .map((record) => ({
          coinId,
          symbol: meta.symbol,
          name: meta.name,
          href: buildStablecoinUrl(coinId),
          status: meta.status ?? "active",
          record,
        }));
    })
    .sort((left, right) => {
      if (left.status === "active" && right.status !== "active") return -1;
      if (left.status !== "active" && right.status === "active") return 1;
      return left.symbol.localeCompare(right.symbol);
    });

  const activeDirectCoinIds = getActiveDirectCoinIdsForEntity(entity.id);
  const activeDirectCustodianCoinIds = getActiveDirectCustodianCoinIdsForEntity(entity.id);
  const activeBorrowMarketCoinIds = getActiveBorrowMarketCoinIdsForEntity(entity.id);
  const allDirectCustodianCoinIds = getDirectCustodianCoinIdsForEntity(entity.id);

  const isScreenable = (coinId: string) => {
    const meta = CLIENT_TRACKED_META_BY_ID.get(coinId);
    return meta !== undefined && meta.status !== "quarantined" && meta.status !== "delisted";
  };

  let screenerHref: string | null = null;
  let screenerCustodyHref: string | null = null;
  if (entity.kind === "protocol-network") {
    const infraScreenable = [...new Set([...directCoinIds, ...borrowCoinIds])].filter(isScreenable);
    screenerHref = buildScreenerUrl("infra", entity.id, infraScreenable);
  } else {
    const directScreenable = directCoinIds.filter(isScreenable);
    const custodyScreenable = allDirectCustodianCoinIds.filter(isScreenable);
    screenerHref = buildScreenerUrl("entities", entity.id, directScreenable);
    if (custodyScreenable.length > 0 && custodyScreenable.length < directScreenable.length) {
      screenerCustodyHref = buildScreenerUrl("custodians", entity.id, custodyScreenable);
    }
  }

  let primarySection: EntityHubPrimarySection = "exposures";
  if (
    borrowMarketRows.length > 0 &&
    (entity.roles.includes("lending-protocol") || activeBorrowMarketCoinIds.length > activeDirectCoinIds.length)
  ) {
    primarySection = "borrow-markets";
  } else if (sharedOracleFeeds.length > 0 && entity.roles.includes("oracle-network")) {
    primarySection = "oracle-feeds";
  }

  return {
    entity,
    corporateGroup,
    groupMembers,
    notToBeConfusedWith,
    activeDirectCoinIds,
    activeDirectCoinCount: activeDirectCoinIds.length,
    totalDirectCoinCount: directCoinIds.length,
    activeDirectCustodianCoinCount: activeDirectCustodianCoinIds.length,
    activeBorrowMarketCoinCount: activeBorrowMarketCoinIds.length,
    totalBorrowMarketRecordCount: borrowMarketRows.length,
    indirectCoinCount: new Set(indirectRows.map((row) => row.coinId)).size,
    sharedOracleFeedCount: sharedOracleFeeds.length,
    screenerHref,
    screenerCustodyHref,
    primarySection,
    roleGroups,
    unifiedDirectRows,
    indirectRows,
    sharedOracleFeeds,
    borrowMarketRows,
    indexable: getActiveExposedCoinIdsForEntity(entity.id).length >= MIN_INDEXABLE_ENTITY_ACTIVE_COINS,
    reviewedAt: entity.reviewedAt,
  };
}

export function getAllCorporateGroupFilterOptions(): readonly EntityCorporateGroupOption[] {
  return [...CLIENT_CORPORATE_GROUPS]
    .sort((left, right) => left.name.localeCompare(right.name))
    .map((group) => ({
      groupId: group.groupId,
      name: group.name,
      ringFencingNote: group.ringFencingNote,
      memberCount: group.memberEntityIds.length,
    }));
}

export function buildEntityDirectoryJsonLd(entries: readonly EntityDirectoryEntry[]): Record<string, unknown> {
  const indexableEntries = entries.filter((entry) => isEntityHubIndexable(entry.id));
  return {
    "@context": "https://schema.org",
    "@type": "CollectionPage",
    name: "Stablecoin Issuers, Custodians & Infrastructure Directory",
    url: `${SITE_ORIGIN}/entities/`,
    description:
      "Ring-fenced legal entities, regulated custodians, issuers, attestors, and on-chain infrastructure networks exposed across tracked stablecoins.",
    mainEntity: {
      "@type": "ItemList",
      numberOfItems: indexableEntries.length,
      itemListElement: indexableEntries.map((entry, index) => ({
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
