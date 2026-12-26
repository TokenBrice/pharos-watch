/**
 * Route families with generated Markdown twins (`<route>index.md`), written by
 * `scripts/maintenance/generate-markdown-exports.ts` and negotiated by
 * `functions/_middleware.ts`.
 *
 * Guarded families can export HTML the generator does not cover (the digest
 * hub, client-hosted editions), so `src/lib/page-metadata.ts` checks each slug
 * or date before advertising an alternate. Exported families get a twin for
 * every statically exported HTML route under the prefix. `npm run seo:check`
 * enforces 1:1 parity against `out/` for every negotiable route.
 */
const GUARDED_MARKDOWN_ROUTE_PREFIXES = [
  "/methodology/",
  "/stablecoin/",
  "/changelog/",
  "/digest/",
  "/docs/",
] as const;

/**
 * Exported route families with a twin for every statically exported HTML route.
 * `/learn/` itself is listed in `EXACT_EXPORTED_MARKDOWN_ROUTES`.
 */
const EXPORTED_MARKDOWN_ROUTE_PREFIXES = [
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
] as const;

/**
 * Exact static routes with a generated Markdown twin (`<route>index.md`).
 * Listed explicitly rather than as prefixes so sibling noindex interactive
 * routes (`/api/key-pickup/`, `/pharoswatchbot/app/`) are never negotiated.
 */
export const EXACT_EXPORTED_MARKDOWN_ROUTES: ReadonlySet<string> = new Set([
  "/about/",
  "/privacy/",
  "/api/",
  "/api/reference/",
  "/api/terms/",
  "/coverage/",
  "/funding/",
  "/cemetery/",
  "/upcoming/",
  "/pharoswatchbot/",
  "/learn/",
]);

export const MARKDOWN_ROUTE_PREFIXES = [
  ...GUARDED_MARKDOWN_ROUTE_PREFIXES,
  ...EXPORTED_MARKDOWN_ROUTE_PREFIXES,
] as const;

/**
 * Live-dashboard shells that stay HTML + REST/MCP API without a Markdown twin,
 * including prefixed hubs (`/digest/`, `/freezewatch/`, `/depeg/`).
 */
const UNTWINNED_MARKDOWN_ROUTES: ReadonlySet<string> = new Set([
  "/",
  "/digest/",
  "/freezewatch/",
  "/depeg/",
  "/alt-pegs/",
  "/liquidity/",
  "/safety-scores/",
  "/safety-scores/map/",
  "/stability-index/",
  "/dependency-map/",
  "/yield/",
  "/screener/",
  "/status/",
  "/flows/",
]);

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
