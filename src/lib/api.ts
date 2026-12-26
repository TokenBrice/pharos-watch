import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { withPublicApiAcceptMarker } from "@/lib/api-request-policy";
import { isRecord } from "@shared/lib/type-guards";
import { assessFreshnessTimestamp } from "@shared/lib/api-freshness-age";
import type { ApiMetaEnvelope, SAFETY_SCORE_PUBLICATION_AGE_REASON } from "@pharos/contracts/api-meta";
import { ApiMetaLightSchema, warningOnlyMeta } from "@/lib/api-meta-light";
import type { StablecoinReservesResponse } from "@shared/types/live-reserves";
import type { SupplyHistoryPoint, SupplyObservationProvenance } from "@shared/types/supply";
import type { SafetyGrade } from "@shared/types/report-card-grade";
import type { ThreatBand } from "@shared/lib/classification";
import { buildRequestUrl } from "@/lib/api-url";
import type { StablecoinLiveSummary } from "@shared/types/stablecoin-live-summary";
import { formatSchemaLikeIssues, resolveSchemaLike, type SchemaLike, type SchemaLikeSource } from "@shared/lib/schema-like";
import { requestResponse } from "@/lib/request";
import { claimDataBootstrap } from "@/lib/data-bootstrap";
import { getSiteSessionGate, SITE_SESSION_CHECK_ENABLED } from "@/lib/site-session-gate";
import { SITE_SESSION_HINT_HEADER } from "@shared/lib/site-session-constants";

export { API_BASE, buildApiUrl, buildRequestUrl, resolveApiBase } from "@/lib/api-url";

/**
 * The client envelope adds the response's machine freshness reason: a known-clock verdict keeps no
 * `reason` in the body schema, so `X-Data-Freshness-Reason` is its only machine-readable cause
 * (R4). Readers must still age that verdict against its own published budget (ADR-42).
 */
export type ApiMeta = ApiMetaEnvelope & { reason?: string | null };

/**
 * The coin's row in the release's scores-latest dataset. Display-only: it is
 * never seeded as a live query, and is shown with its as-of date until a live read succeeds.
 */
export interface DetailSnapshotSafetyAssessment {
  grade: SafetyGrade | null;
  score: number | null;
  /** Published qualifiers of the letter; absent when it carries none. */
  provisional?: true;
  gradeHoldRawGrade?: SafetyGrade;
  dewsScore: number | null;
  dewsBand: ThreatBand | null;
  liquidityScore: number | null;
}

/**
 * Partial-chain supply provenance factored out of a detail snapshot's supply-history lane. `records` holds each
 * distinct compacted record once; `points` pairs a supply-history point index (strictly increasing) with its
 * record index. A point without a pair carries no recorded provenance (unknown coverage, never complete).
 */
export interface DetailSnapshotSupplyHistoryProvenance {
  records: SupplyObservationProvenance[];
  points: Array<[pointIndex: number, recordIndex: number]>;
}

export interface StablecoinDetailSnapshot {
  version: 1;
  stablecoinId: string;
  generatedAt: number;
  /** Per-lane producer timestamps in milliseconds; generatedAt is artifact provenance only. */
  updatedAt: { liveSummary?: number; supplyHistory?: number; safetyAssessment?: number };
  lanes: {
    liveSummary?: StablecoinLiveSummary;
    /** Read through `readDetailSnapshotSupplyHistory`, which rejoins `supplyHistoryProvenance`. */
    supplyHistory?: SupplyHistoryPoint[];
    supplyHistoryProvenance?: DetailSnapshotSupplyHistoryProvenance;
    safetyAssessment?: DetailSnapshotSafetyAssessment;
  };
}

/** A saved assessment and its dataset clock (ms); undated lanes are unavailable. */
export type SavedSafetyAssessment = DetailSnapshotSafetyAssessment & { asOfMs: number };

export type ApiContractMode = "strict" | "warn";

export interface ApiRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number | null;
  bootstrapQueryKey?: readonly unknown[];
}

