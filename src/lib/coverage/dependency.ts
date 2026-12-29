import type { CoverageStatus } from "@/lib/coverage-types";
import type { DependencyCoverageFact, DependencyCoverageKind } from "@/lib/dependency-coverage-facts";
import {
  createDataUnavailableStatus,
  createPresetStatus,
  DATA_UNAVAILABLE_KIND,
  definePresetCoverageFeature,
  type CoverageLegendItem,
  type CoverageStatusPreset,
} from "./shared";

type DependencyResolverInput = DependencyCoverageFact | null | undefined;

const DEPENDENCY_PRESETS: Record<DependencyCoverageKind, CoverageStatusPreset> = {
  both: {
    kind: "both",
    label: "Both",
    tone: "violet",
    available: true,
    sortRank: 4,
    detail: "This asset has tracked upstream dependencies and tracked dependent assets.",
  },
  dependent: {
    kind: "dependent",
    label: "Dep.",
    tone: "amber",
    available: true,
    sortRank: 3,
    detail: "This asset depends on at least one tracked upstream stablecoin.",
    spokenLabel: "Dependent",
  },
  upstream: {
    kind: "upstream",
    label: "Hub",
    tone: "sky",
    available: true,
    sortRank: 2,
    detail: "At least one tracked stablecoin depends on this asset.",
    spokenLabel: "Upstream hub",
  },
  "resolved-none": {
    kind: "resolved-none",
    label: "No deps",
    tone: "emerald",
    available: true,
    sortRank: 1,
    detail: "The snapshot has no tracked dependency edge, and no authored dependency evidence or published coverage row identifies a gap.",
    spokenLabel: "No identified tracked dependencies",
  },
  "unmapped-gap": {
    kind: "unmapped-gap",
    label: "Gap",
    tone: "slate",
    available: false,
    sortRank: 0,
    detail: "No live dependency-map edge was resolved.",
    spokenLabel: "Unmapped dependency gap",
  },
};

function normalizeDependencyInput(input: DependencyResolverInput): DependencyCoverageFact {
  return input ?? {
    kind: "unmapped-gap",
    upstreamCount: 0,
    dependentCount: 0,
  };
}

function formatDetail(fact: DependencyCoverageFact, fallback: string): string {
  switch (fact.kind) {
    case "both":
      return `Depends on ${fact.upstreamCount} tracked upstream asset${fact.upstreamCount === 1 ? "" : "s"} and supports ${fact.dependentCount} tracked dependent asset${fact.dependentCount === 1 ? "" : "s"}.`;
    case "dependent":
      return `Depends on ${fact.upstreamCount} tracked upstream asset${fact.upstreamCount === 1 ? "" : "s"}.`;
    case "upstream":
      return `Supports ${fact.dependentCount} tracked dependent asset${fact.dependentCount === 1 ? "" : "s"}.`;
    case "unmapped-gap":
      return fact.dependencyCoverageReasons?.length
        ? `${fallback} Published coverage reasons: ${fact.dependencyCoverageReasons.join(", ")}.`
        : fallback;
    default:
      return fallback;
  }
}

function resolveDependency(
  dependencyCoverage: DependencyResolverInput,
  dataAvailable = true,
): CoverageStatus {
  if (!dataAvailable) {
    return createDataUnavailableStatus("Dependency map");
  }

  const fact = normalizeDependencyInput(dependencyCoverage);
  const preset = DEPENDENCY_PRESETS[fact.kind];
  return { ...createPresetStatus(preset), detail: formatDetail(fact, preset.detail) };
}

const DEPENDENCY_LEGEND: readonly CoverageLegendItem[] = [
  {
    term: "Both",
    description: "The asset has tracked upstream dependencies and tracked dependents.",
    kinds: ["both"],
  },
  {
    term: "Dep.",
    description: "The asset depends on at least one tracked upstream stablecoin.",
    kinds: ["dependent"],
  },
  {
    term: "Hub",
    description: "At least one tracked stablecoin depends on the asset.",
    kinds: ["upstream"],
  },
  {
    term: "No deps",
    description: "No tracked graph role, authored dependency evidence, or published coverage row identifies a dependency.",
    kinds: ["resolved-none"],
  },
  {
    term: "Gap",
    description: "No live dependency-map edge was resolved.",
    kinds: ["unmapped-gap"],
  },
] as const;

export const coverageFeature = definePresetCoverageFeature({
  presets: DEPENDENCY_PRESETS,
  extraStatusKinds: [DATA_UNAVAILABLE_KIND],
  breakdown: [
    { key: "both", label: "both", tone: "violet" },
    { key: "dependent", label: "dependent", tone: "amberStrong" },
    { key: "upstream", label: "upstream", tone: "frostBlue" },
    { key: "resolved-none", label: "resolved none", tone: "emeraldFaint" },
    { key: "gaps", label: "gaps", tone: "gap", count: (_rows, breakdownMap) => breakdownMap.get("unmapped-gap") ?? 0 },
    { key: DATA_UNAVAILABLE_KIND, label: "data n/a", tone: "unavailable" },
  ],
  legendItems: DEPENDENCY_LEGEND,
  resolve: resolveDependency,
});
