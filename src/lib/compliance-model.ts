import complianceAsset from "@shared/data/stablecoins/coins.compliance.generated.json";
import { GENIUS_REGIME_STATE, isGeniusRegimeEffective } from "@shared/lib/compliance-regime-state";
import { CLIENT_TRACKED_STABLECOINS } from "@shared/lib/stablecoins/client-registry";
import {
  isActiveStablecoinMeta,
  isDelistedStablecoinMeta,
  isFrozenStablecoinMeta,
  isPreLaunchStablecoinMeta,
} from "@shared/lib/stablecoins/status";
import { GENIUS_AUTHORIZATION_STATUS_BADGE_STYLES } from "@shared/lib/genius";
import {
  GENIUS_AUTHORIZATION_STATUS_VALUES,
  MICA_STATUS_VALUES,
  MICA_TOKEN_TYPE_VALUES,
} from "@shared/types/compliance-vocabulary";
import type {
  GeniusApplicability,
  GeniusAuthorizationStatus,
  GeniusDaspOfferSaleStatus,
  GeniusEnforcementStatus,
  GeniusForeignExceptionStatus,
  GeniusIssuerPathway,
  GeniusPrimaryFederalRegulator,
  MicaStatus,
  MicaTokenType,
} from "@shared/types/compliance-vocabulary";
import type {
  MicaProfile,
} from "@shared/types/stablecoin-meta-compliance-schemas";
import type {
  PegCurrency,
} from "@shared/types/core";
import type {
  StablecoinLink,
} from "@shared/types/stablecoin-meta-primitives";
import type {
  StablecoinMeta,
} from "@shared/types/stablecoin-meta-schemas";
import { formatReserveReportNote } from "@/lib/regulatory-standing";

import type { GeniusComplianceSummary } from "@shared/types/stablecoin-client-meta";

interface ComplianceProjectionEntry {
  id: string;
  mica?: MicaProfile;
  micaAuthorizedEntityId?: string;
  genius?: GeniusComplianceSummary;
  geniusIssuerEntityId?: string;
  proofOfReserves?: Pick<NonNullable<StablecoinMeta["proofOfReserves"]>, "latestReport">;
}

const MICA_COMPLIANCE_PROFILE_BY_ID = new Map(
  (complianceAsset as ComplianceProjectionEntry[])
    .filter((entry) => entry.mica != null)
    .map((entry) => [entry.id, entry] as const),
);

const GENIUS_COMPLIANCE_PROFILE_BY_ID = new Map(
  (complianceAsset as ComplianceProjectionEntry[])
    .filter((entry) => entry.genius != null)
    .map((entry) => [entry.id, entry] as const),
);

export const COMPLIANCE_REGIME_VALUES = ["all", "mica", "genius"] as const;
export type ComplianceRegimeFilter = (typeof COMPLIANCE_REGIME_VALUES)[number];
export type ComplianceStatusFilter = MicaStatus | GeniusAuthorizationStatus | "all";

interface BaseComplianceRow {
  id: string;
  name: string;
  symbol: string;
  peg: PegCurrency;
}

export interface MicaComplianceRow extends BaseComplianceRow {
  regime: "mica";
  status: MicaStatus;
  tokenType?: MicaTokenType;
  authorizationType?: MicaProfile["authorizationType"];
  competentAuthority?: string;
  authorizedEntity?: string;
  authorizedEntityId?: string;
  significant: boolean;
  references: StablecoinLink[];
}

