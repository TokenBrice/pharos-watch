import { PRICE_PROBE_MAX_AGE_SEC } from "@shared/types/price";
import {
  buildDexMeasuredExecutionTargetId,
  DexMeasuredExecutionTargetSchema,
  type DexMeasuredExecutionTarget,
  type DexMeasuredExecutionUniswapV4PoolProof,
} from "@shared/types/measured-execution";
import { createTimeoutSignal } from "@shared/lib/timeout-signal";
import type { ChainRpcConfig } from "../../lib/chain-registry";
import { mapWithConcurrency } from "../../lib/concurrency";
import { fetchEvmBlockHeader, fetchEvmBlockHeaderAtTag, forkChainRpcs } from "../../lib/evm-rpc";
import { isDexMeasuredExecutionTargetScoreEligible, resolveTargetDeployment, type TargetDeployment } from "./admission";
import { EVM_SINGLE_CALL_QUOTE_BATCH_SIZE, type EvmSingleCallQuoteBatchInput, type EvmSingleCallQuoteOutcome } from "./evm-quote-plan";
import { createDexMeasuredExecutionRpcBudget, type DexMeasuredExecutionRpcBudget, type DexMeasuredRawQuotePoint } from "./profiles";
import { quoteAeroPricingRoutes, isMetaquoterPartialFill, quoteQuoterV2Requests, resolveQuoterV2PoolBindings } from "./quoter-v2";
import { isMetaquoterProfile, resolveAeroPricingDeployment, isTickSpacingQuoterV2Profile, verifyDexMeasuredExecutionDeployment } from "./registry";
import {
  computeUniswapV4SpotBoundAmountOut,
  quoteUniswapV4Requests,
  resolveUniswapV4PoolBindings,
  verifyUniswapV4Deployment,
} from "./uniswap-v4";

export { PRICE_PROBE_MAX_AGE_SEC } from "@shared/types/price";
const REQUEST_TIMEOUT_MS = 2_500;
const MAX_HEAD_SKEW_SEC = 5;
type Deployment = Extract<TargetDeployment, { kind: "quoter-v2" | "uniswap-v4" }>;
type Pin = Required<Omit<EvmSingleCallQuoteBatchInput, "requests">> & { blockTimestamp: number };
export interface PriceQuote {
  target: DexMeasuredExecutionTarget;
  blockNumber: number;
  blockHash: `0x${string}`;
  blockTimestamp: number;
  small: DexMeasuredRawQuotePoint;
  depth: DexMeasuredRawQuotePoint;
}

function probeDeployment(target: DexMeasuredExecutionTarget, allowPricingTargets = false): Deployment | null {
  if (!DexMeasuredExecutionTargetSchema.safeParse(target).success ||
    (!allowPricingTargets && !isDexMeasuredExecutionTargetScoreEligible(target))) return null;
  const aero = isMetaquoterProfile(target.adapterProfileId);
  const config = allowPricingTargets === true && aero ? resolveAeroPricingDeployment(target) : null;
  if (aero ? !config : target.pricingFactoryAddress != null) return null;
  const deployment = config ? { kind: "quoter-v2" as const, config } : resolveTargetDeployment(target);
  if (deployment?.kind !== "quoter-v2" && deployment?.kind !== "uniswap-v4") return null;
  const { chain, protocol, adapterProfileId, tokenIn, tokenOut, poolTokenAddresses: tokens } = target;
  if (deployment.config.chain !== chain || deployment.config.protocol !== protocol ||
    deployment.config.adapterProfileId !== adapterProfileId || tokenIn.trackedAssetId !== target.stablecoinId ||
    tokens?.length !== 2 || tokens[0] >= tokens[1] || tokenIn.address === tokenOut.address ||
    !tokens.includes(tokenIn.address) || !tokens.includes(tokenOut.address) ||
    target.targetId !== buildDexMeasuredExecutionTargetId({
      ...target, tokenInAddress: tokenIn.address, tokenOutAddress: tokenOut.address,
    })) return null;

  // V4 validates the complete hook-free PoolKey against the pool id during binding.
  if (deployment.kind === "quoter-v2") {
    if (protocol !== "uniswap-v3" && protocol !== "pancakeswap" &&
      !(protocol === "aerodrome-slipstream" && chain === "base") &&
      !aero) return null;
    const validKey = isTickSpacingQuoterV2Profile(adapterProfileId)
      ? target.tickSpacing != null && target.feePips == null
      : target.feePips != null && target.tickSpacing == null;
    // A zero address returned by getPool means the factory has no such pool.
    if (!validKey || target.hookAddress != null || /0x0{40}$/i.test(target.poolId.trim())) return null;
  }
  return deployment;
}

