/**
 * Fetch stablecoin prices via Curve StableSwap / Twocrypto get_dy() on-chain calls.
 *
 * Uses Multicall3 aggregate3 batching pinned to an opening block header per chain
 * (bounded to <=2 chains in flight) with closing-block hash verification, mandatory
 * default sellGuard on all non-metapool routes, Twocrypto buy/sell midpoints, and
 * multi-anchor USD conversion.
 */

import type {
  CurveErc4626WrapperConfig,
  CurvePoolConfig,
  CurveRouteType,
  CurveSellGuardConfig,
  CurveSellGuardRejectionReason,
  CurveTerminalQuoteAsset,
} from "@shared/lib/curve-pool-configs";
import { CEX_UPSTREAM_MAX_FUTURE_SKEW_SEC } from "@shared/lib/pricing-source-policy";
import { getPricingSourceRegistryEntry } from "@shared/lib/pricing-source-registry";
import { median, weightedMedian } from "@shared/lib/stats";
import { canonicalExitRouteScopedKey } from "@shared/types/exit-route-identity";
import type { ChainRpcConfig } from "./chain-registry";
import type { CexBidAsk } from "./cex-tickers";
import { mapWithConcurrency } from "./concurrency";
import { CURVE_USDC_USD_VENUE_KEY } from "./dex-liquidity-price-lineage";
import {
  fetchEvmBlockNumber,
  fetchEvmBlockTimestamp,
  fetchEvmUint256AtBlock,
  type EvmMulticall3Call,
  type EvmMulticall3Result,
} from "./evm-rpc";
import type { FetcherOutcome } from "./fetcher-result";
import {
  buildPass1ChainCalls,
  CURVE_CHAIN_CONCURRENCY,
  curveDecimal,
  decodePass1ChainReadings,
  encodeGetDy,
  meetsTokenFloor,
  openPinnedChainBlocks,
  parseFirstUint256Word,
  resolveEffectiveSellGuard,
  runChainMulticall,
  scaleTokensToRaw,
  verifyClosingChainBlock,
  type CurveBuyRatio,
  type CurveWrapperRate,
  type Pass1RouteReading,
  type PinnedCurveChainBlock,
} from "./curve-onchain-multicall";
import { logWorkerEventArgs } from "./structured-log";

export type { CurveSellGuardRejectionReason };

/** Maximum accepted block-timestamp staleness for the Curve PriceAggregator EMA oracle (seconds). */
export const CURVE_ORACLE_MAX_STALENESS_SEC = 300;
/** Maximum accepted future block-timestamp skew for the Curve PriceAggregator EMA oracle (seconds). */
export const CURVE_ORACLE_MAX_FUTURE_SKEW_SEC = 30;
export const CURVE_MAX_QUOTE_IMPACT_RATIO = 0.05;
const CURVE_MAX_VALID_PRICE_USD = 100_000;
/** Longest exchange decimal the exact NAV guard will expand. */
const CURVE_MAX_BOOK_DECIMAL_CHARS = 64;

function withinQuoteImpact(numerator: bigint, denominator: bigint): boolean {
  const gap = numerator - denominator;
  const { units, scale } = curveDecimal(CURVE_MAX_QUOTE_IMPACT_RATIO);
  return (gap < 0n ? -gap : gap) * scale <= denominator * units;
}

export interface CurveSellGuardRejection {
  stablecoinId: string;
  chain: string;
  poolAddress: string;
  reason: CurveSellGuardRejectionReason;
  quoteDepthTokens?: number;
  inputBalanceTokens?: number;
}

export interface CurveOnchainBatch {
  prices: Map<string, number>;
  observedAtByCoinId: Map<string, number>;
  pricePoolKeysByCoinId: Map<string, readonly string[]>;
  /** Single-winner anchor venue/oracle keys contributing to each coin's Curve quote. */
  anchorVenueKeysByCoinId?: Map<string, readonly string[]>;
  routeTypeByCoinId: Map<string, CurveRouteType>;
  hopDepthByCoinId: Map<string, number>;
  sellGuardRejections?: CurveSellGuardRejection[];
  /** Chains without a usable pinned block this run; only their own pools (and hops through them) go unpriced. */
  unavailableChains?: Record<string, string>;
}

export interface UsdcUsdMark {
  price: number;
  /** Decimal sides behind a midpoint `price`. Only the exact wrapper NAV guard reads them. */
  bidAsk?: CexBidAsk;
  observedAt: number;
  venueKey?: string;
  venueKeys?: readonly string[];
}

export type CurveAnchorMark = UsdcUsdMark & { maxAgeSec?: number };
export type CurveAnchorMarks = Partial<Record<CurveTerminalQuoteAsset, CurveAnchorMark>>;

/** Upstream-clocked market quote that sanity-checks an ERC-4626 wrapper NAV. Never a price input. */
export interface CurveWrapperMarketMark {
  price: number;
  observedAt: number;
}