function resolveResponseUpdatedAtSec(headers: Headers, ageSeconds: number): number {
  const edgeAgeHeader = headers.get("Age");
  const parsedEdgeAge = edgeAgeHeader ? Number(edgeAgeHeader) : 0;
  const edgeAgeSeconds = Number.isFinite(parsedEdgeAge) && parsedEdgeAge >= 0
    ? parsedEdgeAge
    : 0;
  const dateHeader = headers.get("Date");
  const serverDateMs = dateHeader ? Date.parse(dateHeader) : Number.NaN;
  const referenceNowSec = Number.isFinite(serverDateMs)
    ? Math.floor(serverDateMs / 1000) + edgeAgeSeconds
    : Math.floor(Date.now() / 1000);
  return Math.max(0, Math.floor(referenceNowSec - ageSeconds - edgeAgeSeconds));
}

function needsSiteSession(url: string): boolean {
  if (!SITE_SESSION_CHECK_ENABLED || !process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY?.trim() || typeof window === "undefined") return false;
  const resolved = new URL(url, window.location.origin);
  return resolved.origin === window.location.origin && resolved.pathname.startsWith("/_site-data/");
}

function sessionRequired(status: number, headers: Headers): boolean {
  return status === 401 && headers.get(SITE_SESSION_HINT_HEADER) === "required";
}

/** Consume the response inside the request's timeout and cancellation lifetime. */
export async function apiRequest<T>(
  path: string,
  handleResponse: (response: Response) => Promise<T>,
  init?: RequestInit,
  options?: ApiRequestOptions,
): Promise<T> {
  const requestInit = withPublicApiAcceptMarker(path, init);
  const url = buildRequestUrl(path, requestInit);
  if (process.env.NEXT_PUBLIC_PHAROS_SITE_SESSION_CHECK === "true" && needsSiteSession(url)) {
    const {
      claimSiteSessionRead,
      finishSiteSessionProbe,
      hasSiteSessionProbePassed,
      hasValidSiteSession,
      invalidateSiteSession,
      isSiteSessionEnforced,
      isSiteSessionProbeInFlight,
      waitForSiteSession,
    } = getSiteSessionGate() ?? await import("@/lib/site-session-client");
    const signal = options?.signal ?? requestInit?.signal;
    if (!hasValidSiteSession() && !hasSiteSessionProbePassed() && !isSiteSessionEnforced() && !isSiteSessionProbeInFlight()) {
      await waitForSiteSession(signal);
    }
    const claim = await claimSiteSessionRead(signal);
    if (claim.mode === "enforced") throw new SiteSessionRequiredError(path, 401, null);
    const requestOptions = {
      init: requestInit, signal: options?.signal, timeoutMs: options?.timeoutMs,
      signalPolicy: "explicit-over-init" as const, errorMode: "passthrough" as const,
      timeoutMessage: (timeoutMs: number) => `API request timed out after ${timeoutMs}ms`,
      allowHttpError: true,
    };
    let probeSettled = false;
    const settleProbe = (outcome: "ok" | "enforced" | "aborted") => {
      if (claim.mode !== "probe" || probeSettled) return;
      probeSettled = true;
      finishSiteSessionProbe(outcome, claim.epoch);
    };
    let first: { data: { retry: true } | { retry: false; data: T } };
    try {
      first = await requestResponse(url, requestOptions, async (response) => {
        if (sessionRequired(response.status, response.headers)) {
          await response.body?.cancel();
          return { retry: true as const };
        }
        settleProbe(response.ok ? "ok" : "aborted");
        return { retry: false as const, data: await handleResponse(response) };
      });
    } catch (error) {
      settleProbe("aborted");
      throw error;
    }
    if (!first.data.retry) return first.data.data;
    if (claim.mode === "probe") {
      if (!hasValidSiteSession()) {
        settleProbe("enforced");
        throw new SiteSessionRequiredError(path, 401, null);
      }
      // A fresh session landed while the cold probe was in flight: wake waiters without
      // invalidating the new session and retry this request once.
      settleProbe("aborted");
    } else {
      invalidateSiteSession();
      await waitForSiteSession(signal);
      if (!hasValidSiteSession()) throw new SiteSessionRequiredError(path, 401, null);
    }
    return (await requestResponse(url, requestOptions, async (response) => {
      if (sessionRequired(response.status, response.headers)) {
        invalidateSiteSession();
        throw await buildFetchError(path, response);
      }
      return handleResponse(response);
    })).data;
  }
  const result = await requestResponse(buildRequestUrl(path, requestInit), {
    init: requestInit,
    signal: options?.signal,
    timeoutMs: options?.timeoutMs,
    signalPolicy: "explicit-over-init",
    errorMode: "passthrough",
    timeoutMessage: (timeoutMs) => `API request timed out after ${timeoutMs}ms`,
    allowHttpError: true,
  }, handleResponse);
  return result.data;
}

