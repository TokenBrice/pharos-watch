/**
 * Stable methodology section IDs, anchors, labels, and deep-links for inline
 * `(method)` badges and cross-page navigation without importing the 200+ KB
 * methodology prose corpus. Anchors are verified against the rendered sections
 * in `src/lib/methodology-content/`. Metrics without a dedicated section anchor
 * to the closest parent (e.g. report-card / redemption-backstop both live
 * within Safety Scores).
 */
export type MetricKey =
  | "safety-score"
  | "dews"
  | "peg-score"
  | "psi"
  | "liquidity-score"
  | "chain-health"
  | "redemption-backstop"
  | "report-card";

export const METHODOLOGY_METRIC_SECTION_IDS = {
  safety: "safety-scores-methodology",
  pegDews: "pegscore-dews-methodology",
  stability: "stability-index-methodology",
  liquidity: "liquidity-methodology",
  chainHealth: "chain-health-score",
} as const;

export const METHODOLOGY_SECTION_IDS = {
  lifecycle: "lifecycle-phases-methodology",
  pricing: "pricing-pipeline-methodology",
  stability: METHODOLOGY_METRIC_SECTION_IDS.stability,
  safety: METHODOLOGY_METRIC_SECTION_IDS.safety,
  exposure: "dependency-exposure-methodology",
  "mint-authority": "mint-authority-score",
  infrastructure: "infrastructure-methodology",
  liquidity: METHODOLOGY_METRIC_SECTION_IDS.liquidity,
  redemption: "redemption-backstop-methodology",
  "mint-burn": "mint-burn-flow-methodology",
  yield: "yield-intelligence-methodology",
  "peg-dews": METHODOLOGY_METRIC_SECTION_IDS.pegDews,
  resolver: "depeg-resolver-methodology",
  blacklist: "blacklist-tracker-methodology",
  "chain-health": METHODOLOGY_METRIC_SECTION_IDS.chainHealth,
  definitions: "definitions",
} as const;

export type MethodologySectionKey = keyof typeof METHODOLOGY_SECTION_IDS;

export interface MethodologySectionAnchor {
  readonly key: MethodologySectionKey;
  readonly id: string;
  readonly href: `/methodology/#${string}`;
  readonly label: string;
  readonly title: string;
  readonly markdown: boolean;
}

export const LIFECYCLE_PHASES_SECTION_ANCHOR = {
  key: "lifecycle",
  id: METHODOLOGY_SECTION_IDS.lifecycle,
  href: `/methodology/#${METHODOLOGY_SECTION_IDS.lifecycle}`,
  label: "Lifecycle Phases",
  title: "Stablecoin Lifecycle Phases",
  markdown: false,
} as const satisfies MethodologySectionAnchor;