interface RawCurveRouteQuote {
  impliedPrice: number;
  /** Raw form of `impliedPrice`. Absent when that price is a buy/sell midpoint. */
  buyRatio?: CurveBuyRatio;
  wrapperRate?: CurveWrapperRate;
  quoteDepthTokens?: number;
}

function isValidAnchorMark(
  mark: CurveAnchorMark | null | undefined,
  nowSec: number,
  maxAgeSec: number,
): mark is CurveAnchorMark {
  return (
    mark != null &&
    Number.isFinite(mark.price) &&
    mark.price > 0 &&
    Number.isInteger(mark.observedAt) &&
    mark.observedAt > 0 &&
    mark.observedAt <= nowSec + CEX_UPSTREAM_MAX_FUTURE_SKEW_SEC &&
    nowSec - mark.observedAt <= maxAgeSec
  );
}

function buildValidAnchorMarks(
  usdcUsd: UsdcUsdMark | null,
  anchorMarks: CurveAnchorMarks | undefined,
  nowSec: number,
  maxAgeSec: number,
): CurveAnchorMarks {
  const merged: CurveAnchorMarks = { ...(anchorMarks ?? {}) };
  if (usdcUsd != null) merged.USDC = usdcUsd;
  const valid: CurveAnchorMarks = {};
  for (const asset of ["USDC", "USDT", "EURC", "PAXG"] as const) {
    const candidate = merged[asset];
    if (isValidAnchorMark(candidate, nowSec, maxAgeSec)) {
      valid[asset] = candidate;
    }
  }
  return valid;
}

function estimatePass1QuoteUsdPrice(
  { config, wrapperRate }: Pass1RouteReading,
  pass1ByCoinId: ReadonlyMap<string, Pass1RouteReading[]>,
  validAnchors: CurveAnchorMarks,
  visiting: Set<string>,
): number | null {
  if (!config.hop) {
    return validAnchors[config.terminalQuoteAsset]?.price ?? null;
  }
  if (wrapperRate === null) return null;
  const viaId = config.hop.viaStablecoinId;
  if (visiting.has(viaId)) return null;
  const parentReadings = pass1ByCoinId.get(viaId);
  if (!parentReadings || parentReadings.length === 0) return null;
  visiting.add(viaId);
  const parentUsdPrices: number[] = [];
  for (const parent of parentReadings) {
    const parentQuoteUsd = estimatePass1QuoteUsdPrice(parent, pass1ByCoinId, validAnchors, visiting);
    if (parentQuoteUsd != null) {
      const parentUsd = parent.buyPrice * parentQuoteUsd;
      if (Number.isFinite(parentUsd) && parentUsd > 0 && parentUsd < CURVE_MAX_VALID_PRICE_USD) {
        parentUsdPrices.push(parentUsd);
      }
    }
  }
  visiting.delete(viaId);
  const parentUsdPrice = median(parentUsdPrices);
  return parentUsdPrice == null ? null : parentUsdPrice * (wrapperRate?.assetsPerShare ?? 1);
}

function recordRejection(
  rejections: CurveSellGuardRejection[],
  config: CurvePoolConfig,
  reason: CurveSellGuardRejectionReason,
  quoteDepthTokens?: number,
  inputBalanceTokens?: number,
): void {
  rejections.push({
    stablecoinId: config.stablecoinId,
    chain: config.chain,
    poolAddress: config.poolAddress,
    reason,
    ...(quoteDepthTokens != null ? { quoteDepthTokens } : {}),
    ...(inputBalanceTokens != null ? { inputBalanceTokens } : {}),
  });
  logWorkerEventArgs(
    "lib",
    "warn",
    `[curve-onchain] ${config.stablecoinId} (${config.poolAddress}): route guard rejected (${reason})`,
  );
}