export interface GeniusComplianceRow extends BaseComplianceRow {
  regime: "genius";
  status: GeniusAuthorizationStatus;
  applicability: GeniusApplicability;
  issuerPathway: GeniusIssuerPathway;
  issuerEntity?: string;
  issuerEntityId?: string;
  issuerDomicile?: string;
  licensingRegulator?: string;
  primaryFederalRegulator?: GeniusPrimaryFederalRegulator;
  stateRegulator?: string;
  foreignExceptionStatus?: GeniusForeignExceptionStatus;
  enforcementStatus?: GeniusEnforcementStatus;
  daspOfferSaleStatus?: GeniusDaspOfferSaleStatus;
  hasAnyDisclosure: boolean;
  /** Tri-state: undefined is no record, never a reviewed absence. */
  reserveDisclosurePresent?: boolean;
  reserveDisclosureUrl?: string;
  redemptionPolicyPresent: boolean;
  monthlyAttestationPresent: boolean;
  /** Tri-state recorded findings: undefined is no record, never a reviewed absence. */
  redemptionPolicyRecorded?: boolean;
  monthlyAttestationRecorded?: boolean;
  reserveReportNote?: string;
  /** Summary review date from the eager compliance projection; the sole date owner for the closed fold. */
  reviewedAt?: string;
}

export type ComplianceRow = MicaComplianceRow | GeniusComplianceRow;

export interface ComplianceFilters {
  regime: ComplianceRegimeFilter;
  status: ComplianceStatusFilter;
  tokenType: MicaTokenType | "all";
  peg: PegCurrency | "all";
  search: string;
}

export interface ComplianceViewModel {
  rows: ComplianceRow[];
  watchRows: ComplianceRow[];
  /** Rows in the selected regime before status, token-type, peg, or search filtering. */
  regimeTotal: number;
  totalTracked: number;
  isGeniusEffective: boolean;
}

export interface ComplianceOverviewRow extends BaseComplianceRow {
  mica?: { status: MicaStatus };
  genius?: { status: GeniusAuthorizationStatus; inWatch: boolean };
}

export interface ComplianceStatusBand {
  status: MicaStatus | GeniusAuthorizationStatus;
  label: string;
  rows: ComplianceRow[];
  collapsedByDefault: boolean;
}

export interface ComplianceStatusDistribution {
  mica: { status: MicaStatus; count: number }[];
  genius: { status: GeniusAuthorizationStatus; count: number }[];
}

export const MICA_STATUS_DISPLAY_ORDER: MicaStatus[] = [
  "authorized",
  "pending",
  "transitional",
  "non-compliant",
  "out-of-scope",
];

export const GENIUS_STATUS_DISPLAY_ORDER: GeniusAuthorizationStatus[] = [
  "ppsi-approved",
  "state-qualified",
  "official-application-pending",
  "issuer-announced-intent",
  "no-public-authorization-found",
  "unknown",
  "not-applicable",
];

/** Reviewed GENIUS legal outcomes; never folded into pre-approval intent signals. */
const GENIUS_APPROVAL_STATUSES: readonly string[] = ["ppsi-approved", "state-qualified"];
const GENIUS_INTENT_STATUSES: readonly string[] = ["official-application-pending", "issuer-announced-intent"];

export const isGeniusSignalStatus = (status: string) =>
  GENIUS_APPROVAL_STATUSES.includes(status) || GENIUS_INTENT_STATUSES.includes(status);

/** GENIUS hub copy counts: reviewed approvals apart from issuer or filing signals. */
export function countGeniusSignals(rows: readonly { status: string }[]): { approved: number; intent: number } {
  return {
    approved: rows.filter((row) => GENIUS_APPROVAL_STATUSES.includes(row.status)).length,
    intent: rows.filter((row) => GENIUS_INTENT_STATUSES.includes(row.status)).length,
  };
}

export const COMPLIANCE_REGIME_FILTER_OPTIONS: { value: ComplianceRegimeFilter; label: string }[] = [
  { value: "all", label: "All regimes" },
  { value: "mica", label: "MiCA" },
  { value: "genius", label: "GENIUS" },
];

export const MICA_STATUS_FILTER_OPTIONS: { value: MicaStatus | "all"; label: string }[] = [
  { value: "all", label: "All statuses" },
  { value: "authorized", label: "Authorized" },
  { value: "pending", label: "Pending" },
  { value: "transitional", label: "Transitional" },
  { value: "non-compliant", label: "Non-Compliant" },
  { value: "out-of-scope", label: "Out of Scope" },
];

