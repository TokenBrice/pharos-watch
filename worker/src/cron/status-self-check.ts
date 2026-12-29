import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import { CACHE_FRESHNESS_LANES, type CacheFreshnessLaneConfig } from "@shared/lib/data-surface-descriptors";
import { getStatusSeverity } from "@shared/lib/public-health";
import { classifyUnreadablePublicSections } from "@shared/lib/public-status-components";
import type { CronProgressReporter, CronResult } from "../lib/cron-logger";
import { createTimeoutSignal } from "@shared/lib/timeout-signal";
import { toErrorMessage } from "@shared/lib/error-utils";
import { isRecord } from "@shared/lib/type-guards";
import { PublicComponentHeldSchema } from "@shared/types/status/public-health";
import { API_ORIGIN, OPS_API_ORIGIN, SITE_API_ORIGIN, resolveOrigin } from "@shared/lib/runtime-origins";
import { STATUS_PROBE_THRESHOLDS } from "@shared/lib/status-thresholds";
import { median, percentileNearestRank } from "@shared/lib/stats";
import { cancelResponseBodyQuietly, readResponseJsonWithinLimitWithSignal } from "../lib/response-body";
import { DEFAULT_FETCH_RETRY_MAX_RESPONSE_BYTES } from "../lib/fetch-retry";

import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { getProbePaths } from "@shared/lib/api-endpoints/selectors";
import { SITE_DATA_PROXY_SECRET_HEADER } from "@shared/lib/site-data-lane";
import { mintSiteSessionToken, SITE_SESSION_HEADER } from "@shared/lib/site-session-token";
import { evaluateStatusProbePayload, hasStatusProbePayloadContract, readProbeFreshnessWarning } from "./status-probe-contracts";
import type { StatusProbeComparison, StatusProbePlaneSummary, StatusProbeSummary } from "@shared/types/status";
import type { StatusHealthValue } from "@shared/types/status/core";
import { computeRawStatus } from "../lib/status-evaluation";
import { assessPublicHealth, buildPublicHealthResponse } from "../lib/public-health-assessment";
import { reconcilePublicStatusState } from "../lib/status/public-status-state";
import { writeStatusRawSnapshot } from "../lib/status/raw-snapshot";
import { loadStatusSupplements } from "../lib/status/supplements";
import { createLazyStablecoinsCacheLoader } from "../lib/stablecoins-cache";
import { route } from "../router";
import {
  buildDiscrepancy,
  getProbePathIdentity,
  reconcileStatusState,
  updateDiscrepancyObservation,
  updateProbePathFailureStreaks,
  writeStatusProbeRun,
} from "../lib/status-reliability";
import { hasDivergence } from "../lib/status-discrepancy-view";
import type { CloudflareD1StatusBindings, CloudflareD1StatusConfig } from "../lib/env";
import type { WorkerCanaryMode } from "../lib/canary-checks";
import { refreshD1CapacityMonitoring, refreshD1TableGrowthSnapshot } from "../lib/status/d1-usage";
import { getCache, setCache } from "../lib/db-cache";
import { createD1CostTracker } from "../lib/d1-cost";

interface ProbeResult {
  path: string;
  label: string;
  plane: "internal" | "external";
  lane: "self-check" | "public-api" | "site-api" | "ops-api";
  origin: string;
  status: number;
  latencyMs: number;
  ok: boolean;
  error?: string;
  bootstrapMiss?: boolean;
  semanticStatus?: StatusHealthValue;
  /** Producer `Warning` verdict. Recorded for operators only; it never fails the probe. */
  freshnessWarning?: string;
}

interface ProbeLatencySummary {
  minMs: number;
  medianMs: number;
  p95Ms: number;
  maxMs: number;
}

interface ProbeRow {
  path: string;
  label: string;
  plane: ProbeResult["plane"];
  lane: ProbeResult["lane"];
  origin: string;
  status: number;
  latencyMs: number;
  error: string | null;
}

interface ProbeStats {
  connectivityProbes: ProbeResult[];
  passCount: number;
  failCount: number;
  latencySummary: ProbeLatencySummary;
  status: StatusHealthValue;
  transportStatus: StatusHealthValue;
  semanticStatus: StatusHealthValue | null;
}

interface ExternalProductionProbeTarget {
  label: string;
  lane: ProbeResult["lane"];
  origin: string;
  path: string;
  headers?: Record<string, string>;
  expectedStatuses?: readonly number[];
  expectedFailureMessage?: string;
}

export interface StatusSelfCheckOptions {
  selfUrl?: string;
  signal?: AbortSignal;
  reportProgress?: CronProgressReporter;
  ctx?: ExecutionContext;
  siteApiSharedSecret?: string | null;
  siteSessionSigningKey?: string;
  d1StatusConfig?: CloudflareD1StatusConfig;
  coingeckoApiKey?: string | null;
  cloudflareD1StatusBindings?: CloudflareD1StatusBindings;
  workerCanaryMode?: WorkerCanaryMode;
}

interface CollectedStatusSelfCheckProbes {
  probeBaseUrl: URL;
  probeMode: "internal-router" | "external-http";
  probeSelection: ReturnType<typeof selectStatusProbePathsForRun>;
  probeCandidateIdentities: string[];
  internalProbes: ProbeResult[];
  externalProbes: ProbeResult[];
  /** Metadata only: kept out of `probes`, so it cannot move the visible `/status` level. */
  siteDataProbe: ProbeResult | null;
  probes: ProbeResult[];
  internalSummary: StatusProbePlaneSummary | null;
  externalSummary: StatusProbePlaneSummary | null;
  internalExternalDiscrepancy: StatusProbeComparison;
}

