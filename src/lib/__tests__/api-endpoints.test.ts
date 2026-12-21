import { describe, expect, it } from "vitest";
import {
  API_PATHS,
  DYNAMIC_ENDPOINT_DESCRIPTORS,
  getEndpointDefinition,
  getEndpointDefinitionByKey,
  getSiteDataAccess,
  getPublicApiAccess,
  getProbePaths,
  getStatusPageActions,
  ENDPOINT_DEFINITIONS,
  findDynamicEndpointDescriptor,
  getDynamicEndpointDescriptorByKey,
  STATIC_ENDPOINT_ROUTE_DEFINITIONS,
  getStaticEndpointDependenciesByKey,
  isAdminLikePath,
  isAdminPath,
  isCacheBypassPath,
  isStaticEndpointPath,
  isProtectedPublicApiPath,
  isSiteDataAllowedPath,
  matchDynamicAdminEndpoint,
  validateEndpointMethod,
} from "@shared/lib/api-endpoints";
import { STRICT_CONTRACT_PATHS_LIST } from "@shared/lib/api-endpoints";
import { ENDPOINT_ASSERTIONS, assertPathCoverage, resolveContractSmokePaths } from "../../../scripts/maintenance/smoke-api.mjs";
import { ADMIN_API_QUERY_DESCRIPTORS } from "../admin-api-query-descriptors";

