#!/usr/bin/env node

import { appendFileSync, readFileSync } from "node:fs";
import { mintSiteSessionToken, SITE_DATA_PROXY_SECRET_HEADER, SITE_SESSION_HEADER } from "../../shared/lib/site-session-token.ts";
import { getCircuitScope } from "../../shared/lib/circuit-sources.ts";
import { isRecord } from "../../shared/lib/type-guards.ts";

import {
  POST_DEPLOY_ROUTE_SWEEP_CONCURRENCY,
  POST_DEPLOY_ROUTE_SWEEP_DEADLINE_MS,
  POST_DEPLOY_ROUTE_SWEEP_PATHS,
  POST_DEPLOY_ROUTE_SWEEP_TIMEOUT_MS,
  POST_DEPLOY_ROUTE_WARMUP_PATHS,
  POST_DEPLOY_ROUTE_WARMUP_TIMEOUT_MS,
  type PostDeployAcceptanceOutcome,
  type PostDeployProbe,
  type PostDeployRouteProbe,
  selectPostDeployProbes,
  summarizePostDeployAcceptance,
  summarizePostDeployRouteSweep,
} from "../lib/post-deploy-acceptance.mts";
import { isSuccessorCommit } from "./verify-worker-deployment.ts";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { successfulReceipt, validateId } from "../lib/cloudflare-api.ts";
import { collectWorkerHttpProbes, fetchJsonProbe } from "../lib/worker-http-probes.mts";

export const PAGES_SHELL_URL = "https://stablecoin-dashboard.pages.dev";
export const WORKER_API_URL = "https://api.pharos.watch";
const WORKER_HEALTH_URL = `${WORKER_API_URL}/api/health`;

async function readProbeJson(
  url: string,
  headers: Record<string, string>,
  request: typeof fetch,
  redactedErrorLabel?: string,
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await request(url, { headers, signal: AbortSignal.timeout(30_000), redirect: "error" });
  } catch (error) {
    if (redactedErrorLabel) throw new Error(`${redactedErrorLabel} request failed`);
    throw error;
  }
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok || !isRecord(payload)) throw new Error(`Invalid probe response (HTTP ${response.status})`);
  return payload;
}

/** List once. Missing queues or incomplete evidence block D1 mutation. */
export async function verifyDeployQueues(env: NodeJS.ProcessEnv, request = fetch) {
  const account = env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const token = env.CLOUDFLARE_API_TOKEN?.trim();
  if (!account || !token) throw new Error("Queue preflight requires Cloudflare account and token");
  const validatedAccount = validateId(account);
  const { publicWorker, heavyWorker } = JSON.parse(readFileSync(new URL("./cloudflare-account-state-manifest.json", import.meta.url), "utf8"));
  const required = [publicWorker.queue.queue_name, heavyWorker.v9QueueName].flatMap(name => [name, `${name}-dlq`]);
  const payload = await readProbeJson(
    `https://api.cloudflare.com/client/v4/accounts/${validatedAccount}/queues?per_page=500`,
    { Authorization: `Bearer ${token}` },
    request,
    "Cloudflare queue list",
  );
  if (!successfulReceipt(payload) || !Array.isArray(payload.result)) {
    throw new Error("Cloudflare queue list unavailable");
  }
  if ("result_info" in payload && payload.result_info !== undefined) {
    const resultInfo = payload.result_info;
    if (!isRecord(resultInfo)) {
      throw new Error("Cloudflare queue list returned malformed pagination metadata");
    }
    const readOptionalInt = (field: string): number | undefined => {
      const value = resultInfo[field];
      if (value === undefined) return undefined;
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
        throw new Error(`Cloudflare queue list returned malformed result_info.${field}`);
      }
      return value;
    };
    const page = readOptionalInt("page");
    const totalPages = readOptionalInt("total_pages");
    const count = readOptionalInt("count");
    const totalCount = readOptionalInt("total_count");
    readOptionalInt("per_page");
    const rawCursor = resultInfo.cursor;
    if (rawCursor !== undefined && rawCursor !== null && typeof rawCursor !== "string") {
      throw new Error("Cloudflare queue list returned malformed result_info.cursor");
    }
    const cursor = typeof rawCursor === "string" ? rawCursor.trim() : "";
    if (
      (page !== undefined && page !== 1)
      || (totalPages !== undefined && totalPages !== 1)
      || (totalCount !== undefined && totalCount !== payload.result.length)
      || (count !== undefined && count !== payload.result.length)
      || cursor.length > 0
    ) {
      throw new Error("Cloudflare queue list was truncated or inconsistent across pages");
    }
  }
  const names = new Set(payload.result.filter(isRecord).map(row => row.queue_name));
  const missing = required.filter(name => !names.has(name));
  if (missing.length) throw new Error(`Required queues absent from Cloudflare response: ${missing.join(", ")}`);
  console.log(`Verified queues: ${required.join(", ")}`);
}