export async function fetchCurveOnchainPrices(
  configs: CurvePoolConfig[],
  usdcUsd: UsdcUsdMark | null,
  signal?: AbortSignal,
  chainRpcs?: Map<string, ChainRpcConfig>,
  anchorMarks?: CurveAnchorMarks,
  wrapperMarketMarks?: ReadonlyMap<string, CurveWrapperMarketMark>,
): Promise<FetcherOutcome<CurveOnchainBatch>> {
  const emptyBatch: CurveOnchainBatch = {
    prices: new Map<string, number>(),
    observedAtByCoinId: new Map<string, number>(),
    pricePoolKeysByCoinId: new Map(),
    anchorVenueKeysByCoinId: new Map(),
    routeTypeByCoinId: new Map<string, CurveRouteType>(),
    hopDepthByCoinId: new Map<string, number>(),
    sellGuardRejections: [],
  };

  const nowSec = Math.floor(Date.now() / 1000);
  const maxAgeSec = getPricingSourceRegistryEntry("curve-onchain")!.maxTrustedAgeSec!;
  const validAnchors = buildValidAnchorMarks(usdcUsd, anchorMarks, nowSec, maxAgeSec);

  const directTerminalAssets = new Set(configs.filter((c) => !c.hop).map((c) => c.terminalQuoteAsset));
  const hasAnyUsableAnchor = directTerminalAssets.size === 0
    ? validAnchors.USDC != null
    : [...directTerminalAssets].some((asset) => validAnchors[asset] != null);
  if (!hasAnyUsableAnchor) {
    return { kind: "upstream-error", value: emptyBatch, reason: "fresh independent USDC/USD mark unavailable" };
  }

  const chains = Array.from(new Set(configs.map((c) => c.chain)));
  const { blockByChain, unavailableChains } = await openPinnedChainBlocks(chains, maxAgeSec, signal, chainRpcs);
  if (chains.length > 0 && blockByChain.size === 0) {
    return { kind: "upstream-error", value: { ...emptyBatch, unavailableChains }, reason: Object.values(unavailableChains)[0]! };
  }

  const configsByChain = new Map<string, CurvePoolConfig[]>();
  const configsById = new Map<string, CurvePoolConfig[]>();
  for (const config of configs) {
    const byId = configsById.get(config.stablecoinId) ?? [];
    byId.push(config);
    configsById.set(config.stablecoinId, byId);
    if (!blockByChain.has(config.chain)) continue;
    const byChain = configsByChain.get(config.chain) ?? [];
    byChain.push(config);
    configsByChain.set(config.chain, byChain);
  }

  const pass1Readings = new Map<CurvePoolConfig, Pass1RouteReading>();
  const pass1ByCoinId = new Map<string, Pass1RouteReading[]>();
  const sellGuardRejections: CurveSellGuardRejection[] = [];
  let rpcBatchAttempts = 0;
  let rpcBatchFailures = 0;
  let lastRpcFailureReason: string | undefined;

  // Phase 1: Batch buy quotes + non-metapool reserve balances per chain via Multicall3 (concurrency <= 2).
  const activeChains = Array.from(configsByChain.keys());
  const pass1Results = await mapWithConcurrency(
    activeChains,
    CURVE_CHAIN_CONCURRENCY,
    async (chain) => {
      const block = blockByChain.get(chain)!;
      const { calls, callMeta } = buildPass1ChainCalls(configsByChain.get(chain)!);
      rpcBatchAttempts++;
      const batch = await runChainMulticall(chain, block, calls, signal, chainRpcs);
      return { chain, callMeta, batch };
    },
  );

  for (const { chain, callMeta, batch } of pass1Results) {
    if (!batch.ok) {
      rpcBatchFailures++;
      lastRpcFailureReason ??= batch.reason;
      unavailableChains[chain] = batch.reason;
      blockByChain.delete(chain);
      logWorkerEventArgs("lib", "warn", `[curve-onchain] Pass 1 Multicall3 failed on ${chain}: ${batch.reason}`);
      continue;
    }
    for (const reading of decodePass1ChainReadings(callMeta, batch.results, CURVE_MAX_VALID_PRICE_USD)) {
      pass1Readings.set(reading.config, reading);
      const list = pass1ByCoinId.get(reading.config.stablecoinId) ?? [];
      list.push(reading);
      pass1ByCoinId.set(reading.config.stablecoinId, list);
    }
  }

  // Phase 1b: Evaluate Pass 1 balance floors for all non-metapool routes and build
  // Pass 2 sell-quote Multicall3 calls per chain.
  const rawQuotes = new Map<CurvePoolConfig, RawCurveRouteQuote>();
  interface PendingSellProbe {
    reading: Pass1RouteReading;
    guard: CurveSellGuardConfig;
    smallDx: bigint;
    impactDx: bigint;
    quoteBalanceRaw: bigint;
    quoteDepthTokens: number;
    inputBalanceTokens: number;
    smallIdx: number;
    impactIdx: number;
  }
  const pass2PlanByChain = new Map<string, { calls: EvmMulticall3Call[]; probes: PendingSellProbe[] }>();

  for (const chain of blockByChain.keys()) {
    pass2PlanByChain.set(chain, { calls: [], probes: [] });
  }

  for (const reading of pass1Readings.values()) {
    const { config } = reading;
    if (!blockByChain.has(config.chain)) continue;
    if (reading.wrapperRate === null) {
      recordRejection(sellGuardRejections, config, "wrapper-nav");
      continue;
    }
    // Metapools using get_dy_underlying cannot assume underlying coin indices map
    // to metapool balances(i), so skip LP-index balance/sellGuard assumptions here.
    if (config.useUnderlying) {
      rawQuotes.set(config, { impliedPrice: reading.buyPrice, buyRatio: reading.buyRatio });
      continue;
    }

    const quoteUsdPrice = estimatePass1QuoteUsdPrice(reading, pass1ByCoinId, validAnchors, new Set());
    if (quoteUsdPrice == null && !config.sellGuard) {
      // Unresolvable hop parent or missing terminal anchor; Phase 2 will withhold anyway.
      continue;
    }
    const guard = resolveEffectiveSellGuard(config, reading.buyPrice, quoteUsdPrice ?? 1);
    if (!guard) continue;

    if (reading.quoteBalanceRaw == null || reading.inputBalanceRaw == null) {
      recordRejection(sellGuardRejections, config, "rpc");
      continue;
    }
    const inputScale = 10 ** config.inputDecimals;
    const outputScale = 10 ** config.outputDecimals;
    const quoteDepthTokens = Number(reading.quoteBalanceRaw) / inputScale;
    const inputBalanceTokens = Number(reading.inputBalanceRaw) / outputScale;

    if (!meetsTokenFloor(reading.quoteBalanceRaw, config.inputDecimals, guard.minSellDepthQuoteTokens)) {
      recordRejection(sellGuardRejections, config, "insufficient-sell-depth", quoteDepthTokens, inputBalanceTokens);
      continue;
    }
    if (!meetsTokenFloor(reading.inputBalanceRaw, config.outputDecimals, guard.minSellInputBalanceTokens)) {
      recordRejection(sellGuardRejections, config, "input-balance", quoteDepthTokens, inputBalanceTokens);
      continue;
    }

    const smallDx = scaleTokensToRaw(guard.smallQuoteTokens, config.outputDecimals);
    const impactDx = scaleTokensToRaw(guard.impactQuoteTokens, config.outputDecimals);
    if (smallDx == null || impactDx == null) {
      recordRejection(sellGuardRejections, config, "impact", quoteDepthTokens, inputBalanceTokens);
      continue;
    }

    const plan = pass2PlanByChain.get(config.chain)!;
    const smallIdx = plan.calls.length;
    plan.calls.push({
      label: `sellSmall:${config.stablecoinId}:${smallIdx}`,
      target: config.poolAddress,
      callData: encodeGetDy(reading.selector, config.outputIndex, config.inputIndex, smallDx),
      allowFailure: true,
    });
    const impactIdx = plan.calls.length;
    plan.calls.push({
      label: `sellImpact:${config.stablecoinId}:${impactIdx}`,
      target: config.poolAddress,
      callData: encodeGetDy(reading.selector, config.outputIndex, config.inputIndex, impactDx),
      allowFailure: true,
    });
    plan.probes.push({
      reading,
      guard,
      smallDx,
      impactDx,
      quoteBalanceRaw: reading.quoteBalanceRaw,
      quoteDepthTokens,
      inputBalanceTokens,
      smallIdx,
      impactIdx,
    });
  }

  // Phase 1c: Execute Pass 2 sell-quote Multicall3 + closing-block verification per chain (concurrency <= 2).
  const chainsToFinalize = Array.from(blockByChain.keys());
  const pass2Results = await mapWithConcurrency(
    chainsToFinalize,
    CURVE_CHAIN_CONCURRENCY,
    async (chain) => {
      const block = blockByChain.get(chain)!;
      const plan = pass2PlanByChain.get(chain)!;
      let sellBatch: { ok: true; results: EvmMulticall3Result[] } | { ok: false; reason: string } = { ok: true, results: [] };
      if (plan.calls.length > 0) {
        rpcBatchAttempts++;
        sellBatch = await runChainMulticall(chain, block, plan.calls, signal, chainRpcs);
      }
      if (!sellBatch.ok) {
        return { chain, block, probes: plan.probes, sellBatch, closing: { ok: true as const } };
      }
      const closing = await verifyClosingChainBlock(chain, block, signal, chainRpcs);
      return { chain, block, probes: plan.probes, sellBatch, closing };
    },
  );

  for (const { chain, probes, sellBatch, closing } of pass2Results) {
    if (!sellBatch.ok) {
      rpcBatchFailures++;
      lastRpcFailureReason ??= sellBatch.reason;
      unavailableChains[chain] = sellBatch.reason;
      blockByChain.delete(chain);
      // Remove any metapool quotes from the failed chain.
      for (const config of configsByChain.get(chain) ?? []) rawQuotes.delete(config);
      logWorkerEventArgs("lib", "warn", `[curve-onchain] Pass 2 Multicall3 failed on ${chain}: ${sellBatch.reason}`);
      continue;
    }
    if (!closing.ok) {
      rpcBatchFailures++;
      lastRpcFailureReason ??= closing.reason;
      unavailableChains[chain] = closing.reason;
      blockByChain.delete(chain);
      for (const config of configsByChain.get(chain) ?? []) rawQuotes.delete(config);
      logWorkerEventArgs("lib", "warn", `[curve-onchain] ${closing.reason}`);
      continue;
    }

    for (const probe of probes) {
      const { reading, guard, smallDx, impactDx, quoteBalanceRaw, quoteDepthTokens, inputBalanceTokens, smallIdx, impactIdx } = probe;
      const { config, buyPrice } = reading;
      const smallRes = sellBatch.results[smallIdx]!;
      const impactRes = sellBatch.results[impactIdx]!;
      const smallOutputRaw = smallRes.success ? parseFirstUint256Word(smallRes.returnData) : null;
      const impactOutputRaw = impactRes.success ? parseFirstUint256Word(impactRes.returnData) : null;
      if (smallOutputRaw == null || impactOutputRaw == null) {
        recordRejection(sellGuardRejections, config, "rpc", quoteDepthTokens, inputBalanceTokens);
        continue;
      }

      const inputScale = 10 ** config.inputDecimals;
      const smallPrice = Number(smallOutputRaw) / inputScale / guard.smallQuoteTokens;
      const impactPrice = Number(impactOutputRaw) / inputScale / guard.impactQuoteTokens;
      // The four fixed-token routes can compare both sells exactly at the inclusive limit.
      // USD-sized probes keep their original continuous token quantities.
      const withinLimit = config.sellGuard
        ? withinQuoteImpact(
            smallOutputRaw * 10n ** BigInt(config.outputDecimals) * reading.buyRatio.denominator,
            smallDx * 10n ** BigInt(config.inputDecimals) * reading.buyRatio.numerator,
          ) && withinQuoteImpact(impactOutputRaw * smallDx, smallOutputRaw * impactDx)
        : Math.abs(smallPrice / buyPrice - 1) <= CURVE_MAX_QUOTE_IMPACT_RATIO &&
          Math.abs(impactPrice / smallPrice - 1) <= CURVE_MAX_QUOTE_IMPACT_RATIO;
      const impactPassed =
        smallOutputRaw <= quoteBalanceRaw &&
        impactOutputRaw <= quoteBalanceRaw &&
        Number.isFinite(smallPrice) && smallPrice > 0 &&
        Number.isFinite(impactPrice) && impactPrice > 0 &&
        withinLimit;

      if (!impactPassed) {
        recordRejection(sellGuardRejections, config, "impact", quoteDepthTokens, inputBalanceTokens);
        continue;
      }

      // Use buy/sell midpoint on Twocrypto (uint256 indexAbi) to eliminate one-sided fee bias.
      const impliedPrice = config.indexAbi === "uint256"
        ? (buyPrice + smallPrice) / 2
        : buyPrice;
      rawQuotes.set(config, {
        impliedPrice,
        quoteDepthTokens,
        ...(config.indexAbi === "uint256" ? {} : { buyRatio: reading.buyRatio }),
        ...(reading.wrapperRate != null ? { wrapperRate: reading.wrapperRate } : {}),
      });
    }
  }

  // Phase 2: Resolve hop prices, combine multi-route coins via quote-depth-weighted
  // median, and stamp each resolved coin with its oldest contributing observation.
  const prices = new Map<string, number>();
  const observedAtByCoinId = new Map<string, number>();
  const pricePoolKeysByCoinId = new Map<string, readonly string[]>();
  const anchorVenueKeysByCoinId = new Map<string, readonly string[]>();
  const routeTypeByCoinId = new Map<string, CurveRouteType>();
  const hopDepthByCoinId = new Map<string, number>();
  const resolutionCache = new Map<string, CurveResolvedPrice | null>();
  const resolving = new Set<string>();
  // Wrapper marks can expire during the pool reads above, so their age is judged here.
  const readCompletedAtSec = Math.floor(Date.now() / 1000);

  for (const stablecoinId of configsById.keys()) {
    const resolved = resolveCurveStablecoin(stablecoinId, {
      blockByChain,
      configsById,
      rawQuotes,
      resolving,
      resolutionCache,
      validAnchors,
      nowSec,
      readCompletedAtSec,
      wrapperMarketMarks,
      sellGuardRejections,
    });
    if (!resolved) continue;
    prices.set(stablecoinId, resolved.price);
    observedAtByCoinId.set(stablecoinId, resolved.observedAt);
    if (resolved.pricePoolKeys) pricePoolKeysByCoinId.set(stablecoinId, resolved.pricePoolKeys);
    if (resolved.anchorVenueKeys.length > 0) anchorVenueKeysByCoinId.set(stablecoinId, resolved.anchorVenueKeys);
    routeTypeByCoinId.set(stablecoinId, resolved.routeType);
    hopDepthByCoinId.set(stablecoinId, resolved.hopDepth);
  }

  const value: CurveOnchainBatch = {
    prices,
    observedAtByCoinId,
    pricePoolKeysByCoinId,
    anchorVenueKeysByCoinId,
    routeTypeByCoinId,
    hopDepthByCoinId,
    sellGuardRejections,
    ...(Object.keys(unavailableChains).length > 0 ? { unavailableChains } : {}),
  };

  if (rpcBatchAttempts > 0 && rpcBatchFailures >= rpcBatchAttempts && prices.size === 0) {
    return { kind: "upstream-error", value, reason: lastRpcFailureReason ?? "all Curve pool RPC calls failed" };
  }
  if (prices.size === 0) {
    const [unavailableReason] = Object.values(unavailableChains);
    if (unavailableReason) return { kind: "upstream-error", value, reason: unavailableReason };
    if (rpcBatchFailures > 0) {
      return { kind: "upstream-error", value, reason: lastRpcFailureReason ?? "Curve pool RPC calls failed" };
    }
    return { kind: "no-data", value };
  }
  return { kind: "ok", value };
}

