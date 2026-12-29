import { CURVE_LITE_DEPLOYMENTS } from "@shared/lib/dex-deployment-coverage";
import { canonicalEvmAddress } from "@shared/lib/evm-address";
import {
  canonicalExitRouteAssetKey,
  canonicalExitRouteChain,
} from "@shared/types/exit-route-identity";
import type { DexApiPool } from "../../lib/dex-api-types";
import { getClosedReferenceDexValuation, type DexValuationPrices } from "../../lib/dex-api-token-pricing";
import type {
  CurvePoolEntry,
  CurveStableswapRateInputExecutionCandidate,
  PoolEntry,
  SymbolLookups,
} from "./types";
import { isCryptoSwap } from "./pool-helpers";
import { normalizeProtocol } from "../../lib/dex-liquidity-pool-identity/normalize-protocol";
import type { DexAmmExecutionModel, DexExecutionCapabilityGate } from "@shared/types/dex-execution";
import type { DexMeasuredExecutionTarget } from "@shared/types/measured-execution";
import { buildMeasuredExecutionTargetValue } from "../measured-execution/inventory";
import {
  CURVE_CRYPTOSWAP_ADAPTER_PROFILE_ID,
  getCurveCryptoSwapReviewedPolicy,
} from "../measured-execution/curve-cryptoswap";
import {
  CURVE_3POOL_STABLESWAP_POLICY,
  CURVE_STABLESWAP_ADAPTER_PROFILE_ID,
} from "../measured-execution/curve-stableswap";
import {
  CURVE_STABLESWAP_NG_ADAPTER_PROFILE_ID,
  getCurveStableSwapNgPolicy,
} from "../measured-execution/curve-stableswap-ng";
import { buildCurveCompositeMeasuredExecutionTarget } from "../measured-execution/curve-composite";
import { buildEvmV2ExecutionCandidate } from "./constant-product-v2";
import {
  CURVE_STABLESWAP_FEE_BOUND,
  CURVE_STABLESWAP_MAX_COIN_PRICE_SPREAD,
} from "./curve-stableswap-rates";
import { parsePoolSymbols } from "./pool-helpers";
import type {
  PoolExecutionCapability,
  PoolProcessingContext,
  PoolProtocolEnrichment,
  ResolvedPoolIdentity,
} from "./process-pool-types";
import {
  buildRegisteredDexExecutionTarget,
  hasRegisteredDexExecutionTargetOutput,
} from "./execution-target-registry";

import type { DexExecutionTargetFactoryInput, DexExecutionTargetFactoryOutput } from "./execution-target-factories";

export interface DirectApiExecutionTargetContext {
  uniV3ExecutionCandidates: PoolProcessingContext["uniV3ExecutionCandidates"];
  uniswapV4ExecutionCandidates: PoolProcessingContext["uniswapV4ExecutionCandidates"];
  measuredTargetCapturedAt: number;
  contractMetaByChainAddress: SymbolLookups["contractMetaByChainAddress"];
}

function directApiPoolFeePips(pool: DexApiPool): number | null {
  if (pool.feeRate == null || !Number.isFinite(pool.feeRate) || pool.feeRate <= 0) return null;
  const feePips = Math.round(pool.feeRate * 1_000_000);
  return Number.isInteger(feePips) && feePips <= 1_000_000 ? feePips : null;
}

function buildDirectApiFactoryInput(input: {
  pool: DexApiPool;
  stablecoinId: string;
  chainAddressToId: PoolProcessingContext["chainAddressToId"];
  symbolToChainScopedIds: PoolProcessingContext["symbolToChainScopedIds"];
  stablecoinPriceById: NonNullable<PoolProcessingContext["stablecoinPriceById"]>;
  validationReferences: NonNullable<PoolProcessingContext["validationReferences"]>;
  executionTargetContext: DirectApiExecutionTargetContext;
}): DexExecutionTargetFactoryInput {
  const {
    pool,
    stablecoinId,
    chainAddressToId,
    symbolToChainScopedIds,
    stablecoinPriceById,
    validationReferences,
    executionTargetContext,
  } = input;
  const protocol = normalizeProtocol(pool.source);
  const chainNorm = canonicalExitRouteChain(pool.chain);
  const poolSymbols = pool.tokens.map((token) => token.symbol);
  const feePips = directApiPoolFeePips(pool);
  return {
    context: {
      symbolToChainScopedIds,
      chainAddressToId,
      uniV3ExecutionCandidates: executionTargetContext.uniV3ExecutionCandidates,
      stablecoinPriceById,
      measuredTargetCapturedAt: executionTargetContext.measuredTargetCapturedAt,
      validationReferences,
      uniswapV4ExecutionCandidates: executionTargetContext.uniswapV4ExecutionCandidates,
      contractMetaByChainAddress: executionTargetContext.contractMetaByChainAddress,
    },
    identity: {
      pool: {
        pool: pool.poolAddress,
        project: protocol,
        symbol: poolSymbols.join(" / "),
        poolMeta: feePips == null ? null : `${feePips / 10_000}%`,
        underlyingTokens: pool.tokens.map((token) => token.address),
      },
      poolType: pool.poolType,
      protocol,
      chainNorm,
    },
    enrichment: { resolvedPoolType: pool.poolType, rawContribTvl: pool.tvlUsd },
    stablecoinId,
  };
}