export async function checkSiteApiCanary(env: NodeJS.ProcessEnv, request = fetch) {
  const secret = env.SITE_API_SHARED_SECRET?.trim();
  const key = env.SITE_SESSION_SIGNING_KEY?.trim();
  if (!secret || !key) {
    console.log("::notice::site-api skipped (site credentials unavailable)");
    return;
  }
  const { siteApiOrigin } = JSON.parse(readFileSync(new URL("../../shared/lib/runtime-origins.json", import.meta.url), "utf8"));
  const token = await mintSiteSessionToken({ key, kind: "automation", nowSec: Math.floor(Date.now() / 1000) });
  if (!token) throw new Error("Empty site session token");
  const data = await readProbeJson(`${siteApiOrigin}/api/stablecoins`, {
    Accept: "application/json",
    [SITE_SESSION_HEADER]: token,
    [SITE_DATA_PROXY_SECRET_HEADER]: secret,
  }, request);
  if (!Array.isArray(data.peggedAssets) || !data.peggedAssets.length) {
    throw new Error("Invalid site-api stablecoins response");
  }
}

const healthOptions = { apiUrl: WORKER_API_URL, timeoutMs: 10_000, noCache: true };

function stringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === "string" && item.trim());
}

// Only these warning families carry lists. Other warnings may contain prose with commas.
const LIST_WARNINGS = new Set([
  "active-price-coverage-incomplete", "active-price-coverage-critical-duration",
  "stablecoin-publication-incomplete", "publication-incomplete",
  "cache-quality", "cache-quality-degraded", "cache-quality-unknown",
  "cache-freshness", "cache-freshness-query-failed",
]);

const COMPONENT_LIST_REASON_RE = /^(cache:[^:]+:quality:(?:incomplete-expected-fx-coverage|fx-source-provenance-unknown)):(.+)$/;
const CACHE_QUALITY_LIST_PREFIX_RE = /^(fx-rates:(?:incomplete-expected-fx-coverage|fx-source-provenance-unknown)):(.+)$/;

function addCsvItems(prefix: string, rawList: string, causes: Set<string>): boolean {
  const items = rawList.split(",");
  for (const item of items) {
    const trimmed = item.trim();
    if (!trimmed) return false;
    causes.add(`${prefix}:${trimmed}`);
  }
  return true;
}

function addCacheQualityItems(family: string, rawList: string, causes: Set<string>): boolean {
  let activePrefix: string | null = null;
  for (const item of rawList.split(",")) {
    const trimmed = item.trim();
    if (!trimmed) return false;
    const listPrefix = CACHE_QUALITY_LIST_PREFIX_RE.exec(trimmed);
    if (listPrefix) {
      const firstId = listPrefix[2].trim();
      if (!firstId) return false;
      activePrefix = listPrefix[1];
      causes.add(`${family}:${activePrefix}:${firstId}`);
      continue;
    }
    if (activePrefix && !trimmed.includes(":")) {
      causes.add(`${family}:${activePrefix}:${trimmed}`);
      continue;
    }
    activePrefix = null;
    causes.add(`${family}:${trimmed}`);
  }
  return true;
}

