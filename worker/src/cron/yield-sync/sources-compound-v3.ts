import { finiteDecimalNumberFromBigInt } from "../../lib/bigint";
import { getChainRpc, type ChainRpcConfig } from "../../lib/chain-registry";
import { fetchEvmUint256AtBlock } from "../../lib/evm-rpc";
import { encodeUint256, TOTAL_SUPPLY_SELECTOR } from "../../lib/evm-selectors";
import { logWorkerEvent } from "../../lib/structured-log";
import {
  buildOptionalRpcTargetLabel,
  buildOptionalRpcUrls,
  computeOptionalRpcTargetBudgetMs,
  createOptionalRateHeadReader,
  createOptionalRpcFamilyTelemetry,
  createOptionalSourceBudget,
  deploymentFor,
  finalizeOptionalRpcTelemetry,
  observedUsdPrice,
  OPTIONAL_PROTOCOL_RPC_BUDGET_MS,
  recordOptionalRpcMiss,
  runOptionalRpcEndpointPasses,
  yieldTokenTvlUsd,
  type OptionalRpcFamilyTelemetry,
  type YieldPriceMap,
} from "./optional-source-runtime";
import type { ResolvedYield } from "./types";

const COMPOUND_V3_GET_UTILIZATION = "0x7eb71131";
const COMPOUND_V3_GET_SUPPLY_RATE = "0xd955759d";
const SECONDS_PER_YEAR = 31_536_000;

export interface CompoundV3SupplyRateResult {
  results: Array<{
    stablecoinId: string;
    chain: string;
    comet: string;
    symbol: string;
    yield: ResolvedYield;
  }>;
  telemetry: OptionalRpcFamilyTelemetry;
}

