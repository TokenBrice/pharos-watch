import { jsonParseFailureCategory, ReserveAdapterError } from "./errors";
import type { ChainObservationContext } from "../../lib/chain-observation-context";
import {
  ADAPTER_USER_AGENT, buildRequestHeaders, fetchBodyOptions, prepareJsonGet, prepareJsonPost,
  type JsonRetryOptions, type JsonRequestExecutor,
} from "../../lib/json-request";
export { ADAPTER_USER_AGENT } from "../../lib/json-request";
import {
  fetchBinaryWithRetry as fetchBinaryBodyWithRetry,
  fetchTextWithRetry as fetchTextBodyWithRetry,
  fetchWithRetry as fetchRawResponseWithRetry,
} from "../../lib/fetch-retry";
import { USER_AGENT } from "../../lib/constants";
import { cancelResponseBodyQuietly } from "../../lib/response-body";
import type { BodyReadObserver } from "../../lib/response-body";
import { buildResourcePressure } from "../../lib/cron-resource-pressure";
import type { ResourcePressure } from "@shared/types/status/cron";
import type { LiveReservesConfig } from "@shared/types/live-reserves";
import { requireHtmlInput, requireJsonInputFromConfig } from "./input-guards";
import type { AdapterContext } from "./types";
import { RESERVE_ADAPTER_MAX_PARALLEL_IO, runAdapterIo } from "../../lib/reserve-observation/concurrency";
import { toErrorMessage } from "@shared/lib/error-utils";
import { redactProviderUrls } from "../../lib/safe-error-message";

export const HTML_ACCEPT_HEADER = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
const NEUTRAL_ADAPTER_HEADERS = {
  "User-Agent": USER_AGENT,
  "Accept-Language": "en-US,en;q=0.9",
};
// Decoded byte ceilings. Reviewed adapters may supply a more specific limit.
// Captured indexes are < 0.5 MiB and reviewed PDFs < 3 MiB. JSON dashboards
// can include entire position timelines, unlike the small RPC replies.
const BODY_CAPS = {
  json: 8 * 1024 * 1024,
  text: 4 * 1024 * 1024,
  document: 4 * 1024 * 1024,
  rpc: 2 * 1024 * 1024,
} as const;

function isJsonRpc(body: unknown): boolean {
  const first: unknown = Array.isArray(body) ? (body as readonly unknown[])[0] : body;
  return first != null && typeof first === "object" && "jsonrpc" in first && first.jsonrpc === "2.0";
}

export const REQUEST_CACHE_MAX_TOTAL_BYTES = 16 * 1024 * 1024;
export const REQUEST_CACHE_MAX_ENTRY_BYTES = 4 * 1024 * 1024;

export interface CachedRequestValue<T> {
  value: T;
  cacheBytes: number | null;
  basis: ResourcePressure["cacheBasis"];
}

interface RequestCacheEntry {
  bytes: number;
  promise: Promise<unknown>;
  basis: ResourcePressure["cacheBasis"];
}

interface RequestCacheState {
  entries: Map<string, RequestCacheEntry>;
  pending: Map<string, { promise: Promise<unknown>; signal?: AbortSignal }>;
  totalBytes: number;
  intakeBytes: number | null;
  rejectedBodies: number;
  bodyCapBytes: number | null;
  cacheBypassed: boolean;
}

const requestCacheStates = new WeakMap<object, RequestCacheState>();

/**
 * Some issuer dashboards gate their JSON/HTML endpoints with CORS-style
 * origin checks. buildBrowserHeaders produces the canonical Origin/Referer
 * /Accept-Language triple adapters pass via `fetchJsonWithRetry`'s options.
 *
 * @param originUrl Fully-qualified origin (e.g. "https://app.ethena.fi"). The
 *   origin is reused as the Referer path root; adapters with a deeper Referer
 *   can pass it via `referer`.
 * @param referer Optional override for the Referer header; defaults to the
 *   origin.
 */
export function buildBrowserHeaders(originUrl: string, referer?: string): HeadersInit {
  return {
    Origin: originUrl,
    Referer: referer ?? originUrl,
    "Accept-Language": "en-US,en;q=0.9",
  };
}