function addNormalizedFxWarning(body: string, causes: Set<string>): boolean {
  const clauses = body.split("; ").map((part) => part.trim()).filter(Boolean);
  if (clauses.length === 0) return false;
  for (const clause of clauses) {
    if (/^using cached fallback FX rates \(\d+ consecutive runs?\)$/.test(clause)) {
      causes.add("fx-rates:cached-fallback");
      continue;
    }
    const intraday = /^(\S+) intraday reference is \d+h old$/.exec(clause);
    if (intraday) {
      causes.add(`fx-rates:intraday-reference-aged:${intraday[1]}`);
      continue;
    }
    const businessDaily = /^(\S+) business-daily reference is \d+ publish(?:es)? behind \(latest \d{4}-\d{2}-\d{2}, expected \d{4}-\d{2}-\d{2}\)$/.exec(clause);
    if (businessDaily) {
      causes.add(`fx-rates:business-daily-reference-behind:${businessDaily[1]}`);
      continue;
    }
    const daily = /^(\S+) calendar-daily reference is \d+ days? behind \(latest \d{4}-\d{2}-\d{2}, expected \d{4}-\d{2}-\d{2}\)$/.exec(clause);
    if (daily) {
      causes.add(`fx-rates:calendar-daily-reference-behind:${daily[1]}`);
      continue;
    }
    const metadata = /^FX metadata ([^:]+): no verifiable source provenance for \d+ rates?$/.exec(clause);
    if (metadata) {
      causes.add(`fx-rates:metadata-${metadata[1].trim()}`);
      continue;
    }
    const provenance = /^source provenance unknown for (.+)$/.exec(clause);
    if (provenance) {
      if (!addCsvItems("fx-rates:source-provenance-unknown", provenance[1], causes)) return false;
      continue;
    }
    const missing = /^missing expected FX rates: (.+)$/.exec(clause);
    if (missing) {
      if (!addCsvItems("fx-rates:missing-expected-fx-rates", missing[1], causes)) return false;
      continue;
    }
    causes.add(`fx-rates:${clause}`);
  }
  return true;
}

// The component lists only a sample of source keys. Its count is distinct providers,
// so multiple open keys can contribute to the same provider.
function addOpenCircuits(circuits: unknown, reason: string, causes: Set<string>): boolean {
  const match = /^upstream-circuits-open:([1-9]\d*):/.exec(reason);
  if (!match || !isRecord(circuits)) return false;
  let open = 0;
  for (const [key, circuit] of Object.entries(circuits)) {
    if (getCircuitScope(key) !== "source-wide") continue;
    if (!key.trim() || !isRecord(circuit)) return false;
    if (circuit.state === "closed" || circuit.state === "half-open") continue;
    if (circuit.state !== "open") return false;
    causes.add(`data-refresh:upstream-circuit-open:${key}`);
    open++;
  }
  return open >= Number(match[1]);
}

// Compare stable cause identifiers, never response clocks, ages or human summaries.
function healthSnapshot(payload: unknown) {
  if (!payload || typeof payload !== "object" || !("status" in payload)) return null;
  const { status } = payload;
  if (status !== "healthy" && status !== "degraded" && status !== "stale") return null;
  const warnings = "warnings" in payload ? payload.warnings : [];
  if (!stringList(warnings)) return null;
  const causes = new Set<string>();
  for (const warning of warnings) {
    if (warning.startsWith("fx-rates:")) {
      if (!addNormalizedFxWarning(warning.slice("fx-rates:".length), causes)) return null;
      continue;
    }
    const colon = warning.indexOf(":");
    const family = warning.slice(0, colon);
    if (colon < 0 || !LIST_WARNINGS.has(family)) {
      causes.add(warning);
      continue;
    }
    const added = family === "cache-quality-degraded"
      ? addCacheQualityItems(family, warning.slice(colon + 1), causes)
      : addCsvItems(family, warning.slice(colon + 1), causes);
    if (!added) return null;
  }
  if ("components" in payload) {
    if (!Array.isArray(payload.components)) return null;
    const pricesOperational = payload.components.find(component => component?.id === "stablecoin-data")?.state === "operational";
    if (pricesOperational) {
      for (const cause of causes) if (cause.startsWith("active-price-coverage-incomplete:")) causes.delete(cause);
    }
    for (const component of payload.components) {
      if (typeof component?.id !== "string" || !stringList(component.reasons)) return null;
      for (const reason of component.reasons) {
        if (pricesOperational && component.id === "stablecoin-data" && reason === "price-coverage-incomplete:asset-scoped") continue;
        if (component.id === "data-refresh" && reason.startsWith("upstream-circuits-open:")) {
          if (!("circuits" in payload) || !addOpenCircuits(payload.circuits, reason, causes)) return null;
          continue;
        }
        const listReason = COMPONENT_LIST_REASON_RE.exec(reason);
        if (listReason) {
          if (!addCsvItems(`${component.id}:${listReason[1]}`, listReason[2], causes)) return null;
          continue;
        }
        causes.add(`${component.id}:${reason}`);
      }
    }
  }
  return { status, warnings: [...causes] };
}

