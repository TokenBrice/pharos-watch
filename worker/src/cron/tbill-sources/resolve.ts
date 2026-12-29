import { shouldAttemptFetch, recordOutcome } from "../../lib/circuit-breaker";
import { logCronEvent } from "../../lib/cron-logger";
import { assessYieldBenchmarkRate, benchmarkRecordAgeSeconds, classifyYieldBenchmarkFreshness, getYieldBenchmarkRecordMaxAgeSeconds, isYieldBenchmarkFixingEffective } from "@shared/lib/yield-benchmark-freshness";
import type { YieldBenchmarkKey } from "@shared/types/yield";
import type { Env } from "../../lib/env";
import { throwIfAborted } from "../../lib/abort";
import { assessFreshnessTimestamp } from "../../lib/api-freshness-age";
import { NO_MARKET_EVIDENCE, NO_REJECTED_MARKET_EVIDENCE, buildHardcodedUsdBenchmark, withYieldBenchmarkStaticMeta, type ParsedYieldBenchmarkMeta, type ParsedYieldBenchmarkRegistry } from "../../lib/yield-config/benchmarks";
import { isBenchmarkRecordNearingBound, type BenchmarkFetchResult, type BenchmarkProviderAttemptDiagnostic } from "./shared";
import { BENCHMARK_FETCH_DESCRIPTORS, type BenchmarkResolutionPolicy } from "./providers";

const TREASURY_CIRCUIT_PREFIX = "TREASURY_RATES:";

/**
 * A rejected market rate is a metadata/status finding, not a transport failure:
 * the descriptor's fallbackMode names it, the run degrades, and the benchmark
 * canaries fail. The event keeps the rejected and retained values inspectable.
 */
async function recordBenchmarkRateOutOfBand(
  db: D1Database,
  key: YieldBenchmarkKey,
  rate: number,
  previousMarketRate: number | null,
): Promise<void> {
  try {
    await logCronEvent(db, {
      job: "fetch-tbill-rate",
      eventType: "benchmark-rate-out-of-band",
      severity: "warning",
      message: `${key} market rate ${rate} moved outside the plausibility band`,
      metadata: { key, rate, previousMarketRate },
    });
  } catch {
    // Diagnostic only; the publication decision already failed closed.
  }
}

function benchmarkCircuitKey(key: string): string {
  return `${TREASURY_CIRCUIT_PREFIX}${key}`;
}

interface PendingBenchmarkRejection {
  rate: number;
  recordDate: string | null;
  fetchedAt: number | null;
}

function buildRetainedBenchmark(
  previous: ParsedYieldBenchmarkMeta | null,
  fallbackMode: string,
  rejected: PendingBenchmarkRejection | null,
): ParsedYieldBenchmarkMeta | null {
  if (
    previous?.lastMarketRate != null &&
    previous.lastMarketSource &&
    previous.lastMarketSource !== "hardcoded-fallback"
  ) {
    const retainedSource = previous.source ?? previous.lastMarketSource;
    const retained = withYieldBenchmarkStaticMeta(previous.key ?? "USD", {
      rate: previous.lastMarketRate,
      recordDate: previous.lastMarketRecordDate,
      fetchedAt: previous.lastMarketFetchedAt,
      ageSeconds: assessFreshnessTimestamp(Math.floor(Date.now() / 1000), previous.lastMarketFetchedAt).ageSeconds,
      source: retainedSource,
      isFallback: true,
      fallbackMode: `${fallbackMode}-retained`,
    });
    return {
      ...retained,
      isProxy: previous.isProxy,
      lastMarketRate: previous.lastMarketRate,
      lastMarketRecordDate: previous.lastMarketRecordDate,
      lastMarketFetchedAt: previous.lastMarketFetchedAt,
      lastMarketSource: previous.lastMarketSource,
      // A run without a rejection clears confirmation evidence.
      lastRejectedMarketRate: rejected?.rate ?? null,
      lastRejectedMarketRecordDate: rejected?.recordDate ?? null,
      lastRejectedMarketFetchedAt: rejected?.fetchedAt ?? null,
    };
  }

  return null;
}