export async function fetchWithBrowserFallback<T>(
  origin: string,
  referer: string,
  fetcher: (headers: HeadersInit) => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  try {
    return await fetcher(buildBrowserHeaders(origin, referer));
  } catch (primaryError) {
    if (signal.aborted) throw primaryError;
    try {
      return await fetcher(NEUTRAL_ADAPTER_HEADERS);
    } catch (fallbackError) {
      if (signal.aborted) throw fallbackError;
      throw new Error(
        `browser fetch failed: ${toErrorMessage(primaryError)}; neutral fetch failed: ${toErrorMessage(fallbackError)}`,
      );
    }
  }
}

interface TextRetryOptions {
  headers?: HeadersInit;
  maxResponseBytes?: number;
  maxRetries?: number;
  /** Follow policy for text/binary readers; defaults to "follow". Adapters that
   *  carry a credential or a reviewed host allowlist opt into "manual". */
  redirect?: RequestInit["redirect"];
  /** Rejects a final response (e.g. an unreviewed redirect target) before its
   *  body is consumed. */
  validateResponse?: (response: Response) => void;
}

interface AdapterFetchResponse<T> {
  body: T;
  finalUrl: string;
  headers: Headers;
}

function getRequestCache(ctx?: AdapterContext): Map<string, Promise<unknown>> | null {
  return ctx?.requestCache ?? null;
}

function getRequestCacheState(key: object): RequestCacheState {
  const existing = requestCacheStates.get(key);
  if (existing) return existing;
  const state: RequestCacheState = {
    entries: new Map(), pending: new Map(), totalBytes: 0, intakeBytes: 0,
    rejectedBodies: 0, bodyCapBytes: null, cacheBypassed: false,
  };
  requestCacheStates.set(key, state);
  return state;
}

/** The last attempt's intake sizes retention; all attempts contribute to run intake. */
export function createRequestBodyObserver(ctx: AdapterContext | undefined, maxBytes: number) {
  const state = ctx ? getRequestCacheState(ctx.requestCache ?? ctx) : null;
  if (state) state.bodyCapBytes = Math.max(state.bodyCapBytes ?? 0, maxBytes);
  const observation: { intakeBytes: number | null; onBodyRead: BodyReadObserver } = {
    intakeBytes: null,
    onBodyRead(evidence) {
      observation.intakeBytes = evidence.intakeBytes;
      if (!state) return;
      state.intakeBytes = state.intakeBytes == null || evidence.intakeBytes == null
        ? null : state.intakeBytes + evidence.intakeBytes;
      // Transport interruption is not evidence that the byte budget was exceeded.
      if (evidence.outcome === "rejected"
        && ((evidence.intakeBytes ?? 0) > evidence.limitBytes || (evidence.declaredBytes ?? 0) > evidence.limitBytes)) {
        state.rejectedBodies++;
      }
    },
  };
  return observation;
}

export function getRequestResourceSnapshot(ctx: AdapterContext, phase: string): ResourcePressure {
  const state = getRequestCacheState(ctx.requestCache ?? ctx);
  if (ctx.requestCache) reconcileRequestCache(ctx.requestCache, state);
  const bases = new Set([...state.entries.values()].map((entry) => entry.basis));
  return buildResourcePressure({
    phase,
    bodyCapBytes: state.bodyCapBytes,
    cacheCapBytes: ctx.requestCache ? REQUEST_CACHE_MAX_TOTAL_BYTES : null,
    cacheEntryCapBytes: ctx.requestCache ? REQUEST_CACHE_MAX_ENTRY_BYTES : null,
    maxConcurrentDecodes: ctx.ioLimiter ? RESERVE_ADAPTER_MAX_PARALLEL_IO : null,
    intakeBytes: state.bodyCapBytes == null ? null : state.intakeBytes,
    cacheBytes: ctx.requestCache ? state.totalBytes : null,
    rejectedBodies: state.bodyCapBytes == null ? null : state.rejectedBodies,
    cacheBasis: bases.size > 1 ? "mixed" : bases.values().next().value ?? "unavailable",
    cacheBypassed: state.cacheBypassed,
  });
}

