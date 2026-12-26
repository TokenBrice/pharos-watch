import Link from "next/link";
import { FaqSection } from "@/components/faq-section";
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
import { getRelatedPegHubs, PEG_HUB_PAGES, PEG_TAXONOMY_PAGE_BY_SLUG } from "@/lib/peg-taxonomy";
import {
  BACKING_TAXONOMY_PAGES,
  GOVERNANCE_TAXONOMY_PAGES,
  INFRASTRUCTURE_TAXONOMY_PAGES,
} from "@/lib/stablecoin-taxonomy";
import { createStaticSlugRoute } from "@/lib/static-slug-page";
import { PegLandingClient } from "./client";
import { PhysicalDeliveryTermsTable } from "@/components/liquidity/physical-delivery-terms-table";
import { buildStablecoinUrl } from "@shared/lib/urls";
import type { PegCurrency } from "@shared/types/core";

const DIRECTORY_NOTE =
  "Membership comes from the Pharos stablecoin registry in this build. Counts are static directory context; the live table above carries current market, coverage, and risk data.";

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
    const atAGlance = buildPegAtAGlanceRows(page.value, page.preLaunchOnly ? [] : page.coins);
    const upcoming = (
      <UpcomingPegCoinsSection shortLabel={page.shortLabel} entries={buildUpcomingPegCoinEntries(page.upcomingCoins)} />
    );
    const former = <FormerPegCoinsSection shortLabel={page.shortLabel} entries={buildFormerPegCoinEntries(page.value)} />;
    const displayedIds = new Set(atAGlance.rows.map((row) => row.id));
    const directoryCoins = page.preLaunchOnly ? [] : page.coins.filter((coin) => !displayedIds.has(coin.id));
    const peers = getRelatedPegHubs(page);
    const examples = page.topCoins.map(({ symbol }) => symbol).join(", ");
    const cohortIds = new Set(page.coins.map((coin) => coin.id));
    const comparisons = STATIC_COMPARISON_PAGES
      .filter((comparison) => cohortIds.has(comparison.left.id) && cohortIds.has(comparison.right.id))
      .map(({ href, shortTitle }) => ({ href, shortTitle }));
    const faq = page.preLaunchOnly ? [
      {
        question: `Which ${page.shortLabel} stablecoins does Pharos track before launch?`,
        answer: `Pharos follows ${page.coins.length} announced projects. Each profile records the issuer, the stated peg and the reported launch phase.`,
      },
      {
        question: `What do target launch dates mean for ${page.shortLabel} stablecoins?`,
        answer: `The launch profiles for ${examples} record each issuer’s reported schedule. Target dates can change, and restricted access and testing may precede a public release.`,
      },
      {
        question: `When will the ${page.shortLabel} hub show market data?`,
        answer: `Pharos follows ${page.coins.length} announced ${page.shortLabel} projects. The market table opens once a project on this peg qualifies for active tracking.`,
      },
    ] : [
      {
        question: `What does the ${page.shortLabel} stablecoin hub track?`,
        answer: `The hub covers ${page.coins.length} active stablecoin${page.coins.length === 1 ? "" : "s"} with this reference. Where data is available, the market table shows how closely each token follows its target and what liquidity is available.`,
      },
      {
        question: `How does Pharos rank ${page.shortLabel} stablecoins by dated supply?`,
        answer: `The dated edition ranks ${atAGlance.comparableCount} of ${page.coins.length} tracked ${page.shortLabel} stablecoins by the US dollar value of circulating supply. The ranking covers every comparable observation in the cohort, including rows beyond the table preview.`,
      },
      {
        question: `How can I compare Safety Scores and reserve evidence for ${page.shortLabel} stablecoins?`,
        answer: `${page.riskSummary} Where available, the table shows published Safety Scores and identifies reserve reports, reviews or configured feeds. The linked profiles, including ${examples}, give the scope of each source.`,
      },
    ];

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
        directoryCoins={[]}
        directoryDescription={`Browse the other ${directoryCoins.length} tracked ${page.shortLabel} stablecoins by profile.`}
        showUsageGuide={!page.preLaunchOnly}
        definedTermCode={String(page.value)}
        definedTermSetHref="/stablecoins/"
        relatedPages={[
          ...(REGIME_HUB_LINKS[page.value] ?? []),
          ...peers,
          ...BACKING_TAXONOMY_PAGES.slice(0, 1),
          ...GOVERNANCE_TAXONOMY_PAGES.slice(0, 1),
          ...INFRASTRUCTURE_TAXONOMY_PAGES.slice(0, 1),
        ]}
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
          <>
            {!page.preLaunchOnly && (
              <>
                <PegAtAGlanceSection shortLabel={page.shortLabel} {...atAGlance} />
                <TrackedPegFundsNote shortLabel={page.shortLabel} funds={page.trackedFunds} />
                {directoryCoins.length > 0 && (
                  <section className="space-y-3">
                    <div className="space-y-1.5">
                      <h2 className="pharos-label">Stablecoin directory</h2>
                      <p className="text-sm text-muted-foreground">
                        {`Browse the other ${directoryCoins.length} tracked ${page.shortLabel} stablecoins by profile.`}
                      </p>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {directoryCoins.map((coin) => (
                        <Link
                          key={coin.id}
                          href={buildStablecoinUrl(coin.id)}
                          prefetch={false}
                          className="pharos-focus-ring inline-flex items-center rounded-full border border-border/60 bg-background px-2.5 py-1 text-xs font-medium transition-colors hover:bg-accent"
                        >
                          {coin.name} ({coin.symbol})
                        </Link>
                      ))}
                    </div>
                    <p className="text-xs leading-relaxed text-muted-foreground">{DIRECTORY_NOTE}</p>
                  </section>
                )}
                <PegComparisonsSection shortLabel={page.shortLabel} pages={comparisons} />
                {upcoming}
              </>
            )}
            {former}
            <FaqSection items={faq} includeJsonLd />
          </>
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