/** A direct route's USD price as its decimal anchor times the raw pool ratio. */
interface CurveExactUsd {
  anchor: CurveAnchorMark;
  buyRatio: CurveBuyRatio;
}

interface CurveResolvedPrice {
  price: number;
  observedAt: number;
  routeType: CurveRouteType;
  hopDepth: number;
  pricePoolKeys: readonly string[] | null;
  anchorVenueKeys: readonly string[];
  /** Present only when `price` comes from one direct buy quote, not a median, midpoint or hop. */
  exactUsd?: CurveExactUsd;
}

interface CurveResolvedRoute extends CurveResolvedPrice {
  quoteDepthUsd?: number;
}

interface CurveResolutionContext {
  blockByChain: Map<string, PinnedCurveChainBlock>;
  configsById: Map<string, CurvePoolConfig[]>;
  rawQuotes: Map<CurvePoolConfig, RawCurveRouteQuote>;
  resolving: Set<string>;
  resolutionCache: Map<string, CurveResolvedPrice | null>;
  validAnchors: CurveAnchorMarks;
  /** Entry clock: marks were collected before it, so a later timestamp is future-dated. */
  nowSec: number;
  /** Clock after all pool I/O: bounds wrapper mark age. */
  readCompletedAtSec: number;
  wrapperMarketMarks?: ReadonlyMap<string, CurveWrapperMarketMark>;
  sellGuardRejections: CurveSellGuardRejection[];
}

