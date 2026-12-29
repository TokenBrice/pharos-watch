/**
 * Client-safe compliance view-model types, filter constants, normalizers, and
 * pure row filtering/grouping helpers.
 *
 * Intentionally free of `coins.compliance.generated.json` and
 * `CLIENT_TRACKED_STABLECOINS` imports so eager `/compliance/` entry chunks
 * and leaf presentation components stay free of the raw compliance JSON while
 * the lazy (`ssr: false`) workbench builds the dataset once on mount.
 */

import { GENIUS_AUTHORIZATION_STATUS_BADGE_STYLES } from "@shared/lib/genius";
import {
  GENIUS_AUTHORIZATION_STATUS_VALUES,
  MICA_STATUS_VALUES,
  MICA_TOKEN_TYPE_VALUES,
  type GeniusApplicability,
  type GeniusAuthorizationStatus,
  type GeniusDaspOfferSaleStatus,
  type GeniusEnforcementStatus,
  type GeniusForeignExceptionStatus,
  type GeniusIssuerPathway,
  type GeniusPrimaryFederalRegulator,
  type MicaStatus,
  type MicaTokenType,
} from "@shared/types/compliance-vocabulary";
import type { MicaProfile } from "@shared/types/stablecoin-meta-compliance-schemas";
import type { PegCurrency } from "@shared/types/core";
import type { StablecoinLink } from "@shared/types/stablecoin-meta-primitives";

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

/** Prebuilt workbench dataset memoized once inside the lazy `/compliance/` client workbench. */
export interface ComplianceWorkbenchDataset {
  rows: ComplianceRow[];
  watchRows: ComplianceRow[];
  isGeniusEffective: boolean;
}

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

export interface ComplianceSummary {
  micaAuthorized: number;
  micaAssessed: number;
  geniusTracked: number;
  assessedRegimeRows: number;
  micaAuthorizedPct: number;
}

export interface ComplianceLifecyclePartition {
  mica: { active: MicaComplianceRow[]; preLaunch: MicaComplianceRow[]; inactive: MicaComplianceRow[] };
  genius: { main: GeniusComplianceRow[]; watch: GeniusComplianceRow[]; isGeniusEffective: boolean };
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

function matchesFilters(row: ComplianceRow, filters: ComplianceFilters, q: string): boolean {
  if (filters.regime !== "all" && row.regime !== filters.regime) return false;
  if (filters.status !== "all" && row.status !== filters.status) return false;
  if (filters.tokenType !== "all" && (row.regime !== "mica" || row.tokenType !== filters.tokenType)) return false;
  if (filters.peg !== "all" && row.peg !== filters.peg) return false;
  if (q && !buildSearchText(row).includes(q)) return false;
  return true;
}

export function sortComplianceRows(a: ComplianceRow, b: ComplianceRow): number {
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

export function filterComplianceOverviewModel(
  dataset: ComplianceWorkbenchDataset,
  filters: { peg: PegCurrency | "all"; search: string },
): {
  rows: ComplianceOverviewRow[];
  totalCoins: number;
} {
  const byId = new Map<string, { overview: ComplianceOverviewRow; searchRows: ComplianceRow[] }>();
  const watchIds = new Set(dataset.watchRows.map((row) => row.id));

  for (const row of [...dataset.rows, ...dataset.watchRows]) {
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

export function filterComplianceViewModel(
  dataset: ComplianceWorkbenchDataset,
  filters: ComplianceFilters,
): ComplianceViewModel {
  const q = filters.search.toLowerCase().trim();

  const rows = dataset.rows.filter((row) => matchesFilters(row, filters, q)).sort(sortComplianceRows);
  const watchRows = dataset.watchRows.filter((row) => matchesFilters(row, filters, q)).sort(sortComplianceRows);
  const regimeRows = filters.regime === "all"
    ? dataset.rows.length + dataset.watchRows.length
    : dataset.rows.filter((row) => row.regime === filters.regime).length +
      dataset.watchRows.filter((row) => row.regime === filters.regime).length;

  return {
    rows,
    watchRows,
    regimeTotal: regimeRows,
    totalTracked: dataset.rows.length + dataset.watchRows.length,
    isGeniusEffective: dataset.isGeniusEffective,
  };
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
