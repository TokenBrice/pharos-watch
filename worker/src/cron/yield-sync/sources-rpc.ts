import { z } from "zod";
import { ETHERSCAN_V2_BASE, USER_AGENT } from "../../lib/constants";
import { fetchJsonWithRetry } from "../../lib/fetch-retry";
import { STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { SECONDS_PER_MINUTE } from "@shared/lib/time-constants";
import { chunkArray } from "@shared/lib/collections";
import { isFixedDecimalDeployment } from "@shared/lib/deployment-amounts";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { loadStablecoinsCache, type LoadStablecoinsCacheOptions } from "../../lib/stablecoins-cache";
import { isObservedPrice } from "@shared/lib/pricing-source-policy";
import type { StablecoinData } from "@shared/types/supply";
import { mapWithConcurrency } from "../../lib/concurrency";
import { hasPublishableCurrentPrice } from "../../lib/price-publication-state";
import { validateCompositePricingSourceFreshness } from "../../lib/pricing-source-freshness";
import {
  registryRpcEndpoints,
  type ChainRpcConfig,
  getChainRpc,
} from "../../lib/chain-registry";
import {
  logWorkerEventArgs,
  logWorkerEvent,
} from "../../lib/structured-log";
import {
  getCronJobMeta,
} from "@shared/lib/cron-jobs";
import {
  CHAIN_META,
} from "@shared/types/chain-identity";
import {
  finiteDecimalNumberFromBigInt,
} from "../../lib/bigint";
import {
  fetchEtherscanUint256AtBlock,
  fetchEvmBlockHeader,
  fetchEvmBlockHeaderAtTag,
  fetchEvmRpcBatchDetailed,
  toBlockTag,
  isHexBytes,
  parseUint256Hex,
  fetchEvmCallHexAtBlock,
  fetchEvmUint256AtBlock,
} from "../../lib/evm-rpc";
import {
  DECIMALS_SELECTOR,
  encodeAddress,
  encodeBalanceOfCallData,
  PAUSED_SELECTOR,
  encodeUint256,
  TOTAL_SUPPLY_SELECTOR,
} from "../../lib/evm-selectors";
import { readFreshPinnedHead } from "../../lib/evm-pinned-head";
import { STALE_THRESHOLD_MS, SUPPLEMENTAL_SOURCE_STALE_THRESHOLD_MS } from "../../lib/yield-ranking-helpers";
import { MIN_LENDING_POOL_APY } from "../../lib/yield-config/policy";
import { ON_CHAIN_RATE_CONFIGS } from "../../lib/yield-config/yield-config-rate-sources";
import type {
  ResolvedYield,
} from "./types";
import {
  toErrorMessage,
} from "@shared/lib/error-utils";

/**
 * Build a deduped list of incumbent registry RPC URLs. Dwellir is excluded
 * independently of placement; supplemental-aware EVM transports own its routing.
 * @param order  'fallback-first' (default) | 'primary-first' | 'rotate'
 * @param seed   Rotation index used when order='rotate' (even → fallback-first, odd → primary-first)
 */
export function resolveRpcUrls(
  rpc: ChainRpcConfig | undefined,
  options: { order?: "fallback-first" | "primary-first" | "rotate"; seed?: number } = {},
): string[] {
  if (!rpc) return [];
  const { order = "fallback-first", seed = 0 } = options;
  const [primaryUrl, fallbackUrl] = registryRpcEndpoints(rpc)
    .filter((endpoint) => endpoint.operator !== "dwellir").map((endpoint) => endpoint.url);
  const primary = primaryUrl || null;
  const fallback = fallbackUrl || null;
  let ordered: (string | null)[];
  if (order === "primary-first") {
    ordered = [primary, fallback];
  } else if (order === "rotate") {
    ordered = seed % 2 === 0 ? [fallback, primary] : [primary, fallback];
  } else {
    ordered = [fallback, primary];
  }
  return Array.from(new Set(ordered.filter((url): url is string => url !== null)));
}

export function createOptionalSourceBudget(
  label: string,
  timeoutMs: number,
  signal?: AbortSignal,
): {
  signal: AbortSignal;
  budgetController: AbortController;
  /**
   * Absolute wall-clock deadline of the family budget. Callers that pace one
   * target at a time derive each target's share from what is still left.
   */
  deadlineMs: number;
  cleanup: () => void;
} {
  const budgetController = new AbortController();
  const deadlineMs = Date.now() + timeoutMs;
  const timer = setTimeout(() => {
    budgetController.abort(new Error(`${label} budget exhausted after ${Math.round(timeoutMs / 1000)}s`));
  }, timeoutMs);

  return {
    signal: signal ? AbortSignal.any([signal, budgetController.signal]) : budgetController.signal,
    budgetController,
    deadlineMs,
    cleanup: () => clearTimeout(timer),
  };
}

const OPTIONAL_SINGLE_SOURCE_TIMEOUT_MS = 12_000;

export const OPTIONAL_PROTOCOL_REQUEST_TIMEOUT_MS = 8_000;
export function fetchProtocolJson(url: string, signal?: AbortSignal) {
  return fetchJsonWithRetry<unknown>(url, { headers: { Accept: "application/json", "User-Agent": USER_AGENT }, signal },
    0, { timeoutMs: OPTIONAL_PROTOCOL_REQUEST_TIMEOUT_MS });
}

export const OPTIONAL_PROTOCOL_API_BUDGET_MS = 25_000;

/**
 * A swallowed optional-source failure. The callers of the registry live in the
 * coordinator, so the outcome is reported through this callback instead of the
 * log alone: an unrecorded failure is indistinguishable from a source that
 * returned nothing.
 */
export interface YieldOptionalSourceOutcome {
  label: string;
  outcome: "failed" | "timeout";
}

export { numberValue as getFiniteNumber } from "@shared/lib/type-guards";

export async function runTimedOptionalSource<T>(
  label: string,
  signal: AbortSignal | undefined,
  fn: (budgetSignal: AbortSignal) => Promise<T>,
  fallback: T,
  onOutcome?: (outcome: YieldOptionalSourceOutcome) => void,
): Promise<T> {
  const budgetController = new AbortController();
  const timer = setTimeout(() => {
    budgetController.abort(new Error(`${label} timed out after ${Math.round(OPTIONAL_SINGLE_SOURCE_TIMEOUT_MS / 1000)}s`));
  }, OPTIONAL_SINGLE_SOURCE_TIMEOUT_MS);
  const budgetSignal = signal ? AbortSignal.any([signal, budgetController.signal]) : budgetController.signal;

  try {
    return await fn(budgetSignal);
  } catch (error) {
    if (signal?.aborted) {
      throw error instanceof Error ? error : new Error(String(error));
    }
    if (budgetController.signal.aborted) {
      logWorkerEventArgs("handler", "warn", `[yield] ${label} timed out; continuing without this source`);
      onOutcome?.({ label, outcome: "timeout" });
    } else {
      logWorkerEvent({
        scope: "lib",
        level: "warn",
        event: "optional_yield_source_failed",
        job: "sync-yield-data",
        source: label,
        message: "Optional yield source failed",
        error,
      });
      onOutcome?.({ label, outcome: "failed" });
    }
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

export async function runOptionalSourceFamily<T>(
  label: string,
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
  fallback: T,
): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (signal?.aborted) {
      throw error instanceof Error ? error : new Error(String(error));
    }
    logWorkerEventArgs("handler", "warn", `[yield] ${label} failed:`, error);
    return fallback;
  }
}

const OPTIONAL_PROTOCOL_RPC_BUDGET_MS = 30_000;
const OPTIONAL_PROTOCOL_RPC_REQUEST_TIMEOUT_MS = 10_000;
const OPTIONAL_PROTOCOL_RPC_MAX_RETRIES = 2;
/**
 * B-lane pacing: the least time a target may be given so a nearly exhausted
 * family budget still lets the remaining inventory be probed, and the least time
 * an endpoint attempt can plausibly use before the round-robin stops. A healthy
 * public endpoint answers in well under the attempt floor, so the floor only
 * engages once a target's share is nearly spent — where the alternative would be
 * skipping the attempt entirely.
 */
const OPTIONAL_RPC_MIN_TARGET_BUDGET_MS = 2_000;
const OPTIONAL_RPC_MIN_ENDPOINT_ATTEMPT_MS = 500;
const AAVE_V3_RPC_BUDGET_MS = 28_000;
const AAVE_V3_RPC_MAX_CONCURRENCY = getCronJobMeta("sync-yield-supplemental")!.maxConnections!;
const ON_CHAIN_RATE_MAX_CONCURRENCY = 2;
const ON_CHAIN_RATE_REQUEST_TIMEOUT_MS = 6_000;
export const OPTIONAL_RPC_MISSING_TARGET_EXAMPLE_LIMIT = 20;

export interface OptionalRpcFamilyTelemetry {
  targetCount: number;
  attemptedCount: number;
  resolvedTargetCount: number;
  emittedCount: number;
  missingTargetCount: number;
  missingByChain: Record<string, number>;
  missingReasonCounts: Record<string, number>;
  missingTargets: string[];
  missingTargetsTruncated: boolean;
  budgetExhausted: boolean;
  endpointStrategy: "alternating-fallback-primary";
}

export function createOptionalRpcFamilyTelemetry(targetCount: number): OptionalRpcFamilyTelemetry {
  return {
    targetCount,
    attemptedCount: 0,
    resolvedTargetCount: 0,
    emittedCount: 0,
    missingTargetCount: 0,
    missingByChain: {},
    missingReasonCounts: {},
    missingTargets: [],
    missingTargetsTruncated: false,
    budgetExhausted: false,
    endpointStrategy: "alternating-fallback-primary",
  };
}

function buildOptionalRpcTargetLabel(chain: string, symbol: string): string {
  return `${chain}:${symbol}`;
}

function recordOptionalRpcMiss(
  telemetry: OptionalRpcFamilyTelemetry,
  chain: string,
  targetLabel: string,
  reason: string,
): void {
  telemetry.missingTargetCount += 1;
  telemetry.missingByChain[chain] = (telemetry.missingByChain[chain] ?? 0) + 1;
  telemetry.missingReasonCounts[reason] = (telemetry.missingReasonCounts[reason] ?? 0) + 1;
  if (telemetry.missingTargets.length < OPTIONAL_RPC_MISSING_TARGET_EXAMPLE_LIMIT) {
    telemetry.missingTargets.push(targetLabel);
  } else {
    telemetry.missingTargetsTruncated = true;
  }
}

function buildOptionalRpcUrls(rpc: ChainRpcConfig | undefined, rotationSeed = 0): string[] {
  return resolveRpcUrls(rpc, { order: "rotate", seed: rotationSeed });
}

/**
 * B-lane pacing: a target may consume at most its fair share of what is left of
 * the family budget, so a single stalled target cannot starve the remaining
 * inventory. The Aave lane shares by batch, because a batch of concurrent
 * probes is the unit that consumes family wall-clock.
 */
function computeOptionalRpcTargetBudgetMs(remainingBudgetMs: number, remainingTargets: number): number {
  const shareMs = Math.floor(Math.max(0, remainingBudgetMs) / Math.max(1, remainingTargets));
  return Math.max(OPTIONAL_RPC_MIN_TARGET_BUDGET_MS, shareMs);
}

/**
 * Endpoint failover runs ahead of transport retries: every pass attempts each
 * endpoint of the target once (`maxRetries: 0` inside the transport, so one
 * stalled URL cannot spend the pass on same-endpoint retries), and a further
 * pass starts only while the target's remaining share still fits a whole
 * endpoint attempt. A hot endpoint therefore fails over to the alternate URL —
 * and a stalled target gives the rest of the inventory its budget back —
 * instead of absorbing the family burst.
 */
async function runOptionalRpcEndpointPasses<T>(
  endpointUrls: readonly string[],
  targetDeadlineMs: number,
  attemptPass: (options: { timeoutMs: number; deadlineMs: number }) => Promise<T | null>,
): Promise<T | null> {
  const endpointCount = Math.max(1, endpointUrls.length);
  for (let pass = 0; pass <= OPTIONAL_PROTOCOL_RPC_MAX_RETRIES; pass += 1) {
    const perEndpointMs = Math.floor((targetDeadlineMs - Date.now()) / endpointCount);
    if (perEndpointMs < OPTIONAL_RPC_MIN_ENDPOINT_ATTEMPT_MS) return null;
    const value = await attemptPass({
      timeoutMs: Math.min(OPTIONAL_PROTOCOL_RPC_REQUEST_TIMEOUT_MS, perEndpointMs),
      deadlineMs: targetDeadlineMs,
    });
    if (value != null) return value;
  }
  return null;
}

function logOptionalRpcTelemetry(family: string, telemetry: OptionalRpcFamilyTelemetry): void {
  const reasonSummary = Object.entries(telemetry.missingReasonCounts)
    .map(([reason, count]) => `${reason}=${count}`)
    .join(", ");

  if (telemetry.missingTargetCount > 0 || telemetry.budgetExhausted) {
    logWorkerEvent({
      scope: "lib",
      job: "sync-yield-data",
      level: "warn",
      event: "optional-rpc-family-partial",
      message: "Optional RPC family resolved fewer than all targets",
      source: family,
      metadata: {
        resolvedTargetCount: telemetry.resolvedTargetCount,
        targetCount: telemetry.targetCount,
        emittedCount: telemetry.emittedCount,
        attemptedCount: telemetry.attemptedCount,
        missingReasonSummary: reasonSummary || "no-miss-reasons",
        missingReasonCounts: telemetry.missingReasonCounts,
        budgetExhausted: telemetry.budgetExhausted,
      },
    });
    return;
  }

  logWorkerEvent({
    scope: "lib",
    job: "sync-yield-data",
    level: "info",
    event: "optional-rpc-family-complete",
    message: "Optional RPC family resolved all targets",
    source: family,
    metadata: {
      resolvedTargetCount: telemetry.resolvedTargetCount,
      targetCount: telemetry.targetCount,
      emittedCount: telemetry.emittedCount,
      attemptedCount: telemetry.attemptedCount,
    },
  });
}

function finalizeOptionalRpcTelemetry<T extends { chain: string; symbol: string }>(
  family: string,
  telemetry: OptionalRpcFamilyTelemetry,
  targets: readonly T[],
  accountedTargets: Set<string>,
  emittedCount: number,
  budgetExhausted: boolean,
  getTargetLabel: (target: T) => string = (target) => buildOptionalRpcTargetLabel(target.chain, target.symbol),
): void {
  if (budgetExhausted) telemetry.budgetExhausted = true;
  for (const target of targets) {
    const targetLabel = getTargetLabel(target);
    if (!accountedTargets.has(targetLabel)) {
      recordOptionalRpcMiss(telemetry, target.chain, targetLabel, "budget-exhausted");
      accountedTargets.add(targetLabel);
    }
  }

  telemetry.emittedCount = emittedCount;
  logOptionalRpcTelemetry(family, telemetry);
}

export interface OnChainRateValue {
  sourceObservedAt: number;
  rate: number;
  /** Measured venue TVL from optional config.tvlRead; null/absent when unmeasured. */
  sourceTvlUsd?: number | null;
}

export interface OnChainRateResult {
  rates: Map<string, OnChainRateValue>;
  failureBreakdown: Record<string, number> | null;
  attemptedCount?: number;
  allDeterministicFailed?: boolean;
  explorerAttemptedCount?: number;
  explorerResolvedCount?: number;
}

type YieldPriceEvidence = Pick<StablecoinData, "price" | "priceSource" | "priceObservedAt" | "priceUpdatedAt" | "priceObservedAtMode"> & {
  /** Admitted stablecoins cache row clock when loaded via loadYieldPriceEvidence. */
  generationUpdatedAt?: number;
};
export type YieldPriceMap = ReadonlyMap<string, YieldPriceEvidence>;

/** Same generation gate as Aave. A preloaded row lets core reuse the supply snapshot. */
export async function loadYieldPriceEvidence(
  context: { db?: D1Database; startSec: number; signal?: AbortSignal },
  preloadedCache?: LoadStablecoinsCacheOptions["preloadedCache"],
  options?: { useGenerationClock?: boolean },
): Promise<YieldPriceMap> {
  const cache = context.db ? await loadStablecoinsCache(context.db, { mode: "lenient", preloadedCache }) : null;
  context.signal?.throwIfAborted();
  if (!Number.isSafeInteger(context.startSec) || !cache || cache.kind === "error" || !cache.payload || cache.updatedAt == null ||
      !Number.isSafeInteger(cache.updatedAt) || cache.updatedAt <= 0 || cache.updatedAt > context.startSec ||
      context.startSec - cache.updatedAt > STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC) return new Map();
  const generationUpdatedAt = options?.useGenerationClock === false ? undefined : cache.updatedAt;
  return new Map(cache.payload.peggedAssets.map((asset) => [asset.id, {
    price: asset.price,
    priceSource: asset.priceSource,
    priceObservedAt: asset.priceObservedAt,
    priceUpdatedAt: asset.priceUpdatedAt,
    priceObservedAtMode: asset.priceObservedAtMode,
    generationUpdatedAt,
  }]));
}

function observedUsdPrice(price?: YieldPriceEvidence): number | null {
  const observedAt = price?.priceObservedAt ?? price?.priceUpdatedAt;
  const nowSec = Math.floor(Date.now() / 1000);
  if (!price || !hasPublishableCurrentPrice(price) || !isObservedPrice(price) ||
      typeof price.price !== "number" || !Number.isFinite(price.price) || price.price <= 0 ||
      !Number.isSafeInteger(observedAt) || observedAt! <= 0 || observedAt! > nowSec) return null;
  // Yield lanes (:55/:25) run up to ~12 min after stablecoins publish, so check
  // per-source quote budgets at the admitted generation clock while keeping the
  // wall-clock future rejection above (loadYieldPriceEvidence bounds cache age).
  const genAt = price.generationUpdatedAt;
  if (genAt != null && (!Number.isSafeInteger(genAt) || genAt <= 0 || genAt > nowSec ||
      nowSec - genAt > STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC + 600)) return null;
  const referenceSec = genAt != null ? Math.min(nowSec, genAt) : nowSec;
  if (!validateCompositePricingSourceFreshness({
    source: price.priceSource ?? "",
    observedAt,
    observedAtMode: price.priceObservedAtMode,
    nowSec: referenceSec,
    requireObservedAt: true,
  }).accepted) return null;
  return price.price;
}

function deploymentFor(id: string, chain: string) {
  const matches = WORKER_TRACKED_META_BY_ID.get(id)?.contracts?.filter((contract) => contract.chain === chain);
  return matches?.length === 1 && isFixedDecimalDeployment(matches[0]) ? matches[0] : null;
}

export function yieldTokenTvlUsd(raw: bigint, decimals: number, evidence?: YieldPriceEvidence): number | null {
  const price = observedUsdPrice(evidence);
  if (price == null || raw <= 0n || !Number.isInteger(decimals) || decimals < 0 || decimals > 255) return null;
  const quantity = finiteDecimalNumberFromBigInt(raw, decimals);
  const usd = quantity == null ? null : quantity * price;
  return usd != null && Number.isFinite(usd) && usd > 0 ? usd : null;
}

type RateConfig = (typeof ON_CHAIN_RATE_CONFIGS)[number];

type VaultAssetBinding =
  | { status: "ok"; evidence: YieldPriceEvidence }
  | { status: "no-prices" | "unpriced" | "unbound" };

function vaultAssetEvidence(config: RateConfig, prices?: YieldPriceMap): VaultAssetBinding {
  if (!prices) return { status: "no-prices" };
  if (config.tvlRead?.kind !== "erc4626-total-assets") return { status: "unbound" };
  // The reviewed standalone receipt is not itself a tracked asset. Its
  // underlying must be this exact base deployment, including decimals.
  if (config.wrapper
    ? config.tvlRead.assetCoinId !== config.stablecoinId || !config.tvlRead.expectedAssetAddress
    : deploymentFor(config.stablecoinId, config.chain)?.address.toLowerCase() !== config.contract.toLowerCase()) {
    return { status: "unbound" };
  }
  let assetCoinId = config.tvlRead.assetCoinId;
  let expectedAssetAddress = config.tvlRead.expectedAssetAddress;
  if (!assetCoinId || !expectedAssetAddress) {
    const vault = WORKER_TRACKED_META_BY_ID.get(config.stablecoinId);
    const parentId = vault?.variantOf;
    const reserve = vault?.liveReservesConfig;
    const slice = reserve?.params?.slice;
    // A wrapper's own price is per share. Bind totalAssets to the reviewed
    // underlying on this deployment, never to an inferred symbol or peg.
    if (!parentId || reserve?.adapter !== "erc4626-single-asset" ||
        !slice || typeof slice !== "object" || !("expectedAssetAddress" in slice) ||
        typeof slice.expectedAssetAddress !== "string" || ("coinId" in slice && slice.coinId !== parentId)) {
      return { status: "unbound" };
    }
    assetCoinId = parentId;
    expectedAssetAddress = slice.expectedAssetAddress;
  }
  const asset = deploymentFor(assetCoinId, config.chain);
  if (!asset || asset.address.toLowerCase() !== expectedAssetAddress.toLowerCase() ||
      asset.decimals !== config.tvlRead.decimals) return { status: "unbound" };
  const price = prices.get(assetCoinId);
  return price && observedUsdPrice(price) != null ? { status: "ok", evidence: price } : { status: "unpriced" };
}

const ERC4626_TOTAL_ASSETS_SELECTOR = "0x01e1d114";
// The ten-minute job still needs optional readers, paced D1 history and publication.
const ON_CHAIN_RATE_BUDGET_MS = 240_000;
const ON_CHAIN_BATCH_SIZE = 10;

interface RpcWord {
  config: RateConfig;
  data: string;
  raw?: bigint;
  sourceObservedAt?: number;
  attempted?: boolean;
  explorerAttempted?: boolean;
  failure?: string;
}

interface RateRead extends RpcWord {
  tvl?: RpcWord & { evidence: YieldPriceEvidence };
}

type RateBudget = Pick<ReturnType<typeof createOptionalSourceBudget>, "signal" | "deadlineMs">;

function requestOptions(budget: RateBudget) {
  const remaining = budget.deadlineMs - Date.now();
  return remaining > 0 && !budget.signal.aborted
    ? { ...budget, timeoutMs: Math.min(ON_CHAIN_RATE_REQUEST_TIMEOUT_MS, remaining), maxRetries: 0 }
    : null;
}

// Aster Earn holds USDF directly. Only vested backing belongs to outstanding
// shares. Keep identity, pause status and both operands in one optional batch.
async function readAstherusNetBacking(
  read: RateRead, block: number, chainRpcs: Map<string, ChainRpcConfig>, prices: YieldPriceMap | undefined, budget: RateBudget,
): Promise<void> {
  const { config } = read;
  const assetId = config.tvlRead?.assetCoinId;
  if (!assetId || WORKER_TRACKED_META_BY_ID.get(config.stablecoinId)?.variantOf !== assetId) return;
  const asset = deploymentFor(assetId, config.chain);
  const share = deploymentFor(config.stablecoinId, config.chain);
  const evidence = prices?.get(assetId);
  const options = requestOptions(budget);
  if (!asset || !share || asset.decimals !== config.tvlRead?.decimals ||
      !evidence || observedUsdPrice(evidence) == null || !options) return;
  const earn = config.contract;
  const calls = [
    [earn, "0xb249b35d"], // USDF()
    [earn, "0x1d30e266"], // asUSDF()
    [earn, PAUSED_SELECTOR],
    [asset.address, encodeBalanceOfCallData(earn)],
    [earn, "0xe7c2a608"], // getUnvestedAmount()
  ].map(([to, data]) => ({ method: "eth_call", params: [{ to, data }, toBlockTag(block)] }));
  const batch = await fetchEvmRpcBatchDetailed(config.chain, calls, {
    ...options, chainRpcs, excludeSupplementalRpc: true,
  }).catch(() => null);
  if (!batch || batch.errors.length || batch.results.length !== calls.length ||
      batch.results.some((value) => typeof value !== "string" || !/^0x[0-9a-f]{64}$/i.test(value))) return;
  const [underlying, receipt, paused, balance, unvested] = batch.results.map(parseUint256Hex);
  if (underlying !== BigInt(asset.address) || receipt !== BigInt(share.address) || paused !== 0n ||
      balance == null || unvested == null || balance <= unvested) return;
  read.tvl = { config, data: "", evidence, raw: balance - unvested };
}

const BlockQuantity = z.string().regex(/^0x[0-9a-f]+$/i).transform(Number).pipe(z.int().nonnegative());
const ExplorerHead = z.object({
  jsonrpc: z.literal("2.0"), id: z.union([z.number(), z.string()]).optional(), error: z.never().optional(),
  result: z.object({ number: BlockQuantity, timestamp: BlockQuantity.refine((n) => n > 0), hash: z.string().regex(/^0x[0-9a-f]{64}$/i) }),
});

// A future observation is inadmissible in the snapshot reader. Reject it while
// the RPC transport can still try the next endpoint.
function rateHeadWindow(maxAgeMs: number) {
  return { minTimestampSec: Math.floor(Date.now() / 1000) - maxAgeMs / 1000, maxFutureSkewSec: 0 };
}

async function fetchRateHead(chain: string, rpc: ChainRpcConfig | undefined, apiKey: string | null | undefined, budget: RateBudget) {
  const options = requestOptions(budget);
  if (!options) return null;
  if (rpc) {
    const urls = resolveRpcUrls(rpc);
    const endpoints = urls.flatMap((url) => registryRpcEndpoints(rpc).filter((candidate) => candidate.url === url));
    const head = await fetchEvmBlockHeaderAtTag(chain, "latest", {
      ...rateHeadWindow(STALE_THRESHOLD_MS),
      ...options, chainRpcs: new Map([[chain, { ...rpc, endpoints }]]), excludeSupplementalRpc: true,
    }).catch(() => null);
    if (head) return head;
  }
  const chainId = CHAIN_META[chain]?.evmChainId;
  const attempt = requestOptions(budget);
  if (!apiKey || !chainId || !attempt) return null;
  const query = new URLSearchParams({
    chainid: String(chainId), module: "proxy", action: "eth_getBlockByNumber", tag: "latest", boolean: "false", apikey: apiKey,
  });
  const result = await fetchJsonWithRetry<unknown>(`${ETHERSCAN_V2_BASE}?${query}`, { signal: budget.signal }, 0, attempt)
    .catch(() => null);
  if (!result?.response.ok) return null;
  const parsed = ExplorerHead.safeParse(result.body);
  if (!parsed.success) return null;
  const head = parsed.data.result;
  return head.timestamp >= rateHeadWindow(STALE_THRESHOLD_MS).minTimestampSec &&
    head.timestamp <= Math.floor(Date.now() / 1000) ? head : null;
}

// Run-local promises share both the pin and a failed admission across targets.
// Start the lookup inside the existing batch slot, under its own deadline.
function createRateHeadReader<Args extends unknown[]>(
  load: (chain: string, ...args: Args) => ReturnType<typeof fetchRateHead>,
) {
  const heads = new Map<string, ReturnType<typeof fetchRateHead>>();
  return (chain: string, ...args: Args) => {
    const head = heads.get(chain) ?? load(chain, ...args);
    heads.set(chain, head);
    return head;
  };
}

function createOptionalRateHeadReader(signal: AbortSignal, stateReads: number) {
  return createRateHeadReader((chain, urls: string[], deadlineMs: number) => {
    // A stalled header endpoint must leave time for the pinned state calls.
    const shareMs = Math.floor((deadlineMs - Date.now()) / (1 + stateReads));
    return runOptionalRpcEndpointPasses(urls, deadlineMs, (attempt) =>
      fetchEvmBlockHeaderAtTag(chain, "latest", {
        ...rateHeadWindow(SUPPLEMENTAL_SOURCE_STALE_THRESHOLD_MS),
        ...attempt, timeoutMs: Math.min(attempt.timeoutMs, shareMs), extraRpcUrls: urls, signal, maxRetries: 0,
      }),
    );
  });
}

async function readRateBatch(
  reads: RpcWord[],
  rpc: ChainRpcConfig | undefined,
  etherscanApiKey: string | null | undefined,
  budget: RateBudget,
  head: NonNullable<Awaited<ReturnType<typeof fetchRateHead>>>,
): Promise<void> {
  const block = head.number;
  for (const read of reads) read.sourceObservedAt = head.timestamp;
  const chain = reads[0].config.chain;
  const routes = resolveRpcUrls(rpc).map((url) => ({
    endpoint: registryRpcEndpoints(rpc).find((item) => item.url === url),
    single: false,
  }));
  const evmChainId = CHAIN_META[chain]?.evmChainId;
  // A zero rate is a failed read; zero `totalAssets` is an empty vault.
  const unresolved = (read: RpcWord) => read.raw == null || (read.raw === 0n && read.data !== ERC4626_TOTAL_ASSETS_SELECTOR);
  for (const { endpoint, single } of routes) {
    const pending = reads.filter(unresolved);
    const options = requestOptions(budget);
    if (!pending.length || !options) break;
    if (!rpc || !endpoint) continue;
    const chainRpcs = new Map([[chain, { ...rpc, endpoints: [endpoint] }]]);
    if (pending.length > 1 && !single && !endpoint.noBatch) {
      for (const read of pending) read.attempted = true;
      try {
        const batch = await fetchEvmRpcBatchDetailed(chain, pending.map(({ config, data }) => ({
          method: "eth_call", params: [{ to: config.contract, data }, toBlockTag(block)],
        })), { ...options, chainRpcs, excludeSupplementalRpc: true });
        if (batch) {
          for (const [index, read] of pending.entries()) {
            const result = batch.results[index];
            if (isHexBytes(result)) read.raw = parseUint256Hex(result) ?? read.raw;
          }
          if (!requestOptions(budget)) return;
          continue;
        }
        if (!requestOptions(budget)) return;
      } catch {
        if (budget.signal.aborted) return;
      }
      // Prefer the next provider's batch before spending up to ten request
      // timeouts on serial recovery from an unsupported or stalled batch.
      routes.push({ endpoint, single: true });
      continue;
    }
    for (const read of pending) {
      const attempt = requestOptions(budget);
      if (!attempt) break;
      read.attempted = true;
      const raw = await fetchEvmUint256AtBlock(chain, read.config.contract, read.data, block, {
        ...attempt, chainRpcs, excludeSupplementalRpc: true,
      }).catch(() => null);
      if (raw != null) read.raw = raw;
      if (!requestOptions(budget)) return;
    }
  }

  for (const read of reads.filter(unresolved)) {
    const options = requestOptions(budget);
    if (!options) break;
    const rpcStatus = !routes.length ? "no-rpc" : read.raw === 0n ? "rpc-zero-rate" : "rpc-empty";
    if (typeof evmChainId !== "number" || !etherscanApiKey) {
      read.failure = `${rpcStatus}|etherscan-unavailable`;
      continue;
    }
    read.attempted = true;
    read.explorerAttempted = true;
    const raw = await fetchEtherscanUint256AtBlock(evmChainId, read.config.contract, read.data, block, {
      signal: budget.signal, timeoutMs: options.timeoutMs, apiKey: etherscanApiKey,
    }).catch(() => null);
    if (raw != null && !unresolved({ ...read, raw })) read.raw = raw;
    else if (requestOptions(budget)) read.failure = `${rpcStatus}|${raw === 0n ? "etherscan-zero-rate" : "etherscan-empty"}`;
    if (!requestOptions(budget)) break;
  }
}

export async function fetchOnChainRates(
  signal?: AbortSignal,
  chainRpcs?: Map<string, ChainRpcConfig>,
  etherscanApiKey?: string | null,
  options: { deadlineMs?: number; prices?: YieldPriceMap } = {},
): Promise<OnChainRateResult> {
  signal?.throwIfAborted();
  if (!chainRpcs) {
    logWorkerEvent({
      scope: "lib",
      job: "sync-yield-data",
      level: "warn",
      event: "onchain-rate-rpcs-missing",
      message: "No chain RPCs configured; skipping all on-chain rate fetches",
    });
    const attemptedCount = ON_CHAIN_RATE_CONFIGS.length;
    return {
      rates: new Map(),
      failureBreakdown: { "no-chain-rpcs": attemptedCount },
      attemptedCount,
      allDeterministicFailed: attemptedCount > 0,
    };
  }

  const now = Date.now();
  const deadlineMs = Math.min(now + ON_CHAIN_RATE_BUDGET_MS, options.deadlineMs ?? Infinity);
  const stage = createOptionalSourceBudget("Tier 1 RPC", Number.isFinite(deadlineMs) ? Math.max(0, deadlineMs - now) : 0, signal);
  const budget = { signal: stage.signal, deadlineMs };
  const byChain = new Map<string, RateRead[]>();
  const reads: RateRead[] = [];
  let tvlBindingUnavailableCount = 0;
  try {
    for (const config of ON_CHAIN_RATE_CONFIGS) {
      const read: RateRead = { config, data: "" };
      reads.push(read);
      try {
        read.data = config.selector + encodeUint256(BigInt(config.inputAmount));
      } catch {
        read.failure = "rejected";
        continue;
      }
      const group = byChain.get(config.chain) ?? [];
      group.push(read);
      byChain.set(config.chain, group);
    }
    const batches = [...byChain.values()].flatMap((group) => chunkArray(group, ON_CHAIN_BATCH_SIZE));
    // Required rates take priority over optional TVL. Each slot handles its
    // endpoint failover and explorer reads serially under the same deadline.
    // Cache the in-flight promise as well as the result across chunks and TVL reads.
    const readHead = createRateHeadReader((chain) => fetchRateHead(chain, getChainRpc(chainRpcs, chain), etherscanApiKey, budget));
    const runBatches = (groups: RpcWord[][]) =>
      mapWithConcurrency(groups, ON_CHAIN_RATE_MAX_CONCURRENCY, async (batch) => {
        const options = requestOptions(budget);
        if (!batch.length || !options) return;
        const chain = batch[0].config.chain;
        const rpc = getChainRpc(chainRpcs, chain);
        for (const read of batch) read.attempted = true;
        const header = await readHead(chain);
        if (!header) {
          for (const read of batch) read.failure = requestOptions(budget) ? "block-header-unavailable" : "deadline-exceeded";
          return;
        }
        await readRateBatch(batch, rpc, etherscanApiKey, budget, header);
      }, { signal });
    await runBatches(batches);
    for (const read of reads) {
      if (read.raw && read.config.tvlRead?.kind === "astherus-net-usdf") {
        const head = await readHead(read.config.chain);
        if (head) await readAstherusNetBacking(read, head.number, chainRpcs, options.prices, budget);
        signal?.throwIfAborted();
      }
    }
    await runBatches(batches.map((batch) => batch.flatMap((read) => {
      if (!read.raw || read.config.tvlRead?.kind !== "erc4626-total-assets") return [];
      const binding = vaultAssetEvidence(read.config, options.prices);
      if (binding.status === "unbound") {
        tvlBindingUnavailableCount++;
        return [];
      }
      if (binding.status !== "ok") return [];
      read.tvl = { config: read.config, data: ERC4626_TOTAL_ASSETS_SELECTOR, evidence: binding.evidence };
      return [read.tvl];
    })));
  } finally {
    stage.cleanup();
  }

  const rates = new Map<string, OnChainRateValue>();
  const failureCounts: Record<string, number> = {};
  let explorerAttemptedCount = 0;
  let explorerResolvedCount = 0;
  let attemptedCount = 0;
  let tvlDeadlineCount = 0;
  for (const read of reads) {
    if (read.attempted || read.failure) attemptedCount++;
    if (read.explorerAttempted) explorerAttemptedCount++;
    if (!read.raw || read.sourceObservedAt == null) {
      const reason = read.failure ?? (read.attempted ? "deadline-exceeded" : "skipped-due-to-deadline");
      failureCounts[reason] = (failureCounts[reason] ?? 0) + 1;
      continue;
    }
    if (read.explorerAttempted) explorerResolvedCount++;
    const { config, tvl } = read;
    if (tvl && !tvl.failure && tvl.raw == null) tvlDeadlineCount++;
    rates.set(config.stablecoinId, {
      sourceObservedAt: read.sourceObservedAt,
      rate: Number(read.raw) / 10 ** config.decimals,
      sourceTvlUsd: tvl?.raw === 0n ? 0
        : tvl?.raw && config.tvlRead ? yieldTokenTvlUsd(tvl.raw, config.tvlRead.decimals, tvl.evidence) : null,
    });
  }
  if (tvlDeadlineCount) failureCounts["tvl-deadline-exceeded"] = tvlDeadlineCount;
  const totalFailures = Object.values(failureCounts).reduce((s, n) => s + n, 0);
  // Unbound TVL is a configuration diagnostic, independent of RPC health.
  if (tvlBindingUnavailableCount) failureCounts["tvl-binding-unavailable"] = tvlBindingUnavailableCount;
  if (totalFailures > 0) {
    const breakdown = Object.entries(failureCounts).map(([k, v]) => `${k}=${v}`).join(", ");
    logWorkerEvent({
      scope: "lib",
      job: "sync-yield-data",
      level: "warn",
      event: "onchain-rate-fetches-partial",
      message: "On-chain rate fetches partially failed",
      metadata: {
        resolvedRateCount: rates.size,
        configuredRateCount: ON_CHAIN_RATE_CONFIGS.length,
        failureBreakdown: breakdown,
        failureCounts,
      },
    });
  }

  return {
    rates,
    failureBreakdown: totalFailures > 0 || tvlBindingUnavailableCount > 0 ? failureCounts : null,
    attemptedCount,
    allDeterministicFailed: reads.length > 0 && rates.size === 0,
    explorerAttemptedCount,
    explorerResolvedCount,
  };
}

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
  stablecoinId: string;
  symbol: string;
  chain: string;
  assetAddress: string;
  assetDecimals?: number;
  usdPriceEvidence?: YieldPriceEvidence;
}