/**
 * Project an exact direct-source pool into the already-frozen factory input.
 * The projection deliberately carries the source pool id, token order and fee
 * rather than rebuilding identity from a retained display row.
 */
export function buildRegisteredDirectApiExecutionTarget(input: {
  pool: DexApiPool;
  stablecoinId: string;
  chainAddressToId: PoolProcessingContext["chainAddressToId"];
  symbolToChainScopedIds: PoolProcessingContext["symbolToChainScopedIds"];
  stablecoinPriceById: NonNullable<PoolProcessingContext["stablecoinPriceById"]>;
  validationReferences: NonNullable<PoolProcessingContext["validationReferences"]>;
  executionTargetContext: DirectApiExecutionTargetContext;
}): DexExecutionTargetFactoryOutput | null {
  const output = buildRegisteredDexExecutionTarget(buildDirectApiFactoryInput(input));
  return hasRegisteredDexExecutionTargetOutput(output) ? output : null;
}

export function applyRegisteredExecutionTargetOutput(
  extra: NonNullable<PoolEntry["extra"]>,
  output: DexExecutionTargetFactoryOutput,
): void {
  for (const [key, value] of Object.entries(output) as [keyof PoolExecutionCapability, unknown][]) {
    if (value === undefined) delete extra[key];
    else Object.assign(extra, { [key]: value });
  }
}


/**
 * Builds the exact StableSwap execution model for an address-matched plain
 * Curve pool whose complete per-coin capture survived shaping. Returns null
 * whenever any identity, balance, or tracked-token requirement fails.
 */
const ACTIVE_CURVE_CRYPTOSWAP_MAX_TVL_RELATIVE_DRIFT = 0.005;

export function verifyCurveExecutionCoins(input: {
  executionCoins: readonly { address: string; symbol: string; decimals: number }[] | null | undefined;
  policyTokens: readonly { address: string; symbol: string; decimals: number; trackedAssetId?: string }[];
  chain?: string;
  chainAddressToId?: ReadonlyMap<string, string>;
  expectedTrackedAssetIds?: readonly string[];
}): boolean {
  if (input.executionCoins?.length !== input.policyTokens.length) return false;
  return input.policyTokens.every((expected, index) => {
    const actual = input.executionCoins![index]!;
    const trackedAssetId = input.expectedTrackedAssetIds?.[index] ?? expected.trackedAssetId;
    return actual.address.toLowerCase() === expected.address &&
      actual.symbol.trim().toUpperCase() === expected.symbol.toUpperCase() &&
      actual.decimals === expected.decimals &&
      (
        trackedAssetId == null ||
        input.chainAddressToId == null ||
        (
          input.chain != null &&
          input.chainAddressToId.get(canonicalExitRouteAssetKey(input.chain, actual.address)) === trackedAssetId
        )
      );
  });
}
export interface CurveStableswapExecutionCapability {
  executionModel: DexAmmExecutionModel | null;
  gate: DexExecutionCapabilityGate | null;
  rateInputCandidate?: CurveStableswapRateInputExecutionCandidate;
}

function buildCurveStableswapRateInputExecutionCandidate(
  curveData: CurvePoolEntry,
): CurveStableswapRateInputExecutionCandidate | null {
  const poolAddress = canonicalEvmAddress(curveData.poolAddress);
  const coins: { address: string; symbol: string; decimals: number; usdPrice?: number }[] | undefined =
    curveData.executionCoins ?? curveData.liteNgCoins;
  if (!poolAddress || !coins || coins.length < 2 || coins.length > 8) {
    return null;
  }
  const candidateCoins = coins.map((coin) => {
    const address = canonicalEvmAddress(coin.address);
    const price = coin.usdPrice;
    if (
      !address ||
      !coin.symbol?.trim() ||
      !Number.isInteger(coin.decimals) ||
      coin.decimals < 0 ||
      coin.decimals > 36 ||
      (curveData.executionCoins != null && (price == null || !Number.isFinite(price) || price <= 0))
    ) {
      return null;
    }
    return {
      address,
      symbol: coin.symbol,
      decimals: coin.decimals,
      ...(price !== undefined ? { referencePriceUsd: price } : {}),
    };
  });
  if (candidateCoins.some((coin) => coin == null)) return null;
  const exactCoins = candidateCoins as NonNullable<typeof candidateCoins[number]>[];
  if (new Set(exactCoins.map((coin) => coin.address)).size !== exactCoins.length) return null;
  return { poolAddress, coins: exactCoins };
}

