import type { DependencyScenarioArtifact } from "@shared/types/dependency-scenarios";
import type { ReportCardGrade } from "@shared/types/report-card-grade";
import type { PortfolioHolding } from "@/lib/portfolio-codec";

export type ScenarioEntry = DependencyScenarioArtifact["scenarios"][number];

export interface SimulatedHoldingImpact {
  coinId: string;
  amountUsd: number;
  weightPct: number;
  inScenario: boolean;
  failureCode: string | null;
  publishedScore: number | null;
  publishedGrade: ReportCardGrade | null;
  modeledScore: number | null;
  modeledGrade: ReportCardGrade | null;
  deltaScore: number | null;
  minHop: number | null;
  roles: readonly string[];
  impacted: boolean;
}

export interface PortfolioStressSimulationResult {
  scenarioId: string;
  rootId: string;
  shockSummary: string;
  assumptions: readonly string[];
  totalUsd: number;
  beforeWeightedScore: number | null;
  afterWeightedScore: number | null;
  deltaWeightedScore: number | null;
  /** USD of holdings with both baseline and stressed scores present (shared denominator for before/after/delta). */
  coveredUsd: number;
  scoredUsdBefore: number;
  scoredUsdAfter: number;
  excludedCoinIds: string[];
  impactedUsd: number;
  impactedSharePct: number;
  impactedCount: number;
  downgradedCount: number;
  withoutStressedScoreCount: number;
  rows: SimulatedHoldingImpact[];
}

export function formatShockLabel(shock: ScenarioEntry["shock"]): string {
  switch (shock.kind) {
    case "depeg": {
      const horizon = shock.template === "one-day-history-and-exit-held" ? "1d" : "1h";
      return `Depeg (${shock.activeDepegBps} bps, ${horizon})`;
    }
    case "score-limit":
      return `Score limit (${shock.dimension} <= ${shock.limit})`;
    case "mint-control-compromise":
      return "Mint-control compromise";
  }
}

/**
 * Evaluate a single pre-computed hub shock against the user's entered holdings.
 * Only omitted holdings can carry a same-generation baseline forward.
 * Explicit failures override both a baseline and any stored result.
 */