function buildAaveTargetLabel(target: AaveV3RateTarget): string {
  return `${target.chain}:${target.symbol}:${target.assetAddress.toLowerCase()}`;
}

export interface AaveV3SupplyRateRow {
  venue?: PinnedReserveVenue;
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
  const aaveBatchSize = options?.maxConcurrency ?? AAVE_V3_RPC_MAX_CONCURRENCY;

  try {
    for (let i = 0; i < targets.length; i += aaveBatchSize) {
      if (budget.budgetController.signal.aborted) {
        telemetry.budgetExhausted = true;
        break;
      }
      const batch = targets.slice(i, i + aaveBatchSize);
      // A batch probes its targets concurrently, so the batch — not one target —
      // is what consumes family wall-clock: it gets an equal share of what is
      // left, and each probe's endpoints split that share so a stalled URL fails
      // over instead of eating the batch.
      const batchDeadlineMs = Date.now() + computeOptionalRpcTargetBudgetMs(
        budget.deadlineMs - Date.now(),
        Math.ceil((targets.length - i) / aaveBatchSize),
      );
      await Promise.all(
        batch.map(async (target, batchIndex) => {
          const targetLabel = buildAaveTargetLabel(target);
          if (budget.budgetController.signal.aborted) {
            telemetry.budgetExhausted = true;
            return;
          }
          const { venue } = target;
          const poolAddress = venue?.poolAddress ?? AAVE_V3_POOL_ADDRESSES[target.chain];
          if (!poolAddress) {
            recordOptionalRpcMiss(telemetry, target.chain, targetLabel, "unsupported-pool-chain");
            accountedTargets.add(targetLabel);
            return;
          }

          const rpc = getChainRpc(chainRpcs, target.chain);
          const rpcUrls = venue ? [venue.rpcUrl] : buildOptionalRpcUrls(rpc, i + batchIndex);
          if (rpcUrls.length === 0) {
            recordOptionalRpcMiss(telemetry, target.chain, targetLabel, "no-rpc-config");
            accountedTargets.add(targetLabel);
            return;
          }

          const callData =
            AAVE_GET_RESERVE_DATA_SELECTOR +
            encodeAddress(target.assetAddress);

          try {
            telemetry.attemptedCount += 1;
            const pin = venue ? await readPinnedReserve(target, venue, callData, budget.signal, batchDeadlineMs) : null;
            const head = venue ? pin : await readHead(target.chain, rpcUrls, batchDeadlineMs);
            if (!head) {
              recordOptionalRpcMiss(telemetry, target.chain, targetLabel,
                venue ? "pinned-reserve-unavailable" : "block-header-unavailable");
              accountedTargets.add(targetLabel);
              return;
            }
            const hex = pin ? pin.hex : await runOptionalRpcEndpointPasses<`0x${string}`>(
              rpcUrls,
              batchDeadlineMs,
              (attempt) =>
                fetchEvmCallHexAtBlock(target.chain, poolAddress, callData, head.number, {
                  observedHeadBlock: head.number,
                  extraRpcUrls: rpcUrls,
                  signal: budget.signal,
                  maxRetries: 0,
                  timeoutMs: attempt.timeoutMs,
                  deadlineMs: attempt.deadlineMs,
                }),
            );

            if (!hex || hex.length < 2) {
              recordOptionalRpcMiss(telemetry, target.chain, targetLabel, "reserve-data-unavailable");
              accountedTargets.add(targetLabel);
              return;
            }

            const stripped = hex.slice(2);
            if (stripped.length < 9 * 64 || stripped.length % 64 !== 0 || !/^[0-9a-fA-F]+$/.test(stripped)) {
              recordOptionalRpcMiss(telemetry, target.chain, targetLabel, "reserve-data-short");
              accountedTargets.add(targetLabel);
              return;
            }
            const config = BigInt(hex.slice(0, 66));
            // ReserveConfigurationMap bits 56, 57 and 60 are active, frozen and paused.
            const acceptsDeposits = ((config >> 56n) & 0x13n) === 1n;
            const offset = AAVE_RESERVE_DATA_CURRENT_LIQUIDITY_RATE_WORD * 64;
            const currentLiquidityRate = BigInt("0x" + stripped.slice(offset, offset + 64));
            const apy = rayToApy(currentLiquidityRate);
            // A verified ineligible reserve resolves the probe, allowing stale offers to leave the family cache.
            if (!acceptsDeposits || currentLiquidityRate === 0n || (pin && apy < MIN_LENDING_POOL_APY)) {
              resolvedTargets.add(targetLabel);
              telemetry.resolvedTargetCount = resolvedTargets.size;
              accountedTargets.add(targetLabel);
              return;
            }
            if (!Number.isFinite(apy) || apy <= 0) {
              recordOptionalRpcMiss(telemetry, target.chain, targetLabel, "non-positive-apy");
              accountedTargets.add(targetLabel);
              return;
            }

            const aTokenAddress = readAbiAddress(stripped, AAVE_RESERVE_DATA_ATOKEN_ADDRESS_WORD);
            if (!aTokenAddress) {
              recordOptionalRpcMiss(telemetry, target.chain, targetLabel, "atoken-address-unavailable");
              accountedTargets.add(targetLabel);
              return;
            }
            const aTokenSupplyRaw = pin ? pin.supply : await runOptionalRpcEndpointPasses<bigint>(
              rpcUrls,
              batchDeadlineMs,
              (attempt) =>
                fetchEvmUint256AtBlock(
                  target.chain,
                  aTokenAddress,
                  TOTAL_SUPPLY_SELECTOR,
                  head.number,
                  {
                    observedHeadBlock: head.number,
                    extraRpcUrls: rpcUrls,
                    signal: budget.signal,
                    maxRetries: 0,
                    timeoutMs: attempt.timeoutMs,
                    deadlineMs: attempt.deadlineMs,
                  },
                ),
            );
            if (aTokenSupplyRaw == null || aTokenSupplyRaw === 0n) {
              recordOptionalRpcMiss(
                telemetry,
                target.chain,
                targetLabel,
                aTokenSupplyRaw === 0n ? "zero-tvl" : "tvl-unavailable",
              );
              accountedTargets.add(targetLabel);
              return;
            }
            const decimals = target.assetDecimals ?? deploymentFor(target.stablecoinId, target.chain)?.decimals;
            const underlyingQuantity = decimals == null ? null : finiteDecimalNumberFromBigInt(aTokenSupplyRaw, decimals);
            if (underlyingQuantity == null || underlyingQuantity <= 0) {
              recordOptionalRpcMiss(telemetry, target.chain, targetLabel, "invalid-tvl");
              accountedTargets.add(targetLabel);
              return;
            }
            const price = observedUsdPrice(target.usdPriceEvidence);
            if (price == null) {
              recordOptionalRpcMiss(telemetry, target.chain, targetLabel, "usd-price-unavailable");
              accountedTargets.add(targetLabel);
              return;
            }
            const sourceTvlUsd = underlyingQuantity * price;
            if (!Number.isFinite(sourceTvlUsd) || sourceTvlUsd <= 0) {
              recordOptionalRpcMiss(telemetry, target.chain, targetLabel, "invalid-usd-tvl");
              accountedTargets.add(targetLabel);
              return;
            }

            results.push({
              stablecoinId: target.stablecoinId,
              symbol: target.symbol,
              chain: target.chain,
              assetAddress: target.assetAddress,
              ...(venue ? { venue } : {}),
              sourceObservedAt: head.timestamp,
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
              return;
            }
            logWorkerEvent({
              scope: "lib",
              job: "sync-yield-data",
              level: "warn",
              event: "aave-v3-reserve-fetch-failed",
              message: "Failed to fetch Aave V3 reserve data",
              source: venue?.venueProtocol ?? "aave-v3",
              metadata: { chain: target.chain, symbol: target.symbol },
              error: toErrorMessage(err),
            });
            recordOptionalRpcMiss(telemetry, target.chain, targetLabel, "rpc-exception");
            accountedTargets.add(targetLabel);
          }
        }),
      );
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
