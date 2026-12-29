import { METHODOLOGY_METRIC_SECTION_IDS } from "../methodology-anchors";
import { defineMethodologySectionContent } from "./shared";

export const CHAIN_HEALTH_SECTION_CONTENT = defineMethodologySectionContent({
  id: METHODOLOGY_METRIC_SECTION_IDS.chainHealth,
  title: "Chain Health Score",
  markdownParagraphs: [
    "Chain Health Score evaluates how healthy each chain's stablecoin stack is. It combines supply-weighted Safety Score quality, chain environment, stablecoin concentration, peg stability, and RWA/crypto backing diversity.",
    "Under listing policy v2 (v1.91, core-stablecoins-v2), tokenized fund shares leave the core stablecoin aggregate on a dated cutover without restating prior history, so Chain Health denominators measure active core stablecoins from the cutover onward.",
    "Peg stability uses the published peg reference by default. When a publication carries FX admission evidence, only admitted comparisons count as observed. Supply behind held or stale comparisons remains in eligible coverage, which can withhold the chain composite.",
    "The score is computed from current stablecoin data and only a fresh, accepted Safety Score publication rather than a separate opaque dataset. Missing, held, stale, or invalid Safety Score data leaves Safety quality and the composite NR; there is no legacy-model or stale-score fallback. A chain with large supply but one dominant issuer, weak backing, poor peg behavior, or narrow backing diversity can score below a smaller but more diversified chain.",
    "Chain Health is intended as market-structure context: it helps users understand whether a chain's stablecoin liquidity is deep, resilient, and diversified enough to support activity during stress.",
  ],
});
