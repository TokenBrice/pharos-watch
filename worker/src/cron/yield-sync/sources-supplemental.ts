import { logCronEvent } from "../../lib/cron-logger";
import {
  isFixedDecimalDeployment,
} from "@shared/lib/deployment-amounts";
import {
  WORKER_ACTIVE_STABLECOINS,
  WORKER_TRACKED_META_BY_ID,
} from "@shared/lib/stablecoins/worker-runtime-registry";
import {
  PYS_APY_SANITY_MAX,
} from "@shared/lib/yield-scoring";
import type {
  ChainRpcConfig,
} from "../../lib/chain-registry";
import {
  mapWithConcurrency,
} from "../../lib/concurrency";
import {
  getCaches,
  setCache,
} from "../../lib/db-cache";
import {
  logWorkerEvent,
} from "../../lib/structured-log";
import { persistMorphoRateLimitBackoff } from "../../lib/morpho-rate-limit";
import {
  normalizeTokenAddress,
} from "../../lib/dex-liquidity-token-resolution";
import {
  COMPOUND_V3_COMETS,
  HYPERLEND_POOL,
  MORPHO_V2_VAULTS,
  SOMNIALEND_RESERVE,
  SPARKLEND_POOL,
  activeSupplementalFamilies,
  SUPPLEMENTAL_SOURCE_FAMILY_KEYS,
  SUPPLEMENTAL_SOURCE_FAMILY_REGISTRY,
  getSupplementalFamilyStaleThresholdSec,
  type SupplementalSourceFamilyKey,
  type SupplementalFamiliesWithRunner,
  resolveYieldSourceKeyRoute,
} from "../../lib/yield-config/family-registry";
import {
  createOptionalRpcFamilyTelemetry,
  loadYieldPriceEvidence,
  type OptionalRpcFamilyTelemetry,
  OPTIONAL_RPC_MISSING_TARGET_EXAMPLE_LIMIT,
  runOptionalSourceFamily,
  type SupplementalFamilyFetchResult,
} from "./optional-source-runtime";
import type { AaveV3RateTarget } from "./sources-aave-v3";
import { fetchAaveV3SupplyRates } from "./sources-aave-v3";
import { fetchCompoundV3SupplyRates } from "./sources-compound-v3";
import { fetchMorphoVaultSources } from "./sources-morpho-vaults";
import { fetchPendleMarketSources } from "./sources-pendle";
import { fetchBeefySources, fetchYearnKongSources } from "./sources-yearn-beefy";
import { fetchRoycoDawnSources } from "./sources-optional-royco";
import type {
  ResolvedYieldCandidate,
} from "./types";
import {
  SUPPLEMENTAL_FAMILY_RATE_LIMIT_BACKOFF_REASONS,
  buildYieldSupplementalFamilyBackoff,
  getYieldSupplementalFamilyBackoffCacheKey,
  getYieldSupplementalFamilyCacheKey,
  parseYieldSupplementalFamilyBackoff,
  parseYieldSupplementalSourcesCache,
  type RateLimitedSupplementalFamilyKey,
  type YieldSupplementalFamilyBackoff,
} from "./cache";

const AAVE_SUPPORTED_CHAINS = new Set(["ethereum", "arbitrum", "base"]);
const AAVE_ORDINARY_MISS_RATIO_LIMIT = 0.5;



interface SupplementalSourceFamilyContext {
  db?: D1Database;
  startSec: number;
  signal?: AbortSignal;
  chainRpcs?: Map<string, ChainRpcConfig>;
  families?: readonly SupplementalSourceFamilyKey[];
  pendleApiKey?: string | null;
}

