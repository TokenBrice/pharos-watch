import { API_ORIGIN } from "@shared/lib/runtime-origins";

export const DEFAULT_MAINTENANCE_API_BASE_URL = API_ORIGIN;

export function buildMaintenanceApiRequest(
  apiPath: string,
  apiKey: string | null | undefined,
  baseUrl = DEFAULT_MAINTENANCE_API_BASE_URL,
): { url: string; headers: Record<string, string> } {
  const credential = apiKey?.trim();
  if (!credential) {
    throw new Error("PHAROS_API_KEY is required for live maintenance API requests");
  }

  const base = new URL(baseUrl);
  const url = new URL(apiPath, base);
  if (base.origin !== API_ORIGIN || url.origin !== base.origin || url.username || url.password || base.username || base.password) {
    throw new Error("Refusing to send PHAROS_API_KEY outside the trusted API origin");
  }

  return {
    url: url.href,
    headers: {
      accept: "application/json",
      "X-API-Key": credential,
    },
  };
}

/** Fixture servers on loopback are always uncredentialed. */
export async function fetchMaintenanceJson(apiPath: string, apiKey: string | undefined, {
  baseUrl = DEFAULT_MAINTENANCE_API_BASE_URL, timeoutMs = 30_000, fetchImpl = fetch, allowLocalFixture = false,
}: { baseUrl?: string; timeoutMs?: number; fetchImpl?: typeof fetch; allowLocalFixture?: boolean } = {}) {
  const base = new URL(baseUrl);
  const target = new URL(apiPath, base);
  const local = allowLocalFixture && target.origin === base.origin && base.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname);
  const { url, headers } = local ? { url: target.href, headers: { accept: "application/json" } }
    : buildMaintenanceApiRequest(apiPath, apiKey, baseUrl);
  return requestMaintenanceJson(url, headers, timeoutMs, fetchImpl);
}

export async function requestMaintenanceJson(url: string, headers: Record<string, string>, timeoutMs: number, fetchImpl = fetch) {
  const target = new URL(url);
  if (new Headers(headers).has("X-API-Key") && (target.origin !== API_ORIGIN || target.username || target.password)) throw new Error("Untrusted API origin");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { headers, redirect: "error", signal: controller.signal });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Pharos ${target.pathname} HTTP ${response.status}`);
    }
    const body: unknown = await response.json();
    return { body, headers: response.headers, status: response.status };
  } finally {
    clearTimeout(timer);
  }
}