const PUBLIC_PROBE_PATHS = getProbePaths("public");
const ADMIN_PROBE_PATHS = getProbePaths("admin").filter((path) => path !== "/api/status");

const CRITICAL_PROBE_PATHS = [...PUBLIC_PROBE_PATHS, ...ADMIN_PROBE_PATHS];

const DEFAULT_SELF_URL = API_ORIGIN;
const HEALTH_PROBE_PATH = "/api/health";
const STATUS_SELF_CHECK_INTERVAL_SEC = CRON_INTERVALS["status-self-check"];
export const STATUS_DEEP_PROBE_ROTATION_BUCKETS = 3;
/** Site-only pages with their own published artifact, one per rotation bucket. */
const SITE_DATA_PROBE_PATHS = [API_PATHS.homepageSnapshot(), API_PATHS.dexLiquidityTable(), API_PATHS.reportCardsV9Table()] as const;
const PROBE_TIMEOUT_MS = 10_000;
const OPS_API_ACCESS_GATE_EXPECTED_STATUSES = [302, 403] as const;
const SITE_API_ACCESS_GATE_EXPECTED_STATUSES = [401, 403] as const;
const BOOTSTRAP_CACHE_PRODUCER_BY_PATH: Record<string, string> = Object.fromEntries(
  (Object.values(CACHE_FRESHNESS_LANES) as CacheFreshnessLaneConfig[]).flatMap((lane) =>
    lane.bootstrapProbePath ? [[lane.bootstrapProbePath, lane.producerJob]] : [],
  ),
);
const UNKNOWN_PROBE_SEVERITY = -1;

/**
 * `cron_runs` rows are pruned after one week (`prune-cron-history`), so a zero
 * count cannot distinguish "never bootstrapped" from "dead for a week". The
 * marker below is written the first time the producer is observed to have run
 * and is never pruned, so only a producer that has genuinely never run keeps
 * the bootstrap escape hatch.
 */
function bootstrapObservedCacheKey(producerJob: string): string {
  return `status-self-check:bootstrap-observed:${producerJob}`;
}

export async function isBootstrapCacheMiss(db: D1Database, path: string, status: number): Promise<boolean> {
  const producerJob = BOOTSTRAP_CACHE_PRODUCER_BY_PATH[path];
  if (!producerJob) return false;
  try {
    const markerKey = bootstrapObservedCacheKey(producerJob);
    if (await getCache(db, markerKey) !== null) return false;
    const row = await db
      .prepare("SELECT COUNT(*) AS cnt FROM cron_runs WHERE job = ?")
      .bind(producerJob)
      .first<{ cnt: number | null }>();
    if ((row?.cnt ?? 0) === 0) return status === 503;
    await setCache(db, markerKey, JSON.stringify({
      job: producerJob,
      observedAt: Math.floor(Date.now() / 1_000),
    }));
    return false;
  } catch {
    /* non-blocking: observability only */
    return false;
  }
}


function buildLatencySummary(probes: ProbeResult[]): ProbeLatencySummary {
  const latencies = probes.map((probe) => probe.latencyMs);
  return {
    minMs: probes.length > 0 ? Math.min(...latencies) : 0,
    medianMs: median(latencies) ?? 0,
    p95Ms: percentileNearestRank(latencies, 95) ?? 0,
    maxMs: probes.length > 0 ? Math.max(...latencies) : 0,
  };
}

// One cold probe is noise, not a slow plane: latency bands judge the
// second-slowest connectivity sample, so a breach needs two slow probes
// (or the only sample when just one ran).
function judgedProbeLatencyMs(probes: ProbeResult[]): number {
  const latencies = probes.map((probe) => probe.latencyMs).sort((a, b) => b - a);
  return latencies[Math.min(1, latencies.length - 1)] ?? 0;
}

function computeProbeStats(probes: ProbeResult[]): ProbeStats {
  const connectivityProbes = probes.filter((probe) => !probe.error?.startsWith("reported-"));
  const passCount = connectivityProbes.filter((probe) => probe.ok).length;
  const failCount = connectivityProbes.length - passCount;
  const latencySummary = buildLatencySummary(connectivityProbes);
  const semanticProbeStatus = probes.reduce<StatusHealthValue>(
    (worst, probe) => (probe.semanticStatus ? maxProbeStatus(worst, probe.semanticStatus) : worst),
    "healthy",
  );
  const transportStatus = classifyProbeStatus(connectivityProbes.length, failCount, judgedProbeLatencyMs(connectivityProbes));
  return {
    connectivityProbes,
    passCount,
    failCount,
    latencySummary,
    transportStatus,
    semanticStatus: probes.reduce<StatusHealthValue | null>((worst, probe) =>
      probe.semanticStatus && (probe.ok || probe.error?.startsWith("reported-"))
        ? (worst == null ? probe.semanticStatus : maxProbeStatus(worst, probe.semanticStatus)) : worst, null),
    status: maxProbeStatus(
      transportStatus,
      semanticProbeStatus,
    ),
  };
}

function summarizeProbePlane(probes: ProbeResult[]): StatusProbePlaneSummary | null {
  if (probes.length === 0) return null;
  const { passCount, failCount, latencySummary, status } = computeProbeStats(probes);
  return {
    status,
    sampleCount: probes.length,
    passCount,
    failCount,
    p95LatencyMs: latencySummary.p95Ms,
    origins: [...new Set(probes.map((probe) => probe.origin))],
  };
}