export const GENIUS_STATUS_FILTER_OPTIONS: { value: GeniusAuthorizationStatus | "all"; label: string }[] = [
  { value: "all", label: "All statuses" },
  ...GENIUS_STATUS_DISPLAY_ORDER.map((value) => ({
    value,
    label: GENIUS_AUTHORIZATION_STATUS_BADGE_STYLES[value].label,
  })),
];

export const MICA_TOKEN_TYPE_FILTER_OPTIONS: { value: MicaTokenType | "all"; label: string }[] = [
  { value: "all", label: "All types" },
  { value: "EMT", label: "EMT" },
  { value: "ART", label: "ART" },
];

export function isMicaStatus(value: string): value is MicaStatus {
  return (MICA_STATUS_VALUES as readonly string[]).includes(value);
}

export function isGeniusAuthorizationStatus(value: string): value is GeniusAuthorizationStatus {
  return (GENIUS_AUTHORIZATION_STATUS_VALUES as readonly string[]).includes(value);
}

export function normalizeComplianceRegimeFilter(value: string): ComplianceRegimeFilter {
  return (COMPLIANCE_REGIME_VALUES as readonly string[]).includes(value)
    ? (value as ComplianceRegimeFilter)
    : "all";
}

export function normalizeComplianceStatusFilter(
  value: string,
  regime: ComplianceRegimeFilter = "all",
): ComplianceStatusFilter {
  if (value === "all") return "all";
  if (regime === "mica") return isMicaStatus(value) ? value : "all";
  if (regime === "genius") return isGeniusAuthorizationStatus(value) ? value : "all";
  if (isMicaStatus(value) || isGeniusAuthorizationStatus(value)) return value;
  return "all";
}

export function normalizeMicaTokenTypeFilter(value: string): MicaTokenType | "all" {
  return value !== "all" && (MICA_TOKEN_TYPE_VALUES as readonly string[]).includes(value)
    ? (value as MicaTokenType)
    : "all";
}

function buildMicaRow(
  meta: (typeof CLIENT_TRACKED_STABLECOINS)[number],
  mica: MicaProfile,
  authorizedEntityId?: string,
): MicaComplianceRow {
  return {
    regime: "mica",
    id: meta.id,
    name: meta.name,
    symbol: meta.symbol,
    peg: meta.flags.pegCurrency,
    status: mica.status,
    tokenType: mica.tokenType,
    authorizationType: mica.authorizationType,
    competentAuthority: mica.competentAuthority,
    authorizedEntity: mica.authorizedEntity,
    authorizedEntityId,
    significant: mica.significant ?? false,
    references: mica.references ?? [],
  };
}

function buildGeniusRow(
  meta: (typeof CLIENT_TRACKED_STABLECOINS)[number],
  genius: GeniusComplianceSummary,
  report: NonNullable<StablecoinMeta["proofOfReserves"]>["latestReport"],
  issuerEntityId?: string,
): GeniusComplianceRow {
  const reserveReportNote = formatReserveReportNote(report);
  return {
    regime: "genius",
    id: meta.id,
    name: meta.name,
    symbol: meta.symbol,
    peg: meta.flags.pegCurrency,
    status: genius.authorizationStatus,
    applicability: genius.applicability,
    issuerPathway: genius.issuerPathway,
    issuerEntity: genius.issuerEntity,
    issuerEntityId,
    issuerDomicile: genius.issuerDomicile,
    licensingRegulator: genius.licensingRegulator,
    primaryFederalRegulator: genius.primaryFederalRegulator,
    stateRegulator: genius.stateRegulator,
    foreignExceptionStatus: genius.foreignExceptionStatus,
    enforcementStatus: genius.enforcementStatus,
    daspOfferSaleStatus: genius.daspOfferSaleStatus,
    hasAnyDisclosure: Boolean(
      genius.reserveDisclosurePresent ||
        genius.reserveDisclosureUrl ||
        genius.redemptionPolicyPresent ||
        genius.monthlyAttestationPresent,
    ),
    reserveDisclosurePresent: genius.reserveDisclosurePresent,
    reserveDisclosureUrl: genius.reserveDisclosureUrl,
    redemptionPolicyPresent: genius.redemptionPolicyPresent ?? false,
    monthlyAttestationPresent: genius.monthlyAttestationPresent ?? false,
    redemptionPolicyRecorded: genius.redemptionPolicyPresent,
    monthlyAttestationRecorded: genius.monthlyAttestationPresent,
    reserveReportNote,
    reviewedAt: genius.reviewedAt,
  };
}