export class SchemaValidationError extends Error {
  readonly path: string;
  readonly issues: string;

  constructor(path: string, issues: string) {
    super(`Schema validation failed for ${path}: ${issues}`);
    this.name = "SchemaValidationError";
    this.path = path;
    this.issues = issues;
  }
}

export class ApiFetchError extends Error {
  readonly status: number;
  readonly path: string;
  readonly bodyText: string | null;

  constructor(path: string, status: number, bodyText: string | null) {
    super(`Failed to fetch ${path}: ${status}`);
    this.name = "ApiFetchError";
    this.status = status;
    this.path = path;
    this.bodyText = bodyText;
  }
}

/** Identifies reads that can recover after the browser session is acquired. */
export class SiteSessionRequiredError extends ApiFetchError {}

/** Dataset-state 503 bodies published by the Worker for a not-populated read. */
const NOT_POPULATED_503_ERRORS = new Set([
  "data not yet available",
  "stablecoins data not yet available",
  "redemption backstop snapshot unavailable",
]);

/**
 * Whether a failed read is a dataset-state "not populated yet" 503. Maintenance,
 * rate-limit, transport-shed and malformed-cache 503s are transport failures and
 * must not claim emptiness.
 */
export function isDatasetNotPopulatedError(error: unknown): boolean {
  if (!(error instanceof ApiFetchError) || error.status !== 503 || !error.bodyText) return false;
  try {
    const body: unknown = JSON.parse(error.bodyText);
    return typeof body === "object" && body !== null && !Array.isArray(body) &&
      typeof (body as { error?: unknown }).error === "string" &&
      NOT_POPULATED_503_ERRORS.has((body as { error: string }).error.trim().toLowerCase());
  } catch {
    return false;
  }
}

function getBodyWarning(data: unknown): string | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return null;
  }

  const warning = (data as { warning?: unknown }).warning;
  return typeof warning === "string" && warning.trim().length > 0 ? warning : null;
}

// Keep the wire literal checked against the contract without loading its schemas.
const PUBLICATION_AGE_REASON: typeof SAFETY_SCORE_PUBLICATION_AGE_REASON = "safety-score-publication-age";

const FRESHNESS_META_STATUS_VALUES = new Set(["fresh", "degraded", "stale", "unknown"]);

function looksLikeFreshnessMetaEnvelope(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return "updatedAt" in value
    || "ageSeconds" in value
    || "assessedAt" in value
    || "freshBudgetSec" in value
    || "degradedBudgetSec" in value
    || (typeof value.status === "string" && FRESHNESS_META_STATUS_VALUES.has(value.status));
}

async function buildFetchError(path: string, res: Response): Promise<ApiFetchError> {
  let bodyText: string | null = null;
  try {
    bodyText = await res.text();
  } catch {
    bodyText = null;
  }
  const ErrorType = sessionRequired(res.status, res.headers) ? SiteSessionRequiredError : ApiFetchError;
  return new ErrorType(path, res.status, bodyText);
}

function resolveContractMode(
  schema: SchemaLike<unknown> | undefined,
  mode: ApiContractMode | undefined,
): ApiContractMode | null {
  if (!schema) return null;
  return mode ?? "strict";
}

function validateApiPayload<T>(path: string, data: unknown, schema?: SchemaLike<T>, contractMode?: ApiContractMode): T {
  if (!schema) {
    return data as T;
  }

  const resolvedMode = resolveContractMode(schema, contractMode);
  const result = schema.safeParse(data);
  if (result.success) {
    return result.data;
  }

  const issues = formatSchemaLikeIssues(result.error.issues);
  if (resolvedMode === "strict") {
    throw new SchemaValidationError(path, issues);
  }

  console.warn(`[API contract] Schema validation failed`, {
    endpoint: path,
    issueCount: result.error.issues.length,
    issues,
  });
  return data as T;
}

