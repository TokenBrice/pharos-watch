import {
  classifyYieldBenchmarkFreshness,
  getYieldBenchmarkComparisonApy,
  YIELD_BENCHMARK_RECORD_MAX_AGE_SEC,
} from "@shared/lib/yield-benchmark-freshness";
import type {
  EvaluatedYieldSource,
  EvaluateYieldSourcesCooperativeOptions,
  EvaluateYieldSourcesInput,
  EvaluateYieldSourcesProgress,
  EvaluateYieldSourcesResult,
  PreparedYieldEvaluation,
  ResolvedYield,
  ResolvedYieldEntry,
  ResolvedYieldEntryWithYield,
  StablecoinSupplyMapState,
} from "./types";
import { detectWarningSignals } from "../yield-helpers";
import { throwIfAborted, yieldToEventLoop as defaultYieldToEventLoop } from "../../lib/abort";
import { assessYieldSourceGroup } from "./candidate-assessment";
import { selectYieldSourceGroup } from "./candidate-selection";
import { computeTvlWeightedMedianApy } from "./candidate-statistics";
import { buildLinkedVariantParentYieldSource, getMorphoVaultParentId } from "./resolve-linked-variants";
import { enforceExternalOpportunityTvlEligibility } from "./resolve-pools";

export type {
  EvaluatedYieldSource,
  EvaluateYieldSourcesCooperativeOptions,
  EvaluateYieldSourcesInput,
  EvaluateYieldSourcesProgress,
  EvaluateYieldSourcesResult,
  PreparedYieldEvaluation,
  ResolvedYieldEntryWithYield,
};

function isResolvedYieldEntryWithYield(
  entry: ResolvedYieldEntry,
): entry is ResolvedYieldEntry & { yield: ResolvedYield } {
  return entry.yield != null;
}

interface YieldEvaluationAccumulator {
  bestSourceKeyByCoin: Map<string, string>;
  evaluatedSources: EvaluatedYieldSource[];
  defaultSafetyIds: Set<string>;
  rowsRejected: number;
  divergenceFlags: number;
  sourceSwitches: number;
}

function prepareYieldEvaluation(input: EvaluateYieldSourcesInput): PreparedYieldEvaluation {
  // Current bootstrap/re-anchor seeds are persistence inputs, never return samples
  // or arbitration candidates. Historical seed filtering below stays independent.
  const resolvedWithYield = input.resolved.filter(isResolvedYieldEntryWithYield)
    .filter((entry) => entry.yield.observationKind !== "anchor-only");
  const resolvedCountByCoin = new Map<string, number>();
  for (const entry of resolvedWithYield) {
    resolvedCountByCoin.set(entry.id, (resolvedCountByCoin.get(entry.id) ?? 0) + 1);
  }

  const resolvedByCoin = new Map<string, typeof resolvedWithYield>();
  for (const entry of resolvedWithYield) {
    const list = resolvedByCoin.get(entry.id) ?? [];
    list.push(entry);
    resolvedByCoin.set(entry.id, list);
  }

  // A3: `riskFreeRates.USD` is non-nullable even when it is a retained or
  // hardcoded fallback, so the v8.43 re-base used to consume a substituted or
  // stale constant without any row-level signal. Classify it once per run and
  // re-base only on a healthy reference; otherwise rows with a non-USD benchmark
  // publish `estimated`/NR plus a `reference-benchmark-degraded` warning.
  // A2: the entry's own observation age is part of its health — a frozen or
  // rewound upstream keeps returning a fresh fetch carrying an old CSV, so a
  // fetch-age-only classification would re-base rows onto a retained constant.
  const referenceBenchmarkFreshness = classifyYieldBenchmarkFreshness(input.riskFreeRates.USD, {
    recordDate: input.riskFreeRates.USD.recordDate,
    maxRecordAgeSec: YIELD_BENCHMARK_RECORD_MAX_AGE_SEC.USD,
  });
  const usdBenchmarkRate =
    referenceBenchmarkFreshness === "healthy" && Number.isFinite(input.riskFreeRates.USD.rate)
      ? getYieldBenchmarkComparisonApy({ ...input.riskFreeRates.USD, key: "USD" })
      : null;

  return {
    resolvedCountByCoin,
    resolvedByCoin,
    usdBenchmarkRate,
  };
}

