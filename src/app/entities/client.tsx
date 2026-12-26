"use client";

import { useCallback, useMemo, useState } from "react";
import Link from "next/link";
import {
  Building2,
  Cpu,
  FileCheck,
  Landmark,
  Network,
  Radio,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { ControlPillToggle } from "@/components/control-pill-toggle";
import {
  DataTableEmptyRow,
  DataTableShell,
  type DataTableColumn,
} from "@/components/data-table-shell";
import { DisclosurePanel } from "@/components/disclosure-panel";
import { EntityBulkheadHero } from "@/components/entities/entity-bulkhead-hero";
import { FilterCombobox } from "@/components/filter-combobox";
import { StablecoinLogo } from "@/components/stablecoin-logo";
import { TableCell, TableRow } from "@/components/table";
import { useReportCardsV9Table } from "@/hooks/api-hooks";
import { usePrefersReducedMotion } from "@/hooks/use-prefers-reduced-motion";
import { useSortedPaginatedTable } from "@/hooks/use-sorted-paginated-table";
import { useStablecoins } from "@/hooks/use-stablecoins";
import { useUrlState } from "@/hooks/use-url-state";
import type {
  EntityDirectoryEntry,
  EntityDirectoryPayload,
} from "@/lib/entities/hub-model";
import {
  ENTITY_ROLE_LABELS,
  REGULATORY_PERIMETER_LABELS,
  formatJurisdictionLabel,
} from "@/lib/entities/labels";
import { getLogoSrc, logosById } from "@/lib/logos";
import { getSafetyGradeBadgeClassName } from "@/lib/report-card-ui";
import {
  buildV9SafetyTableMap,
  type V9SafetyTableRow,
} from "@/lib/safety-score-v9-consumers";
import type { TableSortState } from "@/hooks/use-sorted-table-rows";
import type { UrlStateSchema } from "@/lib/url-state";
import { cn } from "@/lib/utils";
import { formatCurrency } from "@shared/lib/format";
import { getCirculatingRawOrNull } from "@shared/lib/supply";
import {
  buildSupplyObservationProvenance,
  classifySupplyAmountCoverage,
} from "@shared/lib/supply-provenance";
import {
  ENTITY_ROLE_VALUES,
  REGULATORY_PERIMETER_VALUES,
  type EntityRole,
  type RegulatoryPerimeter,
} from "@shared/types/entities";
import {
  SAFETY_GRADE_VALUES,
  type SafetyGrade,
} from "@shared/types/report-card-grade";

type DirectoryTab = "counterparties" | "protocols" | "all";
type DirectorySortKey = "supply" | "coins" | "scope" | "perimeter" | "name";

interface EntitiesUrlState {
  tab: DirectoryTab;
  q: string;
  role: EntityRole | "all";
  perimeter: RegulatoryPerimeter | "all";
  jurisdiction: string;
  group: string;
  shared: boolean;
  includeEmpty: boolean;
}

interface PreviewCoin {
  readonly coinId: string;
  readonly symbol: string;
  readonly name: string;
  readonly supplyUsd: number | null;
}

interface SupplyObservation {
  readonly amount: number | null;
  readonly complete: boolean;
}

type GradeSpanInfo =
  | {
      readonly status: "rated";
      readonly label: string;
      readonly singleGrade: SafetyGrade | null;
    }
  | {
      readonly status: "not-rated";
      readonly label: "NR";
      readonly singleGrade: null;
    }
  | {
      readonly status: "unavailable";
    };

interface EnrichedDirectoryRow {
  readonly entry: EntityDirectoryEntry;
  readonly supplyUsd: number | null;
  readonly supplyCompleteCount: number;
  readonly supplyTotalCount: number;
  readonly partialCoverage: boolean;
  readonly hasPartialChainSupply: boolean;
  readonly previewCoins: readonly PreviewCoin[];
  readonly gradeSpan: GradeSpanInfo | null;
}

const SHORT_TOKEN_BOUNDARY_CHAR_RE = /[\s·/\-()]/;

const DIRECTORY_TAB_VALUES: readonly DirectoryTab[] = ["counterparties", "protocols", "all"];
const ENTITY_ROLE_FILTER_VALUES: readonly (EntityRole | "all")[] = ["all", ...ENTITY_ROLE_VALUES];
const REGULATORY_PERIMETER_FILTER_VALUES: readonly (RegulatoryPerimeter | "all")[] = [
  "all",
  ...REGULATORY_PERIMETER_VALUES,
];
const SORT_ALLOWED_KEYS: readonly DirectorySortKey[] = [
  "supply",
  "coins",
  "scope",
  "perimeter",
  "name",
];

const COUNTERPARTY_QUICK_ROLES: readonly EntityRole[] = ["custodian", "issuer", "bank", "attestor"];
const PROTOCOL_QUICK_ROLES: readonly EntityRole[] = [
  "oracle-network",
  "bridge-rail",
  "lending-protocol",
  "infrastructure",
];

const GRADE_RANK = new Map<SafetyGrade, number>(
  SAFETY_GRADE_VALUES.map((grade, index) => [grade, index]),
);

function hasActiveExposure(entry: EntityDirectoryEntry): boolean {
  return (
    entry.activeDirectCoinCount > 0 ||
    entry.activeBorrowMarketCoinCount > 0 ||
    entry.sharedOracleFeedCount > 0
  );
}

function isSharedEntity(entry: EntityDirectoryEntry): boolean {
  return entry.activeDirectCoinCount >= 2 || entry.activeBorrowMarketCoinCount >= 2;
}

function matchesTab(entry: EntityDirectoryEntry, tab: DirectoryTab): boolean {
  if (tab === "all") return true;
  if (tab === "protocols") return entry.kind === "protocol-network";
  return entry.kind !== "protocol-network";
}

function tokenizeQuery(query: string): string[] {
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0);
}

function matchesShortTokenAtWordBoundary(haystack: string, token: string): boolean {
  let index = haystack.indexOf(token);
  while (index !== -1) {
    if (index === 0 || SHORT_TOKEN_BOUNDARY_CHAR_RE.test(haystack[index - 1]!)) {
      return true;
    }
    index = haystack.indexOf(token, index + 1);
  }
  return false;
}

function matchesTokens(entry: EntityDirectoryEntry, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return true;
  return tokens.every((token) =>
    token.length <= 2
      ? matchesShortTokenAtWordBoundary(entry.searchTerms, token)
      : entry.searchTerms.includes(token),
  );
}