/** Both parser-started and ordinary reads enter the same JSON/error/meta pipeline. */
async function readApiJson(
  path: string,
  init?: RequestInit,
  options?: ApiRequestOptions,
  nullOn404?: boolean,
): Promise<{ res: Pick<Response, "headers">; json: unknown } | null> {
  const requestInit = withPublicApiAcceptMarker(path, init);
  const adopted = options?.timeoutMs === undefined
    ? claimDataBootstrap(options?.bootstrapQueryKey, buildRequestUrl(path, requestInit), {
        ...requestInit,
        signal: options?.signal ?? requestInit?.signal,
      })
    : undefined;
  if (adopted) {
    const body = await adopted;
    if (process.env.NEXT_PUBLIC_PHAROS_SITE_SESSION_CHECK === "true"
      && needsSiteSession(buildRequestUrl(path, requestInit)) && sessionRequired(body.status, new Headers(body.headers))) {
      const { invalidateSiteSession } = getSiteSessionGate() ?? await import("@/lib/site-session-client");
      invalidateSiteSession();
      return readApiJson(path, init, { ...options, bootstrapQueryKey: undefined }, nullOn404);
    }
    if (body.status < 200 || body.status >= 300) {
      if (nullOn404 && body.status === 404) return null;
      throw new ApiFetchError(path, body.status, body.bodyText);
    }
    return { res: { headers: new Headers(body.headers) }, json: JSON.parse(body.bodyText ?? "") as unknown };
  }
  return apiRequest(path, async (res) => {
    if (!res.ok) {
      if (nullOn404 && res.status === 404) return null;
      throw await buildFetchError(path, res);
    }
    const json: unknown = await res.json();
    return { res, json };
  }, init, options);
}


export interface ApiFetchOptions extends ApiRequestOptions {
  nullOn404?: boolean;
}

/** Fetch JSON from the API. Throws on non-OK responses.
 *  When a Zod schema is provided, strict validation is the default and
 *  schema mismatch throws. Pass contractMode="warn" only for explicit
 *  graceful degradation that returns data as-is after logging. */
export async function apiFetch<T>(
  path: string,
  schema?: SchemaLikeSource<T>,
  init?: RequestInit,
  contractMode?: ApiContractMode,
): Promise<T>;
/** Overload: passing `{ nullOn404: true }` makes the return type `T | null`. */
export async function apiFetch<T>(
  path: string,
  schema: SchemaLikeSource<T> | undefined,
  init: RequestInit | undefined,
  contractMode: ApiContractMode | undefined,
  options: ApiFetchOptions & { nullOn404: true },
): Promise<T | null>;
/** Overload: request options without `nullOn404` preserve the non-null return type. */
export async function apiFetch<T>(
  path: string,
  schema: SchemaLikeSource<T> | undefined,
  init: RequestInit | undefined,
  contractMode: ApiContractMode | undefined,
  options: ApiFetchOptions & { nullOn404?: false },
): Promise<T>;
export async function apiFetch<T>(
  path: string,
  schema?: SchemaLikeSource<T>,
  init?: RequestInit,
  contractMode?: ApiContractMode,
  options?: ApiFetchOptions,
): Promise<T | null> {
  const [payload, resolvedSchema] = await Promise.all([
    readApiJson(path, init, options, options?.nullOn404),
    resolveSchemaLike(schema),
  ]);
  (options?.signal ?? init?.signal)?.throwIfAborted();
  if (payload === null) return null;
  return validateApiPayload(path, payload.json, resolvedSchema, contractMode);
}


