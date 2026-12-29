import { decodeStrictPathSegment } from "../lib/worker-coin-id";
import { DYNAMIC_ENDPOINT_DESCRIPTORS, getDynamicEndpointDescriptorByKey } from "@shared/lib/api-endpoints/dynamic";
import { matchDynamicAdminEndpoint } from "@shared/lib/api-endpoints/validation";
import type { DynamicAdminEndpointMatch, EndpointMethod } from "@shared/lib/api-endpoints/definitions";
import { dynamicAdminAction } from "./admin-idempotency";
import { runLazyAdminRoute } from "../lib/route-wrappers";
import { errorResponse } from "../lib/api-response";
import {
  defineDynamicRoute,
  type DynamicRouteDefinition,
  type FullRouteContext,
  type RouteDependency,
  type RouteMatch,
} from "./shared";

/** Decode a raw URI segment and resolve it to a canonical stablecoin id.
 * Returns `{ canonicalId }` on success or a ready `Response` on failure. */
async function decodeAndResolveStablecoinId(
  raw: string,
  malformedMessage: string,
): Promise<{ canonicalId: string } | Response> {
  const id = decodeStrictPathSegment(raw);
  if (id === 400) return errorResponse(400, malformedMessage);
  if (id === 404) return errorResponse(404, "Not found");
  const { resolveOrReject } = await import("../lib/api-params");
  return resolveOrReject(id);
}

async function resolveDynamicStablecoinRoute(
  match: RegExpMatchArray,
  handler: (canonicalId: string) => Promise<Response>,
): Promise<Response> {
  const resolved = await decodeAndResolveStablecoinId(match[1], "Malformed URI");
  if (resolved instanceof Response) {
    return resolved;
  }
  return handler(resolved.canonicalId);
}

type DynamicEndpointDescriptorKey = Parameters<typeof getDynamicEndpointDescriptorByKey>[0];
type DynamicAdminEndpointKey = DynamicAdminEndpointMatch["key"];
type ExpandedDynamicAdminEndpointMatch<T extends DynamicAdminEndpointMatch = DynamicAdminEndpointMatch> =
  T extends DynamicAdminEndpointMatch
    ? T["key"] extends infer Key
      ? Key extends DynamicAdminEndpointKey
        ? Omit<T, "key"> & { key: Key }
        : never
      : never
    : never;
type DynamicAdminEndpointFor<Key extends DynamicAdminEndpointKey> = Extract<
  ExpandedDynamicAdminEndpointMatch,
  { key: Key }
>;
type DynamicAdminRouteBinding = {
  dependencies: readonly RouteDependency[];
  methods: readonly EndpointMethod[];
  loadHandler: () => Promise<(routeCtx: FullRouteContext, dynamicAdminEndpoint: DynamicAdminEndpointMatch) => Promise<Response>>;
};
type DynamicAdminRouteBindingMap = {
  [Key in DynamicAdminEndpointKey]: DynamicAdminRouteBinding;
};

function requireDynamicEndpointDescriptor(key: DynamicEndpointDescriptorKey) {
  const descriptor = getDynamicEndpointDescriptorByKey(key);
  if (!descriptor) {
    throw new Error(`Dynamic endpoint descriptor "${key}" must be declared in shared/lib/api-endpoints/dynamic.ts`);
  }
  return descriptor;
}

function defineDynamicRouteFromDescriptor(
  key: DynamicEndpointDescriptorKey,
  handle: DynamicRouteDefinition["handle"],
): DynamicRouteDefinition {
  const descriptor = requireDynamicEndpointDescriptor(key);
  return defineDynamicRoute(key, descriptor.pattern, descriptor.routeDependencies, descriptor.methods, handle);
}

