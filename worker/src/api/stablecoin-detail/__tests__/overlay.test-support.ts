import type { StablecoinsCacheLoadResult } from "../../../lib/stablecoins-cache";
import { detailResponse, resolveDetailOverlay } from "../price";

export async function overlayCanonicalDetailForTest(
  db: D1Database,
  stablecoinId: string,
  response: Response,
  publication?: StablecoinsCacheLoadResult,
): Promise<Response> {
  try {
    const source = response.ok ? {
      detail: await response.clone().json(), status: response.status, statusText: response.statusText,
      headers: response.headers, original: () => response,
    } : response;
    return detailResponse(await resolveDetailOverlay(db, stablecoinId, source, true, publication));
  } catch {
    return response;
  }
}