const ROUTE_TYPE_PRIORITY: Record<CurveRouteType, number> = {
  direct: 0,
  "trusted-wrapper": 1,
  "one-hop": 2,
  "chained-hop": 3,
};

function resolveCurveStablecoin(
  stablecoinId: string,
  context: CurveResolutionContext,
): CurveResolvedPrice | null {
  if (context.resolutionCache.has(stablecoinId)) {
    return context.resolutionCache.get(stablecoinId) ?? null;
  }
  if (context.resolving.has(stablecoinId)) {
    return null;
  }

  const configs = context.configsById.get(stablecoinId);
  if (!configs || configs.length === 0) {
    if (context.resolving.size === 0) context.resolutionCache.set(stablecoinId, null);
    return null;
  }

  context.resolving.add(stablecoinId);
  const passing: CurveResolvedRoute[] = [];
  for (const config of configs) {
    const resolved = resolveSingleCurveConfig(config, context);
    if (resolved) passing.push(resolved);
  }
  context.resolving.delete(stablecoinId);

  const combined = combineResolvedCurveRoutes(passing);
  if (combined !== null || context.resolving.size === 0) {
    context.resolutionCache.set(stablecoinId, combined);
  }
  return combined;
}

function resolveAnchorVenueKeys(anchor: CurveAnchorMark): readonly string[] {
  const keys = [
    ...(anchor.venueKeys ?? []),
    ...(anchor.venueKey ? [anchor.venueKey] : []),
  ].filter((key) => key.length > 0);
  return keys.length > 0 ? [...new Set(keys)] : [CURVE_USDC_USD_VENUE_KEY];
}

