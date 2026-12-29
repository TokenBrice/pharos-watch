import { YieldCoinWorkbench } from "@/components/yield/yield-analysis-client";
import { buildPageMetadata } from "@/lib/page-metadata";

export const metadata = buildPageMetadata({
  title: "Stablecoin Yield Workbench",
  description: "Inspect per-source APY history, warning signals, and source switches for a tracked stablecoin.",
  canonical: "/yield/coin/",
  robots: { index: false, follow: true },
});

export default function YieldCoinPage() {
  return <YieldCoinWorkbench />;
}