export interface SupplementalSourceFamilyResult {
  key: SupplementalSourceFamilyKey;
  candidates: ResolvedYieldCandidate[];
  sourceFamilyCount: number;
  inventoryCount?: number;
  status: "ok" | "failed";
  /**
   * B1: the fetch ended early (HTTP/parse failure or partial pagination), so the
   * previous family snapshot is retained instead of being replaced by an
   * incomplete one.
   */
  degraded: boolean;
  /**
   * PENDLE-RL / MORPHO-RL: neutral skip - the family kept its retained snapshot
   * without a fetch (per-family cadence not elapsed, or an active 429 backoff
   * refused the call). The writer leaves the family cache row untouched and the
   * run stays non-degraded while the retained row is inside its staleness budget.
   */
  skipReason?: "pendle-cadence-not-due" | typeof SUPPLEMENTAL_FAMILY_RATE_LIMIT_BACKOFF_REASONS[RateLimitedSupplementalFamilyKey];
  /** R4: machine-readable cause carried into the run-outcome row when degraded. */
  degradedReason?: string;
  backoff?: YieldSupplementalFamilyBackoff | null;
  telemetry?: OptionalRpcFamilyTelemetry;
  provider?: unknown;
}

type SupplementalSourceFamilyStatus = SupplementalSourceFamilyResult["status"];

export interface SupplementalDedupeDiscardedValue {
  sourceKey: string;
  discardedApy: number;
  discardedObservedAt: number | null;
  keptApy: number;
  keptObservedAt: number | null;
}

type SourceFamilyCountRecord = Record<SupplementalSourceFamilyKey, number>;
/** Counts for the families this invocation actually ran; un-run siblings stay absent. */
type MeasuredSourceFamilyCountRecord = Partial<SourceFamilyCountRecord>;
type SourceFamilyExampleRecord = Record<SupplementalSourceFamilyKey, string[]>;

export interface SupplementalDropBucket {
  total: number;
  bySourceFamily: SourceFamilyCountRecord;
  exampleSourceKeysBySourceFamily: SourceFamilyExampleRecord;
}

export interface SupplementalSourceAccounting {
  familyExecution: {
    familyCount: number;
    concurrencyLimit: number;
  };
  malformedSourceDrops: SupplementalDropBucket;
  apyEnvelopeDrops: SupplementalDropBucket;
}

export interface SupplementalSourceFamilySummary {
  status: SupplementalSourceFamilyStatus;
  rawCandidateCount: number;
  candidateCount: number;
  inventoryCount?: number;
  malformedDropCount: number;
  /** B1: true when this family's fetch ended early and its snapshot was retained. */
  degraded: boolean;
  /**
   * B27: values collapsed by the intra-family dedupe, newest `sourceObservedAt`
   * wins with `sourceTvlUsd` as the tie-break. Bounded example list.
   */
  dedupeDiscardedValues?: SupplementalDedupeDiscardedValue[];
  optionalRpc?: {
    targetCount: number;
    attemptedCount: number;
    resolvedTargetCount: number;
    emittedCount: number;
    missingTargetCount: number;
    budgetExhausted: boolean;
    missingByChain: Record<string, number>;
    missingReasonCounts: Record<string, number>;
    missingTargetExamples: string[];
    missingTargetExamplesTruncated: boolean;
  };
  provider?: unknown;
}

type SupplementalSourceFamilySummaryRecord = Partial<
  Record<SupplementalSourceFamilyKey, SupplementalSourceFamilySummary>
>;

const SUPPLEMENTAL_SOURCE_KEY_EXAMPLE_LIMIT = 5;
export const SUPPLEMENTAL_SOURCE_FAMILY_CONCURRENCY = 1;



export function getSupplementalCandidateFamily(
  sourceKey: string | null | undefined,
): SupplementalSourceFamilyKey | null {
  return resolveYieldSourceKeyRoute(sourceKey)?.family ?? null;
}

function buildSourceFamilyCountRecord(): SourceFamilyCountRecord {
  const counts = {} as SourceFamilyCountRecord;
  for (const family of SUPPLEMENTAL_SOURCE_FAMILY_KEYS) counts[family] = 0;
  return counts;
}

function buildSourceFamilyExampleRecord(): SourceFamilyExampleRecord {
  const examples = {} as SourceFamilyExampleRecord;
  for (const family of SUPPLEMENTAL_SOURCE_FAMILY_KEYS) examples[family] = [];
  return examples;
}

function buildDropBucket(): SupplementalDropBucket {
  return {
    total: 0,
    bySourceFamily: buildSourceFamilyCountRecord(),
    exampleSourceKeysBySourceFamily: buildSourceFamilyExampleRecord(),
  };
}

