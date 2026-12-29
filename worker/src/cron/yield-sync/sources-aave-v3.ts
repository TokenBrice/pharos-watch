import { getCronJobMeta } from "@shared/lib/cron-jobs";
import { toErrorMessage } from "@shared/lib/error-utils";
import { SECONDS_PER_MINUTE } from "@shared/lib/time-constants";
import { CHAIN_META } from "@shared/types/chain-identity";
import { finiteDecimalNumberFromBigInt } from "../../lib/bigint";
import { getChainRpc, type ChainRpcConfig } from "../../lib/chain-registry";
import { mapWithConcurrency } from "../../lib/concurrency";
import { readFreshPinnedHead } from "../../lib/evm-pinned-head";
import {
  fetchEvmBlockHeader,
  fetchEvmMulticall3Aggregate3AtBlock,
  fetchEvmRpcBatchDetailed,
  isHexBytes,
  parseUint256Hex,
  toBlockTag,
  type EvmMulticall3Call,
  type EvmMulticall3Result,
} from "../../lib/evm-rpc";
import { DECIMALS_SELECTOR, encodeAddress, TOTAL_SUPPLY_SELECTOR } from "../../lib/evm-selectors";
import { logWorkerEvent } from "../../lib/structured-log";
import { MIN_LENDING_POOL_APY } from "../../lib/yield-config/policy";
import {
  buildOptionalRpcUrls,
  computeOptionalRpcTargetBudgetMs,
  createOptionalRateHeadReader,
  createOptionalRpcFamilyTelemetry,
  createOptionalSourceBudget,
  deploymentFor,
  finalizeOptionalRpcTelemetry,
  logOptionalRpcTelemetry,
  observedUsdPrice,
  OPTIONAL_PROTOCOL_RPC_REQUEST_TIMEOUT_MS,
  recordOptionalRpcMiss,
  runOptionalRpcEndpointPasses,
  type OptionalRpcFamilyTelemetry,
  type YieldPriceEvidence,
} from "./optional-source-runtime";

const SECONDS_PER_YEAR = 31_536_000;
const AAVE_V3_RPC_BUDGET_MS = 28_000;
const AAVE_V3_RPC_MAX_CONCURRENCY = getCronJobMeta("sync-yield-supplemental")!.maxConnections!;
// Bound each Multicall3 aggregate3 payload so large chains (Ethereum Aave V3 + SparkLend)
// split cleanly into ~64-call chunks instead of exceeding public RPC calldata/gas caps.
const AAVE_V3_MULTICALL_BATCH_SIZE = 64;

const AAVE_V3_POOL_ADDRESSES: Record<string, string> = {
  ethereum: "0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2",
  arbitrum: "0x794a61358D6845594F94dc1DB02A252b5b4814aD",
  base: "0xA238Dd80C259a72e81d7e4664a9801593F98d1c5",
};
const AAVE_GET_RESERVE_DATA_SELECTOR = "0x35ea6a75";
const AAVE_RESERVE_DATA_CURRENT_LIQUIDITY_RATE_WORD = 2;
const AAVE_RESERVE_DATA_ATOKEN_ADDRESS_WORD = 8;

function rayToApy(currentLiquidityRate: bigint): number {
  const liquidityRate = finiteDecimalNumberFromBigInt(currentLiquidityRate, 27);
  if (liquidityRate == null) return Number.NaN;
  const ratePerSecond = liquidityRate / SECONDS_PER_YEAR;
  return (Math.pow(1 + ratePerSecond, SECONDS_PER_YEAR) - 1) * 100;
}

function readAbiWord(strippedHex: string, wordIndex: number): string | null {
  const start = wordIndex * 64;
  const end = start + 64;
  if (strippedHex.length < end) return null;
  return strippedHex.slice(start, end);
}

function readAbiAddress(strippedHex: string, wordIndex: number): string | null {
  const word = readAbiWord(strippedHex, wordIndex);
  if (!word) return null;
  const address = `0x${word.slice(24)}`;
  return /^0x[0-9a-fA-F]{40}$/.test(address) && address !== "0x0000000000000000000000000000000000000000"
    ? address
    : null;
}

export interface AaveV3PoolVenue {
  venueProtocol: string;
  sourceKeyPrefix: string;
  projectLabel: string;
  poolAddress: string;
  extraRpcUrls?: readonly string[];
}

interface PinnedReserveVenue {
  venueProtocol: string;
  sourceKeyPrefix: string;
  projectLabel: string;
  poolAddress: string;
  aToken: string;
  rpcUrl: string;
}