export function buildCurveStableswapExecutionCapability(
  curveData: CurvePoolEntry | undefined,
  chainNorm: string,
  stablecoinId: string,
  chainAddressToId: Map<string, string>,
): CurveStableswapExecutionCapability {
  if (!curveData) {
    return {
      executionModel: null,
      gate: { family: "curve-stableswap", reason: "exact-pool-join-unresolved" },
    };
  }
  if (isCryptoSwap(curveData.registryId)) {
    return {
      executionModel: null,
      gate: { family: "curve-cryptoswap", reason: "unsupported-invariant" },
    };
  }
  if (curveData.isMetaPool) {
    return {
      executionModel: null,
      gate: { family: "curve-stableswap", reason: "metapool-unsupported" },
    };
  }
  if (curveData.registryId.trim().toLowerCase() === "factory-stable-ng") {
    const rateInputCandidate = buildCurveStableswapRateInputExecutionCandidate(curveData);
    return {
      executionModel: null,
      gate: { family: "curve-stableswap", reason: "incomplete-exact-capture" },
      ...(rateInputCandidate ? { rateInputCandidate } : {}),
    };
  }
  if (CURVE_LITE_DEPLOYMENTS.has(chainNorm)) {
    return { executionModel: null, gate: { family: "curve-stableswap", reason: "unsupported-invariant" } };
  }
  if (!Number.isFinite(curveData.A) || curveData.A <= 0) {
    return {
      executionModel: null,
      gate: { family: "curve-stableswap", reason: "invalid-invariant-parameters" },
    };
  }
  const coins = curveData?.executionCoins;
  if (!coins || coins.length < 2) {
    return {
      executionModel: null,
      gate: { family: "curve-stableswap", reason: "incomplete-exact-capture" },
    };
  }
  const prices = coins.map((coin) => coin.usdPrice);
  const maxPrice = Math.max(...prices);
  const minPrice = Math.min(...prices);
  if (!Number.isFinite(minPrice) || !Number.isFinite(maxPrice) || !(minPrice > 0)) {
    return {
      executionModel: null,
      gate: { family: "curve-stableswap", reason: "incomplete-exact-capture" },
    };
  }
  if (maxPrice / minPrice > CURVE_STABLESWAP_MAX_COIN_PRICE_SPREAD) {
    return {
      executionModel: null,
      gate: { family: "curve-stableswap", reason: "rate-bearing-inputs" },
    };
  }
  const tokens = coins.map((coin) => {
    const trackedAssetId = chainAddressToId.get(`${chainNorm}:${coin.address.toLowerCase()}`);
    return {
      address: coin.address,
      symbol: coin.symbol,
      decimals: coin.decimals,
      balance: coin.balance,
      referencePriceUsd: coin.usdPrice,
      referencePriceSource: "source-token-usd" as const,
      ...(trackedAssetId ? { trackedAssetId } : {}),
    };
  });
  const trackedTokenIndex = tokens.findIndex((token) => token.trackedAssetId === stablecoinId);
  if (trackedTokenIndex === -1) {
    return {
      executionModel: null,
      gate: { family: "curve-stableswap", reason: "tracked-input-unresolved" },
    };
  }
  const addresses = tokens.map((token) => `${chainNorm}:${token.address.toLowerCase()}`);
  if (new Set(addresses).size !== addresses.length) {
    return {
      executionModel: null,
      gate: { family: "curve-stableswap", reason: "ambiguous-token-identity" },
    };
  }
  // The Curve API reports the contract amplification (Ann = A_contract * n); the
  // execution model stores the plain paper convention (Ann = A * n^n). Converting by
  // n^(n-1) reproduces on-chain get_dy exactly (verified against 3pool and the
  // crvUSD/USDC NG pool at a pinned block); passing the contract value through
  // overstates amplification and therefore exit capacity.
  const n = tokens.length;
  return {
    executionModel: {
      source: "curve",
      invariant: "stableswap",
      trackedTokenIndex,
      feeRate: CURVE_STABLESWAP_FEE_BOUND,
      amplification: curveData.A / n ** (n - 1),
      tokens,
    },
    gate: null,
  };
}