function removeTrackedRequest(state: RequestCacheState, key: string): void {
  const entry = state.entries.get(key);
  if (!entry) return;
  state.entries.delete(key);
  state.totalBytes = Math.max(0, state.totalBytes - entry.bytes);
}

function reconcileRequestCache(cache: Map<string, Promise<unknown>>, state: RequestCacheState): void {
  for (const [key, entry] of state.entries) {
    if (cache.get(key) !== entry.promise) removeTrackedRequest(state, key);
  }
}


function evictRequestCacheLru(
  cache: Map<string, Promise<unknown>>,
  state: RequestCacheState,
  incomingBytes: number,
): void {
  while (state.totalBytes + incomingBytes > REQUEST_CACHE_MAX_TOTAL_BYTES) {
    const oldest = state.entries.entries().next().value;
    if (!oldest) return;
    const [key, entry] = oldest;
    state.entries.delete(key);
    state.totalBytes = Math.max(0, state.totalBytes - entry.bytes);
    if (cache.get(key) === entry.promise) cache.delete(key);
  }
}

function serializeHeadersForCache(headers: Headers): string {
  return JSON.stringify(Array.from(headers.entries()).sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0));
}

function serializeRetryOptionsForCache(options?: { maxRetries?: number; maxResponseBytes?: number }): string {
  if (options?.maxRetries == null && options?.maxResponseBytes == null) return "";
  return `:${options?.maxRetries ?? 2}:${options?.maxResponseBytes ?? "default"}`;
}

export function getCachedRequest<T>(
  key: string,
  factory: () => Promise<CachedRequestValue<T>>,
  ctx?: AdapterContext,
  bypassCache = false,
  pendingSignal?: AbortSignal,
): Promise<T> {
  const cache = getRequestCache(ctx);
  // Caller-specific observers and validators must see the actual response,
  // even when another request with identical transport options is pending.
  if (!cache || bypassCache) {
    if (cache) getRequestCacheState(cache).cacheBypassed = true;
    return factory().then(({ value }) => value);
  }
  const state = getRequestCacheState(cache);
  reconcileRequestCache(cache, state);
  // A pending retry belongs to its caller's cancellation scope. Completed
  // responses are safe to share across sequential attempts with other signals.
  const pending = state.pending.get(key);
  if (pending && pending.signal !== pendingSignal) {
    state.cacheBypassed = true;
    return factory().then(({ value }) => value);
  }
  const cached = pending?.promise ?? cache.get(key);
  if (cached) {
    const entry = state.entries.get(key);
    if (entry) {
      state.entries.delete(key);
      state.entries.set(key, entry);
    }
    ctx?.onRequestCache?.({ key, hit: true, promise: cached });
    return cached as Promise<T>;
  }

  const promise: Promise<T> = Promise.resolve().then(factory).then(({ value, cacheBytes, basis }) => {
    reconcileRequestCache(cache, state);
    if (cacheBytes == null || !Number.isSafeInteger(cacheBytes) || cacheBytes < 0
      || cacheBytes > REQUEST_CACHE_MAX_ENTRY_BYTES || basis === "unavailable") {
      state.cacheBypassed = true;
      return value;
    }
    // Evict before admission: retained entries never transiently exceed the policy.
    evictRequestCacheLru(cache, state, cacheBytes);
    state.entries.set(key, { bytes: cacheBytes, promise, basis });
    state.totalBytes += cacheBytes;
    cache.set(key, promise);
    return value;
  }).finally(() => {
    if (state.pending.get(key)?.promise === promise) state.pending.delete(key);
  });
  state.pending.set(key, { promise, signal: pendingSignal });
  ctx?.onRequestCache?.({ key, hit: false, promise });
  return promise;
}

// The shared JSON transport intentionally exposes redacted diagnostics only.
// Match its fixed prefix so URL text cannot override the transport outcome.
function rethrowJsonRequestError(error: unknown): never {
  const message = toErrorMessage(error);
  if (/^HTTP \d{3} for /.test(message)) throw new ReserveAdapterError("upstream-http", message, { cause: error });
  if (/^(?:POST )?[Ff]etch failed for /.test(message)) throw new ReserveAdapterError("network", message, { cause: error });
  if (message.startsWith("JSON parse failed for ")) {
    throw new ReserveAdapterError(jsonParseFailureCategory(message), message, { cause: error });
  }
  throw error;
}