/** The anchor's undivided decimal price: its book's midpoint, or the feed's own price. Null if the book is unreadable. */
function exactAnchorPrice({ price, bidAsk }: CurveAnchorMark): ReturnType<typeof curveDecimal> | null {
  if (!bidAsk) return curveDecimal(price);
  if (bidAsk.some((side) => side.length > CURVE_MAX_BOOK_DECIMAL_CHARS)) return null;
  try {
    // The leading zero admits ".9999", which the exchange parsers accept.
    const bid = curveDecimal(`0${bidAsk[0]}`);
    const ask = curveDecimal(`0${bidAsk[1]}`);
    if (bid.units <= 0n || ask.units <= 0n) return null;
    return { units: bid.units * ask.scale + ask.units * bid.scale, scale: 2n * bid.scale * ask.scale };
  } catch {
    return null;
  }
}

/** Inclusive |mark / NAV - 1| <= maxBps, with NAV = anchor * raw parent ratio * raw vault assets, free of binary rounding. */
function isWithinNavDeviation(
  markPrice: number,
  anchor: ReturnType<typeof curveDecimal>,
  buyRatio: CurveBuyRatio,
  assetsRaw: bigint,
  underlyingDecimals: number,
  maxBps: number,
): boolean {
  const mark = curveDecimal(markPrice);
  const limit = curveDecimal(maxBps);
  const nav = anchor.units * mark.scale * buyRatio.numerator * assetsRaw;
  const gap = mark.units * anchor.scale * buyRatio.denominator * 10n ** BigInt(underlyingDecimals) - nav;
  return (gap < 0n ? -gap : gap) * 10_000n * limit.scale <= nav * limit.units;
}