export interface AaveV3RateTarget {
  venue?: PinnedReserveVenue;
  poolVenue?: AaveV3PoolVenue;
  stablecoinId: string;
  symbol: string;
  chain: string;
  assetAddress: string;
  assetDecimals?: number;
  usdPriceEvidence?: YieldPriceEvidence;
}

function buildAaveTargetLabel(target: AaveV3RateTarget): string {
  const prefix = target.venue?.sourceKeyPrefix ?? target.poolVenue?.sourceKeyPrefix ?? "";
  return `${prefix}${target.chain}:${target.symbol}:${target.assetAddress.toLowerCase()}`;
}

export interface AaveV3SupplyRateRow {
  venue?: PinnedReserveVenue;
  poolVenue?: AaveV3PoolVenue;
  sourceObservedAt: number;
  stablecoinId: string;
  symbol: string;
  chain: string;
  assetAddress: string;
  apy: number;
  sourceTvlUsd: number;
}

export interface AaveV3RateResult {
  results: AaveV3SupplyRateRow[];
  telemetry: OptionalRpcFamilyTelemetry;
}

// Somnia does not support EIP-1898. Bracket one numbered state batch with
// matching headers on the same reviewed endpoint. Never retry at latest.
async function readPinnedReserve(
  target: AaveV3RateTarget, venue: PinnedReserveVenue, callData: string, signal: AbortSignal, deadlineMs: number,
) {
  const { assetAddress, assetDecimals, chain, stablecoinId } = target;
  const asset = deploymentFor(stablecoinId, chain);
  if (!asset || asset.address.toLowerCase() !== assetAddress || asset.decimals !== assetDecimals) return null;
  const options = {
    extraRpcUrls: [venue.rpcUrl], signal, deadlineMs, maxRetries: 0, timeoutMs: OPTIONAL_PROTOCOL_RPC_REQUEST_TIMEOUT_MS,
  };
  const head = await readFreshPinnedHead(chain, options, { maxAgeSec: SECONDS_PER_MINUTE });
  if (!head.ok) return null;
  const block = toBlockTag(head.header.number);
  const calls = [
    [venue.poolAddress, callData],
    [venue.aToken, "0xb16a19de"], // UNDERLYING_ASSET_ADDRESS()
    [assetAddress, DECIMALS_SELECTOR],
    [venue.aToken, DECIMALS_SELECTOR],
    [venue.aToken, TOTAL_SUPPLY_SELECTOR],
  ].map(([to, data]) => ({ method: "eth_call", params: [{ to, data }, block] }));
  const batch = await fetchEvmRpcBatchDetailed(chain, [{ method: "eth_chainId", params: [] }, ...calls], options);
  if (!batch || batch.errors.length || batch.results.length !== calls.length + 1) return null;
  const [chainId, hex, ...words] = batch.results;
  const expectedChainId = CHAIN_META[chain]?.evmChainId;
  if (expectedChainId == null || chainId !== "0x" + expectedChainId.toString(16) ||
      !isHexBytes(hex) || hex.length !== 2 + 15 * 64 ||
      words.some((value) => typeof value !== "string" || !/^0x[0-9a-f]{64}$/i.test(value))) return null;
  const [underlying, decimals, receiptDecimals, supply] = words.map(parseUint256Hex);
  const aTokenWord = readAbiWord(hex.slice(2), AAVE_RESERVE_DATA_ATOKEN_ADDRESS_WORD);
  if (underlying !== BigInt(assetAddress) || decimals !== BigInt(assetDecimals) || receiptDecimals !== decimals ||
      supply == null || aTokenWord?.toLowerCase() !== encodeAddress(venue.aToken)) return null;
  const config = BigInt(hex.slice(0, 66));
  // V3 ReserveConfigurationMap: decimals [48..55], active 56, frozen 57, paused 60.
  if (((config >> 48n) & 255n) !== decimals) return null;
  const check = await fetchEvmBlockHeader(chain, head.header.number, options);
  if (check?.hash !== head.header.hash || check.timestamp !== head.header.timestamp) return null;
  return { hex, supply, ...head.header };
}