function resolveCurveCryptoSwapLegReferencePriceUsd(input: {
  trackedAssetId: string | undefined;
  sourceUsdPrice: number;
  stablecoinPriceById: DexValuationPrices | undefined;
  capturedAt: number;
  allowClosedFallback?: boolean;
}): number | null {
  const { trackedAssetId, sourceUsdPrice, stablecoinPriceById, capturedAt, allowClosedFallback } = input;
  if (trackedAssetId) {
    const closure = getClosedReferenceDexValuation(stablecoinPriceById, trackedAssetId, capturedAt);
    if (closure != null) {
      if (closure.mark) return closure.mark.priceUsd;
      stablecoinPriceById?.closureValuationRejectedAssetIds?.add(trackedAssetId);
      if (!allowClosedFallback) return null;
    }
    const canonicalPriceUsd = stablecoinPriceById?.get(trackedAssetId);
    if (canonicalPriceUsd != null && Number.isFinite(canonicalPriceUsd) && canonicalPriceUsd > 0) {
      return canonicalPriceUsd;
    }
  }
  return Number.isFinite(sourceUsdPrice) && sourceUsdPrice > 0 ? sourceUsdPrice : null;
}

/** @internal Exported for focused execution-target validation. */
export function buildCurveCryptoSwapMeasuredExecutionTarget(input: {
  curveData: CurvePoolEntry | undefined;
  chain: string;
  stablecoinId: string;
  chainAddressToId: Map<string, string>;
  stablecoinPriceById?: DexValuationPrices;
  retainedTvlUsd: number;
  capturedAt: number;
}): DexMeasuredExecutionTarget | null {
  const { curveData } = input;
  if (!curveData || !isCryptoSwap(curveData.registryId) || curveData.apiIsBroken) return null;
  if (!curveData.poolAddress) return null;
  const policy = getCurveCryptoSwapReviewedPolicy(input.chain, curveData.poolAddress);
  if (!policy) return null;
  const executionCoins = curveData.executionCoins;
  if (!executionCoins || executionCoins.length !== 2) return null;
  const poolAddress = canonicalEvmAddress(curveData.poolAddress);
  if (!poolAddress) return null;
  const poolTokenAddresses = executionCoins.map((coin) => canonicalEvmAddress(coin.address));
  if (poolTokenAddresses.some((address) => address === null)) return null;
  const inputIndex = executionCoins.findIndex(
    (coin) => input.chainAddressToId.get(canonicalExitRouteAssetKey(input.chain, coin.address)) === input.stablecoinId,
  );
  if (inputIndex < 0) return null;
  const outputIndex = inputIndex === 0 ? 1 : 0;
  const tokenIn = executionCoins[inputIndex]!;
  const tokenOut = executionCoins[outputIndex]!;
  const outputStablecoinId = input.chainAddressToId.get(canonicalExitRouteAssetKey(input.chain, tokenOut.address));
  if (outputStablecoinId === input.stablecoinId) return null;
  const inputReferencePriceUsd = resolveCurveCryptoSwapLegReferencePriceUsd({
    trackedAssetId: input.stablecoinId,
    sourceUsdPrice: tokenIn.usdPrice,
    stablecoinPriceById: input.stablecoinPriceById,
    capturedAt: input.capturedAt,
    allowClosedFallback: input.stablecoinId === policy.fiatMarketAssetId,
  });
  const outputReferencePriceUsd = resolveCurveCryptoSwapLegReferencePriceUsd({
    trackedAssetId: outputStablecoinId,
    sourceUsdPrice: tokenOut.usdPrice,
    stablecoinPriceById: input.stablecoinPriceById,
    capturedAt: input.capturedAt,
    allowClosedFallback: outputStablecoinId === policy.fiatMarketAssetId,
  });
  if (inputReferencePriceUsd == null || outputReferencePriceUsd == null) return null;
  const poolId = canonicalExitRouteAssetKey(input.chain, poolAddress);
  const canonicalTokens = poolTokenAddresses as [`0x${string}`, `0x${string}`];
  return buildMeasuredExecutionTargetValue({
    stablecoinId: input.stablecoinId,
    adapterProfileId: CURVE_CRYPTOSWAP_ADAPTER_PROFILE_ID,
    protocol: "curve",
    chain: input.chain,
    poolId,
    poolTokenAddresses: canonicalTokens,
    tokenIn: {
      address: canonicalTokens[inputIndex]!,
      symbol: tokenIn.symbol,
      decimals: tokenIn.decimals,
      referencePriceUsd: inputReferencePriceUsd,
      trackedAssetId: input.stablecoinId,
    },
    tokenOut: {
      address: canonicalTokens[outputIndex]!,
      symbol: tokenOut.symbol,
      decimals: tokenOut.decimals,
      referencePriceUsd: outputReferencePriceUsd,
      ...(outputStablecoinId ? { trackedAssetId: outputStablecoinId } : {}),
    },
    retainedTvlUsd: input.retainedTvlUsd,
    retainedPoolPriceUsd: inputReferencePriceUsd,
    capturedAt: input.capturedAt,
  }, { tokenIn: input.stablecoinPriceById, tokenOut: input.stablecoinPriceById });
}

