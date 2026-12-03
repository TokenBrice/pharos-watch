import legacyRouteRedirects from "@shared/data/stablecoins/legacy-llama-redirects.generated.json";
import canonicalOrder from "@shared/data/stablecoins/canonical-order.json";
import { isLegacyStablecoinRedirectDestination } from "@shared/lib/legacy-stablecoin-redirect";
import { isCanonicalStablecoinId } from "@shared/lib/stablecoin-id";
import { buildYieldWorkbenchUrl } from "@shared/lib/urls";
import { parseYieldWorkbenchFallbackId } from "@shared/lib/yield-workbench-fallback";

interface StablecoinRouteEnv {
  ASSETS: {
    fetch: typeof fetch;
  };
}

const KNOWN_STABLECOIN_IDS = new Set<string>(canonicalOrder);
export function resolveLegacyStablecoinRedirect(
  url: URL,
  redirects: Readonly<Record<string, string>> = legacyRouteRedirects,
): string | null {
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length !== 2 || parts[0] !== "stablecoin" || !isCanonicalStablecoinId(parts[1])) return null;

  const destination = Object.hasOwn(redirects, parts[1]) ? redirects[parts[1]] : null;
  if (!destination || !isLegacyStablecoinRedirectDestination(destination, KNOWN_STABLECOIN_IDS)) return null;

  const target = new URL(destination, url);
  target.search = url.search;
  return target.toString();
}

export function resolveMissingYieldWorkbenchRedirect(
  url: URL,
  assetStatus: number,
  knownStablecoinIds: ReadonlySet<string> = KNOWN_STABLECOIN_IDS,
): string | null {
  if (assetStatus !== 404) return null;
  const id = parseYieldWorkbenchFallbackId(/^\/stablecoin\/([a-z0-9-]+)\/yield\/?$/.exec(url.pathname)?.[1]);
  if (!id || !knownStablecoinIds.has(id)) return null;

  return new URL(buildYieldWorkbenchUrl(id, url.search, url.hash), url).toString();
}

export const onRequest = async ({ request, env }: { request: Request; env: StablecoinRouteEnv }) => {
  const url = new URL(request.url);

  if (request.method === "GET" || request.method === "HEAD") {
    const match = /^\/stablecoin\/([^/]+)(.*)$/.exec(url.pathname);
    const canonicalId = match?.[1].toLowerCase();
    if (match && canonicalId && match[1] !== canonicalId && KNOWN_STABLECOIN_IDS.has(canonicalId)) {
      url.pathname = `/stablecoin/${canonicalId}${match[2] || "/"}`;
      return Response.redirect(url.toString(), 301);
    }

    const redirectTarget = resolveLegacyStablecoinRedirect(url);
    if (redirectTarget) {
      return Response.redirect(redirectTarget, 301);
    }
  }

  const assetResponse = await env.ASSETS.fetch(request);
  if (request.method === "GET" || request.method === "HEAD") {
    const redirectTarget = resolveMissingYieldWorkbenchRedirect(url, assetResponse.status);
    if (redirectTarget) {
      await assetResponse.body?.cancel();
      return Response.redirect(redirectTarget, 302);
    }
  }
  return assetResponse;
};