export function simulatePortfolioContagionScenario(
  scenario: ScenarioEntry,
  holdings: readonly PortfolioHolding[],
  baselineCardScores?: ReadonlyMap<string, { score: number | null; grade: ReportCardGrade | null }>,
): PortfolioStressSimulationResult | null {
  const positive = holdings.filter((h) => h.amount > 0);
  const totalUsd = positive.reduce((sum, h) => sum + h.amount, 0);
  if (totalUsd <= 0) return null;

  const failures = new Map(scenario.failures.map(({ assetId, code }) => [assetId, code]));
  const resultByAsset = new Map(scenario.results.map((row) => [row.assetId, row]));

  let comparableBeforeSum = 0;
  let comparableAfterSum = 0;
  let coveredUsd = 0;
  let beforeScoredUsd = 0;
  let afterScoredUsd = 0;
  let impactedUsd = 0;
  let impactedCount = 0;
  let downgradedCount = 0;
  let withoutStressedScoreCount = 0;
  const excludedCoinIds: string[] = [];

  const rows: SimulatedHoldingImpact[] = positive.map((holding) => {
    const failureCode = failures.get(holding.coinId) ?? null;
    const scenarioRow = failureCode ? undefined : resultByAsset.get(holding.coinId);
    const baseline = failureCode ? undefined : baselineCardScores?.get(holding.coinId);
    const publishedScore = scenarioRow ? scenarioRow.publishedScore : (baseline?.score ?? null);
    const publishedGrade = scenarioRow ? scenarioRow.publishedGrade : (baseline?.grade ?? null);
    const modeledScore = scenarioRow ? scenarioRow.modeledScore : (baseline?.score ?? null);
    const modeledGrade = scenarioRow ? scenarioRow.modeledGrade : (baseline?.grade ?? null);
    const deltaScore = scenarioRow
      ? scenarioRow.deltaScore
      : publishedScore !== null && modeledScore !== null
        ? modeledScore - publishedScore
        : null;

    if (publishedScore !== null) {
      beforeScoredUsd += holding.amount;
    }
    if (modeledScore !== null) {
      afterScoredUsd += holding.amount;
    }
    if (publishedScore !== null && modeledScore !== null) {
      comparableBeforeSum += publishedScore * holding.amount;
      comparableAfterSum += modeledScore * holding.amount;
      coveredUsd += holding.amount;
    } else {
      excludedCoinIds.push(holding.coinId);
    }

    const gradeChanged =
      publishedGrade !== null && modeledGrade !== null && publishedGrade !== modeledGrade;
    const scoreLost = publishedScore !== null && modeledScore === null;
    const impacted =
      (deltaScore !== null && deltaScore < 0) ||
      gradeChanged ||
      scoreLost ||
      (scenarioRow !== undefined && holding.coinId === scenario.rootId);

    if (impacted) {
      impactedUsd += holding.amount;
      impactedCount += 1;
    }
    if (gradeChanged && deltaScore !== null && deltaScore < 0) {
      downgradedCount += 1;
    }
    if (modeledScore === null) {
      withoutStressedScoreCount += 1;
    }

    return {
      coinId: holding.coinId,
      amountUsd: holding.amount,
      weightPct: (holding.amount / totalUsd) * 100,
      inScenario: failureCode !== null || scenarioRow !== undefined,
      failureCode,
      publishedScore,
      publishedGrade,
      modeledScore,
      modeledGrade,
      deltaScore,
      minHop: scenarioRow?.minHop ?? null,
      roles: scenarioRow?.roles ?? [],
      impacted,
    };
  });

  rows.sort((left, right) => {
    if (left.impacted !== right.impacted) return left.impacted ? -1 : 1;
    const leftDelta = left.deltaScore ?? 0;
    const rightDelta = right.deltaScore ?? 0;
    if (leftDelta !== rightDelta) return leftDelta - rightDelta;
    return right.amountUsd - left.amountUsd;
  });

  const beforeWeightedScore = coveredUsd > 0 ? Math.round(comparableBeforeSum / coveredUsd) : null;
  const afterWeightedScore = coveredUsd > 0 ? Math.round(comparableAfterSum / coveredUsd) : null;
  const deltaWeightedScore =
    beforeWeightedScore !== null && afterWeightedScore !== null
      ? afterWeightedScore - beforeWeightedScore
      : null;

  return {
    scenarioId: scenario.id,
    rootId: scenario.rootId,
    shockSummary: formatShockLabel(scenario.shock),
    assumptions: scenario.assumptions,
    totalUsd,
    beforeWeightedScore,
    afterWeightedScore,
    deltaWeightedScore,
    coveredUsd,
    scoredUsdBefore: beforeScoredUsd,
    scoredUsdAfter: afterScoredUsd,
    excludedCoinIds,
    impactedUsd,
    impactedSharePct: (impactedUsd / totalUsd) * 100,
    impactedCount,
    downgradedCount,
    withoutStressedScoreCount,
    rows,
  };
}

/**
 * Prioritize scenarios whose root coin is held or impacts held coins, while
 * keeping all cohort scenarios selectable.
 */
export function rankScenariosForPortfolio(
  artifact: DependencyScenarioArtifact,
  holdings: readonly PortfolioHolding[],
): ScenarioEntry[] {
  const heldSet = new Set(holdings.filter((h) => h.amount > 0).map((h) => h.coinId));
  return [...artifact.scenarios].sort((left, right) => {
    const leftDirect = heldSet.has(left.rootId) ? 1 : 0;
    const rightDirect = heldSet.has(right.rootId) ? 1 : 0;
    if (leftDirect !== rightDirect) return rightDirect - leftDirect;
    const leftHits = left.results.filter((row) => heldSet.has(row.assetId) && (row.deltaScore ?? 0) < 0).length;
    const rightHits = right.results.filter((row) => heldSet.has(row.assetId) && (row.deltaScore ?? 0) < 0).length;
    if (leftHits !== rightHits) return rightHits - leftHits;
    return left.id.localeCompare(right.id);
  });
}
