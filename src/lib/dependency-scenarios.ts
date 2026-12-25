import {
  DEPENDENCY_SCENARIOS_FRESHNESS_BUDGET_SEC,
  type DependencyScenarioArtifact,
  type DependencyScenariosResponse,
} from "@shared/types/dependency-scenarios";

type Scenario = DependencyScenarioArtifact["scenarios"][number];

export interface DependencyScenarioSelection {
  scenario: Scenario | null;
  current: boolean;
  showNumbers: boolean;
  state: string;
  generation: string | null;
  ageSec: number | null;
}

export function selectDependencyScenario(
  response: DependencyScenariosResponse | undefined,
  roots: readonly string[],
  selectedId: string,
  publicationId: string,
  failed: boolean,
  nowSec = Date.now() / 1000,
  surfaceLabel = "map",
): DependencyScenarioSelection {
  const artifact = response?.artifact;
  const candidates = artifact?.scenarios.filter((row) => roots.includes(row.rootId)) ?? [];
  const scenario = candidates.find((row) => row.id === selectedId) ?? candidates[0] ?? null;
  const ageSec = artifact ? Math.max(response?.freshness.ageSec ?? 0, 0, nowSec - artifact.computedAtSec) : null;
  const generation = artifact?.sourcePublicationGenerationId ?? null;
  if (
    failed ||
    !artifact ||
    !response ||
    response.freshness.status === "unavailable" ||
    !response.freshness.acceptedPublicationGenerationId ||
    artifact.computedAtSec > nowSec
  ) {
    return {
      scenario,
      current: false,
      showNumbers: false,
      state: `Modeled results unavailable. ${failed ? "Read failed." : response?.freshness.reason ?? "Artifact not available."}`,
      generation,
      ageSec,
    };
  }
  if (response.freshness.status === "stale" || ageSec! > DEPENDENCY_SCENARIOS_FRESHNESS_BUDGET_SEC) {
    return {
      scenario,
      current: false,
      showNumbers: false,
      state: `Modeled results stale. ${response.freshness.reason ?? "Artifact exceeds its freshness budget."} Numbers are withheld.`,
      generation,
      ageSec,
    };
  }
  const earlier = response.freshness.status === "earlier-generation";
  const displayedGenerationDiffers = publicationId !== "" && generation !== publicationId;
  const minutes = Math.floor(ageSec! / 60);
  const state = earlier
    ? `Modeled on publication ${generation}, ${minutes} ${minutes === 1 ? "minute" : "minutes"} ago; the current publication is newer`
    : displayedGenerationDiffers
      ? `The displayed ${surfaceLabel} publication differs from the modeled publication ${generation}`
      : "";
  return { scenario, current: !earlier && !displayedGenerationDiffers, showNumbers: true, state, generation, ageSec };
}