/** A reviewed pool may be indexed only under its stable counterparty. Bind
 * the original descriptor before deriving a new exact-input sell request.
 * The old rate, balances and quote proofs supply no part of the result. */
export function reversePriceProbeTarget(target: DexMeasuredExecutionTarget, allowPricingTargets = false): DexMeasuredExecutionTarget | null {
  const { tokenIn: tokenOut, tokenOut: tokenIn } = target;
  const stablecoinId = tokenIn.trackedAssetId;
  if (!stablecoinId || stablecoinId === target.stablecoinId || !probeDeployment(target, allowPricingTargets)) return null;
  return {
    ...target, stablecoinId, tokenIn, tokenOut, retainedPoolPriceUsd: tokenIn.referencePriceUsd,
    targetId: buildDexMeasuredExecutionTargetId({
      ...target, stablecoinId, tokenInAddress: tokenIn.address, tokenOutAddress: tokenOut.address,
    }),
  };
}

async function bindPools(deployment: Deployment, targets: DexMeasuredExecutionTarget[], pin: Pin) {
  if (deployment.kind === "uniswap-v4") {
    const verified = await verifyUniswapV4Deployment({ ...pin, deployment: deployment.config });
    if (!verified.ok) return verified.reason;
    return resolveUniswapV4PoolBindings({
      ...pin, requests: targets.map((target) => ({
        target, deployment: deployment.config, runtimeEvidence: verified.runtimeEvidence,
      })),
    });
  }
  const verified = await verifyDexMeasuredExecutionDeployment({ ...pin, deployment: deployment.config });
  if (!verified.ok) return verified.reason;
  return resolveQuoterV2PoolBindings({
    ...pin, requests: targets.map((target) => ({
      target, factoryAddress: deployment.config.factoryAddress, factoryCodeHash: verified.factoryCodeHash,
    })),
  });
}

function validPoint(target: DexMeasuredExecutionTarget, point: DexMeasuredRawQuotePoint, pool?: DexMeasuredExecutionUniswapV4PoolProof) {
  if (point.reverted || BigInt(point.amountInRaw) <= 0n || BigInt(point.amountOutRaw) <= 0n) return false;
  if (pool) {
    const bound = computeUniswapV4SpotBoundAmountOut({
      amountInRaw: BigInt(point.amountInRaw), sqrtPriceX96: BigInt(pool.sqrtPriceX96),
      lpFeePips: pool.lpFee, zeroForOne: target.tokenIn.address === target.poolTokenAddresses![0],
    });
    return bound != null && BigInt(point.amountOutRaw) <= bound;
  }
  const after = point.adapterMetadata?.sqrtPriceX96After;
  return typeof after === "string" && BigInt(after) > 0n &&
    !isMetaquoterPartialFill(target.tokenIn.address, target.tokenOut.address, BigInt(after));
}

interface Group {
  deployment: Deployment;
  targets: DexMeasuredExecutionTarget[];
}

