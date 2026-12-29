import {
  PUBLIC_HUB_ROUTES,
  type PublicHubCapabilities,
  type PublicHubRouteDescriptor,
} from "@shared/lib/public-hub-routes";
import { isOpsPath } from "@/lib/admin-workspaces";

function toCapabilityKey(path: string): string {
  return path === "/" ? "/" : path.replace(/\/$/, "");
}

const ROUTE_PRESENTATION: Readonly<Record<string, PublicHubCapabilities>> = Object.fromEntries(
  (Object.entries(PUBLIC_HUB_ROUTES) as Array<[string, PublicHubRouteDescriptor]>)
    .filter(([, descriptor]) => descriptor.capabilities !== undefined)
    .map(([path, descriptor]) => [toCapabilityKey(path), descriptor.capabilities!]),
);

const ROUTE_PRESENTATION_FAMILIES = Object.entries(ROUTE_PRESENTATION)
  .filter(([, descriptor]) => descriptor.descendants);

export function getRouteCapabilities(pathname: string | null | undefined) {
  const presentation = pathname ? ROUTE_PRESENTATION[pathname.replace(/\/$/, "") || "/"] : undefined;
  const family = ROUTE_PRESENTATION_FAMILIES.find(([root]) => pathname === root || pathname?.startsWith(`${root}/`))?.[1];
  const chromeless = family?.chromeless === true;
  const ops = isOpsPath(pathname);
  const home = !!pathname && ROUTE_PRESENTATION[pathname]?.home === true;
  return {
    chrome: ops ? "ops" as const : chromeless ? "chromeless" as const : "public" as const,
    chromeless,
    home,
    editorial: family?.editorial === true,
    dataAnchor: !chromeless && !ops && presentation?.dataAnchor === true,
    mobileBottomNav: presentation?.mobileBottomNav === true,
    regimeBar: !chromeless && !ops && !home,
    footer: chromeless || ops || family?.routeFooter ? "route" as const : home ? "home" as const : "global" as const,
    feedback: !(home || presentation?.feedback === false),
  };
}
