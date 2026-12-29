import type { EndpointDependency } from "@shared/lib/api-endpoints/definitions";
import type { Env } from "../../lib/env";
import { ROUTE_DEPENDENCY_HYDRATORS } from "../../routes/dependency-hydrators";
import type { FullRouteContext, RouteContext, RouteContextFor } from "../../routes/shared";

export function buildRouteContext<const Deps extends readonly EndpointDependency[]>(config: {
  request: Request;
  representationUrl?: string;
  url: URL;
  env: Env;
  execCtx: ExecutionContext;
  trustedAdmin: boolean;
  requestLane?: RouteContext["requestLane"];
  apiKey?: RouteContext["apiKey"];
  routeDependencies: Deps;
}): RouteContextFor<Deps> {
  const routeCtx: FullRouteContext = {
    url: config.url,
    db: config.env.DB,
    execCtx: config.execCtx,
    request: config.request,
    representationUrl: config.representationUrl,
    trustedAdmin: config.trustedAdmin,
    ...(config.trustedAdmin && config.env.DL_YIELDS_DISABLED ? { dlYieldsDisabled: config.env.DL_YIELDS_DISABLED } : {}),
    ...(config.env.PUBLIC_SNAPSHOT_ARCHIVE
      ? { publicSnapshotArchiveBucket: config.env.PUBLIC_SNAPSHOT_ARCHIVE }
      : {}),
    ...(config.requestLane !== undefined ? { requestLane: config.requestLane } : {}),
    ...(config.apiKey !== undefined ? { apiKey: config.apiKey } : {}),
  };

  for (const dependency of config.routeDependencies) {
    Object.assign(routeCtx, ROUTE_DEPENDENCY_HYDRATORS[dependency](config.env));
  }

  return routeCtx as RouteContextFor<Deps>;
}
