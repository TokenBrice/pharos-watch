import {
  FormerPegCoinsSection,
  PegAtAGlanceSection,
  PegComparisonsSection,
  TrackedPegFundsNote,
  UpcomingPegCoinsSection,
} from "@/components/taxonomy/peg-hub-sections";
import { StablecoinTaxonomyShell } from "@/components/taxonomy/stablecoin-taxonomy-shell";
import { TaxonomyHeaderActions } from "@/components/taxonomy/taxonomy-header-actions";
import { STATIC_COMPARISON_PAGES } from "@/lib/compare-pages";
import { buildFormerPegCoinEntries, buildPegAtAGlanceRows, buildUpcomingPegCoinEntries } from "@/lib/peg-hub-content";
import { PEG_HUB_PAGES, PEG_TAXONOMY_PAGES, PEG_TAXONOMY_PAGE_BY_SLUG } from "@/lib/peg-taxonomy";
import {
  BACKING_TAXONOMY_PAGES,
  GOVERNANCE_TAXONOMY_PAGES,
  INFRASTRUCTURE_TAXONOMY_PAGES,
} from "@/lib/stablecoin-taxonomy";
import { createStaticSlugRoute } from "@/lib/static-slug-page";
import { PegLandingClient } from "./client";
import { PhysicalDeliveryTermsTable } from "@/components/liquidity/physical-delivery-terms-table";
import type { PegCurrency } from "@shared/types/core";

const MICA_HUB_LINK = { href: "/compliance/mica/", title: "MiCA-Authorized Stablecoins" };
/** Regime hubs for the pegs they mainly govern; listed ahead of the taxonomy links. */
const REGIME_HUB_LINKS: Partial<Record<PegCurrency, readonly { href: string; title: string }[]>> = {
  EUR: [MICA_HUB_LINK],
  USD: [{ href: "/compliance/genius-act/", title: "GENIUS Act Stablecoin Tracker" }, MICA_HUB_LINK],
};

const route = createStaticSlugRoute({
  paramKey: "peg",
  pages: PEG_HUB_PAGES,
  pageBySlug: PEG_TAXONOMY_PAGE_BY_SLUG,
  missingTitle: "Peg Currency Not Found",
  render: (page) => {
    const atAGlance = buildPegAtAGlanceRows(page.value, page.coins);
    const upcoming = (
      <UpcomingPegCoinsSection shortLabel={page.shortLabel} entries={buildUpcomingPegCoinEntries(page.upcomingCoins)} />
    );
    const former = <FormerPegCoinsSection shortLabel={page.shortLabel} entries={buildFormerPegCoinEntries(page.value)} />;
    // The chip directory lists only members no other section links: the at-a-glance table covers the first rows, and
    // a pre-launch-only hub's upcoming cards cover every member.
    const directoryCoins = page.preLaunchOnly ? [] : page.coins.slice(atAGlance.rows.length);
    const cohortIds = new Set(page.coins.map((coin) => coin.id));
    const comparisons = STATIC_COMPARISON_PAGES
      .filter((comparison) => cohortIds.has(comparison.left.id) && cohortIds.has(comparison.right.id))
      .map(({ href, shortTitle }) => ({ href, shortTitle }));

    return (
      <StablecoinTaxonomyShell
        title={page.title}
        href={page.href}
        breadcrumbItems={[
          { name: "Home", url: "/" },
          { name: "Stablecoins", url: "/stablecoins/" },
          { name: page.title, url: page.href },
        ]}
        description={page.description}
        aboutParagraphs={[page.intro, page.riskSummary]}
        shortLabel={page.shortLabel}
        coins={page.coins}
        directoryCoins={directoryCoins}
        directoryDescription={`Browse the other ${directoryCoins.length} tracked ${page.shortLabel} stablecoins by profile.`}
        showUsageGuide={!page.preLaunchOnly}
        definedTermCode={String(page.value)}
        definedTermSetHref="/stablecoins/"
        relatedPages={[
          ...(REGIME_HUB_LINKS[page.value] ?? []),
          ...PEG_TAXONOMY_PAGES.filter((candidate) => candidate.href !== page.href).slice(0, 3),
          ...BACKING_TAXONOMY_PAGES.slice(0, 1),
          ...GOVERNANCE_TAXONOMY_PAGES.slice(0, 1),
          ...INFRASTRUCTURE_TAXONOMY_PAGES.slice(0, 1),
        ].slice(0, 6)}
        headerActions={
          page.preLaunchOnly ? undefined : (
            <TaxonomyHeaderActions
              shortLabel={page.shortLabel}
              topCoinIds={page.topCoins.map((coin) => coin.id)}
              bucketNoun="currency bucket"
            />
          )
        }
        staticSections={
          page.preLaunchOnly ? (
            former
          ) : (
            <>
              <PegAtAGlanceSection shortLabel={page.shortLabel} {...atAGlance} />
              <TrackedPegFundsNote shortLabel={page.shortLabel} funds={page.trackedFunds} />
              <PegComparisonsSection shortLabel={page.shortLabel} pages={comparisons} />
              {upcoming}
              {former}
            </>
          )
        }
      >
        {/* A pre-launch-only hub has no live market rows to filter: its upcoming list is the main content. */}
        {page.preLaunchOnly ? upcoming : <PegLandingClient pegCurrency={page.value} />}
        {page.preLaunchOnly ? null : <PhysicalDeliveryTermsTable pegCurrency={page.value} coins={page.coins} />}
      </StablecoinTaxonomyShell>
    );
  },
});

export const generateStaticParams = route.generateStaticParams;
export const generateMetadata = route.generateMetadata;
export default route.Page;