function getSupplementalCandidateSourceKey(candidate: ResolvedYieldCandidate): string {
  const maybeYield = (candidate as { yield?: { sourceKey?: unknown } }).yield;
  return typeof maybeYield?.sourceKey === "string" && maybeYield.sourceKey.trim()
    ? maybeYield.sourceKey.trim()
    : "(missing-source-key)";
}

async function runOptionalSupplementalFamily<T>(
  label: string,
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
  fallback: T,
): Promise<{ value: T; status: SupplementalSourceFamilyStatus }> {
  return runOptionalSourceFamily<{ value: T; status: SupplementalSourceFamilyStatus }>(
    label,
    signal,
    async () => ({ value: await fn(), status: "ok" }),
    { value: fallback, status: "failed" as const },
  );
}

function isStructurallyValidSupplementalCandidate(candidate: ResolvedYieldCandidate): boolean {
  const maybeCandidate = candidate as {
    symbol?: unknown;
    yield?: {
      currentApy?: unknown;
      sourceKey?: unknown;
      dataSource?: unknown;
    };
  };

  return (
    typeof maybeCandidate.symbol === "string" &&
    maybeCandidate.symbol.trim().length > 0 &&
    typeof maybeCandidate.yield?.sourceKey === "string" &&
    maybeCandidate.yield.sourceKey.trim().length > 0 &&
    typeof maybeCandidate.yield.currentApy === "number" &&
    Number.isFinite(maybeCandidate.yield.currentApy) &&
    typeof maybeCandidate.yield.dataSource === "string"
  );
}

function recordDropExample(
  bucket: SupplementalDropBucket,
  familyKey: SupplementalSourceFamilyKey,
  sourceKey: string,
): void {
  bucket.total += 1;
  bucket.bySourceFamily[familyKey] += 1;

  const examples = bucket.exampleSourceKeysBySourceFamily[familyKey];
  if (examples.length < SUPPLEMENTAL_SOURCE_KEY_EXAMPLE_LIMIT && !examples.includes(sourceKey)) {
    examples.push(sourceKey);
  }
}

function filterMalformedSupplementalCandidates(
  result: SupplementalSourceFamilyResult,
  malformedSourceDrops: SupplementalDropBucket,
  apyEnvelopeDrops: SupplementalDropBucket,
): SupplementalSourceFamilyResult {
  const candidates: ResolvedYieldCandidate[] = [];
  for (const candidate of result.candidates) {
    if (!isStructurallyValidSupplementalCandidate(candidate)) {
      recordDropExample(
        malformedSourceDrops,
        result.key,
        getSupplementalCandidateSourceKey(candidate),
      );
      continue;
    }
    if (candidate.yield.currentApy > PYS_APY_SANITY_MAX) {
      recordDropExample(
        apyEnvelopeDrops,
        result.key,
        getSupplementalCandidateSourceKey(candidate),
      );
      continue;
    }
    candidates.push(candidate);
  }

  return { ...result, candidates };
}

function buildOptionalRpcSummary(telemetry: OptionalRpcFamilyTelemetry): SupplementalSourceFamilySummary["optionalRpc"] {
  return {
    targetCount: telemetry.targetCount,
    attemptedCount: telemetry.attemptedCount,
    resolvedTargetCount: telemetry.resolvedTargetCount,
    emittedCount: telemetry.emittedCount,
    missingTargetCount: telemetry.missingTargetCount,
    budgetExhausted: telemetry.budgetExhausted,
    missingByChain: telemetry.missingByChain,
    missingReasonCounts: telemetry.missingReasonCounts,
    missingTargetExamples: telemetry.missingTargets.slice(0, OPTIONAL_RPC_MISSING_TARGET_EXAMPLE_LIMIT),
    missingTargetExamplesTruncated:
      telemetry.missingTargetsTruncated
      || telemetry.missingTargets.length > OPTIONAL_RPC_MISSING_TARGET_EXAMPLE_LIMIT,
  };
}

/**
 * Compound probes a fixed, small inventory. Any missing target makes that
 * family incomplete, so the writer retains its prior snapshot.
 */
function rpcFamilyFetchEndedDegraded(
  status: SupplementalSourceFamilyStatus,
  telemetry: OptionalRpcFamilyTelemetry | undefined,
): boolean {
  return status === "failed"
    || (telemetry != null && telemetry.targetCount > 0 && telemetry.missingTargetCount > 0);
}