const CURVE_3POOL_REVIEWED_INPUT_IDS = new Set(["usdc-circle", "usdt-tether"]);
const CURVE_3POOL_TRACKED_IDS = ["dai-makerdao", "usdc-circle", "usdt-tether"] as const;

export function resolveReviewedCurveStableSwapPhysicalPoolId(input: {
  curveData: CurvePoolEntry | undefined;
  chain: string;
}): string | null {
  const { curveData } = input;
  const policy = CURVE_3POOL_STABLESWAP_POLICY;
  if (
    input.chain !== policy.chain ||
    !curveData ||
    curveData.apiIsBroken ||
    curveData.isMetaPool ||
    curveData.registryId.trim().toLowerCase() !== "main" ||
    curveData.poolAddress?.toLowerCase() !== policy.poolAddress ||
    curveData.executionCoins?.length !== policy.poolTokens.length
  ) return null;
  for (let index = 0; index < policy.poolTokens.length; index += 1) {
    const expected = policy.poolTokens[index]!;
    const actual = curveData.executionCoins[index]!;
    if (
      actual.address.toLowerCase() !== expected.address ||
      actual.symbol.trim().toUpperCase() !== expected.symbol ||
      actual.decimals !== expected.decimals
    ) return null;
  }
  return canonicalExitRouteAssetKey(input.chain, policy.poolAddress);
}

/**
 * Build the atomic two-output packet for the exact reviewed Ethereum 3pool.
 * DAI remains output-only until its measured treatment receives a separate review.
 */
export function buildCurveStableSwapMeasuredExecutionTargets(input: {
  curveData: CurvePoolEntry | undefined;
  chain: string;
  stablecoinId: string;
  chainAddressToId: Map<string, string>;
  stablecoinPriceById?: DexValuationPrices;
  retainedTvlUsd: number;
  capturedAt: number;
}): DexMeasuredExecutionTarget[] {
  const { curveData } = input;
  const policy = CURVE_3POOL_STABLESWAP_POLICY;
  const physicalPoolId = resolveReviewedCurveStableSwapPhysicalPoolId({
    curveData,
    chain: input.chain,
  });
  if (
    physicalPoolId == null ||
    !CURVE_3POOL_REVIEWED_INPUT_IDS.has(input.stablecoinId) ||
    !curveData
  ) return [];
  const executionCoins = curveData.executionCoins;
  if (!executionCoins) return [];
  const poolTokenAddresses = policy.poolTokens.map((token) => token.address);
  if (!verifyCurveExecutionCoins({
    executionCoins,
    policyTokens: policy.poolTokens,
    chain: input.chain,
    chainAddressToId: input.chainAddressToId,
    expectedTrackedAssetIds: CURVE_3POOL_TRACKED_IDS,
  })) return [];
  const referencePrices = CURVE_3POOL_TRACKED_IDS.map((stablecoinId) =>
    input.stablecoinPriceById?.get(stablecoinId)
  );
  if (referencePrices.some((price) => !Number.isFinite(price) || !(price! > 0))) return [];
  const inputIndex = CURVE_3POOL_TRACKED_IDS.indexOf(
    input.stablecoinId as typeof CURVE_3POOL_TRACKED_IDS[number],
  );
  if (inputIndex < 0) return [];
  return policy.poolTokens.flatMap((tokenOutPolicy, outputIndex) => {
    if (outputIndex === inputIndex) return [];
    const tokenInPolicy = policy.poolTokens[inputIndex]!;
    const tokenIn = executionCoins[inputIndex]!;
    const tokenOut = executionCoins[outputIndex]!;
    return [buildMeasuredExecutionTargetValue({
      stablecoinId: input.stablecoinId,
      adapterProfileId: CURVE_STABLESWAP_ADAPTER_PROFILE_ID,
      protocol: "curve",
      chain: input.chain,
      poolId: physicalPoolId,
      poolTokenAddresses,
      tokenIn: {
        address: tokenInPolicy.address,
        symbol: tokenIn.symbol,
        decimals: tokenIn.decimals,
        referencePriceUsd: referencePrices[inputIndex]!,
        trackedAssetId: input.stablecoinId,
      },
      tokenOut: {
        address: tokenOutPolicy.address,
        symbol: tokenOut.symbol,
        decimals: tokenOut.decimals,
        referencePriceUsd: referencePrices[outputIndex]!,
        trackedAssetId: CURVE_3POOL_TRACKED_IDS[outputIndex],
      },
      retainedTvlUsd: input.retainedTvlUsd,
      retainedPoolPriceUsd: referencePrices[inputIndex]!,
      capturedAt: input.capturedAt,
    }, { tokenIn: input.stablecoinPriceById, tokenOut: input.stablecoinPriceById })];
  });
}

