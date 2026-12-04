import { bufferReadableStream, createCappedReadableStream, parseDeclaredLength } from "@shared/lib/bounded-stream";
import { createTimeoutSignal, type TimeoutSignalHandle } from "@shared/lib/timeout-signal";
import { jsonError, summarizeFetchError } from "./proxy-utils";

export const DEFAULT_PROXY_TIMEOUT_MS = 10_000;
// Matches V9_PUBLIC_REPRESENTATION_MAX_BYTES (24 MiB, ADR-26 Release 1) so the
// Pages same-origin site-data proxy stays above expanded /api/report-cards/v9
// responses as the active cohort scales from 343 toward 560 assets.
export const MAX_PROXY_RESPONSE_BODY_BYTES = 24 * 1024 * 1024;

/** Fetch-only capability shared by Pages service bindings and transport tests. */
export interface ProxyServiceBinding {
  fetch(request: Request): Promise<Response>;
}

class ProxyResponseTooLargeError extends Error {
  constructor() {
    super(`Upstream response exceeded ${MAX_PROXY_RESPONSE_BODY_BYTES} bytes`);
    this.name = "ProxyResponseTooLargeError";
  }
}

async function rejectDeclaredOversizeBody(body: ReadableStream<Uint8Array>, headers: Headers): Promise<void> {
  const declaredLength = parseDeclaredLength(headers.get("Content-Length"));
  if (
    (declaredLength.status === "valid" && declaredLength.value > MAX_PROXY_RESPONSE_BODY_BYTES) ||
    (declaredLength.status === "invalid" && declaredLength.reason === "unsafe")
  ) {
    await body.cancel(new ProxyResponseTooLargeError());
    throw new ProxyResponseTooLargeError();
  }
}

async function bufferUpstreamResponse(response: Response, signal: AbortSignal): Promise<Response> {
  if (response.body === null) {
    return response;
  }

  await rejectDeclaredOversizeBody(response.body, response.headers);

  const { bytes: body } = await bufferReadableStream(response.body, {
    maxBytes: MAX_PROXY_RESPONSE_BODY_BYTES,
    signal,
    createOverflowError: () => new ProxyResponseTooLargeError(),
    overflowCancelReason: (error) => error,
  });

  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/**
 * Streaming phase two: headers are already committed, so a cap overflow, the
 * shared deadline, or a client abort errors the body stream (the client sees a
 * truncated read) instead of becoming a 502/504. The stream owns the deadline
 * and disposes it on its first terminal event.
 */
async function streamUpstreamResponse(
  body: ReadableStream<Uint8Array>,
  response: Response,
  timeout: TimeoutSignalHandle,
): Promise<Response> {
  await rejectDeclaredOversizeBody(body, response.headers);
  return new Response(createCappedReadableStream(body, {
    maxBytes: MAX_PROXY_RESPONSE_BODY_BYTES,
    signal: timeout.signal,
    onTerminate: timeout.dispose,
    createOverflowError: () => new ProxyResponseTooLargeError(),
    overflowCancelReason: (error) => error,
  }), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export function resolveWildcardProxyPath(
  path: string | string[] | undefined,
  prefix: string,
): string | null {
  if (Array.isArray(path)) {
    return path.length > 0 ? `${prefix}${path.join("/")}` : null;
  }
  if (typeof path === "string" && path.length > 0) {
    return `${prefix}${path}`;
  }
  return null;
}

export async function fetchUpstreamProxy(request: Request, {
  upstreamUrl,
  method,
  headers,
  body,
  serviceBinding,
  timeoutMs = DEFAULT_PROXY_TIMEOUT_MS,
  timeoutReason,
  logPrefix,
  timeoutMessage,
  fetchFailedMessage,
  streamBody = false,
}: {
  upstreamUrl: string;
  method: string;
  headers: Headers;
  body?: BodyInit | null;
  serviceBinding?: ProxyServiceBinding;
  timeoutMs?: number;
  timeoutReason: DOMException;
  logPrefix: string;
  timeoutMessage: string;
  fetchFailedMessage: string;
  /** Opt-in pass-through body; the buffered default keeps whole-body errors pre-header. */
  streamBody?: boolean;
}): Promise<
  | { ok: true; response: Response }
  | { ok: false; errorKind: "timeout" | "fetch-error"; response: Response }
> {
  const timeout = createTimeoutSignal({
    timeoutMs,
    timeoutReason,
    parentSignal: request.signal,
  });

  let streamOwnsTimeout = false;
  try {
    const init: RequestInit = {
      method,
      headers,
      body,
      redirect: "manual",
      signal: timeout.signal,
    };
    // Preserve the canonical URL even over a private binding: Worker host/auth
    // routing must remain identical to the public-fetch transport.
    const response = serviceBinding
      ? await serviceBinding.fetch(new Request(upstreamUrl, init))
      : await fetch(upstreamUrl, init);
    if (streamBody) {
      // Bodyless responses (304/204) release the deadline in `finally` at once.
      if (response.body === null) return { ok: true, response };
      const streamed = await streamUpstreamResponse(response.body, response, timeout);
      streamOwnsTimeout = true;
      return { ok: true, response: streamed };
    }
    return { ok: true, response: await bufferUpstreamResponse(response, timeout.signal) };
  } catch (error) {
    const summary = summarizeFetchError(error);
    console.warn(`[${logPrefix}] upstream fetch failed (${summary.kind}): ${summary.message}`);
    if (timeout.isTimedOut()) {
      return {
        ok: false,
        errorKind: "timeout",
        response: jsonError(504, timeoutMessage),
      };
    }
    return {
      ok: false,
      errorKind: "fetch-error",
      response: jsonError(502, fetchFailedMessage),
    };
  } finally {
    if (!streamOwnsTimeout) timeout.dispose();
  }
}