/** Published reading order; Definitions has its own Markdown appendix. */
export const METHODOLOGY_SECTION_ANCHORS = [
  LIFECYCLE_PHASES_SECTION_ANCHOR,
  {
    key: "pricing",
    id: METHODOLOGY_SECTION_IDS.pricing,
    href: `/methodology/#${METHODOLOGY_SECTION_IDS.pricing}`,
    label: "Pricing Pipeline",
    title: "Pricing Pipeline Methodology",
    markdown: true,
  },
  {
    key: "stability",
    id: METHODOLOGY_SECTION_IDS.stability,
    href: `/methodology/#${METHODOLOGY_SECTION_IDS.stability}`,
    label: "Stability Index",
    title: "Stability Index Methodology",
    markdown: true,
  },
  {
    key: "safety",
    id: METHODOLOGY_SECTION_IDS.safety,
    href: `/methodology/#${METHODOLOGY_SECTION_IDS.safety}`,
    label: "Safety Scores",
    title: "Safety Scores Grading Methodology",
    markdown: true,
  },
  {
    key: "exposure",
    id: METHODOLOGY_SECTION_IDS.exposure,
    href: `/methodology/#${METHODOLOGY_SECTION_IDS.exposure}`,
    label: "Exposure Mode",
    title: "Dependency Exposure Lookup",
    markdown: true,
  },
  {
    key: "mint-authority",
    id: METHODOLOGY_SECTION_IDS["mint-authority"],
    href: `/methodology/#${METHODOLOGY_SECTION_IDS["mint-authority"]}`,
    label: "Mint Authority Score",
    title: "Mint Authority Score",
    markdown: true,
  },
  {
    key: "infrastructure",
    id: METHODOLOGY_SECTION_IDS.infrastructure,
    href: `/methodology/#${METHODOLOGY_SECTION_IDS.infrastructure}`,
    label: "Infrastructure",
    title: "Infrastructure Tagging",
    markdown: true,
  },
  {
    key: "liquidity",
    id: METHODOLOGY_SECTION_IDS.liquidity,
    href: `/methodology/#${METHODOLOGY_SECTION_IDS.liquidity}`,
    label: "Liquidity Score",
    title: "Liquidity Score",
    markdown: true,
  },
  {
    key: "redemption",
    id: METHODOLOGY_SECTION_IDS.redemption,
    href: `/methodology/#${METHODOLOGY_SECTION_IDS.redemption}`,
    label: "Redemption Backstop",
    title: "Redemption Backstop Route Score",
    markdown: true,
  },
  {
    key: "mint-burn",
    id: METHODOLOGY_SECTION_IDS["mint-burn"],
    href: `/methodology/#${METHODOLOGY_SECTION_IDS["mint-burn"]}`,
    label: "Mint/Burn Flow",
    title: "Mint/Burn Flow Scoring",
    markdown: true,
  },
  {
    key: "yield",
    id: METHODOLOGY_SECTION_IDS.yield,
    href: `/methodology/#${METHODOLOGY_SECTION_IDS.yield}`,
    label: "Yield Intelligence",
    title: "Yield Intelligence",
    markdown: true,
  },
  {
    key: "peg-dews",
    id: METHODOLOGY_SECTION_IDS["peg-dews"],
    href: `/methodology/#${METHODOLOGY_SECTION_IDS["peg-dews"]}`,
    label: "PegScore + DEWS",
    title: "PegScore and Depeg Early Warning Score (DEWS)",
    markdown: true,
  },
  {
    key: "resolver",
    id: METHODOLOGY_SECTION_IDS.resolver,
    href: `/methodology/#${METHODOLOGY_SECTION_IDS.resolver}`,
    label: "Depeg Duration Resolver",
    title: "Depeg Duration Resolver",
    markdown: true,
  },
  {
    key: "blacklist",
    id: METHODOLOGY_SECTION_IDS.blacklist,
    href: `/methodology/#${METHODOLOGY_SECTION_IDS.blacklist}`,
    label: "Blacklist Tracker",
    title: "Blacklist Tracker Methodology",
    markdown: true,
  },
  {
    key: "chain-health",
    id: METHODOLOGY_SECTION_IDS["chain-health"],
    href: `/methodology/#${METHODOLOGY_SECTION_IDS["chain-health"]}`,
    label: "Chain Health Score",
    title: "Chain Health Score",
    markdown: true,
  },
  {
    key: "definitions",
    id: METHODOLOGY_SECTION_IDS.definitions,
    href: `/methodology/#${METHODOLOGY_SECTION_IDS.definitions}`,
    label: "Definitions",
    title: "Definitions",
    markdown: false,
  },
] as const satisfies readonly MethodologySectionAnchor[];

export const METHODOLOGY_SECTIONS = METHODOLOGY_SECTION_ANCHORS.map(({ id, label }) => ({
  id,
  label,
}));

const ANCHORS: Record<MetricKey, keyof typeof METHODOLOGY_METRIC_SECTION_IDS> = {
  "safety-score": "safety",
  dews: "pegDews",
  "peg-score": "pegDews",
  psi: "stability",
  "liquidity-score": "liquidity",
  "chain-health": "chainHealth",
  "redemption-backstop": "safety",
  "report-card": "safety",
};

export function methodologyAnchorFor(metric: MetricKey): string {
  return `/methodology/#${METHODOLOGY_METRIC_SECTION_IDS[ANCHORS[metric]]}`;
}
