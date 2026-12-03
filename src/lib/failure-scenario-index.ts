import "server-only";

import failureScenarios from "@data/failure-scenarios.json";
import { partitionFailureScenarioDossiers } from "@shared/lib/failure-scenarios";
import { TRACKED_STABLECOINS } from "@shared/lib/stablecoins/registry";
import type { FailureScenario, FailureScenariosById } from "@shared/types/failure-scenarios";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";

/**
 * Server-only index of published failure scenarios.
 *
 * NEVER import this module from a `"use client"` component: it reads the full
 * `data/failure-scenarios.json` corpus together with schema validation and
 * SHA-256 content-binding helpers. Pass only bounded scalar lists (such as
 * `PUBLISHED_FAILURE_SCENARIO_IDS`) across a server-to-client boundary.
 */

const typedFailureScenarios = failureScenarios as FailureScenariosById;

export interface PublishedFailureScenario {
  readonly id: string;
  readonly coin: StablecoinMeta;
  readonly scenario: FailureScenario;
  readonly reviewedAt: string;
}

export interface FailureScenarioDossierIndex {
  readonly published: readonly PublishedFailureScenario[];
  /** Tracked coins with a record that does not publish: their dossier URL is a noindex notice. */
  readonly withdrawn: readonly StablecoinMeta[];
}

export function selectFailureScenarioDossiers(
  all: FailureScenariosById = typedFailureScenarios,
  now: Date = new Date(),
): FailureScenarioDossierIndex {
  // Match `src/app/stablecoin/[id]/page.tsx`: pre-launch, quarantined, and
  // delisted routes return early and never render `#how-it-breaks`.
  const { published, withdrawn } = partitionFailureScenarioDossiers(all, TRACKED_STABLECOINS, now);
  return {
    published: published.map(({ coin, scenario, reviewedAt }) => ({ id: coin.id, coin, scenario, reviewedAt })),
    withdrawn,
  };
}

const FAILURE_SCENARIO_DOSSIERS = selectFailureScenarioDossiers(typedFailureScenarios);

export const PUBLISHED_FAILURE_SCENARIOS: readonly PublishedFailureScenario[] = FAILURE_SCENARIO_DOSSIERS.published;

export const WITHDRAWN_FAILURE_SCENARIO_COINS: readonly StablecoinMeta[] = FAILURE_SCENARIO_DOSSIERS.withdrawn;

export const PUBLISHED_FAILURE_SCENARIO_IDS: readonly string[] =
  PUBLISHED_FAILURE_SCENARIOS.map((entry) => entry.id);
