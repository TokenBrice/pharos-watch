import type { MethodologyChangelogRegistryKey } from "../../shared/lib/methodology-versions/registry";
import { METHODOLOGY_LANES, type PublicMethodologyLane } from "../../shared/lib/methodology-versions/metadata.mts";

const SOURCE_ROOTS = {
  app: { path: "src/app", recursive: true },
  aboutPageContent: { path: "src/components/about/about-page-content.tsx", recursive: false },
  caseStudies: { path: "src/lib/case-studies", recursive: true },
  mechanismExplainers: { path: "src/lib/mechanism-explainers", recursive: true },
  chainIndexing: { path: "src/lib/chain-indexing.ts", recursive: false },
  pegContent: { path: "src/lib/peg-hub-content.ts", recursive: false },
  pegLanding: { path: "src/lib/peg-landing.ts", recursive: false },
  pegTaxonomy: { path: "src/lib/peg-taxonomy.ts", recursive: false },
  taxonomyUrls: { path: "src/lib/stablecoin-taxonomy-urls.ts", recursive: false },
  taxonomy: { path: "src/lib/stablecoin-taxonomy.ts", recursive: false },
  blog: { path: "src/data/blog", recursive: true },
  editorialSchema: { path: "shared/types/editorial-content.ts", recursive: false },
  coins: { path: "shared/data/stablecoins/coins", recursive: true },
  domains: { path: "shared/data/stablecoins/domains", recursive: true },
  methodology: { path: "shared/data/methodology-changelogs", recursive: true },
  failureScenarios: { path: "data/failure-scenarios.json", recursive: false },
  freezewatchSubhubs: { path: "src/lib/freezewatch-subhubs.ts", recursive: false },
  blacklistSpecs: { path: "shared/lib/blacklist-contract-specs.ts", recursive: false },
  blacklistStatus: { path: "shared/lib/blacklist-status.ts", recursive: false },
  complianceRegime: { path: "shared/lib/compliance-regime-state.ts", recursive: false },
  redemptionConfigs: { path: "shared/lib/redemption-backstop-configs", recursive: true },
  entities: { path: "shared/data/entities", recursive: true },
  loanCollateral: { path: "shared/data/loan-collateral-exposure", recursive: true },
} as const;

