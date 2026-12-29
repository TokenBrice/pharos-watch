import { finiteDecimalNumberFromBigInt } from "../../lib/bigint";
import { getChainRpc, type ChainRpcConfig } from "../../lib/chain-registry";
import {
  fetchEvmMulticall3Aggregate3AtBlock,
  parseUint256Hex,
  type EvmMulticall3Call,
  type EvmMulticall3Result,
} from "../../lib/evm-rpc";
import { encodeUint256, TOTAL_SUPPLY_SELECTOR } from "../../lib/evm-selectors";
import { logWorkerEvent } from "../../lib/structured-log";
import {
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
const COMPOUND_V3_BASE_TOKEN = "0xc55dae63";
const SECONDS_PER_YEAR = 31_536_000;

function parseBaseTokenAddress(returnData: string | undefined): string | null {
  if (typeof returnData !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(returnData)) return null;
  const address = `0x${returnData.slice(26).toLowerCase()}`;
  return address === "0x0000000000000000000000000000000000000000" ? null : address;
}

interface CompoundV3Target {
  stablecoinId: string;
  chain: string;
  comet: string;
  symbol: string;
}

function buildCompoundTargetLabel(target: CompoundV3Target): string {
  return `${target.chain}:${target.symbol}:${target.comet.toLowerCase()}`;
}

export interface CompoundV3SupplyRateResult {
  results: Array<{
    stablecoinId: string;
    chain: string;
    comet: string;
    symbol: string;
    baseTokenAddress?: string;
    yield: ResolvedYield;
  }>;
  telemetry: OptionalRpcFamilyTelemetry;
}

export async function fetchCompoundV3SupplyRates(
  targets: CompoundV3Target[],
  signal?: AbortSignal,
  chainRpcs?: Map<string, ChainRpcConfig>,
  prices?: YieldPriceMap,
): Promise<CompoundV3SupplyRateResult> {
  const results: CompoundV3SupplyRateResult["results"] = [];
  const telemetry = createOptionalRpcFamilyTelemetry(targets.length);
  const accountedTargets = new Set<string>();
  const budget = createOptionalSourceBudget("Compound V3 supply rates", OPTIONAL_PROTOCOL_RPC_BUDGET_MS, signal);
  const readHead = createOptionalRateHeadReader(budget.signal, 3);

  const targetsByChain = new Map<string, Array<{ target: CompoundV3Target; targetLabel: string }>>();
  for (const target of targets) {
    const group = targetsByChain.get(target.chain) ?? [];
    group.push({ target, targetLabel: buildCompoundTargetLabel(target) });
    targetsByChain.set(target.chain, group);
  }
  const chainEntries = [...targetsByChain.entries()];

  try {
    // Process one chain at a time (serial within `sync-yield-supplemental`'s
    // connection budget), batching all Comets on each chain into Multicall3.
    for (let chainIndex = 0; chainIndex < chainEntries.length; chainIndex += 1) {
      const [chain, entries] = chainEntries[chainIndex]!;
      if (budget.budgetController.signal.aborted) {
        telemetry.budgetExhausted = true;
        break;
      }

      const rpc = getChainRpc(chainRpcs ?? new Map<string, ChainRpcConfig>(), chain);
      const extraRpcUrls = buildOptionalRpcUrls(rpc, chainIndex);
      if (extraRpcUrls.length === 0) {
        for (const { targetLabel } of entries) {
          recordOptionalRpcMiss(telemetry, chain, targetLabel, "no-rpc-config");
          accountedTargets.add(targetLabel);
        }
        continue;
      }

      telemetry.attemptedCount += entries.length;
      const chainDeadlineMs = Date.now() + computeOptionalRpcTargetBudgetMs(
        budget.deadlineMs - Date.now(),
        chainEntries.length - chainIndex,
      );

      try {
        const head = await readHead(chain, extraRpcUrls, chainDeadlineMs);
        if (!head) {
          for (const { targetLabel } of entries) {
            recordOptionalRpcMiss(telemetry, chain, targetLabel, "block-header-unavailable");
            accountedTargets.add(targetLabel);
          }
          continue;
        }

        // Multicall3 pass 1: read getUtilization() + totalSupply() + baseToken() for every Comet on this chain.
        const firstPassCalls: EvmMulticall3Call[] = entries.flatMap(({ target, targetLabel }) => [
          {
            label: `${targetLabel}:util`,
            target: target.comet,
            callData: COMPOUND_V3_GET_UTILIZATION,
            allowFailure: true,
          },
          {
            label: `${targetLabel}:supply`,
            target: target.comet,
            callData: TOTAL_SUPPLY_SELECTOR,
            allowFailure: true,
          },
          {
            label: `${targetLabel}:baseToken`,
            target: target.comet,
            callData: COMPOUND_V3_BASE_TOKEN,
            allowFailure: true,
          },
        ]);
        const firstPassResults = await runOptionalRpcEndpointPasses<EvmMulticall3Result[]>(
          extraRpcUrls,
          chainDeadlineMs,
          (attempt) =>
            fetchEvmMulticall3Aggregate3AtBlock(chain, firstPassCalls, head.number, {
              observedHeadBlock: head.number,
              extraRpcUrls,
              signal: budget.signal,
              maxRetries: 0,
              timeoutMs: attempt.timeoutMs,
              deadlineMs: attempt.deadlineMs,
            }),
        );
        if (!firstPassResults || firstPassResults.length !== firstPassCalls.length) {
          for (const { targetLabel } of entries) {
            recordOptionalRpcMiss(telemetry, chain, targetLabel, "utilization-unavailable");
            accountedTargets.add(targetLabel);
          }
          continue;
        }

        const withUtilization: Array<{
          target: CompoundV3Target;
          targetLabel: string;
          utilization: bigint;
          totalSupplyRaw: bigint | null;
          baseTokenAddress: string;
          decimals: number;
        }> = [];
        for (let idx = 0; idx < entries.length; idx += 1) {
          const { target, targetLabel } = entries[idx]!;
          const utilRes = firstPassResults[idx * 3];
          const supplyRes = firstPassResults[idx * 3 + 1];
          const baseTokenRes = firstPassResults[idx * 3 + 2];
          const baseTokenAddress = baseTokenRes?.success ? parseBaseTokenAddress(baseTokenRes.returnData) : null;
          if (!baseTokenAddress) {
            recordOptionalRpcMiss(telemetry, chain, targetLabel, "base-token-unavailable");
            accountedTargets.add(targetLabel);
            continue;
          }
          const deployment = deploymentFor(target.stablecoinId, chain);
          if (!deployment) {
            recordOptionalRpcMiss(telemetry, chain, targetLabel, "asset-decimals-unavailable");
            accountedTargets.add(targetLabel);
            continue;
          }
          if (baseTokenAddress !== deployment.address.toLowerCase()) {
            recordOptionalRpcMiss(telemetry, chain, targetLabel, "base-token-mismatch");
            accountedTargets.add(targetLabel);
            continue;
          }
          const utilization = utilRes?.success ? parseUint256Hex(utilRes.returnData) : null;
          if (utilization == null) {
            recordOptionalRpcMiss(telemetry, chain, targetLabel, "utilization-unavailable");
            accountedTargets.add(targetLabel);
            continue;
          }
          const totalSupplyRaw = supplyRes?.success ? parseUint256Hex(supplyRes.returnData) : null;
          withUtilization.push({
            target,
            targetLabel,
            utilization,
            totalSupplyRaw,
            baseTokenAddress,
            decimals: deployment.decimals,
          });
        }
        if (withUtilization.length === 0) continue;

        // Multicall3 pass 2: read getSupplyRate(utilization) for every Comet with valid utilization.
        const rateCalls: EvmMulticall3Call[] = withUtilization.map(({ target, targetLabel, utilization }) => ({
          label: `${targetLabel}:rate`,
          target: target.comet,
          callData: COMPOUND_V3_GET_SUPPLY_RATE + encodeUint256(utilization),
          allowFailure: true,
        }));
        const rateResults = await runOptionalRpcEndpointPasses<EvmMulticall3Result[]>(
          extraRpcUrls,
          chainDeadlineMs,
          (attempt) =>
            fetchEvmMulticall3Aggregate3AtBlock(chain, rateCalls, head.number, {
              observedHeadBlock: head.number,
              extraRpcUrls,
              signal: budget.signal,
              maxRetries: 0,
              timeoutMs: attempt.timeoutMs,
              deadlineMs: attempt.deadlineMs,
            }),
        );

        for (let idx = 0; idx < withUtilization.length; idx += 1) {
          const { target, targetLabel, totalSupplyRaw, baseTokenAddress, decimals } = withUtilization[idx]!;
          const rateRes = rateResults?.[idx];
          const perSecondRate = rateRes?.success ? parseUint256Hex(rateRes.returnData) : null;
          if (perSecondRate == null || perSecondRate === 0n) {
            recordOptionalRpcMiss(
              telemetry,
              chain,
              targetLabel,
              perSecondRate === 0n ? "zero-supply-rate" : "supply-rate-unavailable",
            );
            accountedTargets.add(targetLabel);
            continue;
          }

          const ratePerSecond = finiteDecimalNumberFromBigInt(perSecondRate, 18);
          if (ratePerSecond == null) {
            recordOptionalRpcMiss(telemetry, chain, targetLabel, "supply-rate-overflow");
            accountedTargets.add(targetLabel);
            continue;
          }
          const apy = (Math.pow(1 + ratePerSecond, SECONDS_PER_YEAR) - 1) * 100;
          if (!Number.isFinite(apy) || apy <= 0) {
            recordOptionalRpcMiss(telemetry, chain, targetLabel, "non-positive-apy");
            accountedTargets.add(targetLabel);
            continue;
          }

          if (totalSupplyRaw == null || totalSupplyRaw === 0n) {
            recordOptionalRpcMiss(
              telemetry,
              chain,
              targetLabel,
              totalSupplyRaw === 0n ? "zero-tvl" : "tvl-unavailable",
            );
            accountedTargets.add(targetLabel);
            continue;
          }
          const evidence = prices?.get(target.stablecoinId);
          const sourceTvlUsd = yieldTokenTvlUsd(totalSupplyRaw, decimals, evidence);
          if (sourceTvlUsd == null) {
            const reason = observedUsdPrice(evidence) == null ? "usd-price-unavailable" : "invalid-usd-tvl";
            recordOptionalRpcMiss(telemetry, chain, targetLabel, reason);
            accountedTargets.add(targetLabel);
            continue;
          }

          results.push({
            ...target,
            baseTokenAddress,
            yield: {
              currentApy: apy, apyBase: apy, apyReward: null,
              sourcePool: target.comet, sourceTvlUsd, dataSource: "protocol-api",
              exchangeRate: null,
              sourceKey: `protocol-api:compound-v3-supply:${chain}:${target.comet.toLowerCase()}`,
              yieldSource: `Compound V3 (${chain})`,
              yieldType: "lending-opportunity",
              sourceObservedAt: head.timestamp,
              comparisonAnchorObservedAt: null,
            },
          });
          telemetry.resolvedTargetCount += 1;
          accountedTargets.add(targetLabel);
        }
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
          message: "Compound V3 chain batch failed",
          metadata: { chain, targetCount: entries.length },
          error,
        });
        for (const { targetLabel } of entries) {
          if (accountedTargets.has(targetLabel)) continue;
          recordOptionalRpcMiss(telemetry, chain, targetLabel, "rpc-exception");
          accountedTargets.add(targetLabel);
        }
      }
    }

    finalizeOptionalRpcTelemetry(
      "compound-v3",
      telemetry,
      targets,
      accountedTargets,
      results.length,
      budget.budgetController.signal.aborted,
      buildCompoundTargetLabel,
    );
    return { results, telemetry };
  } finally {
    budget.cleanup();
  }
}
