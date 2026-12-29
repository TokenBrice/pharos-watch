import { ContentTable } from "@/components/table";
import { getHubSupplyPreview } from "@/lib/hub-static-snapshots";
import { YIELD_TYPE_LABELS } from "@shared/lib/classification";
import { formatCompactUsd } from "@shared/lib/format";
import Link from "next/link";
import { AlertsHeaderLink } from "@/components/alerts-header-link";
import { FaqSection } from "@/components/faq-section";
import { ShareButton } from "@/components/share-button";
import { YieldContentLoadingState } from "@/components/yield/yield-loading-state";
import { createClientFeaturePage } from "@/lib/client-feature-page";
import {
  YIELD_METHODOLOGY_CHANGELOG_PATH,
  YIELD_METHODOLOGY_VERSION_LABEL,
} from "@shared/lib/methodology-versions/yield.generated";
import type { FaqItem } from "@/lib/faq";

const desc =
  "Compare stablecoin yields by APY, safety grade, source risk, and benchmark spread. The Pharos Yield Score asks one question: is this APY paying enough for the risk you take?";

const FAQ_ITEMS = [
  {
    question: "What is the Pharos Yield Score (PYS)?",
    answer:
      "The Pharos Yield Score (PYS) answers one question: is this APY paying enough for the risk you take? It is yield per unit of risk on a 0-100 scale, not a recommendation and not a safety verdict. It starts from 30-day average APY, adds 25% of the row's benchmark spread, swaps the row's local benchmark hurdle for the USD 3M T-Bill benchmark so a high-rate peg's policy-rate compensation is not scored as yield, divides that effective yield by source-risk and safety-derived penalties, then applies a sustainability multiplier based on APY volatility over the same period. A D-grade stablecoin can post a high PYS because it pays a lot for a lot of risk; read PYS next to the Safety grade and the row's zone (Sweet Spot, Danger Zone, High grade, modest APY, Why Bother?) before acting on it.",
  },
  {
    question: "How are stablecoin yields sourced?",
    answer:
      "Yields are resolved through deterministic on-chain vault and oracle reads, protocol-native APIs, price-derived or rate-derived fallbacks, and direct lending and structured opportunities. Rankings refresh after each Safety Score publication window, with slower supplemental-source families merged in from a separate four-hour lane, and preserve source-specific history so trailing APY metrics stay tied to the active source.",
  },
  {
    question: "What does 'risk-adjusted' mean for stablecoin yield?",
    answer:
      "Risk-adjusted yield accounts for the safety of the stablecoin issuing the yield, not just the raw APY. A stablecoin with a high safety grade (A or A+) receives a much lighter adjusted penalty in the PYS formula, so even a moderate APY can score well. Conversely, a risky stablecoin must offer meaningfully higher raw yield to achieve the same PYS, reflecting the extra risk borne by the holder. Risk-adjusted does not mean low-risk: a top PYS on a low-grade coin says the yield compensates the risk well, not that the risk is small.",
  },
  {
    question: "How do holder yield and lending opportunities differ?",
    answer:
      "Holder-yield rows describe yield attached to holding the stablecoin itself or a native yield-bearing wrapper. Lending opportunities describe external venues such as money markets, fixed-yield markets, or structured tranches where the underlying stablecoin is deposited into a separate venue. Both can appear in Yield Intelligence, but source posture, venue risk, depth, and warnings help separate durable holder yield from opportunity-specific risk.",
  },
  {
    question: "How is source posture different from the Safety grade?",
    answer:
      "The Safety grade evaluates the stablecoin. Source posture evaluates the yield observation behind the row: source confidence, venue review status, depth, freshness, reward-heavy composition, and source switches. A high-grade stablecoin can still have a watch or speculative yield source if the venue or observation needs scrutiny.",
  },
  {
    question: "Does source depth show executable capacity?",
    answer:
      "No. Depth is an explanatory lens for how much evidence backs the observed yield source, using venue size and related source-risk fields where available. It is not a fill-size estimate, execution quote, or guarantee that capital can enter or exit at the displayed APY.",
  },
  {
    question: "Is PYS a guarantee, a recommendation, or an additive score breakdown?",
    answer:
      "None of these. PYS is a comparative score built from historical APY, benchmark context, source-risk penalties, stablecoin safety penalties, and yield stability. It ranks how well each row pays for its risk; it does not endorse a row, and the leaderboard sorted by PYS is not a list of recommended coins. Component explanations show why a row moved, but they are not guarantees and should not be read as independently additive promises of future return.",
  },
] as const satisfies readonly FaqItem[];

