import {
  PUBLIC_HUB_ROUTES,
  type PublicHubRouteDescriptor,
  type PublicHubRoutePath,
} from "./public-hub-routes";

/**
 * Route families with generated Markdown twins (`<route>index.md`), written by
 * `scripts/maintenance/generate-markdown-exports.ts` and negotiated by
 * `functions/_middleware.ts`.
 *
 * Projected from `shared/lib/public-hub-routes.ts` so crawl inventory,
 * capabilities, and Markdown negotiation stay in one authority.
 *
 * Guarded families can export HTML the generator does not cover (the digest
 * hub, client-hosted editions), so `src/lib/page-metadata.ts` checks each slug
 * or date before advertising an alternate. Exported families get a twin for
 * every statically exported HTML route under the prefix. `npm run seo:check`
 * enforces 1:1 parity against `out/` for every negotiable route.
 */
const HUB_ENTRIES = Object.entries(PUBLIC_HUB_ROUTES) as Array<
  [PublicHubRoutePath, PublicHubRouteDescriptor]
>;

// Canonical display/negotiation order preserved for `llms.txt` parity.
const GUARDED_MARKDOWN_PREFIX_ORDER: readonly PublicHubRoutePath[] = [
  "/methodology/",
  "/stablecoin/",
  "/changelog/",
  "/digest/",
  "/docs/",
];

const EXPORTED_MARKDOWN_PREFIX_ORDER: readonly PublicHubRoutePath[] = [
  "/compare/",
  "/stablecoins/",
  "/compliance/",
  "/chains/",
  "/learn/case-studies/",
  "/learn/mechanisms/",
  "/learn/scenarios/",
  "/blog/",
  "/freezewatch/",
  "/depeg/",
];

function collectOrderedMarkdownPrefixes(
  kind: "guarded" | "exported",
  preferredOrder: readonly PublicHubRoutePath[],
): readonly string[] {
  const declared = new Set<string>(
    HUB_ENTRIES.filter(([, descriptor]) => descriptor.markdown?.descendants === kind).map(([path]) => path),
  );
  const ordered: string[] = [];
  for (const path of preferredOrder) {
    if (declared.delete(path)) ordered.push(path);
  }
  for (const remaining of declared) ordered.push(remaining);
  return ordered;
}

const GUARDED_MARKDOWN_ROUTE_PREFIXES = collectOrderedMarkdownPrefixes(
  "guarded",
  GUARDED_MARKDOWN_PREFIX_ORDER,
);

/**
 * Exported route families with a twin for every statically exported HTML route.
 * `/learn/` itself is listed in `EXACT_EXPORTED_MARKDOWN_ROUTES`.
 */
const EXPORTED_MARKDOWN_ROUTE_PREFIXES = collectOrderedMarkdownPrefixes(
  "exported",
  EXPORTED_MARKDOWN_PREFIX_ORDER,
);

/**
 * Exact static routes with a generated Markdown twin (`<route>index.md`).
 * Listed explicitly rather than as prefixes so sibling noindex interactive
 * routes (`/api/key-pickup/`, `/pharoswatchbot/app/`) are never negotiated.
 */
export const EXACT_EXPORTED_MARKDOWN_ROUTES: ReadonlySet<string> = new Set(
  HUB_ENTRIES.filter(([, descriptor]) => descriptor.markdown?.self === "exact").map(([path]) => path),
);

export const MARKDOWN_ROUTE_PREFIXES: readonly string[] = [
  ...GUARDED_MARKDOWN_ROUTE_PREFIXES,
  ...EXPORTED_MARKDOWN_ROUTE_PREFIXES,
];

/**
 * Live-dashboard shells that stay HTML + REST/MCP API without a Markdown twin,
 * including prefixed hubs (`/digest/`, `/freezewatch/`, `/depeg/`).
 */
const UNTWINNED_MARKDOWN_ROUTES: ReadonlySet<string> = new Set(
  HUB_ENTRIES.filter(([, descriptor]) => descriptor.markdown?.self === "untwinned").map(([path]) => path),
);

const GENERATED_MARKDOWN_ASSET_SUFFIX = "/index.md";

function hasMarkdownRoutePrefix(pathname: string): boolean {
  return MARKDOWN_ROUTE_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

export function isNegotiableMarkdownRoute(pathname: string): boolean {
  if (!pathname.endsWith("/") || UNTWINNED_MARKDOWN_ROUTES.has(pathname)) return false;
  return EXACT_EXPORTED_MARKDOWN_ROUTES.has(pathname) || hasMarkdownRoutePrefix(pathname);
}

/** Every exported HTML route under these prefixes (or exact routes) has a generated twin. */
export function isExportedMarkdownFamilyRoute(pathname: string): boolean {
  if (!pathname.endsWith("/") || UNTWINNED_MARKDOWN_ROUTES.has(pathname)) return false;
  return (
    EXACT_EXPORTED_MARKDOWN_ROUTES.has(pathname) ||
    EXPORTED_MARKDOWN_ROUTE_PREFIXES.some((prefix) => pathname.startsWith(prefix))
  );
}

export function getGeneratedMarkdownAssetPath(routePath: string): string | null {
  return isNegotiableMarkdownRoute(routePath) ? `${routePath}index.md` : null;
}

export function getCanonicalPathForMarkdownAsset(pathname: string): string | null {
  if (!pathname.endsWith(GENERATED_MARKDOWN_ASSET_SUFFIX)) {
    return null;
  }
  const canonicalPath = `${pathname.slice(0, -GENERATED_MARKDOWN_ASSET_SUFFIX.length)}/`;
  return isNegotiableMarkdownRoute(canonicalPath) ? canonicalPath : null;
}
