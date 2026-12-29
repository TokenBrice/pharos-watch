import { CLIENT_ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/client-registry";
import type { YieldAdapterManifestPublicEntry } from "@shared/types/yield";
import type {
  CoverageBreakdownItem,
  CoverageRow,
  CoverageStatus,
} from "@/lib/coverage-types";
import {
  breakdownItem,
  createDataUnavailableStatus,
  DATA_UNAVAILABLE_KIND,
  defineCoverageFeature,
  resolveBooleanCoverageStatus,
  statusKindsFromPresets,
  legendItemsFromPresets,
  type CoverageStatusPreset,
} from "./shared";

export type YieldStrategy = Pick<YieldAdapterManifestPublicEntry, "stablecoinId" | "lifecycle">;

export function yieldEligibilityFilter(strategies: readonly YieldStrategy[] | undefined) {
  // The audit treats an explicit intentional gap or an entirely quarantined
  // strategy set as a reviewed gap. Missing strategy rows prove neither.
  if (!strategies?.length) return () => false;
  const gaps = new Set<string>();
  const held = new Set<string>();
  const other = new Set<string>();
  for (const { stablecoinId, lifecycle } of strategies) {
    if (lifecycle === "intentional-gap") gaps.add(stablecoinId);
    (lifecycle === "quarantined" ? held : other).add(stablecoinId);
  }
  for (const id of held) if (!other.has(id)) gaps.add(id);

  return ({ id, statuses }: CoverageRow) =>
    statuses.yield.available || (CLIENT_ACTIVE_META_BY_ID.get(id)?.flags.yieldBearing === true && !gaps.has(id));
}

const YIELD_STATUS_PRESETS = {
  ranked: {
    kind: "ranked",
    label: "Ranked",
    tone: "emerald",
    available: true,
    sortRank: 1,
    detail: "This asset currently appears in the Yield Intelligence rankings.",
  },
  none: {
    kind: "none",
    label: "Gap",
    tone: "slate",
    available: false,
    sortRank: 0,
    detail: "This asset is not currently present in the Yield Intelligence rankings.",
    spokenLabel: "Gap",
  },
} satisfies Record<string, CoverageStatusPreset>;

function resolveYield(hasYieldCoverage: boolean, dataAvailable = true): CoverageStatus {
  if (!dataAvailable) {
    return createDataUnavailableStatus("Yield");
  }

  return resolveBooleanCoverageStatus(hasYieldCoverage, YIELD_STATUS_PRESETS.ranked, YIELD_STATUS_PRESETS.none);
}

function formatYield(
  _rows: readonly CoverageRow[],
  breakdownMap: ReadonlyMap<string, number>,
): CoverageBreakdownItem[] {
  const availableCount = breakdownMap.get("ranked") ?? 0;
  const noneCount = breakdownMap.get("none") ?? 0;
  const unavailable = breakdownMap.get(DATA_UNAVAILABLE_KIND) ?? 0;
  return [
    breakdownItem("covered", "covered", availableCount),
    breakdownItem("uncovered", "uncovered", noneCount),
    breakdownItem(DATA_UNAVAILABLE_KIND, "data n/a", unavailable),
  ];
}

const YIELD_LEGEND = legendItemsFromPresets(YIELD_STATUS_PRESETS, ["ranked"]);

export const coverageFeature = defineCoverageFeature({
  statusKinds: [...statusKindsFromPresets(YIELD_STATUS_PRESETS), DATA_UNAVAILABLE_KIND],
  legendItems: YIELD_LEGEND,
  breakdownTones: {
    covered: "teal",
    uncovered: "gap",
    [DATA_UNAVAILABLE_KIND]: "unavailable",
  },
  resolve: resolveYield,
  formatBreakdown: formatYield,
});
