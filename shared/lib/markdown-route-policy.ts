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

/** `/learn/` itself redirects, so only its exported sections are listed. */
const EXPORTED_MARKDOWN_ROUTE_PREFIXES = [
  "/compare/",
  "/stablecoins/",
  "/compliance/",
  "/chains/",
  "/learn/case-studies/",
  "/learn/mechanisms/",
  "/learn/scenarios/",
  "/blog/",
] as const;

export const MARKDOWN_ROUTE_PREFIXES = [
  ...GUARDED_MARKDOWN_ROUTE_PREFIXES,
  ...EXPORTED_MARKDOWN_ROUTE_PREFIXES,
] as const;

/** Exported HTML inside a family that has no twin: the client-hosted digest hub. */
const UNTWINNED_MARKDOWN_ROUTES: ReadonlySet<string> = new Set(["/digest/"]);

const GENERATED_MARKDOWN_ASSET_SUFFIX = "/index.md";

function hasMarkdownRoutePrefix(pathname: string): boolean {
  return MARKDOWN_ROUTE_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

export function isNegotiableMarkdownRoute(pathname: string): boolean {
  return pathname.endsWith("/") && hasMarkdownRoutePrefix(pathname) && !UNTWINNED_MARKDOWN_ROUTES.has(pathname);
}

/** Every exported HTML route under these prefixes has a generated twin. */
export function isExportedMarkdownFamilyRoute(pathname: string): boolean {
  return pathname.endsWith("/") && EXPORTED_MARKDOWN_ROUTE_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

export function getGeneratedMarkdownAssetPath(routePath: string): string | null {
  return isNegotiableMarkdownRoute(routePath) ? `${routePath}index.md` : null;
}

export function getCanonicalPathForMarkdownAsset(pathname: string): string | null {
  if (!pathname.endsWith(GENERATED_MARKDOWN_ASSET_SUFFIX) || !hasMarkdownRoutePrefix(pathname)) {
    return null;
  }
  return `${pathname.slice(0, -GENERATED_MARKDOWN_ASSET_SUFFIX.length)}/`;
}