/**
 * Aave probes the full active stablecoin inventory across Aave V3, SparkLend, and
 * HyperLend. An isolated per-reserve miss can replace the family cache when a
 * strict majority of BOTH total probes and active Pass-2 reserves resolve and no
 * chain suffered a whole-chain outage; wholesale Pass-2 failure, a whole-chain
 * outage, budget exhaustion, zero resolution, or >=50% misses retains the previous
 * snapshot instead of overwriting the cache with an incomplete/empty set.
 */
function aaveFamilyFetchEndedDegraded(
  status: SupplementalSourceFamilyStatus,
  telemetry: OptionalRpcFamilyTelemetry | undefined,
): boolean {
  if (status === "failed" || !telemetry) return status === "failed";
  if (telemetry.budgetExhausted) return true;
  if ((telemetry.failedChains?.length ?? 0) > 0) return true;
  if (telemetry.targetCount > 0 && telemetry.resolvedTargetCount === 0) return true;
  if (
    (telemetry.activeTargetCount ?? 0) > 0
    && (telemetry.activeMissingTargetCount ?? 0) / telemetry.activeTargetCount! >= AAVE_ORDINARY_MISS_RATIO_LIMIT
  ) {
    return true;
  }
  return telemetry.targetCount > 0
    && telemetry.missingTargetCount / telemetry.targetCount >= AAVE_ORDINARY_MISS_RATIO_LIMIT;
}

function buildSourceFamilySummaries(
  familyResults: SupplementalSourceFamilyResult[],
  malformedSourceDrops: SupplementalDropBucket,
): SupplementalSourceFamilySummaryRecord {
  const summaries: SupplementalSourceFamilySummaryRecord = {};

  for (const result of familyResults) {
    const summary: SupplementalSourceFamilySummary = {
      status: result.status,
      rawCandidateCount: result.sourceFamilyCount,
      candidateCount: result.candidates.length,
      malformedDropCount: malformedSourceDrops.bySourceFamily[result.key],
      degraded: result.degraded,
    };
    if (result.inventoryCount != null) {
      summary.inventoryCount = result.inventoryCount;
    }
    if (result.telemetry) {
      summary.optionalRpc = buildOptionalRpcSummary(result.telemetry);
    }
    if (result.provider) {
      summary.provider = result.provider;
    }
    summaries[result.key] = summary;
  }

  return summaries;
}

function getTrackedContractAddress(stablecoinId: string, chain: string): string | null {
  const meta = WORKER_TRACKED_META_BY_ID.get(stablecoinId);
  const contract = meta?.contracts?.find((entry) => entry.chain === chain && entry.address);
  return contract?.address ?? null;
}

function buildAaveTargets(includeHyperLend: boolean): AaveV3RateTarget[] {
  const targets: AaveV3RateTarget[] = [];
  const seen = new Set<string>();

  for (const meta of WORKER_ACTIVE_STABLECOINS) {
    for (const contract of meta.contracts ?? []) {
      if (!isFixedDecimalDeployment(contract) || !contract.address) continue;
      if (AAVE_SUPPORTED_CHAINS.has(contract.chain)) {
        const aaveKey = `aave:${meta.id}:${contract.chain}`;
        if (!seen.has(aaveKey)) {
          seen.add(aaveKey);
          targets.push({
            stablecoinId: meta.id,
            symbol: meta.symbol,
            chain: contract.chain,
            assetAddress: contract.address,
            assetDecimals: contract.decimals,
          });
        }
      }
      if (contract.chain === SPARKLEND_POOL.chain) {
        const sparkKey = `spark:${meta.id}:${contract.chain}`;
        if (!seen.has(sparkKey)) {
          seen.add(sparkKey);
          targets.push({
            stablecoinId: meta.id,
            symbol: meta.symbol,
            chain: contract.chain,
            assetAddress: contract.address,
            assetDecimals: contract.decimals,
            poolVenue: SPARKLEND_POOL,
          });
        }
      }
      if (includeHyperLend && contract.chain === HYPERLEND_POOL.chain) {
        const hyperKey = `hyperlend:${meta.id}:${contract.chain}`;
        if (!seen.has(hyperKey)) {
          seen.add(hyperKey);
          targets.push({
            stablecoinId: meta.id,
            symbol: meta.symbol,
            chain: contract.chain,
            assetAddress: contract.address,
            assetDecimals: contract.decimals,
            poolVenue: HYPERLEND_POOL,
          });
        }
      }
    }
  }

  return targets;
}