export function resolveReviewedCurveStableSwapNgPhysicalPoolId(input: {
  curveData: CurvePoolEntry | undefined;
  chain: string;
}): string | null {
  const { curveData } = input;
  const policy = curveData?.poolAddress
    ? getCurveStableSwapNgPolicy(input.chain, curveData.poolAddress)
    : null;
  if (
    !policy ||
    input.chain !== policy.chain ||
    !curveData ||
    curveData.apiIsBroken ||
    curveData.isMetaPool ||
    curveData.registryId.trim().toLowerCase() !== "factory-stable-ng" ||
    curveData.poolAddress?.toLowerCase() !== policy.poolAddress ||
    curveData.executionCoins?.length !== policy.poolTokens.length
  ) return null;
  if (!verifyCurveExecutionCoins({
    executionCoins: curveData.executionCoins,
    policyTokens: policy.poolTokens,
  })) return null;
  return canonicalExitRouteAssetKey(input.chain, policy.poolAddress);
}

/** Build only reviewed StableSwap-NG get_dy directions. */
export function buildCurveStableSwapNgMeasuredExecutionTarget(input: {
  curveData: CurvePoolEntry | undefined;
  chain: string;
  stablecoinId: string;
  chainAddressToId: Map<string, string>;
  stablecoinPriceById?: DexValuationPrices;
  retainedTvlUsd: number;
  capturedAt: number;
}): DexMeasuredExecutionTarget | null {
  const { curveData } = input;
  const policy = curveData?.poolAddress
    ? getCurveStableSwapNgPolicy(input.chain, curveData.poolAddress)
    : null;
  const physicalPoolId = resolveReviewedCurveStableSwapNgPhysicalPoolId({
    curveData,
    chain: input.chain,
  });
  if (
    !policy ||
    physicalPoolId == null ||
    input.stablecoinId !== policy.stablecoinId ||
    !curveData?.executionCoins
  ) return null;

  if (!verifyCurveExecutionCoins({
    executionCoins: curveData.executionCoins,
    policyTokens: policy.poolTokens,
    chain: input.chain,
    chainAddressToId: input.chainAddressToId,
  })) return null;

  const tokenInPolicy = policy.poolTokens[policy.inputIndex];
  const tokenOutPolicy = policy.poolTokens[policy.outputIndex];
  const tokenIn = curveData.executionCoins[policy.inputIndex];
  const tokenOut = curveData.executionCoins[policy.outputIndex];
  const inputReferencePriceUsd = input.stablecoinPriceById?.get(tokenInPolicy.trackedAssetId);
  const outputReferencePriceUsd = input.stablecoinPriceById?.get(tokenOutPolicy.trackedAssetId);
  if (
    !Number.isFinite(inputReferencePriceUsd) ||
    !(inputReferencePriceUsd! > 0) ||
    !Number.isFinite(outputReferencePriceUsd) ||
    !(outputReferencePriceUsd! > 0)
  ) return null;
  const poolTokenAddresses = policy.poolTokens.map((token) => token.address);
  return buildMeasuredExecutionTargetValue({
    stablecoinId: input.stablecoinId,
    adapterProfileId: CURVE_STABLESWAP_NG_ADAPTER_PROFILE_ID,
    protocol: "curve",
    chain: input.chain,
    poolId: physicalPoolId,
    poolTokenAddresses,
    tokenIn: {
      address: tokenInPolicy.address,
      symbol: tokenIn.symbol,
      decimals: tokenIn.decimals,
      referencePriceUsd: inputReferencePriceUsd!,
      trackedAssetId: tokenInPolicy.trackedAssetId,
    },
    tokenOut: {
      address: tokenOutPolicy.address,
      symbol: tokenOut.symbol,
      decimals: tokenOut.decimals,
      referencePriceUsd: outputReferencePriceUsd!,
      trackedAssetId: tokenOutPolicy.trackedAssetId,
    },
    retainedTvlUsd: input.retainedTvlUsd,
    retainedPoolPriceUsd: inputReferencePriceUsd!,
    capturedAt: input.capturedAt,
  }, { tokenIn: input.stablecoinPriceById, tokenOut: input.stablecoinPriceById });
}

