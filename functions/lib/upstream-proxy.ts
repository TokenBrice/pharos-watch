import { declaredLengthExceeds } from "@shared/lib/http-response";
import { V9_PUBLIC_REPRESENTATION_MAX_BYTES } from "@shared/types/report-cards-v9-materialization";
import { createCappedReadableStream } from "@shared/lib/bounded-stream";
import { createTimeoutSignal } from "@shared/lib/timeout-signal";
import { jsonError, summarizeFetchError } from "./proxy-utils";

export const DEFAULT_PROXY_TIMEOUT_MS = 10_000;
export const MAX_PROXY_RESPONSE_BODY_BYTES = V9_PUBLIC_REPRESENTATION_MAX_BYTES;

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

function cappedResponseBody(body: ReadableStream<Uint8Array>, headers: Headers, signal: AbortSignal, onTerminate?: () => void) {
  if (declaredLengthExceeds(headers, MAX_PROXY_RESPONSE_BODY_BYTES)) {
    const error = new ProxyResponseTooLargeError();
    void body.cancel(error).catch(() => {});
    throw error;
  }
  return createCappedReadableStream(body, {
    maxBytes: MAX_PROXY_RESPONSE_BODY_BYTES,
    signal,
    onTerminate,
    createOverflowError: () => new ProxyResponseTooLargeError(),
    overflowCancelReason: (error) => error,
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
    if (!response.body) return { ok: true, response };
    const capped = cappedResponseBody(response.body, response.headers, timeout.signal, streamBody ? timeout.dispose : undefined);
    const result = new Response(streamBody ? capped : await new Response(capped).arrayBuffer(), {
      status: response.status, statusText: response.statusText, headers: response.headers,
    });
    streamOwnsTimeout = streamBody;
    return { ok: true, response: result };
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