export async function fetchJsonWithRetry<T = unknown>(
  url: string,
  signal: AbortSignal,
  timeoutMs = 10_000,
  ctx?: AdapterContext,
  options?: JsonRetryOptions,
): Promise<T> {
  const maxResponseBytes = options?.maxResponseBytes ?? BODY_CAPS.json;
  const request = prepareJsonGet(url, signal, timeoutMs, { ...options, maxResponseBytes });
  const { headers, redirect } = request;
  const factory = async (): Promise<CachedRequestValue<T>> => runAdapterIo(ctx, `json-get:${redactProviderUrls(url)}`, async () => {
    const observation = createRequestBodyObserver(ctx, maxResponseBytes);
    const value = await request.execute<T>(observation.onBodyRead).catch(rethrowJsonRequestError);
    return { value, cacheBytes: observation.intakeBytes == null ? null : 8 * observation.intakeBytes, basis: "intake-estimate" };
  });
  return getCachedRequest(
    `json-get:${url}:${timeoutMs}${serializeRetryOptionsForCache(options)}:${redirect}:${serializeHeadersForCache(headers)}`,
    factory,
    ctx,
    !!(options?.onResponse || options?.onAttemptStart || options?.deadlineMs != null),
  );
}

export async function fetchJsonPostWithRetry<T = unknown>(
  url: string,
  body: unknown,
  signal: AbortSignal,
  timeoutMs = 10_000,
  ctx?: AdapterContext,
  options?: JsonRetryOptions,
): Promise<T> {
  const maxResponseBytes = options?.maxResponseBytes ?? (isJsonRpc(body) ? BODY_CAPS.rpc : BODY_CAPS.json);
  const request = prepareJsonPost(url, body, signal, timeoutMs, { ...options, maxResponseBytes });
  const { headers, redirect, serializedBody } = request;
  const factory = async (): Promise<CachedRequestValue<T>> => runAdapterIo(ctx, `json-post:${redactProviderUrls(url)}`, async () => {
    const observation = createRequestBodyObserver(ctx, maxResponseBytes);
    const value = await request.execute<T>(observation.onBodyRead).catch(rethrowJsonRequestError);
    return { value, cacheBytes: observation.intakeBytes == null ? null : 8 * observation.intakeBytes, basis: "intake-estimate" };
  });
  return getCachedRequest(
    `json-post:${url}:${timeoutMs}:${serializedBody}${serializeRetryOptionsForCache(options)}:${redirect}:${serializeHeadersForCache(headers)}`,
    factory,
    ctx,
    !!(options?.onResponse || options?.onAttemptStart || options?.deadlineMs != null),
  );
}

export async function fetchJsonAdapterInput<T = unknown>(
  config: LiveReservesConfig,
  adapterName: string,
  signal: AbortSignal,
  timeoutMs = 12_000,
  ctx?: AdapterContext,
  options?: JsonRetryOptions,
): Promise<T> {
  const input = requireJsonInputFromConfig(config, adapterName);
  return fetchJsonWithRetry<T>(input.url, signal, timeoutMs, ctx, options);
}

async function fetchTextResponse(
  url: string,
  signal: AbortSignal,
  timeoutMs: number,
  headers: Headers,
  ctx?: AdapterContext,
  options?: TextRetryOptions,
): Promise<CachedRequestValue<AdapterFetchResponse<string>>> {
  const maxRetries = options?.maxRetries ?? 2;
  const redirect = options?.redirect ?? "follow";
  const maxResponseBytes = options?.maxResponseBytes ?? BODY_CAPS.text;
  return runAdapterIo(ctx, `text-get:${redactProviderUrls(url)}`, async () => {
    const observation = createRequestBodyObserver(ctx, maxResponseBytes);
    const result = await fetchTextBodyWithRetry(
      url,
      {
        signal,
        redirect,
        headers,
      },
      maxRetries,
      {
        ...fetchBodyOptions(timeoutMs, maxResponseBytes, options?.validateResponse),
        onBodyRead: observation.onBodyRead,
      },
    );
    if (!result) {
      throw new ReserveAdapterError("network", `Fetch failed for ${redactProviderUrls(url)}`);
    }
    if (!result.response.ok) {
      throw new ReserveAdapterError("upstream-http", `HTTP ${result.response.status} for ${redactProviderUrls(url)}`);
    }
    return {
      value: { body: result.body, finalUrl: result.response.url || url, headers: result.response.headers },
      cacheBytes: observation.intakeBytes == null ? null : Math.max(observation.intakeBytes, 2 * result.body.length) + 512,
      basis: "intake-estimate",
    };
  });
}