function createEvaluationAccumulator(): YieldEvaluationAccumulator {
  return {
    bestSourceKeyByCoin: new Map<string, string>(),
    evaluatedSources: [],
    defaultSafetyIds: new Set<string>(),
    rowsRejected: 0,
    divergenceFlags: 0,
    sourceSwitches: 0,
  };
}

function evaluateYieldSourceGroup(
  input: EvaluateYieldSourcesInput,
  stablecoinId: string,
  entries: ResolvedYieldEntryWithYield[],
  prepared: PreparedYieldEvaluation,
  accumulator: YieldEvaluationAccumulator,
) {
  const assessment = assessYieldSourceGroup(input, stablecoinId, entries, prepared);
  for (const id of assessment.defaultSafetyIds) accumulator.defaultSafetyIds.add(id);
  const selection = selectYieldSourceGroup({
    stablecoinId,
    provisional: assessment.provisional,
    finalizedProjections: assessment.finalizedProjections,
    previousBestSourceKey: assessment.previousBestSourceKey,
    priorSwitches30d: assessment.priorSwitches30d,
    derivedPenaltyInputByKey: assessment.derivedPenaltyInputByKey,
    bestRowsByCoin: input.bestRowsByCoin,
    safetySnapshotUnavailable: input.safetySnapshotAvailable === false,
    usdBenchmarkRate: prepared.usdBenchmarkRate,
  });
  if (selection.bestSourceKey != null) {
    accumulator.bestSourceKeyByCoin.set(stablecoinId, selection.bestSourceKey);
  }
  accumulator.rowsRejected += selection.rowsRejected;
  accumulator.divergenceFlags += selection.divergenceFlags;
  accumulator.sourceSwitches += selection.sourceSwitches;
  accumulator.evaluatedSources.push(...selection.evaluatedSources);
  return selection;
}

const MIN_STRESS_COHORT_SIZE = 3;

function finalizeYieldEvaluation(
  accumulator: YieldEvaluationAccumulator,
  supplyMapState: StablecoinSupplyMapState,
): EvaluateYieldSourcesResult {
  // Without published supply only a few deposit rows keep a TVL; their median would not describe the tracked market.
  const bestRows = supplyMapState !== "ok" ? [] : accumulator.evaluatedSources.filter((source) =>
    accumulator.bestSourceKeyByCoin.get(source.id) === source.sourceKey && !source.rejected,
  );
  const medianInputs = bestRows.map((row) => ({ apy_30d: row.apy30d, source_tvl_usd: row.sourceTvlUsd }));
  const cohortInputs = new Map<string, typeof medianInputs>();
  for (const [index, row] of bestRows.entries()) {
    const unit = row.returnDenomination;
    if (unit == null || unit === "VAR" || row.sourceFreshness !== "fresh") continue;
    const cohort = cohortInputs.get(unit) ?? [];
    // The warning cohort keeps the sample mean, so a share-price figure cannot move another row's divergence baseline.
    cohort.push({ ...medianInputs[index], apy_30d: row.apy30dSampleMean ?? row.apy30d });
    cohortInputs.set(unit, cohort);
  }
  const cohortMedians = new Map(Array.from(cohortInputs, ([unit, rows]) => [
    unit, computeTvlWeightedMedianApy(rows, MIN_STRESS_COHORT_SIZE),
  ]));
  for (const source of accumulator.evaluatedSources) {
    // Share-price onchain rows keep apy30dSampleMean for zero-yield/trend baselines;
    // provider-overridden apy30d rows (e.g. yBOLD) check negative-trend against published apy30d.
    const warningApy30d = source.apy30dAnchorObservedAt != null
      ? (source.apy30dSampleMean ?? source.apy30d)
      : source.apy30d;
    source.warnings = [...new Set([...source.warnings, ...detectWarningSignals({
      currentApy: source.currentApy,
      apy30d: warningApy30d,
      apyReward: source.apyReward,
      medianApy: source.sourceFreshness === "fresh" && source.returnDenomination != null
        ? cohortMedians.get(source.returnDenomination) ?? null : null,
      sourceTvlUsd: source.sourceTvlUsd,
      prevTvlUsd: source.prevTvlUsd,
    })])];
  }

  return {
    evaluatedSources: accumulator.evaluatedSources,
    bestSourceKeyByCoin: accumulator.bestSourceKeyByCoin,
    defaultSafetyIds: accumulator.defaultSafetyIds,
    rowsRejected: accumulator.rowsRejected,
    divergenceFlags: accumulator.divergenceFlags,
    sourceSwitches: accumulator.sourceSwitches,
    medianApy: computeTvlWeightedMedianApy(medianInputs),
  };
}