/**
 * Resolve an otherwise ambiguous Curve coin-set join only when the two source
 * snapshots identify exactly one physical pool by TVL and that address is
 * already in the reviewed active CryptoSwap cohort.
 */
export function uniqueCandidateByTvl(
  candidates: readonly CurvePoolEntry[],
  retainedTvlUsd: number,
  maxRelativeDrift = ACTIVE_CURVE_CRYPTOSWAP_MAX_TVL_RELATIVE_DRIFT,
): CurvePoolEntry | null {
  if (!Number.isFinite(retainedTvlUsd) || retainedTvlUsd <= 0) return null;
  const matching = candidates.filter(
    (candidate) =>
      Number.isFinite(candidate.tvl) &&
      candidate.tvl > 0 &&
      Math.abs(candidate.tvl / retainedTvlUsd - 1) <= maxRelativeDrift,
  );
  return matching.length === 1 ? matching[0]! : null;
}
/** A coin-set fingerprint proves no physical pool on a chain whose Curve census lost a row. */
export function isCurveFingerprintCensusIncomplete(
  context: Pick<PoolProcessingContext, "curveIncompleteCensusChains">,
  chainNorm: string,
): boolean {
  return context.curveIncompleteCensusChains?.has(canonicalExitRouteChain(chainNorm)) === true;
}
export function resolveActiveCurveCryptoSwapCandidateByTvl(
  candidates: readonly CurvePoolEntry[],
  retainedTvlUsd: number,
  chain: string,
): CurvePoolEntry | null {
  const candidate = uniqueCandidateByTvl(candidates, retainedTvlUsd);
  if (!candidate) return null;
  if (!candidate.poolAddress || !isCryptoSwap(candidate.registryId) || candidate.isMetaPool || candidate.apiIsBroken) {
    return null;
  }
  const policy = getCurveCryptoSwapReviewedPolicy(chain, candidate.poolAddress);
  return policy ? candidate : null;
}

/**
 * Resolve a Curve coin-set join that failed closed because two physical pools
 * share the same coins. The retained DeFiLlama TVL identifies exactly one of
 * them, and only a plain StableSwap pool is admitted: CryptoSwap and metapool
 * candidates keep the unresolved join rather than crossing into a family this
 * execution capability cannot model. The drift tolerance is the one the
 * CryptoSwap join already uses.
 */
export function resolveCurveStableswapCandidateByTvl(
  candidates: readonly CurvePoolEntry[],
  retainedTvlUsd: number,
): CurvePoolEntry | null {
  const candidate = uniqueCandidateByTvl(candidates, retainedTvlUsd);
  if (!candidate) return null;
  if (
    candidate.apiIsBroken ||
    candidate.isMetaPool ||
    isCryptoSwap(candidate.registryId) ||
    !candidate.executionCoins
  ) {
    return null;
  }
  return candidate;
}