async function probeGroup({ deployment, targets }: Group, pin: Pin): Promise<Array<PriceQuote | string>> {
  if (deployment.kind === "quoter-v2" && isMetaquoterProfile(deployment.config.adapterProfileId)) {
    const verified = await verifyDexMeasuredExecutionDeployment({ ...pin, deployment: deployment.config });
    if (!verified.ok) return targets.map(() => pin.rpcBudget.stopReason ?? verified.reason);
    const rows = await quoteAeroPricingRoutes(targets, deployment.config.endpointAddress, pin);
    const { blockNumber, blockHash, blockTimestamp } = pin;
    return rows.map((row, i) => typeof row === "string" ? row :
      { target: targets[i], blockNumber, blockHash, blockTimestamp, ...row });
  }
  const bindings = await bindPools(deployment, targets, pin);
  if (typeof bindings === "string") return targets.map(() => pin.rpcBudget.stopReason ?? bindings);
  const results: Array<PriceQuote | string> = [];
  const bound = targets.flatMap((target, index) => {
    const binding = bindings[index];
    if (!binding?.proof) {
      results.push(binding?.failureReason ?? "pool-binding-unavailable");
      return [];
    }
    return [{ target, pool: "sqrtPriceX96" in binding.proof ? binding.proof : undefined }];
  });
  if (!bound.length) return results;
  const quote = deployment.kind === "uniswap-v4" ? quoteUniswapV4Requests : quoteQuoterV2Requests;
  const requests = bound.flatMap(({ target }) => [1_000, 10_000].map((inputUsd) =>
    ({ target, inputUsd, endpointAddress: deployment.config.endpointAddress })));
  // Keep complete pairs if a later multicall hits the local work deadline.
  // They still require the same closing block check as a complete group.
  const points: EvmSingleCallQuoteOutcome[] = [];
  for (let start = 0; start < requests.length; start += EVM_SINGLE_CALL_QUOTE_BATCH_SIZE) {
    if (pin.rpcBudget.stopReason) break;
    const batch = requests.slice(start, start + EVM_SINGLE_CALL_QUOTE_BATCH_SIZE);
    try {
      const rows = await quote({ ...pin, requests: batch });
      if (rows.length !== batch.length) break;
      points.push(...rows);
    } catch (error) {
      if (!pin.rpcBudget.stopReason) throw error;
      break;
    }
  }
  const { blockNumber, blockHash, blockTimestamp } = pin;
  bound.forEach(({ target, pool }, index) => {
    const first = points[index * 2], second = points[index * 2 + 1];
    if (!first || !second) {
      results.push(pin.rpcBudget.stopReason ?? "invalid-price-quote");
      return;
    }
    const small = first.point, depth = second.point;
    if (!small || !depth || !validPoint(target, small, pool) || !validPoint(target, depth, pool) ||
      BigInt(depth.amountInRaw) <= BigInt(small.amountInRaw) || BigInt(depth.amountOutRaw) <= BigInt(small.amountOutRaw)) {
      results.push(first.failureReason ?? second.failureReason ?? "invalid-price-quote");
    } else {
      results.push({ target, blockNumber, blockHash, blockTimestamp, small, depth });
    }
  });
  return results;
}