export async function evaluateYieldSourcesCooperative(
  input: EvaluateYieldSourcesInput,
  options: EvaluateYieldSourcesCooperativeOptions = {},
): Promise<EvaluateYieldSourcesResult> {
  const prepared = prepareYieldEvaluation(input);
  const accumulator = createEvaluationAccumulator();
  const parentByVault = new Map<string, string>();
  for (const id of prepared.resolvedByCoin.keys()) {
    const parentId = getMorphoVaultParentId(id);
    if (!parentId) continue;
    parentByVault.set(id, parentId);
    if (!prepared.resolvedByCoin.has(parentId)) prepared.resolvedByCoin.set(parentId, []);
  }
  // Finalize each configured vault before evaluating its parent group.
  const groups = [...prepared.resolvedByCoin.entries()].sort(([a], [b]) =>
    Number(parentByVault.has(b)) - Number(parentByVault.has(a)),
  );

  const yieldEveryCoins = Math.max(1, options.yieldEveryCoins ?? 10);
  const yieldToEventLoop = options.yieldToEventLoop ?? defaultYieldToEventLoop;

  const reportProgress = async (phase: EvaluateYieldSourcesProgress["phase"], coinsDone: number) => {
    await options.onProgress?.({
      phase,
      coinsDone,
      coinsTotal: groups.length,
      evaluatedSources: accumulator.evaluatedSources.length,
      bestSourceCoins: accumulator.bestSourceKeyByCoin.size,
      rowsRejected: accumulator.rowsRejected,
      divergenceFlags: accumulator.divergenceFlags,
      sourceSwitches: accumulator.sourceSwitches,
    });
  };

  await reportProgress("coin-evaluation", 0);

  for (const [index, [stablecoinId, entries]] of groups.entries()) {
    throwIfAborted(options.signal);
    const selection = evaluateYieldSourceGroup(input, stablecoinId, entries, prepared, accumulator);
    const parentId = parentByVault.get(stablecoinId);
    if (parentId && selection.bestSourceKey != null && input.stablecoinSupplyById) {
      const vaultQuote = selection.evaluatedSources.find((source) => source.sourceKey === selection.bestSourceKey && !source.rejected);
      const origin = entries.find(({ yield: source }) => source.sourceKey === selection.bestSourceKey);
      const projection = vaultQuote && origin && buildLinkedVariantParentYieldSource(origin);
      if (projection && vaultQuote) {
        const parentEntries = prepared.resolvedByCoin.get(parentId)!;
        const { sourcePool, sourceKey } = projection.yield;
        const collision = parentEntries.some(({ yield: source }) =>
          source.sourceKey === sourceKey || (sourcePool != null && source.sourcePool === sourcePool),
        );
        const admitted = [projection];
        enforceExternalOpportunityTvlEligibility(admitted, input.stablecoinSupplyById);
        if (!collision && admitted.length > 0) {
          parentEntries.push({ ...projection, vaultQuote });
          prepared.resolvedCountByCoin.set(parentId, parentEntries.length);
        }
      }
    }
    const coinsDone = index + 1;
    if (coinsDone === groups.length || coinsDone % yieldEveryCoins === 0) {
      await reportProgress("coin-evaluation", coinsDone);
      await yieldToEventLoop(options.signal);
    }
  }

  throwIfAborted(options.signal);
  const result = finalizeYieldEvaluation(accumulator, input.stablecoinSupplyMapState);
  await reportProgress("warning-finalization", groups.length);
  await yieldToEventLoop(options.signal);
  return result;
}