interface AllComplianceRows {
  rows: ComplianceRow[];
  watchRows: ComplianceRow[];
  geniusEffective: boolean;
  /** MiCA rows outside the active main table: never merged into `rows` or `watchRows`. */
  micaPreLaunchRows: MicaComplianceRow[];
  micaInactiveRows: MicaComplianceRow[];
}

function buildAllComplianceRows(): AllComplianceRows {
  const rows: ComplianceRow[] = [];
  const watchRows: ComplianceRow[] = [];
  const micaPreLaunchRows: MicaComplianceRow[] = [];
  const micaInactiveRows: MicaComplianceRow[] = [];
  const geniusEffective = isGeniusRegimeEffective(GENIUS_REGIME_STATE);

  for (const meta of CLIENT_TRACKED_STABLECOINS) {
    const micaEntry = MICA_COMPLIANCE_PROFILE_BY_ID.get(meta.id);
    if (micaEntry?.mica) {
      const micaRow = buildMicaRow(meta, micaEntry.mica, micaEntry.micaAuthorizedEntityId);
      // Quarantined assets stay out of every compliance surface (R8).
      if (isActiveStablecoinMeta(meta)) rows.push(micaRow);
      else if (isPreLaunchStablecoinMeta(meta)) micaPreLaunchRows.push(micaRow);
      else if (isFrozenStablecoinMeta(meta) || isDelistedStablecoinMeta(meta)) micaInactiveRows.push(micaRow);
    }

    const entry = GENIUS_COMPLIANCE_PROFILE_BY_ID.get(meta.id);
    if (!entry?.genius || (meta.status !== "pre-launch" && !isActiveStablecoinMeta(meta))) continue;
    const geniusRow = buildGeniusRow(
      meta,
      entry.genius,
      entry.proofOfReserves?.latestReport,
      entry.geniusIssuerEntityId,
    );
    if (geniusEffective && isActiveStablecoinMeta(meta)) {
      rows.push(geniusRow);
    } else {
      watchRows.push(geniusRow);
    }
  }

  return { rows, watchRows, geniusEffective, micaPreLaunchRows, micaInactiveRows };
}

function matchesFilters(row: ComplianceRow, filters: ComplianceFilters, q: string): boolean {
  if (filters.regime !== "all" && row.regime !== filters.regime) return false;
  if (filters.status !== "all" && row.status !== filters.status) return false;
  if (filters.tokenType !== "all" && (row.regime !== "mica" || row.tokenType !== filters.tokenType)) return false;
  if (filters.peg !== "all" && row.peg !== filters.peg) return false;
  if (q && !buildSearchText(row).includes(q)) return false;
  return true;
}

function buildSearchText(row: ComplianceRow): string {
  const fields: (string | undefined)[] = [row.name, row.symbol, row.peg, row.status];
  if (row.regime === "mica") {
    fields.push(row.tokenType, row.authorizationType, row.competentAuthority, row.authorizedEntity);
  } else {
    fields.push(
      row.applicability,
      row.issuerPathway,
      row.issuerEntity,
      row.issuerDomicile,
      row.licensingRegulator,
      row.primaryFederalRegulator,
      row.stateRegulator,
    );
  }
  return fields.filter(Boolean).join(" ").toLowerCase();
}

