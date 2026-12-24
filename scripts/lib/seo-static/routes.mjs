import { ACTIVE_PEG_CURRENCIES, PRE_LAUNCH_HUB_PEG_CURRENCIES } from "../../../src/generated/stablecoin-static-data.ts";
import { RETIRED_PUBLIC_ROUTES as RETIRED_INTERNAL_ROUTE_PREFIXES } from "../retired-public-routes.mjs";

export const PHAROS_ORIGIN = "https://pharos.watch";
export const PHAROS_HOSTNAME = new URL(PHAROS_ORIGIN).hostname;

const pegHubRoute = (peg) => `/stablecoins/${peg === "VAR" ? "cpi" : peg.toLowerCase()}/`;
const ACTIVE_PEG_HUB_ROUTES = new Set(ACTIVE_PEG_CURRENCIES.map(pegHubRoute));
export const NON_USD_HUB_ROUTES = [...ACTIVE_PEG_CURRENCIES, ...PRE_LAUNCH_HUB_PEG_CURRENCIES]
  .filter((peg) => peg !== "USD").map(pegHubRoute);
export const STATIC_PREVIEW_ROUTES = new Set(["/", "/alt-pegs/", "/dependency-map/", ...ACTIVE_PEG_HUB_ROUTES]);

function internalHrefParts(href) {
  if (!href) return null;
  if (href.startsWith("#")) {
    return null;
  }
  const scheme = /^[a-z][a-z0-9+.-]*:/i.exec(href)?.[0].toLowerCase();
  if (scheme && scheme !== "http:" && scheme !== "https:") return null;

  try {
    const parsed = new URL(href, PHAROS_ORIGIN);
    if (parsed.hostname !== PHAROS_HOSTNAME) return null;
    if (!href.startsWith("/") && !scheme) return null;
    return { pathname: parsed.pathname, search: parsed.search, hash: parsed.hash };
  } catch {
    return null;
  }
}

export function normalizeHref(href) {
  const parts = internalHrefParts(href);
  if (!parts) return null;
  const target = parts.pathname;
  if (!target.startsWith("/")) return null;
  return target.endsWith("/") ? target : `${target}/`;
}

export function slashlessInternalRouteMatch(href, routeSet) {
  const parts = internalHrefParts(href);
  if (!parts) return null;
  const { pathname, search, hash } = parts;
  if (pathname === "/" || pathname.endsWith("/")) return null;
  const canonicalPath = `${pathname}/`;
  if (!routeSet.has(canonicalPath)) return null;
  return `${canonicalPath}${search}${hash}`;
}

export function retiredInternalRouteMatch(normalizedHref) {
  return (
    RETIRED_INTERNAL_ROUTE_PREFIXES.find((route) => {
      const normalizedPrefix = route.prefix.endsWith("/") ? route.prefix : `${route.prefix}/`;
      return normalizedHref.startsWith(normalizedPrefix);
    }) ?? null
  );
}

/**
 * Every internal `_redirects` redirect (not a 200 rewrite) marks a retired
 * route, so internal anchors are checked against the file itself rather than
 * only the hand-kept prefix list: a link to a source costs a redirect hop.
 * Static sources match exactly (trailing slash normalized); `/*` splats match
 * their prefix. Placeholder sources are not matched.
 */
export function buildRedirectedRouteMatchers(redirectRules) {
  return redirectRules
    .filter((rule) => rule.source.startsWith("/") && rule.status !== "200" && !rule.source.includes(":"))
    .map((rule) => {
      const splat = rule.source.endsWith("/*");
      const path = splat ? rule.source.slice(0, -1) : rule.source;
      return { source: rule.source, destination: rule.destination, splat, base: path.endsWith("/") ? path : `${path}/` };
    });
}

export function redirectedInternalRouteMatch(normalizedHref, matchers) {
  return matchers.find((matcher) => (matcher.splat ? normalizedHref.startsWith(matcher.base) : normalizedHref === matcher.base)) ?? null;
}

export function isRetiredInternalRoute(route) {
  return retiredInternalRouteMatch(route) !== null;
}

export function canonicalUrlForRoute(route) {
  return `${PHAROS_ORIGIN}${route === "/" ? "/" : route}`;
}
