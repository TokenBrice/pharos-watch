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
import { PEG_HUB_PAGES, PEG_TAXONOMY_PAGE_BY_SLUG } from "@/lib/peg-taxonomy";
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

const PEG_PEER_GROUPS: readonly (readonly PegCurrency[])[] = [
  ["USD", "CAD"],
  ["BRL", "MXN", "COP", "ARS", "CLP", "PEN"],
  ["JPY", "KRW", "CNH", "CNY", "HKD", "INR", "SGD", "MYR", "IDR", "PHP", "VND", "AUD", "NZD"],
  ["EUR", "GBP", "CHF", "CZK", "PLN", "UAH", "RUB"],
  ["ZAR", "NGN", "XOF", "GHS", "KES"],
  ["GOLD", "SILVER"],
];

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
    const peerGroup = PEG_PEER_GROUPS.find((group) => group.includes(page.value));
    const peers = PEG_HUB_PAGES.filter((candidate) => candidate !== page && peerGroup?.includes(candidate.value));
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
        question: "What does a target launch date mean?",
        answer: "The target is an issuer estimate and can change. Restricted access and testing may precede a public release.",
      },
      {
        question: "When will market data appear on this page?",
        answer: "The market table opens when Pharos admits a stablecoin on this peg to active tracking. The launch profiles carry issuer milestones in the meantime.",
      },
    ] : [
      {
        question: `What does the ${page.shortLabel} stablecoin hub track?`,
        answer: `The hub covers ${page.coins.length} active stablecoin${page.coins.length === 1 ? "" : "s"} with this reference. Where data is available, the market table shows how closely each token follows its target and what liquidity is available.`,
      },
      {
        question: "How is dated supply rank calculated?",
        answer: "Pharos ranks active stablecoins on this peg by the US dollar value of circulating supply in the dated edition. Only comparable observations enter the ranking, and the denominator includes comparable coins beyond the displayed rows.",
      },
      {
        question: "What do Safety Score and reserve evidence measure?",
        answer: "Safety Score assesses risks including backing, governance and the ability to exit. Reserve evidence identifies the reviewed report or proof. A report's findings apply to its stated period.",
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
        directoryCoins={directoryCoins}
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