function sortComplianceRows(a: ComplianceRow, b: ComplianceRow): number {
  if (a.regime !== b.regime) return a.regime === "mica" ? -1 : 1;

  const statusDelta = a.regime === "mica" && b.regime === "mica"
    ? MICA_STATUS_DISPLAY_ORDER.indexOf(a.status) - MICA_STATUS_DISPLAY_ORDER.indexOf(b.status)
    : GENIUS_STATUS_DISPLAY_ORDER.indexOf(a.status as GeniusAuthorizationStatus) -
      GENIUS_STATUS_DISPLAY_ORDER.indexOf(b.status as GeniusAuthorizationStatus);
  if (statusDelta !== 0) return statusDelta;
  return a.symbol.localeCompare(b.symbol);
}

function getOverviewStatusRank(row: ComplianceOverviewRow): number {
  return Math.min(
    row.mica ? MICA_STATUS_DISPLAY_ORDER.indexOf(row.mica.status) : Number.POSITIVE_INFINITY,
    row.genius ? GENIUS_STATUS_DISPLAY_ORDER.indexOf(row.genius.status) : Number.POSITIVE_INFINITY,
  );
}

export function buildComplianceOverviewModel(filters: { peg: PegCurrency | "all"; search: string }): {
  rows: ComplianceOverviewRow[];
  totalCoins: number;
} {
  const all = buildAllComplianceRows();
  const byId = new Map<string, { overview: ComplianceOverviewRow; searchRows: ComplianceRow[] }>();
  const watchIds = new Set(all.watchRows.map((row) => row.id));

  for (const row of [...all.rows, ...all.watchRows]) {
    const entry = byId.get(row.id) ?? {
      overview: {
        id: row.id,
        name: row.name,
        symbol: row.symbol,
        peg: row.peg,
      },
      searchRows: [],
    };
    if (row.regime === "mica") {
      entry.overview.mica = { status: row.status };
    } else {
      entry.overview.genius = { status: row.status, inWatch: watchIds.has(row.id) };
    }
    entry.searchRows.push(row);
    byId.set(row.id, entry);
  }

  const q = filters.search.toLowerCase().trim();
  const rows = [...byId.values()]
    .filter(({ overview, searchRows }) =>
      (filters.peg === "all" || overview.peg === filters.peg) &&
      (!q || searchRows.some((row) => buildSearchText(row).includes(q))))
    .map(({ overview }) => overview)
    .sort((a, b) => getOverviewStatusRank(a) - getOverviewStatusRank(b) || a.symbol.localeCompare(b.symbol));

  return { rows, totalCoins: byId.size };
}

export function groupComplianceRowsIntoBands(
  rows: readonly ComplianceRow[],
  regime: "mica" | "genius",
): ComplianceStatusBand[] {
  const displayOrder = regime === "mica" ? MICA_STATUS_DISPLAY_ORDER : GENIUS_STATUS_DISPLAY_ORDER;
  const filterOptions = regime === "mica" ? MICA_STATUS_FILTER_OPTIONS : GENIUS_STATUS_FILTER_OPTIONS;
  const collapsedStatuses = regime === "mica"
    ? new Set<MicaStatus | GeniusAuthorizationStatus>(["out-of-scope"])
    : new Set<MicaStatus | GeniusAuthorizationStatus>([
        "no-public-authorization-found",
        "not-applicable",
        "unknown",
      ]);

  return displayOrder.flatMap((status) => {
    const statusRows = rows.filter((row) => row.regime === regime && row.status === status);
    if (statusRows.length === 0) return [];
    const label = filterOptions.find((option) => option.value === status)?.label;
    if (!label) return [];
    return [{ status, label, rows: statusRows, collapsedByDefault: collapsedStatuses.has(status) }];
  });
}

