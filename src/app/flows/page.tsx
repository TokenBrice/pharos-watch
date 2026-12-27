import Link from "next/link";
import { getHubSupplyPreview } from "@/lib/hub-static-snapshots";
import { MINT_BURN_TRACKED_STABLECOIN_ID_SET } from "@/lib/stablecoin-static-data";
import { formatCompactUsd } from "@shared/lib/format";
import type { Metadata } from "next";
import type { FaqItem } from "@/lib/faq";
import { buildPageMetadata } from "@/lib/page-metadata";
import FlowsClient from "./client";
import { DEFINITIONS } from "@/lib/definitions";

const FLOWS_DESCRIPTION =
  "Configured issuance-chain minting and redemption flows for tracked stablecoins. Net flow direction, pressure-vs-baseline signals, and the Bank Run Gauge.";

export const metadata: Metadata = buildPageMetadata({
  title: "Stablecoin Mint & Burn Tracker: Live Flows",
  description: FLOWS_DESCRIPTION,
  canonical: "/flows/",
});

const FLOW_FAQ_ITEMS = [
  {
    question: "What is the Bank Run Gauge?",
    answer:
      DEFINITIONS.bankRunGauge.long,
  },
  {
    question: "What do mint and burn events indicate?",
    answer:
      "Mint and burn events measure token creation and destruction on each stablecoin's configured native issuance chain. They do not by themselves establish investor inflows or withdrawals: USDai, for example, can be burned when PYUSD is deployed into sUSDai loan positions without an equivalent loss of protocol assets. Individually reviewed protocol-internal events, such as USD.AI's September 23, 2026 loan-deployment burn, are excluded from counted flow. Other sustained net burn pressure feeds the Bank Run Gauge and DEWS, but its cause requires separate evidence.",
  },
  {
    question: "What does the pressure shift vs the 30-day norm mean?",
    answer:
      "Pressure Shift vs 30D measures how unusual a coin's current 24-hour net flow is relative to its trailing 30 fully closed daily issuance-chain baseline. It uses the existing Flow Intensity formula: intensity = clamp(-100, 100, z × 50), where z = (currentDailyNet − baselineDailyNet) / max(baselineDailyAbs × 0.3, $1M). A score near 0 means flows match the baseline, negative scores mean pressure is worse than normal, and positive scores mean pressure is improving versus normal. Net flow direction still comes from the raw 24-hour mint-minus-burn value.",
  },
] as const satisfies readonly FaqItem[];

function buildFlowCoverage() {
  const preview = getHubSupplyPreview(8, ({ id }) => MINT_BURN_TRACKED_STABLECOIN_ID_SET.has(id));
  if (!preview) return null;
  return (
    <section aria-labelledby="flows-preview" className="pharos-card-shell space-y-3 p-4">
      <h2 id="flows-preview" className="pharos-section-title">Mint and burn coverage</h2>
      <p className="text-sm text-muted-foreground">
        Pharos tracks Tether issuance and redemption on Ethereum and Tron. For USDC on Ethereum,
        the tracker separates Circle CCTP and Gateway bridge transfers from issuance.
        The amounts below show global circulating supply, before any comparison of hourly flows.
      </p>
      <p className="pharos-meta">
        Top {preview.rows.length} of {preview.count} configured stablecoins with observed supply as of <time>{preview.date}</time>
      </p>
      <ul className="grid grid-cols-2 gap-3 text-sm md:grid-cols-4">
        {preview.rows.map(({ coin, href, supplyUsd }) => (
          <li key={coin.id} className="flex flex-wrap justify-between gap-1 border-t pt-2">
            <Link href={href} prefetch={false} className="pharos-prose-link">{coin.symbol}</Link>
            <span className="pharos-numeric">{formatCompactUsd(supplyUsd)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

// No page-level Suspense: a boundary here made the prerender outline the whole
// client tree (h1, lead copy, JSON-LD) into a hidden streamed segment behind a
// skeleton. Nothing below needs one (no useSearchParams, lazy or suspense
// query); data loading is handled by each section's own skeleton.
export default function FlowsPage() {
  return <FlowsClient faqItems={FLOW_FAQ_ITEMS} preview={buildFlowCoverage()} />;
}
