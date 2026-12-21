import {
  SAFETY_MAP_TEASER_KEY,
  SAFETY_MAP_TEASER_MOBILE_KEY,
  SAFETY_MAP_TEASER_MOBILE_WIDTH,
} from "@shared/lib/safety-map-artifacts";
import {
  SAFETY_MAP_LATEST_CACHE_CONTROL,
  getSafetyMapReadMethod,
  serveSafetyMapImage,
  safetyMapTextError,
  withoutSafetyMapBody,
  type SafetyMapContext,
} from "../lib/safety-map";

const MOBILE_WIDTH_PARAM = String(SAFETY_MAP_TEASER_MOBILE_WIDTH);

/**
 * The daily publisher's WebP teasers; the full PNG stays on map.png.
 * Supports `?w=400` for the 400×225 mobile teaser, gracefully falling back to
 * `safety-map:latest.webp` until the first refresh populates the mobile key.
 */
export const onRequest = async ({ request, env }: SafetyMapContext): Promise<Response> => {
  const method = getSafetyMapReadMethod(request);
  if (method === null) {
    return safetyMapTextError(405, "Method not allowed", { Allow: "GET, HEAD" });
  }
  const respond = (response: Response): Response => method === "HEAD" ? withoutSafetyMapBody(response) : response;
  const width = new URL(request.url).searchParams.get("w");
  if (width !== null && width !== MOBILE_WIDTH_PARAM) {
    return respond(safetyMapTextError(400, `Invalid width; expected ${MOBILE_WIDTH_PARAM}`));
  }
  const keys = width === MOBILE_WIDTH_PARAM ? [SAFETY_MAP_TEASER_MOBILE_KEY, SAFETY_MAP_TEASER_KEY] : [SAFETY_MAP_TEASER_KEY];
  return respond(await serveSafetyMapImage(env, keys, "image/webp", SAFETY_MAP_LATEST_CACHE_CONTROL));
};
