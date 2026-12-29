/**
 * Single static descriptor table for Pharos's public hub routes and route
 * prefixes, keyed by canonical trailing-slash path.
 *
 * Intentionally dependency-free so `shared/lib/markdown-route-policy.ts`
 * (imported by `functions/_middleware.ts`), `src/lib/public-route-inventory.ts`,
 * `src/lib/route-capabilities.ts`, and `src/lib/nav-config.ts` can all project
 * from one authority without runtime or bundle coupling.
 */

export type PublicHubCrawlFrequency =
  | "always"
  | "hourly"
  | "daily"
  | "weekly"
  | "monthly"
  | "yearly"
  | "never";

export type PublicHubInventoryTier = "primary" | "reference";

export interface PublicHubSitemapPolicy {
  readonly tier: PublicHubInventoryTier;
  readonly changeFrequency: PublicHubCrawlFrequency;
  readonly priority: number;
}

export interface PublicHubMarkdownPolicy {
  /**
   * Policy for the exact route path itself:
   * - `"exact"`: statically exported route with a generated `<route>index.md` twin.
   * - `"untwinned"`: live-dashboard shell or untwinned prefixed hub that stays HTML-only.
   */
  readonly self?: "exact" | "untwinned";
  /**
   * Policy for descendant routes under this prefix:
   * - `"guarded"`: generator covers a validated subset (slug/date checked in `page-metadata.ts`).
   * - `"exported"`: every statically exported HTML route under the prefix has a twin.
   */
  readonly descendants?: "guarded" | "exported";
}

export interface PublicHubCapabilities {
  readonly home?: true;
  readonly dataAnchor?: true;
  readonly mobileBottomNav?: true;
  readonly feedback?: false;
  readonly descendants?: true;
  readonly chromeless?: true;
  readonly routeFooter?: true;
  readonly editorial?: true;
}

export interface PublicHubRouteDescriptor {
  /** Canonical navigation label; per-surface overrides live in each surface's config. */
  readonly defaultLabel?: string;
  readonly sitemap?: PublicHubSitemapPolicy;
  readonly markdown?: PublicHubMarkdownPolicy;
  readonly capabilities?: PublicHubCapabilities;
}

/** The website's Access document, not an HTTP API endpoint. */
export const API_ACCESS_PAGE_PATH = "/api/" as const;