export async function fetchTextResponseWithRetry(
  url: string,
  signal: AbortSignal,
  timeoutMs = 10_000,
  ctx?: AdapterContext,
  options?: TextRetryOptions,
): Promise<AdapterFetchResponse<string>> {
  const headers = buildRequestHeaders({ "User-Agent": ADAPTER_USER_AGENT }, options?.headers);
  const redirect = options?.redirect ?? "follow";
  return getCachedRequest(
    `text-response-get:${url}:${timeoutMs}${serializeRetryOptionsForCache(options)}:${redirect}:${serializeHeadersForCache(headers)}`,
    () => fetchTextResponse(url, signal, timeoutMs, headers, ctx, options),
    ctx,
    !!options?.validateResponse,
  );
}

export async function fetchTextWithRetry(
  url: string,
  signal: AbortSignal,
  timeoutMs = 10_000,
  ctx?: AdapterContext,
  options?: TextRetryOptions,
): Promise<string> {
  const headers = buildRequestHeaders({ "User-Agent": ADAPTER_USER_AGENT }, options?.headers);
  const redirect = options?.redirect ?? "follow";
  return getCachedRequest(
    `text-get:${url}:${timeoutMs}${serializeRetryOptionsForCache(options)}:${redirect}:${serializeHeadersForCache(headers)}`,
    async () => {
      const response = await fetchTextResponse(url, signal, timeoutMs, headers, ctx, options);
      return { value: response.value.body, cacheBytes: response.cacheBytes == null ? null : response.cacheBytes - 512, basis: response.basis };
    },
    ctx,
    !!options?.validateResponse,
  );
}

function requestHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "unknown-host";
  }
}

export async function fetchBinaryResponseWithRetry(
  url: string,
  signal: AbortSignal,
  timeoutMs = 15_000,
  ctx?: AdapterContext,
  options?: TextRetryOptions,
): Promise<AdapterFetchResponse<Uint8Array>> {
  const maxRetries = options?.maxRetries ?? 2;
  const maxResponseBytes = options?.maxResponseBytes ?? BODY_CAPS.document;
  const redirect = options?.redirect ?? "follow";
  return runAdapterIo(ctx, `binary-get:${redactProviderUrls(url)}`, async () => {
    const observation = createRequestBodyObserver(ctx, maxResponseBytes);
    const result = await fetchBinaryBodyWithRetry(
      url,
      {
        signal,
        redirect,
        headers: buildRequestHeaders({ "User-Agent": ADAPTER_USER_AGENT }, options?.headers),
      },
      maxRetries,
      {
        ...fetchBodyOptions(timeoutMs, maxResponseBytes, options?.validateResponse),
        onBodyRead: observation.onBodyRead,
      },
    );
    if (!result) {
      throw new ReserveAdapterError("network", `Fetch failed for ${requestHost(url)}`);
    }
    if (!result.response.ok) {
      await cancelResponseBodyQuietly(result.response);
      throw new ReserveAdapterError("upstream-http", `HTTP ${result.response.status} for ${requestHost(url)}`);
    }
    return {
      body: result.body,
      finalUrl: result.response.url || url,
      headers: result.response.headers,
    };
  });
}

/** Posts a binary body (e.g. a CBOR-encoded IC query) and returns the binary
 *  response through the shared retry and adapter-IO plumbing. Not cached: the
 *  caller owns request identity for non-JSON bodies. */
