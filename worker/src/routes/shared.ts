import {
  getEndpointDefinitionByKey,
  type EndpointDefinitionByKey,
  type EndpointDependenciesForKey,
  type EndpointDefinition,
  type EndpointDependency,
  type EndpointKey,
  type EndpointMethod,
} from "@shared/lib/api-endpoints/definitions";
import type { AuthenticatedApiKey } from "../lib/api-key-core";
import type { ROUTE_DEPENDENCY_HYDRATORS } from "./dependency-hydrators";
import { staticAdminAction } from "./admin-idempotency";
import { runAdminRoute, runLazyAdminRoute } from "../lib/route-wrappers";
import type { InternalRouteProbe } from "../lib/catalog-action-audit";

/** Core context available to every route handler. */
export interface RouteContext {
  url: URL;
  db: D1Database;
  execCtx: ExecutionContext;
  request: Request;
  representationUrl?: string;
  trustedAdmin: boolean;
  requestLane?: "public-api" | "site-api" | null;
  apiKey?: AuthenticatedApiKey | null;
  publicSnapshotArchiveBucket?: R2Bucket;
  dlYieldsDisabled?: string;
  /** Set by in-process probers so canonical operator audit is skipped. */
  internalProbe?: InternalRouteProbe;
}

export type RouteDependency = EndpointDependency;

export type RouteDependencyFieldMap = {
  [Dependency in RouteDependency]: ReturnType<(typeof ROUTE_DEPENDENCY_HYDRATORS)[Dependency]>;
};

type UnionToIntersection<U> = (
  U extends unknown ? (value: U) => void : never
) extends ((value: infer I) => void)
  ? I
  : never;

type AllRouteDependencyFields = UnionToIntersection<RouteDependencyFieldMap[RouteDependency]>;

type RequiredRouteDependencyFields<Deps extends readonly RouteDependency[]> =
  [Deps[number]] extends [never]
    ? Record<never, never>
    : UnionToIntersection<RouteDependencyFieldMap[Deps[number]]>;

/** Full context shape used by generic routing internals before a route narrows its dependencies. */
export type FullRouteContext = RouteContext & Partial<AllRouteDependencyFields>;

/** Context seen by a route once its declared dependencies have been hydrated. */
export type RouteContextFor<Deps extends readonly RouteDependency[]> =
  RouteContext &
  Omit<Partial<AllRouteDependencyFields>, keyof RequiredRouteDependencyFields<Deps>> &
  RequiredRouteDependencyFields<Deps>;

export type StaticRouteHandler<K extends EndpointKey> = (context: RouteContextFor<EndpointDependenciesForKey<K>>) => Promise<Response>;

export type StaticRouteHandlerLoader<K extends EndpointKey> = () => Promise<StaticRouteHandler<K>>;

export interface StaticRouteDefinition<K extends EndpointKey = EndpointKey> {
  endpoint: EndpointDefinition & { key: K };
  handler: (context: FullRouteContext) => Promise<Response>;
}

export interface DynamicRouteDefinition {
  key: string;
  pattern: RegExp;
  dependencies: readonly RouteDependency[];
  methods: readonly EndpointMethod[];
  handle: (routeCtx: FullRouteContext, match: RegExpMatchArray) => Promise<Response>;
}

export interface RouteMatch {
  endpoint?: EndpointDefinition;
  /** Stable route identifier for dynamic routes (avoids logging raw paths with IDs). */
  routeKey?: string;
  dependencies: readonly RouteDependency[];
  methods: readonly EndpointMethod[];
  handle: (routeCtx: FullRouteContext) => Promise<Response>;
}

export type DynamicRouteHandler<Deps extends readonly RouteDependency[]> = (
  routeCtx: RouteContextFor<Deps>,
  match: RegExpMatchArray,
) => Promise<Response>;

function requireEndpoint<K extends EndpointKey>(key: K): EndpointDefinitionByKey<K> {
  const endpoint = getEndpointDefinitionByKey(key);
  if (!endpoint) {
    throw new Error(`Router endpoint key "${key}" must be declared in ENDPOINT_DEFINITIONS`);
  }
  return endpoint as EndpointDefinitionByKey<K>;
}

export function defineStaticRoute<K extends EndpointKey>(key: K, handler: StaticRouteHandler<K>): StaticRouteDefinition<K> {
  const endpoint = requireEndpoint(key);
  const invoke = handler as StaticRouteDefinition["handler"];
  if (!endpoint.adminRequired) return { endpoint, handler: invoke };

  return {
    endpoint,
    handler: (ctx) => runAdminRoute(ctx, () => invoke(ctx), staticAdminAction(key, endpoint.mutatingAdmin, ctx.request)),
  };
}

/** Keep route modules out of the isolate until their endpoint is actually invoked. */
export function defineLazyStaticRoute<K extends EndpointKey>(
  key: K,
  loadHandler: StaticRouteHandlerLoader<K>,
): StaticRouteDefinition<K> {
  const endpoint = requireEndpoint(key);
  if (!endpoint.adminRequired) {
    return {
      endpoint,
      handler: async (context) => {
        const handler = (await loadHandler()) as StaticRouteDefinition["handler"];
        return handler(context);
      },
    };
  }
  return {
    endpoint,
    handler: (ctx) => runLazyAdminRoute(
      ctx,
      async () => {
        const handler = (await loadHandler()) as StaticRouteDefinition["handler"];
        return () => handler(ctx);
      },
      staticAdminAction(key, endpoint.mutatingAdmin, ctx.request),
    ),
  };
}

type LazyHandlerLoader<TArgs extends readonly unknown[]> = () => Promise<
  (...args: TArgs) => Promise<Response>
>;

export function defineLazyDbRoute<K extends EndpointKey>(
  key: K,
  loadHandler: LazyHandlerLoader<readonly [D1Database]>,
): StaticRouteDefinition<K> {
  return defineLazyStaticRoute(key, async () => {
    const handler = await loadHandler();
    return ({ db }) => handler(db);
  });
}

export function defineLazyDbUrlRoute<K extends EndpointKey>(
  key: K,
  loadHandler: LazyHandlerLoader<readonly [D1Database, URL]>,
): StaticRouteDefinition<K> {
  return defineLazyStaticRoute(key, async () => {
    const handler = await loadHandler();
    return ({ db, url }) => handler(db, url);
  });
}

export function defineLazyDbRequestRoute<K extends EndpointKey>(
  key: K,
  loadHandler: LazyHandlerLoader<readonly [D1Database, Request]>,
): StaticRouteDefinition<K> {
  return defineLazyStaticRoute(key, async () => {
    const handler = await loadHandler();
    return ({ db, request }) => handler(db, request);
  });
}

export function defineLazyNoContextRoute<K extends EndpointKey>(
  key: K,
  loadHandler: LazyHandlerLoader<readonly []>,
): StaticRouteDefinition<K> {
  return defineLazyStaticRoute(key, async () => {
    const handler = await loadHandler();
    return () => handler();
  });
}

export function defineDynamicRoute<const Deps extends readonly RouteDependency[]>(
  key: string,
  pattern: RegExp,
  dependencies: Deps,
  methods: readonly EndpointMethod[],
  handle: DynamicRouteHandler<Deps>,
): DynamicRouteDefinition {
  return {
    key,
    pattern,
    dependencies,
    methods,
    handle: handle as DynamicRouteDefinition["handle"],
  };
}