function EntityKindRoleIcon({ entry }: { entry: EntityDirectoryEntry }) {
  const iconClass = "h-3.5 w-3.5 shrink-0 text-muted-foreground";
  if (entry.kind === "protocol-network") {
    if (entry.roles.includes("oracle-network")) return <Radio className={iconClass} aria-hidden="true" />;
    if (entry.roles.includes("bridge-rail")) return <Network className={iconClass} aria-hidden="true" />;
    return <Cpu className={iconClass} aria-hidden="true" />;
  }
  if (entry.kind === "sovereign-issuer" || entry.roles.includes("bank")) {
    return <Landmark className={iconClass} aria-hidden="true" />;
  }
  if (entry.roles.includes("custodian") || entry.roles.includes("subcustodian")) {
    return <ShieldCheck className={iconClass} aria-hidden="true" />;
  }
  if (entry.roles.includes("attestor")) {
    return <FileCheck className={iconClass} aria-hidden="true" />;
  }
  return <Building2 className={iconClass} aria-hidden="true" />;
}

function getScopeSortMetric(entry: EntityDirectoryEntry, tab: DirectoryTab): number {
  if (tab === "protocols") {
    return entry.sharedOracleFeedCount + entry.activeBorrowMarketCoinCount;
  }
  if (tab === "all" && entry.kind === "protocol-network") {
    return entry.sharedOracleFeedCount + entry.activeBorrowMarketCoinCount;
  }
  return entry.activeDirectCustodianCoinCount;
}

function compareDirectoryRows(
  left: EnrichedDirectoryRow,
  right: EnrichedDirectoryRow,
  sort: TableSortState<DirectorySortKey>,
  tab: DirectoryTab,
): number {
  const dir = sort.direction === "asc" ? 1 : -1;

  const tieBreak = () =>
    right.entry.activeDirectCoinCount - left.entry.activeDirectCoinCount ||
    left.entry.displayName.localeCompare(right.entry.displayName);

  switch (sort.key) {
    case "supply": {
      const a = left.supplyUsd;
      const b = right.supplyUsd;
      if (a === null && b === null) return tieBreak();
      if (a === null) return 1;
      if (b === null) return -1;
      if (a !== b) return (a - b) * dir;
      return tieBreak();
    }
    case "coins": {
      const diff = left.entry.activeDirectCoinCount - right.entry.activeDirectCoinCount;
      if (diff !== 0) return diff * dir;
      const totalDiff = left.entry.totalDirectCoinCount - right.entry.totalDirectCoinCount;
      if (totalDiff !== 0) return totalDiff * dir;
      return left.entry.displayName.localeCompare(right.entry.displayName);
    }
    case "scope": {
      const diff = getScopeSortMetric(left.entry, tab) - getScopeSortMetric(right.entry, tab);
      if (diff !== 0) return diff * dir;
      return tieBreak();
    }
    case "perimeter": {
      const cmp = REGULATORY_PERIMETER_LABELS[left.entry.regulatoryPerimeter].localeCompare(
        REGULATORY_PERIMETER_LABELS[right.entry.regulatoryPerimeter],
      );
      if (cmp !== 0) return cmp * dir;
      return tieBreak();
    }
    case "name": {
      const cmp = left.entry.displayName.localeCompare(right.entry.displayName);
      if (cmp !== 0) return cmp * dir;
      return left.entry.id.localeCompare(right.entry.id);
    }
  }
}

function buildGradeSpan(
  coinIds: readonly string[],
  safetyById: Readonly<Record<string, V9SafetyTableRow>>,
  safetyAvailable: boolean,
): GradeSpanInfo | null {
  if (coinIds.length === 0) return null;
  if (!safetyAvailable) return { status: "unavailable" };

  let bestIndex = Number.POSITIVE_INFINITY;
  let worstIndex = Number.NEGATIVE_INFINITY;
  let hasConfirmedNotRated = false;
  let hasUnavailable = false;

  for (const coinId of coinIds) {
    const card = safetyById[coinId];
    if (!card || card.ratingStatus === "pipeline-gap") {
      hasUnavailable = true;
      continue;
    }
    if (card.ratingStatus === "not-rated" || card.grade === "NR") {
      hasConfirmedNotRated = true;
      continue;
    }
    if (card.ratingStatus === "rated" && card.grade !== null) {
      const idx = GRADE_RANK.get(card.grade as SafetyGrade);
      if (idx !== undefined) {
        if (idx < bestIndex) bestIndex = idx;
        if (idx > worstIndex) worstIndex = idx;
        continue;
      }
    }
    hasUnavailable = true;
  }

  if (Number.isFinite(bestIndex)) {
    const best = SAFETY_GRADE_VALUES[bestIndex]!;
    const worst = SAFETY_GRADE_VALUES[worstIndex]!;
    return best === worst
      ? { status: "rated", label: best, singleGrade: best }
      : { status: "rated", label: `${best}–${worst}`, singleGrade: null };
  }
  if (hasConfirmedNotRated && !hasUnavailable) {
    return { status: "not-rated", label: "NR", singleGrade: null };
  }
  return { status: "unavailable" };
}

function GradeSpanPill({
  span,
  isLoading,
  hasActiveCoins,
}: {
  span: GradeSpanInfo | null;
  isLoading: boolean;
  hasActiveCoins: boolean;
}) {
  if (!hasActiveCoins) return null;
  if (isLoading) {
    return (
      <span
        data-nosnippet
        className="inline-block h-4 w-9 animate-pulse rounded-sm bg-muted align-middle"
        aria-label="Loading safety grade span"
      />
    );
  }
  if (!span || span.status === "unavailable") {
    return (
      <span
        title="Published V9 Safety Score unavailable"
        className="pharos-numeric text-3xs text-muted-foreground"
      >
        —<span className="sr-only">Unavailable</span>
      </span>
    );
  }
  const badgeClass =
    span.status === "rated" && span.singleGrade !== null
      ? getSafetyGradeBadgeClassName(span.singleGrade)
      : span.status === "not-rated"
        ? "border-border/60 bg-muted/40 text-muted-foreground"
        : "border-border/70 bg-muted/40 text-foreground";

  return (
    <span
      title={
        span.status === "not-rated"
          ? "Confirmed not rated in published V9 Safety Scores"
          : `Published V9 Safety Score span across exposed active coins: ${span.label}`
      }
      className={cn(
        "pharos-numeric inline-flex items-center rounded-sm border px-1.5 py-0.5 text-3xs font-medium",
        badgeClass,
      )}
    >
      {span.label}
    </span>
  );
}

