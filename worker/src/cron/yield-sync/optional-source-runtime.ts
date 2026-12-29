import { STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { isFixedDecimalDeployment } from "@shared/lib/deployment-amounts";
import { isObservedPrice } from "@shared/lib/pricing-source-policy";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import type { StablecoinData } from "@shared/types/supply";
import { finiteDecimalNumberFromBigInt } from "../../lib/bigint";
import { SUPPLY_RPC_DEFAULTS } from "@shared/lib/chain-rpc-registry";
import { registryRpcEndpoints, type ChainRpcConfig, type RpcEndpoint } from "../../lib/chain-registry";
import { USER_AGENT } from "../../lib/constants";
import { fetchEvmBlockHeaderAtTag, type EvmBlockHeader } from "../../lib/evm-rpc";
import { fetchJsonWithRetry } from "../../lib/fetch-retry";
import { hasPublishableCurrentPrice } from "../../lib/price-publication-state";
import { validateCompositePricingSourceFreshness } from "../../lib/pricing-source-freshness";
import { loadStablecoinsCache, type LoadStablecoinsCacheOptions } from "../../lib/stablecoins-cache";
import { logWorkerEvent, logWorkerEventArgs } from "../../lib/structured-log";
import { SUPPLEMENTAL_SOURCE_STALE_THRESHOLD_MS } from "../../lib/yield-ranking-helpers";
import type { ResolvedYield, ResolvedYieldCandidate } from "./types";

export { numberValue as getFiniteNumber } from "@shared/lib/type-guards";

type YieldRpcOrder = { order?: "fallback-first" | "primary-first" | "rotate"; seed?: number };

/** Dwellir needs its own transport. Keep Stable's state-only supply routes out of archive and log inventories. */
export function resolveYieldRpcEndpoints(rpc: ChainRpcConfig | undefined, options: YieldRpcOrder = {}): RpcEndpoint[] {
  if (!rpc) return [];
  const endpoints = registryRpcEndpoints(rpc).filter((endpoint) => endpoint.operator !== "dwellir" && endpoint.url);
  if (rpc.chainId === "stable" && endpoints.length === 0) {
    const { rpcUrl, fallbackRpcUrl } = SUPPLY_RPC_DEFAULTS.stable;
    for (const url of [rpcUrl, fallbackRpcUrl]) {
      // Numeric head pins require a numbered state read. Public retention is unverified.
      endpoints.push({ url, operator: "public", keyed: false, position: "registry", stateHistory: "unknown", logsHistory: "none" });
    }
  }
  const { order = "fallback-first", seed = 0 } = options;
  if (endpoints.length > 1 && (order === "fallback-first" || (order === "rotate" && seed % 2 === 0))) {
    [endpoints[0], endpoints[1]] = [endpoints[1]!, endpoints[0]!];
  }
  return endpoints.filter((endpoint, i) => endpoints.findIndex((other) => other.url === endpoint.url) === i);
}

export function resolveRpcUrls(rpc: ChainRpcConfig | undefined, options?: YieldRpcOrder): string[] {
  return resolveYieldRpcEndpoints(rpc, options).map((endpoint) => endpoint.url);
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

export const OPTIONAL_PROTOCOL_RPC_BUDGET_MS = 30_000;
export const OPTIONAL_PROTOCOL_RPC_REQUEST_TIMEOUT_MS = 10_000;
const OPTIONAL_PROTOCOL_RPC_MAX_RETRIES = 2;
const OPTIONAL_RPC_MIN_TARGET_BUDGET_MS = 2_000;
const OPTIONAL_RPC_MIN_ENDPOINT_ATTEMPT_MS = 500;
export const OPTIONAL_RPC_MISSING_TARGET_EXAMPLE_LIMIT = 20;

export interface OptionalRpcFamilyTelemetry {
  targetCount: number;
  attemptedCount: number;
  resolvedTargetCount: number;
  emittedCount: number;
  missingTargetCount: number;
  /** Active reserves that entered Pass-2 TVL valuation (tracked separately from inactive zero-rate probes). */
  activeTargetCount?: number;
  /** Active reserves whose Pass-2 TVL or USD valuation failed. */
  activeMissingTargetCount?: number;
  /** Chains that suffered a whole-chain Pass-1 or wholesale Pass-2 failure. */
  failedChains?: string[];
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

export function buildOptionalRpcTargetLabel(chain: string, symbol: string): string {
  return `${chain}:${symbol}`;
}

export function recordOptionalRpcMiss(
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

export function buildOptionalRpcUrls(rpc: ChainRpcConfig | undefined, rotationSeed = 0): string[] {
  return resolveRpcUrls(rpc, { order: "rotate", seed: rotationSeed });
}

/**
 * B-lane pacing: a target may consume at most its fair share of what is left of
 * the family budget, so a single stalled target cannot starve the remaining
 * inventory. The Aave lane shares by batch, because a batch of concurrent
 * probes is the unit that consumes family wall-clock.
 */
export function computeOptionalRpcTargetBudgetMs(remainingBudgetMs: number, remainingTargets: number): number {
  const shareMs = Math.floor(Math.max(0, remainingBudgetMs) / Math.max(1, remainingTargets));
  return Math.max(OPTIONAL_RPC_MIN_TARGET_BUDGET_MS, shareMs);
}

/**
 * Endpoint failover runs ahead of transport retries: every pass attempts each
 * endpoint of the target once (`maxRetries: 0` inside the transport, so one
 * stalled URL cannot spend the pass on same-endpoint retries), and a further
 * pass starts only while the target's remaining share still fits a whole
 * endpoint attempt.
 */
export async function runOptionalRpcEndpointPasses<T>(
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

export function logOptionalRpcTelemetry(family: string, telemetry: OptionalRpcFamilyTelemetry): void {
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

export function finalizeOptionalRpcTelemetry<T extends { chain: string; symbol: string }>(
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

export type YieldPriceEvidence = Pick<StablecoinData, "price" | "priceSource" | "priceObservedAt" | "priceUpdatedAt" | "priceObservedAtMode"> & {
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

export function observedUsdPrice(price?: YieldPriceEvidence): number | null {
  const observedAt = price?.priceObservedAt ?? price?.priceUpdatedAt;
  const nowSec = Math.floor(Date.now() / 1000);
  if (!price || !hasPublishableCurrentPrice(price) || !isObservedPrice(price) ||
      typeof price.price !== "number" || !Number.isFinite(price.price) || price.price <= 0 ||
      !Number.isSafeInteger(observedAt) || observedAt! <= 0 || observedAt! > nowSec) return null;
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

export function deploymentFor(id: string, chain: string) {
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

// A future observation is inadmissible in the snapshot reader. Reject it while
// the RPC transport can still try the next endpoint.
export function rateHeadWindow(maxAgeMs: number) {
  return { minTimestampSec: Math.floor(Date.now() / 1000) - maxAgeMs / 1000, maxFutureSkewSec: 0 };
}

export function createRateHeadReader<Args extends unknown[], THead = EvmBlockHeader | null>(
  load: (chain: string, ...args: Args) => Promise<THead>,
) {
  const heads = new Map<string, Promise<THead>>();
  return (chain: string, ...args: Args) => {
    const head = heads.get(chain) ?? load(chain, ...args);
    heads.set(chain, head);
    return head;
  };
}

export function createOptionalRateHeadReader(signal: AbortSignal, stateReads: number) {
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

export interface SupplementalRateLimitBackoff {
  backoffSec: number;
  source: "retry-after" | "x-ratelimit-weekly-reset" | "x-ratelimit-reset" | "default";
}

/**
 * B1: supplemental fetchers report whether an HTTP/parse failure or a partial
 * pagination ended the run early, so the writer can retain the previous family
 * snapshot instead of publishing a fresh, incomplete one.
 */
export interface SupplementalFamilyFetchResult {
  candidates: ResolvedYieldCandidate[];
  degraded: boolean;
  /** Machine-readable cause when degraded (R4). */
  degradedReason?: string;
  /** A 429's retry window, persisted by the supplemental producer. */
  rateLimited?: SupplementalRateLimitBackoff;
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function buildSupplementalCandidate(
  identity: Omit<ResolvedYieldCandidate, "yield">,
  currentApy: number,
  sourcePool: string,
  sourceTvlUsd: number,
  sourceKey: string,
  yieldSource: string,
  yieldType: NonNullable<ResolvedYield["yieldType"]>,
  sourceFetchedAt: number,
  sourceObservedAt: number | null = null,
  // A total-only provider APY carries no base/reward split: pass `null` so the
  // decomposition stays unknown instead of claiming a zero reward share.
  apyBase: number | null = currentApy,
): ResolvedYieldCandidate {
  return {
    ...identity,
    yield: {
      currentApy,
      apyBase,
      apyReward: null,
      sourcePool,
      sourceTvlUsd,
      dataSource: "protocol-api",
      exchangeRate: null,
      sourceKey,
      yieldSource,
      yieldType,
      sourceObservedAt,
      sourceFetchedAt,
      comparisonAnchorObservedAt: null,
    },
  };
}