/** Withhold a wrapped route unless a fresh market quote for the wrapper supports its on-chain NAV. */
function checkWrapperMarketMark(
  wrapper: CurveErc4626WrapperConfig,
  parentUsd: CurveExactUsd | undefined,
  assetsRaw: bigint,
  context: CurveResolutionContext,
): CurveSellGuardRejectionReason | null {
  if (!wrapper.wrapperStablecoinId) return null;
  const mark = context.wrapperMarketMarks?.get(wrapper.wrapperStablecoinId);
  const maxAgeSec = getPricingSourceRegistryEntry("coingecko")!.maxTrustedAgeSec!;
  if (
    !mark || !Number.isFinite(mark.price) || mark.price <= 0 ||
    !Number.isInteger(mark.observedAt) || mark.observedAt <= 0 ||
    mark.observedAt > context.nowSec || context.readCompletedAtSec - mark.observedAt > maxAgeSec
  ) return "wrapper-mark-unavailable";
  // Without the parent's raw ratio and exact anchor the NAV cannot be proven, so the route is withheld.
  const anchor = parentUsd && exactAnchorPrice(parentUsd.anchor);
  if (!anchor) return "wrapper-nav";
  const maxBps = wrapper.maxMarketNavDeviationBps ?? -1;
  return Number.isFinite(maxBps) && maxBps >= 0 && isWithinNavDeviation(mark.price, anchor, parentUsd.buyRatio, assetsRaw, wrapper.underlyingDecimals, maxBps)
    ? null : "wrapper-nav-divergence";
}

function resolveSingleCurveConfig(
  config: CurvePoolConfig,
  context: CurveResolutionContext,
): CurveResolvedRoute | null {
  const routeType = getCurveRouteType(config);
  if (!isCurveRouteShapeAllowed(config, routeType)) {
    return null;
  }

  const raw = context.rawQuotes.get(config);
  const block = context.blockByChain.get(config.chain);
  if (raw == null || !block) {
    return null;
  }

  const ownPoolKey = canonicalExitRouteScopedKey(config.chain, config.poolAddress);
  const ownPoolKeys: readonly string[] | null = config.useUnderlying
    ? (config.basePoolAddress
      ? [ownPoolKey, canonicalExitRouteScopedKey(config.chain, config.basePoolAddress)]
      : null)
    : [ownPoolKey];

  if (!config.hop) {
    const anchor = context.validAnchors[config.terminalQuoteAsset];
    if (!anchor) return null;
    const quoteAssetUsdPrice = anchor.price;
    const quoteDepthUsd = raw.quoteDepthTokens != null ? raw.quoteDepthTokens * quoteAssetUsdPrice : undefined;
    const route = normalizeResolvedCurveRoute(
      raw.impliedPrice * quoteAssetUsdPrice,
      Math.min(block.blockTimestamp, anchor.observedAt),
      routeType,
      0,
      ownPoolKeys,
      resolveAnchorVenueKeys(anchor),
      quoteDepthUsd,
    );
    return route && raw.buyRatio
      ? { ...route, exactUsd: { anchor, buyRatio: raw.buyRatio } }
      : route;
  }

  if (!context.configsById.has(config.hop.viaStablecoinId)) {
    return null;
  }

  // Reject any child hop whose parent route failed its sellGuard or returned null.
  const via = resolveCurveStablecoin(config.hop.viaStablecoinId, context);
  if (!via) {
    return null;
  }

  const hopDepth = via.hopDepth + 1;
  if (hopDepth > getMaxCurveHopDepth(config, routeType)) {
    return null;
  }

  const { wrapper } = config.hop;
  const { wrapperRate } = raw;
  if (wrapper && !wrapperRate) return null;
  const quoteAssetUsdPrice = via.price * (wrapperRate?.assetsPerShare ?? 1);
  const wrapperRejection = wrapper && wrapperRate
    ? checkWrapperMarketMark(wrapper, via.exactUsd, wrapperRate.assetsRaw, context) : null;
  if (wrapperRejection) {
    recordRejection(context.sellGuardRejections, config, wrapperRejection, raw.quoteDepthTokens);
    return null;
  }
  const finalPrice = raw.impliedPrice * quoteAssetUsdPrice;
  const observedAt = Math.min(block.blockTimestamp, via.observedAt);
  const pricePoolKeys = ownPoolKeys && via.pricePoolKeys ? [...ownPoolKeys, ...via.pricePoolKeys] : null;
  const quoteDepthUsd = raw.quoteDepthTokens != null ? raw.quoteDepthTokens * quoteAssetUsdPrice : undefined;
  return normalizeResolvedCurveRoute(
    finalPrice,
    observedAt,
    routeType,
    hopDepth,
    pricePoolKeys,
    via.anchorVenueKeys,
    quoteDepthUsd,
  );
}