function toProbeRow(probe: ProbeResult): ProbeRow {
  return {
    path: probe.path,
    label: probe.label,
    plane: probe.plane,
    lane: probe.lane,
    origin: probe.origin,
    status: probe.status,
    latencyMs: probe.latencyMs,
    error: probe.error ?? null,
  };
}

function probeSummarySeverity(summary: StatusProbePlaneSummary | null): number {
  if (!summary || summary.status === "unknown") return UNKNOWN_PROBE_SEVERITY;
  return getStatusSeverity(summary.status);
}

function buildInternalExternalDiscrepancy(
  internal: StatusProbePlaneSummary | null,
  external: StatusProbePlaneSummary | null,
): StatusProbeComparison {
  const internalStatus = internal?.status ?? "unknown";
  const externalStatus = external?.status ?? "unknown";
  const internalSeverity = probeSummarySeverity(internal);
  const externalSeverity = probeSummarySeverity(external);
  const severityDelta = externalSeverity - internalSeverity;
  const reason: StatusProbeComparison["reason"] = !internal
    ? "internal-missing"
    : !external
      ? "external-missing"
      : severityDelta > 0
        ? "external-worse"
        : severityDelta < 0
          ? "internal-worse"
          : "in-sync";
  const planesDiverge = internal != null && external != null && severityDelta !== 0;

  return {
    hasDivergence: planesDiverge,
    severityDelta,
    internalStatus,
    externalStatus,
    reason,
    details: planesDiverge ? `internal=${internalStatus}, external=${externalStatus}, delta=${severityDelta}` : null,
  };
}

function getSlowestProbes(probes: ProbeResult[], limit = 3): ProbeRow[] {
  return [...probes]
    .sort((a, b) => b.latencyMs - a.latencyMs)
    .slice(0, limit)
    .map(toProbeRow);
}

function uniquePaths(paths: string[]): string[] {
  return [...new Set(paths)];
}

export function selectStatusProbePathsForRun(
  nowSec: number,
  paths = CRITICAL_PROBE_PATHS,
): {
  paths: string[];
  rotationBucket: number;
  rotationBucketCount: number;
  fullSweepWindowSec: number;
  deepProbeCount: number;
  selectedDeepProbeCount: number;
} {
  const candidates = uniquePaths(paths);
  const deepProbePaths = candidates.filter((path) => path !== HEALTH_PROBE_PATH);
  const rotationBucketCount = Math.max(1, Math.min(STATUS_DEEP_PROBE_ROTATION_BUCKETS, deepProbePaths.length || 1));
  const rotationBucket =
    deepProbePaths.length === 0 ? 0 : Math.floor(nowSec / STATUS_SELF_CHECK_INTERVAL_SEC) % rotationBucketCount;
  const selectedDeepProbePaths = deepProbePaths.filter(
    (_path, index) => index % rotationBucketCount === rotationBucket,
  );

  return {
    paths: [HEALTH_PROBE_PATH, ...selectedDeepProbePaths],
    rotationBucket,
    rotationBucketCount,
    fullSweepWindowSec: rotationBucketCount * STATUS_SELF_CHECK_INTERVAL_SEC,
    deepProbeCount: deepProbePaths.length,
    selectedDeepProbeCount: selectedDeepProbePaths.length,
  };
}

export function classifyProbeStatus(sampleCount: number, failCount: number, latencyMs: number): StatusHealthValue {
  if (sampleCount === 0) return "stale";
  const { healthyMaxFailCount, healthyLatencyMaxMs, degradedMaxFailRatio, degradedLatencyMaxMs } = STATUS_PROBE_THRESHOLDS;
  if (failCount <= healthyMaxFailCount && latencyMs <= healthyLatencyMaxMs) return "healthy";
  const degradedFailCap = Math.max(healthyMaxFailCount, Math.floor(sampleCount * degradedMaxFailRatio));
  if (failCount <= degradedFailCap && latencyMs <= degradedLatencyMaxMs) return "degraded";
  return "stale";
}

function maxProbeStatus(left: StatusHealthValue, right: StatusHealthValue): StatusHealthValue {
  return getStatusSeverity(left) >= getStatusSeverity(right) ? left : right;
}

function resolveProbeBaseUrl(selfUrl?: string): URL {
  try {
    return new URL(resolveOrigin(selfUrl, DEFAULT_SELF_URL));
  } catch {
    /* expected: malformed SELF_URL env var */
    return new URL(DEFAULT_SELF_URL);
  }
}

async function evaluateProbeResponse(
  path: string,
  response: Response,
): Promise<Pick<ProbeResult, "ok" | "error" | "semanticStatus" | "freshnessWarning">> {
  const httpOk = response.status >= 200 && response.status < 300;
  const payloadContract = hasStatusProbePayloadContract(path);
  if ((!payloadContract && path !== HEALTH_PROBE_PATH) || !httpOk) {
    const freshnessWarning = httpOk ? readProbeFreshnessWarning(response.headers) : null;
    await cancelResponseBodyQuietly(response);
    return { ok: httpOk, ...(freshnessWarning ? { freshnessWarning } : {}) };
  }

  try {
    const payload = await readResponseJsonWithinLimitWithSignal<Record<string, unknown>>(
      response,
      DEFAULT_FETCH_RETRY_MAX_RESPONSE_BYTES,
    );
    if (payloadContract) {
      return evaluateStatusProbePayload(path, response.headers, payload);
    }
    // A valid body with held components (evidence not read now, ADR-42) gives no
    // like-for-like semantic verdict; an invalid status is still a failed contract.
    if ((payload.status === "healthy" || payload.status === "degraded" || payload.status === "stale")
      && Array.isArray(payload.components)
      && payload.components.some((component) => isRecord(component) && PublicComponentHeldSchema.safeParse(component.held).success)) {
      return { ok: false, error: "reported-held" };
    }
    if (payload.status === "healthy") {
      return {
        ok: true,
        semanticStatus: "healthy",
      };
    }
    if (payload.status === "degraded" || payload.status === "stale") {
      return {
        ok: false,
        error: `reported-${payload.status}`,
        semanticStatus: payload.status,
      };
    }
    return {
      ok: false,
      error: "invalid-health-status",
      semanticStatus: "stale",
    };
  } catch {
    /* degraded: health endpoint returned unparseable JSON */
    return {
      ok: false,
      error: "invalid-health-payload",
      semanticStatus: "stale",
    };
  }
}

