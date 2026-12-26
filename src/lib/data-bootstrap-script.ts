import { SITE_SESSION_BROWSER_TTL_SEC, SITE_SESSION_CLOCK_LEEWAY_SEC } from "@shared/lib/site-session-constants";
import { resolveSiteDataProxyPath } from "@shared/lib/site-data-lane";
import { buildStablecoinUrl } from "@shared/lib/urls";
import { FRONTEND_API_QUERY_DESCRIPTORS } from "@/lib/api-query-descriptors";
import { PUBLIC_API_ACCEPT } from "@/lib/api-request-policy";
import { getSiteDataBootstrapPolicy } from "@/lib/api-url";
import type { DataBootstrapConfig } from "@/lib/data-bootstrap";
import { DEFAULT_REQUEST_TIMEOUT_MS } from "@/lib/request-lifecycle";
import { SITE_SESSION_EXPIRY_KEY } from "@/lib/site-session-script";

const DATA_BOOTSTRAP_CONFIG_VERSION = 1 as const;
export const DATA_BOOTSTRAP_SCRIPT_SRC = "/data-bootstrap.js?v=2";

/** Build-only JSON manifest; consumed by the static external `/data-bootstrap.js` loader. */
export function getHomepageDataBootstrapJson(): string {
  return serializeDataBootstrapConfig("/", [
    FRONTEND_API_QUERY_DESCRIPTORS.homepageSnapshot,
    FRONTEND_API_QUERY_DESCRIPTORS.stabilityIndex,
  ]);
}

/** Called only for the live-enabled, registry-resolved detail route. */
export function getStablecoinDetailDataBootstrapJson(id: string): string {
  return serializeDataBootstrapConfig(buildStablecoinUrl(id), [
    FRONTEND_API_QUERY_DESCRIPTORS.stablecoinLiveSummary(id),
  ]);
}

function serializeDataBootstrapConfig(route: string, descriptors: { path: string; queryKey: readonly unknown[] }[]): string {
  const config: DataBootstrapConfig = {
    version: DATA_BOOTSTRAP_CONFIG_VERSION,
    route,
    requests: descriptors.flatMap((descriptor) => {
      const url = resolveSiteDataProxyPath(descriptor.path, "GET");
      return url ? [{ key: JSON.stringify(descriptor.queryKey), url }] : [];
    }),
    accept: PUBLIC_API_ACCEPT,
    timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
    handoffMs: DEFAULT_REQUEST_TIMEOUT_MS * 2,
    policy: getSiteDataBootstrapPolicy(),
    session: {
      storageKey: SITE_SESSION_EXPIRY_KEY,
      maxLifetimeSec: SITE_SESSION_BROWSER_TTL_SEC + SITE_SESSION_CLOCK_LEEWAY_SEC,
    },
  };
  return JSON.stringify(config).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}