export async function fetchCompoundV3SupplyRates(
  targets: Array<{ stablecoinId: string; chain: string; comet: string; symbol: string }>,
  signal?: AbortSignal,
  chainRpcs?: Map<string, ChainRpcConfig>,
  prices?: YieldPriceMap,
): Promise<CompoundV3SupplyRateResult> {
  const results: CompoundV3SupplyRateResult["results"] = [];
  const telemetry = createOptionalRpcFamilyTelemetry(targets.length);
  const accountedTargets = new Set<string>();
  const budget = createOptionalSourceBudget("Compound V3 supply rates", OPTIONAL_PROTOCOL_RPC_BUDGET_MS, signal);
  const readHead = createOptionalRateHeadReader(budget.signal, 3);
  try {
    for (const [index, target] of targets.entries()) {
      const targetLabel = buildOptionalRpcTargetLabel(target.chain, target.symbol);
      if (budget.budgetController.signal.aborted) {
        telemetry.budgetExhausted = true;
        break;
      }
      try {
        const rpc = getChainRpc(chainRpcs ?? new Map<string, ChainRpcConfig>(), target.chain);
        const extraRpcUrls = buildOptionalRpcUrls(rpc, index);
        if (extraRpcUrls.length === 0) {
          recordOptionalRpcMiss(telemetry, target.chain, targetLabel, "no-rpc-config");
          accountedTargets.add(targetLabel);
          continue;
        }

        telemetry.attemptedCount += 1;
        const targetDeadlineMs = Date.now() + computeOptionalRpcTargetBudgetMs(
          budget.deadlineMs - Date.now(),
          targets.length - index,
        );
        const head = await readHead(target.chain, extraRpcUrls, targetDeadlineMs);
        if (!head) {
          recordOptionalRpcMiss(telemetry, target.chain, targetLabel, "block-header-unavailable");
          accountedTargets.add(targetLabel);
          continue;
        }
        const fetchCompoundWord = (data: string) =>
          runOptionalRpcEndpointPasses<bigint>(extraRpcUrls, targetDeadlineMs, (attempt) =>
            fetchEvmUint256AtBlock(target.chain, target.comet, data, head.number, {
              observedHeadBlock: head.number,
              extraRpcUrls,
              signal: budget.signal,
              maxRetries: 0,
              timeoutMs: attempt.timeoutMs,
              deadlineMs: attempt.deadlineMs,
            }),
          );

        const utilization = await fetchCompoundWord(COMPOUND_V3_GET_UTILIZATION);
        if (utilization == null) {
          recordOptionalRpcMiss(telemetry, target.chain, targetLabel, "utilization-unavailable");
          accountedTargets.add(targetLabel);
          continue;
        }

        const supplyRateData = COMPOUND_V3_GET_SUPPLY_RATE + encodeUint256(utilization);
        const perSecondRate = await fetchCompoundWord(supplyRateData);
        if (perSecondRate == null || perSecondRate === 0n) {
          recordOptionalRpcMiss(
            telemetry,
            target.chain,
            targetLabel,
            perSecondRate === 0n ? "zero-supply-rate" : "supply-rate-unavailable",
          );
          accountedTargets.add(targetLabel);
          continue;
        }

        const ratePerSecond = finiteDecimalNumberFromBigInt(perSecondRate, 18);
        if (ratePerSecond == null) {
          recordOptionalRpcMiss(telemetry, target.chain, targetLabel, "supply-rate-overflow");
          accountedTargets.add(targetLabel);
          continue;
        }
        const apy = (Math.pow(1 + ratePerSecond, SECONDS_PER_YEAR) - 1) * 100;
        if (!Number.isFinite(apy) || apy <= 0) {
          recordOptionalRpcMiss(telemetry, target.chain, targetLabel, "non-positive-apy");
          accountedTargets.add(targetLabel);
          continue;
        }

        const totalSupplyRaw = await fetchCompoundWord(TOTAL_SUPPLY_SELECTOR);
        if (totalSupplyRaw == null || totalSupplyRaw === 0n) {
          recordOptionalRpcMiss(
            telemetry,
            target.chain,
            targetLabel,
            totalSupplyRaw === 0n ? "zero-tvl" : "tvl-unavailable",
          );
          accountedTargets.add(targetLabel);
          continue;
        }
        const deployment = deploymentFor(target.stablecoinId, target.chain);
        const evidence = prices?.get(target.stablecoinId);
        const sourceTvlUsd = deployment ? yieldTokenTvlUsd(totalSupplyRaw, deployment.decimals, evidence) : null;
        if (sourceTvlUsd == null) {
          const reason = !deployment ? "asset-decimals-unavailable"
            : observedUsdPrice(evidence) == null ? "usd-price-unavailable" : "invalid-usd-tvl";
          recordOptionalRpcMiss(telemetry, target.chain, targetLabel, reason);
          accountedTargets.add(targetLabel);
          continue;
        }

        results.push({
          ...target,
          yield: {
            currentApy: apy, apyBase: apy, apyReward: null,
            sourcePool: target.comet, sourceTvlUsd, dataSource: "protocol-api",
            exchangeRate: null,
            sourceKey: `protocol-api:compound-v3-supply:${target.chain}:${target.comet.toLowerCase()}`,
            yieldSource: `Compound V3 (${target.chain})`,
            yieldType: "lending-opportunity",
            sourceObservedAt: head.timestamp,
            comparisonAnchorObservedAt: null,
          },
        });
        telemetry.resolvedTargetCount += 1;
        accountedTargets.add(targetLabel);
      } catch (error) {
        if (signal?.aborted) throw error instanceof Error ? error : new Error(String(error));
        if (budget.budgetController.signal.aborted) {
          telemetry.budgetExhausted = true;
          logWorkerEvent({
            scope: "lib",
            job: "sync-yield-data",
            level: "warn",
            event: "compound-v3-budget-exhausted",
            message: "Compound V3 budget exhausted; keeping partial results",
            metadata: { resultCount: results.length },
          });
          break;
        }
        logWorkerEvent({
          scope: "lib",
          job: "sync-yield-data",
          level: "warn",
          event: "compound-v3-target-failed",
          message: "Compound V3 target failed",
          metadata: { chain: target.chain, symbol: target.symbol },
          error,
        });
        recordOptionalRpcMiss(telemetry, target.chain, targetLabel, "rpc-exception");
        accountedTargets.add(targetLabel);
      }
    }

    finalizeOptionalRpcTelemetry(
      "compound-v3",
      telemetry,
      targets,
      accountedTargets,
      results.length,
      budget.budgetController.signal.aborted,
    );
    return { results, telemetry };
  } finally {
    budget.cleanup();
  }
}
