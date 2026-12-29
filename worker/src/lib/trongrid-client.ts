import { admitSubrequest, type SubrequestBudget } from "./evm-logs";

export const TRONGRID_ORIGIN = "https://api.trongrid.io";
const MAX_PAGINATION_URL_LENGTH = 4096;

export function tronGridHeaders(apiKey?: string | null, json = false): Record<string, string> {
  const headers: Record<string, string> = {};
  if (json) headers["Content-Type"] = "application/json";
  if (apiKey) headers["TRON-PRO-API-KEY"] = apiKey;
  return headers;
}

/** Called immediately before each physical request, including retries. */
export function admitTronGridRequest(budget: SubrequestBudget, deadlineMs?: number): boolean {
  return (deadlineMs == null || Date.now() < deadlineMs) && admitSubrequest(budget);
}

/** Replay follows an absolute link only if every filter survives. The scan lane
 * accepts relative links and rebuilds the whole window from the fingerprint. */
export function validateTronGridPage(
  candidate: string,
  expected: URL,
  mode: "replay" | "fingerprint" = "replay",
): URL | null {
  if (!candidate || candidate.length > MAX_PAGINATION_URL_LENGTH) return null;
  try {
    const url = new URL(candidate, mode === "fingerprint" ? TRONGRID_ORIGIN : undefined);
    if (url.origin !== TRONGRID_ORIGIN || url.username || url.password || url.hash
      || url.pathname !== expected.pathname) return null;
    for (const [key, value] of expected.searchParams) {
      if (url.searchParams.get(key) !== value) return null;
    }
    for (const key of url.searchParams.keys()) {
      if (url.searchParams.getAll(key).length !== 1) return null;
      if (mode === "replay" && key !== "fingerprint" && !expected.searchParams.has(key)) return null;
    }
    return url;
  } catch {
    return null;
  }
}