export interface PostDeployProbeReport extends PostDeployProbe {
  detail: string;
  outcome: PostDeployAcceptanceOutcome;
}

export interface PostDeployAcceptanceRun {
  acceptance: { outcome: PostDeployAcceptanceOutcome; reason: string; failureKind?: "deployment" | "operational" };
  exitCode: number;
  probes: PostDeployProbeReport[];
  summary: string;
}

export interface PostDeployAcceptanceDependencies {
  collectWorkerProbes?: typeof collectWorkerHttpProbes;
  fetchJson?: typeof fetchJsonProbe;
  sleep?: (ms: number) => Promise<void>;
}

const POST_DEPLOY_RETRY_AFTER_CAP_MS = 10_000;
const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface RouteProbeAttempt extends PostDeployRouteProbe {
  retryAfterSec?: number | null;
}

/**
 * Warm-up shares the 105-second start deadline. The timed sweep runs at most
 * four GETs in flight, ten seconds per attempt, with one retry for a 5xx or
 * transport error. Routes that miss the deadline are reported as `sweep-not-run`.
 */
async function collectRouteSweepProbes(
  fetchJson: typeof fetchJsonProbe,
  apiKey: string,
  sleep: (ms: number) => Promise<void>,
): Promise<PostDeployRouteProbe[]> {
  const results: PostDeployRouteProbe[] = new Array(POST_DEPLOY_ROUTE_SWEEP_PATHS.length);
  const deadlineAt = Date.now() + POST_DEPLOY_ROUTE_SWEEP_DEADLINE_MS;
  const probeArgs = {
    apiUrl: WORKER_API_URL,
    apiKey,
    noCache: true,
  };
  async function probe(path: string, timeoutMs = POST_DEPLOY_ROUTE_SWEEP_TIMEOUT_MS): Promise<RouteProbeAttempt> {
    try {
      const { status, error, retryAfterSec } = await fetchJson({ ...probeArgs, timeoutMs }, path);
      return { path, status, ...(error ? { error } : {}), ...(retryAfterSec != null ? { retryAfterSec } : {}) };
    } catch (error) {
      return { path, status: 0, error: error instanceof Error ? error.message : String(error) };
    }
  }
  const toRouteProbe = (attempt: RouteProbeAttempt, retried?: boolean): PostDeployRouteProbe => ({
    path: attempt.path,
    status: attempt.status,
    ...(attempt.error ? { error: attempt.error } : {}),
    ...(retried ? { retried: true } : {}),
  });

  await Promise.all(POST_DEPLOY_ROUTE_WARMUP_PATHS.map((path) => probe(path, POST_DEPLOY_ROUTE_WARMUP_TIMEOUT_MS)));
  let nextIndex = 0;

  const worker = async (): Promise<void> => {
    while (true) {
      const index = nextIndex++;
      const path = POST_DEPLOY_ROUTE_SWEEP_PATHS[index];
      if (path === undefined) return;
      if (Date.now() >= deadlineAt) {
        results[index] = { path, status: 0, error: "sweep-deadline-exceeded" };
        continue;
      }
      const first = await probe(path);
      const retryable = first.status === 0 || (first.status >= 500 && first.status <= 599);
      if (retryable && Date.now() < deadlineAt) {
        if (first.status === 503 && first.retryAfterSec != null && first.retryAfterSec > 0) {
          const waitMs = Math.min(first.retryAfterSec * 1000, Math.max(0, deadlineAt - Date.now()), POST_DEPLOY_RETRY_AFTER_CAP_MS);
          if (waitMs > 0) await sleep(waitMs);
        }
        if (Date.now() < deadlineAt) {
          results[index] = toRouteProbe(await probe(path), true);
          continue;
        }
      }
      results[index] = toRouteProbe(first);
    }
  };

  await Promise.all(
    Array.from(
      { length: Math.min(POST_DEPLOY_ROUTE_SWEEP_CONCURRENCY, POST_DEPLOY_ROUTE_SWEEP_PATHS.length) },
      worker,
    ),
  );
  return results;
}

