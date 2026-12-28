import { findSummaryBudgetViolations, SUMMARY_PROSE_MAX_WORDS } from "@shared/lib/summary-budget";
import type { FailureScenario, FailureScenarioEvidence } from "@shared/types/failure-scenarios";
import {
  formatChainName,
  formatIsoDay,
  type ScenarioMapBranch,
  type ScenarioMapStage,
} from "./scenario-model";

export interface ScenarioPreviewFigure {
  value: string;
  label: string;
  evidence: FailureScenarioEvidence;
}

/**
 * Bounded profile projection for an approved failure scenario: everything
 * needed to render the visual route map, key figures, summary premise and
 * pin/approval stamp on `/stablecoin/[id]/`, without inlining stage narratives,
 * contract rosters, defenders, exposure, falsifiers or source URLs.
 */
export interface FailureScenarioPreview {
  isDraft: false;
  title: string;
  thesis: string;
  /** Budget-compliant first premise sentence without raw hex addresses, or null. */
  premise: string | null;
  keyFigures: readonly ScenarioPreviewFigure[];
  stages: readonly ScenarioMapStage[];
  branchPoint?: {
    afterStageId: string;
    branches: readonly ScenarioMapBranch<ScenarioMapStage>[];
  };
  counts: {
    defenders: number;
    falsifiers: number;
    sources: number;
  };
  evidencePin: {
    chainName: string;
    block: number;
    observedOn: string;
  };
  /** UTC day (`YYYY-MM-DD`) of the maintainer content approval. */
  reviewedOn: string;
}

/**
 * The premise's first sentence, shown in the summary layer only when it fits
 * the always-visible prose budget and carries no raw identifier (an address
 * prefix such as `0x947B…` counts). Otherwise the summary shows no premise and
 * the full text sits behind its disclosure.
 */
export function summaryPremise(premise: string): string | null {
  const first = premise.split(/(?<=\.)\s+/)[0] ?? "";
  if (/\b0x[0-9a-f]/i.test(first)) return null;
  return findSummaryBudgetViolations(first, SUMMARY_PROSE_MAX_WORDS).length === 0 ? first : null;
}

function pickMapStage(stage: FailureScenario["stages"][number]): ScenarioMapStage {
  return {
    id: stage.id,
    kind: stage.kind,
    title: stage.title,
    evidence: stage.evidence,
    ...(stage.missingDefense ? { missingDefense: stage.missingDefense } : {}),
  };
}

export function projectFailureScenarioPreview(scenario: FailureScenario): FailureScenarioPreview {
  const reviewedOn = scenario.review.status === "approved"
    ? formatIsoDay(scenario.review.reviewedAt)
    : formatIsoDay(scenario.evidencePin.observedAt);
  return {
    isDraft: false,
    title: scenario.title,
    thesis: scenario.thesis,
    premise: summaryPremise(scenario.premise),
    keyFigures: scenario.keyFigures.map(({ value, label, evidence }) => ({ value, label, evidence })),
    stages: scenario.stages.map(pickMapStage),
    ...(scenario.branchPoint
      ? {
          branchPoint: {
            afterStageId: scenario.branchPoint.afterStageId,
            branches: scenario.branchPoint.branches.map((branch) => ({
              id: branch.id,
              label: branch.label,
              keys: branch.keys,
              stages: branch.stages.map(pickMapStage),
            })),
          },
        }
      : {}),
    counts: {
      defenders: scenario.defenders.length,
      falsifiers: scenario.falsifiers.length,
      sources: scenario.sources.length,
    },
    evidencePin: {
      chainName: formatChainName(scenario.evidencePin.chainId),
      block: scenario.evidencePin.block,
      observedOn: formatIsoDay(scenario.evidencePin.observedAt),
    },
    reviewedOn,
  };
}