export async function fetchAaveV3SupplyRates(
  targets: AaveV3RateTarget[],
  signal?: AbortSignal,
  chainRpcs?: Map<string, ChainRpcConfig>,
  options?: { budgetMs?: number; maxConcurrency?: number },
): Promise<AaveV3RateResult> {
  const results: AaveV3SupplyRateRow[] = [];
  const telemetry = createOptionalRpcFamilyTelemetry(targets.length);
  telemetry.activeTargetCount = 0;
  telemetry.activeMissingTargetCount = 0;
  telemetry.failedChains = [];
  const failedChainsSet = new Set<string>();
  const recordFailedChain = (chain: string) => {
    if (!failedChainsSet.has(chain)) {
      failedChainsSet.add(chain);
      telemetry.failedChains!.push(chain);
    }
  };
  const accountedTargets = new Set<string>();
  const resolvedTargets = new Set<string>();

  if (!chainRpcs || targets.length === 0) {
    if (!chainRpcs && targets.length > 0) {
      for (const target of targets) {
        const targetLabel = buildAaveTargetLabel(target);
        recordOptionalRpcMiss(telemetry, target.chain, targetLabel, "no-chain-rpcs");
      }
    }
    logOptionalRpcTelemetry("aave-v3", telemetry);
    return { results, telemetry };
  }

  const budget = createOptionalSourceBudget("Aave V3 supply rates", options?.budgetMs ?? AAVE_V3_RPC_BUDGET_MS, signal);
  const readHead = createOptionalRateHeadReader(budget.signal, 2);
  const aaveBatchSize = Math.min(options?.maxConcurrency ?? AAVE_V3_RPC_MAX_CONCURRENCY, AAVE_V3_RPC_MAX_CONCURRENCY);

  const pinnedTargets: AaveV3RateTarget[] = [];
  const multicallByChain = new Map<string, Array<{ target: AaveV3RateTarget; poolAddress: string; targetLabel: string }>>();

  for (const target of targets) {
    const targetLabel = buildAaveTargetLabel(target);
    if (target.venue) {
      pinnedTargets.push(target);
      continue;
    }
    const poolAddress = target.poolVenue?.poolAddress ?? AAVE_V3_POOL_ADDRESSES[target.chain];
    if (!poolAddress) {
      recordOptionalRpcMiss(telemetry, target.chain, targetLabel, "unsupported-pool-chain");
      accountedTargets.add(targetLabel);
      continue;
    }
    const group = multicallByChain.get(target.chain) ?? [];
    group.push({ target, poolAddress, targetLabel });
    multicallByChain.set(target.chain, group);
  }

  const chainEntries = [...multicallByChain.entries()];
  const totalWorkUnits = chainEntries.length + pinnedTargets.length;

  try {
    // Multicall3 chains: 1 `aggregate3` call per chain for getReserveData across
    // every Aave-V3-ABI pool on that chain (e.g., Aave V3 + SparkLend on Ethereum),
    // followed by 1 `aggregate3` call per chain for active aToken.totalSupply().
    await mapWithConcurrency(
      chainEntries,
      aaveBatchSize,
      async ([chain, entries], chainIndex) => {
        if (budget.budgetController.signal.aborted) {
          telemetry.budgetExhausted = true;
          return;
        }
        const rpc = getChainRpc(chainRpcs, chain);
        const extraChainUrls = entries.find((entry) => entry.target.poolVenue?.extraRpcUrls?.length)
          ?.target.poolVenue?.extraRpcUrls;
        const rpcUrls = extraChainUrls?.length
          ? [...extraChainUrls]
          : buildOptionalRpcUrls(rpc, chainIndex);
        if (rpcUrls.length === 0) {
          recordFailedChain(chain);
          for (const { targetLabel } of entries) {
            recordOptionalRpcMiss(telemetry, chain, targetLabel, "no-rpc-config");
            accountedTargets.add(targetLabel);
          }
          return;
        }

        const chainDeadlineMs = Date.now() + computeOptionalRpcTargetBudgetMs(
          budget.deadlineMs - Date.now(),
          Math.max(1, Math.ceil((totalWorkUnits - chainIndex) / aaveBatchSize)),
        );

        telemetry.attemptedCount += entries.length;
        try {
          const head = await readHead(chain, rpcUrls, chainDeadlineMs);
          if (!head) {
            recordFailedChain(chain);
            for (const { targetLabel } of entries) {
              recordOptionalRpcMiss(telemetry, chain, targetLabel, "block-header-unavailable");
              accountedTargets.add(targetLabel);
            }
            return;
          }

          const reserveCalls: EvmMulticall3Call[] = entries.map(({ target, poolAddress, targetLabel }) => ({
            label: targetLabel,
            target: poolAddress,
            callData: `${AAVE_GET_RESERVE_DATA_SELECTOR}${encodeAddress(target.assetAddress)}`,
            allowFailure: true,
          }));
          const reserveResults = await runOptionalRpcEndpointPasses<EvmMulticall3Result[]>(
            rpcUrls,
            chainDeadlineMs,
            (attempt) =>
              fetchEvmMulticall3Aggregate3AtBlock(chain, reserveCalls, head.number, {
                observedHeadBlock: head.number,
                extraRpcUrls: rpcUrls,
                multicallBatchSize: AAVE_V3_MULTICALL_BATCH_SIZE,
                signal: budget.signal,
                maxRetries: 0,
                timeoutMs: attempt.timeoutMs,
                deadlineMs: attempt.deadlineMs,
              }),
          );
          if (!reserveResults || reserveResults.length !== entries.length) {
            recordFailedChain(chain);
            for (const { targetLabel } of entries) {
              recordOptionalRpcMiss(telemetry, chain, targetLabel, "reserve-data-unavailable");
              accountedTargets.add(targetLabel);
            }
            return;
          }

          const activeReserves: Array<{
            target: AaveV3RateTarget;
            targetLabel: string;
            apy: number;
            aTokenAddress: string;
          }> = [];
          let pass1ValidCount = 0;

          for (let idx = 0; idx < entries.length; idx += 1) {
            const { target, targetLabel } = entries[idx]!;
            const callResult = reserveResults[idx];
            const hex = callResult?.success ? callResult.returnData : null;
            if (!hex || hex.length < 2 || hex === "0x") {
              recordOptionalRpcMiss(telemetry, chain, targetLabel, "reserve-data-unavailable");
              accountedTargets.add(targetLabel);
              continue;
            }
            const stripped = hex.slice(2);
            if (stripped.length < 9 * 64 || stripped.length % 64 !== 0 || !/^[0-9a-fA-F]+$/.test(stripped)) {
              recordOptionalRpcMiss(telemetry, chain, targetLabel, "reserve-data-short");
              accountedTargets.add(targetLabel);
              continue;
            }
            const config = BigInt(hex.slice(0, 66));
            // ReserveConfigurationMap bits 56, 57 and 60 are active, frozen and paused.
            const acceptsDeposits = ((config >> 56n) & 0x13n) === 1n;
            const offset = AAVE_RESERVE_DATA_CURRENT_LIQUIDITY_RATE_WORD * 64;
            const currentLiquidityRate = BigInt("0x" + stripped.slice(offset, offset + 64));
            const apy = rayToApy(currentLiquidityRate);
            // A verified ineligible reserve resolves the probe, allowing stale offers to leave the family cache.
            if (!acceptsDeposits || currentLiquidityRate === 0n) {
              pass1ValidCount += 1;
              resolvedTargets.add(targetLabel);
              telemetry.resolvedTargetCount = resolvedTargets.size;
              accountedTargets.add(targetLabel);
              continue;
            }
            if (!Number.isFinite(apy) || apy <= 0) {
              recordOptionalRpcMiss(telemetry, chain, targetLabel, "non-positive-apy");
              accountedTargets.add(targetLabel);
              continue;
            }
            const aTokenAddress = readAbiAddress(stripped, AAVE_RESERVE_DATA_ATOKEN_ADDRESS_WORD);
            if (!aTokenAddress) {
              recordOptionalRpcMiss(telemetry, chain, targetLabel, "atoken-address-unavailable");
              accountedTargets.add(targetLabel);
              continue;
            }
            pass1ValidCount += 1;
            activeReserves.push({ target, targetLabel, apy, aTokenAddress });
          }

          if (pass1ValidCount === 0) {
            recordFailedChain(chain);
            return;
          }
          if (activeReserves.length === 0) return;

          telemetry.activeTargetCount = (telemetry.activeTargetCount ?? 0) + activeReserves.length;

          const supplyCalls: EvmMulticall3Call[] = activeReserves.map(({ targetLabel, aTokenAddress }) => ({
            label: targetLabel,
            target: aTokenAddress,
            callData: TOTAL_SUPPLY_SELECTOR,
            allowFailure: true,
          }));
          const supplyResults = await runOptionalRpcEndpointPasses<EvmMulticall3Result[]>(
            rpcUrls,
            chainDeadlineMs,
            (attempt) =>
              fetchEvmMulticall3Aggregate3AtBlock(chain, supplyCalls, head.number, {
                observedHeadBlock: head.number,
                extraRpcUrls: rpcUrls,
                multicallBatchSize: AAVE_V3_MULTICALL_BATCH_SIZE,
                signal: budget.signal,
                maxRetries: 0,
                timeoutMs: attempt.timeoutMs,
                deadlineMs: attempt.deadlineMs,
              }),
          );
          if (!supplyResults || supplyResults.length !== activeReserves.length) {
            recordFailedChain(chain);
          }

          let pass2ValidSupplyCount = 0;
          for (let idx = 0; idx < activeReserves.length; idx += 1) {
            const { target, targetLabel, apy } = activeReserves[idx]!;
            const supplyResult = supplyResults?.[idx];
            const aTokenSupplyRaw = supplyResult?.success ? parseUint256Hex(supplyResult.returnData) : null;
            if (aTokenSupplyRaw == null || aTokenSupplyRaw === 0n) {
              telemetry.activeMissingTargetCount = (telemetry.activeMissingTargetCount ?? 0) + 1;
              recordOptionalRpcMiss(
                telemetry,
                chain,
                targetLabel,
                aTokenSupplyRaw === 0n ? "zero-tvl" : "tvl-unavailable",
              );
              accountedTargets.add(targetLabel);
              continue;
            }
            pass2ValidSupplyCount += 1;
            const decimals = target.assetDecimals ?? deploymentFor(target.stablecoinId, chain)?.decimals;
            const underlyingQuantity = decimals == null ? null : finiteDecimalNumberFromBigInt(aTokenSupplyRaw, decimals);
            if (underlyingQuantity == null || underlyingQuantity <= 0) {
              telemetry.activeMissingTargetCount = (telemetry.activeMissingTargetCount ?? 0) + 1;
              recordOptionalRpcMiss(telemetry, chain, targetLabel, "invalid-tvl");
              accountedTargets.add(targetLabel);
              continue;
            }
            const price = observedUsdPrice(target.usdPriceEvidence);
            if (price == null) {
              telemetry.activeMissingTargetCount = (telemetry.activeMissingTargetCount ?? 0) + 1;
              recordOptionalRpcMiss(telemetry, chain, targetLabel, "usd-price-unavailable");
              accountedTargets.add(targetLabel);
              continue;
            }
            const sourceTvlUsd = underlyingQuantity * price;
            if (!Number.isFinite(sourceTvlUsd) || sourceTvlUsd <= 0) {
              telemetry.activeMissingTargetCount = (telemetry.activeMissingTargetCount ?? 0) + 1;
              recordOptionalRpcMiss(telemetry, chain, targetLabel, "invalid-usd-tvl");
              accountedTargets.add(targetLabel);
              continue;
            }

            results.push({
              stablecoinId: target.stablecoinId,
              symbol: target.symbol,
              chain,
              assetAddress: target.assetAddress,
              ...(target.poolVenue ? { poolVenue: target.poolVenue } : {}),
              sourceObservedAt: head.timestamp,
              apy,
              sourceTvlUsd,
            });
            resolvedTargets.add(targetLabel);
            telemetry.resolvedTargetCount = resolvedTargets.size;
            accountedTargets.add(targetLabel);
          }
          if (pass2ValidSupplyCount === 0) {
            recordFailedChain(chain);
          }
        } catch (err) {
          if (signal?.aborted) throw err instanceof Error ? err : new Error(String(err));
          if (budget.budgetController.signal.aborted) {
            telemetry.budgetExhausted = true;
            return;
          }
          recordFailedChain(chain);
          logWorkerEvent({
            scope: "lib",
            job: "sync-yield-data",
            level: "warn",
            event: "aave-v3-reserve-fetch-failed",
            message: "Failed to fetch Aave V3 multicall reserve data",
            source: "aave-v3",
            metadata: { chain, targetCount: entries.length },
            error: toErrorMessage(err),
          });
          for (const { targetLabel } of entries) {
            if (accountedTargets.has(targetLabel)) continue;
            recordOptionalRpcMiss(telemetry, chain, targetLabel, "rpc-exception");
            accountedTargets.add(targetLabel);
          }
        }
      },
      { signal },
    );

    // Pinned reserves (e.g. SomniaLend, where the chain lacks EIP-1898 and uses a bracketed batch).
    for (let i = 0; i < pinnedTargets.length; i += 1) {
      if (budget.budgetController.signal.aborted) {
        telemetry.budgetExhausted = true;
        break;
      }
      const target = pinnedTargets[i]!;
      const venue = target.venue!;
      const targetLabel = buildAaveTargetLabel(target);
      const batchDeadlineMs = Date.now() + computeOptionalRpcTargetBudgetMs(
        budget.deadlineMs - Date.now(),
        pinnedTargets.length - i,
      );
      const callData = AAVE_GET_RESERVE_DATA_SELECTOR + encodeAddress(target.assetAddress);
      try {
        telemetry.attemptedCount += 1;
        const pin = await readPinnedReserve(target, venue, callData, budget.signal, batchDeadlineMs);
        if (!pin) {
          recordOptionalRpcMiss(telemetry, target.chain, targetLabel, "pinned-reserve-unavailable");
          accountedTargets.add(targetLabel);
          continue;
        }
        const stripped = pin.hex.slice(2);
        const config = BigInt(pin.hex.slice(0, 66));
        const acceptsDeposits = ((config >> 56n) & 0x13n) === 1n;
        const offset = AAVE_RESERVE_DATA_CURRENT_LIQUIDITY_RATE_WORD * 64;
        const currentLiquidityRate = BigInt("0x" + stripped.slice(offset, offset + 64));
        const apy = rayToApy(currentLiquidityRate);
        if (!acceptsDeposits || currentLiquidityRate === 0n || apy < MIN_LENDING_POOL_APY) {
          resolvedTargets.add(targetLabel);
          telemetry.resolvedTargetCount = resolvedTargets.size;
          accountedTargets.add(targetLabel);
          continue;
        }
        if (!Number.isFinite(apy) || apy <= 0) {
          recordOptionalRpcMiss(telemetry, target.chain, targetLabel, "non-positive-apy");
          accountedTargets.add(targetLabel);
          continue;
        }
        if (pin.supply === 0n) {
          recordOptionalRpcMiss(telemetry, target.chain, targetLabel, "zero-tvl");
          accountedTargets.add(targetLabel);
          continue;
        }
        const decimals = target.assetDecimals ?? deploymentFor(target.stablecoinId, target.chain)?.decimals;
        const underlyingQuantity = decimals == null ? null : finiteDecimalNumberFromBigInt(pin.supply, decimals);
        if (underlyingQuantity == null || underlyingQuantity <= 0) {
          recordOptionalRpcMiss(telemetry, target.chain, targetLabel, "invalid-tvl");
          accountedTargets.add(targetLabel);
          continue;
        }
        const price = observedUsdPrice(target.usdPriceEvidence);
        if (price == null) {
          recordOptionalRpcMiss(telemetry, target.chain, targetLabel, "usd-price-unavailable");
          accountedTargets.add(targetLabel);
          continue;
        }
        const sourceTvlUsd = underlyingQuantity * price;
        if (!Number.isFinite(sourceTvlUsd) || sourceTvlUsd <= 0) {
          recordOptionalRpcMiss(telemetry, target.chain, targetLabel, "invalid-usd-tvl");
          accountedTargets.add(targetLabel);
          continue;
        }
        results.push({
          stablecoinId: target.stablecoinId,
          symbol: target.symbol,
          chain: target.chain,
          assetAddress: target.assetAddress,
          venue,
          sourceObservedAt: pin.timestamp,
          apy,
          sourceTvlUsd,
        });
        resolvedTargets.add(targetLabel);
        telemetry.resolvedTargetCount = resolvedTargets.size;
        accountedTargets.add(targetLabel);
      } catch (err) {
        if (signal?.aborted) throw err instanceof Error ? err : new Error(String(err));
        if (budget.budgetController.signal.aborted) {
          telemetry.budgetExhausted = true;
          break;
        }
        logWorkerEvent({
          scope: "lib",
          job: "sync-yield-data",
          level: "warn",
          event: "aave-v3-reserve-fetch-failed",
          message: "Failed to fetch pinned Aave V3 reserve data",
          source: venue.venueProtocol,
          metadata: { chain: target.chain, symbol: target.symbol },
          error: toErrorMessage(err),
        });
        recordOptionalRpcMiss(telemetry, target.chain, targetLabel, "rpc-exception");
        accountedTargets.add(targetLabel);
      }
    }

    finalizeOptionalRpcTelemetry(
      "aave-v3",
      telemetry,
      targets,
      accountedTargets,
      results.length,
      budget.budgetController.signal.aborted,
      buildAaveTargetLabel,
    );
    return { results, telemetry };
  } finally {
    budget.cleanup();
  }
}