function buildProbeResult(config: {
  path: string;
  label?: string;
  plane: ProbeResult["plane"];
  lane: ProbeResult["lane"];
  origin: string;
  startedAt: number;
  status: number;
  ok: boolean;
  error?: string;
  bootstrapMiss?: boolean;
  semanticStatus?: StatusHealthValue;
  freshnessWarning?: string;
}): ProbeResult {
  return {
    path: config.path,
    label: config.label ?? config.path,
    plane: config.plane,
    lane: config.lane,
    origin: config.origin,
    status: config.status,
    latencyMs: Math.max(0, Date.now() - config.startedAt),
    ok: config.ok,
    ...(config.error ? { error: config.error } : {}),
    ...(config.bootstrapMiss ? { bootstrapMiss: true } : {}),
    ...(config.semanticStatus ? { semanticStatus: config.semanticStatus } : {}),
    ...(config.freshnessWarning ? { freshnessWarning: config.freshnessWarning } : {}),
  };
}

async function probePathExternally(
  path: string,
  probeBaseUrl: URL,
  config: {
    label?: string;
    plane: ProbeResult["plane"];
    lane: ProbeResult["lane"];
    expectedStatuses?: readonly number[];
    expectedFailureMessage?: string;
    headers?: HeadersInit;
  },
  signal?: AbortSignal,
): Promise<ProbeResult> {
  const identity = {
    path,
    label: config.label,
    plane: config.plane,
    lane: config.lane,
    origin: probeBaseUrl.origin,
    startedAt: Date.now(),
  };
  const timeout = createTimeoutSignal({
    timeoutMs: PROBE_TIMEOUT_MS,
    timeoutReason: "probe-timeout",
    parentSignal: signal,
  });

  try {
    const url = new URL(path, probeBaseUrl);
    const res = await fetch(url.toString(), {
      method: "GET",
      headers: config.headers,
      redirect: "manual",
      signal: timeout.signal,
    });
    const status = res.status;
    if (config.expectedStatuses) {
      const ok = config.expectedStatuses.includes(status);
      await cancelResponseBodyQuietly(res);
      return buildProbeResult({
        ...identity,
        status,
        ok,
        error: ok ? undefined : (config.expectedFailureMessage ?? `unexpected-status-${status}`),
      });
    }
    const semantic = await evaluateProbeResponse(path, res);
    return buildProbeResult({
      ...identity,
      status,
      ...semantic,
    });
  } catch (error) {
    return buildProbeResult({
      ...identity,
      status: 0,
      ok: false,
      error: timeout.isTimedOut() ? "timeout" : toErrorMessage(error),
    });
  } finally {
    timeout.dispose();
  }
}

async function probePathInternally(
  db: D1Database,
  path: string,
  probeBaseUrl: URL,
  ctx: ExecutionContext,
): Promise<ProbeResult> {
  const identity = { path, plane: "internal", lane: "self-check", origin: probeBaseUrl.origin, startedAt: Date.now() } as const;
  try {
    const isAdminPath = ADMIN_PROBE_PATHS.includes(path);
    const url = new URL(path, isAdminPath ? DEFAULT_SELF_URL : probeBaseUrl);
    const headers = new Headers();
    if (isAdminPath) {
      headers.set("Cf-Access-Authenticated-User-Email", "internal-status-self-check@pharos.watch");
    }

    const request = new Request(url.toString(), {
      method: "GET",
      headers,
    });
    const response = await route({
      url,
      db,
      execCtx: ctx,
      request,
      trustedAdmin: isAdminPath,
      internalProbe: "status-self-check",
    });
    if (!response) {
      return buildProbeResult({
        ...identity,
        status: 404,
        ok: false,
        error: "route-not-found",
      });
    }
    const status = response.status;
    const bootstrapMiss = await isBootstrapCacheMiss(db, path, status);
    if (bootstrapMiss) {
      await cancelResponseBodyQuietly(response);
      return buildProbeResult({
        ...identity,
        status,
        ok: true,
        error: "bootstrap-cache-miss",
        bootstrapMiss: true,
      });
    }
    const semantic = await evaluateProbeResponse(path, response);
    return buildProbeResult({
      ...identity,
      status,
      ...semantic,
    });
  } catch (error) {
    return buildProbeResult({
      ...identity,
      status: 0,
      ok: false,
      error: toErrorMessage(error),
    });
  }
}