function buildResolvedBenchmark(params: {
  key: YieldBenchmarkKey;
  rate: number;
  recordDate: string;
  /** When the evidence was read; earlier than `nowSec` only for relayed evidence. */
  fetchedAt: number;
  nowSec?: number;
  source: string;
  isFallback?: boolean;
  fallbackMode?: string | null;
  isProxy?: boolean;
}): ParsedYieldBenchmarkMeta {
  const resolved = withYieldBenchmarkStaticMeta(params.key, {
    rate: params.rate,
    recordDate: params.recordDate,
    fetchedAt: params.fetchedAt,
    ageSeconds: Math.max(0, (params.nowSec ?? params.fetchedAt) - params.fetchedAt),
    source: params.source,
    isFallback: params.isFallback ?? false,
    fallbackMode: params.fallbackMode ?? null,
  });
  const marketFields = params.isFallback
    ? NO_MARKET_EVIDENCE
    : {
        lastMarketRate: params.rate,
        lastMarketRecordDate: params.recordDate,
        lastMarketFetchedAt: params.fetchedAt,
        lastMarketSource: params.source,
      };

  return {
    ...resolved,
    isProxy: params.isProxy ?? resolved.isProxy,
    ...marketFields,
    ...NO_REJECTED_MARKET_EVIDENCE,
  };
}

export interface BenchmarkRateConfirmation {
  key: YieldBenchmarkKey;
  rate: number;
  recordDate: string;
  previousMarketRate: number;
  previousRejectedMarketRate: number;
  previousRejectedMarketRecordDate: string;
  previousRejectedMarketFetchedAt: number | null;
  confirmedAt: number;
}

export interface ResolvedBenchmarkProvider {
  key: YieldBenchmarkKey;
  parsed: BenchmarkFetchResult | null;
  meta: ParsedYieldBenchmarkMeta | null;
  failureMode: string | null;
  confirmation?: BenchmarkRateConfirmation | null;
  responseDiagnostics?: BenchmarkProviderAttemptDiagnostic[];
}

