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

function createIdleTimeoutStream(
  source: ReadableStream<Uint8Array>,
  idleTimeoutMs: number,
  timeoutReason: DOMException,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let terminated = false;
  let timerId: ReturnType<typeof setTimeout> | undefined;
  const clearTimer = () => {
    if (timerId !== undefined) {
      clearTimeout(timerId);
      timerId = undefined;
    }
  };
  const terminate = (): boolean => {
    if (terminated) return false;
    terminated = true;
    clearTimer();
    return true;
  };
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (terminated) return;
        timerId = setTimeout(() => {
          timerId = undefined;
          if (!terminate()) return;
          controller.error(timeoutReason);
          void reader.cancel(timeoutReason).catch(() => {});
        }, idleTimeoutMs);
        try {
          const result = await reader.read();
          clearTimer();
          if (terminated) return;
          if (result.done) {
            terminate();
            controller.close();
            return;
          }
          controller.enqueue(result.value);
        } catch (error) {
          if (terminate()) controller.error(error);
        }
      },
      cancel(reason) {
        terminate();
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}

function cappedResponseBody(
  body: ReadableStream<Uint8Array>,
  headers: Headers,
  signal: AbortSignal,
  idleTimeout?: { idleTimeoutMs: number; timeoutReason: DOMException },
) {
  if (declaredLengthExceeds(headers, MAX_PROXY_RESPONSE_BODY_BYTES)) {
    const error = new ProxyResponseTooLargeError();
    void body.cancel(error).catch(() => {});
    throw error;
  }
  const source = idleTimeout && Number.isFinite(idleTimeout.idleTimeoutMs) && idleTimeout.idleTimeoutMs > 0
    ? createIdleTimeoutStream(body, idleTimeout.idleTimeoutMs, idleTimeout.timeoutReason)
    : body;
  return createCappedReadableStream(source, {
    maxBytes: MAX_PROXY_RESPONSE_BODY_BYTES,
    signal,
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
  streamIdleTimeoutMs,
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
  /** Per-chunk idle-read timeout when `streamBody` is enabled; defaults to `timeoutMs`. */
  streamIdleTimeoutMs?: number;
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
    if (streamBody) {
      // Clear the header timeout once upstream headers arrive so active slow
      // downloads can finish; stalled upstream chunks still hit the idle cap.
      timeout.dispose();
      const capped = cappedResponseBody(response.body, response.headers, request.signal, {
        idleTimeoutMs: streamIdleTimeoutMs ?? timeoutMs,
        timeoutReason,
      });
      return {
        ok: true,
        response: new Response(capped, {
          status: response.status, statusText: response.statusText, headers: response.headers,
        }),
      };
    }
    const capped = cappedResponseBody(response.body, response.headers, timeout.signal);
    const result = new Response(await new Response(capped).arrayBuffer(), {
      status: response.status, statusText: response.statusText, headers: response.headers,
    });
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
    timeout.dispose();
  }
}
