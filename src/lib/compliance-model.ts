import { COMPLIANCE_BY_ID } from "@shared/lib/stablecoins/compliance-registry";
import { GENIUS_REGIME_STATE, isGeniusRegimeEffective } from "@shared/lib/compliance-regime-state";
import { CLIENT_TRACKED_STABLECOINS } from "@shared/lib/stablecoins/client-registry";
import {
  isActiveStablecoinMeta,
  isDelistedStablecoinMeta,
  isFrozenStablecoinMeta,
  isPreLaunchStablecoinMeta,
} from "@shared/lib/stablecoins/status";
import type { MicaProfile } from "@shared/types/stablecoin-meta-compliance-schemas";
import type { PegCurrency } from "@shared/types/core";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import type { GeniusComplianceSummary } from "@shared/types/stablecoin-client-meta";
import { formatReserveReportNote } from "@/lib/regulatory-standing";
import {
  GENIUS_STATUS_DISPLAY_ORDER,
  MICA_STATUS_DISPLAY_ORDER,
  filterComplianceOverviewModel,
  filterComplianceViewModel,
  sortComplianceRows,
  type ComplianceFilters,
  type ComplianceLifecyclePartition,
  type ComplianceOverviewRow,
  type ComplianceRow,
  type ComplianceStatusDistribution,
  type ComplianceSummary,
  type ComplianceViewModel,
  type ComplianceWorkbenchDataset,
  type GeniusComplianceRow,
  type MicaComplianceRow,
} from "@/lib/compliance-view-model";

export * from "@/lib/compliance-view-model";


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
    const entry = COMPLIANCE_BY_ID.get(meta.id);
    if (entry?.mica) {
      const micaRow = buildMicaRow(meta, entry.mica, entry.micaAuthorizedEntityId);
      // Quarantined assets stay out of every compliance surface (R8).
      if (isActiveStablecoinMeta(meta)) rows.push(micaRow);
      else if (isPreLaunchStablecoinMeta(meta)) micaPreLaunchRows.push(micaRow);
      else if (isFrozenStablecoinMeta(meta) || isDelistedStablecoinMeta(meta)) micaInactiveRows.push(micaRow);
    }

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

/**
 * Project the compliance workbench dataset once inside the lazy client chunk
 * so filter changes reuse prebuilt rows without inflating `/compliance/` HTML.
 */
export function buildComplianceWorkbenchDataset(): ComplianceWorkbenchDataset {
  const all = buildAllComplianceRows();
  return {
    rows: all.rows,
    watchRows: all.watchRows,
    isGeniusEffective: all.geniusEffective,
  };
}

export function buildComplianceOverviewModel(filters: { peg: PegCurrency | "all"; search: string }): {
  rows: ComplianceOverviewRow[];
  totalCoins: number;
} {
  return filterComplianceOverviewModel(buildComplianceWorkbenchDataset(), filters);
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
  return filterComplianceViewModel(buildComplianceWorkbenchDataset(), filters);
}

/**
 * Lifecycle partition behind the dedicated regime hubs. MiCA `active` and the
 * GENIUS `main`/`watch` split are exactly the workbench's partition; MiCA
 * pre-launch and frozen/delisted rows are separate lifecycle groups that never
 * enter the active counts.
 */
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
