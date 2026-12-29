import { getReserveDisplayBadgeKindForAdapter } from "@shared/lib/live-reserve-display";
import { getReserves } from "@shared/lib/reserve-templates";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import type { CoverageStatus } from "@/lib/coverage-types";
import {
  createDataUnavailableStatus,
  createPresetStatus,
  DATA_UNAVAILABLE_KIND,
  definePresetCoverageFeature,
  type CoverageLegendItem,
  type CoverageStatusPreset,
} from "./shared";

const RESERVES_STATUS_PRESETS = {
  live: {
    kind: "live",
    label: "Score-grade",
    tone: "emerald",
    available: true,
    sortRank: 4,
    detail: "The current report-card snapshot used a fresh independent live reserve snapshot for collateral scoring.",
    spokenLabel: "Score-grade live reserve",
  },
  "live-configured": {
    kind: "live-configured",
    label: "Configured",
    tone: "amber",
    available: false,
    sortRank: 1,
    detail:
      "A live reserve adapter is configured, but the current report-card snapshot did not use it for collateral scoring.",
    spokenLabel: "Configured reserve view",
  },
  checking: {
    kind: "checking",
    label: "Checking",
    tone: "amber",
    available: false,
    sortRank: 0,
    detail: "Live reserve sync is configured, but current live reserve freshness has not loaded yet.",
    spokenLabel: "Checking live reserve sync",
  },
  "curated-validated": {
    kind: "curated-validated",
    label: "Curated-Validated",
    tone: "sky",
    available: true,
    sortRank: 3,
    detail: "Detail-page reserve composition uses a reviewed reserve baseline kept current through live validation.",
    spokenLabel: "Curated validated",
  },
  proof: {
    kind: "proof",
    label: "Proof",
    tone: "violet",
    available: true,
    sortRank: 2,
    detail:
      "Detail-page reserve composition is backed by a proof, attestation, or liveness path rather than a full live reserve mix.",
  },
  curated: {
    kind: "curated",
    label: "Curated",
    tone: "sky",
    available: true,
    sortRank: 2,
    detail: "Reserve composition is manually curated in stablecoin metadata.",
  },
  estimated: {
    kind: "estimated",
    label: "Estimated",
    tone: "amber",
    available: true,
    sortRank: 1,
    detail: "Reserve composition falls back to a classification-based estimate.",
  },
  unavailable: {
    kind: "unavailable",
    label: "None",
    tone: "slate",
    available: false,
    sortRank: 0,
    detail: "No reserve-composition view is currently available.",
    spokenLabel: "No reserves view",
  },
} satisfies Record<string, CoverageStatusPreset>;

/**
 * Minimal coin shape for reserve coverage resolution. Server callers carry the
 * full `liveReservesConfig`; client-registry callers carry only the derived
 * `liveReserveAdapter` key (the full config is not shipped to the client).
 */
type ReserveCoverageCoinMeta = Pick<StablecoinMeta, "reserves" | "flags" | "collateralQuality"> & {
  liveReservesConfig?: StablecoinMeta["liveReservesConfig"];
  liveReserveAdapter?: NonNullable<StablecoinMeta["liveReservesConfig"]>["adapter"];
  hasCuratedReserves?: boolean;
};

function resolveReserve(
  coin: ReserveCoverageCoinMeta,
  liveReserveFresh: boolean | null = null,
  dataAvailable = true,
): CoverageStatus {
  if (!dataAvailable) {
    return createDataUnavailableStatus("Reserve view");
  }
  const liveReserveAdapter = coin.liveReserveAdapter ?? coin.liveReservesConfig?.adapter;
  if (liveReserveAdapter) {
    // Scoring provenance and the detail-page display badge are orthogonal.
    // Some independently scored feeds intentionally use a proof-style badge.
    if (liveReserveFresh === true) {
      return createPresetStatus(RESERVES_STATUS_PRESETS.live);
    }

    const badgeKind = getReserveDisplayBadgeKindForAdapter(liveReserveAdapter);
    if (badgeKind === "live") {
      if (liveReserveFresh === null) {
        return createPresetStatus(RESERVES_STATUS_PRESETS.checking);
      }

      return createPresetStatus(RESERVES_STATUS_PRESETS["live-configured"]);
    }

    if (badgeKind === "curated-validated") {
      return createPresetStatus(RESERVES_STATUS_PRESETS["curated-validated"]);
    }

    return createPresetStatus(RESERVES_STATUS_PRESETS.proof);
  }

  // The compact client registry carries presence only; an absent `reserves`
  // field there is not evidence that no curated composition exists.
  if (coin.hasCuratedReserves === true) {
    return createPresetStatus(RESERVES_STATUS_PRESETS.curated);
  }

  const reserves = getReserves(coin);
  if (!reserves) {
    return createPresetStatus(RESERVES_STATUS_PRESETS.unavailable);
  }

  if (reserves.estimated) {
    return createPresetStatus(RESERVES_STATUS_PRESETS.estimated);
  }

  return createPresetStatus(RESERVES_STATUS_PRESETS.curated);
}

const RESERVES_LEGEND: readonly CoverageLegendItem[] = [
  {
    term: "Score-grade",
    description:
      "Fresh independent live reserve data was used by the current report-card snapshot for collateral scoring.",
    kinds: ["live"],
  },
  {
    term: "Configured",
    description:
      "A reserve view or live reserve adapter exists, but the current report-card snapshot did not use it for collateral scoring.",
    kinds: ["live-configured"],
  },
  {
    term: "Checking",
    description:
      "Reserve coverage is configured, but report-card freshness data is still loading or unavailable.",
    kinds: ["checking"],
  },
  {
    term: "Curated-Validated",
    description: "A reviewed reserve baseline is kept current through live validation.",
    kinds: ["curated-validated"],
  },
  {
    term: "Proof",
    description: "Reserve view is backed by proof, attestation, or liveness evidence rather than a full live mix.",
    kinds: ["proof"],
  },
  {
    term: "Curated / Estimated",
    description: "Reserve composition is manually curated or falls back to classification-based estimates.",
    kinds: ["curated", "estimated"],
  },
] as const;

export const coverageFeature = definePresetCoverageFeature({
  presets: RESERVES_STATUS_PRESETS,
  extraStatusKinds: [DATA_UNAVAILABLE_KIND],
  breakdown: [
    { key: "live", label: "score-grade", tone: "emerald" },
    { key: "live-configured", label: "configured", tone: "amberMuted" },
    { key: "checking", label: "checking", tone: "yellow" },
    { key: "curated-validated", label: "curated-validated", tone: "skyMuted" },
    { key: "proof", label: "proof", tone: "violetMuted" },
    { key: "curated", label: "curated", tone: "blueSoftMuted" },
    { key: "estimated", label: "estimated", tone: "orangeMuted" },
    { key: DATA_UNAVAILABLE_KIND, label: "data n/a", tone: "unavailable" },
  ],
  legendItems: RESERVES_LEGEND,
  resolve: resolveReserve,
});