export function buildPoolExecutionCapability(
  context: PoolProcessingContext,
  identity: ResolvedPoolIdentity,
  enrichment: PoolProtocolEnrichment,
  stablecoinId: string,
): PoolExecutionCapability {
  const { pool, protocol, chainNorm } = identity;
  const {
    curveAddressMatch,
    curveData,
    curveMeasuredRouteData,
    rawContribTvl,
    resolvedPoolType,
  } = enrichment;
  const curveStableswapExecutionMatch =
    protocol === "curve" &&
    !curveAddressMatch &&
    identity.fpCurveKey != null &&
    !isCurveFingerprintCensusIncomplete(context, chainNorm)
      ? resolveCurveStableswapCandidateByTvl(
          (context.curvePoolCandidatesByFingerprint.get(identity.fpCurveKey) ?? []).filter(
            (candidate) =>
              !candidate.poolAddress ||
              !context.claimedExactCurveAddresses?.has(
                canonicalExitRouteAssetKey(chainNorm, candidate.poolAddress),
              ),
          ),
          pool.tvlUsd,
        )
      : null;
  const curveExecutionCapability =
    protocol === "curve"
      ? buildCurveStableswapExecutionCapability(
          curveAddressMatch
            ? curveData
            : (curveStableswapExecutionMatch ?? undefined),
          chainNorm,
          stablecoinId,
          context.chainAddressToId,
        )
      : { executionModel: null, gate: null };
  const curveMeasuredTargetInput = {
    curveData,
    chain: chainNorm,
    stablecoinId,
    chainAddressToId: context.chainAddressToId,
    stablecoinPriceById: context.stablecoinPriceById,
    retainedTvlUsd: rawContribTvl,
    capturedAt: context.measuredTargetCapturedAt,
  };
  const curveCryptoSwapMeasuredTarget =
    protocol === "curve" && curveMeasuredRouteData
      ? buildCurveCryptoSwapMeasuredExecutionTarget({
          ...curveMeasuredTargetInput,
          curveData: curveMeasuredRouteData,
        })
      : null;
  const curveStableSwapMeasuredTargets =
    protocol === "curve" && curveAddressMatch
      ? buildCurveStableSwapMeasuredExecutionTargets(curveMeasuredTargetInput)
      : [];
  const curveStableSwapNgMeasuredTarget =
    protocol === "curve" && curveAddressMatch
      ? buildCurveStableSwapNgMeasuredExecutionTarget(curveMeasuredTargetInput)
      : null;
  const curveCompositeMeasuredTarget =
    protocol === "curve" && curveAddressMatch
      ? buildCurveCompositeMeasuredExecutionTarget(curveMeasuredTargetInput)
      : null;
  const curveStableSwapPhysicalPoolId =
    protocol === "curve" && curveAddressMatch
      ? resolveReviewedCurveStableSwapPhysicalPoolId({
          curveData,
          chain: chainNorm,
        })
      : null;

  const curveMeasuredTarget =
    curveCryptoSwapMeasuredTarget ??
    curveStableSwapNgMeasuredTarget ??
    curveCompositeMeasuredTarget;
  const registeredTarget = curveMeasuredTarget == null
    ? buildRegisteredDexExecutionTarget({ context, identity, enrichment, stablecoinId })
    : {};
  const measuredExecutionTarget = curveMeasuredTarget ?? registeredTarget.measuredExecutionTarget;
  if (
    !measuredExecutionTarget &&
    context.pricingOnly &&
    (protocol === "uniswap-v3" || protocol === "uniswap-v4") &&
    context.pricingOnly.hasSizedCoin(stablecoinId)
  ) {
    context.pricingOnly.add(
      buildRegisteredDexExecutionTarget({
        context: { ...context, ...context.pricingOnly.builderPrices },
        identity,
        enrichment,
        stablecoinId,
      }).measuredExecutionTarget,
    );
  }
  const curveStableswapRateInputExecutionCandidate =
    curveExecutionCapability.rateInputCandidate &&
    measuredExecutionTarget == null &&
    curveStableSwapMeasuredTargets.length === 0
      ? curveExecutionCapability.rateInputCandidate
      : undefined;
  const evmV2ExecutionCandidate = buildEvmV2ExecutionCandidate({
    chain: chainNorm,
    protocol: pool.project,
    poolType: resolvedPoolType,
    poolAddress: pool.pool,
    tokenAddresses: pool.underlyingTokens ?? [],
    tokenSymbols: parsePoolSymbols(pool.symbol),
  });
  const executionCapabilityGate =
    curveExecutionCapability.gate &&
    !curveCryptoSwapMeasuredTarget &&
    !curveStableSwapNgMeasuredTarget &&
    !curveCompositeMeasuredTarget
      ? curveExecutionCapability.gate
      : registeredTarget.executionCapabilityGate;

  return {
    ...(curveExecutionCapability.executionModel
      ? { ammExecutionModel: curveExecutionCapability.executionModel }
      : {}),
    ...(evmV2ExecutionCandidate ? { evmV2ExecutionCandidate } : {}),
    ...(curveStableswapRateInputExecutionCandidate
      ? { curveStableswapRateInputExecutionCandidate }
      : {}),
    ...(executionCapabilityGate ? { executionCapabilityGate } : {}),
    ...(measuredExecutionTarget ? { measuredExecutionTarget } : {}),
    ...(curveStableSwapMeasuredTargets.length === 2
      ? { measuredExecutionTargets: curveStableSwapMeasuredTargets }
      : {}),
    ...(curveStableSwapPhysicalPoolId
      ? { measuredExecutionPhysicalPoolId: curveStableSwapPhysicalPoolId }
      : {}),
    ...registeredTarget,
  };
}