function buildExternalProductionProbeTargets(siteApiSharedSecret?: string | null): ExternalProductionProbeTarget[] {
  const targets: ExternalProductionProbeTarget[] = [
    {
      label: "public-api-health",
      lane: "public-api",
      origin: API_ORIGIN,
      path: HEALTH_PROBE_PATH,
    },
  ];

  const siteSecret = siteApiSharedSecret?.trim();
  if (siteSecret) {
    targets.push({
      label: "site-api-health",
      lane: "site-api",
      origin: SITE_API_ORIGIN,
      path: HEALTH_PROBE_PATH,
      headers: {
        [SITE_DATA_PROXY_SECRET_HEADER]: siteSecret,
      },
    });
  } else {
    targets.push({
      label: "site-api-access-gate",
      lane: "site-api",
      origin: SITE_API_ORIGIN,
      path: HEALTH_PROBE_PATH,
      expectedStatuses: SITE_API_ACCESS_GATE_EXPECTED_STATUSES,
      expectedFailureMessage: "site-api-access-gate-open-or-unreachable",
    });
  }

  targets.push({
    label: "ops-api-access-gate",
    lane: "ops-api",
    origin: OPS_API_ORIGIN,
    path: "/api/status-history?limit=1",
    expectedStatuses: OPS_API_ACCESS_GATE_EXPECTED_STATUSES,
    expectedFailureMessage: "ops-api-access-gate-open-or-unreachable",
  });

  return targets;
}

async function runExternalProductionProbes(
  targets: readonly ExternalProductionProbeTarget[],
  siteSessionSigningKey: string | undefined,
  signal?: AbortSignal,
): Promise<ProbeResult[]> {
  const probes: ProbeResult[] = [];
  for (const target of targets) {
    if (signal?.aborted) break;
    if (target.headers?.[SITE_DATA_PROXY_SECRET_HEADER]) {
      const token = await mintSiteSessionToken({ key: siteSessionSigningKey ?? "", kind: "automation", nowSec: Math.floor(Date.now() / 1000) });
      if (token) target.headers[SITE_SESSION_HEADER] = token;
    }
    probes.push(
      await probePathExternally(
        target.path,
        new URL(target.origin),
        {
          label: target.label,
          plane: "external",
          lane: target.lane,
          headers: target.headers,
          expectedStatuses: target.expectedStatuses,
          expectedFailureMessage: target.expectedFailureMessage,
        },
        signal,
      ),
    );
  }
  return probes;
}

async function collectStatusSelfCheckProbes(
  db: D1Database,
  now: number,
  options: Pick<
    StatusSelfCheckOptions,
    "selfUrl" | "signal" | "ctx" | "siteApiSharedSecret" | "siteSessionSigningKey" | "reportProgress"
  >,
): Promise<CollectedStatusSelfCheckProbes> {
  const { selfUrl, signal, ctx, siteApiSharedSecret } = options;
  const probeBaseUrl = resolveProbeBaseUrl(selfUrl);
  const probeMode = ctx ? "internal-router" : "external-http";
  const probeSelection = selectStatusProbePathsForRun(now);
  const internalProbes: ProbeResult[] = [];

  for (const path of probeSelection.paths) {
    if (signal?.aborted) break;
    await options.reportProgress?.({
      // A distinct bounded stage prevents progress coalescing from retaining
      // the preceding route when the isolate terminates during this probe.
      stage: `route-probe:${path}`,
      itemsDone: internalProbes.length,
      itemsTotal: probeSelection.paths.length,
      metadata: { path },
    });
    internalProbes.push(
      ctx
        ? await probePathInternally(db, path, probeBaseUrl, ctx)
        : await probePathExternally(
            path,
            probeBaseUrl,
            {
              plane: "internal",
              lane: "self-check",
            },
            signal,
          ),
    );
  }

  await options.reportProgress?.({ stage: "external-probes" });
  const externalTargets = buildExternalProductionProbeTargets(siteApiSharedSecret);
  const externalProbes = await runExternalProductionProbes(externalTargets, options.siteSessionSigningKey, signal);
  const siteTarget = externalTargets.find((target) => target.lane === "site-api" && target.headers);
  const siteDataPath = SITE_DATA_PROBE_PATHS[probeSelection.rotationBucket];
  const [siteDataProbe = null] = siteTarget && siteDataPath
    ? await runExternalProductionProbes([{ ...siteTarget, label: "site-data", path: siteDataPath }], options.siteSessionSigningKey, signal)
    : [];
  const probes: ProbeResult[] = [...internalProbes, ...externalProbes];
  const internalSummary = summarizeProbePlane(internalProbes);
  const externalSummary = summarizeProbePlane(externalProbes);
  // Every endpoint this run could probe, not only the selected bucket: streaks
  // for unselected paths must survive until their next sweep, while paths
  // removed from the probe registry are pruned.
  const probeCandidateIdentities = [...new Set([
    ...CRITICAL_PROBE_PATHS.map((path) => getProbePathIdentity({
      plane: "internal",
      lane: "self-check",
      origin: probeBaseUrl.origin,
      path,
    })),
    ...externalTargets.map((target) => getProbePathIdentity({
      plane: "external",
      lane: target.lane,
      origin: target.origin,
      path: target.path,
    })),
  ])];
  return {
    probeBaseUrl,
    probeMode,
    probeSelection,
    probeCandidateIdentities,
    internalProbes,
    externalProbes,
    siteDataProbe,
    probes,
    internalSummary,
    externalSummary,
    internalExternalDiscrepancy: buildInternalExternalDiscrepancy(internalSummary, externalSummary),
  };
}