export async function fetchBinaryPostWithRetry(
  url: string,
  body: Uint8Array,
  contentType: string,
  signal: AbortSignal,
  timeoutMs = 15_000,
  ctx?: AdapterContext,
  options?: TextRetryOptions,
): Promise<Uint8Array> {
  const maxRetries = options?.maxRetries ?? 1;
  const maxResponseBytes = options?.maxResponseBytes ?? BODY_CAPS.rpc;
  const redirect = options?.redirect ?? "follow";
  return runAdapterIo(ctx, `binary-post:${redactProviderUrls(url)}`, async () => {
    const observation = createRequestBodyObserver(ctx, maxResponseBytes);
    const result = await fetchBinaryBodyWithRetry(
      url,
      {
        method: "POST",
        redirect,
        headers: buildRequestHeaders(
          { "Content-Type": contentType, "User-Agent": ADAPTER_USER_AGENT },
          options?.headers,
        ),
        body,
        signal,
      },
      maxRetries,
      {
        ...fetchBodyOptions(timeoutMs, maxResponseBytes, options?.validateResponse),
        onBodyRead: observation.onBodyRead,
      },
    );
    if (!result) {
      throw new ReserveAdapterError("network", `POST fetch failed for ${requestHost(url)}`);
    }
    if (!result.response.ok) {
      await cancelResponseBodyQuietly(result.response);
      throw new ReserveAdapterError("upstream-http", `HTTP ${result.response.status} for POST ${requestHost(url)}`);
    }
    return result.body;
  });
}

export async function fetchAdapterResponseWithRetry(
  url: string,
  signal: AbortSignal,
  options?: {
    headers?: HeadersInit;
    maxRetries?: number;
    timeoutMs?: number;
    deadlineMs?: number;
    passthrough404?: boolean;
    passthroughStatuses?: number[];
    waitOnPassthrough429?: boolean;
    throwOnFinalNetworkError?: boolean;
    beforeRequest?: () => boolean;
  },
): Promise<Response | null> {
  return await fetchRawResponseWithRetry(
    url,
    {
      headers: buildRequestHeaders({ "User-Agent": ADAPTER_USER_AGENT }, options?.headers),
      signal,
    },
    options?.maxRetries ?? 1,
    {
      ...(options?.timeoutMs != null ? { timeoutMs: options.timeoutMs } : {}),
      ...(options?.deadlineMs != null ? { deadlineMs: options.deadlineMs } : {}),
      ...(options?.passthrough404 ? { passthrough404: true } : {}),
      ...(options?.passthroughStatuses ? { passthroughStatuses: options.passthroughStatuses } : {}),
      ...(options?.waitOnPassthrough429 != null ? { waitOnPassthrough429: options.waitOnPassthrough429 } : {}),
      ...(options?.throwOnFinalNetworkError != null ? { throwOnFinalNetworkError: options.throwOnFinalNetworkError } : {}),
      ...(options?.beforeRequest ? { beforeRequest: options.beforeRequest } : {}),
    },
  );
}

export async function fetchPrimaryHtmlInput(
  config: LiveReservesConfig,
  adapterName: string,
  signal: AbortSignal,
  ctx?: AdapterContext,
  timeoutMs = 15_000,
  options?: TextRetryOptions,
): Promise<string> {
  const input = requireHtmlInput(config.inputs.primary, adapterName);
  return fetchTextWithRetry(input.url, signal, timeoutMs, ctx, options);
}

export function createAdapterJsonRequestExecutor(ctx?: AdapterContext): JsonRequestExecutor {
  return {
    get: <T>(url: string, signal: AbortSignal, timeoutMs: number, options?: JsonRetryOptions) => fetchJsonWithRetry<T>(url, signal, timeoutMs, ctx, options),
    post: <T>(url: string, body: unknown, signal: AbortSignal, timeoutMs: number, options?: JsonRetryOptions) => fetchJsonPostWithRetry<T>(url, body, signal, timeoutMs, ctx, options),
  };
}

export function createAdapterChainObservationContext(ctx?: AdapterContext): ChainObservationContext {
  return {
    chainRpcs: ctx?.chainRpcs,
    dwellirNative: ctx?.dwellirNative,
    jsonRequestExecutor: createAdapterJsonRequestExecutor(ctx),
  };
}
