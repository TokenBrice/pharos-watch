import Link from "next/link";
import { ContentTable } from "@/components/table";
import { FaqSection } from "@/components/faq-section";
import { JsonLdScript } from "@/components/json-ld-script";
import { buildPublicDatasetMirrorJsonLd } from "@/lib/analytics-dataset-json-ld";
import { getLiquidityPreview } from "@/lib/hub-static-snapshots";
import { safeJsonLd } from "@/lib/json-ld";
import { BACKING_LABELS_SHORT } from "@shared/lib/classification";
import { formatCompactUsd } from "@shared/lib/format";
import { LiquidityContentLoadingState } from "@/app/liquidity/loading-state";
import { ShareButton } from "@/components/share-button";
import { createClientFeaturePage } from "@/lib/client-feature-page";
import { UNIVERSES } from "@/lib/universe-vocabulary";
import {
  LIQUIDITY_METHODOLOGY_CHANGELOG_PATH,
  LIQUIDITY_METHODOLOGY_VERSION_LABEL,
} from "@shared/lib/methodology-versions/liquidity-score.generated";

const liquidityDescription = `Check DEX coverage for ${UNIVERSES.active.count} active stablecoins and ${UNIVERSES.tokenizedFunds.count} tokenized funds. Compare liquidity scores and pool depth across Curve, Uniswap, Fluid, and more.`;

const FAQ_ITEMS = [
  {
    question: "Does a large stablecoin supply mean deep liquidity?",
    answer: "Supply measures the value in circulation. Only part of it sits in exchange pools. A large sale can move the price sharply when the available pool balance is small or concentrated on another chain.",
  },
  {
    question: "How should I compare Liquidity Scores?",
    answer: "Higher scores indicate stronger DEX liquidity across depth, trading activity, pool quality, durability and diversity. Check the pools on your chain and the size of your trade before estimating slippage. An unavailable score means there is insufficient evidence to compare.",
  },
];

function buildLiquidityTable() {
  const preview = getLiquidityPreview();
  if (!preview) return null;
  return (
    <section className="space-y-2" aria-labelledby="liquidity-preview">
      <h2 id="liquidity-preview" className="pharos-section-title">DEX liquidity for the largest stablecoins</h2>
      <p className="pharos-meta">
        Top {preview.rows.length} of {preview.count} active stablecoins with observed supply as of <time>{preview.date}</time>.
        Each score carries its own update date.
      </p>
      <ContentTable
        variant="lean"
        tableAriaLabel="Stablecoin supply, backing and dated Liquidity Scores"
        columns={[
          { id: "coin", header: "Stablecoin", rowHeader: true },
          { id: "supply", header: "Supply", cellClassName: "pharos-numeric" },
          { id: "backing", header: "Backing" },
          { id: "score", header: "Liquidity Score" },
        ]}
        rows={preview.rows.map(({ coin, href, supplyUsd, liquidity }) => ({
          id: coin.id,
          cells: {
            coin: <Link href={href} prefetch={false} className="pharos-prose-link">{coin.symbol}</Link>,
            supply: formatCompactUsd(supplyUsd),
            backing: BACKING_LABELS_SHORT[coin.flags.backing],
            score: liquidity ? <>{liquidity.score}/100 <time className="pharos-meta">{liquidity.date}</time></> : "Unavailable",
          },
        }))}
      />
    </section>
  );
}

const preview = buildLiquidityTable();
const route = createClientFeaturePage({
  path: "/liquidity/",
  metadata: {
    title: "DEX Liquidity: Stablecoin Pool Depth & Volume",
    description: liquidityDescription,
  },
  loadClient: () => import("./client").then((m) => ({ default: m.LiquidityClient })),
  clientProps: { preview },
  loading: preview ?? <LiquidityContentLoadingState />,
  afterClient: <FaqSection items={FAQ_ITEMS} includeJsonLd />,
  shell: {
    preface: <JsonLdScript json={safeJsonLd(buildPublicDatasetMirrorJsonLd("scores-latest"))} />,
    breadcrumbName: "DEX Liquidity",
    title: "DEX Liquidity",
    methodology: {
      version: LIQUIDITY_METHODOLOGY_VERSION_LABEL,
      changelogPath: LIQUIDITY_METHODOLOGY_CHANGELOG_PATH,
      label: "Liquidity Score methodology",
      docsPath: "/docs/dex-liquidity/",
    },
    header: "instrument",
    headerActions: <ShareButton />,
    leadParagraphs: [
      "Pool depth across 15+ DEX protocols, your exit route in a panic.",
      "The Liquidity Score weights TVL depth relative to market cap, 24h volume activity, pool quality, durability, and pool diversity. A coin with deep pools on one protocol scores lower than a coin with durable liquidity across Curve, Uniswap, Fluid, Balancer, and native redemption rails.",
    ],
    leadDisclosureLabel: "How the Liquidity Score works",
  },
});

export const metadata = route.metadata;
export default route.Page;