/** Fetch JSON + extract freshness metadata from _meta field or X-Data-Age header. */
export async function apiFetchWithMeta<T>(
  path: string,
  schema?: SchemaLikeSource<T>,
  init?: RequestInit,
  contractMode?: ApiContractMode,
  requestOptions?: ApiRequestOptions,
): Promise<{ data: T; meta: ApiMeta | null }> {
  const [payload, resolvedSchema] = await Promise.all([
    readApiJson(path, init, requestOptions),
    resolveSchemaLike(schema),
  ]);
  (requestOptions?.signal ?? init?.signal)?.throwIfAborted();
  const { res, json } = payload!;

  // Extract only the generic freshness envelope. Some endpoints expose domain
  // metadata under `_meta`; that must stay in `data` for consumers.
  let meta: ApiMeta | null = null;
  let data = json;
  if (json && typeof json === "object" && !Array.isArray(json) && "_meta" in json) {
    const record = json as Record<string, unknown>;
    const normalizedMeta = ApiMetaLightSchema.safeParse(record._meta);
    if (normalizedMeta.success) {
      const { _meta, ...rest } = record;
      meta = normalizedMeta.data;
      data = rest;
    } else if (looksLikeFreshnessMetaEnvelope(record._meta)) {
      const { _meta, ...rest } = record;
      meta = {
        updatedAt: null,
        ageSeconds: null,
        status: "unknown",
        reason: "invalid-freshness-meta",
      };
      data = rest;
    }
  }
  const bodyWarning = getBodyWarning(data);

  const ageHeader = res.headers.get("X-Data-Age");
  const updatedAtHeader = res.headers.get("X-Data-Updated-At");
  const freshnessHeader = res.headers.get("X-Data-Freshness");
  const freshnessReason = res.headers.get("X-Data-Freshness-Reason");
  // A Safety Score consumer fail-close (1h) is not reader staleness: with a known clock it floors
  // `degraded`, and reader health ages the publication against its own band (ADR-42).
  const headerStatus = freshnessHeader === "stale"
    && freshnessReason === PUBLICATION_AGE_REASON
    ? "degraded"
    : freshnessHeader === "stale" || freshnessHeader === "degraded" ? freshnessHeader : "fresh";
  const unknownClockMeta = (fallbackReason?: string): ApiMeta => ({
    updatedAt: null,
    ageSeconds: null,
    status: freshnessHeader === "stale" ? "stale" : "unknown",
    reason: freshnessReason ?? fallbackReason ?? "producer-timestamp-unavailable",
  });

  // Header-only responses name their absolute producer clock. A present but
  // invalid clock fails closed instead of falling back to request receipt time.
  if (meta?.updatedAt === undefined) {
    if (ageHeader === "unavailable") {
      meta = unknownClockMeta();
    } else if (updatedAtHeader !== null) {
      const updatedAt = Number(updatedAtHeader);
      // A future-skewed producer clock (> allowed skew) is rejected, never clamped to a fresh age.
      const clock = updatedAtHeader.trim() !== "" && Number.isFinite(updatedAt) && updatedAt > 0
        ? assessFreshnessTimestamp(Math.floor(Date.now() / 1000), updatedAt)
        : null;
      meta = clock?.reason === null
        ? { ...meta, updatedAt, ageSeconds: clock.ageSeconds, status: meta?.status ?? headerStatus }
        : unknownClockMeta(clock?.reason === "future-timestamp" ? "producer-timestamp-future" : undefined);
    } else if (ageHeader !== null) {
      const age = Number(ageHeader);
      meta = ageHeader.trim() !== "" && Number.isFinite(age) && age >= 0
        ? {
            ...meta,
            updatedAt: resolveResponseUpdatedAtSec(res.headers, age),
            ageSeconds: age,
            status: meta?.status ?? headerStatus,
          }
        : unknownClockMeta();
    }
  }

  const warningHeader = res.headers.get("Warning");
  if (warningHeader) {
    meta = meta?.updatedAt !== undefined && meta.ageSeconds !== undefined
      ? { ...meta, warning: warningHeader }
      : warningOnlyMeta(warningHeader);
  }
  if (bodyWarning && !meta?.warning) {
    meta = meta
      ? { ...meta, warning: bodyWarning }
      : warningOnlyMeta(bodyWarning);
  }
  // A known-clock verdict keeps no reason in the body envelope, so the header is its only
  // machine-readable cause: keep it, never a receipt clock or a sibling lane's reason (R4).
  if (meta && freshnessReason && meta.status !== "fresh" && meta.reason == null) {
    meta = { ...meta, reason: freshnessReason };
  }

  // Validate the stripped body. A failure here is not recoverable by
  // re-validating the un-stripped `json` (which still carries `_meta`); a
  // consumer that needs the raw envelope should use `apiFetch` instead.
  return { data: validateApiPayload(path, data, resolvedSchema, contractMode), meta };
}

export async function fetchStablecoinReserves(
  stablecoinId: string,
  requestInit?: RequestInit,
): Promise<StablecoinReservesResponse | null> {
  const { StablecoinReservesResponseSchema } = await import("@shared/types/live-reserves");
  return apiFetch<StablecoinReservesResponse>(
    API_PATHS.stablecoinReserves(stablecoinId),
    StablecoinReservesResponseSchema,
    requestInit,
    undefined,
    { nullOn404: true },
  );
}