const DYNAMIC_ROUTE_DEFINITIONS = [
  defineDynamicRouteFromDescriptor("stablecoin-summary", (routeCtx, match) =>
    resolveDynamicStablecoinRoute(match, async (canonicalId) => {
      const { handleStablecoinSummary } = await import("../api/stablecoin-summary");
      return handleStablecoinSummary(routeCtx.db, canonicalId);
    }),
  ),
  defineDynamicRouteFromDescriptor("stablecoin-reserves", (routeCtx, match) =>
    resolveDynamicStablecoinRoute(match, async (canonicalId) => {
      const { handleStablecoinReserves } = await import("../api/stablecoin-reserves");
      return handleStablecoinReserves(routeCtx.db, canonicalId);
    }),
  ),
  defineDynamicRouteFromDescriptor("stablecoin-detail", (routeCtx, match) =>
    resolveDynamicStablecoinRoute(match, async (canonicalId) => {
      const { handleStablecoinDetail } = await import("../api/stablecoin-detail");
      return handleStablecoinDetail(routeCtx.db, canonicalId, routeCtx.execCtx, routeCtx.coingeckoApiKey);
    }),
  ),
  defineDynamicRouteFromDescriptor("stablecoin-live-summary", (routeCtx, match) =>
    resolveDynamicStablecoinRoute(match, async (canonicalId) => {
      // Keep provider strategy code out of unrelated routes' initial module graph.
      const { handleStablecoinLiveSummary } = await import("../api/stablecoin-live-summary");
      return handleStablecoinLiveSummary(routeCtx.db, canonicalId, routeCtx.execCtx, routeCtx.coingeckoApiKey);
    }),
  ),
  defineDynamicRouteFromDescriptor("compliance-coin", async (_routeCtx, match) => {
    const { decodeWorkerCoinPathId } = await import("../lib/worker-coin-id");
    const resolved = decodeWorkerCoinPathId(match[1], { malformedMessage: "Malformed URI" });
    if (resolved instanceof Response) return resolved;
    const { handleComplianceCoin } = await import("../api/compliance");
    return handleComplianceCoin(resolved.canonicalId);
  }),
  defineDynamicRouteFromDescriptor("safety-badge", async (routeCtx, match) => {
    const { decodeWorkerCoinPathId } = await import("../lib/worker-coin-id");
    const resolved = decodeWorkerCoinPathId(match[1], { activeOnly: true, malformedMessage: "Malformed URI" });
    if (resolved instanceof Response) return resolved;
    const { handleSafetyBadge } = await import("../api/badge");
    return handleSafetyBadge(routeCtx.db, resolved.canonicalId, routeCtx.url, routeCtx.request.method);
  }),
  defineDynamicRouteFromDescriptor("og-image", async (routeCtx) => {
    // The handler owns capture decoding for the dated routes and legacy redirects.
    const { handleOg } = await import("../api/og");
    return handleOg(routeCtx.db, routeCtx.url.pathname, routeCtx.url.searchParams.get("fallback"), routeCtx.request.method).then(
      (response) => response ?? errorResponse(404, "Unknown OG route"),
    );
  }),
  defineDynamicRouteFromDescriptor("snapshot-day", async (routeCtx, match) => {
    const { handleSnapshotDay } = await import("../api/snapshot");
    return handleSnapshotDay(
      routeCtx.db,
      match[1],
      routeCtx,
      routeCtx.publicSnapshotArchiveBucket,
      routeCtx.request.signal,
    );
  }),
  defineDynamicRouteFromDescriptor("snapshot-coin", async (routeCtx, match) => {
    // Resolve alias ids so /api/snapshot/<date>/stablecoin/<alias> 404s
    // consistently with sibling /api/stablecoin/<id> endpoints rather
    // than misattributing the snapshot row to the wrong canonical id.
    const resolved = await decodeAndResolveStablecoinId(match[2], "Malformed stablecoin id");
    if (resolved instanceof Response) {
      return resolved;
    }
    const { handleSnapshotCoin } = await import("../api/snapshot");
    return handleSnapshotCoin(
      routeCtx.db,
      match[1],
      resolved.canonicalId,
      routeCtx,
      routeCtx.publicSnapshotArchiveBucket,
      routeCtx.request.signal,
    );
  }),
] as const satisfies readonly DynamicRouteDefinition[];