const YIELD_PICKER_NOTE = (
  <p className="text-sm text-muted-foreground">
    Building a yield shortlist? Start from the yield profile in{" "}
    <Link
      href="/screener/picker/?p=yield"
      className="pharos-focus-ring text-foreground underline underline-offset-4 hover:text-foreground/80 transition-colors"
    >
      Stablecoin Picker
    </Link>
    .
  </p>
);

function buildYieldPreview() {
  const preview = getHubSupplyPreview(5, (coin) => coin.flags.yieldBearing === true);
  if (!preview) return null;
  return (
    <section className="space-y-2" aria-labelledby="yield-preview">
      <h2 id="yield-preview" className="pharos-section-title">Yield-bearing stablecoins by supply</h2>
      <p className="pharos-meta">
        Top {preview.rows.length} of {preview.count} with observed supply as of <time>{preview.date}</time>.
        The live Pharos Yield Score compares 30-day APY with the peg’s benchmark and accounts for
        coin safety, yield volatility and source risk.
      </p>
      <ContentTable
        variant="lean"
        tableAriaLabel="Yield-bearing stablecoins by circulating supply"
        columns={[
          { id: "coin", header: "Stablecoin", rowHeader: true },
          { id: "type", header: "Yield mechanism" },
          { id: "supply", header: "Supply", cellClassName: "pharos-numeric" },
        ]}
        rows={preview.rows.map(({ coin, href, supplyUsd }) => ({
          id: coin.id,
          cells: {
            coin: <Link href={href} prefetch={false} className="pharos-prose-link inline-flex min-h-11 items-center sm:min-h-0">{coin.symbol}</Link>,
            type: coin.yieldConfig ? YIELD_TYPE_LABELS[coin.yieldConfig.yieldType] : "Unavailable",
            supply: formatCompactUsd(supplyUsd),
          },
        }))}
      />
    </section>
  );
}

// Match YieldClient's stage while the dynamic import loads.
const YIELD_STAGE_CLASS = "min-h-[max(560px,calc(100svh-8rem))] space-y-6";
const preview = buildYieldPreview();
const route = createClientFeaturePage({
  path: "/yield/",
  metadata: {
    title: "Stablecoin Yields: Live APY Ranked by Risk",
    description: desc,
  },
  loadClient: () => import("@/components/yield/yield-client").then((m) => ({ default: m.YieldClient })),
  clientProps: { preview },
  loading: <div className={YIELD_STAGE_CLASS}>{preview ?? <YieldContentLoadingState />}</div>,
  shell: {
    breadcrumbName: "Yield Intelligence",
    title: "Yield Intelligence",
    methodology: {
      version: YIELD_METHODOLOGY_VERSION_LABEL,
      changelogPath: YIELD_METHODOLOGY_CHANGELOG_PATH,
      docsPath: "/docs/yield-intelligence/",
    },
    header: "instrument",
    headerActions: (
      <>
        <AlertsHeaderLink
          href="/pharoswatchbot/#getting-started"
          description="Get notified when stablecoin yields or safety grades shift"
        />
        <ShareButton />
      </>
    ),
    leadParagraphs: [
      "Stablecoin yield rankings that weigh every APY against safety and reference benchmarks.",
      "Two readings per row: Safety reflects coin risk; PYS measures how well the yield pays you for that risk. A high PYS on a D-grade coin is well-paid risk, not an endorsement. The page opens on the Opportunistic band (safety score 50+, warnings hidden); widen Risk tolerance to see everything.",
    ],
    leadDisclosureLabel: "How to read Safety and PYS",
  },
  afterClient: (
    <>
      {YIELD_PICKER_NOTE}
      <FaqSection items={FAQ_ITEMS} includeJsonLd />
    </>
  ),
});

export const metadata = route.metadata;
export default route.Page;
