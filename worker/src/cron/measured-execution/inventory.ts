import { canonicalExitRouteAssetKey, canonicalExitRouteChain, normalizeExitRouteCorrelationKey } from "@shared/types/exit-route-identity";
import {
  DEX_MEASURED_MAX_FAVORABLE_OUTPUT_RATIO,
  DEX_MEASURED_TARGET_SCHEMA_VERSION,
  buildDexMeasuredExecutionTargetId,
  type DexMeasuredExecutionTarget,
} from "@shared/types/measured-execution";
import { SolanaDexNativeTargetSchema, type SolanaDexNativeTarget, type SolanaDexShadowTarget } from "@shared/types/solana-dex-bank";
import { buildPriceValidationContext, type PriceValidationReferences } from "../../lib/price-validation";
import type { DexApiPool, DexApiPricingOnlyInvalidation, FluidPoolTokenMeta } from "../../lib/dex-api-types";
import { DIRECT_API_POOL_MIN_TVL_USD } from "../../lib/dex-api-pool-shaping";
import { DEX_PROTOCOL_SOURCE_MIN_TVL_USD } from "../../lib/dex-cron-constants";
import type { FluidSwapStatusIndex } from "../dex-liquidity/fluid-swap-status";
import {
  getAdmittedDexMarketMark,
  getClosedReferenceDexValuation,
  getMeasuredTokenReferenceUsdPrice,
  isSelfValuedDexMarketMark,
  type DexValuationPrices,
} from "../../lib/dex-api-token-pricing";
import { logWorkerEvent } from "../../lib/structured-log";
import { canonicalEvmAddress } from "@shared/lib/evm-address";
import { WORKER_ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { matchesExecutionToken } from "../../lib/price-execution-sources";
import {
  AERO_PRICING_PROFILE,
  getAeroPricingDeployment,
  validAeroTickSpacing,
  getDexMeasuredExecutionDeployment,
  isPricingProbeQuoterDeployment,
  isTickSpacingQuoterV2Profile,
  type DexMeasuredExecutionDeployment,
} from "./registry";
import { FLUID_DEX_ADAPTER_PROFILE_ID, getFluidDexDeployment } from "./fluid-dex";
import { normalizeEvmAddress } from "../../lib/evm-selectors";
import { getCurveFiatMarketAssetId, hasIndependentCurveFiatMarkProvenance } from "./valuation-admission";
// Alias the canonical key builder locally instead of importing token-resolution's
// wrapper: that import closed a module cycle (dex-liquidity/types -> inventory ->
// token-resolution -> types) flagged by check:shared-cycles.
const buildChainAddressKey = canonicalExitRouteAssetKey;

export type { SlipstreamExecutionCandidate, UniV3ExecutionCandidate } from "./candidate-types";
export type { UniswapV4ExecutionCandidate } from "./candidate-types";
import type {
  SlipstreamExecutionCandidate,
  UniswapV4ExecutionCandidate,
  UniV3ExecutionCandidate,
} from "./candidate-types";
import {
  UNISWAP_V4_ADAPTER_PROFILE_ID,
  UNISWAP_V4_HOOK_FREE_ADDRESS,
  computeUniswapV4PoolId,
  getUniswapV4Deployment,
} from "./uniswap-v4";

/** Rejects broken spots only; symmetric bounds keep both agreeing and opposing pools visible to probes. */
const PRICING_ONLY_MIN_OUTPUT_VALUE_RATIO = 0.5;
const PRICING_ONLY_MAX_OUTPUT_VALUE_RATIO = 2.0;
const PRICING_QUOTE_IDS: ReadonlySet<string> = new Set(["usdc-circle", "usdt-tether"]);

function isSupportedDirectPricingVenue(source: DexApiPool["source"], chain: string): boolean {
  if (source === "pancakeswap") {
    return isPricingProbeQuoterDeployment("pancakeswap", chain, "pancakeswap-v3-quoter-v2", true) &&
      getDexMeasuredExecutionDeployment("pancakeswap-v3-quoter-v2", chain) != null;
  }
  if (source === "aerodrome-slipstream") {
    return getDexMeasuredExecutionDeployment("aerodrome-slipstream-quoter-v2", chain) != null;
  }
  if (source === "aero-slipstream") {
    return getDexMeasuredExecutionDeployment("aero-slipstream-metaquoter", chain) != null;
  }
  if (source === "uniswap-v3-shadow") {
    return getDexMeasuredExecutionDeployment("uniswap-v3-quoter-v2", chain) != null;
  }
  return false;
}

/**
 * Collects descriptors for USD coins whose only current price is not trusted
 * enough to value a scored target (#2875). They seed live corroboration probes
 * and never enter a scored inventory. The builder prices carry no market marks,
 * so an observed price can size a probe but cannot value a leg.
 */
export function createPricingOnlyCapture(input: {
  trustedPriceById: DexValuationPrices;
  /** Fresh observed prices, never a par default. */
  pricingOnlySizingPriceById: ReadonlyMap<string, number>;
  chainAddressToId: Map<string, string>;
}) {
  const stablecoinPriceById = new Map<string, number>();
  const quoteIds = new Set<string>();
  const sizedIds = new Set<string>();
  for (const id of ["usdc-circle", "usdt-tether"]) {
    const price = input.trustedPriceById.get(id);
    if (price == null) continue;
    stablecoinPriceById.set(id, price);
    quoteIds.add(id);
  }
  for (const [id, price] of input.pricingOnlySizingPriceById) {
    const { pegClass, navToken } = buildPriceValidationContext({ stablecoinId: id });
    if (input.trustedPriceById.has(id) || pegClass !== "usd" || navToken || !Number.isFinite(price) || price <= 0) continue;
    stablecoinPriceById.set(id, price);
    sizedIds.add(id);
  }
  const targets = new Map<string, DexMeasuredExecutionTarget>();
  const evictedKeys = new Set<string>();
  const builderPrices = {
    stablecoinPriceById,
    minOutputValueRatio: PRICING_ONLY_MIN_OUTPUT_VALUE_RATIO,
    maxOutputValueRatio: PRICING_ONLY_MAX_OUTPUT_VALUE_RATIO,
  };
  /** The sized coin of a pair quoted in trusted USDC or USDT. */
  const resolveInputId = (chain: string, addresses: readonly string[]): string | null => {
    const ids = addresses.map((address) => input.chainAddressToId.get(buildChainAddressKey(chain, address)) ?? "");
    return ids.length === 2 && ids.some((id) => quoteIds.has(id)) ? ids.find((id) => sizedIds.has(id)) ?? null : null;
  };
  /** Confirmed physical invalidations (sub-floor/drained/unregistered) do not depend on current sizing or quote marks. */
  const evict = (stablecoinId: string, poolId: string): void => {
    const { pegClass, navToken } = buildPriceValidationContext({ stablecoinId });
    if (pegClass !== "usd" || navToken) return;
    const key = buildMeasuredPoolDirectionKey(stablecoinId, poolId);
    targets.delete(key);
    evictedKeys.add(key);
  };
  /** Evict only directions admissible in PRICING_ONLY_CATALOG (distinct USDC/USDT counterparty). */
  const evictSubFloorPool = (
    chain: string,
    poolId: string,
    tokens: readonly { address: string }[],
    onlyStablecoinId?: string,
  ): void => {
    if (tokens.length !== 2) return;
    const id0 = input.chainAddressToId.get(buildChainAddressKey(chain, tokens[0]!.address));
    const id1 = input.chainAddressToId.get(buildChainAddressKey(chain, tokens[1]!.address));
    if (!id0 || !id1 || id0 === id1) return;
    if (PRICING_QUOTE_IDS.has(id1) && (!onlyStablecoinId || onlyStablecoinId === id0)) evict(id0, poolId);
    if (PRICING_QUOTE_IDS.has(id0) && (!onlyStablecoinId || onlyStablecoinId === id1)) evict(id1, poolId);
  };
  /** Evict a verified direct-API pool below $50K only when not valuation-capped and on a supported probe venue. */
  const evictDirectSubFloorPool = (
    pool: Pick<DexApiPool, "source" | "chain" | "poolAddress" | "tokens" | "tvlUsd" | "valueBounded">,
  ): void => {
    if (pool.valueBounded || !Number.isFinite(pool.tvlUsd) || pool.tvlUsd >= DEX_PROTOCOL_SOURCE_MIN_TVL_USD) return;
    if (!isSupportedDirectPricingVenue(pool.source, pool.chain)) return;
    evictSubFloorPool(pool.chain, canonicalExitRouteAssetKey(pool.chain, pool.poolAddress), pool.tokens);
  };
  /** Evict a confirmed direct-API disqualification or verified sub-$10K drop on a supported probe venue. */
  const evictDirectInvalidation = (invalidation: DexApiPricingOnlyInvalidation): void => {
    if (!isSupportedDirectPricingVenue(invalidation.source, invalidation.chain)) return;
    evictSubFloorPool(
      invalidation.chain,
      canonicalExitRouteAssetKey(invalidation.chain, invalidation.poolAddress),
      invalidation.tokenAddresses.map((address) => ({ address })),
    );
  };
  return {
    targets,
    evictedKeys,
    builderPrices,
    hasSizedCoin: (id: string) => quoteIds.size > 0 && sizedIds.has(id),
    resolveInputId,
    evict,
    evictSubFloorPool,
    evictDirectSubFloorPool,
    evictDirectInvalidation,
    buildFromPools<T extends { pools: readonly DexApiPool[] }>(
      build: (poolInput: T & typeof builderPrices) => Map<string, DexMeasuredExecutionTarget>,
      poolInput: T,
    ): Map<string, DexMeasuredExecutionTarget> {
      const pools = poolInput.pools.filter((pool) => resolveInputId(pool.chain, pool.tokens.map((token) => token.address)));
      return pools.length > 0 ? build({ ...poolInput, pools, ...builderPrices }) : new Map<string, DexMeasuredExecutionTarget>();
    },
    buildV4(v4Input: Parameters<typeof buildUniswapV4MeasuredExecutionTarget>[0]): DexMeasuredExecutionTarget | null {
      const { chain, tokens } = v4Input.candidate;
      return resolveInputId(chain, tokens.map((token) => token.address)) === v4Input.stablecoinId
        ? buildUniswapV4MeasuredExecutionTarget({ ...v4Input, ...builderPrices })
        : null;
    },
    add(
      target: DexMeasuredExecutionTarget | null | undefined,
      retainedTvlUsd = target?.retainedTvlUsd ?? 0,
      options?: { authoritative?: boolean },
    ): void {
      if (!target || target.carriedFromSnapshot || !sizedIds.has(target.stablecoinId) ||
        !quoteIds.has(target.tokenOut.trackedAssetId ?? "")) return;
      const supported = target.adapterProfileId === UNISWAP_V4_ADAPTER_PROFILE_ID
        ? getUniswapV4Deployment(target.chain) != null
        : isPricingProbeQuoterDeployment(target.protocol, target.chain, target.adapterProfileId, true) &&
          getDexMeasuredExecutionDeployment(target.adapterProfileId, target.chain) != null;
      if (!supported) return;
      const key = buildMeasuredPoolDirectionKey(target.stablecoinId, target.poolId);
      if (!(retainedTvlUsd >= DEX_PROTOCOL_SOURCE_MIN_TVL_USD)) {
        if (options?.authoritative) {
          targets.delete(key);
          evictedKeys.add(key);
        }
        return;
      }
      if (options?.authoritative) evictedKeys.delete(key);
      else if (evictedKeys.has(key)) return;
      targets.set(key, { ...target, retainedTvlUsd });
    },
  };
}
export type PricingOnlyCapture = ReturnType<typeof createPricingOnlyCapture>;

/** Separate native identity; never cast a Solana mint into the V1 EVM target schema. */
export function buildNativeDexExecutionTarget(input: SolanaDexShadowTarget & { stablecoinId: string }): SolanaDexNativeTarget {
  return SolanaDexNativeTargetSchema.parse({
    ...input,
    targetId: ["solana-dex-target-v1", input.profileId, input.stablecoinId, input.poolAddress,
      input.tokenMintIn, input.tokenMintOut].join("|"),
  });
}

export function parseUniV3FeePips(poolMeta: string | null | undefined): number | null {
  // Provider JSON is untyped at runtime: a non-string poolMeta is unavailable.
  if (typeof poolMeta !== "string" || !poolMeta) return null;
  const percentMarker = poolMeta.indexOf("%");
  if (percentMarker < 0 || percentMarker !== poolMeta.lastIndexOf("%")) return null;
  const prefix = poolMeta.slice(0, percentMarker).trimEnd();
  let numberStart = prefix.length;
  while (numberStart > 0) {
    const char = prefix[numberStart - 1]!;
    if ((char >= "0" && char <= "9") || char === ".") numberStart--;
    else break;
  }
  const rawPercent = prefix.slice(numberStart);
  if (
    rawPercent.length === 0 ||
    rawPercent.startsWith(".") ||
    rawPercent.endsWith(".") ||
    rawPercent.split(".").length > 2
  )
    return null;
  const percent = Number(rawPercent);
  const feePips = Math.round(percent * 10_000);
  return Number.isInteger(feePips) && feePips > 0 && feePips <= 1_000_000 ? feePips : null;
}

export function buildUniV3ExecutionCandidateKey(
  chain: string,
  tokenAddresses: readonly string[] | null | undefined,
  feePips: number | null,
): string | null {
  if (feePips == null || !tokenAddresses || tokenAddresses.length !== 2) return null;
  const addresses = tokenAddresses.map(normalizeEvmAddress);
  if (addresses.some((address) => address == null)) return null;
  return `${canonicalExitRouteChain(chain)}|${(addresses as string[]).sort().join("|")}|${feePips}`;
}

export function buildUniswapV4ExecutionCandidateKey(
  chain: string,
  tokenAddresses: readonly string[] | null | undefined,
  feePips: number | null,
): string | null {
  if (feePips == null || !Number.isInteger(feePips) || feePips < 0 || feePips > 1_000_000) return null;
  if (!tokenAddresses || tokenAddresses.length !== 2) return null;
  const addresses = tokenAddresses.map(normalizeEvmAddress);
  if (addresses.some((address) => address == null) || addresses[0] === addresses[1]) return null;
  return `${canonicalExitRouteChain(chain)}|${(addresses as string[]).sort().join("|")}|${feePips}`;
}

export function buildMeasuredPoolDirectionKey(stablecoinId: string, poolId: string): string {
  return `${stablecoinId.trim().toLowerCase()}|${normalizeExitRouteCorrelationKey(poolId)}`;
}

function hasCoherentPancakeSpotPrice(
  pool: DexApiPool,
  inputIndex: number,
  inputReferencePriceUsd: number,
  outputReferencePriceUsd: number,
  minOutputValueRatio = 0,
  maxOutputValueRatio = DEX_MEASURED_MAX_FAVORABLE_OUTPUT_RATIO,
): boolean {
  if (pool.price == null || !Number.isFinite(pool.price) || pool.price <= 0) return false;
  const outputPerInput = inputIndex === 0 ? pool.price : 1 / pool.price;
  const outputValueRatio = (outputPerInput * outputReferencePriceUsd) / inputReferencePriceUsd;
  return Number.isFinite(outputValueRatio) && outputValueRatio <= maxOutputValueRatio &&
    outputValueRatio >= minOutputValueRatio;
}

function hasCoherentClSpotPrice(
  candidate: Pick<UniV3ExecutionCandidate | SlipstreamExecutionCandidate, "token0Price" | "token1Price">,
  inputIndex: number,
  inputReferencePriceUsd: number,
  outputReferencePriceUsd: number,
  minOutputValueRatio = 0,
  maxOutputValueRatio = DEX_MEASURED_MAX_FAVORABLE_OUTPUT_RATIO,
): boolean {
  const spotInputPerOutput = inputIndex === 0 ? candidate.token0Price : candidate.token1Price;
  const outputValueRatio = outputReferencePriceUsd / (inputReferencePriceUsd * spotInputPerOutput);
  return Number.isFinite(outputValueRatio) && outputValueRatio <= maxOutputValueRatio &&
    outputValueRatio >= minOutputValueRatio;
}
export function buildMeasuredExecutionTargetValue(
  input: Omit<DexMeasuredExecutionTarget, "schemaVersion" | "targetId">,
  valuation?: { tokenIn?: DexValuationPrices; tokenOut?: DexValuationPrices },
): DexMeasuredExecutionTarget {
  const fiatMarketAssetId = getCurveFiatMarketAssetId(input);
  function withMarketMark(leg: "tokenIn" | "tokenOut") {
    const token = input[leg];
    const id = token.trackedAssetId;
    if (!id) return token;
    const prices = valuation?.[leg];
    const closure = getClosedReferenceDexValuation(prices, id, input.capturedAt);
    if (id === fiatMarketAssetId) {
      const mark = closure ? closure.mark : getAdmittedDexMarketMark(prices, id, input.capturedAt);
      const { marketMark: _marketMark, ...descriptor } = token;
      const poolKey = canonicalExitRouteAssetKey(input.chain, input.poolId);
      if (!mark || mark.observedAtMode !== "upstream" || mark.fxReference ||
        !hasIndependentCurveFiatMarkProvenance(id, mark, poolKey)) return descriptor;
      return { ...descriptor, referencePriceUsd: mark.priceUsd,
        marketMark: { stablecoinId: id, ...mark, valuationPolicy: "independent-token-market-v1" as const } };
    }
    const mark = closure?.mark ?? getAdmittedDexMarketMark(prices, id, input.capturedAt);
    const poolKey = canonicalExitRouteAssetKey(input.chain, input.poolId);
    return mark &&
      !isSelfValuedDexMarketMark(mark, poolKey) &&
      (mark.observedAtMode === "upstream" || mark.corroboration === "multi-source" || mark.fxReference) &&
      mark.priceUsd === token.referencePriceUsd
      ? { ...token, marketMark: { stablecoinId: id, ...mark } }
      : token;
  }
  const tokenIn = withMarketMark("tokenIn");
  const tokenOut = withMarketMark("tokenOut");
  return {
    schemaVersion: DEX_MEASURED_TARGET_SCHEMA_VERSION,
    targetId: buildDexMeasuredExecutionTargetId({
      adapterProfileId: input.adapterProfileId,
      stablecoinId: input.stablecoinId,
      chain: input.chain,
      protocol: input.protocol,
      poolId: input.poolId,
      tokenInAddress: input.tokenIn.address,
      tokenOutAddress: input.tokenOut.address,
      ...(input.poolTokenAddresses ? { poolTokenAddresses: input.poolTokenAddresses } : {}),
      ...(input.feePips != null ? { feePips: input.feePips } : {}),
      ...(input.tickSpacing != null ? { tickSpacing: input.tickSpacing } : {}),
      pricingFactoryAddress: input.pricingFactoryAddress,
      ...(input.hookAddress ? { hookAddress: input.hookAddress } : {}),
    }),
    ...input,
    tokenIn,
    tokenOut,
    ...(tokenIn.referencePriceUsd !== input.tokenIn.referencePriceUsd ? { retainedPoolPriceUsd: tokenIn.referencePriceUsd } : {}),
  };
}

export function buildPancakeMeasuredExecutionTargets(input: {
  pools: readonly DexApiPool[];
  chainAddressToId: Map<string, string>;
  symbolToChainScopedIds: Map<string, Map<string, string[]>>;
  validationReferences?: PriceValidationReferences;
  stablecoinPriceById?: DexValuationPrices;
  minOutputValueRatio?: number;
  maxOutputValueRatio?: number;
  capturedAt: number;
}): Map<string, DexMeasuredExecutionTarget> {
  const targets = new Map<string, DexMeasuredExecutionTarget>();
  for (const pool of input.pools) {
    if (pool.source !== "pancakeswap" || pool.tokens.length !== 2) continue;
    const poolAddress = normalizeEvmAddress(pool.poolAddress);
    const tokenAddresses = pool.tokens.map((token) => normalizeEvmAddress(token.address));
    if (
      poolAddress == null ||
      tokenAddresses.some((address) => address == null) ||
      !Number.isFinite(pool.tvlUsd) ||
      pool.tvlUsd <= 0
    ) continue;
    const canonicalTokens = tokenAddresses as [`0x${string}`, `0x${string}`];
    if (canonicalTokens[0] === canonicalTokens[1]) continue;
    const chain = canonicalExitRouteChain(pool.chain);
    const feePips = pool.feeRate == null ? null : Math.round(pool.feeRate * 1_000_000);
    if (feePips == null || !Number.isInteger(feePips) || feePips <= 0 || feePips > 1_000_000) continue;
    const poolId = canonicalExitRouteAssetKey(chain, poolAddress);

    for (let inputIndex = 0; inputIndex < 2; inputIndex += 1) {
      const outputIndex = inputIndex === 0 ? 1 : 0;
      const tokenIn = pool.tokens[inputIndex]!;
      const tokenOut = pool.tokens[outputIndex]!;
      const stablecoinId = input.chainAddressToId.get(buildChainAddressKey(chain, tokenIn.address));
      if (!stablecoinId) continue;
      const inputPrice = getMeasuredTokenReferenceUsdPrice(
        input.capturedAt,
        tokenIn,
        chain,
        input.chainAddressToId,
        input.symbolToChainScopedIds,
        input.validationReferences,
        input.stablecoinPriceById,
      );
      const outputPrice = getMeasuredTokenReferenceUsdPrice(
        input.capturedAt,
        tokenOut,
        chain,
        input.chainAddressToId,
        input.symbolToChainScopedIds,
        input.validationReferences,
        input.stablecoinPriceById,
      );
      if (inputPrice == null || outputPrice == null || inputPrice <= 0 || outputPrice <= 0) continue;
      if (!hasCoherentPancakeSpotPrice(pool, inputIndex, inputPrice, outputPrice, input.minOutputValueRatio, input.maxOutputValueRatio)) continue;
      const outputStablecoinId = input.chainAddressToId.get(buildChainAddressKey(chain, tokenOut.address));
      if (outputStablecoinId === stablecoinId) continue;
      const target = buildMeasuredExecutionTargetValue({
        stablecoinId,
        adapterProfileId: "pancakeswap-v3-quoter-v2",
        protocol: "pancakeswap",
        chain,
        poolId,
        poolTokenAddresses: canonicalTokens,
        tokenIn: {
          address: canonicalTokens[inputIndex]!,
          symbol: tokenIn.symbol.trim(),
          decimals: tokenIn.decimals,
          referencePriceUsd: inputPrice,
          trackedAssetId: stablecoinId,
        },
        tokenOut: {
          address: canonicalTokens[outputIndex]!,
          symbol: tokenOut.symbol.trim(),
          decimals: tokenOut.decimals,
          referencePriceUsd: outputPrice,
          ...(outputStablecoinId ? { trackedAssetId: outputStablecoinId } : {}),
        },
        feePips,
        retainedTvlUsd: pool.tvlUsd,
        retainedPoolPriceUsd: inputPrice,
        capturedAt: input.capturedAt,
      }, { tokenIn: input.stablecoinPriceById, tokenOut: input.stablecoinPriceById });
      targets.set(buildMeasuredPoolDirectionKey(stablecoinId, poolId), target);
    }
  }
  return targets;
}

const FLUID_NATIVE_TOKEN_ADDRESS = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";

export function buildFluidMeasuredExecutionTargets(input: {
  pools: readonly DexApiPool[];
  chainAddressToId: Map<string, string>;
  symbolToChainScopedIds: Map<string, Map<string, string[]>>;
  validationReferences?: PriceValidationReferences;
  stablecoinPriceById?: DexValuationPrices;
  fluidSwapStatuses?: FluidSwapStatusIndex;
  fluidTokenMetaByPool?: ReadonlyMap<string, FluidPoolTokenMeta>;
  capturedAt: number;
}): Map<string, DexMeasuredExecutionTarget> {
  const targets = new Map<string, DexMeasuredExecutionTarget>();
  for (const pool of input.pools) {
    if (pool.source !== "fluid" || pool.tokens.length !== 2) continue;
    const chain = canonicalExitRouteChain(pool.chain);
    if (getFluidDexDeployment(chain) == null) continue;
    const poolAddress = normalizeEvmAddress(pool.poolAddress);
    const tokenAddresses = pool.tokens.map((token) => normalizeEvmAddress(token.address));
    if (
      poolAddress == null ||
      tokenAddresses.some((address) => address == null) ||
      !Number.isFinite(pool.tvlUsd) ||
      pool.tvlUsd < DIRECT_API_POOL_MIN_TVL_USD
    ) continue;
    const canonicalTokens = tokenAddresses as [`0x${string}`, `0x${string}`];
    if (canonicalTokens[0] === canonicalTokens[1]) continue;
    const poolId = canonicalExitRouteAssetKey(chain, poolAddress);
    // A missing status index is not evidence that the pool is unpaused.
    if (input.fluidSwapStatuses?.get(poolId)?.observation.status !== "active") continue;
    const dexMeta = input.fluidTokenMetaByPool?.get(poolId);
    const metaMatchesOrder =
      dexMeta != null &&
      dexMeta.token0Address === canonicalTokens[0] &&
      dexMeta.token1Address === canonicalTokens[1];

    const resolvedTokens = pool.tokens.map((token, index) => ({
      address: canonicalTokens[index]!,
      symbol: token.symbol.trim() || (metaMatchesOrder ? (index === 0 ? dexMeta!.token0Symbol : dexMeta!.token1Symbol) : ""),
      decimals:
        Number.isInteger(token.decimals) && token.decimals > 0
          ? token.decimals
          : metaMatchesOrder
            ? (index === 0 ? dexMeta!.token0Decimals : dexMeta!.token1Decimals)
            : 0,
    }));
    if (
      resolvedTokens.some(
        (token) =>
          !token.symbol ||
          !Number.isInteger(token.decimals) ||
          token.decimals <= 0 ||
          token.decimals > 255,
      )
    ) continue;

    for (let inputIndex = 0; inputIndex < 2; inputIndex += 1) {
      const outputIndex = inputIndex === 0 ? 1 : 0;
      const tokenIn = resolvedTokens[inputIndex]!;
      const tokenOut = resolvedTokens[outputIndex]!;
      if (tokenIn.address === FLUID_NATIVE_TOKEN_ADDRESS) continue;
      const stablecoinId = input.chainAddressToId.get(buildChainAddressKey(chain, tokenIn.address));
      if (!stablecoinId) continue;
      const outputStablecoinId = input.chainAddressToId.get(buildChainAddressKey(chain, tokenOut.address));
      if (outputStablecoinId === stablecoinId) continue;
      const inputPrice = getMeasuredTokenReferenceUsdPrice(
        input.capturedAt,
        tokenIn,
        chain,
        input.chainAddressToId,
        input.symbolToChainScopedIds,
        input.validationReferences,
        input.stablecoinPriceById,
      );
      if (inputPrice == null || !Number.isFinite(inputPrice) || inputPrice <= 0) continue;
      let outputPrice = getMeasuredTokenReferenceUsdPrice(
        input.capturedAt,
        tokenOut,
        chain,
        input.chainAddressToId,
        input.symbolToChainScopedIds,
        input.validationReferences,
        input.stablecoinPriceById,
      );
      if (outputPrice == null && outputStablecoinId == null && pool.price != null && Number.isFinite(pool.price) && pool.price > 0) {
        const impliedOutputPrice = inputIndex === 0 ? inputPrice / pool.price : inputPrice * pool.price;
        if (
          Number.isFinite(impliedOutputPrice) &&
          impliedOutputPrice > 0 &&
          Math.round(impliedOutputPrice * 100_000_000) > 0
        ) {
          outputPrice = impliedOutputPrice;
        }
      }
      if (outputPrice == null || !Number.isFinite(outputPrice) || outputPrice <= 0) continue;
      if (!hasCoherentPancakeSpotPrice(pool, inputIndex, inputPrice, outputPrice)) continue;
      const target = buildMeasuredExecutionTargetValue({
        stablecoinId,
        adapterProfileId: FLUID_DEX_ADAPTER_PROFILE_ID,
        protocol: "fluid",
        chain,
        poolId,
        poolTokenAddresses: canonicalTokens,
        tokenIn: {
          address: tokenIn.address,
          symbol: tokenIn.symbol,
          decimals: tokenIn.decimals,
          referencePriceUsd: inputPrice,
          trackedAssetId: stablecoinId,
        },
        tokenOut: {
          address: tokenOut.address,
          symbol: tokenOut.symbol,
          decimals: tokenOut.decimals,
          referencePriceUsd: outputPrice,
          ...(outputStablecoinId ? { trackedAssetId: outputStablecoinId } : {}),
        },
        retainedTvlUsd: pool.tvlUsd,
        retainedPoolPriceUsd: inputPrice,
        capturedAt: input.capturedAt,
      }, { tokenIn: input.stablecoinPriceById, tokenOut: input.stablecoinPriceById });
      targets.set(buildMeasuredPoolDirectionKey(stablecoinId, poolId), target);
    }
  }
  return targets;
}

interface ClMeasuredExecutionTargetInput {
  stablecoinId: string;
  candidate: UniV3ExecutionCandidate | (SlipstreamExecutionCandidate & { carriedFromSnapshot?: true });
  stablecoinPriceById: DexValuationPrices | undefined;
  /** Pricing-only opt-ins; scored builds keep [0, 1.02]. */
  minOutputValueRatio?: number;
  maxOutputValueRatio?: number;
  chainAddressToId: Map<string, string>;
  symbolToChainScopedIds?: Map<string, Map<string, string[]>>;
  validationReferences?: PriceValidationReferences;
  retainedTvlUsd: number;
  capturedAt: number;
}

function resolveClImpliedOutputPrice(input: {
  candidate: Pick<
    UniV3ExecutionCandidate | SlipstreamExecutionCandidate | UniswapV4ExecutionCandidate,
    "chain" | "tokens" | "token0Price" | "token1Price"
  > & { poolAddress?: string; poolId?: string; carriedFromSnapshot?: true };
  stablecoinId: string;
  inputIndex: number;
  inputPrice: number;
  outputPrice: number | null;
  outputStablecoinId: string | undefined;
  rejectionEvent: string;
  source: string;
}): number | null {
  if (input.outputPrice != null) return input.outputPrice;
  // A tracked counter-asset needs its own admitted reference: a pool-implied
  // price would size the quote against the same pool it is measured on.
  if (input.outputStablecoinId != null) return null;
  if (input.candidate.carriedFromSnapshot) return null;
  const spotInputPerOutput =
    input.inputIndex === 0 ? input.candidate.token0Price : input.candidate.token1Price;
  const impliedOutputPrice = input.inputPrice * spotInputPerOutput;
  if (
    Number.isFinite(impliedOutputPrice) &&
    impliedOutputPrice > 0 &&
    Math.round(impliedOutputPrice * 100_000_000) > 0
  ) {
    return impliedOutputPrice;
  }
  if (Number.isFinite(impliedOutputPrice) && impliedOutputPrice > 0) {
    logWorkerEvent({
      scope: "lib",
      level: "warn",
      event: input.rejectionEvent,
      job: "sync-dex-liquidity",
      source: input.source,
      message: "Rejected a pool-implied output reference below measured-execution price precision",
      metadata: {
        chain: input.candidate.chain,
        poolAddress: input.candidate.poolAddress ?? input.candidate.poolId,
        stablecoinId: input.stablecoinId,
        token0Price: input.candidate.token0Price,
        token1Price: input.candidate.token1Price,
        impliedOutputPrice,
      },
    });
  }
  return null;
}

function buildClMeasuredExecutionTarget(
  input: ClMeasuredExecutionTargetInput,
  adapter: {
    adapterProfileId: DexMeasuredExecutionDeployment["adapterProfileId"];
    protocol: DexMeasuredExecutionDeployment["protocol"];
    source: "uniswap-v3-subgraph" | "aerodrome-slipstream-sugar";
    feePips?: number;
    tickSpacing?: number;
  },
): DexMeasuredExecutionTarget | null {
  const candidate = input.candidate;
  const tokenAddresses = candidate.tokens.map((token) => normalizeEvmAddress(token.address));
  const poolAddress = normalizeEvmAddress(candidate.poolAddress);
  if (!poolAddress || tokenAddresses.some((address) => address == null)) return null;
  const canonicalTokens = tokenAddresses as [`0x${string}`, `0x${string}`];
  const inputIndex = candidate.tokens.findIndex(
    (token) => input.chainAddressToId.get(buildChainAddressKey(candidate.chain, token.address)) === input.stablecoinId,
  );
  if (
    inputIndex < 0 ||
    candidate.tokens.filter(
      (token) =>
        input.chainAddressToId.get(buildChainAddressKey(candidate.chain, token.address)) === input.stablecoinId,
    ).length !== 1
  )
    return null;
  const outputIndex = inputIndex === 0 ? 1 : 0;
  const tokenIn = candidate.tokens[inputIndex]!;
  const tokenOut = candidate.tokens[outputIndex]!;
  const symbolToChainScopedIds = input.symbolToChainScopedIds ?? new Map<string, Map<string, string[]>>();
  const inputPrice = getMeasuredTokenReferenceUsdPrice(
    input.capturedAt,
    tokenIn,
    candidate.chain,
    input.chainAddressToId,
    symbolToChainScopedIds,
    input.validationReferences,
    input.stablecoinPriceById,
  );
  if (inputPrice == null || !Number.isFinite(inputPrice) || inputPrice <= 0) return null;
  const outputStablecoinId = input.chainAddressToId.get(buildChainAddressKey(candidate.chain, tokenOut.address));
  const outputPrice = resolveClImpliedOutputPrice({
    candidate,
    stablecoinId: input.stablecoinId,
    inputIndex,
    inputPrice,
    outputPrice: getMeasuredTokenReferenceUsdPrice(
      input.capturedAt,
      tokenOut,
      candidate.chain,
      input.chainAddressToId,
      symbolToChainScopedIds,
      input.validationReferences,
      input.stablecoinPriceById,
    ),
    outputStablecoinId,
    rejectionEvent:
      adapter.protocol === "uniswap-v3"
        ? "univ3_implied_reference_rejected"
        : "slipstream_implied_reference_rejected",
    source: adapter.source,
  });
  if (outputPrice == null || !Number.isFinite(outputPrice) || outputPrice <= 0) return null;
  if (!hasCoherentClSpotPrice(candidate, inputIndex, inputPrice, outputPrice, input.minOutputValueRatio, input.maxOutputValueRatio)) {
    return null;
  }
  const chain = canonicalExitRouteChain(candidate.chain);
  const poolId = canonicalExitRouteAssetKey(chain, poolAddress);
  return buildMeasuredExecutionTargetValue({
    stablecoinId: input.stablecoinId,
    adapterProfileId: adapter.adapterProfileId,
    protocol: adapter.protocol,
    chain,
    poolId,
    poolTokenAddresses: canonicalTokens,
    tokenIn: {
      address: canonicalTokens[inputIndex]!,
      symbol: tokenIn.symbol.trim(),
      decimals: tokenIn.decimals,
      referencePriceUsd: inputPrice,
      trackedAssetId: input.stablecoinId,
    },
    tokenOut: {
      address: canonicalTokens[outputIndex]!,
      symbol: tokenOut.symbol.trim(),
      decimals: tokenOut.decimals,
      referencePriceUsd: outputPrice,
      ...(outputStablecoinId ? { trackedAssetId: outputStablecoinId } : {}),
    },
    ...(adapter.feePips != null ? { feePips: adapter.feePips } : {}),
    ...(adapter.tickSpacing != null ? { tickSpacing: adapter.tickSpacing } : {}),
    ...("carriedFromSnapshot" in candidate && candidate.carriedFromSnapshot
      ? { carriedFromSnapshot: true as const }
      : {}),
    retainedTvlUsd: input.retainedTvlUsd,
    retainedPoolPriceUsd: inputPrice,
    capturedAt: input.capturedAt,
  }, { tokenIn: input.stablecoinPriceById, tokenOut: input.stablecoinPriceById });
}

const UNISWAP_V4_TARGET_MAX_TVL_RELATIVE_DRIFT = 0.02;

export function buildUniswapV4MeasuredExecutionTarget(input: {
  stablecoinId: string;
  candidate: UniswapV4ExecutionCandidate;
  stablecoinPriceById: DexValuationPrices | undefined;
  /** Pricing-only opt-ins; scored builds keep [0, 1.02]. */
  minOutputValueRatio?: number;
  maxOutputValueRatio?: number;
  chainAddressToId: Map<string, string>;
  symbolToChainScopedIds?: Map<string, Map<string, string[]>>;
  validationReferences?: PriceValidationReferences;
  retainedTvlUsd: number;
  identityMatch: "exact-pool-id" | "token-fee";
  capturedAt: number;
}): DexMeasuredExecutionTarget | null {
  const chain = canonicalExitRouteChain(input.candidate.chain);
  if (getUniswapV4Deployment(chain) == null) return null;
  const poolId = input.candidate.poolId.trim().toLowerCase();
  const hookAddress = input.candidate.hookAddress.trim().toLowerCase();
  const tokenAddresses = input.candidate.tokens.map((token) => normalizeEvmAddress(token.address));
  if (
    !/^0x[a-f0-9]{64}$/.test(poolId) ||
    hookAddress !== UNISWAP_V4_HOOK_FREE_ADDRESS ||
    tokenAddresses.some((address) => address == null) ||
    tokenAddresses[0] === tokenAddresses[1] ||
    !Number.isInteger(input.candidate.feePips) ||
    input.candidate.feePips < 0 ||
    input.candidate.feePips > 1_000_000 ||
    !Number.isInteger(input.candidate.tickSpacing) ||
    input.candidate.tickSpacing <= 0 ||
    input.candidate.tickSpacing > 32_767 ||
    !/^[0-9]+$/.test(input.candidate.activeLiquidity) ||
    BigInt(input.candidate.activeLiquidity) <= 0n ||
    !Number.isFinite(input.candidate.tvlUsd) ||
    !Number.isFinite(input.retainedTvlUsd) ||
    input.retainedTvlUsd <= 0 ||
    (input.identityMatch === "token-fee" && (
      // A carried TVL is a past measurement; it cannot prove a current match.
      input.candidate.carriedFromSnapshot ||
      input.candidate.tvlUsd <= 0 ||
      Math.abs(input.candidate.tvlUsd / input.retainedTvlUsd - 1) >
        UNISWAP_V4_TARGET_MAX_TVL_RELATIVE_DRIFT
    ))
  ) {
    return null;
  }
  const canonicalTokens = tokenAddresses as [`0x${string}`, `0x${string}`];
  if (
    canonicalTokens[0] > canonicalTokens[1] ||
    input.candidate.tokens.some(
      (token) =>
        !token.symbol.trim() ||
        !Number.isInteger(token.decimals) ||
        token.decimals < 0 ||
        token.decimals > 255,
    ) ||
    computeUniswapV4PoolId({
      currency0: canonicalTokens[0],
      currency1: canonicalTokens[1],
      feePips: input.candidate.feePips,
      tickSpacing: input.candidate.tickSpacing,
      hookAddress: UNISWAP_V4_HOOK_FREE_ADDRESS,
    }) !== poolId
  ) {
    return null;
  }

  const inputIndices = input.candidate.tokens.flatMap((token, index) =>
    input.chainAddressToId.get(buildChainAddressKey(chain, token.address)) === input.stablecoinId
      ? [index]
      : [],
  );
  if (inputIndices.length !== 1) return null;
  const inputIndex = inputIndices[0]!;
  const outputIndex = inputIndex === 0 ? 1 : 0;
  const tokenIn = input.candidate.tokens[inputIndex]!;
  const tokenOut = input.candidate.tokens[outputIndex]!;
  const symbolToChainScopedIds = input.symbolToChainScopedIds ?? new Map<string, Map<string, string[]>>();
  const inputPrice = getMeasuredTokenReferenceUsdPrice(
    input.capturedAt,
    tokenIn,
    chain,
    input.chainAddressToId,
    symbolToChainScopedIds,
    input.validationReferences,
    input.stablecoinPriceById,
  );
  if (inputPrice == null || !Number.isFinite(inputPrice) || inputPrice <= 0) return null;
  const outputStablecoinId = input.chainAddressToId.get(buildChainAddressKey(chain, tokenOut.address));
  if (outputStablecoinId === input.stablecoinId) return null;
  const outputPrice = resolveClImpliedOutputPrice({
    candidate: input.candidate,
    stablecoinId: input.stablecoinId,
    inputIndex,
    inputPrice,
    outputPrice: getMeasuredTokenReferenceUsdPrice(
      input.capturedAt,
      tokenOut,
      chain,
      input.chainAddressToId,
      symbolToChainScopedIds,
      input.validationReferences,
      input.stablecoinPriceById,
    ),
    outputStablecoinId,
    rejectionEvent: "uniswap_v4_implied_reference_rejected",
    source: "uniswap-v4",
  });
  if (outputPrice == null || !Number.isFinite(outputPrice) || outputPrice <= 0) return null;
  const spotInputPerOutput =
    inputIndex === 0 ? input.candidate.token0Price : input.candidate.token1Price;
  const outputValueRatio = outputPrice / (inputPrice * spotInputPerOutput);
  if (
    !Number.isFinite(outputValueRatio) ||
    outputValueRatio > (input.maxOutputValueRatio ?? DEX_MEASURED_MAX_FAVORABLE_OUTPUT_RATIO) ||
    outputValueRatio < (input.minOutputValueRatio ?? 0)
  ) {
    return null;
  }

  const canonicalPoolId = canonicalExitRouteAssetKey(chain, poolId);
  return buildMeasuredExecutionTargetValue({
    stablecoinId: input.stablecoinId,
    adapterProfileId: UNISWAP_V4_ADAPTER_PROFILE_ID,
    protocol: "uniswap-v4",
    chain,
    poolId: canonicalPoolId,
    poolTokenAddresses: canonicalTokens,
    tokenIn: {
      address: canonicalTokens[inputIndex]!,
      symbol: tokenIn.symbol.trim(),
      decimals: tokenIn.decimals,
      referencePriceUsd: inputPrice,
      trackedAssetId: input.stablecoinId,
    },
    tokenOut: {
      address: canonicalTokens[outputIndex]!,
      symbol: tokenOut.symbol.trim(),
      decimals: tokenOut.decimals,
      referencePriceUsd: outputPrice,
      ...(outputStablecoinId ? { trackedAssetId: outputStablecoinId } : {}),
    },
    feePips: input.candidate.feePips,
    tickSpacing: input.candidate.tickSpacing,
    hookAddress: UNISWAP_V4_HOOK_FREE_ADDRESS,
    ...(input.candidate.carriedFromSnapshot ? { carriedFromSnapshot: true as const } : {}),
    retainedTvlUsd: input.retainedTvlUsd,
    retainedPoolPriceUsd: inputPrice,
    capturedAt: input.capturedAt,
  }, { tokenIn: input.stablecoinPriceById, tokenOut: input.stablecoinPriceById });
}

export function buildUniV3MeasuredExecutionTarget(
  input: Omit<ClMeasuredExecutionTargetInput, "candidate"> & { candidate: UniV3ExecutionCandidate; adapterProfileId?: DexMeasuredExecutionDeployment["adapterProfileId"] },
): DexMeasuredExecutionTarget | null {
  const deployment = input.adapterProfileId ? getDexMeasuredExecutionDeployment(input.adapterProfileId, input.candidate.chain) : null;
  if (input.adapterProfileId && (!deployment || isTickSpacingQuoterV2Profile(input.adapterProfileId))) return null;
  return buildClMeasuredExecutionTarget(input, {
    adapterProfileId: deployment?.adapterProfileId ?? "uniswap-v3-quoter-v2",
    protocol: deployment?.protocol ?? "uniswap-v3",
    source: "uniswap-v3-subgraph",
    feePips: input.candidate.feePips,
  });
}

function buildClStyleMeasuredExecutionTargets<TCandidate>(
  pools: readonly DexApiPool[],
  spec: {
    source: DexApiPool["source"];
    validate(pool: DexApiPool): boolean;
    buildCandidate(pool: DexApiPool): { candidate: TCandidate; stablecoinIds: Set<string> } | null;
    buildTarget(input: {
      stablecoinId: string;
      candidate: TCandidate;
      pool: DexApiPool;
    }): DexMeasuredExecutionTarget | null;
  },
): Map<string, DexMeasuredExecutionTarget> {
  const targets = new Map<string, DexMeasuredExecutionTarget>();
  for (const pool of pools) {
    if (pool.source !== spec.source || !spec.validate(pool)) continue;
    const built = spec.buildCandidate(pool);
    if (!built) continue;
    for (const stablecoinId of built.stablecoinIds) {
      const target = spec.buildTarget({ stablecoinId, candidate: built.candidate, pool });
      if (target) targets.set(buildMeasuredPoolDirectionKey(stablecoinId, target.poolId), target);
    }
  }
  return targets;
}

export function buildUniV3DirectMeasuredExecutionTargets(input: {
  pools: readonly DexApiPool[];
  chainAddressToId: Map<string, string>;
  symbolToChainScopedIds: Map<string, Map<string, string[]>>;
  validationReferences?: PriceValidationReferences;
  stablecoinPriceById?: DexValuationPrices;
  minOutputValueRatio?: number;
  maxOutputValueRatio?: number;
  capturedAt: number;
  adapterProfileId?: DexMeasuredExecutionDeployment["adapterProfileId"];
}): Map<string, DexMeasuredExecutionTarget> {
  return buildClStyleMeasuredExecutionTargets(input.pools, {
    source: "uniswap-v3-shadow",
    validate: (pool) =>
      pool.tokens.length === 2 &&
      pool.feeRate != null &&
      Number.isFinite(pool.feeRate) &&
      pool.feeRate > 0 &&
      Number.isFinite(pool.tvlUsd) &&
      pool.tvlUsd > 0 &&
      pool.price != null &&
      Number.isFinite(pool.price) &&
      pool.price > 0,
    buildCandidate: (pool) => {
      const [token0, token1] = pool.tokens;
      const poolAddress = normalizeEvmAddress(pool.poolAddress);
      const token0Address = normalizeEvmAddress(token0.address);
      const token1Address = normalizeEvmAddress(token1.address);
      const feePips = Math.round(pool.feeRate! * 1_000_000);
      if (
        !poolAddress ||
        !token0Address ||
        !token1Address ||
        token0Address === token1Address ||
        !Number.isInteger(feePips) ||
        feePips <= 0 ||
        feePips > 1_000_000 ||
        !Number.isInteger(token0.decimals) ||
        token0.decimals < 0 ||
        token0.decimals > 255 ||
        !Number.isInteger(token1.decimals) ||
        token1.decimals < 0 ||
        token1.decimals > 255
      ) return null;
      const candidate: UniV3ExecutionCandidate = {
        chain: pool.chain,
        poolAddress,
        feePips,
        tvlUsd: pool.tvlUsd,
        token0Price: 1 / pool.price!,
        token1Price: pool.price!,
        tokens: [
          { address: token0Address, symbol: token0.symbol, decimals: token0.decimals },
          { address: token1Address, symbol: token1.symbol, decimals: token1.decimals },
        ],
      };
      const stablecoinIds = new Set(
        candidate.tokens
          .map((token) => input.chainAddressToId.get(buildChainAddressKey(pool.chain, token.address)))
          .filter((stablecoinId): stablecoinId is string => Boolean(stablecoinId)),
      );
      return { candidate, stablecoinIds };
    },
    buildTarget: ({ stablecoinId, candidate, pool }) =>
      buildUniV3MeasuredExecutionTarget({
        stablecoinId,
        adapterProfileId: input.adapterProfileId,
        candidate,
        stablecoinPriceById: input.stablecoinPriceById,
        minOutputValueRatio: input.minOutputValueRatio,
        maxOutputValueRatio: input.maxOutputValueRatio,
        chainAddressToId: input.chainAddressToId,
        symbolToChainScopedIds: input.symbolToChainScopedIds,
        validationReferences: input.validationReferences,
        retainedTvlUsd: pool.tvlUsd,
        capturedAt: input.capturedAt,
      }),
  });
}

export function buildSlipstreamMeasuredExecutionTarget(
  input: Omit<ClMeasuredExecutionTargetInput, "candidate"> & {
    candidate: SlipstreamExecutionCandidate & { carriedFromSnapshot?: true };
    adapterProfileId?: DexMeasuredExecutionDeployment["adapterProfileId"];
  },
): DexMeasuredExecutionTarget | null {
  const deployment = input.adapterProfileId ? getDexMeasuredExecutionDeployment(input.adapterProfileId, input.candidate.chain) : null;
  if (input.adapterProfileId && (!deployment || !isTickSpacingQuoterV2Profile(input.adapterProfileId))) return null;
  return buildClMeasuredExecutionTarget(input, {
    adapterProfileId: deployment?.adapterProfileId ?? "aerodrome-slipstream-quoter-v2",
    protocol: deployment?.protocol ?? "aerodrome-slipstream",
    source: "aerodrome-slipstream-sugar",
    tickSpacing: input.candidate.tickSpacing,
  });
}

/** Direct capture identities only. The comparison mark sizes a sell, never
 * validates a pool rate or establishes an Exit valuation. */
export function buildAeroPricingProbeTargets(input: {
  pools: readonly DexApiPool[];
  chainAddressToId: ReadonlyMap<string, string>;
  primaryPriceById: ReadonlyMap<string, number>;
  stablecoinPriceById: ReadonlyMap<string, number>;
  nowSec: number;
}) {
  const targets = new Map<string, DexMeasuredExecutionTarget>();
  const observedPoolIds = new Set<string>();
  for (const pool of input.pools) {
    if (pool.source !== "aero-slipstream") continue;
    const { chain, tickSpacing, ratioObservedAtSec: capturedAt, tvlUsd } = pool;
    const address = canonicalEvmAddress(pool.poolAddress, { allowZero: false });
    if (address) observedPoolIds.add(buildChainAddressKey(chain, address));
    const deployment = getAeroPricingDeployment(AERO_PRICING_PROFILE, chain, pool.factoryAddress);
    if (!deployment || !address || address !== pool.poolAddress || !validAeroTickSpacing(tickSpacing) ||
        !Number.isFinite(tvlUsd) || tvlUsd < DEX_PROTOCOL_SOURCE_MIN_TVL_USD || capturedAt == null ||
        !Number.isSafeInteger(capturedAt) || capturedAt <= 0 || capturedAt > input.nowSec ||
        pool.tokens.length !== 2 || pool.tokens[0].address >= pool.tokens[1].address) continue;
    const tokens = pool.tokens.map(token => {
      const trackedAssetId = input.chainAddressToId.get(buildChainAddressKey(chain, token.address));
      const meta = trackedAssetId && WORKER_ACTIVE_META_BY_ID.get(trackedAssetId);
      const address = canonicalEvmAddress(token.address, { allowZero: false });
      if (!trackedAssetId || !meta || !address || address !== token.address) return null;
      const leg = { trackedAssetId, address, symbol: meta.symbol, decimals: token.decimals };
      return matchesExecutionToken(trackedAssetId, chain, leg) ? leg : null;
    });
    const [first, second] = tokens;
    if (!first || !second || first.trackedAssetId === second.trackedAssetId) continue;
    // Prefer token0 as seller when both sides are trusted USD anchors.
    for (const [sell, quote] of [[first, second], [second, first]]) {
      const stablecoinId = sell.trackedAssetId;
      if ((quote.trackedAssetId !== "usdc-circle" && quote.trackedAssetId !== "usdt-tether") ||
          WORKER_ACTIVE_META_BY_ID.get(stablecoinId)?.flags.navToken) continue;
      const price = input.primaryPriceById.get(stablecoinId);
      const usd = input.stablecoinPriceById.get(quote.trackedAssetId);
      if (!price || !usd || !Number.isFinite(price) || !Number.isFinite(usd) || price <= 0 || usd <= 0) continue;
      const poolId = buildChainAddressKey(chain, address);
      targets.set(buildMeasuredPoolDirectionKey(stablecoinId, poolId), buildMeasuredExecutionTargetValue({
        adapterProfileId: deployment.adapterProfileId, protocol: deployment.protocol,
        chain, poolId, stablecoinId, pricingFactoryAddress: deployment.factoryAddress, tickSpacing,
        poolTokenAddresses: [first.address, second.address],
        tokenIn: { ...sell, referencePriceUsd: price }, tokenOut: { ...quote, referencePriceUsd: usd },
        retainedTvlUsd: tvlUsd, retainedPoolPriceUsd: price, capturedAt,
      }));
      break;
    }
  }
  return { targets, observedPoolIds: [...observedPoolIds] };
}

export function buildSlipstreamMeasuredExecutionTargets(input: {
  pools: readonly DexApiPool[];
  chainAddressToId: Map<string, string>;
  symbolToChainScopedIds: Map<string, Map<string, string[]>>;
  validationReferences?: PriceValidationReferences;
  stablecoinPriceById?: DexValuationPrices;
  minOutputValueRatio?: number;
  maxOutputValueRatio?: number;
  capturedAt: number;
  adapterProfileId?: DexMeasuredExecutionDeployment["adapterProfileId"];
  carriedPoolAddresses?: ReadonlySet<string>;
}): Map<string, DexMeasuredExecutionTarget> {
  return buildClStyleMeasuredExecutionTargets(input.pools, {
    source: input.adapterProfileId === "aero-slipstream-metaquoter" ? "aero-slipstream" : "aerodrome-slipstream",
    validate: (pool) =>
      pool.tokens.length === 2 &&
      Number.isInteger(pool.tickSpacing) &&
      pool.tickSpacing != null &&
      pool.tickSpacing > 0 &&
      pool.tickSpacing <= 8_388_607 &&
      Number.isFinite(pool.tvlUsd) &&
      pool.tvlUsd > 0,
    buildCandidate: (pool) => {
      const [token0, token1] = pool.tokens;
      const poolAddress = normalizeEvmAddress(pool.poolAddress);
      const token0Address = normalizeEvmAddress(token0.address);
      const token1Address = normalizeEvmAddress(token1.address);
      const spotToken1PerToken0 = pool.price;
      if (
        !poolAddress ||
        !token0Address ||
        !token1Address ||
        token0Address === token1Address ||
        !token0.symbol.trim() ||
        !token1.symbol.trim() ||
        !Number.isInteger(token0.decimals) ||
        token0.decimals < 0 ||
        token0.decimals > 255 ||
        !Number.isInteger(token1.decimals) ||
        token1.decimals < 0 ||
        token1.decimals > 255 ||
        spotToken1PerToken0 == null ||
        !Number.isFinite(spotToken1PerToken0) ||
        spotToken1PerToken0 <= 0
      ) return null;
      const carriedFromSnapshot = input.carriedPoolAddresses?.has(poolAddress) ? (true as const) : undefined;
      const candidate: SlipstreamExecutionCandidate & { carriedFromSnapshot?: true } = {
        chain: pool.chain,
        poolAddress,
        tickSpacing: pool.tickSpacing!,
        tvlUsd: pool.tvlUsd,
        token0Price: 1 / spotToken1PerToken0,
        token1Price: spotToken1PerToken0,
        ...(carriedFromSnapshot ? { carriedFromSnapshot } : {}),
        tokens: [
          { address: token0Address, symbol: token0.symbol, decimals: token0.decimals },
          { address: token1Address, symbol: token1.symbol, decimals: token1.decimals },
        ],
      };
      const stablecoinIds = new Set(
        candidate.tokens
          .map((token) => input.chainAddressToId.get(buildChainAddressKey(pool.chain, token.address)))
          .filter((stablecoinId): stablecoinId is string => Boolean(stablecoinId)),
      );
      return { candidate, stablecoinIds };
    },
    buildTarget: ({ stablecoinId, candidate, pool }) =>
      buildSlipstreamMeasuredExecutionTarget({
        stablecoinId,
        adapterProfileId: input.adapterProfileId,
        candidate,
        stablecoinPriceById: input.stablecoinPriceById,
        minOutputValueRatio: input.minOutputValueRatio,
        maxOutputValueRatio: input.maxOutputValueRatio,
        chainAddressToId: input.chainAddressToId,
        symbolToChainScopedIds: input.symbolToChainScopedIds,
        validationReferences: input.validationReferences,
        retainedTvlUsd: pool.tvlUsd,
        capturedAt: input.capturedAt,
      }),
  });
}