function defineDynamicAdminRouteBinding<Key extends DynamicAdminEndpointKey>(
  key: Key,
  loadHandler: () => Promise<
    (routeCtx: FullRouteContext, dynamicAdminEndpoint: DynamicAdminEndpointFor<Key>) => Promise<Response>
  >,
): DynamicAdminRouteBinding {
  const descriptor = requireDynamicEndpointDescriptor(key);
  return {
    dependencies: descriptor.routeDependencies,
    methods: descriptor.methods,
    // `bindMatchedDynamicAdminRoute` looks the binding up by the matched key, so
    // the handler can only ever receive its own endpoint match.
    loadHandler: loadHandler as DynamicAdminRouteBinding["loadHandler"],
  };
}

const DYNAMIC_ADMIN_ROUTE_BINDINGS = {
  "api-key-update": defineDynamicAdminRouteBinding("api-key-update", async () => {
    const { handleApiKeyUpdateRoute } = await import("../api/api-keys");
    return (routeCtx, dynamicAdminEndpoint) =>
      handleApiKeyUpdateRoute({ ...routeCtx, apiKeyId: dynamicAdminEndpoint.apiKeyId });
  }),
  "api-key-deactivate": defineDynamicAdminRouteBinding("api-key-deactivate", async () => {
    const { handleApiKeyDeactivateRoute } = await import("../api/api-keys");
    return (routeCtx, dynamicAdminEndpoint) =>
      handleApiKeyDeactivateRoute({ ...routeCtx, apiKeyId: dynamicAdminEndpoint.apiKeyId });
  }),
  "api-key-rotate": defineDynamicAdminRouteBinding("api-key-rotate", async () => {
    const { handleApiKeyRotateRoute } = await import("../api/api-keys");
    return (routeCtx, dynamicAdminEndpoint) =>
      handleApiKeyRotateRoute({ ...routeCtx, apiKeyId: dynamicAdminEndpoint.apiKeyId });
  }),
} satisfies DynamicAdminRouteBindingMap;

export const DYNAMIC_ADMIN_ROUTE_HANDLER_KEYS = Object.freeze(
  Object.keys(DYNAMIC_ADMIN_ROUTE_BINDINGS) as DynamicAdminEndpointKey[],
);

function assertDynamicAdminRouteBindings(): void {
  const descriptorKeys = DYNAMIC_ENDPOINT_DESCRIPTORS.filter((descriptor) => descriptor.adminRequired)
    .map((descriptor) => descriptor.key)
    .sort();
  const bindingKeys = [...DYNAMIC_ADMIN_ROUTE_HANDLER_KEYS].sort();
  if (descriptorKeys.length !== bindingKeys.length || descriptorKeys.some((key, index) => key !== bindingKeys[index])) {
    throw new Error(
      `Dynamic admin route bindings must match shared descriptors. descriptors=${descriptorKeys.join(",")} bindings=${bindingKeys.join(",")}`,
    );
  }
}

assertDynamicAdminRouteBindings();

function bindMatchedDynamicAdminRoute(dynamicAdminEndpoint: DynamicAdminEndpointMatch): RouteMatch {
  const binding = DYNAMIC_ADMIN_ROUTE_BINDINGS[dynamicAdminEndpoint.key];
  return {
    routeKey: dynamicAdminEndpoint.key,
    dependencies: binding.dependencies,
    methods: binding.methods,
    handle: (routeCtx) => runLazyAdminRoute(
      routeCtx,
      async () => {
        const handler = await binding.loadHandler();
        return () => handler(routeCtx, dynamicAdminEndpoint);
      },
      dynamicAdminAction(dynamicAdminEndpoint.key),
    ),
  };
}

export function getDynamicRouteMatch(path: string): RouteMatch | null {
  const dynamicAdminEndpoint = matchDynamicAdminEndpoint(path);
  if (dynamicAdminEndpoint) {
    return bindMatchedDynamicAdminRoute(dynamicAdminEndpoint);
  }

  for (const definition of DYNAMIC_ROUTE_DEFINITIONS) {
    const match = path.match(definition.pattern);
    if (match) {
      return {
        routeKey: definition.key,
        dependencies: definition.dependencies,
        methods: definition.methods,
        handle: (routeCtx) => definition.handle(routeCtx, match),
      };
    }
  }

  return null;
}