describe("api endpoint registry", () => {
  it("explicitly opts request attribution readers into measurement v2", () => {
    const url = new URL(ADMIN_API_QUERY_DESCRIPTORS.requestSourceStats.path as string, "https://ops-api.pharos.watch");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      measurementVersion: "2", hours: "24", bucketSec: "3600", routeLimit: "5", apiKeyLimit: "25",
    });
  });

  it("forwards the caller's attribution measurement version without importing response schemas", () => {
    const url = new URL(API_PATHS.requestSourceStats({ measurementVersion: 3 }), "https://ops-api.pharos.watch");
    expect(url.searchParams.get("measurementVersion")).toBe("3");
  });

  it("publishes runnable probes in the correct security groups", () => {
    const publicPaths = getProbePaths("public");
    const adminPaths = getProbePaths("admin");
    const manualPaths = getProbePaths("manual");
    expect(publicPaths).toContain("/api/stablecoins");
    expect(publicPaths).toContain("/api/health");
    expect(publicPaths).toContain("/api/stablecoin/pyusd-paypal");
    expect(adminPaths).toEqual([
      "/api/status",
      "/api/status-history?limit=10",
      "/api/reserve-attempt-history?coin=usdc-circle&limit=10",
      "/api/debug-sync-state",
    ]);
    expect(manualPaths).toContain("/api/backfill-dews");
    expect(manualPaths).toContain("/api/trigger-digest");
    for (const path of [...publicPaths, ...adminPaths, ...manualPaths]) {
      expect(path).not.toMatch(/:[a-z]/i);
      expect(path).toMatch(/^\/api\//);
    }
    for (const path of publicPaths) {
      expect(isAdminPath(new URL(path, "https://api.pharos.watch").pathname)).toBe(false);
      expect(adminPaths).not.toContain(path);
      expect(manualPaths).not.toContain(path);
    }
    for (const path of [...adminPaths, ...manualPaths]) {
      expect(isAdminPath(new URL(path, "https://api.pharos.watch").pathname)).toBe(true);
    }
  });

  it("registers cron detail as an uncached operator-only GET endpoint", () => {
    const path = "/api/status-cron-detail";
    expect(getEndpointDefinitionByKey("status-cron-detail")).toMatchObject({
      path, methods: ["GET"], adminRequired: true, mutatingAdmin: false,
      cacheBypass: true, publicApiAccess: "exempt", siteDataAccess: "denied",
    });
    expect(STATIC_ENDPOINT_ROUTE_DEFINITIONS.map((endpoint) => endpoint.key)).toContain("status-cron-detail");
    expect(isAdminPath(path)).toBe(true);
    expect(isCacheBypassPath(path)).toBe(true);
    expect(isSiteDataAllowedPath(path)).toBe(false);
    expect(validateEndpointMethod(new URL(`${path}?job=sync-stablecoins`, "https://ops-api.pharos.watch"), "GET")).toBeNull();
    expect(validateEndpointMethod(new URL(path, "https://ops-api.pharos.watch"), "POST")).toMatchObject({
      allowedMethods: ["GET"],
    });
    expect(getProbePaths("public")).not.toContain(path);
  });

  it("keeps credentialed build transport outside browser proxy access and public probes", () => {
    const path = "/api/stablecoin-detail-snapshot-inputs";
    expect(getEndpointDefinitionByKey("stablecoin-detail-snapshot-inputs")).toMatchObject({
      publicApiAccess: "site-only", siteDataAccess: "denied", cacheBypass: true, methods: ["GET"],
    });
    expect(getPublicApiAccess(path)).toBe("site-only");
    expect(isProtectedPublicApiPath(path)).toBe(false);
    expect(isSiteDataAllowedPath(path)).toBe(false);
    for (const group of ["public", "admin", "manual"] as const) {
      expect(getProbePaths(group).some((probe) => probe.split("?")[0] === path)).toBe(false);
    }
  });

  it("keeps dynamic endpoints out of the static route table", () => {
    expect(STATIC_ENDPOINT_ROUTE_DEFINITIONS.every((endpoint) => isStaticEndpointPath(endpoint.path))).toBe(true);
    expect(STATIC_ENDPOINT_ROUTE_DEFINITIONS.map((endpoint) => endpoint.key)).not.toContain("stablecoin-detail");
  });

  it("resolves static endpoint dependency policies by key", () => {
    expect(getStaticEndpointDependenciesByKey("status")).toEqual([
      "coingeckoApiKey",
      "cloudflareD1StatusConfig",
      "workerStatusConfig",
    ]);
    expect(getStaticEndpointDependenciesByKey("stablecoin-detail")).toBeUndefined();
  });

  it("flags mutating admin paths for method guards", () => {
    expect(getEndpointDefinition("/api/remediate-blacklist-amount-gaps")?.mutatingAdmin).toBe(true);
    expect(getEndpointDefinition("/api/trigger-digest")?.mutatingAdmin).toBe(true);
    expect(getEndpointDefinition("/api/backfill-dews")?.mutatingAdmin).toBe(true);
    expect(getEndpointDefinition("/api/stablecoins")?.mutatingAdmin).toBe(false);
  });

  it("flags cache-bypass paths for edge cache skip rules", () => {
    expect(isCacheBypassPath("/api/health")).toBe(false);
    expect(isCacheBypassPath("/api/status")).toBe(true);
    expect(isCacheBypassPath("/api/backfill-dews")).toBe(true);
    expect(isCacheBypassPath("/api/feedback")).toBe(true);
    expect(isCacheBypassPath("/api/telegram-mini-app/session")).toBe(true);
    expect(isCacheBypassPath("/api/telegram-mini-app/mutate")).toBe(true);
    expect(isCacheBypassPath("/api/stablecoins")).toBe(false);
    expect(getPublicApiAccess("/api/health")).toBe("exempt");
  });

  it("matches dynamic admin routes from the shared registry", () => {
    expect(matchDynamicAdminEndpoint("/api/api-keys/7/update")).toEqual({
      key: "api-key-update",
      path: "/api/api-keys/7/update",
      apiKeyId: 7,
      methods: ["POST"],
    });
    expect(matchDynamicAdminEndpoint("/api/api-keys/0/update")).toBeNull();
    expect(matchDynamicAdminEndpoint("/api/api-keys/9007199254740992/update")).toBeNull();
    expect(isAdminPath("/api/status")).toBe(true);
    expect(isAdminPath("/api/api-keys")).toBe(true);
    expect(isAdminPath("/api/request-source-stats")).toBe(true);
    expect(isAdminPath("/api/api-keys/7/rotate")).toBe(true);
    expect(isAdminPath("/api/api-keys/0/update")).toBe(false);
    expect(isAdminPath("/api/stablecoins")).toBe(false);
  });

  it("flags malformed admin-family paths before descriptor matching", () => {
    expect(isAdminLikePath("/api/status")).toBe(true);
    expect(isAdminLikePath("/api/status/extra")).toBe(true);
    expect(isAdminLikePath("/api/api-keys")).toBe(true);
    expect(isAdminLikePath("/api/api-keys/0/update")).toBe(true);
    expect(isAdminLikePath("/api/api-keys/not-a-number/rotate")).toBe(true);
    expect(isAdminLikePath("/api/api-keys/bad!/rotate")).toBe(true);
    expect(isAdminLikePath(API_PATHS.apiKeyEmailDeliveries())).toBe(true);
    expect(isAdminLikePath(API_PATHS.apiKeyEmailDeliveryRevoke())).toBe(true);
    expect(isAdminLikePath("/api/donor-key-claims")).toBe(false);
    expect(isAdminLikePath("/api/stablecoins")).toBe(false);
    expect(isAdminLikePath("/api/api-keys-administer")).toBe(false);
  });

  it("keeps the shared dynamic descriptor table aligned with current access and dependency policies", () => {
    expect(DYNAMIC_ENDPOINT_DESCRIPTORS).toHaveLength(12);

    expect(findDynamicEndpointDescriptor("/api/stablecoin/usdt-tether")).toMatchObject({
      key: "stablecoin-detail",
      publicApiAccess: "protected",
      siteDataAccess: "allowed",
      adminRequired: false,
      routeDependencies: ["coingeckoApiKey"],
      requestAttribution: {
        routeKey: "stablecoin-detail",
        routePath: "/api/stablecoin/:id",
      },
    });
    expect(findDynamicEndpointDescriptor("/api/stablecoin-live-summary/usdt-tether")).toMatchObject({
      key: "stablecoin-live-summary",
      methods: ["GET"],
      publicApiAccess: "site-only",
      siteDataAccess: "allowed",
      adminRequired: false,
      routeDependencies: ["coingeckoApiKey"],
      requestAttribution: {
        routeKey: "stablecoin-live-summary",
        routePath: "/api/stablecoin-live-summary/:id",
      },
    });
    expect(findDynamicEndpointDescriptor("/api/stablecoin-summary/usdc-circle")).toMatchObject({
      key: "stablecoin-summary",
      publicApiAccess: "protected",
      siteDataAccess: "allowed",
      adminRequired: false,
      routeDependencies: [],
    });
    expect(findDynamicEndpointDescriptor("/api/stablecoin-reserves/iusd-infinifi")).toMatchObject({
      key: "stablecoin-reserves",
      publicApiAccess: "protected",
      siteDataAccess: "allowed",
      adminRequired: false,
      routeDependencies: [],
    });
    expect(findDynamicEndpointDescriptor("/api/og/stablecoin/usdt-tether")).toMatchObject({
      key: "og-image",
      methods: ["GET", "HEAD"],
      publicApiAccess: "exempt",
      siteDataAccess: "denied",
      adminRequired: false,
      routeDependencies: [],
    });
    expect(API_PATHS.ogScorecard("safety-scores")).toBe("/api/og/v2/scorecard/safety-scores");
    expect(API_PATHS.ogScorecard("coin/with space")).toBe("/api/og/v2/scorecard/coin%2Fwith%20space");
    expect(findDynamicEndpointDescriptor(API_PATHS.ogScorecard("usdt-tether"))).toMatchObject({
      key: "og-image", methods: ["GET", "HEAD"], publicApiAccess: "exempt", siteDataAccess: "denied",
    });
    expect(getDynamicEndpointDescriptorByKey("api-key-rotate")).toMatchObject({
      methods: ["POST"],
      adminRequired: true,
      routeDependencies: ["apiKeyHashPepper"],
      siteDataAccess: "denied",
    });
    expect(getPublicApiAccess("/api/stablecoin/usdt-tether")).toBe("protected");
    expect(getSiteDataAccess("/api/stablecoin/usdt-tether")).toBe("allowed");
    expect(getPublicApiAccess("/api/stablecoin-live-summary/usdt-tether")).toBe("site-only");
    expect(getSiteDataAccess("/api/stablecoin-live-summary/usdt-tether")).toBe("allowed");
    expect(getPublicApiAccess("/api/og/stablecoin/usdt-tether")).toBe("exempt");
    expect(getSiteDataAccess("/api/og/stablecoin/usdt-tether")).toBe("denied");
    expect(getPublicApiAccess("/api/api-keys/0/update")).toBeNull();
    expect(getSiteDataAccess("/api/api-keys/0/update")).toBeNull();
  });

  it.each([
    ["/api/yield-rankings?projection=summary", "GET"],
    ["/api/stablecoins", "GET"],
    ["/api/feedback", "POST"],
    ["/api/telegram-mini-app/session", "POST"],
    ["/api/telegram-mini-app/mutate", "POST"],
    ["/api/api-keys", "GET"],
    ["/api/api-keys", "POST"],
    ["/api/request-source-stats", "GET"],
    ["/api/stablecoin/1", "GET"],
    ["/api/stablecoin-summary/1", "GET"],
    ["/api/og/stablecoin/usdt-tether", "HEAD"],
    ["/api/api-keys/1/update", "POST"],
    ["/api/api-keys/1/deactivate", "POST"],
    ["/api/api-keys/1/rotate", "POST"],
    ["/api/backfill-dews", "GET"],
    ["/api/backfill-dews?repair=refresh-current&dry-run=true", "GET"],
    ["/api/backfill-dews", "POST"],
  ])("allows %s via %s", (path, method) => {
    expect(validateEndpointMethod(new URL(path, "https://api.pharos.watch"), method)).toBeNull();
  });

  it.each([
    ["/api/og/stablecoin/usdt-tether", "POST", ["GET", "HEAD"]],
    ["/api/stablecoins", "POST", ["GET"]],
    ["/api/stablecoins", "HEAD", ["GET"]],
    ["/api/trigger-digest", "GET", ["POST"]],
    ["/api/backfill-dews?repair=refresh-current", "GET", ["POST"]],
    ["/api/feedback", "GET", ["POST"]],
    ["/api/telegram-mini-app/session", "GET", ["POST"]],
    ["/api/credential-lifecycle-summary", "POST", ["GET"]],
    ["/api/api-keys/1/rotate", "GET", ["POST"]],
    ["/api/unknown", "POST", ["GET"]],
    ["/api/stablecoins", "DELETE", ["GET"]],
  ] as const)("rejects %s via %s with usable allowed methods", (path, method, allowedMethods) => {
    expect(validateEndpointMethod(new URL(path, "https://api.pharos.watch"), method))
      .toMatchObject({ allowedMethods });
  });

  it("keeps public-auth and site-data policies aligned", () => {
    expect(getPublicApiAccess("/api/stablecoins")).toBe("protected");
    expect(getPublicApiAccess("/api/health")).toBe("exempt");
    expect(getPublicApiAccess("/api/safety-grades")).toBe("exempt");
    expect(getPublicApiAccess("/api/report-cards/v9")).toBe("protected");
    expect(getPublicApiAccess("/api/donor-key-claims")).toBe("exempt");
    expect(getPublicApiAccess("/api/telegram-mini-app/session")).toBe("exempt");
    expect(getPublicApiAccess("/api/telegram-mini-app/mutate")).toBe("exempt");
    expect(getPublicApiAccess("/api/public-status-history")).toBe("protected");
    expect(getPublicApiAccess("/api/events")).toBe("protected");
    expect(getPublicApiAccess("/api/telegram-pulse")).toBe("protected");
    expect(getPublicApiAccess("/api/report-cards/v9-preview")).toBeNull();
    expect(getPublicApiAccess("/api/report-cards/v9-preview-412d818c031b7bc5")).toBeNull();
    expect(getPublicApiAccess("/api/og/stablecoin/usdt-tether")).toBe("exempt");
    expect(isProtectedPublicApiPath("/api/stablecoins")).toBe(true);
    expect(isProtectedPublicApiPath("/api/health")).toBe(false);
    expect(isProtectedPublicApiPath("/api/public-status-history")).toBe(true);
    expect(isProtectedPublicApiPath("/api/telegram-pulse")).toBe(true);
    expect(getSiteDataAccess("/api/stablecoins")).toBe("allowed");
    expect(getSiteDataAccess("/api/public-status-history")).toBe("allowed");
    expect(getSiteDataAccess("/api/events")).toBe("allowed");
    expect(getSiteDataAccess("/api/telegram-pulse")).toBe("allowed");
    expect(getSiteDataAccess("/api/telegram-mini-app/session")).toBe("denied");
    expect(getSiteDataAccess("/api/telegram-mini-app/mutate")).toBe("denied");
    expect(getSiteDataAccess("/api/api-keys")).toBe("denied");
    expect(getSiteDataAccess("/api/stablecoin-summary/usdt-tether")).toBe("allowed");
    expect(isSiteDataAllowedPath("/api/stablecoins")).toBe(true);
    expect(isSiteDataAllowedPath("/api/stablecoin/usdt-tether")).toBe(true);
    expect(isSiteDataAllowedPath("/api/stablecoin-summary/usdt-tether")).toBe(true);
    expect(isSiteDataAllowedPath("/api/public-status-history")).toBe(true);
    expect(isSiteDataAllowedPath("/api/events")).toBe(true);
    expect(isSiteDataAllowedPath("/api/telegram-pulse")).toBe(true);
    expect(isSiteDataAllowedPath("/api/status")).toBe(false);
  });

  it("provides independently specified status-action safety policies in UI order", () => {
    expect(getStatusPageActions().map(({ path, method, destructive, acceptsStablecoinFilter, group }) =>
      [path, method, destructive, acceptsStablecoinFilter, group],
    )).toEqual([
      ["/api/trigger-digest", "POST", false, false, "communications"],
      ["/api/trigger-yield-coverage-audit", "POST", false, false, "audit"],
      ["/api/reset-blacklist-sync", "POST", true, false, "recovery"],
      ["/api/debug-sync-state", "GET", false, false, "audit"],
      ["/api/remediate-blacklist-amount-gaps", "POST", false, true, "recovery"],
      ["/api/backfill-dews", "GET", false, false, "audit"],
    ]);
  });

  it("requires structured operator metadata for every status-page action", () => {
    const actions = getStatusPageActions();
    expect(actions).toHaveLength(6);

    for (const action of actions) {
      expect(action.kind).toMatch(/^(inspect|backfill|repair|reset|communication)$/);
      expect(action.risk).toMatch(/^(read-only|low|moderate|high)$/);
      expect(action.expectedDuration.length).toBeGreaterThan(0);
      expect(action.preconditions).toBeInstanceOf(Array);
      expect(action.blockedBy).toBeInstanceOf(Array);
      expect(action.resultMode).toMatch(/^(immediate|queued|continuation)$/);
      expect(action.acceptsStablecoinFilter).toBe(action.scope.type === "asset-or-batch");
      if (action.dryRun.supported) {
        expect(action.dryRun.default).toBe(true);
        expect(action.dryRun.queryParam).toMatch(/^(dry-run|dryRun)$/);
      } else {
        expect(action.dryRun.default).toBe(false);
      }
    }
  });

  it("matches status-action dry-run metadata to independent query and method contracts", () => {
    expect(getStatusPageActions().flatMap((action) => action.dryRun.supported ? [[
      action.path, action.dryRun.queryParam, action.dryRun.liveSupported,
      action.dryRun.dryRunMethod ?? action.method, action.dryRun.liveMethod ?? action.method,
    ]] : [])).toEqual([
      ["/api/remediate-blacklist-amount-gaps", "dryRun", true, "POST", "POST"],
    ]);
  });

  it("does not infer status-page action paths from probe paths", () => {
    const actionPaths = new Set(getStatusPageActions().map((action) => action.path));

    for (const endpoint of ENDPOINT_DEFINITIONS) {
      if (!endpoint.statusPageAction || !endpoint.probePath || endpoint.statusPageAction.path) continue;
      expect(actionPaths.has(endpoint.probePath), endpoint.key).toBe(false);
      expect(actionPaths.has(endpoint.path), endpoint.key).toBe(true);
    }
  });

  it("keeps strict contract path list unique", () => {
    expect(new Set(STRICT_CONTRACT_PATHS_LIST).size).toBe(STRICT_CONTRACT_PATHS_LIST.length);
  });

  it("keeps public smoke assertions aligned with externally reachable strict paths", () => {
    const publicStrictPaths = ENDPOINT_DEFINITIONS
      .filter((endpoint) => endpoint.strictContract && endpoint.publicApiAccess !== "site-only")
      .map((endpoint) => endpoint.probePath ?? endpoint.path);
    expect(resolveContractSmokePaths("full")).toEqual(publicStrictPaths);
    expect(() => assertPathCoverage(publicStrictPaths, ENDPOINT_ASSERTIONS)).not.toThrow();
  });

  it("retains strict site-only router contracts without adding public smoke requests", () => {
    const siteOnlyStrictPaths = ENDPOINT_DEFINITIONS
      .filter((endpoint) => endpoint.strictContract && endpoint.publicApiAccess === "site-only")
      .map((endpoint) => endpoint.path);
    expect(siteOnlyStrictPaths.length).toBeGreaterThan(0);
    for (const path of siteOnlyStrictPaths) {
      expect(STRICT_CONTRACT_PATHS_LIST).toContain(path);
      expect(resolveContractSmokePaths("full")).not.toContain(path);
      expect(resolveContractSmokePaths("canary")).not.toContain(path);
      expect(Object.keys(ENDPOINT_ASSERTIONS)).not.toContain(path);
    }
  });

  it("keeps dynamic descriptor access and dependency fields aligned with static definitions", () => {
    // These 5 endpoints appear in both DYNAMIC_ENDPOINT_DESCRIPTORS and ENDPOINT_DEFINITIONS.
    // Assert that access and dependency fields are kept in sync so a silent drift cannot occur.
    const overlappingKeys = [
      "stablecoin-detail",
      "stablecoin-summary",
      "stablecoin-reserves",
      "snapshot-day",
      "snapshot-coin",
    ] as const;

    for (const key of overlappingKeys) {
      const dynamic = DYNAMIC_ENDPOINT_DESCRIPTORS.find((d) => d.key === key);
      const staticDef = getEndpointDefinitionByKey(key);
      expect(dynamic, `dynamic descriptor missing for ${key}`).toBeDefined();
      expect(staticDef, `static definition missing for ${key}`).toBeDefined();
      if (!dynamic || !staticDef) continue;

      expect(dynamic.publicApiAccess, `publicApiAccess mismatch for ${key}`).toBe(staticDef.publicApiAccess);
      expect(dynamic.siteDataAccess, `siteDataAccess mismatch for ${key}`).toBe(staticDef.siteDataAccess);
      expect(dynamic.adminRequired, `adminRequired mismatch for ${key}`).toBe(staticDef.adminRequired);
      expect([...dynamic.routeDependencies].sort(), `routeDependencies mismatch for ${key}`).toEqual(
        [...(staticDef.routeDependencies ?? [])].sort(),
      );
    }
  });
});