function buildAaveSourceKey(stablecoinId: string, chain: string, assetAddress: string | null): string {
  const normalizedAddress = normalizeTokenAddress(assetAddress ?? "");
  return normalizedAddress
    ? `aave-v3-onchain:${chain}:${normalizedAddress}`
    : `aave-v3-onchain:${chain}:${stablecoinId}`;
}

interface SimpleSupplementalFamily {
  key: SupplementalFamiliesWithRunner<"simple">;
  label: string;
  fetch: (signal?: AbortSignal) => Promise<{
    candidates: ResolvedYieldCandidate[];
    degraded: boolean;
    degradedReason?: string;
  }>;
}

const SIMPLE_SUPPLEMENTAL_FAMILIES: Record<SimpleSupplementalFamily["key"], SimpleSupplementalFamily> = {
  yearnKong: {
    key: "yearnKong",
    label: "Yearn Kong supplemental family",
    fetch: fetchYearnKongSources,
  },
  beefy: {
    key: "beefy",
    label: "Beefy supplemental family",
    fetch: fetchBeefySources,
  },
  roycoDawn: {
    key: "roycoDawn",
    label: "Royco Dawn supplemental family",
    fetch: fetchRoycoDawnSources,
  },
};

/** Anonymous Pendle/Morpho requests share an IP quota; skips never refresh observation timestamps. */
async function runRateLimitedSupplementalFamily(
  context: SupplementalSourceFamilyContext,
  family: RateLimitedSupplementalFamilyKey,
  label: string,
  fetchFamily: (signal?: AbortSignal) => Promise<SupplementalFamilyFetchResult>,
): Promise<SupplementalSourceFamilyResult> {
  const { db, startSec, signal } = context;
  const familyKey = getYieldSupplementalFamilyCacheKey(family);
  const backoffKey = getYieldSupplementalFamilyBackoffCacheKey(family);
  const backoffReason = SUPPLEMENTAL_FAMILY_RATE_LIMIT_BACKOFF_REASONS[family];
  // Failed admission is local to this family. Only a successful empty read bootstraps.
  let rows = new Map<string, { value: string; updatedAt: number }>();
  if (db) {
    try {
      rows = await getCaches(db, [familyKey, backoffKey], signal);
    } catch (error) {
      signal?.throwIfAborted();
      const degradedReason = `${family}-lane-state-read-failed`;
      logWorkerEvent({
        scope: "lib",
        job: "sync-yield-supplemental",
        level: "warn",
        event: degradedReason,
        message: `${label} state read failed, retaining the previous snapshot`,
        error,
      });
      return { key: family, candidates: [], sourceFamilyCount: 0, status: "failed", degraded: true, degradedReason };
    }
  }
  const row = rows.get(familyKey);
  const retained = row ? parseYieldSupplementalSourcesCache(row.value, row.updatedAt, startSec, family) : null;
  let backoff = parseYieldSupplementalFamilyBackoff(family, rows.get(backoffKey)?.value, startSec);
  const fetchCadenceSec = SUPPLEMENTAL_SOURCE_FAMILY_REGISTRY[family].fetchCadenceSec;
  const notDue = fetchCadenceSec != null && retained != null && retained.ageSeconds < fetchCadenceSec;

  if (!backoff && !notDue) {
    const { value, status } = await runOptionalSupplementalFamily<SupplementalFamilyFetchResult>(
      label,
      signal,
      () => fetchFamily(signal),
      { candidates: [], degraded: false },
    );
    if (!value.rateLimited) {
      return {
        key: family,
        candidates: value.candidates,
        sourceFamilyCount: value.candidates.length,
        status,
        degraded: status === "failed" || value.degraded,
        ...(value.degradedReason ? { degradedReason: value.degradedReason } : {}),
      };
    }
    const recordedAtSec = Math.floor(Date.now() / 1000);
    backoff = {
      backoffUntilSec: recordedAtSec + value.rateLimited.backoffSec,
      source: value.rateLimited.source,
      recordedAtSec,
      reason: backoffReason,
    };
    // A failed write must not kill the run: the in-memory window still governs
    // this execution, and the next run re-derives it from a fresh 429.
    if (db) {
      try {
        if (family === "morpho") {
          backoff = await persistMorphoRateLimitBackoff(
            db,
            {
              backoffSec: value.rateLimited.backoffSec,
              source: value.rateLimited.source === "retry-after" ? "retry-after" : "default",
            },
            recordedAtSec,
            "yield-supplemental",
          );
        } else {
          await setCache(db, backoffKey, buildYieldSupplementalFamilyBackoff(family, backoff), signal);
        }
        await logCronEvent(db, {
          job: "sync-yield-supplemental",
          eventType: backoffReason,
          severity: "warning",
          message: `${label} returned HTTP 429; recorded its quota backoff window`,
          metadata: { ...backoff },
        }).catch((error) => {
          logWorkerEvent({
            scope: "lib",
            job: "sync-yield-supplemental",
            level: "warn",
            event: `${family}-backoff-event-failed`,
            message: `${label} backoff was persisted but its cron event could not be recorded`,
            error,
          });
        });
      } catch (error) {
        logWorkerEvent({
          scope: "lib",
          job: "sync-yield-supplemental",
          level: "warn",
          event: `${family}-backoff-write-failed`,
          message: `${label} rate-limit backoff row could not be persisted`,
          error,
        });
      }
    }
  }

  const fresh = retained != null && retained.ageSeconds <= getSupplementalFamilyStaleThresholdSec(family);
  const candidates = fresh ? retained.candidates : [];
  return {
    key: family,
    candidates,
    sourceFamilyCount: candidates.length,
    status: "ok",
    degraded: !fresh,
    backoff: backoff ?? null,
    ...(fresh
      ? {
          skipReason: backoff ? backoffReason : "pendle-cadence-not-due",
        }
      : { degradedReason: backoffReason }),
  };
}