export const PUBLIC_HUB_ROUTES = {
  // Primary hubs (sitemap order preserved for zero-diff sitemap.xml)
  "/": {
    defaultLabel: "Home",
    sitemap: { tier: "primary", changeFrequency: "hourly", priority: 1.0 },
    markdown: { self: "untwinned" },
    capabilities: { home: true, dataAnchor: true, mobileBottomNav: true },
  },
  "/coverage/": {
    defaultLabel: "Coverage",
    sitemap: { tier: "primary", changeFrequency: "weekly", priority: 0.6 },
    markdown: { self: "exact" },
  },
  "/alt-pegs/": {
    defaultLabel: "Non-USD Pegs",
    sitemap: { tier: "primary", changeFrequency: "daily", priority: 0.7 },
    markdown: { self: "untwinned" },
  },
  "/freezewatch/": {
    defaultLabel: "FreezeWatch",
    sitemap: { tier: "primary", changeFrequency: "daily", priority: 0.85 },
    markdown: { self: "untwinned", descendants: "exported" },
    capabilities: { dataAnchor: true },
  },
  "/depeg/": {
    defaultLabel: "Depeg & Recovery",
    sitemap: { tier: "primary", changeFrequency: "daily", priority: 0.8 },
    markdown: { self: "untwinned", descendants: "exported" },
    capabilities: { dataAnchor: true, mobileBottomNav: true },
  },
  "/cemetery/": {
    defaultLabel: "Cemetery",
    sitemap: { tier: "primary", changeFrequency: "monthly", priority: 0.7 },
    markdown: { self: "exact" },
  },
  "/compare/": {
    defaultLabel: "Compare",
    sitemap: { tier: "primary", changeFrequency: "weekly", priority: 0.7 },
    markdown: { descendants: "exported" },
  },
  "/liquidity/": {
    defaultLabel: "Liquidity",
    sitemap: { tier: "primary", changeFrequency: "daily", priority: 0.8 },
    markdown: { self: "untwinned" },
    capabilities: { dataAnchor: true },
  },
  "/upcoming/": {
    defaultLabel: "Upcoming",
    sitemap: { tier: "primary", changeFrequency: "daily", priority: 0.6 },
    markdown: { self: "exact" },
  },
  "/digest/": {
    defaultLabel: "Daily Digest",
    sitemap: { tier: "primary", changeFrequency: "daily", priority: 0.6 },
    markdown: { self: "untwinned", descendants: "guarded" },
    capabilities: { descendants: true, routeFooter: true },
  },
  "/safety-scores/": {
    defaultLabel: "Safety Scores",
    sitemap: { tier: "primary", changeFrequency: "daily", priority: 0.8 },
    markdown: { self: "untwinned" },
    capabilities: { dataAnchor: true, mobileBottomNav: true },
  },
  "/safety-scores/map/": {
    sitemap: { tier: "primary", changeFrequency: "daily", priority: 0.6 },
    markdown: { self: "untwinned" },
  },
  "/stability-index/": {
    defaultLabel: "Stability Index",
    sitemap: { tier: "primary", changeFrequency: "daily", priority: 0.8 },
    markdown: { self: "untwinned" },
  },
  "/dependency-map/": {
    defaultLabel: "Dependency Map",
    sitemap: { tier: "primary", changeFrequency: "daily", priority: 0.7 },
    markdown: { self: "untwinned" },
  },
  "/yield/": {
    defaultLabel: "Yield Intelligence",
    sitemap: { tier: "primary", changeFrequency: "daily", priority: 0.7 },
    markdown: { self: "untwinned" },
    capabilities: { dataAnchor: true, mobileBottomNav: true },
  },
  "/screener/": {
    defaultLabel: "Screener",
    sitemap: { tier: "primary", changeFrequency: "daily", priority: 0.7 },
    markdown: { self: "untwinned" },
    capabilities: { dataAnchor: true },
  },
  "/funding/": {
    defaultLabel: "Funding",
    sitemap: { tier: "primary", changeFrequency: "weekly", priority: 0.5 },
    markdown: { self: "exact" },
  },
  "/status/": {
    defaultLabel: "Status",
    sitemap: { tier: "primary", changeFrequency: "daily", priority: 0.4 },
    markdown: { self: "untwinned" },
  },
  "/flows/": {
    defaultLabel: "Mint & Burn",
    sitemap: { tier: "primary", changeFrequency: "daily", priority: 0.7 },
    markdown: { self: "untwinned" },
    capabilities: { dataAnchor: true },
  },
  "/compliance/": {
    defaultLabel: "Compliance",
    sitemap: { tier: "primary", changeFrequency: "weekly", priority: 0.6 },
    markdown: { descendants: "exported" },
    capabilities: { dataAnchor: true },
  },
  "/compliance/mica/": {
    sitemap: { tier: "primary", changeFrequency: "weekly", priority: 0.6 },
  },
  "/compliance/genius-act/": {
    sitemap: { tier: "primary", changeFrequency: "weekly", priority: 0.6 },
  },
  "/entities/": {
    defaultLabel: "Issuers & Custodians",
    sitemap: { tier: "primary", changeFrequency: "weekly", priority: 0.7 },
    capabilities: { dataAnchor: true },
  },
  "/pharoswatchbot/": {
    defaultLabel: "Alert Bot",
    sitemap: { tier: "primary", changeFrequency: "weekly", priority: 0.7 },
    markdown: { self: "exact" },
  },
  "/methodology/": {
    defaultLabel: "Methodology",
    sitemap: { tier: "primary", changeFrequency: "monthly", priority: 0.6 },
    markdown: { descendants: "guarded" },
    capabilities: { descendants: true, editorial: true },
  },

  // Reference hubs (sitemap order preserved for zero-diff sitemap.xml)
  "/changelog/": {
    defaultLabel: "Changelog",
    sitemap: { tier: "reference", changeFrequency: "weekly", priority: 0.5 },
    markdown: { descendants: "guarded" },
    capabilities: { descendants: true, editorial: true },
  },
  "/blog/": {
    defaultLabel: "Blog",
    sitemap: { tier: "reference", changeFrequency: "weekly", priority: 0.6 },
    markdown: { descendants: "exported" },
    capabilities: { descendants: true, editorial: true },
  },
  "/about/": {
    defaultLabel: "About",
    sitemap: { tier: "reference", changeFrequency: "monthly", priority: 0.5 },
    markdown: { self: "exact" },
    capabilities: { descendants: true, editorial: true },
  },
  "/depeg/archive/": {
    sitemap: { tier: "reference", changeFrequency: "monthly", priority: 0.5 },
  },
  [API_ACCESS_PAGE_PATH]: {
    defaultLabel: "API",
    sitemap: { tier: "reference", changeFrequency: "monthly", priority: 0.5 },
    markdown: { self: "exact" },
    capabilities: { feedback: false },
  },
  "/api/reference/": {
    sitemap: { tier: "reference", changeFrequency: "monthly", priority: 0.5 },
    markdown: { self: "exact" },
    capabilities: { feedback: false },
  },
  "/api/terms/": {
    sitemap: { tier: "reference", changeFrequency: "yearly", priority: 0.3 },
    markdown: { self: "exact" },
  },
  "/datasets/": {
    defaultLabel: "Datasets",
    sitemap: { tier: "reference", changeFrequency: "daily", priority: 0.7 },
  },
  "/stablecoins/": {
    sitemap: { tier: "reference", changeFrequency: "weekly", priority: 0.7 },
    markdown: { descendants: "exported" },
  },
  "/stablecoins/backing/": {
    sitemap: { tier: "reference", changeFrequency: "weekly", priority: 0.6 },
  },
  "/stablecoins/governance/": {
    sitemap: { tier: "reference", changeFrequency: "weekly", priority: 0.6 },
  },
  "/stablecoins/infrastructure/": {
    sitemap: { tier: "reference", changeFrequency: "weekly", priority: 0.6 },
  },
  "/stablecoins/freeze-free/": {
    sitemap: { tier: "reference", changeFrequency: "weekly", priority: 0.65 },
  },
  "/privacy/": {
    sitemap: { tier: "reference", changeFrequency: "yearly", priority: 0.3 },
    markdown: { self: "exact" },
    capabilities: { descendants: true, editorial: true },
  },
  "/docs/": {
    defaultLabel: "Documentation",
    sitemap: { tier: "reference", changeFrequency: "monthly", priority: 0.6 },
    markdown: { descendants: "guarded" },
    capabilities: { descendants: true, editorial: true },
  },
  "/learn/": {
    defaultLabel: "Learn Hub",
    sitemap: { tier: "reference", changeFrequency: "weekly", priority: 0.7 },
    markdown: { self: "exact" },
    capabilities: { descendants: true, editorial: true },
  },
  "/learn/scenarios/": {
    defaultLabel: "Failure Scenarios",
    sitemap: { tier: "reference", changeFrequency: "monthly", priority: 0.6 },
    markdown: { descendants: "exported" },
  },

  // Family hubs and route prefixes outside the primary/reference sitemap arrays
  "/chains/": {
    defaultLabel: "Chains",
    markdown: { descendants: "exported" },
  },
  "/learn/mechanisms/": {
    defaultLabel: "Mechanisms",
    markdown: { descendants: "exported" },
  },
  "/learn/case-studies/": {
    defaultLabel: "Case Studies",
    markdown: { descendants: "exported" },
  },
  "/stablecoin/": {
    markdown: { descendants: "guarded" },
  },

  // Non-indexed utility and interactive app routes
  "/portfolio/": {
    defaultLabel: "Portfolio",
  },
  "/timeline/": {
    defaultLabel: "Timeline",
    capabilities: { dataAnchor: true },
  },
  "/api/key-pickup/": {
    capabilities: { feedback: false },
  },
  "/pharoswatchbot/app/": {
    capabilities: { descendants: true, chromeless: true },
  },
} as const satisfies Record<string, PublicHubRouteDescriptor>;

export type PublicHubRoutePath = keyof typeof PUBLIC_HUB_ROUTES;

export type PublicHubRouteWithLabelPath = {
  [K in PublicHubRoutePath]: (typeof PUBLIC_HUB_ROUTES)[K] extends { readonly defaultLabel: string } ? K : never;
}[PublicHubRoutePath];

export function getPublicHubDefaultLabel(path: PublicHubRouteWithLabelPath): string {
  return PUBLIC_HUB_ROUTES[path].defaultLabel;
}

export function getPublicHubSitemapTuples(
  tier: PublicHubInventoryTier,
): readonly (readonly [path: PublicHubRoutePath, changeFrequency: PublicHubCrawlFrequency, priority: number])[] {
  const result: Array<readonly [PublicHubRoutePath, PublicHubCrawlFrequency, number]> = [];
  for (const [path, descriptor] of Object.entries(PUBLIC_HUB_ROUTES) as Array<
    [PublicHubRoutePath, PublicHubRouteDescriptor]
  >) {
    if (descriptor.sitemap?.tier === tier) {
      result.push([path, descriptor.sitemap.changeFrequency, descriptor.sitemap.priority]);
    }
  }
  return result;
}
