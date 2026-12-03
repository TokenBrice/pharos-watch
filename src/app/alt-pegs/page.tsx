import Link from "next/link";
import { ChartSkeleton } from "@/components/chart-skeleton";
import { FaqSection } from "@/components/faq-section";
import { ShareButton } from "@/components/share-button";
import { Skeleton } from "@/components/ui/skeleton";
import { createClientFeaturePage } from "@/lib/client-feature-page";
import { PEG_HUB_PAGES, type PegTaxonomyPage } from "@/lib/peg-taxonomy";
import type { PegCurrency } from "@shared/types/core";

const description =
  "Non-USD stablecoin market structure across euro, gold, CPI-linked, and other alternative peg cohorts tracked by Pharos.";

const ALT_PEGS_FAQ = [
  {
    question: "What counts as a non-USD stablecoin on Pharos?",
    answer: "A tracked stablecoin pegged to a currency other than the US dollar, to a commodity such as gold or silver, or to a variable reference such as a basket or index. Tokenized funds are listed beside their peg hub but are not counted as stablecoins.",
  },
  {
    question: "How is the non-USD market cap calculated?",
    answer: "Pharos sums the circulating supply, in US dollars, of core non-USD stablecoins. If a member's supply is unavailable, the total is labelled a known subtotal; unavailable or partly covered members also withhold shares instead of counting as zero.",
  },
  {
    question: "Where can I compare stablecoins on one peg?",
    answer: "Each active peg hub linked on this page lists its tracked stablecoins with peg, liquidity and Safety Score data. The Screener compares coins across pegs.",
  },
];

const route = createClientFeaturePage({
  path: "/alt-pegs/",
  metadata: {
    title: "Non-USD Pegs: Stablecoins Beyond the Dollar",
    description,
  },
  loadClient: () => import("./client").then((mod) => ({ default: mod.AltPegsClient })),
  loading: (
    <div className="space-y-4">
      <Skeleton className="h-[200px] w-full rounded-xl" />
      <ChartSkeleton variant="area" className="h-[380px] w-full rounded-xl" />
      <ChartSkeleton variant="area" className="h-[340px] w-full rounded-xl" />
    </div>
  ),
  shell: {
    breadcrumbName: "Non-USD Pegs",
    title: "Non-USD Pegs",
    header: "instrument",
    headerActions: <ShareButton />,
    leadParagraphs: [
      "See where stablecoin growth is broadening beyond the dollar.",
    ],
  },
  beforeClient: <RegionalPegSummary />,
  afterClient: (
    <>
      <PegDirectory />
      <FaqSection items={ALT_PEGS_FAQ} includeJsonLd />
    </>
  ),
});

export const metadata = route.metadata;
export default route.Page;

/** Reading groups for the static summary only; peg identity, labels and hubs stay with the shared taxonomy. */
const PEG_REGIONS: readonly { label: string; note: string; pegs: readonly PegCurrency[] }[] = [
  {
    label: "Europe & Central Asia",
    note: "Euro, sterling, Swiss franc and other regional currency tokens; issuers serving the EU fall under MiCA's e-money token rules.",
    pegs: ["EUR", "GBP", "CHF", "CZK", "PLN", "TRY", "RUB", "KGS"],
  },
  {
    label: "Asia-Pacific",
    note: "Yen, won, Singapore dollar, Australian dollar and other Asia-Pacific currency tokens, with licensing that differs by jurisdiction and issuer.",
    pegs: ["JPY", "KRW", "SGD", "HKD", "CNH", "IDR", "MYR", "AUD", "NZD"],
  },
  {
    label: "Americas",
    note: "Brazilian real, Mexican peso and other Latin American currency tokens aimed at local on-ramps, payments and remittances, plus Canadian dollar coins.",
    pegs: ["BRL", "MXN", "CAD", "ARS", "COP", "CLP", "PEN"],
  },
  {
    label: "Middle East & Africa",
    note: "Rand, naira, shilling, cedi, dirham and CFA franc tokens that bring local currencies on-chain for payments and savings.",
    pegs: ["ZAR", "NGN", "KES", "GHS", "XOF", "AED"],
  },
  {
    label: "Commodities & indexes",
    note: "Gold and silver tokens track a commodity price, and variable-reference assets follow a basket, an index or a strategy, so each is read against its own reference rather than a currency.",
    pegs: ["GOLD", "SILVER", "VAR"],
  },
];

function hubLabel(page: PegTaxonomyPage): string {
  return page.preLaunchOnly ? `${page.shortLabel} · Upcoming` : `${page.shortLabel} (${page.coins.length})`;
}

/**
 * Server-rendered regional reading of every non-USD peg hub, ahead of the live
 * island so its links and copy exist without JavaScript. Counts are each hub's
 * listed active stablecoins (the hub title's count), never market figures.
 */
function RegionalPegSummary() {
  const pages = PEG_HUB_PAGES.filter((page) => page.value !== "USD");
  if (pages.length === 0) return null;
  const regions = PEG_REGIONS.map((region) => ({
    ...region,
    pages: region.pegs.flatMap((peg) => pages.filter((page) => page.value === peg)),
  }));
  const grouped = new Set(regions.flatMap((region) => region.pages));
  const other = pages.filter((page) => !grouped.has(page));
  if (other.length > 0) regions.push({ label: "Other pegs", note: "Pegs outside the regional groups above.", pegs: [], pages: other });

  return (
    <section aria-labelledby="alt-peg-regions-heading" className="pharos-card-shell px-4 py-4">
      <h2 id="alt-peg-regions-heading" className="pharos-label">Non-USD stablecoins by region</h2>
      <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
        Pharos keeps a hub for each of {pages.length} non-USD pegs: currencies, commodities and indexes. Each link opens that peg&apos;s hub;
        the number in brackets is how many active stablecoins the hub lists, and Upcoming marks hubs with only pre-launch coins.
      </p>
      <div className="mt-3 grid gap-4 text-sm sm:grid-cols-2 lg:grid-cols-3">
        {regions.filter((region) => region.pages.length > 0).map((region) => (
          <div key={region.label}>
            <h3 className="font-medium text-foreground">{region.label}</h3>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{region.note}</p>
            <ul className="mt-2 flex flex-wrap gap-x-3 gap-y-1">
              {region.pages.map((page) => (
                <li key={page.href}>
                  <Link href={page.href} prefetch={false} className="pharos-prose-link">
                    {hubLabel(page)}
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </section>
  );
}

/**
 * Every non-USD peg hub as a static chip directory, server-rendered outside the
 * client's loading/error branches so navigation survives a failed API read.
 * The live ranking below is the measured view; this is complete registry navigation.
 */
function PegDirectory() {
  const pages = PEG_HUB_PAGES.filter((page) => page.value !== "USD");
  if (pages.length === 0) return null;

  return (
    <section aria-labelledby="alt-peg-directories-heading" className="space-y-3">
      <h2 id="alt-peg-directories-heading" className="pharos-label">
        Peg directories
      </h2>
      <ul className="flex flex-wrap gap-2">
        {pages.map((page) => (
          <li key={page.href}>
            <Link
              href={page.href}
              prefetch={false}
              className="pharos-focus-ring inline-flex items-center rounded-full border border-border/60 bg-background px-2.5 py-1 text-xs font-medium transition-colors hover:bg-accent"
            >
              <span>
                {page.shortLabel} stablecoins
                {page.preLaunchOnly ? <span className="text-muted-foreground">{" · Upcoming"}</span> : null}
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