/**
 * Read-only acceptance evidence for the surfaces that finished deploying. Every
 * probe is a GET: this job never mutates production and never rolls back, so a
 * failed probe only marks the release for operator assessment.
 */
const PAGES_SAME_SHA_POLL_ATTEMPTS = 6;
const PAGES_SAME_SHA_POLL_DELAY_MS = 5_000;

function parsePositiveRunInt(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^[1-9]\d*$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

export async function runPostDeployAcceptance({
  collectWorkerProbes = collectWorkerHttpProbes,
  fetchJson = fetchJsonProbe,
  sleep = defaultSleep,
  pagesDeployed = false,
  workerDeployed = false,
  expectedPagesCommit,
  expectedPagesRunId,
  expectedPagesRunAttempt,
  requirePagesRunIdentity = false,
  requirePagesRefreshComplete = false,
  expectedWorkerVersion,
  observedWorkerVersion,
  expectedHeavyWorkerVersion,
  observedHeavyWorkerVersion,
  preDeployHealth,
  workerSupersededBy,
  heavySupersededBy,
  apiKey,
}: PostDeployAcceptanceDependencies & {
  pagesDeployed?: boolean;
  workerDeployed?: boolean;
  expectedPagesCommit?: string;
  expectedPagesRunId?: string;
  expectedPagesRunAttempt?: string;
  requirePagesRunIdentity?: boolean;
  requirePagesRefreshComplete?: boolean;
  expectedWorkerVersion?: string;
  observedWorkerVersion?: string;
  expectedHeavyWorkerVersion?: string;
  observedHeavyWorkerVersion?: string;
  preDeployHealth?: unknown;
  workerSupersededBy?: string;
  heavySupersededBy?: string;
  apiKey?: string;
} = {}): Promise<PostDeployAcceptanceRun> {
  const probes = selectPostDeployProbes({ pagesDeployed, workerDeployed });
  const identityFailures: string[] = [];
  const operationalFailures: string[] = [];
  const superseded = new Set<string>();
  if (workerDeployed && expectedHeavyWorkerVersion && observedHeavyWorkerVersion && heavySupersededBy) {
    superseded.add(`heavy Worker by ${heavySupersededBy}`);
  } else if (workerDeployed && (expectedHeavyWorkerVersion !== undefined || observedHeavyWorkerVersion !== undefined)
    && (!expectedHeavyWorkerVersion || observedHeavyWorkerVersion !== expectedHeavyWorkerVersion)) {
    identityFailures.push("heavy worker active version");
  }

  // Independent reads start together. Promise.all retains registry order;
  // per-probe metadata is collected sequentially afterward for deterministic reason strings.
  interface ProbeBranchResult {
    report: PostDeployProbeReport;
    identityFailure?: string;
    operationalFailure?: string;
    supersededBy?: string;
  }
  const branchResults = await Promise.all(probes.map(async (probe): Promise<ProbeBranchResult> => {
    if (probe.id === "pages-shell") {
      const expectedRunIdNum = parsePositiveRunInt(expectedPagesRunId);
      const expectedRunAttemptNum = parsePositiveRunInt(expectedPagesRunAttempt);
      const requireRunMatch = requirePagesRunIdentity || expectedPagesRunId !== undefined || expectedPagesRunAttempt !== undefined;
      const expectedIdentityValid = !requireRunMatch || (expectedRunIdNum !== null && expectedRunAttemptNum !== null);
      const maxAttempts = requireRunMatch && expectedIdentityValid ? PAGES_SAME_SHA_POLL_ATTEMPTS : 1;

      let response = await fetchJson({ apiUrl: PAGES_SHELL_URL, noCache: true, timeoutMs: 10_000 }, "/__pharos_release.json");
      let releaseCommit: unknown;
      let releaseRunId: unknown;
      let releaseRunAttempt: unknown;
      let releaseRefreshComplete: unknown;
      let sameShaOlder = false;
      let sameShaNewer = false;

      const inspectReleasePayload = () => {
        const record =
          response.payload && typeof response.payload === "object" && !Array.isArray(response.payload)
            ? (response.payload as Record<string, unknown>)
            : null;
        releaseCommit = record?.commit;
        releaseRunId = record?.runId;
        releaseRunAttempt = record?.runAttempt;
        releaseRefreshComplete = record?.refreshComplete;
        sameShaOlder = false;
        sameShaNewer = false;

        if (!response.ok || !expectedPagesCommit || releaseCommit !== expectedPagesCommit || !requireRunMatch || !expectedIdentityValid) {
          return;
        }
        const liveRunIdNum = parsePositiveRunInt(releaseRunId);
        const liveRunAttemptNum = parsePositiveRunInt(releaseRunAttempt);
        if (expectedRunIdNum !== null && expectedRunAttemptNum !== null && liveRunIdNum !== null) {
          if (liveRunIdNum > expectedRunIdNum) {
            sameShaNewer = true;
          } else if (liveRunIdNum < expectedRunIdNum) {
            sameShaOlder = true;
          } else if (liveRunAttemptNum !== null) {
            if (liveRunAttemptNum > expectedRunAttemptNum) sameShaNewer = true;
            else if (liveRunAttemptNum < expectedRunAttemptNum) sameShaOlder = true;
          }
        }
      };

      inspectReleasePayload();
      for (let attempt = 1; sameShaOlder && attempt < maxAttempts; attempt += 1) {
        await sleep(PAGES_SAME_SHA_POLL_DELAY_MS);
        response = await fetchJson({ apiUrl: PAGES_SHELL_URL, noCache: true, timeoutMs: 10_000 }, "/__pharos_release.json");
        inspectReleasePayload();
      }

      const commitMatches = typeof expectedPagesCommit === "string"
        && expectedPagesCommit.length > 0
        && releaseCommit === expectedPagesCommit;
      const newerCommit = expectedIdentityValid && response.ok && isSuccessorCommit(expectedPagesCommit, releaseCommit);
      const runIdentityMatches = !requireRunMatch || (
        expectedIdentityValid
        && expectedRunIdNum !== null
        && expectedRunAttemptNum !== null
        && parsePositiveRunInt(releaseRunId) === expectedRunIdNum
        && parsePositiveRunInt(releaseRunAttempt) === expectedRunAttemptNum
      );
      const refreshSatisfied = !requirePagesRefreshComplete || releaseRefreshComplete === true;

      let outcome: PostDeployAcceptanceOutcome;
      let identityFailure: string | undefined;
      let operationalFailure: string | undefined;
      let supersededBy: string | undefined;
      if (!expectedIdentityValid) {
        identityFailure = "pages-shell expected release identity";
        outcome = "failed";
      } else if (newerCommit) {
        supersededBy = `Pages by ${String(releaseCommit)}`;
        outcome = "superseded";
      } else if (sameShaNewer) {
        supersededBy = `Pages by ${String(releaseCommit)} (run ${String(releaseRunId)}#${String(releaseRunAttempt ?? "?")})`;
        outcome = "superseded";
      } else if (!response.ok || !commitMatches || !runIdentityMatches) {
        identityFailure = "pages-shell release marker";
        outcome = "failed";
      } else if (!refreshSatisfied) {
        operationalFailure = "pages-shell refresh incomplete";
        outcome = "failed";
      } else {
        outcome = "passed";
      }

      const runDetail = requireRunMatch
        ? ` run ${String(releaseRunId ?? "<missing>")}#${String(releaseRunAttempt ?? "<missing>")}`
          + (requirePagesRefreshComplete ? ` (refreshComplete=${String(releaseRefreshComplete ?? "<missing>")})` : "")
        : "";
      return {
        report: {
          ...probe,
          detail: `GET ${response.url} returned ${response.status}; release commit ${String(releaseCommit ?? "<missing>")}${runDetail}.`,
          outcome,
        },
        identityFailure,
        operationalFailure,
        supersededBy,
      };
    }

    if (probe.id === "worker-health") {
      const { health } = await collectWorkerProbes(healthOptions, { includeHealth: true });
      const current = healthSnapshot(health?.payload);
      const baseline = healthSnapshot(preDeployHealth);
      const healthState = current?.status;
      const warningList = current?.warnings ?? [];
      const added = warningList.filter(cause => !baseline?.warnings.includes(cause));
      const newer = Boolean(expectedWorkerVersion && observedWorkerVersion && workerSupersededBy);
      const identityMatches = !!expectedWorkerVersion && observedWorkerVersion === expectedWorkerVersion;
      const supersededBy = newer ? `public Worker by ${workerSupersededBy}` : undefined;
      const identityFailure = !newer && !identityMatches ? "worker active version" : undefined;
      // Healthy responses can carry asset-scoped and cache-quality notices. An
      // impaired response needs evidence of both prior impact and matching causes.
      const accepted = health?.ok && current && (healthState === "healthy" ||
        (baseline && baseline.status !== "healthy" && warningList.length > 0 && !added.length &&
          (healthState !== "stale" || baseline.status === "stale")));
      const operationalFailure = !accepted
        ? `worker-health: ${String(healthState ?? "unreadable")} (HTTP ${health?.status ?? 0})`
          + (added.length ? `; new or unverified: ${added.join("; ")}` : "")
        : undefined;
      return {
        report: {
          ...probe,
          detail: `GET ${health?.url ?? WORKER_HEALTH_URL} returned ${health?.status ?? 0}`
            + (healthState ? ` (${String(healthState)});` : ";")
            + ` active version ${observedWorkerVersion ?? "<missing>"}.`
            + (warningList.length ? ` Warnings: ${warningList.join(", ")}` : "")
            + (baseline ? ` Baseline: ${baseline.status}. New: ${added.join(", ") || "none"}.` : " Baseline unavailable."),
          outcome: newer ? "superseded" : accepted && identityMatches ? "passed" : "failed",
        },
        identityFailure,
        operationalFailure,
        supersededBy,
      };
    }

    if (probe.id === "worker-route-sweep") {
      if (!apiKey) {
        return {
          report: {
            ...probe,
            detail: "Skipped: PHAROS_API_KEY is not configured, so no public GET route was observed.",
            outcome: "failed",
          },
          operationalFailure: "worker-route-sweep: missing PHAROS_API_KEY",
        };
      }
      const sweep = summarizePostDeployRouteSweep(await collectRouteSweepProbes(fetchJson, apiKey, sleep));
      return {
        report: { ...probe, detail: sweep.detail, outcome: sweep.outcome },
        ...(sweep.outcome === "failed" ? { operationalFailure: `worker-route-sweep: ${sweep.detail}` } : {}),
      };
    }
    throw new Error(`Unknown deploy probe: ${probe.id}`);
  }));

  const results = branchResults.map((entry) => entry.report);
  for (const entry of branchResults) {
    if (entry.identityFailure) identityFailures.push(entry.identityFailure);
    if (entry.operationalFailure) operationalFailures.push(entry.operationalFailure);
    if (entry.supersededBy) superseded.add(entry.supersededBy);
  }

  const probeAcceptance = summarizePostDeployAcceptance(results);
  const acceptance: PostDeployAcceptanceRun["acceptance"] = identityFailures.length > 0
    ? { outcome: "failed", failureKind: "deployment", reason: `deployment acceptance failed: ${identityFailures.join("; ")}` }
    : operationalFailures.length > 0 && !workerSupersededBy
      ? { outcome: "failed", failureKind: "operational", reason: `activated; operational acceptance failed: ${operationalFailures.join("; ")}` }
      : superseded.size > 0
        ? { outcome: "superseded", reason: `Superseded: ${[...superseded].join(", ")}.` }
        : probeAcceptance;
  const summary = [
    "## Post-deploy operational acceptance",
    "",
    `- Outcome: ${acceptance.outcome}`,
    `- ${acceptance.reason}`,
    "- Scope: read-only GET probes only; no production mutation or automatic rollback.",
    "",
    "| Probe | Surface | Outcome | Evidence |",
    "| --- | --- | --- | --- |",
    ...results.map((result) => `| ${result.id} | ${result.surface} | ${result.outcome} | ${result.detail} |`),
    "",
  ].join("\n") + "\n";

  return {
    acceptance,
    exitCode: acceptance.outcome === "failed" ? 1 : 0,
    probes: results,
    summary,
  };
}

export async function runPostDeployAcceptanceCli(
  env: NodeJS.ProcessEnv = process.env,
  dependencies: PostDeployAcceptanceDependencies = {},
): Promise<number> {
  if (env.CAPTURE_PRE_DEPLOY_HEALTH === "true") {
    const { health } = await (dependencies.collectWorkerProbes ?? collectWorkerHttpProbes)(healthOptions);
    const baseline = health?.ok ? healthSnapshot(health.payload) : null;
    if (!baseline) console.warn("::warning::Pre-deploy health unavailable");
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `health=${JSON.stringify(baseline)}\n`);
    return 0;
  }
  const run = await runPostDeployAcceptance({
    ...dependencies,
    pagesDeployed: env.PAGES_DEPLOYED === "true",
    workerDeployed: env.WORKER_DEPLOYED === "true",
    preDeployHealth: env.PRE_DEPLOY_HEALTH ? JSON.parse(env.PRE_DEPLOY_HEALTH) : null,
    workerSupersededBy: env.WORKER_SUPERSEDED_BY,
    heavySupersededBy: env.HEAVY_SUPERSEDED_BY,
    expectedPagesCommit: env.EXPECTED_PAGES_COMMIT,
    expectedPagesRunId: env.EXPECTED_PAGES_RUN_ID,
    expectedPagesRunAttempt: env.EXPECTED_PAGES_RUN_ATTEMPT,
    requirePagesRunIdentity: env.REQUIRE_PAGES_RUN_IDENTITY === "true",
    requirePagesRefreshComplete: env.REQUIRE_PAGES_REFRESH_COMPLETE === "true",
    expectedWorkerVersion: env.EXPECTED_WORKER_VERSION,
    observedWorkerVersion: env.OBSERVED_WORKER_VERSION,
    expectedHeavyWorkerVersion: env.EXPECTED_HEAVY_WORKER_VERSION,
    observedHeavyWorkerVersion: env.OBSERVED_HEAVY_WORKER_VERSION,
    apiKey: env.PHAROS_API_KEY,
  });

  console.log(JSON.stringify({ probes: run.probes, acceptance: run.acceptance }, null, 2));
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `outcome=${run.acceptance.outcome}\n`);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, run.summary);
  return run.exitCode;
}

const usage = "Usage: run-post-deploy-acceptance [--queue-preflight | --site-api-canary]";
runDirectCli(import.meta.url, async () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), {
    options: { "queue-preflight": { type: "boolean" }, "site-api-canary": { type: "boolean" } },
    conflicts: [["queue-preflight", "site-api-canary"]],
  });
  if (writeCliHelpIfRequested(values, usage)) return;
  if (values["queue-preflight"]) return verifyDeployQueues(process.env);
  if (values["site-api-canary"]) return checkSiteApiCanary(process.env);
  process.exitCode = await runPostDeployAcceptanceCli();
}, { usage });