function formatUpdatedTime(timestampMs: number | undefined): string | null {
  if (!timestampMs || !Number.isFinite(timestampMs) || timestampMs <= 0) return null;
  return new Date(timestampMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function EntitiesDirectoryClient({
  payload,
}: {
  payload: EntityDirectoryPayload;
}) {
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const prefersReduced = usePrefersReducedMotion();

  const schema = useMemo<UrlStateSchema<EntitiesUrlState>>(
    () => ({
      tab: {
        kind: "enum",
        defaultValue: "counterparties",
        allowedValues: DIRECTORY_TAB_VALUES,
      },
      q: { kind: "string", defaultValue: "", trim: false },
      role: {
        kind: "enum",
        defaultValue: "all",
        allowedValues: ENTITY_ROLE_FILTER_VALUES,
      },
      perimeter: {
        kind: "enum",
        defaultValue: "all",
        allowedValues: REGULATORY_PERIMETER_FILTER_VALUES,
      },
      jurisdiction: {
        kind: "enum",
        defaultValue: "all",
        allowedValues: ["all", ...payload.jurisdictions.map((item) => item.code)],
      },
      group: {
        kind: "enum",
        defaultValue: "all",
        allowedValues: ["all", ...payload.corporateGroups.map((item) => item.groupId)],
      },
      shared: { kind: "boolean", defaultValue: false },
      includeEmpty: { kind: "boolean", defaultValue: false },
    }),
    [payload.corporateGroups, payload.jurisdictions],
  );

  const { state, patchState, replaceState } = useUrlState(schema);
  const {
    tab,
    q: query,
    role,
    perimeter,
    jurisdiction,
    group: groupId,
    shared,
    includeEmpty,
  } = state;

  const {
    data: stablecoinsData,
    isLoading: stablecoinsLoading,
    isError: stablecoinsError,
    dataUpdatedAt: stablecoinsUpdatedAt,
  } = useStablecoins();
  const {
    data: reportData,
    isLoading: reportLoading,
    isError: reportError,
    dataUpdatedAt: reportUpdatedAt,
  } = useReportCardsV9Table();

  const supplyById = useMemo(() => {
    const map = new Map<string, SupplyObservation>();
    for (const asset of stablecoinsData?.peggedAssets ?? []) {
      const amount = getCirculatingRawOrNull(asset);
      const complete =
        amount !== null &&
        Number.isFinite(amount) &&
        classifySupplyAmountCoverage(buildSupplyObservationProvenance(asset)) === "complete";
      map.set(asset.id, { amount, complete });
    }
    return map;
  }, [stablecoinsData]);

  const safetyProjection = useMemo(() => {
    if (!reportData) return null;
    const result = buildV9SafetyTableMap(reportData, reportData.safetyScoreIdentity);
    return result.status === "available" ? result.value : null;
  }, [reportData]);

  const safetyAvailable = safetyProjection !== null;
  const hasSupplyData = Boolean(stablecoinsData?.peggedAssets);
  const isSupplyLoading = Boolean(stablecoinsLoading) && !hasSupplyData;
  const isGradesLoading = Boolean(reportLoading) && !reportData;
  const supplyFetchFailed = Boolean(stablecoinsError);
  const gradesFetchFailed = Boolean(reportError);

  const liveDataNotice = useMemo(() => {
    if (!supplyFetchFailed && !gradesFetchFailed) return null;
    if (supplyFetchFailed && gradesFetchFailed) {
      if (!hasSupplyData && !safetyAvailable) {
        return "Live supply and published V9 Safety Scores failed to load and are shown as unavailable (—). No zero values are substituted.";
      }
      return "Live supply and published V9 Safety Score refresh failed — showing retained figures where available and unavailable (—) otherwise.";
    }
    if (supplyFetchFailed) {
      if (!hasSupplyData) {
        return "Live supply failed to load — exposed coin supply is shown as unavailable (—). No zero values are substituted.";
      }
      const updatedLabel = formatUpdatedTime(stablecoinsUpdatedAt);
      return `Live supply refresh failed — showing retained circulating supply figures${updatedLabel ? ` (last updated ${updatedLabel})` : ""}.`;
    }
    if (!safetyAvailable) {
      return "Published V9 Safety Scores failed to load and are shown as unavailable (—).";
    }
    const updatedLabel = formatUpdatedTime(reportUpdatedAt);
    return `Published V9 Safety Score refresh failed — showing retained grades${updatedLabel ? ` (last updated ${updatedLabel})` : ""}.`;
  }, [
    gradesFetchFailed,
    hasSupplyData,
    reportUpdatedAt,
    safetyAvailable,
    stablecoinsUpdatedAt,
    supplyFetchFailed,
  ]);

  const queryTokens = useMemo(() => tokenizeQuery(query), [query]);

  // Tab counts reflect the current zero-exposure visibility mode.
  const tabCounts = useMemo(() => {
    let counterparties = 0;
    let protocols = 0;
    for (const entry of payload.entries) {
      if (!includeEmpty && !hasActiveExposure(entry)) continue;
      if (entry.kind === "protocol-network") protocols += 1;
      else counterparties += 1;
    }
    return {
      counterparties,
      protocols,
      all: counterparties + protocols,
    };
  }, [payload.entries, includeEmpty]);

  // Hidden zero-exposure entries in the currently active tab.
  const hiddenZeroExposureEntries = useMemo(
    () =>
      payload.entries.filter(
        (entry) => matchesTab(entry, tab) && !hasActiveExposure(entry),
      ),
    [payload.entries, tab],
  );

  // Base pool for the current tab + zero-exposure toggle + shared toggle + search query.
  const baseScopedEntries = useMemo(
    () =>
      payload.entries.filter((entry) => {
        if (!matchesTab(entry, tab)) return false;
        if (!includeEmpty && !hasActiveExposure(entry)) return false;
        if (shared && !isSharedEntity(entry)) return false;
        if (!matchesTokens(entry, queryTokens)) return false;
        return true;
      }),
    [payload.entries, tab, includeEmpty, shared, queryTokens],
  );

  const filterWithOmittedFacet = useCallback(
    (omit: "none" | "role" | "perimeter" | "jurisdiction" | "group") =>
      baseScopedEntries.filter((entry) => {
        if (omit !== "role" && role !== "all" && !entry.roles.includes(role)) return false;
        if (omit !== "perimeter" && perimeter !== "all" && entry.regulatoryPerimeter !== perimeter) {
          return false;
        }
        if (omit !== "jurisdiction" && jurisdiction !== "all" && entry.jurisdiction !== jurisdiction) {
          return false;
        }
        if (omit !== "group" && groupId !== "all" && entry.corporateGroupId !== groupId) {
          return false;
        }
        return true;
      }),
    [baseScopedEntries, role, perimeter, jurisdiction, groupId],
  );

  const filteredEntries = useMemo(() => filterWithOmittedFacet("none"), [filterWithOmittedFacet]);

  const quickRoles = tab === "protocols" ? PROTOCOL_QUICK_ROLES : COUNTERPARTY_QUICK_ROLES;
  const quickRoleSet = useMemo(() => new Set<EntityRole>(quickRoles), [quickRoles]);

  // Cross-filtered facet options (ignore each facet's own selection when counting; omit 0-count options unless selected).
  const moreRoleOptions = useMemo(() => {
    const pool = filterWithOmittedFacet("role");
    const counts = new Map<EntityRole, number>();
    for (const entry of pool) {
      for (const item of entry.roles) {
        counts.set(item, (counts.get(item) ?? 0) + 1);
      }
    }
    const items = ENTITY_ROLE_VALUES.filter((value) => !quickRoleSet.has(value))
      .map((value) => ({
        value,
        count: counts.get(value) ?? 0,
        label: `${ENTITY_ROLE_LABELS[value]} (${counts.get(value) ?? 0})`,
      }))
      .filter((item) => item.count > 0 || item.value === role)
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
    return [{ value: "all", label: "Any" }, ...items];
  }, [filterWithOmittedFacet, quickRoleSet, role]);

  const perimeterOptions = useMemo(() => {
    const pool = filterWithOmittedFacet("perimeter");
    const counts = new Map<RegulatoryPerimeter, number>();
    for (const entry of pool) {
      counts.set(entry.regulatoryPerimeter, (counts.get(entry.regulatoryPerimeter) ?? 0) + 1);
    }
    const items = REGULATORY_PERIMETER_VALUES.map((value) => ({
      value,
      count: counts.get(value) ?? 0,
      label: `${REGULATORY_PERIMETER_LABELS[value]} (${counts.get(value) ?? 0})`,
    }))
      .filter((item) => item.count > 0 || item.value === perimeter)
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
    return [{ value: "all", label: `All (${pool.length})` }, ...items];
  }, [filterWithOmittedFacet, perimeter]);

  const jurisdictionOptions = useMemo(() => {
    const pool = filterWithOmittedFacet("jurisdiction");
    const counts = new Map<string, number>();
    for (const entry of pool) {
      counts.set(entry.jurisdiction, (counts.get(entry.jurisdiction) ?? 0) + 1);
    }
    const items = payload.jurisdictions
      .map((item) => {
        const count = counts.get(item.code) ?? 0;
        return {
          value: item.code,
          count,
          label: `${formatJurisdictionLabel(item.code, item.name)} (${count})`,
        };
      })
      .filter((item) => item.count > 0 || item.value === jurisdiction)
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
    return [{ value: "all", label: `All (${pool.length})` }, ...items];
  }, [filterWithOmittedFacet, jurisdiction, payload.jurisdictions]);

  const groupOptions = useMemo(() => {
    const pool = filterWithOmittedFacet("group");
    const counts = new Map<string, number>();
    for (const entry of pool) {
      if (!entry.corporateGroupId) continue;
      counts.set(entry.corporateGroupId, (counts.get(entry.corporateGroupId) ?? 0) + 1);
    }
    const items = payload.corporateGroups
      .map((item) => {
        const count = counts.get(item.groupId) ?? 0;
        return {
          value: item.groupId,
          count,
          label: `${item.name} (${count})`,
        };
      })
      .filter((item) => item.count > 0 || item.value === groupId)
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
    return [{ value: "all", label: `All (${pool.length})` }, ...items];
  }, [filterWithOmittedFacet, groupId, payload.corporateGroups]);

  const enrichedRows = useMemo<EnrichedDirectoryRow[]>(() => {
    const safetyMap = safetyProjection ?? {};
    return filteredEntries.map((entry) => {
      const totalCount = entry.activeDirectCoinIds.length;
      let completeCount = 0;
      let hasPartialChainSupply = false;
      let sum = 0;
      const previewCandidates: PreviewCoin[] = [];

      for (const coinId of entry.activeDirectCoinIds) {
        const obs = supplyById.get(coinId);
        const coinSupply = obs?.complete && obs.amount !== null ? obs.amount : null;
        if (coinSupply !== null) {
          completeCount += 1;
          sum += coinSupply;
        } else if (obs && obs.amount !== null && !obs.complete) {
          hasPartialChainSupply = true;
        }
        const meta = payload.coinMetaById[coinId];
        previewCandidates.push({
          coinId,
          symbol: meta?.[0] ?? coinId.toUpperCase(),
          name: meta?.[1] ?? coinId,
          supplyUsd: coinSupply,
        });
      }

      previewCandidates.sort((a, b) => {
        if (a.supplyUsd !== null && b.supplyUsd !== null && a.supplyUsd !== b.supplyUsd) {
          return b.supplyUsd - a.supplyUsd;
        }
        if (a.supplyUsd !== null && b.supplyUsd === null) return -1;
        if (a.supplyUsd === null && b.supplyUsd !== null) return 1;
        return a.symbol.localeCompare(b.symbol);
      });

      const supplyUsd = totalCount > 0 && completeCount > 0 ? sum : null;
      const partialCoverage =
        (completeCount > 0 && completeCount < totalCount) || hasPartialChainSupply;
      const gradeSpan = buildGradeSpan(entry.activeDirectCoinIds, safetyMap, safetyAvailable);

      return {
        entry,
        supplyUsd,
        supplyCompleteCount: completeCount,
        supplyTotalCount: totalCount,
        partialCoverage,
        hasPartialChainSupply,
        previewCoins: previewCandidates.slice(0, 3),
        gradeSpan,
      };
    });
  }, [filteredEntries, payload.coinMetaById, safetyAvailable, safetyProjection, supplyById]);

  const compareRowsForTab = useCallback(
    (
      left: EnrichedDirectoryRow,
      right: EnrichedDirectoryRow,
      sort: TableSortState<DirectorySortKey>,
    ) => compareDirectoryRows(left, right, sort, tab),
    [tab],
  );

  const table = useSortedPaginatedTable<EnrichedDirectoryRow, DirectorySortKey>(enrichedRows, {
    defaultKey: "supply",
    defaultDirection: "desc",
    compareRows: compareRowsForTab,
    pageSize: 25,
    resetPageOnTotalChange: true,
    urlSort: {
      allowedKeys: SORT_ALLOWED_KEYS,
      sortParam: "sort",
      dirParam: "dir",
    },
  });

  const selectedGroup = useMemo(
    () =>
      groupId === "all"
        ? null
        : (payload.corporateGroups.find((item) => item.groupId === groupId) ?? null),
    [groupId, payload.corporateGroups],
  );

  const hiddenGroupMemberCount = useMemo(() => {
    if (!selectedGroup || includeEmpty) return 0;
    const visibleGroupMembers = payload.entries.filter(
      (entry) =>
        entry.corporateGroupId === selectedGroup.groupId && hasActiveExposure(entry),
    ).length;
    return Math.max(selectedGroup.memberCount - visibleGroupMembers, 0);
  }, [includeEmpty, payload.entries, selectedGroup]);

  const handleTabChange = useCallback(
    (nextTab: DirectoryTab) => {
      const roleValidInNextTab =
        role === "all" ||
        payload.entries.some(
          (entry) =>
            matchesTab(entry, nextTab) &&
            (includeEmpty || hasActiveExposure(entry)) &&
            entry.roles.includes(role),
        );
      patchState({
        tab: nextTab,
        ...(roleValidInNextTab ? {} : { role: "all" }),
      });
    },
    [includeEmpty, patchState, payload.entries, role],
  );

  const handleBulkheadPerimeterSelect = useCallback(
    (nextPerimeter: RegulatoryPerimeter | "all") => {
      if (nextPerimeter === "all") {
        patchState({ perimeter: "all" });
        return;
      }
      patchState({
        tab: "counterparties",
        q: "",
        role: "all",
        perimeter: nextPerimeter,
        jurisdiction: "all",
        group: "all",
        shared: false,
      });
      const dataSection = document.getElementById("data");
      dataSection?.scrollIntoView?.({
        behavior: prefersReduced ? "auto" : "smooth",
        block: "start",
      });
      dataSection?.focus?.({ preventScroll: true });
    },
    [patchState, prefersReduced],
  );

  const resetFilters = useCallback(() => {
    replaceState({
      tab,
      q: "",
      role: "all",
      perimeter: "all",
      jurisdiction: "all",
      group: "all",
      shared: false,
      includeEmpty: false,
    });
  }, [replaceState, tab]);

  const activeFilterChips = useMemo(() => {
    const chips: Array<{ key: string; label: string; onRemove: () => void }> = [];
    if (query.trim().length > 0) {
      chips.push({
        key: "q",
        label: `Search: "${query.trim()}"`,
        onRemove: () => patchState({ q: "" }),
      });
    }
    if (role !== "all") {
      chips.push({
        key: "role",
        label: `Role: ${ENTITY_ROLE_LABELS[role]}`,
        onRemove: () => patchState({ role: "all" }),
      });
    }
    if (perimeter !== "all") {
      chips.push({
        key: "perimeter",
        label: `Perimeter: ${REGULATORY_PERIMETER_LABELS[perimeter]}`,
        onRemove: () => patchState({ perimeter: "all" }),
      });
    }
    if (jurisdiction !== "all") {
      chips.push({
        key: "jurisdiction",
        label: `Jurisdiction: ${formatJurisdictionLabel(jurisdiction, payload.jurisdictions.find((item) => item.code === jurisdiction)?.name)}`,
        onRemove: () => patchState({ jurisdiction: "all" }),
      });
    }
    if (selectedGroup) {
      chips.push({
        key: "group",
        label: `Group: ${selectedGroup.name}`,
        onRemove: () => patchState({ group: "all" }),
      });
    }
    if (shared) {
      chips.push({
        key: "shared",
        label: "Shared (2+ coins)",
        onRemove: () => patchState({ shared: false }),
      });
    }
    if (includeEmpty) {
      chips.push({
        key: "includeEmpty",
        label: "Including registry-only",
        onRemove: () => patchState({ includeEmpty: false }),
      });
    }
    return chips;
  }, [query, role, perimeter, jurisdiction, payload.jurisdictions, selectedGroup, shared, includeEmpty, patchState]);

  const activeSecondaryFilterCount =
    (role !== "all" ? 1 : 0) +
    (perimeter !== "all" ? 1 : 0) +
    (jurisdiction !== "all" ? 1 : 0) +
    (groupId !== "all" ? 1 : 0) +
    (shared ? 1 : 0) +
    (includeEmpty ? 1 : 0);

  const columns = useMemo<readonly DataTableColumn<DirectorySortKey>[]>(() => {
    const finalColumn: DataTableColumn<DirectorySortKey> =
      tab === "protocols"
        ? {
            id: "scope",
            label: "Feeds & borrow (info)",
            sortKey: "scope",
            className: "text-right",
            title: "Shared oracle feeds and non-scoring borrow-market collateral disclosures",
          }
        : tab === "all"
          ? {
              id: "scope",
              label: "Scope & grades",
              sortKey: "scope",
              className: "text-right",
              title: "Direct custody count, protocol scope, and published V9 Safety Score span",
            }
          : {
              id: "scope",
              label: "Direct custody",
              sortKey: "scope",
              className: "text-right",
              title: "Active coins where this entity is a direct custodian, plus published V9 grade span",
            };

    return [
      {
        id: "name",
        label: tab === "protocols" ? "Protocol / network" : "Entity / protocol",
        sortKey: "name",
      },
      {
        id: "supply",
        label: "Exposed coin supply",
        sortKey: "supply",
        className: "text-right",
        title:
          "Combined supply of directly exposed active coins — non-additive, not custody share; do not sum across rows",
      },
      {
        id: "coins",
        label: "Exposed coins",
        sortKey: "coins",
      },
      {
        id: "perimeter",
        label: "Perimeter & jurisdiction",
        sortKey: "perimeter",
      },
      {
        id: "roles",
        label: "Roles",
      },
      finalColumn,
    ];
  }, [tab]);

  const tabOptions = useMemo(
    () => [
      { value: "counterparties" as const, label: `Counterparties (${tabCounts.counterparties})` },
      { value: "protocols" as const, label: `Protocols (${tabCounts.protocols})` },
      { value: "all" as const, label: `All (${tabCounts.all})` },
    ],
    [tabCounts.all, tabCounts.counterparties, tabCounts.protocols],
  );

  const tabTotalCount =
    tab === "protocols"
      ? tabCounts.protocols
      : tab === "counterparties"
        ? tabCounts.counterparties
        : tabCounts.all;

  const toolbarSlot = (
    <div className="space-y-3 border-b border-border/50 p-4">
      {/* Row 1: Primary tab switch + search input + mobile filter trigger */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <ControlPillToggle
          variant="segmented"
          ariaLabel="Directory scope"
          options={tabOptions}
          value={tab}
          onChange={handleTabChange}
          className="max-w-full flex-wrap"
          buttonClassName="min-h-11 px-3 text-xs sm:min-h-8"
        />

        <div className="flex w-full items-center gap-2 sm:w-auto sm:flex-1 sm:justify-end">
          <div className="relative min-w-0 flex-1 sm:max-w-sm">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <input
              type="search"
              value={query}
              onChange={(event) => patchState({ q: event.target.value })}
              placeholder="Search entity, alias, coin ticker (e.g. USDC), regulator, country..."
              aria-label="Search entities, aliases, coin tickers, regulators, or countries"
              className="pharos-focus-ring h-11 w-full rounded-full border border-border bg-background pl-8 pr-3 text-xs text-foreground placeholder:text-muted-foreground sm:h-8"
            />
          </div>

          <button
            type="button"
            aria-expanded={mobileFiltersOpen}
            onClick={() => setMobileFiltersOpen((prev) => !prev)}
            className={cn(
              "pharos-focus-ring pharos-control-pill min-h-11 shrink-0 gap-1.5 px-3 text-xs sm:hidden",
              (mobileFiltersOpen || activeSecondaryFilterCount > 0) && "pharos-control-pill-active",
            )}
          >
            <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
            <span>
              Filters
              {activeSecondaryFilterCount > 0 ? ` (${activeSecondaryFilterCount} active)` : ""}
            </span>
          </button>
        </div>
      </div>

      {/* Row 2: Role quick pills + toggles + cross-filtered facet comboboxes (collapsible on mobile) */}
      <div className={cn("flex-col gap-2.5", mobileFiltersOpen ? "flex" : "hidden sm:flex")}>
        <div className="flex flex-wrap items-center gap-1.5">
          {quickRoles.map((quickRole) => {
            const active = role === quickRole;
            return (
              <button
                key={quickRole}
                type="button"
                aria-pressed={active}
                onClick={() => patchState({ role: active ? "all" : quickRole })}
                className={cn(
                  "pharos-focus-ring pharos-control-pill min-h-11 px-2.5 text-xs sm:min-h-8",
                  active && "pharos-control-pill-active",
                )}
              >
                {ENTITY_ROLE_LABELS[quickRole]}
              </button>
            );
          })}

          {moreRoleOptions.length > 1 ? (
            <FilterCombobox
              label="More roles"
              value={role !== "all" && !quickRoleSet.has(role) ? role : "all"}
              onValueChange={(next) => patchState({ role: next as EntityRole | "all" })}
              options={moreRoleOptions}
              triggerClassName="pharos-control-pill min-h-11 text-xs sm:min-h-8"
            />
          ) : null}

          <span aria-hidden="true" className="mx-1 hidden h-4 w-px bg-border/70 sm:inline-block" />

          <button
            type="button"
            aria-pressed={shared}
            onClick={() => patchState({ shared: !shared })}
            className={cn(
              "pharos-focus-ring pharos-control-pill min-h-11 px-2.5 text-xs sm:min-h-8",
              shared && "pharos-control-pill-active",
            )}
          >
            Shared (2+ coins)
          </button>

          {hiddenZeroExposureEntries.length > 0 || includeEmpty ? (
            <button
              type="button"
              aria-pressed={includeEmpty}
              onClick={() => patchState({ includeEmpty: !includeEmpty })}
              className={cn(
                "pharos-focus-ring pharos-control-pill min-h-11 px-2.5 text-xs sm:min-h-8",
                includeEmpty && "pharos-control-pill-active",
              )}
            >
              Show registry-only ({hiddenZeroExposureEntries.length})
            </button>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <FilterCombobox
            label="Perimeter"
            value={perimeter}
            onValueChange={(next) => patchState({ perimeter: next as RegulatoryPerimeter | "all" })}
            options={perimeterOptions}
            triggerClassName="pharos-control-pill min-h-11 text-xs sm:min-h-8"
          />
          <FilterCombobox
            label="Jurisdiction"
            value={jurisdiction}
            onValueChange={(next) => patchState({ jurisdiction: next })}
            options={jurisdictionOptions}
            triggerClassName="pharos-control-pill min-h-11 text-xs sm:min-h-8"
          />
          <FilterCombobox
            label="Group"
            value={groupId}
            onValueChange={(next) => patchState({ group: next })}
            options={groupOptions}
            triggerClassName="pharos-control-pill min-h-11 text-xs sm:min-h-8"
          />
        </div>
      </div>

      {/* Row 3: Live count + active filter chips + Reset filters */}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
        <p className="text-xs text-muted-foreground" aria-live="polite">
          <span className="pharos-numeric font-semibold text-foreground">{filteredEntries.length}</span>{" "}
          of <span className="pharos-numeric text-foreground">{tabTotalCount}</span>{" "}
          {tab === "protocols"
            ? "protocols"
            : tab === "counterparties"
              ? "counterparties"
              : "entities & protocols"}
        </p>

        {activeFilterChips.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {activeFilterChips.map((chip) => (
              <button
                key={chip.key}
                type="button"
                aria-label={`Remove ${chip.label} filter`}
                onClick={chip.onRemove}
                className="pharos-focus-ring inline-flex min-h-11 items-center gap-1 rounded-full border border-border/80 bg-muted/45 px-2.5 py-0.5 text-2xs font-medium text-foreground transition-colors hover:border-foreground/40 sm:min-h-8"
              >
                <span>{chip.label}</span>
                <X className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
              </button>
            ))}
            <button
              type="button"
              onClick={resetFilters}
              className="pharos-focus-ring pharos-control-pill min-h-11 px-2.5 text-2xs sm:min-h-8"
            >
              Reset filters
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );

  return (
    <div className="space-y-6">
      <EntityBulkheadHero
        bulkhead={payload.bulkhead}
        activePerimeter={perimeter}
        onSelectPerimeter={handleBulkheadPerimeterSelect}
      />

      <section id="data" tabIndex={-1} aria-label="Data table" className="space-y-4">
        {liveDataNotice ? (
          <p
            role="status"
            className="rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
          >
            {liveDataNotice}
          </p>
        ) : null}

        {selectedGroup ? (
          <div
            role="region"
            aria-label="Corporate group rollup"
            className="pharos-card-shell flex flex-wrap items-start justify-between gap-3 border-l-4 border-l-foreground/45 p-4"
          >
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                <p className="text-sm font-semibold text-foreground">{selectedGroup.name}</p>
                <span className="pharos-numeric text-xs text-muted-foreground">
                  {selectedGroup.memberCount}{" "}
                  {selectedGroup.memberCount === 1 ? "ring-fenced legal entity" : "ring-fenced legal entities"}
                  {!includeEmpty && hiddenGroupMemberCount > 0 ? (
                    <> &middot; {hiddenGroupMemberCount} registry-only hidden</>
                  ) : null}
                </span>
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {selectedGroup.ringFencingNote}
              </p>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              {!includeEmpty && hiddenGroupMemberCount > 0 ? (
                <button
                  type="button"
                  onClick={() => patchState({ includeEmpty: true })}
                  className="pharos-focus-ring pharos-control-pill min-h-11 shrink-0 px-3 text-xs sm:min-h-8"
                >
                  Show registry-only
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => patchState({ group: "all" })}
                className="pharos-focus-ring pharos-control-pill min-h-11 shrink-0 px-3 text-xs sm:min-h-8"
              >
                Clear group
              </button>
            </div>
          </div>
        ) : null}

        <DataTableShell
          tableId="entities-directory-table"
          columns={columns}
          stickyHeader
          striped
          topSlot={toolbarSlot}
          sort={{
            sortKey: table.sortKey,
            sortDirection: table.sortDirection,
            toggleSort: table.toggleSort,
            getAriaSortValue: table.getAriaSortValue,
          }}
          pagination={{
            page: table.effectivePage,
            totalPages: table.totalPages,
            rangeStart: table.rangeStart,
            rangeEnd: table.rangeEnd,
            total: table.totalRows,
            onPrevious: table.onPreviousPage,
            onNext: table.onNextPage,
            noun:
              tab === "protocols"
                ? "protocols"
                : tab === "counterparties"
                  ? "counterparties"
                  : "entities & protocols",
          }}
          tableProps={{ "aria-label": "Canonical stablecoin entities and infrastructure directory" }}
        >
          {table.paginatedRows.length === 0 ? (
            <DataTableEmptyRow colSpan={columns.length}>
              <div className="space-y-3">
                <p className="text-sm text-muted-foreground">
                  No canonical entities match the active filters.
                </p>
                {activeFilterChips.length > 0 ? (
                  <button
                    type="button"
                    onClick={resetFilters}
                    className="pharos-focus-ring pharos-control-pill min-h-11 px-3 text-xs sm:min-h-8"
                  >
                    Reset filters
                  </button>
                ) : null}
              </div>
            </DataTableEmptyRow>
          ) : (
            table.paginatedRows.map((row) => {
              const { entry } = row;
              const orderedRoles =
                role !== "all" && entry.roles.includes(role)
                  ? [role, ...entry.roles.filter((item) => item !== role)]
                  : entry.roles;
              const visibleRoles = orderedRoles.slice(0, 3);
              const extraRoleCount = Math.max(orderedRoles.length - visibleRoles.length, 0);
              const extraCoinCount = Math.max(entry.activeDirectCoinCount - row.previewCoins.length, 0);
              const hasActiveCoins = entry.activeDirectCoinCount > 0;
              const supplyNullLabel = !hasActiveCoins
                ? "No direct active coins"
                : supplyFetchFailed && !hasSupplyData
                  ? "Live supply failed"
                  : "Unavailable";
              const probableCustodyCount = Math.max(
                entry.activeDirectCustodianCoinCount - entry.activeVerifiedDirectCustodianCoinCount,
                0,
              );

              return (
                <TableRow key={entry.id}>
                  {/* 1. Entity / protocol */}
                  <TableCell className="max-w-[11rem] sm:max-w-xs">
                    <div className="min-w-0 space-y-0.5">
                      <Link
                        href={entry.href}
                        prefetch={false}
                        className="pharos-focus-ring inline-flex min-h-11 max-w-full items-center gap-1.5 rounded-sm font-medium text-foreground hover:text-brand-accent-text hover:underline sm:min-h-8"
                      >
                        <EntityKindRoleIcon entry={entry} />
                        <span className="min-w-0 truncate" title={entry.displayName}>
                          {entry.displayName}
                        </span>
                      </Link>
                      {entry.legalName !== entry.displayName ? (
                        <p className="truncate text-2xs text-muted-foreground" title={entry.legalName}>
                          {entry.legalName}
                        </p>
                      ) : null}
                      {entry.corporateGroupId && entry.corporateGroupName ? (
                        <div>
                          <button
                            type="button"
                            aria-label={`Filter by corporate group ${entry.corporateGroupName}`}
                            onClick={() => patchState({ group: entry.corporateGroupId! })}
                            className="pharos-focus-ring inline-flex min-h-11 items-center rounded-sm border border-border/60 bg-muted/35 px-2 py-0.5 text-3xs font-medium text-muted-foreground transition-colors hover:border-foreground/40 hover:text-foreground sm:min-h-8"
                          >
                            {entry.corporateGroupName}
                          </button>
                        </div>
                      ) : null}
                    </div>
                  </TableCell>

                  {/* 2. Exposed coin supply */}
                  <TableCell className="text-right">
                    <div className="flex flex-col items-end">
                      {isSupplyLoading && hasActiveCoins ? (
                        <span
                          data-nosnippet
                          className="inline-block h-4 w-16 animate-pulse rounded-sm bg-muted align-middle"
                          aria-label="Loading live supply"
                        />
                      ) : row.supplyUsd === null ? (
                        <>
                          <span
                            className="pharos-numeric text-xs font-semibold text-muted-foreground"
                            title={supplyNullLabel}
                          >
                            —<span className="sr-only">{supplyNullLabel}</span>
                          </span>
                          {row.hasPartialChainSupply ? (
                            <span
                              className="pharos-numeric text-3xs text-muted-foreground"
                              title="Partial-chain observations are excluded from the complete exposed supply total"
                            >
                              {row.supplyCompleteCount}/{row.supplyTotalCount} complete (partial)
                            </span>
                          ) : null}
                        </>
                      ) : (
                        <>
                          <span className="pharos-numeric text-xs font-semibold text-foreground">
                            {formatCurrency(row.supplyUsd)}
                          </span>
                          {row.partialCoverage ? (
                            <span
                              className="pharos-numeric text-3xs text-muted-foreground"
                              title="Partial coverage: only active coins with complete chain supply are summed"
                            >
                              {row.supplyCompleteCount}/{row.supplyTotalCount} complete
                            </span>
                          ) : null}
                        </>
                      )}
                    </div>
                  </TableCell>

                  {/* 3. Exposed coins */}
                  <TableCell>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="pharos-numeric text-xs font-semibold text-foreground">
                        {entry.activeDirectCoinCount}
                        {entry.totalDirectCoinCount > entry.activeDirectCoinCount ? (
                          <span className="font-normal text-muted-foreground">
                            /{entry.totalDirectCoinCount}
                          </span>
                        ) : null}
                      </span>
                      {row.previewCoins.map((coin) => (
                        <span
                          key={coin.coinId}
                          title={coin.name}
                          className="inline-flex items-center gap-1 rounded-full border border-border/60 bg-background px-1.5 py-0.5 text-3xs font-medium text-foreground"
                        >
                          <StablecoinLogo
                            src={getLogoSrc(logosById, coin.coinId)}
                            name={coin.name}
                            size={16}
                          />
                          <span>{coin.symbol}</span>
                        </span>
                      ))}
                      {extraCoinCount > 0 ? (
                        <span className="pharos-numeric text-3xs text-muted-foreground">
                          +{extraCoinCount}
                        </span>
                      ) : null}
                    </div>
                  </TableCell>

                  {/* 4. Perimeter & jurisdiction */}
                  <TableCell>
                    <div className="space-y-1">
                      <span className="inline-flex rounded-sm border border-border/70 bg-muted/40 px-1.5 py-0.5 text-2xs font-medium text-foreground">
                        {REGULATORY_PERIMETER_LABELS[entry.regulatoryPerimeter]}
                      </span>
                      <p className="text-2xs text-muted-foreground">
                        {formatJurisdictionLabel(entry.jurisdiction, entry.jurisdictionName)}
                      </p>
                    </div>
                  </TableCell>

                  {/* 5. Roles */}
                  <TableCell>
                    <div className="flex flex-wrap items-center gap-1">
                      {visibleRoles.map((item) => (
                        <span
                          key={item}
                          className="rounded-sm border border-border/60 bg-muted/40 px-1.5 py-0.5 text-3xs font-medium text-foreground"
                        >
                          {ENTITY_ROLE_LABELS[item]}
                        </span>
                      ))}
                      {extraRoleCount > 0 ? (
                        <span className="pharos-numeric text-3xs text-muted-foreground">
                          +{extraRoleCount}
                        </span>
                      ) : null}
                    </div>
                  </TableCell>

                  {/* 6. Tab-adaptive final column */}
                  <TableCell className="text-right">
                    {tab === "protocols" ? (
                      <div className="flex flex-col items-end gap-0.5">
                        <span className="pharos-numeric text-xs font-medium text-foreground">
                          {entry.sharedOracleFeedCount} feeds
                        </span>
                        <span className="pharos-numeric text-2xs text-muted-foreground">
                          {entry.activeBorrowMarketCoinCount} borrow (info)
                        </span>
                      </div>
                    ) : tab === "all" && entry.kind === "protocol-network" ? (
                      <div className="flex flex-col items-end gap-1">
                        <span className="pharos-numeric text-2xs text-foreground">
                          {entry.sharedOracleFeedCount} feeds &middot; {entry.activeBorrowMarketCoinCount}{" "}
                          borrow (info)
                        </span>
                        <GradeSpanPill
                          span={row.gradeSpan}
                          isLoading={isGradesLoading}
                          hasActiveCoins={hasActiveCoins}
                        />
                      </div>
                    ) : (
                      <div className="flex flex-col items-end gap-1">
                        <div className="flex items-center justify-end gap-1.5">
                          <span className="pharos-numeric text-xs font-semibold text-foreground">
                            {entry.activeDirectCustodianCoinCount}
                          </span>
                          <GradeSpanPill
                            span={row.gradeSpan}
                            isLoading={isGradesLoading}
                            hasActiveCoins={hasActiveCoins}
                          />
                        </div>
                        {probableCustodyCount > 0 ? (
                          <span className="pharos-numeric text-3xs text-muted-foreground">
                            {entry.activeVerifiedDirectCustodianCoinCount} verified &middot;{" "}
                            {probableCustodyCount} probable
                          </span>
                        ) : null}
                        {entry.activeDirectCustodianExplicitShareCount > 0 ? (
                          <span className="pharos-numeric text-3xs text-muted-foreground">
                            {entry.activeDirectCustodianExplicitShareCount} explicit{" "}
                            {entry.activeDirectCustodianExplicitShareCount === 1 ? "share" : "shares"}
                          </span>
                        ) : null}
                      </div>
                    )}
                  </TableCell>
                </TableRow>
              );
            })
          )}
        </DataTableShell>

        {!includeEmpty && hiddenZeroExposureEntries.length > 0 ? (
          <DisclosurePanel
            variant="inset"
            summary={`Registry-only entities with no active coin exposure (${hiddenZeroExposureEntries.length})`}
          >
            <p className="mb-3 text-xs text-muted-foreground">
              Canonical legal entities tracked for ring-fencing, corporate group disambiguation, or
              indirect/historical references. Hidden from the default table view unless{" "}
              <button
                type="button"
                onClick={() => patchState({ includeEmpty: true })}
                className="pharos-focus-ring rounded-sm font-medium text-brand-accent-text underline underline-offset-4"
              >
                Show registry-only
              </button>{" "}
              is enabled.
            </p>
            <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {hiddenZeroExposureEntries.map((entry) => (
                <li key={entry.id}>
                  <Link
                    href={entry.href}
                    prefetch={false}
                    className="pharos-focus-ring flex items-baseline justify-between gap-2 rounded-md border border-border/60 bg-background/60 px-3 py-2 text-xs transition-colors hover:border-foreground/40"
                  >
                    <span className="min-w-0 truncate font-medium text-foreground">
                      {entry.displayName}
                    </span>
                    <span className="pharos-numeric shrink-0 text-3xs text-muted-foreground">
                      {entry.jurisdiction}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          </DisclosurePanel>
        ) : null}
      </section>
    </div>
  );
}
