import { COVERAGE_FEATURE_MODULES as modules } from "@/lib/coverage-feature-modules";
import { SOURCE_DEPTH_TARGET } from "@shared/lib/price-source-depth";
import { countsTowardPriceDepth } from "@/lib/coverage/price";
import { hasCertifiedExitWithoutScore, hasEventualScore } from "@/lib/coverage/redemption";
import { countsTowardSafetyCoverage } from "@/lib/coverage/safety";
import { yieldEligibilityFilter, type YieldStrategy } from "@/lib/coverage/yield";
import type { CoverageFeatureDefinition } from "@/lib/coverage-types";

/** Preserve measured zero and complete coverage as distinct endpoints. */
export function formatCoveragePercent(pct: number, decimals = 0): string {
  const precision = 10 ** -decimals;
  if (pct > 0 && pct < precision) return `<${precision}%`;
  if (pct < 100 && pct > 100 - precision) return `>${100 - precision}%`;
  return `${pct.toFixed(decimals)}%`;
}

export const COVERAGE_FEATURES: readonly CoverageFeatureDefinition[] = [
  {
    key: "price",
    label: "Price & Depeg",
    shortLabel: "Price",
    description: "Live price monitoring, peg summary coverage, and depeg event detection.",
    headlineCountLabel: `≥${SOURCE_DEPTH_TARGET} observed sources`,
    headlineCoverageLabel: (coveragePct) => `${formatCoveragePercent(coveragePct)} with ≥${SOURCE_DEPTH_TARGET} observed sources`,
    headlineFilter: (row) => (row.statuses.price.sourceCount ?? 0) >= SOURCE_DEPTH_TARGET,
    denominatorFilter: countsTowardPriceDepth,
    href: "/depeg/",
    statusKinds: modules.price.statusKinds,
    legendItems: modules.price.legendItems,
    formatBreakdown: modules.price.formatBreakdown,
  },
  {
    key: "safety",
    label: "Safety Score",
    shortLabel: "Safety",
    description:
      "Overall report-card grade on the Safety Scores surface. Intentionally ungraded tokenized funds are excluded from Safety coverage denominators.",
    headlineCoverageLabel: (coveragePct) => `${formatCoveragePercent(coveragePct)} of gradable coins`,
    denominatorFilter: countsTowardSafetyCoverage,
    href: "/safety-scores/",
    statusKinds: modules.safety.statusKinds,
    legendItems: modules.safety.legendItems,
    formatBreakdown: modules.safety.formatBreakdown,
  },
  {
    key: "dex",
    label: "DEX Price",
    shortLabel: "DEX",
    description: "DEX liquidity observation and price verification confidence.",
    href: "/liquidity/",
    legendLabel: "DEX Liquidity",
    statusKinds: modules.dex.statusKinds,
    legendItems: modules.dex.legendItems,
    formatBreakdown: modules.dex.formatBreakdown,
  },
  {
    key: "reserves",
    label: "Reserve view",
    shortLabel: "Reserves",
    description:
      "Detail-page reserve views are separated from score-grade live reserve inputs. The headline counts assets whose current report-card snapshot used fresh independent live reserve data.",
    headlineKinds: ["live"],
    headlineCountLabel: "Score-grade live",
    headlineCoverageLabel: (coveragePct) => `${formatCoveragePercent(coveragePct)} with score-grade live reserves`,
    headlineShareLabel: "Score-grade live reserve market-cap reach",
    legendLabel: "Reserves",
    statusKinds: modules.reserves.statusKinds,
    legendItems: modules.reserves.legendItems,
    formatBreakdown: modules.reserves.formatBreakdown,
  },
  {
    key: "redemption",
    label: "Redemption Backstop",
    shortLabel: "Backstop",
    description:
      "Modeled issuer or protocol exit routes beyond secondary-market DEX liquidity. Heuristic supply-based routes are broken out separately below.",
    headlineCountLabel: "Strong coverage",
    headlineCoverageLabel: (coveragePct) => `${formatCoveragePercent(coveragePct)} with strong redemption coverage`,
    headlineShareLabel: "Strong redemption market-cap reach",
    href: "/methodology/#safety-scores-methodology",
    legendLabel: "Redemption",
    statusKinds: modules.redemption.statusKinds,
    legendItems: modules.redemption.legendItems,
    formatBreakdown: modules.redemption.formatBreakdown,
  },
  {
    key: "yield",
    label: "Yield",
    shortLabel: "Yield",
    description: "Current presence in the Yield Intelligence rankings.",
    href: "/yield/",
    statusKinds: modules.yield.statusKinds,
    legendItems: modules.yield.legendItems,
    formatBreakdown: modules.yield.formatBreakdown,
  },
  {
    key: "flows",
    label: "Flows",
    shortLabel: "Flows",
    description: "Configured issuance-chain mint/burn flow tracking and coverage state.",
    href: "/flows/",
    statusKinds: modules.flows.statusKinds,
    legendItems: modules.flows.legendItems,
    formatBreakdown: modules.flows.formatBreakdown,
  },
  {
    key: "blacklist",
    label: "Freezable status",
    shortLabel: "Freezable",
    description:
      "Resolved freeze / blacklist status across every tracked stablecoin. Coins covered by the live FreezeWatch event tracker are called out separately.",
    headlineCountLabel: "Statuses resolved",
    headlineCoverageLabel: (coveragePct) => `${formatCoveragePercent(coveragePct)} with resolved freezable status`,
    headlineShareLabel: "Resolved status market-cap reach",
    href: "/freezewatch/",
    legendLabel: "Blacklist Status",
    statusKinds: modules.blacklist.statusKinds,
    legendItems: modules.blacklist.legendItems,
    formatBreakdown: modules.blacklist.formatBreakdown,
  },
  {
    key: "mica",
    label: "MiCA",
    shortLabel: "MiCA",
    description:
      "Structured EU MiCA assessment status from the compliance tracker. Reviewed out-of-scope and non-compliant findings count as assessed coverage; missing metadata does not.",
    headlineCountLabel: "Assessed assets",
    headlineCoverageLabel: (coveragePct) => `${formatCoveragePercent(coveragePct)} with MiCA assessment`,
    headlineShareLabel: "MiCA-assessed market-cap reach",
    href: "/compliance/?regime=mica",
    statusKinds: modules.mica.statusKinds,
    legendItems: modules.mica.legendItems,
    formatBreakdown: modules.mica.formatBreakdown,
  },
  {
    key: "genius",
    label: "GENIUS",
    shortLabel: "GENIUS",
    description:
      "Structured U.S. GENIUS Act implementation-watch posture from the compliance tracker. Reviewed no-authorization, not-applicable, and unknown findings count as assessed coverage; missing metadata does not.",
    headlineCountLabel: "Assessed assets",
    headlineCoverageLabel: (coveragePct) => `${formatCoveragePercent(coveragePct)} with GENIUS assessment`,
    headlineShareLabel: "GENIUS-assessed market-cap reach",
    href: "/compliance/?regime=genius",
    statusKinds: modules.genius.statusKinds,
    legendItems: modules.genius.legendItems,
    formatBreakdown: modules.genius.formatBreakdown,
  },
  {
    key: "dependency",
    label: "Dependency Map",
    shortLabel: "Dependency",
    description: "Resolved dependency role from the report-card graph and dependency inputs.",
    href: "/dependency-map/",
    statusKinds: modules.dependency.statusKinds,
    legendItems: modules.dependency.legendItems,
    formatBreakdown: modules.dependency.formatBreakdown,
  },
  {
    key: "mintAuthority",
    label: "Mint Authority",
    shortLabel: "Mint Auth",
    description:
      "Curated mint-authority review breadth by mint path plus published V10 mint-component posture bands. V10 is the sole mint score.",
    headlineCountLabel: "Reviewed authority",
    headlineCoverageLabel: (coveragePct) => `${formatCoveragePercent(coveragePct)} with reviewed mint authority`,
    headlineShareLabel: "Reviewed mint-authority market-cap reach",
    statusKinds: modules.mintAuthority.statusKinds,
    legendItems: modules.mintAuthority.legendItems,
    formatBreakdown: modules.mintAuthority.formatBreakdown,
  },
] as const;

