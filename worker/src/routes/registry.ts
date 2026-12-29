import type { DYNAMIC_ENDPOINT_DESCRIPTORS } from "@shared/lib/api-endpoints/dynamic";
import type { EndpointKey } from "@shared/lib/api-endpoints/definitions";
import { ADMIN_STATIC_ROUTES } from "./admin-routes";
import { getDynamicRouteMatch } from "./dynamic-routes";
import { MESSAGING_STATIC_ROUTES } from "./messaging-routes";
import { PUBLIC_STATIC_ROUTES } from "./public-routes";
import type { RouteMatch, StaticRouteDefinition } from "./shared";

type StaticEndpointKey = Exclude<EndpointKey, (typeof DYNAMIC_ENDPOINT_DESCRIPTORS)[number]["key"]>;

function indexRoutes<const Routes extends readonly StaticRouteDefinition[]>(routes: Routes) {
  // Object.fromEntries widens keys to string. Keep only the exact keys supplied by the bindings.
  const entries = routes.map((route) => [route.endpoint.key, route] as const);
  return Object.fromEntries(entries) as Record<Routes[number]["endpoint"]["key"], StaticRouteDefinition>;
}

const STATIC_ROUTES = indexRoutes([
  ...PUBLIC_STATIC_ROUTES,
  ...ADMIN_STATIC_ROUTES,
  ...MESSAGING_STATIC_ROUTES,
]) satisfies Record<StaticEndpointKey, StaticRouteDefinition>;

const STATIC_MATCHES = new Map<string, RouteMatch>(
  Object.values(STATIC_ROUTES).map(({ endpoint, handler }) => [
    endpoint.path,
    { endpoint, dependencies: endpoint.routeDependencies ?? [], methods: endpoint.methods, handle: handler },
  ]),
);

export function getRouteMatch(path: string): RouteMatch | null {
  return STATIC_MATCHES.get(path) ?? getDynamicRouteMatch(path);
}

export const ROUTER_STATIC_PATHS = [...STATIC_MATCHES.keys()];