function combineResolvedCurveRoutes(passing: readonly CurveResolvedRoute[]): CurveResolvedPrice | null {
  if (passing.length === 0) return null;
  if (passing.length === 1) {
    const only = passing[0]!;
    return {
      price: only.price,
      observedAt: only.observedAt,
      routeType: only.routeType,
      hopDepth: only.hopDepth,
      pricePoolKeys: only.pricePoolKeys,
      anchorVenueKeys: only.anchorVenueKeys,
      exactUsd: only.exactUsd,
    };
  }

  const allHaveDepth = passing.every(
    (route) => route.quoteDepthUsd != null && Number.isFinite(route.quoteDepthUsd) && route.quoteDepthUsd > 0,
  );
  const combinedPrice = allHaveDepth
    ? weightedMedian(passing.map((route) => ({ value: route.price, weight: route.quoteDepthUsd! })))
    : median(passing.map((route) => route.price));
  if (combinedPrice == null || !Number.isFinite(combinedPrice) || combinedPrice <= 0 || combinedPrice >= CURVE_MAX_VALID_PRICE_USD) {
    return null;
  }

  const observedAt = Math.min(...passing.map((route) => route.observedAt));
  const pricePoolKeys = passing.every((route) => route.pricePoolKeys != null)
    ? [...new Set(passing.flatMap((route) => route.pricePoolKeys!))]
    : null;
  const anchorVenueKeys = [...new Set(passing.flatMap((route) => route.anchorVenueKeys))];
  const hopDepth = Math.max(...passing.map((route) => route.hopDepth));
  const routeType = passing.reduce<CurveRouteType>(
    (mostDependent, route) =>
      ROUTE_TYPE_PRIORITY[route.routeType] > ROUTE_TYPE_PRIORITY[mostDependent] ? route.routeType : mostDependent,
    passing[0]!.routeType,
  );
  return { price: combinedPrice, observedAt, routeType, hopDepth, pricePoolKeys, anchorVenueKeys };
}

function normalizeResolvedCurveRoute(
  price: number,
  observedAt: number,
  routeType: CurveRouteType,
  hopDepth: number,
  pricePoolKeys: readonly string[] | null,
  anchorVenueKeys: readonly string[],
  quoteDepthUsd: number | undefined,
): CurveResolvedRoute | null {
  if (!Number.isFinite(price) || price <= 0 || price >= CURVE_MAX_VALID_PRICE_USD) return null;
  return {
    price,
    observedAt,
    routeType,
    hopDepth,
    pricePoolKeys,
    anchorVenueKeys,
    ...(quoteDepthUsd != null && Number.isFinite(quoteDepthUsd) && quoteDepthUsd > 0 ? { quoteDepthUsd } : {}),
  };
}

function getCurveRouteType(config: CurvePoolConfig): CurveRouteType {
  if (config.routeType) return config.routeType;
  return config.hop ? "one-hop" : "direct";
}

function isCurveRouteShapeAllowed(config: CurvePoolConfig, routeType: CurveRouteType): boolean {
  if (routeType === "direct" && config.hop) return false;
  if (routeType === "chained-hop" && !config.hop) return false;
  if (config.hop && (routeType === "trusted-wrapper") !== (config.hop.wrapper != null)) return false;
  return true;
}

function getMaxCurveHopDepth(config: CurvePoolConfig, routeType: CurveRouteType): number {
  if (!config.hop) return 0;
  if (routeType === "chained-hop") {
    return Number.isInteger(config.maxHopDepth) && config.maxHopDepth != null ? config.maxHopDepth : 1;
  }
  return 1;
}

/**
 * Fetch the Curve PriceAggregator EMA price stamped with the block number and
 * block timestamp it was read at. Rejects future-skewed (>30s) timestamps as
 * well as out-of-band prices `(0, 10)`.
 */
export async function fetchCurveOracleEma(
  chainId: string,
  aggregator: string,
  selector: string,
  chainRpcs: Map<string, ChainRpcConfig>,
  signal?: AbortSignal,
): Promise<{ price: number; blockNumber: number; blockTimestamp: number } | null> {
  const blockNumber = await fetchEvmBlockNumber(chainId, { chainRpcs, signal });
  if (blockNumber == null) return null;
  const [raw, blockTimestamp] = await Promise.all([
    fetchEvmUint256AtBlock(chainId, aggregator, selector, blockNumber, { chainRpcs, signal }),
    fetchEvmBlockTimestamp(chainId, blockNumber, { chainRpcs, signal }),
  ]);
  if (raw == null || blockTimestamp == null) return null;
  const nowSec = Math.floor(Date.now() / 1000);
  if (blockTimestamp > nowSec + CURVE_ORACLE_MAX_FUTURE_SKEW_SEC) return null;
  const price = Number(raw) / 1e18;
  if (!Number.isFinite(price) || price <= 0 || price >= 10) return null;
  return { price, blockNumber, blockTimestamp };
}