// These secondary summaries never enter headline counts, insight tiles or matrix filters.
export function coverageLensFeatures(
  strategies: readonly YieldStrategy[] | undefined,
  manifestLoading = false,
): CoverageFeatureDefinition[] {
  return [
    {
      key: "reserves",
      ...modules.reserves,
      shortLabel: "Readers",
      label: "Reserve reader reach",
      description: "Score-grade, configured, curated-validated and proof readers.",
      headlineKinds: ["live", "live-configured", "curated-validated", "proof"],
      denominatorFilter: (row) => row.statuses.reserves.kind !== "checking",
    },
    {
      key: "redemption",
      ...modules.redemption,
      shortLabel: "Certified",
      label: "Certified Safety Exit",
      description: "Execution certified for a specific request size on assets without a backstop score.",
      headlineFilter: (row) => hasCertifiedExitWithoutScore(row.statuses.redemption),
    },
    {
      key: "redemption",
      ...modules.redemption,
      shortLabel: "Eventual",
      label: "Scored eventual-only",
      description: "Resolved routes with a score for eventual redemption, including heuristic models.",
      headlineFilter: (row) => hasEventualScore(row.statuses.redemption),
    },
    {
      key: "yield",
      ...modules.yield,
      shortLabel: "Eligible",
      label: "Ranked among eligible assets",
      description: strategies?.length
        ? "Ranked assets plus unranked yield-bearing assets outside reviewed gaps."
        : manifestLoading
          ? "Loading yield adapter manifest."
          : "Yield adapter manifest unavailable.",
      denominatorFilter: yieldEligibilityFilter(strategies),
      headlineCoverageLabel: (pct) => `${formatCoveragePercent(pct)} of eligible assets`,
    },
  ];
}