export async function resolveBenchmarkProvider(params: {
  db: D1Database;
  key: Exclude<YieldBenchmarkKey, "SGD">;
  policy: BenchmarkResolutionPolicy;
  previous: ParsedYieldBenchmarkRegistry;
  fetchedAt: number;
  env?: Pick<Env, "BANXICO_TOKEN">;
  signal?: AbortSignal;
}): Promise<ResolvedBenchmarkProvider> {
  const { db, key, policy, previous, fetchedAt, env, signal } = params;
  const credential = policy.credentials.binding === "none" ? null : env?.[policy.credentials.binding]?.trim() || null;
  const hasCredentials = policy.credentials.binding === "none" || credential != null;
  const circuitSource = benchmarkCircuitKey(key);
  const allowed = await shouldAttemptFetch(db, circuitSource);
  const previousBenchmark = previous[key] ?? null;
  const previousMarketRate = previousBenchmark?.lastMarketRate ?? null;
  const previousRejection = previousBenchmark?.lastRejectedMarketRate == null ? null : {
    rate: previousBenchmark.lastRejectedMarketRate,
    recordDate: previousBenchmark.lastRejectedMarketRecordDate ?? null,
    fetchedAt: previousBenchmark.lastRejectedMarketFetchedAt ?? null,
  };
  let parsed: BenchmarkFetchResult | null = null;
  let source: string | null = null;
  let rejected: PendingBenchmarkRejection | null = null;
  let confirmation: BenchmarkRateConfirmation | null = null;
  const responseDiagnostics: BenchmarkProviderAttemptDiagnostic[] = [];
  const isCurrent = (recordDate: string, observedAt: number) => classifyYieldBenchmarkFreshness(
    { key, ageSeconds: assessFreshnessTimestamp(fetchedAt, observedAt).ageSeconds, isFallback: false, fallbackMode: null },
    { recordDate, nowSec: fetchedAt, maxRecordAgeSec: getYieldBenchmarkRecordMaxAgeSeconds(key, recordDate) },
  ) === "healthy";

  if (allowed && hasCredentials) {
    for (const provider of policy.orderedProviders) {
      const outcome = await provider.fetch({
        db, signal, credential,
        onDiagnostic: diagnostic => responseDiagnostics.push({ provider: provider.source, ...diagnostic }),
      });
      const fetched = outcome && "result" in outcome ? outcome.result : outcome;
      responseDiagnostics.push(...outcome?.responseDiagnostics ?? []);
      if (!fetched) continue;
      // Reject stale fixings before they can replace market or level-shift evidence.
      const { recordDate } = fetched;
      if (!isCurrent(recordDate, fetched.fetchedAt ?? fetchedAt)) {
        const diagnostic = responseDiagnostics.at(-1);
        if (diagnostic?.recordDate === recordDate && diagnostic.failure == null) {
          diagnostic.failure = (benchmarkRecordAgeSeconds(recordDate, fetchedAt) ?? 0) < 0 ? "future-record" : "stale-record";
        }
        continue;
      }
      // Only a strictly newer print replaces the one a preferred provider already supplied.
      if (parsed && recordDate <= parsed.recordDate) continue;
      const assessment = assessYieldBenchmarkRate(
        key, fetched.rate, previousMarketRate,
        previousRejection ? { recordDate: fetched.recordDate, nowSec: fetchedAt, previousRejection } : undefined,
      );
      if (!assessment.accepted) {
        rejected ??= previousRejection?.recordDate
          && previousRejection.fetchedAt != null
          && isYieldBenchmarkFixingEffective(key, previousRejection.recordDate, previousRejection.fetchedAt)
          && (fetched.recordDate <= previousRejection.recordDate
            || !isYieldBenchmarkFixingEffective(key, fetched.recordDate, fetchedAt))
          ? previousRejection
          : { rate: fetched.rate, recordDate: fetched.recordDate, fetchedAt };
        if (provider.rejectionDiagnostic === "record") {
          await recordBenchmarkRateOutOfBand(db, key, fetched.rate, previousMarketRate);
        }
        continue;
      }
      parsed = fetched;
      source = provider.sourceSelection === "observation" ? fetched.source ?? provider.source : provider.source;
      confirmation = assessment.confirmedLevelShift && previousMarketRate != null && previousRejection?.recordDate
        ? {
            key,
            rate: fetched.rate,
            recordDate: fetched.recordDate,
            previousMarketRate,
            previousRejectedMarketRate: previousRejection.rate,
            previousRejectedMarketRecordDate: previousRejection.recordDate,
            previousRejectedMarketFetchedAt: previousRejection.fetchedAt,
            confirmedAt: fetchedAt,
          }
        : null;
      // A record about to expire does not end the search: the next provider may hold a newer print.
      if (!isBenchmarkRecordNearingBound(key, recordDate, fetchedAt)) break;
    }
  }

  const fallbackMode = !allowed ? "circuit-open"
    : !hasCredentials ? policy.credentials.missingFallbackMode!
      : rejected ? `${key.toLowerCase()}-rate-out-of-band` : policy.failureMode;
  const recordThisOutcome = allowed && (hasCredentials || policy.credentials.missingOutcome === "record-failure");
  if (recordThisOutcome && policy.outcomeTiming === "before-meta") {
    await recordOutcome(db, circuitSource, parsed != null);
  }
  // An older print never replaces a newer admitted fixing that is still current on its own fetch clock.
  const { lastMarketRate, lastMarketRecordDate, lastMarketFetchedAt, lastMarketSource } = previousBenchmark ?? {};
  const held = parsed && lastMarketRate != null && lastMarketFetchedAt != null && lastMarketRecordDate && lastMarketRecordDate > parsed.recordDate
    && lastMarketSource && lastMarketSource !== "hardcoded-fallback" && isCurrent(lastMarketRecordDate, lastMarketFetchedAt)
    ? buildResolvedBenchmark({ key, rate: lastMarketRate, recordDate: lastMarketRecordDate, fetchedAt: lastMarketFetchedAt, nowSec: fetchedAt, source: lastMarketSource })
    : null;
  const meta = held ?? (parsed
    ? buildResolvedBenchmark({ key, rate: parsed.rate, recordDate: parsed.recordDate, fetchedAt: parsed.fetchedAt != null ? Math.min(parsed.fetchedAt, fetchedAt) : fetchedAt, nowSec: fetchedAt, source: source! })
    : buildRetainedBenchmark(previousBenchmark, fallbackMode, rejected)
      ?? (policy.terminalFallback === "hardcoded-usd" ? buildHardcodedUsdBenchmark(fallbackMode) : null));
  if (recordThisOutcome && policy.outcomeTiming === "after-meta") {
    await recordOutcome(db, circuitSource, parsed != null);
  }
  return {
    key,
    parsed,
    meta,
    failureMode: parsed ? null : meta?.fallbackMode ?? fallbackMode,
    ...(confirmation && !held ? { confirmation } : {}),
    ...(responseDiagnostics.length > 0 ? { responseDiagnostics } : {}),
  };
}

export async function resolveBenchmarkProviderMap(params: {
  db: D1Database;
  previous: ParsedYieldBenchmarkRegistry;
  fetchedAt: number;
  env?: Pick<Env, "BANXICO_TOKEN">;
  signal?: AbortSignal;
  keys?: readonly YieldBenchmarkKey[];
}): Promise<Record<string, ResolvedBenchmarkProvider>> {
  const resolvedProviders: ResolvedBenchmarkProvider[] = [];
  for (const descriptor of BENCHMARK_FETCH_DESCRIPTORS) {
    throwIfAborted(params.signal);
    const previous = params.previous[descriptor.key];
    resolvedProviders.push(params.keys && !params.keys.includes(descriptor.key)
      ? { key: descriptor.key, parsed: null, meta: previous ?? null, failureMode: null }
      : await resolveBenchmarkProvider({ ...params, key: descriptor.key, policy: descriptor.policy }));
  }
  return Object.fromEntries(resolvedProviders.map((entry) => [entry.key, entry]));
}