async function runSimpleSupplementalFamily(
  context: SupplementalSourceFamilyContext,
  family: SimpleSupplementalFamily,
): Promise<SupplementalSourceFamilyResult> {
  const { value, status } = await runOptionalSupplementalFamily(
    family.label,
    context.signal,
    () => family.fetch(context.signal),
    { candidates: [], degraded: false },
  );
  return {
    key: family.key,
    candidates: value.candidates,
    sourceFamilyCount: value.candidates.length,
    status,
    degraded: status === "failed" || value.degraded,
    ...(value.degradedReason ? { degradedReason: value.degradedReason } : {}),
  };
}


async function runCompoundFamily(
  context: SupplementalSourceFamilyContext,
): Promise<SupplementalSourceFamilyResult> {
  const { value, status } = await runOptionalSupplementalFamily(
    "Compound V3 supplemental family",
    context.signal,
    async () => fetchCompoundV3SupplyRates(
      [...COMPOUND_V3_COMETS], context.signal, context.chainRpcs, await loadYieldPriceEvidence(context),
    ),
    {
      results: [],
      telemetry: createOptionalRpcFamilyTelemetry(0),
    },
  );
  const { results, telemetry } = value;

  const candidates: ResolvedYieldCandidate[] = [];
  for (const result of results) {
    candidates.push({
      symbol: result.symbol,
      chain: result.chain,
      address: result.baseTokenAddress ?? getTrackedContractAddress(result.stablecoinId, result.chain),
      yield: result.yield,
    });
  }

  return {
    key: "compoundV3",
    candidates,
    sourceFamilyCount: results.length,
    status,
    degraded: rpcFamilyFetchEndedDegraded(status, telemetry),
    degradedReason: telemetry.missingReasonCounts["no-rpc-config"] > 0 ? "no-rpc-config" : undefined,
    telemetry,
  };
}