export const CASE_STUDY_DETAIL_SHARED_SOURCES = [
  `${SOURCE_ROOTS.app.path}/learn/case-studies/[slug]/page.tsx`,
  `${SOURCE_ROOTS.app.path}/learn/case-studies/case-study-body.tsx`,
  `${SOURCE_ROOTS.app.path}/learn/case-studies/case-study-chart.tsx`,
  `${SOURCE_ROOTS.app.path}/learn/case-studies/case-study-json-ld.tsx`,
  `${SOURCE_ROOTS.app.path}/learn/case-studies/case-study-page-shell.tsx`,
  `${SOURCE_ROOTS.app.path}/learn/case-studies/case-study-timeline.tsx`,
  SOURCE_ROOTS.editorialSchema.path,
];
export const BLOG_DETAIL_SHARED_SOURCES = [
  // Per-post dates must not move with the post registry or a site-wide
  // metadata module: only the renderer every article body shares.
  `${SOURCE_ROOTS.app.path}/blog/[slug]/page.tsx`,
];
export const METHODOLOGY_CHANGELOG_SHARED_SOURCES = [
  // This route owns the shared display config as well as dynamic route metadata.
  `${SOURCE_ROOTS.app.path}/methodology/[slug]/page.tsx`,
];
export const METHODOLOGY_CHANGELOG_ENTRY_SOURCES = Object.fromEntries(
  METHODOLOGY_LANES
    .filter((lane): lane is PublicMethodologyLane => lane.sitemapOrder !== null)
    .sort((a, b) => a.sitemapOrder - b.sitemapOrder)
    .map((lane) => [lane.key, lane.changelogDirectory]),
) as Record<MethodologyChangelogRegistryKey, string>;
export const SCORING_CHANGELOG_CONTENT_SOURCES = [
  `${SOURCE_ROOTS.app.path}/methodology/changelog-content/scoring`,
];
export const CHAIN_PROFILE_SOURCES = [
  `${SOURCE_ROOTS.app.path}/chains/[chain]`,
  `${SOURCE_ROOTS.app.path}/chains/static-chain-content.ts`,
];
export const ENTITY_HUB_SOURCES = [
  `${SOURCE_ROOTS.app.path}/entities/[slug]`,
  `${SOURCE_ROOTS.entities.path}/entities.json`,
  `${SOURCE_ROOTS.entities.path}/corporate-groups.json`,
  `${SOURCE_ROOTS.entities.path}/aliases.json`,
  `${SOURCE_ROOTS.loanCollateral.path}/morpho-vaults.json`,
  `${SOURCE_ROOTS.loanCollateral.path}/aave-euler-markets.json`,
  `${SOURCE_ROOTS.loanCollateral.path}/pendle-tranches.json`,
];
export const PEG_HUB_SOURCES = [
  `${SOURCE_ROOTS.app.path}/stablecoins/[peg]`,
  SOURCE_ROOTS.pegContent.path,
  SOURCE_ROOTS.pegLanding.path,
  SOURCE_ROOTS.pegTaxonomy.path,
];
/** The compliance workbench and both regime hubs render every compliance sidecar and the reviewed GENIUS regime state. */
export const COMPLIANCE_ROUTE_SOURCES = [
  `${SOURCE_ROOTS.domains.path}/compliance`,
  SOURCE_ROOTS.complianceRegime.path,
];
/** Shared by every FreezeWatch sub-hub; each also reads its own coin's records. */
export const FREEZEWATCH_SUBHUB_SOURCES = [
  `${SOURCE_ROOTS.app.path}/freezewatch/[coin]/page.tsx`,
  SOURCE_ROOTS.freezewatchSubhubs.path,
  SOURCE_ROOTS.blacklistSpecs.path,
];
/** Any risk-review verdict can add or remove a freeze-free member. */
export const FREEZE_FREE_SOURCES = [
  `${SOURCE_ROOTS.app.path}/stablecoins/freeze-free/page.tsx`,
  SOURCE_ROOTS.freezewatchSubhubs.path,
  SOURCE_ROOTS.blacklistStatus.path,
  `${SOURCE_ROOTS.domains.path}/risk-review`,
];
/** Evidence-row pilot comparisons render reviewed redemption-backstop terms. */
export const COMPARISON_EVIDENCE_PILOT_SOURCES = [SOURCE_ROOTS.redemptionConfigs.path];
export const TAXONOMY_SOURCES = [
  `${SOURCE_ROOTS.app.path}/stablecoins/taxonomy-page.tsx`,
  SOURCE_ROOTS.taxonomyUrls.path,
  SOURCE_ROOTS.taxonomy.path,
];

/**
 * Tests and fixtures colocated under the scan roots never change what a page
 * publishes, so their commits must not advance any route or chain date.
 */
export function isSitemapDateExcludedPath(gitPath: string): boolean {
  return /(^|\/)(__tests__|__fixtures__)\//.test(gitPath) || /\.(test|spec|test-support)\.[cm]?[jt]sx?$/.test(gitPath);
}

export const GIT_DATE_SCAN_PATHS = Object.values(SOURCE_ROOTS).map((source) => source.path);

export const SITEMAP_COMMIT_DERIVED_SOURCE_PATHS: string[] = [
  ...Object.values(SOURCE_ROOTS).map((source) => source.recursive ? `${source.path}/**` : source.path),
  // Route selection changes the inventory without dating the underlying content.
  "src/lib/freezewatch-subhub-routes.ts",
  // Profile-wide revisions are explicit, rather than commit-derived.
  "scripts/lib/sitemap-detail-dates.ts",
];