/** Price evidence only. The caller values raw outputs independently of the retained sizing marks. */
export async function probePriceRoutes(input: {
  targets: readonly DexMeasuredExecutionTarget[];
  chainRpcs: Map<string, ChainRpcConfig>;
  signal: AbortSignal;
  deadlineMs: number;
  maxRequests: number;
  allowPricingTargets?: boolean;
}): Promise<{ quotes: PriceQuote[]; requestsUsed: number; rejections: Record<string, number> }> {
  const { signal, deadlineMs, maxRequests } = input;
  signal.throwIfAborted();
  // Inherit existing demotions, but keep the probe's shorter timeouts local.
  const chainRpcs = forkChainRpcs(input.chainRpcs);
  const rejections: Record<string, number> = {};
  const reject = (reason: string, count = 1) => { rejections[reason] = (rejections[reason] ?? 0) + count; };
  const chains = new Map<string, Map<string, Group>>();
  for (const target of input.targets) {
    const deployment = probeDeployment(target, input.allowPricingTargets);
    if (!deployment) {
      reject("ineligible-target");
      continue;
    }
    const groups = chains.get(target.chain) ?? new Map<string, Group>();
    const key = deployment.kind === "quoter-v2"
      ? [target.adapterProfileId, deployment.config.endpointAddress, deployment.config.factoryAddress].join("|")
      : target.adapterProfileId;
    const group = groups.get(key) ?? { deployment, targets: [] };
    group.targets.push(target);
    groups.set(key, group);
    chains.set(target.chain, groups);
  }
  const start = Date.now();
  const remaining = Number.isFinite(deadlineMs) ? Math.max(0, deadlineMs - start) : 0;
  // Leave a request interval to verify already priced groups and a short
  // margin for settling the two workers before the publication deadline.
  const closeBy = start + remaining - Math.min(250, Math.floor(remaining / 10));
  const quoteBy = closeBy - Math.min(REQUEST_TIMEOUT_MS, Math.floor(remaining / 3));
  const physical = createDexMeasuredExecutionRpcBudget({
    deadlineMs: closeBy, maxRequests: Number.isSafeInteger(maxRequests) ? Math.max(0, maxRequests) : 0,
  });
  const reserved = new Set<string>();
  const closeWindow = createTimeoutSignal({ parentSignal: signal, timeoutMs: closeBy - start,
    timeoutReason: new DOMException("Price verification deadline", "TimeoutError") });
  const quoteWindow = createTimeoutSignal({ parentSignal: closeWindow.signal, timeoutMs: quoteBy - start,
    timeoutReason: new DOMException("Price quote deadline", "TimeoutError") });

  const probeChain = async ([chain, groups]: [string, Map<string, Group>]) => {
    const fail = (reason: string) => {
      for (const group of groups.values()) reject(reason, group.targets.length);
      return [];
    };
    const requestOptions = { timeoutMs: REQUEST_TIMEOUT_MS, rpcAffinity: {} };
    // A denied *work* request must not close the physical meter. Its final
    // credits are still usable by the chains holding reservations.
    const rpcBudget: DexMeasuredExecutionRpcBudget = {
      ...physical, deadlineMs: quoteBy, requestOptions,
      get requestsUsed() { return physical.requestsUsed; },
      get openChains() { return physical.openChains; },
      get remainingRequests() { return physical.remainingRequests - reserved.size; },
      get stopReason() {
        if (Date.now() >= quoteBy || quoteWindow.signal.aborted) return "runtime-deadline-exceeded";
        return this.remainingRequests <= 0 ? "request-budget-exhausted" : physical.stopReason;
      },
      tryConsume(count = 1) {
        return !this.stopReason && count <= this.remainingRequests && physical.tryConsume(count);
      },
    };
    const options = {
      ...requestOptions, chainRpcs, signal: quoteWindow.signal, deadlineMs: quoteBy, maxRetries: 0,
      minTimestampSec: Math.floor(Date.now() / 1000) - PRICE_PROBE_MAX_AGE_SEC,
      maxFutureSkewSec: MAX_HEAD_SKEW_SEC,
      beforeRequest: () => rpcBudget.tryConsume(),
    };
    try {
      signal.throwIfAborted();
      if (rpcBudget.stopReason) return fail(rpcBudget.stopReason);
      let head = await fetchEvmBlockHeaderAtTag(chain, "latest", options);
      if (!head) return fail(rpcBudget.stopReason ?? "block-header-unavailable");
      const skew = head.timestamp - Math.floor(Date.now() / 1000);
      if (skew > 0 && skew <= MAX_HEAD_SKEW_SEC && head.number > 1) {
        // Read a real preceding block. Never move the observation clock.
        head = await fetchEvmBlockHeader(chain, head.number - 1, { ...options, observedHeadBlock: head.number });
        if (!head) return fail(rpcBudget.stopReason ?? "block-header-unavailable");
      }
      const age = Math.floor(Date.now() / 1000) - head.timestamp;
      if (age < 0 || age > PRICE_PROBE_MAX_AGE_SEC) return fail(age < 0 ? "future-pinned-block" : "stale-pinned-block");
      if (rpcBudget.stopReason) return fail(rpcBudget.stopReason);
      reserved.add(chain);
      const pin = { blockNumber: head.number, blockHash: head.hash, blockTimestamp: head.timestamp,
        chainRpcs, signal: quoteWindow.signal, rpcBudget };
      const results: Array<PriceQuote | string> = [];
      for (const group of groups.values()) {
        signal.throwIfAborted();
        try {
          const stop = rpcBudget.stopReason;
          if (stop) results.push(...group.targets.map(() => stop));
          else results.push(...await probeGroup(group, pin));
        } catch {
          signal.throwIfAborted();
          results.push(...group.targets.map(() => rpcBudget.stopReason ?? "group-probe-failed"));
        }
      }
      if (results.some(result => typeof result !== "string")) {
        const close = await fetchEvmBlockHeader(chain, head.number, {
          ...options, signal: closeWindow.signal, deadlineMs: closeBy, observedHeadBlock: head.number,
          beforeRequest: () => {
            // Only the first attempt can spend our reserved credit. Physical
            // failovers must also leave the other chain's reservation intact.
            reserved.delete(chain);
            return physical.remainingRequests > reserved.size && physical.tryConsume();
          },
        });
        if (Date.now() >= closeBy || closeWindow.signal.aborted) return fail("runtime-deadline-exceeded");
        if (close?.number !== head.number || close.hash !== head.hash || close.timestamp !== head.timestamp) {
          return fail("canonical-check-failed");
        }
      }
      return results;
    } catch {
      signal.throwIfAborted();
      return fail(rpcBudget.stopReason ?? "chain-probe-failed");
    } finally {
      reserved.delete(chain);
    }
  };
  let lanes;
  try {
    lanes = await mapWithConcurrency([...chains], 2, probeChain, { signal });
  } finally {
    quoteWindow.dispose();
    closeWindow.dispose();
  }
  signal.throwIfAborted();
  const quotes: PriceQuote[] = [];
  // Earlier chains may have aged out while the other lanes were settling.
  const now = Math.floor(Date.now() / 1000);
  for (const result of lanes.flat()) {
    if (typeof result === "string") reject(result);
    else if (result.blockTimestamp > now) reject("future-pinned-block");
    else if (now - result.blockTimestamp > PRICE_PROBE_MAX_AGE_SEC) reject("stale-pinned-block");
    else quotes.push(result);
  }
  return { quotes, requestsUsed: physical.requestsUsed, rejections };
}