export function buildComplianceStatusDistribution(): ComplianceStatusDistribution {
  const { rows, watchRows } = buildAllComplianceRows();
  const all = [...rows, ...watchRows];

  return {
    mica: MICA_STATUS_DISPLAY_ORDER.flatMap((status) => {
      const count = all.filter((row) => row.regime === "mica" && row.status === status).length;
      return count > 0 ? [{ status, count }] : [];
    }),
    genius: GENIUS_STATUS_DISPLAY_ORDER.flatMap((status) => {
      const count = all.filter((row) => row.regime === "genius" && row.status === status).length;
      return count > 0 ? [{ status, count }] : [];
    }),
  };
}

export interface ComplianceSummary {
  micaAuthorized: number;
  micaAssessed: number;
  geniusTracked: number;
  assessedRegimeRows: number;
  micaAuthorizedPct: number;
}

export function buildComplianceSummary(): ComplianceSummary {
  const { rows, watchRows } = buildAllComplianceRows();
  const all = [...rows, ...watchRows];
  const micaRows = all.filter((row) => row.regime === "mica");
  const micaAssessed = micaRows.length;
  const micaAuthorized = micaRows.filter((row) => row.status === "authorized").length;
  const geniusTracked = all.filter((row) => row.regime === "genius").length;
  return {
    micaAuthorized,
    micaAssessed,
    geniusTracked,
    assessedRegimeRows: all.length,
    micaAuthorizedPct: micaAssessed > 0 ? Math.round((micaAuthorized / micaAssessed) * 100) : 0,
  };
}

export function buildComplianceViewModel(filters: ComplianceFilters): ComplianceViewModel {
  const all = buildAllComplianceRows();
  const q = filters.search.toLowerCase().trim();

  const rows = all.rows.filter((row) => matchesFilters(row, filters, q)).sort(sortComplianceRows);
  const watchRows = all.watchRows.filter((row) => matchesFilters(row, filters, q)).sort(sortComplianceRows);
  const regimeRows = filters.regime === "all"
    ? all.rows.length + all.watchRows.length
    : all.rows.filter((row) => row.regime === filters.regime).length +
      all.watchRows.filter((row) => row.regime === filters.regime).length;

  return {
    rows,
    watchRows,
    regimeTotal: regimeRows,
    totalTracked: all.rows.length + all.watchRows.length,
    isGeniusEffective: all.geniusEffective,
  };
}

/**
 * Lifecycle partition behind the dedicated regime hubs. MiCA `active` and the
 * GENIUS `main`/`watch` split are exactly the workbench's partition; MiCA
 * pre-launch and frozen/delisted rows are separate lifecycle groups that never
 * enter the active counts.
 */
export interface ComplianceLifecyclePartition {
  mica: { active: MicaComplianceRow[]; preLaunch: MicaComplianceRow[]; inactive: MicaComplianceRow[] };
  genius: { main: GeniusComplianceRow[]; watch: GeniusComplianceRow[]; isGeniusEffective: boolean };
}

export function buildComplianceLifecyclePartition(): ComplianceLifecyclePartition {
  const all = buildAllComplianceRows();
  const sorted = <T extends ComplianceRow>(rows: readonly ComplianceRow[], regime: T["regime"]) =>
    rows.filter((row): row is T => row.regime === regime).sort(sortComplianceRows);
  return {
    mica: {
      active: sorted<MicaComplianceRow>(all.rows, "mica"),
      preLaunch: [...all.micaPreLaunchRows].sort(sortComplianceRows),
      inactive: [...all.micaInactiveRows].sort(sortComplianceRows),
    },
    genius: {
      main: sorted<GeniusComplianceRow>(all.rows, "genius"),
      watch: sorted<GeniusComplianceRow>(all.watchRows, "genius"),
      isGeniusEffective: all.geniusEffective,
    },
  };
}
