import failureScenarios from "@data/failure-scenarios.json";
import { getMechanismExplainerPath } from "@shared/lib/classification";
import { failureScenarioDossierPath, partitionFailureScenarioDossiers } from "@shared/lib/failure-scenarios";
import { METHODOLOGY_CHANGELOG_SITEMAP_PATHS } from "@shared/lib/methodology-versions/windows.generated";
import { PUBLIC_DOCS } from "@shared/lib/public-docs";
import {
  API_ACCESS_PAGE_PATH,
  getPublicHubSitemapTuples,
  type PublicHubCrawlFrequency,
} from "@shared/lib/public-hub-routes";
import { CLIENT_TRACKED_STABLECOINS } from "@shared/lib/stablecoins/client-registry";
import type { FailureScenariosById } from "@shared/types/failure-scenarios";
import { MECHANISM_ARCHETYPE_VALUES } from "@shared/types/stablecoin-taxonomy";
import { BLOG_POSTS } from "@/data/blog";
import { CASE_STUDY_CLIENT_LIST } from "@/lib/case-study-client-index";
import { getIndexableChainIds } from "@/lib/chain-indexing";
import { getIndexableEntityIds } from "@/lib/entities/entity-indexing";
import { STATIC_COMPARE_PAIRS, buildStaticComparisonSlug } from "@/lib/compare-links";
import { INDEXABLE_DEPEG_EVENT_ENTRIES } from "@/lib/depeg-event-page-data";
import { INDEXABLE_DIGEST_ENTRIES } from "@/lib/digest-registry";
import { FREEZEWATCH_SUBHUB_ROUTES } from "@/lib/freezewatch-subhub-routes";
import { PEG_HUB_PEGS, PEG_HUB_SLUGS } from "@/lib/peg-landing";
import { ALL_STABLECOIN_TAXONOMY_PAGES } from "@/lib/stablecoin-taxonomy";
import { buildStablecoinUrl } from "@shared/lib/urls";
import { INDEXABLE_CHANGELOG_MONTH_ARCHIVES } from "@/lib/changelog-history";

export { API_ACCESS_PAGE_PATH };

type PublicStaticRouteTuple = readonly [string, PublicHubCrawlFrequency, number];

const PRIMARY_HUB_TUPLES = getPublicHubSitemapTuples("primary");
const FREEZEWATCH_INDEX = PRIMARY_HUB_TUPLES.findIndex(([href]) => href === "/freezewatch/");

// Preserve the exact sitemap order by inserting FreezeWatch subhubs immediately after `/freezewatch/`.
export const PUBLIC_PRIMARY_ROUTES: readonly PublicStaticRouteTuple[] = [
  ...PRIMARY_HUB_TUPLES.slice(0, FREEZEWATCH_INDEX + 1),
  ...FREEZEWATCH_SUBHUB_ROUTES.map(({ href }): PublicStaticRouteTuple => [href, "daily", 0.7]),
  ...PRIMARY_HUB_TUPLES.slice(FREEZEWATCH_INDEX + 1),
];

export const PUBLIC_REFERENCE_ROUTES: readonly PublicStaticRouteTuple[] =
  getPublicHubSitemapTuples("reference");

export const PUBLIC_ROUTE_FAMILY_PATHS = {
  chains: getIndexableChainIds().map((chainId) => `/chains/${chainId}/`),
  entities: getIndexableEntityIds().map((entityId) => `/entities/${entityId}/`),
  pegHubs: PEG_HUB_PEGS.map((peg) => `/stablecoins/${PEG_HUB_SLUGS[peg]}/`),
  taxonomies: ALL_STABLECOIN_TAXONOMY_PAGES.map((page) => page.href),
  mechanisms: MECHANISM_ARCHETYPE_VALUES.map(getMechanismExplainerPath),
  blogPosts: BLOG_POSTS.map((post) => `/blog/${post.slug}/`),
  // Published dossiers only; withdrawn records keep a noindex notice off the inventory.
  failureScenarios: partitionFailureScenarioDossiers(
    failureScenarios as FailureScenariosById,
    CLIENT_TRACKED_STABLECOINS,
    new Date(),
  ).published.map(({ coin }) => failureScenarioDossierPath(coin.id)),
};

export const PUBLIC_ROUTE_PATHS: readonly string[] = [...new Set([
  ...PUBLIC_PRIMARY_ROUTES.map(([href]) => href),
  ...PUBLIC_REFERENCE_ROUTES.map(([href]) => href),
  ...METHODOLOGY_CHANGELOG_SITEMAP_PATHS,
  ...INDEXABLE_CHANGELOG_MONTH_ARCHIVES.map((archive) => archive.path),
  ...CLIENT_TRACKED_STABLECOINS.map((coin) => buildStablecoinUrl(coin.id)),
  ...PUBLIC_ROUTE_FAMILY_PATHS.chains,
  "/chains/",
  ...PUBLIC_ROUTE_FAMILY_PATHS.entities,
  ...PUBLIC_ROUTE_FAMILY_PATHS.pegHubs,
  ...PUBLIC_ROUTE_FAMILY_PATHS.taxonomies,
  "/learn/mechanisms/",
  ...PUBLIC_ROUTE_FAMILY_PATHS.mechanisms,
  "/learn/case-studies/",
  ...CASE_STUDY_CLIENT_LIST.map((study) => `/learn/case-studies/${study.slug}/`),
  ...PUBLIC_ROUTE_FAMILY_PATHS.failureScenarios,
  ...PUBLIC_ROUTE_FAMILY_PATHS.blogPosts,
  ...STATIC_COMPARE_PAIRS.map(([left, right]) => `/compare/${buildStaticComparisonSlug(left, right)}/`),
  ...INDEXABLE_DIGEST_ENTRIES.map((digest) => `/digest/${digest.date}/`),
  ...INDEXABLE_DEPEG_EVENT_ENTRIES.map((event) => `/depeg/${event.slug}/`),
  ...PUBLIC_DOCS.map((doc) => `/docs/${doc.slug}/`),
])];
