export class JsonRpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

export async function jsonRpcCall(url: string, method: string, params: readonly unknown[], {
  id = 1, fetchImpl = fetch, timeoutMs = 15_000, signal, userAgent,
}: { id?: string | number; fetchImpl?: typeof fetch; timeoutMs?: number; signal?: AbortSignal; userAgent?: string } = {}): Promise<unknown> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const response = await fetchImpl(url, {
    method: "POST", redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { "Content-Type": "application/json", ...(userAgent && { "User-Agent": userAgent }) },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`${method} returned HTTP ${response.status}`);
  }
  const body = await response.json();
  if (body?.jsonrpc !== "2.0" || body.id !== id || Object.hasOwn(body, "result") === Object.hasOwn(body, "error")) {
    throw new Error(`${method} invalid JSON-RPC response`);
  }
  if (Object.hasOwn(body, "error")) {
    if (!Number.isSafeInteger(body.error?.code) || typeof body.error.message !== "string") throw new Error(`${method} invalid JSON-RPC error`);
    throw new JsonRpcError(body.error.code, body.error.message);
  }
  return body.result;
}