async function runAaveFamily(
  context: SupplementalSourceFamilyContext,
): Promise<SupplementalSourceFamilyResult> {
  // Aave runs immediately in the stablecoins producer tail and retains strict
  // use-time quote freshness (rejecting delayed :25-slot reads).
  const prices = await loadYieldPriceEvidence(context, undefined, { useGenerationClock: false });
  const includeSomnia = prices.has(SOMNIALEND_RESERVE.stablecoinId)
    && WORKER_ACTIVE_STABLECOINS.some((meta) => meta.id === SOMNIALEND_RESERVE.stablecoinId);
  const includeHyperLend = WORKER_ACTIVE_STABLECOINS.some((meta) =>
    prices.has(meta.id)
    && (meta.contracts ?? []).some((contract) => contract.chain === HYPERLEND_POOL.chain && isFixedDecimalDeployment(contract) && contract.address),
  );
  const targets = buildAaveTargets(includeHyperLend).map((target) => ({
    ...target,
    usdPriceEvidence: prices.get(target.stablecoinId),
  }));
  if (targets.length === 0 && !includeSomnia) {
    return {
      key: "aaveV3",
      candidates: [],
      sourceFamilyCount: 0,
      status: "ok",
      degraded: false,
      telemetry: createOptionalRpcFamilyTelemetry(0),
    };
  }

  const aaveStartedMs = Date.now();
  const { value, status } = targets.length > 0
    ? await runOptionalSupplementalFamily(
      "Aave V3 supplemental family",
      context.signal,
      () => fetchAaveV3SupplyRates(targets, context.signal, context.chainRpcs),
      { results: [], telemetry: createOptionalRpcFamilyTelemetry(0) },
    )
    : { value: { results: [] as Awaited<ReturnType<typeof fetchAaveV3SupplyRates>>["results"], telemetry: createOptionalRpcFamilyTelemetry(0) }, status: "ok" as const };
  // Probe pinned SomniaLend sequentially within the remaining 32s combined RPC
  // envelope (leaving >=13s of the 45s Aave tail for D1 reads/publication) so it
  // neither throttles Aave V3's 28s/3-wide pass nor inflates Aave's miss ratio.
  const somniaBudgetMs = Math.min(10_000, Math.max(0, 32_000 - (Date.now() - aaveStartedMs)));
  const somniaResults = includeSomnia && !context.signal?.aborted && somniaBudgetMs >= 2_000
    ? (await runOptionalSupplementalFamily(
      "SomniaLend supplemental reserve",
      context.signal,
      () => fetchAaveV3SupplyRates(
        [{ ...SOMNIALEND_RESERVE, usdPriceEvidence: prices.get(SOMNIALEND_RESERVE.stablecoinId) }],
        context.signal,
        context.chainRpcs,
        { budgetMs: somniaBudgetMs, maxConcurrency: 1 },
      ),
      { results: [], telemetry: createOptionalRpcFamilyTelemetry(0) },
    )).value.results
    : [];
  const results = [...value.results, ...somniaResults];
  const { telemetry } = value;

  const candidates: ResolvedYieldCandidate[] = [];
  for (const { stablecoinId, symbol, apy, chain, assetAddress, sourceTvlUsd, venue, poolVenue, sourceObservedAt } of results) {
    if (apy <= 0 || sourceObservedAt == null) continue;
    const resolvedVenue = venue ?? poolVenue;
    candidates.push({
      stablecoinId,
      symbol,
      chain,
      address: assetAddress,
      yield: {
        currentApy: apy,
        apyBase: apy,
        apyReward: null,
        sourcePool: null,
        sourceTvlUsd,
        dataSource: "protocol-api",
        exchangeRate: null,
        sourceKey: resolvedVenue ? `${resolvedVenue.sourceKeyPrefix}${chain}:${assetAddress.toLowerCase()}`
          : buildAaveSourceKey(stablecoinId, chain, assetAddress),
        yieldSource: `${resolvedVenue?.projectLabel ?? "Aave v3"} (${chain})`,
        ...(resolvedVenue ? { venueProtocol: resolvedVenue.venueProtocol } : {}),
        yieldType: "lending-opportunity",
        sourceObservedAt,
        comparisonAnchorObservedAt: null,
      },
    });
  }

  return {
    key: "aaveV3",
    candidates,
    sourceFamilyCount: results.length,
    status,
    degraded: aaveFamilyFetchEndedDegraded(status, telemetry),
    telemetry,
  };
}