export async function runStatusSelfCheck(db: D1Database, options: StatusSelfCheckOptions = {}): Promise<CronResult> {
  const d1Cost = createD1CostTracker(db, ["outer-cron-lifecycle-excluded", "external-http-d1-excluded"]);
  db = d1Cost.db;
  const now = Math.floor(Date.now() / 1000);
  await options.reportProgress?.({ stage: "d1-capacity" });
  const d1CapacityMonitoring = options.d1StatusConfig
    ? await refreshD1CapacityMonitoring(db, options.d1StatusConfig, now)
    : null;
  let d1TableGrowthMonitoring: Record<string, unknown> | null = null;
  await options.reportProgress?.({ stage: "d1-table-growth" });
  try {
    const snapshot = await refreshD1TableGrowthSnapshot(db, now, { signal: options.signal });
    d1TableGrowthMonitoring = snapshot
      ? {
          checkedAt: snapshot.checkedAt,
          previousCheckedAt: snapshot.previousCheckedAt,
          tableCount: snapshot.tables.length,
          failedTables: snapshot.failedTables,
          failedTableCount: snapshot.failedTables.length,
          topGrowers: snapshot.topGrowers,
        }
      : null;
  } catch (error) {
    // A cancelled census publishes as an error here; the probe phase owns abort handling.
    d1TableGrowthMonitoring = {
      checkedAt: null,
      error: toErrorMessage(error),
    };
  }
  const {
    probeBaseUrl,
    probeMode,
    probeSelection,
    probeCandidateIdentities,
    probes,
    siteDataProbe,
    internalSummary,
    externalSummary,
    internalExternalDiscrepancy,
  } = await collectStatusSelfCheckProbes(db, now, options);

  // The probe phase can span minutes (serial 10s timeouts). Grade freshness
  // against the read clock that actually observes the producers; using the
  // run-start clock rejects outputs published during the probes as future.
  const assessedAt = Math.floor(Date.now() / 1000);
  const sampleCount = probes.length;
  const bootstrapMisses = probes.filter((probe) => probe.bootstrapMiss === true);
  const {
    passCount,
    failCount,
    latencySummary,
    status: classifiedProbeStatus,
    transportStatus,
    semanticStatus,
  } = computeProbeStats(probes);
  const hasProbeFailure = failCount > 0 || internalExternalDiscrepancy.hasDivergence;
  const slowestProbes = getSlowestProbes(probes);
  const p95LatencyMs = latencySummary.p95Ms;

  // The rotation means a persistently failing deep path appears in only one run
  // per full sweep, so aggregate fail caps never see it. Advance its own streak
  // now, before publishing the probe row, and floor the owning plane and the
  // combined probe status once that streak reaches the shared threshold.
  await options.reportProgress?.({ stage: "probe-path-streaks" });
  const failedOutputs = new Set<string>();
  // Outputs whose row read failed; the other `failedOutputs` entries are failed
  // writes or dependent operations skipped because of a failed read.
  const failedOutputReads = new Set<string>();
  const onOutputIssue = (output: string) => (issue?: { code: string }) => {
    failedOutputs.add(output);
    if (issue?.code.endsWith("_read_failed")) failedOutputReads.add(output);
  };
  const pathFailureUpdate = await updateProbePathFailureStreaks(
    db,
    now,
    probes.map((probe) => ({
      plane: probe.plane,
      lane: probe.lane,
      origin: probe.origin,
      path: probe.path,
      failed: !probe.ok && !probe.error?.startsWith("reported-"),
    })),
    probeCandidateIdentities,
    onOutputIssue("status_discrepancy_state"),
  );
  const persistentProbeFailures = pathFailureUpdate.persistentFailures;
  const probePathFailureEvidenceUnavailable = !pathFailureUpdate.persistenceSucceeded || persistentProbeFailures == null;
  const floorPlaneStatus = (summary: StatusProbePlaneSummary | null, plane: ProbeResult["plane"]): StatusProbePlaneSummary | null => {
    if (!summary) return summary;
    return persistentProbeFailures?.some((failure) => failure.plane === plane)
      ? { ...summary, status: summary.status === "unknown" ? "degraded" : maxProbeStatus(summary.status, "degraded") }
      : summary;
  };
  const probeStatus = probePathFailureEvidenceUnavailable || persistentProbeFailures?.length
    ? maxProbeStatus(classifiedProbeStatus, "degraded")
    : classifiedProbeStatus;
  const probePathFailureReasons = [...new Set([
    ...(persistentProbeFailures ?? []).map((failure) => `probe-path-persistent-failure:${failure.lane}:${failure.path}`),
    ...(probePathFailureEvidenceUnavailable ? ["probe-path-streak-unavailable"] : []),
  ])];
  const quality = probePathFailureReasons.length > 0
    ? { degraded: true, reasons: probePathFailureReasons }
    : null;
  const planes = {
    internal: floorPlaneStatus(internalSummary, "internal"),
    external: floorPlaneStatus(externalSummary, "external"),
  };
  const probeRotation = {
    bucket: probeSelection.rotationBucket,
    bucketCount: probeSelection.rotationBucketCount,
    fullSweepWindowSec: probeSelection.fullSweepWindowSec,
    deepProbeCount: probeSelection.deepProbeCount,
    selectedDeepProbeCount: probeSelection.selectedDeepProbeCount,
  };
  const probeSummary = {
    timestamp: now,
    status: probeStatus,
    sampleCount,
    passCount,
    failCount,
    p95LatencyMs,
  } satisfies StatusProbeSummary;

  await options.reportProgress?.({ stage: "probe-persistence" });
  const probePersistenceSucceeded = await writeStatusProbeRun(db, now, {
    status: probeSummary.status,
    sampleCount: probeSummary.sampleCount,
    passCount: probeSummary.passCount,
    failCount: probeSummary.failCount,
    p95LatencyMs: probeSummary.p95LatencyMs ?? 0,
    details: {
      failed: probes
        .filter((probe) => !probe.ok)
        .slice(0, 10)
        .map(toProbeRow),
      bootstrapMisses: bootstrapMisses.map((probe) => ({
        path: probe.path,
        status: probe.status,
        latencyMs: probe.latencyMs,
      })),
      latencySummary,
      slowestProbes,
      planes,
      internalExternalDiscrepancy,
      probeRotation,
      persistentProbeFailures: persistentProbeFailures?.map(({ plane, lane, origin, path, failStreak, lastProbedAt }) => ({
        plane,
        lane,
        origin,
        path,
        failStreak,
        lastProbedAt,
      })) ?? null,
      probePathFailureStreakThreshold: STATUS_PROBE_THRESHOLDS.persistentFailSweeps,
      ...(probePathFailureEvidenceUnavailable
        ? { probePathFailureStreakUnavailableReason: "probe-path-streak-unavailable" }
        : {}),
      probeBaseUrl: probeBaseUrl.origin,
      probeMode,
    },
  }, onOutputIssue("status_probe_runs"));

  await options.reportProgress?.({ stage: "raw-status" });
  // One assessment feeds the operator verdict and the public projection. A
  // second one used to race the supplement reads, and its database check
  // failed where the first had passed seconds earlier (2026-11-03..11).
  const publicHealthAssessment = await assessPublicHealth(db, assessedAt, { logPrefix: "status-self-check" });
  const loadCachedStablecoins = createLazyStablecoinsCacheLoader(db);
  const raw = await computeRawStatus(db, assessedAt, undefined, publicHealthAssessment, {
    loadStablecoinsCache: loadCachedStablecoins,
  });
  let statusStateReadFailed = false;
  // A proven failed read holds the operator state (ADR-42); a failed database check freezes it.
  const operatorHeld = raw.dbHealthy === false ? "frozen" as const : (raw.confirmedReadFailures?.length ?? 0) > 0;
  const persistedStatus = await reconcileStatusState(db, assessedAt, raw.rawOverallStatus, raw.confidence, raw.causes.overall,
    (issue) => {
      onOutputIssue("status_state")(issue);
      if (issue.code === "status_state_read_failed") statusStateReadFailed = true;
    }, operatorHeld);
  const { effectiveStatus, persistenceSucceeded: statusPersistenceSucceeded } = persistedStatus;
  const cloudflareD1StatusBindings = options.cloudflareD1StatusBindings
    ?? (options.d1StatusConfig
      ? {
          CLOUDFLARE_ACCOUNT_ID: options.d1StatusConfig.accountId,
          CLOUDFLARE_D1_STATUS_API_TOKEN: options.d1StatusConfig.apiToken,
          CLOUDFLARE_D1_DATABASE_ID: options.d1StatusConfig.databaseId,
        }
      : undefined);
  await options.reportProgress?.({ stage: "status-supplements" });
  const supplements = await loadStatusSupplements(
    db,
    assessedAt,
    raw.crons,
    options.coingeckoApiKey,
    cloudflareD1StatusBindings,
    options.workerCanaryMode ?? "off",
    { loadStablecoinsCache: loadCachedStablecoins },
  );
  await options.reportProgress?.({ stage: "snapshot-publication" });
  // A failed database check read nothing, so it is an unreadable evaluation,
  // not a public verdict: the published state and snapshot are held (R2) and
  // `evidenceReadFailures` names the failure for operators.
  const publicHealthBody = publicHealthAssessment.dbHealthy
    ? buildPublicHealthResponse(publicHealthAssessment, assessedAt)
    : null;
  const publicStatus = publicHealthBody
    ? await reconcilePublicStatusState(db, assessedAt, publicHealthBody, onOutputIssue("status_state:public"), {
      statusExcludingCacheFreshness: publicHealthAssessment.statusExcludingCacheFreshness,
      statusExcludingCacheEvidence: publicHealthAssessment.statusExcludingCacheEvidence,
    })
    : null;
  if (publicStatus && !publicStatus.persistenceSucceeded) failedOutputs.add("status_state:public");
  const rawSnapshotPersistenceSucceeded = await writeStatusRawSnapshot(db, assessedAt, raw, { supplements });
  // The public snapshot shares the public state batch; an unread row writes nothing.
  const publicStateReadFailed = publicStatus?.stateReadFailed === true;
  const publicHealthSnapshotPersistenceSucceeded = publicStatus && !publicStateReadFailed
    ? publicStatus.persistenceSucceeded && !publicStatus.superseded : null;
  // An unreadable status_state cannot establish effective-vs-raw divergence.
  // The raw fallback is not the persisted authority, so observing it would
  // overwrite a real streak with an invented in-sync/zero verdict. A held plane
  // (ADR-42) counts only a transport (held operator) or probe (held body) status
  // worse than the operator status; anything else is no observation.
  const worseThanOperator = (status: StatusHealthValue) => getStatusSeverity(status) > getStatusSeverity(effectiveStatus)
    && hasDivergence(effectiveStatus, { ...probeSummary, status }, assessedAt) ? true : null;
  const discrepancyObserved = statusStateReadFailed ? false
    // Transport evidence: the aggregate plus confirmed per-path HTTP failures, never health semantics.
    : operatorHeld !== false ? worseThanOperator(persistentProbeFailures?.length ? maxProbeStatus(transportStatus, "degraded") : transportStatus)
      : probes.some((probe) => probe.error === "reported-held") ? worseThanOperator(probeSummary.status)
        : hasDivergence(effectiveStatus, probeSummary, assessedAt);

  const discrepancyState = statusStateReadFailed
    ? { consecutiveDivergent: null, consecutiveProbeFailures: null, persistenceSucceeded: false }
    : await updateDiscrepancyObservation(db, assessedAt, discrepancyObserved, hasProbeFailure,
      onOutputIssue("status_discrepancy_state"));
  const discrepancy = buildDiscrepancy(
    statusStateReadFailed ? null : effectiveStatus,
    probeSummary,
    assessedAt,
    discrepancyState.consecutiveDivergent,
    "status-unreadable",
  );
  if (!probePersistenceSucceeded) failedOutputs.add("status_probe_runs");
  if (!statusPersistenceSucceeded) failedOutputs.add("status_state");
  if (!rawSnapshotPersistenceSucceeded) failedOutputs.add("status:raw-snapshot:v1");
  if (!discrepancyState.persistenceSucceeded) failedOutputs.add("status_discrepancy_state");
  // `raw.evidenceReadFailures` already names this run's public-health reads.
  const evidenceReadFailures = [...new Set([
    ...(raw.dbHealthy === false ? ["db-unavailable"] : []),
    ...(raw.evidenceReadFailures ?? []),
    ...Object.values(supplements.sectionErrors).flatMap((error) => error ? [error.code] : []),
  ])];
  const evidenceReadFailed = evidenceReadFailures.length > 0;
  // The proven subset; it holds the operator state.
  const confirmedReadFailures = [...new Set([
    ...(raw.dbHealthy === false ? ["db-unavailable"] : []),
    ...(raw.confirmedReadFailures ?? []),
  ])];
  const unreadablePublicSections = publicHealthBody ? classifyUnreadablePublicSections(publicHealthBody) : [];
  const heldPublicComponents = publicStatus && !publicStateReadFailed
    ? publicStatus.projection.components.filter((component) => component.held).map((component) => component.id) : [];
  const executionFailed = sampleCount === 0 || failCount > 0 || transportStatus !== "healthy";
  const reason = failedOutputs.size > 0 ? "status-self-check-persistence-failed"
    : evidenceReadFailed ? "status-self-check-evidence-read-failed"
      : executionFailed ? (failCount === 0 && passCount > 0 ? "probe-latency-exceeded" : "probe-execution-failed") : null;

  return {
    status: reason ? "degraded" : "ok",
    itemCount: sampleCount,
    metadata: JSON.stringify({
      d1Cost: d1Cost.snapshot(),
      // A held public evaluation published no public snapshot this run.
      outputPublishedAt: failedOutputs.size === 0 && publicHealthBody && !publicStatus?.superseded ? now : null,
      failedOutputs: [...failedOutputs],
      ...(failedOutputReads.size > 0 ? { failedOutputReads: [...failedOutputReads] } : {}),
      evidenceReadFailures,
      confirmedReadFailures,
      ...(raw.reserveCompositionQueryErrorClass
        ? { reserveCompositionQueryErrorClass: raw.reserveCompositionQueryErrorClass } : {}),
      ...(unreadablePublicSections.length > 0 ? { unreadablePublicSections } : {}),
      ...(heldPublicComponents.length > 0 ? { heldPublicComponents } : {}),
      ...(operatorHeld ? { operatorStatusHeld: operatorHeld } : {}),
      ...(reason ? { reason } : {}),
      ...(semanticStatus == null ? { semanticStatusReason: "probe-semantic-evidence-unavailable" } : {}),
      sampleCount,
      passCount,
      failCount,
      p95LatencyMs,
      latencySummary,
      probeStatus,
      probePathFailureStreakPersistenceSucceeded: pathFailureUpdate.persistenceSucceeded,
      ...(quality ? { quality } : {}),
      transportStatus,
      semanticStatus,
      rawOverallStatus: raw.rawOverallStatus,
      // An unreadable global row has no effective status; the raw fallback is not it.
      effectiveStatus: statusStateReadFailed ? null : effectiveStatus,
      probePersistenceSucceeded,
      statusPersistenceSucceeded,
      rawSnapshotPersistenceSucceeded,
      publicHealthSnapshotPersistenceSucceeded,
      ...(!publicHealthBody ? { publicStatusHeldReason: "db-unavailable" }
        : publicStateReadFailed ? { publicStatusHeldReason: "public-state-read-failed" } : {}),
      // A newer generation's row was already written: this run published nothing, and did not fail.
      ...(publicStatus?.superseded ? { publicStatusSuperseded: true } : {}),
      discrepancyPersistenceSucceeded: discrepancyState.persistenceSucceeded,
      discrepancy,
      discrepancyStreak: discrepancyState.consecutiveDivergent,
      probePlanes: planes,
      internalExternalDiscrepancy,
      slowestProbes,
      probeFreshnessWarnings: [...probes, ...(siteDataProbe ? [siteDataProbe] : [])]
        .flatMap(({ plane, path, freshnessWarning }) => freshnessWarning ? [{ plane, path, warning: freshnessWarning }] : []),
      siteDataProbe: siteDataProbe ? { ...toProbeRow(siteDataProbe), ok: siteDataProbe.ok } : { reason: "site-data-probe-not-run" },
      probeRotation,
      probeBaseUrl: probeBaseUrl.origin,
      probeMode,
      probeFailureStreak: discrepancyState.consecutiveProbeFailures,
      freshnessDiagnostics: raw.freshnessDiagnostics,
      d1CapacityMonitoring,
      d1TableGrowthMonitoring,
    }),
  };
}