const SUPPLEMENTAL_SOURCE_FAMILY_RUNNERS: Record<
  SupplementalSourceFamilyKey,
  (context: SupplementalSourceFamilyContext) => Promise<SupplementalSourceFamilyResult>
> = {
  morpho: (context) =>
    runRateLimitedSupplementalFamily(context, "morpho", "Morpho supplemental family",
      (signal) => fetchMorphoVaultSources(signal, MORPHO_V2_VAULTS)),
  pendle: (context) =>
    runRateLimitedSupplementalFamily(
      context,
      "pendle",
      "Pendle supplemental family",
      (signal) => fetchPendleMarketSources(signal, context.pendleApiKey),
    ),
  yearnKong: (context) => runSimpleSupplementalFamily(context, SIMPLE_SUPPLEMENTAL_FAMILIES.yearnKong),
  beefy: (context) => runSimpleSupplementalFamily(context, SIMPLE_SUPPLEMENTAL_FAMILIES.beefy),
  compoundV3: runCompoundFamily,
  aaveV3: runAaveFamily,
  roycoDawn: (context) => runSimpleSupplementalFamily(context, SIMPLE_SUPPLEMENTAL_FAMILIES.roycoDawn),
};

function runSupplementalFamiliesWithConcurrency(
  context: SupplementalSourceFamilyContext,
): Promise<SupplementalSourceFamilyResult[]> {
  return mapWithConcurrency(
    activeSupplementalFamilies(context.families),
    SUPPLEMENTAL_SOURCE_FAMILY_CONCURRENCY,
    (family) => SUPPLEMENTAL_SOURCE_FAMILY_RUNNERS[family](context),
  );
}

export async function loadSupplementalSourceFamilies(
  context: SupplementalSourceFamilyContext,
): Promise<{
  candidates: ResolvedYieldCandidate[];
  familyResults: SupplementalSourceFamilyResult[];
  sourceFamilyCounts: MeasuredSourceFamilyCountRecord;
  sourceFamilyInventoryCounts: MeasuredSourceFamilyCountRecord;
  supplementalSourceAccounting: SupplementalSourceAccounting;
  sourceFamilySummaries: SupplementalSourceFamilySummaryRecord;
  optionalRpcTelemetry: {
    compoundV3: OptionalRpcFamilyTelemetry;
    aaveV3: OptionalRpcFamilyTelemetry;
  };
}> {
  const rawFamilyResults = await runSupplementalFamiliesWithConcurrency(context);
  const malformedSourceDrops = buildDropBucket();
  const apyEnvelopeDrops = buildDropBucket();
  const familyResults = rawFamilyResults.map((result) =>
    filterMalformedSupplementalCandidates(result, malformedSourceDrops, apyEnvelopeDrops),
  );
  const sourceFamilyCounts: MeasuredSourceFamilyCountRecord = {};
  const sourceFamilyInventoryCounts: MeasuredSourceFamilyCountRecord = {};

  for (const result of familyResults) {
    sourceFamilyCounts[result.key] = result.sourceFamilyCount;
    sourceFamilyInventoryCounts[result.key] = result.inventoryCount ?? result.sourceFamilyCount;
  }

  return {
    candidates: familyResults.flatMap((result) => result.candidates),
    familyResults,
    sourceFamilyCounts,
    sourceFamilyInventoryCounts,
    supplementalSourceAccounting: {
      familyExecution: {
        familyCount: familyResults.length,
        concurrencyLimit: SUPPLEMENTAL_SOURCE_FAMILY_CONCURRENCY,
      },
      malformedSourceDrops,
      apyEnvelopeDrops,
    },
    sourceFamilySummaries: buildSourceFamilySummaries(familyResults, malformedSourceDrops),
    optionalRpcTelemetry: {
      compoundV3:
        familyResults.find((result) => result.key === "compoundV3")?.telemetry
        ?? createOptionalRpcFamilyTelemetry(0),
      aaveV3:
        familyResults.find((result) => result.key === "aaveV3")?.telemetry
        ?? createOptionalRpcFamilyTelemetry(0),
    },
  };
}
